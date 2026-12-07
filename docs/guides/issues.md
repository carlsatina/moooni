# Working with issues

Errors with the same cause are grouped into one **issue** (by your code's stack frames, so line changes and new
deploys keep them together). Each issue shows how often it happens, in which releases and environments, its events
with stack traces, and its history.

## Status

| Action | What happens next |
|---|---|
| **Resolve** (Resolve now) | The issue reopens as a **regression** if the error happens again after you resolved it. |
| **Resolve in next release** | For a fix that is not deployed yet. The issue reopens only when the error happens in a release it was not seen in before; the release still running keeps it resolved. Needs `release` in the SDK (any name: commit, version, build). |
| **Ignore forever** | Hidden from the Unresolved list; never reopens by itself. |
| **Ignore for 1 hour / 24 hours / 7 days** | Reopens when the error happens after that time. |
| **Ignore until it happens 10 / 100 / 1,000 more times** | Reopens when it has happened that many more times. |
| **Reopen** | Back to unresolved. |

Reopened issues (regressions, and ignored issues that come back) show *Regressed*, appear in the Unresolved list and
trigger alert rules for regressions.

## Finding and triaging issues

- **Search** matches parts of words in the error type, message and location, in any case: `TypeErr`, `declined` or
  `checkout.ts`. With several words, each must appear.
- **Filter** by status, when last seen, assignee and environment.
- **Change many at once:** tick issues (or the box in the header for every issue shown), then **Resolve**, **Reopen**,
  **Ignore** (forever, or for 1 hour, 24 hours or 7 days), **Assign** or **Merge…**. Up to 100 issues per change.

## The issue page

- **Period** (24 h, 7 d, 14 d, 30 d; default 14 days): the chart, users, sessions and tags cover it. Event totals and
  first/last seen are all-time.
- **Tags:** the most common environments, releases, browsers, operating systems, devices, URLs (route, or the page's
  path), services, hosts and your own tags (`tags` in the SDK) across the period's events, with their share. Browser,
  OS and device come from the visitor's browser for errors sent by the browser SDK.
- **Filter by tag:** click a value in the tag panel (for example *Safari*, or a release) to see only those events;
  click more values to combine them (up to 5), and remove them from the bar above the event. Event navigation, the
  event list and the tag panel follow the filters; the chart and totals still count every event. Filters are part of
  the page address.
- **Events:** step through events with newest, newer, older and oldest, or open **All events** to scan them (time,
  message, release, environment, browser or request, user) and pick one. The page address includes the event, so a link
  opens that event.
- **Breadcrumbs** are listed newest first with the time before the error; requests show method, URL, status and
  duration, failed ones highlighted. **Copy** puts the stack trace on the clipboard as text.

## Merge

When one bug was grouped into several issues (for example thrown from two places), select them in the Issues list
(the checkboxes), choose **Merge…**, and pick which issue to keep (by default the one with the most events). The others
disappear from the list; their events, counts and history are shown on the issue you kept, and new occurrences are
counted there. Merging cannot be undone.

## Owners

Project → **Settings** → **Issue owners**: rules that assign new issues automatically. The first matching rule wins.

| Match on | Looks at | Example |
|---|---|---|
| File path | the stack trace's files (in-app first) | `src/payments/**` |
| URL | the request's path or route | `/checkout/*` |
| Error type | the exception type | `*TimeoutError` |
| Service | the service that sent the error | `billing-*` |

A pattern without `*` matches anywhere (`payments`). `*` matches within one folder, `**` across folders. Matching
ignores case. Rules apply to issues created after you save them; the issue's history shows which rule assigned it.
Rules for people who left the organization are skipped. Details: [ADR 0044](../adr/0044-issue-ownership-rules.md).

## Impact (browser errors)

For errors from the browser SDK, the issue shows **Sessions** (visits the error happened in, over the period) and the share of
visits that **left right after** it; each event shows the visit's **journey** up to the error. See
[website analytics → sessions](website-analytics.md#sessions).

## API

`PATCH /api/v1/issues/{id}` with `status` and `inNextRelease`, `ignoreUntil` or `ignoreForEvents`;
`POST /api/v1/projects/{id}/issues/bulk` with `issueIds` and the same fields;
`POST /api/v1/projects/{id}/issues/merge` with `into` and `issueIds`; `GET`/`PUT /api/v1/projects/{id}/issue-owners`;
`GET /api/v1/issues/{id}?period=`, `GET /api/v1/issues/{id}/tags?period=&tag=`, `GET /api/v1/issues/{id}/events?order=asc|desc&cursor=&tag=`
(every event has a `cursor` to page on from it in either direction; `tag=browser=Safari`, repeatable, filters). See the [REST API](api.md),
[ADR 0043](../adr/0043-issue-workflow.md), [ADR 0049](../adr/0049-issue-list-search-bulk-and-bounded-stats.md),
[ADR 0050](../adr/0050-issue-page-tags-periods-event-navigation.md) and [ADR 0051](../adr/0051-issue-tag-filters.md).
