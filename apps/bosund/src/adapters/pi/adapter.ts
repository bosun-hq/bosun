// Pi coding agent CLI (`pi --mode rpc`) adapter implementing Bosun's RuntimeAdapter contract.
// Routes every non-read-only tool call through Bosun's approval gate extension (`extension.ts`),
// streams assistant text/reasoning/tool events, supports interrupt (`abort`) and resume (`--session <file>`).
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Env } from "../../config.ts";
import { userHome } from "../../config.ts";
import { approvalCommand, approvalPath } from "../approval-display.ts";
import { computeBind, sameBind } from "../bind.ts";
import { commandOutput } from "../codex/records.ts";
import { restrictiveRules } from "../managed-acp/adapter.ts";
import {
  attachmentPaths, cancelPreviousPending, defaultNewId, NativeSessionMissing, transportGate, withDelivery,
  type AdapterConfig, type CommandResult, type DeliveryEvidence, type Failure, type InterruptInput,
  type RecordBody, type RunOutcome, type RuntimeAdapter, type StartRunInput, type StartRunResult, type VerifiedApproval,
} from "../types.ts";
import { extractReportedPiModels, resolvePiModelSlug, type PiReportedModel } from "./login.ts";
import { PiRpcPeer } from "./rpc.ts";

type Json = Record<string, unknown>;

export interface PiAdapterConfig extends AdapterConfig {
  binary?: string;
  env?: Env;
  sessionDir?: string;
  timing?: { openMs?: number; termAfterMs?: number; killAfterMs?: number };
  log?: (message: string) => void;
}

const RULES_FAILURE: Failure = {
  class: "permission_error", retryable: false, message: "Pi cannot enforce Bosun approval rules",
};

interface PendingConfirm {
  uiId: string;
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
  textItems: Map<number, { item: string; text: string }>;
  thoughtItems: Map<number, { item: string; text: string }>;
  tools: Map<string, ToolRow>;
  refused: Set<string>;
  usage?: { input: number; cachedInput: number; output: number; reasoning: number };
  evidence?: DeliveryEvidence;
  error?: string;
}

const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

