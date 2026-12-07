// What the queue says when the machine refuses an action on a queued message (`queue_edit`, protocol §5.4). The writer's reason
// names what went wrong; an unknown reason keeps the action's plain "失败，请重试". Also what a subtask result waiting in the
// queue says it waits for.
import { waitingLabel } from "./pending-approvals";
import type { WaitingKind } from "./types";

export type QueueAction = "promote" | "edit" | "cancel";

const fallback: Record<QueueAction, string> = {
  promote: "立即发送失败，请重试",
  edit: "保存失败，请重试",
  cancel: "取消失败，请重试",
};

const byReason: Record<string, string | Partial<Record<QueueAction, string>>> = {
  denied: { promote: "这条消息不能立即发送", edit: "这条消息不能修改", cancel: "这条消息不能取消" },
  busy: "机器正在处理另一条消息，请稍后再试",
  stale_run: { promote: "这一轮已经结束，消息会按顺序发出", edit: "这一轮已经结束，请重试", cancel: "这一轮已经结束，请重试" },
  limited: { promote: "已达用量上限，重置后按顺序发出", edit: "已达用量上限，请稍后再试", cancel: "已达用量上限，请稍后再试" },
  expired: "这条消息已过期，不会再发送",
  already_dispatched: { promote: "这条消息已经发出", edit: "这条消息已经发出，无法修改", cancel: "这条消息已经发出，无法取消" },
  runtime_unavailable: "运行时暂时不可用，请稍后再试",
  unavailable: "机器暂时无法处理，请稍后再试",
};

/** The reason a rejected command carries (`ProtocolError.code`), if any. */
function reasonOf(error: unknown): string | undefined {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

export function queueActionError(action: QueueAction, error: unknown): string {
  const reason = reasonOf(error);
  const text = reason !== undefined && Object.hasOwn(byReason, reason) ? byReason[reason] : undefined;
  if (typeof text === "string") return text;
  return text?.[action] ?? fallback[action];
}

/** What the thread shows about a subtask result that waits in its queue. */
export type QueuedResultWait = {
  /** The subtask card's title, when the thread has it. */
  title?: string;
  /** Handed over without a confirmed receipt: never sent again. */
  unknown?: boolean;
  /** The thread's machine, when the directory knows it. */
  machine?: { name: string; online: boolean; presenceUnknown?: boolean } | null;
  /** The thread is paused at a usage limit. */
  limited: boolean;
  /** A message ahead of it in the queue was refused and holds the queue. */
  behindRefused: boolean;
  /** A run is active. */
  working: boolean;
  /** What the active run waits for from you, if anything. */
  waiting?: WaitingKind;
};

/** One line for a waiting subtask result: what will happen to it, and what it waits for when the thread shows why. */
export function queuedResultText(wait: QueuedResultWait): string {
  const who = wait.title ? `子任务「${wait.title}」` : "子任务";
  if (wait.unknown) return `${who}的结果已交给 agent，未收到确认，不会重复发送`;
  const machine = wait.machine;
  if (machine && !machine.online && machine.presenceUnknown !== true) return `${who}的结果已返回，${machine.name} 离线，恢复连接后交给 agent`;
  if (wait.limited) return `${who}的结果已返回，已达用量上限，重置后交给 agent`;
  if (wait.behindRefused) return `${who}的结果排在一条没发出的消息后面，重试或删除那条消息后交给 agent`;
  if (!wait.working) return `${who}的结果已返回，正在交给 agent`;
  return wait.waiting ? `${who}的结果已返回，这一轮在等你${waitingLabel[wait.waiting]}，处理后交给 agent`
    : `${who}的结果已返回，这一轮结束后交给 agent`;
}
