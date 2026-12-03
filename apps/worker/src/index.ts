import type { Config, Logger } from '@moooni/shared';
import { PgQueue } from '@moooni/queue';
import {
  MetricsBuffer,
  PgLogStore,
  PgPlatformMetricsStore,
  PgRetentionManager,
  type Pool,
} from '@moooni/telemetry-storage';
import type { PrismaClient } from '@moooni/database';
import { TelemetryWorker } from './telemetry-worker.ts';
import { Maintenance } from './maintenance.ts';

export { TelemetryWorker, SUPPORTED_EVENT_TYPES } from './telemetry-worker.ts';
export { Maintenance } from './maintenance.ts';
export { runAllMigrations } from './migrate.ts';

export interface WorkerRuntime {
  stop(): Promise<void>;
}

/** Starts all background roles (queue consumers, maintenance). */
export async function startWorker(
  config: Config,
  pool: Pool,
  prisma: PrismaClient,
  logger: Logger,
): Promise<WorkerRuntime> {
  const metrics = new MetricsBuffer(new PgPlatformMetricsStore(pool));
  metrics.start();
  const retention = new PgRetentionManager(pool, config.retention);
  const maintenance = new Maintenance(retention, prisma, logger);
  await maintenance.runOnce(); // partitions must exist before the first insert
  maintenance.start();
  const worker = new TelemetryWorker({
    queue: new PgQueue(pool, { maxPendingEvents: config.ingest.maxQueueEvents }),
    logs: new PgLogStore(pool),
    metrics,
    logger,
    ...config.worker,
  });
  worker.start();
  logger.info({ concurrency: config.worker.concurrency }, 'worker started');
  return {
    async stop() {
      maintenance.stop();
      await worker.stop();
      await metrics.stop();
    },
  };
}
