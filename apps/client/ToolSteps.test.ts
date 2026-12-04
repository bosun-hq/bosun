// Browser and computer-use steps as data (#578): which tool calls are steps, the one line each is shown as, the arguments and
// results of a step, the ticker's state machine and the step list's scroll thresholds. Records are hand-built after the shapes
// of real Codex rollouts and Claude transcripts (field names and tool names only; every value is invented). No UI.
//   nsh test ToolSteps.test.ts
import { expect, test } from "nsh/test";
import type { RecordBody } from "@bosun/protocol";
import { timelineItem } from "./src/data/record-view";
import { swapMotion, TICKER_DWELL_MS, TICKER_IDLE, tickerStep, type TickerState } from "./src/data/run-ticker";
import { edgesOf, fadeGradient, followsEnd, listScrolls, nextFollowing, START_EDGES, STEP_AREA_HEIGHT, STEP_FADE, STEP_LIST_HEIGHT, STEP_LIST_ROWS } from "./src/data/step-scroll";
import { hostOf } from "./src/data/tool-labels";
import { callLabel, runHeader, toolKind } from "./src/data/tool-run";
import { mcpText, redact, safeUrl, stepApp, stepAppOf, stepArgs, stepResult, stepTitle, STEP_RULES } from "./src/data/tool-steps";
import type { ToolCall, WorkLogItem } from "./src/data/types";

const record = (kind: RecordBody["kind"], item: string, data: RecordBody["data"], status: RecordBody["status"] = "completed"): RecordBody =>
  ({ item, kind, data, status, ts: 100, run: "run_1" }) as RecordBody;
const call = (body: RecordBody) => (timelineItem(body) as WorkLogItem).call!;

// Codex's computer-use call: the `js` tool of `cua_repl`, with a `title` the model wrote; its result says which surface it used.
const codexStep = (item: string, title: string | undefined, status: RecordBody["status"] = "completed", surface?: "browserUse" | "computerUse") =>
  record("tool_call", item, {
    server: "cua_repl", name: "js", input: { code: "await app.click(12)", ...(title && { title }) },
    ...(status !== "running" && {
      output: { content: [{ type: "text", text: "clicked" }], isError: false, ...(surface && { _meta: { "codex/toolSurface": { kind: surface } } }) },
    }),
    durationMs: 800,
  }, status);

test("the table decides what is a step: browser servers, computer use, Codex's cua_repl; no other tool is one", () => {
  expect(stepApp("claude-in-chrome", "navigate")).toBe("browser");
  expect(stepApp("Claude_Browser", "preview_click")).toBe("browser");
  expect(stepApp("Claude_Browser", "computer")).toBe("browser");
  expect(stepApp("playwright", "browser_click")).toBe("browser");
  expect(stepApp("t3-code", "preview_navigate")).toBe("browser");
  expect(stepApp("computer-use", "screenshot")).toBe("computer");
  expect(stepApp("cua_repl", "js")).toBe("computer");
  expect(stepApp("somewhere", "browser_snapshot")).toBe("browser");
  // Not steps: a built-in tool (even one named like a browser tool), another tool of a known server, any other MCP tool.
  expect(stepApp("claude", "browser_click")).toBeUndefined();
  expect(stepApp("t3-code", "t3_thread_send")).toBeUndefined();
  expect(stepApp("berth", "deploy")).toBeUndefined();
  expect(stepApp("codex_apps", "github.fetch_issue")).toBeUndefined();
  expect(STEP_RULES.length).toBeGreaterThan(0);
  expect(toolKind("cua_repl", "js")).toBe("step");
  expect(toolKind("berth", "deploy")).toBe("mcp");
  expect(toolKind("claude", "Bash")).toBe("shell");
});

test("a result that says which surface was used decides the app; until then the table's", () => {
  expect(stepAppOf({ _meta: { "codex/toolSurface": { kind: "browserUse", backend: "chrome" } } })).toBe("browser");
  expect(stepAppOf({ _meta: { "codex/toolSurface": { kind: "computerUse", app: { appId: "x" } } } })).toBe("computer");
  expect(stepAppOf({ content: [] })).toBeUndefined();
  expect(stepAppOf("text")).toBeUndefined();
  expect(call(codexStep("c1", "Opening the form", "running")).app).toBe("computer");
  expect(call(codexStep("c2", "Opening the form", "completed", "browserUse")).app).toBe("browser");
  expect(call(codexStep("c3", "Opening the form", "completed", "computerUse")).app).toBe("computer");
  expect(call(codexStep("c4", "Opening the form", "completed")).app).toBe("computer");
});

