// Captures of the PR panel (Desktop-PR-Issue figures 1, 7, 8, 9 and 10) into screenshots/pr-panel-foundation/<theme>-<state>.png,
// light and dark, in a 1440 x 900 window with the right panel 640 wide (the board's figure width). They need a real window:
//   nsh test PrPanelScreenshots.test.tsx --target macos
// Headless runs only run the steps and write nothing. The data is the invented fixture of testing/fixtures/githubPreviews.ts.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const layouts = JSON.stringify({ "t-pay": { tabs: [], active: null, open: true, width: 640, detailsOpen: true, splitDetailsOpen: false } });

const start = async (scene: string, theme: "light" | "dark", height = 900): Promise<App> => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: 1440, height, colorScheme: theme, storage: { scene, "bosun.split.layouts": layouts },
  });
  await app.waitFor("text:端到端加密");
  return app;
};

const shot = async (app: App, theme: string, name: string) => {
  await app.wait(400);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/pr-panel-foundation/${theme}-${name}.png`);
};

const states = [
  ["summary", "board", "id:pr-reviewer:claude-bosun"],
  ["checkout-menu", "board", "id:pr-reviewer:claude-bosun"],
  // The 摘要 scrolled to its end: the 检查 row and the comments of figure 1, which a window of 1000 pt cuts off.
  ["summary-comments", "board", "id:pr-comment:conversation:2"],
  ["offline", "board-offline", "id:pr-notice"],
  ["loading", "loading", "id:pr-skeleton"],
  ["gh-not-logged-in", "gh_not_logged_in", "id:pr-state:gh_not_logged_in"],
  ["rate-limited", "rate_limited", "id:pr-state:rate_limited"],
  ["offline-empty", "offline_empty", "id:pr-state:offline"],
  ["not-found", "not_found", "id:pr-state:empty"],
] as const;

for (const theme of ["light", "dark"] as const) {
  // Figure 10: the panel alone, 640 x 300 (no thread reaches a PR tab without a PR today).
  test(`PR panel empty ${theme}`, async () => {
    const app = await open("./testing/PrPanelApp.tsx", { platform: "macos", width: 640, height: 300, colorScheme: theme, storage: { scene: "empty" } });
    await app.waitFor("id:pr-state:empty");
    await shot(app, theme, "empty");
  });

  for (const [name, scene, ready] of states) {
    test(`PR panel ${name} ${theme}`, async () => {
      // The 摘要 is taller than the window: the board draws it at 1110 high, so it is captured at 1000, the tallest window the host gives.
      const app = await start(scene, theme, name === "summary" || name === "checkout-menu" || name === "summary-comments" ? 1000 : 900);
      await app.press("id:launcher:pr");
      await app.waitFor(ready);
      await app.waitFor("id:pr-footer");
      if (name === "summary-comments") await app.scroll("id:pr-scroll", 4000);
      if (name === "checkout-menu") {
        await app.press("id:pr-checkout");
        await app.waitFor("id:pr-checkout:copy");
      }
      await shot(app, theme, name);
    });
  }
}
