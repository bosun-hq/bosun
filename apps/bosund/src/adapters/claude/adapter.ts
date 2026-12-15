import { billingFailure, type RuntimeBillingEvidence } from "../../billing/dispatch.ts";
import { ambiguousModelResume, classifySessionFailure, nearContextLimit } from "../session-failure.ts";
import { approvalCommand, approvalPath } from "../approval-display.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { evaluateApprovalPolicy, type ApprovalPolicyDecision } from "../../approval-policy.ts";
import { canRememberApproval } from "../../remembered-approval.ts";
// Claude adapter v1 (BOS-103): one Claude Agent SDK session per thread, one `query()` per run with
// streaming input (steer = priority "now"), resume by session id across runs and restarts.
// Mapping follows docs/protocol.md §3.3, §5 and §10.
import {
  type CanUseTool,
  type HookCallback,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type SDKAssistantMessageError,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
  createSdkMcpServer,
  query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import { sha256 } from "@bosun/crypto";
import {
  foldReasoningDuration, measureReasoningDuration, normalizePermissionMode, progressTime, type ChildProgressStatus, type ItemKind, type ItemStatus,
  type NativeIds, type PermissionMode as BosunPermissionMode, type RecordBody,
} from "@bosun/protocol";
import type { ChildObservation } from "../../run-progress.ts";
// The SDK transport requires Node-compatible streams and child process events.
import { spawnNodeProject } from "../../project-spawn.ts";
import { resolve } from "node:path";
import { capturePortLaunch, type PortLaunch } from "../../ports/system.ts";
import { resetSeconds, usageLimit, type UsageLimit } from "../failures.ts";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Env } from "../../config.ts";
import { isRecallTool } from "../../recall/tools.ts";
import type { SecretMcpConnection } from "../../secrets/mcp.ts";
import { isNativeSecretPrompt, secretTools, toolResult } from "../../secrets/tools.ts";
import { ARTIFACTS_MCP_NAME, artifactTools, type ArtifactMcpConnection } from "../../artifacts/mcp.ts";
import { claudeLaunchEnv, claudeStateHome, hasTerminalResume, type ClaudeLaunchPolicy } from "./launch.ts";
import { provesLegacyHistory, readClaudeHistory } from "./history.ts";
import { PLAN_RECORD_BYTES, readSessionPlan, type PlanSnapshot, type PlanSource } from "./plan-file.ts";
import { computeBind, computePlanBind, computeQuestionBind, jsonValue, planHash, sameBind, sha256B64u, type BindInput } from "../bind.ts";
import {
  NativeSessionMissing,
  type AdapterConfig,
  type AdapterSink,
  type ApprovalChoice,
  type ApprovalScope,
  type BosunMode,
  type CommandResult,
  type Failure,
  type InterruptInput,
  type RunOutcome,
  type RuntimeAdapter,
  type SessionFailure,
  type StartRunInput,
  type StartRunResult,
  type SteerInput,
  type UserInput,
  type VerifiedAnswer,
  type VerifiedApproval,
  cancelPreviousPending,
  defaultNewId,
  dispatchRefusal,
  attachmentPaths, taskReferenceHint, provenanceHeader, withDelivery, type DeliveryEvidence, type TurnSubmission,
} from "../types.ts";
import { InputQueue } from "./input.ts";
import { taskResultReceipt, type TaskMcp } from "../../subtasks/mcp.ts";
import { TASK_MCP_NAME, TASK_RESULT_TOOL, TASK_TOOL_TIMEOUT_SEC, taskToolCatalog, taskTools } from "../../subtasks/tools.ts";
import { taskGuidance } from "../task-guidance.ts";
import { extractToolImages, sealToolImages, stripDataImageUris, type ExtractedImage } from "../tool-images.ts";
import {
  OUTPUT_LIMIT,
  READ_TOOLS,
  type ApprovalType,
  type QuestionDef,
  RESULT_LIMIT,
  type ToolKind,
  approvalAction,
  checkAnswer,
  claudeAnswers,
  classifyTool,
  failureFromAssistantError,
  failureFromResult,
  failureFromThrow,
  fileChanges,
  fileToolPath,
  modesUpTo,
  permissionModeFor,
  permissionWithin,
  physicalPath,
  policyAction,
  planSteps,
  questionsFromInput,
  shellCommand,
  splitToolName,
  stricterMode,
  toolResultText,
  truncateUtf8,
} from "./map.ts";

const TASK_SUBMISSION_NAME = `mcp__${TASK_MCP_NAME}__${TASK_RESULT_TOOL}`;

function taskSdkServer(call: TaskMcp["call"], resultSchema?: TaskMcp["resultSchema"]) {
  const mcp = createSdkMcpServer({ name: TASK_MCP_NAME, timeout: TASK_TOOL_TIMEOUT_SEC * 1000 });
  const { server } = mcp.instance;
  server.registerCapabilities({ tools: {} });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: taskToolCatalog(resultSchema) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { requestId, signal }) =>
    params.name === TASK_RESULT_TOOL && resultSchema === undefined
      ? toolResult(JSON.stringify({ error: "invalid" }), true)
      : call(params.name, params.arguments ?? {}, requestId, signal));
  return mcp;
}

function secretSdkServer(connection: SecretMcpConnection) {
  // Only this query can use the SDK transport. The HTTP capability never reaches Claude's CLI.
  const mcp = createSdkMcpServer({ name: connection.name, timeout: 1_860_000 });
  const { server } = mcp.instance;
  server.registerCapabilities({ tools: {} });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...(connection.tools ?? secretTools)] }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) => connection.callTool(params.name, params.arguments ?? {}, signal));
  return mcp;
}

function artifactSdkServer(connection: ArtifactMcpConnection) {
  const mcp = createSdkMcpServer({ name: connection.name, timeout: 120_000 });
  const { server } = mcp.instance;
  server.registerCapabilities({ tools: {} });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...connection.tools] }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) => connection.callTool(params.name, params.arguments ?? {}, signal));
  return mcp;
}

function managedSdkServer(name: string, endpoint: string) {
  const mcp = createSdkMcpServer({ name, timeout: 960_000 });
  const { server } = mcp.instance;
  const withClient = async <T>(call: (client: Client) => Promise<T>): Promise<T> => {
    const client = new Client({ name: "bosun", version: "0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint)));
      return await call(client);
    } catch {
      throw new Error("Managed MCP transport unavailable");
    } finally {
      await client.close().catch(() => {});
    }
  };
  server.registerCapabilities({ tools: {} });
  server.setRequestHandler(ListToolsRequestSchema, ({ params }, { signal }) =>
    withClient(client => client.listTools(params, { signal })));
  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) =>
    withClient(client => client.callTool(params, undefined, { signal, timeout: 950_000 })));
  return mcp;
}

/** The part of the SDK `Query` the adapter uses; tests inject a fake with the same shape. */
export interface QueryHandle extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  setPermissionMode?(mode: PermissionMode): Promise<unknown>;
  /** Resolves once the CLI answered `initialize`; until then the SDK may hold the prompts it pulled. */
  initializationResult?(): Promise<unknown>;
  close(): void;
}
export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryHandle;

export interface ClaudeAdapterConfig extends AdapterConfig {
  /** The verifier must inspect this SDK query's initialized, effective request route. */
  attestBilling?(request: { query: QueryHandle; cwd: string; session: string; model: string | undefined;
    operation: "start" | "steer" }): Promise<RuntimeBillingEvidence | undefined>;
  developmentPorts?: boolean;
  /** `pathToClaudeCodeExecutable`, from runtime discovery (`RuntimeStatus.path`). */
  executable?: string | null;
  /** The thread's current Bosun mode. Default `approval_required`. */
  mode?: BosunMode;
  /** The writer machine's cap for this thread (hard rule 4). Default: `mode`. */
  modeCap?: BosunMode;
  /**
   * Child threads: the inherited ceiling from §8.2 (caller's mode at spawn ∩ target cap). Immutable for
   * the adapter's lifetime; nothing (plan approval, permission mode) can go above it.
   *
   * **Required when `childThread` is true**, on the first open and on every resume: the writer must persist
   * it with the child thread and pass it back, separately from the child's current `mode`. `open()` rejects
   * a child thread without it rather than default to an unbounded `auto` limit (fail closed).
   */
  ceiling?: BosunMode;
  /**
   * Initial Claude permission mode, e.g. `"plan"` to start in planning. Default: derived from the effective
   * mode. Anything wider than the effective mode is rejected by `open()`.
   */
  permissionMode?: PermissionMode;
  /** Defaults to the installed CLI’s user, project and local settings. */
  settingSources?: NonNullable<Options["settingSources"]>;
  /** Host-owned config and hook paths that native tools must never edit automatically. */
  protectedPaths?: readonly string[];
  tools?: Options["tools"];
  /** Host launch settings only. Inherited account overrides are ignored. */
  launchPolicy?: ClaudeLaunchPolicy;
  inspectTerminalResume?: (session: string, executable: string) => Promise<boolean>;
  /** Environment for the CLI, scrubbed before launch. Default `process.env`. */
  env?: Env;
  /** Force-stop an interrupted run that did not end after this long. Default 10 s (protocol §5.2). */
  forceStopMs?: number;
  /** Checkpoint long streaming messages at most this often. Default 2 s (protocol §3.3). */
  checkpointMs?: number;
  /** Release an idle Claude adapter/session after this long without turns. Defaults to 5 min. */
  idleReleaseMs?: number;
  query?: QueryFn;
}

export const CLAUDE_IDLE_RELEASE_MS = 5 * 60_000;

const PROVIDER = "claude";
const CHOICES: readonly ApprovalChoice[] = ["approve_once", "decline"];
const SCOPES: readonly ApprovalScope[] = ["once"];
const TERMINAL: ReadonlySet<ItemStatus> = new Set(["completed", "failed", "cancelled", "interrupted", "declined"]);
/** Inner records (a subagent's own transcript) kept per run and subagent; later ones are dropped. */
const SUBAGENT_RECORD_CAP = 500;
/** The subagent prompt shown on its card, in UTF-8 bytes. */
const SUBAGENT_PROMPT_LIMIT = 2048;
/** Kinds that never drop: a waiting request must stay visible and answerable. */
const NEVER_DROPPED: ReadonlySet<ItemKind> = new Set(["approval_request", "question", "plan_review", "notice"]);

interface StreamState {
  item: string;
  kind: "assistant_message" | "reasoning";
  part: "text" | "reasoning";
  idx: number;
  text: string;
  lastCheckpoint: number;
  done: boolean;
  redacted?: true;
  started?: number;
  stopped?: true;
  durationMs?: number | undefined;
  final?: { status: ItemStatus; native: NativeIds };
}

interface ToolState {
  item: string;
  name?: string;
  kind: ToolKind;
  nameHint?: string;
}

interface PendingBase {
  item: string;
  run: RunState;
  toolUseID: string;
  /** The live native request: the normalized tool input the SDK asked about. */
  input: Record<string, unknown>;
  resolve: (result: PermissionResult) => void;
}

/** A waiting native request. Its bind is always recomputed from these fields, never stored. */
type Pending =
  | (PendingBase & {
    kind: "approval"; type: ApprovalType; action: Record<string, unknown>; native: NativeIds;
    choices: readonly ApprovalChoice[]; scopes: readonly ApprovalScope[]; toolName: string; mcpServer?: string;
    fileTarget?: { path: string; resolved: string };
  })
  | (PendingBase & { kind: "question"; questions: QuestionDef[] })
  | (PendingBase & { kind: "plan"; markdown: string; modes: BosunPermissionMode[]; file?: { source: PlanSource; snapshot: PlanSnapshot } });

type ImageBlock = {
  type: "image";
  source: { type: "base64"; media_type: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string };
};

interface Usage {
  input: number;
  cachedInput: number;
  output: number;
  costUsd?: number;
  turns: number;
  durationMs: number;
}

function nativeMessageId(item: string): ReturnType<typeof crypto.randomUUID> {
  const bytes = sha256(new TextEncoder().encode("bosun/claude-message/v0/" + item)).slice(0, 16);
  bytes[6] = (bytes[6]! & 15) | 80;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Buffer.from(bytes).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-") as ReturnType<typeof crypto.randomUUID>;
}

