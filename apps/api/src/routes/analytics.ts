import { Type, type Static } from '@fastify/type-provider-typebox';
import { AppError, decodeCursor, encodeCursor, forbidden, notFound } from '@moooni/shared';
import { ANALYTICS_DIMENSIONS, type AnalyticsFilter, type AnalyticsSummary, type FunnelStep } from '@moooni/telemetry-storage';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { projectAccess } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';

const DAY = 86_400_000;
const MAX_RANGE_MS = 400 * DAY;
const Str = (max = 1024) => Type.Optional(Type.String({ minLength: 1, maxLength: max }));

const Filters = Type.Object({
  from: Type.Optional(DateTime),
  to: Type.Optional(DateTime),
  applicationId: Type.Optional(Type.String({ format: 'uuid' })),
  environment: Str(64),
  path: Str(),
  referrer: Str(255),
  utmSource: Str(200),
  utmMedium: Str(200),
  utmCampaign: Str(200),
  country: Str(2),
  browser: Str(64),
  os: Str(64),
  device: Str(16),
  event: Str(200),
});
type FilterQuery = Static<typeof Filters>;

const Summary = Type.Object({
  pageviews: Type.Integer(),
  events: Type.Integer(),
  visitors: Type.Integer({ description: 'Estimated unique visitors (daily cookie-free hash), not exact people' }),
  sessions: Type.Integer(),
  bounceRate: Type.Number({ description: '0..1, sessions with at most one page view' }),
  avgSessionDurationSec: Type.Number(),
  pagesPerSession: Type.Number(),
});

const Goal = Type.Object({
  id: Uuid,
  projectId: Uuid,
  applicationId: Nullable(Uuid),
  name: Type.String(),
  type: Type.Union([Type.Literal('PATH'), Type.Literal('EVENT')]),
  value: Type.String(),
  createdAt: DateTime,
});

function range(q: { from?: string; to?: string }, defaultDays = 7): { from: Date; to: Date } {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - defaultDays * DAY);
  if (from >= to) throw new AppError('VALIDATION_FAILED', '`from` must be before `to`');
  if (to.getTime() - from.getTime() > MAX_RANGE_MS) throw new AppError('VALIDATION_FAILED', 'Time range may not exceed 400 days');
  return { from, to };
}

function toFilter(organizationId: string, projectId: string, q: FilterQuery): AnalyticsFilter {
  const { from, to } = range(q);
  const f: AnalyticsFilter = { organizationId, projectId, from, to };
  for (const k of ['applicationId', 'environment', 'path', 'referrer', 'utmSource', 'utmMedium', 'utmCampaign', 'browser', 'os', 'device', 'event'] as const) {
    if (q[k]) f[k] = q[k];
  }
  if (q.country) f.country = q.country.toUpperCase();
  return f;
}

function derive(s: AnalyticsSummary): Static<typeof Summary> {
  const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 1000 : 0);
  return {
    pageviews: s.pageviews,
    events: s.events,
    visitors: s.visitors,
    sessions: s.sessions,
    bounceRate: ratio(s.bounces, s.sessions),
    avgSessionDurationSec: ratio(s.totalDurationSec, s.sessions),
    pagesPerSession: ratio(s.pageviews, s.sessions),
  };
}

function parseStep(raw: string): FunnelStep {
  const i = raw.indexOf(':');
  const type = raw.slice(0, i);
  const value = raw.slice(i + 1);
  if (i < 1 || (type !== 'path' && type !== 'event') || !value) throw new AppError('VALIDATION_FAILED', `Invalid funnel step "${raw}" (use path:/x or event:name)`);
  return { type, value };
}

const SessionRow = Type.Object({
  sessionId: Type.String(),
  firstSeen: DateTime,
  lastSeen: DateTime,
  pageviews: Type.Integer(),
  events: Type.Integer(),
  durationSec: Type.Integer(),
  entry: Nullable(Type.String()),
  exit: Nullable(Type.String()),
  referrer: Nullable(Type.String()),
  country: Nullable(Type.String()),
  browser: Nullable(Type.String()),
  os: Nullable(Type.String()),
  device: Nullable(Type.String()),
});
const SessionDetail = Type.Object({
  sessionId: Type.String(),
  events: Type.Array(
    Type.Object({
      ts: DateTime,
      type: Type.Union([Type.Literal('pageview'), Type.Literal('event')]),
      path: Type.String(),
      title: Nullable(Type.String()),
      name: Nullable(Type.String()),
      referrer: Nullable(Type.String()),
      properties: Nullable(Type.Record(Type.String(), Type.Unknown())),
    }),
  ),
  errors: Type.Array(Type.Object({ eventId: Uuid, issueId: Uuid, ts: DateTime, title: Type.String(), level: Type.String() })),
});
const SESSIONS_OFF = 'Individual sessions are turned off for this organization (Settings → Organization)';

