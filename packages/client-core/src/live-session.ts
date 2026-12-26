import { canonicalBytes, sealBox, sha256, type BlobReference } from "@bosun/crypto";
import {
  BlobIntegrityError,
  BlobNetworkError,
  BlobNotFoundError,
  BlobQuotaError,
  BlobStorageUnavailableError,
  ThreadBlobTransfers,
} from "@bosun/crypto/blob-transfer";
import { S3ClientError, UserS3Client } from "@bosun/crypto/s3-client";
import {
  AccountSettingsSubscription,
  readUserS3StorageSetting,
  stageAccountSetting,
  USER_S3_SETTING_FIELD,
  type AccountSettingEnvelope,
  type AccountSettingField,
  type AccountSettingValue,
} from "@bosun/identity/account-settings";
import { DeviceProfiles, sealDeviceProfile } from "@bosun/identity/device-profile";
import {
  authenticateThreadMeta,
  buildCommand,
  buildPortMessage,
  buildTerminalMessage,
  cutoffFor,
  DeviceList,
  isDeviceId,
  Keyring,
  newThread,
  openCommand,
  openDiscovery,
  openGrant,
  openPortMessage,
  openTerminalMessage,
  openThreadFrame,
  openThreadHistory,
  openThreadRecord,
  parseThreadDeletionsPage,
  verifyThreadDeleted,
  PAIR_TTL_MS,
  RELAY_TRANSPORT_VERSION,
  readProjectSummaries,
  readRuntimeSummaries,
  readUsageSummary,
  RUNTIME_IDS,
  runPairSponsor,
  stageThreadMetaProofs,
  waitForPair,
  WebSocketRendezvous,
  type CommittedKey,
  type CutoffItem,
  type DeviceIdentity,
  type PairRequest,
  type RendezvousLink,
  isProjectId,
  readDiscoveredProjects,
} from "@bosun/identity";
import {
  b64u,
  buildMeta,
  compareReadPosition,
  EMPTY_META_CURSOR,
  type ForkSeedChoice,
  readForkedFrom,
  equalMetaCursor,
  extendMetaCursor,
  isTerminalEnvelopeId,
  fromB64u,
  genesisHash,
  HlcClock,
  META_FUTURE_MS,
  stageSnapshot,
  THREAD_MOVED_KIND,
  type ThreadMoveCommand,
  mergeMeta,
  metaEnvelopeDigest,
  parseArtifactRecord,
  readMessageVia,
  parseMetaStreamCursor,
  ProtocolError,
  relayAuthResponse,
  ThreadCursor,
  type ArtifactRecordData,
  type CommandEnvelope,
  type Hlc,
  type MetaEnvelope,
  type ContextEdit,
  type MetaState,
  type TicketMark,
  type WorkStatus,
  type MetaStreamCursor,
  type MetaUpdate,
  type PermissionMode,
  type ReadPosition,
  type RecordBody,
  type UserS3StorageConfig,
  type WorkspaceCleanupAfter,
  type OpenedRecord,
  readMachineSettings,
  readProjectFolders,
  type FolderNavigation,
  type ProjectFolders,
  validateWorkspaceRecordOwner,
  parseHandoffPreview,
  type HandoffPreview,
  type TaskClientCommand,
  GITHUB_REQUEST_MS,
  parseGitHubPreviewRequest,
  type GitHubPreview,
  type GitHubPreviewRequest,
  type PrCheckoutResult,
  type PrDiffTarget,
} from "@bosun/protocol";
import {
  compileStaticSiteBundle,
  rememberSite,
  MAX_WEB_SINGLE_ARTIFACT_BYTES,
  MAX_WEB_SITE_ARCHIVE_BYTES,
} from "./artifact-bundle.ts";
import { DevelopmentPorts } from "./development-ports.ts";
import { DirectLink } from "./direct-link.ts";
import { LiveTerminalTransport, type TerminalRouteState, type TerminalTarget } from "./live-terminal.ts";
import { machineInviteCommand } from "./machine-onboarding.ts";
import { parseQuestionPrompts } from "./models/question-prompts.ts";
import {
  collectAuthoritativeFileDiffs,
  approvalCwd,
  approvalGrants,
  approvalHosts,
  formatApprovalCommand,
  isCompleteCommandApproval,
  parseRecordFileChanges,
} from "./models/diff-parser.ts";
import { formatRelativeTime } from "./models/format.ts";
import { approvalOffers, approvalReceipt, approvalWire } from "./models/approval-offers.ts";
import { secretTimes } from "./models/secret-times.ts";
import { approvalDetails } from "./models/approval-details.ts";
import { isRuntimeSignedIn, PERMISSION_MODE_META, RUNTIME_REGISTRY, runtimeMeta, startingMode } from "./models/runtime-visibility.ts";
import { extractRuntimeQuotaGroups } from "./models/quota-view-model.ts";
import { followUpReply, messageAttachments, parseQuestionAnswer, readSubtaskResult, sendFollowUpReply, settleFollowUps } from "./models/thread-messages.ts";
import { answerChildApproval } from "./child-approval.ts";
import { checkThreadDeleted, threadDeleteCommand } from "./models/thread-actions.ts";
import {
  artifactDeleteCommand,
  artifactReplyCommand,
  checkArtifactDeleted,
  readArtifactReplyReceipt,
  type ArtifactReply,
  type ArtifactReplyReceipt,
} from "./models/artifact-actions.ts";
import { draftField, draftValue, isPublished } from "./models/synced-drafts.ts";
import { applyTaskMeta, type TaskMetaBody } from "./models/task-marks.ts";
import { usageCalendar } from "./models/usage-history.ts";
import { usageSnapshot } from "./models/usage-snapshot.ts";
import { toolRunOf } from "./models/tool-runs.ts";
import { forgetDiffNotes } from "./diff-note-store.ts";
import { forgetDrafts } from "./draft-store.ts";
import { browserDeviceProfile } from "./device-profile.ts";
import { MemoryLocalStore, type ProjectionBatch, type WebLocalStore } from "./indexeddb-local-store.ts";
import { readWorkspaceChanges, readWorkspaceDiff } from "./models/workspace-changes.ts";
import { decodeTree, projectFile, type FileNode, type ProjectFile } from "./models/project-files.ts";
import { FileResultCollector, type FileRequest, type VerifiedFileResult } from "./file-results.ts";
import type {
  BrowserShareSessionRecord,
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
  WebhookIngestResultRecord,
} from "./automation.ts";
import type {
  ApprovalDecision,
  ApprovalItem,
  ApprovalReceipt,
  ArtifactItem,
  ArtifactSite,
  AttentionItem,
  BosunDataSource,
  ConnectionState,
  CreateThreadInput,
  DataEvent,
  DevelopmentServer,
  DevelopmentServerPage,
  DeviceRemovalOutcome,
  DeviceRosterItem,
  Machine,
  MachineId,
  MachineInviteCandidate,
  MachineInviteHandle,
  MachineInviteSasPrompt,
  ModelChoice,
  PendingAttachment,
  PlanDecisionFork,
  PlanReviewItem,
  QuestionAnswer,
  QuestionItem,
  RuntimeId,
  RuntimeLabel,
  SecretDelivery,
  SecretItem,
  SubtaskItem,
  SubtaskPhase,
  SubtaskState,
  ThreadBadge,
  ThreadId,
  ThreadSnapshot,
  ThreadSummary,
  TimelineItem,
  ToolStep,
  ForkThreadInput,
  LimitResumeInput,
  UsageFilter,
  UsageLimitChoice,
  UsageCalendarDay,
  UsageSnapshot,
  WebPushRegistrationPayload,
  CloneProjectInput,
  WaitingMessage,
  WorkspaceChange,
  WorkspaceChanges,
  WorkspaceFileDiff,
} from "./types.ts";
import { loginMethodsPort, profileOf, type AccountProfile, type LoginMethodsPort } from "./login-methods.ts";
import { DeviceRemoval, removalOutcome } from "./device-removal.ts";
import { MachineChanges, reachableMachine, readMachineReport } from "./machine-settings.ts";
import { MachineTools } from "./machine-tools.ts";
import { readThreadWorkspace } from "./models/workspace-chip.ts";
import { compactionItem, noticeItem } from "./models/notices.ts";
import { opensTurn } from "./models/thread-fork.ts";
import { commandFailure } from "./models/command-failure.ts";
import { readRetryOffer } from "./models/task-offers.ts";
import { readSubtaskMoves } from "./models/reassign.ts";
import { readAttemptPause, readThreadPause, usageLimitNotice } from "./models/usage-limits.ts";
import { daemonText, isRejectionCode, rejectionText, subtaskText, taskAttemptNumber, unstartedText, type MachineNameOf } from "./models/daemon-text.ts";
import {
  assertIncomingDecision,
  incomingTaskAttention,
  isIncomingTasksHeader,
  readIncomingTask,
  taskDecideCommand,
  type IncomingTask,
  type IncomingTaskDecision,
  type IncomingTaskOutcome,
} from "./models/incoming-tasks.ts";
import { readRunContext, readRunUsage, withRunUsage } from "./models/run-usage.ts";
import { PULL_REQUEST_ITEM, readPullRequest } from "./models/pull-requests.ts";
import { CommandRejection } from "./command-rejection.ts";
import { checkoutPullRequest, githubPreviewOf, mergePullRequest } from "./github/commands.ts";
import { LiveGitHubPreviews, type GitHubPreviewAccess } from "./github/previews.ts";
import type { TaskPolicyEdit } from "./models/task-policy.ts";
import { readProjectContext, readThreadResult, type ProjectContext } from "./models/project-context.ts";
import {
  readProjectTicket, readThreadBrief, withTicket, type ProjectTicket, type ProjectTicketEdit, type ThreadBriefEdit,
} from "./models/thread-brief.ts";
import { attachmentReadError } from "./models/attachment-errors.ts";
import { assertAttachmentsFit, titleFromMessage } from "./models/first-message.ts";
import { isThreadHandedOver, readThreadMove } from "./models/thread-chain.ts";
import { keepsLinks, linkCard, linkHalves, mergeThreadLinks, readThreadLinks, type ThreadLink } from "./models/thread-links.ts";
import {
  isOutcomeUnknown,
  MOVE_COMMAND_TIMEOUT_MS,
  ThreadCreatedError,
  threadMovedError,
  ThreadMover,
  type MoveJob,
  type MoveThreadInput,
  type MoveThreadResult,
  type ThreadMoveStatus,
} from "./thread-mover.ts";
import { LiveUserS3Storage } from "./s3-storage.ts";
import { ProjectContextSync } from "./project-context-sync.ts";
import { isSnapshotPosition, orderSnapshotItems, snapshotItemPosition } from "./snapshot-start.ts";
import { SubscriptionPacer } from "./subscription-pacer.ts";
import { buildWebPushRegisterMessage, validateRelayUrl, WebAccountClient, type FetchLike } from "./web-account.ts";
import { loadDeviceKeys, type DeviceKeyStore } from "./web-device-keys.ts";

export interface WebLiveSessionOptions {
  relayUrl: string;
  accountId: string;
  keyStore: DeviceKeyStore;
  localStore: WebLocalStore;
  allowInsecureLoopback?: boolean;
  openSocket?: (url: string) => WebSocket;
  fetchImpl?: FetchLike;
  initialDeviceEntries?: readonly unknown[];
  /** Timeout waiting for real daemon `command_result` acknowledgment (ms). Defaults to 15000. */
  commandAckTimeoutMs?: number;
  /** Timeout waiting for relay `push_registered` acknowledgment (ms). Defaults to 5000. */
  pushAckTimeoutMs?: number;
  /** Timeout waiting for each step of a move, which can upload a whole workspace (ms). Defaults to 5 minutes. */
  moveAckTimeoutMs?: number;
  /** How soon a move that was left halfway is looked at again (ms). Defaults to 1000. */
  moveRecoveryDelayMs?: number;
  /** Optional BYOS S3 client factory override (used by isolated tests without network access). */
  s3ClientFactory?: (config: UserS3StorageConfig) => Pick<UserS3Client, "downloadBlob">;
  /** When true, restore fails if persisted device keys are absent instead of generating new ones. */
  requireExistingKeys?: boolean;
}

/** What a machine is called until its own name is here. */
const UNNAMED_MACHINE = "电脑";
const SETTING_WAITING_MESSAGES = "waiting_messages.v0";
/** Stands in until the conversation's own title or its first message has been read. */
const UNREAD_TITLE = "正在读取的会话";
/** A thread that nobody has written to yet. */
const EMPTY_TITLE = "新会话";
const SETTING_DEVS_CACHE = "sync.devs.v0";
const SETTING_DEVICE_PROFILE_REV = "device_profile_rev.v0";
const SETTING_GRANTS_CACHE = "sync.grants.v0";
const SETTING_DELETIONS = "sync.deletions.v0";
const SETTING_GRANT_CURSOR = "sync.grant_cursor.v0";
const SETTING_THREAD_MOVES = "thread_moves.v0";
const REMOVAL_HELP_MS = 10_000;
const SETTING_ACK_MS = 10_000;
const SETTING_DEVICE_REMOVAL = "device_removal.v0";
const SETTING_PENDING_META = "sync.pending_meta.v0";
const metaCursorSettingKey = (threadId: ThreadId) => `meta.cursor.v0:${threadId}`;
const metaStateSettingKey = (threadId: ThreadId) => `meta.state.v0:${threadId}`;

/** What the account page calls the device that shows it: "Mac 上的 Chrome". */
export function thisClient(agent = typeof navigator === "undefined" ? "" : navigator.userAgent ?? ""): { name: string; platform: string } {
  const [device, platform] = /iPad/.test(agent) ? ["iPad", "iPadOS"] : /iPhone/.test(agent) ? ["iPhone", "iOS"]
    : /Android/.test(agent) ? ["Android", "Android"] : /Mac OS X|Macintosh/.test(agent) ? ["Mac", "macOS"]
    : /Windows/.test(agent) ? ["Windows", "Windows"] : /Linux/.test(agent) ? ["Linux", "Linux"] : [undefined, ""];
  // Every browser also names the ones it wants to be taken for, so the order matters.
  const browser = /Edg(?:e|A|iOS)?\//.test(agent) ? "Edge" : /Firefox\/|FxiOS\//.test(agent) ? "Firefox"
    : /Chrome\/|CriOS\//.test(agent) ? "Chrome" : /Safari\//.test(agent) ? "Safari" : undefined;
  return { name: device && browser ? `${device} 上的 ${browser}` : device ?? browser ?? "这台设备", platform: platform! };
}

interface StreamItemState {
  itemId: string;
  /** Complete text through delta `next - 1`, from delta 0 or from a `delta_snapshot`. */
  text: string;
  next: number;
  /** Text the item already showed when this buffer started, used until the buffer reaches further. */
  base: string;
  /** Deltas past a missing one. They are shown after a "…" until the gap closes. */
  ahead: Map<number, string>;
  /** Text of deltas without an index. */
  fallback: string;
  startedAt: number;
}

interface ThreadStreamState {
  assistant: StreamItemState | null;
  reasoning: StreamItemState | null;
  finalizedItems: Set<string>;
}

interface ThreadRunEntry {
  status: string;
  pos: ReadPosition;
  starting: boolean;
}

export type NativePushOutcome = "registered" | "token_in_use" | "unavailable";

interface ThreadRunState {
  runs: Map<string, ThreadRunEntry>;
  latestRunId: string | null;
  latestRunPos: ReadPosition | null;
  /** Fallback for streams that emit assistant frames/records without `kind: "run"` records. */
  untrackedStreaming: boolean;
  /** The agent that each run used. */
  runtimes: Map<string, RuntimeLabel>;
  /** The run that each item belongs to. */
  itemRuns: Map<string, string>;
}

function isActiveRunStatus(status: string | undefined): boolean {
  return status === "running" || status === "pending" || status === "waiting";
}

function isTerminalRunStatus(status: string | undefined): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled" ||
    status === "declined"
  );
}

interface ActiveMetaSub {
  id: string;
  live: boolean;
  cursor: MetaStreamCursor;
}

/** The last record applied by this session, which can differ from the stored cursor when two tabs share a store. */
/** Records of a thread whose writer was removed, following `from`, until the signed cutoff. */
interface RemovedWriterRead {
  from: { epoch: number; seq: number; headHash: Uint8Array };
  raws: Record<string, unknown>[];
}

interface ThreadHead {
  cursor: ThreadCursor;
  frameKey: string | null;
  /** The last record was passed over unread, so the next one's `prev` cannot be checked. */
  unread?: boolean;
}

/** A thread that is new here and starts at a snapshot. */
interface SnapshotStart {
  /** The epoch to start at, after a later one did not work. The relay picks the latest when absent. */
  epoch?: number;
  /** What the relay sent for the thread while its snapshot is read. */
  held?: [msg: Record<string, unknown>, rawText: string][] | undefined;
}

type SnapshotContent = { items: RecordBody[]; proofs: MetaEnvelope[] };

/** Where a timeline item belongs (`first`) and which record it currently shows (`latest`). */
interface ItemPosition {
  first: ReadPosition;
  latest: ReadPosition;
}

/** Metadata that cannot be applied yet: its key or author is not known here, or its clock is ahead of ours. */
interface DeferredMeta {
  raw: Record<string, unknown>;
  retryAt: number | null;
}

interface PendingOutboundMeta {
  threadId: ThreadId;
  update: MetaUpdate;
  inFlightDigest?: string;
}

function newStreamItem(itemId: string, startedAt: number, base: string): StreamItemState {
  return { itemId, text: "", next: 0, base, ahead: new Map(), fallback: "", startedAt };
}

/** A device that joins mid-reply keeps following it. The "…" marks text it has not received yet. */
function assembleStreamItem(buf: StreamItemState): string {
  let out = buf.text.length >= buf.base.length ? buf.text : buf.base;
  let next = buf.next;
  for (const [idx, chunk] of [...buf.ahead].sort((a, b) => a[0] - b[0])) {
    out += idx === next ? chunk : `…${chunk}`;
    next = idx + 1;
  }
  return out + buf.fallback;
}

/** Applies a `delta` or `delta_snapshot` body. Returns false when it changes nothing. */
function applyStreamFrame(buf: StreamItemState, body: Record<string, unknown>): boolean {
  const text = body.text as string;
  if (body.kind === "delta_snapshot") {
    const through = body.through;
    if (typeof through !== "number" || !Number.isSafeInteger(through) || !Number.isSafeInteger(through + 1)) return false;
    if (through < 0 || through + 1 <= buf.next) return false;
    buf.text = text;
    buf.next = through + 1;
    for (const idx of buf.ahead.keys()) if (idx <= through) buf.ahead.delete(idx);
  } else if (typeof body.idx === "number" && Number.isSafeInteger(body.idx) && body.idx >= 0) {
    if (body.idx < buf.next || buf.ahead.has(body.idx)) return false;
    buf.ahead.set(body.idx, text);
  } else {
    buf.fallback += text;
    return true;
  }
  for (let chunk = buf.ahead.get(buf.next); chunk !== undefined; chunk = buf.ahead.get(buf.next)) {
    buf.ahead.delete(buf.next);
    buf.text += chunk;
    buf.next += 1;
  }
  return true;
}

/** A user message the machine holds, or withdrew before it ran. Neither belongs in the conversation. */
function queuedUserMessageState(body: RecordBody): "queued" | "withdrawn" | null {
  if (body.kind !== "user_message") return null;
  const data = (body.data ?? {}) as Record<string, unknown>;
  if (data.origin === "agent") return null;
  if (body.status === "pending" || body.status === "waiting") return "queued";
  return body.status === "cancelled" && data.queue ? "withdrawn" : null;
}

/** Failures that a later device-list entry can resolve. */
function isListBehind(err: unknown): boolean {
  return err instanceof ProtocolError && (err.code === "list_behind" || err.code === "unknown_device");
}

/** Commands whose fate is unknown must not read as failed: sending again could run them twice. */
/** Folder commands must reach the machine within a minute. This leaves room for a clock that is off. */
const DIRECTORY_COMMAND_TTL_MS = 30_000;
/** As many as the account service accepts announcements in an hour. */
const HANDOVERS_PER_HOUR = 5;
/** The machine answers a clone when it is done, which takes minutes for a large repository. */
const CLONE_TIMEOUT_MS = 10 * 60_000;
/** How often listeners hear about changed threads while many relay messages wait. */
const CATCH_UP_ANNOUNCE_MS = 500;

function registeredProject(result: Record<string, unknown>): string {
  if (!isProjectId(result.project)) throw new ProtocolError("invalid", "机器没有返回项目 ID");
  return result.project;
}

/** Undefined when the machine does not say whether the workspace holds work that exists nowhere else. */
function readLocalChanges(data: unknown): boolean | undefined {
  if (!data || typeof data !== "object") return undefined;
  const { dirty, unpushed } = data as { dirty?: unknown; unpushed?: unknown };
  if (dirty === undefined && unpushed === undefined) return undefined;
  return dirty === true || (typeof unpushed === "number" && unpushed > 0);
}

/** A copy counts its own versions. `from` names the original's. */
function withoutRev({ rev: _, ...context }: ProjectContext): Omit<ProjectContext, "rev"> {
  return context;
}

function deliveryUnknown(): ProtocolError {
  return new ProtocolError("delivery_unknown", "机器尚未确认，内容可能已经送达。请先查看会话，再决定是否重发。");
}

function isIncomingUnreadRecord(body: { kind?: unknown; status?: unknown }): boolean {
  const kind = typeof body.kind === "string" ? body.kind : "";
  const status = typeof body.status === "string" ? body.status : "completed";
  switch (kind) {
    case "assistant_message":
      return status !== "running";
    case "approval_request":
    case "question":
    case "plan_review":
    case "secret_request":
    case "task":
    case "error":
      return true;
    default:
      return false;
  }
}

function randomCommandId(): string {
  return `cmd_${b64u(crypto.getRandomValues(new Uint8Array(18)))}`;
}

function normalizeLiveMode(raw: unknown): PermissionMode {
  if (raw === "read_only" || raw === "approval_required" || raw === "auto_edit" || raw === "full_access") {
    return raw;
  }
  if (raw === "auto") return "auto_edit";
  return "auto_edit";
}

function normalizeLiveRuntimeId(raw: unknown): RuntimeId {
  if (raw === "claude" || raw === "codex" || raw === "agy") return raw;
  return "claude";
}

function parseMarkdownPlanSteps(markdown: string): string[] {
  const lines = markdown
    .split("\n")
    .map(l => l.replace(/^\s*(?:\d+\.|[-*])\s*/, "").trim())
    .filter(l => l.length > 0 && !l.startsWith("#"));
  return lines.length > 0 ? lines : (markdown.trim() ? [markdown.trim()] : []);
}