interface RunState {
  authRetryReported?: boolean;
  portLaunch?: () => PortLaunch | undefined;
  settings?: StartRunInput["settings"];
  id: string;
  query: QueryHandle | null;
  input: InputQueue;
  abort: AbortController;
  startedAt: number;
  trigger: StartRunInput["trigger"];
  /** uuids of pushed user messages the runtime has not answered with a `result` yet. */
  unanswered: string[];
  /** The first pushed message and the item ids it carries (several when a batch shares one native message). */
  firstMessageReceipt?: { uuid: string; items: readonly string[] };
  strict?: { bodies?: RecordBody[]; acknowledge(accepted: boolean): void; confirmed: boolean; resumed: boolean; received?: true };
  sessionFailure?: SessionFailure;
  ambiguousResumeRejection?: true;
  /** The process never started, so it cannot have read the prompt. */
  spawnFailed?: true;
  /** Input closed or interrupt requested: steers are `stale_run` from here on. */
  ending: boolean;
  interruptRequested: boolean;
  forced: boolean;
  forceTimer: ReturnType<typeof setTimeout> | undefined;
  finished: boolean;
  lastResult: SDKResultMessage | undefined;
  assistantError: { error: SDKAssistantMessageError; text: string } | undefined;
  quotaLimit: UsageLimit | undefined;
  account: string | undefined;
  continuation?: { item: string; resumes: string; confirmed: boolean; acknowledge(accepted: boolean): void };
  recoveredContext?: string;
  usage: Usage | undefined;
  usageModel: string | null | undefined;
  seenResults: Set<string>;
  resumedUsage: boolean;
  latest: Map<string, RecordBody>;
  streams: Map<string, StreamState>;
  streamMessage: string | null;
  blockOrdinal: Map<string, number>;
  tools: Map<string, ToolState>;
  planSources: Map<string, PlanSource>;
  nativePlanChecks: Set<string>;
  tasks: Map<string, string>;
  backgroundKinds: Map<string, "Background command" | "Monitor">;
  /** Live native background work other than shells and monitors (agents, workflows), from the latest level signal. */
  backgroundWork: Set<string>;
  /** Stop reason of the latest main-thread model message; cleared when the next one starts. */
  modelStop?: string;
  /** Messages queued behind a reply, by native uuid: their receipt is the result that answers them. */
  queuedReceipts: Map<string, string>;
  /** New inner records written per subagent item (the 500 cap). */
  inner: Map<string, number>;
  declined: Set<string>;
  pendingUploads: Promise<void>[];
  done: Promise<RunOutcome>;
  resolveDone: (outcome: RunOutcome) => void;
  /** The stop proof of this start (`StartRunInput.submission`), and whether the SDK's process was bound to it. */
  submission?: TurnSubmission;
  bound?: boolean;
  gate?: PromptGate;
  /** A native `result` ended this run's turns. */
  resulted?: boolean;
}

/**
 * The final transport gate of a start with `submission` or `canDispatch`: it opens or closes in the step that hands the
 * first prompt to the SDK. Until then the run's first records are held back.
 */
interface PromptGate {
  /** `ended`: the run was over before the SDK took the prompt, so it was never written. */
  state: "waiting" | "sent" | "refused" | "ended";
  refusal?: "closed" | "unavailable";
  check(): "closed" | "unavailable" | undefined;
  records: Array<() => void>;
  decided: Promise<void>;
  decide(): void;
}

export class ClaudeAdapter implements RuntimeAdapter {
  private readonly orchestration = taskGuidance();
  readonly runtime = "claude" as const;
  readonly steerSemantics = "truncate_reply" as const;
  readonly batchInput = true;
  readonly runtimeGen: string;
  readonly idleReleaseMs: number;

  private readonly sink: AdapterSink;
  private readonly cwd: string;
  private readonly queryFn: QueryFn;
  private readonly now: () => number;
  private readonly newId: (prefix: string) => string;
  private readonly forceStopMs: number;
  private readonly checkpointMs: number;
  private readonly protectedPaths: readonly string[];
  private session: string;
  /** The runtime has reported the session (or it was resumed), so later runs `resume` it. */
  private sessionStarted: boolean;
  private model: string | null;
  private nearLimit = false;
  private reportedModel: string | null = null;
  private current: RunState | null = null;
  private billingStarting: RunState | undefined;
  private closed = false;
  private planItem: string | null = null;
  private readonly pending = new Map<string, Pending>();
  private mode: BosunMode;
  /** The strictest of the writer cap and the inherited child ceiling. */
  private readonly limit: BosunMode;
  private permissionMode: PermissionMode;
  private adopted: { run: string; timer: ReturnType<typeof setTimeout> | undefined; stop(): void } | undefined;

  constructor(private readonly config: ClaudeAdapterConfig, readonly legacyNativeStateKey?: string) {
    this.sink = config.sink;
    this.cwd = config.cwd;
    this.runtimeGen = config.runtimeGen;
    this.idleReleaseMs = config.idleReleaseMs ?? CLAUDE_IDLE_RELEASE_MS;
    if (!config.query && (!config.executable || !config.executable.startsWith("/") || !Bun.which(config.executable))) {
      throw new RangeError("The installed Claude Code executable is required");
    }
    this.queryFn = config.query ?? ((params) => sdkQuery(params));
    this.now = config.now ?? Date.now;
    this.newId = config.newId ?? defaultNewId;
    this.forceStopMs = config.forceStopMs ?? 10_000;
    this.checkpointMs = config.checkpointMs ?? 2_000;
    const env = claudeLaunchEnv(config.env ?? process.env, config.launchPolicy);
    this.protectedPaths = [claudeStateHome(env), ...(config.protectedPaths ?? [])];
    this.session = config.resume ?? config.freshSession ?? crypto.randomUUID();
    this.sessionStarted = config.resume !== undefined;
    this.model = config.model ?? null;
    const modes = effectiveModes(config);
    this.limit = modes.limit;
    this.mode = modes.mode;
    this.permissionMode = modes.permissionMode;
  }

  get isClosed() { return this.closed; }

  get nativeStateKey() { return this.config.nativeStateKey; }

  get nativeSessionReady() { return this.sessionStarted; }

  rolloverReason() { return this.nearLimit ? "session_size" as const : undefined; }

  get nativeThreadId(): string {
    return this.session;
  }

  get activeRunId(): string | null {
    return this.current && !this.current.finished ? this.current.id : this.adopted?.run ?? null;
  }

  /** An adopted turn belongs to another process; closing this adapter only stops reading its history. */
  get activeRunOutlivesClose(): boolean {
    return this.adopted !== undefined;
  }

  /**
   * Claude Code writes a turn's result only once background agents and workflows have finished, so the run
   * stays open after the model's reply ended. A background shell does not hold the result.
   */
  get awaitingBackground(): boolean {
    const r = this.current;
    return !!r && !r.finished && !r.ending && !r.interruptRequested && r.backgroundWork.size > 0 &&
      (r.modelStop === "end_turn" || r.modelStop === "stop_sequence") &&
      ![...this.pending.values()].some(p => p.run === r);
  }

  private noteAwaitingBackground(r: RunState, before: boolean): void {
    if (!before && this.current === r && this.awaitingBackground) this.sink.awaitingBackground?.(r.id);
  }

  get route() {
    return { provider: PROVIDER, model: this.reportedModel ?? this.model, mode: this.mode };
  }

  async activeAccount() { return await this.config.activeAccount?.() ?? null; }

  async checkLimit() {
    const account = await this.activeAccount();
    return { account, quota: { state: "unknown" as const } };
  }

  private readSessionMessages() {
    const env = claudeLaunchEnv(this.config.env ?? process.env, this.config.launchPolicy);
    return readClaudeHistory(env, { kind: "messages", session: this.session, cwd: this.cwd });
  }

  async confirmsMessage(item: string): Promise<boolean> {
    const messages = await this.readSessionMessages();
    return messages.some(m => m.type === "user" && m.uuid === nativeMessageId(item) && m.session_id === this.session);
  }

  async adoptContinue(input: StartRunInput) {
    if (this.activeRunId || !input.resumes) return null;
    const find = async () => {
      const messages = await this.readSessionMessages();
      const index = messages.findIndex(m => m.type === "user" && m.uuid === input.message.item && m.session_id === this.session);
      if (index < 0) return null;
      const after = messages.slice(index + 1);
      const nextTurn = after.findIndex(m => m.type === "user" && m.parent_tool_use_id === null &&
        !(Array.isArray((m.message as { content?: unknown[] } | null)?.content) &&
          (m.message as { content: { type?: string }[] }).content.some(block => block.type === "tool_result")));
      const reply = after.slice(0, nextTurn < 0 ? after.length : nextTurn).findLast(m => m.type === "assistant");
      const detail = reply?.message as { stop_reason?: unknown; model?: unknown; content?: { type?: string }[] } | undefined;
      const terminal = detail?.model === (this.reportedModel ?? this.model) &&
        (detail?.stop_reason === "end_turn" || detail?.stop_reason === "stop_sequence") &&
        !detail?.content?.some(block => block.type === "tool_use");
      return { terminal };
    };
    const evidence = await find();
    if (!evidence) return null;
    const { promise: done, resolve } = Promise.withResolvers<RunOutcome>();
    const emit = (status: "running" | "completed") => this.sink.record({
      item: input.run, run: input.run, kind: "run", status, ts: this.now(),
      data: { trigger: input.trigger, resumes: input.resumes, ...(status === "completed" && { endedAt: this.now() }) },
      native: this.native({ turn: input.message.item }),
    }, ...(status === "completed" ? [true] as const : []));
    emit("running");
    this.adopted = { run: input.run, timer: undefined, stop: () => resolve({ run: input.run, status: "cancelled" }) };
    const finish = () => {
      emit("completed");
      this.adopted = undefined;
      resolve({ run: input.run, status: "completed", native: true });
    };
    const poll = () => {
      if (!this.adopted) return;
      this.adopted.timer = setTimeout(async () => {
        if ((await find().catch(() => null))?.terminal && this.adopted) finish();
        else poll();
      }, 5_000);
      this.adopted.timer.unref();
    };
    if (evidence.terminal) finish();
    else poll();
    return { ok: true as const, done };
  }

  // ── commands ────────────────────────────────────────────────────────────────

  startRun(input: StartRunInput): Promise<StartRunResult> {
    return withDelivery(input, evidence => this.dispatchRun(input, evidence));
  }

  private async dispatchRun(input: StartRunInput, evidence?: DeliveryEvidence): Promise<StartRunResult> {
    if (this.closed) return { ok: false, code: "closed" };
    if (this.activeRunId !== null || this.billingStarting) return { ok: false, code: "busy" };
    if (this.sessionStarted && this.config.executable) {
      const inspect = this.config.inspectTerminalResume;
      const occupied = inspect ? await inspect(this.session, this.config.executable) : !this.config.query &&
        await hasTerminalResume(this.session, this.config.executable,
          claudeStateHome(claudeLaunchEnv(this.config.env ?? process.env, this.config.launchPolicy)));
      if (occupied) return { ok: false, code: "busy", message: "Close this session in the terminal before resuming it in Bosun" };
    }
    const images = await this.readImages(input.message, ...(input.batch ?? []));
    if (!images.ok) return images;
    // Re-check after the await: another start or close may have won.
    if (this.closed) return { ok: false, code: "closed" };
    if (this.activeRunId !== null || this.billingStarting) return { ok: false, code: "busy" };
    let resolveDone!: (outcome: RunOutcome) => void;
    const done = new Promise<RunOutcome>((resolve) => {
      resolveDone = resolve;
    });
    const managedApi = this.config.authorizeBilling && this.config.billingMode === "api_key";
    const account = managedApi ? undefined : this.config.activeAccount
      ? (await this.config.activeAccount()) ?? undefined : this.config.account;
    if (this.closed || this.activeRunId || this.billingStarting) return { ok: false, code: this.closed ? "closed" : "busy" };
    const refusal = dispatchRefusal(input.canDispatch);
    if (refusal) return { ok: false, code: refusal };
    if (this.config.approvalProjectRoot && !this.config.approvalProjectRoot()) return { ok: false, code: "runtime_error" };
    const expected = this.config.expectedSession;
    if (!managedApi && ((input.resumes && input.account !== account) ||
        (expected?.account !== undefined && expected.account !== (account ?? null)))) {
      return {
        ok: false, code: "runtime_error",
        failure: { class: "runtime_unavailable", retryable: false, message: "Claude account changed" },
      };
    }
    const ack = Promise.withResolvers<boolean>();
    const continuation = input.resumes
      ? { item: input.message.item, resumes: input.resumes, confirmed: false, acknowledge: ack.resolve } : undefined;
    const settings = input.settings;
    if (settings && settings.model !== this.model) {
      this.model = settings.model;
      this.reportedModel = null;
    }
    const strict: RunState["strict"] = !continuation && input.requireNativeReceipt
      ? { acknowledge: ack.resolve, confirmed: false, resumed: this.sessionStarted } : undefined;
    const r: RunState = {
      ...(settings && { settings }),
      id: input.run,
      query: null,
      input: new InputQueue(),
      abort: new AbortController(),
      startedAt: this.now(),
      trigger: input.trigger,
      unanswered: [],
      ending: false,
      interruptRequested: false,
      forced: false,
      forceTimer: undefined,
      finished: false,
      lastResult: undefined,
      assistantError: undefined,
      quotaLimit: undefined, account,
      ...(continuation && { continuation }),
      ...(strict && { strict }),
      ...(input.recoveredContext && { recoveredContext: input.recoveredContext }),
      usage: undefined,
      usageModel: undefined,
      seenResults: new Set(),
      resumedUsage: this.sessionStarted,
      latest: new Map(),
      streams: new Map(),
      streamMessage: null,
      blockOrdinal: new Map(),
      tools: new Map(),
      tasks: new Map(),
      backgroundKinds: new Map(),
      backgroundWork: new Set(),
      queuedReceipts: new Map(),
      inner: new Map(),
      declined: new Set(),
      pendingUploads: [],
      planSources: new Map(),
      nativePlanChecks: new Set(),
      done,
      resolveDone,
      ...(input.submission && { submission: input.submission }),
    };
    if (input.submission || input.canDispatch) {
      const decided = Promise.withResolvers<void>();
      r.gate = {
        state: "waiting", records: [], decided: decided.promise, decide: decided.resolve,
        check: () => r.finished || this.closed || (input.submission && !r.bound) ? "closed" : dispatchRefusal(input.canDispatch),
      };
    }
    if (this.config.authorizeBilling) {
      const { attestBilling, authorizeBilling } = this.config;
      if (!attestBilling) return { ok: false, code: "runtime_unavailable", failure: billingFailure };
      this.billingStarting = r;
      let denied = true;
      try {
        // Start the SDK with an empty stream. The first prompt stays in Bosun
        // until the process that will receive it has reported its route.
        r.query = this.queryFn({ prompt: this.prompts(r), options: this.options(r) });
        const evidence = await attestBilling({
          query: r.query, cwd: this.cwd, session: this.session, model: this.model ?? undefined, operation: "start",
        });
        if (this.closed) return { ok: false, code: "closed" };
        const refusal = dispatchRefusal(input.canDispatch);
        if (refusal) return { ok: false, code: refusal };
        if (this.config.approvalProjectRoot && !this.config.approvalProjectRoot()) return { ok: false, code: "unavailable" };
        if (!authorizeBilling(evidence)) return { ok: false, code: "runtime_unavailable", failure: billingFailure };
        if (evidence?.mode === "api_key") r.account = undefined;
        denied = false;
      } catch {
        return { ok: false, code: "runtime_unavailable", failure: billingFailure };
      } finally {
        if (denied) this.cancelBillingQuery(r);
        this.billingStarting = undefined;
      }
    }
    this.current = r;
    const submit = () => {
      this.deliver(r, input.message, images.blocks, input.delivery, undefined, input.batch);
      if (!continuation && !strict) this.whenSent(r, () => this.writeRun(r, "running", {}));
    };
    if (!r.gate) submit();
    try {
      r.query ??= this.queryFn({ prompt: this.prompts(r), options: this.options(r) });
    } catch (error) {
      if (r.gate) submit();
      this.finish(r, "failed", failureFromThrow(error));
      return continuation || strict ? { ok: false, code: "runtime_error", failure: failureFromThrow(error) } : { ok: true, done };
    }
    if (r.gate) {
      // The prompt enters the input only once the process that will receive it is bound.
      if (input.submission && !r.bound) {
        this.refusePrompt(r, "closed");
        return { ok: false, code: "closed" };
      }
      submit();
    }
    void this.pump(r);
    if (!continuation && !strict) {
      if (!r.gate) return { ok: true, done };
      await r.gate.decided;
      if (evidence) evidence.written = r.gate.state === "sent";
      return r.gate.state === "refused" ? { ok: false, code: r.gate.refusal! } : { ok: true, done };
    }
    const timer = setTimeout(() => ack.resolve(false), 30_000);
    try {
      if (r.gate) {
        await Promise.race([r.gate.decided, ack.promise]);
        if (r.gate.state === "refused") return { ok: false, code: r.gate.refusal! };
      }
      if (await ack.promise) return { ok: true, done };
      if (!r.finished) this.forceStop(r, "cancelled");
      if (r.sessionFailure) {
        if (evidence && strict) evidence.rejected = true;
        return { ok: false, code: "runtime_error", sessionFailure: r.sessionFailure };
      }
      const { failure } = await done;
      // The prompt was handed to the process. Only the runtime's own refusal of this turn, or a process that never
      // started, proves it was not executed; an unavailable runtime reported after the write does not.
      const refused = !!strict && !!failure && (r.spawnFailed === true ||
        ["usage_limit", "permission_error", "validation_error"].includes(failure.class));
      if (evidence && strict && (refused || r.ambiguousResumeRejection)) evidence.rejected = true;
      return { ok: false, code: "runtime_error",
        ...(r.ambiguousResumeRejection && { ambiguousResumeRejection: true }),
        failure: refused ? failure : { class: "transport_error", retryable: false, message: "Claude delivery could not be confirmed" } };
    } finally {
      clearTimeout(timer);
      if (evidence) {
        // Without a gate the prompt was already in the input the process reads.
        evidence.written = !r.gate || r.gate.state === "sent";
        evidence.receipt = !!(continuation?.confirmed || strict?.received);
      }
    }
  }

