#!/bin/sh
# Moooni agent installer (ADR 0033, 0048). Downloads a release from GitHub, verifies its signature (cosign, keyless) and
# checksums, then installs the binary, its configuration and the systemd service. Without cosign on the server it
# downloads a pinned cosign release into a temporary directory, checks it against the SHA-256 below, uses it and
# deletes it afterwards.
#
#   curl -fsSL https://github.com/carlsatina/moooni/releases/latest/download/install.sh \
#     | sudo MOOONI_URL=https://monitor.example.com MOOONI_API_KEY=mk_agt_… sh
#
# Settings (environment):
#   MOOONI_URL, MOOONI_API_KEY  written to the agent configuration (kept from an earlier install when omitted)
#   MOOONI_VERSION              release tag such as v0.2.0 (default: the latest release)
#   MOOONI_SKIP_SIGNATURE=1     checksums only, without cosign (not recommended)
#   MOOONI_COSIGN_URL           download the pinned cosign from this URL instead of GitHub (it must still match the
#                               pinned checksum)
#   MOOONI_NO_START=1           install without enabling or starting the service
#   MOOONI_RELEASE_URL          download from this base URL instead of GitHub (mirrors); needs MOOONI_VERSION
#   MOOONI_ALLOW_HTTP=1         allow a plain-http MOOONI_RELEASE_URL (a mirror on a trusted network only)
#   MOOONI_BIN_DIR, MOOONI_CONFIG_DIR, MOOONI_SYSTEMD_DIR  install locations
#
# The signature must come from the release workflow run for exactly the requested tag, and the binary must report
# that version, so an older (validly signed) release cannot be passed off as the one asked for.
set -eu

REPO="carlsatina/moooni"
SIGNER_PREFIX="https://github.com/${REPO}/.github/workflows/release.yml@refs/tags/"
ISSUER="https://token.actions.githubusercontent.com"
# Used only when cosign is not installed. Update all three together (cosign_checksums.txt of the release).
COSIGN_VERSION="v3.1.6"
COSIGN_SHA256_amd64="318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6"
COSIGN_SHA256_arm64="bbb2ebc765f483cf9fac42da8763dddc2b55b350ee12ea0c44a520a6d6d52334"
BIN_DIR="${MOOONI_BIN_DIR:-/usr/local/bin}"
CONFIG_DIR="${MOOONI_CONFIG_DIR:-/etc/moooni-agent}"
SYSTEMD_DIR="${MOOONI_SYSTEMD_DIR:-/etc/systemd/system}"

say() { printf '%s\n' "moooni-agent: $*" >&2; }
die() { say "error: $*"; exit 1; }

# ---- platform ------------------------------------------------------------------------------------------------
[ "$(uname -s)" = "Linux" ] || die "the agent runs on Linux only (found $(uname -s))"
case "$(uname -m)" in
  x86_64 | amd64) ARCH=amd64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) die "unsupported CPU architecture: $(uname -m) (amd64 and arm64 are available)" ;;
esac
BINARY="moooni-agent-linux-${ARCH}"

# ---- inputs --------------------------------------------------------------------------------------------------
URL="${MOOONI_URL:-}"
KEY="${MOOONI_API_KEY:-}"
# Validated strictly: they are written into a configuration file.
if [ -n "$URL" ]; then
  printf '%s' "$URL" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$' || die "MOOONI_URL must be an http(s) URL such as https://monitor.example.com"
fi
if [ -n "$KEY" ]; then
  printf '%s' "$KEY" | grep -Eq '^mk_[A-Za-z0-9_]{8,200}$' || die "MOOONI_API_KEY does not look like a Moooni API key (mk_…)"
