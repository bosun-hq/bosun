// Notification settings and in-app banners (BOS-408). Headless: `nsh test Notifications.test.tsx`.
// Headless runs have no system notification center (`permission()` is "unavailable", as in an
// unsigned `nsh run`), so notifications show as in-app banners.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (options: Parameters<typeof open>[1] = {}, entry = "./DemoApp.tsx"): Promise<App> => {
  const app = await open(entry, {
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: {
      "bosun/editor": { "editor.discover": null },
      "bosun/local-store": { "localStore.getSetting": null },
    },
    ...options,
  });
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  return app;
};

const text = (app: App) => app.texts().join("\n");
const saved = (app: App) => JSON.parse(app.storage()["bosun.notifications.v1"] ?? "null");

/** Approves pay-st1 in 支付回调偶发 500, then looks at another thread while it runs. */
const finishSubtaskElsewhere = async (app: App) => {
  await app.wait(2000);
  await app.press("id:approve:pay-st1");
  await app.waitFor("id:subtask:pay-st1 >> text:运行中");
  await app.press("id:thread:t-sync");
  await app.waitFor("text:修复回调签名并补测试");
  await app.wait(3000 + 1500);
};

test("settings: 通知中显示内容, mute this thread, saved on the device", async () => {
  const app = await start();
  await app.press("id:settings");
  await app.press("id:settings-nav:notifications");
  await app.waitFor("id:notification-settings");
  const t = text(app);
  for (const s of ["桌面通知", "通知中显示内容", "静音", "静音这个线程", "支付回调偶发 500"]) {
    expect(t).toContain(s);
  }
  expect(t).toContain("这个版本不能发系统通知（未签名的开发版），提醒显示在窗口里。");
  // The section heading does not repeat the row under it.
  expect(app.texts().filter(entry => entry === "桌面通知").length).toBe(1);
  // No secondary description under the content switch, no permission button where the system cannot ask,
  // and no lock-screen or Live Activity control (the notifier has no operation for them).
  expect(t).not.toContain("显示线程标题和机器");
  expect(app.shows("id:notify-permission")).toBe(false);
  expect(app.shows("id:notify-lockscreen")).toBe(false);
  expect(app.shows("id:notify-live-activity")).toBe(false);
  await app.press("id:notify-content");
  expect(saved(app)).toEqual({ enabled: true, showContent: false, muted: [] });
  await app.press("id:notify-mute-current");
  expect(saved(app).muted).toEqual(["t-pay"]);
  expect(app.shows("id:muted:t-pay >> text:支付回调偶发 500")).toBe(true);
  await app.press("id:unmute:t-pay");
  expect(app.shows("id:muted:t-pay")).toBe(false);
  expect(saved(app).muted).toEqual([]);
  await app.press("id:chat-settings-close");
  expect(app.shows("id:notification-settings")).toBe(false);
});

test("settings: the desktop switch is saved, and the content switch is inert while notifications are off", async () => {
  const app = await start();
  await app.press("id:settings");
  await app.press("id:settings-nav:notifications");
  await app.waitFor("id:notify-enabled");
  await app.press("id:notify-enabled");
  expect(saved(app)).toEqual({ enabled: false, showContent: true, muted: [] });
  // Inert while notifications are off: disabled, so nothing to press and nothing saved.
  expect(app.enabled("id:notify-content")).toBe(false);
  expect(saved(app).showContent).toBe(true);
  await app.press("id:notify-enabled");
  expect(saved(app).enabled).toBe(true);
  await app.press("id:notify-content");
  expect(saved(app).showContent).toBe(false);
});

test("settings: muted threads are listed as rows and can be unmuted", async () => {
  const app = await start({ storage: { "bosun.notifications.v1": JSON.stringify({ enabled: true, showContent: true, muted: ["t-pay"] }) } });
  await app.press("id:settings");
  await app.press("id:settings-nav:notifications");
  await app.waitFor("id:muted:t-pay");
  expect(app.shows("id:muted:t-pay >> text:支付回调偶发 500")).toBe(true);
  await app.press("id:unmute:t-pay");
  expect(saved(app).muted).toEqual([]);
  expect(app.shows("id:muted:t-pay")).toBe(false);
});

