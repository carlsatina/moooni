# ADR 0012 — Log volume rollup (5-minute slots) maintained with each insert

- Status: Accepted
- Date: 2026-12-04

## Context
The log explorer draws a histogram for the selected range, the services filter lists services in the range, and the
overview shows 24 h counts per severity. All three counted raw rows: at 20 M logs over 14 days the 24 h histogram took
p95 1.8 s and the 7-day one 8.7 s (`tests/performance/reports/logs-2026-12-03-20M.md`).

## Decision
- `telemetry.log_volume(organization_id, project_id, slot, service, environment, severity, n)` with 5-minute slots.
- Maintained **in the same SQL statement** as the log insert (a data-modifying CTE over `INSERT … ON CONFLICT DO
  NOTHING RETURNING`), so only rows actually stored are counted: exact under retries, duplicates and worker crashes.
- Reads are hybrid, like analytics (ADR 0009): whole slots from `log_volume`, the partial slots at the range edges from
  raw logs. Used when the filters are only severity, service and environment (and, for the histogram, buckets are
  multiples of 5 minutes); any other filter (full text, trace, host, attributes, application) reads raw logs.
- Retention deletes slots older than `RETENTION_LOGS_DAYS`; project/organization deletion purges it; migration 0004
  backfills it from existing logs.

## Consequences
- Extra upsert per insert batch (a few rows per batch); concurrent workers updating the same slot serialize on that row.
- Bulk loads that bypass `PgLogStore.insert` must rebuild `log_volume` (the benchmark does).
- Filtered histograms (e.g. full-text) still scan raw logs.
