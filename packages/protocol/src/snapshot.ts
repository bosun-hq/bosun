import { foldReasoningDuration } from "./reasoning.ts";
import {
  canonicalBytes, canonicalize, isBlobId, isStorageId, MAX_BLOB_PLAINTEXT_BYTES, type BlobReference,
} from "@bosun/crypto";
import type { BlobTransfer } from "@bosun/crypto/blob-transfer";
import { b64u } from "./b64.ts";
import { ThreadCursor } from "./cursor.ts";
import { envelopeBytes, MAX_ENVELOPE_BYTES } from "./envelopes.ts";
import { parseMetaEnvelope } from "./meta.ts";
import { buildRecord, type OpenedRecord, type ThreadKey, type WriterKeys } from "./record.ts";
import type { MetaEnvelope, RecordBody, RecordEnvelope } from "./types.ts";
import { MAX_RECORD_ID_LENGTH, parseRecordBody, ProtocolError, WIDTH } from "./validate.ts";
import { progressTerminal, RUN_PROGRESS_MAX_BYTES, verifiedRunProgress } from "./run-progress.ts";

const MAX_STATE_PARTS = 16;
const MAX_META_PARTS = 4;
const MAX_STATE_BYTES = MAX_STATE_PARTS * MAX_BLOB_PLAINTEXT_BYTES;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const EMPTY_BLOB_ID = b64u(new Uint8Array(32));

/** BlobTransfer's BSB0 API. Upload resolves after commit. Download releases only fully verified plaintext. */
export type SnapshotBlobs = Pick<BlobTransfer, "upload" | "download">;

/** Stage via the same verifier used for live §6 replay. The returned proofs must be original envelopes. */
export type SnapshotMetaVerifier = (
  proofs: readonly MetaEnvelope[], epoch: number,
) => readonly MetaEnvelope[] | Promise<readonly MetaEnvelope[]>;

type SnapshotState = { inline: unknown[] } | { parts: BlobReference[]; items: number; bytes: number } | { carry: true };
type SnapshotMeta = { inline: unknown[] } | { parts: BlobReference[] };
export type SnapshotItem = RecordBody | { item: string; kind: "unsupported"; originalKind: string };
type Entry = { body: RecordBody | Record<string, unknown>; item: SnapshotItem };
type Batch = { start: number; end: number; bytes: number };
type SnapshotInput = {
  writer: WriterKeys;
  threadKey: ThreadKey;
  now: number;
  /** The latest verified original envelopes per field and author, selected by the §6 projector. */
  meta?: readonly MetaEnvelope[];
  rotation?: boolean;
  blobs?: SnapshotBlobs;
  maxEnvelopeBytes?: number;
  maxStateBytes?: number;
  maxPartBytes?: number;
};
type PreparedSnapshot = ReturnType<typeof buildRecord> & { notice?: "snapshot_too_large" };
type ApplyOptions = { verifyMeta?: SnapshotMetaVerifier | undefined; replay?: boolean };
type SnapshotRecord = Extract<OpenedRecord, { supported: true }>;
type StagedData = { carry: true } | { rows: Map<string, Entry>; proofs: MetaEnvelope[] };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function corrupt(message: string): never {
  throw new ProtocolError("snapshot_corrupt", message);
}

function unavailable(message: string): never {
  throw new ProtocolError("snapshot_unavailable", message);
}

function checkBoundary(body: RecordBody, envelope: RecordEnvelope): void {
  const { fromEpoch, upToSeq, headHash } = body.data;
  if (envelope.epoch < 1 || envelope.seq !== 1 || fromEpoch !== envelope.epoch - 1 || headHash !== envelope.prev ||
      !nonnegative(upToSeq) || upToSeq < 1) {
    throw new ProtocolError("bad_snapshot", "Snapshot does not match its epoch boundary");
  }
  if (envelopeBytes(envelope) > MAX_ENVELOPE_BYTES) {
    throw new ProtocolError("bad_snapshot", "Snapshot exceeds the wire envelope budget");
  }
}

