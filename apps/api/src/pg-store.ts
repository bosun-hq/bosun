import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, notExists, or, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { canonicalize, matchesPreviousHash } from "@bosun/crypto";
import { DeviceList, parseThreadDeleteStatus, parseThreadDeletions,
  THREAD_DELETION_PAGE_ROWS, verifyThreadDeleted } from "@bosun/identity";
import { b64u, EMPTY_META_CURSOR, META_PAGE_ROWS, equalMetaCursor, extendMetaCursor, metaEnvelopeDigest, parseMetaCheckpoint, ProtocolError, type MetaStreamCursor } from "@bosun/protocol";
import { devlist, discovery, grants, heads, keyCommits, mailbox, meta, metaCheckpoints, metaStream, pairBurns, records, recoveryRotationAborts, relayAccounts, relayPresence, threadDeletionJournal } from "./pg-store-schema.ts";
import { chargeMetaTail, lockAccountStorage, META_LIMITS, pgOperation, type MetaTailLimits } from "./meta-retention.ts";
import { MAILBOX_MAX_BYTES, MAILBOX_MAX_COUNT, type EnqueueResult } from "./store.ts";
import { fenceThreadObjects } from "./thread-purge.ts";
import { parseGrantEnv } from "./wire.ts";
import type {
  RecoveryAbort, RecoveryAbortOutcome, RecoveryAbortWrite, RecoveryCheckpoint, RecoveryCommit, RecoveryWrite,
  WitnessRecovery, WitnessRecoveryAbort,
} from "./recovery-checkpoints.ts";
import {
  deletionPage, deletionPosition, requireDeletionDigest, resolveDeletionStatus,
  verifyDeletionHead, verifyDeletionRecord, verifyDeletionSender, type DeletionAdmission,
} from "./thread-deletion-journal.ts";

type Tx = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];
type Db = BunSQLDatabase | Tx;
const encoder = new TextEncoder();

async function lockAccount(db: Tx, account: string) {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bosun:account:' || ${account}::text, 0))`);
}

const rotationFields = {
  account: devlist.account, seq: devlist.seq, hash: devlist.hash, generation: devlist.recoveryGeneration,
};

async function recoveryCheckpoint(db: Db, account: string): Promise<RecoveryCheckpoint | null> {
  const [row] = await db.select(rotationFields).from(devlist)
    .where(and(eq(devlist.account, account), gt(devlist.recoveryGeneration, 0)))
    .orderBy(desc(devlist.recoveryGeneration)).limit(1);
  return row ?? null;
}

function metaScope(account: string, thread: string) {
  return and(eq(metaStream.account, account), eq(metaStream.thread, thread));
}

async function metaBase(db: Db, account: string, thread: string): Promise<MetaStreamCursor> {
  const [row] = await db.select({ seq: metaCheckpoints.seq, hash: metaCheckpoints.hash }).from(metaCheckpoints)
    .where(and(eq(metaCheckpoints.account, account), eq(metaCheckpoints.thread, thread)));
  return row ?? EMPTY_META_CURSOR;
}

async function metaHead(db: Db, account: string, thread: string): Promise<MetaStreamCursor> {
  const [row] = await db.select({ seq: metaStream.seq, hash: metaStream.hash }).from(metaStream)
    .where(metaScope(account, thread)).orderBy(desc(metaStream.seq)).limit(1);
  return row ?? metaBase(db, account, thread);
}

async function genesisGrant(db: Db, account: string, thread: string) {
  const [row] = await db.select({ envelope: grants.envelope }).from(grants).where(and(
    eq(grants.account, account), eq(grants.scope, thread), eq(grants.key, "k1"), eq(grants.recipient, grants.author),
    sql`${grants.envelope}::jsonb ->> 'writer' = ${grants.author}`,
    sql`${grants.envelope}::jsonb -> 'fromEpoch' = '0'::jsonb`,
  )).limit(1);
  return row?.envelope;
}

async function recordHead(db: Db, account: string, thread: string) {
  const [row] = await db.select().from(heads)
    .where(and(eq(heads.account, account), eq(heads.thread, thread))).limit(1);
  return row && { ...row, hash: new Uint8Array(row.hash) };
}

