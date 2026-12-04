# ADR 0017 — Application process metrics from the Node SDK

- Status: Accepted
- Date: 2026-12-04

## Context
The plan's Node SDK includes process metrics (CPU, memory, event loop, GC). They are per *program instance*, not per
machine: several processes of several services can share a host, and the same service runs on many hosts. The
infrastructure pipeline (ADR 0013) is keyed by host and drives the server registry and host alerts.

## Decision
- Reuse the **`METRIC` event type with a third kind, `process`** (schema in `packages/telemetry-schema/src/infra.ts`):
  runtime, version, pid, uptime, CPU % of one core over the interval, RSS / heap / external bytes, event-loop delay
  p50 / p99 / max and utilization, GC count and pause time since the previous sample, active handles. Sent with a
  `SERVER_INGEST` key every 30 s (`processMetrics`, `processMetricsInterval`); `host_id` = machine, `service` =
  application.
- Stored in **`telemetry.metrics_process`** (daily partitions, `RETENTION_METRICS_DAYS`, purged with the project).
  Raw rows only — one row per process per 30 s is small next to logs and traces, and the charts need at most 31 days
  of buckets; an hourly rollup can be added like ADR 0013 if longer retention is needed.
- The worker's infrastructure sink stores them but **does not register servers** from `kind=process`.
- API: `/projects/:id/runtime` (services and their processes with the newest sample) and
  `/projects/:id/runtime/series?service=` (buckets: averages across processes, maxima of the worst process, GC
  pause per process per minute, zero-filled). UI: "Node.js runtime" tab on the Performance page.

## Consequences
- No alert rule kind for process metrics yet (host metrics alerts cover machines); can be added to the rule
  evaluators later.
- A process is identified by (environment, host, pid): restarts show as a new process.
