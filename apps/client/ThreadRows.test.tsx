// The thread page's text rows (Desktop-Thread): Markdown in replies and bubbles, a recorded
// reasoning item as a quiet 思考过程 row. Headless: `nsh test ThreadRows.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async () => {
  const app = await open("./testing/ThreadRowsApp.tsx", { platform: "macos", width: 900, height: 2400, clock: {} });
  await app.waitFor("id:assistant:rows-a1");
  return app;
};

test("a reply renders its Markdown instead of showing the syntax", async () => {
  const app = await start();
  const text = app.texts().join("\n");
  for (const shown of ["根因", "读取原始请求体", "校验 HMAC", "raw = request.get_data()", "修复说明", "只改这里，L94 的日志级别保持原样。"]) {
    expect(text).toContain(shown);
  }
  for (const syntax of ["## ", "**", "```", "](https://", "- 读取"]) expect(text).not.toContain(syntax);
});

test("a reply's code block has its language header, wrap and copy", async () => {
  const app = await start();
  await app.waitFor("id:code-block:rows-a1#0");
  expect(app.shows("id:code-block:rows-a1#0:language")).toBe(true);
  expect(app.texts()).toContain("Python");
  expect(app.shows("id:code-block:rows-a1#0:wrap")).toBe(true);
  await app.press("id:code-block:rows-a1#0:copy");
  expect(app.clipboard()).toBe("raw = request.get_data()\nsig = hmac_sha256(secret, raw)");
  expect(app.spanStyle("id:code-block:rows-a1#0:code >> text:sig =").color).toBe("#161616ff");
});

test("an image in a reply stays an inert chip", async () => {
  const app = await start();
  await app.waitFor("id:assistant:rows-a1 >> id:inert-image");
  expect(app.count("id:inert-image")).toBe(1);
});

test("the user's bubble renders Markdown and keeps its meta line", async () => {
  const app = await start();
  const text = app.texts().join("\n");
  expect(text).toContain("来自 iPhone · 10:02");
  expect(text).not.toContain("**线上**");
  expect(text).toContain("Mac mini · Claude Code · 10:12");
});

test("a recorded reasoning item is a collapsed 思考过程 row that opens to its text", async () => {
  const app = await start();
  await app.waitFor("id:worklog:itm_think");
  const closed = app.texts().join("\n");
  expect(closed).toContain("思考过程");
  expect(closed).not.toContain("› reasoning");
  expect(closed).not.toContain("先看日志，再看签名。");
  // Collapsed: the row is a button and there is no text box under it; pressing opens it, pressing again shuts it.
  expect(app.shows("id:reasoning:itm_think")).toBe(false);
  await app.press("id:worklog:itm_think");
  await app.waitFor("id:reasoning:itm_think");
  expect(app.texts().join("\n")).toContain("先看日志，再看签名。");
  await app.press("id:worklog:itm_think");
  expect(app.shows("id:reasoning:itm_think")).toBe(false);
});

test("a run of calls and thinking is one run line with its sentence over tool-call rows", async () => {
  const app = await start();
  await app.waitFor("id:worklog:itm_cmd");
  const text = app.texts().join("\n");
  // The sentence counts the calls by what they did; the thought adds no clause. A failed call is marked on the line.
  expect(app.shows("id:run-sentence:itm_cmd")).toBe(true);
  expect(text).toContain("运行 1 个命令、调用 1 个 MCP 工具");
  expect(text).toContain("· 1 个失败");
  for (const raw of ["› tool_call", "› usage", "› reasoning", "› compaction"]) expect(text).not.toContain(raw);
  // The failed command opens the line and itself; the tool call shows its name and short arguments.
  await app.waitFor("id:call-output:itm_cmd:itm_cmd");
  const opened = app.texts().join("\n");
  expect(opened).toContain("退出码 7");
  expect(opened).toContain("berth.list_services");
  expect(opened).toContain("project: pay，region: hk");
  expect(opened).toContain("curl: (7) Failed to connect");
  // The thinking row opens to the runtime's words.
  await app.press("id:call:itm_cmd:itm_think2");
  await app.waitFor("id:call-output:itm_cmd:itm_think2");
  expect(app.texts().join("\n")).toContain("健康检查不通，换个办法");
});

