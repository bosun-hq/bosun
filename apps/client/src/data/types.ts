import type { Runtime } from "./runtime-registry";
import type { ArtifactKind, ArtifactMessageVia, MachineSettings, ProfileId, TaskProfilePolicy } from "@bosun/protocol";
import type { ApprovalProfile, ThreadProfile } from "./native-profiles";
import type { McpRisk, McpServerSummary } from "./mcp-inventory";
import type { PermissionApprovalScope, PermissionMode } from "@bosun/protocol";
import type { PermissionCaps, RecordBody, RuntimeBillingSnapshot, RuntimeUpdateChecksSnapshot, TerminalPolicySnapshot, TimelineSource, WorkspaceCleanup, WorkspaceView } from "@bosun/protocol";
import type { NativeImportReport, RuntimeSummary, UsageSummary } from "@bosun/identity";
import type { ReadPosition, WorkStatus } from "@bosun/protocol";
import type { ActionTarget } from "./approval-confirm";
import type { NetworkApproval } from "./network-approval";
import type { TaskResultDelivery } from "./task-result-delivery";
import type { ExactView } from "./exact-display";
import type { SubtaskRetryView } from "./subtask-retry";
import type { LocalImage } from "./attachments";
import type { BlobReference } from "@bosun/crypto";
import type { ThreadEvent } from "./thread-events";
import type { RunLabels } from "./run-labels";
import type { ModelChoice } from "../models";

// The client's view of Bosun data. Everything the UI shows comes through a `DataSource`
// (./source.ts); the fake demo or the encrypted local projection.
import type { AttemptPause, LimitTimelineItem, ThreadLimit } from "./limits";
import type { RunProgress } from "./progress";
import type { DiffAttempt, ReviewableChange } from "./live-diff-notes";
import type { ChildRelationship, RelationshipHeader } from "./threadRelationships";

import type { ContinueMethod, ImportedThreadHeader } from "./t3";
import type { ForkedFrom } from "@bosun/protocol";
import type { ForkNotice } from "./thread-fork";
import type { SubtaskPausedFields } from "./paused-actions";

export type MachineId = string;
export type ThreadId = string;

export type { Runtime };
export type { WorkStatus };

export type Machine = {
  id: MachineId;
  /** What a person reads: the inventory's name, else 另一台机器 (data/machine-name), never the id. */
  name: string;
  /** Original unadorned name when `name` has been disambiguated among distinct same-name hosts. */
  rawName?: string;
  /** `name` is that stand-in word because the machine has no name of its own: a rename field starts empty, never with it. */
  unnamed?: true;
  os?: "macOS" | "Linux";
  online: boolean;
  /** Human text for the last contact, e.g. "刚刚" or "2 小时前". */
  lastSeen: string;
  /** Unix milliseconds from verified contact or signed inventory, when available. */
  lastSeenAt?: number;
  /** Sequence of the latest verified, sealed inventory under the active account key. */
  inventorySeq?: number;
  /** Previously advertised terminal support, pending signed inventory after connection loss. */
  terminalInventoryPending?: true;
  machineSettings?: MachineSettings;
  /** A live directory has no current presence while the relay is disconnected. */
  presenceUnknown?: boolean;
  /** Private listener state from signed, sealed machine inventory. Omission means unsupported. */
  directLanEnabled?: boolean;
  /** Early CLI rows are usable, but setup must wait for the complete installed list. */
  runtimeScanPending?: true;
  usageImport?: "idle" | "running" | "complete" | "failed";
  installedRuntimes?: RuntimeSummary[];
  runtimes?: RuntimeSummary[] | null;
  usage?: UsageSummary;
  worktreeWorkspace?: true;
  /** §11.5 `workspaceAttach: true` (with `worktreeWorkspace: true`): the machine lists its worktrees and attaches threads. */
  workspaceAttach?: true;
  workspaceCleanup?: WorkspaceCleanup;
  clientTaskSend?: true;
  /** §8.8 `taskOrchestrationV1: true` in the signed inventory of this machine: as a thread's writer it serves the client forms of
   * `task_cancel` and `task_reopen`. Literal `true` only. */
  taskOrchestrationV1?: true;
  /** §11.5 `taskUserRetry: true` in the signed inventory of this machine: as a thread's writer it applies `task_retry` and
   * publishes `retry` on ended task cards (§8.8). Literal `true` only. */
  taskUserRetry?: true;
  /** §11.5 `pauseActions: true`: the machine ends or switches a paused thread, reassigns paused subtasks and takes carried
   * context. Literal `true` only. */
  pauseActions?: true;
  /** §11.5 `threadFork: true` in the signed inventory: as a thread's writer it forks the thread. Literal `true` only. */
  threadFork?: true;
  /** §§8.4, 8.6 `taskProfileChildren: true` in the signed inventory: the machine admits subtasks under the subtask profiles its
   * runtime rows list. Read only; nothing is offered from it yet. */
  taskProfileChildren?: true;
  /** §11.5 `taskProfilePolicy`: the subtask profiles the machine's task policy accepts. Read only. */
  taskProfilePolicy?: TaskProfilePolicy;
  /** The verified writer advertises project-less thread creation (§5.2.1). */
  scratchThreads?: true;
  /** §11.5 `scratchDirectoryManagement: true` (with `scratchThreads: true`): the machine lists and removes scratch directories. */
  scratchDirectoryManagement?: true;
  /** §11.5 `projectRemoval: true` in the signed inventory: the machine serves `project_remove` (§5.2.3). Literal `true` only. */
  projectRemoval?: true;
  /** Signed support for browsing and registering folders on this machine. */
  projectFolders?: true;
  /** The verified writer accepts the checkout refusal detail opt-in (§5.6.3). */
  prCheckoutRefusalDetails?: true;
  /** §11.5 `threadDeletion: true` in the signed inventory: the machine serves `thread_delete` for the threads it writes (§5.2.4). Literal `true` only. */
  threadDeletion?: true;
  mcpServers?: readonly McpServerSummary[];
  /** Verified per-runtime capabilities reported in encrypted machine discovery. */
  permissionCaps?: Partial<Record<RuntimeSummary["id"], PermissionCaps>>;
  nativeImport?: NativeImportReport;
  /** From this machine's verified, decrypted discovery inventory. */
  sshHost?: string;
  homeDirectory?: string;
  /** Saved terminal preference and local override from the writer's verified discovery (§5.12). */
  terminalPolicy?: TerminalPolicySnapshot;
  /** §5.14 preferences from this machine's latest verified discovery. */
  runtimeBilling?: RuntimeBillingSnapshot;
  /** §5.16: this machine's update-check setting from its verified discovery. Omission means no switch. */
  runtimeUpdateChecks?: RuntimeUpdateChecksSnapshot;
  /** The writer's daemon-instance ID from discovery. Omission means the terminal is unavailable. */
  terminalInstance?: string;
};

