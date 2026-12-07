import { isRecallTool } from "../../recall/tools.ts";
import { nearContextLimit } from "../session-failure.ts";
import { computeBind, sameBind } from "../bind.ts";
import {
  attachmentPaths, taskReferenceHint, cancelPreviousPending, defaultNewId, dispatchRefusal, provenanceHeader, NativeSessionMissing,
  type AdapterConfig, type ApprovalChoice, type CommandResult, type Failure,
  type InterruptInput, type RecordBody, type RunOutcome, type RuntimeAdapter,
  type SessionFailure, type StartRunInput, type StartRunResult, type VerifiedApproval,
} from "../types.ts";
import { httpFailure, retryAfter, usageLimit } from "../failures.ts";
import { DshRpcError, object, openPeer, type Peer, type RpcId } from "./peer.ts";
import {
  CLIENT_NOTIFICATIONS, CLIENT_REQUESTS, MESSAGE_CONTENT, PERMISSION_OPTIONS, SESSION_UPDATES, TOOL_CONTENT, UNKNOWN_STOP,
  errorEntry, logName, tier, turnEnd,
} from "./acp.ts";
import { taskGuidance } from "../task-guidance.ts";

import { TASK_MCP_NAME } from "../../subtasks/tools.ts";

export interface DshAdapterConfig extends AdapterConfig {
  developmentPorts?: boolean;
  binary?: string;
  env?: Record<string, string | undefined>;
  /** Local configuration patch paths. The mandatory privacy patch is appended last. */
  patches?: readonly string[];
  /** Daemon log for ACP names Bosun does not show. Lines carry method, kind and type names and counts only. */
  log?: (message: string) => void;
}

const permissionChoices = new Map<string, ApprovalChoice>(([
  ["allow_once", "approve_once"], ["reject_once", "decline"],
] as const).filter(([kind]) => tier(PERMISSION_OPTIONS, kind) === "selected"));

const unsupportedRules: Failure = {
  class: "permission_error", retryable: false, message: "This DSH runtime cannot enforce Bosun approval rules.",
};

interface PendingApproval {
  id: RpcId;
  record: RecordBody;
  tool: string;
  input: object;
  options: Map<ApprovalChoice, string>;
}

interface Run {
  id: string;
  trigger: StartRunInput["trigger"];
  interrupted: boolean;
  resumes?: string;
  accepted?: (ok: boolean) => void;
  account?: string;
  pendingMessage?: StartRunInput;
  sessionFailure?: SessionFailure;
  tools: Map<string, Record<string, unknown>>;
  contextUsage?: { used: number; size: number };
  /** Prompt text blocks and image count, to check a user_message_chunk echo. */
  sent: { text: string; images: number };
  plan?: { item: string; steps: { text: string; status: string }[] };
  compactions: Set<string>;
  /** Diagnostics already logged in this run, so each one appears once per run. */
  traced: Set<string>;
}

const PLAN_STATUS: Record<string, string> = { pending: "pending", in_progress: "running", completed: "completed" };

class DshAdapter implements RuntimeAdapter {
  readonly runtime = "dsh";
  readonly steerSemantics = "same_turn";
  private model: string | null = null;
  private nearLimit = false;
  private session: string | null = null;
  private peer!: Peer;
  private run: Run | null = null;
  private openingRun = false;
  private taskMcpEnabled = false;
  private pendingTaskGuidance: string | undefined;
  private closed = false;
  private pending = new Map<string, PendingApproval>();
  private stopReason: "cancelled" | "interrupted" | undefined;
  /** Diagnostics logged outside a run, once per adapter. */
  private idleTraced = new Set<string>();

  constructor(private readonly config: DshAdapterConfig) {}

  get portLaunch() { return this.closed ? undefined : this.peer?.portLaunch; }
  get isClosed() { return this.closed; }
  get runtimeGen() { return this.config.runtimeGen; }
  get nativeStateKey() { return this.config.nativeStateKey; }
  rolloverReason() { return this.nearLimit ? "session_size" as const : undefined; }
  get nativeThreadId() { return this.session; }
  get activeRunId() { return this.run?.id ?? null; }
  get route() { return { provider: "dsh", model: this.model, mode: "approval_required" as const }; }

