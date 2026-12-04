import { stageThreadMetaProofs } from "@bosun/identity";
import {
  EMPTY_META_CURSOR, HlcClock, equalMetaCursor, isMetaDigest, META_PAGE_BYTES, metaEnvelopeDigest, parseMetaEnvelope,
  parseMetaStreamCursor, ProtocolError, type Hlc, type MetaEnvelope, type MetaStreamCursor,
} from "@bosun/protocol";
import type { VerifiedMetaPage, MetaReceipt, MetaRejection } from "../net/meta-pages";
import type { ProjectionContext, ProjectionStore } from "./record-projection";

const encoder = new TextEncoder();
const MAX_PENDING = 32;
const MAX_UNCERTAIN = 128;
const MAX_FAILED_EDITS = 1_024;
const MAX_SAMPLED_HEADS = 256;
const MAX_PENDING_BYTES = 2 * META_PAGE_BYTES;

type Pending = {
  digest: string; text: string; observed?: MetaStreamCursor; since?: MetaStreamCursor; uncertain?: true; reapplied?: true;
};
type Resigned = { envelope: MetaEnvelope; draftClock?: Hlc };
type SyncState = {
  revision: number;
  cursor: MetaStreamCursor;
  pending: Pending[];
  receipts: MetaReceipt[];
  failed?: (MetaRejection & { reason: "stale_key" })[];
  sampledHeads?: MetaStreamCursor[];
  draftClock?: Hlc;
};
export type MetaSyncWrite = { account: string; thread: string; revision: number; value: SyncState; replaceProofs?: true };
type MetadataStore = ProjectionStore & Required<Pick<ProjectionStore, "getSetting">>;
const keyFor = (thread: string) => `meta.resume.v0:${thread}`;

function present<T>(value: T | undefined): value is T { return value !== undefined; }

function fitsOutbox(pending: readonly Pending[], receipts: number): boolean {
  const uncertain = pending.filter(proof => proof.uncertain);
  const active = pending.filter(proof => !proof.uncertain);
  const bytes = (proofs: Pending[]) => proofs.reduce((size, proof) => size + proof.text.length, 0);
  return active.length + receipts <= MAX_PENDING && bytes(active) <= MAX_PENDING_BYTES &&
    uncertain.length <= MAX_UNCERTAIN && bytes(uncertain) <= MAX_PENDING_BYTES;
}

