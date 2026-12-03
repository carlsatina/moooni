# Implementation Progress

Source of truth for **what is done** and **what remains**. Plan and acceptance criteria: [`PLAN.md`](./PLAN.md).

**Legend:** `[ ]` not started · `[~]` in progress · `[x]` done (implemented **and** tested) · `[!]` blocked
Rule: an item is only `[x]` when the Definition of Done in PLAN.md §9 is met. Partial work stays `[~]` with a note.

**Current phase:** Phase 1 — Foundation (planning complete, implementation not started)

---

## Phase 0 — Planning
- [x] Repository inspected (empty, greenfield) — 2026-12-03
- [x] Architecture & implementation plan (`docs/PLAN.md`) — 2026-12-03
- [x] Initial ADRs 0001–0006 (`docs/adr/`) — 2026-12-03
- [x] Progress checklist (this file) — 2026-12-03
- [ ] Telemetry protocol spec v1 (`docs/protocol/telemetry-v1.md`)
- [ ] Upgrade local Go toolchain to ≥ 1.23 (currently 1.18) — needed before Phase 4

## Phase 1 — Foundation
**Repo & tooling**
- [ ] pnpm workspace, Turborepo, TS strict base config, ESLint/Prettier
- [ ] dependency-cruiser boundary rules
- [ ] CI pipeline (lint, typecheck, test, build)
- [ ] `.env.example` + config loader with validation

**Shared contracts**
- [ ] `packages/telemetry-schema`: envelope v1 + per-type `data` schemas (TypeBox)
- [ ] `packages/shared`: errors, result types, RBAC permission matrix, tenant context

**Database**
- [ ] `packages/database`: Prisma schema (orgs, users, memberships, sessions, projects, applications, environments, API keys, audit log, settings)
- [ ] Migrations run automatically on startup/deploy
- [ ] Dev seed script (separate from production)

**Auth & access control**
- [ ] Bootstrap first SUPER_ADMIN
- [ ] Login/logout, Argon2id hashing, PG-backed sessions, CSRF
- [ ] RBAC enforcement + tests
- [ ] Audit logging of config mutations
- [ ] Optional TOTP MFA *(may slip to Phase 8 — note if so)*

**Management API (`apps/api`)**
- [ ] Fastify app, structured logging, request IDs, consistent error format
- [ ] Organizations / projects / applications / environments CRUD
- [ ] API key management (typed keys, hash-at-rest, rotate, revoke, expire, origins)
- [ ] OpenAPI generation + `packages/api-client` generation
- [ ] Cursor pagination helper
- [ ] Health / readiness endpoints

**Ingestion (`apps/ingestion`)**
- [ ] Key auth with cache, origin check for browser keys
- [ ] Payload limits, gzip decoding, schema validation, per-item rejection reasons
- [ ] Per-key token-bucket quotas, 429 + Retry-After
- [ ] `TelemetryQueue` interface + PostgreSQL implementation (SKIP LOCKED, priority lanes, bounded)
- [ ] `/api/v1/ingest/logs` and `/events` endpoints

**Worker & storage**
- [ ] `apps/worker` batch consumer with retries + dead-letter table
- [ ] `packages/telemetry-storage` interfaces + PG `LogStore` (partitioned)
- [ ] Partition management + retention job
- [ ] Internal self-metrics (accepted/rejected/dropped, queue depth, lag, write latency)

**Web (`apps/web`)**
- [ ] Vite + Vue 3 + Tailwind + shadcn-vue + Pinia + TanStack Query + Router shell
- [ ] Light/dark theme, layout, navigation
- [ ] Auth pages
- [ ] Org / project / application / API key management pages
- [ ] Platform administration page (live self-metrics)

**Deployment**
- [ ] Multi-stage Dockerfiles (non-root)
- [ ] `docker-compose.yml` lightweight profile with health checks & volumes

**Tests / acceptance (PLAN.md §7 Phase 1)**
- [ ] Testcontainers integration tests (API, ingestion, worker)
- [ ] Tenant isolation tests
- [ ] k6 ingestion benchmark: 1 000 ev/s, P95 < 100 ms, zero loss across worker restart — report in `tests/performance/reports/`
- [ ] Playwright smoke: login → create project → create key

## Phase 2 — Website analytics
- [ ] Browser SDK core (batching, beacon, retry/backoff+jitter, offline buffer, sampling, rate limit)
- [ ] Pageviews, SPA routing, sessions, referrer/UTM, device/browser/OS detection, custom events
- [ ] Size budget ≤ 10 KB gzip enforced in CI
- [ ] Cookie-free visitor hashing with daily salt rotation; IP discarded
- [ ] Local GeoIP lookup
- [ ] Bot filtering + internal traffic exclusion
- [ ] Analytics rollups
- [ ] Analytics dashboard (overview, pages, referrers, UTM, devices, countries, realtime, funnels, goals, journeys)
- [ ] Acceptance tests & benchmark

