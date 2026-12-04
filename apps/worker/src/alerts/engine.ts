import { parseBranding } from '@moooni/shared';
import type { Logger } from '@moooni/shared';
import type { AlertRule, AlertState, Incident, Prisma, PrismaClient } from '@moooni/database';
import type { NotificationMessage } from '@moooni/notifications';
import { inMaintenance, type MaintenanceLike } from '@moooni/uptime';

/** A rule's view of one target at evaluation time. */
export interface Target {
  /** Stable alert identity within the rule: monitor:<id>, host:<id>, container:<host>:<name>, issue:<id>, project:<id>… */
  key: string;
  label: string;
  message: string | null;
  value: number | null;
  firing: boolean;
}

export interface AlertEngineOptions {
  /** Alerts firing within this window of an open incident's last alert join it (storm protection). */
  groupWindowMs?: number;
  /** Minimum time between batched "update" notifications of one incident. */
  updateIntervalMs?: number;
  publicUrl: string;
  now?: () => Date;
  /** Product name for notifications (white-label, ADR 0031); read from the branding setting when omitted. */
  brand?: () => Promise<string>;
}

const SEVERITY_RANK: Record<string, number> = { info: 0, warning: 1, critical: 2 };

/** Target of an alert key, for maintenance windows. */
export function keyTarget(key: string): { monitorId?: string; hostId?: string } {
  const [kind, a] = key.split(':');
  if (kind === 'monitor') return { monitorId: a };
  if (kind === 'host' || kind === 'container') return { hostId: a };
  return {};
}

/**
 * Alert state machine, incident grouping and notification planning (ADR 0015). Rule evaluation lives in
 * evaluators.ts; this class only applies their results:
 *  - a target that starts firing upserts its AlertState and joins an open incident with the same group key whose last
 *    alert is within the group window, else opens a new incident (one advisory lock per group key, so concurrent
 *    alerts cannot open duplicates);
 *  - notifications are per incident: "opened" once, then at most one batched "update" per interval for alerts that
 *    joined, "resolved" when its last alert resolves; maintenance windows and silences suppress notifications only.
 */
export class AlertEngine {
  readonly #prisma: PrismaClient;
  readonly #logger: Logger;
  readonly #o: Required<Omit<AlertEngineOptions, 'brand'>> & Pick<AlertEngineOptions, 'brand'>;
  constructor(prisma: PrismaClient, logger: Logger, opts: AlertEngineOptions) {
    this.#prisma = prisma;
    this.#logger = logger;
    this.#o = { groupWindowMs: 30 * 60_000, updateIntervalMs: 60_000, now: () => new Date(), ...opts };
  }

  groupKey(rule: AlertRule): string {
    return (rule.config as { group?: string }).group === 'project' ? `${rule.projectId}:*` : `${rule.projectId}:rule:${rule.id}`;
  }

  /**
   * Applies evaluated targets of a rule. With `complete`, the list is every target the rule currently covers, so
   * firing alerts whose target is gone (deleted monitor, removed container) are resolved too.
   */
  async apply(rule: AlertRule, targets: Target[], complete: boolean): Promise<void> {
    const states = await this.#prisma.alertState.findMany({ where: { ruleId: rule.id } });
    const byKey = new Map(states.map((st) => [st.dedupKey, st]));
    const seen = new Set<string>();
    for (const t of targets) {
      seen.add(t.key);
      const st = byKey.get(t.key);
      if (t.firing) {
        if (st?.status === 'firing') {
          if (st.message !== t.message || st.value !== t.value)
            await this.#prisma.alertState.update({ where: { id: st.id }, data: { message: t.message, value: t.value, label: t.label } });
        } else await this.fire(rule, t);
      } else if (st?.status === 'firing') await this.resolve(rule, st);
    }
    if (complete) for (const st of states) if (st.status === 'firing' && !seen.has(st.dedupKey)) await this.resolve(rule, st);
  }

