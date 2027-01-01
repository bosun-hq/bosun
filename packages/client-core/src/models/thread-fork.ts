import type { ForkedFrom } from "@bosun/protocol";
import { FORK_SEED_ATTEMPT, matchesForkNotice, parseForkedFrom } from "@bosun/protocol";
import type { Machine, PermissionMode, ThreadSummary, TimelineItem } from "../types.ts";
import { commandFailure } from "./command-failure.ts";
import { modeCeiling, permissionModesUpTo, runsUnderProfile, strictestMode } from "./runtime-visibility.ts";

/**
 * A new thread that goes on from a message of another one (docs/protocol.md, Thread fork): which messages offer it, what the
 * new thread will keep, and what its notices mean. The machine resolves the cut again from its own records.
 */

export const FORK_COPY = {
  fork: "从这里分叉",
  restart: "从这里重新开始",
  intro: "新线程会从这条消息处接着原线程的对话继续，智能体在新线程的第一轮会收到之前对话的摘录（最多约 16k tokens，已脱敏）。" +
    "原线程的对话保持完整，之后的内容仍可以照常查看和搜索，智能体也仍可能通过线程检索读到它们。",
  files: "文件不会回退。",
  firstTurn: "摘录只在新线程的第一轮提供。之后如果会话被替换（例如对话过长或切换运行时），智能体只能从新线程自己的记录恢复上下文。",
  excerptChip: "摘录（最多约 16k tokens）",
  blankChip: "空白",
  archive: "分叉后归档原线程",
  archiveNote: "归档只是把原线程从列表中收起，不会删除或隐藏它的内容，智能体仍可能通过检索读到。",
  reattach: "需要重新添加",
  intact: "原线程的对话保持完整，仍可查看。",
  uncertain: "无法确认第一轮是否已收到摘录。",
  resend: "重新发送摘录",
  resendNote: "会在新的会话里重新发送摘录。如果之前的会话其实已经收到，摘录和第一条消息可能在两个会话里各执行一次（包括其中的操作）。",
  without: "不带摘录继续",
  withoutNote: "不再发送摘录。第一条消息仍是“状态未知”，可以重试或取消；如果它实际没有送达而你不重试，它不会被执行。",
  uncommitted: "原工作区中未提交的改动没有带过来。",
} as const;

export const keptTurns = (count: number) => `保留前 ${count} 轮`;
export const forkedFromTitle = (title: string) => `从「${title}」分叉`;

const FORK_REFUSALS: Readonly<Record<string, string>> = {
  stale_runtime: "原线程的运行时刚刚变化了，请重新打开分叉。",
  unsupported_setting: "分叉的权限模式不能比原线程更宽。",
  runtime_unavailable: "目标机器上的运行时现在不可用。",
  unsupported_target: "这个线程不能分叉。",
  read_only_thread: "导入的线程不能分叉。",
  not_a_repo: "这个项目不能建立新工作树。",
  invalid_base: "这个项目不能建立新工作树。",
  unknown_project: "项目已经从这台机器移除。",
  project_removed: "项目已经从这台机器移除。",
  busy: "原线程正忙，请稍后再试。",
  closed: "原线程现在不能分叉。",
  invalid: "这条消息不能分叉。",
  unknown_item: "这条消息不能分叉。",
  unsupported_op: "这台机器上的 Bosun 需要更新后才能分叉。",
};

export function forkFailureText(error: unknown): string {
  const failure = commandFailure(error);
  if (failure.kind === "unknown") return "还没有收到确认；再试一次会接着同一个请求。";
  return (Object.hasOwn(FORK_REFUSALS, failure.code) && FORK_REFUSALS[failure.code]) || "分叉没有完成，请重试。";
}

export function forkSettleFailureText(error: unknown): string {
  const failure = commandFailure(error);
  const code = failure.kind === "unknown" ? "" : failure.code;
  if (code === "already_resolved") return "这次发送已经处理过了。";
  if (code === "busy") return "这次发送还在进行中。";
  return "没有完成，请重试。";
}

export interface ForkPoint {
  /** `reply`: the new thread goes on after it. `message`: a turn's first message, which the new thread can also replace. */
  kind: "reply" | "message";
  /** How many whole turns the new thread keeps. None makes a blank one. */
  kept: number;
}

