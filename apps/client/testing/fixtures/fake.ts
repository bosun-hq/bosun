// A DataSource with no network: seed data from ./fixtures and scripted agents that stream
// replies on timers. It behaves like the relay client will (snapshots, then events), so the UI
// and its tests do not know the difference.
import { createFakeTerminalTransport } from "../../src/data/fakeTerminal";
import {
  APPROVED_REPLY,
  details,
  LONG_THREAD_ID,
  LONG_THREAD_SIZE,
  machines,
  replyTo,
  SIGN_DIFF,
  steerReply,
  threadSummaries,
  t3Report,
  timeline,
} from "../../src/data/fixtures";
import { memoryChatSettings } from "../../src/data/chatSettings";
import { allVisibleRuntimeIds, type UsageConsentPreference } from "../../src/data/usage-consent";
import { FakeLimits, type FakeLimitOptions } from "./fakeLimits";
import { FakePreviews } from "./prPanelPreviews";
import type { GitHubPreviewSource } from "../../src/data/github-previews";
import { previewSources, readPreviewSource, readRange } from "../../src/data/fakeRefs";
import { fileFixtures } from "./fileFixtures";
import { searchFiles, type FileSearchMode } from "../../src/data/files";
import { limitThreadSeeds, limitTimeline } from "./limitFixtures";
import { labelAt, type RunLabels } from "../../src/data/run-labels";
import { messageSnippet, messageText, splitRefs } from "../../src/data/messageText";
import { longHistory, longReply } from "../../src/data/longHistory";
import { effectiveMode } from "../../src/data/modes";
import type { PermissionSource } from "../../src/data/permissions";
import type { IncomingTaskSource } from "../../src/data/incoming-tasks";
import { deletable, formatSecretLifetime, isOffered } from "../../src/data/secrets";
import { CHARTS_THREAD_ID, chartReply, chartsSummary, chartsTimeline } from "../../src/data/chartFixtures";
import { MEDIA_THREAD_ID, mediaDraftAttachments, mediaSummary, mediaTimeline } from "../../src/data/mediaFixtures";
import { SUBAGENT_THREAD_ID, subagentSummary, subagentTimeline } from "../../src/data/subagentFixtures";
import type { ApprovalOptions } from "../../src/commands/types";
import { type DataSource, StaleRunError } from "../../src/data/source";
import type { StatusSnapshot, StatusTask } from "../../src/data/status";
import { canMergePullRequest, samePullRequest } from "../../src/data/types";
import { handoffMessages, isImported, resolveImportedResume, type ContinueMethod, type ContinueResult, type NativeResume } from "../../src/data/t3";
import type {
  ApprovalDecision,
  AssistantItem,
  ConnectionState,
  DataEvent,
  FileRef,
  ImageRef,
  Machine,
  LineRange,
  ReferenceContent,
  ReferenceInput,
  ReferenceLink,
  PendingAttachment,
  PullRequest,
  PullRequestRef,
  QueuedMessage,
  QuestionAnswer,
  SecretDelivery,
  ReplyTarget,
  SubtaskItem,
  ThreadBadge,
  ThreadDetails,
  ThreadId,
  ThreadIndexEntry,
  ThreadSnapshot,
  ThreadSummary,
  TimelineItem,
  TimelineRecord,
  Position,
  SearchHit,
  WaitingKind,
} from "../../src/data/types";

export type FakeOptions = {
  /** Start with no threads, like a brand-new account. */
  empty?: boolean;
  /** Streaming speed of the fake agents. */
  tokensPerSecond?: number;
  /** Scripted reasoning streamed before each reply, as the `reasoning` events of a live source. */
  reasoning?: string;
  /** Time until the fake relay connection is up. */
  connectDelayMs?: number;
  /** How long an approved subtask runs before it reports done. */
  subtaskRunMs?: number;
  /** Size of the long imported thread. */
  longThreadSize?: number;
  /** Adds the 并行排查回调失败 thread: two native subagents, one waiting on an approval of its own. */
  subagents?: boolean;
  /** Optional timeline fixture for tests that need specific records at page boundaries. */
  timelineFixture?: (thread: ThreadId, items: TimelineItem[]) => TimelineItem[];
  /** The fake usage-limit clock (#116). */
  limits?: FakeLimitOptions;
  /** Opt-in incoming decision fixture. Live and cached sources do not use it. */
  incomingTasks?: (changed: () => void) => IncomingTaskSource;
  /** The machines' advertised modes (`createFakePermissions`); without it the fake offers none. */
  permissions?: PermissionSource;
  /** Lets the fake runtime report a missing session on the original machine. */
  nativeSessionAvailable?: (session: NativeResume) => boolean;
  /** What the PR and issue panel reads (a `FakePreviews` serves the demo PRs). Without it the source has no previews, as a cached,
   * read-only start has none: the desktop panel shows the thread's own PR record and the iPhone has no PR page. */
  githubPreviews?: GitHubPreviewSource;
  /** The signed PR checkout of the PR panel (#688), scripted per test. Without it the source cannot check a PR out. */
  checkoutPullRequest?: DataSource["checkoutPullRequest"];
  /** Usage consent mode for fixture apps: defaults to pre-approved so existing chart/board tests
   * stay focused on visuals; pass `"ask"` to exercise first-visit consent flows. */
  usageConsent?: "ask" | UsageConsentPreference;
};

type Turn = { itemId: string; tokens: string[]; next: number; timer: number | undefined; mirrored?: boolean;
  /** Unix ms the turn began, for the run-progress pill. */
  startedAt?: number;
  /** Reasoning tokens still to stream before the reply's item exists. */
  thought?: { id: string; tokens: string[]; next: number };
};

type ThreadState = {
  summary: ThreadSummary;
  items: TimelineItem[] | null; // loaded lazily (the long thread is generated on first open)
  queued: QueuedMessage[];
  turn: Turn | null;
  details?: ThreadDetails;
  /** Revision shared by item, summary, turn and queue events and snapshots. */
  seq: number;
  activity: Map<string, number>;
  rememberedReply?: string;
};

/** What a thread that has never switched records: its header's runtime and model cover every message from the first one on. The fake's
 * item `n` sits at position `{ epoch: 0, seq: n }`, so a segment at `seq: 0` starts at the first item. */
function genesisLabels(location: ThreadSummary["location"]): RunLabels {
  return [{ at: { epoch: 0, seq: 0 }, runtime: location.runtime, ...(location.model && { model: location.model }) }];
}

/** Splits a reply into stream tokens: words for Latin text, two or three characters for CJK. */
export function tokenize(md: string): string[] {
  return md.match(/[　-鿿＀-￯]{1,3}|[^\s　-鿿＀-￯]+\s*|\s+/g) ?? [];
}


