# moooni-agent

Host and container metrics for Moooni. A single static Go binary (~6 MB, Linux amd64/arm64) that sends:

- **Host metrics** every `MOOONI_INTERVAL` (30 s): CPU (user/system/iowait/steal), load, memory, swap, disk usage per
  mount (+ inodes), disk I/O, network per interface, temperatures, process count, uptime.
- **Container metrics** (Docker module): per container CPU, memory, network, block I/O, state, health, restarts,
  exit code / out-of-memory kill / finish time of stopped containers,
  Compose project/service. Read-only Engine API calls (`/version`, `/containers/json`, `/containers/{id}/json`,
  one-shot `/stats`) over the Unix socket or a socket proxy.
- **Heartbeats** every 60 s with the inventory (OS, kernel, CPU model, memory, boot time, agent and Docker state).
  The server registers the host from its first heartbeat and marks it offline after 3 missed intervals.

Delivery: gzip batches to `POST /api/v1/ingest/events` with an **Agent** API key; exponential backoff with jitter,
`Retry-After` honoured; while the server is unreachable batches go to a bounded on-disk buffer
(`MOOONI_BUFFER_MAX_MB`, oldest dropped first) and are replayed oldest-first after reconnecting. Every event has a
UUIDv7 `event_id`, so retries never duplicate data. `SIGTERM` stops cleanly.

Measured (see `tests/performance/reports/agent-*.md`): ~7 MB memory, ~0.2–0.3 % of one core with the Docker module on.

## Configuration (environment)

| Variable | Default | |
|---|---|---|
| `MOOONI_URL` | — (required) | Base URL of your Moooni server |
| `MOOONI_API_KEY` | — (required) | An **Agent** key of the project the server belongs to |
| `MOOONI_ENVIRONMENT` | — | e.g. `production` |
| `MOOONI_INTERVAL` | `30s` | metric interval (min 5 s) |
| `MOOONI_HEARTBEAT_INTERVAL` | `60s` | min 10 s |
| `MOOONI_HOST_ID` | `/etc/machine-id` | stable identity; falls back to the hostname |
| `MOOONI_HOSTNAME` | host name | display name |
| `MOOONI_DOCKER` | `true` | Docker module (disabled quietly when the socket is unreachable; retried every 5 min) |
| `MOOONI_DOCKER_SOCKET` | `/var/run/docker.sock` | or `http://docker-socket-proxy:2375` |
| `MOOONI_DOCKER_LOGS` | `false` | ship container stdout/stderr as logs (searchable in Logs, service = Compose service or container name) |
| `MOOONI_DOCKER_LOGS_INTERVAL` | `10s` | how often new lines are read (min 2s) |
| `MOOONI_DOCKER_LOGS_INCLUDE` / `_EXCLUDE` | all / none | comma-separated container name prefixes |
| `MOOONI_BUFFER_DIR` | `$STATE_DIRECTORY/buffer` or `/var/lib/moooni-agent/buffer` | |
| `MOOONI_BUFFER_MAX_MB` | `64` | ≈ days of metrics for one host |
| `MOOONI_HOST_ROOT` | — | where the host's `/` is mounted when the agent runs in a container (e.g. `/host`) |
| `MOOONI_EXCLUDE_FS` | pseudo file systems | comma-separated file system types to skip |
| `MOOONI_DEBUG` | `false` | |

`moooni-agent -once` prints one sample as JSON without sending anything (no key needed); `-version` prints the version.

## Install

