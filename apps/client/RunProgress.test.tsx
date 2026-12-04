// The run-progress pill above the composer (#379) on the fake data source, on the manual clock.
//   nsh test RunProgress.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  return app;
};

const send = async (app: App) => {
  await app.type("id:composer", "再确认一下退款回调");
  await app.submit("id:composer");
  await app.waitFor("id:streaming");
};

test("is hidden while the thread is idle", async () => {
  const app = await start();
  expect(app.shows("id:run-progress")).toBe(false);
});

test("shows the running turn's clock and lists its subagents when tapped, then hides again", async () => {
  const app = await start();
  await send(app);
  await app.waitFor("id:run-progress");
  expect(app.shows("id:run-progress >> text:/(运行中|等你处理) \\d+:\\d\\d/")).toBe(true);
  // The thread's in-flight subtasks are its subagents; the desktop has no background tasks to count.
  expect(app.shows("id:run-progress-agents")).toBe(true);
  expect(app.shows("id:run-progress-background")).toBe(false);
  expect(app.shows("id:run-progress-list")).toBe(false);
  await app.press("id:run-progress");
  await app.waitFor("id:run-progress-list");
  expect(app.shows("id:progress-item:pay-st1")).toBe(true);
  await app.waitFor("id:streaming", { state: "gone", timeout: 15_000 });
  expect(app.shows("id:run-progress")).toBe(false);
});

test("a thread with no subagents shows the clock alone and is not a button", async () => {
  const app = await start();
  await app.press("id:thread:t-sign");
  await app.waitFor("id:composer");
  await send(app);
  await app.waitFor("id:run-progress");
  expect(app.shows("id:run-progress-agents")).toBe(false);
  // Not a button: there is nothing to press and nothing opens.
  await expect(app.press("id:run-progress")).rejects.toThrow("no pressable view matches");
  expect(app.shows("id:run-progress-list")).toBe(false);
});
