// Agent activity as step lists (#578), on the run row of cards/ToolRun and the rows of cards/ToolCalls: commands and browser /
// computer-use steps with a glyph tile and one line each, the live row as a ticker, the list live while it is open, the scroll
// area of a long list with faded edges, reduced motion. Records are hand-built after real Codex and Claude shapes
// (testing/ToolCardsApp.tsx; every value invented). Headless: `nsh test ToolSteps.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (scenario: string, wait: string, params: Record<string, string> = {}, reducedMotion = false): Promise<App> => {
  const app = await open("./testing/ToolCardsApp.tsx", {
    platform: "macos", width: 1000, height: 900, clock: {}, reducedMotion, host: { params: { scenario, probes: "1", ...params } },
  });
  await app.waitFor(wait);
  return app;
};
const text = (app: App) => app.texts().join("\n");
const fades = (app: App, run: string) => ({ top: app.shows(`id:fade-top:${run}`), bottom: app.shows(`id:fade-bottom:${run}`) });

test("seven commands are one line, 已运行 7 条命令; opened, each is a row with a terminal tile", async () => {
  const app = await start("shells", "id:worklog:c0");
  expect(text(app)).toContain("已运行 7 条命令");
  expect(app.shows("label:已运行 7 条命令，已完成")).toBe(true);
  expect(app.shows("id:call:c0:c0")).toBe(false);
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c6");
  for (let i = 0; i < 7; i++) expect(app.shows(`id:call-tile:c0:c${i}:shell`)).toBe(true);
  // Seven rows fit: no scroll area of their own (the same area holds a short list, without a cap, a label or a fade).
  expect(app.shows("label:步骤列表")).toBe(false);
  expect(fades(app, "c0")).toEqual({ top: false, bottom: false });
});

test("browser steps: each row is a browser tile, the title the step carries and a chevron that opens its detail", async () => {
  const app = await start("steps", "id:worklog:s1");
  expect(text(app)).toContain("5 个步骤");
  await app.press("id:worklog:s1");
  await app.waitFor("id:call:s1:s5");
  // The result said the step drove a browser: the browser glyph. Titles are the model's own words, as they are.
  expect(app.shows("id:call-tile:s1:s1:browser")).toBe(true);
  expect(app.shows("id:call:s1:s1 >> text:Opening the project settings")).toBe(true);
  expect(app.shows("id:call:s1:s4 >> text:Registering the host identifier")).toBe(true);
  for (const id of ["s1", "s2", "s3", "s4", "s5"]) expect(app.shows(`id:call-state:s1:${id}:ok`)).toBe(true);
  // The accessibility label carries the whole line, the state and the duration.
  expect(app.shows("label:Opening the project settings，已完成，0.9s")).toBe(true);
  // The detail: the real arguments as readable rows (never JSON) and the result's text, mounted only when opened.
  expect(app.shows("id:call-output:s1:s1")).toBe(false);
  await app.press("id:call:s1:s1");
  await app.waitFor("id:call-output:s1:s1");
  expect(app.shows("id:call-args:s1:s1")).toBe(true);
  // The script is only its size: what the step did is its title.
  expect(text(app)).toContain("code");
  expect(text(app)).toContain("（脚本，19 个字符）");
  expect(text(app)).not.toContain("await app.click(12)");
  // The result is hidden (only its size): the page and the script output stay out of the transcript.
  expect(text(app)).toContain("结果已隐藏（34 个字符）");
  expect(text(app)).not.toContain("Opening the project settings: done");
  expect(text(app)).not.toContain("{");
  await app.press("id:call:s1:s1");
  expect(app.shows("id:call-output:s1:s1")).toBe(false);
});

