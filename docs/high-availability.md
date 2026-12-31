# Running several replicas

`bosun-api` and `bosun-relay` can each run as two or more replicas behind an ordinary load balancer. Replicas can be updated one at a time without interrupting the service. Sticky sessions are not needed, and clients need no change.

Several replicas need one Redis in addition to PostgreSQL. Without a Redis setting a service works as it always has, as a single process. [`deploy/replicas`](../deploy/replicas) has a complete Docker Compose example.

> The change **from v0.1.4-rc.10 or older to this release cannot be a rolling update**. Read [First change from a single instance](#first-change-from-a-single-instance) before you deploy.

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

The API used to hold an exclusive PostgreSQL lock for its whole life. With Redis configured, replicas hold the same lock *shared*. It still keeps out everything that must be alone: an API without Redis, any release up to rc.10, the SQLite importer and a restore.

## Settings

New for the API:

| Variable | Default | Meaning |
| --- | --- | --- |
| `BOSUN_API_REDIS_URL_FILE` | | File with the Redis URL, `redis://` or `rediss://`. Turns on replicas. Needs PostgreSQL. |
| `BOSUN_API_REDIS_URL` | | The URL itself, when a file is not possible. |
| `BOSUN_API_REDIS_PREFIX` | `bosun:api:` | Start of every key. Change it when several deployments share a Redis. |
| `BOSUN_API_PG_LEASE_URL_FILE` | | Optional mounted file with a direct PostgreSQL primary URL for the serving lease while `BOSUN_API_DATABASE_URL_FILE` uses PgBouncer in transaction mode. |
| `BOSUN_API_SHUTDOWN_DELAY_SECONDS` | `5` with Redis, else `0` | How long a stopping replica keeps serving after it reports that it is not ready. |
| `BOSUN_API_MAX_CONNECTIONS` | `128` | WebSocket connections **per replica**. |

New for the relay: `BOSUN_RELAY_REDIS_URL_FILE`, `BOSUN_RELAY_REDIS_URL` (set only one), `BOSUN_RELAY_REDIS_PREFIX` (default `bosun:relay:`) and `BOSUN_RELAY_SHUTDOWN_DELAY_SECONDS`, with the same meaning.

All replicas of a service must have the same Redis, prefix, database, `BETTER_AUTH_SECRET`, signing keys and origins. Keep the existing secrets and OAuth callback URLs. The replicas cannot detect that one of them uses another Redis.

### PostgreSQL and PgBouncer

Set `BOSUN_API_PG_POOL_MODE=transaction` behind a PgBouncer in transaction mode, and mount `BOSUN_API_PG_LEASE_URL_FILE` pointing **directly to the same PostgreSQL primary** (bypassing PgBouncer). Business traffic stays on the transaction pooler (`BOSUN_API_DATABASE_URL_FILE`) while each replica keeps one lightweight direct connection (`idle` outside startup) to hold the session-level PostgreSQL advisory lease.

At startup, `bosun-api` verifies that `BOSUN_API_PG_LEASE_URL_FILE` is a direct session to the exact same writable PostgreSQL database as `BOSUN_API_DATABASE_URL_FILE`, and fails closed (`postgres_startup_failed` with `reason`) if pointed at a pooler in any mode, a read replica, or a different database. To recognize a pooler it sends the startup parameter `bosun.lease_session`, so do not add that name to PgBouncer's `track_extra_parameters`. Because the lease no longer keeps an open transaction on PgBouncer:

- PostgreSQL sees no long-lived `idle in transaction` session from `bosun-api`. While a replica starts and migrates, its lease connection has one open transaction.
- PgBouncer `PAUSE` and PostgreSQL maintenance pre-checks that wait for open transactions to drain complete immediately.
- `idle_transaction_timeout` in PgBouncer and `idle_in_transaction_session_timeout` in PostgreSQL can stay enabled. The startup transaction of the lease connection turns the PostgreSQL limit off for itself.
- Single-instance exclusivity, multi-replica shared access, migration/import/restore exclusion, and fail-closed shutdown on lease loss all remain enforced on the same PostgreSQL advisory lock key.

Deployment coordination for `BOSUN_API_PG_LEASE_URL_FILE`:

- Allow network reachability from `bosun-api` directly to the PostgreSQL primary (not through PgBouncer in either transaction or session mode, since a PgBouncer session-mode connection still pins a server backend during `PAUSE`).
- The URL must always lead to the **current** primary: a DNS name, virtual address or TCP proxy that follows it. With the address of one fixed member, the API does not start after a switchover (`lease_in_recovery`) until the file is changed.
- Every 5 seconds each replica checks that both URLs still lead to the same server, and exits when they do not, for example after `PAUSE`, a new primary in PgBouncer and `RESUME` while the old primary still runs. That takes up to about 10 seconds, also when a connection to the old address hangs. Until then the lease on the old primary does not keep another instance out of the new one, so stop or fence the old primary before `RESUME`.
- Budget `max_connections` in PostgreSQL for 1 direct lease connection per `bosun-api` replica (plus 1 extra during rolling updates) in addition to PgBouncer's server pool.
- Set `server_login_retry` to 1 or 2 in PgBouncer: with the default, PgBouncer refuses connections for 15 seconds after it found PostgreSQL down.

**Limitation when no direct PostgreSQL connection is available:** If `BOSUN_API_PG_POOL_MODE=transaction` is used without `BOSUN_API_PG_LEASE_URL_FILE`, `bosun-api` cannot safely take a session advisory lock on the transaction pooler and will not weaken or drop the lease. Instead, it logs `postgres_lease_transaction_fallback` and falls back to holding a transaction-scoped advisory lock inside one permanent `READ COMMITTED READ ONLY` transaction per replica (with no XID or pinned snapshot). In that fallback mode, each replica keeps one `idle in transaction` backend on PgBouncer for its entire lifetime, which blocks PgBouncer `PAUSE` and maintenance pre-checks that wait for `idle in transaction` sessions to clear; you must also budget `default_pool_size` and `max_connections` for one replica more than you run, and leave `idle_transaction_timeout` in PgBouncer and `idle_in_transaction_session_timeout` in PostgreSQL disabled for this user.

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
| PostgreSQL restarts or is away | Every API replica loses its lease and exits, because it can no longer know whether it may write. The platform has to restart it. It then waits for PostgreSQL, alive but not ready, and logs `waiting_for_postgres`. In the test with containers, requests failed for 2.6 seconds when PgBouncer restarted (in transaction fallback mode) and for 5.4 seconds when PostgreSQL did. Clients resume by themselves. A command sent in that moment can end as "not confirmed", and the person decides whether to send it again. The relay is not affected. |
| PgBouncer pauses or reloads (with `BOSUN_API_PG_LEASE_URL_FILE`) | Because the lease is held directly on PostgreSQL as an `idle` session rather than an open transaction on PgBouncer, `PAUSE` completes as soon as in-flight queries finish and the direct lease stays held across `PAUSE`/`RESUME`. Without `BOSUN_API_PG_LEASE_URL_FILE`, the fallback lease keeps one open transaction per replica and blocks `PAUSE` until replicas stop. |
| Redis is not there at startup | The replica exits. The platform has to restart it. |
| One replica is cut off from Redis | It stops serving after about 7 seconds. Until then a replaced relay connection can still reach devices on the same replica. |

## First change from a single instance

rc.10 holds the exclusive lock and knows nothing of Redis. A new replica started beside it logs `waiting_for_exclusive_instance`, stays *not ready*, and takes over as soon as the old one has stopped. A rolling update would therefore wait forever: the platform keeps the old replica until the new one is ready.

There is one short interruption, once:

1. Back up PostgreSQL. Set up Redis. The release has no new database migration.
2. Add the Redis setting and the new health checks to both services, and set the strategy to **recreate** (stop the old one first).
3. Deploy the API with the new image and `replicas: 2`. In the test, requests failed for 0.2 seconds and clients were connected again after 1.2 seconds. On a platform, add the time it takes to stop the old container and to start the new ones.
4. Deploy the relay in the same way. An old and a new relay do not see each other's devices, so they must not run side by side either.
5. Check that all replicas are ready and log `"listening"` with `"replicas":true`.
6. Set `strategy: rolling`. Later updates have no interruption.

To shorten the gap where the platform allows it, start the new API replicas by hand beside the old one, wait for `waiting_for_exclusive_instance`, and stop the old one.

### Going back to rc.10

1. Set the strategy to recreate and `replicas: 1`.
2. Stop **all** new API replicas. rc.10 refuses to start beside them, which protects the data.
3. Start rc.10 with its previous settings. It ignores the Redis ones.
4. Do the same for the relay.

Data, sessions and devices stay valid, because the database schema is the same. No backup has to be restored. In the test this took 1.8 seconds.

Go back when, after the change, replicas do not get ready within 2 minutes, sign-in fails, or machines stay offline although their daemon runs.

## Later releases

Two adjacent releases run side by side during every update. Therefore:

- A migration must keep the previous release working: add first, remove in a later release. A replica accepts a database that a newer release has already migrated.
- A change to what is stored in Redis or sent between replicas must be readable by the previous release, or must use a new key. If neither is possible, the release notes have to call for a recreate.

To go back one release after a rolling update, roll the previous image out in the same way.

## What to watch

- `/health/ready` per replica. Fewer than two ready ones for more than a minute needs attention.
- Container restarts, and the log events `waiting_for_exclusive_instance` (only expected in the first change), `waiting_for_postgres`, `postgres_account_lease_lost`, `postgres_lease_transaction_fallback`, `postgres_startup_failed`, `redis_startup_failed` and `shutdown_failed`.
- WebSocket closes by code. A wave of `1012` belongs to an update or a Redis outage. A steady stream of `1012`, `1013` or `4409` does not.
- HTTP `503` at the load balancer.
- Redis: memory against `maxmemory`, `evicted_keys` (must be 0), `rejected_connections`, latency.
- PostgreSQL connections and the PgBouncer wait queue.

Stop an update and go back when a new replica is not ready after 2 minutes, when `503` stays above its usual level for 5 minutes, or when lease losses repeat.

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
git worktree add /tmp/bosun-rc10 a6ecc18 && (cd /tmp/bosun-rc10 && bun install --frozen-lockfile)
BOSUN_TEST_PREVIOUS_SOURCE=/tmp/bosun-rc10 bun test tests/integration/replicas/upgrade.test.ts --timeout 120000
```

CI runs them in the `replica-tests` job, except for the change from an older release.
