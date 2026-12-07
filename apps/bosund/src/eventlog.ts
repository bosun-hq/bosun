import { Database } from "bun:sqlite";
import { NATIVE_PROFILE_ENFORCEMENT, profilesEnforced } from "./profile-enforcement.ts";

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

export const EVENT_LOG_SCHEMA_VERSION = 1;
export const PREPARED_THREAD_SCHEMA_VERSION = 2;
export const SCRATCH_THREAD_SCHEMA_VERSION = 3;
export const SCRATCH_REMOVAL_SCHEMA_VERSION = 4;
export const THREAD_DELETE_SCHEMA_VERSION = 6;
/** A user retry is waiting in a parent queue; an older writer would dispatch it without its stored approval. */
export const USER_RETRY_SCHEMA_VERSION = 7;
/**
 * A native execution profile is disabled by the operator, or a profile subtask attempt is unsent or unlaunched; an
 * older writer would run it without the profile checks.
 */
export const NATIVE_PROFILE_SCHEMA_VERSION = 8;
export const MAX_SCHEMA_VERSION = NATIVE_PROFILE_ENFORCEMENT ? NATIVE_PROFILE_SCHEMA_VERSION : USER_RETRY_SCHEMA_VERSION;

/** The newest state this process opens. A writer that does not enforce profiles refuses profile state. */
export function maxSchemaVersion(): number {
  return profilesEnforced() ? NATIVE_PROFILE_SCHEMA_VERSION : USER_RETRY_SCHEMA_VERSION;
}

/** Rows that hold the writer at `NATIVE_PROFILE_SCHEMA_VERSION`, one per operator-disabled profile or profile attempt. */
export const NATIVE_PROFILE_FENCE_SCHEMA = `
CREATE TABLE IF NOT EXISTS native_profile_fence (
  kind TEXT NOT NULL CHECK (kind IN ('operator', 'parent', 'target')),
  key TEXT NOT NULL,
  PRIMARY KEY (kind, key)
) STRICT, WITHOUT ROWID;
`;

/**
 * The lowest `user_version` that the state now on disk requires, so an older binary refuses it. Every writer of
 * `user_version` uses this one calculation, and it is safe before any of the tables it reads exist.
 */
export function requiredSchemaVersion(db: Database): number {
  const table = db.query<{ found: number }, [string]>("SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = ?");
  const any = (name: string, sql = `SELECT 1 FROM ${name} LIMIT 1`) => !!table.get(name) && !!db.query(sql).get();
  if (any("native_profile_fence")) return NATIVE_PROFILE_SCHEMA_VERSION;
  if (any("subtask_user_retry_fence")) return USER_RETRY_SCHEMA_VERSION;
  if (any("thread_delete_journal")) return THREAD_DELETE_SCHEMA_VERSION;
  if (any("scratch_removal")) return SCRATCH_REMOVAL_SCHEMA_VERSION;
  const scratch = !!table.get("thread_state") && !!table.get("scratch_removal") && !!db.query(`SELECT 1 FROM thread_state t WHERE scratch IS NOT NULL AND NOT EXISTS
    (SELECT 1 FROM scratch_removal s WHERE s.thread = t.thread AND json_extract(s.intent, '$.phase') = 'removed') LIMIT 1`).get();
  if (scratch || any("thread_prepare", "SELECT 1 FROM thread_prepare WHERE json_type(intent, '$.scratch') = 'object' LIMIT 1")) {
    return SCRATCH_THREAD_SCHEMA_VERSION;
  }
  if (any("thread_prepare")) return PREPARED_THREAD_SCHEMA_VERSION;
  return EVENT_LOG_SCHEMA_VERSION;
}

/** Raise or lower `user_version` to at least `floor` and whatever present state requires. */
export function syncSchemaVersion(db: Database, floor = EVENT_LOG_SCHEMA_VERSION): number {
  const version = Math.max(floor, requiredSchemaVersion(db));
  const current = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  if (current !== version) db.run(`PRAGMA user_version = ${version}`);
  return version;
}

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

export class SqliteEventLog implements EventLog {
  readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA synchronous = NORMAL");
    this.db.run("PRAGMA foreign_keys = ON");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    const row = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get();
    const current = row?.user_version ?? 0;
    const max = maxSchemaVersion();
    if (current > max) {
      this.db.close();
      throw new Error(`state.db schema ${current} is newer than this bosun (${max})`);
    }
    this.db.transaction(() => {
      this.db.run(SCHEMA);
      if (profilesEnforced()) this.db.run(NATIVE_PROFILE_FENCE_SCHEMA);
      const fence = this.db.query<{ name: string }, []>("PRAGMA table_info(thread_delete_fence)").all();
      if (!fence.some(({ name }) => name === "service_state")) {
        this.db.run("ALTER TABLE thread_delete_fence ADD COLUMN service_state INTEGER NOT NULL DEFAULT 0 CHECK (service_state BETWEEN 0 AND 2)");
        this.db.run("ALTER TABLE thread_delete_fence ADD COLUMN local_done INTEGER NOT NULL DEFAULT 0 CHECK (local_done IN (0, 1))");
      }
      if (current === 5) syncSchemaVersion(this.db, THREAD_DELETE_SCHEMA_VERSION);
      if (current < EVENT_LOG_SCHEMA_VERSION) syncSchemaVersion(this.db);
    })();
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
