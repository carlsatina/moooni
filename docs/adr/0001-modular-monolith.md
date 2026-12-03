# 0001 — Modular monolith with role-based entry points
Status: Accepted (2026-12-03)

**Context.** Requirements demand independent scaling of ingestion and workers, but also a simple single-box install.
**Decision.** One TypeScript codebase; `apps/api`, `apps/ingestion`, `apps/worker` are thin entry points over shared packages. A combined mode (`MOOONI_ROLES=api,ingestion,worker`) runs all roles in one process for the lightweight profile.
**Consequences.** No network hops between modules; scale-out is just running more containers of a role. Package boundaries must be enforced by tooling (dependency-cruiser) to keep the monolith modular.
