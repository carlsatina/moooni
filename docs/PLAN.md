# Moooni — Technical Architecture & Implementation Plan

> Unified, self-hosted monitoring: errors (Sentry-like), web analytics (Umami-like), infrastructure (Beszel-like),
> uptime (Uptime Kuma-like), logs (Loki-like) and dashboards (Grafana-like).
> **One SDK. One agent. One dashboard.**

Status tracking lives in [`PROGRESS.md`](./PROGRESS.md). Architectural decisions live in [`adr/`](./adr).
This document is the *what and why*; PROGRESS.md is the *what's done*.

---

## 0. Starting point (inspected 2026-12-03)

- Repository is empty (no commits). Greenfield.
- Local toolchain: Node 26.7, pnpm 11.9, Docker 23.0.5, **Go 1.18 (too old — agent needs Go ≥ 1.23; upgrade before Phase 4)**.
- No existing constraints beyond the master prompt. Repo root = the `unified-monitor/` root described in the prompt.

---

## 1. Architecture summary

A **modular monolith** written in TypeScript, with four executable entry points that share packages:

| Process | Responsibility | Scales with |
|---|---|---|
| `apps/api` | Management + query API, auth, SSE live updates, OpenAPI | dashboard users |
| `apps/ingestion` | Ingest endpoints only: auth key → validate → enqueue → 202 | telemetry volume |
| `apps/worker` | Queue consumers (batch writers), rollups, retention, uptime scheduler, alert evaluator, notifiers | telemetry volume / checks |
| `apps/web` | Vue 3 SPA, served as static files (nginx/Caddy or API static) | — |

In the **lightweight profile** `api` + `ingestion` + `worker` can run in a single process (`MOOONI_ROLES=api,ingestion,worker`) against PostgreSQL only. In the **production profile** they run as separate containers with Redis + ClickHouse.

```
SDKs / Agent ──HTTPS──► ingestion ──► queue (Redis Streams/BullMQ | PG queue table)
                                         │
                                         ▼
                                      worker ──► TelemetryStore (ClickHouse | PostgreSQL)
                                         │   └─► PostgreSQL (issues, servers, incidents…)
                                         ├─► alert engine ─► notification queue ─► adapters
                                         └─► uptime scheduler ─► results back into pipeline
web ──► api ──► PostgreSQL (config) + TelemetryStore (queries) ; SSE for live views
```

### Key design rules
1. **Ingestion path is short**: authenticate key (cached), check quota (token bucket), size-limit, schema-validate, stamp `received_at` + tenant, enqueue, respond `202`. No DB writes to telemetry tables in the request.
2. **Tenant is derived from the credential**, never from the payload.
3. **Storage is behind narrow interfaces** (`packages/telemetry-storage`): `LogStore`, `ErrorEventStore`, `AnalyticsStore`, `MetricStore`, `UptimeStore`, `SpanStore`. Two implementations: `postgres` and `clickhouse`. Business logic never imports a driver directly.
4. **Queue is behind an interface** (`TelemetryQueue`): PG implementation (`FOR UPDATE SKIP LOCKED`) for lightweight, Redis implementation for production. Jobs carry *batches*, not single events.
5. **At-least-once + idempotent writes**: every event has `event_id` (client-generated UUIDv7, server-generated if missing). ClickHouse uses `ReplacingMergeTree`/insert dedup tokens; PG uses `ON CONFLICT DO NOTHING` on `(project_id, event_id, ts)`.
6. **Bounded everything**: max payload (default 1 MiB compressed / 5 MiB decompressed), max events per batch (1000), max attribute keys (64), max string length, bounded queue length → 429 + `Retry-After`; priority lanes (errors/uptime/heartbeat > logs/analytics/metrics).

---

## 2. Repository layout

```
apps/        web, api, ingestion, worker
packages/    telemetry-schema, shared, database (Prisma), telemetry-storage, queue,
             alert-engine, notification-adapters, api-client, sdk-browser, sdk-node, ui
agents/      infrastructure-go   (own go.mod, built independently)
infrastructure/ docker, clickhouse, postgres, redis, traefik
tests/       integration, e2e, performance (k6), security
docs/        PLAN.md, PROGRESS.md, adr/, protocol/, guides/
```

Package dependency direction (no cycles, enforced by `dependency-cruiser` in CI):

```
telemetry-schema ◄── shared ◄── database / telemetry-storage / queue ◄── alert-engine, notification-adapters ◄── apps/*
telemetry-schema ◄── sdk-browser, sdk-node   (SDKs depend on NOTHING else; zero runtime deps)
api (OpenAPI) ──generates──► api-client ◄── apps/web
```

