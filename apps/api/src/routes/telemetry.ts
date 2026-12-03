import { Type } from '@fastify/type-provider-typebox';
import { AppError } from '@moooni/shared';
import { SEVERITIES, SEVERITY_LEVEL, severityFromLevel } from '@moooni/telemetry-schema';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, errorResponses } from '../schemas.ts';
import { orgAccess, projectAccess } from '../plugins/auth.ts';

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

export async function telemetryRoutes(app: App, s: Services): Promise<void> {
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
      await orgAccess(req, s, orgId, 'telemetry:read');
      const now = new Date();
      const [projects, applications, activeIngestionKeys, counts] = await Promise.all([
        s.prisma.project.count({ where: { organizationId: orgId } }),
        s.prisma.application.count({ where: { organizationId: orgId } }),
        s.prisma.apiKey.count({
          where: {
            organizationId: orgId,
            revokedAt: null,
            type: { in: ['BROWSER_INGEST', 'SERVER_INGEST', 'AGENT'] },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
        }),
        s.logs.severityCounts(orgId, null, new Date(now.getTime() - 86_400_000), now),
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
