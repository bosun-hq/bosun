// ⌘K: one overlay that finds threads by title, project or machine, runs commands and searches messages. The rows and their order
// are data (src/data/command-palette.ts, bun tests in tests/client-command-palette); this drives the overlay on the demo source.
//   nsh test CommandPalette.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (width = 1440): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  return app;
};

const palette = async (app: App, query = "") => {
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette");
  if (query) await app.type("id:search", query);
};

test("an empty query lists recent threads and the commands this window can run, with their shortcuts", async () => {
  const app = await start();
  expect(app.shows("label:搜索线程、消息和命令 ⌘K")).toBe(true);
  expect(app.shows("id:command-palette-dialog")).toBe(false);
  await palette(app);
  expect(app.shows("id:command-palette-dialog")).toBe(true);
  // Opening the centered dialog does not hide the sidebar tree behind it.
  expect(app.shows("id:thread:t-pay")).toBe(true);
  expect(app.shows("text:最近线程")).toBe(true);
  for (const id of ["t-pay", "t-release", "t-deploy", "t-berth"]) expect(app.shows(`id:palette:thread:${id}`)).toBe(true);
  expect(app.shows("id:palette >> text:修复支付签名")).toBe(true);
  // A short list: the sixth most recent thread is not in it.
  expect(app.shows("id:palette:thread:t-sync")).toBe(false);
  expect(app.shows("text:命令")).toBe(true);
  expect(app.shows("id:palette:command:next-waiting >> text:下一个等你处理的事项")).toBe(true);
  expect(app.shows("id:palette:command:new-thread >> text:⌘ N")).toBe(true);
  expect(app.shows("id:palette:command:next-waiting >> text:⌘ ⇧ A")).toBe(true);
  expect(app.shows("id:palette:command:settings >> text:⌘ ,")).toBe(true);
  expect(app.shows("id:palette:command:toggle-sidebar >> text:隐藏侧边栏")).toBe(true);
  expect(app.shows("id:palette:command:toggle-split >> text:⌘ \\")).toBe(true);
  for (const id of ["tasks", "machines", "usage", "appearance-light", "appearance-dark"]) expect(app.shows(`id:palette:command:${id}`)).toBe(true);
  // The current scheme (跟随系统) is not offered again, and the demo source cannot archive: neither row is drawn, not even disabled.
  expect(app.shows("id:palette:command:appearance-system")).toBe(false);
  expect(app.shows("id:palette:command:archive-thread")).toBe(false);
  // No query, no message search.
  expect(app.shows("text:匹配消息")).toBe(false);
});

test("a query finds threads by title and project above commands and messages; Enter opens the first", async () => {
  const app = await start();
  await palette(app, "berth");
  // The title that starts with the query ranks first, then other titles, then the project match.
  await app.waitFor("id:palette:thread:t-release");
  expect(app.shows("text:线程")).toBe(true);
  expect(app.shows("id:palette:thread:t-berth")).toBe(true);
  expect(app.shows("id:palette:thread:t-deploy")).toBe(true);
  expect(app.shows("id:palette:thread:t-pay")).toBe(false);
  expect(app.shows("text:匹配消息")).toBe(true);
  await app.submit("id:search");
  await app.waitFor("id:search", { state: "gone" });
  await app.waitFor("id:topbar >> text:berth 修复上线");
  // The tree is back once the overlay closes.
  await app.waitFor("id:thread:t-pay");
});

test("commands match Chinese labels and English aliases and run from the keyboard or a click", async () => {
  const app = await start();
  await palette(app, "task");
  await app.waitFor("id:palette:command:tasks");
  expect(app.shows("id:palette:command:settings")).toBe(false);
  await app.submit("id:search");
  await app.waitFor("id:task-board");
  expect(app.shows("id:search")).toBe(false);

  await palette(app, "用量");
  await app.waitFor("id:palette:command:usage");
  await app.submit("id:search");
  await app.waitFor("id:usage-view");

  await palette(app, "settings");
  await app.press("id:palette:command:settings");
  await app.waitFor("id:settings-back");
  await app.press("id:settings-back");

  await palette(app, "dark");
  await app.submit("id:search");
  await app.waitUntil(() => app.storage()["bosun.appearance"] === "dark");
});

