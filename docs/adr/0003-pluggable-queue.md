# 0003 — Pluggable batch queue (PostgreSQL / Redis)
Status: Accepted (2026-12-03)

**Context.** Ingestion must ack only after durable acceptance, with bounded queues and priority. Lightweight profile has no Redis.
**Decision.** `TelemetryQueue` interface. Jobs carry batches of events. PG implementation uses a `ingest_queue` table with `FOR UPDATE SKIP LOCKED`, priority lanes and a max-depth check. Redis implementation (BullMQ, or Redis Streams if profiling shows BullMQ overhead) for production.
**Consequences.** Ingestion stays storage-agnostic. PG queue throughput ceiling must be measured and documented in Phase 1 benchmark.
