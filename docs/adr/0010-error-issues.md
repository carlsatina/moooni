# 0010 — Error issues: grouping, storage and workflow
Status: Accepted (2026-12-04)

**Context.** Errors must be grouped into issues that survive deploys, support a triage workflow (status, assignee,
comments, regressions) and stay correct under at-least-once delivery.

**Decision.**
- **Grouping** (`apps/worker/src/errors/fingerprint.ts`), in order:
  1. a client-supplied `fingerprint` (`{{default}}` expands to the automatic one);
  2. the exception type plus up to 10 frames nearest the throw: in-app frames when the event marks any, otherwise all.
     A frame contributes its module or normalized file name (no host, query, build hash or per-release directory),
     its function name, and the source `context_line` when present. **Line and column numbers are ignored**, so
     deploys do not split issues.
  3. without usable frames: exception type plus the message with numbers, ids, URLs, e-mails and quoted strings removed.
  The fingerprint is a SHA-256 of those parts; the strategy is stored on the issue and shown in the UI.
- **Storage.** `telemetry.issues` (one row per project + fingerprint), `telemetry.issue_hourly` (counts),
  `telemetry.issue_activity` (timeline, comments) live in PostgreSQL in **every** profile, because they are mutable and
  small. Occurrences go to the partitioned, append-only `telemetry.error_events` (ClickHouse candidate in Phase 7).
- **Idempotency.** One transaction per batch: create missing issues, insert occurrences with `ON CONFLICT DO NOTHING`,
  then update counters only from the rows actually inserted. Issue rows are locked in id order to avoid deadlocks
  between workers.
- **Regression.** A resolved issue reopens (status `unresolved`, `regressed_at` set, timeline entry) when an occurrence
  newer than `resolved_at` arrives. Late events older than the resolution do not reopen it. Ignored issues stay ignored.
- **Scrubbing** happens server-side for every error regardless of SDK: sensitive keys (password, token, auth, cookie,
  card, …) in attributes, tags and breadcrumb data, sensitive query parameters, bearer/basic credentials, URL user-info
  and Moooni keys in free text.

**Consequences.** Re-grouping existing issues after changing the algorithm is not supported (new events would form new
issues); the algorithm is versioned by this ADR. Merging/splitting issues by hand is future work.
