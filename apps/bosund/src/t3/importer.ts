import { Database } from "bun:sqlite";
import { canonicalBytes, sha256 } from "@bosun/crypto";
import type { RecordBody } from "@bosun/protocol";
// node:fs because Bun has no native readdir.
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { isImportSuppressed, type DeletionSourceScope, type SqliteEventLog } from "../eventlog.ts";
import { readT3Attachment } from "./attachment-source.ts";
import { type AttachmentRef, type MappedProject, bodyHash, mapProject, mapThread, stableId } from "./map.ts";
import type { T3AttachmentSource, T3PublicationQueue } from "./publication.ts";
import { type T3Snapshot, checkSchema, openT3Snapshot } from "./snapshot.ts";
import type { T3Source } from "./source.ts";

/**
 * Import bookkeeping, stored next to the event log in state.db. Local only: it never syncs and holds
 * no T3 content except the project registry and the attachment source paths the uploader needs.
 *
 * - `t3_import_state`: importer schema version, last capture generation and accepted watermark.
 * - `t3_import_threads`: one row per imported T3 thread with its change signature (the cursor).
 * - `t3_import_items`: hash of the last body written for each item, so a re-import appends only
 *   items that are new or changed (records are versions; the latest per item wins, protocol §3.2).
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS t3_import_state (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  version            INTEGER NOT NULL,
  capture_generation INTEGER NOT NULL,
  applied_generation INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS t3_import_threads (
  t3_thread   TEXT PRIMARY KEY,
  thread      TEXT NOT NULL UNIQUE,
  signature   TEXT NOT NULL,
  snapshot_at INTEGER NOT NULL,
  imported_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS t3_import_items (
  thread    TEXT NOT NULL,
  item      TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  PRIMARY KEY (thread, item)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS t3_import_projects (
  t3_project TEXT PRIMARY KEY,
  project    TEXT NOT NULL UNIQUE,
  body_hash  TEXT NOT NULL,
  data       BLOB NOT NULL,
  snapshot_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS t3_import_attachments (
  attachment  TEXT PRIMARY KEY,
  t3_id       TEXT NOT NULL,
  thread      TEXT NOT NULL,
  item        TEXT NOT NULL,
  source_path TEXT,
  size        INTEGER NOT NULL,
  sha256      TEXT,
  uploaded_at INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS t3_import_runs (
  id             INTEGER PRIMARY KEY,
  started_at     INTEGER NOT NULL,
  finished_at    INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  threads        INTEGER NOT NULL,
  records        INTEGER NOT NULL
) STRICT;
`;

const TABLES = ["t3_import_threads", "t3_import_items", "t3_import_projects", "t3_import_attachments", "t3_import_runs"];

const IMPORT_SCHEMA_VERSION = 2;
const SNAPSHOT_WATERMARK = "SELECT applied_generation FROM t3_import_state WHERE id = 1";
const IMPORT_VERSION = "SELECT version FROM t3_import_state WHERE id = 1";

function snapshotWatermark(db: Database): number {
  return db.query<{ applied_generation: number }, []>(SNAPSHOT_WATERMARK).get()?.applied_generation ?? 0;
}

function migrateImportState(db: Database): void {
  db.transaction(() => {
    db.run(SCHEMA);
    const version = db.query<{ version: number }, []>(IMPORT_VERSION).get()?.version ?? 0;
    if (version > IMPORT_SCHEMA_VERSION) throw new Error(`T3 import state schema ${version} is newer than this bosun`);
    if (version === IMPORT_SCHEMA_VERSION) return;
    if (version === 1) {
      db.run(`
        ALTER TABLE t3_import_state RENAME COLUMN snapshot_at TO applied_generation;
        ALTER TABLE t3_import_state ADD COLUMN capture_generation INTEGER NOT NULL DEFAULT 0;
        UPDATE t3_import_state SET capture_generation = applied_generation, version = ${IMPORT_SCHEMA_VERSION};
      `);
      return;
    }

    // Existing databases may predate the per-row timestamps. This migration shares the event
    // log's database but uses its own version so it does not claim the event log's user_version.
    const hasSnapshotAt = db.query("SELECT 1 FROM pragma_table_info(?) WHERE name = 'snapshot_at'");
    if (!hasSnapshotAt.get("t3_import_threads")) {
      db.run("ALTER TABLE t3_import_threads ADD COLUMN snapshot_at INTEGER NOT NULL DEFAULT 0");
      db.run("UPDATE t3_import_threads SET snapshot_at = imported_at");
    }
    if (!hasSnapshotAt.get("t3_import_projects")) {
      db.run("ALTER TABLE t3_import_projects ADD COLUMN snapshot_at INTEGER NOT NULL DEFAULT 0");
    }

    // Earlier binaries have no capture generations. The first ordered capture starts a new
    // sequence after migration, leaving existing hashes and records available for deduplication.
    db.query(
      "INSERT INTO t3_import_state (id, version, capture_generation, applied_generation) VALUES (1, ?, 0, 0)",
    ).run(IMPORT_SCHEMA_VERSION);
  }).immediate();
}

export type T3ImportSnapshot = T3Snapshot & { generation: number };

/** Capture ordering and bookkeeping. Read methods also support read-only or missing state.db. */
export class ImportState {
  private readonly ready: boolean;
  private readonly versioned: boolean;

