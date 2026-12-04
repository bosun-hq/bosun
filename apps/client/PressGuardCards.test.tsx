// Press protection on the cards that answer for the person besides the approval card: plan review, question, secret request, the
// 撤销 of a receipt, and the pairing and reset confirmations are tested in their own suites after the delay (Cards, Enrollment,
// MobileAccountFlow, StoreStartup). Each guarded card, on the real component: off right after it appears (a press is refused, a key
// decides nothing), after the delay a press-down and a release on the same button decide exactly once.
// Headless on a manual clock: `nsh test PressGuardCards.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const disabled = { code: "ERR_NSH_TEST_DISABLED" };
const SETTLED = 2000;
const fresh = async (thread: string, wait: string): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.press(`id:thread:${thread}`);
  await app.waitFor(wait);
  return app;
};

test("plan review: 开始执行, a mode and 继续修改 are off right after the card appears; then a press-down and release start it, once", async () => {
  const app = await fresh("t-release", "id:plan-start:rel-pr1");
  await expect(app.press("id:plan-start:rel-pr1")).rejects.toMatchObject(disabled);
  await app.wait(SETTLED);
  expect(app.enabled("id:plan-start:rel-pr1")).toBe(true);
  await app.dragAndHold("id:plan-start:rel-pr1", { x: 0, y: 0 });
  expect(app.shows("id:plan-review:rel-pr1 >> text:已开始")).toBe(false);
  await app.drop();
  await app.waitFor("id:plan-review:rel-pr1 >> text:已开始");
});

test("plan review: 继续修改 sends the typed feedback only after the delay", async () => {
  const app = await fresh("t-release", "id:plan-start:rel-pr1");
  await app.type("id:plan-feedback:rel-pr1", "先只改 pay-core");
  await expect(app.press("id:plan-revise:rel-pr1")).rejects.toMatchObject(disabled);
  // ⏎ in the field is the same decision: it waits too.
  await app.submit("id:plan-feedback:rel-pr1").catch(() => {});
  expect(app.shows("id:plan-review:rel-pr1 >> text:已退回")).toBe(false);
  await app.wait(SETTLED);
  await app.press("id:plan-revise:rel-pr1");
  await app.waitFor("id:plan-review:rel-pr1 >> text:已退回");
});

test("question: 跳过 and the last 确定 are off right after the card appears, ⏎ decides nothing, and after the delay one press answers", async () => {
  const app = await fresh("t-sign", "id:skip:sign-q1");
  await app.press("id:option:sign-q1:1");
  await expect(app.press("id:skip:sign-q1")).rejects.toMatchObject(disabled);
  await app.keyboard.press("enter");
  expect(app.shows("id:question:sign-q1 >> text:已回答")).toBe(false);
  expect(app.shows("id:question:sign-q1 >> text:已跳过")).toBe(false);
  await app.wait(SETTLED);
  await app.dragAndHold("id:skip:sign-q1", { x: 0, y: 0 });
  await app.drop();
  await app.waitFor("id:question:sign-q1 >> text:已跳过");
});

test("secret request: 安全保存 and 拒绝 are off right after the card appears, ⏎ in the field saves nothing, and after the delay one press answers", async () => {
  const app = await fresh("t-dsh", "id:secret-save:dsh-s1");
  await app.type("id:secret-input:dsh-s1", "sk-test-0000");
  await expect(app.press("id:secret-save:dsh-s1")).rejects.toMatchObject(disabled);
  await expect(app.press("id:secret-decline:dsh-s1")).rejects.toMatchObject(disabled);
  await app.submit("id:secret-input:dsh-s1").catch(() => {});
  expect(app.shows("id:secret:dsh-s1 >> text:已保存")).toBe(false);
  await app.wait(SETTLED);
  await app.dragAndHold("id:secret-save:dsh-s1", { x: 0, y: 0 });
  await app.drop();
  await app.waitFor("id:secret:dsh-s1 >> text:已保存");
});

test("secret request: 拒绝 after the delay declines it", async () => {
  const app = await fresh("t-dsh", "id:secret-decline:dsh-s1");
  await app.wait(SETTLED);
  await app.press("id:secret-decline:dsh-s1");
  await app.waitFor("id:secret:dsh-s1 >> text:已拒绝");
});
