import type { Database } from "bun:sqlite";
import { isBlobId, isUserS3StorageId, s3ObjectKey } from "@bosun/crypto";
import { S3ClientError, type UserS3Client } from "@bosun/crypto/s3-client";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS s3_delete_outbox (
  storage_id TEXT NOT NULL,
  file_key TEXT NOT NULL DEFAULT '',
  blob TEXT NOT NULL DEFAULT '',
  object_key TEXT,
  thread TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  PRIMARY KEY (storage_id, file_key, blob)
) STRICT;
`;

const BACKOFF_MS = [5_000, 15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

export interface S3DeleteEntry {
  storageId: string;
  objectKey?: string;
  fileKey?: string;
  blob?: string;
  thread: string;
}

export interface S3OutboxStatus {
  pending: number;
  failed: number;
  lastError?: string;
}

export interface S3DrainResult {
  deleted: number;
  failed: number;
  remaining: number;
}

interface OutboxRow {
  rowid: number;
  storage_id: string;
  file_key: string;
  blob: string;
  object_key: string | null;
  thread: string;
  attempts: number;
  last_error: string | null;
}

export function ensureS3OutboxSchema(db: Database): void {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(s3_delete_outbox)").all();
  if (cols.length > 0 && !cols.some(c => c.name === "file_key")) {
    db.transaction(() => {
      db.run("ALTER TABLE s3_delete_outbox RENAME TO s3_delete_outbox_v0");
      db.run(SCHEMA);
      db.run(`
        INSERT OR IGNORE INTO s3_delete_outbox (storage_id, file_key, blob, object_key, thread, created_at, attempts, next_retry_at, last_error)
        SELECT storage_id, '', object_key, object_key, thread, created_at, attempts, next_retry_at, last_error
        FROM s3_delete_outbox_v0
      `);
      db.run("DROP TABLE s3_delete_outbox_v0");
    })();
    return;
  }
  db.run(SCHEMA);
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectBlobReferences(value: unknown, out: { blob: string; fileKey: string; storageId: string }[]): void {
  if (!isObj(value)) return;
  if (isBlobId(value.blob) && isBlobId(value.fileKey) && isUserS3StorageId(value.storageId)) {
    out.push({ blob: value.blob, fileKey: value.fileKey, storageId: value.storageId });
  }
  if (Array.isArray(value.attachments)) {
    for (const item of value.attachments) {
      if (!isObj(item)) continue;
      if (isBlobId(item.blob) && isBlobId(item.fileKey) && isUserS3StorageId(item.storageId)) {
        out.push({ blob: item.blob, fileKey: item.fileKey, storageId: item.storageId });
      }
    }
  }
  for (const field of ["blob", "outputBlob"] as const) {
    const candidate = value[field];
    if (isObj(candidate) && isBlobId(candidate.blob) && isBlobId(candidate.fileKey) && isUserS3StorageId(candidate.storageId)) {
      out.push({ blob: candidate.blob, fileKey: candidate.fileKey, storageId: candidate.storageId });
    }
  }
}

/**
 * Extracts all user-S3 blob references from a thread's stored items and atomically enqueues
 * them in `s3_delete_outbox` storing `(storage_id, file_key, blob)` so prefix can always be
 * resolved lazily once credentials sync (never dropping rows when credentials are not loaded yet).
 * MUST be called inside the same SQLite transaction as thread deletion BEFORE `items` rows are removed.
 */
export function enqueueThreadS3Deletes(
  db: Database,
  thread: string,
  resolvePrefix: ((storageId: string) => string | undefined) | undefined,
  now: number,
): number {
  ensureS3OutboxSchema(db);
  const hasItems = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'items'").get();
  if (!hasItems) return 0;

  const rows = db.query<{ body: string }, [string]>("SELECT body FROM items WHERE thread = ?").all(thread);
  const refs: { blob: string; fileKey: string; storageId: string }[] = [];
  for (const row of rows) {
    let parsed: unknown;
    try { parsed = JSON.parse(row.body); } catch { continue; }
    if (!isObj(parsed) || !isObj(parsed.data)) continue;
    collectBlobReferences(parsed.data, refs);
  }
  if (refs.length === 0) return 0;

  const insert = db.query(
    `INSERT OR IGNORE INTO s3_delete_outbox (storage_id, file_key, blob, object_key, thread, created_at, attempts, next_retry_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
  );
  let inserted = 0;
  for (const ref of refs) {
    const prefix = resolvePrefix?.(ref.storageId);
    const objectKey = prefix !== undefined ? s3ObjectKey(prefix, ref.fileKey, ref.blob) : null;
    const result = insert.run(ref.storageId, ref.fileKey, ref.blob, objectKey, thread, now);
    if (result.changes > 0) inserted++;
  }
  return inserted;
}

function backoffFor(attempts: number): number {
  const index = Math.min(Math.max(0, attempts - 1), BACKOFF_MS.length - 1);
  return BACKOFF_MS[index]!;
}

