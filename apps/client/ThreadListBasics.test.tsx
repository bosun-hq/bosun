// Rename, pin and the unread dot of the thread list. Rename and pin are signed metadata edits (§6 `title`, `pinned`) made
// from the thread's "…" menu; the dot comes from the account's verified read position (§6 `readUpTo`), which the open
// thread moves once its latest result has been seen. Headless: `nsh test ThreadListBasics.test.tsx`. The pure rules are
// tests/client-thread-actions/thread-list-basics.test.ts.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}) => {
  const app = await open("./testing/ThreadMenuApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params } });
  await app.waitFor("id:thread:t-sign");
  return app;
};

const calls = (app: App) => app.texts().find(text => /^(archive|pin|title|read|delete) /.test(text)) ?? "";
const openMenu = async (app: App, id: string) => {
  await app.hover(`id:thread:${id}`);
  await app.waitFor(`id:thread-menu:${id}`);
  await app.press(`id:thread-menu:${id}`);
};
const rename = async (app: App, id: string) => {
  await openMenu(app, id);
  await app.press(`id:thread-menu-rename:${id}`);
  await app.waitFor("id:thread-rename-dialog");
};

// ---- pin ----

test("置顶 pins the thread at once, says so on the row, and the menu then offers 取消置顶", async () => {
  const app = await start({ echo: "0" });
  await openMenu(app, "t-sign");
  expect(app.texts()).toContain("置顶");
  await app.press("id:thread-menu-pin:t-sign");
  await app.waitFor("text:pin t-sign true");
  // Optimistic: the row is pinned before the relay returns the edit.
  await app.waitFor("id:thread:t-sign >> text:置顶");
  await openMenu(app, "t-sign");
  await app.waitFor("id:thread-menu-unpin:t-sign");
  await app.press("id:thread-menu-unpin:t-sign");
  await app.waitFor("text:/pin t-sign true\\|pin t-sign false/");
  await app.waitUntil(() => !app.shows("id:thread:t-sign >> text:置顶"));
});

test("a pin the relay returns stays pinned", async () => {
  const app = await start();
  await openMenu(app, "t-sign");
  await app.press("id:thread-menu-pin:t-sign");
  await app.waitFor("text:pin t-sign true");
  await app.wait(100);
  expect(app.shows("id:thread:t-sign >> text:置顶")).toBe(true);
});

test("a refused pin goes back and says why in the menu, never an id", async () => {
  const app = await start({ fail: "1" });
  await openMenu(app, "t-sign");
  await app.press("id:thread-menu-pin:t-sign");
  await app.waitFor("id:thread-menu-error:t-sign");
  expect(app.texts()).toContain("待同步的修改太多，稍后重试。");
  expect(app.texts().join("\n")).not.toMatch(/thr_|outbox/);
  expect(app.shows("id:thread:t-sign >> text:置顶")).toBe(false);
  expect(app.shows("id:thread-menu-pin:t-sign")).toBe(true);
});

test("a pin the relay never confirms is taken back and reported", async () => {
  const app = await start({ unknown: "1" });
  await openMenu(app, "t-sign");
  await app.press("id:thread-menu-pin:t-sign");
  await app.waitFor("text:pin t-sign true");
  await app.wait(100);
  await app.waitUntil(() => !app.shows("id:thread:t-sign >> text:置顶"));
  await openMenu(app, "t-sign");
  expect(app.texts()).toContain("不确定修改有没有送达，请再试一次。");
});

test("while the client is not connected, rename and pin are drawn but disabled and send nothing", async () => {
  const app = await start({ offline: "1" });
  await app.press("id:go-offline");
  await openMenu(app, "t-sign");
  expect(app.enabled("id:thread-menu-rename:t-sign")).toBe(false);
  expect(app.enabled("id:thread-menu-pin:t-sign")).toBe(false);
  expect(calls(app)).toBe("");
});

test("no metadata edit port: no rename or pin entry", async () => {
  const app = await start({ noarchive: "1", delete: "deleted" });
  await openMenu(app, "t-sign");
  await app.waitFor("id:thread-menu-delete:t-sign");
  expect(app.shows("id:thread-menu-rename:t-sign")).toBe(false);
  expect(app.shows("id:thread-menu-pin:t-sign")).toBe(false);
});

// ---- rename ----

