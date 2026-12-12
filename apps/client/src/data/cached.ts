import { isApprovalStop, threadEvents } from "./thread-events";
import { firstPoint, labelAt, runLabelsOf, type RunLabels } from "./run-labels";
import { isProjectId } from "@bosun/identity";
import type { LimitSource } from "./limits";
import { isKnownRuntime, runtimeLabel } from "./runtime-identity";
import { threadProfileOf } from "./native-profiles";
import { headerModelSettings, needsRecordWriter, parentThreadId, pendingQueue, timelineItem, type RecordWriterContext } from "./record-view";
import { PR_SNAPSHOT_ITEM, pullRequestFromRecord, withPullRequests } from "./pull-requests";
import { relationshipHeader } from "./threadRelationships";
import { deriveRunLabels, storedEvents } from "./run-labels";
import { isScratchHeader, scratchLabel } from "../projects/scratch";
import { parseRecordBody, parseWorkspaceRecord, WORKSPACE_ITEM, type RecordBody, type WorkspaceView } from "@bosun/protocol";
import { parseWorkspaceAttachment, WORKSPACE_ATTACHMENT_ITEM } from "@bosun/protocol";
import type { ThreadAttachment } from "./types";
import { messageSnippet, messageText } from "./messageText";
import type { DataSource } from "./source";
import { nativeImportGroup, projectedContinuation, projectedImport } from "./t3";
import { projectedFork } from "./thread-fork";
import { threadDisplayTitle } from "./threadTitle";
import { comparePosition, timelinePosition, type Machine, type Position, type Runtime, type SearchHit, type ThreadSnapshot,
  type ThreadSummary, type TimelineItem, type TimelineRecord } from "./types";

type StoredThread = { id: string; machineId: string; projectId: string | null; header: unknown; archived: boolean; unread?: number };
type StoredRecord = Position & { threadId: string; itemId: string; item: unknown };
type StoredWindow = { item: StoredRecord; older: StoredRecord[]; newer: StoredRecord[] };

