// The row-level behaviour of the thread menu: pointer and keyboard paths, the delete dialog outliving the row that
// asked for it, pending and unconfirmed archive edits, and what an archive does not hide. Headless:
//   nsh test ThreadMenuRows.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}) => {
  const app = await open("./testing/ThreadMenuApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params } });
  await app.waitFor("id:thread:t-sign");
  return app;
};

const calls = (app: App) => app.texts().find(text => /^(archive|delete) /.test(text)) ?? "";
const openDeleteDialog = async (app: App) => {
  await app.hover("id:thread:t-sign");
  await app.press("id:thread-menu:t-sign");
  await app.press("id:thread-menu-delete:t-sign");
  await app.waitFor("id:thread-delete-dialog");
};

test("pressing a row's … opens its menu and does not select the thread", async () => {
  const app = await start();
  // The demo opens t-pay; t-sign is another thread and must stay unselected.
  await app.waitFor("id:thread-header-menu:t-pay");
  await app.hover("id:thread:t-sign");
  await app.press("id:thread-menu:t-sign");
  await app.waitFor("id:thread-menu-archive:t-sign");
  expect(app.shows("id:thread-header-menu:t-pay")).toBe(true);
  expect(app.shows("id:thread-header-menu:t-sign")).toBe(false);
});

test("the row's … is not lost when the pointer leaves: the menu stays and stays usable", async () => {
  const app = await start();
  await app.hover("id:thread:t-sign");
  await app.press("id:thread-menu:t-sign");
  await app.hover("id:topbar");
  expect(app.shows("id:thread-menu-archive:t-sign")).toBe(true);
  await app.press("id:thread-menu-archive:t-sign");
  await app.waitFor("text:archive t-sign true");
});

test("the delete dialog belongs to the window: it stays when the pointer leaves the row that opened it", async () => {
  const app = await start({ delete: "deleted" });
  await openDeleteDialog(app);
  // Pointer leave of the row, of the menu and over another row and the top bar.
  await app.hover("id:thread:t-berth");
  await app.hover("id:topbar");
  await app.hover("id:thread:t-sign");
  await app.hover("id:thread:t-pay");
  expect(app.shows("id:thread-delete-dialog")).toBe(true);
  expect(app.shows("id:thread-delete-confirm")).toBe(true);
  await app.press("id:thread-delete-confirm");
  await app.waitFor("text:delete t-sign");
  await app.waitUntil(() => !app.shows("id:thread-delete-dialog"));
});

test("the delete dialog stays while keyboard focus moves into it and around it, and Escape closes it without deleting", async () => {
  const app = await start({ delete: "deleted" });
  await openDeleteDialog(app);
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("shift+tab");
  expect(app.shows("id:thread-delete-dialog")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:thread-delete-dialog"));
  expect(calls(app)).toBe("");
  expect(app.shows("id:thread:t-sign")).toBe(true);
});

test("the delete dialog opened from the top bar is the same dialog and survives the menu closing", async () => {
  const app = await start({ delete: "busy-once" });
  await app.waitFor("id:thread-header-menu:t-pay");
  await app.press("id:thread-header-menu:t-pay");
  await app.press("id:thread-header-menu-delete:t-pay");
  await app.waitFor("id:thread-delete-dialog");
  expect(app.texts()).toContain("永久删除“支付回调偶发 500”？");
  await app.hover("id:thread:t-sign");
  expect(app.shows("id:thread-delete-dialog")).toBe(true);
});

test("a queued archive says 正在归档… on the row and in the menu until the relay returns it, and is not queued twice", async () => {
  const app = await start({ echo: "0" });
  await app.hover("id:thread:t-sign");
  await app.press("id:thread-menu:t-sign");
  await app.press("id:thread-menu-archive:t-sign");
  await app.waitFor("text:archive t-sign true");
  expect(app.texts()).toContain("正在归档…");
  expect(app.shows("id:thread:t-sign")).toBe(true);
  await app.hover("id:thread:t-sign");
  await app.press("id:thread-menu:t-sign");
  expect(app.enabled("id:thread-menu-archive:t-sign")).toBe(false);
  expect(calls(app)).toBe("archive t-sign true");
});

test("an edit the relay never confirms is reported, not left pending: the row says 未同步 and the menu says why", async () => {
  const app = await start({ unknown: "1" });
  await app.hover("id:thread:t-sign");
  await app.press("id:thread-menu:t-sign");
  await app.press("id:thread-menu-archive:t-sign");
  await app.waitFor("text:archive t-sign true");
  await app.wait(100);
  await app.waitFor("text:未同步");
  expect(app.texts()).not.toContain("正在归档…");
  expect(app.shows("id:thread:t-sign")).toBe(true);
  await app.hover("id:thread:t-sign");
  await app.press("id:thread-menu:t-sign");
  expect(app.texts()).toContain("不确定修改有没有送达，请再试一次。");
  // The edit may be tried again.
  expect(app.enabled("id:thread-menu-archive:t-sign")).toBe(true);
});

test("archiving a thread that waits for the person keeps it in 等你处理: the tree is tidied, the request is not hidden", async () => {
  const app = await start();
  await app.waitFor("id:attention:t-sign");
  await app.hover("id:thread:t-sign");
  await app.press("id:thread-menu:t-sign");
  await app.press("id:thread-menu-archive:t-sign");
  await app.waitFor("id:archived-toggle");
  expect(app.shows("id:thread:t-sign")).toBe(false);
  expect(app.shows("id:attention:t-sign")).toBe(true);
});