export type ThreadAttachment = {
  workspace: string; source: "managed" | "linked"; owner?: string; branch: string | null; state: "attached" | "missing";
};

/** Where a thread runs: shown in the composer's location pill. */
export type Location = {
  machineId: MachineId;
  runtime: Runtime;
  project: string;
  projectId?: string;
  /** A project-less thread in a scratch directory (§5.2.1): `project` reads 临时目录 and `path` is empty. */
  scratch?: true;
  path: string;
  /** "Opus", "GPT-5" */
  model: string;
  branch: string;
  mode: string;
  permissionMode?: PermissionMode;
};

/** What the sidebar shows next to a thread. */
export type ThreadBadge = "waiting_approval" | "running" | "new_result" | null;

/** A subtask as the sidebar tree shows it, under its parent thread. */
export type SubtaskSummary = {
  /** The task card's timeline item ID. */
  id: string;
  childThreadId?: ThreadId;
  task?: string;
  attempt?: string;
  dependsOn?: readonly string[];
  supersedes?: string;
  blockedBy?: readonly string[];
  title: string;
  machine: string;
  runtime: string;
  state: SubtaskState;
  breaker?: SubtaskBreaker;
  updatedAt?: number;
  usagePause?: AttemptPause;
  /** The runtime of the dispatching thread's run that sent the task (not the task's own `runtime`). */
  dispatchedBy?: Runtime;
  /** One line of the newest summary the verified task record carries (its `result.summary`, else `summary`), shortened. */
  latest?: string;
  /** Delivery evidence for the final outcome, derived from the parent's records. Older cached summaries may omit it. */
  resultDelivery?: TaskResultDelivery;
  /** The writer's validated offer to retry this ended attempt (§8.8), with what the parent's records add for the confirmation.
   * Absent when the card has none or it does not validate against the card. */
  retry?: SubtaskRetryView;
  /** §8.8: what the verified card says about the actions on a paused or unretired attempt. */
  paused?: SubtaskPausedFields;
  /** The subtask profile the attempt runs under (§8.4), when the card names one this client knows. */
  profile?: ProfileId;
  /** A profile attempt waiting for the person's approval in this thread before it is sent. */
  awaitingApproval?: true;
};

export type ThreadSummary = {
  /** What the verified header says about the thread's execution profile (§3.3); absent for a runtime that needs none. */
  executionProfile?: Exclude<ThreadProfile, { kind: "none" }>;
  usagePause?: ThreadLimit;
  workspace?: WorkspaceView;
  /** The worktree this thread is attached to and does not own, from its signed `workspace_attachment` item. */
  attachment?: ThreadAttachment;
  /** Missing on headers created before the first runtime switch. */
  runtimeEpoch?: number;
  /** The runtime, model and effort in force along the thread's records (data/run-labels.ts), by where an item first appeared:
   * what a message, card or run ran with, never the thread's current setting (`location`). A source that does not know
   * a thread's history leaves it out, and items then carry no label. */
  runLabels?: RunLabels;
  /** Historical changes and terminal runs with their own display positions. */
  threadEvents?: ThreadEvent[];
  reportedModels?: Record<string, string>;
  id: ThreadId;
  title: string;
  /** `title` is the first line of the first prompt, not a title the thread was given: it stays out of notifications
   * and off the lock screen. */
  promptTitled?: true;
  archived?: boolean;
  pinned?: boolean;
  /** Optional ticket key (e.g. BOS-412), encrypted in §6 metadata; null explicitly clears a previous value. */
  ticket?: string | null;
  /** Optional workflow status (todo / in_progress / review / done), encrypted in §6 metadata. */
  workStatus?: WorkStatus | null;
  /** The account's verified read position (§6 `readUpTo`). The open thread moves it when its latest result is seen. */
  readUpTo?: ReadPosition;
  /** Where the latest completed assistant message of the thread sits in its log (data/read-position.ts): past `readUpTo`, the
   * row says 新结果. Absent for a source that does not know positions. */
  resultAt?: ReadPosition;
  syncedDraft?: { device: string; text: string; refs: number; attachments: number };
  writerRevoked?: true;
  historyUnavailable?: true;
  parentThreadId?: ThreadId;
  location: Location;
  /** The effective settings and any change the writer has scheduled after the running turn. */
  writerSettings?: { record: string; current: ModelChoice; nextTurn?: ModelChoice };
  /** Milliseconds since the epoch. */
  updatedAt: number;
  badge: ThreadBadge;
  /** "1 条新结果" and similar, when `badge` is `new_result`. */
  badgeText?: string;
  messageCount: number;
  /** Locally stored unread count, when available from the data source. */
  unread?: number;
  /** The thread's own items waiting for the user (approvals, questions, plans, secrets). */
  waiting: WaitingKind[];
  /** True when the thread's latest run ended in `failed` (keeps recent failures visible in sidebar). */
  lastRunFailed?: true;
  /** Latest run evidence in an authenticated delegated child thread. */
  delegatedRun?: { status: NonNullable<RunProgress["status"]>; at: number };
  subtasks: SubtaskSummary[];
  relationshipHeader?: RelationshipHeader;
  childRelationships?: ChildRelationship[];
  /** Imported history (T3, Claude Code or Codex). Null preserves read-only status for a malformed import header. */
  imported?: ImportedThreadHeader | null;
  continuedFrom?: { threadId: ThreadId; method: ContinueMethod };
  /** The verified genesis header's fork lineage. */
  forkedFrom?: ForkedFrom;
};

export type ThreadMetadata = Partial<Pick<ThreadSummary, "title" | "archived" | "pinned" | "ticket" | "workStatus" | "readUpTo" | "syncedDraft">>;

/** A summary in the thread index and the per-thread revision it reflects. */
export type ThreadIndexEntry = ThreadSummary & {
  seq: number;
  /** Verified terminal metadata indexed locally. Undefined means a legacy header. */
  activityLastRun?: RunProgress | null;
};


export type LineRange = readonly [first: number, last: number];
export type ReferenceLink = { ref: string; label: string; thread?: ThreadId };
export type PreviewSource = { id: string; label: string; type: "file_range" | "terminal" | "image" | "message_text"; timeline?: TimelineSource };
export type ReferenceInput =
  | { type: "message_text"; itemId: string; text: string; source?: TimelineSource; selection?: LineRange }
  | { type: "file_range" | "terminal"; sourceId: string; range: LineRange; source?: TimelineSource }
  | { type: "image"; sourceId: string };
