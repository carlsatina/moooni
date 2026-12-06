import { SecretBox, platformRetention, type Config, type Logger } from '@moooni/shared';
import { coalesce } from './coalesce.ts';
import { createQueue } from '@moooni/queue';
import {
  MetricsBuffer,
  PgAnalyticsStore,
  PgIssueStore,
  PgLogStore,
  PgMetricStore,
  PgUptimeStore,
  PgTraceStore,
  PgPlatformMetricsStore,
  PgRetentionManager,
  PgUsageStore,
  createArtifactStore,
  type Pool, ChLogStore, ChAnalyticsStore, ChMetricStore, ChTraceStore, ChIssueStore, ChUptimeStore, createClickHouse, applyClickHouseRetention, TenantRetentionPurge } from '@moooni/telemetry-storage';
import { TenantRetentionJob } from './tenant-retention.ts';
import type { PrismaClient } from '@moooni/database';
import { TelemetryWorker, prismaLiveProjects } from './telemetry-worker.ts';
import { Maintenance, type Exclusive } from './maintenance.ts';
import { BillingJob } from './billing.ts';
import { InfraProcessor } from './infra/processor.ts';
import { TraceProcessor } from './traces/processor.ts';
import { UptimeScheduler } from './uptime/scheduler.ts';
import { AlertEngine } from './alerts/engine.ts';
import { AlertRunner } from './alerts/runner.ts';
import { NotificationSender } from '@moooni/notifications';
import { SsrfGuard } from '@moooni/uptime';
import { ErrorProcessor, prismaOwnerLookup } from './errors/processor.ts';
import { SourceMapSymbolicator, prismaSourceMapLookup } from './errors/sourcemaps.ts';

export { TelemetryWorker, SUPPORTED_EVENT_TYPES, prismaLiveProjects } from './telemetry-worker.ts';
export { Maintenance } from './maintenance.ts';
export { BillingJob, backoffMs } from './billing.ts';
export { TenantRetentionJob } from './tenant-retention.ts';
export { InfraProcessor } from './infra/processor.ts';
export { TraceProcessor } from './traces/processor.ts';
export { UptimeScheduler, type StatusChange } from './uptime/scheduler.ts';
export { AlertEngine, keyTarget, type Target } from './alerts/engine.ts';
export { AlertRunner } from './alerts/runner.ts';
export { evaluate, RULE_KINDS, type RuleKind, type RuleConfig } from './alerts/evaluators.ts';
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
  const clickhouse = config.storage.driver === 'clickhouse' ? createClickHouse(config.storage.clickhouseUrl!) : undefined;
  if (clickhouse) await applyClickHouseRetention(clickhouse, config.retention);
  const logStore = clickhouse ? new ChLogStore(clickhouse) : new PgLogStore(pool);
  const analytics = clickhouse ? new ChAnalyticsStore(clickhouse) : new PgAnalyticsStore(pool);
  const metricStore = clickhouse ? new ChMetricStore(clickhouse) : new PgMetricStore(pool);
  const uptimeStore = clickhouse ? new ChUptimeStore(clickhouse, pool) : new PgUptimeStore(pool);
  const issueStore = clickhouse ? new ChIssueStore(clickhouse, new PgIssueStore(pool, { events: 'claims' })) : new PgIssueStore(pool);
  const traceStore = clickhouse
    ? new ChTraceStore(clickhouse, new PgTraceStore(pool), { rawRetentionDays: config.retention.tracesDays })
    : new PgTraceStore(pool, { rawRetentionDays: config.retention.tracesDays });
  const guard = new SsrfGuard({ allowCidrs: config.uptime.allowCidrs });
  const alerts = new AlertRunner(
    prisma,
    new AlertEngine(prisma, logger, { publicUrl: config.publicUrl }),
    { prisma, metrics: metricStore, issues: issueStore, logs: logStore, now: () => new Date() },
    new NotificationSender({ guard, smtpUrl: config.smtp.url, smtpFrom: config.smtp.from }),
    config.encryptionKey ? new SecretBox(config.encryptionKey) : null,
    logger,
  );
  const maintenance = new Maintenance(retention, analytics, prisma, logger, {
    metrics: metricStore,
    uptime: uptimeStore,
    traces: traceStore,
    exclusive: pgExclusive(pool),
    tenantRetention: new TenantRetentionJob(prisma, new TenantRetentionPurge(pool, clickhouse), platformRetention(config.retention), logger),
  });
  await maintenance.runOnce(); // partitions must exist before the first insert
  void maintenance.guarded('rollups');
  void maintenance.guarded('metric-rollups');
  maintenance.start();
  const queue = createQueue({ ...config.queue, maxPendingEvents: config.ingest.maxQueueEvents }, pool);
  const worker = new TelemetryWorker({
    liveProjects: prismaLiveProjects(prisma),
    queue,
    logs: logStore,
    analytics,
    errors: new ErrorProcessor(
      issueStore,
      logger,
      new SourceMapSymbolicator(prismaSourceMapLookup(prisma), createArtifactStore(config.artifacts)),
      prismaOwnerLookup(prisma),
    ),
    infra: new InfraProcessor(prisma, metricStore),
    traces: new TraceProcessor(traceStore, config.traces.maxNamesPerProject),
    metrics,
    logger,
    ...config.worker,
  });
  worker.start();
  // One evaluation per project at a time; changes arriving meanwhile share a single follow-up (a mass outage would
  // otherwise evaluate the project once per monitor).
  const evaluateUptime = coalesce((projectId: string) => alerts.evaluateAll({ kinds: ['uptime_down'], projectId }));
  const uptime = new UptimeScheduler(prisma, uptimeStore, guard, logger, {
    concurrency: config.uptime.concurrency,
    perOrgConcurrency: config.uptime.perOrgConcurrency,
    // A confirmed status change is evaluated at once instead of waiting for the next evaluation round.
    onStatusChange: (c) => evaluateUptime(c.monitor.projectId),
    box: config.encryptionKey ? new SecretBox(config.encryptionKey) : null,
  });
  uptime.start();
  alerts.start();
  // Optional billing hook (ADR 0032).
  const billing = config.billing ? new BillingJob(prisma, new PgUsageStore(pool), logger, config.billing) : null;
  billing?.start(pgExclusive(pool));
  logger.info({ concurrency: config.worker.concurrency, uptimeConcurrency: config.uptime.concurrency }, 'worker started');
  return {
    async stop() {
      maintenance.stop();
      billing?.stop();
      alerts.stop();
      await uptime.stop();
      await worker.stop();
      await metrics.stop();
      await queue.close();
      await clickhouse?.close();
    },
  };
}
export { ErrorProcessor, noSymbolication, prismaOwnerLookup, type OwnerLookup, type Symbolicator } from './errors/processor.ts';
export { SourceMapSymbolicator, prismaSourceMapLookup, type SourceMapLookup } from './errors/sourcemaps.ts';

/**
 * Exclusive jobs across worker replicas: a PostgreSQL session advisory lock held on one dedicated connection for the
 * duration of the job (released on completion, or by PostgreSQL if the worker dies).
 */
export function pgExclusive(pool: Pool): Exclusive {
  return async (name, fn) => {
    const client = await pool.connect();
    const key = `moooni.job.${name}`;
    try {
      const { rows } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [key]);
      if (!rows[0]?.ok) return false;
      try {
        await fn();
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
      }
      return true;
    } finally {
      client.release();
    }
  };
}
