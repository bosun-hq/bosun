import type { UploadOptions } from "./models/attachment-uploads.ts";
import type { ThreadChange } from "./models/thread-changes.ts";
import type { MachineReplacementMap, ReplacementChanges } from "./models/machine-roster.ts";
import type { RetryOffer } from "./models/task-offers.ts";
import type { ArtifactReply, ArtifactReplyReceipt } from "./models/artifact-actions.ts";
import type { SubtaskMoves } from "./models/reassign.ts";
import type { AccountProfile, LoginMethodsPort } from "./login-methods.ts";
import type { CloudMachinesPort } from "./cloud-machines.ts";
import type { IncomingTask, IncomingTaskDecision, IncomingTaskOutcome } from "./models/incoming-tasks.ts";
import type { WorkTaskPullRequest } from "./models/pull-requests.ts";
import type { DiscoveredProject, NativeImportReport, RuntimeSummary, UsageSummary } from "@bosun/identity";
import type { MachineTools } from "./machine-tools.ts";
import type { TerminalTransport } from "./terminal.ts";
import type { EditorPort } from "./editors.ts";
import type { NativeHistoryPort } from "./native-history-consent.ts";
import type { UserS3StoragePort } from "./s3-storage.ts";
import type { WebsitePublishPort } from "./models/website-publish.ts";
import type { McpServerSummary } from "./models/mcp-inventory.ts";
import type { DevelopmentPortsState, FolderNavigation, HandoffPreview, MachineTaskPolicy, PermissionMode, ProjectFolders, RuntimeBillingSnapshot, RuntimeUpdateChecksSnapshot, TaskClientCommand, TerminalPolicySnapshot, PermissionCaps, UsageConsentState, UsageSourceReport, WorkspaceAttachmentView, WorkspaceCleanupAfter, WorkspaceView } from "@bosun/protocol";
import type { TaskPolicyEdit } from "./models/task-policy.ts";
import type {
  BrowserShareSessionRecord,
  BrowserTab,
  ChildDecisionRecord,
  CreateBrowserShareInput,
  CreateWebhookInput,
  DeliveryWatchRecord,
  IngestWebhookInput,
  PlanConfirmOutcomeRecord,
  PlanLifecycleRecord,
  PlanWorkItemRecord,
  ScheduleWakeInput,
  SubmitDeliveryWatchEventInput,
  WakeJobRecord,
  WatchEventOutcomeRecord,
  WebhookBindingRecord,
  WebhookIngestOutcomeRecord,
} from "./automation.ts";
import type { ContextEdit, ForkedFrom, ForkSeedChoice } from "@bosun/protocol";
import type { ForkNotice } from "./models/thread-fork.ts";
import type { ProjectContext, ThreadResult } from "./models/project-context.ts";
import type { RunUsage } from "./models/run-usage.ts";
import type { FileNode, ProjectFile } from "./models/project-files.ts";
import type { PrCheckoutResult, PrDiffTarget, TicketMark, WorkStatus } from "@bosun/protocol";
import type { GitHubPreviewSource } from "./github/previews.ts";
import type { GatewayAddress, RuntimeSignIn, RuntimeSignInCode } from "./machine-settings.ts";
import type { ProjectTicket, ProjectTicketEdit, ThreadBrief, ThreadBriefEdit } from "./models/thread-brief.ts";
import type { ThreadMoveRecord } from "./models/thread-chain.ts";
import type { ThreadLink } from "./models/thread-links.ts";
import type { MoveThreadInput, MoveThreadResult, ThreadMoveStatus } from "./thread-mover.ts";

export type { DiscoveredProject, FolderNavigation, PermissionMode, ProjectFolders, RuntimeSummary, WorkspaceCleanupAfter };

export type MachineId = string;
export type ThreadId = string;
export type RuntimeId = RuntimeSummary["id"];

export type RuntimeLabel =
  | "Claude Code"
  | "Codex"
  | "Antigravity"
  | "DSH"
  | "Devin"
  | "Cursor"
  | "OpenCode"
  | "Grok"
  | "Kiro"
  | "Pi"
  | "Muse Code"
  | "fx";

export type ConnectionState =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "offline"
  | "needs_recovery";

export type WorkspaceMode = "worktree" | "main" | "scratch";

export type UsageRange = "24h" | "7d" | "30d" | "90d";
export type UsageChartStyle = "swimlanes" | "stacked" | "cumulative_matrix";
export type UsageMetric = "cost" | "tokens";
export type UsageViewTab = UsageMetric | "limits";
export type ThemePreference = "light" | "dark" | "system";
export type SendKeyPreference = "enter" | "mod_enter";

export interface ProjectInfo {
  id: string;
  name: string;
  path: string;
  /** Normalized Git remote (`host/owner/repo`), without credentials. */
  remote?: string;
  branch?: string;
  dirty?: boolean;
}

export interface Machine {
  id: MachineId;
  name: string;
  /** Its own name, when the shown one has a tag to tell it from another machine. */
  rawName?: string;
  os: "macOS" | "Linux";
  /** True when this machine is the verified local Bosun daemon running on the current host. */
  isLocal?: boolean;
  online: boolean;
  presenceUnknown?: boolean;
  lastSeen: string;
  lastSeenAt?: number;
  permissionCap?: PermissionMode;
  permissionCaps?: Partial<Record<RuntimeId, PermissionMode>>;
  runtimes: RuntimeSummary[];
  disabledRuntimes?: RuntimeId[];
  blockedRuntimes?: RuntimeId[];
  projects: ProjectInfo[];
  usage?: UsageSummary;
  /** The account key that the ids of its log sources were made under. Ids of different keys cannot be compared. */
  usageKey?: string;
  /** Whose history and quota the machine may read. Older machines say nothing. */
  usageConsent?: UsageConsentState;
  usageImport?: "idle" | "running" | "complete" | "failed";
  workspaceCleanup?: WorkspaceCleanupAfter;
  /** What the working trees that Bosun made take on its disk. */
  workspaceBytes?: number;
  /** The machine lists the working trees of a project. */
  supportsWorkspaceList?: boolean;
  /** The machine lists the folders of its threads without a project, and deletes them. */
  supportsScratchDirectories?: boolean;
  supportsProjectRemoval?: boolean;
  /** The machine hands out the files of its messages that the account's storage does not have. */
  supportsAttachmentRead?: boolean;
  supportsThreadDeletion?: boolean;
  /** URLs the machine asks for usage figures, and what they last said. */
  usageSources?: readonly UsageSourceReport[];
  /** The machine takes a refresh or removal of one of them. */
  managesUsageSources?: boolean;
  /** Whether Claude Code and Codex sessions from outside Bosun are imported there. */
  nativeImportConsent?: boolean;
  /** How many of them it imported, by project. */
  nativeImport?: NativeImportReport;
  /** Absent when the machine does not report its MCP servers. */
  mcpServers?: readonly McpServerSummary[];
  /** What each agent there offers: modes, and whether it obeys rules. */
  modeCaps?: Readonly<Partial<Record<RuntimeId, PermissionCaps>>>;
  /** How this machine is reached over SSH, as it says itself. */
  sshHost?: string;
  homeDirectory?: string;
  supportsWorktree?: boolean;
  supportsScratch?: boolean;
  /** True when the machine can run the main chat of a project. */
  supportsProjectChat?: boolean;
  /** The machine gives its Threads the context of their project. */
  supportsProjectContext?: boolean;
  /** The machine takes edits of the context that waited for it, and a newer context along with a message. */
  supportsContextEdits?: boolean;
  /** Threads on this machine can have a brief. */
  supportsThreadBrief?: boolean;
  /** Can end a pause at a usage limit, switch the runtime at one, and reassign paused subtasks. */
  supportsPauseActions?: boolean;
  /** The machine takes subtasks. */
  runsSubtasks?: boolean;
  /** The machine merges the commits of subtasks into the branch of their parent thread. */
  mergesStages?: boolean;
  /** Also of an agent that decides itself what it asks for. */
  runsSubtaskProfiles?: boolean;
  /** A main chat on this machine keeps tickets for later. */
  supportsProjectTickets?: boolean;
  /** The machine keeps the links between Threads and tells their agents about them. */
  supportsThreadLinks?: boolean;
  /** The machine lists the uncommitted changes in the folder of a thread. */
  supportsWorkspaceChanges?: boolean;
  /** The machine lists its folders and registers one that the user picks. */
  supportsProjectFolders?: boolean;
  /** The machine can clone a repository into one of its folders. */
  supportsProjectClone?: boolean;
  /** The computer left this account, for another one or for use without one. */
  leftAccount?: boolean;
  /** The machine can hand a thread over to another machine, and take one over. */
  supportsThreadMove?: boolean;
  /** The machine says why it cannot check a pull request out in a repository. */
  supportsCheckoutDetails?: boolean;
  /** The machine can start a new thread from a message of one of its threads. */
  supportsFork?: boolean;
  /** Codex and Claude Code can be signed in from here. */
  supportsRuntimeSignIn?: boolean;
  /** It can ask a server of the person's own for its models. */
  supportsGatewayModels?: boolean;
  /** What the machine does with tasks from other machines. */
  taskPolicy?: MachineTaskPolicy;
  /** What the machine does with tasks that its own threads start in their project. Older ones don't say. */
  ownTaskDecision?: MachineTaskPolicy["default"]["decision"];
  /** The machine can drop the rule for one machine. Older ones can only change it. */
  supportsTaskPolicyReset?: boolean;
  /** Whether the user's devices may see and open the servers that threads start there. */
  developmentPorts?: DevelopmentPortsState;
  /** Names the terminal service that runs there now. Absent when the machine offers no terminals. */
  terminalInstance?: string;
  /** Whether the user's devices may open terminals there. */
  terminalPolicy?: TerminalPolicySnapshot;
  /** Whether the machine looks for new versions of its agents' CLIs. */
  runtimeUpdateChecks?: RuntimeUpdateChecksSnapshot;
  /** How Claude Code and Codex are paid for there: a subscription or an API key. */
  runtimeBilling?: RuntimeBillingSnapshot;
  /** What a change of `disabledRuntimes` or of `name` builds on. Without it the machine takes no such change. */
  runtimePreferencesRevision?: number;
  labelRevision?: number;
  daemonVersion?: string;
  /** Directories the machine's agents used lately that are not registered. */
  discovered?: DiscoveredProject[];
}

