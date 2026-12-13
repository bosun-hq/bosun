// No viewport overrides. Run on a native simulator with nsh test MobileInputActions.test.tsx --target ios --device <udid>.
// Each action must work on the first press while the input still owns the keyboard.
import { expect, open, test } from "nsh/test";

const phone = { platform: "ios" } as const;

test("the first press of 继续 after typing the address requests a code", async () => {
  const app = await open("./testing/MobileAccountApp.tsx", {
    ...phone,
    storage: { "bosun.mobile.onboarding.v1": "done" },
    host: { params: { mode: "first" } },
  });
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "user@example.test");
  await app.waitUntil(() => app.enabled("id:enrollment-submit-sign-in"));
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  expect(app.texts().join(" ")).toContain("code:user@example.test");
});

test("the first press of a thread after searching opens its page", async () => {
  const app = await open("./testing/MobileApp.tsx", phone);
  await app.waitFor("id:thread-search");
  await app.press("id:thread-search");
  await app.type("id:thread-query", "berth");
  await app.waitFor("id:thread:t-pay", { state: "gone" });
  await app.waitFor("id:thread:t-berth");
  await app.press("id:thread:t-berth");
  await app.waitFor("id:thread-title");
});

async function newThread() {
  const app = await open("./testing/MobileNewThreadApp.tsx", phone);
  await app.waitFor("id:new-thread");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-project");
  return app;
}

test("the first press of the project name opens the picker and preserves the draft", async () => {
  const app = await newThread();
  await app.type("id:new-thread-input", "草稿");
  await app.press("id:new-thread-project");
  await app.waitFor("id:project-sheet");
  await app.press("id:project-sheet-close");
  await app.waitFor("id:project-sheet", { state: "gone" });
  expect(app.value("id:new-thread-input")).toBe("草稿");
});

async function projectPicker() {
  const app = await newThread();
  await app.press("id:new-thread-project");
  await app.waitFor("id:project-query");
  return app;
}

test("choosing a machine after typing a project name works on the first press", async () => {
  const app = await projectPicker();
  await app.type("id:project-query", "pay");
  await app.waitFor("id:project:mac-mini/prj_pay-gateway");
  await app.press("id:machine-chip:dev-vm");
  await app.waitFor("id:project:mac-mini/prj_pay-gateway", { state: "gone" });
  expect(app.shows("id:project:dev-vm/prj_pay-core")).toBe(true);
});

test("the first press of a project after searching picks it and closes the sheet", async () => {
  const app = await projectPicker();
  await app.type("id:project-query", "pay-core");
  await app.waitFor("id:project:dev-vm/prj_pay-core");
  await app.press("id:project:dev-vm/prj_pay-core");
  await app.waitFor("id:project-sheet", { state: "gone" });
  expect(app.texts().join(" ")).toContain("~/src/pay-core");
});

test("the first press of 拒绝 in a thread discards a typed secret after the decision delay", async () => {
  const app = await open("./testing/MobileThreadApp.tsx", phone);
  await app.waitFor("id:thread:t-dsh");
  await app.press("id:thread:t-dsh");
  await app.waitFor("id:secret-input:dsh-s1");
  await app.type("id:secret-input:dsh-s1", "not-for-delivery");
  await app.waitUntil(() => app.enabled("id:secret-decline:dsh-s1"));
  await app.press("id:secret-decline:dsh-s1");
  await app.waitFor("id:secret:dsh-s1 >> text:已拒绝");
  expect(app.texts().join(" ")).not.toContain("not-for-delivery");
});
