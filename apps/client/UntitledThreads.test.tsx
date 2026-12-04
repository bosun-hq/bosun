// A thread with no usable title is never shown by its id: the sidebar, the 等你处理 rows, the hover card, the
// breadcrumb and the window title name it by its first prompt when the client holds one, else 新线程.
//   nsh test UntitledThreads.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import { computed, effect, signal } from "nsh";
import { createStore } from "./src/store";
import { windowTitle } from "./src/windowTitle";

const ID_TITLE = "thr_f5vgbl4bqryfkkx53vu3vmj343";
const text = (app: App) => app.texts().join("\n");

const start = async () => {
  const app = await open("./testing/UntitledThreadsApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.waitFor("id:thread:t-dsh");
  return app;
};

test("sidebar rows of untitled threads read 新线程, never an id", async () => {
  const app = await start();
  expect(app.shows("id:thread:t-dsh >> text:新线程")).toBe(true);
  expect(app.shows("id:thread:t-sync >> text:新线程")).toBe(true);
  expect(text(app)).not.toContain("thr_");
  expect(text(app)).not.toContain(ID_TITLE);
  // A thread with a title keeps it.
  expect(app.shows("id:thread:t-berth >> text:重构 berth worker 运行时")).toBe(true);
});

test("the 等你处理 row of an untitled thread reads 新线程", async () => {
  const app = await start();
  expect(app.shows("id:attention:t-dsh >> text:新线程")).toBe(true);
});

test("the hover card names an untitled thread 新线程", async () => {
  const app = await start();
  await app.hover("id:thread:t-dsh");
  await app.wait(500);
  expect(text(app)).not.toContain("thr_");
  expect(text(app).split("\n").filter((line) => line === "新线程").length).toBeGreaterThanOrEqual(2);
});

test("an opened untitled thread is named by its first prompt in the breadcrumb and its sidebar row", async () => {
  const app = await start();
  await app.press("id:thread:t-dsh");
  await app.waitFor("id:thread-title");
  await app.wait(50);
  expect(app.shows("id:topbar >> text:用 Magpie 路由把 DSH 的流式输出和审批再测一遍。")).toBe(true);
  expect(app.shows("id:thread:t-dsh >> text:用 Magpie 路由把 DSH 的流式输出和审批再测一遍。")).toBe(true);
  expect(text(app)).not.toContain("thr_");
  // Another untitled thread that has not been opened still reads 新线程.
  expect(app.shows("id:thread:t-sync >> text:新线程")).toBe(true);
});

test("the window title never carries an id", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const store = createStore(source);
  await store.load();
  source.setConnection("connected");
  const shown = store.summary()!;
  store.threadIndex.set([{ ...shown, title: ID_TITLE, id: shown.id }]);
  const title = windowTitle(store, "thread");
  expect(title).not.toContain("thr_");
  expect(title.endsWith("· Bosun")).toBe(true);
  store.dispose();
});

test("a thread opened at its tail is not named by a prompt from the middle of its history", async () => {
  const app = await start();
  await app.press("id:thread:t-long");
  await app.waitFor("id:assistant:h4999", { timeout: 30_000 });
  await app.wait(100);
  expect(app.shows("id:topbar >> text:新线程")).toBe(true);
  expect(app.shows("id:thread:t-long >> text:新线程")).toBe(true);
});

test("an opened untitled thread's name is marked as taken from its prompt, so notifications do not show it", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const store = createStore(source);
  await store.load();
  source.setConnection("connected");
  const shown = store.summary()!;
  store.threadIndex.set([{ ...shown, title: "" }]);
  await store.select(shown.id);
  const row = store.threads().find((thread) => thread.id === shown.id)!;
  expect(row.title).not.toBe("新线程");
  expect(row.promptTitled).toBe(true);
  expect(store.summary()!.promptTitled).toBe(true);
  store.threadIndex.set([{ ...shown, title: "Own title" }]);
  expect(store.threads().find((thread) => thread.id === shown.id)!.promptTitled).toBeUndefined();
  store.dispose();
});

test("a computed that is recomputed to the same string does not wake its readers (what keeps the thread list still while a reply streams)", () => {
  const items = signal(0);
  const prompt = computed(() => (items() >= 0 ? "the first prompt" : ""));
  let runs = 0;
  effect(() => {
    prompt();
    runs++;
  });
  const before = runs;
  items.set(1);
  items.set(2);
  expect(runs).toBe(before);
});
