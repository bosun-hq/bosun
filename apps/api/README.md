# Bosun API service (`bosun-api`) operations

`GET /health` and `GET /health/ready` return `200 ok` once the store is open, and
`503` while the service starts, shuts down or cannot reach a configured Redis. `GET /health/live` returns `200` as long as the process can answer. `GET /` returns `200 bosun-api`. In loopback development,
`GET /metrics` serves aggregate process counters and gauges without labels.
Neither mode sends telemetry.

## Container image

The [server image workflow](https://github.com/bosun-hq/bosun/blob/main/.github/workflows/relay-image.yml) publishes
two backend images—`bosun-api` and `bosun-relay`—for Linux amd64 and arm64. Pull
`ghcr.io/bosun-hq/bosun-api:<version>` using the published version tag.
The API image runs as UID and GID `65532` and listens on port `3000`. Mount
configuration files read-only with permissions that let that user read them.
Provision PostgreSQL and the runtime secrets below before starting the service.

> **Configuration compatibility:** `bosun-api` prefers `BOSUN_API_*` environment
> variables and retains backwards compatibility with existing non-gateway
> `BOSUN_ACCOUNT_*` variables (for example `BOSUN_ACCOUNT_ORIGIN`,
> `BOSUN_ACCOUNT_DATABASE_URL_FILE`, `BOSUN_ACCOUNT_SQLITE_PATH`,
> `BOSUN_ACCOUNT_REGISTRATION`, `BOSUN_ACCOUNT_EMAIL_FROM`,
> `BOSUN_ACCOUNT_GITHUB_*`, `BOSUN_ACCOUNT_GOOGLE_*`,
> `BOSUN_ACCOUNT_RELAY_TRANSPORT`, `BOSUN_ACCOUNT_SIGNING_*`,
> `BOSUN_ACCOUNT_RECOVERY_CHECKPOINT_FILE`). Setting both a `BOSUN_API_*` variable
> and its `BOSUN_ACCOUNT_*` counterpart to different values fails startup safely.
> Existing public service URLs, account protocol routes, schemas, authenticators,
> and signing contexts are preserved unchanged.

## Database configuration

Provision a dedicated PostgreSQL database and account role. Allow the
account service to reach PostgreSQL over the private network. The role needs
ownership of its database objects so startup can apply versioned Drizzle
migrations and create indexes in the target's `public` schema. Set
`BOSUN_API_DATABASE_URL_FILE` to a mounted secret file containing the URL. Configure the connection to verify the server's
certificate when using TLS and use the hostname covered by that certificate.
The service uses short queries and transactions only, so the URL can lead through
PgBouncer. Set `BOSUN_API_PG_POOL_MODE=transaction` if that is in transaction mode.

Without Redis, run exactly one replica. A deployment may start the new version
beside the old one (blue-green): the new one takes over with the first request
it gets, and the old one then refuses every write and closes its connections.
Read [One API without Redis](../../docs/high-availability.md#one-api-without-redis).

To run several replicas, set `BOSUN_API_REDIS_URL_FILE` to a mounted file with
the URL of the Redis they share. They then share socket routing, subscriptions,
pairing and limits. Read
[Running several replicas](../../docs/high-availability.md) for the settings,
updates, failures and the first change from a single instance.

Production account sign-in also requires `BOSUN_API_ORIGIN` and
`BETTER_AUTH_SECRET_FILE`. The sign-in and attachment options below list the
additional variables for those features.

For loopback SQLite development and tests, omit `BOSUN_API_DATABASE_URL_FILE`
and set `BOSUN_API_SQLITE_PATH` to the database file. Use a mounted
`BOSUN_API_DEV_TOKEN_FILE` and set `BOSUN_SHARED_TOKEN_RELAY=1`. The relay uses SQLite WAL with
`synchronous=FULL`, automatic checkpoints at
1,000 pages, and a passive checkpoint every 30 seconds. Use a persistent volume
that supports SQLite WAL, with one relay process per database. On SIGTERM or
SIGINT the relay stops admitting WebSocket work, lets admitted writes settle,
closes sockets with `1012 service restart`, and attempts a truncating checkpoint
before closing SQLite. An external reader can delay truncation. The WAL still
holds committed changes and SQLite replays them on restart.

### Import an existing SQLite relay

1. Stop the SQLite relay and take a consistent snapshot of the database. If a
   WAL remains, use SQLite's backup API or copy the database and its WAL
   together while the relay is stopped. Retain the original for recovery.
   Open an older snapshot with a current SQLite relay on a working copy and
   shut it down cleanly to upgrade it to the current SQLite format.
2. Point `BOSUN_API_SQLITE_SNAPSHOT` at the snapshot. From the API app directory, run
   `bun src/import-sqlite.ts --dry-run` to validate the source format and see
   row counts. This opens the snapshot read-only and requires only the source.
3. Set `BOSUN_API_DATABASE_URL_FILE` to a mounted secret file for the empty,
   dedicated target. Run `bun src/import-sqlite.ts` before starting the PostgreSQL-backed
   relay. The import applies the target migrations and copies all rows in one
   transaction. It preserves IDs, mailbox tombstones, cursor values, and
   SQLite sequence high-water marks. Retrying the same snapshot succeeds
   without reinserting rows. A populated target or an import from a different
   snapshot is refused.
4. Start the relay with PostgreSQL and preserve the original Better Auth secret bytes in its mounted file,
   public origin, and attachment bucket settings. Verify health, web sign-in,
   device reconnect, and encrypted attachment access when enabled. The
   snapshot is a rollback point up to the moment the PostgreSQL relay begins
   accepting writes. Stop the active relay before switching databases.

When importing a rollback snapshot, set
`BOSUN_API_DELETION_JOURNAL_SNAPSHOT` to a consistent copy of the latest
trusted SQLite journal database. Keep that source with the account backup
metadata. A snapshot taken before a terminal marker was admitted can still
contain the thread's ciphertext and older object keys. The import verifies
journal continuity, carries over pending work from both sources, and puts
restored markers back in the pending state. The latest snapshot supplies quota
charges for reservations missing from the older backup. Startup reconciles their database
rows before opening the service. Pending object cleanup continues independently
of device connectivity and requires credentials that can confirm an absent
key with an S3 HEAD request.

### Enable permanent thread deletion for an account

Set `BOSUN_API_THREAD_DELETION_ACCOUNTS` to a comma-separated list of exact
account IDs after updating the account service, the writers and every client
enrolled in those accounts to a version that supports deletion replay. Other
accounts retain their existing behavior. Shared-token, pairing and recovery
sockets lack this capability.

Keep the allowlist with the deployment's restore configuration. Accounts with
recorded tombstones or managed blobs retain the capability after a restart so
clients can replay deletions and continue reading scoped objects. Removing an
account from the allowlist after it has used the capability leaves that
account's capability available.

### Restore a native PostgreSQL backup

1. Fence ingress, drain the current account process, and keep it stopped.
   Export the latest deletion evidence from the trusted PostgreSQL source
   with `BOSUN_API_DATABASE_URL_FILE` set for that source. From the API
   app directory, run the following with private output permissions:

   ```sh
   (umask 077; set -C; bun src/export-deletion-journal.ts > deletion-journal.json)
   shasum -a 256 deletion-journal.json
   ```

   Retain the successful export and its SHA-256 in protected backup metadata,
   independently of the older data backup. The export captures the exact signed
   markers, outstanding object generations and their quota accounting in one
   read-only PostgreSQL snapshot, under the normal account ownership guard.
   Use the current exporter to refresh a version 1 export with outstanding
   object work. Those older exports lack the required quota evidence. Keep the source fenced
   after this capture. For disaster recovery, preserve a trusted latest export
   independently of the source database. The checksum identifies that export.
   Only the operator's backup metadata establishes that it is the latest one.
2. Restore the data backup into a dedicated PostgreSQL target. Start the
   account process against that target with the settings below, including
   when the trusted export contains an empty journal.

   - `BOSUN_API_POSTGRES_RESTORE_JOURNAL_FILE` points to the mounted,
     read-only export.
   - `BOSUN_API_POSTGRES_RESTORE_JOURNAL_SHA256` is its lowercase
     SHA-256 from the protected backup metadata.
   - `BOSUN_API_RECOVERY_CHECKPOINT_FILE` points to the independently
     retained, latest recovery witness. For a deployment that has never
     enabled rotation, provision an empty witness as described below.
     Retain the file on subsequent starts and never replace a lost witness
     with an empty one.

   The account process rejects missing settings, a mismatched checksum,
   a truncated or conflicting journal prefix, or markers it cannot verify
   against the restored device lists, pins and record heads. The data backup
   must include signed device-list history through the markers' checkpoints.
   Keep ingress fenced if the trusted export or required history is unavailable.
   A normal start without either setting assumes a current database.
3. Start one process for the restore. It takes exclusive PostgreSQL ownership and commits the terminal fences,
   database purge, exact pending object work and recovery receipt before binding
   the listener. A retry with the same export keeps durable cleanup progress.
   Keep the original object namespace and recovery-compatible bucket. Provide
   credentials that can delete and confirm absence of the exact retained keys
   using S3 HEAD. The service keeps affected reservations charged until absence
   is confirmed. Outstanding object cleanup remains pending after readiness.
4. Verify health and the restored journal and purge state before reopening
   ingress. Remove the restore settings from the normal deployment after
   successful reconciliation and before resuming writes. An export whose
   journal falls behind the target's committed journal will block startup.

| Default | Result when exceeded |
| --- | --- |
| 10,000 WebSocket connections total, including sockets waiting for hello (`BOSUN_API_MAX_CONNECTIONS`) | HTTP 503 before upgrading |
| 64 authenticated connections for the shared token | `1013 token connection limit` |
| 2,500 pair sockets globally (a quarter of all connections) and 10 per peer IP | `1013 pair connection limit` |
| 5 seconds for an admitted pair socket to open or join a rendezvous | `1008 pair admission timeout` |
| 32 incoming messages/second per pair socket, burst 32 | `1013 message rate limit` |
| 250 admitted messages/second per account (or for the shared-token development namespace), burst 500 | `1013 message rate limit` |
| 30,000 admitted messages/second across those namespaces, burst 60,000 (`BOSUN_API_MESSAGES_PER_SECOND`) | `1013 message rate limit` |
| 256 pending handlers or 4 MiB of pending message payload per socket | `1013 pending message limit` |
| 4096 thread and account subscriptions combined per socket, named as `maxSubscriptions` in `welcome` | Scoped `subscription_limit` error with existing subscriptions still active |
| 1 MiB inbound WebSocket message, or 2 MiB for device-authenticated `meta_publish` | WebSocket message rejected |
| 4 MiB Bun send buffer threshold per socket | `1013 backpressure` if a required send is dropped |
| 5 seconds to send hello | `1008 hello timeout` |
| WebSocket ping after 20 seconds of inactivity, 10 seconds for inbound traffic once sent | `1001 heartbeat timeout` |
| About 10 seconds with pending outbound bytes and no send progress | `1001 heartbeat timeout` |

Device and recovery sockets share their account's budget across reconnects. The
shared-token development namespace has its own bucket, and valid development-token
hellos also spend from it. Each accepted message charges both its namespace
and the process-wide bucket. Pair messages retain their separate socket budget.
The relay keeps at most 4,096 account buckets and removes fully replenished
buckets on its heartbeat tick. At capacity, new account buckets wait for space.
WebSocket ping/pong control frames do not consume the message budget. The relay defers heartbeat
probes during send backpressure. See the [retry contract](../../docs/protocol.md#91-relay-admission-liveness-and-retries)
for handling closes and scoped errors.

Run the API tests with `bun test apps/api`. To include the 24-client,
20-round reconnect soak and the 300-record catch-up at 256 KiB/s, run
`BOSUN_RELAY_SOAK=1 bun test apps/api`.

## Configure device and web access

Set `BOSUN_API_ORIGIN` to the existing public HTTPS origin and
`BETTER_AUTH_SECRET_FILE` to the mounted file containing the exact prior secret. The corresponding WebSocket origin is used in the signed
challenge. Terminate TLS at the ingress and forward `/ws`, `/api/auth/`,
`/admin` and `/v0/accounts` to the same API service.

- **Email sign-in.** Set `BOSUN_API_EMAIL_FROM` to a verified Resend sender
  address and `RESEND_API_KEY_FILE` to the mounted Sending access API key.
  Sign-in codes expire after five minutes and allow three guesses. Requesting
  another code replaces the previous one. The service permits up to three
  code requests per minute per recipient, in addition to the trusted peer
  IP limits for sends and verification. Explicit fixed-OTP staging mode
  reserves its code for the three fixture addresses. Other addresses use
  Resend when configured. Email changes stay within the current account's
  fixture or real-delivery group while fixed-OTP staging mode is on.
- **GitHub sign-in.** Set `BOSUN_API_GITHUB_CLIENT_ID` and
  `BOSUN_API_GITHUB_CLIENT_SECRET_FILE`. Register
  `<origin>/api/auth/callback/github` as the OAuth callback.
- **Admin pages.** The admin sees the current load and manages the users of
  the server at `/admin`.
  Others can add a passkey there. Devices are managed in the Bosun apps. `apps/admin` holds the source. The image has the
  built files, and a checkout builds them on the first request.
- **Passkeys.** Users can enroll and sign in at `/admin`. The relying party
  uses the public origin's hostname.
- **Registration.** The first verified user becomes admin and can bootstrap
  even when registration is closed. `BOSUN_API_REGISTRATION=invite` is the
  default. The admin can add email invitations at `/admin`. `open` permits
  any signup and `closed` stops signups after the first. An authenticated user
  posts the signed sequence-one `add` entry as compact JSON to `POST /v0/accounts`.
  The relay binds one account per user and returns `201` with `accountId`.
  An identical retry by the same user returns `200` with the same ID. A different
  genesis returns `409 account_exists`.
- **Rate limiting.** Pair mode and web authentication use the direct peer address.
  Behind a trusted ingress that overwrites the real client IP header and is
  the only path to the relay, set `BOSUN_TRUSTED_IP_HEADER` to that header
  name. It must contain one IP address.
- **Recovery.** Send `{"v":0,"t":"hello","account":"acc_…","device":"acc_…","mode":"recovery"}`
  with the same account ID in both fields. Sign the resulting challenge in
  the `relay_recovery_auth` domain with the account root key. Fetch
  device-list entries and escrow grants on that socket.

Configure the client and daemon with this API origin and a separate live relay
origin. `BOSUN_API_RELAY_TRANSPORT` stays disabled while clients upgrade.
See [the split transport contract](../../docs/protocol.md#1112-account-service-and-live-relay-561).

The SQLite upgrade preserves Phase 1 thread and mailbox rows, including
delivery markers and tombstones, in the development namespace. Their
token-era author claims do not establish account ownership. Format 4
stores thread logs by account and retains the account recorded by Format 3
for any existing signed log.

### Native sign-in methods

The desktop client uses `AccountDetails.loginMethods` against the account
origin. It acquires a Better Auth session with the enrolled account's email
OTP or an OS WebAuthn assertion and keeps the session in memory. Account
mutations require a primary sign-in from the last five minutes. The client
passes WebAuthn options to the OS and returns the resulting JSON credential.
The data API does not launch a browser.
An account with only GitHub available needs an existing provider session or
an additional native sign-in factor before it can reauthenticate in the app.

Requests use the configured account origin in `Origin`. Responses disable
caching. Paths are relative to `/v0/account/login-methods`.

| Method and path | Result |
| --- | --- |
| `GET /` (no trailing slash in the full URL) | Verified email, passkey names and timestamps, and linked GitHub metadata |
| `POST /reauth/email/begin`, `POST /reauth/email/finish` | Start email reauthentication using the enrolled account ID and address, then exchange the OTP for a session cookie |
| `POST /reauth/passkey/begin`, `POST /reauth/passkey/finish` | Create account-scoped WebAuthn assertion options, then exchange a verified assertion for a session cookie. Supply the current email to include credential IDs for older non-discoverable keys. |
| `GET /passkeys/begin`, `POST /passkeys/finish` | Create registration options, then add a verified credential and return the updated methods |
| `POST /passkeys/delete`, `POST /github/unlink` | Remove the specified link by ID and return the updated methods |
| `POST /email/begin`, `POST /email/finish` | Send an OTP to the new address, then change the email after verification and return the updated methods |

A removal that would leave zero usable methods returns `409 last_method`.
A verified email counts when email OTP is enabled. Removing a passkey or
GitHub link leaves existing sessions in place. GitHub sign-in uses an existing
provider link or a new account. Linking GitHub to an existing account requires
explicit authorization. Passkey verification requires
the configured relying-party origin and authenticator user verification.
The account service limits requests by IP and account and meters email sends.
Clients can use `Retry-After` on `429 rate_limit`. Recovery codes are outside
these HTTP operations.

### Encrypted attachments

Attachments require an HTTPS `BOSUN_API_ORIGIN` and a private `S3_BUCKET`.
Set `S3_ENDPOINT`, `S3_REGION`, and optionally `S3_PROVIDER` (`aws` / `cloudflare` / `minio` / `custom`),
`S3_FORCE_PATH_STYLE` (`1` / `0`), `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_JURISDICTION` as needed.
Mount credentials and set `S3_ACCESS_KEY_ID_FILE`, `S3_SECRET_ACCESS_KEY_FILE` and optionally
`S3_SESSION_TOKEN_FILE` (environment fallbacks `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
`S3_SESSION_TOKEN` are also accepted when secret files are not mounted). The S3 URL must be
reachable over HTTPS by uploading and receiving devices.
The web app reads and writes the bucket from the browser, so the bucket needs a CORS rule that allows `GET` and `PUT` and any
request header from the address of the web app. Without it a browser refuses every download, and the web app can show a file
only while the computer that made it is online. The desktop app does not need the rule.
To check a deployment, open `/v0/capabilities`: `{"attachments":true}` means that the service started with a bucket. It does not
test the credentials. The `listening` line in the log says the same, and `attachment_storage_off` names the `S3_*` settings that are
set while `S3_BUCKET` is empty, never their values.
Keep the attachment bucket and relay database together through cutover and recovery.
The reverse proxy should allow `POST` control requests up to 32 KiB at `/v0/upload`,
`/v0/upload/commit`, and `/v0/upload/download`, and legacy `PUT` requests up to 67,125,268 bytes
at `/v0/blobs/<blob>`.
Keep the authorization header and S3 signed query strings out of access logs.

When `S3_BUCKET` is configured, the account service mounts `@better-upload/server` at
`POST /v0/upload` (routes `blobs` and `attachments`, up to 10 encrypted files per batch),
alongside `POST /v0/upload/commit` and `POST /v0/upload/download`. All uploads remain end-to-end
encrypted (`BSB0` chunked XChaCha20-Poly1305) before leaving the client: filenames must be valid
`<blob>` SHA-256 digests and `Content-Type` must be `application/octet-stream`.
- Connected WebSocket clients (Desktop, iPhone, `bosund`) receive `uploadUrl` in `blob_put_ticket`,
  call `POST /v0/upload` with `Authorization: Bosun-Ticket <ticket>`, upload ciphertext directly to
  the presigned S3 `PUT` URL, and finalize with `blob_commit`.
- Standalone HTTP clients authenticate `POST /v0/upload`, `POST /v0/upload/commit`, and
  `POST /v0/upload/download` with Ed25519-signed `Authorization: Bosun-Device <token>` headers
  verified against the account's active `DeviceList`.
Before promoting a direct-uploaded object via S3 `CopyObject`, the server verifies its exact staged
`Content-Length` via S3 `HEAD` and deletes mismatched objects. Paired clients verify full length,
SHA-256 digest, and every AEAD chunk tag before using any plaintext. Legacy `PUT /v0/blobs/<blob>`
remains available for backwards compatibility.

`BOSUN_BLOB_QUOTA_BYTES` defaults to 10 GiB per account and counts outstanding
reservations and retained objects. `BOSUN_BLOB_RETENTION_DAYS` defaults to 90.
The cleanup job deletes expired unpublished and committed objects and only then
reclaims their reserved bytes. Configure the bucket to expire incomplete multipart
uploads if another application uses multipart uploads in the same bucket.


### Websites of pages

Set `BOSUN_API_HERENOW_KEY_FILE` to a mounted file with a here.now API key (`BOSUN_API_HERENOW_KEY` is also accepted) to give
the HTML pages of agents a public address in that here.now account. It is on for every account of the service that did not turn it
off or set a key of its own, and it needs `S3_BUCKET`. The desktop app also uses it when a person publishes a page by hand
without a key of their own, even when they turned automatic publishing off. `/v0/capabilities` then has `websites: true`. The key never leaves the
service, and the files go from the machines straight to here.now. The log has `website_published`, `website_deleted` and
`website_failed` with the account and the name of the site. An account can publish 20 times in a minute. The reverse proxy should
allow `POST` requests up to 1 MiB at `/v0/websites`, `/v0/websites/finalize` and `/v0/websites/delete`.

### Cloud machines on Berth

The service can make machines in Berth sandboxes for accounts that you name ([protocol §11.8.2](../../docs/protocol.md)). It is off without a token.

1. In Berth, make a project for the sandboxes, and a machine token for it with `sandboxes:read` and `sandboxes:write` only. The installation must have the templates `bosun-claude-code` and `bosun-codex`, and must not limit the sandboxes of tokens as a demo does.
2. Set `BOSUN_API_BERTH_TOKENS_FILE` to a mounted file (`BOSUN_API_BERTH_TOKENS` is also accepted):
   `{"main": {"url": "https://berth.example.com", "token": "bmt_..."}}`
3. Put the key `cloudMachines` in the Config of the project that the API runs in. Berth gives the API `BERTH_CONFIG_URL` and `BERTH_CONFIG_TOKEN`. Elsewhere set `BOSUN_API_CLOUD_CONFIG_FILE` to a JSON file with the same key at its top.

```json
{
  "enabled": true,
  "connections": {
    "main": {
      "url": "https://berth.example.com",
      "org": "org_...",
      "project": "prj_...",
      "allowedAccounts": ["acct_..."],
      "maxMachines": 10,
      "memoryMb": 2048
    }
  }
}
```

A change of the Config works within 15 seconds and needs no restart. Members of the Berth organization can read it, so it holds no secrets. A token is sent only to the address that is stored next to it, whatever the Config says. `maxMachines` counts all accounts of the connection together. Bosun and both agents need about 700 MB when idle, so give each machine at least 2048 MB.

A sandbox gets a newer image, with a newer Bosun and agent, when it is put to sleep and woken. Nothing is changed while it runs.

An account that is taken off the list no longer sees its machines. They are put to sleep within a few minutes and keep their disk. Without `cloudMachines` or the connection they are hidden too, and Berth stops each after an hour, because nobody renews it. Do not change the `org` or `project` of a connection that has machines.

The log has `cloud_machine_created`, `cloud_machine_started`, `cloud_machine_stopped`, `cloud_machine_deleted`, `cloud_machine_failed` and `cloud_config`, without tokens, tickets or what the sandbox printed. The reverse proxy should allow `POST` requests at `/v0/cloud-machines` and `/v0/machine-sign-in/ticket`.

### Metadata retention

Relays with attachment storage advertise `metaCompact`. Set `BOSUN_API_META_PRUNE=1`
after upgrading the account's metadata readers and writers to enable checkpoint
installation. The relay retains metadata until an authorized client installs a signed
checkpoint. A relay with pruning disabled returns `meta_prune_disabled` for a new
checkpoint or reservation. It continues serving installed checkpoints.

Live clients try to compact after 512 additional verified metadata rows or
when a pending publication reaches the relay quota. They verify and sign a
bounded prefix on a separate connection.

To reserve upload space, send `meta_checkpoint_reserve` with `v: 0` and the exact
signed `checkpoint` frame nested under `checkpoint`. A successful response is
`meta_checkpoint_reserved` with `thread`, `base` and `expiresAt`. Use regular
`blob_put` and `blob_commit` calls for the designated parts, then send the signed
checkpoint for installation. A `meta_checkpoint_cancel` request with the same
fields releases the reservation. The reply is `meta_checkpoint_cancelled` with
`thread` and `base`. These reservations expire in 15 minutes.

## Recovery-code rotation checkpoint

The account service offers recovery-code rotation after verifying an independent
checkpoint witness. Mount a private persistent directory owned by the account
service. Keep it outside the PostgreSQL backup and restore boundary. The service
needs write access to that directory for the witness's rollback journal. Use
one API, or replicas on
one host that all mount this directory from its local disk. With replicas on
several hosts, leave the witness unset. Rotation is then not offered.

Create the witness once in a fresh deployment that has no recorded rotations.
Run the repository's pinned Bun with the same user that will run the account
service and with `BOSUN_API_RECOVERY_CHECKPOINT_FILE` set to the new file.

```sh
bun --no-env-file -e 'import { initializeRecoveryCheckpointLedger } from "./apps/api/src/recovery-checkpoints.ts"; initializeRecoveryCheckpointLedger(Bun.env.BOSUN_API_RECOVERY_CHECKPOINT_FILE ?? Bun.env.BOSUN_ACCOUNT_RECOVERY_CHECKPOINT_FILE!)'
```

Start the API service with that path in
`BOSUN_API_RECOVERY_CHECKPOINT_FILE` (or `BOSUN_ACCOUNT_RECOVERY_CHECKPOINT_FILE`). Preserve the witness across all
API restarts and database restores. A missing or divergent witness blocks
startup for a store with rotations. After an ambiguous commit, retain both
copies and restore authoritative state before restarting. The witness records
account IDs, sequence numbers, generations and entry hashes. Recovery secrets
remain on the devices.

## Push notifications (in-process)

Push delivery runs directly in-process inside `bosun-api` (`apps/api/src/push`).
There is no standalone `bosun-push` service, no inter-service credential, no
extra listening port, and no `POST /v1/push` delivery route (requests to
`/v1/push` return `404`).

All three providers are optional. If no provider credential files are mounted,
`bosun-api` starts cleanly and advertises no push capabilities (`GET /v1/push/vapid-public-key`
returns `404`). Only configured providers are advertised to client sockets:
- Client sockets receive `push: true` only when APNs is configured, `pushFcm: true`
  only when FCM is configured, and `pushWeb: true` + `webPushPublicKey` only when
  Web Push is configured.
- Machine sockets (`bosund`) receive `push: true` whenever at least one provider
  is configured so machines can emit provider-agnostic wakes and activity updates
  in APNs-only, FCM-only, Web-only, or mixed deployments.

Mount every provider credential as a private regular file owned by the service
user with mode `0400` or `0600` (no group/other bits). Never pass raw secrets in
environment variables.

- **APNs (iOS / iPadOS):** Mount all three files and set
  `BOSUN_PUSH_APNS_KEY_FILE` (`.p8` signing key), `BOSUN_PUSH_APNS_KEY_ID_FILE`,
  and `BOSUN_PUSH_APNS_TEAM_ID_FILE`. Optionally set
  `BOSUN_PUSH_APNS_ENVIRONMENT` to `production` (default) or `sandbox`.
  APNs topics remain fixed to `dev.bosun.client` and
  `dev.bosun.client.push-type.liveactivity`.
- **FCM (Android):** Mount the Firebase service-account JSON key and set
  `BOSUN_PUSH_FCM_CREDENTIALS_FILE`. `bosun-api` exchanges a signed RS256
  assertion for a short-lived OAuth access token in memory and sends data-only
  FCM HTTP v1 messages with fixed generic kinds or padded sealed activity rows.
- **Web Push (PWA, RFC 8291 / RFC 8292):** Mount the VAPID P-256 private key
  file (`BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE`) and set `BOSUN_PUSH_VAPID_SUBJECT`
  (`mailto:...` or public `https://...`). `bosun-api` derives the 65-byte
  uncompressed P-256 public key automatically and serves it at
  `GET /v1/push/vapid-public-key` and on `GET /v0/accounts` / `welcome`.
  Loopback Web Push endpoints are always rejected in runtime deployments.

Delivery enforces a process-wide burst/refill limit (60 burst, 1/s refill), a
rolling per-token limit (10 attempts/minute keyed by SHA-256 digest), bounded
retries with exponential backoff, closed fixed notice copy, and automatic
cleanup of permanently invalid tokens (`410`, `BadDeviceToken`,
`DeviceTokenNotForTopic`, `UNREGISTERED`, `SENDER_ID_MISMATCH`, and token-only
`INVALID_ARGUMENT`) without logging credentials, tokens, endpoints, or payloads.

### Upgrading from legacy standalone `bosun-push` gateway settings

1. Stop and remove the legacy `bosun-push` process/container and its inter-service
   relay credential file.
2. Remove all legacy gateway environment variables from `bosun-api`:
   `BOSUN_ACCOUNT_PUSH_URL`, `BOSUN_ACCOUNT_PUSH_CREDENTIAL_FILE`,
   `BOSUN_RELAY_PUSH_URL`, `BOSUN_RELAY_PUSH_CREDENTIAL_FILE`,
   `BOSUN_PUSH_RELAY_CREDENTIALS_FILE`, `BOSUN_PUSH_HOST`, `BOSUN_PUSH_PORT`,
   `BOSUN_ACCOUNT_PUSH_FCM`, and `BOSUN_ACCOUNT_PUSH_WEB`.
   `bosun-api` fails startup safely with a non-secret diagnostic listing any
   removed gateway variable names still present in the environment.
3. Mount the provider credential files (`BOSUN_PUSH_APNS_*`,
   `BOSUN_PUSH_FCM_CREDENTIALS_FILE`, `BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE` +
   `BOSUN_PUSH_VAPID_SUBJECT`) directly into the `bosun-api` container with
   private permissions (`0400` or `0600`). Setting only
   `BOSUN_ACCOUNT_WEB_PUSH_PUBLIC_KEY` / `BOSUN_PUSH_VAPID_PUBLIC_KEY` without
   the VAPID private key file and subject fails startup safely.
