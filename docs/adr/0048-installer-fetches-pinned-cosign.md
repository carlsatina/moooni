# ADR 0048 — The agent installer fetches a pinned cosign when none is installed

- Status: Accepted
- Date: 2026-12-07
- Supersedes: the "requires cosign" part of ADR 0033 (Installer and Consequences)

## Context

ADR 0033 made `install.sh` refuse to run without `cosign` on the server unless `MOOONI_SKIP_SIGNATURE=1`. Almost no
server has cosign, so every install stopped with a message asking the user to install it first, and the easy way out
was to skip the signature check entirely.

## Decision

1. When `cosign` is not on `PATH`, the installer downloads one pinned cosign release (`COSIGN_VERSION`, currently
   v3.1.6, `cosign-linux-<arch>` from `github.com/sigstore/cosign/releases`) into its temporary directory, checks it
   against a SHA-256 written in `install.sh` for each architecture, runs the same `verify-blob` check as before and
   deletes it with the temporary directory. Nothing is installed on the system.
2. A cosign already on `PATH` is used as before. `MOOONI_SKIP_SIGNATURE=1` keeps its meaning.
3. `MOOONI_COSIGN_URL` downloads the pinned cosign from another URL (a mirror, the installer tests); the pinned
   checksum still applies, so the URL cannot change which binary runs.
4. The pin is bumped by hand: version and both checksums from that release's `cosign_checksums.txt`, then the
   installer tests (which serve the pinned binary) and a real install of the latest release.

## Consequences

- The one-line install works on a stock server and still verifies the release signature.
- Trust is unchanged in kind: `install.sh` was already trusted through HTTPS to GitHub; the cosign it runs is fixed by
  a hash inside that same file. cosign v3.1.6 verifies bundles signed by the release workflow's cosign v2.5.2
  (checked against release v0.1.2).
- An install without cosign also downloads one cosign binary (tens of MB) from GitHub; air-gapped servers need cosign
  installed, `MOOONI_COSIGN_URL`, or `MOOONI_SKIP_SIGNATURE=1`.
- Already published releases still carry the old `install.sh`; the change reaches users with the next release.
