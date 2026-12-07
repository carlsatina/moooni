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
  {
    name: '0002_analytics',
    statements: [
      // Raw page views (event_type 1) and custom events (2). IP addresses are never stored (ADR 0006).
      `CREATE TABLE IF NOT EXISTS analytics_events (
        organization_id UUID, project_id UUID, application_id Nullable(UUID), event_id UUID,
        ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD), received_at DateTime64(3, 'UTC') CODEC(Delta, ZSTD), event_type UInt8,
        session_id String, visitor_hash String, environment LowCardinality(String), path String, title String,
        event_name LowCardinality(String), referrer_domain LowCardinality(String), utm_source LowCardinality(String),
        utm_medium LowCardinality(String), utm_campaign LowCardinality(String), utm_term String, utm_content String,
        country LowCardinality(String), browser LowCardinality(String), os LowCardinality(String), device LowCardinality(String),
        screen LowCardinality(String), language LowCardinality(String), properties String CODEC(ZSTD(3)),
        INDEX idx_event event_id TYPE bloom_filter(0.001) GRANULARITY 1,
        INDEX idx_session session_id TYPE bloom_filter(0.01) GRANULARITY 1
      ) ENGINE = ReplacingMergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, ts, event_id)
      SETTINGS non_replicated_deduplication_window = 1000`,
      // Daily rollups (ADR 0009); a recomputed day replaces its rows (higher version). Read with FINAL.
      `CREATE TABLE IF NOT EXISTS analytics_daily (
        organization_id UUID, project_id UUID, application_id UUID, day Date, dimension LowCardinality(String), value String,
        pageviews UInt64, events UInt64, visitors UInt64, sessions UInt64, bounces UInt64, duration_sec UInt64, version UInt64
      ) ENGINE = ReplacingMergeTree(version)
      PARTITION BY toYYYYMM(day)
      ORDER BY (organization_id, project_id, day, application_id, dimension, value)`,
    ],
  },
  {
    name: '0003_metrics',
    statements: [
      // Agent host samples (ADR 0013): typed columns for charts, per-device detail as JSON.
      `CREATE TABLE IF NOT EXISTS metrics_host (
        organization_id UUID, project_id UUID, host_id LowCardinality(String), event_id UUID, ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD),
        cpu_pct Nullable(Float32), cpu_user Nullable(Float32), cpu_system Nullable(Float32), cpu_iowait Nullable(Float32), cpu_steal Nullable(Float32), cores Nullable(UInt16),
        load1 Nullable(Float32), load5 Nullable(Float32), load15 Nullable(Float32), mem_total Nullable(UInt64), mem_used Nullable(UInt64), mem_pct Nullable(Float32),
        swap_total Nullable(UInt64), swap_used Nullable(UInt64), disk_used_pct Nullable(Float32), disk_read_bps Nullable(Float32), disk_write_bps Nullable(Float32),
        net_rx_bps Nullable(Float32), net_tx_bps Nullable(Float32), processes Nullable(UInt32), uptime_sec Nullable(UInt64), details String CODEC(ZSTD(3)),
        INDEX idx_event event_id TYPE bloom_filter(0.001) GRANULARITY 1
      ) ENGINE = ReplacingMergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, host_id, ts, event_id)
      SETTINGS non_replicated_deduplication_window = 1000`,
      `CREATE TABLE IF NOT EXISTS metrics_container (
        organization_id UUID, project_id UUID, host_id LowCardinality(String), container_id String, event_id UUID,
        ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD), name String, state LowCardinality(String), cpu_pct Nullable(Float32), mem_used Nullable(UInt64),
        mem_limit Nullable(UInt64), mem_pct Nullable(Float32), net_rx_bps Nullable(Float32), net_tx_bps Nullable(Float32), blk_read_bps Nullable(Float32), blk_write_bps Nullable(Float32),
        INDEX idx_event event_id TYPE bloom_filter(0.001) GRANULARITY 1
      ) ENGINE = ReplacingMergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, host_id, container_id, ts, event_id)
      SETTINGS non_replicated_deduplication_window = 1000`,
      `CREATE TABLE IF NOT EXISTS metrics_process (
        organization_id UUID, project_id UUID, application_id Nullable(UUID), environment LowCardinality(String),
        service LowCardinality(String), host_id LowCardinality(String), pid UInt32, event_id UUID, ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD),
        runtime LowCardinality(String), runtime_version LowCardinality(String), release LowCardinality(String), uptime_sec Nullable(UInt64),
        cpu_pct Nullable(Float32), rss Nullable(UInt64), heap_used Nullable(UInt64), heap_total Nullable(UInt64), external Nullable(UInt64),
        el_p50 Nullable(Float32), el_p99 Nullable(Float32), el_max Nullable(Float32), el_util Nullable(Float32), gc_count Nullable(UInt32), gc_pause_ms Nullable(Float32), handles Nullable(UInt32),
        INDEX idx_event event_id TYPE bloom_filter(0.001) GRANULARITY 1
      ) ENGINE = ReplacingMergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, service, ts, event_id)
      SETTINGS non_replicated_deduplication_window = 1000`,
      // Hourly rollups, recomputed for recent hours (higher version replaces). Read with FINAL.
      `CREATE TABLE IF NOT EXISTS metrics_host_1h (
        organization_id UUID, project_id UUID, host_id LowCardinality(String), hour DateTime('UTC'), samples UInt32,
        cpu_avg Nullable(Float64), cpu_max Nullable(Float32), mem_pct_avg Nullable(Float64), mem_pct_max Nullable(Float32), load1_avg Nullable(Float64), load1_max Nullable(Float32),
        disk_used_pct_max Nullable(Float32), disk_read_avg Nullable(Float64), disk_write_avg Nullable(Float64), net_rx_avg Nullable(Float64),
        net_tx_avg Nullable(Float64), version UInt64
      ) ENGINE = ReplacingMergeTree(version)
      PARTITION BY toYYYYMM(hour)
      ORDER BY (organization_id, project_id, host_id, hour)`,
      `CREATE TABLE IF NOT EXISTS metrics_container_1h (
        organization_id UUID, project_id UUID, host_id LowCardinality(String), container_id String, hour DateTime('UTC'), samples UInt32,
        cpu_avg Nullable(Float64), cpu_max Nullable(Float32), mem_used_avg Nullable(Float64), mem_used_max Nullable(UInt64), mem_pct_avg Nullable(Float64),
        net_rx_avg Nullable(Float64), net_tx_avg Nullable(Float64), blk_read_avg Nullable(Float64), blk_write_avg Nullable(Float64), version UInt64
      ) ENGINE = ReplacingMergeTree(version)
      PARTITION BY toYYYYMM(hour)
      ORDER BY (organization_id, project_id, host_id, container_id, hour)`,
    ],
  },
  {
    name: '0004_traces',
    statements: [
      // One row per transaction (trace segment), ADR 0016; spans separately for the waterfall.
      `CREATE TABLE IF NOT EXISTS transactions (
        organization_id UUID, project_id UUID, application_id Nullable(UUID), event_id UUID, trace_id String, span_id String,
        parent_span_id String, ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD), duration_ms Float32, name String, op LowCardinality(String),
        status LowCardinality(String), is_error Bool, http_method LowCardinality(String), http_status Nullable(UInt16),
        environment LowCardinality(String), release LowCardinality(String), service LowCardinality(String), session_id String,
        sample_weight Float32, span_count UInt32, lcp Nullable(Float32), fcp Nullable(Float32), ttfb Nullable(Float32),
        inp Nullable(Float32), cls Nullable(Float32),
        INDEX idx_event event_id TYPE bloom_filter(0.001) GRANULARITY 1,
        INDEX idx_trace trace_id TYPE bloom_filter(0.001) GRANULARITY 1
      ) ENGINE = ReplacingMergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, ts, event_id)
      SETTINGS non_replicated_deduplication_window = 1000`,
      `CREATE TABLE IF NOT EXISTS spans (
        organization_id UUID, project_id UUID, trace_id String, transaction_span_id String, span_id String, parent_span_id String,
        ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD), duration_ms Float32, op LowCardinality(String), description String CODEC(ZSTD(3)),
        status LowCardinality(String), data String CODEC(ZSTD(3)),
        INDEX idx_trace trace_id TYPE bloom_filter(0.001) GRANULARITY 1
      ) ENGINE = ReplacingMergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, trace_id, transaction_span_id, span_id)`,
      // Hourly latency histograms (log buckets, factor 1.1), recomputed per hour; read with FINAL.
      `CREATE TABLE IF NOT EXISTS transactions_1h (
        organization_id UUID, project_id UUID, environment LowCardinality(String), name String, op LowCardinality(String),
        hour DateTime('UTC'), bucket Int16, count Float64, errors Float64, duration_sum Float64, version UInt64
      ) ENGINE = ReplacingMergeTree(version)
      PARTITION BY toYYYYMM(hour)
      ORDER BY (organization_id, project_id, hour, environment, name, op, bucket)`,
    ],
  },
  {
    name: '0005_error_events',
    statements: [
      // Error occurrences (issues and counters stay in PostgreSQL, ADR 0010); ordered for per-issue reads.
      `CREATE TABLE IF NOT EXISTS error_events (
        organization_id UUID, project_id UUID, application_id Nullable(UUID), issue_id UUID, event_id UUID,
        ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD), received_at DateTime64(3, 'UTC') CODEC(Delta, ZSTD), level LowCardinality(String),
        environment LowCardinality(String), release LowCardinality(String), service LowCardinality(String), host_id LowCardinality(String),
        session_id String, request_id String, trace_id String, span_id String, user_id String, title String,
        data String CODEC(ZSTD(3)), attributes String CODEC(ZSTD(3)),
        INDEX idx_event event_id TYPE bloom_filter(0.001) GRANULARITY 1,
        INDEX idx_ts ts TYPE minmax GRANULARITY 1
      ) ENGINE = ReplacingMergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, issue_id, ts, event_id)
      SETTINGS non_replicated_deduplication_window = 1000`,
    ],
  },
  {
    name: '0006_uptime',
    statements: [
      // One row per uptime check (ADR 0014); confirmed status changes stay in PostgreSQL.
      `CREATE TABLE IF NOT EXISTS uptime_results (
        organization_id UUID, project_id UUID, monitor_id UUID, ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD), ok Bool,
        status_code Nullable(UInt16), latency_ms UInt32, error String, region LowCardinality(String)
      ) ENGINE = MergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, monitor_id, ts)`,
      `CREATE TABLE IF NOT EXISTS uptime_daily (
        organization_id UUID, project_id UUID, monitor_id UUID, day Date, checks UInt32, failures UInt32,
        latency_avg Nullable(Float64), latency_p50 Nullable(Float64), latency_p95 Nullable(Float64), latency_max Nullable(UInt32), version UInt64
      ) ENGINE = ReplacingMergeTree(version)
      PARTITION BY toYYYYMM(day)
      ORDER BY (organization_id, project_id, monitor_id, day)`,
    ],
  },
  {
    name: '0007_app_metrics',
    statements: [
      // Application metrics from OpenTelemetry (ADR 0046): one row per data point, as received.
      `CREATE TABLE IF NOT EXISTS app_metrics (
        organization_id UUID, project_id UUID, event_id UUID, ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD), start_ts Nullable(DateTime64(3, 'UTC')),
        name LowCardinality(String), type LowCardinality(String), temporality LowCardinality(String), monotonic Bool, unit LowCardinality(String),
        service LowCardinality(String), environment LowCardinality(String), host_id LowCardinality(String), series String,
        attributes Map(String, String), value Nullable(Float64), count Nullable(Float64), sum Nullable(Float64), min Nullable(Float64),
        max Nullable(Float64), bounds Array(Float64), buckets Array(Float64),
        INDEX idx_event event_id TYPE bloom_filter(0.001) GRANULARITY 1
      ) ENGINE = ReplacingMergeTree
      PARTITION BY toDate(ts)
      ORDER BY (organization_id, project_id, name, series, ts, event_id)
      SETTINGS non_replicated_deduplication_window = 1000`,
    ],
  },
  {
    name: '0008_transactions_1h_application',
    statements: [
      // Performance views filter and group by application (ADR 0052). A sorting-key column can only be appended when it
      // is added in the same ALTER; re-running it leaves the key unchanged. "No application" is the nil UUID.
      `ALTER TABLE transactions_1h ADD COLUMN IF NOT EXISTS application_id UUID AFTER op,
        MODIFY ORDER BY (organization_id, project_id, hour, environment, name, op, bucket, application_id)`,
      // Old rows (all "no application") would be counted again next to the split ones, so every hour that still has raw
      // rows is deleted and recomputed; older hours stay as "no application". Both statements are safe to re-run.
      `ALTER TABLE transactions_1h DELETE WHERE hour >= (SELECT toStartOfHour(minOrNull(ts)) FROM transactions) SETTINGS mutations_sync = 2`,
      `INSERT INTO transactions_1h (organization_id, project_id, environment, name, op, application_id, hour, bucket, count, errors, duration_sum, version)
        SELECT organization_id, project_id, environment, name, op, ifNull(application_id, toUUID('00000000-0000-0000-0000-000000000000')) app,
          toStartOfHour(ts) h, least(250, toInt16(floor(log(duration_ms + 1) / log(1.1)))) b, sum(sample_weight), sumIf(sample_weight, is_error),
          sum(duration_ms * sample_weight), toUInt64(toUnixTimestamp64Milli(now64(3)))
        FROM transactions GROUP BY organization_id, project_id, environment, name, op, app, h, b`,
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
