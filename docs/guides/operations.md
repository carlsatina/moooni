# Operations runbook

For people who run a Moooni installation day to day. Deployment: [production](production.md) or
[self-hosting](self-hosting.md); settings: [configuration](configuration.md); data safety:
[backup and restore](backup-restore.md).

## Health and what to watch

| Check | Healthy | Where |
|---|---|---|
| `GET /ready` on each process | `{"status":"ready"}` (PostgreSQL reachable) | API `:3000`, ingestion `:3001`, worker `:3002`; the container health check uses it |
| Queue backlog | Near zero, oldest pending event seconds old | Admin → System health (`queue`), `GET /api/v1/admin/system` |
| Dead letters | 0, not growing | System health (`deadLetterJobs`) |
| Worker lag (`worker.lag_ms`) | Seconds | System health charts |
| Ingestion results | Mostly `ingest.events.accepted`; few `rejected`, `rate_limited`, `dropped_overload` | System health charts |
| Disk space | ≥ 25 % free on the data volumes | Host monitoring |
| Certificate | Renews 30 days before expiry (Traefik) | `curl -vI https://$MOOONI_DOMAIN` |

**Watch Moooni from outside.** Point an uptime check at `https://<domain>/ready` from something that does not run
on the same host, for example a second Moooni or any external checker. When the whole installation is down, it
cannot alert you about itself.

Worth alerting on with that external system, or with host monitoring:
- `/ready` failing for 2 minutes.
- Queue backlog older than 5 minutes.
- Dead letters above 0.
- Disk above 80 %.
- Ingestion 5xx above 1 % of requests.

## Logs

Every process logs JSON lines to stdout (`docker compose logs -f api worker ingestion`):
- Each line carries `level` (30 info, 40 warn, 50 error, 60 fatal), `msg` and a request id (`reqId`, also returned to
  clients as `X-Request-Id`).
- Secrets, cookies, authorization headers and credential query parameters are never logged.
- Raise the detail temporarily with `LOG_LEVEL=debug` and recreate the container.
- To trace one failing request, search the logs for its request id.

## Common situations

### Ingestion answers 429
- `RATE_LIMITED`: one key sends faster than its per-key limit. Raise the limit on the key, or have the sender batch
  more.
- `QUOTA_EXCEEDED`: the organization's monthly quota is used up (Admin → Organizations). Raise the quota, or wait for
  the next UTC month.
- Queue full (`INGEST_MAX_QUEUE_EVENTS` reached): workers are not keeping up. See the next section.

Senders back off and retry. Nothing is lost while they still hold the events.

### Backlog growing, workers behind
1. Check the workers are running and healthy: `docker compose ps`, and look for errors in their logs.
2. Check the storage behind them. ClickHouse must be up (`SELECT 1`) and its disk not full. PostgreSQL must not be
   out of connections (`too many clients`).
3. Add workers (`WORKER_REPLICAS`) when CPU is the limit. With ClickHouse, larger batches help:
   `WORKER_BATCH_JOBS=100`, `WORKER_LINGER_MS=500`.
4. The backlog drains by itself once the cause is fixed. Ingestion keeps accepting until the queue limit.

### Dead letters
A job that fails `WORKER_MAX_ATTEMPTS` times (default 8) is set aside instead of blocking the queue. Usually the cause
is a storage outage longer than the retries, or a bug with one kind of event.
- Inspect them:
  - PostgreSQL queue: `SELECT kind, event_count, attempts, last_error, failed_at FROM ingest.dead_letter ORDER BY failed_at DESC LIMIT 20`.
  - Redis queue: `redis-cli -a "$REDIS_PASSWORD" lrange '{moooni:q:}dead' 0 5`.
- There is no replay tool yet. Fix the cause; the events in dead letters are not stored. Report recurring
  `last_error` values as bugs.

### Disk full
- ClickHouse, Redis (append-only file) and PostgreSQL (WAL) all stop writing.
- Free space, or shorten retention (`RETENTION_*`, or per organization). Data past retention is deleted within an
  hour.