test("a title the runtime gave the step is the line as written; without one the line is derived from the tool and its target", () => {
  // Given: Codex's `title`, Claude's `action_summary`.
  expect(stepTitle("cua_repl", "js", { code: "x", title: "Verifying both bundle IDs in the Apple portal" })).toBe("Verifying both bundle IDs in the Apple portal");
  expect(stepTitle("Claude_Browser", "computer", { action: "left_click", coordinate: [3, 4], action_summary: "Click Create" })).toBe("Click Create");
  expect(stepTitle("cua_repl", "js", { title: `${"long ".repeat(40)}` })!.length).toBeLessThanOrEqual(120);
  // Derived: a verb and the target (a host for a URL, a selector or label as it is).
  expect(stepTitle("claude-in-chrome", "navigate", { url: "https://developer.apple.com/account/resources", tabId: "7" })).toBe("打开 developer.apple.com");
  expect(stepTitle("Claude_Browser", "preview_click", { serverId: "s1", selector: "#create" })).toBe("点击 #create");
  expect(stepTitle("Claude_Browser", "preview_fill", { serverId: "s1", selector: "#identifier", value: "dev.example.app" })).toBe("在 #identifier 输入");
  expect(stepTitle("Claude_Browser", "find", { tabId: "7", query: "Register button" })).toBe("查找 Register button");
  expect(stepTitle("Claude_Browser", "preview_screenshot", { serverId: "s1" })).toBe("截取页面");
  expect(stepTitle("Claude_Browser", "preview_snapshot", { serverId: "s1" })).toBe("读取页面");
  expect(stepTitle("Claude_Browser", "javascript_tool", { action: "javascript_exec", text: "document.title" })).toBe("执行页面脚本");
  expect(stepTitle("Claude_Browser", "browser_batch", { actions: [{}, {}, {}] })).toBe("批量操作 3 步");
  expect(stepTitle("Claude_Browser", "computer", { action: "key", text: "Return" })).toBe("按键");
  expect(stepTitle("Claude_Browser", "computer", { action: "left_click" })).toBe("点击");
  expect(stepTitle("t3-code", "preview_act", { action: "left_click", selector: "button" })).toBe("点击");
  // Unknown action or tool: honest fallbacks, never a made-up sentence.
  expect(stepTitle("Claude_Browser", "computer", { action: "frobnicate" })).toBe("操作");
  expect(stepTitle("Claude_Browser", "something_new", {})).toBeUndefined();
  expect(stepTitle("cua_repl", "js", { code: "await app.click(1)" })).toBeUndefined();
  // Not a step: no line at all (a terminal tool's `title` is not a step's).
  expect(stepTitle("terminal", "run_in_terminal", { command: "ls", title: "List" })).toBeUndefined();
});

test("a typed value is never part of a line", () => {
  expect(stepTitle("Claude_Browser", "preview_fill", { selector: "#password", value: "hunter2" })).not.toContain("hunter2");
  expect(stepTitle("claude-in-chrome", "form_input", { ref: "ref_3", value: "hunter2" })).not.toContain("hunter2");
  expect(stepTitle("Claude_Browser", "computer", { action: "type", text: "hunter2" })).not.toContain("hunter2");
});

