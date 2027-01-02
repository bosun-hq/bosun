import { secretTimes } from "./models/secret-times.ts";
import { approvalReceipt } from "./models/approval-offers.ts";
import { approvalDetails } from "./models/approval-details.ts";
import { draftValue, isPublished } from "./models/synced-drafts.ts";
import { taskMetaOf } from "./models/task-marks.ts";
import { readProjectTicket, readThreadBrief, type ProjectTicketEdit, type ThreadBriefEdit } from "./models/thread-brief.ts";
import { answerChildApproval } from "./child-approval.ts";
import { MAX_BLOB_PLAINTEXT_BYTES } from "@bosun/crypto";
import {
  LIMIT_WINDOWS,
  readDiscoveredProjects,
  readRuntimeQuotaError,
  readApiKeyHost,
  readRuntimeSummaries,
  readUsageSummary,
  type RuntimeLimitSummary,
  type RuntimeQuotaGroup,
  type RuntimeQuotaWindow,
  type RuntimeSummary,
} from "@bosun/identity";
import {
  b64u,
  fromB64u,
  ProtocolError,
  readProjectFolders,
  readUsageConsent,
  WORKSPACE_CLEANUP_DELAYS,
  parseForkedFrom,
  type FolderNavigation,
  type ForkSeedChoice,
  type ProjectFolders,
  type RecordBody,
  type TicketMark,
  type WorkStatus,
  parseHandoffPreview,
  type HandoffPreview,
  type PrCheckoutResult,
  type PrDiffTarget,
  type TaskClientCommand,
} from "@bosun/protocol";
import type { ScheduleWakeInput, WakeJobRecord } from "./automation.ts";
import { CommandRejection } from "./command-rejection.ts";
import { DesktopAccountSettings } from "./desktop-account-settings.ts";
import { inviteMachineOnDesktop } from "./desktop-machine-invite.ts";
import { MachineChanges, reachableMachine, readMachineReport, readRuntimeSignInCode, runtimeSignInCommand, runtimeSignInSecret, gatewayModelsCommand, gatewayModelsSecret, readGatewayModels, type GatewayAddress, type MachineChange, type RuntimeSignIn, type RuntimeSignInCode } from "./machine-settings.ts";
import { checkThreadDeleted, threadDeleteCommand } from "./models/thread-actions.ts";
import {
  artifactDeleteCommand,
  artifactReplyCommand,
  checkArtifactDeleted,
  readArtifactReplyReceipt,
  type ArtifactReply,
  type ArtifactReplyReceipt,
} from "./models/artifact-actions.ts";
import { compileStaticSiteBundle, rememberSite } from "./artifact-bundle.ts";
import { MachineAutomation } from "./machine-automation.ts";
import { readTaskQuestion } from "./models/task-question.ts";
import { MachineTools } from "./machine-tools.ts";
import { readThreadWorkspace } from "./models/workspace-chip.ts";
import type { AccountSettingsStore } from "./indexeddb-local-store.ts";
import { readReplacements } from "@bosun/identity/machine-replacements";
import type { MachineReplacementMap, ReplacementChanges } from "./models/machine-roster.ts";
import { formatClock } from "./models/format.ts";
import {
  collectAuthoritativeFileDiffs,
  approvalGrants,
  formatApprovalCommand,
  normalizeDiffPath,
  parseRecordFileChanges,
  parseSingleFileChange,
} from "./models/diff-parser.ts";
import { attachmentReadError } from "./models/attachment-errors.ts";
import { AttachmentUploads, type UploadOptions } from "./models/attachment-uploads.ts";
import { assertAttachmentsFit, titleFromMessage } from "./models/first-message.ts";
import type { LeftCopies } from "./web-session-auth.ts";
import { readThreadMove } from "./models/thread-chain.ts";
import type { TaskPolicyEdit } from "./models/task-policy.ts";
import { readWorkspaceChanges, readWorkspaceDiff } from "./models/workspace-changes.ts";
import { removalOutcome } from "./device-removal.ts";
import { decodeTree, projectFile, type FileNode, type ProjectFile } from "./models/project-files.ts";
import {
  ThreadCreatedError,
  threadMovedError,
  ThreadMover,
  type MoveJob,
  type MoveThreadInput,
  type MoveThreadResult,
  type ThreadMoveStatus,
} from "./thread-mover.ts";
import { readProjectContext, readThreadResult, type ProjectContext } from "./models/project-context.ts";
import { AccountHttpError, type FetchLike } from "./web-account.ts";
import { parseQuestionPrompts } from "./models/question-prompts.ts";
import { localMachineErrorText } from "./models/local-machine-text.ts";
import { compactionItem, noticeItem } from "./models/notices.ts";
import { stepListItem } from "./models/step-list.ts";
import { commandFailure } from "./models/command-failure.ts";
import { readRetryOffer } from "./models/task-offers.ts";
import { aboutCommits, integrateCommand, stageAttention, readStageFields, readStageLevel, stageLevelOf, stagesCommand, stageWait } from "./models/stages.ts";
import { readSubtaskMoves } from "./models/reassign.ts";
import { readAttemptPause, readThreadPause, usageLimitNotice } from "./models/usage-limits.ts";
import { daemonText, rejectionText, subtaskText } from "./models/daemon-text.ts";
import {
  assertIncomingDecision,
  incomingTaskAttention,
  readIncomingTask,
  type IncomingTask,
  type IncomingTaskDecision,
  type IncomingTaskOutcome,
} from "./models/incoming-tasks.ts";
import { readPullRequest } from "./models/pull-requests.ts";
import * as github from "./github/index.ts";
import type { GitHubPreviewSource } from "./github/previews.ts";
import { quotaFailures } from "./models/quota-error.ts";
import { usageCalendar, withUsageAllowed } from "./models/usage-history.ts";
import { usageSnapshot } from "./models/usage-snapshot.ts";
import { extractRuntimeQuotaGroups } from "./models/quota-view-model.ts";
import { isVisibleRuntime, PERMISSION_MODE_META, runtimeMeta } from "./models/runtime-visibility.ts";
import { followUpReply, messageAttachments, parseQuestionAnswer, questionRecord, readQuestionReply, readSubtaskResult, sendFollowUpReply, settleFollowUps } from "./models/thread-messages.ts";
import { formatDuration, toolRunOf } from "./models/tool-runs.ts";
import type {
  ApprovalDecision,
  ApprovalScopeName,
  ApprovalItem,
  ApprovalReceipt,
  ArtifactItem,
  ArtifactSite,
  AttentionItem,
  BosunDataSource,
  CloneProjectInput,
  ConnectionState,
  CreateThreadInput,
  DataEvent,
  DeviceRemovalOutcome,
  DeviceRosterItem,
  Machine,
  MachineId,
  MachineInviteHandle,
  ModelChoice,
  PendingAttachment,
  LocalMachineInfo,
  LocalMachineOffer,
  PermissionMode,
  PlanReviewItem,
  QuestionAnswer,
  QuestionItem,
  QuestionReply,
  QuotaLimitItem,
  RuntimeId,
  RuntimeLabel,
  SecretDelivery,
  SecretItem,
  StageLevel,
  SubtaskIntegrationDecision,
  SubtaskItem,
  SubtaskPhase,
  SubtaskState,
  ThreadBadge,
  ThreadId,
  ThreadSnapshot,
  ThreadSummary,
  TimelineItem,
  UnifiedFileDiff,
  UsageBucket,
  ForkThreadInput,
  LimitResumeInput,
  UsageLimitChoice,
  WebsiteChange,
  WebsiteChoice,
  UsageModelRow,
  UsageRange,
  UsageCalendarDay,
  UsageFilter,
  UsageSnapshot,
  WaitingKind,
  WaitingMessage,
  WorkspaceCleanupAfter,
  WorkspaceMode,
  WorkspaceChange,
  WorkspaceChanges,
  WorkspaceFileDiff,
} from "./types.ts";
import { DesktopUserS3Storage, type DesktopStorageView } from "./desktop-storage.ts";
import { DesktopWebsitePublisher } from "./models/website-publish.ts";
import type { EditorHost, EditorPort } from "./editors.ts";
import { DesktopDirect, type DesktopDirectEvent } from "./desktop-direct.ts";
import type { TerminalTransport } from "./terminal.ts";
import type { NativeHistoryPort, NativeHistoryStatus } from "./native-history-consent.ts";
import { cloudMachinesPort, type CloudMachinesPort } from "./cloud-machines.ts";
import { loginMethodsOf, loginMethodsPort, profileOf, type AccountProfile, type LoginMethodsPort } from "./login-methods.ts";

export interface DesktopBridgeConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly client: "bosun-desktop";
  readonly artifactExternalBrowser?: boolean;
  /** The host can keep account settings. Older ones cannot. */
  readonly accountSettings?: boolean;
  /** The host can invite machines. Older ones cannot. */
  readonly machineInvites?: boolean;
  /** The host can ask the daemon on this computer about sessions to import. */
  readonly nativeHistory?: boolean;
  /** The host can find editors on this computer and open projects in them. */
  readonly editors?: boolean;
  /** The host can keep files in the account's own S3 bucket. */
  readonly storage?: boolean;
  readonly websitePublishing?: boolean;
  /** The host can ask the server for cloud machines. */
  readonly cloudMachines?: boolean;
  /** The host passes live messages to machines and back. Older ones cannot, so they offer no terminals. */
  readonly directMessages?: boolean;
  /** The host can keep this computer awake. */
  readonly keepAwake?: boolean;
  /** The app has a background service that it can remove. */
  readonly uninstall?: boolean;
  /** The host can show the system's folder chooser. */
  readonly folderChooser?: boolean;
  /** Of the app. The build is missing outside a bundle. */
  readonly version?: string;
  readonly build?: string | null;
}

declare global {
  interface Window {
    __BOSUN_DESKTOP_BRIDGE__?: DesktopBridgeConfig;
  }
}

/**
 * Returns the loopback bridge configuration injected ONLY by `bosun-desktop`'s local host.
 * Always returns `null` when `apps/web` runs as a standalone Mobile Web PWA or on external origins.
 */
export function getDesktopBridgeConfig(): DesktopBridgeConfig | null {
  if (typeof window === "undefined") return null;
  const raw = window.__BOSUN_DESKTOP_BRIDGE__;
  if (
    !raw ||
    typeof raw !== "object" ||
    raw.client !== "bosun-desktop" ||
    typeof raw.baseUrl !== "string" ||
    typeof raw.token !== "string" ||
    !raw.token.trim()
  ) {
    return null;
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(raw.baseUrl)) {
    return null;
  }
  return raw;
}

/**
 * Verifies a candidate desktop bridge against the local `bosun-desktop` loopback host
 * (`/api/desktop/state` with `X-Bosun-Desktop-Token`) before admitting native local mode.
 */
