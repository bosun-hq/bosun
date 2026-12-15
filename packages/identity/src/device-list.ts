// Signed, versioned, hash-chained device list (BOS-203, protocol §11.2).
//
// Every entry is signed by the account root (genesis, recovery) or by an active client, and chains to the
// previous entry by hash. Clients verify the whole chain locally and pin the head they have verified, so the
// relay can neither insert a device, drop an entry it already served, nor roll the list back. The list also
// orders the account key commitments (`op: "key"`) and records, in each revocation, the cutoff up to which the
// revoked machine's thread history and keys stay valid.
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import { ROLES, type AccountKeys, type DeviceIdentity, type Role } from "./account.ts";
import { accountIdOf, deviceIdOf, isAccountId, isDeviceId, isKeyId, keyNumber } from "./ids.ts";
import { isRecoveryGeneration, MAX_RECOVERY_GENERATION, sealRecoveryHistory, validRecoveryBoxKey, verifyRecoveryKeys } from "./recovery-history.ts";
import { bin, closed, equalBytes, fail, int, isObj, sign, str, verify, without } from "./wire.ts";

interface EntryBase { v: 0; t: "dev"; account: string; seq: number; prev: string; author: string; at: number; sig: string }
interface RecoveryAuthor { recoveryGeneration?: number }
export interface AddEntry extends EntryBase, RecoveryAuthor { op: "add"; device: string; role: Role; sign: string; box: string; proof: string; root?: string; rbox?: string }
export interface RevokeEntry extends EntryBase { op: "revoke"; device: string; cutoff: CutoffItem[] }
/** Commits an account key (scope = the account): `commit` = keyCommit(secret), §11.3. */
export interface KeyEntry extends EntryBase, RecoveryAuthor { op: "key"; key: string; commit: string }
/** Activates the newest account key after its grants have been published (§11.9). */
export interface KeyActiveEntry extends EntryBase, RecoveryAuthor { op: "key_active"; key: string }
export interface RecoveryRotateEntry extends EntryBase {
  op: "recovery_rotate"; generation: number; kdf: "B1"; root: string; rbox: string;
  history: string; oldProof: string; newProof: string;
}
export type DeviceEntry = AddEntry | RevokeEntry | KeyEntry | KeyActiveEntry | RecoveryRotateEntry;

/**
 * For a revoked machine: per thread it wrote, the last valid record (`epoch`, `seq`, record `hash`) and the exact
 * commitments of the keys it committed (`keys`). Its records stay valid only as a hash chain that ends at `hash`, and
 * its keys only if they equal one of `keys`. Anything else it signs is refused, so the stolen key cannot backdate or
 * rewrite anything: the cutoff lives in the signed, ordered list.
 */
export interface CutoffKey { key: string; commit: string; fromEpoch: number }
export interface CutoffItem { thread: string; epoch: number; seq: number; hash: string; keys: CutoffKey[] }

const BASE = ["v", "t", "account", "seq", "prev", "op", "author", "at", "sig"] as const;
const ADD_FIELDS = [...BASE, "device", "role", "sign", "box", "proof"];
const GENESIS_FIELDS = [...ADD_FIELDS, "root", "rbox"];
const REVOKE_FIELDS = [...BASE, "device", "cutoff"];
const KEY_FIELDS = [...BASE, "key", "commit"];
const KEY_ACTIVE_FIELDS = [...BASE, "key"];
const ROTATE_FIELDS = [...BASE, "generation", "kdf", "root", "rbox", "history", "oldProof", "newProof"];
const CUTOFF_FIELDS = ["thread", "epoch", "seq", "hash", "keys"];
const CUTOFF_KEY_FIELDS = ["key", "commit", "fromEpoch"];
export const MAX_CUTOFF = 4096;
export const MAX_CUTOFF_KEYS = 64;

/** Exactly these fields (closed object), else `invalid`. */
export function exactFields(o: unknown, fields: readonly string[], what: string): Record<string, unknown> {
  if (!isObj(o) || Object.keys(o).length !== fields.length || !fields.every((k) => k in o)) return fail(`${what} must have exactly ${fields.join(", ")}`);
  return o;
}
const KEY = { exact: 32 } as const;
const SIG = { exact: 64 } as const;

