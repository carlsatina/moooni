# ADR 0027 — Per-organization and per-project retention

- Status: Accepted
- Date: 2026-12-04

## Context

Phase 8 needs retention per organization and per project (customers with stricter data-minimisation rules, cheaper
plans). Platform retention drops whole daily partitions (PostgreSQL) or relies on table TTLs (ClickHouse); both act on
all tenants at once. PLAN.md suggested a `retention_days` column read by a ClickHouse TTL expression.

## Decision

- **Overrides only shorten.** The `RETENTION_*` settings stay the platform limit (and keep driving partition drops and
  TTLs). Organizations and projects store overrides in days per raw-data category — `logs`, `errors`, `traces`,
  `metrics`, `analytics`, `uptime` — as JSON (`organizations.retention_days`, `projects.retention_days`).
  Effective retention = `min(platform, project ?? organization ?? platform)`. The API refuses values above the platform
  limit; a later lower platform limit caps stored values.
- **Enforcement:** the hourly maintenance job (one worker replica at a time) computes the effective retention of every
  project and, where it is shorter than the platform's, deletes that project's rows older than the cutoff:
  PostgreSQL in batches of 5 000 rows (`tableoid, ctid`), ClickHouse with lightweight `DELETE`. Errors also delete
  the dedup ids and issues whose last occurrence is older than the cutoff (as platform retention does).
- **Rollups are not affected:** log volume, hourly metric / transaction rollups and daily analytics / uptime rollups
  hold aggregates only and follow the platform settings.
- **Who may change it:** organization overrides need `org:update`, project overrides `project:manage`; reading needs
  `org:read` / `project:read`. Changes are audit-logged; the UI asks for confirmation when data will be deleted.
- **Rejected:** a per-row retention column + TTL expression (PLAN.md) — it would fix retention at write time, so a
  change would not apply to stored data, and every writer would need the tenant's settings.

## Consequences

- Data is deleted up to an hour after its effective retention (plus ClickHouse merge time for lightweight deletes to
  free disk).
- The job reads all projects every hour; fine for thousands of projects, revisit (only projects with overrides) beyond.
- Longer-than-platform retention (premium plans) would need per-tenant storage tiers; not supported.
