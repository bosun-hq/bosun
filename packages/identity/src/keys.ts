// Thread, subtask and account keys (BOS-204, protocol §11.3–§11.4).
//
// Every key has an authority that commits to it: a thread key is committed by the thread's writer, which is pinned by
// the thread id itself (thr_ = hash of account, writer and a nonce); an account key is committed by an `op: "key"`
// entry of the device list. A grant is a sealed copy of a committed key; whoever seals it (any device of the account)
// adds no authority, so a machine unrelated to a thread can never install a key on it, and two recipients of separate
// grants hold the same key exactly when the commitments match. Rotation is epoch based: a key opens records only from
// its `fromEpoch` until the next key's `fromEpoch`.
import { canonicalBytes, openSealedBox, sealBox, sha256 } from "@bosun/crypto";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import type { AccountKeys, DeviceIdentity } from "./account.ts";
import { exactFields, keyEntry, parseCheckpoint, type Checkpoint, type CutoffItem, type DeviceList, type KeyEntry, type Recipient, type Signer } from "./device-list.ts";
import { base32, isAccountId, isDeviceId, isKeyId, keyIdOf, keyNumber } from "./ids.ts";
import { isRecoveryGeneration, openRecoveryHistory, type RecoveryHistory } from "./recovery-history.ts";
import { bin, closed, fail, int, isObj, parseJson, randomBytes, sign, str, verify, without } from "./wire.ts";

// ---- threads and commitments ----

/** What pins a thread's writer: thread id = `thr_` + base32(sha256(JCS({v:0, t:"thread_id", account, writer, nonce})))[0:26]. */
export interface ThreadDescriptor { account: string; writer: string; nonce: string }

export function threadIdOf(d: ThreadDescriptor): string {
  const h = sha256(canonicalBytes({ v: 0, t: "thread_id", account: d.account, writer: d.writer, nonce: d.nonce }));
  return `thr_${base32(h).slice(0, 26)}`;
}

/** A new thread written by `writer`. Its id commits to the writer, so nobody else can ever be its key authority. */
export function newThread(account: string, writer: string): ThreadDescriptor & { thread: string } {
  const d = { account, writer, nonce: b64u(randomBytes(16)) };
  return { ...d, thread: threadIdOf(d) };
}

/** keyCommit(secret) = b64url(sha256("bosun/key-commit/v0" || secret)). Public; identifies a key without revealing it. */
export const keyCommit = (secret: Uint8Array): string => b64u(sha256(new TextEncoder().encode("bosun/key-commit/v0"), secret));

/** One symmetric key. `scope` is a thread id, or the account id for the account (directory) key. */
export interface KeyMaterial { scope: string; key: string; secret: Uint8Array; fromEpoch: number }

/** The writer's signed commitment to a thread key (absent for account keys, which the device list commits). */
export interface ThreadKeyAuthority { writer: string; tnonce: string; ksig: string }

export interface CommittedKey extends KeyMaterial { account: string; commit: string; authority?: ThreadKeyAuthority }

const keyStatement = (k: { account: string; scope: string; key: string; fromEpoch: number; commit: string }, a: { writer: string; tnonce: string }) =>
  ({ v: 0, t: "key", account: k.account, scope: k.scope, key: k.key, fromEpoch: k.fromEpoch, commit: k.commit, writer: a.writer, nonce: a.tnonce });

/** The writer commits to a thread key it created (k1) or rotated to. */
export function commitThreadKey(material: KeyMaterial, thread: ThreadDescriptor, writer: DeviceIdentity): CommittedKey {
  if (threadIdOf(thread) !== material.scope) throw new ProtocolError("bad_thread_id", "descriptor does not match the key's thread");
  if (writer.device !== thread.writer) throw new ProtocolError("not_writer", "only the thread's writer commits its keys");
  const k = { ...material, account: thread.account, commit: keyCommit(material.secret) };
  const tnonce = thread.nonce;
  return { ...k, authority: { writer: writer.device, tnonce, ksig: b64u(sign(writer.sign.seed, keyStatement(k, { writer: writer.device, tnonce }))) } };
}

