import { sha256 } from "@bosun/crypto";
import { b64u, durableMessageText, fromB64u, messageTextSelection, normalizePermissionMode, parsePrDiff, prDiffStats, ProtocolError, readTerminalPolicy, selectReferenceLines, terminalOutput, timelineProvenance, timelineReferenceUri, type PermissionMode, type PrDiffTarget, type RecordBody, type TimelineSelection, type TimelineSource } from "@bosun/protocol";
import {
  contextFromInitialMessage, contextFromTask, neverSent, questionOptions, subtaskPlanReview, type SubtaskApproval, type SubtaskApprovalOptions, type SubtaskFileChangePreview, type SubtaskQuestion,
} from "../data/subtask-records";
import { forkPreview } from "../data/thread-fork";
import type { ThreadForkPort } from "../data/source";
import { legacyDelegationRun, nativeDeclineFeedbackOffered, taskItem, timelineItem, withdrawnDelegation } from "../data/record-view";
import { sameSecretBinding, waitingSecretBinding } from "../data/secrets";
import { EMPTY_STATUS } from "../data/status";
import { taskAttempt, wireTaskId } from "../data/incoming-tasks";
import { type ArtifactHostModule, type ArtifactReplyOutcome, type ArtifactSourcePort, type ArtifactStorageStore } from "../data/artifacts";
import { StaleRunError, type DataSource } from "../data/source";
import type { FilePreviewSource } from "../data/files";
import type { AnswerPrepared, MessagePrepared, SteerReplay } from "../data/composer-draft-journal";
import type { LimitSource, ReassignChoice, ResumeTarget } from "../data/limits";
import { runtimeNames } from "../data/runtime-labels";
import { currentDiffAttempt, diffReplyText, matchesDiffParent, matchesDiffSource, sameDiffAttempt, type DiffAttempt, type LiveDiffReply } from "../data/live-diff-notes";
import { PR_SNAPSHOT_ITEM, parsePullRequestSnapshot, pullRequestFromRecord } from "../data/pull-requests";
import { canMergePullRequest, samePullRequest, type ApprovalDecision, type LineRange, type PendingAttachment, type PullRequestRef, type QuestionAnswer as CardQuestionAnswer, type ReferenceContent, type ReferenceInput, type ReferenceLink, type ReferenceProvenance, type ReplyTarget, type SecretDecision, type SecretRequestBinding } from "../data/types";
import type { ScratchSource } from "../data/scratch";
import type { ThreadDeleteOutcome } from "../data/thread-actions";
import { cancelAction, taskCommandMessage, type TaskCommandOutcome } from "../data/subtask-actions";
import { RETRYABLE_STATES, subtaskRetryOf, type TaskRetryOutcome } from "../data/subtask-retry";
import { abandonBody, pausedFieldsOf, reassignBody, type PausedOutcome } from "../data/paused-actions";
import type { AttemptBinding, PausedActionPort, ReassignBinding } from "../data/paused-port";
import { parseTaskHandoffNotice, reassignAction, retryActionDigest, type HandoffPreview } from "@bosun/protocol";
import { CommandClient, CommandNotSubmittedError, CommandOutcomeError } from "./client";
import { logSendFailure } from "./send-errors";
import { wireId } from "./result";
import { parseThreadProject } from "./thread-creation";
import { isMcpId, isMcpRisk, type McpRisk, type McpToolSetting } from "../data/mcp-inventory";
import type { ApprovalOptions, CommandActions, MessageInput, NewThread, NewThreadDescriptor, ProfileAdoption, ProjectThreadPrepared, QuestionAnswer, SecretDelivery, ThreadSettings } from "./types";
import { approvalProfileOf, profileOffer, threadProfileOf } from "../data/native-profiles";
import type { Machine } from "../data/types";
import { isProfileRuntime, type ProfileId } from "@bosun/protocol";

type SourceServices = Omit<DataSource, "commandActions" | "canApproveSubtask" |
  "readPullRequest" | "readPullRequestDiff" | "checkoutPullRequest" | "mergePullRequest" | "canMergeLivePullRequests" |
  "switchThreadRuntime" | "adoptThreadProfile" | "sendMessage" | "steer" | "queue" | "editQueued" | "removeQueued" | "interrupt" | "setThreadSettings" | "approve" | "replyToSubtask" | "readRef" | "limits" | "pausedActions" |
  keyof FilePreviewSource> & FilePreviewSource & {
    readonly limits: LimitSource;
    removeMachine?: NonNullable<CommandActions["removeMachine"]>;
    confirmMachineContact?(machine: string, at: number): boolean;
    loadArtifactBytes?: ArtifactSourcePort["loadBytes"];
    artifactAccount?: string;
    artifactPlatform?: { host?: ArtifactHostModule; storage?: ArtifactStorageStore };
  };

type ChildInteraction = {
  parent: RecordBody;
  header: RecordBody;
  record: RecordBody;
  child: string;
  writer: string;
  attempt: string;
};

function requireNoAttachments(attachments: readonly PendingAttachment[]): void {
  // Composer chips carry presentation metadata. Sending one needs an uploaded blob and a verified file key.
  if (attachments.length) throw new ProtocolError("unsupported_op", "Signed attachment delivery is not connected");
}

function attachmentInput(attachments: readonly PendingAttachment[]): Pick<MessageInput, "attachments"> {
  if (!attachments.length) return {};
  return { attachments: attachments.map(attachment => {
    if (attachment.status !== "encrypted" || !attachment.committed) {
      throw new ProtocolError("attachment_unavailable", "Attachment has not been committed");
    }
    return { ...attachment.committed, id: attachment.id, name: attachment.name, mime: attachment.mime || "application/octet-stream" };
  }) };
}

/** Part C supplies authenticated records and the active run. */
export interface CommandRecords {
  canDeleteThread?(thread: string, writer: string): boolean;
  record(threadId: string, itemId: string): Promise<RecordBody | undefined>;
  waitForChildHeader?(threadId: string, expectedWriter: string): Promise<RecordBody | undefined>;
  threadRecords?(threadId: string): Promise<RecordBody[]>;
  committedRecord?(threadId: string, itemId: string): RecordBody | undefined;
  threadLive?(threadId: string): boolean;
  initialMessage?(threadId: string): Promise<RecordBody | undefined>;
  activeMachine?(threadId: string, machine: string): boolean;
  activeRun(threadId: string): Promise<string | undefined>;
  /** The authenticated `ref` record with its source thread and writer machine, or undefined when unknown. */
  timelineVersion?(thread: string, item: string): Promise<(Omit<TimelineSource, "item"> & {
    record: RecordBody; machine: string; epoch: number;
  }) | undefined>;
  waitForReference?(thread: string, ref: string): Promise<RecordBody>;
  reference(ref: string, thread?: string): Promise<{ thread: string; machine: string; record: RecordBody } | undefined>;
}

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const TEXT_REFS = new Set(["file_range", "terminal", "message_text"]);

function refInput(refs: readonly ReferenceLink[] | undefined): { refs?: { ref: string }[] } {
  return refs?.length ? { refs: refs.map(({ ref }) => ({ ref })) } : {};
}

