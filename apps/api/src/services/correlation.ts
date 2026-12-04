/**
 * Incident correlation timeline (PLAN §5 "Correlation", ADR 0020): rule-based, never causal. Given an incident, every
 * store is queried for the same project around the incident window, and signals that stand out are placed on one
 * timeline. Each rule is deliberately simple and explainable in the UI ("why is this here?").
 */
import type { Incident, PrismaClient } from '@moooni/database';
import { SEVERITY_LEVEL } from '@moooni/telemetry-schema';
import type { IssueStore, LogStore, MetricStore, TraceStore, UptimeStore } from '@moooni/telemetry-storage';

const MIN = 60_000;
const ERROR = SEVERITY_LEVEL.ERROR;
/** A metric sample at or above this is a resource saturation signal. */
const SATURATED_PCT = 90;
/** Latency counts as degraded when a bucket's p95 is this many times the baseline p95 (and ≥ 50 ms above it). */
const LATENCY_FACTOR = 1.5;
/** Error-log buckets count as a burst at this many times the baseline rate per bucket (and ≥ 5 logs). */
const BURST_FACTOR = 3;
const MAX_HOSTS = 10;
const MAX_MONITORS = 50;

export type TimelineKind = 'incident' | 'uptime' | 'error' | 'log' | 'performance' | 'infrastructure';

export interface TimelineItem {
  ts: string;
  kind: TimelineKind;
  title: string;
  detail: string | null;
  /** Why the item is on the timeline (rule that matched). */
  reason: string;
  /** Item matches a target named by the incident's alerts (host, monitor, issue). */
  inScope: boolean;
  ref: { type: 'monitor' | 'issue' | 'host' | 'trace' | 'log' | 'transaction'; id: string } | null;
}

export interface Correlation {
  window: { from: string; to: string; baselineFrom: string };
  scope: { hostIds: string[]; monitorIds: string[]; issueIds: string[] };
  items: TimelineItem[];
  signals: {
    logs: { errors: number; baselineErrors: number; series: { ts: string; count: number }[]; bucketSeconds: number; samples: { eventId: string; ts: string; service: string | null; hostId: string | null; message: string; traceId: string | null }[] };
    errors: { newIssues: number; activeIssues: { id: string; title: string; level: string; firstSeen: string; lastSeen: string; isNew: boolean }[] };
    performance: { count: number; p95: number | null; baselineP95: number | null; errorRate: number; baselineErrorRate: number };
    uptime: { monitorId: string; name: string; from: string; to: string | null; durationSec: number; error: string | null }[];
    infrastructure: { hostId: string; hostname: string; cpuMax: number | null; memMax: number | null; diskMax: number | null }[];
  };
}

export interface CorrelationDeps {
  prisma: PrismaClient;
  logs: LogStore;
  issues: IssueStore;
  traces: TraceStore;
  uptime: UptimeStore;
  infraMetrics: MetricStore;
}

/** Targets named by the incident's alerts (dedup keys such as `host:<id>:cpu`, `monitor:<id>`, `issue:<id>`). */
export function scopeFromKeys(keys: string[]): Correlation['scope'] {
  const hostIds = new Set<string>();
  const monitorIds = new Set<string>();
  const issueIds = new Set<string>();
  for (const k of keys) {
    const [kind, a] = k.split(':');
    if (!a) continue;
    if (kind === 'host' || kind === 'container') hostIds.add(a);
    else if (kind === 'monitor') monitorIds.add(a);
    else if (kind === 'issue') issueIds.add(a);
  }
  return { hostIds: [...hostIds], monitorIds: [...monitorIds], issueIds: [...issueIds] };
}

const iso = (d: Date | number) => new Date(d).toISOString();
const max = (xs: (number | null)[]) => xs.reduce<number | null>((m, x) => (x === null ? m : m === null ? x : Math.max(m, x)), null);

