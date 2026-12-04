# Implementation Progress

Source of truth for **what is done** and **what remains**. Plan and acceptance criteria: [`PLAN.md`](./PLAN.md).

**Legend:** `[ ]` not started · `[~]` in progress · `[x]` done (implemented **and** tested) · `[!]` blocked
Rule: an item is only `[x]` when the Definition of Done in PLAN.md §9 is met. Partial work stays `[~]` with a note.

**Current phase:** Phase 7 in progress (Redis queue done). Phase 6 complete (transactions, percentiles, Web Vitals, tracing in both SDKs, performance UI and trace waterfall). Phase 5 complete (uptime, alerting, incidents, notifications, UI). Phase 4 complete (agent benchmark PASS, container logs; real-systemd verification open). Phases 1 and 2 complete; Phase 3 complete except the 50 M-row log benchmark (needs ~30 GB disk).
**Next up:** Phase 7 — 10k ev/s benchmark on more CPU (see item) (production stack), shared rate limits in Redis, OTLP, hardening. Test env: `TEST_STORAGE_DRIVER=clickhouse TEST_CLICKHOUSE_URL=http://moooni:moooni@127.0.0.1:8124/moooni_test`, `TEST_QUEUE_DRIVER=redis TEST_REDIS_URL=redis://127.0.0.1:6390` (docker containers `moooni-test-ch`, `moooni-test-redis`). Still open: Phase 3 50 M-row log run on a larger disk; S3 artifact store; verify the systemd unit on a real systemd host.

---

## Phase 0 — Planning
- [x] Repository inspected (empty, greenfield) — 2026-12-03
- [x] Architecture & implementation plan (`docs/PLAN.md`) — 2026-12-03
- [x] Initial ADRs 0001–0006 (`docs/adr/`) — 2026-12-03
- [x] Progress checklist (this file) — 2026-12-03
- [x] Telemetry protocol spec v1 (`docs/protocol/telemetry-v1.md`) — 2026-12-03; analytics section added 2026-12-04
- [x] Go toolchain for Phase 4 — 2026-12-04: not installed locally; Go 1.23 runs in Docker (`agents/infrastructure-go/go.sh`, module cache in the `moooni-go-cache` volume)

## Phase 1 — Foundation
**Repo & tooling**
- [x] pnpm workspace, Turborepo, TS strict base config, ESLint/Prettier — 2026-12-03: pnpm workspaces + `pnpm -r` (Turborepo dropped as unnecessary, see ADR 0007); Node runs TS natively (ADR 0008)
- [x] dependency-cruiser boundary rules — 2026-12-03: `.dependency-cruiser.cjs`, run by `pnpm lint`
- [x] CI pipeline (lint, typecheck, test, build) — 2026-12-03: `.github/workflows/ci.yml` (PG service container, unit+integration, web+SDK build, Playwright, Docker build); not yet run on GitHub (no remote configured)
- [x] `.env.example` + config loader with validation — 2026-12-03: `packages/shared/src/config.ts`

**Shared contracts**
- [x] `packages/telemetry-schema`: envelope v1 + per-type `data` schemas (TypeBox) — 2026-12-03: envelope + LOG data schema; other types get data schemas with their phase
- [x] `packages/shared`: errors, result types, RBAC permission matrix, tenant context — 2026-12-03: errors, crypto (tokens, SecretBox AES-GCM), uuidv7, cursors, RBAC, token buckets, SQL migrator

**Database**
- [x] `packages/database`: Prisma schema (orgs, users, memberships, sessions, projects, applications, environments, API keys, audit log, settings) — 2026-12-03: environments are a free-form string on events (no table) — revisit if per-env settings are needed
- [x] Migrations run automatically on startup/deploy — 2026-12-03: `MIGRATE_ON_START=true` or `pnpm db:migrate` (Prisma + SQL migrations with advisory lock)
- [x] Dev seed script (separate from production) — 2026-12-04: `pnpm db:seed` (`scripts/seed-dev.ts`) fills a running **local** instance through the public API and ingestion (no direct storage writes): admin (created if needed), project, website, keys, 2 000 logs, 160 errors (4 issues), ~370 page views/events from 120 visitors, ~1 400 transactions incl. browser→api→inventory traces and Web Vitals, 2 servers with 24 h of metrics and containers. Refuses non-local URLs unless `SEED_FORCE=1`. Verified against a scratch instance

**Auth & access control**
- [x] Bootstrap first SUPER_ADMIN — 2026-12-03: `/setup` page / `POST /auth/setup` (once, advisory-locked) or `BOOTSTRAP_ADMIN_*` env
- [x] Login/logout, Argon2id hashing, PG-backed sessions, CSRF — 2026-12-03: login rate limiting, timing-equalized unknown-user path, change-password revokes other sessions
- [x] RBAC enforcement + tests — 2026-12-03
- [x] Audit logging of config mutations — 2026-12-03
- [x] Optional TOTP MFA — 2026-12-04: slipped to Phase 8, done there (ADR 0029)

**Management API (`apps/api`)**
- [x] Fastify app, structured logging, request IDs, consistent error format — 2026-12-03
- [x] Organizations / projects / applications / environments CRUD — 2026-12-03: members management included (add/create user, role change, remove, last-owner + escalation guards)
- [x] API key management (typed keys, hash-at-rest, rotate, revoke, expire, origins) — 2026-12-03: rotation supports a grace period
- [x] OpenAPI generation + `packages/api-client` generation — 2026-12-03: `pnpm openapi:generate` writes `docs/openapi.json` and `packages/api-client/src/schema.d.ts` (openapi-typescript + openapi-fetch with CSRF middleware); the dashboard uses it
- [x] Cursor pagination helper — 2026-12-03
- [x] Health / readiness endpoints — 2026-12-03: `/health`, `/ready`

**Ingestion (`apps/ingestion`)**
- [x] Key auth with cache, origin check for browser keys — 2026-12-03: 30s TTL cache (revocation latency ≤ TTL), negative cache 5s
- [x] Payload limits, gzip decoding, schema validation, per-item rejection reasons — 2026-12-03: 1 MiB compressed / 5 MiB decompressed (bomb-safe)
- [x] Per-key token-bucket quotas, 429 + Retry-After — 2026-12-03: in-process buckets: per-instance limits until Redis (Phase 7)
- [x] `TelemetryQueue` interface + PostgreSQL implementation (SKIP LOCKED, priority lanes, bounded) — 2026-12-03
- [x] `/api/v1/ingest/logs` and `/events` endpoints — 2026-12-03: only LOG has a sink yet; other types are rejected per item with `event_type_not_supported_yet`

**Worker & storage**
- [x] `apps/worker` batch consumer with retries + dead-letter table — 2026-12-03
- [x] `packages/telemetry-storage` interfaces + PG `LogStore` (partitioned) — 2026-12-03: daily partitions, FTS (GIN), trace/request indexes, idempotent bulk insert via unnest
- [x] Partition management + retention job — 2026-12-03: hourly; drops whole partitions
- [x] Internal self-metrics (accepted/rejected/dropped, queue depth, lag, write latency) — 2026-12-03: buffered per-minute counters in `telemetry.platform_metrics`; `GET /admin/system`