test("the detail shows an allowlist; what was typed or run shows only its size, whatever field it went into", () => {
  // Where the step acted is shown; the typed value is not, with an opaque ref, a label, or a selector that says nothing.
  expect(stepArgs({ selector: "#password", value: "hunter2", serverId: "s1" })).toEqual([["selector", "#password"], ["value", "已隐藏（7 个字符）"]]);
  // Opaque handles (tab, server, ref) are not shown at all.
  expect(stepArgs({ ref: "ref_3", value: "hunter2", tabId: "3" })).toEqual([["value", "已隐藏（7 个字符）"]]);
  expect(stepArgs({ selector: "form", label: "Password", value: "hunter2" })).toEqual([["selector", "form"], ["label", "Password"], ["value", "已隐藏（7 个字符）"]]);
  expect(stepArgs({ action: "type", text: "hunter2" })).toEqual([["action", "type"], ["text", "已隐藏（7 个字符）"]]);
  expect(stepArgs({ selector: "input[name=pin]", text: "1234" })).toEqual([["selector", "input[name=pin]"], ["text", "已隐藏（4 个字符）"]]);
  expect(stepArgs({ action: "key", text: "Return" })[1]).toEqual(["text", "已隐藏（6 个字符）"]);
  expect(stepArgs({ keys: "abc", chars: "def", input: "ghi", script: "x()", expression: "document.cookie" }).map(row => row[1])).toEqual([
    "已隐藏（3 个字符）", "已隐藏（3 个字符）", "已隐藏（3 个字符）", "（脚本，3 个字符）", "已隐藏（15 个字符）",
  ]);
  // Names that look like credentials are hidden too, in any spelling.
  const secrets = { password: "a", apiKey: "b", authToken: "c", authorization: "d", bearer: "e", sessionId: "f", jwt: "g", pin: "h", privateKey: "i", otp: "j", cookie: "k" };
  for (const [name, value] of Object.entries(secrets)) expect(stepArgs({ [name]: value })).toEqual([[name, "已隐藏（1 个字符）"]]);
  // A script (Codex's `code`) is only its size: the title says what the step did.
  expect(stepArgs({ code: "page.fill('#pw', 'hunter2')", title: "Typing it" })).toEqual([["code", "（脚本，27 个字符）"]]);
  // A URL is its host and path: no user, password, port, query or fragment.
  expect(stepArgs({ url: "https://user:pw@example.com:8443/cb?access_token=abc&code=xyz#frag", tabId: "3" })).toEqual([["url", "example.com/cb"]]);
  // Unknown arguments are left out (not an allowlisted name), nested values are never dumped, a coordinate reads as numbers.
  expect(stepArgs({ title: "A step", actions: [{ a: 1 }], nested: { b: 2 }, whatever: "x", coordinate: [3, 4], scale: 0.5 })).toEqual([["coordinate", "3, 4"], ["scale", "0.5"]]);
  expect(stepArgs({ selector: "x".repeat(400) })[0]![1].length).toBe(120);
  expect(stepArgs(null)).toEqual([]);
  expect(stepArgs(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`other${i}`, "v"]))).length).toBe(0);
  expect(stepArgs(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`password${i}`, "v"]))).length).toBe(8);
  // Whatever the shape, no value of a hidden name reaches a row.
  const rows = JSON.stringify(stepArgs({ ref: "r", value: "TOPSECRET", code: "TOPSECRET", url: "https://h.example/?t=TOPSECRET", text: "TOPSECRET" }));
  expect(rows).not.toContain("TOPSECRET");
});

test("settings are shown only when they are what they should be: numbers, flags and a few words, never a string in their place", () => {
  expect(stepArgs({ scale: 0.5, width: 800, height: 600, duration: 2, limit: 10, lines: 5, timeout_ms: 3000, foreground: true }).map(row => row[0]))
    .toEqual(["scale", "width", "height", "duration", "limit", "lines", "timeout_ms", "foreground"]);
  expect(stepArgs({ onlyErrors: false, preset: "mobile", colorScheme: "dark", level: "error", coordinate: [3, 4] }).map(row => row[0]))
    .toEqual(["onlyErrors", "preset", "colorScheme", "level", "coordinate"]);
  for (const key of ["scale", "width", "height", "duration", "limit", "lines", "timeout_ms", "foreground", "onlyErrors", "preset", "colorScheme", "level", "coordinate", "action"]) {
    expect(stepArgs({ [key]: "TOPSECRET123" })).toEqual([]);
    expect(stepArgs({ [key]: ["TOPSECRET123"] })).toEqual([]);
  }
  expect(stepArgs({ action: "left_click" })).toEqual([["action", "left_click"]]);
  expect(stepArgs({ action: "toString" })).toEqual([]);
});

test("a URL is shown as its host: never its user, password, port, query or fragment", () => {
  expect(hostOf("https://user:pw@example.com:8443/a/b?token=1#x")).toBe("example.com");
  expect(hostOf("http://example.com")).toBe("example.com");
  expect(hostOf("wss://example.com/socket?t=1")).toBe("example.com");
  expect(hostOf("https://[::1]:8080/x")).toBe("[::1]");
  expect(hostOf("example.com/path?token=abc")).toBe("example.com");
  expect(hostOf("pw@example.com/path")).toBe("example.com");
  expect(safeUrl("https://user:pw@example.com:8443/a/b?token=1#x")).toBe("example.com/a/b");
  expect(safeUrl("https://example.com/")).toBe("example.com");
  expect(stepTitle("claude-in-chrome", "navigate", { url: "https://user:pw@example.com:8443/cb?code=1" })).toBe("打开 example.com");
  // The built-in WebFetch line uses the same host.
  const fetched = call(record("tool_call", "w1", { server: "claude", name: "WebFetch", input: { url: "https://user:pw@example.com/x?k=1" } }));
  expect(fetched.target).toBe("example.com");
  expect(fetched.summary).not.toContain("pw");
});

const M = "TOPSECRET123";

