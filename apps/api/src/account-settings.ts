// §6.1 storage for an authenticated device socket and its verified device list.
import type { Database } from "bun:sqlite";
import { DeviceList } from "@bosun/identity";
import {
  requireAccountSettingsWriteKey, verifyAccountSetting, type AccountSettingEnvelope,
} from "@bosun/identity/account-settings";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import { and, count, desc, eq, gt, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { accountSettings, accountSettingsHeads } from "./pg-settings-schema.ts";

const MAX_ROWS = 4096;
const PAGE_SIZE = 64;

interface AccountSession {
  readonly account: string;
  readonly device: string;
}

interface StoredRow { cursor: number; rev: number; key: string; envelope: string }
type Stored = { status: "stored" | "duplicate"; cursor: string; text: string; envelope: AccountSettingEnvelope };

function encodeCursor(cursor: number): string {
  const data = new Uint8Array(8);
  new DataView(data.buffer).setBigUint64(0, BigInt(cursor));
  return b64u(data);
}

function decodeCursor(raw: unknown): number {
  if (raw === undefined) return 0;
  if (typeof raw === "string" && raw.length === 11) {
    try {
      const data = fromB64u(raw);
      const n = Number(new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(0));
      if (Number.isSafeInteger(n) && n > 0) return n;
    } catch { /* malformed cursor */ }
  }
  throw new ProtocolError("invalid", "invalid account settings cursor");
}

export class AccountSettingsRelay {
  constructor(
    private readonly db: Database,
    private readonly listOf: (account: string) => DeviceList,
  ) {
    // Keep the existing table layout. Rotate by deriving a new slot, never by rewriting an old-key row.
    db.transaction(() => {
      db.run(`CREATE TABLE IF NOT EXISTS account_settings (
        account TEXT NOT NULL, key TEXT NOT NULL, slot TEXT NOT NULL, author TEXT NOT NULL,
        rev INTEGER NOT NULL, cursor INTEGER NOT NULL, envelope TEXT NOT NULL,
        PRIMARY KEY (account, key, slot, author), UNIQUE (account, cursor))`);
      db.run(`CREATE INDEX IF NOT EXISTS account_settings_by_slot ON account_settings (account, slot, author)`);
      db.run(`CREATE TABLE IF NOT EXISTS account_settings_heads (
        account TEXT PRIMARY KEY, cursor INTEGER NOT NULL)`);
    }).immediate();
  }

  /** The session is supplied by relay authentication, never by the request body. */
  append(session: AccountSession, text: string): Stored {
    return this.db.transaction(() => {
      const envelope = checkedEnvelope(this.listOf(session.account), session, text);

      const { key, slot, author, rev } = envelope;
      const account = session.account;
      const row = this.db.query<StoredRow, [string, string, string]>(`
        SELECT cursor, rev, key, envelope FROM account_settings WHERE account = ? AND slot = ? AND author = ?
        ORDER BY rev DESC, cursor DESC LIMIT 1
      `).get(account, slot, author);
      const duplicate = duplicateEnvelope(row, envelope, text);
      if (duplicate) return duplicate;
      if (!row && this.db.query<{ count: number }, [string, string]>(
        "SELECT COUNT(*) AS count FROM account_settings WHERE account = ? AND key = ?",
      ).get(account, key)!.count >= MAX_ROWS) {
        throw new ProtocolError("quota", "account settings row limit reached");
      }

      const { cursor } = this.db.query<{ cursor: number }, [string]>(`
        INSERT INTO account_settings_heads (account, cursor) VALUES (?, 1)
        ON CONFLICT(account) DO UPDATE SET cursor = cursor + 1 RETURNING cursor
      `).get(account)!;
      if (!Number.isSafeInteger(cursor)) throw new ProtocolError("quota", "account settings cursor exhausted");
      this.db.query(`
        INSERT INTO account_settings (account, key, slot, author, rev, cursor, envelope) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account, key, slot, author)
        DO UPDATE SET rev = excluded.rev, cursor = excluded.cursor, envelope = excluded.envelope
      `).run(account, key, slot, author, rev, cursor, text);
      return { status: "stored" as const, cursor: encodeCursor(cursor), text, envelope };
    }).immediate();
  }

  /** Exclusive catch-up. An updated row moves to a new cursor and can also be delivered live after append commits. */
  page(session: AccountSession, after?: unknown, limit = PAGE_SIZE) {
    authorize(this.listOf(session.account), session);
    const cursor = pageCursor(after, limit);
    const rows = this.db.query<Pick<StoredRow, "cursor" | "envelope">, [string, number, number]>(`
      SELECT cursor, envelope FROM account_settings
      WHERE account = ? AND cursor > ? ORDER BY cursor LIMIT ?
    `).all(session.account, cursor, limit + 1);
    return describePage(rows, cursor, limit);
  }
}

function authorize(list: DeviceList, session: AccountSession): void {
  if (list.account !== session.account) throw new ProtocolError("wrong_account", "device list is outside the socket account");
  list.requireOpen();
  list.requireActive(session.device);
}

function checkedEnvelope(list: DeviceList, session: AccountSession, text: string): AccountSettingEnvelope {
  authorize(list, session);
  const envelope = verifyAccountSetting(list, text);
  if (envelope.author !== session.device) throw new ProtocolError("wrong_author", "settings author is outside the socket identity");
  if (envelope.key !== requireAccountSettingsWriteKey(list)) {
    throw new ProtocolError("stale_key", "account settings writes need the current key");
  }
  return envelope;
}

function duplicateEnvelope(row: StoredRow | undefined | null, envelope: AccountSettingEnvelope, text: string): Stored | undefined {
  if (!row) return;
  if (envelope.rev < row.rev) throw new ProtocolError("stale", "account setting revision moved backwards");
  if (row.key !== envelope.key) throw new ProtocolError("conflict", "account setting slot belongs to an older key");
  if (envelope.rev === row.rev) {
    if (row.envelope !== text) throw new ProtocolError("conflict", "different account settings at the same revision");
    return { status: "duplicate", cursor: encodeCursor(row.cursor), text, envelope };
  }
}

function pageCursor(after: unknown, limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_SIZE) throw new RangeError("invalid settings page size");
  return decodeCursor(after);
}

