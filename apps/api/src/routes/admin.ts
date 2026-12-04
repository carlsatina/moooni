import { Type } from '@fastify/type-provider-typebox';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { audit } from '../services/audit.ts';
import { monthStartDay } from './usage.ts';
import { requireSuperAdmin } from '../plugins/auth.ts';
import { notFound } from '../util.ts';

const METRICS = [
  'ingest.requests',
  'ingest.requests.unauthorized',
  'ingest.requests.bad',
  'ingest.requests.too_large',
  'ingest.requests.error',
  'ingest.events.accepted',
  'ingest.events.rejected',
  'ingest.events.rate_limited',
  'ingest.events.dropped_overload',
  'ingest.events.quota_exceeded',
  'ingest.events.org_suspended',
  'ingest.latency_ms.sum',
  'ingest.latency_ms.count',
  'ingest.latency_ms.le_10',
  'ingest.latency_ms.le_50',
  'ingest.latency_ms.le_100',
  'ingest.latency_ms.le_250',
  'ingest.latency_ms.le_1000',
  'ingest.latency_ms.le_inf',
  'worker.events.written',
  'worker.events.duplicate',
  'worker.events.unsupported',
  'worker.jobs.retried',
  'worker.jobs.dead',
  'worker.write_ms.sum',
  'worker.write_ms.count',
  'worker.lag_ms.sum',
  'worker.lag_ms.count',
];

