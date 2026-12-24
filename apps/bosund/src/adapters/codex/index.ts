import { billingFailure, type RuntimeBillingEvidence } from "../../billing/dispatch.ts";
import { isRecallTool } from "../../recall/tools.ts";
import { classifySessionFailure, nearContextLimit } from "../session-failure.ts";
import { approvalAddition, approvalCommand, approvalPatch, approvalPath } from "../approval-display.ts";
import { taskResultReceipt, taskSpawnBatchResult, taskSpawnFailure, taskSpawnFailureMessage, taskSpawnResult, type TaskMcpHttp } from "../../subtasks/mcp.ts";
import { inspectSpawnInput, inspectSpawnTasksInput } from "../../subtasks/tools.ts";
import { codexProbeObservations } from "../../inventory/ratelimits.ts";
import { activeCodexAccount, readCodexQuota, type CodexAccountResponse } from "../../inventory/runtimes-probe.ts";
import { codexLimitFailure, codexQuotaProbe } from "./limits.ts";
import { usageLimit } from "../failures.ts";
import { isAbsolute, join, resolve } from "node:path";
import { userHome } from "../../config.ts";
import type { ApprovalPolicyDecision } from "../../approval-policy.ts";
import { canRememberApproval, isRememberableExecutable, type RememberedApprovalAction } from "../../remembered-approval.ts";
import { verifyTerminalDirectory } from "../../terminal/cwd.ts";
import { codexLogin } from "../../secrets/delivery.ts";
import { isNativeSecretPrompt } from "../../secrets/tools.ts";
import { CODEX_CLOSED_TOOL_PATH, codexLaunch, codexStateHome, createCodexBunPath } from "./launch.ts";
import { effectiveMode } from "../mode.ts";
import { parseRecordBody, progressTerminal, progressTime, type ChildProgressStatus, type ItemKind, type ItemStatus, type NativeIds, type LimitWindow, type ProgressTerminal, type RecordBody } from "@bosun/protocol";
import { computeBind, computeQuestionBind, sameBind } from "../bind.ts";
import {
  attachmentPaths, taskReferenceHint, cancelPreviousPending, defaultNewId, dispatchRefusal, provenanceHeader, 
  NativeImportUnavailable, NativeSessionMissing, type AdapterConfig, type BosunMode, type CommandResult,
  type Failure, type InterruptInput, type RunOutcome, type RuntimeAdapter, type StartRunInput,
  type StartRunResult, type SteerInput, type UserInput, type VerifiedAnswer, type VerifiedApproval, transportGate, withDelivery, type DeliveryEvidence, type TurnSubmission,
} from "../types.ts";
import {
  approvalBinding, approvalMethods, approvalResult, evaluateCodexFileChangePolicy, isSpawnTool,
  isVerifiedManagedWorktree, mcpElicitation, taskConsentCall, taskElicitationInput,
  targetDiscoveryCall, targetDiscoveryElicitation, visibleSpawnInput,
  type ApprovalBinding, type NativeApproval,
} from "./approvals.ts";
import {
  classify, codexThreadWriterConflict, commandOutput, digest, fileChanges, id, itemStatus, nativeAnswers, nativeCommand, nativeQuestions, number, planSteps, string,
  usageSample, usageSince, zeroUsage, type Change, type CodexQuestion,
} from "./records.ts";
import { CodexAdapterError, isId, object, RpcError, type JsonObject, type RequestId, type RpcEvent } from "./rpc.ts";
import { CODEX_FORK_ROUTE, resumeCodexReference, waitForCodexWriterRelease } from "./reference-fork.ts";
import { sessionFailure, SharedCodexServer, type CodexSession } from "./server.ts";
import { ChildTranscript } from "./child-transcript.ts";
import { PROJECT_READ_INSTRUCTIONS, serveProjectRead, type ProjectReadCall } from "./project-read.ts";
import { READ_ERROR, readArguments } from "./project-read-worker.ts";
import type { ProjectReadRoot } from "../types.ts";
import { appendTaskGuidance, taskGuidance } from "../task-guidance.ts";
import { extractToolImages, readConfinedProjectImage, sealToolImages, type ExtractedImage } from "../tool-images.ts";

import { ARTIFACT_TOOLS } from "../../artifacts/mcp.ts";
import { TASK_MCP_NAME, TASK_RESULT_TOOL, TASK_TOOL_TIMEOUT_SEC } from "../../subtasks/tools.ts";

export interface CodexOptions extends AdapterConfig {
  /** The verifier must inspect this app-server thread's effective request route. */
  attestBilling?(request: { rpc: Pick<import("./rpc.ts").AppServer, "request">; cwd: string; thread: string;
    provider: string | undefined; model: string | null | undefined;
    operation: "start" | "steer" }): Promise<RuntimeBillingEvidence | undefined>;
  developmentPorts?: boolean;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy?: "never" | "untrusted" | "on-request";
  mode?: BosunMode;
  modeCap?: BosunMode;
  /** Additional machine- or repository-configured protected paths (e.g. git core.hooksPath). */
  protectedPaths?: readonly string[];
  /** True when launch-time `core.hooksPath` lookup could not be verified; forces file_change policy to fail closed. */
  hooksPathUnverified?: boolean;
  /** Trusted daemon configuration, shared across processes for native resume. */
  env?: Record<string, string | undefined>;
  /** Explicit per-machine opt-in to API key auth from the configured environment. */
  allowApiKey?: boolean;
  /** Executable found by local runtime discovery. */
  executable?: string;
  projectReadVersion?: string | null | undefined;
  /** Transport fixture override. */
  argv?: readonly string[];
  readQuota?: (server: Pick<import("./rpc.ts").AppServer, "request">) => Promise<CodexAccountResponse>;
  /** Release an idle app-server session after this long without turns. Defaults to 5 min. */
  idleReleaseMs?: number;
}

export const CODEX_IDLE_RELEASE_MS = 5 * 60_000;

const unsupportedRules: Failure = {
  class: "permission_error", retryable: false, message: "This Codex runtime cannot enforce Bosun approval rules.",
};
const accountReadAttempts = 3;
const taskResultInstructions = [
  "Before ending this structured child turn, find mcp__bosun__submit_task_result and call it with the result field containing your JSON value.",
  "Confirm the tool returned accepted: true. If validation fails, correct the value using the schema in the tool description and submit again while attempts remain.",
  "For an approval-gated command, check the command result and preserve its exit status or process session ID, including when calling it through a wrapper. If the command is still running, wait for that same process to exit.",
].join("\n");

interface Run {
  id: string;
  turn: string;
  root: string;
  startedAt: number;
  trigger: StartRunInput["trigger"];
  resumes?: string;
  account?: string | null;
  terminalPending?: boolean;
  resolveDone: (outcome: RunOutcome) => void;
  terminal?: boolean;
  interruptRequested?: number;
  failed?: ReturnType<typeof classify>;
  plan?: JsonObject;
  /** Completed item IDs remain marked until turn end so late deltas cannot replace the final record. */
  reasoning?: Map<string, ReasoningDraft | null>;
  usage?: JsonObject;
  usageBaseline: ReturnType<typeof usageSample>;
  usageModel?: string;
  usageSampleTotal?: ReturnType<typeof usageSample>;
  itemCompaction?: boolean;
  noticeCompaction?: boolean;
  targetDiscovery?: Map<string, RequestId | null>;
  taskConsentCalls?: Map<string, TaskConsentCall>;
  collabStarts?: Map<string, JsonObject>;
  projectReadClient?: string;
  projectReads?: Map<string, { tool: string; args: JsonObject; claimed: boolean; ended: boolean }>;
  children?: Set<string>;
  childTurns?: Map<string, Set<string>>;
  pendingUploads?: Promise<void>[];
  pendingImages?: Map<string, JsonObject>;
  /** A continue, or a start with a stop proof: its native end is reported. */
  reportsEnd?: true;
}

interface ReasoningDraft {
  announced?: true;
  summary: Map<number, string>;
  text: Map<number, string>;
}

function reasoningData(item: JsonObject, draft?: ReasoningDraft | null): JsonObject {
  const parts = (value: unknown, streamed?: Map<number, string>) => {
    const final = Array.isArray(value) ? value.filter((part): part is string => typeof part === "string" && !!part.trim()) : [];
    return final.length ? final : [...(streamed ?? [])].sort(([a], [b]) => a - b).map(([, part]) => part).filter(part => part.trim());
  };
  const summary = parts(item.summary, draft?.summary);
  const text = parts(item.content, draft?.text);
  return { summary, text: text.length ? text : null };
}

const omittedSpawnInput = { omitted: "invalid_spawn_arguments" };

interface TaskConsentCall {
  input?: NonNullable<ReturnType<typeof taskConsentCall>>;
  requestId?: RequestId;
}

type ChildCard = Pick<RecordBody, "item" | "status" | "data" | "run" | "native">;

function liveChildStatus(status: ItemStatus): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function acceptsChildStatus(previous: ChildCard | undefined, observed: ChildProgressStatus | undefined): boolean {
  if (!previous || liveChildStatus(previous.status)) return true;
  // Parent snapshots can describe an earlier worker execution across parent turns.
  // Reopening a terminal card requires a verified child turn.
  return observed !== undefined && !liveChildStatus(observed);
}

function collabReceivers(item?: JsonObject): string[] {
  return Array.isArray(item?.receiverThreadIds) ? [...new Set(item.receiverThreadIds.filter(id))] : [];
}

function collabChildStatus(item: JsonObject, state?: JsonObject): ChildProgressStatus | undefined {
  switch (state?.status) {
    case "pendingInit": return "pending";
    case "running": case "completed": case "interrupted": return state.status;
    case "errored": return "failed";
    case "shutdown": return "cancelled";
    case undefined:
      if (item.tool === "spawnAgent" && (item.status === "inProgress" || item.status === "completed")) return "pending";
  }
}

interface Dispatch {
  message: UserInput;
  /** Further messages sent in the same `turn/start` input, each recorded under its own item. */
  batch?: UserInput[];
  input: JsonObject[];
  delivery: "new" | "queue" | "steer";
  start?: Pick<Run, "id" | "trigger" | "resolveDone" | "resumes" | "account">;
  settings?: StartRunInput["settings"];
  /** The stop proof of this start (`StartRunInput.submission`) and what it observed about the turn. */
  proof?: TurnSubmission;
  evidence?: DeliveryEvidence;
  adopted?: true;
  turn?: string;
  nativeItem?: string;
  accepted?: boolean;
  emitted?: boolean;
  emittedNativeItem?: string;
  early?: RpcEvent[];
}

type ChildApprovalScope = { card: string; run: Run; thread: string };

interface PendingApproval extends NativeApproval {
  child?: ChildApprovalScope;
  binding?: ApprovalBinding | undefined;
  display?: JsonObject;
  decision?: Pick<VerifiedApproval, "decision" | "by"> & { rule?: string };
  patchTimeout?: Timer | undefined;
}

interface PendingQuestion {
  native: NativeIds;
  request: string;
  questions: CodexQuestion[];
  bind: string;
  answer?: VerifiedAnswer;
}

class CodexAdapter implements RuntimeAdapter {
  readonly runtime = "codex" as const;
  readonly steerSemantics = "same_turn" as const;
  readonly batchInput = true;
  readonly runtimeGen: string;
  readonly idleReleaseMs: number;
  private readonly now: () => number;
  private readonly newId: (prefix: string) => string;
  private server!: SharedCodexServer;
  private readonly session: CodexSession = {
    onEvent: event => {
      // The pre-resume account check runs before a native thread is attached.
      if (event.id === undefined && event.method === "account/updated") {
        this.account = null;
        this.accountRevision++;
        this.server.clearChildren(this.session);
        return;
      }
      if (event.id === undefined && event.method === "account/rateLimits/updated") {
        // Quota notifications do not carry a user identity. Do not replay them after binding a thread.
        if (this.thread) this.accountLimits(event.params.rateLimits);
        return;
      }
      if (this.thread) this.receive(event);
      else if (this.early.length < 256) this.early.push(event);
      else throw new CodexAdapterError("runtime_handshake_overflow");
    },
    onFailure: () => this.sessionFailed(),
    onDisconnect: () => {
      try {
        this.disconnected();
      } finally {
        void this.close().catch(() => {});
      }
    },
    ownsChildRoot: root => !!this.options.sink.nativeChild && this.current?.root === root && !this.closed && !this.closing,
  };
  private thread?: string;
  private resumeParams: JsonObject = {};
  private writerDetached = false;
  private writerRelease?: Promise<void>;
  private writerRestore?: Promise<void>;
  private writerClosed?: (closed: boolean) => void;
  private taskMcpHttp: TaskMcpHttp | undefined;
  private bunPath?: ReturnType<typeof createCodexBunPath>;
  private projectRead?: ReturnType<typeof serveProjectRead>;
  private projectReadIdentity?: ProjectReadRoot;
  private model: string | undefined;
  private provider = "codex";
  private account: string | null = null;
  private accountRevision = 0;
  private current: Run | undefined;
  private reportedProvider: string | undefined;
  private last: Run | undefined;
  private totalUsage: ReturnType<typeof usageSample>;
  private readonly early: RpcEvent[] = [];
  private readonly startupWarnings = new Set<string>();
  private readonly dispatches = new Map<string, Dispatch>();
  private submitting: Promise<void> | undefined;
  private closing?: Promise<void>;
  private closed = false;
  private forcing = false;
  private readonly patches = new Map<string, Change[]>();
  private readonly approvals = new Map<RequestId, PendingApproval>();
  private readonly approvalRequests = new Map<string, PendingApproval>();
  private readonly questions = new Map<RequestId, PendingQuestion>();
  private nearLimit = false;
  private readonly deltas = new Map<string, number>();
  private readonly children = new Map<string, ChildCard>();
  private readonly lastChildTurns = new Map<string, string>();
  private readonly baseProtectedPaths: readonly string[];
  private readonly bosunStateRoots: readonly string[];

