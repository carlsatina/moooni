# 0004 — TypeBox as single source of truth for contracts
Status: Accepted (2026-12-03)

**Context.** Telemetry and API contracts are needed as TS types, runtime validation (Fastify/AJV) and OpenAPI.
**Decision.** Define schemas with TypeBox in `packages/telemetry-schema` / route modules; derive TS types, Fastify validation and OpenAPI from them; generate the web API client from OpenAPI.
**Consequences.** SDKs import only *types* (zero runtime cost) — they do not ship validators.
