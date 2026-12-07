# ADR 0050 — Issue page: tags, periods, event navigation

- Status: Accepted
- Date: 2026-12-07
- Supersedes: the fixed 14-day window of ADR 0049 (decision 4); the window is now chosen on the page, 14 days by default

## Context

The issue page answered "how often" but not "where": it had no breakdown by browser, OS, URL or custom tag (the API
returned an environment breakdown the page never showed), and browser errors carried no browser information at all.
Events could only be stepped one at a time from the newest, with no way to jump to the oldest, scan many, or link to
one. Breadcrumbs and tags were raw JSON, the chart was fixed at 14 days, and one "show library frames" switch applied
to every exception in a chain.

## Decision

1. **Browser information on browser errors.** For `ERROR` events sent with a browser ingestion key, ingestion adds
   `data.client = { browser, os, device }` parsed from the request's `User-Agent` (the parser analytics already uses).
   The User-Agent itself is not stored. Server keys get nothing: their User-Agent is the SDK's HTTP client.
2. **Tag breakdown:** `GET /issues/{id}/tags?period=` returns, over the period, the top 5 values of `environment`,
   `release`, `browser`, `os`, `device`, `url` (the request's `route`, else the URL's path without query or fragment),
   `service`, `host`, and of the events' custom tags as `tag:<name>` (the 12 most frequent keys; values as text, as
   PostgreSQL's `jsonb_each_text` gives them, ClickHouse matching), each key with `total`, the events that have it.
   Values are cut to 200 characters. Both engines compute it in one query; the API keeps it for 30 s like the stats.
3. **Period:** `GET /issues/{id}?period=24h|7d|14d|30d` (default `14d`) sets the window of the series and of every
   statistic; the page has a period toggle kept in the URL (`?period=`). Over 30 days the chart sums hours into 6-hour
   bars.
4. **Event navigation by cursor in both directions:** `GET /issues/{id}/events` gains `order=asc|desc`, and every
   event (in lists and from `GET /issues/{id}/events/{eventId}`) carries `cursor`, its `[ts, eventId]` keyset. From one
   event, `order=desc&cursor=` gives the older ones and `order=asc&cursor=` the newer ones. The page shows the newest,
   the oldest or one event by id (`?event=` in the URL, so links open that event), and prefetches the neighbours, so the
   buttons know where the ends are and stepping is instant. **All events** lists events 25 at a time.
5. **Display:** breadcrumbs newest first with time relative to the error, HTTP crumbs as method / URL / status /
   duration (failed ones highlighted), other data as `key=value`, expandable; tags and attributes as a key/value table;
   library frames shown per exception; the stack trace can be copied as text.

## Consequences

- Browser and OS exist only for errors received after this change; older events show no browser and do not count in
  those tags' totals.
- The tag query reads every event of the issue in the period (bounded by the sort key on ClickHouse, by the issue index
  on PostgreSQL). For an issue with millions of events in 30 days it takes noticeably longer than the default; the 30 s
  cache absorbs repeat views.
- Tags are not filters yet: clicking a value does not narrow the events.
- Custom tag values that are objects are shown as JSON text.