  constructor(
    readonly db: Database | null,
    writable: boolean,
  ) {
    if (db && writable) migrateImportState(db);
    const hasTable = (name: string) =>
      !!db?.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    this.ready = TABLES.every(hasTable);
    this.versioned = hasTable("t3_import_state") &&
      (db?.query<{ version: number }, []>(IMPORT_VERSION).get()?.version ?? 0) === IMPORT_SCHEMA_VERSION;
  }

  captureSnapshot(source: string, options: { tmpRoot?: string; unverified?: boolean } = {}): T3ImportSnapshot {
    const db = this.db;
    if (!db) throw new Error("T3 import capture requires a destination database");
    let snapshot: T3Snapshot | undefined;
    try {
      // Hold the destination write lock across the actual source read. Independent CLI processes
      // using this destination cannot allocate generations in a different order from their copies.
      return db.transaction(() => {
        snapshot = openT3Snapshot(source, options);
        checkSchema(snapshot.schema, options.unverified ?? false);
        const row = db.query<{ capture_generation: number }, []>(
          "UPDATE t3_import_state SET capture_generation = capture_generation + 1 WHERE id = 1 RETURNING capture_generation",
        ).get();
        if (!row) throw new Error("T3 import capture state is missing");
        return { ...snapshot, generation: row.capture_generation };
      }).immediate();
    } catch (error) {
      snapshot?.close();
      throw error;
    }
  }

  snapshotWatermark(): number {
    return this.db && this.versioned ? snapshotWatermark(this.db) : 0;
  }

  signature(t3Thread: string): string | null {
    if (!this.ready || !this.db) return null;
    return (
      this.db
        .query<{ signature: string }, [string]>("SELECT signature FROM t3_import_threads WHERE t3_thread = ?")
        .get(t3Thread)?.signature ?? null
    );
  }

  itemHashes(thread: string): Map<string, string> {
    if (!this.ready || !this.db) return new Map();
    const rows = this.db
      .query<{ item: string; body_hash: string }, [string]>("SELECT item, body_hash FROM t3_import_items WHERE thread = ?")
      .all(thread);
    return new Map(rows.map((r) => [r.item, r.body_hash]));
  }

  projectHash(t3Project: string): string | null {
    if (!this.ready || !this.db) return null;
    return (
      this.db
        .query<{ body_hash: string }, [string]>("SELECT body_hash FROM t3_import_projects WHERE t3_project = ?")
        .get(t3Project)?.body_hash ?? null
    );
  }

  /** Attachment rows whose bytes were not found (or not hashed) on an earlier run. */
  unresolvedAttachments(): { attachment: string; t3Id: string }[] {
    if (!this.ready || !this.db) return [];
    return this.db
      .query<{ attachment: string; t3_id: string }, []>(
        "SELECT attachment, t3_id FROM t3_import_attachments WHERE source_path IS NULL OR sha256 IS NULL ORDER BY attachment",
      )
      .all()
      .map((r) => ({ attachment: r.attachment, t3Id: r.t3_id }));
  }

  hasAttachment(id: string): boolean {
    if (!this.ready || !this.db) return false;
    return this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM t3_import_attachments WHERE attachment = ?").get(id)?.n === 1;
  }
}

export interface ImportOptions {
  source: T3Source;
  schemaVersion: number;
  /** Device id of this machine; written into thread headers. */
  machine: string;
  /** Directory holding T3 attachment bytes (`<attachment id>.<ext>`); null to skip the lookup. */
  attachmentsDir: string | null;
  dryRun: boolean;
  /** Required unless dryRun. */
  log?: SqliteEventLog;
  /** Explicit approval to publish records from this snapshot through the daemon. */
  publication?: T3PublicationQueue;
  deletionScope?: DeletionSourceScope;
  /** State for diffing. For a dry run this may be read-only or empty. */
  state: ImportState;
  /** Capture generation allocated by the destination. Required for writes. */
  snapshotGeneration?: number;
  /** Capture time for local bookkeeping only. Defaults to now. */
  snapshotAt?: number;
  now?: () => number;
}