test("a URL that is not an http(s) or ws(s) address, or does not parse, is a fixed label and is never echoed", () => {
  const hostile = [
    `https://user:${M}@host.com:8443/p?t=${M}#${M}`, `http://[::1]:80/x?${M}`, `javascript:alert('${M}')`, `data:text/plain;base64,${M}`,
    `host.com:${M}@x`, `${M}@host.com/p`, `//user:${M}@h.com/`, `https://a.com@evil.com:${M}/`, `https://${M}@`, `HTTPS://u:${M}@h/`,
    `mailto:${M}@x.com`, `ftp://u:${M}@h`, `https:\\\\u:${M}@h`, `https://h.com\\@${M}`, ` \thttps://u:${M}@h`, `https:/u:${M}@h`,
    `file:///Users/${M}`, `wss://x.com/?${M}`, `tel:${M}`, `about:blank#${M}`, `blob:https://x/${M}`, `chrome://${M}`, `x://y;${M}/`,
    `https://h.com:${M}/`, `https://h.com:99999/${M}`, `https://u:${M}@`, `${M}:${M}@h`,
  ];
  for (const url of hostile) {
    expect(hostOf(url)).not.toContain(M);
    expect(safeUrl(url)).not.toContain(M);
  }
  for (const url of [`javascript:alert('${M}')`, `data:text/plain;base64,${M}`, `mailto:${M}@x.com`, `tel:${M}`, `blob:https://x/${M}`, `chrome://${M}`,
    `about:blank#${M}`, `//user:${M}@h.com/`, `https://${M}@`, `https://a.com@evil.com:${M}/`, `https://h.com:${M}/`, `ftp://u:${M}@h`]) {
    expect(hostOf(url)).toBe("页面");
    expect(safeUrl(url)).toBe("页面");
  }
  expect(hostOf(`file:///Users/${M}`)).toBe("本地页面");
  expect(hostOf(`https://u:${M}@h.com/`)).toBe("h.com");
  expect(safeUrl(`https://h.com/a@${M}`)).toBe("h.com");
});

test("the redactor takes out what has the shape of a credential and leaves what reads well", () => {
  const out = (value: string) => redact(value, 200);
  expect(out(`Visit https://u:${M}@h.com/a?token=${M}#frag now`)).toBe("Visit https://h.com/a now");
  expect(out(`user:${M}@host.example then`)).toBe("host.example then");
  expect(out(`login password=${M}`)).not.toContain(M);
  expect(out(`"api_key": "${M}"`)).not.toContain(M);
  expect(out(`Authorization: Bearer ${M}`)).not.toContain(M);
  expect(out(`Authorization: Basic ${M}==`)).not.toContain(M);
  expect(out(`token: ${M}; pin=${M}; session_id=${M}; cookie=${M}; otp: ${M}; jwt=${M}; credential=${M}`)).not.toContain(M);
  expect(out(`input[value='${M}']`)).toBe("input[value=已隐藏]");
  expect(out(`input[value="${M}"][name=x]`)).toContain("[name=x]");
  expect(out(`input[name=password][data-token='${M}']`)).not.toContain(M);
  expect(out("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r")).toBe("…");
  expect(out("sessionabcdef0123456789xyz is here")).toBe("… is here");
  expect(out("0123456789abcdef0123456789abcdef")).toBe("…");
  // What reads well stays.
  for (const fine of ["Opening the project settings", "点击 “Create”", "button[type=submit]", "developer.apple.com/account/resources/identifiers/list", "#create", "Enter the key press"]) {
    expect(out(fine)).toBe(fine);
  }
  // One line, clipped.
  expect(redact("a\n\n  b\tc", 50)).toBe("a b c");
  expect(redact("x".repeat(500), 40).length).toBe(40);
});

