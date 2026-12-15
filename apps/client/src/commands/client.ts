import { MACHINE_SETTINGS_NETWORK_OPS, MAX_COMMAND_TEXT_UNITS, parseMachineSettingsCommand, type MachineTaskPolicyPatch } from "@bosun/protocol";
import { isChildProfile, isImplementedProfile, MAX_PROFILE_LIST, PROFILE_RUNTIMES, type ProfileId } from "@bosun/protocol";
import {
  GITHUB_REQUEST_MS, isGitHubPreviewOp, matchesGitHubTarget, parseGitHubPreviewRequest,
  type GitHubPreview, type GitHubPreviewRequest,
} from "@bosun/protocol";
import { PR_CHECKOUT, PR_CHECKOUT_TTL_MS, parsePrCheckoutRequest, type PrCheckoutResult } from "@bosun/protocol";
import { isRuntimeBillingMode, MAX_RUNTIME_BILLING_TTL_MS, RUNTIME_BILLING_RUNTIMES, RUNTIME_BILLING_SET,
  MAX_RUNTIME_UPDATE_CHECKS_TTL_MS, RUNTIME_UPDATE_CHECKS_SET,
  type RuntimeBillingMode, type RuntimeBillingRuntime } from "@bosun/protocol";
import { PERMISSION_CLIENT_OPS, parsePermissionCommand, readPermissionResult, type PermissionCommand } from "@bosun/protocol";
import { canonicalBytes, sealBox } from "@bosun/crypto";
import { isDeviceId, newThread, threadIdOf, type DeviceList, type openCommand } from "@bosun/identity";
import { b64u, CAPTURE_REF, fromB64u, isPolicyRevision, isPrDiffTarget, isSpawnDigest, isTerminalPolicyMode, MAX_TERMINAL_POLICY_TTL_MS, MCP_CLIENT_OPS, ProtocolError, TASK_POLICY_CLIENT_OPS, TERMINAL_POLICY_SET, userMessageItemId, type CommandEnvelope, type LimitResume, type McpAuthResult, type PrDiffTarget, type TaskDecisionBinding, type TaskPolicyRule, type TerminalPolicyMode, type TimelineSelection } from "@bosun/protocol";
import { parseArtifactDeleteCommand, parseArtifactReplyCommand, parseWorkspaceCommand, type WorkspaceAction, type WorkspaceCleanupAfter } from "@bosun/protocol";
import { parseProjectWorkspacesCommand, WORKSPACE_CLIENT_OPS, type ProjectWorkspaces } from "@bosun/protocol";
import type { McpRisk, McpToolSetting } from "../data/mcp-inventory";
import { scratchListBody, scratchRemoveBody, scratchRemoveFailure, type ScratchDirectory, type ScratchRemoveOutcome } from "../data/scratch";
import { projectRemoveBody, projectRemoveFailure, PROJECT_REMOVE, type RemoveProjectOutcome } from "../data/project-removal";
import { threadDeleteBody, threadDeleteFailure, THREAD_DELETE } from "../data/thread-deletion";
import type { ForkOutcome, ForkRequest } from "../data/source";
import { TASK_CANCEL, TASK_REOPEN, taskCancelBody, taskCommandFailure, taskReopenBody, type TaskCommandOutcome } from "../data/subtask-actions";
import { TASK_RETRY, taskRetryBody, taskRetryFailure, type TaskRetryOutcome } from "../data/subtask-retry";
import { pausedFailure, previewBody, type PausedOutcome } from "../data/paused-actions";
import type { HandoffPreview } from "@bosun/protocol";
import type { ThreadDeleteOutcome } from "../data/thread-actions";
import type { AnswerPrepared, ComposerDraftJournal, DraftCommand, MessagePrepared, SteerReplay } from "../data/composer-draft-journal";
import type { ApprovalDecision } from "../data/types";
import type { PermissionMode } from "@bosun/protocol";
import type { CommandCheck } from "../identity";
import { FileCommandClient } from "./file-client";
import { firstMessageCommand, type FirstMessageEntry, type FirstMessageJournal } from "./first-message-journal";
import type { FileRequest } from "./file-results";
import { CONTINUE_IMPORT, readImportContinuation, type ImportContinuationIntent } from "./import-continuation";
import { MailboxRetries } from "./mailbox-retries";
import { logSendFailure, type SendFailureKind } from "./send-errors";
import { parseResult, resultCommandId, wireId, type CommandResult } from "./result";
import { parseThreadProject, threadCreateBody } from "./thread-creation";
import type { ApprovalOptions, MessageInput, NewThread, NewThreadDescriptor, ProfileAdoption, ProfileFence, ProjectThreadPrepared, ProjectThreadResult, QuestionAnswer, QueueEdit, SecretDelivery, SendDelivery, ThreadSettings } from "./types";

/** Part B keeps device keys and the current verified checkpoint behind this port. */
export interface CommandIdentity {
  readonly account: string;
  readonly deviceId?: string;
  signCommand(to: string, id: string, body: { op: string; [key: string]: unknown }): CommandEnvelope;
  requireCommandRecipient?(to: string): void;
  verifiedCommandRevocation?(to: string): "sender_revoked" | "recipient_revoked" | undefined;
  openCommand(raw: unknown, check?: CommandCheck): Promise<ReturnType<typeof openCommand>>;
  recordContext(threadId: string): { list: Pick<DeviceList, "requireActive">; keyring?: { writer?: string | undefined } };
}

/** Part A sends the compact command and routes incoming mailbox envelopes to receiveResult. */
export interface CommandConnection {
  send(envelope: CommandEnvelope & Record<string, unknown>): boolean;
  recoveryPending?(): boolean;
}

/** Either final disposition can be ACKed. The mailbox router owns other envelopes. */
export type ResultReceipt = "handled" | "drop" | "not_a_result";

type OutgoingBody = { op: string; thread?: string; [key: string]: unknown };
export type PrMergeCommand = {
  op: "pr.merge"; thread: string; repo: string; number: number; method: "squash"; expectedHeadSha: string; challenge: string;
};
type RequestBinding = { request: string; bind: string };
type ApprovalBinding = RequestBinding & { planHash?: string };
type SecretBinding = RequestBinding & { item: string; consumer: unknown; login: unknown };
type Pending = {
  resultId: string; target: string; op: string; thread: string | undefined; project?: string | undefined; attempt: unknown; firstMessage: boolean;
  /** The check-row format a `github.previewPage` request asked for; its reply is validated against it. */
  checkRowVersion: 1 | 2;
  checkoutRefusalDetails?: true;
  message?: { queued: boolean; issue?: SendFailureKind };
  onQueued: (() => void) | undefined; finish(result: CommandResult, next?: FirstMessageEntry): void; fail(error: unknown): void;
};

const MAILBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENVELOPE_BYTES = 1_048_576;
const MESSAGE_WAIT_MS = 60_000;
// The writer prunes command ids after seven days. Leave a margin for differences in clocks.
const MESSAGE_RETRY_MS = 24 * 60 * 60 * 1000;
/** How long the dialog waits for the writer: long enough for a bounded delete, short enough that a lost reply ends as "unknown". */
const SCRATCH_REMOVE_WAIT_MS = 90_000;
/** A project removal waits for the machine's own cleanup; a thread deletion for its cascade and the relay purge (§5.2.3, §5.2.4). */
const PROJECT_REMOVE_WAIT_MS = 90_000;
const THREAD_DELETE_WAIT_MS = 120_000;
/** A task command is answered once the parent writer has made it durable: long enough for a busy machine, short enough that a lost reply ends as "unknown". */
const TASK_COMMAND_WAIT_MS = 60_000;

// These operations address a machine, project or other resource directly. Require a
// thread for every other command, including any new operation until its scope is known.
const COMMANDS_WITHOUT_THREAD: ReadonlySet<string> = new Set([
  "read_ref", "project_add", "project_folders", "project_folder_add", PROJECT_REMOVE, "scratch_list", "native_rule_revoke", "machine_direct_set",
  "runtime_refresh", "quota_refresh", "usage_history_import", TERMINAL_POLICY_SET, RUNTIME_BILLING_SET, RUNTIME_UPDATE_CHECKS_SET,
  ...MACHINE_SETTINGS_NETWORK_OPS, ...WORKSPACE_CLIENT_OPS, ...PERMISSION_CLIENT_OPS, ...TASK_POLICY_CLIENT_OPS, ...MCP_CLIENT_OPS,
]);

function commandId(): string {
  return `cmd_${b64u(crypto.getRandomValues(new Uint8Array(24)))}`;
}

function messageText(value: string, allowEmpty = false): string {
  if ((!allowEmpty && value.length === 0) || value.length > MAX_COMMAND_TEXT_UNITS) throw new ProtocolError("invalid", "Invalid message length");
  return value;
}

export class CommandOutcomeError extends ProtocolError {
  constructor(readonly result: Extract<CommandResult, { reason: string }>) {
    super(result.reason, result.reason);
  }
  get detail() { return this.result.detail; }
}

export class CommandNotSubmittedError extends ProtocolError {
  constructor(message: string, cause?: unknown, code = "not_sent") {
    super(code, message);
    this.cause = cause;
  }
}

