# REST API

Everything the web app does goes through the REST API under `/api/v1`. The OpenAPI 3 description is
[`docs/openapi.json`](../openapi.json) (regenerated with `pnpm openapi:generate`), and an installation serves an
interactive reference at `https://<domain>/api/docs`. The typed TypeScript client used by the web app is
`packages/api-client`.

Sending telemetry uses separate ingestion endpoints and keys: see the [telemetry protocol](../protocol/telemetry-v1.md).

## Authentication

| Caller | How | Scope |
|---|---|---|
| People (web app) | Session cookie `moooni_session` from `POST /api/v1/auth/login`; every request that changes something also sends the `X-CSRF-Token` header returned by login and `GET /api/v1/auth/me` | The user's organizations and role |
| Scripts, CI | `Authorization: Bearer <key>` with an **Admin API** key (`mk_adm_…`, acts as an organization administrator) or a **Read-only** key (`mk_ro_…`, acts as a viewer) | One organization |

Create them in Settings → **Management API keys** (organization administrators). Keys can expire, be revoked and be rotated with
a grace period; the secret is shown once. Ingestion keys (`mk_pub_` browser, `mk_srv_` server, `mk_agt_` agent)
are refused by the management API, and management keys by ingestion.

```sh
curl -H "Authorization: Bearer $MOOONI_ADMIN_KEY" https://monitor.example.com/api/v1/organizations
```

Platform administration (`/api/v1/admin/*`) needs a signed-in super administrator; API keys never have it.

## Requests and responses

- JSON in and out. Request bodies are validated against the OpenAPI schema without type coercion (`"5"` is not a
  number); query parameters are coerced (`?limit=50`).
- Lists return `{ "data": [...] }`; paginated lists add `nextCursor` (pass it back as `?cursor=`; `null` at the end).
- Times are ISO 8601 in UTC.
- Every response carries `X-Request-Id` (send your own to correlate, up to 64 characters of `A-Z a-z 0-9 . _ -`).

## Errors

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "body/name must NOT have fewer than 1 characters", "requestId": "…", "details": [] } }
```

| Status | `code` | Meaning |
|---|---|---|
| 400 | `BAD_REQUEST`, `VALIDATION_FAILED` | Fix the request (`details` lists the fields) |
| 401 | `UNAUTHENTICATED` | Missing, expired or revoked session or key |
| 403 | `FORBIDDEN` | Signed in, but the role does not allow it, or the CSRF token is missing |
| 404 | `NOT_FOUND` | Does not exist, **or** belongs to another organization or to a project outside your access (never told apart) |
| 409 | `CONFLICT` | State conflict (duplicate, already revoked, …) |
| 413 | `PAYLOAD_TOO_LARGE` | Body too large |
| 429 | `RATE_LIMITED` | Too many attempts (sign-in, two-factor codes); honour `Retry-After` |
| 503 | `OVERLOADED` | Temporarily unavailable; retry with backoff |
| 500 | `INTERNAL` | Bug; the message is generic, quote the `requestId` when reporting it |

## Roles

Organization roles, from least to most: **Viewer** (read), **Operator** (+ incidents, issues), **Developer**
(+ alert rules, releases, read keys), **Admin** (+ members, projects, keys, organization settings, audit log),
**Owner** (+ delete the organization). Developers, operators and viewers can be limited to some projects
(ADR 0030). The full matrix is in `packages/shared/src/rbac.ts`.