test("the hostile matrix: no secret shape reaches a title, summary, argument, result, a11y line or the searchable summary", () => {
  const servers: [string, string][] = [
    ["claude-in-chrome", "navigate"], ["Claude_Browser", "computer"], ["Claude_Browser", "form_input"], ["Claude_Browser", "javascript_tool"],
    ["Claude_Browser", "read_network_requests"], ["Claude_Browser", "get_page_text"], ["Claude_Browser", "find"], ["Claude_Browser", "tabs_create_mcp"],
    ["cua_repl", "js"], ["t3-code", "preview_act"], ["t3-code", "preview_navigate"], ["t3-code", "preview_fill"], ["playwright", "browser_type"],
    ["playwright", "browser_fill_form"], ["x", "browser_click"], ["playwright", "constructor"], ["playwright", "__proto__"], ["playwright", "toString"],
  ];
  const inputs: Record<string, unknown>[] = [
    { url: `https://u:${M}@h.com:99/p?t=${M}` }, { url: `javascript:${M}` }, { url: `data:text/html,${M}` }, { url: `//u:${M}@h/` },
    { action: "type", text: M }, { action: M }, { action: "__proto__" }, { action: "constructor" }, { action: "toString" },
    { ref: "ref_1", value: M }, { text: M }, { code: `fetch('x?${M}')`, title: "Open page", completion_summary: M }, { code: M, title: "Open page" },
    { code: M, title: `Visit https://u:${M}@h.com/?token=${M}` }, { code: M, title: `login password=${M}` },
    { action: "left_click", action_summary: `Click with token: ${M}` }, { query: `find api_key=${M}` }, { selector: `input[value='${M}']` },
    { label: `Bearer ${M}` }, { element: `[data-token="${M}"]` }, { actions: [{ text: M }] }, { fields: [{ name: "pw", value: M }] },
    { keys: M }, { chars: M }, { input: M }, { script: M }, { expression: M }, { value: M, selector: "form" }, { password: M }, { cookie: M },
  ];
  const bearer = { content: [{ type: "text", text: `Authorization: Bearer ${M}` }] };
  const bad: string[] = [];
  const row = (server: string, name: string, input: unknown, output: unknown, error?: unknown, status = "completed") =>
    timelineItem(record("tool_call", "i1", { server, name, input, ...(output !== undefined && { output }), ...(error !== undefined && { error }), durationMs: 5 }, status as RecordBody["status"])) as WorkLogItem;
  const check = (label: string, value: unknown) => { if (JSON.stringify(value)?.includes(M)) bad.push(label); };
  for (const [server, name] of servers) {
    for (const input of inputs) {
      const item = row(server, name, input, bearer);
      check(`row ${server}.${name} ${JSON.stringify(input).slice(0, 50)}`, item);
      check(`label ${server}.${name}`, callLabel(item.call!));
      expect(typeof item.call!.title === "string" || item.call!.title === undefined).toBe(true);
    }
    check(`result ${server}.${name}`, row(server, name, {}, bearer));
    check(`result string ${server}.${name}`, row(server, name, {}, `Authorization: Bearer ${M}`));
    check(`failed object ${server}.${name}`, row(server, name, {}, undefined, { message: M }, "failed"));
    check(`failed string ${server}.${name}`, row(server, name, {}, undefined, `boom ${M}`, "failed"));
    check(`failed output ${server}.${name}`, row(server, name, {}, `error ${M}`, undefined, "failed"));
  }
  // Every other result shape of tools that show a result: the redactor catches what is shaped like a credential.
  for (const name of ["navigate", "tabs_context", "click", "scroll", "start", "list", "resize"]) {
    check(`shown result ${name}`, row("claude-in-chrome", name, {}, `Done. Authorization: Bearer ${M}; token=${M}; https://u:${M}@h.com/?k=${M}`));
  }
  // Results of tools that read the page, run scripts or set headers are hidden whole.
  for (const name of ["get_page_text", "read_page", "browser_snapshot", "preview_snapshot", "page_text", "read_page_source", "browser_run_code", "browser_run_script",
    "browser_http_headers", "browser_file_upload", "form_input", "computer", "find", "preview_act", "javascript_tool", "read_network_requests", "get_cookies",
    "read_console_messages", "preview_logs", "browser_evaluate", "browser_take_screenshot", "browser_storage_state"]) {
    const srv = name.startsWith("preview") ? "t3-code" : name.startsWith("browser_") ? "playwright" : "Claude_Browser";
    const item = row(srv, name, {}, bearer);
    check(`hidden result ${name}`, item);
    expect(item.call!.output).toMatch(/^结果已隐藏（\d+ 个字符）$/);
  }
  // Codex's script result is hidden whole, whatever its shape.
  for (const output of [`tok ${M}`, { result: M, content: [{ type: "text", text: "ok" }] }, { content: [{ type: "text", text: M }] }, bearer]) {
    const item = row("cua_repl", "js", { code: "x", title: "Open page" }, output);
    check("cua result", item);
    expect(item.call!.output === undefined || /^结果已隐藏/.test(item.call!.output)).toBe(true);
  }
  // The searchable summary of the row is clean too.
  check("summary", row("cua_repl", "js", { code: M, title: `Open https://u:${M}@h.com/?t=${M}`, completion_summary: M }, undefined).summary);
  expect(bad).toEqual([]);
});