**Web (`apps/web`)**
- [x] Vite + Vue 3 + Tailwind + shadcn-vue + Pinia + TanStack Query + Router shell — 2026-12-03: ECharts tree-shaken and lazy-loaded
- [x] Light/dark theme, layout, navigation — 2026-12-03: responsive sidebar, org switcher
- [x] Auth pages — 2026-12-03: setup, login, change password
- [x] Org / project / application / API key management pages — 2026-12-03: plus members, audit log, log explorer (virtualized, histogram, URL-synced filters, live mode)
- [x] Platform administration page (live self-metrics) — 2026-12-03: `/admin`

**Deployment**
- [x] Multi-stage Dockerfiles (non-root) — 2026-12-03: one image for all roles (`MOOONI_ROLES`), node:26-alpine, tini, user `node`, ~545 MB
- [x] `docker-compose.yml` lightweight profile with health checks & volumes — 2026-12-03: verified healthy locally; guide in `docs/guides/self-hosting.md`

**Tests / acceptance (PLAN.md §7 Phase 1)**
- [x] Testcontainers integration tests (API, ingestion, worker) — 2026-12-03: implemented against a real PostgreSQL via `TEST_DATABASE_URL` instead of Testcontainers (faster, works with local PG and CI service containers) — 4 files, 29 tests
- [x] Tenant isolation tests — 2026-12-03
- [x] k6 ingestion benchmark: 1 000 ev/s, P95 < 100 ms, zero loss across worker restart — 2026-12-03: **PASS** — 599 000 accepted = 599 000 stored, p95 38 ms, worker SIGKILLed at 300 s (`tests/performance/reports/ingest-2026-12-03-1000eps.md`, `pnpm bench:ingest`)
- [x] Playwright smoke: login → create project → create key — 2026-12-03: setup → project → key → ingest → search logs; wrong-password/anonymous access

## Phase 2 — Website analytics
- [x] Browser SDK core (batching, beacon, retry/backoff+jitter, offline buffer, sampling, rate limit) — 2026-12-04: `packages/sdk-browser` (`@moooni/browser`, formerly `@arshii/monitor`), ESM/CJS/IIFE via tsup; never throws (fault-injection tests: throwing `beforeSend`, network failure, 401, calls before `init`); 13 happy-dom tests
- [x] Pageviews, SPA routing, sessions, referrer/UTM, device/browser/OS detection, custom events — 2026-12-04: history/hash routing, per-tab 30-min sessions in sessionStorage; UA parsing server-side (`packages/shared/src/user-agent.ts`)
- [x] Size budget ≤ 10 KB gzip enforced in CI — 2026-12-04: `scripts/check-size.mjs` runs in the SDK build (3.9 KB ESM / 4.1 KB IIFE)
- [x] Cookie-free visitor hashing with daily salt rotation; IP discarded — 2026-12-04: salt in `system_settings`, old salts deleted hourly; test asserts no IP in stored rows
- [x] Local GeoIP lookup — 2026-12-04: `GEOIP_DB_PATH` (.mmdb via `maxmind`); tested with a generated database (`apps/ingestion/test/mmdb-fixture.ts`, a minimal MaxMind DB writer — no licensed file in the repo): lookups, registered-country fallback, invalid/IPv6/missing/broken inputs (`apps/ingestion/test/geo.test.ts`), and end to end in `tests/integration/analytics.int.test.ts` (request IP → country breakdown)
- [x] Bot filtering + internal traffic exclusion — 2026-12-04: `isbot`; per-application `excludedIps` (IP/CIDR, v4+v6); API only (no UI field yet)
- [x] Analytics rollups — 2026-12-04: `telemetry.analytics_daily`, hybrid rollup+raw reads (ADR 0009), idempotent recompute, hourly late-event refresh
- [x] Analytics dashboard (overview, pages, referrers, UTM, devices, countries, realtime, funnels, goals, journeys) — 2026-12-04: `/analytics` page; click-to-filter, URL-synced; journeys are API-only so far
- [x] Acceptance tests & benchmark — 2026-12-04: deterministic fixture test (`tests/integration/analytics.int.test.ts`, 4 tests) and real-browser e2e (`tests/e2e/web-analytics.spec.ts`) pass. 10 M-pageview benchmark: first run **FAIL** (summary p95 350 ms: `count(DISTINCT visitor_hash)` sorted on disk for the raw part of the previous-period comparison, `reports/analytics-2026-12-03-10Mpv.md`); fixed with a hash-aggregate subquery; re-run on the same dataset (`REUSE=1`) **PASS**, worst dashboard p95 56 ms (`reports/analytics-2026-12-03-10Mpv-rerun.md`)

