# ADR 0026 — Usage metering and organization limits

- Status: Accepted
- Date: 2026-12-04

## Context

Phase 8 needs per-organization usage numbers (for administration, reports and a later billing hook) and a way for the
platform administrator to cap or stop an organization's ingestion. The ingestion path must stay fast: one extra
database round trip per request is not acceptable at 10k events/s.

## Decision

- **What is counted:** events *accepted* by ingestion (committed to the queue), per organization, project, UTC day and
  event type. Rejected events (validation, permissions, quota, overload) are not counted. Counting happens at
  ingestion, not in the worker, so the number is what the customer sent and was told was accepted, independent of
  later deduplication.
- **Storage:** `telemetry.usage_daily (organization_id, day, project_id, event_type) → events`, in PostgreSQL for both
  storage drivers (it is small: one row per org × project × type × day). Accessed only through `UsageStore`
  (`packages/telemetry-storage`). Rows stay when a project is deleted (the events counted toward the month) and are
  removed with the organization.
- **Write path:** each ingestion replica buffers counts in memory (`UsageMeter`) and upserts them every 5 s and on
  shutdown (one `unnest` upsert). A crash loses at most 5 s of counts on that replica, which only ever under-counts.
- **Limits** on `organizations`: `monthly_event_quota` (null = unlimited; 0 = nothing allowed) and `suspended_at` /
  `suspended_reason`. They are read with the key (same cache, `INGEST_KEY_CACHE_TTL_MS`), so changes apply within the
  key cache TTL (30 s default).
- **Admission order** for every native and OTLP request: suspended → 403 `ORG_SUSPENDED` (OTLP: gRPC 7); month-to-date
  ≥ quota → 429 `QUOTA_EXCEEDED` with `Retry-After = min(3600, seconds to next month)` (OTLP: gRPC 8); then the per-key
  rate limit. Month-to-date is the stored total plus this replica's unflushed counts, cached for 15 s per org.
  The check is "under the quota when the request starts", so a request is admitted whole; the overshoot is bounded by
  (replicas × requests in a 15 s cache window). This is a soft quota, chosen over a strict counter in Redis/PG per
  request.
- **API:** `GET /organizations/:orgId/usage` (any member: month-to-date, quota, suspension, daily breakdown);
  `GET /admin/organizations` and `PATCH /admin/organizations/:orgId` (super administrators; audit-logged as
  `organization.limits_updated`).
- **Validation:** JSON request bodies are no longer type-coerced by Ajv (coercion had turned `null` into `0` in
  nullable body fields, i.e. "unlimited" into "nothing allowed"); query strings and path parameters still are.

## Consequences

- Quotas are soft (bounded overshoot) and month boundaries are UTC.
- Usage of a replica that crashes in the 5 s window is lost (under-count, never over-count).
- No per-project quotas yet; per-key rate limits remain the per-project control.
