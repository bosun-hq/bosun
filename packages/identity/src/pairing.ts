// Pairing state machines (protocol §11.8). The transports and account storage stay outside the channel.
import { canonicalBytes, hkdfSha256, PairChannel, pairingSessionId, pairSas, pairShareCommitment, startCPace, x25519SharedSecret } from "@bosun/crypto";
import { b64u, fromB64u, isRelayLoopback, ProtocolError } from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import {
  addEntry, type AddEntry, type Checkpoint, DeviceList, deviceSigner, exactFields, joinRequest, type JoinRequest,
  parseCheckpoint, verifyJoinRequest,
} from "./device-list.ts";
import { isAccountId, isDeviceId } from "./ids.ts";
import { buildGrant, type CommittedKey, type GrantEnvelope, keyCommit, verifyKeyAuthority } from "./keys.ts";
import { PAIR_TTL_MS, type PairCode, pairRelayUrl } from "./pair-code.ts";
import { type PairLink, type RendezvousLink, waitForPair } from "./rendezvous.ts";
import { bin, equalBytes, fail, isObj, parseJson, randomBytes, str } from "./wire.ts";

export type PairPreview = { t: "join_preview"; device: string; role: "client" | "machine"; name: string; platform: string };
export type PairRequest = JoinRequest & { t: "join_request"; account: string; name: string; platform: string };
type PairMessage =
  | { t: "pair_offer"; account: string; ckpt: Checkpoint; relay: string; accountHint?: string }
  | PairPreview
  | PairRequest
  | { t: "pair_done"; account: string; ckpt: Checkpoint }
  | { t: "pair_abort"; reason: string };

export type PairMode =
  | { kind: "code"; code: PairCode }
  | { kind: "sas"; relay: string; rv: Uint8Array; account: string; joiner: string; expiresAt: number; role?: "client" | "machine" }
  | { kind: "sponsor_invite"; relay: string; rv: Uint8Array; expiresAt?: number }
  | { kind: "local"; relay?: string; account?: string };

type RemotePairMode = Exclude<PairMode, { kind: "local" }>;
type PairRole = "joiner" | "sponsor";

/** Atomically and durably claim this opaque invitation ID. Return false if it was already claimed. */
export type PairInvitationClaim = (id: string) => boolean | Promise<boolean>;

type PairEndpoint = { link: PairLink; signal?: AbortSignal } & (
  | { mode: RemotePairMode; claimInvitation: PairInvitationClaim }
  | { mode: Extract<PairMode, { kind: "local" }>; claimInvitation?: PairInvitationClaim }
);

type DeviceListReader = (account: string, signal: AbortSignal) => Promise<readonly unknown[]>;

export type SponsorPreview = Omit<PairPreview, "t"> & {
  sas: string;
  choices: readonly [string, string, string];
};

export type SponsorOptions = PairEndpoint & {
  list: DeviceList;
  device: DeviceIdentity;
  /** Return every account and thread key currently held. */
  keys(): readonly CommittedKey[];
  fetchList: DeviceListReader;
  append(entry: AddEntry, signal: AbortSignal): Promise<void>;
  grant(envelope: GrantEnvelope, signal: AbortSignal): Promise<void>;
  /** Several at once, for an account with many conversations. */
  grants?(envelopes: readonly GrantEnvelope[], signal: AbortSignal): Promise<void> | void;
  confirm(request: PairRequest, signal: AbortSignal): boolean | Promise<boolean>;
  compareSas?(digits: string, signal: AbortSignal): boolean | Promise<boolean>;
  /** Single-screen pairV1 approval: receives decrypted preview + 3-choice SAS buttons. */
  confirmPreview?(preview: SponsorPreview, signal: AbortSignal): boolean | Promise<boolean>;
  /** Optional masked account label sent encrypted inside pair_offer on pairV1. */
  accountHint?: string;
  /** Persist list changes, including freeze evidence found when refreshing after a conflict. */
  persistList?(): void;
  now?: () => number;
};

