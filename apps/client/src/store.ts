import { insertThreadEvents } from "./data/thread-events";
import { ProtocolError, runtimeProfile, type MetaDraft, type ProfileId, type TimelineSource, type WorkStatus } from "@bosun/protocol";
import { adoptionConfirmation, adoptionOutcomeText, approvalForTask, machineRelaysQuestions, profileOffer, threadProfileChip, threadProfileExplainer } from "./data/native-profiles";
import { runtimeLabel } from "./data/runtime-identity";
import { LOGIN_PROBE_RUNTIME, runtimeByLabel, type RuntimeId } from "./data/runtime-registry";
import {
  consentAgentsForMachines,
  effectiveMachineConsent,
  filterMachineForUsage,
  isRuntimeUsageAllowedOnMachine,
  normalizeAllowedRuntimes,
  readUsageConsent,
  resolveUsageConsent,
  serializeUsageConsent,
  USAGE_CONSENT_COPY,
  USAGE_CONSENT_STORAGE_KEY,
  type PendingMachineConsent,
  type UsageConsentPreference,
} from "./data/usage-consent";
import { comparePosition } from "./data/types";
import { durableDecision, onceOnly } from "./data/approval-confirm";
import { approvalReadOnlyOf, readOnlyChildOf, threadReadOnly } from "./data/child-approvals";
import { machineName, unnamedLabel } from "./data/machine-name";
import { partitionMachines, type InactiveMachine } from "./data/machine-roster";
import {
  IDLE_QUOTA_REFRESH,
  LOADING_DELAY_MS,
  QUOTA_REFRESH_COOLDOWN_MS,
  SLOW_WAIT_MS,
  quotaClientBackoffMs,
  quotaErrorText,
  type QuotaRefreshState,
} from "./data/loading-copy";
import { messageQuoteLabel } from "./data/messageText";
import { isOpaqueId } from "./data/threadTitle";
import { LIVE_SUBTASK, topLevelThreads } from "./data/thread-tree";
import { attention, pendingApprovalsInTree, waitingLabel, waitingThreadIds, type Attention } from "./data/pending-approvals";
export { attention, waitingLabel, type Attention };
import { ARCHIVE_ECHO_TIMEOUT_MS, ARCHIVE_SLOW, ARCHIVE_UNCERTAIN, archiveWaiting, shouldSendArchive, shouldSendPin, threadActionFailure, threadDeleteMessages, TITLE_TOO_LONG, titleEdit, type ThreadDeleteOutcome } from "./data/thread-actions";
import { hasNewResult, markerPosition, readEdit, seesLatest, type ReadPosition } from "./data/read-position";
import { newerSubtaskAttempt, settleTaskItem, terminalTaskUpdates } from "./data/task-board";
import { canRetryAgain, retryConfirmation, retryPressKey, subtaskRetryControl, taskRetryMessage, type RetryConfirmation, type RetryControl, type RetryPress, type SubtaskCardRef, type SubtaskRetryView, type TaskRetryOutcome } from "./data/subtask-retry";
import { canRetryTaskCommand, livePress, pressKey, subtaskControls, TASK_PRESS_SETTLE_MS, taskActionLabels, taskCommandMessage, taskCommandUnconfirmed, type PressEntry, type SubtaskControl, type TaskAction, type TaskCommandOutcome } from "./data/subtask-actions";
import { codexProbeFailed, updateVerifiedLogins, type ModelChoice } from "./models";
// UI state over a DataSource: the snapshot of the open thread, kept current by the source's
// events. Streaming deltas are merged once per frame (QuickJS has no JIT).
import { batch, Clipboard, computed, effect, Image, lifecycle, platform, type Signal, signal, Storage, untracked } from "nsh";
import type { ApprovalOptions, NewThread, PlanApprovalMode, ProjectThreadResult, QuestionAnswer as SignedQuestionAnswer } from "./commands/types";
import { CommandNotSubmittedError, CommandOutcomeError } from "./commands/client";
import { composerSendNotice } from "./commands/send-errors";
import type { ApprovalScope } from "./data/permissions";
import { initialChatSettings, manageChatSettings, type ChatSettingsRepository, type SavedModelChoices, type UnavailableContinuations } from "./data/chatSettings";
import { rememberBase, type RememberedBases } from "./data/attach-workspace";
import { createProjectListings, type ProjectListings } from "./ui/projectListings";
import { createComposerDrafts } from "./data/composer-drafts";
import type { AnswerPrepared, MessagePrepared } from "./data/composer-draft-journal";
import { createSplit } from "./data/split";
import {
  reconcileTerminalDock, setTerminalDock, terminalDockClosed, terminalDockOpen, type TerminalDockContext, type TerminalDockState,
} from "./data/terminalDock";
import { detailsAskedKey, detailsMode, detailsShow, detailsToggle } from "./data/detailsLayout";
import { codexChildThread } from "./data/threadRelationships";
import { hasOwnTitle, namedByPrompt, promptTitle, threadDisplayTitle } from "./data/threadTitle";
import {
  DEFAULT_SIDEBAR_FILTER, shouldSendWorkStatus, threadTaskStatus, threadTicket, ticketEdit,
  type SidebarFilter, type SidebarGroupMode, type SidebarStatusFilter, type TaskStatus,
} from "./data/sidebar-tasks";
import { matchesTimelineItem, windowLabel } from "./data/limits";
import { isWaitingDecision, latchSubagents, parentTimelineItems } from "./data/subagent";
import { subagentGrouper } from "./data/subagentGroup";
import { warningGrouper } from "./data/warning-group";
import { consentSheet } from "./data/native-profiles";
import { defaultWorkspaceChoice, workspaceField, workspaceOptions } from "./data/new-thread-workspace";
import { FORK_COPY, forkableMessages, forkedFromTitle, forkModes, forkRefusal, forkSettleRefusal, type ForkKind, type ForkPreview } from "./data/thread-fork";
import { executionReceipts, dedupeApprovals, workGrouper } from "./data/work-groups";
import { turnFooters } from "./data/turn-footer";
import { liveRuns as liveRunsOf, type LiveRuns, NO_LIVE_RUNS, sameLiveRuns } from "./data/tool-run";
import { lastThoughtId, thoughtPartsRow } from "./data/thought-row";
import { canSkipQuestion } from "./data/question-skip";
import { clockText, EMPTY_STATUS, projectQuotaStatus } from "./data/status";
import { childrenOf } from "./data/children";
import { matchesIncomingTaskScope, type IncomingTaskFocus } from "./data/incoming-tasks";
import type { SubtaskApproval, SubtaskApprovalOptions, SubtaskQuestion } from "./data/subtask-records";
import { localFile, localUrl } from "./data/attachments";
import { MAX_ATTACHMENTS, type AttachmentStorageAvailability } from "./data/attachment-storage";
import { exportVerifiedAttachment, sanitizeExportFilename, type AttachmentExporter, type AttachmentExportOutcome } from "./data/export-attachment";
import { detectMagicFile, validateRasterBytes } from "./data/media-safety";
import { ResourcePreviewManager } from "./data/resource-preview";
import { Ledger } from "./data/ledger";
import type { LiveDiffSource } from "./data/live-diff-notes";
import type { Mode } from "./data/modes";
import { modeView, parseMode, shownModeLabel } from "./data/modePicker";
import { MODE_LABEL, offers, type PermissionCaps, type PermissionMode } from "./data/permissions";
import { hasFresherQuota, quotaObservationDigest, usageQuota } from "./data/usage-quota";
import { LOW_REMAINING } from "./data/usage-quota-groups";
import { runtimeNames } from "./data/runtime-labels";
import { firstPoint, labelAt, type RunLabel } from "./data/run-labels";
import { deletable, isOffered, sameSecretBinding } from "./data/secrets";
import { serverDiscovery as classifyServers, type DevelopmentPortTarget, type VerifiedServerSnapshot } from "./data/server-discovery";
import type { Editors } from "./editors";
import { type DataSource, StaleRunError } from "./data/source";
import { createLimitStore } from "./limitStore";
import { createPausedStore } from "./store-paused";
import { createIncomingTaskStore } from "./incomingTaskStore";
import { canMergePullRequest, samePullRequest } from "./data/types";
import type { Project } from "./data/projects";
import { filterToolRows } from "./data/toolDisplay";
import { disambiguatedName, projectLabel } from "./projects/label";
import { advertisesScratch, scratchGroupKey, scratchRefusal } from "./projects/scratch";
import { progressView, subtaskItem, type RunProgress } from "./data/progress";
import { lastProgressAt } from "./data/quiet-run";
import { withPullRequests } from "./data/pull-requests";
import { createTerminalRateLimiter, createTerminalTabs, machineSupportsTerminal, openNewTerminalTab, type TerminalRateLimiter, type TerminalTabs } from "./data/terminal";
import { rememberWorkspace, workspaceMemoryKey, type NewThreadWorkspaceChoice, type RememberedWorkspaces } from "./data/new-thread-workspace";
import { sharingIndex, type SharingIndex } from "./data/workspace-sharing";
import { importedAt, isImported, resolveImportedResume, type ContinueMethod, type ContinueResult } from "./data/t3";
import type {
  ApprovalDecision,
  ApprovalItem,
  ArtifactItem,
  AssistantItem,
  Attachment,
  ConnectionState,
  FileRef,
  ImageRef,
  PendingAttachment,
  Machine,
  LineRange,
  Location,
  SubtaskState,
  SubtaskItem,
  SubtaskSummary,
  MachineId,
  QueuedMessage,
  QuestionAnswer,
  SubagentItem,
  SecretDecision,
  SecretDelivery,
  SecretItem,
  PullRequest,
  PullRequestRef,
  ReplyTarget,
  PreviewSource,
  ReferenceContent,
  ReferenceInput,
  ReferenceLink,
  ThreadDetails,
  ThreadId,
  ThreadMetadata,
  ThreadSummary,
  ThreadSnapshot,
  TokenizedDiff,
  TimelineItem,
  WaitingKind,
  TimelineRecord,
  SearchHit,
  WorkLogItem,
} from "./data/types";

export type Quote = { id: string; label: string; snapshot?: string; ref?: string; thread?: ThreadId };
type MessageSelection = { itemId: string; text: string; source?: TimelineSource; selection?: LineRange };
type ReferencePreview = { label: string; source?: PreviewSource; content?: ReferenceContent; error?: boolean };
export type DiffReviewSource = { id: string; diff: TokenizedDiff } & (
  | { target: ReplyTarget | null; live?: never }
  | { target: ReplyTarget | null; live: LiveDiffSource }
);
export type Draft = { text: string; replyTarget: ReplyTarget | null; quotes: Quote[]; attachments?: PendingAttachment[] };

export class UnconfirmedComposerSend extends ProtocolError {
  constructor(error: unknown) {
    super(error instanceof ProtocolError ? error.code : "delivery_unknown", "Composer send outcome unknown");
    this.cause = error;
  }
}

/** The full-screen image viewer: the images of one message, the one shown and its zoom (1 fits
 * the window). */
export type Lightbox = { itemId: string; images: ImageRef[]; index: number; zoom: number };
/** A text file open in the preview, with the lines selected for quoting. */
export type Preview = { itemId: string; file: FileRef; selection: LineSelection | null };
export type LineSelection = { anchor: number; from: number; to: number };
/** UI state of a chart, table or stats block in a reply, by block key (rows are recycled). */
export type BlockState = { table?: boolean; raw?: boolean; all?: boolean; sort?: { col: number; dir: "desc" | "asc" }; flash?: string };
/** How a message goes, decided when Send is pressed: a new turn, into the running turn, after it,
 * or to a subtask. */
export type DeliveryMode = "send" | "steer" | "queue" | "reply";
/** A message as Send captured it: its text and quotes, where it goes and how, the run a steer or a
 * queued message belongs to, and the attachments it carries. A message waiting for its uploads goes
 * exactly there, or not at all. */
export type SendPlan = {
  threadId: ThreadId;
  text: string;
  rawDraft: string;
  body: string;
  quotes: Quote[];
  replyTo: ReplyTarget | null;
  mode: DeliveryMode;
  duringRun: "steer" | "queue";
  /** The assistant item streaming when Send was pressed (a steer goes into that run only). */
  expectedRun: string | null;
  attachmentIds: string[];
};

/** Which way up and down are colored (a setting): red up / green down by default. */
export type UpDown = "red-up" | "green-up";

/** `tasks` is the 任务 view (ui/TaskBoard): every verified task across threads, by state. */
export type View = "thread" | "import" | "usage" | "machines" | "tasks" | "new";

/** Local presentation only. Never written to the verified ledger or plaintext storage. */
export type FirstMessage = {
  localId: string;
  threadId?: string;
  itemId?: string;
  status: "creating" | "accepted" | "unconfirmed" | "failed";
  text: string;
  attachments?: Attachment[];
  pendingAttachments?: PendingAttachment[];
  summary: ThreadSummary;
  /** What a retry from the failed thread page starts again. */
  input: NewThread;
  /** Why a refused creation cannot work as it is (a writer without scratch threads, §5.2.1); absent for other failures. */
  failure?: string;
};

/** A sent message its signed record has not replaced yet. Local presentation only. */
type Echo = {
  id: string;
  thread: ThreadId;
  /** The id of the record that replaces it, once known (the command's derived item id, or the first
   * record that arrives with the same text). */
  item?: string;
  md: string;
  /** `queue` echoes show in the queued list, not in the timeline. */
  mode: "send" | "steer" | "queue";
  status: "sending" | "accepted" | "failed";
  refs?: ReferenceLink[];
  attachments?: Attachment[];
  /** Captured send input so a failed message can be retried idempotently from its row. */
  retry?: { plan: SendPlan; attachments: PendingAttachment[] };
};

/** A run is expected for the thread, not yet reported: `started` once its run id is known. */
type Awaiting = { started: boolean; stop: boolean };

const echoLabel: Record<Echo["status"], string> = {
  sending: "",
  accepted: "",
  failed: "未能发送 · 文字已放回输入框",
};