### Tooling choices
- pnpm workspaces + Turborepo (task caching) — light, no Nx.
- TypeScript strict, `tsup` for packages, Vite for web, Vitest, Playwright, Testcontainers, k6.
- Validation: **TypeBox** schemas in `telemetry-schema` → used by Fastify natively (fast AJV compile) and emitted as JSON Schema/OpenAPI. Single source of truth for contracts.
- Lint/format: ESLint (flat config) + Prettier; `golangci-lint` for the agent.
- Logging: pino (Fastify native).

---

## 3. Data model

### 3.1 PostgreSQL (Prisma) — configuration & state
`Organization`, `User`, `Membership(role)`, `Session`, `MfaSecret`, `Project`, `ProjectMember`, `Application` (website/frontend/backend/service), `Environment`, `ApiKey(type: BROWSER_INGEST | SERVER_INGEST | AGENT | ADMIN_API | READ_ONLY, hashed secret, prefix, scopes, allowed_origins, quota, expires_at, revoked_at)`, `Server`, `Container` (time-aware: `first_seen`, `last_seen`), `ServiceInstance(app↔server↔container, valid_from/valid_to)`, `Deployment/Release`, `Issue(fingerprint, status, first_seen, last_seen, count, assignee, regressed_at)`, `IssueComment`, `SourceMapArtifact`, `UptimeMonitor`, `MaintenanceWindow`, `AlertRule`, `AlertState`, `Incident`, `IncidentEvent`, `NotificationChannel(config encrypted AES-256-GCM)`, `NotificationDelivery`, `SavedQuery`, `RetentionPolicy`, `AuditLog`, `SystemSetting`.

All tenant-scoped tables carry `organization_id`; every repository function takes a `TenantContext` and filters on it (plus tenant isolation tests).

### 3.2 Telemetry tables (one per category, typed columns)
| Table | Key columns | ClickHouse engine / ORDER BY | PG profile |
|---|---|---|---|
| `logs` | ts, project_id, app_id, service, env, severity, host_id, container_id, trace_id, request_id, message, attrs Map | MergeTree, `(project_id, service, severity, ts)`, tokenbf index on message, bloom on trace_id | daily partitions, BRIN(ts), btree(project_id, ts), GIN tsvector(message) |
| `error_events` | ts, project_id, issue_id, fingerprint, release, env, browser, os, session_id, trace_id, exception JSON | MergeTree `(project_id, issue_id, ts)` | partitioned |
| `analytics_events` (pageview + custom) | ts, project_id, website_id, visitor_hash, session_id, url_path, referrer_domain, utm_*, country, device, browser, os, event_name, props | MergeTree `(project_id, website_id, ts)` | partitioned |
| `sessions` | session_id, visitor_hash, started, ended, pageviews, entry, exit, bounce | ReplacingMergeTree | upsert table |
| `metrics_host` / `metrics_container` | ts, server_id, container_id, cpu, mem, disk, net… (typed) | MergeTree `(server_id, ts)` + 1m/1h/1d rollups via MVs (AggregatingMergeTree) | partitioned + rollup tables filled by worker job |
| `transactions` / `spans` | trace_id, span_id, parent_id, name(route template), duration, status | MergeTree `(project_id, name, ts)` | partitioned |
| `uptime_results` | monitor_id, ts, ok, status_code, latency_ms, error, region | MergeTree `(monitor_id, ts)` | partitioned |

Retention: ClickHouse `TTL` per table (per-project overrides via a `retention_days` column + TTL expression); PG profile drops whole partitions (cheap, non-disruptive).

---

## 4. Telemetry protocol (v1)

- Transport: `POST /api/v1/ingest/{events|logs|errors|metrics|traces|heartbeat}`, body `{ "sdk": {...}, "events": [Envelope...] }`, `Content-Encoding: gzip` (zstd later), auth via `Authorization: Bearer <key>` or `?key=` for `sendBeacon` (browser keys only).
- Envelope = the common fields from the master prompt (`schema_version`, `event_id`, `event_type`, `timestamp`, …, `attributes`, `data`); `data` is validated against a per-`event_type` schema.
- Responses: `202 {accepted, rejected:[{index, reason}]}`, `400`, `401`, `413`, `429 + Retry-After`.
- Versioning: server accepts schema_version N and N-1; unknown fields ignored; documented in `docs/protocol/telemetry-v1.md`.

