# Production checklist

Before people depend on an installation:

**Host and network**
- [ ] DNS for `MOOONI_DOMAIN` points at the host; ports 80 and 443 reachable (Let's Encrypt HTTP challenge, then HTTPS).
- [ ] Only Traefik publishes ports; PostgreSQL, ClickHouse and Redis are on the internal network only.
- [ ] Disk: separate volume or enough space for ClickHouse data, its backups and PostgreSQL; monitoring on free space.
- [ ] Time synchronised (NTP): incident timelines, TOTP codes and retention depend on it.

**Secrets and configuration** ([configuration](configuration.md))
- [ ] `POSTGRES_PASSWORD`, `CLICKHOUSE_PASSWORD`, `REDIS_PASSWORD` random (`openssl rand -hex 24`).
- [ ] `MOOONI_ENCRYPTION_KEY` generated (`openssl rand -base64 32`) **and stored outside the host**.
- [ ] `.env` readable by root only (`chmod 600`), not in version control.
- [ ] `BOOTSTRAP_ADMIN_PASSWORD` removed after the first start, if used.
- [ ] Retention (`RETENTION_*`) set to what you need and are allowed to keep (personal data in logs).
- [ ] `SMTP_URL` and a real `SMTP_FROM` if e-mail notifications are used; a test message sent.
- [ ] `UPTIME_ALLOW_CIDRS` only for internal ranges you mean to monitor.

**Access**
- [ ] First administrator has two-factor sign-in turned on and recovery codes stored.
- [ ] A second super administrator exists (Platform → Accounts → Make super administrator), with two-factor sign-in.
- [ ] SSO configured and tested if used; `PASSWORD_LOGIN=false` only after an SSO sign-in worked.
- [ ] Members have the least role they need; contractors limited to their projects.

**Data safety** ([backup and restore](backup-restore.md))
- [ ] Daily PostgreSQL and ClickHouse backups, copied off the host, with several generations.
- [ ] One restore drill done, and the date written down.

**Monitoring the monitor** ([operations](operations.md))
- [ ] External uptime check on `https://<domain>/ready`.
- [ ] Alerts for queue backlog, dead letters and disk space.
- [ ] Someone receives Moooni's own notifications (a test incident went through every channel).

**Before upgrades** ([upgrading](upgrading.md))
- [ ] Backup taken, release notes read, `.env` compared with the example.
