import { headerProfileState, IMPLEMENTED_PROFILES, isProfileRuntime, normalizePermissionMode, runtimeProfile, type PermissionMode, type ProfileId } from "@bosun/protocol";
import type { BindInput } from "./adapters/bind.ts";
import type { RememberedApprovalAction } from "./remembered-approval.ts";
import type { ApprovalPolicyRule } from "./approval-policy.ts";
import { resolveSettings, type RunSettings } from "./thread-settings.ts";
import { MODEL_EFFORTS, type ModelEffort, type RuntimeInventory, type RuntimeModel } from "./inventory/types.ts";
import { can, descriptor, isRuntimeId } from "./runtimes/registry.ts";
import { CLAUDE } from "./runtimes/claude.ts";
import { CODEX } from "./runtimes/codex.ts";
import { compareWorkspaces, describeWorkspace, type HandoffWorkspaceMatch } from "./handoff-workspace.ts";
import type { CommandEnvelope } from "@bosun/protocol";
import type { McpManagement } from "./mcp/management.ts";
import { startMcpProxy } from "./mcp/proxy.ts";
import { McpSession } from "./mcp/session.ts";
// One thread on this (writer) machine: its writer, its runtime adapter and the bosund-held queue
// (protocol §5.4). Commands arrive here authenticated, from a client device, and validated (bosund.ts).
//
// Dispatch (#113 items 6–7, #109 review):
// - Preparing a dispatch (opening the adapter) does not lock the item: it stays pending and editable. Right
//   before the durable `running` transition bosund re-checks the drain gate (no run starts before the current
//   relay session's `mailbox_end`), that no run is active, and that the item is still pending.
// - `running` with `data.dispatch = { state: "dispatching", run }` is the durable attempt. Then:
//   - the adapter wrote the delivered `user_message` (`completed`): delivered;
//   - a definitive refusal (`ok: false`): back to `pending` with `dispatch.state = "refused"`; the queue of
//     this thread pauses until an explicit `queue_edit { retry }`;
//   - anything else (no delivered record, a throw, or a restart while `running`): **delivery unknown**,
//     `status: "waiting"` with `dispatch.state = "unknown"`. Never re-sent automatically; the client
//     reconciles with `queue_edit { retry }` (same item id) or `{ cancel }`.
// - `delivery: "new"` while a run is active is rejected `busy`; queuing is explicit (`delivery: "queue"`).
//   A `new` that cannot start yet only because the mailbox is draining or older items wait keeps FIFO order.
import { canonicalBytes, sha256, type BlobReference } from "@bosun/crypto";
import { base32 } from "@bosun/identity";
import { forkSeedText, type ForkSeedContent } from "./thread-fork.ts";
import { ForkSeedState } from "./thread-fork-seed.ts";
import {
  checkSendNotAfterAdmission, formatArtifactReplyPrompt, isSendNotAfterExpired, readMessageVia, readSendNotAfter,
  type ArtifactMessageVia, type FramePayload, type LimitState, type RecordBody, ProtocolError, resultReason,
  userMessageItemId,
} from "@bosun/protocol";
import {
  ARTIFACTS_MCP_NAME, ArtifactError, artifactTools, createArtifactMcpHandler, serveArtifactMcp,
  type ArtifactIpcHandle, type ArtifactService,
} from "./artifacts/index.ts";
import type {
  AdapterConfig, AdapterSink, BosunMode, CommandResult, DeltaFrame, NativeChildBinding, NativeChildSink, RunOutcome, RuntimeAdapter, SessionFailure, StartRunInput, StartRunResult, UserInput,
} from "./adapters/types.ts";
import { defaultNewId, dispatchRefusal, NativeImportUnavailable, NativeSessionMissing, startRefused } from "./adapters/types.ts";
import { type CommandBody, CommandError } from "./commands.ts";
import type { SecretEndpoint, SecretService } from "./secrets/index.ts";
import { serveSecretMcp } from "./secrets/mcp.ts";
import { secretTools, toolResult } from "./secrets/tools.ts";
import { RecallSession, type RecallAccess, type RecallCallBinding, type RecallSessionBinding } from "./recall/session.ts";
import { isRecallTool, recallTools, type RecallGrant } from "./recall/tools.ts";
import { TaskApproval } from "./subtasks/approval.ts";
import { serveTaskMcp, type TaskMcp } from "./subtasks/mcp.ts";
import type { CarriedSelection, TaskDeliverySession } from "./subtasks/journal.ts";
import type { FirstTurn } from "./subtasks/index.ts";
import { carriedContext } from "./subtasks/carry.ts";
import type { SettledEvidence, Submission } from "./submissions.ts";
import { TASK_TOOL_TIMEOUT_SEC, type TaskCaller, type TaskTools, type TaskToolsHost, type TaskResultSchema } from "./subtasks/tools.ts";
import type { CommandDisposition, CommandProgress, DaemonStore, ForkSeedRow, NativeSession, RuntimeHandoff, SessionReplacement, ThreadInfo, WriterPosition } from "./store.ts";
import { RootChangedError } from "./files/descriptor.ts";
import type { DirectoryIdentity } from "./terminal/cwd.ts";
import type { ThreadWriter } from "./writer.ts";
import { ThreadLimit, type LimitClock, type LimitRuntimeState, type TaskStopState } from "./thread-limit.ts";
import type { ProofSystem } from "./process-proof.ts";
import { evaluatePromptCache, sessionContext, type PromptCacheDiagnostics, withinContextBudget } from "./session-context.ts";
import { effectiveMode } from "./adapters/mode.ts";
import type { PreparedAttachments } from "./attachments.ts";
import type { ClaudeNativeFork } from "./adapters/claude/native-fork.ts";
import type { CodexForkRuntime, CodexImportedFork } from "./adapters/codex/reference-fork.ts";
import type { RuntimeBillingAdapterLookup, RuntimeBillingAdmission, RuntimeBillingPreferences } from "./billing/preferences.ts";
import { billingFailure, RuntimeBillingUnavailable, type PriorBillingSession } from "./billing/dispatch.ts";
import { ALL_PROFILES, gateFailure, headerProfile, profileGate, ProfileRefusal, profilesEnforced, type ProfileMachine, type RuntimeChecks } from "./profiles.ts";
import { restrictiveRules } from "./adapters/managed-acp/adapter.ts";
import type { Failure } from "./adapters/types.ts";

/** Opens the runtime adapter for a thread (`openClaudeAdapter` in production, a fake in tests). */
export type AdapterFactory = {
  (thread: ThreadInfo, config: AdapterConfig): Promise<RuntimeAdapter>;
  permissionModeCap?(runtime: string): PermissionMode | undefined;
  creationModeCap?(): BosunMode;
  claudeNativeFork?(): Promise<ClaudeNativeFork | undefined>;
  codexNativeFork?(): Promise<CodexForkRuntime | undefined>;
  /** Publish only when the factory enforces billing on that runtime’s native requests. */
  runtimeBillingState?: RuntimeBillingAdapterLookup;
  /** The machine's Antigravity CLI state, when the factory can run it. */
  agy?: import("./adapters/agy/state.ts").AgyState;
};

export interface ThreadDeps {
  store: DaemonStore;
  secrets: () => SecretService | null;
  artifacts?: ArtifactService;
  artifactIpc?: ArtifactIpcHandle;
  isArchived?: () => boolean | Promise<boolean>;
  taskTools?: TaskTools;
  recall?: RecallAccess;
  mcp?: McpManagement;
  openAdapter: AdapterFactory;
  reserveProject?: () => Disposable | undefined;
  checkProject?: () => Promise<void>;
  /** §5.11: for a thread bound to a worktree, its directory verified now, and a check that it is still there. */
  runtimeRoot?: () => { identity: DirectoryIdentity; unchanged: () => boolean } | undefined;
  billingPreferences?: RuntimeBillingPreferences;
  importContext?: () => string | undefined;
  /** Open a fork's sealed first-turn seed (§*Thread fork*). */
  openForkSeed?: (sealed: string) => ForkSeedContent;
  importNativePending?: () => boolean;
  importedCodexFork?: () => CodexImportedFork | undefined;
  prepareImportedNative?: (message: Pick<UserInput, "item" | "from" | "origin">) => Promise<(() => boolean) | void>;
  models?: () => readonly RuntimeModel[] | undefined;
  runtimeTarget?: (runtime: string) => RuntimeInventory | undefined;
  frame: (thread: string, body: FramePayload) => void;
  nativeChild?: (binding: NativeChildBinding, writer: ThreadWriter) => NativeChildSink | undefined;
  log: (line: string) => void;
  now: () => number;
  /** False while the mailbox is being drained after a (re)connect: no run starts before `mailbox_end` (§9, §8.1a). */
  canWrite?: () => boolean;
  canDispatch: () => boolean;
  canDispatchTaskInput?: (attempt: string) => boolean;
  taskResultSchema?: () => TaskResultSchema | undefined;
  taskResultId?: (attempt: string) => string | undefined;
  heartbeatMs: number;
  defaultAutoResume?: (child: boolean) => boolean;
  limitClock?: LimitClock;
  quota?: AdapterSink["quota"];
  claudeUsageAccount?: AdapterSink["claudeUsageAccount"];
  prepareInput?: (input: UserInput) => Promise<PreparedAttachments | undefined>;
  uploadAttachment?: (bytes: Uint8Array) => Promise<BlobReference>;
  activeAttachmentSender?: (device: string) => boolean;
  canResumeTask?(attempt: string, pauseId: string): boolean;
  taskPaused?(run: string, limit: LimitState): void;
  /** The stop proof of a cancelled paused attempt (§5.7), for the child thread of a subtask. */
  taskStop?: TaskStopState;
  /** The carried first turn of a subtask child thread (§8.1). */
  carried?: CarriedTurns;
  processProof?: ProofSystem;
  taskRun?(run: string, runtimeGen: string, outcome: RunOutcome | "continued"): void;
  taskRecord?(body: RecordBody, runtimeGen: string): void;
  workspaceRun?(): void;
  workspaceBlocked?(): boolean;
  scratchAvailable?(checkBudget: boolean): boolean;
  approvalRules?(generation: string): readonly ApprovalPolicyRule[];
  approvalProjectRoot?: AdapterConfig["approvalProjectRoot"];
  projectReadRoot?: AdapterConfig["projectReadRoot"];
  rememberApproval?(authorization: CommandEnvelope, binding: BindInput & { verifiedCommand?: true }, session: string): string | undefined;
  matchesRememberedApproval?(candidate: RememberedApprovalAction, session: string, generation: string): boolean;
  expireApprovalSession?(session: string | null, generation: string): void;
  taskAnswered?(run: string, runtimeGen: string, request: string, item: string): void;
  /** The native execution profiles this machine executes, fixed at startup (§11.5). */
  profiles?: ProfileMachine;
  /**
   * Why the Antigravity CLI cannot run on this machine now: not installed, an outdated, unparsable or quarantined reported version,
   * or signed out (§10.5). Undefined when it can.
   */
  agyUnavailable?(): Failure | undefined;
}

const AGY_MISSING: Failure = { class: "runtime_unavailable", retryable: false, message: "Antigravity is unavailable on this machine" };
const AGY_RULES: Failure = { class: "permission_error", retryable: false, message: "Antigravity cannot enforce Bosun approval rules" };

/** How a command was applied; becomes the sealed `command_result` (§5.5). Rejections throw CommandError. */
export type ApplyResult =
  | { outcome: "accepted"; disposition: "queued" | "dispatched" | "applied"; item?: string; run?: string; thread?: string }
  | { outcome: "indeterminate"; reason: "delivery_unknown"; item?: string; run?: string; thread?: string };

export interface CommandContext {
  id: string;
  /** Authenticated sender (a client device). */
  from: string;
  /** This machine. */
  to: string;
  authorization?: CommandEnvelope;
  persist(progress: CommandProgress): void;
  reauthorize?(): void;
}

const PENDING_KINDS = ["approval_request", "question", "plan_review"] as const;
const LIVE_RUN: ReadonlySet<string> = new Set(["pending", "running", "waiting"]);
/** How long a stop waits for a run it interrupted before it releases the runtime. */
const STOP_WAIT = 15_000;
/** Queued task results joined to one parent turn, at most this many and this much text. */
const RESULT_BATCH_MAX = 8;
const RESULT_BATCH_BYTES = 512 * 1024;
const hasPriorTurnActivity = (session: NativeSession | null | undefined): boolean =>
  Boolean(session && (session.turns > 0 || session.lastSuccessAt !== undefined));

type Handoff = Extract<CommandProgress, { kind: "handoff" }>;
type HandoffReceipt = {
  epoch: number;
  position: WriterPosition;
  workspace: HandoffWorkspaceMatch;
  method: "native" | "tagged_prefix";
};

type DispatchState = "dispatching" | "refused" | "unknown";
const dispatchState = (b: RecordBody): DispatchState | undefined =>
  (b.data.dispatch as { state?: DispatchState } | undefined)?.state;

/** What a subtask's launch or follow-up start came to. `unconfirmed`: a carried turn whose delivery is unknown. */
export type TaskStart = { run: string; runtimeGen: string; outcome: RunOutcome } |
  { refused: true; failedStart?: true; gated?: true; settle?: () => void } | { deferred: true } | { unconfirmed: true } | null;

/** The journal's side of a carried first turn (§8.1). Every method is synchronous. */
export interface CarriedTurns {
  pending(): (CarriedSelection & { attempt: string }) | null;
  /** The acceptance record is being committed. */
  accept(attempt: string): void;
  refuse(attempt: string, run: string): void;
  unconfirmed(attempt: string, run: string): void;
}

export class ThreadRuntime {
  private adapter: RuntimeAdapter | null = null;

  get portLaunch() { return this.adapter?.portLaunch; }
  private opening: Promise<RuntimeAdapter> | null = null;
  private closingIdleAdapter = false;
  /** Releases an adapter that declares `idleReleaseMs` once it has been without work that long. */
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** A native process still exiting; the same conversation is not reopened before it has. */
  private nativeClosing: Promise<void> | undefined;
  private secretMcp: ReturnType<typeof serveSecretMcp> | undefined;
  private artifactMcp: ReturnType<typeof serveArtifactMcp> | undefined;
  private artifactSessionToken: { token: string; revoke: () => void } | undefined;
  private retiredSecretMcp: { endpoint: ReturnType<typeof serveSecretMcp>; expires: ReturnType<typeof setTimeout> } | undefined;
  private recall: RecallSession | undefined;
  private taskEndpoint: { refresh(): void; close(): void | Promise<void> } | undefined;
  private taskSession: { run: string; native: string; mode: BosunMode; cancel: AbortController; call: TaskMcp["call"] } | undefined;
  private mcpSession: McpSession | undefined;
  private mcpProxies: ReturnType<typeof startMcpProxy>[] = [];
  private readonly taskApproval: TaskApproval;
  private readonly stopInterrupts = new Set<string>();
  private readonly interruptedRecallRuns = new Set<string>();
  private secretSession: { nativeId: string; endpoint: SecretEndpoint } | undefined;
  /** Item in its durable `running` transition / handoff: immutable (`already_dispatched`). */
  private locked: string | null = null;
  private fetchingQueued = false;
  /** True while `dispatchNext` is preparing/opening/dispatching the head queued item. */
  private dispatchingQueue = false;
  /** Coalesced follow-up `dispatchNext(reopen)` requested while `dispatchingQueue` was active. */
  private redispatchNext: boolean | null = null;
  /** `run item` pairs whose automatic result steer the runtime definitely refused; they wait for the turn to end. */
  private readonly resultSteerRefused = new Set<string>();
  /** Results queued behind a reply, by run: the run's end settles any claim their answer did not. */
  private readonly queuedResults = new Map<string, { gen: string; items: string[] }>();
  private starting: Promise<StartRunResult> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private folderRetry: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private outputRevoked = false;
  readonly sink: AdapterSink;
  private readonly limit: ThreadLimit;
  private readonly doneByRun = new Map<string, Promise<RunOutcome>>();
  private readonly attachmentInputs = new Set<PreparedAttachments>();
  private replacement: SessionReplacement | undefined;
  private binding: NativeSession | undefined;
  private readonly billingAdapters = new WeakMap<RuntimeAdapter, { admission: RuntimeBillingAdmission; closing?: Promise<void> }>();
  private readonly closingAdapters = new WeakMap<RuntimeAdapter, Promise<void>>();
  private readonly acceptedContext = new Set<string>();
  private runtimeEpochValue: number;
  private taggedHandoff: { run: string; receipt: HandoffReceipt } | undefined;
  private readonly forkSeed: ForkSeedState;

  constructor(
    readonly info: ThreadInfo,
    readonly writer: ThreadWriter,
    private readonly deps: ThreadDeps,
  ) {
    const savedEpoch = deps.store.item(info.thread, "itm_thread")?.data.runtimeEpoch;
    this.runtimeEpochValue = typeof savedEpoch === "number" && Number.isSafeInteger(savedEpoch) && savedEpoch >= 0 ? savedEpoch : 0;
    this.taskApproval = new TaskApproval(writer, deps.now, () => this.runtimeEpoch);
    this.forkSeed = new ForkSeedState({
      thread: info.thread, store: deps.store, writer, now: deps.now, log: deps.log,
      clearUncertainSession: () => this.clearUncertainSession(),
      commitSwitch: () => {
        const handoff = deps.store.runtimeHandoff(info.thread);
        if (handoff?.seedReceipt) this.commitHandoff({ epoch: handoff.epoch, ...handoff.seedReceipt, method: "tagged_prefix" });
      },
    });
    this.limit = new ThreadLimit({
      info, writer, store: deps.store, canDispatch: deps.canDispatch, log: deps.log,
      ...(deps.processProof && { proof: deps.processProof }),
      ...(deps.taskStop && { stop: {
        ...deps.taskStop,
        activeRun: () => this.adapter?.activeRunId ?? null,
        interrupt: (run: string) => this.interruptStopped(run),
        halt: () => this.haltStopped(),
        finalize: (attempt: string) => this.finalizeStop(attempt),
      } }),
      busy: () => this.locked !== null || !!this.opening || !!this.starting || this.activeRun !== null,
      ended: () => queueMicrotask(() => this.wake()),
      firstTurn: (row, evidence) => this.reconcileFirstTurn(row, evidence),
      ...(deps.defaultAutoResume && { defaultAutoResume: deps.defaultAutoResume }),
      ...(deps.canResumeTask && { canResumeTask: deps.canResumeTask }),
      ...(deps.taskPaused && { taskPaused: deps.taskPaused }),
      attempt: () => {
        const parent = deps.store.item(info.thread, "itm_thread")?.data.parent as { attempt?: unknown } | undefined;
        return typeof parent?.attempt === "string" ? parent.attempt : undefined;
      },
      clock: deps.limitClock ?? {
        now: deps.now, random: Math.random,
        setTimer(delay, tick) {
          const timer = setTimeout(tick, delay);
          return () => clearTimeout(timer);
        },
      },
      open: (saved) => this.ensureAdapter(saved),
      settings: () => this.runSettings(),
      start: (adapter, input) => this.startRun(adapter, input),
      track: (adapter, result, run) => {
        this.deps.taskRun?.(run, adapter.runtimeGen, "continued");
        this.track(adapter, result.done);
      },
    });
    this.sink = {
      nativeChild: binding => {
        const valid = () => !this.outputRevoked && !this.closed && this.deps.canWrite?.() !== false &&
          this.adapter?.runtime === CODEX.id && this.adapter.runtimeGen === binding.generation &&
          this.binding?.native === binding.parentSession;
        if (!valid()) return;
        const child = this.deps.nativeChild?.(binding, this.writer);
        if (!child) return;
        return {
          thread: child.thread,
          record: body => { if (valid()) child.record(body); },
          frame: frame => { if (valid()) child.frame(frame); },
        };
      },
      subagentRecord: (session, child) => {
        const { store } = this.deps;
        const matches = (body: RecordBody) => body.kind === "subagent" &&
          body.native?.provider === CODEX.id && body.native.thread === session &&
          body.data.origin === "native" && body.data.nativeChild === child;
        const current = store.item(this.thread, "codex:child:" + child);
        if (current && matches(current)) return current;
        return store.items(this.thread, "subagent").findLast(body => matches(body) &&
          body.item.startsWith("codex:") && !body.item.startsWith("codex:child:") &&
          body.data.tool === "spawnAgent" && body.data.parent === session &&
          (body.data.nativeChildren === undefined ||
            (Array.isArray(body.data.nativeChildren) && body.data.nativeChildren.length === 1 && body.data.nativeChildren[0] === child)));
      },
      approvalWaiting: (item, bind) => {
        const stored = this.deps.store.item(this.thread, item);
        return stored?.kind === "approval_request" && stored.status === "waiting" && stored.data.bind === bind;
      },
      childProgress: event => {
        if (this.outputRevoked || this.deps.canWrite?.() === false || this.adapter?.runtimeGen !== event.generation) return;
        this.writer.progress?.observe(event);
      },
      ...(deps.quota && { quota: deps.quota }),
      ...(deps.claudeUsageAccount && { claudeUsageAccount: deps.claudeUsageAccount }),
      record: (body, nativeEnd) => {
        if (this.outputRevoked || this.deps.canWrite?.() === false) return;
        if (body.kind === "run") {
          const route = this.adapter?.route ?? { provider: this.info.runtime, model: this.info.model, mode: effectiveMode(this.info.mode, "auto") };
          const generation = this.adapter?.runtimeGen;
          const record = deps.workspaceRun && generation ? { ...body, data: { ...body.data, runtimeGen: generation } } : body;
          const binding = this.binding;
          if (body.status === "completed" && binding && this.acceptedContext.has(body.item) && !this.replacement) {
            this.writer.atomic(() => {
              this.limit.recordRun(record, route, nativeEnd);
              const { rejected: _rejected, ...confirmed } = binding;
              const now = this.deps.now();
              this.binding = {
                ...confirmed, model: this.adapter?.route?.model ?? binding.model, position: this.writer.position(),
                turns: binding.turns + 1, lastSuccessAt: now, lastActiveAt: now,
                nearLimit: this.adapter?.rolloverReason?.(binding.turns + 1) === "session_size",
              };
              this.saveBinding(this.binding);
            }, true);
          } else this.limit.recordRun(record, route, nativeEnd);
          if (!LIVE_RUN.has(body.status)) this.acceptedContext.delete(body.item);
          deps.workspaceRun?.();
        } else {
          const previous = body.kind === "user_message" && body.status === "completed"
            ? this.deps.store.item(this.thread, body.item) : null;
          if (previous && !Object.hasOwn(body.data, "via") && Object.hasOwn(previous.data, "via")) {
            const via = readMessageVia(previous.data.via);
            if (via) body = { ...body, data: { ...body.data, via } };
          }
          const gen = previous?.data.taskResultRuntimeGen;
          const run = body.run;
          const delivered = run && previous && run === (previous.data.dispatch as { run?: string } | undefined)?.run;
          const tagged = body.kind === "user_message" && body.status === "completed" && this.taggedHandoff?.run === run
            ? this.taggedHandoff : undefined;
          const seeded = !!run && body.kind === "user_message" && body.status === "completed" && this.forkSeed.matches(body.item, run);
          if (run && (delivered || tagged || seeded) && this.adapter?.runtime !== CLAUDE.id) {
            this.acceptedContext.add(run);
            const handoff = tagged?.receipt;
            // A fork seed's receipt here is the recorded message itself, so one transaction holds both.
            if (seeded) this.forkSeed.consume(body.item, run, () => {
              if (this.replacement) this.commitReplacement(body);
              else this.writer.write(body);
            });
            else if (handoff) this.commitHandoff(handoff, () => {
              if (this.replacement) this.commitReplacement(body);
              else this.writer.write(body);
            });
            else if (this.replacement) this.commitReplacement(body);
            else if (typeof gen === "string" && this.adapter?.runtimeGen === gen) {
              this.writer.atomic(() => {
                this.writer.write(body);
                this.recordTaskResultReceipt(gen, body.item, run);
              });
            } else this.writer.write(body);
          } else if (!this.acceptFirstTurn(body)) this.writer.write(body);
        }
        if (this.adapter) this.deps.taskRecord?.(body, this.adapter.runtimeGen);
      },
      nativeMessageAccepted: (run, item) => {
        if (this.outputRevoked || this.deps.canWrite?.() === false) return;
        const adapter = this.adapter;
        if (adapter?.runtime !== CLAUDE.id || adapter.activeRunId !== run) return;
        this.acceptedContext.add(run);
        const handoff = this.taggedHandoff?.run === run ? this.taggedHandoff.receipt : undefined;
        // The message was recorded just before this call: the seed transaction verifies it.
        if (this.forkSeed.matches(item, run)) this.forkSeed.consume(item, run, () => this.commitReplacement());
        else if (handoff) this.commitHandoff(handoff, () => this.commitReplacement());
        else if (this.replacement) this.commitReplacement();
        this.writer.atomic(() => this.recordTaskResultReceipt(adapter.runtimeGen, item, run));
      },
      awaitingBackground: () => {
        if (!this.closed) void this.dispatchNext();
      },
      frame: (f: DeltaFrame) => {
        if (!this.outputRevoked) this.deps.frame(this.info.thread, { ...f });
      },
    };
  }

