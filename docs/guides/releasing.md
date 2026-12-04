# Releasing

A release is a git tag `vX.Y.Z` (or a prerelease `vX.Y.Z-rc.N`). Pushing it runs `.github/workflows/release.yml`
(ADR 0033):

1. **check**: the npm package versions must equal the tag; lint, typecheck, unit tests; `scripts/check-packages.mjs`.
2. **npm**: publishes `@moooni/node`, `@moooni/browser` and `@moooni/cli` with provenance (prereleases under the `next`
   dist-tag). Needs the `NPM_TOKEN` secret in the `npm` environment (an npm automation token of an account that
   can publish to the `@moooni` scope).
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
```

## One-time setup

- npm: create the `moooni` organization (or own the `@moooni` scope), create an automation token, and store it as
  `NPM_TOKEN` in a GitHub environment named `npm` (optionally with required reviewers).
- GitHub: Actions must be allowed to create releases (`contents: write` is requested by the agent job only).
- Nothing to store for signing: cosign uses the workflow's OpenID Connect token (Sigstore Fulcio/Rekor).

`install.sh` trusts signatures from `.github/workflows/release.yml` on `refs/tags/v*` of `carlsatina/moooni` only.
Renaming the workflow file or moving the repository needs a matching change in `install.sh`, and older installers
will refuse newer releases.