/** Durable transactional outbox worker that drains pending S3 object deletions with retry backoff. */
export class S3DeleteOutbox {
  private timer: ReturnType<typeof setInterval> | undefined;
  private draining: Promise<S3DrainResult> | null = null;
  private stopped = false;

  constructor(
    private readonly db: Database,
    private readonly resolveClient: (storageId: string) => UserS3Client | undefined,
    private readonly now: () => number = Date.now,
    private readonly log?: (line: string) => void,
  ) {
    ensureS3OutboxSchema(this.db);
  }

  enqueue(entries: readonly S3DeleteEntry[]): void {
    const insert = this.db.query(
      `INSERT OR IGNORE INTO s3_delete_outbox (storage_id, file_key, blob, object_key, thread, created_at, attempts, next_retry_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
    );
    const ts = this.now();
    for (const entry of entries) {
      const fileKey = entry.fileKey ?? "";
      const blob = entry.blob ?? entry.objectKey ?? "";
      const objectKey = entry.objectKey ?? null;
      if (!blob) continue;
      insert.run(entry.storageId, fileKey, blob, objectKey, entry.thread, ts);
    }
  }

  status(): S3OutboxStatus {
    const counts = this.db.query<{ pending: number; failed: number }, []>(
      `SELECT COUNT(*) AS pending, COALESCE(SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END), 0) AS failed FROM s3_delete_outbox`,
    ).get() ?? { pending: 0, failed: 0 };
    const latest = this.db.query<{ last_error: string | null }, []>(
      `SELECT last_error FROM s3_delete_outbox WHERE last_error IS NOT NULL ORDER BY next_retry_at DESC LIMIT 1`,
    ).get();
    return {
      pending: counts.pending,
      failed: counts.failed,
      ...(latest?.last_error ? { lastError: latest.last_error } : {}),
    };
  }

  drain(opts: { force?: boolean; limit?: number } = {}): Promise<S3DrainResult> {
    if (this.stopped) {
      let remaining = 0;
      try { remaining = this.status().pending; } catch { /* database may already be closed */ }
      return Promise.resolve({ deleted: 0, failed: 0, remaining });
    }
    if (this.draining) return this.draining;
    const run = this.drainInternal(opts).finally(() => {
      if (this.draining === run) this.draining = null;
    });
    this.draining = run;
    return run;
  }

  start(intervalMs = 60_000): void {
    if (this.stopped || this.timer) return;
    this.timer = setInterval(() => {
      if (this.stopped) return;
      try {
        if (this.status().pending > 0) void this.drain().catch(() => {});
      } catch {
        // Backing database may already be closed during teardown; stop polling cleanly.
        this.stop();
      }
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async drainInternal(opts: { force?: boolean; limit?: number }): Promise<S3DrainResult> {
    const limit = opts.limit ?? 50;
    const now = this.now();
    const rows = opts.force
      ? this.db.query<OutboxRow, [number]>(
        `SELECT rowid, storage_id, file_key, blob, object_key, thread, attempts, last_error FROM s3_delete_outbox ORDER BY created_at ASC LIMIT ?`,
      ).all(limit)
      : this.db.query<OutboxRow, [number, number]>(
        `SELECT rowid, storage_id, file_key, blob, object_key, thread, attempts, last_error FROM s3_delete_outbox WHERE next_retry_at <= ? ORDER BY created_at ASC LIMIT ?`,
      ).all(now, limit);

    let deleted = 0;
    let failed = 0;
    const removeStmt = this.db.query("DELETE FROM s3_delete_outbox WHERE rowid = ?");
    const failStmt = this.db.query(
      "UPDATE s3_delete_outbox SET attempts = ?, next_retry_at = ?, last_error = ? WHERE rowid = ?",
    );

    for (const row of rows) {
      if (this.stopped) break;
      const client = this.resolveClient(row.storage_id);
      if (!client) {
        const attempts = row.attempts + 1;
        failStmt.run(attempts, this.now() + backoffFor(attempts), "storage_unconfigured", row.rowid);
        failed++;
        continue;
      }
      let objectKey: string;
      try {
        objectKey = row.object_key ?? client.objectKey(row.file_key, row.blob);
      } catch {
        const attempts = row.attempts + 1;
        failStmt.run(attempts, this.now() + backoffFor(attempts), "invalid_key", row.rowid);
        failed++;
        continue;
      }
      try {
        await client.deleteObject(objectKey);
        removeStmt.run(row.rowid);
        deleted++;
      } catch (error) {
        const attempts = row.attempts + 1;
        const code = error instanceof S3ClientError ? error.code : "delete_failed";
        failStmt.run(attempts, this.now() + backoffFor(attempts), code, row.rowid);
        failed++;
        // Log only sanitized code and key length, never bucket, endpoint, or credentials.
        this.log?.(`s3 delete deferred storage=${row.storage_id} attempts=${attempts} code=${code}`);
      }
    }

    let remaining = 0;
    try { remaining = this.status().pending; } catch { /* database may have closed during teardown */ }
    return { deleted, failed, remaining };
  }
}