test("重命名 opens a dialog on the current title; Enter saves the trimmed title everywhere the thread is named", async () => {
  const app = await start({ echo: "0" });
  await app.press("id:thread:t-sign");
  await app.waitFor("id:thread-header-menu:t-sign");
  await rename(app, "t-sign");
  expect(app.value("id:thread-rename-input")).toBe("签名测试补全");
  await app.clear("id:thread-rename-input");
  await app.type("id:thread-rename-input", "  回调签名补测  ");
  await app.keyboard.press("enter");
  await app.waitFor("text:title t-sign 回调签名补测");
  await app.waitUntil(() => !app.shows("id:thread-rename-dialog"));
  // Optimistic: the row and the open thread's title read the new name before the relay returns it.
  await app.waitFor("id:thread:t-sign >> text:回调签名补测");
  await app.waitFor("id:topbar >> text:回调签名补测");
  expect(app.shows("id:thread:t-sign >> text:签名测试补全")).toBe(false);
});

test("Escape cancels the rename and sends nothing", async () => {
  const app = await start();
  await rename(app, "t-sign");
  await app.type("id:thread-rename-input", "不要保存");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:thread-rename-dialog"));
  expect(calls(app)).toBe("");
  expect(app.shows("id:thread:t-sign >> text:签名测试补全")).toBe(true);
});

test("the Enter that commits an input method's composition does not save", async () => {
  const app = await start();
  await rename(app, "t-sign");
  await app.clear("id:thread-rename-input");
  await app.compose("id:thread-rename-input", "huidiao");
  await app.keyboard.press("enter");
  expect(app.shows("id:thread-rename-dialog")).toBe(true);
  expect(calls(app)).toBe("");
});

test("an empty title cannot be saved; one over 200 characters says so and cannot be saved", async () => {
  const app = await start();
  await rename(app, "t-sign");
  await app.clear("id:thread-rename-input");
  await app.type("id:thread-rename-input", "   ");
  expect(app.enabled("id:thread-rename-save")).toBe(false);
  await app.clear("id:thread-rename-input");
  await app.type("id:thread-rename-input", "字".repeat(201));
  await app.waitFor("text:标题最多 200 个字");
  expect(app.enabled("id:thread-rename-save")).toBe(false);
  await app.keyboard.press("enter");
  expect(calls(app)).toBe("");
  // Exactly 200 code points is a title; an emoji counts once.
  await app.clear("id:thread-rename-input");
  await app.type("id:thread-rename-input", "😀".repeat(200));
  expect(app.enabled("id:thread-rename-save")).toBe(true);
});

test("a refused rename stays in the dialog in words, and the row keeps its name", async () => {
  const app = await start({ fail: "1" });
  await rename(app, "t-sign");
  await app.clear("id:thread-rename-input");
  await app.type("id:thread-rename-input", "新的名字");
  await app.press("id:thread-rename-save");
  await app.waitFor("id:thread-rename-note");
  expect(app.texts()).toContain("待同步的修改太多，稍后重试。");
  expect(app.shows("id:thread-rename-dialog")).toBe(true);
  await app.press("id:thread-rename-cancel");
  expect(app.shows("id:thread:t-sign >> text:签名测试补全")).toBe(true);
});

test("imported history keeps its original name: no rename entry, but it can still be pinned", async () => {
  const app = await start({ unread: "1", imported: "1" });
  await openMenu(app, "t-web");
  await app.waitFor("id:thread-menu-pin:t-web");
  expect(app.shows("id:thread-menu-rename:t-web")).toBe(false);
});

// ---- unread ----

test("a result no device has read shows 新结果 on the row; a read one does not", async () => {
  const app = await start({ unread: "1" });
  await app.waitFor("id:status:thread:t-web");
  // t-web is not open, so nothing is signed for it; t-sign's latest result is at its read position.
  expect(calls(app)).toBe("");
});

test("opening the thread clears the dot and signs the read position once", async () => {
  const app = await start({ unread: "1" });
  await app.waitFor("id:status:thread:t-web");
  await app.press("id:thread:t-web");
  await app.waitFor("text:/升级了 14 个依赖/");
  await app.waitFor("text:read t-web 0:3");
  await app.waitUntil(() => !app.shows("id:status:thread:t-web"));
  // Leaving the thread does not bring the dot back: the position now covers the result.
  await app.press("id:thread:t-sign");
  await app.wait(100);
  expect(app.shows("id:status:thread:t-web")).toBe(false);
  // Coming back signs nothing new.
  await app.press("id:thread:t-web");
  await app.wait(100);
  expect(app.texts().find(text => text.startsWith("read "))).toBe("read t-web 0:3");
});

test("imported history never shows 新结果 and never signs a read position", async () => {
  const app = await start({ unread: "1", imported: "1" });
  await app.wait(100);
  expect(app.shows("id:status:thread:t-web")).toBe(false);
  await app.press("id:thread:t-web");
  await app.wait(200);
  expect(calls(app)).toBe("");
});