async function recordHashAt(db: Db, account: string, thread: string, epoch: number, seq: number) {
  const [row] = await db.select({ hash: records.hash }).from(records)
    .where(and(eq(records.account, account), eq(records.thread, thread), eq(records.epoch, epoch), eq(records.seq, seq))).limit(1);
  return row?.hash;
}

async function deletionRow(db: Db, account: string, thread: string) {
  const [row] = await db.select().from(threadDeletionJournal)
    .where(and(eq(threadDeletionJournal.account, account), eq(threadDeletionJournal.thread, thread))).limit(1);
  return row;
}

async function deletionTip(db: Db, account: string) {
  const [row] = await db.select({ position: threadDeletionJournal.position }).from(threadDeletionJournal)
    .where(eq(threadDeletionJournal.account, account)).orderBy(desc(threadDeletionJournal.position)).limit(1);
  return row?.position ?? 0;
}

async function deletionList(db: Db, account: string) {
  const entries = await db.select({ envelope: devlist.envelope }).from(devlist)
    .where(eq(devlist.account, account)).orderBy(asc(devlist.seq));
  return DeviceList.verify(entries.map(row => JSON.parse(row.envelope)), { account });
}

async function requireLiveThread(db: Db, account: string, thread: string) {
  if (account && await deletionRow(db, account, thread)) throw new ProtocolError("thread_deleted", "Thread is terminal");
}

async function expireDevice(db: Db, account: string, device: string, now: number) {
  return db.update(mailbox).set({ ackedAt: now, envelope: "" })
    .where(and(eq(mailbox.account, account), or(eq(mailbox.recipient, device), eq(mailbox.sender, device)),
      isNull(mailbox.ackedAt), isNull(mailbox.revokedAt)))
    .returning({ id: mailbox.id, sender: mailbox.sender, recipient: mailbox.recipient });
}

const mailboxBytes = sql<number>`coalesce(sum(case when current_setting('server_encoding') = 'UTF8'
  then octet_length(${mailbox.envelope}) else octet_length(convert_to(${mailbox.envelope}, 'UTF8')) end), 0)`;
const undelivered = (account: string, recipient: string, now: number) => and(eq(mailbox.account, account),
  eq(mailbox.recipient, recipient), gt(mailbox.expiresAt, now), isNull(mailbox.ackedAt), isNull(mailbox.revokedAt));

/**
 * The reads that every connection and every message needs. Building a statement costs more CPU than anything else in
 * them, and one core carries everybody, most of all when all clients reconnect at the same moment.
 */
function hotReads(db: BunSQLDatabase) {
  const account = sql.placeholder("account"), thread = sql.placeholder("thread"), id = sql.placeholder("id");
  const after = sql.placeholder("after"), now = sql.placeholder("now");
  return {
    account: db.select().from(relayAccounts).where(eq(relayAccounts.accountId, account)).limit(1).prepare("relay_account"),
    head: db.select().from(heads).where(and(eq(heads.account, account), eq(heads.thread, thread))).limit(1).prepare("record_head"),
    deletion: db.select().from(threadDeletionJournal)
      .where(and(eq(threadDeletionJournal.account, account), eq(threadDeletionJournal.thread, thread))).limit(1).prepare("thread_deletion"),
    checkpoint: db.select({ frame: metaCheckpoints.frame }).from(metaCheckpoints)
      .where(and(eq(metaCheckpoints.account, account), eq(metaCheckpoints.thread, thread))).prepare("meta_checkpoint"),
    writer: db.select({ writer: sql<string>`${grants.envelope}::jsonb ->> 'writer'` }).from(grants)
      .where(and(eq(grants.scope, thread), eq(grants.account, account), sql`jsonb_typeof(${grants.envelope}::jsonb -> 'writer') = 'string'`))
      .orderBy(asc(grants.n)).limit(1).prepare("thread_writer"),
    pending: db.select({ n: mailbox.n, id: mailbox.id, sender: mailbox.sender, envelope: mailbox.envelope })
      .from(mailbox).where(and(eq(mailbox.account, account), eq(mailbox.recipient, id), gt(mailbox.n, after),
        isNull(mailbox.ackedAt), isNull(mailbox.revokedAt), gt(mailbox.expiresAt, now))).orderBy(asc(mailbox.n))
      .limit(sql.placeholder("limit")).prepare("mailbox_pending"),
  };
}

export class PgStore {
  private readonly hot: ReturnType<typeof hotReads>;

