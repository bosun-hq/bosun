// Thread fork, the client's side (docs/protocol.md, Thread fork): which messages offer it, what the cut will keep, what the
// fork's draft says, and which notices have proved their origin. Pure, so the tests and every screen share it. The writer
// resolves the cut again from its own records; nothing here decides what a fork contains.
import { matchesForkNotice, parseForkedFrom, readForkedFrom, FORK_SEED_ATTEMPT, type ForkedFrom, type RecordBody } from "@bosun/protocol";
import { offers, PERMISSION_MODES, type PermissionCaps, type PermissionMode } from "./permissions";
import type { TimelineItem } from "./types";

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
  archiveFailed: "归档原线程失败",
  reattach: "需要重新添加",
  uncertain: "无法确认第一轮是否已收到摘录。",
  resend: "重新发送摘录",
  resendNote: "会在新的会话里重新发送摘录。如果之前的会话其实已经收到，摘录和第一条消息可能在两个会话里各执行一次（包括其中的操作）。",
  without: "不带摘录继续",
  withoutNote: "不再发送摘录。第一条消息仍是“状态未知”，可以重试或取消；如果它实际没有送达而你不重试，它不会被执行。",
  uncommitted: "原工作区中未提交的改动没有带过来。",
} as const;

export const keptTurns = (count: number) => `保留前 ${count} 轮`;
export const forkedFromTitle = (title: string) => `从「${title}」分叉`;

/** What a fork refused, in the person's words; the code stays out of sight. */
export function forkRefusal(reason: string): string {
  switch (reason) {
    case "stale_runtime": return "原线程的运行时刚刚变化了，请重新打开分叉。";
    case "unsupported_setting": return "分叉的权限模式不能比原线程更宽。";
    case "runtime_unavailable": return "目标机器上的运行时现在不可用。";
    case "unsupported_target": return "这个线程不能分叉。";
    case "read_only_thread": return "导入的线程不能分叉。";
    case "not_a_repo": case "invalid_base": return "这个项目不能建立新工作树。";
    case "unknown_project": case "project_removed": return "项目已经从这台机器移除。";
    case "busy": return "原线程正忙，请稍后再试。";
    case "closed": return "原线程现在不能分叉。";
    case "invalid": case "unknown_item": return "这条消息不能分叉。";
    case "unsupported_op": return "这台机器上的 Bosun 需要更新后才能分叉。";
    default: return "分叉没有完成，请重试。";
  }
}

/** The settle choice's refusals. */
export function forkSettleRefusal(reason: string): string {
  if (reason === "already_resolved") return "这次发送已经处理过了。";
  if (reason === "busy") return "这次发送还在进行中。";
  return "没有完成，请重试。";
}

/** `reply`: 从这里分叉. `message`: a turn's first message, which also offers 从这里重新开始. */
export type ForkKind = "reply" | "message";

/** The messages of a loaded timeline that may be picked: those of turns that have ended. */
export function forkableMessages(items: readonly TimelineItem[], activeRun: string | null): ReadonlyMap<string, ForkKind> {
  const out = new Map<string, ForkKind>();
  const opened = new Set<string>();
  for (const item of items) {
    if (item.kind !== "user" && item.kind !== "assistant" && item.kind !== "task_result") continue;
    if (item.subagent || item.run === undefined) continue;
    const first = item.kind !== "assistant" && !opened.has(item.run);
    if (item.kind !== "assistant") opened.add(item.run);
    if (item.run === activeRun) continue;
    if (item.kind === "assistant") {
      if (!item.streaming && !item.interrupted) out.set(item.id, "reply");
    } else if (item.kind === "user" && first && !item.steer && !item.via && !item.failed && !item.deliveryStatus) {
      out.set(item.id, "message");
    }
  }
  return out;
}

