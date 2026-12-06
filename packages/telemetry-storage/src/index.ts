import pg from 'pg';

export * from './types.ts';
export { PgLogStore } from './pg/log-store.ts';
export { PgPlatformMetricsStore } from './pg/platform-metrics.ts';
export { PgRetentionManager, type PgRetentionOptions } from './pg/retention.ts';
export { TELEMETRY_MIGRATIONS } from './pg/migrations.ts';

// Return timestamptz as Date, int8 as string (we convert explicitly where needed).
export function createPgPool(url: string, max = 10): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    idleTimeoutMillis: 30_000,
    statement_timeout: 30_000,
  });
  pool.on('error', () => {
    /* idle client errors are surfaced on next query; avoid crashing the process */
  });
  return pool;
}
export type { Pool } from 'pg';
/** Size of the PostgreSQL database (metadata, plus telemetry in the PostgreSQL storage profile). */
export async function postgresDatabaseBytes(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ db: string }>('SELECT pg_database_size(current_database())::bigint AS db');
  return Number(rows[0]?.db ?? 0);
}
export { MetricsBuffer, LATENCY_BUCKET_BOUNDS } from './metrics-buffer.ts';
export * from './analytics-types.ts';
export { PgAnalyticsStore } from './pg/analytics-store.ts';
export { PgTelemetryPurge } from './pg/purge.ts';
export { TenantRetentionPurge } from './tenant-retention.ts';
export * from './issue-types.ts';
export { PgIssueStore } from './pg/issue-store.ts';
export * from './artifacts.ts';
export * from './metric-types.ts';
export * from './app-metrics.ts';
export { PgMetricStore } from './pg/metric-store.ts';
export * from './uptime-types.ts';
export { PgUptimeStore, subtractIntervals } from './pg/uptime-store.ts';
export * from './trace-types.ts';
export { PgTraceStore, histogramPercentiles, OTHER_NAME } from './pg/trace-store.ts';
export { createClickHouse, type ClickHouseClient } from './ch/client.ts';
export { CH_MIGRATIONS, runClickHouseMigrations } from './ch/migrations.ts';
export { ChLogStore } from './ch/log-store.ts';
export { ChTelemetryPurge, applyClickHouseRetention, CH_TENANT_TABLES } from './ch/maintenance.ts';
export { ChAnalyticsStore } from './ch/analytics-store.ts';
export { ChMetricStore } from './ch/metric-store.ts';
export { ChTraceStore } from './ch/trace-store.ts';
export { ChIssueStore } from './ch/issue-store.ts';
export { ChUptimeStore } from './ch/uptime-store.ts';
export { PgUsageStore } from './pg/usage.ts';