/** Counts only: safe to print and log (AGENTS.md: ids and counts, no content or paths). */
export interface ImportReport {
  dryRun: boolean;
  schemaVersion: number;
  projects: { total: number; new: number; changed: number };
  threads: { total: number; new: number; changed: number; unchanged: number; deletedSkipped: number };
  records: { appended: number; byKind: Record<string, number> };
  items: { total: number; mapped: number; skipped: Record<string, number>; unknown: Record<string, number>; truncated: number; coverage: number };
  /**
   * `referenced`/`found`/`missing` cover the threads examined this run. `resolved` counts earlier rows
   * whose bytes have appeared since; `unresolved` is what is still missing afterwards (all threads).
   */
  attachments: { referenced: number; new: number; found: number; missing: number; resolved: number; unresolved: number };
  nativeSessions: { total: number; withNativeId: number };
}

function bump(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

function indexAttachmentFiles(dir: string | null): Map<string, string> {
  const files = new Map<string, string>();
  if (!dir) return files;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return files;
  }
  for (const name of names) {
    const dot = name.lastIndexOf(".");
    files.set(dot > 0 ? name.slice(0, dot) : name, resolve(dir, name));
  }
  return files;
}

async function hashFile(path: string): Promise<{ sha256: string; size: number } | null> {
  const bytes = await readT3Attachment(path);
  if (!bytes) return null;
  try {
    return { sha256: Buffer.from(sha256(bytes)).toString("base64url"), size: bytes.length };
  } finally {
    bytes.fill(0);
  }
}

async function selectedAttachmentSources(refs: readonly AttachmentRef[], files: Map<string, string>): Promise<Map<string, T3AttachmentSource>> {
  const selected = new Map<string, T3AttachmentSource>();
  for (const { id, t3Id } of refs) {
    const path = files.get(t3Id);
    if (!path || selected.has(id)) continue;
    const hash = await hashFile(path);
    if (hash) selected.set(id, { id, source_path: path, ...hash });
  }
  return selected;
}

/**
 * Import (or, with dryRun, plan) every live T3 thread. Idempotent: thread and item ids are derived
 * from T3 ids, unchanged threads are skipped by signature, and within a changed thread only items
 * whose body changed are appended as new versions. Each thread is written in one transaction.
 */
