import type { Database } from "bun:sqlite";
import {
  EMPTY_META_CURSOR, META_PAGE_ROWS, equalMetaCursor, extendMetaCursor, metaEnvelopeDigest, parseMetaCheckpoint, type MetaStreamCursor,
} from "@bosun/protocol";

import { chargeMetaTail, META_LIMITS, META_RETENTION_SCHEMA, sqliteOperation, type MetaTailLimits } from "./meta-retention.ts";

const encoder = new TextEncoder();
type StoredMeta = { account: string; thread: string; n: number; envelope: string };
type IndexedMeta = MetaStreamCursor & { digest: string; envelope: string };

/** Scope the replay index without copying or rewriting any historical envelope. */
export class MetaLog {
  constructor(private readonly db: Database) {}

  /** Run inside the relay store's format migration transaction. */
  migrate(): void {
    this.db.run("CREATE INDEX meta_account_thread_n ON meta (account, thread, n)");
    this.db.run(`CREATE TABLE meta_stream (
      account TEXT NOT NULL, thread TEXT NOT NULL, seq INTEGER NOT NULL,
      hash TEXT NOT NULL, digest TEXT NOT NULL, row_id INTEGER NOT NULL UNIQUE,
      PRIMARY KEY (account, thread, seq))`);
    this.db.run("CREATE INDEX meta_stream_digest ON meta_stream (account, thread, digest, seq)");
    using rows = this.db.prepare<StoredMeta, []>(
      "SELECT account, thread, n, envelope FROM meta WHERE account IS NOT NULL ORDER BY account, thread, n");
    let account: string | undefined, thread: string | undefined, cursor = EMPTY_META_CURSOR;
    for (const row of rows.iterate()) {
      if (account !== row.account || thread !== row.thread) cursor = EMPTY_META_CURSOR;
      ({ account, thread } = row);
      cursor = this.index(row, cursor, metaEnvelopeDigest(encoder.encode(row.envelope)));
    }
  }

  migrateRetention(): void {
    for (const statement of META_RETENTION_SCHEMA) this.db.run(statement);
    const bytes = "SUM(length(CAST(m.envelope AS BLOB)))";
    const from = "FROM meta_stream s JOIN meta m ON m.n = s.row_id";
    this.db.run(`INSERT INTO meta_usage SELECT s.account, s.thread, COUNT(*), ${bytes} ${from} GROUP BY s.account, s.thread`);
    this.db.run(`INSERT INTO meta_usage SELECT s.account, '', COUNT(*), ${bytes} ${from} GROUP BY s.account`);
  }

  checkpoint(account: string, thread: string) {
    const row = this.db.query<{ frame: string }, [string, string]>(
      "SELECT frame FROM meta_checkpoints WHERE account = ? AND thread = ?").get(account, thread);
    return row && parseMetaCheckpoint(JSON.parse(row.frame));
  }

  private base(account: string, thread: string): MetaStreamCursor {
    return this.db.query<MetaStreamCursor, [string, string]>(
      "SELECT seq, hash FROM meta_checkpoints WHERE account = ? AND thread = ?")
      .get(account, thread) ?? EMPTY_META_CURSOR;
  }

