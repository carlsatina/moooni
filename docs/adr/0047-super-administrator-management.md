# ADR 0047 — Managing super administrators in the app

- Status: Accepted
- Date: 2026-12-06

## Context

The first account created at setup is the only super administrator. A second one meant editing `users.is_super_admin`
in the database, and the production checklist asks for a second one (or the break-glass procedure). Branding sat at
the bottom of the System health page, and platform-level audit entries (`organization_id` null: branding, two-factor
resets, organizations created) had no view.

## Decision

1. `GET /api/v1/admin/users` lists accounts (super administrators first; search by name or e-mail; sign-in methods,
   two-factor, organization count, last sign-in; never secrets). `PATCH /api/v1/admin/users/{id}` with
   `{ isSuperAdmin }` grants or removes the role. Super administrators only.
2. **At least one active super administrator, always.** Removing the role fails with `409` when no other
   super administrator that is not disabled would remain. Changes take a transaction-scoped PostgreSQL advisory lock
   so two administrators removing each other at the same moment cannot both succeed. A disabled account cannot be
   given the role.
3. The role is read from the user row on every request (sessions hold no copy), so a grant or removal applies to
   existing sessions on their next request; no sessions are revoked.
4. Audited as `platform.super_admin_granted` / `platform.super_admin_revoked` (organization null).
   `GET /api/v1/admin/audit-logs` lists platform entries, newest first, paged by id.
5. Web: the Platform section of the sidebar has **System health**, **Accounts** (accounts, role changes, two-factor
   reset with the existing `DELETE /admin/users/{id}/mfa`, platform activity) and **Branding** (moved from System
   health).

## Consequences

- Super administrators cannot disable or delete accounts from the app yet; removing someone from all organizations is
  still done per organization. The database break-glass procedure stays for when nobody can sign in.
- A super administrator can remove their own role when another exists; the app then reloads their profile and the
  platform pages disappear.
- Nothing forces two-factor for super administrators; the list marks those without it.
