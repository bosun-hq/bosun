import { expect, open, test } from "nsh/test";

test("window chrome persists across threads, collapse, new thread and settings", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1312, height: 560 });
  await app.waitFor("id:timeline");
  const shot = async (name: string) => {
    await app.wait(200);
    const png = await app.screenshot().catch(() => new Uint8Array());
    if (png.length) await app.screenshot(`screenshots/chrome-${name}.png`);
  };
  expect(app.shows("id:topbar >> text:pay-gateway")).toBe(true);
  expect(app.shows("id:topbar >> id:toggle-details")).toBe(true);
  expect(app.shows("id:topbar >> id:toggle-terminal")).toBe(true);
  // The right-panel toggle always has something to open: the launcher when there is no tab (#342).
  expect(app.shows("id:topbar >> id:toggle-split")).toBe(true);
  expect(app.shows("id:topbar >> id:toggle-sidebar")).toBe(false);
  await shot("thread");
  await app.keyboard.press("mod+b");
  expect(app.shows("id:sidebar")).toBe(false);
  expect(app.shows("id:topbar >> id:toggle-sidebar")).toBe(true);
  await shot("collapsed");
  await app.keyboard.press("mod+b");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-view");
  // The icon opens the project palette; the breadcrumb names the project the page will use.
  await app.waitFor("id:project-picker");
  await app.keyboard.press("escape");
  expect(app.shows("id:topbar >> text:pay-gateway")).toBe(true);
  expect(app.shows("id:topbar >> text:新线程")).toBe(true);
  await shot("new");
  await app.press("id:nav-machines");
  await app.waitFor("id:settings-machine-page");
  expect(app.shows("id:topbar >> text:Mac mini")).toBe(true);
  await shot("settings");
  await app.keyboard.press("mod+b");
  expect(app.shows("id:settings-navigation")).toBe(false);
  expect(app.shows("id:topbar >> id:toggle-sidebar")).toBe(true);
  await app.press("id:settings-back");
  expect(app.shows("id:new-thread-view")).toBe(true);
  await app.keyboard.press("mod+b");
  // 新建项目 is never a dead control: it opens the dialog of discovered projects.
  await app.press("id:new-project");
  await app.waitFor("id:new-project-dialog");
});
