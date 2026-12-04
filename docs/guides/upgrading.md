# Upgrading

## Versions

Releases are git tags `vX.Y.Z` ([releasing](releasing.md)). Until 1.0, a minor version (0.**Y**.0) may change
settings or behaviour; read the release notes and [ADRs](../adr/README.md) of the versions you skip. The SDKs and
the agent keep talking to older and newer servers within the same protocol version
([telemetry protocol](../protocol/telemetry-v1.md): the server accepts schema version N and N-1 and ignores unknown
fields).

## Procedure

1. **Back up** PostgreSQL, ClickHouse and keep the encryption key ([backup and restore](backup-restore.md)).
   Migrations only go forward; the backup is the way back.
2. Get the new version and build (or pull) the image:
   ```sh
   git fetch --tags && git checkout vX.Y.Z
   docker compose -f docker-compose.production.yml build api      # lightweight: docker compose build
   ```
3. Compare `.env.production.example` / `.env.example` with your `.env` for new settings
   ([configuration](configuration.md)).
4. Start it:
   ```sh
   docker compose -f docker-compose.production.yml up -d
   ```
   The API container applies the PostgreSQL and ClickHouse migrations before it reports healthy; ingestion and
   workers start after it. While containers are replaced, ingestion may answer `503` for a few seconds. Senders retry,
   and events already accepted stay in the queue.
5. Check: every container `(healthy)` in `docker compose ps`, System health shows the queue draining, and sign-in
   works.

Only the API runs migrations (`MIGRATE_ON_START=true` there). Large migrations hold the API's start until they finish;
the release notes say when an upgrade needs a longer window.

## Rollback

Code can be rolled back only to the version that matches the database schema:

1. Stop the application containers (`stop api ingestion worker`).
2. Restore the backup taken in step 1 (PostgreSQL and ClickHouse).
3. Check out and build the previous version, and start it.

Events accepted between the upgrade and the rollback are lost with the restore. An older version usually runs on a
newer schema for a short time (migrations add tables and columns), but this is not tested and not supported.

## Agent and SDKs

- Agent: rerun the install script; it replaces the binary atomically and keeps the configuration
  ([agent](agent.md)).
- SDKs: update `@moooni/node`, `@moooni/browser`, `@moooni/cli` like any npm dependency.