export interface CachedStoreBridge {
  listThreads(): Promise<unknown>;
  timeline(id: string, before: Position | null, limit: number, visibleOnly?: boolean): Promise<unknown>;
  timelineAfter(id: string, after: Position, limit: number, visibleOnly?: boolean): Promise<unknown>;
  timelineAround(id: string, itemId: string, limit: number, visibleOnly?: boolean): Promise<unknown>;
  search(query: string, limit: number, includeArchived?: boolean): Promise<unknown>;
  searchThread(id: string, query: string, limit: number): Promise<unknown>;
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
const runtime = (value: unknown): Runtime => runtimeLabel(value, true);

/** A cached `{ epoch, seq }`, or nothing when the index predates it or holds something else. */
function readPosition(value: unknown): { epoch: number; seq: number } | undefined {
  const { epoch, seq } = object(value);
  return Number.isSafeInteger(epoch) && Number.isSafeInteger(seq) && (epoch as number) >= 0 && (seq as number) >= 0
    ? { epoch: epoch as number, seq: seq as number } : undefined;
}

export function summarizeCachedThread({ id, machineId, projectId, header, archived, unread = 0 }: StoredThread, canonicalHeader = header): ThreadSummary {
  const { cachedIndex, runtimeEvents, ...h } = object(header);
  const index = object(cachedIndex);
  let workspace: WorkspaceView | undefined;
  if (index.workspace !== undefined) {
    try {
      const body = parseWorkspaceRecord({ item: WORKSPACE_ITEM, kind: "workspace", status: "completed", ts: 0, data: object(index.workspace) });
      if (body.data.id === id && body.data.owner === machineId) workspace = body.data as WorkspaceView;
    } catch { /* Old or invalid cached metadata never supplies a workspace action. */ }
  }
  let attachment: ThreadAttachment | undefined;
  if (index.attachment !== undefined) {
    try {
      attachment = parseWorkspaceAttachment({ item: WORKSPACE_ATTACHMENT_ITEM, kind: "workspace_attachment", status: "completed", ts: 0,
        data: object(index.attachment) }).data as ThreadAttachment;
    } catch { /* Invalid cached metadata names no worktree. */ }
  }
  const data = object(h.data ?? h);
  const location = object(index.location ?? h.location);
  const locationRuntime = runtime(location.runtime ?? data.runtime);
  const writerSettings = isKnownRuntime(locationRuntime)
    ? index.writerSettings as ThreadSummary["writerSettings"] ?? headerModelSettings(locationRuntime, data) : undefined;
  const project = object(data.project);
  // §5.2.1: a native thread whose header says `project: null` runs in a scratch directory. Imported history
  // with a null project keeps its own grouping (§5.2 import schema); the directory is never named.
  const scratch = isScratchHeader(data);
  const provenance = projectedImport(h, true, machineId);
  const group = nativeImportGroup(provenance.imported);
  const regrouped = group?.kind === "candidate" && isProjectId(projectId) ? projectId : undefined;
  const updatedAt = index.updatedAt ?? h.updatedAt;
  const messageCount = index.messageCount ?? h.messageCount;
  const badge = index.badge === "waiting_approval" || index.badge === "running" ? index.badge : null;
  const resultAt = readPosition(index.resultAt);
  const path = text(location.path ?? project.path);
  const parentId = parentThreadId(data);
  const lineage = relationshipHeader(canonicalHeader);
  // Only the header's own record of its runtimes is known here (no rows): the runtime of each message still comes from where it began.
  const runLabels = deriveRunLabels(storedEvents({ ...h, runtimeEvents }), [], []);
  // A cached header says what the verified one said about its profile; imported history has none.
  const executionProfile = provenance.imported ? undefined : threadProfileOf(data);
  return {
    ...(typeof index.reportedModels === "object" && index.reportedModels !== null && { reportedModels: Object.fromEntries(Object.entries(object(index.reportedModels)).filter((pair): pair is [string, string] => typeof pair[1] === "string")) }),
    ...provenance, ...projectedContinuation(canonicalHeader, id, machineId), ...projectedFork(canonicalHeader, id, machineId),
    ...(workspace && { workspace }),
    ...(attachment && { attachment }), ...(writerSettings && { writerSettings }), ...(runLabels.length && { runLabels }),
    ...(executionProfile && executionProfile.kind !== "none" && { executionProfile }),
    ...(typeof data.runtimeEpoch === "number" && Number.isSafeInteger(data.runtimeEpoch) && data.runtimeEpoch >= 0 &&
      { runtimeEpoch: data.runtimeEpoch }),
    id, archived, ...(parentId && { parentThreadId: parentId }), title: threadDisplayTitle({ title: text(index.title ?? h.title ?? data.title), id }),
    location: {
      machineId, path, runtime: locationRuntime,
      ...(projectId && { projectId }),
      ...(scratch && { scratch: true as const }),
      project: regrouped || text(location.project) || text(project.name) || text(project.title) || text(provenance.imported?.data.project?.title)
        || text(project.id) || path.split("/").filter(Boolean).at(-1) || projectId ||
        scratchLabel(data) || (group?.kind === "candidate" ? "发现的项目" : group ? "无项目" : "本地历史"),
      model: text(location.model ?? data.model), branch: text(location.branch ?? project.branch), mode: "只读",
    },
    updatedAt: Math.max(typeof updatedAt === "number" ? updatedAt : 0,
      provenance.imported?.data.importedFrom.updatedAt ?? 0),
    badge, unread, messageCount: typeof messageCount === "number" ? messageCount : 0, ...(resultAt && { resultAt }),
    waiting: badge === "waiting_approval" ? ["approval"] : [], subtasks: [], ...(lineage && { relationshipHeader: lineage }),
  };
}

type PageWriterContext = RecordWriterContext & { labels: RunLabels };

function record({ threadId, itemId, item: raw, ...position }: StoredRecord, writer?: PageWriterContext): TimelineRecord | undefined {
  const stored = object(raw);
  let item: TimelineItem;
  if (typeof stored.item === "string" && typeof stored.status === "string") {
    const context = writer && needsRecordWriter(stored.kind) ? {
      writer: writer.writer, runtime: labelAt(writer.labels, firstPoint(position)).runtime ?? writer.runtime,
      delegated: writer.delegated === true,
    } : undefined;
    const mapped = timelineItem(parseRecordBody(stored), context);
    if (!mapped) return;
    item = mapped.kind === "assistant" ? { ...mapped, streaming: false } : mapped;
  } else if (stored.kind === "user" || stored.kind === "assistant") {
    item = { ...stored, id: itemId, md: text(stored.md), kind: stored.kind, streaming: false };
  } else if ((stored.kind === "worklog" && typeof stored.summary === "string" && Array.isArray(stored.steps))
    || (stored.kind === "approval" && typeof stored.command === "string")
    || (stored.kind === "subtask" && typeof stored.title === "string")) {
    // The client projection can store the view model directly.
    item = { ...stored, id: itemId } as TimelineItem;
  } else {
    const data = object(stored.data);
    const md = text(data.markdown ?? data.text ?? stored.text) || "此记录暂无法显示。";
    item = stored.kind === "user_message"
      ? { kind: "user", id: itemId, md }
      : { kind: "assistant", id: itemId, md, streaming: false };
  }
  const ts = stored.ts;
  return { threadId, position: timelinePosition({ ...position, itemId }), item, seq: 0,
    ...(typeof ts === "number" && Number.isFinite(ts) && ts > 0 && { ts }) };
}

export class CachedHistory {
  constructor(private readonly bridge: CachedStoreBridge) {}

