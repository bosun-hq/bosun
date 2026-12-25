// Only the verified list can authorize a metadata author. The scoped keyring supplies decryption keys.
import {
  authenticateMeta, buildMeta, compareHlc, mergeMeta, META_FUTURE_MS, ProtocolError,
  type Hlc, type MetaDraft, type MetaEnvelope, type MetaState, type MetaUpdate,
} from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import type { DeviceList } from "./device-list.ts";
import type { Keyring } from "./keys.ts";

export interface ThreadMetaContext { list: DeviceList; keyring: Keyring }
export type SourcedDraft = { author: string; value: MetaDraft; hlc: Hlc };

type ThreadMetaWriteContext = ThreadMetaContext & {
  author: DeviceIdentity; headEpoch: number;
  /** null identifies a verified top-level thread. Omission leaves its bootstrap parent unknown. */
  parentWriter?: string | null | undefined;
};

/** Check the applied key and its authenticated writer grant for either signing or retrying. */
export function requireThreadMetaKey(ctx: ThreadMetaWriteContext) {
  ctx.list.requireOpen();
  ctx.list.requireActive(ctx.author.device, "client");
  const { writer } = ctx.keyring;
  const key = ctx.keyring.current;
  if (!writer || !key) {
    throw new ProtocolError("missing_key", "Metadata requires a committed thread key for the applied epoch");
  }
  ctx.list.requireActive(writer, "machine");

  // The current writer only grants a key after processing its verified revocations. A client
  // re-sealing a historical key or a later account-key activation conveys no such evidence.
  const grantSeq = ctx.keyring.writerGrantSequence(key.key) ?? 0;
  const affected = grantSeq < ctx.list.revocationSeq && ctx.list.entriesAfter(grantSeq).some(entry =>
    entry.op === "revoke" && (ctx.list.get(entry.device)?.role === "client" ||
      (key.fromEpoch === 0 && (ctx.parentWriter === undefined || ctx.parentWriter === entry.device))));
  if (affected) throw new ProtocolError("rotation_pending", "Metadata is paused until the thread key rotates");
  if (key.fromEpoch > ctx.headEpoch) {
    throw new ProtocolError("missing_key", "Metadata requires a committed thread key for the applied epoch");
  }
  return key;
}

export function buildThreadMeta(update: MetaUpdate, ctx: ThreadMetaWriteContext): MetaEnvelope {
  const key = requireThreadMetaKey(ctx);
  return buildMeta({
    thread: ctx.keyring.scope, key: { id: key.key, key: key.secret },
    author: { deviceId: ctx.author.device, signingSeed: ctx.author.sign.seed }, update,
  });
}

/**
 * Authenticate a live envelope or snapshot proof. A signed envelope may be kept while waiting for a grant or
 * epoch boundary. A historical key is eligible because meta has no epoch of its own.
 */
export function authenticateThreadMeta(raw: unknown, ctx: ThreadMetaContext): {
  envelope: MetaEnvelope; open(headEpoch: number): MetaUpdate | null | undefined;
} {
  ctx.list.requireOpen();
  const proof = authenticateMeta(raw, {
    thread: ctx.keyring.scope, activeClientKey: author => ctx.list.requireActive(author, "client").sign,
  });
  return {
    envelope: proof.envelope,
    open(headEpoch) {
      // A deferred proof can outlive the list view that first authenticated it.
      ctx.list.requireOpen();
      ctx.list.requireActive(proof.envelope.author, "client");
      const { writer } = ctx.keyring;
      if (!writer) return undefined;
      const authority = ctx.list.requireKnown(writer, "machine");
      const key = ctx.keyring.get(proof.envelope.key);
      if (authority.revokedSeq !== undefined) {
        const cutoff = ctx.list.cutoff(writer, ctx.keyring.scope);
        const kept = cutoff?.keys.find(entry => entry.key === proof.envelope.key);
        if (!cutoff || !kept || (key && (key.commit !== kept.commit || key.fromEpoch !== kept.fromEpoch))) {
          throw new ProtocolError("revoked_device", "Metadata key is outside the revoked writer's cutoff");
        }
        headEpoch = Math.min(headEpoch, cutoff.epoch);
      }
      return key && key.fromEpoch <= headEpoch ? proof.open(key.secret) : undefined;
    },
  };
}

