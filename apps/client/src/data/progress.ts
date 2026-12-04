// The run-progress pill above the composer (#379): how long the turn has been running, the
// subagents it spawned and, on desktop, its background tasks. Names and states only, never
// content. A source that publishes no progress leaves the pill hidden.
import type { Runtime, SubtaskSummary } from "./types";
import type { ProgressTerminal, WaitingFor } from "@bosun/protocol";

export type ProgressState = "pending" | "running" | "waiting" | "done" | "failed" | "cancelled" | "interrupted";

export type ProgressItem = {
  id: string;
  title: string;
  state: ProgressState;
  /** Unix ms; with `endedAt` the duration of a finished item, else the running time. */
  spawnedAt?: number;
  startedAt?: number;
  endedAt?: number;
  /** A subagent that has a read-only sub-session opens it. */
  childThreadId?: string;
  /** Verified native subagent item in this thread. */
  childItem?: string;
  /** A Bosun subtask the parent machine holds in its fan-out queue (§8.8): `pending`, but waiting for a slot, not for its runtime. */
  queued?: true;
};

/** What a source publishes for the thread's running turn; null while idle. */
export type RunProgress = {
  runId?: string;
  /** The runtime this turn ran on, from the records (data/run-labels.ts); absent when none is recorded. */
  runtime?: Runtime;
  status?: "running" | "waiting" | ProgressTerminal;
  endedAt?: number;
  waitingFor?: WaitingFor;
  /** Unix ms the turn started. */
  startedAt: number;
  /** The turn waits for the user (approval, question, plan, secret). */
  waiting?: boolean;
  subagents?: readonly ProgressItem[];
  background?: readonly ProgressItem[];
};

export type ProgressView = {
  startedAt: number;
  waiting: boolean;
  subagents: readonly ProgressItem[];
  background: readonly ProgressItem[];
};

// Needing the user (a decision, a login, a new target) reads as waiting, not as running.
const WAITING = new Set(["waiting_permission", "pending_policy", "waiting_approval", "waiting_input", "paused", "not_delivered", "not_started"]);
const FAILED = new Set(["failed", "declined", "cancelled", "blocked_failed"]);
const LIVE = new Set([
  "sending", "accepted", "blocked", "queued", "running", "stalled", "cancelling", ...WAITING,
]);

/** A subtask is the subagent a thread had before sources publish their own: it counts for this turn
 * while it is in flight or has changed since the turn started. */
export function subtaskItem(task: SubtaskSummary, since: number): ProgressItem | null {
  const live = LIVE.has(task.state);
  if (!live && !((task.state === "done" || FAILED.has(task.state)) && (task.updatedAt ?? 0) >= since)) return null;
  const state: ProgressState = task.state === "done" ? "done" : FAILED.has(task.state) ? "failed" : WAITING.has(task.state) ? "waiting" : "running";
  return {
    id: task.id,
    title: task.title,
    // A queued subtask has not been sent anywhere: pending, never running.
    state: task.state === "queued" ? "pending" : state,
    ...(task.state === "queued" && { queued: true as const }),
    ...(task.childThreadId && { childThreadId: task.childThreadId }),
  };
}

/** The pill's data, or null when nothing was published (no start time: hidden, never a guess). */
export function progressView(progress: RunProgress | null, subtasks: readonly SubtaskSummary[], desktop: boolean): ProgressView | null {
  if (!progress || progress.endedAt !== undefined || !Number.isFinite(progress.startedAt) || progress.startedAt <= 0) return null;
  const own = progress.subagents ?? [];
  const subagents = progress.runId || own.length > 0 ? own : subtasks.flatMap((task) => subtaskItem(task, progress.startedAt) ?? []);
  return {
    startedAt: progress.startedAt,
    waiting: progress.waiting === true,
    subagents,
    background: desktop ? (progress.background ?? []) : [],
  };
}

/** "2:17", "1:00:59": the clock of a turn. */
export function clockText(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const s = String(sec % 60).padStart(2, "0");
  const hours = Math.floor(sec / 3600);
  if (hours === 0) return `${Math.floor(sec / 60)}:${s}`;
  return `${hours}:${String(Math.floor(sec / 60) % 60).padStart(2, "0")}:${s}`;
}

/**
 * A listed subagent's time: counting while it runs or waits, the recorded length once it ended. With no start
 * (or no end for a finished one) there is none: a state word is shown instead of a time measured to now.
 */
export function progressItemTime(item: ProgressItem): { live: true; from: number } | { live: false; from: number; to: number } | null {
  if (!item.startedAt) return null;
  if (item.state === "running" || item.state === "waiting") return { live: true, from: item.startedAt };
  return item.endedAt === undefined ? null : { live: false, from: item.startedAt, to: item.endedAt };
}

const count = (items: readonly ProgressItem[], states: readonly ProgressState[]) => items.filter((i) => states.includes(i.state)).length;

/** "2 个运行中 · 3 个已完成", "3 个已完成"; null with no subagents. The words are the group row's (./subagentGroup);
 * a stopped one is counted, not left out. */
export function subagentText(items: readonly ProgressItem[]): string | null {
  const parts = [
    [items.filter((i) => !i.queued && (i.state === "pending" || i.state === "running" || i.state === "waiting")).length, "运行中"],
    [items.filter((i) => i.queued && i.state === "pending").length, "排队中"],
    [count(items, ["done"]), "已完成"],
    [count(items, ["failed"]), "失败"],
    [count(items, ["cancelled"]), "已取消"],
    [count(items, ["interrupted"]), "已中断"],
  ].filter(([n]) => (n as number) > 0).map(([n, label]) => `${n} 个${label}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** "2 个后台任务": the ones still running; null with none. */
export function backgroundText(items: readonly ProgressItem[]): string | null {
  const n = count(items, ["running", "waiting"]);
  return n > 0 ? `${n} 个后台任务` : null;
}

export const progressStateLabel: Record<ProgressState, string> = {
  pending: "待启动", running: "运行中", waiting: "等你处理", done: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断",
};

/** The words of one row: a queued subtask says 排队中, never the 待启动 of a native subagent waiting to start. */
export function progressItemLabel(item: Pick<ProgressItem, "state" | "queued">): string {
  return item.queued && item.state === "pending" ? "排队中" : progressStateLabel[item.state];
}