- Redis that stopped mid-write may need its append-only file repaired: see [production](production.md#disk-space).

### PostgreSQL connections exhausted
Each process opens up to `DB_POOL_MAX` connections. With `n` containers, keep `n × DB_POOL_MAX` below `max_connections`
(100 by default). Lower `DB_POOL_MAX`, or raise `max_connections` (PostgreSQL `-c max_connections=200`).

### Notifications not arriving
- Alerts → notification channels → **Test** shows the channel's error.
- Incident details list every delivery and its last error.
- E-mail needs `SMTP_URL`.
- Webhooks to internal addresses need `UPTIME_ALLOW_CIDRS`.
- Deliveries are retried with backoff, then marked failed.

### Uptime check says down, but the site is up
- Checks run from the worker containers. DNS, firewalls and IP allow-lists apply to the host running them.
- Internal targets need `UPTIME_ALLOW_CIDRS`.

### Agent servers show "offline"
Heartbeats stopped. On the server:
- `systemctl status moooni-agent` and `journalctl -u moooni-agent -n 50`.
- Typical causes: a revoked key (401), the URL can't be reached, or the clock is far off.
- The agent buffers on disk while it can't send, and sends the backlog once it reconnects.

## Accounts and access

- **Adding people:** Members → **Invite** e-mails a link (7 days) to join with a role; they choose their own password.
  Without SMTP the dialog shows the link to send yourself. **Add with password** adds someone at once with an initial
  password instead. Pending invitations are listed below the members, with Resend and Revoke.
- **Forgotten password:** "Forgot password?" on the login page (needs SMTP) e-mails a one-hour link. Without SMTP,
  an administrator removes and re-adds the member with a new initial password, or uses the database steps below.
- **Super administrators:** Platform → **Accounts** lists every account; **Make super administrator** / **Remove
  super administrator** change the role (audit-logged, effective on that person's next request). The last active
  super administrator cannot be removed. Platform changes (roles, branding, two-factor resets, organizations created
  or deleted) are listed below the accounts under **Platform activity**.
- **Locked out by SSO** (provider down, `PASSWORD_LOGIN=false`): super administrators can always sign in with a
  password.
- **No super administrator can sign in:** set a new password in the database. First compute an Argon2id hash with
  `node -e` and the `@node-rs/argon2` package from the image:
  ```sh
  # production profile: service api (add -f docker-compose.production.yml); lightweight profile: service moooni
  docker compose exec -w /app/apps/api api node -e "import('@node-rs/argon2').then(a=>a.hash(process.argv[1]).then(console.log))" 'new long password'
  ```
  Then:
  ```sql
  UPDATE users SET password_hash = '<hash>' WHERE email = 'admin@example.com';
  ```
- **Lost two-factor device:** sign in with a recovery code. Or a super administrator resets it (Platform → Accounts →
  **Reset two-factor**, or `DELETE /api/v1/admin/users/:userId/mfa`; audit-logged); the person sets it up again.
- **Leaked API key:** revoke it (ingestion keys: Projects → project → Ingestion keys; management keys: Settings → Management API keys). Ingestion keys stop working within `INGEST_KEY_CACHE_TTL_MS`
  (30 s); management keys at once. Rotating issues a replacement with the same settings and revokes the old one, at once or
  after a grace period of up to 168 hours (`graceHours`).
- **Leaked session:** changing the password, or turning two-factor sign-in on, signs out the account's other
  sessions.
- **Audit:**
  - Organization actions: Settings → Audit log.
  - Platform actions (branding, limits, resends) and account events: the `audit_logs` table where
    `organization_id IS NULL`.

## Secrets

| Secret | Rotate how | Impact |
|---|---|---|
| `POSTGRES_PASSWORD`, `CLICKHOUSE_PASSWORD`, `REDIS_PASSWORD` | Change it in the database service and in `.env`, then `up -d` | Short restart |
| `BILLING_WEBHOOK_SECRET` | Change in `.env` and at the receiver at the same time | Deliveries signed with the old secret fail verification until both match |
| `OIDC_CLIENT_SECRET` | New secret at the provider, then `.env` | Sign-ins fail in between |
| `MOOONI_ENCRYPTION_KEY` | **Cannot be rotated yet** | A new key makes stored channel secrets, two-factor secrets and monitor request headers unreadable: channels and monitor headers must be re-entered, two-factor set up again |

## Capacity

Measured results:
- **Lightweight profile:** 1 000 events/s for 10 minutes with P95 acknowledgement 38 ms and no loss across a worker
  crash, PostgreSQL only (Apple M1, 8 cores, 16 GB).
  See `tests/performance/reports/ingest-2026-12-03-1000eps.md`.
- **Production profile, 10 000 events/s:** not reached on that machine with all services on one 4-vCPU Docker VM
  (reports in `tests/performance/reports/production-*`). It has not been measured on dedicated hardware.
  Until it has, size by your own load test: `tests/performance/run-production-benchmark.ts` (usage in the file header).

Rules of thumb:
- **Scaling:**
  - Ingestion and workers scale horizontally.
  - ClickHouse and PostgreSQL scale vertically (one each).
  - Give ClickHouse the most memory and fast disks.
- **Lightweight profile:** suits up to around 1 000 events/s and moderate analytics. Beyond that, move to the
  production profile (ClickHouse and Redis).

## Routine maintenance

Automatic, hourly, on one worker:
- retention (platform, organization and project)
- partition management
- rollups
- expired sessions
- analytics salt rotation

Your part:
- Check the backups, and do a restore drill monthly.
- Keep free disk space.
- [Upgrade](upgrading.md) regularly; read the release notes first.
- Run `pnpm audit --prod` before building your own image.
