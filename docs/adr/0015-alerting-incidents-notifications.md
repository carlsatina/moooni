# ADR 0015 — Alerting: rule evaluation, incident grouping and notification delivery

- Status: Accepted
- Date: 2026-12-04

## Context
Phase 5 needs alerts for every signal (uptime, servers, host metrics, containers, errors, logs), incidents with a
lifecycle (OPEN → ACKNOWLEDGED → INVESTIGATING → RESOLVED), notifications to e-mail, Telegram, Slack, Discord, Teams,
webhooks and in-app, with retries — and an outage of 500 monitors must not send 500 messages.

## Decision
- **Rules** (`alert_rules`, per project): `uptime_down`, `server_offline`, `host_metric` (cpu/memory/disk/load1/swap,
  averaged over N minutes; disk = fullest volume), `container_down` (not running or unhealthy), `error_new_issue`
  (new or regressed issue; resolves when the issue is resolved/ignored), `error_spike` and `log_match` (count in the
  last N ≤ 60 minutes ≥ threshold). Consecutive-failure thresholds live in the source (uptime monitors) or in the
  averaging window (metrics), so a rule fires on the first evaluation that meets it.
- **Evaluation** in the worker every 30 s (`AlertRunner`); an uptime monitor's confirmed status change triggers an
  immediate evaluation of that project's uptime rules, so notification dispatch starts within milliseconds of the
  threshold being met (delivery polling adds ≤ 5 s).
- **Alert state** per rule and target (`alert_states`, unique `rule_id + dedup_key`, e.g. `monitor:<id>`,
  `host:<id>:cpu`): `ok ↔ firing`. Only transitions do work, so repeated evaluations are idempotent (dedup).
- **Incidents and storm protection**: a firing alert joins the open incident with the same group key whose last alert
  is within 30 minutes, otherwise it opens one. Group key = the rule (default) or the whole project
  (`config.group = 'project'`). A PG advisory lock per group key serialises fire/resolve so concurrent alerts cannot
  open duplicate incidents. Notifications are per incident: `opened` once; alerts that join later set
  `pending_update` and are sent as **one batched `update`** at most once per minute; `resolved` when the last alert
  resolves; optional `reminder` every `renotifyMinutes` and one `escalation` to other channels after
  `escalateAfterMinutes` if still OPEN (not acknowledged). Messages list at most 10 alerts plus "…and N more".
- **Manual resolve** closes the incident and its firing alerts; a condition that still holds fires again and opens a
  new incident (resolved incidents are never reopened).
- **Suppression**: maintenance windows (per monitor/host or whole project) and silences (org / project / rule, key
  prefix matcher, time-boxed) suppress notifications, not alert state or incidents, so the timeline stays complete.
  An incident opened while suppressed is notified once suppression ends if it still fires.
- **Delivery** (`notification_deliveries`): an outbox written in the same flow as the incident change, sent by the
  worker (claimed with `FOR UPDATE SKIP LOCKED`, a claim expires after 2 minutes). Retries with exponential backoff
  (1, 2, 4 … ≤ 30 minutes, 6 attempts) for network errors, HTTP 408/429/5xx and SMTP 4xx; other failures are final.
  Per channel at most 20 messages per minute per worker; the rest wait 30 s.
- **Channels** are per organization; settings (tokens, webhook URLs, secrets) are stored encrypted with
  `MOOONI_ENCRYPTION_KEY` (AES-256-GCM, `SecretBox`) and never returned — the API shows a non-secret summary. All HTTP
  channels go through the SSRF guard (ADR 0014). Webhooks can be signed: `X-Moooni-Signature: t=<unix>,v1=<hex
  HMAC-SHA256(secret, "<t>.<body>")>`. E-mail uses `SMTP_URL` (nodemailer). Teams uses an Adaptive Card (Workflows
  incoming webhook).
- **In-app**: `opened` and `resolved` create a notification for every member of the organization.

## Consequences
- Evaluation is per rule in one worker loop; fine for thousands of rules, but very large installations need rule
  sharding across workers (Phase 8).
- Metric rules read raw samples (≤ 60 min) — cheap with the `(project_id, host_id, ts)` index.
- Per-channel rate limiting is per worker process, not global.
- Changing `MOOONI_ENCRYPTION_KEY` makes existing channels undecryptable (deliveries fail with a clear error; re-save
  the channel).
