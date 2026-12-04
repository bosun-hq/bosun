import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// The right panel's PR tab is the desktop's: these tests run on the desktop window. The iPhone's PR page is MobileGitHub.test.tsx. The
// panel itself (states, 摘要, merge reasons) is PrPanel.test.tsx; this file covers the cards and links that open it and the squash
// confirmation.
// The details card is closed until the toggle opens it (#603, #690): open it before pressing a row in it.
const showDetails = async (app: App) => {
  if (!app.shows("id:details-column")) await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
};

const start = async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:pr-card:timeline:88");
  await app.waitFor("text:端到端加密");
  // The thread details (the second PR card) are a popover the toggle opens (#603).
  await app.press("id:toggle-details");
  await app.waitFor("id:pr-card:details:88");
  return app;
};

test("opens the same PR panel from the timeline and thread details", async () => {
  const app = await start();
  expect(app.shows("id:pr-card:timeline:88 >> text:检查通过 3/3")).toBe(true);
  await showDetails(app);
  expect(app.shows("id:pr-card:details:88 >> text:/检查通过 3\\/3/")).toBe(true);

  await app.press("id:pr-open:timeline:88");
  await app.waitFor("id:pr-header >> text:Fix callback signature on raw body");
  await app.press("id:pr-tab:code");
  await app.waitFor("id:pr-code:file:src/callback.ts");
  await app.press("id:pr-tab:summary");
  await app.waitFor("id:pr-summary");

  // The tab lives in the right panel; closing the panel brings the details card back.
  await app.press("id:split-hide");
  await showDetails(app);
  await app.press("id:pr-open:details:88");
  await app.waitFor("id:pr-header >> text:Fix callback signature on raw body");
  await app.press("id:thread:t-berth");
  await app.waitFor("text:跑 worker 集成测试");
  expect(app.shows("id:pr-tab")).toBe(false);
});

test("only an explicit squash confirmation updates the demo PR", async () => {
  const app = await start();
  app.onDialog(() => "取消");
  await app.press("id:pr-merge:timeline:88");
  expect(app.shows("id:pr-card:timeline:88 >> text:已合并")).toBe(false);

  await showDetails(app);
  await app.press("id:pr-open:details:88");
  await app.waitFor("id:pr-reviewer:callback-reviewer");
  let confirmation = "";
  app.onDialog((dialog) => {
    confirmation = dialog.title ?? "";
    return "Squash 合并";
  });
  await app.press("id:pr-merge:tab");
  await app.waitFor("id:pr-state >> text:已合并");
  expect(confirmation).toBe("确认 Squash 合并");
  expect(app.shows("id:pr-card:timeline:88 >> text:已合并")).toBe(true);
  await app.press("id:split-hide");
  await showDetails(app);
  expect(app.shows("id:pr-card:details:88 >> text:/已合并/")).toBe(true);
});

test("live squash confirmation displays the signed target and requires an explicit action", async () => {
  const app = await open("./testing/LivePullRequestDialogProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:pr-open:timeline:88");
  await app.press("id:pr-open:timeline:88");
  await app.waitFor("id:pr-checks-row");
  expect(app.enabled("id:pr-merge:tab")).toBe(true);
  app.onDialog(dialog => {
    expect(dialog.title).toBe("确认 Squash 合并");
    expect(dialog.message).toMatch(/^example\/pay-gateway #88 · [a-f0-9]{40}$/);
    return "取消";
  });
  await app.press("id:pr-merge:tab");
  expect(app.shows("id:pr-state >> text:已合并")).toBe(false);
  app.onDialog(() => "Squash 合并");
  await app.press("id:pr-merge:tab");
  await app.waitFor("id:pr-state >> text:已合并");
});

test("a live PR diff renders inertly and discards a reply after leaving its tab", async () => {
  // The probe's diff pages take 1.5 s, so the reply can arrive after the person has left the tab.
  const app = await open("./testing/LivePullRequestDialogProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:pr-open:timeline:88");
  await app.press("id:pr-open:timeline:88");
  await app.waitFor("id:pr-checks-row");
  await app.press("id:pr-tab:code");
  await app.waitFor("id:pr-code:diff-loading");
  await app.press("id:pr-tab:summary");
  await app.waitFor("id:pr-summary");
  await app.wait(2_100);
  expect(app.shows("id:pr-code")).toBe(false);
  expect(app.texts().join("\n")).not.toContain("[fixture](https://example.test/patch)");
  await app.press("id:pr-tab:code");
  await app.waitFor("id:pr-code:lines");
  // The patch is text: the Markdown link, the sign and the numbers are drawn as they are, and nothing opens.
  expect(app.texts().join("\n")).toContain("[fixture](https://example.test/patch)");
  expect(app.count("id:pr-link:https://example.test/patch")).toBe(0);
  expect(app.dialogs()).toHaveLength(0);
});

test("shows a hover preview over a Markdown PR link and opens its panel", async () => {
  const app = await start();
  const link = "id:pr-link:example/pay-gateway#88";
  await app.hover(link);
  await app.waitFor("id:pr-link-preview >> text:Fix callback signature on raw body");
  expect(app.shows("id:pr-tab")).toBe(false);
  await app.press(link);
  await app.waitFor("id:pr-tab >> text:Fix callback signature on raw body");
});
