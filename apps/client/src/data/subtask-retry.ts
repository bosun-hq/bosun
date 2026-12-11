// 重试 on a subtask whose current attempt ended without a result (protocol §5.2, §5.5, §8.8 "User retry"): what the card must
// carry for the control to exist, when the control is shown, what the confirmation says, the signed `task_retry` body, and the
// words of every answer. Pure TypeScript with no UI imports, so `bun test` covers it from tests/client-subagents; the desktop
// card, the 任务 view and the phone card all read this one module.
//
// The parent writer publishes `retry: { used, limit, mode, action }` beside `contextSent` on the task card. The client never
// forms or resolves an action: it validates the published one with the shared strict parsers, checks it against the card it is
// on, and signs the digest of exactly that action. A card whose `retry` does not validate keeps everything else; it only has no
// 重试. Nothing here changes a card: after an accepted retry the card moves when the writer's verified record does.
import {
  commandDigest, isImplementedProfile, normalizePermissionMode, parseAnyRetryAction, parseTaskClientCommand, ProtocolError, retryActionDigest,
  TASK_USER_RETRY_LIMIT, type PermissionMode, type RecordBody, type RetryAction, type RetryActionV2, type WorkspaceView,
} from "@bosun/protocol";
import { retryProfileLines } from "./native-profiles";
import { MODE_LABEL } from "./permissions";
import { taskCommandFailure, taskCommandMessage, type TaskCommandFailureKind } from "./subtask-actions";
import { subtaskReasonText } from "./subtask-copy";
import { contextFromTask } from "./subtask-records";
import type { SubtaskBreaker, SubtaskState } from "./types";
import { SUBTASK_PROFILE_RUNTIME } from "./runtime-registry";

export const TASK_RETRY = "task_retry";

/** The ended states a user retry covers (§8.8). `done` and `declined` never get one. */
export const RETRYABLE_STATES: ReadonlySet<SubtaskState> = new Set(["failed", "cancelled", "not_started"]);

/** The card's validated retry offer, with what the client derived from it: the digest it signs and the exact text it reuses. */
export type SubtaskRetry = {
  used: number;
  limit: number;
  /** The ended attempt's effective mode: the ceiling the command signs. */
  mode: PermissionMode;
  /** Version 1, or version 2 for an attempt that runs under a subtask profile (it names the profile, §8.8). */
  action: RetryAction | RetryActionV2;
  /** `commandDigest(action)`, recomputed here: the `action` field of the command. */
  digest: string;
  /** `contextSent.text`, whose digest is `action.text`. */
  text: string;
};

/** What the parent thread's records add to an offer for the confirmation. */
export type SubtaskRetryContext = {
  /** Turns the parent thread ran after the attempt ended. */
  turnsSince: number;
  /** The title of a sibling task with the same title or text that completed after the attempt ended. */
  duplicate?: string;
  /** The ended attempt's `reason` code, as its card records it. */
  reason?: string;
};

export type SubtaskRetryView = SubtaskRetry & SubtaskRetryContext;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * The card's `retry`, or undefined when there is none or it cannot be trusted: the closed parsers must accept it, the limit is the
 * contract's, and the action must describe this card exactly — its parent thread, task, attempt, target machine, runtime, project
 * and workspace, and the digest of the very text the card says was sent (§8.8 "Encrypted task projection").
 */
export function subtaskRetryOf(body: RecordBody, parent: string): SubtaskRetry | undefined {
  if (body.kind !== "task" || !Object.hasOwn(body.data, "retry")) return;
  let retry: { used: number; limit: number; mode: PermissionMode; action: RetryAction | RetryActionV2 };
  try { retry = parseRetryOffer(body.data.retry); } catch { return; }
  const { used, limit, mode, action } = retry;
  const context = contextFromTask(body);
  if (!context || context.refs.length || context.attachments.length) return;
  const data = body.data;
  const target = object(data.target);
  const isolation = data.isolation === undefined ? "shared" : data.isolation;
  if (action.thread !== parent || action.task !== data.task || action.from !== data.attempt ||
      action.target !== target.machine || action.runtime !== target.runtime || action.project !== target.project ||
      action.workspace !== isolation || commandDigest(context.text) !== action.text) return;
  return { used, limit, mode, action, digest: retryActionDigest(action), text: context.text };
}

