# ADR 0042 — Analytics → Sessions: individual visits

- Status: Accepted
- Date: 2026-12-06

## Context

Analytics showed only totals and top-N lists. To see how a visit went (where someone came in, what they clicked, where
they left, whether an error broke their checkout) a per-visit view is needed, as other privacy-friendly analytics tools
offer. Analytics is cookie-free (ADR 0009): the browser SDK keeps a random `session_id` in `sessionStorage` (one tab,
rotated after 30 minutes without activity) and the server derives a `visitor_hash` from a salt that changes daily. The
JavaScript error events of the browser SDK already carry the same `session_id`.

## Decision

1. **Tabs.** Analytics has two views, **Overview** (`/analytics`) and **Sessions** (`/analytics/sessions`), sharing the
   project, application, range and filters in the URL.
2. **A session is the SDK's `session_id`.** No visits are linked to each other or to a person: there is no cross-day or
   cross-tab identity, and the visitor hash is never returned. Sessions follow analytics retention (raw events).
3. **API.** `GET /projects/{id}/analytics/sessions` lists sessions newest first (keyset cursor on last seen + id),
   with the overview's filters and a text search; a filter or search *selects* sessions with a matching event, and each
   selected session is summarized whole (entry and exit page, referrer, pages, events, duration, country, browser, OS,
   device). `GET /projects/{id}/analytics/sessions/{sessionId}` returns the visit's page views and custom events in
   order (at most 1,000) and the browser errors with the same session id (from 5 minutes before the first to 30 minutes
   after the last event), each linked to its issue. Both read through `AnalyticsStore` / `IssueStore`
   (PostgreSQL and ClickHouse).
4. **Organization setting.** `Organization.analyticsSessions` (default on). Administrators with `org:update` can turn it
   off in Settings; then both endpoints answer 403 and the tab is hidden. Totals are unaffected. Changes are audited.

## Consequences

- Visit-level data is visible to every member with `telemetry:read`; organizations that do not want that turn it off.
- In claims storage mode (issues in PostgreSQL, events in ClickHouse only) the error list of a session is empty.
- Sessions are only as long as one tab: a visitor opening a second tab, or returning after 30 minutes, is a new session.
