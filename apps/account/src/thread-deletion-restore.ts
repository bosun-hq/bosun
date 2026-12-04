import type { Database } from "bun:sqlite";
import { isBlobId } from "@bosun/crypto";
import type { PurgeObject } from "./thread-purge.ts";
import { DeviceList, parseGrant, verifyThreadDeleted } from "@bosun/identity";
import { b64u, parseMetaCheckpoint } from "@bosun/protocol";
import { readDeletionMarker, type DeletionRow } from "./thread-deletion-journal.ts";

export type DeletionSnapshotRow = DeletionRow & { account: string; thread: string };

function* journalRows(db: Database): Generator<DeletionSnapshotRow> {
  using stmt = db.prepare<DeletionSnapshotRow, []>(`
    SELECT account, position, thread, digest, marker, state
    FROM thread_deletion_journal ORDER BY account COLLATE BINARY, position
  `);
  for (const row of stmt.iterate()) yield { ...row, position: Number(row.position) };
}

type RestoredHead = { epoch: number | bigint; seq: number | bigint; hash: Uint8Array; writer: string };
type RestorePurgeRow = PurgeObject & { journal_state: string | null };
export type PurgeCharge = Pick<PurgeObject, "account" | "thread"> & {
  reservation: string; checkpoint_frame: string | null; bytes: number;
};
type StoredPurgeCharge = Omit<PurgeCharge, "bytes"> & { bytes: number | bigint | string };
type CheckpointCharge = { account: string; frame: string; charge: number | bigint | string };

export const purgeBlobCharges = `SELECT account, purge_thread AS thread, blob AS reservation, NULL AS checkpoint_frame,
    CASE WHEN quota_released = 0 THEN bytes ELSE 0 END AS bytes
  FROM relay_blobs WHERE purge_thread IS NOT NULL AND checkpoint_stage IS NULL`;
export const purgeCheckpointCharges = `SELECT account, frame, charge FROM meta_blob_reservations r
  WHERE EXISTS (SELECT 1 FROM thread_deletion_journal d WHERE d.account = r.account AND d.state = 'pending')`;
export const savedPurgeCharges = "SELECT account, thread, reservation, checkpoint_frame, bytes FROM thread_purge_charges";

const scope = ({ account, thread }: Pick<PurgeObject, "account" | "thread">) => JSON.stringify([account, thread]);

export function* capturedCheckpointCharges(journal: DeletionSnapshotRow[], rows: Iterable<CheckpointCharge>) {
  const pending = new Set(journal.filter(row => row.state === "pending").map(scope));
  for (const { account, frame, charge } of rows) {
    const { thread, sig } = parseMetaCheckpoint(JSON.parse(frame));
    if (pending.has(scope({ account, thread }))) {
      yield { account, thread, reservation: sig, checkpoint_frame: frame, bytes: charge };
    }
  }
}

/** Normalize database counters before serializing evidence. A zero charge still
 * proves accounting for an object whose quota was released or credited. */
export function capturedPurgeCharges(
  journal: DeletionSnapshotRow[], objects: PurgeObject[], ...sources: Iterable<StoredPurgeCharge>[]
) {
  const charges = sources.flatMap(rows => Array.from(rows, row => ({ ...row, bytes: Number(row.bytes) })));
  return verifiedPurgeCharges(journal, objects, charges);
}

