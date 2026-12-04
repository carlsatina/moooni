# ADR 0032 — Usage reports and billing hook

- Status: Accepted
- Date: 2026-12-04

## Context

Phase 8 lists "usage reports, optional billing hook". Usage is already metered per organization, project, UTC day and
event type (ADR 0026). Operators who charge for Moooni need a monthly figure per organization in their billing
system; organizations want to see and export what they used. Moooni should not become a billing system (prices,
invoices, payment) itself.

## Decision

- **Reports** come from `telemetry.usage_daily` (PostgreSQL in both storage profiles):
  - `GET /organizations/:orgId/usage/report?month=YYYY-MM` (+ `.csv`): totals by event type, project and day.
    Members limited to some projects (ADR 0030) get only those projects in the totals and the CSV.
  - `GET /admin/usage/report?month=` (+ `.csv`): every organization, super administrators only.
  - Months are UTC calendar months; the current month is "so far". CSV is RFC 4180; text cells that a spreadsheet
    would evaluate (`= + - @`) are prefixed with `'` (CSV injection).
- **Billing hook** (optional; `BILLING_WEBHOOK_URL` + `BILLING_WEBHOOK_SECRET` ≥ 16 characters, checked at start):
  - One hour after a UTC month ends (ingestion flushes counts every 5 s), the worker freezes one `usage.monthly` report
    per organization that existed during the month into `billing_reports` (unique per organization and month, so
    replicas and restarts never create two). Organizations with no events get a report with zero events.
  - Payload (version 1): delivery `id`, `period {month, from, to}`, `organization {id, name, slug,
    monthlyEventQuota}`, `usage {events, byEventType, projects[{projectId, name, events, byEventType}]}`.
    Moooni sends counts only; pricing is the receiver's business.
  - POST with `X-Moooni-Event`, `X-Moooni-Delivery` (= payload id, the same on every attempt, for deduplication) and
    `X-Moooni-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (same scheme as webhook channels).
    Any 2xx is success; redirects are not followed; 10 s timeout.
  - Retries: 1, 2, 4 … minutes up to 6 hours, 20 attempts (about four days), then `failed`. The Admin page lists
    deliveries and can send one again (same payload and id; audit-logged).
  - The URL is set by the operator, so it is not run through the SSRF guard (it may be an internal billing service).
    The Admin page shows only its origin (the path may carry a token).
  - Runs every minute on one worker replica (PostgreSQL advisory lock).

## Consequences

- Billing systems get exactly one record per organization and month, with idempotent redelivery.
- Not covered: prices, invoices, payment providers (Stripe etc.), per-project or mid-month (threshold) events,
  organization lifecycle events, backfilling months before the hook was enabled beyond the last closed month, and
  usage of storage volume (bytes) — only accepted events are metered.
