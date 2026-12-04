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
import { bin, equalBytes, fail, isObj, parseJson, str } from "./wire.ts";

export type PairRequest = JoinRequest & { t: "join_request"; account: string; name: string; platform: string };
type PairMessage =
  | { t: "pair_offer"; account: string; ckpt: Checkpoint; relay: string }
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

export type SponsorOptions = PairEndpoint & {
  list: DeviceList;
  device: DeviceIdentity;
  /** Return every account and thread key currently held. */
  keys(): readonly CommittedKey[];
  fetchList: DeviceListReader;
  append(entry: AddEntry, signal: AbortSignal): Promise<void>;
  grant(envelope: GrantEnvelope, signal: AbortSignal): Promise<void>;
  confirm(request: PairRequest, signal: AbortSignal): boolean | Promise<boolean>;
  compareSas?(digits: string, signal: AbortSignal): boolean | Promise<boolean>;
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
  confirmOffer?(offer: { account: string; relay: string }, signal: AbortSignal): boolean | Promise<boolean>;
  compareSas?(digits: string, signal: AbortSignal): boolean | Promise<boolean>;
};

function accountCheckpoint(raw: unknown, account: string): Checkpoint {
  const ckpt = parseCheckpoint(raw);
  if (ckpt.account !== account) fail("pairing checkpoint is for another account", "wrong_account");
  return ckpt;
}

const displayName = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
const abortCode = (value: unknown) => typeof value === "string" && /^[a-z_]{1,64}$/.test(value);

function parsePairMessage(raw: unknown): PairMessage {
  if (!isObj(raw)) return fail("pairing message must be an object");
  switch (raw.t) {
    case "pair_offer": {
      const o = exactFields(raw, ["t", "account", "ckpt", "relay"], "pair_offer");
      const account = str(o, "account", isAccountId);
      return { t: raw.t, account, ckpt: accountCheckpoint(o.ckpt, account), relay: pairRelayUrl(str(o, "relay", (v) => typeof v === "string")) };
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

export function pairingContext(mode: RemotePairMode): Uint8Array {
  const { rv, relay } = mode.kind === "code" ? mode.code : mode;
  if (mode.kind === "sas" && (rv.length !== 16 || !isAccountId(mode.account) || !isDeviceId(mode.joiner))) {
    return fail("invalid sign-in pairing binding");
  }
  if (mode.kind === "sponsor_invite" && rv.length !== 16) return fail("invalid sponsor invitation");
  return canonicalBytes({
    v: 0, t: "pair_ci", mode: mode.kind, relay: relayOrigin(relay), rv: b64u(rv),
    account: mode.kind === "sas" ? mode.account : null,
    joiner: mode.kind === "sas" ? mode.joiner : null,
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
  const ci = pairingContext(mode);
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
    signal: AbortSignal; requireLive(): void; closeLink(): void; sas?: string }) => Promise<T>,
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
      send, signal, requireLive, closeLink, ...(secured?.sas !== undefined && { sas: secured.sas }),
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
  "append" | "grant" | "persistList" | "now">;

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

async function publishJoin(
  opts: JoinPublisher, request: JoinRequest, signal: AbortSignal, requireLive?: () => void,
): Promise<Checkpoint> {
  const { list, device } = opts;
  await appendJoin(opts, request, signal, requireLive);
  const recipient = { id: request.device, box: fromB64u(request.box) };
  for (const key of eligibleKeys(opts, request.role)) {
    signal.throwIfAborted();
    list.requireActive(device.device, "client");
    list.requireActive(request.device);
    await opts.grant(buildGrant(key, recipient, device, list), signal);
  }
  signal.throwIfAborted();
  list.requireOpen();
  list.requireActive(device.device, "client");
  list.requireActive(request.device);
  return list.checkpoint();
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
  return runPair(opts, "sponsor", async ({ send, expect, signal, requireLive, sas }) => {
    const { list, device, mode } = opts;
    list.requireOpen();
    list.requireActive(device.device, "client");
    if (mode.kind === "sas" && mode.account !== list.account) return fail("sign-in belongs to another account", "wrong_account");
    if (sas !== undefined) {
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
    send({ t: "pair_offer", account: list.account, ckpt: list.checkpoint(), relay });
    const request = await expect("join_request");
    if (request.account !== list.account) return fail("join request is for another account", "wrong_account");
    if (mode.kind === "sas" && request.device !== mode.joiner) return fail("request is from a different joiner", "wrong_device");
    if (mode.kind !== "code" && request.role !== (mode.kind === "sas" ? mode.role ?? "client" : "machine")) {
      return fail("role is not allowed for this pairing mode");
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
      if (!(await waitForPair(Promise.resolve(opts.confirm(request, approval)), approval))) {
        return fail("pairing declined", "declined");
      }
      const ckpt = await publishJoin(opts, request, approval, requireLive);
      send({ t: "pair_done", account: list.account, ckpt });
      return ckpt;
    } finally {
      peer.abort();
    }
  });
}

export function runPairJoiner(opts: JoinerOptions): Promise<PairResult> {
  return runPair(opts, "joiner", async ({ send, expect, signal, requireLive, closeLink, sas }) => {
    const { mode } = opts;
    if (mode.kind === "sas" && (opts.device.role !== (mode.role ?? "client") || opts.device.device !== mode.joiner)) {
      return fail("sign-in pairing is bound to a different device", "wrong_device");
    }
    let offer: Extract<PairMessage, { t: "pair_offer" }>;
    if (sas === undefined) offer = await expect("pair_offer");
    else {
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
    if (mode.kind === "sponsor_invite") {
      if (opts.device.role !== "machine") return fail("sponsor invitations require a machine");
      const abort = new AbortController();
      const decision = AbortSignal.any([signal, abort.signal]);
      try {
        const confirmed = await Promise.race([
          waitForPair(Promise.resolve(opts.confirmOffer?.({ account: offer.account, relay: relayOrigin(relay) }, decision) ?? false), decision),
          expect("pair_abort", decision),
        ]);
        if (!confirmed) return fail("pairing declined", "declined");
      } finally { abort.abort(); }
    }
    const request = joinRequest(opts.device, offer.account);
    send(parsePairMessage({ t: "join_request", account: offer.account, ...request, name: opts.name, platform: opts.platform }));

    const done = await expect("pair_done");
    if (done.account !== offer.account) return fail("sponsor changed accounts", "wrong_account");
    if (done.ckpt.seq < offer.ckpt.seq) return fail("pairing checkpoint went backwards", "rollback");
    closeLink();
    const entries = await opts.fetchList(offer.account, signal, relay, done.ckpt);
    signal.throwIfAborted();
    const list = DeviceList.verify(entries, { account: offer.account, trusted: done.ckpt });
    list.acceptCheckpoint(offer.ckpt);
    const self = list.requireActive(request.device, request.role);
    if (self.addedSeq > done.ckpt.seq || !sameAdd(list.entries[self.addedSeq - 1], request)) {
      return fail("pairing checkpoint does not include the requested device keys", "bad_add");
    }
    const result = { account: offer.account, ckpt: done.ckpt, list, relay };
    requireLive();
    await opts.persist(result);
    return result;
  });
}
