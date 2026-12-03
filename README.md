# Moooni

Self-hosted, unified monitoring: application errors, web analytics, logs, infrastructure, uptime and alerting
in **one SDK, one agent, one dashboard**.

> **Status:** Phases 1–2 — organizations, users/roles, projects, API keys, the telemetry ingestion pipeline,
> structured log storage/search, and privacy-friendly website analytics (browser SDK, dashboard, goals, funnels) are working. See [`docs/PROGRESS.md`](docs/PROGRESS.md) for exactly
> what is done and what is next, and [`docs/PLAN.md`](docs/PLAN.md) for the full roadmap.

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
import Monitor from '@arshii/monitor';
Monitor.init({ endpoint: 'https://monitor.example.com', apiKey: 'mk_pub_...' });
Monitor.track('signup', { plan: 'pro' });
```
See [`docs/guides/website-analytics.md`](docs/guides/website-analytics.md).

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

The backend runs TypeScript directly on Node (no build step, [ADR 0008](docs/adr/0008-native-typescript-execution.md)).

## Layout
```
apps/        api (management API + process entry), ingestion, worker, web (Vue 3 dashboard)
packages/    telemetry-schema, shared, database (Prisma), queue, telemetry-storage, api-client, sdk-browser
docs/        PLAN, PROGRESS, ADRs, protocol, security, guides
tests/       integration, e2e, performance
```
Architecture: [`docs/PLAN.md`](docs/PLAN.md) · Decisions: [`docs/adr`](docs/adr) · Security: [`docs/security.md`](docs/security.md)
