// The usage page's top bar (Usage-Cost, Usage-Limits) at the window minimum and beyond: the filters stay
// reachable, the range and view switches sit beside them only while the bar has the room, and no
// control overlaps another. Headless: `nsh test UsageToolbar.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

type Frame = { x: number; y: number; width: number; height: number };

async function measure(app: App) {
  await app.press("id:probe-measure");
  await app.waitFor("text:/usage-filters=/");
  const out = app.texts().find(t => t.startsWith("usage-filters="))!;
  const frame = (name: string): Frame => {
    const m = new RegExp(`${name}=(-?\\d+),(-?\\d+),(\\d+),(\\d+)`).exec(out);
    if (!m) throw new Error(`${name} was not measured: ${out}`);
    return { x: +m[1]!, y: +m[2]!, width: +m[3]!, height: +m[4]! };
  };
  return { filters: frame("usage-filters"), switches: frame("usage-switches") };
}

const TOPBAR = 48;

const usage = async (width: number, options: { sidebar: boolean }) => {
  const app = await open("./testing/UsageToolbarApp.tsx", { platform: "macos", width, height: 900, clock: {} });
  await app.waitFor("id:usage-runtime");
  if (app.shows("id:toggle-sidebar") && !options.sidebar) await app.press("id:toggle-sidebar");
  return app;
};

/** Every filter opens its menu and every switch changes the page: nothing sits on top of anything. */
async function reachable(app: App) {
  await app.press("id:usage-runtime");
  await app.waitFor("id:usage-runtime:all");
  await app.keyboard.press("escape");
  await app.waitFor("id:usage-runtime:all", { state: "gone" });
  await app.press("id:usage-machine");
  await app.waitFor("id:usage-machine:all");
  await app.keyboard.press("escape");
  await app.waitFor("id:usage-machine:all", { state: "gone" });
  await app.press("id:usage-range:7d");
  await app.waitFor("id:usage-col:7", { state: "gone" });
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  await app.press("id:usage-tab:cost");
  await app.waitFor("id:tile-total");
}

test("960pt window, sidebar open: the filters keep the top bar, the range and view switches take a row under it", async () => {
  const app = await usage(960, { sidebar: true });
  expect(app.shows("id:sidebar")).toBe(true);
  expect(app.shows("id:topbar >> id:usage-machine")).toBe(true);
  expect(app.shows("id:topbar >> id:usage-runtime")).toBe(true);
  expect(app.shows("id:usage-range:7d")).toBe(true);
  expect(app.shows("id:usage-tab:limits")).toBe(true);
  // The switches are not in the bar; the bar keeps its two actions and its 48pt chrome.
  expect(app.shows("id:topbar >> id:usage-range:7d")).toBe(false);
  expect(app.shows("id:topbar >> id:usage-refresh")).toBe(true);
  expect(app.shows("id:topbar >> id:usage-close")).toBe(true);
  const { filters, switches } = await measure(app);
  expect(filters.y + filters.height).toBeLessThanOrEqual(TOPBAR);
  expect(switches.y).toBeGreaterThanOrEqual(TOPBAR);
  await reachable(app);
});

test("1440pt window: one row, the filters on the left and the switches on the right, apart", async () => {
  for (const sidebar of [true, false]) {
    const app = await usage(1440, { sidebar });
    expect(app.shows("id:topbar >> id:usage-range:7d")).toBe(true);
    expect(app.shows("id:topbar >> id:usage-tab:limits")).toBe(true);
    const { filters, switches } = await measure(app);
    expect(filters.y + filters.height).toBeLessThanOrEqual(TOPBAR);
    expect(switches.y + switches.height).toBeLessThanOrEqual(TOPBAR);
    expect(filters.x + filters.width).toBeLessThanOrEqual(switches.x);
    await reachable(app);
  }
});

test("a window that is narrow, with or without the sidebar: the switches stay under the bar and everything is reachable", async () => {
  for (const [width, sidebar] of [[640, false], [1100, false], [1180, true]] as const) {
    const app = await usage(width, { sidebar });
    expect(app.shows("id:topbar >> id:usage-range:7d")).toBe(false);
    const { filters, switches } = await measure(app);
    expect(filters.y + filters.height).toBeLessThanOrEqual(TOPBAR);
    expect(switches.y).toBeGreaterThanOrEqual(TOPBAR);
    await app.press("id:usage-runtime");
    await app.waitFor("id:usage-runtime:all");
    await app.keyboard.press("escape");
    await app.press("id:usage-tab:limits");
    await app.waitFor("id:usage-limits");
    expect(app.shows("id:usage-range:7d")).toBe(false);
    expect(app.shows("id:usage-tab:cost")).toBe(true);
  }
});