function parseCutoff(value: unknown): CutoffItem[] {
  if (!Array.isArray(value) || value.length > MAX_CUTOFF) return fail(`cutoff must be an array of at most ${MAX_CUTOFF} items`);
  let last = "";
  return value.map((item) => {
    const o = exactFields(item, CUTOFF_FIELDS, "cutoff item");
    if (!Array.isArray(o.keys) || o.keys.length < 1 || o.keys.length > MAX_CUTOFF_KEYS) fail(`cutoff keys must list 1..${MAX_CUTOFF_KEYS} keys`);
    let lastKey = 0;
    const keys = (o.keys as unknown[]).map((k) => {
      const ko = exactFields(k, CUTOFF_KEY_FIELDS, "cutoff key");
      const ck = { key: str(ko, "key", isKeyId), commit: bin(ko, "commit", KEY), fromEpoch: int(ko, "fromEpoch") };
      if (keyNumber(ck.key) <= lastKey) fail("cutoff keys must be unique and sorted by key number");
      lastKey = keyNumber(ck.key);
      return ck;
    });
    const c = { thread: str(o, "thread"), epoch: int(o, "epoch"), seq: int(o, "seq", 1), hash: bin(o, "hash", KEY), keys };
    if (c.thread <= last) fail("cutoff threads must be unique and sorted");
    last = c.thread;
    return c;
  });
}

/** Structural validation of one entry (closed field set, widths, ids). Signatures and chain rules are DeviceList.append. */
export function parseDeviceEntry(value: unknown): DeviceEntry {
  if (!isObj(value)) return fail("device entry must be an object");
  const op = value.op;
  const genesis = op === "add" && value.seq === 1;
  const rotatedRoot = !genesis && isAccountId(value.author) && Object.hasOwn(value, "recoveryGeneration") &&
    (op === "add" || op === "key" || op === "key_active");
  const fields = op === "add" ? (genesis ? GENESIS_FIELDS : ADD_FIELDS)
    : op === "revoke" ? REVOKE_FIELDS : op === "key" ? KEY_FIELDS
    : op === "key_active" ? KEY_ACTIVE_FIELDS : op === "recovery_rotate" ? ROTATE_FIELDS : fail("invalid device list operation");
  const o = closed(value, "dev", rotatedRoot ? [...fields, "recoveryGeneration"] : fields);
  const base = {
    v: 0 as const, t: "dev" as const,
    account: str(o, "account", isAccountId), seq: int(o, "seq", 1), prev: bin(o, "prev", KEY),
    author: str(o, "author", (v) => isDeviceId(v) || isAccountId(v)), at: int(o, "at"), sig: bin(o, "sig", SIG),
  };
  if (op === "recovery_rotate") {
    if (o.kdf !== "B1") return fail("unsupported recovery KDF", "recovery_upgrade_required");
    if (!isRecoveryGeneration(o.generation)) return fail("invalid recovery generation");
    if (typeof o.history !== "string" || o.history.length !== 150) return fail("invalid recovery history length");
    return {
      ...base, op, generation: o.generation, kdf: o.kdf,
      root: bin(o, "root", KEY), rbox: bin(o, "rbox", KEY), history: bin(o, "history", { exact: 112 }),
      oldProof: bin(o, "oldProof", SIG), newProof: bin(o, "newProof", SIG),
    };
  }
  const recovery: RecoveryAuthor = {};
  if (rotatedRoot) {
    if (!isRecoveryGeneration(o.recoveryGeneration)) return fail("invalid recovery author generation");
    recovery.recoveryGeneration = o.recoveryGeneration;
  }
  if (op === "key") return { ...base, ...recovery, op, key: str(o, "key", isKeyId), commit: bin(o, "commit", KEY) };
  if (op === "key_active") return { ...base, ...recovery, op, key: str(o, "key", isKeyId) };
  const device = str(o, "device", isDeviceId);
  if (op === "revoke") return { ...base, op, device, cutoff: parseCutoff(o.cutoff) };
  const role = o.role as Role;
  if (!ROLES.includes(role)) fail("role must be client or machine");
  const entry: AddEntry = { ...base, ...recovery, op: "add", device, role, sign: bin(o, "sign", KEY), box: bin(o, "box", KEY), proof: bin(o, "proof", SIG) };
  if (deviceIdOf(fromB64u(entry.sign)) !== entry.device) fail("device id does not match its signing key");
  if (genesis) {
    entry.root = bin(o, "root", KEY);
    entry.rbox = bin(o, "rbox", KEY);
    if (accountIdOf(fromB64u(entry.root)) !== entry.account) fail("account id does not match the root key", "bad_genesis");
  }
  return entry;
}

/** sha256(JCS(entry)), signature included. The next entry's `prev`. */
export const entryHash = (entry: DeviceEntry): Uint8Array => sha256(canonicalBytes(entry));

// ---- checkpoints (§11.2) ----

/** A verified device-list head, exchanged inside signed peer messages and the pairing channel. */
export interface Checkpoint { account: string; seq: number; hash: string }

export function parseCheckpoint(value: unknown): Checkpoint {
  if (!isObj(value) || Object.keys(value).length !== 3 || !["account", "seq", "hash"].every((k) => k in value)) return fail("checkpoint must be {account, seq, hash}", "missing_checkpoint");
  return { account: str(value, "account", isAccountId), seq: int(value, "seq", 1), hash: bin(value, "hash", KEY) };
}

// ---- building entries ----

