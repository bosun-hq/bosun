// The iPhone shell (Mobile-Home, the four-tab bar) at 390x844. Headless: `nsh test MobileShell.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { touchTargets, undersized } from "./testing/touch";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const start = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/MobileApp.tsx", { ...phone, host: { params } });
  await app.waitFor("id:thread-search");
  return app;
};
const text = (app: App) => app.texts().join("\n");

test("the thread list opens with the four tabs and the machines' status line", async () => {
  const app = await start();
  for (const tab of ["线程", "子任务", "用量", "设置"]) expect(app.shows(`id:mobile-tabbar >> label:${tab}`)).toBe(true);
  expect(app.shows("id:tab:threads")).toBe(true);
  expect(text(app)).toContain("2 台机器在线 · MacBook Pro 离线");
  expect(app.shows("id:thread-search")).toBe(true);
  expect(app.shows("id:new-thread")).toBe(true);
  expect(app.shows("id:filter-machine >> text:所有机器")).toBe(true);
  expect(app.shows("id:filter-project >> text:所有项目")).toBe(true);
});

test("threads waiting for you come first with the pill; the rest follow in the board's groups", async () => {
  const app = await start();
  expect(app.shows("id:status:t-pay >> text:等你批准")).toBe(true);
  expect(app.shows("id:thread:t-sync >> text:完成")).toBe(true);
  expect(app.shows("id:thread:t-sync >> text:dev-vm")).toBe(true);
  expect(app.shows("id:section:running >> text:运行中")).toBe(true);
  expect(app.shows("id:thread:t-berth")).toBe(true);
  expect(app.shows("id:section:ended >> text:已结束")).toBe(true);
  expect(app.shows("id:thread:t-web >> text:3 天")).toBe(true);
  // A waiting row says how many things wait, never what they say.
  expect(app.shows("id:thread:t-pay >> text:/个审批等你处理/")).toBe(true);
});

test("a section folds, and the filters narrow the list by machine and by project", async () => {
  const app = await start();
  await app.press("id:section:ended");
  expect(app.shows("id:thread:t-web")).toBe(false);
  await app.press("id:section:ended");
  expect(app.shows("id:thread:t-web")).toBe(true);
  await app.press("id:filter-machine");
  await app.waitFor("id:choice:dev-vm");
  await app.press("id:choice:dev-vm");
  expect(app.shows("id:thread:t-sync")).toBe(true);
  expect(app.shows("id:thread:t-pay")).toBe(false);
  expect(app.shows("id:filter-machine >> text:dev-vm")).toBe(true);
});

test("search narrows by title, and says so when nothing matches", async () => {
  const app = await start();
  await app.press("id:thread-search");
  await app.type("id:thread-query", "berth");
  expect(app.shows("id:thread:t-berth")).toBe(true);
  expect(app.shows("id:thread:t-pay")).toBe(false);
  await app.type("id:thread-query", "没有这个");
  await app.waitFor("id:thread-list-empty");
  expect(text(app)).toContain("没有符合条件的线程");
});

test("every control on the list is at least 44pt", async () => {
  const app = await start();
  const targets = await touchTargets(app);
  for (const id of ["tab:threads", "tab:subtasks", "tab:usage", "tab:settings", "thread-search", "new-thread", "filter-machine", "filter-project", "thread:t-pay", "section:running"]) {
    expect(targets[id]).toBeDefined();
  }
  expect(undersized(targets)).toEqual([]);
});

test("a row opens its thread page and the back button returns to the list", async () => {
  const app = await start();
  await app.press("id:thread:t-pay");
  await app.waitFor("id:mobile-back");
  expect(app.shows("id:mobile-tabbar")).toBe(false);
  await app.press("id:mobile-back");
  await app.waitFor("id:thread-search");
  expect(app.shows("id:mobile-tabbar")).toBe(true);
});

test("the subtasks tab lists the live subtasks and opens the parent thread", async () => {
  const app = await start();
  await app.press("id:tab:subtasks");
  await app.waitFor("label:跑 worker 集成测试");
  expect(app.shows("id:mobile-tabbar")).toBe(true);
  expect(app.shows("label:跑 worker 集成测试 >> text:运行中")).toBe(true);
  expect(app.shows("label:跑 worker 集成测试 >> text:dev-vm")).toBe(true);
  await app.press("label:跑 worker 集成测试");
  await app.waitFor("id:mobile-back");
  expect(app.shows("id:mobile-tabbar")).toBe(false);
});

test("a fresh account lists no threads", async () => {
  const app = await start({ empty: "1" });
  await app.waitFor("id:thread-list-empty");
  expect(text(app)).toContain("没有线程");
});
