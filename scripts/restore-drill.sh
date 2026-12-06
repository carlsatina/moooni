#!/usr/bin/env bash
# Restore drill: load a PostgreSQL backup of Moooni into a throwaway container, check what came back and, optionally,
# start Moooni on it so you can sign in. Never touches the server the backup came from.
#
#   scripts/restore-drill.sh <backup file> [--app <moooni image>] [--keep]
#
# The backup may be a pg_dump custom-format file (-Fc, what Dokploy and docs/guides/backup-restore.md make) or plain
# SQL, either one optionally gzipped (.gz). Download it first (from your S3/R2 bucket, or copy it off the server).
#
#   --app <image>  also start that Moooni image on the restored database (MOOONI_ENCRYPTION_KEY must be set to the
#                  production key, so encrypted settings can be read) and wait until it is ready; sign in at the URL
#                  printed. Pending migrations are applied to the copy, which also tests the upgrade.
#   --keep         leave the containers running (default: removed at the end; the app is kept until you press Enter).
#
# Environment: PG_IMAGE (default postgres:17-alpine; use the server's major version or newer), DRILL_PORT (3999).
set -euo pipefail

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }
[[ $# -ge 1 ]] || usage 1
[[ $1 == -h || $1 == --help ]] && usage 0

file=$1; shift
app=''; keep=0
while [[ $# -gt 0 ]]; do
  case $1 in
    --app) app=${2:?--app needs an image}; shift 2 ;;
    --keep) keep=1; shift ;;
    *) echo "unknown option: $1" >&2; usage 1 ;;
  esac
done
[[ -f $file ]] || { echo "no such file: $file" >&2; exit 1; }
if [[ -n $app && -z ${MOOONI_ENCRYPTION_KEY:-} ]]; then
  echo "--app needs MOOONI_ENCRYPTION_KEY (the production key) in the environment" >&2; exit 1
fi

PG_IMAGE=${PG_IMAGE:-postgres:17-alpine}
PORT=${DRILL_PORT:-3999}
DB=moooni-restore-drill
APP=moooni-restore-drill-app
PASS=drill-$RANDOM$RANDOM
work=$(mktemp -d)

cleanup() {
  if [[ $keep == 0 ]]; then docker rm -f "$APP" "$DB" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

# 1. What kind of file is it?
src=$file
if [[ $(head -c 2 "$file" | od -An -tx1 | tr -d ' \n') == 1f8b ]]; then
  echo "• gzipped: unpacking"
  gunzip -c "$file" > "$work/backup"
  src=$work/backup
fi
if [[ $(head -c 5 "$src") == PGDMP ]]; then format=custom; else format=sql; fi
echo "• format: $format ($(du -h "$src" | cut -f1))"

# 2. A throwaway PostgreSQL (the app, if any, shares its network, so both ports are published here).
docker rm -f "$APP" "$DB" >/dev/null 2>&1 || true
docker run -d --name "$DB" -e POSTGRES_USER=moooni -e POSTGRES_PASSWORD="$PASS" -e POSTGRES_DB=postgres \
  -p "127.0.0.1:$PORT:3000" "$PG_IMAGE" >/dev/null
for _ in $(seq 60); do docker exec "$DB" pg_isready -U moooni -q 2>/dev/null && break; sleep 1; done
sleep 2 # the image restarts the server once after initialization
for _ in $(seq 30); do docker exec "$DB" psql -U moooni -d postgres -qtAc 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
docker exec "$DB" createdb -U moooni moooni
docker cp "$src" "$DB:/tmp/backup" >/dev/null

# 3. Restore. Owners and grants of the source server are left out (its roles do not exist here).
echo "• restoring into $PG_IMAGE …"
start=$(date +%s)
if [[ $format == custom ]]; then
  docker exec "$DB" pg_restore -U moooni -d moooni --no-owner --no-acl --exit-on-error /tmp/backup
else
  docker exec "$DB" psql -U moooni -d moooni -q -v ON_ERROR_STOP=1 -f /tmp/backup >/dev/null
fi
echo "• restored in $(( $(date +%s) - start ))s"

# 4. What came back.
q() { docker exec "$DB" psql -U moooni -d moooni -qtAc "$1"; }
count() { q "SELECT CASE WHEN to_regclass('$1') IS NULL THEN 'missing' ELSE (SELECT count(*)::text FROM $1) END"; }
echo
echo "Database size:        $(q "SELECT pg_size_pretty(pg_database_size('moooni'))")"
echo "Migrations applied:   $(q "SELECT count(*) || ', latest ' || max(migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL")"
for t in users organizations projects api_keys alert_rules notification_channels; do
  printf '%-28s %s\n' "$t:" "$(count "public.$t")"
done
for t in issues error_events logs analytics_events; do
  printf '%-28s %s\n' "telemetry.$t:" "$(count "telemetry.$t")"
done
echo "Newest error event:   $(q "SELECT CASE WHEN to_regclass('telemetry.error_events') IS NULL THEN '-' ELSE (SELECT coalesce(max(ts)::text, 'none') FROM telemetry.error_events) END")"
echo "Newest sign-in:       $(q "SELECT coalesce(max(created_at)::text, 'none') FROM public.sessions")"
echo
users=$(count public.users)
if [[ $users == missing || $users == 0 ]]; then
  echo "✗ No users in the restored database: this backup is empty or not a Moooni database." >&2
  exit 1
fi
echo "✓ Database restored."

# 5. Optionally, Moooni itself on the copy.
if [[ -n $app ]]; then
  echo "• starting $app on the copy …"
  docker run -d --name "$APP" --network "container:$DB" \
    -e NODE_ENV=production -e MOOONI_ROLES=api -e PORT=3000 \
    -e DATABASE_URL="postgresql://moooni:$PASS@127.0.0.1:5432/moooni" \
    -e MOOONI_ENCRYPTION_KEY="$MOOONI_ENCRYPTION_KEY" -e MIGRATE_ON_START=true \
    -e PUBLIC_URL="http://localhost:$PORT" -e COOKIE_SECURE=false -e QUEUE_DRIVER=pg -e STORAGE_DRIVER=pg "$app" >/dev/null
  ready=''
  for _ in $(seq 90); do
    if curl -fsS "http://127.0.0.1:$PORT/ready" >/dev/null 2>&1; then ready=1; break; fi
    if [[ $(docker inspect -f '{{.State.Running}}' "$APP" 2>/dev/null) != true ]]; then break; fi
    sleep 1
  done
  if [[ -z $ready ]]; then
    echo "✗ Moooni did not become ready on the copy. Its log:" >&2
    docker logs --tail 40 "$APP" >&2
    exit 1
  fi
  echo "✓ Moooni is running on the copy: http://localhost:$PORT (sign in with a production account)."
  echo "  Check projects, issues and Settings → notification channels (they need the encryption key)."
  echo "  Nothing is sent from it: the worker and uptime checks are not started."
  if [[ $keep == 0 ]]; then read -r -p "Press Enter to remove the copy… " _; fi
fi
[[ $keep == 1 ]] && echo "Kept: docker rm -f $APP $DB   (database: postgresql://moooni:$PASS@127.0.0.1:5432 inside $DB)"
exit 0