function extractToolOutput(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  if (!isObj(result)) return undefined;
  const content = result.content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (isObj(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

class PiAdapter implements RuntimeAdapter {
  readonly runtime = "pi";
  readonly steerSemantics = "same_turn";
  readonly idleReleaseMs = 10 * 60_000;
  private rpc!: PiRpcPeer;
  private session: string | null = null;
  private model: string | null = null;
  private reportedModels: PiReportedModel[] = [];
  private closed = false;
  private run: Run | null = null;
  private starting = false;
  private readonly pendingApprovals = new Map<string, PendingConfirm>();

  constructor(private readonly config: PiAdapterConfig) {}

  get isClosed() { return this.closed; }
  get runtimeGen() { return this.config.runtimeGen; }
  get nativeStateKey() { return this.config.nativeStateKey; }
  get nativeThreadId() { return this.session; }
  get activeRunId() { return this.run?.id ?? null; }
  get route() { return { provider: "pi", model: this.model ?? this.config.model ?? null, mode: "approval_required" as const }; }

  async activeAccount() { return null; }
  async checkLimit() { return { account: null, quota: { state: "unknown" as const } }; }

  async initialize(): Promise<void> {
    if (restrictiveRules(this.config.approvalRules?.())) throw new Error(RULES_FAILURE.message);
    if (this.config.resume && !existsSync(this.config.resume)) throw new NativeSessionMissing();
    const env = this.config.env ?? process.env;
    const sessionDir = this.config.sessionDir ?? join(userHome(env), ".pi", "agent", "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const openMs = this.config.timing?.openMs ?? 30_000;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("Pi initialization timed out"));
      }, openMs);
    });
    void expired.catch(() => {});
    try {
      this.rpc = await Promise.race([
        PiRpcPeer.open({
          binary: this.config.binary ?? "pi",
          cwd: this.config.cwd,
          env,
          sessionDir,
          ...(this.config.resume && { resume: this.config.resume }),
          withApprovalGate: true,
          signal: abort.signal,
          ...(this.config.timing?.termAfterMs && { termAfterMs: this.config.timing.termAfterMs }),
          ...(this.config.timing?.killAfterMs && { killAfterMs: this.config.timing.killAfterMs }),
          onEvent: event => this.onEvent(event),
          onExit: () => this.onProcessExit(),
        }),
        expired,
      ]);
      const state = await Promise.race([this.rpc.request({ type: "get_state" }), expired]);
      const data = isObj(state) ? state : {};
      const sessionFile = typeof data.sessionFile === "string" && data.sessionFile ? data.sessionFile : null;
      const sessionId = typeof data.sessionId === "string" && data.sessionId ? data.sessionId : null;
      this.session = this.config.resume ?? sessionFile ?? sessionId;
      if (!this.session) throw new Error("Missing Pi session ID");
      const activeModel = isObj(data.model) ? data.model : undefined;
      if (activeModel && typeof activeModel.id === "string" && activeModel.id !== "unknown") {
        this.model = typeof activeModel.provider === "string" && activeModel.provider !== "unknown"
          ? `${activeModel.provider}/${activeModel.id}` : activeModel.id;
      }
      const listed = await Promise.race([
        this.rpc.request({ type: "get_available_models" }).catch(() => undefined),
        expired,
      ]);
      if (isObj(listed)) this.reportedModels = extractReportedPiModels(listed.models);
      if (this.config.model) await this.applyModel(this.config.model, expired);
      this.config.sink.nativeThread?.(this.session);
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async applyModel(model: string, expired?: Promise<never>): Promise<void> {
    if (this.model === model) return;
    const resolved = resolvePiModelSlug(model, this.reportedModels);
    const cmd = resolved.provider
      ? { type: "set_model", provider: resolved.provider, modelId: resolved.modelId }
      : { type: "set_model", modelId: resolved.modelId };
    const req = this.rpc.request(cmd);
    await (expired ? Promise.race([req, expired]) : req);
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
    const images: object[] = [];
    this.starting = true;
    try {
      for (const image of message.images ?? []) {
        const data = Buffer.from(await Bun.file(image.path).bytes()).toString("base64");
        images.push({ type: "image", data, mimeType: image.mime });
      }
      const nextModel = input.settings?.model ?? this.config.model ?? null;
      if (nextModel) await this.applyModel(nextModel);
    } catch (error) {
      return { ok: false, code: "runtime_error", failure: { class: "validation_error", retryable: false, message: String(error) } };
    } finally {
      this.starting = false;
    }

    if (this.closed) return { ok: false, code: "closed" };
    if (restrictiveRules(this.config.approvalRules?.())) return { ok: false, code: "runtime_error", failure: RULES_FAILURE };
    const dispatch = transportGate(input, this.rpc.pid);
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
    let written = false;
    try {
      const response = await this.rpc.request(
        { type: "prompt", message: text, ...(images.length > 0 && { images }) },
        () => { written = true; },
      );
      if (evidence) evidence.written = written;
      this.confirmRun(run);
      const respObj = isObj(response) ? response : {};
      if (respObj.disposition === "handled") {
        this.finishRun(run, "completed");
      }
      return { ok: true, done: settled.promise };
    } catch (error) {
      if (evidence) evidence.written = written;
      this.run = null;
      return {
        ok: false,
        code: written ? "runtime_error" : "closed",
        failure: { class: "provider_error", retryable: false, message: error instanceof Error ? error.message : String(error) },
      };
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
    this.cancelAllApprovals("interrupted", !this.closed);
    try {
      await this.rpc.request({ type: "abort" });
    } catch { /* process may have exited */ }
    if (input.force) {
      await this.close();
      return { ok: true };
    }
    return { ok: true };
  }

  rulesChanged(): void {
    if (!restrictiveRules(this.config.approvalRules?.())) return;
    const run = this.run;
    this.cancelAllApprovals("rules_changed", !this.closed);
    if (run) {
      run.interrupted = true;
      this.emit(this.record(run, "notice", "completed", {
        level: "warning", code: "pi_rules_changed",
        text: "Pi stopped because a Bosun approval rule now applies; actions already taken cannot be undone",
      }));
      void this.rpc.request({ type: "abort" }).catch(() => {});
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

    const cancelled = input.decision === "cancel";
    const approved = input.decision === "approve_once";
    const sent = this.rpc.send(
      cancelled
        ? { type: "extension_ui_response", id: pending.uiId, cancelled: true }
        : { type: "extension_ui_response", id: pending.uiId, confirmed: approved },
    );
    if (!sent) return { ok: false, code: "runtime_error" };
    this.pendingApprovals.delete(input.request);
    if (!approved && pending.toolCallId) run.refused.add(pending.toolCallId);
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
    this.cancelAllApprovals("runtime_restarted", false);
    if (this.run) this.finishRun(this.run, this.run.interrupted ? "interrupted" : "failed", {
      class: "transport_error", retryable: true, message: "Pi process closed",
    });
    await this.rpc?.close();
  }

  private onProcessExit(): void {
    this.closed = true;
    this.cancelAllApprovals("runtime_restarted", false);
    if (this.run) {
      const status = this.run.interrupted ? "interrupted" : "failed";
      this.finishRun(this.run, status, status === "failed" ? {
        class: "transport_error", retryable: true, message: "Pi process exited unexpectedly",
      } : undefined);
    }
  }

  private cancelAllApprovals(reason: string, reply: boolean): void {
    for (const [request, pending] of [...this.pendingApprovals]) {
      this.pendingApprovals.delete(request);
      if (reply) this.rpc.send({ type: "extension_ui_response", id: pending.uiId, cancelled: true });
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

  private onEvent(event: Json): void {
    const type = event.type;
    const run = this.run;
    if (type === "extension_ui_request") {
      if (run) this.confirmRun(run);
      this.handleExtensionUi(run, event);
      return;
    }
    if (!run) return;
    this.confirmRun(run);
    if (type === "message_update") {
      this.handleMessageUpdate(run, event);
      return;
    }
    if (type === "tool_execution_start") {
      this.handleToolStart(run, event);
      return;
    }
    if (type === "tool_execution_end") {
      this.handleToolEnd(run, event);
      return;
    }
    if (type === "agent_settled") {
      const aborted = event.aborted === true || run.interrupted;
      const status: RunOutcome["status"] = aborted ? "interrupted" : run.error ? "failed" : "completed";
      const failure: Failure | undefined = status === "failed"
        ? { class: "provider_error", retryable: false, message: run.error ?? "Pi turn failed" } : undefined;
      this.finishRun(run, status, failure);
    }
  }

  private handleMessageUpdate(run: Run, event: Json): void {
    if (isObj(event.usage)) {
      const u = event.usage;
      if (typeof u.input === "number" && typeof u.output === "number") {
        run.usage = {
          input: u.input,
          cachedInput: typeof u.cacheRead === "number" ? u.cacheRead : 0,
          output: u.output,
          reasoning: 0,
        };
      }
    }
    const inner = isObj(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined;
    if (!inner) return;
    const idx = typeof inner.contentIndex === "number" ? inner.contentIndex : 0;
    if (inner.type === "text_delta" && typeof inner.delta === "string") {
      let entry = run.textItems.get(idx);
      if (!entry) {
        entry = { item: this.id("itm"), text: "" };
        run.textItems.set(idx, entry);
      }
      entry.text += inner.delta;
      this.config.sink.frame({ kind: "delta", item: entry.item, part: "text", idx: 0, text: inner.delta });
      return;
    }
    if (inner.type === "text_end") {
      const entry = run.textItems.get(idx);
      const finalText = typeof inner.content === "string" ? inner.content : entry?.text ?? "";
      const item = entry?.item ?? this.id("itm");
      run.textItems.delete(idx);
      if (finalText) this.emit(this.record(run, "assistant_message", "completed", { text: finalText }, item));
      return;
    }
    if (inner.type === "thinking_delta" && typeof inner.delta === "string") {
      let entry = run.thoughtItems.get(idx);
      if (!entry) {
        entry = { item: this.id("itm"), text: "" };
        run.thoughtItems.set(idx, entry);
      }
      entry.text += inner.delta;
      this.config.sink.frame({ kind: "delta", item: entry.item, part: "reasoning", idx: 0, text: inner.delta });
      return;
    }
    if (inner.type === "thinking_end") {
      const entry = run.thoughtItems.get(idx);
      const finalText = typeof inner.content === "string" ? inner.content : entry?.text ?? "";
      const item = entry?.item ?? this.id("itm");
      run.thoughtItems.delete(idx);
      if (finalText) this.emit(this.record(run, "reasoning", "completed", { text: finalText, summary: [] }, item));
      return;
    }
    if (inner.type === "error") {
      run.error = typeof inner.error === "string" ? inner.error : "Pi provider error";
    }
  }

  private handleToolStart(run: Run, event: Json): void {
    const toolId = typeof event.toolCallId === "string" ? event.toolCallId : this.id("tool");
    const name = typeof event.toolName === "string" ? event.toolName : "tool";
    const input = event.args ?? null;
    const isBash = name === "bash";
    const isEdit = name === "edit" || name === "write";
    const row: ToolRow = {
      item: this.id("itm"),
      kind: isBash ? "command" : isEdit ? "file_change" : "tool_call",
      name,
      input,
      done: false,
    };
    run.tools.set(toolId, row);
    if (isBash) {
      const shell = isObj(input) && typeof input.command === "string" ? input.command : "";
      this.emit(this.record(run, "command", "running", { command: { shell }, cwd: this.config.cwd, source: "agent" }, row.item, { item: toolId }));
    } else if (!isEdit) {
      this.emit(this.record(run, "tool_call", "running", { server: "pi", name, input, output: null }, row.item, { item: toolId }));
    }
  }

  private handleToolEnd(run: Run, event: Json): void {
    const toolId = typeof event.toolCallId === "string" ? event.toolCallId : "";
    const row = run.tools.get(toolId);
    if (!row || row.done) return;
    row.done = true;
    const isError = event.isError === true;
    const status: RecordBody["status"] = isError ? (run.refused.has(toolId) ? "declined" : "failed") : "completed";
    const output = extractToolOutput(event.result);
    if (row.kind === "command") {
      const shell = isObj(row.input) && typeof row.input.command === "string" ? row.input.command : "";
      this.emit(this.record(run, "command", status, {
        command: { shell }, cwd: this.config.cwd, source: "agent", ...commandOutput(output),
      }, row.item, { item: toolId }));
    } else if (row.kind === "file_change") {
      const rawPath = isObj(row.input) && typeof row.input.path === "string" ? row.input.path : undefined;
      if (rawPath) {
        this.emit(this.record(run, "file_change", status, {
          changes: [{ path: approvalPath(rawPath, this.config.cwd), kind: row.name === "write" ? "add" : "update", diff: output ?? "" }],
        }, row.item, { item: toolId }));
      } else {
        this.emit(this.record(run, "tool_call", status, {
          server: "pi", name: row.name, input: row.input, output: output ?? event.result ?? null,
        }, row.item, { item: toolId }));
      }
    } else {
      this.emit(this.record(run, "tool_call", status, {
        server: "pi", name: row.name, input: row.input, output: output ?? event.result ?? null,
      }, row.item, { item: toolId }));
    }
  }

  private handleExtensionUi(run: Run | null, event: Json): void {
    const uiId = typeof event.id === "string" ? event.id : "";
    const method = typeof event.method === "string" ? event.method : "";
    const dialogMethods = new Set(["confirm", "select", "input", "editor"]);
    if (!dialogMethods.has(method)) return; // Fire-and-forget UI notifications require no response.
    if (!run || run.interrupted || method !== "confirm" || restrictiveRules(this.config.approvalRules?.())) {
      this.rpc.send({ type: "extension_ui_response", id: uiId, cancelled: true });
      if (run && !run.interrupted && method !== "confirm") {
        this.emit(this.record(run, "notice", "completed", {
          level: "warning", code: "pi_permission_unavailable",
          text: "Pi requested an unsupported interactive prompt; it was answered cancelled",
        }));
      }
      return;
    }
    let toolName = "tool";
    let toolCallId: string | undefined;
    let input: unknown = { title: event.title, message: event.message };
    if (typeof event.message === "string") {
      try {
        const parsed = JSON.parse(event.message) as Record<string, unknown>;
        if (typeof parsed.toolName === "string" && parsed.toolName) toolName = parsed.toolName;
        if (typeof parsed.toolCallId === "string" && parsed.toolCallId) toolCallId = parsed.toolCallId;
        if ("input" in parsed) input = parsed.input;
      } catch { /* Non-JSON confirm message: show raw title/message. */ }
    }
    const request = this.id("apr");
    const item = this.id("itm");
    const action = { server: "pi", name: toolName, input, cwd: this.config.cwd };
    const choices = ["approve_once", "decline", "cancel"] as const;
    const scope = ["once"] as const;
    const record = this.record(run, "approval_request", "waiting", { request }, item, {
      ...(toolCallId && { item: toolCallId }),
      requestId: uiId,
    });
    const tuple: Parameters<typeof computeBind>[0] = {
      request, type: "tool", action, choices, scope, native: record.native, runtimeGen: this.config.runtimeGen,
    };
    const bind = computeBind(tuple);
    const shell = toolName === "bash" && isObj(input) && typeof input.command === "string" ? input.command : undefined;
    const editPath = (toolName === "edit" || toolName === "write") && isObj(input) && typeof input.path === "string" ? input.path : undefined;
    const display = shell
      ? { actionKind: "command", command: approvalCommand({ shell }) }
      : editPath
        ? { actionKind: "edit", changes: [{ path: approvalPath(editPath, this.config.cwd), kind: toolName === "write" ? "add" : "update" }] }
        : {};
    record.data = { ...display, ...tuple, bind };
    this.pendingApprovals.set(request, { uiId, record, tuple, ...(toolCallId && { toolCallId }) });
    this.emit(record);
  }

  private finishRun(run: Run, status: RunOutcome["status"], failure?: Failure): void {
    if (this.run !== run) return;
    // Flush any unterminated text/thought buffers.
    for (const [idx, entry] of run.textItems) {
      if (entry.text) this.emit(this.record(run, "assistant_message", "completed", { text: entry.text }, entry.item));
      run.textItems.delete(idx);
    }
    for (const [idx, entry] of run.thoughtItems) {
      if (entry.text) this.emit(this.record(run, "reasoning", "completed", { text: entry.text, summary: [] }, entry.item));
      run.thoughtItems.delete(idx);
    }
    this.cancelAllApprovals(status === "interrupted" ? "interrupted" : "run_ended", !this.closed);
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
      native: { provider: "pi", thread: this.session!, ...ids },
    };
  }

  private now() { return (this.config.now ?? Date.now)(); }
  private id(prefix: string) { return (this.config.newId ?? defaultNewId)(prefix); }
  private emit(record: RecordBody, nativeEnd?: true) { this.config.sink.record(record, ...(nativeEnd ? [nativeEnd] as const : [])); }
}

export async function openPiAdapter(config: PiAdapterConfig): Promise<RuntimeAdapter> {
  const adapter = new PiAdapter(config);
  cancelPreviousPending(config.previousPending, config.runtimeGen, config.sink, config.now ?? Date.now);
  await adapter.initialize();
  return adapter;
}

/** Opaque native state namespace for Pi's session store (never read by Bosun). */
export function piStateKey(env: Env): string {
  return "pi:" + resolve(env.HOME ?? "", ".pi", "agent", "sessions");
}
