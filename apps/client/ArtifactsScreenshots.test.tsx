// Real-window macOS E2E WebView smoke test & light/dark Desktop (1440x900) + Mobile (390x844)
// screenshot capture into apps/client/screenshots/artifacts/ (gitignored — attach to PR comment, never commit).
// Run with: nsh test ArtifactsScreenshots.test.tsx --target macos
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const shot = async (app: App, name: string) => {
  await app.wait(600);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) {
    await app.screenshot(`screenshots/artifacts/${name}.png`);
  }
};

for (const theme of ["light", "dark"] as const) {
  test(`desktop Artifacts timeline, real HTML WebView + bosun.reply, site tar, markdown, and delete dialog (${theme})`, async () => {
    const app = await open("./testing/ArtifactsLiveApp.tsx", {
      platform: "macos",
      width: 1440,
      height: 900,
      colorScheme: theme,
      host: { params: { mode: "desktop", autoreply: theme === "light" ? "1" : "0" } },
    });

    await app.waitFor("id:artifact-card:art_dashboard");
    await app.waitFor("id:artifact-card:art_site");
    await app.waitFor("id:artifact-card:art_notes");
    await app.waitFor("id:artifact-card-deleted:art_removed");

    // 1. Open interactive HTML artifact in real <WebView incognito> backed by native bosun/artifact-host
    await app.press("id:artifact-card:art_dashboard");
    await app.waitFor("id:artifact-webview");
    if (theme === "light") {
      // Auto-reply script inside the sandboxed HTML iframe calls window.bosun.reply -> host status bar confirms delivery!
      await app.waitFor("id:artifact-reply-status", { timeout: 8000 });
      await app.waitFor("text:回复已送达会话", { timeout: 8000 });
    }
    await shot(app, `desktop-${theme}-html-webview`);

    // 2. Open multi-file .tar site artifact (zero-extraction streaming)
    await app.press("id:artifact-card:art_site");
    await app.waitFor("id:artifact-webview");
    await shot(app, `desktop-${theme}-site-tar`);

    // 3. Open native Markdown artifact + toggle source
    await app.press("id:artifact-card:art_notes");
    await app.waitFor("id:artifact-markdown");
    await shot(app, `desktop-${theme}-markdown`);

    if (theme === "light") {
      await app.press("id:artifact-toggle-source");
      await app.waitFor("id:artifact-source");
      await shot(app, "desktop-light-source");

      // Open delete confirmation dialog
      await app.press("id:artifact-more");
      await app.waitFor("id:artifact-delete");
      await app.press("id:artifact-delete");
      await app.waitFor("id:artifact-delete-dialog");
      await shot(app, "desktop-light-delete-dialog");
      await app.press("id:artifact-delete-cancel");
      await app.waitFor("id:artifact-delete-dialog", { state: "gone" });
    }
    expect(app.shows("id:artifact-panel:art_notes")).toBe(true);
  });

  test(`mobile Artifacts timeline card and pushed ArtifactScreen (${theme})`, async () => {
    const app = await open("./testing/ArtifactsLiveApp.tsx", {
      width: 390,
      height: 844,
      colorScheme: theme,
      host: { params: { mode: "mobile" } },
    });

    await app.waitFor("id:thread:t-pay");
    await app.press("id:thread:t-pay");
    await app.waitFor("id:artifact-card:art_dashboard");
    await shot(app, `mobile-${theme}-timeline`);

    await app.press("id:artifact-card:art_dashboard");
    await app.waitFor("id:artifact-screen");
    await app.waitFor("id:artifact-webview");
    await shot(app, `mobile-${theme}-webview`);
  });
}