function openableTaskState(state: unknown): boolean {
  return state !== "blocked" && state !== "blocked_failed" && state !== "pending_policy";
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function delegatedHeader(header: RecordBody | undefined, thread: string): header is RecordBody {
  const { thread: parent, task } = object(header?.data.parent);
  return header?.kind === "thread" && header.item === "itm_thread" && header.status === "completed" &&
    typeof parent === "string" && !!parent && parent !== thread && typeof task === "string" && !!task;
}

function binding(item: RecordBody) {
  const { request, bind } = item.data;
  if (typeof bind !== "string" || bind.length === 0) throw new ProtocolError("invalid", "Request has no bind");
  return { request: wireId(request, "request"), bind };
}

const b64uOf = (bytes: Uint8Array) => b64u(bytes);

function offered(values: unknown, value: string): boolean {
  return Array.isArray(values) && values.includes(value);
}

function staleDiffAttempt(): ProtocolError {
  return new ProtocolError("unverified_subtask", "The selected subtask attempt is no longer available");
}

/** Store-facing composition. Only the authenticated projection supplies request binds and effect events. */
export class SignedCommandDataSource implements DataSource, CommandActions {
  readonly commandActions: CommandActions = this;
  readonly canApproveSubtask = false;
  readonly canMergeLivePullRequests = true;
  readonly readOnlySubtasks = true;
  readonly canDecideChildApproval = true;

  constructor(private readonly source: SourceServices, private readonly records: CommandRecords, private readonly client: CommandClient) {}

  get readOnly() { return !!this.source.readOnly; }

  revokeRememberedApproval(...args: Parameters<CommandClient["revokeRememberedApproval"]>) {
    return this.client.revokeRememberedApproval(...args);
  }

  permission(...args: Parameters<CommandClient["permission"]>) {
    return this.client.permission(...args);
  }

  get accountId() { return this.source.accountId; }
  get incomingTasks() { return this.source.incomingTasks; }
  get githubPreviews() { return this.source.githubPreviews; }
  get permissions() { return this.source.permissions; }
  get permissionDefaults() { return this.source.permissionDefaults; }
  get usageLimitSettings() { return this.source.usageLimitSettings; }
  get artifactPublisher() { return this.source.artifactPublisher; }
  get storage() { return this.source.storage; }
  attachmentStorageAvailability() { return this.source.attachmentStorageAvailability?.() ?? { available: true as const, backend: "server" as const }; }
  checkAttachmentStorage() { return this.source.checkAttachmentStorage?.() ?? Promise.resolve(this.attachmentStorageAvailability()); }
  get chatSettings() { return this.source.chatSettings; }
  get composerDraftStorage() { return this.source.composerDraftStorage; }
  deviceLabel(device: string) { return this.source.deviceLabel?.(device); }
  get developmentPorts() { return this.source.developmentPorts; }
  get terminalTransport() { return this.source.terminalTransport; }
  get terminalClientId() { return this.source.terminalClientId; }
  get localProjectRegistration() { return this.source.localProjectRegistration; }
  get localTerminalAccess() { return this.source.localTerminalAccess; }
  get nativeHistoryConsent() { return this.source.nativeHistoryConsent; }

  get retryMachineDiscovery() { return this.source.retryMachineDiscovery; }
  get retryVerifiedHistory() { return this.source.retryVerifiedHistory; }
  get metadataEdits() { return this.source.metadataEdits; }
  get canContinueImportedThread() { return this.source.canContinueImportedThread; }
  get continueImportedThread() { return this.source.continueImportedThread; }

  /** Thread fork: the preview reads the verified records; both signed ops check the writer's capability again here. */
  get threadFork(): ThreadForkPort | undefined {
    const read = this.records.threadRecords?.bind(this.records);
    if (!read) return;
    const writer = async (thread: string): Promise<string | undefined> => {
      const target = await this.writer(thread);
      const machine = (await this.source.machines()).find(row => row.id === target);
      return machine?.threadFork === true ? target : undefined;
    };
    return {
      preview: async (thread, item) => forkPreview(await read(thread), item, body => {
        const row = timelineItem(body);
        return row?.kind === "user"
          ? [...row.refs?.map(ref => ref.label) ?? [], ...row.attachments?.map(attachment => attachment.name) ?? []]
          : [];
      }),
      fork: async (thread, intent, descriptor) => {
        const target = await writer(thread);
        return target ? this.client.threadFork(target, thread, intent, descriptor) : { ok: false, reason: "unsupported_op" };
      },
      settle: async (thread, item, attempt, choice) => {
        const target = await writer(thread);
        return target ? this.client.threadForkSeedSettle(target, thread, item, attempt, choice) : { ok: false, reason: "unsupported_op" };
      },
    };
  }

  get artifacts(): ArtifactSourcePort {
    return {
      ...(this.source.artifactAccount !== undefined && { account: this.source.artifactAccount }),
      ...(this.source.artifactPlatform?.host !== undefined && { host: this.source.artifactPlatform.host }),
      ...(this.source.artifactPlatform?.storage !== undefined && { storage: this.source.artifactPlatform.storage }),
      loadBytes: (threadId, artifact) => {
        if (!this.source.loadArtifactBytes) {
          return Promise.reject(new ProtocolError("unavailable", "Artifact storage is unavailable"));
        }
        return this.source.loadArtifactBytes(threadId, artifact);
      },
      reply: async (threadId, input): Promise<ArtifactReplyOutcome> => {
        try {
          const writer = await this.writer(threadId);
          const res = await this.client.artifactReply(writer, threadId, input);
          return {
            ok: true,
            outcome: res.outcome,
            disposition: res.disposition,
            ...(res.item !== undefined && { item: res.item }),
            ...(res.run !== undefined && { run: res.run }),
          };
        } catch (err) {
          if (err instanceof CommandOutcomeError) return { ok: false, reason: err.result.reason };
          if (err instanceof ProtocolError) return { ok: false, reason: err.code, message: err.message };
          return { ok: false, reason: "unavailable" };
        }
      },
      delete: async (threadId, artifactId) => {
        const writer = await this.writer(threadId);
        await this.client.artifactDelete(writer, threadId, artifactId);
      },
    };
  }

  connection() { return this.source.connection(); }
  get projectSource() { return this.source.projectSource; }
  machines() { return this.source.machines(); }
  threads() { return this.source.threads(); }
  thread(id: string) { return this.source.thread(id); }
  status() { return this.source.status?.() ?? EMPTY_STATUS; }
  async refreshQuota(machineId?: string): Promise<void> {
    const list = await this.source.machines();
    const targets = list.filter((m) => m.online && (!machineId || m.id === machineId));
    if (!targets.length) throw new ProtocolError("offline", "No online machine available for quota refresh");
    let succeeded = 0;
    let lastError: unknown;
    await Promise.all(targets.map(async (m) => {
      try {
        await this.client.refreshQuota(m.id);
        succeeded++;
      } catch (error) {
        if (error instanceof ProtocolError && error.code === "unsupported_op") {
          succeeded++;
          return;
        }
        lastError = error;
      }
    }));
    if (succeeded === 0 && lastError !== undefined) throw lastError;
  }
  timeline(...args: Parameters<DataSource["timeline"]>) { return this.source.timeline(...args); }
  workLogActivity(thread: string, item: string) { return this.source.workLogActivity?.(thread, item) ?? Promise.resolve(undefined); }
  around(...args: Parameters<DataSource["around"]>) { return this.source.around(...args); }
  searchMessages(...args: Parameters<DataSource["searchMessages"]>) { return this.source.searchMessages(...args); }
  watchWorktreeAccess(...args: Parameters<NonNullable<DataSource["watchWorktreeAccess"]>>) {
    return this.source.watchWorktreeAccess?.(...args) ?? (() => {});
  }
  listFiles(...args: Parameters<FilePreviewSource["listFiles"]>) { return this.source.listFiles(...args); }
  readFile(...args: Parameters<DataSource["readFile"]>) { return this.source.readFile(...args); }
  readProjectBlob(
    thread: string,
    path: string,
    signal?: AbortSignal,
    onProgress?: (loadedBytes: number, totalBytes?: number) => void,
  ) {
    return this.source.readProjectBlob?.(thread, path, signal, onProgress)
      ?? Promise.reject(new ProtocolError("unavailable", "Project blob reading is unavailable"));
  }
  searchFiles(...args: Parameters<DataSource["searchFiles"]>) { return this.source.searchFiles(...args); }
  openFileInEditor(...args: Parameters<DataSource["openFileInEditor"]>) { return this.source.openFileInEditor(...args); }
  uploadAttachment(...args: Parameters<DataSource["uploadAttachment"]>) { return this.source.uploadAttachment(...args); }
  cancelAttachmentUpload(threadId: string, attachmentId: string) { this.source.cancelAttachmentUpload?.(threadId, attachmentId); }
  prepareNewThreadScope(machineId: string) { return this.source.prepareNewThreadScope?.(machineId); }
  get fetchFile(): DataSource["fetchFile"] {
    const fetch = this.source.fetchFile;
    return fetch && ((thread, item, file) => fetch.call(this.source, thread, item, file));
  }
  readAttachment(thread: string, item: string, id: string, signal?: AbortSignal) {
    return this.source.readAttachment?.(thread, item, id, signal) ?? Promise.reject(new ProtocolError("attachment_unavailable", "Attachment is unavailable"));
  }
  subscribe(listener: Parameters<DataSource["subscribe"]>[0]) { return this.source.subscribe(listener); }
  previewSource(...args: Parameters<DataSource["previewSource"]>) { return this.source.previewSource(...args); }
  async createReference(thread: string, input: ReferenceInput): Promise<ReferenceLink> {
    if (input.type === "image" || !input.source) return this.source.createReference(thread, input);
    const source = input.source;
    const version = await this.timelineReference(thread, source);
    let selection: TimelineSelection;
    let label: string;
    let snapshot: string;
    const output = terminalOutput(version.record);
    if (input.type === "terminal" && input.sourceId === source.item && output) {
      const text = selectReferenceLines(output.text, input.range, output.truncated ? "line_break" : "text");
      if (text === undefined) throw new ProtocolError("invalid_range", "Terminal selection is no longer available");
      snapshot = text;
      selection = { ...source, type: "terminal", range: input.range };
      const [first, last] = input.range;
      label = first === last ? `终端输出 L${first}` : `终端输出 L${first}–${last}`;
    } else if (input.type === "message_text" && input.itemId === source.item && input.selection) {
      const original = durableMessageText(version.record);
      if (original === undefined || messageTextSelection(original, input.selection) !== input.text) {
        throw new ProtocolError("not_found", "Message selection is no longer available");
      }
      snapshot = input.text;
      selection = { ...source, type: "message_text", selection: input.selection };
      const first = input.text.trim().split(/\r\n|\r|\n/, 1)[0]!;
      label = first.length > 42 ? `${first.slice(0, 42)}…` : first || "消息选区";
    } else {
      throw new ProtocolError("not_found", "Timeline selection is no longer available");
    }
    const result = await this.client.captureReference(version.machine, thread, version.epoch, selection);
    if (result.outcome !== "accepted" || result.disposition !== "applied" || result.thread !== thread ||
        !result.item || !/^ref_[A-Za-z0-9_-]{1,96}$/.test(result.item)) {
      throw new ProtocolError("invalid", "Capture result does not match the request");
    }
    const uri = timelineReferenceUri(thread, result.item);
    const capture = await this.records.waitForReference?.(thread, result.item);
    const proof = timelineProvenance(capture?.data.source, capture?.data.type, capture?.data.snapshot);
    const span = selection.type === "terminal" ? capture?.data.lines : proof?.selection;
    if (!capture || capture.kind !== "ref" || capture.item !== result.item || capture.status !== "completed" ||
        !Number.isSafeInteger(capture.ts) || capture.ts < 0 || !uri || capture.data.uri !== uri ||
        capture.data.type !== selection.type || capture.data.machine !== version.machine || capture.data.snapshot !== snapshot ||
        capture.data.contentHash !== b64uOf(sha256(new TextEncoder().encode(snapshot))) ||
        proof?.item !== source.item || proof.sourceEpoch !== source.sourceEpoch || proof.sourceSeq !== source.sourceSeq ||
        JSON.stringify(span) !== JSON.stringify(selection.type === "terminal" ? selection.range : selection.selection)) {
      throw new ProtocolError("invalid", "Sealed capture does not match the selected source");
    }
    const current = await this.timelineReference(thread, source);
    if (current.epoch !== version.epoch || current.machine !== version.machine) {
      throw new ProtocolError("not_found", "Timeline reference authority changed");
    }
    return { ref: result.item, thread, label };
  }

  async previewTimelineReference(thread: string, source: TimelineSource, type: "terminal" | "message_text"): Promise<ReferenceContent> {
    const { record, machine } = await this.timelineReference(thread, source);
    const provenance: ReferenceProvenance = { ...source, thread, machine };
    if (type === "terminal") {
      const output = terminalOutput(record);
      if (output) return { type, ...output, provenance };
    } else {
      const text = durableMessageText(record);
      if (text !== undefined) return { type, text, provenance };
    }
    throw new ProtocolError("not_found", "Timeline source is no longer available");
  }

  private async timelineReference(thread: string, source: TimelineSource) {
    const version = await this.records.timelineVersion?.(thread, source.item);
    if (this.connection() !== "connected" || !version || version.record.item !== source.item ||
        version.sourceEpoch !== source.sourceEpoch || version.sourceSeq !== source.sourceSeq) {
      throw new ProtocolError("not_found", "Timeline source is no longer available");
    }
    return version;
  }

  /** §8.8, §8.1b, §5.7: the signed actions on paused work. Each reads the verified record again before it signs. */
  readonly pausedActions: PausedActionPort = {
    reassign: (parent, binding) => this.reassignAttempt(parent, binding),
    preview: (parent, binding) => this.previewHandoff(parent, binding),
    giveUp: (parent, binding) => this.giveUpAttempt(parent, binding),
    endPause: (thread, pauseId) => this.endThreadPause(thread, pauseId),
    switchAtPause: async (thread, expectedRuntimeEpoch, runtime, pauseId, settings, profile) => {
      const { target } = await this.verifiedHeader(thread, expectedRuntimeEpoch);
      await this.requirePauseActions(target);
      await this.checkProfile(target, runtime, profile);
      await this.client.threadRuntimeSwitch(target, thread, expectedRuntimeEpoch, runtime, settings, profile, pauseId);
    },
    handoffNotice: async (childThread, attempt) => {
      let record: RecordBody | undefined;
      try { record = await this.records.record(childThread, `ntc_task_handoff_${attempt}`); } catch { return; }
      if (record?.kind !== "notice") return;
      try { return parseTaskHandoffNotice(record.data); } catch { return; }
    },
  };

  private async requirePauseActions(target: string): Promise<void> {
    const machine = (await this.source.machines()).find(row => row.id === target);
    if (machine?.pauseActions !== true) throw new ProtocolError("unsupported_op", "The machine does not support this yet");
  }

  private async endThreadPause(thread: string, pauseId: string): Promise<void> {
    const target = await this.writer(thread);
    await this.requirePauseActions(target);
    const record = await this.records.record(thread, "itm_limit");
    if (record?.kind !== "limit" || record.status !== "waiting" || record.data.pauseId !== pauseId ||
        record.data.attempt !== undefined || typeof record.run !== "string") {
      throw new ProtocolError("not_limited", "The thread is not paused at that limit");
    }
    await this.client.endPause(target, thread, pauseId, record.run);
  }

  /** The parent writer and the verified card of the exact current attempt, or why nothing is signed. */
  private async pausedCard(parent: string, binding: AttemptBinding):
    Promise<{ target: string; record: RecordBody; machines: readonly Machine[] } | PausedOutcome> {
    let target: string;
    try { target = await this.writer(parent); } catch { return { kind: "failed" }; }
    const machines = await this.source.machines();
    const machine = machines.find(row => row.id === target);
    if (this.source.connection() !== "connected") return { kind: "not_sent" };
    if (!machine || !machine.online && !machine.presenceUnknown) return { kind: "offline" };
    let record: RecordBody | undefined;
    let header: RecordBody | undefined;
    try {
      [record, header] = await Promise.all([this.records.record(parent, binding.item), this.records.record(parent, "itm_thread")]);
    } catch { return { kind: "failed" }; }
    if (header?.kind !== "thread") return { kind: "failed" };
    if (Object.hasOwn(header.data, "importedFrom")) return { kind: "read_only_thread" };
    if (record?.kind !== "task" || record.data.task !== binding.task || record.data.attempt !== binding.attempt) return { kind: "stale" };
    return { target, record, machines };
  }

  private async reassignAttempt(parent: string, binding: ReassignBinding): Promise<PausedOutcome> {
    // The attempt reassigned is the card's current one.
    const card = await this.pausedCard(parent, binding);
    if ("kind" in card) return card;
    const writer = card.machines.find(row => row.id === card.target);
    if (writer?.pauseActions !== true || writer.taskUserRetry !== true) return { kind: "unsupported" };
    const offer = pausedFieldsOf(card.record, parent).reassign;
    const destination = card.machines.find(row => row.id === binding.to.target);
    const action = offer && reassignAction(offer.action, binding.to,
      destination?.runtimes?.find(runtime => runtime.id === binding.to.runtime)?.models?.find(model => model.default)?.id);
    if (!offer || !action || retryActionDigest(action) !== binding.digest || offer.mode !== binding.mode) return { kind: "changed" };
    if (binding.carry && (offer.noCarry || destination?.pauseActions !== true ||
        card.machines.find(row => row.id === offer.action.target)?.pauseActions !== true)) return { kind: "changed" };
    return this.client.taskReassign(card.target, reassignBody(parent, action, binding.mode, binding.to, binding.carry));
  }

  private async previewHandoff(parent: string, binding: AttemptBinding): Promise<{ preview: HandoffPreview } | PausedOutcome> {
    const card = await this.pausedCard(parent, binding);
    if ("kind" in card) return card;
    if (card.machines.find(row => row.id === card.target)?.pauseActions !== true) return { kind: "unsupported" };
    return this.client.taskHandoffPreview(card.target, parent, binding.task, binding.attempt);
  }

  private async giveUpAttempt(parent: string, binding: AttemptBinding & { target: string }): Promise<PausedOutcome> {
    let target: string;
    try { target = await this.writer(parent); } catch { return { kind: "failed" }; }
    if (this.source.connection() !== "connected") return { kind: "not_sent" };
    let record: RecordBody | undefined;
    try { record = await this.records.record(parent, binding.item); } catch { return { kind: "failed" }; }
    // The offer is on the current attempt's card and may name an attempt behind it.
    const offer = record && pausedFieldsOf(record, parent).giveUp;
    if (record?.kind !== "task" || record.data.task !== binding.task || offer?.attempt !== binding.attempt ||
        offer.target !== binding.target) return { kind: "stale" };
    return this.client.taskAbandon(target, abandonBody(parent, binding.task, binding.attempt, binding.target));
  }

  /** Reads and the limit snapshot come from the projection. `limit_resume` and the cancel of a paused attempt are signed here. */
  readonly limits: LimitSource = {
    now: () => this.source.limits.now(),
    snapshot: () => this.source.limits.snapshot(),
    subscribe: (listener) => this.source.limits.subscribe(listener),
    limitResume: async (thread, target, enabled) => { await this.resume(thread, target, enabled, false); },
    retryNow: async (thread, target) => {
      const result = await this.resume(thread, target, true, true);
      return result.outcome === "accepted" && (result.disposition === "dispatched" || result.run !== undefined);
    },
    // `canReassign` stays unset, so no reassign control is drawn: there is no signed client command for it yet.
    reassign: async (_thread: string, _target: ResumeTarget, _to: ReassignChoice, _carry: boolean) => {
      throw new ProtocolError("unsupported_op", "Reassigning a paused attempt has no signed client command");
    },
    // No source-wide `canCancelAttempt`: the store offers 取消 per card through `subtaskCommands` and the card's own gate.
    cancelAttempt: (parent, item) => this.cancelPaused(parent, item),
  };

  /**
   * 取消 on a paused subtask card (§5.7, §8.1a): the existing client `task_cancel` for the exact current attempt of the verified
   * task record. `item` is the card's task item. Anything other than `applied` throws, in the words the task board uses.
   */
  private async cancelPaused(parent: string, item: string): Promise<void> {
    const pause = this.source.limits.snapshot().attempts[item];
    let outcome: TaskCommandOutcome;
    if (pause?.thread !== parent) outcome = { kind: "stale" };
    else {
      let record: RecordBody | undefined;
      try { record = await this.records.record(parent, item); } catch { record = undefined; }
      const card = record?.kind === "task" ? taskItem(record) : undefined;
      // The pause the card showed must still be the record's current attempt: a press for a1 never cancels a2.
      outcome = card?.state === "paused" && card.task && card.attempt === pause.attempt
        ? await this.taskCommand(parent, { item, task: card.task, attempt: pause.attempt }, undefined)
        : { kind: "stale" };
    }
    if (outcome.kind !== "applied") throw new Error(taskCommandMessage("cancel", outcome.kind));
  }

  /** §5.5.1: the source machine answers with an inline `reference`; the client re-checks it against the record. */
  async readRef({ ref, range, thread }: { ref: string; range?: LineRange; thread?: string }): Promise<ReferenceContent> {
    const source = await this.records.reference(ref, thread);
    const data = source?.record.data;
    if (!source || (thread !== undefined && source.thread !== thread) || source.record.kind !== "ref" || source.record.item !== ref || !data) throw new ProtocolError("not_found", "Unknown reference");
    const result = await this.client.readRef(source.machine, ref, range);
    const reference = object(result.reference);
    if (reference.ref !== ref || reference.type !== data.type) throw new ProtocolError("invalid", "Reference result does not match the request");
    if (reference.type === "image") {
      const { mime, base64url } = reference;
      if (range !== undefined || typeof mime !== "string" || !IMAGE_MIMES.has(mime) || mime !== data.mime || typeof base64url !== "string") {
        throw new ProtocolError("invalid", "Invalid image reference");
      }
      const bytes = fromB64u(base64url);
      if (typeof data.contentHash !== "string" || b64uOf(sha256(bytes)) !== data.contentHash) throw new ProtocolError("invalid", "Image hash mismatch");
      return { type: "image", mime: mime as "image/png", base64url };
    }
    if (typeof reference.type !== "string" || !TEXT_REFS.has(reference.type) || typeof reference.text !== "string") {
      throw new ProtocolError("invalid", "Invalid reference result");
    }
    const lines = reference.lines;
    const span = Array.isArray(lines) && lines.length === 2 && lines.every(Number.isSafeInteger) ? { range: [lines[0], lines[1]] as const } : {};
    let provenance: ReferenceProvenance | undefined;
    if (data.source !== undefined) {
      const proof = timelineProvenance(data.source, data.type, data.snapshot);
      const uri = timelineReferenceUri(source.thread, ref);
      let expected = data.snapshot;
      if (range && typeof expected === "string") {
        const offset = Array.isArray(data.lines) ? Number(data.lines[0]) - 1 : 0;
        const first = range[0] - offset;
        if (first < 1 || range[1] < range[0] || (Array.isArray(data.lines) && range[1] > Number(data.lines[1]))) throw new ProtocolError("invalid_range", "Invalid reference range");
        const end = data.type === "terminal" && data.lines === undefined ? "text" : "allow_empty";
        expected = selectReferenceLines(expected, [first, range[1] - offset], end);
      }
      if (!proof || !uri || data.uri !== uri || reference.source !== "snapshot" ||
          reference.capturedAt !== source.record.ts || data.machine !== source.machine ||
          reference.text !== expected || JSON.stringify(reference.lines) !== JSON.stringify(range ?? data.lines)) {
        throw new ProtocolError("invalid", "Reference snapshot does not match the captured record");
      }
      provenance = { ...proof, thread: source.thread, machine: source.machine };
    }
    return { type: reference.type as "file_range", text: reference.text, ...span, ...(provenance && { provenance }) };
  }

  async readPullRequest(thread: string, ref: PullRequestRef) {
    const current = pullRequestFromRecord(await this.records.record(thread, PR_SNAPSHOT_ITEM));
    if (!current || !samePullRequest(ref, current)) throw new ProtocolError("not_found", "Unknown thread pull request");
    const result = await this.client.prDetail(await this.writer(thread), thread);
    const pr = parsePullRequestSnapshot(result.pr);
    if (result.outcome !== "accepted" || result.disposition !== "applied" || result.thread !== thread ||
        !pr?.snapshot || !samePullRequest(ref, pr)) {
      throw new ProtocolError("invalid", "Pull request result does not match the request");
    }
    pr.snapshot = { source: "query", syncFailed: current.snapshot?.syncFailed ?? false };
    return pr;
  }

  async readPullRequestDiff(thread: string, { repo, number, expectedHeadSha }: PrDiffTarget) {
    const verifySnapshot = async () => {
      const tracked = pullRequestFromRecord(await this.records.record(thread, PR_SNAPSHOT_ITEM));
      if (!tracked || !samePullRequest(tracked, { repo, number })) throw new ProtocolError("not_found", "Unknown thread pull request");
      if (tracked.headSha !== expectedHeadSha) throw new ProtocolError("stale", "Pull request head changed");
      if (this.connection() !== "connected") throw new ProtocolError("offline", "Thread machine is unavailable");
    };
    await verifySnapshot();
    const result = await this.client.prDiff(await this.writer(thread), thread, { repo, number, expectedHeadSha });
    if (result.outcome !== "accepted" || result.disposition !== "applied" || result.thread !== thread) {
      throw new ProtocolError("invalid", "Unexpected PR diff result");
    }
    const diff = parsePrDiff(result.pr);
    if (!samePullRequest(diff, { repo, number }) || diff.headSha !== expectedHeadSha || !prDiffStats(diff.diff)) {
      throw new ProtocolError("invalid", "PR diff does not match the request");
    }
    await verifySnapshot();
    return diff;
  }

  async checkoutPullRequest(
    thread: string, target: PrDiffTarget,
    confirm: Parameters<NonNullable<DataSource["checkoutPullRequest"]>>[2],
  ) {
    if (this.connection() !== "connected") throw new ProtocolError("offline", "Thread machine is unavailable");
    const writer = await this.writer(thread);
    const { repo, number, expectedHeadSha } = target;
    const binding = Object.freeze({ thread, writer, repo, number, expectedHeadSha });
    if (!await confirm(binding)) return;
    const machines = await this.machines().catch(() => []);
    if (await this.writer(thread) !== writer) throw new ProtocolError("stale", "Thread writer changed");
    if (this.connection() !== "connected") throw new ProtocolError("offline", "Thread machine is unavailable");
    const refusesWithDetail = machines.some(machine => machine.id === writer && machine.prCheckoutRefusalDetails === true);
    return this.client.prCheckout(writer, thread, binding, refusesWithDetail ? true : undefined);
  }

  async mergePullRequest(
    thread: string,
    { repo, number, method, expectedHeadSha }: Parameters<DataSource["mergePullRequest"]>[1],
    stillCurrent = () => true,
  ): Promise<boolean> {
    const eligible = async () => {
      const record = pullRequestFromRecord(await this.records.record(thread, PR_SNAPSHOT_ITEM));
      return record && samePullRequest(record, { repo, number }) && canMergePullRequest(record, expectedHeadSha) &&
        stillCurrent() && this.connection() === "connected";
    };
    if (method !== "squash" || !await eligible()) return false;
    const writer = await this.writer(thread);
    const target = await this.client.prMergeTarget(writer, thread);
    const pr = object(target.pr);
    if (target.outcome !== "accepted" || target.disposition !== "applied" || target.thread !== thread ||
        Object.keys(pr).length !== 7 || pr.op !== "pr.merge" || pr.thread !== thread || pr.repo !== repo || pr.number !== number ||
        pr.method !== method || pr.expectedHeadSha !== expectedHeadSha || typeof pr.challenge !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(pr.challenge)) return false;
    const challenge = pr.challenge;
    if (!await eligible()) return false;
    const result = await this.client.prMerge(writer, { op: "pr.merge", thread, repo, number, method, expectedHeadSha, challenge });
    const merge = object(result.pr);
    if (result.outcome !== "accepted" || result.disposition !== "applied" || result.thread !== thread ||
        Object.keys(merge).length !== 2 || merge.status !== "merged" || typeof merge.commit !== "string" ||
        !/^[a-f0-9]{40}$/.test(merge.commit)) throw new ProtocolError("delivery_unknown", "Invalid merge result");
    return true;
  }

  private async resume(thread: string, target: ResumeTarget, enabled: boolean, now: boolean) {
    const snapshot = this.source.limits.snapshot();
    const pause = "attempt" in target ? snapshot.attempts[target.attempt] : snapshot.threads[thread];
    const expectedPauseId = pause?.pauseId;
    if (pause && "attempt" in target && "attempt" in pause && pause.thread === thread) {
      const child = await this.resolveSubtaskThread(thread, target.attempt);
      if (!child) throw new ProtocolError("not_limited", "The paused attempt's thread is unavailable");
      thread = child;
      target = { attempt: pause.attempt };
    }
    const item = await this.records.record(thread, "itm_limit");
    const { pauseId, attempt } = item?.data ?? {};
    const matches = "run" in target ? item?.run === target.run : attempt === target.attempt;
    if (item?.kind !== "limit" || item.status !== "waiting" || typeof pauseId !== "string" || !matches || (expectedPauseId !== undefined && pauseId !== expectedPauseId)) {
      throw new ProtocolError("not_limited", "The thread is not paused at that limit");
    }
    return this.client.limitResume(await this.writer(thread), thread, { pauseId, ...target }, enabled, now);
  }

  async restartSession(thread: string): Promise<void> {
    await this.client.restartSession(await this.writer(thread), thread);
  }

  async sessionRestartOffered(thread: string, item: string): Promise<boolean> {
    const record = await this.records.record(thread, item);
    const dispatch = object(record?.data.dispatch);
    return record?.kind === "user_message" && record.status === "pending" &&
      dispatch.state === "refused" && dispatch.action === "session_restart";
  }

  readonly scratch: ScratchSource = {
    list: machine => this.client.scratchList(machine),
    remove: (machine, thread) => this.client.scratchRemove(machine, thread),
  };

  get removeMachine() { return this.source.removeMachine; }

  private async machineSettings(machineId: string) {
    const machine = (await this.source.machines()).find(row => row.id === machineId);
    if (!machine) throw new ProtocolError("not_target", "Machine is no longer enrolled");
    if (!machine.machineSettings) throw new ProtocolError("unsupported_op", "Machine settings are unavailable");
    if (this.source.connection() !== "connected") throw new ProtocolError("unavailable", "Machine settings require a live account connection");
    return machine.machineSettings;
  }

  readonly machineStatus: CommandClient["machineStatus"] = async machineId => {
    await this.machineSettings(machineId);
    const status = await this.client.machineStatus(machineId);
    if (this.source.confirmMachineContact?.(machineId, status.lastSeenAt) === false) {
      throw new ProtocolError("not_target", "Machine is no longer enrolled");
    }
    return status;
  };

  readonly refreshUsageSource: CommandClient["refreshUsageSource"] = (target, id) => this.client.refreshUsageSource(target, id);
  readonly removeUsageSource: CommandClient["removeUsageSource"] = (target, id) => this.client.removeUsageSource(target, id);
  readonly addUsageSource: CommandClient["addUsageSource"] = (target, source) => this.client.addUsageSource(target, source);

  readonly importUsageHistory = (target: string) => this.client.importUsageHistory(target);
  readonly refreshRuntimes = (target: string) => this.client.refreshRuntimes(target);

  readonly setRuntimeEnabled: CommandClient["setRuntimeEnabled"] = (target, runtime, enabled, revision) =>
    this.client.setRuntimeEnabled(target, runtime, enabled, revision);

  readonly setUsageConsent: CommandClient["setUsageConsent"] = (target, allowedRuntimes, revision) =>
    this.client.setUsageConsent(target, allowedRuntimes, revision);

  readonly renameMachine: CommandClient["renameMachine"] = async (machineId, name, ifRevision) => {
    if ((await this.machineSettings(machineId)).labelRevision !== ifRevision) {
      throw new ProtocolError("stale_revision", "Machine label has changed");
    }
    await this.client.renameMachine(machineId, name, ifRevision);
  };

  readonly setMachineTaskPolicy: CommandClient["setMachineTaskPolicy"] = async (machineId, patch, ifRevision) => {
    const policy = (await this.machineSettings(machineId)).taskPolicy;
    if (!policy) throw new ProtocolError("unsupported_op", "Machine policy is unavailable");
    if (policy.revision !== ifRevision) throw new ProtocolError("stale_revision", "Machine policy has changed");
    // The profiles patch goes only to a writer that advertises profile subtasks and publishes their policy (§§8.6, 11.5).
    if ("profiles" in patch) {
      const machine = (await this.source.machines()).find(row => row.id === machineId);
      if (machine?.taskProfileChildren !== true || machine.taskProfilePolicy?.revision !== ifRevision) {
        throw new ProtocolError("unsupported_op", "The machine does not take execution profile policy");
      }
    }
    await this.client.setMachineTaskPolicy(machineId, patch, ifRevision);
  };

  readonly workspaceCleanupSettings: CommandClient["workspaceCleanupSettings"] = (machineId, after) =>
    this.client.workspaceCleanupSettings(machineId, after);

  readonly setPrivateNetwork: CommandClient["setPrivateNetwork"] = (machineId, enabled) =>
    this.client.setPrivateNetwork(machineId, enabled);

  readonly setTerminalPolicy: CommandClient["setTerminalPolicy"] = async (machineId, mode, ifRevision) => {
    const machine = (await this.source.machines()).find(machine => machine.id === machineId);
    if (!readTerminalPolicy(machine?.terminalPolicy)) {
      throw new ProtocolError("unsupported_op", "The selected machine has not advertised a terminal policy");
    }
    await this.client.setTerminalPolicy(machineId, mode, ifRevision);
  };

  readonly setRuntimeBilling: CommandClient["setRuntimeBilling"] = async (machineId, runtime, mode, ifRevision) => {
    const machine = (await this.source.machines()).find(row => row.id === machineId);
    const preference = machine?.runtimeBilling?.[runtime];
    if (!preference) throw new ProtocolError("unsupported_op", "The selected runtime has not advertised billing preferences");
    if (preference.revision !== ifRevision) throw new ProtocolError("stale_revision", "Runtime billing preference has changed");
    if (mode === "api_key" && mode !== preference.mode && !preference.apiKeyAvailable) {
      throw new ProtocolError("unavailable", "The writer has no verified local API credential");
    }
    if (this.connection() !== "connected") throw new ProtocolError("unavailable", "Runtime billing requires a live account connection");
    await this.client.setRuntimeBilling(machineId, runtime, mode, ifRevision);
  };

  readonly setRuntimeUpdateChecks: CommandClient["setRuntimeUpdateChecks"] = async (machineId, enabled, ifRevision) => {
    const machine = (await this.source.machines()).find(row => row.id === machineId);
    if (!machine?.runtimeUpdateChecks) {
      throw new ProtocolError("unsupported_op", "The selected machine has not advertised update checks");
    }
    await this.client.setRuntimeUpdateChecks(machineId, enabled, ifRevision);
  };

  readonly projectWorkspaces: CommandClient["projectWorkspaces"] = (machineId, projectId) =>
    this.client.projectWorkspaces(machineId, projectId);

  /** §5.11: `"attach"` is signed only to a writer whose verified inventory advertises it; an older one refuses it anyway. */
  private async requireAttach(input: NewThread): Promise<void> {
    if (input.workspace !== "attach") return;
    const machine = (await this.source.machines()).find(machine => machine.id === input.machineId);
    if (machine?.workspaceAttach !== true) {
      throw new ProtocolError("unsupported_op", "The selected machine cannot attach existing worktrees");
    }
  }

  readonly workspaceAction: CommandClient["workspaceAction"] = async (machineId, action) => {
    if (action.action !== "clean_completed" && await this.writer(action.workspace) !== machineId) {
      throw new ProtocolError("not_target", "Workspace belongs to another machine");
    }
    await this.client.workspaceAction(machineId, action);
  };

  private async creationMode(input: NewThread): Promise<NonNullable<NewThread["mode"]>> {
    const preferred = input.mode ? undefined : this.permissionDefaults?.read();
    const scratch = input.projectId === null;
    if (scratch) parseThreadProject(input);
    const machine = scratch || (preferred && preferred !== "approval_required")
      ? (await this.source.machines()).find(machine => machine.id === input.machineId)
      : undefined;
    if (scratch && machine?.scratchThreads !== true) {
      throw new ProtocolError("unsupported_op", "The selected machine has not advertised scratch threads");
    }
    if (input.mode) return input.mode;
    if (!preferred || preferred === "approval_required") return "approval_required";
    const capabilities = Object.entries(machine?.permissionCaps ?? {}).find(([runtime]) => runtime === input.runtime)?.[1];
    return capabilities?.modes.includes(preferred) ? preferred : "approval_required";
  }

  async createThread(input: NewThread): Promise<string> {
    const request = { ...input };
    await this.requireAttach(request);
    await this.checkProfile(request.machineId, request.runtime, request.profile);
    return this.client.createThread({ ...request, mode: await this.creationMode(request) });
  }

  /**
   * Checked again immediately before a command naming a runtime is signed: a runtime that runs only under a profile is sent
   * with exactly the profile the writer's current verified inventory advertises for it (and that the person consented to);
   * any other runtime is sent with none. Anything else signs nothing.
   */
  private async checkProfile(machineId: string, runtime: string, profile: ProfileId | undefined): Promise<void> {
    if (!isProfileRuntime(runtime)) {
      if (profile !== undefined) throw new ProtocolError("invalid", "This runtime runs without an execution profile");
      return;
    }
    const machine = (await this.source.machines()).find(row => row.id === machineId);
    const offer = machine && profileOffer(machine, runtime);
    if (!offer?.offered || profile === undefined || offer.profile !== profile) {
      throw new ProtocolError("unsupported_target", "The writer does not offer this execution profile now");
    }
  }

  async startProjectThread(input: NewThread, text: string, onQueued?: () => void,
    onPrepared?: (prepared: ProjectThreadPrepared) => void,
    attachments?: MessageInput["attachments"],
    descriptor?: NewThreadDescriptor) {
    const request = { ...input };
    const { machineId, projectId, runtime } = request;
    if (projectId !== null) {
      const label = Object.entries(runtimeNames).find(([id]) => id === runtime)?.[1];
      const projects = await this.projectSource?.projects();
      const selected = projects?.find(project => project.machineId === machineId && project.id === projectId);
      if (!selected || !label || !selected.runtimes.includes(label)) {
        throw new ProtocolError("unknown_project", "The selected project or runtime is no longer available");
      }
    }
    await this.requireAttach(request);
    await this.checkProfile(machineId, runtime, request.profile);
    return this.client.startProjectThread({ ...request, mode: await this.creationMode(request) }, text, onQueued, onPrepared, attachments, descriptor);
  }

  async sendMessage(threadId: string, text: string, attachments: PendingAttachment[] = [], refs?: ReferenceLink[], onPrepared?: MessagePrepared): Promise<void> {
    const input = { text, ...attachmentInput(attachments), ...refInput(refs) };
    await this.client.send(await this.messageWriter(threadId), threadId, input, { delivery: "new" }, onPrepared);
  }

  retryComposerSend(threadId: string, receipt: string): Promise<void> {
    return this.client.retryComposerSend(threadId, receipt, (intent, prepare) =>
      this.sendAfterStaleSteer(threadId, intent, prepare));
  }

  async subtaskDiffs(parent: string, attempt: DiffAttempt) {
    const target = { ...attempt };
    await this.verifyDiffChild(parent, target);
    const rows = await this.timeline(target.thread, 100);
    const [task, header] = await Promise.all([
      this.records.record(parent, target.item), this.records.record(target.thread, "itm_thread"),
    ]);
    if (!sameDiffAttempt(target, currentDiffAttempt(task)) || !matchesDiffParent(header, parent, target)) throw staleDiffAttempt();
    return rows.flatMap(({ item }) => item.kind === "worklog"
      ? (item.diffs ?? []).map(change => ({ ...change, item: item.id })) : []);
  }

  async sendDiffNotes(reply: LiveDiffReply, isCurrent: () => boolean): Promise<void> {
    const from = reply.source.parent;
    const origin = from && { ...from.attempt };
    const parent = from?.thread ?? reply.source.thread;
    const source = { ...reply.source };
    const recipient = reply.recipient && { ...reply.recipient };
    const notes = reply.notes.map(({ text, lines }) => ({ text, lines: lines.map(line => ({ ...line })) }));
    if (origin && source.thread !== origin.thread) throw staleDiffAttempt();
    const attempts = origin && recipient && !sameDiffAttempt(origin, recipient) ? [origin, recipient]
      : origin ? [origin] : recipient ? [recipient] : [];
    const thread = recipient?.thread ?? parent;
    let diffChanged = false;
    let attemptChanged = false;
    const stop = this.subscribe(event => {
      // A projection update can arrive between authenticated reads, including for a child whose
      // timeline is not mounted. Do not sign a batch assembled across incompatible revisions.
      if (event.type === "thread" && attempts.some(target => target.thread === event.summary.id)) {
        // Header revisions appear as a summary update without a timeline item.
        attemptChanged = true;
      }
      if (event.type !== "item") return;
      const { threadId, item } = event;
      if (threadId === source.thread && item.id === source.item &&
          (item.kind !== "worklog" || !item.diffs?.some(change => matchesDiffSource(change, source)))) diffChanged = true;
      if (threadId === parent && attempts.some(target => target.item === item.id &&
          (item.kind !== "subtask" || !sameDiffAttempt(target, item.diffAttempt)))) attemptChanged = true;
    });
    try {
      const writer = recipient ? recipient.machine : await this.writer(thread);
      await Promise.all(attempts.map(target => this.verifyDiffChild(parent, target)));
      const change = await this.records.record(source.thread, source.item);
      const tasks = await Promise.all(attempts.map(target => this.records.record(parent, target.item)));
      if (attemptChanged || attempts.some((target, index) => !sameDiffAttempt(target, currentDiffAttempt(tasks[index])))) throw staleDiffAttempt();
      const text = diffReplyText(change, source, notes);
      // The current-context check, signing, and handing the envelope to the relay are synchronous.
      if (diffChanged || !isCurrent()) throw new ProtocolError("stale_diff", "The diff review is no longer current");
      if (this.connection() !== "connected") throw new ProtocolError("not_sent", "The live source is not connected");
      if (recipient) {
        const machines = await this.machines();
        if (!machines.some(machine => machine.id === writer && machine.clientTaskSend === true)) {
          throw new ProtocolError("unsupported_op", "The child writer does not support signed follow-ups");
        }
        if (attemptChanged || diffChanged || !isCurrent()) throw staleDiffAttempt();
        if (this.connection() !== "connected") throw new ProtocolError("not_sent", "The live source is not connected");
        await this.client.sendTaskFollowUp(writer, parent, recipient.task, recipient.attempt, thread, text);
      } else {
        await this.client.send(writer, thread, { text }, { delivery: "queue" });
      }
    } finally {
      stop();
    }
  }

  private async verifyDiffChild(parent: string, target: DiffAttempt): Promise<void> {
    if (target.thread === parent || await this.writer(target.thread) !== target.machine ||
        !matchesDiffParent(await this.records.record(target.thread, "itm_thread"), parent, target)) throw staleDiffAttempt();
  }

  async steer(threadId: string, text: string, attachments: PendingAttachment[] = [], expectedRun?: string | null,
    refs?: ReferenceLink[], onPrepared?: MessagePrepared, duringRun: "steer" | "queue" = "queue"): Promise<void> {
    const input = { text, ...attachmentInput(attachments), ...refInput(refs) };
    if (expectedRun === null) throw new StaleRunError();
    let run = expectedRun ?? await this.records.activeRun(threadId);
    // Older callers may pass the assistant item id. Resolve it against a verified record.
    if (expectedRun?.startsWith("itm_")) {
      const assistant = await this.records.record(threadId, expectedRun);
      run = assistant?.kind === "assistant_message" ? assistant.run ?? undefined : undefined;
    }
    if (!run) throw new StaleRunError();
    const writer = await this.messageWriter(threadId);
    try {
      await this.client.send(writer, threadId, input, { delivery: "steer", expectedRun: run }, onPrepared, duringRun);
    } catch (error) {
      // Only an authenticated rejection proves the old id had no effect. A lost reply is retried
      // as the original command, even if the local projection has since moved on.
      if (!(error instanceof CommandOutcomeError) || error.result.outcome !== "rejected" || error.code !== "stale_run") throw error;
      await this.sendAfterStaleSteer(threadId, { run, input, duringRun }, onPrepared);
    }
  }

  private async sendAfterStaleSteer(thread: string, { run, input, duringRun }: SteerReplay, onPrepared?: MessagePrepared) {
    const target = await this.messageWriter(thread);
    const current = await this.records.activeRun(thread);
    if (current && current !== run) {
      await this.client.send(target, thread, input, duringRun === "queue"
        ? { delivery: "queue" } : { delivery: "steer", expectedRun: current }, onPrepared, duringRun);
      return;
    }
    try {
      await this.client.send(target, thread, input, { delivery: "new" }, onPrepared);
    } catch (blocked) {
      if (!(blocked instanceof CommandOutcomeError) || blocked.result.outcome !== "rejected" || blocked.code !== "busy") throw blocked;
      // A newer run may have started before its signed projection arrived.
      if (duringRun === "queue") {
        await this.client.send(target, thread, input, { delivery: "queue" }, onPrepared);
        return;
      }
      const latest = await this.records.activeRun(thread);
      if (!latest || latest === run) throw blocked;
      await this.client.send(target, thread, input, { delivery: "steer", expectedRun: latest }, onPrepared, duringRun);
    }
  }

  async queue(threadId: string, text: string, replyTo?: ReplyTarget, attachments: PendingAttachment[] = [], refs?: ReferenceLink[], onPrepared?: MessagePrepared): Promise<void> {
    if (replyTo) throw new ProtocolError("unsupported_op", "Send an answer directly from the question card");
    const input = { text, ...attachmentInput(attachments), ...refInput(refs) };
    await this.client.send(await this.messageWriter(threadId), threadId, input, { delivery: "queue" }, onPrepared);
  }

  async editQueued(threadId: string, itemId: string, text: string): Promise<void> {
    await this.client.queueEdit(await this.writer(threadId), threadId, itemId, { text });
  }

  async removeQueued(threadId: string, itemId: string): Promise<void> {
    await this.client.queueEdit(await this.writer(threadId), threadId, itemId, { cancel: true });
  }

  async promoteQueued(threadId: string, itemId: string): Promise<void> {
    const expectedRun = await this.run(threadId);
    await this.client.queueEdit(await this.writer(threadId), threadId, itemId, { promote: true, expectedRun });
  }

  async retryQueued(threadId: string, itemId: string): Promise<void> {
    await this.client.queueEdit(await this.writer(threadId), threadId, itemId, { retry: true });
  }

  async switchThreadRuntime(thread: string, expectedRuntimeEpoch: number, runtime: string, settings?: ThreadSettings, profile?: ProfileId): Promise<void> {
    const { target } = await this.verifiedHeader(thread, expectedRuntimeEpoch);
    await this.checkProfile(target, runtime, profile);
    await this.client.threadRuntimeSwitch(target, thread, expectedRuntimeEpoch, runtime, settings, profile);
  }

  /** The thread's verified header from its writer, at the runtime epoch the person saw; anything else signs nothing. */
  private async verifiedHeader(thread: string, expectedRuntimeEpoch: number): Promise<{ target: string; header: RecordBody }> {
    const target = await this.writer(thread);
    const header = await this.records.record(thread, "itm_thread");
    if (header?.kind !== "thread" || header.status !== "completed" || header.data.machine !== target) {
      throw new ProtocolError("unknown_thread", "Verified thread header is unavailable");
    }
    if (Object.hasOwn(header.data, "importedFrom")) throw new ProtocolError("read_only_thread", "Imported thread is read-only");
    if ((header.data.runtimeEpoch ?? 0) !== expectedRuntimeEpoch) throw new ProtocolError("stale_runtime", "Runtime selection changed");
    return { target, header };
  }

  /**
   * §5.9 adoption, after the person confirmed it for this thread. Checked against the verified header now: the same runtime and
   * epoch the confirmation named, still without a valid profile, and the writer's current inventory still advertising the
   * profile the person consented to. Each press signs a new command id.
   */
  async adoptThreadProfile(thread: string, adoption: ProfileAdoption): Promise<void> {
    const { target, header } = await this.verifiedHeader(thread, adoption.expectedRuntimeEpoch);
    const profile = threadProfileOf(header.data);
    if (header.data.runtime !== adoption.expectedRuntime || profile.kind !== "missing" || profile.runtime !== adoption.expectedRuntime) {
      throw new ProtocolError("stale_runtime", "The thread's runtime or profile changed");
    }
    await this.checkProfile(target, adoption.expectedRuntime, adoption.profile);
    await this.client.adoptThreadProfile(target, thread, adoption);
  }

  /** The writer validates against its catalog and applies the patch from the thread's next turn. */
  get publishDraft() { return this.source.publishDraft; }
  get setThreadArchived() { return this.source.setThreadArchived; }
  get setThreadPinned() { return this.source.setThreadPinned; }
  get setThreadTitle() { return this.source.setThreadTitle; }
  get setThreadTicket() { return this.source.setThreadTicket; }
  get setThreadWorkStatus() { return this.source.setThreadWorkStatus; }
  get setThreadReadUpTo() { return this.source.setThreadReadUpTo; }
  get accountThreadDeletion() { return this.source.accountThreadDeletion; }

  /**
   * §5.2.4: a signed `thread_delete` to the verified writer, after the person confirmed. The route is checked again here,
   * when it is invoked, against the writer's current signed inventory and the account service's `welcome`: nothing is
   * signed for a writer that does not advertise `threadDeletion: true`. Only the writer's signed `applied` reply is
   * `deleted`; no path in this method reports `unknown_thread` as success.
   */
  readonly deleteThread = async (thread: string): Promise<ThreadDeleteOutcome> => {
    let target: string;
    try { target = await this.writer(thread); } catch { return { kind: "failed" }; }
    const machine = (await this.source.machines()).find(row => row.id === target);
    if (machine?.threadDeletion !== true || this.source.accountThreadDeletion?.() !== true) return { kind: "unsupported" };
    if (this.source.connection() !== "connected") return { kind: "not_sent" };
    if (this.records.canDeleteThread?.(thread, target) !== true) return { kind: "failed" };
    if (!machine.online && !machine.presenceUnknown) return { kind: "offline" };
    return this.client.threadDelete(target, thread);
  };

  /**
   * §8.1a and §8.8: the signed client `task_cancel` and `task_reopen`, to the parent thread's verified writer. Each call checks
   * again, when it is invoked, that the writer advertises `taskOrchestrationV1: true` and is reachable, that the thread is not
   * imported history, and that the verified task record still holds the exact task, attempt and (for a reopen) open breaker
   * chain the card showed. Anything else is `stale` and nothing is signed: a late cancel for `a1` can never stop `a2`.
   */
  readonly subtaskCommands = {
    cancel: (parent: string, binding: { item: string; task: string; attempt: string }) => this.taskCommand(parent, binding, undefined),
    reopen: (parent: string, binding: { item: string; task: string; attempt: string; chain: string }) => this.taskCommand(parent, binding, binding.chain),
    retry: (parent: string, binding: { item: string; task: string; attempt: string; action: string; mode: PermissionMode }) => this.taskRetry(parent, binding),
  };

  /**
   * §8.8 `task_retry`, to the parent thread's verified writer, after the person confirmed. Checked again when it is invoked: the
   * writer advertises `taskUserRetry: true` and is reachable, the thread is not imported history, and the verified task record
   * still holds the exact task and ended attempt with a valid offer whose action has the confirmed digest and mode. Anything
   * else is `changed` or `stale` and nothing is signed: the confirmation described that action and no other.
   */
  private async taskRetry(parent: string, binding: { item: string; task: string; attempt: string; action: string; mode: PermissionMode }): Promise<TaskRetryOutcome> {
    let target: string;
    try { target = await this.writer(parent); } catch { return { kind: "failed" }; }
    const machine = (await this.source.machines()).find(row => row.id === target);
    if (machine?.taskUserRetry !== true) return { kind: "unsupported" };
    if (this.source.connection() !== "connected") return { kind: "not_sent" };
    if (!machine.online && !machine.presenceUnknown) return { kind: "offline" };
    let record: RecordBody | undefined;
    let header: RecordBody | undefined;
    try {
      [record, header] = await Promise.all([this.records.record(parent, binding.item), this.records.record(parent, "itm_thread")]);
    } catch { return { kind: "failed" }; }
    if (header?.kind !== "thread") return { kind: "failed" };
    if (Object.hasOwn(header.data, "importedFrom")) return { kind: "read_only_thread" };
    if (record?.kind !== "task" || record.data.task !== binding.task || record.data.attempt !== binding.attempt) return { kind: "stale" };
    const card = taskItem(record);
    if (card.task !== binding.task || card.attempt !== binding.attempt || !RETRYABLE_STATES.has(card.state) ||
        card.breaker?.state === "open") return { kind: "stale" };
    const offer = subtaskRetryOf(record, parent);
    if (!offer || offer.digest !== binding.action || offer.mode !== binding.mode) return { kind: "changed" };
    return this.client.taskRetry(target, parent, binding.task, binding.attempt, offer.digest, offer.mode);
  }

  private async taskCommand(parent: string, binding: { item: string; task: string; attempt: string }, chain: string | undefined): Promise<TaskCommandOutcome> {
    let target: string;
    try { target = await this.writer(parent); } catch { return { kind: "failed" }; }
    const machine = (await this.source.machines()).find(row => row.id === target);
    if (machine?.taskOrchestrationV1 !== true) return { kind: "unsupported" };
    if (this.source.connection() !== "connected") return { kind: "not_sent" };
    if (!machine.online && !machine.presenceUnknown) return { kind: "offline" };
    let record: RecordBody | undefined;
    let header: RecordBody | undefined;
    try {
      [record, header] = await Promise.all([this.records.record(parent, binding.item), this.records.record(parent, "itm_thread")]);
    } catch { return { kind: "failed" }; }
    if (header?.kind !== "thread" || Object.hasOwn(header.data, "importedFrom")) return { kind: "failed" };
    if (record?.kind !== "task" || record.data.task !== binding.task || record.data.attempt !== binding.attempt) return { kind: "stale" };
    const card = taskItem(record);
    if (card.task !== binding.task || card.attempt !== binding.attempt) return { kind: "stale" };
    if (chain === undefined) {
      if (cancelAction(card.state) === undefined) return { kind: "stale" };
      return this.client.taskCancel(target, parent, binding.task, binding.attempt);
    }
    if (card.state !== "failed" || card.breaker?.state !== "open" || card.breaker.chain !== chain) return { kind: "stale" };
    return this.client.taskReopen(target, parent, binding.task, binding.attempt, chain);
  }

  async setThreadSettings(threadId: string, settings: ThreadSettings): Promise<void> {
    const target = await this.writer(threadId);
    // A thread whose verified header holds a valid profile takes a change only when it names that runtime, its epoch and the
    // profile it holds (§5.9). The header is read now, so the fence is the one the writer holds.
    const header = await this.records.record(threadId, "itm_thread");
    const data = header?.kind === "thread" && header.data.machine === target ? header.data : undefined;
    const profile = data ? threadProfileOf(data) : { kind: "none" as const };
    const fence = profile.kind === "valid" && typeof data?.runtime === "string"
      ? { expectedRuntime: data.runtime, expectedRuntimeEpoch: typeof data.runtimeEpoch === "number" ? data.runtimeEpoch : 0, profile: profile.profile }
      : undefined;
    await this.client.threadSettings(target, threadId, settings, fence);
  }

  async interrupt(threadId: string, force = false): Promise<void> {
    const run = await this.run(threadId);
    await this.client.interrupt(await this.writer(threadId), threadId, run, force);
  }

  startMcpAuth(machine: string, server: string) {
    return this.client.startMcpAuth(machine, server);
  }

  completeMcpAuth(machine: string, server: string, request: string, state: string, code: string) {
    return this.client.completeMcpAuth(machine, server, request, state, code);
  }

  setMcpTool(machine: string, server: string, tool: string, setting: McpToolSetting) {
    return this.client.setMcpTool(machine, server, tool, setting);
  }

  classifyMcpTool(machine: string, server: string, tool: string, risk: McpRisk) {
    return this.client.classifyMcpTool(machine, server, tool, risk);
  }

  revokeMcpRule(machine: string, rule: string) {
    return this.client.revokeMcpRule(machine, rule);
  }

  async approve(threadId: string, itemId: string, decision: ApprovalDecision, options: ApprovalOptions = {}): Promise<void> {
    const item = await this.records.record(threadId, itemId);
    if (!item || item.status !== "waiting" || (item.kind !== "plan_review" && item.kind !== "approval_request")) {
      throw new ProtocolError("unknown_request", "Approval is no longer waiting");
    }

    const run = legacyDelegationRun(item);
    if (run && this.records.timelineVersion) {
      const [approval, parent] = await Promise.all([
        this.records.timelineVersion(threadId, itemId), this.records.timelineVersion(threadId, run),
      ]);
      if (approval && parent && approval.machine === parent.machine && withdrawnDelegation(
        { threadId, item: approval.record, epoch: approval.sourceEpoch, seq: approval.sourceSeq },
        { threadId, item: parent.record, epoch: parent.sourceEpoch, seq: parent.sourceSeq },
      )) {
        throw new ProtocolError("expired", "发起审批的运行已结束，请求已撤回");
      }
    }

    const bound = binding(item);
    if (options.expectedBinding && (bound.request !== options.expectedBinding.request || bound.bind !== options.expectedBinding.bind)) {
      throw new ProtocolError("bind_mismatch", "Approval no longer matches the reviewed request");
    }
    if (item.kind === "plan_review") {
      if (decision !== "approve_once" && decision !== "decline") {
        throw new ProtocolError("choice_not_offered", "Plan decision is not offered");
      }
      const { planHash, modes } = item.data;
      if (typeof planHash !== "string" || planHash.length === 0) throw new ProtocolError("invalid", "Plan has no hash");
      if (options.scope !== undefined && options.scope !== "once") throw new ProtocolError("scope_not_offered", "Plan approvals require once scope");
      const { mode, feedback } = options;
      const writer = await this.writer(threadId);
      if (decision === "approve_once") {
        const selected = normalizePermissionMode(mode);
        if (!selected || !Array.isArray(modes) || !modes.some(candidate => normalizePermissionMode(candidate) === selected)) {
          throw new ProtocolError("choice_not_offered", "Choose a mode offered by the plan");
        }
        await this.client.approve(writer, threadId, { ...bound, planHash }, decision, { mode: selected });
      } else {
        await this.client.approve(writer, threadId, { ...bound, planHash }, decision, feedback === undefined ? {} : { feedback });
      }
      return;
    }

    const action = item.data.action as Record<string, unknown> | undefined;
    const mcp = item.data.type === "tool" && isMcpId(action?.registration) && isMcpRisk(action?.risk);
    const nativeMcpConsent = typeof item.data.tool === "string" && item.data.tool.startsWith("mcp:");
    const { feedback } = options;
    if (feedback !== undefined) {
      const nextTurn = nativeDeclineFeedbackOffered(item);
      if (decision !== "decline" || (!nextTurn && (!mcp || nativeMcpConsent))) {
        throw new ProtocolError("feedback_unsupported", "这个审批无法发送拒绝说明。可以先拒绝，再在会话中发送说明。");
      }
      if (nextTurn && ((options.scope ?? "once") !== "once" || !feedback.trim()
        || new TextEncoder().encode(feedback).byteLength > 4096)) {
        throw new ProtocolError("invalid", "拒绝说明不能为空或超过 4096 字节，且仅可用于这一次拒绝。");
      }
    }

    // A card that names an execution profile is approved once, with exactly the profile the person saw on it; one this client
    // does not know, or a malformed one, is never approved. A decline names none.
    const named = approvalProfileOf(item.data);
    if (decision !== "decline" && decision !== "cancel" && (named || options.profile !== undefined)) {
      if (named?.state !== "bound" || options.profile !== named.profile) {
        throw new ProtocolError("bind_mismatch", "The approval's execution profile is not the one reviewed");
      }
      if (decision !== "approve_once" || (options.scope ?? "once") !== "once") {
        throw new ProtocolError("scope_not_offered", "An execution profile is approved once only");
      }
      await this.client.approve(await this.writer(threadId), threadId, bound, "approve_once", { scope: "once", profile: named.profile });
      return;
    }
    const extendedScope = decision === "approve_machine" ? "machine" :
      decision === "trust_server_readonly" ? "server_readonly" : undefined;
    const scope = options.scope ?? extendedScope ?? (decision === "approve_session" ? "session" : "once");
    if ((extendedScope && scope !== extendedScope) || (!mcp && scope === "server_readonly")) {
      throw new ProtocolError("scope_not_offered", "Extended scope requires a registered MCP tool");
    }
    if (scope === "server_readonly" && action?.risk !== "read") {
      throw new ProtocolError("scope_not_offered", "Server read-only scope requires a read-classified tool");
    }
    const wireDecision = extendedScope && !offered(item.data.choices, decision) ? "approve_once" : decision;
    if (!offered(item.data.choices, wireDecision)) throw new ProtocolError("choice_not_offered", "Approval choice is not offered");
    if (!offered(item.data.scope, scope)) throw new ProtocolError("scope_not_offered", "Approval scope is not offered");
    await this.client.approve(await this.writer(threadId), threadId, bound, wireDecision, { scope, ...(feedback === undefined ? {} : { feedback }) });
  }

  async answer(threadId: string, itemId: string, answer: QuestionAnswer): Promise<void> {
    const item = await this.question(threadId, itemId);
    await this.client.answer(await this.writer(threadId), threadId, item.item, binding(item), answer);
  }

  async declineQuestion(threadId: string, itemId: string): Promise<void> {
    const item = await this.question(threadId, itemId);
    if (item.data.declinable !== true) throw new ProtocolError("invalid_answer", "This question cannot be declined");
    await this.client.declineQuestion(await this.writer(threadId), threadId, item.item, binding(item));
  }

  async resolveSubtaskThread(threadId: string, itemId: string, { hydrate = false } = {}): Promise<string | undefined> {
    const task = await this.records.record(threadId, itemId);
    if (task?.kind !== "task") return;
    const target = await this.verifiedChild(threadId, task, { allowMissingAttempt: true, hydrate }).catch(error => {
      if (!(error instanceof ProtocolError) || error.code !== "revoked_device") throw error;
    });
    if (!target) return;
    const current = await this.records.record(threadId, itemId);
    if (current?.kind === "task" && openableTaskState(current.data.state)
        && current.data.task === task.data.task && current.data.attempt === task.data.attempt
        && current.data.childThread === target.child
        && object(current.data.target).machine === target.writer) return target.child;
  }

  async subtaskActivity(threadId: string, itemId: string) {
    const task = await this.records.record(threadId, itemId);
    if (task?.kind !== "task") return;
    const card = taskItem(task);
    delete card.childThreadId; // Expose only the independently verified child below.
    const child = await this.resolveSubtaskThread(threadId, itemId);
    const activity = child ? await this.source.timeline(child, 30) : [];
    const verifiedChild = child && await this.resolveSubtaskThread(threadId, itemId) === child ? child : undefined;
    if (JSON.stringify(await this.records.record(threadId, itemId)) !== JSON.stringify(task)) return;
    const rows = verifiedChild ? activity.filter(row => row.item.kind !== "brief") : [];
    const latestWork = rows.find(row => row.item.kind === "worklog")?.item;
    const summary = latestWork?.kind === "worklog" ? latestWork.summary : task.data.summary;
    const lastHeartbeat = task.data.lastHeartbeat;
    return {
      card,
      updatedAt: task.ts,
      progress: {
        ...(typeof summary === "string" && summary && { summary }),
        ...(typeof lastHeartbeat === "number" && Number.isFinite(lastHeartbeat) && { lastHeartbeat }),
      },
      ...(verifiedChild && { childThreadId: verifiedChild }),
      activity: rows,
    };
  }

  async subtaskContext(threadId: string, itemId: string) {
    const task = await this.records.record(threadId, itemId);
    if (task?.kind !== "task" || !wireTaskId(task.data.task) || !taskAttempt(task.data.task, task.data.attempt)) return;
    const machine = object(task.data.target).machine;
    if (typeof machine !== "string" || task.data.reason === "target_revoked") return;
    if (this.records.activeMachine) {
      if (!this.records.activeMachine(threadId, machine)) return;
      const sent = contextFromTask(task);
      // A replacement that never left has no context the child received.
      if (neverSent(task)) return;
      if (sent) return sent;
    }
    const child = await this.verifiedChild(threadId, task);
    if (!child || !this.records.initialMessage) return;
    const context = contextFromInitialMessage(await this.records.initialMessage(child.child), threadId);
    if (context && JSON.stringify(await this.records.record(threadId, itemId)) === JSON.stringify(task)) {
      return context;
    }
  }

  async subtaskQuestion(threadId: string, itemId: string): Promise<SubtaskQuestion | undefined> {
    const value = await this.childInteraction(threadId, itemId, "waiting_input", "question");
    if (!value) return;
    const { child, writer, record, attempt } = value;
    const questions = questionOptions(record.data.questions);
    if (!questions) return;
    const { summary } = await this.source.thread(child);
    if (!await this.interactionCurrent(threadId, value, false)) return;
    return { child, attempt, ...binding(record),
      item: { kind: "question", id: record.item, state: "waiting", questions, machine: writer, runtime: summary.location.runtime } };
  }

  async answerSubtaskQuestion(threadId: string, itemId: string, reviewed: SubtaskQuestion, answer: CardQuestionAnswer) {
    const current = await this.childInteraction(threadId, itemId, "waiting_input", "question");
    if (!current || current.child !== reviewed.child || current.attempt !== reviewed.attempt ||
        current.record.item !== reviewed.item.id || current.record.data.request !== reviewed.request ||
        current.record.data.bind !== reviewed.bind) {
      throw new ProtocolError("stale_question", "Subtask question has changed");
    }
    if (!await this.interactionCurrent(threadId, current)) throw new ProtocolError("stale_question", "Subtask question has changed");
    this.requireCommittedInteraction(threadId, current, "stale_question");
    const payload = Object.fromEntries(Object.entries(answer).map(([id, value]) => [id, { ...value, note: null }]));
    await this.client.answer(current.writer, current.child, current.record.item, reviewed, payload, undefined, threadId);
  }

  async subtaskApproval(threadId: string, itemId: string): Promise<SubtaskApproval | undefined> {
    const value = await this.childInteraction(threadId, itemId, "waiting_approval", "approval");
    if (!value || !await this.interactionCurrent(threadId, value, false)) return;
    const { child, writer, record, attempt } = value;
    if (record.kind === "plan_review") {
      const plan = subtaskPlanReview(record);
      if (plan) return { kind: "plan_review", child, machine: writer, attempt, item: record.item, ...binding(record), ...plan };
      return;
    }
    const { action, cwd, reason, scope, choices } = record.data;
    if (!action || typeof action !== "object" || !offered(scope, "once")) return;
    // A child's request that names an execution profile is approved in its own thread, where the card shows the profile; here
    // it can only be declined.
    const approve = offered(choices, "approve_once") && !approvalProfileOf(record.data);
    const decline = offered(choices, "decline");
    if (!approve && !decline) return;
    let fileChange: SubtaskFileChangePreview | undefined;
    if (record.data.type === "file_change") {
      const projected = timelineItem(record);
      if (projected?.kind === "approval" && (projected.diffs?.length || projected.diff)) {
        fileChange = {
          summary: projected.command,
          ...(projected.counts && { counts: projected.counts }),
          ...(projected.diff && { diff: projected.diff }),
          ...(projected.diffs?.length && { diffs: projected.diffs }),
          ...(projected.reason && { reason: projected.reason }),
        };
      }
    }
    const rawPatches = record.data.type === "file_change" && Array.isArray(record.data.changes)
      ? record.data.changes.flatMap((entry) => {
          const patch = entry && typeof entry === "object" ? (entry as Record<string, unknown>).diff : undefined;
          return typeof patch === "string" && patch.trim() ? [patch] : [];
        })
      : [];
    const detail = fileChange && rawPatches.length > 0
      ? [fileChange.summary, typeof cwd === "string" ? cwd : "", ...rawPatches, typeof reason === "string" ? reason : ""].filter(Boolean).join("\n")
      : [typeof cwd === "string" ? cwd : "", JSON.stringify(action, null, 2),
          typeof reason === "string" ? reason : ""].filter(Boolean).join("\n");
    return { kind: "approval_request", child, machine: writer, attempt, item: record.item, ...binding(record), detail, ...(fileChange && { fileChange }), approve, decline };
  }

  async decideSubtaskApproval(threadId: string, itemId: string, reviewed: SubtaskApproval,
    decision: "approve_once" | "decline", options: SubtaskApprovalOptions = {}) {
    const current = await this.childInteraction(threadId, itemId, "waiting_approval", "approval");
    if (!current || current.child !== reviewed.child || current.writer !== reviewed.machine || current.attempt !== reviewed.attempt ||
        current.record.kind !== reviewed.kind || current.record.item !== reviewed.item ||
        current.record.data.request !== reviewed.request || current.record.data.bind !== reviewed.bind ||
        !await this.interactionCurrent(threadId, current)) {
      throw new ProtocolError("unknown_request", "Subtask approval has changed");
    }
    const { record, writer, child } = current;
    if (reviewed.kind === "plan_review") {
      const plan = subtaskPlanReview(record);
      if (!plan || plan.planHash !== reviewed.planHash || plan.markdown !== reviewed.markdown ||
          JSON.stringify(plan.modes) !== JSON.stringify(reviewed.modes)) {
        throw new ProtocolError("unknown_request", "Subtask plan has changed");
      }
      const { mode, feedback } = options;
      if ((decision === "approve_once" && (!mode || !plan.modes.includes(mode) || feedback !== undefined)) ||
          (decision === "decline" && mode !== undefined)) {
        throw new ProtocolError("choice_not_offered", "Choose a mode offered by the plan, or decline with feedback");
      }
      this.requireCommittedInteraction(threadId, current, "unknown_request");
      const bound = { ...binding(record), planHash: plan.planHash };
      const planOptions = mode ? { mode } : feedback === undefined ? {} : { feedback };
      await this.client.approve(writer, child, bound, decision, planOptions);
      return;
    }
    if (!offered(record.data.choices, decision) || !offered(record.data.scope, "once") ||
        options.mode !== undefined || options.feedback !== undefined ||
        (decision === "approve_once" && approvalProfileOf(record.data))) {
      throw new ProtocolError("unknown_request", "Subtask approval has changed");
    }
    this.requireCommittedInteraction(threadId, current, "unknown_request");
    await this.client.approve(writer, child, reviewed, decision, { scope: "once" });
  }

  private async childInteraction(threadId: string, itemId: string, state: "waiting_input" | "waiting_approval",
    pending: "question" | "approval"): Promise<ChildInteraction | undefined> {
    const parent = await this.records.record(threadId, itemId);
    if (parent?.kind !== "task" || parent.data.state !== state || typeof parent.data.attempt !== "string") return;
    const request = object(parent.data.pending)[pending];
    if (typeof request !== "string") return;
    const target = await this.verifiedChild(threadId, parent);
    if (!target) return;
    const record = await this.records.record(target.child, request);
    if (!record || record.item !== request || record.status !== "waiting" ||
        (typeof parent.data.run === "string" && parent.data.run !== record.run)) return;
    if (pending === "question" ? record.kind !== "question" :
        record.kind !== "approval_request" && record.kind !== "plan_review") return;
    return { ...target, parent, record, attempt: parent.data.attempt };
  }

  private interactionMatches(threadId: string, value: ChildInteraction,
    read: (thread: string, item: string) => RecordBody | undefined, requireLive = true) {
    return (!requireLive || (this.connection() === "connected" &&
      (!this.records.threadLive || (this.records.threadLive(threadId) && this.records.threadLive(value.child))))) &&
      JSON.stringify(read(threadId, value.parent.item)) === JSON.stringify(value.parent) &&
      JSON.stringify(read(value.child, value.header.item)) === JSON.stringify(value.header) &&
      JSON.stringify(read(value.child, value.record.item)) === JSON.stringify(value.record);
  }

  private requireCommittedInteraction(threadId: string, value: ChildInteraction, code: string) {
    const read = this.records.committedRecord;
    if (read && !this.interactionMatches(threadId, value, read)) throw new ProtocolError(code, "Subtask interaction has changed");
  }

  private async interactionCurrent(threadId: string, value: ChildInteraction, requireLive = true) {
    const latest = this.records.committedRecord;
    if (latest) return this.interactionMatches(threadId, value, latest, requireLive);
    const records = new Map<string, RecordBody | undefined>();
    for (const [thread, item] of [[value.child, value.header.item], [value.child, value.record.item], [threadId, value.parent.item]] as const) {
      records.set(JSON.stringify([thread, item]), await this.records.record(thread, item));
    }
    return this.interactionMatches(threadId, value, (thread, item) => records.get(JSON.stringify([thread, item])), requireLive);
  }

  async replyToSubtask(threadId: string, subtaskId: string, text: string, attachments: PendingAttachment[] = [], refs?: ReferenceLink[], onPrepared?: AnswerPrepared): Promise<void> {
    requireNoAttachments(attachments);
    // An `answer` command has no refs field (§5.2): refuse rather than drop a reference silently.
    if (refs?.length) throw new ProtocolError("unsupported_op", "References cannot ride a subtask answer");
    const task = await this.records.record(threadId, subtaskId);
    if (task?.kind !== "task" || task.data.state !== "waiting_input") {
      throw new ProtocolError("stale_question", "Subtask has no pending question");
    }
    const itemId = object(task.data.pending).question;
    if (typeof itemId !== "string") throw new ProtocolError("stale_question", "Subtask has no pending question");
    const target = await this.verifiedChild(threadId, task);
    if (!target) throw new ProtocolError("unverified_subtask", "Cannot verify the child thread for this subtask attempt");
    const { child, writer } = target;
    const item = await this.question(child, itemId);
    const questions = item.data.questions;
    const question = Array.isArray(questions) && questions.length === 1 ? object(questions[0]) : {};
    if (question.allowOther !== true || typeof question.id !== "string") {
      throw new ProtocolError("invalid_answer", "Answer using the choices on the question card");
    }
    const interaction = { ...target, parent: task, record: item, attempt: String(task.data.attempt) };
    if (!await this.interactionCurrent(threadId, interaction)) throw new ProtocolError("stale_question", "Subtask question has changed");
    this.requireCommittedInteraction(threadId, interaction, "stale_question");
    await this.client.answer(writer, child, item.item, binding(item), {
      [question.id]: { selected: [], other: text, note: null },
    }, onPrepared, threadId);
  }

  async provideSecret(threadId: string, itemId: string, value: string, delivery: SecretDelivery): Promise<void> {
    const { writer, item } = await this.secret(threadId, itemId, false);
    const { consumer, login } = item.data;
    await this.client.provideSecret(writer, threadId, { ...binding(item), item: item.item, consumer, login }, value, delivery);
  }

  async declineSecret(threadId: string, itemId: string): Promise<void> {
    const { writer, item } = await this.secret(threadId, itemId, false);
    await this.client.resolveSecret(writer, threadId, item.item, binding(item), "decline");
  }

  private childSecret(thread: string, item: string, expected: SecretRequestBinding) {
    const header = this.records.committedRecord?.(thread, "itm_thread");
    if (this.readOnly || this.connection() !== "connected" || !delegatedHeader(header, thread) || header.data.importedFrom !== undefined) {
      throw new ProtocolError("unverified_subtask", "Cannot verify the delegated child for this secret decision");
    }
    const record = this.records.committedRecord?.(thread, item);
    const current = record && waitingSecretBinding(record);
    if (!record || record.item !== item || !current || !sameSecretBinding(current, expected)) {
      throw new ProtocolError("stale_secret", "The secret request has changed");
    }
    const { target, expiresAt, consumer, login } = record.data;
    if (typeof expiresAt !== "number" || Date.now() >= expiresAt) throw new ProtocolError("expired", "Secret deadline has passed");
    if (typeof target !== "string" || !target) throw new ProtocolError("not_target", "Secret has no target");
    this.client.requireChildSecretWriter(thread, target);
    return { target, binding: { ...current, item, consumer, login } };
  }

  canResolveChildSecret(thread: string, item: string, expected: SecretRequestBinding): boolean {
    try {
      this.childSecret(thread, item, expected);
      return true;
    } catch {
      return false;
    }
  }

  async resolveChildSecret(thread: string, item: string, expected: SecretRequestBinding, decision: SecretDecision): Promise<void> {
    // Keep the committed-record check and the signing and sealing in the same turn.
    const { target, binding } = this.childSecret(thread, item, expected);
    if ("decline" in decision) await this.client.resolveSecret(target, thread, item, binding, "decline");
    else await this.client.provideSecret(target, thread, binding, decision.value, decision.delivery);
  }

  async deleteSecret(threadId: string, itemId: string): Promise<void> {
    const { writer, item } = await this.secret(threadId, itemId, true);
    await this.client.resolveSecret(writer, threadId, item.item, binding(item), "delete");
  }

  private async verifiedChild(threadId: string, task: RecordBody, { allowMissingAttempt = false, hydrate = false } = {}) {
    const { childThread: child, task: taskId, attempt } = task.data;
    const expectedMachine = object(task.data.target).machine;
    if (typeof child !== "string" || !child || child === threadId || typeof taskId !== "string" || !taskId ||
        typeof expectedMachine !== "string" || !expectedMachine) return;
    if (!openableTaskState(task.data.state)) return;
    const validAttempt = taskAttempt(taskId, attempt);
    // Early records may omit the attempt on both sides. They can be opened; replies require an exact attempt.
    if (!validAttempt && (!allowMissingAttempt || attempt !== undefined)) return;

    // The parent authored the pointer. Only the child's own authenticated thread record can confirm it.
    const header = await this.records.record(child, "itm_thread") ??
      (hydrate ? await this.records.waitForChildHeader?.(child, expectedMachine) : undefined);
    const parent = object(header?.data.parent);
    if (header?.kind !== "thread" || header.status !== "completed" || parent.thread !== threadId || parent.task !== taskId || parent.attempt !== attempt) {
      return;
    }
    const writer = await this.writer(child);
    if (writer === expectedMachine) return { child, writer, header };
  }

  private async messageWriter(threadId: string) {
    try { return await this.writer(threadId); }
    catch (error) {
      const code = error instanceof ProtocolError
        ? (error.code === "revoked_device" ? "recipient_revoked" : error.code)
        : "not_sent";
      logSendFailure(error instanceof ProtocolError && error.code === "revoked_device"
        ? new ProtocolError(code, error.message)
        : error);
      throw new CommandNotSubmittedError("Could not verify the writer before sending", error, code);
    }
  }

  private async writer(threadId: string): Promise<string> {
    const { summary } = await this.source.thread(threadId);
    if (summary.writerRevoked) throw new ProtocolError("revoked_device", "Thread writer was revoked");
    if (summary.id !== threadId || !summary.location.machineId) throw new ProtocolError("unknown_thread", "Thread writer is unknown");
    return summary.location.machineId;
  }

  private async run(threadId: string): Promise<string> {
    const run = await this.records.activeRun(threadId);
    if (!run) throw new ProtocolError("stale_run", "Thread has no active run");
    return run;
  }

  private async question(threadId: string, itemId: string): Promise<RecordBody> {
    const item = await this.records.record(threadId, itemId);
    if (item?.kind !== "question" || item.status !== "waiting") throw new ProtocolError("stale_question", "Question is no longer waiting");
    return item;
  }

  private async secret(threadId: string, itemId: string, deleting: boolean) {
    const item = await this.records.record(threadId, itemId);
    if (item?.kind !== "secret_request") throw new ProtocolError("stale_secret", "Secret request does not exist");
    const writer = await this.writer(threadId);
    if (delegatedHeader(this.records.committedRecord?.(threadId, "itm_thread"), threadId)) {
      throw new ProtocolError("unsupported_op", "Delegated child secrets require a bound waiting decision");
    }
    if (item.data.target !== writer) throw new ProtocolError("not_target", "Secret request target differs from thread writer");
    if (item.status !== (deleting ? "completed" : "waiting")) {
      throw new ProtocolError("already_resolved", "Secret is no longer actionable");
    }
    const deadline = deleting ? object(item.data.resolution).deleteAt : item.data.expiresAt;
    if (typeof deadline !== "number" || !Number.isSafeInteger(deadline)) throw new ProtocolError("invalid", "Secret has no valid deadline");
    if (Date.now() >= deadline) throw new ProtocolError("expired", "Secret deadline has passed");
    return { writer, item };
  }
}
