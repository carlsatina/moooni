# ADR 0019 — ClickHouse telemetry stores

- Status: Accepted (implements ADR 0002 for ClickHouse)
- Date: 2026-12-04

## Context
ADR 0002 defines narrow per-category store interfaces with a PostgreSQL implementation first and ClickHouse for the
production profile, both passing one contract suite. PostgreSQL keeps all metadata (Prisma) in either profile.

## Decision
- `STORAGE_DRIVER=clickhouse` + `CLICKHOUSE_URL` (HTTP interface, `@clickhouse/client`) selects the ClickHouse
  implementation for every store that has one; the rest stay on PostgreSQL. This lets the stores move one at a time
  (all telemetry stores have one: logs, analytics, metrics, traces, error occurrences, uptime results).
- **Contract:** the integration suite (all store behaviour through the real API and worker) runs on both engines;
  CI runs it a second time with `TEST_STORAGE_DRIVER=clickhouse`. Tests that inspect PostgreSQL internals check the
  same facts on ClickHouse or skip only the engine-specific precondition.
- **Schema:** `ch/migrations.ts` (own `schema_migrations` table, idempotent statements, applied by `runAllMigrations`
  when `CLICKHOUSE_URL` is set). Daily partitions (`toDate(ts)`), sort key `(organization_id, project_id, ts, …)`,
  absent strings stored as `''` and returned as `null`. Timestamps are passed as epoch ms and read with
  `toUnixTimestamp64Milli`, so nothing depends on server time zones.
- **Idempotency** (ADR 0005 on an engine without unique constraints): before inserting, a batch looks up which of its
  event ids already exist (bloom-filter skip index on `event_id`, bounded by the batch's time range) and writes only
  new rows — so the returned count and the rollup materialized views stay exact on retries. A retried identical block
  is also dropped by `insert_deduplication_token` (`non_replicated_deduplication_window`), and tables are
  `ReplacingMergeTree`, so the remaining race (two workers inserting the same event at the same instant) is removed at
  merge time; until then such a row can appear twice.
- **Rollups** are materialized views into `SummingMergeTree` tables (`log_volume`), queried with the same
  whole-slot + raw-edge split as PostgreSQL, so histograms and counts stay exact.
- **Full-text search:** `hasToken(lower(message), t)` for every search term, with a `tokenbf_v1` index on
  `lower(message)`. Terms are split on non-alphanumeric ASCII (ClickHouse's token rule), so `user-42` matches the
  tokens `user` and `42`; PostgreSQL's `simple` parser also indexes the hyphenated word. No stemming on either engine.
- **Retention:** table TTLs set from `RETENTION_*` at worker start (`materialize_ttl_after_modify = 0`).
- **Split stores:** state with uniqueness or updates stays in PostgreSQL — the transaction-name registry (cardinality
  cap), issues with their counters, hourly counts and activity (ADR 0010), confirmed uptime status changes (availability
  and outages; a few rows per monitor) and the platform self-monitoring counters. For errors, the issue transaction claims
  the batch's event ids in `telemetry.error_event_ids`, so only newly claimed occurrences count; the full occurrences
  are then written to ClickHouse (skipping those already there). A retry after a ClickHouse failure counts nothing
  twice and writes the missing rows. If a job is dead-lettered between the two writes, the issue counts occurrences
  whose payload is missing.
- **Deletion:** project / organization purge runs lightweight `DELETE`s on every tenant table (`CH_TENANT_TABLES`).

## Consequences
- ClickHouse SELECT aliases are visible in WHERE: never alias an expression with a column's own name.
- Inserts are synchronous (`async_insert = 0`) so an acknowledged queue job means stored rows; the worker already
  batches, which is what ClickHouse needs.
- Single-node ClickHouse in the production compose; a replicated cluster (`Replicated*MergeTree`, Keeper) is a
  deployment change of the table engines, not of the stores.