fi
VERSION="${MOOONI_VERSION:-latest}"
valid_tag() { printf '%s' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$'; }
if [ "$VERSION" != "latest" ]; then
  valid_tag "$VERSION" || die "MOOONI_VERSION must be a release tag such as v0.2.0"
fi
HTTP_OK=0
if [ -n "${MOOONI_RELEASE_URL:-}" ]; then
  BASE="${MOOONI_RELEASE_URL%/}"
  [ "$VERSION" != "latest" ] || die "MOOONI_RELEASE_URL needs MOOONI_VERSION (the exact release tag the mirror serves)"
  case "$BASE" in
    https://*) ;;
    http://*) [ "${MOOONI_ALLOW_HTTP:-}" = "1" ] || die "MOOONI_RELEASE_URL must be https (set MOOONI_ALLOW_HTTP=1 only for a mirror on a trusted network)"; HTTP_OK=1 ;;
    *) die "MOOONI_RELEASE_URL must be an https URL" ;;
  esac
fi

# ---- download ------------------------------------------------------------------------------------------------
# HTTPS only (redirects included), unless a plain-http mirror was allowed explicitly.
if [ "$HTTP_OK" = "1" ]; then PROTO='=https,http'; else PROTO='=https'; fi
if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --proto "$PROTO" --proto-redir "$PROTO" --retry 3 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  if [ "$HTTP_OK" = "0" ] && wget --help 2>&1 | grep -q -- '--https-only'; then
    fetch() { wget -q --https-only -O "$2" "$1"; }
  else
    fetch() { wget -q -O "$2" "$1"; }
  fi
else
  die "curl or wget is required"
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }

# cosign from PATH, or the pinned release downloaded into $TMP and checked against its pinned checksum.
COSIGN=""
find_cosign() {
  if command -v cosign >/dev/null 2>&1; then COSIGN="cosign"; return; fi
  url="${MOOONI_COSIGN_URL:-https://github.com/sigstore/cosign/releases/download/${COSIGN_VERSION}/cosign-linux-${ARCH}}"
  say "cosign not found; downloading cosign ${COSIGN_VERSION} for this check only"
  fetch "$url" "${TMP}/cosign" || die "could not download cosign from ${url}; install cosign (https://docs.sigstore.dev/cosign/system_config/installation/) or set MOOONI_SKIP_SIGNATURE=1 to rely on checksums only"
  eval "want=\$COSIGN_SHA256_${ARCH}"
  [ "$(sha256 "${TMP}/cosign")" = "$want" ] || die "the downloaded cosign does not match the pinned checksum for ${COSIGN_VERSION}; refusing to install"
  chmod 0755 "${TMP}/cosign"
  COSIGN="${TMP}/cosign"
}
if [ -z "${MOOONI_RELEASE_URL:-}" ]; then
  if [ "$VERSION" = "latest" ]; then
    fetch "https://api.github.com/repos/${REPO}/releases/latest" "${TMP}/latest.json" || die "could not look up the latest release of ${REPO}"
    VERSION="$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${TMP}/latest.json" | head -n 1)"
    valid_tag "$VERSION" || die "could not read the latest release tag of ${REPO}"
  fi
  BASE="https://github.com/${REPO}/releases/download/${VERSION}"
fi
say "downloading ${BINARY} ${VERSION} from ${BASE}"
for f in SHA256SUMS SHA256SUMS.sigstore.json "$BINARY" moooni-agent.service agent.env.example; do
  if ! fetch "${BASE}/${f}" "${TMP}/${f}"; then
    if [ "$f" = "SHA256SUMS.sigstore.json" ] && [ "${MOOONI_SKIP_SIGNATURE:-}" = "1" ]; then continue; fi
    die "could not download ${BASE}/${f}"
  fi
done

# ---- verify --------------------------------------------------------------------------------------------------
cd "$TMP"
if [ "${MOOONI_SKIP_SIGNATURE:-}" = "1" ]; then
  say "WARNING: signature check skipped (MOOONI_SKIP_SIGNATURE=1); only checksums are verified"
else
  find_cosign
  "$COSIGN" verify-blob --bundle SHA256SUMS.sigstore.json --certificate-identity "${SIGNER_PREFIX}${VERSION}" \
    --certificate-oidc-issuer "$ISSUER" SHA256SUMS >/dev/null 2>&1 \
    || die "SHA256SUMS is not signed by the ${REPO} release workflow for ${VERSION}; refusing to install"
  say "signature verified (release workflow of ${REPO}, ${VERSION})"