function parsePart(part: unknown): BlobReference {
  if (!object(part)) corrupt("Invalid snapshot part reference");
  for (const key of Object.keys(part)) {
    if (key !== "blob" && key !== "fileKey" && key !== "size" && key !== "storageId") corrupt("Invalid snapshot part reference");
  }
  if (!isBlobId(part.blob) || !isBlobId(part.fileKey) ||
      !nonnegative(part.size) || part.size < 2 || part.size > MAX_BLOB_PLAINTEXT_BYTES ||
      (Object.hasOwn(part, "storageId") && !isStorageId(part.storageId))) {
    corrupt("Invalid snapshot part reference");
  }
  return {
    blob: part.blob, fileKey: part.fileKey, size: part.size,
    ...(Object.hasOwn(part, "storageId") && { storageId: part.storageId as string }),
  };
}

function parseParts(value: unknown, maxParts: number): BlobReference[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxParts) corrupt("Invalid snapshot part count");
  return value.map(parsePart);
}

function parseState(state: unknown, count: number): SnapshotState {
  if (closed(state, ["inline"]) && Array.isArray(state.inline)) return { inline: state.inline };
  if (closed(state, ["carry"]) && state.carry === true) return { carry: true };
  if (!closed(state, ["parts", "items", "bytes"]) || state.items !== count || !nonnegative(state.bytes)) {
    corrupt("Invalid snapshot state descriptor");
  }
  const parts = parseParts(state.parts, MAX_STATE_PARTS);
  if (state.bytes > MAX_STATE_BYTES || parts.reduce((bytes, part) => bytes + part.size, 0) !== state.bytes) {
    corrupt("Snapshot state byte total does not match its parts");
  }
  return { parts, items: count, bytes: state.bytes };
}

function parseMeta(meta: unknown): SnapshotMeta {
  if (closed(meta, ["inline"]) && Array.isArray(meta.inline)) return { inline: meta.inline };
  if (closed(meta, ["parts"])) return { parts: parseParts(meta.parts, MAX_META_PARTS) };
  return corrupt("Invalid snapshot meta descriptor");
}

function copyJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function supported(body: RecordBody): Entry {
  const copy = copyJson(body);
  return { body: copy, item: copy };
}

function unsupported(item: string, kind: string, body: Record<string, unknown>): Entry {
  return { body: copyJson(body), item: { item, kind: "unsupported", originalKind: kind } };
}

function addItems(result: Map<string, Entry>, items: unknown[], total: number, source: RecordEnvelope): void {
  if (items.length > total - result.size) corrupt("Snapshot item count exceeds its declared total");
  for (const item of items) {
    if (!object(item) || typeof item.item !== "string" || !item.item || result.has(item.item) || item.kind === "snapshot") {
      corrupt("Invalid or duplicate snapshot item");
    }
    if (item.kind === "run_progress") {
      const body = snapshotRunProgress(item, source);
      result.set(item.item, body ? supported(body) : unsupported(item.item, item.kind, { item: item.item, kind: item.kind }));
      continue;
    }
    try {
      result.set(item.item, supported(parseRecordBody(item)));
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      if (error.code !== "unknown_kind" && error.code !== "unknown_status") corrupt("Invalid snapshot item body");
      result.set(item.item, unsupported(item.item, String(item.kind), item));
    }
  }
}

/** Snapshots omit the original envelope. Bound fields that could differ from the opener. */
export function snapshotRunProgress(item: Record<string, unknown>, source: RecordEnvelope): RecordBody | undefined {
  const body = verifiedRunProgress(item);
  if (!body) return;
  try {
    const ciphertextBytes = canonicalBytes(item).byteLength + WIDTH.tag;
    const overhead = envelopeBytes({
      ...source, ct: "", key: "k".repeat(MAX_RECORD_ID_LENGTH), epoch: Number.MAX_SAFE_INTEGER, seq: Number.MAX_SAFE_INTEGER,
    });
    const wireBytes = overhead + Math.ceil(ciphertextBytes * 4 / 3);
    return wireBytes <= RUN_PROGRESS_MAX_BYTES ? body : undefined;
  } catch {
    return;
  }
}

