// Same-scale AppKit captures for the usage boards (Usage-Cost, Usage-Limits, Desktop-Usage-Limit):
//   nsh test UsageParity.test.tsx --target macos      then      bun testing/usage-board-pairs.mjs
// Headless runs draw nothing, so there the steps run as a smoke test. The invoking process owns the
// capture lock; keep the window within the physical display.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const shot = async (app: App, name: string) => {
  await app.wait(500);
  // AppKit window and appearance animations use wall time even with the fixture clock.
  await new Promise((resolve) => setTimeout(resolve, 800));
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/302-usage/${name}.png`);
};

test("cost, token and limits pages at board width", async () => {
  const app = await open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, clock: {} });
  await app.waitFor("id:usage-col:29");
  await app.hover("id:usage-col:24");
  await app.waitFor("id:usage-tooltip");
  await shot(app, "cost");
  // At 980pt the whole page fits, so the details table is in view without scrolling.
  await shot(app, "cost-details");
  await app.press("id:usage-detail:machine");
  await shot(app, "machines");
  await app.press("id:usage-detail:day");
  await shot(app, "days");
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  await shot(app, "tokens");
  await app.press("id:usage-tab:limits");
  await app.waitFor("id:usage-limits");
  expect(app.shows("id:usage-range:30d")).toBe(false);
  expect(app.shows("id:quota-account:use_aaaaaaaaaaaaaaaaaaaaaaaaaa:weekly")).toBe(true);
  await shot(app, "limits");
  await app.press("id:usage-tab:cost");
  await app.press("id:usage-range:7d");
  await app.waitFor("id:usage-col:7", { state: "gone" });
  await shot(app, "seven-days");
  await app.setColorScheme("dark");
  await app.press("id:usage-range:30d");
  await shot(app, "dark-cost");
  await app.press("id:usage-machine");
  await app.waitFor("id:usage-machine:all");
  await shot(app, "filter-menu-dark");
  await app.keyboard.press("escape");
}, 60_000);

test("usage stays usable across viewport widths and both appearances", async () => {
  const app = await open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, clock: {} });
  await app.waitFor("id:usage-cost");
  for (const width of [390, 767, 768, 1024, 1440]) {
    await app.setViewport(width, width < 640 ? 844 : 980);
    await app.press("id:usage-tab:cost");
    await app.waitFor("id:tile-total");
    await shot(app, `width-${width}-cost`);
    await app.press("id:usage-tab:limits");
    await app.waitFor("id:quota-account:use_aaaaaaaaaaaaaaaaaaaaaaaaaa:five_hour");
    await shot(app, `width-${width}-limits`);
  }
}, 60_000);

test("usage-limit states A1-A4, B and C1-C6", async () => {
  const app = await open("./DemoApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {},
    storage: { "bosun.settings.chat.usageLimit": JSON.stringify({ onLimit: "ask", subtasks: true, remind: true }) },
  });
  await app.waitFor("id:limit-strip:near");
  await shot(app, "limit-a1-near");
  await app.press("id:thread:t-lim-sign");
  await app.waitFor("id:limit-strip:limited");
  await app.type("id:composer", "顺便把 L94 的日志级别也看下");
  await app.submit("id:composer");
  await app.waitFor("id:limit-queued:0");
  await app.press("id:notice-details:lim-n1");
  await shot(app, "limit-a2-limited");
  await app.press("id:strip-auto");
  await app.waitFor("id:limit-strip:scheduled");
  await shot(app, "limit-a3-scheduled");
  await app.press("id:thread:t-lim-relay");
  await app.waitFor("id:limit-strip:postponed");
  await shot(app, "limit-a4-postponed");
  await app.press("id:thread:t-lim-multi");
  await app.waitFor("id:limit-group:mac-mini|cl-2|five_hour");
  await shot(app, "limit-c3-c5-group");
  await app.press("id:reassign:m-st8");
  await app.waitFor("id:reassign-picker");
  await shot(app, "limit-c6-picker");
  await app.press("id:reassign:m-st8");
  await app.press("id:thread:t-lim-sign");
  await app.waitFor("id:subtask:lim-st1");
  await shot(app, "limit-c1-paused");
  await app.press("id:resume:lim-st1");
  await app.waitFor("id:subtask-state:lim-st1 >> text:18:00 继续");
  await shot(app, "limit-c2-scheduled");
}, 60_000);

test("narrow paused task uses a dismissible reassignment sheet", async () => {
  const app = await open("./testing/UsageLimitsNarrowApp.tsx", { platform: "macos", width: 390, height: 844, clock: {} });
  await app.waitFor("id:subtask:lim-st1");
  for (const scheme of ["light", "dark"] as const) {
    await app.setColorScheme(scheme);
    await shot(app, `narrow-paused-${scheme}`);
    await app.press("id:reassign:lim-st1");
    await app.waitFor("id:reassign-picker");
    await shot(app, `narrow-picker-${scheme}`);
    await app.keyboard.press("escape");
    await app.waitFor("id:reassign-picker", { state: "gone" });
  }
});

test("a completed child stays complete while the parent is paused (C4)", async () => {
  const app = await open("./testing/UsageParentPauseApp.tsx", { platform: "macos", width: 360, height: 250, clock: {} });
  await app.waitFor("id:subtask:completed-child");
  expect(app.shows("text:完成")).toBe(true);
  expect(app.texts().join("\n")).toContain("结果已返回，尚未确认 agent 已收到。主线程暂停中，18:00 继续。");
  expect(app.shows("text:查看结果")).toBe(true);
  await shot(app, "limit-c4-completed");
  await app.setColorScheme("dark");
  await shot(app, "limit-c4-completed-dark");
});
