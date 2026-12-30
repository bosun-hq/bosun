// Readable names for the runtime's tools (Desktop-Interactions · 工具调用 / 审批). A built-in Claude
// tool (server "claude") is a verb and its target: "读取 README.md", "搜索「TODO」", "运行 …"; an MCP
// tool keeps its "server.tool" name. Used by the tool-call rows and the approval card, so a call and
// the approval for it read the same. Pure text; nothing is logged.

import { clipText } from "./plain-text.ts";

/** The built-in Claude tools' own provider id in `tool_call` and `approval_request` records. */
export const BUILTIN_SERVER = "claude";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
const clip = clipText;
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

const baseName = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

/** What a URL that is not an http(s) or ws(s) address, or does not parse, is shown as: never its own text. */
const OTHER_PAGE = "页面";
const LOCAL_PAGE = "本地页面";

/**
 * The host and path of an http, https, ws or wss URL that parses (`new URL`), and nothing else: no user, password, port, query
 * or fragment. A scheme-less address ("example.com/a") is read as https. Any other scheme (`javascript:`, `data:`, `file:`,
 * `mailto:` ...), a URL that does not parse (a bad port, an empty host, a second `@`) and a path that carries a `@` give
 * `undefined` (or, for the `@`, the host alone), so the input is never echoed.
 */
export function hostAndPath(url: string): { host: string; path: string } | undefined {
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2_048) return undefined;
  const bare = !/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[/\\]/.test(trimmed);
  let parsed: URL;
  try {
    parsed = new URL(bare ? `https://${trimmed}` : trimmed);
  } catch {
    return undefined;
  }
  if (!/^(https?|wss?):$/.test(parsed.protocol)) return undefined;
  const host = parsed.hostname;
  if (!/^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])$/.test(host)) return undefined;
  return { host, path: parsed.pathname.includes("@") ? "/" : parsed.pathname };
}

/** A URL as its host name ("developer.apple.com"); a URL that is not an http(s) or ws(s) address, or does not parse, is a fixed
 * label ("页面", "本地页面" for a file), never its own text. */
export function hostOf(url: string): string {
  const parts = hostAndPath(url);
  if (parts) return parts.host;
  return /^\s*file:/i.test(url) ? LOCAL_PAGE : OTHER_PAGE;
}

const verbs: Record<string, { verb: string; arg?: (input: Record<string, unknown>) => string }> = {
  Read: { verb: "读取", arg: i => baseName(text(i.file_path) || text(i.path)) },
  Edit: { verb: "修改", arg: i => baseName(text(i.file_path)) },
  MultiEdit: { verb: "修改", arg: i => baseName(text(i.file_path)) },
  Write: { verb: "修改", arg: i => baseName(text(i.file_path)) },
  NotebookEdit: { verb: "修改", arg: i => baseName(text(i.notebook_path) || text(i.file_path)) },
  Bash: { verb: "运行", arg: i => oneLine(text(i.command)) },
  Grep: { verb: "搜索", arg: i => text(i.pattern) && `「${oneLine(text(i.pattern))}」` },
  Glob: { verb: "查找", arg: i => oneLine(text(i.pattern)) },
  LS: { verb: "列出", arg: i => baseName(text(i.path)) },
  WebFetch: { verb: "访问", arg: i => hostOf(text(i.url)) },
  WebSearch: { verb: "搜索网页", arg: i => oneLine(text(i.query)) },
  Task: { verb: "委派", arg: i => oneLine(text(i.description)) },
  Agent: { verb: "委派", arg: i => oneLine(text(i.description)) },
};

/** `{ verb: "读取", target: "README.md" }` for a built-in tool; `undefined` for an MCP or unknown tool. */
export function builtinTool(server: string, name: string, input: unknown): { verb: string; target: string } | undefined {
  const entry = server === BUILTIN_SERVER ? verbs[name] : undefined;
  return entry && { verb: entry.verb, target: clip(entry.arg?.(object(input)) ?? "", 60) };
}

/** The agent's own image generation: drawn as an image block in the thread, never under its raw `codex.imageGeneration` name. */
export function isImageGeneration(server: string, name: string): boolean {
  return (server === "codex" && name === "imageGeneration") || (server === "agy" && name === "generate_image");
}

/** Antigravity hands an image on to a subagent of this type. Its role and prompt are free text and prove nothing. */
export const handsImageOn = (server: string, name: string, input: unknown): boolean =>
  server === "agy" && name === "invoke_subagent" && object(input).TypeName === "image-generator";

type InnerTool = { kind: "agent" | "todo" | "other"; label: (input: Record<string, unknown>) => string };

/** How Antigravity runs itself. The arguments are its own instructions and IDs, which say nothing to the person. */
const INNER_TOOLS: Readonly<Record<string, InnerTool>> = {
  invoke_subagent: { kind: "agent", label: () => "派发子任务" },
  send_message: { kind: "other", label: () => "给子任务发消息" },
  schedule: {
    kind: "other",
    label: ({ DurationSeconds: seconds }) => (typeof seconds === "number" && seconds > 0 ? `等待 ${Math.round(seconds)} 秒后继续` : "安排稍后继续"),
  },
  update_steps: { kind: "todo", label: () => "更新步骤" },
};

export function innerTool(server: string, name: string, input: unknown): { kind: InnerTool["kind"]; label: string } | undefined {
  const tool = server === "agy" && Object.hasOwn(INNER_TOOLS, name) ? INNER_TOOLS[name]! : undefined;
  return tool && { kind: tool.kind, label: tool.label(object(input)) };
}

/** One readable line: "读取 README.md", or "berth.deploy" for an MCP tool. */
export function toolLabel(server: string, name: string, input?: unknown): string {
  if (isImageGeneration(server, name) || handsImageOn(server, name, input)) return "生成图片";
  const inner = innerTool(server, name, input);
  if (inner) return inner.label;
  const built = builtinTool(server, name, input);
  if (built) return `${built.verb} ${built.target}`.trim();
  return [server === BUILTIN_SERVER ? "" : server, name].filter(Boolean).join(".");
}
