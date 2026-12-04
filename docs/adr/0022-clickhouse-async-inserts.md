# ADR 0022 — Fewer, larger ClickHouse writes: worker linger (async inserts rejected)

- Status: Accepted
- Date: 2026-12-04

## Context

ADR 0019 writes one synchronous insert per worker lease. In the 30-minute 10 000 events/s run on the production
profile (4 vCPU Docker VM; report `production-2026-12-04-10000eps-30m-sync-inserts.md`) the workers sent ~25 small
inserts per second (~350 rows each while the queue was short). Every insert became a part, ClickHouse merged
continuously (1 683 merges in the first 5 minutes) and starved the shared CPU: time waiting for a CPU grew from 16 ms
to 571 ms per insert and the duplicate-check lookup from 10 ms to 395 ms. Throughput fell below the arrival rate and the
queue filled to its 1 M cap (no data lost; P95 ack 4.4 s; 2.7 % of requests refused with 429).

## Options

1. **ClickHouse async inserts** (`async_insert=1, wait_for_async_insert=1`). Measured and rejected (report
   `…-30m-async-inserts.md`): ClickHouse buffers per distinct settings, and every batch carries its own
   `insert_deduplication_token`, so no two inserts shared a buffer — one flush per insert, each insert waiting up to
   several seconds for its own flush (4.8 s wall time for 18 ms of CPU). Throughput halved. Dropping the tokens would
   remove the protection against retried blocks.
2. **Batch in the worker** (chosen).

## Decision

- `WORKER_LINGER_MS`: when a lease returns fewer than `WORKER_BATCH_JOBS` jobs, the worker keeps leasing (every 50 ms)
  until the batch is full or the linger elapses, then writes once per sink. 0 (default, lightweight profile) keeps the
  previous behaviour.
- Production compose: `WORKER_BATCH_JOBS=100` (10 000 events at 100 per request), `WORKER_LINGER_MS=500`.
- Inserts stay synchronous (`async_insert=0`): an ack still means the data is in a part. Deduplication tokens, the
  pre-insert lookup and ReplacingMergeTree (ADR 0019) are unchanged.

## Consequences

- Inserts per table scale with time (≈ concurrency × 2 per second at most) instead of with request rate; parts and
  merges drop accordingly.
- Up to 500 ms more between ingestion and visibility when traffic is light. Leased jobs wait at most the linger before
  being written, far below the 60 s visibility timeout.