export type ReferenceImage = { type: "image"; mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; base64url: string };
export type ReferenceProvenance = TimelineSource & { thread: ThreadId; machine: Machine["id"]; selection?: LineRange };
export type ReferenceContent =
  | { type: "message_text" | "file_range" | "terminal"; text: string; range?: LineRange; truncated?: boolean; provenance?: ReferenceProvenance }
  | ReferenceImage;

export type Attachment = {
  name: string;
  size: string;
  bytes?: number;
  width?: number;
  height?: number;
  previewId?: string;
  attachmentId?: string;
  mime?: string;
  /** Optional §3.6.1 storage identifier inside the encrypted message body. */
  storageId?: string;
  /** True when the attachment carries an unrecognized or invalid storageId (shows 需要更新 Bosun). */
  unsupportedStorage?: boolean;
};

/** Where an image's bytes are, as the client sees them (Desktop-Media). */
export type ImageState = "loaded" | "loading" | "offline" | "missing";

/**
 * An image in a message. Images the user sends are encrypted with the attachment key and stored
 * on the relay as ciphertext (protocol §3.4); images an agent makes stay on its machine and come
 * back over the encrypted channel when opened.
 */
export type ImageRef = {
  id: string;
  name: string;
  /** Pixels of the original. */
  width: number;
  height: number;
  bytes: number;
  /** The decrypted, hash-checked bytes (`verifyAttachment`); never a URL from the message. Without
   * it the image is not shown (the fake source draws a mock instead). */
  local?: LocalImage;
  /** The machine it lives on (agent images), or the device it came from. */
  machine?: string;
  state?: ImageState;
  /** Colors of the mock screenshot the fake source draws instead of `src`. */
  tint?: string;
  accent?: string;
  /** Optional semantic status badge shown in the Lightbox footer (e.g. "当前文件", "文件已更改", "缓存，机器离线"). */
  badge?: string;
  /** Optional live-read project path (for saving/copying original bytes from the unified resource layer). */
  projectPath?: string;
  /** Optional attachment ID (for saving/copying fixed-version attachment bytes). */
  attachmentId?: string;
};

/** A non-image file in a message: a log, a PDF, an archive, a video. */
export type FileRef = {
  id: string;
  name: string;
  bytes: number;
  /** Small print after the size: "来自 iPhone · 已加密", "18 页", "dev-vm 生成". */
  detail?: string;
  /** The machine that keeps it (files over 100 MB stay there until pulled). */
  machine?: string;
  /** Text files: the lines the preview shows, numbered from `firstLine`. */
  lines?: string[];
  firstLine?: number;
  /** "remote": stays on `machine` until pulled; "pulling": on its way (`progress` 0…1). */
  state?: "ready" | "remote" | "pulling";
  progress?: number;
};

/** A file in the composer, before the message is sent (one 56pt chip each). */
export type PendingAttachment = {
  pastedText?: true;
  id: string;
  name: string;
  bytes: number;
  kind: "image" | "file";
  /** uploading: encrypting and uploading (`progress` 0…1); encrypted: uploaded as ciphertext;
   * failed: the upload failed (retry or remove); pending: uploads at send time (large images are
   * compressed first). `error` says why a failed one failed. */
  status: "uploading" | "encrypted" | "failed" | "pending";
  error?: string;
  progress?: number;
  width?: number;
  height?: number;
  tint?: string;
  accent?: string;
  /** The picked file's bytes on this device (`localFile`). */
  local?: LocalImage;
  mime?: string;
  /** User-picked bytes, kept in the live draft until upload succeeds. */
  picked?: Blob;
  /** Set only after the relay confirms commit. */
  committed?: BlobReference;
};

export type UserItem = {
  kind: "user";
  id: string;
  md: string;
  attachments?: Attachment[];
  refs?: ReferenceLink[];
  /** Unix ms timestamp from the verified record; omitted when unavailable. */
  ts?: number;
  /** Local delivery state for unconfirmed/failed echoes and first-message sends. */
  deliveryStatus?: "sending" | "accepted" | "failed";
  /** True when a local send failed and can be retried from the row. */
  failed?: boolean;
  /** "来自 iPhone · 已加密送达 Mac mini · 10:02" */
  meta?: string;
  /** Sent while the agent was generating, into the running turn. */
  steer?: boolean;
  /** The record's run (one agent turn), when it names one. */
  run?: string;
  /** Sending device ("这台 Mac", "iPhone") and time ("10:14"), for the prompt navigator. */
  from?: string;
  at?: string;
  /** Quoted references ("sign.py L91–93") and the recipient when not the main thread ("dev-vm · Codex"). */
  quotes?: string[];
  to?: string;
  /** Images and files sent with the message (Desktop-Media). */
  images?: ImageRef[];
  files?: FileRef[];
  /** Present when the user submitted this message from an interactive artifact (`artifact_reply`). */
  via?: ArtifactMessageVia;
};

export type AssistantItem = {
  kind: "assistant";
  id: string;
  md: string;
  refs?: ReferenceLink[];
  /** Unix ms timestamp from the verified record; omitted when unavailable. */
  ts?: number;
  /** Still being written: deltas arrive as `delta` events. */
  streaming: boolean;
  interrupted?: boolean;
  meta?: string;
  /** The record's run (one agent turn), when it names one: what ties this message to the turn it belongs to. */
  run?: string;
  /** Images and files the agent made; they stay on its machine. */
  images?: ImageRef[];
  files?: FileRef[];
  /** Fixed-version encrypted attachments emitted by the runtime (e.g. generated images). */
  attachments?: Attachment[];
};

export type WorkStep = { id: string; title: string; detail?: string };

/** One changed file of a `file_change` record: a row with its name and +added −removed. */
export type FileChangeRow = {
  /** The record it came from, and its place in `data.changes`. */
  item: string;
  index: number;
  /** Empty when the record names no file (the row then opens the file panel). */
  path: string;
  previewPath?: string;
  name: string;
  kind: "add" | "update" | "delete";
  /** The new file name when the change moves the file. */
  moved?: string;
  /** Absent when the record's diff is cut off or has no countable lines. */
  added?: number;
  removed?: number;
  /** The signed record says this change's diff was cut off: the card says so and shows no counts. */
  truncated?: boolean;
  status: "ok" | "running" | "failed" | "interrupted";
  /** The authenticated diff, when the record carries one that can be shown. */
  diff?: ReviewableChange;
};

