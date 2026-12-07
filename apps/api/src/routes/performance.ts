import { Type, type Static } from '@fastify/type-provider-typebox';
import { AppError, notFound } from '@moooni/shared';
import type { PerfQuery } from '@moooni/telemetry-storage';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { projectAccess, orgScope } from '../plugins/auth.ts';

const DAY = 86_400_000;
const FRONTEND_OPS = ['pageload', 'navigation'];
const Filters = Type.Object({
  from: Type.Optional(DateTime),
  to: Type.Optional(DateTime),
  environment: Type.Optional(Type.String({ maxLength: 256 })),
  /** backend = everything except page loads / navigations; frontend = only those. */
  kind: Type.Optional(Type.Enum(['all', 'backend', 'frontend'])),
  /** One application of the project, or `none` for transactions sent with keys not tied to an application. */
  application: Type.Optional(Type.Union([Uuid, Type.Literal('none')])),
});
const AppRef = { applicationId: Nullable(Uuid), applicationName: Nullable(Type.String()) };
const Stats = Type.Object({
  count: Type.Integer(),
  throughput: Type.Number(),
  errorRate: Type.Number(),
  avg: Nullable(Type.Number()),
  p50: Nullable(Type.Number()),
  p75: Nullable(Type.Number()),
  p95: Nullable(Type.Number()),
  p99: Nullable(Type.Number()),
});
const Series = Type.Object({ stepSeconds: Type.Integer(), points: Type.Array(Type.Object({ ts: DateTime, count: Type.Integer(), errors: Type.Integer(), p50: Nullable(Type.Number()), p95: Nullable(Type.Number()) })) });
const Sample = Type.Object({ traceId: Type.String(), spanId: Type.String(), ts: DateTime, durationMs: Type.Number(), status: Type.String(), httpStatus: Nullable(Type.Integer()), release: Nullable(Type.String()) });

function query(q: Static<typeof Filters>, scope: { organizationId: string; projectId: string }, defMs = DAY): PerfQuery {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - defMs);
  if (from >= to) throw new AppError('VALIDATION_FAILED', '`from` must be before `to`');
  if (to.getTime() - from.getTime() > 92 * DAY) throw new AppError('VALIDATION_FAILED', 'Time range is limited to 92 days');
  return {
    ...scope,
    from,
    to,
    ...(q.environment ? { environment: q.environment } : {}),
    ...(q.kind === 'frontend' ? { ops: FRONTEND_OPS } : q.kind === 'backend' ? { excludeOps: FRONTEND_OPS } : {}),
    ...(q.application ? { applicationId: q.application === 'none' ? null : q.application } : {}),
  };
}

