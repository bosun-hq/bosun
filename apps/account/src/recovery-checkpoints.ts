import { Database } from "bun:sqlite";
// Bun.file does not provide no-replace creation or ownership and permission checks.
import { closeSync, lstatSync, openSync } from "node:fs";
import { DeviceList, entryHash } from "@bosun/identity";
import { matchesPreviousHash } from "@bosun/crypto";
import { b64u, fromB64u } from "@bosun/protocol";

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
}

const fields = "account, seq, generation, hash";
const abortFields = "account, seq, hash";
const same = (left: RecoveryCheckpoint, right: RecoveryCheckpoint) => left.account === right.account &&
  left.seq === right.seq && left.generation === right.generation && matchesPreviousHash(left.hash, right.hash);
const abortKey = (row: RecoveryAbort) => `${row.account}:${row.seq}:${b64u(row.hash)}`;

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
    db.run("PRAGMA busy_timeout = 1000");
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
 * failure, the witness may be ahead of the account database and serving must stop pending repair. */
export class RotationPersistence {
  private ledger?: RecoveryCheckpointLedger;
  private verified = false;

  constructor(private readonly store: RotationStore, private readonly path?: string) {}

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
      const key = (row: RecoveryCheckpoint) => `${row.account}:${row.generation}`;
      const expected = new Map(ledger?.checkpoints().map(row => [key(row), row]));
      if (expected.size !== stored.length || stored.some(row => {
        const anchor = expected.get(key(row));
        return !anchor || !same(row, anchor);
      })) throw new Error("Recovery witness disagrees with the account database");
      const expectedAborts = new Set(ledger?.aborts().map(abortKey));
      if (expectedAborts.size !== storedAborts.length || storedAborts.some(row => !expectedAborts.has(abortKey(row)))) {
        throw new Error("Recovery witness disagrees with the account database");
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

  async commit(
    entry: { account: string; generation: number; seq: number; prev: string },
    hash: Uint8Array, envelope: string, now: number,
  ): Promise<RecoveryCommit> {
    const ledger = this.ledger;
    if (!this.verified || !ledger) throw new Error("Recovery witness is unavailable");
    try {
      return await this.store.recoveryAppend({
        account: entry.account, generation: entry.generation, seq: entry.seq, prev: fromB64u(entry.prev), hash, envelope, now,
      }, (next, previous) => ledger.append(next, previous));
    } catch (error) {
      this.verified = false;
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
      this.verified = false;
      throw error;
    }
  }

  close(): void {
    this.verified = false;
    this.ledger?.close();
    delete this.ledger;
  }
}