export type WorkLogActivity = {
  run: RecordBody["run"];
  status: RecordBody["status"];
} & (
  | { kind: "reasoning"; text: string | string[] | null; summary: string[] }
  | { kind: "usage"; model?: string | undefined; account?: string | undefined; basis?: string | undefined;
      input?: number | undefined; cachedInput?: number | undefined; output?: number | undefined; reasoning?: number | undefined;
      costUsd?: number | undefined; turns?: number | undefined; durationMs?: number | undefined;
      last?: RecordBody["data"][string]; total?: RecordBody["data"][string] }
  | { kind: "tool_call"; server?: string | undefined; name?: string | undefined; durationMs?: number | undefined;
      input?: RecordBody["data"][string]; output?: RecordBody["data"][string]; error?: RecordBody["data"][string] }
);

/** One recorded thought of a merged row: its id (a live frame is read by it) and what the record carries of its text and duration. */
export type ThoughtPart = { id: string; text?: string; ms?: number };

export type WorkLogItem = {
  executionKey?: string;
  /** Redacted first line of a native tool's input. Only a typed command receipt can promote the row. */
  executionPreview?: { code: string; digest: string };
  kind: "worklog";
  toolCall?: boolean;
  activity?: WorkLogActivity;
  id: string;
  summary: string;
  steps: WorkStep[];
  /** A recorded `reasoning` item: what the runtime shared of its thinking (opened from the 思考过程 row). */
  reasoning?: string;
  /** How long the runtime thought, in ms, when the record says (`data.durationMs`; no record carries it yet). */
  reasoningMs?: number;
  /** Consecutive thoughts with nothing visible between them are one row (data/work-groups.ts): its parts, first to last. The row keeps the first one's id. */
  thoughtParts?: ThoughtPart[];
  /** A recorded `command` or `tool_call`: the row it is in a run's 工作记录 (`toolCall` is set). */
  call?: ToolCall;
  /** A run of consecutive calls and thoughts folded by the thread into one collapsed line (`toolCall` is set). */
  calls?: ToolCall[];
  /** Every record the folded line holds, so search and reveal find them. */
  members?: string[];
  terminalOutput?: boolean;
  diffs?: ReviewableChange[];
  /** A `file_change` record (or consecutive ones folded into one line): its files, one row each. */
  files?: FileChangeRow[];
  /** The end-of-turn rollup of a turn that changed several files: one entry per path, edits in record order. */
  rollup?: TurnRollup;
};

/** What a turn changed, by path. `added`/`removed` total only the edits whose diff was counted; `partial` says some were not
 * (a signed truncation, a change with no countable lines) or that the turn's start is outside the loaded window. */
export type TurnRollup = {
  files: { path: string; added: number; removed: number; partial: boolean; rows: FileChangeRow[] }[];
  added: number;
  removed: number;
  partial: boolean;
};

export type ApprovalState = "pending" | "approved" | "declined" | "cancelled";

/** `approval_request.type` (docs/protocol.md §3.3). */
export type ApprovalType = "command" | "file_change" | "network" | "tool";

/** "Allow from now on" scopes the card offers (Desktop-MCP): this thread, this machine, or every
 * read-only tool of the server (never offered for tools that change things). */
export type AllowScope = "session" | "project" | "machine" | "server_readonly";

/** The agent asks to run something: a command, a file edit, network access or an MCP tool. */
export type ApprovalItem = {
  executionKey?: string;
  executionDigest?: string;
  kind: "approval";
  id: string;
  actionKind?: "read" | "edit" | "create" | "command" | "mcp";
  path?: string;
  fileChanges?: { path: string; additions?: number; deletions?: number }[];
  offeredScopes?: PermissionApprovalScope[];
  /** Per-action refusal offered by the signed record. */
  rejectDecision?: "decline" | null;
  /** The signed native approval can queue explicitly submitted decline feedback on the same thread. */
  declineFeedbackAsMessage?: true;
  /** The signed approval separately offers an explicit turn stop. */
  canStopTurn?: boolean;
  rule?: string;
  type?: ApprovalType;
  /** The runtime's request id; one request is one card. */
  request?: string;
  /** The record's `bind`: what a signed approval is bound to. A batch pins it with the request. */
  approvalBind?: string;
  /** A bosun subtask approval that names an execution profile (§8.4): approved once, with that profile, or not here at all. */
  profile?: ApprovalProfile;
  /** A request that can only be allowed once (an Antigravity request, §10.5): no remembered scope and no 本线程不再询问 is offered. */
  onceOnly?: true;
  /** A request of a runtime whose own permission requests Bosun mediates under a signed profile (Antigravity, DSH): it is
   * shown by `exact` and decided only on its own card, never in a batch. */
  mediated?: true;
  /** The bound call or action exactly as the card shows it (data/exact-display.ts); drawn instead of the usual body. */
  exact?: ExactView;
  /** tool: the runtime's tool-use id of the call the approval is for. A subagent's card carries the same id, so the
   * approval of the call that spawned it is known (it belongs to the parent run, not to the subagent's transcript). */
  toolUse?: string;
  /** Files in a native Codex session patch request, including rename destinations. */
  codexSessionFiles?: string[];
  /** Optional root under which the native request asks for write access. */
  codexSessionRoot?: string;
  /** tool: the complete input the approval is bound to (the confirmation of a remembered scope shows all of it). */
  toolInput?: unknown;
  /** tool `SandboxNetworkAccess`: the host (and port) the sandbox asks to reach, as plain text for the card's main line, and
   * what was changed from what was sent (data/network-host.ts). */
  networkHost?: { text: string; note?: string };
  /** tool `ToolSearch`: what the agent looks up (data/tool-search.ts). */
  toolSearch?: { names: string[]; select: boolean; maxResults?: number; note?: string };
  /** The waiting record contains the reviewed command line or network endpoint required for batching. */
  batchDetails?: boolean;
  /** file_change: how many changes (files) the request covers; a batch takes only requests with exactly one. */
  changeCount?: number;
  /** file_change: a digest of the canonical changes (path, kind, counts and patch text); same patch, same digest. */
  changeHash?: string;
  /** The record's own `type` and `tool` as written (a type the card does not draw, such as `permissions`, stays
   * visible here); the batch bar groups and filters by them. */
  recordType?: string;
  recordTool?: string;
  /** Who decided and how, once decided (`by` is a device id, "policy" or a name; the card shows a name). */
  decision?: { by: string; decision: string; at?: number; remembered?: true };
  cancellation?: string;
  /** True when an orphaned waiting approval expired after daemon/runtime restart (non-actionable, history preserved). */
  expired?: true;
  /** file_change: lines added and removed over every change of the request. */
  counts?: { added: number; removed: number };
  /** "Claude Code · Mac mini" */
  who: string;
  cwd: string;
  /** The command (type command), or a one-line title for other types ("修改 1 个文件"). */
  command: string;
  reason: string;
  state: ApprovalState;
  /** file_change: the patch a legacy card supplies. */
  diff?: TokenizedDiff;
  /** Renderable patches in this approval, each tied to its original change index. */
  diffs?: ReviewableChange[];
  /** network: endpoint evidence from the bound action. */
  network?: NetworkApproval;
  /** network: host-only presentation on older items and demo cards. */
  hosts?: string[];
  /** tool: the MCP tool and its input as readable rows. */
  tool?: { server: string; registration?: string; name: string; /** A delegation approval's title (data/delegation-approval.ts). */ label?: string; risk?: McpRisk; scopeNote: string; writes: boolean; args: [string, string][] };
  /** Scopes offered besides once (runtime `choices`, plus Bosun's machine rules). */
  scopes?: AllowScope[];
  /** What the request does in the terms a rule is written in; the read-only preview of "始终允许此类" derives its rule from it. */
  target?: ActionTarget;
  /** "已由这台 Mac 批准 10:06" once decided. */
  resolution?: string;
  /** What the user typed when declining ("先部署到 staging"); sent to the agent as their reply. */
  feedback?: string;
  /** The native request, shown only behind "查看原始数据". */
  raw?: string;
};

