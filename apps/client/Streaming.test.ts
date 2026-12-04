// Store-level tests of a streaming reply: deltas and reasoning frames merge once per frame.
//   nsh test Streaming.test.ts
import { expect, test } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import type { DataEvent } from "./src/data/types";
import { createStore } from "./src/store";

const thread = "t-sync";

class Source extends FakeDataSource {
  notify?: (event: DataEvent) => void;
  override subscribe(listener: (event: DataEvent) => void) {
    this.notify = listener;
    return super.subscribe(listener);
  }
}

const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** A store on the fake source with `requestAnimationFrame` under the test's control. */
async function fixture(options: ConstructorParameters<typeof FakeDataSource>[0] = {}) {
  const source = new Source({ connectDelayMs: 0, ...options });
  const store = createStore(source);
  await store.load();
  await store.select(thread);
  const original = globalThis.requestAnimationFrame;
  let callback: ((time: number) => void) | undefined;
  let scheduled = 0;
  globalThis.requestAnimationFrame = (next) => { callback = next; scheduled++; return scheduled; };
  const [latest] = await source.timeline(thread, 1);
  let seq = 100;
  const position = { epoch: latest!.position.epoch, seq: latest!.position.seq + 1 };
  return {
    source, store, position,
    next: () => ++seq,
    frame: () => { const run = callback; callback = undefined; run?.(Date.now()); },
    scheduled: () => scheduled,
    restore: () => { globalThis.requestAnimationFrame = original; store.dispose(); },
  };
}

test("deltas of one frame reach the reply together, in order", async () => {
  const { source, store, position, next, frame, scheduled, restore } = await fixture();
  try {
    const item = { id: "reply", kind: "assistant" as const, md: "Hel", streaming: true };
    source.notify?.({ type: "item", threadId: thread, position, item, seq: next() });
    expect(store.live()).toEqual({ id: "reply", md: "Hel" });
    source.notify?.({ type: "delta", threadId: thread, itemId: "reply", text: "lo" });
    source.notify?.({ type: "delta", threadId: thread, itemId: "reply", text: " wor" });
    source.notify?.({ type: "delta", threadId: thread, itemId: "reply", text: "ld" });
    expect(scheduled()).toBe(1);
    expect(store.live()?.md).toBe("Hel");
    frame();
    expect(store.live()?.md).toBe("Hello world");
    // Another thread's deltas never reach this reply.
    source.notify?.({ type: "delta", threadId: "elsewhere", itemId: "reply", text: "!" });
    frame();
    expect(store.live()?.md).toBe("Hello world");
  } finally { restore(); }
});

test("reasoning frames show once per frame in a collapsed row before the reply", async () => {
  const { source, store, position, next, frame, scheduled, restore } = await fixture();
  try {
    const before = store.items().length;
    const frames = ["先看", "先看日志", "先看日志，再看签名"];
    for (const text of frames) {
      source.notify?.({ type: "reasoning", threadId: thread, itemId: "think", text, summary: [], streaming: true });
    }
    expect(scheduled()).toBe(1);
    expect(store.reasoning().size).toBe(0);
    frame();
    expect(store.reasoning().get("think")).toMatchObject({ text: frames[2]!, streaming: true });
    expect(store.items()).toHaveLength(before + 1);
    expect(store.items().at(-1)).toMatchObject({ kind: "worklog", id: "think", steps: [] });
    // The reply appears after the reasoning, not before it.
    source.notify?.({ type: "item", threadId: thread, position, seq: next(),
      item: { id: "reply", kind: "assistant", md: "好", streaming: true } });
    expect(store.items().slice(-2).map((item) => item.id)).toEqual(["think", "reply"]);
    // Once the runtime records the reasoning item, it replaces the unrecorded row.
    source.notify?.({ type: "item", threadId: thread, position: { ...position, seq: position.seq + 1 }, seq: next(),
      item: { id: "think", kind: "worklog", summary: frames[2]!, steps: [] } });
    expect(store.items().filter((item) => item.id === "think")).toHaveLength(1);
    // Another thread's reasoning is not shown.
    source.notify?.({ type: "reasoning", threadId: "elsewhere", itemId: "other", text: "x", summary: [], streaming: true });
    frame();
    expect(store.reasoning().has("other")).toBe(false);
    // The end of the turn ends the reasoning too.
    source.notify?.({ type: "turn", threadId: thread, run: null, seq: next() });
    expect(store.reasoning().get("think")?.streaming).toBe(false);
  } finally { restore(); }
});

test("a textless completion does not leave an empty reasoning placeholder", async () => {
  const { source, store, frame, restore } = await fixture();
  try {
    source.notify?.({ type: "reasoning", threadId: thread, itemId: "textless", text: "", summary: [], streaming: false });
    frame();
    expect(store.items().some(item => item.id === "textless")).toBe(false);
  } finally { restore(); }
});

test("a scripted reasoning streams before the reply on the fake source", async () => {
  const { store, restore } = await fixture({ tokensPerSecond: 400, reasoning: "先看日志，再看签名。" });
  // The fake agent streams on timers: use the real frame callback for this one.
  globalThis.requestAnimationFrame = (next) => { setTimeout(() => next(Date.now()), 0); return 0; };
  try {
    await store.submit("再确认一下");
    await until(() => store.reasoning().size === 1);
    const [id] = [...store.reasoning().keys()];
    await until(() => store.items().some((item) => item.kind === "assistant" && item.streaming));
    await until(() => !store.generating());
    expect(store.reasoning().get(id!)).toMatchObject({ text: "先看日志，再看签名。", streaming: false });
    // The row stays before the reply after the reply has ended.
    const ids = store.items().map((item) => item.id);
    const reply = store.items().findLast((item) => item.kind === "assistant")!;
    expect(reply).toMatchObject({ streaming: false });
    expect(ids.indexOf(id!)).toBeLessThan(ids.indexOf(reply.id));
  } finally { restore(); }
});