  async fire(rule: AlertRule, t: Target): Promise<void> {
    const now = this.#o.now();
    const groupKey = this.groupKey(rule);
    const opened = await this.#prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', groupKey);
      const prev = await tx.alertState.findUnique({ where: { ruleId_dedupKey: { ruleId: rule.id, dedupKey: t.key } } });
      if (prev?.status === 'firing') return null;
      let incident = await tx.incident.findFirst({
        where: { groupKey, status: { not: 'RESOLVED' }, lastAlertAt: { gte: new Date(now.getTime() - this.#o.groupWindowMs) } },
        orderBy: { openedAt: 'desc' },
      });
      let created = false;
      if (incident) {
        incident = await tx.incident.update({
          where: { id: incident.id },
          data: {
            lastAlertAt: now,
            pendingUpdate: true,
            ruleIds: incident.ruleIds.includes(rule.id) ? undefined : { push: rule.id },
            severity: SEVERITY_RANK[rule.severity]! > SEVERITY_RANK[incident.severity]! ? rule.severity : undefined,
          },
        });
      } else {
        incident = await tx.incident.create({
          data: {
            organizationId: rule.organizationId,
            projectId: rule.projectId,
            title: `${rule.name}: ${t.label}`.slice(0, 300),
            severity: rule.severity,
            groupKey,
            ruleIds: [rule.id],
            openedAt: now,
            lastAlertAt: now,
          },
        });
        created = true;
        await tx.incidentEvent.create({ data: { incidentId: incident.id, ts: now, type: 'opened', data: { rule: rule.name } } });
      }
      const data = { status: 'firing', label: t.label, message: t.message, value: t.value, firedAt: now, resolvedAt: null, pendingSince: null, incidentId: incident.id };
      await tx.alertState.upsert({ where: { ruleId_dedupKey: { ruleId: rule.id, dedupKey: t.key } }, create: { ruleId: rule.id, dedupKey: t.key, ...data }, update: data });
      await tx.incidentEvent.create({ data: { incidentId: incident.id, ts: now, type: 'alert_fired', data: { rule: rule.name, key: t.key, label: t.label, message: t.message } } });
      return created ? incident : null;
    });
    if (opened) await this.notifyOpened(opened);
  }

  async resolve(rule: AlertRule, st: AlertState): Promise<void> {
    const now = this.#o.now();
    const resolved = await this.#prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', this.groupKey(rule));
      const cur = await tx.alertState.findUnique({ where: { id: st.id } });
      if (cur?.status !== 'firing') return null;
      await tx.alertState.update({ where: { id: st.id }, data: { status: 'ok', resolvedAt: now } });
      if (!cur.incidentId) return null;
      await tx.incidentEvent.create({ data: { incidentId: cur.incidentId, ts: now, type: 'alert_resolved', data: { rule: rule.name, key: cur.dedupKey, label: cur.label } } });
      const still = await tx.alertState.count({ where: { incidentId: cur.incidentId, status: 'firing' } });
      if (still > 0) return null;
      const inc = await tx.incident.findUnique({ where: { id: cur.incidentId } });
      if (!inc || inc.status === 'RESOLVED') return null;
      await tx.incidentEvent.create({ data: { incidentId: inc.id, ts: now, type: 'resolved', data: { auto: true } } });
      return tx.incident.update({ where: { id: inc.id }, data: { status: 'RESOLVED', resolvedAt: now, pendingUpdate: false } });
    });
    if (resolved) await this.notifyResolved(resolved);
  }

  // ---- notifications -------------------------------------------------------------------------------------------

  async #context(incident: Incident) {
    const now = this.#o.now();
    const [rules, firing, windows, silences, project] = await Promise.all([
      this.#prisma.alertRule.findMany({ where: { id: { in: incident.ruleIds } } }),
      this.#prisma.alertState.findMany({ where: { incidentId: incident.id, status: 'firing' }, orderBy: { firedAt: 'asc' }, take: 1000 }),
      this.#prisma.maintenanceWindow.findMany({ where: { projectId: incident.projectId } }),
      this.#prisma.silence.findMany({ where: { organizationId: incident.organizationId, startsAt: { lte: now }, endsAt: { gt: now } } }),
      this.#prisma.project.findUnique({ where: { id: incident.projectId }, select: { name: true } }),
    ]);
    const silenced = (st: AlertState) =>
      silences.some((sl) => (!sl.projectId || sl.projectId === incident.projectId) && (!sl.ruleId || sl.ruleId === st.ruleId) && st.dedupKey.startsWith(sl.matcher));
    const active = firing.filter((st) => !silenced(st) && !inMaintenance(windows as MaintenanceLike[], now, keyTarget(st.dedupKey)));
    return { rules, firing, active, project: project?.name ?? 'project' };
  }

  #message(kind: NotificationMessage['kind'], incident: Incident, project: string, alerts: AlertState[], total = alerts.length): NotificationMessage {
    const title = total > 1 && kind !== 'resolved' ? `${incident.title.split(':')[0]}: ${total} alerts` : incident.title;
    return {
      kind,
      title,
      severity: incident.severity as NotificationMessage['severity'],
      project,
      incidentId: incident.id,
      incidentUrl: `${this.#o.publicUrl.replace(/\/$/, '')}/incidents/${incident.id}`,
      alerts: alerts.slice(0, 100).map((a) => ({ label: a.label, message: a.message })),
      totalAlerts: total,
      openedAt: incident.openedAt.toISOString(),
      resolvedAt: incident.resolvedAt?.toISOString(),
    };
  }

  #brandCache: { at: number; name: string } | null = null;
  /** The installation's product name, cached for a minute. */
  async #brand(): Promise<string> {
    if (this.#o.brand) return this.#o.brand();
    if (!this.#brandCache || Date.now() - this.#brandCache.at > 60_000) {
      const row = await this.#prisma.systemSetting.findUnique({ where: { key: 'branding' } });
      this.#brandCache = { at: Date.now(), name: parseBranding(row?.value).productName };
    }
    return this.#brandCache.name;
  }

  async #enqueue(incident: Incident, channelIds: string[], message: NotificationMessage, inApp: boolean): Promise<number> {
    message.brand ??= await this.#brand();
    const channels = await this.#prisma.notificationChannel.findMany({ where: { id: { in: channelIds }, organizationId: incident.organizationId, enabled: true }, select: { id: true } });
    if (channels.length)
      await this.#prisma.notificationDelivery.createMany({
        data: channels.map((c) => ({ organizationId: incident.organizationId, channelId: c.id, incidentId: incident.id, kind: message.kind, message: message as unknown as Prisma.InputJsonValue })),
      });
    if (inApp) {
      // Members limited to some projects (ADR 0030) hear only about incidents in those projects.
      const members = await this.#prisma.membership.findMany({
        where: {
          organizationId: incident.organizationId,
          OR: [{ allProjects: true }, { role: { in: ['ORGANIZATION_OWNER', 'ADMIN'] } }, { projects: { some: { projectId: incident.projectId } } }],
        },
        select: { userId: true },
      });
      if (members.length)
        await this.#prisma.inAppNotification.createMany({
          data: members.map((m) => ({
            organizationId: incident.organizationId,
            userId: m.userId,
            incidentId: incident.id,
            title: `${message.kind === 'resolved' ? 'Resolved' : 'Incident'}: ${message.title}`.slice(0, 300),
            body: message.alerts.slice(0, 5).map((a) => a.label).join(', ') + (message.totalAlerts > 5 ? ` and ${message.totalAlerts - 5} more` : ''),
            severity: message.kind === 'resolved' ? 'success' : message.severity,
          })),
        });
    }
    return channels.length;
  }

  async #record(incident: Incident, type: string, data: Record<string, unknown>) {
    await this.#prisma.incidentEvent.create({ data: { incidentId: incident.id, ts: this.#o.now(), type, data: data as Prisma.InputJsonValue } });
  }

  async notifyOpened(incident: Incident): Promise<void> {
    const ctx = await this.#context(incident);
    if (!ctx.active.length) {
      await this.#record(incident, 'suppressed', { reason: 'maintenance window or silence' });
      return;
    }
    const channels = [...new Set(ctx.rules.flatMap((r) => r.channelIds))];
    const n = await this.#enqueue(incident, channels, this.#message('opened', incident, ctx.project, ctx.active), true);
    await this.#prisma.incident.update({ where: { id: incident.id }, data: { lastNotifiedAt: this.#o.now(), pendingUpdate: false } });
    await this.#record(incident, 'notified', { kind: 'opened', channels: n });
  }

  async notifyResolved(incident: Incident): Promise<void> {
    if (!incident.lastNotifiedAt) return; // nobody was told it opened
    const ctx = await this.#context(incident);
    const resolvedAlerts = await this.#prisma.alertState.findMany({ where: { incidentId: incident.id }, take: 100 });
    const n = await this.#enqueue(incident, [...new Set(ctx.rules.flatMap((r) => r.channelIds))], this.#message('resolved', incident, ctx.project, resolvedAlerts), true);
    await this.#record(incident, 'notified', { kind: 'resolved', channels: n });
  }

  /**
   * Periodic notification work: batched updates for alerts that joined open incidents, "opened" for incidents whose
   * suppression ended, escalations of unacknowledged incidents and reminders.
   */
  async planNotifications(): Promise<void> {
    const now = this.#o.now();
    const open = await this.#prisma.incident.findMany({ where: { status: { not: 'RESOLVED' } }, take: 1000 });
    for (const inc of open) {
      try {
        if (!inc.lastNotifiedAt) {
          // Opened while suppressed: notify once it no longer is (and alerts still fire).
          const ctx = await this.#context(inc);
          if (ctx.active.length) await this.notifyOpened(inc);
          continue;
        }
        const ctx = await this.#context(inc);
        const sinceLast = now.getTime() - inc.lastNotifiedAt.getTime();
        const rules = ctx.rules;
        if (inc.pendingUpdate && sinceLast >= this.#o.updateIntervalMs) {
          if (ctx.active.length) {
            const n = await this.#enqueue(inc, [...new Set(rules.flatMap((r) => r.channelIds))], this.#message('update', inc, ctx.project, ctx.active), false);
            await this.#record(inc, 'notified', { kind: 'update', channels: n, alerts: ctx.active.length });
          }
          await this.#prisma.incident.update({ where: { id: inc.id }, data: { pendingUpdate: false, lastNotifiedAt: now } });
          continue;
        }
        const esc = rules.filter((r) => r.escalateAfterMinutes && r.escalationChannelIds.length);
        if (inc.status === 'OPEN' && !inc.escalatedAt && esc.some((r) => now.getTime() - inc.openedAt.getTime() >= r.escalateAfterMinutes! * 60_000) && ctx.active.length) {
          const n = await this.#enqueue(inc, [...new Set(esc.flatMap((r) => r.escalationChannelIds))], this.#message('escalation', inc, ctx.project, ctx.active), false);
          await this.#prisma.incident.update({ where: { id: inc.id }, data: { escalatedAt: now } });
          await this.#record(inc, 'escalated', { channels: n });
          continue;
        }
        const renotify = Math.min(...rules.map((r) => r.renotifyMinutes || Infinity));
        if (inc.status === 'OPEN' && Number.isFinite(renotify) && sinceLast >= renotify * 60_000 && ctx.active.length) {
          const n = await this.#enqueue(inc, [...new Set(rules.flatMap((r) => r.channelIds))], this.#message('reminder', inc, ctx.project, ctx.active), false);
          await this.#prisma.incident.update({ where: { id: inc.id }, data: { lastNotifiedAt: now } });
          await this.#record(inc, 'notified', { kind: 'reminder', channels: n });
        }
      } catch (err) {
        this.#logger.error({ err, incidentId: inc.id }, 'notification planning failed');
      }
    }
  }
}
