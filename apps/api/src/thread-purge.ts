import { parseMetaCheckpoint } from "@bosun/protocol";
import { Database } from "bun:sqlite";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import {
  clearReservation, lockAccountStorage, pgOperation, pinnedBlob, sqliteOperation, type Operation,
} from "./meta-retention.ts";

export const THREAD_PURGE_OBJECTS_SQL = `CREATE TABLE IF NOT EXISTS thread_purge_objects (
  account TEXT NOT NULL, thread TEXT NOT NULL, blob TEXT NOT NULL, object_key TEXT NOT NULL,
  retry_at BIGINT NOT NULL, PRIMARY KEY (account, thread, object_key))`;

export const THREAD_PURGE_CHARGES_SQL = `CREATE TABLE IF NOT EXISTS thread_purge_charges (
  account TEXT NOT NULL, thread TEXT NOT NULL, reservation TEXT NOT NULL, checkpoint_frame TEXT,
  bytes BIGINT NOT NULL CHECK (bytes >= 0), PRIMARY KEY (account, thread, reservation))`;

/** Run in the marker transaction, and again on restore to reconcile older blob rows. */
export function* fenceThreadObjects(account: string, thread: string): Operation<void> {
  const [reservation] = yield ["SELECT frame FROM meta_blob_reservations WHERE account = ?", account];
  if (reservation) {
    const checkpoint = parseMetaCheckpoint(JSON.parse(String(reservation.frame)));
    if (checkpoint.thread === thread) {
      yield ["UPDATE relay_blobs SET purge_thread = ?, ticket = NULL WHERE account = ? AND checkpoint_stage = ?",
        thread, account, checkpoint.sig];
      // Keep the charge while its staged objects can still exist. Expiry no longer
      // owns this reservation, and the worker clears it when absence is confirmed.
      yield ["UPDATE meta_blob_reservations SET expires = 0 WHERE account = ?", account];
      yield ["DELETE FROM meta_blob_holds WHERE account = ?", account];
      yield ["DELETE FROM meta_blob_credits WHERE account = ?", account];
    }
  }
  yield [`UPDATE relay_blobs SET purge_thread = ?, ticket = NULL
    WHERE account = ? AND purge_thread IS NULL AND (thread = ? OR (
      thread IS NULL AND checkpoint_only = 1 AND checkpoint_stage IS NULL
      AND checkpoint_owner = ?
      AND NOT EXISTS (SELECT 1 FROM meta_checkpoint_pins p
        WHERE p.account = relay_blobs.account AND p.blob = relay_blobs.blob AND p.thread <> ?)
      AND NOT EXISTS (SELECT 1 FROM meta_blob_holds h WHERE h.account = relay_blobs.account AND h.blob = relay_blobs.blob)
    ))`, thread, account, thread, thread, thread];

  for (const key of ["object_key", "published_key"]) {
    yield [`INSERT INTO thread_purge_objects (account, thread, blob, object_key, retry_at)
      SELECT account, purge_thread, blob, ${key}, cleanup_after FROM relay_blobs
      WHERE account = ? AND purge_thread = ? AND ${key} <> ''
      ON CONFLICT (account, thread, object_key) DO UPDATE SET retry_at =
        CASE WHEN excluded.retry_at > thread_purge_objects.retry_at
          THEN excluded.retry_at ELSE thread_purge_objects.retry_at END`, account, thread];
  }
  yield ["UPDATE thread_deletion_journal SET purge_phase = 1 WHERE account = ? AND thread = ?", account, thread];
}

/** Replaying this transaction is safe even after a crash or import from an older snapshot. */
export function* purgeThreadCiphertext(account: string, thread: string): Operation<void> {
  const [job] = yield ["SELECT purge_phase FROM thread_deletion_journal WHERE account = ? AND thread = ? AND state = 'pending'",
    account, thread];
  if (!job || Number(job.purge_phase) === 2) return;
  if (Number(job.purge_phase) === 0) yield* fenceThreadObjects(account, thread);
  const scope = "account = ? AND thread = ?";
  const [usage] = yield [`SELECT rows, bytes FROM meta_usage WHERE ${scope}`, account, thread];
  if (usage) {
    yield ["UPDATE meta_usage SET rows = rows - ?, bytes = bytes - ? WHERE account = ? AND thread = ''",
      Number(usage.rows), Number(usage.bytes), account];
  }
  for (const table of ["records", "meta_stream", "meta", "meta_checkpoints", "meta_checkpoint_pins", "meta_usage"]) {
    yield [`DELETE FROM ${table} WHERE ${scope}`, account, thread];
  }
  // The signed marker retains the terminal pin and final head without a sealed key grant.
  yield ["DELETE FROM grants WHERE account = ? AND scope = ?", account, thread];
  yield [`DELETE FROM key_commits WHERE scope = ?
    AND NOT EXISTS (SELECT 1 FROM grants WHERE scope = ? AND account <> ?)`, thread, thread, account];
  yield ["UPDATE thread_deletion_journal SET purge_phase = 2 WHERE account = ? AND thread = ?", account, thread];
}

