# Security model

Status: Phase 7 hardening pass. Everything below is implemented and covered by tests in `tests/integration` and `tests/security` unless marked *planned*.

## Identities and credentials
| Credential | Storage | Scope |
|---|---|---|
| User password | Argon2id (m=19 MiB, t=2, p=1) | — |
| Session | random 48-char token in an `HttpOnly`, `SameSite=Lax`, `Secure` (production) cookie; only its SHA-256 is stored | user |
| CSRF token | per session, required in `X-CSRF-Token` on every cookie-authenticated POST/PUT/PATCH/DELETE | session |
| API keys | random 40-char base62 secret + type prefix; only its SHA-256 is stored, shown once | see below |
| TOTP secret (two-factor sign-in, ADR 0029) | AES-256-GCM with `MOOONI_ENCRYPTION_KEY`; each 30 s code accepted once | user |
| Recovery codes | 10 per user, SHA-256 only, single use | user |
| Invitation link (ADR 0037) | 256-bit token, SHA-256 only; 7 days; single use; replaced when resent | organization |
| Password reset link (ADR 0037) | 256-bit token, SHA-256 only; 1 hour; single use; only the newest per account works | user |
| SSO identity (ADR 0028) | provider issuer + subject; no provider tokens are kept | user |

**Two-factor sign-in:** after the password, a single-use challenge (5 minutes, 5 attempts) asks for a code; limited to
30 code attempts / 5 min per IP and 10 / 5 min per account. Turning it on signs out other sessions; a super
administrator can reset it (audit-logged).

**Invitations and password reset (ADR 0037):** there is no public sign-up. Administrators invite an e-mail address
with a role no higher than their own (and, below admin, optionally a set of projects); the link goes only to that
address (or, without SMTP, to the administrator to pass on). Accepting creates the account and signs it in; an
existing account joins and then signs in as usual, so its two-factor sign-in still applies. "Forgot password?" answers
the same whether or not an account exists and sends the e-mail after answering, so neither reply nor timing reveals
accounts; at most 5 requests at once and then one per 3 minutes per address, 3 links per account per hour. Setting
the new password signs out every session and keeps two-factor sign-in on; a normal password change cancels unused
reset links. Disabled accounts, and accounts that may not use a password (`PASSWORD_LOGIN=false`), get no link.

**Single sign-on (OIDC):** authorization code flow with PKCE; the state is stored server-side, used once and bound to
the browser by a cookie scoped to the callback path; redirects after sign-in stay on the site (same-site paths only; control characters, spaces and backslashes are
refused, because browsers strip tabs and newlines from URLs). Existing accounts are
linked only by a verified e-mail address. `PASSWORD_LOGIN=false` limits password sign-in to super administrators
(break-glass).

API key types are separate so that a leak has a bounded impact:
- `BROWSER_INGEST` — public by nature; write-only, optional `Origin` allow-list, can be passed as a query parameter (sendBeacon).
- `SERVER_INGEST`, `AGENT` — write-only telemetry for one project.
- `ADMIN_API` — management API as role ADMIN in one organization.
- `READ_ONLY` — management API as role VIEWER in one organization.

Ingestion keys are never accepted by the management API and vice versa. Keys support expiry, revocation and rotation
with a grace period. Revocation reaches ingestion within `INGEST_KEY_CACHE_TTL_MS` (default 30 s).

## Authorization
Every API route requires a caller (session or management key) unless it is explicitly marked public: setup status, setup,
login, logout, the sign-in methods and SSO redirects, the two-factor code step, and branding (name, colors, images). The check and CSRF run before the request body is read, so a handler that forgets its own check is
still protected (default deny).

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

**Project-scoped access (ADR 0030):** developers, operators and viewers can be limited to selected projects. One
check (`orgScope` / `projectAccess`) applies it; projects outside the scope answer 404 like missing ones, and
organization-wide lists (projects, keys, incidents, silences, overview, usage, traces) and in-app notifications are
filtered. In a trace that crosses projects, spans are matched to their transaction by project and span id (span ids
come from senders and are only unique per project).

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
- Login: 10 attempts / 5 min per IP+email and 30 / 5 min per IP; unknown e-mails take the same time as wrong passwords. With `QUEUE_DRIVER=redis` this and the other API limits (two-factor codes, password reset, invitations, SSO start, monitor and channel tests) are counted in Redis, so they hold across API replicas; keys hold a SHA-256 of the address or e-mail, never the value (ADR 0040). On the PostgreSQL queue, and while Redis is unreachable, they are counted per process.
- Changing a password signs out all other sessions; resetting it by e-mail signs out all sessions.
- Every configuration change is written to the audit log (actor, IP, request id).
- Secrets stored for integrations use AES-256-GCM with `MOOONI_ENCRYPTION_KEY` (`SecretBox`; used from Phase 5).
- Uptime monitors' request headers and bodies (often credentials) are encrypted the same way and write-only: the API
  returns header names with `[hidden]` values, a value sent back as `[hidden]` keeps the stored one (ADR 0035).
