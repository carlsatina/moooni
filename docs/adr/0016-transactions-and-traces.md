# ADR 0016 — Performance monitoring: transactions, spans and distributed traces

- Status: Accepted
- Date: 2026-12-04

## Context
Phase 6 adds APM: latency percentiles, throughput and error rate per endpoint / page / job, Web Vitals, and a
waterfall of one request across the browser and several backends. Volumes are high (every request), names are
unbounded if raw URLs leak in, and percentiles must be correct for short ranges and cheap for long ones.

## Decision
- **Unit of ingestion: one `TRANSACTION` event per trace segment** — what one service did for one request (or one
  page load / navigation, or one job), with its spans inline (≤ 1000). No separate `SPAN` events: a segment is
  produced and sent by one process at the end of its work, so inlining avoids a join and a second delivery path.
  W3C ids are required (`trace_id` 32 hex, `span_id` 16 hex; `trace_ids_required` otherwise); the caller's span is
  `data.parent_span_id`. The **W3C `traceparent` header** links segments across services and carries the sampling
  decision (flag `01`).
- **Storage** (`packages/telemetry-storage`, migration `0007_traces`):
  - `telemetry.transactions` and `telemetry.spans`: raw rows, daily partitions, `RETENTION_TRACES_DAYS` (7).
    Idempotent on `(event_id)` / `(transaction event, span_id)` like every other stream (ADR 0005).
  - `telemetry.transaction_names`: the **cardinality cap** — at most `TRACES_MAX_NAMES_PER_PROJECT` (1000) distinct
    names per project; later names are stored as `<other>`. Names are also normalized at ingestion (numbers, UUIDs,
    long hex and token-like segments → `:id`; query strings dropped), so a forgotten route template does not explode
    the list.
  - `telemetry.transactions_1h`: hourly rollup per (project, application, environment, name, op) with a **log-bucket
    latency histogram** (factor 1.1, bucket `LEAST(250, floor(ln(d+1)/ln 1.1))`): one row per non-empty bucket,
    count / errors / sum. Percentiles from it are within ~5 %. Kept `RETENTION_TRACES_ROLLUP_DAYS` (90).
- **Read path:** ranges ≤ 48 h that are still inside raw retention are answered **exactly** from raw rows
  (`percentile_cont`); longer ranges use the histogram rollup (`exact: false` in the API, shown as "≈" in the UI).
  Counts are weighted by `sample_weight = 1 / sample_rate`; percentiles are computed on the sampled rows.
  `is_error` = status `error` (or any non-ok, non-cancelled status) or HTTP ≥ 500.
- **SDKs:** tracing is opt-in (`tracesSampleRate`, default 0). Node: incoming requests (express/fastify) become
  `http.server` transactions named by the route template; outgoing `fetch` / `http(s)` calls get `http.client` spans
  and `traceparent`; optional pg instrumentation (`db.query` spans, query text only, never values); manual
  `startSpan` / `startTransaction`. `traceparent` is propagated even when tracing is off, so downstream services can
  still record. Browser: `pageload` (Navigation Timing phases, resources, FCP / LCP / CLS / INP / TTFB) and
  `navigation` transactions ending after 1 s of network idle; `traceparent` to same-origin requests and to
  `tracePropagationTargets` only (cross-origin needs CORS consent).
- **Trace lookup** is organization-wide (`/organizations/:id/traces/:traceId`) because one trace crosses projects.

## Consequences
- A waterfall shows segments even when the parent segment was not sampled or not instrumented (missing parents
  become roots); clock skew between hosts shows as offset bars — accepted, no server-side skew correction.
- Tail-based sampling is not possible (decisions are head-based in the first SDK).
- Percentiles over long ranges are approximate by design; the UI says so.
- Unmatched routes in the Node SDK are named `<METHOD> <unmatched>` for 404s to keep scanners out of the list.
