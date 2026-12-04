import type { ClickHouseClient } from '@clickhouse/client';

export interface ChMigration {
  name: string;
  /** Executed one by one (the HTTP interface takes one statement per request). */
  statements: string[];
}

/*
 * Telemetry tables in ClickHouse (ADR 0019). Partitions are daily (toDate(ts)) like the PostgreSQL tables; retention
 * is a table TTL that ChRetentionManager keeps in step with RETENTION_* settings. Absent strings are ''.
 */
export const CH_MIGRATIONS: ChMigration[] = [
  {
    name: '0001_logs',
    statements: [
      `CREATE TABLE IF NOT EXISTS logs (
        organization_id UUID, project_id UUID, application_id Nullable(UUID), event_id UUID,
        ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD), received_at DateTime64(3, 'UTC') CODEC(Delta, ZSTD),
        severity UInt8, service LowCardinality(String), environment LowCardinality(String), release LowCardinality(String),
        host_id LowCardinality(String), container_id String, session_id String, request_id String, trace_id String, span_id String,
        message String CODEC(ZSTD(3)), attributes String CODEC(ZSTD(3)),
        INDEX idx_event event_id TYPE bloom_filter(0.001) GRANULARITY 1,
        INDEX idx_msg lower(message) TYPE tokenbf_v1(32768, 3, 0) GRANULARITY 1,
        INDEX idx_trace trace_id TYPE bloom_filter(0.01) GRANULARITY 1,
        INDEX idx_request request_id TYPE bloom_filter(0.01) GRANULARITY 1,
        INDEX idx_received received_at TYPE minmax GRANULARITY 1
      ) ENGINE = ReplacingMergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, ts, event_id)
      SETTINGS non_replicated_deduplication_window = 1000`,
      `CREATE TABLE IF NOT EXISTS log_volume (
        organization_id UUID, project_id UUID, slot DateTime('UTC'), service LowCardinality(String),
        environment LowCardinality(String), severity UInt8, n UInt64
      ) ENGINE = SummingMergeTree(n)
      PARTITION BY toYYYYMM(slot)
      ORDER BY (organization_id, project_id, slot, service, environment, severity)`,
      `CREATE MATERIALIZED VIEW IF NOT EXISTS log_volume_mv TO log_volume AS
       SELECT organization_id, project_id, toStartOfFiveMinutes(ts) AS slot, service, environment, severity, count() AS n
       FROM logs GROUP BY organization_id, project_id, slot, service, environment, severity`,
    ],
  },
];

/** Applies pending migrations in order; records them in schema_migrations. */
export async function runClickHouseMigrations(ch: ClickHouseClient, migrations = CH_MIGRATIONS): Promise<string[]> {
  await ch.command({
    query: `CREATE TABLE IF NOT EXISTS schema_migrations (name String, applied_at DateTime DEFAULT now()) ENGINE = MergeTree ORDER BY name`,
  });
  const done = new Set(
    (await (await ch.query({ query: 'SELECT name FROM schema_migrations', format: 'JSONEachRow' })).json<{ name: string }>()).map((r) => r.name),
  );
  const applied: string[] = [];
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    // Statements are idempotent (IF NOT EXISTS), so a migration interrupted halfway is safe to re-run.
    for (const query of m.statements) await ch.command({ query });
    await ch.insert({ table: 'schema_migrations', values: [{ name: m.name }], format: 'JSONEachRow' });
    applied.push(m.name);
  }
  return applied;
}
