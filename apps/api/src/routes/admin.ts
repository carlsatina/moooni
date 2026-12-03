import { Type } from '@fastify/type-provider-typebox';
import type { App, Services } from '../types.ts';
import { DateTime, Nullable, errorResponses } from '../schemas.ts';
import { requireSuperAdmin } from '../plugins/auth.ts';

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
}