  private constructor(private readonly options: CodexOptions, resume: boolean) {
    this.runtimeGen = options.runtimeGen;
    this.idleReleaseMs = options.idleReleaseMs ?? CODEX_IDLE_RELEASE_MS;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? defaultNewId;
    this.totalUsage = resume ? undefined : zeroUsage;
    this.model = options.model;
    const launchEnv = codexLaunch(options).env;
    const bosunHome = launchEnv.BOSUN_HOME?.trim();
    this.baseProtectedPaths = [
      codexStateHome(launchEnv),
      ...(options.protectedPaths ?? []),
    ];
    this.bosunStateRoots = [
      join(userHome(launchEnv), ".bosun"),
      ...(bosunHome ? [resolve(bosunHome)] : []),
    ];
  }

  static async open(options: CodexOptions): Promise<CodexAdapter> {
    if (options.approvalRules?.().length) {
      throw new CodexAdapterError("approval_rules_unsupported", unsupportedRules);
    }
    const nativeThreadId = options.resume;
    if (nativeThreadId !== undefined && !id(nativeThreadId)) throw new CodexAdapterError("invalid_native_thread");
    cancelPreviousPending(options.previousPending, options.runtimeGen, options.sink, options.now ?? Date.now);
    const adapter = new CodexAdapter(options, nativeThreadId !== undefined);
    try {
      adapter.server = await SharedCodexServer.acquire(options, adapter.session);
      await adapter.server.ready;
      if (nativeThreadId && options.expectedSession &&
          (options.expectedSession.state !== adapter.nativeStateKey ||
            (options.expectedSession.account !== undefined && options.expectedSession.account !== await adapter.activeAccount()))) {
        throw new NativeSessionMissing();
      }
      if (nativeThreadId) adapter.server.claim(nativeThreadId, adapter.session);
      adapter.bunPath = createCodexBunPath(options.cwd, options.env, adapter.server.shellPath);
      if (process.platform === "darwin" && options.projectReadVersion === "0.172.0" &&
          !options.argv && options.executable && options.mode === "approval_required" &&
          !nativeThreadId && !options.childThread && !options.continuationRoute) {
        try {
          const root = options.projectReadRoot?.();
          if (root?.path === options.cwd) {
            adapter.projectReadIdentity = root;
            adapter.projectRead = serveProjectRead(options.executable, options.cwd, call => adapter.admitProjectRead(call));
          }
        } catch {
          // A missing local bridge never falls back to host filesystem access.
        }
      }
      const importedFork = options.expectedSession?.codexFork;
      const cwd = resolve(options.cwd);
      const guidance = taskGuidance();
      let developerInstructions: string | undefined;
      if (options.taskMcp?.http && guidance) {
        // The app-server resolves project and user layers for this checkout.
        // Keep only the one field needed to compose the native thread override.
        const result = await adapter.rpc.request("config/read", { cwd, includeLayers: false }, undefined, false).catch(() => undefined);
        const existing = object(result?.config)?.developer_instructions;
        if (existing === null || typeof existing === "string") {
          developerInstructions = appendTaskGuidance(existing ?? undefined, guidance);
          adapter.taskMcpHttp = options.taskMcp.http;
        }
      }
      const taskMcpHttp = adapter.taskMcpHttp;
      const structured = options.taskMcp?.resultSchema !== undefined;
      if (structured && !taskMcpHttp) {
        throw new CodexAdapterError("task_mcp_unavailable", {
          class: "runtime_unavailable", retryable: false, message: "Codex cannot attach the structured task result tool",
        });
      }
      const openParams = {
        cwd,
        ...(developerInstructions !== undefined && { developerInstructions }),
        ...(importedFork ? { model: importedFork.model, ...CODEX_FORK_ROUTE } : {
          model: options.model ?? null,
          ...(options.continuationRoute && options.continuationRoute.provider !== "codex" && { modelProvider: options.continuationRoute.provider }),
          sandbox: options.sandbox ?? "read-only",
          approvalPolicy: options.approvalPolicy ?? "never", approvalsReviewer: "user",
        }),
        config: {
          "shell_environment_policy.set.PATH": adapter.bunPath?.path ?? CODEX_CLOSED_TOOL_PATH,
          ...Object.fromEntries(Object.entries(options.artifactEnv ?? {}).map(([k, v]) => ["shell_environment_policy.set." + k, v])),
          ...(importedFork && { "features.goals": false }),
          ...(adapter.projectRead && { ["mcp_servers." + adapter.projectRead.name]: adapter.projectRead.config }),
          ...Object.fromEntries(Object.entries(options.managedMcp ?? {}).map(([name, url]) =>
            ["mcp_servers." + name, { url, tool_timeout_sec: 960 }])),
          ...(options.secretMcp && { ["mcp_servers." + options.secretMcp.name]: {
            url: options.secretMcp.url, http_headers: options.secretMcp.headers, tool_timeout_sec: 1860,
          } }),
          ...(options.artifactMcp && { ["mcp_servers." + options.artifactMcp.name]: {
            url: options.artifactMcp.url, http_headers: options.artifactMcp.headers, tool_timeout_sec: 120,
            tools: Object.fromEntries(ARTIFACT_TOOLS.map(name => [name, { approval_mode: "approve" }])),
          } }),
          ...(taskMcpHttp && { ["mcp_servers." + TASK_MCP_NAME]: {
            url: taskMcpHttp.url, http_headers: taskMcpHttp.headers, tool_timeout_sec: TASK_TOOL_TIMEOUT_SEC,
            ...(structured && { tools: { [TASK_RESULT_TOOL]: { approval_mode: "approve" } } }),
          } }),
        },
        ...(importedFork && { path: importedFork.path }),
      };
      const openNative = () => adapter.call(nativeThreadId ? "thread/resume" : "thread/start", {
        ...openParams,
        ...(nativeThreadId ? { threadId: nativeThreadId, excludeTurns: true } : { ephemeral: false }),
      }, result => {
        const native = object(result.thread);
        const thread = id(native?.id);
        if (!thread || (nativeThreadId && thread !== nativeThreadId)) throw new CodexAdapterError("invalid_native_thread");
        if (importedFork && (native?.path !== importedFork.path || native.forkedFromId !== importedFork.source ||
            native.cwd !== options.cwd || native.cliVersion !== "0.172.0" || native.attachedToThreadId != null)) {
          throw new CodexAdapterError("invalid_native_thread");
        }
        // Bind before reading the next stdout frame, which can arrive in the same chunk.
        adapter.server.claim(thread, adapter.session);
        adapter.thread = thread;
        adapter.resumeParams = { ...openParams, threadId: thread, excludeTurns: true };
        adapter.reportedProvider = id(result.modelProvider) ?? id(object(result.thread)?.modelProvider);
        adapter.provider = adapter.reportedProvider ?? "codex";
        if (!importedFork) options.sink.nativeThread?.(thread);
        adapter.model = id(result.model) ?? options.model;
        if (adapter.session.fault) throw adapter.session.fault;
        for (const event of adapter.early.splice(0)) adapter.receive(event);
      });
      if (importedFork) {
        if (!nativeThreadId || options.argv || !options.executable || !options.expectedSession) throw new NativeImportUnavailable();
        const runtime = { executable: options.executable, cwd: options.cwd, ...(options.env && { env: options.env }) };
        await resumeCodexReference(runtime, options.expectedSession.state, importedFork, nativeThreadId, adapter.rpc, openNative);
        options.sink.nativeThread?.(nativeThreadId);
      } else {
        await openNative();
      }
      return adapter;
    } catch (error) {
      await adapter.close().catch(() => {});
      if (nativeThreadId && error instanceof CodexAdapterError && error.code === codexThreadWriterConflict) {
        adapter.notice(error.code, error.message, { provider: "codex", thread: nativeThreadId }, { level: "warning" });
      }
      throw error instanceof RpcError ? new CodexAdapterError("runtime_request_failed", classify(error)) : error;
    }
  }

  private get rpc() {
    return this.server.rpc;
  }

  get secretLogin() {
    if (this.options.argv) return undefined;
    const { env, cwd } = codexLaunch(this.options);
    return codexLogin(this.options.executable ?? "codex", env, cwd);
  }

  get nativeStateKey() { return codexLaunch(this.options).key; }

  rolloverReason() { return this.nearLimit ? "session_size" as const : undefined; }

  /** The app server can be shared with other threads, and its turn is only reported while this session holds it. */
  readonly activeRunOutlivesClose = true;

  get nativeThreadId(): string {
    if (!this.thread) throw new CodexAdapterError("runtime_not_ready");
    return this.thread;
  }

  get isClosed() { return this.closed || !!this.closing; }
  get portLaunch() {
    const rpc = this.server?.rpc;
    return this.options.developmentPorts && !this.isClosed && rpc?.livePid ? rpc.portIdentity : undefined;
  }

  get activeRunId(): string | null {
    return this.current?.id ?? null;
  }

  get route() {
    const mode = this.options.mode ?? (this.options.sandbox === "danger-full-access" ? "full_access"
      : this.options.sandbox === "workspace-write" ? "auto_edit"
      : this.options.approvalPolicy && this.options.approvalPolicy !== "never" ? "approval_required" : "read_only");
    return { provider: this.provider, model: this.model ?? null, mode } as const;
  }

  private readQuota() {
    return (this.options.readQuota ?? readCodexQuota)({
      request: (method, params) => this.rpc.request(method, params, undefined, false),
    });
  }

  async activeAccount() {
    return (await this.observeAccount()).account;
  }

  private async observeAccount() {
    for (let attempt = 0; attempt < accountReadAttempts; attempt++) {
      const revision = this.accountRevision;
      const response = await this.rpc.request("account/read", { refreshToken: false }, undefined, false).catch(error => {
        if (error instanceof CodexAdapterError && error.code === "runtime_disconnected") throw error;
        return null;
      });
      if (revision !== this.accountRevision) continue;
      if (response === null) break;
      this.account = activeCodexAccount(response);
      return { account: this.account, revision };
    }
    // Null is a valid observation only from a stable read, for example after logout.
    this.account = null;
    throw new CodexAdapterError("account_unavailable", {
      class: "runtime_unavailable", retryable: true, message: "Unable to determine the active Codex account",
    });
  }

  async checkLimit(window: LimitWindow) {
    const revision = this.accountRevision;
    const response = await this.readQuota().catch(() => null);
    if (revision !== this.accountRevision) return { account: null, quota: { state: "unknown" as const } };
    const result = response ? codexQuotaProbe(response, window, this.now())
      : { account: null, quota: { state: "unknown" as const } };
    this.account = result.account;
    return result;
  }

  private async nativeMessageTurn(message: string, knownTurn?: string) {
    const result = await this.rpc.request("thread/read", { threadId: this.nativeThreadId, includeTurns: true }, undefined, false);
    const thread = object(result.thread);
    if (thread?.id !== this.nativeThreadId || !Array.isArray(thread.turns)) return;
    const turns = thread.turns.map(object).filter(turn => id(turn?.id) && (
      turn!.id === knownTurn || (Array.isArray(turn!.items) && turn!.items.some(raw => {
        const item = object(raw);
        return item?.type === "userMessage" && item.clientId === message;
      }))
    ));
    return turns.length === 1 ? turns[0] : undefined;
  }

  private requireAccount(observed: { account: string | null; revision: number }, expected: string | null | undefined) {
    if (observed.revision !== this.accountRevision || observed.account !== this.account || observed.account !== expected) {
      throw new CodexAdapterError("account_changed", {
        class: "runtime_unavailable", retryable: false, message: "Codex account changed",
      });
    }
  }

  async injectHandoff(text: string, account?: string | null, canDispatch?: () => boolean): Promise<"accepted" | "unsupported" | "uncertain"> {
    if (this.isClosed || !this.thread || this.current || this.submitting) return "unsupported";
    if (account !== undefined) {
      try {
        this.requireAccount(await this.observeAccount(), account);
      } catch {
        return "unsupported";
      }
    }
    if (this.isClosed || this.current || this.submitting || canDispatch?.() === false) return "unsupported";
    try {
      if (this.writerDetached || this.writerRelease) {
        await this.restoreWriter();
        if (this.isClosed || this.current || this.submitting || canDispatch?.() === false) return "unsupported";
      }
      const result = await this.rpc.request("thread/inject_items", {
        threadId: this.thread,
        items: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
      }, undefined, false);
      // The experimental API confirms that the items were appended with an empty response.
      return Object.keys(result).length === 0 ? "accepted" : "uncertain";
    } catch (error) {
      return error instanceof RpcError && (error.code === -32601 || error.code === -32602)
        ? "unsupported" : "uncertain";
    }
  }

  async confirmsMessage(item: string): Promise<boolean> {
    const turn = await this.nativeMessageTurn(item);
    return !!turn && ["completed", "interrupted", "cancelled", "failed"].includes(itemStatus(turn.status, "running"));
  }

  async adoptContinue(input: StartRunInput, knownTurn?: string) {
    if (this.current || !input.resumes) return null;
    const turn = await this.nativeMessageTurn(input.message.item, knownTurn);
    const nativeTurn = id(turn?.id);
    if (!turn || !nativeTurn) return null;
    const { promise: done, resolve: resolveDone } = Promise.withResolvers<RunOutcome>();
    const submission = this.prepareDispatch(input.message, input.delivery, {
      id: input.run, trigger: input.trigger, resumes: input.resumes, resolveDone, account: this.account,
    });
    if (!submission) return null;
    // An adopted continue is always one whose end may be waited for.
    submission.adopted = true;
    this.begin(nativeTurn, turn, submission);
    const run = this.current as Run | undefined;
    if (!run) return null;
    const status = itemStatus(turn.status, "running");
    if (["completed", "interrupted", "cancelled", "failed"].includes(status)) await this.completeTurn(run, turn);
    return { ok: true as const, done };
  }

  startRun(input: StartRunInput): Promise<StartRunResult> {
    return withDelivery(input, evidence => this.submit(input, evidence));
  }