/** One option of a structured question (#99 `question.data.questions[].options[]`). */
export type QuestionOption = { label: string; description?: string; recommended?: boolean; preview?: string };

export type Question = {
  id: string;
  header: string;
  prompt: string;
  multiSelect: boolean;
  allowOther: boolean;
  options: QuestionOption[];
};

export type QuestionAnswer = Record<string, { selected: string[]; other: string | null }>;

/** The agent asks the user 1–4 questions (Claude AskUserQuestion, Codex requestUserInput). */
export type QuestionItem = {
  kind: "question";
  id: string;
  /** "Mac mini", "dev-vm" */
  machine: string;
  runtime: string;
  questions: Question[];
  state: "waiting" | "answered" | "unanswered" | "skipped" | "declined";
  /** A waiting card the person may also decline with a signed command (§5.2 `answer`). */
  declinable?: boolean;
  answer?: QuestionAnswer;
  /** "你在 iPhone 上选的 · 15:22" */
  resolution?: string;
  /** Composer reply guidance or why the question was skipped. */
  note?: string;
  raw?: string;
};

/** The agent asks to start a plan (Claude ExitPlanMode; #99 `plan_review`). */
export type PlanReviewItem = {
  kind: "plan_review";
  id: string;
  machine: string;
  runtime: string;
  /** Modes the user may start in, strictest first; the default is `currentMode`. */
  modes: string[];
  currentMode: string;
  state: "waiting" | "approved" | "declined" | "cancelled";
  resolution?: string;
  cancelReason?: string;
  feedback?: string;
  decisionBinding?: { request: string; bind: string };
} & ({ markdown: string; title?: never; steps?: never } | { markdown?: never; title: string; steps: string[] });

/** The agent's to-do list (`plan`). */
export type PlanItem = {
  kind: "plan";
  id: string;
  steps: { text: string; status: "completed" | "running" | "pending" }[];
};

/** What a call did, as the run header counts it: built-in tools by what they do, every other server's tool is `mcp`. */
export type ToolKind = "read" | "search" | "list" | "shell" | "edit" | "web" | "mcp" | "agent" | "todo" | "step" | "other";

/** Consecutive tool calls and commands, one row each (`tool_call`, `command`). */
export type ToolCall = {
  receipt?: ApprovalItem;
  noMatches?: true;
  id: string;
  /** `interrupted`: a stop or the session's end cut the call short; it is neither a failure nor a success. */
  status: "ok" | "failed" | "running" | "interrupted";
  /** Readable summary; `code` is shown in monospace inside it after `summary`. */
  summary: string;
  code?: string;
  /** What the runtime itself says the step does (Claude's Bash `description`, what Codex parsed a command to). The row's one line
   * when there is one; `code`, the command's own first line, is then the line under it once the row is opened. */
  description?: string;
  after?: string;
  /** "0.4s", "12s", "2m 3s": only from a duration the record carries, otherwise empty. */
  duration: string;
  /** What the call did; absent on rows that predate it (they count as `other`). `step`: a browser or computer-use step. */
  kind?: ToolKind;
  /** A step's app, from the tool table (data/tool-steps.ts) and, once the result says so, from the result. */
  app?: "browser" | "computer";
  /** A step's one line: the title the runtime gave it, or what it did by its tool and target. */
  title?: string;
  /** A step's arguments as readable rows for its detail (secrets hidden, nested values left out). */
  args?: [string, string][];
  /** A built-in tool's verb ("读取") and its target (the file's base name); `summary` is both together. */
  verb?: string;
  target?: string;
  /** The target's full path, for the row's accessibility label and tooltip. */
  path?: string;
  /** A command's exit code, shown only when it is not zero. */
  exitCode?: number;
  /** The record's own output is cut short (the rest is behind 查看终端输出, or gone). */
  outputTruncated?: boolean;
  output?: string;
  /** Fixed-version encrypted attachments captured from this tool call's output (e.g. screenshots, Read images). */
  attachments?: Attachment[];
  /** A finished or running image generation (Codex `imageGeneration`): shown as an image block, not a tool row. `prompt` is the
   * request, kept for the block's details. */
  generatedImage?: { prompt?: string };
  /** The row of the runtime's reasoning: its text is the row's output, read from the live frames while they arrive. */
  thought?: boolean;
  /** How long the thought took, in ms, when known. */
  thoughtMs?: number;
  /** The thoughts folded into this row (consecutive thoughts with nothing visible between them), first to last; the row keeps the first one's id. */
  thoughtParts?: ThoughtPart[];
  /** The command's output can be opened in full (查看终端输出). */
  terminalOutput?: boolean;
};

export type ToolCallsItem = {
  kind: "tools";
  id: string;
  calls: ToolCall[];
};