/**
 * The card's `retry`, with either action version: the four closed fields of version 1, and an action that the shared strict
 * parsers accept as version 1, or as version 2 naming a subtask profile this client knows and can show. A profile this client
 * does not know fails here, so its card keeps everything except 重试.
 */
function parseRetryOffer(value: unknown): { used: number; limit: number; mode: PermissionMode; action: RetryAction | RetryActionV2 } {
  const invalid = () => new ProtocolError("invalid", "invalid retry offer");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const offer = value as Record<string, unknown>;
  const keys = Object.keys(offer);
  if (keys.length !== 4 || !["used", "limit", "mode", "action"].every(key => keys.includes(key))) throw invalid();
  const { used, limit, mode } = offer;
  if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0 || limit !== TASK_USER_RETRY_LIMIT || used >= limit ||
      typeof mode !== "string" || normalizePermissionMode(mode) !== mode) throw invalid();
  const action = parseAnyRetryAction(offer.action);
  if (action.v === 2 && !isImplementedProfile(action.profile)) throw invalid();
  return { used, limit, mode: mode as PermissionMode, action };
}

/**
 * What the parent thread did after the attempt ended, from its own records: how many turns it ran (`run` records written after
 * the card's state began), and whether a sibling task with the same title or the same text has completed since. A same-titled
 * task is only possibly the same work, and the confirmation says so.
 */
export function retryContextOf(items: Iterable<RecordBody>, card: RecordBody, titleOf: (body: RecordBody) => string): SubtaskRetryContext {
  const ended = card.ts;
  const title = typeof card.data.title === "string" ? card.data.title.trim() : "";
  const sent = contextFromTask(card)?.text;
  let turnsSince = 0;
  let duplicate: string | undefined;
  for (const body of items) {
    if (body.kind === "run" && body.ts > ended) turnsSince += 1;
    if (duplicate !== undefined || body.kind !== "task" || body.item === card.item || body.data.task === card.data.task ||
        body.data.state !== "done" || !(body.ts > ended)) continue;
    const otherTitle = typeof body.data.title === "string" ? body.data.title.trim() : "";
    const otherText = contextFromTask(body)?.text;
    if ((title && otherTitle === title) || (sent !== undefined && otherText === sent)) duplicate = titleOf(body);
  }
  return { turnsSince, ...(duplicate !== undefined && { duplicate }),
    ...(typeof card.data.reason === "string" && { reason: card.data.reason }) };
}

// --- the control ---------------------------------------------------------------------------------------------------

/** What a surface knows of the card it draws: the in-thread card's item, or the parent's summary row. */
export type SubtaskCardRef = {
  id: string;
  state: SubtaskState;
  task?: string | undefined;
  attempt?: string | undefined;
  breaker?: SubtaskBreaker | undefined;
};

export type RetryControlInput = {
  parent: string;
  state: SubtaskState;
  task?: string | undefined;
  attempt?: string | undefined;
  breaker?: SubtaskBreaker | undefined;
  /** The offer of the task's current card (the parent's summary row), when it has one. */
  retry?: SubtaskRetry | undefined;
  /** The card is the task's current attempt. */
  current: boolean;
  /** The source has the signed retry port. */
  port: boolean;
  /** The parent thread's writer advertises `taskUserRetry: true` and is reachable. */
  capable: boolean;
  /** The thread is writable on this device: not imported, not revoked, not a read-only source. */
  writable: boolean;
  connected: boolean;
  /** A result message of this attempt still waits in the parent thread's queue. */
  resultQueued: boolean;
};

export type RetryControl = {
  label: string;
  /** `used/limit`, shown beside the control. */
  count: string;
  /** Why the control is shown but cannot be pressed now. */
  disabled?: string;
};