  /** `serving` is the owner that writes outside of a transaction require. The transactions of `db` check it themselves. */
  constructor(readonly db: BunSQLDatabase, readonly close = async () => {}, private readonly serving?: string) {
    this.hot = hotReads(db);
  }

  async relayAccount(account: string) {
    return (await this.hot.account.execute({ account }))[0] ?? null;
  }

  /** For a single statement on the way of a command. PostgreSQL evaluates it once, before the first row changes. */
  private get owned() {
    return this.serving === undefined ? undefined : sql`(SELECT bosun_assert_serving(${this.serving}))`;
  }

  readonly deletions = {
    lookup: async (account: string, thread: string) => (await this.hot.deletion.execute({ account, thread }))[0],

    install: async (account: string, device: string, raw: unknown, text: string): Promise<DeletionAdmission> => {
      const submitted = verifyDeletionSender(account, device, raw, text);
      return this.db.transaction(async tx => {
        await lockAccountStorage(tx, account);
        const { marker, digest } = verifyThreadDeleted(submitted, { list: await deletionList(tx, account) });
        const { thread } = marker;
        const prior = await deletionRow(tx, account, thread);
        if (prior) {
          requireDeletionDigest(prior, digest);
          return { row: prior, inserted: false };
        }
        verifyDeletionHead(marker, await genesisGrant(tx, account, thread), await recordHead(tx, account, thread));
        verifyDeletionRecord(marker, await recordHashAt(tx, account, thread, marker.head.epoch, marker.head.seq));
        const position = deletionPosition(await deletionTip(tx, account));
        const row = { account, position, thread, digest, marker: text, state: "pending" as const };
        await tx.insert(threadDeletionJournal).values(row);
        await pgOperation(tx, fenceThreadObjects(account, thread));
        return { row, inserted: true };
      });
    },

    status: (account: string, device: string, raw: unknown) => {
      const query = parseThreadDeleteStatus(raw);
      return this.db.transaction(async tx => {
        await lockAccount(tx, account);
        const row = await deletionRow(tx, account, query.thread);
        return resolveDeletionStatus(await deletionList(tx, account), device, query, row,
          row ? undefined : await genesisGrant(tx, account, query.thread));
      });
    },

    page: (account: string, raw: unknown) => {
      const query = parseThreadDeletions(raw);
      return this.db.transaction(async tx => {
        await lockAccount(tx, account);
        const head = await deletionTip(tx, account);
        const rows = await tx.select().from(threadDeletionJournal).where(and(
          eq(threadDeletionJournal.account, account), gt(threadDeletionJournal.position, query.after),
        )).orderBy(asc(threadDeletionJournal.position)).limit(THREAD_DELETION_PAGE_ROWS);
        return deletionPage(query, head, rows);
      });
    },
  };

  readonly metadata = {
    head: (account: string, thread: string) => metaHead(this.db, account, thread),

    checkpoint: async (account: string, thread: string) => {
      const [row] = await this.hot.checkpoint.execute({ account, thread });
      return row && parseMetaCheckpoint(JSON.parse(row.frame));
    },

    matches: async (account: string, thread: string, cursor: MetaStreamCursor) => {
      const base = await metaBase(this.db, account, thread);
      if (cursor.seq <= base.seq) return equalMetaCursor(cursor, base);
      const [row] = await this.db.select({ seq: metaStream.seq }).from(metaStream)
        .where(and(metaScope(account, thread), eq(metaStream.seq, cursor.seq), eq(metaStream.hash, cursor.hash))).limit(1);
      return !!row;
    },

    page: (account: string, thread: string, after: number) => this.db.select({
      seq: metaStream.seq, hash: metaStream.hash, digest: metaStream.digest, envelope: meta.envelope,
    }).from(metaStream).innerJoin(meta, eq(meta.n, metaStream.rowId))
      .where(and(metaScope(account, thread), gt(metaStream.seq, after))).orderBy(asc(metaStream.seq)).limit(META_PAGE_ROWS),

    receipt: async (account: string, thread: string, digest: string) => {
      const [row] = await this.db.select({ seq: metaStream.seq, hash: metaStream.hash }).from(metaStream)
        .where(and(metaScope(account, thread), eq(metaStream.digest, digest))).orderBy(asc(metaStream.seq)).limit(1);
      return row;
    },
  };