test("a step's result: hidden by default, shown only for a short status of a navigating, tab or click tool; legitimate steps still read well", () => {
  expect(stepResult("navigate", "Navigated")).toBe("Navigated");
  expect(stepResult("preview_click", "Clicked")).toBe("Clicked");
  expect(stepResult("tabs_context_mcp", { content: [{ type: "text", text: "Tab 1: https://example.com/a?x=1" }] })).toBe("Tab 1: https://example.com/a");
  // Not on the list: hidden, with its size.
  expect(stepResult("js", { content: [{ type: "text", text: "tree" }] })).toBe("结果已隐藏（4 个字符）");
  expect(stepResult("get_page_text", "Some page text")).toBe("结果已隐藏（14 个字符）");
  expect(stepResult("find", "ref_3: button Create")).toBe("结果已隐藏（20 个字符）");
  // On the list but long (page content, not a status): hidden.
  expect(stepResult("navigate", "x ".repeat(200))).toBe("结果已隐藏（400 个字符）");
  expect(stepResult("navigate", { isError: false })).toBeUndefined();
  // A legitimate step reads well in its row.
  const nav = call(record("tool_call", "k1", { server: "claude-in-chrome", name: "navigate", input: { url: "https://developer.apple.com/account" }, output: "Navigated" }));
  expect(nav).toMatchObject({ title: "打开 developer.apple.com", output: "Navigated" });
  const click = call(record("tool_call", "k2", { server: "Claude_Browser", name: "preview_click", input: { serverId: "s1", selector: "button.create" }, output: "Clicked" }));
  expect(click).toMatchObject({ title: "点击 button.create", output: "Clicked" });
  expect(click.args).toEqual([["selector", "button.create"]]);
  // A failed step says that it failed and how long its error was; the error's words are not shown.
  const failed = call(record("tool_call", "k3", { server: "cua_repl", name: "js", input: { title: "Clicking Register" }, error: { message: `boom ${M}` } }, "failed"));
  expect(failed.output).toBe("步骤失败（错误信息已隐藏，17 个字符）");
  expect(call(record("tool_call", "k4", { server: "cua_repl", name: "js", input: { title: "Clicking Register" } }, "failed")).output).toBe("步骤失败");
});

test("a tool or action named like an Object.prototype member is no title and never breaks the line", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    expect(stepTitle("claude-in-chrome", name, {})).toBeUndefined();
    expect(stepTitle("claude-in-chrome", name, { action: name })).toBeUndefined();
  }
  for (const action of ["constructor", "toString", "__proto__"]) {
    expect(stepTitle("t3-code", "preview_act", { action })).toBe("操作");
    expect(stepTitle("Claude_Browser", "computer", { action })).toBe("操作");
  }
  expect(stepTitle("t3-code", "preview_act", { action: "x".repeat(300) })!.length).toBeLessThanOrEqual(120);
});

test("an MCP result is its text; images are counted, not drawn", () => {
  expect(mcpText({ content: [{ type: "text", text: "Found 3 buttons" }, { type: "text", text: "second" }], isError: false })).toBe("Found 3 buttons\nsecond");
  expect(mcpText({ content: [{ type: "image", data: "…" }, { type: "text", text: "after" }] })).toBe("after\n（1 张图片，未在此显示）");
  expect(mcpText({ content: [] })).toBeUndefined();
  expect(mcpText("plain")).toBeUndefined();
  expect(mcpText({ isError: false })).toBeUndefined();
});

test("a Codex step's record becomes one row: its title, its arguments, its result's text, the duration it carries", () => {
  const done = call(codexStep("c1", "Entering the existing Live Activity bundle identifier", "completed", "browserUse"));
  expect(done).toMatchObject({
    kind: "step", app: "browser", title: "Entering the existing Live Activity bundle identifier", status: "ok", duration: "0.8s",
    summary: "Entering the existing Live Activity bundle identifier", output: "结果已隐藏（7 个字符）",
  });
  expect(done.args).toEqual([["code", "（脚本，19 个字符）"]]);
  // The old " · k: v" tail is for plain MCP calls; a step has its title.
  expect(done.after).toBeUndefined();
  const running = call(codexStep("c2", "Opening the form", "running"));
  expect(running).toMatchObject({ kind: "step", status: "running", app: "computer" });
  expect(running.output).toBeUndefined();
  // A step without a title in its record keeps the tool's own name, and says nothing more.
  const bare = call(codexStep("c3", undefined));
  expect(bare.title).toBeUndefined();
  expect(bare.summary).toBe("cua_repl.js");
  // A failed step carries its error text.
  const failed = call(record("tool_call", "c4", { server: "cua_repl", name: "js", input: { title: "Clicking Register" }, output: null, error: { message: "element not found" } }, "failed"));
  expect(failed).toMatchObject({ status: "failed", title: "Clicking Register", output: "步骤失败（错误信息已隐藏，17 个字符）" });
});