export const RETRY_LABEL = "重试";
export const RETRY_PROGRESS = "正在重试…";
export const retryQueuedResultText = "这次尝试的结果还在线程队列里等着交给 agent，交出之后才能重试。";

/** Whether an offer still describes this card: the same parent thread, task and attempt. */
export function retryMatches(retry: SubtaskRetry, card: { parent: string; task?: string | undefined; attempt?: string | undefined }): boolean {
  return retry.action.thread === card.parent && retry.action.task === card.task && retry.action.from === card.attempt &&
    retry.used < retry.limit && retryActionDigest(retry.action) === retry.digest && commandDigest(retry.text) === retry.action.text;
}

/**
 * 重试 for one card, or undefined when it has none. Every gate of the other subtask controls holds (a writable thread, the
 * connection up, the source's port), and the writer advertises `taskUserRetry`; the card is the task's current attempt in an
 * ended state the contract covers, its offer matches it and has a retry left. An open start breaker shows 重新打开 instead.
 */
export function subtaskRetryControl(input: RetryControlInput): RetryControl | undefined {
  const { retry } = input;
  if (!input.port || !input.capable || !input.writable || !input.connected || !input.current || !retry ||
      !input.task || !input.attempt || !input.attempt.startsWith(`${input.task}.`)) return;
  if (input.breaker?.state === "open" || !RETRYABLE_STATES.has(input.state)) return;
  if (!retryMatches(retry, input)) return;
  return {
    label: RETRY_LABEL, count: `${retry.used}/${retry.limit}`,
    ...(input.resultQueued && { disabled: retryQueuedResultText }),
  };
}

// --- the confirmation --------------------------------------------------------------------------------------------

export type RetryConfirmationInput = {
  retry: SubtaskRetryView;
  /** The target machine's name (never its id). */
  machine: string;
  /** The project's name on that machine (never its id). */
  project: string;
  /** The runtime's name. */
  runtime: string;
  /** The ended attempt's worktree as its child thread records it, when this client has it. */
  earlier?: WorkspaceView;
  /** The ended attempt's `reason` code. */
  reason?: string;
};

export type RetryConfirmation = {
  title: string;
  /** One fact per line, in reading order. */
  lines: string[];
  /** For a version-2 action: what the profile means, said in full before the signature that consents to it. */
  statement?: string[];
  /** Said apart from the facts: something the person may want to check before retrying. */
  warnings: string[];
  /** For a worktree: the whole object ID the lines name the start of, shown on expand. */
  base?: string;
  textLabel: string;
  text: string;
  /** The first part of `text` shown before it is expanded; equal to `text` when it is short. */
  preview: string;
  truncated: boolean;
  confirm: string;
  cancel: string;
};

/** How much of the task text the confirmation shows before 展开全文. */
export const RETRY_TEXT_PREVIEW_CHARS = 600;
export const RETRY_TEXT_PREVIEW_LINES = 12;

/**
 * What a retry in a new worktree starts from, what would keep it from starting, and what its checks cannot see (§8.8). The
 * ID is called an object's, never a commit's: it may name an annotated tag, and this client does not read the target's
 * repository.
 */
function worktreeLines(base: string, earlier: WorkspaceView | undefined): string[] {
  return [
    `工作区：新的工作树。启动前会检查它位于 ID 为 ${base.slice(0, 12)} 的对象所指的提交（这个对象是提交本身，或指向提交的附注标签），检查通过后才启动。`,
    "以下任一情况下，这次尝试不会启动，但这次重试的次数仍会计入：那台机器的仓库里没有 ID 恰好是它的对象；启动前的检查发现新工作树和这个提交不一致（包括未提交或未跟踪的改动）；无法确认新工作树是干净的，例如索引里有被标记为隐藏的文件（稀疏检出排除了部分文件时就会这样），或检查没能完成。",
    "这些检查是依次进行的。如果其他程序在检查期间或之后改动工作树（例如切换到另一个干净的提交），检查可能发现不了，运行时看到的内容就可能和这个提交不同。",
    earlierWorktreeLine(earlier),
  ];
}

