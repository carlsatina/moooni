/** Writes docs/openapi.json from the route schemas (no database connection needed). */
import { writeFileSync } from 'node:fs';
import { createLogger, loadConfig } from '@moooni/shared';
import { createPrisma } from '@moooni/database';
import { LocalRateLimiter, PgQueue } from '@moooni/queue';
import { FsArtifactStore, PgAnalyticsStore, PgIssueStore, PgLogStore, PgPlatformMetricsStore, PgUsageStore, PgMetricStore, PgUptimeStore, PgTraceStore, createPgPool } from '@moooni/telemetry-storage';
import { buildApp } from '@moooni/api';

const config = loadConfig({ DATABASE_URL: 'postgresql://unused/unused', NODE_ENV: 'development' });
const pool = createPgPool(config.databaseUrl, 1);
const prisma = createPrisma({ url: config.databaseUrl });
const app = await buildApp({
  config,
  prisma,
  pool,
  logger: createLogger('openapi', 'silent'),
  logs: new PgLogStore(pool),
  analytics: new PgAnalyticsStore(pool),
  issues: new PgIssueStore(pool),
  artifacts: new FsArtifactStore('/nonexistent'),
  platformMetrics: new PgPlatformMetricsStore(pool), usage: new PgUsageStore(pool),
    infraMetrics: new PgMetricStore(pool),
    uptime: new PgUptimeStore(pool), traces: new PgTraceStore(pool),
  queue: new PgQueue(pool, { maxPendingEvents: 1 }), limiter: new LocalRateLimiter(),
});
await app.ready();
const spec = app.swagger();
writeFileSync(new URL('../docs/openapi.json', import.meta.url), JSON.stringify(spec, null, 2) + '\n');
console.log(`wrote docs/openapi.json (${Object.keys(spec.paths ?? {}).length} paths)`);
await app.close();
await pool.end();
