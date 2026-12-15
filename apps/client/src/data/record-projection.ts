import { permissionEvent, threadEvents } from "./thread-events";
import { CachedHistory, DELEGATION_APPROVAL_VIEW, isInboxHeader, summarizeCachedThread, type CachedStoreBridge } from "./cached";

import { canonicalBytes, isBlobId, isUserS3StorageId, sha256 } from "@bosun/crypto";
import { cutoffFor, isProjectId, openRevokedRecordForStaging, openThreadHistory, openThreadRecord, projectThreadMeta, stageThreadMetaProofs, type CutoffItem, type ThreadDeleted, type ThreadMetaView } from "@bosun/identity";
import {
  b64u, foldReasoningDuration, fromB64u, isSnapshotFallback, LIMIT_ITEM, parseRecordBody, progressTerminal, ProtocolError, reasoningDuration,
  snapshotRunProgress, stageSnapshot, ThreadCursor, validateWorkspaceRecordOwner,
  type MetaEnvelope, type OpenedFrame, type OpenedRecord, type RecordBody, type SnapshotBlobs,
} from "@bosun/protocol";
import { incomingTaskRecord } from "./incoming-tasks";
import { clockText, projectLimits, threadPause } from "./limits";
import { active, isSubagentRecord, legacyDelegationRun, workLogActivity, object, parentThreadId, pendingQueue, searchable, summarize, timelineItem, needsRecordWriter, withdrawnDelegation } from "./record-view";
import { projectStatus } from "./status";
import type { RunProgress } from "./progress";
import { foldProgress, invalidProgress, projectRunProgress } from "./run-progress-records";
import type { DataSource } from "./source";
import type { MetaSyncWrite } from "./thread-meta-sync";
import { PR_SNAPSHOT_ITEM, pullRequestFromRecord, withPullRequests } from "./pull-requests";
import { contextFromInitialMessage } from "./subtask-records";
import { relationshipHeader } from "./threadRelationships";
import { firstPoint, foldHeaderEvents, labelAt, runLabelsOf, storedEvents, type RunLabels } from "./run-labels";
import { hasOwnTitle } from "./threadTitle";
import { importProjectChange, nativeImportGroup, projectedImport } from "./t3";
import { comparePosition, timelinePosition, type BriefItem, type DataEvent, type Position, type Runtime, type ThreadIndexEntry, type ThreadSnapshot, type ThreadSummary, type TimelineRecord, type WorkLogActivity } from "./types";


export type ProjectionContext = Parameters<typeof openThreadRecord>[1];
export type ProjectionCursor = { epoch: number; seq: number; headHash: string };
type SavedCursor = ProjectionCursor & { frameKey?: string | null };
type Row = Position & { threadId: string; itemId: string; item: RecordBody };

type Header = { id: string; machineId: string; projectId: string | null; header: unknown; unread: number; pinned: boolean; archived: boolean };
type Batch = {
  historyStage?: { id: string; thread: string; operation:
    { kind: "append" | "discard" } | { kind: "install"; epoch: number; seq: number; hash: string } };
  threads?: (Header & { preserveLocalFlags: boolean })[];
  records?: (Row & { searchable: string; seed?: boolean })[];
  cursors?: (SavedCursor & { threadId: string })[];
  metaEnvelopes?: MetaEnvelope[];
  metaSync?: MetaSyncWrite[];
  metaReadAdmissions?: { account: string; thread: string; signatures: string[] }[];
  searchArchives?: { thread: string; archived: boolean | null }[];
};

export interface RevokedHistoryStage {
  append(raw: unknown): Promise<ProjectionCursor>;
  flush(): Promise<void>;
  install(): Promise<ProjectionCursor>;
  discard(): Promise<void>;
}

type Fold = {
  cursor: ThreadCursor;
  header: Header;
  frameKey: string | null;
  records: Map<string, NonNullable<Batch["records"]>[number]>;
  cursors: Map<number, SavedCursor & { threadId: string }>;
  metaEnvelopes: MetaEnvelope[];
};

export type DeletionEntry = { marker: ThreadDeleted; digest: string };
export type DeletionCommit = { after: number; next: number; entries: DeletionEntry[] };
export type S3AttachmentRef = { thread: string; storageId: string; fileKey: string; blob: string };

function collectS3RefsFromValue(thread: string, value: unknown, out: Map<string, S3AttachmentRef>): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectS3RefsFromValue(thread, item, out);
    return;
  }
  const obj = value as Record<string, unknown>;
  if (isUserS3StorageId(obj.storageId) && isBlobId(obj.fileKey) && isBlobId(obj.blob)) {
    out.set(`${obj.storageId}:${obj.fileKey}:${obj.blob}`, {
      thread,
      storageId: obj.storageId,
      fileKey: obj.fileKey,
      blob: obj.blob,
    });
  }
  if (Array.isArray(obj.attachments)) collectS3RefsFromValue(thread, obj.attachments, out);
  if (obj.blob && typeof obj.blob === "object") collectS3RefsFromValue(thread, obj.blob, out);
  if (obj.outputBlob && typeof obj.outputBlob === "object") collectS3RefsFromValue(thread, obj.outputBlob, out);
  if (obj.data && typeof obj.data === "object") collectS3RefsFromValue(thread, obj.data, out);
}

export interface ThreadDeletionStore {
  threadDeletionState(account: string): Promise<unknown>;
  commitThreadDeletions(account: string, commit: DeletionCommit): Promise<void>;
}

/** Structural subset of the NSH native store, allowing the live source to inject it. */
export interface ProjectionStore extends CachedStoreBridge, Partial<ThreadDeletionStore> {
  applyProjection(batch: Batch): Promise<void>;
  threadState(threadId: string, includeMetaProofs?: boolean, metadataAccount?: string): Promise<unknown>;
  getSetting?(account: string, key: string): Promise<unknown>;
}

type WriterRevocation = (thread: string, writer?: string) => { cutoff: CutoffItem | undefined } | undefined;

export const DEFAULT_MAX_HOT_THREADS = 5;

export interface RecordProjectionOptions {
  /** Maximum number of threads kept fully hydrated (`rows` in RAM) simultaneously. Default: 5. */
  maxHotThreads?: number;
}

type Stream = { part: "text" | "reasoning"; visible: boolean; position: Position & { itemId: string }; id: string; next: number; text: string; blocked: boolean; key: string };
type RunLabelsCacheEntry = { events: unknown; settingsStart: unknown; threadRow: Row | undefined; labels: RunLabels };
/** `rev` is the in-process thread revision; `revs` holds the revision each row last changed at. */
type State = {
  header: Header;
  rows: Map<string, Row>;
  recordRows: Row[];
  recordBodies: RecordBody[];
  recordOrderDirty: boolean;
  posRows: Row[];
  posBodies: RecordBody[];
  posOrderDirty: boolean;
  runLabelsCache?: RunLabelsCacheEntry | undefined;
  latestResult?: Row | undefined;
  latestResultDirty: boolean;
  cursor: ThreadCursor;
  frameKey: string | null;
  rev: number;
  revs: Map<string, number>;
  brief: BriefItem | undefined;
  streams?: Map<string, Stream>;
};
type EvictedMeta = {
  rev: number;
  writer: string;
  terminal: { machine: string; project: string; epoch: number } | undefined;
  imported: { header: RecordBody; machine: string; project: string | null; epoch: number } | undefined;
  threadRecord: RecordBody | undefined;
  summary: ThreadSummary;
  activityLastRun: ThreadIndexEntry["activityLastRun"];
};
const streamKey = (item: string, part: Stream["part"]) => `${part}:${item}`;
const PAGE_SIZE = 200;
const MAX_STREAM_CHARS = 256 * 1024;
const BULK_REBUILD_THRESHOLD = 16;
const noop = () => {};

function streamEntry(state: State, stream: Stream, md: string, streaming: boolean): TimelineRecord {
  const row = state.rows.get(stream.id);
  return {
    threadId: state.header.id,
    position: row ? timelinePosition(row) : stream.position,
    item: { kind: "assistant", id: stream.id, md, streaming },
    seq: state.rev,
    ...(!row && { tentative: true }),
  };
}

function cursorValue(cursor: ThreadCursor): ProjectionCursor {
  return { epoch: cursor.epoch, seq: cursor.lastAppliedSeq, headHash: b64u(cursor.headHash) };
}

function* sizedStagingBatches<T>(values: Iterable<T>): Iterable<T[]> {
  const limit = 4 * 1024 * 1024;
  let batch: T[] = [];
  let chars = 0;
  for (const value of values) {
    const size = JSON.stringify(value).length;
    if (chars + size > limit && batch.length) {
      yield batch;
      batch = [];
      chars = 0;
    }
    batch.push(value);
    chars += size;
  }
  if (batch.length) yield batch;
}

function recordOrder(a: Position, b: Position): number {
  return a.epoch - b.epoch || a.seq - b.seq || comparePosition(a, b);
}

function isCompletedResultRow(row: Row): boolean {
  return row.item.kind === "assistant_message" && row.item.status === "completed" && !isSubagentRecord(row.item);
}

function isRunLabelTrigger(item: RecordBody | undefined): boolean {
  if (!item) return false;
  return item.kind === "run" || item.kind === "thread" || (item.kind === "notice" && item.data.code === "settings_changed");
}

