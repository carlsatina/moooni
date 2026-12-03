# 0007 — pnpm workspaces without Turborepo
Status: Accepted (2026-12-03)

**Context.** PLAN.md proposed Turborepo for task caching.
**Decision.** Use plain `pnpm -r` scripts. Backend packages have no build step (ADR 0008), so there is little to cache; one fewer tool to learn and configure.
**Consequences.** Revisit if CI time grows (web build + typecheck are the only slow tasks).