test("a long list scrolls in an area of its own, faded at the edge that has more; the transcript does not grow with it", async () => {
  const app = await start("stepslong", "id:worklog:s0");
  expect(text(app)).toContain("14 个步骤");
  await app.press("id:worklog:s0");
  await app.waitFor("id:tools-scroll:s0");
  // Opened, it shows the newest eight (no scroll area, nothing to fade); the six before are one line away.
  expect(app.shows("label:步骤列表，共 14 步，显示其中 8 步")).toBe(true);
  expect(fades(app, "s0")).toEqual({ top: false, bottom: false });
  await app.press("id:run-gap:s0:s0");
  await app.wait(100);
  // At the top: nothing above, more below (the strips are the card's surface, drawn only where there is more).
  expect(fades(app, "s0")).toEqual({ top: false, bottom: true });
  const before = text(app);
  expect(before).toContain("Opening the project settings");
  // Scrolled down: the top fades too; at the end only the top does.
  await app.scroll("id:tools-scroll:s0", 120);
  await app.wait(100);
  expect(fades(app, "s0")).toEqual({ top: true, bottom: true });
  await app.scroll("id:tools-scroll:s0", 1_000);
  await app.wait(100);
  expect(fades(app, "s0")).toEqual({ top: true, bottom: false });
});

test("a step list of eight rows or fewer has no scroll area and no fade", async () => {
  const app = await start("steps", "id:worklog:s1");
  await app.press("id:worklog:s1");
  await app.waitFor("id:call:s1:s5");
  expect(app.shows("label:步骤列表")).toBe(false);
  expect(fades(app, "s1")).toEqual({ top: false, bottom: false });
});

test("the live, shut run is a ticker: the newest step's glyph and line with a spinner, the count updates, nothing says it is done", async () => {
  const app = await start("stepslive", "id:worklog:s1");
  expect(text(app)).toContain("正在执行 4 个步骤");
  await app.waitFor("id:run-latest:s1");
  expect(app.shows("text:Registering the host identifier")).toBe(true);
  expect(app.shows("id:run-latest-state:s1:running")).toBe(true);
  expect(app.shows("label:正在执行 4 个步骤，已完成")).toBe(false);
  // The rows are not mounted while the run is shut.
  expect(app.shows("id:call:s1:s4")).toBe(false);
});

test("a new step swaps in after the dwell, the newest wins, and a burst never shows the stale ones", async () => {
  const app = await start("stepslive", "id:run-latest:s1");
  await app.press("id:probe-step");
  await app.press("id:probe-step");
  await app.press("id:probe-step");
  // Inside the dwell the row still shows the step it had; the count has moved on.
  expect(app.shows("text:Registering the host identifier")).toBe(true);
  expect(text(app)).toContain("正在执行 7 个步骤");
  await app.wait(400);
  expect(app.shows("text:Next step 3")).toBe(true);
  // The steps in between were never shown.
  expect(text(app)).not.toContain("Next step 1");
  expect(text(app)).not.toContain("Next step 2");
  // A step that settled when it came shows a check, not a spinner.
  expect(app.shows("id:run-latest-state:s1:ok")).toBe(true);
  // Once the dwell has passed, the next step swaps in at once.
  await app.wait(400);
  await app.press("id:probe-step");
  expect(app.shows("text:Next step 4")).toBe(true);
});

test("when the turn ends the ticker stops: the row settles on its count, and the step the record never settled is not a spinner", async () => {
  const app = await start("stepslive", "id:run-latest:s1", {});
  await app.press("id:probe-end");
  await app.wait(100);
  expect(app.shows("id:run-latest:s1")).toBe(false);
  expect(text(app)).toContain("4 个步骤");
  expect(text(app)).not.toContain("正在");
  // Not a ✓ either: one step never settled.
  expect(app.shows("label:4 个步骤，已完成")).toBe(false);
  await app.press("id:worklog:s1");
  await app.waitFor("id:call:s1:s4");
  expect(app.shows("id:call-state:s1:s4:unknown")).toBe(true);
  expect(app.shows("id:call-state:s1:s4:running")).toBe(false);
  // A long wait later nothing has ticked.
  await app.wait(60_000);
  expect(app.shows("id:run-latest:s1")).toBe(false);
});

test("an opened live list is live: the running step fades with a spinner, new steps appear in it, the ticker steps aside", async () => {
  const app = await start("stepslive", "id:worklog:s1");
  await app.press("id:worklog:s1");
  await app.waitFor("id:call:s1:s4");
  expect(app.shows("id:run-latest:s1")).toBe(false);
  expect(app.shows("id:call-state:s1:s4:running")).toBe(true);
  // Only the running row is faded.
  expect(app.viewStyle("id:call:s1:s4")?.opacity).toBeLessThan(1);
  expect(app.viewStyle("id:call:s1:s3")?.opacity ?? 1).toBe(1);
  await app.press("id:probe-step");
  await app.waitFor("id:call:s1:n1");
  expect(app.shows("id:call-state:s1:n1:ok")).toBe(true);
  expect(text(app)).toContain("Next step 1");
});

