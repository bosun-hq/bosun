// ACP `session/request_permission` as Bosun approval cards. Each request becomes one card bound to the live tool
// call; when the tool call changes, the card is cancelled and a new one bound to the new input replaces it. Every
// request gets exactly one reply: the user's decision, or `cancelled`.
import { computeBind, sameBind } from "../bind.ts";
import type { ApprovalChoice, CommandResult, Failure, RecordBody, VerifiedApproval } from "../types.ts";
import { PERMISSION_OPTIONS, tier } from "./acp.ts";
import { object, type RpcId } from "./peer.ts";

/** The run state the permission unit reads: the live tool calls by id, merged from every update. */
export interface AcpTurn {
  readonly tools: Map<string, Record<string, unknown>>;
}

export interface AcpPermissionHooks<T extends AcpTurn> {
  /** `action.server` of every card. */
  server: string;
  /**
   * `action.cwd` of every card: the working directory the runtime's session runs in, bound with the action. Absent
   * for a runtime whose cards do not carry it, whose actions are then bound exactly as before.
   */
  cwd?: string;
  /** Runtime name in the card's fallback action name and in notices. */
  displayName: string;
  /** Notice code written when a request cannot be reviewed. */
  notice: string;
  runtimeGen: string;
  /** The fields of the merged tool call that form the bound action input. */
  actionInput(toolCall: Record<string, unknown>): Record<string, unknown>;
  /** A tool call that never becomes a card: its request is answered `cancelled` and its raw data is not kept. */
  isRecallCall(toolCall: Record<string, unknown>): boolean;
  /** The refusal while managed approval rules apply, which the runtime cannot enforce; undefined otherwise. */
  managedRules(): Failure | undefined;
  /** The options a card offers, by the decision that selects each, from the request's `options`. */
  choices(options: unknown): Map<ApprovalChoice, string>;
  /**
   * A runtime that binds a card only when the full effect of the call is known: the merged tool call of a request,
   * returning false for one that cannot be reviewed. Its request is then answered `cancelled` with the notice.
   */
  bindable?(toolCall: Record<string, unknown>): boolean;
  /**
   * Presentation fields added to a card beside the bound data. They never take part in the bind. Called once for every
   * card published, a replacement included, with the tool call ID and the request it answers.
   */
  display?(toolCall: Record<string, unknown>, tool: string, id: RpcId): Record<string, unknown>;
  /**
   * Called once a request is closed: the option selected, or `cancelled`. `delivered` is false when the reply was not
   * sent (the runtime is gone) or could not be written. The request has already left the open set, so nothing this
   * hook triggers can answer it again.
   */
  answered?(tool: string, id: RpcId, outcome: "allow_once" | "reject_once" | "cancelled", toolCall: Record<string, unknown>,
    delivered: boolean): void;
  /**
   * Checked immediately before `allow_once` is written. False answers the request `cancelled` instead, and the card
   * closes as cancelled with `data.reason = "not_grantable"`.
   */
  mayGrant?(tool: string, id: RpcId): boolean;
  reply(id: RpcId, result: object): void;
  record(turn: T, kind: RecordBody["kind"], status: RecordBody["status"], data: RecordBody["data"],
    item?: string, ids?: Partial<RecordBody["native"]>): RecordBody;
  emit(record: RecordBody): void;
  newId(prefix: string): string;
  now(): number;
}

const selectable = new Map<string, ApprovalChoice>(([
  ["allow_once", "approve_once"], ["reject_once", "decline"],
] as const).filter(([kind]) => tier(PERMISSION_OPTIONS, kind) === "selected"));

/** One-time options only: the first `allow_once`, and the last `reject_once`. */
export function oneTimeChoices(values: unknown): Map<ApprovalChoice, string> {
  const options = new Map<ApprovalChoice, string>();
  for (const value of Array.isArray(values) ? values : []) {
    const option = object(value);
    const choice = typeof option.kind === "string" ? selectable.get(option.kind) : undefined;
    if (choice && typeof option.optionId === "string" && (!options.has(choice) || option.kind === "reject_once")) {
      options.set(choice, option.optionId);
    }
  }
  return options;
}

interface PendingApproval {
  id: RpcId;
  record: RecordBody;
  tool: string;
  input: object;
  options: Map<ApprovalChoice, string>;
}

