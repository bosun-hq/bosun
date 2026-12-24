// Ciphertext-only storage on SQLite (bun:sqlite). The relay never decrypts or parses record bodies;
// it stores authenticated envelopes exactly as sent, after wire.ts validated their closed field set.
import { Database } from "bun:sqlite";
import { canonicalize, matchesPreviousHash } from "@bosun/crypto";
import { b64u, metaEnvelopeDigest, parseRecordEnvelope, ProtocolError } from "@bosun/protocol";
import type { MetaTailLimits } from "./meta-retention.ts";
import { MetaLog } from "./meta-log.ts";
import { migrateBlobStorage } from "./sqlite-blob-schema.ts";
import { THREAD_PURGE_CHARGES_SQL } from "./thread-purge.ts";
import { ThreadDeletionJournal } from "./thread-deletion-journal.ts";
import type {
  RecoveryAbort, RecoveryAbortOutcome, RecoveryAbortWrite, RecoveryCheckpoint, RecoveryCommit, RecoveryWrite,
  WitnessRecovery, WitnessRecoveryAbort,
} from "./recovery-checkpoints.ts";
import { parseCommand, parseDevice, parseDisc, parseGrantEnv, parseMeta, validText } from "./wire.ts";

const RECOVERY_ROTATION_ABORTS_SQL = `CREATE TABLE IF NOT EXISTS recovery_rotation_aborts (
  account TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK(seq > 1),
  hash BLOB NOT NULL CHECK(length(hash) = 32),
  aborted_at INTEGER NOT NULL,
  PRIMARY KEY (account, seq, hash)
)`;

export interface Head { epoch: number; seq: number; hash: Uint8Array; writer: string; account: string }

export type EnqueueResult = "queued" | "duplicate" | "revoked" | "mailbox_full";
export const MAILBOX_MAX_COUNT = 256;
export const MAILBOX_MAX_BYTES = 32 * 1024 * 1024;

interface Checkpoint {
  busy: number;
  log: number;
  checkpointed: number;
}

/** Format 9 keeps escrow grant slots separate by recovery generation. */
export const STORE_FORMAT = 9;

/** Why a database was refused. Counts only, never ids or content. */
export interface Incompatibility {
  reason: "unversioned" | "format_mismatch" | "invalid_rows";
  found: number | null;
  expected: number;
  invalid: { records: number; meta: number; commands: number; devices: number; discovery: number; grants: number };
}

export class StoreIncompatibleError extends Error {
  constructor(readonly detail: Incompatibility) {
    super(`relay database is incompatible (${detail.reason}); move it aside and start with a fresh database`);
    this.name = "StoreIncompatibleError";
  }
}

export class Store {
  readonly db: Database;
  readonly metadata: MetaLog;
  readonly deletions = new ThreadDeletionJournal(this);