/** One revision for the stream cursor, publication state and atomically staged proofs. */
export class ThreadMetadataSync {
  private work: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly account: string,
    private readonly store: MetadataStore,
    private readonly context: (thread: string) => ProjectionContext,
  ) {}

  cursor(thread: string): Promise<MetaStreamCursor> {
    return this.serial(async () => (await this.read(thread)).cursor);
  }

  pending(thread: string): Promise<readonly Pending[]> {
    return this.serial(async () => (await this.read(thread)).pending.filter(proof => !proof.uncertain));
  }

  uncertain(thread: string): Promise<string[]> {
    return this.serial(async () => (await this.read(thread)).pending
      .filter(proof => proof.uncertain && !proof.observed && !proof.reapplied).map(proof => proof.digest));
  }

  reapply(thread: string, digest: string,
    sign: (source: MetaEnvelope, draftClock?: Hlc) => Promise<Resigned>): Promise<void> {
    return this.serial(async () => {
      const state = await this.read(thread);
      const original = state.pending.find(proof => proof.digest === digest);
      if (!original?.uncertain || original.observed) {
        throw new ProtocolError("invalid", "This metadata edit no longer has an uncertain outcome");
      }
      if (original.reapplied) return;
      const { envelope, draftClock } = await sign(parseMetaEnvelope(JSON.parse(original.text)), state.draftClock);
      await this.queueProof(thread, state, envelope, draftClock, original);
    });
  }

  queue(thread: string, envelope: MetaEnvelope): Promise<void> {
    return this.serial(async () => this.queueProof(thread, await this.read(thread), envelope));
  }

  queueDraft(thread: string, device: string, sign: (hlc: Hlc) => MetaEnvelope): Promise<void> {
    return this.serial(async () => {
      const state = await this.read(thread);
      const clock = new HlcClock(device);
      if (state.draftClock?.dev === device) clock.observe(state.draftClock);
      const draftClock = clock.tick();
      await this.queueProof(thread, state, sign(draftClock), draftClock);
    });
  }

  private async queueProof(thread: string, state: SyncState, envelope: MetaEnvelope, draftClock?: Hlc,
    replaced?: Pending): Promise<void> {
    const text = JSON.stringify(envelope);
    const digest = metaEnvelopeDigest(encoder.encode(text));
    if (state.pending.some(proof => proof.digest === digest)) return;
    if (state.failed?.some(proof => proof.digest === digest)) {
      throw new ProtocolError("stale_key", "A refused metadata edit requires a new signed update");
    }
    const pending = state.pending.map(proof => proof === replaced ? { ...proof, reapplied: true as const } : proof);
    pending.push({ digest, text, since: state.cursor });
    if (!fitsOutbox(pending, state.receipts.length)) {
      throw new ProtocolError("backpressure", "The metadata outbox is full");
    }
    await this.save(thread, state, { pending, ...(draftClock && { draftClock }) });
  }

  apply(thread: string, page: VerifiedMetaPage, epoch: number): Promise<void> {
    return this.serial(async () => {
      const state = await this.read(thread);
      if (!equalMetaCursor(state.cursor, page.after)) {
        throw new ProtocolError("meta_recovery", "The metadata cursor changed before the page was applied");
      }
      if (state.failed?.some(failure => page.rows.some(row => row.digest === failure.digest))) {
        throw new ProtocolError("meta_recovery", "Metadata replay contains a definitively refused proof");
      }
      // Every advertised head binds its position, including pages received before a restart.
      const sampledHeads: MetaStreamCursor[] = [];
      for (const sampled of state.sampledHeads ?? []) {
        if (page.head.seq < sampled.seq ||
            (page.head.seq === sampled.seq && !equalMetaCursor(page.head, sampled))) {
          throw new ProtocolError("meta_recovery", "The relay changed an advertised metadata head");
        }
        if (sampled.seq > page.next.seq) {
          sampledHeads.push(sampled);
          continue;
        }
        const row = page.rows[sampled.seq - page.after.seq - 1];
        if (!row || !equalMetaCursor(row.at, sampled)) {
          throw new ProtocolError("meta_recovery", "Metadata replay contradicts an earlier advertised head");
        }
      }
      if (page.head.seq > page.next.seq && sampledHeads.at(-1)?.seq !== page.head.seq) sampledHeads.push(page.head);
      if (sampledHeads.length > MAX_SAMPLED_HEADS) {
        throw new ProtocolError("meta_recovery", "Too many unresolved metadata heads");
      }
      const receipts = state.receipts.map(receipt => {
        if (receipt.at.seq > page.head.seq ||
            (receipt.at.seq === page.head.seq && !equalMetaCursor(receipt.at, page.head))) {
          throw new ProtocolError("meta_recovery", "The relay is behind a retained metadata receipt");
        }
        if (receipt.at.seq > page.next.seq) return receipt;
        const row = page.rows.find(row => row.at.seq === receipt.at.seq);
        if (!row || receipt.digest !== row.digest || !equalMetaCursor(receipt.at, row.at)) {
          throw new ProtocolError("meta_recovery", "Metadata replay contradicts a publication receipt");
        }
      }).filter(present);
      const pending = state.pending.map(proof => {
        const observed = proof.observed ?? page.rows.find(row => row.digest === proof.digest)?.at;
        return observed ? { ...proof, observed } : proof;
      });
      const proofs = page.rows.length ? stageThreadMetaProofs(page.rows.map(row => row.envelope), this.context(thread), epoch) : [];
      if (!page.rows.length && equalMetaCursor(page.next, state.cursor)) return;
      await this.save(thread, state, { receipts, pending, cursor: page.next, sampledHeads }, proofs);
    });
  }

  reset(thread: string, base: MetaStreamCursor, proofs: readonly MetaEnvelope[], epoch: number): Promise<void> {
    return this.serial(async () => {
      const state = await this.read(thread);
      if (base.seq <= state.cursor.seq || [...state.receipts.map(receipt => receipt.at), ...(state.sampledHeads ?? [])]
          .some(known => known.seq === base.seq && !equalMetaCursor(known, base))) {
        throw new ProtocolError("meta_recovery", "Metadata checkpoint contradicts verified history");
      }
      const staged = stageThreadMetaProofs(proofs, this.context(thread), epoch);
      await this.save(thread, state, {
        cursor: base,
        receipts: state.receipts.filter(receipt => receipt.at.seq > base.seq),
        sampledHeads: state.sampledHeads?.filter(head => head.seq > base.seq) ?? [],
      }, staged, true);
    });
  }

  receipt(thread: string, receipt: MetaReceipt): Promise<void> {
    return this.serial(async () => {
      const state = await this.read(thread);
      if (state.failed?.some(failure => failure.digest === receipt.digest)) {
        throw new ProtocolError("meta_recovery", "A receipt contradicts a definitive metadata refusal");
      }
      const prior = state.receipts.find(value => receipt.digest === value.digest);
      if (prior) {
        if (!equalMetaCursor(prior.at, receipt.at)) throw new ProtocolError("meta_recovery", "Conflicting metadata receipts");
        return;
      }
      const proof = state.pending.find(value => receipt.digest === value.digest);
      if (!proof) return; // This receipt cannot retire a different proof.
      const replayed = receipt.at.seq <= state.cursor.seq;
      if ((replayed && !proof.observed) || (proof.observed && !equalMetaCursor(proof.observed, receipt.at))) {
        throw new ProtocolError("meta_recovery", "The metadata receipt disagrees with verified replay");
      }
      if (!replayed && state.receipts.some(value => value.at.seq === receipt.at.seq)) {
        throw new ProtocolError("meta_recovery", "Two metadata receipts claim the same position");
      }
      await this.save(thread, state, {
        pending: state.pending.filter(value => value !== proof),
        receipts: replayed ? state.receipts : [...state.receipts, receipt],
      });
    });
  }

  reject(thread: string, rejection: MetaRejection): Promise<boolean> {
    return this.serial(async () => {
      const state = await this.read(thread);
      const proof = state.pending.find(value => value.digest === rejection.digest);
      if (rejection.reason === "outcome_unknown") {
        if (!proof || proof.uncertain) return false;
        const pending = state.pending.map(value => value === proof ? { ...value, uncertain: true as const } : value);
        if (!fitsOutbox(pending, state.receipts.length)) {
          throw new ProtocolError("meta_recovery", "Too many metadata edits with uncertain delivery");
        }
        await this.save(thread, state, { pending });
        return !proof.observed;
      }
      if (proof?.uncertain || proof?.observed || state.receipts.some(value => value.digest === rejection.digest)) {
        throw new ProtocolError("meta_recovery", "A definitive metadata refusal contradicts stored evidence");
      }
      if (!proof) return false;
      const failed = state.failed ?? [];
      if (failed.length >= MAX_FAILED_EDITS) {
        // Keep the existing evidence and the pending proof until scoped recovery.
        throw new ProtocolError("meta_recovery", "Too many definitive metadata refusals");
      }
      await this.save(thread, state, {
        pending: state.pending.filter(value => value !== proof),
        failed: [...failed, { ...rejection, reason: "stale_key" }],
      });
      return false;
    });
  }

  private async read(thread: string): Promise<SyncState> {
    const raw: unknown = await this.store.getSetting(this.account, keyFor(thread));
    if (raw == null) return { revision: 0, cursor: EMPTY_META_CURSOR, pending: [], receipts: [] };
    const state = raw as SyncState;
    if (!Number.isSafeInteger(state.revision) || state.revision < 1 ||
        !Array.isArray(state.pending) || !Array.isArray(state.receipts) ||
        state.pending.length + state.receipts.length > MAX_PENDING + MAX_UNCERTAIN) {
      throw new ProtocolError("meta_recovery", "Invalid stored metadata state");
    }
    parseMetaStreamCursor(state.cursor);
    const draftClock = state.draftClock;
    if (draftClock !== undefined && (!draftClock || typeof draftClock.dev !== "string" ||
        !Number.isSafeInteger(draftClock.wall) || draftClock.wall < 0 ||
        !Number.isSafeInteger(draftClock.n) || draftClock.n < 0)) {
      throw new ProtocolError("meta_recovery", "Invalid stored draft clock");
    }
    if (state.sampledHeads !== undefined) {
      if (!Array.isArray(state.sampledHeads) || state.sampledHeads.length > MAX_SAMPLED_HEADS) {
        throw new ProtocolError("meta_recovery", "Invalid stored metadata head assertions");
      }
      let previous = state.cursor.seq;
      for (const sampled of state.sampledHeads) {
        if (parseMetaStreamCursor(sampled).seq <= previous) {
          throw new ProtocolError("meta_recovery", "Invalid stored metadata head assertion order");
        }
        previous = sampled.seq;
      }
    }
    for (const proof of state.pending) {
      if (!proof || (proof.uncertain !== undefined && proof.uncertain !== true) ||
          (proof.reapplied !== undefined && (proof.reapplied !== true || !proof.uncertain)) ||
          typeof proof.text !== "string" || proof.text.length > META_PAGE_BYTES ||
          proof.digest !== metaEnvelopeDigest(encoder.encode(proof.text)) ||
          parseMetaEnvelope(JSON.parse(proof.text)).thread !== thread) {
        throw new ProtocolError("meta_recovery", "Invalid stored metadata proof");
      }
      if (proof.observed) parseMetaStreamCursor(proof.observed);
      if (proof.since) parseMetaStreamCursor(proof.since);
    }
    if (!fitsOutbox(state.pending, state.receipts.length)) {
      throw new ProtocolError("meta_recovery", "Invalid stored metadata outbox size");
    }
    for (const receipt of state.receipts) {
      if (!receipt || !isMetaDigest(receipt.digest) || parseMetaStreamCursor(receipt.at).seq <= state.cursor.seq) {
        throw new ProtocolError("meta_recovery", "Invalid stored metadata receipt");
      }
    }
    if (state.failed !== undefined) {
      if (!Array.isArray(state.failed) || state.failed.length > MAX_FAILED_EDITS) {
        throw new ProtocolError("meta_recovery", "Invalid stored metadata refusals");
      }
      const known = new Set([...state.pending, ...state.receipts].map(value => value.digest));
      for (const failure of state.failed) {
        if (!failure || Object.keys(failure).length !== 2 || !isMetaDigest(failure.digest) ||
            failure.reason !== "stale_key" || known.has(failure.digest)) {
          throw new ProtocolError("meta_recovery", "Invalid stored metadata refusal");
        }
        known.add(failure.digest);
      }
    }
    return state;
  }

  private save(thread: string, state: SyncState, changes: Partial<SyncState>, metaEnvelopes: MetaEnvelope[] = [], replaceProofs?: true): Promise<void> {
    return this.store.applyProjection({
      metaEnvelopes,
      metaSync: [{ account: this.account, thread, revision: state.revision,
        value: { ...state, ...changes, revision: state.revision + 1 }, ...(replaceProofs && { replaceProofs }) }],
    });
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.work.then(work);
    this.work = result.catch(() => {});
    return result;
  }
}
