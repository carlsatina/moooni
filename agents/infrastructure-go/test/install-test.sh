#!/bin/sh
# Tests install.sh on Linux (Alpine in Docker) against the release files in dist/ (run ./build.sh first; set VERSION
# to the version they were built with, default v0.0.0-test), served
# over HTTP inside the container. cosign is replaced by a stub that records its arguments and passes or fails.
set -eu
cd "$(dirname "$0")/.."
[ -f dist/SHA256SUMS ] || { echo "run ./build.sh first" >&2; exit 1; }
# Release copies on the host: good/ as built, bad/ with a tampered binary; served by Python on a free port.
SRV="$(mktemp -d)"
mkdir -p "$SRV/good" "$SRV/bad"
cp dist/* "$SRV/good/" && echo "bundle" > "$SRV/good/SHA256SUMS.sigstore.json"
cp "$SRV/good/"* "$SRV/bad/"
for a in amd64 arm64; do printf "x" >> "$SRV/bad/moooni-agent-linux-$a"; done
mkdir -p "$SRV/nobundle" && cp dist/* "$SRV/nobundle/"  # unsigned: no SHA256SUMS.sigstore.json
PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
python3 -m http.server "$PORT" --bind 0.0.0.0 --directory "$SRV" >/dev/null 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$SRV"' EXIT INT TERM
sleep 1
docker run --rm --add-host=host.docker.internal:host-gateway -e PORT="$PORT" -e VERSION="${VERSION:-v0.0.0-test}" -v "$PWD/install.sh:/install.sh:ro" alpine:3 sh -euc '
  pass() { echo "ok - $1"; }
  fail() { echo "FAILED - $1" >&2; exit 1; }
  mkdir -p /stub
  SRV=http://host.docker.internal:$PORT
  export MOOONI_RELEASE_URL=$SRV/good
  run() { sh /install.sh > /tmp/out 2>&1; }

  run && fail "installs without cosign" || grep -q "cosign is required" /tmp/out && pass "refuses without cosign"

  printf "#!/bin/sh\necho \"\$@\" > /tmp/cosign-args\nexit \${COSIGN_RESULT:-0}\n" > /stub/cosign && chmod +x /stub/cosign
  export PATH="/stub:$PATH"
  COSIGN_RESULT=1 run && fail "installs with a bad signature" || grep -q "not signed by the carlsatina/moooni release workflow" /tmp/out && pass "refuses a bad signature"
  [ ! -e /usr/local/bin/moooni-agent ] || fail "binary installed after a failed check"

  MOOONI_URL="https://x.test\nMOOONI_API_KEY=evil" run && fail "accepts a URL with a newline" || pass "rejects malformed MOOONI_URL"
  MOOONI_API_KEY="mk_agt_x; rm -rf /" run && fail "accepts a malformed key" || pass "rejects malformed MOOONI_API_KEY"

  mkdir -p /etc/systemd  # systemd layout present, but not running (container)
  MOOONI_URL=https://monitor.acme.test MOOONI_API_KEY=mk_agt_0123456789abcdef run || { cat /tmp/out; fail "install"; }
  grep -q -- "--certificate-identity-regexp ^https://github.com/carlsatina/moooni/\\\\.github/workflows/release\\\\.yml@refs/tags/v" /tmp/cosign-args || { cat /tmp/cosign-args; fail "cosign identity"; }
  grep -q -- "--certificate-oidc-issuer https://token.actions.githubusercontent.com" /tmp/cosign-args || fail "cosign issuer"
  [ "$(/usr/local/bin/moooni-agent -version)" = "$VERSION" ] || fail "installed version"
  [ "$(stat -c %a /etc/moooni-agent)" = 700 ] && [ "$(stat -c %a /etc/moooni-agent/agent.env)" = 600 ] || fail "config permissions"
  grep -qx "MOOONI_URL=https://monitor.acme.test" /etc/moooni-agent/agent.env && grep -qx "MOOONI_API_KEY=mk_agt_0123456789abcdef" /etc/moooni-agent/agent.env || fail "config values"
  [ -f /etc/systemd/system/moooni-agent.service ] || fail "systemd unit"
  grep -q "systemctl enable --now moooni-agent" /tmp/out || fail "start hint without systemd"
  pass "installs verified files with the given configuration"

  echo "MOOONI_ENVIRONMENT=prod" >> /etc/moooni-agent/agent.env
  run || fail "reinstall"
  grep -qx "MOOONI_API_KEY=mk_agt_0123456789abcdef" /etc/moooni-agent/agent.env && grep -qx "MOOONI_ENVIRONMENT=prod" /etc/moooni-agent/agent.env || fail "kept config"
  MOOONI_API_KEY=mk_agt_rotated12345 run || fail "key rotation"
  grep -qx "MOOONI_API_KEY=mk_agt_rotated12345" /etc/moooni-agent/agent.env && [ "$(grep -c "^MOOONI_API_KEY=" /etc/moooni-agent/agent.env)" = 1 ] || fail "rotated key"
  pass "upgrades keep the configuration; a new key replaces the old one"

  before="$(sha256sum /usr/local/bin/moooni-agent)"
  MOOONI_RELEASE_URL=$SRV/bad run && fail "installs a tampered binary" || grep -q "checksum mismatch" /tmp/out && pass "refuses a tampered binary"
  [ "$(sha256sum /usr/local/bin/moooni-agent)" = "$before" ] || fail "binary replaced after a failed check"

  PATH="${PATH#/stub:}" MOOONI_RELEASE_URL=$SRV/nobundle MOOONI_SKIP_SIGNATURE=1 run || { cat /tmp/out; fail "skip signature"; }
  grep -q "WARNING: signature check skipped" /tmp/out && pass "MOOONI_SKIP_SIGNATURE=1 installs on checksums, with a warning"
  MOOONI_VERSION="latest; echo" run && fail "accepts a malformed version" || pass "rejects malformed MOOONI_VERSION"
  echo "all install tests passed"
'