/** An account key as committed by `entry` (op "key") of the device list. */
export const committedAccountKey = (account: string, material: KeyMaterial): CommittedKey =>
  ({ ...material, account, commit: keyCommit(material.secret) });

/**
 * Checks who vouches for a key, against the verified list (§11.3). Account scope: the list's `key` entry. Thread scope:
 * the scope must be the writer's thread id and the writer must have signed the commitment; a revoked writer still
 * vouches for keys up to its cutoff (§11.2), never beyond.
 */
export function verifyKeyAuthority(list: DeviceList, k: { account: string; scope: string; key: string; fromEpoch: number; commit: string; authority?: ThreadKeyAuthority | undefined }): void {
  if (k.account !== list.account) throw new ProtocolError("wrong_account", "key of another account");
  if (isAccountId(k.scope)) {
    if (k.scope !== list.account) throw new ProtocolError("wrong_account", "key for another account");
    const committed = list.accountKeyCommit(k.key);
    if (!committed) throw new ProtocolError("unknown_key", `account key ${k.key} is not committed in the device list`);
    if (committed !== k.commit || k.fromEpoch !== 0) throw new ProtocolError("key_conflict", `account key ${k.key} differs from its commitment`);
    return;
  }
  const a = k.authority;
  if (!a) throw new ProtocolError("invalid", "a thread key needs its writer's commitment");
  if (threadIdOf({ account: k.account, writer: a.writer, nonce: a.tnonce }) !== k.scope) throw new ProtocolError("bad_thread_id", `${a.writer} is not the writer of ${k.scope}`);
  const writer = list.requireKnown(a.writer, "machine");
  if (!verify(writer.sign, keyStatement(k, a), a.ksig)) throw new ProtocolError("bad_signature", "key commitment signature does not verify");
  if (writer.revokedSeq !== undefined) {
    // A revoked writer vouches only for the exact commitments its revocation recorded; a re-signed key under the same
    // id (another secret or start epoch) is refused.
    const c = list.cutoff(a.writer, k.scope)?.keys.find((x) => x.key === k.key);
    if (!c || c.commit !== k.commit || c.fromEpoch !== k.fromEpoch) throw new ProtocolError("revoked_device", `${a.writer} was revoked; ${k.scope}/${k.key} is not a commitment its revocation kept`);
  }
}

// ---- grants ----

export interface GrantEnvelope {
  v: 0; t: "grant"; account: string; scope: string; key: string; fromEpoch: number; commit: string;
  writer?: string; tnonce?: string; ksig?: string; to: string; author: string; ct: string; sig: string; recoveryGeneration?: number;
}
const GRANT_BASE = ["v", "t", "account", "scope", "key", "fromEpoch", "commit", "to", "author", "ct", "sig"];
const GRANT_THREAD = [...GRANT_BASE, "writer", "tnonce", "ksig"];
const GRANT_BODY = ["account", "scope", "key", "secret", "ckpt"];
const SCOPE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function parseGrant(value: unknown): GrantEnvelope {
  const accountScope = isObj(value) && isAccountId(value.scope);
  const versionedEscrow = isObj(value) && isAccountId(value.to) && Object.hasOwn(value, "recoveryGeneration");
  const fields = accountScope ? GRANT_BASE : GRANT_THREAD;
  const o = closed(value, "grant", versionedEscrow ? [...fields, "recoveryGeneration"] : fields);
  const g: GrantEnvelope = {
    v: 0, t: "grant", account: str(o, "account", isAccountId),
    scope: str(o, "scope", (v) => typeof v === "string" && SCOPE.test(v)), key: str(o, "key", isKeyId), fromEpoch: int(o, "fromEpoch"),
    commit: bin(o, "commit", { exact: 32 }),
    to: str(o, "to", (v) => isDeviceId(v) || isAccountId(v)), author: str(o, "author", isDeviceId),
    ct: bin(o, "ct", { min: 48 }), sig: bin(o, "sig", { exact: 64 }),
  };
  if (versionedEscrow) {
    if (!isRecoveryGeneration(o.recoveryGeneration)) return fail("invalid escrow recovery generation");
    g.recoveryGeneration = o.recoveryGeneration;
  }
  if (!accountScope) { g.writer = str(o, "writer", isDeviceId); g.tnonce = bin(o, "tnonce", { exact: 16 }); g.ksig = bin(o, "ksig", { exact: 64 }); }
  return g;
}

