#!/usr/bin/env bash
set -euo pipefail

service=$1
image=$2
scratch=$(mktemp -d)
container="bosun-${service}-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$$"
cleanup() {
  docker rm --force "$container" >/dev/null 2>&1 || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT

case "$service" in
  relay)
    printf '{}\n' > "$scratch/keys.json"
    chmod 0644 "$scratch/keys.json"
    config=(
      --env BOSUN_API_ORIGIN=https://accounts.example.com
      --env BOSUN_LIVE_RELAY_ORIGIN=wss://relay.example.com
      --mount "type=bind,source=$scratch/keys.json,target=/etc/bosun/relay-public-keys.json,readonly"
    )
    ;;
  api)
    printf 'bosun-container-smoke-fixture\n' > "$scratch/token"
    chmod 0644 "$scratch/token"
    config=(
      --env BOSUN_SHARED_TOKEN_RELAY=1
      --env BOSUN_API_DEV_TOKEN_FILE=/run/bosun-smoke-token
      --mount "type=bind,source=$scratch/token,target=/run/bosun-smoke-token,readonly"
    )
    ;;
  *)
    printf 'Unknown Bosun service: %s\n' "$service" >&2
    exit 1
    ;;
esac

docker run --detach --pull never --name "$container" --read-only --cap-drop ALL \
  --network none "${config[@]}" "$image" >/dev/null

for ((attempt = 0; attempt < 30; attempt++)); do
  if docker exec "$container" /usr/local/bin/bun --no-env-file -e \
    'if (process.getuid() !== 65532 || process.getgid() !== 65532) process.exit(1);
     const health = await fetch("http://127.0.0.1:3000/health", { signal: AbortSignal.timeout(2000) });
     if (health.status !== 200 || await health.text() !== "ok") process.exit(1);
     if (Bun.argv[1] === "api") {
       const root = await fetch("http://127.0.0.1:3000/", { signal: AbortSignal.timeout(2000) });
       if (root.status !== 200 || await root.text() !== "bosun-api\n") process.exit(1);
       const removedPush = await fetch("http://127.0.0.1:3000/v1/push", { method: "POST", signal: AbortSignal.timeout(2000) });
       if (removedPush.status !== 404) process.exit(1);
       for (const file of ["client.js", "client.css"]) if (!await Bun.file("/app/apps/admin/dist/" + file).exists()) process.exit(1);
     }' "$service" >/dev/null 2>&1; then
    docker stop --time 15 "$container" >/dev/null
    [[ "$(docker inspect --format '{{.State.ExitCode}}' "$container")" == 0 ]]
    printf 'Verified read-only %s startup, /health and clean shutdown.\n' "$service"
    exit 0
  fi
  [[ "$(docker inspect --format '{{.State.Running}}' "$container")" == true ]] || break
  sleep 1
done
docker logs "$container" >&2
printf '%s did not become healthy.\n' "$service" >&2
exit 1