export interface PairResult { account: string; ckpt: Checkpoint; list: DeviceList; relay: string }

export type JoinerOptions = PairEndpoint & {
  device: DeviceIdentity;
  name: string;
  platform: string;
  fetchList(account: string, signal: AbortSignal, relay: string, trusted: Checkpoint): Promise<readonly unknown[]>;
  persist(result: PairResult): void | Promise<void>;
  confirmOffer?(offer: { account: string; relay: string; accountHint?: string }, signal: AbortSignal): boolean | Promise<boolean>;
  compareSas?(digits: string, signal: AbortSignal): boolean | Promise<boolean>;
  /** Called on pairV1 as soon as the 6-digit SAS is derived, allowing zero-click joiner UX. */
  onSas?(digits: string): void;
};

function accountCheckpoint(raw: unknown, account: string): Checkpoint {
  const ckpt = parseCheckpoint(raw);
  if (ckpt.account !== account) fail("pairing checkpoint is for another account", "wrong_account");
  return ckpt;
}

const UNSAFE_DISPLAY_CHARS = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
export const displayName = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !UNSAFE_DISPLAY_CHARS.test(value);
const accountHintValue = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 128 && !UNSAFE_DISPLAY_CHARS.test(value);
const abortCode = (value: unknown) => typeof value === "string" && /^[a-z_]{1,64}$/.test(value);

function uniformSixDigit(): string {
  for (;;) {
    const bytes = randomBytes(3);
    const n = (bytes[0]! << 16) | (bytes[1]! << 8) | bytes[2]!;
    if (n < 16_000_000) return String(n % 1_000_000).padStart(6, "0");
  }
}

/** Returns 3 shuffled 6-digit codes: the real SAS plus 2 distinct random decoys. */
export function decoySasCodes(realSas: string): [string, string, string] {
  if (!/^\d{6}$/.test(realSas)) return fail("invalid SAS digits");
  const picked = new Set<string>([realSas]);
  while (picked.size < 3) picked.add(uniformSixDigit());
  const list = [...picked] as [string, string, string];
  for (let i = list.length - 1; i > 0; i--) {
    let r: number;
    do { r = randomBytes(1)[0]!; } while (r >= 252);
    const j = r % (i + 1);
    const tmp = list[i]!;
    list[i] = list[j]!;
    list[j] = tmp;
  }
  return list;
}

function parsePairMessage(raw: unknown): PairMessage {
  if (!isObj(raw)) return fail("pairing message must be an object");
  switch (raw.t) {
    case "pair_offer": {
      const fields = Object.hasOwn(raw, "accountHint")
        ? ["t", "account", "ckpt", "relay", "accountHint"]
        : ["t", "account", "ckpt", "relay"];
      const o = exactFields(raw, fields, "pair_offer");
      const account = str(o, "account", isAccountId);
      const hint = Object.hasOwn(o, "accountHint") ? str(o, "accountHint", accountHintValue) : undefined;
      return {
        t: raw.t, account, ckpt: accountCheckpoint(o.ckpt, account),
        relay: pairRelayUrl(str(o, "relay", (v) => typeof v === "string")),
        ...(hint !== undefined && { accountHint: hint }),
      };
    }
    case "join_preview": {
      const o = exactFields(raw, ["t", "device", "role", "name", "platform"], "join_preview");
      if (o.role !== "machine" && o.role !== "client") return fail("invalid pairing role");
      return {
        t: raw.t, device: str(o, "device", isDeviceId), role: o.role,
        name: str(o, "name", displayName), platform: str(o, "platform", displayName),
      };
    }
    case "pair_done": {
      const o = exactFields(raw, ["t", "account", "ckpt"], "pair_done");
      const account = str(o, "account", isAccountId);
      return { t: raw.t, account, ckpt: accountCheckpoint(o.ckpt, account) };
    }
    case "join_request": {
      const o = exactFields(raw, ["t", "account", "device", "role", "sign", "box", "proof", "name", "platform"], "join_request");
      if (o.role !== "machine" && o.role !== "client") return fail("invalid pairing role");
      return {
        t: raw.t, account: str(o, "account", isAccountId), device: str(o, "device", isDeviceId), role: o.role,
        sign: bin(o, "sign", { exact: 32 }), box: bin(o, "box", { exact: 32 }), proof: bin(o, "proof", { exact: 64 }),
        name: str(o, "name", displayName), platform: str(o, "platform", displayName),
      };
    }
    case "pair_abort":
      return { t: raw.t, reason: str(exactFields(raw, ["t", "reason"], "pair_abort"), "reason", abortCode) };
    default:
      return fail("unknown pairing message");
  }
}