  protected async cachedSummary(row: StoredThread): Promise<ThreadSummary> {
    const header = object(row.header);
    // Older stores kept the bare header payload. Read the canonical record to confirm its lineage.
    if (header.kind !== "thread" && (header.parent || header.nativeSessions || header.continuedFrom)) {
      // Keep cached history usable if this optional lookup is unavailable.
      const window = await this.bridge.timelineAround(row.id, "itm_thread", 0).catch(() => null) as StoredWindow | null;
      const record = window?.item;
      return summarizeCachedThread(row, record?.threadId === row.id && record.itemId === "itm_thread" ? record.item : null);
    }
    return summarizeCachedThread(row);
  }

  async timeline(id: string, limit: number, cursor?: { before: Position } | { after: Position }) {
    const rows = cursor && "after" in cursor
      ? await this.bridge.timelineAfter(id, cursor.after, limit, true)
      : await this.bridge.timeline(id, cursor?.before ?? null, limit, true);
    const page = rows as StoredRecord[];
    const writer = await this.writerContext(id, page);
    return page.flatMap(row => record(row, writer) ?? []);
  }

  protected async cachedPullRequests(thread: string) {
    const entry = await this.bridge.timelineAround(thread, PR_SNAPSHOT_ITEM, 1) as StoredWindow | null;
    if (entry?.item.threadId !== thread || entry.item.itemId !== PR_SNAPSHOT_ITEM) return [];
    const pr = pullRequestFromRecord(entry.item.item);
    return pr ? [pr] : [];
  }

  /** Reconstruct locally persisted queued messages (`user_message` with status `pending`/`waiting`) for offline cold start. */
  protected async cachedActivity(id: string, header: unknown) {
    const activity: (Position & { item: RecordBody })[] = [];
    const matched = new Map<string, { row: StoredRecord; body: RecordBody }>();
    let before: Position | null = null;
    const seenCursors = new Set<string>();
    for (;;) {
      const page = await this.bridge.timeline(id, before, 200, false) as StoredRecord[];
      if (!Array.isArray(page) || page.length === 0) break;
      for (const row of page) {
        if (matched.has(row.itemId)) continue;
        try {
          const body = parseRecordBody(row.item);
          if (body.kind === "run" || body.kind === "notice" || isApprovalStop(body)) activity.push({ ...row, item: body });
          if (body.kind === "user_message" && (body.status === "pending" || body.status === "waiting")) {
            matched.set(row.itemId, { row, body });
          }
        } catch { /* legacy view-only row */ }
      }
      if (page.length < 200) break;
      const next = timelinePosition(page[page.length - 1]!);
      const cursorKey = JSON.stringify(next);
      if (seenCursors.has(cursorKey)) break;
      seenCursors.add(cursorKey);
      before = next;
    }
    // `timeline()` returns pages newest-first (descending); sort ascending to match online `RecordProjection.thread`.
    const ascending = [...matched.values()]
      .reverse()
      .sort((a, b) => a.row.epoch - b.row.epoch || a.row.seq - b.row.seq || comparePosition(a.row, b.row))
      .map(entry => entry.body);
    return { queued: pendingQueue(ascending), events: threadEvents(storedEvents(header), activity, object(header).permissionEvents) };
  }

  async around(id: string, itemId: string, limit: number) {
    const window = await this.bridge.timelineAround(id, itemId, limit, true) as StoredWindow | null;
    if (!window) return null;
    const writer = await this.writerContext(id, [window.item, ...window.older, ...window.newer]);
    const item = record(window.item, writer);
    return item ? { item, older: window.older.flatMap(row => record(row, writer) ?? []),
      newer: window.newer.flatMap(row => record(row, writer) ?? []) } : null;
  }

  private async writerContext(id: string, rows: readonly StoredRecord[]): Promise<PageWriterContext | undefined> {
    if (!rows.some(row => needsRecordWriter(object(row.item).kind))) return;
    // The encrypted cache persists the authenticated writer. Never trust a request's self-declared target.
    const header = (await this.bridge.listThreads() as StoredThread[]).find(row => row.id === id);
    if (header) {
      const summary = summarizeCachedThread(header);
      return { writer: header.machineId, runtime: summary.location.runtime, delegated: !!summary.relationshipHeader?.parent?.task,
        labels: runLabelsOf(header.header, []) };
    }
  }