  async setLastSeen(account: string, device: string, at: number) {
    // One statement instead of a transaction, because each connection does this at least once.
    await this.db.execute(sql`INSERT INTO relay_presence (account, device, last_seen)
      SELECT ${account}, ${device}, ${at}::bigint WHERE ${this.owned ?? sql`true`}
      ON CONFLICT (account, device) DO UPDATE SET last_seen = greatest(relay_presence.last_seen, excluded.last_seen)`);
  }

  async lastSeen(account: string) {
    const rows = await this.db.select({ device: relayPresence.device, lastSeen: relayPresence.lastSeen })
      .from(relayPresence).where(eq(relayPresence.account, account));
    return new Map(rows.map(row => [row.device, row.lastSeen]));
  }

  async pairBurned(rv: string, now: number) {
    const [row] = await this.db.select({ rv: pairBurns.rv }).from(pairBurns)
      .where(and(eq(pairBurns.rv, rv), gt(pairBurns.until, now))).limit(1);
    return !!row;
  }

  async burnPair(rv: string, until: number) {
    await this.db.transaction(tx => tx.insert(pairBurns).values({ rv, until }).onConflictDoUpdate({
      target: pairBurns.rv, set: { until },
    }));
  }

  async prunePairBurns(now: number) {
    await this.db.transaction(tx => tx.delete(pairBurns).where(lte(pairBurns.until, now)));
  }

  async head(thread: string, account = "") {
    const [row] = await this.hot.head.execute({ account, thread });
    return row && { ...row, hash: new Uint8Array(row.hash) };
  }

  recordHashAt(thread: string, epoch: number, seq: number, account: string) {
    return recordHashAt(this.db, account, thread, epoch, seq);
  }

  async append(thread: string, epoch: number, seq: number, hash: Uint8Array, writer: string, envelope: string, now: number, account = "") {
    await this.db.transaction(async tx => {
      await lockAccount(tx, account);
      // One statement, because the reader of a streamed reply waits for every round trip. It is separate from the lock:
      // its snapshot must be newer, to see a deletion that committed while this transaction waited.
      const [result] = await tx.execute<{ deleted: boolean; stored: boolean }>(sql`
        WITH deleted AS (
          SELECT 1 FROM ${threadDeletionJournal}
          WHERE ${account} <> '' AND ${threadDeletionJournal.account} = ${account} AND ${threadDeletionJournal.thread} = ${thread}
        ), advanced AS (
          INSERT INTO ${heads} (account, thread, epoch, seq, hash, writer)
          SELECT ${account}, ${thread}, ${epoch}::bigint, ${seq}::bigint, ${hash}::bytea, ${writer}
          WHERE NOT EXISTS (SELECT 1 FROM deleted)
          ON CONFLICT (account, thread) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq, hash = excluded.hash
          WHERE ${heads.writer} = excluded.writer AND (${heads.epoch}, ${heads.seq}) < (excluded.epoch, excluded.seq)
          RETURNING 1
        ), stored AS (
          INSERT INTO ${records} (account, thread, epoch, seq, hash, envelope, received_at)
          SELECT ${account}, ${thread}, ${epoch}::bigint, ${seq}::bigint, ${hash}::bytea, ${envelope}, ${now}::bigint FROM advanced
          RETURNING 1
        )
        SELECT EXISTS (SELECT 1 FROM deleted) AS deleted, EXISTS (SELECT 1 FROM stored) AS stored`);
      if (result?.deleted) throw new ProtocolError("thread_deleted", "Thread is terminal");
      if (!result?.stored) throw new Error("relay record head changed");
    });
  }

  page(thread: string, epoch: number, after: number, limit: number, account = "") {
    return this.db.select({ seq: records.seq, envelope: records.envelope }).from(records)
      .where(and(eq(records.account, account), eq(records.thread, thread), eq(records.epoch, epoch), gt(records.seq, after)))
      .orderBy(asc(records.seq)).limit(limit);
  }

