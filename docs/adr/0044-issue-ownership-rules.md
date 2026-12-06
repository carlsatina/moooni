# ADR 0044 — Issue ownership rules

- Status: Accepted
- Date: 2026-12-06

## Context

New issues arrive unassigned, and someone has to triage them by hand to the person who knows that part of the code.
Teams usually know ownership by area: a folder, a URL section, a service, or a kind of error.

## Decision

1. **Rules per project**, in order, in PostgreSQL (`issue_owner_rules`: position, `matchOn`, pattern, assignee).
   Edited as a whole list (`PUT /projects/{id}/issue-owners`, `project:manage`, at most 50, assignees must be members
   of the organization, audited); read with `telemetry:read`.
2. **What a rule matches** (`packages/shared/src/owners.ts`, used by the worker and testable on its own):
   - `path`: stack frame file names (URL paths for browser frames) and module names, in-app frames first;
   - `url`: the request's path and route;
   - `type`: exception types (all exceptions in the chain);
   - `service`: the event's service.

   Case-insensitive. Without `*` a pattern matches anywhere in the value. With wildcards `*` matches within one path
   segment and `**` across segments; `path` patterns match the end of the path from a folder boundary
   (`src/payments/**` matches `/srv/app/src/payments/charge.ts`), the others match the whole value.
3. **When.** The worker applies the first matching rule to each **new** issue, right after the issue transaction,
   using that batch's first event of the issue. It sets the assignee through `IssueStore.update` (activity `assigned`
   without a user, with the reason `Ownership rule: path src/payments/**`). Existing issues are not reassigned when
   rules change, and a manual assignment always wins later. Rules are cached per project for 30 seconds; rules whose
   assignee is no longer a member of the organization are skipped. A failure to assign is logged and does not fail
   the batch (the events are already stored).

## Consequences

- Assignment shows up within the same processing run, before alert notifications are read.
- Rules see only the first event of the issue; an issue whose later events would match another rule keeps its owner.
- No teams yet: a rule assigns one person.