/** Who signs an entry: the account root (`acc_…`) or an active client device (`dev_…`). */
export interface Signer { id: string; seed: Uint8Array }
export const accountSigner = (a: AccountKeys): Signer => ({ id: a.account, seed: a.root.seed });
export const deviceSigner = (d: DeviceIdentity): Signer => ({ id: d.device, seed: d.sign.seed });

/**
 * What a joining device hands to the client that adds it (inside the BOS-202 pairing channel): its public keys and
 * a proof that it holds the signing key and wants to join this account with these keys. The inviting client answers
 * with its `list.checkpoint()`, which the joining device uses as `trusted` when it verifies the relay's list.
 */
export interface JoinRequest { device: string; role: Role; sign: string; box: string; proof: string }

const proofStatement = (account: string, r: Omit<JoinRequest, "proof">) =>
  ({ v: 0, t: "dev_proof", account, device: r.device, role: r.role, sign: r.sign, box: r.box });

export function joinRequest(identity: DeviceIdentity, account: string): JoinRequest {
  const r = { device: identity.device, role: identity.role, sign: b64u(identity.sign.publicKey), box: b64u(identity.box.publicKey) };
  return { ...r, proof: b64u(sign(identity.sign.seed, proofStatement(account, r))) };
}

export function verifyJoinRequest(account: string, request: JoinRequest): void {
  const bytes = fromB64u(request.sign);
  if (bytes.length !== 32 || deviceIdOf(bytes) !== request.device) {
    throw new ProtocolError("bad_device_id", "device id does not match its signing key");
  }
  if (!verify(bytes, proofStatement(account, request), request.proof)) {
    throw new ProtocolError("bad_proof", "the added device did not sign its join request");
  }
}

function signed<T extends Omit<DeviceEntry, "sig">>(signer: Signer, unsigned: T): T & { sig: string } {
  return { ...unsigned, sig: b64u(sign(signer.seed, unsigned)) };
}

/** Entry 1: the account root adds the first client and publishes the root and recovery public keys. */
export function genesisEntry(account: AccountKeys, first: JoinRequest, at: number): AddEntry {
  if (first.role !== "client" || account.recoveryVersion !== undefined) {
    throw new ProtocolError("bad_genesis", "genesis needs a client and generation-zero keys");
  }
  return signed(accountSigner(account), {
    v: 0, t: "dev", account: account.account, seq: 1, prev: b64u(new Uint8Array(32)), op: "add",
    device: first.device, role: first.role, sign: first.sign, box: first.box, proof: first.proof,
    root: b64u(account.root.publicKey), rbox: b64u(account.rbox.publicKey), author: account.account, at,
  });
}

function next(list: DeviceList) {
  const head = list.head;
  if (!head) throw new ProtocolError("bad_genesis", "the list has no genesis entry yet");
  return { account: list.account, seq: head.seq + 1, prev: b64u(head.hash) };
}

function rootGeneration(list: DeviceList, signer: Signer): RecoveryAuthor {
  const generation = list.recoveryGeneration;
  return signer.id === list.account && generation > 0 ? { recoveryGeneration: generation } : {};
}

/** Adds a device. `signer` must be an active client of `list`, or the account root (recovery). */
export function addEntry(list: DeviceList, signer: Signer, request: JoinRequest, at: number): AddEntry {
  return signed(signer, {
    v: 0, t: "dev", ...next(list), op: "add", device: request.device, role: request.role,
    sign: request.sign, box: request.box, proof: request.proof, author: signer.id, at, ...rootGeneration(list, signer),
  });
}

/**
 * Revokes a device. `signer` must be an active client of `list` (it may revoke itself), or the account root. For a
 * machine, `cutoff` lists the threads it wrote whose history stays readable (§11.2); for a client it must be empty.
 */
export function revokeEntry(list: DeviceList, signer: Signer, device: string, at: number, cutoff: CutoffItem[] = []): RevokeEntry {
  const sorted = [...cutoff].sort((a, b) => (a.thread < b.thread ? -1 : a.thread > b.thread ? 1 : 0));
  return signed(signer, { v: 0, t: "dev", ...next(list), op: "revoke", device, cutoff: sorted, author: signer.id, at });
}

/** Commits an account key id to `commit` (= keyCommit(secret)). Signed by an active client or the account root. */
export function keyEntry(list: DeviceList, signer: Signer, key: string, commit: string, at: number): KeyEntry {
  return signed(signer, { v: 0, t: "dev", ...next(list), op: "key", key, commit, author: signer.id, at, ...rootGeneration(list, signer) });
}

/** Builds a signed activation after grants are published. The relay checks coverage before admitting it. */
export function keyActiveEntry(list: DeviceList, signer: Signer, key: string, at: number): KeyActiveEntry {
  list.requireOpen();
  return signed(signer, { v: 0, t: "dev", ...next(list), op: "key_active", key, author: signer.id, at, ...rootGeneration(list, signer) });
}