- HTTP checks send the monitor's headers and body only to the configured site: a redirect to another origin drops
  the headers, and is not followed when it would resend a body. DNS checks refuse names that resolve to private or
  reserved addresses, like HTTP and TCP checks, and do not reveal those addresses.
- Requests that make the server send something are limited per user or key: monitor tests 20 per minute, channel
  tests 10 per minute; SSO sign-in starts 30 per 5 minutes per address.
- Outgoing requests to user-supplied URLs (uptime checks, webhook channels) refuse private, loopback and link-local
  addresses after DNS resolution, unless allowed in `UPTIME_ALLOW_CIDRS` (SSRF protection). The billing hook URL is
  set by the operator and is exempt.
- Branding images (ADR 0031): PNG, JPEG, WebP, ICO or SVG up to 512 KiB, checked against the file signature, served
  with `Content-Security-Policy: default-src 'none'; sandbox` so an SVG cannot run scripts.
- CSV exports prefix cells that a spreadsheet would evaluate as formulas (CSV injection).
- Outgoing webhooks and the billing hook are signed: `X-Moooni-Signature: t=<unix>,v1=<HMAC-SHA256 of "<t>.<body>">`.

## Errors and logs
- Server logs never contain request headers or bodies: requests are logged as method, URL, address and request id, and
  credential query parameters (`key`, `token`, `api_key`, `secret`, `password`, …) in URLs are replaced by `[redacted]`
  (browser beacons send their key as `?key=`). Test: `packages/shared/test/logger.test.ts`.
- Error responses carry a code, message and request id; never stack traces or internal paths.
- SDKs filter sensitive keys and URL parameters before sending; ingestion scrubs `ERROR` events again
  (`scrubValue`/`scrubText` in `packages/telemetry-schema/src/errors.ts`): sensitive attribute/tag/breadcrumb keys,
  sensitive query parameters, `Bearer`/`Basic` credentials, Moooni keys and URL user-info become `[Filtered]`.
  Request bodies, cookies and auth headers are never captured. Test: `tests/integration/errors.int.test.ts`.
- `user_id` is an opaque identifier; SDK docs tell users not to send e-mails or names.
- Log export (`/logs/export`) requires `telemetry:read`, is capped at 100 000 rows and is written to the audit log;
  CSV cells starting with `= + - @` are prefixed with `'` (formula injection).
- OTLP protobuf is decoded by a bounded reader (no code generation, no reflection): truncated or overrunning fields,
  unsupported wire types and nesting deeper than 32 levels are rejected (`apps/ingestion/test/otlp-protobuf.test.ts`).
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

## HTTP headers
- Every response: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`,
  `Cross-Origin-Opener-Policy: same-origin`, a restrictive `Permissions-Policy`, and `Strict-Transport-Security` when
  `COOKIE_SECURE=true` (behind TLS).
- The web app is served with a Content Security Policy (`CSP` in `apps/api/src/app.ts`): scripts only from the same
  origin (no inline scripts, no `eval`), API calls only to the same origin, no plugins, no framing. Inline style
  attributes are allowed. Swagger UI (`/api/docs`) keeps its own policy.

## Automated security tests
`tests/security/api.int.test.ts` reads the app's own OpenAPI spec, so new routes are covered without editing the test:
- every non-public route answers 401 without a caller, and every cookie-authenticated write answers 403 without the CSRF token;
- a member of another organization gets only 404 or 400 on any organization or project route (never data, never 403);
- malformed input (bad dates, negative limits, SQL-like strings, oversized fields) never produces a 500 or leaks internals;
- security headers, CSP and session cookie flags.

## Deployment hardening
- Containers run as the unprivileged `node` user; PostgreSQL is not published by the compose file.
- Put Moooni behind TLS (Traefik / Dokploy) and set `COOKIE_SECURE=true`, `TRUST_PROXY=true`.
- Generate `MOOONI_ENCRYPTION_KEY` with `openssl rand -base64 32` and back it up: without it, encrypted settings cannot be read.

## Known gaps (planned)
- `MOOONI_ENCRYPTION_KEY` cannot be rotated (re-encryption of stored secrets is not implemented).
- No WebAuthn / passkeys, no organization-enforced two-factor policy, no SCIM or SSO group mapping, no single logout.
- Dependency advisories: `pnpm audit --prod` is clean as of 2026-12-04 (nodemailer upgraded to 10.6.3; `effect` pinned to
  ^3.22.6 by a pnpm override until a stable Prisma release ships it). Re-run it before each release.
- No external dynamic scanner (e.g. OWASP ZAP) is run; the sweep above is the automated check.
- The ingestion service's own responses (JSON only) do not set the browser security headers.
