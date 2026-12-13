import { parseForm } from "../../apps/bosund/src/adapters/acp/elicitation.ts";
import { AGY_QUESTIONS } from "../../apps/bosund/src/adapters/agy/questions.ts";
import { answerableTool } from "../../apps/bosund/src/adapters/managed-acp/adapter.ts";
import { signature, type Invocation } from "./comparison.ts";

type Json = Record<string, unknown>;
export const object = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

export interface WirePhaseEvent {
  phase: string;
  elapsedMs: number;
  rpcCode?: number;
}

export interface WireRpcError {
  method: string;
  code: number;
  elapsedMs: number;
}

export class Recording {
  private readonly startedAt = performance.now();
  private calls = new Map<string, Invocation>();
  private priorCalls: Invocation[] = [];
  private toolSnapshots = new Map<string, Json>();
  private questionCalls = new Map<string, string>();
  private session: unknown;
  private createdSessions: string[] = [];
  private resumedSessions: { requested: string; ok: boolean; rpcCode?: number }[] = [];
  private opening = new Set<unknown>();
  private resuming = new Map<unknown, number>();
  private inflight = new Map<unknown, string>();
  private forms = new Map<string, number>();
  private totalForms = 0;
  private permissionIds = new Set<unknown>();
  private formIds = new Set<unknown>();
  private initializes = new Map<unknown, string>();
  private requests = new Map<string, Json>();
  readonly shapes = new Set<string>();
  readonly versions: { advertisement: string; version: string | null }[] = [];
  readonly lifecycle: string[] = [];
  readonly replies: string[] = [];
  readonly wireEvents: WirePhaseEvent[] = [];
  readonly rpcErrors: WireRpcError[] = [];
  completedQuestionUpdates = 0;
  completedQuestionUpdatesWithContent = 0;
  questionPermissions = 0;
  cancellations = 0;
  turnsWithOpenForm = 0;
  pendingQuestionAtTurnEnd = false;
  private formContent = new Map<unknown, Record<string, Set<string>>>();
  encodedAnswers = 0;
  private openForms = new Set<unknown>();
  private prompts = new Set<unknown>();

  private elapsedMs() {
    return Math.round(performance.now() - this.startedAt);
  }

  private markPhase(phase: string, rpcCode?: number) {
    this.wireEvents.push({ phase, elapsedMs: this.elapsedMs(), ...(rpcCode !== undefined && { rpcCode }) });
  }

  lastWirePhase(): string | null {
    return this.wireEvents.at(-1)?.phase ?? null;
  }

  lastRpcError(): WireRpcError | null {
    return this.rpcErrors.at(-1) ?? null;
  }

  inFlightMethod(): string | null {
    const methods = [...this.inflight.values()];
    return methods.at(-1) ?? null;
  }

  resumedSameSession(): boolean {
    if (!this.createdSessions.length || !this.resumedSessions.length) return false;
    const initial = this.createdSessions[0]!;
    return this.resumedSessions.every(entry => entry.ok && entry.requested === initial);
  }

  permission(nativeId: unknown) {
    const request = this.requests.get(String(nativeId));
    this.requests.delete(String(nativeId));
    return request;
  }

  private call(tool: Json) {
    if (typeof tool.toolCallId !== "string") return;
    const current = this.calls.get(tool.toolCallId) ?? { name: "", kind: "", asked: false, reported: false };
    if (typeof tool.name === "string") current.name = tool.name;
    if (typeof tool.kind === "string") current.kind = tool.kind;
    this.calls.set(tool.toolCallId, current);
    return current;
  }