  /** Opens or creates the database. Throws StoreIncompatibleError, without writing anything, if it is not usable. */
  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.metadata = new MetaLog(this.db);
    try {
      // Checked before any write (including the journal-mode pragma), so a refused database is untouched.
      const fresh = !this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get();
      const found = fresh ? STORE_FORMAT : this.check();
      this.db.run("PRAGMA busy_timeout = 1000");
      const journal = this.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get()?.journal_mode;
      if (journal !== "wal" && journal !== "memory") throw new Error("relay store requires WAL");
      // Acknowledged appends and mailbox delivery markers must survive a crash.
      this.db.run("PRAGMA synchronous = FULL");
      this.db.run("PRAGMA fullfsync = ON"); // Uses F_FULLFSYNC where supported (macOS).
      this.db.run("PRAGMA wal_autocheckpoint = 1000");
      this.db.run("PRAGMA journal_size_limit = 16777216");
      if (fresh) this.create();
      else if (found < STORE_FORMAT) this.db.transaction(() => {
        if (found === 1) this.createIdentity();
        if (found < 3) this.createAccess();
        if (found < 4) this.scopeThreads();
        if (found < 5) this.metadata.migrate();
        if (found < 6) this.metadata.migrateRetention();
        migrateBlobStorage(this.db);
        this.migrateRecoveryGenerations();
        this.stamp();
      })();
      this.db.run(`CREATE INDEX IF NOT EXISTS mailbox_live_quota ON mailbox (account, recipient, expires_at)
        WHERE acked_at IS NULL AND revoked_at IS NULL`);
      this.db.run("CREATE INDEX IF NOT EXISTS mailbox_expiry ON mailbox (expires_at)");
      this.db.run("CREATE INDEX IF NOT EXISTS mailbox_sender_id ON mailbox (account, sender, id)");
      this.db.run("CREATE INDEX IF NOT EXISTS grants_account_scope ON grants (account, scope, recipient)");
      if (this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_purge_objects'").get()) {
        this.db.run("CREATE INDEX IF NOT EXISTS thread_purge_objects_blob ON thread_purge_objects (account, blob)");
        this.db.run("CREATE INDEX IF NOT EXISTS thread_purge_objects_retry ON thread_purge_objects (retry_at)");
      }
      if (this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta_checkpoint_pins'").get()) {
        this.db.run("CREATE INDEX IF NOT EXISTS meta_checkpoint_pins_thread ON meta_checkpoint_pins (account, thread)");
      }
      this.db.run(THREAD_PURGE_CHARGES_SQL);
      this.db.run(RECOVERY_ROTATION_ABORTS_SQL);
    } catch (e) {
      this.db.close();
      throw e;
    }
  }

  private create(): void {
    this.db.transaction(() => {
      this.db.run("CREATE TABLE store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      this.db.query("INSERT INTO store_meta (key, value) VALUES ('format', ?)").run(String(STORE_FORMAT));
      this.db.run(`CREATE TABLE records (
        thread TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL,
        hash BLOB NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL,
        PRIMARY KEY (thread, epoch, seq))`);
      // writer = the device pinned by the thread's genesis record (§3.1); see server.ts onRecord.
      this.db.run(`CREATE TABLE heads (
        thread TEXT PRIMARY KEY, epoch INTEGER NOT NULL, seq INTEGER NOT NULL, hash BLOB NOT NULL, writer TEXT NOT NULL)`);
      // n is a monotonic enqueue sequence (AUTOINCREMENT never reuses values), so FIFO order does not
      // depend on the wall clock. Rows stay after ack or revoke as dedupe tombstones until expires_at.
      this.db.run(`CREATE TABLE mailbox (
        n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL, sender TEXT NOT NULL,
        envelope TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        delivered_at INTEGER, acked_at INTEGER, revoked_at INTEGER)`);
      this.db.run("CREATE INDEX mailbox_recipient_n ON mailbox (recipient, n)");
      this.db.run(`CREATE TABLE meta (
        thread TEXT NOT NULL, n INTEGER PRIMARY KEY AUTOINCREMENT, envelope TEXT NOT NULL, received_at INTEGER NOT NULL)`);
      this.db.run("CREATE INDEX meta_thread ON meta (thread, n)");
      this.createIdentity();
      this.createAccess();
      this.scopeThreads();
      this.metadata.migrate();
      this.metadata.migrateRetention();
      migrateBlobStorage(this.db);
      this.migrateRecoveryGenerations();
    })();
  }

  private createAccess(): void {
    this.db.run("ALTER TABLE heads ADD COLUMN account TEXT");
    this.db.run("ALTER TABLE meta ADD COLUMN account TEXT");
    this.db.run("ALTER TABLE mailbox RENAME TO legacy_mailbox");
    this.db.run(`CREATE TABLE mailbox (
      n INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, id TEXT NOT NULL,
      recipient TEXT NOT NULL, sender TEXT NOT NULL, envelope TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      delivered_at INTEGER, acked_at INTEGER, revoked_at INTEGER,
      UNIQUE (account, recipient, sender, id))`);
    this.db.run(`INSERT INTO mailbox
      SELECT n, '', id, recipient, sender, envelope, created_at, expires_at, delivered_at, acked_at, revoked_at
      FROM legacy_mailbox`);
    this.db.run(`INSERT INTO sqlite_sequence (name, seq)
      SELECT 'mailbox', seq FROM sqlite_sequence WHERE name = 'legacy_mailbox'
      AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'mailbox')`);
    this.db.run(`UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE(
      (SELECT seq FROM sqlite_sequence WHERE name = 'legacy_mailbox'), 0))
      WHERE name = 'mailbox'`);
    this.db.run("DROP TABLE legacy_mailbox");
    this.db.run("CREATE INDEX mailbox_recipient_n ON mailbox (account, recipient, n)");
    this.db.run("CREATE INDEX mailbox_legacy_id ON mailbox (id) WHERE account = ''");
    this.db.run(`CREATE TABLE relay_accounts (
      accountId TEXT PRIMARY KEY NOT NULL, userId TEXT NOT NULL UNIQUE, createdAt INTEGER NOT NULL,
      quota INTEGER, disabled INTEGER NOT NULL DEFAULT 0)`);
    this.db.run(`CREATE TABLE relay_presence (
      account TEXT NOT NULL, device TEXT NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY(account, device))`);
    this.db.run("CREATE TABLE pair_burns (rv TEXT PRIMARY KEY NOT NULL, until INTEGER NOT NULL)");
    this.db.run("ALTER TABLE grants ADD COLUMN account TEXT");
    this.db.run("UPDATE grants SET account = json_extract(envelope, '$.account')");
    this.db.run("CREATE INDEX grants_account_recipient ON grants (account, recipient, n)");
  }

  private scopeThreads(): void {
    this.db.run("ALTER TABLE records RENAME TO legacy_records");
    this.db.run("ALTER TABLE heads RENAME TO legacy_heads");
    this.db.run(`CREATE TABLE records (
      account TEXT NOT NULL, thread TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL,
      hash BLOB NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY (account, thread, epoch, seq))`);
    this.db.run(`CREATE TABLE heads (
      account TEXT NOT NULL, thread TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL,
      hash BLOB NOT NULL, writer TEXT NOT NULL, PRIMARY KEY (account, thread))`);
    this.db.run(`INSERT INTO records
      SELECT COALESCE(h.account, ''), r.thread, r.epoch, r.seq, r.hash, r.envelope, r.received_at
      FROM legacy_records r LEFT JOIN legacy_heads h ON h.thread = r.thread`);
    this.db.run(`INSERT INTO heads
      SELECT COALESCE(account, ''), thread, epoch, seq, hash, writer FROM legacy_heads`);
    this.db.run("DROP TABLE legacy_records");
    this.db.run("DROP TABLE legacy_heads");
  }

  setLastSeen(account: string, device: string, at: number): void {
    this.db.query(`INSERT INTO relay_presence VALUES (?, ?, ?)
      ON CONFLICT(account, device) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)`).run(account, device, at);
  }

  lastSeen(account: string): Map<string, number> {
    const rows = this.db.query<{ device: string; last_seen: number }, [string]>(
      "SELECT device, last_seen FROM relay_presence WHERE account = ?").all(account);
    return new Map(rows.map(({ device, last_seen }) => [device, last_seen]));
  }

  pairBurned(rv: string, now: number): boolean {
    return !!this.db.query("SELECT 1 FROM pair_burns WHERE rv = ? AND until > ?").get(rv, now);
  }

  burnPair(rv: string, until: number): void {
    this.db.query("INSERT OR REPLACE INTO pair_burns VALUES (?, ?)").run(rv, until);
  }

  prunePairBurns(now: number): void {
    this.db.query("DELETE FROM pair_burns WHERE until <= ?").run(now);
  }

  private stamp(): void {
    this.db.query("UPDATE store_meta SET value = ? WHERE key = 'format'").run(String(STORE_FORMAT));
  }

  private migrateRecoveryGenerations(): void {
    const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(devlist)").all();
    if (columns.some(column => column.name === "recovery_generation")) return;
    this.db.run(`ALTER TABLE devlist ADD COLUMN recovery_generation INTEGER NOT NULL DEFAULT 0
      CHECK(recovery_generation BETWEEN 0 AND 64)`);
    this.db.run(`CREATE UNIQUE INDEX devlist_recovery_generation ON devlist (account, recovery_generation)
      WHERE recovery_generation > 0`);
    this.db.run("ALTER TABLE grants RENAME TO legacy_grants");
    this.db.run(`CREATE TABLE grants (
      n INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, key TEXT NOT NULL, recipient TEXT NOT NULL, author TEXT NOT NULL,
      envelope TEXT NOT NULL, received_at INTEGER NOT NULL, account TEXT NOT NULL,
      recovery_generation INTEGER NOT NULL DEFAULT 0 CHECK(recovery_generation BETWEEN 0 AND 64),
      CHECK(recovery_generation = 0 OR recipient = account),
      UNIQUE (scope, key, recipient, author, recovery_generation))`);
    this.db.run(`INSERT INTO grants (n, scope, key, recipient, author, envelope, received_at, account)
      SELECT n, scope, key, recipient, author, envelope, received_at, account FROM legacy_grants`);
    this.db.run(`INSERT INTO sqlite_sequence (name, seq)
      SELECT 'grants', seq FROM sqlite_sequence WHERE name = 'legacy_grants'
      AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'grants')`);
    this.db.run(`UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE(
      (SELECT seq FROM sqlite_sequence WHERE name = 'legacy_grants'), 0)) WHERE name = 'grants'`);
    this.db.run("DROP TABLE legacy_grants");
    this.db.run("CREATE INDEX grants_recipient ON grants (recipient, n)");
    this.db.run("CREATE INDEX grants_account_recipient ON grants (account, recipient, n)");
  }

  /** §11: the signed device list per account, the latest discovery record per device, key grants per (scope, key, recipient). */
  private createIdentity(): void {
    this.db.run(`CREATE TABLE devlist (
      account TEXT NOT NULL, seq INTEGER NOT NULL, hash BLOB NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY (account, seq))`);
    this.db.run(`CREATE TABLE discovery (
      account TEXT NOT NULL, author TEXT NOT NULL, seq INTEGER NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY (account, author))`);
    // One slot per sealer, so a device cannot occupy another device's grant to the same recipient (§11.3).
    this.db.run(`CREATE TABLE grants (
      n INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, key TEXT NOT NULL, recipient TEXT NOT NULL, author TEXT NOT NULL,
      envelope TEXT NOT NULL, received_at INTEGER NOT NULL, UNIQUE (scope, key, recipient, author))`);
    this.db.run("CREATE INDEX grants_recipient ON grants (recipient, n)");
    // The first verified commitment of a thread key (signed by the thread's writer); a different one is key_conflict.
    this.db.run(`CREATE TABLE key_commits (scope TEXT NOT NULL, key TEXT NOT NULL, commit_hash TEXT NOT NULL, PRIMARY KEY (scope, key))`);
  }

  /** Read-only: the format stamp must match and every stored envelope must pass the current wire rules. */
  private check(): number {
    const none = { records: 0, meta: 0, commands: 0, devices: 0, discovery: 0, grants: 0 };
    const hasStamp = !!this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_meta'").get();
    const row = hasStamp ? this.db.query<{ value: string }, []>("SELECT value FROM store_meta WHERE key = 'format'").get() : null;
    if (!row) throw new StoreIncompatibleError({ reason: "unversioned", found: null, expected: STORE_FORMAT, invalid: none });
    const found = Number(row.value);
    if (![1, 2, 3, 4, 5, 6, 7, 8, STORE_FORMAT].includes(found)) throw new StoreIncompatibleError({ reason: "format_mismatch", found, expected: STORE_FORMAT, invalid: none });
    const invalid = { ...none };
    for (const r of this.db.query<{ thread: string; epoch: number; seq: number; envelope: string }, []>("SELECT thread, epoch, seq, envelope FROM records").iterate()) {
      const env = validText(r.envelope, parseRecordEnvelope);
      if (!env || env.thread !== r.thread || env.epoch !== r.epoch || env.seq !== r.seq) invalid.records++;
    }
    for (const r of this.db.query<{ thread: string; envelope: string }, []>("SELECT thread, envelope FROM meta").iterate()) {
      const env = validText(r.envelope, parseMeta);
      if (!env || env.thread !== r.thread) invalid.meta++;
    }
    if (found >= 5) invalid.meta += this.metadata.invalidCount(found >= 6);
    for (const r of this.db.query<{ id: string; recipient: string; sender: string; envelope: string }, []>(
      "SELECT id, recipient, sender, envelope FROM mailbox WHERE acked_at IS NULL AND revoked_at IS NULL").iterate()) {
      const env = validText(r.envelope, parseCommand);
      if (!env || env.id !== r.id || env.to !== r.recipient || env.from !== r.sender) invalid.commands++;
    }
    if (found >= 2) {
      // Structure only; the chain itself is re-verified by the relay when it loads an account's list (server.ts).
      const generation = found >= 9 ? "recovery_generation" : "0 AS recovery_generation";
      for (const r of this.db.query<{ account: string; seq: number; envelope: string; recovery_generation: number }, []>(
        `SELECT account, seq, envelope, ${generation} FROM devlist`,
      ).iterate()) {
        const env = validText(r.envelope, parseDevice);
        if (!env || env.account !== r.account || env.seq !== r.seq ||
            ("generation" in env ? env.generation : 0) !== r.recovery_generation) invalid.devices++;
      }
      for (const r of this.db.query<{ account: string; author: string; seq: number; envelope: string }, []>("SELECT account, author, seq, envelope FROM discovery").iterate()) {
        const env = validText(r.envelope, parseDisc);
        if (!env || env.account !== r.account || env.author !== r.author || env.seq !== r.seq) invalid.discovery++;
      }
      const grants = `SELECT ${found >= 3 ? "account" : "NULL AS account"}, scope, key, recipient, author, envelope, ${generation} FROM grants`;
      for (const r of this.db.query<{ account: string | null; scope: string; key: string; recipient: string; author: string; envelope: string; recovery_generation: number }, []>(grants).iterate()) {
        const env = validText(r.envelope, parseGrantEnv);
        if (!env || (found >= 3 && env.account !== r.account) || env.scope !== r.scope ||
            env.key !== r.key || env.to !== r.recipient || env.author !== r.author ||
            ("recoveryGeneration" in env ? env.recoveryGeneration ?? 0 : 0) !== r.recovery_generation) invalid.grants++;
      }
    }
    if (Object.values(invalid).some((n) => n > 0)) {
      throw new StoreIncompatibleError({ reason: "invalid_rows", found, expected: STORE_FORMAT, invalid });
    }
    return found;
  }

  head(thread: string, account = ""): Head | undefined {
    const row = this.db.query<Head, [string, string]>(
      "SELECT epoch, seq, hash, writer, account FROM heads WHERE account = ? AND thread = ?").get(account, thread);
    return row ? { ...row, hash: new Uint8Array(row.hash) } : undefined;
  }

  recordHashAt(thread: string, epoch: number, seq: number, account: string): Uint8Array | undefined {
    const row = this.db.query<{ hash: Uint8Array }, [string, string, number, number]>(
      "SELECT hash FROM records WHERE account = ? AND thread = ? AND epoch = ? AND seq = ?")
      .get(account, thread, epoch, seq);
    return row?.hash;
  }

  /** Commits the record and the new head together. `writer` is only written when the head is created. */
  append(thread: string, epoch: number, seq: number, hash: Uint8Array, writer: string, envelope: string, now: number, account = ""): void {
    this.db.transaction(() => {
      this.requireLiveThread(account, thread);
      this.db.query("INSERT INTO records (account, thread, epoch, seq, hash, envelope, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(account, thread, epoch, seq, hash, envelope, now);
      this.db.query(`INSERT INTO heads (account, thread, epoch, seq, hash, writer) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account, thread) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq, hash = excluded.hash`)
        .run(account, thread, epoch, seq, hash, writer);
    }).immediate();
  }

  *page(thread: string, epoch: number, after: number, limit: number, account = ""): Iterable<{ seq: number; envelope: string }> {
    // Bun's iterate() can leave the statement active after an early exit. Finalize it before
    // yielding to another actor or checkpointing the WAL.
    using stmt = this.db.prepare<{ seq: number; envelope: string }, [string, string, number, number, number]>(
      "SELECT seq, envelope FROM records WHERE account = ? AND thread = ? AND epoch = ? AND seq > ? ORDER BY seq LIMIT ?");
    yield* stmt.iterate(account, thread, epoch, after, limit);
  }

  /** An acknowledged or revoked tuple stays as a tombstone until expiry. Dev sockets retain the old id key. */
  enqueue(account: string, id: string, recipient: string, sender: string, envelope: string, now: number, ttlMs: number): { result: EnqueueResult; n?: number } {
    return this.db.transaction((): { result: EnqueueResult; n?: number } => {
      const row = account
        ? this.db.query<{ revoked_at: number | null }, [string, string, string, string]>(
          "SELECT revoked_at FROM mailbox WHERE account = ? AND recipient = ? AND sender = ? AND id = ?").get(account, recipient, sender, id)
        : this.db.query<{ revoked_at: number | null }, [string]>(
          "SELECT revoked_at FROM mailbox WHERE account = '' AND id = ?").get(id);
      if (row) return { result: row.revoked_at === null ? "duplicate" : "revoked" };
      const usage = this.db.query<{ count: number; bytes: number }, [string, string, number]>(`SELECT
        COUNT(*) AS count, COALESCE(SUM(length(CAST(envelope AS BLOB))), 0) AS bytes
        FROM mailbox WHERE account = ? AND recipient = ? AND expires_at > ?
        AND acked_at IS NULL AND revoked_at IS NULL`).get(account, recipient, now)!;
      if (usage.count >= MAILBOX_MAX_COUNT || usage.bytes + Buffer.byteLength(envelope) > MAILBOX_MAX_BYTES) {
        return { result: "mailbox_full" };
      }
      const { lastInsertRowid } = this.db.query(
        "INSERT INTO mailbox (account, id, recipient, sender, envelope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(account, id, recipient, sender, envelope, now, now + ttlMs);
      return { result: "queued", n: Number(lastInsertRowid) };
    }).immediate();
  }

  /** Every queued command, oldest first, redelivered until acknowledged. */
  pending(recipient: string, now: number, account = "", afterN = 0, limit = -1) {
    return this.db.query<{ n: number; id: string; sender: string; envelope: string }, [string, string, number, number, number]>(
      "SELECT n, id, sender, envelope FROM mailbox WHERE account = ? AND recipient = ? AND n > ? AND acked_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY n LIMIT ?")
      .all(account, recipient, afterN, now, limit);
  }

  /** Persists the no-revoke boundary before a command leaves the relay (§9). */
  markDelivered(rows: readonly number[], now: number): void {
    if (!rows.length) return;
    const update = this.db.query("UPDATE mailbox SET delivered_at = COALESCE(delivered_at, ?) WHERE n = ? AND revoked_at IS NULL");
    this.db.transaction(() => { for (const row of rows) update.run(now, row); })();
  }

  ack(account: string, id: string, recipient: string, sender: string | null, now: number): boolean {
    return this.db.query(`UPDATE mailbox SET acked_at = ?, envelope = ''
      WHERE account = ? AND id = ? AND recipient = ? AND (? IS NULL OR sender = ?)
        AND acked_at IS NULL AND revoked_at IS NULL AND delivered_at IS NOT NULL`)
      .run(now, account, id, recipient, sender, sender).changes > 0;
  }

  revoke(account: string, id: string, sender: string, recipient: string | null, now: number, ttlMs: number): "revoked" | "already_delivered" | "not_found" {
    return this.db.transaction(() => {
      const row = this.db.query<{ n: number; delivered_at: number | null; revoked_at: number | null }, [string, string, string, string | null, string | null]>(
        "SELECT n, delivered_at, revoked_at FROM mailbox WHERE account = ? AND id = ? AND sender = ? AND (? IS NULL OR recipient = ?)")
        .get(account, id, sender, recipient, recipient);
      if (!row) return "not_found" as const;
      if (row.revoked_at !== null) return "revoked" as const;
      if (row.delivered_at !== null) return "already_delivered" as const;
      this.db.query("UPDATE mailbox SET revoked_at = ?, envelope = '', expires_at = MAX(expires_at, ?) WHERE n = ?").run(now, now + ttlMs, row.n);
      return "revoked" as const;
    })();
  }

  /** Retain tombstones for traffic involving revoked devices. Report pending commands to their senders. */
  expireDevice(account: string, device: string, now: number) {
    return this.db.query<{ id: string; sender: string; recipient: string }, [number, string, string, string]>(`
      UPDATE mailbox SET acked_at = ?, envelope = ''
      WHERE account = ? AND (recipient = ? OR sender = ?) AND acked_at IS NULL AND revoked_at IS NULL
      RETURNING id, sender, recipient`).all(now, account, device, device);
  }

  /** Drops expired rows and returns pending commands for expiry notices. */
  expired(now: number) {
    return this.db.transaction(() => {
      const rows = this.db.query<{ account: string; id: string; sender: string; recipient: string }, [number]>(
        "SELECT account, id, sender, recipient FROM mailbox WHERE acked_at IS NULL AND revoked_at IS NULL AND expires_at <= ?").all(now);
      this.db.query("DELETE FROM mailbox WHERE expires_at <= ?").run(now);
      return rows;
    })();
  }

  addMeta(thread: string, envelope: string, now: number, account: string | null, digest?: string, limits?: MetaTailLimits) {
    return this.db.transaction(() => {
      if (account) this.requireLiveThread(account, thread);
      return this.metadata.append(thread, envelope, now, account, digest ?? metaEnvelopeDigest(new TextEncoder().encode(envelope)), limits);
    }).immediate();
  }

  recordKey(account: string, thread: string, epoch: number, seq: number): string | undefined {
    return this.db.query<{ key: string }, [string, string, number, number]>(`
      SELECT json_extract(envelope, '$.key') AS key FROM records
      WHERE account = ? AND thread = ? AND epoch = ? AND seq = ?`).get(account, thread, epoch, seq)?.key;
  }

  /** A staged or unknown key does not prove that the writer retired it. */
  wasThreadKeyApplied(account: string, thread: string, recipient: string, key: string, beforeEpoch: number): boolean {
    return !!this.db.query(`
      SELECT 1 FROM grants g JOIN records r
        ON r.account = g.account AND r.thread = g.scope
        AND r.epoch = json_extract(g.envelope, '$.fromEpoch') AND r.seq = 1
      WHERE g.account = ? AND g.scope = ? AND g.recipient = ? AND g.key = ?
        AND r.epoch < ? AND json_extract(r.envelope, '$.key') = g.key
      LIMIT 1`).get(account, thread, recipient, key, beforeEpoch);
  }

  *metaFor(thread: string, account: string | null = null): Iterable<string> {
    using stmt = this.db.prepare<{ envelope: string }, [string, string | null]>(
      "SELECT envelope FROM meta WHERE thread = ? AND account IS ? ORDER BY n");
    for (const row of stmt.iterate(thread, account)) yield row.envelope;
  }

  // ---- identity (§11) ----

  *devEntries(account: string, after = 0, limit = -1): Iterable<{ seq: number; envelope: string }> {
    using stmt = this.db.prepare<{ seq: number; envelope: string }, [string, number, number]>(
      "SELECT seq, envelope FROM devlist WHERE account = ? AND seq > ? ORDER BY seq LIMIT ?");
    yield* stmt.iterate(account, after, limit);
  }

  devHead(account: string): { seq: number; hash: Uint8Array } | null {
    return this.db.query<{ seq: number; hash: Uint8Array }, [string]>(
      "SELECT seq, hash FROM devlist WHERE account = ? ORDER BY seq DESC LIMIT 1").get(account);
  }

  devEntry(account: string, seq: number): { seq: number; hash: Uint8Array; envelope: string } | null {
    return this.db.query<{ seq: number; hash: Uint8Array; envelope: string }, [string, number]>(
      "SELECT seq, hash, envelope FROM devlist WHERE account = ? AND seq = ?").get(account, seq);
  }

  devAppend(account: string, seq: number, hash: Uint8Array, envelope: string, now: number): void {
    this.db.query("INSERT INTO devlist (account, seq, hash, envelope, received_at) VALUES (?, ?, ?, ?, ?)").run(account, seq, hash, envelope, now);
  }

  private recoveryCheckpoint(account: string): RecoveryCheckpoint | null {
    return this.db.query<RecoveryCheckpoint, [string]>(
      `SELECT account, seq, hash, recovery_generation AS generation FROM devlist
      WHERE account = ? AND recovery_generation > 0 ORDER BY recovery_generation DESC LIMIT 1`,
    ).get(account);
  }

  recoveryCheckpoints(): RecoveryCheckpoint[] {
    return this.db.query<RecoveryCheckpoint, []>(
      "SELECT account, seq, hash, recovery_generation AS generation FROM devlist WHERE recovery_generation > 0",
    ).all();
  }

  recoveryAborts(): RecoveryAbort[] {
    return this.db.query<RecoveryAbort, []>(
      "SELECT account, seq, hash FROM recovery_rotation_aborts",
    ).all();
  }

  isRecoveryAborted(account: string, seq: number, hash: Uint8Array): boolean {
    return !!this.db.query(
      "SELECT 1 FROM recovery_rotation_aborts WHERE account = ? AND seq = ? AND hash = ?",
    ).get(account, seq, hash);
  }

  recoveryAppend(write: RecoveryWrite, witness: WitnessRecovery): RecoveryCommit {
    return this.db.transaction(() => {
      const { account, generation, seq, prev, hash, envelope, now } = write;
      if (this.isRecoveryAborted(account, seq, hash)) return "aborted";
      const enabled = this.db.query("SELECT 1 FROM relay_accounts WHERE accountId = ? AND disabled = 0").get(account);
      if (!enabled) return "disabled";
      const head = this.devHead(account);
      const previous = this.recoveryCheckpoint(account);
      if (!head || seq !== head.seq + 1 || !matchesPreviousHash(prev, head.hash) || generation !== (previous?.generation ?? 0) + 1) {
        return "seq_conflict";
      }
      this.db.run(`INSERT INTO devlist (account, seq, hash, envelope, received_at, recovery_generation)
        VALUES (?, ?, ?, ?, ?, ?)`, [account, seq, hash, envelope, now, generation]);
      witness({ account, generation, seq, hash }, previous);
      return "stored";
    }).immediate();
  }

  recoveryAbort(write: RecoveryAbortWrite, witness: WitnessRecoveryAbort): RecoveryAbortOutcome {
    return this.db.transaction((): RecoveryAbortOutcome => {
      const { account, seq, hash, envelope, now } = write;
      const prior = this.devEntry(account, seq);
      if (prior && matchesPreviousHash(prior.hash, hash) && canonicalize(JSON.parse(prior.envelope)) === envelope) {
        return { result: "applied", head: { seq, hash: b64u(hash) } };
      }
      if (this.isRecoveryAborted(account, seq, hash)) return { result: "never_applies" };
      this.db.run(
        "INSERT INTO recovery_rotation_aborts (account, seq, hash, aborted_at) VALUES (?, ?, ?, ?)",
        [account, seq, hash, now],
      );
      witness({ account, seq, hash });
      return { result: "never_applies" };
    }).immediate();
  }

  discSeq(account: string, author: string): number {
    return this.db.query<{ seq: number }, [string, string]>("SELECT seq FROM discovery WHERE account = ? AND author = ?").get(account, author)?.seq ?? 0;
  }

  /** Keeps only the latest record per device; the caller checked that `seq` is higher. */
  discPut(account: string, author: string, seq: number, envelope: string, now: number): void {
    this.db.query("INSERT INTO discovery (account, author, seq, envelope, received_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account, author) DO UPDATE SET seq = excluded.seq, envelope = excluded.envelope, received_at = excluded.received_at")
      .run(account, author, seq, envelope, now);
  }

  /** Latest record per device, ordered by author, after the `after` author (paging cursor). */
  *discAll(account: string, after = "", limit = -1): Iterable<{ author: string; envelope: string }> {
    using stmt = this.db.prepare<{ author: string; envelope: string }, [string, string, number]>(
      "SELECT author, envelope FROM discovery WHERE account = ? AND author > ? ORDER BY author LIMIT ?");
    yield* stmt.iterate(account, after, limit);
  }

  /** Pins the first verified commitment of a thread key; a different commitment for the same (scope, key) is refused. */
  keyCommitPut(scope: string, key: string, commit: string): boolean {
    this.db.query("INSERT OR IGNORE INTO key_commits (scope, key, commit_hash) VALUES (?, ?, ?)").run(scope, key, commit);
    return this.db.query<{ commit_hash: string }, [string, string]>("SELECT commit_hash FROM key_commits WHERE scope = ? AND key = ?").get(scope, key)?.commit_hash === commit;
  }

  /** The verified grant pins a thread's writer even before the first append. */
  threadGrantWriter(account: string, thread: string): string | undefined {
    return this.db.query<{ writer: string }, [string, string]>(`
      SELECT json_extract(envelope, '$.writer') AS writer FROM grants
      WHERE scope = ? AND account = ? AND json_type(envelope, '$.writer') = 'text'
      LIMIT 1
    `).get(thread, account)?.writer;
  }

  hasThreadGrant(account: string, thread: string, recipient?: string): boolean {
    if (recipient === undefined) return !!this.db.query("SELECT 1 FROM grants WHERE scope = ? AND account = ? LIMIT 1").get(thread, account);
    return !!this.db.query("SELECT 1 FROM grants WHERE account = ? AND recipient = ? AND scope = ? LIMIT 1").get(account, recipient, thread);
  }

  /** The durable writer pin is the writer's verified k1 grant to itself. */
  genesisGrant(account: string, thread: string): string | undefined {
    return this.db.query<{ envelope: string }, [string, string]>(`
      SELECT envelope FROM grants WHERE scope = ? AND account = ? AND key = 'k1' AND recipient = author
        AND json_extract(envelope, '$.writer') = author AND json_extract(envelope, '$.fromEpoch') = 0
      LIMIT 1
    `).get(thread, account)?.envelope;
  }

  /** Account grants are verified against the signed commitment before insertion. */
  accountGrantRecipients(account: string, key: string): Set<string> {
    const rows = this.db.query<{ recipient: string }, [string, string, string]>(
      "SELECT DISTINCT recipient FROM grants WHERE scope = ? AND key = ? AND account = ?",
    ).all(account, key, account);
    return new Set(rows.map(row => row.recipient));
  }

  /** One grant per sealer and escrow generation. Keep a previously stored grant byte-for-byte. */
  grantPut(
    account: string, scope: string, key: string, recipient: string, author: string, envelope: string, now: number,
    recoveryGeneration?: number,
  ): "stored" | "duplicate" | "stale_recovery_generation" {
    const result = this.grantWithCommit(account, scope, key, recipient, author, envelope, now,
      undefined, undefined, recoveryGeneration);
    if (result === "key_conflict") throw new Error("Unexpected storage pin conflict");
    return result;
  }

  grantWithCommit(
    account: string, scope: string, key: string, recipient: string, author: string, envelope: string, now: number,
    commit?: string, pin?: { writer: string | undefined; tnonce: string | undefined; commit: string },
    recoveryGeneration?: number,
  ): "stored" | "duplicate" | "key_conflict" | "stale_recovery_generation" {
    return this.db.transaction(() => {
      this.requireLiveThread(account, scope);
      const generation = recoveryGeneration ?? 0;
      if (recipient === account && generation !== (this.recoveryCheckpoint(account)?.generation ?? 0)) {
        return "stale_recovery_generation";
      }
      if (commit !== undefined && !this.keyCommitPut(scope, key, commit)) return "key_conflict";
      const res = this.db.query(`INSERT INTO grants
        (scope, key, recipient, author, envelope, received_at, account, recovery_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, key, recipient, author, recovery_generation) DO NOTHING`)
        .run(scope, key, recipient, author, envelope, now, account, generation);
      if (res.changes) return "stored";
      if (pin) {
        const priorPin = this.genesisGrant(account, scope);
        if (!priorPin) return "key_conflict";
        const prior = parseGrantEnv(JSON.parse(priorPin));
        if (prior.writer !== pin.writer || prior.tnonce !== pin.tnonce || prior.commit !== pin.commit) return "key_conflict";
      }
      return "duplicate";
    }).immediate();
  }

  /** Grants for `recipient` (optionally one scope) after cursor `after` (the row number), oldest first. */
  *grantsFor(recipient: string, opts: { account?: string; scope?: string; after?: number; limit?: number } = {}): Iterable<{ n: number; envelope: string; account: string }> {
    const { account, scope, after = 0, limit = -1 } = opts;
    const clauses = ["recipient = ?", "n > ?", `NOT EXISTS (
      SELECT 1 FROM thread_deletion_journal d WHERE d.account = grants.account AND d.thread = grants.scope
    )`];
    const params: (number | string)[] = [recipient, after];
    if (account !== undefined) { clauses.push("account = ?"); params.push(account); }
    if (scope !== undefined) { clauses.push("scope = ?"); params.push(scope); }
    using stmt = this.db.prepare<{ n: number; envelope: string; account: string }, (number | string)[]>(
      `SELECT n, envelope, account FROM grants WHERE ${clauses.join(" AND ")} ORDER BY n LIMIT ?`);
    yield* stmt.iterate(...params, limit);
  }

  private requireLiveThread(account: string, thread: string) {
    if (account && this.deletions.lookup(account, thread)) throw new ProtocolError("thread_deleted", "Thread is terminal");
  }

  checkpoint(mode: "PASSIVE" | "TRUNCATE"): Checkpoint {
    return this.db.query<Checkpoint, []>(`PRAGMA wal_checkpoint(${mode})`).get()!;
  }

  close(): void { this.db.close(); }
}
