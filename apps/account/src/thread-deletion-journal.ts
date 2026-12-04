import {
  DeviceList, parseGrant, parseThreadDeleted, parseThreadDeleteStatus, parseThreadDeletions,
  THREAD_DELETION_PAGE_BYTES, THREAD_DELETION_PAGE_ROWS, verifyThreadDeleted,
  type ThreadDeleted, type ThreadDeleteState, type ThreadDeleteStatus, type ThreadDeletions, type ThreadDeletionsPage,
} from "@bosun/identity";
import { b64u, envelopeBytes, ProtocolError } from "@bosun/protocol";
import type { Head, Store } from "./store.ts";
import { sqliteOperation } from "./meta-retention.ts";
import { fenceThreadObjects } from "./thread-purge.ts";
import { validated } from "./wire.ts";

export interface DeletionRow {
  position: number;
  digest: string;
  marker: string;
  state: ThreadDeleteState["state"];
}

export interface DeletionAdmission {
  row: DeletionRow;
  inserted: boolean;
}

export function verifyDeletionSender(account: string, device: string, raw: unknown, text: string) {
  const { env: marker } = validated(text, raw, parseThreadDeleted);
  if (marker.account !== account) throw new ProtocolError("wrong_account", "Thread deletion is for a different account");
  if (marker.writer !== device) throw new ProtocolError("not_writer", "Thread deletion sender is not its writer");
  return marker;
}

export function verifyDeletionHead(marker: ThreadDeleted, storedPin: string | undefined, head: Head | undefined) {
  if (!storedPin || !head) throw new ProtocolError("unknown_thread", "Thread deletion requires a pinned thread with a head");
  const pin = parseGrant(JSON.parse(storedPin));
  if (pin.writer !== marker.writer || pin.tnonce !== marker.tnonce || head.writer !== marker.writer) {
    throw new ProtocolError("not_writer", "Thread deletion does not match the pinned writer");
  }
  if (head.epoch !== marker.head.epoch || head.seq !== marker.head.seq || b64u(head.hash) !== marker.head.hash) {
    throw new ProtocolError("head_mismatch", "Thread deletion does not bind to the exact stored head");
  }
}

export function verifyDeletionRecord(marker: ThreadDeleted, hash: Uint8Array | undefined) {
  if (!hash || b64u(hash) !== marker.head.hash) {
    throw new ProtocolError("head_mismatch", "Thread deletion head has no matching stored record");
  }
}

export function deletionReply(thread: string, row: DeletionRow): ThreadDeleteState {
  return { v: 0, t: "thread_delete_state", thread, digest: row.digest, state: row.state };
}

export function requireDeletionDigest(row: DeletionRow, digest: string) {
  if (row.digest !== digest) throw new ProtocolError("thread_deleted", "Thread has a different terminal marker");
}

export function deletionPosition(tip: number) {
  if (!Number.isSafeInteger(tip + 1)) throw new ProtocolError("quota", "Thread deletion journal position exhausted");
  return tip + 1;
}

export function resolveDeletionStatus(
  list: DeviceList, device: string, query: ThreadDeleteStatus, row: DeletionRow | undefined, storedPin?: string,
): ThreadDeleteState {
  const member = list.requireActive(device);
  if (row) {
    if (member.role !== "client" && readDeletionMarker(row.marker).writer !== device) {
      throw new ProtocolError("not_writer", "Thread deletion status is not available to this machine");
    }
    requireDeletionDigest(row, query.digest);
    return deletionReply(query.thread, row);
  }
  if (member.role !== "machine" || !storedPin || parseGrant(JSON.parse(storedPin)).writer !== device) {
    throw new ProtocolError("not_writer", "Thread deletion status requires the pinned writer");
  }
  throw new ProtocolError("unknown_thread", "No deletion marker was installed");
}

export function readDeletionMarker(text: string) {
  const raw: ThreadDeleted = JSON.parse(text);
  validated(text, raw, parseThreadDeleted);
  return raw;
}

