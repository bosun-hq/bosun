// Run with --target macos under the shared /tmp/bosun-ui-appkit.lock.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

async function shot(app: App, name: string) {
  await app.wait(250);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/settings-${name}.png`);
}

test("settings board states in a native window", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { removal: "1" } } });
  await app.waitFor("id:settings-nav:machines");
  await shot(app, "chat");
  await app.setViewport(1440, 500);
  await app.scroll("id:chat-settings-scroll", 2000);
  await shot(app, "chat-bottom");
  await app.scroll("id:chat-settings-scroll", -2000);
  await app.setViewport(1440, 1000);
  await app.press("id:settings-nav:machines");
  await app.press("id:settings-machine:mac-mini");
  await app.waitFor("id:settings-machine-page");
  await shot(app, "machine");
  await app.setViewport(1440, 500);
  await app.scroll("id:chat-settings-scroll", 2000);
  await shot(app, "machine-bottom");
  await app.scroll("id:chat-settings-scroll", -2000);
  await app.setViewport(1440, 1000);
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-account-page");
  await shot(app, "account");
  await app.press("id:settings-device-menu:demo-linux");
  await app.waitFor("id:settings-device-remove:demo-linux");
  await shot(app, "account-menu");
  await app.press("id:settings-device-remove:demo-linux");
  await app.waitFor("id:settings-remove-dialog");
  await shot(app, "account-remove");
  await app.press("id:settings-remove-cancel");
  await app.setViewport(1440, 500);
  await app.scroll("id:chat-settings-scroll", 2000);
  await shot(app, "account-bottom");
});