export async function correlate(
  d: CorrelationDeps,
  incident: Incident,
  opts: { beforeMin?: number; afterMin?: number; now?: Date } = {},
): Promise<Correlation> {
  const now = (opts.now ?? new Date()).getTime();
  const from = incident.openedAt.getTime() - (opts.beforeMin ?? 30) * MIN;
  const to = Math.min(now, (incident.resolvedAt?.getTime() ?? now) + (opts.afterMin ?? 15) * MIN);
  // Baseline: the same length of time just before the window (what "normal" looked like).
  const baselineFrom = from - (to - from);
  const scope = { organizationId: incident.organizationId, projectId: incident.projectId };
  const fromD = new Date(from);
  const toD = new Date(to);

  const [alerts, events] = await Promise.all([
    d.prisma.alertState.findMany({ where: { incidentId: incident.id }, select: { dedupKey: true } }),
    d.prisma.incidentEvent.findMany({ where: { incidentId: incident.id }, orderBy: { ts: 'asc' }, take: 500 }),
  ]);
  const keyed = scopeFromKeys([...alerts.map((a) => a.dedupKey), ...events.map((e) => String((e.data as { key?: unknown }).key ?? ''))]);
  const items: TimelineItem[] = [];

  // ---- incident lifecycle -------------------------------------------------------------------------------------
  const LIFECYCLE: Record<string, string> = { opened: 'Incident opened', alert_fired: 'Alert fired', alert_resolved: 'Alert resolved', resolved: 'Incident resolved', escalated: 'Escalated', status: 'Status changed' };
  for (const e of events) {
    const title = LIFECYCLE[e.type];
    if (!title) continue;
    const data = e.data as { rule?: string; label?: string; status?: string };
    items.push({ ts: iso(e.ts), kind: 'incident', title, detail: [data.rule, data.label ?? data.status].filter(Boolean).join(' · ') || null, reason: 'incident history', inScope: true, ref: null });
  }

  // ---- each signal, in parallel --------------------------------------------------------------------------------
  const [logs, errors, perf, uptime, infra] = await Promise.all([
    logSignal(d, scope, from, to, baselineFrom, keyed),
    errorSignal(d, scope, fromD, toD, keyed),
    perfSignal(d, scope, from, to, baselineFrom),
    uptimeSignal(d, scope, fromD, toD, keyed),
    infraSignal(d, scope, fromD, toD, keyed),
  ]);
  items.push(...logs.items, ...errors.items, ...perf.items, ...uptime.items, ...infra.items);
  items.sort((a, b) => a.ts.localeCompare(b.ts) || a.kind.localeCompare(b.kind));

  return {
    window: { from: iso(from), to: iso(to), baselineFrom: iso(baselineFrom) },
    scope: keyed,
    items,
    signals: { logs: logs.signal, errors: errors.signal, performance: perf.signal, uptime: uptime.signal, infrastructure: infra.signal },
  };
}

type Scope = { organizationId: string; projectId: string };

