// The "…" menu of a thread (sidebar row and top bar): archive and unarchive are signed edits that take effect when the
// relay returns them, archived threads wait in the sidebar's 已归档 section, and 删除线程 exists only for a source with
// the delete command. Headless: `nsh test ThreadMenu.test.tsx`. The pure rules are tests/client-thread-actions.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}) => {
  const app = await open("./testing/ThreadMenuApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params } });
  await app.waitFor("id:thread:t-sign");
  return app;
};

const calls = (app: App) => app.texts().find(text => /^(archive|delete) /.test(text)) ?? "";
const openMenu = async (app: App, id: string, prefix = "thread-menu") => {
  await app.hover(`id:${id}`);
  await app.waitFor(`id:${prefix}:${id.split(":")[1]}`);
  await app.press(`id:${prefix}:${id.split(":")[1]}`);
};

test("a row's menu archives the thread: it leaves the project and waits in 已归档", async () => {
  const app = await start();
  expect(app.shows("id:archived-toggle")).toBe(false);
  await openMenu(app, "thread:t-sign");
  expect(app.shows("id:thread-menu-delete:t-sign")).toBe(false);
  await app.press("id:thread-menu-archive:t-sign");
  await app.waitFor("text:archive t-sign true");
  await app.waitFor("id:archived-toggle");
  expect(app.shows("id:thread:t-sign")).toBe(false);
  expect(app.texts()).toContain("已归档 · 1");
  // Closed until opened: nothing leaks the thread's title into the section heading.
  expect(app.shows("id:archived:t-sign")).toBe(false);
  await app.press("id:archived-toggle");
  await app.waitFor("id:archived:t-sign");
});

test("an archived row's menu unarchives it and the section goes away", async () => {
  const app = await start();
  await openMenu(app, "thread:t-sign");
  await app.press("id:thread-menu-archive:t-sign");
  await app.waitFor("id:archived-toggle");
  await app.press("id:archived-toggle");
  await openMenu(app, "archived:t-sign", "archived-menu");
  expect(app.texts()).toContain("取消归档");
  expect(app.texts()).not.toContain("归档");
  await app.press("id:archived-menu-unarchive:t-sign");
  await app.waitFor("text:/archive t-sign false/");
  await app.waitFor("id:thread:t-sign");
  expect(app.shows("id:archived-toggle")).toBe(false);
});

test("the thread's top bar has the same menu, and the open thread stays open when archived", async () => {
  const app = await start();
  expect(app.shows("id:thread-header-menu:t-sign")).toBe(false);
  await app.press("id:thread:t-sign");
  await app.waitFor("id:thread-header-menu:t-sign");
  await app.press("id:thread-header-menu:t-sign");
  await app.press("id:thread-header-menu-archive:t-sign");
  await app.waitFor("text:archive t-sign true");
  await app.waitFor("id:archived-toggle");
  expect(app.shows("id:thread-title")).toBe(true);
  // The open thread is in 已归档, and that section is open for it without a press: the thread on screen is never hidden.
  await app.waitFor("id:archived:t-sign");
  await app.press("id:thread-header-menu:t-sign");
  expect(app.texts()).toContain("取消归档");
});

test("no archive or delete command means no menu: no dead control", async () => {
  const app = await start({ noarchive: "1" });
  await app.hover("id:thread:t-sign");
  expect(app.shows("id:thread-menu:t-sign")).toBe(false);
  await app.press("id:thread:t-sign");
  await app.waitFor("id:thread-title");
  expect(app.shows("id:thread-header-menu:t-sign")).toBe(false);
});

test("a refused edit stays in the open menu in words, and the thread does not move", async () => {
  const app = await start({ fail: "1" });
  await openMenu(app, "thread:t-sign");
  await app.press("id:thread-menu-archive:t-sign");
  await app.waitFor("id:thread-menu-error:t-sign");
  expect(app.texts()).toContain("待同步的修改太多，稍后重试。");
  expect(app.texts().join("\n")).not.toMatch(/thr_|outbox/);
  expect(app.shows("id:thread:t-sign")).toBe(true);
  expect(app.shows("id:archived-toggle")).toBe(false);
});