  get thread(): string {
    return this.info.thread;
  }

  get runtimeEpoch(): number { return this.runtimeEpochValue; }

  get activeRun(): string | null {
    return this.adapter?.activeRunId ?? null;
  }

  get effectiveMode(): string {
    return this.adapter?.route?.mode ?? this.info.mode;
  }

  /** For tests: the open adapter, if any. */
  get currentAdapter(): RuntimeAdapter | null {
    return this.adapter;
  }

  /** Strictly local, telemetry-free prompt cache warm/cold diagnostics for this thread's native session. */
  promptCacheDiagnostics(runtime = this.info.runtime): PromptCacheDiagnostics {
    const session = runtime === this.info.runtime && this.binding
      ? this.binding
      : this.deps.store.nativeSession(this.thread, runtime);
    const cursorUnverifiable = Boolean(session?.position && !this.writer.verifies(session.position));
    const replacement = this.replacement ?? this.deps.store.sessionReplacement(this.thread);
    const replaced = Boolean(replacement && replacement.runtime === runtime);
    return evaluatePromptCache(runtime, session, this.deps.now(), {
      reusedSession: Boolean(session?.initialized && hasPriorTurnActivity(session) && !replaced),
      replaced,
      cursorUnverifiable,
    });
  }

  /**
   * After a bosund restart: legacy live runs without progress are cancelled; queue items caught in their handoff
   * (`running`) become delivery-unknown (never re-sent automatically); threads with waiting cards open their
   * adapter right away, which re-writes those cards as cancelled under the new `runtimeGen`.
   */
  async recover(interrupted = false): Promise<void> {
    const { store, now } = this.deps;
    await this.limit.recover();
    // An acceptance record without its notice is completed from the stored claim.
    const carried = this.deps.carried?.pending();
    const accepted = carried && store.item(this.thread, `itm:${carried.claim}`);
    if (accepted) this.acceptFirstTurn(accepted);
    else if (carried) await this.recoverFirstReceipt(carried);
    const live = store.items(this.thread, "run").filter((r) => LIVE_RUN.has(r.status) && r.item !== this.limit.handoffRun);
    for (const run of live) {
      this.writer.write({ ...run, ts: now(), status: "cancelled", data: { ...run.data, endedAt: now(), reason: "server_restarted" } });
    }
    if (interrupted || live.length > 0) {
      this.writer.write({
        item: defaultNewId("ntc"), kind: "notice", ts: now(), status: "completed",
        data: { level: "info", code: "server_restarted", text: interrupted ? "bosund restarted; the run was interrupted." : "bosund restarted; the run was cancelled." },
      });
    }
    await this.recoverForkSeed();
    const replacement = store.sessionReplacement(this.thread);
    const retry = replacement?.turn;
    if (retry) {
      const message = store.item(this.thread, retry.item);
      if (message?.status === "running" && !retry.attempted) {
        // The earlier provider definitively rejected the turn, and no retry
        // intent reached the native boundary. Requeue it with its original run ID.
        this.writer.write({ ...message, status: "pending", ts: now() });
      } else {
        if (message?.status === "running" && replacement.native) await this.reconcileReplacement(replacement, message);
        store.durable(() => store.setSessionReplacement(this.thread, null));
      }
    }
    for (const c of store.pendingThreadCommands(this.thread)) {
      if (c.progress.kind !== "handoff") continue;
      const persist = (progress: CommandProgress) => store.recordProgress(c.sender, c.id, c.digest, this.thread, progress, now());
      if (replacement?.manual?.sender === c.sender && replacement.manual.id === c.id &&
          replacement.generation === c.progress.restart) {
        try { await this.restartSession({ id: c.id, from: c.sender, persist }, replacement); }
        catch {
          if (store.pendingCommand(c.sender, c.id)?.progress.kind !== "final") {
            store.durable(() => {
              store.setSessionReplacement(this.thread, null);
              persist({ kind: "final", result: unknownDisposition({}) });
            });
          }
        }
        continue;
      }
      const result = this.recoverHandoff(c.progress);
      const taskReferences = result.outcome === "accepted" ? c.progress.taskReferences : undefined;
      persist({ kind: "final", result, ...(taskReferences && { taskReferences }) });
    }
    for (const m of store.items(this.thread, "user_message", "running")) this.markUnknown(m);
    if (!this.limit.held && !store.sessionReplacement(this.thread) &&
        PENDING_KINDS.some(k => store.items(this.thread, k, "waiting").length > 0)) {
      try { await this.ensureAdapter(); }
      catch (error) { if (!(error instanceof NativeSessionMissing)) throw error; }
    }
  }

  /**
   * Cancel what the missing worktree leaves behind, in the limit owner's queue. `also` runs in the same transaction.
   * This stops no process, so no submitted turn is settled by it.
   */
  settleMissingWorktree(also?: () => void): Promise<void> {
    return this.limit.settleMissingWorktree(() => this.writer.atomic(() => {
      this.settleMissingWorktreeRecords();
      also?.();
    }, true));
  }

  private settleMissingWorktreeRecords(): void {
    const { store, now } = this.deps;
    if (!store.log.head(this.thread)) {
      store.setSessionReplacement(this.thread, null);
      store.setLimitRuntime(this.thread, null);
      return;
    }
    if (store.item(this.thread, "itm_worktree_missing")) return;
    this.writer.atomic(() => {
      for (const run of store.items(this.thread, "run").filter(item => LIVE_RUN.has(item.status))) {
        this.writer.write({ ...run, ts: now(), status: "cancelled",
          data: { ...run.data, endedAt: now(), reason: "worktree_missing" } });
      }
      for (const kind of [...PENDING_KINDS, "limit", "secret_request"] as const) {
        for (const item of store.items(this.thread, kind, "waiting")) {
          this.writer.write({ ...item, ts: now(), status: "cancelled",
            data: { ...item.data, reason: "worktree_missing" } });
        }
      }
      for (const command of store.pendingThreadCommands(this.thread)) {
        if (command.progress.kind !== "handoff") continue;
        const result = this.recoverHandoff(command.progress);
        const taskReferences = result.outcome === "accepted" ? command.progress.taskReferences : undefined;
        store.recordProgress(command.sender, command.id, command.digest, this.thread,
          { kind: "final", result, ...(taskReferences && { taskReferences }) }, now());
      }
      for (const message of store.items(this.thread, "user_message", "running")) this.markUnknown(message);
      for (const message of store.items(this.thread, "user_message", "pending")) {
        this.writer.write({ ...message, ts: now(), status: "cancelled" });
      }
      store.setSessionReplacement(this.thread, null);
      store.setLimitRuntime(this.thread, null);
      this.writer.write({
        item: "itm_worktree_missing", kind: "notice", ts: now(), status: "completed",
        data: { level: "error", code: "worktree_missing", text: "The isolated worktree is missing." },
      });
    });
  }

  wake(): void {
    this.expirePending();
    this.limit.arm();
    this.limit.checkStop();
    void this.dispatchNext();
  }

  private expirePending(): void {
    if (this.closed || this.deps.canWrite?.() === false) return;
    const now = this.deps.now();
    for (const body of this.pendingQueue()) {
      if (body.item === this.locked || body.data.taskFollowUp === true || dispatchState(body) === "refused") continue;
      if (isSendNotAfterExpired(readSendNotAfter(body.data), now)) this.expireQueued(body);
    }
  }

  private expireQueued(body: RecordBody, commit?: () => void): void {
    const now = this.deps.now();
    this.writer.atomic(() => {
      if (this.deps.store.sessionReplacement(this.thread)?.turn?.item === body.item) {
        this.deps.store.setSessionReplacement(this.thread, null);
      }
      this.writer.write({ ...body, ts: now, status: "cancelled", data: { ...body.data, reason: "expired" } }, commit);
    }, true);
  }

  /** Store the handoff with its delivery claim before the native dispatcher can see it. */
  queueTaskResult(
    input: UserInput, runtimeGen: string, attempt: string, claim: () => boolean, session?: TaskDeliverySession,
  ): boolean {
    if (this.closed || this.deps.store.sessionReplacement(this.thread) ||
        this.adapter?.runtimeGen !== runtimeGen || this.adapter.isClosed ||
        (session && !Bun.deepEquals(session, this.taskDeliverySession()))) return false;
    const queued = this.writer.atomic(() => {
      if (!claim()) return false;
      const body = this.pendingBody(input, "queue", this.nextPosition());
      const pending = { ...body, data: { ...body.data, taskResultRuntimeGen: runtimeGen, taskResultAttempt: attempt } };
      this.checkMessageSize(pending);
      this.writer.write(pending);
      return true;
    });
    if (queued) this.wake();
    return queued;
  }

  /** Reopen only the original native session for a result still unclaimed after a restart. */
  async resumeTaskResultSession(session: TaskDeliverySession): Promise<string | false | undefined> {
    const { store } = this.deps;
    const matches = () => {
      const binding = store.nativeSession(this.thread, this.info.runtime);
      return !this.closed && this.runtimeEpoch === session.runtimeEpoch && !store.sessionReplacement(this.thread) &&
        binding?.initialized && binding.native === session.native && binding.account === session.account && binding.state === session.state;
    };
    if (!matches()) return undefined;
    if (!this.deps.canDispatch() || this.limit.held) return false;
    let adapter: RuntimeAdapter;
    try { adapter = await this.ensureAdapter(); }
    catch (error) {
      if (error instanceof NativeSessionMissing) return undefined;
      // The gate refused this thread: the result stays with its task until the thread may run again.
      if (error instanceof ProfileRefusal) return false;
      throw error;
    }
    if (!this.deps.canDispatch()) return false;
    if (this.adapter === adapter && !adapter.isClosed && matches() && Bun.deepEquals(session, this.taskDeliverySession())) {
      return adapter.runtimeGen;
    }
    return undefined;
  }

  /**
   * Open the thread's current native session for a result whose spawning session is gone. `false` means the
   * thread cannot take a turn now (a replacement is pending, dispatch is held, or the session cannot open).
   */
  async openTaskResultSession(): Promise<{ runtimeGen: string; session: TaskDeliverySession | undefined } | false> {
    const ready = () => !this.closed && !this.deps.store.sessionReplacement(this.thread) &&
      this.deps.canDispatch() && !this.limit.held;
    if (!ready()) return false;
    let adapter: RuntimeAdapter;
    try { adapter = await this.ensureAdapter(); } catch { return false; }
    if (!ready() || this.adapter !== adapter || adapter.isClosed) return false;
    return { runtimeGen: adapter.runtimeGen, session: this.taskDeliverySession() };
  }

  private taskDeliverySession(): TaskDeliverySession | undefined {
    const binding = this.binding;
    if (!binding || this.adapter?.nativeThreadId !== binding.native) return undefined;
    return { native: binding.native, runtimeEpoch: this.runtimeEpoch, account: binding.account, state: binding.state };
  }

  private recordTaskResultReceipt(gen: string, item: string, run: string): void {
    const attempt = this.deps.taskTools?.nativeReceipt(this.thread, gen, item, "delivered");
    if (!attempt) return;
    this.writeTaskReceipt(attempt, run);
  }

  private writeTaskReceipt(attempt: string, run: string): void {
    const task = this.deps.taskResultId?.(attempt);
    this.writer.write({
      item: `ntc_task_result_${attempt}`, kind: "notice", run, ts: this.deps.now(), status: "completed",
      data: { level: "info", code: "task_result_delivered", attempt,
        ...(task ? { task } : { text: "The task result reached the parent agent." }) },
    });
  }

  /**
   * A subtask uses the same adapter and native acceptance records as client turns. With `launch`, a subtask's initial
   * launch in a worktree: `prepare` runs after the runtime session is prepared, and `deferred` reports that the session
   * was replaced meanwhile, with nothing handed off.
   */
  async startTask(
    input: UserInput, begin: (run: string, gen: string, first?: FirstTurn) => boolean,
    started: (run: string, runtimeGen: string) => void,
    delivery: "new" | "queue" = "new", canDispatch?: () => boolean, launch?: { prepare?: () => Promise<void> },
    carries?: boolean,
  ): Promise<TaskStart> {
    if (this.deps.store.sessionReplacement(this.thread)) return null;
    let adapter: RuntimeAdapter;
    try { adapter = await this.ensureAdapter(); } catch (error) {
      if (error instanceof CommandError && !(error instanceof ProfileRefusal) && (error.code === "not_readable" || error.code === "busy")) throw error;
      // A tree that changed while the session was prepared stops the open (§5.11). The launch's final check then names
      // what happened to it (§8.4.1), and throws; nothing was handed off.
      if (!(error instanceof ProfileRefusal) && launch?.prepare) await launch.prepare();
      // The profile gate refused before any handoff: a definite refusal, never a failed start.
      return { refused: true, ...(error instanceof ProfileRefusal && { gated: true as const }) };
    }
    if (launch) {
      // A throw reaches the launch before anything is locked or handed off. Nothing is awaited from here to `begin`.
      if (launch.prepare) await launch.prepare();
      if (this.deps.store.sessionReplacement(this.thread) || this.adapter !== adapter || adapter.isClosed) {
        return { deferred: true };
      }
    }
    const run = defaultNewId("run");
    const first = carries ? this.firstTurnClaim(adapter, run) : undefined;
    if (this.closed || this.locked !== null || adapter.activeRunId !== null || !this.deps.canDispatch() ||
        !begin(run, adapter.runtimeGen, first)) return null;
    this.locked = input.item;
    const carried = first && this.deps.carried?.pending();
    const turn = carried && this.limit.trackFirstTurn(run, first.boot!);
    try {
      const settings = this.runSettings();
      const open = this.followUpGate();
      const startedRun = await this.startRun(adapter, {
        run, trigger: delivery === "queue" ? "queue" : "user", delivery, message: input, ...(settings && { settings }),
        ...(canDispatch && { canDispatch }),
        // The stored block is submitted as data before the task text, and only a native receipt proves delivery.
        ...(carried && turn && {
          requireNativeReceipt: true, submission: { receiving: turn.receiving }, ...(open && { canDispatch: open }),
          ...(carried.delivered && { recoveredContext: carriedContext(carried.delivered) }),
        }),
      });
      turn?.returned();
      if (carried && turn) return await this.finishFirstTurn(adapter, input, run, carried, startedRun, turn, started);
      if (!startedRun.ok) {
        const current = this.deps.store.item(this.thread, input.item);
        if (startedRun.failure?.class === "transport_error") {
          if (current?.status === "running") this.markUnknown(current, run);
          return null;
        }
        if (current?.status === "running") {
          this.writer.write({ ...current, ts: this.deps.now(), status: "cancelled" });
        }
        const failure = startedRun.failure?.class;
        // A gate refusal at the final submission is definite: nothing reached the runtime.
        if (gateFailure(startedRun.failure)) return { refused: true, gated: true };
        return { refused: true,
          ...((failure === "provider_error" || failure === "runtime_unavailable") && { failedStart: true }) };
      }
      started(run, adapter.runtimeGen);
      this.track(adapter, startedRun.done, [input.item]);
      this.locked = null;
      return { run, runtimeGen: adapter.runtimeGen, outcome: await startedRun.done };
    } catch {
      const current = this.deps.store.item(this.thread, input.item);
      if (current?.status === "running") this.markUnknown(current, run);
      // A carried turn is judged by its own row once nothing is in flight.
      if (turn) await this.unconfirmedFirstTurn(adapter, input, run, turn).catch(() => {});
      return null; // Native handoff may have started. The claim stays fenced.
    } finally {
      if (this.locked === input.item) this.locked = null;
      this.wake();
    }
  }

  private firstTurnNotice(selection: Omit<CarriedSelection, "claim" | "message">, attempt: string): RecordBody {
    const { run, fromAttempt, excerpt, bytes, entries, dropped, delivered } = selection;
    return {
      item: `ntc_task_handoff_${attempt}`, kind: "notice", run, ts: this.deps.now(), status: "completed",
      data: { code: "task_handoff", level: "info", text: "Context from an earlier attempt of this task was handed to this one.",
        fromAttempt, excerpt, bytes, entries, dropped, delivered },
    };
  }

  /** The budget and record-size checks of a carried block, for the runtime that is about to receive it. */
  private firstTurnClaim(adapter: RuntimeAdapter, run: string): FirstTurn {
    // The longest values the stored fields can hold stand in for the ones the claim reads.
    const longest = "x".repeat(128);
    return {
      run, boot: this.limit.bootId(),
      fits: (delivered, dropped, entries) => withinContextBudget(adapter, carriedContext(delivered)) &&
        this.writer.measure(this.firstTurnNotice({ run, fromAttempt: longest, excerpt: longest, bytes: delivered.length * 3,
          entries, dropped, delivered }, longest), true) <= this.writer.maxBytes,
    };
  }

  /**
   * The acceptance record of a carried first turn commits with its notice and settles what the row was kept for
   * (§8.1). False for any other record.
   */
  private acceptFirstTurn(body: RecordBody): boolean {
    if (body.kind !== "user_message" || body.status !== "completed") return false;
    const carried = this.deps.carried?.pending();
    if (!carried || body.item !== `itm:${carried.claim}` || body.run !== carried.run) return false;
    const { submissions } = this.deps.store;
    // A start already judged unknown reports no run for this turn: the receipt publishes, and the row stays open until
    // the receiving process is proven gone, which is what ends the attempt.
    const lost = submissions.get(carried.run)?.delivery === "unknown";
    this.writer.atomic(() => {
      this.writer.write(body);
      this.writer.write(this.firstTurnNotice(carried, carried.attempt));
      this.deps.carried!.accept(carried.attempt);
      if (lost) return;
      submissions.markDelivery(carried.run, "accepted", carried.run);
      submissions.close(carried.run, this.deps.now());
    });
    return true;
  }

  /** Inside the owner's transaction: a carried first turn whose start is no longer in flight. */
  private reconcileFirstTurn(row: Submission, evidence: SettledEvidence | null): void {
    const { submissions } = this.deps.store;
    const carried = this.deps.carried?.pending();
    if (!carried || carried.run !== row.run) {
      // Accepted only after the start was judged unknown: the attempt still ends on the proven exit.
      if (row.delivery === "unknown" && row.attempt && row.closedAt === null) {
        if (evidence) this.deps.carried!.unconfirmed(row.attempt, row.run);
        return;
      }
      // Already accepted, or recorded under another claim: nothing depends on the row.
      if (row.closedAt === null) submissions.close(row.run, this.deps.now());
      return;
    }
    const record = this.deps.store.item(this.thread, `itm:${carried.claim}`);
    if (record && this.acceptFirstTurn(record)) return;
    if (evidence === "never_written" || evidence === "refused") {
      submissions.markDelivery(row.run, "refused");
      this.deps.carried!.refuse(carried.attempt, row.run);
      return;
    }
    submissions.markDelivery(row.run, "unknown");
    // Only once the receiving process is proven gone does the attempt end unconfirmed.
    if (evidence) this.deps.carried!.unconfirmed(carried.attempt, row.run);
  }

  /** Native history that names the turn is its receipt. Unavailable history proves nothing. */
  private async acceptFromHistory(adapter: RuntimeAdapter, input: UserInput, run: string): Promise<void> {
    if (adapter.isClosed || !await adapter.confirmsMessage?.(input.item).catch(() => false)) return;
    this.acceptFirstTurn({ item: input.item, kind: "user_message", run, ts: this.deps.now(), status: "completed",
      data: { text: input.text, from: input.from, origin: input.origin, delivery: "new", attachments: input.attachments ?? [],
        refs: input.refs ?? [] } });
  }