export async function validateDesktopBridgeConfig(
  config: DesktopBridgeConfig,
  options?: { fetchImpl?: FetchLike; signal?: AbortSignal },
): Promise<BridgeSnapshotPayload> {
  if (
    config.client !== "bosun-desktop" ||
    typeof config.token !== "string" ||
    !config.token.trim() ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(config.baseUrl)
  ) {
    throw new Error("Invalid desktop bridge configuration");
  }
  const fetchImpl = options?.fetchImpl ?? fetch;
  const resp = await fetchImpl(`${config.baseUrl}/api/desktop/state`, {
    method: "GET",
    headers: { "X-Bosun-Desktop-Token": config.token },
    cache: "no-store",
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!resp.ok) {
    throw new Error(`Desktop bridge rejected (${resp.status})`);
  }
  const payload = (await resp.json()) as BridgeSnapshotPayload & {
    buildInfo?: { client?: string };
  };
  if (
    !payload ||
    typeof payload !== "object" ||
    !payload.state ||
    typeof payload.state !== "object" ||
    !Array.isArray(payload.state.machines) ||
    !Array.isArray(payload.state.threads) ||
    (payload.buildInfo !== undefined && payload.buildInfo?.client !== "bosun-desktop")
  ) {
    throw new Error("Malformed desktop bridge state");
  }
  return payload;
}

// ---- Wire shapes emitted by `apps/desktop/crates/bosun-desktop/src/web_host.rs` ----

interface RustRuntimeModel {
  id: string;
  label: string;
  description?: string | null;
  contextWindow?: number | null;
  supportsEffort?: boolean;
  efforts?: string[];
  defaultEffort?: string | null;
  noEfforts?: boolean;
  fastOutput?: boolean;
  isDefault?: boolean;
}

interface RustRuntimeStatus {
  id: string;
  displayName: string;
  installed: boolean;
  enabled: boolean;
  loggedIn: boolean;
  healthy: boolean;
  version?: string | null;
  defaultModel?: string | null;
  permissionCap?: string | null;
  remainingFraction?: number | null;
  limited?: boolean;
  observedAtMs?: number | null;
  limits?: unknown[];
  quotaGroups?: unknown[];
  nativeUsage?: RuntimeSummary["nativeUsage"];
  quotaError?: unknown;
  /** The parts of the machine's own row about usage, as it sent them. */
  reportedUsage?: Record<string, unknown> | null;
  loginProbeFailed?: boolean;
  apiKeyAuth?: boolean;
  /** `RUNTIME_REPORT_KEYS` of the runtime, as the daemon sent them. */
  reported?: Record<string, unknown>;
  models?: RustRuntimeModel[];
}

interface RustMachineView {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  presenceUnknown?: boolean;
  isLocal: boolean;
  lastSeenMs: number;
  permissionCap?: string | null;
  supportsProjectChat?: boolean;
  supportsProjectContext?: boolean;
  supportsProjectFolders?: boolean;
  supportsProjectClone?: boolean;
  supportsThreadBrief?: boolean;
  supportsPauseActions?: boolean;
  supportsProjectTickets?: boolean;
  supportsCheckoutDetails?: boolean;
  supportsWorkspaceChanges?: boolean;
  supportsThreadMove?: boolean;
  discovered?: unknown;
  usage?: unknown;
  usageKey?: string;
  workspaceCleanup?: string | null;
  /** The settings of the machine, as its daemon sent them. */
  reported?: Record<string, unknown>;
  runtimes: RustRuntimeStatus[];
}

/** Read as on the web, from the row the daemon sent. */
function readRuntimeReport(rt: RustRuntimeStatus, at: number): Partial<Pick<RuntimeSummary, "accountCount" | "privacy" | "update" | "buildState" | "relaysQuestions" | "apiKeyHost">> {
  if (!rt.reported) return {};
  const row = { ...rt.reported, id: rt.id, version: rt.version, login: rt.loggedIn ? "logged_in" : rt.loginProbeFailed ? "unknown" : "logged_out" };
  const read = readRuntimeSummaries([row], at)?.[0];
  if (!read) return {};
  const { accountCount, privacy, update, buildState, relaysQuestions } = read;
  const apiKeyHost = rt.apiKeyAuth && readApiKeyHost(rt.reported.apiKeyHost);
  return {
    accountCount, ...(apiKeyHost && { apiKeyHost }), ...(privacy && { privacy }), ...(update && { update }), ...(buildState && { buildState }),
    ...(relaysQuestions && { relaysQuestions }),
  };
}

interface RustProjectView {
  id: string;
  machineId: string;
  name: string;
  path: string;
  remote?: string | null;
  branch?: string | null;
}

interface RustThreadSummary {
  id: string;
  parentThreadId?: string | null;
  taskId?: string;
  taskAttempt?: number;
  title: string;
  machineId: string;
  machineName: string;
  projectId?: string | null;
  projectName?: string | null;
  runtime: string;
  runtimeEpoch?: number;
  model: string;
  effort?: string | null;
  fast?: boolean;
  permissionMode: string;
  workspaceMode: string;
  branch?: string | null;
  badge: unknown;
  unreadCount: number;
  pendingAttentionCount: number;
  pinned: boolean;
  archived: boolean;
  preview: string;
  updatedAtMs: number;
  role?: string;
  createdAtMs?: number;
  homeThreadId?: string;
  continues?: string;
  forkedFrom?: unknown;
  move?: unknown;
  movedTo?: string;
  localChanges?: boolean;
  workspaceRecord?: { kind: string; data: Record<string, unknown> };
  limit?: Record<string, unknown>;
  pullRequest?: { data: Record<string, unknown> };
  projectContext?: unknown;
  brief?: Record<string, unknown> & { ts: number };
  briefBefore?: Record<string, unknown> & { ts: number };
  ticketId?: string;
  stages?: string;
  tickets?: (Record<string, unknown> & { ts: number })[];
  imported?: boolean;
  taskFields?: Record<string, { value: unknown; at: number }>;
  result?: { summary: string; ts: number };
}

interface RustSubtaskView {
  id: string;
  threadId: string;
  threadTitle: string;
  childThreadId?: string | null;
  title: string;
  machineId?: string;
  machineName?: string;
  machineOnline?: boolean;
  runtime: string;
  status: string;
  phase?: string;
  currentAction?: string;
  dependsOn?: string[];
  progressCompleted?: number;
  progressTotal?: number;
  blockingReason?: string | null;
  openQuestion?: unknown;
  errorDetail?: string | null;
  resultSummary?: string | null;
  attempt?: number;
  attemptId?: string | null;
  permissionMode?: string | null;
  canRetry?: boolean;
  /** Parts of the task card, as its machine recorded them. */
  offers?: Record<string, unknown> | null;
  latestOutput: string;
  updatedAtMs: number;
}

interface RustThreadDetail {
  summary: RustThreadSummary;
  timeline: Record<string, unknown>[];
  streamingText?: string | null;
  isRunning: boolean;
  isStarting?: boolean;
  queuedMessages: { id: string; text: string; queuedAtMs: number; answers?: unknown }[];
  contextUsedTokens?: number;
  contextLimitTokens?: number;
  runUsage?: { id: string; tsMs: number; input: number; cachedInput: number; output: number; costMicros?: number | null }[];
  changedFiles?: string[];
  attachmentsReady?: number;
  /** The agents of the items that the thread's current agent did not write. */
  itemRuntimes?: Record<string, string>;
  /** The run of each message, and whether the person began it with that message. */
  turns?: Record<string, { run: string; opens?: boolean }>;
}

/** A sign-in to another account waits until the person agrees that this computer leaves the old one. */
export interface AccountSwitch {
  from: string;
  to: string;
  threads: number;
}

interface RustAppState {
  connectionState: unknown;
  authState: unknown;
  machines: RustMachineView[];
  projects: RustProjectView[];
  threads: RustThreadSummary[];
  attention: {
    id: string;
    requestId: string;
    threadId: string;
    threadTitle: string;
    machineName: string;
    kind: string;
    title: string;
    subtitle: string;
    createdAtMs: number;
  }[];
  subtasks: RustSubtaskView[];
  incomingTasks?: { threadId: string; machineId: string; record: RecordBody }[];
  wakeJobs?: WakeJobRecord[];
  usage: {
    totalTokens: number;
    totalCostUsd: number;
    activeSessions: number;
    daily: {
      date: string;
      claudeTokens: number;
      codexTokens: number;
      agyTokens: number;
      claudeCostUsd: number;
      codexCostUsd: number;
      agyCostUsd: number;
    }[];
    byRuntime: {
      runtime: string;
      label: string;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      totalTokens: number;
      costUsd: number;
      sessionCount: number;
    }[];
    quotas: {
      id: string;
      runtime: string;
      label: string;
      remainingFraction: number;
      lowRemainingWarning: boolean;
    }[];
  };
  settings?: {
    relayUrl?: string;
    accountUrl?: string;
    localMachineOffer?: LocalMachineOffer;
    threadDeletion?: boolean;
    localMachine?: LocalMachineInfo;
    earlierSignInUnreadable?: boolean;
    earlierSignInLocked?: boolean;
    agentSetupDone?: boolean;
    pendingAccount?: PendingAccount | null;
    accountSwitch?: AccountSwitch;
    usageLimit?: UsageLimitChoice | null;
    website?: WebsiteChoice | null;
    machineReplacements?: unknown;
    storage?: DesktopStorageView | null;
  };
  removedMachineIds?: string[];
  deletedThreadIds?: string[];
  /** The server refused this device for good: it was removed (`revoked`), or the account is closed (`disabled`). */
  accountRefusal?: string;
  serverAway?: boolean;
  toasts?: {
    id: string;
    tone: string;
    title: string;
    detail?: string | null;
  }[];
}

/** A sign-in that waits for the keys from a device of the account. */
export interface PendingAccount {
  accountId: string;
  email: string;
  serviceUrl: string;
  /** False once the session is gone; only a new sign-in helps then. */
  active: boolean;
  /** The keys came, but this computer could not store them. */
  notSaved?: boolean;
  /** A device of the account answered, and the keys are on their way. */
  joining?: boolean;
  /** The digits that both sides show. Only an earlier version of the app asks its person to compare them. */
  code?: string;
}

export type DesktopAuthStateKind = "signed_out" | "signed_in" | "local_only";

export type DesktopSignInOutcome =
  | { kind: "signedIn"; accountId: string; email: string }
  | {
      kind: "enrollmentRequired";
      accountId: string;
      email: string;
      sponsorOnline: boolean;
      sponsorReachable: boolean;
      pairV1: boolean;
      hasPassphraseVault: boolean;
    };

export interface BridgeSnapshotPayload {
  state: RustAppState;
  devices?: DeviceRosterItem[];
  threadDetails: Record<string, RustThreadDetail>;
  artifactPreviews?: Record<string, string>;
  buildInfo?: { client?: string; webDistDir?: string };
}

/** What is new since the last message of the event stream. */
interface BridgeChanges {
  /** Grows with every message. */
  look: number;
  /** The first message of a stream has everything. */
  full?: boolean;
  /** Only the parts that changed. */
  state: Partial<RustAppState>;
  stateGone: string[];
  devices?: DeviceRosterItem[];
  /** Each timeline starts after the first `kept` items, which stay as they are. */
  threadDetails: Record<string, RustThreadDetail & { kept: number }>;
  threadsGone: string[];
  artifactPreviews: Record<string, string>;
  buildInfo?: BridgeSnapshotPayload["buildInfo"];
}

/** How long an action waits until its outcome shows. */
const OUTCOME_SHOWS_MS = 3000;

function withChanges(old: BridgeSnapshotPayload | null, changes: BridgeChanges): BridgeSnapshotPayload {
  const base = changes.full ? null : old;
  const state = { ...base?.state, ...changes.state } as RustAppState;
  for (const key of changes.stateGone) delete state[key as keyof RustAppState];
  const threadDetails = { ...base?.threadDetails };
  for (const id of changes.threadsGone) delete threadDetails[id];
  for (const [id, { kept, ...detail }] of Object.entries(changes.threadDetails)) {
    const before = threadDetails[id]?.timeline ?? [];
    if (before.length < kept) throw new Error("a change without what it changes");
    threadDetails[id] = { ...detail, timeline: [...before.slice(0, kept), ...detail.timeline] };
  }
  // The list has the newest summaries.
  for (const summary of changes.state.threads ?? []) {
    const detail = threadDetails[summary.id];
    if (detail) threadDetails[summary.id] = { ...detail, summary };
  }
  for (const id of Object.keys(changes.threadDetails)) {
    const summary = state.threads?.find(thread => thread.id === id);
    if (summary && threadDetails[id]!.summary !== summary) threadDetails[id] = { ...threadDetails[id]!, summary };
  }
  const devices = changes.devices ?? base?.devices;
  const buildInfo = changes.buildInfo ?? base?.buildInfo;
  return {
    state, threadDetails, artifactPreviews: { ...base?.artifactPreviews, ...changes.artifactPreviews },
    ...(devices && { devices }), ...(buildInfo && { buildInfo }),
  };
}

/** The Rust core sends no more with one message. */
/** How long a refusal by this device can take. A machine that is offline does not answer at all. */
const OFFLINE_ANSWER_MS = 500;
const MAX_BRIDGE_ATTACHMENTS = 16;
/** All attachments of one message must fit the loopback host's request limit once base64url-encoded. */
const MAX_BRIDGE_MESSAGE_ATTACHMENT_BYTES = 64 * 1024 * 1024;

interface BridgeAttachmentPayload {
  id: string;
  name: string;
  mime: string;
  bytes: number;
  /** File content, base64url without padding. The Rust core encrypts it before it leaves the Mac. */
  data?: string;
}

/**
 * Hands each attachment's content to the Rust core over the loopback bridge. The core seals it
 * (BSB0), uploads the ciphertext and puts only the reference into the signed command; without the
 * content it refuses the message, so a file can no longer be dropped while the UI says "sent".
 */
async function bridgeAttachmentPayload(attachments?: readonly PendingAttachment[]): Promise<BridgeAttachmentPayload[]> {
  const out: BridgeAttachmentPayload[] = [];
  let total = 0;
  if ((attachments?.length ?? 0) > MAX_BRIDGE_ATTACHMENTS) throw new ProtocolError("too_many", ATTACHMENT_ERROR_TEXT.too_many!);
  for (const att of attachments ?? []) {
    let bytes: Uint8Array | null = null;
    if (att.blob) bytes = new Uint8Array(await att.blob.arrayBuffer());
    else if (typeof att.textContent === "string") bytes = new TextEncoder().encode(att.textContent);
    if (!bytes) {
      out.push({ id: att.id, name: att.name, mime: att.mime, bytes: att.bytes });
      continue;
    }
    total += bytes.byteLength;
    if (bytes.byteLength > MAX_BLOB_PLAINTEXT_BYTES || total > MAX_BRIDGE_MESSAGE_ATTACHMENT_BYTES) {
      throw new ProtocolError("too_large", `附件超过 64 MB，无法发送：${att.name}`);
    }
    out.push({ id: att.id, name: att.name, mime: att.mime, bytes: bytes.byteLength, data: b64u(bytes) });
  }
  return out;
}

const ATTACHMENT_ERROR_TEXT: Record<string, string> = {
  missing_bytes: "附件内容没有送达，请重新添加后再发送。",
  too_large: "附件超过 64 MB，无法发送。",
  too_many: "一条消息最多带 16 个附件。",
  storage_unavailable: "这个服务器没有配置附件存储，无法发送附件。",
  quota: "这个账号的附件存储已满，无法上传。",
  offline: "发送附件需要连接到中继服务器，请联网后重试。",
  timeout: "附件上传超时，请重试。",
  transfer: "附件上传失败，请检查网络后重试。",
  rejected: "服务器拒绝了这次附件上传，请重试。",
  own_storage: "附件没能存进你的 S3 存储，消息没有发出。请在“设置 → 存储”里测试连接。",
};

/** The Rust core reports `Attachment upload failed (<code>): …`; show the person a plain sentence. */
function localizeAttachmentError(err: unknown): unknown {
  const raw = err instanceof Error ? err.message : "";
  const code = /Attachment upload failed \(([a-z_]+)\)/.exec(raw)?.[1];
  if (!code) return err;
  return new ProtocolError(code === "too_large" ? "too_large" : "internal", ATTACHMENT_ERROR_TEXT[code] ?? "附件上传失败，请重试。");
}

const ARTIFACT_ERROR_TEXT: Record<string, string> = {
  not_found: "没有找到产物文件，它可能还没上传。请让生成它的电脑保持在线，再重试",
  not_synced: "该产物的正文尚未同步到此客户端，暂无法在此预览",
  too_large: "产物超过体积安全上限，暂无法加载",
  offline: "未连接中继，恢复连接后可加载产物",
  storage_unavailable: "暂无法从中继存储下载该产物，请稍后重试",
  integrity: "产物内容完整性校验失败，已阻止显示",
  timeout: "从中继存储下载该产物超时，请稍后重试",
  transfer: "暂无法从中继存储下载该产物，请稍后重试",
};

/** Same error codes as `LiveSession.loadArtifactPreview` uses for the same failures. */
const ARTIFACT_ERROR_CODE: Record<string, string> = {
  not_found: "not_found",
  unsupported: "unsupported",
  too_large: "too_large",
  offline: "disconnected",
  integrity: "integrity",
};

/**
 * The Rust core reports `Artifact unavailable (<code>): …`; show the person the sentence the web
 * client uses for the same failure. `unsupported` is content in an S3 bucket that the account no longer names.
 */
function localizeArtifactError(err: unknown): unknown {
  const raw = err instanceof Error ? err.message : "";
  const code = /Artifact unavailable \(([a-z_]+)\)/.exec(raw)?.[1];
  if (!code) return err;
  const text = code === "unsupported"
    ? "该产物存放在账号现在没有配置的 S3 存储中，无法读取"
    : ARTIFACT_ERROR_TEXT[code] ?? "产物下载失败";
  return new ProtocolError(ARTIFACT_ERROR_CODE[code] ?? "unavailable", text);
}

/** Verified preview content the Rust core returned for one artifact version. */
interface BridgeArtifactPreview {
  version: number;
  html?: string;
  text?: string;
}

/** Previews kept in memory at once (the Rust core keeps the same number of verified contents). */
const MAX_BRIDGE_ARTIFACT_PREVIEWS = 6;

const artifactPreviewKey = (threadId: string, artifactId: string) => JSON.stringify([threadId, artifactId]);

function bridgeArtifactKind(raw: unknown): "html" | "site" | "markdown" | "text" {
  return raw === "html" || raw === "site" || raw === "markdown" ? raw : "text";
}

function validBridgeTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
    ? value
    : undefined;
}

function parseBridgeLimits(raw: unknown): RuntimeLimitSummary[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RuntimeLimitSummary[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const win = obj.window;
    if (typeof win !== "string" || !(LIMIT_WINDOWS as readonly string[]).includes(win) || seen.has(win)) continue;
    const ratio = typeof obj.remaining === "number" && Number.isFinite(obj.remaining) && obj.remaining >= 0 && obj.remaining <= 1
      ? obj.remaining
      : null;
    const resetAt = validBridgeTimestamp(obj.resetAt) ?? null;
    const observedAt = validBridgeTimestamp(obj.observedAt);
    const limited = obj.limited === true;
    if (ratio === null && !limited) continue;
    seen.add(win);
    out.push({
      window: win as RuntimeLimitSummary["window"],
      remaining: ratio,
      resetAt,
      limited,
      ...(observedAt !== undefined ? { observedAt } : {}),
    });
  }
  return out;
}

function parseBridgeQuotaGroups(raw: unknown): RuntimeQuotaGroup[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const groups: RuntimeQuotaGroup[] = [];
  for (const entry of raw.slice(0, 16)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.key !== "string" || !obj.key.trim() || obj.key.length > 64 || !Array.isArray(obj.windows)) continue;
    const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 64) : undefined;
    const seenWindows = new Set<string>();
    const windows: RuntimeQuotaWindow[] = [];
    for (const wEntry of obj.windows.slice(0, 16)) {
      if (!wEntry || typeof wEntry !== "object" || Array.isArray(wEntry)) continue;
      const w = wEntry as Record<string, unknown>;
      if (typeof w.window !== "string" || !(LIMIT_WINDOWS as readonly string[]).includes(w.window)) continue;
      if (seenWindows.has(w.window)) continue;
      const ratio = typeof w.remaining === "number" && Number.isFinite(w.remaining) && w.remaining >= 0 && w.remaining <= 1
        ? w.remaining
        : null;
      const resetAt = validBridgeTimestamp(w.resetAt) ?? null;
      const observedAt = validBridgeTimestamp(w.observedAt);
      const limited = w.limited === true;
      if (ratio === null && !limited) continue;
      seenWindows.add(w.window);
      windows.push({
        window: w.window as RuntimeLimitSummary["window"],
        remaining: ratio,
        resetAt,
        limited,
        ...(observedAt !== undefined ? { observedAt } : {}),
        ...(w.notStarted === true ? { notStarted: true as const } : {}),
      });
    }
    if (windows.length > 0) {
      groups.push({
        key: obj.key.trim(),
        ...(label ? { label } : {}),
        windows,
      });
    }
  }
  return groups.length > 0 ? groups : undefined;
}

function normalizePermissionMode(raw: string | undefined): PermissionMode {
  if (raw === "read_only" || raw === "approval_required" || raw === "auto_edit" || raw === "full_access") {
    return raw;
  }
  if (raw === "auto") return "auto_edit";
  return "auto_edit";
}

function normalizeWorkspaceMode(raw: string | undefined): WorkspaceMode {
  if (raw === "main" || raw === "main_dir") return "main";
  if (raw === "scratch") return "scratch";
  return "worktree";
}

function normalizeRuntimeId(raw: string | undefined): RuntimeId {
  const lower = (raw ?? "claude").toLowerCase();
  if (lower === "antigravity") return "agy";
  return isVisibleRuntime(lower) ? lower : "claude";
}

function mapSubtaskState(raw: string): SubtaskState {
  switch (raw) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "waiting_input":
      return "waiting_input";
    case "completed":
    case "done":
      return "done";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    case "declined":
      return "declined";
    case "not_started":
      return "not_started";
    case "paused":
      return "paused";
    default:
      return "running";
  }
}

function mapSubtaskPhase(raw: string | undefined): SubtaskPhase | undefined {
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

function mapConnectionState(raw: unknown): ConnectionState {
  if (typeof raw === "string") {
    const lower = raw.toLowerCase();
    if (lower === "connected" || lower === "demo") return "connected";
    if (lower === "connecting") return "connecting";
    if (lower === "reconnecting") return "reconnecting";
    if (lower === "needs_recovery") return "needs_recovery";
    if (lower === "offline" || lower === "disconnected") return "offline";
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.kind === "string") {
      return mapConnectionState(obj.kind);
    }
    if ("reconnecting" in obj || "Reconnecting" in obj) return "reconnecting";
    if ("disconnected" in obj || "Disconnected" in obj || "offline" in obj) return "offline";
    if ("connecting" in obj || "Connecting" in obj) return "connecting";
    if ("connected" in obj || "Connected" in obj || "demo" in obj || "Demo" in obj) return "connected";
    if ("needs_recovery" in obj || "needsRecovery" in obj) return "needs_recovery";
  }
  return "offline";
}

const MOVE_JOBS_KEY = "bosun.thread-moves.v0";

/** Only this device knows how to go on with a move it started, so that has to survive a restart. */
function loadMoveJobs(): MoveJob[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(MOVE_JOBS_KEY) ?? "[]");
    return Array.isArray(saved) ? (saved as MoveJob[]) : [];
  } catch {
    return [];
  }
}

function saveMoveJobs(jobs: readonly MoveJob[]): void {
  try {
    localStorage.setItem(MOVE_JOBS_KEY, JSON.stringify(jobs));
  } catch {
    // Without storage the move still completes while the app stays open.
  }
}

interface SnapshotIndex {
  snapshot: BridgeSnapshotPayload | null;
  machines: ReadonlyMap<string, { online?: boolean; presenceUnknown?: boolean }>;
  removedMachines: ReadonlySet<string>;
  deletedThreads: ReadonlySet<string>;
  /** By machine and project, and by project alone for one its own machine does not list. */
  projectPaths: Map<string, string>;
  /** The thread that sent off the subtask a thread works on. */
  parents: Map<string, string>;
  threads: Map<ThreadId, ThreadSummary>;
}

function refusalText({ code, error }: { code?: string; error?: string }): string | undefined {
  return localMachineErrorText(code) ?? (code && code !== "delivery_unknown" ? rejectionText(code) : undefined) ?? (error || undefined);
}

/** The one-time code was right and is used up, but the sign-in did not finish. */
export class SignInUnfinishedError extends ProtocolError {}

const AUTOMATION_DELAY_MS = 3_000;

export class DesktopBridgeDataSource extends MachineAutomation implements BosunDataSource {
  readonly mode = "live" as const;
  readonly clientKind = "bosun-desktop" as const;
  accountId?: string | undefined;
  relayUrl?: string | undefined;
  accountUrl?: string | undefined;
  deviceId?: string | undefined;
  email?: string | undefined;

  private readonly config: DesktopBridgeConfig;
  private readonly fetchImpl: FetchLike;
  private readonly listeners = new Set<(event: DataEvent) => void>();
  private snapshot: BridgeSnapshotPayload | null = null;
  protected override readonly listsWakes = false;
  private automationTimer: ReturnType<typeof setTimeout> | undefined;
  /** The account and the machines whose plans, webhooks and shared browsers were asked for on this connection. */
  private automationAsked: { account: string; machines: Set<MachineId> } | null = null;
  private indexed: SnapshotIndex | null = null;
  // The bridge retains unchanged timeline objects across deltas (see withChanges).
  // Reuse their presentation while scrolling. A replacement, even with the same id, gets a fresh view.
  private readonly toolViews = new WeakMap<Record<string, unknown>, ReturnType<typeof toolRunOf>>();
  /** The same for what the changes of a file edit or an approval say. Their paths are shown relative to the project. */
  private readonly diffViews = new WeakMap<object, { projectPath: string | undefined; diffs: UnifiedFileDiff[] }>();
  /** Verified artifact previews by thread + artifact; an entry only counts for its own version. */
  private readonly artifactPreviewCache = new Map<string, BridgeArtifactPreview>();
  private readonly artifactPreviewLoads = new Map<string, Promise<void>>();
  private readonly artifactSites = new Map<string, ArtifactSite>();
  private _authStateKind: DesktopAuthStateKind = "signed_out";
  private abortController: AbortController | null = null;
  private eventsStarted = false;
  private closed = false;
  /** The number of the last message, while the event stream is open. */
  private looked: number | undefined;
  private readonly waitingForLook = new Set<() => void>();
  private readonly lifetime = new AbortController();
  // The engine holds the keys and sends the commands. The order of the steps is the same as in the browser.
  private readonly mover: ThreadMover;
  private readonly direct: DesktopDirect | undefined;
  readonly developmentServers?: BosunDataSource["developmentServers"];
  readonly readDevelopmentServer?: BosunDataSource["readDevelopmentServer"];
  readonly stopDevelopmentServer?: BosunDataSource["stopDevelopmentServer"];
  private readonly settings = new DesktopAccountSettings(action => this.dispatchAction(action));

  constructor(
    config: DesktopBridgeConfig,
    initialSnapshot?: BridgeSnapshotPayload,
    options?: { fetchImpl?: FetchLike },
  ) {
    super();
    this.config = config;
    this.fetchImpl = options?.fetchImpl ?? ((input, init) => fetch(input, init));
    this.mover = new ThreadMover({
      accountId: () => this.accountId,
      connected: () => this.connection() === "connected",
      allThreads: () => this.allThreads(),
      snapshot: id => this.thread(id),
      machine: id => this.machines().find(m => m.id === id),
      isDeleted: id => this.isThreadDeleted(id),
      moveCommand: async (_machineId, body) =>
        (await this.dispatchAction({ kind: "moveThread", threadId: body.thread, to: body.to, phase: body.phase })).move,
      createSuccessor: async input => void (await this.createThread(input)),
      setMeta: async (threadId, { field, value }) => {
        switch (field) {
          case "title": return void (await this.setThreadTitle(threadId, value));
          case "movedTo": return void (await this.dispatchAction({ kind: "setThreadMovedTo", threadId, to: value }));
          case "pinned": return this.setThreadPinned(threadId, value);
          case "archived": return this.setThreadArchived(threadId, value);
        }
      },
      loadJobs: async () => loadMoveJobs(),
      saveJobs: async jobs => saveMoveJobs(jobs),
      changed: threadId => {
        this.emit({ type: "thread", threadId });
        this.emit({ type: "threads" });
      },
    });
    if (config.directMessages) {
      const direct = this.direct = new DesktopDirect({
        dispatch: action => this.dispatchAction(action),
        connection: () => this.connection(),
        machine: id => this.machines().find(machine => machine.id === id),
        thread: id => this.index().threads.get(id),
      });
      this.developmentServers = async id => direct.ports.list(direct.serversOf(id));
      this.readDevelopmentServer = async (id, server) => direct.ports.page(direct.serversOf(id), server);
      this.stopDevelopmentServer = async (id, server) => direct.ports.stop(direct.serversOf(id), server);
    }
    if (initialSnapshot) {
      this.applySnapshot(initialSnapshot);
    } else {
      void this.bootstrap();
    }
  }

