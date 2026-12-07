# ADR 0049 — Issue list: substring search, bulk changes, bounded issue stats

- Status: Accepted
- Date: 2026-12-07

## Context

Triage on the issue list was slower than it needed to be:

- Search used `plainto_tsquery('simple')` over title and culprit. It matched whole tokens only, so `TypeErr`,
  `declined` (inside `CardDeclinedError`) or `checkout` (inside `src/checkout.ts`) found nothing.
- Only merging worked on a selection; resolving, ignoring or assigning twenty issues took twenty page visits.
- The API could filter by environment, but the page had no way to choose one.
- The issue page computed exact distinct users and sessions, top releases and environments, and the sessions for
  "left right after" over **every** stored occurrence of the issue on every view. An issue with millions of events
  scanned its whole retention each time the page loaded, regained focus, or after any action.
- Sorting by "most events" had no index; the other two sort indexes ended in `id` ascending while the query orders
  by `id` descending.

## Decision

1. **Search** splits the query on whitespace (at most 8 words) and requires each word to occur in
   `title || ' ' || culprit` as a case-insensitive substring (`ILIKE '%word%'`, `%`, `_` and `\` escaped). Issues
   are grouped, so a project has thousands, not millions; the project/status index narrows the scan and no trigram
   index (`pg_trgm`, an extension the Dokploy database may not allow) is needed. The unused full-text index is
   dropped, which also saves work on every issue update during ingestion.
2. **Bulk changes:** `POST /projects/{projectId}/issues/bulk` `{ issueIds (1–100), status?, assigneeId?,
   inNextRelease?, ignoreUntil?, ignoreForEvents? }` with the same rules as `PATCH /issues/{id}` (`issue:manage`).
   Each issue is changed in its own transaction with the usual activity entries; issues not in the project, merged,
   or without release information for `inNextRelease` are returned in `skipped` with a reason instead of failing the
   whole request. One audit entry `issue.bulk_updated` lists the changed ids.
3. **Environment filter:** `GET /projects/{projectId}/issue-environments` lists the distinct environments of the
   project's issues (at most 100); the list page shows the filter when there are any.
4. **Bounded issue stats:** users, sessions, top releases, top environments and the session outcome cover the last
   14 days — the same window as the chart — and ClickHouse uses `uniq` (approximate, about 1 % above ~10 000)
   instead of `uniqExact`. The page labels these "· 14 days". The API process keeps each issue's stats for 30 s;
   merging into an issue drops its entry.
5. **Indexes** (PostgreSQL migration `0013_issue_list_indexes`): `(project_id, status, <key> DESC, id DESC)` for
   `last_seen`, `first_seen` and `times_seen`.

## Consequences

- Search finds partial words and file names; it no longer does word stemming (it never did with `simple`).
- An old issue that has been quiet for two weeks shows 0 users and no releases on its page, with event totals and
  first/last seen still all-time. Resolve in next release still reads all releases (`releasesOf`).
- The stats cache is per API process: with several replicas a reload can show numbers up to 30 s old.
- Bulk changes are sequential: 100 issues are 100 small transactions, plus a release lookup each for `inNextRelease`.
- Search over `ILIKE` scans the project's issues for rare words; fine for tens of thousands of issues per project,
  revisit with a trigram index if a project grows far beyond that.