export function verifiedPurgeCharges(journal: DeletionSnapshotRow[], objects: PurgeObject[], charges: PurgeCharge[]) {
  const pending = new Set(journal.filter(row => row.state === "pending").map(scope));
  const merged = new Map<string, PurgeCharge>();
  const accounted = new Set<string>();
  for (const row of charges) {
    const { account, thread, reservation, checkpoint_frame, bytes } = row;
    if (!pending.has(scope(row)) || typeof reservation !== "string" || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw new Error("Invalid thread purge quota evidence");
    }
    let blobs: string[];
    if (checkpoint_frame === null && isBlobId(reservation)) {
      blobs = [reservation];
    } else if (typeof checkpoint_frame === "string") {
      const checkpoint = parseMetaCheckpoint(JSON.parse(checkpoint_frame));
      if (checkpoint.account !== account || checkpoint.thread !== thread || checkpoint.sig !== reservation) {
        throw new Error("Invalid checkpoint purge quota evidence");
      }
      blobs = checkpoint.parts.map(part => part.blob);
    } else {
      throw new Error("Invalid thread purge reservation");
    }
    for (const blob of blobs) accounted.add(JSON.stringify([account, thread, blob]));
    const id = JSON.stringify([account, thread, reservation]);
    const prior = merged.get(id);
    if (prior && prior.checkpoint_frame !== checkpoint_frame) throw new Error("Conflicting thread purge quota evidence");
    if (!prior || prior.bytes < bytes) merged.set(id, { account, thread, reservation, checkpoint_frame, bytes });
  }
  if (objects.some(({ account, thread, blob }) => !accounted.has(JSON.stringify([account, thread, blob])))) {
    throw new Error("Pending thread purge objects are missing trusted quota evidence");
  }
  return [...merged.values()];
}

export function verifyRestoredDeletion(
  row: DeletionSnapshotRow, list: DeviceList, head?: RestoredHead, storedPin?: string,
) {
  const marker = readDeletionMarker(row.marker);
  if (marker.account !== row.account || marker.thread !== row.thread ||
      (row.state !== "pending" && row.state !== "purged")) {
    throw new Error("Invalid deletion journal row");
  }
  const pin = storedPin && parseGrant(JSON.parse(storedPin));
  if ((head && head.writer !== marker.writer) ||
      (pin && (pin.writer !== marker.writer || pin.tnonce !== marker.tnonce))) {
    throw new Error("Restored thread authority disagrees with its deletion journal");
  }
  const { digest } = verifyThreadDeleted(marker, {
    list, source: "authenticated_journal",
    ...(head && { cursor: { epoch: Number(head.epoch), seq: Number(head.seq), hash: b64u(head.hash) } }),
  });
  if (digest !== row.digest || (head && (!Number.isSafeInteger(Number(head.epoch)) || !Number.isSafeInteger(Number(head.seq))))) {
    throw new Error("Invalid deletion journal digest or restored head");
  }
}

function comparePosition(left: DeletionSnapshotRow, right: DeletionSnapshotRow) {
  return left.account < right.account ? -1 : left.account > right.account ? 1 : left.position - right.position;
}

/** The restored journal must be an exact per-account prefix of the trusted journal. */
export function* reconciledDeletionRows(latest: Iterable<DeletionSnapshotRow>, snapshot?: Iterable<DeletionSnapshotRow>) {
  const local = snapshot?.[Symbol.iterator]();
  let prior = local?.next().value as DeletionSnapshotRow | undefined;
  let account: string | undefined;
  let position = 0;
  const threads = new Set<string>();
  try {
    for (const row of latest) {
      if (typeof row?.account !== "string" || typeof row.thread !== "string" ||
          typeof row.marker !== "string" || typeof row.digest !== "string") {
        throw new Error("Invalid deletion journal row");
      }
      if (account !== row.account) {
        if (account !== undefined && account >= row.account) throw new Error("Deletion journal is out of order");
        account = row.account;
        position = 0;
        threads.clear();
      }
      if (row.position !== ++position || threads.has(row.thread)) throw new Error("Deletion journal is not consecutive and unique");
      threads.add(row.thread);
      if (prior) {
        const order = comparePosition(prior, row);
        if (order < 0 || (order === 0 && (prior.thread !== row.thread || prior.digest !== row.digest || prior.marker !== row.marker))) {
          throw new Error("Deletion journal source is behind or conflicts with the restored snapshot");
        }
        if (order === 0) prior = local?.next().value as DeletionSnapshotRow | undefined;
      }
      yield row;
    }
    if (prior) throw new Error("Deletion journal source is behind the restored snapshot");
  } finally {
    local?.return?.();
  }
}

