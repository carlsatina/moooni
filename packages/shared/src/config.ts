/** Environment configuration. Every variable is documented in .env.example. */
export interface Config {
  nodeEnv: 'development' | 'production' | 'test';
  roles: Set<'api' | 'ingestion' | 'worker'>;
  host: string;
  port: number;
  ingestionPort: number;
  /** Health endpoint of a worker-only process (no API or ingestion server in it). */
  workerHealthPort: number;
  logLevel: string;
  databaseUrl: string;
  dbPoolMax: number;
  publicUrl: string;
  encryptionKey: string | undefined;
  cookieSecure: boolean;
  sessionTtlHours: number;
  webDistDir: string | undefined;
  migrateOnStart: boolean;
  bootstrapAdmin: { email: string; password: string; name: string; org: string } | undefined;
  ingest: {
    maxQueueEvents: number;
    keyCacheTtlMs: number;
  };
  /** Ingestion queue backend (ADR 0003 / 0018): PostgreSQL table, or Redis for the production profile. */
  queue: { driver: 'pg' | 'redis'; redisUrl: string | undefined; prefix: string };
  /** Telemetry storage engine (ADR 0002 / 0019). Metadata always stays in PostgreSQL. */
  storage: { driver: 'pg' | 'clickhouse'; clickhouseUrl: string | undefined };
  worker: {
    batchJobs: number;
    lingerMs: number;
    pollIntervalMs: number;
    maxAttempts: number;
    concurrency: number;
  };
  retention: { logsDays: number; analyticsDays: number; analyticsRollupDays: number; errorsDays: number; metricsDays: number; metricsRollupDays: number; uptimeDays: number; uptimeRollupDays: number; tracesDays: number; tracesRollupDays: number; platformMetricsDays: number };
  traces: { maxNamesPerProject: number };
  analytics: { geoipDbPath: string | undefined };
  artifacts: {
    driver: 'fs' | 's3';
    dir: string;
    maxSourceMapBytes: number;
    s3: { bucket: string; region: string; endpoint?: string; forcePathStyle?: boolean; accessKeyId?: string; secretAccessKey?: string; prefix?: string };
  };
  uptime: {
    /** Internal ranges uptime checks and webhooks may reach (default: none — private addresses are refused). */
    allowCidrs: string[];
    concurrency: number;
    perOrgConcurrency: number;
  };
  /** Outgoing e-mail for notification channels (smtp(s)://user:pass@host:port). */
  /** `from` unset: "<product name from Branding> <noreply@localhost>". */
  smtp: { url: string | undefined; from: string | undefined };
  /** Optional billing hook (ADR 0032): monthly usage per organization is POSTed here, signed with the secret. */
  billing: { webhookUrl: string; webhookSecret: string } | null;
  trustProxy: boolean;
  auth: {
    /** Password sign-in; when false only super administrators may use it (break-glass), everyone else uses SSO. */
    passwordLogin: boolean;
    /** OpenID Connect single sign-on (ADR 0028); null when OIDC_ISSUER is unset. */
    oidc: OidcConfig | null;
  };
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string | undefined;
  displayName: string;
  scopes: string;
  /** Lower-case e-mail domains allowed to sign in; empty = any. */
  allowedDomains: string[];
  /** Create a user on first sign-in (otherwise an administrator must add them first). */
  autoCreateUsers: boolean;
  /** Organization slug new SSO users join, with `defaultRole`. */
  defaultOrganization: string | undefined;
  defaultRole: 'ADMIN' | 'DEVELOPER' | 'OPERATOR' | 'VIEWER';
  /** Link to an existing account by e-mail only when the provider says the address is verified. */
  requireVerifiedEmail: boolean;
  /** Allow an http:// issuer (development and tests only). */
  allowInsecureHttp: boolean;
}

function billingConfig(env: NodeJS.ProcessEnv): { webhookUrl: string; webhookSecret: string } | null {
  const url = env.BILLING_WEBHOOK_URL;
  if (!url) return null;
  if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error('BILLING_WEBHOOK_URL must be an http(s) URL');
  const secret = env.BILLING_WEBHOOK_SECRET ?? '';
  if (secret.length < 16) throw new Error('BILLING_WEBHOOK_SECRET (at least 16 characters) is required when BILLING_WEBHOOK_URL is set');
  return { webhookUrl: url, webhookSecret: secret };
}

