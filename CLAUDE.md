# Moooni — Unified Monitoring Platform

- Plan & acceptance criteria: `docs/PLAN.md`. Progress tracker: `docs/PROGRESS.md`. Decisions: `docs/adr/`.
- Work one phase at a time (PLAN.md §7). Don't start a phase while the previous phase's tests are broken.
- After finishing any task: tick it in `docs/PROGRESS.md` (date + note), add a change-log row, and list known limitations. Only mark `[x]` when implemented AND tested (PLAN.md §9). Partial work = `[~]` with a note.
- New architectural decision → new ADR (never edit an accepted one; supersede it).
- Storage/queue access only through `packages/telemetry-storage` and the `TelemetryQueue` interface. Tenant comes from credentials, never payload.
- No mocks/fake data in production paths; dev seed data stays in seed scripts.
