import { runtimeLimitIsCurrent } from "@bosun/identity";
import { parseFailure, parseLimit, parseLimitRecord, type LimitState, type RecordBody } from "@bosun/protocol";
import type {
  LimitResumeInput, Machine, NoticeItem, RuntimeLabel, SubtaskItem, ThreadId, ThreadSummary, TimelineItem, UsageLimitWindow, UsagePause,
} from "../types.ts";
import { untilText } from "./limit-reset.ts";
import { clockText, resetText } from "./reset-time.ts";
import { runtimeById, runtimeShort, visibleMachineRuntimes } from "./runtime-visibility.ts";
import { limitedDisplayReset, quotaStaleText } from "./status.ts";

/** What the clients say about work that is paused at a usage limit (`docs/protocol.md` §5.7), and what they offer for it. */

/** The reminder shows at this share used. */
const NEAR_LIMIT = 0.9;
/** Resets further away than this are not waited for. */
const LONG_RESET_MS = 12 * 60 * 60_000;

// ── reading ──────────────────────────────────────────────────────────────────

const windowOf = (window: LimitState["window"]): UsageLimitWindow =>
  window.kind === "other" || window.kind === "unknown" ? window.slot ?? "unknown" : window.kind;

const pauseOf = (limit: LimitState, since: number): UsagePause => ({
  pauseId: limit.pauseId, account: limit.account, window: windowOf(limit.window), resetAt: limit.resetAt,
  autoResume: limit.autoResume, resumeAt: limit.resumeAt, postponed: limit.postponed, since,
  ...(limit.dispatch && { deliveryUnknown: true as const }),
});

/** The pause that a `limit` record states, null when it states none, undefined when it cannot be read. */
export function readThreadPause(record: unknown): UsagePause | null | undefined {
  try {
    const { run, data, status, ts } = parseLimitRecord(record);
    return status === "waiting" ? { ...pauseOf(data, ts), run: run! } : null;
  } catch {
    return undefined;
  }
}

/** The pause of the current attempt of a task card. */
export function readAttemptPause(limit: unknown, attempt: string | undefined, since: number): UsagePause | undefined {
  try {
    const data = parseLimit(limit);
    return attempt !== undefined && data.attempt === attempt ? { ...pauseOf(data, since), attempt } : undefined;
  } catch {
    return undefined;
  }
}

/** The row of a run that stopped at a usage limit, or null for any other run. */
export function usageLimitNotice(record: Pick<RecordBody, "item" | "run" | "status" | "data" | "ts">): NoticeItem | null {
  if (record.status !== "failed" || record.data?.failure === undefined) return null;
  // The thread can go on with another agent, so the row keeps the one that was stopped.
  const runtime = runtimeById(record.data.runtime)?.label;
  try {
    const failure = parseFailure(record.data.failure);
    if (failure.class !== "usage_limit") return null;
    const { endedAt } = record.data;
    const at = typeof endedAt === "number" && Number.isFinite(endedAt) ? endedAt : record.ts;
    return {
      kind: "notice", id: `${record.item}:limit`, code: "usage_limited", tone: "warning", title: "已达到用量上限，这一轮已暂停", body: "", quiet: true, ts: at, ...(runtime && { runtime }),
      limit: {
        run: record.run ?? record.item, account: failure.account, window: windowOf(failure.window), resetAt: failure.resetAt,
        ...(failure.message.trim() && { message: failure.message }),
      },
    };
  } catch {
    return null;
  }
}

// ── words ────────────────────────────────────────────────────────────────────

/** 会话（5 小时）, 每周, 主窗口; 用量 where nobody said which. */
export const limitWindowLabel = (window: UsageLimitWindow): string =>
  ({ five_hour: "会话（5 小时）", weekly: "每周", primary: "主窗口", secondary: "次窗口", unknown: "用量" })[window];

const windowShort = (window: UsageLimitWindow): string =>
  ({ five_hour: "5 小时窗口", weekly: "每周", primary: "主窗口", secondary: "次窗口", unknown: "" })[window];

/** `16:19 因 Claude 用量上限暂停 · 已排定 18:00 自动继续`. `live` is the pause of the thread now: its schedule is the current one. */
export function limitNoticeLine(item: NoticeItem, threadRuntime: string, live: UsagePause | undefined, now: number): string {
  const current = live && live.run === item.limit?.run ? live : undefined;
  const resetAt = current ? current.resetAt : item.limit?.resetAt ?? null;
  const next = resetAt === null ? "重置时间未知，不会自动继续"
    : current?.autoResume ? `已排定 ${resetText(resetAt, now)} 自动继续` : `${resetText(resetAt, now)} 重置`;
  return `${clockText(item.ts)} 因 ${runtimeShort(item.runtime ?? threadRuntime)} 用量上限暂停 · ${next}`;
}