test("the thread moves only when the relay returns the signed edit", async () => {
  const app = await start({ echo: "0" });
  await openMenu(app, "thread:t-sign");
  await app.press("id:thread-menu-archive:t-sign");
  await app.waitFor("text:archive t-sign true");
  expect(app.shows("id:thread:t-sign")).toBe(true);
  expect(app.shows("id:archived-toggle")).toBe(false);
});

test("while the client is not connected the archive entry is disabled and sends nothing", async () => {
  const app = await start({ offline: "1" });
  await app.press("id:go-offline");
  await openMenu(app, "thread:t-sign");
  expect(app.enabled("id:thread-menu-archive:t-sign")).toBe(false);
  expect(calls(app)).toBe("");
  expect(app.shows("id:thread:t-sign")).toBe(true);
});

test("delete exists only with the command, asks first and says it is permanent", async () => {
  const app = await start({ delete: "deleted" });
  await openMenu(app, "thread:t-sign");
  expect(app.texts()).toContain("归档");
  await app.press("id:thread-menu-delete:t-sign");
  await app.waitFor("id:thread-delete-dialog");
  const text = app.texts().join("\n");
  expect(text).toContain("永久删除“签名测试补全”？");
  expect(text).toContain("这会永久删除这个线程和它的全部聊天记录，所有设备上都会移除，无法恢复");
  expect(text).toContain("已复制到其他线程、下载到本地或备份里的内容不会随之删除");
  expect(text).toContain("这台机器上的子任务线程会一并删除");
  expect(text).toContain("项目文件夹、独立工作区和里面的文件都不会被删除");
  // Cancel sends nothing.
  await app.press("id:thread-delete-cancel");
  expect(calls(app)).toBe("");
  await openMenu(app, "thread:t-sign");
  await app.press("id:thread-menu-delete:t-sign");
  await app.press("id:thread-delete-confirm");
  await app.waitFor("text:delete t-sign");
  await app.waitUntil(() => !app.shows("id:thread-delete-dialog"));
  expect(app.shows("id:thread:t-sign")).toBe(false);
  expect(app.shows("id:archived-toggle")).toBe(false);
});

test("a busy thread says so and can be deleted again; an unknown outcome is uncertain and may be confirmed again", async () => {
  const app = await start({ delete: "busy-once" });
  await openMenu(app, "thread:t-sign");
  await app.press("id:thread-menu-delete:t-sign");
  await app.press("id:thread-delete-confirm");
  await app.waitFor("id:thread-delete-error");
  expect(app.texts()).toContain("线程或它的子任务还有运行中、等你处理或排队的事，包括打开着的终端和预览。什么都没有删除，结束后再删除。");
  expect(app.shows("id:thread:t-sign")).toBe(true);
  expect(app.texts()).toContain("重试删除");
  await app.press("id:thread-delete-confirm");
  await app.waitFor("text:/delete t-sign\\|delete t-sign/");

  const unknown = await start({ delete: "unknown" });
  await openMenu(unknown, "thread:t-sign");
  await unknown.press("id:thread-menu-delete:t-sign");
  await unknown.press("id:thread-delete-confirm");
  await unknown.waitFor("id:thread-delete-error");
  expect(unknown.texts()).toContain("不确定有没有删除，机器可能仍在处理。可以稍后看看线程是否还在，也可以再确认一次。");
  // Never claimed as deleted: the thread stays, and a new confirmation signs a new command.
  expect(unknown.shows("id:thread:t-sign")).toBe(true);
  expect(unknown.texts()).toContain("重试删除");
});

test("every refusal reads in plain words and leaves the thread where it is", async () => {
  const words: Record<string, string> = {
    not_target: "这个线程不归这台机器管理，什么都没有删除。",
    refused: "机器拒绝了这个设备或它的设备列表，重试也不会成功。请先检查设备状态。",
    expired: "确认已过期，什么都没有删除，请重试。",
    invalid: "机器拒绝了这个命令，什么都没有删除。两台设备的时钟相差超过一分钟时也会这样。",
    unavailable: "这台机器现在无法删除这个线程，什么都没有改动。子任务线程在别的机器上时，需要先分别删除它们。",
    unsupported: "这台机器不支持永久删除线程。",
    offline: "运行线程的机器离线，命令没有发出，恢复后再删除。",
    not_sent: "命令没有发出，请重试。",
    failed: "没有删除，请重试。",
  };
  for (const [outcome, message] of Object.entries(words)) {
    const app = await start({ delete: outcome });
    await openMenu(app, "thread:t-sign");
    await app.press("id:thread-menu-delete:t-sign");
    await app.press("id:thread-delete-confirm");
    await app.waitFor("id:thread-delete-error");
    expect(app.texts()).toContain(message);
    expect(app.shows("id:thread:t-sign")).toBe(true);
  }
});

