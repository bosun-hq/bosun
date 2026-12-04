import { expect, open, test } from "nsh/test";

test("completed command output and a message selection create scoped composer chips", async () => {
  const app = await open("./testing/TimelineReferencesApp.tsx", { platform: "macos", width: 1200, height: 800, clock: {} });
  await app.waitFor("id:terminal-output:itm_output");
  await app.press("id:terminal-output:itm_output");
  await app.waitFor("id:preview-line:2");
  expect(app.shows("id:preview-line:3")).toBe(false);
  await app.press("id:preview-line:2");
  await app.press("id:quote-lines");
  await app.waitFor("id:composer-chips >> text:终端输出 L2");
  await app.press("id:close-reference-preview");
  await app.press("Select fixture message text");
  await app.press("id:quote-text:msg_fixture");
  await app.waitFor("id:composer-chips >> text:quoted");
});

test("nonempty whitespace can be quoted with a visible chip label", async () => {
  const app = await open("./testing/TimelineReferencesApp.tsx", { platform: "macos", width: 1200, height: 800, clock: {} });
  await app.waitFor("id:terminal-output:itm_output");
  await app.press("Select whitespace");
  await app.press("id:quote-text:msg_fixture");
  await app.waitFor("id:composer-chips >> text:消息选区");
});

test("disconnect closes the scoped output preview and removes capture affordances", async () => {
  const app = await open("./testing/TimelineReferencesApp.tsx", { platform: "macos", width: 1200, height: 800, clock: {} });
  await app.waitFor("id:terminal-output:itm_output");
  await app.press("id:terminal-output:itm_output");
  await app.waitFor("id:preview-line:2");
  await app.press("id:preview-line:2");
  await app.press("Disconnect fixture");
  await app.waitFor("id:reference-preview", { state: "gone" });
  expect(app.shows("id:terminal-output:itm_output")).toBe(false);
  expect(app.shows("id:composer-chips")).toBe(false);
});

test("rendered formatting cannot bind to an unrelated matching source span", async () => {
  const app = await open("./testing/TimelineReferencesApp.tsx", { platform: "macos", width: 1200, height: 800, clock: {} });
  await app.waitFor("id:terminal-output:itm_output");
  await app.press("Select formatted text");
  await app.press("id:quote-text:msg_formatted");
  await app.waitFor("id:select-message-source");
  expect(app.shows("id:composer-chips")).toBe(false);
  await app.press("Select raw text");
  await app.press("id:quote-message-source");
  await app.waitFor("id:composer-chips >> text:selec");
});
