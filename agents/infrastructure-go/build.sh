#!/bin/sh
# Builds the agent release files into dist/ (ADR 0033): static binaries for linux/amd64 and linux/arm64, the
# installer, the systemd unit and the configuration example, plus SHA256SUMS over all of them.
# Go runs in Docker (see go.sh). The release workflow signs SHA256SUMS afterwards (cosign, keyless).
set -eu
cd "$(dirname "$0")"
VERSION="${VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo dev)}"
rm -rf dist && mkdir -p dist
for arch in amd64 arm64; do
  GOOS=linux GOARCH=$arch ./go.sh build -trimpath -buildvcs=false -ldflags "-s -w -X main.version=$VERSION" -o "dist/moooni-agent-linux-$arch" ./cmd/moooni-agent
done
cp install.sh deploy/moooni-agent.service deploy/agent.env.example dist/
chmod 0755 dist/install.sh
cd dist
FILES="moooni-agent-linux-amd64 moooni-agent-linux-arm64 install.sh moooni-agent.service agent.env.example"
# shellcheck disable=SC2086
if command -v sha256sum >/dev/null 2>&1; then sha256sum $FILES > SHA256SUMS; else shasum -a 256 $FILES > SHA256SUMS; fi
ls -l
