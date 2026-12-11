// What a person can do with one subtask from its card or its sidebar row, and what the signed commands behind it say back
// (protocol §5.2, §8.1a, §8.8). `task_cancel` (client form) stops or cancels the exact current attempt; `task_reopen` reopens a
// task whose start breaker is open. Pure TypeScript with no UI imports, so `bun test` covers it from tests/client-subagents.
//
// Nothing here changes a card: a command is a request to the parent writer, and the card moves only when the writer's verified
// task record does. A reply that is not the writer's exact `accepted / applied` answer to this command is never success.
import { parseTaskClientCommand, ProtocolError } from "@bosun/protocol";
import type { SubtaskBreaker, SubtaskState } from "./types";

export const TASK_CANCEL = "task_cancel";
export const TASK_REOPEN = "task_reopen";

export type TaskCancelBody = { op: typeof TASK_CANCEL; thread: string; task: string; attempt: string; origin: "user" };
export type TaskReopenBody = { op: typeof TASK_REOPEN; thread: string; task: string; attempt: string; chain: string; origin: "user" };

/** The closed client-form `task_cancel` body (the signer adds `ckpt`). The protocol parser is the single judge of its shape:
 * ids, the attempt belonging to the task, and `origin: "user"`. The body has no deadline field, so there is nothing to refresh. */
export function taskCancelBody(thread: string, task: string, attempt: string): TaskCancelBody {
  const body = parseTaskClientCommand({ op: TASK_CANCEL, thread, task, attempt, origin: "user" });
  if (body.op !== TASK_CANCEL) throw new ProtocolError("invalid", "Invalid task cancellation");
  return { op: TASK_CANCEL, thread: body.thread, task: body.task, attempt: body.attempt, origin: "user" };
}

/** The closed `task_reopen` body: the exact attempt and the breaker chain the card showed. */
export function taskReopenBody(thread: string, task: string, attempt: string, chain: string): TaskReopenBody {
  const body = parseTaskClientCommand({ op: TASK_REOPEN, thread, task, attempt, chain, origin: "user" });
  if (body.op !== TASK_REOPEN) throw new ProtocolError("invalid", "Invalid task reopen");
  return { op: TASK_REOPEN, thread: body.thread, task: body.task, attempt: body.attempt, chain: body.chain, origin: "user" };
}

// --- outcomes ----------------------------------------------------------------------------------------------------

/** How a signed task command ended, as far as this client can honestly say. Only `applied` means the writer made the change
 * durable; the card still changes only when its verified record does. */
export type TaskCommandOutcome =
  | { kind: "applied" }
  /** The task changed under the card: another attempt, a final state, a different breaker chain (`stale_attempt`). */
  | { kind: "stale" }
  /** The task is already final and nothing is retrying (`closed`). */
  | { kind: "closed" }
  /** The start breaker is not open (`breaker_not_open`). */
  | { kind: "not_open" }
  /** The previous attempt has no end proof yet (`busy`). */
  | { kind: "busy" }
  /** The thread is not known to the writer yet (`unknown_thread`). */
  | { kind: "unknown_thread" }
  /** Another machine is this thread's writer (`not_target`). */
  | { kind: "not_target" }
  /** The writer refused the body (`invalid`). */
  | { kind: "invalid" }
  /** The writer does not serve the client forms (`unsupported_op`), or this client does not know it does. */
  | { kind: "unsupported" }
  /** The writer machine is not reachable; nothing was sent. */
  | { kind: "offline" }
  /** The command may or may not have been applied (`indeterminate: delivery_unknown`, or no authenticated answer). */
  | { kind: "unknown" }
  /** The command never left this client. */
  | { kind: "not_sent" }
  /** The device list is frozen after a fork (§11.2): signing is paused until recovery. Nothing was sent. */
  | { kind: "paused" }
  /** The device list is still catching up. Nothing was sent. */
  | { kind: "behind" }
  /** The writer refused this device or its device list: a repeat cannot succeed. */
  | { kind: "refused" }
  | { kind: "failed" };

export type TaskCommandFailureKind = Exclude<TaskCommandOutcome["kind"], "applied">;

export type TaskAction = "stop" | "cancel" | "reopen";

export const taskActionLabels: Record<TaskAction, string> = { stop: "停止", cancel: "取消", reopen: "重新打开" };
export const taskActionProgress: Record<TaskAction, string> = { stop: "正在停止…", cancel: "正在取消…", reopen: "正在重新打开…" };

/** How long an applied press stays held while the card does not change. After that the control says, honestly, that nothing was
 * confirmed and can be pressed again: the body names the same attempt, and the writer answers a repeat with the original outcome. */
export const TASK_PRESS_SETTLE_MS = 30_000;
export const taskCommandUnconfirmed = "机器已记录请求，但任务状态还没有变化，没有得到确认。可以稍后再试一次。";

