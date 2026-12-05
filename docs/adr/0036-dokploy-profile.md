# ADR 0036 — Dokploy profile with external PostgreSQL and Redis

- Status: Accepted
- Date: 2026-12-05

## Context

Dokploy servers usually already run PostgreSQL and Redis as Dokploy database services, with their own backups, and
Dokploy's Traefik owns ports 80/443. The lightweight profile brings its own PostgreSQL and publishes port 3000; the
production profile brings its own Traefik, ClickHouse and Redis. Neither fits.

## Decision

Add `docker-compose.dokploy.yml`: one Moooni container with all roles, `STORAGE_DRIVER=pg`, `QUEUE_DRIVER=redis`,
`DATABASE_URL` and `REDIS_URL` pointing at the existing services (required variables), joined to the external
`dokploy-network`, no published ports, `COOKIE_SECURE` and `TRUST_PROXY` on. The domain is configured in Dokploy's
Domains tab (service `moooni`, port 3000). Moooni gets its own database; Redis may be shared (keys prefixed
`moooni:q:`) but must use `noeviction`. Guide: `docs/guides/dokploy.md`.

## Consequences

- Backups of the database are Dokploy's (or the operator's) job, not this compose file's.
- `TRUST_PROXY` trusts forwarded headers from anything on `dokploy-network`, which other Dokploy applications share.
- Scaling out (separate ingestion/worker containers, ClickHouse) still needs the production profile.
- Dokploy itself (Domains tab, its Traefik) is not part of the automated or local tests.
