import { expect, test } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import type { DataEvent, TimelineRecord } from "./src/data/types";
import { createStore } from "./src/store";

class StreamSource extends FakeDataSource {
  notify?: (event: DataEvent) => void;
  records?: TimelineRecord[];
  override subscribe(listener: (event: DataEvent) => void) {
    this.notify = listener;
    return super.subscribe(listener);
  }
  override async timeline(id: string, count: number) {
    return id === "t-sync" && this.records ? this.records.slice().reverse() : super.timeline(id, count);
  }
  override async thread(id: string) {
    const snapshot = await super.thread(id);
    return id === "t-sync" && this.records ? { ...snapshot, seq: 100, run: "shared-run" } : snapshot;
  }
  item(id: string, md: string, seq: number, streaming = true, replyCompleted = false) {
    const record: TimelineRecord = { threadId: "t-sync", position: { epoch: 0, seq }, seq,
      item: { kind: "assistant", id, md, streaming } };
    this.notify?.({ type: "item", ...record, ...(replyCompleted && { replyCompleted: true }) });
    return record;
  }
  delta(id: string, text: string, threadId = "t-sync") {
    this.notify?.({ type: "delta", threadId, itemId: id, text });
  }
}

async function fixture() {
  const source = new StreamSource({ connectDelayMs: 0 });
  const store = createStore(source);
  await store.load();
  await store.select("t-sync");
  const originalFrame = globalThis.requestAnimationFrame;
  const frames: ((time: number) => void)[] = [];
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
  return { source, store,
    frame() { for (const callback of frames.splice(0)) callback(Date.now()); },
    frameCount: () => frames.length,
    dispose() { store.dispose(); globalThis.requestAnimationFrame = originalFrame; },
  };
}

test("interleaved assistant A/B deltas remain visible before either message finishes", async () => {
  const f = await fixture();
  const { source, store } = f;
  try {
    source.item("A", "", 100);
    source.delta("A", "Alpha");
    source.item("B", "", 101);
    source.delta("B", "Beta");
    source.delta("A", " one");
    expect(f.frameCount()).toBe(1);
    f.frame();
    expect(store.liveFor("A")).toEqual({ id: "A", md: "Alpha one" });
    expect(store.liveFor("B")).toEqual({ id: "B", md: "Beta" });
    expect(store.items().filter(item => item.kind === "assistant" && item.streaming && ["A", "B"].includes(item.id))).toHaveLength(2);
    source.delta("B", " two");
    source.delta("A", " three");
    f.frame();
    expect(store.liveFor("A")?.md).toBe("Alpha one three");
    expect(store.liveFor("B")?.md).toBe("Beta two");
  } finally { f.dispose(); }
});

test("a checkpoint or completion retires only that item's buffered text", async () => {
  const f = await fixture();
  const { source, store } = f;
  try {
    source.item("A", "A", 100);
    source.item("B", "B", 101);
    source.delta("A", " checkpoint");
    source.delta("B", " pending");
    source.item("A", "A checkpoint", 102);
    f.frame();
    expect(store.liveFor("A")?.md).toBe("A checkpoint");
    expect(store.liveFor("B")?.md).toBe("B pending");
    source.delta("A", " final");
    source.delta("B", " continues");
    source.item("A", "A checkpoint final", 103, false, true);
    expect(store.liveFor("A")).toBeNull();
    expect(store.replyCompletion()).toBe(1);
    f.frame();
    expect(store.liveFor("B")?.md).toBe("B pending continues");
    expect(store.live()?.id).toBe("B");
    expect(store.items().find(item => item.id === "A")).toMatchObject({ md: "A checkpoint final", streaming: false });
    source.item("A", "stale", 99);
    source.delta("A", "late");
    f.frame();
    expect(store.liveFor("A")).toBeNull();
    source.item("B", "B pending continues", 104, false, true);
    expect(store.liveFor("B")).toBeNull();
    expect(store.live()).toBeNull();
    expect(store.replyCompletion()).toBe(2);
  } finally { f.dispose(); }
});

test("snapshots hydrate all active items, and same-thread refresh preserves newer frame text", async () => {
  const f = await fixture();
  const { source, store } = f;
  try {
    source.records = [
      { threadId: "t-sync", position: { epoch: 0, seq: 90 }, seq: 90, item: { kind: "assistant", id: "A", md: "A", streaming: true } },
      { threadId: "t-sync", position: { epoch: 0, seq: 91 }, seq: 91, item: { kind: "assistant", id: "B", md: "B", streaming: true } },
    ];
    await store.select("t-sync");
    expect(store.liveFor("A")?.md).toBe("A");
    expect(store.liveFor("B")?.md).toBe("B");
    source.delta("A", " rendered");
    f.frame();
    source.delta("B", " buffered");
    await store.select("t-sync");
    f.frame();
    expect(store.liveFor("A")?.md).toBe("A rendered");
    expect(store.liveFor("B")?.md).toBe("B buffered");
  } finally { f.dispose(); }
});

test("changing threads and disposing clears every buffer, including frames already scheduled", async () => {
  const f = await fixture();
  const { source, store } = f;
  try {
    source.item("A", "A", 100);
    source.item("B", "B", 101);
    source.delta("A", " pending A");
    source.delta("B", " pending B");
    await store.select("t-pay");
    source.delta("A", "late A");
    f.frame();
    expect(store.liveFor("A")).toBeNull();
    expect(store.liveFor("B")).toBeNull();
    expect(store.live()).toBeNull();
    await store.select("t-sync");
    source.item("C", "C", 102);
    source.delta("C", " pending C");
    store.dispose();
    f.frame();
    expect(store.liveFor("C")).toBeNull();
  } finally { f.dispose(); }
});
