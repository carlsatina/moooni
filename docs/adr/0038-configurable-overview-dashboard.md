# ADR 0038 — Configurable overview dashboard

- Status: Accepted
- Date: 2026-12-06

## Context

The overview page (`/`) showed a fixed set of log counts. People want different things there: open issues, monitors
that are down, visitors, Web Vitals, server health. Each of those already has a query endpoint behind its own page.

## Decision

1. **Cards from a fixed catalog.** The overview is a list of cards. A card has an `id` (client-chosen, unique within
   the layout), a `type` from a catalog defined by the API schema (an enum, so the generated client knows it), a
   `size` (`sm` = one column, `md` = two, `lg` = full width on a three-column grid), and optionally a `projectId`, a
   `period` (`24h`, `7d`, `30d`) and a `title`. Catalog v1: `org-summary`, `projects`, `log-severity` (organization
   cards) and `issues`, `error-trend`, `uptime`, `visitors`, `top-pages`, `web-vitals`, `slow-transactions`,
   `servers` (project cards). No arbitrary queries, no free-form grid placement: order in the list is position.
2. **Cards read through the existing endpoints.** A card is only a view; it calls the same per-project endpoints as
   the full pages, so access control (ADR 0030 project scoping) and tenant isolation are unchanged. No new query paths
   into telemetry storage.
3. **One layout per user per organization**, stored in PostgreSQL (`dashboard_layouts`, `cards` as JSONB, unique on
   organization + user, cascade-deleted with either). `GET /organizations/:orgId/dashboard` returns the stored layout
   or, when there is none, the built-in default (`custom: false`); `PUT` replaces it; `DELETE` goes back to the
   default. Any member may keep a layout (it is a personal preference, not configuration: not audit-logged).
4. **Validation on save**: at most 24 cards, unique ids, project cards only for projects the caller can currently
   see in that organization (the same 400 for a missing and an invisible project, so nothing leaks). A project card
   without `projectId` uses the first project the viewer can see, which is what the default layout uses, so the
   default works for every member without knowing their projects.
5. **Later loss of access** (project deleted, member's projects narrowed): the stored card stays; it shows "project not
   available" and can be edited or removed. Its queries 404 like any other request.

## Consequences

- Adding a card type = a new enum value + a Vue component; older clients ignore types they do not know.
- Each card polls on its own (30–60 s, paused while the tab is hidden); a large layout makes more requests than the old
  page. The 24-card cap bounds it.
- No organization-wide default chosen by an administrator, no shared or multiple named dashboards and no drag-and-drop
  (cards move with buttons, which also works by keyboard). Possible later without changing the storage shape.