### Install script (recommended)
```sh
curl -fsSL https://github.com/carlsatina/moooni/releases/latest/download/install.sh \
  | sudo MOOONI_URL=https://monitor.example.com MOOONI_API_KEY=mk_agt_… sh
```
The script downloads the release for the server's architecture, verifies `SHA256SUMS` with
[cosign](https://docs.sigstore.dev/cosign/) (it must be signed by this repository's release workflow for exactly the
release being installed, and the binary must report that version; if cosign is not installed, a pinned release is
downloaded into a temporary directory, checked against a SHA-256 in the script and removed afterwards, ADR 0048),
checks every file against it, then installs the binary, `/etc/moooni-agent/agent.env`
(0600; kept on upgrades, `MOOONI_URL` / `MOOONI_API_KEY` replaced when given) and the systemd unit, and starts the
service. Rerun it to upgrade. Downloads use HTTPS only. Options: `MOOONI_VERSION=v0.2.0` (pin a release; default:
the latest, looked up through the GitHub API), `MOOONI_NO_START=1`, `MOOONI_RELEASE_URL` (a mirror; needs
`MOOONI_VERSION`, and `MOOONI_ALLOW_HTTP=1` if the mirror is plain http on a trusted network),
`MOOONI_COSIGN_URL` (fetch the pinned cosign from a mirror; same checksum), `MOOONI_SKIP_SIGNATURE=1` (checksums
only; not recommended).

Verify a release by hand:
```sh
TAG=v0.2.0   # the release you downloaded
cosign verify-blob --bundle SHA256SUMS.sigstore.json SHA256SUMS \
  --certificate-identity "https://github.com/carlsatina/moooni/.github/workflows/release.yml@refs/tags/$TAG" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum -c --ignore-missing SHA256SUMS
```

### systemd by hand
```sh
sudo install -m 0755 moooni-agent-linux-amd64 /usr/local/bin/moooni-agent
sudo install -d -m 0700 /etc/moooni-agent
sudo install -m 0600 deploy/agent.env.example /etc/moooni-agent/agent.env   # set MOOONI_URL and MOOONI_API_KEY
sudo install -m 0644 deploy/moooni-agent.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now moooni-agent
```
The unit runs as a dynamic unprivileged user with a hardened sandbox, a 64 MB memory cap and the `docker` group
for read access to the socket. Remove `SupplementaryGroups=docker` and use a socket proxy for tighter control.

### Container
```sh
docker run -d --name moooni-agent --restart unless-stopped \
  -e MOOONI_URL=https://monitor.example.com -e MOOONI_API_KEY=mk_agt_… -e MOOONI_HOST_ROOT=/host \
  -v /:/host:ro -v /var/run/docker.sock:/var/run/docker.sock:ro --group-add "$(stat -c %g /var/run/docker.sock)" \
  --pid host -v moooni-agent:/var/lib/moooni-agent moooni-agent
```
The image is distroless and runs as UID 65532. `--pid host` and the read-only host mount give host-level process,
disk and network figures instead of the container's own.

**Docker socket access.** Read access to the socket is effectively root on the host. Prefer a socket proxy that
allows only `GET /version`, `/containers` and `/containers/*/stats|json` (plus `/containers/*/logs` with `MOOONI_DOCKER_LOGS`) (for example
`tecnativa/docker-socket-proxy` with `CONTAINERS=1`), and set `MOOONI_DOCKER_SOCKET=http://proxy:2375`.
On Docker Desktop (macOS/Windows) the socket inside containers is root-only, so a non-root agent cannot read it.

## Build
Go runs in Docker; no local toolchain is needed.
```sh
./go.sh test ./...          # unit tests
./build.sh                  # dist/moooni-agent-linux-{amd64,arm64} + SHA256SUMS
docker build -t moooni-agent .   # image (add --platform linux/amd64,linux/arm64 with buildx for both)
```

## Container logs
With `MOOONI_DOCKER_LOGS=true` the agent reads new lines of every running container (or those matching
`MOOONI_DOCKER_LOGS_INCLUDE`) through the read-only Engine API (`/containers/{id}/logs`) and sends them as `LOG` events
with `container_id`, the container name / image / Compose project and the stream as attributes. Collection starts
when a container is first seen — earlier history is not replayed — and continues without gaps or duplicates while
the agent runs; lines produced while the agent is stopped are not read. The level is inferred from the line
(`"level":"error"`, `level=warn`, `ERROR …`, `panic:` …); everything else is `INFO`. At most 1 000 lines per container
per poll and 16 KB per line. With a socket proxy, `/containers/{id}/logs` is covered by the same `CONTAINERS=1` permission. Exclude the agent's own container if it logs
at debug level.