const grantAuthority = (g: GrantEnvelope): ThreadKeyAuthority | undefined =>
  g.writer ? { writer: g.writer, tnonce: g.tnonce!, ksig: g.ksig! } : undefined;

/**
 * Checks everything about a grant that needs no secret: the sealer's signature and the key's authority. The relay
 * runs this (with `activeSealer`) before storing; recipients run it inside `openGrant`, where a sealer revoked later
 * is fine because the authority, not the sealer, vouches for the key.
 */
export function verifyGrant(list: DeviceList, raw: unknown, opts: { activeSealer?: boolean } = {}): GrantEnvelope {
  const g = parseGrant(raw);
  if (g.account !== list.account) throw new ProtocolError("wrong_account", "grant of another account");
  if (isAccountId(g.to)) {
    if (g.to !== list.account) throw new ProtocolError("wrong_account", "escrow grant for another account");
    if (opts.activeSealer && (g.recoveryGeneration ?? 0) !== list.recoveryGeneration) {
      throw new ProtocolError("stale_recovery_generation", "escrow grant generation changed");
    }
  }
  const sealer = opts.activeSealer ? list.requireActive(g.author) : list.requireKnown(g.author);
  if (!verify(sealer.sign, without(g, "ct", "sig"), g.sig, fromB64u(g.ct))) throw new ProtocolError("bad_signature", "grant signature does not verify");
  verifyKeyAuthority(list, { ...g, authority: grantAuthority(g) });
  return g;
}

/** Seals a committed key to one recipient. The sealed body also carries the sealer's checkpoint. Refused while the list is frozen. */
export function buildGrant(k: CommittedKey, to: Recipient, sealer: DeviceIdentity, list: DeviceList): GrantEnvelope {
  list.requireOpen();
  const escrow = isAccountId(to.id);
  if (escrow && to.id !== list.account) return fail("cannot seal escrow for another account", "wrong_account");
  const generation = escrow ? list.recoveryGeneration : 0;
  const recovery = generation > 0 ? { recoveryGeneration: generation } : {};
  const body = { account: k.account, scope: k.scope, key: k.key, secret: b64u(k.secret), ckpt: list.checkpoint(), ...recovery };
  const plain = canonicalBytes(body);
  let ct: Uint8Array;
  try { ct = sealBox(escrow ? list.accountKeys.rbox : to.box, plain); } finally { plain.fill(0); }
  const header = {
    v: 0 as const, t: "grant" as const, account: k.account, scope: k.scope, key: k.key, fromEpoch: k.fromEpoch, commit: k.commit,
    ...(k.authority ? { writer: k.authority.writer, tnonce: k.authority.tnonce, ksig: k.authority.ksig } : {}),
    to: to.id, author: sealer.device, ...recovery,
  };
  return { ...header, ct: b64u(ct), sig: b64u(sign(sealer.sign.seed, header, ct)) };
}

export const buildGrants = (k: CommittedKey, to: readonly Recipient[], sealer: DeviceIdentity, list: DeviceList): GrantEnvelope[] =>
  to.map((r) => buildGrant(k, r, sealer, list));

/** The recipient opening a grant: a device, or the account recovery key after `restoreAccount`. */
export type GrantReader = DeviceIdentity | AccountKeys;
const readerId = (r: GrantReader) => ("device" in r ? r.device : r.account);

/**
 * Verifies and opens a grant addressed to `reader`: sealer signature, key authority (`verifyGrant`), the sealed
 * secret against the commitment, and the sealer's device-list checkpoint (§11.2; refused while the list is frozen).
 */
