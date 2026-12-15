import type { ForkPreview } from "./thread-fork";
import type { PrCheckoutResult } from "@bosun/protocol";
import type { ArtifactSourcePort } from "./artifacts";
import type { GitHubPreviewSource } from "./github-previews";
import type { MetaDraft, ReadPosition, WorkStatus } from "@bosun/protocol";
import type { PermissionMode, ProfileId } from "@bosun/protocol";
import type { TerminalTransport } from "./terminal";
import type { PrDiff, PrDiffTarget, TimelineSource } from "@bosun/protocol";
import type { ChatSettingsRepository } from "./chatSettings";
import type { ThreadDeleteOutcome } from "./thread-actions";
import type { TaskCommandOutcome } from "./subtask-actions";
import type { TaskRetryOutcome } from "./subtask-retry";
import type { PausedActionPort } from "./paused-port";
import type { ApprovalOptions, CommandActions } from "../commands/types";
import type { FileMatch, FileNode, FilePreview, FileSearchMode } from "./files";
import type { PermissionSource } from "./permissions";
import type { AddProjectResult, ProjectSource } from "./projects";
import type { NativeHistoryPort } from "./native-history-consent";
import type { UsageConsentPreference } from "./usage-consent";
import type { ServerDiscoverySource } from "./server-discovery";
import type { StatusSnapshot } from "./status";
import type { ContinueMethod, ContinueResult, T3ImportReport } from "./t3";
import type {
  ApprovalDecision,
  ConnectionState,
  DataEvent,
  Machine,
  QuestionAnswer,
  SecretDelivery,
  LineRange,
  ReferenceContent,
  ReferenceInput,
  ReferenceLink,
  PullRequest,
  PullRequestRef,
  ReplyTarget,
  Position,
  SearchHit,
  TimelineRecord,
  SubtaskActivity,
  ThreadId,
  ThreadSnapshot,
  ThreadSummary,
  ThreadIndexEntry,
  PendingAttachment,
  WorkLogActivity,
} from "./types";
import type { SubtaskApproval, SubtaskApprovalOptions, SubtaskQuestion } from "./subtask-records";
import type { SubtaskContext } from "./types";
import type { UsageLimitSettingsSource } from "./usage-limit-settings";
import type { UserS3StoragePort } from "./s3-storage";
import type { AttachmentStorageAvailability } from "./attachment-storage";
import type { LimitSource } from "./limits";
import type { IncomingTaskSource } from "./incoming-tasks";
import type { AnswerPrepared, DraftCommand, DraftRecoveryCopy, DraftSendOutcome, MessagePrepared } from "./composer-draft-journal";

/** Device-local encrypted storage for existing threads of the live account. */
export interface ComposerDraftStorage {
  read(thread: ThreadId): Promise<string>;
  write(thread: ThreadId, text: string, settledReceipt?: string): Promise<void>;
  stage?(thread: ThreadId, text: string, command: DraftCommand, mode: "editable" | "recovery", supersedes?: string): Promise<void>;
  forget?(command: DraftCommand): Promise<void>;
  recoveryCopies?(thread: ThreadId): Promise<DraftRecoveryCopy[]>;
  dismiss?(thread: ThreadId, receipt: string): Promise<void>;
  subscribe?(listener: (thread: ThreadId, receipt: string, outcome: DraftSendOutcome) => void): () => void;
}

/**
 * The only way the UI reads or changes data. The live source implements it over the encrypted sync protocol.
 *
 * Reads return snapshots; afterwards the source pushes changes as events to `subscribe`rs.
 * Commands resolve once the source accepted them; their effects arrive as events too, so the
 * UI has one path for local and remote changes.
 */