/** A message's images and files from the composer's attachments. */
function media(attachments: PendingAttachment[]): { images?: ImageRef[]; files?: FileRef[] } {
  const images: ImageRef[] = attachments
    .filter((a) => a.kind === "image")
    .map((a) => ({ id: a.id, name: a.name, width: a.width ?? 1440, height: a.height ?? 900, bytes: a.bytes, local: a.local, tint: a.tint, accent: a.accent }));
  const files: FileRef[] = attachments.filter((a) => a.kind === "file").map((a) => ({ id: a.id, name: a.name, bytes: a.bytes, detail: "已加密" }));
  return { ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
}

const clock = (t: number) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

type Activity = Omit<StatusTask, "since">;
const activityKey = (task: Activity) => `${task.waitingFor ?? "running"}:${task.itemId ?? task.threadId}`;

function waitingKind(i: TimelineItem): WaitingKind | undefined {
  if (i.kind === "approval" && i.state === "pending") return "approval";
  if ((i.kind === "question" || i.kind === "secret") && i.state === "waiting") return i.kind;
  if (i.kind === "plan_review" && i.state === "waiting") return "plan";
}

export class FakeDataSource implements DataSource {
  readonly chatSettings = memoryChatSettings();
  readonly initialUsageConsent: UsageConsentPreference | undefined;
  readonly terminalTransport = createFakeTerminalTransport();
  private listeners = new Set<(event: DataEvent) => void>();
  private state: ConnectionState = "connecting";
  private threadsById = new Map<ThreadId, ThreadState>();
  private ids = 0;
  private refs = new Map<string, ReferenceContent>();
  /** Attachments whose fake upload is running. */
  private uploading = new Set<string>();
  private readonly mergedPrs: PullRequestRef[] = [];
  private readonly tokensPerSecond: number;
  private readonly subtaskRunMs: number;
  private readonly longThreadSize: number;
  private readonly timelineFixture: FakeOptions["timelineFixture"];
  /** Usage limits and the account snapshot (#116), on their own fake clock. */
  readonly limits: FakeLimits;
  readonly incomingTasks?: IncomingTaskSource;
  /** What the PR and issue panel reads (#671); scripted per test, never a real machine. */
  readonly githubPreviews: GitHubPreviewSource | undefined;
  readonly checkoutPullRequest: DataSource["checkoutPullRequest"];
  /** The fake applies a subtask decision itself; the signed source never does. */
  readonly canApproveSubtask = true;
  readonly permissions?: PermissionSource;
  private readonly limitStart: number;

  constructor(private readonly options: FakeOptions = {}) {
    this.tokensPerSecond = options.tokensPerSecond ?? 30;
    this.subtaskRunMs = options.subtaskRunMs ?? 3000;
    if (options.incomingTasks) {
      this.incomingTasks = options.incomingTasks(() => this.emit({ type: "incoming-tasks" }));
    }
    this.permissions = options.permissions;
    this.githubPreviews = options.githubPreviews;
    this.checkoutPullRequest = options.checkoutPullRequest;
    this.initialUsageConsent = options.usageConsent === "ask"
      ? undefined
      : options.usageConsent ?? { decided: true, allowedRuntimes: allVisibleRuntimeIds() };
    // A merge by the signed command shows in the next read of the PR.
    if (this.githubPreviews instanceof FakePreviews) {
      this.githubPreviews.options.merged ??= (target) => this.mergedPrs.some((merged) => merged.repo === target.repo && merged.number === target.number);
    }
    this.longThreadSize = options.longThreadSize ?? LONG_THREAD_SIZE;
    this.timelineFixture = options.timelineFixture;
    this.limits = new FakeLimits(this.limitHooks(), options.limits);
    this.limitStart = this.limits.now();
    const now = Date.now();
    const seeds = options.empty ? [] : [...threadSummaries(now), ...limitThreadSeeds(now), mediaSummary(now), chartsSummary(now),
      ...(options.subagents ? [subagentSummary(now)] : [])];
    for (const seed of seeds) {
      const summary: ThreadSummary = { ...seed, waiting: [], subtasks: [], runLabels: genesisLabels(seed.location) };
      if (summary.id === LONG_THREAD_ID) summary.messageCount = this.longThreadSize;
      const t: ThreadState = { summary, items: null, queued: [], turn: null, seq: 0, activity: new Map() };
      this.threadsById.set(summary.id, t);
      if (!isImported(summary) && summary.id !== LONG_THREAD_ID) {
        const items = this.items(t);
        t.summary = { ...summary, ...this.derived(items, summary.location, summary.runLabels), ...(this.timelineFixture ? { messageCount: items.length } : {}) };
        for (const item of items) {
          if (item.kind === "subtask") this.seedChild(t, item);
        }
        this.updateActivity(t, seed.updatedAt);
      }
    }
    setTimeout(() => this.setConnection("connected"), options.connectDelayMs ?? 400);
  }

  // Reads

  connection(): ConnectionState {
    return this.state;
  }

  async machines(): Promise<Machine[]> {
    return machines.map((m) => ({ ...m }));
  }

  async threads(): Promise<ThreadIndexEntry[]> {
    return [...this.threadsById.values()]
      .filter((t) => !t.summary.parentThreadId)
      .map((t) => ({ ...t.summary, seq: t.seq }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  status(): StatusSnapshot {
    const running: StatusTask[] = [];
    const waiting: StatusTask[] = [];
    for (const t of this.threadsById.values()) {
      this.collectActivity(t, (task) => {
        const since = t.activity.get(activityKey(task)) ?? t.summary.updatedAt;
        (task.waitingFor ? waiting : running).push({ ...task, since });
      });
    }
    waiting.sort((a, b) => a.since - b.since);
    const { accounts, threads, attempts } = this.limits.snapshot();
    const scheduled = [
      ...Object.entries(threads).map(([threadId, limit]) => ({ threadId, ...limit })),
      ...Object.values(attempts).map((attempt) => ({ threadId: attempt.attempt, ...attempt })),
    ];
    return {
      accounts: accounts.map((account) => ({
        ...account,
        updatedAt: this.limits.now(),
        windows: account.windows,
        scheduledContinues: scheduled.flatMap((pause) => {
          const title = this.threadsById.get(pause.threadId)?.summary.title;
          return pause.account === account.account && pause.autoResume && pause.resumeAt !== null && title
            ? [{ threadId: pause.threadId, title, resumeAt: pause.resumeAt }]
            : [];
        }),
      })),
      running,
      waiting,
    };
  }

  async thread(id: ThreadId): Promise<ThreadSnapshot> {
    const t = this.get(id);
    if (t.summary.badge === "new_result") this.setSummary(t, { badge: null, badgeText: undefined });
    return {
      summary: t.summary,
      run: t.turn?.itemId ?? null,
      progress: t.turn?.startedAt ? { startedAt: t.turn.startedAt } : null,
      queued: t.queued,
      details: this.detailsOf(t),
      seq: t.seq,
      previewSources: previewSources(t.summary).map(({ id, label, type }) => ({ id, label, type })),
      skills: id === "t-pay" ? [{ id: "review", label: "代码审查", invocation: "/review " }] : undefined,
      draftAttachments: id === MEDIA_THREAD_ID ? mediaDraftAttachments() : undefined,
    };
  }

  async resolveSubtaskThread(parentId: string, itemId: string) {
    return this.threadsById.get(itemId)?.summary.parentThreadId === parentId ? itemId : undefined;
  }

  async timeline(id: ThreadId, limit: number, cursor?: { before: Position } | { after: Position }): Promise<TimelineRecord[]> {
    const t = this.get(id);
    const items = this.items(t);
    if (cursor && "after" in cursor) {
      const start = cursor.after.seq + 1;
      return items.slice(start, start + limit).map((_, i) => this.record(t, start + i));
    }
    const end = cursor ? cursor.before.seq : items.length;
    const start = Math.max(0, end - limit);
    return items.slice(start, end).map((_, i) => this.record(t, start + i)).reverse();
  }

  async around(id: ThreadId, itemId: string, limit: number) {
    const t = this.get(id);
    const seq = this.items(t).findIndex((item) => item.id === itemId);
    if (seq < 0) return null;
    const item = this.record(t, seq);
    return {
      item,
      older: await this.timeline(id, limit, { before: item.position }),
      newer: await this.timeline(id, limit, { after: item.position }),
    };
  }

  async searchMessages(query: string, threadId: ThreadId | null, limit: number): Promise<SearchHit[]> {
    const needle = query.toLowerCase();
    const hits: SearchHit[] = [];
    const threads = threadId ? [this.get(threadId)] : this.threadsById.values();
    for (const thread of threads) {
      const items = this.items(thread);
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]!;
        if (item.subagent) continue;
        const text = messageText(item);
        if (!text.toLowerCase().includes(needle)) continue;
        hits.push({ threadId: thread.summary.id, itemId: item.id, snippet: messageSnippet(text, query) });
        if (hits.length === limit) return hits;
      }
    }
    return hits;
  }

  private record(thread: ThreadState, seq: number): TimelineRecord {
    const item = this.items(thread)[seq]!;
    const turn = thread.turn;
    return {
      threadId: thread.summary.id,
      position: { epoch: 0, seq },
      seq: thread.seq,
      item: turn && turn.itemId === item.id && item.kind === "assistant"
        ? { ...item, md: turn.tokens.slice(0, turn.next).join("") }
        : item,
    };
  }

  private fileProject(threadId: ThreadId) {
    return fileFixtures(this.get(threadId).summary.location.project);
  }

  async listFiles(threadId: ThreadId, _signal?: AbortSignal, path?: string) {
    const tree = this.fileProject(threadId).tree;
    if (!path) return tree;
    let current = tree;
    for (const segment of path.split("/")) {
      const next = current.find((node) => node.kind === "directory" && node.name === segment);
      if (!next || next.kind !== "directory") return [];
      current = next.children;
    }
    return current;
  }

  async readFile(threadId: ThreadId, path: string) {
    const { files } = this.fileProject(threadId);
    const fixture = Object.hasOwn(files, path) ? files[path] : undefined;
    return typeof fixture === "function" ? fixture() : fixture;
  }

  async searchFiles(threadId: ThreadId, query: string, mode: FileSearchMode) {
    const { tree, files } = this.fileProject(threadId);
    return searchFiles(tree, (path) => {
      const fixture = files[path];
      return typeof fixture === "function" ? undefined : fixture;
    }, query, mode);
  }

  async openFileInEditor(threadId: ThreadId, path: string) {
    if (Object.hasOwn(this.fileProject(threadId).files, path)) return `编辑器预览 · ${path}`;
  }

  async previewSource(threadId: ThreadId, sourceId: string): Promise<ReferenceContent> {
    const source = previewSources(this.get(threadId).summary).find(({ id }) => id === sourceId);
    if (!source) throw new Error("Unknown preview source");
    return readPreviewSource(source);
  }

  async createReference(threadId: ThreadId, input: ReferenceInput): Promise<ReferenceLink> {
    const thread = this.writable(threadId);
    let label: string;
    let content: ReferenceContent;
    if (input.type === "message_text") {
      const item = this.items(thread).find(({ id }) => id === input.itemId);
      if ((item?.kind !== "user" && item?.kind !== "assistant") || !input.text.length) throw new Error("Invalid message selection");
      label = input.text.trim().split(/\r\n|\r|\n/, 1)[0] || "消息选区";
      if (label.length > 42) label = `${label.slice(0, 42)}…`;
      content = { type: input.type, text: input.text };
    } else {
      const source = previewSources(thread.summary).find(({ id }) => id === input.sourceId);
      if (!source || source.type !== input.type) throw new Error("Unknown reference source");
      const range = input.type === "image" ? undefined : input.range;
      content = readRange(await readPreviewSource(source), range);
      label = source.label;
      if (range) label += range[0] === range[1] ? ` L${range[0]}` : ` L${range[0]}–${range[1]}`;
    }
    const ref = this.nextId("ref");
    this.refs.set(ref, content);
    return { ref, label };
  }

  async readRef({ ref, range }: { ref: string; range?: LineRange }): Promise<ReferenceContent> {
    return readRange(this.referenceContent(ref), range);
  }

  async t3Imports() {
    return [{ machineId: "mac-mini", report: t3Report(this.longThreadSize) }];
  }

  // Commands

  async continueImportedThread(threadId: ThreadId, method: ContinueMethod): Promise<ContinueResult> {
    const original = this.get(threadId);
    const header = original.summary.imported;
    if (!header) return { ok: false, reason: "unbound" };
    const id = `continued-${method}-${threadId}`;
    if (this.threadsById.has(id)) return { ok: true, threadId: id };
    if (this.state !== "connected" || !machines.find((m) => m.id === header.data.machine)?.online) {
      return { ok: false, reason: "offline" };
    }
    let cwd = original.summary.location.path;
    if (method === "native") {
      const binding = resolveImportedResume(header);
      if ("reason" in binding) return { ok: false, reason: binding.reason };
      if (this.options.nativeSessionAvailable?.(binding.session) === false) {
        return { ok: false, reason: "session-unavailable" };
      }
      cwd = binding.session.cwd;
    }

    // A continuation opens its own writable thread. Only message rows are carried into its
    // timeline, so historical approvals and subtasks remain attached to the imported snapshot.
    const history = this.items(original);
    const items: TimelineItem[] = method === "native"
      ? history.filter((item) => item.kind === "user" || item.kind === "assistant")
      : handoffMessages(history).map(({ role, text }) => {
          const message = { id: this.nextId(role), md: text };
          return role === "assistant" ? { kind: role, streaming: false, ...message } : { kind: role, ...message };
        });
    const rememberedReply = items.findLast((item) => item.kind === "assistant")?.md;
    const summary: ThreadSummary = {
      id, title: original.summary.title, updatedAt: Date.now(), badge: null,
      location: { ...original.summary.location, machineId: header.data.machine, path: cwd },
      messageCount: items.length, waiting: [], subtasks: [],
      continuedFrom: { threadId, method },
    };
    this.threadsById.set(id, { summary, items, queued: [], turn: null, seq: 0, activity: new Map(), rememberedReply });
    this.emit({ type: "thread", summary, seq: 0 });
    return { ok: true, threadId: id };
  }

  async sendMessage(threadId: ThreadId, text: string, attachments: PendingAttachment[] = [], refs?: ReferenceLink[]): Promise<void> {
    const t = this.writable(threadId);
    if (!t.turn) this.limits.beforeSend(threadId);
    if (t.turn || t.queued.length || !this.limits.canDispatch(threadId)) {
      await this.queue(threadId, text, undefined, attachments, refs);
      this.drainQueue(t);
      return;
    }
    this.deliverMessage(t, text, attachments, refs);
  }

  async steer(threadId: ThreadId, text: string, attachments: PendingAttachment[] = [], expectedRun?: string | null, refs?: ReferenceLink[]): Promise<void> {
    const t = this.writable(threadId);
    if (expectedRun !== undefined && (t.turn?.itemId ?? null) !== expectedRun) throw new StaleRunError();
    if (!t.turn) return this.sendMessage(threadId, text, attachments, refs);
    // The account may have become limited since the composer chose to steer.
    if (!this.limits.canDispatch(threadId)) return this.queue(threadId, text, undefined, attachments, refs);
    // The agent takes the steer mid-turn: what it wrote so far stays, then it answers the steer.
    this.finishTurn(t, "steered");
    const at = clock(Date.now());
    this.push(t, { kind: "user", id: this.nextId("u"), md: text, ...(refs?.length ? { refs } : {}), steer: true, meta: `插话 · 已送达当前回合 · ${at}`, from: "这台 Mac", at, ...media(attachments) });
    this.startTurn(t, this.withContext(steerReply(text), this.referenceContext(refs)));
  }

  async queue(threadId: ThreadId, text: string, replyTo?: ReplyTarget, attachments: PendingAttachment[] = [], refs?: ReferenceLink[]): Promise<void> {
    const t = this.writable(threadId);
    const q: QueuedMessage = { id: this.nextId("q"), text, ...(replyTo ? { replyTo } : {}), ...(attachments.length ? { attachments } : {}), ...(refs?.length ? { refs } : {}) };
    t.queued = [...t.queued, q];
    this.emit({ type: "queue", threadId, queued: t.queued, seq: ++t.seq });
  }

  async editQueued(threadId: ThreadId, queuedId: string, text: string): Promise<void> {
    const t = this.writable(threadId);
    t.queued = t.queued.map((q) => (q.id === queuedId ? { ...q, text } : q));
    this.emit({ type: "queue", threadId, queued: t.queued, seq: ++t.seq });
  }

  async removeQueued(threadId: ThreadId, queuedId: string): Promise<void> {
    const t = this.writable(threadId);
    t.queued = t.queued.filter((q) => q.id !== queuedId);
    this.emit({ type: "queue", threadId, queued: t.queued, seq: ++t.seq });
  }

  /** The scripted agent has one reply style, so only the accepted settings are recorded. */
  readonly threadSettings = new Map<ThreadId, { model?: string; effort?: string; fast?: boolean }>();
  async setThreadSettings(threadId: ThreadId, settings: { model?: string; effort?: string; fast?: boolean }): Promise<void> {
    this.writable(threadId);
    this.threadSettings.set(threadId, { ...this.threadSettings.get(threadId), ...settings });
  }

  /** The labels once a header version starts `runtime` here: as the live projection folds it, the new segment begins where the next
   * item will be. */
  private labelsAfterSwitch(t: ThreadState, runtime: ThreadSummary["location"]["runtime"], settings: { model?: string; effort?: string }): RunLabels {
    const labels = t.summary.runLabels ?? genesisLabels(t.summary.location);
    return [...labels, { at: { epoch: 0, seq: this.items(t).length }, runtime,
      ...(settings.model && { model: settings.model }), ...(settings.effort && { effort: settings.effort }) }];
  }

  /** Test hook: the writer accepted a 换 agent (§10.3). The header now names the new runtime, model and effort and the next epoch, and
   * everything already in the thread keeps the runtime it ran on, as in the live source. Items pushed after it belong to the new one. */
  applyRuntimeSwitch(threadId: ThreadId, runtime: ThreadSummary["location"]["runtime"], settings: { model: string; effort?: string }): void {
    const t = this.writable(threadId);
    const runtimeEpoch = (t.summary.runtimeEpoch ?? 0) + 1;
    this.setSummary(t, {
      runtimeEpoch,
      location: { ...t.summary.location, runtime, model: settings.model },
      // What the verified header carries (headerModelSettings): the record that tells the pickers the switch has landed.
      writerSettings: { record: `header:${runtimeEpoch}`, current: { runtime, model: settings.model, ...(settings.effort && { effort: settings.effort }) } },
      runLabels: this.labelsAfterSwitch(t, runtime, settings),
    });
  }

  /** Test hook: the thread reports this mode label (what a writer does on its own, e.g. when its cap changes). */
  reportMode(threadId: ThreadId, label: string): void {
    const t = this.threadsById.get(threadId);
    if (t) this.setSummary(t, { location: { ...t.summary.location, mode: label } });
  }

  /** Test hook: the thread's header reports more, as its writer does (the runtime epoch, the settings that run and that wait for the next turn). */
  reportSummary(threadId: ThreadId, patch: Partial<ThreadSummary>): void {
    const t = this.threadsById.get(threadId);
    if (t) this.setSummary(t, patch);
  }

  async interrupt(threadId: ThreadId): Promise<void> {
    const t = this.writable(threadId);
    if (t.turn) this.finishTurn(t, "interrupted");
    const parent = this.parentOf(t);
    const task = parent && this.items(parent).find((i) => i.id === threadId);
    if (parent && task?.kind === "subtask" && task.state === "running") {
      this.replace(parent, { ...task, state: "cancelled", body: "已中断" });
      this.refreshBadge(parent);
    }
  }

  /** The demo's own device, as the live source names it. */
  deviceLabel(device: string): string | undefined { return device === "this-mac" ? "这台 Mac" : undefined; }

  async approve(threadId: ThreadId, itemId: string, decision: ApprovalDecision, options?: ApprovalOptions): Promise<void> {
    const t = this.writable(threadId);
    const item = this.items(t).find((i) => i.id === itemId);
    const at = clock(Date.now());
    const feedback = options?.feedback;
    const parent = this.parentOf(t);
    if (parent && item?.kind === "approval" && item.state === "pending") {
      return this.approve(parent.summary.id, threadId, decision, options);
    }
    if (item?.kind === "approval" && item.state === "pending") {
      const approved = decision !== "decline" && decision !== "cancel";
      const scope = options?.scope;
      // A remembered approval: the writer made a rule from the bound action and names it in the resolution.
      const remembered = approved && (scope === "session" || scope === "project" || scope === "machine");
      const how: Record<ApprovalDecision, string> = {
        approve_once: remembered ? `由这台 Mac 批准 · ${at}` : `已由这台 Mac 批准一次 · ${at}`,
        // The card's decided line names the scope ("本会话", "此项目"); this line says who and when.
        approve_session: `由这台 Mac 批准 · ${at}`,
        approve_machine: `由这台 Mac 批准 · ${at}`,
        trust_server_readonly: `由这台 Mac 批准 · ${at}`,
        cancel: `已取消 · ${at}`,
        decline: feedback ? `已拒绝并回复 · ${at}` : `已拒绝 · ${at}`,
      };
      this.replace(t, { ...item, state: approved ? "approved" : decision === "cancel" ? "cancelled" : "declined", resolution: how[decision],
        decision: { by: "this-mac", decision, ...(remembered && { remembered: true as const }) }, ...(remembered && { rule: `rule_${itemId}` }),
        ...(feedback ? { feedback } : {}) });
      if (item.subagent) {
        // The subagent goes on or stops by itself; the thread's own turn is not started.
        const card = item.subagent;
        this.refreshBadge(t);
        setTimeout(() => this.finishSubagent(t, card, approved), this.subtaskRunMs);
        return;
      }
      if (feedback) this.pushUser(t, feedback);
      if ((approved || feedback) && !t.turn) this.startTurn(t, feedback ? steerReply(feedback) : APPROVED_REPLY);
      else this.refreshBadge(t);
    } else if (item?.kind === "subtask" && item.state === "waiting_approval") {
      if (decision === "decline" || decision === "cancel") {
        this.replace(t, { ...item, state: "declined", body: `你拒绝了 ${item.command ?? "这条命令"}`, note: `已拒绝 · ${at}` });
        this.refreshBadge(t);
        return;
      }
      this.replace(t, { ...item, state: "running", body: `最近一步：${item.command ?? ""}`, note: `已由这台 Mac 批准 ${at}` });
      this.refreshBadge(t);
      setTimeout(() => this.finishSubtask(t, itemId), this.subtaskRunMs);
    }
  }

  async answerQuestion(threadId: ThreadId, itemId: string, answer: QuestionAnswer | null): Promise<void> {
    const t = this.writable(threadId);
    const item = this.items(t).find((i) => i.id === itemId);
    if (item?.kind !== "question" || item.state !== "waiting") return;
    const at = clock(Date.now());
    if (answer) {
      this.replace(t, { ...item, state: "answered", answer, resolution: `你在这台 Mac 上选的 · ${at}` });
      const first = Object.values(answer)[0];
      const picked = first?.other ?? first?.selected.join("、") ?? "";
      if (t.summary.parentThreadId && picked) {
        void this.replyToSubtask(t.summary.parentThreadId, threadId, picked);
      }
      if (!t.turn) this.startTurn(t, `好的，按「${picked}」继续。`);
    } else {
      const recommended = item.questions[0]?.options.find((o) => o.recommended)?.label;
      this.replace(t, {
        ...item,
        state: "skipped",
        note: recommended ? `你跳过了，${item.runtime} 按推荐项「${recommended}」继续。之后可以在对话里改主意。` : `你跳过了，${item.runtime} 会自己判断。`,
      });
    }
    this.refreshBadge(t);
  }

  async reviewPlan(threadId: ThreadId, itemId: string, decision: { start: true; mode: string } | { start: false; feedback: string }): Promise<void> {
    const t = this.writable(threadId);
    const item = this.items(t).find((i) => i.id === itemId);
    if (item?.kind !== "plan_review" || item.state !== "waiting") return;
    const at = clock(Date.now());
    if (decision.start) {
      // The strictest of the requested mode and the writer machine's cap (hard rule 4); a mode the
      // request did not offer is rejected. Fake threads are not child threads.
      const mode = effectiveMode(decision.mode, item.modes, { writerCap: t.summary.location.mode });
      if (!mode) return;
      this.replace(t, { ...item, state: "approved", resolution: `以「${mode}」模式开始 · ${at}` });
      if (!t.turn) this.startTurn(t, "开始执行计划，第一步：读取原始请求体计算 HMAC。");
    } else {
      this.replace(t, { ...item, state: "declined", feedback: decision.feedback, resolution: `已退回修改 · ${at}` });
      this.pushUser(t, decision.feedback);
      if (!t.turn) this.startTurn(t, steerReply(decision.feedback));
    }
    this.refreshBadge(t);
  }

  async provideSecret(threadId: ThreadId, itemId: string, value: string, delivery: SecretDelivery): Promise<void> {
    const t = this.writable(threadId);
    const item = this.items(t).find((i) => i.id === itemId);
    // The fake never keeps or logs the value; the relay client seals it to the target machine.
    void value;
    if (item?.kind !== "secret" || item.state !== "waiting") return;
    // The writer only takes a delivery the request offers (docs/protocol.md §3.3).
    if (!isOffered(item, delivery)) return;
    const at = clock(Date.now());
    this.replace(t, {
      ...item,
      state: "saved",
      provided: deletable(delivery) ? { delivery, deleteIn: formatSecretLifetime(item) } : { delivery },
      resolution:
        delivery === "runtime_login"
          ? `已交给 ${item.login?.runtime ?? item.runtime} 保存 · 由你的 Mac 签名 · ${at}`
          : `已加密送达 ${item.machine} · 由你的 Mac 签名 · ${at}`,
    });
    if (!t.turn) this.startTurn(t, "收到，继续测试 DSH 路由。");
    this.refreshBadge(t);
  }

  async declineSecret(threadId: ThreadId, itemId: string): Promise<void> {
    const t = this.writable(threadId);
    const item = this.items(t).find((i) => i.id === itemId);
    if (item?.kind !== "secret" || item.state !== "waiting") return;
    this.replace(t, { ...item, state: "declined" });
    this.refreshBadge(t);
  }

  async deleteSecret(threadId: ThreadId, itemId: string): Promise<void> {
    const t = this.writable(threadId);
    const item = this.items(t).find((i) => i.id === itemId);
    // secret_delete removes only what Bosun holds; a runtime login's copy is the runtime's.
    if (item?.kind !== "secret" || item.state !== "saved" || !item.provided || !deletable(item.provided.delivery)) return;
    const what = item.provided.delivery === "file" ? `已删除 ${item.machine} 上的文件` : `已从 ${item.machine} 的 bosund 内存中删除`;
    this.replace(t, { ...item, state: "deleted", provided: { delivery: item.provided.delivery }, resolution: `${what} · ${clock(Date.now())}` });
  }

  async replyToSubtask(threadId: ThreadId, subtaskId: string, text: string, attachments: PendingAttachment[] = [], refs?: ReferenceLink[]): Promise<void> {
    const t = this.writable(threadId);
    const item = this.items(t).find((i) => i.id === subtaskId);
    if (item?.kind !== "subtask") return;
    this.replace(t, {
      ...item,
      state: "running",
      body: this.withContext("最近一步：已收到你的回复，继续执行", this.referenceContext(refs)),
      replies: [...(item.replies ?? []), { ...splitRefs(text), from: "这台 Mac", at: clock(Date.now()), ...(refs?.length ? { links: refs } : {}) }],
      ...(attachments.length ? { replyAttachments: [...(item.replyAttachments ?? []), ...attachments.map((a) => a.id)] } : {}),
      note: `由你的设备签名发出 · ${clock(Date.now())}`,
    });
    this.refreshBadge(t);
    // A finished child picks the reply up and reports back again.
    if (item.state === "done") setTimeout(() => this.finishSubtask(t, subtaskId), this.subtaskRunMs);
  }

  async runScript(threadId: ThreadId, name: string): Promise<void> {
    this.setScript(threadId, name, { since: Date.now() });
  }

  async stopScript(threadId: ThreadId, name: string): Promise<void> {
    this.setScript(threadId, name, undefined);
  }

  private detailsOf(t: ThreadState): ThreadDetails {
    t.details ??= details(t.summary.id);
    return { ...t.details, pullRequests: this.pullRequests(t.details.pullRequests) };
  }

  private setScript(threadId: ThreadId, name: string, running: { since: number } | undefined): void {
    const t = this.writable(threadId);
    const d = this.detailsOf(t);
    t.details = {
      ...d,
      scripts: d.scripts.map((x) => {
        if (x.name !== name) return x;
        const { running: _, ...rest } = x;
        return running ? { ...rest, running } : rest;
      }),
    };
    this.emit({ type: "details", threadId, details: t.details });
  }

  async uploadAttachment(threadId: ThreadId, attachment: PendingAttachment): Promise<void> {
    // Encrypt-and-upload in steps of a fifth, from where it got to (a retry starts over); names
    // with "fail" fail at 60 %, as a flaky network would. One upload per attachment at a time.
    if (this.uploading.has(attachment.id)) return;
    this.uploading.add(attachment.id);
    let progress = attachment.status === "uploading" ? (attachment.progress ?? 0) : 0;
    const tick = () => {
      progress = Math.min(1, progress + 0.2);
      const failed = attachment.name.includes("fail") && progress >= 0.6;
      const done = progress >= 1;
      this.emit({
        type: "upload",
        threadId,
        attachment: { ...attachment, status: failed ? "failed" : done ? "encrypted" : "uploading", progress, error: failed ? "网络中断" : undefined },
      });
      if (!failed && !done) setTimeout(tick, 120);
      else this.uploading.delete(attachment.id);
    };
    this.emit({ type: "upload", threadId, attachment: { ...attachment, status: "uploading", progress } });
    setTimeout(tick, 120);
  }

  async fetchFile(threadId: ThreadId, itemId: string, fileId: string): Promise<void> {
    const t = this.get(threadId);
    const item = this.items(t).find((i) => i.id === itemId);
    if (item?.kind !== "user" && item?.kind !== "assistant") return;
    const image = item.images?.find((i) => i.id === fileId);
    if (image) {
      const machine = machines.find((m) => m.name === image.machine);
      if (machine && !machine.online) return; // loads once the machine is back
      const set = (state: ImageRef["state"]) => {
        const cur = this.items(t).find((i) => i.id === itemId) as typeof item;
        this.replace(t, { ...cur, images: cur.images?.map((i) => (i.id === fileId ? { ...i, state } : i)) });
      };
      set("loading");
      setTimeout(() => set("loaded"), 600);
      return;
    }
    if (!item.files?.some((f) => f.id === fileId)) return;
    // A large file comes over in steps; it is then ready to preview and download.
    let progress = 0;
    const step = () => {
      progress = Math.min(1, progress + 0.25);
      const cur = this.items(t).find((i) => i.id === itemId) as typeof item;
      const state: FileRef["state"] = progress >= 1 ? "ready" : "pulling";
      this.replace(t, { ...cur, files: cur.files?.map((f) => (f.id === fileId ? { ...f, state, progress } : f)) });
      if (progress < 1) setTimeout(step, 200);
    };
    step();
  }

  subscribe(listener: (event: DataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** For tests and demos: drop or restore the fake relay connection. */
  /** Test hook: a record arrives in the thread, or an item is rewritten, as a live source would deliver it. */
  deliver(threadId: ThreadId, item: TimelineItem): void {
    const t = this.get(threadId);
    if (this.items(t).some((entry) => entry.id === item.id)) this.replace(t, item);
    else this.push(t, item);
    this.refreshBadge(t);
  }

  setConnection(state: ConnectionState): void {
    this.state = state;
    this.emit({ type: "connection", state });
  }

  /** What the fake limits write into the timelines (as bosund writes thread records). */
  private limitHooks() {
    return {
      summaries: () => [...this.threadsById.values()].map((t) => t.summary),
      machines: () => machines,
      push: (thread: ThreadId, item: TimelineItem) => this.push(this.get(thread), item),
      subtask: (thread: ThreadId, id: string) => this.items(this.get(thread)).find((i): i is SubtaskItem => i.kind === "subtask" && i.id === id) ?? null,
      patchSubtask: (thread: ThreadId, id: string, patch: Partial<SubtaskItem>) => {
        const t = this.get(thread);
        const item = this.items(t).find((i): i is SubtaskItem => i.kind === "subtask" && i.id === id);
        if (!item) return;
        this.replace(t, { ...item, ...patch });
        this.refreshBadge(t);
      },
      continueRun: (thread: ThreadId, reply: string) => {
        const t = this.get(thread);
        if (!t.turn) this.startTurn(t, reply);
      },
      release: (thread: ThreadId) => this.drainQueue(this.get(thread)),
      relocate: (thread: ThreadId, machineId: string, runtime: ThreadSummary["location"]["runtime"]) => {
        const t = this.get(thread);
        const model = runtime === "Codex" ? "GPT-5" : runtime === "DSH" ? "DeepSeek" : "Opus";
        this.setSummary(t, { location: { ...t.summary.location, machineId, runtime, model }, runLabels: this.labelsAfterSwitch(t, runtime, { model }) });
      },
    };
  }

  async mergePullRequest(
    threadId: ThreadId, target: PullRequestRef & { expectedHeadSha: string; method: "squash" },
  ): Promise<boolean> {
    const pr = this.pullRequests(details(threadId).pullRequests).find((entry) => samePullRequest(entry, target));
    if (isImported(this.get(threadId).summary) || this.state !== "connected" || target.method !== "squash" ||
        !pr || !canMergePullRequest(pr, target.expectedHeadSha)) return false;

    this.mergedPrs.push({ repo: pr.repo, number: pr.number });
    for (const id of this.threadsById.keys()) {
      const pullRequests = this.pullRequests(details(id).pullRequests);
      if (pullRequests.some((entry) => samePullRequest(entry, target))) {
        this.emit({ type: "pull-requests", threadId: id, pullRequests });
      }
    }
    return true;
  }


  // Internals

  private referenceContent(ref: string): ReferenceContent {
    const content = this.refs.get(ref);
    if (!content) throw new Error("Unknown reference");
    return content;
  }

  private referenceContext(refs: ReferenceLink[] = []): ReferenceContent[] {
    return refs.map(({ ref }) => this.referenceContent(ref));
  }

  private withContext(reply: string, snapshots: ReferenceContent[]): string {
    return snapshots.length ? `已收到 ${snapshots.length} 条引用快照。\n\n${reply}` : reply;
  }

  private pullRequests(pullRequests: PullRequest[]): PullRequest[] {
    return pullRequests.map((pr) =>
      this.mergedPrs.some((merged) => samePullRequest(pr, merged))
        ? { ...pr, state: "merged" }
        : pr,
    );
  }

  private parentOf(t: ThreadState): ThreadState | undefined {
    const id = t.summary.parentThreadId;
    return id ? this.threadsById.get(id) : undefined;
  }

  private seedChild(parent: ThreadState, task: SubtaskItem): void {
    const [machine, runtime, targetPath] = task.target.split(" · ");
    const parentLocation = parent.summary.location;
    const path = task.projectPath ?? targetPath ?? parentLocation.path;
    const childRuntime = runtime === "Codex" || runtime === "DSH" || runtime === "Claude Code" ? runtime : parentLocation.runtime;
    const fixtureModels: Partial<Record<typeof childRuntime, string>> = { "Claude Code": "Opus", Codex: "GPT-5", DSH: "DeepSeek", Antigravity: "Synthetic" };
    const summary: ThreadSummary = {
      id: task.id,
      parentThreadId: parent.summary.id,
      title: task.title,
      location: {
        machineId: task.machineId,
        runtime: childRuntime,
        model: fixtureModels[childRuntime] ?? parentLocation.model,
        project: path.split("/").at(-1) ?? parentLocation.project,
        path,
        branch: parentLocation.branch,
        mode: "需审批",
      },
      updatedAt: parent.summary.updatedAt,
      badge: null,
      messageCount: 0,
      waiting: [],
      subtasks: [],
    };
    summary.runLabels = genesisLabels(summary.location);
    const items: TimelineItem[] = [
      { kind: "brief", id: `${task.id}-brief`, md: task.brief ?? task.title, source: parent.summary.id, at: clock(summary.updatedAt) },
    ];
    if (task.state === "waiting_approval") {
      items.push({ kind: "approval", id: `${task.id}-approval`, who: `${childRuntime} · ${machine}`, cwd: path,
        command: task.command ?? "", reason: task.reason ?? "", state: "pending" });
    } else if (task.state === "waiting_input") {
      items.push({ kind: "question", id: `${task.id}-question`, machine: machine ?? task.machineId, runtime: childRuntime,
        state: "waiting", questions: [{ id: "reply", header: "等你回复", prompt: task.question ?? task.body,
          multiSelect: false, allowOther: true, options: [] }] });
    } else {
      items.push({ kind: "assistant", id: `${task.id}-result`, md: task.body, streaming: task.state === "running" });
    }
    const result = items.at(-1);
    const turn = result?.kind === "assistant" && result.streaming
      ? { itemId: result.id, tokens: [result.md], next: 1, timer: undefined, mirrored: true }
      : null;
    const child = { summary: { ...summary, ...this.derived(items, summary.location, summary.runLabels), messageCount: items.length }, items, queued: [], turn, seq: 0, activity: new Map<string, number>() };
    this.threadsById.set(task.id, child);
    this.updateActivity(child, summary.updatedAt);
  }

  private syncChild(task: SubtaskItem): void {
    const child = this.threadsById.get(task.id);
    if (!child) return;
    const approval = this.items(child).find((i) => i.kind === "approval" && i.state === "pending");
    if (approval?.kind === "approval" && task.state !== "waiting_approval") {
      this.replace(child, { ...approval, state: task.state === "declined" ? "declined" : "approved", resolution: task.note });
    }
    const question = this.items(child).find((i) => i.kind === "question" && i.state === "waiting");
    const reply = task.replies?.at(-1);
    if (question?.kind === "question" && task.state !== "waiting_input") {
      this.replace(child, { ...question, state: reply ? "answered" : "skipped",
        answer: reply ? { reply: { selected: [], other: reply.text } } : undefined, resolution: task.note });
    }
    if (task.state === "running" && !child.turn) {
      const id = this.nextId("a");
      child.turn = { itemId: id, tokens: [task.body], next: 1, timer: undefined, mirrored: true };
      this.push(child, { kind: "assistant", id, md: task.body, streaming: true });
      this.emit({ type: "turn", threadId: child.summary.id, run: id, seq: ++child.seq });
    }
    if (task.state === "done") {
      this.push(child, { kind: "assistant", id: this.nextId("a"), md: task.body, streaming: false, meta: task.tests });
    }
    if (task.state !== "running" && child.turn?.mirrored) {
      // Mirrored turns follow the parent card. User-started turns keep their own lifecycle.
      this.finishTurn(child, task.state === "done" ? "done" : "interrupted");
    } else {
      this.refreshBadge(child);
    }
  }

  private collectActivity(t: ThreadState, add: (task: Activity) => void): void {
    const { id, title, location, parentThreadId } = t.summary;
    if (t.turn) add({ threadId: id, title, runtime: location.runtime, machineId: location.machineId });
    if (parentThreadId || !t.items || (!t.summary.waiting.length && !t.summary.subtasks.length)) return;
    for (const item of t.items) {
      if (item.kind === "subtask") {
        const child = this.threadsById.get(item.id);
        if (!child) continue;
        const waitingFor = item.state === "waiting_approval" ? "approval" : item.state === "waiting_input" ? "reply" :
          item.state === "waiting_permission" ? "permission" : undefined;
        if (waitingFor || (item.state === "running" && !child.turn)) {
          const itemId = waitingFor === "approval" ? `${item.id}-approval` : waitingFor === "reply" ? `${item.id}-question` : undefined;
          const { runtime, machineId } = child.summary.location;
          add({ threadId: item.id, itemId, title: item.title, runtime, machineId, waitingFor });
        }
        continue;
      }
      const waitingFor = waitingKind(item);
      // A subagent's approval waits on its card in this thread.
      if (waitingFor) add({ threadId: id, itemId: item.subagent ?? item.id, title, runtime: location.runtime, machineId: location.machineId, waitingFor });
    }
  }

  private updateActivity(t: ThreadState, at: number): void {
    const next = new Map<string, number>();
    this.collectActivity(t, (task) => {
      const key = activityKey(task);
      next.set(key, t.activity.get(key) ?? at);
    });
    t.activity = next;
  }

  private get(id: ThreadId): ThreadState {
    const t = this.threadsById.get(id);
    if (!t) throw new Error(`unknown thread ${id}`);
    return t;
  }

  private writable(id: ThreadId): ThreadState {
    const t = this.get(id);
    if (isImported(t.summary)) throw new Error("Imported history is read only");
    return t;
  }

  private items(t: ThreadState): TimelineItem[] {
    if (!t.items) {
      const id = t.summary.id;
      const items = id === LONG_THREAD_ID ? longHistory(this.longThreadSize)
        : id === MEDIA_THREAD_ID ? mediaTimeline()
        : id === CHARTS_THREAD_ID ? chartsTimeline()
        : id === SUBAGENT_THREAD_ID ? subagentTimeline()
        : (limitTimeline(id, this.limitStart) ?? timeline(id));
      t.items = this.timelineFixture?.(id, items) ?? items;
    }
    return t.items;
  }

  private nextId(prefix: string): string {
    return `${prefix}${++this.ids}`;
  }

  private emit(event: DataEvent): void {
    for (const l of this.listeners) l(event);
  }

  private push(t: ThreadState, item: TimelineItem): void {
    t.items = [...this.items(t), item];
    ++t.seq;
    this.emit({ type: "item", ...this.record(t, t.items.length - 1), item });
    this.setSummary(t, { updatedAt: Date.now(), messageCount: t.items.filter((entry) => !entry.subagent).length });
  }

  private replace(t: ThreadState, item: TimelineItem, replyCompleted = false): void {
    const position = this.items(t).findIndex((entry) => entry.id === item.id);
    t.items = this.items(t).map((i) => (i.id === item.id ? item : i));
    if (item.kind === "subtask") this.syncChild(item);
    ++t.seq;
    this.emit({ type: "item", ...this.record(t, position), item, ...(replyCompleted && { replyCompleted: true }) });
  }

  private setSummary(t: ThreadState, patch: Partial<ThreadSummary>): void {
    t.summary = { ...t.summary, ...patch };
    this.updateActivity(t, Date.now());
    this.emit({ type: "thread", summary: t.summary, seq: ++t.seq });
  }

  private pushUser(t: ThreadState, text: string): void {
    const at = clock(Date.now());
    this.push(t, { kind: "user", id: this.nextId("u"), md: text, meta: `来自这台 Mac · ${at}`, from: "这台 Mac", at });
  }

  /** What the sidebar shows of a thread's timeline: its own waiting items and its subtasks. */
  private derived(items: TimelineItem[], location: ThreadSummary["location"], labels?: RunLabels): Pick<ThreadSummary, "waiting" | "subtasks" | "childRelationships"> {
    const agents = items.filter((i) => i.kind === "subagent" && !i.subagent);
    return {
      // Native subagents are 会话关系 rows of their own, each opening its card's transcript.
      ...(agents.length > 0 && { childRelationships: agents.flatMap((i) => i.kind === "subagent" ? [{
        kind: "native" as const, id: i.id, title: i.title, state: i.state, machine: location.machineId,
        runtime: i.runtime ?? location.runtime, childThread: undefined, item: i.id,
      }] : []) }),
      waiting: items.flatMap((i) => {
        const kind = waitingKind(i);
        return kind ? [kind] : [];
      }),
      subtasks: items.flatMap((i, index) => {
        if (i.kind !== "subtask") return [];
        const [machine = "", runtime = ""] = i.target.split(" · ");
        const dispatchedBy = labelAt(labels, { epoch: 0, seq: index }).runtime;
        return [{ id: i.id, childThreadId: i.childThreadId ?? i.id, title: i.title, machine, runtime, state: i.state,
          ...(i.task && { task: i.task }), ...(i.attempt && { attempt: i.attempt }), ...(i.breaker && { breaker: i.breaker }),
          ...(dispatchedBy && { dispatchedBy }) }];
      }),
    };
  }

  private refreshBadge(t: ThreadState): void {
    const items = this.items(t);
    this.setSummary(t, this.derived(items, t.summary.location, t.summary.runLabels));
    const waiting =
      t.summary.waiting.length > 0 || items.some((i) => i.kind === "subtask" && (i.state === "waiting_approval" || i.state === "waiting_input"));
    const running = t.turn !== null || items.some((i) => i.kind === "subtask" && i.state === "running");
    const badge: ThreadBadge = waiting ? "waiting_approval" : running ? "running" : null;
    if (badge !== t.summary.badge) this.setSummary(t, { badge, badgeText: undefined });
  }

  private startTurn(t: ThreadState, reply: string): void {
    if (t.turn?.mirrored) this.finishTurn(t, "steered");
    const item: AssistantItem = { kind: "assistant", id: this.nextId("a"), md: "", streaming: true };
    const thought = this.options.reasoning ? { id: this.nextId("r"), tokens: tokenize(this.options.reasoning), next: 0 } : undefined;
    // With scripted reasoning the reply's item appears when the reasoning ends, as in a live source.
    if (!thought) this.push(t, item);
    const turn: Turn = { itemId: item.id, tokens: tokenize(reply), next: 0, timer: undefined, startedAt: Date.now(), ...(thought && { thought }) };
    t.turn = turn;
    this.emit({ type: "turn", threadId: t.summary.id, run: turn.itemId, seq: ++t.seq });
    this.emit({ type: "progress", threadId: t.summary.id, progress: { startedAt: turn.startedAt! }, seq: t.seq });
    this.refreshBadge(t);
    turn.timer = setInterval(() => {
      if (turn.thought) {
        const { id, tokens } = turn.thought;
        const text = tokens.slice(0, ++turn.thought.next).join("");
        const done = turn.thought.next >= tokens.length;
        this.emit({ type: "reasoning", threadId: t.summary.id, itemId: id, text, summary: [], streaming: !done });
        if (done) {
          delete turn.thought;
          this.push(t, item);
        }
        return;
      }
      if (turn.next >= turn.tokens.length) {
        this.finishTurn(t, "done");
        return;
      }
      const text = turn.tokens[turn.next++]!;
      this.emit({ type: "delta", threadId: t.summary.id, itemId: turn.itemId, text });
    }, 1000 / this.tokensPerSecond);
  }

  private finishTurn(t: ThreadState, how: "done" | "interrupted" | "steered"): void {
    const interrupted = how === "interrupted";
    const turn = t.turn;
    if (!turn) return;
    clearInterval(turn.timer);
    t.turn = null;
    const md = turn.tokens.slice(0, turn.next).join("");
    const item = this.items(t).find((i) => i.id === turn.itemId);
    if (item?.kind === "assistant") {
      this.replace(t, { ...item, md, streaming: false, interrupted, meta: interrupted ? "已中断" : undefined }, how === "done");
    }
    if (how === "steered") return; // the steer's reply continues the turn
    this.emit({ type: "turn", threadId: t.summary.id, run: null, seq: ++t.seq });
    this.emit({ type: "progress", threadId: t.summary.id, progress: null, seq: t.seq });
    this.refreshBadge(t);
    // An interrupt keeps the queue for a later turn.
    if (how === "done") this.drainQueue(t);
  }

  private deliverMessage(t: ThreadState, text: string, attachments: PendingAttachment[] = [], refs?: ReferenceLink[]): void {
    const at = clock(Date.now());
    this.push(t, { kind: "user", id: this.nextId("u"), md: text, ...(refs?.length ? { refs } : {}),
      meta: `来自这台 Mac · ${at}`, from: "这台 Mac", at, ...media(attachments) });
    const id = t.summary.id;
    const parent = this.parentOf(t);
    if (parent && this.items(parent).some(item => item.id === id && item.kind === "subtask" && item.state === "waiting_input")) {
      void this.replyToSubtask(parent.summary.id, id, text, attachments, refs);
    }
    const reply = id === LONG_THREAD_ID || t.summary.continuedFrom?.threadId === LONG_THREAD_ID ? longReply()
      : t.rememberedReply && /上次|之前|原来/.test(text) ? `上次我们讨论过：${t.rememberedReply}`
      : id === CHARTS_THREAD_ID ? chartReply(text) : replyTo(text, t.summary.location.project);
    this.startTurn(t, this.withContext(reply, this.referenceContext(refs)));
  }

  private drainQueue(t: ThreadState): void {
    const id = t.summary.id;
    // Check the gate before removing anything. Dispatch never re-enqueues the same entry.
    while (!t.turn && t.queued.length && this.limits.canDispatch(id)) {
      const [first, ...rest] = t.queued;
      t.queued = rest;
      this.emit({ type: "queue", threadId: id, queued: rest, seq: ++t.seq });
      if (first!.replyTo) void this.replyToSubtask(id, first!.replyTo.subtaskId, first!.text, first!.attachments, first!.refs);
      else this.deliverMessage(t, first!.text, first!.attachments, first!.refs);
    }
  }

  /** A subagent whose approval was answered finishes: its last words, then its card. */
  private finishSubagent(t: ThreadState, id: string, approved: boolean): void {
    const card = this.items(t).find((i) => i.id === id);
    if (card?.kind !== "subagent" || card.state !== "running") return;
    const result = approved ? "签名测试 12 项全部通过。`verify_signature()` 对原始字节算 HMAC，中文被转义后才不一致。" : "你拒绝了这条命令，已停止。";
    this.push(t, { kind: "assistant", id: this.nextId("sa"), md: result, streaming: false, subagent: id });
    this.replace(t, { ...card, state: approved ? "done" : "cancelled", body: result, endedAt: Date.now() });
    this.refreshBadge(t);
  }

  private finishSubtask(t: ThreadState, id: string): void {
    const item = this.items(t).find((i): i is SubtaskItem => i.id === id && i.kind === "subtask");
    if (!item || item.state !== "running") return;
    this.replace(t, {
      ...item,
      state: "done",
      body: "根因：`verify_signature()` 用 `json.dumps(body)` 重新序列化后计算 HMAC，中文被转义，和对方签名时的原始字节不一致。",
      tests: "测试 12 passed",
      elapsed: "6:41",
      note: "dev-vm @ 3f9a2c1 · 未提交",
      diff: SIGN_DIFF,
    });
    this.refreshBadge(t);
  }
}