type RotationFields = Omit<RecoveryRotateEntry, "sig" | "oldProof" | "newProof">;
const rotationProof = (role: "previous" | "replacement", fields: RotationFields) =>
  ["bosun.recovery.rotate.v1", role, fields];

/** Builds the signed transition after the owner has confirmed both codes. */
export function recoveryRotateEntry(list: DeviceList, input: {
  current: AccountKeys; replacement: AccountKeys; author: DeviceIdentity; at: number;
}): RecoveryRotateEntry {
  const { current, replacement, author, at } = input;
  verifyRecoveryKeys(list, current);
  list.requireActive(author.device, "client");
  if (replacement.account !== list.account) return fail("replacement belongs to another account", "wrong_account");
  if (replacement.recoveryVersion !== 1) return fail("replacement must use B1", "recovery_upgrade_required");
  const generation = list.recoveryGeneration + 1;
  if (generation > MAX_RECOVERY_GENERATION) return fail("the recovery rotation limit was reached", "rotation_limit");
  const header = { ...next(list), generation, root: b64u(replacement.root.publicKey), rbox: b64u(replacement.rbox.publicKey) };
  const history = sealRecoveryHistory(header, current.rbox.secretKey);
  const fields: RotationFields = { ...header, history, v: 0, t: "dev", op: "recovery_rotate", kdf: "B1", author: author.device, at };
  const oldProof = b64u(sign(current.root.seed, rotationProof("previous", fields)));
  const newProof = b64u(sign(replacement.root.seed, rotationProof("replacement", fields)));
  return signed(deviceSigner(author), { ...fields, oldProof, newProof });
}

// ---- verified state ----

export interface DeviceInfo {
  device: string;
  role: Role;
  sign: Uint8Array;
  box: Uint8Array;
  /** Seq of the entry that added it, and its author. */
  addedSeq: number;
  addedBy: string;
  /** Set once revoked (BOS-211 acts on it: key rotation, writer handover). */
  revokedSeq?: number;
}

export interface Head { seq: number; hash: Uint8Array }

/** An authenticated peer has verified signed entries this device has not seen yet. */
export class ListBehindError extends ProtocolError {
  constructor(readonly checkpoint: Checkpoint) {
    super("list_behind", "the device list has not reached the peer's checkpoint");
  }
}

/** A sealed-box recipient: a device, or the account recovery key (`acc_…`). */
export interface Recipient { id: string; box: Uint8Array }

interface RecoveryKeys { seq: number; root: Uint8Array; rbox: Uint8Array; rotation?: RecoveryRotateEntry }

export class DeviceList {
  private readonly entryList: DeviceEntry[] = [];
  private readonly hashes: Uint8Array[] = [];
  private readonly devices = new Map<string, DeviceInfo>();
  private readonly accountKeyCommits = new Map<string, string>();
  private latestAccountKey?: { key: string; seq: number };
  private accountKeyActivation?: { key: string; seq: number };
  private lastRevokeSeq = 0;
  private readonly cutoffs = new Map<string, Map<string, CutoffItem>>();
  private readonly recoveryKeys: RecoveryKeys[] = [];
  private forkedBy: Checkpoint | null = null;

  /** `account` is pinned out of band (pairing QR, recovery code), never taken from the relay. */
  constructor(readonly account: string) {
    if (!isAccountId(account)) throw new ProtocolError("invalid", "not an account id");
  }

  /** Structural clone of a verified list without re-verifying historical signatures from genesis. */
  clone(): DeviceList {
    const copy = new DeviceList(this.account);
    for (let i = 0; i < this.entryList.length; i++) copy.entryList.push(this.entryList[i]!);
    for (let i = 0; i < this.hashes.length; i++) copy.hashes.push(this.hashes[i]!);
    for (const [id, info] of this.devices) copy.devices.set(id, { ...info });
    for (const [k, v] of this.accountKeyCommits) copy.accountKeyCommits.set(k, v);
    if (this.latestAccountKey) copy.latestAccountKey = { ...this.latestAccountKey };
    if (this.accountKeyActivation) copy.accountKeyActivation = { ...this.accountKeyActivation };
    copy.lastRevokeSeq = this.lastRevokeSeq;
    for (const [dev, map] of this.cutoffs) copy.cutoffs.set(dev, new Map(map));
    for (let i = 0; i < this.recoveryKeys.length; i++) copy.recoveryKeys.push(this.recoveryKeys[i]!);
    copy.forkedBy = this.forkedBy ? { ...this.forkedBy } : null;
    return copy;
  }