fi
for f in "$BINARY" moooni-agent.service agent.env.example; do
  expected="$(awk -v f="$f" '$2 == f || $2 == "*"f { print $1 }' SHA256SUMS)"
  [ -n "$expected" ] || die "${f} is not listed in SHA256SUMS"
  [ "$expected" = "$(sha256 "$f")" ] || die "checksum mismatch for ${f}; refusing to install"
done
chmod 0755 "$BINARY"
NEW_VERSION="$(./"$BINARY" -version 2>/dev/null)" || die "the downloaded binary does not run on this system"
[ "$NEW_VERSION" = "$VERSION" ] || die "the downloaded binary is ${NEW_VERSION}, not the requested ${VERSION}; refusing to install"
say "checksums verified (${NEW_VERSION})"

# ---- install -------------------------------------------------------------------------------------------------
[ -w "$(dirname "$BIN_DIR")" ] || [ -w "$BIN_DIR" ] || die "no permission to write ${BIN_DIR}; run with sudo"
mkdir -p "$BIN_DIR"
# Replace atomically: a running agent keeps its old file until restarted.
cp "$BINARY" "${BIN_DIR}/.moooni-agent.new" && chmod 0755 "${BIN_DIR}/.moooni-agent.new" && mv -f "${BIN_DIR}/.moooni-agent.new" "${BIN_DIR}/moooni-agent"

umask 077
mkdir -p "$CONFIG_DIR"
chmod 0700 "$CONFIG_DIR"
ENV_FILE="${CONFIG_DIR}/agent.env"
if [ ! -f "$ENV_FILE" ]; then
  cp agent.env.example "$ENV_FILE"
  say "created ${ENV_FILE}"
fi
set_var() {
  if grep -q "^$1=" "$ENV_FILE"; then
    awk -v k="$1" -v v="$2" 'BEGIN { FS = OFS = "=" } $1 == k { print k "=" v; next } { print }' "$ENV_FILE" > "${ENV_FILE}.new"
    mv -f "${ENV_FILE}.new" "$ENV_FILE"
  else
    printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
  fi
}
[ -z "$URL" ] || set_var MOOONI_URL "$URL"
[ -z "$KEY" ] || set_var MOOONI_API_KEY "$KEY"
chmod 0600 "$ENV_FILE"
if grep -q '^MOOONI_API_KEY=mk_agt_replace_me' "$ENV_FILE" || grep -q '^MOOONI_URL=https://monitor.example.com' "$ENV_FILE"; then
  CONFIGURED=0
  say "set MOOONI_URL and MOOONI_API_KEY in ${ENV_FILE} (or rerun with them in the environment)"
else
  CONFIGURED=1
fi

umask 022
if [ -d "$(dirname "$SYSTEMD_DIR")" ]; then
  mkdir -p "$SYSTEMD_DIR"
  cp moooni-agent.service "${SYSTEMD_DIR}/moooni-agent.service"
  chmod 0644 "${SYSTEMD_DIR}/moooni-agent.service"
fi
if [ "${MOOONI_NO_START:-}" = "1" ] || ! command -v systemctl >/dev/null 2>&1 || [ ! -d /run/systemd/system ]; then
  say "installed ${BIN_DIR}/moooni-agent ${NEW_VERSION}; start it with: systemctl enable --now moooni-agent"
elif [ "$CONFIGURED" = "1" ]; then
  systemctl daemon-reload
  systemctl enable moooni-agent >/dev/null 2>&1
  systemctl restart moooni-agent
  say "installed ${NEW_VERSION} and started the service (journalctl -u moooni-agent -f for its log)"
else
  systemctl daemon-reload
  say "installed ${NEW_VERSION}; the service starts once configured: systemctl enable --now moooni-agent"
fi