  /** Where this device keeps settings of the signed-in account. The demo and a local-only app have no account to keep them for. */
  get accountSettings(): AccountSettingsStore | undefined {
    return this.config.accountSettings && this.accountId && !this.isDemo() ? this.settings : undefined;
  }

  get terminals(): TerminalTransport | undefined {
    return this.isDemo() ? undefined : this.direct?.terminals;
  }

  private historyAccount = "";
  private readonly history: NativeHistoryPort = {
    read: () => this.askHistory({ kind: "nativeHistory" }),
    set: (device, enabled) => this.askHistory({ kind: "setNativeHistory", accountId: this.historyAccount, device, enabled }),
  };

  private previews: { account: string; source: github.LiveGitHubPreviews } | undefined;

  /** The demo has no machine that could ask GitHub. What one account read is not shown to the next. */
  get githubPreviews(): GitHubPreviewSource | undefined {
    if (this.isDemo()) return undefined;
    const account = this.accountId ?? "";
    if (this.previews?.account !== account) {
      this.previews?.source.close();
      const source = new github.LiveGitHubPreviews(account, this.accountSettings, async id => this.githubAccess(id), {
        githubPreview: async (_machine, request) =>
          github.githubPreviewOf(await this.githubCommand(request.thread, { ...request }), request),
      });
      this.previews = { account, source };
    }
    return this.previews.source;
  }

  private githubAccess(threadId: ThreadId): github.GitHubPreviewAccess | null | undefined {
    const index = this.index();
    if (index.deletedThreads.has(threadId)) return null;
    const summary = index.threads.get(threadId);
    if (!summary) return undefined;
    const { machineId, projectId = "" } = summary.location;
    if (index.removedMachines.has(machineId)) return null;
    const online = this.connection() === "connected" && index.machines.get(machineId)?.online === true;
    // The app deletes its copies when it may no longer read a thread, so there is no key epoch to compare.
    return { machine: machineId, project: projectId, epoch: 0, online };
  }

  private async githubCommand(threadId: ThreadId, command: Record<string, unknown>): Promise<Record<string, unknown>> {
    return (await this.dispatchAction({ kind: "githubCommand", threadId, command })).answer as Record<string, unknown>;
  }

  async mergePullRequest(threadId: ThreadId, target: PrDiffTarget): Promise<boolean> {
    return github.mergePullRequest(threadId, target, {
      pullRequest: () => this.index().threads.get(threadId)?.pullRequest,
      command: body => this.githubCommand(threadId, body),
    });
  }

  async checkoutPullRequest(threadId: ThreadId, machineId: MachineId, target: PrDiffTarget): Promise<PrCheckoutResult> {
    if (this.index().threads.get(threadId)?.location.machineId !== machineId) throw new ProtocolError("stale", rejectionText("stale"));
    const details = this.machines().find(machine => machine.id === machineId)?.supportsCheckoutDetails === true;
    return github.checkoutPullRequest(threadId, target, details, body => this.githubCommand(threadId, body));
  }

  private async askHistory(action: Record<string, unknown>): Promise<NativeHistoryStatus> {
    const status = (await this.dispatchAction(action)).status as NativeHistoryStatus;
    this.historyAccount = status.account;
    return status;
  }

  get nativeHistory(): NativeHistoryPort | undefined {
    return this.config.nativeHistory && this.accountId && !this.isDemo() ? this.history : undefined;
  }

  private readonly editorPort: EditorPort = {
    discover: async () => (await this.dispatchAction({ kind: "editors" })).host as EditorHost,
    openLocally: async request => void (await this.dispatchAction({ kind: "openLocally", request })),
    openRemote: async url => void (await this.dispatchAction({ kind: "openRemoteEditor", url })),
    saveCommand: async command => void (await this.dispatchAction({ kind: "saveCustomEditor", command })),
  };

  get editors(): EditorPort | undefined {
    return this.config.editors && !this.isDemo() ? this.editorPort : undefined;
  }

  private readonly ownStorage = new DesktopUserS3Storage({
    view: () => this.snapshot?.state.settings?.storage ?? undefined,
    connected: () => this.connection() === "connected",
    devices: () => this.devices(),
    dispatch: action => this.dispatchAction(action),
    subscribe: listener => this.subscribe(listener),
  });

  private readonly publisher = new DesktopWebsitePublisher(action => this.dispatchAction(action));

  get websites(): DesktopWebsitePublisher | undefined {
    return this.config.websitePublishing && this.accountId && !this.isDemo() ? this.publisher : undefined;
  }

  get storage(): DesktopUserS3Storage | undefined {
    return this.config.storage && this.accountId && !this.isDemo() ? this.ownStorage : undefined;
  }

  /** Absent when the host is too old, or when no account is signed in that a machine could join. */
  get inviteMachine(): ((signal?: AbortSignal) => Promise<MachineInviteHandle>) | undefined {
    if (!this.config.machineInvites || !this.accountId || this.isDemo()) return undefined;
    return signal =>
      inviteMachineOnDesktop(
        (action, init) => this.dispatchAction(action, init),
        signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
      );
  }

  authStateKind(): DesktopAuthStateKind {
    return this._authStateKind;
  }

  isDemo(): boolean {
    const raw = this.snapshot?.state.connectionState;
    if (typeof raw === "string") return raw.toLowerCase() === "demo";
    if (raw && typeof raw === "object") {
      const obj = raw as Record<string, unknown>;
      if (typeof obj.kind === "string" && obj.kind.toLowerCase() === "demo") return true;
      if ("demo" in obj || "Demo" in obj) return true;
    }
    return false;
  }

