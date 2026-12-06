# ADR 0040 — API rate limits shared through Redis

- Status: Accepted
- Date: 2026-12-06

## Context

The management API limits sign-in attempts, second-factor codes, password-reset and invitation requests, SSO starts,
monitor tests and channel tests (ADR 0029, 0035, 0037). Each limit lived in a token bucket inside the API process, so
with N API replicas an attacker got N times the budget (listed as a known limitation since Phase 8). Ingestion quotas
already share their buckets in Redis (`RedisRateLimiter`, ADR 0018) when `QUEUE_DRIVER=redis`.

## Decision

1. The API receives a `RateLimiter` in its services, built by the same factory as ingestion (`createRateLimiter`):
   the Redis limiter when the queue runs on Redis, the process-local one otherwise. No new setting.
2. Every API limit goes through it. Keys are `api:<limit name>:<sha256 of the subject>`, so addresses and e-mail
   addresses never appear in Redis key names, and API limits cannot collide with ingestion keys. Rates and bursts
   are unchanged.
3. When Redis does not answer, the limiter judges by a process-local bucket (the existing fallback, logged at most once
   a minute) rather than refusing or allowing everything.

## Consequences

- One budget across replicas when Redis is used; deployments on the PostgreSQL queue keep per-process limits (one
  replica is the normal case there).
- Each limited request makes one or two Redis round trips (a few hundred microseconds); these routes are low-volume.
- During a Redis outage the limits are per process again until Redis is back.
