import { permissionEvent, threadEvents } from "./thread-events";
import { CachedHistory, summarizeCachedThread, type CachedStoreBridge } from "./cached";

import { canonicalBytes, isBlobId, isUserS3StorageId, sha256 } from "@bosun/crypto";
import { cutoffFor, isProjectId, openRevokedRecordForStaging, openThreadHistory, openThreadRecord, projectThreadMeta, stageThreadMetaProofs, type CutoffItem, type ThreadDeleted, type ThreadMetaView } from "@bosun/identity";
import {
  b64u, foldReasoningDuration, fromB64u, isSnapshotFallback, LIMIT_ITEM, parseRecordBody, progressTerminal, ProtocolError, reasoningDuration,
  snapshotRunProgress, stageSnapshot, ThreadCursor, validateWorkspaceRecordOwner,
  type MetaEnvelope, type OpenedFrame, type OpenedRecord, type RecordBody, type SnapshotBlobs,
} from "@bosun/protocol";
import { incomingTaskRecord } from "./incoming-tasks";
import { clockText, projectLimits, threadPause } from "./limits";
import { active, isSubagentRecord, workLogActivity, object, parentThreadId, pendingQueue, searchable, summarize, timelineItem, needsRecordWriter } from "./record-view";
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

type Stream = { part: "text" | "reasoning"; visible: boolean; position: Position & { itemId: string }; id: string; next: number; text: string; blocked: boolean; key: string };
/** `rev` is the in-process thread revision; `revs` holds the revision each row last changed at. */
type State = { header: Header; rows: Map<string, Row>; cursor: ThreadCursor; frameKey: string | null; rev: number;
  revs: Map<string, number>; brief: BriefItem | undefined; streams?: Map<string, Stream> };
const streamKey = (item: string, part: Stream["part"]) => `${part}:${item}`;
const PAGE_SIZE = 200;
const MAX_STREAM_CHARS = 256 * 1024;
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

