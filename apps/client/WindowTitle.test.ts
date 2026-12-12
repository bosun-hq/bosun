import { expect, open, test } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import type { ThreadSummary } from "./src/data/types";
import { createStore } from "./src/store";
import { bindWindowTitle, createWindowTitlePreference } from "./src/windowTitle";

test("the scripted demo opens and changes its title preference without native settings or editor access", async () => {
  const nativeCalls: string[] = [];
  const app = await open("./DemoApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: {
      "bosun/local-store": {
        "localStore.getSetting": () => { nativeCalls.push("getSetting"); },
        "localStore.setSetting": () => { nativeCalls.push("setSetting"); },
      },
      "bosun/editor": {
        "editor.discover": () => { nativeCalls.push("discover"); },
      },
    },
  });
  await app.waitFor("id:timeline");
  await app.press("id:settings");
  await app.press("id:settings-nav:general");
  await app.waitFor("id:chat-setting:windowTitle");
  await app.press("id:chat-setting:windowTitle");
  expect(nativeCalls).toEqual([]);

  const preference = createWindowTitlePreference();
  expect(preference.mode()).toBe("thread");
  await preference.set("status");
  expect(preference.mode()).toBe("status");
  expect(createWindowTitlePreference().mode()).toBe("thread");
});

test("desktop title updates from the saved mode, connection, waiting and running state", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const store = createStore(source);
  await store.load();
  source.setConnection("connected");
  const thread = store.summary()!;
  const idle: ThreadSummary = { ...thread, badge: null, waiting: [], subtasks: [] };
  const running = { ...idle, badge: "running" } as const;
  const waiting: ThreadSummary = { ...idle, waiting: ["approval"] };
  store.threadIndex.set([running, { ...waiting, id: "waiting" }]);
  const preference = createWindowTitlePreference({
    getSetting: async () => ({ windowTitle: "status" }),
    setSetting: async () => {},
  });
  const titles: string[] = [];
  bindWindowTitle(store, preference, (title) => titles.push(title));
  const latest = () => titles.at(-1);
  expect(latest()).toBe("Bosun");
  await preference.ready;
  expect(latest()).toBe("Bosun · 等你处理 · 1");
  expect(titles).toEqual(["Bosun", "Bosun · 等你处理 · 1"]);
  source.setConnection("needs_recovery");
  expect(latest()).toBe("Bosun · 需要恢复同步");
  source.setConnection("offline");
  expect(latest()).toBe("Bosun · 离线");
  source.setConnection("reconnecting");
  expect(latest()).toBe("Bosun · 重新连接中");
  source.setConnection("connected");
  expect(latest()).toBe("Bosun · 等你处理 · 1");
  store.threadIndex.set([running]);
  expect(latest()).toBe("Bosun · 运行中");
  store.threadIndex.set([idle]);
  expect(latest()).toBe("Bosun · 端到端加密");
  store.view.set("usage");
  expect(latest()).toBe("Bosun · 端到端加密");
  await preference.set("thread");
  expect(latest()).toBe("Bosun");
  store.view.set("thread");
  expect(latest()).toBe(`${thread.title} · Bosun`);
  store.dispose();
});

test("title preference keeps other #54 device fields and preserves early edits", async () => {
  let loaded!: (value: unknown) => void;
  const firstRead = new Promise<unknown>((resolve) => { loaded = resolve; });
  let first = true;
  let value: unknown = { windowTitle: "status", richInput: false };
  const storage = {
    getSetting: async (account: null, key: string) => {
      expect([account, key]).toEqual([null, "chat.v1"]);
      if (!first) return value;
      first = false;
      return firstRead;
    },
    setSetting: async (account: null, key: string, next: unknown) => {
      expect([account, key]).toEqual([null, "chat.v1"]);
      value = next;
    },
  };
  const preference = createWindowTitlePreference(storage);
  const pending = preference.set("thread");
  loaded(value);
  await Promise.all([pending, preference.ready]);
  expect(preference.mode()).toBe("thread");
  expect(value).toEqual({ windowTitle: "thread", richInput: false });
  await Promise.all([preference.set("thread"), preference.set("status")]);
  expect(value).toEqual({ windowTitle: "status", richInput: false });
  const reopened = createWindowTitlePreference(storage);
  await reopened.ready;
  expect(reopened.mode()).toBe("status");
});

test("a device with no saved title preference defaults to the thread name after load", async () => {
  const preference = createWindowTitlePreference({
    getSetting: async () => null,
    setSetting: async () => {},
  });
  expect(preference.mode()).toBe(null);
  await preference.ready;
  expect(preference.mode()).toBe("thread");
});

test("a failed preference read leaves the thread name out of the title", async () => {
  const preference = createWindowTitlePreference({
    getSetting: async () => { throw new Error("store unavailable"); },
    setSetting: async () => {},
  });
  const store = createStore(new FakeDataSource());
  await store.load();
  let title = "";
  bindWindowTitle(store, preference, (next) => { title = next; });
  await preference.ready;
  expect(title).toBe("Bosun");
  store.dispose();
});
