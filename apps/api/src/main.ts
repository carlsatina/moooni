/**
 * Process entry point. MOOONI_ROLES selects what runs here:
 *  - lightweight profile: api,ingestion,worker in one process (ingestion co-hosted on the API port)
 *  - production profile: one role per container, scaled independently.
 */
import { createServer } from 'node:http';
import { SecretBox, createLogger, loadConfig } from '@moooni/shared';
import { createPrisma } from '@moooni/database';
import { createQueue, createRateLimiter } from '@moooni/queue';
import { createArtifactStore, PgAnalyticsStore, PgIssueStore, PgLogStore, PgPlatformMetricsStore, PgUsageStore, PgMetricStore, PgUptimeStore, PgTraceStore, createPgPool, ChLogStore, ChAnalyticsStore, ChMetricStore, ChTraceStore, ChIssueStore, ChUptimeStore, createClickHouse } from '@moooni/telemetry-storage';
import { SUPPORTED_EVENT_TYPES, runAllMigrations, startWorker, type WorkerRuntime } from '@moooni/worker';
import { buildIngestionServer, createIngestion, type IngestionRuntime } from '@moooni/ingestion';
import { buildApp, bootstrapFirstAdmin } from './index.ts';
import { passwordProblem } from './services/passwords.ts';
import { encryptLegacyMonitorSecrets } from './services/monitor-secrets.ts';

const config = loadConfig();
const logger = createLogger('moooni', config.logLevel);

if (config.migrateOnStart) await runAllMigrations(config.databaseUrl, { log: (m) => logger.info(m), clickhouseUrl: config.storage.clickhouseUrl });

const pool = createPgPool(config.databaseUrl, config.dbPoolMax);
const prisma = createPrisma({ url: config.databaseUrl, maxConnections: config.dbPoolMax });
// The process that migrates also encrypts monitor headers stored before encryption existed.
if (config.migrateOnStart && config.encryptionKey) await encryptLegacyMonitorSecrets(prisma, new SecretBox(config.encryptionKey), logger);
const closers: (() => Promise<void>)[] = [];

if (config.roles.has('api')) {
  let ingestion: IngestionRuntime | null = null;
  if (config.roles.has('ingestion'))
    ingestion = await createIngestion(config, pool, prisma, logger, SUPPORTED_EVENT_TYPES);
  const clickhouse = config.storage.driver === 'clickhouse' ? createClickHouse(config.storage.clickhouseUrl!) : undefined;
  const queue = createQueue({ ...config.queue, maxPendingEvents: config.ingest.maxQueueEvents }, pool);
  const services = {
    config,
    prisma,
    pool,
    logger,
    logs: clickhouse ? new ChLogStore(clickhouse) : new PgLogStore(pool),
    clickhouse,
    analytics: clickhouse ? new ChAnalyticsStore(clickhouse) : new PgAnalyticsStore(pool),
    issues: clickhouse ? new ChIssueStore(clickhouse, new PgIssueStore(pool, { events: 'claims' })) : new PgIssueStore(pool),
    artifacts: createArtifactStore(config.artifacts),
    platformMetrics: new PgPlatformMetricsStore(pool),
    usage: new PgUsageStore(pool),
    infraMetrics: clickhouse ? new ChMetricStore(clickhouse) : new PgMetricStore(pool),
    uptime: clickhouse ? new ChUptimeStore(clickhouse, pool) : new PgUptimeStore(pool),
    traces: clickhouse
      ? new ChTraceStore(clickhouse, new PgTraceStore(pool), { rawRetentionDays: config.retention.tracesDays })
      : new PgTraceStore(pool, { rawRetentionDays: config.retention.tracesDays }),
    queue,
    limiter: createRateLimiter(queue, logger),
  };
  if (config.bootstrapAdmin) {
    const b = config.bootstrapAdmin;
    const problem = passwordProblem(b.password);
    if (problem) throw new Error(`BOOTSTRAP_ADMIN_PASSWORD: ${problem}`);
    const created = await bootstrapFirstAdmin(services, {
      name: b.name,
      email: b.email,
      password: b.password,
      organizationName: b.org,
    });
    if (created) logger.info({ email: b.email }, 'bootstrap administrator created');
  }
  const app = await buildApp(services, {
    ...(ingestion ? { mountExtra: (a) => ingestion.register(a as never) } : {}),
  });
  await app.listen({ host: config.host, port: config.port });
  closers.push(async () => {
    await app.close();
    await ingestion?.stop();
    await services.queue.close();
    await clickhouse?.close();
  });
} else if (config.roles.has('ingestion')) {
  const { app, runtime } = await buildIngestionServer(config, pool, prisma, logger, SUPPORTED_EVENT_TYPES);
  await app.listen({ host: config.host, port: config.ingestionPort });
  closers.push(async () => {
    await app.close();
    await runtime.stop();
  });
}

let worker: WorkerRuntime | null = null;
if (config.roles.has('worker')) {
  worker = await startWorker(config, pool, prisma, logger);
  closers.push(() => worker!.stop());
  if (!config.roles.has('api') && !config.roles.has('ingestion')) {
    // Worker-only container: a minimal health endpoint for the orchestrator (no other HTTP surface).
    const health = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      if (path === '/health') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      if (path !== '/ready') return void res.writeHead(404).end();
      pool.query('SELECT 1').then(
        () => res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ready"}'),
        () => res.writeHead(503, { 'content-type': 'application/json' }).end('{"status":"database unavailable"}'),
      );
    });
    await new Promise<void>((resolve) => health.listen(config.workerHealthPort, config.host, resolve));
    closers.push(() => new Promise<void>((resolve) => health.close(() => resolve())));
  }
}

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    logger.info({ sig }, 'graceful shutdown');
    const timer = setTimeout(() => process.exit(1), 25_000);
    for (const c of closers) await c().catch((err) => logger.error({ err }, 'shutdown step failed'));
    await prisma.$disconnect();
    await pool.end();
    clearTimeout(timer);
    process.exit(0);
  });
