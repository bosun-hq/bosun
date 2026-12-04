// Captures of the PR panel's 动态 tab (Desktop-PR-Issue figure 2) into screenshots/pr-timeline-view/<theme>-<state>.png, light and
// dark, in a 1440 x 900 window with the right panel 640 wide (the board's figure width). They need a real window:
//   nsh test PrTimelineScreenshots.test.tsx --target macos
// Headless runs only run the steps and write nothing. The data is the invented fixture of testing/fixtures/prPanelPreviews.ts.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const layouts = JSON.stringify({ "t-pay": { tabs: [], active: null, open: true, width: 640, detailsOpen: true, splitDetailsOpen: false } });

const start = async (scene: string, theme: "light" | "dark", height = 900): Promise<App> => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: 1440, height, colorScheme: theme, storage: { scene, "bosun.split.layouts": layouts },
  });
  await app.waitFor("text:端到端加密");
  await app.press("id:launcher:pr");
  await app.waitFor("id:pr-footer");
  await app.press("id:pr-tab:timeline");
  await app.waitFor("id:pr-slot:timeline");
  return app;
};

const shot = async (app: App, theme: string, name: string) => {
  await app.wait(400);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/pr-timeline-view/${theme}-${name}.png`);
};

for (const theme of ["light", "dark"] as const) {
  // The board's PR #650: its events, with the comment and the review bodies joined.
  test(`PR timeline ${theme}`, async () => {
    const app = await start("board", theme, 1000);
    await app.waitFor("id:pr-event-body:event:2");
    await shot(app, theme, "timeline");
  });

  // A long-lived PR: the first page ends in 显示更多; the next page has the long comment (folded, then opened).
  test(`PR timeline more ${theme}`, async () => {
    const app = await start("timeline", theme);
    await app.waitFor("id:pr-slot:timeline:more");
    await app.scroll("id:pr-scroll", 4000);
    await shot(app, theme, "more");
    await app.press("id:pr-slot:timeline:more");
    await app.waitFor("id:pr-event:event:long");
    await app.scroll("id:pr-scroll", 4000);
    await shot(app, theme, "folded");
    await app.press("id:pr-event-fold:event:long");
    await app.scroll("id:pr-scroll", 4000);
    await shot(app, theme, "opened");
  });

  test(`PR timeline loading ${theme}`, async () => {
    const app = await start("timeline-loading", theme);
    await app.waitFor("id:pr-slot:timeline:loading");
    await shot(app, theme, "loading");
  });

  test(`PR timeline error ${theme}`, async () => {
    const app = await start("timeline-error", theme);
    await app.waitFor("id:pr-slot:timeline:error");
    await shot(app, theme, "error");
  });

  test(`PR timeline empty ${theme}`, async () => {
    const app = await start("demo", theme);
    await app.waitFor("id:pr-slot:timeline:empty");
    await shot(app, theme, "empty");
  });
}