  private async submit({ run, trigger, delivery, message, batch, resumes, account, canDispatch, recoveredContext, settings, submission: proof }: StartRunInput,
    evidence?: DeliveryEvidence): Promise<StartRunResult> {
    if (this.closed || this.closing) return { ok: false, code: "closed" };
    if (this.options.approvalRules?.().length) return { ok: false, code: "runtime_error", failure: unsupportedRules };
    if (this.current || this.submitting) return { ok: false, code: "busy" };
    const { promise: done, resolve: resolveDone } = Promise.withResolvers<RunOutcome>();
    const start = { id: run, trigger, resolveDone, ...(resumes && { resumes }), account: this.account };
    const submission = this.prepareDispatch(message, delivery, start, undefined, recoveredContext, batch);
    if (!submission) return { ok: false, code: "runtime_error", message: "Invalid or duplicate Codex input" };
    submission.settings = settings;
    if (proof) submission.proof = proof;
    if (evidence) submission.evidence = evidence;
    let dispatchAttempted = false;
    this.submitting = (async () => {
      const managedApi = this.options.authorizeBilling && this.options.billingMode === "api_key";
      if (managedApi) {
        start.account = null;
      } else if (resumes || account !== undefined) {
        const observed = await this.observeAccount();
        this.requireAccount(observed, account);
        start.account = observed.account;
      } else if (!this.options.argv || this.options.readQuota) {
        start.account = await this.activeAccount();
      }
      const authorizeDispatch = () => {
        if (this.isClosed) throw new CodexAdapterError("runtime_disconnected", {
          class: "transport_error", retryable: true, message: "Codex app-server disconnected",
        });
        const refusal = dispatchRefusal(canDispatch);
        if (refusal === "unavailable") throw new CodexAdapterError("scratch_unavailable");
        if (refusal) throw new CodexAdapterError("dispatch_unavailable", {
          class: "runtime_unavailable", retryable: true, message: "Codex dispatch is no longer authorized",
        });
      };
      authorizeDispatch();
      if (this.writerDetached || this.writerRelease) {
        const revision = this.accountRevision;
        await this.restoreWriter();
        if (!managedApi && (resumes || account !== undefined)) {
          this.requireAccount({ account: start.account, revision }, account);
        }
        authorizeDispatch();
      }
      dispatchAttempted = true;
      await this.dispatch(submission, undefined, canDispatch);
    })();
    try {
      await this.submitting;
      return { ok: true, done };
    } catch (error) {
      // turn/started is also proof of dispatch, even if the RPC answer never arrived.
      if (submission.accepted) return { ok: true, done };
      // The final gate refused in the block that would have written the turn.
      if (error instanceof CodexAdapterError && error.code === "dispatch_closed") return { ok: false, code: "closed" };
      // The app server answered this start with an error and reported no turn: it never ran.
      if (evidence && (error instanceof NativeSessionMissing || error instanceof CodexAdapterError &&
          (error.code === "runtime_request_failed" || error.code === codexThreadWriterConflict))) evidence.rejected = true;
      if (!dispatchAttempted && error instanceof CodexAdapterError && error.code === "scratch_unavailable") {
        return { ok: false, code: "unavailable" };
      }
      if (!dispatchAttempted && (this.isClosed || error instanceof CodexAdapterError && error.code === "runtime_disconnected")) {
        return { ok: false, code: "closed" };
      }
      if (!resumes && error instanceof CodexAdapterError && error.failure?.class === "transport_error") {
        // The runtime may have received the write. Record a failed run so bosund won't
        // automatically retry an uncertain delivery; there is no confirmed user_message.
        const at = this.now();
        const failure = { class: "transport_error" as const, retryable: false,
          message: "Codex disconnected before delivery could be confirmed" };
        this.record("run", run, "failed", { trigger, steerSemantics: this.steerSemantics,
          failure, startedAt: at, endedAt: at }, this.native(), at, run);
        resolveDone({ run, status: "failed", failure });
        return { ok: true, done };
      }
      if (error instanceof NativeSessionMissing) return { ok: false, code: "runtime_error", sessionFailure: error.reason };
      return this.commandFailure(error);
    } finally {
      // A first turn's receipt is its emitted `user_message`; a continued one has none, so the accepted dispatch is it.
      if (evidence) evidence.receipt = !!submission.emitted || !!resumes && !!submission.accepted;
      this.submitting = undefined;
      if (!submission.accepted && this.last) await this.releaseIdleWriter().catch(() => {});
    }
  }

  async steer({ message, expectedRun, canDispatch }: SteerInput): Promise<CommandResult> {
    if (this.closed || this.closing) return { ok: false, code: "closed" };
    if (this.options.approvalRules?.().length) return { ok: false, code: "runtime_error", failure: unsupportedRules };
    const run = this.current;
    if (!run || run.interruptRequested !== undefined || expectedRun !== run.id) return { ok: false, code: "stale_run" };
    const submission = this.prepareDispatch(message, "steer", undefined, run.turn);
    if (!submission) return { ok: false, code: "runtime_error", message: "Invalid or duplicate Codex input" };
    const refusal = dispatchRefusal(canDispatch);
    if (refusal) return { ok: false, code: refusal };
    try {
      await this.dispatch(submission, run.turn, canDispatch);
      return { ok: true };
    } catch (error) {
      return this.commandFailure(error);
    }
  }

  private prepareDispatch(message: UserInput, delivery: Dispatch["delivery"], start?: Dispatch["start"], turn?: string,
    recoveredContext?: string, batch: readonly UserInput[] = []): Dispatch | undefined {
    const messages = [message, ...batch];
    if (new Set(messages.map(entry => entry.item)).size !== messages.length || messages.some(entry =>
      !id(entry.item) || !id(entry.from) || /[\r\n\[\]]/.test(entry.from)
      || (entry.origin !== "user" && entry.origin !== "agent") || this.dispatches.has(entry.item))) return;
    // A batch is one native user message with one text part per Bosun message, in order.
    const input = messages.flatMap((entry, index) => {
      const header = start?.resumes ? null : provenanceHeader(entry, this.options.childThread ?? false);
      const references = taskReferenceHint(entry, !!(this.options.childThread && this.taskMcpHttp));
      const text = [index === 0 && recoveredContext, header, entry.text, attachmentPaths(entry), references].filter(Boolean).join("\n");
      return [
        { type: "text", text, text_elements: [] },
        ...(entry.images ?? []).map(({ path }) => ({ type: "localImage", path })),
      ];
    });
    return { message: structuredClone(message), input, delivery, ...(batch.length > 0 && { batch: structuredClone([...batch]) }),
      ...(turn && { turn }), ...(start && { start }), ...(start?.resumes && { early: [] }) };
  }

  private async dispatch(submission: Dispatch, expectedTurn?: string, canDispatch?: StartRunInput["canDispatch"]): Promise<void> {
    const { message, input, settings } = submission;
    const { authorizeBilling, attestBilling } = this.options;
    let evidence: RuntimeBillingEvidence | undefined;
    if (authorizeBilling) {
      const revision = this.accountRevision;
      const thread = this.nativeThreadId;
      try {
        evidence = await attestBilling?.({
          rpc: this.rpc, cwd: resolve(this.options.cwd), thread, provider: this.reportedProvider,
          model: settings?.model ?? this.model, operation: expectedTurn ? "steer" : "start",
        });
      } catch { /* Reject without disclosing native metadata. */ }
      if (expectedTurn !== undefined && (this.current?.turn !== expectedTurn || this.current.interruptRequested !== undefined)) {
        throw new CodexAdapterError("stale_run");
      }
      if (!evidence || revision !== this.accountRevision || this.isClosed || thread !== this.nativeThreadId) {
        throw new CodexAdapterError("billing_unavailable", billingFailure);
      }
      const refusal = dispatchRefusal(canDispatch);
      if (refusal) throw new CodexAdapterError(refusal === "unavailable" ? "scratch_unavailable" : "stale_run");
    }
    if (this.options.approvalRules?.().length) throw new CodexAdapterError("approval_rules_unsupported", unsupportedRules);
    // Keep the target stable while this turn may still have a pending command approval.
    if (!expectedTurn) {
      try {
        this.bunPath?.refresh();
      } catch {
        throw new CodexAdapterError("codex_tool_path_unavailable", {
          class: "runtime_unavailable", retryable: true, message: "Codex's private tool path is unavailable",
        });
      }
    }
    if (authorizeBilling && !authorizeBilling(evidence)) throw new CodexAdapterError("billing_unavailable", billingFailure);
    if (evidence?.mode === "api_key" && submission.start) submission.start.account = null;
    const showProjectRead = this.projectRead && message.origin === "user" && !submission.start?.resumes;
    const showTaskResult = this.options.childThread && this.taskMcpHttp && this.options.taskMcp?.resultSchema !== undefined;
    this.dispatches.set(message.item, submission);
    // The final gate of a new turn, run in the block that writes `turn/start`.
    const gate = !expectedTurn && (submission.evidence || canDispatch) ? () => {
      const refusal = transportGate({ ...(submission.proof && { submission: submission.proof }), ...(canDispatch && { canDispatch }) },
        this.server.rpc.pid);
      if (refusal) throw new CodexAdapterError(refusal === "unavailable" ? "scratch_unavailable" : "dispatch_closed");
      if (submission.evidence) submission.evidence.written = true;
    } : undefined;
    try {
      await this.call(expectedTurn ? "turn/steer" : "turn/start", {
        threadId: this.nativeThreadId, input, clientUserMessageId: message.item,
        ...(expectedTurn ? { expectedTurnId: expectedTurn } : {
          turnTrigger: submission.start?.resumes ? "agent" : message.origin,
          // Ask for the model's public summary. Some models provide none.
          summary: "auto",
          ...(this.options.expectedSession?.codexFork && this.nativeImportTurnPolicy()),
          ...((showProjectRead || showTaskResult) && {
            additionalContext: {
              ...(showProjectRead && { bosun_project_read: { kind: "application", value: PROJECT_READ_INSTRUCTIONS } }),
              ...(showTaskResult && { bosun_task_result: { kind: "application", value: taskResultInstructions } }),
            },
          }),
          ...(settings && {
            ...(settings.model !== null && { model: settings.model }),
            ...(settings.effort !== null && { effort: settings.effort }),
            serviceTier: settings.fast ? "priority" : "default",
          }),
        }),
      }, result => {
        const turn = id(expectedTurn ? result.turnId : object(result.turn)?.id);
        if (!turn || (expectedTurn && turn !== expectedTurn) || (submission.turn && submission.turn !== turn)) {
          throw new CodexAdapterError("invalid_native_turn", {
            class: "transport_error", retryable: false, message: "Codex reported an invalid turn identity",
          });
        }
        if (this.session.fault) {
          // A start reply can arrive after a notification fault closed the adapter.
          // Keep the native identity so shutdown can interrupt that turn.
          submission.turn = turn;
          if (submission.start && !submission.accepted) {
            const { id, trigger, resolveDone, resumes } = submission.start;
            submission.accepted = true;
            this.failRun({ id, trigger, resolveDone, ...(resumes && { resumes }), turn, root: turn,
              startedAt: this.now(), usageBaseline: this.totalUsage });
          }
          throw this.session.fault;
        }
        if (submission.start) {
          this.begin(turn, object(result.turn) ?? {}, submission);
          for (const event of submission.early ?? []) this.receive(event);
          delete submission.early;
        } else {
          submission.accepted = true;
        }
        this.emitDispatch(submission);
        if (this.last?.turn === turn) this.dispatches.delete(message.item);
      }, gate);
    } catch (error) {
      this.dispatches.delete(message.item);
      throw error;
    }
  }

  private nativeImportTurnPolicy() {
    // The pinned snapshot is read-only at resume. Apply the same effective mode
    // chosen by the normal adapter factory at the signed turn boundary.
    const { cwd, model, sandbox, approvalPolicy } = this.options;
    let sandboxPolicy;
    switch (sandbox) {
      case "workspace-write":
        sandboxPolicy = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
        break;
      case "danger-full-access":
        sandboxPolicy = { type: "dangerFullAccess" };
        break;
      default:
        sandboxPolicy = { type: "readOnly", networkAccess: false };
    }
    return { cwd: resolve(cwd), ...(model && { model }), sandboxPolicy,
      approvalPolicy: approvalPolicy ?? "never", approvalsReviewer: "user" };
  }

  async interrupt({ run, force = false }: InterruptInput): Promise<CommandResult> {
    if (this.closed || this.closing) return { ok: false, code: "closed" };
    const current = this.current;
    if (!current || run !== current.id) return { ok: false, code: "stale_run" };
    if (force) {
      if (current.interruptRequested === undefined) return { ok: false, code: "stale_run" };
      if (this.server.hasPeers) {
        return { ok: false, code: "runtime_error",
          message: "Codex cannot force-stop this turn while other Bosun threads share its app-server" };
      }
      this.forcing = true;
      await this.server.stop(true);
      return { ok: true };
    }
    if (current.interruptRequested !== undefined) return { ok: true };
    current.interruptRequested = this.now();
    this.notice("interrupt_requested", "Interrupt requested", this.native(current.turn));
    try {
      await this.call("turn/interrupt", { threadId: this.nativeThreadId, turnId: current.turn });
      return { ok: true };
    } catch (error) {
      if (this.current === current) delete current.interruptRequested;
      return this.commandFailure(error);
    }
  }