  async activeAccount() { return await this.config.activeAccount?.() ?? null; }

  async checkLimit() {
    return { account: await this.activeAccount(), quota: { state: "unknown" as const } };
  }

  async initialize() {
    const launchAbort = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        const error = new Error("DSH initialization timed out");
        launchAbort.abort(error);
        reject(error);
      }, 15_000);
    });
    void expired.catch(() => {});
    try {
      this.peer = await openPeer({
        portGeneration: this.config.developmentPorts ? this.runtimeGen : undefined,
        binary: this.config.binary ?? "dsh", cwd: this.config.cwd,
        env: this.config.env ?? {},
        ...(this.config.artifactEnv && { artifactEnv: this.config.artifactEnv }),
        patches: this.config.patches ?? [],
        signal: launchAbort.signal,
        onMessage: message => this.receive(message),
        onExit: () => { this.closed = true; },
        ...(this.config.log && { log: this.config.log }),
        ...(this.config.now && { now: this.config.now }),
      });
      await Promise.race([this.openSession(), expired]);
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async openSession() {
    const initialized = object(await this.peer.request("initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "bosun", version: "0.1.0" },
    }));
    if (initialized.protocolVersion !== 1) throw new Error("Unsupported ACP version");
    const resume = this.config.resume;
    const capabilities = object(initialized.agentCapabilities);
    const http = this.config.taskMcp?.http;
    const mcpServers = [];
    const supportsHttp = object(capabilities.mcpCapabilities).http === true;
    const guidance = supportsHttp && http && taskGuidance();
    if (guidance) mcpServers.push({
      type: "http", name: TASK_MCP_NAME, url: http.url,
      headers: [{ name: "Authorization", value: http.headers.Authorization }],
    });
    this.taskMcpEnabled = !!guidance;
    this.pendingTaskGuidance = guidance ? "[Bosun daemon guidance]\n" + guidance : undefined;
    if (this.config.taskMcp?.resultSchema !== undefined && !this.taskMcpEnabled) {
      throw new Error("DSH cannot attach the structured task result tool");
    }
    const broker = this.config.secretMcp;
    if (supportsHttp && broker?.tools?.some(tool => "risk" in tool && tool.risk === "read")) mcpServers.push({
      type: "http", name: broker.name, url: broker.url,
      headers: [{ name: "Authorization", value: broker.headers.Authorization }],
    });
    const artifacts = this.config.artifactMcp;
    if (supportsHttp && artifacts) mcpServers.push({
      type: "http", name: artifacts.name, url: artifacts.url,
      headers: [{ name: "Authorization", value: artifacts.headers.Authorization }],
    });
    const params = { cwd: this.config.cwd, mcpServers };
    if (resume && !Object.hasOwn(object(capabilities.sessionCapabilities), "resume")) {
      throw new NativeSessionMissing();
    }
    const result = object(await this.peer.request(resume ? "session/resume" : "session/new", {
      ...params, ...(resume ? { sessionId: resume } : {}),
    }).catch(error => {
      if (resume && error instanceof DshRpcError && error.sessionFailure) throw new NativeSessionMissing(error.sessionFailure);
      if (resume && error instanceof DshRpcError && error.code === -32002) throw new NativeSessionMissing();
      throw error;
    }));
    const session = resume ?? result.sessionId;
    if (typeof session !== "string" || !session) throw new Error("Missing DSH session ID");
    const model = (Array.isArray(result.configOptions) ? result.configOptions : [])
      .map(object).find(option => option.category === "model" && option.type === "select");
    this.model = typeof model?.currentValue === "string" ? model.currentValue : null;
    if (this.config.model) {
      if (typeof model?.id !== "string") throw new Error("DSH does not advertise a model configuration option");
      if (model.currentValue !== this.config.model) {
        await this.peer.request("session/set_config_option", {
          sessionId: session, configId: model.id, value: this.config.model,
        }).catch(error => {
          if (resume && error instanceof DshRpcError && error.sessionFailure) throw new NativeSessionMissing(error.sessionFailure);
          throw error;
        });
      }
    }
    this.model = this.config.model ?? this.model;
    this.session = session;
    this.config.sink.nativeThread?.(session);
  }

  private record(run: Run, kind: RecordBody["kind"], status: RecordBody["status"],
    data: RecordBody["data"], item = this.id("itm"), ids: Partial<RecordBody["native"]> = {}): RecordBody {
    return {
      item, kind, status, data, run: run.id, ts: this.now(),
      native: { provider: "dsh", thread: this.session!, ...ids },
    };
  }

  private now() { return (this.config.now ?? Date.now)(); }
  private id(prefix: string) { return (this.config.newId ?? defaultNewId)(prefix); }
  private emit(record: RecordBody) { this.config.sink.record(record); }

  async startRun(input: StartRunInput): Promise<StartRunResult> {
    if (this.closed) return { ok: false, code: "closed" };
    if (this.config.approvalRules?.().length) return { ok: false, code: "runtime_error", failure: unsupportedRules };
    if (this.run || this.openingRun) return { ok: false, code: "busy" };
    const { message } = input;
    const provenance = input.resumes ? null : provenanceHeader(message, this.config.childThread ?? false);
    const references = taskReferenceHint(message, !!(this.config.childThread && this.taskMcpEnabled));
    const text = [input.recoveredContext, provenance, message.text, attachmentPaths(message), references].filter(Boolean).join("\n");
    const prompt: object[] = [{ type: "text", text }];
    if (this.pendingTaskGuidance) prompt.push({ type: "text", text: this.pendingTaskGuidance });
    this.openingRun = true;
    try {
      for (const image of message.images ?? []) {
        const data = Buffer.from(await Bun.file(image.path).bytes()).toString("base64");
        prompt.push({ type: "image", mimeType: image.mime, data });
      }
    } catch {
      return { ok: false, code: "runtime_error", message: "Unable to read DSH image input" };
    } finally {
      this.openingRun = false;
    }
    if (this.closed) return { ok: false, code: "closed" };
    const ack = Promise.withResolvers<boolean>();
    const account = this.config.activeAccount ? (await this.config.activeAccount()) ?? undefined : this.config.account;
    if (this.closed) return { ok: false, code: "closed" };
    if (this.config.approvalRules?.().length) return { ok: false, code: "runtime_error", failure: unsupportedRules };
    if (this.run || this.openingRun) return { ok: false, code: "busy" };
    const refusal = dispatchRefusal(input.canDispatch);
    if (refusal) return { ok: false, code: refusal };
    if (input.resumes && input.account !== account) return { ok: false, code: "runtime_error",
      failure: { class: "runtime_unavailable", retryable: false, message: "DSH account changed" } };
    const run: Run = {
      id: input.run, trigger: input.trigger, interrupted: false, tools: new Map(), compactions: new Set(), traced: new Set(),
      sent: { text: prompt.map(part => "text" in part ? String(part.text) : "").join("\n"), images: message.images?.length ?? 0 },
      ...(account && { account }), ...(input.resumes && { resumes: input.resumes }),
      ...((input.resumes || input.requireNativeReceipt) && { accepted: ack.resolve }),
      ...(!input.resumes && input.requireNativeReceipt && { pendingMessage: input }),
    };
    this.run = run;
    if (!run.accepted) this.recordUser(run, input);
    const done = this.prompt(run, prompt);
    if (!run.accepted && !input.resumes && !input.requireNativeReceipt) return { ok: true, done };
    const timer = setTimeout(() => ack.resolve(false), 30_000);
    try {
      if (await ack.promise) return { ok: true, done };
      if (this.run === run) await this.close();
      const outcome = await done;
      if (run.sessionFailure) return { ok: false, code: "runtime_error", sessionFailure: run.sessionFailure };
      return { ok: false, code: "runtime_error", failure: outcome.failure ?? {
        class: "transport_error", retryable: false, message: "DSH continue delivery could not be confirmed",
      } };
    } finally {
      clearTimeout(timer);
    }
  }

  private confirm(run: Run, guidanceReceived = true) {
    if (guidanceReceived) this.pendingTaskGuidance = undefined;
    const accepted = run.accepted;
    if (!accepted) return;
    delete run.accepted;
    if (run.pendingMessage) this.recordUser(run, run.pendingMessage);
    else this.emit(this.runRecord(run, "running"));
    accepted(true);
  }

  private recordUser(run: Run, { message, delivery }: StartRunInput) {
    this.emit(this.record(run, "user_message", "completed", {
      text: message.text, from: message.from, origin: message.origin, delivery,
      attachments: message.attachments ?? [], refs: message.refs ?? [],
      ...(message.via ? { via: message.via } : {}),
    }, message.item));
    this.emit(this.runRecord(run, "running"));
  }

  private runRecord(run: Run, status: RecordBody["status"], extra: object = {}) {
    return this.record(run, "run", status, {
      trigger: run.trigger, ...(run.resumes && { resumes: run.resumes }), ...extra,
    }, run.id);
  }

  private async prompt(run: Run, prompt: object[]): Promise<RunOutcome> {
    let status: RunOutcome["status"];
    let failure: RunOutcome["failure"];
    try {
      const result = object(await this.peer.request("session/prompt", { sessionId: this.session, prompt }));
      if (typeof result.stopReason !== "string") throw new Error("Missing ACP stop reason");
      this.confirm(run);
      const end = turnEnd(result.stopReason);
      if (!end) this.trace(run, `stop_reason ${logName(result.stopReason)}`);
      status = !end ? "failed" : end.status === "cancelled" ? (run.interrupted ? "interrupted" : "cancelled") : end.status;
      failure = !end ? UNKNOWN_STOP : end.status === "failed" ? end.failure : undefined;
    } catch (error) {
      status = this.stopReason ?? "failed";
      const entry = error instanceof DshRpcError ? errorEntry(error.code) : undefined;
      if (entry?.kind === "cancelled") {
        status = this.stopReason ?? (run.interrupted ? "interrupted" : "cancelled");
      } else if (error instanceof DshRpcError && entry?.kind !== "failure" && error.status === 429) {
        this.confirm(run, false);
        failure = usageLimit(run.account, undefined, retryAfter(error.retryAfter, error.receivedAt));
      } else if (error instanceof DshRpcError) {
        if (run.pendingMessage && run.accepted && error.sessionFailure) run.sessionFailure = error.sessionFailure;
        // A specific ACP code decides; a generic one defers to the provider's HTTP status in the error data.
        const http = entry?.kind === "failure" ? undefined : httpFailure(error.status);
        failure = http && (http.class !== "unknown" || !entry) ? http : entry!.failure;
        if (!entry) this.trace(run, `error_code ${typeof error.code === "number" ? error.code : "<invalid>"}`);
        if (run.accepted && !["validation_error", "permission_error"].includes(failure.class)) {
          failure = { class: "transport_error", retryable: false, message: "DSH continue delivery could not be confirmed" };
        }
      } else {
        failure = { class: "transport_error", retryable: true, message: "DSH connection failed" };
      }
    } finally {
      this.config.taskMcp?.turnEnded?.(run.id);
    }
    if (status === "failed" && failure && failure.class !== "usage_limit" && !run.accepted) {
      this.emit(this.record(run, "error", "failed", { ...failure }));
    }
    if (run.accepted) {
      run.accepted(false);
      this.run = null;
      return { run: run.id, status, ...(failure && { failure }) };
    }
    this.cancelApprovals(this.closed ? "runtime_restarted" : run.interrupted ? "interrupted" : "run_ended");
    if (run.plan) this.emit(this.record(run, "plan", status, { steps: run.plan.steps }, run.plan.item));
    if (run.contextUsage) {
      this.emit(this.record(run, "usage", "completed", {
        model: this.model, context: run.contextUsage,
      }));
    }
    this.emit(this.runRecord(run, status, { ...(failure ? { failure } : {}), forced: this.stopReason === "interrupted" }));
    this.run = null;
    return { run: run.id, status, ...(failure ? { failure } : {}) };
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
      this.emit(this.record(run, "notice", "completed", {
        level: "info", code: "interrupt_requested", text: "Interrupt requested",
      }));
    }
    let sent = true;
    try {
      this.peer.notify("session/cancel", { sessionId: this.session });
    } catch {
      sent = false;
    }
    sent = this.cancelApprovals("interrupted") && sent;
    if (input.force) {
      this.stopReason = "interrupted";
      this.closed = true;
      await this.peer.close();
      return { ok: true };
    }
    return sent ? { ok: true } : { ok: false, code: "runtime_error" };
  }

  private cancelApprovals(reason: string): boolean {
    let sent = true;
    for (const [request, pending] of this.pending) {
      if (!this.closed) {
        try {
          this.peer.reply(pending.id, { outcome: { outcome: "cancelled" } });
        } catch {
          sent = false;
        }
      }
      this.finishPending(request, pending, "cancelled", { reason });
    }
    return sent;
  }

  async close() {
    this.closed = true;
    this.stopReason ??= "cancelled";
    await this.peer.close();
  }

  /** Logs a name Bosun receives but does not show, once per run (or once per adapter between runs). */
  private trace(run: Run | null, what: string) {
    const seen = run?.traced ?? this.idleTraced;
    if (seen.has(what)) return;
    seen.add(what);
    this.config.log?.(`dsh acp unhandled ${what} thread=${logName(this.config.thread)}${run ? ` run=${logName(run.id)}` : ""}`);
  }

  private receive(message: Record<string, unknown>) {
    const { method, id } = message;
    const params = object(message.params);
    const run = this.run;
    if (method === "session/update") {
      const update = object(params.update);
      if (run && params.sessionId === this.session) {
        if (["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(String(update.sessionUpdate))) this.confirm(run);
        this.update(run, update);
      } else if (tier(SESSION_UPDATES, update.sessionUpdate) !== "consumed") {
        // Between turns only state the adapter does not show may arrive; anything else is late output.
        this.trace(run, `session_update_outside_turn ${logName(update.sessionUpdate)}`);
      }
      return;
    }
    if (typeof id !== "number" && typeof id !== "string") {
      if (tier(CLIENT_NOTIFICATIONS, method) !== "consumed") this.trace(run, `notification ${logName(method)}`);
      return;
    }
    if (run && !run.interrupted && params.sessionId === this.session) {
      if (method === "session/request_permission") {
        this.confirm(run);
        this.permission(run, id, params);
        return;
      }
    }
    if (typeof method === "string" && method.toLowerCase().includes("elicit")) {
      // The installed DSH bridge advertises no elicitation contract. Do not
      // inspect, persist, or ask the user to fill a potentially secret field.
      if (run && !run.interrupted && (params.sessionId === this.session || params.sessionId === undefined)) {
        this.emit(this.record(run, "notice", "completed", {
          level: "warning", code: "native_secret_unsupported", text: "DSH requested unsupported input through ACP",
        }));
      }
      this.peer.reject(id, -32601, "Elicitation is unsupported");
      return;
    }
    if (method === "session/request_permission") {
      this.peer.reply(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    // fs/*, terminal/* and unknown methods. Parameter values may hold paths or file content: log keys only.
    const keys = Object.keys(params).slice(0, 16).map(logName).sort().join(",");
    this.trace(run, `request ${logName(method)}${tier(CLIENT_REQUESTS, method) ? "" : " (not in schema)"} keys=${keys || "-"}`);
    this.peer.reject(id, -32601, "Unsupported ACP request");
  }

  private update(run: Run, update: Record<string, unknown>) {
    const kind = update.sessionUpdate;
    if (tier(SESSION_UPDATES, kind) === undefined || tier(SESSION_UPDATES, kind) === "unhandled") {
      this.trace(run, `session_update ${logName(kind)}${tier(SESSION_UPDATES, kind) ? "" : " (not in schema)"}`);
      return;
    }
    switch (kind as keyof typeof SESSION_UPDATES) {
      case "usage_update": {
        const { used, size } = update;
        // ACP reports context occupancy, which may decrease after compaction.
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
        const text = this.messageText(run, content, thought ? "thought_content" : "message_content");
        if (text === undefined) return;
        const block = this.record(run, thought ? "reasoning" : "assistant_message", "completed",
          { text, ...(thought ? { summary: [] } : {}) });
        this.config.sink.frame({ kind: "delta", item: block.item, part: thought ? "reasoning" : "text", idx: 0, text });
        this.emit(block);
        return;
      }
      case "user_message_chunk": {
        // The prompt is already recorded as the user_message; an echo that differs from it is traced.
        const content = object(update.content);
        const echoed = content.type === "text" ? typeof content.text === "string" && run.sent.text.includes(content.text)
          : content.type === "image" && run.sent.images > 0;
        if (!echoed) this.trace(run, `user_echo_mismatch ${logName(content.type)}`);
        return;
      }
      case "plan": {
        const steps = (Array.isArray(update.entries) ? update.entries : []).map(object)
          .filter(entry => typeof entry.content === "string")
          .map(entry => ({ text: entry.content as string, status: PLAN_STATUS[String(entry.status)] ?? "pending" }));
        run.plan = { item: run.plan?.item ?? this.id("itm"), steps };
        this.emit(this.record(run, "plan", "running", { steps }, run.plan.item));
        return;
      }
      case "compaction_update": {
        const compaction = update.compactionId;
        if (update.status !== "completed" || typeof compaction !== "string" || run.compactions.has(compaction)) return;
        run.compactions.add(compaction);
        this.emit(this.record(run, "compaction", "completed", {}));
        return;
      }
      case "available_commands_update":
      case "session_info_update":
        return;
    }
  }

  /** Text of a message or thought chunk, or undefined after tracing a content type Bosun cannot show. */
  private messageText(run: Run, content: Record<string, unknown>, where: string): string | undefined {
    if (tier(MESSAGE_CONTENT, content.type) === "rendered") {
      if (content.type === "text" && typeof content.text === "string") return content.text;
      if (content.type === "resource_link" && typeof content.uri === "string" && typeof content.name === "string") {
        const label = typeof content.title === "string" && content.title ? content.title : content.name;
        const uri = content.uri.replace(/[\s<>]/g, encodeURIComponent);
        return `[${label.replace(/[[\]\\]/g, "\\$&")}](<${uri}>)`;
      }
    }
    this.trace(run, `${where} ${logName(content.type)}${tier(MESSAGE_CONTENT, content.type) ? "" : " (not in schema)"}`);
  }

  private toolCall(run: Run, update: Record<string, unknown>) {
    const tool = update.toolCallId;
    if (typeof tool !== "string") return;
    for (const entry of Array.isArray(update.content) ? update.content : []) {
      // No DSH tool output is shown yet, so every content type is traced.
      const type = object(entry).type;
      const known: string | undefined = tier(TOOL_CONTENT, type);
      if (known !== "rendered") this.trace(run, `tool_content ${logName(type)}${known ? "" : " (not in schema)"}`);
    }
    const { sessionUpdate, ...fields } = update;
    const invocation = { ...run.tools.get(tool), ...fields };
    if (this.isRecallCall(invocation)) {
      delete invocation.rawInput;
      delete invocation.rawOutput;
      delete invocation.content;
    }
    run.tools.set(tool, invocation);
    for (const [request, pending] of [...this.pending]) {
      if (pending.tool !== tool) continue;
      const tuple = this.approvalTuple(run, request, pending);
      if (sameBind(String(pending.record.data.bind), computeBind(tuple))) continue;
      this.finishPending(request, pending, "cancelled", { reason: "action_changed" });
      this.publishPermission(run, pending.id, tool, pending.input, pending.options);
    }
  }

  private isRecallCall(fields: Record<string, unknown>): boolean {
    const name = this.config.secretMcp?.name;
    if (!name) return false;
    const prefix = `mcp__${name}__`;
    return [fields.name, fields.toolName, fields.title].some(value =>
      typeof value === "string" && ((value.startsWith(prefix) && isRecallTool(value.slice(prefix.length))) ||
        (fields.mcpServer === name && isRecallTool(value))));
  }

  private permission(run: Run, id: RpcId, params: Record<string, unknown>) {
    if (this.config.approvalRules?.().length) {
      this.peer.reply(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const { toolCallId: tool, ...input } = object(params.toolCall);
    if (typeof tool === "string" && this.isRecallCall({ ...run.tools.get(tool), ...input })) {
      // ACP does not authenticate native approval labels as broker registrations.
      this.peer.reply(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const options = new Map<ApprovalChoice, string>();
    for (const value of Array.isArray(params.options) ? params.options : []) {
      const option = object(value);
      const choice = typeof option.kind === "string" ? permissionChoices.get(option.kind) : undefined;
      if (choice && typeof option.optionId === "string" && (!options.has(choice) || option.kind === "reject_once")) {
        options.set(choice, option.optionId);
      }
    }
    if (typeof tool !== "string" || (!run.tools.has(tool) && input.rawInput == null) || options.size === 0) {
      this.emit(this.record(run, "notice", "completed", {
        level: "warning", code: "dsh_permission_unavailable", text: "DSH did not provide a reviewable one-time permission request",
      }));
      this.peer.reply(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    run.tools.set(tool, { ...run.tools.get(tool), ...input });
    this.publishPermission(run, id, tool, input, options);
  }

  private publishPermission(run: Run, id: RpcId, tool: string, input: object, options: Map<ApprovalChoice, string>) {
    const request = this.id("apr");
    const record = this.record(run, "approval_request", "waiting", { request }, this.id("itm"), { item: tool, requestId: id });
    const pending: PendingApproval = { id, tool, input, options, record };
    const bind = this.approvalTuple(run, request, pending);
    record.data = { ...bind, bind: computeBind(bind) };
    this.pending.set(request, pending);
    this.emit(record);
  }

  private approvalTuple(run: Run, request: string, pending: PendingApproval) {
    const { status, content, rawOutput, ...tool } = { ...pending.input, ...run.tools.get(pending.tool) };
    const choices = [...pending.options.keys(), "cancel" as const];
    const scope = ["once"];
    return {
      request, type: "tool" as const, choices, scope, native: pending.record.native, runtimeGen: this.runtimeGen,
      action: { server: "dsh", name: tool.title ?? tool.kind ?? "DSH tool", input: tool },
    };
  }

  async resolveApproval(input: VerifiedApproval): Promise<CommandResult> {
    if (this.config.approvalRules?.().length &&
        (input.decision === "approve_once" || input.decision === "approve_session")) {
      return { ok: false, code: "runtime_error", failure: unsupportedRules };
    }
    const pending = this.pending.get(input.request);
    if (!this.run || this.run.interrupted || !pending) return { ok: false, code: "unknown_request" };
    const tuple = this.approvalTuple(this.run, input.request, pending);
    if (!sameBind(input.bind, computeBind(tuple))) return { ok: false, code: "bind_mismatch" };
    if (!tuple.choices.includes(input.decision)) return { ok: false, code: "choice_not_offered" };
    if (input.scope !== "once") return { ok: false, code: "scope_not_offered" };
    const cancelled = input.decision === "cancel";
    try {
      this.peer.reply(pending.id, { outcome: cancelled ? { outcome: "cancelled" } :
        { outcome: "selected", optionId: pending.options.get(input.decision) } });
    } catch {
      return { ok: false, code: "runtime_error" };
    }
    this.finishPending(input.request, pending, cancelled ? "cancelled" : input.decision === "decline" ? "declined" : "completed",
      { resolution: { decision: input.decision, by: input.by, at: this.now() } });
    return { ok: true };
  }

  async answer(): Promise<CommandResult> {
    return { ok: false, code: "stale_question" };
  }

  private finishPending(request: string, pending: PendingApproval, status: RecordBody["status"], data: object) {
    this.pending.delete(request);
    this.emit({ ...pending.record, status, ts: this.now(), data: { ...pending.record.data, ...data } });
  }
}

export async function openDshAdapter(config: DshAdapterConfig): Promise<RuntimeAdapter> {
  if (config.approvalRules?.().length) throw new Error(unsupportedRules.message);
  const adapter = new DshAdapter(config);
  cancelPreviousPending(config.previousPending, config.runtimeGen, config.sink, config.now ?? Date.now);
  await adapter.initialize();
  return adapter;
}
