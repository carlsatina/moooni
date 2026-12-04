import { Type } from '@fastify/type-provider-typebox';
import { AppError } from '@moooni/shared';
import { SEVERITIES, SEVERITY_LEVEL, severityFromLevel } from '@moooni/telemetry-schema';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, errorResponses } from '../schemas.ts';
import { projectAccess, orgScope } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';

const MAX_RANGE_MS = 31 * 86_400_000;

const LogFilters = Type.Object({
  from: Type.Optional(DateTime),
  to: Type.Optional(DateTime),
  minSeverity: Type.Optional(Type.Enum(SEVERITIES)),
  service: Type.Optional(Type.Array(Type.String({ maxLength: 256 }), { maxItems: 20 })),
  environment: Type.Optional(Type.String({ maxLength: 64 })),
  applicationId: Type.Optional(Type.String({ format: 'uuid' })),
  hostId: Type.Optional(Type.String({ maxLength: 256 })),
  containerId: Type.Optional(Type.String({ maxLength: 256 })),
  traceId: Type.Optional(Type.String({ maxLength: 64 })),
  requestId: Type.Optional(Type.String({ maxLength: 256 })),
  q: Type.Optional(Type.String({ maxLength: 500 })),
  attr: Type.Optional(
    Type.Array(Type.String({ pattern: '^[^:]{1,128}:.{0,2048}$' }), {
      maxItems: 10,
      description: 'key:value exact matches',
    }),
  ),
});

const LogItem = Type.Object({
  eventId: Type.String(),
  ts: DateTime,
  receivedAt: DateTime,
  severity: Type.Enum(SEVERITIES),
  applicationId: Nullable(Type.String()),
  service: Nullable(Type.String()),
  environment: Nullable(Type.String()),
  release: Nullable(Type.String()),
  hostId: Nullable(Type.String()),
  containerId: Nullable(Type.String()),
  sessionId: Nullable(Type.String()),
  requestId: Nullable(Type.String()),
  traceId: Nullable(Type.String()),
  spanId: Nullable(Type.String()),
  message: Type.String(),
  attributes: Type.Record(Type.String(), Type.Unknown()),
});

type Filters = {
  from?: string;
  to?: string;
  minSeverity?: (typeof SEVERITIES)[number];
  service?: string[];
  environment?: string;
  applicationId?: string;
  hostId?: string;
  containerId?: string;
  traceId?: string;
  requestId?: string;
  q?: string;
  attr?: string[];
};

function toQuery(organizationId: string, projectId: string, f: Filters) {
  const to = f.to ? new Date(f.to) : new Date();
  const from = f.from ? new Date(f.from) : new Date(to.getTime() - 3_600_000);
  if (from >= to) throw new AppError('VALIDATION_FAILED', '`from` must be before `to`');
  if (to.getTime() - from.getTime() > MAX_RANGE_MS)
    throw new AppError('VALIDATION_FAILED', 'Time range is limited to 31 days');
  const attributes = f.attr?.length
    ? Object.fromEntries(f.attr.map((a) => [a.slice(0, a.indexOf(':')), a.slice(a.indexOf(':') + 1)]))
    : undefined;
  return {
    organizationId,
    projectId,
    from,
    to,
    ...(f.minSeverity ? { minSeverity: SEVERITY_LEVEL[f.minSeverity] } : {}),
    ...(f.service?.length ? { services: f.service } : {}),
    ...(f.environment ? { environment: f.environment } : {}),
    ...(f.applicationId ? { applicationId: f.applicationId } : {}),
    ...(f.hostId ? { hostId: f.hostId } : {}),
    ...(f.containerId ? { containerId: f.containerId } : {}),
    ...(f.traceId ? { traceId: f.traceId } : {}),
    ...(f.requestId ? { requestId: f.requestId } : {}),
    ...(f.q ? { search: f.q } : {}),
    ...(attributes ? { attributes } : {}),
  };
}

const MAX_STREAMS = 100;
const STREAM_MAX_MS = 60 * 60_000;
const LOOKBACK_MS = 30_000;
const EXPORT_MAX_ROWS = 100_000;
let openStreams = 0;

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  // Quote everything; neutralize spreadsheet formula injection.
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
}

