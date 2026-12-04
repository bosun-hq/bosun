# Client local store

The host app loads `ext/local-store` through `apps/client/nsh.json`.
The Live Activity extension uses its existing
notification credential and does not link the store.

```tsx
import { localStore } from "bosun/local-store";

const threads = await localStore.listThreads();
const first = await localStore.timeline(threadId, null, 50);
const older = await localStore.timeline(threadId, { epoch: 0, seq: 42 }, 50);
await localStore.setSetting(null, "notifications", true);
await localStore.setSetting(accountId, "defaultModel", "example-model");
```

Database access runs on a worker and uses a single lazily opened connection
in the host. Opening reserves a session and releases the process mutex
before credential access. Host credential lookups return a locked error
when they would require interaction. That lets the desktop show its own
retry screen. Linux uses `$XDG_DATA_HOME/bosun` (default
`~/.local/share/bosun`). The Apple host uses `Library/Application
Support/dev.bosun.client` in its home directory. The key is a random
32-byte host credential scoped by `bosun-credentials`. Losing the credential
makes an existing database unavailable. The iOS store directory is excluded
from backups because its host credential is device-only.

### Recovering an unreadable store

The NSH bridge rejects calls with one of these stable error messages when
the corresponding state is detected:

- `STORE_CREDENTIAL_MISSING` means a database exists without its credential.
- `STORE_UNREADABLE` means SQLCipher cannot read the existing database
  with the available credential.
- `STORE_CREDENTIAL_LOCKED` means the system credential store is locked or
  Bosun needs permission to read the key. Unlock it or authorize access
  before retrying.
- `STORE_BUSY` means another app instance owns the store lock. Close that
  instance and retry.
- `STORE_OPENING` means another operation in this Bosun instance is still
  opening or resetting the store. Retry after it finishes.
- The desktop waits up to eight seconds for each startup or recovery request
  before showing a retry screen.

For the first two cases, explain that local settings, unsynced drafts and
unacknowledged commands will be lost. After the user confirms, call
`resetUnreadable()` and rebuild the relay projection from snapshot and tail.
The reset rechecks the failure under the store lock and refuses a readable
or missing database. A locked credential, busy store, I/O error, or newer
schema never authorizes reset.

## Projection

The sync layer verifies envelopes, decrypts them, and produces batches
for `applyProjection`. Batch arrays can be omitted when they have no
updates. The same batch format is accepted by `refreshProjection`,
which expects a complete replacement projection built from snapshot and
tail. Keep the sync loop's batch submissions ordered and await each write.
A refresh and the transition back to incremental relay batches should use
one sync owner so later updates cannot be overwritten by an older refresh.

- `threads` contains `id`, `machineId`, optional `projectId`, `header`,
  `unread`, `pinned`, and `archived`. Record-derived header patches set
  `preserveLocalFlags` so SQLite retains the current local values.
- `cursors` contains `threadId`, `epoch`, `seq`, and `headHash` (the
  verified relay head for resuming validation). `threadState` reads cursors
  and metadata together.
- `records` contains `threadId`, `epoch`, `seq`, `itemId`, `item`, and
  optional `searchable` text. The latest position wins per item.
  Snapshots can seed missing items without replacing existing versions.
  Both `timeline` (newest first) and `timelineAfter` (oldest first) accept the
  last row's `{ epoch, seq, itemId }` as an exclusive cursor. The item ID
  breaks ties at a snapshot position. `timelineAround` locates an item and
  reads both neighbor pages. Each page is capped at 200 records.
  `search` and `searchThread` accept literal substrings. The encrypted
  trigram index serves terms of three or more code points, and a separate
  index serves shorter terms. The v3 migration rebuilds both indexes in
  one transaction. Global search excludes archived threads unless
  `search(query, limit, true)` is used.
- `meta` contains `threadId`, `field`, `value`, and `hlc: { wall, n, dev }`.
  `readUpTo` uses the maximum `{ epoch, seq }` as in the protocol.