test("a long live list follows its end, until the reader scrolls away; then a new step does not pull them back", async () => {
  // Two old steps failed, so the window is the newest eight and both of them: ten rows, a list that scrolls. The run opens by
  // itself on its failures; the reader's own press (shut, then open) shows the window.
  const app = await start("stepslivefail", "id:worklog:s0");
  await app.waitFor("id:run-all:s0");
  await app.press("id:worklog:s0");
  await app.press("id:worklog:s0");
  await app.waitFor("id:tools-scroll:s0");
  await app.wait(100);
  // It opened at the end: the top is faded, the bottom is not.
  expect(fades(app, "s0")).toEqual({ top: true, bottom: false });
  await app.press("id:probe-step");
  await app.waitFor("id:call:s0:n1");
  await app.wait(100);
  expect(fades(app, "s0")).toEqual({ top: true, bottom: false });
  // The reader scrolls up: there is more below. A step that arrives leaves them where they are.
  await app.scroll("id:tools-scroll:s0", -400);
  await app.wait(100);
  expect(fades(app, "s0").bottom).toBe(true);
  await app.press("id:probe-step");
  await app.waitFor("id:call:s0:n2");
  await app.wait(100);
  expect(fades(app, "s0").bottom).toBe(true);
});

test("a failed step opens the run with the error; Claude's browser steps are read from their tool and target, a typed password is hidden", async () => {
  const failed = await start("stepsfailed", "id:worklog:s1");
  await failed.waitFor("id:call-output:s1:s3");
  expect(failed.shows("id:call-state:s1:s3:failed")).toBe(true);
  // Only that it failed and how long the error was: its words are not shown.
  expect(text(failed)).toContain("步骤失败（错误信息已隐藏，27 个字符）");
  expect(text(failed)).not.toContain("Element not found");
  expect(text(failed)).toContain("· 1 个失败");

  const claude = await start("claudesteps", "id:worklog:b1");
  await claude.press("id:worklog:b1");
  await claude.waitFor("id:call:b1:b6");
  expect(text(claude)).toContain("打开 console.example.com");
  expect(text(claude)).toContain("在 input[name=password] 输入");
  expect(text(claude)).toContain("点击 button[type=submit]");
  expect(text(claude)).toContain("Click the Register button");
  expect(text(claude)).toContain("截取页面");
  // The browser glyph from the table (no result said otherwise); the last step is a running one (the thread is idle: unknown).
  expect(claude.shows("id:call-tile:b1:b1:browser")).toBe(true);
  expect(claude.shows("id:call-state:b1:b6:unknown")).toBe(true);
  await claude.press("id:call:b1:b2");
  await claude.waitFor("id:call-args:b1:b2");
  expect(text(claude)).toContain("已隐藏");
  expect(text(claude)).not.toContain("hunter2-not-real");
});

test("reduced motion: the swap is still a swap (NSH's reduceMotion plays no slide: see swapMotion in ToolSteps.test.ts)", async () => {
  const app = await start("stepslive", "id:run-latest:s1", {}, true);
  await app.press("id:probe-step");
  await app.wait(400);
  expect(app.shows("text:Next step 1")).toBe(true);
  expect(app.shows("text:Registering the host identifier")).toBe(false);
});

test("the ninth row arriving keeps the list's rows and open details where they are; the scroll area and its fade begin then", async () => {
  const app = await start("stepslive", "id:worklog:s1");
  await app.press("id:worklog:s1");
  await app.waitFor("id:call:s1:s4");
  await app.press("id:call:s1:s1");
  await app.waitFor("id:call-output:s1:s1");
  expect(app.shows("label:步骤列表")).toBe(false);
  expect(app.shows("id:tools-inline:s1")).toBe(true);
  for (let i = 1; i <= 5; i++) {
    await app.press("id:probe-step");
    await app.waitFor(`id:call:s1:n${i}`);
  }
  await app.wait(100);
  expect(app.shows("id:tools-scroll:s1")).toBe(true);
  expect(app.shows("id:tools-inline:s1")).toBe(false);
  // Nine rows: the area is capped and fades at the bottom, and the opened detail is still there.
  expect(app.shows("label:步骤列表，共 9 步")).toBe(true);
  expect(app.shows("id:fade-bottom:s1") || app.shows("id:fade-top:s1")).toBe(true);
  expect(app.shows("id:call-output:s1:s1")).toBe(true);
  expect(app.shows("id:call-args:s1:s1")).toBe(true);
});