  /** After a restart, a claim of unknown delivery is looked up in native history once. */
  private async recoverFirstReceipt(carried: CarriedSelection): Promise<void> {
    if (this.deps.store.submissions.get(carried.run)?.delivery !== "unknown") return;
    try {
      await this.acceptFromHistory(await this.ensureAdapter(), carried.message, carried.run);
    } catch { /* A runtime that cannot be opened leaves delivery unconfirmed. */ }
    await this.closeAdapter().catch(() => {});
  }

  /** What the start answered for a carried first turn. Delivery decides, never the run's outcome. */
  private async finishFirstTurn(
    adapter: RuntimeAdapter, input: UserInput, run: string, carried: CarriedSelection, result: StartRunResult,
    turn: ReturnType<ThreadLimit["trackFirstTurn"]>, started: (run: string, runtimeGen: string) => void,
  ): Promise<TaskStart> {
    const { submissions } = this.deps.store;
    const accepted = result.delivery === "accepted" || this.deps.carried?.pending()?.run !== carried.run;
    if (accepted) {
      void turn.done();
      started(run, adapter.runtimeGen);
      if (!result.ok) return { run, runtimeGen: adapter.runtimeGen, outcome: { run, status: "failed", ...(result.failure && { failure: result.failure }) } };
      this.track(adapter, result.done, [input.item]);
      this.locked = null;
      return { run, runtimeGen: adapter.runtimeGen, outcome: await result.done };
    }
    const row = submissions.get(run);
    // As for a continue: a start that bound no process wrote nothing.
    if (!result.ok && (result.delivery === "refused" || !row?.process)) {
      this.writer.atomic(() => {
        submissions.markDelivery(run, "refused");
        submissions.settle(run, "refused", this.deps.now());
        const current = this.deps.store.item(this.thread, input.item);
        if (current?.status === "running") this.writer.write({ ...current, ts: this.deps.now(), status: "cancelled" });
      });
      // The host records the refusal, which closes the row; only then is it looked at again.
      const settle = () => void turn.done();
      if (gateFailure(result.failure)) return { refused: true, gated: true, settle };
      const failure = result.failure?.class;
      return { refused: true, settle, ...((failure === "provider_error" || failure === "runtime_unavailable") && { failedStart: true }) };
    }
    return this.unconfirmedFirstTurn(adapter, input, run, turn);
  }

  /** Delivery is unknown: stop the receiving process and leave the attempt until that stop is proven (§8.1). */
  private async unconfirmedFirstTurn(adapter: RuntimeAdapter, input: UserInput, run: string,
    turn: ReturnType<ThreadLimit["trackFirstTurn"]>): Promise<TaskStart> {
    turn.returned();
    const { submissions } = this.deps.store;
    this.writer.atomic(() => submissions.markDelivery(run, "unknown"));
    // Native history correlated to this exact submission supersedes the delivery statement, not the attempt.
    await this.acceptFromHistory(adapter, input, run);
    await this.haltStopped();
    await turn.done();
    return { unconfirmed: true };
  }

  nextTaskFollowUp(): RecordBody | undefined {
    const head = this.pendingQueue()[0];
    return head?.data.taskFollowUp === true ? head : undefined;
  }

  startTaskFollowUp(
    body: RecordBody, begin: (run: string, gen: string) => boolean, started: (run: string, gen: string) => void,
  ): Promise<TaskStart> {
    return this.startTask(toInput(body), (run, gen) => {
      if (this.nextTaskFollowUp()?.item !== body.item) return false;
      return this.writer.atomic(() => {
        if (!begin(run, gen)) return false;
        this.writer.write(this.dispatching(body, run));
        return true;
      });
    }, started, "queue", this.followUpGate());
  }

  /** A follow-up of an attempt is written to the runtime only while no cancel is recorded for it (§5.7). */
  private followUpGate(): (() => boolean) | undefined {
    const attempt = this.deps.store.item(this.thread, "itm_thread")?.data.parent as { attempt?: unknown } | undefined;
    const stop = this.deps.taskStop;
    const id = attempt?.attempt;
    return stop && typeof id === "string" ? () => stop.dispatchOpen(id) : undefined;
  }

  async startPeerFollowUp(
    input: UserInput, begin: (run: string, gen: string) => boolean, started: (run: string, gen: string) => void,
  ): Promise<TaskStart> {
    const body = this.pendingBody(input, "queue", this.nextPosition());
    body.data.taskFollowUp = true;
    this.checkMessageSize(body);
    return this.startTask(input, (run, gen) => {
      return this.writer.atomic(() => {
        if (!begin(run, gen)) return false;
        this.writer.write(this.dispatching(body, run));
        return true;
      });
    }, started, "queue", this.followUpGate());
  }

  discardTaskFollowUps(): void {
    this.writer.atomic(() => {
      for (const body of this.pendingQueue()) {
        if (body.data.taskFollowUp === true) this.writer.write({ ...body, status: "cancelled", ts: this.deps.now() });
      }
    });
  }

  fenceTaskFollowUps(attempt: string): boolean {
    const none = this.cancelTaskFollowUps(attempt);
    return !this.workspaceBusy && none;
  }

  /** Cancel the attempt's queued follow-ups that no handoff holds. True when none remain. */
  private cancelTaskFollowUps(attempt: string): boolean {
    const belongs = (body: RecordBody) => body.data.clientTaskAttempt === attempt || body.data.taskFollowUp === true;
    this.writer.atomic(() => {
      for (const body of this.pendingQueue().filter(belongs)) {
        const state = dispatchState(body);
        if (state === "dispatching" || state === "unknown") continue;
        this.writer.write({ ...body, status: "cancelled", ts: this.deps.now() });
      }
    });
    return !this.pendingQueue().some(belongs);
  }

  /** Drive the stop of the attempt's cancel (§5.7). Returns at once. */
  requestStop(attempt: string): void {
    this.limit.requestStop(attempt);
  }

  /** Inside the stop's completing transaction. False: something of the attempt is still being handed over. */
  private finalizeStop(attempt: string): boolean {
    const { store, now } = this.deps;
    if (this.opening || this.locked !== null || this.fetchingQueued || this.closingIdleAdapter || this.doneByRun.size) {
      return false;
    }
    for (const command of store.pendingThreadCommands(this.thread)) {
      if (command.progress.kind !== "handoff" || !command.progress.limit) continue;
      store.recordProgress(command.sender, command.id, command.digest, this.thread,
        { kind: "final", result: this.recoverHandoff(command.progress) }, now());
    }
    return this.cancelTaskFollowUps(attempt);
  }

  private interruptStopped(run: string): void {
    if (this.stopInterrupts.has(run) || this.adapter?.activeRunId !== run) return;
    this.stopInterrupts.add(run);
    void this.adapter.interrupt({ run }).catch(() => {}).finally(() => this.stopInterrupts.delete(run));
  }

  /**
   * Stop what a cancelled attempt's runtime may still do, as far as this daemon can: interrupt the exact run, wait for
   * its own end, then release the adapter. Only the adapter's own process handle is ever signalled, and a shared server
   * is never stopped under another thread.
   */
  private async haltStopped(): Promise<void> {
    // Used by the stop of a cancelled attempt and for a first turn of unknown delivery.
    const adapter = this.adapter ?? (this.opening ? await this.opening.catch(() => null) : null);
    if (!adapter || this.closed) return;
    const run = adapter.activeRunId;
    if (run) {
      this.interruptStopped(run);
      // Watched on the adapter: a start still in flight has an active run that nothing tracks yet.
      const giveUp = Date.now() + STOP_WAIT;
      while (adapter.activeRunId === run && Date.now() < giveUp && !this.closed) await Bun.sleep(20);
      if (adapter.activeRunId && adapter.activeRunOutlivesClose) return;
    }
    if (this.adapter === adapter) await this.closeAdapter();
  }

  async interruptTask(run: string, runtimeGen: string): Promise<boolean> {
    const adapter = this.adapter;
    if (adapter?.activeRunId !== run || adapter.runtimeGen !== runtimeGen) return false;
    this.interruptedRecallRuns.add(run);
    return (await adapter.interrupt({ run })).ok;
  }

  async settleLimit(): Promise<void> { await this.limit.settled(); }

  private nativeImportFirstTurn(): boolean {
    const { store } = this.deps;
    const header = store.item(this.thread, "itm_thread");
    return header?.data.runtime === this.info.runtime &&
      (header.data.continuedFrom as { method?: string } | undefined)?.method === "native" &&
      (store.nativeSession(this.thread, this.info.runtime)?.turns ?? 0) === 0;
  }

  private async ensureAdapter(saved?: LimitRuntimeState, replacement?: SessionReplacement, reconcile = false,
    importAuthority?: () => boolean, attempted?: string): Promise<RuntimeAdapter> {
    using reservation = this.deps.reserveProject?.();
    if (this.deps.workspaceBlocked?.()) throw new CommandError("closed");
    if (this.deps.importNativePending?.()) throw new CommandError("unavailable");
    await this.deps.checkProject?.();
    if (this.deps.scratchAvailable?.(false) === false) throw new CommandError("unavailable");
    if (this.deps.approvalProjectRoot && !this.deps.approvalProjectRoot()) throw new CommandError("unavailable");
    if (this.info.runtime === CODEX.id && this.nativeImportFirstTurn() && !importAuthority?.()) throw new CommandError("unavailable");
    // Every open and every reuse of a cached adapter passes the profile gate: restored work, restart and rollover.
    const refusal = this.profileRefusal();
    if (refusal) throw refusal;
    if (this.adapter?.isClosed) this.evict(this.adapter);
    if (this.adapter) return this.adapter;
    if (this.closed) throw new CommandError("closed");
    if (this.opening) return await this.opening;
    const opening = this.opening = (async () => {
      // A runtime that serves one conversation per process must have exited before it is opened again.
      while (this.nativeClosing) await this.nativeClosing;
      if (this.closed) throw new CommandError("closed");
      const { store } = this.deps;
      const epoch = this.runtimeEpoch;
      const previousPending = PENDING_KINDS.flatMap(k => store.items(this.thread, k, "waiting"));
      const prior = store.nativeSession(this.thread, this.info.runtime);
      const resume = attempted ?? (saved ? saved.session : replacement
        ? reconcile ? replacement.native : undefined
        : prior ? prior.initialized ? prior.native : null : this.info.nativeThread);
      const freshSession = !attempted && !saved && !replacement && prior && !prior.initialized ? prior.native : undefined;
      const settings = replacement?.settings ?? this.runSettings();
      const model = saved ? saved.route.model : settings ? settings.model : this.info.model;
      let native: string | undefined;
      let opened: RuntimeAdapter | undefined;
      let billing: RuntimeBillingAdmission | undefined;
      let billingPending = false;
      let account: string | null = null;
      let state: string | null = null;
      let endpointNative: string | undefined;
      let recall: RecallSession | undefined;
      const nativeFirstTurn = this.nativeImportFirstTurn();
      const codexFork = nativeFirstTurn && this.info.runtime === CODEX.id ? this.deps.importedCodexFork?.() : undefined;
      if (nativeFirstTurn && this.info.runtime === CODEX.id && (!codexFork || !resume || !prior || replacement || saved)) {
        throw new NativeSessionMissing();
      }
      const config: AdapterConfig = {
        thread: this.thread, cwd: this.info.cwd, ...(model && { model }), ...(resume && { resume }),
        ...(freshSession && { freshSession }), ...(saved && { continuationRoute: saved.route }),
        ...(!saved && resume && prior && !replacement && { expectedSession: {
          account: prior.account, state: prior.state,
          ...(this.info.runtime === CLAUDE.id && !nativeFirstTurn && { allowLegacyClaudeState: true }),
          ...(codexFork && { codexFork }),
        } }),
        ...(reconcile && replacement?.state !== undefined && replacement.account !== undefined &&
          { expectedSession: { account: replacement.account, state: replacement.state } }),
        previousPending,
        ...(!!store.item(this.thread, "itm_thread")?.data.parent && {
          childThread: true, ceiling: effectiveMode(this.info.mode, "auto"),
        }),
        runtimeGen: defaultNewId("gen"),
        sink: {
          ...this.sink,
          record: (body, nativeEnd) => {
            if (this.runtimeEpoch !== epoch) return;
            const pending = PENDING_KINDS.some(kind => kind === body.kind);
            this.sink.record(epoch && pending ? { ...body, data: { ...body.data, runtimeEpoch: epoch } } : body,
              ...(nativeEnd ? [nativeEnd] as const : []));
          },
          frame: frame => { if (this.runtimeEpoch === epoch) this.sink.frame(frame); },
          nativeMessageAccepted: (run, item) => {
            if (this.runtimeEpoch === epoch) this.sink.nativeMessageAccepted?.(run, item);
          },
          nativeThread: id => {
            if (this.runtimeEpoch !== epoch) return;
            native = id;
            endpointNative ??= id;
            if (endpointNative !== id) recall?.retire();
            if (!opened || this.adapter !== opened || this.outputRevoked) return;
            if (this.binding?.native !== id) {
              this.closeSecretSession();
              // Claude confirms its preallocated native ID after the run has already bound MCP.
              if (this.taskSession?.native !== id) this.taskSession?.cancel.abort();
            }
            this.binding = {
              ...(this.binding?.native === id ? this.binding : { account, state, model, position: null, turns: 0 }),
              native: id, initialized: true,
            };
            if (!this.replacement) this.saveBinding(this.binding);
          },
        },
        now: this.deps.now,
      };
      const root = this.deps.runtimeRoot?.();
      if (root) config.rootIdentity = root.identity;
      if (this.deps.projectReadRoot) config.projectReadRoot = this.deps.projectReadRoot;
      if (this.deps.approvalProjectRoot) config.approvalProjectRoot = this.deps.approvalProjectRoot;
      if (this.deps.uploadAttachment) config.uploadAttachment = this.deps.uploadAttachment;
      if (this.deps.approvalRules) config.approvalRules = () => this.deps.approvalRules!(config.runtimeGen);
      if (this.deps.rememberApproval) config.rememberApproval = this.deps.rememberApproval;
      if (this.deps.matchesRememberedApproval) {
        config.matchesRememberedApproval = (action, session) => this.deps.matchesRememberedApproval!(action, session, config.runtimeGen);
      }
      try {
        billing = this.deps.billingPreferences?.admit(this.info.runtime);
        if (!billing && prior && (Object.hasOwn(prior, "billing") || prior.billingPending)) {
          throw new RuntimeBillingUnavailable();
        }
        if (billing) {
          const admission = billing;
          const freshPrior = !saved && !replacement && prior?.billingPending === true && prior.turns === 0 &&
            !prior.handoffUncertain && !Object.hasOwn(prior, "billing");
          let previous: PriorBillingSession | undefined = (replacement?.reason === "user_requested" && !reconcile) || freshPrior
            ? undefined : replacement?.billing ? { account: replacement.account ?? null, billing: replacement.billing }
            : prior ?? (resume ? { account: null } : undefined);
          billingPending = previous === undefined && !reconcile;
          config.billingMode = admission.mode;
          if (admission.mode === "api_key" && config.expectedSession) delete config.expectedSession.account;
          config.authorizeBilling = evidence => {
            const binding = this.binding;
            if (!opened || this.adapter !== opened || !binding || binding.native !== opened.nativeThreadId ||
                this.closed || !this.deps.canDispatch() || this.deps.canWrite?.() === false) return false;
            const verified = admission.verify(evidence, previous);
            if (!verified || (verified.mode === "subscription" && binding.account !== verified.account)) return false;
            const { billingPending: _billingPending, ...session } = binding;
            const next = { ...session, billing: verified };
            try {
              // A replacement must leave the original session parked until native delivery
              // is confirmed. Its own binding is durable in the replacement journal first.
              store.durable(() => {
                if (this.replacement) {
                  const staged = store.sessionReplacement(this.thread);
                  if (staged?.generation !== this.replacement.generation) throw new Error("Native session changed");
                  store.setSessionReplacement(this.thread, { ...staged, billing: verified });
                } else this.saveBinding(next);
              });
            } catch {
              return false;
            }
            this.binding = next;
            previous = next;
            return true;
          };
        }
        this.attachTaskMcp(config);
        this.attachManagedMcp(config);
        this.attachArtifactMcp(config);
        // No runtime that runs under a native-mediated profile gets the secret broker; the Antigravity CLI gets no Bosun
        // MCP server at all.
        const secrets = !isProfileRuntime(this.info.runtime) && this.deps.secrets();
        const access = descriptor(this.info.runtime)?.capabilities.bosunMcp === false ? undefined : this.deps.recall;
        if (secrets || access) {
          const live = (): RecallSessionBinding | undefined => {
            const adapter = this.adapter;
            if (this.closed || this.outputRevoked || this.deps.canWrite?.() === false || !endpointNative ||
                !adapter || adapter.isClosed || adapter.nativeSessionReady === false || adapter.nativeThreadId !== endpointNative ||
                adapter.runtimeGen !== config.runtimeGen || this.runtimeEpoch !== epoch) return;
            return { thread: this.thread, session: endpointNative, runtimeGen: config.runtimeGen, runtimeEpoch: epoch };
          };
          const job = (): RecallCallBinding | undefined => {
            const binding = live();
            const run = this.adapter?.activeRunId;
            if (binding && run && !this.interruptedRecallRuns.has(run)) return { ...binding, run };
          };
          recall = access && new RecallSession(access, live, body => this.writer.write(body), this.deps.now);
          this.recall = recall;
          this.secretMcp = serveSecretMcp((name, args, signal) => {
            if (recall && isRecallTool(name)) return recall.call(name, args, job, signal ?? new AbortController().signal);
            return secrets ? this.callSecretTool(config.runtimeGen, name, args) : Promise.resolve(toolResult("Secret tool call rejected.", true));
          }, [...(secrets ? secretTools : []), ...(recall ? recallTools : [])]);
          config.secretMcp = this.secretMcp.connection;
        }
        opened = await this.deps.openAdapter(this.info, config);
        // Checked once, before the first input: a runtime started in a replaced directory is closed instead.
        if (root && !root.unchanged()) throw new RootChangedError();
        account = billing?.mode === "api_key" ? null : await opened.activeAccount?.() ?? null;
        state = opened.nativeStateKey ?? null;
        const expected = config.expectedSession;
        const migrated = expected?.allowLegacyClaudeState && expected.state !== null && opened.runtime === CLAUDE.id &&
          resume && resume === (native ?? opened.nativeThreadId) && expected.state === opened.legacyNativeStateKey;
        if (expected && ((expected.account !== undefined && expected.account !== account) ||
            (expected.state !== state && !migrated))) {
          throw new NativeSessionMissing();
        }
        if (billing?.mode !== "api_key" && replacement?.account !== undefined && replacement.account !== account) {
          throw new CommandError("runtime_error");
        }
        const id = native ?? opened.nativeThreadId;
        if (this.nativeImportFirstTurn() && (!resume || id !== resume || opened.nativeSessionReady === false)) {
          throw new NativeSessionMissing();
        }
        if (opened.nativeSessionReady !== false && id) endpointNative ??= id;
        if (billing && resume && id !== resume && !replacement) throw new RuntimeBillingUnavailable();
        this.binding = id ? {
          native: id, account, state, model: resume && prior?.native === id ? prior.model : model,
          position: resume && prior?.native === id ? prior.position : null,
          turns: resume && prior?.native === id ? prior.turns : 0,
          initialized: opened.nativeSessionReady !== false,
          ...(billingPending && { billingPending: true }),
          ...(replacement?.billing && { billing: replacement.billing }),
          ...(prior?.native === id && Object.hasOwn(prior, "billing") && { billing: prior.billing! }),
          ...(resume && prior?.native === id && {
            ...(prior.handoffUncertain && { handoffUncertain: true }),
            ...(prior.rejected && { rejected: prior.rejected }),
            ...(prior.lastSuccessAt !== undefined && { lastSuccessAt: prior.lastSuccessAt }),
            ...(prior.lastActiveAt !== undefined && { lastActiveAt: prior.lastActiveAt }),
            ...(prior.nearLimit && { nearLimit: true }),
          }),
        } : undefined;
        if (this.closed) throw new CommandError("closed");
        if (this.binding && !replacement) this.saveBinding(this.binding);
        if (billing) {
          const adapter = opened;
          this.billingAdapters.set(adapter, { admission: billing });
          billing.trackTeardown(() => {
            if (adapter.isClosed) void this.closeNativeAdapter(adapter).catch(() => {});
          });
        }
        this.adapter = opened;
        this.replacement = replacement;
        this.armIdleRelease();
        const cache = evaluatePromptCache(this.info.runtime, prior, this.deps.now(), {
          reusedSession: Boolean(resume && prior?.native === id && hasPriorTurnActivity(prior) && !replacement),
          replaced: Boolean(replacement),
          cursorUnverifiable: Boolean(resume && prior?.native === id && prior.position && !this.writer.verifies(prior.position)),
        });
        this.deps.log(
          `adapter open thread=${this.thread} runtime=${this.info.runtime} resume=${resume ? "yes" : "no"}` +
          ` cache=${cache.status}` +
          `${cache.coldReason ? ` cacheReason=${cache.coldReason}` : ""}` +
          `${cache.idleMs !== null ? ` idleMs=${cache.idleMs}` : ""}`,
        );
        return opened;
      } catch (error) {
        this.closeManagedMcp();
        if (opened) await opened.close();
        billing?.release();
        this.closeSecretMcp();
        this.closeArtifactMcp();
        this.closeTaskMcp();
        this.deps.log(`adapter open failed thread=${this.thread} runtime=${this.info.runtime} error=${error instanceof Error ? error.name : "Error"}`);
        if (error instanceof NativeImportUnavailable || error instanceof RootChangedError) throw new CommandError("unavailable");
        if (error instanceof NativeSessionMissing && !saved) throw error;
        if (error instanceof RuntimeBillingUnavailable) throw error;
        throw new CommandError("runtime_unavailable");
      }
    })();
    try { return await opening; }
    finally { if (this.opening === opening) this.opening = null; }
  }

