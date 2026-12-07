// 通用, 外观, 通知与锁屏 and 关于 settings pages. They follow the board rows and show only what this client can do.
import { expect, open, test } from "nsh/test";

const unwired = /未提供|尚未|未接入|未知|暂不|不可用/;
const settings = (page: string, options: Parameters<typeof open>[1] = {}) =>
  open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { page } }, ...options });

test("通用 lists the bound shortcuts as rows with keycaps and nothing unbound", async () => {
  const app = await settings("general");
  await app.waitFor("id:settings-general-page");
  expect(app.shows("text:快捷键")).toBe(true);
  for (const [id, keys] of [
    ["search", "⌘ K"], ["new-thread", "⌘ N"], ["find", "⌘ F"], ["file-search", "⌘ ⇧ F"], ["sidebar", "⌘ B"], ["split", "⌘ \\"], ["model", "⌘ ."],
    ["settings", "⌘ ,"], ["alternate-send", "⌘ Enter"], ["prompts", "⌥ ↑ / ⌥ ↓"],
    ["send", "Enter"], ["newline", "⇧ Enter"], ["close-split", "⌘ W"], ["terminal", "⌘ J"], ["project-picker", "⌘ P"],
    ["next-waiting", "⌘ ⇧ A"], ["settings-search", "⌘ F"], ["scratch", "⌘ ⌥ N"],
  ]) {
    expect(app.shows(`id:shortcut:${id}`)).toBe(true);
    expect(app.texts()).toContain(keys);
  }
  // ⌘K searches threads, messages and commands.
  expect(app.shows("text:搜索线程、消息和命令")).toBe(true);
  expect(app.texts().join("\n")).not.toMatch(unwired);
  // Keep-awake and the default editor have no working operation here: no controls.
  expect(app.shows("id:keep-awake")).toBe(false);
  expect(app.shows("text:默认编辑器")).toBe(false);
});

test("通用 shows the sending keys of the chosen send shortcut", async () => {
  const app = await settings("chat");
  await app.waitFor("id:chat-setting:sendShortcut");
  await app.press("id:chat-setting:sendShortcut");
  await app.press("id:chat-setting:sendShortcut:command_enter");
  await app.press("id:settings-nav:general");
  await app.waitFor("id:settings-general-page");
  // ⌘↵ sends, Return breaks the line, and the other way of sending moves to ⇧⌘↵.
  expect(app.texts()).toContain("⌘ Enter");
  expect(app.texts()).toContain("Enter");
  expect(app.texts()).toContain("⌘ ⇧ Enter");
  expect(app.texts()).not.toContain("⇧ Enter");
});

test("通用 keeps the project picker shortcut available in a short window", async () => {
  const app = await settings("general", { height: 480 });
  await app.waitFor("id:settings-general-page");
  await app.scroll("id:chat-settings-scroll", 1200);
  expect(app.shows("id:shortcut:project-picker")).toBe(true);
  expect(app.texts()).toContain("⌘ P");
});

test("通用 uses Ctrl and Alt off Apple platforms", async () => {
  const app = await settings("general", { platform: "linux" });
  await app.waitFor("id:settings-general-page");
  expect(app.texts()).toContain("Ctrl N");
  expect(app.texts()).toContain("Alt ↑ / Alt ↓");
  expect(app.texts()).toContain("Ctrl Shift F");
  expect(app.texts()).toContain("Ctrl Shift A");
});

test("外观 changes the colour scheme through Appearance and keeps it on the device", async () => {
  const app = await settings("appearance");
  await app.waitFor("id:settings-appearance-page");
  expect(app.shows("id:appearance-mode >> text:跟随系统")).toBe(true);
  await app.press("id:appearance-mode");
  expect(app.shows("id:appearance-mode:light")).toBe(true);
  expect(app.shows("id:appearance-mode:dark")).toBe(true);
  await app.press("id:appearance-mode:dark");
  await app.waitFor("id:appearance-mode >> text:深色");
  expect(app.storage()["bosun.appearance"]).toBe("dark");
  await app.press("id:appearance-mode");
  await app.press("id:appearance-mode:light");
  await app.waitFor("id:appearance-mode >> text:浅色");
  expect(app.storage()["bosun.appearance"]).toBe("light");
  // No font or density control: the client has no such preference.
  expect(app.shows("text:字号")).toBe(false);
  expect(app.shows("text:密度")).toBe(false);
});

test("外观 starts from the saved scheme", async () => {
  const app = await settings("appearance", { storage: { "bosun.appearance": "dark" } });
  await app.waitFor("id:appearance-mode >> text:深色");
});

test("通知与锁屏 uses setting rows wired to the notifier and has no lock-screen controls", async () => {
  const app = await settings("notifications");
  await app.waitFor("id:notification-settings");
  expect(app.shows("id:notification-settings >> text:桌面通知")).toBe(true);
  expect(app.shows("id:notification-settings >> text:通知中显示内容")).toBe(true);
  expect(app.shows("id:notify-enabled")).toBe(true);
  expect(app.shows("id:notify-content")).toBe(true);
  await app.press("id:notify-content");
  await app.waitUntil(() => JSON.parse(app.storage()["bosun.notifications.v1"] ?? "null")?.showContent === false);
  await app.press("id:notify-enabled");
  await app.waitUntil(() => JSON.parse(app.storage()["bosun.notifications.v1"] ?? "null")?.enabled === false);
  // The system cannot be asked here (headless, unsigned), so there is no permission button.
  expect(app.shows("id:notify-permission")).toBe(false);
  expect(app.shows("id:notify-lockscreen")).toBe(false);
  expect(app.shows("id:notify-live-activity")).toBe(false);
  expect(app.texts().join("\n")).not.toMatch(unwired);
});

test("关于 shows the version and build as rows, with no update control", async () => {
  const app = await open("./testing/AboutTestApp.tsx", { platform: "macos", width: 1440, height: 900, host: { params: { info: "release" } } });
  await app.waitFor("id:settings-about-page");
  expect(app.shows("id:about-row:version >> text:版本")).toBe(true);
  expect(app.shows("id:about-row:version >> text:2.4.1")).toBe(true);
  expect(app.shows("id:about-version")).toBe(true);
  expect(app.shows("id:about-row:build >> text:构建")).toBe(true);
  expect(app.shows("id:about-row:build >> text:87")).toBe(true);
  expect(app.shows("id:about-build")).toBe(true);
  expect(app.shows("text:检查更新")).toBe(false);
  expect(app.texts().join("\n")).not.toMatch(unwired);
});

test("关于 leaves out rows it has no value for", async () => {
  const app = await open("./testing/AboutTestApp.tsx", { platform: "macos", width: 1440, height: 900, host: { params: { info: "empty" } } });
  // With no row the page itself is an empty view, which is not "shown": the test root proves the app mounted.
  await app.waitFor("id:about-test-root");
  expect(app.shows("id:about-version")).toBe(false);
  expect(app.shows("id:about-build")).toBe(false);
  expect(app.shows("text:Bosun")).toBe(false);
});

test("关于 in settings reads this build's own facts", async () => {
  const app = await settings("about");
  await app.waitFor("id:settings-about-page");
  expect(app.shows("id:about-row:version >> text:版本")).toBe(true);
  expect(app.shows("id:about-row:version >> text:0.1.0")).toBe(true);
});
