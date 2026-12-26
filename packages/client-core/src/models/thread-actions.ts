import { ProtocolError } from "@bosun/protocol";
import type { ThreadId } from "../types.ts";
import { commandFailure } from "./command-failure.ts";

/** What a person does with one thread from its menu. */

/** Counted in code points: an emoji is one. */
export const TITLE_MAX = 200;
export const TITLE_TOO_LONG = `标题最多 ${TITLE_MAX} 个字`;
const TICKET_MAX = 64;
const CONTROL = /[\p{Cc}\p{Bidi_Control}]/u;

/** What the dialog would save, or why it can't. */
export function titleEdit(input: string): { ok: true; title: string } | { ok: false; reason: "empty" | "too_long" } {
  const title = input.trim();
  if (!title) return { ok: false, reason: "empty" };
  return [...title].length > TITLE_MAX ? { ok: false, reason: "too_long" } : { ok: true, title };
}

/** Shown only near the limit. */
export function titleCounter(input: string): string | undefined {
  const { length } = [...input.trim()];
  return length > TITLE_MAX - 20 ? `${length} / ${TITLE_MAX}` : undefined;
}

/** An empty field takes the ticket away. */
export function ticketEdit(input: string): { ok: true; ticket: string | null } | { ok: false; text: string } {
  const ticket = input.trim();
  if (CONTROL.test(ticket)) return { ok: false, text: "Ticket 编号不能包含控制字符" };
  if ([...ticket].length > TICKET_MAX) return { ok: false, text: `Ticket 编号最多 ${TICKET_MAX} 个字` };
  return { ok: true, ticket: ticket || null };
}

/** Why a change to a thread was not kept. */
export function threadActionFailure(error: unknown): string {
  switch (error && typeof error === "object" ? (error as { code?: unknown }).code : undefined) {
    case "unknown_thread": return "线程还没有同步完成，稍后重试。";
    case "backpressure": return "待同步的修改太多，稍后重试。";
    case "stale_key": case "missing_key": return "线程密钥正在更新，稍后重试。";
    case "fork": case "list_behind": case "needs_recovery": return "设备列表还没有同步好，暂时不能修改。";
    case "unsupported": case "unsupported_op": return "这个设备暂时不能修改线程。";
    default: return "没有保存成功，请重试。";
  }
}

/** Machines refuse a deadline further away than five minutes. */
const DELETE_TTL_MS = 240_000;

export const threadDeleteCommand = (thread: ThreadId) => ({ op: "thread_delete", thread, expiresAt: Date.now() + DELETE_TTL_MS });

/** Fails unless the machine said that this very thread is gone. */
export function checkThreadDeleted(answer: Record<string, unknown>, thread: ThreadId): void {
  if (answer.disposition !== "applied" || answer.thread !== thread) throw new ProtocolError("delivery_unknown", "The machine did not confirm the deletion");
}

/** What a deletion takes with it and what it leaves. */
export function threadDeleteLines(kind: { imported: boolean; scratch: boolean; scratchManaged?: boolean }): string[] {
  return [
    "这会永久删除这个线程和它的全部聊天记录，所有设备上都会移除，无法恢复",
    "已复制到其他线程、下载到本地或备份里的内容不会随之删除",
    "这台机器上的子任务线程会一并删除；有子任务线程在别的机器上时，需要先分别删除它们，否则这次删除不会执行",
    kind.imported
      ? "只删除 Bosun 里的这份副本，T3、Claude、Codex 里的原始会话不受影响，也不会再被导入"
      : kind.scratch ? (kind.scratchManaged ? "这个线程的临时目录不会被删除，可以之后在机器设置里单独移除" : "这个线程的临时目录不会被删除")
        : "项目文件夹、独立工作区和里面的文件都不会被删除",
  ];
}

export type ThreadDeleteOutcome =
  | "deleted" | "busy" | "offline" | "not_target" | "expired" | "invalid" | "unavailable" | "unsupported"
  | "unknown" | "not_sent" | "paused" | "behind" | "refused" | "failed";

export const threadDeleteMessages: Readonly<Record<Exclude<ThreadDeleteOutcome, "deleted">, string>> = {
  busy: "线程或它的子任务还有运行中、等你处理或排队的事，包括打开着的终端和预览。什么都没有删除，结束后再删除。",
  offline: "运行线程的机器离线，命令没有发出，恢复后再删除。",
  not_target: "这个线程不归这台机器管理，什么都没有删除。",
  expired: "确认已过期，什么都没有删除，请重试。",
  invalid: "机器拒绝了这个命令，什么都没有删除。两台设备的时钟相差超过一分钟时也会这样。",
  unavailable: "这台机器现在无法删除这个线程，什么都没有改动。子任务线程在别的机器上时，需要先分别删除它们。",
  unsupported: "这台机器不支持永久删除线程。",
  unknown: "不确定有没有删除，机器可能仍在处理。可以稍后看看线程是否还在，也可以再确认一次。",
  not_sent: "命令没有发出，请重试。",
  paused: "设备列表出现分叉，签名命令已暂停，命令没有发出。",
  behind: "设备列表还没有同步完，命令没有发出，稍后重试。",
  refused: "机器拒绝了这个设备或它的设备列表，重试也不会成功。请先检查设备状态。",
  failed: "没有删除，请重试。",
};

/** The rest can't succeed on a second try. */
const FINAL: ReadonlySet<ThreadDeleteOutcome> = new Set(["not_target", "unsupported", "paused", "refused", "deleted"]);

/** After `unknown` too: the machine joins a deletion that is already under way. */
export const canRetryDelete = (outcome: ThreadDeleteOutcome) => !FINAL.has(outcome);

/** What came of a deletion that failed. Without an answer the thread may be gone. */
export function threadDeleteFailure(error: unknown): Exclude<ThreadDeleteOutcome, "deleted"> {
  const failure = commandFailure(error);
  if (failure.kind === "unknown") return "unknown";
  switch (failure.code) {
    case "offline": case "target_offline": return "offline";
    case "fork_paused": return "paused";
    case "list_behind": return "behind";
    case "unsupported_op": return "unsupported";
    case "busy": case "not_target": case "expired": case "invalid": case "unavailable": return failure.code;
    case "fork": case "missing_checkpoint": case "not_client": case "wrong_account": return "refused";
    default: return failure.kind === "not_sent" ? "not_sent" : "failed";
  }
}

/** The conversation as Markdown, without what subtasks wrote. */
export function threadMarkdown(title: string, items: readonly { kind: string; md?: string }[]): string {
  const said = items.flatMap(item => {
    const text = item.kind === "user" || item.kind === "assistant" ? item.md?.trim() : undefined;
    return text ? [`## ${item.kind === "user" ? "用户" : "助手"}\n\n${text}`] : [];
  });
  return [...(title.trim() ? [`# ${title.trim()}`] : []), ...said].join("\n\n");
}