  private saveBinding(binding: NativeSession): void {
    const { store } = this.deps;
    const attempt = store.runtimeHandoff(this.thread)?.attempted;
    const seed = this.forkSeed.row;
    // The session of an in-flight seed is recorded with the binding that first names it.
    const names = seed?.state === "attempted" && seed.session === null;
    const seeded = !!seed && seed.state !== "pending" && (names || seed.session === binding.native);
    const save = () => {
      if (names) store.setForkSeed(this.thread, { ...seed!, session: binding.native });
      store.setNativeSession(this.thread, this.info.runtime,
        attempt === binding.native || seeded ? { ...binding, handoffUncertain: true } : binding);
    };
    if (names) this.writer.atomic(save, true);
    else save();
    this.info.nativeThread = binding.native;
  }

  private clearUncertainSession(): void {
    const binding = this.binding ?? this.deps.store.nativeSession(this.thread, this.info.runtime);
    if (!binding) return;
    const { handoffUncertain: _uncertain, ...confirmed } = binding;
    this.deps.store.setNativeSession(this.thread, this.info.runtime, confirmed);
    if (this.binding) this.binding = confirmed;
  }

  private replacementNotice(generation: string): string {
    const digest = sha256(canonicalBytes(["bosun/session-restarted/v0", this.thread, generation]));
    return `itm_${base32(digest).slice(0, 26)}`;
  }

  private commitReplacement(body?: RecordBody, commit?: () => void): void {
    const replacement = this.replacement;
    const binding = this.binding;
    if (!replacement || !binding) {
      if (body) this.writer.write(body);
      return;
    }
    const now = this.deps.now();
    const updatedBinding: NativeSession = body !== undefined ? { ...binding, lastActiveAt: now } : binding;
    this.writer.atomic(() => {
      if (body) this.writer.write(body);
      this.deps.store.setNativeSession(this.thread, replacement.runtime, updatedBinding);
      this.writer.write({
        kind: "notice", item: this.replacementNotice(replacement.generation), status: "completed", ts: now,
        data: { level: "info", code: "session_restarted", reason: replacement.reason,
          text: "Started a new native session to continue this thread." },
      });
      this.deps.store.setSessionReplacement(this.thread, null);
      commit?.();
    }, true);
    this.binding = updatedBinding;
    this.info.nativeThread = updatedBinding.native;
    this.replacement = undefined;
  }

  private async reconcileReplacement(replacement: SessionReplacement, body: RecordBody): Promise<void> {
    try {
      const adapter = await this.ensureAdapter(undefined, replacement, true);
      if (this.binding && await adapter.confirmsMessage?.(body.item)) {
        const { dispatch: _dispatch, queue: _queue, ...data } = body.data;
        this.commitReplacement({ ...body, status: "completed", ts: this.deps.now(), run: replacement.turn!.run, data });
        if (adapter.releaseIdleWriter) await this.closeAdapter().catch(() => {});
        return;
      }
    } catch { /* Unavailable or unverifiable native history leaves delivery unknown. */ }
    await this.closeAdapter().catch(() => {});
  }

  private async closeAdapter(reason?: "runtime_switched"): Promise<void> {
    const adapter = this.adapter;
    if (!adapter) return;
    this.evict(adapter, reason);
    await this.closeNativeAdapter(adapter);
    this.limit.checkStop();
  }

  private closeNativeAdapter(adapter: RuntimeAdapter, terminateEnrollment = false): Promise<void> {
    const close = () => terminateEnrollment && adapter.terminateEnrollment ? adapter.terminateEnrollment() : adapter.close();
    const billing = this.billingAdapters.get(adapter);
    let closing: Promise<void>;
    if (billing) {
      closing = billing.closing ??= close().then(() => billing.admission.release());
    } else if (terminateEnrollment) {
      closing = close();
    } else {
      const existing = this.closingAdapters.get(adapter);
      if (existing) {
        closing = existing;
      } else {
        closing = close();
        this.closingAdapters.set(adapter, closing);
      }
    }
    if (adapter.idleReleaseMs !== undefined) {
      const exited: Promise<void> = closing.catch(() => {}).finally(() => {
        if (this.nativeClosing === exited) this.nativeClosing = undefined;
      });
      this.nativeClosing = exited;
    }
    return closing;
  }

  /** Arms (or re-arms) the idle release of an adapter that declares one. */
  private armIdleRelease(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const adapter = this.adapter;
    const ms = adapter?.idleReleaseMs;
    if (!adapter || ms === undefined || this.closed) return;
    this.idleTimer = setTimeout(() => void this.releaseIdle(adapter), ms);
    this.idleTimer.unref?.();
  }

  /**
   * The idle timer expired: close the process if nothing needs it, otherwise wait another period. A message held
   * after a refusal does not count as work, so a held queue cannot keep the process open.
   */
  private async releaseIdle(adapter: RuntimeAdapter): Promise<void> {
    if (this.closed || this.adapter !== adapter || adapter.isClosed) return;
    const { store } = this.deps;
    const busy = this.activeRun !== null || !!this.opening || !!this.locked || !!this.starting || this.fetchingQueued ||
      this.limit.resuming || this.doneByRun.size > 0 || this.closingIdleAdapter || adapter.activeRunId !== null ||
      PENDING_KINDS.some(kind => store.items(this.thread, kind, "waiting").length > 0) ||
      store.items(this.thread, "user_message", "running").length > 0 ||
      this.pendingQueue().some(body => dispatchState(body) !== "refused");
    if (busy) {
      this.armIdleRelease();
      return;
    }
    this.closingIdleAdapter = true;
    try {
      await this.closeNativeAdapter(adapter);
      this.evict(adapter);
    } finally {
      this.closingIdleAdapter = false;
    }
    this.deps.log(`idle adapter released thread=${this.thread}`);
  }

  private hasUnresolvedDelivery(): boolean {
    return this.deps.store.items(this.thread, "user_message", "waiting").some(body => dispatchState(body) === "unknown");
  }

  /** Apply a writer-local route change at a turn boundary. A runtime's other sessions remain parked. */
  async configureRuntime(runtime: string, model: string | null): Promise<void> {
    if (this.closed || this.locked || this.opening || this.activeRun || this.limit.held ||
        this.deps.canWrite?.() === false || this.deps.workspaceBlocked?.() ||
        this.deps.store.sessionReplacement(this.thread) || this.hasUnresolvedDelivery() || this.forkSeed.unsettled) {
      throw new CommandError("busy");
    }
    const settings = this.runSettings();
    if (runtime === this.info.runtime && model === (settings ? settings.model : this.info.model)) return;
    // A local route change carries no client signature, so it can never select a runtime that needs a profile.
    if (profilesEnforced() && isProfileRuntime(runtime)) throw new CommandError("unsupported_target");
    if (!can(runtime, "localRoute")) throw new CommandError("runtime_unavailable");
    this.locked = "route";
    try {
      await this.closeAdapter();
      const native = this.deps.store.nativeSession(this.thread, runtime)?.native ??
        (runtime === this.info.runtime ? this.info.nativeThread : null);
      const { store } = this.deps;
      store.durable(() => {
        store.setRuntimeRoute(this.thread, runtime, model, native);
        store.updateThreadSettings(this.thread, this.info.model ? { model: this.info.model } : {},
          { model, effort: null, fast: false });
      });
      Object.assign(this.info, { runtime, model, nativeThread: native });
    } finally {
      this.locked = null;
      this.wake();
    }
  }

  private async switchRuntime(
    cmd: Extract<CommandBody, { op: "thread_runtime_switch" }>, ctx: CommandContext,
  ): Promise<ApplyResult> {
    const { store } = this.deps;
    if (cmd.pauseId !== undefined && !profilesEnforced()) throw new CommandError("unsupported_op");
    if (this.deps.scratchAvailable?.(true) === false) throw new CommandError("unavailable");
    if (store.isImportedThread(this.thread)) throw new CommandError("read_only_thread");
    if (this.closed || this.deps.workspaceBlocked?.()) throw new CommandError("closed");
    // An unsettled fork seed is the person's to settle, never abandoned by a switch.
    if (this.locked || this.opening || this.starting || this.activeRun || this.forkSeed.unsettled) throw new CommandError("busy");
    const { pauseId } = cmd;
    // A continue or another switch holds the pause while it runs.
    if (pauseId !== undefined && this.limit.resuming) throw new CommandError("busy");
    const epoch = this.runtimeEpoch;
    if (cmd.expectedRuntimeEpoch !== epoch || !Number.isSafeInteger(epoch + 1)) throw new CommandError("stale_runtime");
    if (pauseId !== undefined) {
      const pause = this.limit.pause(pauseId);
      if (!pause) throw new CommandError("not_limited");
      if (pause.attempt) throw new CommandError("closed");
    }
    const profile = profilesEnforced() ? this.admitSwitchProfile(cmd) : undefined;
    if (cmd.runtime === this.info.runtime) throw new CommandError("same_runtime");
    if (store.runtimeHandoff(this.thread)?.imported || this.nativeImportFirstTurn()) throw new CommandError("busy");
    if (this.hasUnresolvedDelivery() || this.limit.deliveryUnknown || store.items(this.thread, "user_message", "running").length) {
      return { outcome: "indeterminate", reason: "delivery_unknown", thread: this.thread };
    }
    // At a named pause only that waiting pause is waived: a saved handoff or an unresolved dispatch still holds.
    if ((pauseId === undefined ? this.limit.held : this.limit.handedOff || !!this.limit.pause(pauseId)?.dispatch) ||
        store.sessionReplacement(this.thread)) throw new CommandError("busy");
    if (!isRuntimeId(cmd.runtime) ||
        (isProfileRuntime(cmd.runtime) && effectiveMode(this.info.mode, "auto") === "read_only")) {
      throw new CommandError("unsupported_target");
    }
    const target = this.deps.runtimeTarget?.(cmd.runtime);
    if (!target?.installed || target.login === "logged_out" ||
        (!target.health.ok && target.health.failure?.class !== "unknown")) throw new CommandError("runtime_unavailable");
    if (can(cmd.runtime, "runtimeGate") && (this.deps.agyUnavailable ? this.deps.agyUnavailable() : AGY_MISSING)) {
      throw new CommandError("runtime_unavailable");
    }
    // A runtime that cannot enforce Bosun approval rules: any applicable deny or ask rule refuses the switch.
    if (can(cmd.runtime, "runtimeGate") && restrictiveRules(this.deps.approvalRules?.(this.adapter?.runtimeGen ?? ""))) {
      throw new CommandError("unsupported_target");
    }
    if ((cmd.effort !== undefined && !MODEL_EFFORTS.includes(cmd.effort as ModelEffort)) ||
        (!can(cmd.runtime, "switchEffort") && (cmd.effort !== undefined || cmd.fast === true))) throw new CommandError("unsupported_target");
    let settings: RunSettings;
    try {
      const { effort, model, fast } = cmd;
      settings = resolveSettings(target.models, {
        ...(model !== undefined && { model }), ...(fast !== undefined && { fast }),
        ...(effort !== undefined && { effort: effort as ModelEffort }),
      });
    } catch (error) {
      if (error instanceof CommandError && error.code === "unsupported_setting") throw new CommandError("unsupported_target");
      throw error;
    }
    const header = store.item(this.thread, "itm_thread");
    if (header?.kind !== "thread") throw new CommandError("unknown_thread");
    const result = { outcome: "accepted", disposition: "applied", thread: this.thread } as const;
    this.locked = "runtime_switch";
    // No timer, continue, "end" or schedule edit acts on the pause while the switch is prepared.
    const release = pauseId === undefined ? undefined : this.limit.reserve();
    try {
      const source = await this.describeWorkspace(ctx.to);
      if (this.closed || this.deps.workspaceBlocked?.()) throw new CommandError("closed");
      if (this.deps.canWrite?.() === false) throw new CommandError("not_target");
      ctx.reauthorize?.();
      if (pauseId !== undefined) {
        if (this.runtimeEpoch !== epoch) throw new CommandError("stale_runtime");
        const pause = this.limit.pause(pauseId);
        if (!pause) throw new CommandError("not_limited");
        if (pause.dispatch || this.limit.handedOff) throw new CommandError("busy");
        if (this.hasUnresolvedDelivery() || store.items(this.thread, "user_message", "running").length) {
          return { outcome: "indeterminate", reason: "delivery_unknown", thread: this.thread };
        }
      }
      const native = store.nativeSession(this.thread, cmd.runtime)?.native ?? null;
      // Commit the intersection, including the outgoing runtime for older headers
      // that may still carry a mode the adapter could not enforce.
      const capFor = (runtime: string) => can(runtime, "permissionModes")
        ? this.deps.openAdapter.permissionModeCap?.(runtime) ?? "approval_required" : "approval_required";
      const mode = normalizePermissionMode(effectiveMode(effectiveMode(this.info.mode, capFor(this.info.runtime)), capFor(cmd.runtime)))!;
      this.writer.atomic(() => {
        if (profilesEnforced()) {
          // The profile is set or removed in the write that changes the runtime, bound to the new epoch.
          const { profile: _previous, ...data } = header.data;
          this.writer.write({ ...header, data: { ...data, runtime: cmd.runtime, runtimeEpoch: epoch + 1, mode, ...settings,
            ...(profile && { profile: headerProfile(profile, epoch + 1) }) } });
          store.profiles?.dropException(this.thread);
        } else {
          this.writer.write({ ...header, data: { ...header.data, runtime: cmd.runtime, runtimeEpoch: epoch + 1, mode, ...settings } });
        }
        for (const kind of [...PENDING_KINDS, "secret_request"]) {
          for (const waiting of store.items(this.thread, kind, "waiting")) {
            this.writer.write({ ...waiting, ts: this.deps.now(), status: "cancelled",
              data: { ...waiting.data, reason: "runtime_switched" } });
          }
        }
        store.setRuntimeRoute(this.thread, cmd.runtime, settings.model, native);
        if (mode !== this.info.mode) store.setPermissionMode(this.thread, mode);
        store.updateThreadSettings(this.thread, this.info.model ? { model: this.info.model } : {}, settings);
        store.setRuntimeHandoff(this.thread, { epoch: epoch + 1, source });
        if (pauseId !== undefined) {
          this.limit.endPause("runtime_switched", `Switched to ${cmd.runtime}. This run will not be continued.`, cmd.runtime);
        }
        ctx.persist({ kind: "final", result });
      }, true);
      // Eviction drops the endpoint before any await and therefore before the next dispatch.
      this.runtimeEpochValue = epoch + 1;
      const closing = this.closeAdapter("runtime_switched");
      Object.assign(this.info, { runtime: cmd.runtime, mode, model: settings.model, nativeThread: native });
      this.acceptedContext.clear();
      this.taggedHandoff = undefined;
      await closing.catch(() => { this.deps.log(`retired adapter close failed thread=${this.thread}`); });
      return result;
    } finally {
      // After a refusal the pause still waits, and releasing restores its timer.
      release?.();
      this.locked = null;
      this.wake();
    }
  }

  /**
   * Switch admission for profiles (§5.5), in order: a profile toward a runtime without one is `invalid`; a missing or
   * mismatched profile, or a `read_only` effective mode, is `unsupported_target`; a profile this writer does not execute
   * now is `runtime_unavailable`. Returns the profile the new header records.
   */
  private admitSwitchProfile(cmd: Extract<CommandBody, { op: "thread_runtime_switch" }>): ProfileId | undefined {
    const profile = runtimeProfile(cmd.runtime);
    if (!profile) {
      if (cmd.profile !== undefined) throw new CommandError("invalid");
      return;
    }
    if (cmd.profile !== profile || effectiveMode(this.info.mode, "auto") === "read_only") throw new CommandError("unsupported_target");
    if (!IMPLEMENTED_PROFILES.includes(profile) || !(this.deps.profiles ?? ALL_PROFILES).enabled(profile)) {
      throw new CommandError("runtime_unavailable");
    }
    return profile;
  }

  /**
   * The profile-aware settings fence and adoption (§5.9). Returns `true` when the command was an adoption and has been
   * recorded; throws when the patch is refused; otherwise the ordinary settings change proceeds.
   */
  private profileSettings(cmd: Extract<CommandBody, { op: "thread_settings" }>, ctx: CommandContext): boolean {
    const { store } = this.deps;
    if ((cmd.expectedRuntime !== undefined && cmd.expectedRuntime !== this.info.runtime) ||
        (cmd.expectedRuntimeEpoch !== undefined && cmd.expectedRuntimeEpoch !== this.runtimeEpoch)) throw new CommandError("stale_runtime");
    const profile = runtimeProfile(this.info.runtime);
    if (cmd.profile !== undefined && !profile) throw new CommandError("invalid");
    if (!profile) return false;
    const header = store.item(this.thread, "itm_thread");
    if (header?.kind !== "thread") throw new CommandError("unknown_thread");
    const state = header.data.runtime === this.info.runtime ? headerProfileState(header.data) : { state: "invalid" as const };
    if (state.state === "valid") {
      // A client that does not name this runtime and its profile cannot change a profile thread.
      if (cmd.expectedRuntime === undefined || cmd.profile !== state.profile.id) throw new CommandError("unsupported_setting");
      return false;
    }
    const fields = Object.keys(cmd).filter(key => key !== "op" && key !== "thread");
    const adoption = fields.length === 3 && ["expectedRuntime", "expectedRuntimeEpoch", "profile"].every(key => fields.includes(key));
    if (!adoption) {
      if (cmd.profile !== undefined) throw new CommandError("unsupported_setting");
      return false;
    }
    if (cmd.profile !== profile) throw new CommandError("unsupported_setting");
    if (!IMPLEMENTED_PROFILES.includes(profile) || !(this.deps.profiles ?? ALL_PROFILES).enabled(profile)) {
      throw new CommandError("runtime_unavailable");
    }
    // Adoption records consent only: the running turn keeps its grants and configuration.
    const result = { outcome: "accepted", disposition: "applied" } as const;
    this.writer.atomic(() => {
      this.writer.write({ ...header, data: { ...header.data, profile: headerProfile(profile, this.runtimeEpoch) } },
        () => ctx.persist({ kind: "final", result }));
      store.profiles?.dropException(this.thread);
    }, true);
    return true;
  }

  private describeWorkspace(machine: string) {
    return describeWorkspace(this.info, machine, this.deps.workspaceRun ? this.thread : this.info.project ?? this.thread);
  }

  private async restartSession(ctx: Pick<CommandContext, "id" | "from" | "persist">, prior?: SessionReplacement): Promise<ApplyResult> {
    if (this.deps.scratchAvailable?.(true) === false) throw new CommandError("unavailable");
    if (this.closed || this.locked || this.opening || this.activeRun || this.limit.held || this.nativeImportFirstTurn() ||
        this.forkSeed.unsettled || (!prior && this.deps.store.sessionReplacement(this.thread))) throw new CommandError("busy");
    if (this.hasUnresolvedDelivery() || this.deps.store.items(this.thread, "user_message", "running").length) {
      return unknownDisposition({});
    }
    const refusal = this.profileRefusal();
    if (refusal) throw refusal;
    const applied = { outcome: "accepted", disposition: "applied" } as const;
    const replacement: SessionReplacement = prior ?? {
      generation: defaultNewId("gen"), runtime: this.info.runtime, reason: "user_requested",
      manual: { sender: ctx.from, id: ctx.id },
    };
    this.locked = "restart";
    try {
      this.writer.atomic(() => {
        this.deps.store.setSessionReplacement(this.thread, replacement);
        ctx.persist({ kind: "handoff", accepted: applied, restart: replacement.generation });
      }, true);
      await this.closeAdapter();
      await this.ensureAdapter(undefined, replacement);
      if (!this.binding) throw new CommandError("runtime_error");
      const handoff = this.deps.store.runtimeHandoff(this.thread);
      const abandonImport = handoff?.imported && handoff.attempted !== undefined;
      this.commitReplacement(undefined, () => {
        if (abandonImport) this.deps.store.setRuntimeHandoff(this.thread, null);
        for (const body of this.pendingQueue()) {
          const dispatch = body.data.dispatch as Record<string, unknown> | undefined;
          if (dispatch?.action !== "session_restart") continue;
          const { action: _action, ...resolved } = dispatch;
          this.writer.write({ ...body, ts: this.deps.now(), data: { ...body.data, dispatch: resolved } });
        }
        ctx.persist({ kind: "final", result: applied });
      });
      if (abandonImport) this.taggedHandoff = undefined;
      if (this.adapter?.releaseIdleWriter) await this.closeAdapter().catch(() => {});
      return applied;
    } catch (error) {
      await this.closeAdapter().catch(() => {});
      const reason = error instanceof ProfileRefusal ? error.code as "denied" | "runtime_unavailable" : "runtime_error";
      const rejected = { outcome: "rejected", reason } as const;
      this.writer.atomic(() => {
        this.deps.store.setSessionReplacement(this.thread, null);
        ctx.persist({ kind: "final", result: rejected });
      }, true);
      throw error instanceof ProfileRefusal ? error : new CommandError("runtime_error");
    } finally {
      this.locked = null;
      this.wake();
    }
  }