export function openGrant(raw: unknown, ctx: { list: DeviceList; reader: GrantReader; recoveryHistory?: RecoveryHistory }): CommittedKey & {
  sealer: string; checkpoint: Checkpoint;
} {
  const g = verifyGrant(ctx.list, raw);
  if (g.to !== readerId(ctx.reader)) throw new ProtocolError("wrong_recipient", `grant is addressed to ${g.to}`);
  const generation = g.recoveryGeneration ?? 0;
  const escrowSecret = "device" in ctx.reader ? undefined
    : ctx.recoveryHistory?.open(ctx.list, ctx.reader, generation) ?? openRecoveryHistory(ctx.list, ctx.reader, generation);
  let plain: Uint8Array;
  try {
    const recipientSecret = "device" in ctx.reader ? ctx.reader.box.secretKey : escrowSecret!;
    plain = openSealedBox(recipientSecret, fromB64u(g.ct));
  } catch {
    throw new ProtocolError("decrypt_failed", "grant does not open");
  } finally {
    escrowSecret?.fill(0);
  }
  let secret: Uint8Array | undefined;
  try {
    const fields = generation > 0 ? [...GRANT_BODY, "recoveryGeneration"] : GRANT_BODY;
    const body = exactFields(parseJson(plain, "grant body"), fields, "grant body");
    if (body.account !== g.account || body.scope !== g.scope || body.key !== g.key || body.recoveryGeneration !== g.recoveryGeneration) {
      throw new ProtocolError("invalid", "grant body does not match its header");
    }
    if (typeof body.secret !== "string" || body.secret.length !== 43) return fail("grant secret must be 32 bytes");
    try { secret = fromB64u(body.secret); } catch { return fail("grant secret must be canonical base64url"); }
    if (keyCommit(secret) !== g.commit) throw new ProtocolError("key_conflict", "the sealed key does not match its commitment");
    const checkpoint = parseCheckpoint(body.ckpt);
    ctx.list.acceptCheckpoint(checkpoint);
    if (isAccountId(g.to) && ctx.list.recoveryGenerationAt(checkpoint.seq) !== generation) {
      throw new ProtocolError("stale_recovery_generation", "escrow generation does not match the granted checkpoint");
    }
    const authority = grantAuthority(g);
    return {
      account: g.account, scope: g.scope, key: g.key, secret, fromEpoch: g.fromEpoch, commit: g.commit,
      ...(authority && { authority }), sealer: g.author, checkpoint,
    };
  } catch (error) {
    secret?.fill(0);
    throw error;
  } finally {
    plain.fill(0);
  }
}

/** A fresh random key. `key` defaults to k1; use `Keyring.rotate` for later ones. */
export function newKey(scope: string, opts: { key?: string; fromEpoch?: number } = {}): KeyMaterial {
  return { scope, key: opts.key ?? "k1", secret: randomBytes(32), fromEpoch: opts.fromEpoch ?? 0 };
}

// ---- keyring ----

/**
 * All keys of one scope that this device holds. `forRecord(key, epoch)` is the `threadKeys` callback of openRecord:
 * a key opens records only from its `fromEpoch` on, and only until the next key's `fromEpoch`. For a thread, `writer`
 * is the authority every key was committed by.
 */
type HeldKey = KeyMaterial & { commit: string; authority?: ThreadKeyAuthority };

export class Keyring {
  private readonly keys = new Map<string, HeldKey>();
  private readonly writerGrantSequences = new Map<string, number>();
  writer?: string;
  constructor(readonly scope: string) {}

