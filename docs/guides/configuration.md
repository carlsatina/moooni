# Configuration reference

Every Moooni process (API, ingestion, worker; one image) is configured with environment variables, read once at
start (`packages/shared/src/config.ts`). Invalid values stop the process with an error naming the variable.
`.env.example` (lightweight profile) and `.env.production.example` (production profile) are starting points.
`tests/docs/docs.test.ts` fails when a variable the code reads is missing here or in `.env.example`.

Booleans accept `true`, `1` or `yes` (anything else is false). Durations are in milliseconds unless the name says
otherwise.

## Core

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | `production` turns on secure cookies, `info` logging and requires `MOOONI_ENCRYPTION_KEY`. |
| `MOOONI_ROLES` | `api,ingestion,worker` | Roles this process runs. The lightweight profile runs all three in one container; the production profile one per container. |
| `HOST` | `0.0.0.0` | Listen address. |
| `PORT` | `3000` | API (and web app) port; also ingestion when `api` and `ingestion` share a process. |
| `INGESTION_PORT` | `3001` | Port of an ingestion process that runs without `api`. |
| `WORKER_HEALTH_PORT` | `3002` | `/health` and `/ready` of a worker-only process. |
| `LOG_LEVEL` | `info` in production, else `debug` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`. Logs are JSON on stdout. |
| `PUBLIC_URL` | `http://localhost:3000` | External URL of the installation: links in notifications, SSO redirect URI, install commands. |
| `TRUST_PROXY` | `false` | Take the client IP from `X-Forwarded-For`. Set it behind Traefik or another reverse proxy, never when exposed directly. |
| `WEB_DIST_DIR` | – | Built web app to serve from the API (the image sets `/app/apps/web/dist`). |

## Database

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | **required** | PostgreSQL 17 connection string. Holds all metadata, and the telemetry in the PostgreSQL storage profile. |
| `DB_POOL_MAX` | `10` | Connections per process. Keep `processes × DB_POOL_MAX` below the server's `max_connections`. |
| `MIGRATE_ON_START` | `false` | Apply database migrations (PostgreSQL and ClickHouse) at start. Set it on the API only (both compose files do). |

## Security and sessions

| Variable | Default | Description |
|---|---|---|
| `MOOONI_ENCRYPTION_KEY` | – (**required in production**) | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts notification channel secrets, TOTP secrets and uptime monitors' request headers and bodies. Back it up with the database; it cannot be changed later without losing those secrets. |
| `COOKIE_SECURE` | `true` in production | Session cookie only over HTTPS. |
| `SESSION_TTL_HOURS` | `168` | Lifetime of a sign-in session. |
| `BOOTSTRAP_ADMIN_EMAIL` | – | With the next three: creates the first super administrator and organization at start when no user exists (instead of the setup page). |
| `BOOTSTRAP_ADMIN_PASSWORD` | – | At least 12 characters. Remove it from the environment after the first start. |
| `BOOTSTRAP_ADMIN_NAME` | `Administrator` | |
| `BOOTSTRAP_ORG_NAME` | `Default` | |

## Single sign-on (OpenID Connect, ADR 0028)

| Variable | Default | Description |
|---|---|---|
| `OIDC_ISSUER` | – | Issuer URL; turns SSO on. Register `<PUBLIC_URL>/api/v1/auth/oidc/callback` as redirect URI at the provider. |
| `OIDC_CLIENT_ID` | – | Required with `OIDC_ISSUER`. |
| `OIDC_CLIENT_SECRET` | – | Confidential clients; omit for public clients (PKCE only). |
| `OIDC_DISPLAY_NAME` | `Single sign-on` | Button text on the login page. |
| `OIDC_SCOPES` | `openid email profile` | |
| `OIDC_ALLOWED_EMAIL_DOMAINS` | – | Comma-separated; empty allows any domain. |
| `OIDC_AUTO_CREATE_USERS` | `false` | Create accounts on first sign-in (otherwise an administrator adds people first). |
| `OIDC_DEFAULT_ORGANIZATION` | – | Organization slug that new SSO users join. |
| `OIDC_DEFAULT_ROLE` | `VIEWER` | `ADMIN`, `DEVELOPER`, `OPERATOR` or `VIEWER`. |
| `OIDC_REQUIRE_VERIFIED_EMAIL` | `true` | Link to an existing account only when the provider marks the e-mail as verified. |
| `OIDC_ALLOW_INSECURE_HTTP` | `false` | Allow an `http://` issuer. Development only. |
| `PASSWORD_LOGIN` | `true` | `false`: only super administrators may sign in with a password (break-glass); everyone else uses SSO. |