export interface ThreadForkPort {
  /** The cut the writer would make for this message, from the verified records; undefined when it cannot be forked. */
  preview(threadId: ThreadId, itemId: string): Promise<ForkPreview | undefined>;
  /** Signs `thread_fork` to the source's writer. `descriptor` repeats an earlier attempt whose answer never arrived. */
  fork(source: ThreadId, intent: ForkRequest, descriptor?: { thread: string; nonce: string }): Promise<ForkOutcome>;
  /** Signs `thread_fork_seed_settle` for exactly the published attempt. */
  settle(threadId: ThreadId, item: string, attempt: string, choice: "resend" | "without"): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export type ForkRequest = {
  item: string;
  expectedRuntimeEpoch: number;
  mode: PermissionMode;
  profile?: ProfileId;
  workspace?: "worktree";
};

export type ForkOutcome =
  | { ok: true; threadId: ThreadId }
  | { ok: false; reason: string; descriptor?: { thread: string; nonce: string } };

export interface DataSource extends ServerDiscoverySource {
  /** Signed-in account identifier, when backed by an enrolled identity (scopes encrypted preview cache wipes). */
  readonly accountId?: string | undefined;
  /** Device-local widget redaction for the signed iOS session. */
  setActivityContentVisibility?(show: boolean): Promise<void>;
  readonly retryVerifiedHistory?: (() => Promise<void>) | undefined;
  /** Recover an uncertain edit only after the user explicitly chooses to reapply it. */
  readonly metadataEdits?: {
    uncertain(threadId: ThreadId): Promise<string[]>;
    reapply(threadId: ThreadId, digest: string): Promise<void>;
  } | undefined;
  /** Extra actions exposed by the signed source once the live session is composed. */
  readonly commandActions?: CommandActions;
  /** Internal E2E encrypted artifact download, signed reply, and signed delete operations. */
  readonly artifactPublisher?: import("./artifact-publish").ArtifactPublishPort | undefined;
  readonly artifacts?: ArtifactSourcePort | undefined;
  readonly projectSource?: ProjectSource | undefined;
  readonly permissionDefaults?: {
    read(): PermissionMode;
    publish(mode: PermissionMode): Promise<void>;
  } | undefined;
  /** Approval modes and rules; absent when the machines advertise none (the UI hides the controls). */
  readonly permissions?: PermissionSource | undefined;
  readonly usageLimitSettings?: UsageLimitSettingsSource | undefined;
  /** Encrypted user-managed S3 attachment storage (§3.6.1 / §6.1). */
  readonly storage?: UserS3StoragePort | undefined;
  /** Synchronous cached attachment storage availability check before picking files. */
  attachmentStorageAvailability?(): AttachmentStorageAvailability;
  /** Active pre-check (probes server blob support if unknown and caches refusal). */
  checkAttachmentStorage?(): Promise<AttachmentStorageAvailability>;
  /** Opens PTYs on a thread's writer over the live signed transport. */
  readonly terminalTransport?: TerminalTransport | undefined;
  readonly terminalClientId?: string | undefined;
  /** Available only on desktop. Identify the local paired daemon before offering the system picker. */
  readonly localProjectRegistration?: {
    identify(machine?: string): Promise<string | undefined>;
    pick(machine: string): Promise<AddProjectResult | undefined>;
  } | undefined;
  /** Available only on a Mac with its own paired bosund: whether that daemon may import this Mac's Claude Code and Codex sessions. */
  readonly nativeHistoryConsent?: NativeHistoryPort | undefined;
  readonly localTerminalAccess?: {
    identify(): Promise<string | undefined>;
    allow(machine: string, project: string): Promise<void>;
  } | undefined;
  readonly chatSettings?: ChatSettingsRepository | undefined;
  /** Test-fixture-only default usage consent when no stored preference or machine setting exists. Live sources omit this. */
  readonly initialUsageConsent?: UsageConsentPreference | undefined;
  readonly composerDraftStorage?: ComposerDraftStorage | undefined;
  /** True when the subtask card itself may approve or decline (a source without signed approvals that
   * still applies the decision). False or absent: the decision is made from the child thread, or not at all. */
  readonly canApproveSubtask?: boolean;
  /** Omitted until a source can read target requests and route exact signed decisions. */
  readonly incomingTasks?: IncomingTaskSource | undefined;

