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

/** Fold independently verified source envelopes from live traffic, storage, or a snapshot. */
export function projectThreadMeta(raws: Iterable<unknown>, ctx: ThreadMetaContext, headEpoch: number,
  now = Date.now(), readProofs?: ReadProofAdmission): ThreadMetaView {
  ctx.list.requireOpen();
  let fields: MetaState = {};
  let retryAt: number | null = null;
  for (const raw of raws) {
    try {
      const proof = authenticateThreadMeta(raw, ctx);
      const update = proof.open(headEpoch);
      if (!update) continue;
      const eligibleAt = update.hlc.wall - META_FUTURE_MS;
      const admission = update.field === "readUpTo" ? readProofs : undefined;
      const admitted = admission?.admitted.has(proof.envelope.sig);
      if (eligibleAt > now && !admitted) {
        retryAt = Math.min(retryAt ?? eligibleAt, eligibleAt);
        continue;
      }
      if (!admitted) admission?.remember(proof.envelope.sig);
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