function parsePlanDecisions(raw: unknown, chosenMap?: Record<string, unknown>): PlanDecisionFork[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PlanDecisionFork[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id : "";
    const question = typeof obj.question === "string"
      ? obj.question
      : typeof obj.prompt === "string"
        ? obj.prompt
        : "";
    const options = Array.isArray(obj.options)
      ? obj.options.filter((o): o is string => typeof o === "string" && o.length > 0)
      : [];
    if (!id || !question || options.length === 0) continue;
    const recommended = typeof obj.recommended === "string"
      ? obj.recommended
      : typeof obj.selected === "string"
        ? obj.selected
        : undefined;
    const chosenRaw = chosenMap && typeof chosenMap[id] === "string"
      ? (chosenMap[id] as string)
      : typeof obj.chosen === "string"
        ? obj.chosen
        : undefined;
    out.push({
      id,
      question,
      options,
      ...(recommended ? { recommended } : {}),
      ...(chosenRaw ? { chosen: chosenRaw } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function parseSubtaskState(raw: unknown): SubtaskState {
  switch (raw) {
    case "waiting_approval":
    case "waiting_input":
    case "queued":
    case "running":
    case "done":
    case "failed":
    case "declined":
    case "not_started":
    case "cancelled":
    case "paused":
      return raw;
    case "stalled":
    case "cancelling":
      return "running";
    default:
      return "queued";
  }
}

function parseSubtaskPhase(raw: unknown): SubtaskPhase | undefined {
  switch (raw) {
    case "planning":
    case "building":
    case "testing":
    case "reviewing":
    case "blocked":
    case "done":
    case "failed":
    case "cancelled":
      return raw;
    default:
      return undefined;
  }
}

function recordBodyToTimelineItem(
  body: RecordBody,
  machineName: string,
  ctx?: {
    threadId?: ThreadId;
    threadTitle?: string;
    runtimeLabel?: RuntimeLabel;
    machinesMap?: Map<MachineId, Machine>;
    deviceNameOf?: (deviceId: string) => string | undefined;
    projectPath?: string;
  },
): TimelineItem | null {
  const data = (body.data ?? {}) as Record<string, unknown>;
  const ts = typeof body.ts === "number" ? body.ts : Date.now();
  const runtimeLabel: RuntimeLabel = ctx?.runtimeLabel ?? "Claude Code";
  const projectPath = ctx?.projectPath || undefined;
  const nameOf: MachineNameOf = id => ctx?.machinesMap?.get(id)?.name;
  switch (body.kind) {
    case "user_message": {
      const via = readMessageVia(data.via);
      return {
        kind: "user",
        id: body.item,
        ...readSubtaskResult(
          body.item,
          typeof data.text === "string" ? data.text : typeof data.markdown === "string" ? data.markdown : "",
        ),
        ...(data.delivery === "steer" ? { steer: true } : {}),
        ...(via ? { via: { artifact: via.artifact, version: via.version } } : {}),
        ...(typeof body.run === "string" ? { run: body.run } : {}),
        ...(opensTurn(body.item, body.status, data) ? { opensTurn: true as const } : {}),
        ...messageAttachments(data.attachments),
        ts,
      };
    }
    case "assistant_message":
      return {
        kind: "assistant",
        id: body.item,
        md: typeof data.markdown === "string" ? data.markdown : typeof data.text === "string" ? data.text : "",
        streaming: body.status === "running",
        ...(body.status === "interrupted" ? { interrupted: true } : {}),
        ...(typeof body.run === "string" ? { run: body.run } : {}),
        ts,
      };
    case "reasoning":
      return {
        kind: "reasoning",
        id: body.item,
        summary: "思考过程",
        text: typeof data.text === "string" ? data.text : "",
        durationMs: typeof data.durationMs === "number" ? data.durationMs : 0,
        ...(body.status === "running" ? { streaming: true } : {}),
        ts,
      };
    case "file_change": {
      const diffs = parseRecordFileChanges(data.changes, { ...(projectPath ? { projectPath } : {}) });
      if (diffs.length === 0) return null;
      const stepStatus: ToolStep["status"] =
        body.status === "completed"
          ? "ok"
          : body.status === "running" || body.status === "pending" || body.status === "waiting"
            ? "running"
            : body.status === "interrupted" || body.status === "cancelled"
              ? "interrupted"
              : "failed";
      const verbOf = (kind: "add" | "update" | "delete") =>
        kind === "add" ? "新建" : kind === "delete" ? "删除" : "编辑";
      const steps: ToolStep[] = diffs.map((diff, idx) => ({
        id: `${body.item}:${idx}`,
        kind: "edit",
        status: stepStatus,
        title: `${verbOf(diff.kind)} ${diff.path}`,
        code: diff.path,
        duration: "",
        diff,
      }));
      const summary = diffs.length === 1
        ? `${verbOf(diffs[0]!.kind)} ${diffs[0]!.path}`
        : `变更 ${diffs.length} 个文件`;
      return {
        kind: "tool_run",
        id: body.item,
        summary,
        steps,
        ts,
      };
    }
    case "command":
    case "tool_call":
      return toolRunOf(body, ts);
    case "approval_request": {
      const state = body.status === "waiting"
        ? "pending"
        : body.status === "completed"
          ? "approved"
          : body.status === "cancelled"
            ? "cancelled"
            : "declined";
      const approvalType: ApprovalItem["type"] =
        data.type === "file_change" || data.type === "network" || data.type === "tool" || data.type === "permissions" ? data.type : "command";
      const diffs = parseRecordFileChanges(data.changes ?? data.diffs, { ...(projectPath ? { projectPath } : {}) });
      const hosts = approvalHosts(data);
      const grants = approvalGrants(data.action);
      const receipt = approvalReceipt(data.resolution, { bind: data.bind, ts, machine: machineName, nameOf: ctx?.deviceNameOf });
      return {
        kind: "approval",
        id: body.item,
        requestId: typeof data.request === "string" ? data.request : body.item,
        bindDigest: typeof data.bind === "string" ? data.bind : "",
        ...(typeof data.profile === "string" && data.profile ? { profile: data.profile } : {}),
        type: approvalType,
        who: machineName,
        cwd: approvalCwd(data),
        command: formatApprovalCommand(data, diffs),
        ...(isCompleteCommandApproval(data) ? { commandComplete: true as const } : {}),
        // A cancelled record carries its cancellation code in `reason`, not why the agent asked.
        reason: state === "cancelled"
          ? data.reason === "daemon_restarted" ? "Bosun 在那台机器上重启了，这个请求已失效。" : ""
          : typeof data.reason === "string" ? daemonText(data.reason, nameOf) : "",
        state,
        ...approvalOffers(data),
        ...(diffs.length > 0 ? { diffs } : {}),
        ...(hosts.length > 0 ? { hosts } : {}),
        ...(grants.length > 0 ? { grants } : {}),
        ...approvalDetails(data, nameOf),
        ...(receipt ? { receipt } : {}),
        ts,
      };
    }
    case "plan_review": {
      const state: PlanReviewItem["state"] = body.status === "waiting"
        ? "waiting"
        : body.status === "completed"
          ? "approved"
          : body.status === "cancelled"
            ? "cancelled"
            : "declined";
      const resolutionObj = data.resolution && typeof data.resolution === "object"
        ? (data.resolution as Record<string, unknown>)
        : undefined;
      const resolutionSteps = Array.isArray(resolutionObj?.steps)
        ? (resolutionObj.steps as unknown[]).filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : undefined;
      const markdown = typeof data.markdown === "string" ? data.markdown : "";
      const steps = resolutionSteps && resolutionSteps.length > 0
        ? resolutionSteps
        : parseMarkdownPlanSteps(markdown);
      const rawModes = Array.isArray(data.modes) ? data.modes : [];
      const allowedModes: PermissionMode[] = rawModes
        .map(m => normalizeLiveMode(m))
        .filter((m, idx, arr) => arr.indexOf(m) === idx);
      const currentMode = normalizeLiveMode(data.currentMode);
      const effectiveModes: PermissionMode[] = allowedModes.length > 0
        ? allowedModes
        : currentMode === "read_only"
          ? ["read_only"]
          : currentMode === "approval_required"
            ? ["read_only", "approval_required"]
            : ["read_only", "approval_required", "auto_edit"];
      const chosenModeRaw = resolutionObj?.effectiveMode ?? resolutionObj?.mode;
      const chosenMode = typeof chosenModeRaw === "string" ? normalizeLiveMode(chosenModeRaw) : undefined;
      const chosenDecisionMap = resolutionObj?.decisions && typeof resolutionObj.decisions === "object"
        ? (resolutionObj.decisions as Record<string, unknown>)
        : undefined;
      const decisions = parsePlanDecisions(data.decisions, chosenDecisionMap);
      const feedback = typeof resolutionObj?.feedback === "string" ? resolutionObj.feedback : undefined;
      const requestId = typeof data.request === "string" ? data.request : body.item;
      const bindDigest = typeof data.bind === "string" ? data.bind : undefined;
      const planHash = typeof data.planHash === "string" ? data.planHash : undefined;
      const title = typeof data.title === "string" && data.title.trim() ? data.title : "执行计划";
      return {
        kind: "plan_review",
        id: body.item,
        requestId,
        ...(bindDigest ? { bindDigest } : {}),
        ...(planHash ? { planHash } : {}),
        machine: machineName,
        runtime: runtimeLabel,
        title,
        ...(markdown.trim() && !resolutionSteps?.length ? { markdown } : {}),
        steps,
        ...(decisions ? { decisions } : {}),
        allowedModes: effectiveModes,
        currentMode,
        state,
        ...(state === "approved" ? { continuousAutoRun: true } : {}),
        ...(chosenMode ? { chosenMode } : {}),
        ...(feedback ? { feedback } : {}),
        ...(state === "approved"
          ? { resolution: `已确认并开始执行${chosenMode ? `（${PERMISSION_MODE_META[chosenMode].label}）` : ""}` }
          : state === "declined"
            ? { resolution: feedback ? `已发回修改：${feedback}` : "已发回修改" }
            : {}),
        ts,
      };
    }
    case "question": {
      const questions = parseQuestionPrompts(data.questions);
      const qState: QuestionItem["state"] = body.status === "waiting"
        ? "waiting"
        : body.status === "completed"
          ? "answered"
          : "skipped";
      return {
        kind: "question",
        id: body.item,
        ...(typeof data.request === "string" ? { requestId: data.request } : {}),
        ...(typeof data.bind === "string" ? { bindDigest: data.bind } : {}),
        machine: machineName,
        runtime: runtimeLabel,
        questions,
        state: qState,
        ...(data.delivery === "follow_up" ? { followUp: true as const } : {}),
        ...(qState === "answered" && data.answer && typeof data.answer === "object" ? { answer: parseQuestionAnswer(data.answer) } : {}),
        ts,
      };
    }
    case "task": {
      const taskId = typeof data.task === "string" ? data.task : body.item;
      const attemptId = typeof data.attempt === "string" ? data.attempt : undefined;
      const objectOf = (value: unknown): Record<string, unknown> =>
        value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
      const firstText = (...values: unknown[]) => values.find((v): v is string => typeof v === "string" && v.trim() !== "");
      // The daemon nests the target and the result. Older cards kept them flat.
      const target = objectOf(data.target);
      const targetMachineId = firstText(target.machine, data.target, data.machine);
      const taskState = parseSubtaskState(data.state ?? body.status);
      const usagePause = taskState === "paused" ? readAttemptPause(data.limit, attemptId, ts) : undefined;
      const retry = readRetryOffer(data);
      const parentThreadId = ctx?.threadId ?? (typeof data.parentThread === "string" ? data.parentThread : "");
      const moves = readSubtaskMoves(data, parentThreadId);
      // The machine's own words for this are written for the agent, in English.
      const unstarted = unstartedText(taskState, data.reason, nameOf);
      const currentAction = unstarted ?? firstText(data.now, data.currentAction)
        ?? (data.state === "pending_policy" ? "Waiting for target approval" : undefined);
      const errorDetail = unstarted ?? firstText(data.error, data.errorDetail, data.reason);
      const resultSummary = unstarted ?? firstText(objectOf(data.result).summary, data.result, data.resultSummary);
      const pendingPrompt = firstText(objectOf(data.pending).question);
      const machineEntry = targetMachineId ? ctx?.machinesMap?.get(targetMachineId) : undefined;
      const taskRuntimeId = normalizeLiveRuntimeId(target.runtime ?? data.runtime);
      const phase = parseSubtaskPhase(data.phase);
      const attemptNum = taskAttemptNumber(attemptId);
      const dependsOn = Array.isArray(data.dependsOn)
        ? (data.dependsOn as unknown[]).filter((d): d is string => typeof d === "string")
        : undefined;
      return {
        kind: "subtask",
        id: taskId,
        parentThreadId,
        parentThreadTitle: ctx?.threadTitle ?? "",
        ...(typeof data.childThread === "string" ? { childThreadId: data.childThread } : {}),
        title: typeof data.title === "string" && data.title
          ? data.title
          : typeof data.summary === "string" && data.summary
            ? data.summary
            : taskId,
        ...(targetMachineId ? { machineId: targetMachineId } : {}),
        machine: machineEntry?.name ?? (typeof data.machineName === "string" ? data.machineName : targetMachineId ? UNNAMED_MACHINE : machineName),
        ...(machineEntry ? { machineOnline: machineEntry.online } : {}),
        runtime: runtimeMeta(taskRuntimeId).label,
        ...(typeof data.mode === "string" ? { permissionMode: normalizeLiveMode(data.mode) } : {}),
        state: taskState,
        ...(phase ? { phase } : {}),
        ...(currentAction ? { currentAction: subtaskText(taskState, currentAction, nameOf) } : {}),
        ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
        ...(typeof data.blockingReason === "string" ? { blockingReason: data.blockingReason } : {}),
        ...(errorDetail ? { errorDetail: subtaskText(taskState, errorDetail, nameOf) } : {}),
        ...(resultSummary ? { resultSummary: subtaskText(taskState, resultSummary, nameOf) } : {}),
        ...(pendingPrompt ? { pendingPrompt } : {}),
        ...(attemptNum !== undefined ? { attempt: attemptNum } : {}),
        ...(attemptId ? { attemptId } : {}),
        ...(usagePause ? { usagePause } : {}),
        ...(taskState === "failed" || taskState === "not_started" || taskState === "cancelled" ? { canRetry: retry !== undefined } : {}),
        ...(retry ? { retryOffer: retry } : {}),
        ...(moves ? { moves } : {}),
        summary: subtaskText(taskState, firstText(resultSummary, data.summary, data.text) ?? "", nameOf),
        updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : ts,
        ts,
      };
    }
    case "secret_request": {
      const rawStatus = body.status as string;
      const st = rawStatus === "waiting"
        ? "waiting"
        : rawStatus === "completed"
          ? "saved"
          : rawStatus === "deleted" || (rawStatus === "cancelled" && data.reason === "deleted")
            ? "deleted"
            : rawStatus === "cancelled"
              ? data.reason === "expired" ? "expired" : "cancelled"
              : "declined";
      const resolution = data.resolution && typeof data.resolution === "object"
        ? (data.resolution as Record<string, unknown>)
        : {};
      const deliveredMode = resolution.delivery;
      return {
        kind: "secret",
        id: body.item,
        ...(typeof data.request === "string" ? { requestId: data.request } : {}),
        ...(typeof data.bind === "string" ? { bindDigest: data.bind } : {}),
        machine: machineName,
        runtime: runtimeLabel,
        label: typeof data.label === "string" ? data.label : typeof data.env === "string" ? data.env : "SECRET",
        // A cancelled record carries its cancellation code in `reason`, not why the agent asked.
        reason: typeof data.reason === "string" && rawStatus !== "cancelled"
          ? data.reason
          : typeof data.description === "string" ? data.description : "",
        ...(typeof data.url === "string" ? { url: data.url } : {}),
        consumer: data.consumer && typeof data.consumer === "object"
          ? { kind: "http", host: String((data.consumer as Record<string, unknown>).host ?? machineName) }
          : null,
        login: data.login && typeof data.login === "object"
          ? { runtime: String((data.login as Record<string, unknown>).runtime ?? "") }
          : null,
        ...secretTimes({
          ttl: data.ttlSec, expiresAt: data.expiresAt, deleteAt: resolution.deleteAt, cancelReason: rawStatus === "cancelled" ? data.reason : undefined,
        }, deliveredMode),
        state: st,
        ...(deliveredMode === "use" || deliveredMode === "runtime_login" || deliveredMode === "file"
          ? { deliveredMode }
          : {}),
        ts,
      };
    }
    case "artifact": {
      let parsed: ReturnType<typeof parseArtifactRecord>;
      try {
        parsed = parseArtifactRecord(body);
      } catch {
        return null;
      }
      const d = parsed.data;
      const mime =
        d.artifactKind === "html"
          ? "text/html"
          : d.artifactKind === "site"
            ? "application/zip"
            : d.artifactKind === "markdown"
              ? "text/markdown"
              : "text/plain";
      if (d.state === "deleted") {
        return {
          kind: "artifact",
          id: body.item,
          title: d.title,
          artifactKind: d.artifactKind,
          version: d.version,
          bytes: 0,
          mime,
          state: "deleted",
          ts: d.updatedAt,
        };
      }
      return {
        kind: "artifact",
        id: body.item,
        title: d.title,
        artifactKind: d.artifactKind,
        version: d.version,
        bytes: d.bytes,
        ...(d.files !== undefined ? { files: d.files } : {}),
        mime,
        state: "active",
        ...(d.replies ? { replies: true } : {}),
        ts: d.updatedAt,
      };
    }
    case "thread_result": {
      const result = readThreadResult(data, ts);
      return result ? { kind: "thread_result", id: body.item, md: result.summary, ts } : null;
    }
    case "notice":
    case "error":
      return noticeItem(body.kind, body.item, data, ts, nameOf);
    case "compaction":
      return compactionItem(body.item, body.status, data, ts);
    default:
      return null;
  }
}

/**
 * Browser-native E2EE live session implementing `BosunDataSource`.
 * Connects `WebDeviceKeys` + `IndexedDbLocalStore` + Bosun's authenticated Relay WebSocket
 * protocol (`hello`/challenge-auth, `devs_get`, `grants`, `disc`, thread `sub`/`rec`/`frm`,
 * signed `cmd` envelopes, encrypted blob transfer, and `push_register_web`).
 */
type ThreadIdentity = Pick<ThreadSummary, "role" | "createdAt" | "imported" | "homeThreadId" | "ticketId" | "parentThreadId" | "taskId" | "taskAttempt" | "continues">;

/** The parts of a thread header that never change after the thread was created. */
function readThreadIdentity(threadId: ThreadId, header: Record<string, unknown>): ThreadIdentity {
  const other = (id: unknown) => (typeof id === "string" && id.trim() && id.trim() !== threadId ? id.trim() : undefined);
  const nested = header.parent && typeof header.parent === "object" ? (header.parent as Record<string, unknown>).thread : undefined;
  const parentThreadId = other(header.parentThread) ?? other(nested);
  const attempt = taskAttemptNumber(header.attempt ?? (nested === undefined ? undefined : (header.parent as Record<string, unknown>).attempt));
  const homeThreadId = other(header.home);
  const continues = other(header.continues);
  return {
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(typeof header.task === "string" ? { taskId: header.task } : {}),
    ...(attempt ? { taskAttempt: attempt } : {}),
    ...(homeThreadId ? { homeThreadId } : {}),
    ...(typeof header.ticket === "string" ? { ticketId: header.ticket } : {}),
    ...(continues ? { continues } : {}),
    ...(header.role === "project" ? { role: "project" as const } : {}),
    ...(Object.hasOwn(header, "importedFrom") ? { imported: true } : {}),
    ...(typeof header.createdAt === "number" && Number.isSafeInteger(header.createdAt) ? { createdAt: header.createdAt } : {}),
  };
}

export class WebLiveSession implements BosunDataSource {
  readonly mode = "live" as const;
  readonly accountId: string;
  readonly relayUrl: string;
  private readonly httpOrigin: string;
  deviceId: string | undefined;

  private readonly socketUrl: string;
  private readonly keyStore: DeviceKeyStore;
  private readonly localStore: WebLocalStore;
  private readonly openSocket: (url: string) => WebSocket;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly s3ClientFactory:
    | ((config: UserS3StorageConfig) => Pick<UserS3Client, "downloadBlob">)
    | undefined;
  private readonly allowInsecureLoopback: boolean;
  private accountSettingsSub: AccountSettingsSubscription | null = null;
  private deviceProfiles: DeviceProfiles | null = null;
  /** This connection has read every row of the account, so a missing own name really is missing. */
  private deviceProfilesRead = false;
  private readonly ownProfile = browserDeviceProfile();
  /** A setting of the account that the relay has not stored yet. */
  private pendingSetting: { envelope: AccountSettingEnvelope; settle: (error?: ProtocolError) => void } | null = null;
  readonly storage = new LiveUserS3Storage({
    readSnapshot: () => this.state === "connected" ? this.accountSettingsSub?.snapshot() : undefined,
    publishSetting: (value, hlc) => this.publishStorageSetting(value, hlc),
    nextHlc: previous => {
      if (!this.hlcClock) throw new ProtocolError("not_ready", "设备密钥尚未就绪");
      if (previous) this.hlcClock.observe(previous);
      return this.hlcClock.tick();
    },
    removedDevices: () => this.devices().flatMap(({ name, revokedAt }) => revokedAt === undefined ? [] : [{ name, at: revokedAt }]),
    blobFetch: ((input, init) => (this.fetchImpl as typeof fetch | undefined ?? fetch)(input, init)) as typeof fetch,
  });
  private readonly listeners = new Set<(event: DataEvent) => void>();

  private device: DeviceIdentity | null = null;
  private list: DeviceList;
  private readonly keyrings = new Map<string, Keyring>();
  private readonly openedKeyMaterials = new Map<string, CommittedKey>();
  private readonly onlineDevices = new Set<string>();
  private readonly link: DirectLink;
  private readonly ports = new DevelopmentPorts((machineId, id, body) => {
    try {
      return Boolean(this.device) && this.link.send(buildPortMessage(this.list, this.device!, machineId, body, id));
    } catch {
      return false;
    }
  });
  readonly githubPreviews: LiveGitHubPreviews;
  readonly terminals = new LiveTerminalTransport({
    resolve: ({ threadId, machineId, instance }) => {
      if (this.link.issue) throw new ProtocolError(this.link.issue, "这台服务器没有可用的实时连接");
      const target = this.terminalTarget(threadId, instance);
      return target?.machine === machineId && this.terminalRoute(target) !== "stale" ? target : undefined;
    },
    current: target => this.terminalRoute(target),
    send: (to, id, body, admitted) => {
      try {
        return Boolean(this.device) && this.link.send(buildTerminalMessage(this.list, this.device!, to, body, id), body.expiresAt, admitted);
      } catch {
        return false;
      }
    },
    cancel: (_, ids) => this.link.cancel(ids),
    open: async message => openTerminalMessage(message, this.list, this.device!),
  });
  private hasPresenceRoster = false;
  /** When this session answered sign-ins. */
  private readonly handovers: number[] = [];
  private readonly seenJoinAnnouncements = new Set<string>();
  private readonly claimedSponsorInvitations = new Set<string>();
  private readonly activeSponsorControllers = new Set<AbortController>();
  private readonly machinesMap = new Map<MachineId, Machine>();
  private readonly threadsMap = new Map<ThreadId, ThreadSnapshot>();
  private readonly verifiedArtifacts = new Map<
    string,
    { threadId: ThreadId; data: Extract<ArtifactRecordData, { state: "active" }> }
  >();
  private readonly artifactPreviewLoads = new Map<string, Promise<void>>();
  private readonly artifactSites = new Map<string, ArtifactSite>();
  private threadDeleteSupported = false;
  private readonly verifiedThreadHeaders = new Map<
    ThreadId,
    { writer: MachineId; runtimeId: RuntimeId; runtimeEpoch: number; imported: boolean }
  >();
  private readonly followedThreads = new Set<ThreadId>();
  private readonly pendingEntries: unknown[] = [];
  private readonly pendingDiscoveries: Record<string, unknown>[] = [];
  private readonly pendingGrants: Record<string, unknown>[] = [];
  private readonly pendingAcctMessages: Record<string, unknown>[] = [];
  private readonly verifiedGrantEnvelopes: Record<string, unknown>[] = [];
  private devsSynced = false;
  private lastDevsAfter: number | null = null;
  private grantCursor = 0;
  private lastGrantsAfter: number | null = null;
  private lastDiscsAfter: string | null = null;
  private metaResumeSupported = false;
  private hlcClock: HlcClock | null = null;
  /** The threads in which machines keep the tasks sent to them, with the newest record of each request. */
  private readonly incomingRecords = new Map<ThreadId, Map<string, RecordBody>>();
  /** The full texts of dispatched subtasks, by the machine that sent them and the attempt. */
  /** Approval reasons that name a machine this session does not know yet. */
  private readonly unnamedApprovals: { threadId: ThreadId; itemId: string; data: Record<string, unknown> }[] = [];
  private readonly threadStreams = new Map<ThreadId, ThreadStreamState>();
  private readonly threadRuns = new Map<ThreadId, ThreadRunState>();
  private readonly threadLatestPos = new Map<ThreadId, ReadPosition>();
  /** `ts` is set when a snapshot hides the exact record. */
  private readonly threadLatestIncomingPos = new Map<ThreadId, ReadPosition & { ts?: number }>();
  private readonly threadMetaStates = new Map<ThreadId, MetaState>();
  private readonly threadMetaCursors = new Map<ThreadId, MetaStreamCursor>();
  private readonly activeMetaSubs = new Map<ThreadId, ActiveMetaSub>();
  private readonly seenMetaDigests = new Set<string>();
  private pendingOutboundMeta: PendingOutboundMeta[] = [];
  /** Relay messages are applied one at a time, in arrival order. */
  private inbound: Promise<void> = Promise.resolve();
  private inboundLeft = 0;
  /** Threads that relay messages changed and listeners have not heard about yet. */
  private readonly unannounced = new Set<ThreadId>();
  private announcedAt = 0;
  /** The thread rows as this session last stored them. */
  private readonly storedFlags = new Map<ThreadId, string>();
  private readonly threadHeads = new Map<ThreadId, ThreadHead>();
  private readonly itemPositions = new Map<ThreadId, Map<string, ItemPosition>>();
  private readonly headerPositions = new Map<ThreadId, ReadPosition>();
  /** When the run ended whose context reading a thread shows. */
  private readonly contextReadAt = new Map<ThreadId, number>();
  private readonly recordTitles = new Map<ThreadId, string>();
  /** Threads whose next record does not open yet. They are fetched again after a grant or device-list entry. */
  private readonly blockedThreads = new Set<ThreadId>();
  /**
   * The head before the first record passed over because it does not open. A key or device entry may still arrive for
   * it, so the thread is then read again from here, and the stored cursor stays here until it is.
   */
  private readonly skippedFrom = new Map<ThreadId, ThreadHead>();
  /** Whether this connection has delivered every key granted so far. */
  private grantsSynced = false;
  /** A setting could not be stored. Cursors must then stay behind it, so a restart fetches it again. */
  private settingsFailed = false;
  /** Threads with a refetch in flight after a gap. */
  private readonly refetchingThreads = new Set<ThreadId>();
  /** Threads of removed machines whose history is being collected. It is checked as a whole before any of it shows. */
  private readonly removedWriterReads = new Map<ThreadId, RemovedWriterRead>();
  private readonly snapshotStarts = new Map<ThreadId, SnapshotStart>();
  /** Threads whose latest records the relay has not sent completely. */
  private readonly catchingUp = new Set<ThreadId>();
  /** Threads deleted for good on any device. They never come back. */
  private readonly deletedThreads = new Set<ThreadId>();
  private deletionCursor = 0;
  private deletionReplay: { id: string; after: number } | null = null;
  /** Threads already replayed from the start on this connection because their chain did not match. */
  private readonly replayedThreads = new Set<ThreadId>();
  /** Threads whose local writes failed. The stored cursor stays behind so a restart fetches the rest again. */
  private readonly unpersistedThreads = new Set<ThreadId>();
  private readonly deferredMeta = new Map<ThreadId, Map<string, DeferredMeta>>();
  private deferredMetaTimer: ReturnType<typeof setTimeout> | null = null;
  private devsRequestedForGapAt: number | null = null;
  private devsRequestedForGrantAt: number | null = null;
  /** Replay marks of this session. The stored marks are shared with other tabs that receive the same frames. */
  private readonly frameWindow = new MemoryLocalStore();
  private earlierFrameMarks: ReadonlyMap<string, number> = new Map();

  private state: ConnectionState = "offline";
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  /** Connections in a row that the relay closed for too many messages. */
  private overloads = 0;
  private readonly subscriptions = new SubscriptionPacer({
    send: message => void this.sendWire(message),
    rank: threadId => this.threadsMap.get(threadId)?.summary.updatedAt ?? 0,
    held: threadId => {
      if (this.catchingUp.delete(threadId)) this.emit({ type: "threads" });
    },
  });
  private closed = false;
  private readonly requireExistingKeys: boolean;
  private authenticatedOnce = false;
  private authRejectedError: ProtocolError | null = null;
  private readonly authWaiters: { resolve: () => void; reject: (err: Error) => void }[] = [];
  private blobs: ThreadBlobTransfers;
  /** Where the files of each message and tool are kept, with their keys, by thread and item. */
  private readonly attachmentRefs = new Map<ThreadId, Map<string, Record<string, unknown>[]>>();
  private readonly commandAckTimeoutMs: number;
  private readonly pushAckTimeoutMs: number;
  private readonly mover: ThreadMover;
  private readonly projectContexts: ProjectContextSync;
  private readonly pendingCommands = new Map<
    string,
    {
      resolve: (body: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      /** Kept in the outbox and sent again under the same id after a reconnect. */
      durable: boolean;
      /** Set for a message, which may wait in the relay for a machine that is offline. */
      message?: { target: string; threadId: ThreadId; text: string; files: number };
      /** The relay keeps the command for its target. */
      stored?: boolean;
      /** Set for a file read, whose content arrives in frames beside the result. */
      file?: FileResultCollector;
    }
  >();
  private waiting: (WaitingMessage & { threadId: ThreadId })[] = [];
  /** The last answer of `threads()`, with the chains it was made from. */
  private listed: { heads: readonly ThreadSummary[]; threads: ThreadSummary[] } | null = null;
  private pushWebSupported = false;
  private pushVapidPublicKey: string | undefined;
  private registeredWebPush: WebPushRegistrationPayload | null = null;
  /** Set when a `push_register_web` times out on the current socket without ACK; cleared only on a fresh `welcome`. */
  private pushWireTainted = false;
  private pendingPushAck: {
    settle: (ok: boolean, code?: string) => void;
    timer: ReturnType<typeof setTimeout>;
    socket: WebSocket;
  } | null = null;
  private apnsSupported = false;
  private readonly wakeJobsByMachine = new Map<MachineId, WakeJobRecord[]>();
  private readonly webhooksByMachine = new Map<MachineId, WebhookBindingRecord[]>();
  private readonly plansByMachine = new Map<MachineId, PlanLifecycleRecord[]>();
  private readonly decisionsByMachine = new Map<MachineId, ChildDecisionRecord[]>();
  private readonly watchesByMachine = new Map<MachineId, DeliveryWatchRecord[]>();
  private readonly browserSharesByMachine = new Map<MachineId, BrowserShareSessionRecord[]>();
  private readonly wakeOwnerMachine = new Map<string, MachineId>();
  private readonly webhookOwnerMachine = new Map<string, MachineId>();
  private readonly planOwnerMachine = new Map<string, MachineId>();
  private readonly decisionOwnerMachine = new Map<string, MachineId>();
  private readonly watchOwnerMachine = new Map<string, MachineId>();
  private readonly browserShareOwnerMachine = new Map<string, MachineId>();
  private readonly planConfirmationsById = new Map<string, PlanConfirmOutcomeRecord>();
  private readonly watchOutcomesById = new Map<string, WatchEventOutcomeRecord>();
  private automationConnectionEpoch = 0;
  private readonly automationHydratedEpoch = new Map<MachineId, number>();
  private readonly automationHydrationInFlight = new Set<MachineId>();
  private readonly wakeRefreshInFlight = new Map<MachineId, Promise<void>>();
  private readonly wakeMutationGenByMachine = new Map<MachineId, number>();

  constructor(options: WebLiveSessionOptions) {
    const validated = validateRelayUrl(options.relayUrl, options.allowInsecureLoopback ?? true);
    this.relayUrl = options.relayUrl;
    this.socketUrl = validated.socketUrl;
    this.httpOrigin = validated.httpOrigin;
    this.accountId = options.accountId;
    this.keyStore = options.keyStore;
    this.localStore = options.localStore;
    this.openSocket = options.openSocket ?? ((url: string) => new WebSocket(url));
    this.fetchImpl = options.fetchImpl;
    this.s3ClientFactory = options.s3ClientFactory;
    this.allowInsecureLoopback = options.allowInsecureLoopback ?? true;
    this.link = new DirectLink({
      account: this.accountId,
      accountUrl: this.socketUrl,
      allowInsecureLoopback: this.allowInsecureLoopback,
      openSocket: this.openSocket,
      device: () => this.device,
      ready: () => this.online,
      write: text => this.sendRawWire(text),
      onMessage: message => this.receiveDirect(message),
      onChange: () => this.terminals.recheck(true),
    });
    this.githubPreviews = new LiveGitHubPreviews(this.accountId, this.localStore, async id => this.githubAccess(id), {
      githubPreview: (machineId, request) => this.readGitHub(machineId, request),
    });
    this.commandAckTimeoutMs = options.commandAckTimeoutMs ?? 15_000;
    this.pushAckTimeoutMs = options.pushAckTimeoutMs ?? 5_000;
    this.requireExistingKeys = options.requireExistingKeys ?? false;
    const moveAckTimeoutMs = options.moveAckTimeoutMs ?? MOVE_COMMAND_TIMEOUT_MS;
    this.mover = new ThreadMover({
      accountId: () => this.accountId,
      connected: () => this.state === "connected" && this.devsSynced,
      allThreads: () => [...this.threadsMap.values()].map(snap => snap.summary),
      snapshot: id => this.threadsMap.get(id),
      machine: id => this.machinesMap.get(id),
      isDeleted: id => this.deletedThreads.has(id),
      moveCommand: async (machineId, body) => {
        const command = body.phase === "commit" ? this.moveCommit(body.thread) : body;
        return (await this.signDispatchAndAwaitAck(machineId, command, body.thread, { ackTimeoutMs: moveAckTimeoutMs })).result.move;
      },
      createSuccessor: async input => void (await this.createThread(input, moveAckTimeoutMs)),
      setMeta: (id, change) => {
        if (!this.hlcClock) throw new ProtocolError("not_ready", "设备密钥尚未就绪");
        return this.applyAndPublishMeta(id, { ...change, hlc: this.hlcClock.tick() } as MetaUpdate);
      },
      loadJobs: async () => {
        const saved = await this.localStore.getSetting(this.accountId, SETTING_THREAD_MOVES);
        return Array.isArray(saved) ? (saved as MoveJob[]) : [];
      },
      saveJobs: jobs => this.saveSetting(SETTING_THREAD_MOVES, jobs),
      changed: threadId => {
        this.emit({ type: "thread", threadId });
        this.emit({ type: "threads" });
      },
    }, options.moveRecoveryDelayMs);
    this.projectContexts = new ProjectContextSync({
      deviceId: () => this.deviceId ?? "",
      connected: () => this.state === "connected" && this.devsSynced,
      chains: () => this.mover.chains(),
      thread: id => this.threadsMap.get(id)?.summary,
      machine: id => this.machinesMap.get(id),
      command: (machineId, body, threadId) => this.signDispatchAndAwaitAck(machineId, body, threadId),
      publish: (chatId, edits) => this.publishContextEdits(chatId, edits),
    }, options.moveRecoveryDelayMs);
    this.list = DeviceList.verify(options.initialDeviceEntries ?? [], { account: this.accountId });
    this.blobs = new ThreadBlobTransfers(
      this.socketUrl,
      message => this.sendWire(message),
      () => this.threadDeleteSupported,
      options.fetchImpl as typeof fetch | undefined,
      options.allowInsecureLoopback ? { allowInsecureLoopback: true } : undefined,
    );
  }

  async start(): Promise<void> {
    this.closed = false;
    this.authRejectedError = null;
    this.device = await loadDeviceKeys(this.keyStore, this.requireExistingKeys);
    this.deviceId = this.device.device;
    this.hlcClock = new HlcClock(this.device.device);
    this.earlierFrameMarks = await this.localStore.frameMarks().catch(() => new Map<string, number>());
    await this.hydrateFromCache();
    this.connect();
  }

  /**
   * Resolves once the relay accepts this device's signed challenge (`welcome`), or rejects
   * if authentication is refused (`4401`/`4403`/`unauthorized`/`revoked`), closes before
   * authenticating, or times out.
   */
  waitForAuth(timeoutMs = 10_000): Promise<void> {
    if (this.authRejectedError) return Promise.reject(this.authRejectedError);
    if (this.authenticatedOnce && this.state === "connected") return Promise.resolve();
    if (this.closed) {
      return Promise.reject(new ProtocolError("auth_failed", "会话已关闭，未能完成身份验证"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.authWaiters.indexOf(entry);
        if (idx >= 0) this.authWaiters.splice(idx, 1);
        reject(new ProtocolError("auth_timeout", "中继身份验证超时，请检查连接后重试"));
      }, timeoutMs);
      const entry = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.authWaiters.push(entry);
    });
  }

  private settleAuthOk(): void {
    this.authenticatedOnce = true;
    for (const waiter of this.authWaiters.splice(0)) {
      waiter.resolve();
    }
  }

  private settlePendingPush(ok: boolean, code?: string): void {
    const pending = this.pendingPushAck;
    if (!pending) return;
    this.pendingPushAck = null;
    clearTimeout(pending.timer);
    pending.settle(ok, code);
  }

  private failAuth(code: string, message: string): void {
    if (this.authRejectedError) return;
    this.settlePendingPush(false);
    const err = new ProtocolError(code, message);
    this.authRejectedError = err;
    this.closed = true;
    this.rejectPendingCommands("会话授权已失效");
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.blobs.disconnect();
    this.link.disconnected();
    this.terminals.stop();
    if (this.socket) {
      try {
        this.socket.close(1000, "auth_rejected");
      } catch {
        // Ignore close errors.
      }
      this.socket = null;
    }
    for (const waiter of this.authWaiters.splice(0)) {
      waiter.reject(err);
    }
    this.setState("offline");
    this.emit({ type: "auth_error", code, message });
  }

  private rejectPendingCommands(reason: string, options?: { keepDurable: boolean }): void {
    for (const [id, waiter] of this.pendingCommands.entries()) {
      if (options?.keepDurable && waiter.durable) continue;
      this.pendingCommands.delete(id);
      clearTimeout(waiter.timer);
      if (waiter.durable) void this.localStore.acknowledge(id);
      waiter.reject(new ProtocolError("disconnected", `${reason}，命令 ${id} 未收到确认`));
    }
  }

  close(): void {
    this.closed = true;
    this.subscriptions.reset();
    this.githubPreviews.close();
    this.mover.close();
    this.projectContexts.close();
    this.removal?.close();
    this.removal = undefined;
    this.settlePendingPush(false);
    this.rejectPendingCommands("会话已关闭");
    if (this.deferredMetaTimer) {
      clearTimeout(this.deferredMetaTimer);
      this.deferredMetaTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.blobs.disconnect();
    this.link.disconnected();
    this.terminals.stop();
    if (this.socket) {
      try {
        this.socket.close(1000, "client_closed");
      } catch {
        // Ignore close errors.
      }
      this.socket = null;
    }
    for (const waiter of this.authWaiters.splice(0)) {
      waiter.reject(new ProtocolError("disconnected", "会话已关闭"));
    }
    for (const ctrl of this.activeSponsorControllers) {
      ctrl.abort();
    }
    this.activeSponsorControllers.clear();
    this.clearAllAutomationCaches();
    this.verifiedArtifacts.clear();
    this.artifactPreviewLoads.clear();
    this.artifactSites.clear();
    this.threadDeleteSupported = false;
    this.onlineDevices.clear();
    this.hasPresenceRoster = false;
    for (const mat of this.openedKeyMaterials.values()) {
      mat.secret.fill(0);
    }
    this.openedKeyMaterials.clear();
    for (const [tid, snap] of this.threadsMap.entries()) {
      const rs = this.threadRuns.get(tid);
      if (rs) rs.untrackedStreaming = false;
      this.syncThreadStatus(tid, snap);
    }
    this.setState("offline");
  }

  connection(): ConnectionState {
    return this.state;
  }

  async reconnect(): Promise<void> {
    if (this.closed || this.state === "connected") return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const stuck = this.socket;
    this.socket = null;
    try {
      stuck?.close(1000, "retry");
    } catch {
      // A socket that never opened can refuse to close.
    }
    this.connect();
  }

  machines(): Machine[] {
    return [...this.machinesMap.values()];
  }

  threads(): ThreadSummary[] {
    const { heads } = this.mover.chains();
    if (this.listed?.heads !== heads) {
      const threads = heads.filter(t => !this.incomingRecords.has(t.id)).sort((a, b) => b.updatedAt - a.updatedAt);
      this.listed = { heads, threads };
    }
    return this.listed.threads;
  }

  threadsLoading(): boolean {
    return !this.grantsSynced || this.catchingUp.size > 0;
  }

  isThreadDeleted(threadId: ThreadId): boolean {
    return this.deletedThreads.has(threadId);
  }

  isThreadIncomplete(threadId: ThreadId): boolean {
    return [this.catchingUp, this.snapshotStarts, this.blockedThreads, this.skippedFrom].some(open => open.has(threadId));
  }

  threadOpened(threadId: ThreadId): void {
    this.subscriptions.open(threadId);
  }

  thread(threadId: ThreadId): ThreadSnapshot | undefined {
    return this.incomingRecords.has(threadId) ? undefined : this.threadsMap.get(threadId);
  }

  private readonly machineNameOf = (machineId: string): string | undefined => this.machinesMap.get(machineId)?.name;

  incomingTasks(): IncomingTask[] {
    const out: IncomingTask[] = [];
    const machines = this.machines();
    const locationOf = (taskId: string) =>
      [...this.threadsMap.values()].find(({ summary }) => summary.taskId === taskId)?.summary.location;
    for (const [threadId, records] of this.incomingRecords) {
      const location = this.threadsMap.get(threadId)?.summary.location;
      if (!location || location.machineRemoved) continue;
      for (const body of records.values()) {
        const task = readIncomingTask(body, { threadId, target: location.machineId }, { machines, nameOf: this.machineNameOf, locationOf });
        if (task?.state === "pending") out.push(task);
      }
    }
    return out.sort((a, b) => b.ts - a.ts);
  }

  async decideIncomingTask(id: string, decision: IncomingTaskDecision, remember: boolean): Promise<IncomingTaskOutcome> {
    const task = this.incomingTasks().find(t => t.id === id);
    assertIncomingDecision(task, decision, this.state === "connected");
    const body = this.incomingRecords.get(task.threadId)!.get(task.requestId)!;
    // Not kept for a retry: the user decides about the request as it is now.
    const { result } = await this.signDispatchAndAwaitAck(task.targetId, taskDecideCommand(body, decision, remember && !task.onceOnly), undefined, {
      persistOutbox: false,
    });
    return result.rememberSkipped === true ? { rememberSkipped: true } : {};
  }

  attentionItems(): AttentionItem[] {
    const out: AttentionItem[] = this.incomingTasks().map(incomingTaskAttention);
    for (const snap of this.threadsMap.values()) {
      // Nobody waits for an answer in a thread that is moving or was moved.
      if (snap.summary.location.machineRemoved || isThreadHandedOver(snap.summary)) continue;
      for (const item of snap.items) {
        if (item.kind === "approval" && item.state === "pending") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "approval",
            itemId: item.id,
            title: item.command,
            subtitle: item.reason || item.cwd,
            ts: item.ts,
          });
        } else if (item.kind === "question" && item.state === "waiting") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "question",
            itemId: item.id,
            title: item.questions[0]?.prompt ?? "待回答提问",
            subtitle: `${item.questions.length} 个问题`,
            ts: item.ts,
          });
        } else if (item.kind === "plan_review" && item.state === "waiting") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "plan",
            itemId: item.id,
            title: item.title,
            subtitle: `${item.steps.length} 步执行计划`,
            ts: item.ts,
          });
        } else if (item.kind === "secret" && item.state === "waiting") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "secret",
            itemId: item.id,
            title: `需要凭据：${item.label}`,
            subtitle: item.reason,
            ts: item.ts,
          });
        }
      }
    }
    return out.sort((a, b) => b.ts - a.ts);
  }

  subtasks(): SubtaskItem[] {
    const out: SubtaskItem[] = [];
    for (const snap of this.threadsMap.values()) {
      for (const item of snap.items) {
        if (item.kind === "subtask") out.push(item);
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  usage(filter: UsageFilter): UsageSnapshot {
    return usageSnapshot(this.machines(), filter, Date.now());
  }

  usageCalendar(filter: Omit<UsageFilter, "range">): UsageCalendarDay[] {
    return usageCalendar(this.machines(), filter, Date.now());
  }

  private profile: AccountProfile | undefined;
  readonly loginMethods: LoginMethodsPort = loginMethodsPort({
    request: async (operation, body, signal) => {
      const response = await (this.fetchImpl ?? fetch)(`${this.httpOrigin}/v0/account/login-methods${operation}`, {
        method: operation ? "POST" : "GET",
        credentials: "include",
        ...(operation && {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(operation.startsWith("/reauth/") ? { ...body, account: this.accountId } : body ?? {}),
        }),
        ...(signal && { signal }),
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    email: () => this.profile?.email,
    opensLinks: false,
    seen: list => { this.profile = profileOf(list); this.emit({ type: "devices" }); },
  });

  account(): AccountProfile {
    if (!this.profile) {
      this.profile = {};
      // The browser keeps the session it signed in with. Without one, the page asks for a code.
      void this.loginMethods.list().catch(() => {});
    }
    return this.profile;
  }

  devices(): DeviceRosterItem[] {
    const out = new Map<string, DeviceRosterItem>();
    for (const entry of this.list.entries) {
      if (entry.op === "add") {
        const info = this.list.get(entry.device);
        const digest = info ? sha256(new Uint8Array([...info.sign, ...info.box])).slice(0, 16) : new Uint8Array(16);
        const hex = [...digest].map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
        const securityCode = Array.from({ length: 8 }, (_, idx) => hex.slice(idx * 4, idx * 4 + 4));
        const machine = this.machinesMap.get(entry.device);
        const isCurrent = entry.device === this.deviceId;
        const profile = isCurrent ? this.ownProfile : this.deviceProfiles?.get(entry.device);
        const online: boolean | undefined = isCurrent
          ? this.state === "connected"
          : machine
            ? machine.online
            : this.onlineDevices.has(entry.device)
              ? true
              : undefined;
        out.set(entry.device, {
          device: entry.device,
          name: machine?.name ?? profile?.name ?? (entry.role === "machine" ? "运行机器" : "未命名设备"),
          role: entry.role,
          platform: machine?.os ?? profile?.platform ?? (entry.role === "machine" ? "" : "客户端"),
          addedAt: entry.at,
          current: isCurrent,
          ...(online !== undefined ? { online } : {}),
          securityCode,
        });
      } else if (entry.op === "revoke") {
        const existing = out.get(entry.device);
        if (existing) existing.revokedAt = entry.at;
      }
    }
    return [...out.values()];
  }

  /** Takes over entries that this session wrote on another connection. */
  private adoptDeviceEntries(entries: DeviceList["entries"]): void {
    for (const entry of entries) {
      try {
        this.list.appendFromRelay(entry);
      } catch {
        // Already present.
      }
    }
    void this.saveSetting(SETTING_DEVS_CACHE, [...this.list.entries]);
    this.emit({ type: "devices" });
  }

  subscribe(listener: (event: DataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: DataEvent): void {
    this.mover.threadsChanged();
    if (event.type === "threads" || event.type === "machines" || event.type === "connection") {
      this.mover.scheduleRecovery();
      this.projectContexts.schedule();
    }
    if (event.type === "threads" || event.type === "machines") this.terminals.recheck(event.type === "machines");
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Independent listener failures must not interrupt sync.
      }
    }
  }

  /** Runs after the relay messages that arrived before it. */
  private enqueueInbound(work: () => Promise<void> | void): void {
    this.inboundLeft += 1;
    this.inbound = this.inbound.then(work).catch(() => {
      // One bad message must not stop the ones after it.
    }).then(() => {
      this.inboundLeft -= 1;
      if (this.inboundLeft === 0 || Date.now() - this.announcedAt >= CATCH_UP_ANNOUNCE_MS) this.announceThreads();
    });
  }

  /**
   * For changes made by a relay message. Listeners draw the whole app again, so a long catch-up tells them now and
   * then instead of once for each record, and always when its last message is applied.
   */
  private threadChanged(threadId: ThreadId): void {
    this.mover.threadsChanged();
    this.unannounced.add(threadId);
    if (this.inboundLeft === 0) this.announceThreads();
  }

  private announceThreads(): void {
    if (this.unannounced.size === 0) return;
    this.announcedAt = Date.now();
    const changed = [...this.unannounced];
    this.unannounced.clear();
    for (const threadId of changed) this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.storage.refresh();
    this.emit({ type: "connection", state: next });
  }

  private rememberOpenedKey(material: CommittedKey): void {
    const mapKey = `${material.scope}:${material.key}`;
    const prev = this.openedKeyMaterials.get(mapKey);
    if (prev) prev.secret.fill(0);
    this.openedKeyMaterials.set(mapKey, {
      ...material,
      secret: new Uint8Array(material.secret),
    });
  }

  private async hydrateFromCache(): Promise<void> {
    // Re-verify cached DeviceList entries and sealed grant envelopes (never plaintext keys).
    const savedWaiting = await this.localStore.getSetting(this.accountId, SETTING_WAITING_MESSAGES);
    if (Array.isArray(savedWaiting)) this.waiting = savedWaiting as typeof this.waiting;
    const savedDevs = await this.localStore.getSetting(this.accountId, SETTING_DEVS_CACHE);
    if (Array.isArray(savedDevs)) {
      for (const entry of savedDevs) {
        try {
          this.list.appendFromRelay(entry);
        } catch {
          // Ignore already-applied or corrupt entries; live sync will recover from verified head.
        }
      }
    }
    const savedDeletions = await this.localStore.getSetting(this.accountId, SETTING_DELETIONS) as
      { after: number; threads: ThreadId[] } | undefined;
    if (savedDeletions) {
      this.deletionCursor = savedDeletions.after;
      for (const id of savedDeletions.threads) this.deletedThreads.add(id);
    }
    const savedGrants = await this.localStore.getSetting(this.accountId, SETTING_GRANTS_CACHE);
    let grantsRehydrated = 0;
    if (Array.isArray(savedGrants) && this.device) {
      for (const grant of savedGrants) {
        if (!grant || typeof grant !== "object" || this.deletedThreads.has(String((grant as Record<string, unknown>).scope))) continue;
        try {
          const material = openGrant(grant, { list: this.list, reader: this.device });
          this.rememberOpenedKey(material);
          const ring = this.keyrings.get(material.scope) ?? new Keyring(material.scope);
          ring.add(material);
          this.keyrings.set(material.scope, ring);
          this.verifiedGrantEnvelopes.push(grant as Record<string, unknown>);
          grantsRehydrated++;
        } catch {
          // Ignore stale or unverified grant envelopes.
        }
      }
    }
    const savedGrantCursor = await this.localStore.getSetting(this.accountId, SETTING_GRANT_CURSOR);
    if (
      grantsRehydrated > 0 &&
      typeof savedGrantCursor === "number" &&
      Number.isSafeInteger(savedGrantCursor) &&
      savedGrantCursor >= 0
    ) {
      this.grantCursor = Math.max(this.grantCursor, savedGrantCursor);
    }
    const savedPendingMeta = await this.localStore.getSetting(this.accountId, SETTING_PENDING_META);
    if (Array.isArray(savedPendingMeta)) {
      this.pendingOutboundMeta = savedPendingMeta
        .filter((e): e is PendingOutboundMeta => Boolean(e && typeof e === "object" && typeof (e as { threadId?: unknown }).threadId === "string"))
        .map(e => ({ threadId: e.threadId, update: e.update }));
      for (const entry of this.pendingOutboundMeta) {
        if (entry.update?.hlc) this.hlcClock?.observe(entry.update.hlc);
      }
    }
    const stored = await this.localStore.listThreads();
    const leftover = stored.filter(row => this.deletedThreads.has(row.id)).map(row => row.id);
    if (leftover.length) await this.localStore.removeThreads(leftover).catch(() => {});
    const headers = stored.filter(row => !this.deletedThreads.has(row.id));
    for (const row of headers) {
      const state = await this.localStore.threadState(row.id);
      const savedCursor = await this.localStore.getSetting(this.accountId, metaCursorSettingKey(row.id));
      if (savedCursor) {
        try {
          this.threadMetaCursors.set(row.id, parseMetaStreamCursor(savedCursor));
        } catch {
          this.threadMetaCursors.set(row.id, { ...EMPTY_META_CURSOR });
        }
      }
      const savedMetaState = await this.localStore.getSetting(this.accountId, metaStateSettingKey(row.id));
      if (savedMetaState && typeof savedMetaState === "object") {
        const ms = savedMetaState as MetaState;
        this.threadMetaStates.set(row.id, ms);
        for (const entry of Object.values(ms)) {
          if (entry?.hlc) this.hlcClock?.observe(entry.hlc);
        }
      }
      const storedTitle = row.header && typeof row.header === "object"
        ? (row.header as Record<string, unknown>).title
        : undefined;
      const snap = this.emptySnapshot(row.id, row.machineId);
      if (typeof storedTitle === "string" && storedTitle) snap.summary.title = storedTitle;
      if (row.projectId) {
        snap.summary.location.project = row.projectId;
        snap.summary.location.projectId = row.projectId;
      }
      snap.summary.unread = row.unread;
      snap.summary.archived = row.archived;
      snap.summary.pinned = row.pinned;
      for (const rec of state.records) {
        const pos = { epoch: rec.epoch, seq: rec.seq };
        const first = { epoch: rec.firstEpoch ?? rec.epoch, seq: rec.firstSeq ?? rec.seq };
        this.projectRecord(snap, rec.item as RecordBody, pos, first, row.machineId);
      }
      if (!state.records.length) snap.summary.updatedAt = Date.now();
      if (state.cursor) {
        const curPos = { epoch: state.cursor.epoch, seq: state.cursor.seq };
        const prev = this.threadLatestPos.get(row.id);
        if (!prev || compareReadPosition(curPos, prev) > 0) {
          this.threadLatestPos.set(row.id, curPos);
        }
        // Older versions could store a cursor past records they had skipped. Those threads replay once from the start.
        if (state.cursor.contiguous) {
          this.threadHeads.set(row.id, {
            cursor: new ThreadCursor(state.cursor.epoch, state.cursor.seq, fromB64u(state.cursor.headHash)),
            frameKey: state.cursor.frameKey ?? null,
          });
        }
      }
      this.recomputeThreadWaiting(snap);
      this.recomputeThreadFiles(snap);
      this.applyMetaStateToSummary(row.id, snap);
      this.syncThreadStatus(row.id, snap);
      this.threadsMap.set(row.id, snap);
      if (this.list.get(row.machineId)?.revokedSeq !== undefined) this.markRemovedMachine(row.id);
    }
    if (headers.length) this.emit({ type: "threads" });
  }

  private connect(): void {
    if (this.closed || !this.device) return;
    this.setState(this.reconnectAttempt === 0 ? "connecting" : "reconnecting");
    const ws = this.openSocket(this.socketUrl);
    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws || !this.device) return;
      this.sendWire({
        v: 0, t: "hello", mode: "device", account: this.accountId, device: this.device.device, relayTransportVersion: RELAY_TRANSPORT_VERSION,
      });
    };
    ws.onmessage = event => {
      if (this.socket !== ws) return;
      const data = String(event.data);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }
      // An answer to a command has a deadline, so it must not wait behind a long catch-up.
      const urgent = msg.t === "device_direct" || (msg.t === "cmd" && this.devsSynced) || (msg.t === "error" && typeof msg.id === "string");
      if (urgent) {
        void this.handleMessage(msg, data, ws).catch(() => {});
        return;
      }
      this.enqueueInbound(() => this.handleMessage(msg, data, ws));
    };
    ws.onclose = event => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.pushWireTainted = false;
      this.settlePendingPush(false);
      this.onlineDevices.clear();
      this.hasPresenceRoster = false;
      this.pendingSetting?.settle(new ProtocolError("offline", "连接中断"));
      this.blobs.disconnect();
      this.link.disconnected();
      this.subscriptions.reset();
      this.ports.disconnected();
      this.terminals.disconnect();
      this.followedThreads.clear();
      this.activeMetaSubs.clear();
      this.lastDevsAfter = null;
      this.lastGrantsAfter = null;
      this.lastDiscsAfter = null;
      // Clear spinners on disconnect so reconnect never leaves ghosts. The stream buffers stay: deltas missed while
      // offline leave a gap, and the text already shown remains until a snapshot or the durable record replaces it.
      // Preserve durable run lifecycle records in `threadRuns` so reconnect catch-up restores authoritative state.
      for (const [tid, snap] of this.threadsMap.entries()) {
        let changed = false;
        const rs = this.threadRuns.get(tid);
        if (rs) rs.untrackedStreaming = false;
        if (this.syncThreadStatus(tid, snap)) {
          changed = true;
        }
        for (const item of snap.items) {
          if (item.kind === "assistant" && item.streaming) {
            item.streaming = false;
            changed = true;
          }
        }
        if (changed) this.emit({ type: "thread", threadId: tid });
      }
      for (const entry of this.pendingOutboundMeta) {
        delete entry.inFlightDigest;
      }
      // The relay may already hold a durable command, so it stays pending and `flushOutbox` repeats the same envelope.
      this.rejectPendingCommands("连接中断", { keepDurable: true });
      const closeCode = typeof (event as { code?: unknown } | undefined)?.code === "number"
        ? (event as { code: number }).code
        : undefined;
      const closeReason = typeof (event as { reason?: unknown } | undefined)?.reason === "string"
        ? (event as { reason: string }).reason
        : "";
      if (closeCode === 4401 || closeCode === 4403) {
        const code = closeCode === 4403 ? (closeReason === "disabled" ? "disabled" : "revoked") : "unauthorized";
        const message = closeCode === 4403
          ? (closeReason === "disabled" ? "该账号已被停用，请重新登录。" : "这台设备已被移出账号，请重新登录。")
          : "会话授权已失效，请重新登录。";
        this.failAuth(code, message);
        return;
      }
      if (!this.authenticatedOnce && this.authWaiters.length > 0) {
        const err = new ProtocolError("connect_failed", "未能通过中继身份验证，请检查网络或重新登录。");
        for (const waiter of this.authWaiters.splice(0)) {
          waiter.reject(err);
        }
      }
      if (this.closed) return;
      this.emit({ type: "devices" });
      this.setState("reconnecting");
      this.overloads = closeCode === 1013 ? this.overloads + 1 : 0;
      // All devices of the account share the relay's message rate, so an early retry would be cut off again.
      const delay = this.overloads > 0
        ? Math.min(60_000, 2_000 * 2 ** Math.min(this.overloads, 5)) + Math.random() * 1_000
        : Math.min(15_000, 1000 * 2 ** Math.min(this.reconnectAttempt, 4));
      this.reconnectAttempt++;
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => {
      // Handled by onclose reconnect cycle.
    };
  }

  /**
   * The relay takes nothing but the signed answer on an open socket until it has welcomed the device, and answers
   * anything else as a failed sign-in.
   */
  private get online(): boolean {
    return this.state === "connected" && this.socket?.readyState === WebSocket.OPEN;
  }

  private sendWire(message: Record<string, unknown>): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private sendRawWire(rawText: string): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(rawText);
    return true;
  }

  private async handleMessage(msg: Record<string, unknown>, rawText: string, fromSocket?: WebSocket): Promise<void> {
    if (fromSocket && this.socket !== fromSocket) return;
    if (this.blobs.receive(msg)) return;
    const type = msg.t;
    this.subscriptions.receive(msg);

    if (type === "challenge" && this.device) {
      const auth = relayAuthResponse(msg, this.socketUrl, this.accountId, this.device.device, this.device.sign.seed);
      this.sendWire(auth);
      return;
    }

    if (type === "device_direct") {
      this.receiveDirect(msg);
      return;
    }

    if (type === "mailbox_end") {
      this.link.drained();
      return;
    }

    if (type === "relay_token") {
      this.link.receiveToken(msg);
      return;
    }

    if (type === "error") {
      const code = typeof msg.code === "string" ? msg.code : "error";
      if (code === "direct_unavailable" && typeof msg.id === "string") {
        this.receiveDirect(msg);
        return;
      }
      if (typeof msg.id === "string") {
        // The relay refused one command and stored nothing. This says nothing about the session itself.
        const refused = this.pendingCommands.get(msg.id);
        this.pendingCommands.delete(msg.id);
        if (refused) {
          clearTimeout(refused.timer);
          refused.reject(new ProtocolError(code, isRejectionCode(code) ? rejectionText(code) : "没有发出去，请重试。"));
        }
        await this.localStore.acknowledge(msg.id);
        return;
      }
      if (code === "subscription_limit" && typeof msg.thread === "string") {
        this.catchingUp.delete(msg.thread);
        // A subscription cannot be given back, so a new connection starts with the threads the user opened.
        if (this.subscriptions.refused(msg.thread)) this.socket?.close();
        this.emit({ type: "threads" });
        return;
      }
      const start = typeof msg.thread === "string" ? this.snapshotStarts.get(msg.thread) : undefined;
      if (code === "invalid" && start && start.epoch === undefined) {
        // This relay cannot pick the latest epoch.
        start.epoch = 0;
        await this.followThread(msg.thread as ThreadId);
        return;
      }
      this.settlePendingPush(false, code);
      const fatalAuthCodes = new Set([
        "unauthorized",
        "revoked",
        "revoked_device",
        "disabled",
        "stale_recovery_generation",
      ]);
      if (fatalAuthCodes.has(code) || (!this.authenticatedOnce && (code === "wrong_account" || code === "invalid"))) {
        const message =
          code === "disabled"
            ? "该账号已被停用，请重新登录。"
            : code === "revoked" || code === "revoked_device"
              ? "这台设备已被移出账号，请重新登录。"
              : "会话授权已失效，请重新登录。";
        this.failAuth(code, message);
      }
      return;
    }

    if (type === "welcome") {
      this.reconnectAttempt = 0;
      this.subscriptions.reset(msg.maxSubscriptions);
      this.pushWireTainted = false;
      this.devsSynced = false;
      this.automationConnectionEpoch += 1;
      this.automationHydratedEpoch.clear();
      this.automationHydrationInFlight.clear();
      this.metaResumeSupported = msg.metaResume === true;
      this.followedThreads.clear();
      this.activeMetaSubs.clear();
      this.blockedThreads.clear();
      this.refetchingThreads.clear();
      this.removedWriterReads.clear();
      this.snapshotStarts.clear();
      this.deletionReplay = null;
      this.replayedThreads.clear();
      this.grantsSynced = false;
      this.devsRequestedForGrantAt = null;
      this.devsRequestedForGapAt = null;
      this.lastGrantsAfter = null;
      this.lastDiscsAfter = null;
      this.pushWebSupported = msg.pushWeb === true;
      this.apnsSupported = msg.push === true;
      this.threadDeleteSupported = msg.threadDelete === true;
      this.pushVapidPublicKey = typeof msg.webPushPublicKey === "string" && msg.webPushPublicKey
        ? msg.webPushPublicKey
        : undefined;
      this.onlineDevices.clear();
      if (Array.isArray(msg.online)) {
        this.hasPresenceRoster = true;
        for (const id of msg.online) {
          if (typeof id === "string") this.onlineDevices.add(id);
        }
        let machinesChanged = false;
        for (const machine of this.machinesMap.values()) {
          const nextOnline = this.onlineDevices.has(machine.id);
          if (machine.online !== nextOnline) {
            machine.online = nextOnline;
            machinesChanged = true;
          }
        }
        if (machinesChanged) this.emit({ type: "machines" });
      }
      if (this.deviceId) {
        this.onlineDevices.add(this.deviceId);
      }
      this.link.welcomed(msg);
      this.setState("connected");
      this.emit({ type: "devices" });
      this.settleAuthOk();
      const after = this.list.head?.seq ?? 0;
      this.lastDevsAfter = after;
      this.pendingEntries.length = 0;
      this.sendWire({ v: 0, t: "devs", account: this.accountId, after });
      return;
    }

    if (type === "presence" && typeof msg.device === "string") {
      this.hasPresenceRoster = true;
      const online = msg.online === true;
      if (online) this.onlineDevices.add(msg.device);
      else this.onlineDevices.delete(msg.device);
      const machine = this.machinesMap.get(msg.device);
      if (machine && machine.online !== online) {
        machine.online = online;
        // Everything it wrote until now has arrived.
        if (!online) machine.lastSeenAt = Date.now();
        this.emit({ type: "machines" });
        if (online && this.devsSynced) {
          this.automationHydratedEpoch.delete(machine.id);
          this.scheduleMachineAutomationHydration(machine.id);
        }
      }
      this.emit({ type: "devices" });
      for (const [threadId, snap] of this.threadsMap) {
        if (snap.summary.location.machineId === msg.device && this.syncThreadStatus(threadId, snap)) this.emit({ type: "thread", threadId });
      }
      this.emit({ type: "threads" });
      // Messages on their way to it now wait in its mailbox.
      if (!online) for (const id of [...this.pendingCommands.keys()]) await this.parkMessage(id);
      return;
    }

    if (type === "join_announce") {
      if (
        this.device &&
        (msg.role === "client" || msg.role === "machine") &&
        typeof msg.rv === "string" &&
        typeof msg.device === "string" &&
        isDeviceId(msg.device) &&
        msg.device !== this.device.device &&
        typeof msg.expiresAt === "number" &&
        Number.isSafeInteger(msg.expiresAt) &&
        !this.seenJoinAnnouncements.has(msg.rv) &&
        this.list.head &&
        this.list.isActive(this.device.device)
      ) {
        this.seenJoinAnnouncements.add(msg.rv);
        void this.answerSignIn(msg.rv, msg.device, msg.role, msg.expiresAt);
      }
      return;
    }

    if (type === "push_registered") {
      if (this.pendingPushAck && (!fromSocket || this.pendingPushAck.socket === fromSocket)) {
        this.settlePendingPush(true);
      }
      return;
    }

    if (type === "dev") {
      try {
        this.list.appendFromRelay(msg);
        this.emit({ type: "devices" });
      } catch {
        this.pendingEntries.push(msg);
        // One before it is missing. Without asking for it, every later entry would wait here until the next connection.
        const after = this.list.head?.seq ?? 0;
        if (this.devsSynced && typeof msg.seq === "number" && msg.seq > after + 1 && this.devsRequestedForGapAt !== after) {
          this.devsRequestedForGapAt = after;
          this.lastDevsAfter = after;
          this.sendWire({ v: 0, t: "devs", account: this.accountId, after });
        }
        return;
      }
      if (this.devsSynced) await this.retryAfterListChange();
      // The device that removed another one makes the next key. This one only helps when that does not happen.
      if (this.grantsSynced && this.list.accountKeyPublicationSuspended) this.resumeRemoval(REMOVAL_HELP_MS);
      return;
    }

    if (type === "devs_end") {
      for (const entry of this.pendingEntries.splice(0)) {
        try {
          this.list.appendFromRelay(entry);
        } catch {
          // Ignore already-applied or invalid entries.
        }
      }
      if (msg.more === true) {
        const next = msg.next;
        if (
          typeof next === "number" &&
          Number.isSafeInteger(next) &&
          (this.lastDevsAfter === null || next > this.lastDevsAfter)
        ) {
          this.lastDevsAfter = next;
          this.sendWire({ v: 0, t: "devs", account: this.accountId, after: next });
          return;
        }
        // Zero-progress cursor: refuse infinite pagination loop and stop paging `devs`.
      }
      this.devsSynced = true;
      await this.saveSetting(SETTING_DEVS_CACHE, [...this.list.entries]);
      this.emit({ type: "devices" });
      // What a machine that was removed read is not shown any more.
      void this.githubPreviews.revalidate().catch(() => {});
      if (this.threadDeleteSupported) {
        this.deletionReplay = { id: b64u(crypto.getRandomValues(new Uint8Array(16))), after: this.deletionCursor };
        this.sendWire({ v: 0, t: "thread_deletions", ...this.deletionReplay });
      }
      await this.retryAfterListChange();
      // Re-subscribe already-known threads on reconnect before/alongside incremental grants.
      for (const scope of this.keyrings.keys()) {
        if (scope.startsWith("thr_") && !this.followedThreads.has(scope)) {
          await this.followThread(scope);
        }
      }
      this.lastGrantsAfter = this.grantCursor;
      this.sendWire({ v: 0, t: "grants", after: this.grantCursor });
      this.lastDiscsAfter = "";
      this.sendWire({ v: 0, t: "discs", account: this.accountId });
      this.startAccountSettingsSubscription();
      this.pruneInactiveAutomationMachines();
      for (const machine of this.machinesMap.values()) {
        if (machine.online) {
          this.scheduleMachineAutomationHydration(machine.id);
        }
      }
      await this.flushOutbox();
      return;
    }

    if (type === "grant" && this.device) {
      if (!this.devsSynced) {
        this.pendingGrants.push(msg);
        return;
      }
      await this.applyGrant(msg);
      if (msg.scope === this.accountId) await this.settleDeviceProfiles();
      return;
    }

    if (type === "grants_end") {
      const next = msg.next;
      if (typeof next === "number" && Number.isSafeInteger(next) && next > this.grantCursor) {
        this.grantCursor = next;
        await this.persistGrantCursor();
      }
      if (msg.more === true) {
        if (
          typeof next === "number" &&
          Number.isSafeInteger(next) &&
          (this.lastGrantsAfter === null || next > this.lastGrantsAfter)
        ) {
          this.lastGrantsAfter = next;
          this.sendWire({ v: 0, t: "grants", after: next });
        }
        // Otherwise zero-progress cursor: stop paging to prevent infinite loop.
      } else {
        // Every key is here now. Threads still waiting pass over the records that do not open.
        this.grantsSynced = true;
        await this.settleDeviceProfiles();
        for (const threadId of [...this.blockedThreads]) await this.followThread(threadId);
        this.resumeRemoval();
      }
      return;
    }

    if (type === "acct" || type === "accts_end") {
      if (this.accountSettingsSub) this.accountSettingsSub.receive(msg);
      else this.pendingAcctMessages.push(msg);
      if (type === "acct") {
        if (this.deviceProfiles?.receive(msg)) this.emit({ type: "devices" });
      } else if (msg.more === false && msg.account === this.accountId) {
        this.deviceProfilesRead = true;
        await this.settleDeviceProfiles();
      }
      this.storage.refresh();
      // Settings of the account show on pages that follow the devices.
      if (this.deviceProfilesRead) this.emit({ type: "devices" });
      return;
    }

    if (type === "acct_stored" || (type === "rejected" && msg.account === this.accountId)) {
      const pending = this.pendingSetting;
      if (!pending) return;
      const { envelope, settle } = pending;
      if (type === "rejected") {
        settle(new ProtocolError(typeof msg.code === "string" ? msg.code : "rejected", "中继没有接受这项设置"));
      } else if (msg.slot === envelope.slot && msg.key === envelope.key && msg.rev === envelope.rev && msg.author === envelope.author) {
        this.accountSettingsSub?.receive({ ...envelope });
        settle();
        this.storage.refresh();
      }
      return;
    }

    if (type === "disc") {
      await this.applyDiscovery(msg);
      return;
    }

    if (type === "discs_end") {
      if (msg.more === true) {
        const next = msg.next;
        if (
          typeof next === "string" &&
          next.length > 0 &&
          (this.lastDiscsAfter === null || next > this.lastDiscsAfter)
        ) {
          this.lastDiscsAfter = next;
          this.sendWire({ v: 0, t: "discs", account: this.accountId, after: next });
        }
        // Otherwise zero-progress cursor: stop paging to prevent infinite loop.
      }
      return;
    }

    if (type === "thread_deletions_page") {
      await this.handleDeletionPage(msg);
      return;
    }

    if (type === "thread_deleted") {
      try {
        await this.dropDeletedThreads([verifyThreadDeleted(msg, { list: this.list }).marker.thread]);
      } catch {
        // Only the signed marker of the thread's own writer removes anything.
      }
      return;
    }

    const held = typeof msg.thread === "string" ? this.snapshotStarts.get(msg.thread)?.held : undefined;
    if (held) {
      held.push([msg, rawText]);
      return;
    }

    if (type === "rec" && typeof msg.thread === "string") {
      await this.handleRecord(msg.thread, msg);
      return;
    }

    if ((type === "page_end" || type === "sub_end") && typeof msg.thread === "string") {
      if (msg.more !== true) {
        this.refetchingThreads.delete(msg.thread);
        this.catchingUp.delete(msg.thread);
        await this.finishRemovedWriterRead(msg.thread);
        const snap = this.threadsMap.get(msg.thread);
        if (snap && this.syncThreadStatus(msg.thread, snap)) {
          this.threadChanged(msg.thread);
        }
      }
      return;
    }

    if (type === "frm" && typeof msg.thread === "string") {
      await this.handleFrame(msg.thread, msg);
      return;
    }

    if (type === "meta" && typeof msg.thread === "string") {
      await this.handleIncomingMeta(msg.thread, msg, rawText);
      return;
    }

    if (type === "meta_page_end" && typeof msg.thread === "string") {
      await this.handleMetaPageEnd(msg.thread, msg);
      return;
    }

    if (type === "meta_live" && typeof msg.thread === "string") {
      await this.handleMetaLive(msg.thread, msg);
      return;
    }

    if (type === "meta_stored" && typeof msg.digest === "string") {
      await this.handleMetaStored(msg.digest);
      return;
    }

    if (type === "meta_rejected" && typeof msg.thread === "string") {
      await this.handleMetaRejected(msg.thread, msg);
      return;
    }

    if (type === "meta_reset_required" && typeof msg.thread === "string") {
      await this.resetMetaCursorAndResub(msg.thread);
      return;
    }

    if (type === "cmd" && typeof msg.id === "string" && typeof msg.from === "string") {
      this.sendWire({ v: 0, t: "ack", id: msg.id, from: msg.from });
      if (this.device) {
        try {
          const opened = openCommand(msg, { list: this.list, me: this.device });
          await this.handleIncomingCommand(opened.body as Record<string, unknown>, msg as unknown as CommandEnvelope);
        } catch {
          // Ignore unverified / unreadable command envelopes.
        }
      }
      return;
    }

    if ((type === "queued" || type === "cmd_ack") && typeof msg.id === "string") {
      await this.localStore.acknowledge(msg.id);
      const command = this.pendingCommands.get(msg.id);
      if (command) command.stored = true;
      await this.parkMessage(msg.id);
      return;
    }

    if (type === "expired" && typeof msg.id === "string") await this.settleWaitingMessage(msg.id, "failed");
  }

  /** Shows a message as waiting once the relay keeps it for a machine that is offline. */
  private async parkMessage(id: string): Promise<boolean> {
    const command = this.pendingCommands.get(id);
    const message = command?.message;
    if (!command?.stored || !message || !this.hasPresenceRoster || this.onlineDevices.has(message.target)) return false;
    this.pendingCommands.delete(id);
    clearTimeout(command.timer);
    const { threadId, text, files } = message;
    this.waiting.push({ id, threadId, text, files, sentAt: Date.now() });
    command.resolve({});
    await this.saveWaiting(threadId);
    return true;
  }

  /** Without a `problem` the message is done, and it goes from the list. */
  private async settleWaitingMessage(id: string, problem?: "failed" | "unknown"): Promise<void> {
    const message = this.waiting.find(w => w.id === id);
    if (!message) return;
    this.waiting = problem
      ? this.waiting.map(w => (w === message ? { ...w, [problem]: true } : w))
      : this.waiting.filter(w => w !== message);
    await this.saveWaiting(message.threadId);
  }

  /** The old machine certainly did not run it, so it goes to the thread that carries on. */
  private async forwardWaitingMessage(id: string, to: ThreadId): Promise<void> {
    const message = this.waiting.find(w => w.id === id);
    // Files were sealed for the old thread and are not kept here.
    if (!message || message.files > 0 || !this.mover.carriesOn(message.threadId, to)) return this.settleWaitingMessage(id, "failed");
    await this.settleWaitingMessage(id);
    void this.sendMessage(to, message.text).catch(async (err: unknown) => {
      this.waiting.push({ ...message, threadId: to, ...(isOutcomeUnknown(err) ? { unknown: true } : { failed: true }) });
      await this.saveWaiting(to);
    });
  }

  private async saveWaiting(threadId: ThreadId): Promise<void> {
    const snap = this.threadsMap.get(threadId);
    if (snap) {
      this.recomputeThreadWaiting(snap);
      this.syncThreadStatus(threadId, snap);
      this.emit({ type: "threads" });
    }
    this.emit({ type: "thread", threadId });
    await this.saveSetting(SETTING_WAITING_MESSAGES, this.waiting);
  }

  waitingMessages(threadId: ThreadId): WaitingMessage[] {
    return this.waiting.filter(w => w.threadId === threadId);
  }

  async dismissWaitingMessage(_threadId: ThreadId, id: string): Promise<void> {
    await this.settleWaitingMessage(id);
  }

  /** A device entry can make held-back grants, records and metadata verifiable. */
  /** A removed machine leaves the lists right away. Its inventory is not taken after a reload either. */
  private dropRemovedMachines(): void {
    const removed = [...this.machinesMap.keys()].filter(id => this.list.get(id)?.revokedSeq !== undefined);
    if (removed.length === 0) return;
    for (const id of removed) {
      this.machinesMap.delete(id);
      this.onlineDevices.delete(id);
    }
    for (const [threadId, snap] of this.threadsMap) {
      if (removed.includes(snap.summary.location.machineId)) this.markRemovedMachine(threadId);
    }
    this.pruneInactiveAutomationMachines();
    this.emit({ type: "machines" });
  }

  private async retryAfterListChange(): Promise<void> {
    this.dropRemovedMachines();
    const grants = this.pendingGrants.splice(0);
    for (const grant of grants) await this.applyGrant(grant);
    if (grants.length > 0) await this.persistGrantCursor();
    for (const threadId of new Set([...this.blockedThreads, ...this.skippedFrom.keys()])) await this.rereadThread(threadId);
    for (const threadId of this.keyrings.keys()) {
      if (this.isWriterRemoved(threadId)) await this.followThread(threadId);
    }
    await this.retryDeferredMeta();
  }

  /** Reads a thread again from the first record that did not open. */
  private async rereadThread(threadId: ThreadId): Promise<void> {
    const from = this.skippedFrom.get(threadId);
    if (from) {
      this.skippedFrom.delete(threadId);
      this.threadHeads.set(threadId, from);
    }
    await this.followThread(threadId);
  }

  private isWriterRemoved(threadId: ThreadId): boolean {
    const writer = this.keyrings.get(threadId)?.writer;
    return writer !== undefined && this.list.get(writer)?.revokedSeq !== undefined;
  }

  /**
   * A removed machine's key counts as stolen, so its signature alone proves nothing. The signed removal names the last
   * record of each thread that is still valid: read up to there, then check the whole chain at once.
   */
  private async followRemovedWriter(threadId: ThreadId): Promise<void> {
    this.snapshotStarts.delete(threadId);
    this.markRemovedMachine(threadId);
    const cutoff = this.list.cutoff(this.keyrings.get(threadId)!.writer!, threadId);
    // Without a cutoff nothing more can be verified. What this device verified before the removal stays.
    if (!cutoff || this.removedWriterReads.has(threadId)) return;
    const { cursor, unread } = this.headOf(threadId);
    if (!unread && compareReadPosition({ epoch: cursor.epoch, seq: cursor.lastAppliedSeq }, cutoff) >= 0) return;
    const from = this.isNewThread(threadId)
      ? { epoch: cutoff.epoch, seq: 0, headHash: genesisHash() }
      : unread
        ? { epoch: 0, seq: 0, headHash: genesisHash() }
        : { epoch: cursor.epoch, seq: cursor.lastAppliedSeq, headHash: cursor.headHash };
    this.startRemovedWriterRead(threadId, from);
  }

  private startRemovedWriterRead(threadId: ThreadId, from: RemovedWriterRead["from"]): void {
    this.removedWriterReads.set(threadId, { from, raws: [] });
    this.subscriptions.subscribe({ v: 0, t: "sub", thread: threadId, epoch: from.epoch, after: from.seq });
  }

  private async finishRemovedWriterRead(threadId: ThreadId): Promise<void> {
    const read = this.removedWriterReads.get(threadId);
    const keyring = this.keyrings.get(threadId);
    if (!read || !keyring) return;
    this.removedWriterReads.delete(threadId);
    const { from, raws } = read;
    let history: OpenedRecord[] = [];
    let complete = true;
    try {
      if (from.seq > 0 && raws.length > 0 && raws[0]!.prev !== b64u(from.headHash)) {
        throw new ProtocolError("chain_break", "history does not follow the applied head");
      }
      let start = 0;
      while (!history.length) {
        try {
          history = openThreadHistory(raws.slice(start), { list: this.list, keyring });
          if (!history.length) throw new ProtocolError("unanchored", "the relay does not have the history up to the cutoff");
        } catch (err) {
          // A key of an early epoch may never have reached this device. Any later range that ends at the cutoff is
          // just as verified.
          const next = raws.findIndex((raw, i) => i > start && raw.epoch !== raws[start]!.epoch);
          if (!(err instanceof ProtocolError) || err.code !== "missing_key" || next < 0) throw err;
          start = next;
          complete = false;
        }
      }
    } catch {
      if (from.seq > 0 || from.epoch > 0) this.startRemovedWriterRead(threadId, { epoch: 0, seq: 0, headHash: genesisHash() });
      return;
    }
    if (from.seq === 0 && from.epoch > 0) {
      this.readSnapshot(threadId, history[0]!, async content => {
        if (this.deletedThreads.has(threadId)) return;
        if (!content) return this.startRemovedWriterRead(threadId, { epoch: 0, seq: 0, headHash: genesisHash() });
        await this.applySnapshot(threadId, history[0]!, content);
        await this.applyRemovedHistory(threadId, history.slice(1));
      });
      return;
    }
    if (!complete) {
      this.skippedFrom.set(threadId, { cursor: new ThreadCursor(0, 0, genesisHash()), frameKey: null });
    }
    await this.applyRemovedHistory(threadId, history);
  }

  private async applyRemovedHistory(threadId: ThreadId, history: readonly OpenedRecord[]): Promise<void> {
    for (const opened of history) await this.applyOpenedRecord(threadId, opened);
    const last = history.at(-1);
    if (last) {
      this.threadHeads.set(threadId, {
        cursor: new ThreadCursor(last.envelope.epoch, last.envelope.seq, last.hash),
        frameKey: last.envelope.key,
      });
    }
    this.markRemovedMachine(threadId);
  }

  private markRemovedMachine(threadId: ThreadId): void {
    const snap = this.threadsMap.get(threadId);
    if (!snap) return;
    snap.summary.location.machineRemoved = true;
    if (snap.summary.location.machineName === UNNAMED_MACHINE) {
      snap.summary.location.machineName = "已移除的机器";
    }
    // Nobody is left to answer an approval or a question.
    snap.summary.waiting = [];
    this.syncThreadStatus(threadId, snap);
    this.threadChanged(threadId);
  }

  private async handleDeletionPage(msg: Record<string, unknown>): Promise<void> {
    const replay = this.deletionReplay;
    if (!replay) return;
    try {
      const page = parseThreadDeletionsPage(msg, replay);
      for (const entry of page.entries) verifyThreadDeleted(entry, { list: this.list, source: "authenticated_journal" });
      await this.dropDeletedThreads(page.entries.map(entry => entry.thread), page.next);
      replay.after = page.next;
      if (page.next < page.head) this.sendWire({ v: 0, t: "thread_deletions", ...replay });
    } catch {
      // Never delete on an entry that does not verify, and never move past it. The next connection asks again.
      this.deletionReplay = null;
    }
  }

  private async dropDeletedThreads(threadIds: readonly ThreadId[], cursor = this.deletionCursor): Promise<void> {
    const fresh = threadIds.filter(id => !this.deletedThreads.has(id));
    for (const id of fresh) this.deletedThreads.add(id);
    this.deletionCursor = cursor;
    // Stored before the data goes, so a crash in between cannot bring a thread back.
    await this.saveSetting(SETTING_DELETIONS, { after: cursor, threads: [...this.deletedThreads] });
    if (!fresh.length) return;
    for (const id of fresh) {
      this.subscriptions.forget(id);
      for (const state of [
        this.threadsMap, this.threadHeads, this.threadStreams, this.threadRuns, this.threadLatestPos,
        this.threadLatestIncomingPos, this.threadMetaStates, this.threadMetaCursors, this.activeMetaSubs,
        this.incomingRecords, this.itemPositions, this.headerPositions, this.recordTitles, this.skippedFrom, this.deferredMeta,
        this.removedWriterReads, this.snapshotStarts, this.keyrings, this.verifiedThreadHeaders, this.blockedThreads, this.followedThreads,
        this.catchingUp,
      ]) state.delete(id);
      for (const [key, material] of this.openedKeyMaterials) {
        if (material.scope !== id) continue;
        material.secret.fill(0);
        this.openedKeyMaterials.delete(key);
      }
      await this.saveSetting(metaStateSettingKey(id), null);
      await this.saveSetting(metaCursorSettingKey(id), null);
    }
    const kept = this.verifiedGrantEnvelopes.filter(grant => !this.deletedThreads.has(String(grant.scope)));
    this.verifiedGrantEnvelopes.splice(0, this.verifiedGrantEnvelopes.length, ...kept);
    await this.saveSetting(SETTING_GRANTS_CACHE, kept);
    this.pendingOutboundMeta = this.pendingOutboundMeta.filter(entry => !this.deletedThreads.has(entry.threadId));
    await this.localStore.removeThreads(fresh).catch(() => {});
    await forgetDiffNotes(this.localStore, this.accountId, fresh).catch(() => {});
    await forgetDrafts(this.localStore, this.accountId, fresh).catch(() => {});
    for (const id of fresh) this.githubPreviews.retireThread(id);
    for (const threadId of fresh) this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  /** Held-back grants live in memory only, so the stored cursor must not pass them. */
  private async persistGrantCursor(): Promise<void> {
    if (this.pendingGrants.length > 0 || this.settingsFailed) return;
    await this.saveSetting(SETTING_GRANT_CURSOR, this.grantCursor);
  }

  private async applyGrant(msg: Record<string, unknown>): Promise<void> {
    if (!this.device || this.deletedThreads.has(String(msg.scope))) return;
    let material: CommittedKey;
    try {
      material = openGrant(msg, { list: this.list, reader: this.device });
      this.rememberOpenedKey(material);
      const ring = this.keyrings.get(material.scope) ?? new Keyring(material.scope);
      ring.add(material);
      this.keyrings.set(material.scope, ring);
    } catch (err) {
      if (isListBehind(err)) {
        this.pendingGrants.push(msg);
        const after = this.list.head?.seq ?? 0;
        if (this.devsRequestedForGrantAt !== after) {
          this.devsRequestedForGrantAt = after;
          this.lastDevsAfter = after;
          this.sendWire({ v: 0, t: "devs", account: this.accountId, after });
        }
      }
      // Any other unverified grant is ignored.
      return;
    }
    const sig = typeof msg.sig === "string" ? msg.sig : "";
    if (sig && !this.verifiedGrantEnvelopes.some(g => g.sig === sig)) {
      this.verifiedGrantEnvelopes.push(msg);
      await this.saveSetting(SETTING_GRANTS_CACHE, this.verifiedGrantEnvelopes);
    }
    if (material.scope === this.accountId && this.pendingDiscoveries.length > 0) {
      for (const disc of this.pendingDiscoveries.splice(0)) {
        await this.applyDiscovery(disc);
      }
    }
    if (material.scope.startsWith("thr_")) {
      const waiting = this.blockedThreads.has(material.scope) || this.skippedFrom.has(material.scope);
      if (waiting || !this.followedThreads.has(material.scope)) await this.rereadThread(material.scope);
      await this.retryDeferredMeta(material.scope);
    }
  }

  private async applyDiscovery(msg: Record<string, unknown>): Promise<void> {
    const accountKeys = this.keyrings.get(this.accountId);
    if (!accountKeys) {
      this.pendingDiscoveries.push(msg);
      return;
    }
    try {
      const opened = openDiscovery(msg, { list: this.list, accountKeys });
      const inv = opened.inventory;
      const runtimes = readRuntimeSummaries(inv.runtimes) ?? [];
      const projects = (readProjectSummaries(inv.projects) ?? []).map(p => ({
        id: p.id,
        name: p.name,
        path: "",
        ...(p.remote ? { remote: p.remote } : {}),
        ...(p.dirty !== undefined ? { dirty: p.dirty } : {}),
      }));
      const rawDisabled = inv.machineSettings?.runtimePreferences?.disabled ?? inv.runtimePreferences?.disabled;
      const disabledRuntimes = rawDisabled?.filter((id): id is (typeof RUNTIME_IDS)[number] =>
        (RUNTIME_IDS as readonly string[]).includes(id),
      );
      const permissionCaps: Partial<Record<RuntimeId, PermissionMode>> = {};
      const invAny = inv as Record<string, unknown>;
      if (invAny.permissionCaps && typeof invAny.permissionCaps === "object") {
        for (const [rtKey, entry] of Object.entries(invAny.permissionCaps as Record<string, unknown>)) {
          if ((RUNTIME_IDS as readonly string[]).includes(rtKey) && entry && typeof entry === "object") {
            const capStr = (entry as Record<string, unknown>).cap;
            if (typeof capStr === "string") {
              permissionCaps[rtKey as RuntimeId] = normalizeLiveMode(capStr);
            }
          }
        }
      }
      const taskPolicyCap = (inv.machineSettings as Record<string, unknown> | undefined)?.taskPolicy;
      const policyCapStr = taskPolicyCap && typeof taskPolicyCap === "object"
        ? (taskPolicyCap as Record<string, unknown>).cap
        : undefined;
      const permissionCap: PermissionMode | undefined = typeof policyCapStr === "string"
        ? normalizeLiveMode(policyCapStr)
        : permissionCaps.claude ?? permissionCaps.codex;
      const usage = readUsageSummary(invAny.usage, inv.at);
      const discovered = readDiscoveredProjects(inv.discovered) ?? [];
      const machine: Machine = {
        id: opened.envelope.author,
        name: inv.name || "未命名机器",
        os: inv.os ?? "Linux",
        online: this.hasPresenceRoster ? this.onlineDevices.has(opened.envelope.author) : true,
        lastSeen: formatRelativeTime(inv.at),
        lastSeenAt: inv.at,
        ...(permissionCap ? { permissionCap } : {}),
        ...(Object.keys(permissionCaps).length > 0 ? { permissionCaps } : {}),
        runtimes,
        ...(disabledRuntimes ? { disabledRuntimes } : {}),
        ...(usage ? { usage } : {}),
        ...readMachineReport(invAny),
        projects,
        supportsWorktree: true,
        ...(inv.scratchThreads ? { supportsScratch: true } : {}),
        ...(inv.projectChat ? { supportsProjectChat: true } : {}),
        ...(inv.projectContext ? { supportsProjectContext: true } : {}),
        ...(inv.projectContextEdits ? { supportsContextEdits: true } : {}),
        ...(inv.threadBrief ? { supportsThreadBrief: true } : {}),
        ...(inv.pauseActions ? { supportsPauseActions: true } : {}),
        ...(inv.projectTickets ? { supportsProjectTickets: true } : {}),
        ...(inv.threadLinks ? { supportsThreadLinks: true } : {}),
        ...(inv.workspaceChanges ? { supportsWorkspaceChanges: true } : {}),
        ...(inv.projectFolders ? { supportsProjectFolders: true } : {}),
        ...(inv.projectClone ? { supportsProjectClone: true } : {}),
        ...(inv.threadMove === true && this.list.get(opened.envelope.author)?.role === "machine" ? { supportsThreadMove: true } : {}),
        ...(inv.prCheckoutRefusalDetails === true ? { supportsCheckoutDetails: true } : {}),
        ...(discovered.length > 0 ? { discovered } : {}),
      };
      const previousName = this.machinesMap.get(machine.id)?.name ?? UNNAMED_MACHINE;
      this.machinesMap.set(machine.id, machine);
      this.emit({ type: "machines" });
      if (machine.name !== previousName) this.renameMachineInThreads(machine.id, previousName, machine.name);
      if (machine.online && this.devsSynced) {
        this.scheduleMachineAutomationHydration(machine.id);
      }
    } catch {
      // Ignore unverified discovery records.
    }
  }

  private renameMachineInThreads(machineId: MachineId, previous: string, next: string): void {
    this.nameApprovals();
    let changed = false;
    for (const [threadId, snap] of this.threadsMap) {
      for (const item of snap.items) {
        if (item.kind === "subtask" && item.machineId === machineId && item.machine === previous) item.machine = next;
      }
      if (snap.summary.location.machineId !== machineId) continue;
      snap.summary.location.machineName = next;
      for (const item of snap.items) {
        if (item.kind === "approval" && item.who === previous) item.who = next;
        else if ("machine" in item && item.machine === previous) item.machine = next;
      }
      changed = true;
      this.emit({ type: "thread", threadId });
    }
    if (changed) this.emit({ type: "threads" });
  }

  /**
   * Hands the account's keys to a device that signed in to it (§11.8.1). Nobody is asked: the account
   * service announced the sign-in, and the key exchange is bound to that announcement.
   */
  private async answerSignIn(rvB64: string, joinerDeviceId: string, role: "client" | "machine", expiresAt: number): Promise<void> {
    const sponsorDevice = this.device;
    const lifetime = expiresAt - Date.now();
    // The clocks of two devices may differ by a minute.
    if (!sponsorDevice || this.closed || lifetime <= 0 || lifetime > PAIR_TTL_MS + 60_000) return;
    let rvBytes: Uint8Array;
    try {
      rvBytes = fromB64u(rvB64);
      if (rvBytes.length !== 16) return;
    } catch {
      return;
    }

    const hourAgo = Date.now() - 3_600_000;
    while (this.handovers.length > 0 && this.handovers[0]! <= hourAgo) this.handovers.shift();
    if (this.handovers.length >= HANDOVERS_PER_HOUR) return;
    this.handovers.push(Date.now());

    const controller = new AbortController();
    this.activeSponsorControllers.add(controller);
    const remainingMs = Math.max(1_000, Math.min(PAIR_TTL_MS, expiresAt - Date.now()));
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(remainingMs)]);
    const rendezvous = new WebSocketRendezvous(this.socketUrl, this.openSocket);

    const acctClient = new WebAccountClient({
      relayUrl: this.socketUrl,
      allowInsecureLoopback: this.allowInsecureLoopback,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      openSocket: this.openSocket,
    });
    let provSocket: Awaited<ReturnType<WebAccountClient["openDeviceProvisioningSocket"]>> | null = null;
    const freshKeyMaterials: CommittedKey[] = [];
    const getProvSocket = async (abortSignal: AbortSignal) => {
      if (!provSocket) {
        provSocket = await acctClient.openDeviceProvisioningSocket(this.accountId, sponsorDevice, abortSignal);
      }
      return provSocket;
    };
    const closeProvSocket = () => {
      provSocket?.close();
      provSocket = null;
    };

    let link: Awaited<ReturnType<WebSocketRendezvous["join"]>> | null = null;
    try {
      const workingList = this.list.clone();

      // Pre-refresh our list and grant key set BEFORE joining the rendezvous room so we never
      // burn an invitation if key fetch fails and the joiner never waits during the handshake.
      const sock = await getProvSocket(signal);
      const { entries: latestEntries } = await sock.devices();
      for (const entry of latestEntries) {
        try {
          workingList.appendFromRelay(entry);
        } catch {
          // Ignore already-applied entries.
        }
      }
      // The account removed it, and a removed id never comes back.
      if (workingList.get(joinerDeviceId)?.revokedSeq !== undefined) return;
      const rawGrants = await sock.grants();
      for (const rawGrant of rawGrants) {
        try {
          const mat = openGrant(rawGrant, { list: workingList, reader: sponsorDevice });
          this.rememberOpenedKey(mat);
          freshKeyMaterials.push(mat);
        } catch {
          // Ignore unrelated or unverified grants.
        }
      }

      link = await rendezvous.join(rvB64, signal, { proto: 1 });

      await runPairSponsor({
        mode: {
          kind: "sas",
          relay: this.socketUrl,
          rv: rvBytes,
          account: this.accountId,
          joiner: joinerDeviceId,
          role,
          expiresAt,
        },
        link,
        signal,
        list: workingList,
        device: sponsorDevice,
        claimInvitation: id => {
          if (this.claimedSponsorInvitations.has(id)) return false;
          this.claimedSponsorInvitations.add(id);
          return true;
        },
        keys: () => [...this.openedKeyMaterials.values()],
        fetchList: async (_acc, abortSig) => {
          const s = await getProvSocket(abortSig);
          const { entries } = await s.devices();
          return entries;
        },
        append: async (entry, abortSig) => {
          const s = await getProvSocket(abortSig);
          await s.append(entry);
        },
        grant: async (envelope, abortSig) => {
          const s = await getProvSocket(abortSig);
          await s.grant(envelope);
        },
        grants: async (envelopes, abortSig) => {
          const s = await getProvSocket(abortSig);
          await s.grantAll(envelopes);
        },
        compareSas: () => true,
        confirm: () => true,
        persistList: () => this.adoptDeviceEntries(workingList.entries),
      });
    } catch {
      // The joining device tells its person how it goes, and asks again.
    } finally {
      for (const m of freshKeyMaterials) m.secret.fill(0);
      closeProvSocket();
      link?.close();
      this.activeSponsorControllers.delete(controller);
    }
  }

  /**
   * Requests fresh device list + machine discovery snapshots from the relay so newly paired
   * or reconnected machines reflect their live online/runtime status immediately.
   */
  async refreshMachines(): Promise<void> {
    if (this.closed || !this.online) {
      throw new ProtocolError("disconnected", "未连接中继，暂无法刷新机器列表");
    }
    const after = this.list.head?.seq ?? 0;
    this.lastDevsAfter = after;
    this.sendWire({ v: 0, t: "devs", account: this.accountId, after });
    this.lastDiscsAfter = "";
    this.sendWire({ v: 0, t: "discs", account: this.accountId });
  }

  /**
   * Restores the original `origin/main` `sponsor_invite` machine pairing flow:
   * opens a single-use 5-minute rendezvous room (`locator = b64u(rv)`), returns the direct
   * `bosun join --invite <locator> --relay '<origin>'` command, burns/revokes the room on
   * `close()` or regeneration, and enforces E2EE CPace + 6-digit SAS + explicit machine
   * fingerprint approval before appending the machine to `DeviceList` and granting account keys.
   */
  async inviteMachine(signal?: AbortSignal): Promise<MachineInviteHandle> {
    if (this.closed || !this.device) {
      throw new ProtocolError("disconnected", "当前未登录有效客户端设备，无法生成机器配对邀请");
    }
    const sponsorDevice = this.device;
    this.list.requireOpen();
    this.list.requireActive(sponsorDevice.device, "client");

    const lifetime = new AbortController();
    this.activeSponsorControllers.add(lifetime);
    const deadline = Date.now() + PAIR_TTL_MS;
    const active = signal
      ? AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(PAIR_TTL_MS)])
      : AbortSignal.any([lifetime.signal, AbortSignal.timeout(PAIR_TTL_MS)]);

    const rendezvous = new WebSocketRendezvous(this.socketUrl, this.openSocket);
    let rv: Uint8Array;
    let locator: string;
    let link: RendezvousLink;
    try {
      for (;;) {
        active.throwIfAborted();
        rv = crypto.getRandomValues(new Uint8Array(16));
        locator = b64u(rv);
        try {
          link = await rendezvous.open(locator, active);
          break;
        } catch (err) {
          if (!(err instanceof ProtocolError) || err.code !== "rv_busy") throw err;
        }
      }
    } catch (err) {
      this.activeSponsorControllers.delete(lifetime);
      lifetime.abort();
      throw err;
    }

    const expiresAt = Math.min(deadline, link.expiresAt);
    const command = machineInviteCommand(locator, this.socketUrl);
    const relayOrigin = new URL(this.socketUrl).origin;
    if (!command) {
      this.activeSponsorControllers.delete(lifetime);
      lifetime.abort();
      link.close();
      throw new ProtocolError("invalid_relay", "当前服务器地址格式不支持生成机器配对命令");
    }

    let closed = false;
    let completed = false;
    let comparisonStarted = false;
    const cleanupResources = () => {
      this.activeSponsorControllers.delete(lifetime);
      link.close();
    };
    const close = () => {
      if (closed) return;
      closed = true;
      cleanupResources();
      if (!completed) {
        lifetime.abort();
      }
    };

    const makePrompt = <T,>() => {
      let resolveReady!: (value: T) => void;
      let resolveDecision!: (value: boolean) => void;
      const ready = new Promise<T>(res => {
        resolveReady = res;
      });
      const decision = new Promise<boolean>(res => {
        resolveDecision = res;
      });
      let decided = false;
      return {
        ready,
        ask(value: T, abortSig: AbortSignal): Promise<boolean> {
          abortSig.throwIfAborted();
          resolveReady(value);
          return waitForPair(decision, abortSig);
        },
        decide(ok: boolean): void {
          if (decided) throw new ProtocolError("invalid", "配对确认已提交");
          decided = true;
          resolveDecision(ok);
        },
      };
    };

    const receivePrompt = <T,>(ready: Promise<T>, done: Promise<unknown>, abortSig: AbortSignal): Promise<T> =>
      waitForPair(
        Promise.race([
          ready,
          done.then(() => {
            throw new ProtocolError("failed", "机器配对意外提前结束");
          }),
        ]),
        abortSig,
      );

    return {
      locator,
      command,
      relayOrigin,
      expiresAt,
      close,
      compare: async (abort?: AbortSignal): Promise<MachineInviteSasPrompt> => {
        const waiting = abort ? AbortSignal.any([abort, active]) : active;
        waiting.throwIfAborted();
        if (comparisonStarted) {
          throw new ProtocolError("invalid", "该机器邀请已进入验证阶段");
        }
        comparisonStarted = true;

        const comparison = makePrompt<string>();
        const request = makePrompt<PairRequest>();
        const acctClient = new WebAccountClient({
          relayUrl: this.socketUrl,
          allowInsecureLoopback: this.allowInsecureLoopback,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          openSocket: this.openSocket,
        });
        let provSocket: Awaited<ReturnType<WebAccountClient["openDeviceProvisioningSocket"]>> | null = null;
        const freshKeyMaterials: CommittedKey[] = [];
        const getProvSocket = async (abortSig: AbortSignal) => {
          if (!provSocket) {
            provSocket = await acctClient.openDeviceProvisioningSocket(this.accountId, sponsorDevice, abortSig);
          }
          return provSocket;
        };
        const closeProvSocket = () => {
          provSocket?.close();
          provSocket = null;
        };

        const done = (async () => {
          try {
            await link.waitForPeer(waiting);
            const workingList = this.list.clone();
            const sock = await getProvSocket(waiting);
            const { entries: latestEntries } = await sock.devices();
            for (const entry of latestEntries) {
              try {
                workingList.appendFromRelay(entry);
              } catch {
                // Ignore already-applied entries.
              }
            }
            const rawGrants = await sock.grants();
            for (const rawGrant of rawGrants) {
              try {
                const mat = openGrant(rawGrant, { list: workingList, reader: sponsorDevice });
                this.rememberOpenedKey(mat);
                freshKeyMaterials.push(mat);
              } catch {
                // Ignore unrelated or unverified grants.
              }
            }

            await runPairSponsor({
              mode: { kind: "sponsor_invite", relay: this.socketUrl, rv, expiresAt },
              link,
              signal: waiting,
              list: workingList,
              device: sponsorDevice,
              claimInvitation: id => {
                if (this.claimedSponsorInvitations.has(id)) return false;
                this.claimedSponsorInvitations.add(id);
                return true;
              },
              keys: () => [...this.openedKeyMaterials.values()],
              fetchList: async (_acc, abortSig) => {
                const s = await getProvSocket(abortSig);
                const { entries } = await s.devices();
                return entries;
              },
              append: async (entry, abortSig) => {
                const s = await getProvSocket(abortSig);
                await s.append(entry);
              },
              grant: async (envelope, abortSig) => {
                const s = await getProvSocket(abortSig);
                await s.grant(envelope);
              },
              compareSas: (digits, abortSig) => comparison.ask(digits, abortSig),
              confirm: (incoming, abortSig) => {
                if (incoming.role !== "machine") {
                  throw new ProtocolError("wrong_role", "此配对邀请仅允许加入机器设备");
                }
                return request.ask(incoming, abortSig);
              },
              persistList: () => {
                for (const entry of workingList.entries) {
                  try {
                    this.list.appendFromRelay(entry);
                  } catch {
                    // Already present.
                  }
                }
                void this.saveSetting(SETTING_DEVS_CACHE, [...this.list.entries]);
                this.emit({ type: "devices" });
              },
            });
          } catch (err) {
            if (Date.now() >= expiresAt) {
              throw new ProtocolError("expired", "配对邀请已过期，请重新生成");
            }
            throw err;
          } finally {
            completed = true;
            for (const m of freshKeyMaterials) m.secret.fill(0);
            closeProvSocket();
            cleanupResources();
          }
        })();
        // Prevent unhandled rejection if caller closes before awaiting `done`.
        done.catch(() => {});

        try {
          const sas = await receivePrompt(comparison.ready, done, waiting);
          if (!/^\d{6}$/.test(sas)) {
            throw new ProtocolError("failed", "配对验证码格式无效");
          }
          return {
            sas,
            expiresAt,
            close,
            confirm: async (matches: boolean, decisionSignal?: AbortSignal): Promise<MachineInviteCandidate | null> => {
              const stepSig = decisionSignal ? AbortSignal.any([decisionSignal, active]) : active;
              stepSig.throwIfAborted();
              const onAbort = () => close();
              stepSig.addEventListener("abort", onAbort, { once: true });
              try {
                comparison.decide(matches);
                if (!matches) {
                  try {
                    await waitForPair(done, stepSig);
                  } catch (err) {
                    if (!(err instanceof ProtocolError) || err.code !== "declined") throw err;
                  }
                  return null;
                }
                const machine = await receivePrompt(request.ready, done, stepSig);
                return {
                  device: machine.device,
                  name: machine.name,
                  platform: machine.platform,
                  role: "machine",
                  expiresAt,
                  close,
                  confirm: async (confirmSig?: AbortSignal) => {
                    const finalSig = confirmSig ? AbortSignal.any([confirmSig, active]) : active;
                    finalSig.throwIfAborted();
                    const cancelFinal = () => close();
                    finalSig.addEventListener("abort", cancelFinal, { once: true });
                    try {
                      request.decide(true);
                      await waitForPair(done, finalSig);
                      // Refresh devices + discoveries on the live relay so the paired machine shows online promptly.
                      void this.refreshMachines().catch(() => {});
                      return { device: machine.device, name: machine.name, platform: machine.platform };
                    } finally {
                      finalSig.removeEventListener("abort", cancelFinal);
                    }
                  },
                  decline: async (declineSig?: AbortSignal) => {
                    const finalSig = declineSig ? AbortSignal.any([declineSig, active]) : active;
                    finalSig.throwIfAborted();
                    const cancelFinal = () => close();
                    finalSig.addEventListener("abort", cancelFinal, { once: true });
                    try {
                      request.decide(false);
                      try {
                        await waitForPair(done, finalSig);
                      } catch (err) {
                        if (!(err instanceof ProtocolError) || err.code !== "declined") throw err;
                      }
                    } finally {
                      finalSig.removeEventListener("abort", cancelFinal);
                    }
                  },
                };
              } finally {
                stepSig.removeEventListener("abort", onAbort);
              }
            },
          };
        } catch (err) {
          close();
          throw err;
        }
      },
    };
  }

  async followThread(threadId: ThreadId): Promise<void> {
    if (this.deletedThreads.has(threadId)) return;
    this.followedThreads.add(threadId);
    this.blockedThreads.delete(threadId);
    if (this.isWriterRemoved(threadId)) return this.followRemovedWriter(threadId);
    this.catchingUp.add(threadId);
    if (this.isNewThread(threadId) && !this.snapshotStarts.has(threadId)) this.snapshotStarts.set(threadId, {});
    const start = this.snapshotStarts.get(threadId);
    const { epoch, lastAppliedSeq } = this.headOf(threadId).cursor;
    // Without a position the relay starts at the latest epoch.
    const position = !start ? { epoch, after: lastAppliedSeq } : start.epoch === undefined ? {} : { epoch: start.epoch, after: 0 };
    if (this.metaResumeSupported) {
      let cursor = this.threadMetaCursors.get(threadId);
      if (!cursor) {
        const stored = await this.localStore.getSetting(this.accountId, metaCursorSettingKey(threadId));
        if (stored) {
          try {
            cursor = parseMetaStreamCursor(stored);
          } catch {
            cursor = { ...EMPTY_META_CURSOR };
          }
        } else {
          cursor = { ...EMPTY_META_CURSOR };
        }
        this.threadMetaCursors.set(threadId, cursor);
      }
      const id = b64u(crypto.getRandomValues(new Uint8Array(16)));
      this.activeMetaSubs.set(threadId, { id, live: false, cursor: { ...cursor } });
      this.subscriptions.subscribe({
        v: 0,
        t: "sub",
        thread: threadId,
        ...position,
        metaResume: { id, after: cursor, reject: true },
      });
    } else {
      this.subscriptions.subscribe({ v: 0, t: "sub", thread: threadId, ...position, meta: true });
    }
    const existingSnap = this.threadsMap.get(threadId);
    if (existingSnap && this.syncThreadStatus(threadId, existingSnap)) {
      this.threadChanged(threadId);
    }
  }

  /** Whether this device has shown or read nothing of the thread yet. */
  private isNewThread(threadId: ThreadId): boolean {
    const { cursor, unread } = this.headOf(threadId);
    return !this.threadsMap.has(threadId) && !this.skippedFrom.has(threadId) && !unread && cursor.epoch === 0 && cursor.lastAppliedSeq === 0;
  }

  private headOf(threadId: ThreadId): ThreadHead {
    let head = this.threadHeads.get(threadId);
    if (!head) {
      head = { cursor: new ThreadCursor(0, 0, genesisHash()), frameKey: null };
      this.threadHeads.set(threadId, head);
    }
    return head;
  }

  private streamStateOf(threadId: ThreadId): ThreadStreamState {
    let st = this.threadStreams.get(threadId);
    if (!st) {
      st = { assistant: null, reasoning: null, finalizedItems: new Set() };
      this.threadStreams.set(threadId, st);
    }
    return st;
  }

  private runStateOf(threadId: ThreadId): ThreadRunState {
    let rs = this.threadRuns.get(threadId);
    if (!rs) {
      rs = { runs: new Map(), latestRunId: null, latestRunPos: null, untrackedStreaming: false, runtimes: new Map(), itemRuns: new Map() };
      this.threadRuns.set(threadId, rs);
    }
    return rs;
  }

  private observeRunRecord(threadId: ThreadId, runId: string, status: string, pos: ReadPosition, starting: boolean): void {
    const rs = this.runStateOf(threadId);
    const prev = rs.runs.get(runId);
    if (!prev || compareReadPosition(pos, prev.pos) >= 0) {
      rs.runs.set(runId, { status, pos, starting });
    }
    if (!rs.latestRunPos || compareReadPosition(pos, rs.latestRunPos) >= 0) {
      rs.latestRunId = runId;
      rs.latestRunPos = pos;
    }
    rs.untrackedStreaming = false;
  }

  private computeThreadRunning(threadId: ThreadId): boolean {
    if (this.state !== "connected" || !this.socket) return false;
    const rs = this.threadRuns.get(threadId);
    if (!rs) return false;
    // A run on a machine that can't be reached may have ended. Nobody can tell, so it does not count as running.
    const writer = this.threadsMap.get(threadId)?.summary.location.machineId;
    if (writer && this.hasPresenceRoster && !this.onlineDevices.has(writer)) return false;
    if (rs.latestRunId !== null) {
      return isActiveRunStatus(rs.runs.get(rs.latestRunId)?.status);
    }
    return rs.untrackedStreaming;
  }

  private syncThreadStatus(threadId: ThreadId, snap: ThreadSnapshot): boolean {
    // Records on their way tell of runs that ended long ago, so the thread keeps its state until the last one is here.
    const nextRunning = !snap.summary.location.machineRemoved
      && (this.catchingUp.has(threadId) ? snap.summary.running : this.computeThreadRunning(threadId));
    const nextBadge: ThreadBadge = snap.summary.waiting.length > 0
      ? "waiting_approval"
      : nextRunning
        ? "running"
        : snap.summary.unread > 0
          ? "new_result"
          : null;
    const run = this.threadRuns.get(threadId);
    const nextStarting = nextRunning && Boolean(run?.latestRunId && run.runs.get(run.latestRunId)?.starting);
    const changed = snap.summary.running !== nextRunning || snap.summary.badge !== nextBadge
      || Boolean(snap.summary.starting) !== nextStarting;
    if (nextStarting) snap.summary.starting = true;
    else delete snap.summary.starting;
    snap.summary.running = nextRunning;
    snap.summary.badge = nextBadge;
    return changed;
  }

  private recomputeThreadFiles(snap: ThreadSnapshot): void {
    const { fileDiffs, changedFiles } = collectAuthoritativeFileDiffs(snap.items, {
      ...(snap.summary.location.path ? { projectPath: snap.summary.location.path } : {}),
    });
    if (fileDiffs.length > 0) snap.fileDiffs = fileDiffs;
    else delete snap.fileDiffs;
    if (changedFiles.length > 0) snap.changedFiles = changedFiles;
    else delete snap.changedFiles;
  }

  private recordPositionSeen(threadId: ThreadId, at: ReadPosition, body: RecordBody): void {
    const inSnapshot = isSnapshotPosition(at);
    const pos = { epoch: at.epoch, seq: Math.ceil(at.seq) };
    const prev = this.threadLatestPos.get(threadId);
    if (!prev || compareReadPosition(pos, prev) > 0) {
      this.threadLatestPos.set(threadId, pos);
    }
    if (isIncomingUnreadRecord(body)) {
      const prevIn = this.threadLatestIncomingPos.get(threadId);
      const order = prevIn ? compareReadPosition(pos, prevIn) : 1;
      if (order > 0 || (order === 0 && body.ts > (prevIn?.ts ?? Infinity))) {
        this.threadLatestIncomingPos.set(threadId, { ...pos, ...(inSnapshot ? { ts: body.ts } : {}) });
      }
    }
  }

  /** Sends the newest choice with its clock, so that the old machine picks the same one as every client. */
  private moveCommit(thread: ThreadId): ThreadMoveCommand {
    const movedTo = this.threadMetaStates.get(thread)?.movedTo;
    if (typeof movedTo?.value !== "string") throw new ProtocolError("invalid", "没有找到接续它的线程。");
    return { op: "thread_move", thread, to: movedTo.value, phase: "commit", hlc: movedTo.hlc };
  }

  private applyMetaStateToSummary(threadId: ThreadId, snap: ThreadSnapshot): void {
    const ms = this.threadMetaStates.get(threadId);
    if (ms) {
      if (ms.pinned && typeof ms.pinned.value === "boolean") {
        snap.summary.pinned = ms.pinned.value;
      }
      if (ms.archived && typeof ms.archived.value === "boolean") {
        snap.summary.archived = ms.archived.value;
      }
    }
    const metaTitle = ms?.title?.value;
    const title = typeof metaTitle === "string" && metaTitle.trim() ? metaTitle : this.recordTitles.get(threadId);
    if (title) snap.summary.title = title;
    const movedTo = ms?.movedTo?.value;
    if (typeof movedTo === "string") snap.summary.movedTo = movedTo;
    else delete snap.summary.movedTo;
    applyTaskMeta(snap.summary, ms);
    this.applyContextEditsMeta(snap.summary, ms);
    const readUpTo = ms?.readUpTo?.value as ReadPosition | undefined;
    const latestIn = this.threadLatestIncomingPos.get(threadId);
    if (latestIn) {
      // For an item from a snapshot, a mark set after it was written counts too.
      const seen = readUpTo && (compareReadPosition(latestIn, readUpTo) <= 0 || (ms?.readUpTo?.hlc.wall ?? 0) >= (latestIn.ts ?? Infinity));
      snap.summary.unread = seen ? 0 : 1;
    } else if (readUpTo) {
      snap.summary.unread = 0;
    }
  }

  private applyContextEditsMeta(summary: ThreadSummary, meta: MetaState | undefined): void {
    const edits = Object.entries(meta ?? {}).flatMap(([field, entry]) => {
      // What a removed device wrote no longer counts.
      if (!field.startsWith("contextEdits:") || !entry?.value || this.list.get(entry.hlc.dev)?.revokedSeq !== undefined) return [];
      return entry.value as ContextEdit[];
    });
    if (edits.length > 0) summary.contextEdits = edits;
    else delete summary.contextEdits;
  }

  private async publishContextEdits(chatId: ThreadId, edits: ContextEdit[] | null): Promise<void> {
    if (!this.device || !this.hlcClock) throw new ProtocolError("not_ready", "设备密钥尚未就绪");
    await this.applyAndPublishMeta(chatId, { field: `contextEdits:${this.device.device}`, value: edits, hlc: this.hlcClock.tick() });
  }

  private async persistThreadFlags(threadId: ThreadId, snap: ThreadSnapshot): Promise<void> {
    const row = {
      id: threadId,
      machineId: snap.summary.location.machineId,
      projectId: snap.summary.location.projectId ?? null,
      header: { title: snap.summary.title },
      unread: snap.summary.unread,
      pinned: Boolean(snap.summary.pinned),
      archived: Boolean(snap.summary.archived),
    };
    // Most records change none of this.
    const flags = JSON.stringify(row);
    if (this.storedFlags.get(threadId) === flags) return;
    this.storedFlags.set(threadId, flags);
    await this.persistProjection(threadId, { threads: [row] });
  }

  private async persistPendingMeta(): Promise<void> {
    const serializable = this.pendingOutboundMeta.map(({ threadId, update }) => ({ threadId, update }));
    await this.saveSetting(SETTING_PENDING_META, serializable);
  }

  private async handleIncomingMeta(threadId: ThreadId, raw: Record<string, unknown>, rawText: string): Promise<void> {
    const digest = metaEnvelopeDigest(new TextEncoder().encode(rawText));
    const sub = this.activeMetaSubs.get(threadId);
    if (sub) {
      sub.cursor = extendMetaCursor(this.accountId, threadId, sub.cursor, digest);
    }
    if (this.seenMetaDigests.has(digest)) {
      await this.handleMetaStored(digest);
      return;
    }
    if (!await this.admitMeta(threadId, digest, raw)) return;
    await this.handleMetaStored(digest);
  }

  /** Applies one metadata envelope, or keeps it for later. Returns whether it was applied. */
  private async admitMeta(threadId: ThreadId, digest: string, raw: Record<string, unknown>): Promise<boolean> {
    const keyring = this.keyrings.get(threadId);
    if (!keyring) return false;
    const headEpoch = Math.max(
      this.headOf(threadId).cursor.epoch,
      this.threadLatestPos.get(threadId)?.epoch ?? 0,
    );
    let update: MetaUpdate;
    try {
      const proof = authenticateThreadMeta(raw, { list: this.list, keyring });
      const opened = proof.open(headEpoch);
      if (opened === undefined) {
        this.deferMeta(threadId, digest, { raw, retryAt: null });
        return false;
      }
      if (opened === null || opened.hlc.dev !== proof.envelope.author) return false;
      update = opened;
    } catch (err) {
      // Unverified, unauthorized, or undecryptable meta is ignored.
      if (isListBehind(err)) this.deferMeta(threadId, digest, { raw, retryAt: null });
      return false;
    }
    if (update.hlc.wall > Date.now() + META_FUTURE_MS) {
      this.deferMeta(threadId, digest, { raw, retryAt: update.hlc.wall - META_FUTURE_MS });
      return false;
    }
    this.seenMetaDigests.add(digest);
    this.hlcClock?.observe(update.hlc);
    const next = mergeMeta(this.threadMetaStates.get(threadId) ?? {}, update);
    this.threadMetaStates.set(threadId, next);
    const snap = this.threadsMap.get(threadId);
    if (snap) {
      this.applyMetaStateToSummary(threadId, snap);
      this.syncThreadStatus(threadId, snap);
      await this.persistThreadFlags(threadId, snap);
      this.threadChanged(threadId);
    }
    await this.saveSetting(metaStateSettingKey(threadId), next);
    return true;
  }

  private deferMeta(threadId: ThreadId, digest: string, entry: DeferredMeta): void {
    const deferred = this.deferredMeta.get(threadId) ?? new Map<string, DeferredMeta>();
    deferred.set(digest, entry);
    this.deferredMeta.set(threadId, deferred);
    this.scheduleDeferredMeta();
  }

  private scheduleDeferredMeta(): void {
    if (this.deferredMetaTimer) clearTimeout(this.deferredMetaTimer);
    this.deferredMetaTimer = null;
    if (this.closed) return;
    const due = [...this.deferredMeta.values()]
      .flatMap(entries => [...entries.values()])
      .flatMap(entry => (entry.retryAt === null ? [] : [entry.retryAt]));
    if (!due.length) return;
    // Timers cannot wait longer than about 24 days, and a wrong local clock may be corrected in the meantime.
    const delay = Math.min(60 * 60 * 1_000, Math.max(1_000, Math.min(...due) - Date.now()));
    this.deferredMetaTimer = setTimeout(() => {
      this.deferredMetaTimer = null;
      this.enqueueInbound(() => this.retryDeferredMeta());
    }, delay);
  }

  private async retryDeferredMeta(only?: ThreadId): Promise<void> {
    for (const [threadId, deferred] of [...this.deferredMeta]) {
      if (only !== undefined && threadId !== only) continue;
      this.deferredMeta.delete(threadId);
      for (const [digest, entry] of deferred) await this.admitMeta(threadId, digest, entry.raw);
      const cursor = this.threadMetaCursors.get(threadId);
      if (cursor) await this.persistMetaCursor(threadId, cursor);
    }
    this.scheduleDeferredMeta();
  }

  /** Deferred metadata lives in memory only, so the stored cursor must not pass it. */
  private async persistMetaCursor(threadId: ThreadId, cursor: MetaStreamCursor): Promise<void> {
    // A restart forgets metadata of a thread that is not stored yet.
    if (this.deferredMeta.has(threadId) || this.settingsFailed || !this.threadsMap.has(threadId)) return;
    await this.saveSetting(metaCursorSettingKey(threadId), cursor);
  }

  private async handleMetaPageEnd(threadId: ThreadId, msg: Record<string, unknown>): Promise<void> {
    const sub = this.activeMetaSubs.get(threadId);
    if (!sub || msg.id !== sub.id) return;
    try {
      const serverNext = parseMetaStreamCursor(msg.next);
      if (!equalMetaCursor(sub.cursor, serverNext)) {
        await this.resetMetaCursorAndResub(threadId);
        return;
      }
      this.threadMetaCursors.set(threadId, { ...sub.cursor });
      await this.persistMetaCursor(threadId, sub.cursor);
      // Relay rejects `meta_page_ack` once live (`server.ts:926`); only ack catch-up pages.
      if (!sub.live) {
        this.sendWire({ v: 0, t: "meta_page_ack", thread: threadId, id: sub.id, next: sub.cursor });
      }
    } catch {
      await this.resetMetaCursorAndResub(threadId);
    }
  }

  private async handleMetaLive(threadId: ThreadId, msg: Record<string, unknown>): Promise<void> {
    const sub = this.activeMetaSubs.get(threadId);
    if (!sub || msg.id !== sub.id) return;
    sub.live = true;
    this.threadMetaCursors.set(threadId, { ...sub.cursor });
    await this.persistMetaCursor(threadId, sub.cursor);
    await this.flushPendingMetaForThread(threadId);
  }

  private async handleMetaStored(digest: string): Promise<void> {
    const before = this.pendingOutboundMeta.length;
    this.pendingOutboundMeta = this.pendingOutboundMeta.filter(e => e.inFlightDigest !== digest);
    if (this.pendingOutboundMeta.length !== before) {
      await this.persistPendingMeta();
    }
  }

  private async handleMetaRejected(threadId: ThreadId, msg: Record<string, unknown>): Promise<void> {
    const reason = typeof msg.reason === "string" ? msg.reason : "";
    const digest = typeof msg.digest === "string" ? msg.digest : undefined;
    if (reason === "stale_key") {
      for (const entry of this.pendingOutboundMeta) {
        if (entry.threadId === threadId && (!digest || entry.inFlightDigest === digest)) {
          delete entry.inFlightDigest;
        }
      }
      await this.flushPendingMetaForThread(threadId);
    } else if (reason === "outcome_unknown") {
      await this.resetMetaCursorAndResub(threadId);
    } else if (digest) {
      await this.handleMetaStored(digest);
    }
  }

  private async resetMetaCursorAndResub(threadId: ThreadId): Promise<void> {
    const empty = { ...EMPTY_META_CURSOR };
    this.threadMetaCursors.set(threadId, empty);
    this.activeMetaSubs.delete(threadId);
    await this.saveSetting(metaCursorSettingKey(threadId), empty);
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      await this.followThread(threadId);
    }
  }

  private async flushPendingMetaForThread(threadId: ThreadId): Promise<void> {
    if (!this.device || !this.online) return;
    const keyring = this.keyrings.get(threadId);
    if (!keyring) return;
    try {
      this.list.requireOpen();
      this.list.requireActive(this.device.device, "client");
      if (keyring.writer) this.list.requireActive(keyring.writer, "machine");
    } catch {
      return;
    }
    const head = this.headOf(threadId);
    const appliedKeyId = head.frameKey ?? undefined;
    const headEpoch = Math.max(head.cursor.epoch, this.threadLatestPos.get(threadId)?.epoch ?? 0);
    const heldKey = (appliedKeyId ? keyring.get(appliedKeyId) : undefined)
      ?? keyring.frameKey(headEpoch)
      ?? keyring.current;
    if (!heldKey) return;

    for (const entry of this.pendingOutboundMeta) {
      if (entry.threadId !== threadId || entry.inFlightDigest) continue;
      const env = buildMeta({
        thread: threadId,
        key: { id: heldKey.key, key: heldKey.secret },
        author: { deviceId: this.device.device, signingSeed: this.device.sign.seed },
        update: entry.update,
      });
      const rawJson = JSON.stringify(env);
      const digest = metaEnvelopeDigest(new TextEncoder().encode(rawJson));
      if (this.sendRawWire(rawJson)) {
        entry.inFlightDigest = digest;
      }
    }
  }

  private async applyAndPublishMeta(threadId: ThreadId, update: MetaUpdate): Promise<void> {
    if (!this.device) throw new ProtocolError("not_ready", "设备密钥尚未就绪");
    this.list.requireOpen();
    this.list.requireActive(this.device.device, "client");
    const snap = this.threadsMap.get(threadId);
    if (!snap) throw new ProtocolError("unknown_thread", "未找到对应线程");

    const prev = this.threadMetaStates.get(threadId) ?? {};
    const next = mergeMeta(prev, update);
    this.threadMetaStates.set(threadId, next);
    this.applyMetaStateToSummary(threadId, snap);
    await this.saveSetting(metaStateSettingKey(threadId), next);
    await this.persistThreadFlags(threadId, snap);

    // Replace any older pending update for the same (threadId, field).
    this.pendingOutboundMeta = this.pendingOutboundMeta.filter(
      e => !(e.threadId === threadId && e.update.field === update.field),
    );
    this.pendingOutboundMeta.push({ threadId, update });
    await this.persistPendingMeta();

    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });

    const sub = this.activeMetaSubs.get(threadId);
    const canSendNow = !this.metaResumeSupported || Boolean(sub?.live);
    if (canSendNow) {
      await this.flushPendingMetaForThread(threadId);
    }
  }

  async markThreadRead(threadId: ThreadId): Promise<void> {
    const snap = this.threadsMap.get(threadId);
    if (!snap || !this.device || !this.hlcClock) return;
    const pos = this.threadLatestPos.get(threadId) ?? { epoch: 0, seq: 0 };
    const existingRead = this.threadMetaStates.get(threadId)?.readUpTo?.value as ReadPosition | undefined;
    if (existingRead && compareReadPosition(pos, existingRead) <= 0 && snap.summary.unread === 0) {
      return;
    }
    const update: MetaUpdate = { field: "readUpTo", value: pos, hlc: this.hlcClock.tick() };
    await this.applyAndPublishMeta(threadId, update);
  }

  async setThreadPinned(threadId: ThreadId, pinned: boolean): Promise<void> {
    if (!this.device || !this.hlcClock) throw new ProtocolError("not_ready", "设备密钥尚未就绪");
    const update: MetaUpdate = { field: "pinned", value: pinned, hlc: this.hlcClock.tick() };
    await this.applyAndPublishMeta(threadId, update);
  }

  async setThreadArchived(threadId: ThreadId, archived: boolean): Promise<void> {
    if (!this.device || !this.hlcClock) throw new ProtocolError("not_ready", "设备密钥尚未就绪");
    const update: MetaUpdate = { field: "archived", value: archived, hlc: this.hlcClock.tick() };
    await this.applyAndPublishMeta(threadId, update);
  }

  private async publishTaskMeta(threadId: ThreadId, body: TaskMetaBody): Promise<void> {
    if (!this.device || !this.hlcClock) throw new ProtocolError("not_ready", "设备密钥尚未就绪");
    await this.applyAndPublishMeta(threadId, { ...body, hlc: this.hlcClock.tick() } as MetaUpdate);
  }

  async setThreadTitle(threadId: ThreadId, title: string): Promise<void> {
    if (!this.device || !this.hlcClock) throw new ProtocolError("not_ready", "设备密钥尚未就绪");
    await this.applyAndPublishMeta(threadId, { field: "title", value: title, hlc: this.hlcClock.tick() });
  }

  async setThreadTicketKey(threadId: ThreadId, value: string | null): Promise<void> {
    await this.publishTaskMeta(threadId, { field: "ticket", value });
  }

  canDeleteThread(threadId: ThreadId): boolean {
    const machine = this.threadsMap.get(threadId)?.summary.location.machineId;
    return this.threadDeleteSupported && machine !== undefined && this.machinesMap.get(machine)?.supportsThreadDeletion === true;
  }

  async deleteThread(threadId: ThreadId): Promise<void> {
    const machine = this.writerOf(threadId);
    reachableMachine(this.machinesMap.get(machine));
    checkThreadDeleted(await this.directoryCommand(machine, threadDeleteCommand(threadId)), threadId);
  }

  async setThreadWorkStatus(threadId: ThreadId, value: WorkStatus | null): Promise<void> {
    await this.publishTaskMeta(threadId, { field: "workStatus", value });
  }

  async setThreadGroup(threadId: ThreadId, group: string | null): Promise<void> {
    await this.publishTaskMeta(threadId, { field: "group", value: group?.trim() || null });
  }

  async setTicketMark(chatId: ThreadId, ticketId: string, { done, group }: TicketMark): Promise<void> {
    await this.publishTaskMeta(chatId, { field: `ticketMark:${ticketId}`, value: { done, group: group?.trim() || null } });
  }

  async publishDraft(threadId: ThreadId, text: string | null): Promise<void> {
    if (!this.device) return;
    const value = draftValue(text);
    if (isPublished(this.threadsMap.get(threadId)?.summary, this.device.device, value)) return;
    await this.publishTaskMeta(threadId, { field: draftField(this.device.device), value });
  }

  /** Takes one reply to a file read. Every reply restarts the wait, so a large file does not time out on its way. */
  private acceptFileReply(id: string, envelope: CommandEnvelope, body: Record<string, unknown>): void {
    const waiter = this.pendingCommands.get(id);
    if (!waiter?.file) return;
    const settle = () => {
      this.pendingCommands.delete(id);
      clearTimeout(waiter.timer);
      waiter.file?.clear();
    };
    try {
      const result = waiter.file.accept(envelope, body);
      if (result === "drop") return;
      if (result === "staged") {
        waiter.timer.refresh?.();
        return;
      }
      settle();
      waiter.resolve({ file: result });
    } catch (err) {
      settle();
      waiter.reject(err instanceof ProtocolError ? new ProtocolError(err.code, rejectionText(err.code)) : (err as Error));
    }
  }

  private async handleIncomingCommand(body: Record<string, unknown>, envelope: CommandEnvelope): Promise<void> {
    if (typeof body.replyTo === "string" && this.pendingCommands.get(body.replyTo)?.file) {
      this.acceptFileReply(body.replyTo, envelope, body);
      return;
    }
    if (body.op === "command_result" && typeof body.replyTo === "string") {
      const waiter = this.pendingCommands.get(body.replyTo);
      await this.localStore.acknowledge(body.replyTo);
      const moved = body.outcome === "rejected" ? threadMovedError(body) : undefined;
      if (moved) await this.forwardWaitingMessage(body.replyTo, moved.to);
      else {
        await this.settleWaitingMessage(body.replyTo, body.outcome === "accepted" ? undefined : body.outcome === "rejected" ? "failed" : "unknown");
      }
      if (!waiter) return;
      this.pendingCommands.delete(body.replyTo);
      clearTimeout(waiter.timer);
      // A directory that is already registered comes back as a rejection that names its project.
      const registered = body.reason === "duplicate" && typeof body.project === "string";
      if (body.outcome === "accepted" || registered) {
        waiter.resolve(body);
      } else if (body.outcome === "indeterminate") {
        waiter.reject(deliveryUnknown());
      } else {
        const reason = typeof body.reason === "string" && body.reason ? body.reason : "rejected";
        waiter.reject(threadMovedError(body) ?? new CommandRejection(reason, rejectionText(reason), body));
      }
    }
  }

  private recomputeThreadWaiting(snap: ThreadSnapshot): void {
    settleFollowUps(snap.items, snap.queued, this.waitingMessages(snap.summary.id));
    const waiting: ("approval" | "question" | "plan" | "secret")[] = [];
    for (const item of snap.items) {
      if (item.kind === "approval" && item.state === "pending" && !waiting.includes("approval")) {
        waiting.push("approval");
      } else if (item.kind === "question" && item.state === "waiting" && !waiting.includes("question")) {
        waiting.push("question");
      } else if (item.kind === "plan_review" && item.state === "waiting" && !waiting.includes("plan")) {
        waiting.push("plan");
      } else if (item.kind === "secret" && item.state === "waiting" && !waiting.includes("secret")) {
        waiting.push("secret");
      }
    }
    snap.summary.waiting = waiting;
    const result = snap.items.findLast(item => item.kind === "thread_result");
    if (result?.kind === "thread_result") snap.summary.result = { summary: result.md, ts: result.ts };
  }

  private emptySnapshot(threadId: ThreadId, machineId: MachineId): ThreadSnapshot {
    return {
      summary: {
        id: threadId,
        title: UNREAD_TITLE,
        location: {
          machineId,
          machineName: this.machinesMap.get(machineId)?.name ?? UNNAMED_MACHINE,
          runtimeId: "claude",
          runtime: "Claude Code",
          project: "项目",
          path: "",
          branch: "main",
          // A thread in its own worktree also has a `workspace` record.
          workspaceMode: "main",
          model: "",
          permissionMode: "auto_edit",
        },
        updatedAt: 0,
        badge: null,
        unread: 0,
        messageCount: 0,
        waiting: [],
        running: false,
      },
      items: [],
      queued: [],
    };
  }

  /** The same item can be written many times. A replay must not put an older version back. */
  private admitItemPosition(threadId: ThreadId, id: string, pos: ReadPosition, first: ReadPosition): boolean {
    const positions = this.itemPositions.get(threadId) ?? new Map<string, ItemPosition>();
    this.itemPositions.set(threadId, positions);
    const known = positions.get(id);
    if (!known) {
      positions.set(id, { first, latest: pos });
      return true;
    }
    if (compareReadPosition(first, known.first) < 0) known.first = first;
    if (compareReadPosition(pos, known.latest) < 0) return false;
    known.latest = pos;
    return true;
  }

  /**
   * Orders items by their first record, so every device and every restart shows the same timeline. A user message
   * sits at its latest record instead: one that waited in the queue belongs where it was sent to the agent. So does
   * a thread's result, because a thread that was continued ends again.
   */
  private itemOrder(threadId: ThreadId, item: TimelineItem): ReadPosition | null {
    const known = this.itemPositions.get(threadId)?.get(item.id);
    if (!known) return null; // Shown from live frames only, so it is newer than every record.
    // A replay finds the first record of an item from a snapshot, but not which one is its latest.
    const latestKnown = !isSnapshotPosition(known.latest) || isSnapshotPosition(known.first);
    return (item.kind === "user" || item.kind === "thread_result") && latestKnown ? known.latest : known.first;
  }

  private placeItem(snap: ThreadSnapshot, item: TimelineItem): void {
    const order = this.itemOrder(snap.summary.id, item);
    const sortsAfter = (other: TimelineItem | undefined): boolean => {
      if (!other || !order) return false;
      const at = this.itemOrder(snap.summary.id, other);
      return !at || compareReadPosition(at, order) > 0;
    };
    const idx = snap.items.findIndex(entry => entry.id === item.id);
    if (idx >= 0) snap.items.splice(idx, 1);
    // Newer items stay below. An item that keeps its order goes back to the same place.
    let at = snap.items.length;
    while (at > 0 && sortsAfter(snap.items[at - 1])) at -= 1;
    if (!order && idx >= 0) at = idx;
    snap.items.splice(at, 0, item);
  }

  /** Keeps the queue in the order the messages were sent. Returns true when the body is not a conversation item. */
  private projectQueuedMessage(snap: ThreadSnapshot, body: RecordBody): boolean {
    const threadId = snap.summary.id;
    const state = queuedUserMessageState(body);
    const known = snap.queued.find(entry => entry.id === body.item);
    if (state !== "queued") {
      if (known) snap.queued = snap.queued.filter(entry => entry !== known);
      if (state !== "withdrawn") return false;
    } else {
      const data = (body.data ?? {}) as Record<string, unknown>;
      const next = { id: body.item, text: typeof data.text === "string" ? data.text : "", createdAt: known?.createdAt ?? body.ts };
      const firstOf = (id: string) => this.itemPositions.get(threadId)!.get(id)!.first;
      snap.queued = [...snap.queued.filter(entry => entry !== known), next]
        .sort((a, b) => compareReadPosition(firstOf(a.id), firstOf(b.id)));
    }
    snap.items = snap.items.filter(entry => entry.id !== body.item);
    snap.summary.messageCount = snap.items.length;
    return true;
  }

  /**
   * Applies one record to the thread view, both live and from the local store. `pos` is the record itself and
   * `first` the item's first known record.
   */
  private projectRecord(
    snap: ThreadSnapshot,
    body: RecordBody,
    pos: ReadPosition,
    first: ReadPosition,
    writerId: MachineId,
  ): void {
    const threadId = snap.summary.id;
    this.recordPositionSeen(threadId, pos, body);
    if (body.kind === "snapshot") return;
    if (body.kind === "thread_links") {
      // It says nothing new about the work. What this device just changed may not be in it yet.
      snap.summary.links = mergeThreadLinks(readThreadLinks(body.data), snap.summary.links ?? []);
      return;
    }
    // Bosun's own upkeep is not something that happened in the thread.
    const upkeep = body.kind === "workspace" || body.kind === "workspace_attachment" || body.kind === "project_context"
      || (body.kind === "notice" && body.data.code === "worktree_cleaned");
    if (!upkeep) snap.summary.updatedAt = Math.max(snap.summary.updatedAt, body.ts);
    if (Array.isArray(body.data?.attachments)) {
      const refs = this.attachmentRefs.get(threadId) ?? new Map<string, Record<string, unknown>[]>();
      this.attachmentRefs.set(threadId, refs);
      // An older version of the record can come later. It must not take a file away.
      refs.set(body.item, [...body.data.attachments.filter(file => this.isRecordObject(file)), ...refs.get(body.item) ?? []]
        .filter((file, index, all) => all.findIndex(other => other.id === file.id) === index));
    }
    if (body.kind === "task_request" || (body.kind === "thread" && isIncomingTasksHeader(body.data))) {
      const records = this.incomingRecords.get(threadId) ?? new Map<string, RecordBody>();
      this.incomingRecords.set(threadId, records);
      if (body.kind === "task_request" && this.admitItemPosition(threadId, body.item, pos, first)) records.set(body.item, body);
    }
    if (body.kind === "task_request") return;
    if (body.kind === "thread") {
      const shown = this.headerPositions.get(threadId);
      if (shown && compareReadPosition(pos, shown) < 0) return;
      this.headerPositions.set(threadId, pos);
      this.projectThreadHeader(snap, body, writerId);
    } else if (body.kind === "run") {
      this.projectRun(snap, body, pos);
      const notice = usageLimitNotice(body);
      if (notice && this.admitItemPosition(threadId, notice.id, pos, first)) this.placeItem(snap, notice);
    } else if (body.kind === "limit") {
      const pause = readThreadPause(body);
      if (pause === undefined || !this.admitItemPosition(threadId, body.item, pos, first)) return;
      if (pause) snap.summary.usagePause = pause;
      else delete snap.summary.usagePause;
    } else if (body.kind === "project_context") {
      const context = readProjectContext(body.data);
      // A replay must not put an older version back.
      if (context && context.rev >= (snap.summary.projectContext?.rev ?? 0)) snap.summary.projectContext = context;
    } else if (body.kind === "thread_brief") {
      const brief = readThreadBrief(body.data, body.ts);
      const field = body.item === "itm_brief" ? "brief" : "briefBefore";
      if (brief && brief.rev >= (snap.summary[field]?.rev ?? 0)) snap.summary[field] = brief;
    } else if (body.kind === "project_ticket") {
      const ticket = readProjectTicket(body.data, body.ts);
      if (ticket) snap.summary.tickets = withTicket(snap.summary.tickets, ticket);
    } else if (body.kind === THREAD_MOVED_KIND) {
      const move = readThreadMove(body.data, body.ts);
      if (move && this.admitItemPosition(threadId, body.item, pos, first)) snap.summary.move = move;
    } else if (body.kind === "usage") {
      if (!this.admitItemPosition(threadId, body.item, pos, first)) return;
      const run = readRunUsage(body);
      if (run) snap.runUsage = withRunUsage(snap.runUsage ?? [], run);
      const context = readRunContext(body);
      const newest = this.contextReadAt.get(threadId);
      if (context && (newest === undefined || body.ts >= newest)) {
        this.contextReadAt.set(threadId, body.ts);
        snap.contextUsedTokens = context.used;
        snap.contextLimitTokens = context.size;
      }
    } else if (body.item === PULL_REQUEST_ITEM && body.kind === "notice") {
      if (!this.admitItemPosition(threadId, body.item, pos, first)) return;
      const pullRequest = readPullRequest((body.data ?? {}) as Record<string, unknown>);
      if (pullRequest) snap.summary.pullRequest = pullRequest;
      else delete snap.summary.pullRequest;
    } else {
      this.projectItem(snap, body, pos, first, writerId);
    }
  }

  private projectThreadHeader(snap: ThreadSnapshot, body: RecordBody, writerId: MachineId): void {
    const threadId = snap.summary.id;
    const d = (body.data ?? {}) as Record<string, unknown>;
    const prevRuntimeId = snap.summary.location.runtimeId;
    if (typeof d.title === "string" && d.title.trim()) {
      // A rename (`title` metadata) wins over the record title: see `applyMetaStateToSummary`.
      this.recordTitles.set(threadId, d.title);
      snap.summary.title = d.title;
    }
    Object.assign(snap.summary, readThreadIdentity(threadId, d));
    const forkedFrom = readForkedFrom(body, threadId, writerId);
    if (forkedFrom) snap.summary.forkedFrom = forkedFrom;
    let nextRuntimeId = prevRuntimeId;
    if (typeof d.runtime === "string") {
      const rtId = normalizeLiveRuntimeId(d.runtime);
      nextRuntimeId = rtId;
      snap.summary.location.runtimeId = rtId;
      snap.summary.location.runtime = runtimeMeta(rtId).label;
    }
    const runtimeChanged = nextRuntimeId !== prevRuntimeId;
    const parsedEpoch =
      typeof d.runtimeEpoch === "number" && Number.isSafeInteger(d.runtimeEpoch) && d.runtimeEpoch >= 0
        ? d.runtimeEpoch
        : 0;
    snap.summary.runtimeEpoch = parsedEpoch;
    if (body.status === "completed") {
      const headerMachine = typeof d.machine === "string" ? d.machine : writerId;
      if (headerMachine === writerId) {
        this.verifiedThreadHeaders.set(threadId, {
          writer: writerId,
          runtimeId: nextRuntimeId,
          runtimeEpoch: parsedEpoch,
          imported: Object.hasOwn(d, "importedFrom"),
        });
      }
    }
    if (typeof d.mode === "string") {
      snap.summary.location.permissionMode = normalizeLiveMode(d.mode);
    }
    if (typeof d.model === "string") {
      snap.summary.location.model = d.model;
    } else if (runtimeChanged) {
      snap.summary.location.model = "";
    }
    if (typeof d.effort === "string" && d.effort) {
      snap.summary.location.effort = d.effort;
    } else if (d.effort === null || runtimeChanged) {
      delete snap.summary.location.effort;
    }
    if (typeof d.fast === "boolean") {
      snap.summary.location.fast = d.fast;
    } else if (d.fast === null || runtimeChanged) {
      snap.summary.location.fast = false;
    }
    if (d.project === null) {
      snap.summary.location.workspaceMode = "scratch";
      snap.summary.location.project = "临时会话";
      delete snap.summary.location.projectId;
    } else if (d.project && typeof d.project === "object") {
      const pObj = d.project as Record<string, unknown>;
      if (typeof pObj.id === "string") snap.summary.location.projectId = pObj.id;
      if (typeof pObj.name === "string" && pObj.name) snap.summary.location.project = pObj.name;
      if (typeof pObj.path === "string") snap.summary.location.path = pObj.path;
    }
  }

  /** Names the agent whose run an item belongs to, which is not the thread's current one after a switch. */
  private attributeItem(threadId: ThreadId, item: TimelineItem): void {
    const state = this.runStateOf(threadId);
    const run = state.itemRuns.get(item.id);
    const runtime = run === undefined ? undefined : state.runtimes.get(run);
    if (runtime && (item.kind === "assistant" || item.kind === "question" || item.kind === "plan_review" || item.kind === "secret")) {
      item.runtime = runtime;
    }
  }

  private projectRun(snap: ThreadSnapshot, body: RecordBody, pos: ReadPosition): void {
    const threadId = snap.summary.id;
    const { runtimes } = this.runStateOf(threadId);
    if (typeof body.data?.runtime === "string" && !runtimes.has(body.item)) {
      runtimes.set(body.item, runtimeMeta(normalizeLiveRuntimeId(body.data.runtime)).label);
      // A replay can bring a run after its items.
      for (const item of snap.items) this.attributeItem(threadId, item);
    }
    const streamState = this.streamStateOf(threadId);
    const known = this.threadRuns.get(threadId)?.runs.get(body.item);
    if (known && compareReadPosition(pos, known.pos) < 0) return;
    const starting = (body.data as Record<string, unknown> | undefined)?.starting === true;
    this.observeRunRecord(threadId, body.item, body.status, pos, starting);
    if (isTerminalRunStatus(body.status)) {
      if (streamState.assistant) streamState.finalizedItems.add(streamState.assistant.itemId);
      if (streamState.reasoning) streamState.finalizedItems.add(streamState.reasoning.itemId);
      streamState.assistant = null;
      streamState.reasoning = null;
      for (const item of snap.items) {
        if (item.kind === "assistant" && item.streaming) {
          streamState.finalizedItems.add(item.id);
          item.streaming = false;
          if (body.status === "interrupted" || body.status === "cancelled") {
            item.interrupted = true;
          }
        }
      }
    }
  }

  /** The texts of an approval that name machines. */
  private approvalTexts(data: Record<string, unknown>, nameOf: MachineNameOf): Partial<ApprovalItem> {
    return { ...(typeof data.reason === "string" ? { reason: daemonText(data.reason, nameOf) } : {}), ...approvalDetails(data, nameOf) };
  }

  private noteUnnamedApproval(threadId: ThreadId, itemId: string, data: Record<string, unknown>): void {
    let unnamed = false;
    this.approvalTexts(data, id => {
      const name = this.machineNameOf(id);
      unnamed ||= name === undefined;
      return name;
    });
    if (unnamed) this.unnamedApprovals.push({ threadId, itemId, data });
  }

  /** Machines can arrive after the records that name them. */
  private nameApprovals(): void {
    for (const { threadId, itemId, data } of this.unnamedApprovals.splice(0)) {
      const item = this.threadsMap.get(threadId)?.items.find(i => i.id === itemId);
      if (item?.kind !== "approval") continue;
      const texts = this.approvalTexts(data, this.machineNameOf);
      // The reason of a cancelled record is its cancellation code.
      if (item.state === "cancelled") delete texts.reason;
      Object.assign(item, texts);
      this.noteUnnamedApproval(threadId, itemId, data);
    }
  }

  private projectItem(
    snap: ThreadSnapshot,
    body: RecordBody,
    pos: ReadPosition,
    first: ReadPosition,
    writerId: MachineId,
  ): void {
    const threadId = snap.summary.id;
    const streamState = this.streamStateOf(threadId);
    const machineName = this.machinesMap.get(writerId)?.name ?? writerId;
    if (body.kind === "user_message") {
      if (!this.admitItemPosition(threadId, body.item, pos, first)) {
        const shown = snap.items.find(entry => entry.id === body.item);
        if (shown) this.placeItem(snap, shown);
        return;
      }
      if (this.projectQueuedMessage(snap, body)) return;
      const text = (body.data as Record<string, unknown> | undefined)?.text;
      if ((snap.summary.title === UNREAD_TITLE || snap.summary.title === EMPTY_TITLE) && typeof text === "string") {
        snap.summary.title = titleFromMessage(text) || snap.summary.title;
      }
    }
    if (body.kind === "workspace" || body.kind === "workspace_attachment") {
      snap.summary.location.workspaceMode = "worktree";
      const localChanges = readLocalChanges(body.data);
      if (localChanges !== undefined) snap.summary.localChanges = localChanges;
      Object.assign(snap.summary, readThreadWorkspace(body));
    }
    const mapped = recordBodyToTimelineItem(body, machineName, {
      threadId,
      threadTitle: snap.summary.title,
      runtimeLabel: snap.summary.location.runtime,
      machinesMap: this.machinesMap,
      deviceNameOf: id => (id === this.deviceId ? "这台设备" : this.machinesMap.get(id)?.name),
      ...(snap.summary.location.path ? { projectPath: snap.summary.location.path } : {}),
    });
    if (mapped) {
      if (typeof body.run === "string") this.runStateOf(threadId).itemRuns.set(mapped.id, body.run);
      this.attributeItem(threadId, mapped);
      if (!this.admitItemPosition(threadId, mapped.id, pos, first)) {
        // The newer version stays, but its place can move up once its first record is known.
        const shown = snap.items.find(entry => entry.id === mapped.id);
        if (shown) this.placeItem(snap, shown);
        return;
      }
      if (mapped.kind === "approval") this.noteUnnamedApproval(threadId, mapped.id, body.data);
      const runState = this.runStateOf(threadId);
      if (mapped.kind === "assistant") {
        if (body.status === "running") {
          const existing = snap.items.find(i => i.kind === "assistant" && i.id === mapped.id);
          // Live text can be ahead of the durable prefix. Never take shown text away.
          const live = streamState.assistant?.itemId === mapped.id ? streamState.assistant : null;
          if (live) {
            if (mapped.md.length > live.base.length && mapped.md.length > live.text.length) {
              // The record does not say which delta it reaches. Deltas received before it count as part of it, so
              // nothing is shown twice.
              live.base = mapped.md;
              live.ahead.clear();
            }
            mapped.md = assembleStreamItem(live);
          } else if (existing && existing.kind === "assistant" && existing.md.startsWith(mapped.md)) {
            mapped.md = existing.md;
          }
          const run = mapped.run === undefined ? undefined : runState.runs.get(mapped.run)?.status;
          if (isTerminalRunStatus(run)) {
            // The run ended without a final version, for example in a crash.
            streamState.finalizedItems.add(mapped.id);
            mapped.streaming = false;
            if (run === "interrupted" || run === "cancelled") mapped.interrupted = true;
          }
          if (runState.latestRunId === null) {
            runState.untrackedStreaming = true;
          }
        } else {
          // Authoritative final record replaces live stream cleanly without duplication or leftover spinner.
          // Never clear summary.running here when an authoritative daemon run is still active (e.g. mid-run commentary).
          streamState.finalizedItems.add(mapped.id);
          const buffered = streamState.assistant?.itemId === mapped.id
            ? assembleStreamItem(streamState.assistant)
            : "";
          if (!mapped.md && buffered && (body.status === "interrupted" || body.status === "cancelled")) {
            mapped.md = buffered;
          }
          if (body.status === "interrupted" || body.status === "cancelled") {
            mapped.interrupted = true;
          }
          mapped.streaming = false;
          if (streamState.assistant?.itemId === mapped.id) {
            streamState.assistant = null;
          }
          if (streamState.reasoning) {
            streamState.reasoning = null;
          }
          if (runState.latestRunId === null) {
            runState.untrackedStreaming = false;
          }
        }
      } else if (mapped.kind === "reasoning") {
        if (body.status !== "running") {
          streamState.finalizedItems.add(mapped.id);
          if (streamState.reasoning?.itemId === mapped.id) {
            streamState.reasoning = null;
          }
        }
      } else if (mapped.kind === "artifact") {
        const artKey = `${threadId}:${mapped.id}`;
        const existing = snap.items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === mapped.id);
        if (
          existing &&
          (mapped.version < existing.version ||
            (mapped.version === existing.version && existing.state === "deleted" && mapped.state !== "deleted"))
        ) {
          // Preserve monotonic artifact version/deletion state.
          Object.assign(mapped, existing);
        } else if (mapped.state === "deleted") {
          this.verifiedArtifacts.delete(artKey);
        } else {
          try {
            const parsedArt = parseArtifactRecord(body);
            if (parsedArt.data.state === "active") {
              this.verifiedArtifacts.set(artKey, { threadId, data: parsedArt.data });
            }
          } catch {
            // Ignore unparseable artifact metadata.
          }
          if (existing && existing.state === "active" && existing.version === mapped.version) {
            if (existing.previewHtml !== undefined) mapped.previewHtml = existing.previewHtml;
            if (existing.previewText !== undefined) mapped.previewText = existing.previewText;
          }
        }
      } else if (mapped.kind === "notice" && body.kind === "error") {
        const errData = (body.data ?? {}) as Record<string, unknown>;
        const willRetry = errData.willRetry === true || errData.retryable === true;
        if (!willRetry && runState.latestRunId === null) {
          runState.untrackedStreaming = false;
          streamState.assistant = null;
          streamState.reasoning = null;
          for (const item of snap.items) {
            if (item.kind === "assistant" && item.streaming) {
              item.streaming = false;
              item.interrupted = true;
            }
          }
        }
      }
      this.placeItem(snap, mapped);
      snap.summary.messageCount = snap.items.length;
    }
  }

  private async handleRecord(threadId: ThreadId, raw: Record<string, unknown>): Promise<void> {
    const keyring = this.keyrings.get(threadId);
    if (!keyring || this.blockedThreads.has(threadId)) return;
    const { epoch, seq, prev } = raw;
    if (typeof epoch !== "number" || typeof seq !== "number" || typeof prev !== "string") return;
    const read = this.removedWriterReads.get(threadId);
    if (read) {
      const last = (read.raws.at(-1) ?? read.from) as { epoch: number; seq: number };
      const follows = epoch === last.epoch ? seq === last.seq + 1 : epoch === last.epoch + 1 && seq === 1;
      // Whatever the removed machine still wrote after the cutoff must not spoil the genuine part.
      const cutoff = this.list.cutoff(keyring.writer!, threadId);
      if (follows && cutoff && compareReadPosition({ epoch, seq }, cutoff) <= 0) read.raws.push(raw);
    }
    if (this.isWriterRemoved(threadId)) return;
    const start = this.snapshotStarts.get(threadId);
    if (start) {
      // Anything else still comes from a subscription given up for an earlier epoch.
      if (seq !== 1 || epoch !== (start.epoch ?? epoch)) return;
      if (epoch > 0) return this.startAtSnapshot(threadId, start, raw);
      this.snapshotStarts.delete(threadId);
    }
    const head = this.headOf(threadId);
    let opened: ReturnType<typeof openThreadRecord>;
    try {
      if (head.unread && (epoch === head.cursor.epoch ? seq === head.cursor.lastAppliedSeq + 1 : epoch === head.cursor.epoch + 1 && seq === 1)) {
        head.cursor.headHash = fromB64u(prev);
      }
      const step = head.cursor.classify({ epoch, seq, prev });
      if (step.action === "drop") return;
      if (step.action === "fetch") return await this.refetchThread(threadId);
      if (step.action === "chain_break") throw new ProtocolError("chain_break", "record does not follow the applied head");
      opened = openThreadRecord(raw, { list: this.list, keyring });
      if (step.action === "enter_epoch") {
        if (!head.cursor.enterEpoch(opened).entered) return await this.refetchThread(threadId);
      } else {
        head.cursor.applied(seq, opened.hash);
      }
    } catch (err) {
      if (err instanceof ProtocolError && err.code === "chain_break" && !this.replayedThreads.has(threadId)) {
        // The cached head is not part of the relay's log. Read the thread again from its start.
        this.replayedThreads.add(threadId);
        this.threadHeads.delete(threadId);
        this.skippedFrom.delete(threadId);
        await this.followThread(threadId);
        return;
      }
      const broken = err instanceof ProtocolError && ["chain_break", "bad_snapshot", "fork"].includes(err.code);
      if (broken || !this.grantsSynced) {
        // Wait for the key or device entry that opens this record.
        this.blockedThreads.add(threadId);
        return;
      }
      if (!this.skippedFrom.has(threadId)) {
        const { cursor, frameKey } = head;
        this.skippedFrom.set(threadId, {
          cursor: new ThreadCursor(cursor.epoch, cursor.lastAppliedSeq, cursor.headHash),
          frameKey,
          ...(head.unread ? { unread: true } : {}),
        });
      }
      this.threadHeads.set(threadId, { cursor: new ThreadCursor(epoch, seq), frameKey: head.frameKey, unread: true });
      return;
    }
    head.unread = false;
    head.frameKey = opened.envelope.key;
    await this.applyOpenedRecord(threadId, opened);
  }

  private async applyOpenedRecord(threadId: ThreadId, opened: OpenedRecord): Promise<void> {
    const { epoch, seq } = opened.envelope;
    const body = opened.supported ? opened.body : null;
    const writerId = opened.envelope.author;
    const pos: ReadPosition = { epoch, seq };
    await this.persistProjection(threadId, {
      ...(body && body.kind !== "snapshot" ? { records: [{ threadId, epoch, seq, itemId: body.item, item: body }] } : {}),
      ...(this.skippedFrom.has(threadId) ? {} : {
        cursors: [{ threadId, epoch, seq, headHash: b64u(opened.hash), frameKey: opened.envelope.key, contiguous: true }],
      }),
    });
    if (!body) return;
    const snap = this.threadsMap.get(threadId) ?? this.emptySnapshot(threadId, writerId);
    this.threadsMap.set(threadId, snap);
    this.projectRecord(snap, body, pos, pos, writerId);
    await this.publishThread(threadId, snap);
    if (seq === 1 && this.deferredMeta.has(threadId)) await this.retryDeferredMeta(threadId);
    if (this.pendingOutboundMeta.some(e => e.threadId === threadId && !e.inFlightDigest)) {
      const sub = this.activeMetaSubs.get(threadId);
      if (!this.metaResumeSupported || sub?.live) {
        await this.flushPendingMetaForThread(threadId);
      }
    }
  }

  /** Follows new records and metadata in everything derived from them. */
  private async publishThread(threadId: ThreadId, snap: ThreadSnapshot): Promise<void> {
    this.recomputeThreadWaiting(snap);
    this.recomputeThreadFiles(snap);
    this.applyMetaStateToSummary(threadId, snap);
    this.syncThreadStatus(threadId, snap);
    await this.persistThreadFlags(threadId, snap);
    this.threadChanged(threadId);
  }

  /** `raw` opens the epoch in which a new thread starts. If it cannot be used, the epoch before it is tried (§7). */
  private async startAtSnapshot(threadId: ThreadId, start: SnapshotStart, raw: Record<string, unknown>): Promise<void> {
    const earlier = async () => {
      start.epoch = (raw.epoch as number) - 1;
      start.held = undefined;
      await this.followThread(threadId);
    };
    let opener: OpenedRecord;
    try {
      opener = openThreadRecord(raw, { list: this.list, keyring: this.keyrings.get(threadId)! });
    } catch {
      if (this.grantsSynced) return earlier();
      // Its key may still arrive.
      this.blockedThreads.add(threadId);
      return;
    }
    const held: NonNullable<SnapshotStart["held"]> = [];
    start.held = held;
    this.readSnapshot(threadId, opener, async content => {
      if (this.snapshotStarts.get(threadId) !== start || start.held !== held) return;
      if (!content) return earlier();
      this.snapshotStarts.delete(threadId);
      await this.applySnapshot(threadId, opener, content);
      for (const [msg, rawText] of held) await this.handleMessage(msg, rawText).catch(() => {});
    });
  }

  /**
   * Reads and verifies the content of a snapshot, and then calls `done` in turn with the relay's messages. The content
   * is null if any part is missing or wrong. Other messages go on meanwhile, because the parts need some of them.
   */
  private readSnapshot(threadId: ThreadId, opener: OpenedRecord, done: (content: SnapshotContent | null) => Promise<void>): void {
    const read = async (): Promise<SnapshotContent | null> => {
      if (!opener.supported) return null;
      const context = { list: this.list, keyring: this.keyrings.get(threadId)! };
      const parts = {
        download: (part: BlobReference, signal?: AbortSignal) => {
          if (!part.storageId) return this.blobs.download(threadId, part, signal);
          const client = this.userS3Client(part.storageId);
          if (!client) throw new ProtocolError("snapshot_unavailable", "没有匹配的对象存储配置");
          return client.downloadBlob({ ...part, storageId: part.storageId });
        },
      };
      const staged = await stageSnapshot(opener, parts, (proofs, epoch) => stageThreadMetaProofs(proofs, context, epoch));
      if ("carry" in staged) return null;
      const items = staged.items.filter((item): item is RecordBody => item.kind !== "unsupported");
      for (const item of items) validateWorkspaceRecordOwner(item, threadId, opener.envelope.author);
      return { items, proofs: staged.proofs };
    };
    void read().catch(() => null).then(content => {
      this.enqueueInbound(() => (this.closed ? undefined : done(content)));
    });
  }

  private async applySnapshot(threadId: ThreadId, opener: OpenedRecord, content: SnapshotContent): Promise<void> {
    const { epoch, seq, author, key } = opener.envelope;
    const cursor = ThreadCursor.fromSnapshot(opener);
    this.threadHeads.set(threadId, { cursor, frameKey: key });
    const end = { epoch: epoch - 1, seq: (opener as Extract<OpenedRecord, { supported: true }>).body.data.upToSeq as number };
    const items = orderSnapshotItems(content.items)
      .map((body, i, all) => ({ body, pos: snapshotItemPosition(end, i, all.length) }));
    await this.persistProjection(threadId, {
      records: items.map(({ body, pos }) => ({ threadId, ...pos, itemId: body.item, item: body, seed: true })),
      cursors: [{ threadId, epoch, seq, headHash: b64u(opener.hash), frameKey: key, contiguous: true }],
    });
    const snap = this.threadsMap.get(threadId) ?? this.emptySnapshot(threadId, author);
    this.threadsMap.set(threadId, snap);
    for (const { body, pos } of items) this.projectRecord(snap, body, pos, pos, author);
    this.threadLatestPos.set(threadId, { epoch, seq });
    await this.publishThread(threadId, snap);
    for (const proof of content.proofs) {
      await this.admitMeta(threadId, metaEnvelopeDigest(canonicalBytes(proof)), { ...proof });
    }
    await this.retryDeferredMeta(threadId);
  }

  /** Storage can be full or closed. Syncing goes on in memory. */
  private async saveSetting(key: string, value: unknown): Promise<void> {
    try {
      await this.localStore.setSetting(this.accountId, key, value);
    } catch {
      this.settingsFailed = true;
    }
  }

  /** A record is missing. Subscribing again from the applied head makes the relay send it and what follows. */
  private async refetchThread(threadId: ThreadId): Promise<void> {
    if (this.refetchingThreads.has(threadId)) return;
    this.refetchingThreads.add(threadId);
    await this.followThread(threadId);
  }

  private async persistProjection(threadId: ThreadId, batch: ProjectionBatch): Promise<void> {
    if (this.unpersistedThreads.has(threadId)) return;
    try {
      await this.localStore.applyProjection(batch);
    } catch {
      // Storage can be full or closed. Keep showing messages, and leave the stored cursor before the lost record.
      this.unpersistedThreads.add(threadId);
    }
  }

  private async handleFrame(threadId: ThreadId, raw: Record<string, unknown>): Promise<void> {
    const keyring = this.keyrings.get(threadId);
    if (!keyring) return;
    const { cursor, frameKey } = this.headOf(threadId);
    if (!frameKey) return;
    try {
      const opened = await openThreadFrame(raw, {
        list: this.list,
        keyring,
        appliedEpoch: cursor.epoch,
        appliedKey: frameKey,
        acceptFrame: async ({ thread, author, boot, n, at, now }) => {
          const own = await this.frameWindow.acceptFrame(thread, author, boot, n, at, now);
          if (own !== "accepted") return own;
          let stored: string;
          try {
            stored = await this.localStore.acceptFrame(thread, author, boot, n, at, now);
          } catch {
            return own; // Storage failed. This session's own window still rejects repeats.
          }
          // Another tab of this device can record the same frame first. Only one recorded before this session
          // started is a replay.
          const seenBefore = n <= (this.earlierFrameMarks.get(`${thread}:${author}:${boot}`) ?? -1);
          return stored === "replay" && !seenBefore ? "accepted" : stored;
        },
      });
      const snap = this.threadsMap.get(threadId);
      if (!snap) return;
      const body = opened.body as Record<string, unknown>;
      if ((body.kind !== "delta" && body.kind !== "delta_snapshot") || typeof body.text !== "string" || typeof body.item !== "string") {
        return;
      }
      const itemId = body.item;
      const streamState = this.streamStateOf(threadId);
      // Late frames after the authoritative durable record arrived must never resurrect or duplicate content.
      if (streamState.finalizedItems.has(itemId)) return;

      const at = typeof body.at === "number" ? body.at : Date.now();
      const part = body.part === "reasoning" ? "reasoning" : "text";

      if (part === "reasoning") {
        if (!streamState.reasoning || streamState.reasoning.itemId !== itemId) {
          const shown = snap.items.find(i => i.kind === "reasoning" && i.id === itemId);
          streamState.reasoning = newStreamItem(itemId, at, shown?.kind === "reasoning" ? shown.text : "");
        }
        if (!applyStreamFrame(streamState.reasoning, body)) return;
        const assembled = assembleStreamItem(streamState.reasoning);
        const existing = snap.items.find(i => i.kind === "reasoning" && i.id === itemId);
        if (existing && existing.kind === "reasoning") {
          existing.text = assembled;
          existing.streaming = true;
          existing.durationMs = Math.max(0, Date.now() - streamState.reasoning.startedAt);
        } else {
          snap.items.push({
            kind: "reasoning",
            id: itemId,
            summary: "正在思考…",
            text: assembled,
            durationMs: 0,
            streaming: true,
            ts: at,
          });
        }
        const runState = this.runStateOf(threadId);
        if (runState.latestRunId === null) runState.untrackedStreaming = true;
        this.syncThreadStatus(threadId, snap);
        this.threadChanged(threadId);
        return;
      }

      if (!streamState.assistant || streamState.assistant.itemId !== itemId) {
        const shown = snap.items.find(i => i.kind === "assistant" && i.id === itemId);
        streamState.assistant = newStreamItem(itemId, at, shown?.kind === "assistant" ? shown.md : "");
      }
      if (!applyStreamFrame(streamState.assistant, body)) return;
      const assembled = assembleStreamItem(streamState.assistant);
      const existing = snap.items.find(i => i.kind === "assistant" && i.id === itemId);
      if (existing && existing.kind === "assistant") {
        existing.md = assembled;
        existing.streaming = true;
        delete existing.interrupted;
      } else {
        snap.items.push({
          kind: "assistant",
          id: itemId,
          md: assembled,
          streaming: true,
          ts: at,
        });
      }
      const runState = this.runStateOf(threadId);
      if (runState.latestRunId === null) runState.untrackedStreaming = true;
      this.syncThreadStatus(threadId, snap);
      snap.summary.updatedAt = Math.max(snap.summary.updatedAt, at);
      this.threadChanged(threadId);
    } catch {
      // Dropped frame error.
    }
  }

  private async signDispatchAndAwaitAck(
    target: string,
    body: { op: string; [k: string]: unknown },
    threadId?: string,
    options?: { persistOutbox?: boolean; ackTimeoutMs?: number; file?: FileRequest; onSent?: () => void },
  ): Promise<{ envelope: CommandEnvelope; result: Record<string, unknown> }> {
    if (!this.device) throw new ProtocolError("not_ready", "设备密钥尚未就绪");
    if (!this.online) {
      throw new ProtocolError("offline", rejectionText("offline"));
    }
    const persistOutbox = options?.persistOutbox !== false;
    const id = randomCommandId();
    const envelope = buildCommand({
      list: this.list,
      from: this.device,
      to: target,
      id,
      body,
    });
    const ackPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(async () => {
        // The machine can go offline after the message left.
        if (await this.parkMessage(id)) return;
        if (this.pendingCommands.delete(id)) {
          if (persistOutbox) void this.localStore.acknowledge(id);
          reject(persistOutbox
            ? deliveryUnknown()
            : new ProtocolError("timeout", rejectionText("timeout")));
        }
      }, options?.ackTimeoutMs ?? this.commandAckTimeoutMs);
      const message = body.op === "send" && threadId && typeof body.text === "string"
        ? { target, threadId, text: body.text, files: Array.isArray(body.attachments) ? body.attachments.length : 0 }
        : undefined;
      this.pendingCommands.set(id, { resolve, reject, timer, durable: persistOutbox, ...(message ? { message } : {}), ...(options?.file ? { file: new FileResultCollector(envelope, options.file) } : {}) });
    });
    if (persistOutbox) {
      await this.localStore.enqueue({
        id,
        target,
        op: body.op,
        envelope: { ...envelope },
        createdAt: Date.now(),
        ...(threadId ? { threadId } : {}),
      });
    }
    let sent = false;
    try {
      sent = this.sendWire({ ...envelope });
    } catch {
      sent = false;
    }
    if (!sent) {
      const waiter = this.pendingCommands.get(id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pendingCommands.delete(id);
      }
      if (persistOutbox) await this.localStore.acknowledge(id);
      throw new ProtocolError("offline", rejectionText("offline"));
    }
    options?.onSent?.();
    try {
      const result = await ackPromise;
      return { envelope, result };
    } catch (err) {
      if (persistOutbox) await this.localStore.acknowledge(id);
      throw err;
    }
  }

  private async flushOutbox(): Promise<void> {
    const pending = await this.localStore.pendingCommands();
    for (const item of pending) {
      this.sendWire(item.envelope);
    }
  }

  private writerOf(threadId: ThreadId): string {
    const snap = this.threadsMap.get(threadId);
    if (!snap) throw new ProtocolError("unknown_thread", "未找到对应线程");
    return snap.summary.location.machineId;
  }

  readonly sendsFiles = true;

  private async uploadAttachments(threadId: ThreadId, attachments: PendingAttachment[] | undefined) {
    const refs = [];
    for (const att of attachments ?? []) {
      if (att.blob) {
        const bytes = new Uint8Array(await att.blob.arrayBuffer());
        const ref = this.storage.activeForUpload()
          ? await this.storage.uploadBlob(bytes)
          : await this.blobs.upload(this.threadDeleteSupported ? threadId : null, bytes);
        refs.push({ id: att.id, name: att.name, mime: att.mime, ...ref });
      }
    }
    return refs.length ? { attachments: refs } : {};
  }

  /** The machine refuses to steer or promote unless the command names the run it is meant for. */
  private activeRunOf(threadId: ThreadId): string {
    const state = this.threadRuns.get(threadId);
    const run = state?.latestRunId;
    if (!run || !isActiveRunStatus(state.runs.get(run)?.status)) {
      throw new ProtocolError("stale_run", "当前没有正在运行的回复，请直接发送或加入队列。");
    }
    return run;
  }

  async sendMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[]): Promise<void> {
    await this.mover.deliver(threadId, async target => {
      await this.signDispatchAndAwaitAck(this.writerOf(target), {
        op: "send",
        thread: target,
        delivery: "new",
        text,
        ...await this.uploadAttachments(target, attachments),
        ...this.projectContexts.forMessage(target),
      }, target);
    });
  }

  async steer(threadId: ThreadId, text: string, attachments?: PendingAttachment[]): Promise<void> {
    await this.mover.deliver(threadId, async (target, moved) => {
      // The run this was meant for ended with the move.
      const delivery = moved ? { delivery: "new" } : { delivery: "steer", expectedRun: this.activeRunOf(target) };
      await this.signDispatchAndAwaitAck(this.writerOf(target), {
        op: "send",
        thread: target,
        ...delivery,
        text,
        ...await this.uploadAttachments(target, attachments),
        ...this.projectContexts.forMessage(target),
      }, target);
    });
  }

  async queueMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[]): Promise<void> {
    await this.mover.deliver(threadId, async target => {
      await this.signDispatchAndAwaitAck(this.writerOf(target), {
        op: "send",
        thread: target,
        delivery: "queue",
        text,
        ...await this.uploadAttachments(target, attachments),
        ...this.projectContexts.forMessage(target),
      }, target);
    });
  }

  async editQueued(threadId: ThreadId, queuedId: string, text: string): Promise<void> {
    await this.signDispatchAndAwaitAck(this.writerOf(threadId), {
      op: "queue_edit",
      thread: threadId,
      queuedItem: queuedId,
      text,
    }, threadId);
  }

  async removeQueued(threadId: ThreadId, queuedId: string): Promise<void> {
    await this.signDispatchAndAwaitAck(this.writerOf(threadId), {
      op: "queue_edit",
      thread: threadId,
      queuedItem: queuedId,
      cancel: true,
    }, threadId);
  }

  async promoteQueued(threadId: ThreadId, queuedId: string): Promise<void> {
    await this.signDispatchAndAwaitAck(this.writerOf(threadId), {
      op: "queue_edit",
      thread: threadId,
      queuedItem: queuedId,
      promote: true,
      expectedRun: this.activeRunOf(threadId),
    }, threadId);
  }

  async interrupt(threadId: ThreadId): Promise<void> {
    await this.signDispatchAndAwaitAck(this.writerOf(threadId), { op: "interrupt", thread: threadId }, threadId);
  }

  async approve(threadId: ThreadId, itemId: string, decision: ApprovalDecision, feedback?: string): Promise<ApprovalReceipt> {
    const snap = this.threadsMap.get(threadId);
    const item = snap?.items.find((i): i is ApprovalItem =>
      i.kind === "approval" && (i.id === itemId || i.requestId === itemId),
    );
    const { envelope } = await this.signDispatchAndAwaitAck(this.writerOf(threadId), {
      op: "approve",
      thread: threadId,
      request: item?.requestId ?? itemId,
      bind: item?.bindDigest ?? "",
      ...approvalWire(decision),
      ...(item?.profile ? { profile: item.profile } : {}),
      ...(feedback ? { feedback } : {}),
    }, threadId);
    return {
      decision,
      by: "当前 Web 设备",
      at: Date.now(),
      signaturePreview: envelope.sig.slice(0, 12),
      ...(feedback ? { feedback } : {}),
    };
  }

  async answerQuestion(threadId: ThreadId, itemId: string, answer: QuestionAnswer | null): Promise<void> {
    const snap = this.threadsMap.get(threadId);
    const item = snap?.items.find((i): i is QuestionItem =>
      i.kind === "question" && (i.id === itemId || i.requestId === itemId),
    );
    if (item?.followUp) {
      if (answer) await sendFollowUpReply(this, threadId, snap!.summary.running, followUpReply(item, answer));
      return;
    }
    await this.signDispatchAndAwaitAck(this.writerOf(threadId), {
      op: "answer",
      thread: threadId,
      item: item?.id ?? itemId,
      request: item?.requestId ?? itemId,
      bind: item?.bindDigest ?? "",
      origin: "user",
      ...(answer === null ? { decline: true, answer: {} } : { answer }),
    }, threadId);
  }

  async reviewPlan(
    threadId: ThreadId,
    itemId: string,
    decision:
      | { start: true; mode: PermissionMode; steps?: string[]; decisions?: Record<string, string> }
      | { start: false; feedback: string },
  ): Promise<void> {
    const snap = this.threadsMap.get(threadId);
    const item = snap?.items.find((i): i is PlanReviewItem =>
      i.kind === "plan_review" && (i.id === itemId || i.requestId === itemId),
    );
    if (!item) {
      throw new ProtocolError("unknown_request", "未找到待确认的执行计划");
    }
    const planHash = item.planHash
      ?? b64u(sha256(new TextEncoder().encode(item.steps.map((s, idx) => `${idx + 1}. ${s}`).join("\n"))));
    const cleanedSteps = decision.start && decision.steps
      ? decision.steps.map(s => s.trim()).filter(Boolean)
      : undefined;
    const payload: { op: string; [k: string]: unknown } = decision.start
      ? {
          op: "approve",
          thread: threadId,
          request: item.requestId ?? item.id,
          bind: item.bindDigest ?? "",
          planHash,
          decision: "approve_once",
          scope: "once",
          mode: decision.mode,
          ...(cleanedSteps && cleanedSteps.length > 0 ? { planSteps: cleanedSteps } : {}),
          ...(decision.decisions && Object.keys(decision.decisions).length > 0
            ? { planDecisions: decision.decisions }
            : {}),
        }
      : {
          op: "approve",
          thread: threadId,
          request: item.requestId ?? item.id,
          bind: item.bindDigest ?? "",
          planHash,
          decision: "decline",
          scope: "once",
          feedback: decision.feedback,
        };
    // Strictly await real daemon `command_result` ack before reflecting state;
    // never mutate thread mode on decline or rejection.
    await this.signDispatchAndAwaitAck(this.writerOf(threadId), payload, threadId);
    if (decision.start) {
      item.state = "approved";
      item.chosenMode = decision.mode;
      item.continuousAutoRun = true;
      if (cleanedSteps && cleanedSteps.length > 0) {
        item.steps = cleanedSteps;
      }
      if (decision.decisions && item.decisions) {
        item.decisions = item.decisions.map(d => {
          const picked = decision.decisions?.[d.id];
          return picked ? { ...d, chosen: picked } : d;
        });
      }
      if (snap) {
        snap.summary.location.permissionMode = decision.mode;
        this.recomputeThreadWaiting(snap);
      }
    } else {
      item.state = "declined";
      item.feedback = decision.feedback;
      if (snap) {
        this.recomputeThreadWaiting(snap);
      }
    }
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  /** What every answer to a secret request must repeat; the machine rejects one without it. */
  private secretAnswer(threadId: ThreadId, itemId: string) {
    const item = this.threadsMap.get(threadId)?.items.find((i): i is SecretItem =>
      i.kind === "secret" && (i.id === itemId || i.requestId === itemId),
    );
    if (!item?.requestId || !item.bindDigest) {
      throw new ProtocolError("unknown_request", "未找到待处理的密钥请求");
    }
    return { thread: threadId, item: item.id, request: item.requestId, bind: item.bindDigest, origin: "user" };
  }

  async provideSecret(threadId: ThreadId, itemId: string, value: string, delivery: SecretDelivery): Promise<void> {
    const answer = this.secretAnswer(threadId, itemId);
    const target = this.writerOf(threadId);
    const recipient = this.list.requireActive(target, "machine");
    // Sealed together with the request and its binding, so the value cannot be moved to another request.
    const plaintext = canonicalBytes({ request: answer.request, bind: answer.bind, value });
    try {
      const sealed = sealBox(recipient.box, plaintext);
      await this.signDispatchAndAwaitAck(target, { op: "secret_provide", ...answer, delivery, sealed: b64u(sealed) }, threadId);
    } finally {
      plaintext.fill(0);
    }
  }

  async declineSecret(threadId: ThreadId, itemId: string): Promise<void> {
    await this.signDispatchAndAwaitAck(
      this.writerOf(threadId),
      { op: "secret_decline", ...this.secretAnswer(threadId, itemId) },
      threadId,
    );
  }

  async deleteSecret(threadId: ThreadId, itemId: string): Promise<void> {
    await this.signDispatchAndAwaitAck(
      this.writerOf(threadId),
      { op: "secret_delete", ...this.secretAnswer(threadId, itemId) },
      threadId,
    );
  }

  async replyToSubtask(subtaskId: string, text: string): Promise<void> {
    const task = this.subtasks().find(s => s.id === subtaskId);
    if (!task) throw new ProtocolError("unknown_task", "未找到对应子任务");
    await this.signDispatchAndAwaitAck(this.writerOf(task.parentThreadId), {
      op: "task_send",
      taskId: task.id,
      thread: task.parentThreadId,
      text,
    }, task.parentThreadId);
  }

  async approveSubtask(subtaskId: string, decision: "approve_once" | "decline"): Promise<void> {
    const task = this.subtasks().find(s => s.id === subtaskId);
    if (!task) throw new ProtocolError("unknown_task", rejectionText("unknown_task"));
    await answerChildApproval(this, task, decision);
  }

  async cancelSubtask(subtaskId: string): Promise<void> {
    const task = this.subtasks().find(s => s.id === subtaskId);
    if (!task) throw new ProtocolError("unknown_task", "未找到对应子任务");
    const attempt = task.attemptId ?? `${task.id}.a${task.attempt ?? 1}`;
    await this.signDispatchAndAwaitAck(this.writerOf(task.parentThreadId), {
      op: "task_cancel",
      thread: task.parentThreadId,
      task: task.id,
      attempt,
      origin: "user",
    }, task.parentThreadId);
  }

  async retrySubtask(subtaskId: string): Promise<void> {
    const task = this.subtasks().find(s => s.id === subtaskId);
    if (!task) throw new ProtocolError("unknown_task", "未找到对应子任务");
    if (!task.attemptId || !task.retryOffer) throw new ProtocolError("already_closed", rejectionText("already_closed"));
    await this.signDispatchAndAwaitAck(this.writerOf(task.parentThreadId), {
      op: "task_retry",
      thread: task.parentThreadId,
      task: task.id,
      attempt: task.attemptId,
      action: task.retryOffer.action,
      mode: task.retryOffer.mode,
      origin: "user",
    }, task.parentThreadId);
  }

  async resumeLimit({ machineId, threadId, ...pause }: LimitResumeInput): Promise<boolean> {
    const { result } = await this.signDispatchAndAwaitAck(machineId, { op: "limit_resume", thread: threadId, ...pause, origin: "user" }, threadId);
    return result.disposition === "dispatched" || result.run !== undefined;
  }

  async moveSubtask(command: TaskClientCommand): Promise<HandoffPreview | undefined> {
    const { result } = await this.signDispatchAndAwaitAck(this.writerOf(command.thread), { ...command }, command.thread,
      { persistOutbox: command.op !== "task_handoff_preview" });
    return command.op === "task_handoff_preview" ? parseHandoffPreview(result.handoff) : undefined;
  }

  async createThread(input: CreateThreadInput, ackTimeoutMs?: number): Promise<ThreadId> {
    assertAttachmentsFit(input.attachments);
    const descriptor = input.id ?? newThread(this.accountId, input.machineId);
    const mode = startingMode(this.machinesMap.get(input.machineId), input.runtimeId, input.permissionMode);
    const isScratch = !input.projectId || input.workspaceMode === "scratch";
    // A machine that does not hold the main chat cannot read the project's context, so the Thread takes a copy along.
    const home = input.home ? this.mover.chains().heads.find(t => t.id === input.home) : undefined;
    const context = input.context
      ?? (home && home.location.machineId !== input.machineId && (home.projectContext || home.contextEdits)
        ? this.projectContexts.copyOf(home)
        : undefined);
    const target = this.machinesMap.get(input.machineId);
    const brief = input.home && input.brief?.text.trim() ? input.brief : undefined;
    const keepsBrief = Boolean(target?.supportsThreadBrief);
    const tickets = target?.supportsProjectTickets ? input.tickets : undefined;
    const linkedAt = Date.now();
    const linked = (input.links ?? []).flatMap(id => this.threads().find(t => t.id === id) ?? []);
    const recordsLinks = this.machinesMap.get(input.machineId)?.supportsThreadLinks && linked.length > 0;
    const createBody: { op: string; [k: string]: unknown } = {
      op: "thread_create",
      thread: descriptor.thread,
      nonce: descriptor.nonce,
      project: isScratch ? null : input.projectId!,
      runtime: input.runtimeId,
      mode,
      ...(isScratch ? {}
        : input.worktree ? { workspace: "attach", worktree: input.worktree }
        : input.workspaceMode === "main" ? { workspace: "shared" }
        : { workspace: "worktree", ...(input.base ? { base: input.base } : {}) }),
      ...(input.runtimeId === "agy" ? { profile: "agy_native_default" } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.home ? { home: input.home } : {}),
      ...((input.role || input.home) && input.title ? { title: input.title } : {}),
      ...(context ? { context: withoutRev(context) } : {}),
      ...(keepsBrief && brief ? { brief: { text: brief.text, by: brief.by } } : {}),
      ...(keepsBrief && input.home && input.ticket ? { ticket: input.ticket } : {}),
      ...(tickets?.length ? { tickets: tickets.map(({ id, title, text, by, createdAt }) => ({ id, title, text, by, createdAt })) } : {}),
      ...(recordsLinks ? { links: linked.map(t => ({ thread: t.id, at: linkedAt, ...linkCard(t) })) } : {}),
      ...(input.continues ? { continues: input.continues } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    };
    const text = brief && !keepsBrief ? `${input.text}\n\n${brief.text}` : input.text;
    // The machine takes commands in order, so the message doesn't wait for the answer to the first one. Without the
    // thread it is refused.
    let early: Promise<unknown> | undefined;
    const sendEarly = () => {
      early = this.signDispatchAndAwaitAck(input.machineId, {
        op: "send", thread: descriptor.thread, delivery: "new", text,
      }, descriptor.thread, { ackTimeoutMs: (ackTimeoutMs ?? this.commandAckTimeoutMs) + this.commandAckTimeoutMs });
      early.catch(() => {});
    };
    await this.signDispatchAndAwaitAck(input.machineId, createBody, descriptor.thread, {
      ...(ackTimeoutMs ? { ackTimeoutMs } : {}),
      ...(target?.online && input.text.trim() && !input.attachments?.length ? { onSent: sendEarly } : {}),
    });

    // The new Thread names the ticket, so this is only for the main chat's agent. A machine that is off reads it later.
    const closeTicket = () => {
      if (input.home && input.ticket) void this.closeTicket(input.home, input.ticket, descriptor.thread).catch(() => {});
    };
    // Without a brief on the machine, only the first message carries the text. Until it is sent, the ticket is its only copy.
    if (keepsBrief) closeTicket();

    const machine = this.machinesMap.get(input.machineId);
    const projectObj = input.projectId ? machine?.projects.find(p => p.id === input.projectId) : undefined;
    if (!this.threadsMap.has(descriptor.thread)) {
      this.threadsMap.set(descriptor.thread, {
        summary: {
          id: descriptor.thread,
          ...(input.role ? { role: input.role } : {}),
          ...(input.home ? { homeThreadId: input.home } : {}),
          ...(recordsLinks ? { links: linked.map(t => ({ thread: t.id, at: linkedAt })) } : {}),
          ...(input.continues ? { continues: input.continues.thread } : {}),
          ...(input.context ? { projectContext: { ...input.context, rev: 0 } } : {}),
          ...(keepsBrief && brief ? { brief: { rev: 0, text: brief.text, by: brief.by, ts: Date.now() } } : {}),
          ...(input.home && input.ticket ? { ticketId: input.ticket } : {}),
          title: input.title || titleFromMessage(input.text) || EMPTY_TITLE,
          location: {
            machineId: input.machineId,
            machineName: machine?.name ?? UNNAMED_MACHINE,
            runtimeId: input.runtimeId,
            runtime: runtimeMeta(input.runtimeId).label,
            project: isScratch ? "临时会话" : (projectObj?.name ?? input.projectId!),
            ...(!isScratch && input.projectId ? { projectId: input.projectId } : {}),
            path: projectObj?.path ?? "",
            branch: "main",
            workspaceMode: isScratch ? "scratch" : input.workspaceMode,
            model: input.model ?? "",
            permissionMode: mode,
          },
          updatedAt: Date.now(),
          badge: null,
          unread: 0,
          messageCount: 0,
          waiting: [],
          running: false,
        },
        items: [],
        queued: [],
      });
      this.emit({ type: "threads" });
    }
    if (!input.continues) {
      // The other sides keep their half too. The new Thread already has its own, so nothing waits for them.
      for (const other of linked) void this.linkThread(descriptor.thread, other.id, true).catch(() => {});
    }
    try {
      // Its key usually comes before the answer. Following it a second time would start the catch-up again.
      const followed = this.activeMetaSubs.has(descriptor.thread) && !this.blockedThreads.has(descriptor.thread);
      this.subscriptions.open(descriptor.thread);
      const following = followed ? Promise.resolve() : this.followThread(descriptor.thread);
      if (early) {
        // The message is on its way whether or not this device can read the thread yet.
        following.catch(() => {});
        await early.catch((err: unknown) => {
          // It got there before the thread, so it certainly did not run.
          if (err instanceof ProtocolError && err.code === "unknown_thread") return this.sendMessage(descriptor.thread, text);
          throw err;
        });
      }
      if (early) await following.catch(() => {});
      else await following;
      if (!early && (input.text.trim() || input.attachments?.length)) {
        await this.sendMessage(descriptor.thread, text, input.attachments);
      }
    } catch (err) {
      const created = this.threadsMap.get(descriptor.thread)?.summary;
      if (!keepsBrief && created?.ticketId) {
        delete created.ticketId;
        this.emit({ type: "threads" });
      }
      throw new ThreadCreatedError(descriptor.thread, err);
    }
    if (!keepsBrief) closeTicket();
    return descriptor.thread;
  }

  /** Forks whose answer never came, by what they start from. */
  private readonly unansweredForks = new Map<string, ReturnType<typeof newThread>>();

  async forkThread({ threadId, item, mode, workspace }: ForkThreadInput): Promise<ThreadId> {
    const source = this.threadsMap.get(threadId);
    const verified = this.verifiedThreadHeaders.get(threadId);
    const writer = this.writerOf(threadId);
    if (!source || !verified || verified.writer !== writer) throw new ProtocolError("closed", rejectionText("closed"));
    const key = `${threadId}\n${item}`;
    const descriptor = this.unansweredForks.get(key) ?? newThread(this.accountId, writer);
    this.unansweredForks.set(key, descriptor);
    try {
      await this.signDispatchAndAwaitAck(writer, {
        op: "thread_fork",
        thread: descriptor.thread,
        nonce: descriptor.nonce,
        sourceThread: threadId,
        item,
        expectedRuntimeEpoch: verified.runtimeEpoch,
        method: "context",
        mode,
        ...(verified.runtimeId === "agy" ? { profile: "agy_native_default" } : {}),
        workspace,
      }, descriptor.thread);
    } catch (err) {
      if (commandFailure(err).kind !== "unknown") this.unansweredForks.delete(key);
      throw err;
    }
    this.unansweredForks.delete(key);
    if (!this.threadsMap.has(descriptor.thread)) {
      const place = source.summary.location;
      const fork = this.emptySnapshot(descriptor.thread, writer);
      fork.summary.title = EMPTY_TITLE;
      fork.summary.updatedAt = Date.now();
      fork.summary.location = {
        ...place,
        branch: workspace === "worktree" ? `bosun/${descriptor.thread}` : this.machinesMap.get(writer)?.projects.find(p => p.id === place.projectId)?.branch ?? "main",
        workspaceMode: workspace === "worktree" ? "worktree" : "main",
        permissionMode: mode,
      };
      this.threadsMap.set(descriptor.thread, fork);
    } else if (this.threadsMap.get(descriptor.thread)!.summary.title === UNREAD_TITLE) {
      this.threadsMap.get(descriptor.thread)!.summary.title = EMPTY_TITLE;
    }
    this.emit({ type: "threads" });
    if (!this.activeMetaSubs.has(descriptor.thread) || this.blockedThreads.has(descriptor.thread)) {
      this.subscriptions.open(descriptor.thread);
      // The thread is there, whether or not this device can read it yet.
      await this.followThread(descriptor.thread).catch(() => {});
    }
    return descriptor.thread;
  }

  async settleFork(threadId: ThreadId, item: string, attempt: string, choice: ForkSeedChoice): Promise<void> {
    await this.signDispatchAndAwaitAck(this.writerOf(threadId), { op: "thread_fork_seed_settle", thread: threadId, item, attempt, choice }, threadId);
  }

  async linkThread(threadId: ThreadId, otherId: ThreadId, linked: boolean): Promise<void> {
    const halves = linkHalves(this.threads(), threadId, otherId, linked, Date.now()).filter(({ on }) => keepsLinks(this, on));
    if (halves.length === 0) throw new ProtocolError("unsupported", rejectionText("unsupported"));
    // The list holds copies of threads that moved.
    const summaries = halves.map(({ on }) => this.threadsMap.get(on.id)!.summary);
    const before = summaries.map(summary => summary.links ?? []);
    const show = (links: (i: number) => readonly ThreadLink[]) => {
      summaries.forEach((summary, i) => (summary.links = links(i)));
      this.emit({ type: "threads" });
    };
    show(i => mergeThreadLinks(before[i]!, halves[i]!.links));
    const sent = halves.map(({ on, links }) => ({
      online: this.machinesMap.get(on.location.machineId)?.online,
      answer: this.signDispatchAndAwaitAck(on.location.machineId, {
        op: "thread_link",
        thread: on.id,
        links: links.map(link => {
          const other = link.removed ? undefined : this.threads().find(t => t.id === link.thread);
          return { ...link, ...(other ? linkCard(other) : {}) };
        }),
      }, on.id),
    }));
    // One half is enough for every device. A machine that is off finds its own in the mailbox.
    for (const { answer } of sent) answer.catch(() => {});
    const awaited = sent.filter(half => half.online).map(half => half.answer);
    if (awaited.length === 0) return;
    try {
      await Promise.any(awaited);
    } catch (err) {
      show(i => before[i]!);
      throw (err as AggregateError).errors[0];
    }
  }

  moveThread(threadId: ThreadId, input: MoveThreadInput): Promise<MoveThreadResult> {
    return this.mover.move(threadId, input);
  }

  threadMove(threadId: ThreadId): ThreadMoveStatus | undefined {
    return this.mover.status(threadId);
  }

  finishMove(threadId: ThreadId): Promise<MoveThreadResult> {
    return this.mover.finish(threadId);
  }

  cancelMove(threadId: ThreadId): Promise<void> {
    return this.mover.cancel(threadId);
  }

  /** Directory commands name what the user sees right now, so they are never sent again after a reconnect. */
  private async directoryCommand(
    machineId: MachineId,
    body: { op: string; [k: string]: unknown },
    ackTimeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const { result } = await this.signDispatchAndAwaitAck(machineId, body, undefined, {
      persistOutbox: false,
      ...(ackTimeoutMs ? { ackTimeoutMs } : {}),
    });
    return result;
  }

  async browseFolders(machineId: MachineId, navigation?: FolderNavigation): Promise<ProjectFolders> {
    const result = await this.directoryCommand(machineId, {
      op: "project_folders",
      expiresAt: Date.now() + DIRECTORY_COMMAND_TTL_MS,
      ...navigation,
    });
    const page = readProjectFolders(result.projectFolders);
    if (!page) throw new ProtocolError("invalid", "机器返回的文件夹列表无法识别");
    return page;
  }

  async addFolder(machineId: MachineId, folder: string): Promise<string> {
    return registeredProject(await this.directoryCommand(machineId, {
      op: "project_folder_add",
      folder,
      expiresAt: Date.now() + DIRECTORY_COMMAND_TTL_MS,
    }));
  }

  async addDiscovered(machineId: MachineId, candidate: string): Promise<string> {
    return registeredProject(await this.directoryCommand(machineId, { op: "project_add", candidate }));
  }

  async cloneProject(machineId: MachineId, input: CloneProjectInput): Promise<string> {
    return registeredProject(await this.directoryCommand(machineId, {
      op: "project_clone",
      folder: input.folder,
      remote: input.remote,
      name: input.name,
      expiresAt: Date.now() + DIRECTORY_COMMAND_TTL_MS,
    }, CLONE_TIMEOUT_MS));
  }

  async setProjectContext(chatId: ThreadId, context: ProjectContext): Promise<void> {
    const { rev, goal, rules, decisions } = context;
    await this.signDispatchAndAwaitAck(
      this.writerOf(chatId),
      { op: "project_context_set", thread: chatId, rev, goal, rules, decisions },
      chatId,
    );
    // The stored record follows the receipt. Until then this device shows what was just accepted.
    const summary = this.threadsMap.get(chatId)?.summary;
    if (summary && (summary.projectContext?.rev ?? 0) <= rev) {
      const { settled, conflicts } = summary.projectContext ?? {};
      summary.projectContext = { rev: rev + 1, goal, rules, decisions, ...(settled ? { settled } : {}), ...(conflicts ? { conflicts } : {}) };
      this.emit({ type: "threads" });
    }
  }

  async editProjectContext(chatId: ThreadId, before: ProjectContext, after: ProjectContext, resolves: readonly string[] = []): Promise<void> {
    await this.projectContexts.edit(chatId, before, after, resolves);
  }

  async setThreadBrief(threadId: ThreadId, { rev, text }: ThreadBriefEdit): Promise<void> {
    await this.signDispatchAndAwaitAck(this.writerOf(threadId), { op: "thread_brief_set", thread: threadId, rev, text }, threadId);
    // The stored record follows the receipt, as for the project's context.
    const summary = this.threadsMap.get(threadId)?.summary;
    if (summary && (summary.brief?.rev ?? 0) <= rev && summary.brief?.text !== text) {
      if (summary.brief) summary.briefBefore = summary.brief;
      summary.brief = { rev: rev + 1, text, by: "user", ts: Date.now() };
      this.emit({ type: "thread", threadId });
      this.emit({ type: "threads" });
    }
  }

  async saveTicket(chatId: ThreadId, { id, rev, title, text }: ProjectTicketEdit): Promise<void> {
    await this.signDispatchAndAwaitAck(
      this.writerOf(chatId),
      { op: "project_ticket_set", thread: chatId, ticket: id, rev, title, text },
      chatId,
    );
    const now = Date.now();
    const known = this.threads().find(t => t.id === chatId)?.tickets?.find(t => t.id === id);
    this.showTicket(chatId, {
      by: "user", createdAt: now, ...known, id, rev: rev + 1, title, text, updatedAt: now, closed: false,
    });
  }

  async deleteTicket(chatId: ThreadId, ticketId: string): Promise<void> {
    await this.closeTicket(chatId, ticketId);
  }

  private async closeTicket(chatId: ThreadId, ticketId: string, startedAs?: ThreadId): Promise<void> {
    const chat = this.mover.chains().current(chatId);
    await this.signDispatchAndAwaitAck(
      this.writerOf(chat),
      { op: "project_ticket_close", thread: chat, ticket: ticketId, ...(startedAs ? { startedAs } : {}) },
      chat,
    );
    const known = this.threads().find(t => t.id === chat)?.tickets?.find(t => t.id === ticketId);
    if (known && !known.closed) this.showTicket(chat, { ...known, rev: known.rev + 1, closed: true });
  }

  private showTicket(chatId: ThreadId, ticket: ProjectTicket): void {
    const summary = this.threadsMap.get(chatId)?.summary;
    if (!summary) return;
    summary.tickets = withTicket(summary.tickets, ticket);
    this.emit({ type: "threads" });
  }

  async setThreadModel(threadId: ThreadId, choice: ModelChoice, pauseId?: string): Promise<void> {
    const writer = this.writerOf(threadId);
    const snap = this.threadsMap.get(threadId);
    const verified = this.verifiedThreadHeaders.get(threadId);
    const currentRuntimeId = verified?.runtimeId ?? snap?.summary.location.runtimeId;
    const isRuntimeSwitch = Boolean(
      choice.runtimeId && currentRuntimeId && choice.runtimeId !== currentRuntimeId,
    );

    if (isRuntimeSwitch) {
      if (!verified || verified.writer !== writer) {
        throw new Error("Verified thread header is unavailable for runtime switch");
      }
      if (verified.imported) {
        throw new Error("Imported thread is read-only");
      }
      await this.signDispatchAndAwaitAck(writer, {
        op: "thread_runtime_switch",
        thread: threadId,
        expectedRuntimeEpoch: verified.runtimeEpoch,
        runtime: choice.runtimeId,
        ...(choice.runtimeId === "agy" ? { profile: "agy_native_default" } : {}),
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.effort ? { effort: choice.effort } : {}),
        ...(choice.fast !== undefined ? { fast: choice.fast } : {}),
        ...(pauseId ? { pauseId } : {}),
      }, threadId);
      return;
    }

    await this.signDispatchAndAwaitAck(writer, {
      op: "thread_settings",
      thread: threadId,
      ...(choice.model ? { model: choice.model } : {}),
      ...(choice.effort ? { effort: choice.effort } : {}),
      ...(choice.fast !== undefined ? { fast: choice.fast } : {}),
    }, threadId);
  }

  async setThreadPermissionMode(threadId: ThreadId, mode: PermissionMode): Promise<void> {
    await this.signDispatchAndAwaitAck(this.writerOf(threadId), {
      op: "permission_mode_set",
      thread: threadId,
      mode,
    }, threadId);
  }

  private removal: DeviceRemoval | undefined;

  /** One worker per session, so that two removals never sign over each other. */
  private deviceRemoval(device: DeviceIdentity): DeviceRemoval {
    return this.removal ??= new DeviceRemoval({
      account: this.accountId,
      device,
      trustedList: () => this.list,
      connect: signal => new WebAccountClient({
        relayUrl: this.socketUrl,
        allowInsecureLoopback: this.allowInsecureLoopback,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        openSocket: this.openSocket,
      }).openDeviceProvisioningSocket(this.accountId, device, signal),
      loadJournal: () => this.localStore.getSetting(this.accountId, SETTING_DEVICE_REMOVAL),
      saveJournal: journal => this.localStore.setSetting(this.accountId, SETTING_DEVICE_REMOVAL, journal),
      cutoff: writer => this.removalCutoff(writer),
      observe: entry => new Promise((resolve, reject) => this.enqueueInbound(async () => {
        try {
          if ((this.list.head?.seq ?? 0) < entry.seq) {
            this.list.appendFromRelay(entry);
            await this.saveSetting(SETTING_DEVS_CACHE, [...this.list.entries]);
            this.emit({ type: "devices" });
            if (this.devsSynced) await this.retryAfterListChange();
          }
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error("device list"));
        }
      })),
    });
  }

  private resumeRemoval(delay = 0): void {
    if (this.closed || !this.device || !this.list.isActive(this.device.device)) return;
    this.deviceRemoval(this.device).resumeIn(delay);
  }

  /** The end of each thread that a machine wrote, as far as this device verified it. Anything after it stops counting. */
  private removalCutoff(writer: string): CutoffItem[] {
    const cutoff: CutoffItem[] = [];
    const unverified = () => new ProtocolError("cutoff_unrepresentable", "The verified thread head lacks a representable cutoff");
    const threads = new Set([
      ...[...this.keyrings].filter(([id, ring]) => id.startsWith("thr_") && ring.writer === writer).map(([id]) => id),
      ...[...this.threadsMap].filter(([, snap]) => snap.summary.location.machineId === writer).map(([id]) => id),
    ]);
    for (const threadId of threads) {
      if (this.deletedThreads.has(threadId)) continue;
      if (this.catchingUp.has(threadId) || this.snapshotStarts.has(threadId)) throw unverified();
      const { cursor, frameKey } = this.skippedFrom.get(threadId) ?? this.headOf(threadId);
      if (!cursor.lastAppliedSeq) continue;
      const keyring = this.keyrings.get(threadId);
      if (keyring?.writer !== writer || !frameKey || !keyring.forRecord(frameKey, cursor.epoch)) throw unverified();
      cutoff.push(cutoffFor(keyring, { epoch: cursor.epoch, seq: cursor.lastAppliedSeq, hash: cursor.headHash }));
    }
    return cutoff;
  }

  removeDevice(target: string): Promise<DeviceRemovalOutcome> {
    return removalOutcome(async () => {
      const { device } = this;
      if (!device || !this.devsSynced || this.state !== "connected") throw new ProtocolError("unavailable", "not connected");
      if (!this.list.isActive(device.device)) throw new ProtocolError("revoked_device", "this device was removed");
      await this.deviceRemoval(device).remove(target);
    });
  }

  readonly machineTools = new MachineTools(id => this.machinesMap.get(id), (id, change) => this.directoryCommand(id, change));

  private readonly machineChanges = new MachineChanges(
    id => this.machinesMap.get(id),
    (id, change) => this.directoryCommand(id, change),
  );

  setTaskPolicy(machineId: MachineId, edit: TaskPolicyEdit): Promise<void> {
    return this.machineChanges.setTaskPolicy(machineId, edit);
  }

  setDevelopmentPorts(machineId: MachineId, enabled: boolean): Promise<void> {
    return this.machineChanges.setDevelopmentPorts(machineId, enabled);
  }

  setTerminalsAllowed(machineId: MachineId, allowed: boolean): Promise<void> {
    return this.machineChanges.setTerminalsAllowed(machineId, allowed);
  }

  setRuntimeEnabled(machineId: MachineId, runtime: RuntimeId, enabled: boolean): Promise<void> {
    return this.machineChanges.setRuntimeEnabled(machineId, runtime, enabled);
  }

  renameMachine(machineId: MachineId, name: string): Promise<void> {
    return this.machineChanges.rename(machineId, name);
  }

  setRuntimeUpdateChecks(machineId: MachineId, enabled: boolean): Promise<void> {
    return this.machineChanges.setRuntimeUpdateChecks(machineId, enabled);
  }

  /** A command to an offline machine would wait in its mailbox and could apply long after it was given up on. */
  private onlineMachine(machineId: MachineId): Machine {
    const machine = this.machinesMap.get(machineId);
    if (!machine?.online) throw new ProtocolError("target_offline", rejectionText("target_offline"));
    return machine;
  }

  get reachesDevelopmentServers(): boolean {
    return this.link.issue === undefined;
  }

  /** A message that came straight from a machine, or the notice that one could not be handed over. */
  private receiveDirect(message: Record<string, unknown>): void {
    if (message.t === "error") {
      if (message.code !== "direct_unavailable" || typeof message.id !== "string") return;
      this.ports.undelivered(message.id);
      this.terminals.unavailable(message.id);
      return;
    }
    if (message.t !== "device_direct" || !this.device) return;
    if (isTerminalEnvelopeId((message.cmd as { id?: unknown } | undefined)?.id)) {
      // A message that doesn't verify is dropped.
      void this.terminals.receive(message).catch(() => {});
      return;
    }
    try {
      this.ports.receive(openPortMessage(message, this.list, this.device));
    } catch {
      // Not a message for the ports, or one that doesn't verify.
    }
  }

  private terminalTarget(threadId: ThreadId, instance: string): TerminalTarget | undefined {
    const thread = this.threadsMap.get(threadId)?.summary;
    const project = thread?.location.projectId;
    if (!thread || !project || thread.location.machineRemoved || isThreadHandedOver(thread)) return undefined;
    const epoch = Math.max(this.headOf(threadId).cursor.epoch, this.threadLatestPos.get(threadId)?.epoch ?? 0);
    return { thread: threadId, machine: thread.location.machineId, project, epoch, instance };
  }

  /** Whether a terminal still belongs to its thread and to the service that runs on its machine, and has a way there. */
  private terminalRoute(terminal: TerminalTarget): TerminalRouteState {
    const target = this.terminalTarget(terminal.thread, terminal.instance);
    const machine = this.machinesMap.get(terminal.machine);
    if (!target || target.machine !== terminal.machine || target.project !== terminal.project || target.epoch !== terminal.epoch ||
        !machine || machine.terminalInstance !== terminal.instance || !machine.projects.some(({ id }) => id === terminal.project)) return "stale";
    try {
      this.list.requireOpen();
      this.list.requireActive(this.device!.device, "client");
      this.list.requireActive(terminal.machine, "machine");
    } catch {
      return "stale";
    }
    if (!this.online) return { offline: "relay" };
    if (!machine.online) return { offline: "presence" };
    if (!this.link.reaches(terminal.machine)) return { offline: "direct_route" };
    return this.devsSynced ? "current" : "syncing";
  }

  private serversOf(threadId: ThreadId): { machineId: MachineId; threadId: ThreadId } {
    return { machineId: this.writerOf(threadId), threadId };
  }

  developmentServers(threadId: ThreadId): Promise<DevelopmentServer[]> {
    return this.ports.list(this.serversOf(threadId));
  }

  readDevelopmentServer(threadId: ThreadId, server: DevelopmentServer): Promise<DevelopmentServerPage> {
    return this.ports.page(this.serversOf(threadId), server);
  }

  stopDevelopmentServer(threadId: ThreadId, server: DevelopmentServer): Promise<void> {
    return this.ports.stop(this.serversOf(threadId), server);
  }

  async workspaceChanges(threadId: ThreadId): Promise<WorkspaceChanges> {
    try {
      return readWorkspaceChanges(await this.readWorkspace(threadId, { op: "git.status" }));
    } catch (err) {
      if (err instanceof ProtocolError && err.code === "not_a_repo") return { git: false, files: [], truncated: false };
      throw err;
    }
  }

  async workspaceDiff(threadId: ThreadId, file: WorkspaceChange): Promise<WorkspaceFileDiff> {
    return readWorkspaceDiff(await this.readWorkspace(threadId, { op: "git.diff", path: file.path, base: "HEAD" }), file);
  }

  private readWorkspace(threadId: ThreadId, body: { op: string; [k: string]: unknown }): Promise<Record<string, unknown>> {
    return this.directoryCommand(this.onlineMachine(this.writerOf(threadId)).id, { ...body, thread: threadId });
  }

  private async readProjectFile(threadId: ThreadId, op: FileRequest["op"], path: string): Promise<VerifiedFileResult> {
    const machine = this.onlineMachine(this.writerOf(threadId));
    const epoch = this.keyrings.get(threadId)?.current?.fromEpoch;
    if (epoch === undefined) throw new ProtocolError("not_found", rejectionText("not_found"));
    const request: FileRequest = { op, thread: threadId, epoch, path };
    const { result } = await this.signDispatchAndAwaitAck(machine.id, { ...request }, undefined, { persistOutbox: false, file: request });
    return result.file as VerifiedFileResult;
  }

  /** Null when this device or the machine may no longer read it, undefined while the thread is not known. */
  private githubAccess(threadId: ThreadId): GitHubPreviewAccess | null | undefined {
    if (this.deletedThreads.has(threadId)) return null;
    const summary = this.threadsMap.get(threadId)?.summary;
    const epoch = this.keyrings.get(threadId)?.current?.fromEpoch;
    if (!summary || epoch === undefined) return undefined;
    const { machineId, projectId = "" } = summary.location;
    if (this.device && this.devsSynced) {
      try {
        this.list.requireActive(this.device.device, "client");
        this.list.requireActive(machineId, "machine");
      } catch {
        return null;
      }
    }
    return { machine: machineId, project: projectId, epoch, online: this.online && this.machinesMap.get(machineId)?.online === true };
  }

  private async readGitHub(machineId: MachineId, request: GitHubPreviewRequest): Promise<GitHubPreview> {
    const { result } = await this.signDispatchAndAwaitAck(machineId, { ...parseGitHubPreviewRequest({ ...request }) }, undefined, {
      persistOutbox: false,
      ackTimeoutMs: Math.min(GITHUB_REQUEST_MS, Math.max(0, request.expiresAt - Date.now())),
    });
    return githubPreviewOf(result, request);
  }

  async mergePullRequest(threadId: ThreadId, target: PrDiffTarget): Promise<boolean> {
    return mergePullRequest(threadId, target, {
      pullRequest: () => this.threadsMap.get(threadId)?.summary.pullRequest,
      command: async (body, ackTimeoutMs) =>
        (await this.signDispatchAndAwaitAck(this.onlineMachine(this.writerOf(threadId)).id, body, undefined, { persistOutbox: false, ackTimeoutMs })).result,
    });
  }

  async checkoutPullRequest(threadId: ThreadId, machineId: MachineId, target: PrDiffTarget): Promise<PrCheckoutResult> {
    if (this.writerOf(threadId) !== machineId) throw new ProtocolError("stale", rejectionText("stale"));
    const machine = this.onlineMachine(machineId);
    return checkoutPullRequest(threadId, target, machine.supportsCheckoutDetails === true, async (body, ackTimeoutMs) =>
      (await this.signDispatchAndAwaitAck(machineId, body, undefined, { persistOutbox: false, ackTimeoutMs })).result);
  }

  async listFiles(threadId: ThreadId, path = ""): Promise<FileNode[]> {
    const { bytes, truncated } = await this.readProjectFile(threadId, "fs.listTree", path);
    return decodeTree(bytes, truncated, path);
  }

  async readProjectImage(threadId: ThreadId, path: string): Promise<Uint8Array> {
    return (await this.readProjectFile(threadId, "fs.readBlob", path)).bytes;
  }

  async readAttachment(threadId: ThreadId, itemId: string, attachmentId: string): Promise<Uint8Array> {
    try {
      const file = this.attachmentRefs.get(threadId)?.get(itemId)?.find(ref => ref.id === attachmentId);
      if (!file) throw new ProtocolError("attachment_not_synced", "");
      const { size, blob, fileKey, storageId, writerLocal } = file;
      if (writerLocal === true) throw new ProtocolError("attachment_writer_local", "");
      if (typeof size !== "number" || typeof blob !== "string" || typeof fileKey !== "string") {
        throw new ProtocolError("attachment_corrupted", "");
      }
      if (storageId === undefined) return await this.blobs.download(threadId, { size, blob, fileKey });
      if (typeof storageId !== "string") throw new ProtocolError("unsupported_storage", "");
      return await this.storage.downloadBlob({ size, blob, fileKey, storageId } as BlobReference);
    } catch (error) {
      throw attachmentReadError(error);
    }
  }

  async readFile(threadId: ThreadId, path: string): Promise<ProjectFile> {
    const { bytes, format, truncated } = await this.readProjectFile(threadId, "fs.readFile", path);
    return projectFile(format, bytes, truncated);
  }

  async setWorkspaceCleanup(machineId: MachineId, after: WorkspaceCleanupAfter): Promise<void> {
    await this.signDispatchAndAwaitAck(machineId, {
      op: "workspace_cleanup_settings",
      after,
    });
  }

  private startAccountSettingsSubscription(): void {
    let accountKeys = this.keyrings.get(this.accountId);
    if (!accountKeys) {
      accountKeys = new Keyring(this.accountId);
      this.keyrings.set(this.accountId, accountKeys);
    }
    this.accountSettingsSub = null;
    this.deviceProfiles ??= new DeviceProfiles({ list: this.list, accountKeys });
    this.deviceProfilesRead = false;
    this.pendingAcctMessages.length = 0;
    const sub = new AccountSettingsSubscription(
      { list: this.list, accountKeys },
      after => {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
        this.sendWire({
          v: 0,
          t: "accts",
          account: this.accountId,
          ...(after ? { after } : {}),
        });
        return true;
      },
    );
    this.accountSettingsSub = sub;
    for (const queued of this.pendingAcctMessages.splice(0)) {
      sub.receive(queued);
    }
    this.storage.refresh();
  }

  /** Seals the setting for the account's devices, and waits until the relay has stored it. */
  usageLimitChoice(): UsageLimitChoice | undefined {
    const settings = this.state === "connected" ? this.accountSettingsSub?.snapshot() : undefined;
    return settings && {
      onLimit: settings.get("settings.chat.usageLimit.onLimit")?.value === "auto" ? "auto" : "ask",
      subtasks: settings.get("settings.chat.usageLimit.subtasks")?.value !== "off",
    };
  }

  async setUsageLimitChoice({ onLimit, subtasks }: Partial<UsageLimitChoice>): Promise<void> {
    if (onLimit !== undefined) await this.publishChoice("settings.chat.usageLimit.onLimit", onLimit);
    if (subtasks !== undefined) await this.publishChoice("settings.chat.usageLimit.subtasks", subtasks ? "on" : "off");
    this.emit({ type: "devices" });
  }

  private async publishChoice(field: AccountSettingField, value: string): Promise<void> {
    const settings = this.accountSettingsSub?.snapshot();
    if (!this.hlcClock || !settings) throw new ProtocolError("offline", "未连接账号服务");
    const previous = settings.get(field);
    if (previous) this.hlcClock.observe(previous.hlc);
    await this.publishSetting(field, value, this.hlcClock.tick());
  }

  private publishStorageSetting(value: UserS3StorageConfig | null, hlc: Hlc): Promise<void> {
    return this.publishSetting(USER_S3_SETTING_FIELD, value, hlc);
  }

  private async publishSetting(setting: AccountSettingField, value: AccountSettingValue, hlc: Hlc): Promise<void> {
    const accountKeys = this.keyrings.get(this.accountId);
    if (!this.device || !accountKeys || this.state !== "connected") throw new ProtocolError("offline", "未连接账号服务");
    if (this.pendingSetting) throw new ProtocolError("busy", "上一次修改还没有完成");
    let settle!: (error?: ProtocolError) => void;
    const stored = new Promise<void>((resolve, reject) => { settle = error => error ? reject(error) : resolve(); });
    stored.catch(() => {});
    const envelope = await stageAccountSetting({ list: this.list, accountKeys }, {
      update: async ({ account, author, field }, stage) => {
        let staged!: AccountSettingEnvelope;
        await this.localStore.updateSetting(null, `acct/v0/${account}/${author}/${field}`,
          previous => staged = stage(previous ?? undefined));
        return staged;
      },
    }, this.device, setting, { value, hlc });
    const pending = { envelope, settle };
    this.pendingSetting = pending;
    const timer = setTimeout(() => settle(new ProtocolError("timeout", "账号服务没有确认")), SETTING_ACK_MS);
    try {
      if (!this.sendWire({ ...envelope })) throw new ProtocolError("offline", "未连接账号服务");
      await stored;
    } finally {
      clearTimeout(timer);
      if (this.pendingSetting === pending) this.pendingSetting = null;
    }
  }

  /** Reads names that waited for a key, and tells the account what this browser is called. */
  private async settleDeviceProfiles(): Promise<void> {
    const profiles = this.deviceProfiles;
    if (!profiles) return;
    if (profiles.retryWaiting()) this.emit({ type: "devices" });
    const ctx = { list: this.list, accountKeys: this.keyrings.get(this.accountId)! };
    const next = this.device && this.deviceProfilesRead ? profiles.next(this.device.device, this.ownProfile) : null;
    if (!next || !this.device) return;
    let envelope: ReturnType<typeof sealDeviceProfile>;
    try {
      // Another tab of this browser is the same device: each revision is taken once, and before it is sent.
      let rev = next.rev;
      await this.localStore.updateSetting(this.accountId, SETTING_DEVICE_PROFILE_REV, stored => {
        const used = stored as { key?: unknown; rev?: unknown } | null | undefined;
        if (used?.key === next.key && typeof used.rev === "number") rev = Math.max(rev, used.rev + 1);
        return { key: next.key, rev };
      });
      envelope = sealDeviceProfile(ctx, this.device, this.ownProfile, rev, Date.now());
    } catch {
      return; // Storage is closed, or this device was just removed. The next connection tries again.
    }
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.sendWire(envelope as unknown as Record<string, unknown>);
    profiles.receive(envelope);
  }

  private resolveUserS3Config(storageId: string): UserS3StorageConfig | null {
    const snap = this.accountSettingsSub?.snapshot();
    if (!snap) return null;
    const state = readUserS3StorageSetting(snap);
    if (state.status !== "configured") return null;
    // Allow reads even when `enabled === false` (paused) so historical BYOS artifacts remain viewable.
    return state.config.storageId === storageId ? state.config : null;
  }

  private userS3Client(storageId: string): Pick<UserS3Client, "downloadBlob"> | undefined {
    const config = this.resolveUserS3Config(storageId);
    if (!config) return undefined;
    return this.s3ClientFactory?.(config)
      ?? new UserS3Client(config, { ...(this.fetchImpl ? { fetch: this.fetchImpl as typeof fetch } : {}) });
  }

  artifactSite(threadId: ThreadId, artifactId: string): ArtifactSite | undefined {
    return this.artifactSites.get(`${threadId}:${artifactId}`);
  }

  async loadArtifactPreview(threadId: ThreadId, artifactId: string): Promise<void> {
    const artKey = `${threadId}:${artifactId}`;
    const snap = this.threadsMap.get(threadId);
    const current = snap?.items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === artifactId);
    if (!snap || !current || current.state !== "active") {
      throw new ProtocolError("not_found", "未找到可预览的产物");
    }
    if (current.previewHtml !== undefined || current.previewText !== undefined) {
      return;
    }
    const verified = this.verifiedArtifacts.get(artKey);
    if (!verified || verified.threadId !== threadId) {
      throw new ProtocolError("unavailable", "该产物的正文尚未同步到此客户端，暂无法在此预览");
    }
    const data = verified.data;
    const isSite = data.artifactKind === "site";
    const isHtml = data.artifactKind === "html";
    const isTextLike =
      data.artifactKind === "markdown" ||
      data.artifactKind === "text";
    if (!isSite && !isHtml && !isTextLike) {
      throw new ProtocolError("unsupported", `暂不支持在 Web 端内联预览 ${data.artifactKind} 类型产物`);
    }
    const maxBytes = isSite ? MAX_WEB_SITE_ARCHIVE_BYTES : MAX_WEB_SINGLE_ARTIFACT_BYTES;
    if (data.bytes > maxBytes) {
      const limitMb = Math.round(maxBytes / (1024 * 1024));
      throw new ProtocolError("too_large", `产物超过 ${limitMb} MB 安全上限，暂不支持在 Web 端内联预览`);
    }
    if (!data.storageId && this.state !== "connected") {
      throw new ProtocolError("disconnected", "未连接中继，恢复连接后可加载产物");
    }
    const inFlight = this.artifactPreviewLoads.get(artKey);
    if (inFlight) return inFlight;

    const loadTask = (async () => {
      let plaintext: Uint8Array;
      if (data.storageId) {
        const s3Client = this.userS3Client(data.storageId);
        if (!s3Client) {
          throw new ProtocolError(
            "unsupported",
            "该产物存储在个人对象存储中，当前账号未同步匹配的对象存储配置（或配置已移除）。",
          );
        }
        try {
          plaintext = await s3Client.downloadBlob({
            size: data.bytes,
            blob: data.blob,
            fileKey: data.fileKey,
            storageId: data.storageId,
          });
        } catch (err) {
          if (err instanceof ProtocolError) throw err;
          if (err instanceof S3ClientError) {
            if (err.code === "integrity_failed") {
              throw new ProtocolError("integrity", "对象存储产物密文完整性校验失败，已阻止显示");
            }
            if (err.code === "size_exceeded") {
              throw new ProtocolError("too_large", "对象存储产物超出声明体积上限，已阻止显示");
            }
            if (err.code === "object_not_found") {
              throw new ProtocolError("not_found", "对象存储中未找到该产物文件");
            }
            if (err.code === "network_error" || err.code === "timeout") {
              throw new ProtocolError(
                "unavailable",
                "无法从个人对象存储拉取该产物（请确认存储桶允许当前 Web 域名跨域读取 CORS 且网络可达）",
              );
            }
            throw new ProtocolError("unavailable", err.message);
          }
          throw new ProtocolError("unavailable", err instanceof Error ? err.message : "对象存储读取失败");
        }
      } else {
        try {
          plaintext = await this.blobs.download(threadId, {
            size: data.bytes,
            blob: data.blob,
            fileKey: data.fileKey,
          });
        } catch (err) {
          if (err instanceof ProtocolError) throw err;
          if (err instanceof BlobIntegrityError) {
            throw new ProtocolError("integrity", "产物内容完整性校验失败，已阻止显示");
          }
          if (err instanceof BlobNotFoundError) {
            throw new ProtocolError("not_found", "未找到该产物文件或已过期");
          }
          if (err instanceof BlobQuotaError) {
            throw new ProtocolError("unavailable", "产物存储配额受限，暂无法加载");
          }
          if (err instanceof BlobStorageUnavailableError || err instanceof BlobNetworkError) {
            throw new ProtocolError("unavailable", "暂无法从中继存储下载该产物，请稍后重试");
          }
          throw new ProtocolError("unavailable", err instanceof Error ? err.message : "产物下载失败");
        }
      }

      if (plaintext.byteLength !== data.bytes || b64u(sha256(plaintext)) !== data.sha256) {
        throw new ProtocolError("integrity", "产物内容完整性校验失败，已阻止显示");
      }
      if (this.closed) return;

      let previewHtml: string | undefined;
      let previewText: string | undefined;
      if (isSite) {
        const compiled = await compileStaticSiteBundle(plaintext, {
          ...(data.entry ? { entry: data.entry } : {}),
        });
        previewHtml = compiled.html;
        rememberSite(this.artifactSites, artKey, { version: data.version, archive: plaintext, entry: compiled.entry });
      } else if (isHtml) {
        previewHtml = new TextDecoder("utf-8", { fatal: false }).decode(plaintext);
      } else {
        previewText = new TextDecoder("utf-8", { fatal: false }).decode(plaintext);
      }

      if (this.closed) return;
      const latestSnap = this.threadsMap.get(threadId);
      const latestItem = latestSnap?.items.find(
        (i): i is ArtifactItem => i.kind === "artifact" && i.id === artifactId,
      );
      if (!latestItem || latestItem.state !== "active" || latestItem.version !== data.version) {
        return;
      }
      if (previewHtml !== undefined) {
        latestItem.previewHtml = previewHtml;
      } else if (previewText !== undefined) {
        latestItem.previewText = previewText;
      }
      this.emit({ type: "thread", threadId });
    })();

    this.artifactPreviewLoads.set(artKey, loadTask);
    try {
      await loadTask;
    } finally {
      if (this.artifactPreviewLoads.get(artKey) === loadTask) {
        this.artifactPreviewLoads.delete(artKey);
      }
    }
  }

  async replyArtifact(threadId: ThreadId, reply: ArtifactReply): Promise<ArtifactReplyReceipt> {
    const machine = this.writerOf(threadId);
    reachableMachine(this.machinesMap.get(machine));
    return readArtifactReplyReceipt(await this.directoryCommand(machine, { ...artifactReplyCommand(threadId, reply) }), threadId);
  }

  async deleteArtifact(threadId: ThreadId, artifactId: string): Promise<void> {
    const machine = this.writerOf(threadId);
    reachableMachine(this.machinesMap.get(machine));
    checkArtifactDeleted(await this.directoryCommand(machine, { ...artifactDeleteCommand(threadId, artifactId) }), threadId);
  }

  async refreshUsage(machineId?: MachineId): Promise<void> {
    if (this.state !== "connected") {
      throw new ProtocolError("disconnected", "未连接中继");
    }
    const targets = machineId
      ? (() => {
          const m = this.machinesMap.get(machineId);
          return m && m.online ? [m] : [];
        })()
      : [...this.machinesMap.values()].filter(m => m.online);
    if (targets.length === 0) {
      throw new ProtocolError("offline", "机器离线");
    }
    // One slow machine must not hold back the others.
    const results = await Promise.allSettled(
      targets.map(machine => this.signDispatchAndAwaitAck(machine.id, { op: "quota_refresh" })),
    );
    const failed = results.find(result => result.status === "rejected");
    if (failed && results.every(result => result.status === "rejected")) throw failed.reason;
  }

  allowUsage(machineId: MachineId, runtimes: readonly RuntimeId[], allowed = true): Promise<void> {
    return this.machineChanges.allowUsage(machineId, runtimes, allowed);
  }

  async refreshRuntimes(machineId: MachineId): Promise<void> {
    if (this.state !== "connected") {
      throw new ProtocolError("disconnected", "未连接中继");
    }
    const m = this.machinesMap.get(machineId);
    if (!m || !m.online) {
      throw new ProtocolError("offline", "机器离线");
    }
    await this.signDispatchAndAwaitAck(machineId, { op: "runtime_refresh" });
  }

  getWebPushCapability(): { supported: boolean; vapidPublicKey?: string } {
    return {
      supported: this.pushWebSupported,
      ...(this.pushVapidPublicKey ? { vapidPublicKey: this.pushVapidPublicKey } : {}),
    };
  }

  getRegisteredWebPush(): WebPushRegistrationPayload | null {
    return this.registeredWebPush;
  }

  isWebPushSessionStale(): boolean {
    return this.pushWireTainted;
  }

  /** Establishes a fresh relay connection when a prior push ACK timed out on the old socket. */
  async reconnectForWebPush(): Promise<boolean> {
    if (this.closed || !this.device) return false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const prev = this.socket;
    this.socket = null;
    this.pushWireTainted = false;
    this.settlePendingPush(false);
    if (prev) {
      try {
        prev.close(1000, "push_retry_refresh");
      } catch {
        // Ignore close errors.
      }
    }
    this.reconnectAttempt = 0;
    this.connect();
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        unsub();
        resolve(false);
      }, this.pushAckTimeoutMs);
      const unsub = this.subscribe(ev => {
        if (ev.type === "connection" && ev.state === "connected" && !this.pushWireTainted) {
          clearTimeout(timer);
          unsub();
          resolve(true);
        } else if (ev.type === "auth_error") {
          clearTimeout(timer);
          unsub();
          resolve(false);
        }
      });
    });
  }

  async registerWebPush(subscription: WebPushRegistrationPayload | null): Promise<boolean> {
    if (this.closed || this.state !== "connected" || this.pushWireTainted || !this.socket) return false;
    if (subscription !== null && this.authenticatedOnce && !this.pushWebSupported) {
      return false;
    }
    return this.sendPushRegistration(buildWebPushRegisterMessage(subscription), ok => {
      if (ok) this.registeredWebPush = subscription;
      return ok;
    });
  }

  private sendPushRegistration<T>(
    message: Record<string, unknown>,
    outcome: (ok: boolean, code?: string) => T,
  ): Promise<T> {
    const targetSocket = this.socket;
    this.settlePendingPush(false);
    if (!targetSocket || !this.sendWire(message)) return Promise.resolve(outcome(false));
    return new Promise<T>(resolve => {
      const timer = setTimeout(() => {
        // Because a push registration and `push_registered` lack a wire correlation ID, taint this
        // socket until a fresh WebSocket session connects so a late ACK from this timed-out request
        // can NEVER falsely settle a later registration attempt.
        if (this.socket === targetSocket) {
          this.pushWireTainted = true;
        }
        this.settlePendingPush(false);
      }, this.pushAckTimeoutMs);
      this.pendingPushAck = { settle: (ok, code) => resolve(outcome(ok, code)), timer, socket: targetSocket };
    });
  }

  /** Whether the server can deliver to the installed iOS app. False until the first connection. */
  nativePushSupported(): boolean {
    return this.apnsSupported;
  }

  /** Replaces this device's APNs registration. Null takes the device off the server's list. */
  async registerNativePush(token: string | null): Promise<NativePushOutcome> {
    if (this.closed || this.state !== "connected" || this.pushWireTainted || !this.socket) return "unavailable";
    return this.sendPushRegistration(
      { v: 0, t: "push_register", notification: token, activity: null, update: null },
      (ok, code) => (ok ? "registered" : code === "push_token_in_use" ? "token_in_use" : "unavailable"),
    );
  }

  // ---- P0 (1)-(4) & P1 (5), (8): Encrypted Automation & Browser Share Commands ----

  private clearAllAutomationCaches(): void {
    this.wakeJobsByMachine.clear();
    this.webhooksByMachine.clear();
    this.plansByMachine.clear();
    this.decisionsByMachine.clear();
    this.watchesByMachine.clear();
    this.browserSharesByMachine.clear();
    this.wakeOwnerMachine.clear();
    this.webhookOwnerMachine.clear();
    this.planOwnerMachine.clear();
    this.decisionOwnerMachine.clear();
    this.watchOwnerMachine.clear();
    this.browserShareOwnerMachine.clear();
    this.planConfirmationsById.clear();
    this.watchOutcomesById.clear();
    this.automationHydratedEpoch.clear();
    this.automationHydrationInFlight.clear();
    this.wakeRefreshInFlight.clear();
    this.wakeMutationGenByMachine.clear();
  }

  private pruneInactiveAutomationMachines(): void {
    let changed = false;
    const allMaps: Array<[Map<MachineId, Array<{ id: string }>>, Map<string, MachineId>]> = [
      [this.wakeJobsByMachine as Map<MachineId, Array<{ id: string }>>, this.wakeOwnerMachine],
      [this.webhooksByMachine as Map<MachineId, Array<{ id: string }>>, this.webhookOwnerMachine],
      [this.plansByMachine as Map<MachineId, Array<{ id: string }>>, this.planOwnerMachine],
      [this.decisionsByMachine as Map<MachineId, Array<{ id: string }>>, this.decisionOwnerMachine],
      [this.watchesByMachine as Map<MachineId, Array<{ id: string }>>, this.watchOwnerMachine],
      [this.browserSharesByMachine as Map<MachineId, Array<{ id: string }>>, this.browserShareOwnerMachine],
    ];
    for (const [byMachine, ownerMap] of allMaps) {
      for (const [machineId, items] of [...byMachine.entries()]) {
        if (!this.list.isActive(machineId)) {
          byMachine.delete(machineId);
          for (const item of items) {
            if (ownerMap.get(item.id) === machineId) {
              ownerMap.delete(item.id);
            }
          }
          this.automationHydratedEpoch.delete(machineId);
          this.wakeMutationGenByMachine.delete(machineId);
          changed = true;
        }
      }
    }
    if (changed) this.emit({ type: "automation" });
  }

  private isRecordObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  private requireAckRecord<T extends { id: string }>(
    result: Record<string, unknown>,
    field: string,
    op: string,
  ): T {
    const raw = result[field];
    if (!this.isRecordObject(raw) || typeof raw.id !== "string" || raw.id.trim().length === 0) {
      throw new ProtocolError("invalid_ack", `${op} 确认响应缺少有效的 ${field} 记录`);
    }
    return raw as unknown as T;
  }

  private requireAckRecordArray<T extends { id: string }>(
    result: Record<string, unknown>,
    field: string,
    op: string,
  ): T[] {
    const raw = result[field];
    if (!Array.isArray(raw)) {
      throw new ProtocolError("invalid_ack", `${op} 确认响应缺少有效的 ${field} 列表`);
    }
    for (const item of raw) {
      if (!this.isRecordObject(item) || typeof item.id !== "string" || item.id.trim().length === 0) {
        throw new ProtocolError("invalid_ack", `${op} 确认响应中的 ${field} 包含无效记录`);
      }
    }
    return raw as unknown as T[];
  }

  private requireAckDeleted(result: Record<string, unknown>, op: string): void {
    if (result.deleted !== true) {
      throw new ProtocolError("invalid_ack", `${op} 确认响应未确认删除成功`);
    }
  }

  private parsePlanConfirmationOutcome(
    result: Record<string, unknown>,
  ): PlanConfirmOutcomeRecord {
    const rawConf = result.confirmation;
    if (!this.isRecordObject(rawConf)) {
      throw new ProtocolError("invalid_ack", "plan_lifecycle_confirm 确认响应缺少 confirmation 字段");
    }
    if (typeof rawConf.executed !== "boolean") {
      throw new ProtocolError("invalid_ack", "plan_lifecycle_confirm 的 confirmation.executed 必须为布尔值");
    }
    if (typeof rawConf.confirmationDigest !== "string" || !rawConf.confirmationDigest.trim()) {
      throw new ProtocolError("invalid_ack", "plan_lifecycle_confirm 缺少 confirmationDigest");
    }
    const plan = this.requireAckRecord<PlanLifecycleRecord>(
      { plan: result.plan ?? rawConf.plan },
      "plan",
      "plan_lifecycle_confirm",
    );
    if (this.isRecordObject(rawConf.plan) && typeof rawConf.plan.id === "string" && rawConf.plan.id !== plan.id) {
      throw new ProtocolError("invalid_ack", "plan_lifecycle_confirm 的 plan 与 confirmation.plan 不一致");
    }
    return {
      plan,
      executed: rawConf.executed,
      confirmationDigest: rawConf.confirmationDigest,
    };
  }

  private parseWatchEventOutcome(raw: unknown, op: string): WatchEventOutcomeRecord {
    if (!this.isRecordObject(raw) || typeof raw.action !== "string") {
      throw new ProtocolError("invalid_ack", `${op} 确认响应缺少有效的 watchOutcome`);
    }
    const action = raw.action;
    if (action === "still_waiting") {
      const watch = this.requireAckRecord<DeliveryWatchRecord>(raw, "watch", op);
      const rawRetry = raw.retryAfterMs !== undefined ? raw.retryAfterMs : raw.retry_after_ms;
      const retryAfterMs =
        rawRetry === undefined || rawRetry === null || typeof rawRetry === "number"
          ? (rawRetry as number | null | undefined)
          : undefined;
      return { action, watch, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    }
    if (action === "continue_once") {
      const watch = this.requireAckRecord<DeliveryWatchRecord>(raw, "watch", op);
      if (typeof raw.passed !== "boolean") {
        throw new ProtocolError("invalid_ack", `${op} 的 watchOutcome.passed 必须为布尔值`);
      }
      if (!this.isRecordObject(raw.authority)) {
        throw new ProtocolError("invalid_ack", `${op} 的 watchOutcome 缺少 authority`);
      }
      return {
        action,
        watch,
        passed: raw.passed,
        authority: raw.authority as unknown as DeliveryWatchRecord["authority"],
      };
    }
    if (action === "ignored_stale_commit") {
      const expectedCommit = raw.expectedCommit ?? raw.expected_commit;
      const receivedCommit = raw.receivedCommit ?? raw.received_commit;
      if (typeof expectedCommit !== "string" || typeof receivedCommit !== "string") {
        throw new ProtocolError("invalid_ack", `${op} 的 watchOutcome 缺少提交哈希比对字段`);
      }
      return { action, expectedCommit, receivedCommit };
    }
    if (action === "ignored_mismatch") {
      if (typeof raw.reason !== "string") {
        throw new ProtocolError("invalid_ack", `${op} 的 watchOutcome 缺少不匹配原因`);
      }
      return { action, reason: raw.reason };
    }
    if (action === "ignored_duplicate" || action === "ignored_cancelled") {
      const watch = this.requireAckRecord<DeliveryWatchRecord>(raw, "watch", op);
      return { action, watch };
    }
    throw new ProtocolError("invalid_ack", `${op} 返回了未知的 watchOutcome.action: ${action}`);
  }

  private applyWatchOutcome(
    target: MachineId,
    watchIdHint: string | undefined,
    outcome: WatchEventOutcomeRecord,
  ): void {
    if ("watch" in outcome) {
      this.upsertMachineRecord(this.watchesByMachine, this.watchOwnerMachine, target, outcome.watch);
      this.watchOutcomesById.set(outcome.watch.id, outcome);
      if (outcome.action === "continue_once" && outcome.watch.planId) {
        // Refresh plan slice in background because daemon synced watch outcome into the linked Plan.
        void this.signDispatchAndAwaitAck(target, { op: "plan_lifecycle_list" })
          .then(({ result }) => {
            const plans = this.requireAckRecordArray<PlanLifecycleRecord>(result, "plans", "plan_lifecycle_list");
            this.replaceMachineSlice(this.plansByMachine, this.planOwnerMachine, target, plans);
            this.emit({ type: "automation" });
          })
          .catch(() => {
            // Non-fatal; explicit refreshAutomation can reconcile later.
          });
      }
    } else if (watchIdHint) {
      this.watchOutcomesById.set(watchIdHint, outcome);
    }
  }

  private assertActiveTargetMachine(machineId: MachineId | undefined, context: string): MachineId {
    if (!machineId || typeof machineId !== "string" || !machineId.trim() || !this.list.isActive(machineId)) {
      throw new ProtocolError("unknown_target_machine", `无法将 ${context} 路由到未知或未激活的机器`);
    }
    return machineId;
  }

  private resolveAuthoritativeTarget(
    entityKind: string,
    id: string,
    ownerMap: Map<string, MachineId>,
    fallbackThreadId?: ThreadId,
  ): MachineId {
    const owned = ownerMap.get(id);
    if (owned && this.list.isActive(owned)) {
      return owned;
    }
    if (fallbackThreadId && this.threadsMap.has(fallbackThreadId)) {
      const writer = this.writerOf(fallbackThreadId);
      if (this.list.isActive(writer)) {
        return writer;
      }
    }
    throw new ProtocolError(
      "unknown_target_machine",
      `无法确定 ${entityKind}（${id}）所属的执行机器，请先同步机器自动化状态`,
    );
  }

  private replaceMachineSlice<T extends { id: string }>(
    byMachine: Map<MachineId, T[]>,
    ownerMap: Map<string, MachineId>,
    machineId: MachineId,
    records: T[],
  ): void {
    const prev = byMachine.get(machineId) ?? [];
    for (const item of prev) {
      if (ownerMap.get(item.id) === machineId) {
        ownerMap.delete(item.id);
      }
    }
    const copy = records.map(r => ({ ...r }));
    byMachine.set(machineId, copy);
    for (const item of copy) {
      ownerMap.set(item.id, machineId);
    }
  }

  private upsertMachineRecord<T extends { id: string }>(
    byMachine: Map<MachineId, T[]>,
    ownerMap: Map<string, MachineId>,
    machineId: MachineId,
    record: T,
  ): void {
    const current = byMachine.get(machineId) ?? [];
    const next = [{ ...record }, ...current.filter(item => item.id !== record.id)];
    byMachine.set(machineId, next);
    ownerMap.set(record.id, machineId);
  }

  private removeMachineRecord<T extends { id: string }>(
    byMachine: Map<MachineId, T[]>,
    ownerMap: Map<string, MachineId>,
    machineId: MachineId,
    id: string,
  ): void {
    const current = byMachine.get(machineId);
    if (current) {
      byMachine.set(machineId, current.filter(item => item.id !== id));
    }
    if (ownerMap.get(id) === machineId) {
      ownerMap.delete(id);
    }
  }

  private findOwnedRecord<T extends { id: string }>(
    byMachine: Map<MachineId, T[]>,
    ownerMap: Map<string, MachineId>,
    id: string,
  ): { machineId: MachineId; record: T } | undefined {
    const machineId = ownerMap.get(id);
    if (!machineId) return undefined;
    const record = (byMachine.get(machineId) ?? []).find(item => item.id === id);
    return record ? { machineId, record } : undefined;
  }

  private flattenMachineRecords<T>(byMachine: Map<MachineId, T[]>): T[] {
    const out: T[] = [];
    for (const items of byMachine.values()) {
      for (const item of items) {
        out.push(item);
      }
    }
    return out;
  }

  private scheduleMachineAutomationHydration(machineId: MachineId): void {
    if (this.closed || !this.device || !this.devsSynced) return;
    if (!this.list.isActive(machineId)) return;
    const epoch = this.automationConnectionEpoch;
    if (this.automationHydratedEpoch.get(machineId) === epoch) return;
    if (this.automationHydrationInFlight.has(machineId)) return;
    this.automationHydrationInFlight.add(machineId);
    void this.hydrateSingleMachineAutomation(machineId, epoch, false).finally(() => {
      this.automationHydrationInFlight.delete(machineId);
    });
  }

  private bumpWakeMutationGen(machineId: MachineId): void {
    this.wakeMutationGenByMachine.set(machineId, (this.wakeMutationGenByMachine.get(machineId) ?? 0) + 1);
  }

  private async hydrateSingleMachineAutomation(
    machineId: MachineId,
    epoch: number,
    strict: boolean,
  ): Promise<void> {
    if (this.closed || !this.device || !this.list.isActive(machineId)) return;
    const wakeStartGen = this.wakeMutationGenByMachine.get(machineId) ?? 0;
    const queries: Array<{
      op: string;
      field: string;
      apply: (rows: Array<{ id: string }>) => void;
    }> = [
      {
        op: "wake_list",
        field: "jobs",
        apply: rows => {
          if ((this.wakeMutationGenByMachine.get(machineId) ?? 0) !== wakeStartGen) return;
          this.replaceMachineSlice(this.wakeJobsByMachine, this.wakeOwnerMachine, machineId, rows as WakeJobRecord[]);
        },
      },
      {
        op: "webhook_list",
        field: "webhooks",
        apply: rows => this.replaceMachineSlice(this.webhooksByMachine, this.webhookOwnerMachine, machineId, rows as WebhookBindingRecord[]),
      },
      {
        op: "plan_lifecycle_list",
        field: "plans",
        apply: rows => this.replaceMachineSlice(this.plansByMachine, this.planOwnerMachine, machineId, rows as PlanLifecycleRecord[]),
      },
      {
        op: "child_decision_list",
        field: "decisions",
        apply: rows => this.replaceMachineSlice(this.decisionsByMachine, this.decisionOwnerMachine, machineId, rows as ChildDecisionRecord[]),
      },
      {
        op: "delivery_watch_list",
        field: "watches",
        apply: rows => this.replaceMachineSlice(this.watchesByMachine, this.watchOwnerMachine, machineId, rows as DeliveryWatchRecord[]),
      },
      {
        op: "browser_share_list",
        field: "sessions",
        apply: rows => this.replaceMachineSlice(this.browserSharesByMachine, this.browserShareOwnerMachine, machineId, rows as BrowserShareSessionRecord[]),
      },
    ];

    let anyUpdated = false;
    let anySucceeded = false;
    const results = await Promise.all(
      queries.map(async q => {
        try {
          const { result } = await this.signDispatchAndAwaitAck(
            machineId,
            { op: q.op },
            undefined,
            { persistOutbox: false },
          );
          const rows = this.requireAckRecordArray<{ id: string }>(result, q.field, q.op);
          return { ok: true as const, q, rows };
        } catch (err) {
          return { ok: false as const, q, err };
        }
      }),
    );

    if (this.closed || this.automationConnectionEpoch !== epoch) return;

    for (const entry of results) {
      if (entry.ok) {
        entry.q.apply(entry.rows);
        anyUpdated = true;
        anySucceeded = true;
      } else if (strict) {
        throw entry.err;
      }
    }

    if (anySucceeded) {
      this.automationHydratedEpoch.set(machineId, epoch);
    }
    if (anyUpdated) {
      this.emit({ type: "automation" });
    }
  }

  /**
   * Explicitly refreshes authoritative automation lists (`wake`, `webhook`, `plan`,
   * `child_decision`, `delivery_watch`, `browser_share`) from `machineId` (or all
   * currently online active machines when omitted).
   */
  async refreshAutomation(machineId?: MachineId): Promise<void> {
    if (machineId !== undefined) {
      const target = this.assertActiveTargetMachine(machineId, "refreshAutomation");
      await this.hydrateSingleMachineAutomation(target, this.automationConnectionEpoch, true);
      return;
    }
    const targets = [...this.machinesMap.values()]
      .filter(m => m.online && this.list.isActive(m.id))
      .map(m => m.id);
    await Promise.all(
      targets.map(id => this.hydrateSingleMachineAutomation(id, this.automationConnectionEpoch, true)),
    );
  }

  wakeJobs(): WakeJobRecord[] {
    return this.flattenMachineRecords(this.wakeJobsByMachine);
  }

  private refreshSingleMachineWakeJobs(machineId: MachineId): Promise<void> {
    if (this.closed || !this.device || this.state !== "connected" || !this.devsSynced) {
      return Promise.resolve();
    }
    if (!this.list.isActive(machineId) || this.machinesMap.get(machineId)?.online !== true) {
      return Promise.resolve();
    }
    const existing = this.wakeRefreshInFlight.get(machineId);
    if (existing) return existing;
    if (this.automationHydrationInFlight.has(machineId)) {
      return Promise.resolve();
    }

    const epoch = this.automationConnectionEpoch;
    const startMutGen = this.wakeMutationGenByMachine.get(machineId) ?? 0;
    const task = (async () => {
      const { result } = await this.signDispatchAndAwaitAck(
        machineId,
        { op: "wake_list" },
        undefined,
        { persistOutbox: false },
      );
      const rows = this.requireAckRecordArray<WakeJobRecord>(result, "jobs", "wake_list");
      if (this.closed || this.automationConnectionEpoch !== epoch || !this.list.isActive(machineId)) {
        return;
      }
      if ((this.wakeMutationGenByMachine.get(machineId) ?? 0) !== startMutGen) {
        return;
      }
      const prevJson = JSON.stringify(this.wakeJobsByMachine.get(machineId) ?? []);
      this.replaceMachineSlice(this.wakeJobsByMachine, this.wakeOwnerMachine, machineId, rows);
      const nextJson = JSON.stringify(this.wakeJobsByMachine.get(machineId) ?? []);
      if (prevJson !== nextJson) {
        this.emit({ type: "automation" });
      }
    })();

    this.wakeRefreshInFlight.set(machineId, task);
    return task.finally(() => {
      if (this.wakeRefreshInFlight.get(machineId) === task) {
        this.wakeRefreshInFlight.delete(machineId);
      }
    });
  }

  /**
   * Reconciles authoritative Wake jobs via read-only `wake_list` only (`persistOutbox: false`).
   * Coalesces concurrent refreshes per machine, never refreshes unrelated automation lists,
   * never enqueues persistent outbox records, and never runs local Wake execution.
   */
  async refreshWakeJobs(machineId?: MachineId): Promise<void> {
    if (this.closed || !this.device || this.state !== "connected" || !this.devsSynced) {
      return;
    }
    if (machineId !== undefined) {
      await this.refreshSingleMachineWakeJobs(machineId);
      return;
    }
    const targets = [...this.machinesMap.values()]
      .filter(m => m.online && this.list.isActive(m.id))
      .map(m => m.id);
    if (targets.length === 0) return;
    await Promise.allSettled(targets.map(id => this.refreshSingleMachineWakeJobs(id)));
  }

  async scheduleWake(input: ScheduleWakeInput): Promise<WakeJobRecord> {
    const target = this.assertActiveTargetMachine(input.machineId, "wake_schedule");
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      {
        op: "wake_schedule",
        thread: input.threadId,
        machineId: target,
        title: input.title,
        kind: input.kind,
        ...(input.action ? { action: input.action } : {}),
        ...(input.continuationPrompt ? { continuationPrompt: input.continuationPrompt } : {}),
        timezone: input.timezone,
        ...(input.runAtMs !== undefined ? { runAtMs: input.runAtMs } : {}),
        ...(input.delayMs !== undefined ? { delayMs: input.delayMs } : {}),
        ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
        ...(input.cronExpr ? { cronExpr: input.cronExpr } : {}),
        ...(input.misfirePolicy ? { misfirePolicy: input.misfirePolicy } : {}),
        ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
        ...(input.minIntervalMs !== undefined ? { minIntervalMs: input.minIntervalMs } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
      },
      input.threadId,
    );
    const job = this.requireAckRecord<WakeJobRecord>(result, "job", "wake_schedule");
    this.bumpWakeMutationGen(target);
    this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, job);
    this.emit({ type: "automation" });
    return job;
  }

  async pauseWake(jobId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, jobId);
    const target = this.resolveAuthoritativeTarget("定时唤醒", jobId, this.wakeOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(target, { op: "wake_pause", jobId }, owned?.record.threadId);
    const job = this.requireAckRecord<WakeJobRecord>(result, "job", "wake_pause");
    this.bumpWakeMutationGen(target);
    this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, job);
    this.emit({ type: "automation" });
  }

  async resumeWake(jobId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, jobId);
    const target = this.resolveAuthoritativeTarget("定时唤醒", jobId, this.wakeOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(target, { op: "wake_resume", jobId }, owned?.record.threadId);
    const job = this.requireAckRecord<WakeJobRecord>(result, "job", "wake_resume");
    this.bumpWakeMutationGen(target);
    this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, job);
    this.emit({ type: "automation" });
  }

  async cancelWake(jobId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, jobId);
    const target = this.resolveAuthoritativeTarget("定时唤醒", jobId, this.wakeOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(target, { op: "wake_cancel", jobId }, owned?.record.threadId);
    const job = this.requireAckRecord<WakeJobRecord>(result, "job", "wake_cancel");
    this.bumpWakeMutationGen(target);
    this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, job);
    this.emit({ type: "automation" });
  }

  async deleteWake(jobId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, jobId);
    const target = this.resolveAuthoritativeTarget("定时唤醒", jobId, this.wakeOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(target, { op: "wake_delete", jobId }, owned?.record.threadId);
    this.requireAckDeleted(result, "wake_delete");
    this.bumpWakeMutationGen(target);
    this.removeMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, jobId);
    this.emit({ type: "automation" });
  }

  webhookBindings(): WebhookBindingRecord[] {
    return this.flattenMachineRecords(this.webhooksByMachine);
  }

  async createWebhook(input: CreateWebhookInput): Promise<WebhookBindingRecord> {
    const target = this.assertActiveTargetMachine(input.machineId, "webhook_create");
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      {
        op: "webhook_create",
        thread: input.threadId,
        name: input.name,
        secret: input.secret,
        allowedEvents: input.allowedEvents,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.rateLimitPerMin !== undefined ? { rateLimitPerMin: input.rateLimitPerMin } : {}),
      },
      input.threadId,
    );
    const binding = this.requireAckRecord<WebhookBindingRecord>(result, "webhook", "webhook_create");
    this.upsertMachineRecord(this.webhooksByMachine, this.webhookOwnerMachine, target, binding);
    this.emit({ type: "automation" });
    return binding;
  }

  async ingestWebhook(input: IngestWebhookInput): Promise<WebhookIngestOutcomeRecord> {
    const owned = this.findOwnedRecord(this.webhooksByMachine, this.webhookOwnerMachine, input.bindingId);
    const target = this.resolveAuthoritativeTarget(
      "Webhook",
      input.bindingId,
      this.webhookOwnerMachine,
      owned?.record.threadId,
    );
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      {
        op: "webhook_ingest",
        bindingId: input.bindingId,
        deliveryId: input.deliveryId,
        eventType: input.eventType,
        timestampMs: input.timestampMs,
        signature: input.signature,
        body: input.body,
      },
      owned?.record.threadId,
    );
    const rawIngest = result.result;
    if (!this.isRecordObject(rawIngest)) {
      throw new ProtocolError("invalid_ack", "webhook_ingest 确认响应缺少有效的 result 字段");
    }
    let ingestResult: WebhookIngestResultRecord;
    if (
      (rawIngest.status === "accepted" || rawIngest.status === "duplicate") &&
      this.isRecordObject(rawIngest.delivery)
    ) {
      ingestResult = rawIngest as unknown as WebhookIngestResultRecord;
    } else if (rawIngest.outcome === "accepted" || rawIngest.outcome === "duplicate") {
      const deliveryId = rawIngest.delivery_id ?? rawIngest.deliveryId;
      if (typeof deliveryId !== "string" || !deliveryId.trim()) {
        throw new ProtocolError("invalid_ack", "webhook_ingest 确认响应缺少 delivery_id");
      }
      const rawWakeJob = rawIngest.wake_job ?? rawIngest.wakeJob;
      if (
        rawIngest.outcome === "accepted" &&
        (!this.isRecordObject(rawWakeJob) || typeof rawWakeJob.id !== "string" || !rawWakeJob.id.trim())
      ) {
        throw new ProtocolError("invalid_ack", "webhook_ingest 接受响应缺少有效的 wake_job");
      }
      const delivery = {
        deliveryId,
        bindingId: input.bindingId,
        eventType: input.eventType,
        receivedAtMs: input.timestampMs,
        status: rawIngest.outcome,
        summary: rawIngest.outcome === "accepted" ? "已验签并调度唤醒" : "重复投递已去重",
      } as const;
      ingestResult = {
        status: rawIngest.outcome,
        delivery,
        ...(rawIngest.outcome === "accepted" && this.isRecordObject(rawWakeJob)
          ? { wakeJob: rawWakeJob as unknown as WakeJobRecord }
          : {}),
      };
    } else {
      throw new ProtocolError("invalid_ack", "webhook_ingest 确认响应缺少有效的 result 字段");
    }
    if (ingestResult.status === "accepted" && ingestResult.wakeJob && typeof ingestResult.wakeJob.id === "string") {
      this.bumpWakeMutationGen(target);
      this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, ingestResult.wakeJob);
    }
    let watchOutcome: WatchEventOutcomeRecord | undefined;
    if (result.watchOutcome !== undefined) {
      let watchIdHint: string | undefined;
      try {
        const parsedBody = JSON.parse(input.body) as Record<string, unknown>;
        if (typeof parsedBody.watchId === "string") watchIdHint = parsedBody.watchId;
      } catch {
        // Non-JSON webhook body is allowed when not linked to a watch.
      }
      watchOutcome = this.parseWatchEventOutcome(result.watchOutcome, "webhook_ingest");
      this.applyWatchOutcome(target, watchIdHint, watchOutcome);
    }
    this.emit({ type: "automation" });
    return {
      result: ingestResult,
      ...(watchOutcome ? { watchOutcome } : {}),
    };
  }

  async setWebhookPaused(bindingId: string, paused: boolean): Promise<void> {
    const owned = this.findOwnedRecord(this.webhooksByMachine, this.webhookOwnerMachine, bindingId);
    const target = this.resolveAuthoritativeTarget("Webhook", bindingId, this.webhookOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      { op: "webhook_pause", bindingId, paused },
      owned?.record.threadId,
    );
    const binding = this.requireAckRecord<WebhookBindingRecord>(result, "webhook", "webhook_pause");
    this.upsertMachineRecord(this.webhooksByMachine, this.webhookOwnerMachine, target, binding);
    this.emit({ type: "automation" });
  }

  async deleteWebhook(bindingId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.webhooksByMachine, this.webhookOwnerMachine, bindingId);
    const target = this.resolveAuthoritativeTarget("Webhook", bindingId, this.webhookOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      { op: "webhook_delete", bindingId },
      owned?.record.threadId,
    );
    this.requireAckDeleted(result, "webhook_delete");
    this.removeMachineRecord(this.webhooksByMachine, this.webhookOwnerMachine, target, bindingId);
    this.emit({ type: "automation" });
  }

  planLifecycles(): PlanLifecycleRecord[] {
    return this.flattenMachineRecords(this.plansByMachine);
  }

  lastPlanConfirmation(planId: string): PlanConfirmOutcomeRecord | undefined {
    return this.planConfirmationsById.get(planId);
  }

  async updatePlanLifecycle(
    planId: string,
    patch: { expectedRevision: number; title?: string; items?: PlanWorkItemRecord[] },
  ): Promise<PlanLifecycleRecord> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      {
        op: "plan_lifecycle_update",
        planId,
        expectedRevision: patch.expectedRevision,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.items ? { items: patch.items } : {}),
      },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_update");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.emit({ type: "automation" });
    return updated;
  }

  async confirmPlanLifecycle(
    planId: string,
    expectedRevision: number,
    mode: PermissionMode,
  ): Promise<PlanLifecycleRecord> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      {
        op: "plan_lifecycle_confirm",
        planId,
        expectedRevision,
        permissionMode: mode,
      },
      owned?.record.threadId,
    );
    const outcome = this.parsePlanConfirmationOutcome(result);
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, outcome.plan);
    this.planConfirmationsById.set(outcome.plan.id, outcome);
    this.emit({ type: "automation" });
    return outcome.plan;
  }

  async requestPlanRevision(planId: string, feedback: string): Promise<PlanLifecycleRecord> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      { op: "plan_lifecycle_request_revision", planId, feedback },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_request_revision");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.emit({ type: "automation" });
    return updated;
  }

  async pausePlan(planId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      { op: "plan_lifecycle_pause", planId },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_pause");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.emit({ type: "automation" });
  }

  async resumePlan(planId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      { op: "plan_lifecycle_resume", planId },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_resume");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.emit({ type: "automation" });
  }

  async completePlan(planId: string, summary: string): Promise<void> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      { op: "plan_lifecycle_complete", planId, resultSummary: summary },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_complete");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.emit({ type: "automation" });
  }

  async cancelPlan(planId: string, reason?: string): Promise<void> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      { op: "plan_lifecycle_cancel", planId, ...(reason ? { reason } : {}) },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_cancel");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.emit({ type: "automation" });
  }

  childDecisions(): ChildDecisionRecord[] {
    return this.flattenMachineRecords(this.decisionsByMachine);
  }

  async answerChildDecision(
    decisionId: string,
    approved: boolean,
    answer: string,
    rationale?: string,
  ): Promise<ChildDecisionRecord> {
    const owned = this.findOwnedRecord(this.decisionsByMachine, this.decisionOwnerMachine, decisionId);
    const target = this.resolveAuthoritativeTarget("子任务决策", decisionId, this.decisionOwnerMachine, owned?.record.parentThreadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      {
        op: "child_decision_answer",
        decisionId,
        approved,
        answer,
        ...(rationale ? { rationale } : {}),
      },
      owned?.record.parentThreadId,
    );
    const updated = this.requireAckRecord<ChildDecisionRecord>(result, "decision", "child_decision_answer");
    this.upsertMachineRecord(this.decisionsByMachine, this.decisionOwnerMachine, target, updated);
    this.emit({ type: "automation" });
    return updated;
  }

  deliveryWatches(): DeliveryWatchRecord[] {
    return this.flattenMachineRecords(this.watchesByMachine);
  }

  lastWatchOutcome(watchId: string): WatchEventOutcomeRecord | undefined {
    return this.watchOutcomesById.get(watchId);
  }

  async submitDeliveryWatchEvent(input: SubmitDeliveryWatchEventInput): Promise<WatchEventOutcomeRecord> {
    const owned = this.findOwnedRecord(this.watchesByMachine, this.watchOwnerMachine, input.watchId);
    const target = this.resolveAuthoritativeTarget(
      "状态监听",
      input.watchId,
      this.watchOwnerMachine,
      owned?.record.threadId,
    );
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      {
        op: "delivery_watch_event",
        event: {
          eventId: input.eventId,
          watchId: input.watchId,
          repo: input.repo,
          commitSha: input.commitSha,
          workflow: input.workflow,
          environment: input.environment,
          ...(input.deploymentVersion !== undefined ? { deploymentVersion: input.deploymentVersion } : {}),
          status: input.status,
          ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
          ...(input.logUrl !== undefined ? { logUrl: input.logUrl } : {}),
          ...(input.nextStep !== undefined ? { nextStep: input.nextStep } : {}),
          ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
          observedAtMs: input.observedAtMs ?? Date.now(),
        },
      },
      owned?.record.threadId,
    );
    const outcome = this.parseWatchEventOutcome(result.watchOutcome, "delivery_watch_event");
    this.applyWatchOutcome(target, input.watchId, outcome);
    this.emit({ type: "automation" });
    return outcome;
  }

  async cancelDeliveryWatch(watchId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.watchesByMachine, this.watchOwnerMachine, watchId);
    const target = this.resolveAuthoritativeTarget("状态监听", watchId, this.watchOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      { op: "delivery_watch_cancel", watchId },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<DeliveryWatchRecord>(result, "watch", "delivery_watch_cancel");
    this.upsertMachineRecord(this.watchesByMachine, this.watchOwnerMachine, target, updated);
    if (updated.planId) {
      void this.signDispatchAndAwaitAck(target, { op: "plan_lifecycle_list" })
        .then(({ result: listRes }) => {
          const plans = this.requireAckRecordArray<PlanLifecycleRecord>(listRes, "plans", "plan_lifecycle_list");
          this.replaceMachineSlice(this.plansByMachine, this.planOwnerMachine, target, plans);
          this.emit({ type: "automation" });
        })
        .catch(() => {
          // Non-fatal; explicit refreshAutomation can reconcile later.
        });
    }
    this.emit({ type: "automation" });
  }

  browserShares(): BrowserShareSessionRecord[] {
    return this.flattenMachineRecords(this.browserSharesByMachine);
  }

  async createBrowserShare(input: CreateBrowserShareInput): Promise<BrowserShareSessionRecord> {
    const target = this.assertActiveTargetMachine(input.targetMachineId, "browser_share_create");
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      {
        op: "browser_share_create",
        thread: input.threadId,
        targetMachineId: target,
        label: input.label,
        scope: input.scope,
        allowedOrigin: input.allowedOrigin,
        allowedTabId: input.allowedTabId,
        ...(input.allowedPathPrefix ? { allowedPathPrefix: input.allowedPathPrefix } : {}),
        ttlMs: input.ttlMs,
      },
      input.threadId,
    );
    const share = this.requireAckRecord<BrowserShareSessionRecord>(result, "session", "browser_share_create");
    this.upsertMachineRecord(this.browserSharesByMachine, this.browserShareOwnerMachine, target, share);
    this.emit({ type: "automation" });
    return share;
  }

  async revokeBrowserShare(sessionId: string, reason = "user_revoked"): Promise<void> {
    const owned = this.findOwnedRecord(this.browserSharesByMachine, this.browserShareOwnerMachine, sessionId);
    const target = this.resolveAuthoritativeTarget("浏览器共享", sessionId, this.browserShareOwnerMachine, owned?.record.threadId);
    const { result } = await this.signDispatchAndAwaitAck(
      target,
      { op: "browser_share_revoke", sessionId, reason },
      owned?.record.threadId,
    );
    const share = this.requireAckRecord<BrowserShareSessionRecord>(result, "session", "browser_share_revoke");
    this.upsertMachineRecord(this.browserSharesByMachine, this.browserShareOwnerMachine, target, share);
    this.emit({ type: "automation" });
  }
}
