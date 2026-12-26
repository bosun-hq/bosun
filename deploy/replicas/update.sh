#!/bin/sh
# Replaces the replicas of a service one at a time: a new one gets ready, then an old one is told to stop.
#   BOSUN_API_IMAGE=... BOSUN_RELAY_IMAGE=... ./update.sh api
set -eu
cd "$(dirname "$0")"
service=${1:?api or relay}
replicas=$(docker compose ps -q "$service" | wc -l)
for old in $(docker compose ps -q "$service"); do
  docker compose up -d --no-deps --no-recreate --scale "$service=$((replicas + 1))" "$service"
  deadline=$(($(date +%s) + 120))
  while :; do
    healthy=0
    for id in $(docker compose ps -q "$service"); do
      [ "$(docker inspect -f '{{.State.Health.Status}}' "$id")" = healthy ] && healthy=$((healthy + 1))
    done
    [ "$healthy" -gt "$replicas" ] && break
    if [ "$(date +%s)" -gt "$deadline" ]; then
      echo "The new $service did not get ready. The old replicas are still running." >&2
      exit 1
    fi
    sleep 1
  done
  docker stop --time 30 "$old" >/dev/null
  docker rm "$old" >/dev/null
done
