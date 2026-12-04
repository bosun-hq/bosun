// Headless NSH UI tests for Desktop & Mobile Artifacts (Issue #997).
import { expect, open, test } from "nsh/test";

test("timeline renders active and deleted ArtifactCards with zero WebViews, and DetailsPanel lists active artifacts", async () => {
  const app = await open("./testing/ArtifactsApp.tsx", { platform: "macos", width: 1280, height: 800 });
  await app.waitFor("id:artifact-card:art_dashboard");
  await app.waitFor("id:artifact-card:art_site");
  await app.waitFor("id:artifact-card:art_notes");
  await app.waitFor("id:artifact-card-deleted:art_removed");
  await app.waitFor("id:user-via-artifact:art_dashboard");

  // Never mount WebView inside the timeline before opening a panel
  expect(app.count("id:artifact-webview")).toBe(0);

  // DetailsPanel shows active artifacts only (excludes deleted)
  await app.waitFor("id:details-artifacts");
  expect(app.shows("id:details-artifact:art_dashboard")).toBe(true);
  expect(app.shows("id:details-artifact:art_site")).toBe(true);
  expect(app.shows("id:details-artifact:art_notes")).toBe(true);
  expect(app.shows("id:details-artifact:art_removed")).toBe(false);
});

test("opening HTML artifact starts loopback host, relays bosun.reply, surfaces LRU notice, blocks external navigation, and stops host on delete", async () => {
  const app = await open("./testing/ArtifactsApp.tsx", { platform: "macos", width: 1280, height: 800 });
  await app.waitFor("id:artifact-card:art_dashboard");
  await app.press("id:artifact-card:art_dashboard");

  await app.waitFor("id:artifact-webview");
  await app.waitFor("text:incognito=true");
  await app.waitFor("text:starts=1 stops=0 navStops=0 replies=0 deletes=0 seeds=0");

  // bosun.reply round-trip updates status strip and sends replyResult back to WebView
  await app.press("id:probe-reply");
  await app.waitFor("id:artifact-reply-status");
  await app.waitFor("text:回复已送达会话");
  await app.waitFor("text:starts=1 stops=0 navStops=0 replies=1 deletes=0 seeds=0");

  // Regression C1: appending a live message to the thread timeline must NOT reload WebView or wipe replyStatus
  await app.press("id:probe-timeline-msg");
  await app.waitFor("text:starts=1 stops=0 navStops=0 replies=1 deletes=0 seeds=0");
  expect(app.shows("id:artifact-reply-status")).toBe(true);
  expect(app.shows("id:artifact-webview")).toBe(true);

  // Storage write updates live storage seed and triggers LRU eviction warning strip
  await app.press("id:probe-storage");
  await app.waitFor("id:artifact-storage-notice");
  await app.waitFor("text:starts=1 stops=0 navStops=0 replies=1 deletes=0 seeds=1");

  // Regression H15: toggling HTML source view off/on refreshes storage seed without restarting host
  await app.press("id:artifact-toggle-source");
  await app.waitFor("id:artifact-source");
  await app.press("id:artifact-toggle-source");
  await app.waitFor("id:artifact-webview");
  await app.waitFor("text:starts=1 stops=0 navStops=0 replies=1 deletes=0 seeds=2");

  // External navigation attempt stops WebView and displays nav blocked banner; about:blank must NOT clear it (H17)
  await app.press("id:probe-nav-away");
  await app.waitFor("id:artifact-nav-blocked");
  await app.press("id:probe-load-blank");
  expect(app.shows("id:artifact-nav-blocked")).toBe(true);
  await app.waitFor("text:starts=1 stops=0 navStops=1 replies=1 deletes=0 seeds=2");

  // Delete confirmation dialog cancels cleanly, then confirms, deletes, stops host, and closes tab
  await app.press("id:artifact-more");
  await app.waitFor("id:artifact-delete");
  await app.press("id:artifact-delete");
  await app.waitFor("id:artifact-delete-dialog");
  await app.press("id:artifact-delete-cancel");
  await app.waitFor("id:artifact-delete-dialog", { state: "gone" });
  expect(app.shows("id:artifact-webview")).toBe(true);

  await app.press("id:artifact-more");
  await app.waitFor("id:artifact-delete");
  await app.press("id:artifact-delete");
  await app.waitFor("id:artifact-delete-dialog");
  await app.press("id:artifact-delete-confirm");
  await app.waitFor("id:artifact-webview", { state: "gone" });
  await app.waitFor("text:starts=1 stops=1 navStops=1 replies=1 deletes=1 seeds=2");
});

test("WebView crash error stops the loopback host immediately and shows retryable error state (H17)", async () => {
  const app = await open("./testing/ArtifactsApp.tsx", { platform: "macos", width: 1280, height: 800 });
  await app.waitFor("id:artifact-card:art_dashboard");
  await app.press("id:artifact-card:art_dashboard");
  await app.waitFor("id:artifact-webview");
  await app.waitFor("text:starts=1 stops=0 navStops=0 replies=0 deletes=0 seeds=0");

  await app.press("id:probe-webview-crash");
  await app.waitFor("id:artifact-error");
  await app.waitFor("id:artifact-retry");
  await app.waitFor("text:starts=1 stops=1 navStops=0 replies=0 deletes=0 seeds=0");
});

test("Markdown artifact renders natively and toggles between preview and source; failed loads offer retry", async () => {
  const app = await open("./testing/ArtifactsApp.tsx", {
    platform: "macos",
    width: 1280,
    height: 800,
    host: { params: { fail: "1" } },
  });
  await app.waitFor("id:details-artifact:art_notes");
  await app.press("id:details-artifact:art_notes");
  await app.waitFor("id:artifact-error");
  await app.waitFor("id:artifact-retry");

  // Clear failure and retry
  await app.press("id:toggle-fail");
  await app.press("id:artifact-retry");
  await app.waitFor("id:artifact-markdown");
  expect(app.count("id:artifact-webview")).toBe(0);

  // Toggle to source view and back
  await app.press("id:artifact-toggle-source");
  await app.waitFor("id:artifact-source");
  await app.press("id:artifact-toggle-source");
  await app.waitFor("id:artifact-markdown");
});

test("iPhone MobileShell renders MobileArtifactCard and pushes ArtifactScreen on tap", async () => {
  const app = await open("./testing/ArtifactsApp.tsx", {
    platform: "ios",
    width: 390,
    height: 844,
    safeArea: { top: 47, right: 0, bottom: 34, left: 0 },
    host: { params: { mode: "mobile" } },
  });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:artifact-card:art_notes");
  await app.press("id:artifact-card:art_notes");
  await app.waitFor("id:artifact-screen");
  await app.waitFor("id:artifact-markdown");
});