  private attachTaskMcp(config: AdapterConfig): void {
    const tools = this.deps.taskTools;
    const runtime = this.info.runtime;
    if (this.closed || !tools || !can(runtime, "taskTools")) return;
    const resultSchema = this.deps.taskResultSchema?.();
    // Fence a failed resume even if the fallback shares the adapter generation for old approvals.
    const live = new AbortController();
    let endedRun: string | undefined;
    const session = () => {
      const adapter = this.adapter;
      const run = adapter?.activeRunId;
      const native = adapter?.nativeThreadId;
      const adapterMode = adapter?.route?.mode;
      const header = this.deps.store.item(this.thread, "itm_thread");
      const mode = adapterMode && header?.data.parent
        ? effectiveMode(adapterMode, effectiveMode(this.info.mode, "full_access")) : adapterMode;
      if (this.closed || live.signal.aborted || adapter?.runtimeGen !== config.runtimeGen ||
          adapter.isClosed || !run || run === endedRun || !native || !mode) {
        return undefined;
      }
      if (this.taskSession?.run === run && this.taskSession.cancel.signal.aborted) return undefined;
      if (this.taskSession?.run !== run || this.taskSession.native !== native || this.taskSession.mode !== mode) {
        this.taskSession?.cancel.abort();
        const cancel = new AbortController();
        const deliverySession = this.taskDeliverySession();
        const parentMeta = header?.data.parent && typeof header.data.parent === "object"
          ? header.data.parent as { task?: unknown; attempt?: unknown } : undefined;
        const caller: TaskCaller = {
          thread: this.thread, run, mode, runtimeGen: config.runtimeGen,
          ...(header?.data.parent ? { child: true } : {}),
          ...(typeof parentMeta?.task === "string" && { task: parentMeta.task }),
          ...(typeof parentMeta?.attempt === "string" && { attempt: parentMeta.attempt }),
          ...(resultSchema !== undefined && { resultSchema }),
          ...(deliverySession && { deliverySession }),
          toolTimeoutSec: can(runtime, "taskToolTimeout") ? TASK_TOOL_TIMEOUT_SEC : Number.NaN,
          signal: AbortSignal.any([live.signal, cancel.signal]),
          current: () => run !== endedRun && !this.closed && !adapter.isClosed && this.adapter === adapter &&
            adapter.activeRunId === run && adapter.nativeThreadId === native && adapter.route?.mode === adapterMode,
        };
        this.taskSession = { run, native, mode, cancel, call: tools.bind(caller) };
      }
      return this.taskSession.call;
    };
    const call: TaskMcp["call"] = (name, args, id, signal) =>
      session()?.(name, args, id, signal) ?? Promise.resolve(toolResult(JSON.stringify({ error: "declined" }), true));

    const endpoint = descriptor(runtime)?.capabilities.mcpTransport === "in_process" ? undefined : serveTaskMcp(call, resultSchema);
    config.taskMcp = {
      call,
      ...(resultSchema !== undefined && { resultSchema }),
      turnEnded: run => {
        if (live.signal.aborted) return;
        endedRun = run;
        if (this.taskSession?.run === run) this.taskSession.cancel.abort("turn_ended");
      },
      receipt: (run, receipt) => {
        if (!live.signal.aborted && this.adapter?.runtimeGen === config.runtimeGen && this.adapter.activeRunId === run) {
          const attempt = tools.receipt(this.thread, config.runtimeGen, run, receipt);
          if (attempt) this.writeTaskReceipt(attempt, run);
        }
      },
      ...(endpoint && { http: endpoint.http }),
    };
    this.taskEndpoint = {
      refresh: () => { session(); },
      close: () => {
        live.abort();
        return endpoint?.close();
      },
    };
  }

  authorizeTask: TaskToolsHost["authorize"] = (caller, action, details, commit) =>
    this.taskApproval.request(caller, action, details, commit);

  private attachManagedMcp(config: AdapterConfig): void {
    this.closeManagedMcp();
    const management = this.deps.mcp;
    const project = this.info.project;
    if (project === null || !management || !can(this.info.runtime, "projectMcp")) return;
    const registrations = management.forProject(project);
    if (!registrations.length) return;
    const broker = new McpSession(management, this.writer, this.thread, () => {
      const adapter = this.adapter;
      if (this.closed || this.outputRevoked || this.deps.canWrite?.() === false || !adapter ||
          adapter.isClosed || adapter.runtimeGen !== config.runtimeGen || !adapter.activeRunId || !adapter.nativeThreadId) return;
      return {
        runtimeGen: adapter.runtimeGen, run: adapter.activeRunId, session: adapter.nativeThreadId, runtimeEpoch: this.runtimeEpoch,
        readOnly: !adapter.route || adapter.route.mode === "read_only",
        project, workspace: this.info.cwd,
        child: !!this.deps.store.item(this.thread, "itm_thread")?.data.parent,
      };
    }, this.deps.now);
    this.mcpSession = broker;
    const endpoints = new Map<string, string>();
    for (const registration of registrations) {
      const name = "bosun_" + registration.id;
      if (endpoints.has(name)) continue;
      const proxy = startMcpProxy({
        endpoint: registration.endpoint!,
        authorization: async () => {
          const current = management.registration(registration.id);
          if (!current || current.endpoint !== registration.endpoint || current.status === "disabled") throw new Error("MCP registration unavailable");
          const authorization = await management.oauth.authorization(registration.id);
          if (current.oauth && !authorization) throw new Error("MCP authorization unavailable");
          return authorization;
        },
        allowTool: (tool, args, signal) => broker.allow(registration, tool, args, signal),
      });
      this.mcpProxies.push(proxy);
      endpoints.set(name, proxy.url);
    }
    config.managedMcp = Object.fromEntries(endpoints);
  }

  private closeManagedMcp(reason?: "runtime_switched"): void {
    this.mcpSession?.cancel(undefined, reason);
    this.mcpSession = undefined;
    for (const proxy of this.mcpProxies) proxy.close();
    this.mcpProxies = [];
  }

  private attachArtifactMcp(config: AdapterConfig): void {
    this.closeArtifactMcp();
    const service = this.deps.artifacts;
    if (this.closed || !service || descriptor(this.info.runtime)?.capabilities.bosunMcp === false) return;
    const live = () => {
      const adapter = this.adapter;
      return !this.closed && !this.outputRevoked && this.deps.canWrite?.() !== false &&
        !!adapter && !adapter.isClosed && adapter.runtimeGen === config.runtimeGen;
    };
    const isReadOnly = () => {
      const mode = this.adapter?.route?.mode ?? this.info.mode;
      return mode === "read_only" || this.deps.store.isImportedThread(this.thread);
    };
    const callTool = createArtifactMcpHandler(service, () => {
      if (!live()) return undefined;
      return { thread: this.thread, readOnly: isReadOnly(), live };
    });
    if (descriptor(this.info.runtime)?.capabilities.mcpTransport === "in_process") {
      // Claude calls the in-process SDK MCP server directly; avoid opening an unused loopback HTTP listener.
      config.artifactMcp = {
        name: ARTIFACTS_MCP_NAME,
        url: "",
        headers: { Authorization: "" },
        tools: artifactTools,
        callTool,
      };
    } else {
      const endpoint = serveArtifactMcp(callTool);
      this.artifactMcp = endpoint;
      config.artifactMcp = endpoint.connection;
    }
    if (this.deps.artifactIpc) {
      const issued = this.deps.artifactIpc.issueSessionToken(this.thread, live, isReadOnly);
      this.artifactSessionToken = issued;
      config.artifactEnv = {
        BOSUN_THREAD_ID: this.thread,
        BOSUN_ARTIFACT_URL: this.deps.artifactIpc.url,
        BOSUN_ARTIFACT_TOKEN: issued.token,
      };
    }
  }

  private closeArtifactMcp(): void {
    this.artifactSessionToken?.revoke();
    this.artifactSessionToken = undefined;
    const endpoint = this.artifactMcp;
    this.artifactMcp = undefined;
    if (endpoint) void endpoint.close(true);
  }

  mcpRuleBinding() {
    const adapter = this.adapter;
    const project = this.info.project;
    if (project === null || !adapter || adapter.isClosed || !adapter.nativeThreadId || (!this.mcpSession && !this.recall?.sessionBinding()) ||
        this.deps.store.item(this.thread, "itm_thread")?.data.parent) return;
    return { thread: this.thread, session: adapter.nativeThreadId, runtimeGen: adapter.runtimeGen,
      project, workspace: this.info.cwd };
  }

  hasMcpSession(session: string): boolean {
    return this.mcpRuleBinding()?.session === session;
  }

  resolveMcpApproval(body: Record<string, unknown>, envelope: CommandEnvelope, commit: (item: string) => void): boolean {
    if (typeof body.request === "string") this.checkBindingEpoch(body.request, body.bind);
    const adapter = this.adapter;
    const run = adapter?.activeRunId;
    const resolved = this.mcpSession?.resolve(body, envelope, commit) ?? false;
    if (resolved && adapter && run && body.decision === "decline" && typeof body.feedback === "string" && body.feedback.trim()) {
      const text = body.feedback;
      queueMicrotask(() => {
        void adapter.steer({ expectedRun: run, message: {
          item: userMessageItemId({ id: envelope.id, from: envelope.from, to: envelope.to }),
          text, origin: "user", from: envelope.from,
        } }).catch(() => {});
      });
    }
    return resolved;
  }

  private closeTaskMcp(): void {
    this.taskSession?.cancel.abort();
    this.taskSession = undefined;
    void this.taskEndpoint?.close();
    this.taskEndpoint = undefined;
  }

  private async callSecretTool(runtimeGen: string, name: string, args: unknown) {
    const adapter = this.adapter;
    const secrets = this.deps.secrets();
    const nativeId = adapter?.nativeThreadId;
    if (this.closed || !secrets || adapter?.runtimeGen !== runtimeGen || !nativeId) {
      return toolResult("Secret tool call rejected.", true);
    }
    if (this.secretSession?.nativeId !== nativeId) {
      this.closeSecretSession();
      const endpoint = secrets.attach({
        thread: this.thread, session: nativeId, runtimeGen, runtime: adapter.runtime, runtimeEpoch: this.runtimeEpoch,
      }, adapter.secretLogin);
      this.secretSession = { nativeId, endpoint };
    }
    return this.secretSession.endpoint.callTool(name, args, this.activeRun);
  }

  private closeSecretSession(reason?: "runtime_switched"): void {
    const session = this.secretSession;
    this.secretSession = undefined;
    try {
      session?.endpoint.close(reason);
    } catch {
      this.deps.log(`secret cleanup failed thread=${this.thread}`);
    }
  }

  private closeRetiredSecretMcp(): void {
    const retired = this.retiredSecretMcp;
    this.retiredSecretMcp = undefined;
    if (retired) {
      clearTimeout(retired.expires);
      void retired.endpoint.close();
    }
  }

  private closeSecretMcp(reason?: "runtime_switched"): void {
    this.closeSecretSession(reason);
    const endpoint = this.secretMcp;
    this.secretMcp = undefined;
    this.recall?.retire();
    this.interruptedRecallRuns.clear();
    if (endpoint && this.recall && !this.closed) {
      this.closeRetiredSecretMcp();
      // Keep one retired capability briefly so authenticated stale calls can receive a denial.
      const expires = setTimeout(() => this.closeRetiredSecretMcp(), 60_000);
      expires.unref();
      this.retiredSecretMcp = { endpoint, expires };
    } else if (endpoint) {
      void endpoint.close(false);
    }
    this.recall = undefined;
  }

  grantRecall(body: RecallGrant, envelope: CommandEnvelope, commit: () => void): void {
    if (this.closed || this.deps.workspaceBlocked?.()) throw new CommandError("closed");
    if (body.runtimeEpoch !== this.runtimeEpoch) throw new CommandError("stale_runtime");
    if (!this.recall) throw new CommandError("runtime_unavailable");
    this.recall.grant(body, envelope, commit);
  }

  /** A closed adapter (its runtime died or was force-stopped) is replaced by a new one on next use. */
  private evict(adapter: RuntimeAdapter, reason?: "runtime_switched"): void {
    if (this.adapter !== adapter) return;
    this.adapter = null;
    if (adapter.isClosed && !this.closingIdleAdapter &&
        (this.billingAdapters.has(adapter) || adapter.idleReleaseMs !== undefined)) {
      void this.closeNativeAdapter(adapter).catch(() => {});
    }
    this.deps.expireApprovalSession?.(adapter.nativeThreadId, adapter.runtimeGen);
    this.replacement = undefined;
    this.binding = undefined;
    this.closeManagedMcp(reason);
    this.closeSecretMcp(reason);
    this.closeArtifactMcp();
    this.closeTaskMcp();
    this.expireMcpSessionRules(adapter.runtimeGen);
    this.deps.log(`adapter closed thread=${this.thread}; the next use opens a new generation`);
  }

  private expireMcpSessionRules(generation: string): void {
    try {
      this.deps.mcp?.rules.expireSession(this.thread, generation);
    } catch {
      // Ownership already ended. The capacity check can reclaim the rows later.
      this.deps.log(`retired MCP rule cleanup failed thread=${this.thread}`);
    }
  }

  private checked(adapter: RuntimeAdapter, res: CommandResult): void {
    if (res.ok) return;
    if (res.code === "closed") this.evict(adapter);
    throw new CommandError(res.code, res.message ?? res.code);
  }

  private runSettings(): RunSettings | undefined {
    return this.deps.store.threadSettings(this.thread)?.settings;
  }

  private async startRun(adapter: RuntimeAdapter, input: StartRunInput): Promise<StartRunResult> {
    const binding = this.binding;
    const { approvalProjectRoot, scratchAvailable } = this.deps;
    const nativeFirstTurn = this.nativeImportFirstTurn();
    const signedImportAuthority = approvalProjectRoot && adapter.runtime === CODEX.id && nativeFirstTurn ? input.canDispatch : undefined;
    if (approvalProjectRoot && (signedImportAuthority ? signedImportAuthority() !== true : !approvalProjectRoot())) {
      return { ok: false, code: "runtime_error" };
    }
    const guardDispatch = !!scratchAvailable || adapter.runtime === CODEX.id || (adapter.runtime === CLAUDE.id && nativeFirstTurn);
    const managedApi = this.billingAdapters.get(adapter)?.admission.mode === "api_key";
    const boundInput: StartRunInput = guardDispatch ? {
      ...input,
      ...(adapter.runtime === CODEX.id && !input.resumes && binding && !managedApi && { account: binding.account }),
      canDispatch: () => {
        if (scratchAvailable?.(true) === false) return "unavailable";
        if (signedImportAuthority) return signedImportAuthority() === true && this.canDispatchHandoff(adapter, input);
        if (!this.canDispatchHandoff(adapter, input)) return false;
        return input.canDispatch?.() ?? true;
      },
    } : input;
    const guardedInput = profilesEnforced() && isProfileRuntime(adapter.runtime)
      ? { ...boundInput, profileFailure: () => this.profileRefusal()?.failure } : boundInput;
    const starting = this.startWithHandoff(adapter, guardedInput);
    this.starting = starting;
    try {
      return await starting;
    } finally {
      if (this.starting === starting) this.starting = undefined;
      this.limit.checkStop();
    }
  }

  private async startWithHandoff(adapter: RuntimeAdapter, input: StartRunInput): Promise<StartRunResult> {
    const { store } = this.deps;
    if (this.deps.scratchAvailable?.(true) === false) return { ok: false, code: "unavailable" };
    const seed = input.resumes ? null : store.forkSeed(this.thread);
    if (seed) return this.startWithSeed(adapter, input, seed);
    const handoff = store.runtimeHandoff(this.thread);
    if (!handoff || input.resumes) return this.gatedSubmission() ?? adapter.startRun(input);
    const target = handoff.imported ? handoff.source : await this.describeWorkspace(this.writer.deviceId);
    if (this.deps.scratchAvailable?.(false) === false) return { ok: false, code: "unavailable" };
    const gated = this.gatedSubmission();
    if (gated) return gated;
    if (!this.canDispatchHandoff(adapter, input) || this.runtimeEpoch !== handoff.epoch) return { ok: false, code: "closed" };
    const native = adapter.nativeThreadId;
    const binding = this.binding;
    if (binding?.handoffUncertain || handoff.attempted === native || (handoff.imported && handoff.attempted !== undefined)) {
      throw new CommandError("delivery_unknown");
    }
    const workspace = compareWorkspaces(handoff.source, target);
    const position = this.writer.position();
    const recoveredContext = handoff.imported ? this.deps.importContext?.() :
      sessionContext(store, this.writer, adapter, binding?.position ?? null, { source: handoff.source, target, match: workspace });
    if (!recoveredContext || !native) return { ok: false, code: "runtime_error" };
    const cursorUnverifiable = Boolean(binding?.position && !this.writer.verifies(binding.position));
    const cache = evaluatePromptCache(this.info.runtime, binding, this.deps.now(), {
      reusedSession: Boolean(binding?.initialized && binding.native === native && hasPriorTurnActivity(binding)),
      runtimeSwitched: !handoff.imported,
      cursorUnverifiable,
    });
    if (cache.status === "cold") {
      this.deps.log(
        `context handoff thread=${this.thread} runtime=${this.info.runtime} cache=${cache.status}` +
        `${cache.coldReason ? ` reason=${cache.coldReason}` : ""}` +
        `${cache.idleMs !== null ? ` idleMs=${cache.idleMs}` : ""}` +
        ` bytes=${Buffer.byteLength(recoveredContext)}`,
      );
    }
    const receipt = { epoch: handoff.epoch, position, workspace } as const;
    const saved = store.nativeSession(this.thread, this.info.runtime);
    const parked = saved?.native === native ? saved : undefined;
    const setAttempt = (attempted: boolean) => store.durable(() => {
      store.setRuntimeHandoff(this.thread, attempted ? { ...handoff, attempted: native } : handoff);
      if (parked) store.setNativeSession(this.thread, this.info.runtime, attempted ? { ...parked, handoffUncertain: true } : parked);
    });
    setAttempt(true);
    if (adapter.injectHandoff && binding?.initialized && binding.native === native) {
      const accepted = await adapter.injectHandoff(recoveredContext, input.account,
        () => this.canDispatchHandoff(adapter, input) && this.runtimeEpoch === handoff.epoch &&
          (!this.deps.scratchAvailable || !dispatchRefusal(input.canDispatch)));
      if (accepted === "uncertain") throw new CommandError("delivery_unknown");
      if (accepted === "accepted") {
        if (this.adapter !== adapter || this.deps.canWrite?.() === false) throw new CommandError("delivery_unknown");
        this.commitHandoff({ ...receipt, method: "native" });
        if (!this.canDispatchHandoff(adapter, input)) return { ok: false, code: "closed" };
        const { recoveredContext: _priorContext, ...turn } = input;
        return this.gatedSubmission() ?? adapter.startRun({ ...turn, requireNativeReceipt: true });
      }
      if (!this.canDispatchHandoff(adapter, input)) {
        setAttempt(false);
        return { ok: false, code: "closed" };
      }
    }
    const refused = this.gatedSubmission();
    if (refused) {
      setAttempt(false);
      return refused;
    }
    this.taggedHandoff = { run: input.run, receipt: { ...receipt, method: "tagged_prefix" } };
    const result = await adapter.startRun({ ...input, recoveredContext, requireNativeReceipt: true });
    if (startRefused(result) && store.runtimeHandoff(this.thread)?.epoch === receipt.epoch) {
      setAttempt(false);
      this.taggedHandoff = undefined;
    }
    return result;
  }

  /**
   * A fork's first turn (§*Thread fork*): the seed, then any runtime switch context, as a tagged prefix that needs a
   * native receipt. The attempt is durable before the submission.
   */
  private async startWithSeed(adapter: RuntimeAdapter, input: StartRunInput, seed: ForkSeedRow): Promise<StartRunResult> {
    const { store } = this.deps;
    const refused = (code: "closed" | "runtime_error" = "closed"): StartRunResult => ({ ok: false, code, delivery: "refused" });
    if (seed.state !== "pending") throw new CommandError("delivery_unknown");
    let recoveredContext: string;
    try { recoveredContext = forkSeedText(this.deps.openForkSeed!(seed.sealed)); }
    catch { return refused("runtime_error"); }
    const handoff = store.runtimeHandoff(this.thread);
    let seedReceipt: RuntimeHandoff["seedReceipt"];
    if (handoff) {
      const target = await this.describeWorkspace(this.writer.deviceId);
      if (!this.canDispatchHandoff(adapter, input) || this.runtimeEpoch !== handoff.epoch) return refused();
      const workspace = compareWorkspaces(handoff.source, target);
      const position = this.writer.position();
      const switched = sessionContext(store, this.writer, adapter, this.binding?.position ?? null,
        { source: handoff.source, target, match: workspace }, recoveredContext);
      if (!switched) return refused("runtime_error");
      recoveredContext += switched;
      seedReceipt = { position, workspace };
    }
    const gated = this.gatedSubmission();
    if (gated) return { ...gated, delivery: "refused" };
    if (!this.canDispatchHandoff(adapter, input)) return refused();
    const session = adapter.nativeThreadId;
    const attempt = this.writer.atomic(() => {
      const row = this.forkSeed.attempt(seed, input.message.item, input.run, session, !!handoff);
      if (handoff) store.setRuntimeHandoff(this.thread, { ...handoff, attempted: session ?? row.attempt!, seedReceipt: seedReceipt! });
      if (this.binding && this.binding.native === session) this.saveBinding(this.binding);
      return row;
    }, true);
    const result = await adapter.startRun({ ...input, recoveredContext, requireNativeReceipt: true });
    // A recorded message is a receipt whatever the start reported.
    if (this.forkSeed.recorded()) this.forkSeed.consume(input.message.item, input.run);
    else if (!result.ok && startRefused(result) && this.forkSeed.row?.attempt === attempt.attempt) {
      this.refuseSeededTurn(attempt, input.message.item,
        result.failure?.class === "runtime_unavailable" ? "runtime_unavailable" : result.code);
    }
    return result;
  }

  /** The runtime certainly did not take the seed: it is pending again, with the message refused, in one commit. */
  private refuseSeededTurn(attempt: ForkSeedRow, item: string, reason: string): void {
    const { store } = this.deps;
    this.writer.atomic(() => {
      this.forkSeed.release(attempt);
      const handoff = store.runtimeHandoff(this.thread);
      if (attempt.combined && handoff) {
        const { attempted: _attempted, seedReceipt: _receipt, ...rest } = handoff;
        store.setRuntimeHandoff(this.thread, rest);
      }
      this.clearUncertainSession();
      this.refuse(item, reason);
    }, true);
  }

  /**
   * After a restart with a seed in flight: a recorded message proves delivery, else a read-only confirmation of that
   * exact session. No prompt is submitted. Anything else is uncertain.
   */
  private async recoverForkSeed(): Promise<void> {
    const seed = this.forkSeed.row;
    if (seed?.state !== "attempted") return;
    const { store, now } = this.deps;
    if (this.forkSeed.recorded()) {
      this.forkSeed.consume(seed.item!, seed.run!);
      return;
    }
    const message = store.item(this.thread, seed.item!);
    if (message?.status === "running" && seed.session) {
      try {
        const adapter = await this.ensureAdapter(undefined, undefined, false, undefined, seed.session);
        if (adapter.nativeThreadId === seed.session && await adapter.confirmsMessage?.(message.item)) {
          const { dispatch: _dispatch, queue: _queue, ...data } = message.data;
          this.forkSeed.consume(message.item, seed.run!,
            () => this.writer.write({ ...message, status: "completed", ts: now(), run: seed.run!, data }));
          if (adapter.releaseIdleWriter) await this.closeAdapter().catch(() => {});
          return;
        }
      } catch { /* Unavailable or unverifiable native history proves nothing. */ }
      await this.closeAdapter().catch(() => {});
    }
    const current = store.item(this.thread, seed.item!);
    if (current?.status === "running") this.markUnknown(current, seed.run!);
    else this.forkSeed.uncertain();
  }

