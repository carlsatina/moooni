# ADR 0014 — Uptime checks: scheduler, SSRF guard, status history and SLA

- Status: Accepted
- Date: 2026-12-04

## Context
Phase 5 adds uptime monitoring: HTTP(S) (status, keyword, JSON value, redirects, TLS expiry), TCP and DNS checks run
by the server against user-supplied targets, availability / SLA / latency-percentile reports, and maintenance windows.
Running requests to arbitrary user input from inside the deployment is a server-side request forgery risk (cloud
metadata endpoints, the database, internal admin panels).

## Decision
- **Checks** live in `packages/uptime` (no database access): `runHttp`, `runTcp`, `runDns`. HTTP uses `node:http(s)`
  with a fresh connection per check, a 1 MiB body cap, an overall timeout across redirects, and manual redirect
  following (default 5 hops). ICMP is not implemented (raw sockets need privileges); TCP checks cover reachability.
- **SSRF guard** (`SsrfGuard`): only `http`/`https`, no URL credentials; destinations in private, loopback,
  link-local (incl. 169.254.169.254), CGNAT, multicast, reserved and documentation ranges are refused, also when
  written as IPv4-mapped, IPv4-compatible, NAT64, 6to4 or Teredo IPv6, or as decimal/hex/octal IPv4. A host name is
  refused if **any** of its addresses is denied. The connection uses a `lookup` hook that re-resolves and re-validates
  and connects to the vetted address, so DNS rebinding cannot reach an internal address; every redirect hop is
  validated again; DNS checks validate a custom resolver address. Operators allow internal ranges explicitly with
  `UPTIME_ALLOW_CIDRS`. The same guard is used for outgoing webhooks (ADR 0015).
- **Scheduling**: `uptime_monitors.next_run_at`; the worker claims due monitors with `UPDATE … FROM (SELECT … FOR
  UPDATE SKIP LOCKED)` and reschedules them in the same statement, so several workers share monitors without double
  runs. Limits per process: `UPTIME_CONCURRENCY` (50) and per organization `UPTIME_ORG_CONCURRENCY` (10). A failing or
  down monitor is rechecked every `retryIntervalSec` (default 20 s) so outages are confirmed and cleared quickly.
- **Status**: `unknown → up`, `up → pending` on a failure, `→ down` after `failureThreshold` consecutive failures
  (default 3, so a single transient failure never alerts), `down → up` after `recoveryThreshold` successes. Confirmed
  transitions (`up`, `down`, `paused`) are appended to `telemetry.uptime_state_changes` and passed to the alert engine.
- **Storage**: every check in `telemetry.uptime_results` (daily partitions, `RETENTION_UPTIME_DAYS` = 30);
  `telemetry.uptime_daily` (checks, failures, latency avg/p50/p95/max per monitor per day, recomputed by the worker for
  recent days); state changes kept `RETENTION_UPTIME_ROLLUP_DAYS` (400) for yearly SLA.
- **Availability** is time-weighted from the status history: down time ÷ observed time, where observed time excludes
  paused periods and maintenance windows (one-off, daily or weekly). Latency percentiles are exact from raw checks up
  to 31 days; longer ranges use a check-weighted average of daily percentiles (approximation; p99 not available).

## Consequences
- Checks run from the server's network location only (single region). Private targets need `UPTIME_ALLOW_CIDRS`
  (or, later, checks executed by an agent inside that network).
- A check that outlives its next due time cannot overlap the next run (next run ≥ timeout + 1 s).
- Status changes are evaluated per check, so detection latency is bounded by `retryIntervalSec × (threshold − 1)`
  after the first failure plus the check timeout.