class PeerAbort extends ProtocolError {}

function pairRelay(mode: PairMode): string | undefined {
  return mode.kind === "code" ? mode.code.relay : mode.relay;
}

function relayOrigin(relay: string): string {
  const url = new URL(pairRelayUrl(relay));
  if (url.protocol !== "wss:" && !isRelayLoopback(url.hostname)) return fail("pairing relay must use TLS");
  return url.origin;
}

export function pairingContext(mode: RemotePairMode, proto: 0 | 1 = 0): Uint8Array {
  const { rv, relay } = mode.kind === "code" ? mode.code : mode;
  if (mode.kind === "sas" && (rv.length !== 16 || !isAccountId(mode.account) || !isDeviceId(mode.joiner))) {
    return fail("invalid sign-in pairing binding");
  }
  if (mode.kind === "sponsor_invite" && rv.length !== 16) return fail("invalid sponsor invitation");
  return canonicalBytes({
    v: 0, t: "pair_ci", mode: mode.kind, relay: relayOrigin(relay), rv: b64u(rv),
    account: mode.kind === "sas" ? mode.account : null,
    joiner: mode.kind === "sas" ? mode.joiner : null,
    ...(proto === 1 && { proto: 1 }),
  });
}

function invitationId(mode: RemotePairMode, role: PairRole, device: DeviceIdentity): string {
  const { relay, rv } = mode.kind === "code" ? mode.code : mode;
  // Word rendezvous values are only 22 bits. Distinguish different phrases with
  // the same prefix, without storing a verifier for the word secret.
  const salt = mode.kind === "code" && mode.code.secret.length !== 32 ? mode.code.secret : new Uint8Array();
  const context = canonicalBytes({ v: 0, t: "pair_invitation", role, mode: mode.kind, relay: relayOrigin(relay), rv: b64u(rv) });
  return b64u(hkdfSha256(device.sign.seed, salt, context, 32));
}

async function handshake(
  link: PairLink, mode: RemotePairMode, role: PairRole, signal: AbortSignal,
): Promise<{ channel: PairChannel; sas?: string }> {
  const rv = mode.kind === "code" ? mode.code.rv : mode.rv;
  const ci = pairingContext(mode, link.proto === 1 ? 1 : 0);
  const cpace = startCPace(role === "joiner" ? "initiator" : "responder",
    mode.kind === "code" ? mode.code.secret : new Uint8Array(), ci, pairingSessionId(rv));
  const reveal = mode.kind !== "code" && role === "joiner";
  try {
    let peer: Uint8Array;
    if (mode.kind === "code") {
      link.send(cpace.share);
      peer = await link.receive(signal);
    } else if (reveal) {
      link.send(pairShareCommitment(cpace.share));
      peer = await link.receive(signal);
    } else {
      const commit = await link.receive(signal);
      if (commit.length !== 32) return fail("invalid pairing commitment", "bad_share");
      link.send(cpace.share);
      peer = await link.receive(signal);
      if (!equalBytes(commit, pairShareCommitment(peer))) return fail("pairing share does not match its commitment", "bad_share");
    }
    let isk: Uint8Array;
    try { isk = cpace.finish(peer); } catch { return fail("invalid CPace share", "bad_share"); }
    try {
      if (reveal) link.send(cpace.share);
      return { channel: new PairChannel(isk, role), ...(mode.kind !== "code" && { sas: pairSas(isk) }) };
    } finally {
      isk.fill(0);
    }
  } finally {
    cpace.dispose();
  }
}