function oidcConfig(env: NodeJS.ProcessEnv): OidcConfig | null {
  const issuer = env.OIDC_ISSUER;
  if (!issuer) return null;
  if (!env.OIDC_CLIENT_ID) throw new Error('OIDC_CLIENT_ID is required when OIDC_ISSUER is set');
  const allowInsecureHttp = bool(env, 'OIDC_ALLOW_INSECURE_HTTP', false);
  if (!issuer.startsWith('https://') && !allowInsecureHttp) throw new Error('OIDC_ISSUER must use https (OIDC_ALLOW_INSECURE_HTTP=true for development)');
  const role = (env.OIDC_DEFAULT_ROLE ?? 'VIEWER').toUpperCase();
  if (!['ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER'].includes(role)) throw new Error(`Invalid OIDC_DEFAULT_ROLE: ${role}`);
  return {
    issuer,
    clientId: env.OIDC_CLIENT_ID,
    clientSecret: env.OIDC_CLIENT_SECRET || undefined,
    displayName: env.OIDC_DISPLAY_NAME || 'Single sign-on',
    scopes: env.OIDC_SCOPES || 'openid email profile',
    allowedDomains: (env.OIDC_ALLOWED_EMAIL_DOMAINS ?? '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
    autoCreateUsers: bool(env, 'OIDC_AUTO_CREATE_USERS', false),
    defaultOrganization: env.OIDC_DEFAULT_ORGANIZATION || undefined,
    defaultRole: role as OidcConfig['defaultRole'],
    requireVerifiedEmail: bool(env, 'OIDC_REQUIRE_VERIFIED_EMAIL', true),
    allowInsecureHttp,
  };
}

function int(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const v = env[key];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid integer for ${key}: ${v}`);
  return n;
}
const bool = (env: NodeJS.ProcessEnv, key: string, def: boolean) =>
  env[key] === undefined || env[key] === '' ? def : ['1', 'true', 'yes'].includes(env[key]!.toLowerCase());

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = (env.NODE_ENV ?? 'development') as Config['nodeEnv'];
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const roles = new Set(
    (env.MOOONI_ROLES ?? 'api,ingestion,worker')
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean),
  ) as Config['roles'];
  for (const r of roles)
    if (!['api', 'ingestion', 'worker'].includes(r)) throw new Error(`Unknown role in MOOONI_ROLES: ${r}`);
  const encryptionKey = env.MOOONI_ENCRYPTION_KEY || undefined;
  if (nodeEnv === 'production' && !encryptionKey)
    throw new Error('MOOONI_ENCRYPTION_KEY is required in production');
  const ba = env.BOOTSTRAP_ADMIN_EMAIL;
  return {
    nodeEnv,
    roles,
    host: env.HOST ?? '0.0.0.0',
    port: int(env, 'PORT', 3000),
    ingestionPort: int(env, 'INGESTION_PORT', 3001),
    workerHealthPort: int(env, 'WORKER_HEALTH_PORT', 3002),
    logLevel: env.LOG_LEVEL ?? (nodeEnv === 'production' ? 'info' : 'debug'),
    databaseUrl,
    dbPoolMax: int(env, 'DB_POOL_MAX', 10),
    publicUrl: env.PUBLIC_URL ?? 'http://localhost:3000',
    encryptionKey,
    cookieSecure: bool(env, 'COOKIE_SECURE', nodeEnv === 'production'),
    sessionTtlHours: int(env, 'SESSION_TTL_HOURS', 24 * 7),
    webDistDir: env.WEB_DIST_DIR || undefined,
    migrateOnStart: bool(env, 'MIGRATE_ON_START', false),
    bootstrapAdmin: ba
      ? {
          email: ba,
          password: env.BOOTSTRAP_ADMIN_PASSWORD ?? '',
          name: env.BOOTSTRAP_ADMIN_NAME ?? 'Administrator',
          org: env.BOOTSTRAP_ORG_NAME ?? 'Default',
        }
      : undefined,
    ingest: {
      maxQueueEvents: int(env, 'INGEST_MAX_QUEUE_EVENTS', 500_000),
      keyCacheTtlMs: int(env, 'INGEST_KEY_CACHE_TTL_MS', 30_000),
    },
    queue: queueConfig(env),
    storage: storageConfig(env),
    worker: {
      batchJobs: int(env, 'WORKER_BATCH_JOBS', 20),
      lingerMs: int(env, 'WORKER_LINGER_MS', 0),
      pollIntervalMs: int(env, 'WORKER_POLL_INTERVAL_MS', 250),
      maxAttempts: int(env, 'WORKER_MAX_ATTEMPTS', 8),
      concurrency: int(env, 'WORKER_CONCURRENCY', 2),
    },
    retention: {
      logsDays: int(env, 'RETENTION_LOGS_DAYS', 14),
      analyticsDays: int(env, 'RETENTION_ANALYTICS_DAYS', 90),
      analyticsRollupDays: int(env, 'RETENTION_ANALYTICS_ROLLUP_DAYS', 365),
      errorsDays: int(env, 'RETENTION_ERRORS_DAYS', 30),
      metricsDays: int(env, 'RETENTION_METRICS_DAYS', 7),
      metricsRollupDays: int(env, 'RETENTION_METRICS_ROLLUP_DAYS', 90),
      uptimeDays: int(env, 'RETENTION_UPTIME_DAYS', 30),
      uptimeRollupDays: int(env, 'RETENTION_UPTIME_ROLLUP_DAYS', 400),
      tracesDays: int(env, 'RETENTION_TRACES_DAYS', 7),
      tracesRollupDays: int(env, 'RETENTION_TRACES_ROLLUP_DAYS', 90),
      platformMetricsDays: int(env, 'RETENTION_PLATFORM_METRICS_DAYS', 7),
    },
    trustProxy: bool(env, 'TRUST_PROXY', false),
    traces: { maxNamesPerProject: int(env, 'TRACES_MAX_NAMES_PER_PROJECT', 1000) },
    smtp: { url: env.SMTP_URL || undefined, from: env.SMTP_FROM || undefined },
    billing: billingConfig(env),
    auth: { passwordLogin: bool(env, 'PASSWORD_LOGIN', true), oidc: oidcConfig(env) },
    analytics: { geoipDbPath: env.GEOIP_DB_PATH || undefined },
    artifacts: {
      driver: env.ARTIFACTS_DRIVER === 's3' ? 's3' : 'fs',
      dir: env.ARTIFACTS_DIR || './data/artifacts',
      maxSourceMapBytes: int(env, 'SOURCEMAP_MAX_BYTES', 50 * 1024 * 1024),
      s3: {
        bucket: env.ARTIFACTS_S3_BUCKET ?? '',
        region: env.ARTIFACTS_S3_REGION || 'us-east-1',
        endpoint: env.ARTIFACTS_S3_ENDPOINT || undefined,
        forcePathStyle: env.ARTIFACTS_S3_FORCE_PATH_STYLE === undefined ? undefined : bool(env, 'ARTIFACTS_S3_FORCE_PATH_STYLE', false),
        accessKeyId: env.ARTIFACTS_S3_ACCESS_KEY_ID || undefined,
        secretAccessKey: env.ARTIFACTS_S3_SECRET_ACCESS_KEY || undefined,
        prefix: env.ARTIFACTS_S3_PREFIX || undefined,
      },
    },
    uptime: {
      allowCidrs: (env.UPTIME_ALLOW_CIDRS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      concurrency: int(env, 'UPTIME_CONCURRENCY', 50),
      perOrgConcurrency: int(env, 'UPTIME_ORG_CONCURRENCY', 10),
    },
  };
}

function queueConfig(env: Record<string, string | undefined>): Config['queue'] {
  const driver = (env.QUEUE_DRIVER || 'pg').toLowerCase();
  if (driver !== 'pg' && driver !== 'redis') throw new Error(`QUEUE_DRIVER must be pg or redis, got ${driver}`);
  const redisUrl = env.REDIS_URL || undefined;
  if (driver === 'redis' && !redisUrl) throw new Error('REDIS_URL is required when QUEUE_DRIVER=redis');
  return { driver, redisUrl, prefix: env.QUEUE_PREFIX || 'moooni:q:' };
}

function storageConfig(env: Record<string, string | undefined>): Config['storage'] {
  const driver = (env.STORAGE_DRIVER || 'pg').toLowerCase();
  if (driver !== 'pg' && driver !== 'clickhouse') throw new Error(`STORAGE_DRIVER must be pg or clickhouse, got ${driver}`);
  const clickhouseUrl = env.CLICKHOUSE_URL || undefined;
  if (driver === 'clickhouse' && !clickhouseUrl) throw new Error('CLICKHOUSE_URL is required when STORAGE_DRIVER=clickhouse');
  return { driver, clickhouseUrl };
}