/** Application performance: transactions, percentiles, Web Vitals and traces (ADR 0016). */
export async function performanceRoutes(app: App, s: Services): Promise<void> {
  const scopeOf = async (req: Parameters<typeof projectAccess>[0], projectId: string) => {
    const { project } = await projectAccess(req, s, projectId, 'telemetry:read');
    return { organizationId: project.organizationId, projectId: project.id };
  };
  /** Adds application names to rows grouped by application. */
  const withAppNames = async <T extends { applicationId: string | null }>(projectId: string, rows: T[]) => {
    const ids = [...new Set(rows.map((r) => r.applicationId).filter((x): x is string => !!x))];
    const apps = ids.length ? await s.prisma.application.findMany({ where: { projectId, id: { in: ids } }, select: { id: true, name: true } }) : [];
    const names = new Map(apps.map((a) => [a.id, a.name]));
    return rows.map((r) => ({ ...r, applicationName: r.applicationId ? (names.get(r.applicationId) ?? null) : null }));
  };

  app.get(
    '/projects/:projectId/performance/overview',
    {
      schema: {
        tags: ['performance'],
        params: IdParams('projectId'),
        querystring: Filters,
        response: { 200: Type.Object({ data: Type.Object({ stats: Type.Intersect([Stats, Type.Object({ exact: Type.Boolean() })]), series: Series }) }), ...errorResponses },
      },
    },
    async (req) => {
      const q = query(req.query, await scopeOf(req, req.params.projectId));
      const [stats, series] = await Promise.all([s.traces.stats(q), s.traces.series(q)]);
      return { data: { stats, series } };
    },
  );

  app.get(
    '/projects/:projectId/performance/transactions',
    {
      schema: {
        tags: ['performance'],
        params: IdParams('projectId'),
        querystring: Type.Object({
          ...Filters.properties,
          sort: Type.Optional(Type.Enum(['impact', 'count', 'p95', 'errorRate'])),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        }),
        response: { 200: Type.Object({ data: Type.Array(Type.Intersect([Stats, Type.Object({ name: Type.String(), op: Type.String(), impact: Type.Number(), ...AppRef })])) }), ...errorResponses },
      },
    },
    async (req) => {
      const q = query(req.query, await scopeOf(req, req.params.projectId));
      return { data: await withAppNames(q.projectId, await s.traces.transactions(q, req.query.sort ?? 'impact', req.query.limit ?? 100)) };
    },
  );

  app.get(
    '/projects/:projectId/performance/transaction',
    {
      schema: {
        tags: ['performance'],
        params: IdParams('projectId'),
        querystring: Type.Object({ ...Filters.properties, name: Type.String({ minLength: 1, maxLength: 512 }) }),
        response: {
          200: Type.Object({
            data: Type.Object({
              name: Type.String(),
              stats: Type.Intersect([Stats, Type.Object({ exact: Type.Boolean() })]),
              series: Series,
              slowest: Type.Array(Sample),
              recent: Type.Array(Sample),
              statusCodes: Type.Array(Type.Object({ status: Nullable(Type.Integer()), count: Type.Integer() })),
            }),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const q = { ...query(req.query, await scopeOf(req, req.params.projectId)), name: req.query.name };
      const [stats, series, slowest, recent, statusCodes] = await Promise.all([
        s.traces.stats(q),
        s.traces.series(q),
        s.traces.samples(q, 'slowest', 20),
        s.traces.samples(q, 'recent', 20),
        s.traces.statusCodes(q),
      ]);
      return { data: { name: req.query.name, stats, series, slowest, recent, statusCodes } };
    },
  );

  app.get(
    '/projects/:projectId/performance/vitals',
    {
      schema: {
        tags: ['performance'],
        params: IdParams('projectId'),
        querystring: Filters,
        response: {
          200: Type.Object({
            data: Type.Array(Type.Object({ name: Type.String(), ...AppRef, count: Type.Integer(), lcp: Nullable(Type.Number()), fcp: Nullable(Type.Number()), cls: Nullable(Type.Number()), inp: Nullable(Type.Number()), ttfb: Nullable(Type.Number()) })),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const q = query(req.query, await scopeOf(req, req.params.projectId), 7 * DAY);
      if (q.to.getTime() - q.from.getTime() > 7 * DAY) throw new AppError('VALIDATION_FAILED', 'Web Vitals are available for up to 7 days');
      return { data: await withAppNames(q.projectId, await s.traces.vitals({ ...q, ops: FRONTEND_OPS })) };
    },
  );

  // ---------- application runtime (Node SDK process metrics, ADR 0017) ----------
  const RuntimeFilters = Type.Object({ from: Type.Optional(DateTime), to: Type.Optional(DateTime), environment: Type.Optional(Type.String({ maxLength: 256 })) });
  const runtimeQuery = async (req: Parameters<typeof projectAccess>[0], projectId: string, q: Static<typeof RuntimeFilters>, service?: string) => {
    const scope = await scopeOf(req, projectId);
    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - DAY);
    if (from >= to) throw new AppError('VALIDATION_FAILED', '`from` must be before `to`');
    if (to.getTime() - from.getTime() > 31 * DAY) throw new AppError('VALIDATION_FAILED', 'Time range is limited to 31 days');
    return { ...scope, from, to, ...(q.environment ? { environment: q.environment } : {}), ...(service !== undefined ? { service } : {}) };
  };

  app.get(
    '/projects/:projectId/runtime',
    {
      schema: {
        tags: ['performance'],
        params: IdParams('projectId'),
        querystring: RuntimeFilters,
        response: {
          200: Type.Object({
            data: Type.Object({
              services: Type.Array(Type.Object({ service: Type.String(), instances: Type.Integer(), lastSeen: DateTime })),
              instances: Type.Array(
                Type.Object({
                  service: Type.String(),
                  environment: Type.String(),
                  hostId: Type.String(),
                  pid: Type.Integer(),
                  runtime: Type.String(),
                  runtimeVersion: Type.String(),
                  release: Nullable(Type.String()),
                  firstSeen: DateTime,
                  lastSeen: DateTime,
                  uptimeSec: Nullable(Type.Number()),
                  cpuPct: Nullable(Type.Number()),
                  rss: Nullable(Type.Number()),
                  heapUsed: Nullable(Type.Number()),
                  heapTotal: Nullable(Type.Number()),
                  eventLoopP99Ms: Nullable(Type.Number()),
                  eventLoopUtilization: Nullable(Type.Number()),
                }),
              ),
            }),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const q = await runtimeQuery(req, req.params.projectId, req.query);
      const [services, instances] = await Promise.all([s.infraMetrics.processServices(q), s.infraMetrics.processInstances(q)]);
      return { data: { services, instances } };
    },
  );

  app.get(
    '/projects/:projectId/runtime/series',
    {
      schema: {
        tags: ['performance'],
        params: IdParams('projectId'),
        querystring: Type.Object({ ...RuntimeFilters.properties, service: Type.String({ maxLength: 256 }) }),
        response: {
          200: Type.Object({
            data: Type.Object({
              stepSeconds: Type.Integer(),
              points: Type.Array(
                Type.Object({
                  ts: DateTime,
                  instances: Type.Integer(),
                  cpu: Nullable(Type.Number()),
                  cpuMax: Nullable(Type.Number()),
                  rss: Nullable(Type.Number()),
                  rssMax: Nullable(Type.Number()),
                  heapUsed: Nullable(Type.Number()),
                  heapTotal: Nullable(Type.Number()),
                  eventLoopP99: Nullable(Type.Number()),
                  eventLoopMax: Nullable(Type.Number()),
                  eventLoopUtilization: Nullable(Type.Number()),
                  gcPauseMsPerMin: Nullable(Type.Number()),
                }),
              ),
            }),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => ({ data: await s.infraMetrics.processSeries(await runtimeQuery(req, req.params.projectId, req.query, req.query.service)) }),
  );

  app.get(
    '/organizations/:orgId/traces/:traceId',
    {
      schema: {
        tags: ['performance'],
        params: Type.Object({ orgId: Uuid, traceId: Type.String({ pattern: '^[0-9a-f]{32}$' }) }),
        response: {
          200: Type.Object({
            data: Type.Object({
              traceId: Type.String(),
              start: DateTime,
              durationMs: Type.Number(),
              transactions: Type.Array(
                Type.Object({
                  projectId: Uuid,
                  projectName: Type.String(),
                  applicationId: Nullable(Uuid),
                  applicationName: Nullable(Type.String()),
                  spanId: Type.String(),
                  parentSpanId: Nullable(Type.String()),
                  ts: DateTime,
                  durationMs: Type.Number(),
                  name: Type.String(),
                  op: Type.String(),
                  status: Type.String(),
                  httpMethod: Nullable(Type.String()),
                  httpStatus: Nullable(Type.Integer()),
                  service: Nullable(Type.String()),
                  environment: Type.String(),
                  release: Nullable(Type.String()),
                  measurements: Type.Object({ lcp: Nullable(Type.Number()), fcp: Nullable(Type.Number()), ttfb: Nullable(Type.Number()), inp: Nullable(Type.Number()), cls: Nullable(Type.Number()) }),
                }),
              ),
              spans: Type.Array(
                Type.Object({
                  transactionSpanId: Type.String(),
                  spanId: Type.String(),
                  parentSpanId: Type.String(),
                  ts: DateTime,
                  durationMs: Type.Number(),
                  op: Type.String(),
                  description: Nullable(Type.String()),
                  status: Nullable(Type.String()),
                  data: Nullable(Type.Record(Type.String(), Type.Unknown())),
                }),
              ),
            }),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const scope = await orgScope(req, s, req.params.orgId, 'telemetry:read');
      const full = await s.traces.trace(req.params.orgId, req.params.traceId);
      // A trace can cross projects: members limited to some projects see their segments only.
      const kept = full.transactions.filter((x) => scope.inScope(x.projectId));
      // Span ids come from senders and are only unique within a project: match on both.
      const keptIds = new Set(kept.map((x) => `${x.projectId}:${x.spanId}`));
      const t = { transactions: kept, spans: full.spans.filter((x) => scope.inScope(x.projectId) && keptIds.has(`${x.projectId}:${x.transactionSpanId}`)) };
      if (!t.transactions.length) throw notFound('Trace');
      const [projects, apps] = await Promise.all([
        s.prisma.project.findMany({ where: { id: { in: [...new Set(t.transactions.map((x) => x.projectId))] } }, select: { id: true, name: true } }),
        s.prisma.application.findMany({ where: { id: { in: t.transactions.map((x) => x.applicationId).filter((x): x is string => !!x) } }, select: { id: true, name: true } }),
      ]);
      const pn = new Map(projects.map((p) => [p.id, p.name]));
      const an = new Map(apps.map((a) => [a.id, a.name]));
      const starts = [...t.transactions.map((x) => Date.parse(x.ts)), ...t.spans.map((x) => Date.parse(x.ts))];
      const ends = [...t.transactions.map((x) => Date.parse(x.ts) + x.durationMs), ...t.spans.map((x) => Date.parse(x.ts) + x.durationMs)];
      const start = Math.min(...starts);
      return {
        data: {
          traceId: req.params.traceId,
          start: new Date(start).toISOString(),
          durationMs: Math.round((Math.max(...ends) - start) * 10) / 10,
          transactions: t.transactions.map(({ eventId: _e, ...x }) => ({ ...x, projectName: pn.get(x.projectId) ?? '', applicationName: x.applicationId ? (an.get(x.applicationId) ?? null) : null })),
          spans: t.spans,
        },
      };
    },
  );
}
