# ADR 0013 — Infrastructure metrics: typed samples, hourly rollups, registry in Prisma

- Status: Accepted
- Date: 2026-12-04

## Context
The Go agent (Phase 4) sends a host sample and a containers sample every interval (30 s default) plus a heartbeat
with inventory every 60 s. Dashboards need the latest state per host/container, charts from 1 hour to 90 days, and an
online/offline status. PLAN.md §4 names "1m/1h/1d rollups" for the PostgreSQL profile.

## Decision
- **Samples**: `telemetry.metrics_host` (one row per host sample: typed columns for charted values + a `details` JSON
  for per-device disks / disk I/O / interfaces / temperatures) and `telemetry.metrics_container` (one row per
  container per sample). Daily partitions, `RETENTION_METRICS_DAYS` (default 7). Idempotent on
  `(project, host, event_id, ts)` / `(project, event_id, container_id, ts)`.
- **Rollups**: `metrics_host_1h` / `metrics_container_1h` (avg, max, sample count per hour), recomputed by the worker
  every 10 minutes for the last 2 complete hours, and for the last 26 hours after a worker start (covers late agent
  backfill). `RETENTION_METRICS_ROLLUP_DAYS` (default 90).
  - **No 1-minute table**: with 30 s samples a 1-minute bucket holds 2 rows; reading raw over ≤ 7 days is cheap with
    the `(project, host, ts)` index, so a 1m rollup would only duplicate the raw data.
  - **No 1-day table**: daily points are aggregated from hourly rows at read time (24 rows per host per day).
- **Reads**: the bucket size is chosen so a range gives ≤ 300 points. Buckets < 1 h read raw samples; ≥ 1 h read the
  hourly rollup for complete, rolled-up hours and raw samples for the most recent hours (hybrid, sample-weighted
  averages, max of maxima), like ADR 0009/0012.
- **Registry** (`servers`, `containers` in Prisma): a server is keyed by the agent's host id (machine-id by default)
  per project and is registered by its first heartbeat or metric; heartbeats carry inventory. A container is keyed
  by `(project, host_id, container_id)` with `first_seen_at`/`last_seen_at` — container ids change when a container
  is re-created, so this records which container ran on which host and when. Upserts never move `last_seen_at`
  backwards and replayed (older) heartbeats never overwrite newer inventory.
- **Status** is derived on read: offline when nothing arrived for 3 expected intervals (≥ 3 minutes). Alerting on it
  arrives with the alert engine (Phase 5).

## Consequences
- The PG profile carries ~2 × 86 400 / interval host rows per host per day plus one row per container per sample:
  50 hosts × 20 containers at 30 s ≈ 3 M rows/day — fine for PG; larger fleets are the ClickHouse profile (Phase 7).
- Per-device history (each disk, each interface) is not charted; only aggregates (max disk usage, summed I/O and
  traffic) have series. Per-device latest values are shown from `details`.
- A server removed in the UI is re-registered if its agent keeps reporting.