---

## 5. Cross-cutting algorithms (decided up front)

- **Error fingerprint**: SHA-256 of `exception.type` + normalized message (numbers/UUIDs/hex/URLs stripped) + top N in-app frames (`module/function` without line/col, after source-map resolution). Overridable per event (`fingerprint: [...]`) and per project rule. Issue upsert in PG (`INSERT … ON CONFLICT (project_id, fingerprint) DO UPDATE count, last_seen`) done in batched worker transactions; RESOLVED issue seen again in a newer release ⇒ regression.
- **Cookie-free visitor id**: `visitor_hash = SHA-256(daily_salt ‖ website_id ‖ ip ‖ user_agent)`; salt rotates daily and the old salt is deleted ⇒ no cross-day/cross-site tracking. IP is discarded after geo lookup (local MaxMind/DB-IP Lite `.mmdb`). UI labels uniques as *estimated*.
- **Route normalization** (APM): SDK reports framework route templates where available; server fallback replaces numeric/UUID path segments with `:id`; per-project cap on distinct transaction names (overflow → `<other>`).
- **Alert evaluation**: rules evaluated by worker on an interval against rollup tables (never raw scans); state machine `OK → PENDING(n consecutive) → FIRING → RESOLVED` with cooldown, dedup key, grouping into incidents by project/service/host within a time window; maintenance windows and silences suppress notifications, not evaluation.
- **Uptime SSRF protection**: resolve DNS once, reject private/loopback/link-local/metadata ranges (unless the monitor is assigned to an authorized private worker/agent), connect to the *resolved IP* (prevents rebinding), cap redirects, response size, and timeouts; per-org concurrency limits.
- **Correlation (Phase 7)**: rule-based — given an incident window, query each store for the same project/service/host/trace/deployment ± N minutes and render a timeline labeled "correlated, not causal".

---

## 6. Security model (summary; full doc `docs/security.md`)
- Argon2id passwords (`@node-rs/argon2`), server-side sessions in PG (HttpOnly, Secure, SameSite=Lax cookies) + CSRF token for mutating requests, optional TOTP MFA, optional OIDC (`openid-client`).
- API keys: random 32 bytes, stored as SHA-256 hash, shown once, typed + scoped; browser keys are write-only to ingestion and origin-checked.
- RBAC: SUPER_ADMIN / ORGANIZATION_OWNER / ADMIN / DEVELOPER / OPERATOR / VIEWER with a single permission matrix in `packages/shared`.
- Telemetry rendered as text only in UI (no `v-html`), parameterized SQL everywhere (ClickHouse query params), per-key rate limits, payload caps, audit log for all config mutations, secrets encrypted at rest with `MOOONI_ENCRYPTION_KEY`.

---

## 7. Phases, scope and acceptance criteria

Each phase ends deployable (`docker compose up` works), with green CI (lint, typecheck, tests) and PROGRESS.md updated.

### Phase 1 — Foundation
Scope: monorepo + CI; Docker lightweight compose; Prisma schema & migrations (orgs, users, memberships, projects, applications, environments, API keys, audit log); auth (signup/bootstrap admin, login, logout, sessions, Argon2id, CSRF); RBAC; CRUD APIs + OpenAPI; generated api-client; `telemetry-schema` v1; ingestion service (auth, quotas, validation, 202, 429); PG queue + worker batch writer; PG telemetry store for logs (as the first sink); web shell (layout, theme, auth pages, org/project/app/key management, platform admin page with real ingestion counters).
**Acceptance**
- `docker compose up` from clean checkout → working login within 2 min; migrations run automatically.
- Ingest 1 000 log events/s sustained for 10 min on a documented 4 vCPU/8 GB box, P95 ack < 100 ms, zero loss with worker restart mid-run (k6 script committed).
- Tenant isolation tests: a key/user from org A cannot read or write org B (API + ingestion).
- Payload > limit → 413; revoked/expired key → 401; quota exceeded → 429 with Retry-After.
- No hardcoded dashboard data; admin page values come from live counters.

### Phase 2 — Website analytics
Scope: `sdk-browser` core (batching, beacon, retry/backoff, offline buffer, sampling) + pageviews/SPA routing/sessions/custom events; visitor hashing + geo; bot filtering; analytics rollups; analytics dashboard (overview, pages, referrers, UTM, devices, countries, realtime, funnels, goals).
**Acceptance**: SDK core ≤ 10 KB gzip (size-limit in CI); SDK never throws into host app (fault-injection tests); analytics numbers match a deterministic fixture dataset; dashboard P95 < 300 ms on 10 M pageviews (PG profile, documented).

