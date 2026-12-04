import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Config, Logger } from '@moooni/shared';
import type { PrismaClient } from '@moooni/database';
import { createQueue, createRateLimiter } from '@moooni/queue';
import { MetricsBuffer, PgPlatformMetricsStore, type Pool } from '@moooni/telemetry-storage';
import type { EventType } from '@moooni/telemetry-schema';
import { ingestionPlugin } from './plugin.ts';
import { DailySalt } from './salt.ts';
import { GeoLookup } from './geo.ts';

export { ingestionPlugin, type IngestionDeps } from './plugin.ts';
export { normalizeEvent } from './normalize.ts';
export { KeyResolver } from './key-resolver.ts';
export { enrichAnalytics, buildRequestContext, visitorHash } from './analytics.ts';
export { DailySalt } from './salt.ts';

export interface IngestionRuntime {
  register(app: FastifyInstance): Promise<void>;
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
      });
    },
    async stop() {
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
