// Browser and computer-use steps of an agent run (#578): which tool calls are such steps, and the one readable line each is
// shown as. Pure, and from the record's own fields only:
//   - Codex's computer-use tool is the `js` tool of the `cua_repl` server; its arguments carry `title`, a short line the model
//     wrote for the step. Claude's `mcp__Claude_Browser__computer` carries `action_summary` the same way. Those are the
//     model's own words (a title that says a secret cannot be fixed here), but they go through `redact` like every string
//     that comes from the model or the page.
//   - A call without such a line is named by what it did, from its tool name and the target in its arguments ("打开
//     developer.apple.com", "点击 #create"). A typed value is never part of a line, and a call that is none of the known
//     shapes keeps its "server.tool" name. The model's reasoning is never read.
//   - What a step shows of its arguments is an allowlist, and of its result an allowlist too: a result is hidden (only its
//     size) unless the tool is one whose result is a short status; page text, snapshots, script output and headers never show.
// Nothing here is logged, and nothing is made up: a field the record lacks stays absent.
import { BUILTIN_SERVER, hostOf, hostAndPath } from "./tool-labels";

/** Which app a step drives: a browser, or the computer's apps in general. */
export type StepApp = "browser" | "computer";

/** One row of the table: the tools of a server (matched by name, any tool unless `tool` is given) and the app they drive. */
type StepRule = { server: RegExp; tool?: RegExp; app: StepApp };

/**
 * The one table that decides what is a step. Server names are what the runtimes report: Claude's `mcp__<server>__<tool>` names
 * split into the two, Codex's MCP items carry the server beside the tool. A tool of any other server is no step, so an
 * unknown MCP tool stays a plain MCP call.
 */
export const STEP_RULES: readonly StepRule[] = [
  { server: /^(claude-in-chrome|Claude_Browser|playwright|puppeteer|chrome-devtools|browser[-_]?use)$/i, app: "browser" },
  { server: /^t3-code$/i, tool: /^preview_/, app: "browser" },
  { server: /^computer[-_]use$/i, app: "computer" },
  // Codex's computer use; whether it drove a browser is in the result (`stepAppOf`).
  { server: /^cua_repl$/i, app: "computer" },
  { server: /.*/, tool: /^browser_/, app: "browser" },
];

/** The app a call drives, from its server and tool; `undefined` when it is not a step. */
export function stepApp(server: string, name: string): StepApp | undefined {
  if (server === BUILTIN_SERVER) return undefined;
  return STEP_RULES.find(rule => rule.server.test(server) && (!rule.tool || rule.tool.test(name)))?.app;
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

// ---------------------------------------------------------------------------------------------------------------------------
// The redactor: every string that comes from the model or from a page and reaches a line, a label or the detail goes through it.
// It is heuristic and says so: it takes out what has the shape of a credential (URL user and query, `key=value` pairs of secret
// names, bearer tokens, selector values, long opaque tokens); a plain word that happens to be a secret cannot be told from any
// other word and stays.

const SECRET_NAMES = "pass(?:word|wd|code)?|pwd|token|secret|api[-_]?key|key|auth\\w*|bearer|session\\w*|sid|cookie|jwt|otp|pin|credential\\w*|private\\w*";
const PAIR = new RegExp(`\\b(${SECRET_NAMES})\\b(["']?\\s*[:=]\\s*)(?:(?:basic|bearer|token)\\s+)?(?:"[^"]*"|'[^']*'|[^\\s,;&]+)`, "gi");
const ATTRIBUTE = /\[\s*(value|(?=[\w-]*(?:pass|token|secret|key|auth|session|cookie|otp|pin))[\w-]+)\s*[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[^\]\s]*)\s*\]/gi;
const HIDDEN = "已隐藏";

// The texts here can be whole pages or encoded files. Each of these looks at a run of characters once: a pattern that starts
// again at every word inside a run takes time that grows with the square of its length.

/** Whether the characters right before `end` are the scheme of a URL. */
function endsWithScheme(text: string, end: number): boolean {
  for (let i = end - 1; i >= 0 && /[a-z0-9+.-]/i.test(text[i]!); i--) {
    if (/[a-z]/i.test(text[i]!) && (i === 0 || !/\w/.test(text[i - 1]!))) return true;
  }
  return false;
}