  /** Starts the SSE state stream when constructed with a pre-validated snapshot. */
  startEvents(): void {
    if (this.closed || this.eventsStarted) return;
    this.eventsStarted = true;
    void this.connectEvents();
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      "X-Bosun-Desktop-Token": this.config.token,
      ...extra,
    };
  }

  private async bootstrap(): Promise<void> {
    try {
      const resp = await this.fetchImpl(`${this.config.baseUrl}/api/desktop/state`, {
        headers: this.headers(),
      });
      if (resp.ok) {
        const data = (await resp.json()) as BridgeSnapshotPayload;
        this.applySnapshot(data);
      }
    } catch {
      // SSE retry loop below will recover cleanly.
    }
    if (!this.closed) {
      this.startEvents();
    }
  }

  private async connectEvents(): Promise<void> {
    while (!this.closed) {
      const ctrl = new AbortController();
      this.abortController = ctrl;
      try {
        const resp = await this.fetchImpl(`${this.config.baseUrl}/api/desktop/events`, {
          headers: this.headers({ Accept: "text/event-stream" }),
          signal: ctrl.signal,
        });
        if (!resp.ok || !resp.body) {
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        // The parts of one message. A long one is not searched again with every part.
        let parts: string[] = [];
        while (!this.closed) {
          const { done, value } = await reader.read();
          if (done) break;
          let text = decoder.decode(value, { stream: true });
          if (text.startsWith("\n") && parts.at(-1)?.endsWith("\n")) text = parts.pop()! + text;
          const frames = text.split("\n\n");
          frames[0] = [...parts, frames[0]].join("");
          parts = [frames.pop()!];
          if (frames.length === 0) continue;
          for (const frame of frames) {
            const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
            if (!data) continue;
            const message = JSON.parse(data) as BridgeChanges | { direct: DesktopDirectEvent[] } | { stored: string };
            if ("direct" in message) this.direct?.receive(message.direct);
            else if ("stored" in message) this.sends.get(message.stored)?.();
            else this.applyChanges(message);
          }
        }
      } catch {
        if (this.closed) break;
        await new Promise(r => setTimeout(r, 1500));
      } finally {
        this.looked = undefined;
        ctrl.abort();
        // What machines sent in between is gone.
        this.direct?.disconnected();
      }
    }
  }

  private applyChanges(changes: BridgeChanges): void {
    this.looked = changes.look;
    this.applySnapshot(withChanges(this.snapshot, changes));
    for (const seen of this.waitingForLook) seen();
  }

  /** Waits until the page shows what the app had at `look`. */
  private async shows(look: number): Promise<void> {
    const isShown = () => this.looked !== undefined && this.looked >= look;
    if (isShown()) return;
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.waitingForLook.delete(seen);
        resolve();
      };
      const seen = () => { if (isShown()) finish(); };
      const timer = setTimeout(finish, OUTCOME_SHOWS_MS);
      this.waitingForLook.add(seen);
    });
  }

  private applySnapshot(payload: BridgeSnapshotPayload): void {
    const refusedBefore = this.accountRefusal() !== undefined;
    const deletedBefore = this.previews && this.index().deletedThreads;
    this.snapshot = payload;
    for (const id of payload.state.deletedThreadIds ?? []) if (deletedBefore?.has(id) === false) this.previews?.source.retireThread(id);
    this.relayUrl = payload.state.settings?.relayUrl;
    this.accountUrl = payload.state.settings?.accountUrl;
    const auth: unknown = payload.state.authState;
    const authObj = auth && typeof auth === "object" ? (auth as Record<string, unknown>) : null;
    const authKind = authObj && typeof authObj.kind === "string"
      ? authObj.kind.toLowerCase()
      : typeof auth === "string"
        ? auth.toLowerCase()
        : undefined;
    if (!auth || authKind === "signed_out" || authKind === "signedout") {
      this._authStateKind = "signed_out";
      this.accountId = undefined;
      this.deviceId = undefined;
      this.email = undefined;
    } else if (authKind === "local_only" || authKind === "localonly") {
      this._authStateKind = "local_only";
      this.accountId = undefined;
      this.deviceId = undefined;
      this.email = undefined;
    } else if (authObj) {
      const signedInObj =
        (authObj.signed_in && typeof authObj.signed_in === "object" ? (authObj.signed_in as Record<string, unknown>) : undefined)
        ?? (authObj.SignedIn && typeof authObj.SignedIn === "object" ? (authObj.SignedIn as Record<string, unknown>) : undefined)
        ?? authObj;
      const acct = typeof signedInObj.account_id === "string"
        ? signedInObj.account_id
        : typeof signedInObj.accountId === "string"
          ? signedInObj.accountId
          : undefined;
      const dev = typeof signedInObj.device_id === "string"
        ? signedInObj.device_id
        : typeof signedInObj.deviceId === "string"
          ? signedInObj.deviceId
          : undefined;
      const email = typeof signedInObj.email === "string" && signedInObj.email.trim()
        ? signedInObj.email.trim()
        : undefined;
      this.accountId = acct && acct.length > 0 ? acct : undefined;
      this.deviceId = dev && dev.length > 0 ? dev : undefined;
      this.email = email;
      this._authStateKind = this.accountId ? "signed_in" : "signed_out";
    } else {
      this._authStateKind = "signed_out";
      this.accountId = undefined;
      this.deviceId = undefined;
      this.email = undefined;
    }
    // Previews belong to the signed-in account's verified records.
    if (this._authStateKind === "signed_out") {
      this.artifactPreviewCache.clear();
      this.artifactSites.clear();
    }
    const refusal = this.accountRefusal();
    if (refusal && !refusedBefore) this.emit({ type: "auth_error", ...refusal });
    this.emit({ type: "connection", state: this.connection() });
    this.emit({ type: "machines" });
    this.emit({ type: "threads" });
    this.emit({ type: "subtasks" });
    this.emit({ type: "automation" });
    this.emit({ type: "usage" });
    this.emit({ type: "devices" });
    for (const id of Object.keys(payload.threadDetails ?? {})) {
      this.emit({ type: "thread", threadId: id });
    }
    this.direct?.stateChanged();
    this.followAutomation();
  }

  /** The threads come first, so the machines are asked about the rest a moment after the connection is there. */
  private followAutomation(): void {
    const account = `${this._authStateKind}:${this.accountId ?? ""}`;
    if (this.automationAsked && this.automationAsked.account !== account) this.clearAllAutomationCaches();
    if (!this.automationReady) {
      // What it knows stays on the page until the next connection.
      if (this.automationAsked) this.automationAsked = { account, machines: new Set() };
      return;
    }
    const asked = this.automationAsked?.account === account ? this.automationAsked.machines : new Set<MachineId>();
    if (asked.size === 0) this.startAutomationConnection();
    this.automationAsked = { account, machines: asked };
    this.pruneInactiveAutomationMachines();
    for (const { id, online } of this.machines()) {
      if (!online) {
        asked.delete(id);
        this.forgetAutomationState(id);
      }
      else if (!asked.has(id)) {
        asked.add(id);
        this.automationTimer ??= setTimeout(() => {
          this.automationTimer = undefined;
          for (const { id, online } of this.machines()) if (online) this.scheduleMachineAutomationHydration(id);
        }, AUTOMATION_DELAY_MS);
      }
    }
  }

  protected get automationReady(): boolean {
    return !this.closed && this.connection() === "connected" && !this.isDemo();
  }

  protected get automationOnline(): boolean {
    return this.connection() === "connected";
  }

  protected isAutomationMachine(id: MachineId): boolean {
    return this.machines().some(machine => machine.id === id);
  }

  protected automationWriter(threadId: ThreadId): MachineId | undefined {
    return this.thread(threadId)?.summary.location.machineId;
  }

  protected sendAutomation(machineId: MachineId, body: { op: string; [k: string]: unknown }): Promise<Record<string, unknown>> {
    return this.changeMachine(machineId, body);
  }

  protected automationChanged(): void {
    this.emit({ type: "automation" });
  }

  private emit(event: DataEvent): void {
    this.mover?.threadsChanged();
    if (event.type === "threads") this.mover?.scheduleRecovery();
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  private async dispatchAction(
    action: Record<string, unknown>,
    init?: { keepalive?: boolean },
  ): Promise<Record<string, unknown>> {
    const resp = await this.fetchImpl(`${this.config.baseUrl}/api/desktop/action`, {
      ...init,
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json", ...(this.looked !== undefined && { "X-Bosun-Follows": "1" }) }),
      body: JSON.stringify(action),
    });
    let data: {
      ok?: boolean;
      error?: string;
      code?: string;
      to?: string;
      account?: { code?: string; status?: number | null };
      codeUsed?: boolean;
      outcome?: Record<string, unknown>;
      snapshot?: BridgeSnapshotPayload;
      look?: number;
    } | null = null;
    try {
      data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        code?: string;
        to?: string;
        account?: { code?: string; status?: number | null };
        codeUsed?: boolean;
        outcome?: Record<string, unknown>;
        snapshot?: BridgeSnapshotPayload;
        look?: number;
      };
    } catch {
      data = null;
    }
    if (!resp.ok || data?.ok === false) {
      const moved = threadMovedError({ reason: data?.code, to: data?.to });
      if (moved) throw moved;
      if (data?.codeUsed) throw new SignInUnfinishedError(data.account?.code ?? data.code ?? "internal", data.error ?? "");
      if (data?.account?.code) {
        throw new AccountHttpError(data.account.code, data.error ?? data.account.code, data.account.status ?? 0);
      }
      const code = resp.status === 401 || resp.status === 403 ? "unauthorized" : (data?.code ?? "internal");
      throw new CommandRejection(code, refusalText(data ?? {}) ?? `这台电脑上的 Bosun 没有完成操作（${resp.status}），请重试。`, { ...data });
    }
    if (data?.snapshot) {
      this.applySnapshot(data.snapshot);
    } else if (data?.look !== undefined && action.kind !== "loadArtifactPreview") {
      // The content of an artifact is in its answer, so it does not wait for what else changed in the app.
      await this.shows(data.look);
    }
    return data?.outcome ?? {};
  }

  connection(): ConnectionState {
    return this.snapshot ? mapConnectionState(this.snapshot.state.connectionState) : "connecting";
  }

  machines(): Machine[] {
    if (!this.snapshot) return [];
    const projects = this.snapshot.state.projects ?? [];
    // Always in the same order, whichever machine answers first after a start.
    const ordered = [...(this.snapshot.state.machines ?? [])]
      .sort((a, b) => Number(Boolean(b.isLocal)) - Number(Boolean(a.isLocal)) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return ordered.map(m => {
      const mProjects = projects
        .filter(p => p.machineId === m.id)
        .map(p => ({
          id: p.id,
          name: p.name,
          path: p.path,
          ...(p.remote ? { remote: p.remote } : {}),
          ...(p.branch ? { branch: p.branch } : {}),
        }));
      const disabledRuntimes = m.runtimes
        .filter(rt => !rt.enabled)
        .map(rt => normalizeRuntimeId(rt.id));
      const permissionCaps: Partial<Record<RuntimeId, PermissionMode>> = {};
      for (const rt of m.runtimes) {
        if (rt.permissionCap) {
          permissionCaps[normalizeRuntimeId(rt.id)] = normalizePermissionMode(rt.permissionCap);
        }
      }
      const permissionCap = m.permissionCap ? normalizePermissionMode(m.permissionCap) : undefined;
      const singleMachine = (this.snapshot?.state.machines?.length ?? 0) <= 1;
      const machineLastSeen = validBridgeTimestamp(m.lastSeenMs);
      const parsedUsage = machineLastSeen !== undefined ? readUsageSummary(m.usage, machineLastSeen) : undefined;
      const discovered = readDiscoveredProjects(m.discovered) ?? [];
      const workspaceCleanup = WORKSPACE_CLEANUP_DELAYS.find(delay => delay === m.workspaceCleanup);
      return {
        id: m.id,
        name: m.name,
        os: m.platform.toLowerCase().includes("mac") ? "macOS" : "Linux",
        isLocal: Boolean(m.isLocal),
        online: m.online,
        ...(m.presenceUnknown ? { presenceUnknown: true } : {}),
        lastSeen: m.online ? "刚刚" : formatClock(m.lastSeenMs),
        lastSeenAt: m.lastSeenMs,
        ...(permissionCap ? { permissionCap } : {}),
        ...(Object.keys(permissionCaps).length > 0 ? { permissionCaps } : {}),
        disabledRuntimes,
        ...(parsedUsage ? { usage: parsedUsage, ...(m.usageKey && { usageKey: m.usageKey }) } : {}),
        ...readMachineReport(m.reported ?? {}),
        ...(workspaceCleanup ? { workspaceCleanup } : {}),
        supportsWorktree: true,
        supportsScratch: true,
        ...(m.supportsProjectChat ? { supportsProjectChat: true } : {}),
        ...(m.supportsProjectContext ? { supportsProjectContext: true } : {}),
        ...(m.supportsProjectFolders ? { supportsProjectFolders: true } : {}),
        ...(m.supportsProjectClone ? { supportsProjectClone: true } : {}),
        ...(m.supportsThreadBrief ? { supportsThreadBrief: true } : {}),
        ...(m.supportsPauseActions ? { supportsPauseActions: true } : {}),
        ...(m.supportsProjectTickets ? { supportsProjectTickets: true } : {}),
        ...(m.supportsCheckoutDetails ? { supportsCheckoutDetails: true } : {}),
        ...(m.supportsWorkspaceChanges ? { supportsWorkspaceChanges: true } : {}),
        ...(m.supportsThreadMove ? { supportsThreadMove: true } : {}),
        ...(discovered.length > 0 ? { discovered } : {}),
        projects: mProjects,
        runtimes: m.runtimes.filter(rt => rt.installed !== false).map(rt => {
          const rtId = normalizeRuntimeId(rt.id);
          const reported = readRuntimeReport(rt, m.lastSeenMs);
          // Prefer real structured limits/quotaGroups whenever the desktop host reports them.
          // When only scalar remainingFraction/limited is present, fall back to the original
          // `"unknown"` window with `resetAt: null` and a real timestamp — NEVER invent
          // `"five_hour"`, `resetAt: now + 1h`, or `Date.now()` timestamps.
          const parsedLimits = rt.loggedIn ? parseBridgeLimits(rt.limits) : [];
          const parsedQuotaGroups = rt.loggedIn ? parseBridgeQuotaGroups(rt.quotaGroups) : undefined;
          const quotaError = readRuntimeQuotaError(rt.quotaError);
          const login = rt.loggedIn ? "logged_in" : rt.loginProbeFailed ? "unknown" : "logged_out";
          const usageReport = rt.reportedUsage
            ? readRuntimeSummaries([{ ...rt.reportedUsage, id: rtId, version: rt.version, login }])?.[0]
            : undefined;
          let limits: RuntimeLimitSummary[] = parsedLimits;
          if (rt.loggedIn && limits.length === 0 && !parsedQuotaGroups?.length) {
            const quotaMatch = singleMachine
              ? this.snapshot?.state.usage?.quotas?.find(q => normalizeRuntimeId(q.runtime) === rtId)
              : undefined;
            const remaining = typeof rt.remainingFraction === "number" && Number.isFinite(rt.remainingFraction)
              ? Math.min(1, Math.max(0, rt.remainingFraction))
              : quotaMatch && typeof quotaMatch.remainingFraction === "number" && Number.isFinite(quotaMatch.remainingFraction)
                ? Math.min(1, Math.max(0, quotaMatch.remainingFraction))
                : null;
            const isLimited = Boolean(rt.limited || (remaining !== null && remaining <= 0));
            const observedAt = validBridgeTimestamp(rt.observedAtMs) ?? machineLastSeen;
            if (remaining !== null || isLimited) {
              limits = [
                {
                  window: "unknown",
                  remaining,
                  resetAt: null,
                  ...(observedAt !== undefined ? { observedAt } : {}),
                  limited: isLimited,
                },
              ];
            }
          }
          return {
            id: rtId,
            version: rt.version ?? "",
            login,
            ...(rt.loginProbeFailed ? { loginProbeFailed: true as const } : {}),
            ...(rt.apiKeyAuth ? { apiKeyAuth: true as const } : {}),
            healthy: rt.healthy,
            accountCount: rt.loggedIn ? 1 : 0,
            ...reported,
            limits,
            ...(parsedQuotaGroups ? { quotaGroups: parsedQuotaGroups } : {}),
            ...(quotaError ? { quotaError } : {}),
            ...(usageReport?.quotaNone ? { quotaNone: true as const } : {}),
            ...(usageReport?.turnUsage ? { turnUsage: usageReport.turnUsage } : {}),
            ...(usageReport?.threadUsages ? { threadUsages: usageReport.threadUsages } : {}),
            ...(usageReport?.contextUsage ? { contextUsage: usageReport.contextUsage } : {}),
            ...(usageReport?.contextUsages ? { contextUsages: usageReport.contextUsages } : {}),
            ...(Array.isArray(rt.nativeUsage) && rt.nativeUsage.length > 0 ? { nativeUsage: rt.nativeUsage } : {}),
            models: (rt.models ?? []).map(mod => {
              const ctxText = typeof mod.contextWindow === "number" && mod.contextWindow > 0
                ? mod.contextWindow >= 1_000_000
                  ? `${Math.round(mod.contextWindow / 1_000_000)}M 上下文`
                  : `${Math.round(mod.contextWindow / 1000)}k 上下文`
                : undefined;
              const desc = mod.description?.trim() || ctxText;
              const validEffortSet = new Set(["low", "medium", "high", "xhigh", "max"] as const);
              type EffortId = "low" | "medium" | "high" | "xhigh" | "max";
              const isEffort = (v: string): v is EffortId => validEffortSet.has(v as EffortId);
              const rawEfforts = Array.isArray(mod.efforts) ? mod.efforts.filter(isEffort) : [];
              const efforts = rawEfforts.length > 0 ? rawEfforts : undefined;
              const defaultEffort: EffortId | undefined =
                mod.defaultEffort && isEffort(mod.defaultEffort) && efforts?.includes(mod.defaultEffort)
                  ? mod.defaultEffort
                  : undefined;
              return {
                id: mod.id,
                label: mod.label,
                ...(desc ? { description: desc } : {}),
                ...(mod.isDefault ? { default: true } : {}),
                ...(efforts ? { efforts } : {}),
                ...(defaultEffort ? { defaultEffort } : {}),
                ...(mod.noEfforts && !efforts ? { noEfforts: true } : {}),
                ...(mod.fastOutput ? { fast: true } : {}),
              };
            }),
          };
        }),
      };
    });
  }

  private mapThreadSummary(t: RustThreadSummary, detail?: RustThreadDetail): ThreadSummary {
    const rtId = normalizeRuntimeId(t.runtime);
    const rtInfo = runtimeMeta(rtId);
    const index = this.index();
    const machine = index.machines.get(t.machineId);
    const machineRemoved = index.removedMachines.has(t.machineId);
    const listsDefault = this.snapshot?.state?.machines?.find(m => m.id === t.machineId)?.runtimes
      ?.find(rt => normalizeRuntimeId(rt.id) === rtId)?.models?.some(m => m.id === "default") === true;
    const waiting = new Set<WaitingKind>();
    if (detail && !machineRemoved) {
      for (const raw of detail.timeline) {
        const k = raw.kind;
        if (k === "approval_request" && raw.status === "pending") waiting.add("approval");
        else if (k === "question_card" && raw.answered === false && !this.replyIsOnItsWay(t.id, raw)) waiting.add("question");
        else if (k === "plan_review" && raw.status === "pending") waiting.add("plan");
        else if (k === "secret_request" && raw.status === "pending") waiting.add("secret");
      }
    }
    // Nobody can tell whether a run on a machine that can't be reached goes on.
    const running = Boolean(detail?.isRunning) && !machineRemoved && !(machine && !machine.online && !machine.presenceUnknown);
    const badge: ThreadBadge =
      waiting.size > 0
        ? "waiting_approval"
        : running
          ? "running"
          : t.unreadCount > 0
            ? "new_result"
            : null;
    const derivedParent =
      (typeof t.parentThreadId === "string" && t.parentThreadId.trim() && t.parentThreadId !== t.id
        ? t.parentThreadId.trim()
        : undefined) ?? index.parents.get(t.id);
    const projectPath = t.projectId
      ? (index.projectPaths.get(`${t.machineId}\n${t.projectId}`) ?? index.projectPaths.get(t.projectId) ?? "")
      : "";
    const projectContext = readProjectContext(t.projectContext);
    const brief = t.brief && readThreadBrief(t.brief, t.brief.ts);
    const usagePause = t.limit && readThreadPause({ v: 0, item: "itm_limit", kind: "limit", ...t.limit });
    const pullRequest = t.pullRequest && readPullRequest(t.pullRequest.data);
    const briefBefore = t.briefBefore && readThreadBrief(t.briefBefore, t.briefBefore.ts);
    const tickets = (t.tickets ?? []).flatMap(ticket => readProjectTicket(ticket, ticket.ts) ?? []);
    const move = readThreadMove(t.move, validBridgeTimestamp((t.move as { at?: unknown } | undefined)?.at));
    const forkedFrom = parseForkedFrom(t.forkedFrom);
    const stages = readStageLevel(t.stages);
    const result = t.result ? readThreadResult(t.result, t.result.ts) : undefined;
    return {
      id: t.id,
      ...(derivedParent ? { parentThreadId: derivedParent } : {}),
      ...(t.taskId ? { taskId: t.taskId } : {}),
      ...(t.taskAttempt ? { taskAttempt: t.taskAttempt } : {}),
      ...(t.homeThreadId ? { homeThreadId: t.homeThreadId } : {}),
      ...(t.continues ? { continues: t.continues } : {}),
      ...(forkedFrom && forkedFrom.sourceThread !== t.id ? { forkedFrom } : {}),
      ...(move ? { move } : {}),
      ...(t.movedTo ? { movedTo: t.movedTo } : {}),
      ...(t.localChanges ? { localChanges: true } : {}),
      ...(t.workspaceRecord ? readThreadWorkspace(t.workspaceRecord) : {}),
      ...(projectContext ? { projectContext } : {}),
      ...(brief ? { brief } : {}),
      ...(briefBefore ? { briefBefore } : {}),
      ...(usagePause ? { usagePause } : {}),
      ...(pullRequest ? { pullRequest } : {}),
      ...(stages ? { stages } : {}),
      ...(t.ticketId ? { ticketId: t.ticketId } : {}),
      ...(tickets.length > 0 ? { tickets } : {}),
      ...taskMetaOf(t.taskFields),
      ...(t.imported ? { imported: true } : {}),
      ...(result ? { result } : {}),
      ...(t.role === "project" ? { role: "project" as const } : {}),
      ...(typeof t.createdAtMs === "number" ? { createdAt: t.createdAtMs } : {}),
      title: t.title,
      location: {
        machineId: t.machineId,
        machineName: t.machineName,
        runtimeId: rtId,
        runtime: rtInfo.label,
        project: t.projectName ?? "工作区",
        ...(t.projectId ? { projectId: t.projectId } : {}),
        path: projectPath,
        branch: t.branch ?? "",
        workspaceMode: normalizeWorkspaceMode(t.workspaceMode),
        // "default" is no model's name, unless the runtime lists one by it.
        model: t.model === "default" && !listsDefault ? "" : t.model,
        ...(t.effort ? { effort: t.effort } : {}),
        ...(t.fast ? { fast: true } : {}),
        permissionMode: normalizePermissionMode(t.permissionMode),
        ...(machineRemoved ? { machineRemoved: true } : {}),
      },
      ...(typeof t.runtimeEpoch === "number" ? { runtimeEpoch: t.runtimeEpoch } : {}),
      updatedAt: t.updatedAtMs,
      badge,
      unread: t.unreadCount,
      // Without its content nobody can say that a thread is empty.
      messageCount: detail ? detail.timeline.length : 1,
      waiting: [...waiting],
      archived: t.archived,
      pinned: t.pinned,
      running,
      ...(detail?.isRunning && detail.isStarting ? { starting: true } : {}),
      lastPreview: t.preview,
    };
  }

  threads(): ThreadSummary[] {
    return this.mover.chains().heads;
  }

  private allThreads(): ThreadSummary[] {
    return [...this.index().threads.values()];
  }

  /** What each thread is looked up in. It belongs to one snapshot, which never changes. */
  private index(): SnapshotIndex {
    if (this.indexed && this.indexed.snapshot === this.snapshot) return this.indexed;
    const state = this.snapshot?.state;
    const byId = <T extends { id: string }>(rows: readonly T[] | undefined) => {
      const out = new Map<string, T>();
      for (const row of rows ?? []) if (!out.has(row.id)) out.set(row.id, row);
      return out;
    };
    const index: SnapshotIndex = {
      snapshot: this.snapshot,
      machines: byId(state?.machines),
      removedMachines: new Set(state?.removedMachineIds),
      deletedThreads: new Set(state?.deletedThreadIds),
      projectPaths: new Map(),
      parents: new Map(),
      threads: new Map(),
    };
    for (const { id, machineId, path } of state?.projects ?? []) {
      for (const key of [`${machineId}\n${id}`, id]) if (!index.projectPaths.has(key)) index.projectPaths.set(key, path);
    }
    for (const { childThreadId: child, threadId } of state?.subtasks ?? []) {
      if (child && threadId && threadId !== child && !index.parents.has(child)) index.parents.set(child, threadId);
    }
    this.indexed = index;
    for (const t of state?.threads ?? []) {
      index.threads.set(t.id, this.mapThreadSummary(t, this.snapshot?.threadDetails?.[t.id]));
    }
    return index;
  }

  private mapSubtaskView(sub: RustSubtaskView): SubtaskItem {
    const rtId = normalizeRuntimeId(sub.runtime);
    const phase = mapSubtaskPhase(sub.phase);
    const machineView = sub.machineId
      ? this.snapshot?.state.machines?.find(m => m.id === sub.machineId)
      : undefined;
    const rtView = machineView?.runtimes?.find(r => normalizeRuntimeId(r.id) === rtId);
    const capRaw = rtView?.permissionCap ?? machineView?.permissionCap;
    const capMode = capRaw ? normalizePermissionMode(capRaw) : undefined;
    const modeRank = (m: PermissionMode) =>
      m === "read_only" ? 0 : m === "approval_required" ? 1 : m === "auto_edit" ? 2 : 3;
    const rawMode: PermissionMode = sub.permissionMode
      ? normalizePermissionMode(sub.permissionMode)
      : "auto_edit";
    const effectiveMode: PermissionMode = capMode && modeRank(rawMode) > modeRank(capMode)
      ? capMode
      : rawMode;
    const state = mapSubtaskState(sub.status);
    const usagePause = state === "paused"
      ? readAttemptPause(sub.offers?.limit, sub.attemptId ?? undefined, Number(sub.offers?.ts ?? sub.updatedAtMs)) : undefined;
    const retryOffer = readRetryOffer(sub.offers);
    const question = readTaskQuestion(sub.openQuestion);
    const moves = sub.offers ? readSubtaskMoves(sub.offers, sub.threadId) : undefined;
    const sending = stageWait(state, sub.offers?.reason);
    const currentAction = sending ?? sub.currentAction;
    return {
      kind: "subtask",
      id: sub.id,
      parentThreadId: sub.threadId,
      parentThreadTitle: sub.threadTitle,
      ...(sub.childThreadId ? { childThreadId: sub.childThreadId } : {}),
      title: sub.title,
      ...(sub.machineId ? { machineId: sub.machineId } : {}),
      machine: sub.machineName || "本机",
      machineOnline: sub.machineOnline ?? true,
      runtime: runtimeMeta(rtId).label,
      permissionMode: effectiveMode,
      state,
      ...(usagePause ? { usagePause } : {}),
      ...(phase ? { phase } : {}),
      ...(currentAction ? { currentAction: subtaskText(state, currentAction, this.machineNameOf) } : {}),
      ...(sub.dependsOn && sub.dependsOn.length > 0 ? { dependsOn: sub.dependsOn } : {}),
      ...(sub.progressTotal && sub.progressTotal > 0
        ? { progress: { completed: sub.progressCompleted ?? 0, total: sub.progressTotal } }
        : {}),
      ...(sub.blockingReason ? { blockingReason: sub.blockingReason } : {}),
      ...(sub.blockingReason && state === "waiting_input" ? { pendingPrompt: sub.blockingReason } : {}),
      ...(question && state === "waiting_input" ? { question } : {}),
      ...(sub.errorDetail && !sending ? { errorDetail: subtaskText(state, sub.errorDetail, this.machineNameOf) } : {}),
      ...(sub.resultSummary ? { resultSummary: subtaskText(state, sub.resultSummary, this.machineNameOf) } : {}),
      ...(sub.attempt ? { attempt: sub.attempt } : {}),
      ...(sub.attemptId ? { attemptId: sub.attemptId } : {}),
      ...(sub.canRetry || state === "failed" || state === "cancelled" ? { canRetry: Boolean(sub.canRetry) } : {}),
      ...(retryOffer ? { retryOffer } : {}),
      ...(moves ? { moves } : {}),
      ...readStageFields(sub.offers),
      summary: subtaskText(state, sub.latestOutput ?? "", this.machineNameOf),
      updatedAt: sub.updatedAtMs,
      ts: sub.updatedAtMs,
    };
  }

  isThreadDeleted(threadId: ThreadId): boolean {
    return this.index().deletedThreads.has(threadId);
  }

  /** The changes in `raw`, a list of them or one. They are parsed once for as long as the bridge keeps the row. */
  private diffsOf(raw: unknown, projectPath: string | undefined): UnifiedFileDiff[] {
    if (!raw || typeof raw !== "object") return [];
    const known = this.diffViews.get(raw);
    if (known && known.projectPath === projectPath) return known.diffs;
    const options = { ...(projectPath ? { projectPath } : {}) };
    const single = Array.isArray(raw) ? null : parseSingleFileChange(raw, options);
    const diffs = Array.isArray(raw) ? parseRecordFileChanges(raw, options) : single ? [single] : [];
    this.diffViews.set(raw, { projectPath, diffs });
    return diffs;
  }

  thread(threadId: ThreadId): ThreadSnapshot | undefined {
    if (!this.snapshot) return undefined;
    const detail = this.snapshot.threadDetails?.[threadId];
    if (!detail || this.snapshot.state.incomingTasks?.some(t => t.threadId === threadId)) return undefined;
    const summary = this.mapThreadSummary(detail.summary, detail);
    const projectPath = summary.location.path || undefined;
    const subtasksById = new Map((this.snapshot.state.subtasks ?? []).map(s => [s.id, s]));
    const previews = this.snapshot.artifactPreviews ?? {};

    const turnOf = (id: string) => {
      const turn = detail.turns?.[id];
      return turn && { run: turn.run, ...(turn.opens ? { opensTurn: true as const } : {}) };
    };
    const items: TimelineItem[] = [];
    for (const raw of detail.timeline) {
      const kind = String(raw.kind ?? "");
      const id = String(raw.id ?? "");
      const ts = Number(raw.ts_ms ?? raw.tsMs ?? Date.now());
      const earlier = detail.itemRuntimes?.[id];
      const runtime = earlier === undefined ? summary.location.runtime : runtimeMeta(normalizeRuntimeId(earlier)).label;
      if (kind === "user_message") {
        items.push({
          kind: "user",
          id,
          ...readSubtaskResult(id, String(raw.text ?? "")),
          ts,
          from: "这台设备",
          ...(raw.steer ? { steer: true } : {}),
          ...(raw.via ? { via: raw.via as { artifact: string; version: number } } : {}),
          ...readQuestionReply(raw.answers),
          ...turnOf(id),
          ...messageAttachments(raw.files),
        });
      } else if (kind === "assistant_message") {
        items.push({
          kind: "assistant",
          id,
          md: String(raw.markdown ?? ""),
          streaming: Boolean(raw.streaming),
          ...(raw.interrupted ? { interrupted: true } : {}),
          ...turnOf(id),
          runtime,
          ts,
        });
      } else if (kind === "reasoning") {
        items.push({
          kind: "reasoning",
          id,
          summary: String(raw.summary ?? "思考过程"),
          text: String(raw.text ?? ""),
          durationMs: Number(raw.duration_ms ?? raw.durationMs ?? 0),
          ...(raw.streaming ? { streaming: true } : {}),
          ts,
        });
      } else if (kind === "tool_call" && raw.record && typeof raw.record === "object") {
        let run = this.toolViews.get(raw);
        if (run === undefined) {
          run = toolRunOf({ ...(raw.record as Pick<RecordBody, "kind" | "status" | "data">), item: id }, ts);
          this.toolViews.set(raw, run);
        }
        if (run) items.push(run);
      } else if (kind === "tool_call") {
        const statusRaw = String(raw.status ?? "completed").toLowerCase();
        const status = statusRaw === "failed" || statusRaw === "error"
          ? "failed"
          : statusRaw === "declined"
          ? "declined"
          : statusRaw === "running"
            ? "running"
            : "ok";
        const ms = Number(raw.duration_ms ?? raw.durationMs ?? 0);
        items.push({
          kind: "tool_run",
          id,
          summary: String(raw.title ?? raw.tool ?? "工具调用"),
          ts,
          steps: [
            {
              id: `${id}_step`,
              kind: "shell",
              status,
              title: String(raw.title ?? raw.tool ?? "执行"),
              ...(typeof raw.command === "string" ? { code: raw.command } : {}),
              ...(typeof raw.output === "string" ? { output: raw.output } : {}),
              duration: formatDuration(ms),
            },
          ],
        });
      } else if (kind === "file_edit") {
        const rawList = Array.isArray(raw.changes)
          ? raw.changes
          : Array.isArray(raw.diffs)
            ? raw.diffs
            : null;
        const parsedDiffs = this.diffsOf(rawList ?? raw, projectPath);
        const statusRaw = String(raw.status ?? "completed").toLowerCase();
        const stepStatus = statusRaw === "failed" || statusRaw === "error"
          ? "failed" as const
          : statusRaw === "declined"
          ? "declined" as const
          : statusRaw === "interrupted" || statusRaw === "cancelled"
            ? "interrupted" as const
            : statusRaw === "running" || statusRaw === "pending"
              ? "running" as const
              : "ok" as const;
        if (parsedDiffs.length > 0) {
          const verbOf = (k: UnifiedFileDiff["kind"]) =>
            k === "add" ? "新建" : k === "delete" ? "删除" : "编辑";
          const defaultSummary = parsedDiffs.length === 1
            ? `${verbOf(parsedDiffs[0]!.kind)} ${parsedDiffs[0]!.path}`
            : `变更 ${parsedDiffs.length} 个文件`;
          items.push({
            kind: "tool_run",
            id,
            summary: typeof raw.summary === "string" && raw.summary ? raw.summary : defaultSummary,
            ts,
            steps: parsedDiffs.map((diffObj, idx) => ({
              id: parsedDiffs.length === 1 ? `${id}_edit` : `${id}_edit_${idx}`,
              kind: "edit" as const,
              status: stepStatus,
              title: parsedDiffs.length === 1 && typeof raw.summary === "string" && raw.summary
                ? raw.summary
                : `${verbOf(diffObj.kind)} ${diffObj.path}`,
              code: diffObj.path,
              duration: "",
              diff: diffObj,
            })),
          });
        }
      } else if (kind === "approval_request") {
        const stRaw = String(raw.status ?? "pending");
        const state: ApprovalItem["state"] =
          stRaw === "approved_once" || stRaw === "approved_session" || stRaw === "approved" || stRaw === "completed"
            ? "approved"
            : stRaw === "denied" || stRaw === "declined"
              ? "declined"
              : stRaw === "cancelled"
                ? "cancelled"
                : "pending";
        const requestId = String(raw.request_id ?? raw.requestId ?? id);
        const decisionId = typeof (raw.decision_id ?? raw.decisionId) === "string"
          ? String(raw.decision_id ?? raw.decisionId)
          : undefined;
        const receipt: ApprovalReceipt | undefined = approvalReceipt(raw.resolution, {
          bind: raw.bind, ts, machine: summary.location.machineName, nameOf: device => (device === this.deviceId ? "这台设备" : this.machineNameOf(device)),
        // Answered here, and the machine's record is still on its way.
        }) ?? (decisionId ? {
          decision: state === "declined" ? "decline" : stRaw === "approved_session" ? "approve_session" : "approve_once",
          by: "Bosun Desktop", at: ts, signaturePreview: decisionId.slice(0, 12),
        } : undefined);
        const rawDiffList = raw.diffs ?? raw.changes;
        let approvalDiffs = Array.isArray(rawDiffList) ? this.diffsOf(rawDiffList, projectPath) : [];
        if (approvalDiffs.length === 0 && typeof raw.diff === "string" && typeof raw.path === "string") {
          approvalDiffs = this.diffsOf(raw, projectPath);
        }
        const rawType = String(raw.approval_type ?? raw.type ?? raw.tool ?? "").toLowerCase();
        const approvalType: ApprovalItem["type"] =
          rawType === "file_change" || (raw.approval_type == null && (rawType.includes("file") || approvalDiffs.length > 0))
            ? "file_change"
            : rawType === "network"
              ? "network"
              : rawType === "permissions"
                ? "permissions"
              : rawType === "tool"
                ? "tool"
                : "command";
        // Reading a file names a path as well, and changes nothing.
        if (approvalType === "tool") approvalDiffs = [];
        const command = approvalType === "permissions" ? formatApprovalCommand({ type: rawType }, []) : formatApprovalCommand(raw, approvalDiffs);
        const grants = approvalGrants(raw.grants);
        const hosts = Array.isArray(raw.hosts) ? raw.hosts.filter((h): h is string => typeof h === "string" && h.length > 0) : [];
        items.push({
          kind: "approval",
          id: requestId,
          requestId,
          bindDigest: String(raw.bind ?? requestId),
          ...(typeof raw.profile === "string" && raw.profile ? { profile: raw.profile } : {}),
          ...(raw.once_only === true ? { onceOnly: true } : {}),
          ...(Array.isArray(raw.scopes) ? { scopes: raw.scopes.filter((s): s is ApprovalScopeName => s === "session" || s === "project" || s === "machine") } : {}),
          ...(raw.can_stop_turn === true ? { canStopTurn: true as const } : {}),
          ...(raw.decline_note === "none" || raw.decline_note === "next_turn" ? { declineNote: raw.decline_note } : {}),
          type: approvalType,
          who: `${runtime} · ${summary.location.machineName}`,
          cwd: typeof raw.cwd === "string" ? raw.cwd : "",
          command,
          ...(raw.command_complete === true && raw.approval_type === "command" && raw.command === command
            ? { commandComplete: true as const }
            : {}),
          reason: daemonText(String(raw.reason ?? (raw.title !== command ? raw.title : undefined) ?? ""), this.machineNameOf),
          state,
          ...(hosts.length > 0 ? { hosts } : {}),
          ...(grants.length > 0 ? { grants } : {}),
          ...approvalDetails({ type: rawType, action: raw.action, effects: raw.effects }, this.machineNameOf),
          ...(approvalDiffs.length > 0 ? { diffs: approvalDiffs } : {}),
          ...(receipt ? { receipt } : {}),
          ts,
        });
      } else if (kind === "question_card") {
        const requestId = String(raw.request_id ?? raw.requestId ?? id);
        const opts = Array.isArray(raw.options)
          ? (raw.options as { id?: string; label?: string; description?: string }[]).map(o => ({
              label: String(o.label ?? o.id ?? ""),
              ...(o.description ? { description: o.description } : {}),
            }))
          : [];
        const signedQuestions = parseQuestionPrompts(raw.questions);
        const qItem: QuestionItem = {
          kind: "question",
          id: requestId,
          ...(id && id !== requestId ? { recordId: id } : {}),
          machine: summary.location.machineName,
          runtime,
          state: raw.skipped ? "skipped" : raw.answered || this.replyIsOnItsWay(threadId, raw) ? "answered" : "waiting",
          ...(raw.follow_up === true ? { followUp: true as const } : {}),
          ...(raw.linked === true ? { linked: true as const } : {}),
          ...(typeof raw.resolved_at === "number" ? { resolvedAt: raw.resolved_at } : {}),
          ...(raw.answered && !raw.skipped && raw.answers && typeof raw.answers === "object" ? { answer: parseQuestionAnswer(raw.answers) } : {}),
          questions: signedQuestions.length > 0 ? signedQuestions : [
            {
              id: "q0",
              header: "确认项",
              prompt: String(raw.prompt ?? ""),
              multiSelect: Boolean(raw.multi_select ?? raw.multiSelect),
              allowOther: true,
              options: opts,
            },
          ],
          ts,
        };
        items.push(qItem);
      } else if (kind === "plan_review") {
        const requestId = String(raw.request_id ?? raw.requestId ?? id);
        const stRaw = String(raw.status ?? "pending");
        const steps = Array.isArray(raw.steps) && raw.steps.length > 0
          ? (raw.steps as string[])
          : String(raw.markdown ?? "")
              .split("\n")
              .map(l => l.replace(/^\s*\d+\.\s*/, "").trim())
              .filter(l => l.length > 0 && !l.startsWith("#"));
        const mode = summary.location.permissionMode;
        const machineView = this.snapshot?.state.machines?.find(m => m.id === summary.location.machineId);
        const rtView = machineView?.runtimes?.find(r => normalizeRuntimeId(r.id) === summary.location.runtimeId);
        const capRaw = rtView?.permissionCap ?? machineView?.permissionCap;
        const capMode = capRaw ? normalizePermissionMode(capRaw) : undefined;
        const modeRank = (m: PermissionMode) =>
          m === "read_only" ? 0 : m === "approval_required" ? 1 : m === "auto_edit" ? 2 : 3;
        const rawAllowed = Array.isArray(raw.allowed_modes ?? raw.allowedModes)
          ? ((raw.allowed_modes ?? raw.allowedModes) as string[]).map(normalizePermissionMode)
          : [];
        const baseModes: PermissionMode[] = rawAllowed.length > 0
          ? rawAllowed
          : mode === "read_only"
            ? ["read_only"]
            : mode === "approval_required"
              ? ["read_only", "approval_required"]
              : mode === "auto_edit"
                ? ["read_only", "approval_required", "auto_edit"]
                : ["read_only", "approval_required", "auto_edit", "full_access"];
        const allowedModes: PermissionMode[] = capMode
          ? baseModes.filter(m => modeRank(m) <= modeRank(capMode))
          : baseModes;
        const effectiveCurrentMode: PermissionMode = capMode && modeRank(mode) > modeRank(capMode)
          ? capMode
          : mode;
        const chosenModeRaw = typeof (raw.chosen_mode ?? raw.chosenMode) === "string"
          ? normalizePermissionMode(String(raw.chosen_mode ?? raw.chosenMode))
          : undefined;
        const rawDecisions = Array.isArray(raw.decisions)
          ? (raw.decisions as Record<string, unknown>[])
              .filter(d => typeof d.id === "string" && typeof d.question === "string" && Array.isArray(d.options))
              .map(d => ({
                id: String(d.id),
                question: String(d.question),
                options: (d.options as unknown[]).filter((o): o is string => typeof o === "string"),
                ...(typeof d.recommended === "string" ? { recommended: d.recommended } : {}),
                ...(typeof d.chosen === "string" ? { chosen: d.chosen } : {}),
              }))
          : undefined;
        const pItem: PlanReviewItem = {
          kind: "plan_review",
          id: requestId,
          requestId,
          ...(typeof raw.bind === "string" && raw.bind ? { bindDigest: raw.bind } : {}),
          ...(typeof (raw.plan_hash ?? raw.planHash) === "string"
            ? { planHash: String(raw.plan_hash ?? raw.planHash) }
            : {}),
          machine: summary.location.machineName,
          runtime,
          title: String(raw.title ?? "执行计划"),
          ...(typeof raw.markdown === "string" && raw.markdown.trim() ? { markdown: raw.markdown } : {}),
          steps,
          ...(rawDecisions && rawDecisions.length > 0 ? { decisions: rawDecisions } : {}),
          continuousAutoRun: Boolean(raw.continuous_auto_run ?? raw.continuousAutoRun),
          allowedModes: allowedModes.length > 0 ? allowedModes : ["read_only"],
          currentMode: effectiveCurrentMode,
          ...(chosenModeRaw ? { chosenMode: chosenModeRaw } : {}),
          state: stRaw === "approved" ? "approved" : stRaw === "changes_requested" ? "declined" : "waiting",
          ...(typeof raw.feedback === "string" && raw.feedback ? { feedback: raw.feedback } : {}),
          ...(stRaw === "approved"
            ? {
                resolution: `已一次确认 · 按「${PERMISSION_MODE_META[chosenModeRaw ?? mode].shortLabel}」连续执行（0 次逐步弹窗）`,
              }
            : stRaw === "changes_requested" && typeof raw.feedback === "string" && raw.feedback
              ? { resolution: `已发回修改：${raw.feedback}` }
              : {}),
          ts,
        };
        items.push(pItem);
      } else if (kind === "secret_request") {
        const requestId = String(raw.request_id ?? raw.requestId ?? id);
        const stRaw = String(raw.status ?? "pending");
        // `use` and `runtime_login` are only offered when the request itself carries a consumer
        // or a login; never invent one, or the card would offer a delivery the machine rejects.
        const consumerHost = raw.consumer_host ?? raw.consumerHost;
        const loginRuntime = raw.login_runtime ?? raw.loginRuntime;
        const ttlSecs = raw.ttl_secs ?? raw.ttlSecs;
        const url = raw.url;
        const deliveredMode = raw.delivered_mode ?? raw.deliveredMode;
        const sItem: SecretItem = {
          kind: "secret",
          id: requestId,
          machine: summary.location.machineName,
          runtime,
          label: String(raw.env_name ?? raw.envName ?? "SECRET"),
          reason: String(raw.description ?? ""),
          ...(typeof url === "string" && url ? { url } : {}),
          consumer: typeof consumerHost === "string" ? { kind: "http", host: consumerHost } : null,
          login: typeof loginRuntime === "string" ? { runtime: loginRuntime } : null,
          ...secretTimes({ ttl: ttlSecs, expiresAt: raw.expires_at, deleteAt: raw.delete_at, cancelReason: raw.cancel_reason }, deliveredMode),
          state:
            stRaw === "submitted"
              ? "saved"
              : stRaw === "cancelled" || stRaw === "deleted"
                ? stRaw === "cancelled" && raw.cancel_reason === "expired" ? "expired" : stRaw
                : "waiting",
          ...(deliveredMode === "use" || deliveredMode === "runtime_login" || deliveredMode === "file"
            ? { deliveredMode }
            : {}),
          ts,
        };
        items.push(sItem);
      } else if (kind === "subtask_card") {
        const subId = String(raw.subtask_id ?? raw.subtaskId ?? id);
        const full = subtasksById.get(subId);
        if (full) {
          items.push(this.mapSubtaskView(full));
        } else {
          items.push({
            kind: "subtask",
            id: subId,
            parentThreadId: threadId,
            parentThreadTitle: summary.title,
            title: String(raw.title ?? "子任务"),
            machine: summary.location.machineName,
            machineOnline: true,
            runtime: summary.location.runtime,
            state: mapSubtaskState(String(raw.status ?? "running")),
            summary: subtaskText(mapSubtaskState(String(raw.status ?? "running")), String(raw.summary ?? ""), this.machineNameOf),
            updatedAt: ts,
            ts,
          });
        }
      } else if (kind === "artifact_card") {
        const artifactId = String(raw.artifact_id ?? raw.artifactId ?? id);
        const artifactKind = bridgeArtifactKind(raw.artifact_kind ?? raw.artifactKind);
        const rawVersion = Number(raw.version);
        const version = Number.isSafeInteger(rawVersion) && rawVersion >= 1 ? rawVersion : 1;
        const deleted = raw.deleted === true;
        const mime =
          artifactKind === "html"
            ? "text/html"
            : artifactKind === "site"
              ? "application/zip"
              : artifactKind === "markdown"
                ? "text/markdown"
                : "text/plain";
        // Demo artifacts arrive with the snapshot; Live ones only after `loadArtifactPreview`
        // fetched and verified this exact version.
        const cacheKey = artifactPreviewKey(threadId, artifactId);
        const loaded = this.artifactPreviewCache.get(cacheKey);
        if (loaded && (deleted || loaded.version !== version)) this.artifactPreviewCache.delete(cacheKey);
        const current = !deleted && loaded?.version === version ? loaded : undefined;
        const previewHtml = deleted ? undefined : current?.html ?? previews[artifactId];
        const previewText = previewHtml === undefined ? current?.text : undefined;
        const rawBytes = Number(raw.byte_len ?? raw.byteLen ?? previewHtml?.length ?? 0);
        items.push({
          kind: "artifact",
          id: artifactId,
          title: String(raw.title ?? "Artifact"),
          artifactKind,
          version,
          bytes: deleted || !Number.isFinite(rawBytes) || rawBytes < 0 ? 0 : rawBytes,
          ...(typeof raw.files === "number" ? { files: raw.files } : {}),
          mime,
          state: deleted ? "deleted" : "active",
          ...(raw.replies === true && !deleted ? { replies: true } : {}),
          ...(typeof raw.website === "string" && !deleted ? { website: raw.website } : {}),
          ...(previewHtml !== undefined ? { previewHtml } : {}),
          ...(previewText !== undefined ? { previewText } : {}),
          ts,
        });
      } else if (kind === "thread_result") {
        items.push({ kind: "thread_result", id, md: String(raw.markdown ?? ""), ts });
      } else if (kind === "step_list") {
        const list = stepListItem(id, raw.status, (raw.data ?? {}) as Record<string, unknown>, ts);
        if (list) items.push(list);
      } else if (kind === "notice") {
        const failed = raw.tone === "error";
        const data = raw.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>)
          : { [failed ? "message" : "title"]: raw.text, level: raw.tone };
        const notice = typeof raw.compaction === "string"
          ? compactionItem(id, raw.compaction, data, ts)
          : data.code === "usage_limited" && data.failure
          ? usageLimitNotice({ item: String(data.item), status: "failed", data: { failure: data.failure, runtime: data.runtime, endedAt: ts }, ts })
          : noticeItem(failed ? "error" : "notice", id, data, ts, this.machineNameOf);
        if (notice) items.push(notice);
      }
    }

    if (
      detail.isRunning &&
      detail.streamingText &&
      !items.some(item => item.kind === "assistant" && item.streaming)
    ) {
      items.push({
        kind: "assistant",
        id: `${threadId}_stream`,
        md: detail.streamingText,
        streaming: true,
        ts: Date.now(),
      });
    }

    const { fileDiffs, changedFiles: derivedChangedFiles } = collectAuthoritativeFileDiffs(items, {
      ...(projectPath ? { projectPath } : {}),
    });
    const mergedChangedFiles = (() => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const path of derivedChangedFiles) {
        if (path && !seen.has(path)) {
          seen.add(path);
          out.push(path);
        }
      }
      if (Array.isArray(detail.changedFiles)) {
        for (const rawPath of detail.changedFiles) {
          if (typeof rawPath !== "string") continue;
          const norm = normalizeDiffPath(rawPath, projectPath);
          if (norm && !seen.has(norm)) {
            seen.add(norm);
            out.push(norm);
          }
        }
      }
      return out;
    })();

    const queued = (detail.queuedMessages ?? []).map(q => ({
      id: q.id,
      text: q.text,
      createdAt: q.queuedAtMs,
      ...readQuestionReply(q.answers),
    }));
    settleFollowUps(items, queued, this.waiting.filter(w => w.threadId === threadId));

    return {
      summary,
      items,
      queued,
      // Zero says that no run has reported how full its context is.
      ...(detail.contextUsedTokens && detail.contextLimitTokens
        ? { contextUsedTokens: detail.contextUsedTokens, contextLimitTokens: detail.contextLimitTokens }
        : {}),
      ...(detail.runUsage?.length
        ? {
            runUsage: detail.runUsage.map(({ tsMs, costMicros, ...run }) => ({
              ...run,
              ts: tsMs,
              ...(costMicros != null ? { costUsd: costMicros / 1_000_000 } : {}),
            })),
          }
        : {}),
      ...(mergedChangedFiles.length > 0 ? { changedFiles: mergedChangedFiles } : {}),
      ...(fileDiffs.length > 0 ? { fileDiffs } : {}),
      ...(detail.attachmentsReady ? { attachmentsReady: detail.attachmentsReady } : {}),
    };
  }

  private readonly machineNameOf = (machineId: string): string | undefined =>
    this.snapshot?.state.machines?.find(m => m.id === machineId)?.name;

  incomingTasks(): IncomingTask[] {
    const state = this.snapshot?.state;
    if (!state?.incomingTasks?.length) return [];
    const machines = this.machines();
    return state.incomingTasks
      .filter(entry => !state.removedMachineIds?.includes(entry.machineId))
      .flatMap(({ threadId, machineId, record }) => {
        const task = readIncomingTask(record, { threadId, target: machineId }, { machines, nameOf: this.machineNameOf });
        return task?.state === "pending" ? [task] : [];
      })
      .sort((a, b) => b.ts - a.ts);
  }

  async decideIncomingTask(id: string, decision: IncomingTaskDecision, remember: boolean): Promise<IncomingTaskOutcome> {
    const task = this.incomingTasks().find(t => t.id === id);
    assertIncomingDecision(task, decision, this.connection() === "connected");
    const outcome = await this.dispatchAction({
      kind: "decideIncomingTask",
      threadId: task.threadId,
      requestId: task.requestId,
      accept: decision === "accept",
      remember: remember && !task.onceOnly,
    });
    return outcome.rememberSkipped === true ? { rememberSkipped: true } : {};
  }

  attentionItems(): AttentionItem[] {
    const threadAttention = this.threadAttention();
    const incoming = [...this.incomingTasks().map(incomingTaskAttention), ...stageAttention(this)];
    return incoming.length ? [...incoming, ...threadAttention].sort((a, b) => b.ts - a.ts) : threadAttention;
  }

  private threadAttention(): AttentionItem[] {
    if (!this.snapshot) return [];
    const threadsById = new Map((this.snapshot.state.threads ?? []).map(t => [t.id, t]));
    const subtasksById = new Map((this.snapshot.state.subtasks ?? []).map(s => [s.id, s]));
    return (this.snapshot.state.attention ?? []).map(a => {
      const kind: WaitingKind =
        a.kind === "question"
          ? "question"
          : a.kind === "plan_review"
            ? "plan"
            : a.kind === "secret"
              ? "secret"
              : "approval";
      const sub = a.kind === "subtask_input" ? subtasksById.get(a.requestId) : undefined;
      const asks = sub?.openQuestion || sub?.blockingReason;
      const thr = threadsById.get(a.threadId);
      const machineId = sub?.machineId ?? thr?.machineId ?? "";
      const runtimeId = normalizeRuntimeId(sub?.runtime ?? thr?.runtime);
      return {
        id: a.id,
        threadId: a.threadId,
        threadTitle: a.threadTitle,
        machineId,
        machineName: a.machineName,
        runtime: runtimeMeta(runtimeId).label,
        kind: asks ? "question" : kind,
        itemId: a.requestId,
        title: daemonText(a.title, this.machineNameOf),
        subtitle: daemonText(a.subtitle, this.machineNameOf),
        ts: a.createdAtMs,
      };
    });
  }

  subtasks(): SubtaskItem[] {
    if (!this.snapshot) return [];
    return (this.snapshot.state.subtasks ?? []).map(s => this.mapSubtaskView(s));
  }

  usageCalendar(filter: Omit<UsageFilter, "range">): UsageCalendarDay[] {
    return usageCalendar(this.machines(), filter, Date.now());
  }

  usage(filter: UsageFilter): UsageSnapshot {
    const reporting = this.machines();
    // An app of an earlier version hands over only totals.
    if (reporting.some(machine => machine.usage || machine.usageConsent)) return usageSnapshot(reporting, filter, Date.now());
    const u = this.snapshot?.state.usage;
    const allDaily = u?.daily ?? [];
    const supportedRanges: UsageRange[] =
      allDaily.length > 30 ? ["24h", "7d", "30d", "90d"] : ["24h", "7d", "30d"];

    if (!u) {
      return {
        range: filter.range,
        sessions: 0,
        activeRuntimes: [],
        totalCostUsd: 0,
        totalTokens: 0,
        tokenSplit: { cacheRead: 0, cacheWrite: 0, output: 0, uncachedInput: 0, cacheSavingsUsd: 0 },
        buckets: [],
        models: [],
        limits: [],
        capabilities: {
          ranges: supportedRanges,
          machineFilter: false,
          tokenSplitAvailable: false,
          cacheWriteAvailable: false,
          cacheSavingsAvailable: false,
        },
      };
    }

    // Rust AppState.usage does not partition daily/byRuntime/quotas by machineId.
    // Never return unchanged aggregate totals pretending to be machine-filtered.
    if (filter.machineId !== null) {
      return {
        range: filter.range,
        sessions: 0,
        activeRuntimes: [],
        totalCostUsd: 0,
        totalTokens: 0,
        tokenSplit: { cacheRead: 0, cacheWrite: 0, output: 0, uncachedInput: 0, cacheSavingsUsd: 0 },
        buckets: [],
        models: [],
        limits: [],
        capabilities: {
          ranges: supportedRanges,
          machineFilter: false,
          tokenSplitAvailable: false,
          cacheWriteAvailable: false,
          cacheSavingsAvailable: false,
          notes: ["当前桌面桥接尚未按单台机器拆分历史用量与额度，请切换回「所有机器」查看合计。"],
        },
      };
    }

    const runtimeEntries = (u.byRuntime ?? []).map(row => ({
      ...row,
      runtimeLabel: runtimeMeta(normalizeRuntimeId(row.runtime)).label,
    }));
    const filteredRuntimeEntries = runtimeEntries.filter(
      row => !filter.runtime || row.runtimeLabel === filter.runtime,
    );

    const availableRuntimeOrder: RuntimeLabel[] = [];
    for (const rt of ["Claude Code", "Codex", "Antigravity"] as RuntimeLabel[]) {
      const hasInSummary = runtimeEntries.some(r => r.runtimeLabel === rt);
      const hasInDaily = allDaily.some(d =>
        rt === "Claude Code"
          ? d.claudeCostUsd > 0 || d.claudeTokens > 0
          : rt === "Codex"
            ? d.codexCostUsd > 0 || d.codexTokens > 0
            : d.agyCostUsd > 0 || d.agyTokens > 0,
      );
      if ((hasInSummary || hasInDaily) && (!filter.runtime || filter.runtime === rt)) {
        availableRuntimeOrder.push(rt);
      }
    }

    const sliceCount =
      filter.range === "24h" ? 1 : filter.range === "7d" ? 7 : filter.range === "30d" ? 30 : 90;
    const dailySlice = allDaily.slice(-sliceCount);
    const isFullWindow = dailySlice.length === allDaily.length && allDaily.length > 0;

    const bucketTotalsByRuntime = new Map<RuntimeLabel, { cost: number; tokens: number }>();
    const buckets: UsageBucket[] = dailySlice.map((d, i) => {
      const byRuntimeCost: Partial<Record<RuntimeLabel, number>> = {};
      const byRuntimeTokens: Partial<Record<RuntimeLabel, number>> = {};
      const add = (rt: RuntimeLabel, cost: number, tokens: number) => {
        if (filter.runtime && filter.runtime !== rt) return;
        byRuntimeCost[rt] = cost;
        byRuntimeTokens[rt] = tokens;
        const cur = bucketTotalsByRuntime.get(rt) ?? { cost: 0, tokens: 0 };
        cur.cost += cost;
        cur.tokens += tokens;
        bucketTotalsByRuntime.set(rt, cur);
      };
      add("Claude Code", d.claudeCostUsd, d.claudeTokens);
      add("Codex", d.codexCostUsd, d.codexTokens);
      add("Antigravity", d.agyCostUsd, d.agyTokens);
      return {
        key: `${filter.range}:${d.date}:${i}`,
        label: d.date,
        byRuntimeCost,
        byRuntimeTokens,
      };
    });

    const notes: string[] = [];
    if (filter.range === "24h" && dailySlice.length > 0) {
      notes.push("当前桥接按天聚合历史用量，24 小时视图展示最近 1 天的日统计。");
    }

    let totalCostUsd = 0;
    let totalTokens = 0;
    let sessions = 0;
    let models: UsageModelRow[] = [];
    let cacheRead = 0;
    let output = 0;
    let uncachedInput = 0;
    let tokenSplitAvailable = false;

    if (isFullWindow && filteredRuntimeEntries.length > 0) {
      totalCostUsd = Number(
        filteredRuntimeEntries.reduce((sum, r) => sum + r.costUsd, 0).toFixed(2),
      );
      totalTokens = filteredRuntimeEntries.reduce((sum, r) => sum + r.totalTokens, 0);
      sessions = filter.runtime
        ? filteredRuntimeEntries.reduce((sum, r) => sum + r.sessionCount, 0)
        : u.activeSessions;
      cacheRead = filteredRuntimeEntries.reduce((sum, r) => sum + r.cachedTokens, 0);
      output = filteredRuntimeEntries.reduce((sum, r) => sum + r.outputTokens, 0);
      uncachedInput = filteredRuntimeEntries.reduce((sum, r) => sum + r.inputTokens, 0);
      tokenSplitAvailable = cacheRead + output + uncachedInput > 0;
      models = filteredRuntimeEntries
        .map(r => ({
          model: r.label,
          runtime: r.runtimeLabel,
          costUsd: Number(r.costUsd.toFixed(2)),
          tokens: r.totalTokens,
          shareCost: totalCostUsd > 0 ? r.costUsd / totalCostUsd : 0,
          shareTokens: totalTokens > 0 ? r.totalTokens / totalTokens : 0,
        }))
        .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);
    } else {
      for (const rt of availableRuntimeOrder) {
        const entry = bucketTotalsByRuntime.get(rt);
        if (!entry) continue;
        totalCostUsd += entry.cost;
        totalTokens += entry.tokens;
      }
      totalCostUsd = Number(totalCostUsd.toFixed(2));
      // Daily buckets do not include per-day session count or input/output/cache split.
      sessions = 0;
      tokenSplitAvailable = false;
      models = availableRuntimeOrder
        .map(rt => {
          const entry = bucketTotalsByRuntime.get(rt) ?? { cost: 0, tokens: 0 };
          return {
            model: rt,
            runtime: rt,
            costUsd: Number(entry.cost.toFixed(2)),
            tokens: entry.tokens,
            shareCost: totalCostUsd > 0 ? entry.cost / totalCostUsd : 0,
            shareTokens: totalTokens > 0 ? entry.tokens / totalTokens : 0,
          };
        })
        .filter(row => row.costUsd > 0 || row.tokens > 0)
        .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);
    }

    const machines = this.machines();
    const limitNotes = quotaFailures(machines, Date.now(), filter.runtime).map(failure => failure.text);
    // A window the host did not name has the time the machine was last seen, not that of a reading.
    const isCached = (runtime: Machine["runtimes"][number], machine: Machine) => {
      const read = extractRuntimeQuotaGroups(machine, runtime, Date.now())
        .filter(group => group.windows.some(window => window.window !== "unknown"));
      return !!runtime.quotaError && (!read.length || read.some(group => group.quotaError));
    };
    const limits: QuotaLimitItem[] = (u.quotas ?? [])
      .map(q => {
        const rtId = normalizeRuntimeId(q.runtime);
        const rtLabel = runtimeMeta(rtId).label;
        return {
          id: q.id,
          machineId: "",
          machineName: "全部机器",
          runtimeId: rtId,
          runtime: rtLabel,
          windowLabel: q.label,
          kind: "percent" as const,
          remainingPct: Math.round(q.remainingFraction * 100),
          limited: q.remainingFraction <= 0,
          ...(machines.some(m => m.online && m.runtimes.some(rt => rt.id === rtId && isCached(rt, m))) ? { cached: true } : {}),
        };
      })
      .filter(q => !filter.runtime || q.runtime === filter.runtime)
      .sort((a, b) => {
        const aWarn = a.limited || (a.remainingPct ?? 100) <= 15 ? 0 : 1;
        const bWarn = b.limited || (b.remainingPct ?? 100) <= 15 ? 0 : 1;
        if (aWarn !== bWarn) return aWarn - bWarn;
        return (a.remainingPct ?? 100) - (b.remainingPct ?? 100);
      });

    return {
      range: filter.range,
      sessions,
      activeRuntimes: availableRuntimeOrder,
      totalCostUsd,
      totalTokens,
      tokenSplit: {
        cacheRead,
        cacheWrite: 0,
        output,
        uncachedInput,
        cacheSavingsUsd: 0,
      },
      buckets,
      models,
      limits,
      ...(limitNotes.length ? { limitNotes } : {}),
      capabilities: {
        ranges: supportedRanges,
        machineFilter: false,
        tokenSplitAvailable,
        cacheWriteAvailable: false,
        cacheSavingsAvailable: false,
        ...(notes.length > 0 ? { notes } : {}),
      },
    };
  }

  private known: { account: string; profile: AccountProfile } | undefined;
  private readonly loginPort = loginMethodsPort({
    request: async (operation, body) => {
      const { status, body: reply } = await this.dispatchAction({ kind: "loginMethods", operation, body: body ?? null });
      return { status: Number(status), body: reply };
    },
    email: () => this.account().email,
    opensLinks: true,
    close: () => void this.dispatchAction({ kind: "loginMethods", operation: "close" }).catch(() => {}),
    seen: list => this.remember(profileOf(list)),
  });

  private readonly cloudPort = cloudMachinesPort(async ({ op, agent }) => {
    const { status, body } = await this.dispatchAction({ kind: "cloudMachines", operation: op, agent: agent ?? null });
    return { status: Number(status), body };
  });

  get cloudMachines(): CloudMachinesPort | undefined {
    return this.config.cloudMachines && this.accountId && !this.isDemo() ? this.cloudPort : undefined;
  }

  get loginMethods(): LoginMethodsPort | undefined {
    return this.accountId && !this.isDemo() ? this.loginPort : undefined;
  }

  private remember(profile: AccountProfile): void {
    if (!this.accountId) return;
    this.known = { account: this.accountId, profile };
    this.emit({ type: "devices" });
  }

  account(): AccountProfile {
    const account = this.accountId;
    if (account && !this.isDemo() && this.known?.account !== account) {
      this.known = { account, profile: {} };
      // The engine keeps the list it read when this device signed in.
      void this.dispatchAction({ kind: "loginMethods", operation: "known" })
        .then(reply => { if (reply.status === 200 && this.accountId === account) this.remember(profileOf(loginMethodsOf(reply.body))); })
        .catch(() => {});
    }
    return { ...this.known?.profile, ...(this.email && { email: this.email }) };
  }

  devices(): DeviceRosterItem[] {
    if (Array.isArray(this.snapshot?.devices) && (this.snapshot.devices.length > 0 || !this.isDemo())) {
      return this.snapshot.devices.map(d => ({ ...d }));
    }
    if (this.isDemo()) {
      return this.machines().map((m, idx) => ({
        device: m.id,
        name: m.name,
        role: "machine" as const,
        platform: m.os,
        addedAt: m.lastSeenAt ?? Date.now(),
        current: idx === 0,
        online: m.online,
        securityCode: [],
      }));
    }
    return [];
  }

  localMachineOffer(): LocalMachineOffer | null {
    return this.snapshot?.state.settings?.localMachineOffer ?? null;
  }

  localMachine(): LocalMachineInfo | null {
    return this.snapshot?.state.settings?.localMachine ?? null;
  }

  async answerLocalMachineOffer(allow: boolean): Promise<void> {
    await this.dispatchAction({ kind: allow ? "reconcileLocalMachine" : "declineLocalMachine" });
  }

  async updateLocalMachine(): Promise<void> {
    await this.dispatchAction({ kind: "updateLocalMachine" });
  }

  /** Takes this computer out of the account it is in, and adds it to the one signed in to here. */
  async switchLocalMachineAccount(): Promise<void> {
    await this.dispatchAction({ kind: "switchLocalMachineAccount" });
  }

  /** An app that does not report it has no such page to remember. */
  agentSetupPending(): boolean {
    return this.snapshot?.state.settings?.agentSetupDone === false;
  }

  async finishAgentSetup(): Promise<void> {
    await this.dispatchAction({ kind: "finishAgentSetup" });
  }

  /** Works on this computer without an account; starts its daemon if none runs. */
  async startLocalUse(): Promise<void> {
    await this.dispatchAction({ kind: "startLocalUse" });
  }

  /** The same on a computer that is in an account. It leaves the account and keeps its conversations. */
  async leaveAccountForLocalUse(): Promise<void> {
    await this.dispatchAction({ kind: "leaveAccountForLocalUse" });
  }

  /** The app was replaced by another build, and the system keeps the keys of the earlier one for the person to release. */
  earlierSignInLocked(): boolean {
    return this.snapshot?.state.settings?.earlierSignInLocked === true;
  }

  /** Finishes the waiting sign-in with those keys. The system asks the person first. */
  async unlockEarlierSignIn(): Promise<void> {
    await this.dispatchAction({ kind: "unlockEarlierSignIn" });
  }

  pendingAccount(): PendingAccount | null {
    return this.snapshot?.state.settings?.pendingAccount ?? null;
  }

  async forgetPendingAccount(): Promise<void> {
    await this.dispatchAction({ kind: "forgetPendingAccount" });
  }

  toasts(): { id: string; tone: string; title: string; detail?: string | null }[] {
    return Array.isArray(this.snapshot?.state.toasts) ? this.snapshot.state.toasts : [];
  }

  subscribe(listener: (event: DataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  readonly sendsFiles = true;

  /** Messages sent while their machine was offline. They leave once the thread shows them. */
  private waiting: (WaitingMessage & { threadId: ThreadId })[] = [];

  waitingMessages(threadId: ThreadId): WaitingMessage[] {
    const own = this.waiting.filter(w => w.threadId === threadId);
    if (own.length === 0) return own;
    const items = this.thread(threadId)?.items ?? [];
    // A machine that closed the thread refuses whatever still waited for it.
    const closed = this.index().threads.get(threadId)?.move?.state === "moved";
    return own
      .filter(w => !items.some(i => i.kind === "user" && i.ts >= w.sentAt && i.md === w.text))
      .map(w => (closed ? { ...w, failed: true } : w));
  }

  /** A message for an offline machine answers its question too. Without the link it answers every follow-up question before it. */
  private replyIsOnItsWay(threadId: ThreadId, raw: Record<string, unknown>): boolean {
    const asked = Number(raw.ts_ms ?? raw.tsMs ?? 0);
    return raw.follow_up === true && this.waiting.some(w =>
      w.threadId === threadId && !w.failed && (w.answers?.question === raw.id || (raw.linked !== true && w.sentAt >= asked)));
  }

  async dismissWaitingMessage(threadId: ThreadId, id: string): Promise<void> {
    this.waiting = this.waiting.filter(w => w.id !== id);
    this.emit({ type: "thread", threadId });
  }

  private readonly uploads = new AttachmentUploads<void>();

  async uploadAttachment(threadId: ThreadId, attachment: PendingAttachment, { signal, onProgress }: UploadOptions = {}): Promise<void> {
    if (!attachment.blob) return;
    onProgress?.(0.1);
    const stored = this.uploads.start(threadId, attachment.blob, async () => {
      const [file] = await bridgeAttachmentPayload([attachment]);
      await this.dispatchAction({ kind: "uploadAttachment", threadId, attachment: file });
    });
    try {
      await stored;
    } catch (err) {
      throw localizeAttachmentError(err);
    }
    if (!signal?.aborted) onProgress?.(1);
  }

  /** What goes to the app with a message. A file that it has already stored goes without its content. */
  private async filesFor(threadId: ThreadId, attachments: readonly PendingAttachment[] = []): Promise<BridgeAttachmentPayload[]> {
    if (attachments.length > MAX_BRIDGE_ATTACHMENTS) throw new ProtocolError("too_many", ATTACHMENT_ERROR_TEXT.too_many!);
    const stored = await Promise.all(attachments.map(async ({ blob }) => {
      const upload = blob && this.uploads.find(threadId, blob);
      return upload ? await upload.then(() => true, () => false) : false;
    }));
    const rest = await bridgeAttachmentPayload(attachments.filter((_, i) => !stored[i]));
    return attachments.map(({ id, name, mime, bytes }, i) => (stored[i] ? { id, name, mime, bytes } : rest.shift()!));
  }

  private machineIsOffline(threadId: ThreadId): boolean {
    const machineId = this.snapshot?.state.threads?.find(t => t.id === threadId)?.machineId;
    const machine = this.snapshot?.state.machines?.find(m => m.id === machineId);
    return Boolean(machine && !machine.online && !machine.presenceUnknown);
  }

  /** The messages on their way, by the names under which the app says that the service keeps them. */
  private readonly sends = new Map<string, () => void>();

  private async deliver(
    kind: "sendMessage" | "steer" | "queueMessage",
    threadId: ThreadId,
    text: string,
    files: readonly PendingAttachment[] = [],
    answers?: QuestionReply,
    onStored?: () => void,
  ): Promise<void> {
    const attachments = await this.filesFor(threadId, files);
    const sentAt = Date.now();
    const message = { id: `wait_${sentAt}_${this.waiting.length}`, threadId, text, files: attachments.length, sentAt, ...(answers ? { answers } : {}) };
    const wait = () => {
      this.waiting.push(message);
      this.emit({ type: "thread", threadId });
    };
    const sendId = crypto.randomUUID();
    if (onStored) this.sends.set(sendId, onStored);
    const body = { kind, threadId, text, ...(onStored && { sendId }) };
    const sent = this.dispatchAction({ ...body, attachments, ...(answers ? { answers } : {}) }).catch(async (err: unknown) => {
      if (!(err instanceof Error) || !err.message.includes("(missing_bytes)")) throw err;
      // The app started again since it stored the files.
      for (const { blob } of files) if (blob) this.uploads.forget(threadId, blob);
      return this.dispatchAction({ ...body, attachments: await this.filesFor(threadId, files) });
    }).finally(() => this.sends.delete(sendId));
    try {
      if (!this.machineIsOffline(threadId)) {
        await sent;
        return;
      }
      // Nobody answers there. A refusal by this device comes at once, and anything later is about a message on its way.
      const answered = await Promise.race([
        sent.then(() => true),
        new Promise<false>(resolve => setTimeout(resolve, OFFLINE_ANSWER_MS, false)),
      ]);
      if (answered) return;
      wait();
      sent.then(
        () => void this.dismissWaitingMessage(threadId, message.id),
        (err: unknown) => {
          if (err instanceof ProtocolError && err.code === "delivery_unknown") return;
          this.waiting = this.waiting.map(w => (w.id === message.id ? { ...w, failed: true } : w));
          this.emit({ type: "thread", threadId });
        },
      );
    } catch (err) {
      // The relay keeps the message until its machine is back.
      if (err instanceof ProtocolError && err.code === "delivery_unknown" && this.machineIsOffline(threadId)) {
        wait();
        return;
      }
      if (err instanceof ProtocolError && err.code === "stale_run") {
        throw new ProtocolError("stale_run", "当前没有正在运行的回复，请直接发送或加入队列。");
      }
      throw localizeAttachmentError(err);
    }
  }

  async sendMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[], answers?: QuestionReply, onStored?: () => void): Promise<void> {
    // A thread that was moved leaves its questions behind.
    await this.mover.deliver(threadId, target => this.deliver("sendMessage", target, text, attachments, target === threadId ? answers : undefined, onStored));
  }

  async steer(threadId: ThreadId, text: string, attachments?: PendingAttachment[], answers?: QuestionReply, onStored?: () => void): Promise<void> {
    // The run this was meant for ended with the move.
    await this.mover.deliver(threadId, (target, moved) => this.deliver(moved ? "sendMessage" : "steer", target, text, attachments, target === threadId ? answers : undefined, onStored));
  }

  async queueMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[], onStored?: () => void): Promise<void> {
    await this.mover.deliver(threadId, target => this.deliver("queueMessage", target, text, attachments, undefined, onStored));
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

  async editQueued(threadId: ThreadId, queuedId: string, text: string): Promise<void> {
    await this.dispatchAction({ kind: "editQueued", threadId, queuedId, text });
  }

  async removeQueued(threadId: ThreadId, queuedId: string): Promise<void> {
    await this.dispatchAction({ kind: "removeQueued", threadId, queuedId });
  }

  async promoteQueued(threadId: ThreadId, queuedId: string): Promise<void> {
    await this.dispatchAction({ kind: "promoteQueued", threadId, queuedId });
  }

  async interrupt(threadId: ThreadId): Promise<void> {
    await this.dispatchAction({ kind: "interrupt", threadId });
  }

  async approve(threadId: ThreadId, itemId: string, decision: ApprovalDecision, feedback?: string): Promise<ApprovalReceipt> {
    const outcome = await this.dispatchAction({
      kind: "approve",
      threadId,
      requestId: itemId,
      decision,
      ...(feedback ? { feedback } : {}),
    });
    return {
      decision,
      by: "Bosun Desktop",
      at: Date.now(),
      signaturePreview: String(outcome.decisionId ?? "signed").slice(0, 12),
      ...(feedback ? { feedback } : {}),
    };
  }

  async answerQuestion(threadId: ThreadId, itemId: string, answer: QuestionAnswer | null): Promise<void> {
    const snap = this.thread(threadId);
    const item = snap?.items.find((i): i is QuestionItem => i.kind === "question" && i.id === itemId);
    if (item?.followUp && answer) {
      const answers = { question: questionRecord(item), questions: item.questions.map(({ id, header, prompt }) => ({ id, header, prompt })), answer };
      return sendFollowUpReply(this, threadId, snap!.summary.running, followUpReply(item, answer), answers);
    }
    // Only a machine that ties answers to their question can close one that nothing waits for.
    if (item?.followUp && !item.linked) return;
    await this.dispatchAction({
      kind: "answerQuestion",
      threadId,
      requestId: itemId,
      ...(answer ? { answers: answer } : { skip: true }),
    });
  }

  async reviewPlan(
    threadId: ThreadId,
    itemId: string,
    decision:
      | { start: true; mode: PermissionMode; steps?: string[]; decisions?: Record<string, string> }
      | { start: false; feedback: string },
  ): Promise<void> {
    if (decision.start) {
      await this.dispatchAction({
        kind: "reviewPlan",
        threadId,
        requestId: itemId,
        start: true,
        mode: decision.mode,
        ...(decision.steps ? { steps: decision.steps } : {}),
        ...(decision.decisions ? { decisions: decision.decisions } : {}),
      });
    } else {
      await this.dispatchAction({
        kind: "reviewPlan",
        threadId,
        requestId: itemId,
        start: false,
        feedback: decision.feedback,
      });
    }
  }

  async provideSecret(threadId: ThreadId, itemId: string, value: string, delivery: SecretDelivery): Promise<void> {
    await this.dispatchAction({
      kind: "provideSecret",
      threadId,
      requestId: itemId,
      value,
      delivery,
    });
  }

  async declineSecret(threadId: ThreadId, itemId: string): Promise<void> {
    await this.dispatchAction({ kind: "declineSecret", threadId, requestId: itemId });
  }

  async deleteSecret(threadId: ThreadId, itemId: string): Promise<void> {
    await this.dispatchAction({ kind: "deleteSecret", threadId, requestId: itemId });
  }

  private findSubtaskThreadId(subtaskId: string): string {
    return this.subtasks().find(s => s.id === subtaskId)?.parentThreadId ?? "";
  }

  async replyToSubtask(subtaskId: string, text: string, question?: string): Promise<void> {
    await this.dispatchAction({
      kind: "replySubtask",
      threadId: this.findSubtaskThreadId(subtaskId),
      subtaskId,
      text,
      ...(question ? { question } : {}),
    });
  }

  async approveSubtask(subtaskId: string, decision: "approve_once" | "decline"): Promise<void> {
    const task = this.subtasks().find(s => s.id === subtaskId);
    if (!task) throw new Error(rejectionText("unknown_task"));
    await answerChildApproval(this, task, decision);
  }

  async cancelSubtask(subtaskId: string): Promise<void> {
    await this.dispatchAction({
      kind: "cancelSubtask",
      threadId: this.findSubtaskThreadId(subtaskId),
      subtaskId,
    });
  }

  async retrySubtask(subtaskId: string): Promise<void> {
    await this.dispatchAction({
      kind: "retrySubtask",
      threadId: this.findSubtaskThreadId(subtaskId),
      subtaskId,
    });
  }

  async integrateSubtask(subtaskId: string, decision: SubtaskIntegrationDecision): Promise<void> {
    const task = this.subtasks().find(s => s.id === subtaskId);
    if (!task) throw new ProtocolError("unknown_task", rejectionText("unknown_task"));
    await aboutCommits(this.dispatchAction({ kind: "moveSubtask", command: integrateCommand(task, decision) }));
  }

  stageLevel(threadId: ThreadId): StageLevel | undefined {
    return stageLevelOf(this, threadId);
  }

  async setStageLevel(threadId: ThreadId, level: StageLevel): Promise<void> {
    await this.dispatchAction({ kind: "moveSubtask", command: stagesCommand(threadId, level) });
  }

  async resumeLimit({ threadId, ...pause }: LimitResumeInput): Promise<boolean> {
    return (await this.dispatchAction({ kind: "resumeLimit", thread: threadId, ...pause })).goesOn === true;
  }

  async moveSubtask(command: TaskClientCommand): Promise<HandoffPreview | undefined> {
    const { handoff } = await this.dispatchAction({ kind: "moveSubtask", command });
    return command.op === "task_handoff_preview" ? parseHandoffPreview(handoff) : undefined;
  }

  machineReplacements(): MachineReplacementMap {
    return readReplacements(this.snapshot?.state.settings?.machineReplacements);
  }

  canReplaceMachines(): boolean {
    // The host reads all settings of the account at once.
    return this.usageLimitChoice() !== undefined;
  }

  async replaceMachines(changes: ReplacementChanges): Promise<void> {
    await this.dispatchAction({ kind: "replaceMachines", changes: Object.fromEntries(changes) });
  }

  usageLimitChoice(): UsageLimitChoice | undefined {
    return this.connection() === "connected" ? this.snapshot?.state.settings?.usageLimit ?? undefined : undefined;
  }

  async setUsageLimitChoice(change: Partial<UsageLimitChoice>): Promise<void> {
    await this.dispatchAction({ kind: "setUsageLimitChoice", ...change });
  }

  websiteChoice(): WebsiteChoice | undefined {
    return this.connection() === "connected" ? this.snapshot?.state.settings?.website ?? undefined : undefined;
  }

  async setWebsiteChoice(change: WebsiteChange): Promise<void> {
    await this.dispatchAction({
      kind: "setWebsiteChoice",
      ...(change.auto !== undefined && { auto: change.auto }),
      ...(change.key !== undefined && { key: change.key ?? "" }),
    });
  }

  async openArtifactExternal(threadId: ThreadId, artifactId: string): Promise<void> {
    try {
      await this.dispatchAction({
        kind: "openArtifact",
        threadId,
        artifactId,
        openBrowser: true,
      });
    } catch (err) {
      throw localizeArtifactError(err);
    }
  }

  artifactSite(threadId: ThreadId, artifactId: string): ArtifactSite | undefined {
    return this.artifactSites.get(artifactPreviewKey(threadId, artifactId));
  }

  /**
   * Asks the Rust core for an artifact's content. The core downloads the encrypted object,
   * authenticates it against the signed record and only then answers, so whatever lands in
   * `previewHtml` / `previewText` is the verified content of the version the card shows.
   */
  async loadArtifactPreview(threadId: ThreadId, artifactId: string): Promise<void> {
    const current = this.thread(threadId)?.items.find(
      (i): i is ArtifactItem => i.kind === "artifact" && i.id === artifactId,
    );
    if (!current || current.state !== "active") {
      throw new ProtocolError("not_found", "未找到可预览的产物");
    }
    if (current.previewHtml !== undefined || current.previewText !== undefined) return;
    const key = artifactPreviewKey(threadId, artifactId);
    // A new version is another file, so it does not join the load of the one before.
    const loadKey = `${key}:${current.version}`;
    const inFlight = this.artifactPreviewLoads.get(loadKey);
    if (inFlight) return inFlight;

    const loadTask = (async () => {
      let outcome: Record<string, unknown>;
      try {
        outcome = await this.dispatchAction({ kind: "loadArtifactPreview", threadId, artifactId });
      } catch (err) {
        throw localizeArtifactError(err);
      }
      const version = Number(outcome.version);
      const site = outcome.site as { archive: string; entry?: string | null } | undefined;
      const archive = site && fromB64u(site.archive);
      const compiled = archive && await compileStaticSiteBundle(archive, site.entry ? { entry: site.entry } : {});
      const html = compiled ? compiled.html : typeof outcome.html === "string" ? outcome.html : undefined;
      const text = typeof outcome.text === "string" ? outcome.text : undefined;
      if (
        this.closed ||
        outcome.kind !== "artifactPreview" ||
        outcome.artifactId !== artifactId ||
        !Number.isSafeInteger(version) ||
        (html === undefined && text === undefined)
      ) {
        return;
      }
      // A late answer for an older version does not push out what is there.
      if ((this.artifactPreviewCache.get(key)?.version ?? 0) > version) return;
      if (compiled) rememberSite(this.artifactSites, key, { version, archive, entry: compiled.entry });
      this.artifactPreviewCache.delete(key);
      this.artifactPreviewCache.set(key, html !== undefined ? { version, html } : { version, text: text! });
      while (this.artifactPreviewCache.size > MAX_BRIDGE_ARTIFACT_PREVIEWS) {
        const oldest = this.artifactPreviewCache.keys().next().value;
        if (oldest === undefined) break;
        this.artifactPreviewCache.delete(oldest);
      }
      this.emit({ type: "thread", threadId });
    })();

    this.artifactPreviewLoads.set(loadKey, loadTask);
    try {
      await loadTask;
    } finally {
      if (this.artifactPreviewLoads.get(loadKey) === loadTask) this.artifactPreviewLoads.delete(loadKey);
    }
  }

  async createThread(input: CreateThreadInput): Promise<ThreadId> {
    // Reads the files first, so a file that is too large does not leave an empty thread behind.
    assertAttachmentsFit(input.attachments);
    const files = input.attachments ?? [];
    await bridgeAttachmentPayload(files);
    const title = input.title || titleFromMessage(input.text);
    const context = input.context && { goal: input.context.goal, rules: input.context.rules, decisions: input.context.decisions };
    const outcome = await this.dispatchAction({
      kind: "createThread",
      machineId: input.machineId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      workspaceMode: input.workspaceMode,
      ...(input.base ? { base: input.base } : {}),
      ...(input.worktree ? { worktree: input.worktree } : {}),
      runtimeId: input.runtimeId,
      ...(input.model ? { model: input.model } : {}),
      permissionMode: input.permissionMode,
      ...(input.role ? { role: input.role } : {}),
      ...(input.home ? { home: input.home } : {}),
      ...(title ? { title } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      // Files go apart, once the thread is there.
      text: files.length ? "" : input.text,
      ...(input.home && input.brief?.text.trim() ? { brief: { text: input.brief.text, by: input.brief.by } } : {}),
      ...(input.home && input.ticket ? { ticket: input.ticket } : {}),
      ...(input.tickets?.length ? { tickets: input.tickets.map(({ id, title, text, by, createdAt }) => ({ id, title, text, by, createdAt })) } : {}),
      ...(input.id && input.continues
        ? { successor: { nonce: input.id.nonce, continues: input.continues, expiresAt: input.expiresAt, ...(context ? { context } : {}) } }
        : {}),
    });
    const threadId = String(outcome.threadId ?? "");
    const unsent = outcome.unsent as { code: string; error?: string } | undefined;
    if (unsent) {
      throw new ThreadCreatedError(threadId, new ProtocolError(unsent.code, refusalText(unsent) ?? "请稍后重试。"));
    }
    if (files.length) {
      try {
        await this.deliver("sendMessage", threadId, input.text, files);
      } catch (err) {
        throw new ThreadCreatedError(threadId, err);
      }
    }
    return threadId;
  }

  /** Forks whose answer never came, by what they start from. */
  private readonly unansweredForks = new Map<string, string>();

  async forkThread({ threadId, item, mode, workspace }: ForkThreadInput): Promise<ThreadId> {
    const key = `${threadId}\n${item}`;
    const nonce = this.unansweredForks.get(key) ?? b64u(crypto.getRandomValues(new Uint8Array(16)));
    this.unansweredForks.set(key, nonce);
    try {
      const outcome = await this.dispatchAction({ kind: "forkThread", thread: threadId, item, nonce, mode, workspace });
      this.unansweredForks.delete(key);
      return String(outcome.threadId ?? "");
    } catch (err) {
      if (commandFailure(err).kind !== "unknown") this.unansweredForks.delete(key);
      throw err;
    }
  }

  async settleFork(threadId: ThreadId, item: string, attempt: string, choice: ForkSeedChoice): Promise<void> {
    await this.dispatchAction({ kind: "settleFork", thread: threadId, item, attempt, choice });
  }

  private async changeTask(threadId: ThreadId, change: Record<string, unknown> & { type: string }): Promise<void> {
    await this.dispatchAction({ kind: "changeTask", threadId, change });
  }

  async setThreadBrief(threadId: ThreadId, { rev, text }: ThreadBriefEdit): Promise<void> {
    await this.changeTask(threadId, { type: "saveBrief", rev, text });
  }

  async saveTicket(chatId: ThreadId, { id, rev, title, text }: ProjectTicketEdit): Promise<void> {
    await this.changeTask(chatId, { type: "saveTicket", ticket: id, rev, title, text });
  }

  async deleteTicket(chatId: ThreadId, ticketId: string): Promise<void> {
    await this.changeTask(chatId, { type: "closeTicket", ticket: ticketId });
  }

  async setThreadTitle(threadId: ThreadId, title: string): Promise<void> {
    await this.dispatchAction({ kind: "setThreadTitle", threadId, title });
  }

  async setThreadTicketKey(threadId: ThreadId, key: string | null): Promise<void> {
    await this.changeTask(threadId, { type: "ticketKey", key });
  }

  private machineOf(threadId: ThreadId): Machine | undefined {
    const id = this.threads().find(thread => thread.id === threadId)?.location.machineId;
    return this.machines().find(machine => machine.id === id);
  }

  canDeleteThread(threadId: ThreadId): boolean {
    return this.snapshot?.state.settings?.threadDeletion === true && this.machineOf(threadId)?.supportsThreadDeletion === true;
  }

  async deleteThread(threadId: ThreadId): Promise<void> {
    const machine = reachableMachine(this.machineOf(threadId));
    checkThreadDeleted(await this.changeMachine(machine.id, threadDeleteCommand(threadId)), threadId);
  }

  async replyArtifact(threadId: ThreadId, reply: ArtifactReply): Promise<ArtifactReplyReceipt> {
    const machine = reachableMachine(this.machineOf(threadId));
    return readArtifactReplyReceipt(await this.changeMachine(machine.id, { ...artifactReplyCommand(threadId, reply) }), threadId);
  }

  async deleteArtifact(threadId: ThreadId, artifactId: string): Promise<void> {
    const machine = reachableMachine(this.machineOf(threadId));
    checkArtifactDeleted(await this.changeMachine(machine.id, { ...artifactDeleteCommand(threadId, artifactId) }), threadId);
  }

  async setThreadWorkStatus(threadId: ThreadId, value: WorkStatus | null): Promise<void> {
    await this.changeTask(threadId, { type: "workStatus", value });
  }

  async setThreadGroup(threadId: ThreadId, name: string | null): Promise<void> {
    await this.changeTask(threadId, { type: "group", name });
  }

  async publishDraft(threadId: ThreadId, text: string | null): Promise<void> {
    const own = this.devices().find(device => device.current)?.device;
    const value = draftValue(text);
    if (!own || isPublished(this.thread(threadId)?.summary, own, value)) return;
    await this.changeTask(threadId, { type: "draft", text: value?.text ?? null });
  }

  async setTicketMark(chatId: ThreadId, ticketId: string, { done, group }: TicketMark): Promise<void> {
    await this.changeTask(chatId, { type: "ticketMark", ticket: ticketId, done, group });
  }

  async browseFolders(machineId: MachineId, navigation?: FolderNavigation): Promise<ProjectFolders> {
    const outcome = await this.dispatchAction({ kind: "browseFolders", machineId, ...navigation });
    const page = readProjectFolders(outcome.projectFolders);
    if (!page) throw new ProtocolError("invalid", "机器返回的文件夹列表无法识别");
    return page;
  }

  async workspaceChanges(threadId: ThreadId): Promise<WorkspaceChanges> {
    try {
      const outcome = await this.dispatchAction({ kind: "readWorkspace", threadId });
      return readWorkspaceChanges(outcome.workspace);
    } catch (err) {
      if (err instanceof ProtocolError && err.code === "not_a_repo") return { git: false, files: [], truncated: false };
      throw err;
    }
  }

  async workspaceDiff(threadId: ThreadId, file: WorkspaceChange, base?: string): Promise<WorkspaceFileDiff> {
    const outcome = await this.dispatchAction({ kind: "readWorkspace", threadId, path: file.path, ...(base && { base }) });
    return readWorkspaceDiff(outcome.workspace, file);
  }

  private async readProjectFile(threadId: ThreadId, path: string, list: boolean) {
    return this.fileOf(await this.dispatchAction({ kind: "readProjectFile", threadId, path, list }));
  }

  async readProjectImage(threadId: ThreadId, path: string): Promise<Uint8Array> {
    return this.fileOf(await this.dispatchAction({ kind: "readProjectFile", threadId, path, list: false, whole: true })).bytes;
  }

  async readAttachment(threadId: ThreadId, itemId: string, attachmentId: string): Promise<Uint8Array> {
    try {
      return this.fileOf(await this.dispatchAction({ kind: "readAttachment", threadId, itemId, attachmentId })).bytes;
    } catch (error) {
      throw attachmentReadError(error);
    }
  }

  async saveFile(name: string, bytes: Uint8Array): Promise<void> {
    await this.dispatchAction({ kind: "saveFile", name, data: b64u(bytes) });
  }

  private fileOf({ file }: Record<string, unknown>) {
    const { format, data, truncated } = (file ?? {}) as Record<string, unknown>;
    if (typeof format !== "string" || typeof data !== "string" || typeof truncated !== "boolean") {
      throw new ProtocolError("invalid", "机器返回的文件无法识别");
    }
    return { format, bytes: fromB64u(data), truncated };
  }

  async listFiles(threadId: ThreadId, path = ""): Promise<FileNode[]> {
    const { bytes, truncated } = await this.readProjectFile(threadId, path, true);
    return decodeTree(bytes, truncated, path);
  }

  async readFile(threadId: ThreadId, path: string): Promise<ProjectFile> {
    const { format, bytes, truncated } = await this.readProjectFile(threadId, path, false);
    return projectFile(format, bytes, truncated);
  }

  async addFolder(machineId: MachineId, folder: string): Promise<string> {
    const outcome = await this.dispatchAction({ kind: "addFolder", machineId, folder });
    return String(outcome.projectId);
  }

  get keepAwake(): ((on: boolean) => Promise<void>) | undefined {
    if (!this.config.keepAwake || this.isDemo()) return undefined;
    return async on => {
      const { failed } = await this.dispatchAction({ kind: "setKeepAwake", on });
      if (failed) throw new ProtocolError("unavailable", "无法启用防休眠");
    };
  }

  get uninstall(): (() => Promise<void>) | undefined {
    if (!this.config.uninstall || this.isDemo()) return undefined;
    return async () => void (await this.dispatchAction({ kind: "uninstall" }));
  }

  get chooseLocalFolder(): ((machineId: MachineId) => Promise<string | undefined>) | undefined {
    if (!this.config.folderChooser || this.isDemo()) return undefined;
    return async machineId => {
      const { projectId } = await this.dispatchAction({ kind: "chooseLocalFolder", machineId });
      return typeof projectId === "string" ? projectId : undefined;
    };
  }

  async addDiscovered(machineId: MachineId, candidate: string): Promise<string> {
    const outcome = await this.dispatchAction({ kind: "addDiscovered", machineId, candidate });
    return String(outcome.projectId);
  }

  async cloneProject(machineId: MachineId, input: CloneProjectInput): Promise<string> {
    const { folder, remote, name } = input;
    const outcome = await this.dispatchAction({ kind: "cloneProject", machineId, folder, remote, name });
    return String(outcome.projectId);
  }

  async setProjectContext(chatId: ThreadId, context: ProjectContext): Promise<void> {
    await this.dispatchAction({ kind: "setProjectContext", threadId: chatId, context });
  }

  async setThreadModel(threadId: ThreadId, choice: ModelChoice, pauseId?: string): Promise<void> {
    const existing = this.snapshot?.state.threads?.find(t => t.id === threadId);
    const expectedRuntimeEpoch =
      typeof existing?.runtimeEpoch === "number" ? existing.runtimeEpoch : undefined;
    await this.dispatchAction({
      kind: "setThreadModel",
      threadId,
      ...(choice.runtimeId ? { runtimeId: choice.runtimeId } : {}),
      ...(expectedRuntimeEpoch !== undefined ? { expectedRuntimeEpoch } : {}),
      ...(choice.model ? { model: choice.model } : {}),
      ...(choice.effort ? { effort: choice.effort } : {}),
      ...(choice.fast !== undefined ? { fast: choice.fast } : {}),
      ...(pauseId ? { pauseId } : {}),
    });
  }

  async setThreadPermissionMode(threadId: ThreadId, mode: PermissionMode): Promise<void> {
    await this.dispatchAction({ kind: "setThreadPermissionMode", threadId, mode });
  }

  async markThreadRead(threadId: ThreadId): Promise<void> {
    await this.dispatchAction({ kind: "markThreadRead", threadId });
  }

  async setThreadPinned(threadId: ThreadId, pinned: boolean): Promise<void> {
    await this.dispatchAction({ kind: "setThreadPinned", threadId, pinned });
  }

  async setThreadArchived(threadId: ThreadId, archived: boolean): Promise<void> {
    await this.dispatchAction({ kind: "setThreadArchived", threadId, archived });
  }

  private async changeMachine(machineId: MachineId, command: MachineChange): Promise<Record<string, unknown>> {
    const { answer } = await this.dispatchAction({ kind: "changeMachine", machineId, command });
    return (answer ?? {}) as Record<string, unknown>;
  }

  private readonly tools = new MachineTools(
    id => this.machines().find(machine => machine.id === id),
    (id, change) => this.changeMachine(id, change),
  );

  get machineTools(): MachineTools | undefined {
    return this.isDemo() ? undefined : this.tools;
  }

  private readonly machineChanges = new MachineChanges(
    id => this.machines().find(machine => machine.id === id),
    (id, change) => this.changeMachine(id, change),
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

  /** The app itself seals the key to the machine. */
  async signInRuntime(machineId: MachineId, runtime: RuntimeId, how: RuntimeSignIn): Promise<RuntimeSignInCode | undefined> {
    const key = runtimeSignInSecret(how);
    return readRuntimeSignInCode(await this.changeMachine(machineId, { ...runtimeSignInCommand(runtime, how), ...(key && { key }) }));
  }

  async gatewayModels(machineId: MachineId, runtime: RuntimeId, gateway: GatewayAddress): Promise<string[]> {
    return readGatewayModels(await this.changeMachine(machineId, { ...gatewayModelsCommand(runtime), key: gatewayModelsSecret(gateway) }));
  }

  renameMachine(machineId: MachineId, name: string): Promise<void> {
    return this.machineChanges.rename(machineId, name);
  }

  setRuntimeUpdateChecks(machineId: MachineId, enabled: boolean): Promise<void> {
    return this.machineChanges.setRuntimeUpdateChecks(machineId, enabled);
  }

  allowUsage(machineId: MachineId, runtimes: readonly RuntimeId[], allowed = true): Promise<void> {
    return this.machineChanges.allowUsage(machineId, runtimes, allowed);
  }

  /** Absent without an account: a local-only app and the demo have no list of devices to change. */
  get removeDevice(): ((device: string) => Promise<DeviceRemovalOutcome>) | undefined {
    if (!this.accountId || this.isDemo()) return undefined;
    return device => removalOutcome(async () => void (await this.dispatchAction({ kind: "removeDevice", device })));
  }

  async setWorkspaceCleanup(machineId: MachineId, after: WorkspaceCleanupAfter): Promise<void> {
    await this.dispatchAction({ kind: "setWorkspaceCleanup", machineId, after });
  }

  async sendDesktopEmailOtp(serviceUrl: string, email: string): Promise<void> {
    await this.dispatchAction({
      kind: "sendEmailOtp",
      serviceUrl,
      email: email.trim(),
    });
  }

  async signInDesktopEmailOtp(serviceUrl: string, email: string, otp: string): Promise<DesktopSignInOutcome> {
    const outcome = await this.dispatchAction({
      kind: "signInEmailOtp",
      serviceUrl,
      email: email.trim(),
      otp: otp.trim(),
    });
    if (outcome.kind === "enrollmentRequired") {
      return {
        kind: "enrollmentRequired",
        accountId: String(outcome.accountId ?? ""),
        email: String(outcome.email ?? email.trim()),
        sponsorOnline: outcome.sponsorOnline === true,
        sponsorReachable: outcome.sponsorReachable === true,
        pairV1: outcome.pairV1 === true,
        hasPassphraseVault: outcome.hasPassphraseVault === true,
      };
    }
    return {
      kind: "signedIn",
      accountId: String(outcome.accountId ?? this.accountId ?? ""),
      email: String(outcome.email ?? this.email ?? email.trim()),
    };
  }

  /** Which sign-in methods the account service at `serviceUrl` has enabled (asked by the Rust core). */
  async desktopAuthProviders(serviceUrl: string): Promise<{ email: boolean; github: boolean; google: boolean }> {
    try {
      const outcome = await this.dispatchAction({ kind: "authProviders", serviceUrl });
      return {
        email: outcome.email !== false,
        github: outcome.github === true,
        google: outcome.google === true,
      };
    } catch {
      return { email: true, github: false, google: false };
    }
  }

  /**
   * Starts a GitHub / Google sign-in: the Rust core creates the poll secret (it never reaches this
   * page), opens the system browser on the provider's authorization page and remembers the attempt.
   */
  async startDesktopOAuth(serviceUrl: string, provider: "github" | "google"): Promise<{ expiresAtMs: number }> {
    const outcome = await this.dispatchAction({ kind: "startOAuthSignIn", serviceUrl, provider });
    const expiresAtMs = validBridgeTimestamp(outcome.expiresAtMs);
    return { expiresAtMs: expiresAtMs ?? Date.now() + 180_000 };
  }

  /** One poll of the pending attempt. Resolves `pending` until the person finishes in the browser. */
  async pollDesktopOAuth(): Promise<{ kind: "pending" } | DesktopSignInOutcome> {
    const outcome = await this.dispatchAction({ kind: "pollOAuthSignIn" });
    if (outcome.kind === "oauthPending") return { kind: "pending" };
    if (outcome.kind === "enrollmentRequired") {
      return {
        kind: "enrollmentRequired",
        accountId: String(outcome.accountId ?? ""),
        email: String(outcome.email ?? ""),
        sponsorOnline: outcome.sponsorOnline === true,
        sponsorReachable: outcome.sponsorReachable === true,
        pairV1: outcome.pairV1 === true,
        hasPassphraseVault: outcome.hasPassphraseVault === true,
      };
    }
    if (outcome.kind === "signedIn") {
      return {
        kind: "signedIn",
        accountId: String(outcome.accountId ?? this.accountId ?? ""),
        email: String(outcome.email ?? this.email ?? ""),
      };
    }
    throw new ProtocolError("internal", "Desktop bridge returned an unexpected sign-in result");
  }

  async reopenDesktopOAuth(): Promise<void> {
    await this.dispatchAction({ kind: "reopenOAuthSignIn" });
  }

  async cancelDesktopOAuth(): Promise<void> {
    await this.dispatchAction({ kind: "cancelOAuthSignIn" });
  }

  async recoverDesktopAccountWithCode(
    serviceUrl: string,
    accountId: string,
    recoveryCode: string,
    email?: string,
  ): Promise<{ accountId: string; email: string }> {
    const outcome = await this.dispatchAction({
      kind: "recoverAccountWithCode",
      serviceUrl,
      accountId,
      recoveryCode: recoveryCode.trim(),
      ...(email?.trim() ? { email: email.trim() } : {}),
    });
    return {
      accountId: String(outcome.accountId ?? this.accountId ?? accountId),
      email: String(outcome.email ?? this.email ?? email ?? ""),
    };
  }

  /**
   * Gets the account's keys from one of its devices that is online. Resolves once this app is signed in,
   * and throws if the keys did not arrive.
   */
  async joinDesktopAccount(
    account: Pick<PendingAccount, "serviceUrl" | "accountId" | "email">,
    onCode?: (code: string) => void,
  ): Promise<void> {
    await this.dispatchAction({
      kind: "startDevicePairing",
      serviceUrl: account.serviceUrl,
      accountId: account.accountId,
      ...(account.email.trim() ? { email: account.email.trim() } : {}),
    });
    await new Promise<void>((resolve, reject) => {
      let unsubscribe = () => {};
      let told: string | undefined;
      const check = () => {
        const code = this.pendingAccount()?.code;
        if (code && code !== told) onCode?.(told = code);
        if (this.authStateKind() === "signed_in") resolve();
        else if (!this.pendingAccount()?.joining) reject(new ProtocolError("handover_failed", "没能收到账号密钥"));
        else return false;
        unsubscribe();
        return true;
      };
      if (!check()) unsubscribe = this.subscribe(check);
    });
  }

  /** Asks whether a device that can hand over the account's keys is there. */
  async checkDesktopSponsors(): Promise<{ sponsorOnline: boolean; sponsorReachable: boolean; pairV1: boolean }> {
    const outcome = await this.dispatchAction({ kind: "checkDeviceSponsors" });
    return {
      sponsorOnline: outcome.sponsorOnline === true,
      sponsorReachable: outcome.sponsorReachable === true,
      pairV1: outcome.pairV1 === true,
    };
  }

  async cancelDesktopPairing(): Promise<void> {
    await this.dispatchAction({ kind: "cancelDevicePairing" });
  }

  async connectDesktopRelay(relayUrl: string): Promise<void> {
    await this.dispatchAction({
      kind: "connectLiveRelay",
      relayUrl,
    });
  }

  async reconnect(): Promise<void> {
    if (this._authStateKind !== "signed_in" || !this.relayUrl || this.connection() === "connected") return;
    await this.connectDesktopRelay(this.relayUrl);
  }

  /** What the sign-in page says to someone who was signed in before the app was updated. */
  signInNotice(): string | null {
    return this.snapshot?.state.settings?.earlierSignInUnreadable
      ? "这个版本读不到之前的登录信息，请重新登录。原来的数据没有删除，对话会从账号和这台电脑上取回。"
      : null;
  }

  serverAway(): boolean {
    return this.snapshot?.state.serverAway === true;
  }

  /** Why the server takes this device no more. The app has stopped connecting by then. */
  accountRefusal(): { code: string; message: string } | undefined {
    const code = this.snapshot?.state.accountRefusal;
    if (!code || this._authStateKind !== "signed_in") return undefined;
    return {
      code,
      message: code === "disabled" ? "该账号已被停用，请重新登录。" : "这台设备已被移出账号，请重新登录。",
    };
  }

  /** What the app still keeps of the account that refused this device. */
  leftCopies(): LeftCopies | undefined {
    const threads = this.accountRefusal() ? this.snapshot?.state.threads.length ?? 0 : 0;
    if (threads === 0) return undefined;
    return { threads, remove: async () => void (await this.dispatchAction({ kind: "deleteAccountCopies" })) };
  }

  accountSwitch(): AccountSwitch | undefined {
    return this.snapshot?.state.settings?.accountSwitch;
  }

  async answerAccountSwitch(accept: boolean): Promise<void> {
    await this.dispatchAction({ kind: "answerAccountSwitch", accept });
  }

  async signOutDesktop(): Promise<void> {
    await this.dispatchAction({ kind: "signOut" });
  }

  override wakeJobs(): WakeJobRecord[] {
    const raw = this.snapshot?.state.wakeJobs;
    if (!Array.isArray(raw)) return [];
    return raw.map(job => ({
      ...job,
      ...(Array.isArray(job.recentRuns) ? { recentRuns: [...job.recentRuns] } : {}),
    }));
  }

  override async refreshWakeJobs(machineId?: MachineId): Promise<void> {
    if (this.connection() !== "connected") {
      throw new ProtocolError("disconnected", "未连接本地守护进程或中继");
    }
    const outcome = await this.dispatchAction({
      kind: "refreshWakeJobs",
      ...(machineId ? { machineId } : {}),
    });
    if (!Array.isArray(outcome.jobs)) {
      throw new ProtocolError("invalid_response", "守护进程未返回有效的定时任务列表");
    }
  }

  override async scheduleWake(input: ScheduleWakeInput): Promise<WakeJobRecord> {
    if (this.connection() !== "connected") {
      throw new ProtocolError("disconnected", "未连接本地守护进程或中继");
    }
    const outcome = await this.dispatchAction({
      kind: "scheduleWake",
      threadId: input.threadId,
      machineId: input.machineId,
      title: input.title,
      wakeKind: input.kind,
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
    });
    const job = outcome.job as WakeJobRecord | undefined;
    if (!job || typeof job !== "object" || typeof job.id !== "string" || !job.id.trim()) {
      throw new ProtocolError("invalid_response", "守护进程未确认定时唤醒计划");
    }
    return job;
  }

  override async pauseWake(jobId: string): Promise<void> {
    if (this.connection() !== "connected") {
      throw new ProtocolError("disconnected", "未连接本地守护进程或中继");
    }
    const outcome = await this.dispatchAction({ kind: "pauseWake", jobId });
    const job = outcome.job as WakeJobRecord | undefined;
    if (!job || typeof job !== "object" || job.id !== jobId) {
      throw new ProtocolError("invalid_response", "守护进程未确认暂停该定时唤醒");
    }
  }

  override async resumeWake(jobId: string): Promise<void> {
    if (this.connection() !== "connected") {
      throw new ProtocolError("disconnected", "未连接本地守护进程或中继");
    }
    const outcome = await this.dispatchAction({ kind: "resumeWake", jobId });
    const job = outcome.job as WakeJobRecord | undefined;
    if (!job || typeof job !== "object" || job.id !== jobId) {
      throw new ProtocolError("invalid_response", "守护进程未确认恢复该定时唤醒");
    }
  }

  override async cancelWake(jobId: string): Promise<void> {
    if (this.connection() !== "connected") {
      throw new ProtocolError("disconnected", "未连接本地守护进程或中继");
    }
    const outcome = await this.dispatchAction({ kind: "cancelWake", jobId });
    const job = outcome.job as WakeJobRecord | undefined;
    if (!job || typeof job !== "object" || job.id !== jobId) {
      throw new ProtocolError("invalid_response", "守护进程未确认取消该定时唤醒");
    }
  }

  override async deleteWake(jobId: string): Promise<void> {
    if (this.connection() !== "connected") {
      throw new ProtocolError("disconnected", "未连接本地守护进程或中继");
    }
    const outcome = await this.dispatchAction({ kind: "deleteWake", jobId });
    if (outcome.deleted !== true) {
      throw new ProtocolError("invalid_response", "守护进程未确认删除该定时唤醒");
    }
  }

  async refreshUsage(machineId?: MachineId): Promise<void> {
    if (this.connection() !== "connected") {
      throw new ProtocolError("disconnected", "未连接中继");
    }
    await this.dispatchAction({
      kind: "refreshUsage",
      ...(machineId ? { machineId } : {}),
    });
  }

  async refreshRuntimes(machineId: MachineId): Promise<void> {
    if (this.connection() !== "connected") {
      throw new ProtocolError("disconnected", "未连接中继");
    }
    await this.dispatchAction({
      kind: "refreshRuntimes",
      machineId,
    });
  }

  close(): void {
    this.mover.close();
    this.previews?.source.close();
    this.direct?.stop();
    this.closed = true;
    clearTimeout(this.automationTimer);
    this.lifetime.abort();
    this.abortController?.abort();
    this.listeners.clear();
    this.artifactPreviewCache.clear();
    this.artifactSites.clear();
    this.artifactPreviewLoads.clear();
  }
}