async function logSignal(d: CorrelationDeps, scope: Scope, from: number, to: number, baselineFrom: number, keyed: Correlation['scope']) {
  const q = { ...scope, minSeverity: ERROR };
  const [hist, baseline, page] = await Promise.all([
    d.logs.histogram({ ...q, from: new Date(from), to: new Date(to) }, 60),
    d.logs.count({ ...q, from: new Date(baselineFrom), to: new Date(from) }),
    d.logs.query({ ...q, from: new Date(from), to: new Date(to), limit: 20 }),
  ]);
  const series = hist.buckets.map((b) => ({ ts: b.ts, count: Object.entries(b.counts).reduce((a, [sev, n]) => a + (Number(sev) >= ERROR ? n : 0), 0) }));
  const errors = series.reduce((a, b) => a + b.count, 0);
  const items: TimelineItem[] = [];
  // Burst: first bucket well above the baseline rate (per bucket of the same width). Buckets are sparse (empty ones
  // are omitted), so the baseline is the only reference.
  const perBucket = (baseline / Math.max(1, to - from)) * hist.bucketSeconds * 1000;
  const threshold = Math.max(5, BURST_FACTOR * perBucket);
  const burst = series.find((s) => s.count >= threshold);
  if (burst) {
    const peak = series.reduce((a, b) => (b.count > a.count ? b : a));
    items.push({ ts: burst.ts, kind: 'log', title: `Error log burst: ${burst.count} in ${Math.round(hist.bucketSeconds / 60) || 1} min`, detail: `peak ${peak.count} at ${peak.ts.slice(11, 16)} UTC; baseline ≈ ${perBucket.toFixed(1)} per interval`, reason: `≥ ${BURST_FACTOR}× the baseline rate`, inScope: false, ref: null });
  }
  // First error log on a host named by the alerts.
  const onHost = page.items.filter((l) => l.hostId && keyed.hostIds.includes(l.hostId)).at(-1);
  if (onHost)
    items.push({ ts: onHost.ts, kind: 'log', title: `Error log on ${onHost.hostId}`, detail: onHost.message.slice(0, 300), reason: 'error log on an alerting host', inScope: true, ref: { type: 'log', id: onHost.eventId } });
  return {
    items,
    signal: {
      errors,
      baselineErrors: baseline,
      series,
      bucketSeconds: hist.bucketSeconds,
      samples: page.items.map((l) => ({ eventId: l.eventId, ts: l.ts, service: l.service, hostId: l.hostId, message: l.message.slice(0, 500), traceId: l.traceId })),
    },
  };
}

async function errorSignal(d: CorrelationDeps, scope: Scope, from: Date, to: Date, keyed: Correlation['scope']) {
  const { items: list } = await d.issues.list({ ...scope, since: from, sort: 'last_seen', limit: 100 });
  const active = list.filter((i) => new Date(i.firstSeen) <= to);
  const items: TimelineItem[] = [];
  for (const i of active) {
    const isNew = new Date(i.firstSeen) >= from;
    if (isNew || keyed.issueIds.includes(i.id))
      items.push({ ts: isNew ? i.firstSeen : iso(from), kind: 'error', title: `${isNew ? 'New issue' : 'Issue'}: ${i.title}`, detail: `${i.level} · ${i.timesSeen} events total`, reason: isNew ? 'first seen in the window' : 'named by an alert', inScope: keyed.issueIds.includes(i.id), ref: { type: 'issue', id: i.id } });
  }
  return {
    items,
    signal: {
      newIssues: active.filter((i) => new Date(i.firstSeen) >= from).length,
      activeIssues: active.slice(0, 20).map((i) => ({ id: i.id, title: i.title, level: i.level, firstSeen: i.firstSeen, lastSeen: i.lastSeen, isNew: new Date(i.firstSeen) >= from })),
    },
  };
}

async function perfSignal(d: CorrelationDeps, scope: Scope, from: number, to: number, baselineFrom: number) {
  const [now, base, series] = await Promise.all([
    d.traces.stats({ ...scope, from: new Date(from), to: new Date(to) }),
    d.traces.stats({ ...scope, from: new Date(baselineFrom), to: new Date(from) }),
    d.traces.series({ ...scope, from: new Date(from), to: new Date(to) }, 60),
  ]);
  const items: TimelineItem[] = [];
  if (base.p95 !== null) {
    const slow = series.points.find((p) => p.p95 !== null && p.count > 0 && p.p95 >= base.p95! * LATENCY_FACTOR && p.p95 - base.p95! >= 50);
    if (slow)
      items.push({ ts: slow.ts, kind: 'performance', title: `Latency up: p95 ${Math.round(slow.p95!)} ms`, detail: `baseline p95 ${Math.round(base.p95)} ms`, reason: `p95 ≥ ${LATENCY_FACTOR}× baseline`, inScope: false, ref: null });
  }
  const baseRate = base.errorRate;
  const failing = series.points.find((p) => p.count >= 5 && p.errors / p.count >= Math.max(0.05, baseRate * 2));
  if (failing)
    items.push({ ts: failing.ts, kind: 'performance', title: `Failed requests: ${Math.round((failing.errors / failing.count) * 100)} %`, detail: `baseline ${(baseRate * 100).toFixed(1)} %`, reason: 'error rate ≥ 2× baseline and ≥ 5 %', inScope: false, ref: null });
  return { items, signal: { count: now.count, p95: now.p95, baselineP95: base.p95, errorRate: now.errorRate, baselineErrorRate: base.errorRate } };
}

