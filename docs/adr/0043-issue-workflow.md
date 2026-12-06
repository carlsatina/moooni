# ADR 0043 — Issue workflow: resolve in next release, ignore until, merge

- Status: Accepted
- Date: 2026-12-06

## Context

Issues could only be unresolved, resolved (any newer event reopens them) or ignored (forever). Three common situations
had no good answer:

- A fix is merged but not deployed yet. Resolving now reopens the issue at once, because the old release keeps
  sending the error (browsers with the old bundle, servers not yet upgraded).
- A noisy, known error should stay quiet for a while, or until it gets worse, without being forgotten forever.
- The same bug grouped into several issues (thrown from two call sites, or before and after a refactor), splitting
  its counts and history.

## Decision

1. **Resolve in the next release.** On `PATCH /issues/{id}` with `status: resolved, inNextRelease: true` the issue
   stores the releases it was seen in (`resolved_releases`: every distinct release of its events, at most 1,000, plus
   the last release). It reopens (as a regression: `regressed_at`, activity `regressed`, regression alerts) only when
   an event arrives in a release **not** in that list. Events without a release never reopen it; an issue that has no
   release information cannot be resolved this way (400). Release names are compared as strings, not ordered: a
   release first used after the fix counts as "next", whatever its name.
2. **Ignore until.** `status: ignored` with `ignoreUntil` (a future time) or `ignoreForEvents` (N more events,
   stored as the `times_seen` to reach). The issue stays ignored until an event arrives after that time, or the count
   is reached; then it becomes unresolved with activity `unignored` and `regressed_at` set, so regression alerts fire.
   Without either it is ignored forever, as before. Expiry is checked when events arrive: an ignored issue with no new
   events stays ignored.
3. **Merge.** `POST /projects/{id}/issues/merge {into, issueIds}` (`issue:manage`, same project). Merged issues get
   status `merged` and `merged_into`; issues already merged into them follow. The target takes their event count,
   first/last seen and releases, environments and hourly counts. **Occurrences are not moved:** reading an issue's events,
   stats, sessions and releases includes the issues merged into it. That works the same on PostgreSQL and on ClickHouse,
   where `issue_id` is part of the sort key and cannot be updated cheaply. New occurrences of a merged issue's
   fingerprint are counted on the target (the issue transaction follows `merged_into` before locking, in id order).
   Merged issues are hidden from lists, cannot be changed, and their page opens the target. Merging cannot be undone.
4. Issue rows stay in PostgreSQL in both storage profiles, so all three live in one place (`PgIssueStore`);
   `ChIssueStore` only expands an issue id to the ids merged into it when it reads occurrences.

## Consequences

- One extra small query per issue read on ClickHouse (the merged ids), and an `IN` list instead of one id.
- "Resolved in next release" is only as good as the `release` the SDKs send; the guides already ask for it.
- No unmerge: separating events again would need fingerprints per event, which would be a new decision.