  /** `thread_fork_seed_settle`, S3 to S8: the person's choice for one uncertain attempt. */
  private async settleForkSeed(cmd: Extract<CommandBody, { op: "thread_fork_seed_settle" }>, ctx: CommandContext): Promise<ApplyResult> {
    const { store } = this.deps;
    if (store.forkIntent(this.thread) === undefined) throw new CommandError("unsupported_target");
    if (store.item(this.thread, cmd.item)?.kind !== "user_message") throw new CommandError("unknown_item");
    const uncertain = (): ForkSeedRow => {
      const row = this.forkSeed.row;
      if (!row || row.state === "pending") throw new CommandError("already_resolved");
      if (row.state === "attempted" && row.attempt === cmd.attempt) throw new CommandError("busy");
      if (row.attempt !== cmd.attempt || row.item !== cmd.item) throw new CommandError("already_resolved");
      return row;
    };
    uncertain();
    if (this.locked !== null) throw new CommandError("busy");
    const result = { outcome: "accepted", disposition: "applied", thread: this.thread, item: cmd.item } as const;
    this.locked = "fork_seed";
    try {
      await this.closeAdapter();
      ctx.reauthorize?.();
      this.binding = undefined;
      this.writer.atomic(() => {
        // Compared and consumed in this one transaction: a later attempt of the same message never matches.
        const row = uncertain();
        if (cmd.choice === "resend") {
          const binding = store.nativeSession(this.thread, this.info.runtime);
          if (binding) {
            const fresh = ForkSeedState.freshReservation(binding);
            store.setNativeSession(this.thread, this.info.runtime, fresh);
            this.info.nativeThread = fresh.native;
          }
          this.forkSeed.release(row);
          const handoff = store.runtimeHandoff(this.thread);
          if (row.combined && handoff) {
            const { attempted: _attempted, seedReceipt: _receipt, ...rest } = handoff;
            store.setRuntimeHandoff(this.thread, rest);
          }
        } else {
          store.setForkSeed(this.thread, null);
          if (row.combined) store.setRuntimeHandoff(this.thread, null);
          this.clearUncertainSession();
        }
        this.forkSeed.settled(row, cmd.choice);
        ctx.persist({ kind: "final", result });
      }, true);
      this.taggedHandoff = undefined;
      return result;
    } finally {
      this.locked = null;
      this.wake();
    }
  }

  /** The profile gate (§5.3) for this thread as it is now, or `undefined` when it may run. */
  private profileRefusal(): ProfileRefusal | undefined {
    return profileGate({
      thread: this.thread, runtime: this.info.runtime, mode: this.info.mode,
      header: this.deps.store.item(this.thread, "itm_thread")?.data,
    }, this.deps.profiles ?? ALL_PROFILES, this.deps.store.profiles, this.runtimeChecks());
  }

  /** The Antigravity CLI's own conditions (§10.5): a runnable version, and no rule it cannot enforce. */
  private runtimeChecks(): RuntimeChecks {
    if (!can(this.info.runtime, "runtimeGate")) return {};
    return {
      build: () => this.deps.agyUnavailable ? this.deps.agyUnavailable() : AGY_MISSING,
      rules: () => restrictiveRules(this.deps.approvalRules?.(this.adapter?.runtimeGen ?? "")) ? AGY_RULES : undefined,
    };
  }

  /** A committed approval rule change reaches the open adapter, which stops a turn it can no longer mediate. */
  rulesChanged(): void {
    this.adapter?.rulesChanged?.();
  }

  /** The gate at the final native submission, after every asynchronous preparation: a definite refusal. */
  private gatedSubmission(): StartRunResult | undefined {
    const refusal = this.profileRefusal();
    return refusal && { ok: false, code: "runtime_error", failure: refusal.failure };
  }

  /** A gate refusal before submission: the message stays queued and held, with the reason on a failed run. */
  private refuseProfile(item: string, run: string, refusal: ProfileRefusal, commit?: () => void, unsaved?: RecordBody): void {
    this.writer.atomic(() => {
      if (unsaved) this.writer.write(unsaved);
      this.writer.write({ kind: "run", item: run, run, status: "failed", ts: this.deps.now(), data: { failure: refusal.failure } });
      this.refuse(item, refusal.code, commit);
    }, true);
  }

  private canDispatchHandoff(adapter: RuntimeAdapter, input: StartRunInput): boolean {
    return !this.closed && this.deps.canDispatch() && this.deps.canWrite?.() !== false &&
      this.adapter === adapter && !adapter.isClosed &&
      this.deps.scratchAvailable?.(false) !== false &&
      (!this.deps.approvalProjectRoot || !!this.deps.approvalProjectRoot()) &&
      (input.message.origin !== "user" || this.deps.activeAttachmentSender?.(input.message.from) !== false);
  }

  private commitHandoff(receipt: HandoffReceipt, commit?: () => void): void {
    if (this.deps.store.runtimeHandoff(this.thread)?.epoch !== receipt.epoch) {
      commit?.();
      return;
    }
    const binding = this.binding;
    const item = `itm_${base32(sha256(canonicalBytes(["bosun/runtime-handoff/v0", this.thread, receipt.epoch]))).slice(0, 26)}`;
    const now = this.deps.now();
    this.writer.atomic(() => {
      commit?.();
      this.writer.write({
        item, kind: "notice", status: "completed", ts: now,
        data: { code: "runtime_handoff", level: receipt.workspace === "same" ? "info" : "warning",
          runtimeEpoch: receipt.epoch, method: receipt.method, workspace: receipt.workspace },
      });
      this.deps.store.setRuntimeHandoff(this.thread, null);
      if (binding) {
        const { handoffUncertain: _uncertain, ...confirmed } = binding;
        this.saveBinding({ ...confirmed, position: receipt.position, lastActiveAt: now });
      }
    }, true);
    if (binding) {
      const { handoffUncertain: _uncertain, ...confirmed } = binding;
      this.binding = { ...confirmed, position: receipt.position, lastActiveAt: now };
    }
    this.taggedHandoff = undefined;
  }

  private async changeSettings(cmd: Extract<CommandBody, { op: "thread_settings" }>, ctx: CommandContext): Promise<ApplyResult> {
    if (this.deps.store.isImportedThread(this.thread)) throw new CommandError("denied");
    if (profilesEnforced() && this.profileSettings(cmd, ctx)) return { outcome: "accepted", disposition: "applied" };
    // Starting a native turn may yield before its first run record. Let its handoff settle so
    // the notice can name that run when accepted, or the previous one if it was refused.
    while (this.starting && !this.activeRun) await this.starting.catch(() => {});
    if (this.closed || this.deps.canWrite?.() === false) throw new CommandError("busy");
    const current = this.runSettings() ?? { model: this.info.model, effort: null, fast: false };
    const next = resolveSettings(this.deps.models?.(), cmd, current);
    const result = { outcome: "accepted", disposition: "applied" } as const;
    if (current.model === next.model && current.effort === next.effort && current.fast === next.fast) return result;
    // These adapters apply overrides on native turn start while retaining their session; the Antigravity CLI sets the
    // model and thought level again before every prompt.
    if (!can(this.info.runtime, "liveSettings")) {
      throw new CommandError("unsupported_setting");
    }
    const after = this.activeRun ?? this.deps.store.latestRun(this.thread);
    const notice: RecordBody = {
      kind: "notice", item: defaultNewId("ntc"), status: "completed", ts: this.deps.now(),
      data: { code: "settings_changed", ...next, after },
    };
    if (this.writer.measure(notice) > this.writer.maxBytes) throw new CommandError("too_large");
    this.writer.write(notice, () => {
      this.deps.store.updateThreadSettings(this.thread, this.info.model ? { model: this.info.model } : {}, next);
      ctx.persist({ kind: "final", result });
    });
    return result;
  }

  // ── commands ───────────────────────────────────────────────────────────────

  /** Apply one verified client command. Throws CommandError on rejection. */
  async apply(cmd: Exclude<CommandBody, { op: "thread_create" | "thread_continue_import" | "thread_fork" }>, ctx: CommandContext): Promise<ApplyResult> {
    switch (cmd.op) {
      case "thread_fork_seed_settle":
        return this.settleForkSeed(cmd, ctx);
      case "session_restart":
        return this.restartSession(ctx);
      case "thread_settings":
        return this.changeSettings(cmd, ctx);
      case "thread_runtime_switch":
        return this.switchRuntime(cmd, ctx);
      case "limit_resume":
        return this.limit.apply(cmd, ctx);
      case "send":
        return this.send(cmd, ctx);
      case "artifact_reply":
        return this.applyArtifactReply(cmd, ctx);
      case "artifact_delete":
        return this.applyArtifactDelete(cmd, ctx);
      case "interrupt": {
        const adapter = this.adapter;
        if (!adapter || adapter.activeRunId !== cmd.run) throw new CommandError("stale_run");
        if (this.taskSession?.run === cmd.run) this.taskSession.cancel.abort();
        this.interruptedRecallRuns.add(cmd.run);
        return this.nativeCommand(ctx, { outcome: "accepted", disposition: "applied", run: cmd.run },
          () => adapter.interrupt({ run: cmd.run, force: cmd.force }), adapter);
      }
      case "queue_edit":
        return this.queueEdit(cmd, ctx);
      case "approve": {
        this.checkBindingEpoch(cmd.request, cmd.bind);
        const applied = { outcome: "accepted", disposition: "applied" } as const;
        if (this.taskApproval.resolve(cmd, ctx.from, () => ctx.persist({ kind: "final", result: applied }))) return applied;
        const adapter = this.adapter;
        if (!adapter) throw new CommandError("unknown_request");
        return this.nativeCommand(ctx, { outcome: "accepted", disposition: "applied" }, () => adapter.resolveApproval({
          request: cmd.request, decision: cmd.decision, bind: cmd.bind, scope: cmd.scope, by: ctx.from,
          ...(cmd.planHash !== undefined ? { planHash: cmd.planHash } : {}),
          ...(cmd.mode !== undefined ? { mode: cmd.mode } : {}),
          ...(cmd.feedback !== undefined ? { feedback: cmd.feedback } : {}),
          ...(ctx.authorization && { authorization: ctx.authorization }),
          ...(ctx.reauthorize && { reauthorize: () => {
            try {
              ctx.reauthorize!();
            } catch (error) {
              // The adapter has not sent the native reply. Record a definite refusal.
              if (error instanceof ProtocolError || error instanceof CommandError) {
                ctx.persist({ kind: "final", result: { outcome: "rejected", reason: resultReason(error.code) } });
              }
              throw error;
            }
          } }),
        }), adapter);
      }
      case "answer": {
        this.checkBindingEpoch(cmd.request, cmd.bind, cmd.item);
        if (cmd.decline) this.checkDeclinable(cmd.item, cmd.request, cmd.bind);
        const adapter = this.adapter;
        if (!adapter) throw new CommandError("stale_question");
        const run = adapter.activeRunId;
        const result = await this.nativeCommand(ctx, { outcome: "accepted", disposition: "applied", item: cmd.item }, () => adapter.answer({
          item: cmd.item, request: cmd.request, bind: cmd.bind, answer: cmd.answer, origin: "user", by: ctx.from,
          ...(cmd.decline && { decline: cmd.decline }),
        }), adapter);
        if (result.outcome === "accepted" && run) this.deps.taskAnswered?.(run, adapter.runtimeGen, cmd.request, cmd.item);
        return result;
      }
    }
  }

  private checkBindingEpoch(request: string, bind: unknown, item?: string) {
    const { store } = this.deps;
    const current = item ? store.item(this.thread, item)
      : PENDING_KINDS.flatMap(kind => store.items(this.thread, kind)).find(body => body.data.request === request && body.data.bind === bind);
    if (current && current.data.request === request && (current.data.runtimeEpoch ?? 0) !== this.runtimeEpoch) {
      throw new CommandError(item ? "stale_question" : "bind_mismatch");
    }
  }

  /** A decline is accepted only for the waiting card that offers it, whatever its adapter would make of an empty answer. */
  private checkDeclinable(item: string, request: string, bind: string) {
    const card = this.deps.store.item(this.thread, item);
    if (card?.status === "waiting" && card.data.request === request && card.data.bind === bind && card.data.declinable !== true) {
      throw new CommandError("invalid_answer", "this question cannot be declined");
    }
  }

  private async nativeCommand(ctx: CommandContext, accepted: ApplyResult, submit: () => Promise<CommandResult>, adapter: RuntimeAdapter): Promise<ApplyResult> {
    ctx.persist({ kind: "handoff", accepted });
    const result = await submit();
    if (!result.ok) {
      if (result.failure?.class === "transport_error") return unknownDisposition(accepted);
      ctx.persist({ kind: "final", result: { outcome: "rejected", reason: resultReason(result.code) } });
      this.checked(adapter, result);
    }
    ctx.persist({ kind: "final", result: accepted });
    return accepted;
  }

  async applyTaskSend(
    cmd: Pick<Extract<CommandBody, { op: "send" }>, "text" | "delivery" | "expectedRun" | "refs">,
    ctx: CommandContext,
    task: { parent: string; origin: "agent" | "user"; followUp: boolean; attemptFence?: string },
  ): Promise<ApplyResult> {
    if (cmd.delivery === "steer" && this.adapter?.runtime !== CODEX.id) throw new CommandError("runtime_unavailable");
    return this.send({ op: "send", thread: this.thread, ...cmd }, ctx, task);
  }

  private async applyArtifactReply(
    cmd: Extract<CommandBody, { op: "artifact_reply" }>,
    ctx: CommandContext,
  ): Promise<ApplyResult> {
    if (this.deps.store.isImportedThread(this.thread)) throw new CommandError("read_only_thread");
    if ((await this.deps.isArchived?.()) || this.deps.store.item(this.thread, "itm_thread")?.data.archived === true) {
      throw new CommandError("thread_archived");
    }
    const service = this.deps.artifacts;
    if (!service) throw new CommandError("unavailable");
    const artifact = service.get(this.thread, cmd.artifact);
    if (!artifact) throw new CommandError("not_found");
    if (artifact.state === "deleted") throw new CommandError("artifact_deleted");
    if (!artifact.replies) throw new CommandError("invalid");
    if (cmd.version > artifact.version) throw new CommandError("invalid");

    let prompt: string;
    try {
      prompt = formatArtifactReplyPrompt({
        title: artifact.title,
        artifact: artifact.artifact,
        version: cmd.version,
        ...(cmd.text !== undefined && { text: cmd.text }),
        ...(cmd.data !== undefined && { data: cmd.data }),
      });
    } catch (error) {
      throw new CommandError(error instanceof ProtocolError ? error.code : "invalid");
    }

    const delivery =
      this.activeRun !== null || this.locked !== null || this.opening !== null || this.starting !== undefined ||
      this.pendingQueue().length > 0 || this.limit.waiting
        ? "queue"
        : "new";
    const res = await this.send(
      { op: "send", thread: this.thread, text: prompt, delivery },
      ctx,
      undefined,
      { kind: "artifact", artifact: cmd.artifact, version: cmd.version },
    );
    return { ...res, thread: this.thread };
  }

  private applyArtifactDelete(
    cmd: Extract<CommandBody, { op: "artifact_delete" }>,
    ctx: CommandContext,
  ): ApplyResult {
    if (this.deps.store.isImportedThread(this.thread)) throw new CommandError("read_only_thread");
    const service = this.deps.artifacts;
    if (!service) throw new CommandError("unavailable");
    const applied: ApplyResult = { outcome: "accepted", disposition: "applied", thread: this.thread, item: cmd.artifact };
    try {
      service.delete(this.thread, cmd.artifact, {
        deletedBy: ctx.from,
        commit: () => ctx.persist({ kind: "final", result: applied }),
        allowUserDeleteInReadOnly: true,
      });
    } catch (error) {
      if (error instanceof ArtifactError) {
        throw new CommandError(error.code === "read_only" ? "read_only_thread" : error.code);
      }
      throw error;
    }
    return applied;
  }

  private async send(
    cmd: Extract<CommandBody, { op: "send" }>, ctx: CommandContext,
    task?: { parent: string; origin: "agent" | "user"; followUp: boolean; attemptFence?: string },
    via?: ArtifactMessageVia,
  ): Promise<ApplyResult> {
    const item = userMessageItemId(ctx);
    const existing = this.deps.store.item(this.thread, item);
    if (existing) {
      // Older databases may already contain a message without durable command progress.
      const run = existing.run ?? (existing.data.dispatch as { run?: string } | undefined)?.run;
      if (existing.status === "completed") {
        return { outcome: "accepted", disposition: existing.data.delivery === "steer" ? "applied" : "dispatched", item, ...(run && { run }) };
      }
      if (existing.status === "running" || dispatchState(existing) === "unknown") return unknownDisposition({ item, ...(run && { run }) });
      return { outcome: "accepted", disposition: "queued", item };
    }
    try { checkSendNotAfterAdmission(cmd.notAfter, this.deps.now()); }
    catch (error) { throw new CommandError(error instanceof ProtocolError ? error.code : "invalid"); }
    if (this.deps.scratchAvailable?.(true) === false) throw new CommandError("unavailable");
    if (this.limit.waiting && cmd.delivery === "steer") throw new CommandError("limited");
    const held = () => this.limit.waiting || this.forkSeed.unsettled;
    const delivery = held() && cmd.delivery !== "steer" ? "queue" : cmd.delivery;
    const message: UserInput = {
      item, text: cmd.text, origin: task ? task.origin : "user",
      from: task?.origin === "agent" ? task.parent : ctx.from,
      ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
      ...(cmd.refs ? { refs: cmd.refs } : {}),
      ...(via ? { via } : {}),
    };
    const binding = {
      ...(cmd.notAfter !== undefined && { notAfter: cmd.notAfter }),
      ...(task?.followUp && { taskFollowUp: true }),
      ...(task?.attemptFence && { clientTaskAttempt: task.attemptFence }),
    };
    const pending = this.pendingBody(message, delivery, this.nextPosition());
    Object.assign(pending.data, binding);
    this.checkMessageSize(pending);
    if (cmd.delivery === "steer") {
      return this.steer(pending, cmd.expectedRun!, ctx, false);
    }
    if (delivery === "new" && (this.activeRun !== null || this.locked !== null || this.starting !== undefined)) {
      throw new CommandError("busy");
    }
    // Non-blocking fast path: text-only queued messages persist immediately without ever
    // awaiting adapter open, startRun, or an in-flight background dispatchNext().
    if (delivery === "queue" && !message.attachments?.length) {
      if (isSendNotAfterExpired(cmd.notAfter, this.deps.now())) throw new CommandError("expired");
      return this.enqueueImmediate(message, delivery, binding, ctx);
    }
    const prepared = message.attachments?.length ? await this.prepare(message) : undefined;
    try {
      this.requireAttachmentAuthority(prepared, ctx.from);
      if (isSendNotAfterExpired(cmd.notAfter, this.deps.now())) throw new CommandError("expired");
      if (delivery === "new" && this.pendingQueue().length === 0 && this.deps.canDispatch()) {
        const res = await this.dispatch(message, "new", ctx, true, prepared, cmd.notAfter);
        if (res) return res;
      }
      if (isSendNotAfterExpired(cmd.notAfter, this.deps.now())) throw new CommandError("expired");
      this.requireAttachmentAuthority(prepared, ctx.from);
      return this.enqueueImmediate(message, held() || delivery !== "new" ? "queue" : "new", binding, ctx);
    } finally {
      if (prepared && !prepared.retained) await prepared.release();
    }
  }

  /** Synchronously persist a pending queued message and trigger detached background dispatch. */
  private enqueueImmediate(
    message: UserInput,
    delivery: "new" | "queue",
    binding: Record<string, unknown>,
    ctx: CommandContext,
  ): ApplyResult {
    const result = { outcome: "accepted", disposition: "queued", item: message.item } as const;
    const queuedBody = this.pendingBody(message, delivery, this.nextPosition());
    this.writer.write({ ...queuedBody, data: { ...queuedBody.data, ...binding } },
      () => ctx.persist({ kind: "final", result }));
    void this.dispatchNext();
    return result;
  }

  private prepare(message: UserInput) {
    if (!this.deps.prepareInput) throw new CommandError("attachment_unavailable");
    return this.deps.prepareInput(message);
  }

  private requireAttachmentAuthority(prepared: PreparedAttachments | undefined, device: string): void {
    if (prepared && this.deps.activeAttachmentSender?.(device) === false) throw new CommandError("unauthorized");
  }

  private retain(prepared: PreparedAttachments | undefined, run: string): void {
    if (!prepared) return;
    const done = this.doneByRun.get(run);
    if (!done) return;
    prepared.retained = true;
    this.attachmentInputs.add(prepared);
    const cleanup = async () => {
      await prepared.release();
      this.attachmentInputs.delete(prepared);
    };
    void done.then(cleanup, cleanup);
  }

  private pendingBody(m: UserInput, delivery: "new" | "queue" | "steer", position: number): RecordBody {
    return {
      item: m.item, kind: "user_message", ts: this.deps.now(), status: "pending",
      data: {
        text: m.text, origin: m.origin, from: m.from, delivery, queue: { position },
        ...(m.attachments ? { attachments: m.attachments } : {}),
        ...(m.refs ? { refs: m.refs } : {}),
        ...(m.via ? { via: m.via } : {}),
      },
    };
  }

  private nextPosition(): number {
    return Math.max(0, ...this.pendingQueue().map(queuePosition)) + 1;
  }