/** A one-line status or error in the conversation (`notice`, `error`). */
export type NoticeItem = {
  kind: "notice";
  id: string;
  /** The run that emitted this notice, when present on the record. */
  run?: string;
  tone: "danger" | "warning" | "neutral" | "info";
  icon: "alert" | "offline" | "stop" | "spinner";
  title: string;
  body: string;
  /** A quiet line (one low-emphasis row, like the 工作记录 line) instead of a card; its text is `title`. */
  quiet?: true;
  /** The record's `data.code`, kept on warnings so a group can say what kind they are. */
  code?: string;
  /** A fork notice's structured fields, shown as a card only where the thread's header proves them (data/thread-fork). */
  fork?: ForkNotice;
  /** The one action a notice can carry, and only where the app can perform it (never a dead
   * button): `cancel_queue` drops the messages waiting in this thread's queue. */
  action?: { label: string; kind: "cancel_queue" };
};

/** `use`: bosund's HTTP broker uses the value and the agent never sees it (the only default).
 * `runtime_login`: bosund feeds it to the runtime's login command; the runtime keeps its own copy.
 * `file`: a 0600 file. The last two weaken isolation and are only sent when picked explicitly. */
export type SecretDelivery = "use" | "runtime_login" | "file";

export type SecretRequestBinding = {
  request: string;
  bind: string;
  runtimeGen: string;
  runtimeEpoch?: number;
};

export type SecretDecision = { decline: true } | { value: string; delivery: SecretDelivery };

/** The agent needs a credential (#99 `secret_request`, docs/protocol.md §3.3). The item never
 * holds the value. Which deliveries are offered follows from `consumer` and `login`
 * (src/data/secrets.ts): `use` only with a consumer, `runtime_login` only with a login, `file`
 * always. */
export type SecretItem = {
  kind: "secret";
  id: string;
  /** The machine that will use it (the thread's writer machine). */
  machine: string;
  runtime: string;
  label: string;
  reason: string;
  url?: string;
  /** bosund's HTTP broker for one host, or none. */
  consumer: { kind: "http"; host: string } | null;
  /** A runtime bosund has a login command for, or none. */
  login: { runtime: string } | null;
  ttlHours: number;
  /** Exact lifetime in seconds when projected from a wire record (`data.ttlSec`). */
  ttlSeconds?: number;
  state: "waiting" | "saved" | "declined" | "expired" | "deleted" | "cancelled";
  /** The exact waiting request displayed in the card. Never holds the value. */
  binding?: SecretRequestBinding;
  /** The writer recorded a request whose route or binding cannot be verified. */
  unavailable?: true;
  /** The request's deadline. The writer also cancels it when the deadline passes. */
  expiresAt?: number;
  cancelReason?: string;
  /** Once saved: how it was delivered (`data.resolution.delivery`). */
  provided?: { delivery: SecretDelivery; deleteIn?: string; deleteAt?: number };
  /** Saved: "已加密送达 dev-vm · 由你的 Mac 签名 · 15:19" */
  resolution?: string;
};

/** Subtask card states, as the Desktop-Subtask-States design shows them. */
export type SubtaskState =
  | "sending"
  | "accepted"
  | "not_delivered"
  | "waiting_permission"
  | "blocked"
  | "blocked_failed"
  | "pending_policy"
  | "queued"
  | "not_started"
  | "running"
  | "waiting_approval"
  | "waiting_input"
  | "stalled"
  | "cancelling"
  | "done"
  | "failed"
  | "declined"
  | "cancelled"
  /** Stopped at a usage limit (#116): resumes on the same session, never counted as failed. */
  | "paused"
  /** A state this build does not know (a newer writer): never drawn as running. */
  | "unknown";

/** §8.8 `queue`: where a parent-only queued subtask waits. Position is one-based. */
export type SubtaskQueue = { position: number; limit: number };
/** §8.8 `breaker`: the start circuit of a task's retry chain. Open means three failed starts and no more automatic retries. */
export type SubtaskBreaker = { chain: string; state: "closed" | "open" };

export type SubtaskActivity = {
  card: SubtaskItem;
  /** Timestamp carried by the parent task record, normally when its current state began. */
  updatedAt: number;
  progress: {
    /** Most recent verified child worklog summary, or the parent task summary. */
    summary?: string;
    /** Last child heartbeat recorded by the parent. */
    lastHeartbeat?: number;
  };
  /** Newest first. Includes provisional rows from live streaming. */
  activity: TimelineRecord[];
  /** Present only after verifying the child against the parent task and attempt. */
  childThreadId?: ThreadId;
};

export type SubtaskContext = { text: string; attachments: string[]; refs: string[] };

export type SubtaskItem = {
  kind: "subtask";
  id: string;
  childThreadId?: ThreadId;
  /** The stable task and current attempt, independent of the timeline item ID. */
  task?: string;
  attempt?: string;
  dependsOn?: readonly string[];
  supersedes?: string;
  /** Unfinished dependency task IDs from the parent machine. */
  blockedBy?: readonly string[];
  /** "dev-vm · Codex · ~/src/pay-core" */
  target: string;
  machineId: MachineId;
  /** The working directory on the subtask's machine, independent of its display label. */
  projectPath?: string;
  title: string;
  state: SubtaskState;
  /** Present only while `state` is `queued`. */
  queue?: SubtaskQueue;
  /** From the verified record; `open` is what makes 重新打开 available. */
  breaker?: SubtaskBreaker;
  /** The task the child received, independent of its progress or result. */
  brief?: string;
  /** The parent card has a verified snapshot of the sealed task context. */
  contextAvailable?: boolean;
  /** One line under the header: what is happening in this state. */
  body: string;
  /** The subtask profile the attempt runs under (§8.4), when the card names one this client knows. */
  profile?: ProfileId;
  /** A profile attempt waiting for the person's approval in the parent thread before it is sent. */
  awaitingApproval?: true;
  /** Command waiting for approval. */
  command?: string;
  /** What the child agent asks the user (waiting_input). */
  question?: string;
  /** Inline diff (done), as themed tokens. */
  diff?: TokenizedDiff;
  diffAttempt?: DiffAttempt;
  /** Why the command needs approval (waiting_approval). */
  reason?: string;
  /** Run time shown at the end of the card footer ("运行 2:14", "6:41" once done). */
  elapsed?: string;
  /** "测试 12 passed" (done). */
  tests?: string;
  /** "dev-vm @ 3f9a2c1 · 未提交" above the diff, "已由这台 Mac 批准 10:06" and other small print. */
  note?: string;
  replies?: SubtaskReply[];
  /** Ids of the attachments sent with replies to it. */
  replyAttachments?: string[];
};

/** A message the user sent straight to a subtask (shown under its card, and in the prompt navigator). */
export type SubtaskReply = { text: string; from: string; at: string; refs?: string[]; links?: ReferenceLink[] };

