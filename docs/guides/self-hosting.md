# Self-hosting Moooni

Phase 1 ships the **lightweight profile**: one Moooni container (API + ingestion + worker + dashboard) and PostgreSQL.
The production profile (separate ingestion/worker replicas, ClickHouse, Redis) arrives in Phase 7.

## Requirements
- Docker 23+ with Compose v2.
- Sizing (lightweight profile): 2 vCPU / 4 GB RAM handles ~1 000 events/s of logs (see `tests/performance/reports`).
  Disk: roughly 1 GB per 2–3 million log events (with indexes); multiply by retention days.

## Quick start
```bash
git clone <repo> moooni && cd moooni
cat > .env <<EOF2
POSTGRES_PASSWORD=$(openssl rand -hex 24)
MOOONI_ENCRYPTION_KEY=$(openssl rand -base64 32)
PUBLIC_URL=http://localhost:3000
EOF2
docker compose up -d --build
```
Open http://localhost:3000 and create the first administrator on the setup page
(or set `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` to create it on first start). That account is the
super administrator; make a second one under Platform → **Accounts** once others have accounts.

Migrations run automatically at container start (`MIGRATE_ON_START=true`), serialized with an advisory lock.
All settings are documented in [`.env.example`](../../.env.example).

## Behind a reverse proxy (Traefik)
Terminate TLS at the proxy and set:
```
COOKIE_SECURE=true
TRUST_PROXY=true
PUBLIC_URL=https://monitor.example.com
```
Example Traefik labels for the `moooni` service (remove its `ports:` mapping):
```yaml
labels:
  - traefik.enable=true
  - traefik.http.routers.moooni.rule=Host(`monitor.example.com`)
  - traefik.http.routers.moooni.entrypoints=websecure
  - traefik.http.routers.moooni.tls.certresolver=letsencrypt
  - traefik.http.services.moooni.loadbalancer.server.port=3000
```

## Dokploy
If your Dokploy server already runs PostgreSQL and Redis, use [Deploy on Dokploy](dokploy.md)
(`docker-compose.dokploy.yml`): Moooni alone, using those databases.

To run this profile (with its own PostgreSQL) on Dokploy instead:
1. Create a **Compose** application pointing at this repository, compose path `docker-compose.yml`.
2. In *Environment*, set `POSTGRES_PASSWORD`, `MOOONI_ENCRYPTION_KEY`, `PUBLIC_URL`, `COOKIE_SECURE=true`, `TRUST_PROXY=true`.
3. In *Domains*, add your domain for service `moooni`, port `3000`, HTTPS on. Dokploy configures Traefik.
4. Deploy. Health is reported through the container `HEALTHCHECK` (`/ready`).

## Health endpoints
- `GET /health` — process is up.
- `GET /ready` — database reachable (used by the container health check).
- Platform self-monitoring: **System health** page (super administrators) or `GET /api/v1/admin/system`.
- Monitor Moooni itself from outside (e.g. a second Moooni or any uptime checker hitting `/ready`), so you notice when the whole platform is down.

## Backups
Full procedure, restore drill and disaster recovery: [backup and restore](backup-restore.md). In short: everything lives in PostgreSQL, except uploaded source maps (the `moooni-data` volume, `ARTIFACTS_DIR`).
Back up the database **and** `MOOONI_ENCRYPTION_KEY`. Source maps are optional to back up: CI can upload them again
(`docker run --rm -v moooni_moooni-data:/data -v "$PWD":/b alpine tar czf /b/artifacts.tgz /data` if you want them).
```bash
# backup (compressed custom format)
docker compose exec -T postgres pg_dump -U moooni -Fc moooni > moooni-$(date +%F).dump
# restore into a fresh stack
docker compose up -d postgres
docker compose exec -T postgres pg_restore -U moooni -d moooni --clean --if-exists < moooni-YYYY-MM-DD.dump
docker compose up -d moooni
```
Telemetry tables are partitioned by day; if backups are too big, exclude old partitions with
`--exclude-table-data 'telemetry.logs_2026*'` and keep configuration + recent data.

## Upgrades and rollback
```bash
git pull && docker compose up -d --build     # migrations apply on start
```
Migrations are forward-only. **Before upgrading, take a backup.** To roll back: stop the stack, restore the
backup taken before the upgrade, check out the previous version and start it again.

## Monitoring servers and containers
Install the Moooni agent on each server with an **Agent** API key of the project the servers belong to:
see [`agents/infrastructure-go/README.md`](../../agents/infrastructure-go/README.md) (systemd unit, container image,
Docker socket proxy). Servers appear under **Infrastructure** after their first heartbeat and turn offline after three
missed intervals.

## Uptime checks and alerts
- Uptime checks run from the Moooni container. Private, loopback, link-local (cloud metadata) and other internal
  addresses are refused, also after redirects and DNS changes. To monitor internal services, allow their ranges
  explicitly: `UPTIME_ALLOW_CIDRS=10.20.0.0/16,192.168.1.10/32`. The same rule applies to webhook notification
  channels.