/** What else the same account paused, here and in other threads. */
export function pausedWith(threads: readonly ThreadSummary[], subtasks: readonly SubtaskItem[], threadId: ThreadId, account: string): string {
  const paused = subtasks.filter(task => task.state === "paused" && task.usagePause?.account === account);
  const here = paused.filter(task => task.parentThreadId === threadId).length;
  const others = new Set([
    ...paused.filter(task => task.parentThreadId !== threadId).map(task => task.parentThreadId),
    ...threads.filter(thread => thread.id !== threadId && !thread.parentThreadId && thread.usagePause?.account === account).map(thread => thread.id),
  ]).size;
  return [here > 0 && `本线程 ${here} 个子任务`, others > 0 && `其他线程 ${others} 个`].filter(Boolean).join(" · ") || "只有这个线程";
}

/** The mark on the row of a thread that waits for its reset, or whose subtasks do. */
export function limitMark(thread: ThreadSummary, subtasks: readonly SubtaskItem[], now: number): { text: string; label: string; gauge: boolean } | null {
  const pause = thread.usagePause;
  if (pause) {
    const when = resetText(pause.autoResume ? pause.resumeAt : pause.resetAt, now);
    return { text: when, label: `因用量暂停，${when}${pause.autoResume ? "自动继续" : "重置"}`, gauge: true };
  }
  const count = subtasks.filter(task => task.parentThreadId === thread.id && task.state === "paused").length;
  return count > 0 ? { text: `${count} 暂停`, label: `${count} 个子任务因用量暂停`, gauge: false } : null;
}

// ── the strip on the composer ────────────────────────────────────────────────

export type LimitStrip = {
  kind: "near" | "limited" | "scheduled" | "postponed" | "ready";
  title: string;
  detail: string;
  /** What a dismissed reminder is remembered by. */
  key?: string;
  /** Absent while only the machine reports that the account is limited. */
  pause?: UsagePause;
};

/** What the machine last reported about the account that this agent uses there. */
function accountLimits(machine: Machine | null | undefined, runtime: RuntimeLabel, now: number) {
  const row = machine?.online && !machine.presenceUnknown
    ? visibleMachineRuntimes(machine).find(({ id }) => runtimeById(id)?.label === runtime) : undefined;
  const windows = row?.login === "logged_in" ? row.limits.filter(limit => runtimeLimitIsCurrent(limit, now)) : [];
  const blocked = windows.filter(window => window.limited);
  return {
    windows,
    limited: blocked.length ? {
      // A window that names no reset may last longer than those that do.
      resetAt: blocked.some(window => window.resetAt === null) ? null : Math.max(...blocked.map(window => window.resetAt!)),
      shownResetAt: limitedDisplayReset(blocked, now),
    } : null,
  };
}

export function limitStrip(input: {
  pause: UsagePause | undefined;
  runtime: RuntimeLabel;
  machine: Machine | null | undefined;
  machineName: string;
  queued: number;
  /** Whether to say that 90% is used. */
  remind: boolean;
  dismissed: ReadonlySet<string>;
  now: number;
}): LimitStrip | null {
  const { pause, now, queued } = input;
  const name = runtimeShort(input.runtime);
  const { limited, windows } = accountLimits(input.machine, input.runtime, now);
  if (pause) {
    const { resetAt, autoResume, deliveryUnknown } = pause;
    if (autoResume && pause.postponed > 0) {
      return { kind: "postponed", pause, title: `${windowShort(pause.window)}上限仍未重置`, detail: `${resetText(resetAt, now)} · 自动继续已顺延` };
    }
    if (autoResume) {
      return {
        kind: "scheduled", pause, title: `${resetText(resetAt, now)} 自动继续`,
        detail: `${queued > 0 ? `先发「继续」，再发排队的 ${queued} 条` : "到点发一条「继续」"} · 由 ${input.machineName} 执行`,
      };
    }
    if (!deliveryUnknown && resetAt !== null && resetAt <= now && !limited) {
      return { kind: "ready", pause, title: "已到预计重置时间", detail: "继续时由机器确认额度" };
    }
    return { kind: "limited", pause, title: deliveryUnknown ? "自动继续已停止" : `已达到 ${name} 用量上限`, detail: resetDetail(resetAt, resetAt, now) };
  }
  if (limited) return { kind: "limited", title: `当前 ${name} 账号已达用量上限`, detail: resetDetail(limited.resetAt, limited.shownResetAt, now) };
  if (!input.remind) return null;
  const near = windows.filter(window => window.remaining !== null).sort((a, b) => a.remaining! - b.remaining!)[0];
  const used = near ? 1 - near.remaining! : 0;
  if (!near || used < NEAR_LIMIT || used >= 1) return null;
  const key = `${input.machine!.id}:${input.runtime}:${near.window}:${near.resetAt ?? ""}`;
  if (input.dismissed.has(key)) return null;
  const span = near.window === "weekly" ? "本周" : near.window === "five_hour" ? "这 5 小时" : limitWindowLabel(near.window);
  const age = quotaStaleText(near.observedAt, now);
  return {
    kind: "near", key, title: `${name} ${span}已用 ${Math.round(used * 100)}%`,
    detail: `${near.resetAt === null ? "重置时间未知" : `${resetText(near.resetAt, now)} 重置`}${age ? ` · ${age}` : ""}`,
  };
}