export class CommandClient {
  private readonly pending = new Map<string, Pending>();
  private readonly firstRuns = new Map<string, Promise<ProjectThreadResult>>();
  private readonly mailboxRetries = new MailboxRetries(envelope => this.connection.send({ ...envelope }));
  private readonly files = new FileCommandClient(envelope => this.connection.send({ ...envelope }), this.mailboxRetries);
  private closed = false;

  constructor(
    private readonly identity: CommandIdentity,
    private readonly connection: CommandConnection,
    private readonly resultTimeoutMs = MAILBOX_TTL_MS,
    private readonly firstMessages?: FirstMessageJournal,
    private readonly composerDrafts?: ComposerDraftJournal,
    private readonly isThreadDeleted?: (thread: string) => boolean,
  ) {}

  async workspaceCleanupSettings(target: string, after: WorkspaceCleanupAfter): Promise<void> {
    await this.sendTo(target, parseWorkspaceCommand({ op: "workspace_cleanup_settings", after }));
  }

  async artifactReply(
    target: string,
    thread: string,
    input: { artifact: string; version: number; text?: string; data?: unknown },
  ): Promise<{ outcome: "accepted"; disposition: "dispatched" | "queued" | "applied"; item?: string; run?: string }> {
    const body = parseArtifactReplyCommand({
      op: "artifact_reply",
      thread,
      artifact: input.artifact,
      version: input.version,
      ...(input.text !== undefined && { text: input.text }),
      ...(input.data !== undefined && { data: input.data }),
      origin: "user",
    });
    const result = await this.sendTo(target, { ...body }, Math.min(MESSAGE_WAIT_MS, this.resultTimeoutMs));
    if (result.outcome !== "accepted") throw new CommandOutcomeError(result);
    return {
      outcome: "accepted",
      disposition: result.disposition,
      ...(result.item !== undefined && { item: result.item }),
      ...(result.run !== undefined && { run: result.run }),
    };
  }

  async artifactDelete(target: string, thread: string, artifact: string): Promise<void> {
    const body = parseArtifactDeleteCommand({
      op: "artifact_delete",
      thread,
      artifact,
      origin: "user",
    });
    await this.sendTo(target, { ...body }, Math.min(MESSAGE_WAIT_MS, this.resultTimeoutMs));
  }

  async setPrivateNetwork(target: string, enabled: boolean): Promise<void> {
    await this.sendTo(target, { op: "machine_direct_set", enabled }, Math.min(30_000, this.resultTimeoutMs));
  }

  async setTerminalPolicy(target: string, mode: TerminalPolicyMode, ifRevision: number): Promise<void> {
    if (!isDeviceId(target) || !isTerminalPolicyMode(mode) || !isPolicyRevision(ifRevision)) {
      throw new ProtocolError("invalid", "Invalid terminal preference change");
    }
    // Allow a minute of clock skew within the writer's five-minute deadline window.
    const expiresAt = Date.now() + MAX_TERMINAL_POLICY_TTL_MS - 60_000;
    await this.sendTo(target, { op: TERMINAL_POLICY_SET, mode, ifRevision, expiresAt },
      Math.min(30_000, this.resultTimeoutMs));
  }

  async machineStatus(target: string): Promise<{ inventorySeq: number; lastSeenAt: number }> {
    const expiresAt = Date.now() + 30_000;
    const result = await this.sendTo(target, { op: "machine_status_get", expiresAt }, Math.min(30_000, this.resultTimeoutMs));
    const lastSeenAt = Date.now();
    if (lastSeenAt >= expiresAt) throw new ProtocolError("expired", "Machine status reply expired");
    if (!result.machineStatus) throw new ProtocolError("invalid", "Missing machine status");
    return { ...result.machineStatus, lastSeenAt };
  }

  async importUsageHistory(target: string): Promise<void> {
    if (!isDeviceId(target)) throw new ProtocolError("invalid", "Invalid usage import target");
    await this.sendTo(target, { op: "usage_history_import", expiresAt: Date.now() + 30_000 }, Math.min(30_000, this.resultTimeoutMs));
  }

  async refreshRuntimes(target: string): Promise<void> {
    if (!isDeviceId(target)) throw new ProtocolError("invalid", "Invalid runtime refresh target");
    await this.sendTo(target, { op: "runtime_refresh" }, Math.min(30_000, this.resultTimeoutMs));
  }

  /** Requests a rate-limited live quota probe on `target` (`bosund` enforces 429/Retry-After and cooldown). */
  async refreshQuota(target: string): Promise<void> {
    if (!isDeviceId(target)) throw new ProtocolError("invalid", "Invalid quota refresh target");
    await this.sendTo(target, { op: "quota_refresh" }, Math.min(20_000, this.resultTimeoutMs));
  }

  async setRuntimeBilling(target: string, runtime: RuntimeBillingRuntime, mode: RuntimeBillingMode, ifRevision: number): Promise<void> {
    if (!isDeviceId(target) || !RUNTIME_BILLING_RUNTIMES.includes(runtime) || !isRuntimeBillingMode(mode) || !isPolicyRevision(ifRevision)) {
      throw new ProtocolError("invalid", "Invalid runtime billing preference change");
    }
    const expiresAt = Date.now() + MAX_RUNTIME_BILLING_TTL_MS / 2;
    await this.sendTo(target, { op: RUNTIME_BILLING_SET, runtime, mode, ifRevision, expiresAt },
      Math.min(30_000, this.resultTimeoutMs));
  }

  async setRuntimeUpdateChecks(target: string, enabled: boolean, ifRevision: number): Promise<void> {
    if (!isDeviceId(target) || typeof enabled !== "boolean" || !isPolicyRevision(ifRevision)) {
      throw new ProtocolError("invalid", "Invalid runtime update check change");
    }
    const expiresAt = Date.now() + MAX_RUNTIME_UPDATE_CHECKS_TTL_MS / 2;
    await this.sendTo(target, { op: RUNTIME_UPDATE_CHECKS_SET, enabled, ifRevision, expiresAt },
      Math.min(30_000, this.resultTimeoutMs));
  }

  async addUsageSource(target: string, source: {url: string; key: string; header: string; runtime: string; fields: Record<string,string>}): Promise<void> {
    await this.sendTo(target, { ...source, op: "machine_usage_source_add", expiresAt: Date.now() + 30_000 });
  }

  async refreshUsageSource(target: string, sourceId: string): Promise<void> {
    const body = parseMachineSettingsCommand({ op: "machine_usage_source_refresh", sourceId, expiresAt: Date.now() + 30_000 });
    await this.sendTo(target, body, Math.min(30_000, this.resultTimeoutMs));
  }

  async removeUsageSource(target: string, sourceId: string): Promise<void> {
    const body = parseMachineSettingsCommand({ op: "machine_usage_source_remove", sourceId, expiresAt: Date.now() + 30_000 });
    await this.sendTo(target, body, Math.min(30_000, this.resultTimeoutMs));
  }

  async setRuntimeEnabled(target: string, runtime: string, enabled: boolean, ifRevision: number): Promise<void> {
    const body = parseMachineSettingsCommand({ op: "machine_runtime_set", runtime, enabled, ifRevision, expiresAt: Date.now() + 30_000 });
    await this.sendTo(target, body, Math.min(30_000, this.resultTimeoutMs));
  }

  async setUsageConsent(target: string, allowedRuntimes: string[], ifRevision: number): Promise<void> {
    const body = parseMachineSettingsCommand({ op: "machine_usage_consent_set", allowedRuntimes, ifRevision, expiresAt: Date.now() + 30_000 });
    await this.sendTo(target, body, Math.min(30_000, this.resultTimeoutMs));
  }

  async renameMachine(target: string, name: string, ifRevision: number): Promise<void> {
    const body = parseMachineSettingsCommand({ op: "machine_rename", name, ifRevision, expiresAt: Date.now() + 30_000 });
    await this.sendTo(target, body, Math.min(30_000, this.resultTimeoutMs));
  }

  async setMachineTaskPolicy(target: string, patch: MachineTaskPolicyPatch, ifRevision: number): Promise<void> {
    // The `profiles` patch is read only here, by a client that knows subtask profiles; the caller sends it only to a writer
    // that advertises `taskProfileChildren`.
    const body = parseMachineSettingsCommand({ op: "machine_task_policy_set", patch, ifRevision, expiresAt: Date.now() + 30_000 },
      { profiles: "profiles" in patch });
    await this.sendTo(target, body, Math.min(30_000, this.resultTimeoutMs));
  }

  async workspaceAction(target: string, action: WorkspaceAction): Promise<void> {
    await this.sendTo(target, parseWorkspaceCommand({ ...action, op: "workspace_action" }));
  }

  /** §5.11 `project_workspaces`: what a new thread on the project can attach to, and what a worktree can start from. */
  async projectWorkspaces(target: string, projectId: string): Promise<ProjectWorkspaces> {
    const body = parseProjectWorkspacesCommand({ op: "project_workspaces", project: projectId });
    const result = await this.sendTo(target, body, Math.min(30_000, this.resultTimeoutMs));
    if (!result.projectWorkspaces) throw new ProtocolError("invalid", "Missing workspace listing");
    return result.projectWorkspaces;
  }

