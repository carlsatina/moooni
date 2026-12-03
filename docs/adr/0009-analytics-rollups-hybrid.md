# 0009 — Analytics storage: raw events + daily rollups, read as a hybrid
Status: Accepted (2026-12-04)

**Context.** Dashboards must answer "last 7 days … 12 months" quickly in the lightweight (PostgreSQL-only) profile,
while fresh page views must appear within seconds, and arbitrary filter combinations must still work.

**Decision.**
- Raw page views and custom events go to `telemetry.analytics_events` (daily partitions, IP never stored, idempotent on
  `(project_id, event_id, ts)`), retained `RETENTION_ANALYTICS_DAYS` (default 90).
- The worker computes `telemetry.analytics_daily`: per project/application/UTC day, totals plus one row per value of a
  fixed set of dimensions (path, entry, exit, referrer, UTM source/medium/campaign, country, browser, OS, device, event),
  with page views, events, distinct visitors, sessions, bounces and duration. Recomputing a day is idempotent
  (delete + insert in one transaction). Retained `RETENTION_ANALYTICS_ROLLUP_DAYS` (default 365).
- Queries without dimension filters and spanning ≥ 2 days read **complete past UTC days from rollups and everything since
  midnight UTC from raw events** and add the two. Filtered queries, hour buckets, non-UTC day buckets and funnels/journeys/
  goals always read raw events.
- Rollups for yesterday and the day before are recomputed hourly (late events: SDKs may send events up to 7 days old).

**Consequences.**
- "Visitors" over multi-day ranges is the **sum of daily unique visitors** (the cookie-free hash rotates daily anyway, ADR 0006).
  Raw-path answers count distinct hashes over the range, which is the same for single-day ranges and may be lower for multi-day ones.
- A range's first day is counted as a whole UTC day when served from rollups.
- Events that arrive more than ~2 days late are in raw-event queries but not in rollups until the next worker restart
  (which recomputes four days).
- Phase 7 replaces this with ClickHouse materialized views behind the same `AnalyticsStore` interface.