/** Preserve original marker field ordering when embedding the signed objects in a page. */
export function deletionPage({ id, after }: ThreadDeletions, head: number, rows: readonly DeletionRow[]): ThreadDeletionsPage {
  if (!Number.isSafeInteger(head) || after > head) throw new ProtocolError("invalid", "Thread deletion cursor is beyond the journal");
  const entries: ThreadDeleted[] = [];
  const page: ThreadDeletionsPage = { v: 0, t: "thread_deletions_page", id, after, next: after, head, entries };
  let bytes = envelopeBytes(page);
  for (const { position, marker } of rows) {
    if (position !== page.next + 1 || position > head) throw new Error("Invalid thread deletion journal position");
    const entry = readDeletionMarker(marker);
    const nextBytes = bytes + Buffer.byteLength(marker) + Number(entries.length > 0)
      + String(position).length - String(page.next).length;
    if (nextBytes > THREAD_DELETION_PAGE_BYTES || entries.length === THREAD_DELETION_PAGE_ROWS) break;
    entries.push(entry);
    page.next = position;
    bytes = nextBytes;
  }
  if (page.next < head && !entries.length) throw new Error("Missing thread deletion journal entries");
  return page;
}

export const THREAD_DELETION_JOURNAL_SQL = `CREATE TABLE IF NOT EXISTS thread_deletion_journal (
      account TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 9007199254740991),
      thread TEXT NOT NULL,
      digest TEXT NOT NULL,
      marker TEXT NOT NULL CHECK (length(CAST(marker AS BLOB)) <= 1024),
      state TEXT NOT NULL CHECK (state IN ('pending', 'purged')),
      purge_phase INTEGER NOT NULL DEFAULT 0 CHECK (purge_phase BETWEEN 0 AND 2),
      PRIMARY KEY (account, position),
      UNIQUE (account, thread)
    ) WITHOUT ROWID`;

export class ThreadDeletionJournal {
  constructor(private readonly store: Store) {}

  lookup(account: string, thread: string): DeletionRow | undefined {
    return this.store.db.query<DeletionRow, [string, string]>(
      "SELECT position, digest, marker, state FROM thread_deletion_journal WHERE account = ? AND thread = ?",
    ).get(account, thread) ?? undefined;
  }

  private tip(account: string): number {
    return this.store.db.query<{ tip: number }, [string]>(
      "SELECT coalesce(max(position), 0) AS tip FROM thread_deletion_journal WHERE account = ?",
    ).get(account)!.tip;
  }

  private list(account: string) {
    return DeviceList.verify(Array.from(this.store.devEntries(account), row => JSON.parse(row.envelope)), { account });
  }

  /** The caller binds the account and device to an authenticated socket. Recheck authority in the transaction. */
  admit(account: string, device: string, raw: unknown, text = JSON.stringify(raw)): ThreadDeleteState {
    const { row } = this.install(account, device, raw, text);
    return deletionReply(readDeletionMarker(row.marker).thread, row);
  }

  install(account: string, device: string, raw: unknown, text: string): DeletionAdmission {
    const submitted = verifyDeletionSender(account, device, raw, text);
    return this.store.db.transaction((): DeletionAdmission => {
      const { marker, digest } = verifyThreadDeleted(submitted, { list: this.list(account) });
      const { thread } = marker;
      const prior = this.lookup(account, thread);
      if (prior) {
        requireDeletionDigest(prior, digest);
        return { row: prior, inserted: false };
      }
      verifyDeletionHead(marker, this.store.genesisGrant(account, thread), this.store.head(thread, account));
      verifyDeletionRecord(marker, this.store.recordHashAt(thread, marker.head.epoch, marker.head.seq, account));
      const position = deletionPosition(this.tip(account));
      this.store.db.query(`INSERT INTO thread_deletion_journal (account, position, thread, digest, marker, state)
        VALUES (?, ?, ?, ?, ?, 'pending')`).run(account, position, thread, digest, text);
      sqliteOperation(this.store.db, fenceThreadObjects(account, thread));
      return { row: { position, digest, marker: text, state: "pending" }, inserted: true };
    }).immediate();
  }

  status(account: string, device: string, raw: unknown) {
    const query = parseThreadDeleteStatus(raw);
    return this.store.db.transaction(() => {
      const row = this.lookup(account, query.thread);
      return resolveDeletionStatus(this.list(account), device, query, row,
        row ? undefined : this.store.genesisGrant(account, query.thread));
    })();
  }

  page(account: string, raw: unknown): ThreadDeletionsPage {
    const query = parseThreadDeletions(raw);
    return this.store.db.transaction(() => {
      const head = this.tip(account);
      const rows = this.store.db.query<DeletionRow, [string, number, number]>(
        "SELECT position, digest, marker, state FROM thread_deletion_journal WHERE account = ? AND position > ? ORDER BY position LIMIT ?",
      ).all(account, query.after, THREAD_DELETION_PAGE_ROWS);
      return deletionPage(query, head, rows);
    })();
  }
}