/**
 * Highlighted code and diffs arrive as themed tokens computed by bosund with Berth's stack
 * (@pierre/highlights + @pierre/diffs); the client only draws them.
 * This is the shape the skeleton draws; BOS-511 fixes the wire format.
 */
export type CodeSpan = {
  text: string;
  /** Theme color, `#rrggbb` or `#rrggbbaa`; the code color when absent. */
  color?: string;
  /** Dark appearance color when the token supplies one. */
  darkColor?: string;
  italic?: boolean;
  bold?: boolean;
  /** A word-level change inside a changed line (drawn in the stronger tint). */
  emphasis?: boolean;
};

export type DiffLine = {
  type: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  /** Plain source when themed spans are absent. */
  text?: string;
  spans?: CodeSpan[];
};

export type TokenizedDiff = {
  /** "src/pay_core/sign.py" */
  file?: string;
  /** The line numbers count the excerpt the runtime showed (Claude's marker-only hunks), not the file. */
  snippet?: true;
  /** "@@ -88,7 +88,9 @@" */
  header?: string;
  lines: DiffLine[];
};

/**
 * A finished subtask's outcome handed to this thread's agent (its writer queues it as an agent-origin message). It is not
 * the user's prompt: no quote, retry, prompt navigation or title. `task` comes from the `[result of tsk_…]` line, `childThreadId`
 * from the message's sender, so the row can name the subtask from the thread's own subtask records.
 */
export type TaskResultItem = {
  kind: "task_result";
  id: string;
  /** The result text without its `[result of …]` line. */
  md: string;
  task?: string;
  attempt?: string;
  childThreadId?: ThreadId;
  run?: string;
  ts?: number;
  /** Joined the running turn instead of starting one. */
  steer?: boolean;
};

export type BriefItem = { kind: "brief"; id: string; md: string; source: string; at: string;
  /** The runtime of the run that sent it, when the store knows it (a subagent's brief); a task's brief reads it from the source thread's subtask row. */
  runtime?: string } &
  Pick<UserItem, "attachments" | "refs">;

/** Local presentation only, never recorded: the run is active and nothing has streamed after the user's message yet. */
export type WorkingItem = { kind: "working"; id: "working" };

/** Subagent card states: what a native subagent record's status says. */
export type SubagentState = "running" | "done" | "failed" | "cancelled" | "unknown";

/**
 * A runtime's own subagent (Claude `Agent`/`Task`, Codex `spawnAgent`; protocol `subagent`). The card
 * stays where the parent agent started it. The subagent's own transcript is not in the parent's
 * timeline: its items carry `subagent` (this item's id) and show in the card and the right panel.
 */
export type SubagentItem = {
  kind: "subagent";
  id: string;
  title: string;
  state: SubagentState;
  /** The runtime that ran it, when the record says ("Claude Code", "Codex"); else the thread's. */
  runtime?: string;
  /** Codex: the model the child runs. */
  model?: string;
  /** Latest `lastActivity` while it runs; the result summary once it is done. */
  body: string;
  /** What the parent told it (at most 2 KiB), when the daemon recorded it. */
  prompt?: string;
  /** The runtime's own subagent type ("Explore", "general-purpose"), when it differs from the title. */
  role?: string;
  /** Unix ms. Absent on records written before the daemon recorded them. */
  startedAt?: number;
  endedAt?: number;
  /** `usage.duration_ms`, for a subagent with no `startedAt`. */
  durationMs?: number;
  /** `usage.total_tokens` of the subagent's own run (Claude); absent when the runtime reports none. */
  tokens?: number;
  /** The parent run that started it: only siblings of one run fold into a group. */
  run?: string;
  /** The runtime's tool-use id of the call that spawned it (Claude): its spawn approval carries the same one. */
  toolUse?: string;
};

/**
 * Two or more subagents one parent run started one after another: one row at the first sibling's place.
 * Built by the store from the timeline (./subagentGroup `subagentGrouper`), never sent by a source. The children
 * are read by id, so the row follows their states without being rebuilt.
 */
export type SubagentGroupItem = {
  kind: "subagent_group"; id: string; members: string[]; run: string;
  /** Decided approvals of the calls that spawned the members, which sat between the siblings: shown in the child's card. */
  receipts: string[];
};

/**
 * Consecutive runtime-origin `notice` warnings (`level: warning`, a runtime code: ./warning-group) as ONE quiet, collapsed row: a line per distinct text
 * with how often it repeated. Built by the store from the timeline (./warning-group), never sent by a source; the row's
 * id is the first warning's, so it stays put while more join. `members` are the grouped records' ids.
 */
export type WarningGroupItem = {
  kind: "warning_group"; id: string; members: string[];
  lines: { id: string; text: string; count: number }[];
  /** Every line is a runtime configuration warning (Codex `configWarning`): the row says 配置警告 only then. */
  config: boolean;
};

/** Internal E2E encrypted artifact card projected from an `artifact` record (§3.3, #994). */
export type ArtifactItem = {
  kind: "artifact";
  id: string;
  artifact: string;
  version: number;
  state: "active" | "deleted";
  title: string;
  artifactKind: ArtifactKind;
  entry?: string;
  files?: number;
  bytes?: number;
  sha256?: string;
  blob?: string;
  fileKey?: string;
  storageId?: string;
  replies: boolean;
  deletedBy?: string;
  updatedAt: number;
};

type TimelineBody =
  | ThreadEvent
  | BriefItem
  | UserItem
  | TaskResultItem
  | AssistantItem
  | WorkLogItem
  | ApprovalItem
  | SubtaskItem
  | QuestionItem
  | PlanReviewItem
  | PlanItem
  | ToolCallsItem
  | NoticeItem
  | SecretItem
  | LimitTimelineItem
  | WorkingItem
  | SubagentItem
  | SubagentGroupItem
  | WarningGroupItem
  | ArtifactItem
  | { kind: "pull-request"; id: string; ref: PullRequestRef };

/** A record of a subagent's own transcript carries the id of the item that is that subagent. */
export type TimelineItem = TimelineBody & { subagent?: string };

/** A thread's own item waiting for the user, as the sidebar counts it. */
export type WaitingKind = "approval" | "question" | "plan" | "secret";

/** A subtask (child thread) a message goes to instead of the main thread. */
export type ReplyTarget = { subtaskId: string; label: string; runtime: string };