  private prompts(r: RunState): AsyncIterable<SDKUserMessage> {
    return r.gate ? this.gatedInput(r, r.gate) : r.input;
  }

  /**
   * The SDK writes a prompt it pulled to the CLI's stdin at once, except while it holds prompts until `initialize` is
   * answered, which it does when blocking hooks or managed settings were sent with it (SDK 0.3.332 `streamInput`). So
   * the first prompt is released only after that answer, and the gate is checked in the step that hands it over: nothing
   * but the write follows.
   */
  private async *gatedInput(r: RunState, gate: PromptGate): AsyncGenerator<SDKUserMessage> {
    for await (const message of r.input) {
      if (gate.state === "waiting") {
        try {
          await r.query?.initializationResult?.();
          // The SDK releases its hold in the microtasks that follow the answer.
          await new Promise(resolve => setImmediate(resolve));
        } catch {
          return; // The CLI never answered; the end of its process settles the run.
        }
        if ((gate.state as PromptGate["state"]) !== "waiting") return;
        const refusal = gate.check();
        if (refusal) {
          this.refusePrompt(r, refusal);
          return;
        }
        gate.state = "sent";
        for (const write of gate.records.splice(0)) write();
        gate.decide();
      }
      if (gate.state !== "sent") return;
      yield message;
    }
  }

  /** The gate refused: the prompt is never written, the run leaves no record, and its process is stopped. */
  private refusePrompt(r: RunState, refusal: "closed" | "unavailable"): void {
    r.gate!.state = "refused";
    r.gate!.refusal = refusal;
    this.forceStop(r, "cancelled");
  }

  /** Write now, or once the gate has let the prompt through. */
  private whenSent(r: RunState, write: () => void): void {
    if (r.gate?.state === "waiting") r.gate.records.push(write);
    else write();
  }

  async steer(input: SteerInput): Promise<CommandResult> {
    const stale = () => {
      const r = this.current;
      // Nothing can be steered into a turn whose first prompt has not been taken yet.
      return !r || r.finished || r.ending || r.id !== input.expectedRun || r.input.isClosed || r.gate?.state === "waiting" ? null : r;
    };
    if (!stale()) return { ok: false, code: "stale_run" };
    const images = await this.readImages(input.message);
    if (!images.ok) return images;
    const r = stale();
    if (!r) return { ok: false, code: "stale_run" };
    const { authorizeBilling, attestBilling } = this.config;
    let evidence: RuntimeBillingEvidence | undefined;
    if (authorizeBilling && attestBilling && r.query) {
      try {
        evidence = await attestBilling({
          query: r.query, cwd: this.cwd, session: this.session, model: this.model ?? undefined, operation: "steer",
        });
      } catch { /* No evidence authorizes this input. */ }
    }
    if (stale() !== r) return { ok: false, code: "stale_run" };
    if (input.behind && !this.awaitingBackground) return { ok: false, code: "busy" };
    const refusal = dispatchRefusal(input.canDispatch);
    if (refusal) return { ok: false, code: refusal };
    if (authorizeBilling && (!evidence || !authorizeBilling(evidence))) {
      return { ok: false, code: "runtime_unavailable", failure: billingFailure };
    }
    this.deliver(r, input.message, images.blocks, "steer", input.behind ? "later" : "now");
    return { ok: true };
  }

  async interrupt(input: InterruptInput): Promise<CommandResult> {
    const r = this.current;
    if (!r || r.finished || r.id !== input.run) return { ok: false, code: "stale_run" };
    if (!r.interruptRequested) {
      r.interruptRequested = true;
      r.ending = true;
      this.put(r, this.newId("ntc"), "notice", "completed", {
        level: "info",
        code: "interrupt_requested",
        text: "Interrupt requested",
      });
      r.forceTimer = setTimeout(() => this.forceStop(r, "interrupted"), this.forceStopMs);
    }
    // Before the prompt was taken there is no turn to interrupt, and it must not be written afterwards.
    if (input.force || r.gate?.state === "waiting") {
      this.forceStop(r, "interrupted");
      return { ok: true };
    }
    try {
      await r.query?.interrupt();
      return { ok: true };
    } catch (error) {
      // The force-stop timer stays armed: the run still ends within forceStopMs.
      return { ok: false, code: "runtime_error", message: error instanceof Error ? error.name : "Error" };
    }
  }

  async resolveApproval(decision: VerifiedApproval): Promise<CommandResult> {
    const p = this.pending.get(decision.request);
    if (!p || p.kind === "question") return { ok: false, code: "unknown_request" };
    if (p.kind === "plan") return this.resolvePlan(decision.request, p, decision);
    const binding = this.approvalTuple(decision.request, p);
    const expected = computeBind(binding);
    if (!sameBind(expected, decision.bind)) return { ok: false, code: "bind_mismatch" };
    if (!p.choices.includes(decision.decision)) return { ok: false, code: "choice_not_offered" };
    if (!p.scopes.includes(decision.scope) ||
        (decision.decision === "approve_session") !== (decision.scope === "session") ||
        (decision.scope !== "once" && !decision.decision.startsWith("approve_"))) return { ok: false, code: "scope_not_offered" };
    const approved = decision.decision === "approve_once" || decision.decision === "approve_session";
    if (approved && this.toolDecision(p.toolName, p.input, p.mcpServer) === "deny") {
      p.run.declined.add(p.toolUseID);
      this.cancelPending(decision.request, "permission_policy_changed");
      return { ok: false, code: "choice_not_offered" };
    }
    if (approved && p.fileTarget && physicalPath(p.fileTarget.path) !== p.fileTarget.resolved) {
      p.run.declined.add(p.toolUseID);
      this.cancelPending(decision.request, "file_target_changed");
      return { ok: false, code: "bind_mismatch" };
    }
    let rule: string | undefined;
    if (approved && decision.scope !== "once") {
      if (!this.session || !decision.authorization || !this.canRemember(binding) ||
          !(rule = this.config.rememberApproval?.(decision.authorization, binding, this.session))) {
        return { ok: false, code: "scope_not_offered" };
      }
    }
    this.pending.delete(decision.request);
    this.patch(p.run, p.item, approved ? "completed" : "declined", {
      resolution: { decision: decision.decision, by: decision.by, at: this.now(), ...(rule && { rule }) },
    });
    if (approved) {
      p.resolve({ behavior: "allow", updatedInput: p.input, toolUseID: p.toolUseID });
    } else {
      p.run.declined.add(p.toolUseID);
      p.resolve({
        behavior: "deny",
        message: "The user declined this action.",
        interrupt: decision.decision === "cancel",
        toolUseID: p.toolUseID,
      });
    }
    return { ok: true };
  }

  /**
   * Switches the active permission mode for subsequent tool calls in this session.
   * Uses the Claude Agent SDK streaming control RPC (`query.setPermissionMode`) when
   * the native permission mode changes mid-run; already-waiting approvals stay waiting.
   */
  async setPermissionMode(requested: BosunMode): Promise<CommandResult> {
    if (this.closed) return { ok: false, code: "closed" };
    const effective = stricterMode(requested, this.limit);
    const nextPermission = permissionModeFor(effective);
    const r = this.current;
    if (r && !r.finished) {
      if (r.ending || r.interruptRequested || this.billingStarting) {
        return { ok: false, code: "busy" };
      }
      if (nextPermission !== this.permissionMode) {
        if (!r.query) return { ok: false, code: "busy" };
        if (typeof r.query.setPermissionMode !== "function") {
          return { ok: false, code: "runtime_error", message: "Claude SDK query does not support mid-turn permission mode changes." };
        }
        try {
          const response = await r.query.setPermissionMode(nextPermission);
          if (this.closed) return { ok: false, code: "closed" };
          if (this.current !== r || r.finished || r.ending || r.interruptRequested) {
            return { ok: false, code: "busy" };
          }
          let applied: PermissionMode = nextPermission;
          if (response && typeof response === "object" && "mode" in response &&
              typeof (response as { mode?: unknown }).mode === "string") {
            applied = (response as { mode: PermissionMode }).mode;
          }
          if (!permissionWithin(applied, effective)) {
            // Fail-closed: try reverting the SDK to our previous safe permission mode;
            // if revert fails or still reports a wider mode, abort and close the live query.
            let reverted = false;
            try {
              const back = await r.query.setPermissionMode(this.permissionMode);
              let backApplied: PermissionMode = this.permissionMode;
              if (back && typeof back === "object" && "mode" in back &&
                  typeof (back as { mode?: unknown }).mode === "string") {
                backApplied = (back as { mode: PermissionMode }).mode;
              }
              reverted = !this.closed && this.current === r && !r.finished && !r.ending &&
                permissionWithin(backApplied, this.mode);
            } catch {
              reverted = false;
            }
            if (!reverted) {
              r.ending = true;
              r.abort.abort();
              r.input.close();
              try { r.query.close(); } catch { /* Already closed. */ }
            }
            return { ok: false, code: "runtime_error", message: "Claude returned a wider permission mode than requested." };
          }
          this.permissionMode = applied;
        } catch (error) {
          return { ok: false, code: "runtime_error", message: error instanceof Error ? error.message || error.name : "Error" };
        }
      }
    } else {
      this.permissionMode = nextPermission;
    }
    this.mode = effective;
    return { ok: true };
  }

  async answer(input: VerifiedAnswer): Promise<CommandResult> {
    const p = this.pending.get(input.request);
    if (!p || p.kind !== "question" || p.item !== input.item || input.origin !== "user") {
      return { ok: false, code: "stale_question" };
    }
    const expected = computeQuestionBind({ request: input.request, questions: p.questions, runtimeGen: this.runtimeGen });
    if (!sameBind(expected, input.bind)) return { ok: false, code: "stale_question" };
    const problem = checkAnswer(p.questions, input.answer);
    if (problem) return { ok: false, code: "invalid_answer", message: problem };
    this.pending.delete(input.request);
    const { answers, annotations } = claudeAnswers(p.questions, input.answer);
    this.patch(p.run, p.item, "completed", {
      answer: jsonValue(input.answer),
      resolution: { by: input.by, at: this.now() },
    });
    p.resolve({
      behavior: "allow",
      updatedInput: { ...p.input, answers, ...(Object.keys(annotations).length > 0 ? { annotations } : {}) },
      toolUseID: p.toolUseID,
    });
    return { ok: true };
  }

