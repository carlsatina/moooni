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