/** A server that a thread's agent started and that listens on the machine's own address only. */
export interface DevelopmentServer {
  port: number;
  process?: { name: string; pid: number };
}

/** What a server answered for one page. Nothing of it ran. */
export interface DevelopmentServerPage {
  path: string;
  status: number;
  html: boolean;
  text: string;
}

export interface ModelOption {
  id: string;
  name: string;
  description?: string;
  efforts?: { id: string; label: string }[];
  defaultEffort?: string;
  /** The machine could not read yet whether the model has levels, and which. */
  effortsUnread?: boolean;
  fastOutput?: boolean;
}

export interface ModelChoice {
  runtime: RuntimeLabel;
  runtimeId: RuntimeId;
  model?: string;
  effort?: string;
  fast?: boolean;
}

export interface ModelCatalog {
  runtimeId: RuntimeId;
  runtime: RuntimeLabel;
  shortLabel: string;
  version?: string;
  experimental?: boolean;
  models: ModelOption[];
  defaultModel?: string;
  remainingPct?: number | null;
  limited?: boolean;
}

export type ThreadBadge = "waiting_approval" | "running" | "new_result" | null;
export type WaitingKind = "approval" | "question" | "plan" | "secret";

export interface ThreadLocation {
  machineId: MachineId;
  machineName: string;
  runtimeId: RuntimeId;
  runtime: RuntimeLabel;
  project: string;
  projectId?: string;
  path: string;
  branch: string;
  workspaceMode: WorkspaceMode;
  model: string;
  effort?: string;
  fast?: boolean;
  permissionMode: PermissionMode;
  /** The machine was removed from the account. The thread stays readable and accepts nothing new. */
  machineRemoved?: boolean;
}

export interface ThreadSummary {
  id: ThreadId;
  parentThreadId?: ThreadId;
  /** The task this thread runs. A task that no thread asked for has no parent. */
  taskId?: string;
  /** Which attempt of that task it runs, from 1. */
  taskAttempt?: number;
  /** `project` marks a session made to be the main chat of its project. */
  role?: "project";
  /** The main chat of the project that the user opened this Thread in. */
  homeThreadId?: ThreadId;
  /** The thread on another machine that this one says it carries on. It proves nothing by itself. */
  continues?: ThreadId;
  /** What this thread's machine last recorded about moving it. */
  move?: ThreadMoveRecord;
  /** The thread that a device of the user named as the one that carries on. */
  movedTo?: ThreadId;
  /** The threads this one carries on, oldest first. Only the last thread of a chain is listed. */
  earlier?: ThreadSummary[];
  createdAt?: number;
  /** On a main chat: what every Thread of the project starts from. */
  projectContext?: ProjectContext;
  /** On a main chat: edits of its context that its machine may not have saved yet. `shownContext` applies them. */
  contextEdits?: ContextEdit[];
  /** When the machine asks about the stages of its subtasks, as the header says. `stageLevel` has the default. */
  stages?: StageLevel;
  /** What this Thread has to do and why. */
  brief?: ThreadBrief;
  /** The version of the brief that the current one replaced. */
  briefBefore?: ThreadBrief;
  /** A copy of a conversation that another program wrote. */
  imported?: boolean;
  /** The key of the task in an issue tracker, as the person set it. `null` shows none, whatever the title or the branch says. */
  ticketKey?: string | null;
  /** The ticket that this Thread was started from. */
  ticketId?: string;
  /** On a main chat: what was written down for later, also what was closed. See `openTickets`. */
  tickets?: readonly ProjectTicket[];
  /** What the person said about the state of this task, and when. */
  workStatus?: { value: WorkStatus; at: number };
  /** The person's own group for this task inside its project. */
  group?: string;
  /** On a main chat: what the person decided about its tickets, by ticket id. */
  ticketMarks?: Readonly<Record<string, TicketMark>>;
  /** What devices of the account have typed here and not sent, where that is synced. */
  drafts?: readonly SyncedDraft[];
  /** The links that this thread recorded itself. `linkedThreads` joins them with those of the other side. */
  links?: readonly ThreadLink[];
  /** Set while the thread waits for the reset of a usage limit. Its machine holds what is sent to it. */
  usagePause?: UsagePause;
  /** The pull request of the branch this thread works on. */
  pullRequest?: WorkTaskPullRequest;
  /** The closing summary, once the agent called the Thread finished. */
  result?: ThreadResult;
  title: string;
  location: ThreadLocation;
  runtimeEpoch?: number;
  /** The message of another thread that this one goes on from, as its machine wrote it. */
  forkedFrom?: ForkedFrom;
  updatedAt: number;
  badge: ThreadBadge;
  unread: number;
  messageCount: number;
  waiting: WaitingKind[];
  archived?: boolean;
  pinned?: boolean;
  running: boolean;
  /** The runtime is still starting for the reply that runs. */
  starting?: boolean;
  lastPreview?: string;
  /** The working tree that Bosun made for this thread. */
  workspace?: WorkspaceView;
  /** The working tree of someone else that this thread works in. */
  attachment?: WorkspaceAttachmentView;
  /** The machine reported work in this session's directory that is not pushed anywhere. */
  localChanges?: boolean;
}

export type UsageLimitWindow = "five_hour" | "weekly" | "primary" | "secondary" | "unknown";

/** Work that stopped at a usage limit and can go on in the same session. */
export interface UsagePause {
  pauseId: string;
  /** What stopped: a run of a thread, or the attempt of a subtask. */
  run?: string;
  attempt?: string;
  /** The local id of the account, never a login. */
  account: string;
  window: UsageLimitWindow;
  resetAt: number | null;
  autoResume: boolean;
  resumeAt: number | null;
  /** How often the account was still limited when the work should have gone on. */
  postponed: number;
  since: number;
  /** Nobody can tell whether the last continue arrived. */
  deliveryUnknown?: true;
}

/** Schedules the continue of a pause, takes it back, continues now, or ends the pause. */
export interface LimitResumeInput {
  machineId: MachineId;
  threadId: ThreadId;
  pauseId: string;
  run?: string;
  attempt?: string;
  enabled: boolean;
  now?: boolean;
  end?: boolean;
}

export interface ForkThreadInput {
  threadId: ThreadId;
  /** The message to go on from. */
  item: string;
  mode: PermissionMode;
  workspace: "shared" | "worktree";
}

