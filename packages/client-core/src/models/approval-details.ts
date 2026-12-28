import type { ApprovalEffects, ApprovalItem, ApprovalTask } from "../types.ts";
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

/** The codes of the machine, and the file each is about. */
const WHY: Record<string, (target: string) => string> = {
  administrator: () => "会以管理员身份运行",
  credentials: target => `会读到登录凭据或密钥${target}`,
  protected_settings: target => `会改动受保护的设置，或不能确定只是读取${target}`,
  outside_project: target => `会写到项目以外${target}`,
  unknown_target: target => `不能确定会写到哪里${target}`,
  deletes_outside: target => `会删除项目以外或受保护的内容${target}`,
  publishes: () => "会把提交推送到远程仓库",
  unknown_script: target => `会运行事先读不到内容的脚本${target}`,
  system: () => "会改动磁盘或关闭这台电脑",
  stops_bosun: () => "会停止 Bosun",
};

function readEffects(raw: unknown): ApprovalEffects | undefined {
  if (!isObject(raw)) return undefined;
  const files = (value: unknown) => Array.isArray(value) ? value.filter((file): file is string => typeof file === "string" && file !== "") : [];
  const why = typeof raw.why === "string" && Object.hasOwn(WHY, raw.why)
    ? WHY[raw.why]!(typeof raw.target === "string" && raw.target ? `：${raw.target}` : "") : undefined;
  return { ...(why ? { why } : {}), reads: files(raw.reads), writes: files(raw.writes), deletes: files(raw.deletes), more: raw.more === true };
}

/** What a tool approval would run: the subtasks of one of Bosun's own tools, or a tool with its input. For a command, what it does to files. */
export function approvalDetails(data: Record<string, unknown>, nameOf: MachineNameOf): Pick<ApprovalItem, "tasks" | "tool" | "effects"> {
  const { action } = data;
  if (data.type === "command") {
    const effects = readEffects(data.effects);
    return effects ? { effects } : {};
  }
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
