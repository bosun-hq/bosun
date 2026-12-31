# Two API and two relay replicas with Docker Compose

This example runs `bosun-api` and `bosun-relay` twice each behind nginx, with one PostgreSQL, PgBouncer in transaction mode and one Redis. nginx sends every request and connection to any replica. [Running several replicas](../../docs/high-availability.md) explains how it works, what happens when something fails, and how to change from a single instance.

It is an example on one host: PostgreSQL, Redis, PgBouncer and nginx exist once each, and the host itself is a single point of failure.

## Start

Needs Docker Compose 2.24 or newer and OpenSSL.

```sh
export BOSUN_API_IMAGE=ghcr.io/bosun-hq/bosun-api:<version>
export BOSUN_RELAY_IMAGE=ghcr.io/bosun-hq/bosun-relay:<version>
./prepare.sh                 # creates .env and secrets/, once
docker compose up -d --wait
curl http://127.0.0.1:8080/v0/auth/providers
```

The API listens on `127.0.0.1:8080` and the relay on `127.0.0.1:8081`. Sign-in needs an email sender. Add it, and what else you use, under `environment` as described in the [API guide](../../apps/api/README.md).

## Update without interruption

```sh
export BOSUN_API_IMAGE=ghcr.io/bosun-hq/bosun-api:<new version>
./update.sh api
export BOSUN_RELAY_IMAGE=ghcr.io/bosun-hq/bosun-relay:<new version>
./update.sh relay
```

If `secrets/database-lease-url` does not exist yet, run `./prepare.sh` once more before the update. It keeps the files that exist, but makes all of them readable for every user of the host again. The API does not start without the new file.

The script starts one extra replica, waits until it is healthy, and then stops an old one, until all are replaced. When a new replica does not get healthy within two minutes, it stops and leaves the old ones running. `docker compose up -d` alone replaces all replicas at once.

Use `docker compose up -d --no-recreate --scale api=3 api` to change the number of replicas.

## For production

- Terminate TLS in front of nginx, and set `BOSUN_API_ORIGIN` (`https://`), `BOSUN_LIVE_RELAY_ORIGIN` (`wss://`) and `BOSUN_WEB_ORIGINS` in `.env`.
- If another proxy is in front of nginx, have nginx take the client address from it (`set_real_ip_from`, `real_ip_header`). Otherwise all clients share one rate limit.
- Use your existing `BETTER_AUTH_SECRET`, signing key and key ID in place of the generated ones when you move an existing deployment.
- `prepare.sh` makes the secret files readable for the user of the containers, and so for every user of the host. Give them to UID 65532 with mode `0400` where you can.
- Back up PostgreSQL. Redis needs no backup.
