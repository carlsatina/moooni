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

## Merge

When one bug was grouped into several issues (for example thrown from two places), select them in the Issues list
(the checkboxes), choose **Merge…**, and pick which issue to keep (by default the one with the most events). The others
disappear from the list; their events, counts and history are shown on the issue you kept, and new occurrences are
counted there. Merging cannot be undone.

## Impact (browser errors)

For errors from the browser SDK, the issue shows **Sessions affected** (visits the error happened in) and the share of
visits that **left right after** it; each event shows the visit's **journey** up to the error. See
[website analytics → sessions](website-analytics.md#sessions).

## API

`PATCH /api/v1/issues/{id}` with `status` and `inNextRelease`, `ignoreUntil` or `ignoreForEvents`;
`POST /api/v1/projects/{id}/issues/merge` with `into` and `issueIds`. See the [REST API](api.md) and
[ADR 0043](../adr/0043-issue-workflow.md).