## Phase 3 — Error monitoring & centralized logging
- [x] Browser error capture (errors, rejections, resource errors, failed HTTP, breadcrumbs) — 2026-12-04: `packages/sdk-browser/src/errors.ts` + client instrumentation (window error incl. resource errors, `unhandledrejection`, fetch/XHR 5xx, click/console/navigation/http breadcrumbs, `captureException`/`captureMessage`/`setUser`, `ignoreErrors`, 1 s dedup); 8 tests in `test/errors.test.ts`; bundle 6.4 KB gzip
- [x] Node SDK (init, Express/Fastify middleware, AsyncLocalStorage, process metrics, pino integration) — 2026-12-04: `packages/sdk-node` (`@moooni/node`, formerly `@arshii/monitor-node`): errors with source context + causes, logs, AsyncLocalStorage request scope (W3C `traceparent`, `x-request-id`), Express + Fastify integrations, pino stream, uncaught/unhandled handlers that keep Node's exit behaviour, gzip batching with backoff/`Retry-After`; 6 unit tests + end-to-end test against real ingestion (`tests/integration/logs-advanced.int.test.ts`). Process metrics added 2026-12-04 (ADR 0017): METRIC kind `process` every 30 s — CPU, RSS/heap/external, event-loop delay p50/p99/max + utilization, GC count/pause, active handles; `telemetry.metrics_process`; `/projects/:id/runtime` + `/runtime/series`; "Node.js runtime" tab on Performance; tests `runtime.int.test.ts` (real SDK → ingestion → API; not registered as servers), `process-metrics.test.ts`, e2e runtime tab
- [x] Fingerprinting + issue grouping + overrides — 2026-12-04: ADR 0010; `apps/worker/src/errors/fingerprint.ts` (type + in-app frames, message fallback, custom `fingerprint` with `{{default}}`); 5 unit tests; 1 000 occurrences → 1 issue integration test
- [x] Issue workflow (states, assignment, comments, regression detection) — 2026-12-04: `telemetry.issues` / `issue_activity`; resolve/ignore/reopen, assignee must be an org member, comments, regression only for events newer than `resolved_at`; permission `issue:manage` (OPERATOR+); audit `issue.updated`; integration test
- [~] Source map upload (API + CLI), storage (local/S3), symbolication — 2026-12-04: ADR 0011; `POST/GET /projects/:id/source-maps`, `DELETE /source-maps/:id` (`release:manage`, v3 validation, replace on re-upload, content-addressed blobs, purged with project/org); `packages/cli` (`moooni-cli sourcemaps upload`, retries, `--delete-after`, `--dry-run`); `SourceMapSymbolicator` in the worker (trace-mapping, caller-token function names, source context, LRU + negative cache); fixture tests build a real minified bundle with esbuild (`apps/worker/test/sourcemaps.test.ts`, 5) + CLI → API → worker integration test (`tests/integration/sourcemaps.int.test.ts`); guide `docs/guides/source-maps.md`. S3 store (ADR 0024): `S3ArtifactStore` + `ARTIFACTS_DRIVER=s3` / `ARTIFACTS_S3_*` (compose + .env.example), contract suite `tests/integration/artifact-store.contract.int.test.ts` (passes on the filesystem store). **Pending: run the S3 suite against a real S3-compatible server** (`TEST_S3_ENDPOINT`; the MinIO image is no longer pullable from Docker Hub or quay.io).
- [x] Errors UI (issue list, detail, stack trace, breakdowns, related logs/traces) — 2026-12-04: `/issues` (filters in URL, sparklines, infinite list) and `/issues/:id` (stats, 14-day chart, event navigation, stack trace with context, breadcrumbs, tags, release/environment breakdowns, activity + comments, trace link to related logs); e2e `tests/e2e/triage-and-tail.spec.ts`. Trace view itself arrives with APM (Phase 6)
- [x] Log search (filters, full-text, trace/request lookup, cursor pagination) — 2026-12-03 (Phase 1): `/logs` explorer; covered by `pipeline.int.test.ts` + onboarding e2e
- [x] Live tail (SSE), saved queries, export — 2026-12-04: `GET /projects/:id/logs/stream` (SSE, arrival order with 30 s look-back so late-stored events are delivered, heartbeat, 1 h cap, 100 streams/process), `GET /projects/:id/logs/export` (NDJSON/CSV, 100 k rows, formula-injection-safe CSV, audited), saved queries (private or shared; author or project manager deletes); Logs page UI; integration + e2e tests
- [x] Sensitive-data scrubbing tests — 2026-12-04: server-side `scrubValue`/`scrubText` (keys, URL query params, Bearer/Basic, `mk_*` keys, URL user-info) + SDK-side scrubbing; integration test asserts no secret reaches storage
- [~] Acceptance tests & benchmark — 2026-12-04: same exception 10 000× → 1 issue (`errors.int.test.ts`, ~2 s), idempotency, workflow, scrubbing (no bodies/cookies/auth headers stored), live tail, export, Node SDK end-to-end and source-map fixtures all tested; log search benchmark `pnpm bench:logs` (`tests/performance/run-logs-benchmark.ts`): **20 M rows PASS, worst first-page p95 20 ms** (`reports/logs-2026-12-03-20M.md`; found and fixed rare-word full-text search, 2.2 s → ms). **Pending: the 50 M-row run** — ~560 bytes/row ⇒ ~28 GB, the dev machine has ~16 GB free; rerun with `LOGS=50000000` on a larger disk

## Phase 4 — Infrastructure monitoring
- [x] Go agent: config, collectors (CPU, load, temp, mem, swap, disk, IO, net, uptime, sysinfo, processes) — 2026-12-04: `agents/infrastructure-go` (Go 1.23, gopsutil v4); env-only config with validation; delta-based rates with counter-reset handling; `MOOONI_HOST_ROOT` for containerized runs (host `/proc`, `/sys`, hostname, machine-id); `-once` prints a sample. Unit tests (CPU deltas, counter resets, config, UUIDv7); real samples verified in a Linux container
- [x] Docker collector (via socket or socket proxy), optional container logs — 2026-12-04: Engine API over the Unix socket or an HTTP socket proxy, read-only endpoints, one-shot stats, CPU from deltas, cgroup v1/v2 memory (minus inactive file cache), Compose labels, health, restarts, inspect cached per state; tested with a fake Engine API on a real Unix socket and against Docker Desktop. Container logs added 2026-12-04 (`MOOONI_DOCKER_LOGS`, opt-in): multiplexed and TTY streams, frame reassembly, `since` with per-container position (no history replay, no duplicates), include/exclude prefixes, inferred level; Go tests with a fake Engine API; verified against Docker Desktop (real agent image → ingestion → Logs API: continuous sequence, 0 duplicates, correct ERROR/INFO)
- [x] Transport: batching, gzip, backoff, bounded disk buffer, heartbeat, graceful shutdown — 2026-12-04: 500-event gzip batches, full-jitter backoff (1 s–5 min), `Retry-After`, 401/403 pause, on-disk buffer with atomic writes and oldest-first eviction, replay oldest-first after reconnect; tests for outage → buffer → in-order backfill, cap, restart, partial writes; end-to-end with the real agent through a 30 s outage (`tests/manual/agent-e2e.ts`)
- [~] systemd unit, container image, linux/amd64 + linux/arm64 builds — 2026-12-04: `build.sh` cross-compiles static binaries for both arches (+ SHA256SUMS); distroless image (8 MB, UID 65532) built and run; hardened systemd unit (`DynamicUser`, `ProtectSystem=strict`, `MemoryMax=64M`). **Not verified: the systemd unit on a real systemd host; multi-arch image push via buildx**
- [x] Server registration & inventory, time-aware container relationships — 2026-12-04: Prisma `Server` / `Container` (ADR 0013); registered by first heartbeat or metric, inventory from the newest heartbeat (replays never overwrite it), containers keyed by `(project, host, container id)` with first/last seen, removed containers shown as such; online/offline derived from last seen (3 intervals, ≥ 3 min); integration tests incl. tenant isolation
- [x] Metric storage + rollups — 2026-12-04: partitioned `metrics_host` / `metrics_container` + hourly rollups recomputed every 10 min (26 h after a worker start), hybrid raw/rollup reads with ≤ 300 points; retention `RETENTION_METRICS_DAYS` / `RETENTION_METRICS_ROLLUP_DAYS`; purge on project/org deletion. Deviation (ADR 0013): no 1-minute table (≈ raw at 30 s samples) and daily points derived from hourly rows
- [x] Infrastructure & containers dashboards — 2026-12-04: `/infrastructure` (servers with status, CPU/memory/disk bars, load, network, containers, setup instructions when empty) and server detail (stat cards, 6 charts with 1 h–30 d ranges, disks, interfaces, temperatures, containers with expandable per-container charts, agent/buffer info, removal); e2e `tests/e2e/servers-infrastructure.spec.ts`
- [x] Benchmark report (RAM < 30 MB, CPU < 1 %) — 2026-12-04: `tests/performance/run-agent-benchmark.ts` (60 min normal + 60 min outage + recovery, Docker module on, 30 s interval). **PASS** (`tests/performance/reports/agent-2026-12-03-60m-60m.md`): normal 0.097 % of one core, memory max 7.3 MB; while buffering max 8.0 MB; 120 outage samples backfilled within 361 s, no gaps, nothing dropped; 3 containers reported. Run on macOS + Docker Desktop (Linux VM), not bare metal