  private checkMessageSize(body: RecordBody): void {
    // Reserve the largest required fields from both adapter output and future queue/dispatch records.
    // Native hints are optional, and writer.ts drops them before it can lose authoritative content.
    const max = Number.MAX_SAFE_INTEGER;
    const run = "r".repeat(128);
    const message = toInput(body);
    const fields = {
      text: message.text, from: message.from, origin: message.origin,
      attachments: message.attachments ?? [], refs: message.refs ?? [],
      ...(message.via ? { via: message.via } : {}),
    };
    const base = { ...body, ts: max };
    const hasDeadline = readSendNotAfter(body.data) !== undefined;
    const queue = { ...fields, delivery: "queue", queue: { position: max },
      ...(hasDeadline && { notAfter: max }),
      ...(body.data.taskFollowUp === true && { taskFollowUp: true }),
      ...(typeof body.data.clientTaskAttempt === "string" && { clientTaskAttempt: body.data.clientTaskAttempt }),
    };
    const versions: RecordBody[] = [
      { ...base, status: "cancelled", data: { ...queue, ...(hasDeadline && { reason: "expired" }), dispatch: { state: "unknown", run, at: max } } },
      { ...base, status: "pending", data: { ...queue, dispatch: { state: "refused", reason: "runtime_unavailable", at: max, action: "session_restart" } } },
      { ...base, status: "running", data: { ...queue, dispatch: { state: "dispatching", run, at: max } } },
      { ...base, run, status: "completed", data: { ...fields, delivery: "steer" } },
    ];
    if (versions.some((v) => this.writer.measure(v, true) > this.writer.maxBytes)) throw new CommandError("too_large");
  }

  private async queueEdit(cmd: Extract<CommandBody, { op: "queue_edit" }>, ctx: CommandContext): Promise<ApplyResult> {
    const current = this.deps.store.item(this.thread, cmd.queuedItem);
    if (!current || current.kind !== "user_message") throw new CommandError("unknown_item");
    if (typeof current.data.taskResultRuntimeGen === "string") throw new CommandError("denied");
    if (this.locked === cmd.queuedItem) throw new CommandError("already_dispatched");
    const state = dispatchState(current);
    const unknown = current.status === "waiting" && state === "unknown";
    if (current.status === "cancelled") {
      throw new CommandError(current.data.reason === "expired" ? "expired" : "cancelled");
    }
    if (current.status !== "pending" && !unknown) throw new CommandError("already_dispatched");
    const now = this.deps.now();
    if (isSendNotAfterExpired(readSendNotAfter(current.data), now)) {
      if (unknown) {
        if (cmd.action === "retry") throw new CommandError("expired");
        if (cmd.action !== "cancel") throw new CommandError("already_dispatched");
      } else {
        this.expireQueued(current, () => ctx.persist({ kind: "final", result: { outcome: "rejected", reason: "expired" } }));
        void this.dispatchNext();
        throw new CommandError("expired");
      }
    }
    const applied: ApplyResult = { outcome: "accepted", disposition: "applied", item: current.item };
    const persist = () => ctx.persist({ kind: "final", result: applied });
    switch (cmd.action) {
      case "text": {
        if (unknown) throw new CommandError("already_dispatched");
        const next = { ...current, ts: now, data: { ...current.data, text: cmd.text } };
        this.checkMessageSize(next);
        this.writer.write(next, persist);
        return applied;
      }
      case "cancel":
        this.writer.atomic(() => {
          if (this.deps.store.sessionReplacement(this.thread)?.turn?.item === current.item) {
            this.deps.store.setSessionReplacement(this.thread, null);
          }
          this.writer.write({ ...current, ts: now, status: "cancelled" }, persist);
        }, true);
        void this.dispatchNext();
        return applied;
      case "retry": {
        // The message whose seed delivery is unknown waits for the choice about the seed.
        if (unknown && this.forkSeed.row?.state === "uncertain" && this.forkSeed.row.item === current.item) {
          throw new CommandError("busy");
        }
        const { dispatch: _dropped, ...data } = current.data;
        if (state === "refused" || unknown) this.writer.write({ ...current, ts: now, status: "pending", data }, persist);
        else persist();
        void this.dispatchNext();
        return applied;
      }
      case "promote":
        if (typeof current.data.clientTaskAttempt === "string") throw new CommandError("denied");
        if (this.limit.waiting) throw new CommandError("limited");
        if (unknown) throw new CommandError("already_dispatched");
        this.checkMessageSize(current);
        return this.steer(current, cmd.expectedRun, ctx, true);
    }
  }

  private dispatching(body: RecordBody, run: string): RecordBody {
    const at = this.deps.now();
    return { ...body, ts: at, status: "running", data: { ...body.data, dispatch: { state: "dispatching", run, at } } };
  }

  private async steer(base: RecordBody, run: string, ctx: CommandContext, promote: boolean): Promise<ApplyResult> {
    if (this.deps.scratchAvailable?.(true) === false) throw new CommandError("unavailable");
    if (this.limit.waiting) throw new CommandError("limited");
    const adapter = this.adapter;
    if (!adapter || adapter.activeRunId !== run) throw new CommandError("stale_run");
    if (this.locked !== null) throw new CommandError("busy");
    const item = base.item;
    const accepted = { outcome: "accepted", disposition: "applied", item, run } as const;
    const seed = this.dispatching(base, run);
    const handoff = { kind: "handoff", accepted, seed } as const;
    const recordIntent = () => ctx.persist(handoff);
    const settle = (result: CommandDisposition) => () => ctx.persist({ kind: "final", result });
    this.locked = item;
    let prepared: PreparedAttachments | undefined;
    try {
      const input = toInput(base);
      if (input.attachments?.length) prepared = await this.prepare(input);
      this.requireAttachmentAuthority(prepared, ctx.from);
      this.requireAttachmentAuthority(prepared, input.from);
      if (this.closed || this.adapter !== adapter || adapter.activeRunId !== run) throw new CommandError("stale_run");
      if (this.deps.approvalProjectRoot && !this.deps.approvalProjectRoot()) throw new CommandError("unavailable");
      const refusal = this.profileRefusal();
      if (refusal) {
        // As for a prompt: the message stays undelivered in the queue, held, beside a failed run with the gate's failure.
        this.refuseProfile(item, defaultNewId("run"), refusal, settle({ outcome: "rejected", reason: refusal.code as "denied" }),
          promote ? undefined : { ...base, ts: this.deps.now(), data: { ...base.data, delivery: "queue" } });
        throw refusal;
      }
      if (isSendNotAfterExpired(readSendNotAfter(base.data), this.deps.now())) {
        if (promote) this.expireQueued(base, settle({ outcome: "rejected", reason: "expired" }));
        throw new CommandError("expired");
      }
      // Keep a direct steer private until it is delivered or definitely needs reconciliation.
      if (promote) this.writer.write(seed, recordIntent);
      else recordIntent();
      let result: CommandResult;
      try {
        const scratch = this.deps.scratchAvailable;
        result = await adapter.steer({ expectedRun: run, message: prepared?.message ?? input,
          ...(scratch && { canDispatch: () => scratch(true) || "unavailable" }),
        });
      } catch {
        result = { ok: false, code: "runtime_error", failure: { class: "transport_error", retryable: false, message: "Delivery unknown" } };
      }
      const current = this.deps.store.item(this.thread, item);
      if (current?.status === "completed") {
        this.retain(prepared, run);
        settle(accepted)();
        return accepted;
      }
      if (!result.ok && result.failure?.class !== "transport_error") {
        const reject = settle({ outcome: "rejected", reason: resultReason(result.code) });
        if (promote) this.writer.write({ ...base, ts: this.deps.now() }, reject);
        else reject();
        this.checked(adapter, result);
      }
      const uncertain = unknownDisposition(accepted);
      this.retain(prepared, run);
      this.markUnknown(current ?? seed, run, settle(uncertain));
      return uncertain;
    } finally {
      this.locked = null;
      if (prepared && !prepared.retained) await prepared.release();
      void this.dispatchNext();
    }
  }

  /**
   * Hand a claimed task result to the active turn instead of waiting for it to end. Codex joins a steered
   * message to the running turn (`same_turn`). A Claude steer would cut the reply short, so Claude takes a result
   * only once its reply has ended and the run stays open for native background work alone: the result is queued
   * behind that reply, and the answer to it is the receipt. The item is written as `dispatching` before the native
   * call, so a crash leaves it delivery-unknown and the claim uncertain. A definite refusal returns it to the
   * queue under the same claim, where the next run picks it up as before.
   */
  private steerTaskResult(): void {
    const adapter = this.adapter;
    const run = adapter?.activeRunId;
    const behind = adapter?.runtime === CLAUDE.id && adapter.awaitingBackground === true;
    if (!adapter || !run || (adapter.runtime !== CODEX.id && !behind) || adapter.isClosed || this.closed || this.locked !== null ||
        this.fetchingQueued || this.limit.held || this.limit.waiting || !this.deps.canDispatch() ||
        this.deps.store.sessionReplacement(this.thread) || this.deps.scratchAvailable?.(true) === false ||
        (this.deps.approvalProjectRoot && !this.deps.approvalProjectRoot()) || this.profileRefusal()) return;
    const gen = adapter.runtimeGen;
    const queue = this.pendingQueue();
    // Behind a Claude reply the result starts the session's next turn, so it never passes a user's queued message.
    const base = (behind ? queue.slice(0, 1) : queue).find(body => body.data.taskResultRuntimeGen === gen &&
      dispatchState(body) === undefined && !this.resultSteerRefused.has(run + " " + body.item));
    const attempt = base?.data.taskResultAttempt;
    if (!base || typeof attempt !== "string" || !this.deps.taskTools?.mayInject(attempt, this.taskDeliverySession())) return;
    const message = toInput(base);
    if (message.attachments?.length || isSendNotAfterExpired(readSendNotAfter(base.data), this.deps.now())) return;
    try { this.checkMessageSize(base); } catch { return; }
    const item = base.item;
    const seed = this.dispatching(base, run);
    this.locked = item;
    this.writer.write(seed);
    const scratch = this.deps.scratchAvailable;
    void (async () => {
      let result: CommandResult;
      try {
        result = await adapter.steer({ expectedRun: run, message, ...(behind && { behind }),
          ...(scratch && { canDispatch: () => scratch(true) || "unavailable" }),
        });
      } catch {
        result = { ok: false, code: "runtime_error", failure: { class: "transport_error", retryable: false, message: "Delivery unknown" } };
      }
      const current = this.deps.store.item(this.thread, item);
      if (current?.status === "completed" && behind && adapter.activeRunId === run) {
        const queued = this.queuedResults.get(run) ?? { gen, items: [] };
        queued.items.push(item);
        this.queuedResults.set(run, queued);
      } else if (current?.status === "completed") {
        // The receipt is recorded with the delivered item; this only settles a claim left without one.
        this.deps.taskTools?.nativeReceipt(this.thread, gen, item, "uncertain");
      } else if (current?.status === "running" && !result.ok && result.failure?.class !== "transport_error") {
        this.resultSteerRefused.add(run + " " + item);
        this.writer.write({ ...base, ts: this.deps.now() });
        if (result.code === "closed") this.evict(adapter);
      } else if (current) {
        this.markUnknown(current, run, () => this.deps.taskTools?.nativeReceipt(this.thread, gen, item, "uncertain"));
      }
    })().catch(() => {
      this.deps.log(`task result steer error thread=${this.thread}`);
    }).finally(() => {
      if (this.locked === item) this.locked = null;
      void this.dispatchNext();
    });
  }

  /** Recover a durable native submission with or without an emitted authoritative user item. */
  recoverHandoff(handoff: Handoff): CommandDisposition {
    if (handoff.restart) return this.deps.store.item(this.thread, this.replacementNotice(handoff.restart))
      ? handoff.accepted : unknownDisposition({});
    if (handoff.limit) {
      const run = this.deps.store.item(this.thread, handoff.limit.run);
      return run?.data.trigger === "limit_resume" ? handoff.accepted : unknownDisposition(handoff.limit);
    }
    const item = handoff.accepted.item;
    const current = item ? this.deps.store.item(this.thread, item) : null;
    if (handoff.seed && current?.status === "completed") return handoff.accepted;
    const retry = this.deps.store.sessionReplacement(this.thread)?.turn;
    if (retry && !retry.attempted && retry.item === item && current?.status === "pending") {
      return { outcome: "accepted", disposition: "queued", item, run: retry.run };
    }
    const seed = current ?? handoff.seed;
    if (handoff.seed && seed?.kind === "user_message") this.markUnknown(seed, handoff.accepted.run);
    return unknownDisposition(handoff.accepted);
  }

  // ── queue dispatch (§5.4) ──────────────────────────────────────────────────

  private pendingQueue(): RecordBody[] {
    return this.deps.store
      .items(this.thread, "user_message", "pending")
      .sort((a, b) => queuePosition(a) - queuePosition(b));
  }

  /** Dispatch boundary: when no run is active, the first pending item starts a run (unless the queue is paused). */
  async dispatchNext(reopen = true): Promise<void> {
    if (this.closed) return;
    if (this.activeRun !== null) {
      this.steerTaskResult();
      return;
    }
    if (this.dispatchingQueue) {
      this.redispatchNext = this.redispatchNext === false ? false : reopen;
      return;
    }
    this.dispatchingQueue = true;
    let head: RecordBody | undefined;
    try {
      if (!this.locked && this.activeRun === null && this.adapter?.releaseIdleWriter) {
        await this.adapter.releaseIdleWriter().catch(() => {
          this.deps.log(`idle native writer release failed thread=${this.thread}`);
        });
      }
      if (this.activeRun !== null) {
        this.steerTaskResult();
        return;
      }
      if (this.closed || this.limit.held || this.forkSeed.unsettled || this.locked || this.fetchingQueued ||
          this.starting !== undefined || this.folderRetry || this.activeRun !== null || !this.deps.canDispatch()) return;
      this.resultSteerRefused.clear();
      head = this.pendingQueue()[0];
      while (head && head.data.taskFollowUp !== true && dispatchState(head) !== "refused") {
        if (isSendNotAfterExpired(readSendNotAfter(head.data), this.deps.now())) {
          this.expireQueued(head);
          head = this.pendingQueue()[0];
          continue;
        }
        break;
      }
      if (!head || head.data.taskFollowUp === true || dispatchState(head) === "refused") return; // paused until an explicit retry
      const resultGen = head.data.taskResultRuntimeGen;
      if (typeof resultGen === "string" && this.adapter?.runtimeGen !== resultGen) {
        const refusedItem = head.item;
        this.writer.write({ ...head, status: "cancelled", ts: this.deps.now() },
          () => this.deps.taskTools?.nativeReceipt(this.thread, resultGen, refusedItem, "refused"));
        this.redispatchNext = this.redispatchNext === false ? false : reopen;
        return;
      }
      const message = toInput(head);
      let prepared: PreparedAttachments | undefined;
      try {
        if (message.attachments?.length) {
          this.fetchingQueued = true;
          try { prepared = await this.prepare(message); } finally { this.fetchingQueued = false; }
        }
        await this.dispatch(message, head.data.delivery === "new" ? "new" : "queue", undefined, reopen, prepared);
      } catch (error) {
        if (error instanceof CommandError && (error.code === "attachment_unavailable" || error.code === "unauthorized") && !this.locked) {
          this.refuse(head.item, error.code);
        } else {
          this.deps.log(`dispatch error thread=${this.thread} error=${error instanceof Error ? error.name : "error"}`);
        }
      } finally {
        if (prepared && !prepared.retained) await prepared.release();
      }
    } finally {
      this.dispatchingQueue = false;
      const nextReopen = this.redispatchNext;
      this.redispatchNext = null;
      if (!this.closed) {
        if (nextReopen !== null) {
          void this.dispatchNext(nextReopen);
        } else if (head && this.activeRun === null && this.locked === null && this.deps.canDispatch()) {
          const next = this.pendingQueue()[0];
          if (next && next.item !== head.item && next.data.taskFollowUp !== true && dispatchState(next) !== "refused") {
            void this.dispatchNext(reopen);
          }
        }
      }
    }
  }