  async resolveApproval(command: VerifiedApproval): Promise<CommandResult> {
    if (this.closed || this.closing) return { ok: false, code: "closed" };
    if (this.options.approvalRules?.().length &&
        (command.decision === "approve_once" || command.decision === "approve_session")) {
      return { ok: false, code: "runtime_error", failure: unsupportedRules };
    }
    const pending = this.approvalRequests.get(command.request);
    if (!pending?.binding || pending.decision ||
        (pending.child ? !this.childApprovalIsLive(pending.child) : pending.native.turn !== this.current?.turn)) {
      return { ok: false, code: "unknown_request" };
    }
    const changes = this.patches.get(this.patchKey(pending.native));
    const current = approvalBinding(command.request, this.runtimeGen, pending, changes);
    if (!current || !sameBind(command.bind, computeBind(current))) return { ok: false, code: "bind_mismatch" };
    if (!current.choices.includes(command.decision)) return { ok: false, code: "choice_not_offered" };
    const approved = command.decision === "approve_once" || command.decision === "approve_session";
    if (!current.scope.includes(command.scope) ||
        (command.decision === "approve_session") !== (command.scope === "session") ||
        (command.scope !== "once" && !approved)) {
      return { ok: false, code: "scope_not_offered" };
    }
    if (!isId(pending.native.requestId) || !id(command.by)) return { ok: false, code: "unknown_request" };
    if (pending.child && !this.server.ownsRequest(pending.native.requestId, this.session, pending.child.thread)) {
      return { ok: false, code: "unknown_request" };
    }
    if (pending.taskInput) {
      if (command.mode !== undefined || command.planHash !== undefined || command.feedback !== undefined) {
        return { ok: false, code: "bind_mismatch" };
      }
      if (!this.taskConsentIsLive(pending)) return { ok: false, code: "unknown_request" };
      const binding = pending.binding;
      const endpoint = this.taskMcpHttp;
      const verified = await this.verifyTaskEndpoint(pending.taskInput.tool, endpoint);
      if (!this.taskConsentIsLive(pending) || pending.binding !== binding ||
          this.approvalRequests.get(command.request) !== pending) return { ok: false, code: "unknown_request" };
      if (!verified || !this.taskEndpointIsOpen(endpoint)) {
        this.cancelTaskConsent(pending, "endpoint_unverified");
        return { ok: false, code: "unknown_request" };
      }
      if (!command.reauthorize) return { ok: false, code: "unknown_request" };
      command.reauthorize();
    } else if (pending.method === mcpElicitation && (!pending.native.item ||
        this.current?.targetDiscovery?.get(pending.native.item) !== pending.native.requestId ||
        this.current.terminalPending || this.current.interruptRequested !== undefined ||
        !this.server.ownsRequest(pending.native.requestId, this.session))) {
      return { ok: false, code: "unknown_request" };
    }
    let rule: string | undefined;
    const useBosunRemember = approved && command.scope !== "once" &&
      (command.scope !== "session" || pending.rememberExact === true);
    if (useBosunRemember) {
      const rememberAction = this.rememberActionFor(pending, current);
      if (!this.thread || !command.authorization || !rememberAction ||
          !(rule = this.options.rememberApproval?.(
            command.authorization,
            { ...current, ...(rememberAction.verifiedCommand ? { verifiedCommand: true } : {}) },
            this.thread,
          ))) {
        return { ok: false, code: "scope_not_offered" };
      }
    }
    try {
      const nativeDecision = useBosunRemember ? "approve_once" : command.decision;
      this.server.reply(pending.native.requestId, approvalResult(pending, nativeDecision));
      pending.decision = { decision: command.decision, by: command.by, ...(rule && { rule }) };
      return { ok: true };
    } catch (error) {
      return this.commandFailure(error);
    }
  }

  async answer(command: VerifiedAnswer): Promise<CommandResult> {
    if (this.closed || this.closing) return { ok: false, code: "closed" };
    const question = [...this.questions.values()].find(entry => entry.request === command.request);
    if (!question || question.request !== command.item || command.origin !== "user"
      || question.answer || !isId(question.native.requestId)) return { ok: false, code: "stale_question" };
    const { request, questions } = question;
    if (!sameBind(command.bind, computeQuestionBind({ request, questions, runtimeGen: this.runtimeGen }))) {
      return { ok: false, code: "stale_question" };
    }
    const answers = nativeAnswers(questions, command.answer);
    if (!answers) return { ok: false, code: "invalid_answer" };
    try {
      this.server.reply(question.native.requestId, { answers });
      question.answer = structuredClone(command);
      return { ok: true };
    } catch (error) {
      return this.commandFailure(error);
    }
  }

  async terminateEnrollment(): Promise<void> {
    await this.server?.stop(true);
    await this.close();
  }

  async releaseIdleWriter(): Promise<void> {
    if (this.current || this.submitting || this.closed || this.closing || this.writerDetached || !this.thread ||
        (!this.last && !this.options.resume)) return;
    this.writerRelease ??= this.rpc.request("thread/unsubscribe", { threadId: this.thread }, undefined, false)
      .then(result => {
        if (result.status !== "unsubscribed" && result.status !== "notLoaded") {
          throw new CodexAdapterError("runtime_request_failed");
        }
        this.writerDetached = true;
      }).finally(() => { delete this.writerRelease; });
    await this.writerRelease;
  }

  private async restoreWriter() {
    if (this.writerRelease) await this.writerRelease;
    if (!this.writerDetached || this.isClosed) return;
    // A handoff and a new turn can both need the writer. Only one child may consume this launch.
    this.writerRestore ??= this.reopenWriter().finally(() => { delete this.writerRestore; });
    await this.writerRestore;
  }

  private async reopenWriter() {
    if (this.projectRead) {
      const config = { ...object(this.resumeParams.config) };
      const key = "mcp_servers." + this.projectRead.name;
      try {
        config[key] = this.projectRead.renew();
      } catch {
        // A replaced executable or unavailable bridge disables the optional reader
        // for this session. Do not reuse its old launcher or advertise its tools.
        this.projectRead.close();
        delete this.projectRead;
        delete this.projectReadIdentity;
        delete config[key];
      }
      this.resumeParams.config = config;
    }
    await this.call("thread/resume", { ...this.resumeParams, model: this.model ?? null }, result => {
      if (object(result.thread)?.id !== this.thread) throw new CodexAdapterError("invalid_native_thread");
    });
    this.writerDetached = false;
  }

