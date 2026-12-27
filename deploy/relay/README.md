# Bosun live relay

The image runs the stateless Bosun WebSocket relay as UID/GID `65532` with a read-only root filesystem and a single TCP port, `3000`. The relay forwards end-to-end encrypted traffic and requires no database or persistent container storage. Run one replica, or several with a shared Redis as described in [Running several replicas](../../docs/high-availability.md).

The `latest` tag tracks the last stable release that passed the registry smoke test. Prereleases have their own version tags. Use a version tag or digest for repeatable deployments.

Set the API service's HTTPS origin (`BOSUN_API_ORIGIN`, or legacy `BOSUN_ACCOUNT_ORIGIN`) and the relay's public WSS origin without paths or trailing slashes. The API service (`bosun-api`) must issue relay access tokens with the exact public WSS origin as their audience. Put a TLS reverse proxy on the same host and forward `/ws` with WebSocket upgrades to `127.0.0.1:3000`.

Save the API service's relay verification keys as `relay-public-keys.json`, readable by the container. The file is a JSON object mapping each signing key ID to the unpadded base64url encoding of its raw 32-byte Ed25519 **public** key. Keep the signing key on `bosun-api`.

```sh
export BOSUN_RELAY_IMAGE=ghcr.io/bosun-hq/bosun-relay:latest
export BOSUN_API_ORIGIN=https://accounts.example.test
export BOSUN_LIVE_RELAY_ORIGIN=wss://relay.example.test
chmod 0644 relay-public-keys.json
```

## Docker

```sh
docker run -d --name bosun-relay --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true --stop-timeout 15 \
  --restart unless-stopped --publish 127.0.0.1:3000:3000 \
  -e BOSUN_API_ORIGIN -e BOSUN_LIVE_RELAY_ORIGIN \
  -e BOSUN_RELAY_PUBLIC_KEYS_FILE=/etc/bosun/relay-public-keys.json \
  --mount "type=bind,source=$PWD/relay-public-keys.json,target=/etc/bosun/relay-public-keys.json,readonly" \
  "$BOSUN_RELAY_IMAGE"
```

## Docker Compose

Save `compose.yaml` below next to the public key file. Run `docker compose up -d` with the settings exported above.

```yaml
services:
  relay:
    image: ${BOSUN_RELAY_IMAGE:?Set BOSUN_RELAY_IMAGE}
    user: "65532:65532"
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    ports: ["127.0.0.1:3000:3000"]
    environment:
      BOSUN_API_ORIGIN: ${BOSUN_API_ORIGIN:-${BOSUN_ACCOUNT_ORIGIN:?Set BOSUN_API_ORIGIN (or legacy BOSUN_ACCOUNT_ORIGIN)}}
      BOSUN_LIVE_RELAY_ORIGIN: ${BOSUN_LIVE_RELAY_ORIGIN:?Set BOSUN_LIVE_RELAY_ORIGIN}
      BOSUN_RELAY_PUBLIC_KEYS_FILE: /etc/bosun/relay-public-keys.json
    volumes:
      - type: bind
        source: ./relay-public-keys.json
        target: /etc/bosun/relay-public-keys.json
        read_only: true
        bind:
          create_host_path: false
    stop_grace_period: 15s
    restart: unless-stopped
```

## Rootless Podman

Run this as the user who will own the service on a Linux host with rootless Quadlet support. Save the unit as `~/.config/containers/systemd/bosun-relay.container`, then set `Image` and both origins in the unit. [Quadlet documentation](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html)

```ini
[Unit]
Description=Bosun live relay

[Container]
Image=ghcr.io/bosun-hq/bosun-relay:latest
User=65532
Group=65532
ReadOnly=true
DropCapability=all
NoNewPrivileges=true
PublishPort=127.0.0.1:3000:3000
Environment=BOSUN_API_ORIGIN=https://accounts.example.test
Environment=BOSUN_LIVE_RELAY_ORIGIN=wss://relay.example.test
Environment=BOSUN_RELAY_PUBLIC_KEYS_FILE=/etc/bosun/relay-public-keys.json
Volume=%h/.config/bosun/relay-public-keys.json:/etc/bosun/relay-public-keys.json:ro,Z
StopTimeout=15

[Service]
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
install -d "$HOME/.config/bosun"
install -m 0644 relay-public-keys.json "$HOME/.config/bosun/relay-public-keys.json"
systemctl --user daemon-reload
systemctl --user start bosun-relay.service
```

Check readiness with `curl --fail http://127.0.0.1:3000/health/ready`. `/health/live` answers as long as the process runs. When a key file is replaced on disk, recreate the container so its bind mount points to the new file. On SIGTERM the relay drains its connections and closes active WebSockets with code `1012` and a `going_away:<retry-ms>` reason so clients can reconnect after the suggested delay.

## Publish the images

The [server image workflow](https://github.com/bosun-hq/bosun/blob/main/.github/workflows/relay-image.yml) in `bosun-hq/bosun` publishes
`ghcr.io/bosun-hq/bosun-relay` and `ghcr.io/bosun-hq/bosun-api` for Linux
amd64 and arm64 when a version tag is pushed: `v1.2.3` publishes `v1.2.3`, and
`rc/1.2.3-rc.1` publishes `v1.2.3-rc.1`. The tag must be on `main` and match the
version in `apps/bosund/package.json`. A manual run from `main` is still possible. The
publishing job uses the repository's automatic `GITHUB_TOKEN` with
`packages: write` and promotes each verified stable digest to `latest`.

On the first push, GHCR creates private packages. For unauthenticated pulls,
set both packages to public in their GitHub package settings after verifying
the release. [GitHub package visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#configuring-visibility-of-packages-for-an-organization).