test("chat settings update the #54 device title field independently of notifications", async () => {
  for (const platform of ["macos", "linux"] as const) {
    let deviceChat: unknown = { windowTitle: "status", richInput: false };
    const app = await start({
      platform,
      host: { params: { mockDesktopHost: "1" } },
      storage: { "bosun.notifications.v1": JSON.stringify({ enabled: false, showContent: true, muted: [] }) },
      modules: {
        "bosun/editor": { "editor.discover": null },
        "bosun/local-store": {
          "localStore.getSetting": (account: unknown, key: string) => account === null && key === "chat.v1" ? deviceChat : null,
          "localStore.setSetting": (account: unknown, key: string, value: unknown) => {
            expect([account, key]).toEqual([null, "chat.v1"]);
            deviceChat = value;
          },
        },
      },
    }, "./DesktopHostTestApp.tsx");
    await app.press("id:settings");
    await app.press("id:settings-nav:notifications");
    if (platform === "linux") {
      expect(app.shows("text:桌面通知服务不可用，提醒显示在窗口里。")).toBe(true);
      expect(app.shows("text:重新检查桌面通知")).toBe(true);
    }
    await app.press("id:settings-nav:chat");
    await app.scroll("id:chat-settings-scroll", 700);
    await app.press("id:chat-setting:windowTitle");
    await app.waitUntil(() => (deviceChat as { windowTitle: string }).windowTitle === "thread");
    expect(deviceChat).toEqual({ windowTitle: "thread", richInput: false });
    expect(saved(app).enabled).toBe(false);
    await app.press("id:chat-setting:windowTitle");
    await app.waitUntil(() => (deviceChat as { windowTitle: string }).windowTitle === "status");
  }
});

test("a subtask finishing in another thread shows a banner that opens it", async () => {
  const app = await start();
  await finishSubtaskElsewhere(app);
  await app.waitFor("id:banner:thread:t-pay");
  expect(app.shows("id:banner:thread:t-pay >> text:支付回调偶发 500")).toBe(true);
  expect(text(app)).toContain("子任务完成：定位 SignatureMismatch 的根因，给出最小修复 diff，并跑签名相关测试");
  await app.press("id:banner-open:thread:t-pay");
  await app.waitFor("text:线上偶发 500，看下截图和日志，可能是回调签名那块。");
  expect(app.viewStyle("id:thread:t-pay")?.backgroundColor).toBe("#60200010"); // selected
  expect(app.shows("id:banner:thread:t-pay")).toBe(false);
  expect(app.shows("id:subtask:pay-st1 >> text:/^完成/")).toBe(true);
});

test("with content hidden the banner has only fixed wording; a muted thread shows none", async () => {
  const hidden = await start({ storage: { "bosun.notifications.v1": JSON.stringify({ enabled: true, showContent: false, muted: [] }) } });
  await finishSubtaskElsewhere(hidden);
  await hidden.waitFor("id:banner:thread:t-pay");
  expect(hidden.shows("id:banner:thread:t-pay >> text:Bosun")).toBe(true);
  expect(hidden.shows("id:banner:thread:t-pay >> text:1 个子任务已完成")).toBe(true);
  expect(hidden.shows("id:banner:thread:t-pay >> text:支付回调偶发 500")).toBe(false);
  // The banner's own mute: the thread goes quiet from now on.
  await hidden.press("id:banner-mute:thread:t-pay");
  expect(hidden.shows("id:banner:thread:t-pay")).toBe(false);
  expect(saved(hidden).muted).toEqual(["t-pay"]);

  const muted = await start({ storage: { "bosun.notifications.v1": JSON.stringify({ enabled: true, showContent: true, muted: ["t-pay"] }) } });
  await finishSubtaskElsewhere(muted);
  expect(muted.shows("id:banner:thread:t-pay")).toBe(false);
});

test("nothing for the thread on screen; turning notifications off", async () => {
  const app = await start();
  await app.wait(2000);
  await app.press("id:approve:pay-st1");
  await app.waitFor("id:subtask:pay-st1 >> text:/^完成/", { timeout: 10_000 });
  await app.wait(2000);
  expect(app.shows("id:banner:thread:t-pay")).toBe(false);

  const off = await start({ storage: { "bosun.notifications.v1": JSON.stringify({ enabled: false, showContent: true, muted: [] }) } });
  await finishSubtaskElsewhere(off);
  expect(off.shows("id:banner:thread:t-pay")).toBe(false);
});

test("a system URL opens an older timeline page and rejects malformed links", async () => {
  const app = await start();
  await app.openWithUrl("bosun://thread/t-long?item=h41?ignored");
  expect(app.shows("id:assistant:h41")).toBe(false);
  await app.openWithUrl("bosun://thread/t-long?item=h41");
  await app.waitFor("id:assistant:h41");
  expect(app.shows("id:jump-latest")).toBe(true);
});

test("a launch URL takes precedence over the default thread and the listener stays active", async () => {
  const app = await open("./DemoApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {}, urlScheme: "bosun://usage",
    modules: {
      "bosun/editor": { "editor.discover": null },
      "bosun/local-store": { "localStore.getSetting": null },
    },
  });
  await app.waitFor("id:usage-view");
  expect(app.shows("id:timeline")).toBe(false);
  await app.openWithUrl("bosun://thread/t-long?item=h41");
  await app.waitFor("id:assistant:h41");
});