async function runPair<T>(
  opts: PairEndpoint & { device: DeviceIdentity }, role: PairRole,
  flow: (io: { send(message: PairMessage): void; expect<K extends PairMessage["t"]>(type: K, deadline?: AbortSignal): Promise<Extract<PairMessage, { t: K }>>;
    signal: AbortSignal; requireLive(): void; closeLink(): void; sas?: string; proto: number }) => Promise<T>,
): Promise<T> {
  const { link, mode } = opts;
  const rendezvous = "waitForPeer" in link ? link as RendezvousLink : undefined;
  const now = Date.now();
  const invitationExpiry = mode.kind === "code" ? mode.code.expiresAt : mode.kind === "local" ? undefined : mode.expiresAt;
  const expiresAt = Math.min(now + PAIR_TTL_MS, rendezvous?.expiresAt ?? Infinity,
    invitationExpiry ?? Infinity);
  const deadline = new AbortController();
  const expired = () => deadline.abort(new ProtocolError("expired", "pairing code expired"));
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(expired, Math.max(0, expiresAt - now));
  let channel: PairChannel | undefined;
  let linkOpen = true;
  const closeLink = () => {
    if (!linkOpen) return;
    linkOpen = false;
    link.close();
  };
  const requireLive = () => {
    if (Date.now() >= expiresAt) expired();
    signal.throwIfAborted();
    if (linkOpen) link.requireLive?.();
  };
  const send = (message: PairMessage) => {
    requireLive();
    const plain = canonicalBytes(message);
    try { link.send(channel ? channel.seal(plain) : plain); } finally { if (channel) plain.fill(0); }
  };
  try {
    if ((invitationExpiry !== undefined && !Number.isSafeInteger(invitationExpiry)) ||
        !Number.isSafeInteger(expiresAt)) return fail("invalid pairing expiry");
    if (role === "joiner" && mode.kind === "code" && invitationExpiry === undefined) {
      return fail("joining requires the issuer's local pairing expiry");
    }
    if (mode.kind !== "local") {
      opts.signal?.throwIfAborted();
      const claim = opts.claimInvitation ?? fail("remote pairing requires durable invitation storage");
      const claimed = await waitForPair(Promise.resolve(claim(invitationId(mode, role, opts.device))), signal);
      requireLive();
      if (!claimed) return fail("pairing invitation was already used", "rv_busy");
    }
    requireLive();
    await rendezvous?.waitForPeer(signal);
    requireLive();
    const secured = mode.kind === "local" ? undefined : await handshake(link, mode, role, signal);
    channel = secured?.channel;
    return await flow({
      send, signal, requireLive, closeLink, proto: link.proto ?? 0, ...(secured?.sas !== undefined && { sas: secured.sas }),
      async expect(type, deadline = signal) {
        const bytes = await link.receive(deadline);
        let plain: Uint8Array;
        try { plain = channel ? channel.open(bytes) : bytes; }
        catch { return fail("pairing message did not authenticate", "pair_auth"); }
        let message: PairMessage;
        try { message = parsePairMessage(parseJson(plain, "pairing message")); }
        finally { if (channel) plain.fill(0); }
        if (message.t === "pair_abort") throw new PeerAbort(message.reason, `peer aborted pairing (${message.reason})`);
        if (message.t !== type) return fail("unexpected pairing message");
        return message as Extract<PairMessage, { t: typeof type }>;
      },
    });
  } catch (error) {
    if (linkOpen && !(error instanceof PeerAbort) && (channel || mode.kind === "local")) {
      try {
        const reason = error instanceof ProtocolError && abortCode(error.code) ? error.code : "failed";
        send({ t: "pair_abort", reason });
      } catch { /* A closed or unauthenticated channel is burned by closing its transport. */ }
    }
    throw error;
  } finally {
    clearTimeout(timer);
    deadline.abort();
    channel?.close();
    closeLink();
  }
}