/** Stage signed sources without changing storage. Replay and snapshot loading use the same admission rules. */
export function stageThreadMetaProofs(raws: Iterable<unknown>, ctx: ThreadMetaContext, headEpoch: number): MetaEnvelope[] {
  ctx.list.requireOpen();
  const envelopes: MetaEnvelope[] = [];
  for (const raw of raws) {
    try {
      const proof = authenticateThreadMeta(raw, ctx);
      // An unknown field needs no storage. A known signature with a missing key or future epoch can be retried.
      if (proof.open(headEpoch) !== null) envelopes.push(proof.envelope);
    } catch (error) {
      if (!(error instanceof ProtocolError) || error.code === "fork") throw error;
    }
  }
  return envelopes;
}

export interface ThreadMetaView {
  fields: MetaState;
  newestDraft: SourcedDraft | null;
  /** Next time to project again for a future-clock value, using the same verified context. */
  retryAt: number | null;
}

export interface ReadProofAdmission {
  admitted: ReadonlySet<string>;
  remember(signature: string): void;
}

import { equalBytes } from "./wire.ts";

type VerifiedMetaCacheEntry = {
  thread: string;
  author: string;
  key: string;
  nonce: string;
  ct: string;
  authorSign: Uint8Array;
  keyCommit: string;
  update: MetaUpdate | null;
  approxBytes: number;
};

const VERIFIED_META_CACHE_MAX = 4096;
const VERIFIED_META_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const verifiedMetaCache = new Map<string, VerifiedMetaCacheEntry>();
let verifiedMetaCacheBytes = 0;

/** Clears cached verified metadata updates (call on account sign-out / reset). */
export function clearVerifiedMetaCache(): void {
  verifiedMetaCache.clear();
  verifiedMetaCacheBytes = 0;
}

function cloneMetaUpdate(update: MetaUpdate | null): MetaUpdate | null {
  if (!update) return null;
  const hlc = { ...update.hlc };
  if (update.field === "readUpTo") {
    return { ...update, hlc, value: { ...update.value } };
  }
  if (update.field.startsWith("draft:")) {
    const draft = update.value as MetaDraft | null;
    return {
      field: update.field as `draft:${string}`,
      hlc,
      value: draft
        ? {
            text: draft.text,
            refs: draft.refs.map(r => ({ ...r })),
            attachments: draft.attachments.map(a => ({ ...a })),
          }
        : null,
    };
  }
  return { ...structuredClone(update), hlc };
}

function isExactCachedMetaEnvelope(raw: unknown, sig: string, entry: VerifiedMetaCacheEntry): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  if (
    o.v !== 0 || o.t !== "meta" || o.sig !== sig ||
    o.thread !== entry.thread || o.author !== entry.author ||
    o.key !== entry.key || o.nonce !== entry.nonce || o.ct !== entry.ct
  ) return false;
  const proto = Object.getPrototypeOf(o);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.keys(o).length === 8;
}

function cacheVerifiedMeta(sig: string, entry: VerifiedMetaCacheEntry): void {
  if (entry.approxBytes > VERIFIED_META_CACHE_MAX_BYTES / 4) return;
  const prev = verifiedMetaCache.get(sig);
  if (prev) {
    verifiedMetaCacheBytes -= prev.approxBytes;
    verifiedMetaCache.delete(sig);
  }
  while (
    verifiedMetaCache.size >= VERIFIED_META_CACHE_MAX ||
    (verifiedMetaCacheBytes + entry.approxBytes > VERIFIED_META_CACHE_MAX_BYTES && verifiedMetaCache.size > 0)
  ) {
    const oldest = verifiedMetaCache.keys().next().value;
    if (oldest === undefined) break;
    const removed = verifiedMetaCache.get(oldest);
    if (removed) verifiedMetaCacheBytes -= removed.approxBytes;
    verifiedMetaCache.delete(oldest);
  }
  verifiedMetaCache.set(sig, entry);
  verifiedMetaCacheBytes += entry.approxBytes;
}