function metaEnvelope(value: unknown, thread: string): MetaEnvelope {
  let envelope: MetaEnvelope;
  try {
    envelope = parseMetaEnvelope(value);
  } catch {
    corrupt("Snapshot meta must contain original signed envelopes");
  }
  if (envelope.thread !== thread) corrupt("Snapshot meta belongs to a different thread");
  return envelope;
}

async function loadBatch(part: BlobReference, budget: AbortSignal, blobs?: Pick<SnapshotBlobs, "download">): Promise<unknown[]> {
  if (!blobs) unavailable("Snapshot blob store is unavailable");
  let plaintext: Uint8Array;
  try {
    const signal = AbortSignal.any([budget, AbortSignal.timeout(30_000)]);
    signal.throwIfAborted();
    // Not Promise.withResolvers: the client's JS engine (and its type lib) predates it.
    let rejectAborted!: (reason: unknown) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAborted = reject; });
    const cancel = () => rejectAborted(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      plaintext = await Promise.race([blobs.download(part, signal), aborted]);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  } catch {
    unavailable("Snapshot part could not be fetched and verified");
  }
  if (plaintext.byteLength !== part.size) corrupt("Snapshot part length does not match its reference");
  try {
    const text = decoder.decode(plaintext);
    const entries: unknown = JSON.parse(text);
    if (Array.isArray(entries) && canonicalize(entries) === text) return entries;
  } catch {
    corrupt("Snapshot part failed verification or decoding");
  }
  return corrupt("Snapshot part is not a canonical JSON array");
}

type PlannedBatches = { batches: Batch[]; encoded: Uint8Array[] };

function planBatches(rows: readonly unknown[], limit: number, maxParts: number, totalLimit: number): PlannedBatches | undefined {
  const batches: Batch[] = [];
  const encoded: Uint8Array[] = new Array(rows.length);
  let start = 0;
  let bytes = 2;
  let total = 0;
  for (let index = 0; index < rows.length; index++) {
    const itemBytesBuf = canonicalBytes(rows[index]);
    encoded[index] = itemBytesBuf;
    const itemBytes = itemBytesBuf.byteLength;
    if (itemBytes + 2 > limit) return;
    if (bytes + 1 + itemBytes > limit && index > start) {
      batches.push({ start, end: index, bytes });
      total += bytes;
      if (batches.length === maxParts || total + 2 + itemBytes > totalLimit) return;
      start = index;
      bytes = 2;
    }
    bytes += itemBytes + (index === start ? 0 : 1);
    if (total + bytes > totalLimit) return;
  }
  if (rows.length > 0) batches.push({ start, end: rows.length, bytes });
  return { batches, encoded };
}

function batchBytes(batches: readonly Batch[]): number {
  return batches.reduce((total, batch) => total + batch.bytes, 0);
}

/** One independently parseable JCS array. It uses only the planned part's memory during upload. */
function encodeBatch(encoded: readonly Uint8Array[], { start, end, bytes }: Batch): Uint8Array {
  const result = new Uint8Array(bytes);
  result[0] = 0x5b;
  let offset = 1;
  for (let index = start; index < end; index++) {
    if (index > start) result[offset++] = 0x2c;
    const item = encoded[index]!;
    result.set(item, offset);
    offset += item.length;
  }
  result[offset] = 0x5d;
  return result;
}

function sizedReferences(batches: readonly Batch[]): BlobReference[] {
  return batches.map(batch => ({ blob: EMPTY_BLOB_ID, fileKey: EMPTY_BLOB_ID, size: batch.bytes }));
}

