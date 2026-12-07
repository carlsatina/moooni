<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/wordmark-dark.png" />
    <img src="docs/assets/wordmark.png" alt="Moooni" height="72" />
  </picture>
</h1>

Self-hosted, unified monitoring: application errors, web analytics, logs, infrastructure, uptime and alerting
in **one SDK, one agent, one dashboard**.

> **Status:** Phases 1–8 implemented: errors and issues, logs, website analytics, infrastructure agent, uptime,
> alerting and incidents, performance tracing, the ClickHouse/Redis production profile, and multi-tenant features
> (quotas, retention, SSO, two-factor sign-in, project access, white-label, usage reports), plus OpenTelemetry (OTLP/HTTP)
> ingestion of errors, logs, traces and metrics. Open items (such as benchmarks on dedicated hardware) are listed in
> [`docs/PROGRESS.md`](docs/PROGRESS.md).

**Documentation:** [`docs/README.md`](docs/README.md): deployment, configuration, operations, backups, SDKs, API.

## Run it
```bash
cat > .env <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 24)
MOOONI_ENCRYPTION_KEY=$(openssl rand -base64 32)
EOF
docker compose up -d --build
open http://localhost:3000        # create the first administrator
```
Full guide (TLS, Traefik, Dokploy, backups, upgrades): [`docs/guides/self-hosting.md`](docs/guides/self-hosting.md).

## Send your first logs
Create a project → *Ingestion keys* → *New key*, then:
```bash
curl -X POST http://localhost:3000/api/v1/ingest/logs \
  -H "Authorization: Bearer mk_srv_..." -H "Content-Type: application/json" \
  -d '{"events":[{"event_type":"LOG","severity":"ERROR","service":"checkout","data":{"message":"Payment failed"}}]}'
```
## Add website analytics
Create a *Website* application and a *Browser* ingestion key, then:
```ts
import Monitor from '@moooni/browser';
Monitor.init({ endpoint: 'https://monitor.example.com', apiKey: 'mk_pub_...' });
Monitor.track('signup', { plan: 'pro' });
```
See [`docs/guides/website-analytics.md`](docs/guides/website-analytics.md).

## Other backends (ASP.NET, Java, Python, Go…)
Point any OpenTelemetry SDK at `https://monitor.example.com/api/v1/ingest/otlp` with a server key: exceptions become
issues, and traces, logs and metrics show up in Performance, Logs and Metrics. See
[`docs/guides/opentelemetry.md`](docs/guides/opentelemetry.md).

Protocol reference: [`docs/protocol/telemetry-v1.md`](docs/protocol/telemetry-v1.md). REST API docs: `/api/docs` on your instance.

## Development
Requirements: Node 26 (see `.nvmrc`), pnpm 11, PostgreSQL 16+, k6 (benchmarks only).

```bash
pnpm install
cp .env.example .env            # then set DATABASE_URL to your local database, NODE_ENV=development
pnpm db:migrate
pnpm --filter @moooni/api dev   # API + ingestion + worker on :3000
pnpm --filter @moooni/web dev   # dashboard on :5173 (proxies /api to :3000)
```

| Command | What it does |
|---|---|
| `pnpm lint` | ESLint + package boundary rules (dependency-cruiser) |
| `pnpm typecheck` | `tsc` for every package, `vue-tsc` for the dashboard |
| `pnpm test` | unit + integration tests (`TEST_DATABASE_URL`, default `postgresql://localhost:5432/moooni_test`) |
| `pnpm test:e2e` | builds the dashboard and runs Playwright (`E2E_DATABASE_URL`) |
| `pnpm bench:ingest` | reproducible k6 ingestion benchmark with a worker crash mid-run |
| `pnpm bench:analytics` | analytics dashboard query benchmark on generated page views (default 10 M) |
| `pnpm openapi:generate` | regenerates `docs/openapi.json` and the typed client in `packages/api-client` |
| `pnpm --filter @moooni/site dev` | project website (landing page + these docs) on http://localhost:5173; `build` for static files ([ADR 0034](docs/adr/0034-project-website.md)) |

The backend runs TypeScript directly on Node (no build step, [ADR 0008](docs/adr/0008-native-typescript-execution.md)).

## Layout
```
apps/        api (management API + process entry), ingestion, worker, web (Vue 3 dashboard)
packages/    telemetry-schema, shared, database (Prisma), queue, telemetry-storage, api-client, sdk-browser
docs/        PLAN, PROGRESS, ADRs, protocol, security, guides
tests/       integration, e2e, performance
```
Documentation: [`docs/README.md`](docs/README.md) · Architecture: [`docs/PLAN.md`](docs/PLAN.md) · Decisions: [`docs/adr`](docs/adr) · Security: [`docs/security.md`](docs/security.md)
