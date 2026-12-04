import { canonicalBytes } from "@bosun/crypto";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import { authenticateThreadMeta, verifyMetadataCheckpoint, type ThreadMetaContext } from "@bosun/identity";
import {
  b64u, EMPTY_META_CURSOR, equalMetaCursor, mergeMeta, META_CHECKPOINT_MAX_PARTS,
  META_CHECKPOINT_PART_PLAINTEXT_BYTES, metaEnvelopeDigest, parseMetaCheckpoint, parseMetaStreamCursor, ProtocolError,
  sealMetaCheckpointPart, type MetaCheckpoint, type MetaEnvelope, type MetaStreamCursor, type MetaUpdate,
} from "@bosun/protocol";
import type { ClientIdentityPort } from "../identity";
import { RelayConnection, type RelayConnectionOptions, type RelayMessage } from "../net/relay-connection";
import type { VerifiedMetaPage } from "../net/meta-pages";
import type { ProjectionCursor } from "./record-projection";

type RecordHead = ProjectionCursor & { parentThread?: string | null };
type Options = Pick<RelayConnectionOptions, "url" | "allowInsecureLoopback" | "openSocket"> & {
  identity: ClientIdentityPort;
  thread: string;
  known: readonly MetaStreamCursor[];
  record: RecordHead;
  currentRecord(): Promise<RecordHead>;
  signal: AbortSignal;
  blobFetch?: typeof fetch;
  persist(checkpoint: MetaCheckpoint, proofs: readonly ProofEvidence[][]): Promise<void>;
};

const RPC_MS = 10_000;
const ATTEMPT_MS = 300_000;
const UNUSABLE_PROOF = new Set(["bad_signature", "wrong_author", "not_client", "revoked_device", "invalid", "decrypt_failed", "too_large"]);
const incomplete = () => new ProtocolError("meta_recovery", "Metadata compaction needs a complete verified prefix");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

type ProofSource = { at: MetaStreamCursor; digest: string } | { checkpoint: string };
type ProofEvidence = { proof: string; source: ProofSource };
type Candidate = { envelope: MetaEnvelope; update: MetaUpdate; bytes: number; evidence: ProofEvidence };

/**
 * Preserve each author's LWW winner at each clock boundary. An independently admitted
 * read position can survive a clock rollback, so preserve every distinct read proof.
 */
class PrefixProofs {
  private readonly candidates = new Map<string, Candidate>();
  private bytes = 0;

  add(raw: MetaEnvelope, context: ThreadMetaContext, epoch: number, source: ProofSource): void {
    let proof: ReturnType<typeof authenticateThreadMeta>;
    let update: MetaUpdate | null | undefined;
    try {
      proof = authenticateThreadMeta(raw, context);
      update = proof.open(epoch);
    } catch (error) {
      if (error instanceof ProtocolError && UNUSABLE_PROOF.has(error.code)) return;
      throw error;
    }
    if (update === undefined) throw new ProtocolError("missing_key", "A prefix proof needs a verified historical thread key");
    if (update === null) return;
    const id = update.field === "readUpTo"
      ? proof.envelope.sig
      : JSON.stringify([update.field, proof.envelope.author, update.hlc.wall]);
    const prior = this.candidates.get(id);
    if (prior) {
      const state = { [prior.update.field]: prior.update };
      if (mergeMeta(state, update) === state) return;
    }
    const canonical = canonicalBytes(proof.envelope);
    const bytes = canonical.length + 1;
    this.bytes += bytes - (prior?.bytes ?? 0);
    if (this.bytes > META_CHECKPOINT_MAX_PARTS * META_CHECKPOINT_PART_PLAINTEXT_BYTES) {
      throw new ProtocolError("too_large", "Metadata checkpoint proofs exceed the supported size");
    }
    this.candidates.set(id, {
      envelope: proof.envelope, update, bytes, evidence: { proof: metaEnvelopeDigest(canonical), source },
    });
  }

  seal(key: Uint8Array) {
    const parts: (ReturnType<typeof sealMetaCheckpointPart> & { evidence: ProofEvidence[] })[] = [];
    let proofs: MetaEnvelope[] = [];
    let evidence: ProofEvidence[] = [];
    let bytes = 1; // One byte for brackets after accounting for the unused first comma.
    const finish = () => {
      if (parts.length === META_CHECKPOINT_MAX_PARTS) {
        throw new ProtocolError("too_large", "Metadata checkpoint needs too many parts");
      }
      parts.push({ ...sealMetaCheckpointPart(proofs, key), evidence });
      proofs = [];
      evidence = [];
      bytes = 1;
    };
    for (const candidate of this.candidates.values()) {
      if (bytes + candidate.bytes > META_CHECKPOINT_PART_PLAINTEXT_BYTES) finish();
      proofs.push(candidate.envelope);
      evidence.push(candidate.evidence);
      bytes += candidate.bytes;
    }
    finish(); // An empty prefix projection is encoded as [].
    return parts;
  }
}

