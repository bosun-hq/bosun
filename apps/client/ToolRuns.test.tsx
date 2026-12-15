// Tool-call runs, single calls, output boxes and file-change cards in the thread (#578), from records as a live thread has
// them (testing/ToolCardsApp.tsx). Headless: `nsh test ToolRuns.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (scenario: string, wait: string, params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/ToolCardsApp.tsx", { platform: "macos", width: 1000, height: 900, clock: {}, host: { params: { scenario, ...params } } });
  await app.waitFor(wait);
  return app;
};
const text = (app: App) => app.texts().join("\n");

test("a completed run with three approved commands opens inline and survives closing and reopening", async () => {
  const app = await start("commands", "id:worklog:cmd0");
  for (const close of ["run-close:cmd0", "worklog:cmd0"]) {
    await app.press("id:worklog:cmd0");
    await app.waitFor("id:tools-inline:cmd0 >> id:call:cmd0:cmd2");
    expect(app.shows("id:tools-scroll:cmd0")).toBe(false);
    for (const label of ["git status", "无匹配", "git diff"]) expect(text(app)).toContain(label);
    await app.press("id:call:cmd0:cmd1");
    await app.waitFor("id:approval:receipt1");
    await app.press("id:call:cmd0:cmd1");
    await app.press("id:" + close);
    await app.waitFor("id:tools-inline:cmd0", { state: "gone" });
  }
});

test("approved commands and reasoning form one disclosure with per-command receipts", async () => {
  const app = await start("approved", "id:worklog:thought");
  expect(text(app)).toContain("已运行 3 条命令");
  expect(text(app)).not.toContain("先核对工作区状态。");
  expect(app.shows("id:approval:receipt0")).toBe(false);
  expect(app.shows("id:run-marks:thought")).toBe(false);
  await app.press("id:worklog:thought");
  await app.waitFor("id:call:thought:cmd2");
  expect(text(app)).toContain("无匹配");
  await app.press("id:call:thought:thought");
  await app.waitFor("text:先核对工作区状态。");
  await app.press("id:call:thought:cmd1");
  await app.waitFor("id:approval:receipt1");
  expect(app.shows("id:approval:receipt0")).toBe(false);
  expect(text(app)).toContain("未找到匹配项 · 退出码 1");
  await app.press("id:receipt-toggle:receipt1");
  await app.waitFor("id:receipt-action:receipt1");
  await app.press("id:worklog:thought");
  await app.waitFor("id:approval:receipt1", { state: "gone" });
});

test("a phone keeps the work log compact with the receipt below its command", async () => {
  const app = await open("./testing/ToolCardsApp.tsx", { platform: "ios", width: 390, height: 844, clock: {},
    host: { params: { scenario: "approved", phone: "1" } } });
  await app.waitFor("id:worklog:thought");
  expect(app.shows("id:approval:receipt0")).toBe(false);
  await app.press("id:worklog:thought");
  await app.waitFor("id:call:thought:cmd0");
  await app.press("id:call:thought:cmd0");
  await app.waitFor("id:approval:receipt0");
  await app.press("id:receipt-toggle:receipt0");
  await app.waitFor("id:receipt-action:receipt0");
});

test("a run settled well is one quiet line with its sentence; its rows are mounted only when it opens", async () => {
  const app = await start("settled", "id:worklog:c1");
  expect(app.shows("id:run-sentence:c1")).toBe(true);
  expect(text(app)).toContain("读取 2 个文件、搜索 1 次、运行 1 个命令");
  // Settled: no present tense, no newest-call label, a quiet check (named in the line's label), no marks.
  expect(text(app)).not.toContain("正在");
  expect(app.shows("id:run-latest:c1")).toBe(false);
  expect(app.shows("id:run-marks:c1")).toBe(false);
  expect(app.shows("label:读取 2 个文件、搜索 1 次、运行 1 个命令，已完成")).toBe(true);
  expect(app.shows("id:call:c1:c1")).toBe(false);
  await app.press("id:worklog:c1");
  await app.waitFor("id:call:c1:c4");
  for (const id of ["c1", "c2", "c3", "c4"]) expect(app.shows(`id:call-state:c1:${id}:ok`)).toBe(true);
  // A call's row: verb and target, the duration the record carries; nothing for a call whose record has none.
  expect(text(app)).toContain("读取 ");
  expect(text(app)).toContain("sign.py");
  expect(text(app)).toContain("0.4s");
  expect(text(app)).toContain("12s");
  // An exit code of zero is not shown.
  expect(text(app)).not.toContain("退出码");
  await app.press("id:worklog:c1");
  expect(app.shows("id:call:c1:c1")).toBe(false);
});

