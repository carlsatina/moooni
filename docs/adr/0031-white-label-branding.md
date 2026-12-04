# ADR 0031 — White-label branding

- Status: Accepted
- Date: 2026-12-04

## Context

Phase 8 lists "white-label": people who run Moooni for their customers or inside a company want their own name, colors
and logo, on the login page as well as inside the app, in notifications and in authenticator apps.
The web app runs under a strict CSP (no inline scripts), and the API serves the built web app itself.

## Decision

- **Scope: one brand per installation**, managed by super administrators (Admin page). No per-organization brand:
  the login page is shown before anyone is known, and one installation is one product for its users.
- **Settings** live in the `branding` system setting: product name (≤ 60), primary color (`#rrggbb`), support link
  (http/https only) and e-mail, a plain-text login message (≤ 500), and "Powered by Moooni" (on by default).
  `parseBranding` (packages/shared) falls back to the defaults for anything missing or invalid, so a bad row never
  breaks the app. `PUT /admin/branding` replaces the whole set (omitted fields return to defaults) and is audit-logged.
- **Images** (logo, favicon) are stored in Postgres (`branding_assets`, ≤ 512 KiB each, sent as the raw request body).
  Only PNG, JPEG, WebP, ICO and SVG are accepted, and the bytes must match the declared type's signature. They are
  served from `GET /branding/assets/:kind` with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline';
  sandbox`, so an SVG opened directly cannot run scripts (an `<img>` never runs them). URLs carry a content hash
  (`?v=`): versioned requests are cached for a year, others revalidate.
- **Before first paint:** the API no longer serves `index.html` as a static file; it injects the product name
  (escaped `<title>`), the favicon link and a `<style>` with `--primary`/`--primary-foreground`/`--ring` (allowed by
  `style-src 'unsafe-inline'`; values are validated hex). The foreground (near-black or white) is chosen by WCAG
  contrast. The web app also loads `GET /branding` (public) at start and applies it (name, logo, login message,
  support link), so a development server without the injection looks right too.
- **Elsewhere:** the authenticator-app issuer, e-mail sender name and footer, the Discord sender name, and the
  channel test message use the product name. The worker reads the setting (cached one minute).
- **Caching:** each API process caches branding for 10 s, so other replicas follow a change within that time.

## Consequences

- Product-name text in the UI comes from one store; new UI text that names the product should use it.
- Not covered: custom domains per tenant, custom CSS, dark-mode-specific colors, translated texts, per-organization
  brands, branded e-mail templates beyond the name, HTTP header names (`X-Moooni-Signature`) and the agent/SDK names
  (they are technical identifiers, not branding).
