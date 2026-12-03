# 0002 — Pluggable telemetry storage (PostgreSQL / ClickHouse)
Status: Accepted (2026-12-03)

**Context.** Lightweight profile must run on PostgreSQL only; production needs ClickHouse.
**Decision.** `packages/telemetry-storage` exposes narrow per-category interfaces (`LogStore`, `ErrorEventStore`, `AnalyticsStore`, `MetricStore`, `UptimeStore`, `SpanStore`) with query methods shaped by dashboard needs (not generic SQL). PostgreSQL implementation first (partitioned tables), ClickHouse in Phase 7. One contract test suite runs against both.
**Consequences.** No raw driver use outside this package. Some queries (percentiles, uniques) are approximate on CH and exact-ish on PG; the interface returns values labeled accordingly.