/** Whether the pages that agents make get a public address by themselves, and with whose key. */
export interface WebsiteChoice {
  auto: boolean;
  /** The account has its own key for here.now. The key itself is never shown. */
  ownKey: boolean;
}
/** A key of `null` removes it. */
export interface WebsiteChange { auto?: boolean; key?: string | null }

/** What the account wants to happen at a usage limit. */
export interface UsageLimitChoice {
  onLimit: "ask" | "auto";
  subtasks: boolean;
}

/** A message that waits in the mailbox of an offline machine. */
export interface WaitingMessage {
  id: string;
  text: string;
  files: number;
  sentAt: number;
  /** The machine refused it, or it waited too long. It certainly did not arrive. */
  failed?: boolean;
  /** Nobody can tell whether it arrived. It never counts as failed, and is only sent again by the person. */
  unknown?: boolean;
  answers?: QuestionReply;
}

export interface AttachmentMeta {
  id: string;
  name: string;
  bytes: number;
  kind: "image" | "file";
  mime: string;
  /** The size of a picture in pixels, when the record says it. */
  width?: number;
  height?: number;
  previewUrl?: string;
  pastedText?: boolean;
  textContent?: string;
}

export interface PendingAttachment extends AttachmentMeta {
  status: "pending" | "uploading" | "encrypted" | "failed";
  progress?: number;
  error?: string;
  blob?: Blob;
  /** The file itself is gone, so it has to be added again. */
  lost?: true;
}