/** A message waiting for the running turn to end; `replyTo` keeps a child reply's recipient. */
export type QueuedMessage = { id: string; text: string; replyTo?: ReplyTarget; attachments?: PendingAttachment[]; refs?: ReferenceLink[];
  /** The files and images the writer holds with this queued message, as a sent message shows them. */
  files?: Attachment[];
  /** A subtask's result waiting for the agent, not the user's message: the writer accepts no edit, cancel or promote for it.
   * `unknown`: it was handed over but its receipt was never confirmed (never sent again). */
  taskResult?: { task?: string; childThreadId?: ThreadId; unknown?: boolean };
  /** The machine refused to send this message; the queue behind it waits until it is retried, edited or removed. */
  refused?: true };

export type PullRequestRef = { repo: string; number: number };
export type PullRequestCheck = { name: string; state: "passed" | "failed" | "pending" | "skipped" };
export type PullRequestReview = { author: string; state: "approved" | "changes_requested" | "commented" };
export type PullRequest = PullRequestRef & {
  title: string;
  state: "open" | "merged" | "closed";
  baseBranch: string;
  headBranch: string;
  headSha: string;
  checks: PullRequestCheck[];
  reviewDecision: "approved" | "changes_requested" | "required" | "unknown";
  reviews: PullRequestReview[];
  files: TokenizedDiff[];
  draft?: boolean;
  snapshot?: { source: "record" | "query"; syncFailed: boolean };
};

export function samePullRequest(a: PullRequestRef, b: PullRequestRef): boolean {
  return a.repo === b.repo && a.number === b.number;
}
export function canMergePullRequest(pr: PullRequest, expectedHeadSha: string): boolean {
  return pr.state === "open" && !pr.draft && !pr.snapshot?.syncFailed &&
    pr.headSha === expectedHeadSha && /^[a-f\d]{40}$/.test(pr.headSha) &&
    pr.checks.every((check) => check.state === "passed" || check.state === "skipped");
}

export type Server = { address: string; detail: string; preview?: string };

/** Right-hand thread details panel (plan §7.11). */
/** A project script (plan §7.11): run on the thread's machine; `running.since` while it runs. */
export type ProjectScript = { name: string; command: string; shortcut?: string; running?: { since: number } };

export type ThreadDetails = {
  scripts: ProjectScript[];
  pullRequests: PullRequest[];
  servers: Server[];
  previousAgents: number;
};

export type Position = {
  /** Latest applied record, used for signed binds and metadata. */
  epoch: number;
  seq: number;
  itemId?: string;
  /** First appearance, used only for ordering the visible timeline. */
  firstEpoch?: number;
  firstSeq?: number;
  seedOrder?: number;
};

export function timelinePosition({ epoch, seq, itemId, firstEpoch, firstSeq, seedOrder }: Position): Position {
  return { epoch, seq, ...(itemId !== undefined && { itemId }),
    ...(firstEpoch !== undefined && firstSeq !== undefined && { firstEpoch, firstSeq }),
    ...(seedOrder !== undefined && { seedOrder }) };
}

export function comparePosition(a: Position, b: Position): number {
  const first = a.itemId ?? "";
  const second = b.itemId ?? "";
  return (a.firstEpoch ?? a.epoch) - (b.firstEpoch ?? b.epoch) ||
    (a.firstSeq ?? a.seq) - (b.firstSeq ?? b.seq) ||
    (a.seedOrder ?? 0) - (b.seedOrder ?? 0) || (first < second ? -1 : first > second ? 1 : 0);
}
/** The cursor stays fixed while seq advances with changes to the row. */
export type TimelineRecord = {
  threadId: ThreadId;
  item: TimelineItem;
  position: Position;
  seq: number;
  /** The position is for display only until an assistant record is applied. */
  tentative?: true;
  /** When this version of the record was written (its author's wall clock, Unix ms), when the record says. */
  ts?: number;
};
export type SearchHit = { threadId: ThreadId; itemId: string; snippet: string };

export type ThreadSnapshot = {
  summary: ThreadSummary;
  /** The assistant item of the running turn, or null when idle. */
  run: string | null;
  /** The running turn's start, subagents and background tasks (#379); absent when the source has none. */
  progress?: RunProgress | null;
  /** The latest verified terminal turn when the thread has no active turn. */
  lastRun?: RunProgress;
  queued: QueuedMessage[];
  details: ThreadDetails | null;
  /** The thread revision this snapshot reflects. */
  seq: number;
  previewSources?: PreviewSource[];
  /** Skill invocations offered by this thread's runtime. A selection only fills the draft. */
  skills?: readonly { id: string; label: string; invocation: string }[];
  /** Composer attachments of an unsent draft (uploads already under way). */
  draftAttachments?: PendingAttachment[];
};

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline" | "needs_recovery";

export type ApprovalDecision = "approve_once" | "approve_session" | "approve_machine" | "trust_server_readonly" | "decline" | "cancel";

/** Everything a data source pushes to the client. */
export type DataEvent =
  | { type: "connection"; state: ConnectionState }
  | { type: "metadata-recovery"; threadId: ThreadId }
  | { type: "metadata-outcome-unknown"; threadId: ThreadId; digest: string }
  | { type: "machines"; machines: Machine[]; discoveryPending?: boolean }
  | { type: "incoming-tasks" }
  /** Each versioned update carries the thread revision it reflects. */
  | { type: "thread"; summary: ThreadSummary; seq: number }
  | { type: "thread-meta"; threadId: ThreadId; metadata: ThreadMetadata | null }
  /** A verified `thread_deleted` tombstone (§7.1) reached this client, whoever requested the deletion. The thread is gone for
   * good: the store drops its cached state and pending work and never shows it again. Only a source that verified the
   * writer-signed marker against the device list may emit it; an empty page, a missing grant or `unknown_thread` never does. */
  | { type: "thread-deleted"; threadId: ThreadId }
  | ({ type: "item"; replyCompleted?: true } & TimelineRecord)
  | { type: "reasoning"; threadId: ThreadId; itemId: string; text: string; summary: string[]; streaming: boolean; ms?: number }
  | { type: "delta"; threadId: ThreadId; itemId: string; text: string }
  | { type: "turn"; threadId: ThreadId; run: string | null; seq: number }
  | { type: "progress"; threadId: ThreadId; progress: RunProgress | null; seq: number }
  | { type: "pull-requests"; threadId: ThreadId; pullRequests: PullRequest[] }
  | { type: "queue"; threadId: ThreadId; queued: QueuedMessage[]; seq: number }
  | { type: "details"; threadId: ThreadId; details: ThreadDetails }
  /** Upload progress of a composer attachment. */
  | { type: "upload"; threadId: ThreadId; attachment: PendingAttachment };