  /** The name to show for a device that decided something ("这台 Mac"); never its raw id. */
  deviceLabel?(device: string): string | undefined;
  readonly readOnly?: boolean;
  /** Verified child sessions in the signed source are for inspection. */
  readonly readOnlySubtasks?: boolean;
  /** A verified child session is read-only except for its own pending approval and plan review: the person decides those where
   * they are shown, with the same signed command and the exact request and bind of the card (never a wider scope than a main
   * thread offers). Absent: the child's approval is a historical card, decided from the parent's card only. */
  readonly canDecideChildApproval?: boolean;
  connection(): ConnectionState;
  machines(): Promise<Machine[]>;
  readonly retryMachineDiscovery?: (() => void) | undefined;
  threads(): Promise<ThreadIndexEntry[]>;
  thread(id: ThreadId): Promise<ThreadSnapshot>;
  /** Resolves the verified child. Navigation can wait briefly for its authenticated header to sync. */
  resolveSubtaskThread?(parentId: ThreadId, itemId: string, options?: { hydrate?: boolean }): Promise<ThreadId | undefined>;
  /** Read the current card and recent child activity. Re-read on parent/child timeline events. */
  subtaskActivity?(parentId: ThreadId, itemId: string): Promise<SubtaskActivity | undefined>;
  subtaskContext?(parentId: ThreadId, itemId: string): Promise<SubtaskContext | undefined>;
  subtaskQuestion?(parentId: ThreadId, itemId: string): Promise<SubtaskQuestion | undefined>;
  subtaskApproval?(parentId: ThreadId, itemId: string): Promise<SubtaskApproval | undefined>;
  decideSubtaskApproval?(parentId: ThreadId, itemId: string, reviewed: SubtaskApproval, decision: "approve_once" | "decline", options?: SubtaskApprovalOptions): Promise<void>;
  answerSubtaskQuestion?(parentId: ThreadId, itemId: string, question: SubtaskQuestion, answer: QuestionAnswer): Promise<void>;
  /** Default and before pages are newest first. After pages are oldest first. */
  timeline(id: ThreadId, limit: number, cursor?: { before: Position } | { after: Position }): Promise<TimelineRecord[]>;
  around(id: ThreadId, itemId: string, limit: number): Promise<{
    item: TimelineRecord; older: TimelineRecord[]; newer: TimelineRecord[];
  } | null>;
  /** Reads verified work-log metadata, including an in-progress reasoning preview when available. */
  workLogActivity?(threadId: ThreadId, itemId: string): Promise<WorkLogActivity | undefined>;
  searchMessages(query: string, threadId: ThreadId | null, limit: number, includeArchived?: boolean): Promise<SearchHit[]>;
  /** §3.3: hears how each project file read ended, `refused` when the writer could not reach the thread's directory
   * (`unavailable` or `not_readable`). Returns the unsubscribe. */
  watchWorktreeAccess?(listener: (threadId: ThreadId, refused: boolean) => void): () => void;
  listFiles(threadId: ThreadId, signal?: AbortSignal, path?: string): Promise<FileNode[]>;
  readFile(threadId: ThreadId, path: string, signal?: AbortSignal, onProgress?: (loadedBytes: number, totalBytes?: number) => void): Promise<FilePreview | undefined>;
  /** Reads raw verified bytes of a project file via §5.6 `fs.readBlob` (never direct local filesystem access). */
  readProjectBlob?(threadId: ThreadId, path: string, signal?: AbortSignal, onProgress?: (loadedBytes: number, totalBytes?: number) => void): Promise<{ bytes: Uint8Array; digest: string; truncated: boolean }>;
  /** Searches the thread's project by name or content. The live source reads only through §5.6 (`fs.listTree`, capped
   * `fs.readFile` samples); aborting `signal` rejects with `cancelled`. */
  searchFiles(threadId: ThreadId, query: string, mode: FileSearchMode, signal?: AbortSignal): Promise<FileMatch[]>;
  /** Opens the file in an editor, or answers with a message to show instead (for example why it cannot be opened from
   * here). The desktop file panel opens editors through `store.editors`, which knows whether the machine is this computer. */
  openFileInEditor(threadId: ThreadId, path: string): Promise<string | undefined>;
  status?(): StatusSnapshot;
  /** Requests a rate-limited live quota probe from online machine(s). */
  refreshQuota?(machineId?: Machine["id"]): Promise<void>;
  /** The latest completed T3 report per importing machine, after running the CLI there. */
  t3Imports?(): Promise<{ machineId: Machine["id"]; report: T3ImportReport }[]>;
  /** Open a writable continuation on the original machine. The source resolves the native binding. */
  continueImportedThread?: ((threadId: ThreadId, method: ContinueMethod) => Promise<ContinueResult>) | undefined;
  canContinueImportedThread?: ((summary: ThreadSummary | null | undefined) => boolean) | undefined;

