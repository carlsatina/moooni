# ADR 0018 — Redis queue: sorted sets and Lua, same contract as the PostgreSQL queue

- Status: Accepted (refines ADR 0003)
- Date: 2026-12-04

## Context
ADR 0003 planned a Redis queue (BullMQ or Streams) for the production profile, where several ingestion and worker
replicas share one queue and PostgreSQL should only store telemetry. The `TelemetryQueue` contract is: durable
enqueue before the ack, bounded depth with headroom for the high-priority lane, leases with a visibility timeout
(a crashed worker's job reappears), exponential backoff with jitter, dead letter after N attempts.

## Decision
- **Plain Redis data structures driven by four Lua scripts** (`packages/queue/src/redis-queue.ts`), not BullMQ or
  Streams: per job a hash (kind, lane, attempts, events JSON, enqueue time, last error); per lane a sorted set
  `id → available-at`; a pending-events counter; a dead-letter list. Enqueue checks the depth and inserts
  atomically; lease picks ready ids lane by lane and pushes their score forward by the visibility timeout; ack
  deletes; fail reschedules or moves the job to the dead list. This maps 1:1 onto the PostgreSQL queue semantics
  (`available_at`), which BullMQ (job state machine, own retry policy) and Streams (consumer groups, pending entry
  lists, no per-message delay) do not, and it needs no extra dependency besides the client (`ioredis`).
- All keys share a hash tag `{prefix}` so the scripts also work on Redis Cluster (one slot; scale with separate
  prefixes per deployment if ever needed).
- Selected with `QUEUE_DRIVER=redis` + `REDIS_URL` (`QUEUE_PREFIX` optional); PostgreSQL stays the default.
- One contract test suite (`tests/integration/queue.contract.int.test.ts`) runs against both drivers, and CI runs
  the whole integration suite a second time on Redis (`TEST_QUEUE_DRIVER=redis`).

## Consequences
- Durability depends on Redis persistence: the production compose enables AOF with `appendfsync everysec` (at most
  ~1 s of acknowledged batches lost if the Redis host loses power); `always` removes that window at a throughput cost.
- Redis memory bounds the backlog: `INGEST_MAX_QUEUE_EVENTS` must fit in `maxmemory` (roughly 1 KB per event), and
  Redis must use `maxmemory-policy noeviction` so queued jobs are never evicted.
- The dead-letter list keeps payloads; inspection via `RedisQueue.deadLetters()`; there is no automatic expiry.
