// Native OpenCode HTTP/SSE adapter (`opencode serve`) implementing Bosun's RuntimeAdapter contract.
// Keeps permissions session-scoped (`action: "*", resource: "*", effect: "ask"`), routes every
// `permission.asked` event through Bosun's signed approval cards, streams text/reasoning/tool SSE
// events, and supports interrupt, model switching, and session resume.
import { resolve } from "node:path";
import type { Env } from "../../config.ts";
import { approvalCommand, approvalPath } from "../approval-display.ts";
import { computeBind, sameBind } from "../bind.ts";
import { commandOutput } from "../codex/records.ts";
import { usageLimit } from "../failures.ts";
import { restrictiveRules } from "../managed-acp/adapter.ts";
import {
  attachmentPaths, cancelPreviousPending, defaultNewId, NativeSessionMissing, transportGate, withDelivery,
  type AdapterConfig, type CommandResult, type DeliveryEvidence, type Failure, type InterruptInput,
  type RecordBody, type RunOutcome, type RuntimeAdapter, type StartRunInput, type StartRunResult, type VerifiedApproval,
} from "../types.ts";
import {
  OpenCodeHttpError, OpenCodeServerClient, type OpenCodePermissionRule, type OpenCodeSseEvent,
} from "./server.ts";

type Json = Record<string, unknown>;

export interface OpenCodeAdapterConfig extends AdapterConfig {
  binary?: string;
  env?: Env;
  timing?: { openMs?: number; termAfterMs?: number; killAfterMs?: number };
  log?: (message: string) => void;
}

const RULES_FAILURE: Failure = {
  class: "permission_error", retryable: false, message: "OpenCode cannot enforce Bosun approval rules",
};

const ASK_ALL_PERMISSIONS: readonly OpenCodePermissionRule[] = [
  { action: "*", resource: "*", effect: "ask" },
];

interface PendingApproval {
  nativeId: string;
  record: RecordBody;
  tuple: Parameters<typeof computeBind>[0];
  toolCallId?: string;
}

interface ToolRow {
  item: string;
  kind: "command" | "file_change" | "tool_call";
  name: string;
  input: unknown;
  done: boolean;
}

interface Run {
  id: string;
  trigger: StartRunInput["trigger"];
  input: StartRunInput;
  confirmed: boolean;
  interrupted: boolean;
  settled: { promise: Promise<RunOutcome>; resolve: (outcome: RunOutcome) => void };
  textItems: Map<string, { item: string; text: string }>;
  thoughtItems: Map<string, { item: string; text: string }>;
  tools: Map<string, ToolRow>;
  refused: Set<string>;
  usage?: { input: number; cachedInput: number; output: number; reasoning: number };
  evidence?: DeliveryEvidence;
}

const isObj = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