function earlierWorktreeLine(earlier: WorkspaceView | undefined): string {
  if (!earlier) return "上一次尝试的工作树（如果有）保持原样，这次重试不会改动或删除它。";
  if (earlier.state === "cleaned") return "上一次尝试的工作树已经清理。";
  if (earlier.state === "kept" && earlier.cleanupBlockers?.some(blocker => blocker !== "unverified")) {
    return "上一次尝试的工作树里还有改动，它们留在原处，不会带到新的工作树。";
  }
  return "上一次尝试的工作树保持原样，按它自己的清理计划处理。";
}

/** The first lines of a text, at most `chars` characters and `lines` lines, and whether anything was left out. */
export function boundedText(text: string, chars = RETRY_TEXT_PREVIEW_CHARS, lines = RETRY_TEXT_PREVIEW_LINES): { preview: string; truncated: boolean } {
  const kept = text.split("\n").slice(0, lines).join("\n");
  const points = [...kept];
  const preview = points.length > chars ? `${points.slice(0, chars).join("")}…` : kept;
  return { preview, truncated: preview !== text };
}

/**
 * Everything the confirmation says, in Chinese, from the validated offer only: where it runs, what is reused verbatim, what the
 * approval covers and what it does not, the count and its rule, what happened in the thread since, and how the result travels.
 */
export function retryConfirmation(input: RetryConfirmationInput): RetryConfirmation {
  const { retry, machine, project, runtime } = input;
  const { action } = retry;
  const model = action.modelSource === "sent"
    ? `模型：${action.model}，与上一次尝试指定的相同。`
    : `模型：${action.model}，是 ${machine} 上 ${runtime} 当前的默认模型。上一次尝试没有指定模型，这次会明确指定它，可能与上一次实际使用的模型不同。`;
  const base = action.workspace === "worktree" ? action.base ?? "" : undefined;
  const workspace = base === undefined
    ? ["工作区：直接在这个项目的目录里工作（共享工作区）。上一次尝试在目录里留下的文件改动不会被撤销。"]
    : worktreeLines(base, input.earlier);
  // A version-2 action names the profile the new attempt runs under: the confirmation says what it means, and signing it is the
  // source consent for exactly that attempt (§8.8).
  const profiled = action.v === 2 ? retryProfileLines(action.profile, machine) : undefined;
  const lines = [
    `在 ${machine} 上用 ${runtime} 重新运行这个任务，作为一次新的尝试。`,
    ...(profiled?.lines ?? []),
    `项目：${project}。这次批准的是 ${machine} 上以这个项目登记的目录，Bosun 不核对它是否还是上一次的同一个目录或检出。`,
    model,
    "运行时会自行解析模型名，并为每次尝试重新生成自己的指令。",
    ...workspace,
    profiled
      ? `权限：「需审批」。${SUBTASK_PROFILE_RUNTIME.profile.name}只在需审批下运行；这个线程当前的模式或目标机器的策略更严时，这次重试不会运行。`
      : `权限：最多「${MODE_LABEL[retry.mode]}」。这个线程当前的模式或目标机器的策略可能让它更严格，不会更宽。`,
    ...(action.returns !== null ? ["需要返回与上一次相同格式的结构化结果。"] : []),
    "重试在新的子线程里进行，不会接续上一次尝试的子线程：那里的对话和进度不会带过来，也不带附件、引用或其他任务的结果。",
    `这是第 ${retry.used + 1} 次重试，每个任务最多 ${retry.limit} 次（已用 ${retry.used}/${retry.limit}）。机器接受重试时就计数，之后即使目标机器拒绝、新的尝试失败或被取消，也不会退回。`,
    "结果会在父线程可以接收时交给 agent，最多交一次；agent 也可以自己查询任务状态。",
  ];
  const reason = input.reason ?? retry.reason;
  const warnings = [
    // A carried first turn of unknown delivery may have run in part (§8.8).
    ...(reason === "delivery_unconfirmed" ? ["上一次尝试可能已经执行过。"] : []),
    ...(base !== undefined && (reason === "invalid_base" || reason === "not_a_repo")
      ? ["上一次尝试在那台机器上无法使用这个 ID 或项目。"] : []),
    retry.turnsSince > 0 ? `上一次尝试结束后，父线程已经运行了 ${retry.turnsSince} 个回合。` : "上一次尝试结束后，父线程还没有运行新的回合。",
    ...(retry.duplicate !== undefined
      ? [`之后有一个标题或内容相同的子任务已经完成（“${retry.duplicate}”），这次重试可能是重复的。`] : []),
  ];
  const { preview, truncated } = boundedText(retry.text);
  return {
    title: profiled ? `用 ${SUBTASK_PROFILE_RUNTIME.profile.name}重试这个子任务？` : "重试这个子任务？", lines, warnings,
    ...(profiled && { statement: profiled.statement }), ...(base !== undefined && { base }), textLabel: "任务内容（与上一次完全相同，原样再发一次）", text: retry.text, preview, truncated,
    confirm: RETRY_LABEL, cancel: "取消",
  };
}

