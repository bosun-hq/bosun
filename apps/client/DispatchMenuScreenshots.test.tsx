// Native captures of the composer's 派给另一台机器 menu and the subtask card's offline line, light and dark. Synthetic fixtures only
// (testing/DispatchMenuApp.tsx). Writes screenshots/dispatch/*.png on a real window; headless it is a smoke test:
//   nsh test DispatchMenuScreenshots.test.tsx --target macos
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

async function shot(app: App, name: string) {
  await app.wait(250);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/dispatch/${name}.png`);
}

for (const scheme of ["light", "dark"] as const) {
  test(`the three steps and the written draft, ${scheme}`, async () => {
    const app = await open("./testing/DispatchMenuApp.tsx", { platform: "macos", width: 1100, height: 820, host: { params: { offline: "mbp" } } });
    await app.setColorScheme(scheme);
    await app.waitFor("id:composer");
    await app.type("id:composer", "/");
    await app.waitFor("id:composer-menu-cmd:dispatch");
    await shot(app, `${scheme}-0-commands`);
    await app.type("id:composer", "dis");
    await app.keyboard.press("enter");
    await app.waitFor("id:dispatch-machine:dev-vm");
    await shot(app, `${scheme}-1-machines`);
    await app.press("id:dispatch-machine:dev-vm");
    await app.waitFor("id:dispatch-runtime:codex");
    await shot(app, `${scheme}-2-runtimes`);
    await app.press("id:dispatch-runtime:codex");
    await app.waitFor("id:dispatch-project:prj_pay-core");
    await shot(app, `${scheme}-3-projects`);
    await app.press("id:dispatch-project:prj_pay-core");
    await app.waitFor("id:dispatch-menu", { state: "gone" });
    await shot(app, `${scheme}-4-draft`);
  });

  test(`a subtask card whose machine is offline, ${scheme}`, async () => {
    const app = await open("./testing/DispatchMenuApp.tsx", { platform: "macos", width: 1100, height: 820, host: { params: { offline: "dev-vm" } } });
    await app.setColorScheme(scheme);
    await app.waitFor("text:执行机离线 · 最后在线 8 分钟前");
    await shot(app, `${scheme}-5-card-offline`);
  });
}