/** Masks each JWT: three parts with dots between them, the first of which starts with `eyJ`. */
function maskJwts(text: string): string {
  if (!text.includes("eyJ")) return text;
  const runs = [...text.matchAll(/[\w-]+/g)].map(({ 0: run, index }) => ({ run, from: index, to: index + run.length }));
  let out = "";
  let done = 0;
  for (let i = 0; i + 1 < runs.length; i++) {
    const head = runs[i]!;
    const body = runs[i + 1]!;
    if (body.from !== head.to + 1 || body.run.length < 5 || text[head.to] !== "." || text[body.to] !== ".") continue;
    const at = head.run.search(/\beyJ[\w-]{5,}/);
    if (at < 0) continue;
    const signature = runs[i + 2];
    const signed = signature?.from === body.to + 1;
    out += `${text.slice(done, head.from + at)}…`;
    done = signed ? signature.to : body.to + 1;
    i += signed ? 2 : 1;
  }
  return out + text.slice(done);
}

/** A run of letters, digits and dashes, masked when it is a token: 20 characters or more with a letter and a digit. */
function maskToken(run: string): string {
  let from = 0;
  let to = run.length;
  while (run[from] === "-") from++;
  while (to > from && run[to - 1] === "-") to--;
  return to - from >= 20 && /\d/.test(run) && /[A-Za-z]/.test(run) ? `${run.slice(0, from)}…${run.slice(to)}` : run;
}

/**
 * A string from the model or a page, safe to show: URL user, password, query and fragment are cut (anywhere in the text, with
 * or without a scheme), bearer and basic credentials and `name: value` pairs of secret names are masked, selector values
 * (`[value='…']`) and long opaque tokens (JWTs, hex, mixed letters and digits of 20 or more) are masked, and the result is
 * one line, clipped to `max`.
 */