async function uptimeSignal(d: CorrelationDeps, scope: Scope, from: Date, to: Date, keyed: Correlation['scope']) {
  const monitors = await d.prisma.uptimeMonitor.findMany({ where: { projectId: scope.projectId }, select: { id: true, name: true }, take: MAX_MONITORS, orderBy: { createdAt: 'asc' } });
  const per = await Promise.all(monitors.map(async (m) => ({ m, outages: await d.uptime.outages(scope, m.id, from, to) })));
  const items: TimelineItem[] = [];
  const signal: Correlation['signals']['uptime'] = [];
  for (const { m, outages } of per)
    for (const o of outages) {
      const inScope = keyed.monitorIds.includes(m.id);
      signal.push({ monitorId: m.id, name: m.name, ...o });
      if (new Date(o.from) >= from) items.push({ ts: o.from, kind: 'uptime', title: `${m.name} down`, detail: o.error, reason: 'uptime outage', inScope, ref: { type: 'monitor', id: m.id } });
      if (o.to && new Date(o.to) <= to) items.push({ ts: o.to, kind: 'uptime', title: `${m.name} up again`, detail: `down ${Math.round(o.durationSec / 60)} min`, reason: 'uptime recovery', inScope, ref: { type: 'monitor', id: m.id } });
    }
  return { items, signal };
}

async function infraSignal(d: CorrelationDeps, scope: Scope, from: Date, to: Date, keyed: Correlation['scope']) {
  // Hosts named by the alerts first, then the project's other servers (bounded).
  const servers = await d.prisma.server.findMany({ where: { projectId: scope.projectId }, select: { hostId: true, hostname: true }, orderBy: { lastSeenAt: 'desc' }, take: 100 });
  const names = new Map(servers.map((s) => [s.hostId, s.hostname]));
  const hosts = [...new Set([...keyed.hostIds, ...servers.map((s) => s.hostId)])].slice(0, MAX_HOSTS);
  const per = await Promise.all(hosts.map(async (h) => ({ h, s: await d.infraMetrics.hostSeries(scope, h, from, to, 120) })));
  const items: TimelineItem[] = [];
  const signal: Correlation['signals']['infrastructure'] = [];
  for (const { h, s } of per) {
    const pts = s.points;
    if (!pts.length) continue;
    const name = names.get(h) ?? h;
    const inScope = keyed.hostIds.includes(h);
    signal.push({ hostId: h, hostname: name, cpuMax: max(pts.map((p) => p.cpuMax ?? p.cpu)), memMax: max(pts.map((p) => p.memPctMax ?? p.memPct)), diskMax: max(pts.map((p) => p.diskUsedPct)) });
    const checks: [string, (p: (typeof pts)[number]) => number | null][] = [
      ['CPU', (p) => p.cpuMax ?? p.cpu],
      ['Memory', (p) => p.memPctMax ?? p.memPct],
      ['Disk', (p) => p.diskUsedPct],
    ];
    for (const [label, get] of checks) {
      const hit = pts.find((p) => (get(p) ?? 0) >= SATURATED_PCT);
      if (hit) items.push({ ts: hit.ts, kind: 'infrastructure', title: `${label} ${Math.round(get(hit)!)} % on ${name}`, detail: null, reason: `≥ ${SATURATED_PCT} %`, inScope, ref: { type: 'host', id: h } });
    }
  }
  return { items, signal };
}
