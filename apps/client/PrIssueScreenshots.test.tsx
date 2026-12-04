// Captures of the issue view (Desktop-PR-Issue figure 6 and the states around it) into screenshots/pr-issue-view/<theme>-<state>.png,
// light and dark, in a 1440 x 1000 window with the right panel 640 wide (the board's figure width). They need a real window:
//   nsh test PrIssueScreenshots.test.tsx --target macos
// Headless runs only run the steps and write nothing. The data is the invented issue of testing/fixtures/prPanelPreviews.ts.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const layouts = JSON.stringify({ "t-pay": { tabs: [], active: null, open: true, width: 640, detailsOpen: true, splitDetailsOpen: false } });

const start = async (variant: string, theme: "light" | "dark"): Promise<App> => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: 1440, height: 1000, colorScheme: theme, storage: { scene: `issue-link:${variant}`, "bosun.split.layouts": layouts },
  });
  await app.waitFor("text:端到端加密");
  await app.press("text:issue 40");
  await app.waitFor("id:split-tab:issue:example/pay-gateway#40");
  return app;
};

const shot = async (app: App, theme: string, name: string) => {
  await app.wait(400);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/pr-issue-view/${theme}-${name}.png`);
};

const states = [
  ["issue", "", "id:issue-comment:conversation:3"],
  // The view scrolled to its end: the comments of figure 6, which a window of 1000 pt cuts off.
  ["issue-comments", "", "id:issue-comment:conversation:3"],
  ["paged", "many", "id:issue-comments-more"],
  ["offline", "offline", "id:pr-notice"],
  ["loading", "loading", "id:pr-skeleton"],
  ["comments-error", "comments-error", "id:issue-comments:error"],
  ["comments-rate-limited", "comments-rate", "id:issue-comments:error"],
] as const;

for (const theme of ["light", "dark"] as const) {
  for (const [name, variant, ready] of states) {
    test(`issue view ${name} ${theme}`, async () => {
      const app = await start(variant, theme);
      await app.waitFor(ready);
      if (name !== "loading") await app.waitFor("id:pr-footer");
      if (name === "issue-comments" || name === "paged") await app.scroll("id:pr-scroll", 4000);
      await shot(app, theme, name);
    });
  }
}
