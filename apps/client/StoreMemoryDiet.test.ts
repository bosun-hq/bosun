// Focused tests for Store memory diet, 50ms streaming throttle, lowLimit threshold,
// thread-switch liveHandle eviction, card/history pruning, and zero duplicate Uint8Array retention.
//   nsh test StoreMemoryDiet.test.ts
import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import { LOW_REMAINING } from "./src/data/usage-quota-groups";
import type { DataEvent, ThreadSummary, TimelineRecord } from "./src/data/types";
import type { ResourceLoadState } from "./src/data/resource-preview";
import { createStore } from "./src/store";
import { toImageViewState } from "./src/ui/media/ResourceImages";

const PNG_1X1 = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

class DietSource extends FakeDataSource {
  private readonly extraListeners = new Set<(event: DataEvent) => void>();
  customStatus?: ReturnType<FakeDataSource["status"]>;
  extraThreads: ThreadSummary[] = [];
  publish(event: DataEvent) {
    for (const fn of this.extraListeners) fn(event);
  }
  override subscribe(listener: (event: DataEvent) => void) {
    this.extraListeners.add(listener);
    const off = super.subscribe(listener);
    return () => {
      this.extraListeners.delete(listener);
      off();
    };
  }
  override status(): ReturnType<FakeDataSource["status"]> {
    return this.customStatus ?? super.status();
  }
  override async machines() {
    const list = await super.machines();
    if (!this.customStatus) return list;
    return list.map(({ usage: _u, runtimes: _r, ...rest }) => ({ ...rest, runtimes: [] }));
  }
  override async threads() {
    const base = await super.threads();
    return [...this.extraThreads.map((t) => ({ ...t, seq: 1 })), ...base];
  }
  override async thread(id: string) {
    const extra = this.extraThreads.find((t) => t.id === id);
    if (extra) {
      return {
        summary: extra,
        run: null,
        queued: [],
        details: { pullRequests: [], servers: [], scripts: [], previousAgents: 0 },
        seq: 1,
      };
    }
    return super.thread(id);
  }
  override async timeline(id: string, count: number, cursor?: Parameters<FakeDataSource["timeline"]>[2]) {
    if (this.extraThreads.some((t) => t.id === id)) return [];
    return super.timeline(id, count, cursor);
  }
  async readAttachment(threadId: string, _itemId: string, attachmentId: string) {
    // Distinct valid 1x1 PNG bytes per thread so each creates a unique SHA-256 cache/handle entry
    const copy = new Uint8Array(PNG_1X1.length + threadId.length + attachmentId.length);
    copy.set(PNG_1X1, 0);
    for (let i = 0; i < threadId.length; i++) copy[PNG_1X1.length + i] = threadId.charCodeAt(i);
    for (let i = 0; i < attachmentId.length; i++) copy[PNG_1X1.length + threadId.length + i] = attachmentId.charCodeAt(i);
    return { bytes: copy, name: `${threadId}.png`, mime: "image/png" };
  }
}

test("lowLimit unifies threshold to remaining <= LOW_REMAINING (used >= 0.85)", async () => {
  const source = new DietSource({ connectDelayMs: 0 });
  const now = Date.now();
  let used = 0.849;
  const setUsage = (nextUsed: number) => {
    used = nextUsed;
    source.customStatus = {
      running: [],
      waiting: [],
      accounts: [
        {
          account: "acc-test",
          runtime: "Codex",
          label: "账号 1",
          plan: "Pro",
          machines: ["dev-vm"],
          billing: "window",
          limited: null,
          windows: [{ window: "five_hour", lengthMin: 300, used, resetAt: now + 3600_000 }],
          updatedAt: now,
        },
      ],
    };
  };
  setUsage(0.849);
  const store = createStore(source);
  try {
    await store.load();
    // 1 - 0.849 = 0.151 > LOW_REMAINING (0.15) -> not low
    expect(1 - 0.849).toBeGreaterThan(LOW_REMAINING);
    expect(store.lowLimit()).toBeNull();

    // 1 - 0.85 (0.15000000000000002) matches LOW_REMAINING (0.15) with IEEE-754 epsilon -> triggers lowLimit
    setUsage(0.85);
    source.publish({ type: "thread", summary: (await source.threads())[0]!, seq: 999 });
    expect(store.lowLimit()).not.toBeNull();
    expect(store.lowLimit()!.remaining).toBeLessThanOrEqual(LOW_REMAINING + 1e-9);
  } finally {
    store.dispose();
  }
});