// --- the command -------------------------------------------------------------------------------------------------

export type TaskRetryBody = {
  op: typeof TASK_RETRY; thread: string; task: string; attempt: string; action: string; mode: PermissionMode; origin: "user";
};

/** The closed `task_retry` body (the signer adds `ckpt`): the exact ended attempt, the digest of the action the card published,
 * and the card's mode as the ceiling. The protocol parser is the single judge of its shape. */
export function taskRetryBody(thread: string, task: string, attempt: string, action: string, mode: PermissionMode): TaskRetryBody {
  const body = parseTaskClientCommand({ op: TASK_RETRY, thread, task, attempt, action, mode, origin: "user" });
  if (body.op !== TASK_RETRY) throw new ProtocolError("invalid", "Invalid task retry");
  return { op: TASK_RETRY, thread: body.thread, task: body.task, attempt: body.attempt, action: body.action, mode: body.mode, origin: "user" };
}

/** The reasons a `task_retry` reply may carry (§5.5): everything else is read as `internal_error`. */
export const TASK_RETRY_REJECTIONS: ReadonlySet<string> = new Set([
  "invalid", "not_client", "unknown_thread", "not_target", "read_only_thread", "busy", "unsupported_op", "stale_attempt", "closed",
  "breaker_open", "retry_limit", "bind_mismatch", "read_only", "child_spawn_denied", "unknown_target", "policy_rejected",
  "runtime_unavailable", "unsupported_target", "unknown_project", "queue_full", "too_large", "fork", "unavailable",
  "internal_error", "missing_checkpoint", "wrong_account", "list_behind",
  // A reassign (§8.8).
  "dispatch_unknown", "carry_secret", "same_runtime",
]);

/** Reasons only a retry has, each said in its own words. */
type RetryReasonKind =
  | "retry_limit" | "queue_full" | "breaker_open" | "read_only" | "child_spawn_denied" | "unknown_target" | "policy_rejected"
  | "runtime_unavailable" | "unsupported_target" | "unknown_project" | "too_large" | "read_only_thread" | "internal_error";

export type TaskRetryFailureKind = Exclude<TaskCommandFailureKind, "not_open"> | RetryReasonKind
  /** The published action no longer matches (`bind_mismatch`), or the card changed before anything was signed. */
  | "changed";

export type TaskRetryOutcome = { kind: "applied" } | { kind: TaskRetryFailureKind };

const RETRY_REASONS: ReadonlySet<string> = new Set<RetryReasonKind>([
  "retry_limit", "queue_full", "breaker_open", "read_only", "child_spawn_denied", "unknown_target", "policy_rejected",
  "runtime_unavailable", "unsupported_target", "unknown_project", "too_large", "read_only_thread", "internal_error",
]);

/** Maps what a signed `task_retry` threw to an outcome, as `taskCommandFailure` does for the other task commands; the reasons only
 * a retry has keep their own kind, and `bind_mismatch` means the card's action changed. */
