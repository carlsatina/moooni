#!/bin/sh
# Moooni agent installer (ADR 0033). Downloads a release from GitHub, verifies its signature (cosign, keyless) and
# checksums, then installs the binary, its configuration and the systemd service.
#
#   curl -fsSL https://github.com/carlsatina/moooni/releases/latest/download/install.sh \
#     | sudo MOOONI_URL=https://monitor.example.com MOOONI_API_KEY=mk_agt_… sh
#
# Settings (environment):
#   MOOONI_URL, MOOONI_API_KEY  written to the agent configuration (kept from an earlier install when omitted)
#   MOOONI_VERSION              release tag such as v0.2.0 (default: the latest release)
#   MOOONI_SKIP_SIGNATURE=1     checksums only, without cosign (not recommended)
#   MOOONI_NO_START=1           install without enabling or starting the service
#   MOOONI_RELEASE_URL          download from this base URL instead of GitHub (mirrors)
#   MOOONI_BIN_DIR, MOOONI_CONFIG_DIR, MOOONI_SYSTEMD_DIR  install locations
set -eu

REPO="carlsatina/moooni"
SIGNER="^https://github.com/${REPO}/\.github/workflows/release\.yml@refs/tags/v"
ISSUER="https://token.actions.githubusercontent.com"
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
if [ "$VERSION" != "latest" ]; then
  printf '%s' "$VERSION" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$' || die "MOOONI_VERSION must be a release tag such as v0.2.0"
fi
if [ -n "${MOOONI_RELEASE_URL:-}" ]; then
  BASE="${MOOONI_RELEASE_URL%/}"
elif [ "$VERSION" = "latest" ]; then
  BASE="https://github.com/${REPO}/releases/latest/download"
else
  BASE="https://github.com/${REPO}/releases/download/${VERSION}"
fi

# ---- download ------------------------------------------------------------------------------------------------
if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --proto '=https,http' --retry 3 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q -O "$2" "$1"; }
else
  die "curl or wget is required"
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM
say "downloading ${BINARY} from ${BASE}"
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
elif command -v cosign >/dev/null 2>&1; then
  cosign verify-blob --bundle SHA256SUMS.sigstore.json --certificate-identity-regexp "$SIGNER" \
    --certificate-oidc-issuer "$ISSUER" SHA256SUMS >/dev/null 2>&1 \
    || die "SHA256SUMS is not signed by the ${REPO} release workflow; refusing to install"
  say "signature verified (release workflow of ${REPO})"
else
  die "cosign is required to verify the release signature (https://docs.sigstore.dev/cosign/system_config/installation/); set MOOONI_SKIP_SIGNATURE=1 to rely on checksums only"
fi
for f in "$BINARY" moooni-agent.service agent.env.example; do
  expected="$(awk -v f="$f" '$2 == f || $2 == "*"f { print $1 }' SHA256SUMS)"
  [ -n "$expected" ] || die "${f} is not listed in SHA256SUMS"
  if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$f" | awk '{print $1}')"; else actual="$(shasum -a 256 "$f" | awk '{print $1}')"; fi
  [ "$expected" = "$actual" ] || die "checksum mismatch for ${f}; refusing to install"
done
chmod 0755 "$BINARY"
NEW_VERSION="$(./"$BINARY" -version 2>/dev/null)" || die "the downloaded binary does not run on this system"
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
