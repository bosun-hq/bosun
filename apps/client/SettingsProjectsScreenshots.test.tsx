// Run with --target macos under the shared /tmp/bosun-ui-appkit.lock. Synthetic fixtures only.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

async function shot(app: App, name: string) {
  await app.wait(250);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/settings-${name}.png`);
}

const start = (params: Record<string, string>) =>
  open("./testing/SettingsProjectsApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params } });

test("projects and T3 import pages in a native window", async () => {
  const projects = await start({});
  await projects.waitFor("id:workspace-cleanup:mini");
  await shot(projects, "projects");
  await projects.press("id:workspace-clean:mini-menu");
  await projects.waitFor("id:workspace-clean:mini-completed");
  await shot(projects, "projects-menu");
  const empty = await start({ empty: "1" });
  await empty.waitFor("id:settings-add-project");
  await shot(empty, "projects-empty");
  const imported = await start({ page: "import" });
  await imported.waitFor("text:Fixture Mini");
  await shot(imported, "import");
});