export function isSnapshotFallback(error: unknown): boolean {
  return error instanceof ProtocolError &&
    (error.code === "snapshot_unavailable" || error.code === "snapshot_corrupt" || error.code === "snapshot_carry");
}

const SNAPSHOT_DOWNLOAD_CONCURRENCY = 3;

async function loadBatchesBounded(
  parts: readonly BlobReference[],
  budget: AbortSignal,
  blobs?: Pick<SnapshotBlobs, "download">,
): Promise<unknown[][]> {
  if (parts.length <= 1) {
    return parts.length === 1 ? [await loadBatch(parts[0]!, budget, blobs)] : [];
  }
  const results = new Array<unknown[]>(parts.length);
  const cancel = new AbortController();
  const signal = AbortSignal.any([budget, cancel.signal]);
  let next = 0;
  let firstError: unknown = null;
  let failed = false;
  const worker = async () => {
    while (!failed && !signal.aborted) {
      const idx = next++;
      if (idx >= parts.length) break;
      try {
        results[idx] = await loadBatch(parts[idx]!, signal, blobs);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
          cancel.abort(err);
        }
        break;
      }
    }
  };
  const count = Math.min(SNAPSHOT_DOWNLOAD_CONCURRENCY, parts.length);
  await Promise.all(Array.from({ length: count }, worker));
  if (failed) throw firstError;
  return results;
}

async function stageSnapshotData(
  record: SnapshotRecord, blobs?: Pick<SnapshotBlobs, "download">, verifyMeta?: SnapshotMetaVerifier,
): Promise<StagedData> {
  const { data } = record.body;
  if (!closed(data, ["fromEpoch", "upToSeq", "headHash", "items", "state", "meta"]) || !nonnegative(data.items)) {
    corrupt("Invalid snapshot data");
  }
  const budget = AbortSignal.timeout(10 * 60_000);
  const state = parseState(data.state, data.items);
  const meta = parseMeta(data.meta);
  if ("carry" in state) {
    if (!("inline" in meta) || meta.inline.length !== 0) corrupt("A carry checkpoint must have empty inline meta");
    return state;
  }
  const rows = new Map<string, Entry>();
  if ("inline" in state) addItems(rows, state.inline, data.items, record.envelope);
  else {
    const downloaded = await loadBatchesBounded(state.parts, budget, blobs);
    for (const batch of downloaded) addItems(rows, batch, data.items, record.envelope);
  }
  if (rows.size !== data.items) corrupt("Snapshot item count does not match its state");

  const rawProofs: MetaEnvelope[] = [];
  const addProofs = (batch: unknown[]) => {
    for (const proof of batch) rawProofs.push(metaEnvelope(proof, record.envelope.thread));
  };
  if ("inline" in meta) addProofs(meta.inline);
  else {
    const downloaded = await loadBatchesBounded(meta.parts, budget, blobs);
    for (const batch of downloaded) addProofs(batch);
  }
  if (!rawProofs.length) return { rows, proofs: [] };
  if (!verifyMeta) unavailable("The thread meta verifier is unavailable");
  const proofs = await verifyMeta(rawProofs, record.envelope.epoch);
  return { rows, proofs: proofs.map(proof => ({ ...proof })) };
}

/** Stage a verified epoch opener for a transaction owned by the reader. */
export async function stageSnapshot(
  record: SnapshotRecord, blobs?: Pick<SnapshotBlobs, "download">, verifyMeta?: SnapshotMetaVerifier,
): Promise<{ carry: true } | { items: SnapshotItem[]; proofs: MetaEnvelope[] }> {
  if (record.body.kind !== "snapshot") throw new ProtocolError("bad_snapshot", "Expected an epoch opener");
  checkBoundary(record.body, record.envelope);
  const staged = await stageSnapshotData(record, blobs, verifyMeta);
  if ("carry" in staged) return staged;
  return { items: Array.from(staged.rows.values(), row => row.item), proofs: staged.proofs };
}

