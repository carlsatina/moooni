# Releasing

A release is a git tag `vX.Y.Z` (or a prerelease `vX.Y.Z-rc.N`). Pushing it runs `.github/workflows/release.yml`
(ADR 0033):

1. **check**: the npm package versions must equal the tag; lint, typecheck, unit tests; `scripts/check-packages.mjs`.
2. **npm**: packs `@moooni/node`, `@moooni/browser` and `@moooni/cli` with pnpm and publishes the tarballs with the
   npm CLI, with provenance (prereleases under the `next` dist-tag). Needs the `NPM_TOKEN` secret in the `npm`
   environment: a granular access token with read and write access to the `@moooni` scope and **Bypass two-factor
   authentication** ticked (without it npm answers 403). Write tokens expire after at most 90 days.
   npm **stages** these versions: they go live only after a maintainer approves them (see step 4 below).
3. **agent**: Go tests; builds linux/amd64 and linux/arm64 binaries; signs `SHA256SUMS` with cosign (keyless: the
   certificate names this workflow and tag); tests the installer against the built files; creates the GitHub release
   with the binaries, `install.sh`, the systemd unit, the configuration example, `SHA256SUMS` and
   `SHA256SUMS.sigstore.json`.

## Steps

```sh
# 1. Set the version of the three npm packages (one version for the whole release).
for p in packages/sdk-node packages/sdk-browser packages/cli; do (cd $p && npm version --no-git-tag-version 0.2.0); done
# 2. Check locally.
node scripts/check-release-version.mjs v0.2.0
node scripts/check-packages.mjs
agents/infrastructure-go/build.sh && agents/infrastructure-go/test/install-test.sh
# 3. Commit, tag and push.
git commit -am "release: v0.2.0" && git tag v0.2.0 && git push origin main v0.2.0
# 4. When the npm job is green, approve the staged versions on npmjs.com (Staged Packages, under your account or the
#    moooni organization; several can be approved with one 2FA check), or `npm stage approve <stage-id>`.
# 5. Check: `npm view @moooni/node version` shows 0.2.0, and each package page shows the provenance badge.
```

A brand-new package's staged version shows on the registry as a `0.0.0-stage` placeholder until it is approved, and
the registry can answer 404 for a few minutes after approval while its cache catches up.

## One-time setup

- npm: create the `moooni` organization (or own the `@moooni` scope), create the granular token described above,
  and store it as `NPM_TOKEN` in a GitHub environment named `npm` (optionally limited to `v*` tags).
- Later, to drop the token: once a package exists, add a trusted publisher in its npm settings (repository
  `carlsatina/moooni`, workflow `release.yml`, environment `npm`). The npm CLI then publishes through the workflow's
  OpenID Connect token; remove `NODE_AUTH_TOKEN` from the workflow and delete the token on npm.
- GitHub: Actions must be allowed to create releases (`contents: write` is requested by the agent job only).
- Nothing to store for signing: cosign uses the workflow's OpenID Connect token (Sigstore Fulcio/Rekor).

`install.sh` trusts signatures from `.github/workflows/release.yml` on `refs/tags/v*` of `carlsatina/moooni` only.
Renaming the workflow file or moving the repository needs a matching change in `install.sh`, and older installers
will refuse newer releases.