  /**
   * Verifies a complete list from genesis. With `trusted` (the head this device verified before, or the inviter's
   * checkpoint from pairing), a list that is shorter (`rollback`) or that does not contain that exact entry (`fork`)
   * is rejected.
   */
  static verify(entries: readonly unknown[], opts: { account: string; trusted?: { seq: number; hash: Uint8Array | string } | null }): DeviceList {
    const list = new DeviceList(opts.account);
    list.extend(entries);
    if (opts.trusted) list.checkTrusted(opts.trusted);
    return list;
  }

  get head(): Head | null {
    const seq = this.hashes.length;
    return seq ? { seq, hash: this.hashes[seq - 1]! } : null;
  }

  /** The verified head as a checkpoint to put into signed peer messages. */
  checkpoint(): Checkpoint {
    const h = this.head;
    if (!h) throw new ProtocolError("bad_genesis", "the list has no genesis entry yet");
    return { account: this.account, seq: h.seq, hash: b64u(h.hash) };
  }

  /** Hash of entry `seq` (1-based), if this list has it. */
  hashAt(seq: number): Uint8Array | undefined { return seq >= 1 ? this.hashes[seq - 1] : undefined; }

  get entries(): readonly DeviceEntry[] { return this.entryList; }

  /** The current verified recovery root and encryption public keys. */
  get accountKeys(): { root: Uint8Array; rbox: Uint8Array } {
    return this.recoveryKeysAt(this.recoveryGeneration) ?? fail("the list has no genesis entry yet", "bad_genesis");
  }

  get recoveryGeneration(): number { return Math.max(0, this.recoveryKeys.length - 1); }

  recoveryKeysAt(generation: number): { root: Uint8Array; rbox: Uint8Array } | undefined {
    const keys = this.recoveryKeys[generation];
    return keys && { root: keys.root.slice(), rbox: keys.rbox.slice() };
  }

  recoveryRotationAt(generation: number): RecoveryRotateEntry | undefined {
    return this.recoveryKeys[generation]?.rotation;
  }

  /** The generation in force after the identified verified entry. */
  recoveryGenerationAt(seq: number): number | undefined {
    if (!this.hashAt(seq)) return undefined;
    return this.recoveryKeys.findLastIndex(keys => keys.seq <= seq);
  }

  /** This list must contain the head this device verified earlier: else `rollback` (shorter) or `fork` (different entry). */
  checkTrusted(trusted: { seq: number; hash: Uint8Array | string }): void {
    const hash = typeof trusted.hash === "string" ? fromB64u(trusted.hash) : trusted.hash;
    if (this.hashes.length < trusted.seq) throw new ProtocolError("rollback", `device list has ${this.hashes.length} entries, ${trusted.seq} were verified before`);
    if (trusted.seq > 0 && !equalBytes(this.hashes[trusted.seq - 1]!, hash)) throw new ProtocolError("fork", `device list entry ${trusted.seq} differs from the verified one`);
  }

  /**
   * Checks the head the relay reports (`devs_end.head`) against this verified list. Behind ours: `rollback`; same seq
   * with another hash: `fork`. Returns true when the relay is ahead (fetch and `extend`, which re-verifies the chain).
   */
  checkRemoteHead(remote: { seq: number; hash: Uint8Array | string } | null): boolean {
    const ours = this.hashes.length;
    const seq = remote?.seq ?? 0;
    if (seq < ours) throw new ProtocolError("rollback", `relay device list head ${seq} is behind the verified head ${ours}`);
    if (seq > ours) return true;
    if (ours > 0) {
      const hash = typeof remote!.hash === "string" ? fromB64u(remote!.hash) : remote!.hash;
      if (!equalBytes(hash, this.hashes[ours - 1]!)) throw new ProtocolError("fork", "relay device list head differs from the verified one");
    }
    return false;
  }

  extend(entries: readonly unknown[]): void {
    for (const e of entries) this.append(e);
  }

  /** Verifies and applies one entry. The relay may check grant coverage before the verified activation is applied. */
  append(raw: unknown, opts?: { checkKeyActivation?: (key: string) => void }): DeviceEntry {
    return this.appendEntry(parseDeviceEntry(raw), opts?.checkKeyActivation);
  }