test("a live run is in present tense, names its newest call and pulses; nothing says it is done", async () => {
  const app = await start("live", "id:worklog:c1");
  expect(text(app)).toContain("正在读取 2 个文件、运行 1 个命令");
  expect(app.shows("id:run-latest:c1")).toBe(true);
  expect(text(app)).toContain("运行 pytest tests/test_sign.py");
  expect(app.shows("label:正在读取 2 个文件、运行 1 个命令")).toBe(true);
  expect(app.shows("label:正在读取 2 个文件、运行 1 个命令，已完成")).toBe(false);
  await app.press("id:worklog:c1");
  await app.waitFor("id:call:c1:c3");
  expect(app.shows("id:call-state:c1:c3:running")).toBe(true);
  expect(app.shows("id:call-state:c1:c1:ok")).toBe(true);
});

test("a run with a failed call opens by itself with the error in the output box; the reader's choice wins after that", async () => {
  const app = await start("failed", "id:worklog:c1");
  await app.waitFor("id:call-output:c1:c2");
  expect(app.shows("id:run-marks:c1")).toBe(true);
  expect(text(app)).toContain("· 1 个失败、1 个已中断");
  expect(app.shows("id:call-state:c1:c2:failed")).toBe(true);
  expect(app.shows("id:call-state:c1:c3:interrupted")).toBe(true);
  expect(app.shows("label:读取 1 个文件、运行 2 个命令，1 个失败、1 个已中断")).toBe(true);
  // The exit code is on the right and in danger ink, with the duration; the output is mono in the same ink.
  expect(app.shows("id:call:c1:c2 >> text:退出码 7")).toBe(true);
  expect(app.shows("id:call:c1:c2 >> text:2.1s")).toBe(true);
  const danger = app.spanStyle("id:call:c1:c2 >> text:退出码 7").color;
  expect(app.spanStyle("id:call-output:c1:c2 >> text:/curl: \\(7\\)/").color).toBe(danger);
  // The settled ones stay shut, and an interrupted call says so.
  expect(app.shows("id:call-output:c1:c1")).toBe(false);
  expect(app.shows("id:call:c1:c3 >> text:已中断")).toBe(true);
  await app.press("id:worklog:c1");
  expect(app.shows("id:call:c1:c2")).toBe(false);
  await app.press("id:worklog:c1");
  await app.waitFor("id:call:c1:c2");
});

test("a call that never settled, in a thread that is not working, is unknown: no spinner, no check", async () => {
  const app = await start("orphan", "id:worklog:c1");
  expect(text(app)).not.toContain("正在");
  expect(app.shows("label:读取 1 个文件、运行 1 个命令")).toBe(true);
  await app.press("id:worklog:c1");
  await app.waitFor("id:call:c1:c2");
  expect(app.shows("id:call-state:c1:c2:unknown")).toBe(true);
  expect(app.shows("id:call-state:c1:c2:running")).toBe(false);
  expect(app.shows("id:call:c1:c2 >> text:未完成")).toBe(true);
});

