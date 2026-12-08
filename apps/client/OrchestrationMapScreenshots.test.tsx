// The 任务 view's 编排图 in a native window, light and dark: wide (details beside the map) and with the main panel at its narrowest
// (details under the map), two orchestrations (the root picker), one orchestration whose tasks have all ended (nothing pulses), and
// the empty view. Writes screenshots/orchestration-map/*.png (git-ignored; never committed). Headless it only smoke-tests.
// Create screenshots/orchestration-map before running on macOS.
// Run with: nsh test OrchestrationMapScreenshots.test.tsx --target macos
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const shot = async (app: App, name: string) => {
  await app.wait(400);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/orchestration-map/${name}.png`);
};

const start = async (width: number, height: number, theme: "light" | "dark", params: Record<string, string>) => {
  const app = await open("./testing/OrchestrationMapApp.tsx", { platform: "macos", width, height, colorScheme: theme, host: { params: { map: "1", screenshot: "1", ...params } } });
  await app.waitFor("id:nav-tasks");
  await app.press("id:nav-tasks");
  await app.waitFor("id:task-map-view");
  return app;
};

for (const theme of ["light", "dark"] as const) {
  for (const [label, width] of [["wide", 1440], ["narrow", 734]] as const) {
    test(`orchestration map, ${label}, ${theme}`, async () => {
      const app = await start(width, 1000, theme, {});
      await app.waitFor("id:task-map-roots");
      await shot(app, `${label}-${theme}`);
      // A selection off the default: the join, with both branches and what follows it lit.
      await app.press("id:task-map-node:t-pay:tsk_verify");
      await app.waitFor("id:task-map-details:t-pay:tsk_verify");
      await shot(app, `${label}-verify-${theme}`);
    });
  }
  test(`orchestration map, single root, all ended, ${theme}`, async () => {
    const app = await start(1440, 1000, theme, { single: "1", ended: "1" });
    await app.waitFor("id:task-map-header");
    await shot(app, `ended-${theme}`);
  });
  test(`orchestration map, empty, ${theme}`, async () => {
    const app = await start(1440, 900, theme, { empty: "1" });
    await app.waitFor("id:task-map-empty");
    await shot(app, `empty-${theme}`);
  });
}
