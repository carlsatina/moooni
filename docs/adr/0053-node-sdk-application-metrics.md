# ADR 0053 — Application metrics in the Node SDK

- Status: Accepted
- Date: 2026-12-08

## Context

ADR 0046 added application metrics (counters, gauges, histograms) to Moooni, but only through OpenTelemetry. A
Node.js service that already uses `@moooni/node` for errors, logs, traces and process metrics had to add the
OpenTelemetry SDK, an OTLP exporter and a second configuration to count things like completed sales or failed logins.

## Decision

1. `@moooni/node` gains `counter(name, { unit })`, `histogram(name, { unit, boundaries })` and `gauge(name, { unit })`
   on both `Monitor` and `NodeClient`. `Monitor` instruments can be created at module load, before `init()`: each
   call goes to the client current at that moment, and nothing is recorded without one. Calls never throw; bad input
   (negative or non-finite values, a name used for another kind) is ignored and reported once with `debug`.
2. Aggregation in memory, exported every `metricsInterval` (default 60 s, the OpenTelemetry default) as the METRIC
   events of kind `otel` that the OTLP receiver already produces (ADR 0046), through the SDK's existing
   `/api/v1/ingest/events` transport. No server change: storage, querying and the Metrics page are shared.
   - Counters: `type: sum`, `temporality: delta`, `monotonic: true`, `start` = the previous export.
   - Histograms: `delta`, explicit bounds (default the OpenTelemetry bounds 0 … 10 000, at most 200), count, sum,
     min, max. Bucket i holds (bound[i-1], bound[i]].
   - Gauges: the last value of each series, every interval until changed.
   - Counters and histograms without measurements in an interval are not sent.
3. Delta rather than cumulative: no state has to survive between exports, a restart cannot be mistaken for a counter
   reset, and the server already handles both.
4. Attributes become strings, sorted by key, at most 32 (keys ≤ 128, values ≤ 256 characters); `null`/`undefined`
   are left out. At most 1000 attribute combinations per metric per interval (one METRIC event holds 1000 points) and
   500 metric names per process; more are dropped with a warning, a guard against ids in attributes.
5. Exports are emitted outside the request scope (no request or trace ids). `flush()` and `beforeExit` export first
   when something was recorded since the last export (not otherwise, so gauges cannot make `beforeExit` loop).
   `metrics: false` turns it off.

## Consequences

- Node services get custom metrics without new dependencies; the SDK stays dependency-free.
- One METRIC event per metric per interval counts toward the quota, as for OTLP (ADR 0046).
- A process that dies without `close()`/`flush()` loses the measurements of its current interval (at most
  `metricsInterval`).
- Several processes of one service on one host with the same attributes write the same series; delta points add up
  at query time, so counters and histograms stay correct; gauges are averaged (or max/min) across them.