function sameAdd(entry: unknown, request: JoinRequest): entry is AddEntry {
  return isObj(entry) && entry.op === "add" && entry.device === request.device &&
    entry.role === request.role && entry.sign === request.sign && entry.box === request.box;
}

type JoinPublisher = Pick<SponsorOptions, "device" | "list" | "keys" | "fetchList" |
  "append" | "grant" | "grants" | "persistList" | "now">;

function eligibleKeys(opts: JoinPublisher, role: JoinRequest["role"]): readonly CommittedKey[] {
  const { list } = opts;
  const keys = opts.keys();
  const accountKeys = new Map(keys.filter((key) => key.scope === list.account).map((key) => [key.key, key]));
  const grants: CommittedKey[] = [];
  for (const entry of list.entries) {
    if (entry.op !== "key") continue;
    const key = accountKeys.get(entry.key);
    if (!key) return fail("sponsor does not hold a committed account key", "missing_key");
    grants.push(key);
  }
  if (role === "client") grants.push(...keys.filter((key) => key.scope !== list.account));
  for (const key of grants) {
    verifyKeyAuthority(list, key);
    if (key.secret.length !== 32 || keyCommit(key.secret) !== key.commit) fail("sponsor key does not match the commitment", "key_conflict");
  }
  return grants;
}

/** The relay holds at most 32 unanswered messages of a connection. */
const GRANTS_AT_ONCE = 16;
/**
 * All devices of an account share 250 messages a second, and the relay cuts every one of them beyond that. A
 * conversation has a key for each device that ever left the account, so there can be thousands.
 */
const GRANTS_EVERY_MS = 200;
/** How long the joiner waits for the keys of conversations before it is in. The others follow. */
const THREAD_KEYS_FIRST_MS = 3_000;
/** How long the joiner waits before it looks whether an interrupted sponsor had let it in. */
const CUT_PAUSE_MS = 2_000;
/** Why a sponsor does not let a device in, as opposed to what may happen after it did. */
const REFUSALS = ["declined", "duplicate_device", "revoked", "wrong_account", "wrong_device", "pair_auth"];

async function appendJoin(opts: JoinPublisher, request: JoinRequest, signal: AbortSignal, requireLive?: () => void): Promise<void> {
  const { list, device } = opts;
  for (;;) {
    signal.throwIfAborted();
    requireLive?.();
    list.requireOpen();
    list.requireActive(device.device, "client");
    const existing = list.get(request.device);
    if (existing) {
      // A prior confirmed attempt may have stored the add before losing the grant acknowledgement.
      if (!sameAdd(list.entries[existing.addedSeq - 1], request)) return fail("device is already in the account", "duplicate_device");
      list.requireActive(request.device);
      return;
    }

    eligibleKeys(opts, request.role);
    const entry = addEntry(list, deviceSigner(device), request, (opts.now ?? Date.now)());
    try { await opts.append(entry, signal); }
    catch (error) {
      if (!(error instanceof ProtocolError) || error.code !== "seq_conflict") throw error;
      const entries = await opts.fetchList(list.account, signal);
      signal.throwIfAborted();
      try {
        for (const remote of entries) list.appendFromRelay(remote);
      } finally { opts.persistList?.(); }
      if (list.head!.seq < entry.seq) throw error;
      continue;
    }
    list.appendFromRelay(entry);
    opts.persistList?.();
    return;
  }
}

function checkJoinRequest(list: DeviceList, request: JoinRequest): void {
  verifyJoinRequest(list.account, request);
  // Ed25519 proof binds the box bytes but does not establish that X25519 can
  // use them. Reject low-order keys before adding a device that cannot receive grants.
  try { x25519SharedSecret(new Uint8Array(32), fromB64u(request.box)).fill(0); }
  catch { return fail("join request contains an unusable box key", "bad_box_key"); }
}

