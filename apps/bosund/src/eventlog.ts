import { Database } from "bun:sqlite";
import {
  createFenceTables, fencesActive, freshStore, installFenceGuards, LocalStateRefusedError, maxLocalStateVersion, ownedTransaction, precheckLocalState, checkLocalState,
  REQUIRED_FEATURE_SCHEMA, syncSchemaVersion,
} from "./local-fences.ts";
import { profilesEnforced } from "./profile-enforcement.ts";
import { EVENT_LOG_SCHEMA_VERSION, LOCAL_STATE_VERSION, THREAD_DELETE_SCHEMA_VERSION, userVersion } from "./state-version.ts";

/**
 * Local, authoritative per-thread log (plan §7.4). Records are keyed by
 * (thread, epoch, seq); the payload stays opaque here (it will be the
 * protocol envelope from `@bosun/protocol` once BOS-101 lands).
 *
 * This interface is the seam the protocol package will plug into: callers
 * depend on `EventLog`, not on SQLite.
 */
export interface EventLog {
  appendRecord(record: AppendInput): Head;
  head(thread: string, epoch?: number): Head | null;
  readRecords(thread: string, options?: ReadOptions): StoredRecord[];
  listThreads(): ThreadSummary[];
  stats(): { threads: number; records: number };
  close(): void;
}

export interface Head {
  thread: string;
  epoch: number;
  seq: number;
}

export interface AppendInput extends Head {
  payload: Uint8Array;
}

export interface StoredRecord extends Head {
  payload: Uint8Array;
  /** Local wall clock at append time, milliseconds. */
  appendedAt: number;
}

export interface ReadOptions {
  /** Defaults to the thread's latest epoch. */
  epoch?: number;
  /** Return records with seq > afterSeq. Defaults to 0. */
  afterSeq?: number;
  /** Defaults to 500. */
  limit?: number;
}

export interface ThreadSummary {
  thread: string;
  createdAt: number;
  head: Head | null;
}

export type ConflictReason = "seq_mismatch" | "stale_epoch";