  /** `plan_review` (ExitPlanMode): approve starts the chosen mode, decline sends feedback and keeps planning. */
  private resolvePlan(request: string, p: Extract<Pending, { kind: "plan" }>, decision: VerifiedApproval): CommandResult {
    const hash = planHash(p.markdown);
    const expected = computePlanBind({ request, planHash: hash, modes: p.modes, runtimeGen: this.runtimeGen });
    if (!sameBind(expected, decision.bind) || decision.planHash !== hash) return { ok: false, code: "bind_mismatch" };
    if (decision.decision !== "approve_once" && decision.decision !== "decline") return { ok: false, code: "choice_not_offered" };
    if (decision.scope !== "once") return { ok: false, code: "scope_not_offered" };
    if (decision.decision === "approve_once") {
      const requested = normalizePermissionMode(decision.mode);
      if (!requested) return { ok: false, code: "choice_not_offered", message: "mode is required to approve a plan" };
      if (!p.modes.includes(requested)) return { ok: false, code: "choice_not_offered", message: `mode ${requested} not offered` };
      if (p.file) {
        const current = readSessionPlan(p.file.source);
        const previous = p.file.snapshot;
        if (!("plan" in current) || current.plan.path !== previous.path ||
            current.plan.identity !== previous.identity || current.plan.markdown !== previous.markdown) {
          p.run.declined.add(p.toolUseID);
          this.cancelPending(request, "plan_changed");
          this.planNotice(p.run, "plan_changed", "The plan changed or became unavailable. Ask Claude to submit it for a new review.");
          return { ok: false, code: "bind_mismatch" };
        }
      }
      // Strictest of the requested mode, the writer cap and the inherited child ceiling (#99, §8.2).
      const effective = stricterMode(requested, this.limit);
      this.pending.delete(request);
      this.mode = effective;
      this.permissionMode = permissionModeFor(effective);
      this.patch(p.run, p.item, "completed", {
        resolution: { decision: "approve_once", by: decision.by, at: this.now(), mode: requested, effectiveMode: effective },
      });
      p.resolve({
        behavior: "allow",
        updatedInput: p.input,
        updatedPermissions: [{ type: "setMode", mode: this.permissionMode, destination: "session" }],
        toolUseID: p.toolUseID,
      });
      return { ok: true };
    }
    this.pending.delete(request);
    const feedback = decision.feedback?.trim() ? decision.feedback : null;
    this.patch(p.run, p.item, "declined", { resolution: { decision: "decline", by: decision.by, at: this.now() } });
    if (feedback) {
      this.put(p.run, this.newId("itm"), "user_message", "completed", { text: feedback, origin: "user", from: decision.by, delivery: "steer" });
    }
    p.run.declined.add(p.toolUseID);
    p.resolve({
      behavior: "deny",
      message: feedback ? `The user declined the plan and asked for changes: ${feedback}` : "The user declined the plan. Keep planning.",
      toolUseID: p.toolUseID,
    });
    return { ok: true };
  }

