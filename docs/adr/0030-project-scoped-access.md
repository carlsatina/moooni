# ADR 0030 — Project-scoped access for members

- Status: Accepted
- Date: 2026-12-04

## Context

"Advanced access control" in Phase 8: larger organizations want contractors or teams to see only their own projects.
PLAN.md's data model names `ProjectMember`.

## Decision

- **Roles stay organization-wide; visibility can be limited.** A membership has `all_projects` (default true). When
  false, the member sees only the projects listed in `project_members`, with their organization role applying inside
  them. Owners and admins always see every project (the API refuses to limit them, and promotion lifts a limit).
  Per-project roles were not added: one role per person keeps the permission model explainable.
- **Enforcement in one place:** `orgScope()` (auth plugin) returns the role and the allowed project set;
  `projectAccess()` (used by every `/projects/:projectId/...` route and by routes that load a project-bound object)
  answers **404** for projects outside the set, the same as for projects that do not exist. Organization-level lists
  filter by the set: projects, API keys (project keys only; organization-wide keys are hidden), incidents and incident
  details, silences (a limited member may only create project silences), the organization overview, usage breakdown,
  and cross-project traces (segments of other projects are left out).
- **Notifications:** in-app incident notifications go only to members who can see the incident's project.
- API keys and super administrators are not limited. Changes are audited (`member.projects_changed`).
- Projects created later are not visible to limited members until added; deleting a project removes it from every
  member's list (cascade).

## Consequences

- External notification channels are organization-wide and can still be managed by limited developers
  (`alert:manage`); they do not expose telemetry.
- The organization-wide monthly usage total stays visible to every member (the per-project breakdown is filtered).
- No teams/groups yet: projects are assigned per member.