  /** Adds a key. The same id with another commitment or start epoch, or a different authority, is `key_conflict`. */
  add(material: KeyMaterial & { authority?: ThreadKeyAuthority; sealer?: string; checkpoint?: Checkpoint }): void {
    if (material.scope !== this.scope) throw new ProtocolError("wrong_scope", `key for ${material.scope}, keyring for ${this.scope}`);
    if (!isKeyId(material.key)) throw new ProtocolError("invalid", "malformed key id");
    const writer = material.authority?.writer;
    if (writer && this.writer && writer !== this.writer) throw new ProtocolError("key_conflict", `keys of ${this.scope} from two writers`);
    const commit = keyCommit(material.secret);
    const have = this.keys.get(material.key);
    if (have && (have.fromEpoch !== material.fromEpoch || have.commit !== commit)) {
      throw new ProtocolError("key_conflict", `two different keys named ${material.key}`);
    }
    if (writer) this.writer = writer;
    if (writer && material.sealer === writer && material.checkpoint) {
      const seq = material.checkpoint.seq;
      this.writerGrantSequences.set(material.key, Math.min(seq, this.writerGrantSequences.get(material.key) ?? seq));
    }
    if (!have) this.keys.set(material.key, {
      scope: material.scope, key: material.key, secret: material.secret.slice(), fromEpoch: material.fromEpoch, commit,
      ...(material.authority && { authority: material.authority }),
    });
  }

  /** Regrants from other devices convey the key without extending the writer's eligibility evidence. */
  writerGrantSequence(key: string): number | undefined { return this.writerGrantSequences.get(key); }

  has(key: string): boolean { return this.keys.has(key); }
  get(key: string): HeldKey | undefined { return this.keys.get(key); }
  list(): HeldKey[] { return [...this.keys.values()].sort((a, b) => keyNumber(a.key) - keyNumber(b.key)); }

  /** The newest committed key, which may belong to a future epoch. */
  get current(): (KeyMaterial & { commit: string }) | undefined { return this.list().at(-1); }

  /** Key for a record of `epoch`, or undefined if this key is unknown, not yet valid, or superseded at that epoch. */
  forRecord(key: string, epoch: number): Uint8Array | undefined {
    const k = this.keys.get(key);
    if (!k || epoch < k.fromEpoch) return undefined;
    for (const other of this.keys.values()) {
      if (keyNumber(other.key) > keyNumber(k.key) && other.fromEpoch <= epoch) return undefined;
    }
    return k.secret;
  }

  /** Frames carry no epoch. Use the verified key for the epoch already applied by the endpoint. */
  frameKey(appliedEpoch: number): KeyMaterial | undefined {
    if (!Number.isSafeInteger(appliedEpoch) || appliedEpoch < 0) return undefined;
    let selected: KeyMaterial | undefined;
    for (const key of this.keys.values()) {
      if (key.fromEpoch > appliedEpoch) continue;
      if (!selected || key.fromEpoch > selected.fromEpoch ||
          (key.fromEpoch === selected.fromEpoch && keyNumber(key.key) > keyNumber(selected.key))) selected = key;
    }
    return selected;
  }

  /** `OpenContext.threadKeys` for openRecord. */
  readonly threadKeys = (key: string, epoch: number): Uint8Array | undefined => this.forRecord(key, epoch);

  /**
   * Rotation hook (BOS-211): a new random key with the next id, valid from `fromEpoch` (the epoch the writer opens with
   * its next snapshot). The writer commits it (`commitThreadKey`) and grants it to the recipients after the revocation.
   */
  rotate(fromEpoch: number): KeyMaterial {
    const current = this.current;
    if (current && fromEpoch <= current.fromEpoch) throw new ProtocolError("invalid", "a rotated key must start at a later epoch");
    const material = newKey(this.scope, { key: keyIdOf(current ? keyNumber(current.key) + 1 : 1), fromEpoch });
    this.add(material);
    return material;
  }
}

// ---- helpers for the flows in §11.3–§11.4 ----

/** The writer commits a thread key and grants it to every active client, itself and the account escrow. */
export function grantThreadKey(input: { material: KeyMaterial; thread: ThreadDescriptor; list: DeviceList; writer: DeviceIdentity }): { key: CommittedKey; grants: GrantEnvelope[] } {
  input.list.requireOpen();
  const key = commitThreadKey(input.material, input.thread, input.writer);
  return { key, grants: buildGrants(key, input.list.recipients({ machines: [input.writer.device] }), input.writer, input.list) };
}