  previewTimelineReference?(threadId: ThreadId, input: TimelineSource, type: "terminal" | "message_text"): Promise<ReferenceContent>;
  previewSource(threadId: ThreadId, sourceId: string): Promise<ReferenceContent>;
  createReference(threadId: ThreadId, input: ReferenceInput): Promise<ReferenceLink>;
  /** Opens a snapshot or a range through the source machine's read_ref command. */
  readRef(input: { ref: string; range?: LineRange; thread?: ThreadId }): Promise<ReferenceContent>;

  /** Starts a turn with this message (the agent is idle), with the composer's attachments. A source
   * that knows the id its record will have (the signed command's derived item id) reports it through
   * `onPrepared` before the command is sent, so the local echo is replaced by exactly that record. */
  sendMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[], refs?: ReferenceLink[], onPrepared?: MessagePrepared): Promise<void>;
  retryComposerSend?(threadId: ThreadId, receipt: string): Promise<void>;
  /** Sends a message into the running turn (Enter while generating), with its attachments. When
   * the turn has ended, the live source can send a new message without steering a different turn. */
  steer(threadId: ThreadId, text: string, attachments?: PendingAttachment[], expectedRun?: string | null, refs?: ReferenceLink[],
    onPrepared?: MessagePrepared, duringRun?: "steer" | "queue"): Promise<void>;
  /** Keeps a message until the running turn ends, then sends it (⌘Enter while generating) to the
   * thread, or to the subtask `replyTo` names; attachments go with it. */
  queue(threadId: ThreadId, text: string, replyTo?: ReplyTarget, attachments?: PendingAttachment[], refs?: ReferenceLink[], onPrepared?: MessagePrepared): Promise<void>;
  editQueued(threadId: ThreadId, queuedId: string, text: string): Promise<void>;
  removeQueued(threadId: ThreadId, queuedId: string): Promise<void>;
  /** Selects a different runtime using the epoch displayed by the authenticated thread header. */
  switchThreadRuntime?(threadId: ThreadId, expectedRuntimeEpoch: number, runtime: string, settings?: {
    model?: string; effort?: string; fast?: boolean;
  }, profile?: ProfileId): Promise<void>;
  /** Records an execution profile on a thread whose header has no valid one (§5.9 adoption), after the person confirmed it for
   * this thread. The source reads the verified header and the writer's inventory again and signs nothing if either changed.
   * Absent: the thread's explainer offers no adoption. */
  adoptThreadProfile?(threadId: ThreadId, adoption: { expectedRuntime: string; expectedRuntimeEpoch: number; profile: ProfileId }): Promise<void>;
  /** Sets the model, reasoning effort or fast output for the thread's next turn (same runtime). */
  publishDraft?: ((threadId: ThreadId, draft: MetaDraft | null) => Promise<void>) | undefined;
  /** Signs the `archived` metadata field (§6) of a thread. It resolves when the edit is queued for the relay; the new
   * value reaches the UI as a `thread-meta` event once the relay returns the signed edit. Absent: no archive control. */
  setThreadArchived?: ((threadId: ThreadId, archived: boolean) => Promise<void>) | undefined;
  /** Signs the `pinned` field (§6) the same way. Absent: no 置顶 entry. */
  setThreadPinned?: ((threadId: ThreadId, pinned: boolean) => Promise<void>) | undefined;
  /** Signs the `title` field (§6): at most 200 code points, already trimmed. Absent: no 重命名 entry. */
  setThreadTitle?: ((threadId: ThreadId, title: string) => Promise<void>) | undefined;
  /** Signs the `ticket` field (§6): optional ticket identifier (max 64 code points), or null to clear. */
  setThreadTicket?: ((threadId: ThreadId, ticket: string | null) => Promise<void>) | undefined;
  /** Signs the `workStatus` field (§6): optional workflow status, or null to clear back to automatic state. */
  setThreadWorkStatus?: ((threadId: ThreadId, status: WorkStatus | null) => Promise<void>) | undefined;
  /** Signs the `readUpTo` field (§6) after the person saw the thread's latest result. The relay merges it by max, so an
   * older position never moves the account's back. Absent: the read position is shown but never written. */
  setThreadReadUpTo?: ((threadId: ThreadId, position: ReadPosition) => Promise<void>) | undefined;
  /** Permanently deletes a thread with the signed `thread_delete` command after the person confirmed (§5.2.4, #731). The
   * thread menu draws 删除线程 only for a thread whose writer machine advertises `threadDeletion: true` and only while this
   * port exists; the route checks the capability again when it is invoked. `unknown_thread` is never a success. */
  deleteThread?: ((threadId: ThreadId) => Promise<ThreadDeleteOutcome>) | undefined;
  /** Thread fork (docs/protocol.md, Thread fork), offered only while the thread's writer advertises `threadFork: true`. */
  threadFork?: ThreadForkPort | undefined;
  /** Whether the account service advertised `threadDelete: true` in its authenticated `welcome` (§7.1). Absent for a source
   * with no account service (a fixture), which then needs only the writer's capability. */
  accountThreadDeletion?: (() => boolean) | undefined;
  /** Stops, cancels or reopens a subtask with the signed client commands `task_cancel` (§8.1a) and `task_reopen` (§8.8), sent to
   * the parent thread's writer. `binding` is the exact task and attempt the card showed (and, for a reopen, the open breaker's
   * chain): the source checks it against the verified record again when it is invoked and never signs for another attempt.
   * Cards and rows draw 停止 / 取消 / 重新打开 only while this port exists and the writer advertises `taskOrchestrationV1: true`;
   * the card changes only when the verified task record does, never from an outcome. */
  subtaskCommands?: {
    cancel(parent: ThreadId, binding: { item: string; task: string; attempt: string }): Promise<TaskCommandOutcome>;
    reopen(parent: ThreadId, binding: { item: string; task: string; attempt: string; chain: string }): Promise<TaskCommandOutcome>;
    /** §8.8 `task_retry`, after the person confirmed: `action` is the digest of the retry action the card published and `mode`
     * the card's mode. The source reads the verified record again and signs only when its offer still has that digest; a card
     * whose offer changed is `changed` and nothing is signed. Absent: no card draws 重试. */
    retry?(parent: ThreadId, binding: { item: string; task: string; attempt: string; action: string; mode: PermissionMode }): Promise<TaskRetryOutcome>;
  } | undefined;
  /** The signed actions on paused work. Absent: no card or strip draws them. */
  pausedActions?: PausedActionPort | undefined;
  setThreadSettings?(threadId: ThreadId, settings: { model?: string; effort?: string; fast?: boolean }): Promise<void>;
  /** Stops the running turn; queued messages stay queued. */
  interrupt(threadId: ThreadId, force?: boolean): Promise<void>;