const pause = (ms: number, signal: AbortSignal) => waitForPair(new Promise<void>((done) => { setTimeout(done, Math.max(0, ms)); }), signal);

async function publishJoin(
  opts: JoinPublisher, request: JoinRequest, signal: AbortSignal, requireLive?: () => void, joined?: (ckpt: Checkpoint) => AbortSignal,
): Promise<Checkpoint> {
  const { list, device } = opts;
  await appendJoin(opts, request, signal, requireLive);
  const recipient = { id: request.device, box: fromB64u(request.box) };
  const keys = eligibleKeys(opts, request.role);
  const atOnce = opts.grants ? GRANTS_AT_ONCE : 1;
  const started = performance.now();
  for (let next = 0; next < keys.length; next += atOnce) {
    if (joined && next > 0 && keys[next]!.scope !== list.account && performance.now() - started >= THREAD_KEYS_FIRST_MS) {
      signal = joined(list.checkpoint());
      joined = undefined;
    }
    const sent = performance.now();
    signal.throwIfAborted();
    list.requireActive(device.device, "client");
    list.requireActive(request.device);
    const batch = keys.slice(next, next + atOnce).map((key) => buildGrant(key, recipient, device, list));
    if (opts.grants) await opts.grants(batch, signal);
    else await opts.grant(batch[0]!, signal);
    if (opts.grants && next + atOnce < keys.length) await pause(sent + GRANTS_EVERY_MS - performance.now(), signal);
  }
  signal.throwIfAborted();
  list.requireOpen();
  list.requireActive(device.device, "client");
  list.requireActive(request.device);
  const ckpt = list.checkpoint();
  joined?.(ckpt);
  return ckpt;
}

/** Publish a join request from a machine on an already verified same-host connection. */
export function enrollLocalMachine(
  opts: JoinPublisher, request: JoinRequest, signal: AbortSignal,
): Promise<Checkpoint> {
  signal.throwIfAborted();
  if (request.role !== "machine") return fail("local handoff requires a machine", "wrong_role");
  checkJoinRequest(opts.list, request);
  return publishJoin(opts, request, signal);
}

