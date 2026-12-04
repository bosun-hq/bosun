// Captures of the PR panel's 代码 view (Desktop-PR-Issue figures 3 and 4) into screenshots/pr-code-view/<theme>-<state>.png, light and
// dark, in a 1440 x 900 window with the right panel 640 wide (the board's figure width). They need a real window:
//   nsh test PrCodeScreenshots.test.tsx --target macos
// Headless runs only run the steps and write nothing. The data is the invented fixture of testing/fixtures/prCode.ts.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const layouts = (width: number) =>
  JSON.stringify({ "t-pay": { tabs: [], active: null, open: true, width, detailsOpen: true, splitDetailsOpen: false } });

// The panel is 640 wide. The board draws figures 3 and 4 in a wider tab (the right panel cannot be dragged that wide in a 1440 window).
const start = async (scene: string, theme: "light" | "dark", width = 640): Promise<App> => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: 1440, height: 900, colorScheme: theme, storage: { scene, "bosun.split.layouts": layouts(width) },
  });
  await app.waitFor("text:端到端加密");
  await app.press("id:launcher:pr");
  await app.waitFor("id:pr-tab:code");
  await app.press("id:pr-tab:code");
  return app;
};

const shot = async (app: App, theme: string, name: string) => {
  await app.wait(400);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/pr-code-view/${theme}-${name}.png`);
};

for (const theme of ["light", "dark"] as const) {
  // Figure 3: the file list and the unified diff of the first file.
  test(`code unified ${theme}`, async () => {
    const app = await start("code", theme);
    await app.waitFor("id:pr-code:lines");
    await shot(app, theme, "unified");
  });

  // Figure 4: side by side (the file list steps aside).
  test(`code split ${theme}`, async () => {
    const app = await start("code", theme);
    await app.waitFor("id:pr-code:lines");
    await app.press("id:pr-code:mode:split");
    await app.waitFor("id:pr-code:split-lines");
    await shot(app, theme, "split");
  });

  test(`code too large ${theme}`, async () => {
    const app = await start("code", theme);
    await app.press("id:pr-code:file:daemon/src/generated.rs");
    await app.waitFor("id:pr-code:too-large");
    await shot(app, theme, "too-large");
  });

  test(`code binary ${theme}`, async () => {
    const app = await start("code", theme);
    await app.press("id:pr-code:file:app/assets/logo.png");
    await app.waitFor("id:pr-code:binary");
    await shot(app, theme, "binary");
  });

  test(`code loading ${theme}`, async () => {
    const app = await start("code-loading", theme);
    await app.waitFor("id:pr-code:diff-loading");
    await shot(app, theme, "loading");
  });

  test(`code error ${theme}`, async () => {
    const app = await start("code-error", theme);
    await app.waitFor("id:pr-code:error");
    await shot(app, theme, "error");
  });

  test(`code empty ${theme}`, async () => {
    const app = await start("code-empty", theme);
    await app.waitFor("id:pr-code:empty");
    await shot(app, theme, "empty");
  });
}