export async function importT3(opts: ImportOptions): Promise<ImportReport> {
  const { source, state, dryRun, publication } = opts;
  if (!dryRun && !opts.log) throw new Error("importT3: an event log is required unless dryRun");
  const generation = opts.snapshotGeneration ?? 0;
  if (!dryRun && (!Number.isSafeInteger(generation) || generation < 1)) {
    throw new Error("importT3: a capture generation is required unless dryRun");
  }
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const snapshotAt = opts.snapshotAt ?? startedAt;
  const report: ImportReport = {
    dryRun,
    schemaVersion: opts.schemaVersion,
    projects: { total: 0, new: 0, changed: 0 },
    threads: { total: 0, new: 0, changed: 0, unchanged: 0, deletedSkipped: source.deletedThreadCount() },
    records: { appended: 0, byKind: {} },
    items: { total: 0, mapped: 0, skipped: Object.create(null), unknown: Object.create(null), truncated: 0, coverage: 100 },
    attachments: { referenced: 0, new: 0, found: 0, missing: 0, resolved: 0, unresolved: 0 },
    nativeSessions: { total: 0, withNativeId: 0 },
  };
  const log = dryRun ? undefined : opts.log;
  const db = log?.db;
  const threadIds = source.threadIds();
  const sourceProjects = source.projects();
  const projects = new Map<string, MappedProject>();
  report.projects.total = sourceProjects.length;
  report.threads.total = threadIds.length;

  // Claim the watermark and write projects in one transaction. A newer no-op still fences out
  // older snapshots, including ones containing a project or thread absent from the new snapshot.
  const importProjects = () => {
    const watermark = db ? snapshotWatermark(db) : state.snapshotWatermark();
    // Equal generations refer to the same captured copy and can be retried after a partial write.
    if (generation > 0 && generation < watermark) return false;
    if (db && generation > watermark) {
      db.query("UPDATE t3_import_state SET applied_generation = ? WHERE id = 1").run(generation);
    }
    for (const p of sourceProjects) {
      const mapped = mapProject(p);
      projects.set(p.id, mapped);
      const data = canonicalBytes(mapped);
      const hash = Buffer.from(sha256(data)).toString("base64url");
      const prev = state.projectHash(p.id);
      if (prev === hash) continue;
      if (prev === null) report.projects.new++;
      else report.projects.changed++;
      db?.query(
        `INSERT INTO t3_import_projects (t3_project, project, body_hash, data, snapshot_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(t3_project) DO UPDATE SET project = excluded.project, body_hash = excluded.body_hash, data = excluded.data, snapshot_at = excluded.snapshot_at`,
      ).run(p.id, mapped.id, hash, data, snapshotAt);
    }
    return true;
  };
  if (!(db ? db.transaction(importProjects).immediate() : importProjects())) {
    report.threads.unchanged = threadIds.length;
    report.attachments.unresolved = state.unresolvedAttachments().length;
    return report;
  }

  const files = indexAttachmentFiles(opts.attachmentsDir);
  /** A dry run's planned attachment rows without bytes, absent from the stored rows. */
  const plannedUnresolved = new Set<string>();
  const suppressed = (thread: string) => !!db && !!opts.deletionScope && isImportSuppressed(db, opts.deletionScope, thread);

  for (const t3Thread of threadIds) {
    const stagedThread = stableId("thread", t3Thread);
    if (suppressed(stagedThread)) {
      report.threads.deletedSkipped++;
      continue;
    }
    if (db && generation < snapshotWatermark(db)) {
      report.threads.unchanged++;
      continue;
    }
    const signature = source.signature(t3Thread);
    const prevSignature = state.signature(t3Thread);
    const unchanged = prevSignature === signature;
    const bundle = unchanged && !publication ? null : source.bundle(t3Thread);
    const mapped = bundle ? mapThread(bundle, { machine: opts.machine, projects }) : null;
    const selectedFiles = publication && mapped ? await selectedAttachmentSources(mapped.attachments, files) : undefined;
    if (unchanged) {
      if (db && publication && mapped) db.transaction(() => {
        if (generation < snapshotWatermark(db) || state.signature(t3Thread) !== signature || suppressed(stagedThread)) return;
        publication.request(mapped.thread, mapped.bodies, selectedFiles?.values());
      }).immediate();
      report.threads.unchanged++;
      continue;
    }
    if (!mapped) continue;
    const s = mapped.stats;
    report.items.total += s.items;
    report.items.mapped += s.mapped;
    report.items.truncated += s.truncated;
    for (const [k, n] of Object.entries(s.skipped)) bump(report.items.skipped, k, n);
    for (const [k, n] of Object.entries(s.unknown)) bump(report.items.unknown, k, n);
    report.nativeSessions.total += s.nativeSessions;
    report.nativeSessions.withNativeId += s.nativeSessionsWithId;

    const plan = (hashes: Map<string, string>) => {
      const pending: { body: RecordBody; hash: string }[] = [];
      for (const body of mapped.bodies) {
        const hash = bodyHash(body);
        if (hashes.get(body.item) === hash) continue;
        hashes.set(body.item, hash); // the same item twice in one run is written once
        pending.push({ body, hash });
      }
      return pending;
    };

    const newAttachments: (AttachmentRef & { path: string | null; file: { sha256: string; size: number } | null })[] = [];
    for (const a of mapped.attachments) {
      report.attachments.referenced++;
      const path = files.get(a.t3Id) ?? null;
      if (path) report.attachments.found++;
      else report.attachments.missing++;
      if (state.hasAttachment(a.id) || newAttachments.some((x) => x.id === a.id)) continue;
      const file = dryRun || !path ? null : selectedFiles ? selectedFiles.get(a.id) ?? null : await hashFile(path);
      newAttachments.push({ ...a, path: file || dryRun ? path : null, file });
    }

    const countThread = (isNew: boolean, pending: { body: RecordBody }[]) => {
      if (isNew) report.threads.new++;
      else if (pending.length > 0) report.threads.changed++;
      else report.threads.unchanged++;
      for (const p of pending) {
        report.records.appended++;
        bump(report.records.byKind, p.body.kind);
      }
    };

    if (!db || !log) {
      countThread(prevSignature === null, plan(state.itemHashes(mapped.thread)));
      for (const a of newAttachments) {
        report.attachments.new++;
        if (!a.path) plannedUnresolved.add(a.id);
      }
      continue;
    }

    // Recheck freshness and the signature under the write lock. Mapping and attachment hashing
    // can overlap another writer claiming a newer snapshot or committing this same snapshot.
    const committed = db.transaction(() => {
      if (generation < snapshotWatermark(db) || suppressed(stagedThread)) return null;
      const current = db
        .query<{ signature: string }, [string]>("SELECT signature FROM t3_import_threads WHERE t3_thread = ?")
        .get(t3Thread);
      if (current?.signature === signature) {
        publication?.request(mapped.thread, mapped.bodies, selectedFiles?.values());
        return null;
      }
      const hashes = new Map(
        db
          .query<{ item: string; body_hash: string }, [string]>("SELECT item, body_hash FROM t3_import_items WHERE thread = ?")
          .all(mapped.thread)
          .map((r) => [r.item, r.body_hash] as const),
      );
      const pending = plan(hashes);
      let seq = log.head(mapped.thread, 0)?.seq ?? 0;
      const upsertItem = db.query(
        "INSERT INTO t3_import_items (thread, item, body_hash) VALUES (?, ?, ?) ON CONFLICT(thread, item) DO UPDATE SET body_hash = excluded.body_hash",
      );
      for (const p of pending) {
        // Local staging only. The daemon seals an authorized prefix into an independent writer log.
        log.appendRecord({ thread: mapped.thread, epoch: 0, seq: ++seq, payload: canonicalBytes(p.body) });
        upsertItem.run(mapped.thread, p.body.item, p.hash);
      }
      const insertAttachment = db.query(
        "INSERT OR IGNORE INTO t3_import_attachments (attachment, t3_id, thread, item, source_path, size, sha256, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
      );
      let inserted = 0;
      for (const a of newAttachments) {
        inserted += insertAttachment.run(a.id, a.t3Id, a.thread, a.item, a.path, a.file?.size ?? a.size, a.file?.sha256 ?? null).changes;
      }
      db.query(
        `INSERT INTO t3_import_threads (t3_thread, thread, signature, snapshot_at, imported_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(t3_thread) DO UPDATE SET signature = excluded.signature, snapshot_at = excluded.snapshot_at, imported_at = excluded.imported_at`,
      ).run(t3Thread, mapped.thread, signature, snapshotAt, now());
      publication?.request(mapped.thread, mapped.bodies, selectedFiles?.values());
      return { isNew: !current, pending, inserted };
    }).immediate();

    if (!committed) {
      report.threads.unchanged++;
      continue;
    }
    countThread(committed.isNew, committed.pending);
    report.attachments.new += committed.inserted;
  }

  // Attachments recorded without bytes on an earlier run: reconcile them on every run, whether or
  // not their thread changed, so copying the files in later and re-running is enough.
  const pendingRows = state.unresolvedAttachments();
  const updateAttachment = db?.query(
    `UPDATE t3_import_attachments SET source_path = ?, size = ?, sha256 = ?
     WHERE attachment = ? AND (source_path IS NULL OR sha256 IS NULL) AND ? >= (${SNAPSHOT_WATERMARK})`,
  );
  for (const row of pendingRows) {
    const path = files.get(row.t3Id) ?? null;
    const file = path ? (dryRun ? { sha256: "", size: 0 } : await hashFile(path)) : null;
    if (!path || !file) {
      report.attachments.unresolved++;
      continue;
    }
    if (!updateAttachment || updateAttachment.run(path, file.size, file.sha256, row.attachment, generation).changes > 0) {
      report.attachments.resolved++;
    }
  }
  if (db) {
    report.attachments.unresolved = state.unresolvedAttachments().length;
  } else {
    for (const a of plannedUnresolved) if (!pendingRows.some((r) => r.attachment === a)) report.attachments.unresolved++;
  }

  const considered = report.items.total;
  report.items.coverage = considered ? Number(((report.items.mapped / considered) * 100).toFixed(2)) : 100;
  db?.query(
    `INSERT INTO t3_import_runs (started_at, finished_at, schema_version, threads, records)
     SELECT ?, ?, ?, ?, ? WHERE ? >= (${SNAPSHOT_WATERMARK})`,
  ).run(startedAt, now(), opts.schemaVersion, report.threads.total, report.records.appended, generation);
  return report;
}

/** Open state.db for a dry run without creating or migrating anything. */
export function openStateReadOnly(path: string): Database | null {
  try {
    return new Database(path, { readonly: true });
  } catch {
    return null;
  }
}
