import { expect, open, test } from "nsh/test";

const reason = "此版本未内置本机服务。请登录账号，再在要运行 Agent 的机器上执行 bosun join。";
const launch = (mode: string) => open("./testing/LocalServiceApp.tsx", {
  platform: "macos", width: 1440, height: 900, host: { params: { mode } },
});

test("a build without a local service opens on sign-in and never waits for this Mac", async () => {
  const app = await launch("no-local-service");
  await app.waitFor("id:sign-in-dialog");
  await app.waitFor("id:enrollment-email");
  expect(app.shows("id:local-mode-loading")).toBe(false);

  // Closing the dialog leaves the composer with a settled reason: no spinner text and nothing to retry.
  await app.press("id:sign-in-close");
  await app.waitFor("id:sign-in-dialog", { state: "gone" });
  await app.waitFor("id:local-startup-status");
  expect(app.texts().join(" ")).toContain(reason);
  expect(app.texts().join(" ")).not.toContain("正在启动本机");
  expect(app.shows("id:local-startup-retry")).toBe(false);

  await app.press("id:settings");
  await app.waitFor("id:chat-settings");
  await app.press("id:settings-nav:machines");
  await app.waitFor("id:settings-local-service");
  expect(app.texts().join(" ")).toContain("未内置本机服务");
  expect(app.shows("id:settings-local-service:enable")).toBe(false);
  expect(app.shows("id:settings-local-service:retry")).toBe(false);
  await app.press("id:chat-settings-close");

  await app.press("id:sidebar-sign-in");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "first@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  await app.type("id:enrollment-otp", "000000");
  await app.waitFor("id:sign-in-dialog", { state: "gone" });
  await app.waitFor("id:new-thread-view");
  expect(app.shows("id:sidebar-sign-in")).toBe(false);
  expect(app.shows("id:local-startup-status")).toBe(false);
  expect(app.shows("id:local-account-attachment-error")).toBe(false);
});

test("a build without a local service still offers sign-in when its local session cannot open", async () => {
  const app = await launch("no-local-service-unopened");
  await app.waitFor("id:sign-in-dialog");
  await app.press("id:sign-in-close");
  await app.waitFor("id:local-service-absent");
  expect(app.texts().join(" ")).toContain(reason);
  expect(app.texts().join(" ")).not.toContain("正在启动本机");
  await app.press("id:reopen-sign-in");
  await app.waitFor("id:sign-in-dialog");
});

test("the first device of a new account signs up without a local service and waits for nothing", async () => {
  const app = await launch("no-local-service-first");
  await app.waitFor("id:sign-in-dialog");
  await app.type("id:enrollment-email", "first@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  await app.type("id:enrollment-otp", "000000");
  await app.waitFor("id:sign-in-dialog", { state: "gone" });
  await app.waitFor("id:new-thread-view");
  expect(app.texts().join(" ")).toContain("completed-automatically");
  expect(app.texts().join(" ")).not.toContain("正在启动本机");
  expect(app.shows("id:local-mode-loading")).toBe(false);
  expect(app.shows("id:local-startup-status")).toBe(false);
  expect(app.shows("id:local-account-attachment-error")).toBe(false);
});