  /** Answers an approval card or a subtask waiting for approval. */
  approve(threadId: ThreadId, itemId: string, decision: ApprovalDecision, options?: ApprovalOptions): Promise<void>;
  /** Answers a `question` item, or skips it (`null`). */
  answerQuestion?(threadId: ThreadId, itemId: string, answer: QuestionAnswer | null): Promise<void>;
  /** Starts a reviewed plan in `mode`, or sends it back with feedback. */
  reviewPlan?(threadId: ThreadId, itemId: string, decision: { start: true; mode: string } | { start: false; feedback: string }): Promise<void>;
  /** Supplies a `secret_request`. The real client seals `value` to the target machine's key and
   * sends it only to that machine's mailbox; nothing else keeps it. */
  provideSecret?(threadId: ThreadId, itemId: string, value: string, delivery: SecretDelivery): Promise<void>;
  declineSecret?(threadId: ThreadId, itemId: string): Promise<void>;
  deleteSecret?(threadId: ThreadId, itemId: string): Promise<void>;
  /** Replies to a subtask (waiting for the user's input, or a reply target), with attachments. */
  replyToSubtask(threadId: ThreadId, subtaskId: string, text: string, attachments?: PendingAttachment[], refs?: ReferenceLink[], onPrepared?: AnswerPrepared): Promise<void>;