  /** §5.2.2 `scratch_list`: the writer's private scratch allocations. Short wait: the person is looking at the page. */
  async scratchList(target: string): Promise<ScratchDirectory[]> {
    const result = await this.sendTo(target, scratchListBody(), Math.min(30_000, this.resultTimeoutMs));
    if (!result.scratchDirectories) throw new ProtocolError("invalid", "Missing scratch list");
    return result.scratchDirectories;
  }

  /**
   * §5.2.2 `scratch_remove`. Call it only after the person confirmed permanent removal. The deadline is computed here, at
   * send time, and every call signs a new command id: a retry never reuses an earlier command or deadline.
   */
  async scratchRemove(target: string, thread: string, now = Date.now()): Promise<ScratchRemoveOutcome> {
    const body = scratchRemoveBody(thread, now);
    let sealed = false;
    try {
      const result = await this.sendTo(target, body, Math.min(SCRATCH_REMOVE_WAIT_MS, this.resultTimeoutMs), undefined, undefined, undefined,
        () => { sealed = true; });
      // Only an applied result that names the thread is a removal. Anything else is not an answer to this command.
      return result.outcome === "accepted" && result.disposition === "applied" && result.thread === thread ? { kind: "removed" } : { kind: "unknown" };
    } catch (error) {
      // After signing, a reply this client cannot read is still a reply to a command that was delivered.
      return scratchRemoveFailure(error, sealed);
    }
  }

  /**
   * §5.2.3 `project_remove`. Call it only after the person confirmed removing this exact registration. The deadline is
   * computed here, at send time, and every call signs a new command id: a retry never reuses an earlier command or
   * deadline. Only the machine's signed `applied` reply that echoes this project is a removal; everything else is
   * either a definite refusal or uncertain, never success.
   */
  async projectRemove(target: string, project: string, now = Date.now()): Promise<RemoveProjectOutcome> {
    const body = projectRemoveBody(project, now);
    let sealed = false;
    try {
      const result = await this.sendTo(target, body, Math.min(PROJECT_REMOVE_WAIT_MS, this.resultTimeoutMs), undefined, undefined, undefined,
        () => { sealed = true; });
      if (result.outcome === "accepted" && result.disposition === "applied" && result.project === project) {
        return result.already === true ? { kind: "removed", already: true } : { kind: "removed" };
      }
      return { kind: "unknown" };
    } catch (error) {
      return projectRemoveFailure(error, sealed);
    }
  }

  /**
   * §5.2.4 `thread_delete`. Call it only after the person confirmed permanent deletion. Same rules as `projectRemove`: a
   * fresh command id and deadline per call, and only `accepted/applied` naming this thread is `deleted`.
   */
  async threadDelete(target: string, thread: string, now = Date.now()): Promise<ThreadDeleteOutcome> {
    const body = threadDeleteBody(thread, now);
    let sealed = false;
    try {
      const result = await this.sendTo(target, body, Math.min(THREAD_DELETE_WAIT_MS, this.resultTimeoutMs), undefined, undefined, undefined,
        () => { sealed = true; });
      return result.outcome === "accepted" && result.disposition === "applied" && result.thread === thread ? { kind: "deleted" } : { kind: "unknown" };
    } catch (error) {
      return threadDeleteFailure(error, sealed);
    }
  }

  /**
   * §8.1a client `task_cancel`, to the parent thread's writer, after the person pressed 停止 or 取消. The body names the exact
   * attempt the card showed, so a late cancel for `a1` can never stop `a2` (§5.2): a retry signs a new command with the same
   * attempt, never the current one. Only the writer's signed `applied` reply that echoes the parent thread is `applied`;
   * everything else is a definite refusal or uncertain, never success.
   */
  async taskCancel(target: string, thread: string, task: string, attempt: string): Promise<TaskCommandOutcome> {
    return this.taskCommand(target, thread, () => taskCancelBody(thread, task, attempt));
  }

  /** §8.8 `task_retry` with `to`: one new attempt on another machine or runtime, as the person confirmed it. */
  async taskReassign(target: string, body: OutgoingBody & { thread: string }): Promise<PausedOutcome> {
    return this.pausedCommand(target, body);
  }

  /** §8.1b: give up on the attempt of a removed machine. The signed body names the attempt and that machine. */
  async taskAbandon(target: string, body: OutgoingBody & { thread: string }): Promise<PausedOutcome> {
    return this.pausedCommand(target, body);
  }

  private async pausedCommand(target: string, body: OutgoingBody & { thread: string }): Promise<PausedOutcome> {
    let sealed = false;
    try {
      const result = await this.sendTo(target, body, Math.min(TASK_COMMAND_WAIT_MS, this.resultTimeoutMs), undefined, undefined,
        undefined, () => { sealed = true; });
      return result.outcome === "accepted" && result.disposition === "applied" && result.thread === body.thread
        ? { kind: "applied" } : { kind: "unknown" };
    } catch (error) {
      return pausedFailure(error, sealed);
    }
  }

  /** §8.8 `task_handoff_preview`: the writer's own excerpt of the paused child, to read before carrying it. */
  async taskHandoffPreview(target: string, thread: string, task: string, attempt: string):
    Promise<{ preview: HandoffPreview } | PausedOutcome> {
    let sealed = false;
    try {
      const result = await this.sendTo(target, previewBody(thread, task, attempt), undefined, undefined, undefined, undefined,
        () => { sealed = true; });
      return result.handoff && result.handoff.fromAttempt === attempt ? { preview: result.handoff } : { kind: "unknown" };
    } catch (error) {
      return pausedFailure(error, sealed);
    }
  }

  /** §5.7 `limit_resume { end: true }`: this pause is not continued; the queue then runs. */
  endPause(target: string, thread: string, pauseId: string, run: string): Promise<CommandResult> {
    return this.sendTo(target, { op: "limit_resume", thread, pauseId: wireId(pauseId, "pauseId"), run: wireId(run, "run"),
      enabled: false, end: true, origin: "user" });
  }

  /** §8.8 `task_reopen`: the same rules, for the exact tripped attempt and the breaker chain the card showed. */
  async taskReopen(target: string, thread: string, task: string, attempt: string, chain: string): Promise<TaskCommandOutcome> {
    return this.taskCommand(target, thread, () => taskReopenBody(thread, task, attempt, chain));
  }

  /**
   * §8.8 `task_retry`: one new attempt of the exact ended attempt, with the digest of the action the card published and the
   * card's mode as the ceiling. Every call signs a new command id: the writer answers a repeated id with its saved result and never
   * starts another attempt, so a second press is a second decision. The same reading of the answer as the other task commands,
   * with the reasons only a retry has kept apart.
   */
  async taskRetry(target: string, thread: string, task: string, attempt: string, action: string, mode: PermissionMode): Promise<TaskRetryOutcome> {
    let sealed = false;
    try {
      const result = await this.sendTo(target, taskRetryBody(thread, task, attempt, action, mode), Math.min(TASK_COMMAND_WAIT_MS, this.resultTimeoutMs),
        undefined, undefined, undefined, () => { sealed = true; });
      return result.outcome === "accepted" && result.disposition === "applied" && result.thread === thread ? { kind: "applied" } : { kind: "unknown" };
    } catch (error) {
      return taskRetryFailure(error, sealed);
    }
  }

  private async taskCommand(target: string, thread: string, build: () => { op: string; thread: string; [key: string]: unknown }): Promise<TaskCommandOutcome> {
    let sealed = false;
    try {
      const result = await this.sendTo(target, build(), Math.min(TASK_COMMAND_WAIT_MS, this.resultTimeoutMs), undefined, undefined, undefined,
        () => { sealed = true; });
      return result.outcome === "accepted" && result.disposition === "applied" && result.thread === thread ? { kind: "applied" } : { kind: "unknown" };
    } catch (error) {
      return taskCommandFailure(error, sealed);
    }
  }

  async readFile(
    target: string,
    request: FileRequest,
    signal?: AbortSignal,
    onProgress?: (loadedBytes: number, totalBytes?: number) => void,
  ) {
    return this.files.request(this.seal(target, request), request, signal, onProgress);
  }

  async listProjectFolders(target: string, navigation?: import("@bosun/protocol").FolderNavigation) {
    const result = await this.sendTo(target, { op: "project_folders", ...navigation, expiresAt: Date.now() + 30_000 },
      Math.min(30_000, this.resultTimeoutMs));
    if (!result.projectFolders) throw new ProtocolError("invalid", "Missing project folders");
    return result.projectFolders;
  }

  async addProjectFolder(target: string, folder: string): Promise<string> {
    const result = await this.sendTo(target, { op: "project_folder_add", folder, expiresAt: Date.now() + 30_000 },
      Math.min(30_000, this.resultTimeoutMs));
    if (!result.project) throw new ProtocolError("invalid", "Missing registered project");
    return result.project;
  }

  async addProjectCandidate(target: string, candidate: string): Promise<string> {
    try {
      const result = await this.sendTo(target, { op: "project_add", candidate });
      if (!result.project) throw new ProtocolError("invalid", "Missing registered project");
      return result.project;
    } catch (error) {
      if (error instanceof CommandOutcomeError && error.result.reason === "duplicate" && error.result.project) {
        return error.result.project;
      }
      throw error;
    }
  }

