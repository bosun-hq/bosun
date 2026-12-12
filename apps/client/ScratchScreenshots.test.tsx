// Native captures of Settings → 机器 → 临时目录 (#586). No board shows this view, so there is no board pair. Run from apps/client with --target macos under the shared
// /tmp/bosun-ui-appkit.lock. Synthetic fixtures only (testing/ScratchSettingsApp.tsx):
//   nsh test ScratchScreenshots.test.tsx --target macos
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

async function shot(app: App, name: string) {
  await app.wait(250);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/586-scratch-settings/${name}.png`);
}

const start = (params: Record<string, string> = {}) =>
  open("./testing/ScratchSettingsApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { quiet: "1", ...params } } });

test("the list, the row menus and the confirmation in a native window", async () => {
  const app = await start({ outcomes: "unknown,removed" });
  await app.waitFor("id:scratch-row:t-pay");
  await shot(app, "list");
  await app.press("id:scratch-menu:t-pay");
  await app.waitFor("id:scratch-remove:t-pay");
  await shot(app, "menu-idle");
  await app.press("id:scratch-remove:t-pay");
  await app.waitFor("id:scratch-remove-dialog");
  await shot(app, "confirm");
  await app.press("id:scratch-remove-confirm");
  await app.waitFor("id:scratch-remove-error");
  await shot(app, "confirm-uncertain");
  await app.press("id:scratch-remove-cancel");
  await app.waitFor("id:scratch-remove-dialog", { state: "gone", timeout: 250 });
  await app.press("id:scratch-menu:t-release");
  await app.waitFor("id:scratch-remove:t-release");
  await shot(app, "menu-busy");
});

test("the longest refusal text fits the dialog", async () => {
  const app = await start({ outcomes: "invalid" });
  await app.waitFor("id:scratch-row:t-pay");
  await app.press("id:scratch-menu:t-pay");
  await app.press("id:scratch-remove:t-pay");
  await app.press("id:scratch-remove-confirm");
  await app.waitFor("id:scratch-remove-error");
  await shot(app, "confirm-invalid");
});

test("an empty list and a machine without the capability", async () => {
  const empty = await start({ empty: "1" });
  await empty.waitFor("id:scratch-empty");
  await shot(empty, "empty");
  const plain = await start({ machine: "dev-vm" });
  await plain.waitFor("id:settings-projects-page");
  await plain.wait(300);
  await shot(plain, "unsupported-machine");
});