type Rect = { x: number; y: number; width: number; height: number };
/** The place of every measured view: "rect:<name>=<x>,<y>,<w>,<h>". */
const rects = async (app: App) => {
  await app.press("id:probe-rects");
  await app.waitFor("text:/^rect:/");
  const out: Record<string, Rect> = {};
  for (const line of app.texts()) {
    const m = /^rect:(.+)=(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(line);
    if (m) out[m[1]!] = { x: +m[2]!, y: +m[3]!, width: +m[4]!, height: +m[5]! };
  }
  return out;
};
const meets = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test("a long run with thoughts among its rows: the edge fade covers no row that is fully shown, and the thought rows and the bottom row still press", async () => {
  const app = await start("thoughtslong", "id:worklog:t0");
  await app.press("id:worklog:t0");
  await app.waitFor("id:tools-scroll:t0");
  // Fourteen rows open as the newest eight; the six before are one line away, and then the list scrolls.
  await app.press("id:run-gap:t0:t0");
  await app.wait(100);
  // Idle at the top: more below only.
  expect(fades(app, "t0")).toEqual({ top: false, bottom: true });
  const all = await rects(app);
  const area = all["tools-area:t0"]!;
  const fade = all["fade-bottom:t0"]!;
  expect(area).toBeDefined();
  expect(fade).toBeDefined();
  // The fade is a strip inside the area's bottom edge.
  expect(fade.y).toBeGreaterThanOrEqual(area.y);
  expect(fade.y + fade.height).toBeLessThanOrEqual(area.y + area.height + 1);
  const rows = Object.entries(all).filter(([name]) => name.startsWith("call-row:t0:")).map(([name, r]) => ({ name, ...r }));
  const shown = rows.filter(r => r.y >= area.y && r.y + r.height <= area.y + area.height + 1);
  // Every row that is fully inside the area and above the strip clears it; the eight of the area's own height are those.
  const clear = shown.filter(r => r.y + r.height <= fade.y + 1);
  expect(clear.length).toBe(8);
  for (const r of clear) expect(meets(r, fade)).toBe(false);
  // The labels of the bottom rows are plain text on the screen, not under the strip.
  expect(text(app)).toContain("思考了 5 秒");
  expect(text(app)).toContain("运行 step-3");
  // A thought row and the bottom visible row open on a press.
  await app.press("id:call:t0:t3");
  await app.waitFor("id:reasoning:t3");
  expect(text(app)).toContain("先想第 4 步。");
  await app.press("id:call:t0:k3");
  await app.waitFor("id:call-output:t0:k3");
});

test("scrolled to the end, the top fade clears the rows below it and there is no fade at the bottom", async () => {
  const app = await start("thoughtslong", "id:worklog:t0");
  await app.press("id:worklog:t0");
  await app.waitFor("id:tools-scroll:t0");
  // Fourteen rows open as the newest eight; the six before are one line away, and then the list scrolls.
  await app.press("id:run-gap:t0:t0");
  await app.wait(100);
  await app.scroll("id:tools-scroll:t0", 1_000);
  await app.wait(150);
  expect(fades(app, "t0")).toEqual({ top: true, bottom: false });
  const all = await rects(app);
  const area = all["tools-area:t0"]!;
  const fade = all["fade-top:t0"]!;
  const shown = Object.entries(all).filter(([name, r]) => name.startsWith("call-row:t0:") && r.y >= area.y && r.y + r.height <= area.y + area.height + 1);
  // At the end the rows are not aligned to the strip: the one row that straddles it is cut by it, as a scrolled list is; the
  // seven below clear it, and the last row sits clear of the bottom edge.
  const clear = shown.filter(([, r]) => r.y >= fade.y + fade.height - 1);
  expect(clear.length).toBeGreaterThanOrEqual(7);
  for (const [, r] of clear) expect(meets(r, fade)).toBe(false);
});