/** The messages of a thread that it can be forked from: those of turns that have ended. */
export function forkPoints(items: readonly TimelineItem[], running: boolean): ReadonlyMap<string, ForkPoint> {
  const points = new Map<string, ForkPoint & { run: string }>();
  const turns = new Map<string, number>();
  const opened = new Set<string>();
  let latest: string | undefined;
  for (const item of items) {
    if ((item.kind !== "user" && item.kind !== "assistant") || !item.run) continue;
    const { run } = item;
    if (!turns.has(run)) turns.set(run, turns.size);
    latest = run;
    const before = turns.get(run)!;
    if (item.kind === "assistant") {
      if (!item.streaming && !item.interrupted) points.set(item.id, { kind: "reply", kept: before + 1, run });
    } else {
      if (item.opensTurn && !opened.has(run)) points.set(item.id, { kind: "message", kept: before, run });
      opened.add(run);
    }
  }
  if (running) for (const [id, { run }] of points) if (run === latest) points.delete(id);
  return points;
}

/** The message of a `user_message` record that began its turn, as the person wrote it. */
export function opensTurn(item: string, status: unknown, data: Readonly<Record<string, unknown>>): boolean {
  return status === "completed" && data.origin === "user" && (data.delivery === "new" || data.delivery === "queue")
    && data.via === undefined && !item.startsWith("itm_task_result_");
}

/** The machine that can fork this thread: not one that was imported, moved, is a subtask or has no project. */
export function forkMachine(thread: ThreadSummary, machines: readonly Machine[]): Machine | undefined {
  if (thread.imported || thread.parentThreadId || thread.taskId || !thread.location.projectId || thread.location.workspaceMode === "scratch") return undefined;
  return machines.find(machine => machine.id === thread.location.machineId && machine.supportsFork && machine.online);
}

/** Never wider than the source's mode or what its machine allows. */
export function forkModes(thread: ThreadSummary, machine: Machine): PermissionMode[] {
  const { runtimeId, permissionMode } = thread.location;
  // It decides by its own rules what it asks for.
  const widest = runsUnderProfile(runtimeId) ? "approval_required" : strictestMode(permissionMode, modeCeiling(machine, runtimeId));
  return permissionModesUpTo(widest, runtimeId);
}

/** The picked message, cut to a line or two. */
export const forkExcerpt = (md: string) => [...md.replace(/\s+/g, " ").trim()].slice(0, 120).join("");

export type ForkNotice =
  | { code: "thread_forked"; origin: ForkedFrom; changesNotCopied: boolean }
  | { code: "fork_seed_uncertain" | "fork_seed_settled"; attempt: string; item: string };

/** What a notice says about a fork, when it has exactly the fields it should have. */
export function readForkNotice(data: Readonly<Record<string, unknown>>): ForkNotice | undefined {
  const { code, attempt, item, sourceThread, anchor, through, method, seed } = data;
  if (code === "thread_forked") {
    const origin = parseForkedFrom({ sourceThread, anchor, through, method, seed });
    return origin && { code, origin, changesNotCopied: data.changesNotCopied === true };
  }
  if ((code === "fork_seed_uncertain" || code === "fork_seed_settled") && typeof attempt === "string" && FORK_SEED_ATTEMPT.test(attempt)
    && typeof item === "string" && item) return { code, attempt, item };
  return undefined;
}

/** The notice, once the thread's own header proves it. */
export function provenFork(notice: ForkNotice | undefined, origin: ForkedFrom | undefined): ForkNotice | undefined {
  if (!notice || !origin) return undefined;
  return notice.code !== "thread_forked" || matchesForkNotice({ code: notice.code, ...notice.origin }, origin) ? notice : undefined;
}

/** Where a thread was forked from. A source that this device knows from another machine is not its source. */
export function forkOrigin(thread: ThreadSummary, threads: readonly ThreadSummary[]): { title: string; chip: string; source?: ThreadSummary; anchor: string } | undefined {
  const origin = thread.forkedFrom;
  if (!origin) return undefined;
  const source = threads.find(other => other.id === origin.sourceThread);
  if (source && source.location.machineId !== thread.location.machineId) return undefined;
  return {
    title: forkedFromTitle(source?.title ?? "另一线程"),
    chip: origin.seed === "none" ? FORK_COPY.blankChip : FORK_COPY.excerptChip,
    anchor: origin.anchor,
    ...(source ? { source } : {}),
  };
}