test("a bare unknown_thread from a port is not a deletion: the thread stays", async () => {
  const app = await start({ delete: "unknown_thread" });
  await openMenu(app, "thread:t-sign");
  await app.press("id:thread-menu-delete:t-sign");
  await app.press("id:thread-delete-confirm");
  await app.waitFor("id:thread-delete-error");
  expect(app.texts()).toContain("没有删除，请重试。");
  expect(app.shows("id:thread:t-sign")).toBe(true);
});

test("删除线程 is drawn only for a thread whose writer machine advertises threadDeletion", async () => {
  // t-sign runs on mac-mini. Only dev-vm advertises: no delete entry, and the menu has no archive either with `noarchive`.
  const other = await start({ delete: "deleted", cap: "dev-vm" });
  await openMenu(other, "thread:t-sign");
  await other.waitFor("id:thread-menu-archive:t-sign");
  expect(other.shows("id:thread-menu-delete:t-sign")).toBe(false);

  const none = await start({ delete: "deleted", cap: "none", noarchive: "1" });
  await none.hover("id:thread:t-sign");
  expect(none.shows("id:thread-menu:t-sign")).toBe(false);

  const advertised = await start({ delete: "deleted", cap: "mac-mini" });
  await openMenu(advertised, "thread:t-sign");
  await advertised.waitFor("id:thread-menu-delete:t-sign");
});

test("without the account service's threadDelete advertisement there is no delete entry", async () => {
  const app = await start({ delete: "deleted", service: "0" });
  await openMenu(app, "thread:t-sign");
  await app.waitFor("id:thread-menu-archive:t-sign");
  expect(app.shows("id:thread-menu-delete:t-sign")).toBe(false);
});

test("a verified tombstone from another client removes the thread and its open view, and it stays gone", async () => {
  const app = await start({ delete: "deleted", tombstone: "1" });
  await app.press("id:thread:t-sign");
  await app.press("id:send-tombstone");
  await app.waitUntil(() => !app.shows("id:thread:t-sign"));
  // A late event for the same id never brings it back.
  await app.press("id:send-tombstone");
  expect(app.shows("id:thread:t-sign")).toBe(false);
});

test("top-bar title dropdown opens the grouped single-thread menu with find, complete, copy submenu and archive", async () => {
  const app = await start({ delete: "deleted" });
  await app.press("id:thread:t-sign");
  await app.waitFor("id:thread-title-menu:t-sign");
  await app.press("id:thread-title-menu:t-sign");
  await app.waitFor("id:thread-title-menu-find:t-sign");
  expect(app.shows("id:thread-title-menu-complete:t-sign")).toBe(true);
  expect(app.shows("id:thread-title-menu-copy:t-sign")).toBe(true);
  expect(app.shows("id:thread-title-menu-delete:t-sign")).toBe(true);
  // Expanding the Copy submenu reveals real copy targets.
  await app.press("id:thread-title-menu-copy:t-sign");
  await app.waitFor("id:thread-title-menu-copy-title:t-sign");
  expect(app.shows("id:thread-title-menu-copy-id:t-sign")).toBe(true);
  // Triggering 在会话中查找 closes the menu and opens the in-thread find bar.
  await app.press("id:thread-title-menu-find:t-sign");
  await app.waitUntil(() => !app.shows("id:thread-title-menu-find:t-sign"));
  await app.waitFor("id:thread-find");
});

test("top-bar title menu keeps 从此会话分叉 available when earlier turns are forkable behind a non-forkable tail item", async () => {
  const app = await start({ fork: "1", forkTail: "1" });
  await app.press("id:thread:t-sign");
  await app.waitFor("id:thread-title-menu:t-sign");
  await app.press("id:thread-title-menu:t-sign");
  await app.waitFor("id:thread-title-menu-fork:t-sign");
  await app.press("id:thread-title-menu-fork:t-sign");
  await app.waitFor("id:fork-sheet");
});