/** The log position of the thread's latest completed assistant message (not a subagent's), for the unread dot. */
function resultAt(rows: ReadonlyMap<string, Row>): { resultAt?: { epoch: number; seq: number } } {
  let latest: Row | undefined;
  for (const row of rows.values()) {
    if (row.item.kind !== "assistant_message" || row.item.status !== "completed" || isSubagentRecord(row.item)) continue;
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
  private readonly listeners = new Set<(event: DataEvent) => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private readonly reportedRevocations = new Set<string>();
  private readonly skippedSnapshots = new Set<string>();
  private readonly tombstones = new Map<string, string>();
  private readonly labelCache = new WeakMap<ReadonlyMap<string, Row>, { events: unknown; labels: RunLabels }>();

  constructor(
    private readonly store: ProjectionStore,
    private readonly snapshots?: (thread: string) => Pick<SnapshotBlobs, "download">,
    private readonly writerRevocation?: WriterRevocation,
  ) { super(store); }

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
      this.statusThreads.delete(thread);
      this.reportedRevocations.delete(thread);
      this.skippedSnapshots.delete(thread);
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
        const state = this.states.get(header.id);
        if (state) {
          delete state.streams;
          state.rev++;
        }
        const { seq: indexedRev, ...summary } = await this.indexSummary(header);
        this.reportedRevocations.add(header.id);
        const seq = state ? indexedRev : 1;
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
      return this.revocation(state)?.historyUnavailable ? [] : ordered(state.rows);
    });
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
    return state && !this.revocation(state)?.historyUnavailable ? state.rows.get(item)?.item : undefined;
  }

  /** The project and epoch from the same committed thread projection. */
  committedTerminalThread(thread: string): { machine: string; project: string; epoch: number } | undefined {
    const state = this.states.get(thread);
    if (!state?.cursor.lastAppliedSeq || !state.header.projectId || this.revocation(state)) return;
    const item = state.rows.get("itm_thread")?.item;
    if (item?.kind !== "thread" || item.status !== "completed" || item.data.purpose === "incoming_tasks") return;
    return { machine: state.header.machineId, project: state.header.projectId, epoch: state.cursor.epoch };
  }

  /** Verify native import provenance and the latest project assignment together. */
  committedImportThread(thread: string): { header: RecordBody; machine: string; project: string | null; epoch: number } | undefined {
    const state = this.states.get(thread);
    if (!state?.cursor.lastAppliedSeq || this.revocation(state)) return;
    const machine = state.header.machineId;
    const header = state.rows.get("itm_thread")?.item;
    if (!machine || !header) return;
    const { imported } = projectedImport(header, false, machine);
    const group = nativeImportGroup(imported);
    if (!group) return;
    const latest = ordered(state.rows).findLast(importProjectChange);
    const historical = group.kind === "project" && imported?.data.project?.id === group.id && isProjectId(group.id)
      ? group.id : null;
    const project = (latest && importProjectChange(latest)) ?? historical;
    return { header, machine, project, epoch: state.cursor.epoch };
  }

  committedWriter(thread: string): string | undefined {
    return this.states.get(thread)?.header.machineId || undefined;
  }

  incomingTasks(thread: string) {
    return this.serial(async () => {
      const state = await this.state(thread);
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
    return new Promise((resolve, reject) => {
      const clear = () => { stop(); clearTimeout(timer); };
      const check = () => {
        void this.record(thread, ref).then(record => {
          if (record?.kind !== "ref") return;
          clear();
          resolve(record);
        }, error => { clear(); reject(error); });
      };
      const stop = this.subscribe(event => {
        if (event.type === "thread" && event.summary.id === thread) check();
        if (event.type === "thread-deleted" && event.threadId === thread) {
          clear();
          reject(new ProtocolError("unavailable", "The reference thread was deleted"));
        }
      });
      const timer = setTimeout(() => {
        clear();
        reject(new ProtocolError("unavailable", "The sealed reference has not synced yet"));
      }, 3_000);
      if (this.isDeleted(thread)) {
        clear();
        reject(new ProtocolError("unavailable", "The reference thread was deleted"));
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
      const header = state?.header ?? (await this.store.listThreads() as Header[]).find(row => row.id === threadId);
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

  /** Write verified pages to isolated encrypted staging. Only the final cutoff can install them. */
  async beginRevokedHistory(context: ProjectionContext): Promise<RevokedHistoryStage> {
    const { keyring, list } = context;
    const thread = keyring.scope;
    const writer = keyring.writer;
    const cutoff = writer && list.cutoff(writer, thread);
    if (!cutoff) throw new ProtocolError("unanchored", "Missing signed cutoff");
    const oldHeader = (await this.store.listThreads() as Header[]).find(row => row.id === thread);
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
        const revision = this.states.get(thread)?.rev ?? 0;
        this.states.delete(thread);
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

  threads(): Promise<ThreadIndexEntry[]> {
    return this.serial(async () => {
      const headers = await this.store.listThreads() as Header[];
      const summaries = await Promise.all(headers.map(header => this.indexSummary(header)));
      for (const [index, summary] of summaries.entries()) {
        if (summary.writerRevoked || summary.historyUnavailable || this.states.has(summary.id)) {
          this.statusThreads.set(summary.id, summary);
        } else if (!this.statusThreads.has(summary.id) || this.statusThreads.get(summary.id)?.writerRevoked) {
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
    if (index.usageLimits === 1) return { ...summary, ...status };
    // Older indexes omitted pauses. Recover the singleton without reading the whole timeline.
    const row = object(object(await this.store.timelineAround(summary.id, LIMIT_ITEM, 0)).item);
    const usagePause = row.threadId === summary.id && row.itemId === LIMIT_ITEM
      ? threadPause(object(row.item) as unknown as RecordBody) : undefined;
    return { ...summary, ...status, ...(usagePause && { usagePause }) };
  }

  thread(id: string): Promise<ThreadSnapshot> {
    return this.serial(async () => {
      const state = await this.state(id);
      const revoked = this.revocation(state);
      const pr = revoked?.historyUnavailable ? undefined : pullRequestFromRecord(state.rows.get(PR_SNAPSHOT_ITEM)?.item);
      const summary = this.summary(state);
      this.statusThreads.set(id, summary);
      const run = this.run(state);
      const lastRun = !run && !revoked ? this.terminalRun(state.header, state.rows, ordered(state.rows)) : null;
      return { summary, run, progress: this.progress(state), ...(lastRun && { lastRun }),
        queued: revoked ? [] : pendingQueue(ordered(state.rows)),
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
    const header = (await this.store.listThreads() as Header[]).find(row => row.id === id);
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
      const summary = this.summary(state);
      const activityLastRun = summary.writerRevoked || summary.historyUnavailable || summary.badge === "running"
        ? null : this.terminalRun(state.header, state.rows, ordered(state.rows));
      return { ...summary, seq: state.rev, activityLastRun };
    }
    const revoked = await this.cachedRevocation(header.id, header.machineId);
    const summary = revoked?.historyUnavailable
      ? this.summarize({ ...header, header: {}, projectId: null })
      : await this.cachedSummary(header);
    const activityLastRun = object(object(header.header).cachedIndex).activityLastRun as ThreadIndexEntry["activityLastRun"];
    return { ...summary, ...revoked, ...(revoked && { badge: null, waiting: [] }), seq: this.reportedRevocations.has(header.id) ? 1 : 0,
      ...(activityLastRun !== undefined && { activityLastRun: revoked ? null : activityLastRun }) };
  }

  private async cachedRevocation(id: string, writer?: string) {
    if (!this.writerRevocation) return;
    const state = this.states.get(id);
    if (state) return this.revocation(state);
    writer ??= (await this.store.listThreads() as Header[]).find(header => header.id === id)?.machineId;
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
    if (cached) return cached;
    const actual = (await this.store.listThreads() as Header[]).find(row => row.id === id);
    const rows = actual ? await this.readRows(id) : new Map<string, Row>();
    const state = {
      header: actual ?? { id, machineId: "", projectId: null, header: {}, unread: 0, pinned: false, archived: false },
      // A hydrated summary (including tasks) supersedes the cached header-only index entry.
      rows, ...await this.readCursor(id), rev: actual ? (this.reportedRevocations.has(id) ? 2 : 1) : 0, revs: new Map<string, number>(),
      brief: childBrief(rows.get("itm_thread")?.item, rows),
    };
    this.states.set(id, state);
    return state;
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
    const baseRows = state.rows;
    const stage: Fold = {
      cursor: new ThreadCursor(state.cursor.epoch, state.cursor.lastAppliedSeq, state.cursor.headHash),
      header: state.header,
      frameKey: state.frameKey, records: new Map(), cursors: new Map(), metaEnvelopes: [],
    };
    for (const record of opened) await this.foldRecord(record, context, stage, baseRows);
    const { cursor, frameKey, records, cursors, metaEnvelopes } = stage;
    let { header } = stage;
    if (!cursors.size) return cursorValue(state.cursor);

    const rows = records.size ? new Map(baseRows) : baseRows;
    for (const row of records.values()) rows.set(row.itemId, row);
    const bodies = ordered(rows);
    const summary = this.summarize(header, rows, bodies);
    if (records.size) {
      const { title, location, updatedAt, messageCount, badge, waiting, subtasks, workspace, attachment, usagePause, writerSettings, resultAt } = summary;
      // The full offline list can be read from encrypted headers without loading timelines.
      header = { ...header, header: { ...object(header.header), cachedIndex: {
        title, location, updatedAt, messageCount, badge, ...(summary.reportedModels && { reportedModels: summary.reportedModels }), ...(workspace && { workspace }), ...(attachment && { attachment }),
        ...(resultAt && { resultAt }),
        ...(writerSettings && { writerSettings }), usageLimits: 1, subtaskView: 2,
        activityLastRun: this.terminalRun(header, rows, bodies),
        status: { badge, waiting, subtasks, ...(usagePause && { usagePause }) },
      } } };
    }
    await this.store.applyProjection({
      ...(header !== state.header ? { threads: [{ ...header, preserveLocalFlags: true }] } : {}),
      records: [...records.values()], cursors: [...cursors.values()],
      ...(metaEnvelopes.length ? { metaEnvelopes } : {}),
    });
    if (cursor.epoch !== state.cursor.epoch) this.endStream(state);
    state.header = header;
    state.cursor = cursor;
    state.frameKey = frameKey;
    state.rows = rows;
    if (records.size) state.brief = childBrief(rows.get("itm_thread")?.item, rows);
    state.rev++;
    for (const row of records.values()) {
      state.revs.set(row.itemId, state.rev);
    }
    for (const row of records.values()) {
      if (row.itemId === PR_SNAPSHOT_ITEM) {
        const pr = pullRequestFromRecord(row.item);
        this.emit({ type: "pull-requests", threadId: id, pullRequests: pr ? [pr] : [] });
      }
      const item = state.brief?.id === row.itemId ? state.brief : timelineItem(row.item, needsRecordWriter(row.item.kind) ? {
        writer: header.machineId, runtime: labelAt(this.runLabels(header, rows), firstPoint(row)).runtime ?? summary.location.runtime,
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
    const run = this.run(state);
    if (!run) this.endStream(state);
    this.emit({ type: "thread", summary: this.summary(state), seq: state.rev });
    this.emit({ type: "queue", threadId: id, queued: this.revocation(state) ? [] : pendingQueue(bodies), seq: state.rev });
    this.emit({ type: "turn", threadId: id, run, seq: state.rev });
    this.emit({ type: "progress", threadId: id, progress: this.progress(state), seq: state.rev });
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
  private run(state: State): string | null {
    return this.revocation(state) ? null : ordered(state.rows).findLast(body => body.kind === "run" && active(body))?.item ?? null;
  }

  private terminalRun(header: Header, rows: ReadonlyMap<string, Row>, bodies: readonly RecordBody[]): RunProgress | null {
    const latest = bodies.findLast(body => body.kind === "run");
    const progress = latest && progressTerminal(latest.status) ? projectRunProgress(latest, [], () => false) : null;
    return progress && this.withRuntime(progress, header, rows, latest);
  }

  private withRuntime(progress: RunProgress, header: Header, rows: ReadonlyMap<string, Row>, run: RecordBody | undefined): RunProgress {
    const runtime = this.runtimeOfRun(header, rows, run);
    return runtime ? { ...progress, runtime } : progress;
  }

  /** The running turn's start from its `run` record (`data.startedAt`); null when idle or unstated. */
  private progress(state: State): RunProgress | null {
    if (this.revocation(state)) return null;
    const run = ordered(state.rows).findLast(body => body.kind === "run" && active(body));
    if (!run || (run.status !== "running" && run.status !== "waiting")) return null;
    const rows = [...state.rows.values()].sort(comparePosition).map(row => row.item);
    const progress = projectRunProgress(run, rows, id => {
      const row = state.rows.get(id);
      return row?.threadId === state.header.id && row.item.kind === "subagent";
    });
    return progress?.status && progressTerminal(progress.status) ? null : progress && this.withRuntime(progress, state.header, state.rows, run);
  }

  private summary(state: State): ThreadSummary {
    const revoked = this.revocation(state);
    const summary = revoked?.historyUnavailable
      ? this.summarize({ ...state.header, header: {}, projectId: null })
      : this.summarize(state.header, state.rows);
    return revoked
      ? { ...summary, ...revoked, badge: null, waiting: [], location: { ...summary.location, mode: "只读", permissionMode: "read_only" } }
      : summary;
  }

  /** The runtime, model and effort along this thread's records: from the header versions the fold kept and the rows in order. */
  private runLabels(header: Header, rows: ReadonlyMap<string, Row>): RunLabels {
    // Keyed by the events the header kept: the header row is replaced (with its cached index) after every commit, the events are not.
    const events = object(header.header).runtimeEvents;
    const known = this.labelCache.get(rows);
    if (known && known.events === events) return known.labels;
    const labels = runLabelsOf(header.header, [...rows.values()].map(row => ({ item: row.item, position: row })));
    this.labelCache.set(rows, { events, labels });
    return labels;
  }

  /** The runtime a run record ran on: where the run first appeared, against the thread's labels. */
  private runtimeOfRun(header: Header, rows: ReadonlyMap<string, Row>, run: RecordBody | undefined): Runtime | undefined {
    const row = run && rows.get(run.item);
    return row ? labelAt(this.runLabels(header, rows), firstPoint(row)).runtime : undefined;
  }

  private summarize(header: Header, rows: ReadonlyMap<string, Row> = new Map(), bodies = ordered(rows)): ThreadSummary {
    const { id, machineId, archived, unread } = header;
    const canonical = rows.get("itm_thread");
    const runtimeEpoch = Number(canonical?.item.data.runtimeEpoch);
    const savedStart = object(header.header).settingsStart as Position | undefined;
    const start = runtimeEpoch > 0 ? savedStart ?? canonical : undefined;
    // A compacted header occupies its original slot, which predates every runtime switch.
    // A handoff signed for this epoch can establish a later boundary inside the snapshot.
    // Earlier observations without a boundary cannot be attributed to the current runtime.
    const seeded = start?.seq === 1 && start.seedOrder !== undefined;
    const handoff = start && (seeded || !savedStart) ? [...rows.values()].find(row =>
      row.item.kind === "notice" && row.item.status === "completed" &&
      row.item.data.code === "runtime_handoff" && row.item.data.runtimeEpoch === runtimeEpoch &&
      (!seeded || (row.epoch === start.epoch && row.seq === start.seq))) : undefined;
    const labels = this.runLabels(header, rows);
    const events = threadEvents(storedEvents(header.header), rows.values(), object(header.header).permissionEvents);
    const summary = { ...(events.length && { threadEvents: events }), ...summarize(id, machineId, bodies, start
      ? body => {
        const row = rows.get(body.item)!;
        if (seeded && row.epoch === start.epoch && row.seq === start.seq) {
          return !!handoff && recordOrder(row, handoff) > 0;
        }
        return recordOrder(row, handoff && !savedStart && !seeded ? handoff : start) > 0;
      }
      : undefined, body => labelAt(labels, rows.has(body.item) ? firstPoint(rows.get(body.item)!) : undefined)),
      ...(labels.length && { runLabels: labels }), archived, unread, ...resultAt(rows) };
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
