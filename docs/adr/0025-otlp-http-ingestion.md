# ADR 0025 — OTLP/HTTP ingestion (logs and traces)

- Status: Accepted
- Date: 2026-12-04

## Context

Applications already instrumented with OpenTelemetry should be able to send to Moooni without a Moooni SDK. OTLP/HTTP
is protobuf-encoded by default in the SDKs and in the Collector; JSON is optional.

## Decision

- Endpoints `POST /api/v1/ingest/otlp/v1/logs` and `/v1/traces` on the ingestion service (so SDKs use
  `OTEL_EXPORTER_OTLP_ENDPOINT=https://<host>/api/v1/ingest/otlp`), authenticated with ingestion keys
  (`Authorization: Bearer …`). Protobuf and JSON, gzip or not, same body limits as native ingestion.
- Protobuf is decoded by our own small reader (`apps/ingestion/src/otlp/protobuf.ts`) for exactly the OTLP log and
  trace messages, into the OTLP/JSON shape, so one translator serves both encodings. No runtime dependency; malformed
  input is rejected (truncation, overruns, unsupported wire types, nesting depth > 32).
- OTLP is translated into Moooni envelopes and goes through the normal pipeline (validation, key permissions, quotas,
  normalization, queue). Mapping: resource `service.name` / `service.version` / `deployment.environment(.name)` /
  `host.name` / `container.id` → service / release / environment / host / container; log severity numbers → the six
  Moooni levels; spans → trace segments of ADR 0016: an entry span (no parent, kind SERVER or CONSUMER, or a parent not
  in the same export) becomes a TRANSACTION and its descendants its inline spans (≤ 1000; more are reported dropped).
- Event ids are derived from the OTLP data (trace + span id; a hash of the log record), so retried exports are
  deduplicated by the stores. This makes it safe to answer 503 (retry the whole request) when the queue is full.
- Responses follow OTLP/HTTP: 200 with `partial_success` (rejected count and reasons) when some items were rejected,
  400 / 401 / 413 non-retryable, 429 / 503 with `Retry-After`; error bodies are `google.rpc.Status` in the request's
  encoding.
- Compatibility is tested with the official OpenTelemetry JS SDK exporters (protobuf and JSON; dev dependencies only).

## Consequences

- Metrics are not accepted yet: Moooni's METRIC events are host infrastructure metrics, and arbitrary application
  metrics need their own store (separate decision).
- Span events (e.g. recorded exceptions) and links are not stored.
- Child spans exported in a different request than their entry span (possible with very long requests and the batch
  span processor) become their own segments, linked by parent id in the trace view but also counted as transactions.