export function runPairSponsor(opts: SponsorOptions): Promise<Checkpoint> {
  return runPair(opts, "sponsor", async ({ send, expect, signal, requireLive, sas, proto }) => {
    const { list, device, mode } = opts;
    list.requireOpen();
    list.requireActive(device.device, "client");
    if (mode.kind === "sas" && mode.account !== list.account) return fail("sign-in belongs to another account", "wrong_account");
    let approvedPreview: PairPreview | undefined;
    if (sas !== undefined && proto === 1) {
      const preview = await expect("join_preview");
      if (mode.kind === "sas" && preview.device !== mode.joiner) return fail("preview is from a different joiner", "wrong_device");
      if (preview.role !== (mode.kind === "sas" ? mode.role ?? "client" : "machine")) {
        return fail("role is not allowed for this pairing mode");
      }
      if (opts.confirmPreview) {
        const stopReading = new AbortController();
        const approval = AbortSignal.any([signal, stopReading.signal]);
        try {
          const accepted = await Promise.race([
            waitForPair(Promise.resolve(opts.confirmPreview({
              device: preview.device, role: preview.role, name: preview.name, platform: preview.platform,
              sas, choices: decoySasCodes(sas),
            }, approval)), approval),
            expect("pair_abort", approval),
          ]);
          if (!accepted) return fail("pairing declined", "declined");
          approvedPreview = preview;
        } finally {
          stopReading.abort();
        }
      } else {
        const stopReading = new AbortController();
        const approval = AbortSignal.any([signal, stopReading.signal]);
        try {
          const accepted = await Promise.race([
            waitForPair(Promise.resolve(opts.compareSas?.(sas, approval) ?? false), approval),
            expect("pair_abort", approval),
          ]);
          if (!accepted) return fail("pairing declined", "declined");
        } finally {
          stopReading.abort();
        }
      }
    } else if (sas !== undefined) {
      const stopReading = new AbortController();
      const approval = AbortSignal.any([signal, stopReading.signal]);
      try {
        const accepted = await Promise.race([
          waitForPair(Promise.resolve(opts.compareSas?.(sas, approval) ?? false), approval),
          expect("pair_abort", approval),
        ]);
        if (!accepted) return fail("pairing declined", "declined");
      } finally {
        stopReading.abort();
      }
    }
    const relay = pairRelay(mode) ?? fail("the sponsor must specify the relay");
    list.requireOpen();
    list.requireActive(device.device, "client");
    const hint = proto === 1 && opts.accountHint && accountHintValue(opts.accountHint) ? opts.accountHint : undefined;
    send({ t: "pair_offer", account: list.account, ckpt: list.checkpoint(), relay, ...(hint !== undefined && { accountHint: hint }) });
    const request = await expect("join_request");
    if (request.account !== list.account) return fail("join request is for another account", "wrong_account");
    if (mode.kind === "sas" && request.device !== mode.joiner) return fail("request is from a different joiner", "wrong_device");
    if (mode.kind !== "code" && request.role !== (mode.kind === "sas" ? mode.role ?? "client" : "machine")) {
      return fail("role is not allowed for this pairing mode");
    }
    if (approvedPreview && (
      request.device !== approvedPreview.device || request.role !== approvedPreview.role ||
      request.name !== approvedPreview.name || request.platform !== approvedPreview.platform
    )) {
      return fail("join request did not match approved preview", "preview_mismatch");
    }
    checkJoinRequest(list, request);
    const peer = new AbortController();
    const approval = AbortSignal.any([signal, peer.signal]);
    // The joiner can abort or disconnect while the person is deciding. After
    // join_request, the only allowed inbound channel message is pair_abort.
    void expect("pair_abort", approval).catch((error: unknown) => {
      if (!approval.aborted) peer.abort(error);
    });
    try {
      if (!approvedPreview && !(await waitForPair(Promise.resolve(opts.confirm(request, approval)), approval))) {
        return fail("pairing declined", "declined");
      }
      return await publishJoin(opts, request, approval, requireLive, (ckpt) => {
        send({ t: "pair_done", account: list.account, ckpt });
        // The joiner leaves now, and gets the other keys all the same.
        return signal;
      });
    } finally {
      peer.abort();
    }
  });
}