/** Every outcome that is not `applied`, in words that say what happened to the task and what to do. `closed` and `busy` mean
 * different things for the two commands, so those two are asked per action. Nothing from an error's own text reaches the screen. */
const failureMessages: Record<Exclude<TaskCommandFailureKind, "closed" | "busy">, string> = {
  stale: "这个子任务已经变化（有了新的尝试，或已经结束），什么都没有改动。看看卡片现在的状态再决定。",
  not_open: "这个任务的启动保护没有触发，不需要重新打开。",
  unknown_thread: "线程还没有同步完成，稍后重试。",
  not_target: "这个线程不归这台机器管理，什么都没有改动。",
  invalid: "机器拒绝了这个命令，什么都没有改动。",
  unsupported: "这台机器的版本还不支持从这里停止或重新打开子任务。",
  offline: "运行线程的机器离线，命令没有发出，恢复后再试。",
  unknown: "不确定有没有送达，机器可能仍在处理。等卡片状态变化，或稍后再试一次。",
  not_sent: "命令没有发出，请重试。",
  paused: "设备列表出现分叉，签名命令已暂停，命令没有发出。",
  behind: "设备列表还没有同步完，命令没有发出，稍后重试。",
  refused: "机器拒绝了这个设备或它的设备列表，重试也不会成功。请先检查设备状态。",
  failed: "没有成功，请重试。",
};

export function taskCommandMessage(action: TaskAction, kind: TaskCommandFailureKind): string {
  if (kind === "closed") return "这个子任务已经结束，不需要再停止或取消。";
  if (kind === "busy") {
    return action === "reopen" ? "上一次尝试还没有确认结束，确认后才能重新打开。" : "机器正忙，稍后再试。";
  }
  return Object.hasOwn(failureMessages, kind) ? failureMessages[kind] : failureMessages.failed;
}

/** Whether the person may press the control again. Each press signs a new command, and the writer answers a repeated cancel
 * with the original outcome, so trying again after `unknown` cannot stop a different attempt: the body names this one. */
export function canRetryTaskCommand(kind: TaskCommandFailureKind): boolean {
  return kind === "busy" || kind === "unknown_thread" || kind === "offline" || kind === "unknown" || kind === "not_sent" ||
    kind === "behind" || kind === "failed";
}

type Failure = { code?: unknown; result?: { outcome?: unknown; reason?: unknown } };

/**
 * Maps what a signed task command threw to an outcome. `sealed` is whether the command was signed: before that nothing can
 * have reached the writer. After it, anything that is not a signed refusal (an `indeterminate` result, no answer, a reply this
 * client could not read, a closed client) is `unknown`, never "failed": the writer may have applied it.
 */
export function taskCommandFailure(error: unknown, sealed = true): TaskCommandOutcome {
  const { code, result } = (typeof error === "object" && error !== null ? error : {}) as Failure;
  if (!sealed) {
    if (code === "fork") return { kind: "paused" };
    if (code === "list_behind") return { kind: "behind" };
    return { kind: "not_sent" };
  }
  if (result && typeof result === "object") {
    if (result.outcome === "indeterminate") return { kind: "unknown" };
    switch (result.reason) {
      case "stale_attempt": return { kind: "stale" };
      case "closed": return { kind: "closed" };
      case "breaker_not_open": return { kind: "not_open" };
      case "busy": return { kind: "busy" };
      case "unknown_thread": return { kind: "unknown_thread" };
      case "not_target": return { kind: "not_target" };
      case "invalid": return { kind: "invalid" };
      case "unsupported_op": return { kind: "unsupported" };
      case "fork": case "missing_checkpoint": case "not_client": case "wrong_account": case "list_behind": return { kind: "refused" };
      case "delivery_unknown": return { kind: "unknown" };
      default: return { kind: "failed" };
    }
  }
  // The relay refused the envelope or the connection would not take it: it never left.
  if (code === "not_sent" || code === "mailbox_full") return { kind: "not_sent" };
  return { kind: "unknown" };
}

// --- the reply ---------------------------------------------------------------------------------------------------

const REJECTIONS: ReadonlySet<string> = new Set([
  "invalid", "not_client", "unknown_thread", "not_target", "stale_attempt", "closed", "breaker_not_open", "busy", "unsupported_op",
  "unavailable", "internal_error", "missing_checkpoint", "wrong_account", "fork", "target_not_revoked",
]);
const ACCEPTED_FIELDS = ["op", "replyTo", "outcome", "disposition", "thread", "at", "ckpt"];
const REJECTED_FIELDS = ["op", "replyTo", "outcome", "reason", "at", "ckpt"];
const INDETERMINATE_FIELDS = [...REJECTED_FIELDS, "thread"];
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export type TaskCommandReply =
  | { outcome: "accepted"; disposition: "applied"; replyTo: string; at: number; thread: string }
  | { outcome: "rejected"; reason: string; replyTo: string; at: number }
  | { outcome: "indeterminate"; reason: "delivery_unknown"; replyTo: string; at: number; thread?: string };