/** Folds authenticated records in first-appearance order. The caller pins the writer, key epochs and any
 * signed revocation cutoff before handing records to the projection. */
export class SnapshotProjection {
  private cursor = new ThreadCursor(0);
  private rows = new Map<string, Entry>();
  private readonly proofs = new Map<string, MetaEnvelope>();

  constructor(readonly thread: string) {}

  position() {
    return { epoch: this.cursor.epoch, seq: this.cursor.lastAppliedSeq, headHash: b64u(this.cursor.headHash) };
  }

  items(): SnapshotItem[] {
    return copyJson(Array.from(this.rows.values(), row => row.item));
  }

  /** Original signed sources. The §6 projector rechecks current eligibility when folding them. */
  metaProofs(): MetaEnvelope[] {
    return Array.from(this.proofs.values(), proof => ({ ...proof }));
  }

  async apply(record: OpenedRecord, blobs?: SnapshotBlobs, options: ApplyOptions = {}): Promise<void> {
    const { envelope, hash } = record;
    if (envelope.thread !== this.thread) throw new ProtocolError("wrong_thread", "Snapshot projection thread mismatch");
    const current = this.cursor;
    const action = current.classify(envelope).action;
    if (action === "drop") {
      if (envelope.epoch === current.epoch && envelope.seq === current.lastAppliedSeq &&
          b64u(hash) !== b64u(current.headHash)) throw new ProtocolError("chain_break", "Record conflicts with the applied head");
      return;
    }
    let next = new ThreadCursor(current.epoch, current.lastAppliedSeq, current.headHash);
    if (record.supported && record.body.kind === "snapshot") {
      checkBoundary(record.body, envelope);
      const opener = { ...record, hash: hash.slice() };
      if (!current.lastAppliedSeq) {
        next = ThreadCursor.fromSnapshot(opener);
      } else if (action !== "enter_epoch" || !next.enterEpoch(opener).entered) {
        throw new ProtocolError("record_gap", "Snapshot requires the preceding epoch head");
      }
      // When replaying the old log, a verified opener advances the chain without supplying the old state.
      if (options.replay && current.lastAppliedSeq) {
        this.cursor = next;
        return;
      }
      const staged = await stageSnapshotData(record, blobs, options.verifyMeta);
      if (this.cursor !== current) throw new ProtocolError("snapshot_stale", "Projection advanced while staging a snapshot");
      if ("carry" in staged) {
        if (!current.lastAppliedSeq) throw new ProtocolError("snapshot_carry", "Checkpoint requires the preceding epoch");
      } else {
        // A reader that has replayed the old log already has authoritative items.
        if (!current.lastAppliedSeq) this.rows = staged.rows;
        // A writer cannot withdraw a previously accepted client's proof by omitting it.
        for (const proof of staged.proofs) this.proofs.set(`${proof.author}:${proof.sig}`, proof);
      }
    } else {
      if (action === "enter_epoch" || (!record.supported && record.kind === "snapshot")) {
        throw new ProtocolError("bad_snapshot", "Expected a supported snapshot at the epoch boundary");
      }
      if (action !== "apply") {
        throw new ProtocolError(action === "fetch" ? "record_gap" : "chain_break", "Record does not extend the applied head");
      }
      next.applied(envelope.seq, hash.slice());
      if (record.supported) {
        const prior = this.rows.get(record.body.item)?.item;
        const body = foldReasoningDuration(record.body, prior?.kind !== "unsupported" ? prior : undefined);
        this.rows.set(body.item, supported(body));
      }
      else if (record.item) {
        const prior = this.rows.get(record.item)?.item;
        if (record.kind !== "reasoning" || prior?.kind !== "reasoning" || !progressTerminal(prior.status)) {
          this.rows.set(record.item, unsupported(record.item, record.kind, record.rawBody));
        }
      }
    }
    this.cursor = next;
  }

