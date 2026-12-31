# Running several replicas

`bosun-api` and `bosun-relay` can each run as two or more replicas behind an ordinary load balancer. Replicas can be updated one at a time without interrupting the service. Sticky sessions are not needed, and clients need no change.

Several replicas need one Redis in addition to PostgreSQL. Without a Redis setting a service works as a single process. [`deploy/replicas`](../deploy/replicas) has a complete Docker Compose example.

> The first deployment over a release that holds a PostgreSQL lock for as long as it runs (0.1.17 and older) has one short interruption. Read [First deployment over an older release](#first-deployment-over-an-older-release).

## One API without Redis

Without Redis, device lists, the order of work and live delivery are kept in the memory of one process, so one API works at a time. Two may *run* at a time, as in a blue-green deployment. A row in PostgreSQL (`relay_serving`) names the one that works:

- An API writes the row **once**, when it takes over. Nothing is renewed, and no connection, lock or transaction is kept.
- Every write transaction checks the row under a shared lock that ends with the transaction. Writes of different accounts do not wait for each other. A takeover waits for the writes under way, and every later write of the previous API is refused.
- Sign-in data (users, sessions, codes) is not covered by this check, except where it changes together with an account. No API remembers it, so the order of two of them does not matter.
- Every 2 seconds the API that works checks the row with one short query. When another one has taken over, it closes its WebSockets with `1012`. The clients reconnect to the new one and resume from their cursors in PostgreSQL. For up to these 2 seconds a connection to the previous API can still read what was there before the takeover. It cannot write, and gets nothing newer.

**A new API takes over with the first request it gets, not when it starts.** `/health`, `/health/ready`, `/health/live`, `/` and `/metrics` do not count as requests. So with Berth's `bluegreen` strategy:

1. The new version starts beside the old one, applies migrations and reports ready. The old one still works.
2. If it does not get ready, Berth removes it. The old one never noticed. An API that fails later, while it takes over, gives the work back, reports that it is not ready and tries again by itself, but not while another one works.
3. Berth moves all traffic at once. The first request makes the new version take over, and both sides of a conversation are connected to it about a second later.
4. Berth stops the old version after `drain_seconds`.
5. If the traffic goes back to the old version, that one takes over again: at once if the new one has stopped, otherwise 15 seconds after it was replaced. The delay keeps the two from taking turns while load balancers still disagree.

Do not use `canary`, or more than one replica, without Redis: both versions would get requests and take the work from each other every 15 seconds. That loses no data, but it disconnects everyone.

### How many people one API carries

There is no fixed number of people. One API uses one CPU core for almost all of its work, so what counts is how much they do, and how many connect at the same moment. [`load.ts`](../apps/api/scripts/load.ts) measures it. Each person has three connections (machine, web page, phone). "Busy" is a record every two seconds, a live frame every second and a command every ten seconds, without a break, which is far more than people do on average.

Without a deployment, on a 4-core container that also ran PostgreSQL, PgBouncer and the load:

| People | Connections | Per second | CPU of the API | Record stored, median / 95th percentile |
| --- | --- | --- | --- | --- |
| 500 | 1500 | 100 records, up to 5000 live frames | 27 % | 2 ms / 4 ms |
| 2000, busy | 6000 | 1000 records, 2000 live frames | 65–79 % | 4 ms / 0.5 s |

**A deployment is the hard moment**, because everybody reconnects at once and each connection has to be checked and brought up to date. Then it took 2.3 s until 95 % of 1000 busy people (3000 connections) were back, and 5 s for 2500 quiet ones (7500 connections). On a Google Cloud `e2-standard-8`, whose cores are slower, and before the reads of a connection were made cheaper, all of 300 busy people were back after 1.8 s, 1000 after 5.7 s and 2000 after 11 s, and the 2000 did not catch up within the 15 seconds that were measured. Late is not lost: whenever the test waited long enough, everybody had everything once and in order.

- **The defaults leave the limit to the CPU**: 10,000 connections and 30,000 messages per second. With them, 2000 busy people (6000 connections) and 3300 quiet ones (9900 connections, 100 records per second) came through a deployment without being refused. 95 % were back after 3.7 s and 5.8 s, and everything arrived. The API and the proxy before it each need as many open files as connections.
- Above that, add replicas first. `BOSUN_API_MAX_CONNECTIONS` and `BOSUN_API_MESSAGES_PER_SECOND` belong together: when everybody comes back at once and the messages exceed the limit, connections are closed with `1013`, come back again, and the API does not recover by itself.
- **The live relay is separate.** It carries terminals and development servers (protocol §11.12). Records, commands and the live text of a thread go through the API, and live text is the cheapest of them.
- **Use replicas with Redis** when the CPU of the API stays above about 60 % of one core, or when a deployment must not interrupt anybody.

## How it works

```
        clients and machines (HTTPS, WebSocket)
              │                       │
        load balancer           load balancer
          │        │              │        │
        api 1    api 2         relay 1  relay 2
          │  ╲   ╱  │              │        │
          │   ╲ ╱   │              └───┬────┘
      PostgreSQL   Redis ──────────────┘
```

- **PostgreSQL holds everything that must not be lost**: accounts, sessions, sign-in codes and OAuth state, device lists, records, the mailbox, metadata, deletions and their journal, attachments and push registrations. A message is acknowledged only after its transaction commits.
- **Redis holds what is only true while something is running**: which replicas are alive, which device is connected where, pairing rooms, per-account locks, rate limits, delayed push state and the events that tell another replica about new data.
- **An event is a hint, never the only copy.** The API numbers the events of each account. A replica that misses one closes the affected sockets with `1012`, and the clients resume from their cursor in PostgreSQL. Live relay frames are not stored, as before: endpoints learn that a route was lost and never repeat input.
- **Work on an account has one order.** Operations that need it take the account's lock, which is handed over in the order in which replicas asked. A replica that lost its membership can no longer write under a lock it held.
- **A device's newest connection owns it.** Each relay connection gets a higher number than the one before. An older one is closed with `4409` wherever it is, and its late close or frames change nothing.
- **Background work runs once.** Push, cleanup, deletion and upload expiry are claimed in Redis or PostgreSQL before they run.
- **End-to-end encryption, signatures and permissions are unchanged.** Every replica makes the same checks from the same data.

Replicas write `replicas` into the row that [names the API that works](#one-api-without-redis), and all of them may write. An API without Redis that takes over ends that for all of them, and the other way round.

The importer and an export of the deletion journal need the database for themselves. They refuse to run while an API works, and so does a restore. If the last API was not stopped with SIGTERM, they first watch the database for five seconds, to see that none does.

## Settings

New for the API:

| Variable | Default | Meaning |
| --- | --- | --- |
| `BOSUN_API_REDIS_URL_FILE` | | File with the Redis URL, `redis://` or `rediss://`. Turns on replicas. Needs PostgreSQL. |
| `BOSUN_API_REDIS_URL` | | The URL itself, when a file is not possible. |
| `BOSUN_API_REDIS_PREFIX` | `bosun:api:` | Start of every key. Change it when several deployments share a Redis. |
| `BOSUN_API_SHUTDOWN_DELAY_SECONDS` | `5` with Redis, else `0` | How long a stopping replica keeps serving after it reports that it is not ready. |
| `BOSUN_API_MAX_CONNECTIONS` | `10000` | WebSocket connections **per replica**. |
| `BOSUN_API_MESSAGES_PER_SECOND` | `30000` | WebSocket messages of all accounts together, **per replica**. Twice as many may arrive at once. Beyond that, connections are closed with `1013`. |

New for the relay: `BOSUN_RELAY_REDIS_URL_FILE`, `BOSUN_RELAY_REDIS_URL` (set only one), `BOSUN_RELAY_REDIS_PREFIX` (default `bosun:relay:`) and `BOSUN_RELAY_SHUTDOWN_DELAY_SECONDS`, with the same meaning.

All replicas of a service must have the same Redis, prefix, database, `BETTER_AUTH_SECRET`, signing keys and origins. Keep the existing secrets and OAuth callback URLs. The replicas cannot detect that one of them uses another Redis.

### PostgreSQL and PgBouncer

Set `BOSUN_API_PG_POOL_MODE=transaction` behind a PgBouncer in transaction mode. `BOSUN_API_DATABASE_URL_FILE` is the only database URL. There is no direct connection beside it, and `BOSUN_API_PG_LEASE_URL_FILE` of earlier versions is ignored.

- PgBouncer `PAUSE`, and maintenance that waits for open transactions, end as soon as the queries under way have.
- `idle_transaction_timeout` in PgBouncer and `idle_in_transaction_session_timeout` in PostgreSQL can be on.
- Set `server_login_retry` to 1 or 2 in PgBouncer: with the default, PgBouncer refuses connections for 15 seconds after it found PostgreSQL down.

Keep PostgreSQL and Redis close to the services, below 10 ms for a round trip. With a database 50 ms away, tests showed the first text of a reply after 0.4 seconds in an open conversation and after 3 to 5 seconds in a new one. Later parts followed without a growing delay.

### Redis

- Version 6.0.6 or newer, a single primary. Redis Cluster is not supported. Failover with Sentinel or a managed service has not been tested.
- `maxmemory-policy noeviction`. An evicted key looks like a replica or device that is gone.
- Turn on append-only persistence. Losing the data is survivable, but it drops pushes that were waiting and restarts pairing and sign-ins that were under way.
- Use a password, and TLS outside a private network. Redis holds push tokens, IP addresses for rate limits, encrypted OAuth state and routing data. It never holds a decryption key or readable content.

It needs little memory and CPU. It is, however, a new dependency: while Redis is down, neither service accepts connections.

## Load balancer and platform

| | |
| --- | --- |
| Readiness | `GET /health/ready` (`GET /health` is the same) |
| Liveness | `GET /health/live` |
| Sticky sessions | Off |
| Update | Rolling, at least 2 ready, at most 1 extra |
| Stop grace period | At least 30 seconds |
| WebSocket idle timeout | More than 60 seconds |

**Use readiness only to choose where traffic goes, and liveness only to restart.** A replica without Redis or PostgreSQL is alive but not ready. Restarting it does not help and slows down the recovery.

`BOSUN_TRUSTED_IP_HEADER` must name a header that the load balancer overwrites, as before.

For Berth, this means for both services:

```yaml
replicas: 2
strategy: rolling
# readiness: /health/ready on port 3000, liveness: /health/live, stop timeout: 30 s, no sticky sessions
```

The names of the last settings depend on the Berth version. If Berth has only one health check that also restarts containers, use `/health/live` for it only if it does not decide about traffic. Otherwise use `/health/ready` and allow at least 60 seconds of failures before a restart.

### What happens in an update

1. A new replica starts, applies migrations under a lock, connects to Redis and reports ready. Only then does it get traffic.
2. An old one gets SIGTERM. It reports not ready at once and keeps serving for the shutdown delay, so that the load balancer can stop sending to it.
3. It then finishes admitted work and closes its WebSockets with `1012`. Relay closes carry `going_away:<ms>`, with a different delay per socket. Clients reconnect to another replica and resume.

The shutdown delay has to be longer than the time the load balancer needs to notice.

## When something fails

| Failure | Effect |
| --- | --- |
| A replica crashes | Its clients reconnect to another at once. A device that does not come back is shown offline after about 10 seconds. An account whose lock the replica held can wait up to 10 seconds. |
| Redis restarts, or is away for a few seconds | Affected sockets close with `1012` and resume. Requests that need Redis get `503` or `1013` and are retried by clients. |
| Redis is away for longer than about 7 seconds | Every replica closes its sockets and reports not ready, because it can no longer know whether another one has taken over. They recover by themselves. |
| Redis loses its data | As above. Pushes that were waiting are dropped, and pairing starts again. No message is lost. |
| PostgreSQL restarts or is away | Every API replica stays alive, reports not ready within about 10 seconds, and works again when PostgreSQL does. It then closes its sockets with `1012`, because what it remembers can be ahead of the database, and clients resume. A replica that starts meanwhile waits and logs `waiting_for_postgres`. A command sent in that moment can end as "not confirmed", and the person decides whether to send it again. The relay is not affected. |
| PgBouncer pauses or reloads | Queries wait until it goes on. After 10 seconds without an answer the API reports not ready. |
| Redis is not there at startup | The replica exits. The platform has to restart it. |
| One replica is cut off from Redis | It stops serving after about 7 seconds. Until then a replaced relay connection can still reach devices on the same replica. |

## First deployment over an older release

Releases up to 0.1.17 hold a PostgreSQL lock for as long as they run. A new API started beside one reports ready but cannot take over until the old one has stopped. Requests get `503` in the meantime, and clients reconnect by themselves. No data is at risk.

**With one API and Berth's `bluegreen` strategy**, the interruption lasts from the switch of the traffic until the old version has stopped, which is `drain_seconds` (30 by default). To shorten it:

1. Set `drain_seconds` to 1 for this deployment.
2. Deploy. In the test, both sides were connected again 1 second after the old version had stopped.
3. Set `drain_seconds` back. Later deployments do not have the interruption.

**To change to several replicas at the same time**, set up Redis, add its setting and the health checks to both services, use the strategy *recreate* and deploy with `replicas: 2`. Check that all replicas are ready and log `"listening"` with `"replicas":true`, and set `strategy: rolling`. An old and a new relay do not see each other's devices, so they must not run side by side.

### Going back

Deploy the previous image in the same way. An older release takes the lock between two writes, and the new version then stops working. Stop every new replica. Data, sessions and devices stay valid. v0.1.4-rc.10 and older refuse a database that a later release has migrated.

## Later releases

Two adjacent releases run side by side during every update. Therefore:

- A migration must keep the previous release working: add first, remove in a later release. A replica accepts a database that a newer release has already migrated.
- A change to what is stored in Redis or sent between replicas must be readable by the previous release, or must use a new key. If neither is possible, the release notes have to call for a recreate.

To go back one release after a rolling update, roll the previous image out in the same way.

## What to watch

- `/health/ready` per replica. Fewer than two ready ones for more than a minute needs attention.
- Container restarts, and the log events `serving_started` and `serving_taken_over` (without Redis once per deployment, more often means that two versions get requests), `waiting_for_postgres`, `postgres_startup_failed`, `redis_startup_failed` and `shutdown_failed`.
- WebSocket closes by code. A wave of `1012` belongs to an update or a Redis outage. A steady stream of `1012`, `1013` or `4409` does not.
- HTTP `503` at the load balancer.
- Redis: memory against `maxmemory`, `evicted_keys` (must be 0), `rejected_connections`, latency.
- PostgreSQL connections and the PgBouncer wait queue.

Stop an update and go back when a new replica is not ready after 2 minutes, when `503` stays above its usual level for 5 minutes.

## Limits

- **Per replica, not in total:** the API's connection limit, message budgets, upload concurrency, limits on open challenges, and bursts to push providers. The relay's total limits are per replica too, as they always were.
- **Relay account limits** are shared between replicas, with a delay of up to half a second. A short burst can exceed them by what the other replicas let through in that time.
- **A push can be lost, not doubled.** One that was being sent when a replica crashed is not sent again. The message itself is delivered when the device connects.
- After a crash, an interrupted upload can stay reserved for up to 4 minutes, and a pairing socket can count towards its IP address for up to 6 minutes.
- **Recovery-code rotation** needs its checkpoint witness on a local disk that all API replicas share, so they have to run on one host. On several hosts, leave the witness unset, which turns rotation off.
- Clocks of the hosts must agree within a few seconds.
- **SQLite is for one process**, in development and tests. The API refuses to start with Redis and without PostgreSQL. The shared development token is not meant for replicas either.
- The capacity test of the relay (10,000 sockets) has not been repeated with several replicas.

## Tests

[`tests/integration/replicas`](../tests/integration/replicas) starts the real services as separate processes with PostgreSQL, PgBouncer in transaction mode, Redis and a load balancer without sticky sessions. Real web client code and a real daemon are placed on different replicas. Only email, GitHub, the push service and the model runtime are replaced.

```sh
docker run -d --name bosun-pg -p 55432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_INITDB_ARGS="-c max_connections=400" postgres:17-alpine
docker run -d --name bosun-redis -p 56379:6379 redis:7.4-alpine
docker run -d --name bosun-bouncer --link bosun-pg:postgres -p 56432:5432 \
  -e DB_HOST=postgres -e DB_USER=postgres -e DB_PASSWORD=unused -e AUTH_TYPE=trust \
  -e POOL_MODE=transaction -e MAX_CLIENT_CONN=1000 \
  edoburu/pgbouncer@sha256:60da975e9d47dd4785df5f855ee803dd54a185cc9509a6c81497b18756cabc08
export BOSUN_TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:55432/postgres
export BOSUN_TEST_POSTGRES_POOLER_URL=postgres://postgres@127.0.0.1:56432/postgres
export BOSUN_TEST_REDIS_URL=redis://127.0.0.1:56379/0
bun test packages/cluster tests/integration/replicas --timeout 60000

# The change from an older release and back:
git worktree add /tmp/bosun-previous 5bb30a4 && (cd /tmp/bosun-previous && bun install --frozen-lockfile)
BOSUN_TEST_PREVIOUS_SOURCE=/tmp/bosun-previous bun test tests/integration/replicas/upgrade.test.ts tests/integration/replicas/blue-green.test.ts --timeout 120000
```

CI runs them in the `replica-tests` job, except for the change from an older release.