## Phase 5 — Uptime, alerting, incidents
- [x] Uptime scheduler + checks (HTTP(S), TCP, DNS, JSON, keyword, SSL expiry, redirects) — 2026-12-04: `packages/uptime`, worker `UptimeScheduler` (SKIP LOCKED claiming, retry interval while failing, failure/recovery thresholds); ICMP not implemented (needs raw-socket privileges; TCP covers reachability) — ADR 0014
- [x] SSRF guard + test suite — 2026-12-04: private/reserved ranges incl. IPv4-mapped/NAT64/6to4/Teredo and decimal/hex IPv4, DNS-rebinding pinning, per-hop redirect checks, `UPTIME_ALLOW_CIDRS`; used for webhooks too
- [x] Maintenance windows, availability/SLA/percentile reports — 2026-12-04: one-off/daily/weekly windows; time-weighted availability excluding maintenance and paused time; 24h/7d/30d/90d + project report; exact percentiles ≤ 31 days, daily-weighted beyond
- [x] Alert engine (rules, windows, consecutive thresholds, cooldown, dedup, grouping, silences, escalation) — 2026-12-04: `apps/worker/src/alerts` — 7 rule kinds, per-rule/per-project grouping with advisory locks, batched updates, reminders, escalation, maintenance + silences — ADR 0015
- [x] Incidents (states, ack, assign, timeline) — 2026-12-04: API `/organizations/:id/incidents…` (status, assign, comments, timeline with deliveries); manual resolve closes firing alerts (re-fire opens a new incident)
- [x] Notification adapters: SMTP, Telegram, Slack, Discord, Teams, webhook, in-app (+ retry, storm protection) — 2026-12-04: `packages/notifications`; encrypted channel settings; HMAC-signed webhooks; outbox with backoff retries; per-channel rate limit. Slack/Discord/Teams/Telegram/SMTP verified by payload tests only (no real accounts used)
- [x] Uptime / Alerts / Incidents UI — 2026-12-04: Uptime (monitors, maintenance windows), monitor detail (SLA 24h–90d, latency chart, outages, failed checks), Alerts (rules, channels with test send, silences), Incidents list/detail (ack, investigate, resolve, assign, comments, timeline, deliveries), header notification bell
- [x] Acceptance tests — 2026-12-04: `tests/integration/alerting.int.test.ts`: dispatch < 30 s after threshold (measured in ms), no alert on a single transient failure (threshold 3), 500 failing monitors → 1 incident and ≤ 2 messages; SSRF suite in `packages/uptime/test`; e2e `tests/e2e/uptime-alerting.spec.ts` (real worker: monitor down → webhook + incident → ack → auto-resolve)

**Phase 5 known limitations:** no ICMP checks; checks run from one location (the server); Slack/Discord/Teams/Telegram/SMTP payloads tested against local receivers only, not real accounts; per-channel rate limit is per worker process; rule evaluation is a single loop per worker (shard in Phase 8); status pages (public) not in scope.

## Phase 6 — Application performance
- [x] Transactions from browser + node SDKs, route templates, cardinality cap — 2026-12-04: `TRANSACTION` events (one per trace segment, spans inline; ADR 0016), `/ingest/traces`; Node SDK express/fastify request transactions named by route template (404s → `<unmatched>`); browser `pageload` / `navigation` transactions; server-side name normalization (ids, UUIDs, hex, tokens → `:id`, query dropped); `TRACES_MAX_NAMES_PER_PROJECT` (1000) with overflow to `<other>`; tests in `traces.int.test.ts` + both SDK suites
- [x] Percentiles, throughput, error rate, slow endpoints — 2026-12-04: exact `percentile_cont` from raw rows ≤ 48 h, hourly log-bucket histograms (~5 %) beyond; sample-rate weighted counts; API overview / transactions (sort by time spent, count, p95, errors) / transaction detail (series, slowest + recent samples, status codes); zero-filled series
- [x] Core Web Vitals — 2026-12-04: browser SDK collects FCP, LCP, CLS, INP (slowest interaction), TTFB; p75 per page in `/performance/vitals` (≤ 7 days) with good / needs-improvement / poor colouring in the UI
- [x] DB / HTTP client / job instrumentation — 2026-12-04: Node `fetch` + `http(s).request/get` spans, opt-in `Monitor.instrumentPg(pg)` (query text only), `startSpan`, `startTransaction` (jobs, queue consumers with a passed `traceparent`); browser fetch/XHR spans, Navigation Timing phases and resource spans
- [x] W3C trace context propagation, span storage, sampling — 2026-12-04: `traceparent` in/out in Node (propagated even with tracing off), browser to same-origin + `tracePropagationTargets`; head sampling via `tracesSampleRate`, upstream decision followed; `telemetry.transactions` / `spans` daily partitions (`RETENTION_TRACES_DAYS` 7), rollup `RETENTION_TRACES_ROLLUP_DAYS` 90, purge on project/org deletion
- [x] Performance + trace waterfall UI — 2026-12-04: `/performance` (filters range/kind/environment, stat cards, throughput + p50/p95 chart, transactions table, Web Vitals tab), transaction detail (stats, chart, status codes, slowest/recent → trace), `/traces/:traceId` waterfall (nested segments and spans across services, collapse, per-service colours, detail panel)
- [x] Acceptance tests — 2026-12-04: browser → node → node trace as one waterfall (e2e `tests/e2e/performance-tracing.spec.ts`, real Chromium + two Node services with the SDK); percentiles equal `percentile_cont` of a 2 000-sample fixture and the rollup within 6 % (`traces.int.test.ts`); cardinality cap (cap 20 → 20 names + `<other>`)

**Phase 6 known limitations:** head-based sampling only (no tail sampling); no clock-skew correction between hosts in the waterfall; INP is approximated as the slowest interaction; only `pg` is auto-instrumented among databases (others via `startSpan`); browser transactions end after 1 s network idle, so long-polling pages end at the 30 s cap; percentiles beyond 48 h are approximate (~5 %); trace lookup reads ≤ 500 segments / 10 000 spans.