### Phase 3 — Errors & logging
Scope: browser error capture; `sdk-node` (Express/Fastify middleware, AsyncLocalStorage context, pino transport); fingerprinting & issues; issue workflow (states, assign, comment, regression); source map upload (CLI + API) and symbolication; log search (filters, cursor pagination, trace/request lookup), live tail via SSE, saved queries, export.
**Acceptance**: same exception 10 000× → 1 issue; source-mapped frames resolve correctly in fixture tests; log search over 50 M rows returns first page < 500 ms on PG profile; no request bodies/cookies/auth headers captured (tests).

### Phase 4 — Infrastructure
Scope: Go agent (gopsutil, Docker Engine API via socket/proxy, bounded disk buffer, gzip, backoff, heartbeats, systemd unit, container image, amd64/arm64 builds); server registration; host & container metrics + rollups; heartbeat-missing detection; infrastructure & container dashboards.
**Acceptance**: agent RSS < 30 MB and < 1 % of a core averaged over 1 h with Docker module on (benchmark report committed); survives 1 h server outage without exceeding buffer cap and backfills on reconnect; runs as non-root (docker group or socket proxy documented).

### Phase 5 — Uptime, alerting, incidents
Scope: uptime scheduler (HTTP/HTTPS/TCP/DNS/ICMP*/JSON/keyword/SSL expiry), SSRF guard, maintenance windows; availability/SLA reports; alert engine for all categories; incidents (OPEN/ACK/INVESTIGATING/RESOLVED); notification adapters (SMTP, Telegram, Slack, Discord, Teams, webhook, in-app) with retry & storm protection.
**Acceptance**: down-site detected and notification dispatch initiated < 30 s after threshold met; no alert on single transient failure when threshold = 3; SSRF test suite (private IPs, rebinding, redirects to localhost) all blocked; 500 simultaneous failing monitors produce grouped incidents, not 500 messages.

### Phase 6 — APM & tracing
Scope: transactions from both SDKs, latency percentiles, throughput/error rate, slow endpoints, Web Vitals, DB/HTTP-client instrumentation, W3C traceparent propagation, span storage, waterfall view, sampling.
**Acceptance**: browser→node→node trace shows as one waterfall; percentiles match fixture computations; transaction-name cardinality cap enforced.

### Phase 7 — Scale & correlation
Scope: ClickHouse store implementation (all stores pass the same contract test suite as PG), Redis queue, production compose, rollups via MVs, horizontal scaling of ingestion/worker, incident correlation timeline, optional OTLP/HTTP ingestion, hardening, load tests.
**Acceptance**: 10 000 events/s sustained 30 min on documented hardware with P95 ack < 100 ms and zero loss; storage contract tests green on both engines; correlation timeline for seeded incident shows all related signals.

### Phase 8 — Commercial readiness
Scope: multi-tenant admin, usage metering & quotas, per-org retention, advanced ACL, white-label, usage reports, optional billing hook, npm publishing, signed agent releases + install script, full production docs.

---

## 8. Main risks & mitigations
| Risk | Mitigation |
|---|---|
| BullMQ per-job overhead at 10k ev/s | Jobs = batches (≈ 500 events); consider Redis Streams directly if profiling shows overhead (ADR when decided) |
| PG profile collapses under analytics volume | Partitioning + rollup tables; document the PG profile ceiling; ClickHouse in Phase 7 |
| Cardinality explosions (attrs, routes, metric labels) | Hard caps per project, no auto-indexing of attributes, route templates |
| Two storage engines drift | One shared contract test suite run against both |
| SSRF via uptime monitors | Resolved-IP pinning, deny-lists, private checks only via agents |
| Docker socket = root equivalent | Recommend `tecnativa/docker-socket-proxy` read-only; document risks |
| Scope (8 phases, 22 deliverables) | Strict phase gates; PROGRESS.md is the source of truth; nothing marked done without tests |
| Local Go 1.18 | Upgrade Go before Phase 4; CI pins Go version |

---

## 9. Definition of Done (every task)
1. Implemented with no mocks/placeholder logic in production paths.
2. Tests written and passing (unit + integration where it touches I/O).
3. Lint + typecheck green.
4. Docs updated (API/OpenAPI, guides, ADR if a decision was made).
5. `docs/PROGRESS.md` updated: checkbox ticked, date + short note, known limitations listed.
