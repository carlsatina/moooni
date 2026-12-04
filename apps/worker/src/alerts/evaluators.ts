import type { AlertRule, PrismaClient } from '@moooni/database';
import type { IssueStore, LogStore, MetricStore } from '@moooni/telemetry-storage';
import type { Target } from './engine.ts';

/** Rule kinds and their settings (validated by the API; read here with defaults). */
export const RULE_KINDS = ['uptime_down', 'server_offline', 'host_metric', 'container_down', 'error_new_issue', 'error_spike', 'log_match'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

export interface RuleConfig {
  /** Incident grouping: per rule (default) or one incident for all rules of the project. */
  group?: 'rule' | 'project';
  monitorIds?: string[];
  hostIds?: string[];
  /** server_offline: minutes without data (default: 3 × the agent's interval, at least 3). */
  minutes?: number;
  /** host_metric */
  metric?: 'cpu' | 'memory' | 'disk' | 'load1' | 'swap';
  op?: '>' | '<';
  threshold?: number;
  /** container_down: name filter (exact names); also fire on unhealthy (default true). */
  names?: string[];
  unhealthy?: boolean;
  /** error_new_issue */
  includeRegressions?: boolean;
  /** log_match */
  search?: string;
  services?: string[];
  minSeverity?: number;
}

export interface EvalDeps {
  prisma: PrismaClient;
  metrics: MetricStore;
  issues: IssueStore;
  logs: LogStore;
  now: () => Date;
}

export interface Evaluation {
  targets: Target[];
  /** The targets are every target the rule covers (firing alerts missing from them resolve). */
  complete: boolean;
}

const cfg = (r: AlertRule) => (r.config ?? {}) as RuleConfig;
const pick = (ids: string[] | undefined, id: string) => !ids?.length || ids.includes(id);
const METRIC_LABEL = { cpu: 'CPU', memory: 'Memory', disk: 'Disk', load1: 'Load (1m)', swap: 'Swap' } as const;
const fmt = (v: number, metric: string) => (metric === 'load1' ? v.toFixed(2) : `${v.toFixed(1)} %`);

/** Evaluates one rule against current data. Rules of several projects of one kind are evaluated together by the caller. */
export async function evaluate(rule: AlertRule, d: EvalDeps): Promise<Evaluation> {
  const c = cfg(rule);
  const now = d.now();
  switch (rule.kind as RuleKind) {
    case 'uptime_down': {
      const monitors = await d.prisma.uptimeMonitor.findMany({ where: { projectId: rule.projectId }, select: { id: true, name: true, status: true, lastError: true, enabled: true } });
      return {
        complete: true,
        targets: monitors
          .filter((m) => m.enabled && pick(c.monitorIds, m.id))
          .map((m) => ({ key: `monitor:${m.id}`, label: m.name, message: m.status === 'down' ? m.lastError ?? 'down' : null, value: null, firing: m.status === 'down' })),
      };
    }
    case 'server_offline': {
      const servers = await d.prisma.server.findMany({ where: { projectId: rule.projectId }, select: { hostId: true, hostname: true, lastSeenAt: true, heartbeatSec: true, intervalSec: true } });
      return {
        complete: true,
        targets: servers
          .filter((s) => pick(c.hostIds, s.hostId))
          .map((s) => {
            const every = Math.max(s.heartbeatSec ?? 60, s.intervalSec ?? 30);
            const limitMs = c.minutes ? c.minutes * 60_000 : Math.max(3 * every * 1000, 180_000);
            const silentMs = now.getTime() - s.lastSeenAt.getTime();
            const firing = silentMs > limitMs;
            return { key: `host:${s.hostId}`, label: s.hostname, message: firing ? `no data for ${Math.round(silentMs / 60_000)} min` : null, value: Math.round(silentMs / 1000), firing };
          }),
      };
    }
    case 'host_metric': {
      const metric = c.metric ?? 'cpu';
      const op = c.op ?? '>';
      const threshold = c.threshold ?? 90;
      const [aggs, servers] = await Promise.all([
        d.metrics.hostAggregates([rule.projectId], Math.min(Math.max(c.minutes ?? 5, 1), 60)),
        d.prisma.server.findMany({ where: { projectId: rule.projectId }, select: { hostId: true, hostname: true } }),
      ]);
      const names = new Map(servers.map((s) => [s.hostId, s.hostname]));
      // Hosts without samples in the window are not judged (server_offline covers them); their alerts stay as they are.
      return {
        complete: false,
        targets: aggs
          .filter((a) => pick(c.hostIds, a.hostId) && a[metric] !== null)
          .map((a) => {
            const v = a[metric]!;
            const firing = op === '>' ? v > threshold : v < threshold;
            return { key: `host:${a.hostId}:${metric}`, label: names.get(a.hostId) ?? a.hostId, message: `${METRIC_LABEL[metric]} ${fmt(v, metric)} (${op} ${fmt(threshold, metric)})`, value: Math.round(v * 100) / 100, firing };
          }),
      };
    }
    case 'container_down': {
      const rows = await d.prisma.container.findMany({ where: { projectId: rule.projectId, lastSeenAt: { gt: new Date(now.getTime() - 15 * 60_000) } }, select: { hostId: true, name: true, state: true, health: true, lastSeenAt: true } });
      // Current containers: in the newest sample of their host (a removed container disappears and its alert resolves).
      const newest = new Map<string, number>();
      for (const r of rows) newest.set(r.hostId, Math.max(newest.get(r.hostId) ?? 0, r.lastSeenAt.getTime()));
      const unhealthy = c.unhealthy ?? true;
      return {
        complete: true,
        targets: rows
          .filter((r) => r.lastSeenAt.getTime() === newest.get(r.hostId) && pick(c.hostIds, r.hostId) && pick(c.names, r.name))
          .map((r) => {
            const firing = r.state !== 'running' || (unhealthy && r.health === 'unhealthy');
            return { key: `container:${r.hostId}:${r.name}`, label: `${r.name} on ${r.hostId}`, message: firing ? (r.state !== 'running' ? r.state : 'unhealthy') : null, value: null, firing };
          }),
      };
    }
    case 'error_new_issue': {
      // New (or regressed) issues fire; their alert resolves when the issue is resolved, ignored or deleted.
      const since = new Date(Math.max(rule.createdAt.getTime(), now.getTime() - 15 * 60_000));
      const fresh = await d.issues.newOrRegressed([rule.projectId], since, c.includeRegressions ?? true);
      const firing = await d.prisma.alertState.findMany({ where: { ruleId: rule.id, status: 'firing' }, select: { dedupKey: true, label: true } });
      const ids = firing.map((f) => f.dedupKey.slice('issue:'.length));
      const statuses = await d.issues.statuses(ids);
      const targets: Target[] = fresh.map((i) => ({ key: `issue:${i.id}`, label: i.title, message: i.regressed ? 'regression' : 'new issue', value: null, firing: true }));
      const seen = new Set(targets.map((t) => t.key));
      for (const f of firing)
        if (!seen.has(f.dedupKey)) {
          const st = statuses.get(f.dedupKey.slice('issue:'.length));
          targets.push({ key: f.dedupKey, label: f.label, message: null, value: null, firing: st === 'unresolved' });
        }
      return { complete: false, targets };
    }
    case 'error_spike': {
      const minutes = Math.min(Math.max(c.minutes ?? 5, 1), 60);
      const threshold = c.threshold ?? 100;
      const counts = await d.issues.errorCounts([rule.projectId], new Date(now.getTime() - minutes * 60_000), now);
      const n = counts.get(rule.projectId) ?? 0;
      return { complete: true, targets: [{ key: `project:${rule.projectId}:errors`, label: 'Error rate', message: `${n} errors in ${minutes} min (threshold ${threshold})`, value: n, firing: n >= threshold }] };
    }
    case 'log_match': {
      const minutes = Math.min(Math.max(c.minutes ?? 5, 1), 60);
      const threshold = c.threshold ?? 1;
      const n = await d.logs.count({
        organizationId: rule.organizationId,
        projectId: rule.projectId,
        from: new Date(now.getTime() - minutes * 60_000),
        to: now,
        ...(c.search ? { search: c.search } : {}),
        ...(c.services?.length ? { services: c.services } : {}),
        ...(c.minSeverity ? { minSeverity: c.minSeverity } : {}),
      });
      return { complete: true, targets: [{ key: `project:${rule.projectId}:logs`, label: c.search ? `Logs matching "${c.search}"` : 'Matching logs', message: `${n} in ${minutes} min (threshold ${threshold})`, value: n, firing: n >= threshold }] };
    }
    default:
      return { complete: false, targets: [] };
  }
}
