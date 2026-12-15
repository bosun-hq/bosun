import { promptTokens } from "../acp/tokens.ts";
// A managed ACP runtime (ACP v1) as a Bosun runtime under its native-mediated execution profile (protocol §10.5). The
// runtime decides which actions ask for permission, and Bosun does not check the actions it runs without asking. Bosun
// runs reported versions at or above the dialect's minimum, keeps the CLI in its native mode, turns every answerable
// request into a one-time card bound to that call, and stops the version for every thread of this writer when ACP
// reports a granted call changed, a call that asked was reported complete without a grant, or a refused call was still
// reported running when its turn's result arrived. No Bosun MCP server is attached. Logs carry method, kind and type
// names and counts only. What differs between runtimes is the dialect (`dialect.ts`); the Antigravity CLI is the only one.
import { lstatSync } from "node:fs";
import { nearContextLimit } from "../session-failure.ts";
import {
  attachmentPaths, cancelPreviousPending, defaultNewId, NativeSessionMissing,
  type AdapterConfig, type ApprovalChoice, type CommandResult, type Failure, type InterruptInput, type RecordBody,
  type RunOutcome, type RuntimeAdapter, type StartRunInput, type StartRunResult, type VerifiedAnswer, type VerifiedApproval,
  transportGate, withDelivery, type DeliveryEvidence,
} from "../types.ts";
import { approvalCommand, approvalPath } from "../approval-display.ts";
import { elicitationTiers, MESSAGE_CONTENT, logName, tier } from "../acp/acp.ts";
import { promptError, rejectedBeforeExecution, stopOutcome } from "../acp/outcome.ts";
import { AcpRpcError, object, type Peer, type RpcId } from "../acp/peer.ts";
import { AcpPermissions } from "../acp/permission.ts";
import { commandOutput } from "../codex/records.ts";
import { descriptor } from "../../runtimes/registry.ts";
import type { Env } from "../../config.ts";
import type { ApprovalPolicyRule } from "../../approval-policy.ts";
import { catalogOptions, configOption, currentValue, listedEfforts } from "./catalog.ts";
import type { ManagedAcpDialect } from "./dialect.ts";
import { GrantIntegrity, type Breach } from "./grant-integrity.ts";
import { openManagedAcpPeer } from "./launch.ts";
import { QuestionRelay, type QuestionCall } from "./questions.ts";
import type { ManagedAcpState } from "./state.ts";

type Json = Record<string, unknown>;

export interface ManagedAcpAdapterConfig extends AdapterConfig {
  binary: string;
  env: Env;
  state: ManagedAcpState;
  /** The version discovery reported; an open reporting another one asks discovery to check again. */
  discoveredVersion?: string | null;
  /** Daemon log. Lines carry method, kind and type names and counts only. */
  log?: (message: string) => void;
  /** Recording harness only. The observer must not persist raw ACP messages. */
  observeWire?(direction: "sent" | "received", message: Readonly<Json>): void;
  /** Recording harness only. Reports the child exit status after the process has exited. */
  onProcessExit?(info: { exitCode: number | null; signalCode: string | null }): void;
  /** Shorter waits for tests. */
  timing?: Partial<ManagedAcpTiming>;
  /** Override idle process release duration (ms). Defaults to min(dialect.idleReleaseMs, 5 min). */
  idleReleaseMs?: number;
}

export const MANAGED_ACP_IDLE_RELEASE_MS = 5 * 60_000;

export interface ManagedAcpTiming {
  /** The whole open: process start, initialize, session, mode, model. */
  openMs: number;
  /** A `session/set_mode` to the native mode must be answered and confirmed by a mode update within this. */
  modeConfirmMs: number;
  /** After a stop Bosun initiated, the turn must end within this, or the process is closed. */
  safeStopMs: number;
  /** The runtime must show it received a prompt within this, or delivery is unknown. */
  receiptMs: number;
  /** Close: stdin first, then SIGTERM, then SIGKILL. */
  termAfterMs: number;
  killAfterMs: number;
}

/**
 * Rows of finalised runs kept open for late updates. A row beyond this is closed `interrupted` when its run is
 * finalised, and its later updates are not recorded.
 */
const LATE_ROWS = 256;

export const MANAGED_ACP_TIMING: Readonly<ManagedAcpTiming> = Object.freeze({
  openMs: 30_000, modeConfirmMs: 5_000, safeStopMs: 10_000, receiptMs: 60_000, termAfterMs: 2_000, killAfterMs: 2_000,
});

/** The failures and notice texts of a runtime, by its display name. */
function texts(name: string) {
  return {
    RULES: { class: "permission_error", retryable: false, message: `${name} cannot enforce Bosun approval rules` } as Failure,
    DRIFT: { class: "permission_error", retryable: false, message: `${name} left its approval mode; the turn was stopped` } as Failure,
    UNMEDIATED: {
      class: "permission_error", retryable: false, message: `${name} reported an action that did not match Bosun's answer to its request`,
    } as Failure,
    QUARANTINED: { class: "permission_error", retryable: false, message: `This ${name} version was stopped on this writer` } as Failure,
    UNCONFIRMED: { class: "transport_error", retryable: false, message: `${name} did not confirm it received the message` } as Failure,
    AUTH_REQUIRED: { class: "runtime_unavailable", retryable: false, message: `${name} requires sign-in` } as Failure,
    stop: {
      modeChanged: `${name} left its approval mode; Bosun stopped the turn and granted nothing further`,
      rulesChanged: `${name} stopped because a Bosun approval rule now applies; actions already taken cannot be undone`,
      unmediatedAction: `${name} reported an approved action changed, an action that asked complete without Bosun's approval, or a refused action still running when its turn's result arrived. It may already have taken effect, with others before it; this version is stopped on this writer.`,
      quarantined: `This ${name} version was stopped on this writer because it reported an action that did not match Bosun's answer to its request.`,
    },
  };
}

export { ManagedAcpUnavailable } from "./errors.ts";

/**
 * The one-time choices of a request's options, or an empty map when they do not make it answerable: every option has a
 * non-empty `optionId`, the IDs are distinct, and exactly one option is `allow_once` and exactly one `reject_once`.
 * Other kinds may be present; Bosun never selects or shows them.
 */
export function answerableChoices(options: unknown): Map<ApprovalChoice, string> {
  const none = new Map<ApprovalChoice, string>();
  if (!Array.isArray(options)) return none;
  const ids = new Set<string>();
  const allow: string[] = [];
  const reject: string[] = [];
  for (const value of options) {
    const option = object(value);
    if (typeof option.optionId !== "string" || !option.optionId || ids.has(option.optionId)) return none;
    ids.add(option.optionId);
    if (option.kind === "allow_once") allow.push(option.optionId);
    if (option.kind === "reject_once") reject.push(option.optionId);
  }
  return allow.length === 1 && reject.length === 1 ? new Map([["approve_once", allow[0]!], ["decline", reject[0]!]]) : none;
}

/** The tool call ID of an answerable request, or undefined when the request is not answerable. */
export function answerableTool(params: Json): string | undefined {
  const tool = object(params.toolCall).toolCallId;
  return typeof tool === "string" && tool && answerableChoices(params.options).size > 0 ? tool : undefined;
}

/** Only `deny` and `ask` rules restrict the runtime; an `allow` rule never grants a native request (§10.5 Rules). */
export function restrictiveRules(rules: readonly ApprovalPolicyRule[] | undefined): boolean {
  return !!rules?.some(rule => rule.effect === "deny" || rule.effect === "ask");
}