  private cancelBillingQuery(run: RunState): void {
    run.abort.abort();
    run.input.close();
    try { run.query?.close(); } catch { /* Already closed. */ }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.billingStarting) this.cancelBillingQuery(this.billingStarting);
    clearTimeout(this.adopted?.timer);
    this.adopted?.stop();
    this.adopted = undefined;
    for (const request of [...this.pending.keys()]) this.cancelPending(request, "runtime_restarted");
    const r = this.current;
    if (r && !r.finished) {
      this.forceStop(r, "cancelled");
      await r.done;
    } else if (r?.query) {
      try { r.query.close(); } catch { /* Already closed. */ }
    }
    this.current = null;
  }

  // ── run plumbing ────────────────────────────────────────────────────────────

  get portLaunch() {
    const run = this.current;
    return !this.closed && run && !run.finished ? run.portLaunch?.() : undefined;
  }

  private options(r: RunState): Options {
    const c = this.config;
    const taskMcp = this.orchestration ? c.taskMcp : undefined;
    const baseEnv = claudeLaunchEnv(c.env ?? process.env, c.launchPolicy);
    const env = c.artifactEnv ? { ...baseEnv, ...c.artifactEnv } : baseEnv;
    const configDir = claudeStateHome(env);
    return {
      cwd: this.cwd,
      spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
        const child = spawnNodeProject(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "ignore"] });
        // Before any byte of the turn: the pid is the launcher's, and its in-place exec keeps the process identity.
        if (r.submission && child.pid !== undefined) r.bound = r.submission.receiving({ pid: child.pid });
        if (c.developmentPorts) {
          const launch = child.pid === undefined ? undefined : capturePortLaunch(child.pid, crypto.randomUUID());
          r.portLaunch = () => child.exitCode === null && child.signalCode === null ? launch : undefined;
        }
        return child;
      },
      ...(this.model ? { model: this.model } : {}),
      ...(r.settings?.effort ? { effort: r.settings.effort } : {}),
      ...(c.executable ? { pathToClaudeCodeExecutable: c.executable } : {}),
      // New thread: pick the session id up front so approvals and records carry it from the start.
      ...(this.sessionStarted ? { resume: this.session! } : { sessionId: this.session! }),
      ...(c.tools !== undefined ? { tools: c.tools } : {}),
      settingSources: c.settingSources ?? ["user", "project", "local"],
      // Keep settings and session files shared with the CLI, including Claude's native sandbox policy.
      // Native PermissionRequest hooks can answer before canUseTool checks the client signature.
      settings: { apiKeyHelper: "", disableAllHooks: true, ...(r.settings && { fastMode: r.settings.fast }) },
      managedSettings: { allowManagedPermissionRulesOnly: true },
      systemPrompt: { type: "preset", preset: "claude_code", ...(taskMcp && this.orchestration && { append: this.orchestration }) },
      permissionMode: this.permissionMode,
      ...(c.secretMcp || c.artifactMcp || taskMcp || c.managedMcp ? { mcpServers: {
        ...Object.fromEntries(Object.entries(c.managedMcp ?? {}).map(([name, url]) => [name, managedSdkServer(name, url)])),
        ...(c.secretMcp && { [c.secretMcp.name]: secretSdkServer(c.secretMcp) }),
        ...(c.artifactMcp && { [c.artifactMcp.name]: artifactSdkServer(c.artifactMcp) }),
        ...(taskMcp && { [TASK_MCP_NAME]: taskSdkServer((name, args, id, signal) => {
          if (r.finished || r.ending || this.closed || this.activeRunId !== r.id) {
            return Promise.resolve(toolResult(JSON.stringify({ error: "declined" }), true));
          }
          return taskMcp.call(name, args, id, signal);
        }, taskMcp.resultSchema) }),
      } } : {}),
      onElicitation: async (request) => {
        if (isNativeSecretPrompt(request) && !r.finished) this.nativeSecretUnsupported(r);
        return { action: "cancel" };
      },
      includePartialMessages: true,
      forwardSubagentText: true,
      persistSession: true,
      hooks: { PreToolUse: [{ hooks: [this.guardNativePermission(r, configDir)], onFailure: "block" }] },
      canUseTool: this.canUseTool(r),
      abortController: r.abort,
      env,
    };
  }

  /**
   * Push one user message into the run's input and write its `user_message` record. A batch joins further
   * messages to the same native message; each still gets its own record and receipt.
   */
  private deliver(
    r: RunState,
    m: UserInput,
    images: ImageBlock[],
    delivery: "new" | "queue" | "steer",
    priority: "now" | "later" | undefined,
    batch: readonly UserInput[] = [],
  ): void {
    const continuation = !priority && r.continuation;
    const part = (message: UserInput) => {
      const header = continuation ? null : provenanceHeader(message, this.config.childThread ?? false);
      const references = taskReferenceHint(message, !!(this.config.childThread && this.config.taskMcp && this.orchestration));
      return [header, message.text, attachmentPaths(message), references].filter(Boolean).join("\n\n");
    };
    const messages = [m, ...batch];
    const text = [!priority && r.recoveredContext, ...messages.map(part)].filter(Boolean).join("\n\n");
    const strict = !priority && r.strict;
    const uuid = continuation ? continuation.item as ReturnType<typeof crypto.randomUUID>
      : strict ? nativeMessageId(m.item) : crypto.randomUUID();
    const sdkMessage: SDKUserMessage = {
      type: "user",
      uuid,
      parent_tool_use_id: null,
      message: {
        role: "user",
        content:
          images.length === 0
            ? text
            : [...images, { type: "text" as const, text }],
      },
      ...(priority ? { priority } : {}),
      ...((continuation || strict) && { client_composed: true }),
    };
    if (!priority && !continuation) r.firstMessageReceipt = { uuid, items: messages.map(message => message.item) };
    if (priority === "later") {
      r.queuedReceipts.set(uuid, m.item);
      delete r.modelStop;
    }
    r.unanswered.push(uuid);
    r.input.push(sdkMessage);
    if (continuation) return;
    const bodies = messages.map(message => ({
      item: message.item, kind: "user_message" as const, status: "completed" as const, run: r.id, ts: this.now(),
      data: {
        text: message.text, origin: message.origin, from: message.from, delivery,
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
        ...(message.refs?.length ? { refs: message.refs } : {}),
        ...(message.via ? { via: message.via } : {}),
      },
    }));
    if (!priority && r.strict) r.strict.bodies = bodies;
    else this.whenSent(r, () => { for (const body of bodies) this.put(r, body.item, "user_message", "completed", body.data); });
  }

  private confirmStrict(r: RunState) {
    const strict = r.strict;
    if (!strict?.bodies || strict.confirmed) return;
    for (const { item, data } of strict.bodies) {
      this.put(r, item, "user_message", "completed", data);
      // The receipt now exists, whatever the host's callback does with it.
      strict.received = true;
      this.sink.nativeMessageAccepted?.(r.id, item);
    }
    delete r.firstMessageReceipt;
    strict.confirmed = true;
    this.writeRun(r, "running", {});
    strict.acknowledge(true);
  }

  /** Read the writer-resolved local images for one delivery (never persisted). */
  private async readImages(...messages: UserInput[]): Promise<{ ok: true; blocks: ImageBlock[] } | { ok: false; code: "runtime_error"; message: string }> {
    const blocks: ImageBlock[] = [];
    for (const img of messages.flatMap(m => m.images ?? [])) {
      try {
        const data = await Bun.file(img.path).bytes();
        blocks.push({ type: "image", source: { type: "base64", media_type: img.mime, data: Buffer.from(data).toString("base64") } });
      } catch {
        return { ok: false, code: "runtime_error", message: "image not readable" };
      }
    }
    return { ok: true, blocks };
  }

  private static readonly ATTACHMENT_ITEM_KINDS = new Set<ItemKind>([
    "command",
    "tool_call",
    "assistant_message",
    "user_message",
  ]);

  private queueImageAttachments(r: RunState, item: string, images: readonly ExtractedImage[]): void {
    if (!images.length || !this.config.uploadAttachment || r.finished) return;
    const current = r.latest.get(item);
    if (!current || !ClaudeAdapter.ATTACHMENT_ITEM_KINDS.has(current.kind)) return;
    const upload = this.config.uploadAttachment;
    const task = (async () => {
      const sealed = await sealToolImages(images, upload, this.newId);
      if (!sealed.length || r.finished) return;
      const latest = r.latest.get(item);
      if (!latest || !ClaudeAdapter.ATTACHMENT_ITEM_KINDS.has(latest.kind)) return;
      const existing = Array.isArray(latest.data.attachments) ? latest.data.attachments : [];
      this.patch(r, item, latest.status, { attachments: [...existing, ...sealed] });
    })().catch(() => {});
    r.pendingUploads.push(task);
  }

  private async awaitPendingUploads(r: RunState): Promise<void> {
    if (!r.pendingUploads.length) return;
    await Promise.race([
      Promise.allSettled(r.pendingUploads),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 15_000);
        timer.unref?.();
      }),
    ]);
  }

  private async pump(r: RunState): Promise<void> {
    const q = r.query;
    if (!q) return;
    try {
      for await (const m of q) {
        if (r.finished) break;
        this.handle(r, m);
      }
      await this.awaitPendingUploads(r);
      if (!r.finished) this.settle(r, undefined);
    } catch (error) {
      await this.awaitPendingUploads(r);
      if (!r.finished) this.settle(r, error);
    }
  }

  /** Decide the run's terminal status from what the runtime reported (protocol §10, Interrupt row). */
  private settle(r: RunState, thrown: unknown): void {
    const res = r.lastResult;
    const clean = res !== undefined && res.subtype === "success" && !res.is_error;
    if (r.interruptRequested) {
      // The run finished on its own before the interrupt took effect: keep it completed.
      if (clean && thrown === undefined && r.unanswered.length === 0) this.finish(r, "completed");
      else this.finish(r, "interrupted");
      return;
    }
    // No interrupt was requested for this run, so an error result or a throw is a failure.
    const code = (thrown as { code?: unknown } | null | undefined)?.code;
    if (r.strict && res === undefined && (code === "ENOENT" || code === "EACCES")) r.spawnFailed = true;
    if (r.strict?.resumed && !r.strict.confirmed && !r.quotaLimit &&
        (!r.assistantError || ["invalid_request", "model_not_found"].includes(r.assistantError.error))) {
      const text = [r.assistantError?.text, res?.subtype === "success" ? res.result : res?.errors?.join("\n")].filter(Boolean).join("\n");
      const sessionFailure = classifySessionFailure(text);
      if (sessionFailure) {
        r.sessionFailure = sessionFailure;
        this.finish(r, "failed");
        return;
      }
      if (this.now() - r.startedAt <= 10_000 && ambiguousModelResume(text)) {
        r.ambiguousResumeRejection = true;
        this.finish(r, "failed", { class: "validation_error", retryable: false, message: "Claude rejected the requested model" });
        return;
      }
    }
    if (r.quotaLimit && !r.assistantError && (!res || clean)) this.finish(r, "failed", r.quotaLimit);
    else if (clean && thrown === undefined) this.finish(r, "completed");
    else if (r.assistantError) this.finish(r, "failed", this.assistantFailure(r));
    else if (res && !clean) this.finish(r, "failed", failureFromResult(res, r.quotaLimit, r.account, this.now()));
    else if (thrown !== undefined) this.finish(r, "failed", failureFromThrow(thrown));
    else this.finish(r, "failed", { class: "transport_error", retryable: true, message: "Claude Code ended without a result" });
  }

  private assistantFailure(r: RunState): Failure {
    const e = r.assistantError!;
    const resultText = r.lastResult?.subtype === "success" ? r.lastResult.result : r.lastResult?.errors?.join("\n");
    return failureFromAssistantError(e.error, [e.text, resultText].filter(Boolean).join("\n"), r.quotaLimit, r.account, this.now());
  }

  private forceStop(r: RunState, status: "interrupted" | "cancelled"): void {
    if (r.finished) return;
    r.forced = true;
    r.abort.abort();
    try {
      r.query?.close();
    } catch {
      // Already closed.
    }
    this.finish(r, status);
  }

  private finish(r: RunState, status: RunOutcome["status"], failure?: Failure): void {
    if (r.finished) return;
    if (r.gate?.state === "waiting") {
      // Over before the SDK took the prompt: nothing was written, and the run is recorded as it would be otherwise.
      r.gate.state = "ended";
      for (const write of r.gate.records.splice(0)) write();
    }
    r.gate?.decide();
    r.finished = true;
    r.ending = true;
    clearTimeout(r.forceTimer);
    r.input.close();
    if (r.gate?.state === "refused") {
      (r.continuation ?? r.strict)?.acknowledge(false);
      r.resolveDone({ run: r.id, status });
      return;
    }
    if ((r.continuation && !r.continuation.confirmed) || (r.strict && !r.strict.confirmed)) {
      (r.continuation ?? r.strict)?.acknowledge(false);
      r.resolveDone({ run: r.id, status, ...(failure && { failure }) });
      return;
    }
    for (const [request, p] of [...this.pending]) {
      if (p.run !== r) continue;
      this.cancelPending(request, p.kind === "question" ? "skipped" : status === "interrupted" ? "interrupted" : "run_ended");
    }
    // Flush blocks without a complete pair of native observations (interrupt, crash).
    for (const s of r.streams.values()) {
      if (!s.done && (s.kind === "reasoning" || s.text.length > 0)) this.writeStream(r, s, s.final?.status ?? status);
    }
    // Close every other open item with the run's status.
    const itemStatus: ItemStatus = status === "completed" ? "completed" : status;
    for (const body of [...r.latest.values()]) {
      if (!TERMINAL.has(body.status) && body.item !== r.id) this.patch(r, body.item, itemStatus, {});
    }
    if (r.usage) {
      const u = r.usage;
      const models = Object.keys(r.lastResult?.modelUsage ?? {});
      // Resumed result breakdowns can include models from earlier runs.
      const model = r.usageModel !== undefined ? r.usageModel
        : !r.resumedUsage && models.length > 0 ? (models.length === 1 ? models[0] : undefined)
        : this.reportedModel ?? this.model;
      this.put(r, `use_${r.id}`, "usage", "completed", {
        ...(model && { model }),
        input: u.input,
        cachedInput: u.cachedInput,
        output: u.output,
        ...(u.costUsd !== undefined && { costUsd: u.costUsd }),
        turns: u.turns,
        durationMs: u.durationMs,
      });
    }
    if (failure && failure.class !== "usage_limit") {
      this.put(r, this.newId("err"), "error", "failed", {
        class: failure.class,
        message: failure.message,
        retryable: failure.retryable,
        native: { provider: PROVIDER, subtype: r.lastResult?.subtype ?? null },
      });
    }
    // A result ended the turns and no background work was left behind: the runtime's own end of this run.
    const native = r.submission && r.resulted && !r.backgroundWork.size ? true : undefined;
    this.writeRun(r, status, {
      endedAt: this.now(),
      ...(failure ? { failure } : {}),
      ...(r.forced ? { forced: true } : {}),
    }, native);
    r.resolveDone({ run: r.id, status, ...(failure ? { failure } : {}), ...(native && { native }) });
  }

  // ── SDK message mapping ─────────────────────────────────────────────────────

  private handle(r: RunState, m: SDKMessage): void {
    if (r.continuation) {
      if ("session_id" in m && m.session_id && m.session_id !== this.session) {
        this.forceStop(r, "cancelled");
        return;
      }
      const answered = m.type === "result" && (
        (m.subtype === "success" && !m.is_error) ||
        ("user_message_uuids" in m && Array.isArray(m.user_message_uuids) && m.user_message_uuids.includes(r.continuation.item)) ||
        failureFromResult(m, r.quotaLimit, r.account, this.now()).class === "usage_limit"
      );
      if (!r.continuation.confirmed && (
        (m.type === "user" && m.uuid === r.continuation.item) || answered ||
        m.type === "assistant" || (m.type === "rate_limit_event" && m.rate_limit_info.status === "rejected")
      )) {
        r.continuation.confirmed = true;
        this.writeRun(r, "running", {});
        r.continuation.acknowledge(true);
      }
    }
    if ("session_id" in m && typeof m.session_id === "string" && m.session_id.length > 0) {
      const first = !this.sessionStarted || this.session !== m.session_id;
      this.session = m.session_id;
      this.sessionStarted = true;
      if (first) this.sink.nativeThread?.(this.session);
      // First sight of the session id (new thread or a forked resume): re-write the run with it.
      if ((!r.continuation || r.continuation.confirmed) && (!r.strict || r.strict.confirmed) && r.gate?.state !== "waiting" &&
          r.latest.get(r.id)?.native?.thread !== this.session) this.writeRun(r, "running", {});
    }
    const receipt = r.firstMessageReceipt;
    const reply = (m.type === "assistant" || m.type === "stream_event") && m.parent_tool_use_id === null;
    const success = m.type === "result" && m.subtype === "success" && !m.is_error;
    if (r.strict && receipt) {
      const explicitIds = "user_message_uuids" in m && Array.isArray(m.user_message_uuids)
        ? m.user_message_uuids : "user_message_uuid" in m && m.user_message_uuid ? [m.user_message_uuid] : [];
      const execution = success || (reply && (m.type !== "assistant" || !m.error));
      if ((m.type === "user" && m.uuid === receipt.uuid) ||
          (execution && (!explicitIds.length || explicitIds.includes(receipt.uuid)))) this.confirmStrict(r);
    }
    if (!r.strict && receipt && ((m.type === "user" && m.uuid === receipt.uuid) ||
        ((reply || m.type === "result") && Array.isArray(m.user_message_uuids) && m.user_message_uuids.includes(receipt.uuid)) ||
        ((reply || success) && m.user_message_uuid === receipt.uuid))) {
      for (const item of receipt.items) this.sink.nativeMessageAccepted?.(r.id, item);
      delete r.firstMessageReceipt;
    }
    switch (m.type) {
      case "system":
        this.handleSystem(r, m);
        return;
      case "stream_event":
        if (m.parent_tool_use_id === null) this.handleStream(r, m.event);
        return;
      case "assistant":
        if (!m.error && m.parent_tool_use_id === null && m.message.model && m.message.model !== "<synthetic>") {
          r.usageModel = r.usageModel === undefined || r.usageModel === m.message.model ? m.message.model : null;
        }
        if (r.account && !m.error && m.session_id && m.message.id && m.message.model !== "<synthetic>") {
          this.sink.claudeUsageAccount?.({
            session: m.session_id, message: m.message.id, account: r.account, startedAt: r.startedAt,
          });
        }
        this.handleAssistant(r, m);
        return;
      case "user":
        this.handleUser(r, m);
        return;
      case "result":
        this.handleResult(r, m);
        return;
      case "rate_limit_event": {
        const info = m.rate_limit_info;
        const bucket = info.rateLimitType;
        const kind = bucket === "five_hour" ? "five_hour" : bucket?.startsWith("seven_day") ? "weekly" : "unknown";
        const resetsAt = kind === "unknown" ? null : resetSeconds(info.resetsAt);
        if (info.status === "rejected") r.quotaLimit = usageLimit(r.account, { kind, ...(bucket && { bucket }) }, resetsAt);
        this.sink.quota?.({
          runtime: "claude",
          ...(r.account && { account: r.account }),
          status: info.status,
          window: info.rateLimitType ?? null,
          utilization: typeof info.utilization === "number" && Number.isFinite(info.utilization) && info.utilization >= 0
            ? Math.min(info.utilization, 1) : null,
          resetsAt,
          at: this.now(),
        });
        return;
      }
      default:
        return;
    }
  }

  private handleSystem(r: RunState, m: Extract<SDKMessage, { type: "system" }>): void {
    switch (m.subtype) {
      case "api_retry":
        // The SDK may recover. Surface one bounded warning without logging the provider response.
        if (!r.authRetryReported && (m.error_status === 401 || m.error === "authentication_failed")) {
          r.authRetryReported = true;
          this.put(r, this.newId("ntc"), "notice", "completed", {
            level: "warning", code: "runtime_auth_retry", text: "Authentication failed. The runtime is retrying.",
          });
        }
        return;
      case "init":
        this.reportedModel = m.model;
        return;
      case "compact_boundary":
        this.put(r, this.newId("itm"), "compaction", "completed", {
          beforeTokens: m.compact_metadata.pre_tokens,
          afterTokens: m.compact_metadata.post_tokens ?? null,
          trigger: m.compact_metadata.trigger,
        });
        return;
      case "background_tasks_changed": {
        if (!Array.isArray(m.tasks)) return;
        const before = this.awaitingBackground;
        r.backgroundWork = new Set();
        for (const task of m.tasks) {
          if (!task || task.ambient) continue;
          const name = r.backgroundKinds.get(task.task_id) ?? this.backgroundKind(task.task_type);
          if (name) this.backgroundProgress(r, task.task_id, name);
          else if (task.subagent_type !== "main-session") r.backgroundWork.add(task.task_id);
        }
        this.noteAwaitingBackground(r, before);
        return;
      }
      case "task_started": {
        const name = this.backgroundKind(m.task_type, m.tool_use_id ? r.tools.get(m.tool_use_id)?.name : undefined);
        if (name) {
          if (r.backgroundKinds.size < 256) r.backgroundKinds.set(m.task_id, name);
          if (m.is_backgrounded === true) this.backgroundProgress(r, m.task_id, name);
          return;
        }
        const fromTool = m.tool_use_id ? r.tools.get(m.tool_use_id) : undefined;
        const isSubagent = m.subagent_type !== "main-session" && (m.task_type === "local_agent" ||
          (m.task_type === undefined && typeof m.subagent_type === "string" && m.subagent_type.length > 0));
        const item = fromTool?.kind === "subagent" ? fromTool.item : r.tasks.get(m.task_id) ?? this.newId("itm");
        if (m.tool_use_id && !fromTool && isSubagent) {
          r.tools.set(m.tool_use_id, { item, kind: "subagent" });
        }
        r.tasks.set(m.task_id, item);
        const prompt = typeof m.prompt === "string" ? { prompt: truncateUtf8(m.prompt, SUBAGENT_PROMPT_LIMIT).text } : {};
        if (r.latest.has(item)) {
          // The Agent tool input's prompt, when it was seen, wins over this event's.
          this.patch(r, item, "running", { ...("prompt" in (r.latest.get(item)?.data ?? {}) ? {} : prompt), nativeChild: m.task_id, subagentType: m.subagent_type ?? null });
        } else {
          this.put(r, item, "subagent", "running", {
            origin: "native",
            title: m.description,
            subagentType: m.subagent_type ?? null,
            nativeChild: m.task_id,
            lastActivity: null,
            result: null,
            ...prompt,
          });
        }
        if (fromTool?.kind === "subagent" || isSubagent) {
          this.subagentProgress(r, "running", m.task_id, m.tool_use_id, item);
        }
        return;
      }
      case "task_progress": {
        const item = r.tasks.get(m.task_id);
        if (item) this.patch(r, item, "running", { lastActivity: m.summary ?? m.last_tool_name ?? m.description, usage: m.usage });
        return;
      }
      case "task_updated": {
        const name = r.backgroundKinds.get(m.task_id);
        if (m.patch.is_backgrounded === true && name) this.backgroundProgress(r, m.task_id, name);
        const s = m.patch.status;
        if (s === "completed" || s === "failed" || s === "killed") {
          const at = progressTime(m.patch.end_time) ? m.patch.end_time : this.now();
          if (name) this.backgroundProgress(r, m.task_id, name, "completed", at);
          else {
            // Inventory can be the first sight of a task, so its local kind map may be empty.
            if (!r.tasks.has(m.task_id)) this.backgroundProgress(r, m.task_id, "Background command", "completed", at);
            this.subagentProgress(r, s === "killed" ? "cancelled" : s, m.task_id, undefined, undefined, true, at);
          }
        }
        const item = r.tasks.get(m.task_id);
        if (!item) return;
        const status: ItemStatus =
          s === "completed" ? "completed" : s === "failed" ? "failed" : s === "killed" ? "cancelled" : s === "paused" ? "waiting" : s === "pending" ? "pending" : "running";
        this.patch(r, item, s ? status : (r.latest.get(item)?.status ?? "running"), {
          ...(m.patch.description ? { title: m.patch.description } : {}),
          ...(m.patch.error ? { error: m.patch.error } : {}),
        });
        return;
      }
      case "task_notification": {
        if (!m.ambient && !m.reason && (m.status === "completed" || m.status === "failed" || m.status === "stopped")) {
          const at = this.now();
          if (!r.tasks.has(m.task_id)) {
            this.backgroundProgress(r, m.task_id, r.backgroundKinds.get(m.task_id) ?? "Background command", "completed", at);
          }
          this.subagentProgress(r, m.status === "stopped" ? "cancelled" : m.status, m.task_id, m.tool_use_id, undefined, true, at);
        }
        const item = r.tasks.get(m.task_id);
        if (!item) return;
        const status: ItemStatus = m.status === "completed" ? "completed" : m.status === "failed" ? "failed" : "cancelled";
        this.patch(r, item, status, {
          result: truncateUtf8(m.summary, RESULT_LIMIT).text,
          ...(m.usage ? { usage: m.usage } : {}),
        });
        return;
      }
      default:
        return;
    }
  }

  private backgroundKind(type?: string, tool?: string): "Background command" | "Monitor" | undefined {
    if (type === "monitor_mcp" || type === "monitor_ws" || (type === "local_bash" && tool === "Monitor")) return "Monitor";
    if (type === "local_bash") return "Background command";
  }

  private progress(r: RunState, event: Omit<Extract<ChildObservation, { type: "subagent" }>, "session" | "generation" | "run"> |
    Omit<Extract<ChildObservation, { type: "background" }>, "session" | "generation" | "run">): void {
    if (!this.sessionStarted) return;
    this.sink.childProgress?.({ ...event, session: this.session, generation: this.runtimeGen, run: r.id });
  }

  private backgroundProgress(r: RunState, task: string, name: "Background command" | "Monitor",
    status: "running" | "completed" = "running", at = this.now()): void {
    if (typeof task !== "string" || !task) return;
    this.progress(r, { type: "background", status, nativeId: task, at, name, existingOnly: status === "completed" });
  }

  private subagentProgress(r: RunState, status: ChildProgressStatus, task?: string, tool?: string, childItem?: string,
    existingOnly = false, at = this.now()): void {
    this.progress(r, {
      type: "subagent", status, at, existingOnly, ...(childItem && { childItem }),
      ...(typeof task === "string" && task && { nativeId: task }),
      ...(typeof tool === "string" && tool && { spawnId: tool }),
    });
  }

  private handleStream(r: RunState, event: Extract<SDKMessage, { type: "stream_event" }>["event"]): void {
    switch (event.type) {
      case "message_start":
        if (r.streamMessage !== event.message.id) this.flushFinalThinking(r);
        r.streamMessage = event.message.id;
        delete r.modelStop;
        return;
      case "message_delta": {
        const stop = event.delta.stop_reason;
        if (typeof stop !== "string") return;
        const before = this.awaitingBackground;
        r.modelStop = stop;
        this.noteAwaitingBackground(r, before);
        return;
      }
      case "content_block_start": {
        const block = event.content_block;
        if (!r.streamMessage || (block.type !== "text" && block.type !== "thinking" && block.type !== "redacted_thinking")) return;
        const key = `${r.streamMessage}:${event.index}`;
        if (r.streams.has(key)) return;
        const initial = block.type === "thinking" ? block.thinking ?? "" : "";
        const stream: StreamState = {
          item: this.newId("itm"),
          kind: block.type === "text" ? "assistant_message" : "reasoning",
          part: block.type === "text" ? "text" : "reasoning",
          idx: 0,
          text: initial,
          lastCheckpoint: this.now(),
          done: false,
          ...(block.type === "thinking" && { started: performance.now() }),
          ...(block.type === "redacted_thinking" && { redacted: true }),
        };
        r.streams.set(key, stream);
        if (stream.kind === "reasoning") this.writeStream(r, stream, "running");
        if (initial) this.sink.frame({ kind: "delta", item: stream.item, part: stream.part, idx: stream.idx++, text: initial });
        return;
      }
      case "content_block_delta": {
        if (!r.streamMessage) return;
        const s = r.streams.get(`${r.streamMessage}:${event.index}`);
        if (!s || s.done || s.stopped || s.redacted || s.final) return;
        const d = event.delta;
        const text = s.part === "text" && d.type === "text_delta" ? d.text
          : s.part === "reasoning" && d.type === "thinking_delta" ? d.thinking : null;
        if (text === null || text.length === 0) return;
        s.text += text;
        this.sink.frame({ kind: "delta", item: s.item, part: s.part, idx: s.idx++, text });
        if (s.kind === "assistant_message" && this.now() - s.lastCheckpoint >= this.checkpointMs) {
          s.lastCheckpoint = this.now();
          this.writeStream(r, s, "running");
        }
        return;
      }
      case "content_block_stop": {
        const s = r.streams.get(`${r.streamMessage}:${event.index}`);
        if (s?.kind !== "reasoning" || s.done || s.stopped) return;
        s.stopped = true;
        s.durationMs = measureReasoningDuration(s.started, performance.now());
        if (s.final) this.writeStream(r, s, s.final.status);
        return;
      }
      default:
        return;
    }
  }

  private writeStream(r: RunState, s: StreamState, status: ItemStatus): void {
    const safeText = stripDataImageUris(s.text);
    const data = s.kind === "assistant_message" ? { text: safeText } : {
      summary: [], text: safeText.trim() ? safeText : null, ...(s.redacted && { redacted: true }),
      ...(s.durationMs !== undefined && { durationMs: s.durationMs }),
    };
    if (TERMINAL.has(status)) s.done = true;
    this.put(r, s.item, s.kind, status, data, s.final?.native);
  }

  private flushFinalThinking(r: RunState): void {
    for (const s of r.streams.values()) {
      if (s.final && !s.done) this.writeStream(r, s, s.final.status);
    }
  }

  /** Item id for the n-th content block of an API message, shared with its stream (if any). */
  private blockItem(r: RunState, messageId: string): { item: string; stream: StreamState | undefined } {
    const ordinal = r.blockOrdinal.get(messageId) ?? 0;
    r.blockOrdinal.set(messageId, ordinal + 1);
    const stream = r.streams.get(`${messageId}:${ordinal}`);
    return { item: stream?.item ?? this.newId("itm"), stream };
  }

  private handleAssistant(r: RunState, m: Extract<SDKMessage, { type: "assistant" }>): void {
    const content = m.message.content;
    if (m.parent_tool_use_id !== null) {
      // A subagent's own transcript (forwarded text and its tool calls): tagged records, never the parent's reply.
      const parent = r.tools.get(m.parent_tool_use_id);
      if (parent?.kind !== "subagent" || !parent.item) return;
      const text = content.find((b) => b.type === "text");
      if (text?.type === "text") {
        this.patch(r, parent.item, "running", { lastActivity: truncateUtf8(stripDataImageUris(text.text), 200).text });
      }
      this.handleInnerAssistant(r, m, parent.item);
      return;
    }
    if (m.error) {
      const text = content.map((b) => (b.type === "text" ? b.text : "")).join("");
      r.assistantError = { error: m.error, text };
      return;
    }
    const messageId = m.message.id;
    // After an interrupt the CLI flushes the cut-off reply as a normal assistant message (measured).
    const textStatus: ItemStatus = r.interruptRequested ? "interrupted" : "completed";
    for (const block of content) {
      const { item, stream } = this.blockItem(r, messageId);
      if (stream && (block.type !== "thinking" || stream.kind !== "reasoning")) stream.done = true;
      const native = this.native({ turn: messageId });
      switch (block.type) {
        case "text": {
          const extracted = extractToolImages(block.text);
          const safeText = typeof extracted.sanitized === "string"
            ? extracted.sanitized
            : stripDataImageUris(block.text);
          this.put(r, item, "assistant_message", textStatus, { text: safeText }, native);
          this.queueImageAttachments(r, item, extracted.images);
          break;
        }
        case "thinking": {
          if (stream?.kind === "reasoning") {
            if (stream.done) break;
            if (block.thinking?.trim()) stream.text = block.thinking;
            // The SDK can publish the final block just before block_stop.
            // A terminal record fixes duration, so wait for the actual stop.
            stream.final = { status: textStatus, native };
            if (stream.stopped) this.writeStream(r, stream, textStatus);
          } else {
            const safeThinking = block.thinking?.trim() ? stripDataImageUris(block.thinking) : null;
            this.put(r, item, "reasoning", textStatus, { summary: [], text: safeThinking }, native);
          }
          break;
        }
        case "redacted_thinking":
          this.put(r, item, "reasoning", textStatus, { summary: [], text: null, redacted: true }, native);
          break;
        case "tool_use":
          this.handleToolUse(r, block.id, block.name,
            block.name === TASK_SUBMISSION_NAME ? {} : jsonValue(block.input) as Record<string, unknown>);
          break;
        default: {
          const extracted = extractToolImages(block);
          if (extracted.images.length > 0) {
            this.put(r, item, "assistant_message", textStatus, { text: "" }, native);
            this.queueImageAttachments(r, item, extracted.images);
          }
          break;
        }
      }
    }
  }

  /** Subagent messages arrive complete (never streamed), so each block becomes one tagged record. */
  private handleInnerAssistant(r: RunState, m: Extract<SDKMessage, { type: "assistant" }>, owner: string): void {
    if (m.error) return;
    const native = this.native({ turn: m.message.id });
    const textStatus: ItemStatus = r.interruptRequested ? "interrupted" : "completed";
    for (const block of m.message.content) {
      switch (block.type) {
        case "text": {
          const extracted = extractToolImages(block.text);
          const safeText = typeof extracted.sanitized === "string"
            ? extracted.sanitized
            : stripDataImageUris(block.text);
          const item = this.newId("itm");
          this.put(r, item, "assistant_message", textStatus, { text: safeText, subagent: owner }, native);
          this.queueImageAttachments(r, item, extracted.images);
          break;
        }
        case "thinking": {
          const safeThinking = block.thinking?.trim() ? stripDataImageUris(block.thinking) : null;
          this.put(r, this.newId("itm"), "reasoning", "completed", {
            summary: [], text: safeThinking, subagent: owner,
          }, native);
          break;
        }
        case "redacted_thinking":
          this.put(r, this.newId("itm"), "reasoning", "completed", { summary: [], text: null, redacted: true, subagent: owner }, native);
          break;
        case "tool_use":
          this.handleToolUse(r, block.id, block.name,
            block.name === TASK_SUBMISSION_NAME ? {} : jsonValue(block.input) as Record<string, unknown>, owner);
          break;
        default: {
          const extracted = extractToolImages(block);
          if (extracted.images.length > 0) {
            const item = this.newId("itm");
            this.put(r, item, "assistant_message", textStatus, { text: "", subagent: owner }, native);
            this.queueImageAttachments(r, item, extracted.images);
          }
          break;
        }
      }
    }
  }

  private handleToolUse(r: RunState, id: string, name: string, input: Record<string, unknown>, owner?: string): void {
    if (this.isRecallToolName(name)) return;
    const kind = classifyTool(name);
    const native = this.native({ item: id });
    const tag = owner ? { subagent: owner } : {};
    if (kind === "question" || kind === "plan_review") {
      // Shown as the `question` / `plan_review` item written from canUseTool.
      r.tools.set(id, { item: "", kind });
      return;
    }
    if (kind === "plan" && owner) {
      // The thread has one plan; a subagent's todo list must not overwrite it.
      r.tools.set(id, { item: "", kind });
      return;
    }
    if (kind === "plan") {
      this.planItem ??= this.newId("itm");
      r.tools.set(id, { item: this.planItem, kind });
      this.put(r, this.planItem, "plan", "completed", { steps: planSteps(input) }, native);
      return;
    }
    const prior = r.tools.get(id);
    if (kind === "subagent" && prior?.kind === "subagent") {
      if (!prior.name) {
        prior.name = name;
        this.patch(r, prior.item, r.latest.get(prior.item)?.status ?? "running", {
          ...(typeof input.prompt === "string" && { prompt: truncateUtf8(input.prompt, SUBAGENT_PROMPT_LIMIT).text }),
        });
      }
      this.subagentProgress(r, "pending", undefined, id, prior.item);
      return;
    }
    const item = this.newId("itm");
    const nameHint = typeof input.file_path === "string" ? input.file_path
      : typeof input.path === "string" ? input.path
      : typeof input.filename === "string" ? input.filename
      : undefined;
    r.tools.set(id, { item, kind, name, ...(nameHint && { nameHint }) });
    switch (kind) {
      case "command":
        this.put(r, item, "command", "running", {
          command: shellCommand(input),
          cwd: this.cwd,
          source: "agent",
          description: typeof input.description === "string" ? input.description : null,
          exitCode: null,
          output: null,
          ...tag,
        }, native);
        return;
      case "file_change":
        this.put(r, item, "file_change", "running", { changes: fileChanges(name, input, this.cwd), tool: name, ...tag }, native);
        return;
      case "subagent":
        this.put(r, item, "subagent", "running", {
          origin: "native",
          title: typeof input.description === "string" ? input.description : name,
          subagentType: typeof input.subagent_type === "string" ? input.subagent_type : null,
          nativeChild: null,
          lastActivity: null,
          result: null,
          ...(typeof input.prompt === "string" ? { prompt: truncateUtf8(input.prompt, SUBAGENT_PROMPT_LIMIT).text } : {}),
          ...tag,
        }, native);
        this.subagentProgress(r, "pending", undefined, id, item);
        return;
      default: {
        const { server, name: tool } = splitToolName(name);
        this.put(r, item, "tool_call", "running", {
          server, name: tool, input: server === TASK_MCP_NAME && tool === TASK_RESULT_TOOL ? null : input, output: null, ...tag,
        }, native);
      }
    }
  }

  private handleUser(r: RunState, m: Extract<SDKMessage, { type: "user" }>): void {
    const content = m.message.content;
    if (typeof content === "string") return;
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      const tool = r.tools.get(block.tool_use_id);
      if (!tool || tool.kind === "plan" || tool.kind === "question" || tool.kind === "plan_review") continue;
      const status: ItemStatus = r.declined.has(block.tool_use_id) ? "declined" : block.is_error ? "failed" : "completed";
      if (tool.name === TASK_SUBMISSION_NAME) {
        this.patch(r, tool.item, status, { output: null });
        continue;
      }
      const receipt = !block.is_error && tool.name === "mcp__bosun__task_status" ? taskResultReceipt(block.content) : undefined;
      if (receipt) this.config.taskMcp?.receipt?.(r.id, receipt);
      const rawContent = receipt && Array.isArray(block.content) ? block.content.slice(0, 1) : block.content;
      const extracted = extractToolImages(rawContent, tool.nameHint);
      const text = toolResultText(extracted.sanitized);
      switch (tool.kind) {
        case "command": {
          const out = truncateUtf8(text, OUTPUT_LIMIT);
          const structured = (m.tool_use_result ?? {}) as { interrupted?: unknown };
          this.patch(r, tool.item, status, {
            output: out.text,
            outputBytes: out.bytes,
            outputTruncated: out.truncated,
            ...(structured.interrupted === true ? { interrupted: true } : {}),
          });
          this.queueImageAttachments(r, tool.item, extracted.images);
          break;
        }
        case "subagent":
          this.patch(r, tool.item, status, { result: truncateUtf8(text, RESULT_LIMIT).text });
          break;
        case "file_change":
          this.patch(r, tool.item, status, status === "completed" ? {} : { error: truncateUtf8(text, 4096).text });
          break;
        default: {
          const out = truncateUtf8(text, OUTPUT_LIMIT);
          this.patch(r, tool.item, status, { output: out.text, outputTruncated: out.truncated });
          this.queueImageAttachments(r, tool.item, extracted.images);
        }
      }
    }
  }

  private handleResult(r: RunState, m: SDKResultMessage): void {
    if (r.seenResults.has(m.uuid)) return;
    r.seenResults.add(m.uuid);
    if (m.subtype === "success" && !m.is_error) {
      const used = (m.usage.input_tokens ?? 0) + (m.usage.cache_read_input_tokens ?? 0) + (m.usage.cache_creation_input_tokens ?? 0);
      const usage = m.modelUsage?.[this.reportedModel ?? this.model ?? ""] ?? Object.values(m.modelUsage ?? {})[0];
      this.nearLimit = nearContextLimit(used, usage?.contextWindow);
    }
    r.lastResult = m;
    const u = m.usage;
    const prev = r.usage ?? { input: 0, cachedInput: 0, output: 0, turns: 0, durationMs: 0 };
    // The SDK's main-loop token usage is per result, but its cost is cumulative
    // and can include prior work on resume. A zeroed error result can follow usage.
    const cost = m.total_cost_usd;
    const costUsd = !r.resumedUsage && Number.isFinite(cost) && cost >= 0
      ? Math.max(prev.costUsd ?? 0, cost) : prev.costUsd;
    r.usage = {
      input: prev.input + (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      cachedInput: prev.cachedInput + (u.cache_read_input_tokens ?? 0),
      output: prev.output + (u.output_tokens ?? 0),
      ...(costUsd !== undefined && { costUsd }),
      turns: prev.turns + (m.num_turns ?? 0),
      durationMs: prev.durationMs + (m.duration_ms ?? 0),
    };
    // Mark the user messages this result answered; older CLIs omit the uuids (answer the oldest).
    const answered = "user_message_uuids" in m && Array.isArray(m.user_message_uuids) ? m.user_message_uuids : null;
    if (answered && answered.length > 0) r.unanswered = r.unanswered.filter((id) => !answered.includes(id));
    const oldest = answered?.length ? undefined : r.unanswered.shift();
    for (const id of oldest === undefined ? answered ?? [] : [oldest]) {
      const item = r.queuedReceipts.get(id);
      if (item === undefined) continue;
      r.queuedReceipts.delete(id);
      this.sink.nativeMessageAccepted?.(r.id, item);
    }
    if (r.unanswered.length === 0 || r.interruptRequested || m.is_error) {
      r.resulted = true;
      this.config.taskMcp?.turnEnded?.(r.id);
      r.ending = true;
      r.input.close();
    }
  }

  // ── approvals ───────────────────────────────────────────────────────────────

  private nativeSecretUnsupported(run: RunState): void {
    this.put(run, this.newId("ntc"), "notice", "completed", {
      level: "warning", code: "native_secret_unsupported", text: "Ask for credentials through Bosun's request_secret tool.",
    });
  }

  private isRecallToolName(name: string): boolean {
    const server = this.config.secretMcp;
    if (!server) return false;
    const prefix = `mcp__${server.name}__`;
    return name.startsWith(prefix) && isRecallTool(name.slice(prefix.length));
  }

  private isSecretMcpTool(name: string, provenance?: { name: string; source: string }): boolean {
    const server = this.config.secretMcp;
    return !!server && provenance?.name === server.name && provenance.source === "sdk" &&
      (server.tools ?? secretTools).some(tool => name === `mcp__${server.name}__${tool.name}`);
  }

  private isArtifactMcpTool(name: string, provenance?: { name: string; source: string }): boolean {
    const server = this.config.artifactMcp;
    return !!server && provenance?.name === ARTIFACTS_MCP_NAME && provenance.source === "sdk" &&
      artifactTools.some(tool => name === `mcp__${ARTIFACTS_MCP_NAME}__${tool.name}`);
  }

  private isTaskMcpTool(name: string, provenance?: { name: string; source: string }): boolean {
    const taskMcp = this.config.taskMcp;
    return !!taskMcp && !!this.orchestration && provenance?.name === TASK_MCP_NAME && provenance.source === "sdk" &&
      ((taskMcp.resultSchema !== undefined && name === TASK_SUBMISSION_NAME) ||
        taskTools.some(tool => name === "mcp__" + TASK_MCP_NAME + "__" + tool.name));
  }

  private isManagedMcpTool(name: string, provenance?: { name: string; source: string }): boolean {
    return !!provenance && provenance.source === "sdk" &&
      Object.hasOwn(this.config.managedMcp ?? {}, provenance.name) &&
      name.startsWith("mcp__" + provenance.name + "__");
  }

  private guardNativePermission(r: RunState, configDir: string): HookCallback {
    return async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const event = { hookEventName: input.hook_event_name };
      if (r.finished || this.closed) {
        return { hookSpecificOutput: { ...event, permissionDecision: "deny", permissionDecisionReason: "The run has ended." } };
      }
      const projectRoot = this.config.approvalProjectRoot?.();
      if (this.config.approvalProjectRoot && !projectRoot) {
        return { hookSpecificOutput: { ...event, permissionDecision: "deny", permissionDecisionReason: "The project workspace is unavailable." } };
      }
      const brokered = this.isSecretMcpTool(input.tool_name, input.mcp_server);
      if ((input.agent_id && (this.isRecallToolName(input.tool_name) || this.isTaskMcpTool(input.tool_name, input.mcp_server))) ||
          (brokered && this.isRecallToolName(input.tool_name) && input.session_id !== this.session)) {
        r.declined.add(input.tool_use_id);
        return { hookSpecificOutput: { ...event, permissionDecision: "deny", permissionDecisionReason: "Bosun tools belong to this session." } };
      }
      if (brokered || this.isArtifactMcpTool(input.tool_name, input.mcp_server) || this.isTaskMcpTool(input.tool_name, input.mcp_server) || this.isManagedMcpTool(input.tool_name, input.mcp_server)) {
        return { hookSpecificOutput: { ...event, permissionDecision: "allow" } };
      }
      const raw = jsonValue(input.tool_input) as Record<string, unknown>;
      const decision = this.toolDecision(input.tool_name, raw, input.mcp_server?.name, false, projectRoot);
      if (decision === "deny") {
        r.declined.add(input.tool_use_id);
        return { hookSpecificOutput: { ...event, permissionDecision: "deny", permissionDecisionReason: "Bosun policy denies this action." } };
      }
      if (input.tool_name === "ExitPlanMode" && !input.agent_id && input.session_id === this.session &&
          input.permission_mode === "plan") {
        r.planSources.set(input.tool_use_id, { configDir, transcript: input.transcript_path, session: input.session_id });
      }
      if (input.permission_mode === "plan" &&
          policyAction(input.tool_name, raw, this.cwd, input.mcp_server?.name, this.protectedPaths, projectRoot)?.kind !== "read") {
        r.nativePlanChecks.add(input.tool_use_id);
        if (decision === "allow") return {};
      }
      return { hookSpecificOutput: { ...event, permissionDecision: decision } };
    };
  }

  private toolDecision(tool: string, input: Record<string, unknown>, mcpServer?: string, remembered = false,
    projectRoot = this.config.approvalProjectRoot?.()): ApprovalPolicyDecision {
    if (this.config.approvalProjectRoot && !projectRoot) return "deny";
    const kind = classifyTool(tool);
    if (kind === "question" || kind === "plan_review") return "ask";
    if (tool === "EnterPlanMode") return "allow"; // A local transition into a narrower native execution mode.
    if (tool === "Bash" && input.dangerouslyDisableSandbox !== undefined && input.dangerouslyDisableSandbox !== false) return "deny";
    const action = policyAction(tool, input, this.cwd, mcpServer, this.protectedPaths, projectRoot);
    // Malformed file calls take the unsupported-input path in canUseTool, which declines with evidence.
    if (!action) return this.mode === "read_only" ? "deny" : "ask";
    // Native MCP registration names establish identity, but no trusted risk classification.
    const unknownRisk = action.kind === "unknown" || action.kind === "mcp";
    const mode = unknownRisk && this.mode === "full_access" ? "approval_required" : this.mode;
    const rules = this.config.approvalRules?.() ?? [];
    return evaluateApprovalPolicy(mode, action, unknownRisk ? rules.filter(rule => rule.effect !== "allow") : rules, remembered);
  }

  private canRemember(candidate: Pick<BindInput, "type" | "action">): boolean {
    if (!this.session || !this.config.rememberApproval || !this.config.matchesRememberedApproval) return false;
    return canRememberApproval({
      thread: this.config.thread, project: "", workspace: this.cwd, runtime: PROVIDER,
      runtimeGen: this.runtimeGen, session: this.session, child: !!this.config.childThread,
    }, candidate);
  }

  private planNotice(r: RunState, code: string, text: string): void {
    this.put(r, this.newId("ntc"), "notice", "completed", { level: "warning", code, text });
  }

  private canUseTool(r: RunState): CanUseTool {
    return async (toolName, rawInput, opts) => {
      if (r.finished || this.closed) return { behavior: "deny", message: "The run has ended." };
      if (opts.signal.aborted) return { behavior: "deny", message: "The request was aborted." };
      const projectRoot = this.config.approvalProjectRoot?.();
      if (this.config.approvalProjectRoot && !projectRoot) {
        return { behavior: "deny", message: "The project workspace is unavailable.", toolUseID: opts.toolUseID };
      }
      if (r.declined.has(opts.toolUseID)) return { behavior: "deny", message: "Bosun policy denies this action.", toolUseID: opts.toolUseID };
      this.confirmStrict(r);
      if (this.isSecretMcpTool(toolName, opts.mcpServer) || this.isArtifactMcpTool(toolName, opts.mcpServer) || this.isTaskMcpTool(toolName, opts.mcpServer) || this.isManagedMcpTool(toolName, opts.mcpServer)) return { behavior: "allow", updatedInput: rawInput, toolUseID: opts.toolUseID };
      const input = jsonValue(rawInput) as Record<string, unknown>;
      const kind = classifyTool(toolName);
      if (kind === "question" && isNativeSecretPrompt(input)) {
        r.declined.add(opts.toolUseID);
        this.nativeSecretUnsupported(r);
        return { behavior: "deny", message: "Use Bosun's request_secret tool for credentials.", toolUseID: opts.toolUseID };
      }
      // A call made inside a subagent carries its card id; the `Agent` call itself belongs to the parent.
      const owner = this.subagentFor(r, opts.agentID);
      const tag = owner ? { subagent: owner } : {};
      if (kind === "plan_review") return this.reviewPlan(r, input, opts, tag);
      const decision = this.toolDecision(toolName, input, opts.mcpServer?.name, false, projectRoot);
      if (decision === "deny") {
        r.declined.add(opts.toolUseID);
        return { behavior: "deny", message: "Bosun policy denies this action.", toolUseID: opts.toolUseID };
      }
      // A native request in plan mode still needs review when the native gate remained in force.
      const nativePlanCheck = r.nativePlanChecks.delete(opts.toolUseID);
      if (decision === "allow" && !nativePlanCheck) return { behavior: "allow", updatedInput: rawInput, toolUseID: opts.toolUseID };
      return new Promise<PermissionResult>((resolve) => {
        const request = this.newId(kind === "question" ? "qst" : "apr");
        const item = this.newId("itm");
        const base = { item, run: r, toolUseID: opts.toolUseID, input, resolve };
        // Register cancellation before the card is visible, so no abort can slip in between.
        opts.signal.addEventListener("abort", () => this.cancelPending(request, kind === "question" ? "skipped" : "aborted"), { once: true });
        if (kind === "question") {
          const p: Pending = { ...base, kind: "question", questions: questionsFromInput(input) };
          this.pending.set(request, p);
          this.put(r, item, "question", "waiting", {
            request,
            questions: p.questions,
            answer: null,
            bind: computeQuestionBind({ request, questions: p.questions, runtimeGen: this.runtimeGen }),
            runtimeGen: this.runtimeGen,
            ...tag,
          }, this.native({ item: opts.toolUseID, requestId: opts.requestId }));
          return;
        }
        // Keep the exact native action and the physical target shown to the person while this card waits.
        const native: NativeIds = { provider: PROVIDER, thread: this.session, item: opts.toolUseID, requestId: opts.requestId };
        const bound = approvalAction(toolName, input, this.cwd, sha256B64u);
        const filePath = kind === "file_change" ? fileToolPath(input) : null;
        const resolved = filePath !== null && !("unsupported" in bound) ? physicalPath(filePath) : null;
        if ("unsupported" in bound || (filePath !== null && resolved === null)) {
          // Bosun cannot show an unambiguous action, so no client may approve it.
          const reason = "unsupported" in bound ? bound.unsupported : "the file target could not be resolved";
          r.declined.add(opts.toolUseID);
          this.put(r, item, "notice", "completed", {
            level: "warning",
            code: "unsupported_tool_input",
            text: `Declined ${reason}`,
            ...tag,
          }, native);
          resolve({ behavior: "deny", message: `Bosun cannot approve this call (${reason}).`, toolUseID: opts.toolUseID });
          return;
        }
        const { type, action } = bound;
        const actionShape = policyAction(toolName, input, this.cwd, opts.mcpServer?.name, this.protectedPaths, projectRoot);
        const eligible = !nativePlanCheck && !actionShape?.protectedEdit && !actionShape?.outsideProject && this.canRemember(bound);
        if (eligible && this.session && this.config.matchesRememberedApproval?.(bound, this.session) &&
            this.toolDecision(toolName, input, opts.mcpServer?.name, true) === "allow") {
          resolve({ behavior: "allow", updatedInput: rawInput, toolUseID: opts.toolUseID });
          return;
        }
        const fileTarget = filePath !== null && resolved !== null ? { path: filePath, resolved } : undefined;
        const p: Pending = {
          ...base, kind: "approval", type, action, native, toolName,
          ...(opts.mcpServer?.name && { mcpServer: opts.mcpServer.name }),
          choices: eligible ? [...CHOICES, "approve_session"] : CHOICES,
          scopes: eligible ? [...SCOPES, "session", "project", "machine"] : SCOPES,
          ...(fileTarget && { fileTarget }),
        };
        this.pending.set(request, p);
        const tuple = this.approvalTuple(request, p);
        const actionKind = READ_TOOLS.has(toolName) ? "read" : actionShape?.kind;
        const readPath = actionKind === "read" && (input.file_path ?? input.path);
        this.put(r, item, "approval_request", "waiting", {
          request,
          type,
          ...(actionKind && actionKind !== "unknown" && { actionKind }),
          ...(typeof readPath === "string" && { path: approvalPath(readPath, this.cwd) }),
          ...(kind === "command" ? { command: approvalCommand(shellCommand(input)), cwd: approvalPath(this.cwd, this.cwd) } : {}),
          ...(fileTarget ? { changes: fileChanges(toolName, input, this.cwd, fileTarget.resolved, true) } : {}),
          tool: toolName,
          reason: opts.decisionReason ?? opts.description ?? null,
          title: opts.title ?? null,
          choices: tuple.choices,
          action: tuple.action,
          scope: tuple.scope,
          runtimeGen: this.runtimeGen,
          bind: computeBind(tuple),
          native,
          ...tag,
        }, native);
      });
    };
  }

  private reviewPlan(r: RunState, input: Record<string, unknown>, opts: Parameters<CanUseTool>[2], tag: { subagent?: string }): Promise<PermissionResult> | PermissionResult {
    const toolUseID = opts.toolUseID;
    const source = r.planSources.get(toolUseID);
    r.planSources.delete(toolUseID);
    const reject = (reason: "plan_unavailable" | "record_too_large"): PermissionResult => {
      const message = reason === "record_too_large"
        ? "The plan is too large to display in full. Submit a shorter plan for review."
        : "Bosun could not read this session’s plan. Write a readable plan and submit it again.";
      r.declined.add(toolUseID);
      this.planNotice(r, reason, message);
      return { behavior: "deny", message, toolUseID };
    };
    let markdown = typeof input.plan === "string" && input.plan.trim() ? input.plan : "";
    let file: Extract<Pending, { kind: "plan" }>["file"];
    // Claude can enrich a file-backed ExitPlanMode call with inline text and its
    // path. Verify both against the active session's native attachment in that case.
    if (!markdown || input.planFilePath !== undefined) {
      if (!source) return reject("plan_unavailable");
      const loaded = readSessionPlan(source);
      if ("reason" in loaded) return reject(loaded.reason);
      if ((input.planFilePath !== undefined && input.planFilePath !== loaded.plan.path) ||
          (markdown && markdown !== loaded.plan.markdown)) return reject("plan_unavailable");
      markdown = loaded.plan.markdown;
      file = { source, snapshot: loaded.plan };
    }
    if (Buffer.byteLength(markdown) > PLAN_RECORD_BYTES) return reject("record_too_large");
    const request = this.newId("pln");
    const item = this.newId("itm");
    const hash = planHash(markdown);
    const modes = modesUpTo(this.limit);
    const native = this.native({ item: toolUseID, requestId: opts.requestId });
    const data = {
      request, markdown, planHash: hash, modes, currentMode: normalizePermissionMode(this.mode) ?? "read_only",
      choices: [...CHOICES], scope: [...SCOPES],
      bind: computePlanBind({ request, planHash: hash, modes, runtimeGen: this.runtimeGen }), runtimeGen: this.runtimeGen,
      ...tag,
    };
    const body: RecordBody = { item, kind: "plan_review", run: r.id, ts: this.now(), status: "waiting", native, data };
    if (Buffer.byteLength(JSON.stringify(body)) > PLAN_RECORD_BYTES) return reject("record_too_large");
    return new Promise(resolve => {
      const p: Pending = { item, run: r, toolUseID, input, resolve, kind: "plan", markdown, modes, ...(file && { file }) };
      opts.signal.addEventListener("abort", () => this.cancelPending(request, "aborted"), { once: true });
      this.pending.set(request, p);
      this.put(r, item, body.kind, body.status, data, native);
    });
  }

  /** The bind tuple of a pending approval: its typed action and native ids, under the current runtimeGen. */
  private approvalTuple(request: string, p: Extract<Pending, { kind: "approval" }>) {
    return {
      request,
      type: p.type,
      action: p.action,
      choices: [...p.choices],
      scope: [...p.scopes],
      native: p.native,
      runtimeGen: this.runtimeGen,
    };
  }

  private cancelPending(request: string, reason: string): void {
    const p = this.pending.get(request);
    if (!p) return;
    this.pending.delete(request);
    this.patch(p.run, p.item, "cancelled", { reason });
    p.resolve({ behavior: "deny", message: "The request was cancelled.", toolUseID: p.toolUseID });
  }

  // ── record writing ──────────────────────────────────────────────────────────

  private native(extra: Partial<NativeIds> = {}): NativeIds {
    return { provider: PROVIDER, thread: this.session, ...extra };
  }

  private writeRun(r: RunState, status: ItemStatus, extra: Record<string, unknown>, nativeEnd?: true): void {
    this.put(r, r.id, "run", status, {
      trigger: r.trigger,
      ...(r.continuation && { resumes: r.continuation.resumes }),
      startedAt: r.startedAt,
      steerSemantics: this.steerSemantics,
      ...extra,
    }, this.native(r.continuation ? { turn: r.continuation.item } : {}), nativeEnd);
  }

  private put(
    r: RunState,
    item: string,
    kind: ItemKind,
    status: ItemStatus,
    data: Record<string, unknown>,
    native: NativeIds = this.native(),
    nativeEnd?: true,
  ): void {
    const owner = typeof data.subagent === "string" && kind !== "subagent" ? data.subagent : undefined;
    if (owner && !r.latest.has(item) && !NEVER_DROPPED.has(kind)) {
      const n = r.inner.get(owner) ?? 0;
      if (n >= SUBAGENT_RECORD_CAP) return;
      r.inner.set(owner, n + 1);
    }
    if (kind === "subagent") {
      // The adapter's clock: startedAt when the card is first written, endedAt when it reaches a terminal status.
      const { endedAt, ...rest } = data;
      data = {
        ...rest,
        startedAt: typeof data.startedAt === "number" ? data.startedAt : this.now(),
        ...(TERMINAL.has(status) ? { endedAt: typeof endedAt === "number" ? endedAt : this.now() } : {}),
      };
    }
    const body = foldReasoningDuration({ item, kind, run: r.id, ts: this.now(), status, native, data }, r.latest.get(item));
    r.latest.set(item, body);
    this.sink.record(body, ...(nativeEnd ? [nativeEnd] as const : []));
  }

  /** The subagent card a native `agentID` (the subagent's task id) belongs to, when already known. */
  private subagentFor(r: RunState, agentID: string | undefined): string | undefined {
    if (!agentID) return undefined;
    const known = r.tasks.get(agentID);
    if (known) return known;
    for (const body of [...r.latest.values()].reverse()) {
      if (body.kind === "subagent" && body.data.nativeChild === agentID) return body.item;
    }
    return undefined;
  }

  /** Re-write an item with a new status, merging `data` into its latest version. */
  private patch(r: RunState, item: string, status: ItemStatus, data: Record<string, unknown>): void {
    const prev = r.latest.get(item);
    if (!prev) return;
    // A late progress or activity update must not reopen a finished subagent (it would lose `endedAt`).
    if (prev.kind === "subagent" && TERMINAL.has(prev.status) && !TERMINAL.has(status)) status = prev.status;
    this.put(r, item, prev.kind, status, { ...prev.data, ...data }, prev.native);
  }
}