/** Fold independently verified source envelopes from live traffic, storage, or a snapshot. */
export function projectThreadMeta(raws: Iterable<unknown>, ctx: ThreadMetaContext, headEpoch: number,
  now = Date.now(), readProofs?: ReadProofAdmission): ThreadMetaView {
  ctx.list.requireOpen();
  let fields: MetaState = {};
  let retryAt: number | null = null;
  const writer = ctx.keyring.writer;
  const writerInfo = writer ? ctx.list.get(writer) : undefined;
  const writerCutoff = writer && writerInfo?.revokedSeq !== undefined ? ctx.list.cutoff(writer, ctx.keyring.scope) : undefined;
  for (const raw of raws) {
    try {
      let sig: string | undefined;
      let update: MetaUpdate | null | undefined;
      const rawSig = (typeof raw === "object" && raw !== null && typeof (raw as { sig?: unknown }).sig === "string")
        ? (raw as { sig: string }).sig : undefined;
      const cached = rawSig ? verifiedMetaCache.get(rawSig) : undefined;
      if (cached && rawSig && isExactCachedMetaEnvelope(raw, rawSig, cached) && cached.thread === ctx.keyring.scope) {
        // Re-verify mutable list/keyring/revocation/epoch constraints in O(1).
        const author = ctx.list.requireActive(cached.author, "client");
        if (equalBytes(author.sign, cached.authorSign)) {
          if (!writer) continue;
          const authority = ctx.list.requireKnown(writer, "machine");
          const key = ctx.keyring.get(cached.key);
          let effectiveHead = headEpoch;
          if (authority.revokedSeq !== undefined) {
            const kept = writerCutoff?.keys.find(entry => entry.key === cached.key);
            if (!writerCutoff || !kept || (key && (key.commit !== kept.commit || key.fromEpoch !== kept.fromEpoch))) {
              throw new ProtocolError("revoked_device", "Metadata key is outside the revoked writer's cutoff");
            }
            effectiveHead = Math.min(effectiveHead, writerCutoff.epoch);
          }
          if (key && key.fromEpoch <= effectiveHead && key.commit === cached.keyCommit) {
            sig = rawSig;
            update = cloneMetaUpdate(cached.update);
          }
        }
      }
      if (sig === undefined) {
        const proof = authenticateThreadMeta(raw, ctx);
        sig = proof.envelope.sig;
        update = proof.open(headEpoch);
        if (update !== undefined) {
          const author = ctx.list.get(proof.envelope.author);
          const key = ctx.keyring.get(proof.envelope.key);
          if (author && key) {
            cacheVerifiedMeta(sig, {
              thread: proof.envelope.thread,
              author: proof.envelope.author,
              key: proof.envelope.key,
              nonce: proof.envelope.nonce,
              ct: proof.envelope.ct,
              authorSign: author.sign,
              keyCommit: key.commit,
              update: cloneMetaUpdate(update),
              approxBytes: proof.envelope.ct.length * 2 + 256,
            });
          }
        }
      }
      if (!update) continue;
      const eligibleAt = update.hlc.wall - META_FUTURE_MS;
      const admission = update.field === "readUpTo" ? readProofs : undefined;
      const admitted = admission?.admitted.has(sig);
      if (eligibleAt > now && !admitted) {
        retryAt = Math.min(retryAt ?? eligibleAt, eligibleAt);
        continue;
      }
      if (!admitted) admission?.remember(sig);
      fields = mergeMeta(fields, update);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      // A damaged, revoked or unauthorized proof cannot suppress other proofs.
    }
  }
  let newestDraft: SourcedDraft | null = null;
  for (const [field, update] of Object.entries(fields)) {
    if (field.startsWith("draft:") && update?.value &&
        (!newestDraft || compareHlc(update.hlc, newestDraft.hlc) > 0)) {
      newestDraft = { author: update.hlc.dev, value: update.value as MetaDraft, hlc: update.hlc };
    }
  }
  return { fields, newestDraft, retryAt };
}