/** A new thread with its k1, committed and granted by the writer. */
export function threadKey(input: { list: DeviceList; writer: DeviceIdentity }): { thread: ThreadDescriptor & { thread: string }; key: CommittedKey; grants: GrantEnvelope[] } {
  const thread = newThread(input.list.account, input.writer.device);
  return { thread, ...grantThreadKey({ material: newKey(thread.thread), thread, list: input.list, writer: input.writer }) };
}

/**
 * The account key k(n+1): a client appends the `key` entry (`entry`) to the device list first, then uploads `grants`
 * to every active device and the escrow. Concurrent creators are ordered by the list; the loser sees `seq_conflict`.
 */
export function accountKey(input: { list: DeviceList; author: DeviceIdentity; at: number; signer?: Signer }): { material: KeyMaterial; entry: KeyEntry; grants: GrantEnvelope[] } {
  input.list.requireOpen();
  input.list.requireActive(input.author.device, "client");
  const current = input.list.currentAccountKey;
  const material = newKey(input.list.account, { key: keyIdOf(current ? keyNumber(current) + 1 : 1) });
  const committed = committedAccountKey(input.list.account, material);
  const entry = keyEntry(input.list, input.signer ?? { id: input.author.device, seed: input.author.sign.seed }, material.key, committed.commit, input.at);
  const machines = input.list.active("machine").map((d) => d.device);
  return { material, entry, grants: buildGrants(committed, input.list.recipients({ machines }), input.author, input.list) };
}

/**
 * Bootstrap of a subtask's child thread (§8.1, §11.4). The parent machine picks the child thread (writer = target) and a
 * fresh key, and sends both only to the target inside the signed, sealed `task_spawn` body (`childKey`). The target, as
 * the child's writer and key authority, commits the key and grants it to clients and the escrow when it accepts
 * (`acceptChildKey` + `grantThreadKey`). The parent key never goes to the target; no other machine gets the child key.
 * The parent machine keeps the child key it generated, so it can read the child (it asked for the task), but it is not
 * the writer: records and frames of the child are signed by the target and verified, so the parent cannot write or
 * inject anything into the child thread.
 */
export function subtaskKey(input: { account: string; target: string }): {
  thread: ThreadDescriptor & { thread: string }; material: KeyMaterial; spawn: { thread: string; nonce: string; key: string; secret: string };
} {
  const thread = newThread(input.account, input.target);
  const material = newKey(thread.thread);
  return { thread, material, spawn: { thread: thread.thread, nonce: thread.nonce, key: material.key, secret: b64u(material.secret) } };
}

/** On the target: reads `childKey` from a verified `task_spawn` body and checks that the child thread is its own. */
export function acceptChildKey(raw: unknown, me: { account: string; device: string }): { thread: ThreadDescriptor & { thread: string }; material: KeyMaterial } {
  const field = exactFields(raw, ["thread", "nonce", "key", "secret"], "childKey");
  const descriptor = { account: me.account, writer: me.device, nonce: bin(field, "nonce", { exact: 16 }) };
  const thread = str(field, "thread");
  if (threadIdOf(descriptor) !== thread) throw new ProtocolError("bad_thread_id", "the child thread is not written by this machine");
  return { thread: { ...descriptor, thread }, material: { scope: thread, key: str(field, "key", isKeyId), secret: fromB64u(bin(field, "secret", { exact: 32 })), fromEpoch: 0 } };
}

/**
 * The cutoff item a revoking client records for a machine's thread (§11.2): the head it verified and the exact
 * commitments of every key it holds for that thread.
 */
export function cutoffFor(keyring: Keyring, head: { epoch: number; seq: number; hash: Uint8Array | string }): CutoffItem {
  const keys = keyring.list().map((k) => ({ key: k.key, commit: k.commit, fromEpoch: k.fromEpoch }));
  if (!keys.length) throw new ProtocolError("missing_key", `no keys for ${keyring.scope}`);
  return { thread: keyring.scope, epoch: head.epoch, seq: head.seq, hash: typeof head.hash === "string" ? head.hash : b64u(head.hash), keys };
}
