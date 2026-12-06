# Backup and restore

## What to back up

| Data | Where | Needed for | How |
|---|---|---|---|
| **PostgreSQL** | `postgres-data` volume | Everything: users, organizations, projects, keys, alert rules, incidents, issues, settings; all telemetry in the lightweight profile | `pg_dump` (below) |
| **`MOOONI_ENCRYPTION_KEY`** | your `.env` / secret store | Notification channel secrets, two-factor secrets and uptime monitors' request headers in the database are encrypted with it | Store it apart from the database backups, in a password manager or secret store. **Without it, restored channel and TOTP secrets are unreadable.** |
| **ClickHouse** (production profile) | `clickhouse-data` volume | Telemetry: logs, errors, metrics, traces, analytics, uptime results | `BACKUP DATABASE` (below) |
| Source maps | `artifacts` volume, or the S3 bucket | De-minified stack traces for new errors | Optional: CI can upload them again for the releases you still need |
| Redis (production profile) | `redis-data` volume | Events accepted but not yet written (seconds of backlog) | Not backed up. Losing it loses at most the unprocessed backlog |
| `.env`, compose files, `deploy/` | the host | Recreating the stack | Keep them in version control or your configuration management (without secrets) |

**What a restore gives back:** the state at the time of the backup. Events ingested later are lost unless the senders
still have them buffered. The agent buffers on disk up to `MOOONI_BUFFER_MAX_MB`; the Node SDK keeps up to 5 000
events in memory; the browser SDK keeps a small backlog in `localStorage`.
Plan for about **a day of lost telemetry with daily backups**. Configuration changes (rules, members, keys) also
roll back to the backup time.

## PostgreSQL

```sh
# Production profile (use `docker compose` without -f for the lightweight profile; the service is the same).
C="docker compose -f docker-compose.production.yml"
$C exec -T postgres pg_dump -U moooni -Fc moooni > moooni-$(date +%F).dump
```

- `-Fc` is compressed and lets `pg_restore` select tables. The dump is consistent: it is one snapshot, taken while
  Moooni keeps running.
- Lightweight profile: telemetry tables are partitioned by day. To keep dumps small, exclude old partitions'
  data: `--exclude-table-data 'telemetry.logs_2026_11*'`.
- Run it from cron or a systemd timer, copy the file off the host (object storage, another site), and keep several
  generations. Check the size from time to time: a sudden drop means something is wrong.

## ClickHouse (production profile)

`deploy/clickhouse/moooni.xml` defines a `backups` disk on the `clickhouse-backups` volume (`/backups` in the
container):

```sh
$C exec clickhouse clickhouse-client -u moooni --password "$CLICKHOUSE_PASSWORD" \
  -q "BACKUP DATABASE moooni TO Disk('backups', 'moooni-$(date +%F).zip')"
# copy it off the host
docker run --rm -v moooni-prod_clickhouse-backups:/b -v "$PWD":/out alpine cp /b/moooni-$(date +%F).zip /out/
```

- `BACKUP` reads a consistent snapshot of each table while ClickHouse keeps running. Incremental backups:
  `… TO Disk('backups', 'moooni-<date>.zip') SETTINGS base_backup = Disk('backups', 'moooni-<previous>.zip')`.
- Delete old archives on the volume yourself; it is not cleaned up automatically.
- Retention still applies after a restore. Data older than the retention period is deleted at the next hourly run.

## Restore

Restore into a **stopped** application, so nothing writes while the data is replaced.

```sh
C="docker compose -f docker-compose.production.yml"
$C stop api ingestion worker
# PostgreSQL
$C exec -T postgres psql -U moooni -d postgres -c 'DROP DATABASE moooni WITH (FORCE)' -c 'CREATE DATABASE moooni'
$C exec -T postgres pg_restore -U moooni -d moooni --no-owner < moooni-YYYY-MM-DD.dump
# ClickHouse (put the archive on the clickhouse-backups volume first)
$C exec clickhouse clickhouse-client -u moooni --password "$CLICKHOUSE_PASSWORD" -q "DROP DATABASE moooni SYNC"
$C exec clickhouse clickhouse-client -u moooni --password "$CLICKHOUSE_PASSWORD" \
  -q "RESTORE DATABASE moooni FROM Disk('backups', 'moooni-YYYY-MM-DD.zip')"
# Same MOOONI_ENCRYPTION_KEY as when the backup was taken, then start. The API applies pending migrations first.
$C up -d
```

After a restore:

- Sessions in the backup may still be valid; sign-ins made after the backup are gone.
- API keys created after the backup no longer exist. Senders using them get 401 and must be given a new key.
- Usage counters restart from the backup. Billing reports already sent are not sent again.

**Disaster recovery on a new host:**
1. Install Docker and copy the compose files, `deploy/` and `.env` (same secrets and encryption key).
2. Point DNS at the new host.
3. Start only `postgres` and `clickhouse`, restore as above, then `up -d`.