  async enqueue(account: string, id: string, recipient: string, sender: string, envelope: string, now: number, ttlMs: number): Promise<{ result: EnqueueResult; n?: number }> {
    if (account) {
      // Almost every command is new and fits. One statement stores it, because a person waits for it. The unique key
      // refuses a duplicate. The transaction below finds out why nothing was stored.
      const [created] = await this.db.execute<{ n: number }>(sql`
        INSERT INTO ${mailbox} (account, id, recipient, sender, envelope, created_at, expires_at)
        SELECT ${account}, ${id}, ${recipient}, ${sender}, ${envelope}, ${now}::bigint, ${now + ttlMs}::bigint
        WHERE ${this.owned ?? sql`true`}
          AND (SELECT count(*) < ${MAILBOX_MAX_COUNT} AND ${mailboxBytes} + ${Buffer.byteLength(envelope)} <= ${MAILBOX_MAX_BYTES}
          FROM ${mailbox} WHERE ${undelivered(account, recipient, now)})
        ON CONFLICT DO NOTHING RETURNING n`);
      if (created) return { result: "queued", n: Number(created.n) };
    }
    return this.db.transaction(async tx => {
      await lockAccount(tx, account);
      const sameId = and(eq(mailbox.account, account), eq(mailbox.id, id),
        account ? and(eq(mailbox.recipient, recipient), eq(mailbox.sender, sender)) : undefined);
      const [usage] = await tx.select({
        revoked: sql<boolean | null>`(SELECT ${mailbox.revokedAt} IS NOT NULL FROM ${mailbox} WHERE ${sameId} LIMIT 1)`,
        count: sql<number>`count(*)`.mapWith(Number),
        bytes: mailboxBytes.mapWith(Number),
      }).from(mailbox).where(undelivered(account, recipient, now));
      if (usage!.revoked !== null) return { result: usage!.revoked ? "revoked" : "duplicate" };
      if (usage!.count >= MAILBOX_MAX_COUNT || usage!.bytes + Buffer.byteLength(envelope) > MAILBOX_MAX_BYTES) {
        return { result: "mailbox_full" };
      }
      const [created] = await tx.insert(mailbox).values({ account, id, recipient, sender, envelope, createdAt: now, expiresAt: now + ttlMs })
        .returning({ n: mailbox.n });
      return { result: "queued", n: created!.n };
    });
  }

  pending(recipient: string, now: number, account = "", afterN = 0, limit = -1) {
    if (limit >= 0) return this.hot.pending.execute({ account, id: recipient, after: afterN, now, limit });
    return this.db.select({ n: mailbox.n, id: mailbox.id, sender: mailbox.sender, envelope: mailbox.envelope })
      .from(mailbox).where(and(eq(mailbox.account, account), eq(mailbox.recipient, recipient), gt(mailbox.n, afterN),
        isNull(mailbox.ackedAt), isNull(mailbox.revokedAt), gt(mailbox.expiresAt, now))).orderBy(asc(mailbox.n));
  }

  async markDelivered(rows: readonly number[], now: number) {
    if (!rows.length) return new Set<number>();
    const delivered = await this.db.update(mailbox).set({ deliveredAt: sql`coalesce(${mailbox.deliveredAt}, ${now})` })
      .where(and(inArray(mailbox.n, rows), isNull(mailbox.revokedAt), isNull(mailbox.ackedAt), gt(mailbox.expiresAt, now), this.owned))
      .returning({ n: mailbox.n });
    return new Set(delivered.map(row => row.n));
  }

  async ack(account: string, id: string, recipient: string, sender: string | null, now: number) {
    const [row] = await this.db.update(mailbox).set({ ackedAt: now, envelope: "" })
      .where(and(eq(mailbox.account, account), eq(mailbox.id, id), eq(mailbox.recipient, recipient),
        sender === null ? undefined : eq(mailbox.sender, sender), isNull(mailbox.ackedAt), isNull(mailbox.revokedAt),
        isNotNull(mailbox.deliveredAt), this.owned)).returning({ n: mailbox.n });
    return !!row;
  }

  revoke(account: string, id: string, sender: string, recipient: string | null, now: number, ttlMs: number) {
    return this.db.transaction(async tx => {
      const [row] = await tx.select({ n: mailbox.n, deliveredAt: mailbox.deliveredAt, revokedAt: mailbox.revokedAt }).from(mailbox)
        .where(and(eq(mailbox.account, account), eq(mailbox.id, id), eq(mailbox.sender, sender),
          recipient === null ? undefined : eq(mailbox.recipient, recipient))).orderBy(asc(mailbox.n)).limit(1).for("update");
      if (!row) return "not_found" as const;
      if (row.revokedAt !== null) return "revoked" as const;
      if (row.deliveredAt !== null) return "already_delivered" as const;
      await tx.update(mailbox).set({ revokedAt: now, envelope: "", expiresAt: sql`greatest(${mailbox.expiresAt}, ${now + ttlMs})` })
        .where(eq(mailbox.n, row.n));
      return "revoked" as const;
    });
  }