export function runPairJoiner(opts: JoinerOptions): Promise<PairResult> {
  return runPair(opts, "joiner", async ({ send, expect, signal, requireLive, closeLink, sas, proto }) => {
    const { mode } = opts;
    if (mode.kind === "sas" && (opts.device.role !== (mode.role ?? "client") || opts.device.device !== mode.joiner)) {
      return fail("sign-in pairing is bound to a different device", "wrong_device");
    }
    let offer: Extract<PairMessage, { t: "pair_offer" }>;
    if (sas === undefined) offer = await expect("pair_offer");
    else if (proto === 1) {
      send(parsePairMessage({
        t: "join_preview", device: opts.device.device, role: opts.device.role, name: opts.name, platform: opts.platform,
      }));
      if (opts.onSas) {
        opts.onSas(sas);
        offer = await expect("pair_offer");
      } else {
        const stopReading = new AbortController();
        const approval = AbortSignal.any([signal, stopReading.signal]);
        try {
          const confirm = (async () => {
            if (!(await waitForPair(Promise.resolve(opts.compareSas?.(sas, approval) ?? false), approval))) {
              return fail("pairing declined", "declined");
            }
          })();
          const receive = async () => {
            const pending = await expect("pair_offer", approval);
            await Promise.race([confirm, expect("pair_abort", approval)]);
            return pending;
          };
          [offer] = await Promise.all([receive(), confirm]);
        } finally {
          stopReading.abort();
        }
      }
    } else {
      const stopReading = new AbortController();
      const approval = AbortSignal.any([signal, stopReading.signal]);
      try {
        const confirm = (async () => {
          if (!(await waitForPair(Promise.resolve(opts.compareSas?.(sas, approval) ?? false), approval))) {
            return fail("pairing declined", "declined");
          }
        })();
        const receive = async () => {
          const pending = await expect("pair_offer", approval);
          // The sponsor may send its offer first. Keep watching for an abort or
          // disconnect while holding the offer until the local decision.
          await Promise.race([confirm, expect("pair_abort", approval)]);
          return pending;
        };
        [offer] = await Promise.all([receive(), confirm]);
      } finally {
        stopReading.abort();
      }
    }
    const relay = pairRelay(mode) ?? offer.relay;
    if (relayOrigin(offer.relay) !== relayOrigin(relay)) return fail("sponsor offered a different relay");
    if ((mode.kind === "sas" || mode.kind === "local" && mode.account !== undefined) && offer.account !== mode.account) {
      return fail("sponsor offered a different account", "wrong_account");
    }
    const needOfferConfirmation = mode.kind === "sponsor_invite" ||
      (proto === 1 && mode.kind === "sas" && opts.device.role === "machine" && !!opts.confirmOffer);
    if (needOfferConfirmation) {
      if (opts.device.role !== "machine") return fail("sponsor invitations require a machine");
      const abort = new AbortController();
      const decision = AbortSignal.any([signal, abort.signal]);
      try {
        const confirmed = await Promise.race([
          waitForPair(Promise.resolve(opts.confirmOffer?.({
            account: offer.account, relay: relayOrigin(relay),
            ...(offer.accountHint !== undefined && { accountHint: offer.accountHint }),
          }, decision) ?? false), decision),
          expect("pair_abort", decision),
        ]);
        if (!confirmed) return fail("pairing declined", "declined");
      } finally { abort.abort(); }
    }
    const request = joinRequest(opts.device, offer.account);
    send(parsePairMessage({ t: "join_request", account: offer.account, ...request, name: opts.name, platform: opts.platform }));

    const finish = async (sent?: Checkpoint): Promise<PairResult> => {
      closeLink();
      const entries = await opts.fetchList(offer.account, signal, relay, sent ?? offer.ckpt);
      signal.throwIfAborted();
      const list = DeviceList.verify(entries, { account: offer.account, trusted: sent ?? offer.ckpt });
      list.acceptCheckpoint(offer.ckpt);
      const self = list.requireActive(request.device, request.role);
      const ckpt = sent ?? list.checkpoint();
      if (self.addedSeq > ckpt.seq || !sameAdd(list.entries[self.addedSeq - 1], request)) {
        return fail("pairing checkpoint does not include the requested device keys", "bad_add");
      }
      const result = { account: offer.account, ckpt, list, relay };
      requireLive();
      await opts.persist(result);
      return result;
    };
    let done: Extract<PairMessage, { t: "pair_done" }>;
    try {
      done = await expect("pair_done");
    } catch (error) {
      // The sponsor added this device, and lost its connection while it sent the keys of the conversations. The
      // account's own keys came before those, and are enough: `persist` checks that they are there.
      const refused = error instanceof ProtocolError && REFUSALS.includes(error.code);
      if (refused || mode.kind !== "sas" || request.role !== "client" || signal.aborted) throw error;
      closeLink();
      await pause(CUT_PAUSE_MS, signal);
      try { return await finish(); } catch { throw error; }
    }
    if (done.account !== offer.account) return fail("sponsor changed accounts", "wrong_account");
    if (done.ckpt.seq < offer.ckpt.seq) return fail("pairing checkpoint went backwards", "rollback");
    return await finish(done.ckpt);
  });
}
