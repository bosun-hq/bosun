import { expect, open, test } from "nsh/test";

const start = async () => {
  const app = await open("./DemoApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: {
      "bosun/editor": { "editor.discover": null },
      "bosun/local-store": { "localStore.getSetting": null },
    },
  });
  await app.waitFor("id:timeline");
  // The details popover is closed until the toggle opens it (#603), so it does not cover the preview's close button.
  expect(app.shows("id:details-column")).toBe(false);
  return app;
};

test("quotes a file range and opens the sent reference's snapshot", async () => {
  const app = await start();
  await app.press("id:toggle-split");
  await app.press("id:launcher:files");
  await app.press("id:preview-source:callback-log");
  await app.waitFor("id:preview-line:1204");
  await app.press("id:preview-line:1205");
  await app.press("id:preview-line:1204");
  await app.press("id:quote-lines");
  await app.waitFor("id:composer-chips >> text:pay-callback.log L1204–1205");
  await app.press("id:close-reference-preview");
  await app.type("id:composer", "检查这些日志");
  await app.submit("id:composer");
  await app.waitFor("id:timeline >> text:pay-callback.log L1204–1205");
  await app.press("id:timeline >> text:pay-callback.log L1204–1205");
  await app.waitFor("id:preview-text");
  expect(app.texts().join("\n")).toContain("SignatureMismatch: HTTP 500\nrequest body contains UTF-8");
  expect(app.shows("id:preview-text >> text:POST /v2/callback")).toBe(false);
});

test("quotes a terminal line and an image attachment and previews them after sending", async () => {
  const app = await start();
  await app.press("id:toggle-terminal");
  await app.press("id:preview-source:terminal-output");
  await app.press("id:preview-line:4");
  await app.press("id:quote-lines");
  await app.waitFor("id:composer-chips >> text:测试输出 L4");
  await app.press("id:close-reference-preview");
  await app.scroll("id:timeline", -700);
  await app.press("id:attachment:callback-image");
  await app.waitFor("id:preview-image");
  await app.press("id:quote-image");
  await app.waitFor("id:composer-chips >> text:IMG_2231.png");
  await app.press("id:close-reference-preview");
  await app.press("id:send");
  await app.waitFor("id:timeline >> text:测试输出 L4");
  await app.press("id:timeline >> text:测试输出 L4");
  await app.waitFor("id:preview-text");
  expect(app.texts().join("\n")).toContain("2 passed");
  await app.press("id:close-reference-preview");
  await app.press("id:timeline >> text:IMG_2231.png");
  await app.waitFor("id:preview-image");
});

test("removes a composer reference without opening its preview", async () => {
  const app = await start();
  await app.press("id:toggle-terminal");
  await app.press("id:preview-source:terminal-output");
  await app.press("id:preview-line:4");
  await app.press("id:quote-lines");
  await app.waitFor("id:composer-chips >> text:测试输出 L4");
  await app.press("id:close-reference-preview");
  await app.press("label:移除引用");
  await app.waitFor("id:composer-chips", { state: "gone" });
  expect(app.shows("id:reference-preview")).toBe(false);
});

test("live preview controls stay hidden when navigating to read-only T3 history", async () => {
  const app = await start();
  await app.press("id:toggle-split");
  await app.press("id:launcher:files");
  await app.press("id:toggle-terminal");
  await app.waitFor("id:preview-source:callback-log");
  await app.waitFor("id:preview-source:terminal-output");
  await app.press("id:preview-source:terminal-output");
  await app.waitFor("id:quote-lines");
  // The imported history sits under the folded older threads of pay-gateway.
  await app.press("id:group-more:pay-gateway@mac-mini");
  await app.press("id:thread:t-imp-retry");
  await app.waitFor("id:imported-history");
  expect(app.shows("id:preview-source:readme")).toBe(false);
  expect(app.shows("id:preview-source:terminal-output")).toBe(false);
  expect(app.shows("id:reference-preview")).toBe(false);
  expect(app.shows("id:composer")).toBe(false);
});