  private resolveNewThreadDescriptor(machineId: string, descriptor?: NewThreadDescriptor): { thread: string; nonce: string } {
    if (descriptor && /^[A-Za-z0-9_-]{22}$/.test(descriptor.nonce)) {
      try {
        if (fromB64u(descriptor.nonce).length === 16 &&
            descriptor.thread === threadIdOf({ account: this.identity.account, writer: machineId, nonce: descriptor.nonce })) {
          return descriptor;
        }
      } catch { /* Fall back to fresh descriptor. */ }
    }
    return newThread(this.identity.account, machineId);
  }

  async createThread(input: NewThread, onQueued?: () => void, descriptor?: NewThreadDescriptor): Promise<string> {
    const target = input.machineId;
    const resolved = this.resolveNewThreadDescriptor(target, descriptor);
    const body = threadCreateBody(input, resolved);
    await this.sendTo(target, body, this.resultTimeoutMs, onQueued);
    return resolved.thread;
  }

  /**
   * `thread_fork` (docs/protocol.md, Thread fork) to the source's writer. A lost answer returns the descriptor, so a
   * second press repeats the same intent and the writer answers for the thread it may already have made.
   */
  async threadFork(target: string, source: string, intent: ForkRequest, descriptor?: NewThreadDescriptor):
    Promise<ForkOutcome> {
    const { thread, nonce } = this.resolveNewThreadDescriptor(target, descriptor);
    const { item, expectedRuntimeEpoch, mode, profile, workspace } = intent;
    const body = { op: "thread_fork" as const, thread, nonce, sourceThread: source, item: wireId(item, "item"), expectedRuntimeEpoch,
      method: "context" as const, mode, ...(profile !== undefined && { profile }), ...(workspace !== undefined && { workspace }) };
    let result: CommandResult;
    try {
      result = await this.sendTo(target, body, Math.min(60_000, this.resultTimeoutMs));
    } catch (error) {
      if (error instanceof CommandOutcomeError) result = error.result;
      else if (error instanceof CommandNotSubmittedError) return { ok: false, reason: "not_sent" };
      else return { ok: false, reason: "unconfirmed", descriptor: { thread, nonce } };
    }
    if (result.outcome === "accepted" && result.thread === thread) return { ok: true, threadId: thread };
    return { ok: false, reason: result.outcome === "accepted" ? "unconfirmed" : result.reason,
      ...(result.outcome !== "rejected" && { descriptor: { thread, nonce } }) };
  }