  private appendEntry(entry: DeviceEntry, checkKeyActivation?: (key: string) => void): DeviceEntry {
    if (entry.account !== this.account) throw new ProtocolError("wrong_account", `entry belongs to ${entry.account}`);
    const expected = this.hashes.length + 1;
    if (entry.seq !== expected) throw new ProtocolError("seq_conflict", `expected device list seq ${expected}, got ${entry.seq}`);
    const prev = this.hashes[expected - 2] ?? new Uint8Array(32);
    if (!equalBytes(fromB64u(entry.prev), prev)) throw new ProtocolError("prev_mismatch", "device list entry does not chain to the previous one");

    const genesis = entry.seq === 1;
    if (genesis && (entry.op !== "add" || entry.role !== "client" || entry.author !== this.account)) {
      throw new ProtocolError("bad_genesis", "entry 1 must be the account root adding a client");
    }
    // Who may sign: the account root, or a client that is active before this entry. Never a machine.
    let authorKey: Uint8Array;
    if (isAccountId(entry.author)) {
      if (entry.author !== this.account) throw new ProtocolError("unknown_author", "entry signed by another account");
      if (entry.op === "recovery_rotate" || (this.recoveryGeneration > 0 && entry.op === "revoke")) {
        return fail("only active clients may sign this device list operation", "not_client");
      }
      const generation = "recoveryGeneration" in entry ? entry.recoveryGeneration : undefined;
      if (this.recoveryGeneration > 0 && generation !== this.recoveryGeneration) {
        return fail("the root entry belongs to a stale recovery generation", "stale_recovery_generation");
      }
      if (this.recoveryGeneration === 0 && generation !== undefined) return fail("legacy entries omit recovery generation");
      authorKey = genesis ? fromB64u((entry as AddEntry).root!) : this.recoveryKeys.at(-1)!.root;
    } else {
      const author = this.devices.get(entry.author);
      if (!author) throw new ProtocolError("unknown_author", `${entry.author} is not in the device list`);
      if (author.revokedSeq !== undefined) throw new ProtocolError("revoked_author", `${entry.author} was revoked`);
      if (author.role !== "client") throw new ProtocolError("not_client", "only clients (or the account root) may change the device list");
      authorKey = author.sign;
    }
    if (!verify(authorKey, without(entry, "sig"), entry.sig)) throw new ProtocolError("bad_signature", "device list entry signature does not verify");

    if (entry.op === "add") {
      if (this.devices.has(entry.device)) throw new ProtocolError("duplicate_device", `${entry.device} is already in the list (revoked ids cannot return)`);
      verifyJoinRequest(this.account, entry);
      if (genesis) this.recoveryKeys.push({ seq: entry.seq, root: fromB64u(entry.root!), rbox: fromB64u(entry.rbox!) });
      this.devices.set(entry.device, {
        device: entry.device, role: entry.role, sign: fromB64u(entry.sign), box: fromB64u(entry.box), addedSeq: entry.seq, addedBy: entry.author,
      });
    } else if (entry.op === "revoke") {
      const target = this.devices.get(entry.device);
      if (!target) throw new ProtocolError("unknown_device", `${entry.device} is not in the device list`);
      if (target.revokedSeq !== undefined) throw new ProtocolError("revoked_device", `${entry.device} is already revoked`);
      if (target.role !== "machine" && entry.cutoff.length) throw new ProtocolError("invalid", "only a machine's revocation carries a cutoff");
      target.revokedSeq = entry.seq;
      this.cutoffs.set(entry.device, new Map(entry.cutoff.map((c) => [c.thread, c])));
      this.lastRevokeSeq = entry.seq;
    } else if (entry.op === "key") {
      if (this.accountKeyCommits.has(entry.key)) throw new ProtocolError("key_conflict", `account key ${entry.key} is already committed`);
      const newest = this.latestAccountKey ? keyNumber(this.latestAccountKey.key) : 0;
      if (keyNumber(entry.key) !== newest + 1) throw new ProtocolError("invalid", `the next account key is k${newest + 1}`);
      this.accountKeyCommits.set(entry.key, entry.commit);
      this.latestAccountKey = { key: entry.key, seq: entry.seq };
    } else if (entry.op === "key_active") {
      if (!this.accountKeyCommits.has(entry.key)) throw new ProtocolError("unknown_key", "account key has no commitment");
      if (entry.key !== this.latestAccountKey?.key || this.latestAccountKey.seq < this.lastRevokeSeq) {
        throw new ProtocolError("superseded", "account key was superseded before activation");
      }
      if (entry.key === this.accountKeyActivation?.key) {
        throw new ProtocolError("key_conflict", "account key was already activated");
      }
      checkKeyActivation?.(entry.key);
      this.accountKeyActivation = { key: entry.key, seq: entry.seq };
    } else {
      if (this.recoveryGeneration >= MAX_RECOVERY_GENERATION) return fail("the recovery rotation limit was reached", "rotation_limit");
      if (entry.generation !== this.recoveryGeneration + 1) return fail("rotation must advance one recovery generation", "stale_recovery_generation");
      const root = fromB64u(entry.root), rbox = fromB64u(entry.rbox);
      if (!validRecoveryBoxKey(rbox) || this.recoveryKeys.some(known => equalBytes(known.root, root) || equalBytes(known.rbox, rbox))) {
        return fail("invalid or previously used recovery key");
      }
      if (!this.validRotationProofs(entry, this.recoveryGeneration)) return fail("recovery root proofs do not verify", "bad_proof");
      this.recoveryKeys.push({ seq: entry.seq, root, rbox, rotation: entry });
    }
    this.entryList.push(entry);
    this.hashes.push(entryHash(entry));
    return entry;
  }

