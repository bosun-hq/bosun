// With a slow press-time measure (300 ms under every guard) a second press inside the window must not send a second command: for 跳过,
// 开始执行 and 安全保存 the in-flight flag of the guard is the only thing between a double press and two commands (only approvals
// have a store latch). Headless on a manual clock: `nsh test PressGuardSlow.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const SETTLED = 2000;
const fresh = async (thread: string, wait: string): Promise<App> => {
  const app = await open("./testing/SlowMeasureDemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.press(`id:thread:${thread}`);
  await app.waitFor(wait);
  await app.wait(SETTLED);
  return app;
};
const sent = (app: App) => app.texts().find((t) => t.startsWith("sent:")) ?? "sent:?";

test("跳过 pressed twice inside the measure window sends one answer", async () => {
  const app = await fresh("t-sign", "id:skip:sign-q1");
  await app.press("id:skip:sign-q1");
  await app.press("id:skip:sign-q1").catch(() => {});
  await app.wait(SETTLED);
  expect(sent(app)).toBe("sent:1");
});

test("开始执行 pressed twice inside the measure window sends one review", async () => {
  const app = await fresh("t-release", "id:plan-start:rel-pr1");
  await app.press("id:plan-start:rel-pr1");
  await app.press("id:plan-start:rel-pr1").catch(() => {});
  await app.wait(SETTLED);
  expect(sent(app)).toBe("sent:1");
});

test("安全保存 pressed twice inside the measure window sends one secret", async () => {
  const app = await fresh("t-dsh", "id:secret-save:dsh-s1");
  await app.type("id:secret-input:dsh-s1", "sk-test-0000");
  await app.wait(SETTLED);
  await app.press("id:secret-save:dsh-s1");
  await app.press("id:secret-save:dsh-s1").catch(() => {});
  await app.wait(SETTLED);
  expect(sent(app)).toBe("sent:1");
});
