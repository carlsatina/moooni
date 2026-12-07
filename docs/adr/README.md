# Architecture Decision Records

Format: Context → Decision → Consequences. Status: Proposed | Accepted | Superseded by NNNN.
New decisions get the next number; never rewrite an accepted ADR — supersede it.

| # | Title | Status |
|---|---|---|
| 0001 | Modular monolith with role-based entry points | Accepted |
| 0002 | Pluggable telemetry storage (PostgreSQL / ClickHouse) | Accepted |
| 0003 | Pluggable batch queue (PostgreSQL / Redis) | Accepted |
| 0004 | TypeBox as single source of truth for contracts | Accepted |
| 0005 | At-least-once delivery with idempotent writes | Accepted |
| 0006 | Cookie-free analytics via daily-salted visitor hash | Accepted |
| 0007 | pnpm workspaces without Turborepo | Accepted |
| 0008 | Run backend TypeScript natively on Node | Accepted |
| 0009 | Analytics storage: raw events + daily rollups, read as a hybrid | Accepted |
| 0010 | Error issues: grouping, storage and workflow | Accepted |
| 0011 | Source maps: upload-only artifacts, symbolicated in the worker before grouping | Accepted |
| 0012 | Log volume rollup (5-minute slots) maintained with each insert | Accepted |
| 0013 | Infrastructure metrics: typed samples, hourly rollups, registry in Prisma | Accepted |
| 0014 | Uptime checks: scheduler, SSRF guard, status history and SLA | Accepted |
| 0015 | Alerting: rule evaluation, incident grouping and notification delivery | Accepted |
| 0016 | Performance monitoring: transactions, spans and distributed traces | Accepted |
| 0017 | Application process metrics from the Node SDK | Accepted |
| 0018 | Redis queue: sorted sets and Lua, same contract as the PostgreSQL queue | Accepted |
| 0019 | ClickHouse telemetry stores | Accepted |
| 0020 | Incident correlation timeline (rule-based, correlated not causal) | Accepted |
| 0021 | Ingestion quotas shared across replicas in Redis | Accepted |
| 0022 | Fewer, larger ClickHouse writes: worker linger (async inserts rejected) | Accepted |
| 0023 | Queue lease extension during long writes | Accepted |
| 0024 | S3 artifact store | Accepted |
| 0025 | OTLP/HTTP ingestion (logs and traces) | Accepted (span events: exceptions now used, see 0041) |
| 0026 | Usage metering and organization limits | Accepted |
| 0027 | Per-organization and per-project retention | Accepted |
| 0028 | OpenID Connect single sign-on | Accepted |
| 0029 | TOTP two-factor sign-in | Accepted |
| 0030 | Project-scoped access for members | Accepted |
| 0031 | White-label branding | Accepted |
| 0032 | Usage reports and billing hook | Accepted |
| 0033 | npm packages, signed agent releases and the install script | Accepted (installer verification amended by 0035; cosign requirement superseded by 0048) |
| 0034 | Project website from the repository's markdown | Accepted |
| 0035 | Fixes from the 2026-12-05 security review | Accepted |
| 0036 | Dokploy profile with external PostgreSQL and Redis | Accepted |
| 0037 | Invitations and password reset by e-mail | Accepted |
| 0038 | Configurable overview dashboard | Accepted (layout storage superseded by 0039) |
| 0039 | Named dashboards and an organization default | Accepted |
| 0040 | API rate limits shared through Redis | Accepted |
| 0041 | OpenTelemetry exceptions become errors | Accepted |
| 0042 | Analytics → Sessions: individual visits | Accepted |
| 0043 | Issue workflow: resolve in next release, ignore until, merge | Accepted |
| 0044 | Issue ownership rules | Accepted |
| 0045 | Public status pages | Accepted |
| 0046 | Application metrics from OpenTelemetry | Accepted |
| 0047 | Managing super administrators in the app | Accepted |
| 0048 | The agent installer fetches a pinned cosign when none is installed | Accepted |
| 0049 | Issue list: substring search, bulk changes, bounded issue stats | Accepted |
| 0050 | Issue page: tags, periods, event navigation | Accepted |
| 0051 | Filtering an issue's events by tag | Accepted |
| 0052 | Performance views per application | Accepted |
| 0053 | Application metrics in the Node SDK | Accepted |
