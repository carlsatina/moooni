import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createLogger, loadConfig, platformRetention, type Config } from '@moooni/shared';
import { createPrisma } from '@moooni/database';
import { LocalRateLimiter, PgQueue, RedisQueue, type TelemetryQueue } from '@moooni/queue';
import {
  MetricsBuffer,
  PgAnalyticsStore,
  PgIssueStore,
  PgLogStore,
  PgPlatformMetricsStore, PgUsageStore, TenantRetentionPurge,
  PgMetricStore,
  PgUptimeStore,
  PgTraceStore,
  PgRetentionManager,
  createPgPool,
  createArtifactStore,
  ChLogStore,
  ChAnalyticsStore,
  ChMetricStore,
  ChTraceStore,
  ChIssueStore,
  ChUptimeStore,
  CH_TENANT_TABLES,
  createClickHouse,
} from '@moooni/telemetry-storage';
import { ErrorProcessor, InfraProcessor, TraceProcessor, Maintenance, TenantRetentionJob, SUPPORTED_EVENT_TYPES, SourceMapSymbolicator, TelemetryWorker, prismaLiveProjects, prismaOwnerLookup, prismaSourceMapLookup } from '@moooni/worker';
import { createIngestion, type IngestionRuntime } from '@moooni/ingestion';
import { buildApp, type App, type Services } from '@moooni/api';

export interface Ctx {
  app: App;
  s: Services;
  config: Config;
  worker: TelemetryWorker;
  maintenance: Maintenance;
  ingestion: IngestionRuntime;
  close(): Promise<void>;
  reset(): Promise<void>;
}

