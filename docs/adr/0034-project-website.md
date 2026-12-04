# ADR 0034 — Project website from the repository's markdown

- Status: Accepted
- Date: 2026-12-04

## Context

Moooni had no public entry point: the README on GitHub, and installations that open on their sign-in page. People
deciding whether to run it, or who were told to add it to their web app, had no page to start from, and the guides
existed only as markdown in the repository.

## Decision

- A static project website in `site/` (workspace package `@moooni/site`): a landing page aimed at self-hosters
  ("Deploy Moooni", "Add it to your web app") and the documentation, built with **VitePress 1.6.4** (Vue and Vite,
  the stack the web app already uses; local search, no external services).
- **The markdown in the repository stays the only source.** `site/scripts/collect.mjs` copies `docs/` and the SDK,
  CLI and agent READMEs into `site/content/` (ignored by git) under their repository paths, so relative links keep
  working. `README.md` files become section index pages. Links to files that are not pages (source files,
  `openapi.json`) and the internal `PLAN.md` / `PROGRESS.md`, which are not published, open on GitHub.
- **Checks:** VitePress fails the build on links between pages that do not resolve; `tests/docs/docs.test.ts`
  checks that sidebar links exist and that every guide is in the sidebar. CI builds the site.
- **Publishing is manual:** `.github/workflows/site.yml` deploys to GitHub Pages only when run by hand, with the base
  path `/<repository>/` (`SITE_BASE`). Any static host works with `pnpm --filter @moooni/site build`.
- No web fonts or scripts from third parties: system fonts for the landing page, VitePress's bundled Inter for the
  docs, served from the site itself.

## Consequences

- One place to edit documentation; the site cannot drift from the repository.
- VitePress 1.6.4 brings Vite 5 and esbuild 0.21, which have advisories for their development server (path
  traversal and cross-origin requests in `vitepress dev`, editor-launch issues on Windows). They do not affect the
  built static site. The dev and preview servers are bound to `localhost`. Move to VitePress 2 when it is stable
  (it uses a patched Vite).
- The site describes the project, not an installation: it has no per-installation branding.
- The repository has no licence file for the server; the site says the SDKs are MIT licensed and does not call the
  project open source.