export class AcpPermissions<T extends AcpTurn> {
  private pending = new Map<string, PendingApproval>();

  constructor(private readonly hooks: AcpPermissionHooks<T>) {}

  /** Handles a `session/request_permission` request of the running turn. */
  request(turn: T, id: RpcId, params: Record<string, unknown>) {
    const hooks = this.hooks;
    const { toolCallId: tool, ...input } = object(params.toolCall);
    if (hooks.managedRules()) {
      this.cancelRequest(id, typeof tool === "string" ? tool : undefined, { ...(typeof tool === "string" && turn.tools.get(tool)), ...input });
      return;
    }
    if (typeof tool === "string" && hooks.isRecallCall({ ...turn.tools.get(tool), ...input })) {
      // ACP does not authenticate native approval labels as broker registrations.
      hooks.reply(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const options = hooks.choices(params.options);
    if (typeof tool !== "string" || (!turn.tools.has(tool) && input.rawInput == null) || options.size === 0 ||
        (hooks.bindable && !hooks.bindable({ ...turn.tools.get(tool), ...input, toolCallId: tool }))) {
      hooks.emit(hooks.record(turn, "notice", "completed", {
        level: "warning", code: hooks.notice,
        text: `${hooks.displayName} did not provide a reviewable one-time permission request`,
      }));
      this.cancelRequest(id, typeof tool === "string" ? tool : undefined, { ...(typeof tool === "string" && turn.tools.get(tool)), ...input });
      return;
    }
    turn.tools.set(tool, { ...turn.tools.get(tool), ...input });
    this.publish(turn, id, tool, input, options);
  }

  /** Merges a `tool_call` or `tool_call_update` and replaces every card whose bound action it changed. */
  toolCall(turn: T, tool: string, update: Record<string, unknown>) {
    const { sessionUpdate, ...fields } = update;
    const invocation = { ...turn.tools.get(tool), ...fields };
    if (this.hooks.isRecallCall(invocation)) {
      delete invocation.rawInput;
      delete invocation.rawOutput;
      delete invocation.content;
    }
    turn.tools.set(tool, invocation);
    for (const [request, pending] of [...this.pending]) {
      if (pending.tool !== tool) continue;
      const tuple = this.tuple(turn, request, pending);
      if (sameBind(String(pending.record.data.bind), computeBind(tuple))) continue;
      this.finish(request, pending, "cancelled", { reason: "action_changed" });
      if (this.hooks.bindable && !this.hooks.bindable({ ...invocation, toolCallId: tool })) {
        this.hooks.emit(this.hooks.record(turn, "notice", "completed", {
          level: "warning", code: this.hooks.notice,
          text: `${this.hooks.displayName} did not provide a reviewable one-time permission request`,
        }));
        this.cancelRequest(pending.id, tool, invocation);
        continue;
      }
      this.publish(turn, pending.id, tool, pending.input, pending.options);
    }
  }

  /** Answers a card. `turn` is the running turn while it accepts decisions, undefined otherwise. */
  resolve(turn: T | undefined, input: VerifiedApproval): CommandResult {
    const rules = this.hooks.managedRules();
    if (rules && (input.decision === "approve_once" || input.decision === "approve_session")) {
      return { ok: false, code: "runtime_error", failure: rules };
    }
    const pending = this.pending.get(input.request);
    if (!turn || !pending) return { ok: false, code: "unknown_request" };
    const tuple = this.tuple(turn, input.request, pending);
    if (!sameBind(input.bind, computeBind(tuple))) return { ok: false, code: "bind_mismatch" };
    if (!tuple.choices.includes(input.decision)) return { ok: false, code: "choice_not_offered" };
    if (input.scope !== "once") return { ok: false, code: "scope_not_offered" };
    const cancelled = input.decision === "cancel";
    const outcome = cancelled ? "cancelled" : input.decision === "decline" ? "reject_once" : "allow_once";
    const toolCall = { ...pending.input, ...turn.tools.get(pending.tool) };
    if (outcome === "allow_once" && this.hooks.mayGrant && !this.hooks.mayGrant(pending.tool, pending.id)) {
      this.pending.delete(input.request);
      this.cancelRequest(pending.id, pending.tool, toolCall);
      this.finish(input.request, pending, "cancelled", { reason: "not_grantable" });
      return { ok: false, code: "unknown_request", message: "The request can no longer be approved" };
    }
    try {
      this.hooks.reply(pending.id, { outcome: cancelled ? { outcome: "cancelled" } :
        { outcome: "selected", optionId: pending.options.get(input.decision) } });
    } catch {
      return { ok: false, code: "runtime_error" };
    }
    // Answered: out of the open set before any hook runs, so nothing can answer it a second time.
    this.pending.delete(input.request);
    this.hooks.answered?.(pending.tool, pending.id, outcome, toolCall, true);
    this.finish(input.request, pending, cancelled ? "cancelled" : input.decision === "decline" ? "declined" : "completed",
      { resolution: { decision: input.decision, by: input.by, at: this.hooks.now() } });
    return { ok: true };
  }

  /**
   * Cancels every open card with `reason`, answering its request `cancelled` unless the runtime is gone.
   * Returns false if a reply could not be sent.
   */
  cancelAll(reason: string, reply: boolean): boolean {
    let sent = true;
    for (const [request, pending] of this.pending) {
      sent = this.close(request, pending, reason, reply) && sent;
    }
    return sent;
  }

  /** Cancels the open cards of one tool call with `reason`, answering each request `cancelled`. */
  cancelTool(tool: string, reason: string): void {
    for (const [request, pending] of this.pending) {
      if (pending.tool === tool) this.close(request, pending, reason, true);
    }
  }

  /** Closes one card: out of the open set first, then the reply, the hook and the record. False if the reply failed. */
  private close(request: string, pending: PendingApproval, reason: string, reply: boolean): boolean {
    this.pending.delete(request);
    let delivered = false;
    if (reply) {
      try {
        this.hooks.reply(pending.id, { outcome: { outcome: "cancelled" } });
        delivered = true;
      } catch { /* Reported to the caller. */ }
    }
    this.hooks.answered?.(pending.tool, pending.id, "cancelled", pending.input as Record<string, unknown>, delivered);
    this.finish(request, pending, "cancelled", { reason });
    return delivered || !reply;
  }

  /**
   * Answers a request that has no open card `cancelled`. A runtime without the `answered` hook sees a failed reply
   * throw, as before; with it, the hook learns instead whether the reply was delivered.
   */
  private cancelRequest(id: RpcId, tool: string | undefined, toolCall: Record<string, unknown>): void {
    let delivered = false;
    try {
      this.hooks.reply(id, { outcome: { outcome: "cancelled" } });
      delivered = true;
    } catch (error) {
      if (!this.hooks.answered) throw error;
    } finally {
      if (tool !== undefined) this.hooks.answered?.(tool, id, "cancelled", toolCall, delivered);
    }
  }

  private publish(turn: T, id: RpcId, tool: string, input: object, options: Map<ApprovalChoice, string>) {
    const hooks = this.hooks;
    const request = hooks.newId("apr");
    const record = hooks.record(turn, "approval_request", "waiting", { request }, hooks.newId("itm"), { item: tool, requestId: id });
    const pending: PendingApproval = { id, tool, input, options, record };
    const bind = this.tuple(turn, request, pending);
    const display = hooks.display?.({ ...input, ...turn.tools.get(tool) }, tool, id) ?? {};
    record.data = { ...display, ...bind, bind: computeBind(bind) };
    this.pending.set(request, pending);
    hooks.emit(record);
  }

  private tuple(turn: T, request: string, pending: PendingApproval) {
    const tool = this.hooks.actionInput({ ...pending.input, ...turn.tools.get(pending.tool) });
    const choices = [...pending.options.keys(), "cancel" as const];
    const scope = ["once"];
    return {
      request, type: "tool" as const, choices, scope, native: pending.record.native, runtimeGen: this.hooks.runtimeGen,
      action: {
        server: this.hooks.server, name: tool.title ?? tool.kind ?? `${this.hooks.displayName} tool`, input: tool,
        ...(this.hooks.cwd !== undefined && { cwd: this.hooks.cwd }),
      },
    };
  }

  private finish(request: string, pending: PendingApproval, status: RecordBody["status"], data: object) {
    this.pending.delete(request);
    this.hooks.emit({ ...pending.record, status, ts: this.hooks.now(), data: { ...pending.record.data, ...data } });
  }
}