export interface DiffLine {
  type: "context" | "add" | "del" | "hunk";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface UnifiedFileDiff {
  path: string;
  kind: "add" | "update" | "delete";
  added: number;
  removed: number;
  lines: DiffLine[];
  /** The new path of a file that was renamed. */
  movedTo?: string;
  /** The machine recorded only the start of the diff, so the counts are not the whole. */
  truncated?: boolean;
}

/** A file that differs from the last commit in the folder a thread works in, whoever changed it. */
export interface WorkspaceChange {
  path: string;
  kind: UnifiedFileDiff["kind"];
}

export interface WorkspaceChanges {
  /** False when the folder does not use Git, so nothing can be compared. */
  git: boolean;
  files: WorkspaceChange[];
  /** There are more files than these. */
  truncated: boolean;
}

export interface WorkspaceFileDiff extends UnifiedFileDiff {
  binary: boolean;
  /** Only the start of the diff is here. */
  truncated: boolean;
}

export interface UserItem {
  kind: "user";
  id: string;
  md: string;
  ts: number;
  steer?: boolean;
  attachments?: AttachmentMeta[];
  from?: string;
  /** The artifact whose page sent it. */
  via?: { artifact: string; version: number };
  /** The question that it answers, as its machine recorded it. */
  answers?: QuestionReply;
  /** Set when the message is the outcome of a subtask, not something the user wrote. */
  subtaskResult?: { taskId: string; failed: boolean };
  run?: string;
  /** The person wrote it, and its run began with it. */
  opensTurn?: true;
}

export interface AssistantItem {
  kind: "assistant";
  id: string;
  md: string;
  ts: number;
  streaming: boolean;
  interrupted?: boolean;
  run?: string;
  /** The agent that wrote it, when it is known. The thread can have switched to another one since. */
  runtime?: RuntimeLabel;
}

export interface ReasoningItem {
  kind: "reasoning";
  id: string;
  summary: string;
  text: string;
  /** 0 when the machine did not say. */
  durationMs: number;
  /** The text still arrives. */
  streaming?: boolean;
  ts: number;
}

export type ToolStepKind = "read" | "search" | "shell" | "edit" | "web" | "mcp" | "other";

export interface ToolStep {
  id: string;
  kind: ToolStepKind;
  /** `declined`: the request for it was refused, so it did not run. */
  status: "ok" | "failed" | "declined" | "running" | "interrupted";
  title: string;
  code?: string;
  duration: string;
  exitCode?: number;
  output?: string;
  /** The record holds only the start of the output. */
  outputTruncated?: boolean;
  /** Images and other files that a tool returned. */
  attachments?: AttachmentMeta[];
  /** The agent drew an image. The timeline shows it as one. */
  generatedImage?: {
    prompt?: string;
    /** The call only handed the work on. It ends at once, and the image comes later or not at all. */
    handedOn?: true;
  };
  /** The subtask that the call started, wrote to or came from, by the ID the agent gave it. */
  agentTask?: string;
  diff?: UnifiedFileDiff;
  /** How the row of a command or tool reads. Without it the row shows `title`. */
  call?: ToolCallText;
}

/** What a command or tool did, for counting a run of them: "读取 3 个文件、运行 2 个命令". */
export type ToolCallKind =
  | "read" | "edit" | "shell" | "search" | "list" | "web" | "agent" | "todo" | "mcp" | "step" | "other";

/** The words of one command or tool. Everything that comes from the agent or a page is one plain, cut line. */
export interface ToolCallText {
  kind: ToolCallKind;
  /** The app a browser or computer step drives. */
  app?: "browser" | "computer";
  /** The whole line of a tool without a verb: "docs.find", or what a step did. */
  summary: string;
  /** A built-in tool reads as a verb and its target: "读取" and "README.md". */
  verb?: string;
  target?: string;
  /** What the agent said a command does. */
  description?: string;
  /** Short arguments behind the line: " · q: 1". */
  after?: string;
  /** Arguments as rows, for the opened row. */
  args?: [string, string][];
  /** The full path of the file a tool worked on. */
  path?: string;
  /** A search that ran well and found nothing. */
  noMatches?: true;
}

export interface ToolRunItem {
  kind: "tool_run";
  id: string;
  summary: string;
  /** Commands and tools: a failed one is normal while an agent works, so it does not stand out. */
  quiet?: true;
  steps: ToolStep[];
  ts: number;
}

export type ApprovalType = "command" | "file_change" | "network" | "tool" | "permissions";
export type ApprovalState = "pending" | "approved" | "declined" | "cancelled";
/** `cancel` declines the request and stops the turn. */
export type ApprovalDecision = "approve_once" | "approve_session" | "approve_project" | "approve_machine" | "decline" | "cancel";

/** How far an approval can be remembered, for exactly the action it is about. */
export type ApprovalScopeName = "session" | "project" | "machine";

export interface ApprovalReceipt {
  decision: ApprovalDecision;
  by: string;
  at: number;
  signaturePreview: string;
  feedback?: string;
  /** The rule that the machine keeps for it. */
  rule?: string;
}

export interface ApprovalScopeTarget {
  machine: string;
  local: boolean;
  sameWorkspace?: boolean;
  trustedAutoAccept: boolean;
  project: string;
  runtime: string;
  mode: PermissionMode;
  cap?: PermissionMode;
  workspace?: string;
}

export interface ApprovalScopeSummary {
  taskCount: number;
  callerMode: PermissionMode;
  reasons: string[];
  impact: string;
  targets: ApprovalScopeTarget[];
}

export interface ApprovalTask {
  text: string;
  /** Machine, runtime, model and mode, as far as the request names them. */
  where: string[];
}

/** What the machine found in the text of a command. A machine from before this says nothing. */
export interface ApprovalEffects {
  /** Why it asks although this conversation runs ordinary commands without asking. */
  why?: string;
  reads: string[];
  writes: string[];
  deletes: string[];
  /** It also runs something whose files the text does not tell. */
  more: boolean;
}

export interface ApprovalItem {
  kind: "approval";
  id: string;
  requestId: string;
  bindDigest: string;
  /** The execution profile an approval consents to. The machine refuses one that does not name it. */
  profile?: string;
  type: ApprovalType;
  who: string;
  cwd: string;
  command: string;
  /** Set by the source when `command` is everything being approved, so it can be answered from its text alone. */
  commandComplete?: true;
  reason: string;
  effects?: ApprovalEffects;
  state: ApprovalState;
  onceOnly?: boolean;
  /** The scopes that the machine offers besides this one time. */
  scopes?: readonly ApprovalScopeName[];
  /** The machine can stop the whole turn instead of only declining. */
  canStopTurn?: true;
  /** Whether a declined request takes words: not at all, or as the next message. Without it they go with the answer. */
  declineNote?: "none" | "next_turn";
  mediated?: boolean;
  scopeSummary?: ApprovalScopeSummary;
  diffs?: UnifiedFileDiff[];
  hosts?: string[];
  /** What approving gives besides `command` and `diffs`, one line for each. */
  grants?: string[];
  tool?: {
    server: string;
    name: string;
    writes: boolean;
    args: [string, string][];
  };
  /** The subtasks that approving starts or sends text to. */
  tasks?: ApprovalTask[];
  receipt?: ApprovalReceipt;
  ts: number;
}

export interface QuestionOption {
  label: string;
  description?: string;
  /** Text or code that shows what the option leads to. */
  preview?: string;
  recommended?: boolean;
}

export interface QuestionPrompt {
  id: string;
  header: string;
  prompt: string;
  multiSelect: boolean;
  allowOther: boolean;
  options: QuestionOption[];
}

export type QuestionAnswer = Record<string, { selected: string[]; other: string | null }>;

/** Which question a message answers, and with what. */
export interface QuestionReply {
  /** The item of the question. */
  question: string;
  /** What was asked. The machine adds it to the message, so that it can be read without the question. */
  questions: Pick<QuestionPrompt, "id" | "header" | "prompt">[];
  /** Empty when the person rewrote the reply before it was sent. */
  answer: QuestionAnswer;
}

export interface QuestionItem {
  kind: "question";
  id: string;
  requestId?: string;
  bindDigest?: string;
  machine: string;
  runtime: RuntimeLabel;
  questions: QuestionPrompt[];
  state: "waiting" | "answered" | "skipped";
  /** The item in the thread's record, where `id` is the request. */
  recordId?: string;
  /** The agent does not wait for it. The answer is a message of the user. */
  followUp?: true;
  /** Its machine ties the answer to it, so no other message closes it. Before that, the user's next message did. */
  linked?: true;
  answer?: QuestionAnswer;
  /** The message that certainly answers it. */
  answeredBy?: string;
  /** The message that came after it, where nobody can tell whether it is the answer. */
  followedBy?: string;
  /** When its machine noted the answer, or that it was closed. */
  resolvedAt?: number;
  resolution?: string;
  ts: number;
}

export interface PlanDecisionFork {
  id: string;
  question: string;
  options: string[];
  recommended?: string;
  chosen?: string;
}

export interface PlanReviewItem {
  kind: "plan_review";
  id: string;
  requestId?: string;
  bindDigest?: string;
  planHash?: string;
  machine: string;
  runtime: RuntimeLabel;
  title: string;
  /** The plan as the agent wrote it. The steps are only what could be read from it. */
  markdown?: string;
  steps: string[];
  /** Optional decision forks shown only when explicit user choice is needed before execution. */
  decisions?: PlanDecisionFork[];
  /** Per-step runtime status once confirmed for continuous execution. */
  stepStates?: ("pending" | "running" | "done")[];
  /** True once confirmed: executes continuously within authorized mode ceiling without per-step prompts. */
  continuousAutoRun?: boolean;
  /** Modes allowed up to the thread's permission ceiling (strictest first). */
  allowedModes: PermissionMode[];
  currentMode: PermissionMode;
  state: "waiting" | "approved" | "declined" | "cancelled";
  chosenMode?: PermissionMode;
  feedback?: string;
  resolution?: string;
  ts: number;
}

export type SecretDelivery = "use" | "runtime_login" | "file";

export interface SecretItem {
  kind: "secret";
  id: string;
  requestId?: string;
  bindDigest?: string;
  machine: string;
  runtime: RuntimeLabel;
  label: string;
  reason: string;
  url?: string;
  consumer: { kind: "http"; host: string } | null;
  login: { runtime: string } | null;
  ttlHours: number;
  /** The same time as the machine wrote it. */
  ttlSeconds?: number;
  state: "waiting" | "saved" | "declined" | "expired" | "cancelled" | "deleted";
  deliveredMode?: SecretDelivery;
  /** Until when the machine waits for it. */
  expiresAt?: number;
  /** When the machine deletes what was provided. Absent once a runtime keeps it. */
  deleteAt?: number;
  /** The machine's code for why the request was cancelled. */
  cancelReason?: string;
  resolution?: string;
  ts: number;
}

export type SubtaskState =
  | "waiting_approval"
  | "waiting_input"
  | "queued"
  | "running"
  | "done"
  | "failed"
  /** The user said no before it started. */
  | "declined"
  /** It ended before it started, for another reason than the user's no. */
  | "not_started"
  | "cancelled"
  | "paused";

export type SubtaskPhase =
  | "planning"
  | "building"
  | "testing"
  | "reviewing"
  | "blocked"
  | "done"
  | "failed"
  | "cancelled";

export interface TaskQuestion {
  id: string;
  /** Empty when only a written answer fits. */
  options: string[];
}

/** When the machine asks the person about the stages of a thread. */
export type StageLevel = "each" | "merge" | "auto";

export type SubtaskIntegrationState =
  | "working" | "uncommitted" | "conflict" | "reviewing" | "changes" | "stale"
  | "returned" | "confirm" | "queued" | "merged" | "unavailable";

export interface SubtaskReview {
  /** The subtask that reviews. */
  task: string;
  verdict?: "pass" | "changes";
  summary?: string;
  findings?: string[];
}

/** How the commits of a subtask get into the branch of its parent thread. */
export interface SubtaskIntegration {
  state: SubtaskIntegrationState;
  level: StageLevel;
  /** The commit that a decision is about. */
  head?: string;
  /** The full ref it goes into. */
  target?: string;
  reason?: "parent_busy" | "target_dirty" | "no_changes" | "no_commits" | "unrelated_history";
  /** The merged commit. */
  merged?: string;
  base?: string;
  /** At most 30. `fileCount` has them all. */
  files?: { path: string; added: number; removed: number }[];
  fileCount?: number;
  added?: number;
  removed?: number;
  conflicts?: string[];
  review?: SubtaskReview;
}

export type SubtaskIntegrationDecision =
  | { action: "merge" }
  | { action: "return"; reason: string }
  | { action: "start" };

export interface SubtaskItem {
  kind: "subtask";
  id: string;
  parentThreadId: ThreadId;
  parentThreadTitle: string;
  childThreadId?: ThreadId;
  title: string;
  machineId?: MachineId;
  machine: string;
  machineOnline?: boolean;
  runtime: RuntimeLabel;
  permissionMode?: PermissionMode;
  state: SubtaskState;
  phase?: SubtaskPhase;
  currentAction?: string;
  dependsOn?: string[];
  /** Set when its commits go into the branch of the parent thread. */
  integration?: SubtaskIntegration;
  /** It reviews this subtask. */
  reviews?: string;
  /** It waits for the person to start it. */
  held?: boolean;
  progress?: { completed: number; total: number };
  blockingReason?: string;
  errorDetail?: string;
  resultSummary?: string;
  attempt?: number;
  attemptId?: string;
  /** False once it ended and its machine offers no further attempt. */
  canRetry?: boolean;
  retryOffer?: RetryOffer;
  moves?: SubtaskMoves;
  /** Set while the attempt waits for the reset of a usage limit. */
  usagePause?: UsagePause;
  summary: string;
  pendingPrompt?: string;
  /** It asked `pendingPrompt` itself. A reply that names this answers it. */
  question?: TaskQuestion;
  updatedAt: number;
  ts: number;
}

export interface ArtifactItem {
  kind: "artifact";
  id: string;
  title: string;
  artifactKind: "html" | "site" | "markdown" | "text" | "image";
  version: number;
  bytes: number;
  /** How many files a site has. */
  files?: number;
  mime: string;
  state: "active" | "deleted";
  /** Its page may send messages to the thread. */
  replies?: boolean;
  /** The public address of this version. */
  website?: string;
  previewHtml?: string;
  previewText?: string;
  ts: number;
}

export interface ThreadResultItem {
  kind: "thread_result";
  id: string;
  md: string;
  ts: number;
}

export interface StepListItem {
  kind: "step_list";
  id: string;
  /** Words that come with the steps, or a plan that has none. */
  md: string;
  steps: { text: string; state: "pending" | "running" | "done" }[];
  /** The turn still works on them. */
  active: boolean;
  ts: number;
}

export interface NoticeItem {
  kind: "notice";
  id: string;
  tone: "danger" | "warning" | "info" | "neutral";
  title: string;
  body: string;
  /** The program's own words, when `body` explains them. */
  detail?: string;
  /** The agent that ran then. The thread can have another one now. */
  runtime?: RuntimeLabel;
  /** One line without a card: something that only happened. */
  quiet?: boolean;
  /** It still goes on. */
  busy?: boolean;
  /** The run failed because the agent is signed out on its machine. */
  signedOut?: boolean;
  /** What the daemon calls it. */
  code?: string;
  /** A change of the thread's runtime, model or settings, which has a row of its own. */
  change?: ThreadChange;
  /** The turn of the runtime that a receipt is for. */
  epoch?: number;
  fork?: ForkNotice;
  /** The usage limit that stopped a run. */
  limit?: { run: string; account: string; window: UsageLimitWindow; resetAt: number | null; message?: string };
  ts: number;
}

export type TimelineItem =
  | UserItem
  | AssistantItem
  | ReasoningItem
  | ToolRunItem
  | ApprovalItem
  | QuestionItem
  | PlanReviewItem
  | SecretItem
  | SubtaskItem
  | ArtifactItem
  | NoticeItem
  | StepListItem
  | ThreadResultItem;

export interface QueuedMessage {
  id: string;
  text: string;
  attachments?: AttachmentMeta[];
  createdAt: number;
  replyToSubtaskId?: string;
  answers?: QuestionReply;
}

export interface ThreadSnapshot {
  summary: ThreadSummary;
  items: TimelineItem[];
  queued: QueuedMessage[];
  contextUsedTokens?: number;
  contextLimitTokens?: number;
  /** What each run used, oldest first. */
  runUsage?: RunUsage[];
  changedFiles?: string[];
  fileDiffs?: UnifiedFileDiff[];
  /** Rises when a file that was only on its machine has reached the account's storage. */
  attachmentsReady?: number;
}

export interface AttentionItem {
  id: string;
  threadId: ThreadId;
  threadTitle: string;
  machineId: MachineId;
  machineName: string;
  runtime: RuntimeLabel;
  /** `task_request` asks to accept a task from another machine. Its `itemId` is the request, not a timeline item.
   *  `stage` asks to start a subtask, or to merge its commits. */
  kind: WaitingKind | "task_request" | "stage";
  itemId: string;
  title: string;
  subtitle: string;
  ts: number;
}

export interface UsageBucket {
  key: string;
  label: string;
  byRuntimeCost: Partial<Record<RuntimeLabel, number>>;
  byRuntimeTokens: Partial<Record<RuntimeLabel, number>>;
  /** The whole day, or the hour with its end. */
  title?: string;
  byRuntimeRequests?: Partial<Record<RuntimeLabel, number>>;
  /** The requests among them that have no price. */
  byRuntimeUnpriced?: Partial<Record<RuntimeLabel, number>>;
  /** No machine reported this time, which is not the same as no usage. */
  missing?: true;
}

export interface UsageFilter {
  range: UsageRange;
  machineId: MachineId | null;
  runtime: RuntimeLabel | null;
  account?: string | null;
  /** Machines that nobody uses any more. What they lack is not mentioned, unless one of them is picked. */
  retired?: ReadonlySet<MachineId>;
}

export interface UsageMachineRow {
  machineId: MachineId;
  name: string;
  runtimes: RuntimeLabel[];
  /** Null when nothing of it has a price. */
  costUsd: number | null;
  tokens: number;
  /** Part of it has no price. */
  partial: boolean;
}

/** One day of the calendar. */
export interface UsageCalendarDay {
  day: string;
  tokens: number;
  requests: number;
  costUsd: number;
  unpriced: number;
  /** Not every machine reported it in full. */
  partial: boolean;
}

/** A machine without a quota to show for one of its agents. */
export interface QuotaGap {
  machineId: MachineId;
  machineName: string;
  runtime: RuntimeLabel;
  /** `login_unknown`: the machine could not read whether the agent is signed in. */
  state: "logged_out" | "login_unknown" | "no_figures";
}

/** A machine that keeps the numbers of these agents back until someone allows them. */
export interface UsageConsentRequest {
  machineId: MachineId;
  machineName: string;
  online: boolean;
  runtimes: RuntimeId[];
}

export interface UsageModelRow {
  model: string;
  runtime: RuntimeLabel;
  /** Null for a model without a price. */
  costUsd: number | null;
  tokens: number;
  shareCost: number;
  shareTokens: number;
}

export interface UsageTokenSplit {
  cacheRead: number;
  cacheWrite: number;
  output: number;
  uncachedInput: number;
  cacheSavingsUsd: number;
}

/** What each type of token cost, null where nothing of it has a price. */
export interface UsageTokenCosts {
  uncachedInput: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  /** The part of the total that no report splits, so that all parts add up to it. */
  other: number;
}

export interface QuotaLimitItem {
  id: string;
  machineId: MachineId;
  machineName: string;
  runtimeId: RuntimeId | "custom";
  runtime: string;
  windowLabel: string;
  kind: "percent" | "tokens" | "balance";
  /** For `percent`: 0..100 remaining. */
  remainingPct?: number;
  /** Uniform pace reference 0..100 (where expected remaining would be). */
  pacePct?: number;
  limited?: boolean;
  /** Read before the last, failed refresh. */
  cached?: boolean;
  /** The window starts with the next message. */
  notStarted?: boolean;
  /** Set when the reading is old or has no time: when it was taken. */
  staleText?: string;
  account?: string;
  accountLabel?: string;
  resetAt?: number;
  /** For `tokens`: raw numeric count (formatted via compactNumber). */
  tokenCount?: number;
  tokenPeriodLabel?: string;
  /** For `balance`: USD balance (formatted via formatBalance). */
  balanceUsd?: number;
}

export interface UsageCapabilities {
  ranges: readonly UsageRange[];
  machineFilter: boolean;
  tokenSplitAvailable: boolean;
  cacheWriteAvailable: boolean;
  cacheSavingsAvailable: boolean;
  /** False when no selected machine reported history, so the totals are unknown rather than zero. */
  historyAvailable?: boolean;
  /** False when no request of the selection has a price. */
  costAvailable?: boolean;
  notes?: string[];
  /** Notes about prices, which only matter where costs are shown. */
  costNotes?: string[];
}

export interface UsageSnapshot {
  range: UsageRange;
  sessions: number;
  activeRuntimes: RuntimeLabel[];
  totalCostUsd: number;
  totalTokens: number;
  tokenSplit: UsageTokenSplit;
  /** Left out by a source that only knows the total. */
  tokenCosts?: UsageTokenCosts;
  buckets: UsageBucket[];
  models: UsageModelRow[];
  limits: QuotaLimitItem[];
  /** What the figures of the chosen account may hold besides its own. */
  accountNote?: string;
  /** Why quotas are missing or old, one line for each agent on a machine. */
  limitNotes?: string[];
  limitGaps?: QuotaGap[];
  requests?: number;
  requestsByRuntime?: Partial<Record<RuntimeLabel, number>>;
  /** What fast mode added to the cost, for the agents that say so. */
  fastExtraByRuntime?: Partial<Record<RuntimeLabel, number>>;
  machineRows?: UsageMachineRow[];
  /** Token counts that agents and usage addresses report on their own. */
  tokenReadings?: { runtime: string; blocks: { title: string; lines: { label: string; value: string }[] }[] }[];
  /** The accounts to choose from, whatever the filter says. */
  accounts?: { id: string; label: string }[];
  capabilities?: UsageCapabilities;
  consent?: UsageConsentRequest[];
}

/** A text that waits in the input box of a device. */
export interface SyncedDraft {
  device: string;
  text: string;
  at: number;
}

export interface DeviceRosterItem {
  device: string;
  name: string;
  role: "client" | "machine";
  platform: string;
  addedAt: number;
  revokedAt?: number;
  current: boolean;
  online?: boolean;
  securityCode: string[];
}

/**
 * What a signed removal came to. Only the device list turns a device into a removed one, so `done` still waits for it. `uncertain`:
 * no answer, and the removal may have been recorded.
 */
export type DeviceRemovalOutcome = { kind: "done" } | { kind: "uncertain" } | { kind: "refused"; text: string; retry: boolean };

/**
 * `ask` until the person has answered; `available` once they said no or starting it failed;
 * `otherAccount` when this computer is in another account.
 */
export type LocalMachineOffer = "ask" | "available" | "otherAccount";

/** The computer that the desktop app runs on. `step` is set only while it is being connected. */
export interface LocalMachineInfo {
  name: string;
  platform: string;
  step?: LocalMachineStep;
  /** Set only while the background service that should run here has a fault. */
  fault?: "silent" | "restarting" | "failed" | "misplaced" | "updateWaits";
  /** Set with `updateWaits`: the threads with a turn, and whether a terminal is open. */
  waitsFor?: { threads: ThreadId[]; terminals: boolean };
}

export type LocalMachineStep = "installing" | "starting" | "pairing" | "connecting";

export interface MachineInviteCandidate {
  readonly device: string;
  readonly name: string;
  readonly platform: string;
  readonly role: "machine";
  readonly expiresAt: number;
  /** Resolves with the reason when pairing stops while the person still decides. */
  readonly stopped: Promise<unknown>;
  confirm(signal?: AbortSignal): Promise<{ device: string; name: string; platform: string }>;
  decline(signal?: AbortSignal): Promise<void>;
  close(): void;
}

export interface MachineInviteSasPrompt {
  readonly sas: string;
  readonly expiresAt: number;
  /** Resolves with the reason when pairing stops while the person still compares. */
  readonly stopped: Promise<unknown>;
  confirm(matches: boolean, signal?: AbortSignal): Promise<MachineInviteCandidate | null>;
  close(): void;
}

export interface MachineInviteHandle {
  readonly locator: string;
  readonly command: string;
  readonly relayOrigin: string;
  readonly expiresAt: number;
  compare(signal?: AbortSignal): Promise<MachineInviteSasPrompt>;
  close(): void;
}

export interface CloneProjectInput {
  folder: string;
  remote: string;
  name: string;
}

export interface CreateThreadInput {
  machineId: MachineId;
  projectId?: string;
  workspaceMode: WorkspaceMode;
  /** The branch or commit that a new working tree starts from. Without it that is the project's current branch. */
  base?: string;
  /** Works in this one of the project's working trees instead of a new one. */
  worktree?: string;
  runtimeId: RuntimeId;
  model?: string;
  effort?: string;
  fast?: boolean;
  permissionMode: PermissionMode;
  /** Makes this the main chat of the project, named `title`. */
  role?: "project";
  /** Opens a Thread in the project of this main chat. It needs a `title`. */
  home?: ThreadId;
  title?: string;
  text: string;
  attachments?: PendingAttachment[];
  /** The Threads it is linked to from the start. */
  links?: readonly ThreadId[];
  /** The ID to create it under, when it was chosen before. */
  id?: { thread: ThreadId; nonce: string };
  /** The thread on another machine that this one carries on. `package` comes from that machine, unchanged. */
  continues?: { thread: ThreadId; history: string; package?: unknown };
  /** The machine creates nothing after this time. It goes with `continues`. */
  expiresAt?: number;
  /** The project context for a main chat that starts with one. */
  context?: ProjectContext;
  /** What the Thread has to do. It goes with `home`. A machine that cannot keep one gets it in the first message. */
  brief?: Pick<ThreadBrief, "text" | "by">;
  /** The ticket of `home` that this Thread is started from. It is closed once the Thread exists. */
  ticket?: string;
  /** The open tickets of a main chat that this one carries on. */
  tickets?: readonly ProjectTicket[];
}

export type DataEvent =
  | { type: "connection"; state: ConnectionState }
  | { type: "auth_error"; code: string; message: string }
  | { type: "machines" }
  | { type: "threads" }
  | { type: "thread"; threadId: ThreadId }
  /** More of an answer that is being written. A `thread` event follows within half a second, for all that is not its text. */
  | { type: "text"; threadId: ThreadId; itemId: string }
  | { type: "subtasks" }
  | { type: "usage" }
  | { type: "devices" }
  | { type: "automation" };

/** A TAR or ZIP archive, and the page that opens first. */
export interface ArtifactSite {
  version: number;
  archive: Uint8Array;
  entry: string;
}

export interface BosunDataSource {
  readonly mode: "demo" | "live";
  readonly accountId?: string | undefined;
  readonly relayUrl?: string | undefined;
  readonly deviceId?: string | undefined;
  connection(): ConnectionState;
  /** Tries the server again now, instead of after the wait between two attempts. */
  reconnect?(): Promise<void>;
  machines(): Machine[];
  /** Which old enrollments of a computer a newer one replaced, as the account keeps it. */
  machineReplacements?(): MachineReplacementMap;
  /** Whether `replaceMachines` can write now: the account is connected and its decisions were read. */
  canReplaceMachines?(): boolean;
  replaceMachines?(changes: ReplacementChanges): Promise<void>;
  threads(): ThreadSummary[];
  thread(threadId: ThreadId): ThreadSnapshot | undefined;
  /** Whether the list of threads is still on its way after a connection. */
  threadsLoading?(): boolean;
  /** Whether the thread was deleted for good, here or on another device. */
  isThreadDeleted?(threadId: ThreadId): boolean;
  /** Whether messages of the thread are still being fetched, or could not be read on this device. */
  isThreadIncomplete?(threadId: ThreadId): boolean;
  /** The user is looking at this thread, so its messages are fetched before those of other threads. */
  threadOpened?(threadId: ThreadId): void;
  attentionItems(): AttentionItem[];
  subtasks(): SubtaskItem[];
  /** Tasks that other machines sent and that were not decided when this was read. */
  incomingTasks?(): IncomingTask[];
  /** Signs one decision. With `remember` the target treats every later task of that machine the same way. */
  decideIncomingTask?(id: string, decision: IncomingTaskDecision, remember: boolean): Promise<IncomingTaskOutcome>;
  usage(filter: UsageFilter): UsageSnapshot;
  /** The days of the last year with usage. Empty when no machine reports them. */
  usageCalendar?(filter: Omit<UsageFilter, "range">): UsageCalendarDay[];
  devices(): DeviceRosterItem[];
  /** What this client knows about the person who signed in. */
  account?(): AccountProfile;
  /** Lists and changes the ways to sign in. Absent where nobody signed in. */
  readonly loginMethods?: LoginMethodsPort | undefined;
  /** Machines that the server rents for this account. Absent without an account. */
  readonly cloudMachines?: CloudMachinesPort | undefined;
  /** The account's own S3 storage. Absent where this client can't change it. */
  readonly storage?: UserS3StoragePort | undefined;
  /** Publishes artifacts as public websites. Only in the desktop app. */
  readonly websites?: WebsitePublishPort | undefined;
  /** The daemon on this computer. Absent where there is none to ask. */
  readonly nativeHistory?: NativeHistoryPort | undefined;
  /** Opens projects in the editors of this computer. Absent outside of the desktop app. */
  readonly editors?: EditorPort | undefined;
  /** Absent without an account. */
  readonly machineTools?: MachineTools | undefined;
  /** Signs Codex or Claude Code in on a machine. For ChatGPT it returns the code that the person enters on OpenAI's page. */
  signInRuntime?(machineId: MachineId, runtime: RuntimeId, how: RuntimeSignIn): Promise<RuntimeSignInCode | undefined>;
  /** The models that a server of the person's own lists. The machine asks it, and saves nothing. */
  gatewayModels?(machineId: MachineId, runtime: RuntimeId, gateway: GatewayAddress): Promise<string[]>;
  renameMachine?(machineId: MachineId, name: string): Promise<void>;
  /** Signs a device out of the account for good. */
  removeDevice?: ((device: string) => Promise<DeviceRemovalOutcome>) | undefined;
  /** Set in the desktop app while this computer could run tasks for the account and does not yet. */
  localMachineOffer?(): LocalMachineOffer | null;
  /** The app is connected to its own computer only, because the server does not answer. */
  serverAway?(): boolean;
  localMachine?(): LocalMachineInfo | null;
  /** `true` installs the background service and adds this computer to the account. */
  answerLocalMachineOffer?(allow: boolean): Promise<void>;
  /** Updates the background service at once, which ends its turns and terminals. */
  updateLocalMachine?(): Promise<void>;
  /** Takes this computer out of the account it is in, and adds it to the one signed in to here. */
  switchLocalMachineAccount?(): Promise<void>;
  /** The desktop app has not shown the agents of this computer yet. */
  agentSetupPending?(): boolean;
  finishAgentSetup?(): Promise<void>;
  setRuntimeEnabled?(machineId: MachineId, runtime: RuntimeId, enabled: boolean): Promise<void>;
  inviteMachine?: ((signal?: AbortSignal) => Promise<MachineInviteHandle>) | undefined;
  refreshMachines?(): Promise<void>;
  subscribe(listener: (event: DataEvent) => void): () => void;