test("a Claude step's record: derived line, the secret hidden in its arguments, its result as text", () => {
  const nav = call(record("tool_call", "n1", { server: "claude-in-chrome", name: "navigate", input: { url: "https://developer.apple.com/account", tabId: "3" }, output: "Navigated" }));
  expect(nav).toMatchObject({ kind: "step", app: "browser", title: "打开 developer.apple.com", output: "Navigated" });
  expect(nav.args).toEqual([["url", "developer.apple.com/account"]]);
  const fill = call(record("tool_call", "n2", { server: "Claude_Browser", name: "preview_fill", input: { serverId: "s", selector: "input[name=password]", value: "hunter2" } }, "running"));
  expect(fill.title).toBe("在 input[name=password] 输入");
  expect(JSON.stringify(fill)).not.toContain("hunter2");
  // A plain MCP tool is not a step and keeps its row as before: its result's text is not read (only top-level plain values).
  const plain = call(record("tool_call", "n3", { server: "codex_apps", name: "github.fetch_issue", input: { issue_number: 5 }, output: { content: [{ type: "text", text: "Issue body" }], isError: false } }));
  expect(plain).toMatchObject({ kind: "mcp", output: "isError: false" });
  expect(JSON.stringify(plain)).not.toContain("Issue body");
  expect(plain.title).toBeUndefined();
  expect(plain.args).toBeUndefined();
});

const step = (id: string, status: ToolCall["status"] = "ok"): ToolCall => ({ id, status, kind: "step", app: "browser", title: `Step ${id}`, summary: `Step ${id}`, duration: "" });
const cmd = (id: string): ToolCall => ({ id, status: "ok", kind: "shell", summary: "运行 ", code: "ls", duration: "" });

test("a run of one kind reads as the thing itself; a mixed run counts by kind; the newest step is named while live", () => {
  const commands = Array.from({ length: 7 }, (_, i) => cmd(`c${i}`));
  expect(runHeader(commands, { live: false }).sentence).toBe("已运行 7 条命令");
  expect(runHeader(commands, { live: true }).sentence).toBe("正在运行 7 条命令");
  const steps = Array.from({ length: 12 }, (_, i) => step(`s${i}`));
  expect(runHeader(steps, { live: false }).sentence).toBe("12 个步骤");
  expect(runHeader(steps, { live: false }).succeeded).toBe(true);
  expect(runHeader(steps, { live: true }).sentence).toBe("正在执行 12 个步骤");
  expect(runHeader([...commands, ...steps.slice(0, 2)], { live: false }).sentence).toBe("运行 7 个命令、执行 2 个步骤");
  expect(runHeader([step("a"), step("b", "running")], { live: true }).latest).toBe("Step b");
  // Failed steps are counted apart, as any call.
  expect(runHeader([step("a"), step("b", "failed")], { live: false })).toMatchObject({ failed: 1, succeeded: false });
});

test("an orphaned running step (its turn is over) is neither live nor a success", () => {
  const header = runHeader([step("a"), step("b", "running")], { live: false, turn: false });
  expect(header).toMatchObject({ live: false, succeeded: false, latest: null });
});

// The ticker.
const at = (state: TickerState, latest: string | null, now: number) => tickerStep(state, latest, now);

test("ticker: the first live step shows at once; a next one waits out the dwell, then the newest wins", () => {
  let u = at(TICKER_IDLE, "s1", 1_000);
  expect(u).toEqual({ state: { shown: "s1", since: 1_000 } });
  // s2 comes 100 ms later: it waits for what is left of the dwell.
  u = at(u.state, "s2", 1_100);
  expect(u.state.shown).toBe("s1");
  expect(u.wait).toBe(TICKER_DWELL_MS - 100);
  // s3 and s4 arrive meanwhile: nothing queues; at the deadline the newest is the one shown.
  u = at(u.state, "s4", 1_000 + TICKER_DWELL_MS);
  expect(u).toEqual({ state: { shown: "s4", since: 1_000 + TICKER_DWELL_MS } });
  // The step on the row is the newest: nothing to do.
  expect(at(u.state, "s4", 5_000)).toEqual({ state: u.state });
  // After the dwell a new step swaps in without waiting.
  expect(at(u.state, "s5", u.state.since + TICKER_DWELL_MS + 1).state.shown).toBe("s5");
});