  /** `thread_fork_seed_settle`: the person's choice about one uncertain attempt, named exactly as published. */
  async threadForkSeedSettle(target: string, thread: string, item: string, attempt: string, choice: "resend" | "without"):
    Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      const result = await this.sendTo(target, { op: "thread_fork_seed_settle", thread, item: wireId(item, "item"), attempt, choice });
      return result.outcome === "accepted" ? { ok: true } : { ok: false, reason: result.reason };
    } catch (error) {
      if (error instanceof CommandOutcomeError) return { ok: false, reason: error.result.reason };
      throw error;
    }
  }

  async continueImport(target: string, intent: ImportContinuationIntent): Promise<CommandResult> {
    const body = { op: CONTINUE_IMPORT, ...readImportContinuation(intent, this.identity.account, target) };
    try {
      return await this.sendTo(target, body, Math.min(30_000, this.resultTimeoutMs));
    } catch (error) {
      if (error instanceof CommandOutcomeError) return error.result;
      throw error;
    }
  }

  /** Wait for the selected writer's signed creation result before sending the first message. */
  async startProjectThread(input: NewThread, text: string, onQueued?: () => void,
    onPrepared?: (prepared: ProjectThreadPrepared) => void,
    attachments?: MessageInput["attachments"],
    descriptor?: NewThreadDescriptor): Promise<ProjectThreadResult> {
    messageText(text, !!attachments?.length);
    const { machineId, runtime, mode = "approval_required", model, effort, fast, profile } = input;
    const prepared = (value: ProjectThreadPrepared) => {
      try { onPrepared?.(value); } catch { /* An observer cannot interrupt a journaled operation. */ }
    };
    const attached = attachments?.length ? { attachments } : {};
    if (this.firstMessages) {
      const project = parseThreadProject(input);
      const { thread, nonce } = this.resolveNewThreadDescriptor(machineId, descriptor);
      const createId = commandId(), sendId = commandId();
      // Validate the user's original send before journalling or creating its thread.
      const send = await this.sealForDelivery(machineId, { op: "send", thread, text, delivery: "new", ...attached }, sendId);
      const entry = await this.firstMessages.prepare({
        machineId, ...project, runtime, mode, ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }), ...(fast === undefined ? {} : { fast }),
        // A replay must sign the same creation intent, profile included.
        ...(profile === undefined ? {} : { profile }),
        ...attached,
        thread, nonce, text, createId, sendId,
      });
      prepared({ thread, item: userMessageItemId({ from: send.from, to: send.to, id: send.id }) });
      return this.runFirstMessage(entry, onQueued);
    }
    const thread = await this.createThread(input, onQueued, descriptor);
    prepared({ thread });
    try {
      await this.send(machineId, thread, { text, ...attached }, { delivery: "new" });
      return { thread, message: "accepted" };
    } catch (error) {
      if (error instanceof CommandOutcomeError && error.result.outcome === "rejected" &&
          (error.code === "not_readable" || error.code === "busy")) throw error;
      return { thread, message: "unconfirmed" };
    }
  }

  /** Retry the persisted operation under its original id after a connection resumes. */
  async resumeFirstMessages(): Promise<void> {
    if (!this.firstMessages || this.closed) return;
    await this.firstMessages.expire();
    for (const entry of await this.firstMessages.list()) {
      const command = firstMessageCommand(entry);
      if (!command) continue;
      if (this.pending.has(command.id)) {
        try { this.connection.send({ ...this.seal(command.target, command.body, command.id) }); }
        catch { /* Keep the pending operation for the next connection. */ }
      } else {
        void this.runFirstMessage(entry).catch(() => {});
      }
    }
  }

  private runFirstMessage(entry: FirstMessageEntry, onQueued?: () => void): Promise<ProjectThreadResult> {
    const { thread } = entry;
    const running = this.firstRuns.get(thread);
    if (running) return running;
    const next = this.deliverFirstMessage(entry, onQueued).finally(() => this.firstRuns.delete(thread));
    this.firstRuns.set(thread, next);
    return next;
  }

  private async deliverFirstMessage(entry: FirstMessageEntry, onQueued?: () => void): Promise<ProjectThreadResult> {
    const { thread } = entry;
    // An earlier delivery, or an expiry notice, may have advanced the stored stage.
    let current = (await this.firstMessages?.list())?.find(row => row.thread === thread);
    if (!current) return { thread, message: "unconfirmed" };
    const create = current.phase === "create" ? firstMessageCommand(current) : undefined;
    if (create) {
      await this.sendTo(create.target, create.body, this.resultTimeoutMs, onQueued, create.id, next => { current = next; });
    }
    const send = current?.phase === "send" ? firstMessageCommand(current) : undefined;
    if (!send) return { thread, message: "unconfirmed" };
    try {
      await this.sendTo(send.target, send.body, this.resultTimeoutMs, undefined, send.id);
      return { thread, message: "accepted" };
    } catch (error) {
      if (error instanceof CommandOutcomeError && error.result.outcome === "rejected" &&
          (error.code === "not_readable" || error.code === "busy")) throw error;
      return { thread, message: "unconfirmed" };
    }
  }

  async send(target: string, thread: string, input: MessageInput, delivery: SendDelivery, onPrepared?: MessagePrepared,
    duringRun: "steer" | "queue" = "queue"): Promise<CommandResult> {
    const { text, attachments, refs } = input;
    const id = commandId();
    const deadline = Date.now() + MESSAGE_RETRY_MS;
    try {
      return await this.sendTo(target, {
        op: "send", thread, text: messageText(text, !!attachments?.length || !!refs?.length), delivery: delivery.delivery,
        ...(delivery.delivery === "steer" ? { expectedRun: wireId(delivery.expectedRun, "expectedRun") } : {}),
        ...(attachments === undefined ? {} : { attachments }), ...(refs === undefined ? {} : { refs: refs.map(({ ref }) => ({ ref: wireId(ref, "ref") })) }),
      }, Math.min(MESSAGE_WAIT_MS, this.resultTimeoutMs), undefined, undefined, undefined, envelope =>
        onPrepared?.(userMessageItemId(envelope), { id, from: envelope.from, to: envelope.to, op: "send", thread,
          replay: { envelope, deadline, ...(delivery.delivery === "steer" && {
            steer: { run: delivery.expectedRun, duringRun, input },
          }) } }), { id, deadline });
    } catch (error) {
      logSendFailure(error, id);
      throw error;
    }
  }

  async retryComposerSend(thread: string, receipt: string,
    afterStale?: (intent: SteerReplay, prepare: MessagePrepared) => Promise<void>): Promise<void> {
    const journal = this.composerDrafts;
    const retry = await journal?.retry(thread, receipt);
    if (retry?.kind === "accepted") return;
    if (retry?.kind === "refused") throw new CommandNotSubmittedError("The send was refused", undefined, retry.reason);
    if (retry?.kind === "expired") throw new ProtocolError("retry_expired", "The safe retry window expired");
    if (retry?.kind === "retired_sender") throw new ProtocolError("retired_sender", "The original sending device was retired");
    if (!journal || retry?.kind !== "ready") throw new ProtocolError("retry_unavailable", "Cannot safely replay this send");
    const { replay } = retry;
    const { envelope, deadline } = replay;
    const { to, id } = envelope;
    try {
      if (this.identity.requireCommandRecipient) this.identity.requireCommandRecipient(to);
      else {
        const revoked = this.verifiedRevocation(to, retry.thread);
        if (revoked) {
          throw new ProtocolError(revoked, revoked === "sender_revoked"
            ? "This client device was revoked" : "The recipient machine was revoked");
        }
        this.identity.recordContext(retry.thread).list.requireActive(to);
      }
      await this.sendTo(to, { op: retry.op, thread: retry.thread }, Math.min(MESSAGE_WAIT_MS, this.resultTimeoutMs),
        undefined, undefined, undefined, undefined, { id, deadline, restored: envelope });
    } catch (error) {
      logSendFailure(error, id);
      if (afterStale && replay.steer && error instanceof CommandOutcomeError &&
        error.result.outcome === "rejected" && error.code === "stale_run") {
        let prior = receipt;
        await afterStale(replay.steer, async (_item, command) => {
          if (!command) throw new ProtocolError("draft_unavailable", "No command available for the checkpoint");
          await journal.replace(thread, prior, command);
          prior = resultCommandId(command);
        });
        return;
      }
      // A result can be committed between the receipt lookup and registering the live wait.
      if (!(error instanceof CommandOutcomeError)) {
        const settled = await journal.retry(thread, receipt);
        if (settled.kind === "accepted") return;
        if (settled.kind === "refused") throw new CommandNotSubmittedError("The send was refused", undefined, settled.reason);
      }
      throw error;
    }
  }

  sendTaskFollowUp(target: string, parentThread: string, task: string, attempt: string, thread: string, text: string): Promise<CommandResult> {
    return this.sendReply(target, {
      op: "task_send", parentThread: wireId(parentThread, "parentThread"), task: wireId(task, "task"),
      attempt: wireId(attempt, "attempt"), thread: wireId(thread, "thread"),
      text: messageText(text, false), delivery: "queue", origin: "user",
    }, parentThread, text);
  }

  restartSession(target: string, thread: string): Promise<CommandResult> {
    return this.sendTo(target, { op: "session_restart", thread: wireId(thread, "thread") });
  }

  /** §5.2 `limit_resume`: the closed body, one target, `now` only together with `enabled`. */
  limitResume(target: string, thread: string, pause: { pauseId: string } & ({ run: string } | { attempt: string }), enabled: boolean, now = false): Promise<CommandResult> {
    if (now && !enabled) throw new ProtocolError("invalid", "now requires enabled");
    const body: LimitResume = {
      op: "limit_resume", thread, pauseId: wireId(pause.pauseId, "pauseId"), enabled,
      ...("run" in pause ? { run: wireId(pause.run, "run") } : { attempt: wireId(pause.attempt, "attempt") }),
      ...(now ? { now: true } : {}), origin: "user",
    } as LimitResume;
    return this.sendTo(target, body);
  }

  captureReference(target: string, thread: string, epoch: number, selection: TimelineSelection): Promise<CommandResult> {
    return this.sendTo(target, { op: CAPTURE_REF, thread, epoch, ...selection });
  }

  /** §5.5.1 `read_ref`: sent to the source machine. It has no thread and no `origin`. */
  readRef(target: string, ref: string, range?: readonly [number, number]): Promise<CommandResult> {
    return this.sendTo(target, { op: "read_ref", ref: wireId(ref, "ref"), ...(range === undefined ? {} : { range: [...range] }) });
  }

  async startMcpAuth(target: string, server: string): Promise<McpAuthResult> {
    const result = await this.sendTo(target, { op: "mcp_auth_start", server: wireId(server, "server") });
    if (!result.mcpAuth) throw new ProtocolError("invalid", "Missing MCP authorization result");
    if (result.mcpAuth.expiresAt <= Date.now()) throw new ProtocolError("oauth_expired", "MCP authorization expired");
    return result.mcpAuth;
  }

  async completeMcpAuth(target: string, server: string, request: string, state: string, code: string): Promise<void> {
    if (!state || !code) throw new ProtocolError("invalid", "Incomplete MCP authorization callback");
    // This operation bypasses the persistent first-message journal and sends only a sealed envelope.
    await this.sendTo(target, {
      op: "mcp_auth_callback", server: wireId(server, "server"), request: wireId(request, "request"), state, code,
    });
  }

  async setMcpTool(target: string, server: string, tool: string, setting: McpToolSetting): Promise<void> {
    const body = setting.setting === "always_allow"
      ? { setting: setting.setting, expectedRisk: setting.expectedRisk } : { setting: setting.setting };
    await this.sendTo(target, {
      op: "mcp_tool_setting", server: wireId(server, "server"), tool: wireId(tool, "tool"), ...body,
    });
  }

  async classifyMcpTool(target: string, server: string, tool: string, risk: McpRisk): Promise<void> {
    await this.sendTo(target, {
      op: "mcp_tool_classify", server: wireId(server, "server"), tool: wireId(tool, "tool"), risk,
    });
  }

  async revokeMcpRule(target: string, rule: string): Promise<void> {
    await this.sendTo(target, { op: "mcp_rule_revoke", rule: wireId(rule, "rule") });
  }

  async revokeRememberedApproval(target: string, rule: string): Promise<void> {
    await this.sendTo(target, { op: "native_rule_revoke", rule: wireId(rule, "rule") });
  }

  async permission(target: string, command: PermissionCommand) {
    const body = parsePermissionCommand(command);
    const result = await this.sendTo(target, body);
    const permissions = readPermissionResult(result.permissions);
    if (!permissions) throw new ProtocolError("invalid", "Missing permission result");
    switch (command.op) {
      case "permission_mode_set":
        if ("mode" in permissions) return permissions;
        break;
      case "permission_rule_list":
        if ("rules" in permissions) return permissions;
        break;
      case "permission_rule_edit":
        if ("rule" in permissions) return permissions;
        break;
      case "permission_rule_revoke":
        if ("revoked" in permissions && permissions.revoked === command.rule) return permissions;
        break;
    }
    throw new ProtocolError("invalid", "Unexpected permission result");
  }

  /**
   * §8.6 `policy_set`. With `profiles` it is the seven-field form that only a writer advertising `taskProfileChildren` takes;
   * without it, the six-field form keeps the profiles the rule already lists.
   */
  setTaskPolicy(target: string, source: string, rule: TaskPolicyRule, ifRevision: number, profiles?: readonly ProfileId[]): Promise<CommandResult> {
    if (!isPolicyRevision(ifRevision)) throw new ProtocolError("invalid", "Invalid policy revision");
    const { decision, maxMode, projects, runtimes } = rule;
    if (profiles !== undefined && (profiles.length > MAX_PROFILE_LIST || new Set(profiles).size !== profiles.length ||
      !profiles.every(isChildProfile))) throw new ProtocolError("invalid", "Invalid task policy profiles");
    return this.sendTo(target, { op: "policy_set", source: wireId(source, "source"), decision, maxMode, projects, runtimes,
      ...(profiles !== undefined && { profiles: [...profiles] }), ifRevision });
  }

  /**
   * §8.6 `task_decide`. A request that names a profile is decided with that exact `profile` and never remembered: the only way
   * to accept a profile for later attempts is a signed policy edit.
   */
  decideTask(binding: TaskDecisionBinding & { profile?: ProfileId }, decision: "accept" | "decline", remember = false): Promise<CommandResult> {
    const { target, task, attempt, request, spawnDigest, profile } = binding;
    if (!isSpawnDigest(spawnDigest) || !attempt.startsWith(task + ".") || attempt.length <= task.length + 1 ||
      (decision !== "accept" && decision !== "decline") || typeof remember !== "boolean" ||
      (profile !== undefined && (!isChildProfile(profile) || remember))) {
      throw new ProtocolError("invalid", "Invalid task decision");
    }
    return this.sendTo(target, {
      op: "task_decide", task: wireId(task, "task"), attempt: wireId(attempt, "attempt"),
      request: wireId(request, "request"), spawnDigest, decision, ...(remember && { remember: true }),
      ...(profile !== undefined && { profile }),
    });
  }

  async githubPreview(target: string, body: GitHubPreviewRequest): Promise<GitHubPreview> {
    const request = parseGitHubPreviewRequest(body);
    const remaining = request.expiresAt - Date.now();
    if (remaining <= 0) throw new ProtocolError("expired", "GitHub preview request expired");
    const result = await this.sendTo(target, request, Math.min(GITHUB_REQUEST_MS, remaining));
    const data = result.githubPreview;
    if (result.thread !== request.thread || !data || !matchesGitHubTarget(request, data) ||
        (request.op === "github.previewPage" && (!("section" in data) ||
          data.snapshot !== request.snapshot || data.section !== request.section || data.cursor !== request.cursor))) {
      throw new ProtocolError("invalid", "GitHub preview result does not match its request");
    }
    return data;
  }

  prDetail(target: string, thread: string): Promise<CommandResult> {
    return this.sendTo(target, { op: "pr.detail", thread }, Math.min(10_000, this.resultTimeoutMs));
  }

  prDiff(target: string, thread: string, { repo, number, expectedHeadSha }: PrDiffTarget): Promise<CommandResult> {
    const ref = { repo, number, expectedHeadSha };
    if (!isPrDiffTarget(ref)) throw new ProtocolError("invalid", "Invalid PR diff target");
    return this.sendTo(target, { op: "pr.diff", thread, ...ref }, Math.min(60_000, this.resultTimeoutMs));
  }

  async prCheckout(writer: string, thread: string, confirmed: PrDiffTarget, refusalDetails?: true): Promise<PrCheckoutResult> {
    const request = parsePrCheckoutRequest({
      op: PR_CHECKOUT, thread, origin: "user", expiresAt: Date.now() + PR_CHECKOUT_TTL_MS - 15_000,
      repo: confirmed.repo, number: confirmed.number, expectedHeadSha: confirmed.expectedHeadSha,
      ...(refusalDetails === true && { refusalDetails }),
    });
    let result: CommandResult;
    try {
      result = await this.sendTo(writer, request, PR_CHECKOUT_TTL_MS);
    } catch (error) {
      if (error instanceof ProtocolError && !(error instanceof CommandOutcomeError) && error.code === "expired") {
        throw new ProtocolError("delivery_unknown", "Checkout result expired");
      }
      throw error;
    }
    const checkout = result.prCheckout;
    if (result.thread !== thread || !checkout || checkout.repo !== request.repo ||
        checkout.number !== request.number || checkout.headSha !== request.expectedHeadSha) {
      throw new ProtocolError("delivery_unknown", "Checkout result does not match the confirmed revision");
    }
    return checkout;
  }

  prMergeTarget(target: string, thread: string): Promise<CommandResult> {
    return this.sendTo(target, { op: "pr.mergeTarget", thread }, Math.min(20_000, this.resultTimeoutMs));
  }

  async prMerge(target: string, command: PrMergeCommand): Promise<CommandResult> {
    try {
      return await this.sendTo(target, command, Math.min(60_000, this.resultTimeoutMs));
    } catch (error) {
      if (error instanceof ProtocolError && error.code === "expired") {
        throw new ProtocolError("delivery_unknown", "Merge result expired");
      }
      throw error;
    }
  }

  async queueEdit(target: string, thread: string, queuedItem: string, edit: QueueEdit): Promise<CommandResult> {
    return this.sendTo(target, { op: "queue_edit", thread, queuedItem: wireId(queuedItem, "queuedItem"), ...edit,
      ...("text" in edit ? { text: messageText(edit.text) } : {}),
      ...("promote" in edit ? { expectedRun: wireId(edit.expectedRun, "expectedRun") } : {}),
    });
  }

  /** §10.3 `thread_runtime_switch`. A switch to a runtime that runs only under a profile carries the profile the person consented to. */
  threadRuntimeSwitch(target: string, thread: string, expectedRuntimeEpoch: number, runtime: string,
    { model, effort, fast }: ThreadSettings = {}, profile?: ProfileId, pauseId?: string): Promise<CommandResult> {
    if (!Number.isSafeInteger(expectedRuntimeEpoch) || expectedRuntimeEpoch < 0) {
      throw new ProtocolError("invalid", "Invalid runtime epoch");
    }
    if (profile !== undefined && (!isImplementedProfile(profile) || PROFILE_RUNTIMES[profile] !== runtime)) {
      throw new ProtocolError("invalid", "Execution profile does not match the runtime");
    }
    return this.sendTo(target, { op: "thread_runtime_switch", thread, expectedRuntimeEpoch, runtime: wireId(runtime, "runtime"),
      ...(profile !== undefined && { profile }),
      ...(pauseId !== undefined && { pauseId: wireId(pauseId, "pauseId") }),
      ...(model !== undefined && { model }), ...(effort !== undefined && { effort }), ...(fast !== undefined && { fast }) });
  }

  /**
   * §5.9 `thread_settings`: a patch of model, effort or fast output for the thread's next turn. On a thread whose header holds a
   * valid profile the patch names the runtime, its epoch and that profile (`fence`); the writer refuses any other change there.
   */
  async threadSettings(target: string, thread: string, settings: ThreadSettings, fence?: ProfileFence): Promise<CommandResult> {
    const { model, effort, fast } = settings;
    if (model === undefined && effort === undefined && fast === undefined) throw new ProtocolError("invalid", "Empty settings change");
    return this.sendTo(target, { op: "thread_settings", thread, ...(fence && checkedFence(fence)),
      ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }), ...(fast === undefined ? {} : { fast }) });
  }

  /**
   * §5.9 adoption: a `thread_settings` whose settings are exactly `expectedRuntime`, `expectedRuntimeEpoch` and `profile`, and
   * nothing else. Carrying `profile`, it is built with the device list's checkpoint (a sensitive operation, §11.2).
   */
  async adoptThreadProfile(target: string, thread: string, adoption: ProfileAdoption): Promise<CommandResult> {
    return this.sendTo(target, { op: "thread_settings", thread, ...checkedFence(adoption) });
  }

  async interrupt(target: string, thread: string, run: string, force = false): Promise<CommandResult> {
    return this.sendTo(target, { op: "interrupt", thread, run: wireId(run, "run"), force });
  }

  approve(target: string, thread: string, binding: ApprovalBinding, decision: ApprovalDecision, options: ApprovalOptions): Promise<CommandResult> {
    const { request, bind, planHash } = binding;
    const { scope = "once", mode, feedback, profile } = options;
    // A profile is signed only on a one-time approval of exactly that profile; a decline names none.
    if (profile !== undefined && (!isChildProfile(profile) || decision !== "approve_once" || scope !== "once")) {
      throw new ProtocolError("invalid", "An execution profile is approved once only");
    }
    return this.sendTo(target, {
      op: "approve", thread, request, bind, decision, scope,
      ...(planHash === undefined ? {} : { planHash }),
      ...(mode === undefined ? {} : { mode }),
      ...(feedback === undefined ? {} : { feedback }),
      ...(profile === undefined ? {} : { profile }),
    }, Math.min(30_000, this.resultTimeoutMs));
  }

  answer(target: string, thread: string, item: string, { request, bind }: RequestBinding, answer: QuestionAnswer,
    onPrepared?: AnswerPrepared, draftThread = thread): Promise<CommandResult> {
    const text = Object.values(answer).flatMap(({ selected, other, note }) => [...selected, other, note]).filter(Boolean).join("\n");
    return this.sendReply(target, { op: "answer", thread, item, request, bind, answer, origin: "user" }, draftThread, text, onPrepared);
  }

  /** `answer` with `decline: true` (§5.2): there is no text to keep as a draft. */
  declineQuestion(target: string, thread: string, item: string, { request, bind }: RequestBinding): Promise<CommandResult> {
    return this.sendTo(target, { op: "answer", thread, item, request, bind, answer: {}, origin: "user", decline: true });
  }

  private async sendReply(target: string, body: OutgoingBody & { op: "answer" | "task_send"; thread: string },
    draftThread: string, text: string, onPrepared?: AnswerPrepared): Promise<CommandResult> {
    const journal = this.composerDrafts;
    if (!onPrepared && !journal) return this.sendTo(target, body);
    const id = commandId();
    const deadline = Date.now() + MESSAGE_RETRY_MS;
    let command: DraftCommand | undefined;
    try {
      return await this.sendTo(target, body, Math.min(MESSAGE_WAIT_MS, this.resultTimeoutMs),
        undefined, undefined, undefined, envelope => {
          command = { id, from: envelope.from, to: envelope.to, op: body.op, thread: body.thread,
            ...(body.op === "answer" && { item: wireId(body.item, "item") }), replay: { envelope, deadline } };
          return onPrepared ? onPrepared(command) : journal?.stage(draftThread, text, command, "recovery");
        }, { id, deadline });
    } catch (error) {
      if (command && !onPrepared) await journal?.notifyUnconfirmed(command).catch(() => {});
      logSendFailure(error, id);
      throw error;
    }
  }

  requireChildSecretWriter(thread: string, target: string): void {
    const { list, keyring } = this.identity.recordContext(thread);
    if (!this.identity.deviceId) throw new ProtocolError("not_client", "Secret decisions require an active client");
    list.requireActive(this.identity.deviceId, "client");
    if (keyring?.writer !== target) throw new ProtocolError("not_target", "Secret target differs from child writer");
    list.requireActive(target, "machine");
  }

  async provideSecret(target: string, thread: string, binding: SecretBinding, value: string, delivery: SecretDelivery): Promise<CommandResult> {
    const { item, request, bind, consumer, login } = binding;
    if (!(delivery === "file" || (delivery === "use" && consumer != null) || (delivery === "runtime_login" && login != null))) {
      throw new ProtocolError("delivery_not_offered", "Secret delivery is not offered by this request");
    }
    if (value.length === 0) throw new ProtocolError("invalid", "Secret value is empty");
    const { list } = this.identity.recordContext(thread);
    const { role, box } = list.requireActive(target);
    if (role !== "machine") throw new ProtocolError("not_target", "Secret target is not a machine");
    const plaintext = canonicalBytes({ request, bind, value });
    try {
      const sealed = b64u(sealBox(box, plaintext));
      return this.sendTo(target, { op: "secret_provide", thread, item, request, bind, sealed, delivery, origin: "user" });
    } finally {
      plaintext.fill(0);
    }
  }

  resolveSecret(target: string, thread: string, item: string, { request, bind }: RequestBinding, action: "decline" | "delete"): Promise<CommandResult> {
    return this.sendTo(target, { op: `secret_${action}`, thread, item, request, bind, origin: "user" });
  }

  /** Leave a reply unacknowledged while the device list is catching up or needs recovery. */
  async receiveResult(raw: unknown): Promise<ResultReceipt> {
    let isResult = typeof raw === "object" && raw !== null && "t" in raw && raw.t === "cmd" &&
      "id" in raw && typeof raw.id === "string" && (raw.id.startsWith("res_") || raw.id.startsWith("frm_"));
    const header = isResult ? raw as Pick<CommandEnvelope, "id" | "from" | "to"> : null;
    const ordinaryReply = header && [...this.pending].find(([, pending]) => !pending.firstMessage &&
      pending.resultId === header.id && pending.target === header.from);
    const saved = !ordinaryReply && header?.id.startsWith("res_") && isDeviceId(header.from) && isDeviceId(header.to) &&
      this.firstMessages
      ? (await this.firstMessages.list()).map(firstMessageCommand).find(command => command && command.target === header.from &&
        resultCommandId({ id: command.id, from: header.to, to: command.target }) === header.id)
      : undefined;
    const draftReceipt = !ordinaryReply && !saved && header?.id.startsWith("res_") && isDeviceId(header.from) && isDeviceId(header.to) &&
      await this.composerDrafts?.expected(header.id);
    try {
      const { envelope, body, sender } = await this.identity.openCommand(raw, {
        beforeCheckpoint: ({ envelope, body, sender }) => {
          if (body.op !== "command_result" && body.op !== "result_frame") return;
          isResult = true;
          const file = this.files.expects(envelope, body);
          const ordinary = ordinaryReply && ordinaryReply[0] === body.replyTo && ordinaryReply[1].target === envelope.from &&
            ordinaryReply[1].resultId === envelope.id;
          const resumed = saved?.id === body.replyTo && saved?.target === envelope.from;
          const draft = draftReceipt && draftReceipt.command.id === body.replyTo &&
            draftReceipt.command.to === envelope.from && draftReceipt.command.from === envelope.to;
          if (sender.role !== "machine" || !(file ?? (body.op === "command_result" && (ordinary || resumed || draft)))) {
            throw new ProtocolError("invalid", "Unexpected command reply");
          }
        },
        invalidCheckpoint: (command, error) => this.files.rejectCheckpoint(command.envelope, command.body, error),
      });
      if (body.op !== "command_result" && body.op !== "result_frame") return "not_a_result";
      isResult = true;
      if (sender.role !== "machine") return "drop";
      const fileReceipt = this.files.receive(envelope, body);
      if (fileReceipt) return fileReceipt;
      if (body.op === "result_frame") return "drop";
      const id = wireId(body.replyTo, "replyTo");
      const pending = this.pending.get(id);
      if (saved?.id === id && this.firstMessages) {
        const result = parseResult(body, saved.body.op);
        // Persist the transition before allowing LiveSession to acknowledge the reply.
        let applied: Awaited<ReturnType<FirstMessageJournal["recordResult"]>>;
        try { applied = await this.firstMessages.recordResult(envelope, result); }
        catch { throw new Error("Could not persist first-message result"); }
        if (!applied) return "drop";
        pending?.finish(result, applied.next);
        if (!pending) void this.resumeFirstMessages().catch(() => {});
        return "handled";
      }
      if (!pending && this.composerDrafts) {
        // The in-memory wait may have ended during authentication.
        const receipt = draftReceipt || (ordinaryReply && await this.composerDrafts.expected(envelope.id));
        if (receipt) {
          const result = parseResult(body, receipt.command.op);
          if (!await this.composerDrafts.record(receipt, result)) return "drop";
          const waiting = this.pending.get(receipt.command.id);
          if (waiting?.resultId === envelope.id) waiting.finish(result);
          return "handled";
        }
      }
      if (!pending || pending.target !== envelope.from || pending.resultId !== envelope.id) return "drop";
      let result: CommandResult;
      try {
        result = parseResult(body, pending.op, pending.attempt, pending.thread, pending.project,
          pending.checkRowVersion, pending.checkoutRefusalDetails);
      } catch (error) {
        if (pending.op === "send") throw error;
        pending.fail(error);
        if (MACHINE_SETTINGS_NETWORK_OPS.has(pending.op) || TASK_POLICY_CLIENT_OPS.has(pending.op) ||
            pending.op === "pr.diff" || isGitHubPreviewOp(pending.op) || MCP_CLIENT_OPS.has(pending.op) ||
            pending.op.startsWith("scratch_")) {
          return "handled";
        }
        return "drop";
      }
      if (this.composerDrafts && (pending.op === "send" || pending.op === "answer" || pending.op === "task_send")) {
        try {
          const receipt = await this.composerDrafts.expected(envelope.id);
          if (receipt && !await this.composerDrafts.record(receipt, result)) return "drop";
        } catch {
          // Resolve the live send from its verified result. Leave the reply in the
          // mailbox so the encrypted checkpoint can learn the outcome on reconnect.
          pending.finish(result);
          throw new Error("Could not persist composer send result");
        }
      }
      pending.finish(result);
      return "handled";
    } catch (error) {
      if (!(error instanceof ProtocolError) || error.code === "list_behind") throw error;
      if (error.code === "fork") {
        this.files.cancel(error);
        throw error;
      }
      return isResult ? "drop" : "not_a_result";
    }
  }

  /** The relay can report expiry before the local wait elapses. */
  expire(id: string): void {
    const pending = this.pending.get(id);
    pending?.fail(new ProtocolError("expired", "The relay mailbox entry expired"));
  }

  /** Mailbox notices report relay custody or failure. Only a signed writer result completes a command. */
  receiveMailbox(message: Record<string, unknown>, allowLegacy: boolean): void {
    const { id, to, t } = message;
    if (message.v !== 0) return;
    if (typeof id !== "string") {
      if (t === "error" && message.code === "rate_limited") this.noteMessageTransportIssue("rate_limited");
      if (t === "error" && message.code === "too_large") this.noteMessageTransportIssue("too_large");
      if (t === "error" && (message.code === "revoked" || message.code === "revoked_device")) {
        this.noteMessageTransportIssue("revoked");
      }
      return;
    }
    const pending = this.pending.get(id);
    if (!allowLegacy && t === "error" && message.code === "mailbox_full") {
      this.mailboxRetries.refuse(id, to);
      return;
    }
    // Schema refusals in the signed relay may include just the submitted command id.
    const envelopeRefused = t === "error" && to === undefined &&
      (message.code === "too_large" || message.code === "invalid" || message.code === "from_mismatch" ||
        message.code === "revoked" || message.code === "revoked_device");
    if (!pending || (to !== pending.target && !(to === undefined && (allowLegacy || pending.message && envelopeRefused)))) {
      this.files.receiveMailbox(message);
      return;
    }
    if (t === "queued" && message.revoked === true && pending.message) {
      const code = this.verifiedRevocation(pending.target, pending.thread) ?? "revoked";
      pending.fail(new ProtocolError(code, "The relay reported a revocation notice"));
    } else if (t === "expired" || (t === "queued" && message.revoked === true)) {
      this.expire(id);
    } else if (t === "error") {
      if (pending.message) {
        const relayRevoked = message.code === "revoked" || message.code === "revoked_device";
        const code = message.code === "too_large" || message.code === "rate_limited"
          ? message.code
          : relayRevoked
          ? (this.verifiedRevocation(pending.target, pending.thread) ?? "revoked")
          : "relay_rejected";
        if (code === "rate_limited") pending.message.issue = code;
        // A relay notice can explain the failure but cannot rule out application by the writer.
        else pending.fail(new ProtocolError(code, "The relay refused the request"));
      } else pending.fail(new ProtocolError("not_sent", "Relay rejected the command"));
    } else if (t === "queued" && typeof message.duplicate === "boolean") {
      this.mailboxRetries.release(id);
      if (pending.message) pending.message.queued = true;
      const notify = pending.onQueued;
      pending.onQueued = undefined;
      try { notify?.(); } catch { /* A receipt observer cannot interfere with command delivery. */ }
    }
  }

  noteMessageTransportIssue(issue: "rate_limited" | "too_large" | "backpressure" | "closed" | "revoked"): void {
    for (const { message } of this.pending.values()) if (message && !message.queued) message.issue = issue;
  }

  private verifiedRevocation(target: string, thread?: string): "sender_revoked" | "recipient_revoked" | undefined {
    if (this.identity.verifiedCommandRevocation) return this.identity.verifiedCommandRevocation(target);
    if (!thread) return undefined;
    let list: Pick<DeviceList, "requireActive">;
    try { list = this.identity.recordContext(thread).list; }
    catch { return undefined; }
    if (this.identity.deviceId) {
      try { list.requireActive(this.identity.deviceId, "client"); }
      catch (error) {
        if (error instanceof ProtocolError && error.code === "revoked_device") return "sender_revoked";
      }
    }
    try { list.requireActive(target); }
    catch (error) {
      if (error instanceof ProtocolError && error.code === "revoked_device") return "recipient_revoked";
    }
    return undefined;
  }

  async recordFirstMessageExpiry({ v, t, id, to, revoked }: Record<string, unknown>): Promise<void> {
    if (v === 0 && typeof id === "string" && typeof to === "string" &&
        (t === "expired" || (t === "queued" && revoked === true))) {
      await this.firstMessages?.markExpired(to, id);
    }
  }

  expireFileRead(id: string): void { this.files.expire(id); }

  /** Release outstanding waits when the live source shuts down, including on account changes. */
  close(): void {
    this.closed = true;
    this.files.cancel(new ProtocolError("closed", "Command client closed"));
    for (const command of this.pending.values()) command.fail(new ProtocolError("closed", "Command client closed"));
  }

  retireThread(thread: string): void {
    for (const pending of this.pending.values()) {
      if (pending.thread === thread && pending.op !== THREAD_DELETE && pending.op !== "scratch_remove") {
        pending.fail(new ProtocolError("thread_deleted", "Thread has been permanently deleted"));
      }
    }
  }

  private requireThreadNotDeleted(body: OutgoingBody): void {
    if (body.op === "scratch_remove") return;
    const { thread, sourceThread } = body;
    if ((typeof thread === "string" && this.isThreadDeleted?.(thread)) ||
        (typeof sourceThread === "string" && this.isThreadDeleted?.(sourceThread))) {
      throw new ProtocolError("thread_deleted", "Thread has been permanently deleted");
    }
  }

  private seal(target: string, body: OutgoingBody, id = commandId()): CommandEnvelope {
    if (this.closed) throw new ProtocolError("closed", "Command client closed");
    this.requireThreadNotDeleted(body);
    if (!COMMANDS_WITHOUT_THREAD.has(body.op)) wireId(body.thread, "thread");
    const envelope = this.identity.signCommand(target, id, body);
    // Authenticated envelope fields contain only ASCII, so the compact JSON length is its byte length.
    if (JSON.stringify(envelope).length > MAX_ENVELOPE_BYTES) throw new ProtocolError("too_large", "Command exceeds relay limit");
    return envelope;
  }

  /** A cold launch may need the local helper to reconnect before the device
   * list can be verified. Wait only before signing. Each attempt checks the
   * original recipient, membership, thread lifetime and client shutdown. */
  private sealForDelivery(target: string, body: OutgoingBody, id = commandId(), attempt = 0,
    until = Date.now() + 20_000): CommandEnvelope | Promise<CommandEnvelope> {
    // A verified history conflict is a durable stop. It must never be treated
    // as a temporary device-list write or retried across an explicit recovery.
    if (this.connection.recoveryPending?.()) {
      throw new ProtocolError("needs_recovery", "History verification required before sending");
    }
    try { return this.seal(target, body, id); }
    catch (error) {
      if (!(error instanceof ProtocolError) || error.code !== "list_behind") throw error;
      const startup = body.op === "thread_create" || body.op === "send";
      if (!startup && body.op !== "usage_history_import") throw error;
      const backoff = [25, 75, 150, 300, 600][attempt] ?? (startup ? 500 : 0);
      const delay = Math.min(backoff, until - Date.now());
      if (delay <= 0 || attempt >= 44) throw error;
      return new Promise(resolve => setTimeout(resolve, delay)).then(() => {
        if (Date.now() > until) throw error;
        return this.sealForDelivery(target, body, id, attempt + 1, until);
      });
    }
  }

  private async sendTo(target: string, body: OutgoingBody, timeoutMs = this.resultTimeoutMs,
    onQueued?: () => void, command?: string, advance?: (next?: FirstMessageEntry) => void,
    sealed?: (envelope: CommandEnvelope) => void | Promise<void>,
    message?: { id: string; deadline: number; restored?: CommandEnvelope }): Promise<CommandResult> {
    let envelope: CommandEnvelope;
    try {
      if (message && !message.restored) {
        const revoked = this.verifiedRevocation(target, body.thread);
        if (revoked) {
          throw new ProtocolError(revoked, revoked === "sender_revoked"
            ? "This client device was revoked" : "The recipient machine was revoked");
        }
      }
      const signed = message?.restored ?? this.sealForDelivery(target, body, command ?? message?.id);
      envelope = signed instanceof Promise ? await signed : signed;
    } catch (error) {
      if (!message) throw error;
      const code = error instanceof ProtocolError
        ? (error.code === "revoked_device" ? (this.verifiedRevocation(target, body.thread) ?? "recipient_revoked") : error.code)
        : "not_sent";
      throw new CommandNotSubmittedError("Could not prepare the command", error, code);
    }
    const prepared = sealed?.(envelope);
    const { id } = envelope;
    const resultId = resultCommandId(envelope);
    const refuse = async (error: CommandNotSubmittedError) => {
      if (prepared) await this.composerDrafts?.refuse(resultId).catch(() => {});
      return error;
    };
    try { if (prepared) await prepared; }
    catch (error) {
      const code = error instanceof ProtocolError && error.code === "recovery_full" ? error.code : "draft_unavailable";
      throw await refuse(new CommandNotSubmittedError("Could not save the draft before sending", error, code));
    }
    if (this.closed) throw message?.restored
      ? new ProtocolError("closed", "The connection closed before replay")
      : await refuse(new CommandNotSubmittedError("Command client closed before sending"));
    try { this.requireThreadNotDeleted(body); }
    catch (error) {
      if (!message || message.restored) throw error;
      throw await refuse(new CommandNotSubmittedError("Thread was deleted before sending", error, "thread_deleted"));
    }
    const now = Date.now();
    const delay = Math.min(timeoutMs, MAILBOX_TTL_MS, message ? message.deadline - now : MAILBOX_TTL_MS);
    if (delay <= 0 && message) throw message.restored
      ? new ProtocolError("retry_expired", "Cannot safely replay this send")
      : await refuse(new CommandNotSubmittedError("Draft checkpoint expired before sending"));
    if (message?.restored && this.pending.has(id)) throw new ProtocolError("send_pending", "Already waiting for this message");
    if (!this.mailboxRetries.add(envelope, now + delay, command !== undefined || !!prepared || !!message?.restored, !!message)) {
      if (message && !message.restored) {
        throw await refuse(new CommandNotSubmittedError("The local mailbox retry queue is full", undefined, "mailbox_full"));
      }
      throw new ProtocolError("mailbox_full", "The local mailbox retry queue is full");
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.mailboxRetries.release(id);
        this.pending.delete(id);
      };
      const fail = (error: unknown) => {
        cleanup();
        reject(error);
      };
      const refuseBeforeTransport = (code: SendFailureKind, description: string) => {
        cleanup();
        void refuse(new CommandNotSubmittedError(description, undefined, code)).then(reject);
      };
      const observation: Pending["message"] = message && { queued: false };
      const timer = setTimeout(() => {
        if (observation) {
          const issue = observation.issue === "revoked"
            ? (this.verifiedRevocation(target, body.thread) ?? "revoked")
            : observation.issue;
          const kind = observation.queued ? "writer_unconfirmed" : issue ??
            (this.mailboxRetries.refused(id) ? "backpressure" : "relay_unconfirmed");
          fail(new ProtocolError(kind, "Message delivery could not be confirmed"));
        } else if (!this.mailboxRetries.refused(id)) this.expire(id);
        else fail(new ProtocolError("mailbox_full", "The recipient mailbox is full"));
      }, delay);
      this.pending.set(id, {
        resultId, target, op: body.op, thread: body.thread, project: typeof body.project === "string" ? body.project : undefined, attempt: body.attempt, firstMessage: command !== undefined, fail, onQueued,
        checkRowVersion: body.op === "github.previewPage" && body.checkRowVersion === 2 ? 2 : 1,
        ...(observation && { message: observation }),
        ...(body.op === PR_CHECKOUT && body.refusalDetails === true && { checkoutRefusalDetails: true as const }),
        finish: (result, next) => {
          cleanup();
          advance?.(next);
          if (result.outcome === "accepted") resolve(result);
          else reject(new CommandOutcomeError(result));
        },
      });
      try {
        if (!this.connection.send({ ...envelope })) {
          if (!message?.restored) {
            refuseBeforeTransport("not_sent", "Relay did not accept the command for sending");
            return;
          }
        }
        if (message) this.mailboxRetries.awaitingReceipt(id);
      } catch (error) {
        fail(error);
      }
    });
  }
}

/** The profile fence of a settings change or an adoption, checked before it is signed: a known profile of exactly that runtime. */
function checkedFence({ expectedRuntime, expectedRuntimeEpoch, profile }: ProfileFence): ProfileFence {
  if (!Number.isSafeInteger(expectedRuntimeEpoch) || expectedRuntimeEpoch < 0 || !isImplementedProfile(profile) ||
      PROFILE_RUNTIMES[profile] !== expectedRuntime) throw new ProtocolError("invalid", "Invalid execution profile fence");
  return { expectedRuntime: wireId(expectedRuntime, "expectedRuntime"), expectedRuntimeEpoch, profile };
}
