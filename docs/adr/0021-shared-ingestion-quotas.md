# ADR 0021 — Ingestion quotas shared across replicas

- Status: Accepted
- Date: 2026-12-04

## Context

Each ingestion key has a quota (`rate_limit_per_sec`, token bucket with a 2 s burst). Until now the buckets lived in
each ingestion process, so with N replicas behind Traefik a key could send N× its quota.

## Decision

- `RateLimiter` interface in `@moooni/queue` (`take(id, cost, rate, burst) → seconds to wait`).
- With `QUEUE_DRIVER=redis` the buckets live in Redis on the queue's connection: one hash per key
  (`<QUEUE_PREFIX>rl:<keyId>` with `tokens`, `last`), updated by a Lua script that reads Redis' own clock (`TIME`), so
  replicas with skewed clocks agree. Idle buckets expire after a full refill (`burst / rate` + 1 s).
- With the PostgreSQL queue (one process, lightweight profile) the buckets stay in memory.
- If Redis does not answer, the request is judged by a process-local bucket rather than refused; the enqueue that
  follows needs Redis anyway and fails with 503 if it is really down.

## Consequences

- One Redis round trip per ingestion request (sub-millisecond on the same network).
- Quotas are exact across replicas; during a Redis outage they degrade to per-process.
- The login limiter in the API stays per process (single API container in the production profile).
