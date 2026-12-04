# ADR 0033 — npm packages, signed agent releases and the install script

- Status: Accepted
- Date: 2026-12-04

## Context

Phase 8 lists "npm publishing for SDKs, signed agent releases + install script". The SDKs were named
`@arshii/monitor-node`, `@arshii/monitor` and `@arshii/moooni-cli`, pointed at TypeScript sources in the workspace,
and could not all be built (missing build tool, type declarations failing). The agent was distributed as files built
locally, installed by hand.

## Decision

- **npm names:** `@moooni/node`, `@moooni/browser`, `@moooni/cli`, one version for all three per release. Published
  manifests point at `dist/` (pnpm `publishConfig` overrides), include README and MIT LICENSE, no sources or tests,
  no runtime dependencies. `scripts/check-packages.mjs` packs each package as `pnpm publish` would, installs the
  tarball into an empty project offline and loads it (ESM, CommonJS, types present, CLI `--help`); it runs in CI.
- **Publishing:** a tag `vX.Y.Z` runs `release.yml`; npm publish uses `NPM_TOKEN` from a protected `npm` environment
  and npm provenance (the package is linked to the commit and workflow). Prereleases use the `next` dist-tag.
- **Agent signing: cosign keyless** (Sigstore). The release workflow signs `SHA256SUMS` (covering both binaries, the
  installer, the systemd unit and the configuration example) with its GitHub OIDC identity; the bundle
  (`SHA256SUMS.sigstore.json`, certificate + Rekor transparency-log entry) is attached to the release. No private key
  exists to leak or rotate. Trust is pinned to `https://github.com/carlsatina/moooni/.github/workflows/release.yml`
  on `refs/tags/v*` with issuer `https://token.actions.githubusercontent.com`.
- **Hosting:** GitHub Releases. `install.sh` is attached to each release (`/releases/latest/download/install.sh`).
- **Installer** (POSIX sh, Linux amd64/arm64): requires cosign and refuses unsigned or wrongly signed releases unless
  `MOOONI_SKIP_SIGNATURE=1` (checksums only, with a warning); checks every downloaded file against `SHA256SUMS`;
  validates `MOOONI_URL` / `MOOONI_API_KEY` / `MOOONI_VERSION` strictly before writing them; replaces the binary
  atomically; keeps an existing configuration (0600, directory 0700) and only replaces the given values; installs the
  hardened systemd unit and starts the service when configured and systemd is running. Tested on Alpine in Docker
  (`agents/infrastructure-go/test/install-test.sh`: missing cosign, bad signature, tampered binary, malformed input,
  upgrade and key rotation) in CI and before each release.

## Consequences

- Installing the agent needs cosign on the server (or an explicit opt-out). The `curl | sh` step itself is protected
  only by HTTPS to GitHub; the script it runs verifies everything else. Security-conscious users can download
  `install.sh`, read it, and check it against `SHA256SUMS` after verifying the signature by hand.
- Renaming the workflow or moving the repository breaks verification for installers already in use.
- Not covered: macOS/Windows agents, packages (deb/rpm/apk), a published agent container image, npm releases
  of the internal packages, automatic changelogs, and Go module provenance (SLSA attestations).
