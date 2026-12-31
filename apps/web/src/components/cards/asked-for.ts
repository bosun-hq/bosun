import type { ApprovalItem } from "@bosun/client-core";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
export const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
export const counts = (item: ApprovalItem) => {
  const added = item.diffs?.reduce((sum, diff) => sum + diff.added, 0) ?? 0;
  const removed = item.diffs?.reduce((sum, diff) => sum + diff.removed, 0) ?? 0;
  return added || removed ? `+${added} −${removed}` : "";
};
/** Claude's own tools ask in words, such as "读取 README.md". */
export const ownTool = (item: ApprovalItem) => item.tool?.server === "claude";
export const toolName = (tool: NonNullable<ApprovalItem["tool"]>) => [tool.server, tool.name].filter(Boolean).join(" · ");

/** What a request asks for, in one line: "运行 git log", "编辑 math.ts +3 −1", "berth · list_logs". */
export function askedFor(item: ApprovalItem): string {
  if (item.type === "command") return item.command ? `运行 ${clip(oneLine(item.command), 60)}` : "执行命令";
  if (item.type === "network" && item.hosts?.length) return item.hosts.join("、");
  if (item.type === "tool" && item.tool && !ownTool(item)) return toolName(item.tool);
  return [clip(oneLine(item.command), 60), counts(item)].filter(Boolean).join(" ");
}