type Halt = "quarantine" | "drift" | "rules";

interface Row {
  item: string;
  kind: "command" | "file_change" | "tool_call";
  /** Edit targets that did not exist when the call was first reported. */
  absent: Set<string>;
  done: boolean;
}

interface Run {
  id: string;
  trigger: StartRunInput["trigger"];
  interrupted: boolean;
  /** Set synchronously when the prompt response line is dispatched, before later lines in the same read. */
  responded: boolean;
  /** Set until the runtime shows it received the prompt. */
  accepted?: (ok: boolean) => void;
  input: StartRunInput;
  tools: Map<string, Record<string, unknown>>;
  rows: Map<string, Row>;
  refused: Set<string>;
  /** The question tool calls first reported in this run: they have no row until it is finalised. */
  questions: Map<string, QuestionCall>;
  contextUsage?: { used: number; size: number };
  tokens?: { input: number; cachedInput: number; output: number; reasoning: number };
  /** The stop Bosun initiated in this turn, and the failure it ends with (none for a rules stop: `cancelled`). */
  halt?: { reason: Halt; failure?: Failure };
  safeStop?: ReturnType<typeof setTimeout>;
  traced: Set<string>;
  evidence?: DeliveryEvidence;
}

class ManagedAcpAdapter<GrantedEdit = unknown> implements RuntimeAdapter {
  readonly runtime: ManagedAcpDialect<GrantedEdit>["runtime"];
  readonly steerSemantics = "same_turn";
  readonly idleReleaseMs: number;
  private readonly timing: ManagedAcpTiming;
  private readonly text: ReturnType<typeof texts>;
  private readonly name: string;
  private peer!: Peer;
  private session: string | null = null;
  private version: string | null = null;
  private tripwire!: GrantIntegrity<GrantedEdit>;
  private readonly permissions: AcpPermissions<Run>;
  private run: Run | null = null;
  private starting = false;
  private closed = false;
  private halted: Halt | undefined;
  private breachedHere = false;
  private nearLimit = false;
  /** Native configuration as last reported. */
  private mode: string | undefined;
  private legacyModelState = false;
  private model: string | undefined;
  private effort: string | undefined;
  private configOptions: unknown;
  private readonly pinnedConfigs = new Map<string, string>();
  /** Bosun's own configuration calls in flight; their echoes are not unsolicited. */
  private configuring = 0;
  private modeWaiter: ((mode: string) => void) | undefined;
  private unsubscribe: (() => void) | undefined;
  private idleTraced = new Set<string>();
  /** The runtime's questions, for a dialect that has them. */
  private readonly questions: QuestionRelay<Run> | undefined;
  /** What the runtime's `elicitation/create` requests get, and the request and notification tiers that follow. */
  private readonly elicitation: "form" | "reject";
  private readonly tiers: ReturnType<typeof elicitationTiers>;
  /** Form elicitation was advertised to this process and its reported version is listed: questions are relayed. */
  private relaying = false;
  /** Processes launched: only the current one is heard, so a replaced one's end does not close the adapter. */
  private launched = 0;
  /** True while `session/load` is replaying prior session history; replayed chunks are ignored. */
  private loadingHistory = false;
  /**
   * Rows of finalised runs that were still running when their prompt returned, by tool call ID: a granted command can
   * complete after the prompt's result, and its late updates finish the row of the run it started in.
   */
  private readonly lateRows = new Map<string, Run>();
  /**
   * Calls whose row has finished, oldest first: in its run (added when the run is finalised), late, or closed
   * `interrupted` over the late-row cap. Their later updates are not recorded, until the call asks again and a new
   * request is admitted. At most `LATE_ROWS` are kept. A call that ran without asking has no request to clear its entry:
   * tool call IDs are unique per call, so the entry just ages out; if the CLI ever reused an ID, the new call's updates
   * would not be recorded until it does.
   */
  private readonly closedRows = new Set<string>();

  constructor(private readonly dialect: ManagedAcpDialect<GrantedEdit>, private readonly config: ManagedAcpAdapterConfig) {
    this.runtime = dialect.runtime;
    this.idleReleaseMs = config.idleReleaseMs ?? Math.min(dialect.idleReleaseMs, MANAGED_ACP_IDLE_RELEASE_MS);
    this.name = dialect.displayName;
    this.text = texts(dialect.displayName);
    this.timing = { ...MANAGED_ACP_TIMING, ...dialect.launch.close, ...config.timing };
    this.permissions = new AcpPermissions<Run>({
      server: dialect.runtime, displayName: dialect.displayName, notice: dialect.notices.permissionUnavailable.notice,
      runtimeGen: config.runtimeGen,
      // The session's working directory, as passed to `session/new` and `session/resume`: a command runs in it.
      cwd: config.cwd,
      // The bound action is the whole call as it would run: its diff and locations stay, status and output do not.
      actionInput: ({ status: _status, rawOutput: _output, ...tool }) => tool,
      isRecallCall: () => false,
      managedRules: () => this.grantRefusal(),
      choices: answerableChoices,
      // A call that came to name the question tool after its card was published gets no replacement card.
      bindable: call => this.bindable(call) && !this.questions?.isQuestionTool(call),
      display: (call, tool, id) => this.display(call, tool, id),
      answered: (tool, id, outcome, call, delivered) => {
        if (outcome !== "allow_once" && delivered) this.run?.refused.add(tool);
        this.tripwire.answered(tool, id, outcome, call, delivered);
      },
      mayGrant: (tool, id) => this.tripwire.mayGrant(tool, id),
      reply: (id, result) => this.peer.reply(id, result),
      record: (run, kind, status, data, item, ids) => this.record(run, kind, status, data, item, ids),
      emit: record => this.emit(record),
      newId: prefix => this.id(prefix),
      now: () => this.now(),
    });
    this.elicitation = descriptor(dialect.runtime)?.capabilities.elicitation === "form" && dialect.questions ? "form" : "reject";
    this.tiers = elicitationTiers(this.elicitation);
    this.questions = dialect.questions && new QuestionRelay<Run>(dialect.questions, {
      runtimeGen: config.runtimeGen,
      reply: (id, result) => this.peer.reply(id, result),
      reject: (id, code, message) => this.peer.reject(id, code, message),
      record: (run, kind, status, data, item, ids) => this.record(run, kind, status, data, item, ids),
      emit: record => this.emit(record),
      newId: prefix => this.id(prefix),
      now: () => this.now(),
      trace: (run, what) => this.trace(run, what),
    });
  }

  get isClosed() { return this.closed; }
  get runtimeGen() { return this.config.runtimeGen; }
  get nativeStateKey() { return this.config.nativeStateKey; }
  get nativeThreadId() { return this.session; }
  get activeRunId() { return this.run?.id ?? null; }
  get route() { return { provider: this.dialect.runtime, model: this.model ?? this.config.model ?? null, mode: "approval_required" as const }; }
  rolloverReason() { return this.nearLimit ? "session_size" as const : undefined; }

  async activeAccount() { return null; }

  async checkLimit() {
    return { account: null, quota: { state: "unknown" as const } };
  }

  // ── open ────────────────────────────────────────────────────────────────────