export async function analyticsRoutes(app: App, s: Services): Promise<void> {
  const access = async (req: Parameters<typeof projectAccess>[0], projectId: string) =>
    (await projectAccess(req, s, projectId, 'telemetry:read')).project;
  /** ADR 0042: organizations can turn the per-session views off; totals stay available. */
  const sessionsAllowed = async (organizationId: string) =>
    (await s.prisma.organization.findUnique({ where: { id: organizationId }, select: { analyticsSessions: true } }))?.analyticsSessions ?? false;

  app.get(
    '/projects/:projectId/analytics/sessions',
    {
      schema: {
        tags: ['analytics'],
        description:
          'Visits (cookie-free sessions: one browser tab, ended by 30 minutes without activity), newest first. A filter or search selects sessions with a matching event; each session is shown whole. 403 when the organization turned individual sessions off.',
        params: IdParams('projectId'),
        querystring: Type.Object({
          ...Filters.properties,
          search: Str(200),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 50 })),
          cursor: Type.Optional(Type.String({ maxLength: 512 })),
        }),
        response: { 200: Type.Object({ data: Type.Array(SessionRow), total: Type.Integer(), nextCursor: Nullable(Type.String()) }), ...errorResponses },
      },
    },
    async (req) => {
      const p = await access(req, req.params.projectId);
      if (!(await sessionsAllowed(p.organizationId))) throw forbidden(SESSIONS_OFF);
      const limit = req.query.limit ?? 50;
      let after: { lastSeen: Date; sessionId: string } | undefined;
      if (req.query.cursor) {
        const [t, id] = decodeCursor(req.query.cursor, 2);
        if (typeof t !== 'number' || typeof id !== 'string') throw new AppError('BAD_REQUEST', 'Invalid cursor');
        after = { lastSeen: new Date(t), sessionId: id };
      }
      const r = await s.analytics.sessions({ ...toFilter(p.organizationId, p.id, req.query), search: req.query.search, limit: limit + 1, after });
      const items = r.items.slice(0, limit);
      const last = items.at(-1);
      return { data: items, total: r.total, nextCursor: r.items.length > limit && last ? encodeCursor([Date.parse(last.lastSeen), last.sessionId]) : null };
    },
  );

  app.get(
    '/projects/:projectId/analytics/sessions/:sessionId',
    {
      schema: {
        tags: ['analytics'],
        description: "A session's page views and custom events in order, and the errors the browser SDK reported in it. `from`/`to` bound the search (default: the last 30 days).",
        params: Type.Object({ projectId: Uuid, sessionId: Type.String({ minLength: 1, maxLength: 128 }) }),
        querystring: Type.Object({ from: Type.Optional(DateTime), to: Type.Optional(DateTime) }),
        response: { 200: Type.Object({ data: SessionDetail }), ...errorResponses },
      },
    },
    async (req) => {
      const p = await access(req, req.params.projectId);
      if (!(await sessionsAllowed(p.organizationId))) throw forbidden(SESSIONS_OFF);
      const { from, to } = range(req.query, 30);
      const scope = { organizationId: p.organizationId, projectId: p.id };
      // A day on either side: a visit that started before the range or went on after it is shown whole.
      const events = await s.analytics.sessionEvents({ ...scope, from: new Date(from.getTime() - DAY), to: new Date(to.getTime() + DAY) }, req.params.sessionId);
      if (!events.length) throw notFound('Session');
      const first = Date.parse(events[0]!.ts);
      const last = Date.parse(events.at(-1)!.ts);
      const errors = await s.issues.sessionErrors(scope, req.params.sessionId, new Date(first - 5 * 60_000), new Date(last + 30 * 60_000));
      return { data: { sessionId: req.params.sessionId, events, errors } };
    },
  );

  app.get(
    '/projects/:projectId/analytics/summary',
    {
      schema: {
        tags: ['analytics'],
        description: 'Headline metrics for the range, plus the same metrics for the preceding range of equal length.',
        params: IdParams('projectId'),
        querystring: Filters,
        response: { 200: Type.Object({ data: Summary, previous: Summary, source: Type.String() }), ...errorResponses },
      },
    },
    async (req) => {
      const p = await access(req, req.params.projectId);
      const f = toFilter(p.organizationId, p.id, req.query);
      const len = f.to.getTime() - f.from.getTime();
      const [cur, prev] = await Promise.all([
        s.analytics.summary(f),
        s.analytics.summary({ ...f, from: new Date(f.from.getTime() - len), to: f.from }),
      ]);
      return { data: derive(cur), previous: derive(prev), source: cur.source };
    },
  );

  app.get(
    '/projects/:projectId/analytics/timeseries',
    {
      schema: {
        tags: ['analytics'],
        params: IdParams('projectId'),
        querystring: Type.Object({
          ...Filters.properties,
          unit: Type.Optional(Type.Union([Type.Literal('hour'), Type.Literal('day')])),
          tz: Type.Optional(Type.String({ maxLength: 64, pattern: '^[A-Za-z0-9_+\\-/]+$' })),
        }),
        response: {
          200: Type.Object({
            unit: Type.String(),
            data: Type.Array(Type.Object({ ts: DateTime, pageviews: Type.Integer(), visitors: Type.Integer(), sessions: Type.Integer() })),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const p = await access(req, req.params.projectId);
      const f = toFilter(p.organizationId, p.id, req.query);
      const unit = req.query.unit ?? (f.to.getTime() - f.from.getTime() <= 2 * DAY ? 'hour' : 'day');
      if (unit === 'hour' && f.to.getTime() - f.from.getTime() > 31 * DAY)
        throw new AppError('VALIDATION_FAILED', 'Hourly resolution is limited to 31 days');
      const tz = req.query.tz ?? 'UTC';
      try {
        new Intl.DateTimeFormat('en', { timeZone: tz });
      } catch {
        throw new AppError('VALIDATION_FAILED', `Unknown time zone "${tz}"`);
      }
      return { unit, data: await s.analytics.timeseries(f, unit, tz) };
    },
  );

  app.get(
    '/projects/:projectId/analytics/breakdown/:dimension',
    {
      schema: {
        tags: ['analytics'],
        params: Type.Object({ projectId: Uuid, dimension: Type.Union(ANALYTICS_DIMENSIONS.map((d) => Type.Literal(d))) }),
        querystring: Type.Object({ ...Filters.properties, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }),
        response: {
          200: Type.Object({
            data: Type.Array(
              Type.Object({ value: Type.String(), pageviews: Type.Integer(), events: Type.Integer(), visitors: Type.Integer(), sessions: Type.Integer() }),
            ),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const p = await access(req, req.params.projectId);
      return { data: await s.analytics.breakdown(toFilter(p.organizationId, p.id, req.query), req.params.dimension, req.query.limit ?? 10) };
    },
  );

  const TopList = Type.Array(Type.Object({ value: Type.String(), visitors: Type.Integer() }));
  app.get(
    '/projects/:projectId/analytics/realtime',
    {
      schema: {
        tags: ['analytics'],
        description: 'Visitors active in the last 5 minutes and activity over the last 30 minutes.',
        params: IdParams('projectId'),
        querystring: Type.Object({ applicationId: Type.Optional(Type.String({ format: 'uuid' })) }),
        response: {
          200: Type.Object({
            visitors: Type.Integer(),
            pageviews: Type.Integer(),
            series: Type.Array(Type.Object({ ts: DateTime, pageviews: Type.Integer() })),
            pages: TopList,
            referrers: TopList,
            countries: TopList,
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const p = await access(req, req.params.projectId);
      return s.analytics.realtime({
        organizationId: p.organizationId,
        projectId: p.id,
        ...(req.query.applicationId ? { applicationId: req.query.applicationId } : {}),
      });
    },
  );

  app.get(
    '/projects/:projectId/analytics/funnel',
    {
      schema: {
        tags: ['analytics'],
        description: 'Sessions completing each step in order within `windowMinutes` of the first step.',
        params: IdParams('projectId'),
        querystring: Type.Object({
          ...Filters.properties,
          step: Type.Array(Type.String({ minLength: 3, maxLength: 1030 }), { minItems: 2, maxItems: 8, description: 'path:/pricing or event:signup' }),
          windowMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_080 })),
        }),
        response: {
          200: Type.Object({
            data: Type.Array(Type.Object({ type: Type.String(), value: Type.String(), sessions: Type.Integer(), conversion: Type.Number(), dropOff: Type.Integer() })),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const p = await access(req, req.params.projectId);
      const steps = req.query.step.map(parseStep);
      const rows = await s.analytics.funnel(toFilter(p.organizationId, p.id, req.query), steps, req.query.windowMinutes ?? 60);
      const first = rows[0]?.sessions ?? 0;
      return {
        data: rows.map((r, i) => ({
          ...steps[i]!,
          sessions: r.sessions,
          conversion: first ? Math.round((r.sessions / first) * 1000) / 1000 : 0,
          dropOff: i === 0 ? 0 : rows[i - 1]!.sessions - r.sessions,
        })),
      };
    },
  );

  app.get(
    '/projects/:projectId/analytics/journeys',
    {
      schema: {
        tags: ['analytics'],
        description: 'Most common page-to-page transitions within sessions.',
        params: IdParams('projectId'),
        querystring: Type.Object({ ...Filters.properties, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }),
        response: {
          200: Type.Object({ data: Type.Array(Type.Object({ from: Type.String(), to: Type.String(), sessions: Type.Integer() })) }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const p = await access(req, req.params.projectId);
      return { data: await s.analytics.journeys(toFilter(p.organizationId, p.id, req.query), req.query.limit ?? 50) };
    },
  );

  // ---- goals ----
  const goalIso = (g: { id: string; projectId: string; applicationId: string | null; name: string; type: 'PATH' | 'EVENT'; value: string; createdAt: Date }) => ({
    id: g.id,
    projectId: g.projectId,
    applicationId: g.applicationId,
    name: g.name,
    type: g.type,
    value: g.value,
    createdAt: g.createdAt.toISOString(),
  });

  app.get(
    '/projects/:projectId/goals',
    {
      schema: {
        tags: ['analytics'],
        params: IdParams('projectId'),
        querystring: Filters,
        response: {
          200: Type.Object({ data: Type.Array(Type.Object({ ...Goal.properties, sessions: Type.Integer(), conversions: Type.Integer(), conversionRate: Type.Number() })) }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const p = await access(req, req.params.projectId);
      const goals = await s.prisma.goal.findMany({ where: { projectId: p.id }, orderBy: { createdAt: 'asc' } });
      const f = toFilter(p.organizationId, p.id, req.query);
      const stats = new Map((await s.analytics.goals(f, goals)).map((g) => [g.id, g]));
      return {
        data: goals.map((g) => {
          const st = stats.get(g.id);
          const sessions = st?.sessions ?? 0;
          const conversions = st?.conversions ?? 0;
          return { ...goalIso(g), sessions, conversions, conversionRate: sessions ? Math.round((conversions / sessions) * 1000) / 1000 : 0 };
        }),
      };
    },
  );

  app.post(
    '/projects/:projectId/goals',
    {
      schema: {
        tags: ['analytics'],
        params: IdParams('projectId'),
        body: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 100 }),
          type: Type.Union([Type.Literal('PATH'), Type.Literal('EVENT')]),
          value: Type.String({ minLength: 1, maxLength: 1024 }),
          applicationId: Type.Optional(Uuid),
        }),
        response: { 201: Type.Object({ data: Goal }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:manage');
      if (req.body.applicationId) {
        const a = await s.prisma.application.findFirst({ where: { id: req.body.applicationId, projectId: project.id } });
        if (!a) throw notFound('Application');
      }
      const g = await s.prisma.goal.create({
        data: {
          organizationId: project.organizationId,
          projectId: project.id,
          applicationId: req.body.applicationId ?? null,
          name: req.body.name,
          type: req.body.type,
          value: req.body.value,
        },
      });
      await audit(s.prisma, req, { organizationId: g.organizationId, action: 'goal.created', targetType: 'goal', targetId: g.id, metadata: { name: g.name } });
      return reply.code(201).send({ data: goalIso(g) });
    },
  );

  app.delete(
    '/goals/:goalId',
    { schema: { tags: ['analytics'], params: IdParams('goalId'), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const g = await s.prisma.goal.findUnique({ where: { id: req.params.goalId } });
      if (!g) throw notFound('Goal');
      await projectAccess(req, s, g.projectId, 'project:manage').catch((err) => {
        throw err instanceof AppError && err.code === 'NOT_FOUND' ? notFound('Goal') : err;
      });
      await s.prisma.goal.delete({ where: { id: g.id } });
      await audit(s.prisma, req, { organizationId: g.organizationId, action: 'goal.deleted', targetType: 'goal', targetId: g.id, metadata: { name: g.name } });
      return reply.code(204).send(null);
    },
  );
}
