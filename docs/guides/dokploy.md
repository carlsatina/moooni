# Deploy on Dokploy

This deploys Moooni as one container on a [Dokploy](https://dokploy.com) server that already runs PostgreSQL and
Redis as Dokploy database services. Moooni uses them instead of bringing its own; Dokploy's Traefik provides the
domain and the HTTPS certificate. The compose file is `docker-compose.dokploy.yml`.

The container runs everything: web app and API, event intake and the worker. Telemetry is stored in PostgreSQL and
the intake queue lives in Redis. That suits a small or medium installation. For heavy traffic, see
[production](production.md) (ClickHouse, separate replicated containers).

## Before you start

- **A domain** pointing at the Dokploy server (an `A`/`AAAA` record), for example `moooni.example.com`.
- **PostgreSQL** (tested on 17; older versions are not tested). Give Moooni **its own database**, because it creates the schemas
  `public`, `telemetry`, `ingest` and `moooni_meta` in it. Either create a new PostgreSQL service in Dokploy for
  Moooni, or add a database to the one you have, from its terminal in Dokploy:
  ```sh
  psql -U <user> -c 'CREATE DATABASE moooni'
  ```
  The user needs to own the database (or be able to create schemas and tables in it). No extensions are needed.
- **Redis** (tested on 7.4). It may be shared: Moooni's keys all start with `moooni:q:`. It must not evict keys, or
  queued events are lost when Redis is full. Check it in the Redis service's terminal:
  ```sh
  redis-cli -a <password> CONFIG GET maxmemory-policy     # must say noeviction (Redis's default)
  ```
- **Memory for the build.** Dokploy builds the image on the server (Node.js, the web app and the API), which needs
  a few GB of free memory; add swap if the build is killed.

## 1. Create the application

In your Dokploy project: **Create Service → Compose**. As the source, choose this repository (GitHub or Git) and
the branch to deploy; set **Compose Path** to `./docker-compose.dokploy.yml`.

## 2. Environment

In the application's **Environment** tab:

```sh
# Internal connection URLs: shown on each database service's page ("Internal Credentials").
DATABASE_URL=postgresql://<user>:<password>@<postgres internal host>:5432/moooni
REDIS_URL=redis://default:<password>@<redis internal host>:6379

MOOONI_ENCRYPTION_KEY=<output of: openssl rand -base64 32>
PUBLIC_URL=https://moooni.example.com

# Optional: creates the first administrator on the first start (otherwise you create it in the browser).
BOOTSTRAP_ADMIN_EMAIL=you@example.com
BOOTSTRAP_ADMIN_PASSWORD=<a long password>

```

Use the **internal** host names, not the external ports: the containers reach each other on Dokploy's network.
Keep a copy of `MOOONI_ENCRYPTION_KEY` outside the server, with your password manager: without it, the notification
channel secrets, two-factor secrets and monitor headers stored in the database cannot be read after a restore.

Every other setting (retention, single sign-on, uptime networks) is in the [configuration reference](configuration.md).

### E-mail (optional, for example Resend)

Moooni sends e-mail for invitations, "Forgot password?" links and alert channels of type e-mail. Any SMTP service
works. With [Resend](https://resend.com) (SMTP user `resend`, password an API key with sending access):

```sh
SMTP_URL=smtps://resend:<re_… API key>@smtp.resend.com:465
SMTP_FROM=Moooni <alerts@yourdomain.com>     # an address on a domain verified in Resend
```

To check it, invite yourself at a second address under **Members → Invite**, or add an e-mail channel under
**Alerts → Channels** and use **Send test**. Without `SMTP_URL`, invitations show the administrator a link to pass
on, the login page has no "Forgot password?", and e-mail channels fail with "SMTP is not configured"; Slack, Teams,
Discord, Telegram and webhook channels do not need it.

### Source maps on S3 or Cloudflare R2 (optional)

Uploaded source maps (the only files Moooni stores outside the database) go to the `moooni-data` volume by
default. To keep them in a bucket instead, so they survive the server and need no volume backup, create a bucket
and an API token that can read and write objects in it, then set:

```sh
ARTIFACTS_DRIVER=s3
ARTIFACTS_S3_BUCKET=moooni-artifacts
ARTIFACTS_S3_ACCESS_KEY_ID=<access key id>
ARTIFACTS_S3_SECRET_ACCESS_KEY=<secret access key>
# Cloudflare R2: the account's S3 endpoint and region "auto". Leave both out for AWS S3 (set its region instead).
ARTIFACTS_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
ARTIFACTS_S3_REGION=auto
```

In R2, the token is created under **R2 → Manage API tokens** with *Object Read & Write* on that bucket; the endpoint
is shown on the bucket's settings page. Source maps uploaded before the switch stay on the volume and are not moved:
upload them again from CI (see [source maps](source-maps.md)).

## 3. Domain

In the **Domains** tab, add a domain:

| Field | Value |
|---|---|
| Service name | `moooni` |
| Host | `moooni.example.com` (the same as `PUBLIC_URL`) |
| Path | `/` |
| Container port | `3000` |
| HTTPS | on, certificate provider Let's Encrypt |

## 4. Deploy

Click **Deploy**. The first start applies the database migrations; the container then reports healthy (it checks
`/ready`, which needs the database). Open `https://moooni.example.com`, and sign in, or create the first
administrator if you did not set `BOOTSTRAP_ADMIN_*`. Add your team under **Members → Invite**: there is no public
sign-up page, people join through an invitation.

Then work through the [production checklist](production-checklist.md), and connect your apps
([web app](web-app-integration.md), [SDKs](sdks.md), [servers](agent.md)).

## Backups

- **The database:** set up a backup for the `moooni` database in the PostgreSQL service's **Backups** tab, to an
  S3/R2 bucket. Test it monthly with `scripts/restore-drill.sh` on your own computer, and restore on the server as in
  [backup and restore → Dokploy](backup-restore.md#dokploy).
- **`MOOONI_ENCRYPTION_KEY`:** apart from the database backups (above).
- **Source maps** (the `moooni-data` volume, unless they are on S3/R2): optional, CI can upload them again.

Redis holds only events waiting to be written (normally for under a second); it does not need a backup.

## Upgrading

Read [upgrading](upgrading.md) first, then **Deploy** again: Dokploy rebuilds from the branch, and the new container
applies migrations on start. Deploy from a branch you move on purpose (for example one you reset to each release
tag) rather than `main`, so the server only changes when you choose.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Deploy fails with `set DATABASE_URL …` (or `REDIS_URL`, `MOOONI_ENCRYPTION_KEY`, `PUBLIC_URL`) | That variable is missing from the Environment tab. |
| Container restarts, log says `ECONNREFUSED` or `getaddrinfo ENOTFOUND` | Use the database's **internal** host and port, and check the service is running. |
| `password authentication failed` / `NOAUTH` | Wrong PostgreSQL user or password, or the Redis password is missing from `REDIS_URL`. |
| `permission denied for database` | The user cannot create schemas in that database: make it the owner (`ALTER DATABASE moooni OWNER TO <user>`). |
| Build killed, or "exit code 137" | Not enough memory to build: add swap, or build elsewhere and set `MOOONI_IMAGE` to a pushed image. |
| Signing in loops back to the login page | `PUBLIC_URL` must be the `https://` address you open; the session cookie is only sent over HTTPS. |
| 404 from Traefik, or "Bad Gateway" | Domain set on the wrong service or port: service `moooni`, port `3000`. |

## What has been tested

The compose file was run against a stand-in for a Dokploy server: a `dokploy-network`, PostgreSQL 17 and a
password-protected Redis 7.4 in separate containers, with Moooni in its own database next to another application's.
The container started healthy without published ports, applied the migrations, created the first administrator,
set the session cookie as `Secure`, and accepted events that were searchable two seconds later; the other database
was untouched. Dokploy itself (its Domains tab and Traefik) was not part of that test.