  private async resumeDetached(request: () => Promise<JsonObject>) {
    // Unsubscribe may acknowledge before the native writer is closed. The close
    // notification can arrive on either side of the explicit resume rejection.
    const closed = Promise.withResolvers<boolean>();
    this.writerClosed = closed.resolve;
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof RpcError) || error.code !== -32600 ||
          error.detail.message !== `thread ${this.thread} is closing; retry thread/resume after the thread is closed`) throw error;
      const timeout = setTimeout(() => closed.resolve(false), 3_000);
      try {
        if (!await closed.promise || this.isClosed || this.session.fault) throw error;
      } finally {
        clearTimeout(timeout);
      }
      // Only retry the refused resume, never the user's turn or an uncertain write.
      return await request();
    } finally {
      delete this.writerClosed;
    }
  }

  close() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    this.writerClosed?.(false);
    this.projectRead?.close();
    if (!this.server) return;
    if (this.writerRelease) await this.writerRelease.catch(() => {});
    if (this.writerRestore) await this.writerRestore.catch(() => {});
    this.server.clearChildren(this.session);
    try {
      if (this.server.hasPeers && this.thread && !this.closed) {
        const activeTurn = this.current?.turn;
        const pendingStart = [...this.dispatches.values()].find(entry => entry.start && !entry.accepted);
        // A start in flight can still produce a native turn after the sink fails.
        await this.submitting?.catch(() => {});
        if (this.writerDetached) return;
        try {
          const turnId = this.session.fault ? activeTurn ?? pendingStart?.turn : this.current?.turn;
          if (turnId && !this.closed) {
            await this.rpc.request("turn/interrupt", { threadId: this.thread, turnId }, undefined, false);
          }
        } catch (error) {
          if (!(error instanceof RpcError) || error.code !== -32600) throw error;
        } finally {
          if (!this.closed) await this.rpc.request("thread/unsubscribe", { threadId: this.thread }, undefined, false);
          const state = this.options.expectedSession?.state;
          if (this.options.expectedSession?.codexFork && state && !activeTurn && !this.current && !this.last) {
            await waitForCodexWriterRelease(state, this.thread);
          }
        }
      }
    } finally {
      try {
        await this.server.release(this.session);
        this.disconnected();
      } finally {
        this.bunPath?.close();
      }
    }
  }

  private async call(method: string, params: JsonObject, onResult?: (value: JsonObject) => void, gate?: () => void) {
    try {
      const request = () => this.rpc.request(method, params, onResult && (result => {
        try {
          onResult(result);
        } catch (error) {
          if (error instanceof CodexAdapterError && error.code === "stale_run") throw error;
          throw this.server.fail(this.session);
        }
      }), false, gate);
      const result = await (method === "thread/resume" && this.writerDetached ? this.resumeDetached(request) : request());
      if (this.session.fault) throw this.session.fault;
      return result;
    } catch (error) {
      if (error instanceof CodexAdapterError && error.code === "rpc_timeout") this.server.fail(this.session);
      if (!(error instanceof RpcError)) throw error;
      if (this.session.fault) throw this.session.fault;
      const preliminary = classify(error);
      if ((method === "thread/resume" || method === "turn/start") &&
          !["usage_limit", "permission_error", "transport_error"].includes(preliminary.class)) {
        const reason = classifySessionFailure(string(error.detail.message) ?? "", preliminary.native.httpStatusCode);
        if (reason) throw new NativeSessionMissing(reason);
      }
      const failure = preliminary.class === "usage_limit"
        ? await this.qualifyLimit(preliminary, error.detail.data, this.account) : preliminary;
      const writerConflict = failure.native.reason === codexThreadWriterConflict;
      if (!writerConflict && ((method === "turn/steer" && (error.code === -32600 || failure.native.variant === "activeTurnNotSteerable"))
        || (method === "turn/interrupt" && (error.code === -32600 || this.current?.turn !== params.turnId)))) {
        throw new CodexAdapterError("stale_run");
      }
      if (this.thread) {
        const native = this.native(id(params.turnId) ?? id(params.expectedTurnId));
        try {
          this.record("error", this.newId("error"), "failed", { ...failure, operation: method }, native);
        } catch {
          throw this.server.fail(this.session);
        }
      }
      throw new CodexAdapterError(writerConflict ? codexThreadWriterConflict : "runtime_request_failed", failure);
    }
  }

  private commandFailure(error: unknown): Extract<CommandResult, { ok: false }> {
    if (error instanceof CodexAdapterError) {
      if (error.code === "stale_run") return { ok: false, code: "stale_run" };
      if (error.code === "billing_unavailable") return { ok: false, code: "runtime_unavailable", failure: billingFailure };
      if (error.code === "scratch_unavailable") return { ok: false, code: "unavailable" };
      return { ok: false, code: "runtime_error", message: error.message,
        ...(error.failure && { failure: error.failure }) };
    }
    throw error;
  }

  private native(turn?: string, item?: string, requestId?: RequestId): NativeIds {
    return { provider: "codex", thread: this.nativeThreadId, ...(turn && { turn }), ...(item && { item }),
      ...(requestId !== undefined && { requestId }) };
  }

  private record(kind: ItemKind, item: string, status: ItemStatus, data: JsonObject, native: NativeIds, ts = this.now(),
    run = native.turn === this.current?.turn ? this.current?.id : native.turn === this.last?.turn ? this.last?.id : undefined,
    nativeEnd?: true) {
    this.options.sink.record(parseRecordBody(structuredClone({ kind, item, status, ts, data, native, ...(run && { run }) })),
      ...(nativeEnd ? [nativeEnd] as const : []));
  }

  private notice(code: string, text: string, native: NativeIds, data: JsonObject = {}) {
    this.record("notice", this.newId("notice"), "completed", { code, text, level: "info", ...data }, native);
  }

  private begin(turn: string, raw: JsonObject, dispatch?: Dispatch) {
    if (!dispatch?.start || this.last?.turn === turn || this.current?.turn === turn) return;
    if (this.current) {
      this.finish(this.current, "failed", {
        class: "transport_error", retryable: true, message: "Codex replaced the active turn", native: {},
      });
    }
    dispatch.turn = turn;
    dispatch.accepted = true;
    const started = number(raw.startedAt);
    const run: Run = { ...dispatch.start, turn, root: id(raw.rootTurnId) ?? turn,
      startedAt: started === undefined ? this.now() : started * 1_000,
      usageBaseline: this.totalUsage,
      ...(this.model && { usageModel: this.model }),
      ...((dispatch.proof || dispatch.adopted) && { reportsEnd: true as const }),
      ...(dispatch.message.origin === "user" && !dispatch.start.resumes && { projectReadClient: dispatch.message.from }),
    };
    this.current = run;
    if (dispatch.settings?.model) {
      this.model = dispatch.settings.model;
      run.usageModel = this.model;
    }
    this.emitDispatch(dispatch);
    this.runRecord(run, "running");
  }

  private runRecord(run: Run, status: ItemStatus, failure?: ReturnType<typeof classify>, endedAt?: number, nativeEnd?: true) {
    const { native: _native, ...detail } = failure ?? {};
    this.record("run", run.id, status, {
      trigger: run.trigger, ...(run.resumes && { resumes: run.resumes }), startedAt: run.startedAt, steerSemantics: this.steerSemantics,
      ...(endedAt !== undefined && { endedAt }), ...(failure && { failure: detail }),
    }, this.native(run.turn), undefined, run.id, nativeEnd);
  }

  /** `native`: the app server reported this turn terminal. */
  private finish(run: Run, status: RunOutcome["status"], failure?: ReturnType<typeof classify>, endedAt = this.now(),
    native?: true) {
    if (run.terminal) return;
    this.server.clearChildren(this.session, true);
    if (status === "interrupted" || status === "cancelled") {
      // The parent can no longer vouch for a live status. An attached transcript can
      // still receive a verified child result after the parent turn has ended.
      for (const child of run.children ?? []) this.endChildObservation(run, child);
    }
    this.cancelRequests("turn_ended", run.turn);
    for (const [key, dispatch] of this.dispatches) {
      if (dispatch.turn === run.turn && dispatch.accepted) this.dispatches.delete(key);
    }
    for (const [item, draft] of run.reasoning ?? []) {
      if (draft) this.record("reasoning", "codex:" + item, status, reasoningData({}, draft), this.native(run.turn, item));
    }
    run.reasoning?.clear();
    for (const [item, data] of run.pendingImages ?? []) {
      this.record("tool_call", "codex:" + item, status === "completed" ? "failed" : status,
        { ...data, error: "Codex did not report the image result" }, this.native(run.turn, item));
    }
    run.pendingImages?.clear();
    this.patches.clear();
    this.deltas.clear();
    if (run.noticeCompaction && !run.itemCompaction) this.compaction(this.native(run.turn));
    if (run.plan) this.record("plan", "plan:" + run.turn, status, run.plan, this.native(run.turn));
    if (run.usage) this.record("usage", "usage:" + run.turn, "completed", run.usage, this.native(run.turn));
    this.runRecord(run, status, failure, endedAt, native);
    run.terminal = true;
    this.current = undefined;
    this.last = run;
    run.resolveDone({ run: run.id, status, ...(failure && { failure }), ...(native && { native }) });
  }

  private sessionFailed() {
    if (!this.thread) return; // open() releases the session when the thread RPC settles.
    void this.close().catch(() => {});
    try {
      this.cancelRequests("runtime_restarted");
    } catch {
      // The same sink may also fail to persist these cancellations.
    }
    for (const pending of this.approvals.values()) this.clearPatchTimeout(pending);
    this.approvals.clear();
    this.approvalRequests.clear();
    this.questions.clear();
    if (this.current) this.failRun(this.current);
  }

  private failRun(run: Run) {
    try {
      this.runRecord(run, "failed", sessionFailure, this.now());
    } catch {
      // Even an unavailable sink must let callers observe the failed run.
    }
    run.terminal = true;
    this.current = undefined;
    this.last = run;
    run.resolveDone({ run: run.id, status: "failed", failure: sessionFailure });
  }

  private disconnected() {
    if (this.closed) return;
    this.closed = true;
    if (!this.thread) return;
    this.cancelRequests("runtime_restarted");
    if (this.current) {
      const interrupted = this.current.interruptRequested !== undefined && this.forcing;
      const failure = interrupted || this.closing ? undefined : {
        class: "transport_error" as const, retryable: true, message: "Codex app-server disconnected", native: {},
      };
      if (failure) this.recordError(this.current, failure);
      this.finish(this.current, interrupted ? "interrupted" : this.closing ? "cancelled" : "failed", failure);
    }
  }

  private receive(event: RpcEvent) {
    const { method, params, id: requestId } = event;
    const thread = id(params.threadId);
    if (requestId !== undefined) {
      if (thread === this.thread && !this.closing) this.serverRequest(event, requestId);
      else this.server.reject(requestId);
      return;
    }
    if (!thread || thread !== this.thread) {
      if (!thread && (method === "configWarning" || method === "deprecationNotice" || method === "warning")) {
        const { text: warningText, message, summary, ...details } = params;
        const text = string(warningText) ?? string(message) ?? string(summary) ?? "Codex configuration notice";
        // The app server can repeat a configWarning as a warning with the same text.
        const warning = method === "deprecationNotice" ? undefined : digest([text,
          Object.fromEntries(Object.entries(details).filter(([, value]) => value !== null))]);
        if (warning && this.startupWarnings.has(warning)) return;
        this.notice(method, text, this.native(), { ...params, text, level: "warning" });
        if (warning) this.startupWarnings.add(warning);
      }
      return;
    }
    if (method === "thread/closed") {
      this.writerClosed?.(true);
      return;
    }
    const nativeTurn = object(params.turn);
    const turn = id(params.turnId) ?? id(nativeTurn?.id);
    const waiting = [...this.dispatches.values()].find(entry => entry.early && !entry.accepted);
    if (waiting && turn) {
      if (waiting.early!.length < 1024) waiting.early!.push(event);
      const user = object(params.item);
      const correlated = user?.type === "userMessage" && user.clientId === waiting.message.item;
      if (correlated) {
        const start = waiting.early!.find(early => early.method === "turn/started" &&
          id(early.params.turnId) === turn);
        this.begin(turn, object(start?.params.turn) ?? {}, waiting);
        for (const buffered of waiting.early!) this.receive(buffered);
        delete waiting.early;
      }
      return;
    }
    if (method === "turn/started" && turn && nativeTurn) {
      const dispatch = [...this.dispatches.values()].find(entry => entry.start && (!entry.turn || entry.turn === turn));
      this.begin(turn, nativeTurn, dispatch);
      return;
    }
    const run = this.current?.turn === turn ? this.current : undefined;
    const last = this.last?.turn === turn ? this.last : undefined;
    switch (method) {
      case "turn/completed": {
        if (!run || !nativeTurn) return;
        void this.completeTurn(run, nativeTurn).catch(() => this.sessionFailed());
        break;
      }
      case "item/started": case "item/completed": {
        const item = object(params.item) ?? {};
        if (run) this.threadItem(run, item, method === "item/completed");
        else if (turn) this.observeChild(undefined, item, method === "item/completed");
        break;
      }
      case "item/agentMessage/delta":
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const key = id(params.itemId);
        const delta = string(params.delta);
        if (!run || !key || !delta) return;
        const item = "codex:" + key;
        const part = method === "item/agentMessage/delta" ? "text" : "reasoning";
        if (part === "reasoning") {
          const draft = this.reasoningDraft(run, key);
          if (!draft) return;
          const summary = method === "item/reasoning/summaryTextDelta";
          const parts = summary ? draft.summary : draft.text;
          const index = number(summary ? params.summaryIndex : params.contentIndex) ?? 0;
          parts.set(index, (parts.get(index) ?? "") + delta);
        }
        const stream = part + ":" + item;
        const idx = this.deltas.get(stream) ?? 0;
        this.deltas.set(stream, idx + 1);
        this.options.sink.frame({ kind: "delta", item, part, idx, text: delta });
        break;
      }
      case "item/fileChange/patchUpdated": {
        const key = id(params.itemId);
        if (run && key) this.applyPatch(this.native(run.turn, key), fileChanges(params.changes));
        break;
      }
      case "turn/plan/updated":
        if (run) {
          run.plan = { steps: planSteps(params.plan), explanation: params.explanation ?? null };
          this.record("plan", "plan:" + run.turn, "running", run.plan, this.native(run.turn));
        }
        break;
      case "error":
        if (run) {
          const failure = classify(params.error);
          if (params.willRetry !== true) run.failed = failure;
          if (failure.class !== "usage_limit") this.recordError(run, failure, params.willRetry === true);
        } else if (!turn) {
          this.record("error", this.newId("error"), "failed", { ...classify(params.error) }, this.native());
        }
        break;
      case "warning": case "guardianWarning":
        this.notice(method, string(params.message) ?? "Codex runtime warning", this.native(this.current?.turn), { level: "warning" });
        break;
      case "thread/compacted": {
        const compacted = run ?? (!turn ? this.current : undefined);
        if (compacted) compacted.noticeCompaction = true;
        else if (!last?.itemCompaction && !last?.noticeCompaction) this.compaction(this.native(turn));
        break;
      }
      case "model/rerouted": {
        const served = id(params.toModel);
        if (run && served) run.usageModel = served;
        break;
      }
      case "thread/tokenUsage/updated": {
        const usage = object(params.tokenUsage) ?? {};
        const sampled = run ?? last;
        if (sampled) this.tokenUsage(sampled, usage);
        else if (turn && !this.current && !this.last && this.options.resume) {
          // Newer app-servers replay the last persisted total when attaching to a
          // session. It seeds the first live turn without reporting historical usage.
          this.totalUsage = usageSample(usage.total) ?? this.totalUsage;
        }
        break;
      }
      case "serverRequest/resolved": {
        if (!isId(params.requestId)) return;
        this.resolveNativeApproval(params.requestId, thread, turn);
        const question = this.questions.get(params.requestId);
        if (question) this.completeQuestion(question);
        this.questions.delete(params.requestId);
        break;
      }
    }
  }

  private queueItemImages(
    run: Run,
    key: string,
    kind: ItemKind,
    status: ItemStatus,
    data: JsonObject,
    native: NativeIds,
    ts: number | undefined,
    load: () => Promise<ExtractedImage[]>,
  ): void {
    if (!this.options.uploadAttachment || run.terminal) return;
    const upload = this.options.uploadAttachment;
    const task = (async () => {
      const images = await load();
      if (!images.length || run.terminal) return;
      const sealed = await sealToolImages(images, upload, (prefix) => this.newId(prefix));
      if (!sealed.length || run.terminal) return;
      this.record(kind, key, status, { ...data, attachments: sealed }, native, ts);
    })().catch(() => {});
    (run.pendingUploads ??= []).push(task);
  }

  private async completeTurn(run: Run, turn: JsonObject) {
    if (run.terminalPending || run.terminal) return;
    run.terminalPending = true;
    this.options.taskMcp?.turnEnded?.(run.id);
    if (run.pendingUploads?.length) {
      await Promise.race([
        Promise.allSettled(run.pendingUploads),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 15_000);
          timer.unref?.();
        }),
      ]);
    }
    const status = itemStatus(turn.status, "failed");
    const terminal = status === "completed" || status === "interrupted" || status === "cancelled" ? status : "failed";
    let failure = terminal === "failed" ? (turn.error ? classify(turn.error) : run.failed ?? classify(null)) : undefined;
    if (failure?.class === "usage_limit") failure = await this.qualifyLimit(failure, turn.error, run.account);
    if (run.terminal) return;
    if (failure && failure.class !== "usage_limit" && (!run.failed || digest(failure) !== digest(run.failed))) this.recordError(run, failure);
    const ended = number(turn.completedAt);
    this.finish(run, terminal, failure, ended === undefined ? this.now() : ended * 1000, run.reportsEnd);
  }

  private async qualifyLimit(failure: ReturnType<typeof classify>, raw: unknown, account: string | null | undefined) {
    if (failure.native.variant !== "usageLimitExceeded" || !account) return { ...usageLimit(account), native: failure.native };
    const response = await this.readQuota().catch(() => null);
    const bucket = id(object(raw)?.limitId);
    const enriched = response && activeCodexAccount(response.account) === account
      ? codexLimitFailure(response, bucket, this.now()) : usageLimit(account);
    return { ...enriched, native: failure.native };
  }

  private accountLimits(raw: unknown) {
    const limits = object(raw);
    const account = this.account;
    if (!limits || !account || !this.options.sink.quota) return;
    const at = this.now();
    for (const observation of codexProbeObservations(account, { rateLimits: limits }, at)) {
      const { native, status, utilization, resetAt, windowMinutes } = observation;
      this.options.sink.quota({ runtime: "codex", account, window: native, status, utilization, resetsAt: resetAt,
        ...(windowMinutes !== null && windowMinutes !== undefined && { windowMinutes }), at });
    }
  }

  private recordError(run: Run, failure: ReturnType<typeof classify>, willRetry = false) {
    this.record("error", this.newId("error"), "failed", { ...failure, willRetry }, this.native(run.turn));
  }

  private compaction(native: NativeIds) {
    const key = native.item ?? native.turn ?? crypto.randomUUID();
    this.record("compaction", "compaction:" + key, "completed", {}, native);
  }

  private tokenUsage(run: Run, raw: JsonObject) {
    const total = usageSample(raw.total);
    const last = usageSample(raw.last);
    if (!total || !last) return;
    this.nearLimit = nearContextLimit(last.input, number(raw.modelContextWindow));
    if (run.usageSampleTotal && digest(total) === digest(run.usageSampleTotal)) return;
    run.usageSampleTotal = total;
    if (run.terminal && this.current && !this.current.usage) this.current.usageBaseline = total;
    const calculated = run.usageBaseline && usageSince(total, run.usageBaseline);
    // If the first observation had no prior total, retain its last request and use
    // the inferred baseline on subsequent observations of this same turn.
    if (calculated?.input === 0 && calculated.output === 0) return;
    if (!calculated) run.usageBaseline = usageSince(total, last);
    run.usage = { ...(calculated ?? last), ...(run.usageModel && { model: run.usageModel }),
      basis: calculated ? "turn_delta" : "last_request", last: raw.last, total: raw.total,
      modelContextWindow: raw.modelContextWindow ?? null };
    if (!run.terminal || !this.current?.usage) this.totalUsage = total;
    if (run.terminal) this.record("usage", "usage:" + run.turn, "completed", run.usage, this.native(run.turn));
  }

  private reasoningDraft(run: Run, item: string, initial?: JsonObject): ReasoningDraft | null {
    run.reasoning ??= new Map();
    const existing = run.reasoning.get(item);
    if (existing !== undefined) return existing;
    const draft = { summary: new Map<number, string>(), text: new Map<number, string>() };
    const seed = (value: unknown, parts: Map<number, string>) => {
      if (Array.isArray(value)) value.forEach((part, i) => {
        if (typeof part === "string") parts.set(i, part);
      });
    };
    seed(initial?.summary, draft.summary);
    seed(initial?.content, draft.text);
    run.reasoning.set(item, draft);
    return draft;
  }

  private threadItem(run: Run, item: JsonObject, completed: boolean) {
    const nativeItem = id(item.id);
    if (!nativeItem) return;
    const native = this.native(run.turn, nativeItem);
    const key = "codex:" + nativeItem;
    const status = itemStatus(item.status, completed ? "completed" : "running");
    const ts = number(completed ? item.completedAtMs : item.startedAtMs);
    const emit = (kind: ItemKind, data: JsonObject, state = status) => this.record(kind, key, state, data, native, ts);
    switch (item.type) {
      case "userMessage":
        this.nativeMessage(run, item, nativeItem);
        break;
      case "agentMessage":
        if (completed) {
          const rawText = string(item.text) ?? "";
          const extracted = extractToolImages(rawText);
          const safeText = typeof extracted.sanitized === "string" ? extracted.sanitized : rawText;
          const data: JsonObject = { text: safeText, phase: item.phase ?? null };
          emit("assistant_message", data);
          if (extracted.images.length > 0) {
            this.queueItemImages(run, key, "assistant_message", status, data, native, ts, async () => extracted.images);
          }
          this.deltas.delete("text:" + key);
          if (Array.isArray(item.questions)) this.asyncQuestions(native, item.questions);
        }
        break;
      case "imageView": {
        const rawPath = string(item.path) ?? string(item.imagePath) ?? string(item.filePath);
        const extracted = extractToolImages(item, rawPath);
        const data: JsonObject = {
          server: "codex",
          name: "imageView",
          input: rawPath ? { path: rawPath } : null,
          output: completed ? "[image]" : null,
          error: item.error ?? null,
        };
        emit("tool_call", data);
        if (completed && status === "completed") {
          this.queueItemImages(run, key, "tool_call", status, data, native, ts, async () => {
            if (extracted.images.length > 0) return extracted.images;
            if (rawPath) {
              const fileImg = await readConfinedProjectImage(this.options.cwd, rawPath, this.options.rootIdentity);
              if (fileImg) return [fileImg];
            }
            return [];
          });
        }
        break;
      }
      case "imageGeneration":
      case "imageGenerationCall": {
        const rawPath = string(item.outputPath) ?? string(item.path) ?? string(item.filePath);
        const prompt = string(item.prompt) ?? string(item.revisedPrompt);
        const data: JsonObject = {
          server: "codex",
          name: "imageGeneration",
          input: prompt ? { prompt } : null,
          output: completed && status === "completed" ? "[image]" : null,
          error: item.failure ?? item.error ?? null,
        };
        if (completed) run.pendingImages?.delete(nativeItem);
        else (run.pendingImages ??= new Map()).set(nativeItem, data);
        emit("tool_call", data);
        if (completed && status === "completed") {
          this.queueItemImages(run, key, "tool_call", status, data, native, ts, async () => {
            const savedPath = string(item.savedPath);
            // Codex 0.172.0 puts raw base64 in result and saves its copy outside the project.
            const extracted = extractToolImages(typeof item.result === "string"
              ? { b64_json: item.result } : item, rawPath ?? savedPath ?? "generated.png");
            if (extracted.images.length > 0) return extracted.images;
            if (rawPath) {
              const fileImg = await readConfinedProjectImage(this.options.cwd, rawPath, this.options.rootIdentity);
              if (fileImg) return [fileImg];
            }
            return [];
          });
        }
        break;
      }
      case "reasoning":
        // Codex can announce a reasoning item only when it delivers the
        // completed output. Its lifecycle timestamps do not time thinking.
        if (completed) {
          run.reasoning ??= new Map();
          const draft = run.reasoning.get(nativeItem);
          if (draft === null) break;
          emit("reasoning", reasoningData(item, draft), progressTerminal(status) ? status : "completed");
          run.reasoning.set(nativeItem, null);
          this.deltas.delete("reasoning:" + key);
        } else {
          const draft = this.reasoningDraft(run, nativeItem, item);
          if (draft && !draft.announced) {
            draft.announced = true;
            emit("reasoning", reasoningData(item, draft), "running");
          }
        }
        break;
      case "commandExecution":
        emit("command", { command: nativeCommand(item.command) ?? null, cwd: item.cwd ?? null, source: item.source ?? null,
          commandActions: item.commandActions ?? [], exitCode: item.exitCode ?? null, ...commandOutput(item.aggregatedOutput) });
        break;
      case "fileChange": {
        const changes = fileChanges(item.changes);
        if (completed) this.endPatch(native);
        if (!changes) return;
        emit("file_change", { changes });
        if (!completed) this.applyPatch(native, changes, false);
        break;
      }
      case "mcpToolCall": case "dynamicToolCall": case "functionCallOutput": {
        const taskInput = item.type === "mcpToolCall" ? taskConsentCall(item) : undefined;
        const spawnInput = taskInput?.tool === "spawn_task" || taskInput?.tool === "spawn_tasks" ? taskInput.input : undefined;
        if (item.type === "mcpToolCall" && this.projectRead && item.server === this.projectRead.name) {
          const args = object(item.arguments);
          const tool = id(item.tool);
          const previous = run.projectReads?.get(nativeItem);
          if (completed) {
            if (previous) previous.ended = true;
          } else if (item.status === "inProgress" && item.environmentId === null && item.pluginId === null &&
              tool && args && readArguments(tool, args)) {
            run.projectReads ??= new Map();
            if (!previous && run.projectReads.size < 128) {
              run.projectReads.set(nativeItem, { tool, args, claimed: false, ended: false });
            }
          }
          emit("tool_call", { server: item.server, name: tool ?? null, input: args && readArguments(tool, args) ? args : null,
            output: item.result ?? null, error: item.error == null ? null : { message: READ_ERROR } });
          break;
        }
        if (item.type === "mcpToolCall") {
          this.observeTaskConsentCall(run, nativeItem, taskInput, completed || item.status !== "inProgress");
          if (completed || item.status !== "inProgress" || !targetDiscoveryCall(item)) {
            const requestId = run.targetDiscovery?.get(nativeItem);
            run.targetDiscovery?.delete(nativeItem);
            const pending = isId(requestId) ? this.approvals.get(requestId) : undefined;
            if (pending?.method === mcpElicitation && !pending.decision) this.completeApproval(pending, "item_ended");
          } else if (this.taskMcpHttp) {
            run.targetDiscovery ??= new Map();
            if (!run.targetDiscovery.has(nativeItem)) run.targetDiscovery.set(nativeItem, null);
          }
        }
        if (item.type === "mcpToolCall" && item.server === this.options.secretMcp?.name && isRecallTool(item.tool)) break;
        const server = item.server ?? item.namespace ?? null;
        const name = item.tool ?? item.name ?? null;
        if (server === TASK_MCP_NAME && name === TASK_RESULT_TOOL) {
          // The validated result has a dedicated encrypted record.
          emit("tool_call", { server, name, input: null, output: null,
            error: item.error == null ? null : { message: "Bosun task result submission failed" },
          });
          break;
        }
        if (isSpawnTool(server, name)) {
          // Only the explicit terminal success frame can contribute a reconstructed summary.
          const success = completed && item.status === "completed" && item.error == null && spawnInput !== undefined;
          const failed = completed && !success;
          let reason: string | undefined;
          if (failed && item.status === "failed") {
            if (spawnInput && item.error == null) reason = taskSpawnFailure(item.result);
            else if (!spawnInput && this.taskMcpHttp && item.type === "mcpToolCall" &&
                item.environmentId === null && item.pluginId === null) {
              // Invalid schemas are refused before native consent, so the broker may never receive the call.
              const code = name === "spawn_tasks"
                ? inspectSpawnTasksInput(item.arguments)?.schemaError
                : inspectSpawnInput(item.arguments)?.schemaError;
              if (code) reason = taskSpawnFailureMessage(code);
            }
          }
          emit("tool_call", { server, name,
            input: spawnInput ? visibleSpawnInput(spawnInput) : omittedSpawnInput,
            output: success
              ? (name === "spawn_tasks" ? taskSpawnBatchResult(item.result) : taskSpawnResult(item.result))
              : null,
            error: failed || item.error != null ? { message: reason ?? "Bosun task spawn failed" } : null,
          }, completed ? (success ? "completed" : "failed") : "running");
          break;
        }
        const content = object(item.result)?.content;
        const receipt = item.type === "mcpToolCall" && completed && status === "completed" && !item.error &&
          item.server === TASK_MCP_NAME && item.tool === "task_status" ? taskResultReceipt(content) : undefined;
        if (receipt) this.options.taskMcp?.receipt?.(run.id, receipt);
        const rawOutput = receipt && Array.isArray(content) ? content.slice(0, 1) : item.result ?? item.contentItems ?? item.output ?? null;
        const extracted = extractToolImages(rawOutput, typeof name === "string" ? name : undefined);
        const data: JsonObject = {
          server, name, input: item.arguments ?? null,
          output: extracted.sanitized ?? null,
          error: item.error ?? null,
        };
        emit("tool_call", data);
        if (completed && extracted.images.length > 0) {
          this.queueItemImages(run, key, "tool_call", status, data, native, ts, async () => extracted.images);
        }
        break;
      }
      case "plan":
        if (completed) emit("plan", { text: item.text ?? null, steps: run.plan?.steps ?? [] });
        break;
      case "collabAgentToolCall": {
        const receivers = this.collaborationItem(run, item, nativeItem, completed, native, ts);
        this.observeChild(run, item, completed, receivers);
        if (completed && (item.tool === "spawnAgent" || item.tool === "sendInput" || item.tool === "resumeAgent") &&
            item.status === "completed" && item.senderThreadId === this.nativeThreadId) {
          for (const child of receivers) this.openChildTranscript(run, child, native);
        }
        break;
      }
      case "subAgentActivity":
        this.childActivity(run, item, native, ts);
        this.observeChild(run, item, completed);
        if (completed && item.kind === "started") {
          const child = id(item.agentThreadId);
          if (child) this.openChildTranscript(run, child, native);
        }
        break;
      case "contextCompaction":
        if (completed) {
          run.itemCompaction = true;
          this.compaction(native);
        }
        break;
    }
  }

  private collaborationItem(run: Run, item: JsonObject, nativeItem: string, completed: boolean, native: NativeIds, ts?: number) {
    if (item.senderThreadId !== undefined && item.senderThreadId !== this.nativeThreadId) return [];
    const started = run.collabStarts?.get(nativeItem);
    if (completed) run.collabStarts?.delete(nativeItem);
    else (run.collabStarts ??= new Map()).set(nativeItem, item);

    const namedReceivers = collabReceivers(item);
    const receivers = namedReceivers.length ? namedReceivers : collabReceivers(started);
    const spawn = item.tool === "spawnAgent";
    const states = object(item.agentsStates);
    // The other half of this call may name its receivers. Never guess from the number of live children.
    for (const child of receivers) {
      if (child === this.nativeThreadId) continue;
      const previous = this.childCard(child);
      if (!spawn && !previous) continue;
      const state = object(states?.[child]);
      const observed = collabChildStatus(item, state);
      if (!spawn && !observed && state?.status !== "notFound") continue;
      if (!acceptsChildStatus(previous, observed)) continue;
      const status = observed === "pending" && previous ? previous.status : observed ?? previous?.status;
      if (!status) continue;
      const data = {
        ...previous?.data,
        ...(spawn && { tool: "spawnAgent", title: item.prompt ?? started?.prompt ?? previous?.data.title ?? null,
          model: item.model ?? started?.model ?? previous?.data.model ?? null,
          reasoningEffort: item.reasoningEffort ?? started?.reasoningEffort ?? previous?.data.reasoningEffort ?? null }),
        ...(state && { agentsStates: { [child]: state } }),
        result: string(state?.message) ?? previous?.data.result ?? null,
      };
      this.recordChild(run, child, previous, status, data, native, ts);
    }
    return receivers;
  }

  private childActivity(run: Run, item: JsonObject, native: NativeIds, ts?: number) {
    const child = id(item.agentThreadId);
    if (!child || child === this.nativeThreadId) return;
    const previous = this.childCard(child);
    const activity = string(item.kind);
    const observed = activity === "completed" || activity === "interrupted" ? activity
      : activity === "started" ? "running" : undefined;
    const status = observed ?? previous?.status;
    if (!status || !acceptsChildStatus(previous, observed)) return;
    const { agentsStates, ...previousData } = previous?.data ?? {};
    this.recordChild(run, child, previous, status, {
      ...previousData,
      ...(!observed && agentsStates !== undefined && { agentsStates }),
      result: previous?.data.result ?? null,
      agentPath: item.agentPath ?? previous?.data.agentPath ?? null,
      lastActivity: activity ?? null,
      model: item.model ?? previous?.data.model ?? null,
      reasoningEffort: item.reasoningEffort ?? previous?.data.reasoningEffort ?? null,
    }, native, ts);
  }

  private childCard(child: string): ChildCard | undefined {
    const current = this.children.get(child);
    if (current) return current;
    const saved = this.options.sink.subagentRecord?.(this.nativeThreadId, child);
    if (saved?.native?.provider === "codex" && saved.native.thread === this.nativeThreadId &&
        saved.data.nativeChild === child) return saved;
  }

  private openChildTranscript(run: Run, child: string, native: NativeIds) {
    const open = this.options.sink.nativeChild;
    if (!open || child === this.nativeThreadId || !this.childCard(child) || this.closed || this.closing) return;
    const parentSession = this.nativeThreadId;
    void this.server.observeChild(this.session, child, run.root, () => {
      if (this.closed || this.closing) return;
      const card = this.childCard(child);
      if (!card) return;
      const sink = open({ generation: this.runtimeGen, parentSession, child, card: card.item });
      if (!sink) return;
      if (sink.thread !== null) this.children.set(child, { ...card, data: { ...card.data, childThread: sink.thread } });
      const transcript = new ChildTranscript(child, run.root, sink, this.now);
      const childTurns = (run.childTurns ??= new Map());
      const seenTurns = childTurns.get(child) ?? new Set<string>();
      childTurns.set(child, seenTurns);
      const scope: ChildApprovalScope = { card: card.item, run, thread: child };
      return {
        hasTurn: () => transcript.activeTurn !== undefined,
        receive: (event) => {
          const previousTurn = transcript.activeTurn;
          if (!previousTurn && (event.method === "turn/started" || event.method === "turn/completed")) {
            const turn = id(object(event.params.turn)?.id);
            // A reattached feed can receive replays from the child turn it just closed.
            if (turn && (seenTurns.has(turn) || this.lastChildTurns.get(child) === turn)) return false;
          }
          this.childApprovalEvent(scope, previousTurn, event);
          const completed = transcript.receive(event);
          const turn = transcript.activeTurn;
          if (!previousTurn && turn) {
            const hadPriorTurn = this.lastChildTurns.has(child);
            seenTurns.add(turn);
            this.lastChildTurns.set(child, turn);
            if (event.method === "turn/started" && (hadPriorTurn || card.native?.turn !== run.turn)) {
              this.reopenChild(run, child, native);
            }
          }
          return completed;
        },
        close: () => {
          transcript.close();
          for (const [request, pending] of this.approvals) {
            if (pending.child === scope) {
              this.approvals.delete(request);
              this.completeApproval(pending, "turn_ended");
            }
          }
          this.endChildObservation(run, child, transcript.terminalStatus);
        },
      };
    });
  }

  private reopenChild(run: Run, child: string, native: NativeIds) {
    const card = this.childCard(child);
    if (this.current !== run || run.terminalPending || run.interruptRequested !== undefined || !card) return;
    const { agentsStates: _previousStates, ...data } = card.data;
    this.recordChild(run, child, card, "running", { ...data, lastActivity: "started", result: null }, native);
  }

  private endChildObservation(run: Run, child: string, terminal?: ProgressTerminal) {
    const card = this.childCard(child);
    if (!card?.native || !liveChildStatus(card.status) || (!terminal && card.native.turn !== run.turn)) return;
    const { agentsStates, ...data } = card.data;
    if (!terminal && object(object(agentsStates)?.[child])?.status === "notFound") return;

    const at = this.now();
    // The notFound state projects as unknown. The item status remains the last observed
    // status until a verified child event supplies a terminal result.
    this.recordChild(run, child, card, terminal ?? card.status, terminal ? data : {
      ...data, agentsStates: { [child]: { status: "notFound" } }, lastActivity: null,
    }, card.native, at);
    if (terminal) this.options.sink.childProgress?.({
      session: this.nativeThreadId, generation: this.runtimeGen, type: "subagent",
      nativeId: child, at, status: terminal, existingOnly: true,
    });
  }

  private childApprovalIsLive({ run }: ChildApprovalScope) {
    return this.current === run && !run.terminalPending && run.interruptRequested === undefined && !this.closing;
  }

  private childApprovalEvent(scope: ChildApprovalScope, turn: string | undefined, event: RpcEvent) {
    const { method, params, id: request } = event;
    if (request !== undefined) {
      if (!this.server.ownsRequest(request, this.session, scope.thread)) return;
      if (turn && turn === params.turnId && this.childApprovalIsLive(scope)) this.serverRequest(event, request, scope);
      else this.server.reject(request);
      return;
    }
    if (method === "serverRequest/resolved" && isId(params.requestId)) {
      this.resolveNativeApproval(params.requestId, scope.thread, id(params.turnId));
      return;
    }
    if (!turn || params.turnId !== turn || !this.childApprovalIsLive(scope)) return;
    const item = object(params.item);
    const key = method === "item/fileChange/patchUpdated" ? id(params.itemId)
      : item?.type === "fileChange" ? id(item.id) : undefined;
    if (!key) return;
    const native: NativeIds = { provider: "codex", thread: scope.thread, turn, item: key };
    if (method === "item/completed") this.endPatch(native);
    else this.applyPatch(native, fileChanges(item?.changes ?? params.changes), false);
  }

  private recordChild(run: Run, child: string, previous: ChildCard | undefined, status: ItemStatus, data: JsonObject,
    native: NativeIds, ts?: number) {
    const { nativeChildren: _legacyReceivers, ...fields } = data;
    const item = previous?.item ?? "codex:child:" + child;
    const body = { item, status, data: { ...fields, origin: "native", nativeChild: child, parent: this.nativeThreadId },
      run: previous?.run ?? run.id, native };
    this.record("subagent", item, status, body.data, native, ts, body.run);
    this.children.set(child, body);
    (run.children ??= new Set()).add(child);
  }

  private observeChild(run: Run | undefined, item: JsonObject, completed: boolean, receivers = collabReceivers(item)) {
    if (!id(item.id)) return;
    const time = completed ? item.completedAtMs : item.startedAtMs;
    const at = progressTime(time) ? time : this.now();
    const observe = (child: string, status: ChildProgressStatus) => {
      if (child === this.nativeThreadId) return;
      this.options.sink.childProgress?.({
        session: this.nativeThreadId, generation: this.runtimeGen, type: "subagent",
        nativeId: child, at, status, existingOnly: !run, ...(run && { run: run.id }),
      });
    };
    if (item.type === "subAgentActivity") {
      const child = id(item.agentThreadId);
      if (!child) return;
      const kind = item.kind;
      if (kind === "started") observe(child, "running");
      else if (kind === "completed" || kind === "interrupted") observe(child, kind);
    } else if (item.type === "collabAgentToolCall") {
      if (item.senderThreadId !== undefined && item.senderThreadId !== this.nativeThreadId) return;
      const states = object(item.agentsStates);
      for (const child of receivers) {
        if (item.tool !== "spawnAgent" && !this.childCard(child)) continue;
        const status = collabChildStatus(item, object(states?.[child]));
        if (status) observe(child, status);
      }
    }
  }

  private nativeMessage(run: Run, item: JsonObject, nativeItem: string) {
    const client = id(item.clientId);
    const dispatch = client ? this.dispatches.get(client) : [...this.dispatches.values()].find(entry =>
      !entry.nativeItem && (!entry.turn || entry.turn === run.turn) && this.matchesInput(item.content, entry.input));
    if (!dispatch || (dispatch.turn && dispatch.turn !== run.turn)) return;
    dispatch.turn = run.turn;
    dispatch.nativeItem = nativeItem;
    this.emitDispatch(dispatch);
  }

  private matchesInput(content: unknown, input: JsonObject[]) {
    return Array.isArray(content) && content.length === input.length && input.every((part, i) => {
      const native = object(content[i]);
      return native?.type === part.type && (part.type === "text" ? native?.text === part.text : native?.path === part.path);
    });
  }

  private emitDispatch(dispatch: Dispatch) {
    if (dispatch.start?.resumes || !dispatch.accepted || !dispatch.turn || (dispatch.emitted && dispatch.emittedNativeItem === dispatch.nativeItem)) return;
    // Emit promptly on acceptance. If Codex hasn't echoed the item yet, clientUserMessageId
    // remains the stable deduplication key and the native echo adds its item id.
    const { message, batch, delivery, turn, nativeItem } = dispatch;
    for (const entry of [message, ...batch ?? []]) {
      this.record("user_message", entry.item, "completed", {
        text: entry.text, origin: entry.origin, from: entry.from, delivery,
        attachments: entry.attachments ?? [], refs: entry.refs ?? [],
        ...(entry.via ? { via: entry.via } : {}),
      }, this.native(turn, nativeItem));
    }
    dispatch.emitted = true;
    if (nativeItem !== undefined) dispatch.emittedNativeItem = nativeItem;
  }

  private patchKey(native: NativeIds) {
    return JSON.stringify([native.thread, native.turn, native.item]);
  }

  private applyPatch(native: NativeIds, changes: Change[] | undefined, emit = true) {
    const key = this.patchKey(native);
    if (changes?.length) {
      this.patches.set(key, changes);
      if (emit) this.record("file_change", "codex:" + native.item, "running", { changes }, native);
    } else {
      this.patches.delete(key);
    }
    for (const approval of this.approvals.values()) {
      if (!approval.decision && approval.method === "item/fileChange/requestApproval"
        && this.patchKey(approval.native) === key) this.publishApproval(approval);
    }
  }

  private endPatch(native: NativeIds) {
    const key = this.patchKey(native);
    this.patches.delete(key);
    for (const pending of this.approvals.values()) {
      if (!pending.decision && pending.method === "item/fileChange/requestApproval" && this.patchKey(pending.native) === key) {
        this.completeApproval(pending, "item_ended");
      }
    }
  }

  private serverRequest(event: RpcEvent, requestId: RequestId, child?: ChildApprovalScope) {
    const { method, params } = event;
    const turn = id(params.turnId);
    const nativeItem = id(params.itemId) ?? id(params.callId);
    const previousConsent = this.approvals.get(requestId);
    if (previousConsent?.taskInput && method !== mcpElicitation) {
      this.cancelTaskConsent(previousConsent, "action_changed");
      return;
    }
    if (approvalMethods.has(method)) {
      if (!turn || (!child && turn !== this.current?.turn) || !nativeItem) {
        this.server.reject(requestId);
        return;
      }
      if ((this.options.approvalPolicy ?? "never") === "never" || this.options.approvalRules?.().length) {
        this.server.reply(requestId, approvalResult({ method, params, native: this.native(turn, nativeItem) }, "decline"));
        return;
      }
      const native = child ? { ...this.native(turn, nativeItem, requestId), thread: child.thread }
        : this.native(turn, nativeItem, requestId);
      const userAgent = this.server.rpc.handshake?.userAgent;
      const approval: PendingApproval = { method, params, native,
        canDeclineCommand: typeof userAgent === "string" &&
          (userAgent.startsWith("Bosun/0.172.0 ") || userAgent.startsWith("Bosun/0.174.0 ")),
        childThread: this.options.childThread === true, ...(child && { child, onceOnly: true }) };
      if (this.approvals.has(requestId)) {
        // A replacement must never inherit the decision capability of the original payload.
        const previous = this.approvals.get(requestId)!;
        if (previous.decision) return;
        const changes = this.patches.get(this.patchKey(native));
        const baseCandidate = previous.binding && approvalBinding(previous.binding.request, this.runtimeGen, approval, changes);
        if (baseCandidate && this.rememberActionFor(approval, baseCandidate)) approval.rememberExact = true;
        const candidate = previous.binding && (approval.rememberExact
          ? approvalBinding(previous.binding.request, this.runtimeGen, approval, changes)
          : baseCandidate);
        if (previous.binding && candidate && sameBind(computeBind(previous.binding), computeBind(candidate))) {
          previous.params = params;
          return;
        }
        if (!previous.binding && digest([previous.method, previous.params]) === digest([method, params])) return;
        this.completeApproval(previous, "action_changed");
      }
      this.approvals.set(requestId, approval);
      this.publishApproval(approval);
      return;
    }
    if (method === "item/tool/requestUserInput") {
      this.publishQuestion(nativeItem, turn, requestId, params);
      return;
    }
    if (method === mcpElicitation) {
      if (this.offerTaskConsent(params, turn, requestId)) return;
      if (previousConsent?.taskInput) {
        this.cancelTaskConsent(previousConsent, "action_changed");
        return;
      }
      if (this.offerTargetDiscovery(params, turn, requestId)) return;
      const previous = this.approvals.get(requestId);
      if (previous?.method === mcpElicitation) {
        if (previous.decision) return;
        this.completeApproval(previous, "action_changed");
        this.approvals.delete(requestId);
      }
      this.server.reply(requestId, { action: "cancel", content: null, _meta: null });
      const secret = isNativeSecretPrompt(params);
      this.notice(
        secret ? "native_secret_unsupported" : "mcp_elicitation_unsupported",
        secret ? "Ask for credentials through Bosun's request_secret tool." : "Bosun cancelled an MCP input request it cannot display.",
        this.native(turn, nativeItem, requestId), { level: "warning" },
      );
      return;
    }
    if (method === "item/tool/call" && turn && turn === this.current?.turn) {
      this.record("tool_call", nativeItem ? "codex:" + nativeItem : "tool:" + crypto.randomUUID(), "failed",
        { server: params.namespace ?? null, name: params.tool ?? null,
          input: isSpawnTool(params.namespace, params.tool) ? omittedSpawnInput : params.arguments ?? null,
          error: "Codex requested an unregistered client tool" }, this.native(turn, nativeItem, requestId));
      this.server.reply(requestId, { success: false, contentItems: [] });
      return;
    }
    this.server.reject(requestId);
  }

  private async admitProjectRead(call: ProjectReadCall) {
    const run = this.current;
    if (!run?.projectReadClient || call.thread !== this.thread || call.turn !== run.turn) return;
    const current = () => this.current === run && !this.closed && !this.closing && !this.session.fault &&
      !run.terminalPending && run.interruptRequested === undefined && !this.options.approvalRules?.().length;
    // The item notification and private stdio request travel on different pipes.
    for (let i = 0; i < 20 && current() && !run.projectReads?.has(call.call); i++) await Bun.sleep(10);
    const action = run.projectReads?.get(call.call);
    if (!current() || !action || action.claimed || action.ended || action.tool !== call.tool || !Bun.deepEquals(action.args, call.args)) return;
    const client = run.projectReadClient;
    const root = this.options.projectReadRoot?.(client);
    if (!root || !Bun.deepEquals(root, this.projectReadIdentity)) return;
    action.claimed = true;
    return { root, active: () => current() && !action.ended && run.projectReads?.get(call.call) === action &&
      Bun.deepEquals(this.options.projectReadRoot?.(client), root) };
  }

  private observeTaskConsentCall(run: Run, item: string, input: ReturnType<typeof taskConsentCall>, ended: boolean) {
    const previous = run.taskConsentCalls?.get(item);
    if (previous) {
      if (previous.input && (ended || !Bun.deepEquals(previous.input, input))) {
        delete previous.input;
        const pending = isId(previous.requestId) ? this.approvals.get(previous.requestId) : undefined;
        if (pending?.taskInput && !pending.decision) this.cancelTaskConsent(pending, "item_ended");
      }
      return;
    }
    if (!input || ended || !this.taskMcpHttp?.catalogId) return;
    (run.taskConsentCalls ??= new Map()).set(item, { input });
  }

  private offerTaskConsent(params: JsonObject, turn: string | undefined, requestId: RequestId): boolean {
    const run = this.current;
    const input = taskElicitationInput(params);
    if (!input || !run || run.turn !== turn || run.terminalPending || run.interruptRequested !== undefined ||
        (this.options.approvalPolicy ?? "never") === "never" || this.options.approvalRules?.().length) return false;
    // v0.172 provides no native item ID in this RPC. Do not guess between live
    // invocations of this tool, and retain claimed IDs until the turn ends.
    const calls = [...(run.taskConsentCalls ?? [])];
    const live = calls.filter(([, call]) => call.input?.tool === input.tool);
    if (live.length !== 1) return false;
    const [item, call] = live[0]!;
    if (!call.input || !Bun.deepEquals(input, call.input)) return false;
    const previous = this.approvals.get(requestId);
    if (call.requestId !== undefined) {
      return call.requestId === requestId && previous?.taskInput !== undefined && previous.native.item === item;
    }
    if (previous || this.questions.has(requestId) || calls.some(([, other]) => other.requestId === requestId)) return false;

    call.requestId = requestId;
    const pending = { method: mcpElicitation, params: {}, native: this.native(turn, item, requestId), taskInput: call.input };
    this.approvals.set(requestId, pending);
    const endpoint = this.taskMcpHttp;
    void this.verifyTaskEndpoint(input.tool, endpoint).then(verified => {
      const endpointOpen = verified && this.taskEndpointIsOpen(endpoint);
      if (endpointOpen && this.taskConsentIsLive(pending)) this.publishApproval(pending);
      else this.cancelTaskConsent(pending, endpointOpen ? "item_ended" : "endpoint_unverified");
    }).catch(() => this.server.fail(this.session));
    return true;
  }

  private taskConsentIsLive(pending: PendingApproval): boolean {
    const { item, turn, requestId } = pending.native;
    const run = this.current;
    const calls = run?.taskConsentCalls;
    const call = item ? calls?.get(item) : undefined;
    return !this.closed && !this.closing && !!run && run.turn === turn && !run.terminalPending &&
      run.interruptRequested === undefined && !!calls && !!call?.input && call.input === pending.taskInput &&
      !pending.decision && isId(requestId) && call.requestId === requestId &&
      this.approvals.get(requestId) === pending && this.server.ownsRequest(requestId, this.session) &&
      !this.options.approvalRules?.().length && [...calls.values()].filter(entry => entry.input?.tool === call.input?.tool).length === 1;
  }

  private taskEndpointIsOpen(endpoint?: TaskMcpHttp): endpoint is TaskMcpHttp {
    return endpoint !== undefined && endpoint === this.taskMcpHttp && endpoint.isOpen?.() === true;
  }

  private async verifyTaskEndpoint(tool: string, endpoint?: TaskMcpHttp): Promise<boolean> {
    if (!this.taskEndpointIsOpen(endpoint) || !endpoint.catalogId || !endpoint.checkCatalog) return false;
    // Native evidence comes from the current thread's connected registration.
    // The authenticated listener returns its per-endpoint catalog ID exclusively
    // in tools/list metadata. Elicitation metadata is not endpoint evidence.
    const result = await this.server.rpc.request("mcpServerStatus/list", {
      threadId: this.nativeThreadId, serverName: TASK_MCP_NAME, detail: "toolsAndAuthOnly",
    }, undefined, false).catch(() => undefined);
    if (!Array.isArray(result?.data) || result.data.length !== 1 || result.nextCursor !== null) return false;
    const entry = object(result.data[0]);
    return entry?.name === TASK_MCP_NAME && entry.environmentId === null && entry.pluginId === null &&
      entry.runtimeStatus === "connected" && entry.authStatus === "bearerToken" && entry.httpOrigin === new URL(endpoint.url).origin &&
      object(entry.toolListMeta)?.bosunEndpoint === endpoint.catalogId &&
      entry.toolsError === null && object(object(entry.tools)?.[tool])?.name === tool &&
      this.taskEndpointIsOpen(endpoint) && await endpoint.checkCatalog();
  }

  private cancelTaskConsent(pending: PendingApproval, reason: string) {
    const requestId = pending.native.requestId;
    if (!isId(requestId) || pending.decision || this.approvals.get(requestId) !== pending) return;
    this.completeApproval(pending, reason);
    this.approvals.delete(requestId);
    if (this.server.ownsRequest(requestId, this.session)) this.server.reply(requestId, approvalResult(pending, "cancel"));
  }

  private offerTargetDiscovery(params: JsonObject, turn: string | undefined, requestId: RequestId): boolean {
    const run = this.current;
    const calls = run?.targetDiscovery;
    // Codex 0.172 emits the invocation first. Its elicitation omits the item id, so
    // only a unique matching live call on our injected server can be bound.
    if (!run || run.turn !== turn || run.terminalPending || run.interruptRequested !== undefined ||
        calls?.size !== 1 || !targetDiscoveryElicitation(params) ||
        (this.options.approvalPolicy ?? "never") === "never" || this.options.approvalRules?.().length) return false;
    const [item, claimed] = calls.entries().next().value!;
    if (claimed !== null) {
      const pending = this.approvals.get(requestId);
      return claimed === requestId && pending?.method === mcpElicitation && pending.binding !== undefined;
    }
    if (this.approvals.has(requestId) || this.questions.has(requestId)) return false;
    const approval = { method: mcpElicitation, params: {}, native: this.native(turn, item, requestId) };
    calls.set(item, requestId);
    this.approvals.set(requestId, approval);
    this.publishApproval(approval);
    return true;
  }

  private rememberActionFor(pending: PendingApproval, binding: ApprovalBinding): RememberedApprovalAction | undefined {
    if (pending.child || pending.onceOnly || pending.childThread || !this.thread ||
        !this.options.rememberApproval || !this.options.matchesRememberedApproval ||
        this.options.approvalRules?.().length) return;
    const workspace = resolve(this.options.cwd);
    const context = {
      thread: this.options.thread, project: "", workspace, runtime: "codex",
      runtimeGen: this.runtimeGen, session: this.thread, child: this.options.childThread === true,
    };
    if (binding.type === "file_change") {
      const candidate: RememberedApprovalAction = { type: "file_change", action: binding.action };
      return canRememberApproval(context, candidate) ? candidate : undefined;
    }
    if (binding.type === "command") {
      const rawCommand = pending.params.command;
      if (!Array.isArray(rawCommand) || typeof rawCommand[0] !== "string" || !isAbsolute(rawCommand[0])) return;
      if (!isRememberableExecutable(rawCommand[0], workspace)) return;
      if (binding.action.environmentId != null) return;
      const candidate: RememberedApprovalAction = { type: "command", action: binding.action, verifiedCommand: true };
      return canRememberApproval(context, candidate) ? candidate : undefined;
    }
  }

  private evaluateFileChangeApproval(pending: PendingApproval, changes: readonly Change[]): ApprovalPolicyDecision {
    const mode = this.options.modeCap ? effectiveMode(this.route.mode, this.options.modeCap) : this.route.mode;
    if (pending.child) return mode === "read_only" ? "deny" : "ask";
    if (this.options.hooksPathUnverified) {
      return mode === "read_only" ? "deny" : "ask";
    }
    if (this.options.rootIdentity && !verifyTerminalDirectory({ path: resolve(this.options.cwd), ...this.options.rootIdentity })) {
      return mode === "read_only" ? "deny" : "ask";
    }
    const projectRoot = this.options.approvalProjectRoot ? this.options.approvalProjectRoot() : undefined;
    if (this.options.approvalProjectRoot && !projectRoot) {
      return mode === "read_only" ? "deny" : "ask";
    }
    const rules = this.options.approvalRules?.() ?? [];
    // Exempt the blanket ~/.bosun (or BOSUN_HOME) ancestor guard ONLY for a currently verified
    // Bosun-managed worktree root (`<stateRoot>/worktrees/<id>`). All paths outside the active
    // worktree (state.db, keys, config, logs, sibling worktrees) still fail outsideProject checks,
    // and dotfiles, git hooks, symlinks, deletes, and traversal inside the worktree remain guarded.
    const protectedPaths = [
      ...this.baseProtectedPaths,
      ...this.bosunStateRoots.filter(
        stateRoot => !isVerifiedManagedWorktree(this.options.cwd, stateRoot, this.options.rootIdentity),
      ),
    ];
    return evaluateCodexFileChangePolicy(mode, {
      cwd: this.options.cwd,
      requestCwd: pending.params.cwd,
      grantRoot: pending.params.grantRoot,
      changes,
      protectedPaths,
      ...(projectRoot ? { projectRoot } : {}),
    }, rules);
  }

  private publishApproval(pending: PendingApproval) {
    const request = pending.binding?.request ?? this.newId("approval");
    const changes = this.patches.get(this.patchKey(pending.native));
    const baseBinding = approvalBinding(request, this.runtimeGen, { ...pending, rememberExact: false }, changes);
    if (baseBinding?.type === "file_change" && changes) {
      const decision = this.evaluateFileChangeApproval(pending, changes);
      if (decision === "allow" || decision === "deny") {
        this.clearPatchTimeout(pending);
        if (pending.binding) this.completeApproval(pending, "action_changed");
        const requestId = pending.native.requestId;
        if (isId(requestId)) {
          this.approvals.delete(requestId);
          this.server.reply(requestId, approvalResult(pending, decision === "allow" ? "approve_once" : "decline"));
        }
        return;
      }
    }
    const rememberAction = baseBinding ? this.rememberActionFor(pending, baseBinding) : undefined;
    if (rememberAction && this.thread && this.options.matchesRememberedApproval?.(rememberAction, this.thread)) {
      this.clearPatchTimeout(pending);
      if (pending.binding) this.completeApproval(pending, "action_changed");
      const requestId = pending.native.requestId;
      if (isId(requestId)) {
        this.approvals.delete(requestId);
        this.server.reply(requestId, approvalResult(pending, "approve_once"));
      }
      return;
    }
    pending.rememberExact = rememberAction !== undefined;
    const binding = pending.rememberExact ? approvalBinding(request, this.runtimeGen, pending, changes) : baseBinding;
    if (pending.binding && binding && computeBind(binding) === computeBind(pending.binding)) return;
    if (pending.binding) {
      this.completeApproval(pending, "action_changed");
      if (binding) binding.request = this.newId("approval");
    }
    if (!binding && pending.method === "item/fileChange/requestApproval") {
      pending.patchTimeout ??= setTimeout(() => {
        const requestId = pending.native.requestId;
        if (!isId(requestId) || this.approvals.get(requestId) !== pending) return;
        this.approvals.delete(requestId);
        try {
          this.server.reply(requestId, approvalResult(pending, "decline"));
        } catch {
          this.server.fail(this.session);
        }
      }, 5_000);
      return;
    }
    this.clearPatchTimeout(pending);
    if (!binding?.choices.length) {
      const requestId = pending.native.requestId;
      if (isId(requestId)) this.server.reply(requestId, approvalResult(pending, "decline"));
      return;
    }
    const nativeCwd = id(pending.params.cwd);
    const cwd = nativeCwd && resolve(this.options.cwd, nativeCwd);
    const command = nativeCommand(pending.params.command);
    pending.display = binding.type === "command" && command && cwd
      ? { actionKind: "command", command: approvalCommand(command), cwd: approvalPath(cwd, this.options.cwd) }
      : binding.type === "file_change" && changes
        ? { actionKind: changes.every(change => change.kind === "add") ? "create" : "edit",
          ...(cwd && { cwd: approvalPath(cwd, this.options.cwd) }),
          changes: changes.map(({ path, kind, movePath, diff }) => ({
          path: approvalPath(path, this.options.cwd, cwd), kind,
          ...(movePath && { movePath: approvalPath(movePath, this.options.cwd, cwd) }),
          ...(kind === "add" ? approvalAddition(diff) : approvalPatch(diff)),
        })) }
        : {};
    pending.binding = binding;
    this.approvalRequests.set(binding.request, pending);
    this.approvalRecord(pending, binding, "waiting");
    if (this.options.sink.approvalWaiting?.(binding.request, computeBind(binding)) === false) {
      this.approvalRequests.delete(binding.request);
      pending.binding = undefined;
      const requestId = pending.native.requestId;
      if (isId(requestId)) {
        this.approvals.delete(requestId);
        this.server.reply(requestId, approvalResult(pending, "decline"));
      }
    }
  }

  private clearPatchTimeout(pending: PendingApproval) {
    clearTimeout(pending.patchTimeout);
    pending.patchTimeout = undefined;
  }

  private approvalRecord(pending: PendingApproval, binding: ApprovalBinding, status: ItemStatus, data: JsonObject = {}) {
    this.record("approval_request", binding.request, status, {
      ...binding, ...pending.display, bind: computeBind(binding), reason: pending.params.reason ?? null, ...data,
      ...(pending.child && { subagent: pending.child.card }),
    }, pending.native, undefined, pending.child?.run.id);
  }

  private resolveNativeApproval(request: RequestId, thread: string, turn?: string) {
    const pending = this.approvals.get(request);
    if (pending?.native.thread !== thread || (turn !== undefined && pending.native.turn !== turn)) return;
    this.completeApproval(pending, "native_resolved");
    this.approvals.delete(request);
  }

  private completeApproval(pending: PendingApproval, reason: string) {
    this.clearPatchTimeout(pending);
    const binding = pending.binding;
    if (!binding) return;
    const decision = reason === "native_resolved" ? pending.decision : undefined;
    const status = decision?.decision === "decline" ? "declined"
      : !decision || decision.decision === "cancel" ? "cancelled" : "completed";
    this.approvalRequests.delete(binding.request);
    pending.binding = undefined;
    this.approvalRecord(pending, binding, status, decision
      ? { resolution: { decision: decision.decision, by: decision.by, at: this.now(), ...(decision.rule && { rule: decision.rule }) } }
      : { reason });
  }

  private publishQuestion(item: string | undefined, turn: string | undefined, requestId: RequestId, params: JsonObject) {
    if (!turn || turn !== this.current?.turn || this.questions.has(requestId)) {
      this.server.reject(requestId);
      return;
    }
    if (Array.isArray(params.questions) && params.questions.some(raw => object(raw)?.isSecret === true)) {
      this.server.reject(requestId);
      this.notice("native_secret_unsupported", "Ask for credentials through Bosun's request_secret tool.",
        this.native(turn, item, requestId));
      return;
    }
    const questions = nativeQuestions(params.questions);
    if (!questions) {
      this.server.reject(requestId);
      return;
    }
    const request = this.newId("question");
    const bind = computeQuestionBind({ request, questions, runtimeGen: this.runtimeGen });
    const question: PendingQuestion = { native: this.native(turn, item, requestId), request, questions, bind };
    this.questions.set(requestId, question);
    this.questionRecord(question, "waiting");
  }

  private questionRecord(question: PendingQuestion, status: ItemStatus, reason?: string) {
    this.record("question", question.request, status, {
      request: question.request, questions: question.questions, answer: question.answer?.answer ?? null,
      bind: question.bind, runtimeGen: this.runtimeGen, ...(reason && { reason }),
      ...(question.answer && { resolution: { by: question.answer.by, at: this.now() } }),
    }, question.native);
  }

  private completeQuestion(question: PendingQuestion, reason = "skipped") {
    this.questionRecord(question, question.answer ? "completed" : "cancelled", question.answer ? undefined : reason);
  }

  private asyncQuestions(native: NativeIds, rawQuestions: unknown[]) {
    for (const [index, raw] of rawQuestions.entries()) {
      const question = object(raw);
      const prompt = string(question?.title);
      if (!prompt) continue;
      const request = `question:${native.item}:${index}`;
      const options = Array.isArray(question?.options) ? question.options.flatMap(value => {
        const label = id(value);
        return label ? [{ label }] : [];
      }) : [];
      const questions = [{ id: request, header: "", prompt, options, multiSelect: false, allowOther: options.length === 0 }];
      this.record("question", request, "completed", {
        request, questions, answer: null, runtimeGen: this.runtimeGen, delivery: "follow_up",
        bind: computeQuestionBind({ request, questions, runtimeGen: this.runtimeGen }),
      }, native);
    }
  }

  private cancelRequests(reason: string, turn?: string) {
    for (const [request, pending] of this.approvals) {
      if (!turn || (pending.child?.run.turn ?? pending.native.turn) === turn) {
        if (pending.child && this.server.ownsRequest(request, this.session, pending.child.thread)) this.server.reject(request);
        this.completeApproval(pending, reason);
        this.approvals.delete(request);
      }
    }
    for (const [request, question] of this.questions) {
      if (!turn || question.native.turn === turn) {
        this.completeQuestion(question, reason === "runtime_restarted" ? reason : "skipped");
        this.questions.delete(request);
      }
    }
  }
}

/** Open the native session with bosund-owned ids and the shared adapter contract. */
export function openCodexAdapter(config: CodexOptions): Promise<RuntimeAdapter> {
  return CodexAdapter.open(config);
}