test("ticker: a burst of fast steps swaps at most once per dwell and never strobes through the stale ones", () => {
  let state = at(TICKER_IDLE, "s0", 0).state;
  const shown: string[] = [state.shown!];
  let pendingUntil = -1;
  // A step every 50 ms for 2 s; a swap happens only when the dwell has passed.
  for (let i = 1; i <= 40; i++) {
    const now = i * 50;
    const u = at(state, `s${i}`, now);
    if (u.wait !== undefined) pendingUntil = now + u.wait;
    else if (u.state.shown !== state.shown) {
      // Every swap goes to the step that is newest at that moment: no stale step is replayed.
      expect(u.state.shown).toBe(`s${i}`);
      shown.push(u.state.shown!);
    }
    state = u.state;
  }
  expect(pendingUntil).toBeGreaterThan(0);
  expect(shown.length).toBeLessThanOrEqual(Math.floor(2_000 / TICKER_DWELL_MS) + 1);
});

test("ticker: when the run is no longer live it goes idle and stays so; an orphan never ticks", () => {
  const shown = at(TICKER_IDLE, "s1", 0).state;
  expect(at(shown, null, 10)).toEqual({ state: TICKER_IDLE });
  // Idle with no live step: nothing is shown and nothing is scheduled, however often it is asked.
  for (const now of [0, 1_000, 1_000_000]) expect(at(TICKER_IDLE, null, now)).toEqual({ state: TICKER_IDLE });
  // A clock that stepped back never holds a step longer than one dwell.
  expect(at({ shown: "s1", since: 10_000 }, "s2", 0).wait).toBe(TICKER_DWELL_MS);
});

test("step list: more than eight rows scroll in an area of their own; the fade shows only where there is more", () => {
  expect(STEP_LIST_ROWS).toBe(8);
  expect(listScrolls(8)).toBe(false);
  expect(listScrolls(9)).toBe(true);
  expect(STEP_LIST_HEIGHT).toBe(8 * 30 + 7 * 2);
  // The area adds one fade's height, so the fade covers the peek of the ninth row and none of the eight.
  expect(STEP_AREA_HEIGHT).toBe(STEP_LIST_HEIGHT + STEP_FADE);
  // At the top: more below only. In the middle: both. At the end: more above only.
  expect(edgesOf(0, 254, 600)).toEqual({ top: false, bottom: true });
  expect(edgesOf(100, 254, 600)).toEqual({ top: true, bottom: true });
  expect(edgesOf(346, 254, 600)).toEqual({ top: true, bottom: false });
  expect(START_EDGES).toEqual({ top: false, bottom: true });
  // The reader follows the end only at the end, and a hair from it still counts.
  expect(followsEnd(edgesOf(346, 254, 600))).toBe(true);
  expect(followsEnd(edgesOf(344, 254, 600))).toBe(true);
  expect(followsEnd(edgesOf(100, 254, 600))).toBe(false);
  // A strip is the card's surface over the end of the content and clear toward the middle.
  expect(fadeGradient("top", "#fff")).toBe("linear-gradient(to bottom, #fff, transparent)");
  expect(fadeGradient("bottom", "#fff")).toBe("linear-gradient(to top, #fff, transparent)");
});

test("other MCP tools' results are not read; the secret and task servers among them", () => {
  for (const server of ["bosun-secret", "bosun", "bosun-task", "codex_apps"]) {
    const row = call(record("tool_call", `r_${server}`, { server, name: "fetch", input: {}, output: { content: [{ type: "text", text: "response body with a secret" }], isError: false } }));
    expect(row.kind).toBe("mcp");
    expect(JSON.stringify(row)).not.toContain("response body");
  }
});

test("reduced motion plays no slide: the swap is a plain change", () => {
  expect(swapMotion(true)).toBeUndefined();
  expect(swapMotion(false)).toMatchObject({ duration: 180, keyframes: { translateY: [8, 0], opacity: [0, 1] } });
});

test("following the end is the reader's choice: content growing or the list's own scroll never changes it", () => {
  const bottom = edgesOf(346, 254, 600);
  const middle = edgesOf(100, 254, 600);
  // The reader scrolls up: not following. Back to the end: following.
  expect(nextFollowing(true, { moved: true, edges: middle, pinned: false })).toBe(false);
  expect(nextFollowing(false, { moved: true, edges: bottom, pinned: false })).toBe(true);
  // A row arrives: the offset did not move but the content grew, so the end is no longer in view. Still following.
  expect(nextFollowing(true, { moved: false, edges: edgesOf(346, 254, 662), pinned: false })).toBe(true);
  // The list's own scroll to the end, still settling while another row lands: still following.
  expect(nextFollowing(true, { moved: true, edges: edgesOf(346, 254, 662), pinned: true })).toBe(true);
  // A reader who had left the end is not pulled back by either.
  expect(nextFollowing(false, { moved: false, edges: bottom, pinned: false })).toBe(false);
  expect(nextFollowing(false, { moved: true, edges: bottom, pinned: true })).toBe(false);
});
