#!/bin/sh
# Runs the Go toolchain in Docker (no local Go install needed). Module/build caches live in a named volume.
# Usage: ./go.sh test ./...   |   ./go.sh build ./cmd/moooni-agent
exec docker run --rm -v "$(cd "$(dirname "$0")" && pwd)":/src -w /src -v moooni-go-cache:/go -e GOCACHE=/go/cache \
  -e CGO_ENABLED=0 -e GOOS -e GOARCH golang:1.23-alpine go "$@"