  observe = (direction: "sent" | "received", message: Readonly<Json>) => {
    const { method, id } = message;
    const params = object(message.params);
    if (direction === "sent") {
      if (method === "initialize") {
        this.permissionIds.clear();
        this.formIds.clear();
        this.openForms.clear();
        this.prompts.clear();
        this.opening.clear();
        this.resuming.clear();
        this.inflight.clear();
        this.initializes.set(id, object(params.clientCapabilities).elicitation ? "form" : "empty");
        this.inflight.set(id, "initialize");
        this.lifecycle.push("initialize");
        this.markPhase("wire:initialize:sent");
      }
      if (method === "session/new") {
        this.opening.add(id);
        this.inflight.set(id, "session/new");
        this.markPhase("wire:session/new:sent");
      }
      if (method === "session/resume") {
        this.session = params.sessionId;
        this.inflight.set(id, "session/resume");
        if (typeof params.sessionId === "string") {
          const index = this.resumedSessions.push({ requested: params.sessionId, ok: false }) - 1;
          this.resuming.set(id, index);
        }
        this.markPhase("wire:session/resume:sent");
      }
      if (method === "session/prompt") {
        this.priorCalls.push(...this.calls.values());
        this.calls.clear();
        this.toolSnapshots.clear();
        this.questionCalls.clear();
        this.forms.clear();
        this.prompts.add(id);
        this.inflight.set(id, "session/prompt");
        this.markPhase("wire:session/prompt:sent");
      }
      if (method === "session/new" || method === "session/resume" || method === "session/prompt" || method === "session/cancel") {
        this.lifecycle.push(method);
      }
      if (method === undefined && this.formIds.has(id)) {
        const action = object(message.result).action;
        this.replies.push(typeof action === "string" ? action : String(object(message.error).code));
        this.openForms.delete(id);
        const options = this.formContent.get(id);
        if (action === "accept" && options) {
          const content = object(object(message.result).content);
          const valid = Object.entries(content).every(([key, value]) => {
            if (key.endsWith("_other")) return typeof value === "string" && value === "Teal";
            const allowed = options[key];
            return !!allowed && (Array.isArray(value) ? value : [value]).every(element => typeof element === "string" && allowed.has(element));
          });
          if (valid && Object.keys(content).length > 0) this.encodedAnswers++;
          else this.shapes.add("answer_encoding");
        }
        this.formContent.delete(id);
      }
      if (method === undefined && this.permissionIds.has(id)) {
        this.replies.push("permission:" + String(object(object(message.result).outcome).outcome));
      }
      if (method === "session/cancel") {
        this.replies.push(method);
        this.markPhase("wire:session/cancel:sent");
      }
      return;
    }
    if (method === undefined) {
      const reqMethod = this.inflight.get(id);
      if (reqMethod) this.inflight.delete(id);
      const errCode = object(message.error).code;
      const numericCode = typeof errCode === "number" && Number.isSafeInteger(errCode) ? errCode : undefined;
      if (message.error !== undefined && reqMethod) {
        const code = numericCode ?? -1;
        this.rpcErrors.push({ method: reqMethod, code, elapsedMs: this.elapsedMs() });
        this.markPhase(`wire:${reqMethod}:error`, code);
      } else if (reqMethod) {
        this.markPhase(`wire:${reqMethod}:ok`);
      }
      if (this.resuming.has(id)) {
        const index = this.resuming.get(id)!;
        this.resuming.delete(id);
        const entry = this.resumedSessions[index];
        if (entry) {
          if (message.error === undefined) entry.ok = true;
          else if (numericCode !== undefined) entry.rpcCode = numericCode;
        }
      }
    }
    if (method === undefined && this.initializes.has(id)) {
      const version = object(object(message.result).agentInfo).version;
      this.versions.push({ advertisement: this.initializes.get(id)!, version: typeof version === "string" ? version : null });
      this.initializes.delete(id);
    }
    if (method === undefined && this.opening.delete(id)) {
      const created = object(message.result).sessionId;
      this.session = created;
      if (typeof created === "string" && created) this.createdSessions.push(created);
    }
    if (method === undefined && this.prompts.delete(id)) {
      if (this.openForms.size) this.turnsWithOpenForm++;
      this.pendingQuestionAtTurnEnd ||= [...this.questionCalls.values()].includes("pending");
    }
    if (method === "$/cancel_request") this.cancellations++;
    if (method === "session/update") {
      const tool = object(params.update);
      if (tool.sessionUpdate !== "tool_call" && tool.sessionUpdate !== "tool_call_update") return;
      if (typeof tool.toolCallId === "string") {
        const { sessionUpdate: _kind, ...fields } = tool;
        this.toolSnapshots.set(tool.toolCallId, { ...this.toolSnapshots.get(tool.toolCallId), ...fields });
      }
      const call = this.call(tool);
      if (!call) return;
      call.reported ||= typeof tool.status === "string";
      if (call.name === "ask_question") {
        if (tool.sessionUpdate === "tool_call") {
          if (AGY_QUESTIONS.questionTool(tool)?.shape !== "exact") this.shapes.add("question_announcement");
          if (this.prompts.size && params.sessionId === this.session) this.questionCalls.set(String(tool.toolCallId), "");
        }
        if (this.questionCalls.has(String(tool.toolCallId)) && typeof tool.status === "string") {
          this.questionCalls.set(String(tool.toolCallId), tool.status);
        }
        if (tool.sessionUpdate === "tool_call_update" && tool.status === "completed") {
          this.completedQuestionUpdates++;
          if (Object.hasOwn(tool, "content")) this.completedQuestionUpdatesWithContent++;
        }
      }
    }
    if (method === "session/request_permission") {
      this.permissionIds.add(id);
      const tool = object(params.toolCall);
      const merged = typeof tool.toolCallId === "string" ? { ...this.toolSnapshots.get(tool.toolCallId), ...tool } : tool;
      const call = this.call(merged);
      if (call && answerableTool(params)) call.asked = true;
      this.requests.set(String(id), merged);
      if (call?.name === "ask_question") {
        this.questionPermissions++;
        this.shapes.add("question_permission");
      }
      if (Object.hasOwn(params, "_meta") || (Array.isArray(params.options) && params.options.some(option => Object.hasOwn(object(option), "_meta")))) {
        this.shapes.add("permission_metadata");
      }
    }
    if (method === "elicitation/create") {
      this.formIds.add(id);
      this.openForms.add(id);
      this.totalForms++;
      this.markPhase("wire:elicitation/create:received");
      const tool = String(params.toolCallId);
      const status = this.questionCalls.get(tool);
      if (!this.prompts.size || params.sessionId !== this.session || status === undefined ||
        status === "completed" || status === "failed") this.shapes.add("form_binding");
      const count = (this.forms.get(tool) ?? 0) + 1;
      this.forms.set(tool, count);
      if (count > 1) this.shapes.add("repeat_form");
      const parsed = parseForm(params, AGY_QUESTIONS);
      if (!parsed.ok) this.shapes.add("form_" + parsed.refusal);
      else {
        const properties = object(object(params.requestedSchema).properties);
        this.formContent.set(id, Object.fromEntries(Object.entries(properties).filter(([key]) => !key.endsWith("_other")).map(([key, property]) => {
          const choice = object(property);
          const variants = choice.oneOf ?? object(choice.items).anyOf;
          return [key, new Set((Array.isArray(variants) ? variants : []).map(variant => String(object(variant).const)))];
        })));
      }
    }
  };

  evidence() {
    return {
      signature: signature([...this.priorCalls, ...this.calls.values()]),
      shapes: [...this.shapes],
      versions: this.versions,
      lifecycle: this.lifecycle,
      replies: this.replies,
      completedQuestionUpdates: this.completedQuestionUpdates,
      completedQuestionUpdatesWithContent: this.completedQuestionUpdatesWithContent,
      questionPermissions: this.questionPermissions,
      cancellations: this.cancellations,
      turnsWithOpenForm: this.turnsWithOpenForm,
      pendingQuestionAtTurnEnd: this.pendingQuestionAtTurnEnd,
      encodedAnswers: this.encodedAnswers,
      forms: this.totalForms,
      sessionNewCount: this.createdSessions.length,
      sessionResumeCount: this.resumedSessions.length,
      resumedSameSession: this.resumedSameSession(),
      rpcErrors: this.rpcErrors,
    };
  }
}
