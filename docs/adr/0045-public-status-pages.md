# ADR 0045 — Public status pages

- Status: Accepted
- Date: 2026-12-06

## Context

Teams want to tell their users whether the service works without giving them an account: the uptime checks already
know, but everything in Moooni sits behind sign-in, and internal incidents carry alert names, hosts and errors that are
not for the public.

## Decision

1. **One status page per project** (`status_pages`): title, description, published flag and an ordered list of the
   project's uptime checks, each with an optional public name. Configured with `project:manage`
   (`GET`/`PUT`/`DELETE /projects/{id}/status-page`, audited); readable with `telemetry:read`.
2. **Address `/status/<slug>`**, with a slug unique across the installation (project slugs are unique only within an
   organization). 3–60 lower-case letters, digits and single hyphens; a few names (`api`, `admin`, `status`, …) are
   reserved. Changing the slug frees the old address at once. Custom domains are out of scope for now.
3. **Notices, not internal incidents.** What visitors read is written for them: a notice (`status_notices`) has a
   title, an impact (none, minor, major, critical), a status (investigating, identified, monitoring, resolved), the
   affected checks (none = the whole service) and a list of updates (`status_notice_updates`). Posting and updating
   needs `alert:manage`, like working an incident. Internal incidents are never shown.
4. **What the public endpoint returns** (`GET /api/v1/public/status/{slug}`, no session, `packages/shared/src/status-page.ts`
   for the rules):
   - each listed check's status: operational, maintenance, major outage (confirmed down), or no data (paused,
     disabled, never checked). An unconfirmed failure stays operational, as for alerts. An open notice can make a
     check look worse than its monitor, never better (minor → degraded, major → partial outage, critical → major
     outage);
   - the overall status: the worst check, except that some checks down is a partial outage and all of them a major
     outage; a notice for the whole service sets the level directly, one for some checks counts at most as partial;
   - 90 days of daily availability per check from the confirmed status changes (`UptimeStore.dailyUptime`, in
     PostgreSQL for both storage drivers), maintenance excluded, and the 90-day figure from the same numbers;
   - open notices, notices resolved in the last 14 days, and maintenance windows covering a listed check that are
     under way or start within 7 days (name and times);
   - "Powered by" with the product name when branding shows it.

   Nothing else leaves: no ids, check targets, errors, response times, people or internal names of renamed checks.
   An unpublished page answers exactly like a missing one (404).
5. **Load.** Answers are cached per page in the API process for 30 seconds; any change through that process clears
   the entry, other replicas catch up within 30 seconds. Browsers are told `no-cache`. 120 requests per minute per
   client address (burst 60), in Redis when the queue runs on Redis (ADR 0040).
6. **Web.** Uptime → Status page for the team; `/status/:slug` is a public route in the same app that skips the
   sign-in and setup checks and renders without the app shell.

## Consequences

- Visitors see what the checks see from the Moooni server: one location (Phase 5 limitation).
- Maintenance window names become public when a window covers a listed check.
- No subscriptions (e-mail, RSS, webhooks) for visitors, no custom domain or per-page styling yet; the page uses the
  installation's branding colors.