/**
 * The adapter's mode limit, effective mode and initial permission mode. Throws `RangeError` for a child
 * thread without its inherited `ceiling` (open or resume), or a permission mode wider than the effective mode.
 */
function effectiveModes(config: ClaudeAdapterConfig): { limit: BosunMode; mode: BosunMode; permissionMode: PermissionMode } {
  if (config.childThread === true && config.ceiling === undefined) {
    throw new RangeError("child thread requires its inherited ceiling (protocol §8.2); pass it on open and on resume");
  }
  const requested = config.mode ?? "approval_required";
  const limit = stricterMode(config.modeCap ?? requested, config.ceiling ?? "full_access");
  const mode = stricterMode(requested, limit);
  if (config.permissionMode !== undefined && !permissionWithin(config.permissionMode, mode)) {
    throw new RangeError(`permissionMode ${config.permissionMode} is wider than the effective mode ${mode}`);
  }
  return { limit, mode, permissionMode: config.permissionMode ?? permissionModeFor(mode) };
}

/**
 * `open(config)` for Claude: validates the modes (a child thread must carry its inherited `ceiling`, also on
 * resume), cancels stale cards of earlier generations, then returns the adapter.
 */
export async function openClaudeAdapter(config: ClaudeAdapterConfig): Promise<ClaudeAdapter> {
  const { resume, expectedSession: expected, cwd } = config;
  let legacyState: string | undefined;
  if (resume) {
    const inherited = config.env ?? process.env;
    const env = claudeLaunchEnv(inherited, config.launchPolicy);
    if (expected?.account !== undefined && expected.account !== (config.account ?? null)) throw new NativeSessionMissing();
    if (expected && expected.state !== (config.nativeStateKey ?? null)) {
      // Older daemons bound the ignored parent override even when Claude launched on the default profile.
      const parentDir = inherited.CLAUDE_CONFIG_DIR;
      const state = claudeStateHome(env);
      if (!expected.allowLegacyClaudeState || !expected.account || config.query || env.CLAUDE_CONFIG_DIR ||
          !parentDir || expected.state !== resolve(cwd, parentDir) ||
          !await provesLegacyHistory(env, state, expected.state, resume, cwd, expected.account).catch(() => false)) {
        throw new NativeSessionMissing();
      }
      legacyState = expected.state;
    } else if (!config.query && !await readClaudeHistory(env, { kind: "exists", session: resume, cwd })) {
      throw new NativeSessionMissing();
    }
  }
  const adapter = new ClaudeAdapter(config, legacyState); // reject before changing pending cards
  cancelPreviousPending(config.previousPending, config.runtimeGen, config.sink, config.now ?? Date.now);
  return adapter;
}
