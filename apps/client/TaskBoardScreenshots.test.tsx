// The 任务 view in a native window, light and dark, at the full window and with the main panel at its narrowest (430pt).
// Writes screenshots/task-board/*.png (git-ignored; never committed). Headless it only smoke-tests.
// Create screenshots/task-board before running on macOS.
// Run with: nsh test TaskBoardScreenshots.test.tsx --target macos
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const shot = async (app: App, name: string) => {
  await app.wait(400);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/task-board/${name}.png`);
};

for (const theme of ["light", "dark"] as const) {
  for (const [label, width] of [["wide", 1440], ["narrow", 734]] as const) {
    test(`task board, ${label}, ${theme}`, async () => {
      const app = await open("./testing/TaskBoardApp.tsx", { platform: "macos", width, height: 1000, colorScheme: theme, host: { params: { ended: "34", screenshot: "1" } } });
      await app.waitFor("id:nav-tasks");
      await app.press("id:nav-tasks");
      await app.waitFor("id:task-board");
      await app.waitFor("id:task-group-ended-more");
      await shot(app, `${label}-${theme}`);
    });
  }
  test(`task board, empty, ${theme}`, async () => {
    const app = await open("./testing/TaskBoardApp.tsx", { platform: "macos", width: 1440, height: 900, colorScheme: theme, host: { params: { empty: "1", screenshot: "1" } } });
    await app.waitFor("id:nav-tasks");
    await app.press("id:nav-tasks");
    await app.waitFor("id:task-board-empty");
    await shot(app, `empty-${theme}`);
  });
}