/** `shown` can be known while the reset that a continue could rely on is not. */
function resetDetail(resetAt: number | null, shown: number | null, now: number): string {
  if (shown === null) return "重置时间未知，不会自动继续";
  return `${resetText(shown, now)} 重置（${untilText(shown - now)}）${resetAt === null ? " · 不会自动继续" : ""}`;
}

/** The machine holds every message to a paused thread, so the client says that it queues. */
export const holdsMessages = (strip: LimitStrip | null): boolean => strip?.pause !== undefined;

export const heldPlaceholder = (strip: LimitStrip | null, queued: number): string =>
  strip?.kind === "scheduled" && queued > 0 ? `现在发送会排在第 ${queued + 1} 条` : "现在发送会排队，重置后按顺序发出";

// ── subtasks ─────────────────────────────────────────────────────────────────

/** `long`: the reset is more than 12 hours away or unknown, so another machine or agent is the better offer. */
export type PausedLook = "paused" | "scheduled" | "long" | "ready";

export function pausedLook(pause: UsagePause | undefined, now: number): PausedLook {
  if (pause?.autoResume) return "scheduled";
  if (!pause || pause.resetAt === null) return "long";
  return pause.resetAt <= now ? "ready" : pause.resetAt - now > LONG_RESET_MS ? "long" : "paused";
}

export function pausedWords(task: Pick<SubtaskItem, "machine" | "runtime" | "usagePause">, canReassign: boolean, now: number) {
  const pause = task.usagePause;
  const look = pausedLook(pause, now);
  const name = runtimeShort(task.runtime);
  const when = resetText(pause?.resetAt ?? null, now);
  const resets = pause?.resetAt == null ? when : `${when} 重置`;
  switch (look) {
    case "scheduled":
      return { look, badge: `${when} 继续`, body: `到点由 ${task.machine} 接着原会话继续，你不用在线。` };
    case "ready":
      return { look, badge: "可以继续", body: `${name} 用量已重置，可以接着原会话继续。` };
    case "long":
      return {
        look, badge: "已暂停",
        body: `${task.machine} 上的 ${name} 达到${windowShort(pause?.window ?? "unknown")}上限，${resets}。${canReassign ? "等这么久不划算，建议改派。" : ""}`,
      };
    default:
      return { look, badge: "已暂停", body: `${name} 用量已达上限，${resets}。子会话已保存，可以到点接着做。` };
  }
}

const pauseKey = (task: SubtaskItem) => `${task.machineId ?? task.machine}|${task.usagePause!.account}|${task.usagePause!.window}`;

/** Paused subtasks in the groups that one reset frees: the same machine, account and window. A single one is no group. */
export function pausedGroups(items: readonly TimelineItem[]): SubtaskItem[][] {
  const groups = new Map<string, SubtaskItem[]>();
  for (const item of items) {
    if (item.kind !== "subtask" || item.state !== "paused" || !item.usagePause) continue;
    const key = pauseKey(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.values()].filter(group => group.length > 1);
}

// ── the command ──────────────────────────────────────────────────────────────

export type LimitAnswer = "schedule" | "unschedule" | "now" | "end";

const ANSWERS: Record<LimitAnswer, Pick<LimitResumeInput, "enabled" | "now" | "end">> = {
  schedule: { enabled: true }, unschedule: { enabled: false }, now: { enabled: true, now: true }, end: { enabled: false, end: true },
};

/** `threadId` is the thread that is paused itself: for a subtask its own, not the one it was started from. */
export const limitCommand = (machineId: string, threadId: ThreadId, pause: UsagePause, answer: LimitAnswer): LimitResumeInput => ({
  machineId, threadId, pauseId: pause.pauseId, ...(pause.attempt ? { attempt: pause.attempt } : { run: pause.run! }), ...ANSWERS[answer],
});
