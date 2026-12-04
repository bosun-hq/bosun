// Captures of the 检查 view (Desktop-PR-Issue figure 5) into screenshots/pr-checks-view/<theme>-<state>.png, light and dark, in a
// 1440 x 900 window with the right panel 640 wide (the board's figure width). They need a real window:
//   nsh test PrChecksScreenshots.test.tsx --target macos
// Headless runs only run the steps and write nothing. `board` is the board's own five checks, `mixed` every kind the data carries.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const layouts = JSON.stringify({ "t-pay": { tabs: [], active: null, open: true, width: 640, detailsOpen: true, splitDetailsOpen: false } });

const start = async (scene: string, theme: "light" | "dark"): Promise<App> => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: 1440, height: 900, colorScheme: theme, storage: { scene, "bosun.split.layouts": layouts },
  });
  await app.waitFor("text:端到端加密");
  await app.press("id:launcher:pr");
  await app.waitFor("id:pr-view-checks");
  await app.press("id:pr-view-checks");
  await app.waitFor("id:pr-checks-summary");
  await app.waitFor("id:pr-footer");
  return app;
};

const shot = async (app: App, theme: string, name: string) => {
  await app.wait(400);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/pr-checks-view/${theme}-${name}.png`);
};

const states = [["board", "board"], ["mixed", "board-checks"], ["truncated", "board-checks-truncated"]] as const;

for (const theme of ["light", "dark"] as const) {
  for (const [name, scene] of states) {
    test(`PR checks ${name} ${theme}`, async () => {
      await shot(await start(scene, theme), theme, name);
    });
  }
}
