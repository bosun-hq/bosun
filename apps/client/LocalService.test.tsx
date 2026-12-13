import { expect, open, test, type App } from "nsh/test";

async function tryCapture(app: App, filename: string) {
  await new Promise((r) => setTimeout(r, 900));
  try {
    await app.screenshot(`screenshots/${filename}`);
  } catch {
    // Headless mode does not render screenshots; only --target macos captures pixels.
  }
}

test("P3 launches signed-out straight to NewThreadView with 0 clicks, quiet sign-in entry, and sign-in auto-attaches local daemon", async () => {
  const app = await open("./testing/LocalServiceApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { mode: "local-ready" } },
  });
  // 0 clicks from launch -> straight into NewThreadView (NO forced login, NO FirstUse, NO onboarding-ready)!
  await app.waitFor("id:new-thread-view");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  expect(app.shows("id:onboarding-ready")).toBe(false);
  expect(app.shows("id:local-service-first-use")).toBe(false);
  expect(app.shows("id:sidebar-sign-in")).toBe(true);
  expect(app.texts().join(" ")).toContain("登录以同步到其他设备");
  expect(app.texts().join(" ")).toContain("这台 Mac");

  await tryCapture(app, "p3-zero-click-launch-light.png");

  // Open Settings -> 账号与设备 (signed-out local mode card) and Settings -> 机器 -> 这台 Mac.
  await app.press("id:settings");
  await app.waitFor("id:chat-settings");
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-account-local-mode");
  expect(app.shows("id:settings-account-sign-in")).toBe(true);

  await app.press("id:settings-nav:machines");
  await app.waitFor("id:settings-local-service");
  expect(app.texts().join(" ")).toContain("运行中");
  expect(app.shows("id:settings-local-service:restart")).toBe(true);
  expect(app.shows("id:settings-local-service:disable")).toBe(true);
  expect(app.shows("id:settings-other-data-dirs")).toBe(true);
  expect(app.texts().join(" ")).toContain("这台 Mac 上还有另一份 Bosun 数据");

  // Expand other data path (read-only).
  await app.press("id:settings-other-data-toggle");
  await app.waitFor("id:settings-other-data-paths");
  expect(app.texts().join(" ")).toContain(".bosun-other-account");

  await tryCapture(app, "p3-settings-this-mac-light.png");

  // Close settings, click quiet sidebar sign-in, sign in -> auto-attaches local daemon (0 extra approvals!).
  await app.press("id:chat-settings-close");
  await app.press("id:sidebar-sign-in");
  await app.waitFor("id:sign-in-dialog");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:sign-in-dialog", { state: "gone" });
  expect(app.shows("id:sidebar-sign-in")).toBe(false);
  expect(app.shows("id:onboarding-ready")).toBe(false);
  expect(app.shows("id:local-service-first-use")).toBe(false);
  expect(app.texts().join(" ")).toContain("attach-signed-in-account");
});

test("pre-sign-in history remains visible and usable as local threads after signing in and out", async () => {
  const app = await open("./testing/LocalServiceApp.tsx", {
    platform: "macos", width: 1440, height: 900, host: { params: { mode: "local-upgrade" } },
  });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:sidebar-sign-in");
  await app.waitFor("id:sign-in-dialog");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:sign-in-dialog", { state: "gone" });
  await app.waitFor("id:local-threads-header");
  expect(app.texts()).toContain("本机线程");
  expect(app.texts().join(" ")).toContain("attach-signed-in-account");
  expect(app.texts().join(" ")).not.toContain("close-local-session");
  await app.press("id:local-thread:t-pay");
  await app.waitFor("id:timeline");
  await app.press("id:return-to-account-threads");
  await app.press("id:settings");
  await app.press("id:settings-nav:account");
  await app.press("id:settings-signout");
  await app.press("id:settings-signout-confirm");
  await app.waitFor("id:sidebar-sign-in");
  await app.waitFor("id:thread:t-pay");
  expect(app.texts().join(" ")).toContain("detached-signed-in-account,signed-out");
});

test("local attachment and detachment failures keep the session usable and report the cause", async () => {
  const app = await open("./testing/LocalServiceApp.tsx", {
    platform: "macos", width: 1440, height: 900, host: { params: { mode: "local-upgrade-failure" } },
  });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:sidebar-sign-in");
  await app.waitFor("id:sign-in-dialog");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:local-account-attachment-error");
  expect(app.texts()).toContain("未能将这台 Mac 加入账号。本机服务尚未就绪");
  expect(app.shows("id:sidebar-sign-in")).toBe(false);
  expect(app.shows("id:local-thread:t-pay")).toBe(true);
  expect(app.texts().join(" ")).toContain("attach-failed");
  await app.press("id:local-account-attachment-retry");
  await app.waitFor("id:local-account-attachment-error", { state: "gone" });
  expect(app.texts().join(" ")).toContain("attach-signed-in-account");
  await app.press("id:settings");
  await app.press("id:settings-nav:account");
  await app.press("id:settings-signout");
  await app.press("id:settings-signout-confirm");
  await app.waitFor("text:退出未完成。本机服务正在处理另一项操作");
  expect(app.texts().join(" ")).not.toContain(",signed-out");
  await app.press("id:settings-signout-confirm");
  await app.waitFor("id:sidebar-sign-in");
  await app.waitFor("id:thread:t-pay");
  expect(app.texts().join(" ")).toContain("detach-failed,detached-signed-in-account,signed-out");
});

