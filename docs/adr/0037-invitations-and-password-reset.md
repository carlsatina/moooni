# ADR 0037 — Invitations and password reset by e-mail

- Status: Accepted
- Date: 2026-12-05

## Context

Accounts were created by the setup page (first administrator) or by an administrator with an initial password to
pass on. With SMTP available (for example Resend), people should choose their own password and be able to recover a
forgotten one. A public sign-up page is not wanted: on a self-hosted monitoring server, strangers must not be able to
create accounts.

## Decision

1. **No public sign-up.** Accounts come from the setup page, invitations, administrators (initial password) or SSO.
2. **Invitations** (`invitations` table): an administrator invites an e-mail address with a role no higher than their
   own and, below admin, optionally a set of projects (ADR 0030). One invitation per address and organization; inviting
   again or resending replaces the link. The link holds a 256-bit token; only its SHA-256 is stored; it works 7 days
   and once (the row is deleted inside the accepting transaction). Accepting creates the account (name + password, or
   name only when new accounts must use SSO) and signs it in; an existing account joins and signs in normally, so its
   two-factor sign-in applies. Without SMTP, or when the mail server refuses, the API returns the link to the
   administrator to pass on.
3. **Password reset** (`password_resets` table): `POST /auth/password-reset` always answers 202 (409 only when the
   server has no SMTP) and sends after answering; one-hour, single-use links; issuing one deletes the account's older
   ones (serialized per account); using one sets the password, deletes every session and every link, keeps TOTP.
   Limits: per address 5 at once then one per 3 minutes; per account 3 links per hour (silently). No link for
   disabled accounts or accounts not allowed to use a password. A normal password change deletes unused links.
4. **One mailer** (`smtpMailer` in `@moooni/notifications`, SMTP_URL / SMTP_FROM) for account e-mails; the default
   sender is the product name at `noreply@localhost`, passed as name and address separately so a product name is
   never parsed as addresses.

## Consequences

- Invitation and reset e-mails depend on the mail provider's deliverability (SPF/DKIM on the `SMTP_FROM` domain).
- Rate limits are per API process.
- Links are bearer credentials: anyone with the e-mail can use them within their lifetime.
- E-mail texts are English only, with the product name from branding.
