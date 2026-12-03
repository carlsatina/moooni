import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Config, Logger } from '@moooni/shared';
import type { PrismaClient } from '@moooni/database';
import { PgQueue } from '@moooni/queue';
import { MetricsBuffer, PgPlatformMetricsStore, type Pool } from '@moooni/telemetry-storage';
import type { EventType } from '@moooni/telemetry-schema';
import { ingestionPlugin } from './plugin.ts';

export { ingestionPlugin, type IngestionDeps } from './plugin.ts';
export { normalizeEvent } from './normalize.ts';
export { KeyResolver } from './key-resolver.ts';

export interface IngestionRuntime {
  register(app: FastifyInstance): Promise<void>;
  stop(): Promise<void>;
}

/** Creates the ingestion runtime; `register` mounts its routes in an encapsulated context. */
export function createIngestion(
  config: Config,
  pool: Pool,
  prisma: PrismaClient,
  logger: Logger,
  supportedTypes: ReadonlySet<EventType>,
): IngestionRuntime {
  const metrics = new MetricsBuffer(new PgPlatformMetricsStore(pool));
  metrics.start();
  const queue = new PgQueue(pool, { maxPendingEvents: config.ingest.maxQueueEvents });
  return {
    async register(app) {
      await app.register(ingestionPlugin, {
        prisma,
        queue,
        metrics,
        logger,
        keyCacheTtlMs: config.ingest.keyCacheTtlMs,
        supportedTypes,
      });
    },
    async stop() {
      await metrics.stop();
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
  const runtime = createIngestion(config, pool, prisma, logger, supportedTypes);
  await runtime.register(app);
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/ready', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
  return { app, runtime };
}
