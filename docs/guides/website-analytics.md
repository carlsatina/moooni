# Website analytics

1. **Create an application** of type *Website* in your project (Projects → your project → Applications).
   Optionally list office/VPN IPs or CIDR ranges in `excludedIps` (API: `PATCH /api/v1/applications/{id}`) to ignore internal traffic.
2. **Create a Browser ingestion key** bound to that application, and restrict it to your site's origins.
3. **Install the SDK**: step by step, per framework, in [add Moooni to your web app](web-app-integration.md).
4. Open **Analytics** in the dashboard.

## What you get
- Visitors (estimated, cookie-free), page views, sessions, bounce rate, session duration, pages per session — each compared with the previous period.
- Top pages, entry and exit pages, referrers, UTM source/medium/campaign, countries, languages, browsers, operating systems, devices, screen sizes, custom events.
- Click any row to filter the whole dashboard by it; filters are kept in the URL so views can be shared.
- Realtime: visitors active in the last 5 minutes.
- **Goals**: a page (`/thank-you`, or `/docs/*` as a prefix) or a custom event; shows the share of sessions that converted.
- **Funnels**: up to 8 ordered steps (`path:/pricing`, `event:signup`) completed within a time window.
- **Journeys** (API: `GET /api/v1/projects/{id}/analytics/journeys`): the most common page-to-page transitions.

## Sessions
**Analytics → Sessions** lists single visits, newest first, in the selected range and filters: entry and exit page,
referrer, pages viewed, custom events, duration, country, browser, OS and device. Search finds visits by page, event,
referrer, country, browser or OS. Click a visit for its timeline: each page with the time spent on it, custom events
with their properties, and JavaScript errors reported in that visit, linked to their issues.

On an issue, each browser error event shows its **Journey**: the pages and custom events of that visit leading up
to the error (time relative to it), the error in place, what the visitor did next (or that the visit ended there),
and a link to the full session. It needs the browser SDK's analytics on the same site; errors from other apps have no
journey.

The issue itself shows **Sessions affected** (distinct visits the error happened in) instead of users, which are
usually 0 on a public site, and **% left right after**: of the most recent 1,000 such visits that have analytics, the
share with no page view or custom event after the error. A high share means the error drives visitors away.

A session is one browser tab until 30 minutes without activity. Visits are anonymous and never linked to each other
(no cookies, no user ids, nothing kept across days). Organization administrators can turn this view off under
**Settings → Organization → Show individual sessions in Analytics**; Analytics then shows totals only
([ADR 0042](../adr/0042-analytics-sessions-view.md)).

## Country lookup
Download a free country database (MaxMind GeoLite2-Country or DB-IP Lite, `.mmdb`), mount it into the container and set
`GEOIP_DB_PATH`. Lookups are local; nothing is sent to third parties. Without it, countries are simply unknown.

## Privacy model
- No cookies, localStorage identifiers or fingerprinting beyond the daily hash below.
- `visitor_hash = SHA-256(daily secret salt | project | application | IP | user agent)`. The salt changes every UTC day and
  old salts are deleted, so visitors cannot be followed across days or sites.
- IP addresses are used in memory for the hash, GeoIP and internal-traffic checks, and never stored.
- Bots (known crawlers, headless browsers, uptime checkers) are filtered with [`isbot`](https://github.com/omrilotan/isbot).
- Visitor counts are estimates; over multi-day ranges they are the sum of daily unique visitors ([ADR 0009](../adr/0009-analytics-rollups-hybrid.md)).

## Retention
`RETENTION_ANALYTICS_DAYS` (raw events, default 90) and `RETENTION_ANALYTICS_ROLLUP_DAYS` (daily aggregates, default 365).