/**
 * Replay a fresh subscription to discover the installed floor even when the live
 * cursor is ahead of it. Keep the running projection and outbox on their own socket.
 */
export async function compactThreadMetadata(options: Options): Promise<{ base: MetaStreamCursor; installed: boolean }> {
  const { thread, identity, known, record } = options;
  const sign = identity.signMetadataCheckpoint?.bind(identity);
  if (!sign || !record.seq) throw incomplete();
  identity.requireMetaPublication(thread, record.epoch, record.parentThread);
  const context = identity.recordContext(thread);
  const listHead = context.list.checkpoint();
  const key = context.keyring.current;
  if (!key) throw incomplete();
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal, AbortSignal.timeout(ATTEMPT_MS)]);
  const guard = () => {
    if (signal.aborted) throw incomplete();
    const current = identity.recordContext(thread);
    if (!equalMetaCursor(current.list.checkpoint(), listHead)) throw incomplete();
    identity.requireMetaPublication(thread, record.epoch, record.parentThread);
    const currentKey = current.keyring.current;
    if (!currentKey || currentKey.key !== key.key || currentKey.commit !== key.commit) throw incomplete();
  };

  let from = EMPTY_META_CURSOR;
  let cursor = from;
  const anchors = new Map<number, MetaStreamCursor>();
  for (const anchor of known) {
    const prior = anchors.get(anchor.seq);
    if (prior && !equalMetaCursor(prior, anchor)) throw incomplete();
    anchors.set(anchor.seq, anchor);
  }
  const minTarget = Math.max(0, ...anchors.keys());
  const matchAnchor = (at: MetaStreamCursor) => {
    const anchor = anchors.get(at.seq);
    if (anchor && !equalMetaCursor(at, anchor)) throw incomplete();
  };
  let target: MetaStreamCursor | undefined;
  let proofs = new PrefixProofs();
  let recordCursor = record;
  let reconnectingForReset = false;
  let live = false;
  const ready = deferred<MetaStreamCursor>();
  let response: ((message: RelayMessage) => void) | undefined;
  const relay: RelayConnection = new RelayConnection({
    url: options.url,
    ...(options.allowInsecureLoopback !== undefined && { allowInsecureLoopback: options.allowInsecureLoopback }),
    ...(options.openSocket && { openSocket: options.openSocket }),
    minRetryMs: 10,
    identity: {
      account: identity.account, deviceId: identity.deviceId,
      signRelayChallenge: identity.signRelayChallenge.bind(identity),
      checkpoint: () => listHead,
      pause: () => {}, // The live transport owns the shared identity's readiness.
      syncDeviceList: async fetch => {
        guard();
        const remote = await fetch(identity.account, listHead.seq);
        if (!remote.head || remote.entries.length || !equalMetaCursor(remote.head, listHead)) throw incomplete();
        guard();
      },
      applyDeviceEntry: async () => { throw incomplete(); },
    },
    projection: {
      threads: async () => [], thread: async () => { throw incomplete(); }, subscribe: () => () => {},
      cursor: () => recordCursor,
      verifyRecord: raw => { identity.openRecord(thread, raw); },
      applyRecord: raw => {
        guard();
        if (raw.epoch !== record.epoch) throw incomplete();
        const { hash } = identity.openRecord(thread, raw);
        recordCursor = { ...recordCursor, epoch: raw.epoch, seq: raw.seq, headHash: b64u(hash) };
        return recordCursor;
      },
      applyFrame: () => {}, clearFrames: () => {},
    },
    metaSync: {
      cursor: () => cursor,
      async reset(_thread, raw, epoch) {
        guard();
        if (live || epoch !== record.epoch) throw incomplete();
        const frame = parseMetaCheckpoint(raw);
        matchAnchor(frame.from);
        const reset = await verifyMetadataCheckpoint(frame, context, cursor, epoch,
          (blob, bytes) => blobs.downloadCiphertext(blob, bytes, signal));
        matchAnchor(reset.base);
        const next = new PrefixProofs();
        for (const proof of reset.proofs) next.add(proof, context, epoch, { checkpoint: frame.sig });
        guard();
        from = cursor = reset.base;
        proofs = next;
        target = undefined;
        reconnectingForReset = true;
      },
      apply(_thread, page: VerifiedMetaPage, epoch) {
        guard();
        if (live) return; // Keep the frozen target while uploads are in progress.
        if (epoch !== record.epoch) throw incomplete();
        target ??= page.head;
        if (target.seq < minTarget) throw incomplete();
        for (const row of page.rows) {
          matchAnchor(row.at);
          if (row.at.seq === target.seq && !equalMetaCursor(row.at, target)) throw incomplete();
          if (row.at.seq <= target.seq) proofs.add(row.envelope, context, epoch, { at: row.at, digest: row.digest });
        }
        cursor = page.next;
      },
      receipt: () => {}, reject: () => {},
      ready() {
        guard();
        if (!target || target.seq > cursor.seq || !relay.metadataCompactionSubscription(thread)) throw incomplete();
        live = true;
        ready.resolve(target);
      },
    },
    onTransferReply: message => blobs.receive(message),
    onMessage(message) {
      if (message.t === "welcome" && (message.metaResume !== true || message.metaReject !== true || message.metaCompact !== true)) {
        throw incomplete();
      }
      response?.(message);
    },
    onIssue: () => controller.abort(),
  });
  const blobs: BlobTransfer = new BlobTransfer(
    options.url,
    message => relay.send(message),
    options.blobFetch,
    options.allowInsecureLoopback ? { allowInsecureLoopback: true } : undefined,
  );
  const onAbort = () => ready.reject(incomplete());
  const unsubscribe = relay.subscribe(event => {
    if (event.type !== "connection" || event.state !== "reconnecting") return;
    blobs.disconnect();
    if (reconnectingForReset) reconnectingForReset = false;
    else controller.abort();
  });

  async function exchange(write: RelayMessage, expected: string, base: MetaStreamCursor, deadline: AbortSignal) {
    if (deadline.aborted) throw incomplete();
    const reply = deferred<RelayMessage>();
    const abort = () => reply.reject(incomplete());
    const timer = setTimeout(abort, RPC_MS);
    deadline.addEventListener("abort", abort, { once: true });
    try {
      response = message => {
        if (message.thread !== thread) return;
        if (message.t === "error") {
          if (message.thread === thread && message.code === "meta_prune_disabled") {
            return reply.reject(new ProtocolError("meta_prune_disabled", "Metadata compaction is disabled by the relay"));
          }
          return abort();
        }
        if (message.t !== expected) return;
        try {
          if (!equalMetaCursor(parseMetaStreamCursor(message.base), base) ||
              Object.keys(message).length !== (expected === "meta_checkpoint_reserved" ? 5 : 4)) return abort();
        } catch { return abort(); }
        reply.resolve(message);
      };
      if (!relay.send(write)) abort();
      return await reply.promise;
    } finally {
      response = undefined;
      deadline.removeEventListener("abort", abort);
      clearTimeout(timer);
    }
  }

  let checkpoint: MetaCheckpoint | undefined;
  let reserveSent = false;
  let installed = false;
  try {
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    relay.follow(thread);
    relay.start();
    const base = await ready.promise;
    const nowRecord = await options.currentRecord();
    guard();
    if (record.epoch !== nowRecord.epoch || nowRecord.seq < recordCursor.seq ||
        (nowRecord.seq === recordCursor.seq && nowRecord.headHash !== recordCursor.headHash)) throw incomplete();
    if (base.seq === from.seq) return { base, installed: false };
    const parts = proofs.seal(key.secret);
    checkpoint = sign({
      v: 0, t: "meta_checkpoint", account: identity.account, thread, from, base,
      author: identity.deviceId, ckpt: listHead, key: key.key, parts: parts.map(value => value.part),
    }, nowRecord.epoch, nowRecord.parentThread);
    await options.persist(checkpoint, parts.map(value => value.evidence));
    guard();
    // Reserve the exact descriptors before uploading, including when replacing a checkpoint at full quota.
    reserveSent = true;
    const reserved = await exchange({ v: 0, t: "meta_checkpoint_reserve", checkpoint }, "meta_checkpoint_reserved", base, signal);
    const expiresAt = reserved.expiresAt;
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) throw incomplete();
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) throw incomplete();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, ATTEMPT_MS))]);
    for (const { part, ciphertext } of parts) {
      guard();
      await blobs.uploadCiphertext(part.blob, ciphertext, deadline);
    }
    guard();
    await exchange(checkpoint, "meta_checkpoint_stored", base, deadline);
    installed = true;
    return { base, installed: true };
  } finally {
    if (checkpoint && reserveSent && !installed) {
      try {
        await exchange({ v: 0, t: "meta_checkpoint_cancel", checkpoint }, "meta_checkpoint_cancelled", checkpoint.base, AbortSignal.timeout(RPC_MS));
      } catch {
        // A disconnected socket cannot cancel. The relay expires the exact reservation.
      }
    }
    signal.removeEventListener("abort", onAbort);
    unsubscribe();
    blobs.disconnect();
    relay.stop();
  }
}