  /** Hand one message to the runtime. A fresh command has not persisted an item yet. */
  private async dispatch(message: UserInput, delivery: "new" | "queue", ctx?: CommandContext, reopen = true,
    prepared?: PreparedAttachments, notAfter?: number): Promise<ApplyResult | null> {
    this.requireAttachmentAuthority(prepared, message.from);
    const { store } = this.deps;
    const importedHandoff = store.runtimeHandoff(this.thread)?.imported === true;
    const nativeFirstTurn = this.nativeImportFirstTurn();
    const codexFirstTurn = nativeFirstTurn && this.info.runtime === CODEX.id;
    const reserved = store.sessionReplacement(this.thread);
    const retry = reserved?.turn;
    if (reserved && (!retry || retry.item !== message.item || retry.attempted)) return null;
    let adapter: RuntimeAdapter | undefined;
    const releaseUnusedImport = async () => {
      if (adapter && this.adapter === adapter && !adapter.activeRunId && this.nativeImportFirstTurn()) {
        await this.closeAdapter().catch(() => {});
      }
    };
    let importAuthority: (() => boolean) | void = undefined;
    let importAuthorityExpired = false;
    const canDispatchImport = () => {
      if (importAuthority?.() === false) importAuthorityExpired = true;
      return !importAuthorityExpired;
    };
    let replace: SessionFailure | undefined = reserved && reserved.reason !== "user_requested" ? reserved.reason : undefined;
    try {
      if (nativeFirstTurn || this.deps.importNativePending?.()) {
        if (this.locked !== null) return null;
        this.locked = message.item;
        try { importAuthority = await this.deps.prepareImportedNative?.(message); }
        finally { this.locked = null; }
      }
      if (codexFirstTurn && !importAuthority) throw new CommandError("unavailable");
      if (!reserved) {
        adapter = await this.ensureAdapter(undefined, undefined, false, importAuthority ? canDispatchImport : undefined);
        if (!nativeFirstTurn) replace = adapter.rolloverReason?.(this.binding?.turns ?? 0) ?? (this.binding?.nearLimit ? "session_size" : undefined);
        if (this.binding && adapter.activeAccount && this.billingAdapters.get(adapter)?.admission.mode !== "api_key") {
          const account = await adapter.activeAccount().catch(() => { throw new CommandError("runtime_unavailable"); });
          if (account !== this.binding.account) throw new CommandError("runtime_unavailable");
        }
        if (nativeFirstTurn && this.deps.activeAttachmentSender?.(message.from) === false) throw new CommandError("unavailable");
        if (!canDispatchImport()) throw new CommandError("unavailable");
      }
    } catch (error) {
      if (codexFirstTurn) await releaseUnusedImport();
      if (error instanceof NativeSessionMissing && !nativeFirstTurn) {
        replace = error.reason;
      } else {
        const reason = error instanceof CommandError ? error.code : "runtime_unavailable";
        if (reason === "not_readable" || reason === "busy") {
          if (ctx) throw error;
          this.folderRetry ??= setTimeout(() => {
            this.folderRetry = undefined;
            this.wake();
          }, 2_000).unref();
          return null;
        }
        const billingUnavailable = error instanceof RuntimeBillingUnavailable;
        const failedImport = !billingUnavailable && (importedHandoff || (nativeFirstTurn && reason !== "unavailable"));
        if (ctx) throw failedImport ? new CommandError("runtime_error") : error;
        const head = store.item(this.thread, message.item);
        const resultGen = head?.data.taskResultRuntimeGen;
        if (head?.status === "pending" && typeof resultGen === "string") {
          this.writer.write({ ...head, status: "cancelled", ts: this.deps.now() },
            () => this.deps.taskTools?.nativeReceipt(this.thread, resultGen, head.item, "refused"));
        } else if (error instanceof ProfileRefusal) {
          this.refuseProfile(message.item, defaultNewId("run"), error);
        } else if (billingUnavailable) {
          this.refuseBilling(message.item, defaultNewId("run"));
        } else this.refuse(message.item, failedImport ? "runtime_error" : reason);
        return null;
      }
    }
    if (this.closed || this.limit.held || this.forkSeed.unsettled || this.locked !== null || this.adapter !== (adapter ?? null) ||
        !this.deps.canDispatch() || adapter?.activeRunId) {
      if (codexFirstTurn) await releaseUnusedImport();
      return null;
    }
    const latest = this.pendingQueue()[0];
    if (ctx ? latest !== undefined : latest?.item !== message.item || dispatchState(latest) === "refused") {
      if (codexFirstTurn) await releaseUnusedImport();
      return null;
    }
    const base = latest ?? (() => {
      const body = this.pendingBody(message, delivery, this.nextPosition());
      return notAfter !== undefined ? { ...body, data: { ...body.data, notAfter } } : body;
    })();
    const deadline = readSendNotAfter(base.data) ?? notAfter;
    if (isSendNotAfterExpired(deadline, this.deps.now())) {
      if (codexFirstTurn) await releaseUnusedImport();
      if (ctx) throw new CommandError("expired");
      this.expireQueued(base);
      void this.dispatchNext(reopen);
      return null;
    }
    const clientAttempt = base.data.clientTaskAttempt;
    // The same check again at the runtime's final boundary, so a cancel recorded meanwhile writes nothing.
    const taskInputOpen = typeof clientAttempt === "string"
      ? () => !!this.deps.canDispatchTaskInput?.(clientAttempt) : undefined;
    if (typeof clientAttempt === "string" && !this.deps.canDispatchTaskInput?.(clientAttempt)) {
      if (codexFirstTurn) await releaseUnusedImport();
      this.writer.write({ ...base, status: "cancelled", ts: this.deps.now() });
      void this.dispatchNext(reopen);
      return null;
    }
    const resultGen = base.data.taskResultRuntimeGen;
    const resultAttempt = base.data.taskResultAttempt;
    if (typeof resultGen === "string" && (replace || adapter?.runtimeGen !== resultGen ||
        typeof resultAttempt !== "string" || !this.deps.taskTools?.mayInject(resultAttempt, this.taskDeliverySession()))) {
      if (codexFirstTurn) await releaseUnusedImport();
      this.writer.write({ ...base, status: "cancelled", ts: this.deps.now() },
        () => this.deps.taskTools?.nativeReceipt(this.thread, resultGen, base.item, "refused"));
      void this.dispatchNext(reopen);
      return null;
    }
    const input = { ...prepared?.message, ...toInput(base) };
    try {
      this.checkMessageSize(base);
      this.requireAttachmentAuthority(prepared, input.from);
    } catch (error) {
      if (codexFirstTurn) await releaseUnusedImport();
      throw error;
    }
    const item = input.item;
    const run = retry?.run ?? defaultNewId("run");
    const accepted = { outcome: "accepted", disposition: "dispatched", item, run } as const;
    const queued = { outcome: "accepted", disposition: "queued", item } as const;
    const attempt = this.dispatching(base, run);
    const handoff = { kind: "handoff", accepted, seed: attempt } as const;
    const settle = (result: CommandDisposition) => ctx ? () => ctx.persist({ kind: "final", result }) : undefined;
    const settings = reserved?.settings ?? this.runSettings();
    const reserve = (reason: SessionFailure): SessionReplacement => {
      const binding = this.binding ?? store.nativeSession(this.thread, this.info.runtime);
      return {
        generation: defaultNewId("gen"), runtime: this.info.runtime, reason,
        ...(binding && { account: binding.account }), ...(settings && { settings }), turn: { item, run, attempted: false },
      };
    };
    let replacement = reserved ?? (replace ? reserve(replace) : undefined);
    // Task results queued back to back reach the parent in this one turn, in queue order. The batch is fixed
    // when it is written as dispatching; a result queued later waits for a steer or the next run.
    const batch = typeof resultGen === "string" && !ctx && !prepared && adapter?.batchInput && !replacement &&
      !nativeFirstTurn && !store.runtimeHandoff(this.thread) && !store.forkSeed(this.thread) ? this.resultBatch(base, resultGen) : [];
    const items = [item, ...batch.map(body => body.item)];
    let retryClosed = false;
    let advanceAfterExpiry = false;
    let expiredBeforeStart = false;
    let startAttempted = false;
    this.locked = item;
    try {
      this.writer.atomic(() => {
        this.writer.write(attempt, ctx ? () => ctx.persist(handoff) : undefined);
        for (const body of batch) this.writer.write(this.dispatching(body, run));
        if (replacement) store.setSessionReplacement(this.thread, replacement);
      }, true);
      const start = (target: RuntimeAdapter) => {
        const recoveredContext = nativeFirstTurn || typeof resultGen === "string" || store.runtimeHandoff(this.thread) ||
            store.forkSeed(this.thread) ? undefined
          : sessionContext(store, this.writer, target, this.binding?.position ?? null);
        if (recoveredContext !== undefined) {
          const cursorUnverifiable = Boolean(this.binding?.position && !this.writer.verifies(this.binding.position));
          const cache = evaluatePromptCache(this.info.runtime, this.binding, this.deps.now(), {
            reusedSession: Boolean(this.binding?.initialized && hasPriorTurnActivity(this.binding) && !replacement),
            replaced: Boolean(replacement),
            cursorUnverifiable,
          });
          if (cache.status === "cold" || replacement) {
            this.deps.log(
              `context recovery thread=${this.thread} runtime=${this.info.runtime} cache=${cache.status}` +
              `${cache.coldReason ? ` reason=${cache.coldReason}` : ""}` +
              `${replacement ? ` replacement=${replacement.reason}` : ""}` +
              `${cache.idleMs !== null ? ` idleMs=${cache.idleMs}` : ""}` +
              ` bytes=${Buffer.byteLength(recoveredContext)}`,
            );
          }
        }
        const requireNativeReceipt = typeof resultGen !== "string" &&
          (!!replacement || this.binding?.initialized === true || recoveredContext !== undefined);
        startAttempted = true;
        return this.startRun(target, {
          run, trigger: delivery === "new" ? "user" : "queue", delivery, message: input,
          ...(batch.length > 0 && { batch: batch.map(toInput) }),
          ...(settings && { settings }), ...(requireNativeReceipt && { requireNativeReceipt }),
          ...(recoveredContext && { recoveredContext }),
          ...(importAuthority ? { canDispatch: taskInputOpen ? () => taskInputOpen() && canDispatchImport() : canDispatchImport }
            : taskInputOpen && { canDispatch: taskInputOpen }),
        }).catch(() => null);
      };
      const replaceAndStart = async (intent: SessionReplacement): Promise<StartRunResult | null> => {
        try {
          await this.closeAdapter();
          adapter = await this.ensureAdapter(undefined, intent);
        } catch (error) {
          if (error instanceof ProfileRefusal) return { ok: false, code: "runtime_error", failure: error.failure } as const;
          const code = error instanceof RuntimeBillingUnavailable
            ? "runtime_unavailable" : this.deps.scratchAvailable && error instanceof CommandError && error.code === "unavailable"
            ? "unavailable" : "runtime_error";
          return { ok: false, code } as const;
        }
        if (this.closed || !this.deps.canDispatch() || this.deps.activeAttachmentSender?.(input.from) === false) {
          return { ok: false, code: "runtime_error" } as const;
        }
        if (isSendNotAfterExpired(deadline, this.deps.now())) {
          expiredBeforeStart = true;
          return null;
        }
        const binding = this.binding;
        const started = {
          ...intent, turn: { item, run, attempted: true },
          ...(binding && { native: binding.native, state: binding.state, account: binding.account }),
        };
        store.durable(() => store.setSessionReplacement(this.thread, started));
        return start(adapter);
      };
      let res = replacement ? await replaceAndStart(replacement) : await start(adapter!);
      const failedSession = res && !res.ok && !replacement && !resultGen && !importedHandoff && !nativeFirstTurn
        ? res.sessionFailure ?? (res.ambiguousResumeRejection ? this.rememberResumeRejection(item, settings ? settings.model : this.info.model) : undefined) : undefined;
      if (failedSession && !replacement &&
          !this.closed && this.deps.canDispatch() && !adapter?.activeRunId &&
          store.item(this.thread, item)?.status === "running") {
        replacement = reserve(failedSession);
        store.durable(() => store.setSessionReplacement(this.thread, replacement!));
        res = await replaceAndStart(replacement);
      }
      const current = store.item(this.thread, item)!;
      const pendingClaudeReceipt = res?.ok && adapter?.runtime === CLAUDE.id && typeof resultGen === "string" ? resultGen : undefined;
      if (res?.ok && adapter) {
        this.track(adapter, res.done, items, pendingClaudeReceipt);
        this.retain(prepared, run);
      }
      if (current.status === "completed") {
        if (typeof resultGen === "string" && !pendingClaudeReceipt) this.deps.taskTools?.nativeReceipt(this.thread, resultGen, item, "uncertain");
        if (typeof resultGen === "string") for (const body of batch) {
          const joined = store.item(this.thread, body.item);
          // The runtime records every message of a batch with the first; one it did not is delivery-unknown.
          if (joined?.status === "running") {
            this.markUnknown(joined, run, () => this.deps.taskTools?.nativeReceipt(this.thread, resultGen, body.item, "uncertain"));
          } else if (!pendingClaudeReceipt) this.deps.taskTools?.nativeReceipt(this.thread, resultGen, body.item, "uncertain");
        }
        settle(accepted)?.();
        return accepted;
      }
      if (typeof resultGen === "string") {
        const refused = res !== null && !res.ok && res.failure?.class !== "transport_error";
        this.writer.atomic(() => {
          for (const body of [current, ...batch.map(joined => store.item(this.thread, joined.item))]) {
            if (body?.status !== "running") continue;
            this.writer.write({ ...body, status: "cancelled", ts: this.deps.now() },
              () => this.deps.taskTools?.nativeReceipt(this.thread, resultGen, body.item, refused ? "refused" : "uncertain"));
          }
        });
        retryClosed = true;
        return null;
      }
      const gated = res && !res.ok ? gateFailure(res.failure) : undefined;
      if (gated) {
        const refusal = new ProfileRefusal(gated);
        this.refuseProfile(item, run, refusal, ctx ? settle({ outcome: "rejected", reason: refusal.code as "denied" }) : undefined);
        if (ctx) throw refusal;
        return null;
      }
      if (expiredBeforeStart) {
        if (codexFirstTurn) await releaseUnusedImport();
        if (ctx) {
          this.expireQueued(current, settle({ outcome: "rejected", reason: "expired" }));
          throw new CommandError("expired");
        }
        this.expireQueued(current);
        advanceAfterExpiry = true;
        return null;
      }
      if (res && !res.ok && res.delivery !== "unknown" && res.failure?.class === "usage_limit" && !codexFirstTurn) {
        const { dispatch: _dispatch, ...data } = current.data;
        this.writer.atomic(() => {
          this.limit.recordRun({
            kind: "run", item: run, run, status: "failed", ts: this.deps.now(), data: { failure: res.failure },
          }, adapter?.route ?? { provider: this.info.runtime, model: this.info.model, mode: effectiveMode(this.info.mode, "auto") });
          this.writer.write({ ...current, status: "pending", data }, settle(queued));
        });
        return queued;
      }
      if (res && !res.ok && startRefused(res)) {
        if (res.code === "runtime_unavailable") {
          if (codexFirstTurn) await releaseUnusedImport();
          if (ctx) {
            this.refuse(item, res.code, settle({ outcome: "rejected", reason: res.code }));
            throw new CommandError(res.code);
          }
          this.refuseBilling(item, run);
          return null;
        }
        if (ctx && this.deps.scratchAvailable && res.code === "unavailable") {
          this.refuse(item, "unavailable", settle({ outcome: "rejected", reason: "unavailable", item }));
          throw new CommandError("unavailable");
        }
        if (importedHandoff || nativeFirstTurn) {
          if (codexFirstTurn) await releaseUnusedImport();
          const limit = codexFirstTurn && res.failure?.class === "usage_limit" ? res.failure : undefined;
          const reason = importAuthorityExpired ? "unavailable" : limit ? "limited" : "runtime_error";
          const refuse = () => this.refuse(item, reason, ctx ? () => ctx.persist({ kind: "final", result: {
            outcome: "rejected", reason, item, run,
          } }) : undefined);
          if (limit) this.writer.atomic(() => {
            // No turn exists to continue after a first-dispatch quota refusal.
            // Only the original signed item can retry the verified fork.
            this.writer.write({ kind: "run", item: run, run, status: "failed",
              ts: this.deps.now(), data: { failure: limit } });
            refuse();
          }, true);
          else refuse();
          if (ctx) throw new CommandError(reason);
          return null;
        }
        if (res.code === "closed" && adapter) this.evict(adapter);
        if (res.code === "closed" && reopen && !replacement) {
          // Release the item and the command loop before opening a new adapter. Cancels can win.
          this.writer.write({ ...base, ts: this.deps.now() }, settle(queued));
          retryClosed = true;
        } else {
          const reason = res.failure?.class === "runtime_unavailable" ? "runtime_unavailable" : res.code;
          this.refuse(item, reason, settle(queued), !!replacement);
        }
        return queued;
      }
      const uncertain = unknownDisposition(accepted);
      this.markUnknown(current, run, settle(uncertain));
      return uncertain;
    } finally {
      if (codexFirstTurn && !startAttempted) await releaseUnusedImport();
      if (replacement && store.item(this.thread, item)?.status !== "running") {
        // Once dispatch has settled, never leave a second automatic retry armed.
        const generation = replacement.generation;
        if (store.sessionReplacement(this.thread)?.generation === generation) {
          store.durable(() => store.setSessionReplacement(this.thread, null));
        }
        if (this.replacement?.generation === generation) await this.closeAdapter().catch(() => {});
      }
      this.locked = null;
      if (advanceAfterExpiry) void this.dispatchNext(reopen);
      else if (retryClosed) void this.dispatchNext(false);
    }
  }

  /**
   * The task results queued directly behind `head` that may join its turn: same runtime generation, still claimed
   * for this session, never dispatched, not expired, text only. The batch stops at the first message that does
   * not qualify, so a user's queued message keeps its place and is never joined to results.
   */
  private resultBatch(head: RecordBody, gen: string): RecordBody[] {
    const batch: RecordBody[] = [];
    let bytes = Buffer.byteLength(String(head.data.text ?? ""));
    const now = this.deps.now();
    for (const body of this.pendingQueue().filter(body => queuePosition(body) > queuePosition(head))) {
      const attempt = body.data.taskResultAttempt;
      bytes += Buffer.byteLength(String(body.data.text ?? ""));
      if (batch.length + 1 >= RESULT_BATCH_MAX || bytes > RESULT_BATCH_BYTES || body.data.taskResultRuntimeGen !== gen ||
          typeof attempt !== "string" || dispatchState(body) !== undefined || body.data.taskFollowUp === true ||
          toInput(body).attachments?.length || isSendNotAfterExpired(readSendNotAfter(body.data), now) ||
          !this.deps.taskTools?.mayInject(attempt, this.taskDeliverySession())) break;
      try { this.checkMessageSize(body); } catch { break; }
      batch.push(body);
    }
    return batch;
  }

  private rememberResumeRejection(item: string, requestedModel: string | null): SessionFailure | undefined {
    const binding = this.binding;
    const model = requestedModel ?? this.adapter?.route?.model;
    if (!binding?.account || !model) return;
    const prior = binding.rejected;
    this.binding = { ...binding, rejected: { model, item } };
    this.saveBinding(this.binding);
    if (prior && (prior.item === item || prior.model !== model) &&
        this.deps.store.comparableSessionHealthy(this.thread, this.info.runtime, binding.account, model, this.deps.now() - 3_600_000)) {
      return "resume_failed";
    }
  }

  private refuseBilling(item: string, run: string): void {
    this.writer.atomic(() => {
      this.writer.write({ kind: "run", item: run, run, status: "failed", ts: this.deps.now(), data: { failure: billingFailure } });
      this.refuse(item, "runtime_unavailable", undefined, true);
    }, true);
  }

  /** Definitive pre-dispatch refusal: editable pending again, queue paused until an explicit retry. */
  private refuse(item: string, reason: string, commit?: () => void, restart = false): void {
    const current = this.deps.store.item(this.thread, item);
    if (!current || (current.status !== "pending" && current.status !== "running")) return;
    const dispatch = { state: "refused", reason: resultReason(reason), at: this.deps.now(),
      ...(restart && { action: "session_restart" }) };
    this.writer.write({ ...current, ts: this.deps.now(), status: "pending", data: { ...current.data, dispatch } }, () => {
      if (this.deps.store.sessionReplacement(this.thread)?.turn?.item === item) {
        this.deps.store.setSessionReplacement(this.thread, null);
      }
      commit?.();
    });
    this.deps.log(`dispatch refused thread=${this.thread} item=${item} reason=${reason}`);
  }

  /** The runtime may or may not have the message: lock it as delivery-unknown (never re-sent automatically). */
  private markUnknown(body: RecordBody, run?: string, commit?: () => void): void {
    if (body.status !== "running") return;
    const prev = body.data.dispatch as Record<string, unknown> | undefined;
    const write = () => this.writer.write({
      ...body, ts: this.deps.now(), status: "waiting",
      data: { ...body.data, dispatch: { ...prev, state: "unknown", ...(run ? { run } : {}), at: this.deps.now() } },
    }, commit);
    const seed = this.forkSeed.row;
    if (seed?.state === "attempted" && seed.item === body.item) this.forkSeed.uncertain(write);
    else write();
    this.deps.log(`delivery unknown thread=${this.thread} item=${body.item}`);
  }

  private track(adapter: RuntimeAdapter, done: Promise<RunOutcome>, items: readonly string[] = [], resultGen?: string): void {
    const run = adapter.activeRunId;
    if (run) this.doneByRun.set(run, done);
    this.taskEndpoint?.refresh();
    clearInterval(this.heartbeat);
    if (run && this.deps.heartbeatMs > 0) {
      this.heartbeat = setInterval(() => {
        if (this.outputRevoked || this.adapter !== adapter || adapter.isClosed || adapter.activeRunId !== run) return;
        this.deps.frame(this.thread, { kind: "heartbeat", run, state: "running" });
      }, this.deps.heartbeatMs);
    }
    void done.then((outcome) => {
      if (resultGen) for (const item of items) this.deps.taskTools?.nativeReceipt(this.thread, resultGen, item, "uncertain");
      const queued = this.queuedResults.get(outcome.run);
      this.queuedResults.delete(outcome.run);
      for (const item of queued?.items ?? []) this.deps.taskTools?.nativeReceipt(this.thread, queued!.gen, item, "uncertain");
      if (run) this.doneByRun.delete(run);
      this.limit.checkStop();
      this.interruptedRecallRuns.delete(outcome.run);
      this.mcpSession?.cancel(outcome.run);
      if (this.taskSession?.run === outcome.run) this.taskSession.cancel.abort("turn_ended");
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      if (this.outputRevoked || this.deps.canWrite?.() === false) return;
      for (const item of items) {
        const msg = this.deps.store.item(this.thread, item);
        if (msg && msg.status === "running" && this.locked !== item) this.markUnknown(msg);
      }
      this.deps.taskRun?.(outcome.run, adapter.runtimeGen, outcome);
      this.deps.workspaceRun?.();
      this.deps.log(`run ended thread=${this.thread} run=${outcome.run} status=${outcome.status}`);
      void this.dispatchNext();
      if (this.adapter === adapter) this.armIdleRelease();
    });
  }

  async setPermissionMode(requested: PermissionMode, ctx: CommandContext, authorize: () => void) {
    const header = this.deps.store.item(this.thread, "itm_thread");
    if (!header || this.closed || this.deps.canWrite?.() === false) {
      throw new CommandError("busy");
    }
    if (!can(this.info.runtime, "permissionModes") || header.data.parent) throw new CommandError("unsupported_setting");
    const cap = this.deps.openAdapter.permissionModeCap?.(this.info.runtime);
    if (!cap) throw new CommandError("unsupported_setting");
    const adapter = this.adapter;
    const canLiveSwitch = !!(adapter && !adapter.isClosed && adapter.setPermissionMode &&
      !this.opening && !this.locked && !this.closingIdleAdapter && !this.fetchingQueued &&
      !this.limit.resuming && !this.limit.held);
    const hasPending = PENDING_KINDS.some(kind => this.deps.store.items(this.thread, kind, "waiting").length);
    if (!canLiveSwitch && (this.workspaceBusy || hasPending)) {
      throw new CommandError("busy");
    }
    const mode = normalizePermissionMode(effectiveMode(requested, cap))!;
    const result = { outcome: "accepted", disposition: "applied", permissions: { mode } } as const;
    // Authorize BEFORE mutating any adapter state or returning an accepted no-op.
    authorize();
    if (this.info.mode === mode) return result;
    const previousMode = normalizePermissionMode(this.info.mode) ?? "read_only";
    this.locked = ctx.id;
    let liveSwitched = false;
    try {
      if (canLiveSwitch && adapter?.setPermissionMode) {
        const applied = await adapter.setPermissionMode(mode);
        if (!applied.ok) {
          throw new CommandError(applied.code === "busy" ? "busy" : "unavailable", applied.message);
        }
        liveSwitched = true;
      } else if (adapter) {
        await this.closeNativeAdapter(adapter);
        this.evict(adapter);
      }
      if (this.closed || this.deps.canWrite?.() === false || (liveSwitched && (this.adapter !== adapter || adapter?.isClosed))) {
        throw new CommandError("busy");
      }
      // Re-verify authorization AFTER any await before writing/persisting the mode switch.
      authorize();
      this.writer.write({ ...header, ts: this.deps.now(), data: { ...header.data, mode } }, () => {
        this.deps.store.setPermissionMode(this.thread, mode);
        ctx.persist({ kind: "final", result });
      });
      this.info.mode = mode;
      liveSwitched = false;
    } catch (error) {
      if (liveSwitched && adapter && !adapter.isClosed) {
        let rolledBack = false;
        if (!this.closed && this.adapter === adapter && adapter.setPermissionMode) {
          try {
            const reverted = await adapter.setPermissionMode(previousMode);
            rolledBack = reverted.ok;
          } catch {
            rolledBack = false;
          }
        }
        if (!rolledBack) {
          await this.closeNativeAdapter(adapter).catch(() => {});
          this.evict(adapter);
        }
      }
      throw error;
    } finally {
      if (this.locked === ctx.id) this.locked = null;
      void this.dispatchNext();
    }
    return result;
  }

  get projectRuntimeBusy(): boolean {
    return this.activeRun !== null || !!(this.opening || this.locked || this.fetchingQueued || this.limit.resuming || this.doneByRun.size);
  }

  get workspaceBusy(): boolean {
    return this.projectRuntimeBusy || this.closingIdleAdapter || this.limit.held;
  }

  async closeIdleWorkspaceAdapter(): Promise<void> {
    if (this.workspaceBusy) throw new CommandError("busy");
    const adapter = this.adapter;
    if (adapter) {
      this.closingIdleAdapter = true;
      try {
        await this.closeNativeAdapter(adapter);
        this.evict(adapter);
      } finally {
        this.closingIdleAdapter = false;
      }
    }
  }

  async close({ revokeOutput = false, terminateEnrollment = false } = {}): Promise<void> {
    this.outputRevoked ||= revokeOutput;
    if (revokeOutput) this.writer.retire();
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.closeTaskMcp();
    this.limit.close();
    clearTimeout(this.folderRetry);
    clearInterval(this.heartbeat);
    const adapter = this.adapter ?? (this.opening ? await this.opening.catch(() => null) : null);
    this.closeManagedMcp();
    this.closeSecretMcp();
    this.closeArtifactMcp();
    this.closeRetiredSecretMcp();
    if (adapter) {
      this.expireMcpSessionRules(adapter.runtimeGen);
      await this.closeNativeAdapter(adapter, terminateEnrollment);
    }
    while (this.nativeClosing) await this.nativeClosing;
    await this.limit.settled();
    await Promise.allSettled([...this.attachmentInputs].map(input => input.release()));
  }
}

function unknownDisposition(ref: { item?: string; run?: string }): Extract<ApplyResult, { outcome: "indeterminate" }> {
  return {
    outcome: "indeterminate", reason: "delivery_unknown",
    ...(ref.item && { item: ref.item }), ...(ref.run && { run: ref.run }),
  };
}

function queuePosition(body: RecordBody): number {
  const q = body.data.queue as { position?: unknown } | undefined;
  return typeof q?.position === "number" ? q.position : 0;
}

function toInput(body: RecordBody): UserInput {
  const d = body.data;
  const via = readMessageVia(d.via);
  return {
    item: body.item,
    text: String(d.text ?? ""),
    origin: d.origin === "agent" ? "agent" : "user",
    from: String(d.from ?? ""),
    ...(Array.isArray(d.attachments) ? { attachments: d.attachments as UserInput["attachments"] & object } : {}),
    ...(Array.isArray(d.refs) ? { refs: d.refs as { ref: string }[] } : {}),
    ...(via ? { via } : {}),
  };
}

export type { BosunMode };
