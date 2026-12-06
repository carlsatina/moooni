import { Type, type Static } from '@fastify/type-provider-typebox';
import { AppError, SecretBox, notFound } from '@moooni/shared';
import type { MaintenanceWindow, Prisma, UptimeMonitor } from '@moooni/database';
import { SsrfError, SsrfGuard, occurrences, appliesTo, runCheck, hasSecrets, maskSecrets, splitSecrets, updateSecrets, type CheckConfig, type MonitorSecrets } from '@moooni/uptime';
import type { Interval } from '@moooni/telemetry-storage';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { projectAccess } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';
import { perCallerLimit } from '../services/rate-limits.ts';

const DAY = 86_400_000;
const Str = (max = 2048) => Type.String({ maxLength: max });

const HttpCheck = Type.Object({
  kind: Type.Literal('http'),
  url: Type.String({ minLength: 8, maxLength: 2048, pattern: '^https?://' }),
  method: Type.Optional(Type.Enum(['GET', 'HEAD', 'POST'])),
  headers: Type.Optional(Type.Record(Type.String({ maxLength: 128 }), Str(1024), { maxProperties: 20 })),
  body: Type.Optional(Str(16_384)),
  expectedStatus: Type.Optional(Type.String({ maxLength: 64, pattern: '^\\s*\\d{3}(\\s*-\\s*\\d{3})?(\\s*,\\s*\\d{3}(\\s*-\\s*\\d{3})?)*\\s*$' })),
  keyword: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  keywordAbsent: Type.Optional(Type.Boolean()),
  jsonPath: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  jsonExpected: Type.Optional(Str(512)),
  followRedirects: Type.Optional(Type.Boolean()),
  maxRedirects: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
  certExpiryDays: Type.Optional(Type.Integer({ minimum: 0, maximum: 365 })),
  ignoreTlsErrors: Type.Optional(Type.Boolean()),
});
const TcpCheck = Type.Object({ kind: Type.Literal('tcp'), host: Type.String({ minLength: 1, maxLength: 253 }), port: Type.Integer({ minimum: 1, maximum: 65535 }) });
const DnsCheck = Type.Object({
  kind: Type.Literal('dns'),
  host: Type.String({ minLength: 1, maxLength: 253 }),
  recordType: Type.Optional(Type.Enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'])),
  expected: Type.Optional(Type.String({ maxLength: 512 })),
  server: Type.Optional(Type.String({ maxLength: 64 })),
});
const Check = Type.Union([HttpCheck, TcpCheck, DnsCheck]);

const MonitorBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  check: Check,
  intervalSec: Type.Optional(Type.Integer({ minimum: 20, maximum: 86_400 })),
  retryIntervalSec: Type.Optional(Type.Integer({ minimum: 10, maximum: 3600 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30_000 })),
  failureThreshold: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  recoveryThreshold: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  enabled: Type.Optional(Type.Boolean()),
});

const Recent = Type.Object({ ts: DateTime, ok: Type.Boolean(), latencyMs: Type.Integer(), statusCode: Nullable(Type.Integer()), error: Nullable(Type.String()) });
const Monitor = Type.Object({
  id: Uuid,
  projectId: Uuid,
  name: Type.String(),
  check: Type.Record(Type.String(), Type.Unknown()),
  intervalSec: Type.Integer(),
  retryIntervalSec: Type.Integer(),
  timeoutMs: Type.Integer(),
  failureThreshold: Type.Integer(),
  recoveryThreshold: Type.Integer(),
  enabled: Type.Boolean(),
  status: Type.String(),
  statusSince: DateTime,
  inMaintenance: Type.Boolean(),
  lastCheckedAt: Nullable(DateTime),
  lastLatencyMs: Nullable(Type.Integer()),
  lastStatusCode: Nullable(Type.Integer()),
  lastError: Nullable(Type.String()),
  certExpiresAt: Nullable(DateTime),
  uptime24h: Nullable(Type.Number()),
  recent: Type.Array(Recent),
  createdAt: DateTime,
});
const AvailabilitySchema = Type.Object({
  uptimePct: Nullable(Type.Number()),
  downtimeSec: Type.Integer(),
  observedSec: Type.Integer(),
  outages: Type.Integer(),
  checks: Type.Integer(),
  failures: Type.Integer(),
  latencyAvg: Nullable(Type.Number()),
  latencyP50: Nullable(Type.Number()),
  latencyP95: Nullable(Type.Number()),
  latencyP99: Nullable(Type.Number()),
});
const MaintenanceBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  startsAt: DateTime,
  endsAt: DateTime,
  recurrence: Type.Optional(Type.Enum(['none', 'daily', 'weekly'])),
  monitorIds: Type.Optional(Type.Array(Uuid, { maxItems: 500 })),
  hostIds: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 500 })),
});
const Maintenance = Type.Object({
  id: Uuid,
  name: Type.String(),
  startsAt: DateTime,
  endsAt: DateTime,
  recurrence: Type.String(),
  monitorIds: Type.Array(Type.String()),
  hostIds: Type.Array(Type.String()),
  active: Type.Boolean(),
  nextStart: Nullable(DateTime),
});
const Range = Type.Object({ from: Type.Optional(DateTime), to: Type.Optional(DateTime) });