test("streaming throttle coalesces bursts at ~50ms, keeps displayItems idle on text/reasoning deltas, and flushes immediately on turn end", async () => {
  // Simulate a real 60Hz display link BEFORE createStore() so store sees it as the native RAF (usesCustomRaf() === false).
  const origRaf = globalThis.requestAnimationFrame;
  const rafTimers = new Set<ReturnType<typeof setTimeout>>();
  globalThis.requestAnimationFrame = ((cb: (time: number) => void) => {
    const id = setTimeout(() => {
      rafTimers.delete(id);
      cb(Date.now());
    }, 16);
    rafTimers.add(id);
    return id as unknown as number;
  }) as typeof globalThis.requestAnimationFrame;

  const source = new DietSource({ connectDelayMs: 0 });
  const store = createStore(source);
  try {
    await store.load();
    await store.select("t-sync");

    // Start a run + streaming assistant item + initial reasoning thought row
    source.publish({ type: "turn", threadId: "t-sync", run: "run-diet", seq: 200 });
    const rec: TimelineRecord = {
      threadId: "t-sync",
      position: { epoch: 0, seq: 201 },
      seq: 201,
      item: { kind: "assistant", id: "msg-diet", md: "", streaming: true },
    };
    source.publish({ type: "item", ...rec });
    source.publish({ type: "reasoning", threadId: "t-sync", itemId: "rsn-diet", text: "step 0", summary: [], streaming: true });
    source.publish({ type: "delta", threadId: "t-sync", itemId: "msg-diet", text: "hello" });

    // Leading paint flushes on first RAF (~16ms)
    await new Promise((r) => setTimeout(r, 30));
    expect(store.liveFor("msg-diet")?.md).toBe("hello");
    expect(store.reasoning().get("rsn-diet")?.text).toBe("step 0");

    // Count live updates and displayItems recomputes during a burst of 15 deltas
    let displayRecomputes = 0;
    const stopDisplayEffect: unknown = effect(() => {
      store.displayItems();
      displayRecomputes++;
    });
    let liveUpdates = 0;
    const stopLiveEffect: unknown = effect(() => {
      store.liveFor("msg-diet")?.md;
      liveUpdates++;
    });
    const baselineDisplay = displayRecomputes;
    const baselineLive = liveUpdates;

    // Emit 10 deltas immediately after the leading flush: they coalesce into 1 single flush at ~50ms
    for (let i = 1; i <= 10; i++) {
      source.publish({ type: "delta", threadId: "t-sync", itemId: "msg-diet", text: ` ${i}` });
      source.publish({ type: "reasoning", threadId: "t-sync", itemId: "rsn-diet", text: `step ${i}`, summary: [], streaming: true });
    }
    // Still inside the 50ms coalescing window: buffered instead of flushing 10 times!
    expect(store.liveFor("msg-diet")?.md).toBe("hello");
    expect(liveUpdates).toBe(baselineLive);
    expect(displayRecomputes).toBe(baselineDisplay);

    // After ~75ms, the 50ms timer + RAF coalesces all 10 deltas into ONE update with zero displayItems recomputes!
    await new Promise((r) => setTimeout(r, 85));
    expect(store.liveFor("msg-diet")?.md).toBe("hello 1 2 3 4 5 6 7 8 9 10");
    expect(store.reasoning().get("rsn-diet")?.text).toBe("step 10");
    expect(liveUpdates).toBe(baselineLive + 1);
    expect(displayRecomputes).toBe(baselineDisplay);

    // Emit another burst and end the turn immediately: MUST flush synchronously without waiting 50ms!
    for (let i = 11; i <= 15; i++) {
      source.publish({ type: "delta", threadId: "t-sync", itemId: "msg-diet", text: ` ${i}` });
      source.publish({ type: "reasoning", threadId: "t-sync", itemId: "rsn-diet", text: `step ${i}`, summary: [], streaming: true });
    }
    expect(store.liveFor("msg-diet")?.md).toBe("hello 1 2 3 4 5 6 7 8 9 10");

    source.publish({ type: "turn", threadId: "t-sync", run: null, seq: 202 });
    expect(store.liveFor("msg-diet")?.md).toBe("hello 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15");
    expect(store.reasoning().get("rsn-diet")?.text).toBe("step 15");
    expect(store.reasoning().get("rsn-diet")?.streaming).toBe(false);

    if (typeof stopDisplayEffect === "function") stopDisplayEffect();
    if (typeof stopLiveEffect === "function") stopLiveEffect();
  } finally {
    for (const id of rafTimers) clearTimeout(id);
    store.dispose();
    globalThis.requestAnimationFrame = origRaf;
  }
});