test("a command still running when the agent has gone on to prose or the user steers is really running", async () => {
  // Liveness is the turn's: prose after a running call (a background command) does not make it an orphan.
  const app = await start("orphan", "id:worklog:c1", { working: "1" });
  await app.press("id:worklog:c1");
  await app.waitFor("id:call:c1:c2");
  expect(app.shows("id:call-state:c1:c2:running")).toBe(true);
  const steered = await start("steer", "id:worklog:c1", { working: "1" });
  await steered.press("id:worklog:c1");
  await steered.waitFor("id:call:c1:c2");
  expect(steered.shows("id:call-state:c1:c2:running")).toBe(true);
  expect(text(steered)).toContain("正在读取 1 个文件、运行 1 个命令");
});

test("a record that never settled before a message that started another turn is an orphan even while the thread works", async () => {
  const app = await start("stale", "id:worklog:c1", { working: "1" });
  await app.press("id:worklog:c1");
  await app.waitFor("id:call:c1:c2");
  expect(app.shows("id:call-state:c1:c2:running")).toBe(false);
  expect(app.shows("id:call-state:c1:c2:unknown")).toBe(true);
  expect(text(app)).not.toContain("正在");
});

test("the run's open state is the store's: it survives its rows being unmounted and mounted again", async () => {
  const app = await start("settled", "id:worklog:c1", { probes: "1" });
  await app.press("id:worklog:c1");
  await app.waitFor("id:call:c1:c4");
  await app.press("id:probe-hide");
  expect(app.shows("id:worklog:c1")).toBe(false);
  await app.press("id:probe-show");
  await app.waitFor("id:call:c1:c4");
  // A press after that still closes it: the same state, not a fresh one.
  await app.press("id:worklog:c1");
  expect(app.shows("id:call:c1:c4")).toBe(false);
});

test("a failure that arrives opens a run nobody chose to open, and leaves one the reader shut alone", async () => {
  const untouched = await start("grow", "id:worklog:c1", { probes: "1" });
  expect(untouched.shows("id:call:c1:c1")).toBe(false);
  await untouched.press("id:probe-fail");
  await untouched.waitFor("id:call:c1:c3");
  expect(text(untouched)).toContain("· 1 个失败");
  // The reader opened the run and shut it again: that choice stands when the failure arrives.
  const shut = await start("grow", "id:worklog:c1", { probes: "1" });
  await shut.press("id:worklog:c1");
  await shut.waitFor("id:call:c1:c1");
  await shut.press("id:worklog:c1");
  await shut.press("id:probe-fail");
  await shut.waitFor("id:run-marks:c1");
  expect(text(shut)).toContain("· 1 个失败");
  expect(shut.shows("id:call:c1:c1")).toBe(false);
});

test("one call is its own row, with the full path for assistive technology, not a run", async () => {
  const app = await start("single", "id:call:c1:c1");
  expect(app.shows("id:worklog:c1")).toBe(false);
  expect(app.shows("label:读取 sign.py，路径 /work/pay/src/sign.py，已完成，0.4s")).toBe(true);
  expect(app.shows("id:call-state:c1:c1:ok")).toBe(true);
});

test("long output shows its head, 显示全部输出 is offered because the whole text is here, and a cut record says so", async () => {
  const app = await start("output", "id:worklog:c1");
  await app.waitFor("id:call-output:c1:c1");
  // Failed output opens by itself with a bounded preview in the timeline.
  expect(app.shows("id:call-output-box:c1:c1")).toBe(true);
  expect(text(app)).toContain("line 001");
  expect(text(app)).not.toContain("line 400");
  expect(app.shows("id:output-all:c1:c1")).toBe(true);
  await app.press("id:output-all:c1:c1");
  expect(text(app)).toContain("line 400");
  expect(app.shows("id:output-all:c1:c1")).toBe(false);
  // The second record kept only part of its output: its box offers the rest it has, then says it is cut.
  await app.waitFor("id:call-output:c1:c2");
  expect(app.shows("id:output-all:c1:c2")).toBe(true);
  expect(app.shows("id:output-cut:c1:c2")).toBe(false);
  await app.press("id:output-all:c1:c2");
  expect(app.shows("id:output-cut:c1:c2")).toBe(true);
});

