// Keys from the shortcut registry (src/data/shortcuts.ts) in the running window: Esc closes one layer per press and nothing
// while an input method composes, and the key to the next waiting item only opens and focuses, in the walk's order. The rules
// as data are in tests/client-shortcuts. `nsh test Shortcuts.test.tsx`
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  return app;
};
const text = (app: App) => app.texts().join("\n");

test("Esc closes the find bar first and the details card on the next press", async () => {
  const app = await start();
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  await app.keyboard.press("mod+f");
  await app.waitFor("id:thread-find");
  await app.keyboard.press("escape");
  await app.waitFor("id:thread-find", { state: "gone" });
  expect(app.shows("id:details-column")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:details-column", { state: "gone" });
});

test("Esc closes ⌘K's overlay before the details card", async () => {
  const app = await start();
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette");
  await app.keyboard.press("escape");
  await app.waitFor("id:palette", { state: "gone" });
  expect(app.shows("id:details-column")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:details-column", { state: "gone" });
});

test("Esc that ends an input method composition closes nothing", async () => {
  const app = await start();
  await app.keyboard.press("mod+f");
  await app.waitFor("id:thread-find");
  await app.compose("id:thread-find", "ni");
  await app.keyboard.press("escape");
  expect(app.shows("id:thread-find")).toBe(true);
  await app.compose("id:thread-find", "");
  await app.keyboard.press("escape");
  await app.waitFor("id:thread-find", { state: "gone" });
});

test("⌘⇧A walks what waits for you in order and decides nothing", async () => {
  const app = await start();
  expect(text(app)).toContain("等你处理 · 7");
  // Questions and approvals first, the oldest first: 签名测试补全's question, then berth's subtask asking for a reply (its tab
  // opens beside its parent), then relay's approval.
  await app.keyboard.press("mod+shift+a");
  await app.waitFor("id:topbar >> text:签名测试补全");
  await app.keyboard.press("mod+shift+a");
  await app.waitFor("id:topbar >> text:重构 berth worker 运行时");
  await app.keyboard.press("mod+shift+a");
  await app.waitFor("id:topbar >> text:relay 部署到生产");
  await app.waitFor("text:等你批准");
  // Nothing was answered or approved on the way.
  expect(text(app)).toContain("等你处理 · 7");
});

test("the hints show the bound keys", async () => {
  const app = await start();
  expect(app.shows("label:新线程 ⌘N")).toBe(true);
  expect(app.shows("label:搜索线程、消息和命令 ⌘K")).toBe(true);
  expect(app.shows("label:隐藏侧边栏 ⌘B")).toBe(true);
});
