import { expect, test } from "nsh/test";
import { localStore } from "bosun/local-store";
import { CachedDataSource } from "../../apps/client/src/data/cached";
import { createStore } from "../../apps/client/src/store";

// Run with BOSUN_LOCAL_STORE_TEST_DIR pointing at a fresh fixture directory.
function requireFixture() {
  const host = globalThis as typeof globalThis & {
    process?: { env?: { BOSUN_LOCAL_STORE_TEST_DIR?: string } };
  };
  if (!host.process?.env?.BOSUN_LOCAL_STORE_TEST_DIR) {
    throw new Error("Set BOSUN_LOCAL_STORE_TEST_DIR to a fresh directory before running this smoke test");
  }
}

test("native store writes a projection, searches it and keeps local settings", async () => {
  requireFixture();
  const id = "local-store-bridge-fixture";
  await localStore.setSetting(null, id, { enabled: true });
  await localStore.applyProjection({
    threads: [{
      id, machineId: "fixture-machine", header: {}, unread: 0, pinned: false, archived: false,
    }],
    cursors: [{ threadId: id, epoch: 0, seq: 1 }],
    records: [{
      threadId: id, epoch: 0, seq: 1, itemId: "first", item: { text: "你好世界" }, searchable: "你好世界",
    }],
  });

  const record = { threadId: id, epoch: 0, seq: 1, itemId: "first", item: { text: "你好世界" } };
  const timeline = { ...record, firstEpoch: 0, firstSeq: 1 };
  expect(await localStore.timeline(id, null, 10)).toEqual([timeline]);
  expect(await localStore.search("界", 10)).toEqual([record]);
  expect(await localStore.search("世界", 10)).toEqual([record]);
  expect(await localStore.searchThread(id, "你好", 10)).toEqual([record]);
  expect(await localStore.searchThread("missing", "世界", 10)).toEqual([]);
  expect(await localStore.timelineAfter(id, { epoch: 0, seq: 0 }, 10)).toEqual([timeline]);
  expect(await localStore.timelineAround(id, "first", 10)).toEqual({ item: timeline, older: [], newer: [] });
  expect(await localStore.getSetting(null, id)).toEqual({ enabled: true });
});

test("native replay state preserves safe integer counters and timestamps", async () => {
  requireFixture();
  const max = Number.MAX_SAFE_INTEGER;
  const boot = "AAAAAAAAAAAAAAAAAAAAAA";
  const accept = (n: number, at: number, now: number) =>
    localStore.acceptFrame("frame-fixture", "frame-author", boot, n, at, now);
  expect(await accept(max - 1, max, max - 30_001)).toBe("stale_frame");
  expect(await accept(max - 1, max, max - 30_000)).toBe("accepted");
  expect(await accept(max, max - 1, max)).toBe("replay");
  expect(await accept(max, max, max)).toBe("accepted");
  expect(await accept(max - 1, max, max)).toBe("replay");
  expect(await accept(max, max, max)).toBe("replay");
});

test("cached window pages through the real encrypted store, jumps to a match and stays bounded", async () => {
  requireFixture();
  const id = "window-fixture";
  await localStore.applyProjection({
    threads: [{ id, machineId: "fixture", header: { title: "Window fixture" }, unread: 0, pinned: false, archived: false }],
    records: [
      ...Array.from({ length: 420 }, (_, seq) => {
        const text = seq === 0 ? "安静港口" : `Record ${seq}`;
        const itemId = `message-${seq}`;
        return { threadId: id, epoch: 0, seq, itemId, searchable: text,
          item: { kind: "assistant_message", item: itemId, status: "completed", ts: seq, data: { text } } };
      }),
      { threadId: id, epoch: 0, seq: 420, itemId: "run",
        item: { kind: "run", item: "run", status: "completed", ts: 420, data: {} } },
    ],
  });
  const source = (await CachedDataSource.open(localStore))!;
  const store = createStore(source);
  await store.load();
  await store.select(id);
  expect(store.items()).toHaveLength(80);
  expect(store.items().at(-1)?.id).toBe("message-419");
  for (let i = 0; i < 4; i++) await store.page("older");
  expect(store.items()).toHaveLength(320);
  expect(store.items()[0]?.id).toBe("message-20");
  expect(store.hasNewer()).toBe(true);

  const [hit] = await source.searchMessages("港口", id, 5);
  expect(hit?.itemId).toBe("message-0");
  await store.revealMatch(hit!);
  expect(store.match()?.itemId).toBe("message-0");
  expect(store.items()[0]?.id).toBe("message-0");
  expect(store.hasOlder()).toBe(false);
  await store.page("newer");
  expect(store.items().at(-1)?.id).toBe("message-120");
  await store.select(id);
  expect(store.items().at(-1)?.id).toBe("message-419");
});