test("P3 startup >300ms shows thin non-blocking status and failed state offers inline retry without blocking input", async () => {
  const app = await open("./testing/LocalServiceApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { mode: "startup-delayed" } },
  });
  await app.waitFor("id:new-thread-view");
  await app.waitFor("id:local-startup-status");
  expect(app.texts().join(" ")).toContain("正在启动本机…");

  // Composer is NOT blocked while starting: user can type and queue the first message!
  await app.type("id:new-thread-input", "run tests");
  await app.press("id:start-project-thread");
  expect(app.texts().join(" ")).toContain("已暂存消息");

  await tryCapture(app, "p3-startup-banner-light.png");
  // Editing the draft cancels the old deferred send even if the original text is restored.
  await app.type("id:new-thread-input", " more");
  expect(app.texts().join(" ")).not.toContain("已暂存消息");

  // Finish startup -> banner disappears automatically!
  await app.press("id:fixture-finish-start");
  await app.waitFor("id:local-startup-status", { state: "gone" });

  const failed = await open("./testing/LocalServiceApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    colorScheme: "dark",
    host: { params: { mode: "startup-failed" } },
  });
  await failed.waitFor("id:local-startup-status");
  expect(failed.texts().join(" ")).toContain("新版本启动失败");
  expect(failed.shows("id:local-startup-retry")).toBe(true);
  expect(failed.shows("id:new-thread-input")).toBe(true);

  await tryCapture(failed, "p3-startup-failed-dark.png");

  await failed.press("id:local-startup-retry");
  await failed.waitFor("id:local-startup-status", { state: "gone" });
});

test("P3 Settings -> 这台 Mac supports disable/enable, newer_version_running, and schema_too_new cleanly", async () => {
  const app = await open("./testing/LocalServiceApp.tsx", {
    platform: "macos",
    width: 900,
    height: 680,
    colorScheme: "dark",
    host: { params: { mode: "settings-page", state: "ready", other: "1" } },
  });
  await app.waitFor("id:settings-this-mac-page");
  await app.press("id:settings-local-service:disable");
  await app.waitFor("id:settings-local-service:enable");
  expect(app.texts().join(" ")).toContain("已停用");

  await tryCapture(app, "p3-settings-this-mac-dark.png");

  await app.press("id:settings-local-service:enable");
  await app.waitFor("id:settings-local-service:disable");
  expect(app.texts().join(" ")).toContain("运行中");

  const newer = await open("./testing/LocalServiceApp.tsx", {
    platform: "macos",
    width: 900,
    height: 680,
    host: { params: { mode: "settings-page", state: "newer" } },
  });
  await newer.waitFor("id:settings-this-mac-page");
  expect(newer.texts().join(" ")).toContain("已有新版本在运行");
  expect(newer.shows("id:settings-local-service:restart")).toBe(false);

  const schema = await open("./testing/LocalServiceApp.tsx", {
    platform: "macos",
    width: 900,
    height: 680,
    host: { params: { mode: "settings-page", state: "schema" } },
  });
  await schema.waitFor("id:settings-this-mac-page");
  expect(schema.texts().join(" ")).toContain("需要更新 Bosun");
  expect(schema.shows("id:settings-local-service:restart")).toBe(false);
});

test("first launch starts with runtimes, offers optional sign-in once and retains sidebar access on relaunch", async () => {
  const app = await open("./testing/LocalServiceApp.tsx", {
    platform: "macos", width: 1440, height: 900, host: { params: { firstLaunch: "1" } },
  });
  await app.waitFor("id:onboarding-setup");
  await app.waitFor("id:onboarding-empty");
  expect(app.enabled("id:onboarding-continue")).toBe(true);
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  await app.press("id:onboarding-continue");
  await app.waitFor("id:onboarding-sync");
  await app.press("id:onboarding-skip");
  await app.waitFor("id:new-thread-view");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  await app.press("id:fixture-relaunch");
  await app.waitFor("id:sidebar-sign-in");
  expect(app.shows("id:reopen-sign-in")).toBe(false);
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  await app.press("id:sidebar-sign-in");
  await app.waitFor("id:sign-in-dialog");
});
