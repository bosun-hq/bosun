// Readable names for the runtime's tools (Desktop-Interactions · 工具调用 / 审批). A built-in Claude
// tool (server "claude") is a verb and its target: "读取 README.md", "搜索「TODO」", "运行 …"; an MCP
// tool keeps its "server.tool" name. Used by the tool-call rows and the approval card, so a call and
// the approval for it read the same. Pure text; nothing is logged.

import { clipText, plainValue } from "./network-host";
import { BUILTIN_SERVER, recordTraits } from "./runtime-registry";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
const clip = clipText;
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** The built-in tools' own provider id in `tool_call` / `approval_request` records. */
export { BUILTIN_SERVER };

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

/** Codex's image generation: drawn as an image block in the thread, never under its raw `codex.imageGeneration` name. */
export function isImageGeneration(server: string, name: string): boolean {
  return name === recordTraits(server).imageTool;
}

/** One readable line: "读取 README.md", or "berth.deploy" for an MCP tool. */
export function toolLabel(server: string, name: string, input?: unknown): string {
  if (isImageGeneration(server, name)) return "生成图片";
  const built = builtinTool(server, name, input);
  if (built) return `${built.verb} ${built.target}`.trim();
  return [server === BUILTIN_SERVER ? "" : server, name].filter(Boolean).join(".");
}

const argNames: Record<string, string> = {
  file_path: "文件", path: "路径", notebook_path: "文件", pattern: "模式", glob: "文件范围", url: "网址", query: "关键词",
  prompt: "提示", command: "命令", description: "说明", old_string: "原文", new_string: "新文", content: "内容",
};

/** How much of one value is read before it is cut for a row: a row shows 200 characters, so a huge nested value is never walked whole. */
const READ = 1_000;

/** Compact JSON of `value`, stopped once `room.left` characters are written (an ellipsis marks the cut). */
function bounded(value: unknown, room: { left: number }): string {
  if (room.left <= 0) return "…";
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    const written = String(value);
    room.left -= written.length;
    return written;
  }
  if (typeof value === "string") {
    const written = JSON.stringify(value.slice(0, Math.max(room.left, 1)));
    room.left -= written.length;
    return written;
  }
  const parts: string[] = [];
  const entries = Array.isArray(value) ? value.map((v): [string | null, unknown] => [null, v]) : Object.entries(object(value));
  for (const [key, inner] of entries) {
    if (room.left <= 0) { parts.push("…"); break; }
    parts.push(key === null ? bounded(inner, room) : `${JSON.stringify(key.slice(0, 200))}:${bounded(inner, room)}`);
  }
  return Array.isArray(value) ? `[${parts.join(",")}]` : `{${parts.join(",")}}`;
}

/** An input as readable `[name, value]` rows, one a field: a plain value as it is, a nested one as compact JSON, each on one
 * line, with no invisible or direction-changing character (the input is the agent's text, not ours). A long value is cut at
 * 200 characters with an ellipsis (never between the halves of a surrogate pair); the whole input stays one press away in
 * 查看原始参数. Only the start of a long value is read. */
export function toolArgs(input: unknown): [string, string][] {
  return Object.entries(object(input)).flatMap(([key, value]): [string, string][] => {
    const shown = typeof value === "string" ? value.slice(0, READ) : typeof value === "number" || typeof value === "boolean" ? String(value)
      : value !== null && typeof value === "object" ? bounded(value, { left: READ }) : undefined;
    const line = shown === undefined ? "" : plainValue(shown).trim();
    return line ? [[plainValue(argNames[key.slice(0, 200)] ?? key.slice(0, 200)), clip(line, 200)]] : [];
  });
}

const reasons: Record<string, string> = {
  // The generic reason the Claude adapter attaches to every approval: it says nothing the card does not.
  "Bosun requires approval for this action.": "",
  "Bosun is in read-only mode.": "只读模式下不能执行这个操作",
  "The run has ended.": "这次运行已经结束",
};

/** An approval's reason in Chinese. The generic daemon reason (and an empty one) is no reason line at all. */
export function localizedReason(reason: string): string {
  const known = reasons[reason.trim()];
  return known !== undefined ? known : reason.trim();
}
