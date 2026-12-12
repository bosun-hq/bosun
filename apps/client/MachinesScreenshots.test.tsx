// Run with --target macos under the shared /tmp/bosun-ui-appkit.lock.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

async function shot(app: App, name: string) {
  await app.wait(250);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/settings-${name}.png`);
}

test("machine and runtime pages in a native window", async () => {
  const app = await open("./testing/MachinesTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.waitFor("id:settings-workspace-cleanup");
  await shot(app, "machines-mac-mini");
  await app.press("id:settings-workspace-cleanup");
  await shot(app, "machines-mac-mini-cleanup-menu");
  await app.press("id:settings-workspace-cleanup:2h");
  await app.press("id:settings-machine:macbook");
  await app.waitFor("text:离线 · 最后通信2 小时前 · macOS");
  await shot(app, "machines-offline");
  await app.press("id:settings-nav:runtimes");
  await app.waitFor("id:settings-runtime:macbook:codex");
  await shot(app, "runtimes");
});