  async searchMessages(query: string, threadId: string | null, limit: number, includeArchived = false): Promise<SearchHit[]> {
    const rows = threadId
      ? await this.bridge.searchThread(threadId, query, limit)
      : await this.bridge.search(query, limit, includeArchived);
    return (rows as StoredRecord[]).flatMap((row) => {
      const mapped = record(row);
      return mapped ? [{ threadId: row.threadId, itemId: row.itemId, snippet: messageSnippet(messageText(mapped.item), query) }] : [];
    });
  }
}

/** No usage-limit data in the cached projection: an empty snapshot, and commands are refused. */
const noLimits: LimitSource = {
  now: () => Date.now(),
  snapshot: () => ({ accounts: [], threads: {}, attempts: {}, bindings: {} }),
  limitResume: async () => { throw new Error("Cached history is read-only until relay sync is connected"); },
  retryNow: async () => { throw new Error("Cached history is read-only until relay sync is connected"); },
  reassign: async () => { throw new Error("Cached history is read-only until relay sync is connected"); },
  cancelAttempt: async () => { throw new Error("Cached history is read-only until relay sync is connected"); },
  subscribe: () => () => {},
};

const unavailable = async () => { throw new Error("Cached history is read-only until relay sync is connected"); };

/** Local projection reader while the relay data source is being implemented. */
export class CachedDataSource extends CachedHistory implements DataSource {
  readonly readOnly = true;
  readonly limits = noLimits;
  private readonly headers = new Map<string, unknown>();
  private readonly summaries = new Map<string, ThreadSummary>();

  static async open(bridge: CachedStoreBridge): Promise<CachedDataSource> {
    const rows = await bridge.listThreads() as StoredThread[];
    const source = new CachedDataSource(bridge);
    for (const row of rows) {
      source.headers.set(row.id, row.header);
      source.summaries.set(row.id, await source.cachedSummary(row));
    }
    return source;
  }

  /** Use the signed projection's read rules, including writer cutoffs, without any action ports. */
  static fromProjection(
    bridge: CachedStoreBridge,
    projection: Pick<DataSource, "threads" | "thread" | "timeline" | "around" | "searchMessages" | "subscribe">,
    requireAccess: () => void,
    accountId?: string,
  ): DataSource {
    async function read<T>(work: () => Promise<T>): Promise<T> {
      requireAccess();
      const result = await work();
      requireAccess();
      return result;
    }
    return Object.assign(new CachedDataSource(bridge), {
      ...(accountId && { accountId }),
      subscribe: projection.subscribe.bind(projection),
      threads: () => read(() => projection.threads()),
      thread: (id: string) => read(() => projection.thread(id)),
      timeline: (...args: Parameters<DataSource["timeline"]>) => read(() => projection.timeline(...args)),
      around: (...args: Parameters<DataSource["around"]>) => read(() => projection.around(...args)),
      searchMessages: (...args: Parameters<DataSource["searchMessages"]>) => read(() => projection.searchMessages(...args)),
    });
  }

  private constructor(bridge: CachedStoreBridge) { super(bridge); }

  connection() { return "offline" as const; }
  async machines(): Promise<Machine[]> { return []; }
  async threads() {
    return [...this.summaries.values()].map((summary) => ({ ...summary, seq: 0 })).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async thread(id: string): Promise<ThreadSnapshot> {
    const summary = this.summaries.get(id);
    if (!summary) throw new Error("Unknown cached thread");
    // Failed optional lookups must not prevent opening the cached conversation.
    const [pullRequests, activity] = await Promise.all([
      this.cachedPullRequests(id).catch(() => []),
      this.cachedActivity(id, this.headers.get(id)).catch(() => ({ queued: [], events: [] })),
    ]);
    return { summary: { ...summary, threadEvents: activity.events }, run: null, queued: activity.queued, details: withPullRequests(null, pullRequests), seq: 0 };
  }

  async listFiles() { return []; }
  async readFile() { return undefined; }
  async searchFiles() { return []; }
  async openFileInEditor() { return undefined; }
  async mergePullRequest() { return false; }

  subscribe() { return () => {}; }
  previewSource = unavailable;
  createReference = unavailable;
  readRef = unavailable;
  sendMessage = unavailable;
  steer = unavailable;
  queue = unavailable;
  editQueued = unavailable;
  removeQueued = unavailable;
  interrupt = unavailable;
  approve = unavailable;
  replyToSubtask = unavailable;
  answerQuestion = unavailable;
  reviewPlan = unavailable;
  provideSecret = unavailable;
  declineSecret = unavailable;
  deleteSecret = unavailable;
  runScript = unavailable;
  stopScript = unavailable;
  uploadAttachment = unavailable;
}
