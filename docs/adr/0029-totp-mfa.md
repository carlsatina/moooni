# ADR 0029 — TOTP two-factor sign-in

- Status: Accepted
- Date: 2026-12-04

## Context

PLAN.md lists optional TOTP MFA for password accounts (slipped from Phase 1 to Phase 8). SSO accounts get their second
factor from the identity provider.

## Decision

- **Algorithm:** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), the profile every authenticator app supports, implemented in
  `packages/shared/src/totp.ts` (tested against the RFC 4226 / 6238 vectors); no dependency. 160-bit secrets, stored
  AES-256-GCM encrypted with `MOOONI_ENCRYPTION_KEY` (MFA is unavailable without the key).
- **Accepted codes:** current step ±1 (clock drift). The last accepted step is stored and a code is accepted only for
  a later step (conditional update), so every code works once, also under concurrency.
- **Enrolment:** setup (re-enter the password if the account has one) returns the secret and an `otpauth://` URI;
  enabling needs a valid code, returns 10 single-use recovery codes (50-bit, stored as sha256, shown once) and signs
  out the user's other sessions. Turning off or replacing recovery codes needs a current code or a recovery code.
- **Sign-in:** a correct password for an account with TOTP answers `{ mfaRequired, mfaToken }` instead of a session.
  The token names a server-side challenge (sha256 stored, 5 minutes, 5 attempts counted before checking, single use);
  `POST /auth/mfa/verify` with the token and a code (or recovery code) creates the session. Guesses are also limited
  per IP (30 / 5 min) and per account (10 / 5 min), because every password sign-in opens a new challenge.
- **Recovery:** recovery codes; a super administrator can reset a user's MFA (`DELETE /admin/users/:userId/mfa`),
  audit-logged.
- **SSO sign-ins skip Moooni's TOTP:** the identity provider is responsible for the second factor there.

## Consequences

- No QR code in the UI (the key and an `otpauth://` link are shown; a QR encoder would be a new dependency).
- No WebAuthn / passkeys yet; no organization policy that forces members to enable MFA yet.
- Rate-limit buckets are per API process (as for password sign-in).
