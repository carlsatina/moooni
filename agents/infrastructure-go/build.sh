#!/bin/sh
# Cross-compiles static binaries for linux/amd64 and linux/arm64 into dist/ (Go runs in Docker; see go.sh).
set -eu
cd "$(dirname "$0")"
VERSION="${VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo dev)}"
mkdir -p dist
for arch in amd64 arm64; do
  GOOS=linux GOARCH=$arch ./go.sh build -trimpath -ldflags "-s -w -X main.version=$VERSION" -o "dist/moooni-agent-linux-$arch" ./cmd/moooni-agent
done
(cd dist && sha256sum moooni-agent-linux-* > SHA256SUMS 2>/dev/null || shasum -a 256 moooni-agent-linux-* > SHA256SUMS)
ls -l dist
