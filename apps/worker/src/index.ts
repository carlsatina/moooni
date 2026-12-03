import type { Config, Logger } from '@moooni/shared';
import { PgQueue } from '@moooni/queue';
import {
  MetricsBuffer,
  PgAnalyticsStore,
  PgIssueStore,
  PgLogStore,
  PgMetricStore,
  PgPlatformMetricsStore,
  PgRetentionManager,
  FsArtifactStore,
  type Pool,
} from '@moooni/telemetry-storage';
import type { PrismaClient } from '@moooni/database';
import { TelemetryWorker } from './telemetry-worker.ts';
import { Maintenance } from './maintenance.ts';
import { InfraProcessor } from './infra/processor.ts';
import { ErrorProcessor } from './errors/processor.ts';
import { SourceMapSymbolicator, prismaSourceMapLookup } from './errors/sourcemaps.ts';

export { TelemetryWorker, SUPPORTED_EVENT_TYPES } from './telemetry-worker.ts';
export { Maintenance } from './maintenance.ts';
export { InfraProcessor } from './infra/processor.ts';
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
  const analytics = new PgAnalyticsStore(pool);
  const metricStore = new PgMetricStore(pool);
  const maintenance = new Maintenance(retention, analytics, prisma, logger, metricStore);
  await maintenance.runOnce(); // partitions must exist before the first insert
  void maintenance.rollups().catch((err) => logger.error({ err }, 'initial analytics rollup failed'));
  void maintenance.metricRollups().catch((err) => logger.error({ err }, 'initial metric rollup failed'));
  maintenance.start();
  const worker = new TelemetryWorker({
    queue: new PgQueue(pool, { maxPendingEvents: config.ingest.maxQueueEvents }),
    logs: new PgLogStore(pool),
    analytics,
    errors: new ErrorProcessor(
      new PgIssueStore(pool),
      logger,
      new SourceMapSymbolicator(prismaSourceMapLookup(prisma), new FsArtifactStore(config.artifacts.dir)),
    ),
    infra: new InfraProcessor(prisma, metricStore),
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
export { ErrorProcessor, noSymbolication, type Symbolicator } from './errors/processor.ts';
export { SourceMapSymbolicator, prismaSourceMapLookup, type SourceMapLookup } from './errors/sourcemaps.ts';