const sizeLabel = (bytes: number) => bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1_000))} KB`;

/** Reasoning shown in the timeline: the latest text of a runtime's reasoning item. */
export type Reasoning = {
  text: string;
  streaming: boolean;
  /** How long it streamed, in ms, once it finished (measured here from its first frame). */
  ms?: number;
  /** Client-observed start time (ms) when the reasoning stream began, preserved across list recycles. */
  startedAt?: number;
  /** The timeline item the unrecorded row follows (null: the start), fixed when it first appears. */
  after?: string | null;
};

const firstMessageLabel: Record<FirstMessage["status"], string> = {
  creating: "",
  accepted: "",
  unconfirmed: "连接中断，尚未确认送达",
  failed: "未能发送 · 文字已放回输入框",
};

/** A project group of the tree: one project on one machine, with its imported history. */
export type ProjectGroup = {
  key: string;
  name: string;
  machineId: MachineId;
  threads: ThreadSummary[];
};

// Subtasks the tree nests under their thread: the ones still in flight (data/thread-tree).
export { LIVE_SUBTASK };

/** The time a row sorts by: an import keeps its original time, anything else its last activity. */
const sortTime = (t: ThreadSummary) => importedAt(t) ?? t.updatedAt;

/** Groups threads by project and machine, most recently active first, with pins atop each group.
 * Imported history (T3, Claude Code, Codex) joins the group of its project on its machine, ordered
 * by its original time; a thread without a project falls under that machine's 无项目. */
export function projectGroups(threads: ThreadSummary[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const t of [...threads].sort((a, b) => sortTime(b) - sortTime(a))) {
    const machineId = t.location.machineId;
    const imported = t.imported?.data;
    const group = imported && "group" in imported ? imported.group : undefined;
    const candidate = group?.kind === "candidate" ? group.candidate : undefined;
    // Scratch threads (§5.2.1) group per machine under a key no project or imported no-project group can share.
    const key = t.location.scratch ? scratchGroupKey(machineId) : `${t.location.projectId ?? candidate ?? t.location.project}@${machineId}`;
    const g = groups.get(key) ?? { key, name: t.location.project || "无项目", machineId, threads: [] };
    g.threads.push(t);
    groups.set(key, g);
  }
  for (const group of groups.values()) {
    group.threads.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  }
  return [...groups.values()];
}

/** Registered projects the threads do not mention yet (no thread so far) join the tree as empty
 * groups, after the active ones, newest use first. A project a thread already names (by display name
 * or by registry id) is not repeated. */
export function withRegisteredProjects(groups: ProjectGroup[], registered: Project[]): ProjectGroup[] {
  const keys = new Set(groups.map((g) => g.key));
  const empty: ProjectGroup[] = [];
  for (const p of [...registered].sort((a, b) => (b.lastUsedAt ?? -1) - (a.lastUsedAt ?? -1) || a.name.localeCompare(b.name))) {
    if (keys.has(`${p.name}@${p.machineId}`) || keys.has(`${p.id}@${p.machineId}`)) continue;
    const key = empty.some((g) => g.key === `${p.name}@${p.machineId}`) ? `${p.id}@${p.machineId}` : `${p.name}@${p.machineId}`;
    empty.push({ key, name: key.startsWith(p.id) ? disambiguatedName(p) : p.name, machineId: p.machineId, threads: [] });
  }
  return [...groups, ...empty];
}

export { regresses } from "./data/ledger";
const PAGE_SIZE = 80;
const LOADING_NOTICE = "正在加载这个线程，消息没有发送，加载完成后再发送";
export const TIMELINE_CAP = PAGE_SIZE * 4;
const STREAM_FLUSH_MS = 50;
const MAX_RECENT_THREAD_STATES = 20;
const MAX_CARD_ENTRIES = 200;
const MAX_TERMINAL_THREADS = 10;
const MAX_DOWNLOAD_HISTORY = 100;
const MAX_FIRST_MESSAGE_ALIASES = 64;
const MAX_SEEDED_ATTACHMENTS = 100;
const MAX_HISTORY_ENTRIES = 100;
const MAX_HOT_PREVIEW_THREADS = 5;
const INACTIVE_PREVIEW_PRESSURE_BYTES = 16 * 1024 * 1024;

type TimelineWindow = { records: TimelineRecord[]; older: boolean; newer: boolean };
const emptyWindow: TimelineWindow = { records: [], older: false, newer: false };

function mergeRecord(records: TimelineRecord[], entry: TimelineRecord) {
  const index = records.findIndex((record) => record.item.id === entry.item.id);
  const next = records.slice();
  if (index !== -1) next.splice(index, 1);
  const after = next.findIndex(({ position }) => comparePosition(position, entry.position) > 0);
  next.splice(after === -1 ? next.length : after, 0, entry);
  return next;
}

/** Where this device keeps the time it began tracking unread results (data/read-position.ts). */
const UNREAD_SINCE_KEY = "bosun.unread.since";
const SIDEBAR_GROUP_BY_KEY = "bosun.sidebar.groupBy";
type PendingMetaEdit = { pinned?: boolean; title?: string; ticket?: string | null; workStatus?: WorkStatus | null };

export function createStore(source: DataSource, editors?: Editors, directory?: StoreDirectory,
  repository = source.chatSettings, attachmentExporter = directory?.attachmentExporter) {
  const preferences = directory?.preferences ?? createPreferences(repository);
  const modelChoices = directory?.modelChoices ?? createModelChoices(repository);
  const workspaceChoices = directory?.workspaceChoices ?? createWorkspaceChoices(repository);
  const projectListings = directory?.projectListings ?? createProjectListings(() => source.commandActions);
  const baseChoices = directory?.baseChoices ?? createBaseChoices(repository);
  const unavailableContinuations = directory?.unavailableContinuations ?? createContinueUnavailable(repository);
  const retiredMachines = directory?.retiredMachines ?? createRetiredMachines(repository);
  const newThreadRequest = directory?.newThreadRequest ?? signal<{ machineId: string; projectId: string; attach: boolean } | null>(null);
  const connection = signal<ConnectionState>(source.connection());
  const metadataRecovery = signal<ReadonlySet<ThreadId>>(new Set());
  const rawMachines = directory?.rawMachines ?? directory?.machines ?? signal<Machine[]>([]);
  const verifiedLogins = directory?.verifiedLogins ?? signal<ReadonlyMap<MachineId, ReadonlySet<string>>>(new Map());
  const recordVerifiedLogins = (next: readonly Machine[]) => {
    verifiedLogins.set(updateVerifiedLogins(untracked(verifiedLogins), next));
  };
  const roster = computed(() => partitionMachines(rawMachines(), retiredMachines.ids()));
  const activeMachines = computed(() => roster().active);
  const allMachines = computed(() => roster().all);
  const inactiveMachines = computed<InactiveMachine[]>(() => roster().inactive);
  const machines: Signal<Machine[]> = Object.assign(
    () => activeMachines(),
    {
      set(next: Machine[]) {
        rawMachines.set(next);
        recordVerifiedLogins(next);
      },
      update(fn: (value: Machine[]) => Machine[]) {
        const next = fn(untracked(rawMachines));
        rawMachines.set(next);
        recordVerifiedLogins(next);
      },
    },
  );
  const usageConsent = directory?.usageConsent ?? createUsageConsent(
    repository,
    source,
    machines,
    allMachines,
    connection,
    async (allowed, syncedMachines) => {
      if (syncedMachines) await reloadMachines().catch(() => {});
      if (allowed.length > 0) {
        limits.refreshUsage();
        if (connection() === "connected" && source.refreshQuota) {
          void refreshQuota({ manual: true });
        }
      } else {
        clearQuotaTimers();
        quotaRefresh.set(IDLE_QUOTA_REFRESH);
      }
    },
  );
  const discoveryPending = signal(source.projectSource?.discoveryPending?.() ?? false);
  const threadIndex = directory?.threadIndex ?? signal<ThreadSummary[]>([]);
  const metadata = signal<ReadonlyMap<ThreadId, ThreadMetadata>>(new Map());
  /** Pin, title, ticket and workStatus edits this client signed that the relay has not returned yet: shown at once over
   * the verified value, dropped when the relay returns it (or when the edit fails, which puts the verified value back). */
  const pendingEdits = signal<ReadonlyMap<ThreadId, PendingMetaEdit>>(new Map());
  /** The registered project inventory, fed by the window: it names the projects a live thread
   * summary only knows by id. */
  const registeredProjects = signal<readonly Project[]>([]);
  /** False until the inventory behind `registeredProjects` has been read once. */
  const registeredProjectsLoaded = signal(false);
  const named = (thread: ThreadSummary): ThreadSummary => {
    const project = projectLabel(thread.location, registeredProjects());
    return project === thread.location.project ? thread : { ...thread, location: { ...thread.location, project } };
  };
  /** A thread is never named by its id: whatever source supplied one, it reads as the placeholder. */
  const titled = (thread: ThreadSummary): ThreadSummary => {
    const title = threadDisplayTitle({ title: thread.title, id: thread.id });
    return title === thread.title ? thread : { ...thread, title };
  };
  const present = (thread: ThreadSummary): ThreadSummary => {
    const verified = metadata().get(thread.id);
    const edit = pendingEdits().get(thread.id);
    const fields = edit ? { ...verified, ...edit } : verified;
    // The verified archive and pin overlays supersede an imported header's flags (§5.5); its title and source stay.
    if (isImported(thread)) return titled(named(fields ? { ...thread, ...(fields.archived !== undefined && { archived: fields.archived }), ...(fields.pinned !== undefined && { pinned: fields.pinned }) } : thread));
    if (!fields) return titled(named(thread));
    // A title set on another device is a title the thread was given, not one taken from its prompt.
    const { promptTitled, ...own } = thread;
    return titled(named({ ...(fields.title ? own : thread), ...fields }));
  };
  /** The thread on screen, whose result is being read: its row never says 新结果. Wired once `view` exists. */
  const onScreen = signal<{ is: (id: ThreadId) => boolean } | null>(null);
  /** No new result for a read-only source, a revoked writer (nobody may sign its read position) or imported history. A
   * subtask's child session takes no command but its result is the subtask's, so it is not excluded. */
  const readableMeta = (thread: ThreadSummary) => !source.readOnly && !thread.writerRevoked && !isImported(thread);
  /** 新结果 from data: the latest completed result is past the account's verified read position (data/read-position.ts).
   * Running and waiting keep their badge; a source that drew the badge itself (a fixture) keeps it. */
  /** When this device began tracking unread results (kept on the device): a thread nobody has read yet shows 新结果 only
   * for a change after it. Until it is read from storage nothing never-read is new. */
  const unreadSince = signal<number>(Number.POSITIVE_INFINITY);
  void Storage.getItem(UNREAD_SINCE_KEY).then((value) => {
    const stored = Number(value);
    if (Number.isSafeInteger(stored) && stored > 0) { unreadSince.set(stored); return; }
    const now = Date.now();
    unreadSince.set(now);
    void Storage.setItem(UNREAD_SINCE_KEY, String(now)).catch(() => {});
  }).catch(() => { unreadSince.set(Date.now()); });
  const unread = (thread: ThreadSummary): ThreadSummary => {
    if (thread.badge !== null || thread.resultAt === undefined || thread.parentThreadId) return thread;
    const fresh = hasNewResult({
      resultAt: thread.resultAt, readUpTo: thread.readUpTo, open: !!onScreen()?.is(thread.id),
      imported: isImported(thread), readOnly: !readableMeta(thread),
      since: unreadSince(), updatedAt: thread.updatedAt,
    });
    return fresh ? { ...thread, badge: "new_result" } : thread;
  };
  const firstMessages = signal<ReadonlyMap<string, FirstMessage>>(new Map());
  const firstMessageAliases = new Map<string, string>();
  let nextFirstMessage = 0;
  let disposed = false;
  const rememberFirstMessageAlias = (localId: string, threadId: string) => {
    firstMessageAliases.delete(localId);
    firstMessageAliases.set(localId, threadId);
    if (firstMessageAliases.size <= MAX_FIRST_MESSAGE_ALIASES) return;
    const activeEntries = untracked(firstMessages);
    const activeAwait = untracked(awaiting);
    for (const [aliasLocal, aliasThread] of [...firstMessageAliases]) {
      if (firstMessageAliases.size <= MAX_FIRST_MESSAGE_ALIASES) break;
      if (aliasLocal === localId || activeEntries.has(aliasLocal) || activeAwait.has(aliasLocal) || activeAwait.has(aliasThread)) continue;
      firstMessageAliases.delete(aliasLocal);
    }
  };
  const resolveThread = (id: string) => firstMessageAliases.get(id) ?? id;
  const pendingFirstMessage = (id: string | null) => id === null ? undefined :
    [...firstMessages().values()].find(entry => (entry.threadId ?? entry.localId) === resolveThread(id));
  /** Threads whose signed deletion this client saw succeed; they stay out of the list while the source catches up. */
  const deletedThreads = signal<ReadonlySet<ThreadId>>(new Set());
  /** Names the open thread by its first prompt, as its page does. It reads `openPrompt`, which is defined further down,
   * so it is wired once that exists; the thread list recomputes then. */
  const openTitle = signal<{ of: (thread: ThreadSummary) => string | undefined } | null>(null);
  const threads = computed(() => {
    const nameOpen = openTitle()?.of;
    const indexed = threadIndex().filter((thread) => !deletedThreads().has(thread.id)).map(present).map(thread => {
      if (!nameOpen || hasOwnTitle(thread.title, thread.id)) return thread;
      const title = nameOpen(thread);
      return title ? { ...thread, title, promptTitled: true as const } : thread;
    });
    const ids = new Set(indexed.map(thread => thread.id));
    return [...[...firstMessages().values()].filter(entry => !ids.has(entry.threadId ?? entry.localId))
      .map(entry => named({ ...entry.summary, id: entry.threadId ?? entry.localId })), ...indexed.map(unread)];
  });
  const search = signal("");
  const searchOpen = signal(false);
  const includeArchived = signal(false);
  const t3Reports = signal<Awaited<ReturnType<NonNullable<DataSource["t3Imports"]>>>>([]);
  const t3ReportState = signal<"loading" | "ready" | "error" | "unavailable">("loading");
  const continuing = signal<ReadonlySet<ThreadId>>(new Set());
  type ContinueError = Extract<ContinueResult, { ok: false }>["reason"];
  const continueErrors = signal<Readonly<Record<ThreadId, { method: ContinueMethod; reason: ContinueError; definitive?: boolean }>>>({});
  /** Collapsed project groups. */
  const collapsed = signal<ReadonlySet<string>>(new Set());
  /** Groups whose older threads have been explicitly expanded past DEFAULT_GROUP_LIMIT. */
  const expandedGroups = signal<ReadonlySet<string>>(new Set());
  /** Sidebar persistent in-place filter & grouping state (independent from the ⌘K overlay). */
  const sidebarFilter = signal<SidebarFilter>(DEFAULT_SIDEBAR_FILTER);
  let groupByTouched = false;
  void Storage.getItem(SIDEBAR_GROUP_BY_KEY).then((stored) => {
    if (disposed || groupByTouched) return;
    if (stored === "project" || stored === "machine" || stored === "status") {
      sidebarFilter.update((current) => current.groupBy === stored ? current : { ...current, groupBy: stored });
    }
  }).catch(() => {});
  /** Threads whose new_result was opened for inspection and stay in 待验收 until completed or continued. */
  const retainedReview = signal<ReadonlySet<ThreadId>>(new Set());
  const view = signal<View>("thread");
  /** How the 任务 view shows its cards: 列表 (the default) or 编排图. Kept for the window while it is open, as the 用量 view keeps
   * its tab; another window starts with 列表. */
  const taskView = signal<"list" | "map">("list");
  /** What the 编排图 is asked to show once: an orchestration's root and the node to select in it (会话关系's 在编排图中查看).
   * The map takes it when it shows (`takeTaskMapFocus`), so going back to the view later does not re-apply it. */
  const taskMapFocus = signal<{ root: ThreadId; node: string | null } | null>(null);
  const incomingFocus = signal<(IncomingTaskFocus) | null>(null);
  const incomingSurfaceFlag = signal(false);
  const incomingSurfaceCount = signal(0);
  const incomingSurfaceOpen = () => incomingSurfaceFlag() || incomingSurfaceCount() > 0;
  const enterIncomingSurface = () => {
    let active = true;
    incomingSurfaceCount.update(count => count + 1);
    return () => {
      if (!active) return;
      active = false;
      incomingSurfaceCount.update(count => Math.max(0, count - 1));
    };
  };
  const replyCompletion = signal(0);
  const sidebarOpen = signal(true);
  const diffReview = signal<DiffReviewSource | null>(null);
  const previewSources = signal<PreviewSource[]>([]);
  const terminals = new Map<ThreadId, TerminalTabs>();
  /** §3.3: threads whose writer last refused a file read or a terminal because it could not reach their directory. */
  const refusedAccess = signal<ReadonlySet<ThreadId>>(new Set<ThreadId>());
  /** Refused sends, by receipt, that a later served read or terminal has answered: they no longer mark the worktree. */
  const answeredRefusals = signal<ReadonlySet<string>>(new Set<string>());
  const accessRefusals = () => (activeDraft()?.recoveryIds() ?? [])
    .filter((receipt) => ["unavailable", "not_readable"].includes(activeDraft()!.refusal(receipt) ?? ""));
  const noteAccess = (thread: ThreadId, refused: boolean) => {
    if (!refused && thread === selectedId()) {
      const answered = accessRefusals();
      if (answered.length) answeredRefusals.update((all) => new Set([...all, ...answered]));
    }
    refusedAccess.update((all) => {
      if (all.has(thread) === refused) return all;
      const next = new Set(all);
      if (refused) next.add(thread); else next.delete(thread);
      return next;
    });
  };
  const unwatchAccess = source.watchWorktreeAccess?.(noteAccess);
  const terminalLimiters = new Map<string, TerminalRateLimiter>();
  const referencePending = signal(false);
  const referencePreview = signal<ReferencePreview | null>(null);
  const messageSelection = signal<MessageSelection | null>(null);
  const quoteError = signal(false);
  let referenceRequest = 0;
  /** Composer chips: a subtask the next message replies to, and quoted snapshots. */
  const replyTarget = signal<ReplyTarget | null>(null);
  const quotes = signal<Quote[]>([]);
  let nextDiffNote = 0;
  const paneDraft = signal("");
  const draftEditor = {};
  const composerDrafts = directory?.composerDrafts ??
    (source.composerDraftStorage && createComposerDrafts(source.composerDraftStorage));
  /** Unsent drafts of the other threads: text, reply target and quote chips, by thread. */
  const drafts = new Map<ThreadId, Draft>();
  // Back / forward through opened threads.
  let history: ThreadId[] = [];
  const historyAt = signal(-1);

  const selectedId = signal<ThreadId | null>(null);
  const activeDraft = () => composerDrafts?.get(selectedId() ?? "");
  const draft: Signal<string> = Object.assign(() => activeDraft()?.state().text ?? paneDraft(), {
    set(text: string) {
      const entry = activeDraft();
      if (entry) void entry.set(text, draftEditor);
      else paneDraft.set(text);
    },
    update(edit: (text: string) => string) { draft.set(edit(draft())); },
  });
  const mobile = platform.os === "ios" || platform.os === "android";
  const split = directory?.split ?? createSplit(selectedId);
  // The floating details card (#603, data/detailsLayout): where it sits depends on the width of the thread panel
  // (set by the shell) and on whether the person asked for it in this session, kept per thread. Closing for lack of
  // room never rewrites the saved preference.
  const detailsCard = (() => {
    const panelWidth = signal(0);
    const composerDock = signal(0);
    const asked = signal<Readonly<Record<string, boolean>>>({});
    const key = () => detailsAskedKey(selectedId(), split.layout().open);
    const askedNow = computed(() => !!asked()[key()]);
    const mode = computed(() => detailsMode({ open: split.detailsOpen(), panelWidth: panelWidth(), askedThisSession: askedNow() }));
    const apply = (next: { preference: boolean; asked: boolean }) => batch(() => {
      asked.update((current) => ({ ...current, [key()]: next.asked }));
      split.setDetails(next.preference);
    });
    return {
      /** The width of the box that holds the thread panel (0 until it is measured). */
      panelWidth,
      /** The height of the thread's composer dock: an overlay stops above it. */
      composerDock,
      mode,
      /** The top-bar toggle: closes what is drawn, opens what is not (also a saved "open" that did not fit). */
      toggle: () => apply(detailsToggle({ shown: mode() !== "hidden", preference: split.detailsOpen() })),
      /** Opens it as asked for by a press (a limit row's 详情, leaving the diff review). */
      show: () => apply(detailsShow()),
      hide: () => apply({ preference: false, asked: false }),
    };
  })();
  /** The files tab of the right panel is the one showing (set by `openFiles`, read by the preview sources). */
  const filesOpen = computed(() => !directory && split.layout().open && split.active()?.kind === "files");
  const mobileFilesRequest = signal<{ path?: string; line?: number } | null>(null);
  const resources = new ResourcePreviewManager({
    source,
    isMachineOnline: (machineId) => machines().find((m) => m.id === machineId)?.online ?? true,
    ...(source.accountId && { accountId: () => source.accountId }),
  });
  const previewCacheBytes = signal(resources.cache.bytesUsed());
  const unsubscribePreviewCache = resources.cache.subscribe((snap) => previewCacheBytes.set(snap.bytesUsed));
  const previousMachineOnline = new Map<string, boolean>();
  const composerShortcut: StoreDirectory["composerShortcut"] = directory?.composerShortcut ?? {};
  const chatSettingsOpen = directory?.chatSettingsOpen ?? signal(false);
  const snapshotSummary = signal<ThreadSummary | null>(null);
  /** The thread whose snapshot `items` holds (trails `selectedId` while a snapshot loads). */
  const loadedId = signal<ThreadId | null>(null);
  const windowState = signal<TimelineWindow>(emptyWindow);
  const sourceRow = (item: string) => windowState().records.find(({ item: row }) => row.id === item);
  const firstMessage = computed(() => pendingFirstMessage(selectedId()) ?? null);
  // Binding the local row to a thread id precedes checkout. Only a machine
  // snapshot or a live run tells us the new workspace is ready.
  const preparingWorktree = computed(() => {
    const entry = firstMessage();
    return entry?.status === "creating" && entry.input.workspace === "worktree" &&
      snapshotSummary()?.id !== selectedId() && !generating();
  });
  // Local echo: a message sent from this client shows in its thread the instant it is sent, marked
  // pending, until the record the signed command produced replaces it (by id, never beside it).
  const echoes = signal<readonly Echo[]>([]);
  let nextEcho = 0;
  const echoTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // A turn is expected for a thread (a first message, a send or a steer) before its run is known:
  // the stop button and the working row depend on it. Keyed by thread id, or the local id of a
  // first message until it has a thread.
  const awaiting = signal<ReadonlyMap<string, Awaiting>>(new Map());
  const awaitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Reasoning of the open thread by item id, current to the last frame. */
  const reasoning = signal<ReadonlyMap<string, Reasoning>>(new Map());
  /** Structural reasoning metadata (key presence, non-empty flag, streaming, duration, anchor) so timeline
   * selectors do not recompute on every streamed reasoning character. */
  type ReasoningMeta = { hasText: boolean; streaming: boolean; ms?: number; after?: string | null };
  const reasoningStructure = signal<ReadonlyMap<string, ReasoningMeta>>(new Map());
  const syncReasoningStructure = (next: ReadonlyMap<string, Reasoning>) => {
    const prev = untracked(reasoningStructure);
    let changed = prev.size !== next.size;
    if (!changed) {
      for (const [id, entry] of next) {
        const old = prev.get(id);
        if (!old || old.hasText !== Boolean(entry.text.trim()) || old.streaming !== entry.streaming ||
            old.ms !== entry.ms || old.after !== entry.after) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    const struct = new Map<string, ReasoningMeta>();
    for (const [id, entry] of next) {
      struct.set(id, {
        hasText: Boolean(entry.text.trim()),
        streaming: entry.streaming,
        ...(entry.ms !== undefined && { ms: entry.ms }),
        ...(entry.after !== undefined && { after: entry.after }),
      });
    }
    reasoningStructure.set(struct);
  };
  /** The open thread's echoes at the end of its records (never beside the record that replaced them). */
  const withEchoes = (records: TimelineItem[]): TimelineItem[] => {
    const id = selectedId();
    if (id === null || windowState().newer) return records;
    const known = new Set(records.map(item => item.id));
    const rows = echoes().filter(echo => echo.thread === id && echo.mode !== "queue" && !(echo.item && known.has(echo.item)));
    return rows.length ? [...records, ...rows.map((echo): TimelineItem => {
      const meta = echoLabel[echo.status] || undefined;
      return {
        kind: "user", id: echo.item ?? echo.id, md: echo.md, ...(meta !== undefined && { meta }),
        deliveryStatus: echo.status,
        ...(echo.status === "failed" && { failed: true }),
        ...(echo.mode === "steer" && { steer: true }),
        ...(echo.refs?.length && { refs: echo.refs }), ...(echo.attachments?.length && { attachments: echo.attachments }),
      };
    })] : records;
  };
  const incomingTasks = source.incomingTasks && createIncomingTaskStore(source.incomingTasks, {
    online: () => connection() === "connected" && source.connection() === "connected",
    readOnly: () => source.readOnly === true,
    focus: incomingFocus,
    viewing: (request) => {
      const focus = incomingFocus();
      // The 任务 view shows every request of the inbox it decides (never one attempt's focus, which belongs to the inbox).
      if (view() === "tasks" && !chatSettingsOpen()) return !focus;
      return (view() === "machines" || incomingSurfaceOpen()) && (!focus || (currentIncomingFocus(focus) && matchesIncomingTaskScope(request, focus)));
    },
  });
  // Read the verified index, not threads(): its display titles depend on items(). Rejoin on
  // inbox/index changes (including cold replay), never on individual streamed text deltas.
  const settledTasks = computed(() => {
    const id = loadedId();
    const index = threadIndex();
    if (!id || !index.find(thread => thread.id === id)?.subtasks.length) return;
    return terminalTaskUpdates({
      threads: index.filter(thread => !deletedThreads().has(thread.id)),
      incoming: incomingTasks?.entries() ?? [], now: Date.now(),
    }).get(id);
  });
  const projectedItems = computed<TimelineItem[]>(() => {
    const id = loadedId();
    const snapshot = snapshotSummary();
    const thread = snapshot?.id === id ? snapshot : threadIndex().find(entry => entry.id === id);
    let records = insertThreadEvents(windowState(), thread?.threadEvents ?? []);
    const updates = settledTasks();
    if (updates) records = records.map(item => item.kind === "subtask" ? settleTaskItem(item, updates.get(item.id)) : item);
    // Reasoning the runtime has not recorded yet gets a collapsed row where it began, so the reply
    // that follows lands after it and nothing moves when the reply ends or the item is recorded.
    const known = new Set(records.map(item => item.id));
    const inserted = new Set<string>();
    for (const [id, { after, hasText, streaming, ms }] of reasoningStructure()) {
      // A thought still streaming with no text yet is not drawn; one that ended with none is a plain line only when its
      // duration was measured (data/thought-row.ts), and nothing otherwise.
      if (known.has(id) || (!hasText && (streaming || !((ms ?? 0) > 0)))) continue;
      let at = after === null ? 0 : after === undefined ? records.length : records.findIndex(item => item.id === after) + 1 || records.length;
      while (at < records.length && inserted.has(records[at]!.id)) at++;
      records = [...records.slice(0, at), { kind: "worklog", id, summary: "思考", steps: [] }, ...records.slice(at)];
      inserted.add(id);
    }
    const entry = firstMessage();
    if (!entry) return withEchoes(records);
    if (records.some(item => item.id === entry.itemId)) return records;
    const meta = (preparingWorktree() ? "正在准备新工作树…" : firstMessageLabel[entry.status]) || undefined;
    return [{ kind: "user", id: entry.itemId ?? `${entry.localId}:message`, md: entry.text,
      ...(entry.attachments?.length && { attachments: entry.attachments }),
      ...(meta !== undefined && { meta }),
      deliveryStatus: entry.status === "creating" ? "sending" : entry.status === "failed" ? "failed" : "accepted",
      ...(entry.status === "failed" && { failed: true }) }, ...records];
  });
  // Settled subagent cards latch in what is shown (the rows stay the latest verified records): a stale running
  // tick does not revive a finished card. The held versions belong to one thread.
  const heldSubagents = new Map<string, SubagentItem>();
  let heldThread: string | null = null;
  const items = computed<TimelineItem[]>(() => {
    const id = loadedId();
    if (id !== heldThread) {
      heldSubagents.clear();
      heldThread = id;
    }
    return latchSubagents(heldSubagents, projectedItems()) as TimelineItem[];
  });
  const sameArtifactItem = (a: ArtifactItem, b: ArtifactItem): boolean =>
    a === b || (
      a.id === b.id && a.artifact === b.artifact && a.version === b.version && a.state === b.state &&
      a.title === b.title && a.artifactKind === b.artifactKind && a.entry === b.entry &&
      a.files === b.files && a.bytes === b.bytes && a.sha256 === b.sha256 &&
      a.blob === b.blob && a.fileKey === b.fileKey && a.replies === b.replies &&
      a.deletedBy === b.deletedBy && a.updatedAt === b.updatedAt
    );
  const artifactMap = computed<ReadonlyMap<string, ArtifactItem>>((prev) => {
    const byId = new Map<string, ArtifactItem>();
    for (const item of items()) {
      if (item.kind !== "artifact") continue;
      const cur = byId.get(item.artifact);
      if (
        !cur ||
        item.version > cur.version ||
        (item.version === cur.version &&
          (item.state === "deleted" || (cur.state !== "deleted" && item.updatedAt >= cur.updatedAt)))
      ) {
        byId.set(item.artifact, item);
      }
    }
    if (prev && prev.size === byId.size) {
      let identical = true;
      for (const [k, v] of byId) {
        const old = prev.get(k);
        if (!old || !sameArtifactItem(old, v)) {
          identical = false;
          break;
        }
      }
      if (identical) return prev;
    }
    return byId;
  });
  const artifacts = computed<ArtifactItem[]>(() =>
    [...artifactMap().values()]
      .filter((entry) => entry.state === "active")
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.artifact < b.artifact ? -1 : 1)),
  );
  const artifact = (artifactId: string): ArtifactItem | undefined => artifactMap().get(artifactId);
  /** The open thread's first prompt as a title, from the records already loaded, and only while the loaded window
   * reaches the start of the thread: a thread opened at its tail is not named by a prompt from the middle. A string, so
   * what reads it changes only when the prompt does, not with every streamed item. */
  const openPrompt = computed(() => {
    if (windowState().older || loadedId() !== selectedId()) return "";
    const first = items().find((item): item is Extract<typeof item, { kind: "user" }> => item.kind === "user" && !item.subagent);
    return first ? promptTitle(first.md) : "";
  });
  /** The items of each subagent's own transcript, in timeline order, by the id of the subagent's item. */
  const bySubagent = computed(() => {
    const groups = new Map<string, TimelineItem[]>();
    for (const item of items()) {
      if (!item.subagent) continue;
      const group = groups.get(item.subagent);
      if (group) group.push(item);
      else groups.set(item.subagent, [item]);
    }
    return groups;
  });
  const noItems: readonly TimelineItem[] = [];
  const subagentItems = (itemId: string): readonly TimelineItem[] => bySubagent().get(itemId) ?? noItems;
  // The subagent cards by id: a group row reads each of its children, so this is one pass per change, not one per child.
  const subagentCards = computed(() => {
    const cards = new Map<string, SubagentItem>();
    for (const item of items()) if (item.kind === "subagent" && !item.subagent) cards.set(item.id, item);
    return cards;
  });
  const subagent = (itemId: string): SubagentItem | undefined => subagentCards().get(itemId);
  // The approvals of the calls that spawned a subagent, by the call's tool-use id: a group shows each in its child's card.
  const spawnApprovals = computed(() => {
    const approvals = new Map<string, ApprovalItem>();
    for (const item of items()) if (item.kind === "approval" && item.toolUse && !item.subagent) approvals.set(item.toolUse, item);
    return approvals;
  });
  const spawnApproval = (card: SubagentItem): ApprovalItem | undefined => card.toolUse ? spawnApprovals().get(card.toolUse) : undefined;
  /** A pending fallback retains its own reveal target until it has a visible subagent card. */
  const cardOf = (itemId: string) => {
    const entry = items().find(item => item.id === itemId);
    if (!entry?.subagent) return itemId;
    return subagentCards().has(entry.subagent) || !isWaitingDecision(entry) ? entry.subagent : itemId;
  };
  const timelineKey = signal(0);
  const paging = signal(false);
  const timelineError = signal("");
  const findOpen = signal(false);
  const match = signal<{ itemId: string } | null>(null);
  let generation = 0;
  const loadGeneration = signal(0);
  const settledGeneration = signal(-1);
  const settled = computed(() => loadedId() !== null && settledGeneration() === loadGeneration()
    && (!firstMessage() || firstMessage()?.status === "accepted"));
  const ledger = new Ledger();
  type OpenEvents = {
    records: Map<string, TimelineRecord>;
    details?: ThreadDetails;
    pullRequests?: PullRequest[];
  };
  let opening: OpenEvents | null = null;
  // The turn id comes from thread metadata, even when its assistant row is outside the window.
  const activeRun = signal<string | null>(null);
  /** When this client first saw the open thread's active run (for a run whose start no record states). */
  const runSeen = signal<{ thread: ThreadId; run: string; at: number } | null>(null);
  const setActiveRun = (thread: ThreadId, run: string | null) => {
    const seen = runSeen();
    if (run && (seen?.thread !== thread || seen.run !== run)) runSeen.set({ thread, run, at: Date.now() });
    activeRun.set(run);
  };
  const generating = computed(() => activeRun() !== null);
  // The running turn's start, subagents and background tasks, when the source publishes them (#379).
  const published = signal<RunProgress | null>(null);
  const awaitKey = (id: string | null) => {
    if (id === null) return undefined;
    const map = awaiting();
    if (map.has(id)) return id;
    for (const [local, thread] of firstMessageAliases) if (thread === id && map.has(local)) return local;
    return undefined;
  };
  /** A run is active or about to be: the stop button, the 生成中 hint and the working row follow it. */
  const working = computed(() => generating() || awaitKey(selectedId()) !== undefined);
  const beginAwait = (key: string) => awaiting.update(map => new Map(map).set(key, { started: false, stop: false }));
  const endAwaitKey = (key: string) => {
    clearTimeout(awaitTimers.get(key));
    awaitTimers.delete(key);
    if (awaiting().has(key)) awaiting.update(map => { const next = new Map(map); next.delete(key); return next; });
  };
  const endAwait = (id: string) => { const key = awaitKey(id); if (key !== undefined) endAwaitKey(key); };
  /** After the command was accepted a run should follow; if nothing does, stop pretending. */
  const armAwait = (id: string) => {
    const key = awaitKey(id);
    if (key === undefined) return;
    clearTimeout(awaitTimers.get(key));
    awaitTimers.set(key, setTimeout(() => endAwaitKey(key), 45_000));
  };
  const moveAwait = (from: string, to: string) => {
    const entry = awaiting().get(from);
    if (!entry || from === to) return;
    const timer = awaitTimers.get(from);
    awaitTimers.delete(from);
    if (timer) awaitTimers.set(to, timer);
    awaiting.update(map => { const next = new Map(map); next.delete(from); next.set(to, entry); return next; });
  };
  /** The run id is known: a stop pressed before that goes out now. */
  const runStarted = (id: string) => {
    const key = awaitKey(id);
    const entry = key === undefined ? undefined : awaiting().get(key);
    if (key === undefined || !entry) return;
    if (entry.stop) void source.interrupt(id).catch(() => {});
    awaiting.update(map => new Map(map).set(key, { started: true, stop: false }));
  };
  /** The window shows output after the user's message: nothing is awaited any more. */
  const settleAwaiting = (id: string) => {
    const last = windowState().records.at(-1)?.item;
    if (last && last.kind !== "user") endAwait(id);
  };
  const setEcho = (id: string, patch: Partial<Echo> | null) =>
    echoes.update(list => patch ? list.map(echo => echo.id === id ? { ...echo, ...patch } : echo) : list.filter(echo => echo.id !== id));
  const dropEcho = (id: string | undefined) => {
    if (!id) return;
    clearTimeout(echoTimers.get(id));
    echoTimers.delete(id);
    setEcho(id, null);
  };
  /** An arriving user record replaces the echo of its text (by id when the source told it). */
  const claimEcho = (thread: ThreadId, item: TimelineItem) => {
    if (item.kind !== "user" || echoes().some(echo => echo.item === item.id)) return;
    const found = echoes().find(echo => echo.thread === thread && !echo.item && echo.status !== "failed" && echo.md === item.md);
    if (!found) return;
    if (found.mode === "queue") dropEcho(found.id);
    else setEcho(found.id, { item: item.id });
  };
  /** Echoes whose record is in the window are gone: the record is shown, in the same place. */
  const pruneEchoes = () => {
    const ids = new Set(windowState().records.map(({ item }) => item.id));
    const gone = echoes().filter(echo => echo.item && ids.has(echo.item));
    if (!gone.length) return;
    for (const echo of gone) { clearTimeout(echoTimers.get(echo.id)); echoTimers.delete(echo.id); }
    echoes.update(list => list.filter(echo => !gone.includes(echo)));
  };
  const queued = signal<QueuedMessage[]>([]);
  const details = signal<ThreadDetails | null>(null);
  const prRef = signal<{ ref: PullRequestRef; splitOpen: boolean } | null>(null);
  const pullRequest = (ref: PullRequestRef) =>
    loadedId() === selectedId() ? details()?.pullRequests.find((entry) => samePullRequest(ref, entry)) : undefined;
  // The window's own store shows a pull request as a tab of the right panel; the right panel's store
  // (it has a directory) shows one inside its thread tab.
  const activePr = computed(() => {
    if (!directory) {
      const tab = split.layout().open ? split.active() : null;
      return tab?.kind === "pr" ? pullRequest(tab) : undefined;
    }
    const selection = prRef();
    return selection && selection.splitOpen === split.layout().open ? pullRequest(selection.ref) : undefined;
  });
  /** Compatibility view of the most recently active assistant stream. Rows use liveFor(id). */
  type LiveText = { id: string; md: string };
  const live = signal<LiveText | null>(null);
  const liveItems = signal<ReadonlyMap<string, LiveText>>(new Map());
  /** Active streaming assistant item ids only (changes on start/end, never on text deltas, keeping displayItems idle while streaming). */
  const liveIds = signal<ReadonlySet<string>>(new Set());
  const syncLiveIds = (rows: ReadonlyMap<string, LiveText>) => {
    const prev = untracked(liveIds);
    if (prev.size === rows.size) {
      let same = true;
      for (const id of rows.keys()) if (!prev.has(id)) { same = false; break; }
      if (same) return;
    }
    liveIds.set(new Set(rows.keys()));
  };
  const liveVersions = new Map<string, number>();
  // Per-item signal slots so 20 Hz streaming deltas only wake the actively streaming row, not historical rows.
  const liveSlots = new Map<string, ReturnType<typeof signal<LiveText | null>>>();
  const liveSlot = (id: string) => {
    let slot = liveSlots.get(id);
    if (!slot) {
      slot = signal<LiveText | null>(untracked(liveItems).get(id) ?? null);
      liveSlots.set(id, slot);
    }
    return slot;
  };
  const liveFor = (id: string): LiveText | null => (liveIds().has(id) ? (liveSlot(id)() ?? null) : null);
  /** Work logs the user expanded, by item id (rows are recycled: no state in rows). */
  const expanded = signal<ReadonlySet<string>>(new Set());
  /** UI state of interaction cards (selected options, typed feedback, open menus), by item id:
   * List rows are recycled, so nothing of this can live in the rows. Secret values are kept here
   * only until they are sent or the card is left, never in item data. */
  type CardState = Readonly<Record<string, unknown>>;
  let cardData: Readonly<Record<string, CardState>> = {};
  const cards = signal<Readonly<Record<string, CardState>>>(cardData);
  // One signal per card: a reader of one card's state is woken by changes to that card only, not by every card in the thread.
  const cardSlots = new Map<string, ReturnType<typeof signal<CardState | undefined>>>();
  const cardThreads = new Map<string, ThreadId>();
  const recentThreadStates = new Set<ThreadId>();
  const hotPreviewThreads = new Set<ThreadId>();
  const cardSlot = (itemId: string) => {
    let slot = cardSlots.get(itemId);
    if (!slot) {
      slot = signal<CardState | undefined>(cardData[itemId]);
      cardSlots.set(itemId, slot);
      const owner = untracked(selectedId);
      if (owner && !cardThreads.has(itemId)) cardThreads.set(itemId, owner);
    }
    return slot;
  };
  const commitCards = (next: Readonly<Record<string, CardState>>, changed: readonly string[]) => {
    cardData = next;
    const owner = untracked(selectedId);
    for (const id of changed) {
      if (next[id] !== undefined) {
        if (owner) cardThreads.set(id, owner);
      } else {
        cardThreads.delete(id);
      }
      cardSlots.get(id)?.set(next[id]);
    }
    cards.set(next);
  };
  const pruneCardsForThread = (threadId: ThreadId) => {
    const stale: string[] = [];
    for (const [itemId, owner] of cardThreads) {
      if (owner === threadId) stale.push(itemId);
    }
    if (!stale.length) return;
    let nextData = cardData;
    let mutated = false;
    for (const itemId of stale) {
      cardThreads.delete(itemId);
      cardSlots.delete(itemId);
      if (itemId in nextData) {
        if (!mutated) { nextData = { ...nextData }; mutated = true; }
        delete (nextData as Record<string, CardState>)[itemId];
      }
    }
    if (mutated) {
      cardData = nextData;
      cards.set(nextData);
    }
  };
  const pruneCardOverflow = (activeThread: ThreadId | null) => {
    if (cardSlots.size <= MAX_CARD_ENTRIES && Object.keys(cardData).length <= MAX_CARD_ENTRIES) return;
    let nextData = cardData;
    let mutated = false;
    for (const itemId of [...cardSlots.keys()]) {
      if (cardSlots.size <= MAX_CARD_ENTRIES) break;
      if (cardThreads.get(itemId) === activeThread) continue;
      cardSlots.delete(itemId);
      cardThreads.delete(itemId);
      if (itemId in nextData) {
        if (!mutated) { nextData = { ...nextData }; mutated = true; }
        delete (nextData as Record<string, CardState>)[itemId];
      }
    }
    const keys = Object.keys(nextData);
    if (keys.length > MAX_CARD_ENTRIES) {
      for (const itemId of keys) {
        if (Object.keys(nextData).length <= MAX_CARD_ENTRIES) break;
        if (cardThreads.get(itemId) === activeThread) continue;
        if (!mutated) { nextData = { ...nextData }; mutated = true; }
        delete (nextData as Record<string, CardState>)[itemId];
        cardThreads.delete(itemId);
        cardSlots.delete(itemId);
      }
    }
    if (mutated) {
      cardData = nextData;
      cards.set(nextData);
    }
  };
  const setCard = (itemId: string, patch: Record<string, unknown>) => {
    commitCards({ ...cardData, [itemId]: { ...cardData[itemId], ...patch } }, [itemId]);
    pruneCardOverflow(untracked(selectedId));
  };
  const clearCard = (itemId: string) => {
    const { [itemId]: _, ...rest } = cardData;
    commitCards(rest, [itemId]);
  };
  const pruneTerminals = (activeThread: ThreadId | null, archivedThread?: ThreadId) => {
    if (archivedThread && archivedThread !== activeThread) {
      const tabs = terminals.get(archivedThread);
      if (tabs && !tabs.getSnapshot().tabs.some((t) => t.state === "live" || t.state === "connecting" || t.state === "reconnecting")) {
        tabs.dispose();
        terminals.delete(archivedThread);
      }
    }
    if (terminals.size <= MAX_TERMINAL_THREADS) return;
    // Pass 1: dispose oldest non-selected terminals with no active tabs.
    for (const [tid, tabs] of [...terminals]) {
      if (terminals.size <= MAX_TERMINAL_THREADS) return;
      if (tid === activeThread) continue;
      if (tabs.getSnapshot().tabs.some((t) => t.state === "live" || t.state === "connecting" || t.state === "reconnecting")) continue;
      tabs.dispose();
      terminals.delete(tid);
    }
    // Pass 2: if still over cap, detach oldest non-selected terminal tabs gracefully.
    for (const [tid, tabs] of [...terminals]) {
      if (terminals.size <= MAX_TERMINAL_THREADS) return;
      if (tid === activeThread) continue;
      tabs.dispose();
      terminals.delete(tid);
    }
  };
  const noteVisitedThread = (threadId: ThreadId) => {
    recentThreadStates.delete(threadId);
    recentThreadStates.add(threadId);
    if (recentThreadStates.size > MAX_RECENT_THREAD_STATES) {
      for (const oldId of [...recentThreadStates]) {
        if (recentThreadStates.size <= MAX_RECENT_THREAD_STATES) break;
        if (oldId === threadId) continue;
        recentThreadStates.delete(oldId);
        pruneCardsForThread(oldId);
      }
    }
    pruneCardOverflow(threadId);
    pruneTerminals(threadId);
  };
  /** Forgets values typed into secret cards: all of them, or one card's. */
  const dropSecretValues = (itemId?: string) => {
    const changed = Object.entries(cardData).filter(([k, v]) => "value" in v && (!itemId || k === itemId)).map(([k]) => k);
    commitCards(Object.fromEntries(Object.entries(cardData).map(([k, v]) => [k, changed.includes(k) ? { ...v, value: "" } : v])), changed);
  };
  /** The timeline's list, while one is shown: for measuring and for scrolling to an item. */
  const timeline: { ref: import("nsh").ListRef | undefined } = { ref: undefined };
  const revealRequest = signal<{ threadId: ThreadId; itemId: string } | null>(null);
  /** The item the prompt navigator jumped to, highlighted for a moment. */
  const highlight = signal<string | null>(null);
  /** The timeline's viewable rows (first and last index), for the prompt navigator. */
  const viewport = signal<{ first: number; last: number }>({ first: 0, last: 0 });
  let userScrolls = 0;
  const scrollTick = signal(0);
  /** Drafts of inline replies to subtasks, by subtask id. */
  const replyDrafts = signal<Readonly<Record<string, string>>>({});
  const subtaskReplyFailure = signal<{ threadId: ThreadId; subtaskId: string; surface: "card" | "composer"; message: string } | null>(null);
  // Media and charts (Desktop-Media, Desktop-Charts).
  /** The composer's attachments for the open thread. */
  const attachments = signal<PendingAttachment[]>([]);
  /** The new-thread composer's attachments before a canonical thread id exists. */
  const NEW_THREAD_UPLOAD_SCOPE = "__new_thread__";
  let newThreadScope: { machineId: string; thread: string; nonce: string } | null = null;
  const activeNewThreadUploadScope = () => newThreadScope?.thread ?? NEW_THREAD_UPLOAD_SCOPE;
  const ensureNewThreadScope = (machineId?: string): string => {
    if (machineId) {
      if (newThreadScope?.machineId === machineId) return newThreadScope.thread;
      if (!newThreadScope || newThreadAttachments().length === 0) {
        const prepared = source.prepareNewThreadScope?.(machineId);
        if (prepared) {
          newThreadScope = { machineId, thread: prepared.thread, nonce: prepared.nonce };
          return prepared.thread;
        }
      }
    }
    return newThreadScope?.thread ?? NEW_THREAD_UPLOAD_SCOPE;
  };
  const revokePendingLocal = (a: PendingAttachment | undefined) => {
    const url = localUrl(a?.local);
    if (url) URL.revokeObjectURL(url);
  };
  const revokePendingList = (list: readonly PendingAttachment[] | undefined) => {
    if (!list) return;
    for (const a of list) revokePendingLocal(a);
  };
  const newThreadAttachments = signal<PendingAttachment[]>([]);
  /** Pre-selection storage availability warning banner (points to Settings -> 存储). */
  const storageWarning = signal<{ message: string; settingsAction?: boolean } | null>(null);
  const unsubscribeStorage = source.storage?.subscribe(() => {
    if (!storageWarning()) return;
    const avail = source.attachmentStorageAvailability?.();
    if (avail ? avail.available : source.storage?.status().mode === "user_s3") {
      storageWarning.set(null);
    }
  });
  /** Requests the desktop/mobile shell to open a specific Settings section (e.g. "storage" or "machines"). */
  const requestedSettingsSection = directory?.requestedSettingsSection ?? signal<string | null>(null);
  const requestedSettingsMachine = directory?.requestedSettingsMachine ?? signal<string | null>(null);
  /** A message sent while its attachments were still uploading: it goes once they are encrypted. */
  const waitingSend = signal<SendPlan | null>(null);
  /** Why a held message was not sent (it stays in the composer). */
  const heldNotice = signal<string | null>(null);
  /** Threads whose synced draft attachments were taken in already. */
  const seededAttachments = new Set<ThreadId>();
  const rememberSeededAttachment = (id: ThreadId) => {
    seededAttachments.delete(id);
    seededAttachments.add(id);
    if (seededAttachments.size > MAX_SEEDED_ATTACHMENTS) {
      const oldest = seededAttachments.keys().next().value;
      if (oldest !== undefined) seededAttachments.delete(oldest);
    }
  };
  const lightbox = signal<Lightbox | null>(null);
  let attachmentPreviewUrl: string | undefined;
  const closeLightbox = () => {
    lightbox.set(null);
    if (attachmentPreviewUrl) URL.revokeObjectURL(attachmentPreviewUrl);
    attachmentPreviewUrl = undefined;
  };
  const preview = signal<Preview | null>(null);
  const chartFullscreen = signal<{ itemId: string; name: string; text: string; key: string } | null>(null);
  const blockStates = signal<Readonly<Record<string, BlockState>>>({});
  const upDown = signal<UpDown>("red-up");
  /** Files and images the user downloaded (the fake source keeps no real files). */
  const downloads = signal<string[]>([]);
  const opened = signal<string[]>([]);

  /** Usage limits (#116): the composer strip, the queue gate, paused subtasks, the picker. */
  const limits = createLimitStore(source.limits, {
    selectedId,
    threads,
    items,
    machines,
    usageMachines: usageConsent.machinesForUsage,
    connection,
    accountSettings: source.usageLimitSettings,
  });

  const summary = computed(() => {
    const id = selectedId();
    const indexed = threadIndex().find(thread => thread.id === id);
    const snapshot = snapshotSummary();
    const optimistic = firstMessage();
    const thread = indexed ?? (snapshot?.id === id ? snapshot : null)
      ?? (optimistic ? { ...optimistic.summary, id: optimistic.threadId ?? optimistic.localId } : null);
    if (!thread) return null;
    const updates = id === loadedId() ? settledTasks() : undefined;
    const current = updates ? { ...thread, subtasks: thread.subtasks.map(task => updates.get(task.id) ?? task) } : thread;
    const recorded = snapshot?.id === id ? snapshot?.reportedModels : undefined;
    const shown = present(recorded && !current.reportedModels ? { ...current, reportedModels: recorded } : current);
    // A live summary can reach the thread before it has a title or a project name; the pending first
    // message knows both, so the page never shows a blank title or no project. A thread without a title
    // of its own is named by its first prompt, read from the records already loaded (nothing is fetched).
    const own = hasOwnTitle(shown.title, shown.id);
    const prompt = own ? "" : optimistic?.text ?? openPrompt();
    const display = own ? shown.title : threadDisplayTitle({ id: shown.id, firstPrompt: prompt });
    const fromPrompt = !own && namedByPrompt({ id: shown.id, firstPrompt: prompt });
    const named = display === shown.title ? shown : { ...shown, title: display, ...(fromPrompt && { promptTitled: true as const }) };
    if (!optimistic) return named;
    const { location } = optimistic.summary;
    return {
      ...named,
      location: { ...shown.location, project: shown.location.project || projectLabel(location, registeredProjects()) },
    };
  });
  // The sidebar row of the open thread reads the same name as its breadcrumb. Nothing is read for a thread with a title.
  openTitle.set({ of: (thread) => thread.id === selectedId() ? openPrompt() || undefined : undefined });
  onScreen.set({ is: (id) => id === selectedId() && view() === "thread" });
  /** Read positions this client signed, by thread: the next edit must go past them (one edit per new result). */
  const readSent = new Map<ThreadId, ReadPosition>();
  /** The account's read position when the open thread was opened: 已读至此 stays there while the person reads on, even
   * after their reading moves the position itself. */
  const readAtOpen = signal<ReadPosition | undefined>(undefined);
  let readAtOpenFor: ThreadId | null = null;
  effect(() => {
    const id = selectedId();
    const thread = summary();
    if (!id || thread?.id !== id) return;
    if (readAtOpenFor !== id || (untracked(readAtOpen) === undefined && !readSent.has(id) && thread.readUpTo)) {
      readAtOpenFor = id;
      readAtOpen.set(thread.readUpTo);
    }
  });
  const readThroughItem = computed(() => {
    const position = markerPosition(readAtOpen(), summary()?.resultAt);
    if (!position || loadedId() !== selectedId()) return undefined;
    return windowState().records.findLast(({ position: item, tentative }) =>
      !tentative && item.epoch === position.epoch && item.seq === position.seq)?.item.id;
  });
  const statusRevision = signal(0);
  const status = computed(() => {
    statusRevision(); // Thread events include changes to the activity inventory.
    limits.snapshot();
    const activity = source.status?.() ?? EMPTY_STATUS;
    limits.now();
    const now = limits.source.now();
    const quota = projectQuotaStatus(usageQuota(usageConsent.machinesForUsage(), connection(), {
      machineId: null, runtime: null,
    }, now, true), now);
    const enabled = (id: string, runtime: string) => !machines().find(m => m.id === id)?.machineSettings?.runtimePreferences?.disabled.includes(runtimeByLabel(runtime)?.id ?? "");
    const usageAllowed = (runtime: string) => {
      const id = runtimeByLabel(runtime)?.id;
      return id ? usageConsent.isRuntimeAllowed(id) : usageConsent.canReadUsage();
    };
    return {
      running: activity.running.filter(row => enabled(row.machineId, row.runtime)),
      waiting: activity.waiting.filter(row => enabled(row.machineId, row.runtime)),
      accounts: (quota.length ? quota : activity.accounts).filter(row => usageAllowed(row.runtime) && row.machines.some(id => enabled(id, row.runtime))),
    };
  });
  const openThreadTab = (id: ThreadId, itemId?: string) => {
    if (!selectedId()) return;
    view.set("thread");
    split.open({ kind: "thread", id }, itemId);
  };
  const openSubtaskTab = async (parentId: ThreadId, itemId: string, expectedChild?: ThreadId,
    present: (child: ThreadId) => void = openThreadTab) => {
    const request = split.beginNavigation();
    const owner = split.owner();
    const currentView = view();
    const openedGeneration = generation;
    if (!owner || !source.resolveSubtaskThread) return;
    const current = () => split.isCurrentNavigation(request) && owner === split.owner() &&
      currentView === view() && openedGeneration === generation;
    const unavailable = "子会话暂不可用，请在同步完成后重试。";
    try {
      const child = await source.resolveSubtaskThread(parentId, itemId, { hydrate: true });
      if (!current()) return;
      if (child && (!expectedChild || child === expectedChild)) {
        if (heldNotice() === unavailable) heldNotice.set(null);
        present(child);
      } else {
        heldNotice.set(unavailable);
      }
    } catch {
      if (current()) heldNotice.set(unavailable);
    }
  };
  /** Shows a subagent's own transcript in the right panel. An unknown item opens nothing, and only the
   * main thread's store has a panel to open it in (a child shown on the right does not). */
  const openSubagent = (itemId: string) => {
    const thread = selectedId();
    if (!thread || split.owner() !== thread || loadedId() !== thread || !subagent(itemId)) return;
    view.set("thread");
    split.open({ kind: "subagent", threadId: thread, item: itemId });
  };
  const subagentThread = (itemId: string) => {
    const parent = summary();
    if (parent && settled() && parent.id === loadedId() && parent.id === selectedId()) {
      return codexChildThread(parent, itemId, threads());
    }
  };
  const openSubtaskLink = (url: string, present?: (child: ThreadId) => void) => {
    const child = /^bosun:\/\/thread\/([\w-]+)\/ref\/[A-Za-z0-9_-]{1,96}$/.exec(url)?.[1];
    if (!child) return;
    for (const parent of [summary(), ...threads()]) {
      const task = parent?.subtasks.find((task) => task.childThreadId === child);
      if (parent && task) return openSubtaskTab(parent.id, task.id, child, present);
    }
  };
  /** The pill above the composer: null while idle, or when the source states no start time. */
  const runProgress = computed(() => generating()
    ? progressView(published(), summary()?.subtasks ?? [], !mobile) : null);
  // When the open thread's active run last showed something new, for the line that says it has been quiet (data/quiet-run.ts).
  // Live updates count from when they arrived (a new or changed record the timeline shows, streamed text or thinking, a changed
  // subagent); a thread opened mid-run starts from the record times it loads. All are wall-clock times read when they happen,
  // never a timer that adds up, so time asleep or in the background is counted.
  const progressMark = signal<{ thread: ThreadId; run: string; at: number } | null>(null);
  const markProgress = (thread: ThreadId, throttleMs = 0) => {
    const run = activeRun();
    if (!run || thread !== selectedId() || thread !== loadedId()) return;
    const now = Date.now();
    if (throttleMs > 0) {
      const prev = untracked(progressMark);
      if (prev && prev.thread === thread && prev.run === run && now - prev.at < throttleMs) return;
    }
    progressMark.set({ thread, run, at: now });
  };
  /** Since when the active run has shown nothing new, or null while no run is active or it waits on something with a surface
   * of its own: the person (an approval, question, plan review or secret), a usage limit, or a lost connection (nothing can
   * arrive then). A subtask or subagent still at work counts as progress by its own latest change. */
  const quietRunSince = computed((): number | null => {
    const run = activeRun();
    const thread = loadedId();
    if (!run || !thread || thread !== selectedId() || !settled() || connection() !== "connected") return null;
    const snapshot = summary();
    // Progress published for another run (or one that ended) says nothing about this one.
    const shown = published();
    const progress = shown && shown.endedAt === undefined && (!shown.runId || shown.runId === run) ? shown : null;
    if ((snapshot?.waiting.length ?? 0) > 0 || progress?.waiting || limits.gated()) return null;
    const tasks = snapshot?.subtasks ?? [];
    // The subtasks still in flight: with a turn start no update reaches, `subtaskItem` keeps only those.
    const live = tasks.flatMap((task) => subtaskItem(task, Number.POSITIVE_INFINITY) ?? []);
    if (live.some((task) => task.state === "waiting")) return null;
    const now = Date.now();
    // Nothing before the run started counts. Without a published start, the run counts from when this client first saw it.
    const seen = runSeen();
    const start = lastProgressAt([progress?.startedAt], now) ?? (seen?.thread === thread && seen.run === run ? seen.at : null);
    if (start === null) return null;
    const mark = progressMark();
    const children = [
      ...tasks.map((task) => task.updatedAt),
      ...live.map((task) => task.childThreadId ? threads().find((t) => t.id === task.childThreadId)?.updatedAt : undefined),
    ];
    const own = [...(progress?.subagents ?? []), ...(progress?.background ?? [])]
      .flatMap((item) => [item.spawnedAt, item.startedAt, item.endedAt]);
    return lastProgressAt([
      start, ...windowState().records.map((record) => record.ts), ...children, ...own,
      mark?.thread === thread && mark.run === run ? mark.at : undefined,
    ], now);
  });
  const readOnlyChild = computed(() => readOnlyChildOf(source, summary()));
  const readOnly = computed(() => threadReadOnly(source, summary()));
  /** Reassign, give-up and the two actions at a pause (§8.8, §8.1b, §5.7). */
  const paused = createPausedStore({
    source, threads, summary, selectedId, machines, connection, readOnly, imported: thread => isImported(thread),
    projects: () => registeredProjects(),
    pause: thread => limits.snapshot().threads[thread] ?? null,
    queuedCount: () => queued().length,
    working: () => working(),
    send: async (_thread, text) => send(text, false),
  });
  /** Approval and plan decisions in a delegated child use the child's own signed, once-only request. */
  const approvalReadOnly = computed(() => approvalReadOnlyOf(source, summary()));
  /** §8.3 also allows a signed answer to the child's exact question. The composer stays read-only. */
  const questionReadOnly = computed(() => readOnly() && (approvalReadOnly() || !source.commandActions?.answer));
  const canConfirmPullRequest = (thread: ThreadId, ref: PullRequestRef, expectedHeadSha: string) => {
    const pr = pullRequest(ref);
    return !readOnly() && thread === selectedId() && connection() === "connected" && !!pr &&
      (!pr.snapshot || source.canMergeLivePullRequests === true) && canMergePullRequest(pr, expectedHeadSha);
  };
  const resumeBinding = computed(() => {
    const header = summary()?.imported;
    return header ? resolveImportedResume(header) : null;
  });
  const currentIncomingFocus = (focus: IncomingTaskFocus) => {
    if (readOnly() || loadedId() !== focus.parentThread || selectedId() !== focus.parentThread ||
        summary()?.location.machineId !== focus.source) return false;
    const current = items().find(row => row.id === focus.itemId);
    return current?.kind === "subtask" && current.state === "pending_policy" &&
      current.task === focus.task && current.attempt === focus.attempt && current.machineId === focus.target;
  };
  const incomingFocusValid = () => {
    const focus = incomingFocus();
    return !focus || (currentIncomingFocus(focus) && source.incomingTasks?.focusReady?.(focus) !== false);
  };
  const openMachines = () => batch(() => {
    incomingFocus.set(null);
    view.set("machines");
  });
  const focusIncomingTask = (item: SubtaskItem): boolean => {
    const parent = summary();
    const { task, attempt, machineId: target } = item;
    if (!incomingTasks || view() !== "thread" || !parent ||
        !task || !attempt || !target || !parent.location.machineId) return false;
    const focus = { parentThread: parent.id, source: parent.location.machineId, target, task, attempt, itemId: item.id };
    if (!currentIncomingFocus(focus)) return false;
    incomingFocus.set(focus);
    return true;
  };
  const openIncomingTask = (item: SubtaskItem) => batch(() => {
    if (focusIncomingTask(item)) view.set("machines");
  });
  const machine = (id: MachineId) => allMachines().find((m) => m.id === id) ?? null;
  const serverThreadId = computed(() => {
    const thread = summary();
    return thread && thread.id === selectedId() && thread.id === loadedId() && settled() && view() === "thread"
      ? thread.id : undefined;
  });
  const serverMachineId = computed(() => serverThreadId() ? summary()?.location.machineId : undefined);
  const serverTarget = computed<DevelopmentPortTarget | undefined>(() => {
    const threadId = serverThreadId();
    const machineId = serverMachineId();
    return threadId && machineId ? { threadId, machineId } : undefined;
  });
  const serverWriterOnline = computed(() => {
    const id = serverMachineId();
    return id ? machine(id)?.online : undefined;
  });
  const liveServerSnapshot = signal<VerifiedServerSnapshot | undefined>(undefined);
  const developmentPorts = source.developmentPorts;
  let unwatchServers: (() => void) | undefined;
  // The window's main thread owns discovery. A split-pane thread cannot replace that selection.
  if (!directory && developmentPorts) effect(() => {
    const target = serverTarget();
    if (disposed || !target || readOnly() || connection() !== "connected" || serverWriterOnline() !== true) return;
    const unwatch = developmentPorts.watch(target, liveServerSnapshot.set);
    const stop = () => {
      if (unwatchServers !== stop) return;
      unwatchServers = undefined;
      unwatch();
      liveServerSnapshot.set(undefined);
    };
    unwatchServers = stop;
    return stop;
  });
  const serverSnapshot = computed(() => {
    const target = serverTarget();
    if (!target) return undefined;
    if (developmentPorts && (readOnly() || connection() !== "connected" || serverWriterOnline() !== true)) return undefined;
    const snapshot = developmentPorts ? liveServerSnapshot() : source.serverSnapshot?.(target.threadId);
    return snapshot?.threadId === target.threadId && snapshot.machineId === target.machineId ? snapshot : undefined;
  });
  const serverDiscovery = (now: number) => {
    const target = serverTarget();
    return target && classifyServers(serverSnapshot(), { ...target, online: serverWriterOnline() }, connection(), now);
  };
  /** Who decided, as a name: this device, a machine of the account, or "策略"; a raw device id is never shown. */
  const deviceLabel = (id: string) =>
    id === "policy" ? "策略" : source.deviceLabel?.(id) ?? (machine(id) ? machineName(machine(id), id) : /^dev_/.test(id) ? "另一台设备" : id);
  /** A machine as a person reads it: the name the inventory gives, else 另一台机器; never its id. */
  const unlisted: MachineId[] = [];
  /** A machine as a person reads it. `id` is a machine id, or the name a source wrote where it had no id (a fixture, an import, an
   * older record): a name stays as written, only a generated id is replaced by the machine's name or by 另一台机器. */
  const machineLabel = (id: MachineId) => {
    const known = machine(id);
    if (known) return machineName(known, id);
    if (!isOpaqueId(id)) return id;
    // A machine the directory does not list (removed, or not heard of yet) is told apart from the unnamed ones that it does list.
    let place = unlisted.indexOf(id);
    if (place < 0) place = unlisted.push(id) - 1;
    return unnamedLabel(allMachines().filter(m => m.unnamed).length + place + 1);
  };
  const terminalAvailable = computed(() => {
    const thread = summary();
    const host = thread && machine(thread.location.machineId);
    return !!source.terminalTransport && (machineSupportsTerminal(host) || host?.terminalInventoryPending === true);
  });
  const terminalEntry = computed(() => {
    const location = summary()?.location;
    return !readOnly() && (terminalAvailable() || !!(source.terminalTransport && location?.projectId && machine(location.machineId)));
  });
  const terminal = computed((): TerminalTabs | undefined => {
    const thread = summary();
    const transport = source.terminalTransport;
    if (!thread || !transport || disposed) return undefined;
    const existing = terminals.get(thread.id);
    if (existing) {
      terminals.delete(thread.id);
      terminals.set(thread.id, existing);
      return existing;
    }
    if (!terminalAvailable()) return undefined;
    const machineId = thread.location.machineId;
    const limiter = terminalLimiters.get(machineId) ?? createTerminalRateLimiter();
    terminalLimiters.set(machineId, limiter);
    const created = createTerminalTabs({
      threadId: thread.id, transport, machine: () => machine(machineId) ?? undefined, connection, limiter,
      onWorktreeAccess: (refused) => noteAccess(thread.id, refused),
    });
    terminals.set(thread.id, created);
    pruneTerminals(thread.id);
    return created;
  });
  /** The project tree's threads. A subtask's thread is not one of them while its parent's row carries it (the nested 子任务
   * row, the parent's dot): it is listed on its own only when its parent is not in this list (archived, filtered out by the
   * search, not loaded) or does not verifiably point at it (data/thread-tree). */
  const visibleThreads = computed(() => {
    const q = search().trim().toLowerCase();
    const rows = threads().filter((t) => !t.relationshipHeader?.codexChild);
    return topLevelThreads(q ? rows.filter((t) => (includeArchived() || !t.archived) && t.title.toLowerCase().includes(q)) : rows.filter((t) => !t.archived));
  });
  /** Archived threads leave the project tree and wait in the sidebar's 已归档 section, newest first. */
  const workspaceSharing = directory?.workspaceSharing ?? computed(() => sharingIndex(threads()));
  const threadById = computed(() => {
    const map = new Map<ThreadId, ThreadSummary>();
    for (const t of threads()) map.set(t.id, t);
    return map;
  });
  const archivedThreads = computed(() => threads().filter((t) => t.archived && !t.relationshipHeader?.codexChild)
    .sort((a, b) => sortTime(b) - sortTime(a)));
  const archivedOpen = signal(false);
  const canArchive = () => !!source.setThreadArchived;
  /** Deletion is offered per thread: only when the source has the port, the thread's writer machine advertises
   * `threadDeletion: true` in its signed inventory, and the account service advertised `threadDelete` (when the source
   * has one). A thread whose writer was revoked has nobody to sign for it, so it has no entry either. */
  const canDelete = (id: ThreadId): boolean => {
    if (!source.deleteThread || source.accountThreadDeletion?.() === false) return false;
    const thread = threadById().get(id);
    if (!thread || thread.writerRevoked) return false;
    return machines().find((machine) => machine.id === thread.location.machineId)?.threadDeletion === true;
  };
  /** The controls a subtask offers (停止, 取消, 重新打开) in its parent thread: only for the exact current attempt, on a thread
   * that is writable (not imported, not revoked, not a read-only source), whose writer advertises `taskOrchestrationV1: true`
   * and is reachable, while the connection is up, and only where the source has the signed ports. */
  const subtaskControlsFor = (parent: ThreadId, subtask: Parameters<typeof pressKey>[0] & { task?: string | undefined }): SubtaskControl[] => {
    const thread = threadById().get(parent) ?? (summary()?.id === parent ? summary() : undefined);
    if (!thread) return [];
    const writer = machines().find((m) => m.id === thread.location.machineId);
    return subtaskControls({
      state: subtask.state, task: subtask.task, attempt: subtask.attempt, breaker: subtask.breaker,
      port: !!source.subtaskCommands,
      capable: writer?.taskOrchestrationV1 === true && (writer.online || writer.presenceUnknown === true),
      writable: !source.readOnly && !thread.writerRevoked && !isImported(thread) && (parent !== selectedId() || !readOnly()),
      connected: connection() === "connected",
    });
  };
  /** Whether the 任务 view may decide a child's approval of this parent's task: the source has the signed approval ports, the
   * parent thread takes commands, the connection is up and the 任务 view is the one shown. The in-thread card's own gate is
   * `withCard`; this is the same check for a parent that is not the open thread. */
  const taskBoardApprovalReady = (parent: ThreadId): boolean => {
    const thread = threadById().get(parent);
    return !!thread && !!source.subtaskApproval && !!source.decideSubtaskApproval && !threadReadOnly(source, thread) &&
      connection() === "connected" && view() === "tasks";
  };
  /** The 任务 view's decision on a child's approval: the card's signed command (`source.decideSubtaskApproval`, scope once),
   * for the parent's current verified record of that task and attempt. A press that was gated is not a decision. */
  const decideTaskBoardApproval = async (parent: ThreadId, itemId: string, approval: SubtaskApproval, decision: "approve_once" | "decline") => {
    const subtask = threadById().get(parent)?.subtasks.find((t) => t.id === itemId);
    if (!taskBoardApprovalReady(parent) || approval.kind !== "approval_request" ||
        subtask?.state !== "waiting_approval" || subtask.attempt !== approval.attempt) {
      throw Object.assign(new Error("not_sent"), { code: "not_sent" });
    }
    await source.decideSubtaskApproval!(parent, itemId, approval, decision);
  };
  /** What a press on one subtask's control did, while the subtask is still the attempt and state it was pressed for. */
  const subtaskPresses = signal<ReadonlyMap<string, PressEntry>>(new Map());
  const pressId = (parent: ThreadId, item: string) => JSON.stringify([parent, item]);
  const subtaskPress = (parent: ThreadId, subtask: Parameters<typeof pressKey>[0] & { id: string }): PressEntry | undefined =>
    livePress(subtaskPresses().get(pressId(parent, subtask.id)), subtask);
  const setSubtaskPress = (parent: ThreadId, item: string, entry: PressEntry | null) => subtaskPresses.update((current) => {
    const next = new Map(current);
    if (entry) next.set(pressId(parent, item), entry); else next.delete(pressId(parent, item));
    return next;
  });
  /** Signs the command, once at a time per subtask. Nothing about the card changes here: it changes when the writer's verified
   * task record does. An applied answer keeps the control held (正在停止…) until it does; a refusal says why, in words. */
  const runSubtaskControl = async (parent: ThreadId, subtask: Parameters<typeof pressKey>[0] & { id: string; task?: string | undefined }, action: TaskAction): Promise<void> => {
    const ports = source.subtaskCommands;
    const control = subtaskControlsFor(parent, subtask).find((entry) => entry.action === action);
    const { task, attempt, breaker } = subtask as { task?: string; attempt?: string; breaker?: { chain: string } };
    if (!ports || !control || !task || !attempt) return;
    const held = subtaskPress(parent, subtask);
    if (held?.phase === "busy" || held?.phase === "applied") return;
    const key = pressKey(subtask);
    setSubtaskPress(parent, subtask.id, { key, phase: "busy", action });
    let outcome: TaskCommandOutcome;
    try {
      outcome = action === "reopen"
        ? await ports.reopen(parent, { item: subtask.id, task, attempt, chain: breaker?.chain ?? "" })
        : await ports.cancel(parent, { item: subtask.id, task, attempt });
    } catch {
      // A port that throws after signing may have delivered: uncertain, never success.
      outcome = { kind: "unknown" };
    }
    // A late answer for a1 must not overwrite what a2's card holds: it only settles the press it was made for.
    if (disposed || subtaskPresses().get(pressId(parent, subtask.id))?.key !== key) return;
    setSubtaskPress(parent, subtask.id, outcome.kind === "applied"
      ? { key, phase: "applied", action }
      : { key, phase: "failed", action, message: taskCommandMessage(action, outcome.kind), retry: canRetryTaskCommand(outcome.kind) });
    if (outcome.kind === "applied") {
      // The card moves when the verified record does. If it has not, say so and give the control back, never hold it forever.
      setTimeout(() => {
        const entry = subtaskPresses().get(pressId(parent, subtask.id));
        if (!disposed && entry?.key === key && entry.phase === "applied") {
          setSubtaskPress(parent, subtask.id, { key, phase: "failed", action, message: taskCommandUnconfirmed, retry: true });
        }
      }, TASK_PRESS_SETTLE_MS);
    }
  };
  /**
   * 取消 on a paused card and each member of a limit group's 停止全部 (§5.7, §8.1a). A source with the signed card commands
   * offers the card's own control under the card's own gate (exact current attempt, writable thread, capable and reachable
   * writer, live connection) and sends it the card's way, so a refusal is the card's message. A source without them (the fake)
   * keeps its limit source's cancel, when it has one. `undefined`: nothing this card could send, so nothing is drawn.
   */
  const limitCancel = (parent: ThreadId, subtask: Parameters<typeof pressKey>[0] & { id: string; task?: string | undefined }):
    { control: SubtaskControl; press: () => Promise<void> } | undefined => {
    if (subtask.state !== "running" && subtask.state !== "paused") return undefined;
    if (source.subtaskCommands) {
      const control = subtaskControlsFor(parent, subtask).find((entry) => entry.action === "stop" || entry.action === "cancel");
      return control && { control, press: () => runSubtaskControl(parent, subtask, control.action) };
    }
    if (!limits.source.canCancelAttempt) return undefined;
    const action = subtask.state === "running" ? "stop" : "cancel";
    return { control: { action, label: taskActionLabels[action] }, press: () => limits.cancel(parent, subtask.id) };
  };
  /** Why the last 取消 or 停止 of a limit card or group row did not go through, in the card's words; `undefined` when it did. */
  const limitCancelRefusal = (parent: ThreadId, subtask: Parameters<typeof pressKey>[0] & { id: string }): string | undefined => {
    const press = subtaskPress(parent, subtask);
    if (press?.phase === "failed") return press.message;
    const failure = limits.failures()[subtask.id];
    return failure === undefined ? undefined : `没有发出：${failure}`;
  };
  /** The parent's verified summary row of one subtask card: the task's current card, with the writer's retry offer if any. */
  const subtaskRow = (parent: ThreadId, item: string): SubtaskSummary | undefined => {
    const thread = threads().find((t) => t.id === parent) ?? (summary()?.id === parent ? summary() : undefined);
    return thread?.subtasks.find((t) => t.id === item);
  };
  /** 重试 for one subtask (§8.8), with the offer it would sign: the same gates as the other controls, a parent writer that
   * advertises `taskUserRetry: true` and is reachable, and a card that is the task's current attempt and carries a valid offer. */
  const subtaskRetryFor = (parent: ThreadId, subtask: SubtaskCardRef): (RetryControl & { retry: SubtaskRetryView }) | undefined => {
    const thread = threads().find((t) => t.id === parent) ?? (summary()?.id === parent ? summary() : undefined);
    if (!thread) return undefined;
    const writer = machines().find((m) => m.id === thread.location.machineId);
    const row = thread.subtasks.find((t) => t.id === subtask.id);
    const control = subtaskRetryControl({
      parent, state: subtask.state, task: subtask.task, attempt: subtask.attempt, breaker: subtask.breaker, retry: row?.retry,
      current: !!row && row.attempt === subtask.attempt && row.state === subtask.state &&
        !thread.subtasks.some(other => other.task === row.task && newerSubtaskAttempt(other, row)),
      port: !!source.subtaskCommands?.retry,
      capable: writer?.taskUserRetry === true && (writer.online || writer.presenceUnknown === true),
      writable: !source.readOnly && !thread.writerRevoked && !isImported(thread) && (parent !== selectedId() || !readOnly()),
      connected: connection() === "connected",
      resultQueued: row?.resultDelivery === "queued",
    });
    return control && row?.retry ? { ...control, retry: row.retry } : undefined;
  };
  /** What a confirmed retry did, while the card still shows the attempt, state and offer it was confirmed for. */
  const retryPresses = signal<ReadonlyMap<string, RetryPress>>(new Map());
  const subtaskRetryPress = (parent: ThreadId, subtask: SubtaskCardRef): RetryPress | undefined => {
    const entry = retryPresses().get(pressId(parent, subtask.id));
    return entry && entry.key === retryPressKey(subtask, subtaskRow(parent, subtask.id)?.retry) ? entry : undefined;
  };
  const setRetryPress = (parent: ThreadId, item: string, entry: RetryPress | null) => retryPresses.update((current) => {
    const next = new Map(current);
    if (entry) next.set(pressId(parent, item), entry); else next.delete(pressId(parent, item));
    return next;
  });
  /** The one retry confirmation of the window: the card that asked for it may scroll away or unmount. */
  const taskRetryRequest = signal<{ parent: ThreadId; item: string; attempt: string; digest: string; mode: PermissionMode; selection: ThreadId | null } | null>(null);
  effect(() => {
    const request = taskRetryRequest();
    if (request && request.selection !== selectedId()) taskRetryRequest.set(null);
  });
  const requestSubtaskRetry = (parent: ThreadId, subtask: SubtaskCardRef) => {
    if (taskRetryRequest()) return;
    const control = subtaskRetryFor(parent, subtask);
    const held = subtaskRetryPress(parent, subtask);
    if (!control || control.disabled || !subtask.attempt || held?.phase === "busy" || held?.phase === "applied") return;
    taskRetryRequest.set({ parent, item: subtask.id, attempt: subtask.attempt, digest: control.retry.digest, mode: control.retry.mode, selection: selectedId() });
  };
  /** What the open confirmation says, from the offer it was opened for. `changed` once the card no longer carries that offer
   * (a new attempt, a new action, no retry left): the dialog then says so and sends nothing. */
  const taskRetryConfirmation = (): { kind: "ready"; confirmation: RetryConfirmation } | { kind: "changed" } | null => {
    const request = taskRetryRequest();
    if (!request) return null;
    const row = subtaskRow(request.parent, request.item);
    const control = row ? subtaskRetryFor(request.parent, row) : undefined;
    if (!row || !control || control.disabled || row.attempt !== request.attempt || control.retry.digest !== request.digest ||
        control.retry.mode !== request.mode || selectedId() !== request.selection) return { kind: "changed" };
    const { action } = control.retry;
    // The ended attempt's worktree, from its own thread.
    const earlier = threads().find(thread => thread.id === row.childThreadId)?.workspace;
    return { kind: "ready", confirmation: retryConfirmation({
      ...(earlier && { earlier }), ...(control.retry.reason !== undefined && { reason: control.retry.reason }),
      retry: control.retry, machine: machineName(machine(action.target), action.target),
      project: registeredProjects().find(project => project.machineId === action.target && project.id === action.project)?.name.trim() ||
        "未命名项目",
      runtime: Object.hasOwn(runtimeNames, action.runtime) ? runtimeNames[action.runtime as keyof typeof runtimeNames] : action.runtime,
    }) };
  };
  /** Signs the confirmed retry, once at a time per card, with a new command id every time. Nothing about the card changes here:
   * after an accepted retry the new attempt appears when the writer's verified record does; a refusal says why, on the card. */
  const confirmSubtaskRetry = async (): Promise<void> => {
    const request = taskRetryRequest();
    const port = source.subtaskCommands?.retry;
    if (!request || !port) return;
    taskRetryRequest.set(null);
    const row = subtaskRow(request.parent, request.item);
    const control = row ? subtaskRetryFor(request.parent, row) : undefined;
    if (!row || !control || control.disabled || !row.task || row.attempt !== request.attempt || control.retry.digest !== request.digest ||
        control.retry.mode !== request.mode || selectedId() !== request.selection) return;
    const held = subtaskRetryPress(request.parent, row);
    if (held?.phase === "busy" || held?.phase === "applied") return;
    const { parent, item } = request;
    const key = retryPressKey(row, control.retry);
    setRetryPress(parent, item, { key, phase: "busy" });
    let outcome: TaskRetryOutcome;
    try {
      outcome = await port(parent, { item, task: row.task, attempt: request.attempt, action: request.digest, mode: request.mode });
    } catch {
      // A port that throws after signing may have delivered: uncertain, never success.
      outcome = { kind: "unknown" };
    }
    if (disposed || retryPresses().get(pressId(parent, item))?.key !== key) return;
    setRetryPress(parent, item, outcome.kind === "applied"
      ? { key, phase: "applied" }
      : { key, phase: "failed", message: taskRetryMessage(outcome.kind), again: canRetryAgain(outcome.kind) });
  };
  /** Threads with a signed edit in flight, and the last failure of a thread's menu. */
  const threadBusy = signal<ReadonlySet<ThreadId>>(new Set());
  const threadFailure = signal<ReadonlyMap<ThreadId, string>>(new Map());
  const setFailure = (id: ThreadId, message: string | null) => threadFailure.update((current) => {
    const next = new Map(current);
    if (message) next.set(id, message); else next.delete(id);
    return next;
  });
  const threadBusyCounts = new Map<ThreadId, number>();
  const holdThread = (id: ThreadId, held: boolean) => {
    const nextCount = (threadBusyCounts.get(id) ?? 0) + (held ? 1 : -1);
    if (nextCount > 0) {
      threadBusyCounts.set(id, nextCount);
      if (!threadBusy().has(id)) threadBusy.update((current) => new Set(current).add(id));
    } else {
      threadBusyCounts.delete(id);
      if (threadBusy().has(id)) {
        threadBusy.update((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    }
  };
  /** Signed archive edits the relay has not returned yet (thread -> requested value). The edit is durable in the outbox
   * once `setThreadArchived` resolves, but the thread only changes when the relay echoes it, so the row says so. */
  const archivePending = signal<ReadonlyMap<ThreadId, boolean>>(new Map());
  const setPending = (id: ThreadId, target: boolean | null) => archivePending.update((current) => {
    const next = new Map(current);
    if (target === null) next.delete(id); else next.set(id, target);
    return next;
  });
  /** The requested value of a thread's archive edit while it still waits for the relay, else undefined. */
  const archiveWaitingFor = (id: ThreadId): boolean | undefined => {
    const target = archivePending().get(id);
    return archiveWaiting({ pending: target, current: threadById().get(id)?.archived }) ? target : undefined;
  };
  const settledArchives = () => {
    const map = threadById();
    for (const [id, target] of archivePending()) {
      if ((map.get(id)?.archived ?? false) === target) batch(() => { setPending(id, null); setFailure(id, null); });
    }
  };
  /** Archive or unarchive, once at a time per thread; resolves true when the signed edit was queued. */
  const setArchived = async (id: ThreadId, archived: boolean): Promise<boolean> => {
    const write = source.setThreadArchived;
    const current = threadById().get(id)?.archived;
    if (!write || !shouldSendArchive({ current, target: archived, busy: threadBusy().has(id), pending: archiveWaitingFor(id) })) return false;
    batch(() => { holdThread(id, true); setFailure(id, null); });
    try {
      await write.call(source, id, archived);
      setPending(id, archived);
      setTimeout(() => {
        if (!disposed && archiveWaitingFor(id) === archived) setFailure(id, ARCHIVE_SLOW);
      }, ARCHIVE_ECHO_TIMEOUT_MS);
      return true;
    } catch (error) {
      setFailure(id, threadActionFailure(error));
      return false;
    } finally {
      holdThread(id, false);
    }
  };
  /** Pin and rename are the same signed edit as archive (§6), offered on a thread that can take one: not on a read-only
   * source or a thread whose writer was revoked (nobody may publish its metadata), and a title not on imported history,
   * which keeps its original name. */
  const editable = (id: ThreadId) => {
    const thread = threadById().get(id);
    return thread && !source.readOnly && !thread.writerRevoked ? thread : undefined;
  };
  const canPin = (id: ThreadId) => !!source.setThreadPinned && !!editable(id);
  const canRename = (id: ThreadId) => {
    const thread = source.setThreadTitle && editable(id);
    return !!thread && !isImported(thread);
  };
  const canTicket = (id: ThreadId) => {
    const thread = source.setThreadTicket && editable(id);
    return !!thread && !isImported(thread);
  };
  const canWorkStatus = (id: ThreadId) => {
    const thread = source.setThreadWorkStatus && editable(id);
    return !!thread && !isImported(thread);
  };
  const setEdit = (id: ThreadId, edit: PendingMetaEdit, keep: boolean) => pendingEdits.update((current) => {
    const next = new Map(current);
    const merged = { ...current.get(id) };
    for (const key of Object.keys(edit) as (keyof PendingMetaEdit)[]) {
      if (keep) Object.assign(merged, { [key]: edit[key] });
      else if (merged[key] === edit[key]) delete merged[key];
    }
    if (Object.keys(merged).length) next.set(id, merged); else next.delete(id);
    return next;
  });
  /** An edit is settled once the verified metadata shows the value it asked for. */
  const settledEdits = (targetId?: ThreadId) => {
    for (const [id, edit] of pendingEdits()) {
      if (targetId !== undefined && id !== targetId) continue;
      const verified = metadata().get(id);
      if (edit.pinned !== undefined && verified?.pinned === edit.pinned) setEdit(id, { pinned: edit.pinned }, false);
      if (edit.title !== undefined && verified?.title === edit.title) setEdit(id, { title: edit.title }, false);
      if (edit.ticket !== undefined && verified?.ticket === edit.ticket) setEdit(id, { ticket: edit.ticket }, false);
      if (edit.workStatus !== undefined && verified?.workStatus === edit.workStatus) setEdit(id, { workStatus: edit.workStatus }, false);
    }
  };
  /** Shows the edit at once and signs it; a refusal takes it back and says why in the menu. Resolves true when queued. */
  const signEdit = async (id: ThreadId, edit: PendingMetaEdit, send: () => Promise<void>): Promise<boolean> => {
    batch(() => { holdThread(id, true); setFailure(id, null); setEdit(id, edit, true); });
    try {
      await send();
      setTimeout(() => {
        const left = pendingEdits().get(id);
        if (!disposed && left && Object.entries(edit).every(([key, value]) => left[key as keyof typeof left] === value)) setFailure(id, ARCHIVE_SLOW);
      }, ARCHIVE_ECHO_TIMEOUT_MS);
      return true;
    } catch (error) {
      batch(() => { setEdit(id, edit, false); setFailure(id, threadActionFailure(error)); });
      return false;
    } finally {
      holdThread(id, false);
    }
  };
  /** Pin or unpin, once at a time per thread. */
  const setPinned = (id: ThreadId, pinned: boolean): Promise<boolean> => {
    const write = source.setThreadPinned;
    const current = threads().find((t) => t.id === id)?.pinned;
    if (!write || !canPin(id) || !shouldSendPin({ current, target: pinned, busy: threadBusy().has(id) })) return Promise.resolve(false);
    return signEdit(id, { pinned }, () => write.call(source, id, pinned));
  };
  /** Set or clear a thread's ticket key (§6 `ticket`). */
  const setTicket = async (id: ThreadId, raw: string | null): Promise<string | null> => {
    const write = source.setThreadTicket;
    const thread = threads().find((t) => t.id === id);
    if (!write || !thread || !canTicket(id)) return threadActionFailure(null);
    if (threadBusy().has(id)) return null;
    const parsed = raw === null ? { ok: true as const, ticket: null } : ticketEdit(raw);
    if (!parsed.ok) return parsed.reason === "too_long" ? "Ticket 编号最多 64 个字" : "Ticket 编号不能包含控制字符";
    if ((thread.ticket ?? null) === parsed.ticket && !(parsed.ticket === null && thread.ticket === undefined && threadTicket(thread) !== null)) {
      return null;
    }
    const queued = await signEdit(id, { ticket: parsed.ticket }, () => write.call(source, id, parsed.ticket));
    return queued ? null : threadFailure().get(id) ?? threadActionFailure(null);
  };
  /** Set or clear a thread's workflow status (§6 `workStatus`). */
  const setWorkStatus = async (id: ThreadId, status: WorkStatus | null): Promise<boolean> => {
    const wasRetained = retainedReview().has(id);
    if (status !== "review" && wasRetained) {
      retainedReview.update((set) => {
        const next = new Set(set);
        next.delete(id);
        return next;
      });
    }
    const write = source.setThreadWorkStatus;
    const current = threads().find((t) => t.id === id)?.workStatus;
    if (!write || !canWorkStatus(id)) {
      if (status === "review") retainedReview.update((set) => new Set(set).add(id));
      return status === null && wasRetained;
    }
    if (!shouldSendWorkStatus({ current, target: status, busy: threadBusy().has(id) })) {
      // Clearing local retainedReview when no persisted workStatus was written is still a complete action.
      return status === null && wasRetained && !threadBusy().has(id);
    }
    return signEdit(id, { workStatus: status }, () => write.call(source, id, status));
  };
  /** Mark a task completed and archive it out of the active sidebar list in one step. */
  const completeThread = async (id: ThreadId): Promise<boolean> => {
    const hadRetained = retainedReview().has(id);
    if (hadRetained) {
      retainedReview.update((set) => {
        const next = new Set(set);
        next.delete(id);
        return next;
      });
    }
    // Archive first so a refused archive never leaves an unarchived thread stranded with workStatus="done".
    const archived = await setArchived(id, true);
    if (!archived) {
      if (hadRetained) retainedReview.update((set) => new Set(set).add(id));
      return false;
    }
    if (canWorkStatus(id) && connection() === "connected") {
      await setWorkStatus(id, "done").catch(() => {});
    }
    return true;
  };
  /** The rename/edit-task dialog, one for the window like the delete confirmation (a row's menu can unmount under it). */
  const threadRenameRequest = signal<{ id: ThreadId; title: string; ticket: string } | null>(null);
  const requestThreadRename = (id: ThreadId) => {
    const thread = threads().find((t) => t.id === id);
    if (!thread || !canRename(id)) return;
    // The field starts from the name the row shows (also one taken from the first prompt), never from a placeholder.
    threadRenameRequest.set({
      id,
      title: hasOwnTitle(thread.title, thread.id) ? thread.title : "",
      ticket: threadTicket(thread) ?? "",
    });
  };
  /** Signs the new title. Resolves null when it was queued (or there was nothing to change), else the words to show. */
  const renameThread = async (id: ThreadId, input: string): Promise<string | null> => {
    const write = source.setThreadTitle;
    const thread = threads().find((t) => t.id === id);
    if (!write || !thread || !canRename(id)) return threadActionFailure(null);
    if (threadBusy().has(id)) return null;
    // A name taken from the first prompt is no title yet: saving it as it reads makes it the thread's own.
    const edit = titleEdit(input, thread.promptTitled || !hasOwnTitle(thread.title, thread.id) ? "" : thread.title);
    if (!edit.ok) return edit.reason === "too_long" ? TITLE_TOO_LONG : null;
    const queued = await signEdit(id, { title: edit.title }, () => write.call(source, id, edit.title));
    return queued ? null : threadFailure().get(id) ?? threadActionFailure(null);
  };
  /** Signs title and optional ticket edits together from the task edit dialog. */
  const updateTaskMeta = async (id: ThreadId, input: { title: string; ticket?: string }): Promise<string | null> => {
    // Capture the ticket displayed *before* renaming so renaming a title to include a ticket while leaving the
    // ticket field untouched never signs an unintended `ticket: null` suppression.
    const before = threads().find((t) => t.id === id);
    const displayedBefore = before ? threadTicket(before) ?? "" : "";
    const titleError = await renameThread(id, input.title);
    if (titleError) return titleError;
    if (input.ticket !== undefined && canTicket(id)) {
      const nextTrimmed = input.ticket.trim();
      if (nextTrimmed !== displayedBefore) {
        const ticketError = await setTicket(id, nextTrimmed || null);
        if (ticketError) return ticketError;
      }
    }
    return null;
  };
  /** Apply initial encrypted metadata right after thread creation, tolerating brief thread-head / key-grant propagation. */
  const applyInitialTaskMeta = (threadId: ThreadId, input: { title?: string; ticket?: string; workStatus?: WorkStatus },
    onFailure?: () => void) => {
    const parsedTitle = input.title ? titleEdit(input.title) : null;
    const parsedTicket = input.ticket ? ticketEdit(input.ticket) : null;
    const cleanTitle = parsedTitle?.ok ? parsedTitle.title : undefined;
    const cleanTicket = parsedTicket?.ok && parsedTicket.ticket ? parsedTicket.ticket : undefined;
    const initialEdit: PendingMetaEdit = {
      ...(cleanTitle && source.setThreadTitle ? { title: cleanTitle } : {}),
      ...(cleanTicket && source.setThreadTicket ? { ticket: cleanTicket } : {}),
      ...(input.workStatus && source.setThreadWorkStatus ? { workStatus: input.workStatus } : {}),
    };
    if (Object.keys(initialEdit).length === 0) return Promise.resolve();
    setEdit(threadId, initialEdit, true);
    const delays = [150, 300, 500, 800, 1200];
    const writeWithRetry = async (fn: () => Promise<void>, rollback: PendingMetaEdit) => {
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        if (disposed) return;
        try { await fn(); return; } catch (error) {
          const retryable = error instanceof ProtocolError &&
            (error.code === "unknown_thread" || error.code === "missing_key" || error.code === "list_behind");
          if (retryable && attempt < delays.length) {
            await new Promise(resolve => setTimeout(resolve, delays[attempt]!));
            continue;
          }
          setEdit(threadId, rollback, false);
          onFailure?.();
          return;
        }
      }
    };
    return (async () => {
      if (cleanTitle && source.setThreadTitle) {
        await writeWithRetry(() => source.setThreadTitle!(threadId, cleanTitle), { title: cleanTitle });
      }
      if (cleanTicket && source.setThreadTicket) {
        await writeWithRetry(() => source.setThreadTicket!(threadId, cleanTicket), { ticket: cleanTicket });
      }
      if (input.workStatus && source.setThreadWorkStatus) {
        await writeWithRetry(() => source.setThreadWorkStatus!(threadId, input.workStatus!), { workStatus: input.workStatus });
      }
    })();
  };
  /** Create a thread parked in 待做 without dispatching a prompt yet; saves any notes in its composer draft. */
  const createTodoThread = async (input: {
    thread: NewThread; title?: string; ticket?: string; notes?: string;
  }): Promise<ThreadId> => {
    const threadId = await commands().createThread(input.thread);
    const cleanNotes = input.notes?.trim();
    // The machine already created this thread. A later metadata failure must not prompt another creation.
    const warn = () => {
      if (disposed) return;
      const message = "线程已创建，部分任务信息未同步。请检查标题和待做状态。";
      setFailure(threadId, message);
      if (selectedId() === threadId) heldNotice.set(message);
    };
    const opening = open(threadId);
    void applyInitialTaskMeta(threadId, {
      ...(input.title ? { title: input.title } : {}),
      ...(input.ticket ? { ticket: input.ticket } : {}),
      workStatus: "todo",
    }, warn).catch(warn);
    if (!source.setThreadWorkStatus) warn();
    await opening;
    // Write through `draft.set` after `open` so live `composerDrafts` and fallback `paneDraft` both keep the notes.
    if (cleanNotes && selectedId() === threadId) draft.set(cleanNotes);
    return threadId;
  };
  /** Permanent deletion after the person confirmed. The source's answer is shown as it is; only a deleted (or already
   * gone) thread leaves this client's list, and the open thread is closed with it. */
  /** The delete confirmation is one dialog for the whole window, so it never belongs to a row or menu that can unmount. */
  const threadDeleteRequest = signal<{ id: ThreadId; name: string; imported: boolean; scratch: boolean; scratchManaged: boolean } | null>(null);
  const requestThreadDelete = (id: ThreadId) => {
    const thread = threads().find((t) => t.id === id);
    if (!thread || !canDelete(id)) return;
    threadDeleteRequest.set({ id, name: thread.title.trim() || "线程", imported: isImported(thread), scratch: !!thread.location.scratch,
      scratchManaged: machines().find((machine) => machine.id === thread.location.machineId)?.scratchDirectoryManagement === true });
  };
  const deleteThread = async (id: ThreadId): Promise<ThreadDeleteOutcome> => {
    const remove = source.deleteThread;
    if (!remove) return { kind: "failed" };
    if (threadBusy().has(id)) return { kind: "busy" };
    holdThread(id, true);
    let outcome: ThreadDeleteOutcome;
    try { outcome = await remove.call(source, id); } catch { outcome = { kind: "not_sent" }; }
    holdThread(id, false);
    // Only the writer's signed `applied` reply is `deleted`. Every other outcome leaves the thread where it is, and a kind this
    // client has no words for (a port that still reports a bare `unknown_thread`) is a plain failure, never a deletion.
    if (outcome.kind === "deleted") retireThread(id);
    else if (!Object.hasOwn(threadDeleteMessages, outcome.kind)) outcome = { kind: "failed" };
    return outcome;
  };
  /** The thread is gone for good, whoever deleted it: it leaves the list, the open view closes, and its cached items,
   * unsent draft, pending archive edit and first-message wait are dropped. It is never put back: a later event for the id
   * is ignored (a verified `thread_deleted` tombstone survives replayed ciphertext, §7.1). */
  const retireThread = (id: ThreadId) => {
    batch(() => {
      deletedThreads.update((current) => new Set(current).add(id));
      if (selectedId() === id) {
        revokePendingList(attachments());
        attachments.set([]);
        closeLightbox();
        selectedId.set(null);
        view.set("new");
        resetLive();
        dropSecretValues();
        closeReferencePreview();
        windowState.set(emptyWindow);
      }
      resources.clearThread(id);
      ledger.retireThread(id);
      pruneCardsForThread(id);
      recentThreadStates.delete(id);
      hotPreviewThreads.delete(id);
      seededAttachments.delete(id);
      readSent.delete(id);
      const retiredTabs = terminals.get(id);
      if (retiredTabs) {
        retiredTabs.dispose();
        terminals.delete(id);
      }
      for (const [aliasLocal, aliasThread] of [...firstMessageAliases]) {
        if (aliasLocal === id || aliasThread === id) firstMessageAliases.delete(aliasLocal);
      }
      const nextHistory = history.filter((tid) => tid !== id);
      if (nextHistory.length !== history.length) {
        history = nextHistory;
        historyAt.set(Math.min(historyAt(), history.length - 1));
      }
      revokePendingList(drafts.get(id)?.attachments);
      drafts.delete(id);
      composerDrafts?.retire(id);
      setPending(id, null);
      setFailure(id, null);
      pendingEdits.update((current) => {
        if (!current.has(id)) return current;
        const next = new Map(current);
        next.delete(id);
        return next;
      });
      retainedReview.update((set) => {
        if (!set.has(id)) return set;
        const next = new Set(set);
        next.delete(id);
        return next;
      });
      firstMessages.update((entries) => {
        const next = new Map(entries);
        for (const [key, entry] of next) if ((entry.threadId ?? entry.localId) === id) next.delete(key);
        return next;
      });
    });
  };
  // An archived thread that waits for an approval, an answer or a secret stays in 等你处理 and in the counts: archiving
  // tidies the project tree, it must never hide a request that blocks an agent.
  const waiting = computed(() => attention(threads(), machineLabel));
  /** The threads whose row draws the waiting dot for an approval: a thread's own, or a subtask's at any depth below it. */
  const waitingRows = computed(() => waitingThreadIds(pendingApprovalsInTree(threads()), threads()));
  /** Effective sidebar task status (waiting / running / review / todo / idle) for any thread. */
  const taskStatusOf = (thread: ThreadSummary): TaskStatus =>
    threadTaskStatus(thread, {
      subtaskWaits: waitingRows().has(thread.id),
      retainedReview: retainedReview().has(thread.id),
    });
  const setSidebarGroupBy = (groupBy: SidebarGroupMode) => {
    groupByTouched = true;
    sidebarFilter.update((current) => ({ ...current, groupBy }));
    void Storage.setItem(SIDEBAR_GROUP_BY_KEY, groupBy).catch(() => {});
  };
  const setSidebarMachine = (machineId: MachineId | null) => sidebarFilter.update((current) => ({ ...current, machineId }));
  const setSidebarStatus = (status: SidebarStatusFilter) => sidebarFilter.update((current) => ({ ...current, status }));
  const setSidebarQuery = (query: string) => sidebarFilter.update((current) => ({ ...current, query }));
  const toggleGroupExpanded = (key: string) => expandedGroups.update((set) => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const projects = computed(() => projectGroups(visibleThreads()));
  /** What the main area shows: a thread view without a thread is the new-thread home. */
  const screen = computed<View>(() => view() === "thread" && !selectedId() ? "new" : view());
  // The bottom terminal is open only for the thread the person opened it on, and only while that thread is on
  // screen: any selection or screen change closes it for good, so coming back never reopens it.
  const terminalDock = signal<TerminalDockState>(terminalDockClosed);
  const terminalContext = (): TerminalDockContext => ({ thread: selectedId(), threadScreen: screen() === "thread", entry: terminalEntry() });
  const terminalOpen = computed(() => terminalDockOpen(terminalDock(), terminalContext()));
  const setTerminalOpen = (open: boolean) => terminalDock.update((state) => setTerminalDock(state, untracked(terminalContext), open));
  effect(() => {
    const context = terminalContext();
    untracked(() => terminalDock.update((state) => reconcileTerminalDock(state, context)));
  });
  const lowLimit = computed(() => status().accounts.flatMap(account => account.windows.flatMap(window => window.used === null ? [] : [{
    runtime: account.runtime, window: windowLabel(window), remaining: 1 - window.used,
  }])).filter(window => window.remaining <= LOW_REMAINING + 1e-9).sort((a, b) => a.remaining - b.remaining)[0] ?? null);

  // Deltas and reasoning frames wait here and coalesce into `live` and `reasoning` (~50ms cadence on real RAF,
  // with immediate flush on turn end and non-streaming records).
  // A frame may contain deltas from several assistant items. Never let one replace another.
  const baseRequestAnimationFrame = typeof globalThis.requestAnimationFrame === "function"
    ? globalThis.requestAnimationFrame : undefined;
  const pending = new Map<string, string>();
  let pendingReasoning = new Map<string, Reasoning>();
  let frameQueued = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let lastFlushAt = 0;
  const usesCustomRaf = () => typeof globalThis.requestAnimationFrame === "function" &&
    globalThis.requestAnimationFrame !== baseRequestAnimationFrame;
  const cancelScheduledFlush = () => {
    frameQueued = false;
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  };
  const resetLive = () => {
    pending.clear();
    if (pendingReasoning.size === 0) cancelScheduledFlush();
    liveVersions.clear();
    const prev = untracked(liveItems);
    const empty = new Map<string, LiveText>();
    liveItems.set(empty);
    for (const id of prev.keys()) liveSlots.get(id)?.set(null);
    liveSlots.clear();
    syncLiveIds(empty);
    live.set(null);
  };
  const syncLive = (preferred = live()?.id) => {
    const rows = liveItems();
    live.set((preferred && rows.get(preferred)) || rows.get(activeRun() ?? "") || [...rows.values()].at(-1) || null);
  };
  const streamItem = (item: AssistantItem, seq: number) => {
    pending.delete(item.id);
    liveVersions.set(item.id, seq);
    const next = new Map(liveItems());
    if (item.streaming) {
      const entry = { id: item.id, md: item.md };
      next.set(item.id, entry);
      liveSlots.get(item.id)?.set(entry);
    } else {
      next.delete(item.id);
      const slot = liveSlots.get(item.id);
      if (slot) {
        slot.set(null);
        liveSlots.delete(item.id);
      }
    }
    liveItems.set(next);
    syncLiveIds(next);
    syncLive(item.streaming ? item.id : undefined);
  };
  const flush = () => {
    cancelScheduledFlush();
    if (disposed) return;
    lastFlushAt = Date.now();
    batch(() => {
      if (pendingReasoning.size) {
        const frames = pendingReasoning;
        pendingReasoning = new Map();
        const last = windowState().records.at(-1)?.item.id ?? null;
        reasoning.update(current => {
          const next = new Map(current);
          for (const [id, frame] of frames) {
            const existing = current.get(id);
            next.set(id, {
              ...frame,
              startedAt: existing?.startedAt ?? frame.startedAt ?? Date.now(),
              after: existing?.after ?? last,
            });
          }
          syncReasoningStructure(next);
          return next;
        });
      }
      if (!pending.size) return;
      const next = new Map(liveItems());
      for (const [id, text] of pending) {
        const current = next.get(id);
        if (current) {
          const updated = { id, md: current.md + text };
          next.set(id, updated);
          liveSlots.get(id)?.set(updated);
        }
      }
      pending.clear();
      liveItems.set(next);
      syncLiveIds(next);
      syncLive();
    });
  };
  const scheduleFlush = () => {
    if (frameQueued) return;
    frameQueued = true;
    const raf = typeof globalThis.requestAnimationFrame === "function" ? globalThis.requestAnimationFrame : undefined;
    if (usesCustomRaf() && raf) {
      raf(() => { if (frameQueued) flush(); });
      return;
    }
    const elapsed = Date.now() - lastFlushAt;
    if (elapsed >= STREAM_FLUSH_MS) {
      if (raf) raf(() => { if (frameQueued) flush(); });
      else flushTimer = setTimeout(() => { flushTimer = undefined; if (frameQueued) flush(); }, 0);
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      if (!frameQueued || disposed) return;
      const currentRaf = typeof globalThis.requestAnimationFrame === "function" ? globalThis.requestAnimationFrame : undefined;
      if (currentRaf) currentRaf(() => { if (frameQueued) flush(); });
      else flush();
    }, Math.max(1, STREAM_FLUSH_MS - elapsed));
  };
  const clearReasoning = () => {
    pendingReasoning = new Map();
    if (pending.size === 0) cancelScheduledFlush();
    const empty = new Map<string, Reasoning>();
    reasoning.set(empty);
    syncReasoningStructure(empty);
  };

  const reconcile = (entry: TimelineRecord): TimelineRecord => ({
    ...entry,
    item: ledger.read(entry.threadId, entry.item, entry.seq),
  });

  const updateWindow = (entry: TimelineRecord) => {
    const current = windowState();
    // An update outside the window will be read when the user pages back to it.
    const position = entry.position;
    const first = current.records[0]?.position;
    const last = current.records.at(-1)?.position;
    const before = (a: typeof position, b: typeof position) => comparePosition(a, b) < 0;
    const existing = current.records.some(({ item }) => item.id === entry.item.id);
    if (!existing && ((current.older && first && before(position, first)) || (current.newer && last && before(last, position)))) {
      return;
    }
    const records = mergeRecord(current.records, entry);
    windowState.set({ ...current, records: records.slice(-TIMELINE_CAP), older: current.older || records.length > TIMELINE_CAP });
  };

  const syncActivity = (id: ThreadId) => {
    setActiveRun(id, ledger.metadata(id, "run") ?? null);
    published.set(null);
    queued.set(ledger.metadata(id, "queued") ?? []);
  };

  const applySummary = (summary: ThreadSummary, seq: number) => {
    if (!ledger.updateMetadata(summary.id, "summary", summary, seq)) return;
    if (summary.id === selectedId()) snapshotSummary.set(summary);
    if (!directory && (!summary.parentThreadId || source.readOnly || source.commandActions)) {
      // Cached and signed histories may contain standalone children with no resolvable task card.
      const list = threadIndex();
      threadIndex.set(list.some((t) => t.id === summary.id)
        ? list.map((t) => t.id === summary.id ? summary : t)
        : [summary, ...list]);
    }
    statusRevision.update((revision) => revision + 1);
  };

  const confirmFirstMessage = (id: string, item: TimelineItem, tentative = false) => {
    const entry = pendingFirstMessage(id);
    if (!entry || tentative || item.kind !== "user" ||
        (entry.itemId ? item.id !== entry.itemId : entry.status === "creating" || !entry.threadId)) return;
    firstMessages.update(entries => {
      const next = new Map(entries);
      next.delete(entry.localId);
      return next;
    });
  };

  // Live quota refresh state: delayed loading (>300ms), explicit >10s slow wait, error + auto-retry backoff.
  const quotaRefresh = signal<QuotaRefreshState>(IDLE_QUOTA_REFRESH);
  let quotaLastAutoAt = 0;
  let quotaInFlight = false;
  let quotaDelayTimer: ReturnType<typeof setTimeout> | undefined;
  let quotaSlowTimer: ReturnType<typeof setTimeout> | undefined;
  let quotaRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const clearQuotaTimers = () => {
    clearTimeout(quotaDelayTimer);
    clearTimeout(quotaSlowTimer);
    clearTimeout(quotaRetryTimer);
    quotaDelayTimer = quotaSlowTimer = quotaRetryTimer = undefined;
  };
  const clearQuotaError = () => {
    clearTimeout(quotaRetryTimer);
    quotaRetryTimer = undefined;
    quotaRefresh.set(IDLE_QUOTA_REFRESH);
  };
  const applyMachines = (next: Machine[], discoveryPendingNext?: boolean) => {
    const prev = untracked(rawMachines);
    const now = limits.source.now();
    const prevQuota = quotaObservationDigest(prev, now);
    const nextQuota = quotaObservationDigest(next, now);
    const prevOnline = new Map(prev.map((m) => [m.id, m.online]));
    const cameOnline = next.some((m) => m.online && prevOnline.get(m.id) === false) ||
      (!prev.some((m) => m.online) && next.some((m) => m.online));
    batch(() => {
      rawMachines.set(next);
      recordVerifiedLogins(next);
      if (discoveryPendingNext !== undefined) discoveryPending.set(discoveryPendingNext);
    });
    const qr = quotaRefresh();
    if (qr.phase === "error" && (
      hasFresherQuota(prevQuota, nextQuota) ||
      (cameOnline && (qr.error === quotaErrorText("offline") || qr.error === quotaErrorText("disconnected")))
    )) {
      clearQuotaError();
    }
  };

  let directoryRevision = 0;
  const unsubscribe = source.subscribe((e) => {
    // A tombstoned thread is never recreated: late events and replayed ciphertext for its id are dropped (§7.1).
    const target = e.type === "thread" ? e.summary.id : "threadId" in e ? e.threadId : undefined;
    if (target !== undefined && e.type !== "thread-deleted" && deletedThreads().has(target)) return;
    switch (e.type) {
      case "thread-deleted":
        retireThread(e.threadId);
        break;
      case "connection":
        connection.set(e.state);
        incomingTasks?.refresh();
        if (e.state !== "connected") {
          if (referencePreview()?.source?.timeline) closeReferencePreview();
          if (messageSelection()?.source) messageSelection.set(null);
          // Reconnect recovery: never leave live uploads stuck in "uploading" after a drop.
          if (source.checkAttachmentStorage && (e.state === "offline" || e.state === "reconnecting")) {
            const failStuck = (list: PendingAttachment[]) => list.map((a) =>
              a.status === "uploading" ? { ...a, status: "failed" as const, error: "网络已断开" } : a,
            );
            if (attachments().some(a => a.status === "uploading")) {
              attachments.update(failStuck);
              settleWaiting();
            }
            if (newThreadAttachments().some(a => a.status === "uploading")) {
              newThreadAttachments.update(failStuck);
            }
            for (const [tid, d] of drafts) {
              if (d.attachments?.some(a => a.status === "uploading")) {
                drafts.set(tid, { ...d, attachments: failStuck(d.attachments) });
              }
            }
          }
        } else if (storageWarning()?.message.includes("网络已断开")) {
          storageWarning.set(null);
        }
        if (e.state === "connected") {
          const qr = quotaRefresh();
          if (qr.phase === "error") {
            const rateLimited = qr.error === quotaErrorText("rate_limited");
            const stillOffline = qr.error === quotaErrorText("offline") && !machines().some((m) => m.online);
            if (!stillOffline && (!rateLimited || (qr.nextRetryAt !== null && limits.source.now() >= qr.nextRetryAt))) {
              clearQuotaError();
            }
          }
          for (const m of machines()) {
            if (m.online) resources.notifyMachineOnline(m.id);
          }
        }
        break;
      case "metadata-recovery":
        metadataRecovery.update(threads => new Set([...threads, e.threadId]));
        break;
      case "machines":
        directoryRevision++;
        applyMachines(e.machines, e.discoveryPending);
        for (const m of e.machines) {
          const wasOnline = previousMachineOnline.get(m.id);
          previousMachineOnline.set(m.id, m.online);
          if (wasOnline === false && m.online) resources.notifyMachineOnline(m.id);
        }
        incomingTasks?.refresh();
        break;
      case "incoming-tasks":
        incomingTasks?.refresh();
        break;
      case "thread": {
        const previous = ledger.metadata(e.summary.id, "summary");
        applySummary(e.summary, e.seq);
        if (pendingFirstMessage(e.summary.id) && e.summary.id === selectedId() && !opening && view() === "thread") {
          void open(e.summary.id, true);
        }
        if (e.summary.writerRevoked && (!previous?.writerRevoked || previous.historyUnavailable !== e.summary.historyUnavailable)) {
          ledger.clearItems(e.summary.id);
          if (e.summary.id === selectedId()) {
            resetLive();
            dropSecretValues();
            closeReferencePreview();
            if (!e.summary.historyUnavailable) void open(e.summary.id, true);
            else windowState.set(emptyWindow);
          }
        }
        break;
      }
      case "thread-meta":
        metadata.update(current => {
          const updated = new Map(current);
          if (e.metadata) updated.set(e.threadId, e.metadata);
          else updated.delete(e.threadId);
          return updated;
        });
        if (e.metadata?.archived && e.threadId !== selectedId()) {
          pruneCardsForThread(e.threadId);
          pruneTerminals(selectedId(), e.threadId);
        }
        settledArchives();
        settledEdits(e.threadId);
        break;
      case "metadata-outcome-unknown": {
        // A refused or uncertain edit never echoes: say so instead of leaving the row pending.
        if (archivePending().has(e.threadId)) batch(() => { setPending(e.threadId, null); setFailure(e.threadId, ARCHIVE_UNCERTAIN); });
        // An optimistic pin or title goes back to the verified value.
        const edit = pendingEdits().get(e.threadId);
        if (edit) batch(() => { setEdit(e.threadId, edit, false); setFailure(e.threadId, ARCHIVE_UNCERTAIN); });
        break;
      }
      case "item": {
        const accepted = ledger.event(e.threadId, e.item, e.seq);
        if (!accepted) break;
        // Output after the user's message ends the wait; a user record replaces its local echo.
        if (accepted.kind !== "user") endAwait(e.threadId);
        claimEcho(e.threadId, accepted);
        confirmFirstMessage(e.threadId, accepted, e.tentative);
        if (accepted.kind === "secret" && accepted.state !== "waiting") dropSecretValues(accepted.id);
        if (e.threadId !== selectedId()) break;
        if (accepted.kind === "secret" && accepted.binding) {
          const previous = sourceRow(accepted.id)?.item;
          if (previous?.kind === "secret" && previous.binding && !sameSecretBinding(previous.binding, accepted.binding)) {
            clearCard(accepted.id);
          }
        }
        const changed = (source?: TimelineSource) => source?.item === e.item.id &&
          (source.sourceEpoch !== e.position.epoch || source.sourceSeq !== e.position.seq);
        if (changed(referencePreview()?.source?.timeline)) closeReferencePreview();
        if (changed(messageSelection()?.source)) messageSelection.set(null);
        batch(() => {
          if (pendingReasoning.size > 0 && !usesCustomRaf() && (accepted.kind !== "assistant" || !accepted.streaming)) {
            flush();
          }
          if (accepted.kind === "assistant") {
            if (!accepted.streaming && untracked(liveItems).has(accepted.id) && e.replyCompleted && !opening && view() === "thread") {
              replyCompletion.update(count => count + 1);
            }
            streamItem(accepted, e.seq);
          }
          if (opening) opening.records.set(e.item.id, e);
          else {
            const version = (record?: TimelineRecord) => record && `${record.position.epoch}:${record.position.seq}`;
            const before = version(windowState().records.find((record) => record.item.id === e.item.id));
            updateWindow(e);
            pruneEchoes();
            // A record the timeline now shows in a version it did not show before is progress; one sent again as it was is not.
            const after = version(windowState().records.find((record) => record.item.id === e.item.id));
            if (after !== undefined && after !== before) markProgress(e.threadId);
          }
        });
        break;
      }
      case "delta":
        endAwait(e.threadId);
        if (e.threadId !== selectedId() || !liveItems().has(e.itemId)) break;
        markProgress(e.threadId, 10);
        pending.set(e.itemId, (pending.get(e.itemId) ?? "") + e.text);
        scheduleFlush();
        break;
      case "reasoning":
        endAwait(e.threadId);
        if (e.threadId !== selectedId()) break;
        markProgress(e.threadId, 10);
        // Frames carry the whole text so far: the latest one in a frame wins.
        pendingReasoning.set(e.itemId, { text: e.text, streaming: e.streaming, ...(e.ms !== undefined && { ms: e.ms }) });
        if (!e.streaming && !usesCustomRaf()) flush();
        else scheduleFlush();
        break;
      case "turn":
        if (e.run !== null) runStarted(e.threadId);
        else if (awaiting().get(awaitKey(e.threadId) ?? "")?.started) endAwait(e.threadId);
        if (ledger.updateMetadata(e.threadId, "run", e.run, e.seq) && e.threadId === selectedId()) {
          setActiveRun(e.threadId, e.run);
          // A finished or interrupted turn flushes any buffered streaming text/reasoning and ends all reasoning.
          if (e.run === null) {
            batch(() => {
              if (pending.size > 0 || pendingReasoning.size > 0) flush();
              const ended = (entry: Reasoning): Reasoning => ({ ...entry, streaming: false });
              for (const [id, entry] of pendingReasoning) pendingReasoning.set(id, ended(entry));
              reasoning.update(current => {
                const next = new Map([...current].map(([id, entry]) => [id, ended(entry)]));
                syncReasoningStructure(next);
                return next;
              });
            });
          }
        }
        break;
      case "progress":
        if (e.threadId === selectedId()) {
          // A subagent or background task that starts, ends or changes state is progress; the same list again is not.
          const states = (progress: RunProgress | null) => [...(progress?.subagents ?? []), ...(progress?.background ?? [])]
            .map((item) => `${item.id}:${item.state}`).join("\n");
          const changed = states(published()) !== states(e.progress);
          published.set(e.progress);
          if (changed) markProgress(e.threadId);
        }
        break;
      case "pull-requests":
        if (e.threadId === selectedId()) {
          if (opening) opening.pullRequests = e.pullRequests;
          else details.update((current) => withPullRequests(current, e.pullRequests));
        }
        break;
      case "queue": {
        // An entry that was not queued before replaces the echo of the message that queued it.
        const before = new Set((ledger.metadata(e.threadId, "queued") ?? []).map(entry => entry.id));
        batch(() => {
          if (!ledger.updateMetadata(e.threadId, "queued", e.queued, e.seq)) return;
          for (const entry of e.queued) {
            if (before.has(entry.id)) continue;
            // A send the machine held back (older messages wait ahead of it) is queued too: the list owns it now.
            const found = echoes().find(echo => echo.thread === e.threadId && echo.status !== "failed" &&
              (echo.item ? echo.item === entry.id : echo.md === entry.text));
            if (found) dropEcho(found.id);
          }
          if (e.threadId === selectedId()) queued.set(e.queued);
        });
        break;
      }
      case "details":
        if (e.threadId === selectedId()) {
          if (opening) opening.details = e.details;
          else details.set(e.details);
        }
        break;
      case "upload": {
        const put = (list: PendingAttachment[]) => list.map((a) => (a.id === e.attachment.id ? e.attachment : a));
        if (e.threadId === NEW_THREAD_UPLOAD_SCOPE || (newThreadScope !== null && e.threadId === newThreadScope.thread)) {
          newThreadAttachments.update(put);
        } else if (e.threadId === selectedId()) {
          attachments.update(put);
          settleWaiting();
        } else {
          const d = drafts.get(e.threadId);
          if (d?.attachments) d.attachments = put(d.attachments);
        }
        break;
      }
    }
  });

  const open = async (id: ThreadId, fromHistory = false, itemId?: string, retries = 0) => {
    id = resolveThread(id);
    // A retired (tombstoned) thread is never opened again, whatever asks: a stale link, history entry or notification.
    if (deletedThreads().has(id)) return;
    const optimistic = pendingFirstMessage(id);
    const current = ++generation;
    const buffered: OpenEvents = { records: new Map() };
    opening = buffered;
    if (!fromHistory && history[historyAt()] !== id) {
      history = [...history.slice(0, historyAt() + 1), id];
      if (history.length > MAX_HISTORY_ENTRIES) {
        history = history.slice(-MAX_HISTORY_ENTRIES);
      }
      historyAt.set(history.length - 1);
    }
    const from = selectedId();
    ledger.setActiveThread(id);
    hotPreviewThreads.delete(id);
    hotPreviewThreads.add(id);
    while (hotPreviewThreads.size > MAX_HOT_PREVIEW_THREADS) {
      const oldest = hotPreviewThreads.keys().next().value;
      if (oldest === undefined || oldest === id) break;
      hotPreviewThreads.delete(oldest);
    }
    if (from && from !== id) {
      if (resources.liveHandleTotalBytes() > INACTIVE_PREVIEW_PRESSURE_BYTES) {
        hotPreviewThreads.clear();
        hotPreviewThreads.add(id);
        resources.evictInactive(new Set([id]));
      } else {
        resources.evictInactive(hotPreviewThreads);
      }
      noteVisitedThread(id);
    } else if (!from) {
      noteVisitedThread(id);
    }
    // Glancing at a thread with a fresh agent result clears its unread dot but keeps it in 待验收 until completed or continued.
    // Delegated read-only child sessions belong to their parent thread and never enter standalone 待验收.
    const openingThread = threads().find((t) => t.id === id);
    if (openingThread && !isImported(openingThread) && !openingThread.parentThreadId && openingThread.badge === "new_result" && openingThread.workStatus !== "done") {
      retainedReview.update((set) => set.has(id) ? set : new Set(set).add(id));
      if (canWorkStatus(id) && connection() === "connected" && openingThread.workStatus !== "review") {
        void setWorkStatus(id, "review").catch(() => {});
      }
    }
    composerDrafts?.open(id);
    batch(() => {
      // Keep the draft with the thread it was written for; bring back the target thread's.
      if (from && from !== id) {
        const kept: Draft = { text: draft(), replyTarget: replyTarget(), quotes: quotes(), ...(attachments().length ? { attachments: attachments() } : {}) };
        if (kept.text || kept.replyTarget || kept.quotes.length || kept.attachments?.length) drafts.set(from, kept);
        else drafts.delete(from);
      }
      if (from !== id) {
        findOpen.set(false);
        diffReview.set(null);
        prRef.set(null);
        const restored = drafts.get(id);
        drafts.delete(id);
        paneDraft.set(restored?.text ?? "");
        replyTarget.set(restored?.replyTarget ?? null);
        quotes.set(restored?.quotes ?? []);
        attachments.set(restored?.attachments ?? []);
        waitingSend.set(null);
        heldNotice.set(null);
        closeLightbox();
        preview.set(null);
        chartFullscreen.set(null);
        closeReferencePreview();
        previewSources.set([]);
        messageSelection.set(null);
        quoteError.set(false);
      }
      // A secret typed into a card never outlives the thread being open.
      if (from !== id) {
        dropSecretValues();
        highlight.set(null);
        revealRequest.set(null);
      }
      if (!retries) view.set("thread");
      selectedId.set(id);
      snapshotSummary.set(ledger.metadata(id, "summary") ?? null);
      loadGeneration.set(current);
      loadedId.set(optimistic ? id : null);
      windowState.set(emptyWindow);
      timelineError.set("");
      match.set(null);
      paging.set(false);
      syncActivity(id);
      details.set(null);
      if (from !== id) {
        resetLive();
        clearReasoning();
      }
    });
    if (optimistic && !optimistic.threadId) {
      opening = null;
      timelineKey.update(key => key + 1);
      return;
    }
    try {
      const [snap, window] = await Promise.all([source.thread(id), readWindow(id, itemId)]);
      if (snap.draftAttachments) await preferences.actions?.loaded;
      if (current !== generation) return;
      const behind = ledger.snapshot(id, snap.seq);
      opening = null;
      batch(() => {
        limits.reload();
        windowState.set({ ...window, records: window.records.map(reconcile) });
        for (const entry of buffered.records.values()) updateWindow(reconcile(entry));
        for (const entry of windowState().records) confirmFirstMessage(id, entry.item, entry.tentative);
        pruneEchoes();
        settleAwaiting(id);
        ledger.updateMetadata(id, "run", snap.run, snap.seq);
        ledger.updateMetadata(id, "queued", snap.queued, snap.seq);
        syncActivity(id);
        published.set(snap.progress ?? null);
        applySummary(snap.summary, snap.seq);
        const panel = buffered.details ?? snap.details;
        details.set(buffered.pullRequests ? withPullRequests(panel, buffered.pullRequests) : panel);
        previewSources.set(snap.previewSources ?? []);
        // Attachments of a draft started on another device come with the snapshot, once.
        if (preferences.state().value.account.syncDrafts && snap.draftAttachments && !seededAttachments.has(id)) {
          rememberSeededAttachment(id);
          if (attachments().length === 0) attachments.set(snap.draftAttachments);
        }
        for (const entry of windowState().records) {
          if (entry.item.kind !== "assistant") continue;
          const version = liveVersions.get(entry.item.id);
          // Reopening the same thread must not replace already rendered deltas with an older checkpoint.
          if (version === undefined || entry.seq > version) streamItem(entry.item, entry.seq);
        }
        syncLive();
        if (!behind) {
          settledGeneration.set(current);
          if (heldNotice() === LOADING_NOTICE) heldNotice.set(null);
        }
        loadedId.set(id);
        timelineKey.update((key) => key + 1);
        if (itemId) setMatch(itemId);
      });
      if (behind && retries < 3) {
        setTimeout(() => {
          if (current === generation) void open(id, true, itemId, retries + 1);
        }, 500);
      }
    } catch {
      if (current === generation) {
        opening = null;
        if (pendingFirstMessage(id)?.status !== "creating") timelineError.set("无法读取消息，请重试。");
      }
    }
  };

  const readWindow = async (id: ThreadId, itemId?: string): Promise<TimelineWindow> => {
    if (itemId) {
      const half = PAGE_SIZE / 2;
      const around = await source.around(id, itemId, half + 1);
      if (around) {
        return {
          records: [...around.older.slice(0, half).reverse(), around.item, ...around.newer.slice(0, half)],
          older: around.older.length > half,
          newer: around.newer.length > half,
        };
      }
    }
    const records = await source.timeline(id, PAGE_SIZE + 1);
    return { records: records.slice(0, PAGE_SIZE).reverse(), older: records.length > PAGE_SIZE, newer: false };
  };

  const page = async (direction: "older" | "newer") => {
    const id = loadedId();
    const current = generation;
    const previous = windowState();
    const older = direction === "older";
    const edge = older ? previous.records[0] : previous.records.at(-1);
    if (!id || paging() || !previous[direction] || !edge) return;
    paging.set(true);
    timelineError.set("");
    try {
      const rows = await source.timeline(id, PAGE_SIZE + 1, older ? { before: edge.position } : { after: edge.position });
      if (current !== generation) return;
      const window = windowState();
      const seen = new Set(window.records.map(({ item }) => item.id));
      const newRows = rows.slice(0, PAGE_SIZE).filter(({ item }) => !seen.has(item.id)).map(reconcile);
      const combined = older ? [...newRows.reverse(), ...window.records] : [...window.records, ...newRows];
      const trimmed = combined.length > TIMELINE_CAP;
      windowState.set({
        records: older ? combined.slice(0, TIMELINE_CAP) : combined.slice(-TIMELINE_CAP),
        older: older ? rows.length > PAGE_SIZE : window.older || trimmed,
        newer: older ? window.newer || trimmed : rows.length > PAGE_SIZE,
      });
    } catch {
      if (current === generation) timelineError.set("无法读取更多消息，请重试。");
    } finally {
      if (current === generation) paging.set(false);
    }
  };

  const setMatch = (itemId: string) => {
    if (items().some((item) => item.id === itemId)) match.set({ itemId: cardOf(itemId) });
    else timelineError.set("这条消息已不可用。");
  };

  const revealMatch = async ({ threadId, itemId }: SearchHit) => {
    if (loadedId() !== threadId || !items().some((item) => item.id === itemId)) {
      await open(threadId, false, itemId);
    } else {
      view.set("thread");
      setMatch(itemId);
    }
  };

  let reportRequest = 0;
  const refreshT3Reports = async () => {
    const request = ++reportRequest;
    if (!source.t3Imports) {
      t3ReportState.set("unavailable");
      return;
    }
    t3ReportState.set("loading");
    try {
      const reports = await source.t3Imports();
      if (request !== reportRequest) return;
      batch(() => {
        t3Reports.set(reports);
        t3ReportState.set("ready");
      });
    } catch {
      if (request === reportRequest) t3ReportState.set("error");
    }
  };

  const openImport = () => {
    if (view() === "import") return;
    view.set("import");
    void refreshT3Reports();
  };

  const continueImported = async (method: ContinueMethod) => {
    const id = selectedId();
    const thread = summary();
    if (!id || view() !== "thread" || !thread?.imported || source.readOnly || !source.continueImportedThread ||
        source.canContinueImportedThread?.(thread) === false || !settled() || continuing().has(id)) return;
    const binding = resumeBinding();
    if (method === "native" && (!binding || "reason" in binding)) return;
    continuing.update((ids) => new Set(ids).add(id));
    try {
      const result = await source.continueImportedThread(id, method);
      if (!result.ok) {
        continueErrors.update((errors) => ({ ...errors, [id]: { method, reason: result.reason, definitive: true } }));
        // §11.5: unavailable from the context handoff too is a lasting state for this history on this device.
        const machine = thread.imported.data.machine;
        if (method === "context" && result.reason === "session-unavailable" && machine) unavailableContinuations.set(id, machine);
      } else {
        unavailableContinuations.clear(id);
        continueErrors.update(({ [id]: _, ...others }) => others);
        if (view() === "thread" && selectedId() === id) await open(result.threadId);
      }
    } catch {
      continueErrors.update((errors) => ({ ...errors, [id]: { method, reason: "failed" } }));
    } finally {
      continuing.update((ids) => {
        const next = new Set(ids);
        next.delete(id);
        return next;
      });
    }
  };

  const threadsLoaded = signal(false);
  const threadsLoading = signal(false);
  const threadsError = signal<string | null>(null);

  const load = async () => {
    const revision = directoryRevision;
    threadsLoading.set(true);
    threadsError.set(null);
    try {
      const [m, t] = await Promise.all([source.machines(), source.threads()]);
      if (disposed) return;
      batch(() => {
        limits.reload();
        if (revision === directoryRevision) applyMachines(m);
        const indexed = new Map(threadIndex().map((entry) => [entry.id, entry]));
        for (const { seq, ...summary } of t) {
          if (ledger.updateMetadata(summary.id, "summary", summary, seq)) indexed.set(summary.id, summary);
        }
        threadIndex.set([...indexed.values()]);
        statusRevision.update((revision) => revision + 1);
        threadsLoaded.set(true);
      });
      const first = t.find((thread) => !thread.parentThreadId) ?? t[0];
      if (view() === "thread" && !selectedId() && first) await open(first.id);
    } catch {
      if (!disposed) threadsError.set("读取线程列表失败，请检查连接后重试");
    } finally {
      if (!disposed) threadsLoading.set(false);
    }
  };

  /** Re-read the machine list (and the usage summaries the machines last reported) from the source. */
  const reloadMachines = async () => {
    const revision = directoryRevision;
    const m = await source.machines();
    if (revision === directoryRevision) applyMachines(m);
  };

  const scheduleQuotaAutoRetry = (targetAt: number, machineId?: MachineId) => {
    clearTimeout(quotaRetryTimer);
    const delay = Math.max(1, targetAt - limits.source.now());
    quotaRetryTimer = setTimeout(() => {
      quotaRetryTimer = undefined;
      if (disposed || connection() !== "connected") return;
      const cur = quotaRefresh();
      // Guard against timer jitter firing a few ms before nextRetryAt so auto-retry never halts silently.
      if (cur.nextRetryAt !== null && limits.source.now() < cur.nextRetryAt) {
        scheduleQuotaAutoRetry(cur.nextRetryAt, machineId);
        return;
      }
      void refreshQuota({ manual: true, machineId });
    }, delay);
  };
  const refreshQuota = async (options?: { manual?: boolean; machineId?: MachineId }): Promise<boolean> => {
    if (disposed || quotaInFlight || !usageConsent.canReadUsage()) return false;
    const now = limits.source.now();
    if (!source.refreshQuota) {
      if (options?.manual) await reloadMachines().catch(() => {});
      return true;
    }
    if (connection() !== "connected") {
      if (options?.manual) {
        quotaRefresh.set({
          loading: false,
          phase: "error",
          error: quotaErrorText("disconnected"),
          nextRetryAt: null,
          failures: quotaRefresh().failures,
        });
      }
      return false;
    }
    const prev = quotaRefresh();
    if (!options?.manual && quotaLastAutoAt > 0 && now - quotaLastAutoAt < QUOTA_REFRESH_COOLDOWN_MS) {
      return false;
    }
    // Strictly respect upstream rate-limit backoff until the retry window opens.
    if (prev.error === quotaErrorText("rate_limited") && prev.nextRetryAt !== null && now < prev.nextRetryAt) {
      if (!quotaRetryTimer) scheduleQuotaAutoRetry(prev.nextRetryAt, options?.machineId);
      return false;
    }
    if (!options?.manual) quotaLastAutoAt = now;
    quotaInFlight = true;
    clearQuotaTimers();
    quotaRefresh.set({
      loading: true,
      phase: "idle",
      error: null,
      nextRetryAt: null,
      failures: prev.failures,
    });
    quotaDelayTimer = setTimeout(() => {
      if (!disposed && quotaInFlight) {
        quotaRefresh.update((cur) => (cur.loading && cur.phase === "idle" ? { ...cur, phase: "loading" } : cur));
      }
    }, LOADING_DELAY_MS);
    quotaSlowTimer = setTimeout(() => {
      if (!disposed && quotaInFlight) {
        quotaRefresh.update((cur) => (cur.loading ? { ...cur, phase: "slow" } : cur));
      }
    }, SLOW_WAIT_MS);
    try {
      await source.refreshQuota(options?.machineId);
      if (disposed) return false;
      await reloadMachines().catch(() => {});
      limits.refreshUsage();
      quotaRefresh.set(IDLE_QUOTA_REFRESH);
      return true;
    } catch (error) {
      if (disposed) return false;
      const code = error instanceof ProtocolError ? error.code : undefined;
      const rateLimited = code === "rate_limited";
      const failures = Math.min(6, prev.failures + 1);
      const retryMs = code === "busy" ? QUOTA_REFRESH_COOLDOWN_MS : quotaClientBackoffMs(failures, rateLimited);
      const shouldAutoRetry = code !== "offline" && code !== "disconnected";
      const retryAt = shouldAutoRetry ? limits.source.now() + retryMs : null;
      quotaRefresh.set({
        loading: false,
        phase: "error",
        error: quotaErrorText(code),
        nextRetryAt: retryAt,
        failures,
      });
      if (shouldAutoRetry && retryAt !== null) {
        scheduleQuotaAutoRetry(retryAt, options?.machineId);
      }
      return false;
    } finally {
      quotaInFlight = false;
      clearTimeout(quotaDelayTimer);
      clearTimeout(quotaSlowTimer);
      quotaDelayTimer = quotaSlowTimer = undefined;
    }
  };

  // Leaving the thread view (usage, machines, a new thread, T3 import) forgets typed secrets too.
  effect(() => {
    if (view() !== "thread") untracked(() => dropSecretValues());
  });

  // Keep the editor's local draft independent of incoming signed drafts.
  let lastDraftView: { thread: string; text: string; value: string } | undefined;
  let pendingDraft: { thread: string; value: MetaDraft | null } | undefined;
  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  function publishPendingDraft() {
    clearTimeout(draftTimer);
    const pending = pendingDraft;
    pendingDraft = undefined;
    if (pending && !disposed && preferences.state().value.account.syncDrafts) {
      void source.publishDraft?.(pending.thread, pending.value).catch(() => {});
    }
  }
  effect(() => {
    const enabled = preferences.state().value.account.syncDrafts;
    const thread = selectedId();
    if (!enabled || !source.publishDraft) {
      clearTimeout(draftTimer);
      pendingDraft = lastDraftView = undefined;
      return;
    }
    if (!thread || thread !== loadedId() || view() !== "thread" || readOnly()) {
      untracked(publishPendingDraft);
      lastDraftView = undefined;
      return;
    }
    const text = draft();
    const refs = quotes().flatMap(({ ref, label }) => ref ? [{ ref, label }] : []);
    const files = attachments().flatMap(({ id, name, mime, committed }) =>
      committed ? [{ id, name, mime: mime ?? "application/octet-stream", ...committed }] : []);
    const value: MetaDraft | null = text || refs.length || files.length ? { text, refs, attachments: files } : null;
    const serialized = JSON.stringify(value);
    const previous = lastDraftView;
    const local = activeDraft()?.state();
    lastDraftView = { thread, text, value: serialized };
    if (!previous || previous.thread !== thread || previous.value === serialized) return;
    // Restoring from disk or mirroring another pane's input only updates this pane's baseline.
    if (local && previous.text !== text && local.editor !== draftEditor) {
      if (pendingDraft?.thread === thread) {
        clearTimeout(draftTimer);
        pendingDraft = undefined;
      }
      return;
    }
    clearTimeout(draftTimer);
    pendingDraft = { thread, value };
    draftTimer = setTimeout(publishPendingDraft, 400);
  });

  /** Commands from a card in the timeline go to the thread that timeline shows, and only while it
   * is shown and settled: never while another thread's snapshot is loading, never for an item that
   * is gone, and only while `live` says the item can still take the command. */
  const withCard = (itemId: string, fn: (id: ThreadId) => Promise<void>, live?: (item: TimelineItem) => boolean, readOnlyForAction = readOnly) => {
    const id = loadedId();
    if (!id || !settled() || readOnlyForAction() || view() !== "thread") return Promise.resolve();
    const item = items().find((i) => i.id === itemId);
    if (!item || (live && !live(item))) return Promise.resolve();
    return fn(id);
  };

  const approvalNotes = signal<Readonly<Record<string, ApprovalScope>>>({});
  // The requests with a signed decision in flight, by item id: one guard for the card and the batch, so a request is
  // never signed twice (a request the card is deciding is skipped by the batch, and the other way round).
  const deciding = signal<ReadonlySet<string>>(new Set());
  const claimDecision = (id: string) => {
    if (deciding().has(id)) return false;
    deciding.update((current) => new Set([...current, id]));
    return true;
  };
  const releaseDecision = (id: string) => deciding.update((current) => {
    const next = new Set(current);
    next.delete(id);
    return next;
  });

  const withThread = (fn: (id: ThreadId) => Promise<void>) => {
    const id = selectedId();
    return id && settled() && !readOnly() && view() === "thread" ? fn(id) : Promise.resolve();
  };

  // Signed settings carry the writer's effective run boundary. An acknowledgement alone
  // does not tell us which run was active when the writer accepted a settings change.
  const legacySettings = signal<Record<string, {
    choice: ModelChoice; previous: ModelChoice | undefined; after: string | null;
  }>>({});
  // A runtime switch only runs while idle: hold its accepted choice and block another switch
  // until the signed header's record advances (carrying the next runtime epoch).
  const pendingRuntimeSwitches = signal<Record<string, {
    choice: ModelChoice; writerRecord: string | undefined;
  }>>({});
  const canChangeSettings = () => !!source.setThreadSettings && selectedId() !== null && settled() && !readOnly() && view() === "thread";
  const threadSettings = () => {
    const id = loadedId();
    if (!id) return { value: undefined, nextTurn: undefined };
    const snapshot = snapshotSummary();
    const writer = snapshot?.id === id ? snapshot.writerSettings : summary()?.writerSettings;
    const switched = pendingRuntimeSwitches()[id];
    if (switched && switched.writerRecord === writer?.record) {
      const local = !writer ? legacySettings()[id] : undefined;
      if (local) return local.after && local.after === activeRun()
        ? { value: local.previous, nextTurn: local.choice }
        : { value: local.choice, nextTurn: undefined };
      return { value: switched.choice, nextTurn: undefined };
    }
    if (writer) return { value: writer.current, nextTurn: writer.nextTurn };
    const local = legacySettings()[id];
    if (local) return local.after && local.after === activeRun()
      ? { value: local.previous, nextTurn: local.choice }
      : { value: local.choice, nextTurn: undefined };
    const provisional = firstMessage();
    const initial = provisional && { runtime: provisional.summary.location.runtime,
      model: provisional.input.model, effort: provisional.input.effort, fast: provisional.input.fast };
    return { value: initial ?? modelChoices.threads()[id], nextTurn: undefined };
  };
  const changeSettings = async (choice: ModelChoice, field?: "fast") => {
    const id = selectedId();
    if (!id || !source.setThreadSettings || !canChangeSettings()) throw new Error("settings unavailable");
    const previous = threadSettings().value;
    const { model, effort, fast } = choice;
    await source.setThreadSettings(id, field === "fast" ? { fast: fast === true } : {
      ...(model && { model }), ...(effort && { effort }), ...(fast !== undefined && { fast }),
    });
    if (ledger.metadata(id, "summary")?.writerSettings) return;
    // Older and fixture data sources may not project writer settings.
    modelChoices.rememberThread(id, choice);
    const after = loadedId() === id ? activeRun() : null;
    legacySettings.update(all => ({ ...all, [id]: { choice, previous, after } }));
  };

  // Permission modes. The caps a runtime advertises on a machine decide what the composer's mode pill offers; a
  // thread without caps keeps the legacy pill. The writer applies a mode on an idle thread only (`busy` while a run,
  // a pending approval or a dispatch is in progress), so a change made then waits as pending and is sent the moment the
  // thread is idle. The mode shown is the pending one until the writer answers with the effective mode (the strictest
  // of the request, the cap and a child ceiling) or the thread reports another.
  const permissionRevision = signal(0);
  const stopPermissions = source.permissions?.subscribe(() => permissionRevision.update((n) => n + 1));
  const runtimeId = (label: string) => Object.entries(runtimeNames).find(([, name]) => name === label)?.[0] ?? label;
  const capsOf = (machine: string | undefined, runtime: string | undefined): PermissionCaps | null => {
    permissionRevision();
    // A runtime that runs only under an execution profile (DSH, Antigravity) runs in 需审批 only: its mode is never offered for a
    // change, whatever a writer advertises for it.
    if (runtime && runtimeProfile(runtimeId(runtime)) !== undefined) return null;
    return machine && runtime && source.permissions ? source.permissions.caps(machine, runtimeId(runtime)) : null;
  };
  type ModeRequest = { mode: PermissionMode; from: string | undefined; state: "waiting" | "sending" | "held" | "applied"; effective?: PermissionMode };
  const requestedModes = signal<Record<string, ModeRequest>>({});
  const sameRequest = (a: ModeRequest | undefined, b: ModeRequest) => !!a && a.mode === b.mode && a.from === b.from;
  const patchRequest = (id: string, request: ModeRequest, patch: Partial<ModeRequest>) => requestedModes.update((all) => {
    const now = all[id];
    return now && sameRequest(now, request) ? { ...all, [id]: { ...now, ...patch } } : all;
  });
  const dropRequest = (id: string, request: ModeRequest) => requestedModes.update((all) => {
    if (!sameRequest(all[id], request)) return all;
    const rest = { ...all };
    delete rest[id];
    return rest;
  });
  // A request is answered once the thread reports anything other than the mode it had.
  effect(() => {
    const all = requestedModes();
    const stale = Object.keys(all).filter((id) => {
      const known = threadIndex().find((t) => t.id === id);
      return known !== undefined && known.location.mode !== all[id]!.from;
    });
    if (stale.length) untracked(() => requestedModes.update((rest) => Object.fromEntries(Object.entries(rest).filter(([id]) => !stale.includes(id)))));
  });
  const canChangeMode = () => !!source.permissions && selectedId() !== null && settled() && !readOnly() && view() === "thread";
  /** No run, pending approval or dispatch: the writer accepts a mode now. */
  const modeIdle = () => settled() && !working() && !waitingSend() && (summary()?.waiting.length ?? 0) === 0;
  /** Only Claude Code supports immediate mid-turn permission mode switching via SDK `query.setPermissionMode`. */
  const supportsMidTurnModeSwitch = () => {
    const location = summary()?.location;
    return !!location && !!runtimeByLabel(location.runtime)?.midTurnModeSwitch;
  };
  const sendMode = async (id: string, request: ModeRequest, machine: string, strict = false): Promise<PermissionMode | undefined> => {
    patchRequest(id, request, { state: "sending" });
    try {
      const effective = await source.permissions!.setMode(machine, id, request.mode);
      patchRequest(id, request, { state: "applied", effective });
      return effective;
    } catch (error) {
      // Busy: the thread was not idle after all. Keep waiting for its next idle moment unless caller requires immediate success.
      if (!strict && (error as { code?: string } | null)?.code === "busy") {
        patchRequest(id, request, { state: "held" });
        return undefined;
      }
      dropRequest(id, request);
      throw error;
    }
  };
  effect(() => {
    const id = selectedId();
    const location = summary()?.location;
    const request = id ? requestedModes()[id] : undefined;
    const quiet = modeIdle();
    if (!id || !location || !request) return;
    if (!quiet && request.state === "held") untracked(() => patchRequest(id, request, { state: "waiting" }));
    else if (quiet && request.state === "waiting") {
      untracked(() => void sendMode(id, request, location.machineId).catch(() => heldNotice.set("无法切换模式，当前模式未改变")));
    }
  });
  const modePicker = computed(() => {
    const id = selectedId();
    const location = summary()?.location;
    if (!id || !location || !source.permissions) return null;
    const asked = requestedModes()[id];
    const live = asked && asked.from === location.mode ? asked : null;
    const applied = live?.state === "applied" && live.effective;
    const shown = modeView(applied ? MODE_LABEL[applied] : location.mode, capsOf(location.machineId, location.runtime), live && !applied ? live.mode : null);
    return shown && { ...shown, waiting: !!shown.pending && (live?.state === "waiting" || live?.state === "held"), canChange: canChangeMode() };
  });
  /** The mode a thread's cards show: capped by its runtime's cap on its machine, as the composer's pill is. */
  const modeLabelOf = (location: { machineId: string; runtime: string; mode: string }) =>
    shownModeLabel(location.mode, capsOf(location.machineId, location.runtime));
  /** What a runtime advertises for permissions on a machine; null when it advertises none. */
  const permissionCaps = (machine: string, runtime: string) => capsOf(machine, runtime);
  // 完全放行 is confirmed once per thread, for this session only: nothing here is saved.
  const fullAccessThreads = signal<ReadonlySet<string>>(new Set());
  const fullAccessConfirmed = () => { const id = selectedId(); return id !== null && fullAccessThreads().has(id); };
  const confirmFullAccess = () => {
    const id = selectedId();
    if (id) fullAccessThreads.update((all) => new Set([...all, id]));
  };
  const changeMode = async (mode: PermissionMode, options?: { immediate?: boolean }): Promise<PermissionMode | undefined> => {
    const id = selectedId();
    const location = summary()?.location;
    if (!id || !location || !canChangeMode()) throw new Error("settings unavailable");
    if (!offers.mode(capsOf(location.machineId, location.runtime), mode)) throw new Error("mode unavailable");
    if (parseMode(location.mode) === mode && !modePicker()?.pending) return modePicker()?.effective ?? mode;
    const immediate = options?.immediate === true;
    const tryNow = immediate || modeIdle() || supportsMidTurnModeSwitch();
    const request: ModeRequest = { mode, from: location.mode, state: tryNow ? "sending" : "waiting" };
    requestedModes.update((all) => ({ ...all, [id]: request }));
    if (tryNow) return await sendMode(id, request, location.machineId, immediate);
    return undefined;
  };

  /** A runtime change (§10.3) needs a source that sends it and an idle thread: the writer rejects it as `busy` while a run, a pending
   * approval or a dispatch is in progress, so it is not offered then. */
  /** An accepted switch the thread's signed header does not show yet: its epoch is still the old one, so another switch would be refused. */
  const runtimeSwitchPending = () => {
    const id = selectedId();
    const pending = id ? pendingRuntimeSwitches()[id] : undefined;
    if (!id || !pending) return false;
    const snapshot = snapshotSummary();
    const writer = snapshot?.id === id ? snapshot.writerSettings : summary()?.writerSettings;
    return pending.writerRecord === writer?.record;
  };
  const canSwitchRuntime = () => !!source.switchThreadRuntime && canChangeSettings() && modeIdle() && !runtimeSwitchPending();
  /** The source could switch the runtime but the thread is not idle: the pickers say so instead of hiding the option unexplained. */
  const runtimeSwitchBusy = () => !!source.switchThreadRuntime && canChangeSettings() && !modeIdle();
  /** Selects another runtime for the thread's next turn, against the runtime epoch its verified header shows. The thread, its
   * history and its writer stay; the new settings apply from the next turn. Rejects when the writer refuses (the selection then
   * stays as it was). */
  const switchRuntime = async (choice: ModelChoice, profile?: ProfileId) => {
    const id = selectedId();
    if (!id || !source.switchThreadRuntime || !canSwitchRuntime()) throw new Error("runtime switch unavailable");
    const { model, effort, fast } = choice;
    const writerRecord = ledger.metadata(id, "summary")?.writerSettings?.record;
    // A runtime that runs only under a profile is switched to only with the profile the person consented to on the switch
    // confirmation; the source checks it against the writer's inventory again before signing.
    const profileArgs: [ProfileId?] = profile === undefined ? [] : [profile];
    const pause = paused.openPause();
    const settings = { ...(model && { model }), ...(effort && { effort }), ...(fast !== undefined && { fast }) };
    // At a usage pause the switch names it, and ends it (§10.3).
    if (pause?.thread === id) {
      await source.pausedActions!.switchAtPause(id, summary()?.runtimeEpoch ?? 0, runtimeId(choice.runtime), pause.pauseId,
        settings, ...profileArgs);
    } else {
      await source.switchThreadRuntime(id, summary()?.runtimeEpoch ?? 0, runtimeId(choice.runtime), settings, ...profileArgs);
    }
    if (ledger.metadata(id, "summary")?.writerSettings?.record !== writerRecord) return;
    legacySettings.update(all => {
      if (!(id in all)) return all;
      const { [id]: _dropped, ...rest } = all;
      return rest;
    });
    // Accepted: the picker shows the new runtime now, until the header says it.
    pendingRuntimeSwitches.update(all => ({ ...all, [id]: { choice, writerRecord } }));
  };

  // ── Execution profile of the open thread (§§3.3, 5.9) ────────────────────────────────────────────────────────────
  /** The explainer of the open thread's profile chip or marker, and the adoption confirmation it leads to: one per window, for
   * the thread it was opened on, with the header state it showed. Opening another thread closes it. */
  // ── thread fork (docs/protocol.md, Thread fork) ───────────────────────────
  /** The writer that would fork this thread: only an owned, writable thread that is not imported, a child or a scratch
   * one, whose writer advertises `threadFork: true` and is reachable. */
  const forkWriter = (thread: ThreadSummary | null | undefined): Machine | undefined => {
    if (!thread || !source.threadFork || source.readOnly || thread.writerRevoked || isImported(thread) || thread.parentThreadId ||
        thread.relationshipHeader?.codexChild || thread.location.scratch || connection() !== "connected") return;
    const writer = machine(thread.location.machineId);
    return writer?.threadFork === true && (writer.online || writer.presenceUnknown === true) ? writer : undefined;
  };
  const noForks: ReadonlyMap<string, ForkKind> = new Map();
  const forkables = computed(() => forkWriter(summary()) && loadedId() === selectedId() && !readOnly()
    ? forkableMessages(items(), activeRun()) : noForks);
  /** Whether a message offers 从这里分叉, and also 从这里重新开始. */
  const forkKind = (itemId: string): ForkKind | undefined => forkables().get(itemId);
  type ForkSheetState = {
    source: ThreadId; item: string; restart: boolean; preview: ForkPreview | null; mode: PermissionMode;
    workspace: "shared" | "worktree"; archive: boolean; busy: boolean; error?: string; descriptor?: { thread: string; nonce: string };
    /** The dirty-checkout rule chose the new worktree, and the person has not chosen since. */
    dirtyDefault: boolean;
  };
  const forkSheet = signal<ForkSheetState | null>(null);
  /** What a fork's draft could not carry, by the fork's id, until its first message is sent. */
  const forkReattach = signal<ReadonlyMap<ThreadId, readonly string[]>>(new Map());
  const forkThreadOf = (id: ThreadId) => threads().find((t) => t.id === id) ?? (summary()?.id === id ? summary() ?? undefined : undefined);
  const forkProject = (thread: ThreadSummary) =>
    registeredProjects().find((p) => p.machineId === thread.location.machineId && p.id === thread.location.projectId);
  /** A fork runs in a project's checkout or a new worktree, never in a scratch directory. */
  const forkCaps = (writer: Machine | undefined) => ({ worktree: writer?.worktreeWorkspace === true, scratch: false });
  const updateFork = (patch: Partial<ForkSheetState>) => forkSheet.update((sheet) => sheet && { ...sheet, ...patch });
  /** What the open fork sheet shows, from the source as it is now. */
  const forkView = () => {
    const sheet = forkSheet();
    const thread = sheet && forkThreadOf(sheet.source);
    if (!sheet || !thread) return null;
    const writer = forkWriter(thread);
    const runtime = runtimeId(thread.location.runtime);
    const profile = runtimeProfile(runtime);
    const modes = forkModes(capsOf(thread.location.machineId, thread.location.runtime),
      profile ? "approval_required" : thread.location.permissionMode);
    const caps = forkCaps(writer);
    return {
      ...sheet, title: thread.title, runtime: thread.location.runtime, modes,
      /** Empty on a machine without worktrees: there is nothing to choose. */
      workspaces: caps.worktree ? workspaceOptions(caps) : [],
      dirtyDefault: sheet.dirtyDefault && sheet.workspace === "worktree",
      consent: profile && writer ? consentSheet(profile, writer.name, { kind: "fork", thread: thread.title },
        machineRelaysQuestions(writer, profile)) : undefined,
      ready: !!writer && !!sheet.preview && modes.includes(sheet.mode) && !sheet.busy,
    };
  };
  const openFork = async (itemId: string, restart: boolean) => {
    const thread = summary();
    const writer = forkWriter(thread);
    if (!thread || !writer || !forkKind(itemId) || forkSheet()) return;
    const profile = runtimeProfile(runtimeId(thread.location.runtime));
    const modes = forkModes(capsOf(thread.location.machineId, thread.location.runtime),
      profile ? "approval_required" : thread.location.permissionMode);
    // The new-thread default: what was last created for this project here, else a worktree when the checkout is dirty.
    const { projectId, machineId } = thread.location;
    const chosen = defaultWorkspaceChoice(forkProject(thread), forkCaps(writer),
      projectId ? workspaceChoices.get(machineId, projectId) : undefined);
    const opened: ForkSheetState = { source: thread.id, item: itemId, restart, preview: null, mode: modes.at(-1) ?? "read_only",
      workspace: chosen.choice === "worktree" ? "worktree" : "shared", dirtyDefault: chosen.reason === "dirty", archive: false, busy: false };
    forkSheet.set(opened);
    const preview = await source.threadFork!.preview(thread.id, itemId).catch(() => undefined);
    const now = forkSheet();
    if (!now || now.source !== opened.source || now.item !== itemId) return;
    if (preview) updateFork({ preview });
    else updateFork({ error: forkRefusal("invalid") });
  };
  const closeFork = () => { if (!forkSheet()?.busy) forkSheet.set(null); };
  const confirmFork = async () => {
    const view = forkView();
    const thread = view && forkThreadOf(view.source);
    if (!view || !thread || !view.ready || !view.preview) return;
    const preview = view.preview;
    const profile = runtimeProfile(runtimeId(thread.location.runtime));
    updateFork({ busy: true });
    forkSheet.update((sheet) => sheet && { ...sheet, error: "" });
    const outcome = await source.threadFork!.fork(view.source, {
      item: view.item, expectedRuntimeEpoch: thread.runtimeEpoch ?? 0, mode: view.mode, ...(profile && { profile }),
      ...workspaceField(view.workspace, forkCaps(forkWriter(thread))),
    }, view.descriptor).catch(() => ({ ok: false as const, reason: "failed", descriptor: view.descriptor }));
    if (disposed) return;
    if (!outcome.ok) {
      updateFork({ busy: false, ...(outcome.descriptor && { descriptor: outcome.descriptor }),
        error: outcome.reason === "unconfirmed" ? "还没有收到确认；再试一次会接着同一个请求。" : forkRefusal(outcome.reason) });
      return;
    }
    const { projectId, machineId } = thread.location;
    if (view.workspaces.length && projectId) workspaceChoices.remember(machineId, projectId, view.workspace);
    forkSheet.set(null);
    const created = outcome.threadId;
    if (preview.reattach.length) forkReattach.update((all) => new Map(all).set(created, preview.reattach));
    // The fork is shown as made before, and whatever happens to, the archive step.
    await open(created);
    if (selectedId() === created && preview.draft && !draft().trim()) {
      draft.set(preview.draft);
      if (preferences.state().value.account.syncDrafts) {
        void source.publishDraft?.(created, { text: preview.draft, refs: [], attachments: [] }).catch(() => {});
      }
    }
    if (view.restart && view.archive && !forkThreadOf(view.source)?.archived && !await setArchived(view.source, true)) {
      setFailure(view.source, FORK_COPY.archiveFailed);
    }
  };
  /** The source of the open thread, from its own verified header; ignored when the source here has another writer. */
  const forkOrigin = computed(() => {
    const thread = summary();
    const origin = thread?.forkedFrom;
    if (!thread || !origin) return;
    const from = threads().find((t) => t.id === origin.sourceThread);
    return from && from.location.machineId !== thread.location.machineId ? undefined : origin;
  });
  const forkHeader = () => {
    const origin = forkOrigin();
    if (!origin) return;
    const from = threads().find((t) => t.id === origin.sourceThread);
    return {
      title: forkedFromTitle(from?.title ?? "另一线程"),
      chip: origin.seed === "none" ? FORK_COPY.blankChip : FORK_COPY.excerptChip,
      ...(from && { open: () => void open(origin.sourceThread, false, origin.anchor) }),
    };
  };
  /** Attempts of the open thread that have a settlement notice: their uncertain card has no choice left. */
  const forkSettled = computed(() => new Set(items().flatMap((item) =>
    item.kind === "notice" && item.fork?.code === "fork_seed_settled" ? [item.fork.attempt] : [])));
  const forkSettling = signal<{ attempt: string; busy: boolean; error?: string } | null>(null);
  const canSettleFork = () => !!forkWriter(summary()) && !readOnly();
  const settleFork = async (item: string, attempt: string, choice: "resend" | "without") => {
    const thread = selectedId();
    if (!thread || !canSettleFork() || forkSettling()?.busy) return;
    forkSettling.set({ attempt, busy: true });
    const outcome = await source.threadFork!.settle(thread, item, attempt, choice).catch(() => ({ ok: false as const, reason: "failed" }));
    if (!disposed) forkSettling.set(outcome.ok ? null : { attempt, busy: false, error: forkSettleRefusal(outcome.reason) });
  };

  const profileExplainer = signal<{ thread: ThreadId; writer: MachineId; step: "explain" | "adopt"; epoch: number; runtime: string; recorded: boolean } | null>(null);
  effect(() => {
    const open = profileExplainer();
    if (open && (open.thread !== selectedId() || view() !== "thread")) profileExplainer.set(null);
  });
  /** What the last adoption press of a thread got, while that thread is open. */
  const adoptionNotice = signal<{ thread: ThreadId; text: string; busy?: true } | null>(null);
  const threadProfile = () => summary()?.executionProfile;
  const profileChip = () => { const profile = threadProfile(); return profile ? threadProfileChip(profile) : undefined; };
  const profileMachine = () => { const location = summary()?.location; return location ? machine(location.machineId) : null; };
  /** Adoption is signed only from a thread this device can write to, through a source that has the port. */
  const canAdoptProfile = () => {
    const id = selectedId();
    return !!source.adoptThreadProfile && id !== null && !threadBusy().has(id) && settled() && !readOnly() && view() === "thread" &&
      connection() === "connected";
  };
  const adoptionOffer = () => {
    const profile = threadProfile();
    const host = profileMachine();
    return profile?.kind === "missing" && host ? profileOffer(host, profile.runtime) : undefined;
  };
  const profileExplainerView = () => {
    const profile = threadProfile();
    if (!profile) return undefined;
    return threadProfileExplainer(profile, { machine: machineLabel(summary()!.location.machineId), offer: adoptionOffer(), writable: canAdoptProfile(),
      relaysQuestions: profile.kind === "valid" && machineRelaysQuestions(profileMachine() ?? undefined, profile.profile) });
  };
  const openProfileExplainer = () => {
    const id = selectedId();
    const profile = threadProfile();
    const writer = summary()?.location.machineId;
    if (!id || !writer || !profile || profileExplainer()) return;
    profileExplainer.set({ thread: id, writer, step: "explain", epoch: summary()?.runtimeEpoch ?? 0,
      runtime: profile.kind === "missing" ? profile.runtime : "", recorded: profile.kind === "missing" && profile.recorded });
  };
  /** The confirmation is current while the thread, its runtime, its epoch and its header's profile state are the ones it named. */
  const adoptionCurrent = (open: NonNullable<ReturnType<typeof profileExplainer>>) => {
    const profile = threadProfile();
    return open.thread === selectedId() && open.writer === summary()?.location.machineId && profile?.kind === "missing" && profile.runtime === open.runtime &&
      profile.recorded === open.recorded && (summary()?.runtimeEpoch ?? 0) === open.epoch;
  };
  const requestAdoption = () => {
    const open = profileExplainer();
    const offer = adoptionOffer();
    if (!open || !adoptionCurrent(open) || !offer?.offered || !canAdoptProfile()) return;
    profileExplainer.set({ ...open, step: "adopt" });
  };
  /** The full adoption confirmation, or `changed` once the thread is no longer the one it described (nothing is signed then). */
  const adoptionView = (): { kind: "ready"; confirmation: ReturnType<typeof adoptionConfirmation> } | { kind: "changed" } | null => {
    const open = profileExplainer();
    if (!open || open.step !== "adopt") return null;
    const offer = adoptionOffer();
    if (!adoptionCurrent(open) || !offer?.offered || !canAdoptProfile()) return { kind: "changed" };
    const id = summary()!.location.machineId;
    return { kind: "ready", confirmation: adoptionConfirmation({
      thread: summary()!.title, machine: machineLabel(id), runtime: runtimeLabel(open.runtime), recorded: open.recorded,
      queued: queued().length, relaysQuestions: machineRelaysQuestions(profileMachine() ?? undefined, offer.profile),
    }) };
  };
  /** Signs the adoption the person confirmed: re-checked against the thread's current verified state, a new command id each press. */
  const confirmAdoption = async (): Promise<void> => {
    const open = profileExplainer();
    const offer = adoptionOffer();
    if (!open || open.step !== "adopt" || !source.adoptThreadProfile) return;
    profileExplainer.set(null);
    if (!adoptionCurrent(open) || !offer?.offered || !canAdoptProfile()) {
      adoptionNotice.set({ thread: open.thread, text: adoptionOutcomeText("changed", runtimeLabel(open.runtime)) });
      return;
    }
    holdThread(open.thread, true);
    adoptionNotice.set({ thread: open.thread, text: "正在记录执行配置…", busy: true });
    let code: string | undefined;
    try {
      await source.adoptThreadProfile(open.thread, { expectedRuntime: open.runtime, expectedRuntimeEpoch: open.epoch, profile: offer.profile });
    } catch (error) {
      const failure = error as { result?: { reason?: unknown }; code?: unknown };
      code = typeof failure.result?.reason === "string" ? failure.result.reason : typeof failure.code === "string" ? failure.code : "unknown";
    } finally { holdThread(open.thread, false); }
    if (!disposed && adoptionNotice()?.thread === open.thread) adoptionNotice.set({ thread: open.thread, text: adoptionOutcomeText(code, runtimeLabel(open.runtime)) });
  };
  const adoptionNoticeText = () => { const notice = adoptionNotice(); return notice && notice.thread === selectedId() ? notice : undefined; };

  /** 查看审批 on a profile subtask waiting for its source approval: opens the parent thread and brings its spawn approval card into view
   * with the keyboard focus. False when no such card waits now (the next turn raises a new one). */
  const openTaskApproval = async (parent: ThreadId, task: string, attempt: string): Promise<boolean> => {
    if (selectedId() !== parent) await open(parent);
    if (selectedId() !== parent || !settled()) return false;
    const id = approvalForTask(items(), task, attempt);
    if (!id) return false;
    revealRequest.set({ threadId: parent, itemId: id });
    setCard(id, { focusRequest: Date.now() });
    return true;
  };

  const failedUploads = computed(() => attachments().filter((a) => a.status === "failed").length);

  /** Whether Send is refused because the selected thread's run and queue are still loading: the
   * delivery mode (send, steer or queue) depends on them, so nothing is planned until it has settled.
   * The composer keeps the draft and says so. */
  const refuseUnsettled = () => {
    if (settled()) return false;
    heldNotice.set(LOADING_NOTICE);
    return true;
  };

  /** What Send does with `text` now: where it goes and how (Enter: `queue` false; ⌘Enter: true). */
  const waitingForLogin = () => summary()?.location.runtime === LOGIN_PROBE_RUNTIME.label && codexProbeFailed(profileMachine());
  const plan = (text: string, queue: boolean): SendPlan | null => {
    const id = selectedId();
    if (!id || readOnly() || waitingForLogin() || refuseUnsettled()) return null;
    const target = replyTarget();
    const quoted = quotes().filter((quote) => !quote.ref).map((q) => (q.snapshot ?? q.label).split("\n").map((line) => `> ${line}`).join("\n")).join("\n>\n");
    // Before the run id is known (a turn was just sent) nothing can be steered: the message queues.
    const mode: DeliveryMode = limits.gated() || (queue && working()) ? "queue"
      : target ? "reply" : generating() ? "steer" : working() ? "queue" : "send";
    return {
      threadId: id,
      text,
      rawDraft: draft(),
      body: quoted ? `${quoted}\n\n${text}`.trimEnd() : text,
      quotes: quotes(),
      replyTo: target,
      mode,
      duringRun: queue ? "queue" : "steer",
      expectedRun: activeRun(),
      attachmentIds: attachments().map((a) => a.id),
    };
  };

  /** A message the source refused as stale: the draft, chips and attachments come back (onto the
   * thread's saved draft when it is no longer open) and the composer says why. */
  const restore = (p: SendPlan, list: PendingAttachment[], why: string | null, restoreComposer = true): boolean => {
    if (selectedId() === p.threadId) {
      let restoredList = false;
      if (restoreComposer) {
        if (!activeDraft() && !draft().trim()) draft.set(p.text);
        if (!replyTarget()) replyTarget.set(p.replyTo);
        if (quotes().length === 0) quotes.set(p.quotes);
        restoredList = attachments().length === 0 && list.length > 0;
        if (restoredList) attachments.set(list);
      }
      if (why !== null) heldNotice.set(why);
      return restoredList;
    }
    if (restoreComposer && !drafts.has(p.threadId)) {
      drafts.set(p.threadId, { text: p.text, replyTarget: p.replyTo, quotes: p.quotes, ...(list.length ? { attachments: list } : {}) });
      return list.length > 0;
    }
    return false;
  };

  /** Where a planned message goes in this thread's own timeline, or null (a subtask reply, or nothing sent). */
  const routedAs = (p: SendPlan): Echo["mode"] | null => {
    if (p.replyTo) return null;
    if (limits.gated()) return "queue";
    if (p.mode === "queue") return working() ? "queue" : "send";
    if (p.mode === "steer") return p.expectedRun ? "steer" : generating() ? "queue" : "send";
    return p.mode === "send" ? "send" : null;
  };
  const isBusyRefusal = (error: unknown): boolean =>
    (error instanceof CommandOutcomeError && error.result.outcome === "rejected" && error.code === "busy") ||
    (error instanceof ProtocolError && !(error instanceof CommandNotSubmittedError) && error.code === "busy");
  /** Sends a planned message with these attachments, the way the plan says. */
  const dispatch = async (
    p: SendPlan,
    list: PendingAttachment[],
    wasWorking: boolean,
    onPrepared?: MessagePrepared,
    onAnswerPrepared?: AnswerPrepared,
    onModeChange?: (mode: Echo["mode"]) => void,
  ): Promise<void> => {
    const refs = p.quotes.flatMap(({ ref, label }) => ref ? [{ ref, label }] : []);
    const referenceLinks = refs.length ? refs : undefined;
    const reply = (target: ReplyTarget) => sendSubtaskReply(p.threadId, target.subtaskId,
      () => source.replyToSubtask(p.threadId, target.subtaskId, p.body, list, referenceLinks, onAnswerPrepared));
    const sendQueue = () => p.replyTo
      ? sendSubtaskReply(p.threadId, p.replyTo.subtaskId, () => source.queue(p.threadId, p.body, p.replyTo!, list, referenceLinks))
      : source.queue(p.threadId, p.body, undefined, list, referenceLinks, onPrepared);
    const sendWithBusyFallback = async () => {
      try {
        await source.sendMessage(p.threadId, p.body, list, referenceLinks, onPrepared);
      } catch (error) {
        if (!isBusyRefusal(error)) throw error;
        // A run started concurrently on the daemon: retry once via queue so the message never bounces.
        onModeChange?.("queue");
        await sendQueue();
      }
    };
    // A limit can arrive while the message waits for its attachments.
    if (limits.gated()) {
      onModeChange?.("queue");
      await sendQueue();
      return;
    }
    switch (p.mode) {
      case "reply":
        await reply(p.replyTo!);
        return;
      case "steer": {
        const recoverSteer = async () => {
          const sameThread = selectedId() === p.threadId;
          if (sameThread && generating()) {
            onModeChange?.("queue");
            await sendQueue();
          } else {
            onModeChange?.("send");
            await sendWithBusyFallback();
          }
        };
        if (!p.expectedRun) {
          await recoverSteer();
          return;
        }
        try {
          await source.steer(p.threadId, p.body, list, p.expectedRun, referenceLinks, onPrepared, p.duringRun);
        } catch (error) {
          if (error instanceof StaleRunError) {
            const currentRun = selectedId() === p.threadId ? activeRun() : null;
            // If another run replaced the target turn, preserve the explicit stale-run refusal.
            // If the turn simply ended or had no confirmed run id yet, recover smoothly.
            const replacedByAnotherRun = currentRun !== null && currentRun !== p.expectedRun;
            if (!replacedByAnotherRun) {
              await recoverSteer();
              return;
            }
          }
          throw error;
        }
        return;
      }
      case "queue":
        // The run it was to wait for has ended: it is due now, to the same place.
        if (!wasWorking && !limits.gated()) {
          if (p.replyTo) { await reply(p.replyTo); return; }
          onModeChange?.("send");
          await sendWithBusyFallback();
          return;
        }
        await sendQueue();
        return;
      case "send":
        await sendWithBusyFallback();
        return;
    }
  };

  /** Sends a planned message the way the plan says, showing it in its thread at once: a pending echo
   * (a queued one in the queued list) that the signed record replaces. A definitive failure
   * restores the composer. An unconfirmed send uses the recovery action until a signed outcome. */
  const deliver = async (p: SendPlan, list: PendingAttachment[], failureNotice: string | null = null) => {
    composerDrafts?.open(p.threadId);
    const currentDraft = composerDrafts?.get(p.threadId) ?? activeDraft();
    const matchesDraft = draft() === p.rawDraft && p.rawDraft.trim() === p.text;
    const takenTake = matchesDraft ? currentDraft?.take(draftEditor) : undefined;
    const takenDetached = matchesDraft ? undefined : currentDraft?.stageDetached(p.rawDraft || p.text);
    const taken = takenTake ?? takenDetached;
    if (!currentDraft && matchesDraft) paneDraft.set("");
    const wasWorking = working();
    const mode = routedAs(p);
    let effectiveMode = mode;
    const startedAwait = Boolean(mode !== null && mode !== "queue");
    const links = p.quotes.flatMap(({ ref, label }) => ref ? [{ ref, label }] : []);
    const echo: Echo | undefined = mode === null ? undefined : {
      id: `local:echo:${++nextEcho}`, thread: p.threadId, md: p.body, mode, status: "sending",
      retry: { plan: p, attachments: list },
      ...(links.length && { refs: links }),
      // The echo describes the picked files. Only the writer's record can make these into preview actions.
      ...(list.length && { attachments: list.map(a => ({ name: a.name, size: sizeLabel(a.bytes), mime: a.mime })) }),
    };
    if (echo) {
      batch(() => {
        // A failed row of an earlier try is replaced by this one.
        echoes.update(rows => [...rows.filter(row => !(row.thread === p.threadId && row.status === "failed")), echo]);
        if (startedAwait) beginAwait(p.threadId);
      });
    }
    try {
      await dispatch(p, list, wasWorking, async (item, command) => {
        if (echo) setEcho(echo.id, { item });
        if (!command) return;
        if (!taken || !source.composerDraftStorage?.stage) {
          throw new CommandNotSubmittedError("Composer recovery storage is unavailable", undefined, "draft_unavailable");
        }
        await taken.prepare({
          ...command,
          chips: [
            ...list.map(({ name }) => ({ kind: "attachment" as const, label: name })),
            ...p.quotes.map(({ label }) => ({ kind: "reference" as const, label })),
          ],
        });
      }, taken ? taken.prepare : undefined, (nextMode) => {
        effectiveMode = nextMode;
        if (echo) setEcho(echo.id, { mode: nextMode, item: undefined });
      });
    } catch (error) {
      const staleRun = p.mode === "steer" && error instanceof StaleRunError;
      const rejected = !taken || !taken.staged() || staleRun ||
        (error instanceof CommandOutcomeError && error.result.outcome === "rejected") ||
        error instanceof CommandNotSubmittedError;
      const keepEchoFailed = Boolean(echo && rejected && !staleRun && effectiveMode !== "queue");
      let restoration: Promise<void> | undefined;
      batch(() => {
        if (echo) {
          if (!keepEchoFailed) dropEcho(echo.id);
          else setEcho(echo.id, { status: "failed" });
          if (startedAwait) endAwait(p.threadId);
        }
        if (rejected) {
          restoration = takenTake
            ? takenTake.rejected()
            : takenDetached?.rejected(!keepEchoFailed && Boolean(p.rawDraft || p.text));
          const notice = p.replyTo ? failureNotice : composerSendNotice(error, false) ?? failureNotice;
          const kept = restore(p, list, staleRun ? "要插话的那一轮已经结束，消息没有发送" : notice, matchesDraft);
          if (!kept && !keepEchoFailed) revokePendingList(list);
        } else {
          revokePendingList(list);
          if (selectedId() === p.threadId && !p.replyTo) {
            heldNotice.set(composerSendNotice(error, true));
          }
        }
      });
      await restoration;
      if (!rejected && taken) {
        taken.unconfirmed();
        if (selectedId() === p.threadId && subtaskReplyFailure()?.surface === "composer") subtaskReplyFailure.set(null);
        throw new UnconfirmedComposerSend(error);
      }
      if (!staleRun) throw error;
      return;
    }
    const clear = taken?.accepted();
    revokePendingList(list);
    if (echo && echoes().some(row => row.id === echo.id)) {
      if (effectiveMode === "queue") {
        // The queue update replaces it; if none comes the queued list is the truth.
        echoTimers.set(echo.id, setTimeout(() => dropEcho(echo.id), 10_000));
        if (startedAwait) armAwait(p.threadId);
      } else {
        batch(() => { setEcho(echo.id, { status: "accepted" }); armAwait(p.threadId); });
      }
    } else if (startedAwait && effectiveMode === "queue") {
      armAwait(p.threadId);
    }
    await clear;
  };

  /** The composer's chips (reply target, quotes, attachments) go with the message. */
  const consume = () => {
    const list = attachments();
    batch(() => {
      replyTarget.set(null);
      quotes.set([]);
      if (subtaskReplyFailure()?.surface === "composer") subtaskReplyFailure.set(null);
      attachments.set([]);
      heldNotice.set(null);
    });
    return list;
  };

  /** When this client last sent a message: 播报 does not announce the run the person's own send starts. */
  let sentAt = 0;
  const send = (text: string, queue: boolean) => {
    sentAt = Date.now();
    const failed = firstMessage();
    // A first message that could not be sent has no thread to send to: Send starts it again.
    if (failed?.status === "failed") return retryFirstMessage(failed, text);
    const p = plan(text, queue);
    if (!p) return Promise.resolve();
    // Only clear 待做 / 待验收 / 已完成 status once the send plan is accepted.
    retainedReview.update((set) => {
      if (!set.has(p.threadId)) return set;
      const next = new Set(set);
      next.delete(p.threadId);
      return next;
    });
    const current = threads().find((t) => t.id === p.threadId);
    if (current && current.workStatus != null && canWorkStatus(p.threadId) && connection() === "connected") {
      void setWorkStatus(p.threadId, null).catch(() => {});
    }
    return deliver(p, consume());
  };
  const submit = (text: string) => send(text, preferences.state().value.account.duringRun === "queue");
  // The alternate shortcut keeps both behaviors available while the agent is running.
  const submitAlternate = (text: string) => send(text, preferences.state().value.account.duringRun !== "queue");

  /** Uploads still to finish before a message can carry the chips (not yet encrypted). */
  const uploadsOpen = () => attachments().some((a) => a.status !== "encrypted");

  const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
  /** Why a held message can no longer go as planned (it is then not sent at all), or null. */
  const stale = (p: SendPlan): string | null => {
    if (selectedId() !== p.threadId) return "已切换线程，消息没有发送";
    if (waitingForLogin()) return "登录状态暂时无法确认，消息没有发送，请重新检测后再发送";
    if (draft() !== p.rawDraft || draft().trim() !== p.text) return "发送后改了文字，消息没有发送，请重新发送";
    if ((replyTarget()?.subtaskId ?? null) !== (p.replyTo?.subtaskId ?? null)) return "发送后改了回复对象，消息没有发送，请重新发送";
    if (!sameIds(quotes().map((q) => q.id), p.quotes.map((q) => q.id))) return "发送后改了引用，消息没有发送，请重新发送";
    if (!sameIds(attachments().map((a) => a.id), p.attachmentIds)) return "发送后改了附件，消息没有发送，请重新发送";
    // The subtask is looked up in the thread's state, not in the loaded window of its timeline.
    if (p.replyTo && !summary()?.subtasks.some((t) => t.id === p.replyTo!.subtaskId)) return "要回复的子任务已不在这个线程，消息没有发送";
    // A steer goes into the running turn or not at all: a usage limit that paused the turn meanwhile does not queue it instead.
    if (p.mode === "steer" && limits.gated()) return "要插话的那一轮已因用量上限暂停，消息没有发送";
    return null;
  };
  /** Settles a message held for its uploads: sends it as planned once every chip is encrypted. A
   * failed upload, or a change to its destination, text, quotes or attachments since Send, drops
   * the hold and says why; the draft and the chips stay. */
  const settleWaiting = () => {
    const p = waitingSend();
    if (!p) return;
    if (attachments().some((a) => a.status === "failed")) {
      batch(() => {
        waitingSend.set(null);
        heldNotice.set("有附件上传失败，消息没有发送");
      });
      return;
    }
    if (uploadsOpen()) return;
    const why = stale(p);
    if (why) {
      batch(() => {
        waitingSend.set(null);
        heldNotice.set(why);
      });
      return;
    }
    waitingSend.set(null);
    const list = consume();
    void deliver(p, list, "消息发送失败。").catch(() => {});
  };

  const childSecretRoute = (shown: SecretItem) => {
    const thread = loadedId();
    const snapshot = summary();
    const resolve = source.commandActions?.resolveChildSecret?.bind(source.commandActions);
    const row = sourceRow(shown.id);
    const current = row?.item;
    const binding = shown.binding;
    if (!thread || thread !== selectedId() || !settled() || view() !== "thread" || !readOnlyChild() ||
        source.readOnly || snapshot?.writerRevoked || isImported(snapshot) || connection() !== "connected" ||
        shown.state !== "waiting" || !binding || !row || row.threadId !== thread || row.tentative ||
        current?.kind !== "secret" || current.state !== "waiting" || !current.binding ||
        current.machine !== shown.machine || !sameSecretBinding(current.binding, binding) ||
        !resolve || !source.commandActions?.canResolveChildSecret?.(thread, shown.id, binding)) return;
    return { thread, binding, resolve };
  };

  const resolveChildSecret = async (item: SecretItem, decision: SecretDecision) => {
    const route = childSecretRoute(item);
    if (!route || !claimDecision(item.id)) return;
    clearCard(item.id);
    try {
      await route.resolve(route.thread, item.id, route.binding, decision);
    } catch {
      // The request stays waiting until its verified writer updates it. Error details could contain private data.
      if (loadedId() === route.thread && childSecretRoute(item)) setCard(item.id, { decisionFailed: true });
    } finally {
      releaseDecision(item.id);
    }
  };
  /** The runtime, model and effort an item of the open thread ran with: those in force where it first appeared in the records
   * (data/run-labels.ts), never the thread's current setting. Empty when the source records none for that place. */
  const runLabelOf = (item: string): RunLabel => {
    const row = sourceRow(item);
    return labelAt(summary()?.runLabels, row && firstPoint(row.position));
  };
  const timelineSource = (item: string): TimelineSource | undefined => {
    if (!source.previewTimelineReference || readOnly() || connection() !== "connected" || loadedId() !== selectedId()) return;
    const pos = sourceRow(item)?.position;
    if (!pos || pos.seq < 1 || pos.epoch > 0 && pos.seq === 1) return;
    return { item, sourceEpoch: pos.epoch, sourceSeq: pos.seq };
  };
  const isCurrentSource = (expected: TimelineSource) => {
    const current = timelineSource(expected.item);
    return current?.sourceEpoch === expected.sourceEpoch && current.sourceSeq === expected.sourceSeq;
  };
  const canQuoteMessage = (id: string) => {
    if (readOnly()) return false;
    if (!source.previewTimelineReference) return true;
    const item = sourceRow(id)?.item;
    return !!timelineSource(id) && (item?.kind === "user" || item?.kind === "assistant" && !item.streaming && !item.interrupted);
  };
  const openTimelineReference = (id: string, type: "terminal" | "message_text") => {
    const thread = loadedId();
    const timeline = timelineSource(id);
    const preview = source.previewTimelineReference;
    if (!thread || !timeline || !preview) return;
    const label = type === "terminal" ? "终端输出" : "消息原文";
    messageSelection.set(null);
    return loadReferencePreview({ label, source: { id, type, label, timeline } },
      () => preview.call(source, thread, timeline, type));
  };
  const selectMessageText = (itemId: string, text: string, raw?: { start: number | undefined }) => {
    if (!canQuoteMessage(itemId)) return;
    if (!text.length) {
      if (messageSelection()?.itemId === itemId) messageSelection.set(null);
      return;
    }
    const source = timelineSource(itemId);
    if (!source) {
      messageSelection.set({ itemId, text });
      return;
    }
    const row = sourceRow(itemId)?.item;
    if (row?.kind !== "user" && row?.kind !== "assistant") return;
    // NSH offsets in rendered Markdown refer to rendered text. Formatting can produce a
    // selected string that appears verbatim at a different position in the original.
    const preview = referencePreview()?.source;
    if (raw && (preview?.type !== "message_text" || preview.timeline?.item !== itemId ||
        !isCurrentSource(preview.timeline))) return;
    const hasMarkup = /[\r\n\t\\`*_~<>&[\]$|]/.test(row.md) ||
      /^ {0,3}(?:#{1,6}|[-+>]|[0-9]{1,9}[.)])(?:\s|$)/.test(row.md) || /https?:\/\//i.test(row.md);
    const at = raw || !hasMarkup ? row.md.indexOf(text) : -1;
    const offset = raw?.start;
    const start = typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 &&
        row.md.slice(offset, offset + text.length) === text
      ? offset : at >= 0 && at === row.md.lastIndexOf(text) ? at : -1;
    messageSelection.set({ itemId, text, source, ...(start >= 0 && { selection: [start, start + text.length] }) });
  };

  const closeReferencePreview = () => {
    referenceRequest++;
    if (referencePreview()?.source?.type === "message_text") messageSelection.set(null);
    referencePreview.set(null);
  };

  const loadReferencePreview = async (entry: ReferencePreview, load: () => Promise<ReferenceContent>) => {
    const request = ++referenceRequest;
    referencePreview.set(entry);
    try {
      const content = await load();
      if (request === referenceRequest) referencePreview.set({ ...entry, content });
    } catch {
      if (request === referenceRequest) referencePreview.set({ ...entry, error: true });
    }
  };

  const openSource = (sourceId: string, fromAttachment = false) => {
    const id = loadedId();
    const entry = previewSources().find((entry) => entry.id === sourceId);
    if (id && id === selectedId() && entry && (fromAttachment || !readOnly())) {
      void loadReferencePreview({ label: entry.label, source: entry }, () => source.previewSource(id, sourceId));
    }
  };

  const addReference = async (input: ReferenceInput) => {
    const id = loadedId();
    if (readOnly() || !id || id !== selectedId()) return false;
    const timeline = input.type === "image" ? undefined : input.source;
    const opened = generation;
    const request = referenceRequest;
    if (timeline && (referencePending() || !isCurrentSource(timeline))) return false;
    quoteError.set(false);
    let reference: ReferenceLink;
    if (timeline) referencePending.set(true);
    try {
      reference = await source.createReference(id, input);
    } catch {
      if (id === selectedId() && !readOnly()) quoteError.set(true);
      return false;
    } finally {
      if (timeline) referencePending.set(false);
    }
    if (timeline && (generation !== opened || request !== referenceRequest ||
        id !== selectedId() || !isCurrentSource(timeline))) return false;
    const quote = { id: reference.ref, ...reference };
    if (id === selectedId()) {
      if (readOnly()) return false;
      quotes.update((list) => [...list, quote]);
    }
    else {
      const kept = drafts.get(id) ?? { text: "", replyTarget: null, quotes: [] };
      drafts.set(id, { ...kept, quotes: [...kept.quotes, quote] });
    }
    return true;
  };

  const addQuote = (q: Quote) => quotes.update((list) => (list.some((x) => x.id === q.id) ? list : [...list, q]));

  const sendSubtaskReply = async (threadId: ThreadId, subtaskId: string, send: () => Promise<void>, surface: "card" | "composer" = "composer") => {
    subtaskReplyFailure.set(null);
    try {
      await send();
    } catch (error) {
      const unverified = error instanceof Error && "code" in error && error.code === "unverified_subtask";
      subtaskReplyFailure.set({
        threadId,
        subtaskId,
        surface,
        message: unverified ? "无法验证子会话与此子任务的关联，回复未发送。" : "回复子任务失败，请打开子会话查看。",
      });
      throw error;
    }
  };

  const subtaskReplyError = computed(() => {
    const failure = subtaskReplyFailure();
    return failure?.threadId === selectedId() ? failure : null;
  });

  const commands = () => {
    if (!source.commandActions) throw new Error("Signed commands require a live connection");
    return source.commandActions;
  };

  const canStartThread = () => !!source.commandActions?.startProjectThread && !source.readOnly;

  const startProjectThread = async (
    input: NewThread,
    text: string,
    location: Location,
    attached?: PendingAttachment[],
  ): Promise<ProjectThreadResult> => {
    const actions = commands();
    const pendingList = attached ?? [];
    if (!actions.startProjectThread || source.readOnly || connection() !== "connected" || (!text.trim() && pendingList.length === 0)) {
      throw new Error("Cannot start a thread");
    }
    const wireAttachments = pendingList.length > 0
      ? pendingList.map((a) => {
          if (a.status !== "encrypted" || !a.committed) {
            throw new ProtocolError("attachment_unavailable", "附件尚未加密上传完成");
          }
          return { ...a.committed, id: a.id, name: a.name, mime: a.mime || "application/octet-stream" };
        })
      : undefined;
    const echoAttachments: Attachment[] | undefined = pendingList.length > 0
      ? pendingList.map((a) => ({
          name: a.name,
          size: sizeLabel(a.bytes),
          mime: a.mime,
          ...(a.committed?.storageId && { storageId: a.committed.storageId }),
        }))
      : undefined;
    const localId = `local:first-message:${++nextFirstMessage}`;
    const titleSeed = text.trim() || pendingList[0]?.name || "";
    const entry: FirstMessage = {
      localId, text, status: "creating", input,
      ...(echoAttachments && { attachments: echoAttachments }),
      ...(pendingList.length > 0 && { pendingAttachments: pendingList }),
      summary: { id: localId, title: threadDisplayTitle({ firstPrompt: titleSeed }), ...(namedByPrompt({ firstPrompt: titleSeed }) && { promptTitled: true as const }), location: { ...location }, updatedAt: Date.now(),
        badge: null, messageCount: 1, waiting: [], subtasks: [] },
    };
    batch(() => {
      firstMessages.update(entries => new Map(entries).set(localId, entry));
      beginAwait(localId);
    });
    // open() changes the route and renders the local row before the first await.
    void open(localId);
    const update = (patch: Partial<FirstMessage>) => {
      if (disposed) return;
      firstMessages.update(entries => {
        const current = entries.get(localId);
        return current ? new Map(entries).set(localId, { ...current, ...patch }) : entries;
      });
    };
    const bind = ({ thread, item }: { thread: string; item?: string }) => {
      if (disposed) return;
      const currentId = firstMessageAliases.get(localId) ?? localId;
      rememberFirstMessageAlias(localId, thread);
      history = history.map(id => id === currentId ? thread : id);
      const saved = drafts.get(currentId);
      if (saved && currentId !== thread) { drafts.set(thread, saved); drafts.delete(currentId); }
      composerDrafts?.open(thread);
      batch(() => {
        moveAwait(currentId, thread);
        update({ threadId: thread, ...(item && { itemId: item }) });
        if (selectedId() === currentId) {
          const text = draft();
          selectedId.set(thread);
          if (currentId !== thread && text) draft.set(text);
          if (loadedId() === currentId) loadedId.set(thread);
        } else if (currentId !== thread && saved?.text) {
          void composerDrafts?.get(thread)?.set(saved.text, draftEditor);
        }
      });
    };
    const preparedDescriptor = newThreadScope && newThreadScope.machineId === input.machineId
      ? { thread: newThreadScope.thread, nonce: newThreadScope.nonce }
      : undefined;
    newThreadScope = null;
    try {
      const result = await actions.startProjectThread(input, text, () => {}, bind, wireAttachments, preparedDescriptor);
      revokePendingList(pendingList);
      if (disposed) return result;
      batch(() => { bind(result); update({ status: result.message }); armAwait(result.thread); });
      if (selectedId() === result.thread && view() === "thread") await open(result.thread, true);
      return result;
    } catch (error) {
      if (!disposed) {
        const projectRefusal = input.projectId !== null && error instanceof ProtocolError
          ? error.code === "not_readable" ? "Bosun 需要访问项目文件夹。请在目标机器上允许访问后重试"
            : error.code === "busy" ? "机器正忙，请稍后重试" : undefined
          : undefined;
        const refusal = projectRefusal ?? scratchRefusal(input, error, advertisesScratch(machines().find(machine => machine.id === input.machineId)));
        update({ status: "failed", ...(refusal && { failure: refusal }) });
        endAwait(firstMessageAliases.get(localId) ?? localId);
        // The prompt goes back to the composer of the thread page (or that thread's saved draft).
        const id = firstMessageAliases.get(localId) ?? localId;
        let restoredLocal = false;
        if (selectedId() === id) {
          if (!draft().trim()) draft.set(text);
          if (pendingList.length > 0 && attachments().length === 0) {
            attachments.set(pendingList);
            restoredLocal = true;
          }
        } else if (!drafts.get(id)?.text) {
          drafts.set(id, { text, replyTarget: null, quotes: [], ...(pendingList.length > 0 ? { attachments: pendingList } : {}) });
          restoredLocal = pendingList.length > 0;
          const entry = composerDrafts?.get(id);
          if (entry && !entry.state().text.trim()) void entry.set(text, draftEditor);
        }
        if (!restoredLocal) revokePendingList(pendingList);
      } else {
        revokePendingList(pendingList);
      }
      throw error;
    }
  };

  const hasReadyAttachments = (list?: readonly PendingAttachment[]) =>
    !list?.length || list.every((a) => a.status === "encrypted" && !!a.committed);

  /** Starts a failed first message again from the thread page: a new thread, a new command id.
   * When `fromRow` is true, retries the failed message's own payload/attachments without stealing
   * unrelated composer draft text or attachments. */
  const retryFirstMessage = (failed: FirstMessage, text: string, fromRow = false): Promise<void> => {
    const body = text.trim();
    const composerAtts = attachments();
    const list = fromRow
      ? (failed.pendingAttachments ?? [])
      : (composerAtts.length > 0 ? composerAtts : (failed.pendingAttachments ?? []));
    if ((!body && list.length === 0) || connection() !== "connected") {
      return fromRow ? Promise.reject(new Error("Cannot start a thread")) : Promise.resolve();
    }
    if (source.readOnly || !source.commandActions?.startProjectThread) {
      return Promise.reject(new Error("Cannot start a thread"));
    }
    // Validate attachment readiness BEFORE removing the failed row or clearing composer state.
    if (!hasReadyAttachments(list)) {
      const error = new ProtocolError("attachment_unavailable", "附件尚未加密上传完成");
      heldNotice.set("附件尚未加密上传完成，消息没有发送");
      return Promise.reject(error);
    }
    const clearDraft = !fromRow || draft().trim() === failed.text.trim();
    const clearAttachments = !fromRow
      ? composerAtts.length > 0
      : (list.length > 0 && sameIds(composerAtts.map((a) => a.id), list.map((a) => a.id)));
    const preservedDraft = clearDraft ? "" : draft();
    const preservedAttachments = clearAttachments ? [] : [...composerAtts];
    batch(() => {
      firstMessages.update(entries => {
        const next = new Map(entries);
        next.delete(failed.localId);
        return next;
      });
      if (clearDraft) draft.set("");
      if (clearAttachments) attachments.set([]);
      heldNotice.set(null);
    });
    const started = startProjectThread(failed.input, body, failed.summary.location, list.length > 0 ? list : undefined);
    drafts.delete(failed.localId);
    if (preservedDraft || preservedAttachments.length > 0) {
      batch(() => {
        if (preservedDraft) draft.set(preservedDraft);
        if (preservedAttachments.length > 0) attachments.set(preservedAttachments);
      });
    }
    return started.then(() => {});
  };

  // Synchronous + reactive in-flight lock so clicking Retry repeatedly never sends duplicates.
  const retryingLocks = new Set<string>();
  const retryingFailed = signal<ReadonlySet<string>>(new Set());
  const failedEchoById = (itemId: string) => {
    const id = selectedId();
    return echoes().find((echo) => echo.thread === id && echo.status === "failed" && (echo.item ?? echo.id) === itemId && !!echo.retry);
  };
  const failedFirstById = (itemId: string) => {
    const entry = firstMessage();
    return entry && entry.status === "failed" && (entry.itemId ?? `${entry.localId}:message`) === itemId ? entry : undefined;
  };
  const retryingMessage = (itemId: string) => retryingFailed().has(itemId);
  const canRetryMessage = (itemId: string) => {
    if (readOnly() || retryingFailed().has(itemId)) return false;
    const first = failedFirstById(itemId);
    if (first) {
      const hasPayload = first.text.trim().length > 0 || (first.pendingAttachments?.length ?? 0) > 0;
      return connection() === "connected" && hasPayload && hasReadyAttachments(first.pendingAttachments);
    }
    return !!failedEchoById(itemId) && failedUploads() === 0;
  };
  const retryFailedMessage = async (itemId: string): Promise<boolean> => {
    if (retryingLocks.has(itemId) || readOnly()) return false;
    const first = failedFirstById(itemId);
    const failed = first ? undefined : failedEchoById(itemId);
    if (first && !canRetryMessage(itemId)) return false;
    if (!first && (!failed?.retry || failedUploads() !== 0)) return false;
    retryingLocks.add(itemId);
    retryingFailed.update((current) => new Set(current).add(itemId));
    try {
      if (first) {
        await retryFirstMessage(first, first.text, true);
        return true;
      }
      const saved = failed!.retry!;
      const currentDraft = draft();
      const matchesCurrentText = currentDraft.trim() === saved.plan.text;
      const mode: DeliveryMode = limits.gated() || (saved.plan.duringRun === "queue" && working()) ? "queue"
        : saved.plan.replyTo ? "reply" : generating() ? "steer" : working() ? "queue" : "send";
      const freshPlan: SendPlan = {
        ...saved.plan,
        rawDraft: matchesCurrentText ? currentDraft : saved.plan.rawDraft,
        mode,
        expectedRun: activeRun(),
      };
      batch(() => {
        if (matchesCurrentText && saved.plan.quotes.length > 0 && sameIds(quotes().map((q) => q.id), saved.plan.quotes.map((q) => q.id))) {
          quotes.set([]);
        }
        if (matchesCurrentText && saved.attachments.length > 0 && sameIds(attachments().map((a) => a.id), saved.attachments.map((a) => a.id))) {
          attachments.set([]);
        }
        heldNotice.set(null);
      });
      await deliver(freshPlan, saved.attachments, "消息发送失败。");
      return true;
    } catch {
      return false;
    } finally {
      retryingLocks.delete(itemId);
      retryingFailed.update((current) => {
        if (!current.has(itemId)) return current;
        const next = new Set(current);
        next.delete(itemId);
        return next;
      });
    }
  };

  /** Quotes an entire message into the composer via the shared `quotes` chip queue. */
  const quoteMessageItem = (item: { id: string; md: string }): boolean => {
    if (readOnly() || !item.md.trim()) return false;
    addQuote({ id: `msg:${item.id}`, label: messageQuoteLabel(item.md), snapshot: item.md });
    return true;
  };

  const workingRow: TimelineItem = { kind: "working", id: "working" };
  /** Whether the row is finished and nothing about it shows the agent at work or waiting for the person. */
  const quiet = (item: TimelineItem): boolean => {
    switch (item.kind) {
      case "thread_event": case "user": case "plan": case "notice": case "warning_group": case "pull-request": return true;
      // A reply still being written, live or recorded, shows its own activity dot.
      case "assistant": return !item.streaming && !liveIds().has(item.id);
      case "worklog":
        return !(reasoningStructure().get(lastThoughtId(item))?.streaming) &&
          !(item.call?.status === "running" || item.calls?.some(call => call.status === "running"));
      case "tools": return !item.calls.some(call => call.status === "running");
      case "approval": return item.state !== "pending";
      case "question": case "plan_review": case "secret": return item.state !== "waiting";
      default: return false;
    }
  };
  /** The agent is thinking with no visible output: a run is active (or about to be) and the last row is
   * finished (never stacking a duplicate "• 思考中" beneath a live running ToolRun). */
  const thinking = (list: TimelineItem[]) => {
    if (!working() || preparingWorktree()) return false;
    if (summary()?.waiting.length) return false;
    const last = list.at(-1);
    if (!last || !quiet(last)) return false;
    if ([...reasoningStructure().values()].some((r) => r.streaming && r.hasText)) return false;
    return true;
  };

  // Consecutive commands, tool calls and reasoning are one 工作记录 line (Desktop-Thread).
  const linkReceipts = executionReceipts();
  const foldWork = workGrouper();
  // The subagents one parent run started are one row at the first sibling's place.
  const foldSubagents = subagentGrouper();
  // Consecutive non-blocking warnings are one quiet row (data/warning-group).
  const foldWarnings = warningGrouper();
  const displayItems = computed(() => {
    const own = parentTimelineItems(limits.timeline());
    // A read-only child decides its approvals for the one request only: no remembered scope is offered there.
    const items = dedupeApprovals(readOnlyChild() ? own.map(item => item.kind === "approval" ? onceOnly(item) : item) : own);
    const revealed = match()?.itemId;
    const shown = linkReceipts(filterToolRows(items, preferences.state().value.account.toolDisplay,
      item => matchesTimelineItem(item, revealed)), highlight() ?? revealed);
    const thoughts = reasoningStructure();
    // A thought with no text and no known duration has nothing to show: it is no row (neither a placeholder nor a record).
    // Consecutive thoughts are one row (data/work-groups.ts), so this asks about the row of the whole run: a part that is not
    // drawn on its own is invisible (it does not keep two thoughts apart) but leaves the row without a duration to trust.
    const hidden = (parts: WorkLogItem[]) =>
      thoughtPartsRow(
        parts.map(part => ({ id: part.id, text: part.reasoning, ms: part.reasoningMs })),
        id => {
          const meta = thoughts.get(id);
          return meta ? { text: meta.hasText ? "x" : "", streaming: meta.streaming, ms: meta.ms } : undefined;
        },
      ).mode === "none";
    // 显示执行位置 also governs the line under a reply (machine · runtime · time).
    const located = preferences.state().value.device.showExecutionLocation ? shown
      : shown.map(item => item.kind === "assistant" && item.meta ? { ...item, meta: undefined } : item);
    const span = windowState();
    const folded = foldWarnings(foldSubagents(foldWork(located, item => item.reasoning !== undefined || thoughts.has(item.id),
      { working: working(), older: span.older, newer: span.newer }, hidden)));
    return thinking(folded) ? [...folded, workingRow] : folded;
  });
  // The read position (§6 `readUpTo`) moves when the person has seen the open thread's latest result: the app is in front,
  // the thread is on screen and its list is at the end. One edit per new result (data/read-position.ts); a failed edit is
  // tried again after a pause, never in a loop.
  const appActive = () => lifecycle() === "active";
  const readRetry = signal(0);
  effect(() => {
    readRetry();
    const id = selectedId();
    const thread = summary();
    const write = source.setThreadReadUpTo;
    if (!write || !id || thread?.id !== id || !readableMeta(thread)) return;
    const seen = seesLatest({
      active: appActive(), threadView: view() === "thread", loaded: loadedId() === id, hasNewer: windowState().newer,
      lastVisible: viewport().last, rowCount: displayItems().length,
    });
    const position = readEdit({ seen, resultAt: thread.resultAt, readUpTo: thread.readUpTo, sent: readSent.get(id) });
    if (!position) return;
    readSent.set(id, position);
    untracked(() => write.call(source, id, position)).catch(() => {
      setTimeout(() => {
        if (disposed || readSent.get(id) !== position) return;
        readSent.delete(id);
        readRetry.update((n) => n + 1);
      }, ARCHIVE_ECHO_TIMEOUT_MS);
    });
  });
  // The tool runs of the current turn while the thread works (data/tool-run.ts); the same value until they change, so a
  // streamed frame wakes no run.
  let currentRuns: LiveRuns = NO_LIVE_RUNS;
  const liveRuns = computed(() => {
    const next = liveRunsOf(displayItems(), working());
    if (!sameLiveRuns(currentRuns, next)) currentRuns = next;
    return currentRuns;
  });

  // The right panel's rows for one subagent: what it was told, then its own items, folded as the thread's are.
  const foldSubagentWork = workGrouper();
  const subagentRows = (itemId: string): TimelineItem[] => {
    const card = subagent(itemId);
    const own = subagentItems(itemId);
    const revealed = match()?.itemId;
    const shown = linkReceipts(filterToolRows(own, preferences.state().value.account.toolDisplay), highlight() ?? revealed);
    const brief: TimelineItem[] = card?.prompt ? [{ kind: "brief", id: `${itemId}:brief`, md: card.prompt, source: selectedId() ?? "",
      at: card.startedAt === undefined ? "" : clockText(card.startedAt),
      // The dispatcher is the main thread's run that started the subagent, not the subagent's own runtime: none when unrecorded.
      ...(runLabelOf(itemId).runtime && { runtime: runLabelOf(itemId).runtime }) }] : [];
    return [...brief, ...foldSubagentWork(shown, item => item.reasoning !== undefined)];
  };

  /** The approvals of the loaded window that a signed command can decide now: pending, in a thread this
   * client may write to, settled. The batch bar groups these; cards that are not loaded are never in it. */
  const decidableApprovals = computed<ApprovalItem[]>(() => {
    if (!loadedId() || !settled() || readOnly() || view() !== "thread") return [];
    return displayItems().filter((item): item is ApprovalItem => item.kind === "approval" && item.state === "pending");
  });

  /** All pending decidable approvals in the loaded thread, including subagents and read-only child subtasks (used by 审阅全部). */
  const allDecidableApprovals = computed<ApprovalItem[]>(() => {
    if (!loadedId() || !settled() || approvalReadOnly() || view() !== "thread") return [];
    const raw = limits.timeline();
    const list = dedupeApprovals(readOnlyChild() ? raw.map((item) => item.kind === "approval" ? onceOnly(item) : item) : raw);
    return list.filter((item): item is ApprovalItem => item.kind === "approval" && item.state === "pending");
  });

  const approvalReviewOpen = signal(false);

  /** The id of the newest user or assistant message in the thread timeline (its quiet action bar stays visible). */
  const lastMessageId = computed<string | null>(() => {
    const last = displayItems().findLast((item) => (item.kind === "user" || item.kind === "assistant") && !item.subagent);
    return last?.id ?? null;
  });

  /** Which assistant message of each turn carries the footer (data/turn-footer.ts): the turn's last one. */
  const turnFooterOwners = computed(() => turnFooters(displayItems()));
  /** Whether the footer of this assistant message is drawn, and whether it is the turn still being written (blank until it ends). */
  const footerOf = (id: string): { shown: boolean; open: boolean } => {
    const { owners, tail, tailIsLast } = turnFooterOwners();
    const open = working() && tail === id;
    return { shown: owners.has(id) && (!open || tailIsLast), open };
  };

  const findItemAttachments = (targetItemId: string): Attachment[] | undefined => {
    for (const list of [items(), displayItems()]) {
      for (const it of list) {
        if (it.id === targetItemId) {
          if (it.kind === "user" || it.kind === "assistant" || it.kind === "brief") return it.attachments;
          if (it.kind === "worklog") {
            const nestedMatch = it.calls?.find((c) => c.id === targetItemId);
            if (nestedMatch?.attachments) return nestedMatch.attachments;
            if (it.call?.attachments) return it.call.attachments;
            return it.calls?.flatMap((c) => c.attachments ?? []);
          }
        }
        if (it.kind === "worklog") {
          if (it.call?.id === targetItemId) return it.call.attachments;
          const nested = it.calls?.find((c) => c.id === targetItemId);
          if (nested) return nested.attachments;
        }
      }
    }
    const queuedMatch = queued().find((q) => q.id === targetItemId);
    if (queuedMatch?.files?.length) return queuedMatch.files;
    return undefined;
  };

  const resolveImageBytes = async (
    image: ImageRef,
    itemId?: string,
  ): Promise<{ bytes: Uint8Array; name: string; mime: string } | null> => {
    const thread = loadedId();
    if (thread && image.local?.sha256) {
      const cached = resources.getCachedBytes(thread, image.local.sha256);
      if (cached && cached.bytes.length > 0) {
        return { bytes: cached.bytes, name: image.name || cached.name, mime: cached.mime };
      }
    }
    const blobUrl = localUrl(image.local);
    if (blobUrl) {
      try {
        const response = await fetch(blobUrl);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > 0) {
          const magic = detectMagicFile(bytes);
          const mime = magic.kind === "raster" ? magic.mime : (response.headers.get("content-type") || "image/png");
          return { bytes, name: image.name, mime };
        }
      } catch {
        // Fall through to resource manager.
      }
    }
    if (thread && image.attachmentId) {
      return resources.readResourceBytes({
        kind: "attachment",
        threadId: thread,
        itemId: itemId ?? "",
        attachmentId: image.attachmentId,
        name: image.name,
        machine: image.machine,
      });
    }
    if (thread && image.projectPath) {
      const s = summary();
      if (s) {
        return resources.readResourceBytes(
          {
            kind: "project",
            threadId: thread,
            machineId: s.location.machineId,
            machineName: image.machine ?? machineLabel(s.location.machineId),
            path: image.projectPath,
            name: image.name,
          },
          undefined,
          { preferCache: true },
        );
      }
    }
    return null;
  };

  const openAttachment = async (itemId: string, id: string): Promise<boolean> => {
    const thread = loadedId();
    const openedAt = generation;
    if (!thread || !source.readAttachment) return false;
    const summaryNow = summary();
    const machineNameLabel = summaryNow ? machine(summaryNow.location.machineId)?.name : undefined;
    // Locate all attachments on this item (user_message, assistant_message, or grouped worklog.calls) for prev/next navigation.
    const itemAttachments = findItemAttachments(itemId);
    const matched = itemAttachments?.find((a) => a.attachmentId === id);
    const declaredMime = matched?.mime ?? "";
    const isRasterHint = /^image\/(?:png|jpeg|gif|webp)$/i.test(declaredMime) || /\.(?:png|jpe?g|gif|webp)$/i.test(matched?.name ?? "");

    if (isRasterHint) {
      const res = await resources.loadRasterImage({
        kind: "attachment",
        threadId: thread,
        itemId,
        attachmentId: id,
        name: matched?.name ?? "image",
        mime: declaredMime || undefined,
        bytes: matched?.bytes,
        width: matched?.width,
        height: matched?.height,
        machine: machineNameLabel,
        storageId: matched?.storageId,
        unsupportedStorage: matched?.unsupportedStorage,
      });
      if (openedAt !== generation || loadedId() !== thread) return false;
      if (res.phase !== "ready" || !res.local) {
        if (res.phase === "error") {
          const code = res.code === "expired" ? "attachment_expired"
            : res.code === "integrity" ? "attachment_corrupted"
            : res.code === "unsupported_storage" ? "unsupported_storage"
            : res.code === "not_synced" ? "attachment_not_synced"
            : "invalid";
          throw new ProtocolError(code, res.message);
        }
        return false;
      }
      const dimensions = res.width && res.height
        ? { width: res.width, height: res.height }
        : (await Image.getSize(res.local.url).catch(() => null) ?? { width: 1, height: 1 });
      if (openedAt !== generation || loadedId() !== thread) return false;
      const targetImage: ImageRef = {
        id,
        attachmentId: id,
        name: res.name,
        local: res.local,
        width: dimensions.width,
        height: dimensions.height,
        bytes: res.bytes.length,
        ...(machineNameLabel && { machine: machineNameLabel }),
      };

      // Collect sibling raster attachments on the same item so Lightbox prev/next gallery works across multi-image messages.
      const siblingMetas = (itemAttachments ?? []).filter((a) =>
        !!a.attachmentId &&
        !a.unsupportedStorage &&
        (!a.storageId || (source.storage?.knowsStorageId(a.storageId) ?? false)) &&
        (/^image\/(?:png|jpeg|gif|webp)$/i.test(a.mime ?? "") || /\.(?:png|jpe?g|gif|webp)$/i.test(a.name)),
      );
      let gallery: ImageRef[] = [targetImage];
      if (siblingMetas.length > 1) {
        const loadedSiblings = await Promise.all(siblingMetas.map(async (sib): Promise<ImageRef | null> => {
          if (sib.attachmentId === id) return targetImage;
          try {
            const sibRes = await resources.loadRasterImage({
              kind: "attachment",
              threadId: thread,
              itemId,
              attachmentId: sib.attachmentId!,
              name: sib.name,
              mime: sib.mime,
              bytes: sib.bytes,
              width: sib.width,
              height: sib.height,
              machine: machineNameLabel,
              storageId: sib.storageId,
              unsupportedStorage: sib.unsupportedStorage,
            });
            if (sibRes.phase !== "ready" || !sibRes.local) return null;
            return {
              id: sib.attachmentId!,
              attachmentId: sib.attachmentId!,
              name: sibRes.name,
              local: sibRes.local,
              width: sibRes.width ?? 1,
              height: sibRes.height ?? 1,
              bytes: sibRes.bytes.length,
              ...(machineNameLabel && { machine: machineNameLabel }),
            };
          } catch {
            return null;
          }
        }));
        if (openedAt !== generation || loadedId() !== thread) return false;
        const resolvedGallery = loadedSiblings.filter((entry): entry is ImageRef => entry !== null);
        if (resolvedGallery.some((entry) => entry.id === id)) gallery = resolvedGallery;
      }
      const index = Math.max(0, gallery.findIndex((entry) => entry.id === id));
      closeLightbox();
      lightbox.set({ itemId, images: gallery, index, zoom: 1 });
      return true;
    }

    const { bytes, name, mime } = await source.readAttachment(thread, itemId, id);
    if (openedAt !== generation || loadedId() !== thread) return false;
    const raw = new Uint8Array(bytes);
    const magic = detectMagicFile(raw);
    if (magic.kind === "raster" || /^image\/(?:png|jpeg|gif|webp)$/i.test(mime)) {
      // Validate magic bytes & pixel/GIF bomb caps BEFORE passing to localFile / native decoder!
      const validated = validateRasterBytes(raw, name, mime);
      if (!validated.ok) {
        const code = validated.code === "too_many_pixels" || validated.code === "too_many_frames" ? "too_large"
          : validated.code === "mismatch" || validated.code === "corrupted" ? "attachment_corrupted"
          : "invalid";
        throw new ProtocolError(code, validated.message);
      }
      const local = await localFile(raw, validated.mime);
      if (openedAt !== generation || loadedId() !== thread) {
        URL.revokeObjectURL(local.url);
        return false;
      }
      closeLightbox();
      attachmentPreviewUrl = local.url;
      lightbox.set({
        itemId,
        images: [{
          id,
          attachmentId: id,
          name,
          local,
          width: validated.width,
          height: validated.height,
          bytes: raw.length,
          ...(machineNameLabel && { machine: machineNameLabel }),
        }],
        index: 0,
        zoom: 1,
      });
      return true;
    }
    if (mime.startsWith("text/") || mime === "application/json") {
      const lines = new TextDecoder().decode(raw.subarray(0, 65_536)).split(/\r?\n/);
      preview.set({ itemId, selection: null, file: { id, name, bytes: raw.length, lines, firstLine: 1 } });
      return true;
    }
    return false;
  };

  return {
    source,
    dispose: () => {
      disposed = true;
      if (!directory) composerDrafts?.dispose();
      unwatchServers?.();
      unwatchAccess?.();
      limits.dispose();
      unsubscribeStorage?.();
      unsubscribePreviewCache();
      closeLightbox();
      revokePendingList(attachments());
      revokePendingList(newThreadAttachments());
      for (const saved of drafts.values()) revokePendingList(saved.attachments);
      resources.dispose();
      clearTimeout(draftTimer);
      clearQuotaTimers();
      for (const timer of [...awaitTimers.values(), ...echoTimers.values()]) clearTimeout(timer);
      awaitTimers.clear();
      echoTimers.clear();
      for (const tabs of terminals.values()) tabs.dispose();
      terminals.clear();
      terminalLimiters.clear();
      cancelScheduledFlush();
      resetLive();
      clearReasoning();
      cardData = {};
      cardSlots.clear();
      cardThreads.clear();
      recentThreadStates.clear();
      seededAttachments.clear();
      firstMessages.set(new Map());
      firstMessageAliases.clear();
      ++generation;
      opening = null;
      unsubscribe();
      stopPermissions?.();
    },
    editors,
    attachmentExporter,
    split,
    composerShortcut,
    composerDrafts,
    chatSettingsOpen,
    preferences,
    modelChoices,
    workspaceChoices,
    projectListings,
    baseChoices,
    /** Which unarchived threads work in each directory (data/workspace-sharing), once per thread list. */
    workspaceSharing,
    replyCompletion,
    lastSendAt: () => sentAt,
    status,
    openThreadTab,
    openSubtaskTab,
    openSubtaskLink,
    connection,
    machines,
    usageConsent,
    rawMachines,
    allMachines,
    inactiveMachines,
    retiredMachines,
    retireMachine: (id: MachineId) => retiredMachines.retire(id),
    restoreMachine: (id: MachineId) => retiredMachines.restore(id),
    verifiedLogins,
    discoveryPending,
    machine,
    deviceLabel,
    machineLabel,
    threads,
    threadIndex,
    search,
    searchOpen,
    includeArchived,
    archivedThreads,
    archivedOpen,
    canArchive,
    canDelete,
    subtaskControls: subtaskControlsFor,
    taskBoardApprovalReady,
    decideTaskBoardApproval,
    subtaskPress,
    runSubtaskControl,
    limitCancel,
    limitCancelRefusal,
    paused,
    subtaskRetry: subtaskRetryFor,
    subtaskRetryPress,
    taskRetryRequest,
    openTaskApproval,
    profileChip,
    profileExplainer,
    profileExplainerView,
    openProfileExplainer,
    requestAdoption,
    adoptionView,
    confirmAdoption,
    adoptionNotice: adoptionNoticeText,
    requestSubtaskRetry,
    taskRetryConfirmation,
    confirmSubtaskRetry,
    threadBusy,
    threadFailure,
    archiveWaitingFor,
    threadDeleteRequest,
    requestThreadDelete,
    clearThreadFailure: (id: ThreadId) => setFailure(id, null),
    setArchived,
    canPin,
    canRename,
    canTicket,
    canWorkStatus,
    setPinned,
    setTicket,
    setWorkStatus,
    completeThread,
    threadRenameRequest,
    requestThreadRename,
    renameThread,
    updateTaskMeta,
    applyInitialTaskMeta,
    createTodoThread,
    deleteThread,
    t3Reports,
    t3ReportState,
    refreshT3Reports,
    openImport,
    readOnly,
    readOnlyChild,
    approvalReadOnly,
    questionReadOnly,
    resumeBinding,
    continueImported,
    /** The imported history this device could not continue by either method (§11.5). */
    continueUnavailable: () => unavailableContinuations.get(selectedId() ?? ""),
    unavailableContinuations,
    /** 新建线程 for a given project (a missing worktree, history that cannot continue): the new-thread page picks it. */
    startThreadIn(machineId: string, projectId: string, attach = false) {
      newThreadRequest.set({ machineId, projectId, attach });
      view.set("new");
    },
    newThreadRequest,
    /** 重试: a fresh attempt, native where the header binds a session. The state clears when one is accepted. */
    retryContinue: () => {
      const binding = resumeBinding();
      return continueImported(binding && !("reason" in binding) ? "native" : "context");
    },
    continueBusy: () => continuing().has(selectedId() ?? ""),
    continueError: () => continueErrors()[selectedId() ?? ""],
    lowLimit,
    limits,
    displayItems,
    liveRuns,
    showUsageLimits: directory?.showUsageLimits ?? (() => {
      limits.usageTab.set("limits");
      view.set("usage");
    }),
    incomingTasks,
    incomingFocus,
    incomingFocusValid,
    setIncomingSurfaceOpen: (open: boolean) => incomingSurfaceFlag.set(open),
    enterIncomingSurface,
    clearIncomingFocus: () => incomingFocus.set(null),
    focusIncomingTask,
    openMachines,
    openIncomingTask,
    waiting,
    waitingRows,
    taskStatusOf,
    sidebarFilter,
    setSidebarGroupBy,
    setSidebarMachine,
    setSidebarStatus,
    setSidebarQuery,
    expandedGroups,
    toggleGroupExpanded,
    projects,
    registeredProjects,
    registeredProjectsLoaded,
    collapsed,
    toggleGroup: (key: string) =>
      collapsed.update((c) => {
        const next = new Set(c);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    view,
    taskView,
    taskMapFocus,
    /** Opens 任务 as 编排图 on `root`, with `node` selected there. */
    openOrchestrationMap: (root: ThreadId, node: string | null) => batch(() => {
      taskMapFocus.set({ root, node });
      taskView.set("map");
      view.set("tasks");
    }),
    takeTaskMapFocus: () => {
      const focus = untracked(taskMapFocus);
      if (focus) taskMapFocus.set(null);
      return focus;
    },
    screen,
    selectedId,
    /** Threads viewed on this client, most recent first. */
    recentThreads: (): ThreadId[] => history.slice().reverse(),
    loadedId,
    summary,
    runLabelOf,
    readThroughItem,
    items,
    subagentItems,
    subagent,
    spawnApproval,
    subagentRows,
    subagentThread,
    openSubagent,
    timelineKey,
    timelineError,
    metadataRecoveryRequired: () => metadataRecovery().has(selectedId() ?? ""),
    hasOlder: () => windowState().older,
    hasNewer: () => windowState().newer,
    paging,
    page,
    findOpen,
    match,
    revealMatch,
    generating,
    activeRun,
    runProgress,
    quietRunSince,
    queued,
    details,
    forkKind,
    forkSheet,
    forkView,
    openFork,
    updateFork,
    closeFork,
    confirmFork,
    forkReattach,
    forkOrigin,
    forkHeader,
    forkSettled,
    forkSettling,
    canSettleFork,
    settleFork,
    serverTarget,
    serverSnapshot,
    serverDiscovery,
    pullRequest,
    activePr,
    /** `view` asks the panel for its 摘要 or 代码 view once (the launcher's PR and 差异); without it an open tab keeps the view it
     * shows. Only the window's own store has the right panel; the right panel's store (it has a directory) shows the PR in its
     * thread tab, which has no view to pick, so `view` does not apply there. */
    openPr: (ref: PullRequestRef, view?: "summary" | "code") => {
      if (!pullRequest(ref)) return;
      if (!directory) {
        split.open({ kind: "pr", repo: ref.repo, number: ref.number }, undefined, view);
        return;
      }
      batch(() => {
        diffReview.set(null);
        prRef.set({ ref, splitOpen: split.layout().open });
      });
    },
    /** Opens an issue of the thread's repository as a right-panel tab. Only the window's own store has the panel: the right
     * panel's store (it has a directory) shows no issue. */
    openIssue: (ref: PullRequestRef): boolean => {
      if (directory || !selectedId()) return false;
      split.open({ kind: "issue", repo: ref.repo, number: ref.number });
      return true;
    },
    closePr: () => {
      if (directory) {
        prRef.set(null);
        return;
      }
      const tab = split.active();
      if (tab?.kind === "pr") split.close();
    },
    /** Whether this thread has a browsable project directory (scratch threads have none per protocol §5.6). */
    canBrowseFiles: () => !readOnly() && !summary()?.location.scratch,
    mobileFilesRequest,
    clearMobileFilesRequest: () => mobileFilesRequest.set(null),
    /** Shows the project files in the right panel (desktop) or files sheet (mobile), at a file and line when given. */
    openFiles: (path?: string, line?: number) => {
      if (source.readOnly || summary()?.location.scratch) return;
      if (mobile) {
        mobileFilesRequest.set({ ...(path ? { path } : {}), ...(line ? { line } : {}) });
      }
      split.open({ kind: "files", ...(path ? { path } : {}), ...(line ? { line } : {}) });
    },
    closeFiles: () => {
      mobileFilesRequest.set(null);
      split.close("files");
    },
    artifacts,
    artifact,
    /** Opens an artifact of the thread in the desktop right split panel. */
    isSecondary: !!directory,
    openArtifact: (artifactId: string, threadId?: ThreadId): boolean => {
      const target = threadId ?? selectedId();
      if (directory || !target) return false;
      split.open({ kind: "artifact", threadId: target, artifactId });
      return true;
    },
    canConfirmPullRequest,
    mergePullRequest: (thread: ThreadId, ref: PullRequestRef, expectedHeadSha: string, stillOpen = () => true) => {
      const generation = timelineKey();
      const stillCurrent = () => stillOpen() && timelineKey() === generation && canConfirmPullRequest(thread, ref, expectedHeadSha);
      if (!stillCurrent()) return Promise.resolve(false);
      return source.mergePullRequest(thread, { repo: ref.repo, number: ref.number, method: "squash", expectedHeadSha }, stillCurrent);
    },
    live,
    liveFor,
    expanded,
    replyDrafts,
    subtaskReplyError,
    sidebarOpen,
    filesOpen,
    diffReview,
    attachDiffNotes: (target: ReplyTarget | null, notes: Quote[]) => batch(() => {
      replyTarget.set(target);
      quotes.update((current) => [...current, ...notes.map((note) => ({ ...note, id: `${note.id}:${++nextDiffNote}` }))]);
    }),
    /** The bottom terminal panel (Desktop-Panels figure 2). */
    terminalOpen,
    detailsCard,
    /** An advertised terminal can open. A registered project also has a setup state. */
    terminalAvailable,
    terminalEntry,
    terminalClientId: source.terminalClientId,
    localTerminalAccess: source.localTerminalAccess,
    nativeHistoryConsent: source.nativeHistoryConsent,
    localProjectRegistration: source.localProjectRegistration,
    /** The open thread's terminals, which outlive the panel showing them. */
    terminal,
    /** Shows the terminals in the bottom panel (closing the right-panel tab) or in the right panel (closing the bottom one). */
    openTerminal: (place: "bottom" | "right") => {
      if (!terminalEntry()) return;
      batch(() => {
        if (place === "bottom") {
          split.close("terminal");
          setTerminalOpen(true);
        } else {
          setTerminalOpen(false);
          split.open({ kind: "terminal" });
        }
      });
    },
    /** The sign-in and update sheets' shortcut: that thread, with a new tab in its bottom terminal. Nothing is typed into it. */
    openSignInTerminal: (id: ThreadId) => {
      // Counted before the thread opens: a terminal view that mounts on the way opens a thread's first terminal itself.
      const before = terminals.get(resolveThread(id))?.getSnapshot().tabs.length ?? 0;
      void open(id);
      const tabs = terminal();
      if (!tabs || !terminalEntry()) return;
      openNewTerminalTab(tabs, () => batch(() => {
        split.restoreMain();
        split.close("terminal");
        setTerminalOpen(true);
      }), before);
    },
    closeTerminal: () => batch(() => {
      setTerminalOpen(false);
      split.close("terminal");
    }),
    /** The top-bar toggle and ⌘J: opens the bottom panel when closed, closes it when open. */
    toggleTerminal: () => {
      if (terminalOpen()) setTerminalOpen(false);
      else if (terminalEntry()) {
        batch(() => {
          split.close("terminal");
          setTerminalOpen(true);
        });
      }
    },
    previewSources,
    referencePreview,
    referencePending,
    closeReferencePreview,
    openSource,
    openReference: ({ ref, label, thread }: ReferenceLink) => {
      const scope = thread ?? loadedId();
      if (source.previewTimelineReference && (!scope || scope !== selectedId() || scope !== loadedId())) return;
      return loadReferencePreview({ label }, () => source.readRef({ ref, ...(scope && { thread: scope }) }));
    },
    canOpenTerminal: (id: string) => !!timelineSource(id),
    openTimelineReference,
    canQuoteMessage,
    isCurrentSource,
    addReference,
    quoteError,
    messageSelection,
    selectMessageText,
    quoteMessage: async (itemId: string) => {
      const selected = messageSelection();
      if (selected?.itemId !== itemId || !canQuoteMessage(itemId)) return;
      const { text, source, selection } = selected;
      if (source && !isCurrentSource(source)) return;
      if (source && !selection) {
        await openTimelineReference(itemId, "message_text");
      } else if (await addReference({ type: "message_text", itemId, text, ...(source && { source }), ...(selection && { selection }) })) {
        if (messageSelection() === selected) messageSelection.set(null);
      }
    },
    quoteMessageItem,
    lastMessageId,
    footerOf,
    canRetryMessage,
    retryingMessage,
    retryFailedMessage,
    replyTarget,
    quotes,
    draft,
    unresolvedDrafts: () => activeDraft()?.recoveryIds() ?? [],
    unresolvedDraftExpired: (receipt: string) => !!activeDraft()?.expired(receipt),
    unresolvedDraftRetiredSender: (receipt: string) => !!activeDraft()?.retiredSender(receipt),
    canDismissUnresolvedDraft: () => !!activeDraft()?.canDismiss(),
    async dismissUnresolvedDraft(receipt: string) {
      const thread = selectedId();
      await activeDraft()?.dismiss(receipt);
      if (selectedId() === thread) heldNotice.set(null);
    },
    unresolvedDraftRefusal(receipt: string) {
      const reason = activeDraft()?.refusal(receipt);
      return reason ? composerSendNotice(new ProtocolError(reason, "Message refused"), false) ?? "机器拒绝了这条消息。" : null;
    },
    unresolvedDraftChips: (receipt: string) => activeDraft()?.chips(receipt) ?? [],
    /** §3.3: the open attached thread's writer last refused a send, a file read or a terminal because it cannot reach the
     * worktree; trying again may work. */
    unreachableWorktree: (thread: string) => thread === selectedId() && summary()?.attachment?.state === "attached" &&
      (refusedAccess().has(thread) || accessRefusals().some((receipt) => !answeredRefusals().has(receipt))),
    canRetryUnresolvedDraft: (receipt: string) => !!source.retryComposerSend && !!activeDraft()?.canRetry(receipt) &&
      (!readOnly() || (!!activeDraft()?.nativeAnswer(receipt) && !questionReadOnly())),
    async retryUnresolvedDraft(receipt: string) {
      const thread = selectedId();
      const entry = activeDraft();
      if (!thread || !entry || !source.retryComposerSend ||
        (readOnly() && (!entry.nativeAnswer(receipt) || questionReadOnly()))) return;
      // Sent again, it may be refused again.
      answeredRefusals.update((all) => new Set([...all].filter((answered) => answered !== receipt)));
      try {
        await entry.retry(receipt, () => source.retryComposerSend!(thread, receipt));
        if (selectedId() === thread) heldNotice.set(null);
      } catch (error) {
        if (selectedId() === thread) {
          const refused = error instanceof CommandNotSubmittedError ||
            (error instanceof CommandOutcomeError && error.result.outcome === "rejected");
          heldNotice.set(composerSendNotice(error, !refused));
        }
        throw error;
      }
    },
    async unresolvedDraftText(receipt: string) {
      const entry = activeDraft();
      const text = await entry?.recoveryText(receipt);
      if (!disposed && entry === activeDraft()) return text;
    },
    /** For tests: the saved draft of a thread that is not open. */
    savedDraft: (id: ThreadId) => drafts.get(id) ?? null,
    load,
    threadsLoaded,
    threadsLoading,
    threadsError,
    reloadMachines,
    quotaRefresh,
    refreshQuota,
    select: (id: ThreadId) => open(id),
    // Invalidate an in-flight snapshot and disable this pane's cards when the pane is hidden.
    suspend: () => {
      loadGeneration.set(++generation);
      opening = null;
      view.set("new");
    },
    canGoBack: () => historyAt() > 0,
    canGoForward: () => historyAt() < history.length - 1 && history.length > 0,
    back: () => {
      if (historyAt() <= 0) return;
      historyAt.set(historyAt() - 1);
      void open(history[historyAt()]!, true);
    },
    forward: () => {
      if (historyAt() >= history.length - 1) return;
      historyAt.set(historyAt() + 1);
      void open(history[historyAt()]!, true);
    },
    /** Enter: queue while limited, else deliver to the selected target or the active run. */
    submit,
    /** Explicitly queue behind a running turn, or send when idle. */
    queueOrSend: (text: string) => send(text, true),
    submitAlternate,
    canChangeSettings,
    threadSettings,
    changeSettings,
    canSwitchRuntime,
    runtimeSwitchPending,
    runtimeSwitchBusy,
    switchRuntime,
    modePicker,
    modeLabelOf,
    permissionCaps,
    fullAccessConfirmed,
    confirmFullAccess,
    changeMode,
    interrupt: (force = false) => {
      // Stop pressed before the run id is known goes out the moment the run starts.
      const key = generating() ? undefined : awaitKey(selectedId());
      if (key !== undefined) {
        awaiting.update(map => map.has(key) ? new Map(map).set(key, { ...map.get(key)!, stop: true }) : map);
        return Promise.resolve();
      }
      return withThread((id) => source.interrupt(id, force));
    },
    working,
    queuedEchoes: computed(() => echoes().filter(echo => echo.mode === "queue" && echo.thread === selectedId())),
    editQueued: (queuedId: string, text: string) => withThread((id) => source.editQueued(id, queuedId, text)),
    removeQueued: (queuedId: string) => withThread((id) => source.removeQueued(id, queuedId)),
    approve: (itemId: string, decision: ApprovalDecision, options?: ApprovalOptions) =>
      withCard(itemId, (id) => source.approve(id, itemId, decision, options)),
    createThread: async (input: NewThread) => commands().createThread(input),
    startProjectThread,
    canStartThread,
    firstMessage,
    preparingWorktree,
    reasoning,
    /** Re-read delivery evidence; never create a second thread or send under a new command id. */
    refreshFirstMessage: () => {
      const entry = firstMessage();
      return entry?.threadId ? open(entry.threadId, true) : Promise.resolve();
    },
    promoteQueued: (itemId: string) => withThread(async (id) => commands().promoteQueued(id, itemId)),
    retryQueued: (itemId: string) => withThread(async (id) => commands().retryQueued(id, itemId)),
    answer: (itemId: string, answer: SignedQuestionAnswer) => withThread(async (id) => commands().answer(id, itemId, answer)),
    decideSubtaskApproval: async (itemId: string, approval: SubtaskApproval, decision: "approve_once" | "decline", options?: SubtaskApprovalOptions) => {
      // A press that was gated (not settled, another thread, the card moved on) is not a decision: it must not read as sent.
      let sent = false;
      await withCard(itemId, (parent) => { sent = true; return source.decideSubtaskApproval!(parent, itemId, approval, decision, options); },
        (item) => item.kind === "subtask" && item.state === "waiting_approval" && item.attempt === approval.attempt);
      if (!sent) throw Object.assign(new Error("not_sent"), { code: "not_sent" });
    },
    answerSubtaskQuestion: (subtaskId: string, question: SubtaskQuestion, answer: QuestionAnswer) =>
      withCard(subtaskId, (id) => sendSubtaskReply(id, subtaskId, () =>
        source.answerSubtaskQuestion!(id, subtaskId, question, answer), "card"),
      (item) => item.kind === "subtask" && item.state === "waiting_input" && item.attempt === question.attempt),
    replyToSubtask: (subtaskId: string, text: string) =>
      withCard(subtaskId, (id) => sendSubtaskReply(id, subtaskId, () => source.replyToSubtask(id, subtaskId, text), "card")),
    toggleWorkLog: (itemId: string) =>
      expanded.update((s) => {
        const next = new Set(s);
        if (!next.delete(itemId)) next.add(itemId);
        return next;
      }),
    setReplyDraft: (subtaskId: string, text: string) => replyDrafts.update((d) => ({ ...d, [subtaskId]: text })),
    cards,
    card: <T,>(itemId: string, key: string, fallback: T): T => (cardSlot(itemId)()?.[key] as T | undefined) ?? fallback,
    setCard,
    clearCard,
    highlight,
    viewport,
    timeline,
    settled,
    /** 会话关系: the loaded thread's children, empty while another thread's snapshot loads. */
    relationships: computed(() => {
      if (!loadedId() || loadedId() !== selectedId()) return [];
      const children = new Map<string, ReturnType<typeof childrenOf>[number]>(summary()?.subtasks.map((child) => [child.id, child]));
      for (const child of childrenOf(items())) children.set(child.id, child);
      return [...children.values()];
    }),
    revealRequest,
    /** The main timeline handles requests once its list and snapshot are ready. */
    focusMainItem: (itemId: string) => {
      const threadId = selectedId();
      if (!threadId) return;
      batch(() => {
        view.set("thread");
        revealRequest.set({ threadId, itemId });
      });
    },
    /** Scrolls the loaded timeline to an item and highlights it. */
    reveal: (target: string) => {
      if (!settled()) return;
      const itemId = cardOf(target);
      const index = displayItems().findIndex((i) => matchesTimelineItem(i, itemId));
      if (index < 0) {
        const id = loadedId();
        if (id && !items().some((i) => i.id === itemId)) void revealMatch({ threadId: id, itemId, snippet: "" });
        return;
      }
      // A card inside a folded group opens its group, so the card is on screen.
      const row = displayItems()[index];
      if (row?.kind === "subagent_group" && row.id !== itemId) commitCards({ ...cardData, [row.id]: { ...cardData[row.id], open: true } }, [row.id]);
      // A warning inside a closed warning row opens the row (its open state is the work log's).
      if (row?.kind === "warning_group" && row.id !== itemId && !expanded().has(row.id)) expanded.update((open) => new Set(open).add(row.id));
      timeline.ref?.scrollToIndex({ index, animated: true, viewPosition: 0.3 });
      highlight.set(itemId);
      setTimeout(() => highlight() === itemId && highlight.set(null), 1200);
    },
    /** How many times the reader scrolled the thread's list themselves (a wheel or a drag): `holdAnchor` gives way to them. */
    userScrolls: () => userScrolls,
    noteUserScroll: () => { userScrolls++; },
    /** Ticks on every scroll event of the thread's list (the reader's or the app's own): `watchPending` notes a card's place when it stops. */
    scrollTick,
    noteScroll: () => scrollTick.update((n) => n + 1),
    /** Puts a row back in view when it is not: the line of a run that was shut from its end (cards/ToolRun), which may have been
     * scrolled off while the run was tall. A row already in view is left where it is. */
    showRow: (itemId: string) => {
      setTimeout(() => {
        const index = displayItems().findIndex((item) => item.id === itemId);
        const { first, last } = viewport();
        if (index >= 0 && (index < first || index > last)) timeline.ref?.scrollToIndex({ index, animated: false, viewPosition: 0.3 });
      }, 50);
    },
    flash: (itemId: string) => {
      highlight.set(itemId);
      setTimeout(() => highlight() === itemId && highlight.set(null), 1200);
    },
    /** Whether 跳过 does anything: only a source with `answerQuestion` can skip (data/question-skip.ts). */
    canSkipQuestion: () => canSkipQuestion(source),
    answerQuestion: (itemId: string, answer: QuestionAnswer | null) =>
      withCard(itemId, async (id) => {
        if (source.commandActions && answer) {
          const payload = Object.fromEntries(Object.entries(answer).map(([question, entry]) => [question, { ...entry, note: null }]));
          await source.commandActions.answer(id, itemId, payload);
        } else await source.answerQuestion?.(id, itemId, answer);
      }, (i) => i.kind === "question" && i.state === "waiting", questionReadOnly),
    /** Whether 不回答 can be sent: a decline is a signed command, so only a source with command actions has it. */
    canDeclineQuestion: () => !!source.commandActions?.declineQuestion,
    /** False when nothing was signed: the thread is not ready, or the card no longer offers a decline. */
    declineQuestion: async (itemId: string) => {
      let sent = false;
      await withCard(itemId, async (id) => { sent = true; await source.commandActions?.declineQuestion?.(id, itemId); },
        (i) => i.kind === "question" && i.state === "waiting" && !!i.declinable, questionReadOnly);
      return sent;
    },
    reviewPlan: async (itemId: string, decision: { start: true; mode: Mode } | { start: false; feedback: string },
      expectedBinding?: { request: string; bind: string }) => {
      let sent = false;
      await withCard(itemId, async (id) => {
        if (source.commandActions) {
          const runtimeMode: Record<Mode, PlanApprovalMode> = {
            只读: "read_only", 需审批: "approval_required", 自动: "auto", 自动编辑: "auto_edit", 完全放行: "full_access",
          };
          await source.approve(id, itemId, decision.start ? "approve_once" : "decline",
            { ...(decision.start ? { mode: runtimeMode[decision.mode] } : { feedback: decision.feedback }), expectedBinding });
          sent = true;
        } else if (source.reviewPlan) {
          await source.reviewPlan(id, itemId, decision);
          sent = true;
        }
      }, (i) => i.kind === "plan_review" && i.state === "waiting", approvalReadOnly);
      if (!sent) throw new ProtocolError("not_sent", "The plan is no longer available to decide");
    },
    /** A decision on an approval card. `scope` is the signed approval's scope: the writer derives the rule of a
     * remembered approval from the bound action, so no pattern travels. The scope names the quiet line afterwards.
     * `expectedBinding` is the request and bind the person reviewed: the source refuses a request that changed. */
    approveWith: (itemId: string, decision: ApprovalDecision, options?: string | { feedback?: string; scope?: ApprovalScope; expectedBinding?: { request: string; bind: string }; profile?: ProfileId }) => {
      const { feedback, scope, expectedBinding, profile } = typeof options === "string" ? { feedback: options } : options ?? {};
      // In a read-only child nothing durable is ever signed, whatever the record offered or a press asked for.
      if (readOnlyChild() && ((scope !== undefined && scope !== "once") || durableDecision(decision))) {
        return Promise.reject(Object.assign(new Error("scope_not_offered"), { code: "scope_not_offered" }));
      }
      return withCard(itemId, async (id) => {
        await source.approve(id, itemId, decision, { ...(feedback !== undefined && { feedback }), ...(scope && { scope }), ...(expectedBinding && { expectedBinding }),
          ...(profile !== undefined && { profile }) });
        if (scope && scope !== "once") approvalNotes.update((notes) => ({ ...notes, [itemId]: scope }));
      }, (i) => i.kind === "approval" && i.state === "pending", approvalReadOnly);
    },
    /** The scope an approval was remembered with by this client, for its quiet line. */
    approvalNotes,
    /** One batch decision: `approve_once` with scope once, only while this store still shows `thread` and the item
     * still has the request and bind pinned when the batch started; the signed source re-reads the record and
     * rejects with `bind_mismatch` (sending nothing) if either changed. */
    approveBatchEntry: async (thread: ThreadId, item: ApprovalItem) => {
      if (loadedId() !== thread || !item.request || !item.approvalBind || !decidableApprovals().some(
        (candidate) => candidate.id === item.id && candidate.request === item.request && candidate.approvalBind === item.approvalBind,
      )) throw Object.assign(new Error("Approval no longer matches the reviewed request"), { code: "bind_mismatch" });
      // A request a card is deciding right now is not signed again.
      if (!claimDecision(item.id)) throw Object.assign(new Error("Approval is being decided"), { code: "in_flight" });
      try {
        await source.approve(thread, item.id, "approve_once", { scope: "once", expectedBinding: { request: item.request, bind: item.approvalBind } });
      } finally {
        releaseDecision(item.id);
      }
    },
    /** One decision from 审阅全部: `approve_once` (never remembers) or `decline`, covering both main thread and subagents,
     * strictly pinned to the snapshot's (request, bind). */
    decideReviewEntry: async (thread: ThreadId, item: ApprovalItem, decision: "approve_once" | "decline") => {
      if (loadedId() !== thread || approvalReadOnly() || !item.request || !item.approvalBind || !allDecidableApprovals().some(
        (candidate) => candidate.id === item.id && candidate.request === item.request && candidate.approvalBind === item.approvalBind,
      )) throw Object.assign(new Error("Approval no longer matches the reviewed request"), { code: "bind_mismatch" });
      if (!claimDecision(item.id)) throw Object.assign(new Error("Approval is being decided"), { code: "in_flight" });
      try {
        await source.approve(thread, item.id, decision, { scope: "once", expectedBinding: { request: item.request, bind: item.approvalBind } });
      } finally {
        releaseDecision(item.id);
      }
    },
    /** One guard for every signed decision of a request, shared by the card and the batch. */
    deciding: (id: string) => deciding().has(id),
    claimDecision,
    releaseDecision,
    decidableApprovals,
    allDecidableApprovals,
    approvalReviewOpen,
    supportsMidTurnModeSwitch,
    canResolveSecret: (item: SecretItem) => item.state === "waiting" && !item.unavailable && (!readOnly() || !!childSecretRoute(item)),
    resolveChildSecret,
    provideSecret: (itemId: string, value: string, delivery: SecretDelivery) =>
      source.commandActions ? withThread(async (id) => commands().provideSecret(id, itemId, value, delivery)) : withCard(
        itemId,
        async (id) => { await source.provideSecret?.(id, itemId, value, delivery); },
        (i) => i.kind === "secret" && i.state === "waiting" && isOffered(i, delivery),
      ),
    declineSecret: (itemId: string) =>
      source.commandActions ? withThread(async (id) => commands().declineSecret(id, itemId)) : withCard(
        itemId, async (id) => { await source.declineSecret?.(id, itemId); }, (i) => i.kind === "secret" && i.state === "waiting",
      ),
    deleteSecret: (itemId: string) =>
      source.commandActions ? withThread(async (id) => commands().deleteSecret(id, itemId)) : withCard(
        itemId,
        async (id) => { await source.deleteSecret?.(id, itemId); },
        (i) => i.kind === "secret" && i.state === "saved" && !!i.provided && deletable(i.provided.delivery),
      ),
    runScript: (name: string) => {
      const id = loadedId();
      return id && !readOnly() && id === selectedId() && source.runScript ? source.runScript(id, name) : Promise.resolve();
    },
    stopScript: (name: string) => {
      const id = loadedId();
      return id && !readOnly() && id === selectedId() && source.stopScript ? source.stopScript(id, name) : Promise.resolve();
    },

    // Attachments in the composer
    attachments,
    failedUploads,
    /** Sending waits until no upload has failed (retry or remove it first). */
    waitingForLogin,
    canSend: () => failedUploads() === 0 && !waitingForLogin(),
    waitingSend,
    uploadsOpen,
    /**
     * Send pressed before every attachment is uploaded: the chips stay (sending), uploads waiting for
     * send start (or resume), and the message goes when they are all encrypted. The draft keeps the
     * text until then.
     */
    heldNotice,
    refuseUnsettled,
    storageWarning,
    clearStorageWarning: () => storageWarning.set(null),
    requestedSettingsSection,
    requestedSettingsMachine,
    openSettingsSection: (section: string, machineId?: string) => batch(() => {
      requestedSettingsMachine.set(machineId ?? null);
      requestedSettingsSection.set(section);
    }),
    attachmentStorageAvailability: (): AttachmentStorageAvailability =>
      source.attachmentStorageAvailability?.() ?? { available: true, backend: "server" },
    checkAttachmentStorage: async (): Promise<AttachmentStorageAvailability> => {
      const result = source.checkAttachmentStorage
        ? await source.checkAttachmentStorage()
        : (source.attachmentStorageAvailability?.() ?? { available: true as const, backend: "server" as const });
      if (!result.available) {
        storageWarning.set({ message: result.message, settingsAction: !!result.settingsAction });
      } else {
        storageWarning.set(null);
      }
      return result;
    },
    newThreadAttachments,
    failedNewThreadUploads: () => newThreadAttachments().filter((a) => a.status === "failed").length,
    newThreadUploadsOpen: () => newThreadAttachments().some((a) => a.status !== "encrypted"),
    addNewThreadAttachments: async (list: PendingAttachment[], machineId?: string) => {
      if (!list.length) return;
      const remaining = Math.max(0, MAX_ATTACHMENTS - newThreadAttachments().length);
      const accepted = list.slice(0, remaining);
      const dropped = list.slice(remaining);
      revokePendingList(dropped);
      if (!accepted.length) return;
      const scope = ensureNewThreadScope(machineId);
      newThreadAttachments.update((cur) => [...cur, ...accepted]);
      for (const a of accepted) {
        if (a.status !== "uploading") continue;
        if (!newThreadAttachments().some((cur) => cur.id === a.id)) continue;
        await source.uploadAttachment(scope, a);
      }
    },
    removeNewThreadAttachment: (attachmentId: string) => {
      const current = newThreadAttachments();
      const removed = current.filter((a) => a.id === attachmentId);
      const scope = activeNewThreadUploadScope();
      for (const a of removed) {
        source.cancelAttachmentUpload?.(scope, a.id);
        revokePendingLocal(a);
      }
      newThreadAttachments.update((list) => list.filter((a) => a.id !== attachmentId));
      if (newThreadAttachments().length === 0) newThreadScope = null;
    },
    retryNewThreadAttachment: async (attachmentId: string, machineId?: string) => {
      const a = newThreadAttachments().find((x) => x.id === attachmentId);
      if (!a) return;
      const scope = ensureNewThreadScope(machineId);
      const next: PendingAttachment = { ...a, status: "uploading", progress: 0, error: undefined };
      newThreadAttachments.update((list) => list.map((x) => (x.id === attachmentId ? next : x)));
      await source.uploadAttachment(scope, next);
    },
    clearNewThreadAttachments: (opts?: { keepLocal?: boolean }) => {
      const current = newThreadAttachments();
      const scope = activeNewThreadUploadScope();
      if (!opts?.keepLocal) {
        for (const a of current) {
          source.cancelAttachmentUpload?.(scope, a.id);
          revokePendingLocal(a);
        }
      }
      newThreadAttachments.set([]);
      if (!opts?.keepLocal) newThreadScope = null;
    },
    /** Quoting an image is drawn only for a source that can capture one. A signed (live) source cannot: `capture_ref` captures
     * only terminal output and message text, and an image reference needs the source machine to seal it. */
    canCreateImageReference: !source.commandActions,
    sendWhenUploaded: (text: string, queue: boolean) =>
      withThread(async (id) => {
        const p = plan(text, queue);
        if (!p) return;
        batch(() => {
          waitingSend.set(p);
          heldNotice.set(null);
        });
        for (const a of [...attachments()]) {
          if (a.status !== "pending" && a.status !== "uploading") continue;
          if (!attachments().some((cur) => cur.id === a.id)) continue;
          await source.uploadAttachment(id, a);
        }
        settleWaiting();
      }),
    addAttachments: (list: PendingAttachment[]) =>
      withThread(async (id) => {
        if (!list.length) return;
        const remaining = Math.max(0, MAX_ATTACHMENTS - attachments().length);
        const accepted = list.slice(0, remaining);
        const dropped = list.slice(remaining);
        revokePendingList(dropped);
        if (dropped.length > 0) heldNotice.set(`单条消息最多添加 ${MAX_ATTACHMENTS} 个附件`);
        if (!accepted.length) return;
        attachments.update((cur) => [...cur, ...accepted]);
        for (const a of accepted) {
          if (a.status !== "uploading") continue;
          if (!attachments().some((cur) => cur.id === a.id)) continue;
          await source.uploadAttachment(id, a);
        }
      }),
    removeAttachment: (attachmentId: string) => {
      const tid = loadedId() ?? selectedId();
      const removed = attachments().filter((a) => a.id === attachmentId);
      for (const a of removed) {
        if (tid) source.cancelAttachmentUpload?.(tid, a.id);
        revokePendingLocal(a);
      }
      attachments.update((list) => list.filter((a) => a.id !== attachmentId));
      const failed = firstMessage();
      if (failed?.status === "failed" && failed.pendingAttachments?.some((a) => a.id === attachmentId)) {
        firstMessages.update((entries) => {
          const current = entries.get(failed.localId);
          if (!current?.pendingAttachments) return entries;
          const remaining = current.pendingAttachments.filter((a) => a.id !== attachmentId);
          const next = new Map(entries);
          next.set(failed.localId, {
            ...current,
            pendingAttachments: remaining.length > 0 ? remaining : undefined,
          });
          return next;
        });
      }
      settleWaiting();
    },
    retryAttachment: (attachmentId: string) =>
      withThread(async (id) => {
        const a = attachments().find((x) => x.id === attachmentId);
        if (!a) return;
        const next: PendingAttachment = { ...a, status: "uploading", progress: 0, error: undefined };
        attachments.update((list) => list.map((x) => (x.id === attachmentId ? next : x)));
        await source.uploadAttachment(id, next);
      }),

    // Images and files in messages
    lightbox,
    openLightbox: (itemId: string, images: ImageRef[], index: number) => {
      closeLightbox();
      lightbox.set({ itemId, images, index, zoom: 1 });
    },
    closeLightbox,
    /** Next or previous image of the message (no wrapping); the zoom goes back to fit. */
    stepLightbox: (delta: number) =>
      lightbox.update((l) => (l ? { ...l, index: Math.max(0, Math.min(l.images.length - 1, l.index + delta)), zoom: 1 } : l)),
    zoomLightbox: (zoom: number) => lightbox.update((l) => (l ? { ...l, zoom: Math.max(0.25, Math.min(8, zoom)) } : l)),
    /** 引用到回复: a quote chip of the image (a snapshot of it on its machine). */
    quoteImage: (image: ImageRef) => {
      if (readOnly()) return;
      addQuote({ id: image.id, label: image.name });
      closeLightbox();
    },
    preview,
    openPreview: (itemId: string, file: FileRef) => preview.set({ itemId, file, selection: null }),
    closePreview: () => preview.set(null),
    selectLines: (line: number, extend: boolean) => preview.update((p) => (p ? { ...p, selection: extendSelection(p.selection, line, extend) } : p)),
    /** 引用选中行: a quote chip of the selected lines. */
    quoteLines: () => {
      const p = preview();
      if (readOnly() || !p?.selection) return;
      addQuote({ id: `${p.file.id}:${p.selection.from}-${p.selection.to}`, label: linesLabel(p.file.name, p.selection) });
      preview.set(null);
    },
    /** Whether a file or image kept on its machine can be pulled or asked for again (`source.fetchFile`). */
    canFetchFile: !!source.fetchFile,
    fetchFile: (itemId: string, fileId: string) => withThread((id) => source.fetchFile?.(id, itemId, fileId) ?? Promise.resolve()),
    resources,
    previewCacheBytes,
    previewCacheMaxBytes: resources.cache.maxBytes,
    clearPreviewCache: () => resources.clearCache(),
    openAttachment,
    canExportAttachment: !!attachmentExporter && !!source.readAttachment,
    canSaveBytes: !!attachmentExporter,
    /** On iOS, binary image sharing goes through the native system share/save sheet (`attachmentExporter`). */
    canShareImage: platform.os === "ios" && !!attachmentExporter,
    saveBytes: async (name: string, bytes: Uint8Array): Promise<"saved" | "cancelled" | "unavailable" | "save_failed"> => {
      if (!attachmentExporter) return "unavailable";
      try {
        const ok = await attachmentExporter(sanitizeExportFilename(name), new Uint8Array(bytes));
        return ok ? "saved" : "cancelled";
      } catch {
        return "save_failed";
      }
    },
    copyImage: async (image: ImageRef, itemId?: string): Promise<boolean> => {
      try {
        const resolved = await resolveImageBytes(image, itemId);
        if (!resolved || resolved.bytes.length === 0) return false;
        let bin = "";
        for (let i = 0; i < resolved.bytes.length; i += 0x8000) bin += String.fromCharCode(...resolved.bytes.subarray(i, i + 0x8000));
        await Clipboard.writeImage(`data:${resolved.mime};base64,${btoa(bin)}`);
        return true;
      } catch {
        return false;
      }
    },
    shareImage: async (image: ImageRef, itemId?: string): Promise<"shared" | "cancelled" | "unavailable" | "share_failed"> => {
      if (platform.os !== "ios" || !attachmentExporter) return "unavailable";
      try {
        const resolved = await resolveImageBytes(image, itemId);
        if (!resolved || resolved.bytes.length === 0) return "share_failed";
        const ok = await attachmentExporter(sanitizeExportFilename(resolved.name || image.name), new Uint8Array(resolved.bytes));
        return ok ? "shared" : "cancelled";
      } catch {
        return "share_failed";
      }
    },
    storage: source.storage,
    knowsStorageId: (storageId: string) => source.storage?.knowsStorageId(storageId) ?? false,
    exportAttachment: (itemId: string, id: string): Promise<AttachmentExportOutcome> => {
      const thread = loadedId();
      const openedAt = generation;
      const readAttachment = source.readAttachment?.bind(source);
      if (!thread || !readAttachment || !attachmentExporter) return Promise.resolve("unavailable");
      return exportVerifiedAttachment(() => readAttachment(thread, itemId, id), attachmentExporter,
        () => openedAt === generation && loadedId() === thread && selectedId() === thread);
    },
    canExportArtifact: !!attachmentExporter && !!source.artifacts,
    exportArtifact: (thread: ThreadId, item: ArtifactItem): Promise<AttachmentExportOutcome> => {
      const openedAt = generation;
      const port = source.artifacts;
      if (!port || !attachmentExporter || item.state !== "active") return Promise.resolve("unavailable");
      const ext = item.artifactKind === "html" ? ".html" : item.artifactKind === "markdown" ? ".md" : item.artifactKind === "site" ? ".tar" : ".txt";
      const cleaned = item.title
        .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_")
        .replace(/^\.+/, "")
        .trim();
      const safeStem = [...cleaned].slice(0, 64).join("").trim() || item.artifact;
      const name = safeStem.toLowerCase().endsWith(ext) ? safeStem : `${safeStem}${ext}`;
      return exportVerifiedAttachment(
        async () => ({ name, bytes: await port.loadBytes(thread, item) }),
        attachmentExporter,
        () => openedAt === generation && loadedId() === thread && selectedId() === thread,
      );
    },
    /** Saves an attachment or project resource on explicit user click (never auto-opens). */
    downloads,
    download: async (itemId: string, fileId: string): Promise<"saved" | "cancelled" | "unavailable" | "save_failed"> => {
      downloads.update((d) => {
        const entry = `${itemId}/${fileId}`;
        return d.length >= MAX_DOWNLOAD_HISTORY ? [...d.slice(-(MAX_DOWNLOAD_HISTORY - 1)), entry] : [...d, entry];
      });
      if (!attachmentExporter) return "unavailable";
      const thread = loadedId();
      if (!thread) return "unavailable";
      const activeLb = lightbox();
      const img = activeLb?.images.find((entry) => entry.id === fileId);
      if (img) {
        try {
          const resolved = await resolveImageBytes(img, itemId);
          if (!resolved || resolved.bytes.length === 0) return "save_failed";
          const ok = await attachmentExporter(sanitizeExportFilename(resolved.name || img.name), new Uint8Array(resolved.bytes));
          return ok ? "saved" : "cancelled";
        } catch {
          return "save_failed";
        }
      }
      if (source.readAttachment) {
        try {
          const outcome = await exportVerifiedAttachment(
            () => source.readAttachment!(thread, itemId, fileId),
            attachmentExporter,
            () => loadedId() === thread && selectedId() === thread,
          );
          return outcome === "saved" ? "saved" : outcome === "cancelled" ? "cancelled" : outcome === "unavailable" ? "unavailable" : "save_failed";
        } catch {
          return "save_failed";
        }
      }
      return "unavailable";
    },
    /** Opens a file in the in-app viewer (never executes downloaded files automatically). */
    opened,
    openExternal: (itemId: string, fileId: string) => {
      opened.update((d) => {
        const entry = `${itemId}/${fileId}`;
        return d.length >= MAX_DOWNLOAD_HISTORY ? [...d.slice(-(MAX_DOWNLOAD_HISTORY - 1)), entry] : [...d, entry];
      });
      const thread = loadedId();
      if (!thread) return;
      const row = items().find((it) => it.id === itemId);
      const fileRef = row && (row.kind === "user" || row.kind === "assistant")
        ? row.files?.find((f) => f.id === fileId)
        : undefined;
      if (!source.readAttachment) {
        if (fileRef?.lines?.length) preview.set({ itemId, file: fileRef, selection: null });
        return;
      }
      void (async () => {
        try {
          const shown = await openAttachment(itemId, fileId);
          if (shown) return;
          if (fileRef?.lines?.length && loadedId() === thread && selectedId() === thread) {
            preview.set({ itemId, file: fileRef, selection: null });
            return;
          }
          // Non-raster, non-text attachment (PDF/MP4/HEIC/archive): offer explicit save instead of a silent no-op.
          if (attachmentExporter && loadedId() === thread && selectedId() === thread) {
            await exportVerifiedAttachment(
              () => source.readAttachment!(thread, itemId, fileId),
              attachmentExporter,
              () => loadedId() === thread && selectedId() === thread,
            );
          }
        } catch {
          // Errors are isolated from fire-and-forget clicks.
        }
      })();
    },

    // Charts and tables in replies
    upDown,
    blockStates,
    blockState: (key: string): BlockState => blockStates()[key] ?? {},
    setBlockState: (key: string, patch: Partial<BlockState>) => blockStates.update((m) => ({ ...m, [key]: { ...m[key], ...patch } })),
    chartFullscreen,
  };
}

function createPreferences(repository?: ChatSettingsRepository) {
  const state = signal(initialChatSettings());
  return { state, actions: repository && manageChatSettings(repository, state.set) };
}

const REMEMBERED_THREADS = 200;

/** Last model choice per machine (new threads) and per thread, kept in the device settings. */
function createModelChoices(repository?: ChatSettingsRepository) {
  const saved = signal<SavedModelChoices>({ machines: {}, threads: {} });
  const loaded = Promise.resolve().then(() => repository?.readModelChoices()).then(read => {
    // A choice made before the read finished is newer than the stored one.
    if (read) saved.update(now => ({ machines: { ...read.machines, ...now.machines }, threads: { ...read.threads, ...now.threads } }));
  }, () => {});
  let writes = loaded;
  const write = () => {
    if (repository) writes = writes.then(() => repository.writeModelChoices(saved())).catch(() => {});
  };
  return {
    machines: () => saved().machines,
    threads: () => saved().threads,
    loaded,
    settled: () => writes,
    rememberMachine(machine: string, choice: ModelChoice) {
      saved.update(now => ({ ...now, machines: { ...now.machines, [machine]: choice } }));
      write();
    },
    rememberThread(thread: string, choice: ModelChoice) {
      saved.update(now => {
        const { [thread]: _, ...rest } = now.threads;
        return { ...now, threads: Object.fromEntries(Object.entries({ ...rest, [thread]: choice }).slice(-REMEMBERED_THREADS)) };
      });
      write();
    },
  };
}

/** The workspace of the last thread created per project (device setting `newThreadWorkspace`). Written when a thread is
 * created, never on a toggle; read for the new-thread default. */
function createWorkspaceChoices(repository?: ChatSettingsRepository) {
  const saved = signal<RememberedWorkspaces>({});
  const loaded = Promise.resolve().then(() => repository?.readWorkspaceChoices()).then(read => {
    // A choice made before the read finished is newer than the stored one.
    if (read) saved.update(now => Object.entries(now).reduce((all, [key, choice]) => rememberWorkspace(all, key, choice), read));
  }, () => {});
  let writes = loaded;
  return {
    get: (machineId: string, projectId: string): NewThreadWorkspaceChoice | undefined => saved()[workspaceMemoryKey(machineId, projectId)],
    all: () => saved(),
    loaded,
    settled: () => writes,
    remember(machineId: string, projectId: string, choice: NewThreadWorkspaceChoice) {
      saved.update(now => rememberWorkspace(now, workspaceMemoryKey(machineId, projectId), choice));
      if (repository) writes = writes.then(() => repository.writeWorkspaceChoices(saved())).catch(() => {});
    },
  };
}

/** The base of the last new worktree per project (device setting `newThreadBase`); the default forgets it. */
function createBaseChoices(repository?: ChatSettingsRepository) {
  const saved = signal<RememberedBases>({});
  const loaded = Promise.resolve().then(() => repository?.readBaseChoices()).then(read => {
    if (read) saved.update(now => ({ ...read, ...now }));
  }, () => {});
  let writes = loaded;
  return {
    get: (machineId: string, projectId: string): string | undefined => saved()[workspaceMemoryKey(machineId, projectId)],
    loaded,
    settled: () => writes,
    remember(machineId: string, projectId: string, base: string | null) {
      saved.update(now => rememberBase(now, workspaceMemoryKey(machineId, projectId), base));
      if (repository) writes = writes.then(() => repository.writeBaseChoices(saved())).catch(() => {});
    },
  };
}

/** Imported histories that neither method could continue, kept on this device until one is accepted (§11.5). */
function createContinueUnavailable(repository?: ChatSettingsRepository) {
  const saved = signal<UnavailableContinuations>({});
  const loaded = Promise.resolve().then(() => repository?.readContinueUnavailable()).then(read => {
    if (read) saved.update(now => ({ ...read, ...now }));
  }, () => {});
  let writes = loaded;
  const write = () => { if (repository) writes = writes.then(() => repository.writeContinueUnavailable(saved())).catch(() => {}); };
  return {
    get: (thread: string) => saved()[thread],
    loaded,
    settled: () => writes,
    set(thread: string, machine: string) {
      saved.update(now => ({ ...now, [thread]: { machine, at: Date.now() } }));
      write();
    },
    clear(thread: string) {
      if (!untracked(saved)[thread]) return;
      saved.update(({ [thread]: _, ...others }) => others);
      write();
    },
  };
}

/** Per-agent usage reading consent: gates reading local session history, sign-in accounts, and live quota
 * until the user explicitly chooses which agents to allow (or declines). */
function createUsageConsent(
  repository: ChatSettingsRepository | undefined,
  source: DataSource,
  machines: Signal<Machine[]>,
  allMachines: () => Machine[],
  connection: Signal<ConnectionState>,
  onSaved: (allowed: readonly RuntimeId[], syncedMachines: boolean) => Promise<void>,
) {
  const localPref = signal<UsageConsentPreference | null>(source.initialUsageConsent ?? null);
  const loaded = signal<boolean>(source.initialUsageConsent !== undefined);
  const saving = signal(false);
  const error = signal<string | null>(null);
  const pending = signal<ReadonlyMap<string, PendingMachineConsent>>(new Map());
  let touched = false;

  const ready = source.initialUsageConsent !== undefined
    ? Promise.resolve()
    : Promise.all([
        Promise.resolve().then(() => repository?.readUsageConsent()).catch(() => null),
        Storage.getItem(USAGE_CONSENT_STORAGE_KEY).then((raw) => readUsageConsent(raw)).catch(() => null),
      ]).then(([fromRepo, fromStorage]) => {
        if (!touched) {
          const saved = fromRepo ?? fromStorage;
          if (saved) localPref.set(saved);
        }
        loaded.set(true);
      });
  let writes = ready;

  const resolved = computed(() => loaded()
    ? resolveUsageConsent(machines(), localPref(), pending())
    : { decided: false, allowedRuntimes: [] as RuntimeId[] });
  const decided = () => resolved().decided;
  const allowedRuntimes = () => resolved().allowedRuntimes;
  const needsPrompt = () => loaded() && !resolved().decided;
  const denied = () => loaded() && resolved().decided && resolved().allowedRuntimes.length === 0;
  const canReadUsage = () => loaded() && resolved().decided && resolved().allowedRuntimes.length > 0;
  const agents = computed(() => consentAgentsForMachines(machines()));
  const authorizedMachines = (roster: () => Machine[]) => computed(() => {
    const cur = resolved();
    const overrides = pending();
    return roster().map((m) => filterMachineForUsage(m, cur, overrides));
  });
  const machinesForUsage = authorizedMachines(machines);
  const allMachinesForUsage = authorizedMachines(allMachines);
  const isRuntimeAllowed = (id: RuntimeId) => {
    const cur = resolved();
    return cur.decided && cur.allowedRuntimes.includes(id);
  };

  const persistLocal = (pref: UsageConsentPreference) => {
    localPref.set(pref);
    const serialized = serializeUsageConsent(pref);
    writes = writes
      .then(async () => {
        await Storage.setItem(USAGE_CONSENT_STORAGE_KEY, serialized).catch(() => {});
        if (repository) await repository.writeUsageConsent(pref).catch(() => {});
      })
      .catch(() => {});
  };

  const sendToMachine = async (machine: Machine, allowed: readonly RuntimeId[]): Promise<number | null> => {
    const setConsent = source.commandActions?.setUsageConsent;
    const current = effectiveMachineConsent(machine, pending());
    if (!setConsent || !current) return null;
    try {
      await setConsent(machine.id, [...allowed], current.revision);
      return current.revision + 1;
    } catch (err) {
      if (err instanceof ProtocolError && err.code === "stale_revision") {
        const fresh = await source.machines().catch(() => []);
        const latest = fresh.find((m) => m.id === machine.id)?.machineSettings?.usageConsent;
        if (latest) {
          await setConsent(machine.id, [...allowed], latest.revision);
          return latest.revision + 1;
        }
      }
      throw err;
    }
  };

  const submit = async (allowed: readonly RuntimeId[]): Promise<boolean> => {
    if (saving()) return false;
    const normalized = normalizeAllowedRuntimes(allowed);
    const next: UsageConsentPreference = { decided: true, allowedRuntimes: normalized };
    saving.set(true);
    error.set(null);
    touched = true;
    try {
      const targets = source.commandActions?.setUsageConsent && connection() === "connected"
        ? machines().filter((m) => m.online && !m.presenceUnknown && !!m.machineSettings?.usageConsent)
        : [];
      let succeeded = 0;
      const nextPending = new Map(pending());
      for (const machine of targets) {
        try {
          const minRevision = await sendToMachine(machine, normalized);
          if (minRevision !== null) {
            succeeded++;
            nextPending.set(machine.id, { allowedRuntimes: normalized, minRevision });
          }
        } catch {
          // Tracked below: fail only if no reachable target accepted the command.
        }
      }
      if (targets.length > 0 && succeeded === 0) {
        error.set(USAGE_CONSENT_COPY.saveFailed);
        return false;
      }
      if (succeeded > 0) pending.set(nextPending);
      persistLocal(next);
      await onSaved(normalized, succeeded > 0);
      return true;
    } finally {
      saving.set(false);
    }
  };

  const deny = () => submit([]);

  const setRuntimeAllowed = (id: RuntimeId, allowed: boolean) => {
    const cur = new Set(resolved().allowedRuntimes);
    if (allowed) cur.add(id);
    else cur.delete(id);
    return submit([...cur]);
  };

  return {
    loaded,
    ready,
    settled: () => writes,
    saving,
    error,
    resolved,
    decided,
    allowedRuntimes,
    needsPrompt,
    denied,
    canReadUsage,
    agents,
    machinesForUsage,
    allMachinesForUsage,
    canImportFrom: (machine: Machine) => canReadUsage() && allowedRuntimes().some(
      id => isRuntimeUsageAllowedOnMachine(machine, id, resolved(), pending()),
    ),
    isRuntimeAllowed,
    submit,
    deny,
    setRuntimeAllowed,
  };
}

function createRetiredMachines(repository?: ChatSettingsRepository) {
  const saved = signal<ReadonlySet<MachineId>>(new Set());
  const loaded = Promise.resolve().then(() => repository?.readRetiredMachines()).then(read => {
    if (read?.length) saved.update(now => new Set([...read, ...now]));
  }, () => {});
  let writes = loaded;
  const write = () => {
    if (repository) writes = writes.then(() => repository.writeRetiredMachines([...untracked(saved)])).catch(() => {});
  };
  return {
    ids: () => saved(),
    has: (id: MachineId) => saved().has(id),
    loaded,
    settled: () => writes,
    retire(id: MachineId) {
      if (untracked(saved).has(id)) return;
      saved.update(now => new Set([...now, id]));
      write();
    },
    restore(id: MachineId) {
      if (!untracked(saved).has(id)) return;
      saved.update(now => {
        const next = new Set(now);
        next.delete(id);
        return next;
      });
      write();
    },
  };
}

type StoreDirectory = {
  attachmentExporter?: AttachmentExporter | undefined;
  machines: Signal<Machine[]>;
  usageConsent?: ReturnType<typeof createUsageConsent>;
  rawMachines?: Signal<Machine[]>;
  retiredMachines?: ReturnType<typeof createRetiredMachines>;
  verifiedLogins?: Signal<ReadonlyMap<MachineId, ReadonlySet<string>>>;
  threadIndex: Signal<ThreadSummary[]>;
  split: ReturnType<typeof createSplit>;
  composerShortcut: Partial<Record<"main" | "right", { modEnter: () => void; modShiftEnter: () => void }>>;
  composerDrafts?: ReturnType<typeof createComposerDrafts> | undefined;
  chatSettingsOpen: Signal<boolean>;
  requestedSettingsSection: Signal<string | null>;
  requestedSettingsMachine?: Signal<string | null>;
  preferences: ReturnType<typeof createPreferences>;
  modelChoices: ReturnType<typeof createModelChoices>;
  workspaceChoices?: ReturnType<typeof createWorkspaceChoices>;
  projectListings?: ProjectListings;
  baseChoices?: ReturnType<typeof createBaseChoices>;
  unavailableContinuations?: ReturnType<typeof createContinueUnavailable>;
  newThreadRequest?: Signal<{ machineId: string; projectId: string; attach: boolean } | null>;
  workspaceSharing?: () => SharingIndex;
  showUsageLimits?: () => void;
};

export type Store = ReturnType<typeof createStore>;

/** A click on line `line` of a preview: selects it, or with Shift extends the selection from its anchor. */
export function extendSelection(sel: LineSelection | null, line: number, extend: boolean): LineSelection {
  if (!sel || !extend) return { anchor: line, from: line, to: line };
  return { anchor: sel.anchor, from: Math.min(sel.anchor, line), to: Math.max(sel.anchor, line) };
}

/** The quote chip's label for selected lines: "pay-callback.log L1204" or "… L1203–1205". */
export function linesLabel(name: string, sel: { from: number; to: number }): string {
  return sel.from === sel.to ? `${name} L${sel.from}` : `${name} L${sel.from}–${sel.to}`;
}