  expireDevice(account: string, device: string, now: number) {
    return this.db.transaction(tx => expireDevice(tx, account, device, now));
  }

  async expired(now: number) {
    // In a transaction, because only the API that serves can tell the senders.
    const rows = await this.db.transaction(tx => tx.delete(mailbox).where(lte(mailbox.expiresAt, now)).returning({
      account: mailbox.account, id: mailbox.id, sender: mailbox.sender, recipient: mailbox.recipient,
      ackedAt: mailbox.ackedAt, revokedAt: mailbox.revokedAt,
    }));
    return rows.filter(row => row.ackedAt === null && row.revokedAt === null)
      .map(({ account, id, sender, recipient }) => ({ account, id, sender, recipient }));
  }

  addMeta(thread: string, envelope: string, now: number, account: string | null, digest = metaEnvelopeDigest(encoder.encode(envelope)), limits: MetaTailLimits = META_LIMITS) {
    return this.db.transaction(async tx => {
      if (account) {
        await lockAccount(tx, account);
        await requireLiveThread(tx, account, thread);
        if (!await pgOperation(tx, chargeMetaTail(account, thread, encoder.encode(envelope).length, limits))) return "quota" as const;
      }
      const [row] = await tx.insert(meta).values({ thread, envelope, receivedAt: now, account }).returning({ n: meta.n });
      if (!account) return undefined;
      const next = extendMetaCursor(account, thread, await metaHead(tx, account, thread), digest);
      await tx.insert(metaStream).values({ account, thread, ...next, digest, rowId: row!.n });
      return next;
    });
  }

  async recordKey(account: string, thread: string, epoch: number, seq: number) {
    const [row] = await this.db.select({ key: sql<string>`${records.envelope}::jsonb ->> 'key'` }).from(records)
      .where(and(eq(records.account, account), eq(records.thread, thread), eq(records.epoch, epoch), eq(records.seq, seq))).limit(1);
    return row?.key;
  }

  async wasThreadKeyApplied(account: string, thread: string, recipient: string, key: string, beforeEpoch: number) {
    const [row] = await this.db.select({ seq: records.seq }).from(grants).innerJoin(records, and(
      eq(records.account, grants.account), eq(records.thread, grants.scope), eq(records.seq, 1),
      sql`${records.epoch} = (${grants.envelope}::jsonb ->> 'fromEpoch')::bigint`,
    )).where(and(eq(grants.account, account), eq(grants.scope, thread), eq(grants.recipient, recipient), eq(grants.key, key),
      lt(records.epoch, beforeEpoch), sql`${records.envelope}::jsonb ->> 'key' = ${grants.key}`)).limit(1);
    return !!row;
  }

  async metaFor(thread: string, account: string | null = null) {
    const rows = await this.db.select({ envelope: meta.envelope }).from(meta)
      .where(and(eq(meta.thread, thread), account === null ? isNull(meta.account) : eq(meta.account, account))).orderBy(asc(meta.n));
    return rows.map(row => row.envelope);
  }

  devEntries(account: string, after = 0, limit = -1) {
    const query = this.db.select({ seq: devlist.seq, envelope: devlist.envelope }).from(devlist)
      .where(and(eq(devlist.account, account), gt(devlist.seq, after))).orderBy(asc(devlist.seq));
    return limit < 0 ? query : query.limit(limit);
  }

  async devHead(account: string) {
    const [row] = await this.db.select({ seq: devlist.seq, hash: devlist.hash }).from(devlist)
      .where(eq(devlist.account, account)).orderBy(desc(devlist.seq)).limit(1);
    return row ?? null;
  }

  async devEntry(account: string, seq: number) {
    const [row] = await this.db.select({ seq: devlist.seq, hash: devlist.hash, envelope: devlist.envelope }).from(devlist)
      .where(and(eq(devlist.account, account), eq(devlist.seq, seq))).limit(1);
    return row ?? null;
  }

  async devAppend(account: string, seq: number, hash: Uint8Array, envelope: string, now: number) {
    await this.devAppendAndExpire(account, seq, hash, envelope, now);
  }

