import { Database } from "bun:sqlite";
// Bun.file does not provide no-replace creation or ownership and permission checks.
import { closeSync, lstatSync, openSync } from "node:fs";
import { DeviceList, entryHash } from "@bosun/identity";
import { matchesPreviousHash } from "@bosun/crypto";
import { b64u, fromB64u } from "@bosun/protocol";
import { sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";

const APPLICATION_ID = 0x42524331;
const ABORT_TABLE_SQL = `CREATE TABLE IF NOT EXISTS recovery_rotation_aborts (
  account TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq > 1),
  hash BLOB NOT NULL CHECK(length(hash) = 32),
  PRIMARY KEY (account, seq, hash)
)`;

export interface RecoveryCheckpoint {
  account: string;
  seq: number;
  generation: number;
  hash: Uint8Array;
}

export interface RecoveryAbort {
  account: string;
  seq: number;
  hash: Uint8Array;
}

export interface RecoveryWrite extends RecoveryCheckpoint {
  prev: Uint8Array;
  envelope: string;
  now: number;
}

export interface RecoveryAbortWrite extends RecoveryAbort {
  envelope: string;
  now: number;
}

export type RecoveryCommit = "stored" | "seq_conflict" | "disabled" | "aborted";
export type RecoveryAbortOutcome =
  | { result: "applied"; head: { seq: number; hash: string } }
  | { result: "never_applies" };
export type WitnessRecovery = (next: RecoveryCheckpoint, previous: RecoveryCheckpoint | null) => void;
export type WitnessRecoveryAbort = (abort: RecoveryAbort) => void;

type Awaitable<T> = T | Promise<T>;
interface RotationStore {
  recoveryCheckpoints(): Awaitable<RecoveryCheckpoint[]>;
  recoveryAborts(): Awaitable<RecoveryAbort[]>;
  recoveryAppend(write: RecoveryWrite, witness: WitnessRecovery): Awaitable<RecoveryCommit>;
  recoveryAbort(write: RecoveryAbortWrite, witness: WitnessRecoveryAbort): Awaitable<RecoveryAbortOutcome>;
  devEntries(account: string): Awaitable<Iterable<{ envelope: string }>>;
  devEntry(account: string, seq: number): Awaitable<{ seq: number; hash: Uint8Array; envelope: string } | null>;
  db: unknown;
}

const fields = "account, seq, generation, hash";
const abortFields = "account, seq, hash";
const same = (left: RecoveryCheckpoint, right: RecoveryCheckpoint) => left.account === right.account &&
  left.seq === right.seq && left.generation === right.generation && matchesPreviousHash(left.hash, right.hash);
const abortKey = (row: RecoveryAbort) => `${row.account}:${row.seq}:${b64u(row.hash)}`;
const checkpointKey = (row: RecoveryCheckpoint) => `${row.account}:${row.generation}:${row.seq}:${b64u(row.hash)}`;

/** The accounts for which the database and the witness do not hold the same rows. */
function disagreements(
  stored: RecoveryCheckpoint[], witnessed: RecoveryCheckpoint[], storedAborts: RecoveryAbort[], witnessedAborts: RecoveryAbort[],
): Set<string> {
  const accounts = new Set<string>();
  const compare = <T extends { account: string }>(left: T[], right: T[], key: (row: T) => string) => {
    const [a, b] = [new Set(left.map(key)), new Set(right.map(key))];
    for (const row of left) if (!b.has(key(row))) accounts.add(row.account);
    for (const row of right) if (!a.has(key(row))) accounts.add(row.account);
  };
  compare(stored, witnessed, checkpointKey);
  compare(storedAborts, witnessedAborts, abortKey);
  return accounts;
}

export function initializeRecoveryCheckpointLedger(path: string): void {
  // Provision a new ledger explicitly. Normal startup cannot recreate a lost witness.
  closeSync(openSync(path, "wx", 0o600));
  using db = openLedger(path);
  db.transaction(() => {
    db.run(`PRAGMA application_id = ${APPLICATION_ID}`);
    db.run(`CREATE TABLE recovery_checkpoints (
      account TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq > 1),
      generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 64),
      hash BLOB NOT NULL CHECK(length(hash) = 32),
      PRIMARY KEY (account, generation), UNIQUE (account, seq)
    )`);
    db.run(ABORT_TABLE_SQL);
  }).immediate();
}

function openLedger(path: string): Database {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) {
    throw new Error("Recovery witness must be a private file owned by the account service");
  }
  const db = new Database(path, { readwrite: true, create: false });
  try {
    // Replicas on one host can share the file. Each append is short but waits for the disk.
    db.run("PRAGMA busy_timeout = 5000");
    const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = DELETE").get()?.journal_mode;
    if (mode !== "delete") throw new Error("Recovery witness requires a durable rollback journal");
    db.run("PRAGMA synchronous = EXTRA");
    db.run("PRAGMA fullfsync = ON");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

class RecoveryCheckpointLedger {
  private readonly db: Database;

  constructor(path: string) {
    const db = openLedger(path);
    if (db.query<{ application_id: number }, []>("PRAGMA application_id").get()?.application_id !== APPLICATION_ID) {
      db.close();
      throw new Error("Recovery witness has not been provisioned");
    }
    try {
      db.run(ABORT_TABLE_SQL);
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
  }

  checkpoints(): RecoveryCheckpoint[] {
    return this.db.query<RecoveryCheckpoint, []>(`SELECT ${fields} FROM recovery_checkpoints`).all();
  }

  aborts(): RecoveryAbort[] {
    return this.db.query<RecoveryAbort, []>(`SELECT ${abortFields} FROM recovery_rotation_aborts`).all();
  }

  append(next: RecoveryCheckpoint, previous: RecoveryCheckpoint | null): void {
    this.db.transaction(() => {
      const aborted = this.db.query(
        "SELECT 1 FROM recovery_rotation_aborts WHERE account = ? AND seq = ? AND hash = ?",
      ).get(next.account, next.seq, next.hash);
      if (aborted) throw new Error("Recovery witness forbids committing an aborted rotation");
      const last = this.db.query<RecoveryCheckpoint, [string]>(
        `SELECT ${fields} FROM recovery_checkpoints WHERE account = ? ORDER BY generation DESC LIMIT 1`,
      ).get(next.account);
      // A rotation that was witnessed but whose database commit failed can be sent again. It is the same signed entry.
      if (last && same(last, next)) return;
      if (previous ? !last || !same(last, previous) : last !== null) {
        throw new Error("Recovery witness disagrees with the current account checkpoint");
      }
      this.db.run(`INSERT INTO recovery_checkpoints (${fields}) VALUES (?, ?, ?, ?)`,
        [next.account, next.seq, next.generation, next.hash]);
    }).immediate();
  }

  appendAbort(abort: RecoveryAbort): void {
    this.db.transaction(() => {
      const committed = this.db.query(
        "SELECT 1 FROM recovery_checkpoints WHERE account = ? AND seq = ? AND hash = ?",
      ).get(abort.account, abort.seq, abort.hash);
      if (committed) throw new Error("Recovery witness already recorded this rotation checkpoint");
      this.db.run(`INSERT OR IGNORE INTO recovery_rotation_aborts (${abortFields}) VALUES (?, ?, ?)`,
        [abort.account, abort.seq, abort.hash]);
    }).immediate();
  }

  close(): void { this.db.close(); }
}

/** The witness lives outside the account backup. It records the new checkpoint or abort fence while
 * the authoritative account write is still fenced and before that write commits. After an ambiguous
 * failure, the witness may be ahead of the account database. A single process must then stop pending repair. */
export class RotationPersistence {
  private ledger?: RecoveryCheckpointLedger;
  private verified = false;

  /**
   * With `replicated`, other replicas on this host use the same witness file. SQLite's file locks and the account's
   * advisory lock order their writes. A failure then concerns one account only: the witness refuses every other
   * rotation of it until the same one is stored, so this replica keeps serving.
   */
  constructor(private readonly store: RotationStore, private readonly path?: string, private readonly replicated = false) {}

  get configured(): boolean { return !!this.path; }
  get available(): boolean { return this.verified && !!this.ledger; }

  async verify(): Promise<void> {
    if (this.verified) return;
    this.close();
    const stored = await this.store.recoveryCheckpoints();
    const storedAborts = await this.store.recoveryAborts();
    if (!this.path && (stored.length || storedAborts.length)) {
      throw new Error("Rotated accounts require their independent recovery witness");
    }
    const ledger = this.path ? new RecoveryCheckpointLedger(this.path) : undefined;
    try {
      // The two copies are read one after the other, so a rotation on another replica can be in one of them only.
      for (const account of ledger ? disagreements(stored, ledger.checkpoints(), storedAborts, ledger.aborts()) : []) {
        await this.recheck(account, ledger!);
      }
      // Compare stored coordinates to the actual signed chain after a restore. A matching database
      // index or cached hash alone does not establish that the rotation survived intact.
      const byAccount = new Map<string, RecoveryCheckpoint[]>();
      for (const row of stored) {
        const anchors = byAccount.get(row.account);
        if (anchors) anchors.push(row);
        else byAccount.set(row.account, [row]);
      }
      for (const [account, anchors] of byAccount) {
        const entries = Array.from(await this.store.devEntries(account), row => JSON.parse(row.envelope));
        const list = DeviceList.verify(entries, { account });
        for (const anchor of anchors) {
          const entry = list.entries[anchor.seq - 1];
          if (!entry || !("generation" in entry) || entry.generation !== anchor.generation ||
              !matchesPreviousHash(entryHash(entry), anchor.hash)) {
            throw new Error("The verified account list omits a witnessed recovery checkpoint");
          }
        }
      }
      for (const fence of storedAborts) {
        const existing = await this.store.devEntry(fence.account, fence.seq);
        if (existing && matchesPreviousHash(existing.hash, fence.hash)) {
          throw new Error("The verified account list contains an aborted recovery rotation");
        }
      }
    } catch (error) {
      ledger?.close();
      throw error;
    }
    if (ledger) this.ledger = ledger;
    this.verified = true;
  }

  /** Compares one account while its advisory lock keeps every rotation out, also one whose outcome was unknown. */
  private async recheck(account: string, ledger: RecoveryCheckpointLedger): Promise<void> {
    const compare = async () => {
      const mine = <T extends { account: string }>(rows: T[]) => rows.filter(row => row.account === account);
      const [stored, aborts] = [await this.store.recoveryCheckpoints(), await this.store.recoveryAborts()];
      if (disagreements(mine(stored), mine(ledger.checkpoints()), mine(aborts), mine(ledger.aborts())).size) {
        throw new Error("Recovery witness disagrees with the account database");
      }
    };
    const { db } = this.store;
    if (db instanceof Database) return compare();
    await (db as BunSQLDatabase).transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bosun:account:' || ${account}::text, 0))`);
      await compare();
    });
  }

  async commit(
    entry: { account: string; generation: number; seq: number; prev: string },
    hash: Uint8Array, envelope: string, now: number,
  ): Promise<RecoveryCommit> {
    const ledger = this.ledger;
    if (!this.verified || !ledger) throw new Error("Recovery witness is unavailable");
    const { account, generation, seq } = entry;
    let witnessed = false;
    try {
      return await this.store.recoveryAppend({ account, generation, seq, prev: fromB64u(entry.prev), hash, envelope, now },
        (next, previous) => { ledger.append(next, previous); witnessed = true; });
    } catch (error) {
      if (!this.replicated) this.verified = false;
      // The connection can fail after PostgreSQL committed. Once the account lock is free the outcome is final.
      else if (witnessed && await this.recheck(account, ledger).then(() => true, () => false)) return "stored";
      throw error;
    }
  }

  async abort(
    entry: { account: string; seq: number },
    hash: Uint8Array, envelope: string, now: number,
  ): Promise<RecoveryAbortOutcome> {
    const ledger = this.ledger;
    if (!this.verified || !ledger) throw new Error("Recovery witness is unavailable");
    try {
      return await this.store.recoveryAbort({
        account: entry.account, seq: entry.seq, hash, envelope, now,
      }, fence => ledger.appendAbort(fence));
    } catch (error) {
      // Sending the same abort again completes it, because the witness accepts a fence that it already has.
      if (!this.replicated) this.verified = false;
      throw error;
    }
  }

  close(): void {
    this.verified = false;
    this.ledger?.close();
    delete this.ledger;
  }
}
