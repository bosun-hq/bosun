import type { ApprovalItem, ApprovalTask } from "../types.ts";
import type { MachineNameOf } from "./daemon-text.ts";
import { PERMISSION_MODE_META, runtimeMeta } from "./runtime-visibility.ts";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readTask(raw: unknown, nameOf: MachineNameOf): ApprovalTask | null {
  if (!isObject(raw) || typeof raw.text !== "string") return null;
  const { target, runtime, model, mode, attachments, refs } = raw;
  const where = [
    typeof target === "string" ? nameOf(target) ?? "未知机器" : "",
    runtime === "claude" || runtime === "codex" || runtime === "agy" ? runtimeMeta(runtime).label : typeof runtime === "string" ? runtime : "",
    typeof model === "string" ? model : "",
    // The daemon has two names for one mode.
    mode === "auto" ? PERMISSION_MODE_META.auto_edit.label : typeof mode === "string" ? (Object.hasOwn(PERMISSION_MODE_META, mode) ? PERMISSION_MODE_META[mode as keyof typeof PERMISSION_MODE_META].label : mode) : "",
    Array.isArray(attachments) && attachments.length > 0 ? `${attachments.length} 个附件` : "",
    Array.isArray(refs) && refs.length > 0 ? `${refs.length} 处引用` : "",
  ];
  return { text: raw.text, where: where.filter(Boolean) };
}

/** What a tool approval would run: the subtasks of one of Bosun's own tools, or a tool with its input. */
export function approvalDetails(data: Record<string, unknown>, nameOf: MachineNameOf): Pick<ApprovalItem, "tasks" | "tool"> {
  const { action } = data;
  if (data.type !== "tool" || !isObject(action) || typeof action.name !== "string") return {};
  const server = typeof action.server === "string" ? action.server : "";
  const input = isObject(action.input) ? action.input : {};
  if (server === "bosun") {
    const tasks = (Array.isArray(input.tasks) ? input.tasks : [input]).map(task => readTask(task, nameOf));
    // A task that can't be read must not go missing, so the raw input is shown.
    if (tasks.length > 0 && tasks.every(task => task !== null)) return { tasks };
  }
  const args = Object.entries(input).map(([key, value]): [string, string] => [key, typeof value === "string" ? value : JSON.stringify(value)]);
  return { tool: { server, name: action.name, writes: false, args } };
}
