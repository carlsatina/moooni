# ADR 0046 — Application metrics from OpenTelemetry

- Status: Accepted
- Date: 2026-12-06

## Context

ADR 0025 left OTLP metrics out: Moooni's METRIC events were host, container and Node.js process samples with fixed
fields. Backends instrumented with OpenTelemetry (.NET, Java, Python, Go) export their runtime and request metrics
and the team's own counters and histograms; these are arbitrary names, attributes and kinds, with two temporalities.

## Decision

1. **Receiver.** `POST /api/v1/ingest/otlp/v1/metrics` next to logs and traces, protobuf (the own reader now handles
   packed repeated fields, `sfixed64` and `sint32`) or JSON. Each metric of a resource becomes a METRIC event of a
   fourth kind, `otel`, carrying up to 1000 data points (more are split), with a content-derived event id so a
   retried export is stored once. Gauges, sums and histograms are kept as they come; exponential histograms are
   converted to explicit bounds (halving the resolution until ≤ 200 buckets); summaries, points without a value
   (`NO_RECORDED_VALUE`), sums without temporality and points outside 7 days back / 5 minutes ahead are rejected
   through `partialSuccess.rejectedDataPoints`. Point attributes become strings, at most 32. `host_id` is optional
   for this kind and the events never register a server. Allowed for the key types that may send METRIC (server and
   agent keys); a browser key's points are rejected as partial success, as ADR 0025 does for other signals.
2. **Storage** (`telemetry.app_metrics` in PostgreSQL, daily partitions; `app_metrics` ReplacingMergeTree in
   ClickHouse): one row per data point with resource fields (service, environment, host), a series key (hash of name,
   resource and attributes), the attributes, and value or count/sum/min/max/bounds/buckets, start time and
   temporality. Retention `RETENTION_METRICS_DAYS` (and tenant overrides, category `metrics`), purged with the
   project or organization. Deduplicated by (project, event id, series, time).
3. **Query-time maths** (`packages/telemetry-storage/src/app-metrics.ts`, one implementation for both drivers): the
   stores return raw points of the chosen series (sorted, ≤ 500 000 rows, otherwise the request is refused with a
   hint to narrow it); `aggregate` buckets them:
   - a metric's *shape*: histogram; counter (monotonic sums, any delta sum); gauge (gauges and cumulative up-down
     counters, read as levels);
   - counters: increments between consecutive cumulative points of a series; a new start time or a smaller value is
     a reset and counts whole; the first point counts whole only if its counter started inside the range (the query
     reads 15 minutes before the range for a baseline). Rate = increase / step;
   - histograms: the same differencing on count, sum and bucket counts; percentiles by linear interpolation within
     buckets (min/max close the open ends), across differing bucket layouts by bisection on the combined
     distribution;
   - gauges: mean per series per bucket, then avg / min / max / sum across series.

   Group by service, environment, host or an attribute; filters `key=value`; at most 10 lines (largest first), steps
   from 1 minute (≤ 200 points), ranges up to 31 days.
4. **API and UI.** `GET /projects/{id}/app-metrics` (catalog with shape and aggregations),
   `/app-metrics/attributes` (keys and top values), `/app-metrics/query` (`telemetry:read`). Web: Metrics page in the
   sidebar, state in the URL.

## Consequences

- No rollups yet: long ranges over many series read many raw rows (the 500 000-row cap protects the server). An
  hourly rollup like ADR 0013 can be added when needed.
- Quotas count one event per metric per export (per 1000 points), not per data point.
- No alert rules or dashboard cards on these metrics yet; no exemplars; metric descriptions are not stored.
- In ClickHouse, reads use `FINAL` so an unmerged retried insert is not counted twice.
- A cumulative exponential histogram that changes scale between exports loses that interval's percentile data (the
  bucket counts cannot be differenced); counts and sums are still right.
