# ADR 0028 — OpenID Connect single sign-on

- Status: Accepted
- Date: 2026-12-04

## Context

Phase 8 asks for SSO. Self-hosted installations usually have one company identity provider; PLAN.md names
`openid-client`.

## Decision

- **One platform-wide OIDC provider**, configured by environment (`OIDC_ISSUER`, `OIDC_CLIENT_ID`,
  `OIDC_CLIENT_SECRET`, …), not per organization. Per-organization providers (SaaS-style) can be added later on the same
  identity table.
- **Flow:** authorization code with PKCE (S256), `state` and `nonce`, via the certified `openid-client` library
  (discovery, ID-token validation, UserInfo when the ID token lacks the e-mail). Discovery is lazy and retried, so the
  API starts while the provider is down. The pending sign-in (verifier, nonce, return path) is stored server-side in
  `oidc_login_states` under `sha256(state)`, single use, 10 minutes, and the state is also put in an HttpOnly cookie
  scoped to the callback path, so a callback only completes in the browser that started it (login CSRF).
  The return path must be a same-site path (no open redirects). Errors redirect to `/login?error=<code>`.
- **Account resolution:** linked identity (`user_identities`, unique issuer + subject) → existing user with the same
  e-mail, only if the provider marks it verified (`OIDC_REQUIRE_VERIFIED_EMAIL`, default true), which links it →
  a new user if `OIDC_AUTO_CREATE_USERS`, joining `OIDC_DEFAULT_ORGANIZATION` with `OIDC_DEFAULT_ROLE` (never owner).
  `OIDC_ALLOWED_EMAIL_DOMAINS` applies to every path. Disabled users are refused. Linking and creation are audited.
- **Passwords become optional** (`users.password_hash` nullable): SSO-created users, and members added without a
  password while OIDC is configured, have none; password sign-in fails for them exactly like a wrong password.
  `PASSWORD_LOGIN=false` disables password sign-in for everyone but super administrators (break-glass); the refusal is
  only revealed after a correct password.
- Sessions are ordinary Moooni sessions; the provider's tokens are not kept.
- **Testing:** a real provider (`oidc-provider`, dev dependency) runs inside the integration tests.

## Consequences

- Roles are managed in Moooni; no group/claim-to-role mapping and no SCIM provisioning yet.
- No single logout (RP-initiated logout) yet: signing out of Moooni leaves the provider session.
- Deprovisioning happens by disabling or removing the user in Moooni (or the provider refusing sign-in for new
  sessions); existing sessions live until they expire.