export function redact(value: string, max = 120): string {
  let out = oneLine(value);
  out = out.replace(/:\/\/[^\s/?#@]*@/g, (found, at: number, all: string) => (endsWithScheme(all, at) ? "://" : found));
  out = out.replace(/(^|[\s(<"'[])[^\s/@:()<>"'[\]]+(?::[^\s/@()<>"'[\]]*)?@(?=[\w.-]+)/g, "$1");
  // Scan each word once. Retrying a greedy URL match at every offset stalls on encoded images.
  out = out.replace(/\S+/g, word => {
    const path = word.search(/[/.]/);
    if (path < 0) return word;
    const suffix = word.slice(path).search(/[?#]/);
    return suffix < 0 ? word : word.slice(0, path + suffix);
  });
  out = out.replace(/\b(bearer|basic)\s+[\w.~+/=-]{4,}/gi, `$1 ${HIDDEN}`);
  out = out.replace(PAIR, `$1$2${HIDDEN}`);
  out = out.replace(ATTRIBUTE, `[$1=${HIDDEN}]`);
  out = maskJwts(out);
  out = out.replace(/[\w-]{20,}/g, maskToken);
  out = out.replace(/\b[0-9a-f]{20,}\b/gi, "…");
  return clip(out, max);
}

/**
 * The app a finished call really drove: Codex's result says which surface it used (`_meta["codex/toolSurface"].kind`,
 * `browserUse` or `computerUse`). Absent until the result is here and for any runtime that does not say.
 */
export function stepAppOf(output: unknown): StepApp | undefined {
  const surface = object(object(object(output)._meta)["codex/toolSurface"]);
  return surface.kind === "browserUse" ? "browser" : surface.kind === "computerUse" ? "computer" : undefined;
}

/** The text of an MCP result (`{ content: [{ type: "text", text }], isError }`): its text parts, and how many images came back. */
export function mcpText(output: unknown): string | undefined {
  const content = object(output).content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  let images = 0;
  for (const part of content) {
    const entry = object(part);
    if (entry.type === "text" && typeof entry.text === "string" && entry.text.trim()) parts.push(entry.text);
    else if (entry.type === "image") images++;
  }
  if (images) parts.push(`（${images} 张图片，未在此显示）`);
  return parts.length ? parts.join("\n") : undefined;
}

/** A tool's name without the prefix its server gives every tool (`preview_`, `browser_`), lower-cased. */
const base = (name: string) => name.toLowerCase().replace(/^(preview|browser)_/, "");

/**
 * The tools whose result is a short status and can be shown (after the redactor): they navigate, open or close a tab, list
 * tabs, change the window or acknowledge a click or a scroll. Any other tool's result (page text, a snapshot, headers, a
 * script's output, the result of finding, filling or typing, the computer tool) is hidden: only its size shows.
 */
export const RESULT_SHOWN: ReadonlySet<string> = new Set([
  "navigate", "goto", "start", "stop", "list", "tabs_create", "tabs_create_mcp", "tabs_close", "tabs_context", "tabs_context_mcp",
  "resize", "resize_window", "click", "hover", "scroll", "scroll_to", "back", "forward", "reload", "wait",
]);
/** A shown result longer than this is hidden too: a long result is page content, not a status. */
const RESULT_SHOWN_MAX = 160;

// Count Unicode code points without allocating an array for the entire hidden payload.
function characterCount(value: string): number {
  let size = 0;
  for (const _ of value) size++;
  return size;
}

/**
 * A step's result as the detail's text. It is hidden by default ("结果已隐藏（N 个字符）"); only a tool in `RESULT_SHOWN`
 * shows its text, redacted, and only when it is short. The result of any other MCP tool is not read here at all.
 */
export function stepResult(name: string, output: unknown): string | undefined {
  const shown = typeof output === "string" ? (output.trim() ? output : undefined) : mcpText(output);
  if (shown === undefined) return undefined;
  // Screenshot tools can return a whole encoded image as text. Only process short, displayable statuses.
  if (RESULT_SHOWN.has(base(name)) && shown.length <= RESULT_SHOWN_MAX) {
    const line = redact(shown, RESULT_SHOWN_MAX + 1);
    if (line.length <= RESULT_SHOWN_MAX) return line;
  }
  return `结果已隐藏（${characterCount(shown)} 个字符）`;
}

/** A failed step's line for the detail: only that it failed and how long its error was. An error's words can be page content or
 * a typed value, and no heuristic can tell, so they are not shown. */
export function stepFailure(error: unknown): string {
  const message = typeof error === "string" ? error : text(object(error).message) || mcpText(error) || "";
  return message.trim() ? `步骤失败（错误信息已隐藏，${characterCount(message)} 个字符）` : "步骤失败";
}

/** An own property of a table, never one inherited from `Object.prototype` (`constructor`, `toString`, `__proto__`). */
const own = <T>(table: Record<string, T>, key: unknown): T | undefined =>
  typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

const first = (input: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    const value = text(input[key]);
    if (value.trim()) return oneLine(value);
  }
  return "";
};

/** A target as one short piece of text: a URL as its host, a selector or label through the redactor. */
const target = (input: Record<string, unknown>) => {
  const url = first(input, ["url"]);
  if (url) return hostOf(url);
  return redact(first(input, ["selector", "locator", "element", "query", "label"]), 40);
};

/**
 * The actions a click-and-type tool (`computer`, `preview_act`) has, as verb phrases. Only these are named: any other value
 * of `action` is shown as a plain "操作", never echoed. `key` and `text` are not named (a typed value stays out).
 */
export const ACTIONS: Record<string, string> = {
  screenshot: "截取屏幕", zoom: "放大查看", left_click: "点击", right_click: "右键点击", double_click: "双击", triple_click: "三击",
  middle_click: "中键点击", left_click_drag: "拖动", mouse_move: "移动指针", hover: "移动指针", scroll: "滚动", scroll_to: "滚动到元素",
  type: "输入文字", key: "按键", hold_key: "按住按键", wait: "等待", cursor_position: "读取指针位置", left_mouse_down: "按下鼠标",
  left_mouse_up: "松开鼠标", click: "点击", press: "按键", select: "选择", check: "勾选", uncheck: "取消勾选", focus: "聚焦",
  clear: "清空", fill: "输入文字", drag: "拖动", back: "后退", forward: "前进", reload: "刷新",
};
const actionLine = (action: unknown) => own(ACTIONS, action) ?? "操作";

const named: Record<string, (input: Record<string, unknown>) => string> = {
  navigate: i => target(i) ? `打开 ${target(i)}` : "打开页面",
  goto: i => target(i) ? `打开 ${target(i)}` : "打开页面",
  start: i => target(i) ? `打开 ${target(i)}` : "启动预览",
  stop: () => "停止预览",
  tabs_create: () => "新建标签页",
  tabs_create_mcp: () => "新建标签页",
  tabs_close: () => "关闭标签页",
  tabs_context: () => "查看标签页",
  tabs_context_mcp: () => "查看标签页",
  list: () => "查看预览",
  click: i => target(i) ? `点击 ${target(i)}` : "点击",
  fill: i => target(i) ? `在 ${target(i)} 输入` : "输入文字",
  type: i => target(i) ? `在 ${target(i)} 输入` : "输入文字",
  form_input: i => target(i) ? `填写 ${target(i)}` : "填写表单",
  act: i => actionLine(i.action),
  screenshot: () => "截取页面",
  snapshot: () => "读取页面",
  read_page: () => "读取页面",
  get_page_text: () => "读取页面文字",
  find: i => first(i, ["query"]) ? `查找 ${redact(first(i, ["query"]), 40)}` : "查找页面元素",
  inspect: i => target(i) ? `检查 ${target(i)}` : "检查元素",
  eval: () => "执行页面脚本",
  evaluate: () => "执行页面脚本",
  javascript_tool: () => "执行页面脚本",
  console_logs: () => "查看控制台",
  logs: () => "查看控制台",
  read_console_messages: () => "查看控制台",
  network: () => "查看网络请求",
  read_network_requests: () => "查看网络请求",
  resize: () => "调整窗口大小",
  resize_window: () => "调整窗口大小",
  batch: i => Array.isArray(i.actions) ? `批量操作 ${i.actions.length} 步` : "批量操作",
};

/**
 * The one line a step is shown as. `title` is what the runtime or the model gave the step (`title`, `action_summary`),
 * through the redactor; without one the line is derived from the tool and its target. `undefined` when the call is none of the
 * known shapes: the caller keeps the tool's own "server.tool" name.
 */
export function stepTitle(server: string, name: string, input: unknown): string | undefined {
  if (!stepApp(server, name)) return undefined;
  const args = object(input);
  const given = first(args, ["title", "action_summary"]);
  if (given) return redact(given, 120) || undefined;
  const key = base(name);
  if (key === "computer") return text(args.action) ? actionLine(args.action) : "电脑操作";
  const line = own(named, key)?.(args);
  return typeof line === "string" && line ? clip(line, 120) : undefined;
}

/** Arguments shown as text (through the redactor): what the step acted on. Opaque handles (`tabId`, `serverId`, `ref`) are not
 * shown at all: they tell the reader nothing. */
const SHOWN_TEXT = new Set(["selector", "locator", "element", "label", "query"]);
/** Arguments shown only when they really are a number or a flag, and in the few words a setting can have. */
const SHOWN_NUMBER = new Set(["scale", "width", "height", "duration", "timeout_ms", "limit", "lines"]);
const SHOWN_FLAG = new Set(["foreground", "onlyErrors"]);
const SHOWN_WORD: Record<string, ReadonlySet<string>> = {
  preset: new Set(["mobile", "tablet", "desktop", "laptop"]),
  colorScheme: new Set(["light", "dark", "no-preference"]),
  level: new Set(["error", "warn", "warning", "info", "log", "debug", "all"]),
};
/** Arguments that hold what was typed, run or kept private: their value is never shown, only its length. Matched on the
 * name alone, whatever field the value went into. */
const CONTENT = /^(text|value|values|chars|input|keys?|script|expression|code|content|data|body|payload)$|pass|secret|token|api[-_]?key|cookie|auth|bearer|session|jwt|pin$|private|otp|credential|cvv|card/i;

/** A URL as its host and path (the path through the redactor): no user, password, port, query or fragment. A URL that is
 * not an http(s) or ws(s) address shows as a fixed label, never as its own text. */
export function safeUrl(url: string): string {
  const parts = hostAndPath(url);
  if (!parts) return hostOf(url);
  const path = parts.path === "/" ? "" : redact(parts.path, 80);
  return clip(`${parts.host}${path}`, 80);
}

/**
 * The call's arguments as readable `[name, value]` rows for the step's detail, from an allowlist: where the step acted (its
 * action when it is a known one, tab, selector, label, a URL as host and path, a coordinate), each through the redactor.
 * What was typed or run (`text`, `value`, `code`, `keys`, a script) and anything named like a secret shows only "已隐藏（N 个字符）",
 * whatever field it went into; a script shows "（脚本，N 个字符）" (the step's title says what it did). Other arguments are
 * left out, and nested values are never dumped as JSON. The call's own title is the row's line and not repeated here.
 */
export function stepArgs(input: unknown): [string, string][] {
  const rows: [string, string][] = [];
  for (const [key, value] of Object.entries(object(input))) {
    if (rows.length === 8) break;
    if (CONTENT.test(key)) {
      const size = typeof value === "string" ? (value.trim() ? characterCount(value) : 0) : Array.isArray(value) ? value.length : 0;
      if (size) rows.push([key, key === "code" || key === "script" ? `（脚本，${size} 个字符）` : `已隐藏（${size} 个字符）`]);
    } else if (key === "url" && typeof value === "string") {
      if (value.trim()) rows.push([key, safeUrl(value)]);
    } else if (key === "action") {
      if (typeof value === "string" && own(ACTIONS, value) !== undefined) rows.push([key, value]);
    } else if (SHOWN_TEXT.has(key)) {
      const line = typeof value === "string" && value.trim() ? redact(value, 120) : "";
      if (line) rows.push([key, line]);
    } else if (SHOWN_NUMBER.has(key)) {
      if (typeof value === "number" && Number.isFinite(value)) rows.push([key, String(value)]);
    } else if (SHOWN_FLAG.has(key)) {
      if (typeof value === "boolean") rows.push([key, String(value)]);
    } else if (key === "coordinate") {
      if (Array.isArray(value) && value.length <= 4 && value.every(item => typeof item === "number" && Number.isFinite(item))) rows.push([key, value.join(", ")]);
    } else if (own(SHOWN_WORD, key)?.has(typeof value === "string" ? value : "")) {
      rows.push([key, String(value)]);
    }
  }
  return rows;
}