test("completed tool output remains available through repeated call and run disclosure", async () => {
  const app = await start("failed", "id:call-output:c1:c2");
  const row = "id:call:c1:c2";
  const output = "id:call-output:c1:c2";
  const result = `${output} >> text:/curl: \\(7\\)/`;
  for (let reopen = 0; reopen < 2; reopen++) {
    await app.press(row);
    await app.waitFor(output, { state: "gone" });
    await app.press(row);
    await app.waitFor(result, { timeout: 1500 });
    await app.press("id:worklog:c1");
    await app.waitFor(output, { state: "gone" });
    await app.press("id:worklog:c1");
    await app.waitFor(result, { timeout: 1500 });
  }
});

test("a successful long command paints a bounded preview on reopen and scrolls in the conversation", async () => {
  const app = await start("output-reopen", "id:worklog:skill");
  const run = "id:worklog:skill";
  const row = "id:call:skill:skill";
  const preview = "id:call-output-box:skill:skill";
  const showAll = "id:output-all:skill:skill";
  const scrollState = () => (app.texts().find(value => value.startsWith("Output scroll: ")) ?? "")
    .slice("Output scroll: ".length).split("/").map(Number);
  await app.press(run);
  await app.press(row);
  for (let reopen = 0; reopen < 2; reopen++) {
    await app.waitFor(`${preview} >> text:/line 001/`);
    expect(text(app)).not.toContain("line 011");
    await app.press(run);
    await app.waitFor(preview, { state: "gone" });
    await app.press(run);
  }
  await app.waitFor(`${preview} >> text:/line 001/`);
  await app.press("id:copy-output:skill:skill");
  expect(app.clipboard()).toContain("line 400");

  // Scrolling from the output moves the conversation, so rows after the preview remain reachable.
  const before = scrollState()[0] ?? 0;
  await app.scroll(preview, 240);
  await app.waitUntil(() => (scrollState()[0] ?? 0) > before);
  const previewHeight = scrollState()[1] ?? 0;
  await app.scroll("id:tool-cards", -800);
  await app.press(showAll);
  await app.waitFor(`${preview} >> text:/line 400/`);
  await app.scroll("id:tool-cards", 1_000);
  await app.waitUntil(() => (scrollState()[1] ?? 0) > previewHeight + 4_000);
  await app.scroll("id:tool-cards", -10_000);
  await app.press("id:output-less:skill:skill");
  expect(text(app)).not.toContain("line 400");
  await app.waitFor(showAll);
});

test("a rename, a deletion and a cut-off diff are named; the turn's rollup totals them", async () => {
  const app = await start("rollup", "id:rollup:rollup:f1");
  // Five files changed (a rename and a deletion among them), one with its diff cut off, so the totals say they are partial:
  // the cut-off file adds no counts, the rest add up (+2 +3 +1, −1 −1 −2).
  expect(text(app)).toContain("5 个文件已修改");
  expect(app.shows("id:rollup-partial:rollup:f1")).toBe(true);
  expect(app.shows("id:rollup:rollup:f1 >> text:+6")).toBe(true);
  expect(app.shows("id:rollup:rollup:f1 >> text:−4")).toBe(true);
  // The last four records are one collapsed line; it opens to the cards.
  await app.press("id:file-group:f2");
  expect(app.shows("label:重命名 old_sign.py → legacy_sign.py，路径 src/old_sign.py，新增 1 行，删除 1 行")).toBe(true);
  expect(app.shows("label:删除 tmp.py，路径 src/tmp.py，新增 0 行，删除 2 行")).toBe(true);
  expect(app.shows("id:file-cut:f3:0")).toBe(true);
  expect(app.shows("id:file-copy:f3:0")).toBe(false);
});

test("a rollup file opens to its edits collapsed; only the card pressed mounts its diff", async () => {
  const app = await start("rollup", "id:rollup:rollup:f1");
  await app.press("id:rollup-file:rollup:f1:src/tmp.py");
  await app.waitFor("id:file-row:f5:0");
  expect(app.shows("id:file-diff:f5:0")).toBe(false);
  await app.press("id:file-row:f5:0");
  await app.waitFor("id:file-diff:f5:0");
  expect(app.count("id:file-diff:f5:0")).toBe(1);
});