function extractToolText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (isObj(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function splitOpenCodeModel(model: string): { providerID: string; id: string } | null {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  return { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
}

function classifyOpenCodeError(error: unknown): Failure {
  const obj = isObj(error) ? error : {};
  const type = typeof obj.type === "string" ? obj.type : "";
  const message = typeof obj.message === "string" && obj.message.trim()
    ? obj.message.trim()
    : "OpenCode turn failed";
  if (type === "provider.auth" || type === "provider.authentication") {
    return { class: "runtime_unavailable", retryable: false, message };
  }
  if (type === "provider.rate-limit" || type === "provider.quota" || type.endsWith("-limit")) {
    return { ...usageLimit(undefined, undefined, null, type === "provider.rate-limit"), message };
  }
  if (type === "provider.transport" || type === "provider.timeout") {
    return { class: "transport_error", retryable: true, message };
  }
  return { class: "provider_error", retryable: false, message };
}

function isCommandTool(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "shell" || lower === "bash" || lower === "run_command" || lower === "execute";
}

function isEditTool(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "edit" || lower === "write" || lower === "apply_patch" || lower === "patch";
}

function extractCommandLine(input: unknown): string | undefined {
  if (!isObj(input)) return undefined;
  for (const key of ["command", "cmd", "script"]) {
    if (typeof input[key] === "string" && input[key].trim()) return input[key] as string;
  }
  return undefined;
}

function extractFilePath(input: unknown): string | undefined {
  if (!isObj(input)) return undefined;
  for (const key of ["path", "filePath", "file_path", "file"]) {
    if (typeof input[key] === "string" && input[key].trim()) return input[key] as string;
  }
  return undefined;
}

class OpenCodeAdapter implements RuntimeAdapter {
  readonly runtime = "opencode";
  readonly steerSemantics = "same_turn";
  readonly idleReleaseMs = 10 * 60_000;
  private server!: OpenCodeServerClient;
  private session: string | null = null;
  private model: string | null = null;
  private closed = false;
  private starting = false;
  private run: Run | null = null;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly nativeToRequest = new Map<string, string>();

  constructor(private readonly config: OpenCodeAdapterConfig) {}

  get isClosed() { return this.closed; }
  get runtimeGen() { return this.config.runtimeGen; }
  get nativeStateKey() { return this.config.nativeStateKey; }
  get nativeThreadId() { return this.session; }
  get activeRunId() { return this.run?.id ?? null; }
  get route() { return { provider: "opencode", model: this.model ?? this.config.model ?? null, mode: "approval_required" as const }; }

  async activeAccount() { return null; }
  async checkLimit() { return { account: null, quota: { state: "unknown" as const } }; }

  async initialize(): Promise<void> {
    if (restrictiveRules(this.config.approvalRules?.())) throw new Error(RULES_FAILURE.message);
    const openMs = this.config.timing?.openMs ?? 30_000;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("OpenCode initialization timed out")), openMs);
    try {
      this.server = await OpenCodeServerClient.open({
        binary: this.config.binary ?? "opencode",
        cwd: this.config.cwd,
        env: this.config.env ?? process.env,
        signal: abort.signal,
        ...(this.config.timing?.termAfterMs && { termAfterMs: this.config.timing.termAfterMs }),
        ...(this.config.timing?.killAfterMs && { killAfterMs: this.config.timing.killAfterMs }),
        ...(this.config.log && { log: this.config.log }),
        onExit: () => this.onServerExit(),
      });
      await this.server.info(abort.signal);
      await this.server.subscribeEvents(
        event => this.onEvent(event),
        () => this.onStreamEnd(),
        abort.signal,
      );

      if (this.config.resume) {
        try {
          const existing = await this.server.getSession(this.config.resume, abort.signal);
          const data = isObj(existing.data) ? existing.data : existing;
          const id = typeof data.id === "string" && data.id ? data.id : this.config.resume;
          this.session = id;
        } catch (error) {
          if (error instanceof OpenCodeHttpError && error.status === 404) throw new NativeSessionMissing();
          throw error;
        }
        // Keep resumed sessions in Bosun's approval-required posture and clear stale pending prompts.
        await this.server.updateSession(this.session, { permissions: ASK_ALL_PERMISSIONS }, abort.signal).catch(() => {});
        const pending = await this.server.listPermissions(this.session, abort.signal).catch(() => ({ data: [] }));
        for (const item of Array.isArray(pending.data) ? pending.data : []) {
          if (isObj(item) && typeof item.id === "string") {
            await this.server.replyPermission(this.session, item.id, "reject", abort.signal).catch(() => {});
          }
        }
      } else {
        const created = await this.server.createSession(this.config.cwd, ASK_ALL_PERMISSIONS, abort.signal);
        const data = isObj(created.data) ? created.data : created;
        const id = typeof data.id === "string" && data.id ? data.id : null;
        if (!id) throw new Error("Missing OpenCode session ID");
        this.session = id;
      }

      if (this.config.model) {
        await this.applyModel(this.config.model, abort.signal);
      }
      this.config.sink.nativeThread?.(this.session);
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async applyModel(model: string, signal?: AbortSignal): Promise<void> {
    if (this.model === model) return;
    const parsed = splitOpenCodeModel(model);
    if (!parsed) throw new Error(`Invalid OpenCode model id: ${model}`);
    await this.server.switchModel(this.session!, parsed.providerID, parsed.id, undefined, signal);
    this.model = model;
  }

  startRun(input: StartRunInput): Promise<StartRunResult> {
    return withDelivery(input, evidence => this.dispatchRun(input, evidence));
  }

  private async dispatchRun(input: StartRunInput, evidence?: DeliveryEvidence): Promise<StartRunResult> {
    if (this.closed) return { ok: false, code: "closed" };
    if (this.run || this.starting) return { ok: false, code: "busy" };
    if (restrictiveRules(this.config.approvalRules?.())) return { ok: false, code: "runtime_error", failure: RULES_FAILURE };
    const profileFailure = input.profileFailure?.();
    if (profileFailure) return { ok: false, code: "runtime_error", failure: profileFailure };

    const { message } = input;
    const text = [input.recoveredContext, message.text, attachmentPaths(message)].filter(Boolean).join("\n");
    const attachments: object[] = [];
    this.starting = true;
    try {
      for (const image of message.images ?? []) {
        const bytes = Buffer.from(await Bun.file(image.path).bytes()).toString("base64");
        attachments.push({ type: "file", mime: image.mime, url: `data:${image.mime};base64,${bytes}` });
      }
      const nextModel = input.settings?.model ?? this.config.model ?? null;
      if (nextModel) await this.applyModel(nextModel);
    } catch (error) {
      return {
        ok: false,
        code: "runtime_error",
        failure: { class: "validation_error", retryable: false, message: error instanceof Error ? error.message : String(error) },
      };
    } finally {
      this.starting = false;
    }

    if (this.closed) return { ok: false, code: "closed" };
    if (restrictiveRules(this.config.approvalRules?.())) return { ok: false, code: "runtime_error", failure: RULES_FAILURE };
    const dispatch = transportGate(input, this.server.pid);
    if (dispatch) return { ok: false, code: dispatch };

    let resolveSettled!: (outcome: RunOutcome) => void;
    const settled = {
      promise: new Promise<RunOutcome>(resolve => { resolveSettled = resolve; }),
      resolve: (outcome: RunOutcome) => resolveSettled(outcome),
    };
    const run: Run = {
      id: input.run,
      trigger: input.trigger,
      input,
      confirmed: false,
      interrupted: false,
      settled,
      textItems: new Map(),
      thoughtItems: new Map(),
      tools: new Map(),
      refused: new Set(),
      ...(evidence && { evidence }),
    };
    this.run = run;
    const payload: Json = { text, ...(attachments.length > 0 && { attachments }) };
    try {
      await this.server.prompt(this.session!, payload);
      if (evidence) evidence.written = true;
      this.confirmRun(run);
      return { ok: true, done: settled.promise };
    } catch (error) {
      this.run = null;
      const failure: Failure = error instanceof OpenCodeHttpError && (error.status === 401 || error.status === 403)
        ? { class: "runtime_unavailable", retryable: false, message: "OpenCode requires sign-in" }
        : { class: "provider_error", retryable: false, message: error instanceof Error ? error.message : String(error) };
      return { ok: false, code: "runtime_error", failure };
    }
  }

  async steer(): Promise<CommandResult> {
    return { ok: false, code: "stale_run" };
  }

  async interrupt(input: InterruptInput): Promise<CommandResult> {
    const run = this.run;
    if (!run || run.id !== input.run) return { ok: false, code: "stale_run" };
    if (!run.interrupted) {
      run.interrupted = true;
      this.emit(this.record(run, "notice", "completed", { level: "info", code: "interrupt_requested", text: "Interrupt requested" }));
    }
    await this.cancelAllApprovals("interrupted", !this.closed);
    await this.server.interrupt(this.session!).catch(() => {});
    if (input.force) {
      await this.close();
      return { ok: true };
    }
    return { ok: true };
  }

  rulesChanged(): void {
    if (!restrictiveRules(this.config.approvalRules?.())) return;
    const run = this.run;
    void this.cancelAllApprovals("rules_changed", !this.closed);
    if (run) {
      run.interrupted = true;
      this.emit(this.record(run, "notice", "completed", {
        level: "warning",
        code: "opencode_rules_changed",
        text: "OpenCode stopped because a Bosun approval rule now applies; actions already taken cannot be undone",
      }));
      void this.server.interrupt(this.session!).catch(() => {});
    }
  }

  async resolveApproval(input: VerifiedApproval): Promise<CommandResult> {
    if (restrictiveRules(this.config.approvalRules?.()) && (input.decision === "approve_once" || input.decision === "approve_session")) {
      return { ok: false, code: "runtime_error", failure: RULES_FAILURE };
    }
    const run = this.run;
    const pending = this.pendingApprovals.get(input.request);
    if (!run || run.interrupted || !pending) return { ok: false, code: "unknown_request" };
    if (!sameBind(input.bind, computeBind(pending.tuple))) return { ok: false, code: "bind_mismatch" };
    if (!pending.tuple.choices.includes(input.decision)) return { ok: false, code: "choice_not_offered" };
    if (input.scope !== "once") return { ok: false, code: "scope_not_offered" };

    const approved = input.decision === "approve_once";
    const cancelled = input.decision === "cancel";
    // Record refusal before awaiting HTTP reply so a fast SSE `session.tool.failed` classifies as `declined`.
    if (!approved && pending.toolCallId) run.refused.add(pending.toolCallId);
    try {
      await this.server.replyPermission(this.session!, pending.nativeId, approved ? "once" : "reject");
    } catch {
      if (!approved && pending.toolCallId) run.refused.delete(pending.toolCallId);
      return { ok: false, code: "runtime_error" };
    }
    this.pendingApprovals.delete(input.request);
    this.nativeToRequest.delete(pending.nativeId);
    const status = cancelled ? "cancelled" : approved ? "completed" : "declined";
    this.emit({
      ...pending.record,
      status,
      ts: this.now(),
      data: { ...pending.record.data, resolution: { decision: input.decision, by: input.by, at: this.now() } },
    });
    return { ok: true };
  }

  async answer(): Promise<CommandResult> {
    return { ok: false, code: "stale_question" };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.cancelAllApprovals("runtime_restarted", false);
    if (this.run) {
      this.finishRun(this.run, this.run.interrupted ? "interrupted" : "failed", {
        class: "transport_error", retryable: true, message: "OpenCode server closed",
      });
    }
    await this.server?.close();
  }

  private onServerExit(): void {
    this.closed = true;
    void this.cancelAllApprovals("runtime_restarted", false);
    if (this.run) {
      const status = this.run.interrupted ? "interrupted" : "failed";
      this.finishRun(this.run, status, status === "failed" ? {
        class: "transport_error", retryable: true, message: "OpenCode server exited unexpectedly",
      } : undefined);
    }
  }

  private onStreamEnd(): void {
    if (this.closed) return;
    if (this.run) {
      const status = this.run.interrupted ? "interrupted" : "failed";
      this.finishRun(this.run, status, status === "failed" ? {
        class: "transport_error", retryable: true, message: "OpenCode event stream ended unexpectedly",
      } : undefined);
    }
  }

  private async cancelAllApprovals(reason: string, reply: boolean): Promise<void> {
    for (const [request, pending] of [...this.pendingApprovals]) {
      this.pendingApprovals.delete(request);
      this.nativeToRequest.delete(pending.nativeId);
      if (reply && this.session) {
        await this.server.replyPermission(this.session, pending.nativeId, "reject").catch(() => {});
      }
      this.emit({
        ...pending.record,
        status: "cancelled",
        ts: this.now(),
        data: { ...pending.record.data, reason },
      });
    }
  }

  private confirmRun(run: Run): void {
    if (run.confirmed) return;
    run.confirmed = true;
    if (run.evidence) run.evidence.receipt = true;
    const { message, delivery } = run.input;
    this.emit(this.record(run, "user_message", "completed", {
      text: message.text, from: message.from, origin: message.origin, delivery,
      attachments: message.attachments ?? [], refs: message.refs ?? [],
      ...(message.via ? { via: message.via } : {}),
    }, message.item));
    this.emit(this.record(run, "run", "running", { trigger: run.trigger }, run.id));
  }

  private onEvent(event: OpenCodeSseEvent): void {
    const data = isObj(event.data) ? event.data : {};
    const eventSession = typeof data.sessionID === "string" ? data.sessionID : undefined;
    if (!this.session || (eventSession !== undefined && eventSession !== this.session)) return;

    if (event.type === "session.model.selected" && isObj(data.model)) {
      const pid = typeof data.model.providerID === "string" ? data.model.providerID : "";
      const mid = typeof data.model.id === "string" ? data.model.id : "";
      if (pid && mid) this.model = `${pid}/${mid}`;
      return;
    }

    const run = this.run;
    if (event.type === "permission.asked") {
      this.handlePermissionAsked(run, data);
      return;
    }
    if (event.type === "permission.replied") {
      this.handlePermissionReplied(data);
      return;
    }
    if (!run) return;
    this.confirmRun(run);

    switch (event.type) {
      case "session.text.delta": {
        const key = `${String(data.assistantMessageID ?? "")}:${String(data.ordinal ?? 0)}`;
        const delta = typeof data.delta === "string" ? data.delta : "";
        if (!delta) return;
        let entry = run.textItems.get(key);
        if (!entry) {
          entry = { item: this.id("itm"), text: "" };
          run.textItems.set(key, entry);
        }
        entry.text += delta;
        this.config.sink.frame({ kind: "delta", item: entry.item, part: "text", idx: 0, text: delta });
        return;
      }
      case "session.text.ended": {
        const key = `${String(data.assistantMessageID ?? "")}:${String(data.ordinal ?? 0)}`;
        const entry = run.textItems.get(key);
        const text = typeof data.text === "string" ? data.text : entry?.text ?? "";
        const item = entry?.item ?? this.id("itm");
        run.textItems.delete(key);
        if (text) this.emit(this.record(run, "assistant_message", "completed", { text }, item));
        return;
      }
      case "session.reasoning.delta": {
        const key = `${String(data.assistantMessageID ?? "")}:${String(data.ordinal ?? 0)}`;
        const delta = typeof data.delta === "string" ? data.delta : "";
        if (!delta) return;
        let entry = run.thoughtItems.get(key);
        if (!entry) {
          entry = { item: this.id("itm"), text: "" };
          run.thoughtItems.set(key, entry);
        }
        entry.text += delta;
        this.config.sink.frame({ kind: "delta", item: entry.item, part: "reasoning", idx: 0, text: delta });
        return;
      }
      case "session.reasoning.ended": {
        const key = `${String(data.assistantMessageID ?? "")}:${String(data.ordinal ?? 0)}`;
        const entry = run.thoughtItems.get(key);
        const text = typeof data.text === "string" ? data.text : entry?.text ?? "";
        const item = entry?.item ?? this.id("itm");
        run.thoughtItems.delete(key);
        if (text) this.emit(this.record(run, "reasoning", "completed", { text, summary: [] }, item));
        return;
      }
      case "session.tool.input.started": {
        const toolId = typeof data.id === "string" ? data.id : "";
        const name = typeof data.name === "string" ? data.name : "tool";
        if (!toolId) return;
        const kind = isCommandTool(name) ? "command" : isEditTool(name) ? "file_change" : "tool_call";
        run.tools.set(toolId, { item: this.id("itm"), kind, name, input: null, done: false });
        return;
      }
      case "session.tool.called": {
        const toolId = typeof data.id === "string" ? data.id : this.id("tool");
        let row = run.tools.get(toolId);
        const name = typeof data.name === "string" ? data.name : row?.name ?? "tool";
        const input = data.input ?? null;
        if (!row) {
          const kind = isCommandTool(name) ? "command" : isEditTool(name) ? "file_change" : "tool_call";
          row = { item: this.id("itm"), kind, name, input, done: false };
          run.tools.set(toolId, row);
        } else {
          row.input = input;
        }
        if (row.kind === "command") {
          const shell = extractCommandLine(input) ?? "";
          this.emit(this.record(run, "command", "running", { command: { shell }, cwd: this.config.cwd, source: "agent" }, row.item, { item: toolId }));
        } else if (row.kind === "tool_call") {
          this.emit(this.record(run, "tool_call", "running", { server: "opencode", name: row.name, input, output: null }, row.item, { item: toolId }));
        }
        return;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const toolId = typeof data.id === "string" ? data.id : "";
        const row = run.tools.get(toolId);
        if (!row || row.done) return;
        row.done = true;
        const failed = event.type === "session.tool.failed";
        const status: RecordBody["status"] = failed ? (run.refused.has(toolId) ? "declined" : "failed") : "completed";
        const output = extractToolText(data.content)
          ?? (isObj(data.error) && typeof data.error.message === "string" ? data.error.message : undefined);
        if (row.kind === "command") {
          const shell = extractCommandLine(row.input) ?? "";
          this.emit(this.record(run, "command", status, {
            command: { shell }, cwd: this.config.cwd, source: "agent", ...commandOutput(output),
          }, row.item, { item: toolId }));
        } else if (row.kind === "file_change") {
          const filePath = extractFilePath(row.input);
          if (filePath) {
            this.emit(this.record(run, "file_change", status, {
              changes: [{ path: approvalPath(filePath, this.config.cwd), kind: row.name === "write" ? "add" : "update", diff: output ?? "" }],
            }, row.item, { item: toolId }));
          } else {
            this.emit(this.record(run, "tool_call", status, {
              server: "opencode", name: row.name, input: row.input, output: output ?? null,
            }, row.item, { item: toolId }));
          }
        } else {
          this.emit(this.record(run, "tool_call", status, {
            server: "opencode", name: row.name, input: row.input, output: output ?? null,
          }, row.item, { item: toolId }));
        }
        return;
      }
      case "session.usage.updated":
      case "session.step.ended": {
        const tokens = isObj(data.tokens) ? data.tokens : undefined;
        if (tokens && typeof tokens.input === "number" && typeof tokens.output === "number") {
          const cache = isObj(tokens.cache) ? tokens.cache : undefined;
          run.usage = {
            input: tokens.input,
            cachedInput: typeof cache?.read === "number" ? cache.read : 0,
            output: tokens.output,
            reasoning: typeof tokens.reasoning === "number" ? tokens.reasoning : 0,
          };
        }
        return;
      }
      case "session.execution.succeeded": {
        this.finishRun(run, run.interrupted ? "interrupted" : "completed");
        return;
      }
      case "session.execution.interrupted": {
        this.finishRun(run, "interrupted");
        return;
      }
      case "session.execution.failed": {
        const failure = classifyOpenCodeError(data.error);
        this.finishRun(run, run.interrupted ? "interrupted" : "failed", run.interrupted ? undefined : failure);
        return;
      }
    }
  }

  private handlePermissionAsked(run: Run | null, data: Json): void {
    const nativeId = typeof data.id === "string" ? data.id : "";
    if (!nativeId) return;
    if (!run || run.interrupted || restrictiveRules(this.config.approvalRules?.())) {
      void this.server.replyPermission(this.session!, nativeId, "reject").catch(() => {});
      return;
    }
    this.confirmRun(run);
    const actionName = typeof data.action === "string" && data.action ? data.action : "tool";
    const resources = Array.isArray(data.resources) ? data.resources.filter((x): x is string => typeof x === "string") : [];
    const source = isObj(data.source) ? data.source : undefined;
    const toolCallId = typeof source?.id === "string" ? source.id : undefined;

    const request = this.id("apr");
    const item = this.id("itm");
    const action = { server: "opencode", name: actionName, input: { resources, ...(source && { source }) }, cwd: this.config.cwd };
    const choices = ["approve_once", "decline", "cancel"] as const;
    const scope = ["once"] as const;
    const record = this.record(run, "approval_request", "waiting", { request }, item, {
      ...(toolCallId && { item: toolCallId }),
      requestId: nativeId,
    });
    const tuple: Parameters<typeof computeBind>[0] = {
      request, type: "tool", action, choices, scope, native: record.native, runtimeGen: this.config.runtimeGen,
    };
    const bind = computeBind(tuple);

    let display: Json = {};
    if (isCommandTool(actionName) && resources[0]) {
      display = { actionKind: "command", command: approvalCommand({ shell: resources[0] }) };
    } else if (isEditTool(actionName) && resources[0]) {
      display = { actionKind: "edit", changes: [{ path: approvalPath(resources[0], this.config.cwd), kind: actionName === "write" ? "add" : "update" }] };
    }
    record.data = { ...display, ...tuple, bind };
    this.pendingApprovals.set(request, { nativeId, record, tuple, ...(toolCallId && { toolCallId }) });
    this.nativeToRequest.set(nativeId, request);
    this.emit(record);
  }

  private handlePermissionReplied(data: Json): void {
    const nativeId = typeof data.requestID === "string" ? data.requestID : "";
    const request = this.nativeToRequest.get(nativeId);
    if (!request) return;
    const pending = this.pendingApprovals.get(request);
    if (!pending) return;
    this.pendingApprovals.delete(request);
    this.nativeToRequest.delete(nativeId);
    const status = data.reply === "reject" ? "declined" : "completed";
    this.emit({ ...pending.record, status, ts: this.now() });
  }

  private finishRun(run: Run, status: RunOutcome["status"], failure?: Failure): void {
    if (this.run !== run) return;
    for (const [key, entry] of run.textItems) {
      if (entry.text) this.emit(this.record(run, "assistant_message", "completed", { text: entry.text }, entry.item));
      run.textItems.delete(key);
    }
    for (const [key, entry] of run.thoughtItems) {
      if (entry.text) this.emit(this.record(run, "reasoning", "completed", { text: entry.text, summary: [] }, entry.item));
      run.thoughtItems.delete(key);
    }
    void this.cancelAllApprovals(status === "interrupted" ? "interrupted" : "run_ended", !this.closed);
    if (status === "failed" && failure) this.emit(this.record(run, "error", "failed", { ...failure }));
    if (run.usage) {
      this.emit(this.record(run, "usage", "completed", { model: this.model ?? null, ...run.usage }));
    }
    this.emit(this.record(run, "run", status, { trigger: run.trigger, ...(failure && { failure }) }, run.id), run.evidence && true);
    this.run = null;
    run.settled.resolve({ run: run.id, status, ...(failure && { failure }), ...(run.evidence && { native: true }) });
  }

  private record(run: Run, kind: RecordBody["kind"], status: RecordBody["status"],
    data: RecordBody["data"], item = this.id("itm"), ids: Partial<RecordBody["native"]> = {}): RecordBody {
    return {
      item, kind, status, data, run: run.id, ts: this.now(),
      native: { provider: "opencode", thread: this.session!, ...ids },
    };
  }

  private now() { return (this.config.now ?? Date.now)(); }
  private id(prefix: string) { return (this.config.newId ?? defaultNewId)(prefix); }
  private emit(record: RecordBody, nativeEnd?: true) { this.config.sink.record(record, ...(nativeEnd ? [nativeEnd] as const : [])); }
}

export async function openOpencodeAdapter(config: OpenCodeAdapterConfig): Promise<RuntimeAdapter> {
  const adapter = new OpenCodeAdapter(config);
  cancelPreviousPending(config.previousPending, config.runtimeGen, config.sink, config.now ?? Date.now);
  await adapter.initialize();
  return adapter;
}

/** Opaque native state namespace for OpenCode's session store (never read by Bosun). */
export function opencodeStateKey(env: Env): string {
  const xdgData = env.XDG_DATA_HOME?.trim();
  const root = xdgData ? resolve(xdgData, "opencode") : resolve(env.HOME ?? "", ".local", "share", "opencode");
  return "opencode:" + root;
}
