# Installing the infrastructure agent

The agent (`agents/infrastructure-go`) reports host metrics, Docker containers and optionally container logs from
Linux servers. Full reference (every setting, buffering, measured overhead): the
[agent README](../../agents/infrastructure-go/README.md).

## 1. Create a key

In Moooni, open Projects → the project the servers belong to → **Ingestion keys** → **New key**, type **Infrastructure agent**. One key can serve many servers;
each server registers itself with its first heartbeat (Infrastructure page).

## 2. Install

Linux (amd64 or arm64) with systemd:

```sh
curl -fsSL https://github.com/carlsatina/moooni/releases/latest/download/install.sh \
  | sudo MOOONI_URL=https://monitor.example.com MOOONI_API_KEY=mk_agt_… sh
```

The script verifies the release signature (cosign: signed by the project's release workflow for exactly that
release), every file's checksum and the binary's version before installing, and downloads over HTTPS only; see ADR 0033 and the README for verifying by hand, pinning a version
(`MOOONI_VERSION=v0.2.0`) or installing without systemd. No need to install cosign: if the server has none, the
script downloads a pinned cosign release for the check, verifies it against a checksum in the script and deletes it
afterwards (ADR 0048). `MOOONI_SKIP_SIGNATURE=1` skips the signature (checksums only; not recommended).

Other ways: run the container image built from `agents/infrastructure-go/Dockerfile`, or copy the binary and unit by
hand (README).

## 3. Check

```sh
systemctl status moooni-agent
journalctl -u moooni-agent -f          # "moooni-agent started", then nothing unless something fails
moooni-agent -once                     # prints one sample as JSON, sends nothing
```

The server appears on the Infrastructure page within a minute.

## Docker access

Container metrics read the Docker socket. Read access to it is effectively root on the host. The unit adds the agent
to the `docker` group; tighter: a socket proxy that allows only the read-only endpoints the agent uses, then
`MOOONI_DOCKER_SOCKET=http://proxy:2375` (README, "Docker socket access"). Set `MOOONI_DOCKER=false` to turn the
module off.

## Upgrade and uninstall

Upgrade: run the install command again (configuration in `/etc/moooni-agent/agent.env` is kept).

Uninstall:
```sh
sudo systemctl disable --now moooni-agent
sudo rm -f /usr/local/bin/moooni-agent /etc/systemd/system/moooni-agent.service
sudo rm -rf /etc/moooni-agent /var/lib/moooni-agent    # configuration and the send buffer
sudo systemctl daemon-reload
```
Then revoke the key in Moooni if no other server uses it. The server stays listed (offline) with its history until
retention removes the data.
