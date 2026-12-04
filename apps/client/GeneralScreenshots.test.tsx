// Run with --target macos under the shared /tmp/bosun-ui-appkit.lock. 通用, 外观, 通知与锁屏 and 关于 have no board;
// compare them with Desktop-Settings-Chat.png for section titles, row height, dividers and control sizes.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

async function shot(app: App, name: string) {
  await app.wait(250);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/settings-${name}.png`);
}

test("general settings pages in a native window", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { page: "general" } } });
  await app.waitFor("id:settings-general-page");
  await shot(app, "general");
  await app.press("id:settings-nav:appearance");
  await app.waitFor("id:settings-appearance-page");
  await shot(app, "appearance");
  await app.press("id:appearance-mode");
  await app.waitFor("id:appearance-mode:dark");
  await shot(app, "appearance-menu");
  await app.press("id:appearance-mode:dark");
  await app.press("id:settings-nav:notifications");
  await app.waitFor("id:notification-settings");
  await shot(app, "notifications");
  await app.press("id:settings-nav:about");
  await app.waitFor("id:settings-about-page");
  await shot(app, "about");
});