  /** Encrypts and uploads a composer attachment (again, after a failure); progress arrives as
   * `upload` events. */
  uploadAttachment(threadId: ThreadId, attachment: PendingAttachment): Promise<void>;
  /** Aborts an in-flight or queued composer attachment upload when the user removes the chip. */
  cancelAttachmentUpload?(threadId: ThreadId, attachmentId: string): void;
  /** Pre-derives a deterministic `(thread, nonce)` bound to `machineId` for new-thread attachment scoping. */
  prepareNewThreadScope?(machineId: string): { thread: string; nonce: string } | undefined;
  /** Fetches a file or image that stays on its machine: pulls a file over 100 MB, asks again for
   * an image that went missing. The item arrives again as it changes. Absent: the protocol has no operation for a
   * machine-held message file (the live source), so no 拉取 / 重新请求 control is drawn. */
  fetchFile?: ((threadId: ThreadId, itemId: string, fileId: string) => Promise<void>) | undefined;
  /** Reads an attachment from its authenticated message and verifies the complete object. */
  readAttachment?(threadId: ThreadId, itemId: string, attachmentId: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; name: string; mime: string }>;

  /** Runs or stops a project script on the thread's machine (plan §7.11); changes arrive as `details`. */
  runScript?(threadId: ThreadId, name: string): Promise<void>;
  stopScript?(threadId: ThreadId, name: string): Promise<void>;

  /** Reads the thread writer’s currently tracked PR through a signed command (`pr.detail`, §5.6.1). No UI calls it since the PR
   * panel reads through `githubPreviews` (§5.6.2); it stays with `readPullRequestDiff` because the signed commands are part of the
   * contract and are covered by tests/integration, and a source that has no `githubPreviews` can still serve them. */
  readPullRequest?(threadId: ThreadId, ref: PullRequestRef): Promise<PullRequest>;
  readPullRequestDiff?(threadId: ThreadId, target: PrDiffTarget): Promise<PrDiff>;
  /** Confirm this exact revision and writer before submitting a signed checkout. */
  checkoutPullRequest?(threadId: ThreadId, target: PrDiffTarget,
    confirm: (binding: Readonly<PrDiffTarget & { thread: ThreadId; writer: string }>) => Promise<boolean>,
  ): Promise<PrCheckoutResult | undefined>;
  /** Opens a read-only panel bound to a thread and GitHub target. Close it when the selection changes. */
  readonly githubPreviews?: GitHubPreviewSource | undefined;

  /** The real source signs the exact target and head after user confirmation. */
  readonly canMergeLivePullRequests?: boolean;
  mergePullRequest(threadId: ThreadId, target: PullRequestRef & { expectedHeadSha: string; method: "squash" }, stillCurrent?: () => boolean): Promise<boolean>;

  subscribe(listener: (event: DataEvent) => void): () => void;

  /** Usage limits, scheduled auto-continue and the account snapshot (#116, BOS-303). */
  readonly limits: LimitSource;
}

/** A steer aimed at a run that has ended or been replaced (`code` "stale_run"): it was not sent. */
export class StaleRunError extends Error {
  readonly code = "stale_run";
  constructor() {
    super("stale_run");
  }
}