export async function adminRoutes(app: App, s: Services): Promise<void> {
  app.get(
    '/admin/system',
    {
      schema: {
        tags: ['admin'],
        description: 'Platform self-monitoring (super administrators only).',
        querystring: Type.Object({ minutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 1440 })) }),
        response: {
          200: Type.Object({
            queue: Type.Object({
              pendingJobs: Type.Integer(),
              pendingEvents: Type.Integer(),
              oldestPendingAgeMs: Nullable(Type.Integer()),
              deadLetterJobs: Type.Integer(),
            }),
            totals: Type.Object({
              organizations: Type.Integer(),
              users: Type.Integer(),
              projects: Type.Integer(),
              apiKeys: Type.Integer(),
            }),
            storage: Type.Object({ databaseBytes: Type.Integer(), logsBytes: Type.Integer() }),
            process: Type.Object({
              rssBytes: Type.Integer(),
              heapUsedBytes: Type.Integer(),
              uptimeSec: Type.Integer(),
              cpuUserMicros: Type.Integer(),
              cpuSystemMicros: Type.Integer(),
            }),
            series: Type.Array(Type.Object({ metric: Type.String(), ts: DateTime, value: Type.Number() })),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      requireSuperAdmin(req);
      const minutes = req.query.minutes ?? 60;
      const to = new Date(Date.now() + 60_000);
      const from = new Date(to.getTime() - minutes * 60_000);
      const [queue, organizations, users, projects, apiKeys, sizes, series] = await Promise.all([
        s.queue.stats(),
        s.prisma.organization.count(),
        s.prisma.user.count(),
        s.prisma.project.count(),
        s.prisma.apiKey.count({ where: { revokedAt: null } }),
        s.pool.query<{ db: string; logs: string }>(
          `SELECT pg_database_size(current_database())::bigint AS db,
                  coalesce((SELECT sum(pg_total_relation_size(c.oid)) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
                            JOIN pg_class p ON p.oid = i.inhparent JOIN pg_namespace n ON n.oid = p.relnamespace
                            WHERE n.nspname = 'telemetry' AND p.relname = 'logs'), 0)::bigint AS logs`,
        ),
        s.platformMetrics.series(METRICS, from, to),
      ]);
      const mem = process.memoryUsage();
      const cpu = process.cpuUsage();
      return {
        queue: {
          ...queue,
          oldestPendingAgeMs: queue.oldestPendingAgeMs === null ? null : Math.round(queue.oldestPendingAgeMs),
        },
        totals: { organizations, users, projects, apiKeys },
        storage: {
          databaseBytes: Number(sizes.rows[0]?.db ?? 0),
          logsBytes: Number(sizes.rows[0]?.logs ?? 0),
        },
        process: {
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          uptimeSec: Math.round(process.uptime()),
          cpuUserMicros: cpu.user,
          cpuSystemMicros: cpu.system,
        },
        series,
      };
    },
  );

  const AdminOrg = Type.Object({
    id: Uuid,
    name: Type.String(),
    slug: Type.String(),
    createdAt: DateTime,
    members: Type.Integer(),
    projects: Type.Integer(),
    monthToDate: Type.Integer(),
    monthlyEventQuota: Nullable(Type.Integer()),
    suspendedAt: Nullable(DateTime),
    suspendedReason: Nullable(Type.String()),
  });
  const orgRow = async (ids?: string[]) => {
    const orgs = await s.prisma.organization.findMany({
      where: ids ? { id: { in: ids } } : undefined,
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { memberships: true, projects: true } } },
    });
    const now = Date.now();
    const usage = await s.usage.totals(orgs.map((o) => o.id), monthStartDay(now), new Date(now).toISOString().slice(0, 10));
    return orgs.map((o) => ({
      id: o.id,
      name: o.name,
      slug: o.slug,
      createdAt: o.createdAt.toISOString(),
      members: o._count.memberships,
      projects: o._count.projects,
      monthToDate: usage.get(o.id) ?? 0,
      monthlyEventQuota: o.monthlyEventQuota === null ? null : Number(o.monthlyEventQuota),
      suspendedAt: o.suspendedAt?.toISOString() ?? null,
      suspendedReason: o.suspendedReason,
    }));
  };

  app.get(
    '/admin/organizations',
    {
      schema: {
        tags: ['admin'],
        description: 'Every organization with its size, usage this month and limits (super administrators only).',
        response: { 200: Type.Object({ data: Type.Array(AdminOrg) }), ...errorResponses },
      },
    },
    async (req) => {
      requireSuperAdmin(req);
      return { data: await orgRow() };
    },
  );

  app.patch(
    '/admin/organizations/:orgId',
    {
      schema: {
        tags: ['admin'],
        description:
          'Set the monthly event quota (null = unlimited) or suspend / resume ingestion. Applies to ingestion within the key cache TTL.',
        params: IdParams('orgId'),
        body: Type.Object(
          {
            monthlyEventQuota: Type.Optional(Nullable(Type.Integer({ minimum: 0, maximum: 1e15 }))),
            suspended: Type.Optional(Type.Boolean()),
            suspendedReason: Type.Optional(Nullable(Type.String({ maxLength: 500 }))),
          },
          { minProperties: 1 },
        ),
        response: { 200: Type.Object({ data: AdminOrg }), ...errorResponses },
      },
    },
    async (req) => {
      requireSuperAdmin(req);
      const id = req.params.orgId;
      const before = await s.prisma.organization.findUnique({ where: { id } });
      if (!before) throw notFound('Organization');
      const b = req.body;
      const data: { monthlyEventQuota?: bigint | null; suspendedAt?: Date | null; suspendedReason?: string | null } = {};
      if (b.monthlyEventQuota !== undefined) data.monthlyEventQuota = b.monthlyEventQuota === null ? null : BigInt(b.monthlyEventQuota);
      if (b.suspended !== undefined) {
        data.suspendedAt = b.suspended ? (before.suspendedAt ?? new Date()) : null;
        if (!b.suspended) data.suspendedReason = null;
      }
      if (b.suspendedReason !== undefined && b.suspended !== false) data.suspendedReason = b.suspendedReason;
      await s.prisma.organization.update({ where: { id }, data });
      await audit(s.prisma, req, {
        organizationId: id,
        action: 'organization.limits_updated',
        targetType: 'organization',
        targetId: id,
        metadata: {
          before: { monthlyEventQuota: before.monthlyEventQuota === null ? null : Number(before.monthlyEventQuota), suspended: before.suspendedAt !== null },
          after: {
            monthlyEventQuota: data.monthlyEventQuota === undefined ? undefined : data.monthlyEventQuota === null ? null : Number(data.monthlyEventQuota),
            suspended: data.suspendedAt === undefined ? undefined : data.suspendedAt !== null,
            reason: data.suspendedReason ?? undefined,
          },
        },
      });
      return { data: (await orgRow([id]))[0]! };
    },
  );
}