/** Thrown when an append does not extend the current head; carries the head. */
export class AppendConflictError extends Error {
  constructor(
    readonly reason: ConflictReason,
    readonly head: Head | null,
    readonly attempted: Head,
  ) {
    const at = head ? `${head.epoch}/${head.seq}` : "empty";
    super(`append rejected (${reason}): head is ${at}, got ${attempted.epoch}/${attempted.seq}`);
    this.name = "AppendConflictError";
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS threads (
  thread      TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS records (
  thread      TEXT NOT NULL REFERENCES threads(thread),
  epoch       INTEGER NOT NULL CHECK (epoch >= 0),
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  payload     BLOB NOT NULL,
  appended_at INTEGER NOT NULL,
  PRIMARY KEY (thread, epoch, seq)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS thread_delete_journal (
  account TEXT NOT NULL,
  writer TEXT NOT NULL,
  root TEXT NOT NULL UNIQUE,
  generation INTEGER PRIMARY KEY,
  request_digest TEXT NOT NULL,
  CHECK (generation > 0)
) STRICT;

CREATE TABLE IF NOT EXISTS thread_delete_fence (
  thread TEXT PRIMARY KEY,
  root TEXT NOT NULL REFERENCES thread_delete_journal(root),
  ordinal INTEGER NOT NULL,
  nonce TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  marker TEXT,
  service_state INTEGER NOT NULL DEFAULT 0 CHECK (service_state BETWEEN 0 AND 2),
  local_done INTEGER NOT NULL DEFAULT 0 CHECK (local_done IN (0, 1)),
  UNIQUE (root, ordinal)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS thread_delete_dependency (
  parent TEXT NOT NULL,
  child TEXT NOT NULL,
  PRIMARY KEY (parent, child)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS thread_delete_workspace (
  thread TEXT PRIMARY KEY REFERENCES thread_delete_fence(thread),
  lifecycle TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS thread_delete_stage (
  thread TEXT NOT NULL REFERENCES thread_delete_fence(thread),
  staged TEXT NOT NULL,
  PRIMARY KEY (thread, staged)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS thread_delete_source (
  account TEXT NOT NULL,
  writer TEXT NOT NULL,
  staged TEXT NOT NULL,
  PRIMARY KEY (account, writer, staged)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS thread_delete_fence_record
BEFORE INSERT ON records
WHEN EXISTS (SELECT 1 FROM thread_delete_fence WHERE thread = NEW.thread)
BEGIN
  SELECT RAISE(ABORT, 'thread deletion fence');
END;
`;

export {
  EVENT_LOG_SCHEMA_VERSION, LOCAL_STATE_VERSION, NATIVE_PROFILE_SCHEMA_VERSION, PREPARED_THREAD_SCHEMA_VERSION,
  SCRATCH_REMOVAL_SCHEMA_VERSION, SCRATCH_THREAD_SCHEMA_VERSION, THREAD_DELETE_SCHEMA_VERSION, USER_RETRY_SCHEMA_VERSION,
  legacyCeiling, legacyRequiredVersion,
} from "./state-version.ts";
export { requiredSchemaVersion, syncSchemaVersion } from "./local-fences.ts";

/** The newest local state version a build with named fences opens (§8.8); the profile switch acts on numbered state. */
export const MAX_SCHEMA_VERSION = LOCAL_STATE_VERSION;

/** The newest state this process opens: 9, with numbered state checked against `legacyCeiling()` at open. */
export function maxSchemaVersion(): number {
  return maxLocalStateVersion();
}

/** Rows that hold the writer at `NATIVE_PROFILE_SCHEMA_VERSION`, one per operator-disabled profile or profile attempt. */
export const NATIVE_PROFILE_FENCE_SCHEMA = `
CREATE TABLE IF NOT EXISTS native_profile_fence (
  kind TEXT NOT NULL CHECK (kind IN ('operator', 'parent', 'target')),
  key TEXT NOT NULL,
  PRIMARY KEY (kind, key)
) STRICT, WITHOUT ROWID;
`;

export type DeletionSourceScope = { account: string; writer: string };

export function isImportSuppressed(db: Database, scope: DeletionSourceScope, staged: string): boolean {
  return !!db.query("SELECT 1 FROM thread_delete_source WHERE account = ? AND writer = ? AND staged = ?")
    .get(scope.account, scope.writer, staged);
}

function checkHeadShape(h: Head): void {
  if (typeof h.thread !== "string" || h.thread.length === 0 || h.thread.length > 128) {
    throw new TypeError("thread must be a non-empty string of at most 128 characters");
  }
  if (!Number.isSafeInteger(h.epoch) || h.epoch < 0) throw new TypeError("epoch must be an integer >= 0");
  if (!Number.isSafeInteger(h.seq) || h.seq < 1) throw new TypeError("seq must be an integer >= 1");
}

const WAL_CHECKPOINT_INTERVAL_MS = 5 * 60_000;

export class SqliteEventLog implements EventLog {
  readonly db: Database;
  private readonly persistent: boolean;
  private checkpointTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(path: string) {
    this.persistent = path !== ":memory:";
    // An existing store is checked without changing any file first, and a store that cannot be checked that way is
    // refused. Nothing persistent happens before admission: the WAL conversion waits until migration has admitted the
    // store under the write lock.
    if (!freshStore(path)) precheckLocalState(path);
    this.db = new Database(path, { create: true, strict: true });
    try {
      this.db.run("PRAGMA synchronous = NORMAL");
      this.db.run("PRAGMA foreign_keys = ON");
      this.db.run("PRAGMA busy_timeout = 5000");
      this.db.run("PRAGMA cache_size = -8000");
      this.db.run("PRAGMA temp_store = MEMORY");
      this.migrate();
      if (this.persistent && this.journalMode() !== "wal") {
        this.db.run("PRAGMA journal_mode = WAL");
        this.db.run("PRAGMA wal_checkpoint(PASSIVE)");
      }
      if (this.persistent) {
        this.db.run("PRAGMA journal_size_limit = 33554432");
      }
      // Every registered table exists now (migration ran each fence's schema), so each is guarded before any write.
      installFenceGuards(this.db);
      if (this.persistent) {
        this.checkpointTimer = setInterval(() => {
          if (this.closed) return;
          try { this.db.run("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* busy or closing */ }
        }, WAL_CHECKPOINT_INTERVAL_MS);
        this.checkpointTimer.unref?.();
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrate(): void {
    // The owner's IMMEDIATE transaction is the writer exclusion: admission is checked again under it before any DDL,
    // and the owner reconciles the known fences before commit.
    ownedTransaction(this.db, () => {
      const refusal = checkLocalState(this.db);
      if (refusal) throw new LocalStateRefusedError(refusal);
      const current = userVersion(this.db);
      this.db.run(SCHEMA);
      // Created by a build that registers fences; until then the schema is the previous release's, and an absent
      // table holds no names.
      if (fencesActive()) {
        this.db.run(REQUIRED_FEATURE_SCHEMA);
        createFenceTables(this.db);
      }
      if (profilesEnforced()) this.db.run(NATIVE_PROFILE_FENCE_SCHEMA);
      const fence = this.db.query<{ name: string }, []>("PRAGMA table_info(thread_delete_fence)").all();
      if (!fence.some(({ name }) => name === "service_state")) {
        this.db.run("ALTER TABLE thread_delete_fence ADD COLUMN service_state INTEGER NOT NULL DEFAULT 0 CHECK (service_state BETWEEN 0 AND 2)");
        this.db.run("ALTER TABLE thread_delete_fence ADD COLUMN local_done INTEGER NOT NULL DEFAULT 0 CHECK (local_done IN (0, 1))");
      }
      if (current === 5) syncSchemaVersion(this.db, THREAD_DELETE_SCHEMA_VERSION);
      if (current < EVENT_LOG_SCHEMA_VERSION) syncSchemaVersion(this.db);
    });
  }

  journalMode(): string {
    const row = this.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
    return row?.journal_mode ?? "unknown";
  }

  private latestEpoch(thread: string): number | null {
    const row = this.db
      .query<{ epoch: number | null }, [string]>("SELECT MAX(epoch) AS epoch FROM records WHERE thread = ?")
      .get(thread);
    return row?.epoch ?? null;
  }

  head(thread: string, epoch?: number): Head | null {
    const e = epoch ?? this.latestEpoch(thread);
    if (e === null) return null;
    const row = this.db
      .query<{ seq: number | null }, [string, number]>(
        "SELECT MAX(seq) AS seq FROM records WHERE thread = ? AND epoch = ?",
      )
      .get(thread, e);
    if (row?.seq === null || row?.seq === undefined) return null;
    return { thread, epoch: e, seq: row.seq };
  }

  /**
   * Append one record. Rules (the same ones the relay applies, protocol §3.1):
   * - within an epoch, `seq` must be `head.seq + 1` (1 for an empty thread);
   * - a newer epoch starts at `seq = 1`;
   * - an epoch older than the thread's latest is rejected.
   * Runs in an IMMEDIATE transaction so concurrent writers cannot both win.
   */
  appendRecord(record: AppendInput): Head {
    checkHeadShape(record);
    if (!(record.payload instanceof Uint8Array)) throw new TypeError("payload must be a Uint8Array");
    const attempted: Head = { thread: record.thread, epoch: record.epoch, seq: record.seq };
    const now = Date.now();
    const append = this.db.transaction(() => {
      const latest = this.latestEpoch(record.thread);
      if (latest !== null && record.epoch < latest) {
        throw new AppendConflictError("stale_epoch", this.head(record.thread), attempted);
      }
      const current = latest === null || record.epoch > latest ? null : this.head(record.thread, record.epoch);
      const expected = (current?.seq ?? 0) + 1;
      if (record.seq !== expected) {
        throw new AppendConflictError("seq_mismatch", current ?? this.head(record.thread), attempted);
      }
      this.db
        .query("INSERT OR IGNORE INTO threads (thread, created_at) VALUES (?, ?)")
        .run(record.thread, now);
      this.db
        .query("INSERT INTO records (thread, epoch, seq, payload, appended_at) VALUES (?, ?, ?, ?, ?)")
        .run(record.thread, record.epoch, record.seq, record.payload, now);
      return attempted;
    });
    return append.immediate();
  }

  readRecords(thread: string, options: ReadOptions = {}): StoredRecord[] {
    const epoch = options.epoch ?? this.latestEpoch(thread);
    if (epoch === null) return [];
    const afterSeq = options.afterSeq ?? 0;
    const limit = Math.max(1, Math.min(options.limit ?? 500, 10_000));
    const rows = this.db
      .query<
        { seq: number; payload: Uint8Array; appended_at: number },
        [string, number, number, number]
      >(
        "SELECT seq, payload, appended_at FROM records WHERE thread = ? AND epoch = ? AND seq > ? ORDER BY seq LIMIT ?",
      )
      .all(thread, epoch, afterSeq, limit);
    return rows.map((r) => ({
      thread,
      epoch,
      seq: r.seq,
      payload: new Uint8Array(r.payload),
      appendedAt: r.appended_at,
    }));
  }

  listThreads(): ThreadSummary[] {
    const rows = this.db
      .query<{ thread: string; created_at: number }, []>(
        "SELECT thread, created_at FROM threads ORDER BY created_at, thread",
      )
      .all();
    return rows.map((r) => ({ thread: r.thread, createdAt: r.created_at, head: this.head(r.thread) }));
  }

  stats(): { threads: number; records: number } {
    const t = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM threads").get();
    const r = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM records").get();
    return { threads: t?.n ?? 0, records: r?.n ?? 0 };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.checkpointTimer);
    this.checkpointTimer = undefined;
    if (this.persistent) {
      try {
        this.db.run("PRAGMA busy_timeout = 0");
        this.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch { /* another connection may hold a write lock */ }
    }
    this.db.close();
  }
}

/** Convenience for callers that still carry JSON bodies. */
export function jsonPayload(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

export function parseJsonPayload(payload: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(payload));
}