export interface ForkPreview {
  /** Whole turns the fork keeps; none means a blank fork. */
  kept: number;
  /** The picked message, cut to a line or two. */
  excerpt: string;
  /** The picked message's text, which a fork before it offers as its draft. Empty after a reply. */
  draft: string;
  /** References and attachments of the picked message, which the draft does not carry. */
  reattach: string[];
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The cut the writer will make, from the thread's records in order of first appearance. */
export function forkPreview(records: readonly RecordBody[], itemId: string, labels: (body: RecordBody) => string[]): ForkPreview | undefined {
  const picked = records.find(body => body.item === itemId);
  if (!picked || picked.status !== "completed" || !picked.run) return;
  const runRecords = new Map(records.filter(body => body.kind === "run").map(body => [body.item, body.status]));
  const runs = [...new Set(records.flatMap(body => body.run && runRecords.has(body.run) ? [body.run] : []))];
  const at = runs.indexOf(picked.run);
  const status = runRecords.get(picked.run);
  if (at < 0 || !status || !["completed", "failed", "interrupted", "cancelled"].includes(status)) return;
  const text = typeof picked.data.text === "string" ? picked.data.text : "";
  const excerpt = Array.from(text.replace(/\s+/g, " ").trim()).slice(0, 120).join("");
  if (picked.kind === "assistant_message") return { kept: at + 1, excerpt, draft: "", reattach: [] };
  const first = records.find(body => body.kind === "user_message" && body.run === picked.run);
  if (picked.kind !== "user_message" || first?.item !== itemId || picked.data.origin !== "user" ||
      (picked.data.delivery !== "new" && picked.data.delivery !== "queue") || picked.data.via !== undefined ||
      itemId.startsWith("itm_task_result_")) return;
  return { kept: at, excerpt, draft: text, reattach: labels(picked) };
}

/** The modes a fork may be given: never wider than the source's mode or the machine's cap. */
export function forkModes(caps: PermissionCaps | null, source: PermissionMode | undefined): PermissionMode[] {
  const widest = PERMISSION_MODES.indexOf(source ?? "approval_required");
  return PERMISSION_MODES.filter((mode, rank) => rank <= widest && (caps ? offers.mode(caps, mode) : rank <= 1));
}

/** A thread's verified lineage, from its writer's own genesis header. */
export function projectedFork(header: unknown, thread: string, writer: string): { forkedFrom?: ForkedFrom } {
  const origin = readForkedFrom(header, thread, writer);
  return origin ? { forkedFrom: origin } : {};
}

export type ForkNotice =
  | { code: "thread_forked"; origin: ForkedFrom; changesNotCopied: boolean }
  | { code: "fork_seed_uncertain"; attempt: string; item: string }
  | { code: "fork_seed_settled"; attempt: string; item: string };

/** The structured fields of a fork's notice, when it has the closed shape. Whether to trust them is `forkCard`'s question. */
export function forkNoticeOf(data: Record<string, unknown>): ForkNotice | undefined {
  const { code, attempt, item } = data;
  if (code === "thread_forked") {
    const origin = parseForkedFrom(Object.fromEntries(
      ["sourceThread", "anchor", "through", "method", "seed"].map(field => [field, object(data)[field]])));
    return origin && { code, origin, changesNotCopied: data.changesNotCopied === true };
  }
  if ((code === "fork_seed_uncertain" || code === "fork_seed_settled") && typeof attempt === "string" &&
      FORK_SEED_ATTEMPT.test(attempt) && typeof item === "string" && item) return { code, attempt, item };
}

/**
 * Whether a notice gets its structured card in this thread: only a fork's, and for `thread_forked` only with exactly the
 * header's lineage. Every other case shows the record's own text as a bounded plain card.
 */
export function forkCard(notice: ForkNotice | undefined, origin: ForkedFrom | undefined): ForkNotice | undefined {
  if (!notice || !origin) return;
  return notice.code !== "thread_forked" || matchesForkNotice({ code: notice.code, ...notice.origin }, origin) ? notice : undefined;
}