## Phase 7 — Scalability & correlation
- [x] ClickHouse implementations of all stores (shared contract tests pass on PG + CH) — 2026-12-04 (ADR 0019): `STORAGE_DRIVER=clickhouse` + `CLICKHOUSE_URL`; logs, analytics, metrics (host/container/process + hourly rollups), traces, error occurrences and uptime results in ClickHouse; issues + counters, transaction-name registry, uptime status changes and platform self-metrics stay in PostgreSQL by design. The integration suite passes on both engines (PG 222 incl. unit; CH 84 integration) and CI runs both; store-level contract tests for analytics funnels/journeys/goals and issue idempotency (incl. ClickHouse failure + retry). TTL retention verified on every table; purge on project/org deletion.
- [x] Redis queue implementation — 2026-12-04: `RedisQueue` (ADR 0018: sorted sets + Lua, lanes, visibility timeout, backoff, dead letter, bounded depth, cluster-safe hash tag), `QUEUE_DRIVER=redis` / `REDIS_URL`, used by API, ingestion and worker; contract suite on PG + Redis (`queue.contract.int.test.ts`), full integration suite passes on Redis (222 tests), CI runs it on both
- [x] `docker-compose.production.yml` (separate ingestion/worker, Traefik) — 2026-12-04: Traefik (Let's Encrypt, HTTP→HTTPS, `/api/v1/ingest/*` → ingestion replicas), api (migrates), ingestion ×N, worker ×N, PostgreSQL, ClickHouse, Redis (AOF everysec, noeviction); worker-only health endpoint (`WORKER_HEALTH_PORT` 3002) and role-aware image healthcheck; periodic worker jobs run on one replica at a time (PG advisory lock, tested). Verified locally: all containers healthy, seed data ingested through Traefik into ClickHouse, queue drained, reads via API. Guide: `docs/guides/production.md`. Found and fixed on the way: image lacked `notifications`/`uptime` manifests (CI now imports the server module graph inside the built image); fractional values for integer metric fields failed the insert (rounded now, contract test on both engines).
- [~] Materialized-view rollups, TTL retention — 2026-12-04: TTL retention on every ClickHouse table (verified); `log_volume` is fed by a materialized view; the other rollups are recomputed by the worker into ReplacingMergeTree tables (ADR 0019) rather than MVs, because they need late-data recomputation and percentiles over whole periods.
- [x] Incident correlation timeline — 2026-12-04 (ADR 0020): `GET /organizations/:orgId/incidents/:id/correlation`; rule-based items from incident history, uptime outages, new issues, error-log bursts, latency/failure rises and host saturation against a same-length baseline, alert targets marked; "Correlated signals" panel on the incident page (labeled correlated, not causal; look-back selector). Acceptance test with a seeded incident shows every signal and leaves quiet ones out, on PG and ClickHouse; org scoping tested. UI is type-checked, not covered by e2e.
- [x] Worker lease extension during long writes — 2026-12-04: ADR 0023; `TelemetryQueue.extend` (attempts identify the lease; PG + Redis, contract tests on both), `LeaseKeeper` extends every timeout/3 from first lease to ack/fail; `tests/integration/worker-lease.int.test.ts` (write 4× the timeout: second worker gets nothing, one write; verified to fail without the keeper)
- [x] Optional OTLP/HTTP ingestion — 2026-12-04: ADR 0025; `/api/v1/ingest/otlp/v1/{logs,traces}`, protobuf (own bounded reader) + JSON, gzip; logs → LOG, spans → transactions with inline spans (entry span per service segment); derived event ids (retries deduplicated); OTLP responses (partial success, 429/503 + Retry-After, google.rpc.Status). Tests: `tests/integration/otlp.int.test.ts` with the official OpenTelemetry JS SDK exporters (two-service protobuf trace → linked transactions + spans, JSON traces, proto + JSON logs linked to the trace, gzip retry idempotency, partial success, key permissions, 401/400), `apps/ingestion/test/otlp-protobuf.test.ts` (hostile input, nesting bound, 1000-span cap). **Not covered:** OTLP metrics, span events/links; spans exported separately from their entry span become their own segments
- [~] 10 000 ev/s benchmark report — 2026-12-04: runner `tests/performance/run-production-benchmark.ts` (production compose, HTTPS via Traefik, worker SIGKILL mid-run). **Not passing yet** on the dev machine (Apple M1, Docker Desktop VM with 4 vCPU / 8 GB shared by all 9 containers, k6 on the same host). Six 30-min runs, reports in `tests/performance/reports/production-2026-12-04-10000eps-30m-*.md`; each found and fixed a bottleneck:
  1. sync-inserts: many small ClickHouse inserts → merge storm, CPU starvation (P95 4.4 s);
  2. async-inserts: rejected, one flush per insert (ADR 0022);
  3. worker linger (ADR 0022) exposed a bug: the duplicate-check lookup put all ids in an HTTP parameter ("Field value too long" > ~3 000 ids), so large writes fell back to per-job writes — fixed (single lookup, ids as validated literals in the body; contract test with 12 000 events on both engines);
  4. chunked parallel lookups contended for the table parts lock (inserts 75 s > 60 s visibility timeout) — fixed (one lookup per write);
  5. single-lookup: throughput sustained (17.5 M accepted, 0 lost), P95 3.3 s from Redis forking 462× (RDB snapshots + AOF rewrites) and 4 MB lease calls;
  6. redis-tuned (no RDB, AOF rewrite ≥ 1 GB, leases of ≤ 25 jobs): 17.5 M accepted, **0 lost**, p50 9.7 ms, **P95 1.8 s**; worker capacity ≈ arrival rate, so after the worker kill the backlog never drained (hit the 1 M cap, 792 × 429).
  7. 6 vCPU / 10 GB, 3 workers: stopped at minute 5 — ClickHouse's own log tables (text_log at trace level, query_log with the full id-list lookups) had grown ~10 GB and the host disk was nearly full. Fixed: `deploy/clickhouse/moooni.xml` (server log level warning, 3–7 day TTL on system log tables), lookup queries logged only up to 512 characters.
  8. 6 vCPU / 10 GB, 3 workers (`…-30m-6cpu-3workers.md`): healthy for 15 min (backlog ≈ 3 000, inserts ≈ 20 ms), then after the worker kill ClickHouse was CPU-starved (inserts 5 s, lookups 6 s over wider time ranges) and the backlog never drained; P95 13.9 s, 17 % of requests timed out at 60 s (their events were still stored: 0 lost). Ingestion logged no errors.
  9. Ingestion profiling (after lease extension, ADR 0023): ingestion now records `ingest.ratelimit_ms`, `ingest.enqueue_ms` and event-loop delay (`ingest.event_loop_p99_ms` / `_max_ms`) in platform metrics. A 10-minute run started with a 176 000-event backlog (`…-10m-backlogged-start.md`): event-loop p99 1.3–3.4 s while Redis answered in ~3 ms — the ingestion processes were starved of CPU by workers and ClickHouse draining the backlog, not slowed by Redis. CPU profiles: per-request work is ~0.5 ms in isolation (parse 0.1, normalize 0.2, stringify 0.17 ms per 100 events); under load every function was inflated by host oversubscription (load average 31 on 8 cores). Three 2-minute runs from a drained queue (with a worker kill) all **passed**: P95 65 / 27 / 47 ms, 100 req/s, 0 failed checks. `--max-semi-space-size=64` was A/B-tested and made no measurable difference (not adopted).
  Every run: zero loss, zero dead letters. **Conclusion:** this laptop (M1, 4 performance + 4 efficiency cores shared by Docker and k6) cannot hold 10 000 events/s with headroom for a worker crash. Next: run on a dedicated Linux host with the client on a separate machine, and profile ingestion latency under load (event loop / Traefik) — not done.
- [x] Security hardening pass — 2026-12-04: default-deny auth (routes must be marked `public`; auth + CSRF before the body is read); security headers on every response, strict CSP for the web app (inline theme script moved to `public/theme.js`), HSTS behind TLS; logs never contain headers, and credential query parameters (`?key=`) are redacted; automated sweep `tests/security/api.int.test.ts` over every OpenAPI route (401 / CSRF 403 / cross-tenant 404 / no 500 on malformed input / headers / cookie flags) + `packages/shared/test/logger.test.ts`; e2e passes under the CSP. Dependencies: nodemailer 7.0.13 → 10.6.3 (16 advisories; real SMTP send verified), `effect` ≥ 3.22.6 via a pnpm override (Prisma 7.10.1 pins 3.20.0; no stable Prisma fix yet) → `pnpm audit --prod` clean. **Not done:** external dynamic scanner (ZAP); ingestion responses lack browser security headers (JSON only).

## Phase 8 — Commercial readiness
- [x] Multi-tenant administration, usage metering, quotas — 2026-12-04 (ADR 0026): accepted events metered at ingestion per org/project/UTC day/event type into `telemetry.usage_daily` (buffered, 5 s flush); org `monthlyEventQuota` (soft, 429 `QUOTA_EXCEEDED`) and suspension (403 `ORG_SUSPENDED`) on native and OTLP ingestion; `GET /admin/organizations`, `PATCH /admin/organizations/:orgId` (audit-logged), `GET /organizations/:orgId/usage`; Admin page organizations table + limits dialog, Settings usage panel; usage purged with the org, kept for deleted projects. JSON bodies no longer type-coerced (null → 0 bug). Tests: `tests/integration/usage-quotas.int.test.ts`
- [x] Per-org/project retention — 2026-12-04 (ADR 0027): overrides per raw-data category (logs, errors, traces, metrics, analytics, uptime) on organizations and projects (project wins), only shorter than the platform `RETENTION_*` (API refuses longer); hourly worker job deletes older rows per project (PG batches of 5 000, ClickHouse lightweight deletes; errors also drop dedup ids and stale issues); `GET/PUT /organizations/:orgId/retention`, `/projects/:projectId/retention` (audit-logged); retention editor in Settings and project settings with a confirmation before data is deleted. Tests: `tenant-retention.int.test.ts` (PG and ClickHouse), `packages/shared/test/retention.test.ts`
- [x] Advanced access control, OIDC SSO — 2026-12-04: **OIDC SSO done** (ADR 0028): authorization code + PKCE via `openid-client`, server-side single-use state bound to the browser by a callback-scoped cookie, identity linking by verified e-mail, optional auto-creation into a default organization/role, allowed e-mail domains, `PASSWORD_LOGIN=false` with super-admin break-glass, password-less members with SSO, login page SSO button and error messages; tested against a real provider (`oidc-provider`) in `sso.int.test.ts`. **TOTP MFA done** (ADR 0029): RFC 6238 (own implementation, RFC vectors), encrypted secrets, one-time codes (last-step check), 10 hashed recovery codes, sign-in challenge (5 min, 5 attempts, single use, per-IP and per-account limits), super-admin reset, Settings panel and login code step; `mfa.int.test.ts` incl. a race test. **Project-scoped access done** (ADR 0030): members can be limited to selected projects (owners/admins never); one enforcement point (`orgScope` / `projectAccess`, 404 outside the scope) plus filtered organization-level lists (projects, keys, incidents, silences, overview, usage, cross-project traces) and in-app notifications; Members page project-access dialog. Tests: `project-access.int.test.ts`, e2e `team-security.spec.ts` (limits a member in the UI, member enables TOTP and signs in with it)
- [x] White-label — 2026-12-04 (ADR 0031): installation-wide branding managed by super administrators (Admin → Branding): product name, primary color (readable foreground by WCAG contrast), logo and favicon (Postgres `branding_assets`, ≤ 512 KiB, type checked against the file signature, served with a sandboxing CSP and hash-versioned URLs), support link/e-mail, login message, "Powered by" toggle; audit-logged. `index.html` is served with the name, favicon and colors injected (no flash, CSP unchanged); web store applies it at start. Product name also used for the authenticator issuer, e-mail sender name/footer, Discord sender and channel test messages (worker reads the setting, 1 min cache). Tests: `branding.int.test.ts`, `packages/shared/test/branding.test.ts`, notifications renderer test, security sweep, e2e `whitelabel-branding.spec.ts`
- [x] Usage reports, optional billing hook — 2026-12-04 (ADR 0032): monthly reports per organization (by event type, project, day; project-scoped members see their projects only) and across organizations (super admins), JSON + CSV (formula-injection safe); Settings monthly report table + CSV, Admin usage-by-organization table + CSV. Optional billing hook (`BILLING_WEBHOOK_URL`/`_SECRET`): worker freezes one `usage.monthly` report per organization 1 h after each UTC month (unique per org+month), POSTs it HMAC-signed with a stable delivery id, retries 1 min → 6 h for 20 attempts, then failed; Admin delivery list + "Send again" (audited). Tests: `usage-reports.int.test.ts` (real HTTP receiver: signature, retry, timeout, give-up, resend), `packages/shared/test/usage-report.test.ts`, config test, e2e `usage-reports.spec.ts`
- [~] npm publishing for SDKs, signed agent releases + install script — 2026-12-04 (ADR 0033): **prepared and tested locally, nothing published yet.** SDKs renamed to `@moooni/node`, `@moooni/browser`, `@moooni/cli` (publish metadata, LICENSE, dist-only manifests; Node SDK declarations fixed; CLI ships types); `scripts/check-packages.mjs` packs, installs offline and loads each (in CI). Agent: `build.sh` produces both binaries + `install.sh` + unit + env example + `SHA256SUMS`; `install.sh` verifies the cosign keyless signature (pinned to `release.yml` on `v*` tags) and checksums, validates input, installs/upgrades atomically, keeps config. `test/install-test.sh` (Alpine, 9 checks) in CI. `.github/workflows/release.yml` (tag `v*`: check → npm publish with provenance → sign, test, GitHub release); `docs/guides/releasing.md`. Infrastructure page shows the install command. **Not done:** workflow never run (needs GitHub push, `NPM_TOKEN`, `@moooni` npm org); cosign signing/verification not exercised for real (stubbed in tests); no tag pushed

**Phase 8 known limitations (so far):** quotas are soft (a request under the quota when it starts is admitted whole; overshoot ≤ replicas × requests per 15 s cache window); limit changes reach ingestion within the key cache TTL (30 s); a crashed ingestion replica loses ≤ 5 s of usage counts (under-count only); month boundaries are UTC; no per-project quotas. Retention overrides can only shorten the platform retention; deletion happens up to an hour late; rollups follow platform retention only; the retention job scans all projects hourly. SSO: one platform-wide provider, roles managed in Moooni (no group mapping / SCIM), no single logout. MFA: no QR code (key + otpauth link), no WebAuthn, no org-enforced MFA policy. Project access: per-member assignment only (no teams), organization-wide notification channels remain manageable by limited developers, org-wide usage total visible to all members. Branding: one brand per installation (no per-organization brands or custom domains), no custom CSS or separate dark-mode color, existing authenticator entries keep the old issuer name, technical identifiers (`X-Moooni-Signature`, agent/SDK names) unchanged. Usage reports/billing: event counts only (no bytes, prices or invoices), UTC months, the hook reports only the last closed month (no backfill of older months), no mid-month or lifecycle events, platform report loads all organizations at once. Releases: Linux agent only (no deb/rpm, no published agent image), installer needs cosign or an explicit opt-out, verification pinned to the workflow path and repository.

## Deliverables (master prompt §28)
| # | Deliverable | Status | Location |
|---|---|---|---|
| 1 | Architecture documentation | [x] | `docs/PLAN.md` |
| 2 | ADRs | [~] | `docs/adr/` |
| 3 | DB schema & migrations | [~] | `packages/database` |
| 4 | Telemetry protocol spec | [x] | `docs/protocol/` |
| 5 | Backend API | [~] | `apps/api`, `apps/ingestion` |
| 6 | Web dashboard | [~] | `apps/web` |
| 7 | Browser SDK | [~] | `packages/sdk-browser` |
| 8 | Node SDK | [x] | `packages/sdk-node` (logs, errors, tracing, process metrics) |
| 9 | Go agent | [~] | `agents/infrastructure-go` (container logs, real systemd verification pending) |
| 10 | Uptime service | [x] | `packages/uptime`, `apps/worker/src/uptime` |
| 11 | Alert engine | [x] | `apps/worker/src/alerts` |
| 12 | Notification adapters | [x] | `packages/notifications` |
| 13 | Incident management | [x] | `apps/api`, `apps/web` |
| 14 | Docker deployment | [~] | `Dockerfile`, `docker-compose.yml` (production compose: Phase 7) |
| 15 | Automated tests | [~] | `tests/`, per-package |
| 16 | Benchmark suite | [~] | `tests/performance` |
| 17 | Security docs | [~] | `docs/security.md` |
| 18 | SDK integration docs | [~] | `docs/guides/website-analytics.md`, `packages/sdk-browser/README.md` |
| 19 | Agent install docs | [ ] | `docs/guides/` |
| 20 | Self-hosting & Dokploy guide | [x] | `docs/guides/` |
| 21 | Backup & recovery docs | [~] | `docs/guides/` |
| 22 | Progress checklist | [x] | this file |

## Known limitations / open issues
- Infrastructure: per-device history (each disk/interface) is not charted, only aggregates; container logs are not collected; heartbeat-missing is shown as offline status but does not alert until the Phase 5 alert engine; a removed server re-registers while its agent runs.
- Docker Desktop (macOS/Windows) exposes the Docker socket to containers as root-only, so the non-root agent image reports no containers there (Linux hosts: `--group-add <docker gid>` or a socket proxy).
- Local test runs: if `TEST_DATABASE_URL` / `E2E_DATABASE_URL` have no user name, Prisma's migrate engine may fail with P1010 on some setups; include the user (`postgresql://<user>@localhost:5432/moooni_test`).
- Ingestion quotas are shared across replicas only with `QUEUE_DRIVER=redis` (ADR 0021, 2026-12-04); the queue-depth cache and the API login limiter are per process.
- Revoking an ingestion key takes effect within `INGEST_KEY_CACHE_TTL_MS` (default 30 s).
- Log search is token-based (`plainto_tsquery('simple')`): it matches whole words, not substrings. Plan choice: words among the most common lexemes of the two newest partitions (≥ 0.2 % of rows) walk the time index; other words use the GIN index (2026-12-04 fix: a rare word over 14 days took 2.2 s at 1 M rows, now ~40 ms). A query of common words that rarely co-occur falls back to GIN after a 250 ms budget (observed ~400 ms before cancellation).
- Log attribute filters (`attr=key:value`) are not indexed.
- Log histogram, services list and overview severity counts read `log_volume` (5-min slots, ADR 0012) + raw edges; at 20 M rows: histogram 24 h p95 1.8 s → 11 ms, 7 d 8.7 s → 46 ms; services 208 → 8 ms. Histograms with full-text/trace/host/attribute filters still scan raw logs.
- Retention is global (`RETENTION_LOGS_DAYS`); per-project retention arrives in Phase 8.
- Deleting an organization/project deletes its logs synchronously (fine at Phase 1 volumes; make async later).
- MFA (TOTP) and OIDC not implemented yet (planned Phase 8).
- Analytics: multi-day "visitors" is the sum of daily uniques; a range's first day counts as a whole UTC day when served from rollups; daily charts use UTC days (ADR 0009).
- Analytics: filtered views, funnels and journeys scan raw events, so they slow down with long ranges on PostgreSQL (ClickHouse in Phase 7).
- Analytics: events arriving > 2 days late are missing from rollups until the worker restarts (it recomputes 4 days on start).
- `excludedIps` and journeys have no dashboard UI yet (API only). No GeoIP test fixture.
- The SDK's offline buffer persists at most 100 events and only when `sendBeacon` fails on page hide.
- Errors: dedup by event id assumes the client sends `timestamp` (both SDKs do); a retried event without one gets the receive time and is stored again.
- Source maps: errors received before their maps were uploaded are not reprocessed (they stay minified and group separately); artifacts live on the local filesystem (`ARTIFACTS_DIR`), so multi-node deployments need a shared volume until an S3 store exists.
- Analytics benchmark data leaves the current UTC day nearly empty; late in the day the raw "today" part grows to ~1 day of events (measured: 24 h raw summary p95 80 ms at 111 k events/day).
- Live tail polls the database once per second per open stream (max 100 per API process); it needs `LISTEN/NOTIFY` or Redis fan-out for many viewers.
- Export is capped at 100 000 rows per request; larger exports need an async job.
- Node SDK: no process/runtime metrics yet; source context is read synchronously from disk (cached, ≤1 MiB files) on capture.
- Web: in full-page screenshots the sidebar ends at viewport height (cosmetic).
- Chrome Local Network Access: a public website reporting to a Moooni instance on a private address may be blocked by the browser; ingestion answers PNA preflights, but newer Chrome versions also prompt the user. Host Moooni on a public address for public sites.

- Correlation: no deployment/release signal yet (no release store); scoped to the project, not to a service; container metrics not used.

- Lease extension (ADR 0023) has no fencing: a worker paused longer than the 60 s visibility timeout (GC, VM stall) can lose its jobs to another worker; event-id idempotency still prevents duplicate rows.

## Change log
| Date | Change |
|---|---|
| 2026-12-03 | Planning: PLAN.md, PROGRESS.md, ADRs 0001–0006 created |
| 2026-12-03 | Phase 1 backend: monorepo, schema/migrations, auth/RBAC/audit, management API, ingestion, PG queue, worker, log storage, self-metrics, 41 tests |
| 2026-12-03 | Phase 1 complete: Vue dashboard, typed API client, Dockerfile + compose, CI, protocol/security/self-hosting docs, Playwright e2e, 10-minute ingestion benchmark PASS |
| 2026-12-04 | Phase 2: browser SDK, analytics ingestion enrichment (visitor hash, UA, bots, GeoIP, internal IPs), analytics storage + rollups (ADR 0009), analytics API, goals, funnels, dashboard page, project/org deletion purges analytics; SQL-migration bookkeeping moved to schema `moooni_meta` |
| 2026-12-04 | Phase 3: error ingestion (`/ingest/errors`, scrubbing), fingerprinting + issues (ADR 0010), issue API/workflow, Issues UI, browser error capture, Node SDK (`@arshii/monitor-node`), live tail (SSE), log export, saved queries; analytics rollups get a 15 min statement timeout; Phase 2 3 M-pageview benchmark PASS |
| 2026-12-04 | Phase 3 source maps (ADR 0011): upload API, `moooni-cli`, filesystem artifact store, worker symbolication, fixture + integration tests; Phase 2 10 M benchmark: FAIL → fixed summary visitor count → PASS (56 ms) |
| 2026-12-04 | Phase 3 log search benchmark (`bench:logs`): adaptive full-text plan (common lexemes walk the time index, rare ones use GIN); 20 M rows PASS (worst p95 18 ms); 50 M run pending (disk) |
| 2026-12-04 | Log volume rollup `telemetry.log_volume` (ADR 0012, migration 0004): exact, maintained in the insert statement; histogram/services/overview use it; 20 M benchmark re-run PASS |
| 2026-12-04 | Phase 4: Go agent (collectors, Docker module, buffered transport, image, systemd unit, cross builds), METRIC/HEARTBEAT ingestion, metric storage + hourly rollups (ADR 0013), server/container registry, infrastructure API and dashboards, agent end-to-end and benchmark scripts |
| 2026-12-04 | Fix: Prisma sessions pinned to UTC — with a non-UTC PostgreSQL `TimeZone` the pg adapter stored every DateTime shifted by the server offset (session expiry, audit times, …); Docker PostgreSQL defaults to UTC, so existing compose deployments were unaffected |
| 2026-12-04 | Phase 5 backend: uptime checks + SSRF guard + scheduler + SLA (ADR 0014); alert engine, incidents, notification channels with outbox delivery and storm protection (ADR 0015); `SMTP_URL`/`SMTP_FROM` settings; 198 tests pass |
| 2026-12-04 | Phase 5 UI: Uptime, monitor detail, Alerts (rules/channels/silences), Incidents, notification bell; e2e uptime→incident flow. Fix: monitor checks query dropped `failures`/`limit` (TypeBox Intersect + ajv removeAdditional) |
| 2026-12-04 | Phase 6: TRANSACTION protocol + `/ingest/traces`, transactions/spans storage with name cap and hourly histogram rollup (ADR 0016), performance + trace API, tracing in Node SDK (express/fastify, fetch/http, pg, jobs) and browser SDK (page loads, navigations, Web Vitals, request spans), Performance / transaction / trace waterfall pages, browser→node→node e2e |
| 2026-12-04 | Dev seed script `pnpm db:seed` (demo data via the public API and ingestion) |
| 2026-12-04 | Node SDK process metrics (ADR 0017): METRIC kind `process`, `telemetry.metrics_process` (migration 0008), runtime API, Node.js runtime tab |
| 2026-12-04 | Phase 4 agent benchmark (2 h, Docker on) PASS: 0.1 % CPU, ≤ 8 MB RAM, full backfill after 60 min outage |
| 2026-12-04 | Agent: optional Docker container log collection (`MOOONI_DOCKER_LOGS`) |
| 2026-12-04 | Phase 7: Redis queue (ADR 0018), `QUEUE_DRIVER`, queue contract tests on both drivers, CI Redis service |
| 2026-12-04 | Phase 7: ClickHouse storage framework + log store (ADR 0019), suite on both engines in CI |
| 2026-12-04 | Phase 7: ClickHouse analytics store; AnalyticsStore contract test (funnels, journeys, goals) |
| 2026-12-04 | Phase 7: ClickHouse metric store (host/container/process, hourly rollups) |
| 2026-12-04 | Phase 7: ClickHouse trace store (transactions, spans, hourly histograms) |
| 2026-12-04 | Phase 7: ClickHouse error occurrences (issues stay in PG; id claims keep counters exact), IssueStore contract test |
| 2026-12-04 | Phase 7: ClickHouse uptime store; all telemetry stores available on ClickHouse |
| 2026-12-04 | Phase 7: production compose (Traefik, split roles, ClickHouse, Redis), worker health endpoint, single-replica periodic jobs, image + metric-insert fixes |
| 2026-12-04 | Phase 7: incident correlation timeline (ADR 0020) |
| 2026-12-04 | Phase 7: ingestion quotas shared across replicas in Redis (ADR 0021); production benchmark runner; disk-full / AOF repair notes |
| 2026-12-04 | Phase 7: production benchmark runs 1–6; worker linger + chunked leases, single id lookup (fixes large-batch failure), Redis persistence tuning (ADR 0022) |
| 2026-12-04 | Phase 7: ClickHouse system-log retention (deploy/clickhouse/moooni.xml), short query-log entries for lookups; benchmark runs 7–8 on 6 vCPU (not passing) |
| 2026-12-04 | Phase 7 hardening: default-deny auth, security headers + CSP, log redaction, OpenAPI-driven security sweep; dependency upgrades pending |
| 2026-12-04 | Phase 7 hardening: nodemailer 10.6.3, effect override; pnpm audit clean |
| 2026-12-04 | Fix: a mass outage evaluated uptime alerts once per monitor (500 monitors → 85 s, beyond the 30 s dispatch target); evaluations now coalesce per project (`apps/worker/src/coalesce.ts`) → 1.9 s; test limit tightened to 30 s |
| 2026-12-04 | Phase 7: queue lease extension during long writes (ADR 0023) |
| 2026-12-04 | Phase 7: ingestion phase timings + event-loop delay metrics; profiling shows CPU starvation during backlog drain, not Redis; 2-min 10k ev/s runs from a drained queue pass |
| 2026-12-04 | GeoIP tested with a generated .mmdb (unit + end to end); S3 artifact store (ADR 0024), S3 contract run pending a test server |
| 2026-12-04 | Phase 7: OTLP/HTTP ingestion for logs and traces (ADR 0025) |
| 2026-12-04 | Phase 8: usage metering, organization quotas and suspension, admin organizations UI (ADR 0026); JSON bodies no longer type-coerced |
| 2026-12-04 | Phase 8: per-organization and per-project retention (ADR 0027) |
| 2026-12-04 | Phase 8: OpenID Connect single sign-on (ADR 0028) |
| 2026-12-04 | Phase 8: TOTP two-factor sign-in (ADR 0029) |
| 2026-12-04 | Phase 8: project-scoped access for members (ADR 0030); advanced access control item complete |
| 2026-12-04 | Phase 8: white-label branding (ADR 0031) |
| 2026-12-04 | Phase 8: usage reports and optional billing hook (ADR 0032) |
| 2026-12-04 | Phase 8: npm packages renamed to @moooni/*, release workflow, signed agent releases and install script prepared (ADR 0033); not yet published |