  private validRotationProofs(entry: RecoveryRotateEntry, previous: number): boolean {
    const root = this.recoveryKeys[previous]?.root;
    if (!root || entry.generation !== previous + 1) return false;
    const fields = without(entry, "sig", "oldProof", "newProof");
    return verify(root, rotationProof("previous", fields), entry.oldProof) &&
      verify(fromB64u(entry.root), rotationProof("replacement", fields), entry.newProof);
  }

  get(device: string): DeviceInfo | undefined { return this.devices.get(device); }
  isActive(device: string): boolean { const d = this.devices.get(device); return !!d && d.revokedSeq === undefined; }
  active(role?: Role): DeviceInfo[] {
    return [...this.devices.values()].filter((d) => d.revokedSeq === undefined && (!role || d.role === role));
  }

  /** The device if it is in the list, not revoked and (optionally) has `role`; else ProtocolError. */
  requireActive(device: string, role?: Role): DeviceInfo {
    const d = this.requireKnown(device, role);
    if (d.revokedSeq !== undefined) throw new ProtocolError("revoked_device", `${device} was revoked`);
    return d;
  }

  /** The device if it was ever added (revoked or not) and (optionally) has `role`. For checking historical signatures. */
  requireKnown(device: string, role?: Role): DeviceInfo {
    const d = this.devices.get(device);
    if (!d) throw new ProtocolError("unknown_device", `${device} is not in the device list`);
    if (role && d.role !== role) throw new ProtocolError(role === "client" ? "not_client" : "not_machine", `${device} is not a ${role}`);
    return d;
  }

  /** A revoked machine's cutoff for `thread`, or undefined (nothing of that thread signed by it stays valid). */
  cutoff(device: string, thread: string): CutoffItem | undefined { return this.cutoffs.get(device)?.get(thread); }

  /** The committed hash of account key `key`, or undefined. */
  accountKeyCommit(key: string): string | undefined { return this.accountKeyCommits.get(key); }

  /** Newest committed account key id, or undefined before the first `key` entry. */
  get currentAccountKey(): string | undefined {
    return this.latestAccountKey?.key;
  }

  /** Newest signed activation, including the historical key while publication is suspended. */
  get activeAccountKey(): string | undefined { return this.accountKeyActivation?.key; }

  /** Latest verified revocation, independent of the account key's later activation. */
  get revocationSeq(): number { return this.lastRevokeSeq; }

  get accountKeyPublicationSuspended(): boolean {
    return this.lastRevokeSeq > (this.accountKeyActivation?.seq ?? 0);
  }

  /** The key id eligible for new account writes. The caller must separately verify its own grant. */
  accountKeyForPublication(allowLegacy = false): string | undefined {
    if (this.accountKeyPublicationSuspended) return undefined;
    return this.activeAccountKey ?? (allowLegacy ? this.currentAccountKey : undefined);
  }

  /** `OpenContext.writer` for openRecord (§3.1): an active machine. */
  writer(device: string): { deviceId: string; publicKey: Uint8Array } {
    return { deviceId: device, publicKey: this.requireActive(device, "machine").sign };
  }

  /** §5.3: only an active client may approve or answer. Throws `not_client`, `revoked_device` or `unknown_device`. */
  approver(device: string): DeviceInfo { return this.requireActive(device, "client"); }

  /** Sealed-box recipients for a key grant (§11.3): every active client, the given machines, and the account escrow. */
  recipients(opts: { machines?: readonly string[]; clients?: boolean; escrow?: boolean } = {}): Recipient[] {
    const out: Recipient[] = [];
    if (opts.clients ?? true) for (const d of this.active("client")) out.push({ id: d.device, box: d.box });
    for (const m of opts.machines ?? []) out.push({ id: m, box: this.requireActive(m, "machine").box });
    if (opts.escrow ?? true) out.push({ id: this.account, box: this.accountKeys.rbox });
    return out;
  }

  entriesAfter(seq: number): DeviceEntry[] { return this.entryList.slice(seq); }

  // ---- checkpoints and fork pausing (§11.2) ----
  //
  // The list itself holds the fork state, so no caller can skip it: every sensitive operation (opening a grant, an
  // approval, an answer or a task spawn, and building grants or sensitive commands) goes through `acceptCheckpoint` or
  // `requireOpen`. A frozen list stays frozen; recovery builds a new list from a trusted source (pairing with a
  // trusted device, the recovery code) and replaces this one.

  get frozen(): boolean { return this.forkedBy !== null; }

  /**
   * The checkpoint evidence that froze this list, or null. Persist it (#123 N2): a list rebuilt after a restart
   * starts open, so the owner restores the freeze with `restoreFreeze` before using the list.
   */
  get forkEvidence(): Checkpoint | null { return this.forkedBy ? { ...this.forkedBy } : null; }

