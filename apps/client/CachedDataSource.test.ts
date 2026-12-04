import { expect, test } from "nsh/test";
import { CachedDataSource, type CachedStoreBridge } from "./src/data/cached";

const record = {
  threadId: "history", epoch: 2, seq: 7, itemId: "message",
  item: { kind: "user_message", data: { text: "收到中文消息" } },
};

function bridge(overrides: Partial<CachedStoreBridge> = {}): CachedStoreBridge {
  return {
    listThreads: async () => [{
      id: "history", machineId: "machine", projectId: "project", archived: true,
      header: { title: "Cached thread", data: { runtime: "codex", project: { path: "/work/example" } } },
    }],
    timeline: async () => [record],
    timelineAfter: async () => [],
    timelineAround: async () => ({ item: record, older: [], newer: [] }),
    search: async () => [record],
    searchThread: async () => [record],
    ...overrides,
  };
}

test("cached data source maps the stored thread, timeline and centered record", async () => {
  const source = (await CachedDataSource.open(bridge()))!;
  expect(source.readOnly).toBe(true);
  expect(await source.threads()).toMatchObject([{
    id: "history", title: "Cached thread", archived: true,
    location: { machineId: "machine", runtime: "Codex", project: "example", path: "/work/example" },
  }]);
  const mapped = { threadId: "history", seq: 0, position: { epoch: 2, seq: 7, itemId: "message" }, item: { kind: "user", id: "message", md: "收到中文消息" } };
  expect(await source.timeline("history", 80)).toEqual([mapped]);
  expect(await source.around("history", "message", 41)).toEqual({ item: mapped, older: [], newer: [] });
});

test("cached data source forwards exclusive cursors and chooses the correct search scope", async () => {
  const calls: unknown[][] = [];
  const source = (await CachedDataSource.open(bridge({
    timeline: async (...args) => { calls.push(["older", ...args]); return []; },
    timelineAfter: async (...args) => { calls.push(["newer", ...args]); return []; },
    timelineAround: async (...args) => { calls.push(["around", ...args]); return null; },
    search: async (...args) => { calls.push(["global", ...args]); return [record]; },
    searchThread: async (...args) => { calls.push(["thread", ...args]); return [record]; },
  })))!;
  const cursor = { epoch: 2, seq: 7 };
  await source.timeline("history", 80, { before: cursor });
  await source.timeline("history", 80, { after: cursor });
  expect(await source.around("history", "missing", 41)).toBeNull();
  expect(await source.searchMessages("中", null, 10, true)).toEqual([
    { threadId: "history", itemId: "message", snippet: "收到中文消息" },
  ]);
  await source.searchMessages("中文", "history", 10);
  expect(calls).toEqual([
    ["older", "history", cursor, 80, true], ["newer", "history", cursor, 80, true],
    ["around", "history", "missing", 41, true], ["global", "中", 10, true], ["thread", "history", "中文", 10],
  ]);
});

test("cached data source falls back for an empty projection and preserves native errors", async () => {
  expect(await (await CachedDataSource.open(bridge({ listThreads: async () => [] }))).threads()).toEqual([]);
  await expect(CachedDataSource.open(bridge({
    listThreads: async () => { throw new Error("STORE_BUSY"); },
  }))).rejects.toThrow("STORE_BUSY");
});

test("a failed cached PR lookup still opens the cached thread", async () => {
  const source = (await CachedDataSource.open(bridge({
    timelineAround: async () => { throw new Error("PR snapshot unavailable"); },
  })))!;
  expect((await source.thread("history")).details).toBeNull();
  expect(await source.timeline("history", 80)).toHaveLength(1);
});