export async function telemetryRoutes(app: App, s: Services): Promise<void> {
  app.get(
    '/projects/:projectId/logs/stream',
    {
      schema: {
        tags: ['logs'],
        description:
          'Live tail as Server-Sent Events. `event: logs` carries a JSON array of new log records (arrival order); ' +
          'a comment heartbeat is sent every 15 s; the stream ends after 1 hour (`event: end`). Reconnect to continue.',
        params: IdParams('projectId'),
        querystring: Type.Object({ ...LogFilters.properties }),
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      if (openStreams >= MAX_STREAMS) throw new AppError('RATE_LIMITED', 'Too many live tails are open; try again later');
      const { from: _f, to: _t, ...q } = toQuery(project.organizationId, project.id, req.query as Filters);
      openStreams++;
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      const started = Date.now();
      const seen = new Map<string, number>();
      let closed = false;
      let lastBeat = Date.now();
      req.raw.on('close', () => (closed = true));
      try {
        while (!closed && Date.now() - started < STREAM_MAX_MS) {
          // Re-read a short look-back window: the worker may store events a little after they were received.
          const windowStart = Math.max(started - 2000, Date.now() - LOOKBACK_MS);
          const rows = await s.logs.tail(q, new Date(windowStart), 500);
          const fresh = rows.filter((r) => !seen.has(r.eventId));
          for (const r of fresh) seen.set(r.eventId, Date.parse(r.receivedAt));
          for (const [id, t] of seen) if (t < windowStart) seen.delete(id);
          if (fresh.length) {
            res.write(`event: logs\ndata: ${JSON.stringify(fresh.map((i) => ({ ...i, severity: severityFromLevel(i.severity) })))}\n\n`);
            lastBeat = Date.now();
          } else if (Date.now() - lastBeat > 15_000) {
            res.write(': keep-alive\n\n');
            lastBeat = Date.now();
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
        if (!closed) res.write('event: end\ndata: {}\n\n');
      } catch (err) {
        req.log.error({ err }, 'live tail failed');
        if (!closed) res.write(`event: error\ndata: ${JSON.stringify({ message: 'Live tail failed' })}\n\n`);
      } finally {
        openStreams--;
        res.end();
      }
    },
  );

  app.get(
    '/projects/:projectId/logs/export',
    {
      schema: {
        tags: ['logs'],
        description: `Download matching logs (newest first) as NDJSON or CSV, at most ${EXPORT_MAX_ROWS.toLocaleString('en')} rows. Default range: last hour.`,
        params: IdParams('projectId'),
        querystring: Type.Object({ ...LogFilters.properties, format: Type.Optional(Type.Union([Type.Literal('ndjson'), Type.Literal('csv')])) }),
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const query = toQuery(project.organizationId, project.id, req.query as Filters);
      const format = req.query.format ?? 'ndjson';
      await audit(s.prisma, req, {
        organizationId: project.organizationId,
        action: 'logs.exported',
        targetType: 'project',
        targetId: project.id,
        metadata: { format, from: query.from.toISOString(), to: query.to.toISOString() },
      });
      reply.hijack();
      const res = reply.raw;
      const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
      res.writeHead(200, {
        'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="logs-${project.slug}-${stamp}.${format === 'csv' ? 'csv' : 'ndjson'}"`,
        'cache-control': 'no-store',
      });
      const cols = ['ts', 'severity', 'service', 'environment', 'release', 'hostId', 'containerId', 'requestId', 'traceId', 'spanId', 'message', 'attributes'] as const;
      if (format === 'csv') res.write(cols.join(',') + '\n');
      let closed = false;
      req.raw.on('close', () => (closed = true));
      let cursor: string | undefined;
      let rows = 0;
      try {
        do {
          const page = await s.logs.query({ ...query, limit: 500, ...(cursor ? { cursor } : {}) });
          let chunk = '';
          for (const i of page.items) {
            const rec = { ...i, severity: severityFromLevel(i.severity) };
            chunk += format === 'csv' ? cols.map((c) => csvCell(rec[c])).join(',') + '\n' : JSON.stringify(rec) + '\n';
          }
          rows += page.items.length;
          if (chunk && !res.write(chunk)) await new Promise((r) => res.once('drain', r));
          cursor = page.nextCursor ?? undefined;
        } while (cursor && rows < EXPORT_MAX_ROWS && !closed);
      } catch (err) {
        req.log.error({ err }, 'log export failed');
      } finally {
        res.end();
      }
    },
  );

  app.get(
    '/projects/:projectId/logs',
    {
      schema: {
        tags: ['logs'],
        description: 'Search logs, newest first, keyset-paginated. Default range: last hour.',
        params: IdParams('projectId'),
        querystring: Type.Object({
          ...LogFilters.properties,
          cursor: Type.Optional(Type.String({ maxLength: 500 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        }),
        response: {
          200: Type.Object({ data: Type.Array(LogItem), nextCursor: Nullable(Type.String()) }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const q = req.query as Filters & { cursor?: string; limit?: number };
      const page = await s.logs.query({
        ...toQuery(project.organizationId, project.id, q),
        limit: q.limit ?? 100,
        ...(q.cursor ? { cursor: q.cursor } : {}),
      });
      return {
        data: page.items.map((i) => ({ ...i, severity: severityFromLevel(i.severity) })),
        nextCursor: page.nextCursor,
      };
    },
  );

  app.get(
    '/projects/:projectId/logs/histogram',
    {
      schema: {
        tags: ['logs'],
        params: IdParams('projectId'),
        querystring: Type.Object({
          ...LogFilters.properties,
          buckets: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        }),
        response: {
          200: Type.Object({
            bucketSeconds: Type.Integer(),
            data: Type.Array(
              Type.Object({ ts: DateTime, counts: Type.Record(Type.String(), Type.Integer()) }),
            ),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const q = req.query as Filters & { buckets?: number };
      const h = await s.logs.histogram(toQuery(project.organizationId, project.id, q), q.buckets ?? 60);
      return {
        bucketSeconds: h.bucketSeconds,
        data: h.buckets.map((b) => ({
          ts: b.ts,
          counts: Object.fromEntries(
            Object.entries(b.counts).map(([lvl, n]) => [severityFromLevel(Number(lvl)), n]),
          ),
        })),
      };
    },
  );

  app.get(
    '/projects/:projectId/logs/services',
    {
      schema: {
        tags: ['logs'],
        params: IdParams('projectId'),
        querystring: Type.Object({ from: Type.Optional(DateTime), to: Type.Optional(DateTime) }),
        response: { 200: Type.Object({ data: Type.Array(Type.String()) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const q = toQuery(project.organizationId, project.id, {
        ...(req.query.from
          ? { from: req.query.from }
          : { from: new Date(Date.now() - 7 * 86_400_000).toISOString() }),
        ...(req.query.to ? { to: req.query.to } : {}),
      });
      return { data: await s.logs.services(q, q.from, q.to) };
    },
  );

  app.get(
    '/organizations/:orgId/overview',
    {
      schema: {
        tags: ['organizations'],
        description: 'Live counts for the organization overview page.',
        params: IdParams('orgId'),
        response: {
          200: Type.Object({
            projects: Type.Integer(),
            applications: Type.Integer(),
            activeIngestionKeys: Type.Integer(),
            logs24h: Type.Record(Type.String(), Type.Integer()),
            logs24hTotal: Type.Integer(),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const orgId = req.params.orgId;
      const scope = await orgScope(req, s, orgId, 'telemetry:read');
      const now = new Date();
      const since = new Date(now.getTime() - 86_400_000);
      const severity = async () => {
        if (!scope.projects) return s.logs.severityCounts(orgId, null, since, now);
        const sum: Record<string, number> = {};
        for (const pid of scope.projects)
          for (const [lvl, n] of Object.entries(await s.logs.severityCounts(orgId, pid, since, now))) sum[lvl] = (sum[lvl] ?? 0) + n;
        return sum;
      };
      const [projects, applications, activeIngestionKeys, counts] = await Promise.all([
        s.prisma.project.count({ where: { organizationId: orgId, ...(scope.projects ? { id: { in: [...scope.projects] } } : {}) } }),
        s.prisma.application.count({ where: { organizationId: orgId, ...scope.where() } }),
        s.prisma.apiKey.count({
          where: {
            organizationId: orgId,
            ...scope.where(),
            revokedAt: null,
            type: { in: ['BROWSER_INGEST', 'SERVER_INGEST', 'AGENT'] },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
        }),
        severity(),
      ]);
      const logs24h = Object.fromEntries(
        Object.entries(counts).map(([lvl, n]) => [severityFromLevel(Number(lvl)), n]),
      );
      return {
        projects,
        applications,
        activeIngestionKeys,
        logs24h,
        logs24hTotal: Object.values(counts).reduce((a, b) => a + b, 0),
      };
    },
  );
}