## Phase 3 — Error monitoring & centralized logging
- [ ] Browser error capture (errors, rejections, resource errors, failed HTTP, breadcrumbs)
- [ ] Node SDK (init, Express/Fastify middleware, AsyncLocalStorage, process metrics, pino integration)
- [ ] Fingerprinting + issue grouping + overrides
- [ ] Issue workflow (states, assignment, comments, regression detection)
- [ ] Source map upload (API + CLI), storage (local/S3), symbolication
- [ ] Errors UI (issue list, detail, stack trace, breakdowns, related logs/traces)
- [ ] Log search (filters, full-text, trace/request lookup, cursor pagination)
- [ ] Live tail (SSE), saved queries, export
- [ ] Sensitive-data scrubbing tests
- [ ] Acceptance tests & benchmark

## Phase 4 — Infrastructure monitoring
- [ ] Go agent: config, collectors (CPU, load, temp, mem, swap, disk, IO, net, uptime, sysinfo, processes)
- [ ] Docker collector (via socket or socket proxy), optional container logs
- [ ] Transport: batching, gzip, backoff, bounded disk buffer, heartbeat, graceful shutdown
- [ ] systemd unit, container image, linux/amd64 + linux/arm64 builds
- [ ] Server registration & inventory, time-aware container relationships
- [ ] Metric storage + 1m/1h/1d rollups
- [ ] Infrastructure & containers dashboards
- [ ] Benchmark report (RAM < 30 MB, CPU < 1 %)

## Phase 5 — Uptime, alerting, incidents
- [ ] Uptime scheduler + checks (HTTP(S), TCP, DNS, ICMP, JSON, keyword, SSL expiry, redirects)
- [ ] SSRF guard + test suite
- [ ] Maintenance windows, availability/SLA/percentile reports
- [ ] Alert engine (rules, windows, consecutive thresholds, cooldown, dedup, grouping, silences, escalation)
- [ ] Incidents (states, ack, assign, timeline)
- [ ] Notification adapters: SMTP, Telegram, Slack, Discord, Teams, webhook, in-app (+ retry, storm protection)
- [ ] Uptime / Alerts / Incidents UI
- [ ] Acceptance tests

## Phase 6 — Application performance
- [ ] Transactions from browser + node SDKs, route templates, cardinality cap
- [ ] Percentiles, throughput, error rate, slow endpoints
- [ ] Core Web Vitals
- [ ] DB / HTTP client / job instrumentation
- [ ] W3C trace context propagation, span storage, sampling
- [ ] Performance + trace waterfall UI
- [ ] Acceptance tests

## Phase 7 — Scalability & correlation
- [ ] ClickHouse implementations of all stores (shared contract tests pass on PG + CH)
- [ ] Redis queue implementation
- [ ] `docker-compose.production.yml` (separate ingestion/worker, Traefik)
- [ ] Materialized-view rollups, TTL retention
- [ ] Incident correlation timeline
- [ ] Optional OTLP/HTTP ingestion
- [ ] 10 000 ev/s benchmark report
- [ ] Security hardening pass

## Phase 8 — Commercial readiness
- [ ] Multi-tenant administration, usage metering, quotas
- [ ] Per-org/project retention
- [ ] Advanced access control, OIDC SSO
- [ ] White-label
- [ ] Usage reports, optional billing hook
- [ ] npm publishing for SDKs, signed agent releases + install script

## Deliverables (master prompt §28)
| # | Deliverable | Status | Location |
|---|---|---|---|
| 1 | Architecture documentation | [~] | `docs/PLAN.md` |
| 2 | ADRs | [~] | `docs/adr/` |
| 3 | DB schema & migrations | [ ] | `packages/database` |
| 4 | Telemetry protocol spec | [ ] | `docs/protocol/` |
| 5 | Backend API | [ ] | `apps/api`, `apps/ingestion` |
| 6 | Web dashboard | [ ] | `apps/web` |
| 7 | Browser SDK | [ ] | `packages/sdk-browser` |
| 8 | Node SDK | [ ] | `packages/sdk-node` |
| 9 | Go agent | [ ] | `agents/infrastructure-go` |
| 10 | Uptime service | [ ] | `apps/worker` |
| 11 | Alert engine | [ ] | `packages/alert-engine` |
| 12 | Notification adapters | [ ] | `packages/notification-adapters` |
| 13 | Incident management | [ ] | `apps/api`, `apps/web` |
| 14 | Docker deployment | [ ] | `infrastructure/`, compose files |
| 15 | Automated tests | [ ] | `tests/`, per-package |
| 16 | Benchmark suite | [ ] | `tests/performance` |
| 17 | Security docs | [ ] | `docs/security.md` |
| 18 | SDK integration docs | [ ] | `docs/guides/` |
| 19 | Agent install docs | [ ] | `docs/guides/` |
| 20 | Self-hosting & Dokploy guide | [ ] | `docs/guides/` |
| 21 | Backup & recovery docs | [ ] | `docs/guides/` |
| 22 | Progress checklist | [x] | this file |

## Known limitations / open issues
- None yet (no code).

## Change log
| Date | Change |
|---|---|
| 2026-12-03 | Planning: PLAN.md, PROGRESS.md, ADRs 0001–0006 created |