export async function createCtx(overrides: Record<string, string> = {}, extra: Pick<Services, 'mailer'> = {}): Promise<Ctx> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: process.env.TEST_DATABASE_URL!,
    MOOONI_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    INGEST_KEY_CACHE_TTL_MS: '0',
    ARTIFACTS_DIR: mkdtempSync(join(tmpdir(), 'moooni-artifacts-')),
    LOG_LEVEL: 'silent',
    // TEST_QUEUE_DRIVER=redis runs the whole suite on the Redis queue (TEST_REDIS_URL), isolated by key prefix.
    ...(process.env.TEST_STORAGE_DRIVER === 'clickhouse' ? { STORAGE_DRIVER: 'clickhouse', CLICKHOUSE_URL: process.env.TEST_CLICKHOUSE_URL } : {}),
    ...(process.env.TEST_QUEUE_DRIVER === 'redis' ? { QUEUE_DRIVER: 'redis', REDIS_URL: process.env.TEST_REDIS_URL, QUEUE_PREFIX: `test:${randomBytes(6).toString('hex')}:` } : {}),
    ...overrides,
  });
  const logger = createLogger('test', 'silent');
  const pool = createPgPool(config.databaseUrl, 5);
  const prisma = createPrisma({ url: config.databaseUrl, maxConnections: 5 });
  const redisQueue = config.queue.driver === 'redis' ? new RedisQueue(config.queue.redisUrl!, { maxPendingEvents: config.ingest.maxQueueEvents, prefix: config.queue.prefix }) : null;
  const queue: TelemetryQueue = redisQueue ?? new PgQueue(pool, { maxPendingEvents: config.ingest.maxQueueEvents, depthRefreshMs: 0 });
  const clickhouse = config.storage.driver === 'clickhouse' ? createClickHouse(config.storage.clickhouseUrl!) : undefined;
  const s: Services = {
    clickhouse,
    config,
    prisma,
    pool,
    logger,
    logs: clickhouse ? new ChLogStore(clickhouse) : new PgLogStore(pool),
    analytics: clickhouse ? new ChAnalyticsStore(clickhouse) : new PgAnalyticsStore(pool),
    issues: clickhouse ? new ChIssueStore(clickhouse, new PgIssueStore(pool, { events: 'claims' })) : new PgIssueStore(pool),
    artifacts: createArtifactStore(config.artifacts),
    platformMetrics: new PgPlatformMetricsStore(pool),
    usage: new PgUsageStore(pool),
    infraMetrics: clickhouse ? new ChMetricStore(clickhouse) : new PgMetricStore(pool),
    uptime: clickhouse ? new ChUptimeStore(clickhouse, pool) : new PgUptimeStore(pool),
    traces: clickhouse ? new ChTraceStore(clickhouse, new PgTraceStore(pool)) : new PgTraceStore(pool),
    queue,
    limiter: redisQueue ? redisQueue.rateLimiter(logger) : new LocalRateLimiter(),
    ...extra,
  };
  const ingestion = await createIngestion(config, pool, prisma, logger, SUPPORTED_EVENT_TYPES);
  const app = await buildApp(s, { mountExtra: (a) => ingestion.register(a as never), docs: false, brandingCacheMs: 0 });
  await app.ready();
  const metrics = new MetricsBuffer(s.platformMetrics);
  const worker = new TelemetryWorker({
    liveProjects: prismaLiveProjects(prisma),
    queue,
    logs: s.logs,
    analytics: s.analytics,
    infra: new InfraProcessor(prisma, s.infraMetrics),
    traces: new TraceProcessor(s.traces, config.traces.maxNamesPerProject),
    errors: new ErrorProcessor(s.issues, logger, new SourceMapSymbolicator(prismaSourceMapLookup(prisma), s.artifacts), prismaOwnerLookup(prisma, 0)),
    metrics,
    logger,
    ...config.worker,
    maxAttempts: 2,
  });
  const retention = new PgRetentionManager(pool, config.retention);
  await retention.ensurePartitions();
  const maintenance = new Maintenance(retention, s.analytics, prisma, logger, {
    metrics: s.infraMetrics,
    uptime: s.uptime,
    traces: s.traces,
    tenantRetention: new TenantRetentionJob(prisma, new TenantRetentionPurge(pool, clickhouse), platformRetention(config.retention), logger),
  });
  return {
    app,
    s,
    config,
    worker,
    maintenance,
    ingestion,
    async reset() {
      await pool.query(
        `TRUNCATE public.users, public.organizations, public.sessions, public.audit_logs, public.system_settings, public.oidc_login_states, public.branding_assets CASCADE`,
      );
      await pool.query(
        'TRUNCATE telemetry.logs, telemetry.log_volume, telemetry.error_events, telemetry.error_event_ids, telemetry.issues, telemetry.metrics_host, telemetry.metrics_container, telemetry.metrics_process, telemetry.app_metrics, telemetry.metrics_host_1h, telemetry.metrics_container_1h, telemetry.uptime_results, telemetry.uptime_daily, telemetry.uptime_state_changes, telemetry.transactions, telemetry.spans, telemetry.transaction_names, telemetry.transactions_1h CASCADE; TRUNCATE public.servers, public.containers CASCADE; TRUNCATE telemetry.analytics_events, telemetry.analytics_daily, telemetry.platform_metrics, telemetry.usage_daily, ingest.queue, ingest.dead_letter',
      );
      if (redisQueue) await redisQueue.purge();
      if (clickhouse) for (const t of CH_TENANT_TABLES) await clickhouse.command({ query: `TRUNCATE TABLE ${t}` });
    },
    async close() {
      await app.close();
      await ingestion.stop();
      await metrics.stop();
      await queue.close();
      await clickhouse?.close();
      await prisma.$disconnect();
      await pool.end();
    },
  };
}

export interface Session {
  cookie: string;
  csrf: string;
  userId: string;
  orgId: string;
}

export const PASSWORD = 'correct horse battery staple';

export async function setupAdmin(ctx: Ctx, email = 'admin@example.com', org = 'Acme'): Promise<Session> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Admin', email, password: PASSWORD, organizationName: org },
  });
  if (res.statusCode !== 200) throw new Error(`setup failed: ${res.body}`);
  return sessionFrom(res);
}

export async function login(ctx: Ctx, email: string, password = PASSWORD): Promise<Session> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password },
  });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  return sessionFrom(res);
}