  devAppendAndExpire(account: string, seq: number, hash: Uint8Array, envelope: string, now: number, revoked?: string | null) {
    return this.db.transaction(async tx => {
      await lockAccount(tx, account);
      await tx.insert(devlist).values({ account, seq, hash, envelope, receivedAt: now });
      return revoked ? expireDevice(tx, account, revoked, now) : [];
    });
  }

  async recoveryCheckpoints(): Promise<RecoveryCheckpoint[]> {
    return this.db.select(rotationFields).from(devlist).where(gt(devlist.recoveryGeneration, 0));
  }

  async recoveryAborts(): Promise<RecoveryAbort[]> {
    return this.db.select({
      account: recoveryRotationAborts.account, seq: recoveryRotationAborts.seq, hash: recoveryRotationAborts.hash,
    }).from(recoveryRotationAborts);
  }

  async isRecoveryAborted(account: string, seq: number, hash: Uint8Array): Promise<boolean> {
    const [row] = await this.db.select({ seq: recoveryRotationAborts.seq }).from(recoveryRotationAborts)
      .where(and(
        eq(recoveryRotationAborts.account, account),
        eq(recoveryRotationAborts.seq, seq),
        eq(recoveryRotationAborts.hash, hash),
      )).limit(1);
    return !!row;
  }

  recoveryAppend(write: RecoveryWrite, witness: WitnessRecovery): Promise<RecoveryCommit> {
    return this.db.transaction(async tx => {
      const { account, generation, seq, prev, hash, envelope, now } = write;
      await lockAccount(tx, account);
      const [aborted] = await tx.select({ seq: recoveryRotationAborts.seq }).from(recoveryRotationAborts)
        .where(and(
          eq(recoveryRotationAborts.account, account),
          eq(recoveryRotationAborts.seq, seq),
          eq(recoveryRotationAborts.hash, hash),
        )).limit(1);
      if (aborted) return "aborted";
      const [enabled] = await tx.select({ account: relayAccounts.accountId }).from(relayAccounts)
        .where(and(eq(relayAccounts.accountId, account), eq(relayAccounts.disabled, 0))).limit(1);
      if (!enabled) return "disabled";
      const [head] = await tx.select({ seq: devlist.seq, hash: devlist.hash }).from(devlist)
        .where(eq(devlist.account, account)).orderBy(desc(devlist.seq)).limit(1);
      const previous = await recoveryCheckpoint(tx, account);
      if (!head || seq !== head.seq + 1 || !matchesPreviousHash(prev, head.hash) || generation !== (previous?.generation ?? 0) + 1) {
        return "seq_conflict";
      }
      await tx.insert(devlist).values({ account, seq, hash, envelope, receivedAt: now, recoveryGeneration: generation });
      witness({ account, generation, seq, hash }, previous);
      return "stored";
    });
  }

  recoveryAbort(write: RecoveryAbortWrite, witness: WitnessRecoveryAbort): Promise<RecoveryAbortOutcome> {
    return this.db.transaction(async tx => {
      const { account, seq, hash, envelope, now } = write;
      await lockAccount(tx, account);
      const [prior] = await tx.select({ seq: devlist.seq, hash: devlist.hash, envelope: devlist.envelope }).from(devlist)
        .where(and(eq(devlist.account, account), eq(devlist.seq, seq))).limit(1);
      if (prior && matchesPreviousHash(prior.hash, hash) && canonicalize(JSON.parse(prior.envelope)) === envelope) {
        return { result: "applied", head: { seq, hash: b64u(hash) } };
      }
      const [fenced] = await tx.select({ seq: recoveryRotationAborts.seq }).from(recoveryRotationAborts)
        .where(and(
          eq(recoveryRotationAborts.account, account),
          eq(recoveryRotationAborts.seq, seq),
          eq(recoveryRotationAborts.hash, hash),
        )).limit(1);
      if (fenced) return { result: "never_applies" };
      await tx.insert(recoveryRotationAborts).values({ account, seq, hash, abortedAt: now });
      witness({ account, seq, hash });
      return { result: "never_applies" };
    });
  }

  async discSeq(account: string, author: string) {
    const [row] = await this.db.select({ seq: discovery.seq }).from(discovery)
      .where(and(eq(discovery.account, account), eq(discovery.author, author))).limit(1);
    return row?.seq ?? 0;
  }