## Ingestion

| Variable | Default | Description |
|---|---|---|
| `INGEST_MAX_QUEUE_EVENTS` | `500000` | Queue backlog at which ingestion answers 429 (errors and uptime get 20 % more room). Production compose: `1000000`. |
| `INGEST_KEY_CACHE_TTL_MS` | `30000` | How long resolved ingestion keys and organization limits are cached; revocations and limit changes apply within this time. |

## Queue (ADR 0003, 0018)

| Variable | Default | Description |
|---|---|---|
| `QUEUE_DRIVER` | `pg` | `pg`: queue table in PostgreSQL (lightweight). `redis`: Redis streams (production, several replicas). |
| `REDIS_URL` | – | Required for `QUEUE_DRIVER=redis`. Enable AOF persistence and `noeviction` on that Redis. Also used for rate limits shared by all replicas: ingestion quotas and the API's sign-in, two-factor, password-reset, invitation, SSO and test limits (ADR 0040). |
| `QUEUE_PREFIX` | `moooni:q:` | Key prefix, to share one Redis between installations. |

## Telemetry storage (ADR 0002, 0019)

| Variable | Default | Description |
|---|---|---|
| `STORAGE_DRIVER` | `pg` | `pg` or `clickhouse` (logs, errors, metrics, traces, analytics, uptime results in ClickHouse; metadata stays in PostgreSQL). |
| `CLICKHOUSE_URL` | – | Required for `clickhouse`: `http://user:password@host:8123/database`. |

## Workers

| Variable | Default | Description |
|---|---|---|
| `WORKER_CONCURRENCY` | `2` | Batches processed in parallel per worker process. |
| `WORKER_BATCH_JOBS` | `20` | Queue jobs per batch (production profile: `100`, fewer and larger ClickHouse writes). |
| `WORKER_LINGER_MS` | `0` | Wait up to this long to fill a batch when the queue is short (production profile: `500`). |
| `WORKER_POLL_INTERVAL_MS` | `250` | Idle polling interval (PostgreSQL queue). |
| `WORKER_MAX_ATTEMPTS` | `8` | Attempts before a job goes to the dead-letter queue. |

## Retention (days)

Platform maximums; organizations and projects can only shorten them (ADR 0027).

| Variable | Default | Data |
|---|---|---|
| `RETENTION_LOGS_DAYS` | `14` | Log events |
| `RETENTION_ERRORS_DAYS` | `30` | Error occurrences; issues not seen for this long are deleted too |
| `RETENTION_METRICS_DAYS` | `7` | Raw infrastructure samples |
| `RETENTION_METRICS_ROLLUP_DAYS` | `90` | Hourly infrastructure rollups |
| `RETENTION_UPTIME_DAYS` | `30` | Individual uptime checks |
| `RETENTION_UPTIME_ROLLUP_DAYS` | `400` | Daily uptime figures and status history (SLA reports) |
| `RETENTION_TRACES_DAYS` | `7` | Raw transactions and spans |
| `RETENTION_TRACES_ROLLUP_DAYS` | `90` | Hourly latency histograms |
| `RETENTION_ANALYTICS_DAYS` | `90` | Raw page views and custom events |
| `RETENTION_ANALYTICS_ROLLUP_DAYS` | `365` | Daily analytics rollups |
| `RETENTION_PLATFORM_METRICS_DAYS` | `7` | Moooni's own metrics (System health page) |