function describePage(rows: Pick<StoredRow, "cursor" | "envelope">[], cursor: number, limit: number) {
  const delivered = rows.slice(0, limit);
  return {
    rows: delivered.map(row => ({ cursor: encodeCursor(row.cursor), envelope: row.envelope })),
    next: delivered.length ? encodeCursor(delivered.at(-1)!.cursor) : cursor ? encodeCursor(cursor) : null,
    more: rows.length > limit,
  };
}

type PgTransaction = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];

async function lockAndLoadList(tx: PgTransaction, account: string): Promise<DeviceList> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bosun:account:' || ${account}::text, 0))`);
  const list = new DeviceList(account);
  const rows = await tx.execute<{ envelope: string }>(
    sql`SELECT envelope FROM devlist WHERE account = ${account} ORDER BY seq`,
  );
  for (const row of rows) list.append(JSON.parse(row.envelope));
  return list;
}

export class PgAccountSettingsRelay {
  constructor(private readonly db: BunSQLDatabase) {}

  append(session: AccountSession, text: string): Promise<Stored> {
    return this.db.transaction(async tx => {
      const { account } = session;
      const envelope = checkedEnvelope(await lockAndLoadList(tx, account), session, text);
      const { key, slot, author, rev } = envelope;
      const [row] = await tx.select().from(accountSettings).where(and(
        eq(accountSettings.account, account), eq(accountSettings.slot, slot), eq(accountSettings.author, author),
      )).orderBy(desc(accountSettings.rev), desc(accountSettings.cursor)).limit(1);
      const duplicate = duplicateEnvelope(row, envelope, text);
      if (duplicate) return duplicate;
      if (!row) {
        const [usage] = await tx.select({ value: count() }).from(accountSettings)
          .where(and(eq(accountSettings.account, account), eq(accountSettings.key, key)));
        if (usage!.value >= MAX_ROWS) throw new ProtocolError("quota", "account settings row limit reached");
      }
      const [head] = await tx.insert(accountSettingsHeads).values({ account, cursor: 1 })
        .onConflictDoUpdate({
          target: accountSettingsHeads.account,
          set: { cursor: sql`${accountSettingsHeads.cursor} + 1` },
        }).returning({ cursor: accountSettingsHeads.cursor });
      const cursor = head!.cursor;
      if (!Number.isSafeInteger(cursor)) throw new ProtocolError("quota", "account settings cursor exhausted");
      await tx.insert(accountSettings).values({ account, key, slot, author, rev, cursor, envelope: text })
        .onConflictDoUpdate({
          target: [accountSettings.account, accountSettings.key, accountSettings.slot, accountSettings.author],
          set: { rev, cursor, envelope: text },
        });
      return { status: "stored", cursor: encodeCursor(cursor), text, envelope };
    });
  }

  page(session: AccountSession, after?: unknown, limit = PAGE_SIZE) {
    return this.db.transaction(async tx => {
      authorize(await lockAndLoadList(tx, session.account), session);
      const cursor = pageCursor(after, limit);
      const rows = await tx.select({ cursor: accountSettings.cursor, envelope: accountSettings.envelope })
        .from(accountSettings).where(and(eq(accountSettings.account, session.account), gt(accountSettings.cursor, cursor)))
        .orderBy(accountSettings.cursor).limit(limit + 1);
      return describePage(rows, cursor, limit);
    });
  }
}