  async discPut(account: string, author: string, seq: number, envelope: string, now: number) {
    const [row] = await this.db.transaction(tx => tx.insert(discovery).values({ account, author, seq, envelope, receivedAt: now }).onConflictDoUpdate({
      target: [discovery.account, discovery.author], set: { seq, envelope, receivedAt: now },
      setWhere: sql`${discovery.seq} < excluded.seq`,
    }).returning({ seq: discovery.seq }));
    return !!row;
  }

  discAll(account: string, after = "", limit = -1) {
    // SQLite and existing cursors use bytewise ordering of the ASCII device ids.
    const orderedAuthor = sql`${discovery.author} COLLATE "C"`;
    const query = this.db.select({ author: discovery.author, envelope: discovery.envelope }).from(discovery)
      .where(and(eq(discovery.account, account), gt(orderedAuthor, after))).orderBy(asc(orderedAuthor));
    return limit < 0 ? query : query.limit(limit);
  }

  async threadGrantWriter(account: string, thread: string) {
    const [row] = await this.hot.writer.execute({ account, thread });
    return row?.writer;
  }

  async hasThreadGrant(account: string, thread: string, recipient?: string) {
    const [row] = await this.db.select({ n: grants.n }).from(grants).where(and(
      eq(grants.scope, thread), eq(grants.account, account), recipient === undefined ? undefined : eq(grants.recipient, recipient),
    )).limit(1);
    return !!row;
  }

  genesisGrant(account: string, thread: string) {
    return genesisGrant(this.db, account, thread);
  }

  async accountGrantRecipients(account: string, key: string) {
    const rows = await this.db.selectDistinct({ recipient: grants.recipient }).from(grants)
      .where(and(eq(grants.scope, account), eq(grants.key, key), eq(grants.account, account)));
    return new Set(rows.map(row => row.recipient));
  }

  grantWithCommit(
    account: string, scope: string, key: string, recipient: string, author: string, envelope: string, now: number,
    commit?: string, pin?: { writer: string | undefined; tnonce: string | undefined; commit: string },
    recoveryGeneration?: number,
  ) {
    return this.db.transaction(async tx => {
      await lockAccount(tx, account);
      await requireLiveThread(tx, account, scope);
      if (recipient === account && (recoveryGeneration ?? 0) !== ((await recoveryCheckpoint(tx, account))?.generation ?? 0)) {
        return "stale_recovery_generation" as const;
      }
      if (commit !== undefined) {
        const [row] = await tx.insert(keyCommits).values({ scope, key, commitHash: commit })
          .onConflictDoUpdate({ target: [keyCommits.scope, keyCommits.key], set: { commitHash: sql`${keyCommits.commitHash}` } })
          .returning({ commit: keyCommits.commitHash });
        if (row?.commit !== commit) return "key_conflict" as const;
      }
      const [row] = await tx.insert(grants).values({
        account, scope, key, recipient, author, envelope, receivedAt: now, recoveryGeneration: recoveryGeneration ?? 0,
      })
        .onConflictDoNothing().returning({ n: grants.n });
      if (row) return "stored" as const;
      if (pin) {
        const priorPin = await genesisGrant(tx, account, scope);
        if (!priorPin) return "key_conflict" as const;
        const prior = parseGrantEnv(JSON.parse(priorPin));
        if (prior.writer !== pin.writer || prior.tnonce !== pin.tnonce || prior.commit !== pin.commit) return "key_conflict" as const;
      }
      return "duplicate" as const;
    });
  }

  grantsFor(recipient: string, opts: { account?: string; scope?: string; after?: number; limit?: number } = {}) {
    const { account, scope, after = 0, limit = -1 } = opts;
    const query = this.db.select({ n: grants.n, envelope: grants.envelope, account: grants.account }).from(grants)
      .where(and(eq(grants.recipient, recipient), gt(grants.n, after),
        account === undefined ? undefined : eq(grants.account, account), scope === undefined ? undefined : eq(grants.scope, scope),
        notExists(this.db.select({ position: threadDeletionJournal.position }).from(threadDeletionJournal).where(and(
          eq(threadDeletionJournal.account, grants.account), eq(threadDeletionJournal.thread, grants.scope),
        )))))
      .orderBy(asc(grants.n));
    return limit < 0 ? query : query.limit(limit);
  }
}