- `attachments` contains `id`, `threadId`, `metadata`, and `fileKey`.
  `attachment` also returns the device-local `cachePath`.
  `setAttachmentCache` sets or clears the path in the local cache.
- `devices`, `machines`, and `projects` each contain `{ id, value }` entries.
  Read them with `directory`.

Refresh commits rows, cursors and FTS together. It preserves local and
account settings, pending commands, and cache paths still matching the
refreshed attachment. Use device-local settings for unsynced drafts, keyed
by thread. Account settings are local pending the account sync contract
in #91.

## Live record projection

The relay-backed source can instantiate `RecordProjection(localStore)`
from `apps/client/src/data/record-projection.ts`. Delegate the
`threads`, `thread`, `timeline`, `around`, `searchMessages`, and `subscribe` facets to it and provide the verified
device list and thread keyring to each call. Read `cursor(threadId)` to
resume. Use `applyHistory` for ordered catch-up pages and for the complete
cutoff-anchored range of a revoked writer. Use `applyRecord` for an
individual active-writer record. A failed verification or write leaves the
persisted cursor unchanged. `record` and `activeRun` return the latest
durable request body and active run ID for command binding.

Use `applyFrame` for live frames and `clearFrames` on disconnect.
Text deltas reach the existing DataSource events without being written to
SQLite. A replayed delta is dropped. After an index gap the UI waits for
the durable assistant record to replace the partial stream. Disconnect also
freezes the preview until a durable update. Only a durable interrupted
status marks the message interrupted.

## Desktop history

The client opens cached threads at the latest 80 records and retains at most
320 timeline records. Both ends use keyset pagination. Global search (⌘K)
searches message bodies across threads alongside the existing title filter.
Its archive toggle includes archived titles and messages.
In-thread find (⌘F) limits the search to the current thread. Choosing a result
reads a bounded window around it. The cached projection currently opens
read-only while the relay data source is being implemented. An empty
projection opens the existing scripted demo.

## Outbox

Call `enqueue(id, command)` before sending. Read `pendingCommands(limit)`
oldest first, retry with the same command ID, then call `acknowledge(id)`
after relay confirmation. Acknowledgment discards the payload and keeps
the ID for deduplication. A database loss can recover the relay projection
from a snapshot and tail. The client should explain the loss of local
settings, unsynced drafts, and unacknowledged commands.

## Verification

```sh
mise exec rust -- cargo test --locked --manifest-path apps/client/ext/Cargo.toml --workspace
mise exec rust -- cargo test --locked --manifest-path apps/client/ext/Cargo.toml \
  -p bosun-local-store opens_and_recovers_with_host_credential -- --ignored
```

SQLCipher 4.6.1 uses CommonCrypto on Apple targets and vendored OpenSSL
on Linux. The iOS host applies protection class C to the directory before
creating the database or its sidecar files. The Linux ARM64 cross-check uses
`cargo check --target aarch64-unknown-linux-gnu` with a Linux-target C compiler
and sysroot. The iOS ARM64 simulator tests use the same schema and migrations
as macOS. The first-page benchmark measures the SQLite query and JSON
conversion after opening the encrypted connection.

Rust tests cover the NSH 0.6.1 bridge declarations and storage behavior.
Run the optional TSX smoke test with the NSH 0.6.1 CLI and runtime and an
unlocked credential store. The temporary directory selects a separate
fixture database and host credential. Reuse that path for the same fixture. Cargo compiles the fixture path into
the test runner. Set the variable only for this command:

```sh
cd tests/client-local-store
fixture_dir="$(mktemp -d)"
BOSUN_LOCAL_STORE_TEST_DIR="$fixture_dir" nsh test LocalStore.test.tsx
test -s "$fixture_dir/client.sqlite"
```

On a machine with an unlocked credential store, the live-client integration
suite can run against that native bridge too. From the repository root run
`BOSUN_LIVE_NATIVE_STORE=1 bun test tests/integration/client-live.test.ts`.
It runs the same daemon scenarios with the native NSH module, then restarts
the module's test runner and reads the SQLCipher history before reconnecting.
The fixture uses a temporary database directory and a unique test credential.
