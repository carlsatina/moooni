# Public status pages

A status page tells your users whether your service works, without an account. It shows the uptime checks you choose,
the notices you post, and planned maintenance. Decision record: [ADR 0045](../adr/0045-public-status-pages.md).

## Set one up

1. Create uptime checks for what your users care about (Uptime → New monitor).
2. Open **Uptime → Status page** for the project. You need to be an administrator of the project.
3. Choose the **address**: the page will be at `https://<your Moooni>/status/<address>`. Addresses are unique across
   the installation; 3–60 lower-case letters, digits and hyphens.
4. Give it a title and, if you like, a description.
5. Tick the checks to show and give them **public names** ("API" instead of "api-prod-eu (db-7)"). Use the arrows to
   order them.
6. Tick **Published** and save. **Open** shows the page as a visitor sees it.

Untick Published to take the page offline: the address then answers "Status page not found", like an address that
was never used. Delete page removes the page and all its notices.

## What visitors see

- **Overall status**: all systems operational, maintenance, degraded performance, partial outage or major outage.
- **Each check**: its current status and a bar for each of the last 90 days (green: no downtime; amber: at least
  99 %; orange: at least 95 %; red: below; grey: no data), with the 90-day uptime. Hover a bar for the day's figures.
  Time inside a maintenance window does not count as downtime.
- **Current notices** with all their updates, newest first, and **past incidents** resolved in the last 14 days.
- **Maintenance** under way or starting within 7 days that covers a shown check.

They never see check addresses, error messages, response times, internal names of renamed checks, people, or your
internal incidents.

A check is shown as down only once its monitor confirms the outage (after the failure threshold). Paused or disabled
checks show "No data".

## Notices

Internal incidents stay internal. To tell visitors what is going on, post a **notice** (Uptime → Status page → Post
notice; developers and administrators can):

- **Impact**: announcement (no impact), minor (degraded performance), major (partial outage) or critical (full outage).
  The impact can make the affected checks look worse than their monitors, never better.
- **Status**: investigating, identified, monitoring or resolved.
- **Affected checks**: none ticked means the whole service.

Add updates as you learn more (**Update**). An update with status Resolved closes the notice and moves it to past
incidents. Delete a notice only when it was posted by mistake.

## Good to know

- Changes appear at once on the server that handled them and within 30 seconds everywhere else (each API replica
  caches a page for 30 seconds). Open pages refresh every minute.
- The public endpoint `GET /api/v1/public/status/{address}` returns the same data as JSON, for your own page or
  widgets. It allows 120 requests per minute per client address.
- Checks run from the Moooni server only, so a network problem between that server and yours shows as an outage.
- Not yet: a custom domain (`status.example.com`), visitor subscriptions (e-mail, RSS) and per-page styling. The
  page uses your installation's branding colors and "Powered by" setting.