  /** Commit every BSB0 part before returning an opener. The publisher still compares prev against the writer head. */
  async prepare(input: SnapshotInput): Promise<PreparedSnapshot> {
    const current = this.cursor;
    if (!current.lastAppliedSeq) throw new ProtocolError("bad_snapshot", "An empty thread has no epoch to snapshot");
    const epoch = current.epoch + 1;
    const count = this.rows.size;
    const budget = Math.min(input.maxEnvelopeBytes ?? MAX_ENVELOPE_BYTES, MAX_ENVELOPE_BYTES);
    const build = (state: SnapshotState, meta: SnapshotMeta): PreparedSnapshot => buildRecord({
      thread: this.thread, epoch, seq: 1, prev: current.headHash, writer: input.writer, threadKey: input.threadKey,
      body: { item: `snapshot:${epoch}`, kind: "snapshot", status: "completed", ts: input.now, data: {
        fromEpoch: current.epoch, upToSeq: current.lastAppliedSeq, headHash: b64u(current.headHash), items: count, state, meta,
      } },
    });
    if (!Number.isSafeInteger(budget) || budget < 1) throw new RangeError("Invalid snapshot envelope budget");
    const carry = (oversize: boolean): PreparedSnapshot => {
      const snapshot = build({ carry: true }, { inline: [] });
      if (envelopeBytes(snapshot.envelope) > budget) throw new ProtocolError("snapshot_too_large", "Checkpoint exceeds the envelope budget");
      return oversize ? { ...snapshot, notice: "snapshot_too_large" } : snapshot;
    };
    if (input.rotation) return carry(false);

    const partBudget = Math.min(input.maxPartBytes ?? MAX_BLOB_PLAINTEXT_BYTES, MAX_BLOB_PLAINTEXT_BYTES);
    const stateBudget = Math.min(input.maxStateBytes ?? MAX_STATE_BYTES, MAX_STATE_BYTES);
    if (!Number.isSafeInteger(partBudget) || partBudget < 2 || !Number.isSafeInteger(stateBudget) || stateBudget < 2) {
      throw new RangeError("Invalid snapshot part or state budget");
    }
    const items = Array.from(this.rows.values(), row => row.body);
    const proofs = (input.meta ?? []).map(proof => metaEnvelope(proof, this.thread));
    const statePlan = planBatches(items, partBudget, MAX_STATE_PARTS, stateBudget);
    const metaPlan = planBatches(proofs, partBudget, MAX_META_PARTS, MAX_META_PARTS * MAX_BLOB_PLAINTEXT_BYTES);
    if (!statePlan || !metaPlan) return carry(true);
    const stateBatches = statePlan.batches;
    const metaBatches = metaPlan.batches;
    const bytes = batchBytes(stateBatches);
    const stateInline = Math.max(2, bytes - stateBatches.length + 1) <= budget;
    const metaInline = Math.max(2, batchBytes(metaBatches) - metaBatches.length + 1) <= budget;
    const stateParts = (parts: BlobReference[]): SnapshotState => ({ parts, items: count, bytes });
    const plannedState = stateParts(sizedReferences(stateBatches));
    const plannedMeta: SnapshotMeta = { parts: sizedReferences(metaBatches) };

    const trialEnvelopeSize = (state: SnapshotState, meta: SnapshotMeta): number => {
      const bodyBytes = canonicalBytes({
        item: `snapshot:${epoch}`, kind: "snapshot", status: "completed", ts: input.now,
        data: { fromEpoch: current.epoch, upToSeq: current.lastAppliedSeq, headHash: b64u(current.headHash), items: count, state, meta },
      }).byteLength;
      const ctB64Len = Math.ceil((bodyBytes + WIDTH.tag) * 4 / 3);
      const overhead = envelopeBytes({
        v: 0, t: "rec", thread: this.thread, epoch, seq: 1, key: input.threadKey.id,
        prev: b64u(current.headHash), author: input.writer.deviceId,
        nonce: "0".repeat(32), ct: "", sig: "0".repeat(86),
      });
      return overhead + ctB64Len;
    };

    for (const [inlineState, inlineMeta] of [[true, true], [true, false], [false, true], [false, false]]) {
      if ((inlineState ? !stateInline : !items.length) || (inlineMeta ? !metaInline : !proofs.length)) continue;
      const candState = inlineState ? { inline: items } : plannedState;
      const candMeta = inlineMeta ? { inline: proofs } : plannedMeta;
      if (trialEnvelopeSize(candState, candMeta) > budget) continue;
      if (inlineState && inlineMeta) {
        const built = build(candState, candMeta);
        if (envelopeBytes(built.envelope) <= budget) return built;
        continue;
      }
      const blobs = input.blobs;
      if (!blobs) unavailable("Snapshot blob store is unavailable");
      const upload = async (encoded: readonly Uint8Array[], batches: readonly Batch[]) => {
        const refs: BlobReference[] = [];
        for (const batch of batches) {
          let reference: BlobReference;
          try {
            reference = await blobs.upload(encodeBatch(encoded, batch));
          } catch {
            unavailable("Snapshot part upload failed");
          }
          if (this.cursor !== current) throw new ProtocolError("snapshot_stale", "Projection advanced during snapshot upload");
          if (reference.size !== batch.bytes) corrupt("Committed snapshot part length does not match its batch");
          refs.push(parsePart(reference));
        }
        return refs;
      };
      const state = inlineState ? { inline: items } : stateParts(await upload(statePlan.encoded, stateBatches));
      const meta = inlineMeta ? { inline: proofs } : { parts: await upload(metaPlan.encoded, metaBatches) };
      const built = build(state, meta);
      if (envelopeBytes(built.envelope) <= budget) return built;
    }
    return carry(true);
  }
}

