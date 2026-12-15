// The usage page's 明细 table (Usage-Cost board) at the window minimum and beyond: with grouping 机器 each
// row keeps its machine name and its cost, fully inside the table, with the sidebar open or closed. The
// columns that do not fit are dropped, never clipped. Headless: `nsh test UsageDetails.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

test("first-use guidance opens Settings and history import stays out of Usage", async () => {
  const app = await open("./testing/UsageDetailsApp.tsx", { platform: "macos", width: 1000, height: 800, clock: {}, host: { params: { history: "idle" } } });
  await app.waitFor("id:usage-import-intro-settings");
  expect(app.shows("id:usage-import-start:mbp")).toBe(false);
  await app.press("id:usage-import-intro-settings");
  await app.waitFor("id:settings-usage-sources-page");
  expect(app.enabled("id:usage-import-start:mac-mini")).toBe(true);
  await app.press("id:usage-import-start:mbp");
  await app.waitFor("text:正在后台导入历史用量，可以离开此页。");
  expect(app.enabled("id:usage-import-start:mbp")).toBe(false);
  expect(app.enabled("id:usage-import-start:mac-mini")).toBe(true);
  await app.press("id:chat-settings-close");
  await app.press("id:usage-close");
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-view");
  expect(app.shows("id:usage-import-intro-settings")).toBe(false);
  expect(app.shows("id:usage-import-start:mbp")).toBe(false);
});

test("a completed automatic scan does not skip the guide, and dismissing it is remembered", async () => {
  const app = await open("./testing/UsageDetailsApp.tsx", { platform: "macos", width: 1000, height: 800, clock: {}, host: { params: { history: "complete" } } });
  await app.waitFor("id:usage-import-intro-later");
  await app.press("id:usage-import-intro-later");
  await app.waitFor("id:usage-import-intro-later", { state: "gone" });
  await app.press("id:usage-close");
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-detail");
  expect(app.shows("id:usage-import-intro-settings")).toBe(false);
  expect(app.shows("id:usage-import-start:mbp")).toBe(false);
  await app.press("id:settings");
  await app.press("id:settings-nav:usage-sources");
  await app.waitFor("id:usage-import-start:mbp");
  expect(app.enabled("id:usage-import-start:mbp")).toBe(true);
});

test("usage shows a machine-scoped retry until Codex is verified", async () => {
  const app = await open("./testing/UsageDetailsApp.tsx", { platform: "macos", width: 1000, height: 800, clock: {}, host: { params: { probe: "1" } } });
  await app.waitFor("id:usage-recheck:mbp");
  expect(app.shows("id:usage-recheck:mac-mini")).toBe(false);
  await app.press("id:usage-recheck:mbp");
  await app.waitFor("id:usage-recheck:mbp", { state: "gone" });
  await app.waitFor("id:usage-detail");
});

type Frame = { x: number; y: number; width: number; height: number };

async function measure(app: App) {
  await app.press("id:probe-measure");
  await app.waitFor("text:/usage-detail:table=/");
  const out = app.texts().find(t => t.startsWith("usage-detail:table="))!;
  return (name: string): Frame => {
    const m = new RegExp(`${name}=(-?\\d+),(-?\\d+),(\\d+),(\\d+)`).exec(out);
    if (!m) throw new Error(`${name} was not measured: ${out}`);
    return { x: +m[1]!, y: +m[2]!, width: +m[3]!, height: +m[4]! };
  };
}

const details = async (width: number, options: { sidebar: boolean }) => {
  const app = await open("./testing/UsageDetailsApp.tsx", { platform: "macos", width, height: 900, clock: {} });
  await app.waitFor("id:usage-detail");
  if (app.shows("id:toggle-sidebar") && !options.sidebar) await app.press("id:toggle-sidebar");
  await app.press("id:usage-detail:machine");
  await app.waitFor("id:usage-detail:row:mac-mini");
  if (width < 1200) await app.scroll("id:usage-scroll", 600);
  return app;
};

/** Each row's machine-name and cost cells are present and inside the table (and the window). */
async function attributable(app: App, width: number) {
  const frame = await measure(app);
  const table = frame("usage-detail:table");
  for (const id of ["mac-mini", "mbp"]) {
    expect(app.shows(`id:usage-detail:row:${id}`)).toBe(true);
    for (const kind of ["name", "cost"] as const) {
      const cell = frame(`usage-detail:${kind}:${id}`);
      expect(cell.width).toBeGreaterThan(0);
      expect(cell.x).toBeGreaterThanOrEqual(table.x);
      expect(cell.x + cell.width).toBeLessThanOrEqual(table.x + table.width);
      expect(cell.x + cell.width).toBeLessThanOrEqual(width);
    }
    // The cost is one line (its text did not wrap for lack of room) and the name keeps room to read.
    expect(frame(`usage-detail:cost:${id}`).height).toBeLessThan(24);
    expect(frame(`usage-detail:name:${id}`).width).toBeGreaterThanOrEqual(120);
  }
}

test("960pt window, sidebar open: every machine row keeps its name and cost inside the table", async () => {
  const app = await details(960, { sidebar: true });
  expect(app.shows("id:sidebar")).toBe(true);
  await attributable(app, 960);
  // What is kept has its heading; the columns that do not fit are dropped, not clipped.
  expect(app.shows("id:usage-detail >> text:费用")).toBe(true);
  expect(app.shows("id:usage-detail >> text:token")).toBe(true);
  expect(app.shows("id:usage-detail >> text:占比")).toBe(true);
  expect(app.shows("id:usage-detail >> text:运行时")).toBe(false);
});

test("960pt window, sidebar closed: more room, name and cost stay whole", async () => {
  const app = await details(960, { sidebar: false });
  await attributable(app, 960);
  expect(app.shows("id:usage-detail >> text:费用")).toBe(true);
});

test("1440pt window: the board's full table, name and cost inside the table", async () => {
  for (const sidebar of [true, false]) {
    const app = await details(1440, { sidebar });
    await attributable(app, 1440);
    for (const heading of ["#", "机器", "token", "占比", "费用"]) expect(app.shows(`id:usage-detail >> text:${heading}`)).toBe(true);
  }
});

test("390pt panel: ranks and names remain readable when the figures wrap below", async () => {
  const app = await details(390, { sidebar: false });
  await app.setColorScheme("dark");
  await attributable(app, 390);
});
