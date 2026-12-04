// A run of dozens of calls, opened (#302): the thread's rows through the real shells (the desktop's AppShell and the iPhone's
// MobileShell, testing/LongRunApp.tsx), at 12, 13, 30, 200 and 1,000 calls. An opened run of more than 12 steps mounts its newest
// 8 and its failed and running steps; the rest are `前面 N 步` / `中间 N 步` lines that show 50 at a time; a run that opened by
// itself on a failure shows only the failures; a 收起 line ends it. Headless: `nsh test LongRuns.test.tsx`.
// Where production reaches this: `ToolRun` (cards/ToolRun.tsx, mounted by `TimelineRow` > `WorkRow`, and by `foldWork` in
// store.displayItems) on the desktop, and `WorkLogRow` (the phone's 工作记录 row, `mobileCard` falls back to the desktop row) on the
// phone: both draw `ToolCalls`, which holds the window. The records are the fake source's; `folded=1` hands the thread a run that
// is already one row, because the thread loads 80 records and holds 320 (store TIMELINE_CAP), fewer than 200 or 1,000 calls.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const desk = { platform: "macos", width: 1200, height: 900 } as const;
const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;

/** `manual`: the app's clock is the test's (it moves with waits and steps), so what happens inside a timer's window is not a race. */
const start = async (params: Record<string, string>, kind: "desk" | "phone" = "desk", manual = false): Promise<App> => {
  const app = await open("./testing/LongRunApp.tsx", { ...(kind === "desk" ? desk : phone), ...(manual && { clock: {} }), host: { params: { probes: "1", folded: "1", ...params, ...(kind === "phone" ? { phone: "1" } : {}) } } });
  if (kind === "phone") {
    await app.waitFor("id:thread-search");
    await app.press("id:thread:t-sync");
  }
  // Past the end of a long thread the run is not mounted until the list is scrolled to it (probe-scroll-run).
  await app.waitFor(params.trail ? "id:probe-scroll-run" : "id:worklog:c0", { timeout: 30_000 });
  return app;
};
/** Step rows mounted: the call rows of the list (a read, a command, a command the runtime described). */
const mounted = (app: App) => app.count("label:/^(读取 file|运行 (echo|cat)|Print step)/");
const gap = (app: App, key = "c0") => app.shows(`id:run-gap:c0:${key}`);
const text = (app: App) => app.texts().join("\n");

