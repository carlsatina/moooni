# ADR 0035 — Fixes from the 2026-12-05 security review

- Status: Accepted
- Date: 2026-12-05
- Amends: ADR 0033 (how the install script verifies a release)

## Context

A review of the whole repository found nine problems (open redirect after SSO, monitor credentials readable by
read-only callers and sent across redirects, rate limits configured but never applied, internal DNS visible through
DNS checks, release downgrade through the installer, spans of other projects in shared traces, data of deleted
projects written after the purge, a storage query outside the storage package). Most fixes are local; four change
how something is stored or verified and are recorded here.

## Decisions

1. **Monitor request headers and bodies are secrets.** They are stored in `uptime_monitors.secrets_enc`
   (AES-256-GCM, `MOOONI_ENCRYPTION_KEY`, like channel secrets) instead of the check config, and are write-only:
   responses show header names with the value `[hidden]`. On update, a field left out keeps the stored value, a
   header sent as `[hidden]` keeps its value, `headers: {}` / `body: ""` remove them. `POST …/monitors/test` takes
   an optional `monitorId` to test with the stored values. Monitors stored earlier are encrypted when the API starts
   (the process that runs migrations). Using headers or a body requires the encryption key.
2. **Outbound checks stay within what the user configured.** Custom headers go only to the monitor's own origin; a
   redirect to another origin drops them, and a redirect that would resend a body to another origin fails the check.
   DNS checks refuse names that resolve to private or reserved addresses (with the platform resolver, before any
   query) and never echo such addresses.
3. **The installer verifies one exact release.** The cosign identity is the release workflow at
   `refs/tags/<requested tag>` (previously any `v*` tag); "latest" is resolved to a tag through the GitHub API first;
   the installed binary must report that tag; downloads are HTTPS only, plain-http mirrors need
   `MOOONI_ALLOW_HTTP=1`, and a mirror needs `MOOONI_VERSION`. Workflow actions are pinned to commit SHAs.
4. **Workers drop events of deleted projects.** Before writing a batch the worker checks which projects still exist
   (one indexed query per batch); events still queued, or accepted on cached keys after the deletion, are dropped
   (`worker.events.dropped_deleted_project`).

Rate limits for routes that make the server send something use the in-process `TokenBuckets` already used for
sign-in (the `config.rateLimit` options on those routes were never read).

## Consequences

- Monitors with headers cannot be created without `MOOONI_ENCRYPTION_KEY`; losing the key loses those headers.
- Pinned actions need deliberate updates (Dependabot or by hand).
- A batch being written at the exact moment of a deletion can still land after the purge (milliseconds); retention
  removes it later.
- Rate limits are per API process.