/**
 * Strict reader of the writer's reply to `task_cancel`, `task_reopen` or `task_retry` (§5.5): success is `accepted / applied`
 * with the parent `thread` of the request and no other field; a rejection carries exactly the common fields; the one
 * indeterminate answer is `delivery_unknown`. Anything else is `invalid`, and the caller treats it as uncertain, never as
 * success. `reasons` are the rejection reasons the command can carry; any other reason reads as `internal_error`.
 */
export function parseTaskCommandReply(body: Record<string, unknown>, thread: string | undefined, reasons: ReadonlySet<string> = REJECTIONS): TaskCommandReply {
  const { replyTo, outcome, at } = body;
  const fields = outcome === "accepted" ? ACCEPTED_FIELDS : outcome === "rejected" ? REJECTED_FIELDS : INDETERMINATE_FIELDS;
  if (body.op !== "command_result" || typeof replyTo !== "string" || !ID.test(replyTo) || !Number.isSafeInteger(at) || (at as number) < 0 ||
      (outcome !== "accepted" && outcome !== "rejected" && outcome !== "indeterminate") ||
      Object.keys(body).some(key => !fields.includes(key))) {
    throw new ProtocolError("invalid", "Invalid task command reply");
  }
  const common = { replyTo, at: at as number };
  if (outcome === "accepted") {
    if (body.disposition !== "applied" || !thread || body.thread !== thread) throw new ProtocolError("invalid", "Unexpected task command outcome");
    return { ...common, outcome, disposition: "applied", thread };
  }
  if (outcome === "rejected") {
    if (typeof body.reason !== "string" || !ID.test(body.reason)) throw new ProtocolError("invalid", "Invalid task command reason");
    return { ...common, outcome, reason: reasons.has(body.reason) ? body.reason : "internal_error" };
  }
  if (body.reason !== "delivery_unknown" || (body.thread !== undefined && body.thread !== thread)) {
    throw new ProtocolError("invalid", "Unexpected task command outcome");
  }
  return { ...common, outcome, reason: "delivery_unknown", ...(thread !== undefined && body.thread === thread && { thread }) };
}

// --- which controls a subtask offers -----------------------------------------------------------------------------

export type SubtaskControl = { action: TaskAction; label: string };

export type ControlInput = {
  state: SubtaskState;
  task?: string | undefined;
  attempt?: string | undefined;
  breaker?: SubtaskBreaker | undefined;
  /** The source has the signed ports at all. */
  port: boolean;
  /** The parent thread's writer advertises `taskOrchestrationV1: true` and is reachable. */
  capable: boolean;
  /** The thread is writable: not imported, not revoked, not a read-only source. */
  writable: boolean;
  connected: boolean;
};

/** A running (or lost) attempt is stopped; work that was never sent, never started, or paused at a usage limit is cancelled. */
export function cancelAction(state: SubtaskState): "stop" | "cancel" | undefined {
  switch (state) {
    case "running": case "stalled": return "stop";
    case "queued": case "not_delivered": case "blocked": case "blocked_failed": case "paused": return "cancel";
    default: return undefined;
  }
}

/**
 * The controls of one subtask, in the board's order. A control exists only for the exact current attempt (the record has a
 * valid task and attempt), on a writable thread whose writer serves the commands, while the connection is up. A state that
 * the signed commands do not cover (waiting for a decision, cancelling, final) has none: the board draws its own controls there.
 */
export function subtaskControls(input: ControlInput): SubtaskControl[] {
  if (!input.port || !input.capable || !input.writable || !input.connected || !input.task || !input.attempt) return [];
  if (!input.attempt.startsWith(`${input.task}.`)) return [];
  const action = cancelAction(input.state);
  if (action) return [{ action, label: taskActionLabels[action] }];
  if (input.state === "failed" && input.breaker?.state === "open" && input.breaker.chain) return [{ action: "reopen", label: taskActionLabels.reopen }];
  return [];
}

// --- what the card remembers about a press -----------------------------------------------------------------------

/** What this client remembers of one press: tied to the attempt and state it was made for, so it never outlives them. */
export type PressEntry = { key: string; phase: "busy" | "applied" | "failed"; action: TaskAction; message?: string; retry?: boolean };

/** The identity of what the person saw when pressing: a later attempt or a different state is a different card. */
export function pressKey(subtask: { attempt?: string | undefined; state: SubtaskState; breaker?: SubtaskBreaker | undefined }): string {
  return [subtask.attempt ?? "", subtask.state, subtask.breaker?.chain ?? ""].join("|");
}

/** The entry that still describes this subtask, or undefined once its attempt, state or chain moved on. */
export function livePress(entry: PressEntry | undefined, subtask: Parameters<typeof pressKey>[0]): PressEntry | undefined {
  return entry && entry.key === pressKey(subtask) ? entry : undefined;
}