  /** Detect a missing, mis-scoped or inconsistent index before the store accepts clients. */
  invalidCount(hasRetention: boolean): number {
    const orphaned = this.db.query<{ count: number }, []>(`SELECT COUNT(*) AS count
      FROM meta_stream s LEFT JOIN meta m ON s.row_id = m.n WHERE m.n IS NULL`).get()!.count;
    using rows = this.db.prepare<StoredMeta & { seq: number; hash: string; digest: string; scope: string; owner: string }, []>(`
      SELECT m.account, m.thread, m.n, m.envelope, s.seq, s.hash, s.digest, s.thread AS scope, s.account AS owner
      FROM meta m LEFT JOIN meta_stream s ON s.row_id = m.n
      WHERE m.account IS NOT NULL OR s.row_id IS NOT NULL ORDER BY m.account, m.thread, m.n`);
    let account: string | undefined, thread: string | undefined, cursor = EMPTY_META_CURSOR;
    let invalid = orphaned;
    if (hasRetention) {
      for (const row of this.db.query<{ account: string; thread: string; seq: number; hash: string; frame: string }, []>(
        "SELECT account, thread, seq, hash, frame FROM meta_checkpoints").iterate()) {
        try {
          const checkpoint = parseMetaCheckpoint(JSON.parse(row.frame));
          if (checkpoint.account !== row.account || checkpoint.thread !== row.thread ||
              !equalMetaCursor(checkpoint.base, row)) invalid++;
        } catch { invalid++; }
      }
    }
    for (const row of rows.iterate()) {
      if (account !== row.account || thread !== row.thread) {
        cursor = hasRetention && row.account ? this.base(row.account, row.thread) : EMPTY_META_CURSOR;
      }
      ({ account, thread } = row);
      const digest = metaEnvelopeDigest(encoder.encode(row.envelope));
      cursor = extendMetaCursor(account, thread, cursor, digest);
      if (!account || row.scope !== thread || row.owner !== account || row.digest !== digest || !equalMetaCursor(row, cursor)) {
        invalid++;
      }
    }
    return invalid;
  }

  head(account: string, thread: string): MetaStreamCursor {
    return this.db.query<MetaStreamCursor, [string, string]>(
      "SELECT seq, hash FROM meta_stream WHERE account = ? AND thread = ? ORDER BY seq DESC LIMIT 1")
      .get(account, thread) ?? this.base(account, thread);
  }

  matches(account: string, thread: string, cursor: MetaStreamCursor): boolean {
    const base = this.base(account, thread);
    if (cursor.seq <= base.seq) return equalMetaCursor(cursor, base);
    return !!this.db.query("SELECT 1 FROM meta_stream WHERE account = ? AND thread = ? AND seq = ? AND hash = ?")
      .get(account, thread, cursor.seq, cursor.hash);
  }

  *page(account: string, thread: string, after: number): Iterable<IndexedMeta> {
    using rows = this.db.prepare<IndexedMeta, [string, string, number, number]>(`
      SELECT s.seq, s.hash, s.digest, m.envelope FROM meta_stream s JOIN meta m ON m.n = s.row_id
      WHERE s.account = ? AND s.thread = ? AND seq > ? ORDER BY seq LIMIT ?`);
    yield* rows.iterate(account, thread, after, META_PAGE_ROWS);
  }

  receipt(account: string, thread: string, digest: string): MetaStreamCursor | undefined {
    return this.db.query<MetaStreamCursor, [string, string, string]>(
      "SELECT seq, hash FROM meta_stream WHERE account = ? AND thread = ? AND digest = ? ORDER BY seq LIMIT 1")
      .get(account, thread, digest) ?? undefined;
  }

  append(thread: string, envelope: string, now: number, account: string | null, digest: string, limits: MetaTailLimits = META_LIMITS): MetaStreamCursor | "quota" | undefined {
    return this.db.transaction(() => {
      if (account && !sqliteOperation(this.db, chargeMetaTail(account, thread, encoder.encode(envelope).length, limits))) {
        return "quota" as const;
      }
      const { lastInsertRowid } = this.db.query(
        "INSERT INTO meta (thread, envelope, received_at, account) VALUES (?, ?, ?, ?)")
        .run(thread, envelope, now, account);
      if (account) {
        return this.index({ n: Number(lastInsertRowid), account, thread }, this.head(account, thread), digest);
      }
    })();
  }

  private index({ n, account, thread }: Omit<StoredMeta, "envelope">, previous: MetaStreamCursor, digest: string): MetaStreamCursor {
    const next = extendMetaCursor(account, thread, previous, digest);
    this.db.query("INSERT INTO meta_stream (account, thread, seq, hash, digest, row_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(account, thread, next.seq, next.hash, digest, n);
    return next;
  }
}