  async initialize() {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`${this.name} initialization timed out`);
        abort.abort(error);
        reject(error);
      }, this.timing.openMs);
    });
    void expired.catch(() => {});
    try {
      // The saved quarantine is read again before every process open.
      this.config.state.beforeOpen();
      await this.launch(abort.signal);
      // §10.5: form elicitation is advertised only when the version discovery read is listed.
      const advertise = this.elicitation === "form" && this.config.state.relaysQuestions(this.config.discoveredVersion);
      await Promise.race([this.openSession(advertise, abort.signal), expired]);
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async launch(signal: AbortSignal) {
    const launch = ++this.launched;
    this.peer = await openManagedAcpPeer(this.dialect, {
      binary: this.config.binary, env: this.config.env, cwd: this.config.cwd, signal,
      close: { termAfterMs: this.timing.termAfterMs, killAfterMs: this.timing.killAfterMs },
      ...(this.config.artifactEnv && { artifactEnv: this.config.artifactEnv }),
      ...(this.config.observeWire && { observeWire: this.config.observeWire }),
      ...(this.config.onProcessExit && {
        onProcessExit: info => { if (launch === this.launched) this.config.onProcessExit?.(info); },
      }),
      onMessage: message => { if (launch === this.launched) this.receive(message); },
      onExit: () => {
        if (launch !== this.launched) return;
        this.closed = true;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      },
      ...(this.config.log && { log: this.config.log }),
      ...(this.config.now && { now: this.config.now }),
    });
  }

  private async openSession(advertise: boolean, signal: AbortSignal): Promise<void> {
    const initialized = object(await this.peer.request("initialize", {
      protocolVersion: 1, clientCapabilities: advertise ? { elicitation: { form: {} } } : {},
      clientInfo: { name: "bosun", version: "0.1.0" },
    }));
    if (initialized.protocolVersion !== 1) throw new Error("Unsupported ACP version");
    // The version gate runs after initialize and before any session call.
    const rawVersion = this.dialect.versions.extractFromInit?.(initialized)
      ?? (typeof object(initialized.agentInfo).version === "string" ? object(initialized.agentInfo).version as string : null);
    this.version = rawVersion ?? (this.dialect.versions.acceptAny ? (this.config.discoveredVersion ?? null) : null);
    const gate = this.config.state.versionGate(this.version);
    if (this.config.discoveredVersion !== undefined && this.config.discoveredVersion !== this.version) this.config.state.forgetLogin();
    if (gate) throw this.dialect.unavailable(gate.failure);
    if (advertise && !this.config.state.relaysQuestions(this.version)) {
      // §10.5: a form advertised to a version that is not listed. Closed before any session call, opened again without.
      this.launched++;
      await this.peer.close();
      await this.launch(signal);
      return this.openSession(false, signal);
    }
    this.relaying = advertise;
    this.unsubscribe = this.config.state.quarantine.onQuarantine(version => {
      if (version === this.version) this.quarantined();
    });
    if (this.dialect.authenticate) {
      const methods = Array.isArray(initialized.authMethods) ? initialized.authMethods : [];
      const advertisedIds = methods
        .map(method => object(method).id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      const auth = this.dialect.authenticate;
      const chosen = auth.selectMethod
        ? auth.selectMethod(advertisedIds, this.config.env)
        : (auth.methodId && (advertisedIds.length === 0 || advertisedIds.includes(auth.methodId)) ? auth.methodId : undefined);
      if (chosen) {
        try {
          await this.peer.request("authenticate", { methodId: chosen });
        } catch (error) {
          if (this.dialect.authenticationRequired(error)) {
            this.config.state.forgetLogin();
            throw this.dialect.unavailable(this.text.AUTH_REQUIRED);
          }
          throw error;
        }
      }
    }
    const capabilities = object(initialized.agentCapabilities);
    const resumeMethod = this.dialect.resumeMethod ?? "session/resume";
    const canResume = resumeMethod === "session/load"
      ? capabilities.loadSession === true
      : Object.hasOwn(object(capabilities.sessionCapabilities), "resume");
    if (!canResume) throw new Error(`${this.name} cannot resume sessions`);
    this.tripwire = new GrantIntegrity({
      shapes: this.dialect.shapes, session: () => this.session, breach: breach => this.breach(breach),
      closeRequest: tool => this.permissions.cancelTool(tool, "reported_completed"),
    });
    const resume = this.config.resume;
    const params = { cwd: this.config.cwd, mcpServers: [] };
    let result: Json;
    try {
      if (resume && resumeMethod === "session/load") {
        this.loadingHistory = true;
        try {
          result = object(await this.peer.request("session/load", { ...params, sessionId: resume }));
        } finally {
          this.loadingHistory = false;
        }
      } else {
        result = object(await this.peer.request(resume ? "session/resume" : "session/new", { ...params, ...(resume && { sessionId: resume }) }));
      }
    } catch (error) {
      if (this.dialect.authenticationRequired(error)) {
        this.config.state.forgetLogin();
        throw this.dialect.unavailable(this.text.AUTH_REQUIRED);
      }
      if (resume && this.dialect.missingSession(error)) throw new NativeSessionMissing();
      throw error;
    }
    const session = resume ?? result.sessionId;
    if (typeof session !== "string" || !session) throw new Error(`Missing ${this.name} session ID`);
    this.session = session;
    this.legacyModelState = !configOption(result.configOptions, this.dialect.config.model) &&
      Array.isArray(object(result.models).availableModels);
    this.observeConfig(this.legacyModelState ? catalogOptions(result) : result.configOptions, resume ? "resume" : "new");
    const modes = object(result.modes);
    this.mode = typeof modes.currentModeId === "string" ? modes.currentModeId : currentValue(result.configOptions, this.dialect.config.mode);
    if (this.dialect.nativeMode !== undefined && (this.dialect.nativeModePin?.forceOnOpen || this.mode !== this.dialect.nativeMode)) {
      await this.pinMode();
    }
    if (this.dialect.pinConfigOptions) {
      for (const pin of this.dialect.pinConfigOptions) {
        const current = currentValue(result.configOptions, pin.configId);
        if (pin.forceOnOpen || current !== pin.value) {
          await this.pinConfigOption(pin.configId, pin.value);
        } else {
          this.pinnedConfigs.set(pin.configId, pin.value);
        }
      }
    }
    // A resume may reset the model and the effort, so both are set again on every open.
    const failure = await this.applySettings(this.config.model ?? null, null);
    if (failure) throw this.dialect.unavailable(failure);
    this.config.sink.nativeThread?.(session);
  }

  /** Pins the session to `dialect.nativeMode`, via `session/set_config_option` or legacy `session/set_mode`. */
  private async pinMode() {
    const native = this.dialect.nativeMode!;
    if (this.dialect.nativeModePin?.viaConfigOption) {
      await this.pinConfigOption(this.dialect.config.mode, native);
      this.mode = native;
      return;
    }
    const confirmed = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { this.modeWaiter = undefined; resolve(false); }, this.timing.modeConfirmMs);
      this.modeWaiter = mode => {
        if (mode !== native) return;
        clearTimeout(timer);
        this.modeWaiter = undefined;
        resolve(true);
      };
    });
    this.configuring++;
    try {
      const result = await this.peer.request("session/set_mode", { sessionId: this.session, modeId: native });
      if (result === null || typeof result !== "object" || Array.isArray(result)) throw new Error("invalid set_mode result");
      if (!await confirmed) throw new Error("no mode confirmation");
    } catch (error) {
      if (this.dialect.authenticationRequired(error)) throw this.dialect.unavailable(this.text.AUTH_REQUIRED);
      throw this.dialect.unavailable({ class: "permission_error", retryable: false, message: `${this.name} did not confirm its approval mode` });
    } finally {
      this.configuring--;
    }
    this.mode = native;
  }

  /** Pins one session config option via `session/set_config_option` and confirms the reported value when returned. */
  private async pinConfigOption(configId: string, value: string) {
    this.configuring++;
    try {
      const result = object(await this.peer.request("session/set_config_option", { sessionId: this.session, configId, value }));
      if (Array.isArray(result.configOptions)) {
        this.observeConfig(result.configOptions, "config");
        const actual = currentValue(result.configOptions, configId);
        if (actual !== undefined && actual !== value) throw new Error(`config ${configId} remained ${actual}`);
      }
      this.pinnedConfigs.set(configId, value);
    } catch (error) {
      if (this.dialect.authenticationRequired(error)) throw this.dialect.unavailable(this.text.AUTH_REQUIRED);
      throw this.dialect.unavailable({ class: "permission_error", retryable: false, message: `${this.name} did not confirm its approval mode` });
    } finally {
      this.configuring--;
    }
  }

  /**
   * Sets the model, then the effort, where they differ from what the CLI reports, and checks each result. A
   * failure here precedes submission: no prompt is sent.
   */
  private async applySettings(model: string | null, effort: string | null): Promise<Failure | undefined> {
    const ids = this.dialect.config;
    const set = async (configId: string, value: string, what: string) => {
      this.configuring++;
      try {
        const result = object(await this.peer.request("session/set_config_option", { sessionId: this.session, configId, value }));
        this.observeConfig(result.configOptions, "config");
        const option = configOption(result.configOptions, configId);
        if (!option || option.currentValue !== value) return this.configurationFailure(undefined, what);
        if (configId === ids.effort && !listedEfforts(result.configOptions, ids.effort)?.includes(value as never)) {
          return this.configurationFailure(undefined, what);
        }
      } catch (error) {
        if (error instanceof AcpRpcError) return this.configurationFailure(error, what);
        throw error;
      } finally {
        this.configuring--;
      }
    };
    if (model !== null && this.model !== model) {
      if (this.legacyModelState) {
        try {
          await this.peer.request("session/set_model", { sessionId: this.session, modelId: model });
          this.model = model;
        } catch (error) {
          if (error instanceof AcpRpcError) return this.configurationFailure(error, "model");
          throw error;
        }
      } else {
        const option = configOption(this.configOptions, ids.model);
        const failure = await set(typeof option?.id === "string" ? option.id : ids.model, model, "model");
        if (failure) return failure;
      }
    }
    if (effort !== null && this.effort !== effort) {
      // An effort only where the CLI lists that level for the current model.
      if (!listedEfforts(this.configOptions, ids.effort)?.includes(effort as never)) return this.configurationFailure(undefined, ids.effortLabel);
      const failure = await set(ids.effort, effort, ids.effortLabel);
      if (failure) return failure;
    }
  }

  /**
   * A configuration call (`session/set_mode`, `session/set_config_option`) failed or reported something else than was
   * requested: no prompt is sent, and the message is not delivered. Sign-in comes first.
   */
  private configurationFailure(error: unknown, what: string): Failure {
    if (this.dialect.authenticationRequired(error)) return this.text.AUTH_REQUIRED;
    return { class: "validation_error", retryable: false, message: `${this.name} rejected the ${what}` };
  }

  /** Records configuration a result or update reported; resume and new results also feed the catalog. */
  private observeConfig(configOptions: unknown, source: "new" | "resume" | "config" | "update") {
    if (!Array.isArray(configOptions)) return;
    this.configOptions = configOptions;
    const ids = this.dialect.config;
    const model = currentValue(configOptions, ids.model);
    const effort = currentValue(configOptions, ids.effort);
    const mode = currentValue(configOptions, ids.mode);
    if (model !== undefined) this.model = model;
    this.effort = effort;
    if (mode !== undefined) this.mode = mode;
    if (source !== "update" && this.version) this.config.state.catalog.observe(this.version, source, configOptions);
  }

  // ── turns ───────────────────────────────────────────────────────────────────

  private record(run: Run | null, kind: RecordBody["kind"], status: RecordBody["status"],
    data: RecordBody["data"], item = this.id("itm"), ids: Partial<RecordBody["native"]> = {}): RecordBody {
    return {
      item, kind, status, data, ...(run && { run: run.id }), ts: this.now(),
      native: { provider: this.dialect.runtime, thread: this.session!, ...ids },
    };
  }

  private now() { return (this.config.now ?? Date.now)(); }
  private id(prefix: string) { return (this.config.newId ?? defaultNewId)(prefix); }
  private emit(record: RecordBody, nativeEnd?: true) { this.config.sink.record(record, ...(nativeEnd ? [nativeEnd] as const : [])); }

  /** Why no permission may be granted now: rules, a stop, or a quarantine. */
  private grantRefusal(): Failure | undefined {
    if (this.halted === "quarantine" || this.run?.halt?.reason === "quarantine") return this.text.UNMEDIATED;
    if (this.halted === "drift" || this.run?.halt?.reason === "drift") return this.text.DRIFT;
    if (restrictiveRules(this.config.approvalRules?.()) || this.run?.halt?.reason === "rules") return this.text.RULES;
    const gate = this.version ? this.config.state.versionGate(this.version) : undefined;
    return gate?.failure;
  }

  /** Why a prompt may not start now, checked before and again after every await. */
  private startRefusal(input: StartRunInput): StartRunResult | undefined {
    if (this.closed) return { ok: false, code: "closed" };
    if (this.run || this.starting) return { ok: false, code: "busy" };
    const gate = this.config.state.versionGate(this.version);
    if (gate) return { ok: false, code: "runtime_error", failure: gate.failure };
    const pinnedDrifted = !!this.dialect.pinConfigOptions?.some(
      pin => pin.guardDrift && this.pinnedConfigs.has(pin.configId) && this.pinnedConfigs.get(pin.configId) !== pin.value,
    );
    if (this.halted === "drift" || (this.dialect.nativeMode !== undefined && this.mode !== this.dialect.nativeMode) || pinnedDrifted) {
      // A fresh confirmed default is needed: the next open pins it again.
      void this.close();
      return { ok: false, code: "closed" };
    }
    if (restrictiveRules(this.config.approvalRules?.())) return { ok: false, code: "runtime_error", failure: this.text.RULES };
    const profile = input.profileFailure?.();
    if (profile) return { ok: false, code: "runtime_error", failure: profile };
  }

  startRun(input: StartRunInput): Promise<StartRunResult> {
    return withDelivery(input, evidence => this.dispatchRun(input, evidence));
  }

  private async dispatchRun(input: StartRunInput, evidence?: DeliveryEvidence): Promise<StartRunResult> {
    const refused = this.startRefusal(input);
    if (refused) return refused;
    const { message } = input;
    const text = [input.recoveredContext, message.text, attachmentPaths(message)].filter(Boolean).join("\n");
    const prompt: object[] = [{ type: "text", text }];
    this.starting = true;
    try {
      for (const image of message.images ?? []) {
        const data = Buffer.from(await Bun.file(image.path).bytes()).toString("base64");
        prompt.push({ type: "image", mimeType: image.mime, data });
      }
      const settings = input.settings;
      const failure = await this.applySettings(settings?.model ?? this.config.model ?? null, settings?.effort ?? null);
      if (failure) return { ok: false, code: "runtime_error", failure };
    } catch {
      return { ok: false, code: "runtime_error", message: `Unable to prepare the ${this.name} turn` };
    } finally {
      this.starting = false;
    }
    const again = this.startRefusal(input);
    if (again) return again;
    // The final gate: only synchronous code lies between it and the request's write.
    const dispatch = transportGate(input, this.peer.pid);
    if (dispatch) return { ok: false, code: dispatch };
    const ack = Promise.withResolvers<boolean>();
    const run: Run = {
      id: input.run, trigger: input.trigger, interrupted: false, responded: false, accepted: ack.resolve, input,
      tools: new Map(), rows: new Map(), refused: new Set(), questions: new Map(), traced: new Set(),
      ...(evidence && { evidence }),
    };
    this.run = run;
    let written = false;
    // The end-of-window check reads the calls' statuses as they stood at the result line, in stream order: lines after it
    // in the same read are dispatched before the promise settles.
    const result = this.peer.request("session/prompt", { sessionId: this.session, prompt }, () => { written = true; },
      response => {
        run.responded = true;
        if (response.error === undefined) this.tripwire.windowResult();
      });
    if (evidence) evidence.written = written;
    if (!written) {
      // Nothing reached the runtime: the message stays queued.
      void result.catch(() => {});
      this.run = null;
      void this.close();
      return { ok: false, code: "closed" };
    }
    this.tripwire.windowStarted();
    const done = this.prompt(run, result);
    const timer = setTimeout(() => ack.resolve(false), this.timing.receiptMs);
    try {
      if (await ack.promise) return { ok: true, done };
      // The prompt was written but the runtime never showed it arrived: delivery is unknown, never replayed.
      if (this.run === run) await this.close();
      const { failure } = await done;
      // Refused before execution: the runtime's own answer says why, not that delivery is in doubt.
      return { ok: false, code: "runtime_error", failure: evidence?.rejected && failure ? failure : this.text.UNCONFIRMED };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The runtime showed it received the prompt: the message is delivered. */
  private confirm(run: Run) {
    const accepted = run.accepted;
    if (!accepted) return;
    delete run.accepted;
    if (run.evidence) run.evidence.receipt = true;
    const { message, delivery } = run.input;
    this.emit(this.record(run, "user_message", "completed", {
      text: message.text, from: message.from, origin: message.origin, delivery,
      attachments: message.attachments ?? [], refs: message.refs ?? [],
      ...(message.via ? { via: message.via } : {}),
    }, message.item));
    this.emit(this.runRecord(run, "running"));
    accepted(true);
  }

  private runRecord(run: Run, status: RecordBody["status"], extra: object = {}) {
    return this.record(run, "run", status, { trigger: run.trigger, ...extra }, run.id);
  }

  private async prompt(run: Run, request: Promise<unknown>): Promise<RunOutcome> {
    let status: RunOutcome["status"];
    let failure: Failure | undefined;
    // The window ended with the prompt's result, not an error, a cancel or the end of the process.
    let resulted = false;
    // The response to this exact request, a result or an error, is the runtime's own end of the turn.
    let native: true | undefined;
    try {
      const result = object(await request);
      native = run.evidence && true;
      if (typeof result.stopReason !== "string") throw new Error("Missing ACP stop reason");
      resulted = true;
      this.confirm(run);
      const end = stopOutcome(this.dialect.outcomes, result.stopReason, run.interrupted);
      if (!end.known) this.trace(run, `stop_reason ${logName(result.stopReason)}`);
      status = end.status;
      failure = end.failure;
      const counted = promptTokens(result.usage);
      if (counted) run.tokens = counted;
    } catch (error) {
      // An error answering the prompt follows submission: the runtime received the message. A carried first turn
      // (§8.1) is the exception, when nothing receipted it and the answer proves it was rejected before execution:
      // saying it was delivered would claim context the model never read.
      if (error instanceof AcpRpcError) {
        native = run.evidence && true;
        const { submission, requireNativeReceipt, resumes } = run.input;
        if (run.accepted && run.evidence && submission && requireNativeReceipt && !resumes &&
            (this.dialect.authenticationRequired(error) || rejectedBeforeExecution(error))) run.evidence.rejected = true;
        else this.confirm(run);
      }
      const mapped = promptError(this.dialect.outcomes, error, { unconfirmed: false });
      status = run.interrupted ? "interrupted" : "failed";
      if (mapped.kind === "cancelled") {
        status = run.interrupted ? "interrupted" : "cancelled";
      } else if (mapped.kind === "rpc") {
        failure = this.dialect.authenticationRequired(error) ? this.text.AUTH_REQUIRED : mapped.failure;
        if (this.dialect.authenticationRequired(error)) this.config.state.forgetLogin();
        if (mapped.unknownCode) this.trace(run, `error_code ${mapped.unknownCode}`);
      } else if (mapped.kind === "transport") {
        failure = mapped.failure;
      } else {
        failure = mapped.failure;
      }
    }
    // The open requests are answered first; then a window that ended with the prompt's result, without a cancel Bosun
    // initiated, is checked, and every refusal of this window leaves the check; only then is the halt read, so a breach
    // found at the end of the window fails the run.
    const unconfirmed = run.accepted !== undefined;
    // Open questions first (§10.5): a turn that ended on its own went on without an answer; otherwise the process or the
    // turn is gone.
    this.questions?.closeAll(resulted && !this.closed ? "skipped" : "runtime_restarted", !this.closed);
    this.questions?.flush();
    this.permissions.cancelAll(this.closed ? "runtime_restarted" : !unconfirmed && run.interrupted ? "interrupted" : "run_ended", !this.closed);
    this.tripwire.windowEnded(resulted && !this.closed && !run.interrupted && !run.halt);
    clearTimeout(run.safeStop);
    const halt = run.halt;
    if (halt?.failure) {
      status = "failed";
      failure = halt.failure;
    } else if (halt?.reason === "rules") {
      status = "cancelled";
      failure = undefined;
    }
    if (run.accepted) {
      run.accepted(false);
      this.run = null;
      return { run: run.id, status, ...(failure && { failure }), ...(native && { native }) };
    }
    if (status === "failed" && failure) this.emit(this.record(run, "error", "failed", { ...failure }));
    if (run.contextUsage || run.tokens) {
      this.emit(this.record(run, "usage", "completed", {
        model: this.model ?? null, ...run.tokens, ...(run.contextUsage && { context: run.contextUsage }),
      }));
    }
    this.emit(this.runRecord(run, status, { ...(failure ? { failure } : {}) }), native);
    for (const [tool, row] of run.rows) {
      if (row.done) {
        // Finished in its run: a repeated completion must not become a row of a later run.
        this.closeRow(tool);
        continue;
      }
      if (this.lateRows.has(tool) || this.lateRows.size < LATE_ROWS) {
        this.lateRows.set(tool, run);
        continue;
      }
      row.done = true;
      this.closeRow(tool);
      this.emit(this.record(run, ...this.rowBody(row, run.tools.get(tool) ?? {}, "interrupted"), row.item, { item: tool }));
    }
    this.questions?.present(run, {
      relaying: this.relaying,
      canPrompt: !this.halted && !run.halt && !restrictiveRules(this.config.approvalRules?.()) &&
        !this.config.state.versionGate(this.version),
    });
    // A question call's later reports go nowhere: its presentation is decided.
    for (const tool of run.questions.keys()) this.closeRow(tool);
    this.run = null;
    if (this.halted === "drift" || this.halted === "quarantine") void this.close();
    return { run: run.id, status, ...(failure ? { failure } : {}), ...(native && { native }) };
  }

  async steer(): Promise<CommandResult> {
    // ACP accepts one prompt at a time; the caller can leave the message in the queue.
    return { ok: false, code: "stale_run" };
  }

  async interrupt(input: InterruptInput): Promise<CommandResult> {
    const run = this.run;
    if (!run || run.id !== input.run) return { ok: false, code: "stale_run" };
    if (!run.interrupted) {
      run.interrupted = true;
      this.emit(this.record(run, "notice", "completed", { level: "info", code: "interrupt_requested", text: "Interrupt requested" }));
    }
    let sent = true;
    try {
      this.peer.notify("session/cancel", { sessionId: this.session });
    } catch {
      sent = false;
    }
    // After the cancel notification, every open question is answered `cancel`, then every open request `cancelled`.
    sent = (this.questions?.closeAll("skipped", !this.closed) ?? true) && sent;
    sent = this.permissions.cancelAll("interrupted", !this.closed) && sent;
    if (input.force) {
      await this.close();
      return { ok: true };
    }
    return sent ? { ok: true } : { ok: false, code: "runtime_error" };
  }

  /** A managed rule changed. A `deny` or `ask` rule that now applies stops the running turn and its grants. */
  rulesChanged(): void {
    if (!restrictiveRules(this.config.approvalRules?.())) return;
    this.stop("rules", undefined);
  }

  async close() {
    this.closed = true;
    // A process that is ending gets no reply: its open questions close as restarted.
    this.questions?.closeAll("runtime_restarted", false);
    this.questions?.flush();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.peer?.close();
  }

  // ── stops ───────────────────────────────────────────────────────────────────

  /**
   * Stops granting, cancels the native turn, answers every open request `cancelled` and ends the run with `failure`
   * (or `cancelled` without one). If the turn does not end in time, the process is closed.
   */
  private stop(reason: Halt, failure: Failure | undefined) {
    if (reason !== "rules") this.halted = reason;
    const run = this.run;
    if (run && !run.halt) run.halt = { reason, ...(failure && { failure }) };
    if (run || reason !== "rules") {
      try { this.peer.notify("session/cancel", { sessionId: this.session }); } catch { /* The process is gone. */ }
    }
    this.questions?.closeAll("skipped", !this.closed);
    this.permissions.cancelAll(reason === "drift" ? "mode_changed" : reason === "quarantine" ? "quarantined" : "rules_changed", !this.closed);
    const stop = reason === "drift" ? "modeChanged" : reason === "rules" ? "rulesChanged"
      : this.breachedHere ? "unmediatedAction" : "quarantined";
    this.emit(this.record(run, "notice", "completed", {
      level: "warning", code: this.dialect.notices[stop].notice, text: this.text.stop[stop],
    }));
    if (run) {
      clearTimeout(run.safeStop);
      run.safeStop = setTimeout(() => { if (this.run === run) void this.close(); }, this.timing.safeStopMs);
    } else if (reason !== "rules") {
      void this.close();
    }
  }

  /** ACP reported a granted call changed, a call that asked was reported complete without a grant, or a refused call was still reported running when its turn's result arrived, in this process. */
  private breach(breach: Breach) {
    this.config.log?.(`${this.dialect.logPrefix} tripwire breach thread=${logName(this.config.thread)} name=${logName(breach.name)} kind=${logName(breach.kind)} reason=${breach.reason}`);
    this.breachedHere = true;
    if (this.version) this.config.state.quarantine.quarantine(this.version, { name: breach.name, kind: breach.kind });
    else this.quarantined();
  }

  /** This writer quarantined this version, through this adapter or another. */
  private quarantined() {
    if (this.halted === "quarantine") return;
    this.stop("quarantine", this.breachedHere ? this.text.UNMEDIATED : this.text.QUARANTINED);
  }

  // ── runtime messages ────────────────────────────────────────────────────────

  private trace(run: Run | null, what: string) {
    const seen = run?.traced ?? this.idleTraced;
    if (seen.has(what)) return;
    seen.add(what);
    this.config.log?.(`${this.dialect.launch.logPrefix} unhandled ${what} thread=${logName(this.config.thread)}${run ? ` run=${logName(run.id)}` : ""}`);
  }

  private receive(message: Record<string, unknown>) {
    const { method, id } = message;
    const params = object(message.params);
    const run = this.run;
    if (method === "session/update") {
      const update = object(params.update);
      if (this.loadingHistory) {
        if (update.sessionUpdate === "current_mode_update" || update.sessionUpdate === "config_option_update") this.state(update);
        return;
      }
      const kind = update.sessionUpdate;
      const effectiveUpdate = (kind === "tool_call" || kind === "tool_call_update") && this.dialect.normalizeToolUpdate
        ? this.dialect.normalizeToolUpdate(update)
        : update;
      if (kind === "tool_call" || kind === "tool_call_update") {
        // Every tool update is checked first, in stdout order, including late ones.
        this.tripwire?.observe(params.sessionId, effectiveUpdate);
      }
      if (params.sessionId !== this.session) {
        this.trace(run, `foreign_session_update ${logName(kind)}`);
        return;
      }
      this.state(effectiveUpdate);
      const tool = kind === "tool_call" || kind === "tool_call_update" ? effectiveUpdate.toolCallId : undefined;
      if (typeof tool === "string" && !run) this.questions?.outside(tool, effectiveUpdate);
      if (typeof tool === "string" && this.closedRows.has(tool)) return;
      const late = typeof tool === "string" ? this.lateRows.get(tool) : undefined;
      if (late && late !== run) {
        this.lateToolCall(late, effectiveUpdate);
        return;
      }
      if (run) {
        if (["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "usage_update", "plan"].includes(String(kind))) {
          this.confirm(run);
        }
        this.update(run, effectiveUpdate);
      } else if (tier(this.dialect.sessionUpdates, kind) !== "consumed" && kind !== "tool_call" && kind !== "tool_call_update") {
        this.trace(run, `session_update_outside_turn ${logName(kind)}`);
      }
      return;
    }
    if (typeof id !== "number" && typeof id !== "string") {
      // Closes the card of the request it names; one that names a permission request leaves it open until the turn ends.
      if (this.elicitation === "form" && method === "$/cancel_request") this.questions?.cancelRequest(params.requestId);
      if (tier(this.tiers.notifications, method) !== "consumed") this.trace(run, `notification ${logName(method)}`);
      return;
    }
    if (method === "session/request_permission") {
      this.permissionRequest(run, id, params);
      return;
    }
    if (method === "elicitation/create" && this.elicitation === "form") {
      this.question(run, id, params);
      return;
    }
    if (typeof method === "string" && method.toLowerCase().includes("elicit")) {
      if (run && !run.interrupted && params.sessionId === this.session) {
        this.emit(this.record(run, "notice", "completed", {
          level: "warning", code: "native_secret_unsupported", text: `${this.name} requested unsupported input through ACP`,
        }));
      }
      this.peer.reject(id, -32601, "Elicitation is unsupported");
      return;
    }
    // fs/*, terminal/* and unknown methods. Parameter values may hold paths or file content: log keys only.
    const keys = Object.keys(params).slice(0, 16).map(logName).sort().join(",");
    this.trace(run, `request ${logName(method)}${tier(this.tiers.requests, method) ? "" : " (not in schema)"} keys=${keys || "-"}`);
    this.peer.reject(id, -32601, "Unsupported ACP request");
  }

  /** `elicitation/create` of a runtime whose forms become question cards. */
  private question(run: Run | null, id: RpcId, params: Json) {
    // As for a permission: a form read in the same chunk as the turn's result belongs to no run.
    const active = run && !run.responded ? run : null;
    const own = params.sessionId === this.session;
    if (!this.relaying) {
      if (active && !active.interrupted && own) this.questions!.notice(active, this.dialect.questions!.notices.unavailable, params.toolCallId as string);
      this.peer.reject(id, -32601, "Elicitation is unsupported");
      return;
    }
    if (active && own) this.confirm(active);
    this.questions!.form(active, id, params, { own, accepting: !!active && !active.interrupted && !active.halt && !this.grantRefusal() });
  }

  /**
   * A permission request. One that is not answerable, or that belongs to another session, is answered cancelled,
   * conveys nothing and is not tracked: the CLI may run any call without asking, so not tracking it gives nothing up.
   * Every answerable request is known to the grant check before it is answered, whatever its tool call ID looks like.
   * A second request for a call with an outstanding request or a live grant is answered cancelled without a card.
   */
  private permissionRequest(run: Run | null, id: RpcId, params: Json) {
    const active = run && !run.responded ? run : null;
    const ours = params.sessionId === this.session;
    const tool = ours ? answerableTool(params) : undefined;
    const unavailable = (text: string) => {
      if (!active || !ours) return;
      this.confirm(active);
      this.emit(this.record(active, "notice", "completed", {
        level: "warning", code: this.dialect.notices.permissionUnavailable.notice, text,
      }));
    };
    const cancel = (): boolean => {
      try {
        this.peer.reply(id, { outcome: { outcome: "cancelled" } });
        return true;
      } catch {
        return false;
      }
    };
    if (tool === undefined) {
      unavailable(`${this.name} did not provide a reviewable one-time permission request; it was answered cancelled`);
      cancel();
      return;
    }
    const rawToolCall = object(params.toolCall);
    const normalizedToolCall = this.dialect.normalizeToolUpdate ? this.dialect.normalizeToolUpdate(rawToolCall) : rawToolCall;
    const normalizedParams = normalizedToolCall === rawToolCall ? params : { ...params, toolCall: normalizedToolCall };
    const { toolCallId: _tool, ...fields } = normalizedToolCall;
    const merged = { ...active?.tools.get(tool), ...fields };
    if (this.tripwire.request(tool, id, merged) === "duplicate") {
      // The earlier request or grant stands, and so does the row its updates finish.
      unavailable(`${this.name} asked again for an action that already has an open request or approval; it was answered cancelled`);
      cancel();
      return;
    }
    // The call asks again, admitted: from now on it belongs to the window it asks in.
    this.lateRows.delete(tool);
    this.closedRows.delete(tool);
    const refusal = this.questions?.refusePermission(merged, params);
    if (refusal) {
      // The question tool, or metadata Bosun cannot show: never published, never granted, and tracked like any refusal.
      if (active) {
        this.confirm(active);
        if (refusal === "P1") this.questions!.notice(active, this.dialect.questions!.notices.unavailable, tool);
        else this.emit(this.record(active, "notice", "completed", {
          level: "warning", code: this.dialect.notices.permissionUnavailable.notice,
          text: `${this.name} sent metadata with a permission request that Bosun does not show; it was answered cancelled`,
        }));
      }
      const delivered = cancel();
      if (delivered) active?.refused.add(tool);
      this.tripwire.answered(tool, id, "cancelled", merged, delivered);
      return;
    }
    if (active && !active.interrupted && !active.halt) {
      this.confirm(active);
      this.permissions.request(active, id, normalizedParams);
      return;
    }
    // A late request, or one after a stop: answered without granting anything.
    this.tripwire.answered(tool, id, "cancelled", merged, cancel());
  }

  /** Mode and configuration updates, in and between turns. */
  private state(update: Json) {
    const kind = update.sessionUpdate;
    if (kind === "current_mode_update") {
      const mode = update.currentModeId;
      if (typeof mode !== "string") return;
      this.mode = mode;
      this.modeWaiter?.(mode);
      if (this.dialect.nativeMode !== undefined && mode !== this.dialect.nativeMode) this.drift();
      return;
    }
    if (kind !== "config_option_update") return;
    const before = { model: this.model, effort: this.effort };
    this.observeConfig(update.configOptions, "update");
    const mode = currentValue(update.configOptions, this.dialect.config.mode);
    if (mode !== undefined) this.modeWaiter?.(mode);
    if (this.dialect.nativeMode !== undefined && mode !== undefined && mode !== this.dialect.nativeMode) {
      this.drift();
      return;
    }
    if (this.dialect.pinConfigOptions) {
      for (const pin of this.dialect.pinConfigOptions) {
        const value = currentValue(update.configOptions, pin.configId);
        if (value !== undefined) {
          this.pinnedConfigs.set(pin.configId, value);
          if (pin.guardDrift && !this.configuring && value !== pin.value) {
            this.drift();
            return;
          }
        }
      }
    }
    if (!this.configuring && this.run && (before.model !== this.model || before.effort !== this.effort)) {
      // Re-applied before the next prompt.
      this.emit(this.record(this.run, "notice", "completed", {
        level: "info", code: this.dialect.notices.configChanged.notice,
        text: `${this.name} changed its model or ${this.dialect.config.effortLabel}; Bosun sets it again before the next message`,
      }));
    }
  }

  /** A mode change Bosun did not request. */
  private drift() {
    if (this.halted === "drift") return;
    this.stop("drift", this.text.DRIFT);
  }

  private update(run: Run, update: Json) {
    const kind = update.sessionUpdate;
    const known = tier(this.dialect.sessionUpdates, kind);
    if (known === undefined || known === "unhandled") {
      this.trace(run, `session_update ${logName(kind)}${known ? "" : " (not in schema)"}`);
      return;
    }
    switch (kind) {
      case "usage_update": {
        const { used, size } = update;
        if (typeof used === "number" && Number.isSafeInteger(used) && used >= 0 &&
            typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
          run.contextUsage = { used, size };
          this.nearLimit = nearContextLimit(used, size);
        }
        return;
      }
      case "tool_call":
      case "tool_call_update":
        this.toolCall(run, update);
        return;
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = object(update.content);
        const thought = kind === "agent_thought_chunk";
        if (tier(MESSAGE_CONTENT, content.type) !== "rendered" || content.type !== "text" || typeof content.text !== "string") {
          this.trace(run, `${thought ? "thought" : "message"}_content ${logName(content.type)}`);
          return;
        }
        const block = this.record(run, thought ? "reasoning" : "assistant_message", "completed",
          { text: content.text, ...(thought ? { summary: [] } : {}) });
        this.config.sink.frame({ kind: "delta", item: block.item, part: thought ? "reasoning" : "text", idx: 0, text: content.text });
        this.emit(block);
        return;
      }
      default:
        // Commands, titles, modes and configuration: tracked in `state` or not shown.
        return;
    }
  }

  // ── tool calls ──────────────────────────────────────────────────────────────

  private toolCall(run: Run, update: Json) {
    const tool = update.toolCallId;
    if (typeof tool !== "string") return;
    for (const entry of Array.isArray(update.content) ? update.content : []) {
      const type = object(entry).type;
      if (tier(this.dialect.toolContent, type) !== "rendered") this.trace(run, `tool_content ${logName(type)}`);
    }
    this.permissions.toolCall(run, tool, update);
    const call = run.tools.get(tool) ?? {};
    // A question call is never written as it goes; a row it had before it named the question tool takes no more updates.
    if (this.questions?.track(run, tool, call)) {
      run.rows.delete(tool);
      return;
    }
    this.row(run, tool, call);
  }

  /**
   * A late update of a call whose run was finalised while it ran: it updates that run's row. The run's recorded outcome
   * stays as it was.
   */
  private lateToolCall(run: Run, update: Json) {
    const tool = update.toolCallId as string;
    const { sessionUpdate: _kind, ...fields } = update;
    const call = { ...run.tools.get(tool), ...fields };
    run.tools.set(tool, call);
    this.row(run, tool, call);
    if (!run.rows.get(tool)?.done) return;
    this.lateRows.delete(tool);
    this.closeRow(tool);
  }

  /** The call's row is closed outside the running run: its later updates, a repeated completion included, go nowhere. */
  private closeRow(tool: string) {
    this.closedRows.delete(tool);
    this.closedRows.add(tool);
    if (this.closedRows.size > LATE_ROWS) this.closedRows.delete(this.closedRows.values().next().value!);
  }

  /** Every answerable request gets a card, unless the bound action is larger than a card can carry. */
  private bindable(call: Json): boolean {
    const { status: _status, rawOutput: _output, ...action } = call;
    return Buffer.byteLength(JSON.stringify(action) ?? "") <= this.dialect.shapes.cardActionBytes;
  }

  /**
   * A typed card for a known shape; a generic card, the bound call alone, for any other request. The request is
   * classified here, once per card published, and the grant of this card uses that classification.
   */
  private display(call: Json, tool: string, id: RpcId): Json {
    const { classify, canonicalPath, commandLine } = this.dialect.shapes;
    const { shape, edit } = classify(call, canonicalPath(this.config.cwd) ?? this.config.cwd);
    // The grant binds exactly the diff whose change the card shows, from the same classification.
    this.tripwire.published(tool, id, edit?.granted);
    const kind = shape?.kind;
    const input = object(call.rawInput);
    if (kind === "execute") {
      const shell = commandLine(input);
      // The call names no directory: it runs in the session's, which the bound action carries as `action.cwd`.
      return { actionKind: "command", ...(shell !== undefined && { command: approvalCommand({ shell }) }) };
    }
    if (kind === "edit") return edit ? { actionKind: "edit", changes: [edit.change] } : {};
    if (kind === "read") return { actionKind: "read" };
    return {};
  }

  /** The call's row: a command, a file change, or a tool call, written as it starts and again when it ends. */
  private row(run: Run, tool: string, call: Json) {
    let row = run.rows.get(tool);
    const kind = call.kind === "execute" ? "command" : call.kind === "edit" ? "file_change" : "tool_call";
    if (!row) {
      row = { item: this.id("itm"), kind, absent: new Set(), done: false };
      // An edit's targets that do not exist yet; the only evidence that a file was created.
      for (const effect of call.kind === "edit" ? this.dialect.shapes.editEffects(call.content) ?? [] : []) {
        if (!exists(effect.path)) row.absent.add(effect.path);
      }
      run.rows.set(tool, row);
    }
    if (row.done) return;
    const status = call.status;
    const terminal = status === "completed" || status === "failed";
    if (!terminal && row.kind === "file_change") return;
    const recordStatus: RecordBody["status"] = status === "completed" ? "completed"
      : status === "failed" ? (run.refused.has(tool) ? "declined" : "failed") : "running";
    if (terminal) row.done = true;
    this.emit(this.record(run, ...this.rowBody(row, call, recordStatus), row.item, { item: tool }));
  }

  private rowBody(row: Row, call: Json, status: RecordBody["status"]): [RecordBody["kind"], RecordBody["status"], RecordBody["data"]] {
    const input = object(call.rawInput);
    const name = typeof call.name === "string" ? call.name : "tool";
    if (row.kind === "command") {
      const shell = this.dialect.shapes.commandLine(input) ?? (typeof call.title === "string" ? call.title : "");
      return ["command", status, {
        command: { shell }, cwd: this.config.cwd, source: "agent", ...commandOutput(outputText(call)),
      }];
    }
    if (row.kind === "file_change") {
      const effects = this.dialect.shapes.editEffects(call.content) ?? [];
      const root = this.dialect.shapes.canonicalPath(this.config.cwd) ?? this.config.cwd;
      const update = effects.length > 0 && effects.every(effect => effect.oldText !== undefined);
      const created = effects.length > 0 && status === "completed" &&
        effects.every(effect => effect.oldText !== undefined || (row.absent.has(effect.path) && exists(effect.path)));
      if (update || created) {
        return ["file_change", status, { changes: effects.map(effect => ({
          path: approvalPath(effect.path, root),
          kind: effect.oldText === undefined ? "add" : "update",
          diff: hunk(effect.oldText ?? "", effect.newText),
        })) }];
      }
      // Without the prior text or evidence the file was new, what it replaced is unknown.
      return ["tool_call", status, {
        server: this.dialect.runtime, name: "edit (prior content unknown)",
        input: bounded({ tool: name, changes: effects.map(effect => ({ path: approvalPath(effect.path, root), newText: effect.newText })) }),
        output: null,
      }];
    }
    return ["tool_call", status, {
      server: this.dialect.runtime, name, input: bounded(call.rawInput ?? null), output: bounded(call.rawOutput ?? null),
    }];
  }

  async resolveApproval(input: VerifiedApproval): Promise<CommandResult> {
    const run = this.run;
    return this.permissions.resolve(run && !run.interrupted && !run.halt ? run : undefined, input);
  }

  /** A signed answer or decline of a question card. It is never a grant. */
  async answer(input: VerifiedAnswer): Promise<CommandResult> {
    return this.questions?.answer(input) ?? { ok: false, code: "stale_question" };
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function outputText(call: Json): string | undefined {
  if (typeof call.rawOutput === "string") return call.rawOutput;
  const parts = (Array.isArray(call.content) ? call.content : []).flatMap(entry => {
    const block = object(object(entry).content);
    return object(entry).type === "content" && block.type === "text" && typeof block.text === "string" ? [block.text] : [];
  });
  return parts.length ? parts.join("\n") : undefined;
}

function lines(prefix: string, text: string): string {
  if (!text) return "";
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body.split("\n").map(line => prefix + line).join("\n") + "\n";
}

function hunk(oldText: string, newText: string): string {
  return `@@\n${lines("-", oldText)}${lines("+", newText)}`;
}

/** A value kept in a record only while its JSON stays within 16 KiB. */
function bounded(value: unknown): unknown {
  const text = JSON.stringify(value) ?? "null";
  return Buffer.byteLength(text) <= 16 * 1024 ? value : { truncated: true, bytes: Buffer.byteLength(text) };
}

/** Opens a thread adapter of the dialect's runtime. */
export async function openManagedAcpAdapter<GrantedEdit = unknown>(
  dialect: ManagedAcpDialect<GrantedEdit>,
  config: ManagedAcpAdapterConfig,
): Promise<RuntimeAdapter> {
  if (restrictiveRules(config.approvalRules?.())) throw dialect.unavailable(texts(dialect.displayName).RULES);
  const adapter = new ManagedAcpAdapter(dialect, config);
  cancelPreviousPending(config.previousPending, config.runtimeGen, config.sink, config.now ?? Date.now);
  await adapter.initialize();
  return adapter;
}

export type { RpcId };
