// Native captures of synthetic publish states. No requests reach here.now.
import { expect, open, test, type App } from "nsh/test";

const desktop = { platform: "macos" as const, width: 1280, height: 860 };

for (const scheme of ["light", "dark"] as const) {
  async function capture(app: App, state: string) {
    await app.wait(250);
    await app.screenshot(`screenshots/artifact-publish/${scheme}-${state}.png`);
  }

  async function dialog(params: Record<string, string> = {}) {
    const app = await open("./testing/ArtifactPublishApp.tsx", { ...desktop, host: { params } });
    await app.setColorScheme(scheme);
    await app.press("id:artifact-card:art_dashboard");
    await app.press("id:artifact-publish");
    await app.waitFor("id:publish-confirm");
    return app;
  }

  test(`confirmation, progress and address, ${scheme}`, async () => {
    const app = await dialog();
    await capture(app, "confirm");
    await app.keyboard.press("enter");
    await app.wait(200);
    expect(app.shows("text:/publishes=0/")).toBe(true);
    if (!app.shows("id:publish-confirm")) await app.press("id:artifact-publish");
    await app.press("id:publish-confirm");
    await app.waitFor("id:publish-progress");
    await capture(app, "progress");
    await app.press("id:publish-hide");
    await app.press("id:probe-finish");
    await app.press("id:artifact-publish");
    await app.waitFor("id:publish-url");
    await capture(app, "success");
  });

  test(`unknown create result, ${scheme}`, async () => {
    const app = await dialog({ fail: "create_unknown" });
    await app.press("id:publish-confirm");
    await app.waitFor("id:publish-error:create_unknown");
    await capture(app, "failure");
  });

  test(`settings, ${scheme}`, async () => {
    const app = await open("./testing/ArtifactPublishApp.tsx", { ...desktop, host: { params: { mode: "settings" } } });
    await app.setColorScheme(scheme);
    await app.waitFor("id:settings-publish-page");
    await capture(app, "settings");
  });
}