/** The caller holds consistent read transactions for both SQLite sources. */
export function* restoredDeletionRows(snapshot: Database, latest?: Database): Generator<DeletionSnapshotRow> {
  let list: DeviceList | undefined;
  for (const row of reconciledDeletionRows(journalRows(latest ?? snapshot), latest && journalRows(snapshot))) {
    const { account, thread } = row;
    if (list?.account !== account) {
      const entries = snapshot.query<{ envelope: string }, [string]>(
        "SELECT envelope FROM devlist WHERE account = ? ORDER BY seq",
      ).all(account);
      list = DeviceList.verify(entries.map(entry => JSON.parse(entry.envelope)), { account });
    }
    const head = snapshot.query<RestoredHead, [string, string]>(
      "SELECT epoch, seq, hash, writer FROM heads WHERE account = ? AND thread = ?",
    ).get(account, thread);
    const storedPin = snapshot.query<{ envelope: string }, [string, string]>(`
      SELECT envelope FROM grants WHERE account = ? AND scope = ? AND key = 'k1' AND recipient = author
        AND json_extract(envelope, '$.writer') = author AND json_extract(envelope, '$.fromEpoch') = 0
    `).get(account, thread);
    verifyRestoredDeletion(row, list, head ?? undefined, storedPin?.envelope);
    // The earlier snapshot may contain data a newer purge had removed.
    yield latest ? { ...row, state: "pending" } : row;
  }
}

export function mergeRestoredPurgeObjects(...sources: Iterable<RestorePurgeRow>[]) {
  const objects = new Map<string, PurgeObject>();
  for (const rows of sources) {
    const seen = new Set<string>();
    for (const row of rows) {
      const { account, thread, blob, object_key: key, retry_at } = row;
      const prefixes = [
        `upload/${account}/${blob}/`, `managed/upload/${account}/${thread}/${blob}/`, `managed/blobs/${account}/${thread}/${blob}/`,
      ];
      if (row.journal_state !== "pending" || typeof blob !== "string" || !isBlobId(blob) ||
          !Number.isSafeInteger(retry_at) || retry_at < 0 || typeof key !== "string" ||
          (key !== `blobs/${account}/${blob}` && key !== `upload/${account}/${blob}` && !prefixes.some(prefix =>
            key.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(key.slice(prefix.length))))) {
        throw new Error("Invalid thread purge object in deletion journal snapshot");
      }
      const id = JSON.stringify([account, thread, key]);
      const prior = objects.get(id);
      if (seen.has(id) || (prior && prior.blob !== blob)) throw new Error("Conflicting thread purge object");
      seen.add(id);
      if (!prior || prior.retry_at < retry_at) objects.set(id, { account, thread, blob, object_key: key, retry_at });
    }
  }
  return objects.values();
}

function* purgeRows(db: Database): Generator<RestorePurgeRow> {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_purge_objects'").get()) return;
  using statement = db.prepare<RestorePurgeRow, []>(`
    SELECT o.*, d.state AS journal_state FROM thread_purge_objects o LEFT JOIN thread_deletion_journal d
      ON o.account = d.account AND o.thread = d.thread
    ORDER BY o.account COLLATE BINARY, o.thread COLLATE BINARY, o.object_key COLLATE BINARY
  `);
  for (const row of statement.iterate()) yield { ...row, retry_at: Number(row.retry_at) };
}

/** The latest journal may own generations allocated after the data snapshot. */
export function restoredPurgeObjects(snapshot: Database, latest?: Database) {
  return mergeRestoredPurgeObjects(purgeRows(snapshot), ...(latest ? [purgeRows(latest)] : []));
}

export function sqlitePurgeCharges(db: Database) {
  const journal = [...journalRows(db)];
  const objects = [...mergeRestoredPurgeObjects(purgeRows(db))];
  const saved = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_purge_charges'").get();
  return capturedPurgeCharges(journal, objects,
    db.query<StoredPurgeCharge, []>(purgeBlobCharges).all(),
    capturedCheckpointCharges(journal, db.query<CheckpointCharge, []>(purgeCheckpointCharges).all()),
    saved ? db.query<StoredPurgeCharge, []>(savedPurgeCharges).all() : [],
  );
}