| Variable | Default | Description |
|---|---|---|
| `TRACES_MAX_NAMES_PER_PROJECT` | `1000` | Distinct transaction names per project; later names count as `<other>`. |

## Source maps (artifacts)

| Variable | Default | Description |
|---|---|---|
| `ARTIFACTS_DRIVER` | `fs` | `fs`: a directory shared by API and workers (one host). `s3`: S3 or S3-compatible storage (several hosts). |
| `ARTIFACTS_DIR` | `./data/artifacts` | Directory for `fs` (the image uses a volume at `/data/artifacts`). |
| `SOURCEMAP_MAX_BYTES` | `52428800` | Largest accepted source map. |
| `ARTIFACTS_S3_BUCKET` | – | Bucket for `s3`. |
| `ARTIFACTS_S3_REGION` | `us-east-1` | |
| `ARTIFACTS_S3_ENDPOINT` | – | S3-compatible endpoint; omit for AWS. |
| `ARTIFACTS_S3_FORCE_PATH_STYLE` | – | Path-style URLs (MinIO and most S3-compatible stores). |
| `ARTIFACTS_S3_ACCESS_KEY_ID` | – | Omit both keys to use the AWS default credential chain (instance role, environment). |
| `ARTIFACTS_S3_SECRET_ACCESS_KEY` | – | |
| `ARTIFACTS_S3_PREFIX` | – | Key prefix inside the bucket. |

## Website analytics

| Variable | Default | Description |
|---|---|---|
| `GEOIP_DB_PATH` | – | Local country database (MaxMind GeoLite2-Country or DB-IP `.mmdb`) for visitor countries. No external lookups are made. |

## Uptime checks

| Variable | Default | Description |
|---|---|---|
| `UPTIME_ALLOW_CIDRS` | – | Internal ranges that uptime checks and webhook channels may reach, e.g. `10.20.0.0/16,192.168.5.10/32`. Private, loopback and link-local addresses are refused otherwise (SSRF protection). |
| `UPTIME_CONCURRENCY` | `50` | Checks running at once per worker. |
| `UPTIME_ORG_CONCURRENCY` | `10` | Of those, at most this many for one organization. |

## Notifications

| Variable | Default | Description |
|---|---|---|
| `SMTP_URL` | – | `smtp://user:pass@host:587` or `smtps://user:pass@host:465` (Resend: `smtps://resend:<API key>@smtp.resend.com:465`). Used for alert e-mails, invitations and "Forgot password?". Without it, e-mail channels fail with "SMTP is not configured", invitations give the administrator a link to pass on, and the login page offers no password reset. |
| `SMTP_FROM` | – | Sender, e.g. `Acme Monitoring <alerts@acme.com>`. Unset: `<product name from Branding> <noreply@localhost>` (set a real address so mail is not rejected as spam). |

## Billing hook (ADR 0032)

| Variable | Default | Description |
|---|---|---|
| `BILLING_WEBHOOK_URL` | – | Turns the hook on: each organization's monthly usage is POSTed here one hour after every UTC month ends. |
| `BILLING_WEBHOOK_SECRET` | – | At least 16 characters; required with the URL. Signs every request (`X-Moooni-Signature`). |

## Production compose only

Read by `docker-compose.production.yml`, not by Moooni itself (see `.env.production.example`):
`MOOONI_DOMAIN`, `ACME_EMAIL`, `POSTGRES_PASSWORD`, `CLICKHOUSE_PASSWORD`, `REDIS_PASSWORD`, `REDIS_MAXMEMORY`,
`MOOONI_IMAGE`, `INGESTION_REPLICAS`, `WORKER_REPLICAS`, `HTTP_PORT`, `HTTPS_PORT`.

## Agent

The infrastructure agent has its own settings (`MOOONI_URL`, `MOOONI_API_KEY`, …): see
[the agent guide](agent.md).
