# ADR 0039 — Named dashboards and an organization default

- Status: Accepted (supersedes decisions 3 and 5 of ADR 0038; the card model of ADR 0038 stays)
- Date: 2026-12-06

## Context

ADR 0038 gave each member one overview layout per organization and a built-in default. Teams want an administrator to
choose what everyone sees first, and members want more than one view (for example "On call" and "Marketing"). Moving
cards one step at a time with buttons is slow for long layouts.

## Decision

1. **Personal dashboards** (`dashboards` table: organization, user, name, cards JSONB, timestamps): up to 10 per
   member and organization, names 1–60 characters, unique per member (case-insensitive). `GET
   /organizations/:orgId/dashboards` lists them (with cards) together with the default; `POST` creates one (cards
   given, or a copy of the default); `PATCH /dashboards/:id` renames or replaces cards; `DELETE /dashboards/:id`.
   A dashboard belongs to its author only: someone else's id answers 404. Personal preference: not audit-logged.
   Rows of the ADR 0038 `dashboard_layouts` table move into `dashboards` named "My overview"; that table is dropped,
   and so are the ADR 0038 `/organizations/:orgId/dashboard` routes (they never shipped in a release).
2. **Organization default** (`organization_dashboards`, one row per organization): what members see on the
   "Default" tab and what new personal dashboards start from. `GET /organizations/:orgId/default-dashboard` (any
   member), `PUT` and `DELETE` (back to the built-in default) need `org:update` and are audit-logged
   (`dashboard.default_updated`, `dashboard.default_reset`). Project cards in it may name any project of the
   organization; a member who cannot see that project gets the "project not available" card state (ADR 0038 §5).
3. **Card validation is shared** by personal dashboards and the default (ADR 0038 §4 rules: ≤ 24 cards, unique ids,
   projects checked; for personal dashboards against the caller's scope, for the default against the organization).
4. **Web**: tabs "Default" + personal dashboards; the selected tab is kept in `?dashboard=`. On the Default tab an
   administrator edits the organization default; anyone else's "Customize" saves a personal copy. In edit mode cards
   can be dragged (HTML drag and drop) as well as moved with buttons (kept for keyboard users).

## Consequences

- Two more tables; the default is one row per organization, so concurrent edits by two administrators: last write wins.
- Dragging works with a mouse or pen; touch devices use the buttons (native HTML drag and drop does not fire on touch).
- No sharing of personal dashboards with other members; the organization default is the shared view.
