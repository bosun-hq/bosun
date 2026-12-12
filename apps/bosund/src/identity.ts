// Machine identity on top of @bosun/identity (#108, protocol §11).
//
// - Device keys: `createDevice("machine")`, persisted with `exportDevice` in BOSUN_HOME/machine-key.json (0600).
// - Account and trusted checkpoint: saved together with the verified list during pairing.
// - Device list: verified entry by entry (`DeviceList.append`), persisted in state.db with the fork evidence, so a
//   restart rebuilds the same list and a fork freeze survives it (#123 N2, `forkEvidence` / `restoreFreeze`).
// - Thread keys: the writer commits and grants k1 with `grantThreadKey` (thread ids commit to the writer); the
//   committed key is kept in state.db so the keyring survives restarts. Grants wait in an outbox until the relay
//   stores them.
// - Commands: `openCommand(raw, { list, me })` (sender in the list, signature, sealed box, client-only and
//   checkpoint rules); results are built with `buildCommand`, which adds our checkpoint.
// Bun has no API for an atomic no-replace link or a file opened with private permissions.
import { closeSync, existsSync, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import {
  acceptChildKey, authenticateCommand, authorizeCommand, buildCommand, buildGrant, commitThreadKey, type CommittedKey, createDevice, type DeviceIdentity, type DeviceInfo, DeviceList, exportDevice,
  type GrantEnvelope, grantThreadKey, importDevice, isAccountId, joinRequest, keyIdOf, keyNumber, Keyring, newKey, openCommand,
  type KeyMaterial, parseCheckpoint, parseGrant, type PairResult, type ThreadDescriptor, threadIdOf, type ThreadMetaContext,
} from "@bosun/identity";
import { b64u, type CommandEnvelope, fromB64u, ProtocolError, type ThreadKey } from "@bosun/protocol";
import { type BosunPaths, ensureHome } from "./config.ts";

export type { DeviceIdentity, DeviceInfo };

export interface OpenedCommand {
  envelope: CommandEnvelope;
  body: { op: string; [k: string]: unknown };
  sender: DeviceInfo;
}

/** What the daemon needs from identity. Implemented by `MachineIdentity`. */
export interface IdentityProvider {
  readonly machine: DeviceIdentity;
  readonly account: string;
  readonly list: DeviceList;
  /** Current key for writing new records of `thread`. Throws `missing_key` if this machine holds none. */
  threadKey(thread: string): ThreadKey;
  /** The local writer's committed keys for revalidating signed snapshot metadata. */
  threadMetaContext(thread: string): ThreadMetaContext;
  canWriteThread(thread: string): boolean;
  canPublishRecord(thread: string, key: string): boolean;
  prepareRotation(thread: string, nextEpoch: number): Rotation | null;
  appendRotation(rotation: Rotation, appendCheckpoint: (key: ThreadKey) => void): boolean;
  confirmRotation(thread: string, epoch: number): void;
  frameKey(thread: string, appliedEpoch: number): ThreadKey | undefined;
  /** Retrieve the version authorized to decrypt an existing record. */
  keyForRecord(thread: string, key: string, epoch: number): Uint8Array | undefined;
  /** First epoch using the current committed writer key. */
  threadKeyEpoch(thread: string): number | undefined;
  /** The thread id `thread` commits to this machine as writer with `nonce` (§11.3). */
  threadIdFor(nonce: string): string;
  writerNonce(thread: string): string | undefined;
  forgetThreadKeys(thread: string): void;
  /** Commit and grant k1 of a new thread written by this machine; returns the grants to upload. */
  createThreadKey(thread: string, nonce: string): GrantEnvelope[];
  createChildKey(childKey: unknown, parent: string): GrantEnvelope[];
  restoreChildKeyParents(children: readonly { thread: string; parent: string }[]): void;
  grantThreadClients(thread: string): void;
  /** Verify and open a command addressed to this machine. Throws ProtocolError. */
  openCommand(raw: unknown): OpenedCommand;
  authenticateCommand(raw: unknown, historicalClient?: boolean): OpenedCommand;
  authorizeCommand(opened: OpenedCommand): void;
  /** A sealed, signed command (e.g. a `command_result`) to `to`, carrying our checkpoint. */
  buildCommand(to: string, id: string, body: { op: string; [k: string]: unknown }): CommandEnvelope;
  /** Append device-list entries from the relay (each verified). Returns how many were new. Persists the list. */
  extendList(entries: readonly unknown[]): number;
  /** Persist the list and the fork evidence after an operation that may have changed them. */
  persist(): void;
  /** Grants the relay has not stored yet. */
  pendingGrants(excludeScopes?: ReadonlySet<string>, canSendScope?: (scope: string) => boolean): string[];
  pendingGrant(scope: string, key: string, recipient: string): string | undefined;
  markGrantStored(scope: string, key: string, recipient: string): void;
}

export interface Rotation {
  thread: string;
  previousKey: string;
  revocation: number;
  epoch: number;
  key: ThreadKey;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pair_invitations (id TEXT PRIMARY KEY NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS device_list (seq INTEGER PRIMARY KEY, entry TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS thread_keys (
  thread TEXT NOT NULL, key TEXT NOT NULL, nonce TEXT NOT NULL, material TEXT NOT NULL,
  PRIMARY KEY (thread, key)
) STRICT;
CREATE TABLE IF NOT EXISTS thread_key_checkpoint (
  thread TEXT NOT NULL, key TEXT NOT NULL, list_seq INTEGER NOT NULL,
  PRIMARY KEY (thread, key)
) STRICT;
CREATE TABLE IF NOT EXISTS grant_outbox (
  scope TEXT NOT NULL, key TEXT NOT NULL, recipient TEXT NOT NULL, envelope TEXT NOT NULL, stored INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, key, recipient)
) STRICT;
CREATE TABLE IF NOT EXISTS writer_key_origin (
  thread TEXT NOT NULL, key TEXT NOT NULL, list_seq INTEGER NOT NULL, parent TEXT,
  PRIMARY KEY (thread, key)
) STRICT;
CREATE TABLE IF NOT EXISTS writer_key_revocation (
  thread TEXT NOT NULL, key TEXT NOT NULL, list_seq INTEGER NOT NULL,
  PRIMARY KEY (thread, key)
) STRICT;
CREATE TABLE IF NOT EXISTS writer_rotation (
  thread TEXT PRIMARY KEY, previous_key TEXT NOT NULL, revocation INTEGER NOT NULL, material TEXT NOT NULL,
  checkpoint INTEGER NOT NULL DEFAULT 0
) STRICT;
`;

export function machineKeyPath(paths: BosunPaths): string {
  return join(paths.home, "machine-key.json");
}

/** Load the machine's device keys, creating them (0600) on first use. */
export async function loadMachineKey(paths: BosunPaths): Promise<DeviceIdentity> {
  ensureHome(paths);
  const path = machineKeyPath(paths);
  const file = Bun.file(path);
  if (await file.exists()) return importDevice(await file.json());
  const machine = createDevice("machine");
  const temporary = `${path}.${crypto.randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(exportDevice(machine), null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
    try { linkSync(temporary, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return importDevice(await file.json());
    }
    const directory = openSync(paths.home, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return machine;
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** The account this machine belongs to, if pinned. */
export function pinnedAccount(db: Database): string | null {
  db.run(SCHEMA);
  return db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'account'").get()?.v ?? null;
}

export function pinAccount(db: Database, account: string): void {
  if (!isAccountId(account)) throw new ProtocolError("invalid", "not an account id");
  db.run(SCHEMA);
  db.query("INSERT OR IGNORE INTO identity_state (k, v) VALUES ('account', ?)").run(account);
  const current = pinnedAccount(db);
  if (current !== account) throw new Error(`this machine is already pinned to ${current}`);
}

export function pairedRelay(db: Database): string | null {
  db.run(SCHEMA);
  return db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'pair_relay'").get()?.v ?? null;
}

export function claimPairInvitation(db: Database, id: string): boolean {
  db.run(SCHEMA);
  db.run("PRAGMA synchronous = FULL");
  try {
    return db.query("INSERT INTO pair_invitations (id) VALUES (?) ON CONFLICT DO NOTHING").run(id).changes === 1;
  } finally {
    db.run("PRAGMA synchronous = NORMAL");
  }
}

export function persistMachinePair(db: Database, result: PairResult, initialize?: () => undefined): void {
  // Pairing is infrequent. Use a fully synced transaction for the trust anchor.
  db.run("PRAGMA synchronous = FULL");
  try {
    db.transaction(() => {
      if (pairedRelay(db)) throw new ProtocolError("already_paired", "machine is already paired");
      pinAccount(db, result.account);
      const verified = new DeviceList(result.account);
      const insert = db.query("INSERT INTO device_list (seq, entry) VALUES (?, ?)");
      for (const row of db.query<{ entry: string }, []>("SELECT entry FROM device_list ORDER BY seq").all()) {
        verified.append(JSON.parse(row.entry));
      }
      if (verified.head) result.list.acceptCheckpoint(verified.checkpoint());
      if (db.query("SELECT 1 FROM identity_state WHERE k = 'fork'").get()) {
        throw new ProtocolError("fork", "local device list is frozen");
      }
      for (const entry of result.list.entriesAfter(verified.head?.seq ?? 0)) insert.run(entry.seq, JSON.stringify(entry));
      const write = db.query("INSERT INTO identity_state (k, v) VALUES (?, ?)");
      write.run("pair_checkpoint", JSON.stringify(result.ckpt));
      write.run("pair_relay", result.relay);
      // First-pair settings must commit with the trust anchor or be retried with it.
      initialize?.();
    }).immediate();
  } finally {
    db.run("PRAGMA synchronous = NORMAL");
  }
}

/** Shared by the pairing bootstrap and daemon publisher. Reserve before putting an envelope on the wire. */
export function nextDiscoverySeq(db: Database): number {
  const synchronous = db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()!.synchronous;
  db.run("PRAGMA synchronous = FULL");
  try {
    const row = db.query<{ v: string }, []>(`
      INSERT INTO identity_state (k, v) VALUES ('disc_seq', '1')
      ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1
        WHERE CAST(v AS INTEGER) BETWEEN 1 AND 9007199254740990
      RETURNING v
    `).get();
    if (!row) throw new ProtocolError("invalid", "Discovery sequence exhausted");
    return Number(row.v);
  } finally {
    db.run(`PRAGMA synchronous = ${synchronous}`);
  }
}

/** Legacy join request for shared-token development relays. */
export const machineJoinRequest = (machine: DeviceIdentity, account: string) => joinRequest(machine, account);

/** Reconstruct the verified local list without mutating enrollment or thread state. */
export function readStoredDeviceList(db: Database, account: string): DeviceList {
  return db.transaction(() => {
    const list = new DeviceList(account);
    for (const row of db.query<{ entry: string }, []>("SELECT entry FROM device_list ORDER BY seq").all()) {
      list.append(JSON.parse(row.entry));
    }
    const pairing = db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'pair_checkpoint'").get();
    if (pairing) {
      const ckpt = parseCheckpoint(JSON.parse(pairing.v));
      if (ckpt.account !== account) throw new ProtocolError("wrong_account", "stored pairing checkpoint is for another account");
      list.checkTrusted(ckpt);
    }
    const fork = db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'fork'").get();
    if (fork) list.restoreFreeze(JSON.parse(fork.v));
    return list;
  })();
}

export class MachineIdentity implements IdentityProvider {
  readonly list: DeviceList;
  private listPersistenceFailed = false;
  private readonly keyrings = new Map<string, Keyring>();

  constructor(readonly machine: DeviceIdentity, readonly account: string, private readonly db: Database) {
    if (machine.role !== "machine") throw new Error("bosund needs a machine identity");
    db.run(SCHEMA);
    const rotationColumns = db.query<{ name: string }, []>("PRAGMA table_info(writer_rotation)").all();
    if (!rotationColumns.some(({ name }) => name === "checkpoint")) {
      db.run("ALTER TABLE writer_rotation ADD COLUMN checkpoint INTEGER NOT NULL DEFAULT 0");
    }
    const pinned = pinnedAccount(db);
    if (pinned && pinned !== account) throw new Error(`state.db is pinned to ${pinned}`);
    if (!pinned) pinAccount(db, account);
    this.list = readStoredDeviceList(db, account);
    // Backfill pauses for databases written before the journal existed.
    this.persist(true);
  }

  get enrollmentFenced(): boolean {
    return this.db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'revocation_fence'")
      .get()?.v === this.machine.device;
  }

  fenceEnrollment(): void {
    this.db.run("INSERT OR REPLACE INTO identity_state (k, v) VALUES ('revocation_fence', ?)", [this.machine.device]);
  }

  private storedRing(thread: string): Keyring {
    const cached = this.keyrings.get(thread);
    if (cached && !this.db.inTransaction) return cached;
    const ring = new Keyring(thread);
    for (const row of this.db.query<{ material: string }, [string]>("SELECT material FROM thread_keys WHERE thread = ?").all(thread)) {
      ring.add(decodeKey(row.material));
    }
    if (ring.current && !this.db.inTransaction) this.keyrings.set(thread, ring);
    return ring;
  }

  keyForRecord(thread: string, key: string, epoch: number): Uint8Array | undefined {
    return this.storedRing(thread).forRecord(key, epoch);
  }

  threadKeyEpoch(thread: string): number | undefined {
    return this.storedRing(thread).current?.fromEpoch;
  }

  frameKey(thread: string, appliedEpoch: number): ThreadKey | undefined {
    const key = this.storedRing(thread).frameKey(appliedEpoch);
    return key && { id: key.key, key: key.secret };
  }

  threadKey(thread: string): ThreadKey {
    if (this.listPersistenceFailed) throw new ProtocolError("busy", "device list could not be persisted");
    this.list.requireActive(this.machine.device, "machine");
    const current = this.storedRing(thread).current;
    if (!current) throw new ProtocolError("missing_key", `no key for ${thread}`);
    if (this.revocationFor(thread, current.key) || this.rotation(thread)) throw new ProtocolError("busy", "thread key rotation is pending");
    return { id: current.key, key: current.secret };
  }

  threadIdFor(nonce: string): string {
    return threadIdOf({ account: this.account, writer: this.machine.device, nonce });
  }

  writerNonce(thread: string): string | undefined {
    const nonce = this.db.query<{ nonce: string }, [string]>("SELECT nonce FROM thread_keys WHERE thread = ? AND key = 'k1'")
      .get(thread)?.nonce;
    if (nonce && this.threadIdFor(nonce) === thread) return nonce;
  }

  createThreadKey(thread: string, nonce: string): GrantEnvelope[] {
    return this.installKey(newKey(thread), nonce, null);
  }

  /** The claimed task's parent is already authenticated by the mailbox coordinator. */
  createChildKey(childKey: unknown, parent: string): GrantEnvelope[] {
    this.list.requireActive(parent, "machine");
    const { thread, material } = acceptChildKey(childKey, { account: this.account, device: this.machine.device });
    if (material.key !== "k1") throw new ProtocolError("invalid", "child bootstrap must use k1");
    return this.installKey(material, thread.nonce, parent);
  }

  /** Older child writers left the authenticated parent in the durable task journal only. */
  restoreChildKeyParents(children: readonly { thread: string; parent: string }[]): void {
    if (!children.length) return;
    const remember = this.db.query(`
      INSERT INTO writer_key_origin (thread, key, list_seq, parent)
      SELECT k.thread, k.key, COALESCE(c.list_seq, 0), ?2 FROM thread_keys k
      LEFT JOIN thread_key_checkpoint c USING (thread, key)
      WHERE k.thread = ?1 AND k.key = 'k1'
      ON CONFLICT (thread, key) DO UPDATE SET parent = excluded.parent WHERE parent IS NULL
    `);
    const suspend = this.db.query(`
      INSERT INTO writer_key_revocation
      SELECT thread, key, ?3 FROM writer_key_origin WHERE thread = ?1 AND key = 'k1' AND parent = ?2
      ON CONFLICT (thread, key) DO UPDATE SET list_seq = MAX(list_seq, excluded.list_seq)
    `);
    this.db.transaction(() => {
      for (const { thread, parent } of children) {
        const writer = this.list.get(parent);
        if (writer?.role !== "machine") continue;
        remember.run(thread, parent);
        if (writer.revokedSeq !== undefined) suspend.run(thread, parent, writer.revokedSeq);
      }
    }).immediate();
  }

  private installKey(material: KeyMaterial, nonce: string, parent: string | null): GrantEnvelope[] {
    if (this.deletionFenced(material.scope)) throw new ProtocolError("busy", "thread deletion fence");
    this.list.requireActive(this.machine.device, "machine");
    const descriptor: ThreadDescriptor = { account: this.account, writer: this.machine.device, nonce };
    if (threadIdOf(descriptor) !== material.scope) throw new ProtocolError("bad_thread_id", "thread does not commit to this machine");
    const { key, grants } = grantThreadKey({ material, thread: descriptor, list: this.list, writer: this.machine });
    this.db.transaction(() => {
      this.db.query("INSERT INTO thread_keys (thread, key, nonce, material) VALUES (?, ?, ?, ?)")
        .run(key.scope, key.key, nonce, encodeKey(key));
      this.db.query("INSERT INTO writer_key_origin VALUES (?, ?, ?, ?)")
        .run(key.scope, key.key, this.list.head!.seq, parent);
      const out = this.db.query("INSERT INTO grant_outbox (scope, key, recipient, envelope) VALUES (?, ?, ?, ?)");
      for (const g of grants) out.run(g.scope, g.key, g.to, JSON.stringify(g));
    })();
    this.keyrings.delete(key.scope);
    return grants;
  }

  private revocationFor(thread: string, key: string): number | undefined {
    return this.db.query<{ list_seq: number }, [string, string]>(
      "SELECT list_seq FROM writer_key_revocation WHERE thread = ? AND key = ?",
    ).get(thread, key)?.list_seq;
  }

  threadMetaContext(thread: string): ThreadMetaContext {
    return { list: this.list, keyring: this.storedRing(thread) };
  }

  canWriteThread(thread: string): boolean {
    if (this.deletionFenced(thread) || this.listPersistenceFailed || !this.list.isActive(this.machine.device)) return false;
    const key = this.storedRing(thread).current;
    return !!key && !this.revocationFor(thread, key.key) && !this.rotation(thread);
  }

  private deletionFenced(thread: string): boolean {
    // Pairing and identity-only fixtures can create their database without an event log.
    return !!this.db.query("SELECT 1 FROM sqlite_schema WHERE name = 'thread_delete_fence'").get() &&
      !!this.db.query("SELECT 1 FROM thread_delete_fence WHERE thread = ?").get(thread);
  }

  /** Called inside the daemon's deletion transaction after relay installation is proved. */
  forgetThreadKeys(thread: string): void {
    for (const table of ["thread_keys", "thread_key_checkpoint", "writer_key_origin", "writer_key_revocation", "writer_rotation"]) {
      this.db.query(`DELETE FROM ${table} WHERE thread = ?`).run(thread);
    }
    this.db.query("DELETE FROM grant_outbox WHERE scope = ?").run(thread);
    for (const key of this.keyrings.get(thread)?.list() ?? []) key.secret.fill(0);
    this.keyrings.delete(thread);
  }

  canPublishRecord(thread: string, key: string): boolean {
    if (this.listPersistenceFailed || !this.list.isActive(this.machine.device) ||
        !this.storedRing(thread).has(key) || this.revocationFor(thread, key)) return false;
    // Initial grants retain the original publication path. A rotation waits for its own remaining grants.
    if (key === "k1") return true;
    return this.rotationGrantsStored(thread, key);
  }

  private rotationGrantsStored(thread: string, key: string): boolean {
    return !this.db.query<{ recipient: string }, [string, string]>(
      "SELECT recipient FROM grant_outbox WHERE scope = ? AND key = ? AND stored = 0",
    ).all(thread, key).some(({ recipient }) => recipient === this.account || this.list.isActive(recipient));
  }

  private rotation(thread: string) {
    return this.db.query<{ previous_key: string; revocation: number; material: string; checkpoint: number }, [string]>(
      "SELECT previous_key, revocation, material, checkpoint FROM writer_rotation WHERE thread = ?",
    ).get(thread);
  }

  /** Persist the commitment and grant slots together, before any grant can leave this machine. */
  prepareRotation(thread: string, nextEpoch: number): Rotation | null {
    if (this.deletionFenced(thread) || this.listPersistenceFailed || !this.list.isActive(this.machine.device) || this.list.frozen) return null;
    return this.db.transaction(() => {
      const current = this.storedRing(thread).current;
      if (!current || nextEpoch <= current.fromEpoch) return null;
      const revocation = this.revocationFor(thread, current.key);
      const staged = this.rotation(thread);
      if (!revocation || staged?.checkpoint) return null;
      const origin = this.db.query<{ nonce: string }, [string, string]>(
        "SELECT nonce FROM thread_keys WHERE thread = ? AND key = ?",
      ).get(thread, current.key);
      if (!origin) return null;
      const descriptor = { account: this.account, writer: this.machine.device, nonce: origin.nonce };
      const previous = staged && decodeKey(staged.material);
      const reuse = previous && staged?.previous_key === current.key && previous.fromEpoch === nextEpoch &&
        !this.revocationFor(thread, previous.key) &&
        // Earlier draft journals could contain a candidate that had never generated any grant.
        (staged.revocation === revocation || this.hasKeyOrigin(thread, previous.key));
      const material = reuse ? previous : newKey(thread, {
        key: keyIdOf(keyNumber(previous?.key ?? current.key) + 1), fromEpoch: nextEpoch,
      });
      if (!reuse) {
        this.db.query("INSERT OR REPLACE INTO writer_rotation (thread, previous_key, revocation, material) VALUES (?, ?, ?, ?)")
          .run(thread, current.key, revocation, encodeKey(commitThreadKey(material, descriptor, this.machine)));
      }
      this.db.query("INSERT OR IGNORE INTO writer_key_origin VALUES (?, ?, ?, NULL)")
        .run(thread, material.key, this.list.head!.seq);
      const recipients = this.db.query<{ recipient: string }, [string, string]>(
        "SELECT recipient FROM grant_outbox WHERE scope = ? AND key = ?",
      ).all(thread, material.key);
      const wanted = [this.account, this.machine.device, ...this.list.active("client").map(device => device.device)];
      if (wanted.some(recipient => !recipients.some(row => row.recipient === recipient))) {
        const { grants } = grantThreadKey({ material, thread: descriptor, list: this.list, writer: this.machine });
        const out = this.db.query("INSERT OR IGNORE INTO grant_outbox (scope, key, recipient, envelope) VALUES (?, ?, ?, ?)");
        for (const g of grants) out.run(g.scope, g.key, g.to, JSON.stringify(g));
      }
      return { thread, previousKey: current.key, revocation, epoch: nextEpoch,
        key: { id: material.key, key: material.secret } };
    }).immediate();
  }

  private hasKeyOrigin(thread: string, key: string): boolean {
    return !!this.db.query("SELECT 1 FROM writer_key_origin WHERE thread = ? AND key = ?").get(thread, key);
  }

  appendRotation(rotation: Rotation, appendCheckpoint: (key: ThreadKey) => void): boolean {
    return this.db.transaction(() => {
      const { thread, previousKey, revocation, epoch, key } = rotation;
      const staged = this.prepareRotation(thread, epoch);
      if (!staged || staged.previousKey !== previousKey || staged.revocation !== revocation ||
          staged.key.id !== key.id || b64u(staged.key.key) !== b64u(key.key) ||
          !this.rotationGrantsStored(thread, key.id)) return false;
      const origin = this.db.query<{ nonce: string }, [string, string]>(
        "SELECT nonce FROM thread_keys WHERE thread = ? AND key = ?",
      ).get(thread, previousKey)!;
      const material = this.rotation(thread)!.material;
      this.db.query("INSERT INTO thread_keys (thread, key, nonce, material) VALUES (?, ?, ?, ?)")
        .run(thread, key.id, origin.nonce, material);
      appendCheckpoint(key);
      this.db.query("UPDATE writer_rotation SET checkpoint = 1 WHERE thread = ?").run(thread);
      this.keyrings.delete(thread);
      return true;
    }).immediate();
  }

  /** The caller verified that the relay committed the local checkpoint before unpausing writes. */
  confirmRotation(thread: string, epoch: number): void {
    if (this.deletionFenced(thread)) return;
    const row = this.rotation(thread);
    if (row?.checkpoint && decodeKey(row.material).fromEpoch <= epoch) {
      this.db.query("DELETE FROM writer_rotation WHERE thread = ? AND checkpoint = 1").run(thread);
    }
  }

  /** Add the current writer key for newly enrolled clients, without replacing previously stored grants. */
  grantThreadClients(thread: string): void {
    this.list.requireOpen();
    const current = this.threadKey(thread);
    const stored = this.db.query<{ material: string }, [string, string]>(
      "SELECT material FROM thread_keys WHERE thread = ? AND key = ?",
    ).get(thread, current.id);
    if (!stored) throw new ProtocolError("missing_key", "thread key unavailable");
    const key = decodeKey(stored.material);
    const existing = this.db.query("SELECT 1 FROM grant_outbox WHERE scope = ? AND key = ? AND recipient = ?");
    const insert = this.db.query("INSERT OR IGNORE INTO grant_outbox (scope, key, recipient, envelope) VALUES (?, ?, ?, ?)");
    this.db.transaction(() => {
      for (const to of this.list.recipients({ escrow: false })) {
        if (existing.get(thread, key.key, to.id)) continue;
        const grant = buildGrant(key, to, this.machine, this.list);
        insert.run(thread, key.key, to.id, JSON.stringify(grant));
      }
    })();
  }

  /** Grants awaiting delivery, excluding exposed keys and removed recipients. */
  pendingGrants(excludeScopes?: ReadonlySet<string>, canSendScope?: (scope: string) => boolean): string[] {
    if (this.listPersistenceFailed || !this.list.isActive(this.machine.device) || this.list.frozen) return [];
    return this.db.query<{ scope: string; key: string; envelope: string; recipient: string }, []>(`
      SELECT g.scope, g.key, g.envelope, g.recipient FROM grant_outbox g
      WHERE g.stored = 0 AND NOT EXISTS (
        SELECT 1 FROM writer_key_revocation r WHERE r.thread = g.scope AND r.key = g.key
      )
    `).all().filter(({ scope, key, recipient }) => !excludeScopes?.has(scope) && canSendScope?.(scope) !== false &&
      (!this.deletionFenced(scope) || key === "k1" && recipient === this.machine.device) &&
      (recipient === this.account || this.list.isActive(recipient))).flatMap(row => {
      const envelope = this.pendingEscrowEnvelope(row);
      return envelope ? [envelope] : [];
    });
  }

  pendingGrant(scope: string, key: string, recipient: string): string | undefined {
    const slot = this.db.query<{ envelope: string }, [string, string, string]>(
      "SELECT envelope FROM grant_outbox WHERE scope = ? AND key = ? AND recipient = ? AND stored = 0",
    ).get(scope, key, recipient);
    return slot ? this.pendingEscrowEnvelope({ scope, key, recipient, envelope: slot.envelope }) : undefined;
  }

  /** Existing durable grants stay as charged, authenticated history. Re-seal only an undelivered grant. */
  private pendingEscrowEnvelope(row: { scope: string; key: string; recipient: string; envelope: string }): string | undefined {
    if (row.recipient !== this.account || this.list.recoveryGeneration === 0) return row.envelope;
    const previous = parseGrant(JSON.parse(row.envelope));
    if (previous.recoveryGeneration === this.list.recoveryGeneration) return row.envelope;
    const stored = this.db.query<{ material: string }, [string, string]>(
      "SELECT material FROM thread_keys WHERE thread = ? AND key = ?",
    ).get(row.scope, row.key)?.material ?? this.rotation(row.scope)?.material;
    if (!stored) return;
    const key = decodeKey(stored);
    try {
      if (key.scope !== row.scope || key.key !== row.key || key.commit !== previous.commit) return;
      const grant = buildGrant(key, { id: this.account, box: this.list.accountKeys.rbox }, this.machine, this.list);
      const envelope = JSON.stringify(grant);
      this.db.query("UPDATE grant_outbox SET envelope = ? WHERE scope = ? AND key = ? AND recipient = ? AND stored = 0")
        .run(envelope, row.scope, row.key, row.recipient);
      return envelope;
    } finally { key.secret.fill(0); }
  }

  markGrantStored(scope: string, key: string, recipient: string): void {
    this.db.query("UPDATE grant_outbox SET stored = 1 WHERE scope = ? AND key = ? AND recipient = ?").run(scope, key, recipient);
  }

  authenticateCommand(raw: unknown, historicalClient = false): OpenedCommand {
    return authenticateCommand(raw, { list: this.list, me: this.machine, historicalClient });
  }

  authorizeCommand(opened: OpenedCommand): void {
    try {
      authorizeCommand(opened, this.list);
    } finally {
      this.persist();
    }
  }

  openCommand(raw: unknown): OpenedCommand {
    try {
      return openCommand(raw, { list: this.list, me: this.machine });
    } finally {
      this.persist(); // a checkpoint mismatch may have frozen the list
    }
  }

  buildCommand(to: string, id: string, body: { op: string; [k: string]: unknown }): CommandEnvelope {
    this.list.requireActive(this.machine.device, "machine");
    return buildCommand({ list: this.list, from: this.machine, to, id, body });
  }

  extendList(entries: readonly unknown[]): number {
    let added = 0;
    try {
      for (const raw of entries) if (this.list.appendFromRelay(raw)) added++;
      return added;
    } finally {
      this.persist();
    }
  }

  persist(backfill = false): void {
    this.listPersistenceFailed = true;
    const stored = this.db.query<{ n: number | null }, []>("SELECT MAX(seq) AS n FROM device_list").get()?.n ?? 0;
    const insert = this.db.query("INSERT INTO device_list (seq, entry) VALUES (?, ?)");
    this.db.transaction(() => {
      if (backfill) {
        this.db.run(`INSERT OR IGNORE INTO writer_key_origin (thread, key, list_seq, parent)
          SELECT thread, key, list_seq, NULL FROM thread_key_checkpoint`);
      }
      for (const e of this.list.entriesAfter(stored)) insert.run(e.seq, JSON.stringify(e));
      for (const e of this.list.entriesAfter(backfill ? 0 : stored)) {
        if (e.op !== "revoke") continue;
        const role = this.list.get(e.device)?.role;
        this.db.query(`
          INSERT INTO writer_key_revocation
          SELECT thread, key, ?1 FROM writer_key_origin
          WHERE list_seq < ?1 AND (?2 = 1 OR parent = ?3)
          UNION ALL
          SELECT k.thread, k.key, ?1 FROM thread_keys k
          LEFT JOIN writer_key_origin o USING (thread, key)
          WHERE o.key IS NULL AND ?2 = 1
          ON CONFLICT (thread, key) DO UPDATE SET list_seq = MAX(list_seq, excluded.list_seq)
        `).run(e.seq, role === "client" ? 1 : 0, e.device);
      }
      const fork = this.list.forkEvidence;
      if (fork) this.db.query("INSERT OR REPLACE INTO identity_state (k, v) VALUES ('fork', ?)").run(JSON.stringify(fork));
    })();
    this.listPersistenceFailed = false;
  }
}

function encodeKey(k: CommittedKey): string {
  return JSON.stringify({ ...k, secret: b64u(k.secret) });
}

function decodeKey(text: string): CommittedKey {
  const o = JSON.parse(text) as Omit<CommittedKey, "secret"> & { secret: string };
  return { ...o, secret: fromB64u(o.secret) };
}

export function machineKeyExists(paths: BosunPaths): boolean {
  return existsSync(machineKeyPath(paths));
}