test("a diff over 2000 lines shows 2000, says so, and 复制 diff copies all of it and says that", async () => {
  const app = await start("bigdiff", "id:file-row:f1:0");
  await app.press("id:file-row:f1:0");
  await app.waitFor("id:file-cap:f1:0");
  expect(text(app)).toContain("line 2000");
  expect(text(app)).not.toContain("line 2001");
  expect(text(app)).toContain("仅显示前 2,000 行，复制的是完整 diff");
  expect(app.shows("label:复制完整 diff")).toBe(true);
  await app.press("id:file-copy:f1:0");
  const copied = app.clipboard() ?? "";
  expect(copied.startsWith("--- /dev/null\n+++ b/data/big.txt\n@@ -0,0 +1,2100 @@\n+line 1\n")).toBe(true);
  expect(copied.endsWith("+line 2100\n")).toBe(true);
});

test("a snippet's card draws no line numbers (they count the excerpt) and no note about them; the sign and the bar stay", async () => {
  const app = await start("snippet", "id:file-row:f1:0");
  await app.press("id:file-row:f1:0");
  await app.waitFor("id:file-diff:f1:0");
  expect(app.shows("id:file-diff:f1:0 >> text:raw = request.get_data()")).toBe(true);
  expect(app.count("label:/^[旧新]行 \\d+$/")).toBe(0);
  expect(text(app)).not.toContain("片段内行号");
  expect(app.shows("label:新增")).toBe(true);
  expect(app.shows("label:删除")).toBe(true);
});

test("the rollup shows the first twenty files and 显示更多 for the rest", async () => {
  const app = await start("many", "id:rollup:rollup:f0");
  expect(text(app)).toContain("25 个文件已修改");
  expect(app.shows("id:rollup-file:rollup:f0:src/mod19.ts")).toBe(true);
  expect(app.shows("id:rollup-file:rollup:f0:src/mod20.ts")).toBe(false);
  expect(app.shows("id:rollup-more:rollup:f0 >> text:显示更多（5）")).toBe(true);
  await app.press("id:rollup-more:rollup:f0");
  expect(app.shows("id:rollup-file:rollup:f0:src/mod24.ts")).toBe(true);
  expect(app.shows("id:rollup-more:rollup:f0")).toBe(false);
});

test("a file change that says running spins only while its turn works; restored and idle it says it never finished", async () => {
  const idle = await start("filerun", "id:file-row:f1:0");
  expect(text(idle)).toContain("未完成");
  const working = await start("filerun", "id:file-row:f1:0", { working: "1" });
  expect(text(working)).not.toContain("未完成");
});

test("a run of 75 calls mounts none of its rows until it opens, then its newest 8; the rest are behind a line that shows 50 at a time", async () => {
  const app = await start("longrun", "id:worklog:c0");
  expect(text(app)).toContain("已运行 75 条命令");
  expect(app.shows("id:call:c0:c0")).toBe(false);
  expect(app.shows("id:call:c0:c74")).toBe(false);
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c74");
  expect(app.shows("id:call-state:c0:c74:ok")).toBe(true);
  expect(app.shows("id:call:c0:c67")).toBe(true);
  expect(app.shows("id:call:c0:c66")).toBe(false);
  expect(app.shows("id:call:c0:c0")).toBe(false);
  expect(app.shows("id:run-gap:c0:c0 >> text:前面 67 步")).toBe(true);
  await app.press("id:run-gap:c0:c0");
  await app.waitFor("id:call:c0:c17");
  expect(app.shows("id:call:c0:c16")).toBe(false);
  expect(app.shows("id:run-gap:c0:c0 >> text:前面 17 步")).toBe(true);
  await app.press("id:run-gap:c0:c0");
  await app.waitFor("id:call:c0:c0");
  expect(app.count("id:run-gap:c0:c0")).toBe(0);
});
