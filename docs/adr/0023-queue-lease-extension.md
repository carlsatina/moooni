# ADR 0023 — Queue lease extension during long writes

- Status: Accepted
- Date: 2026-12-04

## Context

Workers lease jobs with a 60 s visibility timeout (ADR 0003, 0018). In the production benchmark, ClickHouse inserts
under load took up to 75 s. The leases expired mid-write, another worker leased the same jobs and wrote them again.
Event ids made the duplicates harmless in storage, but the repeated work added load exactly when the system was
already behind. Raising the timeout instead would delay recovery after a real worker crash by the same amount.

## Decision

- `TelemetryQueue.extend(jobs, visibilityTimeoutMs)` pushes the visibility of jobs the caller still holds. The job's
  `attempts` count identifies the lease (every lease increments it), so the call never extends a job another worker
  has re-leased, and does nothing for acked jobs. An expired lease that nobody took yet is still extended.
  Implemented in both queues (one `UPDATE … FROM unnest` in PostgreSQL, one Lua script in Redis) and covered by the
  shared contract test.
- The worker's `LeaseKeeper` extends every held job every third of the timeout, from the first lease until ack or
  fail. `release` waits for an extension in flight, so an extension never lands after `fail` and postpones a retry.
- A job reported lost (re-leased elsewhere) is logged and counted (`worker.lease.lost`); the write still completes.

## Consequences

- A crashed worker's jobs still reappear after one visibility timeout (60 s); a slow worker keeps its jobs.
- One extra queue call per worker loop every 20 s during long writes (negligible).
- No fencing: if a worker is paused longer than the timeout (e.g. a long GC or VM stall) another worker can take the
  jobs; storage idempotency by event id remains the guarantee against duplicates.
