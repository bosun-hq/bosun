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
    if (hooks.managedRules()) {
      hooks.reply(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const { toolCallId: tool, ...input } = object(params.toolCall);
    if (typeof tool === "string" && hooks.isRecallCall({ ...turn.tools.get(tool), ...input })) {
      // ACP does not authenticate native approval labels as broker registrations.
      hooks.reply(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const options = hooks.choices(params.options);
    if (typeof tool !== "string" || (!turn.tools.has(tool) && input.rawInput == null) || options.size === 0) {
      hooks.emit(hooks.record(turn, "notice", "completed", {
        level: "warning", code: hooks.notice,
        text: `${hooks.displayName} did not provide a reviewable one-time permission request`,
      }));
      hooks.reply(id, { outcome: { outcome: "cancelled" } });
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
    try {
      this.hooks.reply(pending.id, { outcome: cancelled ? { outcome: "cancelled" } :
        { outcome: "selected", optionId: pending.options.get(input.decision) } });
    } catch {
      return { ok: false, code: "runtime_error" };
    }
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
      if (reply) {
        try {
          this.hooks.reply(pending.id, { outcome: { outcome: "cancelled" } });
        } catch {
          sent = false;
        }
      }
      this.finish(request, pending, "cancelled", { reason });
    }
    return sent;
  }

  private publish(turn: T, id: RpcId, tool: string, input: object, options: Map<ApprovalChoice, string>) {
    const hooks = this.hooks;
    const request = hooks.newId("apr");
    const record = hooks.record(turn, "approval_request", "waiting", { request }, hooks.newId("itm"), { item: tool, requestId: id });
    const pending: PendingApproval = { id, tool, input, options, record };
    const bind = this.tuple(turn, request, pending);
    record.data = { ...bind, bind: computeBind(bind) };
    this.pending.set(request, pending);
    hooks.emit(record);
  }

  private tuple(turn: T, request: string, pending: PendingApproval) {
    const tool = this.hooks.actionInput({ ...pending.input, ...turn.tools.get(pending.tool) });
    const choices = [...pending.options.keys(), "cancel" as const];
    const scope = ["once"];
    return {
      request, type: "tool" as const, choices, scope, native: pending.record.native, runtimeGen: this.hooks.runtimeGen,
      action: { server: this.hooks.server, name: tool.title ?? tool.kind ?? `${this.hooks.displayName} tool`, input: tool },
    };
  }

  private finish(request: string, pending: PendingApproval, status: RecordBody["status"], data: object) {
    this.pending.delete(request);
    this.hooks.emit({ ...pending.record, status, ts: this.hooks.now(), data: { ...pending.record.data, ...data } });
  }
}
