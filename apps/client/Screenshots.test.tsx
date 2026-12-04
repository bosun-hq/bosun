// Screenshots of the usage-limit states into screenshots/ (limit-*.png; the usage pages are captured
// by UsageParity.test.tsx). They need a real window:
//   nsh test Screenshots.test.tsx --target macos
// Headless runs draw nothing, so there the steps run as a smoke test and no file is written.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (storage?: Record<string, string>): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, storage });
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  return app;
};

const shot = async (app: App, name: string) => {
  await app.wait(300);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/${name}.png`);
};

test("composer strip A1–A4", async () => {
  const app = await start({ "bosun.settings.chat.usageLimit": JSON.stringify({ onLimit: "ask", subtasks: true, remind: true }) });
  await app.waitFor("id:limit-strip:near");
  await shot(app, "limit-a1-near");
  await app.press("id:thread:t-lim-sign");
  await app.waitFor("id:limit-strip:limited");
  await app.type("id:composer", "顺便把 L94 的日志级别也看下");
  await app.submit("id:composer");
  await app.waitFor("id:limit-queued:0");
  await app.press("id:notice-details:lim-n1");
  await shot(app, "limit-a2-limited");
  await app.press("id:strip-switch");
  await app.waitFor("id:reassign-picker");
  await shot(app, "limit-a2-switch-runtime");
  await app.press("id:strip-switch");
  await app.press("id:strip-auto");
  await app.waitFor("id:limit-strip:scheduled");
  await app.type("id:composer", "跑完测试再提交");
  await app.submit("id:composer");
  await app.waitFor("id:limit-queued:1");
  await shot(app, "limit-a3-scheduled");
  await app.press("id:thread:t-lim-relay");
  await app.waitFor("id:limit-strip:postponed");
  await shot(app, "limit-a4-postponed");
});

test("subtasks C1–C6", async () => {
  const app = await start();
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
});

test("timeline B: notice, reset divider, continued reply, a real failure", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-lim-sign");
  await app.waitFor("id:limit-strip:limited");
  await app.press("id:strip-auto");
  await app.press("id:notice-details:lim-n1");
  await app.clock!.fastForward(1.5 * 3_600_000);
  await app.waitFor("text:18:00 · 用量已重置，自动继续");
  await app.waitFor("id:streaming", { state: "gone", timeout: 15_000 });
  await shot(app, "limit-b-timeline");
});