type Rect = { x: number; y: number; width: number; height: number };
/** Where the thread's rows and the step list are (`rows=1` adds every call row). */
const rects = async (app: App) => {
  await app.press("id:probe-rects");
  await app.waitFor("text:rect:done");
  const out: Record<string, Rect> = {};
  for (const line of app.texts()) {
    const m = /^rect:(.+)=(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(line);
    if (m) out[m[1]!] = { x: +m[2]!, y: +m[3]!, width: +m[4]!, height: +m[5]! };
  }
  return out;
};

/** Scrolls a long thread so the run's row is about a third down the window. The list lays rows out from estimates until they are
 * measured, so the first scroll lands short; the second finds them. The run must then be in view. */
const scrollToRun = async (app: App) => {
  for (let i = 0; i < 2; i++) {
    await app.press("id:probe-scroll-run");
    await app.waitFor("id:worklog:c0");
    await app.wait(500);
  }
  const y = (await rects(app))["timeline-row:c0"]!.y;
  expect(y).toBeGreaterThan(50);
  expect(y).toBeLessThan(600);
};

test("a run of 12 steps opens to all of them; there is no line and the list says its total", async () => {
  const app = await start({ n: "12" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c11");
  expect(mounted(app)).toBe(12);
  expect(app.count("id:run-gap:c0:c0")).toBe(0);
  expect(app.shows("label:步骤列表，共 12 步")).toBe(true);
  expect(app.shows("id:run-close:c0")).toBe(true);
});

test("13 steps: the newest 8 and a 前面 5 步 line; a press shows them and the line is gone", async () => {
  const app = await start({ n: "13" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c12");
  expect(mounted(app)).toBe(8);
  expect(app.shows("id:call:c0:c4")).toBe(false);
  expect(app.shows("id:call:c0:c5")).toBe(true);
  expect(app.shows("id:run-gap:c0:c0 >> text:前面 5 步")).toBe(true);
  expect(app.shows("label:步骤列表，共 13 步，显示其中 8 步")).toBe(true);
  expect(app.shows("label:显示前面的 5 步")).toBe(true);
  await app.press("id:run-gap:c0:c0");
  await app.waitFor("id:call:c0:c0");
  expect(mounted(app)).toBe(13);
  expect(gap(app)).toBe(false);
  expect(app.shows("label:步骤列表，共 13 步")).toBe(true);
});

for (const [n, first, after] of [[30, 22, 0], [200, 192, 142], [1000, 992, 942]] as const) {
  test(`${n} steps: opening mounts 8 rows; each press on 前面 shows the next 50 next to it; 收起 shuts the run`, async () => {
    const app = await start({ n: String(n) });
    // Shut, no step is mounted.
    expect(mounted(app)).toBe(0);
    await app.press("id:worklog:c0");
    await app.waitFor(`id:call:c0:c${n - 1}`);
    expect(mounted(app)).toBe(8);
    expect(app.shows(`id:call:c0:c${first}`)).toBe(true);
    expect(app.shows(`id:call:c0:c${first - 1}`)).toBe(false);
    expect(app.shows(`id:run-gap:c0:c0 >> text:前面 ${first} 步`)).toBe(true);
    expect(app.shows(`label:步骤列表，共 ${n} 步，显示其中 8 步`)).toBe(true);
    await app.press("id:run-gap:c0:c0");
    await app.waitFor(`id:call:c0:c${first - 1}`);
    // The 50 nearest the rows after the line.
    expect(mounted(app)).toBe(Math.min(8 + 50, n));
    expect(app.shows(`id:call:c0:c${Math.max(first - 50, 0)}`)).toBe(true);
    if (after) {
      expect(app.shows(`id:run-gap:c0:c0 >> text:前面 ${after} 步`)).toBe(true);
      expect(app.shows(`id:call:c0:c${first - 51}`)).toBe(false);
    } else expect(gap(app)).toBe(false);
    await app.press("id:run-close:c0");
    await app.waitUntil(() => !app.shows(`id:call:c0:c${n - 1}`));
    expect(mounted(app)).toBe(0);
    expect(app.shows("id:worklog:c0")).toBe(true);
    // Shut, the run forgets what was revealed: it opens again to the newest eight.
    await app.press("id:worklog:c0");
    await app.waitFor(`id:call:c0:c${n - 1}`);
    expect(mounted(app)).toBe(8);
  });
}

test("a failed step in the middle is always shown, with a 中间 line either side; a press shows 50 of its gap", async () => {
  const app = await start({ n: "200", fail: "100" });
  // A run holding a failure opens by itself; pressing 查看全部 gives the window.
  await app.waitFor("id:run-all:c0");
  await app.press("id:run-all:c0");
  await app.waitFor("id:call:c0:c199");
  expect(app.shows("id:call:c0:c100")).toBe(true);
  expect(mounted(app)).toBe(9);
  expect(app.shows("id:run-gap:c0:c0 >> text:前面 100 步")).toBe(true);
  expect(app.shows("id:run-gap:c0:c101 >> text:中间 91 步")).toBe(true);
  await app.press("id:run-gap:c0:c101");
  await app.waitFor("id:call:c0:c142");
  // The 50 nearest the newest block, so the line stays above them.
  expect(app.shows("id:call:c0:c142")).toBe(true);
  expect(app.shows("id:call:c0:c141")).toBe(false);
  expect(app.shows("id:run-gap:c0:c101 >> text:中间 41 步")).toBe(true);
  expect(mounted(app)).toBe(9 + 50);
});

test("a run that opens by itself on a failure shows only the failed steps and the one before; 查看全部 gives the window", async () => {
  for (const n of [30, 200, 1000]) {
    const app = await start({ n: String(n), fail: "20" });
    await app.waitFor("id:run-all:c0");
    // c19 is the context line before the failed c20; nothing else, no line, no wall.
    expect(mounted(app)).toBe(2);
    expect(app.shows("id:call:c0:c19")).toBe(true);
    expect(app.shows("id:call:c0:c20")).toBe(true);
    expect(app.shows("id:call-state:c0:c20:failed")).toBe(true);
    expect(app.shows("id:call:c0:c18")).toBe(false);
    expect(app.shows("id:call:c0:c21")).toBe(false);
    expect(app.count("id:run-gap:c0:c0")).toBe(0);
    expect(app.shows(`label:查看全部 ${n} 步`)).toBe(true);
    expect(app.shows(`label:步骤列表，共 ${n} 步，显示其中 2 步`)).toBe(true);
    // The failure's own output is open, as before.
    expect(app.shows("id:call-output:c0:c20")).toBe(true);
    await app.press("id:run-all:c0");
    await app.waitFor(`id:call:c0:c${n - 1}`);
    expect(app.count("id:run-all:c0")).toBe(0);
    expect(mounted(app)).toBe(9);
    expect(app.shows("id:call:c0:c20")).toBe(true);
  }
});

test("the reader's own press on a run with a failure shows the window, not only the failures", async () => {
  const app = await start({ n: "30", fail: "20" });
  await app.waitFor("id:run-all:c0");
  await app.press("id:worklog:c0");
  await app.waitUntil(() => !app.shows("id:call:c0:c20"));
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c29");
  expect(app.count("id:run-all:c0")).toBe(0);
  expect(mounted(app)).toBe(9);
});

test("a run of 30 or fewer settled calls is not a wall: the same window opens for a failure-free run", async () => {
  const app = await start({ n: "30" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c29");
  expect(app.count("id:run-all:c0")).toBe(0);
  expect(mounted(app)).toBe(8);
});

test("following the end, the newest block slides: a step that arrives is the last row and the oldest leaves", async () => {
  const app = await start({ n: "60", running: "1" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c59");
  await app.press("id:probe-append");
  await app.waitFor("id:call:c0:n1");
  await app.waitUntil(() => !app.shows("id:call:c0:c52"));
  expect(mounted(app)).toBe(8);
  expect(app.shows("id:run-gap:c0:c0 >> text:前面 53 步")).toBe(true);
});

test("a step that arrives while the reader is above the end is added below the rows being read, and those rows do not move", async () => {
  // Live: the last call is running. Show 50 more rows so the list scrolls, then read upward.
  const app = await start({ n: "60", running: "1", rows: "1" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c59");
  await app.press("id:run-gap:c0:c0");
  await app.waitFor("id:call:c0:c2");
  expect(mounted(app)).toBe(58);
  await app.scroll("id:tools-scroll:c0", 300);
  await app.wait(300);
  const before = await rects(app);
  const row = Object.keys(before).find(name => name.startsWith("call-row:c0:c5"))!;
  expect(row).toBeDefined();
  for (let i = 1; i <= 3; i++) {
    await app.press("id:probe-append");
    await app.waitFor(`id:call:c0:n${i}`);
  }
  await app.wait(300);
  const after = await rects(app);
  // What the reader was looking at has not moved, and neither has the run, the list or the rows above it.
  expect(after[row]).toEqual(before[row]!);
  expect(after["tools-area:c0"]).toEqual(before["tools-area:c0"]!);
  expect(after["timeline-row:c0"]).toEqual(before["timeline-row:c0"]!);
  expect(after["timeline-row:u_1"]).toEqual(before["timeline-row:u_1"]!);
  // The oldest row of the newest block is still there: the block grew instead of sliding.
  expect(app.shows("id:call:c0:c52")).toBe(true);
  expect(app.shows("id:call:c0:n3")).toBe(true);
  expect(mounted(app)).toBe(58 + 3);
});

test("a failure that arrives into an open run is shown wherever it falls", async () => {
  const app = await start({ n: "40", running: "1" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c39");
  await app.press("id:probe-append-fail");
  await app.waitFor("id:call:c0:n1");
  expect(app.shows("id:call-state:c0:n1:failed")).toBe(true);
});

test("a search hit on a call that is not shown opens the run and the part that holds it, and nothing more", async () => {
  // Real records (the thread's search finds records, not a folded row): 70 calls, the newest 8 are c62..c69.
  const app = await start({ n: "70", target: "c20", folded: "0" });
  expect(mounted(app)).toBe(0);
  await app.press("id:probe-search");
  await app.waitFor("id:call:c0:c20");
  expect(mounted(app)).toBe(9);
  expect(app.shows("id:call:c0:c19")).toBe(false);
  expect(app.shows("id:call:c0:c21")).toBe(false);
  expect(app.shows("id:run-gap:c0:c0 >> text:前面 20 步")).toBe(true);
  expect(app.shows("id:run-gap:c0:c21 >> text:中间 41 步")).toBe(true);
  expect(app.shows("label:步骤列表，共 70 步，显示其中 9 步")).toBe(true);
});

test("a jump to a hidden call in a run that is already open extends the window to hold it", async () => {
  const app = await start({ n: "200", target: "c120" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c199");
  expect(app.shows("id:call:c0:c120")).toBe(false);
  await app.press("id:probe-reveal");
  await app.waitFor("id:call:c0:c120");
  expect(mounted(app)).toBe(9);
  expect(app.shows("id:run-gap:c0:c121 >> text:中间 71 步")).toBe(true);
});

test("a search hit inside the failures view adds just that step", async () => {
  const app = await start({ n: "70", fail: "10", target: "c30", folded: "0" });
  await app.waitFor("id:run-all:c0");
  expect(mounted(app)).toBe(2);
  await app.press("id:probe-search");
  await app.waitFor("id:call:c0:c30");
  expect(mounted(app)).toBe(3);
  expect(app.count("id:run-all:c0")).toBe(1);
});

test("a command the runtime described is that line; the command is one line under it only once the row is open", async () => {
  const app = await start({ n: "14", desc: "1", multi: "1" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c13");
  expect(app.shows("label:Print step 6，命令 echo step 6，已完成，0.1s")).toBe(true);
  expect(app.shows("id:call:c0:c6 >> text:Print step 6")).toBe(true);
  expect(app.shows("id:call-command:c0:c6")).toBe(false);
  expect(text(app)).not.toContain("echo step 6");
  await app.press("id:call:c0:c6");
  await app.waitFor("id:call-command:c0:c6");
  expect(text(app)).toContain("echo step 6");
  // A heredoc is ONE truncated line, never its body: the row says what it does, the opened row names the first line only.
  await app.press("id:call:c0:c10");
  await app.waitFor("id:call-command:c0:c10");
  expect(text(app)).toContain("cat <<'EOF' > notes10.txt …");
  expect(text(app)).not.toContain("line one of the note");
});

test("a command with no description shows its first line only, never the body of a heredoc", async () => {
  const app = await start({ n: "14", multi: "1" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c13");
  expect(text(app)).toContain("cat <<'EOF' > notes10.txt …");
  expect(text(app)).not.toContain("line one of the note");
  expect(text(app)).not.toContain("EOF\n");
  expect(app.shows("label:运行 cat <<'EOF' > notes10.txt …，已完成，0.1s")).toBe(true);
});

test("each line and 收起 is a button with its own label; the list is a named group that keeps its rows reachable", async () => {
  const app = await start({ n: "200", fail: "100" });
  await app.waitFor("id:run-all:c0");
  await app.press("id:run-all:c0");
  await app.waitFor("id:call:c0:c199");
  expect(app.shows("label:显示前面的 50 步，还有 50 步没有显示")).toBe(true);
  expect(app.shows("label:显示中间的 50 步，还有 41 步没有显示")).toBe(true);
  expect(app.shows("label:收起")).toBe(true);
  expect(app.shows("label:步骤列表，共 200 步，显示其中 9 步")).toBe(true);
  // The rows inside the labelled list are still reached one by one.
  expect(app.shows("id:tools-scroll:c0 >> id:call:c0:c199")).toBe(true);
});

test("on the iPhone: the same window, the same lines and 收起, at the phone's width", async () => {
  for (const n of [30, 200, 1000]) {
    const app = await start({ n: String(n) }, "phone");
    expect(mounted(app)).toBe(0);
    await app.press("id:worklog:c0");
    await app.waitFor(`id:call:c0:c${n - 1}`);
    expect(mounted(app)).toBe(8);
    expect(app.shows(`id:run-gap:c0:c0 >> text:前面 ${n - 8} 步`)).toBe(true);
    await app.press("id:run-gap:c0:c0");
    await app.waitFor(`id:call:c0:c${n - 9}`);
    expect(mounted(app)).toBe(Math.min(58, n));
    await app.press("id:run-close:c0");
    await app.waitUntil(() => !app.shows(`id:call:c0:c${n - 1}`));
    expect(mounted(app)).toBe(0);
    expect(app.shows("id:worklog:c0")).toBe(true);
  }
});

test("on the iPhone: a run that opened by itself on a failure shows only the failures, and a search hit opens the part with the call", async () => {
  const failing = await start({ n: "200", fail: "100" }, "phone");
  await failing.waitFor("id:run-all:c0");
  expect(mounted(failing)).toBe(2);
  expect(failing.shows("id:call:c0:c99")).toBe(true);
  expect(failing.shows("id:call:c0:c100")).toBe(true);
  await failing.press("id:run-all:c0");
  await failing.waitFor("id:call:c0:c199");
  expect(mounted(failing)).toBe(9);
  const found = await start({ n: "70", target: "c20", folded: "0" }, "phone");
  await found.press("id:probe-search");
  await found.waitFor("id:call:c0:c20");
  expect(mounted(found)).toBe(9);
  expect(found.shows("id:call:c0:c19")).toBe(false);
});

test("on the iPhone: a step that arrives while the reader is above the end leaves the rows being read where they are", async () => {
  const app = await start({ n: "60", running: "1", rows: "1" }, "phone");
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c59");
  await app.press("id:run-gap:c0:c0");
  await app.waitFor("id:call:c0:c2");
  await app.scroll("id:tools-scroll:c0", 300);
  await app.wait(300);
  const before = await rects(app);
  const row = Object.keys(before).find(name => name.startsWith("call-row:c0:c5"))!;
  await app.press("id:probe-append");
  await app.waitFor("id:call:c0:n1");
  await app.wait(300);
  const after = await rects(app);
  expect(after[row]).toEqual(before[row]!);
  expect(after["tools-area:c0"]).toEqual(before["tools-area:c0"]!);
  expect(app.shows("id:call:c0:c52")).toBe(true);
});

// The row the reader pressed does not move: the thread's list is bottom-aligned and follows its end, so without ui/hold-anchor.ts
// a run that opens pushes its own line up by the growth. The thread is made longer than the window (`lead`, `trail`).
const headerY = async (app: App) => (await rects(app))["timeline-row:c0"]!.y;

for (const kind of ["desk", "phone"] as const) {
  for (const n of [13, 30, 200, 1000]) {
    test(`${kind}: opening a run of ${n} holds its line where it is, and shutting it with 收起 does too`, async () => {
      const app = await start({ n: String(n), lead: "20", trail: "20" }, kind);
      await scrollToRun(app);
      const before = await headerY(app);
      await app.press("id:worklog:c0");
      await app.waitFor(`id:call:c0:c${n - 1}`);
      await app.wait(600);
      expect(await headerY(app)).toBe(before);
      await app.press("id:run-close:c0");
      await app.waitUntil(() => !app.shows(`id:call:c0:c${n - 1}`));
      await app.wait(600);
      expect(await headerY(app)).toBe(before);
      // And once more by the line itself.
      await app.press("id:worklog:c0");
      await app.waitFor(`id:call:c0:c${n - 1}`);
      await app.wait(600);
      expect(await headerY(app)).toBe(before);
    });
  }
}

test("a thread that ends at the run: opening still holds the line (holding wins over following the end)", async () => {
  for (const kind of ["desk", "phone"] as const) {
    const app = await start({ n: "30", lead: "20", running: "1" }, kind);
    await app.wait(400);
    const before = await headerY(app);
    await app.press("id:worklog:c0");
    await app.waitFor("id:call:c0:c29");
    await app.wait(600);
    expect(await headerY(app)).toBe(before);
  }
});

test("the reader's own scrolling wins: a wheel or drag between the press and the settle cancels the hold", async () => {
  const app = await start({ n: "30", lead: "20", trail: "20" });
  await scrollToRun(app);
  const before = await headerY(app);
  await app.press("id:worklog:c0");
  await app.scroll("id:timeline", 120);
  await app.waitFor("id:call:c0:c29");
  await app.wait(600);
  expect(await headerY(app)).not.toBe(before);
});

// A pending approval card in view stays where it is when rows above it change (ui/hold-anchor.ts `holdFor`, `watchPending`):
// a decision button must not slide under a resting pointer. The paths are the real ones: the reader's press on a run above it, a
// failed call that opens a run above it by itself, a run above it that gains steps. In a thread shorter than its window there is
// nothing to scroll into, and these do not apply (the card's press guard handles those by delay).
const cardY = async (app: App) => (await rects(app))["timeline-row:itm_ap1"]!.y;
const withCard = async (params: Record<string, string>, kind: "desk" | "phone", manual = false) => {
  const app = await start({ lead: "20", trail: "20", approval: "1", ...params }, kind, manual);
  await scrollToRun(app);
  return app;
};

for (const kind of ["desk", "phone"] as const) {
  test(`${kind}: pressing a run above a pending approval card keeps the card where it is, and 收起 does too`, async () => {
    const app = await withCard({ n: "30" }, kind);
    const before = await cardY(app);
    await app.press("id:worklog:c0");
    await app.waitFor("id:call:c0:c29");
    await app.wait(600);
    expect(await cardY(app)).toBe(before);
    expect(app.shows("text:批准一次")).toBe(true);
    await app.press("id:run-close:c0");
    await app.waitUntil(() => !app.shows("id:call:c0:c29"));
    await app.wait(600);
    expect(await cardY(app)).toBe(before);
  });

  test(`${kind}: a failed call that opens the run above a pending approval card by itself does not move the card`, async () => {
    const app = await withCard({ n: "30" }, kind);
    const before = await cardY(app);
    await app.press("id:probe-append-fail");
    await app.waitFor("id:run-all:c0");
    await app.wait(700);
    expect(await cardY(app)).toBe(before);
  });

  test(`${kind}: a run above a pending approval card that gains steps while open does not move the card`, async () => {
    const app = await withCard({ n: "6", running: "1" }, kind);
    await app.press("id:worklog:c0");
    await app.waitFor("id:call:c0:c5");
    await app.wait(500);
    const before = await cardY(app);
    for (let i = 1; i <= 2; i++) {
      await app.press("id:probe-append");
      await app.waitFor(`id:call:c0:n${i}`);
      await app.wait(500);
    }
    expect(await cardY(app)).toBe(before);
  });
}

// The guard notes a card's place once the list has been still for 150 ms and scrolls back only if the list is still where it was.
for (const kind of ["desk", "phone"] as const) {
  test(`${kind}: the card is registered, and a reader who scrolls just before a step arrives in the run above it is not pulled back`, async () => {
    // The app's clock is the test's: the reply arrives a few frames after the scroll, always inside the 150 ms the guard waits for
    // the list to be still, so what it last noted is the card's place from before the scroll.
    const app = await withCard({ n: "30", trail: "3" }, kind, true);
    expect(Object.keys(await rects(app))).toContain("timeline-row:itm_ap1");
    const y0 = await cardY(app);
    await app.scroll("id:timeline", 150);
    // A step arrives in the run above the card (its row changes, so the guard looks at the card).
    await app.press("id:probe-append");
    await app.wait(800);
    const y1 = await cardY(app);
    expect(y0 - y1).toBeGreaterThan(100);
    for (let i = 1; i <= 3; i++) {
      await app.press("id:probe-say");
      await app.waitFor(`text:新消息 ${i}`);
      await app.wait(600);
      expect(await cardY(app)).toBe(y1);
    }
    // And a second movement much later, with the guard's note long since taken, is still the reader's.
    await app.scroll("id:timeline", -90);
    const y2 = await cardY(app);
    await app.press("id:probe-append");
    await app.wait(700);
    expect(await cardY(app)).toBe(y2);
  });

  test(`${kind}: a thread really at its end (last row on the list's bottom): a reply arrives below the card, the list follows it and the card moves up`, async () => {
    // A short thread is laid out from the bottom: its last row is on the list's bottom edge. (A long one cannot be put at its end
    // in the harness: the list counts rows it has not measured at an estimate, so scrolling to the end leaves blank below.)
    const app = await start({ n: "30", approval: "1" }, kind);
    await app.wait(800);
    const at = async () => {
      const all = await rects(app);
      const last = all["timeline-row:a1"]!;
      return { card: all["timeline-row:itm_ap1"]!.y, gap: all.list!.y + all.list!.height - (last.y + last.height) };
    };
    const before = await at();
    expect(before.gap).toBeLessThan(24);
    await app.press("id:probe-say");
    await app.waitFor("text:新消息 1");
    await app.wait(800);
    const after = await at();
    expect(after.card).toBeLessThan(before.card);
  });

  test(`${kind}: a reader scrolled up from the end: a reply arrives below the card and nothing moves (sanity: no layout shift to hold)`, async () => {
    const app = await start({ n: "30", lead: "6", approval: "1" }, kind);
    await app.wait(800);
    await app.scroll("id:timeline", -80);
    await app.wait(500);
    const before = await cardY(app);
    await app.press("id:probe-say");
    await app.wait(800);
    expect(await cardY(app)).toBe(before);
  });
}

test("a hold whose measure never answers does not block the press: the run still opens, and the next press works too", async () => {
  const app = await start({ n: "30" });
  await app.press("id:probe-hang-measure");
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c29", { timeout: 4000 });
  await app.press("id:run-close:c0");
  await app.waitUntil(() => !app.shows("id:call:c0:c29"), { timeout: 4000 });
});

test("a double tap on a run line toggles twice: the run ends shut", async () => {
  for (const kind of ["desk", "phone"] as const) {
    const app = await start({ n: "30" }, kind);
    await Promise.all([app.press("id:worklog:c0"), app.press("id:worklog:c0")]);
    await app.wait(1500);
    expect(app.shows("id:call:c0:c29")).toBe(false);
    // And a single press still opens it afterwards.
    await app.press("id:worklog:c0");
    await app.waitFor("id:call:c0:c29");
  }
});

test("a thread switch right after a failure opened a run above a pending card leaves the other thread's list alone", async () => {
  const app = await start({ n: "30", lead: "6", approval: "1" });
  await app.wait(800);
  await app.press("id:probe-append-fail");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:thread-title");
  const title = app.texts().filter(t => t === "支付回调偶发 500").length;
  await app.wait(1500);
  expect(app.shows("id:composer")).toBe(true);
  expect(app.texts().filter(t => t === "支付回调偶发 500").length).toBe(title);
});

test("a run the reader opened stays open when a call in it fails later, on both shells", async () => {
  for (const kind of ["desk", "phone"] as const) {
    const app = await start({ n: "30", running: "1" }, kind);
    await app.press("id:worklog:c0");
    await app.waitFor("id:call:c0:c29");
    await app.press("id:probe-append-fail");
    await app.waitFor("id:call:c0:n1");
    await app.wait(300);
    expect(app.shows("id:call:c0:n1")).toBe(true);
    expect(app.count("id:run-all:c0")).toBe(0);
    // And one the reader shut and opened again is the reader's window, not the failures view, on the phone as on the desktop.
    const failing = await start({ n: "30", fail: "20" }, kind);
    await failing.waitFor("id:run-all:c0");
    await failing.press("id:worklog:c0");
    await failing.waitUntil(() => !failing.shows("id:call:c0:c20"));
    await failing.press("id:worklog:c0");
    await failing.waitFor("id:call:c0:c29");
    expect(failing.count("id:run-all:c0")).toBe(0);
    expect(mounted(failing)).toBe(9);
  }
});

test("a live run that opened by itself on a failure also shows its newest running step", async () => {
  const app = await start({ n: "61", fail: "10", running: "1" });
  await app.waitFor("id:run-all:c0");
  expect(mounted(app)).toBe(3);
  expect(app.shows("id:call:c0:c60")).toBe(true);
  expect(app.shows("id:call-state:c0:c60:running")).toBe(true);
});

test("a run shut while the reader was away from its end forgets the held block: 500 steps later it opens to the newest rows", async () => {
  const app = await start({ n: "30", running: "1" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c29");
  // The reader shows older rows (away from the end, the block is held), then shuts the run.
  await app.press("id:run-gap:c0:c0");
  await app.waitFor("id:call:c0:c0");
  await app.press("id:run-close:c0");
  await app.waitUntil(() => !app.shows("id:call:c0:c29"));
  await app.press("id:probe-append-500");
  await app.wait(500);
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:n500");
  expect(mounted(app)).toBe(8);
  expect(app.shows("id:run-gap:c0:c0 >> text:前面 522 步")).toBe(true);
});

test("a held block that keeps growing is capped: 500 steps arriving while the reader is away do not mount them all", async () => {
  const app = await start({ n: "30", running: "1" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c29");
  await app.press("id:run-gap:c0:c0");
  await app.waitFor("id:call:c0:c0");
  await app.press("id:probe-append-500");
  await app.waitFor("id:call:c0:n500");
  // The block from c22 to the end is 508 steps; it keeps at most 200, and the 22 steps before it are the revealed ones.
  expect(mounted(app)).toBeLessThan(260);
  expect(app.shows("id:call:c0:n500")).toBe(true);
});

test("a reader scrolled up in a live run of 10 keeps every row when the 13th step arrives", async () => {
  const app = await start({ n: "10", running: "1" });
  await app.press("id:worklog:c0");
  await app.waitFor("id:call:c0:c9");
  await app.scroll("id:tools-scroll:c0", -60);
  await app.wait(300);
  for (let i = 1; i <= 3; i++) {
    await app.press("id:probe-append");
    await app.waitFor(`id:call:c0:n${i}`);
  }
  await app.wait(300);
  expect(app.shows("id:call:c0:c0")).toBe(true);
  expect(app.shows("id:call:c0:c5")).toBe(true);
  expect(mounted(app)).toBe(13);
  expect(app.count("id:run-gap:c0:c0")).toBe(0);
});

test("a search hit opens the run once: a reader who shut it is not put back, and the list is not centred again by a remount", async () => {
  const app = await start({ n: "70", target: "c20", folded: "0" });
  await app.press("id:probe-search");
  await app.waitFor("id:call:c0:c20");
  await app.press("id:worklog:c0");
  await app.waitUntil(() => !app.shows("id:call:c0:c20"));
  await app.wait(1500);
  expect(app.shows("id:call:c0:c20")).toBe(false);
});

// At most 50 failed and running steps are pinned; a line shows 50 more a press (data/run-window.ts `PIN_CAP`).
const manyFailed = Array.from({ length: 100 }, (_, i) => i * 2).join(",");

test("100 failed calls: the failures view pins 50 of them (newest first) with a line for the rest", async () => {
  const app = await start({ n: "300", fail: manyFailed });
  await app.waitFor("id:run-all:c0");
  // 50 failed (c198 .. c100) and the read before each: 100 rows, not 200.
  expect(mounted(app)).toBe(100);
  expect(app.shows("id:call:c0:c198")).toBe(true);
  expect(app.shows("id:call:c0:c98")).toBe(false);
  expect(app.shows("id:run-pins:c0 >> text:还有 50 个失败")).toBe(true);
  expect(app.shows("label:还有 50 个失败，显示其中 50 个")).toBe(true);
  await app.press("id:run-pins:c0");
  await app.waitFor("id:call:c0:c0");
  expect(app.count("id:run-pins:c0")).toBe(0);
  expect(mounted(app)).toBe(199);
});

test("100 failed calls in the ordinary window: 50 pinned plus the newest 8, a line for the other 50, then all of them", async () => {
  const app = await start({ n: "300", fail: manyFailed });
  await app.waitFor("id:run-all:c0");
  await app.press("id:run-all:c0");
  await app.waitFor("id:call:c0:c299");
  expect(mounted(app)).toBe(58);
  expect(app.shows("id:call:c0:c198")).toBe(true);
  expect(app.shows("id:call:c0:c98")).toBe(false);
  expect(app.shows("id:run-pins:c0 >> text:还有 50 个失败/运行中")).toBe(true);
  await app.press("id:run-pins:c0");
  await app.waitFor("id:call:c0:c0");
  expect(app.count("id:run-pins:c0")).toBe(0);
  expect(mounted(app)).toBe(108);
});