/** Open a fresh subscription, restarting one epoch earlier when its opener cannot seed a projection.
 * The source starts at seq 1 of the requested epoch and pages authenticated records through the current head.
 * When no epoch is supplied it starts at the latest epoch. Closing the iterator cancels that catch-up. */
export async function bootstrapSnapshotProjection(input: {
  thread: string;
  readFrom(epoch?: number): AsyncIterable<OpenedRecord>;
  blobs?: SnapshotBlobs;
  verifyMeta?: SnapshotMetaVerifier;
}): Promise<SnapshotProjection> {
  let start: number | undefined;
  const rejectedOpeners = new Set<string>();
  for (;;) {
    const projection = new SnapshotProjection(input.thread);
    let fallback: number | undefined;
    for await (const record of input.readFrom(start)) {
      const fresh = projection.position().seq === 0;
      const { epoch, seq } = record.envelope;
      const openerHash = epoch > 0 && seq === 1 ? b64u(record.hash) : undefined;
      if (fresh && (seq !== 1 || (start !== undefined && epoch !== start))) {
        throw new ProtocolError("record_gap", "Catch-up did not begin at the requested epoch");
      }
      try {
        await projection.apply(record, input.blobs, {
          verifyMeta: input.verifyMeta, replay: openerHash !== undefined && rejectedOpeners.has(openerHash),
        });
      } catch (error) {
        if (openerHash === undefined || !isSnapshotFallback(error)) throw error;
        if (!fresh) {
          await projection.apply(record, undefined, { replay: true });
          continue;
        }
        rejectedOpeners.add(openerHash);
        fallback = epoch - 1;
        break;
      }
    }
    if (fallback === undefined) {
      if (start !== undefined && projection.position().seq === 0) throw new ProtocolError("record_gap", "Missing fallback epoch");
      return projection;
    }
    start = fallback;
  }
}
