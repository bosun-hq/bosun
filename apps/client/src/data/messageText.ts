import type { TimelineItem } from "./types";

export function messageText(item: TimelineItem): string {
  // A subagent's own transcript is not the thread's conversation.
  if (item.subagent) return "";
  switch (item.kind) {
    case "pull-request":
      return `${item.ref.repo} #${item.ref.number}`;
    case "brief":
    case "user":
    case "assistant":
      return item.md;
    case "approval":
      return [item.command, item.reason, item.resolution].filter(Boolean).join(" ");
    case "worklog":
      return [item.summary, ...item.steps.flatMap((step) => [step.title, step.detail])].filter(Boolean).join(" ");
    case "subagent":
      return [item.title, item.body].filter(Boolean).join(" ");
    case "subtask":
      return [item.title, item.body, ...(item.replies ?? []).map((reply) => reply.text)].filter(Boolean).join(" ");
    default:
      return "";
  }
}

export function messageSnippet(text: string, query: string): string {
  const at = Math.max(0, text.toLowerCase().indexOf(query.toLowerCase()));
  const start = Math.max(0, at - 35);
  const end = Math.min(text.length, at + Math.max(100, Math.min(query.length, 160)));
  return (start > 0 ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ") + (end < text.length ? "…" : "");
}

/** Splits leading "> quote" lines (the composer's reference chips) from the message text. */
export function splitRefs(text: string): { text: string; refs: string[] } {
  const lines = text.split("\n");
  const refs: string[] = [];
  while (lines[0]?.startsWith("> ") || lines[0] === ">") {
    const line = lines.shift()!;
    if (line !== ">") refs.push(line.slice(2));
  }
  while (lines[0] === "") lines.shift();
  return { text: lines.join("\n"), refs };
}

/** Compact label for a quoted message chip in the composer. */
export function messageQuoteLabel(md: string): string {
  const firstLine = md.split(/\r\n|\r|\n/).map((line) => line.replace(/^\s*(?:>+\s*|#+\s*)/, "").trim()).find(Boolean) ?? "";
  if (!firstLine) return "引用消息";
  const chars = Array.from(firstLine);
  return chars.length > 36 ? `${chars.slice(0, 36).join("")}…` : firstLine;
}