test("config warnings are one quiet collapsed row that opens to their lines; an error keeps its card", async () => {
  const app = await start();
  await app.waitFor("id:warnings:itm_w1");
  const closed = app.texts().join("\n");
  // Three records, two distinct texts: "2 条配置警告", and no card of their own.
  expect(closed).toContain("2 条配置警告");
  expect(closed).not.toContain("fixture_key");
  for (const id of ["itm_w1", "itm_w2", "itm_w3"]) expect(app.shows(`id:notice:${id}`)).toBe(false);
  expect(app.shows("id:warning-line:itm_w1")).toBe(false);
  // A warning the person may need to act on (plan_changed) keeps its card and ends the run; the error is still the red card.
  expect(app.shows("id:notice:itm_wa")).toBe(true);
  expect(closed).toContain("计划已变化或无法读取");
  expect(closed).not.toContain("Fixture plan changed after it was shown");
  expect(app.shows("id:notice:itm_e")).toBe(true);
  await app.press("id:warnings:itm_w1");
  await app.waitFor("id:warning-line:itm_w1");
  const opened = app.texts().join("\n");
  // A block each: the repeated warning's count is a chip, `code` is mono without its backticks (WarningGroup.test.tsx has the rest).
  expect(app.texts()).toContain("Fixture config warning: unknown key fixture_key");
  expect(app.texts()).toContain("Fixture config warning: invalid value for fixture_mode");
  expect(app.shows("id:warning-count:itm_w1")).toBe(true);
  expect(app.shows("id:warning-count:itm_w3")).toBe(false);
  expect(opened).not.toContain("×2");
  await app.press("id:warnings:itm_w1");
  expect(app.shows("id:warning-line:itm_w1")).toBe(false);
});

/** The measured size of every warning row: "frame:<row id>=<w>x<h>". */
const frames = async (app: App) => {
  await app.press("id:probe-frames");
  await app.waitFor("text:/^frame:/");
  const out: Record<string, { width: number; height: number }> = {};
  for (const line of app.texts()) {
    const m = /^frame:(.+)=(\d+)x(\d+)$/.exec(line);
    if (m) out[m[1]!] = { width: +m[2]!, height: +m[3]! };
  }
  return out;
};

test("a long path-like warning stays one line inside the column while closed and shows in full when opened", async () => {
  const app = await start();
  await app.waitFor("id:warnings:itm_w5");
  // A single warning is its own text on the row; closed, it is cut to one line (the text is still whole in the row).
  const closed = (await frames(app))["warnings:itm_w5"]!;
  expect(closed.height).toBeLessThan(26);
  expect(closed.width).toBeLessThanOrEqual(808 - 48);
  expect(app.texts().join("\n")).toContain("settings.toml because it is deliberately long");
  expect(app.shows("id:warning-line:itm_w5")).toBe(false);
  await app.press("id:warnings:itm_w5");
  await app.waitUntil(() => app.texts().join("\n").includes("⌄ Fixture config warning: cannot read /Users/fixture/"));
  expect(app.texts().join("\n")).toContain("settings.toml because it is deliberately long");
  // Still inside the column while it wraps.
  expect((await frames(app))["warnings:itm_w5"]!.width).toBeLessThanOrEqual(808 - 48);
});

test("a stop request is one quiet line by its code, not a card and not its English text", async () => {
  const app = await start();
  await app.waitFor("id:notice-line:itm_i");
  const text = app.texts().join("\n");
  expect(text).toContain("已请求停止");
  expect(text).not.toContain("Interrupt requested");
  expect(app.shows("id:notice:itm_i")).toBe(false);
  // A line like the 工作记录 line, with no fill of its own (the card's is the fill-weak grey).
  expect(app.viewStyle("id:notice-line:itm_i")?.backgroundColor).toBeUndefined();
});

test("notices, errors, compaction and questions use the existing cards", async () => {
  const app = await start();
  await app.waitFor("id:notice:itm_n");
  const text = app.texts().join("\n");
  expect(text).toContain("守护进程已重启");
  expect(text).not.toContain("bosund restarted");
  expect(text).toContain("与运行时的连接中断");
  expect(text).toContain("codex app-server exited");
  expect(text).toContain("上下文已压缩");
  expect(text).toContain("182,000");
  // A question with options is the card with its options; one without is the question text only.
  await app.waitFor("id:option:itm_q:1");
  expect(text).toContain("怎么装到测试环境？");
  expect(app.shows("id:option:itm_qt:1")).toBe(false);
  expect(app.shows("id:submit:itm_qt")).toBe(false);
  expect(text).toContain("L94 的日志级别要保留吗？");
});