function findSortedRowIndex(rows: readonly Row[], target: Row, cmp: (a: Position, b: Position) => number): number {
  const len = rows.length;
  if (len === 0) return -1;
  // Fast path: live updates almost always touch the tail row.
  if (rows[len - 1]!.itemId === target.itemId) return len - 1;
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const diff = cmp(rows[mid]!, target);
    if (diff === 0) return mid;
    if (diff < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

function sortedInsertionIndex(rows: readonly Row[], target: Row, cmp: (a: Position, b: Position) => number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cmp(rows[mid]!, target) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Incrementally applies a single row insert/update to a strictly-sorted parallel `(rows, bodies)` pair. Returns false if cache needs full rebuild. */
function patchSortedRows(
  rowsArr: Row[],
  bodiesArr: RecordBody[],
  prevRow: Row | undefined,
  nextRow: Row,
  cmp: (a: Position, b: Position) => number,
): boolean {
  if (prevRow) {
    const oldIdx = findSortedRowIndex(rowsArr, prevRow, cmp);
    if (oldIdx < 0) return false;
    if (cmp(prevRow, nextRow) === 0) {
      rowsArr[oldIdx] = nextRow;
      bodiesArr[oldIdx] = nextRow.item;
      return true;
    }
    if (oldIdx === rowsArr.length - 1 && (rowsArr.length <= 1 || cmp(rowsArr[rowsArr.length - 2]!, nextRow) < 0)) {
      rowsArr[oldIdx] = nextRow;
      bodiesArr[oldIdx] = nextRow.item;
      return true;
    }
    rowsArr.splice(oldIdx, 1);
    bodiesArr.splice(oldIdx, 1);
  }
  // Append fast path: new live records almost always have strictly greater order than the last row.
  if (rowsArr.length === 0 || cmp(rowsArr[rowsArr.length - 1]!, nextRow) < 0) {
    rowsArr.push(nextRow);
    bodiesArr.push(nextRow.item);
    return true;
  }
  const at = sortedInsertionIndex(rowsArr, nextRow, cmp);
  rowsArr.splice(at, 0, nextRow);
  bodiesArr.splice(at, 0, nextRow.item);
  return true;
}

/** The log position of the thread's latest completed assistant message (not a subagent's), for the unread dot. */
function resultAt(rows: ReadonlyMap<string, Row>): { resultAt?: { epoch: number; seq: number } } {
  let latest: Row | undefined;
  for (const row of rows.values()) {
    if (!isCompletedResultRow(row)) continue;
    if (!latest || row.epoch > latest.epoch || (row.epoch === latest.epoch && row.seq > latest.seq)) latest = row;
  }
  return latest ? { resultAt: { epoch: latest.epoch, seq: latest.seq } } : {};
}

function ordered(rows: ReadonlyMap<string, Row>): RecordBody[] {
  return [...rows.values()]
    .sort(recordOrder)
    .map(row => row.item);
}

function childBrief(header: RecordBody | undefined, rows: Map<string, Row>): BriefItem | undefined {
  const lineage = relationshipHeader(header);
  const parent = lineage?.parent;
  if (!parent?.task || lineage?.imported) return;
  // Both full replay and authenticated snapshot state preserve first appearance.
  let first: Row | undefined;
  for (const row of rows.values()) {
    if (row.item.kind === "user_message" && !isSubagentRecord(row.item) && (!first || comparePosition(row, first) < 0)) first = row;
  }
  if (!first || !contextFromInitialMessage(first.item, parent.thread)) return;
  const item = timelineItem(first.item);
  if (item?.kind === "user") {
    return { kind: "brief", id: item.id, md: item.md, source: parent.thread, at: clockText(first.item.ts),
      ...(item.refs && { refs: item.refs }), ...(item.attachments && { attachments: item.attachments }) };
  }
}

function withBrief(row: TimelineRecord, brief: BriefItem | undefined): TimelineRecord {
  return brief && row.item.id === brief.id ? { ...row, item: brief } : row;
}

function legacySnapshotItems(record: Extract<OpenedRecord, { supported: true }>): RecordBody[] {
  const { envelope, body } = record;
  if (body.kind !== "snapshot") return [body];
  if (envelope.epoch < 1 || envelope.seq !== 1 || body.data.fromEpoch !== envelope.epoch - 1 ||
      body.data.headHash !== envelope.prev || !Number.isSafeInteger(body.data.upToSeq) || Number(body.data.upToSeq) < 1) {
    throw new ProtocolError("bad_snapshot", "Snapshot does not match its epoch boundary");
  }
  // Keep replaying authenticated snapshots produced before the closed §7 descriptors.
  if (body.data.items === undefined) return [];
  if (!Array.isArray(body.data.items)) throw new ProtocolError("bad_snapshot", "Invalid snapshot items");
  return body.data.items.flatMap(item => {
    try {
      const rawItem = object(item);
      if (rawItem.kind === "run_progress") return snapshotRunProgress(rawItem, envelope) ?? [];
      const parsed = parseRecordBody(item);
      if (parsed.kind === "snapshot") throw new ProtocolError("bad_snapshot", "Nested snapshot");
      return [parsed];
    } catch (error) {
      if (error instanceof ProtocolError && (error.code === "unknown_kind" || error.code === "unknown_status")) return [];
      throw error;
    }
  });
}

/** Historical snapshots may include original inline signed proofs. */
function legacyMetaProofs(data: RecordBody["data"]): unknown[] {
  const meta = data.meta;
  // Older verified snapshots may have carried a bare array of client envelopes.
  if (Array.isArray(meta)) return meta;
  const form = object(meta);
  if (!Object.hasOwn(form, "inline") && !Object.hasOwn(form, "parts")) return [];
  if (Object.keys(form).length === 1 && Array.isArray(form.inline)) return form.inline;
  throw new ProtocolError("bad_snapshot", "Unsupported snapshot metadata descriptor");
}

/** Projection facet of DataSource. The caller owns the relay and supplies a verified identity context per thread. */
export class RecordProjection extends CachedHistory implements Pick<DataSource, "threads" | "thread" | "subscribe" | "timeline" | "around" | "searchMessages"> {
  private readonly statusThreads = new Map<string, ThreadSummary>();
  private readonly states = new Map<string, State>();
  private readonly evictedMeta = new Map<string, EvictedMeta>();
  private readonly listeners = new Set<(event: DataEvent) => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private readonly reportedRevocations = new Set<string>();
  private readonly skippedSnapshots = new Set<string>();
  private readonly tombstones = new Map<string, string>();
  private readonly labelCache = new WeakMap<ReadonlyMap<string, Row>, { events: unknown; labels: RunLabels }>();
  private readonly maxHotThreads: number;
  private activeThreadId: string | null = null;

  constructor(
    private readonly store: ProjectionStore,
    private readonly snapshots?: (thread: string) => Pick<SnapshotBlobs, "download">,
    private readonly writerRevocation?: WriterRevocation,
    options?: RecordProjectionOptions,
  ) {
    super(store);
    this.maxHotThreads = Math.max(1, options?.maxHotThreads ?? DEFAULT_MAX_HOT_THREADS);
  }

  /** Marks the currently selected thread so it stays pinned in the hot LRU cache and promptly evicts excess cold threads. */
  setActiveThread(threadId: string | null): void {
    this.activeThreadId = threadId;
    if (threadId) this.touchThread(threadId);
    this.evictColdStates(threadId ?? undefined);
  }

  /** Refreshes LRU recency for `threadId` if currently hydrated. */
  touchThread(threadId: string): void {
    const state = this.states.get(threadId);
    if (!state) return;
    this.states.delete(threadId);
    this.states.set(threadId, state);
  }

  /** Number of threads currently keeping full row maps hydrated in RAM. */
  hotThreadCount(): number {
    return this.states.size;
  }

  /** Whether `threadId`'s full row map is currently resident in RAM. */
  isThreadHot(threadId: string): boolean {
    return this.states.has(threadId);
  }

  isDeleted(thread: string): boolean { return this.tombstones.has(thread); }

  deletionCursor(account: string, retire: (threads: readonly string[]) => void): Promise<number> {
    return this.serial(async () => {
      const { after, tombstones } = object(await this.store.threadDeletionState!(account));
      if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0 || !Array.isArray(tombstones)) {
        throw new ProtocolError("deletion_recovery", "Invalid stored deletion cursor");
      }
      const entries = tombstones.map(row => {
        const { thread, digest } = object(row);
        if (typeof thread !== "string" || typeof digest !== "string" ||
            (this.tombstones.has(thread) && this.tombstones.get(thread) !== digest)) {
          throw new ProtocolError("deletion_recovery", "Invalid stored thread tombstone");
        }
        return { thread, digest };
      });
      // Also reconciles a native commit whose acknowledgment never reached JS.
      this.rememberDeletions(entries, retire);
      return after;
    });
  }

  applyDeletions(account: string, after: number, next: number, markers: readonly ThreadDeleted[],
    verify: (marker: ThreadDeleted, journal: boolean, cursor?: { epoch: number; seq: number; hash: string },
      cachedWriter?: string) => Promise<DeletionEntry>,
    retire: (threads: readonly string[]) => void,
    beforeCommit?: (threads: readonly string[], s3Refs: readonly S3AttachmentRef[]) => Promise<void> | void,
  ): Promise<void> {
    return this.serial(async () => {
      const journal = next !== after;
      const entries: DeletionEntry[] = [];
      const seen = new Set<string>();
      const headers = markers.some(({ thread }) => !this.isDeleted(thread) && !this.states.has(thread))
        ? new Map((await this.store.listThreads() as Header[]).map(header => [header.id, header.machineId]))
        : undefined;
      for (const marker of markers) {
        const { thread } = marker;
        if (marker.account !== account || seen.has(thread)) throw new ProtocolError("deletion_recovery", "Invalid deletion page scope");
        seen.add(thread);
        const known = this.tombstones.get(thread);
        if (known) {
          if (b64u(sha256(canonicalBytes(marker))) !== known) {
            throw new ProtocolError("deletion_recovery", "Conflicting thread tombstone");
          }
          entries.push({ marker, digest: known });
          continue;
        }
        const state = this.states.get(thread);
        const { epoch, seq, headHash } = cursorValue(state?.cursor ?? (await this.readCursor(thread)).cursor);
        entries.push(await verify(marker, journal, seq ? { epoch, seq, hash: headHash } : undefined,
          state?.header.machineId ?? headers?.get(thread)));
      }
      if (!entries.length || (!journal && this.isDeleted(entries[0]!.marker.thread))) return;
      if (beforeCommit) {
        const refMap = new Map<string, S3AttachmentRef>();
        const deletingThreads = entries.map(e => e.marker.thread);
        for (const thread of deletingThreads) {
          const loaded = this.states.get(thread);
          if (loaded) {
            for (const row of loaded.rows.values()) collectS3RefsFromValue(thread, row.item, refMap);
          } else {
            const stored = await this.store.timeline(thread, null, 2000).catch(() => []) as { item?: unknown }[];
            if (Array.isArray(stored)) {
              for (const row of stored) collectS3RefsFromValue(thread, row?.item, refMap);
            }
          }
        }
        await beforeCommit(deletingThreads, [...refMap.values()]);
      }
      await this.store.commitThreadDeletions!(account, { after, next, entries });
      this.rememberDeletions(entries.map(({ marker, digest }) => ({ thread: marker.thread, digest })), retire);
    });
  }

  private rememberDeletions(entries: readonly { thread: string; digest: string }[], retire: (threads: readonly string[]) => void): void {
    const retired: string[] = [];
    for (const { thread, digest } of entries) {
      if (this.tombstones.has(thread)) continue;
      this.tombstones.set(thread, digest);
      this.states.delete(thread);
      this.evictedMeta.delete(thread);
      this.statusThreads.delete(thread);
      this.inboxIds.delete(thread);
      this.reportedRevocations.delete(thread);
      this.skippedSnapshots.delete(thread);
      if (this.activeThreadId === thread) this.activeThreadId = null;
      retired.push(thread);
    }
    if (!retired.length) return;
    try { retire(retired); }
    finally {
      for (const threadId of retired) this.emit({ type: "thread-deleted", threadId });
    }
  }

  refreshRevocations(): Promise<void> {
    return this.serial(async () => {
      for (const header of await this.store.listThreads() as Header[]) {
        if (!this.writerRevocation?.(header.id, header.machineId) || this.reportedRevocations.has(header.id)) continue;
        if (isInboxHeader(header)) continue;
        const state = this.states.get(header.id);
        const evicted = !state ? this.evictedMeta.get(header.id) : undefined;
        if (state) {
          delete state.streams;
          state.rev++;
        } else if (evicted) {
          evicted.rev++;
        }
        const { seq: indexedRev, ...summary } = await this.indexSummary(header);
        this.reportedRevocations.add(header.id);
        const seq = state || evicted ? indexedRev : 1;
        this.emit({ type: "thread", summary, seq });
        if (summary.historyUnavailable) this.emit({ type: "pull-requests", threadId: header.id, pullRequests: [] });
        this.emit({ type: "turn", threadId: header.id, run: null, seq });
        this.emit({ type: "progress", threadId: header.id, progress: null, seq });
        this.emit({ type: "queue", threadId: header.id, queued: [], seq });
      }
    });
  }

  subscribe(listener: (event: DataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Cached position for relay subscription, published only after the SQLite commit. */
  cursor(threadId: string): Promise<ProjectionCursor> {
    return this.serial(async () => cursorValue(this.states.get(threadId)?.cursor ?? (await this.readCursor(threadId)).cursor));
  }

  /** Every committed item of a thread, in record order. */
  threadRecords(threadId: string): Promise<RecordBody[]> {
    return this.serial(async () => {
      if (this.isDeleted(threadId)) return [];
      const state = await this.state(threadId);
      return this.revocation(state)?.historyUnavailable ? [] : [...this.orderedBodies(state)];
    });
  }

  /** A mounted preview can already have its signed, immutable reference.
   * Avoid queuing it behind startup catch-up of unrelated threads. Uncommitted,
   * evicted or incomplete records still go through the normal serialized read. */
  attachmentRecord(thread: string, item: string, attachmentId: string): Promise<RecordBody | undefined> {
    if (this.isDeleted(thread)) return Promise.resolve(undefined);
    const current = this.committedRecord(thread, item);
    if (current?.kind === "tool_call" && current.status === "completed" &&
        Array.isArray(current.data.attachments) &&
        current.data.attachments.some(attachment => object(attachment).id === attachmentId)) {
      return Promise.resolve(current);
    }
    return this.record(thread, item);
  }

  /** Signed-command builders use the verified latest body for request binds. */
  record(threadId: string, itemId: string): Promise<RecordBody | undefined> {
    return this.serial(async () => {
      if (this.isDeleted(threadId)) return;
      const state = await this.state(threadId);
      if (this.revocation(state)?.historyUnavailable) return undefined;
      return state.rows.get(itemId)?.item;
    });
  }

  workLogActivity(threadId: string, itemId: string): Promise<WorkLogActivity | undefined> {
    return this.serial(async () => {
      const state = await this.state(threadId);
      const revoked = this.revocation(state);
      if (revoked?.historyUnavailable) return;
      const durable = state.rows.get(itemId)?.item;
      const preview = revoked ? undefined : state.streams?.get(streamKey(itemId, "reasoning"));
      if (preview?.visible) return { kind: "reasoning", run: durable?.run ?? this.run(state) ?? undefined,
        status: "running", text: preview.text, summary: [] };
      return durable && workLogActivity(durable);
    });
  }

  /** For the final synchronous check immediately before a signed submission. */
  committedRecord(thread: string, item: string): RecordBody | undefined {
    const state = this.states.get(thread);
    if (state) return !this.revocation(state)?.historyUnavailable ? state.rows.get(item)?.item : undefined;
    if (item !== "itm_thread") return undefined;
    const evicted = this.evictedMeta.get(thread);
    if (!evicted || this.writerRevocation?.(thread, evicted.writer)) return undefined;
    return evicted.threadRecord;
  }

  private computeTerminalThread(state: State): { machine: string; project: string; epoch: number } | undefined {
    if (!state.cursor.lastAppliedSeq || !state.header.projectId || this.revocation(state)) return;
    const item = state.rows.get("itm_thread")?.item;
    if (item?.kind !== "thread" || item.status !== "completed" || item.data.purpose === "incoming_tasks") return;
    return { machine: state.header.machineId, project: state.header.projectId, epoch: state.cursor.epoch };
  }

  /** The project and epoch from the same committed thread projection. */
  committedTerminalThread(thread: string): { machine: string; project: string; epoch: number } | undefined {
    const state = this.states.get(thread);
    if (state) return this.computeTerminalThread(state);
    const evicted = this.evictedMeta.get(thread);
    if (!evicted || this.writerRevocation?.(thread, evicted.writer)) return undefined;
    return evicted.terminal;
  }

  private computeImportThread(state: State, bodies?: readonly RecordBody[]): { header: RecordBody; machine: string; project: string | null; epoch: number } | undefined {
    if (!state.cursor.lastAppliedSeq || this.revocation(state)) return;
    const machine = state.header.machineId;
    const header = state.rows.get("itm_thread")?.item;
    if (!machine || !header) return;
    const { imported } = projectedImport(header, false, machine);
    const group = nativeImportGroup(imported);
    if (!group) return;
    const latest = (bodies ?? ordered(state.rows)).findLast(importProjectChange);
    const historical = group.kind === "project" && imported?.data.project?.id === group.id && isProjectId(group.id)
      ? group.id : null;
    const project = (latest && importProjectChange(latest)) ?? historical;
    return { header, machine, project, epoch: state.cursor.epoch };
  }

  /** Verify native import provenance and the latest project assignment together. */
  committedImportThread(thread: string): { header: RecordBody; machine: string; project: string | null; epoch: number } | undefined {
    const state = this.states.get(thread);
    if (state) return this.computeImportThread(state);
    const evicted = this.evictedMeta.get(thread);
    if (!evicted || this.writerRevocation?.(thread, evicted.writer)) return undefined;
    return evicted.imported;
  }

  committedWriter(thread: string): string | undefined {
    return this.states.get(thread)?.header.machineId || this.evictedMeta.get(thread)?.writer || undefined;
  }

  incomingTasks(thread: string) {
    return this.serial(async () => {
      if (this.isDeleted(thread)) return [];
      let state = this.states.get(thread);
      if (!state) {
        const evicted = this.evictedMeta.get(thread);
        if (evicted) {
          const header = evicted.threadRecord;
          if (header?.kind !== "thread" || header.status !== "completed" || header.data.purpose !== "incoming_tasks") return [];
        } else {
          // Avoid hydrating non-inbox threads from SQLite just to discover they are not incoming_tasks inboxes.
          const actual = await this.getThreadHeader(thread);
          const h = object(actual?.header);
          const data = object(h.data);
          if (h.kind !== "thread" || h.status !== "completed" || data.purpose !== "incoming_tasks") return [];
        }
        state = await this.state(thread);
      }
      if (this.revocation(state)) return [];
      const header = state.rows.get("itm_thread")?.item;
      if (header?.kind !== "thread" || header.status !== "completed" || header.data.purpose !== "incoming_tasks") return [];
      const owner = { target: state.header.machineId, thread };
      return [...state.rows.values()].flatMap(({ item }) => incomingTaskRecord(owner, item) ?? []);
    });
  }

  initialMessage(threadId: string): Promise<RecordBody | undefined> {
    return this.serial(async () => {
      const state = await this.state(threadId);
      if (this.revocation(state)?.historyUnavailable) return undefined;
      const { rows } = state;
      // A snapshot carries an ordered view, but the original first message still needs an epoch-zero record.
      const first = [...rows.values()].filter(row => (row.firstEpoch ?? row.epoch) === 0 && row.item.kind === "user_message" && !isSubagentRecord(row.item))
        .sort(comparePosition)[0];
      return first?.item;
    });
  }

  timelineVersion(thread: string, item: string) {
    return this.serial(async () => {
      const state = await this.state(thread);
      if (Object.hasOwn(state.rows.get("itm_thread")?.item.data ?? {}, "importedFrom")) return;
      const row = state.rows.get(item);
      // An embedded item in an epoch snapshot has no individually addressable envelope there.
      if (!row || row.epoch > 0 && row.seq === 1) return;
      return { record: row.item, sourceEpoch: row.epoch, sourceSeq: row.seq, epoch: state.cursor.epoch };
    });
  }

  /** A signed capture result can arrive before the corresponding record is projected. */
  waitForReference(thread: string, ref: string): Promise<RecordBody> {
    return this.waitForRecord(thread, ref, "ref");
  }

  waitForThreadHeader(thread: string): Promise<RecordBody> {
    return this.waitForRecord(thread, "itm_thread", "thread");
  }

  private waitForRecord(thread: string, item: string, kind: string): Promise<RecordBody> {
    return new Promise((resolve, reject) => {
      const clear = () => { stop(); clearTimeout(timer); };
      const check = () => {
        void this.record(thread, item).then(record => {
          if (record?.kind !== kind) return;
          clear();
          resolve(record);
        }, error => { clear(); reject(error); });
      };
      const stop = this.subscribe(event => {
        if (event.type === "thread" && event.summary.id === thread) check();
        if (event.type === "thread-deleted" && event.threadId === thread) {
          clear();
          reject(new ProtocolError("unavailable", "The requested thread was deleted"));
        }
      });
      const timer = setTimeout(() => {
        clear();
        reject(new ProtocolError("unavailable", "The sealed record has not synced yet"));
      }, 3_000);
      if (this.isDeleted(thread)) {
        clear();
        reject(new ProtocolError("unavailable", "The requested thread was deleted"));
      } else check();
    });
  }

  attachmentBlobs(threadId: string): Promise<string[]> {
    return this.serial(async () => {
      const state = await this.state(threadId);
      if (this.revocation(state)?.historyUnavailable) return [];
      const { rows } = state;
      const blobs = new Set<string>();
      for (const { item } of rows.values()) {
        if (item.kind === "artifact" && item.status === "completed" && item.data.state === "active" && item.data.storageId === undefined && isBlobId(item.data.blob)) {
          blobs.add(item.data.blob);
          continue;
        }
        if ((item.kind !== "user_message" && item.kind !== "tool_call" && item.kind !== "command" && item.kind !== "assistant_message") || !Array.isArray(item.data.attachments)) continue;
        for (const attachment of item.data.attachments) {
          const { blob, storageId } = object(attachment);
          // User-managed S3 blobs (§3.6.1) never belong in relay blob_touch requests.
          if (storageId === undefined && isBlobId(blob)) blobs.add(blob);
        }
      }
      return [...blobs];
    });
  }

  /** Use persisted, authenticated projection cursors and verified writer key commitments. */
  verifiedRemovalCutoff<T>(writer: string, context: (thread: string) => ProjectionContext, sign: (cutoff: CutoffItem[]) => T): Promise<T> {
    return this.serial(async () => {
      const cutoff: CutoffItem[] = [];
      for (const header of await this.store.listThreads() as Header[]) {
        if (header.machineId !== writer) continue;
        try {
          const state = this.states.get(header.id) ?? await this.readCursor(header.id);
          const head = cursorValue(state.cursor);
          if (!head.seq) continue;
          const { keyring } = context(header.id);
          if (keyring.writer !== writer || !state.frameKey || !keyring.forRecord(state.frameKey, head.epoch)) {
            throw new Error("Missing verified head key");
          }
          cutoff.push(cutoffFor(keyring, { epoch: head.epoch, seq: head.seq, hash: head.headHash }));
        } catch {
          throw new ProtocolError("cutoff_unrepresentable", "The verified thread head lacks a representable cutoff");
        }
      }
      return sign(cutoff);
    });
  }

  /** Only the authenticated thread header can establish that a bootstrap key had no parent. */
  metaWriteContext(threadId: string): Promise<ProjectionCursor & { parentThread?: string | null }> {
    return this.serial(async () => {
      const state = this.states.get(threadId);
      const cursor = cursorValue(state?.cursor ?? (await this.readCursor(threadId)).cursor);
      if (!cursor.seq) return cursor;
      const header = state?.header ?? await this.getThreadHeader(threadId);
      const record = object(header?.header);
      if (record.kind !== "thread" || record.item !== "itm_thread" ||
          !record.data || typeof record.data !== "object" || Array.isArray(record.data)) return cursor;
      const data = object(record.data);
      const parentThread = data.parent === undefined ? null : parentThreadId(data);
      return { ...cursor, ...(parentThread !== undefined && { parentThread }) };
    });
  }

  /** Persisted run ID for commands that must bind to the active runtime. */
  activeRun(threadId: string): Promise<string | undefined> {
    return this.serial(async () => this.run(await this.state(threadId)) ?? undefined);
  }

  applyRecord(raw: unknown, context: ProjectionContext): Promise<ProjectionCursor> {
    return this.serial(() => this.commit([openThreadRecord(raw, context)], context));
  }

  /** Use a contiguous, complete range ending at the signed cutoff for a revoked writer. */
  applyHistory(raws: readonly unknown[], context: ProjectionContext): Promise<ProjectionCursor> {
    return this.serial(() => this.commit(openThreadHistory(raws, context), context));
  }

  /** Batch-commit a contiguous catch-up slice in one SQLite transaction + one summary pass, returning each record's cursor. */
  applyRecordBatch(raws: readonly unknown[], context: ProjectionContext): Promise<ProjectionCursor[]> {
    return this.serial(async () => {
      const opened = openThreadHistory(raws, context);
      await this.commit(opened, context);
      return opened.map(rec => ({ epoch: rec.envelope.epoch, seq: rec.envelope.seq, headHash: b64u(rec.hash) }));
    });
  }

  /** Write verified pages to isolated encrypted staging. Only the final cutoff can install them. */
  async beginRevokedHistory(context: ProjectionContext): Promise<RevokedHistoryStage> {
    const { keyring, list } = context;
    const thread = keyring.scope;
    const writer = keyring.writer;
    const cutoff = writer && list.cutoff(writer, thread);
    if (!cutoff) throw new ProtocolError("unanchored", "Missing signed cutoff");
    const oldHeader = await this.getThreadHeader(thread);
    const stage: Fold = {
      cursor: new ThreadCursor(0),
      header: { id: thread, machineId: writer, unread: 0, pinned: false, archived: false, ...oldHeader, header: {}, projectId: null },
      frameKey: null, records: new Map(), cursors: new Map(), metaEnvelopes: [],
    };
    const id = crypto.randomUUID();
    const append = { id, thread, operation: { kind: "append" as const } };
    const flush = async () => {
      if (!stage.cursors.size) return;
      for (const records of sizedStagingBatches(stage.records.values())) await this.store.applyProjection({ historyStage: append, records });
      for (const metaEnvelopes of sizedStagingBatches(stage.metaEnvelopes)) await this.store.applyProjection({ historyStage: append, metaEnvelopes });
      await this.store.applyProjection({ historyStage: append, cursors: [...stage.cursors.values()] });
      stage.records.clear();
      stage.cursors.clear();
      stage.metaEnvelopes.length = 0;
    };
    return {
      append: async raw => {
        await this.foldRecord(openRevokedRecordForStaging(raw, context), context, stage);
        return cursorValue(stage.cursor);
      },
      flush,
      install: () => this.serial(async () => {
        list.requireOpen();
        const cursor = cursorValue(stage.cursor);
        if (cursor.epoch !== cutoff.epoch || cursor.seq !== cutoff.seq || cursor.headHash !== cutoff.hash) {
          throw new ProtocolError("unanchored", "Staged history does not end at the signed cutoff");
        }
        await flush();
        await this.store.applyProjection({
          historyStage: { id, thread, operation: { kind: "install", epoch: cutoff.epoch, seq: cutoff.seq, hash: cutoff.hash } },
          threads: [{ ...stage.header, preserveLocalFlags: true }],
        });
        const revision = this.states.get(thread)?.rev ?? this.evictedMeta.get(thread)?.rev ?? 0;
        this.states.delete(thread);
        this.evictedMeta.delete(thread);
        const applied = await this.state(thread);
        applied.rev = revision + 1;
        const pr = pullRequestFromRecord(applied.rows.get(PR_SNAPSHOT_ITEM)?.item);
        this.emit({ type: "pull-requests", threadId: thread, pullRequests: pr ? [pr] : [] });
        this.emit({ type: "thread", summary: this.summary(applied), seq: applied.rev });
        this.emit({ type: "queue", threadId: thread, queued: [], seq: applied.rev });
        this.emit({ type: "turn", threadId: thread, run: null, seq: applied.rev });
        this.emit({ type: "progress", threadId: thread, progress: null, seq: applied.rev });
        return cursor;
      }),
      discard: () => this.store.applyProjection({ historyStage: { id, thread, operation: { kind: "discard" } } }),
    };
  }

  applyMeta(raw: unknown, context: ProjectionContext): Promise<boolean> {
    return this.serial(async () => {
      const thread = context.keyring.scope;
      const cursor = this.states.get(thread)?.cursor ?? (await this.readCursor(thread)).cursor;
      if (!cursor.lastAppliedSeq) return false;
      const metaEnvelopes = stageThreadMetaProofs([raw], context, cursor.epoch);
      if (!metaEnvelopes.length) return false;
      await this.store.applyProjection({ metaEnvelopes });
      return true;
    });
  }

  /** Re-evaluate clock eligibility, key availability and revocations against the current verified context. */
  threadMeta(context: ProjectionContext, now = Date.now()): Promise<ThreadMetaView> {
    return this.serial(async () => {
      const thread = context.keyring.scope;
      const account = context.list.account;
      const stored = await this.store.threadState(thread, true, account) as {
        cursors: ProjectionCursor[]; metaEnvelopes?: unknown[]; admittedReadProofs?: string[]; searchArchive?: boolean | null;
      };
      const head = stored.cursors.at(-1);
      const accessible = head?.seq && !(await this.cachedRevocation(thread))?.historyUnavailable;
      const signatures = new Set<string>();
      const admission = stored.admittedReadProofs && {
        admitted: new Set(stored.admittedReadProofs), remember: (signature: string) => { signatures.add(signature); },
      };
      const view = projectThreadMeta(accessible ? stored.metaEnvelopes ?? [] : [], context, head?.epoch ?? 0, now, admission);
      // Search applies the verified archive value before its result limit, with the original local flag as fallback.
      const archive = view.fields.archived?.value;
      const archived = typeof archive === "boolean" ? archive : null;
      const archiveChanged = (stored.searchArchive ?? null) !== archived;
      if (signatures.size || archiveChanged) await this.store.applyProjection({
        ...(signatures.size && { metaReadAdmissions: [{ account, thread, signatures: [...signatures] }] }),
        ...(archiveChanged && { searchArchives: [{ thread, archived }] }),
      });
      return view;
    });
  }

  applyFrame(threadId: string, open: (epoch: number, key: string) => Promise<OpenedFrame>): Promise<void> {
    return this.serial(async () => {
      const state = await this.state(threadId);
      // A pre-upgrade cursor lacks a signed key ID until another record is applied.
      if (this.revocation(state) || !state.cursor.lastAppliedSeq || !state.frameKey) return;
      const { body, envelope } = await open(state.cursor.epoch, state.frameKey);
      const snapshot = body.kind === "delta_snapshot";
      const index = snapshot ? body.through : body.idx;
      if ((!snapshot && body.kind !== "delta") || (body.part !== "text" && body.part !== "reasoning") || typeof body.item !== "string" ||
          typeof body.text !== "string" || typeof index !== "number" || !Number.isSafeInteger(index + 1) || index < 0) return;
      const durable = state.rows.get(body.item)?.item;
      if (durable && (durable.kind !== (body.part === "text" ? "assistant_message" : "reasoning") || !active(durable))) return;
      const checkpoint = typeof durable?.data.text === "string" ? durable.data.text : "";
      if (snapshot && (new TextEncoder().encode(body.text).byteLength > 64 * 1024 || !body.text.startsWith(checkpoint))) return;

      const streams = state.streams ??= new Map();
      const streamId = streamKey(body.item, body.part);
      let stream = streams.get(streamId);
      if (!stream) {
        if (streams.size >= 64) return;
        stream = {
          id: body.item, part: body.part, visible: false, next: 0, text: "", blocked: false, key: envelope.key,
          position: { epoch: state.cursor.epoch, seq: state.cursor.lastAppliedSeq + 1, itemId: body.item },
        };
        streams.set(streamId, stream);
      }
      if (stream.key !== envelope.key) return;
      if (snapshot) {
        if (index + 1 < stream.next) return;
        stream.next = index + 1;
        stream.text = body.text;
        stream.blocked = false;
        if (stream.part === "reasoning") {
          stream.visible = true;
          this.emit({ type: "reasoning", threadId, itemId: stream.id, text: stream.text, summary: [], streaming: true });
        } else {
          stream.visible = true;
          state.rev++;
          this.emit({ type: "item", ...streamEntry(state, stream, stream.text, true) });
        }
        return;
      }
      if (stream.blocked || index < stream.next) return;
      if (index !== stream.next || stream.text.length + body.text.length > MAX_STREAM_CHARS) {
        stream.blocked = true;
        return;
      }
      stream.next++;
      stream.text += body.text;
      // A persisted checkpoint may already contain the prefix of the frame series.
      if (checkpoint.startsWith(stream.text)) return;
      if (!stream.text.startsWith(checkpoint)) {
        stream.blocked = true;
        return;
      }
      if (stream.part === "reasoning") {
        stream.visible = true;
        this.emit({ type: "reasoning", threadId, itemId: stream.id, text: stream.text, summary: [], streaming: true });
        return;
      }
      if (!stream.visible) {
        stream.visible = true;
        state.rev++;
        this.emit({ type: "item", ...streamEntry(state, stream, checkpoint, true) });
      }
      this.emit({ type: "delta", threadId: envelope.thread, itemId: body.item,
        text: stream.text.length - body.text.length < checkpoint.length ? stream.text.slice(checkpoint.length) : body.text });
    });
  }

  /** Stop accepting deltas for an interrupted connection until the durable item arrives. */
  clearFrames(): Promise<void> {
    return this.serial(async () => {
      for (const state of this.states.values()) {
        for (const stream of state.streams?.values() ?? []) stream.blocked = true;
      }
    });
  }

  limits() { return projectLimits(this.statusThreads.values()); }

  status() {
    return projectStatus(this.statusThreads);
  }

  recoveryThreadIds(): Promise<string[]> {
    return this.serial(async () => (await this.store.listThreads() as Header[]).map(row => row.id));
  }

  threads(): Promise<ThreadIndexEntry[]> {
    return this.serial(async () => {
      const rows = await this.store.listThreads() as Header[];
      this.indexInboxes(rows);
      const headers = rows.filter(row => !this.inboxIds.has(row.id));
      const summaries = await Promise.all(headers.map(header => this.indexSummary(header)));
      for (const [index, summary] of summaries.entries()) {
        const previous = this.statusThreads.get(summary.id);
        if (summary.writerRevoked || summary.historyUnavailable || this.states.has(summary.id)) {
          this.statusThreads.set(summary.id, summary);
        } else if (!previous || previous.writerRevoked ||
          (previous.waiting?.includes("approval") && !summary.waiting?.includes("approval"))) {
          const header = headers[index]!;
          this.statusThreads.set(summary.id, await this.cachedStatus(header, summary));
        }
      }
      return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    });
  }

  private async cachedStatus(header: Header, summary: ThreadSummary): Promise<ThreadSummary> {
    const index = object(object(header.header).cachedIndex);
    const status = index.status as Pick<ThreadSummary, "badge" | "waiting" | "subtasks" | "usagePause"> | undefined;
    if (!status || !Array.isArray(status.subtasks) ||
        (index.usageLimits !== 1 && status.subtasks.some(task => task.state === "paused")) ||
        // An older build cached subtask states, names and breakers in another shape (queued as running, task ids as titles), or
        // without the `latest` preview (marker 1): read them again.
        (index.subtaskView !== 2 && status.subtasks.length > 0)) {
      return this.summarize(header, await this.readRows(summary.id));
    }
    const { subtasks, usagePause: cachedPause } = status;
    if (index.usageLimits === 1) return { ...summary, subtasks, ...(cachedPause && { usagePause: cachedPause }) };
    // Older indexes omitted pauses. Recover the singleton without reading the whole timeline.
    const row = object(object(await this.store.timelineAround(summary.id, LIMIT_ITEM, 0)).item);
    const usagePause = row.threadId === summary.id && row.itemId === LIMIT_ITEM
      ? threadPause(object(row.item) as unknown as RecordBody) : undefined;
    return { ...summary, subtasks, ...(usagePause && { usagePause }) };
  }

  thread(id: string): Promise<ThreadSnapshot> {
    return this.serial(async () => {
      const state = await this.state(id);
      if (this.inboxIds.has(id)) throw new ProtocolError("unknown_thread", "Task inbox is not a chat");
      const revoked = this.revocation(state);
      const bodies = this.orderedBodies(state);
      const labels = this.stateRunLabels(state, state.header);
      const pr = revoked?.historyUnavailable ? undefined : pullRequestFromRecord(state.rows.get(PR_SNAPSHOT_ITEM)?.item);
      const summary = this.summary(state, revoked?.historyUnavailable ? undefined : this.summarizeWithLabels(state.header, state.rows, bodies, labels, this.resultAtState(state)));
      this.statusThreads.set(id, summary);
      const run = this.run(state, bodies);
      const lastRun = !run && !revoked ? this.terminalRunWithLabels(state.header, state.rows, bodies, labels) : null;
      return { summary, run, progress: this.progress(state, bodies), ...(lastRun && { lastRun }),
        queued: revoked ? [] : pendingQueue(bodies),
        details: withPullRequests(null, pr ? [pr] : []), seq: state.rev };
    });
  }

  override timeline(id: string, limit: number, cursor?: Parameters<DataSource["timeline"]>[2]) {
    return this.serial(async () => {
      const revoked = await this.cachedRevocation(id);
      if (revoked?.historyUnavailable) return [];
      const page = await super.timeline(id, limit, cursor);
      const state = await this.timelineState(id, page);
      const rows = page.map(row => withBrief({ ...row, seq: state?.revs.get(row.item.id) ?? row.seq }, state?.brief));
      if (revoked || cursor || !state?.streams) return rows;
      const live = new Map<string, TimelineRecord>();
      for (const stream of state.streams.values()) {
        if (stream.part !== "text" || !stream.visible) continue;
        const durable = state.rows.get(stream.id)?.item;
        if (typeof durable?.data.text === "string" && !stream.text.startsWith(durable.data.text)) continue;
        live.set(stream.id, streamEntry(state, stream, stream.text, true));
      }
      return [...live.values(), ...rows.filter(row => !live.has(row.item.id))]
        .sort((a, b) => comparePosition(b.position, a.position)).slice(0, limit);
    });
  }

  override around(id: string, itemId: string, limit: number) {
    return this.serial(async () => {
      if ((await this.cachedRevocation(id))?.historyUnavailable) return null;
      const window = await super.around(id, itemId, limit);
      if (!window) return null;
      const brief = (await this.timelineState(id, [window.item, ...window.older, ...window.newer]))?.brief;
      return brief ? { item: withBrief(window.item, brief), older: window.older.map(row => withBrief(row, brief)),
        newer: window.newer.map(row => withBrief(row, brief)) } : window;
    });
  }

  private async timelineState(id: string, page: TimelineRecord[]) {
    const state = this.states.get(id);
    if (state || !page.some(({ item }) => item.kind === "user")) return state;
    // Cold reads only need the full projection for a child. Other histories stay paged.
    const header = await this.getThreadHeader(id);
    if (relationshipHeader(header?.header)?.parent?.task) return this.state(id);
  }

  override searchMessages(query: string, threadId: string | null, limit: number, includeArchived?: boolean) {
    return this.serial(async () => {
      const hits = await super.searchMessages(query, threadId, limit, includeArchived);
      const allowed = new Map<string, boolean>();
      for (const { threadId: id } of hits) {
        if (!allowed.has(id)) allowed.set(id, !(await this.cachedRevocation(id))?.historyUnavailable);
      }
      return hits.filter(hit => allowed.get(hit.threadId));
    });
  }

  private async indexSummary(header: Header): Promise<ThreadIndexEntry> {
    const state = this.states.get(header.id);
    if (state) {
      const bodies = this.orderedBodies(state);
      const labels = this.stateRunLabels(state, state.header);
      const revoked = this.revocation(state);
      const summary = this.summary(state, revoked?.historyUnavailable ? undefined : this.summarizeWithLabels(state.header, state.rows, bodies, labels, this.resultAtState(state)));
      const activityLastRun = summary.writerRevoked || summary.historyUnavailable || summary.badge === "running"
        ? null : this.terminalRunWithLabels(state.header, state.rows, bodies, labels);
      return { ...summary, seq: state.rev, activityLastRun };
    }
    const revoked = await this.cachedRevocation(header.id, header.machineId);
    const evicted = this.evictedMeta.get(header.id);
    if (!revoked && evicted) {
      return {
        ...evicted.summary,
        seq: evicted.rev,
        ...(evicted.activityLastRun !== undefined && { activityLastRun: evicted.activityLastRun }),
      };
    }
    const summary = revoked?.historyUnavailable
      ? this.summarize({ ...header, header: {}, projectId: null })
      : await this.cachedSummary(header);
    const index = object(object(header.header).cachedIndex);
    const verifiedSubtasks = object(index.status).subtasks;
    const subtasks = !revoked && index.subtaskView === 2 && Array.isArray(verifiedSubtasks)
      ? verifiedSubtasks as ThreadSummary["subtasks"] : summary.subtasks;
    const activityLastRun = index.activityLastRun as ThreadIndexEntry["activityLastRun"];
    const delegatedRun = summary.delegatedRun ?? (!revoked && summary.relationshipHeader?.parent?.attempt &&
        summary.relationshipHeader.parent.task && summary.messageCount > 0
      ? await this.recentDelegatedRun(header.id) : undefined);
    const seq = Math.max(evicted?.rev ?? 0, this.reportedRevocations.has(header.id) ? 1 : 0);
    return { ...summary, subtasks, ...revoked, ...(revoked && { badge: null, waiting: [] }), seq,
      ...(delegatedRun && { delegatedRun }),
      ...(activityLastRun !== undefined && { activityLastRun: revoked ? null : activityLastRun }) };
  }

  /** Old native run records can lack the timing fields required by activityLastRun. Read one bounded local page. */
  private async recentDelegatedRun(thread: string): Promise<ThreadSummary["delegatedRun"]> {
    const page = await this.store.timeline(thread, null, 32).catch(() => []) as Row[];
    const run = page.find(row => row.item.kind === "run")?.item;
    if (run && (run.status === "running" || run.status === "waiting" || progressTerminal(run.status))) {
      return { status: run.status, at: run.ts };
    }
  }

  private async cachedRevocation(id: string, writer?: string) {
    if (!this.writerRevocation) return;
    const state = this.states.get(id);
    if (state) return this.revocation(state);
    writer ??= (await this.getThreadHeader(id))?.machineId;
    const revoked = this.writerRevocation(id, writer);
    if (revoked) return this.cutoffStatus(revoked.cutoff, (await this.readCursor(id)).cursor);
  }

  private revocation(state: State) {
    const revoked = this.writerRevocation?.(state.header.id, state.header.machineId);
    if (revoked) return this.cutoffStatus(revoked.cutoff, state.cursor);
  }

  private cutoffStatus(cutoff: CutoffItem | undefined, cursor: ThreadCursor): Pick<ThreadSummary, "writerRevoked" | "historyUnavailable"> {
    const head = cursorValue(cursor);
    const anchored = cutoff && head.epoch === cutoff.epoch && head.seq === cutoff.seq && head.headHash === cutoff.hash;
    return anchored ? { writerRevoked: true } : { writerRevoked: true, historyUnavailable: true };
  }

  private async state(id: string): Promise<State> {
    if (this.isDeleted(id)) throw new ProtocolError("thread_deleted", "Thread has been permanently deleted");
    const cached = this.states.get(id);
    if (cached) {
      this.touchThread(id);
      return cached;
    }
    const evicted = this.evictedMeta.get(id);
    const actual = await this.getThreadHeader(id);
    if (isInboxHeader(actual)) this.inboxIds.add(id);
    const rows = actual ? await this.readRows(id) : new Map<string, Row>();
    const baseRev = actual ? (this.reportedRevocations.has(id) ? 2 : 1) : 0;
    const state: State = {
      header: actual ?? { id, machineId: "", projectId: null, header: {}, unread: 0, pinned: false, archived: false },
      // A hydrated summary (including tasks) supersedes the cached header-only index entry.
      rows,
      recordRows: [],
      recordBodies: [],
      recordOrderDirty: true,
      posRows: [],
      posBodies: [],
      posOrderDirty: true,
      latestResultDirty: true,
      ...await this.readCursor(id),
      rev: Math.max(evicted?.rev ?? 0, baseRev),
      revs: new Map<string, number>(),
      brief: childBrief(rows.get("itm_thread")?.item, rows),
    };
    this.evictedMeta.delete(id);
    this.states.set(id, state);
    this.evictColdStates(id);
    return state;
  }

  private evictColdStates(protectId?: string): void {
    if (this.states.size <= this.maxHotThreads) return;
    // Pass 1: evict least-recently-used idle background threads (no active run, no active streams).
    for (const [candidateId, candidate] of [...this.states]) {
      if (this.states.size <= this.maxHotThreads) return;
      if (candidateId === protectId || candidateId === this.activeThreadId) continue;
      if (candidate.streams && candidate.streams.size > 0) continue;
      if (this.run(candidate, this.orderedBodies(candidate)) !== null) continue;
      this.evictState(candidateId, candidate);
    }
    // Pass 2: if still over cap (e.g. many concurrent background runs), evict oldest non-streaming threads.
    for (const [candidateId, candidate] of [...this.states]) {
      if (this.states.size <= this.maxHotThreads) return;
      if (candidateId === protectId || candidateId === this.activeThreadId) continue;
      if (candidate.streams && candidate.streams.size > 0) continue;
      this.evictState(candidateId, candidate);
    }
  }

  private evictState(id: string, state: State): void {
    const bodies = this.orderedBodies(state);
    const labels = this.stateRunLabels(state, state.header);
    const revoked = this.revocation(state);
    const summary = this.summary(
      state,
      revoked?.historyUnavailable ? undefined : this.summarizeWithLabels(state.header, state.rows, bodies, labels, this.resultAtState(state)),
    );
    const activityLastRun = summary.writerRevoked || summary.historyUnavailable || summary.badge === "running"
      ? null : this.terminalRunWithLabels(state.header, state.rows, bodies, labels);
    if (!this.inboxIds.has(id)) this.statusThreads.set(id, summary);
    this.evictedMeta.set(id, {
      rev: state.rev,
      writer: state.header.machineId,
      terminal: this.computeTerminalThread(state),
      imported: this.computeImportThread(state, bodies),
      threadRecord: state.rows.get("itm_thread")?.item,
      summary,
      activityLastRun,
    });
    this.states.delete(id);
  }

  private orderedBodies(state: State): RecordBody[] {
    if (state.recordOrderDirty) {
      state.recordRows = [...state.rows.values()].sort(recordOrder);
      state.recordBodies = state.recordRows.map(row => row.item);
      state.recordOrderDirty = false;
    }
    return state.recordBodies;
  }

  private posBodies(state: State): RecordBody[] {
    if (state.posOrderDirty) {
      state.posRows = [...state.rows.values()].sort(comparePosition);
      state.posBodies = state.posRows.map(row => row.item);
      state.posOrderDirty = false;
    }
    return state.posBodies;
  }

  private resultAtState(state: State): { resultAt?: { epoch: number; seq: number } } {
    if (state.latestResultDirty) {
      let latest: Row | undefined;
      for (const row of state.rows.values()) {
        if (!isCompletedResultRow(row)) continue;
        if (!latest || row.epoch > latest.epoch || (row.epoch === latest.epoch && row.seq > latest.seq)) latest = row;
      }
      state.latestResult = latest;
      state.latestResultDirty = false;
    }
    return state.latestResult ? { resultAt: { epoch: state.latestResult.epoch, seq: state.latestResult.seq } } : {};
  }

  private applyRowsToCaches(
    state: State,
    records: ReadonlyMap<string, Row>,
    previousRows: ReadonlyMap<string, Row | undefined>,
  ): void {
    if (records.size > BULK_REBUILD_THRESHOLD) {
      state.recordOrderDirty = true;
      state.posOrderDirty = true;
      state.latestResultDirty = true;
      state.runLabelsCache = undefined;
      return;
    }
    for (const [itemId, nextRow] of records) {
      const prevRow = previousRows.get(itemId);
      if (!state.recordOrderDirty && !patchSortedRows(state.recordRows, state.recordBodies, prevRow, nextRow, recordOrder)) {
        state.recordOrderDirty = true;
      }
      if (!state.posOrderDirty && !patchSortedRows(state.posRows, state.posBodies, prevRow, nextRow, comparePosition)) {
        state.posOrderDirty = true;
      }
      if (!state.latestResultDirty) {
        if (isCompletedResultRow(nextRow)) {
          if (!state.latestResult || nextRow.epoch > state.latestResult.epoch ||
              (nextRow.epoch === state.latestResult.epoch && nextRow.seq > state.latestResult.seq)) {
            state.latestResult = nextRow;
          }
        } else if (prevRow && state.latestResult?.itemId === prevRow.itemId) {
          state.latestResultDirty = true;
        }
      }
      if (state.runLabelsCache && (isRunLabelTrigger(nextRow.item) || isRunLabelTrigger(prevRow?.item))) {
        state.runLabelsCache = undefined;
      }
    }
  }

  private async getThreadHeader(id: string): Promise<Header | undefined> {
    if (this.store.getThread) {
      const row = await this.store.getThread(id) as Header | null;
      return row ?? undefined;
    }
    return (await this.store.listThreads() as Header[]).find(row => row.id === id);
  }

  private async readRows(id: string): Promise<Map<string, Row>> {
    const rows = new Map<string, Row>();
    let before: Position | null = null;
    for (;;) {
      const page = await this.store.timeline(id, before, PAGE_SIZE) as Row[];
      for (const row of page) {
        try { rows.set(row.itemId, { ...row, item: parseRecordBody(row.item) }); } catch { /* legacy view-only row */ }
      }
      if (page.length < PAGE_SIZE) break;
      before = timelinePosition(page[page.length - 1]!);
    }
    return rows;
  }

  private async readCursor(id: string) {
    const { cursors } = await this.store.threadState(id) as { cursors: SavedCursor[] };
    const saved = cursors.at(-1);
    if (saved?.seq && !saved.headHash) throw new ProtocolError("chain_break", "Persisted cursor has no authenticated head");
    return {
      cursor: saved ? new ThreadCursor(saved.epoch, saved.seq, saved.headHash ? fromB64u(saved.headHash) : undefined) : new ThreadCursor(0),
      frameKey: saved?.frameKey ?? null,
    };
  }

  private async commit(opened: OpenedRecord[], context: ProjectionContext): Promise<ProjectionCursor> {
    const id = context.keyring.scope;
    const state = await this.state(id);
    const stage: Fold = {
      cursor: new ThreadCursor(state.cursor.epoch, state.cursor.lastAppliedSeq, state.cursor.headHash),
      header: state.header,
      frameKey: state.frameKey, records: new Map(), cursors: new Map(), metaEnvelopes: [],
    };
    for (const record of opened) await this.foldRecord(record, context, stage, state.rows);
    const { cursor, frameKey, records, cursors, metaEnvelopes } = stage;
    let { header } = stage;
    if (!cursors.size) return cursorValue(state.cursor);

    const previousRows = new Map<string, Row | undefined>();
    const rollbackStateRows = () => {
      for (const [itemId, prev] of previousRows) {
        if (prev === undefined) state.rows.delete(itemId);
        else state.rows.set(itemId, prev);
      }
    };
    const invalidateCaches = () => {
      state.recordOrderDirty = true;
      state.posOrderDirty = true;
      state.latestResultDirty = true;
      state.runLabelsCache = undefined;
    };

    let bodies: RecordBody[];
    let labels: RunLabels;
    let summary: ThreadSummary;
    try {
      if (records.size) {
        for (const [itemId, row] of records) {
          previousRows.set(itemId, state.rows.get(itemId));
          state.rows.set(itemId, row);
        }
        this.applyRowsToCaches(state, records, previousRows);
      }
      bodies = this.orderedBodies(state);
      labels = this.stateRunLabels(state, header);
      summary = this.summarizeWithLabels(header, state.rows, bodies, labels, this.resultAtState(state));
      if (records.size) {
        const { title, location, updatedAt, messageCount, badge, waiting, subtasks, workspace, attachment, usagePause, writerSettings, resultAt } = summary;
        // The full offline list can be read from encrypted headers without loading timelines.
        header = { ...header, header: { ...object(header.header), cachedIndex: {
          title, location, updatedAt, messageCount, badge, ...(summary.lastRunFailed && { lastRunFailed: true as const }), ...(summary.reportedModels && { reportedModels: summary.reportedModels }), ...(workspace && { workspace }), ...(attachment && { attachment }),
          ...(resultAt && { resultAt }), ...(summary.delegatedRun && { delegatedRun: summary.delegatedRun }),
          ...(writerSettings && { writerSettings }), usageLimits: 1, subtaskView: 2, delegationApprovalView: DELEGATION_APPROVAL_VIEW,
          activityLastRun: this.terminalRunWithLabels(header, state.rows, bodies, labels),
          status: { badge, waiting, subtasks, ...(usagePause && { usagePause }) },
        } } };
      }
    } catch (error) {
      if (records.size) {
        rollbackStateRows();
        invalidateCaches();
      }
      throw error;
    }

    // Revert state.rows during async persistence so synchronous readers never observe uncommitted rows
    // and any persistence error leaves the projection state intact without cloning the whole row map.
    if (records.size) rollbackStateRows();
    try {
      await this.store.applyProjection({
        ...(header !== state.header ? { threads: [{ ...header, preserveLocalFlags: true }] } : {}),
        records: [...records.values()], cursors: [...cursors.values()],
        ...(metaEnvelopes.length ? { metaEnvelopes } : {}),
      });
    } catch (error) {
      if (records.size) invalidateCaches();
      throw error;
    }

    if (records.size) {
      for (const [itemId, row] of records) state.rows.set(itemId, row);
    }
    if (cursor.epoch !== state.cursor.epoch) this.endStream(state);
    state.header = header;
    if (isInboxHeader(header)) {
      this.inboxIds.add(id);
      this.statusThreads.delete(id);
    }
    state.cursor = cursor;
    state.frameKey = frameKey;
    if (records.size) {
      let touchBrief = false;
      for (const row of records.values()) {
        if (row.itemId === "itm_thread" || row.item.kind === "user_message") { touchBrief = true; break; }
      }
      if (touchBrief) state.brief = childBrief(state.rows.get("itm_thread")?.item, state.rows);
    }
    state.rev++;
    const completedRuns = new Set<string>();
    for (const row of records.values()) {
      state.revs.set(row.itemId, state.rev);
      if (row.item.kind === "run" && progressTerminal(row.item.status)) completedRuns.add(row.itemId);
    }
    const withdrawnRows: (Row & { seed?: boolean })[] = [];
    if (completedRuns.size) {
      for (const row of state.rows.values()) {
        if (records.has(row.itemId)) continue;
        const parent = legacyDelegationRun(row.item);
        if (!parent || !completedRuns.has(parent)) continue;
        const withdrawn = withdrawnDelegation(row, state.rows.get(parent));
        if (!withdrawn) continue;
        withdrawnRows.push({ ...row, item: withdrawn });
        state.revs.set(row.itemId, state.rev);
      }
    }
    const presentedRows = withdrawnRows.length ? [...records.values(), ...withdrawnRows] : records.values();
    for (const row of presentedRows) {
      if (row.itemId === PR_SNAPSHOT_ITEM) {
        const pr = pullRequestFromRecord(row.item);
        this.emit({ type: "pull-requests", threadId: id, pullRequests: pr ? [pr] : [] });
      }
      const parent = legacyDelegationRun(row.item);
      let presented = row.item;
      if (parent) presented = withdrawnDelegation(row, state.rows.get(parent)) ?? presented;
      const item = state.brief?.id === row.itemId ? state.brief : timelineItem(presented, needsRecordWriter(row.item.kind) ? {
        writer: header.machineId, runtime: labelAt(labels, firstPoint(row)).runtime ?? summary.location.runtime,
        delegated: !!summary.relationshipHeader?.parent?.task,
      } : undefined);
      const activity = row.item.kind === "reasoning" ? workLogActivity(row.item) : undefined;
      if (activity?.kind === "reasoning") {
        const key = streamKey(row.itemId, "reasoning");
        const streaming = active(row.item);
        if (!streaming) state.streams?.delete(key);
        if (!streaming || !state.streams?.get(key)?.visible) {
          const ms = reasoningDuration(row.item);
          this.emit({ type: "reasoning", threadId: id, itemId: row.itemId,
            text: item?.kind === "worklog" ? item.reasoning ?? "" : "", summary: activity.summary,
            streaming, ...(ms !== undefined && { ms }) });
        }
      }
      if (!item) continue;
      const key = streamKey(item.id, "text");
      const stream = state.streams?.get(key);
      if (stream) {
        if (item.kind !== "assistant" || !item.streaming) state.streams?.delete(key);
        else if (stream.text.startsWith(item.md)) item.md = stream.text;
      }
      // A synthetic stream ending or a snapshot seed is not a completed live reply.
      const replyCompleted = !row.seed && row.item.kind === "assistant_message" && row.item.status === "completed" &&
        !isSubagentRecord(row.item);
      const ts = row.item.ts;
      this.emit({ type: "item", threadId: id, position: timelinePosition(row), item,
        seq: state.rev, ...(replyCompleted && { replyCompleted: true }),
        ...(typeof ts === "number" && Number.isFinite(ts) && ts > 0 && { ts }) });
    }
    const run = this.run(state, bodies);
    if (!run) this.endStream(state);
    this.emit({ type: "thread", summary: this.summary(state, summary), seq: state.rev });
    this.emit({ type: "queue", threadId: id, queued: this.revocation(state) ? [] : pendingQueue(bodies), seq: state.rev });
    this.emit({ type: "turn", threadId: id, run, seq: state.rev });
    this.emit({ type: "progress", threadId: id, progress: this.progress(state, bodies), seq: state.rev });
    this.evictColdStates(id);
    return cursorValue(cursor);
  }

  private async foldRecord(record: OpenedRecord, context: ProjectionContext, stage: Fold, baseRows?: Map<string, Row>): Promise<void> {
    const id = context.keyring.scope;
    let { cursor } = stage;
    const { records, cursors, metaEnvelopes } = stage;
    const { epoch, seq, author } = record.envelope;
    const action = cursor.classify(record.envelope);
    const freshSnapshot = cursor.lastAppliedSeq === 0 && epoch > 0 && seq === 1;
    if (freshSnapshot) {
      cursor = ThreadCursor.fromSnapshot(record);
    } else if (action.action === "drop") {
      if (epoch === cursor.epoch && seq === cursor.lastAppliedSeq && b64u(record.hash) !== b64u(cursor.headHash)) {
        throw new ProtocolError("chain_break", "Record conflicts with the committed head");
      }
      return;
    } else if (action.action === "enter_epoch") {
      let entered: boolean;
      try { entered = cursor.enterEpoch(record).entered; } catch {
        throw new ProtocolError("chain_break", "Epoch opener does not authenticate the preceding head");
      }
      if (!entered) throw new ProtocolError("chain_break", "Epoch opener closes beyond the verified preceding head");
    } else if (action.action === "apply") {
      cursor.applied(seq, record.hash);
    } else {
      throw new ProtocolError(action.action === "fetch" ? "record_gap" : "chain_break", "Record does not continue the committed cursor");
    }
    stage.cursor = cursor;
    stage.frameKey = record.envelope.key;
    cursors.set(epoch, { threadId: id, ...cursorValue(cursor), frameKey: stage.frameKey });
    if (!stage.header.machineId) stage.header = { ...stage.header, machineId: author };
    let items: RecordBody[];
    const seed = record.supported && record.body.kind === "snapshot";
    if (!record.supported) {
      if (record.kind !== "run_progress" || !record.item) return;
      const invalid = invalidProgress(records.get(record.item)?.item ?? baseRows?.get(record.item)?.item, record.item);
      if (!invalid) return;
      items = [invalid];
    } else items = [record.body];
    if (seed) {
      const data = record.body.data;
      if (Object.hasOwn(data, "state") || typeof data.items === "number") {
        const hash = b64u(record.hash);
        // Epoch entry above validates the signed boundary before reusing the earlier projection.
        if (!freshSnapshot && this.skippedSnapshots.delete(hash)) return;
        try {
          const staged = await stageSnapshot(record, this.snapshots?.(id),
            (proofs, headEpoch) => stageThreadMetaProofs(proofs, context, headEpoch));
          if ("carry" in staged) {
            if (freshSnapshot) throw new ProtocolError("snapshot_carry", "Checkpoint requires the preceding epoch");
            return;
          }
          for (const proof of staged.proofs) metaEnvelopes.push(proof);
          // The contiguous old log already supplied the item projection.
          if (!freshSnapshot) return;
          items = staged.items.filter((item): item is RecordBody => item.kind !== "unsupported");
        } catch (error) {
          if (!isSnapshotFallback(error)) throw error;
          if (freshSnapshot) {
            this.skippedSnapshots.add(hash);
            throw error;
          }
          // The verified preceding head lets replay cross an unusable state snapshot.
          return;
        }
      } else {
        items = legacySnapshotItems(record);
        for (const proof of stageThreadMetaProofs(legacyMetaProofs(data), context, cursor.epoch)) metaEnvelopes.push(proof);
        if (freshSnapshot && !items.length) throw new ProtocolError("bad_snapshot", "A fresh projection needs a snapshot with items");
      }
    }
    for (const [index, body] of items.entries()) {
      validateWorkspaceRecordOwner(body, id, author);
      const previous = records.get(body.item) ?? baseRows?.get(body.item);
      if (seed && previous) continue;
      let item: RecordBody | undefined = foldReasoningDuration(body, previous?.item);
      // Some adapters rewrite a run without startedAt. Keep the first observed active timestamp.
      if (item?.kind === "run" && item.data.startedAt === undefined && previous?.item.kind === "run" && active(previous.item)) {
        item = { ...item, data: { ...item.data, startedAt: previous.item.data.startedAt ?? previous.item.ts } };
      }
      if (body.kind === "run_progress") {
        const admitted = function* () {
          for (const base of baseRows?.values() ?? []) if (!records.has(base.itemId)) yield base.item;
          for (const row of records.values()) yield row.item;
        };
        const link = body.data.childItem;
        if (typeof link === "string") {
          const card = records.get(link) ?? baseRows?.get(link);
          if (card?.item.kind !== "subagent" || card.threadId !== id) {
            const { childItem: _childItem, ...data } = body.data;
            item = { ...body, data };
          }
        }
        item = foldProgress(item, previous?.item, admitted());
      } else if (previous?.item.kind === "run_progress") {
        item = invalidProgress(previous.item, body.item);
      }
      if (!item) continue;
      const row = { threadId: id, epoch, seq, itemId: item.item, item, searchable: searchable(item),
        ...(previous && { firstEpoch: previous.firstEpoch ?? previous.epoch, firstSeq: previous.firstSeq ?? previous.seq }),
        ...(seed ? { seed, seedOrder: index + 1 }
          : previous?.seedOrder === undefined ? {} : { seedOrder: previous.seedOrder }),
      };
      records.set(row.itemId, row);
      if (item.kind === "thread" && item.item === "itm_thread") {
        const project = object(item.data.project).id;
        if (!seed || !stage.header.header || object(stage.header.header).item !== "itm_thread") {
          const prior = object(stage.header.header);
          // Permission changes rewrite itm_thread without starting a new runtime.
          const sameRuntime = item.data.runtimeEpoch === object(prior.data).runtimeEpoch;
          const settingsStart = Number(item.data.runtimeEpoch) > 0
            ? (sameRuntime ? prior.settingsStart as Position | undefined : timelinePosition(row))
            : undefined;
          // The versions that started a runtime are kept: the row keeps only the latest one, and each message belongs to the runtime
          // in force where it first appeared (data/run-labels.ts).
          const runtimeEvents = foldHeaderEvents(storedEvents(prior), { epoch, seq }, item.data, !!seed, item.ts);
          const permission = !seed && permissionEvent(object(prior.data).mode, item.data.mode, { epoch, seq }, item.ts);
          const permissionEvents = Array.isArray(prior.permissionEvents) ? [...prior.permissionEvents] : [];
          if (permission) permissionEvents.push(permission);
          stage.header = { ...stage.header, header: { ...item, ...(settingsStart && { settingsStart }), runtimeEvents,
            ...(permissionEvents.length && { permissionEvents }) },
            projectId: typeof project === "string" ? project : null };
        }
      }
      const project = importProjectChange(item);
      if (project && nativeImportGroup(projectedImport(stage.header.header, false, stage.header.machineId).imported)) {
        stage.header = { ...stage.header, projectId: project };
      }
    }
  }

  /** The item id of the running turn, or null when idle. */
  private run(state: State, bodies?: readonly RecordBody[]): string | null {
    return this.revocation(state) ? null : (bodies ?? this.orderedBodies(state)).findLast(body => body.kind === "run" && active(body))?.item ?? null;
  }

  private terminalRunWithLabels(header: Header, rows: ReadonlyMap<string, Row>, bodies: readonly RecordBody[], labels: RunLabels): RunProgress | null {
    const latest = bodies.findLast(body => body.kind === "run");
    const progress = latest && progressTerminal(latest.status) ? projectRunProgress(latest, [], () => false) : null;
    if (!progress) return null;
    const row = latest && rows.get(latest.item);
    const runtime = row ? labelAt(labels, firstPoint(row)).runtime : undefined;
    return runtime ? { ...progress, runtime } : progress;
  }

  /** The running turn's start from its `run` record (`data.startedAt`); null when idle or unstated. */
  private progress(state: State, bodies?: readonly RecordBody[]): RunProgress | null {
    if (this.revocation(state)) return null;
    const run = (bodies ?? this.orderedBodies(state)).findLast(body => body.kind === "run" && active(body));
    if (!run || (run.status !== "running" && run.status !== "waiting")) return null;
    const rows = this.posBodies(state);
    const progress = projectRunProgress(run, rows, id => {
      const row = state.rows.get(id);
      return row?.threadId === state.header.id && row.item.kind === "subagent";
    });
    if (!progress || (progress.status && progressTerminal(progress.status))) return null;
    const row = state.rows.get(run.item);
    const runtime = row ? labelAt(this.stateRunLabels(state, state.header), firstPoint(row)).runtime : undefined;
    return runtime ? { ...progress, runtime } : progress;
  }

  private summary(state: State, precomputed?: ThreadSummary): ThreadSummary {
    const revoked = this.revocation(state);
    const summary = revoked?.historyUnavailable
      ? this.summarize({ ...state.header, header: {}, projectId: null })
      : precomputed ?? this.summarizeWithLabels(
        state.header,
        state.rows,
        this.orderedBodies(state),
        this.stateRunLabels(state, state.header),
        this.resultAtState(state),
      );
    return revoked
      ? { ...summary, ...revoked, badge: null, waiting: [], location: { ...summary.location, mode: "只读", permissionMode: "read_only" } }
      : summary;
  }

  /** State-scoped RunLabels cache: stays valid across commits that do not change runtime events, runs, or settings notices. */
  private stateRunLabels(state: State, header: Header): RunLabels {
    const rawHeader = object(header.header);
    const events = rawHeader.runtimeEvents;
    const settingsStart = rawHeader.settingsStart;
    const threadRow = state.rows.get("itm_thread");
    const cached = state.runLabelsCache;
    if (cached && cached.events === events && cached.settingsStart === settingsStart && cached.threadRow === threadRow) {
      return cached.labels;
    }
    const labels = runLabelsOf(header.header, (function* () {
      for (const row of state.rows.values()) yield { item: row.item, position: row };
    })());
    state.runLabelsCache = { events, settingsStart, threadRow, labels };
    return labels;
  }

  /** The runtime, model and effort along this thread's records: from the header versions the fold kept and the rows in order. */
  private runLabels(header: Header, rows: ReadonlyMap<string, Row>): RunLabels {
    // Keyed by the events the header kept: the header row is replaced (with its cached index) after every commit, the events are not.
    const events = object(header.header).runtimeEvents;
    const known = this.labelCache.get(rows);
    if (known && known.events === events) return known.labels;
    const labels = runLabelsOf(header.header, (function* () {
      for (const row of rows.values()) yield { item: row.item, position: row };
    })());
    this.labelCache.set(rows, { events, labels });
    return labels;
  }

  private summarize(header: Header, rows: ReadonlyMap<string, Row> = new Map(), bodies = ordered(rows)): ThreadSummary {
    return this.summarizeWithLabels(header, rows, bodies, this.runLabels(header, rows), resultAt(rows));
  }

  private summarizeWithLabels(
    header: Header,
    rows: ReadonlyMap<string, Row>,
    bodies: readonly RecordBody[],
    labels: RunLabels,
    latestResult: { resultAt?: { epoch: number; seq: number } },
  ): ThreadSummary {
    const { id, machineId, archived, unread } = header;
    const canonical = rows.get("itm_thread");
    const runtimeEpoch = Number(canonical?.item.data.runtimeEpoch);
    const savedStart = object(header.header).settingsStart as Position | undefined;
    const start = runtimeEpoch > 0 ? savedStart ?? canonical : undefined;
    // A compacted header occupies its original slot, which predates every runtime switch.
    // A handoff signed for this epoch can establish a later boundary inside the snapshot.
    // Earlier observations without a boundary cannot be attributed to the current runtime.
    const seeded = start?.seq === 1 && start.seedOrder !== undefined;
    let handoff: Row | undefined;
    if (start && (seeded || !savedStart)) {
      for (const row of rows.values()) {
        if (row.item.kind === "notice" && row.item.status === "completed" &&
            row.item.data.code === "runtime_handoff" && row.item.data.runtimeEpoch === runtimeEpoch &&
            (!seeded || (row.epoch === start.epoch && row.seq === start.seq))) {
          handoff = row;
          break;
        }
      }
    }
    const events = threadEvents(storedEvents(header.header), rows.values(), object(header.header).permissionEvents);
    const summary = { ...(events.length && { threadEvents: events }), ...summarize(id, machineId, bodies, start
      ? body => {
        const row = rows.get(body.item)!;
        if (seeded && row.epoch === start.epoch && row.seq === start.seq) {
          return !!handoff && recordOrder(row, handoff) > 0;
        }
        return recordOrder(row, handoff && !savedStart && !seeded ? handoff : start) > 0;
      }
      : undefined, body => labelAt(labels, rows.has(body.item) ? firstPoint(rows.get(body.item)!) : undefined), body => {
        const parent = legacyDelegationRun(body);
        const row = rows.get(body.item);
        return !!(parent && row && withdrawnDelegation(row, rows.get(parent)));
      }),
      ...(labels.length && { runLabels: labels }), archived, unread, ...latestResult };
    if (bodies.some(body => body.kind === "thread")) return summary;
    const cached = summarizeCachedThread(header);
    if (cached.imported === undefined) {
      return !canonical && cached.continuedFrom ? { ...summary, continuedFrom: cached.continuedFrom } : summary;
    }
    const { promptTitled, ...named } = summary;
    const own = hasOwnTitle(cached.title, id);
    return {
      ...(own ? named : summary),
      ...(cached.imported !== undefined && { imported: cached.imported }),
      title: own ? cached.title : summary.title,
      location: cached.location,
      updatedAt: Math.max(summary.updatedAt, cached.updatedAt),
      messageCount: bodies.length ? summary.messageCount : cached.messageCount,
    };
  }

  private endStream(state: State): void {
    const streams = state.streams;
    delete state.streams;
    for (const stream of streams?.values() ?? []) {
      if (!stream.visible) continue;
      if (stream.part === "reasoning") {
        this.emit({ type: "reasoning", threadId: state.header.id, itemId: stream.id, text: stream.text,
          summary: [], streaming: false });
      } else {
        state.rev++;
        this.emit({ type: "item", ...streamEntry(state, stream, stream.text, false) });
      }
    }
  }

  private emit(event: DataEvent): void {
    // LiveIncomingTasks reads committed records directly. Chat listeners must never
    // reinsert these internal streams into a cold-filtered sidebar or status list.
    const id = event.type === "thread" ? event.summary.id : "threadId" in event ? event.threadId : undefined;
    if (id && this.inboxIds.has(id) && event.type !== "thread-deleted") return;
    if (event.type === "thread") this.statusThreads.set(event.summary.id, event.summary);
    for (const listener of this.listeners) {
      // A UI subscriber cannot turn a successful SQLite commit into a relay retry.
      try { listener(event); } catch { /* subscriber owns error presentation */ }
    }
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(noop, noop);
    return result;
  }
}
