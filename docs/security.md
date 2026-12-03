# Security model

Status: Phase 1. Everything below is implemented and covered by tests in `tests/integration` unless marked *planned*.

## Identities and credentials
| Credential | Storage | Scope |
|---|---|---|
| User password | Argon2id (m=19 MiB, t=2, p=1) | — |
| Session | random 48-char token in an `HttpOnly`, `SameSite=Lax`, `Secure` (production) cookie; only its SHA-256 is stored | user |
| CSRF token | per session, required in `X-CSRF-Token` on every cookie-authenticated POST/PUT/PATCH/DELETE | session |
| API keys | random 40-char base62 secret + type prefix; only its SHA-256 is stored, shown once | see below |

API key types are separate so that a leak has a bounded impact:
- `BROWSER_INGEST` — public by nature; write-only, optional `Origin` allow-list, can be passed as a query parameter (sendBeacon).
- `SERVER_INGEST`, `AGENT` — write-only telemetry for one project.
- `ADMIN_API` — management API as role ADMIN in one organization.
- `READ_ONLY` — management API as role VIEWER in one organization.

Ingestion keys are never accepted by the management API and vice versa. Keys support expiry, revocation and rotation
with a grace period. Revocation reaches ingestion within `INGEST_KEY_CACHE_TTL_MS` (default 30 s).

## Authorization
One permission matrix (`packages/shared/src/rbac.ts`), enforced server-side on every route:

| Permission | VIEWER | OPERATOR | DEVELOPER | ADMIN | OWNER |
|---|:-:|:-:|:-:|:-:|:-:|
| read org, members, projects, telemetry | ✓ | ✓ | ✓ | ✓ | ✓ |
| manage incidents; triage error issues (status, assignment, comments) | | ✓ | ✓ | ✓ | ✓ |
| read API keys, manage alerts, upload source maps | | | ✓ | ✓ | ✓ |
| manage projects, members, API keys; update org; read audit log | | | | ✓ | ✓ |
| delete organization | | | | | ✓ |

`SUPER_ADMIN` is a user flag (platform operator): sees all organizations and the System health page.
Users cannot grant a role above their own; an organization always keeps at least one owner.

## Tenant isolation
- Every tenant-scoped row has `organization_id`; telemetry queries always filter on organization **and** project.
- Ingestion derives the tenant from the key and ignores client-provided project ids; `application_id` must belong to the key's project.
- Requests for another tenant's resources return **404** (existence is not revealed).
- Tests: `tests/integration/tenancy.int.test.ts`.

## Input handling and abuse protection
- All request bodies, params and query strings are schema-validated (unknown properties are stripped).
- SQL is always parameterized (Prisma or bound parameters); log search uses `plainto_tsquery`.
- Telemetry is untrusted: the dashboard renders it as text only (no `v-html`).
- Ingestion: 1 MiB body limit, gzip output capped at 5 MiB (decompression-bomb safe), ≤1000 events/request, bounded attributes and message size,
  per-key token bucket (429 + Retry-After), bounded queue (429 when full).
- Login: 10 attempts / 5 min per IP+email and 30 / 5 min per IP; unknown e-mails take the same time as wrong passwords.
- Changing a password signs out all other sessions.
- Every configuration change is written to the audit log (actor, IP, request id).
- Secrets stored for integrations use AES-256-GCM with `MOOONI_ENCRYPTION_KEY` (`SecretBox`; used from Phase 5).

## Errors and logs
- SDKs filter sensitive keys and URL parameters before sending; ingestion scrubs `ERROR` events again
  (`scrubValue`/`scrubText` in `packages/telemetry-schema/src/errors.ts`): sensitive attribute/tag/breadcrumb keys,
  sensitive query parameters, `Bearer`/`Basic` credentials, Moooni keys and URL user-info become `[Filtered]`.
  Request bodies, cookies and auth headers are never captured. Test: `tests/integration/errors.int.test.ts`.
- `user_id` is an opaque identifier; SDK docs tell users not to send e-mails or names.
- Log export (`/logs/export`) requires `telemetry:read`, is capped at 100 000 rows and is written to the audit log;
  CSV cells starting with `= + - @` are prefixed with `'` (formula injection).
- Live tail (SSE) requires `telemetry:read`, is limited to 100 open streams per API process and closes after 1 hour.

## Privacy of website visitors
- No cookies or persistent client identifiers. The browser SDK keeps a per-tab session id in `sessionStorage`.
- Visitors are counted with `SHA-256(daily salt | project | application | IP | user agent)`. Salts are random, stored only for
  the current UTC day and deleted afterwards, so hashes cannot be linked across days or sites, or reversed.
- IP addresses are used in memory (hash, local GeoIP, internal-traffic exclusion) and never written to disk.
- Page URLs are stored without query strings (only UTM parameters are extracted). Referrers are reduced to their domain.
- Custom event properties are bounded and sanitized like log attributes; do not send personal data in them.
- Ingestion answers Private Network Access preflights so public sites can report to an instance on a private network;
  ingestion endpoints accept no cookies and every request is authenticated by key.

## Deployment hardening
- Containers run as the unprivileged `node` user; PostgreSQL is not published by the compose file.
- Put Moooni behind TLS (Traefik / Dokploy) and set `COOKIE_SECURE=true`, `TRUST_PROXY=true`.
- Generate `MOOONI_ENCRYPTION_KEY` with `openssl rand -base64 32` and back it up: without it, encrypted settings cannot be read.

## Known gaps (planned)
- MFA (TOTP) and OIDC SSO — Phase 8.
- Rate limits are per process; multi-replica deployments need the Redis limiter (Phase 7).
- SSRF protection for uptime checks lands with the uptime module (Phase 5).
- Security test suite in `tests/security` (automated scans) — Phase 7 hardening.