function* finishThreadPurge(account: string, thread: string, objects?: PurgeStorage): Operation<void> {
  if ((yield ["SELECT 1 FROM thread_purge_objects WHERE account = ? AND thread = ? LIMIT 1", account, thread]).length) return;
  const blobs = yield ["SELECT blob FROM relay_blobs WHERE account = ? AND purge_thread = ?", account, thread];
  if (blobs.some(({ blob }) => objects?.hasLease(account, String(blob)))) return;
  const [reservation] = yield ["SELECT frame FROM meta_blob_reservations WHERE account = ?", account];
  if (reservation && parseMetaCheckpoint(JSON.parse(String(reservation.frame))).thread === thread) {
    yield* clearReservation(account);
  }
  yield ["DELETE FROM relay_blobs WHERE account = ? AND purge_thread = ?", account, thread];
  yield ["DELETE FROM thread_purge_charges WHERE account = ? AND thread = ?", account, thread];
  yield ["UPDATE thread_deletion_journal SET state = 'purged' WHERE account = ? AND thread = ? AND state = 'pending'", account, thread];
}

/** Reconcile indexed data and finish jobs that have no remaining object work. */
export function* reconcileThreadPurge(account: string, thread: string, objects?: PurgeStorage): Operation<void> {
  yield* purgeThreadCiphertext(account, thread);
  yield* finishThreadPurge(account, thread, objects);
}

/** A restored legacy object key can still have a live claim in the older snapshot. */
export const liveObjectClaim = `SELECT 1 FROM relay_blobs WHERE account = ? AND purge_thread IS NULL
  AND (object_key = ? OR published_key = ?) AND (state <> 'deleting' OR ${pinnedBlob}) LIMIT 1`;

type Scope = { account: string; thread: string };
export type PurgeObject = Scope & { blob: string; object_key: string; retry_at: number };

interface PurgeStorage {
  /** Work of this process only. `retry_at` covers objects that another replica may still write. */
  hasLease(account: string, blob: string): boolean;
  delete(key: string, signal: AbortSignal): Promise<void>;
}

const DELETE_RETRY_MS = 120_000;

/**
 * Several replicas can run this at once. Each step runs under the account's advisory locks and checks the state again,
 * and `retry_at` gives one replica a DELETE until the store must have settled it.
 */
export class ThreadPurge {
  private readonly stopping = new AbortController();
  private sweep: Promise<void> | undefined;

  constructor(
    private readonly db: Database | BunSQLDatabase,
    private readonly now: () => number,
    private readonly objects?: PurgeStorage,
  ) {}

  private read<T>(operation: Operation<T>) {
    return this.db instanceof Database ? sqliteOperation(this.db, operation) : pgOperation(this.db, operation);
  }

  private write<T>(account: string, operation: Operation<T>) {
    const db = this.db;
    if (db instanceof Database) return db.transaction(() => sqliteOperation(db, operation)).immediate();
    return db.transaction(async tx => {
      await lockAccountStorage(tx, account);
      return pgOperation(tx, operation);
    });
  }

  private async pending() {
    return this.read(function* (): Operation<Scope[]> {
      const rows = yield ["SELECT account, thread FROM thread_deletion_journal WHERE state = 'pending' ORDER BY account, position"];
      return rows as Scope[];
    }());
  }

  /** Startup reconciles all restored metadata before sockets are admitted. */
  async reconcile() {
    for (const { account, thread } of await this.pending()) {
      await this.write(account, reconcileThreadPurge(account, thread, this.objects));
    }
  }

  collect(): Promise<void> {
    return this.sweep ??= this.collectObjects().finally(() => { this.sweep = undefined; });
  }

  stop() {
    this.stopping.abort();
  }

  private async collectObjects() {
    await this.reconcile();
    const objects = this.objects;
    if (!objects) return;
    const at = this.now();
    const jobs = await this.read(function* (): Operation<PurgeObject[]> {
      const rows = yield ["SELECT account, thread, blob, object_key, retry_at FROM thread_purge_objects WHERE retry_at <= ?", at];
      return rows as PurgeObject[];
    }());
    const signal = this.stopping.signal;
    for (const { account, thread, blob, object_key: key } of jobs) {
      if (signal.aborted) break;
      if (objects.hasLease(account, blob)) continue;
      const retry = this.now() + DELETE_RETRY_MS;
      const job = "account = ? AND thread = ? AND object_key = ?";
      const claim = await this.write(account, function* (): Operation<"keep" | "delete" | undefined> {
        // Persist the next safe attempt before DELETE. A crash can lose the reply
        // while the object store is still processing the signed request.
        const claimed = yield [`UPDATE thread_purge_objects SET retry_at = ? WHERE ${job} AND retry_at <= ? RETURNING object_key`,
          retry, account, thread, key, at];
        if (!claimed.length) return;
        return (yield [liveObjectClaim, account, key, key]).length ? "keep" : "delete";
      }());
      if (!claim) continue;
      if (claim === "delete") {
        try {
          await objects.delete(key, signal);
        } catch {
          continue;
        }
      }
      await this.write(account, function* (): Operation<void> {
        // Another replica can have taken the job over after a long pause.
        if (!(yield [`SELECT 1 FROM thread_purge_objects WHERE ${job} AND retry_at = ?`, account, thread, key, retry]).length) return;
        yield [`UPDATE relay_blobs SET
          object_key = CASE WHEN object_key = ? THEN '' ELSE object_key END,
          published_key = CASE WHEN published_key = ? THEN NULL ELSE published_key END
          WHERE account = ? AND purge_thread = ? AND blob = ?`, key, key, account, thread, blob];
        yield [`DELETE FROM thread_purge_objects WHERE ${job}`, account, thread, key];
        yield* finishThreadPurge(account, thread, objects);
      }());
    }
  }
}
