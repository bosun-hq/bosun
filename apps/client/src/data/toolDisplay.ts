// 聊天中的工具调用 (Settings → 聊天). Pure, so it runs under `bun test`.
import type { ToolDisplay } from "./chatSettings";
import type { TimelineItem, ToolCall } from "./types";

/** The calls of a recorded tool or command row: a `tools` group, or a worklog row that is one (or a folded run of them). */
function callsOf(item: TimelineItem): ToolCall[] | null {
  if (item.kind === "tools") return item.calls;
  if (item.kind === "worklog" && item.toolCall) return [...(item.call ? [item.call] : []), ...(item.calls ?? [])];
  return null;
}

/**
 * 全部显示 keeps every row. 隐藏成功的调用 drops the call rows that neither failed nor are still running.
 * 专注模式 drops every call row. Approvals, questions, subtask cards, notices and errors are never call rows, so they stay;
 * `keep` marks a row a search or a jump has revealed.
 */
export function filterToolRows(items: readonly TimelineItem[], mode: ToolDisplay, keep: (item: TimelineItem) => boolean = () => false): TimelineItem[] {
  if (mode === "all") return [...items];
  return items.filter(item => {
    const calls = callsOf(item);
    if (!calls || keep(item)) return true;
    return mode === "failures" && calls.some(call => call.status !== "ok");
  });
}