function range(q: Static<typeof Range>, defMs: number, maxMs = 400 * DAY) {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - defMs);
  if (from >= to) throw new AppError('VALIDATION_FAILED', '`from` must be before `to`');
  if (to.getTime() - from.getTime() > maxMs) throw new AppError('VALIDATION_FAILED', 'Time range is too long');
  return { from, to };
}


/** Maintenance intervals per monitor within [from, to). */
export function maintenanceByMonitor(windows: MaintenanceWindow[], monitorIds: string[], from: Date, to: Date): Map<string, Interval[]> {
  const out = new Map<string, Interval[]>();
  for (const id of monitorIds)
    out.set(
      id,
      windows.filter((w) => appliesTo(w, { monitorId: id })).flatMap((w) => occurrences(w, from, to)),
    );
  return out;
}

/** Uptime monitors, their results and reports, and maintenance windows (ADR 0014). */
export async function uptimeRoutes(app: App, s: Services): Promise<void> {
  const testLimit = perCallerLimit(s.limiter, 'monitor-test', 20); // monitor tests per minute per user or key
  const guard = new SsrfGuard({ allowCidrs: s.config.uptime.allowCidrs });
  const box = s.config.encryptionKey ? new SecretBox(s.config.encryptionKey) : null;

  /** Headers and body of a monitor: the encrypted column, plus any still in `config` from before it existed. */
  const storedSecrets = (m: UptimeMonitor): MonitorSecrets => {
    const legacy = splitSecrets(m.config as Record<string, unknown>).secrets;
    if (!m.secretsEnc || !box) return legacy;
    return { ...legacy, ...(JSON.parse(box.decrypt(m.secretsEnc)) as MonitorSecrets) };
  };
  const seal = (secrets: MonitorSecrets): string | null => {
    if (!hasSecrets(secrets)) return null;
    if (!box) throw new AppError('VALIDATION_FAILED', 'Request headers and bodies are stored encrypted: set MOOONI_ENCRYPTION_KEY to use them');
    return box.encrypt(JSON.stringify(secrets));
  };
  /** Check config and encrypted secrets to store for an incoming check (`cur`: the monitor being updated). */
  const toStored = (check: Static<typeof Check>, cur?: UptimeMonitor) => {
    const { kind, ...incoming } = check;
    const { config } = splitSecrets(incoming);
    const secrets = kind === 'http' ? updateSecrets(incoming, cur && cur.kind === 'http' ? storedSecrets(cur) : {}) : {};
    return { kind, config, secretsEnc: seal(secrets) };
  };
  const checkOf = (m: UptimeMonitor) => ({ kind: m.kind, ...maskSecrets(m.config as Record<string, unknown>, m.secretsEnc && box ? storedSecrets(m) : {}) });

  /** Refuses targets the SSRF guard would refuse at check time; a name that does not resolve yet is accepted. */
  async function vet(check: Static<typeof Check>) {
    try {
      if (check.kind === 'http') await guard.assertUrl(check.url);
      else if (check.kind === 'tcp') await guard.resolve(check.host);
      else if (check.server) await guard.resolve(check.server.replace(/^\[|\](:\d+)?$|:\d+$/g, ''));
      else await guard.resolve(check.host); // an internal name is refused; one that does not resolve yet is accepted
    } catch (err) {
      if (err instanceof SsrfError) throw new AppError('VALIDATION_FAILED', err.message);
    }
  }
  const timing = (b: Partial<Static<typeof MonitorBody>>, cur?: UptimeMonitor) => {
    const interval = b.intervalSec ?? cur?.intervalSec ?? 60;
    const timeout = b.timeoutMs ?? cur?.timeoutMs ?? 10_000;
    if (timeout >= interval * 1000) throw new AppError('VALIDATION_FAILED', 'timeoutMs must be shorter than the interval');
  };

  const loadMonitor = async (req: Parameters<typeof projectAccess>[0], projectId: string, monitorId: string, perm: 'telemetry:read' | 'alert:manage') => {
    const { project } = await projectAccess(req, s, projectId, perm);
    const m = await s.prisma.uptimeMonitor.findUnique({ where: { id: monitorId } });
    if (!m || m.projectId !== project.id) throw notFound('Monitor');
    return { project, m, scope: { organizationId: project.organizationId, projectId: project.id } };
  };

  async function present(scope: { organizationId: string; projectId: string }, monitors: UptimeMonitor[]) {
    const ids = monitors.map((m) => m.id);
    const now = new Date();
    const from = new Date(now.getTime() - DAY);
    const windows = await s.prisma.maintenanceWindow.findMany({ where: { projectId: scope.projectId } });
    const [recent, avail] = await Promise.all([
      s.uptime.recent(scope, ids, 30),
      s.uptime.availability(scope, ids, from, now, maintenanceByMonitor(windows, ids, from, now)),
    ]);
    const byId = new Map(avail.map((a) => [a.monitorId, a]));
    return monitors.map((m) => ({
      id: m.id,
      projectId: m.projectId,
      name: m.name,
      check: checkOf(m),
      intervalSec: m.intervalSec,
      retryIntervalSec: m.retryIntervalSec,
      timeoutMs: m.timeoutMs,
      failureThreshold: m.failureThreshold,
      recoveryThreshold: m.recoveryThreshold,
      enabled: m.enabled,
      status: m.status,
      statusSince: m.statusSince.toISOString(),
      inMaintenance: windows.some((w) => appliesTo(w, { monitorId: m.id }) && occurrences(w, now, new Date(now.getTime() + 1)).length > 0),
      lastCheckedAt: m.lastCheckedAt?.toISOString() ?? null,
      lastLatencyMs: m.lastLatencyMs,
      lastStatusCode: m.lastStatusCode,
      lastError: m.lastError,
      certExpiresAt: m.certExpiresAt?.toISOString() ?? null,
      uptime24h: byId.get(m.id)?.uptimePct ?? null,
      recent: (recent.get(m.id) ?? []).reverse(),
      createdAt: m.createdAt.toISOString(),
    }));
  }

  app.get(
    '/projects/:projectId/monitors',
    { schema: { tags: ['uptime'], params: IdParams('projectId'), response: { 200: Type.Object({ data: Type.Array(Monitor) }), ...errorResponses } } },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const monitors = await s.prisma.uptimeMonitor.findMany({ where: { projectId: project.id }, orderBy: { name: 'asc' }, take: 2000 });
      return { data: await present({ organizationId: project.organizationId, projectId: project.id }, monitors) };
    },
  );

  app.post(
    '/projects/:projectId/monitors',
    { schema: { tags: ['uptime'], params: IdParams('projectId'), body: MonitorBody, response: { 201: Type.Object({ data: Monitor }), ...errorResponses } } },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'alert:manage');
      const b = req.body;
      timing(b);
      await vet(b.check);
      const { kind, config, secretsEnc } = toStored(b.check);
      const m = await s.prisma.uptimeMonitor.create({
        data: {
          organizationId: project.organizationId,
          projectId: project.id,
          name: b.name,
          kind,
          config: config as Prisma.InputJsonValue,
          secretsEnc,
          intervalSec: b.intervalSec ?? 60,
          retryIntervalSec: b.retryIntervalSec ?? 20,
          timeoutMs: b.timeoutMs ?? 10_000,
          failureThreshold: b.failureThreshold ?? 3,
          recoveryThreshold: b.recoveryThreshold ?? 1,
          enabled: b.enabled ?? true,
          status: b.enabled === false ? 'paused' : 'unknown',
        },
      });
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'monitor.created', targetType: 'monitor', targetId: m.id, metadata: { name: m.name, kind } });
      return reply.code(201).send({ data: (await present({ organizationId: project.organizationId, projectId: project.id }, [m]))[0]! });
    },
  );

  app.post(
    '/projects/:projectId/monitors/test',
    {
      schema: {
        tags: ['uptime'],
        params: IdParams('projectId'),
        description: 'Runs a check once. With `monitorId`, headers and body left out or sent as "[hidden]" are taken from that monitor.',
        body: Type.Object({ check: Check, timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30_000 })), monitorId: Type.Optional(Uuid) }),
        response: {
          200: Type.Object({
            data: Type.Object({ ok: Type.Boolean(), latencyMs: Type.Integer(), statusCode: Type.Optional(Type.Integer()), error: Type.Optional(Type.String()), certExpiresAt: Type.Optional(DateTime), finalUrl: Type.Optional(Type.String()) }),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      await projectAccess(req, s, req.params.projectId, 'alert:manage');
      await testLimit(req); // each test makes the server contact the target
      let check = req.body.check as CheckConfig;
      if (req.body.monitorId && check.kind === 'http') {
        const { m } = await loadMonitor(req, req.params.projectId, req.body.monitorId, 'alert:manage');
        const { kind: _kind, ...incoming } = req.body.check;
        const { config } = splitSecrets(incoming);
        check = { ...(config as object), ...updateSecrets(incoming, m.kind === 'http' ? storedSecrets(m) : {}), kind: 'http' } as CheckConfig;
      }
      return { data: await runCheck(guard, check, req.body.timeoutMs ?? 10_000) };
    },
  );

  app.get(
    '/projects/:projectId/monitors/:monitorId',
    {
      schema: {
        tags: ['uptime'],
        params: Type.Object({ projectId: Uuid, monitorId: Uuid }),
        response: {
          200: Type.Object({ data: Type.Intersect([Monitor, Type.Object({ availability: Type.Record(Type.String(), AvailabilitySchema) })]) }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const { m, scope } = await loadMonitor(req, req.params.projectId, req.params.monitorId, 'telemetry:read');
      const now = new Date();
      const windows = await s.prisma.maintenanceWindow.findMany({ where: { projectId: m.projectId } });
      const periods = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, '90d': 90 * DAY };
      const entries = await Promise.all(
        Object.entries(periods).map(async ([k, ms]) => {
          const from = new Date(now.getTime() - ms);
          const [a] = await s.uptime.availability(scope, [m.id], from, now, maintenanceByMonitor(windows, [m.id], from, now));
          const { monitorId: _, ...rest } = a!;
          return [k, rest] as const;
        }),
      );
      return { data: { ...(await present(scope, [m]))[0]!, availability: Object.fromEntries(entries) } };
    },
  );

  app.patch(
    '/projects/:projectId/monitors/:monitorId',
    {
      schema: {
        tags: ['uptime'],
        params: Type.Object({ projectId: Uuid, monitorId: Uuid }),
        body: Type.Partial(MonitorBody),
        response: { 200: Type.Object({ data: Monitor }), ...errorResponses },
      },
    },
    async (req) => {
      const { m, scope } = await loadMonitor(req, req.params.projectId, req.params.monitorId, 'alert:manage');
      const b = req.body;
      timing(b, m);
      if (b.check) await vet(b.check);
      const data: Prisma.UptimeMonitorUpdateInput = {};
      if (b.name !== undefined) data.name = b.name;
      if (b.check) {
        const { kind, config, secretsEnc } = toStored(b.check, m);
        data.kind = kind;
        data.config = config as Prisma.InputJsonValue;
        data.secretsEnc = secretsEnc;
      }
      for (const k of ['intervalSec', 'retryIntervalSec', 'timeoutMs', 'failureThreshold', 'recoveryThreshold'] as const)
        if (b[k] !== undefined) data[k] = b[k];
      const now = new Date();
      if (b.enabled === false && m.enabled) {
        Object.assign(data, { enabled: false, status: 'paused', statusSince: now, consecutiveFailures: 0, consecutiveOk: 0 });
        await s.uptime.recordStatus(scope, m.id, now, 'paused', null);
      } else if (b.enabled === true && !m.enabled) {
        Object.assign(data, { enabled: true, status: 'unknown', statusSince: now, consecutiveFailures: 0, consecutiveOk: 0, nextRunAt: now });
      } else if (b.check || b.intervalSec) data.nextRunAt = now;
      const updated = await s.prisma.uptimeMonitor.update({ where: { id: m.id }, data });
      await audit(s.prisma, req, { organizationId: m.organizationId, action: 'monitor.updated', targetType: 'monitor', targetId: m.id, metadata: { fields: Object.keys(b) } });
      return { data: (await present(scope, [updated]))[0]! };
    },
  );

  app.delete(
    '/projects/:projectId/monitors/:monitorId',
    { schema: { tags: ['uptime'], params: Type.Object({ projectId: Uuid, monitorId: Uuid }), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const { m } = await loadMonitor(req, req.params.projectId, req.params.monitorId, 'alert:manage');
      await s.prisma.uptimeMonitor.delete({ where: { id: m.id } });
      await audit(s.prisma, req, { organizationId: m.organizationId, action: 'monitor.deleted', targetType: 'monitor', targetId: m.id, metadata: { name: m.name } });
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/projects/:projectId/monitors/:monitorId/series',
    {
      schema: {
        tags: ['uptime'],
        params: Type.Object({ projectId: Uuid, monitorId: Uuid }),
        querystring: Range,
        response: {
          200: Type.Object({
            data: Type.Object({
              stepSeconds: Type.Integer(),
              points: Type.Array(Type.Object({ ts: DateTime, checks: Type.Integer(), failures: Type.Integer(), latencyAvg: Nullable(Type.Number()), latencyP95: Nullable(Type.Number()) })),
            }),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const { m, scope } = await loadMonitor(req, req.params.projectId, req.params.monitorId, 'telemetry:read');
      const { from, to } = range(req.query, DAY, 31 * DAY);
      return { data: await s.uptime.series(scope, m.id, from, to) };
    },
  );

  app.get(
    '/projects/:projectId/monitors/:monitorId/checks',
    {
      schema: {
        tags: ['uptime'],
        params: Type.Object({ projectId: Uuid, monitorId: Uuid }),
        // One object: with removeAdditional, each allOf branch would strip the other's properties.
        querystring: Type.Object({ ...Range.properties, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })), failures: Type.Optional(Type.Boolean()) }),
        response: { 200: Type.Object({ data: Type.Array(Recent) }), ...errorResponses },
      },
    },
    async (req) => {
      const { m, scope } = await loadMonitor(req, req.params.projectId, req.params.monitorId, 'telemetry:read');
      const { from, to } = range(req.query, DAY, 31 * DAY);
      return { data: await s.uptime.checks(scope, m.id, from, to, req.query.limit ?? 100, req.query.failures ?? false) };
    },
  );

  app.get(
    '/projects/:projectId/monitors/:monitorId/outages',
    {
      schema: {
        tags: ['uptime'],
        params: Type.Object({ projectId: Uuid, monitorId: Uuid }),
        querystring: Range,
        response: { 200: Type.Object({ data: Type.Array(Type.Object({ from: DateTime, to: Nullable(DateTime), durationSec: Type.Integer(), error: Nullable(Type.String()) })) }), ...errorResponses },
      },
    },
    async (req) => {
      const { m, scope } = await loadMonitor(req, req.params.projectId, req.params.monitorId, 'telemetry:read');
      const { from, to } = range(req.query, 30 * DAY);
      return { data: await s.uptime.outages(scope, m.id, from, to) };
    },
  );

  app.get(
    '/projects/:projectId/uptime/report',
    {
      schema: {
        tags: ['uptime'],
        params: IdParams('projectId'),
        querystring: Range,
        response: { 200: Type.Object({ data: Type.Array(Type.Intersect([Type.Object({ monitorId: Uuid, name: Type.String() }), AvailabilitySchema])) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const { from, to } = range(req.query, 30 * DAY);
      const monitors = await s.prisma.uptimeMonitor.findMany({ where: { projectId: project.id }, orderBy: { name: 'asc' }, select: { id: true, name: true } });
      const ids = monitors.map((m) => m.id);
      const windows = await s.prisma.maintenanceWindow.findMany({ where: { projectId: project.id } });
      const scope = { organizationId: project.organizationId, projectId: project.id };
      const avail = await s.uptime.availability(scope, ids, from, to, maintenanceByMonitor(windows, ids, from, to));
      const names = new Map(monitors.map((m) => [m.id, m.name]));
      return { data: avail.map((a) => ({ ...a, name: names.get(a.monitorId)! })) };
    },
  );

  // Maintenance windows
  const presentWindow = (w: MaintenanceWindow) => {
    const now = new Date();
    const next = occurrences(w, now, new Date(now.getTime() + 400 * DAY))[0];
    return {
      id: w.id,
      name: w.name,
      startsAt: w.startsAt.toISOString(),
      endsAt: w.endsAt.toISOString(),
      recurrence: w.recurrence,
      monitorIds: w.monitorIds,
      hostIds: w.hostIds,
      active: !!next && next.from.getTime() <= now.getTime(),
      nextStart: next ? next.from.toISOString() : null,
    };
  };
  app.get(
    '/projects/:projectId/maintenance',
    { schema: { tags: ['uptime'], params: IdParams('projectId'), response: { 200: Type.Object({ data: Type.Array(Maintenance) }), ...errorResponses } } },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const rows = await s.prisma.maintenanceWindow.findMany({ where: { projectId: project.id }, orderBy: { startsAt: 'desc' } });
      return { data: rows.map(presentWindow) };
    },
  );
  app.post(
    '/projects/:projectId/maintenance',
    { schema: { tags: ['uptime'], params: IdParams('projectId'), body: MaintenanceBody, response: { 201: Type.Object({ data: Maintenance }), ...errorResponses } } },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'alert:manage');
      const b = req.body;
      const startsAt = new Date(b.startsAt);
      const endsAt = new Date(b.endsAt);
      if (endsAt <= startsAt) throw new AppError('VALIDATION_FAILED', '`endsAt` must be after `startsAt`');
      const len = endsAt.getTime() - startsAt.getTime();
      if ((b.recurrence === 'daily' && len >= DAY) || (b.recurrence === 'weekly' && len >= 7 * DAY))
        throw new AppError('VALIDATION_FAILED', 'A repeating window must be shorter than its period');
      if (b.monitorIds?.length) {
        const n = await s.prisma.uptimeMonitor.count({ where: { id: { in: b.monitorIds }, projectId: project.id } });
        if (n !== new Set(b.monitorIds).size) throw new AppError('VALIDATION_FAILED', 'Unknown monitor in monitorIds');
      }
      const w = await s.prisma.maintenanceWindow.create({
        data: {
          organizationId: project.organizationId,
          projectId: project.id,
          name: b.name,
          startsAt,
          endsAt,
          recurrence: b.recurrence ?? 'none',
          monitorIds: b.monitorIds ?? [],
          hostIds: b.hostIds ?? [],
          createdById: (req.principal as { userId?: string } | null)?.userId ?? null,
        },
      });
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'maintenance.created', targetType: 'project', targetId: project.id, metadata: { name: w.name } });
      return reply.code(201).send({ data: presentWindow(w) });
    },
  );
  app.delete(
    '/projects/:projectId/maintenance/:windowId',
    { schema: { tags: ['uptime'], params: Type.Object({ projectId: Uuid, windowId: Uuid }), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'alert:manage');
      const w = await s.prisma.maintenanceWindow.findUnique({ where: { id: req.params.windowId } });
      if (!w || w.projectId !== project.id) throw notFound('Maintenance window');
      await s.prisma.maintenanceWindow.delete({ where: { id: w.id } });
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'maintenance.deleted', targetType: 'project', targetId: project.id, metadata: { name: w.name } });
      return reply.code(204).send(null);
    },
  );
}
