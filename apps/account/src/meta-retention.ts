import { Database } from "bun:sqlite";
import { EMPTY_META_CURSOR, equalMetaCursor, parseMetaCheckpoint, type MetaCheckpoint } from "@bosun/protocol";
import { sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";

const MIB = 1024 ** 2;
export const META_LIMITS = {
  threadRows: 16_384, threadBytes: 128 * MIB,
  accountRows: 262_144, accountBytes: 2048 * MIB,
  checkpointAccountBytes: 4096 * MIB,
};
export type MetaLimits = typeof META_LIMITS;
export type MetaTailLimits = Pick<MetaLimits, "threadRows" | "threadBytes" | "accountRows" | "accountBytes">;

export const META_RETENTION_SCHEMA = [
  `CREATE TABLE meta_checkpoints (
    account TEXT NOT NULL, thread TEXT NOT NULL, seq BIGINT NOT NULL, hash TEXT NOT NULL,
    bytes BIGINT NOT NULL, frame TEXT NOT NULL, PRIMARY KEY (account, thread))`,
  `CREATE TABLE meta_checkpoint_pins (
    account TEXT NOT NULL, thread TEXT NOT NULL, blob TEXT NOT NULL,
    PRIMARY KEY (account, blob, thread))`,
  `CREATE TABLE meta_blob_reservations (
    account TEXT PRIMARY KEY NOT NULL, frame TEXT NOT NULL, expires BIGINT NOT NULL, charge BIGINT NOT NULL)`,
  `CREATE TABLE meta_blob_credits (
    account TEXT NOT NULL, blob TEXT NOT NULL, PRIMARY KEY (account, blob))`,
  `CREATE TABLE meta_blob_holds (
    account TEXT NOT NULL, blob TEXT NOT NULL, PRIMARY KEY (account, blob))`,
  `CREATE TABLE meta_usage (
    account TEXT NOT NULL, thread TEXT NOT NULL, rows BIGINT NOT NULL, bytes BIGINT NOT NULL,
    PRIMARY KEY (account, thread))`,
];

type Bind = string | number | null;
type Row = Record<string, unknown>;
type Query = [statement: string, ...params: Bind[]];
export type Operation<T> = Generator<Query, T, Row[]>;
export type PgExecutor = Pick<BunSQLDatabase, "execute">;

export async function lockAccountStorage(db: PgExecutor, account: string) {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bosun:account:' || ${account}::text, 0))`);
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"bosun:blob:" + account}, 0))`);
}

export async function pgQuery<T>(db: PgExecutor, statement: string, ...args: Bind[]): Promise<T[]> {
  const query = sql.empty();
  for (const [index, part] of statement.split("?").entries()) {
    if (index) query.append(sql`${args[index - 1]}`);
    query.append(sql.raw(part));
  }
  return await db.execute(query) as T[];
}

/** Checkpoint transitions use the same SQL in both stores. SQLite runs every
 * statement synchronously inside its transaction, without yielding to uploads. */
export function sqliteOperation<T>(db: Database, operation: Operation<T>): T {
  let step = operation.next();
  while (!step.done) {
    const [statement, ...params] = step.value;
    step = operation.next(db.query<Row, Bind[]>(statement).all(...params));
  }
  return step.value;
}

export async function pgOperation<T>(db: PgExecutor, operation: Operation<T>): Promise<T> {
  let step = operation.next();
  while (!step.done) step = operation.next(await pgQuery(db, ...step.value));
  return step.value;
}

export const updateMetaUsage = `INSERT INTO meta_usage (account, thread, rows, bytes) VALUES (?, ?, ?, ?)
  ON CONFLICT (account, thread) DO UPDATE SET rows = meta_usage.rows + excluded.rows, bytes = meta_usage.bytes + excluded.bytes`;

export function* chargeMetaTail(account: string, thread: string, bytes: number, limits: MetaTailLimits): Operation<boolean> {
  const rows = yield ["SELECT thread, rows, bytes FROM meta_usage WHERE account = ? AND thread IN ('', ?)", account, thread];
  for (const [scope, rowLimit, byteLimit] of [
    ["", limits.accountRows, limits.accountBytes], [thread, limits.threadRows, limits.threadBytes],
  ] as const) {
    const usage = rows.find(row => row.thread === scope);
    if (Number(usage?.rows ?? 0) + 1 > rowLimit || Number(usage?.bytes ?? 0) + bytes > byteLimit) return false;
  }
  yield [updateMetaUsage, account, "", 1, bytes];
  yield [updateMetaUsage, account, thread, 1, bytes];
  return true;
}

export const pinnedBlob = `EXISTS (SELECT 1 FROM meta_checkpoint_pins p
  WHERE p.account = relay_blobs.account AND p.blob = relay_blobs.blob)`;
export const creditedBlob = `EXISTS (SELECT 1 FROM meta_blob_credits c
  WHERE c.account = relay_blobs.account AND c.blob = relay_blobs.blob)`;

// Several restored generations can refer to the same reservation. Count the
// largest trusted charge once, using the normal ledger first when it exists.
export const blobUsage = `SELECT
  COALESCE(SUM(CASE WHEN quota_released = 0 AND checkpoint_stage IS NULL THEN bytes ELSE 0 END), 0)
    + COALESCE((SELECT charge FROM meta_blob_reservations WHERE account = ?), 0)
    + COALESCE((
      SELECT SUM(CASE WHEN restored.bytes > COALESCE(b.bytes, r.charge, 0)
                 THEN restored.bytes - COALESCE(b.bytes, r.charge, 0) ELSE 0 END)
      FROM (SELECT account, reservation, MAX(checkpoint_frame) AS checkpoint_frame, MAX(bytes) AS bytes FROM thread_purge_charges
        WHERE account = ? GROUP BY account, reservation) restored
      LEFT JOIN relay_blobs b ON b.account = restored.account AND b.blob = restored.reservation
        AND b.quota_released = 0 AND b.checkpoint_stage IS NULL
      LEFT JOIN meta_blob_reservations r ON r.account = restored.account AND r.frame = restored.checkpoint_frame
    ), 0) AS bytes,
  COUNT(*) FILTER (WHERE state <> 'committed' AND quota_released = 0) AS pending
  FROM relay_blobs WHERE account = ?`;

export function* clearReservation(account: string): Operation<void> {
  yield ["DELETE FROM meta_blob_holds WHERE account = ?", account];
  yield ["DELETE FROM meta_blob_credits WHERE account = ?", account];
  yield ["DELETE FROM meta_blob_reservations WHERE account = ?", account];
}

function* abandon(account: string): Operation<void> {
  yield ["UPDATE meta_blob_reservations SET expires = 0, charge = 0 WHERE account = ?", account];
  yield ["DELETE FROM meta_blob_holds WHERE account = ?", account];
  yield ["DELETE FROM meta_blob_credits WHERE account = ?", account];
  yield ["UPDATE relay_blobs SET expires = 0, ticket = NULL WHERE account = ? AND checkpoint_stage IS NOT NULL AND purge_thread IS NULL", account];
}

export function* expireCheckpointReservation(account: string, at: number): Operation<void> {
  const [row] = yield ["SELECT expires FROM meta_blob_reservations WHERE account = ?", account];
  if (row && Number(row.expires) > 0 && Number(row.expires) <= at) yield* abandon(account);
}

function* isTerminal(account: string, thread: string): Operation<boolean> {
  return (yield ["SELECT 1 FROM thread_deletion_journal WHERE account = ? AND thread = ?", account, thread]).length > 0;
}

function* installed(account: string, thread: string): Operation<MetaCheckpoint | undefined> {
  const [row] = yield ["SELECT frame FROM meta_checkpoints WHERE account = ? AND thread = ?", account, thread];
  return row && parseMetaCheckpoint(JSON.parse(String(row.frame)));
}

function* validBase(checkpoint: MetaCheckpoint, old: MetaCheckpoint | undefined): Operation<boolean> {
  if (!equalMetaCursor(checkpoint.from, old?.base ?? EMPTY_META_CURSOR)) return false;
  const { account, thread, base } = checkpoint;
  const rows = yield ["SELECT 1 FROM meta_stream WHERE account = ? AND thread = ? AND seq = ? AND hash = ?",
    account, thread, base.seq, base.hash];
  return !!rows.length;
}

function* exclusiveOldBlobs(checkpoint: MetaCheckpoint): Operation<Row[]> {
  const { account, thread, parts } = checkpoint;
  const rows = yield [`SELECT b.blob, b.bytes FROM relay_blobs b
    JOIN meta_checkpoint_pins own ON own.account = b.account AND own.blob = b.blob
    WHERE b.account = ? AND own.thread = ? AND b.checkpoint_only = 1 AND b.state = 'committed'
      AND b.purge_thread IS NULL
      AND NOT EXISTS (SELECT 1 FROM meta_blob_holds h WHERE h.account = b.account AND h.blob = b.blob)
      AND NOT EXISTS (SELECT 1 FROM meta_checkpoint_pins other
        WHERE other.account = b.account AND other.blob = b.blob AND other.thread <> ?)`, account, thread, thread];
  return rows.filter(row => !parts.some(part => part.blob === row.blob));
}

type CheckpointResult = "stored" | "duplicate" | "invalid" | "blob_missing" | "quota" | "busy";

export function* reserveCheckpoint(checkpoint: MetaCheckpoint, at: number, expires: number, quota: number):
  Operation<{ expiresAt: number } | Exclude<CheckpointResult, "stored" | "duplicate">> {
  const { account, author, thread, parts, sig } = checkpoint;
  if (yield* isTerminal(account, thread)) return "invalid";
  const old = yield* installed(account, thread);
  if (!(yield* validBase(checkpoint, old))) return "invalid";
  const frame = JSON.stringify(checkpoint);
  const [prior] = yield ["SELECT frame, expires FROM meta_blob_reservations WHERE account = ?", account];
  if (prior && Number(prior.expires) > at) {
    return prior.frame === frame ? { expiresAt: Number(prior.expires) } : "busy";
  }
  if (prior) {
    const owner = parseMetaCheckpoint(JSON.parse(String(prior.frame))).thread;
    if (yield* isTerminal(account, owner)) return "busy";
    yield* abandon(account);
    const remaining = yield ["SELECT 1 FROM relay_blobs WHERE account = ? AND checkpoint_stage IS NOT NULL LIMIT 1", account];
    if (remaining.length) return "busy";
    yield* clearReservation(account);
  }

  if ((yield ["SELECT 1 FROM relay_blobs WHERE account = ? AND quota_released = 1 LIMIT 1", account]).length) return "busy";
  const needed = [], existing = [];
  for (const part of new Map(parts.map(part => [part.blob, part])).values()) {
    const [blob] = yield [`SELECT bytes, state, expires, thread, purge_thread, ${pinnedBlob} AS pinned FROM relay_blobs WHERE account = ? AND blob = ?`, account, part.blob];
    if (blob && (blob.purge_thread !== null || (blob.thread !== null && blob.thread !== thread))) return "blob_missing";
    if (blob && (blob.state !== "committed" || (!blob.pinned && Number(blob.expires) <= at))) return "busy";
    if (blob && Number(blob.bytes) !== part.bytes) return "invalid";
    if (blob) existing.push(part.blob);
    else {
      if ((yield ["SELECT 1 FROM thread_purge_objects WHERE account = ? AND blob = ? LIMIT 1", account, part.blob]).length) return "busy";
      needed.push(part);
    }
  }
  const oldBlobs = yield* exclusiveOldBlobs(checkpoint);
  const incoming = needed.reduce((total, part) => total + part.bytes, 0);
  const credit = oldBlobs.reduce((total, row) => total + Number(row.bytes), 0);
  const charge = Math.max(0, incoming - credit);
  const [usage] = yield [blobUsage, account, account, account];
  if ((charge > 0 && Number(usage!.bytes) + charge > quota) ||
      (needed.length && Number(usage!.pending) + needed.length > 64)) return "quota";
  yield ["INSERT INTO meta_blob_reservations (account, frame, expires, charge) VALUES (?, ?, ?, ?)", account, frame, expires, charge];
  for (const blob of existing) {
    yield ["INSERT INTO meta_blob_holds (account, blob) VALUES (?, ?)", account, blob];
    yield ["UPDATE relay_blobs SET expires = ? WHERE account = ? AND blob = ? AND expires < ?", expires, account, blob, expires];
  }
  for (const row of oldBlobs) {
    yield ["INSERT INTO meta_blob_credits (account, blob) VALUES (?, ?)", account, String(row.blob)];
  }
  for (const { blob, bytes } of needed) {
    yield [`INSERT INTO relay_blobs (account, blob, bytes, state, object_key, device, expires, checkpoint_stage, checkpoint_only, checkpoint_owner)
      VALUES (?, ?, ?, 'reserved', '', ?, ?, ?, 1, ?)`, account, blob, bytes, author, expires, sig, thread];
  }
  return { expiresAt: expires };
}

export function* cancelCheckpoint(checkpoint: MetaCheckpoint): Operation<boolean> {
  const { account } = checkpoint;
  const [reservation] = yield ["SELECT frame FROM meta_blob_reservations WHERE account = ?", account];
  if (!reservation || reservation.frame !== JSON.stringify(checkpoint)) return false;
  yield* abandon(account);
  return true;
}

export function* installCheckpoint(
  checkpoint: MetaCheckpoint, at: number, retention: number, limit: number, sqlite: boolean,
): Operation<CheckpointResult> {
  const { account, thread, base, parts, sig } = checkpoint;
  if (yield* isTerminal(account, thread)) return "invalid";
  const old = yield* installed(account, thread);
  const frame = JSON.stringify(checkpoint);
  if (old && JSON.stringify(old) === frame) return "duplicate";
  if (!(yield* validBase(checkpoint, old))) return "invalid";

  yield* expireCheckpointReservation(account, at);
  const [reservation] = yield ["SELECT frame, expires FROM meta_blob_reservations WHERE account = ?", account];
  const reserved = reservation?.frame === frame;
  if (reserved && Number(reservation.expires) <= at) return "invalid";
  const bytes = parts.reduce((sum, part) => sum + part.bytes, 0);
  const [usage] = yield ["SELECT COALESCE(SUM(bytes), 0) AS bytes FROM meta_checkpoints WHERE account = ? AND thread <> ?", account, thread];
  const replaced = old?.parts.reduce((sum, part) => sum + part.bytes, 0) ?? 0;
  if (Number(usage!.bytes) + bytes > limit && bytes > replaced) return "quota";
  for (const part of parts) {
    const [row] = yield [`SELECT bytes, state, expires, thread, purge_thread, checkpoint_stage, ${pinnedBlob} AS pinned, ${creditedBlob} AS credited
      FROM relay_blobs WHERE account = ? AND blob = ?`, account, part.blob];
    if (!row || row.purge_thread !== null || (row.thread !== null && row.thread !== thread) ||
        row.state !== "committed" || Number(row.bytes) !== part.bytes ||
        (!row.pinned && Number(row.expires) <= at) ||
        (row.checkpoint_stage !== null && !(reserved && row.checkpoint_stage === sig))) return "blob_missing";
    if (row.credited) return "busy";
  }

  const retire = yield* exclusiveOldBlobs(checkpoint);
  // An ordinary winning checkpoint can supersede a conflicting reservation.
  if (reservation && !reserved && parseMetaCheckpoint(JSON.parse(String(reservation.frame))).thread === thread) {
    yield* abandon(account);
  }
  if (reserved) {
    yield ["UPDATE relay_blobs SET checkpoint_stage = NULL, expires = ? WHERE account = ? AND checkpoint_stage = ?",
      at + retention, account, sig];
    yield* clearReservation(account);
  }
  for (const row of retire) {
    yield [`UPDATE relay_blobs SET state = 'deleting', ticket = NULL, quota_released = ?
      WHERE account = ? AND blob = ? AND NOT ${creditedBlob}`, Number(reserved), account, String(row.blob)];
  }

  yield [`INSERT INTO meta_checkpoints (account, thread, seq, hash, bytes, frame) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (account, thread) DO UPDATE SET seq = excluded.seq, hash = excluded.hash, bytes = excluded.bytes, frame = excluded.frame`,
    account, thread, base.seq, base.hash, bytes, frame];
  yield ["DELETE FROM meta_checkpoint_pins WHERE account = ? AND thread = ?", account, thread];
  for (const blob of new Set(parts.map(part => part.blob))) {
    // An ordinary or historically shared checkpoint object cannot prove exclusive ownership.
    yield [`UPDATE relay_blobs SET checkpoint_only = 0 WHERE account = ? AND blob = ?
      AND ((checkpoint_owner IS NOT NULL AND checkpoint_owner <> ?) OR EXISTS (
        SELECT 1 FROM meta_checkpoint_pins p WHERE p.account = relay_blobs.account AND p.blob = relay_blobs.blob AND p.thread <> ?
      ))`, account, blob, thread, thread];
    yield ["INSERT INTO meta_checkpoint_pins (account, thread, blob) VALUES (?, ?, ?)", account, thread, blob];
  }

  const scope = "account = ? AND thread = ? AND seq <= ?";
  const size = sqlite ? "length(CAST(m.envelope AS BLOB))" : "octet_length(m.envelope)";
  const [pruned] = yield [`SELECT COUNT(*) AS rows, COALESCE(SUM(${size}), 0) AS bytes
    FROM meta_stream s JOIN meta m ON m.n = s.row_id WHERE s.account = ? AND s.thread = ? AND s.seq <= ?`,
    account, thread, base.seq];
  if (sqlite) {
    yield [`DELETE FROM meta WHERE n IN (SELECT row_id FROM meta_stream WHERE ${scope})`, account, thread, base.seq];
    yield [`DELETE FROM meta_stream WHERE ${scope}`, account, thread, base.seq];
  } else {
    yield [`WITH pruned AS (DELETE FROM meta_stream WHERE ${scope} RETURNING row_id)
      DELETE FROM meta WHERE n IN (SELECT row_id FROM pruned)`, account, thread, base.seq];
  }
  yield [updateMetaUsage, account, thread, -Number(pruned!.rows), -Number(pruned!.bytes)];
  yield [updateMetaUsage, account, "", -Number(pruned!.rows), -Number(pruned!.bytes)];
  return "stored";
}