## Dokploy

**Backups.** In Dokploy, open the PostgreSQL service → **Backups**, add a destination (an S3 or Cloudflare R2 bucket;
not the same server), and schedule a daily backup of the `moooni` database. Keep at least 7–14 backups. Store
`MOOONI_ENCRYPTION_KEY` (from the Moooni application's **Environment** tab) in a password manager as well.

**Restore drill (monthly, on your own computer; production is not touched).** Download the newest backup from the
bucket, then, in a checkout of this repository:

```sh
scripts/restore-drill.sh ~/Downloads/moooni-2026-12-06.sql.gz
```

It starts a throwaway PostgreSQL in Docker, restores the file (pg_dump custom format or plain SQL, gzipped or not:
the format is detected), and prints what came back: migrations, users, organizations, projects, keys, issues, events,
and the newest error and sign-in (which should be about the backup's time). It ends with `✓ Database restored.` and
removes the container.

To also sign in to the copy, build the version you run in production and pass the production encryption key (typed,
so it stays out of your shell history):

```sh
git checkout v0.1.2 && docker build -t moooni:drill .
read -rs MOOONI_ENCRYPTION_KEY && export MOOONI_ENCRYPTION_KEY
scripts/restore-drill.sh ~/Downloads/moooni-2026-12-06.sql.gz --app moooni:drill
```

Open `http://localhost:3999`, sign in with your production account, and check projects, issues and Settings →
notification channels (those are encrypted, so they only open with the right key). Only the API runs: no worker,
uptime checks or notifications are started, so the copy sends nothing. Press Enter to remove it.

**Real restore on the server** (for example after a bad migration or deleted data). This replaces the live database
with the backup:

1. Stop the Moooni application in Dokploy (**Stop**), so nothing writes while the data is replaced.
2. If your Dokploy version has a **Restore** action in the PostgreSQL service's Backups tab, use it with the chosen
   backup and go to step 4.
3. Otherwise, copy the backup file to the server and, over SSH (`<user>` is the PostgreSQL service's user):
   ```sh
   PG=$(docker ps -q --filter name=<postgres service app name>)
   docker exec "$PG" psql -U <user> -d postgres -c 'DROP DATABASE moooni WITH (FORCE)' -c 'CREATE DATABASE moooni'
   # custom-format dump (the file starts with PGDMP once unzipped):
   gunzip -c moooni-YYYY-MM-DD.sql.gz | docker exec -i "$PG" pg_restore -U <user> -d moooni --no-owner --no-acl
   # plain SQL instead:
   gunzip -c moooni-YYYY-MM-DD.sql.gz | docker exec -i "$PG" psql -U <user> -d moooni -v ON_ERROR_STOP=1
   ```
   Run `scripts/restore-drill.sh` on the same file first: if it works there, it works here.
4. Start Moooni again, with the same `MOOONI_ENCRYPTION_KEY`. It applies pending migrations on start.

"After a restore" (above) applies: data and settings go back to the backup's time.

## Test your backups

A backup only counts once it has been restored. Restore regularly (monthly) into a scratch database and start a
Moooni API on it:

```sh
$C exec -T postgres createdb -U moooni moooni_restore_test
$C exec -T postgres pg_restore -U moooni -d moooni_restore_test --no-owner < moooni-YYYY-MM-DD.dump
docker run --rm -d --name restore-test --network moooni-prod_backend -e NODE_ENV=production -e MOOONI_ROLES=api \
  -e DATABASE_URL="postgresql://moooni:$POSTGRES_PASSWORD@postgres:5432/moooni_restore_test" \
  -e MOOONI_ENCRYPTION_KEY="$MOOONI_ENCRYPTION_KEY" -e MIGRATE_ON_START=true moooni:latest
docker exec restore-test wget -qO- http://127.0.0.1:3000/ready     # {"status":"ready"}; then sign in through it
docker rm -f restore-test && $C exec -T postgres dropdb -U moooni moooni_restore_test
```

**Restore drill script (2026-12-06):** `scripts/restore-drill.sh` tested with a copy of a Moooni database as a
gzipped custom-format dump and as gzipped plain SQL: both restored into PostgreSQL 17, the counts matched the source,
and with `--app` a Moooni image built from the current code started on the copy (migrations applied, none pending)
and accepted a password sign-in. Not yet run on a real Dokploy backup file: do that first, it is the actual test.

**Last drill (2026-12-04, local production-profile copy):**
- PostgreSQL: dump, restore into a scratch database, and row counts compared equal (users, organizations, projects,
  keys, migrations). A Moooni API started on the restored database found no migrations pending and accepted the
  administrator's sign-in.
- ClickHouse: `BACKUP DATABASE` to the `backups` disk on a named volume, `DROP`, `RESTORE`, and the row counts
  matched.
- Not exercised: decrypting restored notification channel secrets (that copy had no channels), and a restore at
  production data volumes (time and size).