  /** True when files sent with a message reach the machine. */
  readonly sendsFiles?: boolean;
  /** Stores a file of a draft for its thread. The message that is sent with it then does not wait for the upload. */
  uploadAttachment?(threadId: ThreadId, attachment: PendingAttachment, options?: UploadOptions): Promise<void>;
  /**
   * These three end when the machine has taken the message. `onStored` is called before that, when the service keeps it,
   * from where it cannot get lost any more. A source that does not learn of it never calls it.
   */
  sendMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[], answers?: QuestionReply, onStored?: () => void): Promise<void>;
  steer(threadId: ThreadId, text: string, attachments?: PendingAttachment[], answers?: QuestionReply, onStored?: () => void): Promise<void>;
  queueMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[], onStored?: () => void): Promise<void>;
  editQueued(threadId: ThreadId, queuedId: string, text: string): Promise<void>;
  removeQueued(threadId: ThreadId, queuedId: string): Promise<void>;
  /** Messages that an offline machine has not received yet. */
  waitingMessages?(threadId: ThreadId): WaitingMessage[];
  dismissWaitingMessage?(threadId: ThreadId, id: string): Promise<void>;
  /** Sends a queued message to the active run in one step. Without it, callers steer and then remove. */
  promoteQueued?(threadId: ThreadId, queuedId: string): Promise<void>;
  interrupt(threadId: ThreadId): Promise<void>;

  approve(threadId: ThreadId, itemId: string, decision: ApprovalDecision, feedback?: string): Promise<ApprovalReceipt>;
  answerQuestion(threadId: ThreadId, itemId: string, answer: QuestionAnswer | null): Promise<void>;
  reviewPlan(
    threadId: ThreadId,
    itemId: string,
    decision:
      | { start: true; mode: PermissionMode; steps?: string[]; decisions?: Record<string, string> }
      | { start: false; feedback: string },
  ): Promise<void>;
  provideSecret(threadId: ThreadId, itemId: string, value: string, delivery: SecretDelivery): Promise<void>;
  declineSecret(threadId: ThreadId, itemId: string): Promise<void>;
  /** Has the machine delete a provided secret before its time. */
  deleteSecret?(threadId: ThreadId, itemId: string): Promise<void>;

  replyToSubtask(subtaskId: string, text: string, question?: string): Promise<void>;
  approveSubtask(subtaskId: string, decision: "approve_once" | "decline"): Promise<void>;
  cancelSubtask(subtaskId: string): Promise<void>;
  retrySubtask?(subtaskId: string): Promise<void>;
  /** Decides about the `head` and `target` that the subtask shows now. */
  integrateSubtask?(subtaskId: string, decision: SubtaskIntegrationDecision): Promise<void>;
  /** Absent when the machine of the thread cannot merge stages. */
  stageLevel?(threadId: ThreadId): StageLevel | undefined;
  setStageLevel?(threadId: ThreadId, level: StageLevel): Promise<void>;
  /** Resolves with whether the work goes on right now. */
  resumeLimit?(input: LimitResumeInput): Promise<boolean>;
  /** Moves a subtask to another place or gives its attempt up. A preview resolves with what would go along. */
  moveSubtask?(command: TaskClientCommand): Promise<HandoffPreview | undefined>;
  /** Absent while the settings of the account are not known. */
  usageLimitChoice?(): UsageLimitChoice | undefined;
  setUsageLimitChoice?(change: Partial<UsageLimitChoice>): Promise<void>;
  /** Absent while the settings of the account are not known. */
  websiteChoice?(): WebsiteChoice | undefined;
  setWebsiteChoice?(change: WebsiteChange): Promise<void>;
  openArtifactExternal?(threadId: ThreadId, artifactId: string): Promise<void>;
  loadArtifactPreview?(threadId: ThreadId, artifactId: string): Promise<void>;
  /** All files of a site whose preview was loaded, for its other pages and for 导出文件. */
  artifactSite?(threadId: ThreadId, artifactId: string): ArtifactSite | undefined;
  /** Sends what the page of an artifact wants to say to its thread. */
  replyArtifact?(threadId: ThreadId, reply: ArtifactReply): Promise<ArtifactReplyReceipt>;
  /** Deletes an artifact on all devices. */
  deleteArtifact?(threadId: ThreadId, artifactId: string): Promise<void>;

  /** Throws `ThreadCreatedError` when the thread was created and only its first message failed. */
  createThread(input: CreateThreadInput): Promise<ThreadId>;
  /** Starts a new thread from a message of another one. Asking again after no answer goes on with the same request. */
  forkThread?(input: ForkThreadInput): Promise<ThreadId>;
  /** What to do when nobody can tell whether the first turn of a fork got the excerpt. */
  settleFork?(threadId: ThreadId, item: string, attempt: string, choice: ForkSeedChoice): Promise<void>;
  /** Opens the home folder of a machine, or moves on from a page it returned. A page expires after a few minutes. */
  browseFolders?(machineId: MachineId, navigation?: FolderNavigation): Promise<ProjectFolders>;
  /** Registers the folder a page shows. Returns its project ID, also when it was registered before. */
  addFolder?(machineId: MachineId, folder: string): Promise<string>;
  /** Keeps this computer awake while an agent works on it, or lets it sleep. Fails when the system refuses. */
  readonly keepAwake?: ((on: boolean) => Promise<void>) | undefined;
  /** Removes the background service of this app, shows the app in Finder and quits it. */
  readonly uninstall?: (() => Promise<void>) | undefined;
  /**
   * Shows the system's folder chooser of this computer and registers what the person picks. `machineId` is this computer.
   * Returns `undefined` when they pick nothing.
   */
  readonly chooseLocalFolder?: ((machineId: MachineId) => Promise<string | undefined>) | undefined;
  /** Registers one of the machine's `discovered` directories. */
  addDiscovered?(machineId: MachineId, candidate: string): Promise<string>;
  /** Clones `remote` into a new directory `name` inside the folder a page shows, and registers it. */
  cloneProject?(machineId: MachineId, input: CloneProjectInput): Promise<string>;
  /** Replaces the context of a project. Fails when `context.rev` is no longer the current one. */
  setProjectContext?(chatId: ThreadId, context: ProjectContext): Promise<void>;
  /**
   * Changes the context from `before`, which the person saw, to `after`, and settles the conflicts in `resolves`. It is
   * kept until the main chat's machine has saved it, so it also works while that machine is offline.
   */
  editProjectContext?(chatId: ThreadId, before: ProjectContext, after: ProjectContext, resolves?: readonly string[]): Promise<void>;
  /** Replaces the brief of a Thread. Fails with `conflict` when `rev` is no longer the current one. */
  setThreadBrief?(threadId: ThreadId, edit: ThreadBriefEdit): Promise<void>;
  /** Adds a ticket (`rev` 0) or changes one. Fails with `conflict` when `rev` is no longer the current one. */
  saveTicket?(chatId: ThreadId, edit: ProjectTicketEdit): Promise<void>;
  /** Names a thread on every device. */
  setThreadTitle?(threadId: ThreadId, title: string): Promise<void>;
  /** `null` takes the key away. */
  setThreadTicketKey?(threadId: ThreadId, key: string | null): Promise<void>;
  /** Whether the server and the machine of the thread can delete it for good. */
  canDeleteThread?(threadId: ThreadId): boolean;
  /** Deletes the thread for good, on every device. Resolves only once its machine said that it is gone. */
  deleteThread?(threadId: ThreadId): Promise<void>;
  /** Says how far a task is, on every device. `null` leaves it to what its thread does. See `setTaskDone`. */
  setThreadWorkStatus?(threadId: ThreadId, status: WorkStatus | null): Promise<void>;
  /** Puts a task into one of the person's own groups, or takes it out. See `setTaskGroup`. */
  setThreadGroup?(threadId: ThreadId, group: string | null): Promise<void>;
  /** The same two for a ticket, which has no thread yet. */
  setTicketMark?(chatId: ThreadId, ticketId: string, mark: TicketMark): Promise<void>;
  /** Shows the account's other devices what is typed here and not sent. `null` takes it back. */
  publishDraft?(threadId: ThreadId, text: string | null): Promise<void>;
  /** Deletes a ticket that was not started. */
  deleteTicket?(chatId: ThreadId, ticketId: string): Promise<void>;
  /** Links two Threads, or removes the link. Resolves once one of their machines, if one is online, recorded it. */
  linkThread?(threadId: ThreadId, otherId: ThreadId, linked: boolean): Promise<void>;
  /** Carries a thread on in a new thread on another machine, and closes this one for good. */
  moveThread?(threadId: ThreadId, input: MoveThreadInput): Promise<MoveThreadResult>;
  /** What is known about a move of this thread that is not over, or that this device just made. */
  threadMove?(threadId: ThreadId): ThreadMoveStatus | undefined;
  /** Completes a move that stopped halfway. Resolves with the thread that carries on. */
  finishMove?(threadId: ThreadId): Promise<MoveThreadResult>;
  /** Gives the thread back to its machine. Fails while the new thread may still appear. */
  cancelMove?(threadId: ThreadId): Promise<void>;
  /** A thread that waits at a usage limit changes its runtime only when `pauseId` names that pause, which ends it. */
  setThreadModel(threadId: ThreadId, choice: ModelChoice, pauseId?: string): Promise<void>;
  setThreadPermissionMode(threadId: ThreadId, mode: PermissionMode): Promise<void>;
  markThreadRead?(threadId: ThreadId): Promise<void>;
  setThreadPinned?(threadId: ThreadId, pinned: boolean): Promise<void>;
  setThreadArchived?(threadId: ThreadId, archived: boolean): Promise<void>;
  /** Changes one part of the machine's rules for tasks from other machines. Fails when they changed meanwhile. */
  setTaskPolicy?(machineId: MachineId, edit: TaskPolicyEdit): Promise<void>;
  setDevelopmentPorts?(machineId: MachineId, enabled: boolean): Promise<void>;
  setTerminalsAllowed?(machineId: MachineId, allowed: boolean): Promise<void>;
  /** Opens terminals on the machine of a thread. */
  readonly terminals?: TerminalTransport | undefined;
  /** False when the service has no way for this client to talk to a machine directly. */
  readonly reachesDevelopmentServers?: boolean;
  readonly developmentServers?: ((threadId: ThreadId) => Promise<DevelopmentServer[]>) | undefined;
  /** Reads the start page of a server on another computer once. */
  readonly readDevelopmentServer?: ((threadId: ThreadId, server: DevelopmentServer) => Promise<DevelopmentServerPage>) | undefined;
  readonly stopDevelopmentServer?: ((threadId: ThreadId, server: DevelopmentServer) => Promise<void>) | undefined;
  /** Pull requests and issues of the thread's repository, read by its machine. */
  readonly githubPreviews?: GitHubPreviewSource | undefined;
  /** Squash merges the pull request at this commit. False when the thread's own record of it does not allow that. */
  mergePullRequest?(threadId: ThreadId, target: PrDiffTarget): Promise<boolean>;
  /** Switches the thread's folder to the pull request at this commit. `machineId` is the machine the person confirmed. */
  checkoutPullRequest?(threadId: ThreadId, machineId: MachineId, target: PrDiffTarget): Promise<PrCheckoutResult>;
  /** The uncommitted changes in the thread's folder, read from the machine now. */
  workspaceChanges?(threadId: ThreadId): Promise<WorkspaceChanges>;
  /** Compares with the last commit, or with the commit `base`. */
  workspaceDiff?(threadId: ThreadId, file: WorkspaceChange, base?: string): Promise<WorkspaceFileDiff>;
  /** The files of the thread's project, read from its machine. A `truncated` directory is listed by its own path. */
  listFiles?(threadId: ThreadId, path?: string): Promise<FileNode[]>;
  readFile?(threadId: ThreadId, path: string): Promise<ProjectFile>;
  /** Reads an image of the project as it is, up to 32 MB. */
  readProjectImage?(threadId: ThreadId, path: string): Promise<Uint8Array>;
  /** Reads a file that came with a message or that a tool made. Its error says why there is none. */
  readAttachment?(threadId: ThreadId, itemId: string, attachmentId: string): Promise<Uint8Array>;
  /** Saves a file to the downloads of this device. Left out where the browser does it. */
  saveFile?(name: string, bytes: Uint8Array): Promise<void>;
  setWorkspaceCleanup(machineId: MachineId, after: WorkspaceCleanupAfter): Promise<void>;
  refreshUsage(machineId?: MachineId): Promise<void>;
  /** Lets a machine read the history and quota of these agents, on top of those it may read already. */
  allowUsage?(machineId: MachineId, runtimes: readonly RuntimeId[], allowed?: boolean): Promise<void>;
  refreshRuntimes?(machineId: MachineId): Promise<void>;
  /** Switches an agent on or off on a machine, for every device of the account. */
  setRuntimeEnabled?(machineId: MachineId, runtime: RuntimeId, enabled: boolean): Promise<void>;
  setRuntimeUpdateChecks?(machineId: MachineId, enabled: boolean): Promise<void>;
  getWebPushCapability?(): { supported: boolean; vapidPublicKey?: string };
  getRegisteredWebPush?(): WebPushRegistrationPayload | null;
  isWebPushSessionStale?(): boolean;
  reconnectForWebPush?(): Promise<boolean>;
  registerWebPush?(subscription: WebPushRegistrationPayload | null): Promise<boolean>;

  // P0 (1)-(4) & P1 (5), (8): Wake, Cron, Webhooks, Plan Lifecycle, Child Decisions, Delivery Watches, Browser Sharing
  wakeJobs?(): WakeJobRecord[];
  refreshWakeJobs?(machineId?: MachineId): Promise<void>;
  scheduleWake?(input: ScheduleWakeInput): Promise<WakeJobRecord>;
  pauseWake?(jobId: string): Promise<void>;
  resumeWake?(jobId: string): Promise<void>;
  cancelWake?(jobId: string): Promise<void>;
  deleteWake?(jobId: string): Promise<void>;

  /** Reads the plans, decisions, webhooks and shared browsers of the machines again. */
  refreshAutomation?(machineId?: MachineId): Promise<void>;
  webhookBindings?(): WebhookBindingRecord[];
  createWebhook?(input: CreateWebhookInput): Promise<WebhookBindingRecord>;
  ingestWebhook?(input: IngestWebhookInput): Promise<WebhookIngestOutcomeRecord>;
  setWebhookPaused?(bindingId: string, paused: boolean): Promise<void>;
  deleteWebhook?(bindingId: string): Promise<void>;

  planLifecycles?(): PlanLifecycleRecord[];
  lastPlanConfirmation?(planId: string): PlanConfirmOutcomeRecord | undefined;
  updatePlanLifecycle?(
    planId: string,
    patch: { expectedRevision: number; title?: string; items?: PlanWorkItemRecord[] },
  ): Promise<PlanLifecycleRecord>;
  confirmPlanLifecycle?(
    planId: string,
    expectedRevision: number,
    mode: PermissionMode,
  ): Promise<PlanLifecycleRecord>;
  requestPlanRevision?(planId: string, feedback: string): Promise<PlanLifecycleRecord>;
  pausePlan?(planId: string): Promise<void>;
  resumePlan?(planId: string): Promise<void>;
  completePlan?(planId: string, summary: string): Promise<void>;
  cancelPlan?(planId: string, reason?: string): Promise<void>;

  childDecisions?(): ChildDecisionRecord[];
  answerChildDecision?(
    decisionId: string,
    approved: boolean,
    answer: string,
    rationale?: string,
  ): Promise<ChildDecisionRecord>;

  deliveryWatches?(): DeliveryWatchRecord[];
  submitDeliveryWatchEvent?(input: SubmitDeliveryWatchEventInput): Promise<WatchEventOutcomeRecord>;
  lastWatchOutcome?(watchId: string): WatchEventOutcomeRecord | undefined;
  cancelDeliveryWatch?(watchId: string): Promise<void>;

  browserShares?(): BrowserShareSessionRecord[];
  /** The tabs on a machine that can be shared now. Undefined until it has answered. */
  browserTabs?(machineId: MachineId): readonly BrowserTab[] | undefined;
  createBrowserShare?(input: CreateBrowserShareInput): Promise<BrowserShareSessionRecord>;
  revokeBrowserShare?(sessionId: string, reason?: string): Promise<void>;

  close?(): void;
}

export interface WebPushRegistrationPayload {
  endpoint: string;
  p256dh: string;
  auth: string;
}