test("↑ / ↓ move one selection across sections, hover moves it too, and Esc closes", async () => {
  const app = await start();
  await palette(app, "berth");
  await app.waitFor("id:palette:thread:t-release");
  await app.keyboard.press("down");
  await app.submit("id:search");
  await app.waitFor("id:topbar >> text:重构 berth worker 运行时");

  // ↑ from the first row (切换外观：浅色) wraps to the last (切换外观：深色).
  await palette(app, "外观");
  await app.waitFor("id:palette:command:appearance-dark");
  await app.keyboard.press("up");
  await app.submit("id:search");
  await app.waitUntil(() => app.storage()["bosun.appearance"] === "dark");

  await palette(app, "u");
  await app.waitFor("id:palette:command:usage");
  await app.hover("id:palette:command:usage");
  await app.submit("id:search");
  await app.waitFor("id:usage-view");

  await palette(app);
  await app.keyboard.press("escape");
  await app.waitFor("id:search", { state: "gone" });
  expect(app.shows("id:palette")).toBe(false);
});

test("Enter that commits an input method composition does not run a row", async () => {
  const app = await start();
  await palette(app, "task");
  await app.waitFor("id:palette:command:tasks");
  await app.compose("id:search", "ren");
  await app.keyboard.press("enter");
  expect(app.shows("id:search")).toBe(true);
  expect(app.shows("id:task-board")).toBe(false);
  await app.compose("id:search", "");
  await app.submit("id:search");
  await app.waitFor("id:task-board");
});

test("下一个等你处理的事项 opens the oldest waiting approval or question first, then the next one", async () => {
  const app = await start();
  await palette(app, "berth");
  await app.waitFor("id:palette:thread:t-berth");
  await app.press("id:palette:thread:t-berth");
  await app.waitFor("id:topbar >> text:重构 berth worker 运行时");
  // The demo's oldest request of the first kinds is 签名测试补全's question.
  await palette(app, "next");
  await app.waitFor("id:palette:command:next-waiting");
  await app.submit("id:search");
  await app.waitFor("id:topbar >> text:签名测试补全");
  // The command and the key share one walk: the key goes on with the next one.
  await app.keyboard.press("mod+shift+a");
  await app.waitFor("id:topbar >> text:重构 berth worker 运行时");
});

test("a narrow window keeps the overlay usable", async () => {
  const app = await start(900);
  await palette(app, "berth 修复上线");
  await app.waitFor("id:palette:thread:t-release");
  await app.submit("id:search");
  await app.waitFor("id:topbar >> text:berth 修复上线");
});

test("Down reveals message results beyond the bottom of the palette", async () => {
  const app = await start();
  await app.setViewport(1440, 600);
  await palette(app, "callback");
  await app.waitFor("text:/前 50 条消息/");
  for (let i = 0; i < 20; i++) await app.keyboard.press("down");
  await app.press("id:match:t-long:h4969");
  await app.waitFor("id:search", { state: "gone" });
  await app.waitFor("id:timeline");
});

test("⌘K trigger button opens the centered dialog, ⌘K toggles it closed, and hidden sidebar stays hidden", async () => {
  const app = await start();
  await app.press("id:search-toggle");
  await app.waitFor("id:command-palette-dialog");
  await app.waitFor("id:search");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette-dialog", { state: "gone" });

  await app.press("id:toggle-sidebar");
  expect(app.shows("id:sidebar")).toBe(false);
  await app.press("id:search-toggle");
  await app.waitFor("id:command-palette-dialog");
  expect(app.shows("id:sidebar")).toBe(false);
  await app.press("id:search-close");
  await app.waitFor("id:command-palette-dialog", { state: "gone" });
});