- Notification channels (Slack, Discord, Teams, Telegram, webhook, e-mail) are stored encrypted with
  `MOOONI_ENCRYPTION_KEY`; keep that key in your backups — without it, channels must be re-entered.
- E-mail channels need an SMTP server: `SMTP_URL=smtp://user:pass@smtp.example.com:587` (or `smtps://…:465`) and
  `SMTP_FROM="Moooni <alerts@example.com>"`.
- Notifications link to `PUBLIC_URL/incidents/<id>`, so set `PUBLIC_URL` to the address people use.
- Webhook channels with a secret send `X-Moooni-Signature: t=<unix>,v1=<hex>`; verify it as
  `HMAC-SHA256(secret, "<t>.<raw body>")` and reject old timestamps.

## Single sign-on (OpenID Connect)
Any OpenID Connect provider works (Keycloak, Okta, Microsoft Entra ID, Google, Authentik, Dex…). Register Moooni as a
confidential web client with redirect URI `<PUBLIC_URL>/api/v1/auth/oidc/callback`, then set `OIDC_ISSUER`,
`OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` (see `.env.example`). The login page then shows "Sign in with
`OIDC_DISPLAY_NAME`".

- A person signing in is matched by the identity they used before, else by **verified** e-mail address to an existing
  account (which is then linked). Unknown people are refused unless `OIDC_AUTO_CREATE_USERS=true`; new users then join
  `OIDC_DEFAULT_ORGANIZATION` (slug) with `OIDC_DEFAULT_ROLE`.
- `OIDC_ALLOWED_EMAIL_DOMAINS` limits who may sign in. Administrators can add members without a password; they sign
  in through the provider.
- `PASSWORD_LOGIN=false` turns password sign-in off for everyone except super administrators, who keep it as a
  break-glass path when the provider is down.
- Organization roles stay managed in Moooni (no group-to-role mapping yet). Signing out of Moooni does not sign you out
  of the provider.

## Two-factor sign-in
Users with a password can turn on an authenticator app in Settings → Two-factor sign-in (needs
`MOOONI_ENCRYPTION_KEY`). They get 10 single-use recovery codes. If someone loses both their device and their codes, a
super administrator resets it under Platform → Accounts (or `DELETE /api/v1/admin/users/<userId>/mfa`). SSO sign-ins rely on the identity
provider's own second factor.

## Branding (white-label)

Super administrators set the product name, primary color, logo, favicon, support link or e-mail and a login page
message under **Platform → Branding**. The brand appears on the login page from the first paint, in the app, in
authenticator apps (new setups), in e-mail and Discord notifications, and in the browser tab. Images: PNG, JPEG, WebP,
SVG or ICO up to 512 KiB. Other API replicas pick up a change within 10 seconds, the worker within a minute.
"Powered by Moooni" in the sidebar can be turned off. See ADR 0031.

## Usage reports and the billing hook

Organization members see the monthly report (by project and event type, CSV download) under **Settings → Usage**;
super administrators see every organization under **Admin → Usage by organization**. Months are UTC.

To feed a billing system, set `BILLING_WEBHOOK_URL` and `BILLING_WEBHOOK_SECRET` (at least 16 characters). One hour
after each month ends, the worker POSTs one `usage.monthly` JSON report per organization:

```json
{ "id": "…", "type": "usage.monthly", "version": 1, "createdAt": "2026-12-01T01:00:12.000Z",
  "period": { "month": "2026-11", "from": "2026-11-01", "to": "2026-11-30" },
  "organization": { "id": "…", "name": "Acme", "slug": "acme", "monthlyEventQuota": 1000000 },
  "usage": { "events": 72, "byEventType": { "LOG": 70, "ERROR": 2 },
             "projects": [{ "projectId": "…", "name": "Shop", "events": 70, "byEventType": { "LOG": 70 } }] } }
```

Verify `X-Moooni-Signature: t=<unix>,v1=<hex>`: compute HMAC-SHA256 of `<t>.<raw body>` with the secret, compare in
constant time, and reject old timestamps. `X-Moooni-Delivery` (= `id`) is the same on every retry: store it to ignore
duplicates. Answer 2xx to accept; anything else is retried (1 minute doubling to 6 hours, 20 attempts), after which the
delivery shows as failed on the Admin page, where it can be sent again. See ADR 0032.

## Retention
`RETENTION_LOGS_DAYS` (default 14), `RETENTION_ERRORS_DAYS` (30), `RETENTION_METRICS_DAYS` (raw infrastructure
samples, 7) and `RETENTION_METRICS_ROLLUP_DAYS` (hourly metric rollups, 90). An hourly job drops whole daily partitions older than this, so retention never
runs long `DELETE`s against ingestion.

These settings are the platform limit. Organizations (Settings → Data retention) and projects (project → Settings) can
set a **shorter** retention per data category (logs, errors, traces, metrics, analytics, uptime); a project's value
wins over its organization's. The hourly worker job then deletes the older raw data of those projects in small batches
(ClickHouse: lightweight deletes). Lowering a `RETENTION_*` setting caps every override; aggregated rollups (log volume,
hourly metrics, analytics daily, uptime daily, transaction rollups) follow the platform settings only (ADR 0027).