test("switching across >5 threads evicts cold ObjectURL liveHandles and retireThread prunes cards and handles", async () => {
  const source = new DietSource({ connectDelayMs: 0 });
  const now = Date.now();
  for (let i = 0; i < 7; i++) {
    source.extraThreads.push({
      id: `t-diet-${i}`,
      title: `Diet Thread ${i}`,
      location: {
        machineId: "dev-vm",
        runtime: "Codex",
        project: "demo",
        path: "/tmp/demo",
        model: "gpt-5",
        branch: "main",
        mode: "自动",
      },
      updatedAt: now + i * 1000,
      badge: null,
      messageCount: 1,
      waiting: [],
      subtasks: [],
    });
  }

  const revoked: string[] = [];
  const origRevoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = ((u: string) => {
    revoked.push(u);
    origRevoke(u);
  }) as typeof URL.revokeObjectURL;

  const store = createStore(source);
  try {
    await store.load();
    for (let i = 0; i < 7; i++) {
      const tid = `t-diet-${i}`;
      await store.select(tid);
      store.setCard(`card-${i}`, { draft: `note-${i}` });
      const loaded = await store.resources.loadRasterImage({
        kind: "attachment",
        threadId: tid,
        itemId: `itm-${i}`,
        attachmentId: `att-${i}`,
        name: `${tid}.png`,
      });
      expect(loaded.phase).toBe("ready");
    }

    // Top-5 hot preview threads cap kept liveHandles <= 5 and revoked threads 0 and 1!
    expect(store.resources.liveHandleCount()).toBeLessThanOrEqual(5);
    expect(revoked.length).toBeGreaterThanOrEqual(2);
    // Encrypted cache still keeps entries for fast re-open
    expect(store.resources.cache.entryCount()).toBe(7);

    // Retiring a hot thread clears its card state AND its resource handle/cache entry
    expect(store.card("card-6", "draft", "")).toBe("note-6");
    source.publish({ type: "thread-deleted", threadId: "t-diet-6" });
    expect(store.card("card-6", "draft", "")).toBe("");
    expect(store.resources.liveHandleCount()).toBeLessThanOrEqual(4);
  } finally {
    URL.revokeObjectURL = origRevoke;
    store.dispose();
  }
});

test("ResourceImages toImageViewState strips raw Uint8Array bytes from ready state while preserving byteLength", () => {
  const ready: ResourceLoadState = {
    phase: "ready",
    bytes: new Uint8Array(1024),
    digest: "abc",
    mime: "image/png",
    name: "chart.png",
    width: 100,
    height: 80,
    magic: { kind: "raster", mime: "image/png", width: 100, height: 80 },
    version: "fixed",
  };
  const view = toImageViewState(ready);
  expect(view.phase).toBe("ready");
  expect("bytes" in view).toBe(false);
  if (view.phase === "ready") {
    expect(view.byteLength).toBe(1024);
    expect(view.width).toBe(100);
    expect(view.height).toBe(80);
  }
});
