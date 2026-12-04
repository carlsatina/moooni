# Production deployment (Docker Compose)

`docker-compose.production.yml` runs Moooni on one host with each role in its own containers:

| Service | Image | Role |
|---|---|---|
| `traefik` | traefik:v3.2 | TLS (Let's Encrypt), HTTP→HTTPS redirect, routing |
| `api` | moooni | Web UI + REST API; runs the database migrations on start (PostgreSQL and ClickHouse) |
| `ingestion` ×N | moooni | `/api/v1/ingest/*` only (Traefik routes that prefix here); stateless |
| `worker` ×N | moooni | Queue consumers, uptime checks, alerting, notifications, rollups, retention |
| `postgres` | postgres:17-alpine | Metadata (users, projects, issues, alert state) |
| `clickhouse` | clickhouse/clickhouse-server:24.8-alpine | Telemetry (ADR 0019) |
| `redis` | redis:7.4-alpine | Ingestion queue (ADR 0018); AOF `everysec`, `noeviction` |

Only Traefik publishes ports. The lightweight single-container profile (`docker-compose.yml`) is still the right
choice for small installs.

## Install

```sh
cp .env.production.example .env      # fill in the required values
docker compose -f docker-compose.production.yml build api
docker compose -f docker-compose.production.yml up -d
docker compose -f docker-compose.production.yml ps   # every app container reports (healthy)
```

Open `https://$MOOONI_DOMAIN` and create the first admin (or set `BOOTSTRAP_ADMIN_*`). The certificate is issued on
the first request; port 80 must be reachable from the internet for the HTTP challenge.

## Scaling

- `INGESTION_REPLICAS` and `WORKER_REPLICAS` (default 2 each), then `up -d` again. Traefik balances ingestion
  requests across replicas and only sends traffic to replicas whose `/ready` passes.
- Workers share the queue (leases with a visibility timeout). Uptime checks and notification deliveries are claimed
  with `FOR UPDATE SKIP LOCKED`; alert incidents are opened under an advisory lock per group; periodic housekeeping
  (retention, rollups) runs on one worker at a time (a PostgreSQL advisory lock per job), so adding workers never
  duplicates work.
- `DB_POOL_MAX` is per container: keep `(1 + ingestion + workers) × DB_POOL_MAX` below PostgreSQL's
  `max_connections` (100 by default).

## Health

Day-to-day operation, alerts worth setting and common situations: [operations runbook](operations.md).

- api `:3000/ready`, ingestion `:3001/ready`, worker `:3002/ready` (database reachable). The image healthcheck picks the
  port from `MOOONI_ROLES`.
- Queue backlog and dead letters: Settings → System (platform metrics), or
  `redis-cli -a … get '{moooni:q:}events'` / `llen '{moooni:q:}dead'`.

## Upgrades

Back up, then `docker compose -f docker-compose.production.yml build api && docker compose -f docker-compose.production.yml up -d`.
The api container migrates first; ingestion and workers start once it is healthy. Ingestion answers 503 while
stopping, and clients retry. Details and rollback: [upgrading](upgrading.md).

## Backups

PostgreSQL (`pg_dump`), ClickHouse (`BACKUP DATABASE … TO Disk('backups', …)`, the `clickhouse-backups` volume) and
the encryption key: see [backup and restore](backup-restore.md), including restore and the restore drill. Redis holds
only in-flight events; losing it loses at most the unprocessed backlog.

## Disk space

Watch free disk space on the host: ClickHouse merges, the Redis append-only file and PostgreSQL WAL all need headroom.
If the disk fills up, Redis may stop with *Bad file format reading the append only file*: the last write was cut off.
Repair it (drops only the damaged tail, at most the last second of queued events) and start Redis again:

```sh
docker compose -f docker-compose.production.yml stop redis
docker run --rm -v moooni-prod_redis-data:/data redis:7.4-alpine \
  sh -c 'echo y | redis-check-aof --fix /data/appendonlydir/appendonly.aof.manifest'
docker compose -f docker-compose.production.yml start redis
```

## Notes

- ClickHouse keeps its own log tables 3–7 days at warning level (`deploy/clickhouse/moooni.xml`); without it they grow by GBs per hour under load.
- Traefik reads the Docker socket (read-only). For stricter setups put a socket proxy in front of it.
- Source maps are stored on the shared `artifacts` volume (api writes, workers read): one host only. Multi-host
  deployments use S3 or an S3-compatible store (`ARTIFACTS_DRIVER=s3`, [configuration](configuration.md)).
- Per-key ingestion quotas are shared by all ingestion replicas (token buckets in Redis, ADR 0021).