function sessionFrom(res: { json(): any; cookies: { name: string; value: string }[] }): Session {
  const body = res.json();
  const c = res.cookies.find((x) => x.name === 'moooni_session')!;
  return {
    cookie: `moooni_session=${c.value}`,
    csrf: body.csrfToken,
    userId: body.user.id,
    orgId: body.organizations[0]?.id,
  };
}

/** Authenticated request helper (session cookie + CSRF, or bearer token). */
export function call(
  ctx: Ctx,
  auth: Session | { bearer: string } | null,
  method: string,
  url: string,
  payload?: unknown,
) {
  const headers: Record<string, string> = {};
  if (auth && 'cookie' in auth) {
    headers.cookie = auth.cookie;
    headers['x-csrf-token'] = auth.csrf;
  } else if (auth) headers.authorization = `Bearer ${auth.bearer}`;
  return ctx.app.inject({
    method: method as 'GET',
    url,
    headers,
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
}

export async function createProject(ctx: Ctx, s: Session, orgId = s.orgId, name = 'Shop'): Promise<string> {
  const r = await call(ctx, s, 'POST', `/api/v1/organizations/${orgId}/projects`, { name });
  if (r.statusCode !== 201) throw new Error(r.body);
  return r.json().data.id;
}

export async function createKey(
  ctx: Ctx,
  s: Session,
  body: Record<string, unknown>,
  orgId = s.orgId,
): Promise<{ id: string; token: string }> {
  const r = await call(ctx, s, 'POST', `/api/v1/organizations/${orgId}/api-keys`, { name: 'k', ...body });
  if (r.statusCode !== 201) throw new Error(r.body);
  return { id: r.json().data.id, token: r.json().token };
}

export function ingest(
  ctx: Ctx,
  token: string,
  events: unknown[],
  opts: { path?: string; headers?: Record<string, string> } = {},
) {
  return ctx.app.inject({
    method: 'POST',
    url: `/api/v1/ingest/${opts.path ?? 'events'}`,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...opts.headers },
    payload: JSON.stringify({ events }),
  });
}

export async function drain(ctx: Ctx): Promise<void> {
  while ((await ctx.worker.runOnce()) > 0) {
    /* keep draining */
  }
}

/**
 * Raw rows of a telemetry table from whichever engine the context runs on (storage contract tests that inspect what
 * was stored). ClickHouse output is normalized to PostgreSQL's shape: '' → null, JSON text columns parsed.
 */
export async function telemetryRows(ctx: Ctx, table: string, opts: { projectId?: string; orderBy?: string } = {}): Promise<Record<string, any>[]> {
  if (!ctx.s.clickhouse) {
    const { rows } = await ctx.s.pool.query(
      `SELECT * FROM telemetry.${table}${opts.projectId ? ' WHERE project_id = $1' : ''}${opts.orderBy ? ` ORDER BY ${opts.orderBy}` : ''}`,
      opts.projectId ? [opts.projectId] : [],
    );
    return rows;
  }
  const engine = await (await ctx.s.clickhouse.query({ query: 'SELECT engine FROM system.tables WHERE database = currentDatabase() AND name = {t:String}', query_params: { t: table }, format: 'JSONEachRow' })).json<{ engine: string }>();
  const final = /Replacing|Summing|Aggregating|Collapsing/.test(engine[0]?.engine ?? '') ? ' FINAL' : '';
  const rs = await ctx.s.clickhouse.query({
    query: `SELECT * FROM ${table}${final}${opts.projectId ? ' WHERE project_id = {p:UUID}' : ''}${opts.orderBy ? ` ORDER BY ${opts.orderBy}` : ''}`,
    query_params: opts.projectId ? { p: opts.projectId } : {},
    format: 'JSONEachRow',
  });
  return (await rs.json<Record<string, unknown>>()).map((r) =>
    Object.fromEntries(
      Object.entries(r).map(([k, v]) => {
        if (v === '') return [k, null];
        if (typeof v === 'string' && (k === 'properties' || k === 'attributes') && v.startsWith('{')) return [k, JSON.parse(v)];
        return [k, v];
      }),
    ),
  );
}
