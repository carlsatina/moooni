import { monitorEventLoopDelay } from 'node:perf_hooks';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Config, Logger } from '@moooni/shared';
import type { PrismaClient } from '@moooni/database';
import { createQueue, createRateLimiter } from '@moooni/queue';
import { MetricsBuffer, PgPlatformMetricsStore, PgUsageStore, type Pool } from '@moooni/telemetry-storage';
import type { EventType } from '@moooni/telemetry-schema';
import { ingestionPlugin } from './plugin.ts';
import { DailySalt } from './salt.ts';
import { GeoLookup } from './geo.ts';
import { UsageMeter } from './usage-meter.ts';

export { ingestionPlugin, type IngestionDeps } from './plugin.ts';
export { normalizeEvent } from './normalize.ts';
export { KeyResolver } from './key-resolver.ts';
export { enrichAnalytics, buildRequestContext, visitorHash } from './analytics.ts';
export { DailySalt } from './salt.ts';

export interface IngestionRuntime {
  register(app: FastifyInstance): Promise<void>;
  /** Writes buffered usage counts now (tests, shutdown). */
  flushUsage(): Promise<void>;
  stop(): Promise<void>;
}

/** Creates the ingestion runtime; `register` mounts its routes in an encapsulated context. */
export async function createIngestion(
  config: Config,
  pool: Pool,
  prisma: PrismaClient,
  logger: Logger,
  supportedTypes: ReadonlySet<EventType>,
): Promise<IngestionRuntime> {
  const geo = await GeoLookup.open(config.analytics.geoipDbPath, logger);
  const salt = new DailySalt(prisma);
  const metrics = new MetricsBuffer(new PgPlatformMetricsStore(pool));
  metrics.start();
  const meter = new UsageMeter(new PgUsageStore(pool), logger);
  meter.start();
  // Event-loop delay per 10 s (p99 and max): separates "the process is short of CPU" from "a dependency is slow"
  // when ingest.latency_ms rises (ingest.ratelimit_ms and ingest.enqueue_ms time the Redis/PG calls).
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const loopTimer = setInterval(() => {
    if (loop.count > 0) {
      metrics.observe('ingest.event_loop_p99_ms', loop.percentile(99) / 1e6);
      metrics.observe('ingest.event_loop_max_ms', loop.max / 1e6);
    }
    loop.reset();
  }, 10_000);
  loopTimer.unref();
  const queue = createQueue({ ...config.queue, maxPendingEvents: config.ingest.maxQueueEvents }, pool);
  return {
    async register(app) {
      await app.register(ingestionPlugin, {
        prisma,
        queue,
        metrics,
        logger,
        keyCacheTtlMs: config.ingest.keyCacheTtlMs,
        supportedTypes,
        salt,
        geo,
        rateLimiter: createRateLimiter(queue, logger),
        usage: meter,
      });
    },
    flushUsage: () => meter.flush(),
    async stop() {
      await meter.stop();
      clearInterval(loopTimer);
      loop.disable();
      await metrics.stop();
      await queue.close();
    },
  };
}

/** Standalone ingestion server (production profile). */
export async function buildIngestionServer(
  config: Config,
  pool: Pool,
  prisma: PrismaClient,
  logger: Logger,
  supportedTypes: ReadonlySet<EventType>,
): Promise<{ app: FastifyInstance; runtime: IngestionRuntime }> {
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    trustProxy: config.trustProxy,
    disableRequestLogging: true,
  });
  const runtime = await createIngestion(config, pool, prisma, logger, supportedTypes);
  await runtime.register(app);
  app.get('/health', { logLevel: 'silent' }, async () => ({ status: 'ok' }));
  app.get('/ready', { logLevel: 'silent' }, async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
  return { app, runtime };
}