export function taskRetryFailure(error: unknown, sealed = true): TaskRetryOutcome {
  const reason = sealed && typeof error === "object" && error !== null
    ? (error as { result?: { outcome?: unknown; reason?: unknown } }).result : undefined;
  if (reason && typeof reason === "object" && reason.outcome === "rejected") {
    if (reason.reason === "bind_mismatch") return { kind: "changed" };
    if (typeof reason.reason === "string" && RETRY_REASONS.has(reason.reason)) return { kind: reason.reason as RetryReasonKind };
  }
  const outcome = taskCommandFailure(error, sealed);
  return outcome.kind === "applied" || outcome.kind === "not_open" ? { kind: "failed" } : outcome;
}

const retryMessages: Record<RetryReasonKind | "changed" | "stale" | "closed" | "busy" | "unsupported" | "unknown", string> = {
  changed: "任务的重试内容已经变化，这次没有重试。卡片会更新为最新内容，看过之后再决定。",
  stale: "这个子任务已经变化（有了新的尝试，或状态已经不同），这次没有重试。看看卡片现在的状态再决定。",
  closed: "这个子任务现在的状态不能重试，什么都没有改动。",
  busy: "机器暂时不能重试：上一次尝试还没有确认结束，或它的结果正在交给 agent。稍后再试。",
  unsupported: "这台机器的版本还不支持从这里重试子任务。",
  unknown: "不确定重试有没有送达，机器可能仍在处理。等卡片出现新的尝试；一直没有变化再试一次。",
  retry_limit: "这个任务的重试次数已经用完。",
  queue_full: "排队的子任务太多，这次没有重试，也没有用掉重试次数。有空位后再试。",
  breaker_open: "这个任务的启动保护已经触发，需要先重新打开，不能直接重试。",
  read_only: "这个线程现在是只读模式，不能派出子任务，这次没有重试。",
  child_spawn_denied: "这个线程本身是子任务，机器不允许它再派出子任务，这次没有重试。",
  unknown_target: "目标机器已经移除或不再可用，这次没有重试。",
  policy_rejected: `${subtaskReasonText("policy_rejected") ?? "目标机器的策略拒绝了这个任务"}，这次没有重试。`,
  runtime_unavailable: "目标机器上的运行时或这个模型现在不可用，这次没有重试。",
  unsupported_target: "目标机器的版本不再支持子任务，这次没有重试。",
  unknown_project: "目标机器上已经没有登记这个项目，这次没有重试。",
  too_large: `${subtaskReasonText("too_large") ?? "任务内容太大，没有发送"}，这次没有重试。`,
  read_only_thread: "这是导入的历史线程，不能从这里重试。",
  internal_error: "机器处理重试时出错，什么都没有改动，也没有用掉重试次数。可以再试一次。",
};

/** The words for a retry that did not happen. Kinds the other task commands share keep their words. */
export function taskRetryMessage(kind: TaskRetryFailureKind): string {
  return Object.hasOwn(retryMessages, kind) ? retryMessages[kind as keyof typeof retryMessages] : taskCommandMessage("reopen", kind as TaskCommandFailureKind);
}

/** Whether the control comes back after this answer. Each press signs a new command id, and a retry that was already applied
 * makes the attempt stale, so a press after an uncertain answer can never start two attempts. A changed card brings the control
 * back by itself, with its new action. */
export function canRetryAgain(kind: TaskRetryFailureKind): boolean {
  return kind === "busy" || kind === "unknown_thread" || kind === "offline" || kind === "unknown" || kind === "not_sent" ||
    kind === "behind" || kind === "failed" || kind === "internal_error" || kind === "queue_full";
}

// --- what the card remembers about a press -----------------------------------------------------------------------

export type RetryPress = { key: string; phase: "busy" | "applied" | "failed"; message?: string; again?: boolean };

/** The identity of what the person confirmed: a later attempt, a different state or a different action is a different card. */
export function retryPressKey(subtask: { attempt?: string | undefined; state: SubtaskState }, retry: Pick<SubtaskRetry, "digest" | "used"> | undefined): string {
  return [subtask.attempt ?? "", subtask.state, retry?.digest ?? "", retry?.used ?? ""].join("|");
}