  /** Re-applies a persisted freeze to a list rebuilt from storage. Only recovery (a new trusted list) lifts it. */
  restoreFreeze(evidence: unknown): void {
    const c = parseCheckpoint(evidence);
    if (c.account !== this.account) throw new ProtocolError("wrong_account", "fork evidence of another account");
    this.forkedBy = c;
  }

  requireOpen(): void {
    if (this.forkedBy) throw new ProtocolError("fork", "sensitive operations are paused: a device list fork was detected");
  }

  private freeze(c: Checkpoint, why: string): never {
    this.forkedBy = c;
    throw new ProtocolError("fork", why);
  }

  /**
   * Accepts a peer's checkpoint from a signed message. Equal or behind: its hash must match ours at that seq, else the
   * list freezes (`fork`: two authenticated views disagree). Ahead: `list_behind` (fetch the missing signed entries
   * and retry, or use `reconcile`).
   */
  acceptCheckpoint(raw: unknown): void {
    this.requireOpen();
    const c = parseCheckpoint(raw);
    if (c.account !== this.account) throw new ProtocolError("wrong_account", "checkpoint of another account");
    const ours = this.hashAt(c.seq);
    if (!ours) throw new ListBehindError(c);
    if (!equalBytes(ours, fromB64u(c.hash))) this.freeze(c, `device list entry ${c.seq} differs between this device and a peer`);
  }

  /** A validly signed entry by the account root or a currently active client: the only acceptable evidence of a fork. */
  private signedByAuthority(e: DeviceEntry): boolean {
    if (e.seq === 1) {
      if (e.author !== this.account || e.op !== "add" || e.role !== "client") return false;
      return verify(fromB64u(e.root!), without(e, "sig"), e.sig);
    }
    let key: Uint8Array | undefined;
    const previous = this.recoveryGenerationAt(e.seq - 1);
    if (previous === undefined) return false;
    if (e.author === this.account) {
      const generation = "recoveryGeneration" in e ? e.recoveryGeneration : undefined;
      if (e.op === "recovery_rotate" || previous !== this.recoveryGeneration ||
          (previous > 0 ? generation !== previous || e.op === "revoke" : generation !== undefined)) return false;
      key = this.recoveryKeys[previous]?.root;
    }
    else { const d = this.devices.get(e.author); if (d && d.role === "client" && d.revokedSeq === undefined) key = d.sign; }
    return !!key && verify(key, without(e, "sig"), e.sig) &&
      (e.op !== "recovery_rotate" || this.validRotationProofs(e, previous));
  }

  /**
   * Accepts one signed relay entry, including an overlapping page's exact duplicates. A competing
   * signature from a list authority is fork evidence. Unsigned relay metadata cannot freeze the list.
   */
  appendFromRelay(raw: unknown): boolean {
    this.requireOpen();
    const entry = parseDeviceEntry(raw);
    if (entry.account !== this.account) throw new ProtocolError("wrong_account", "device entry of another account");
    const head = this.hashes.length;
    const known = this.hashAt(entry.seq);
    if (known && equalBytes(entryHash(entry), known)) return false;
    const prev = this.hashAt(head) ?? new Uint8Array(32);
    const conflicts = known || (head > 0 && entry.seq === head + 1 && !equalBytes(fromB64u(entry.prev), prev));
    if (conflicts && this.signedByAuthority(entry)) {
      this.freeze({ account: this.account, seq: entry.seq, hash: b64u(entryHash(entry)) },
        `a validly signed entry ${entry.seq} conflicts with the verified list`);
    }
    this.appendEntry(entry);
    return true;
  }

  /**
   * `acceptCheckpoint`, fetching the entries after our head with `fetchAfter(seq)` (from the relay) while the peer is
   * ahead. Entries that do not parse or verify, or repeat entries we hold, are discarded and the operation pauses
   * (`list_behind`): a relay cannot force a recovery by serving garbage. Only a validly signed entry that conflicts with
   * ours (same seq, or the next seq chained to another predecessor), or a verified list whose entry differs from the
   * peer's checkpoint, freezes the list (`fork`).
   */
  async reconcile(raw: unknown, fetchAfter: (seq: number) => Promise<readonly unknown[]>): Promise<void> {
    const peer = parseCheckpoint(raw);
    for (;;) {
      try { return this.acceptCheckpoint(peer); } catch (e) {
        if (!(e instanceof ProtocolError) || e.code !== "list_behind") throw e;
      }
      const before = this.hashes.length;
      for (const item of await fetchAfter(before)) {
        try { this.appendFromRelay(item); } catch (err) {
          if (this.frozen) throw err;
          break;
        }
      }
      if (this.hashes.length === before) throw new ProtocolError("list_behind", "the relay does not serve verifiable entries a peer verified; operation paused");
    }
  }
}
