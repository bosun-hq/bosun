// Store-level tests of what the person sees between Send and the reply: the local echo of the sent
// message (replaced by its record, never beside it), the working row and the stop button.
//   nsh test WorkingIndicator.test.ts
import { expect, test } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import type { DataEvent, PendingAttachment, QueuedMessage, ReplyTarget } from "./src/data/types";
import { createStore } from "./src/store";

const thread = "t-sync";
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

type Held = { text: string; prepared?: (item: string) => void; resolve: () => void; reject: (error: Error) => void };

/** A source whose commands wait for the test, the way a relay round trip does. */
class Source extends FakeDataSource {
  notify?: (event: DataEvent) => void;
  sends: Held[] = [];
  steers: Held[] = [];
  queues: Held[] = [];
  interrupts: string[] = [];
  override subscribe(listener: (event: DataEvent) => void) {
    this.notify = listener;
    return super.subscribe(listener);
  }
  private hold(into: Held[], text: string, prepared?: (item: string) => void) {
    return new Promise<void>((resolve, reject) => into.push({ text, prepared, resolve, reject }));
  }
  override sendMessage(_t: string, text: string, _a?: PendingAttachment[], _r?: unknown, prepared?: (item: string) => void) {
    prepared?.(`msg_${this.sends.length + 1}`);
    return this.hold(this.sends, text, prepared);
  }
  override steer(_t: string, text: string, _a?: PendingAttachment[], _e?: string | null, _r?: unknown, prepared?: (item: string) => void) {
    prepared?.(`msg_steer_${this.steers.length + 1}`);
    return this.hold(this.steers, text, prepared);
  }
  override queue(_t: string, text: string, _to?: ReplyTarget, _a?: PendingAttachment[], _r?: unknown, prepared?: (item: string) => void) {
    prepared?.(`q_${this.queues.length + 1}`);
    return this.hold(this.queues, text, prepared);
  }
  override async interrupt(id: string) { this.interrupts.push(id); }
}

async function fixture(options: ConstructorParameters<typeof FakeDataSource>[0] = {}) {
  const source = new Source({ connectDelayMs: 0, ...options });
  const store = createStore(source);
  await store.load();
  await store.select(thread);
  const original = globalThis.requestAnimationFrame;
  let callback: ((time: number) => void) | undefined;
  globalThis.requestAnimationFrame = (next) => { callback = next; return 1; };
  const [latest] = await source.timeline(thread, 1);
  let n = 0;
  const epoch = latest!.position.epoch;
  const base = latest!.position.seq;
  let seq = 1000;
  const emit = {
    item: (item: object, tentative = false) => {
      n++;
      source.notify?.({ type: "item", threadId: thread, position: { epoch, seq: base + n }, item: item as never, seq: ++seq, ...(tentative && { tentative: true as const }) });
    },
    turn: (run: string | null) => source.notify?.({ type: "turn", threadId: thread, run, seq: ++seq }),
    delta: (itemId: string, text: string) => source.notify?.({ type: "delta", threadId: thread, itemId, text }),
    queue: (queued: QueuedMessage[]) => source.notify?.({ type: "queue", threadId: thread, queued, seq: ++seq }),
  };
  return {
    source, store, emit,
    frame: () => { const run = callback; callback = undefined; run?.(Date.now()); },
    rows: () => store.displayItems(),
    mentions: (text: string) => store.displayItems().filter((item) => item.kind === "user" && item.md === text),
    restore: () => { globalThis.requestAnimationFrame = original; store.dispose(); },
  };
}

test("the sent message shows at once as pending with the working row and stop; its record replaces it", async () => {
  const f = await fixture();
  try {
    const { store, source, emit } = f;
    expect(store.working()).toBe(false);
    void store.submit("你好，介绍一下仓库").catch(() => {});
    // The same instant: quiet optimistic echo (no nag text), the working row after it, the stop button's state.
    const [echo] = f.mentions("你好，介绍一下仓库");
    expect(echo).toMatchObject({ kind: "user", deliveryStatus: "sending" });
    expect(echo!.kind === "user" ? echo!.meta : undefined).toBeUndefined();
    expect(f.rows().at(-1)).toEqual({ kind: "working", id: "working" });
    expect(f.rows().at(-2)).toBe(f.rows().find((item) => item.id === echo!.id));
    expect(store.working()).toBe(true);
    expect(store.generating()).toBe(false);
    // The source names the record's id before sending: the echo carries it.
    expect(echo!.id).toBe("msg_1");
    // The machine accepts: the echo stays quiet (no sync nag text), still no second row, working row stays steady.
    source.sends[0]!.resolve();
    await tick();
    expect(f.mentions("你好，介绍一下仓库")).toHaveLength(1);
    const [acceptedEcho] = f.mentions("你好，介绍一下仓库");
    expect(acceptedEcho).toMatchObject({ deliveryStatus: "accepted" });
    expect(acceptedEcho!.kind === "user" ? acceptedEcho!.meta : undefined).toBeUndefined();
    expect(f.rows().at(-1)?.kind).toBe("working");
    // The signed record arrives: the row is replaced in place, never shown twice.
    emit.item({ kind: "user", id: "msg_1", md: "你好，介绍一下仓库", meta: "来自这台 Mac · 10:02" });
    expect(f.mentions("你好，介绍一下仓库")).toHaveLength(1);
    expect(f.mentions("你好，介绍一下仓库")[0]).toMatchObject({ id: "msg_1", meta: "来自这台 Mac · 10:02" });
    expect(f.rows().at(-2)?.id).toBe("msg_1");
    expect(f.rows().at(-1)?.kind).toBe("working");
    // The run starts: still working, nothing streamed yet.
    emit.turn("run_1");
    expect(store.generating()).toBe(true);
    expect(f.rows().at(-1)?.kind).toBe("working");
    // The first token: the reply row replaces the working row, and carries the streaming marker's state.
    emit.item({ kind: "assistant", id: "reply", md: "", streaming: true });
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
    expect(f.rows().at(-1)).toMatchObject({ kind: "assistant", id: "reply" });
    expect(store.liveFor("reply")).toEqual({ id: "reply", md: "" });
    emit.delta("reply", "仓库里有");
    f.frame();
    expect(store.liveFor("reply")?.md).toBe("仓库里有");
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
    // The run ends: nothing is working any more.
    emit.item({ kind: "assistant", id: "reply", md: "仓库里有两个文件。", streaming: false });
    emit.turn(null);
    expect(store.working()).toBe(false);
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
  } finally { f.restore(); }
});

test("the run's last progress follows what it shows: records, streamed text, and nothing once it ends", async () => {
  const f = await fixture();
  try {
    const { store, source, emit } = f;
    expect(store.quietRunSince()).toBeNull();
    void store.submit("跑一下全量测试").catch(() => {});
    source.sends[0]!.resolve();
    await tick();
    emit.item({ kind: "user", id: "msg_1", md: "跑一下全量测试", meta: "来自这台 Mac · 10:02" });
    // No run yet: nothing can be quiet.
    expect(store.quietRunSince()).toBeNull();
    emit.turn("run_1");
    const started = store.quietRunSince();
    expect(started).not.toBeNull();
    expect(started!).toBeLessThanOrEqual(Date.now());
    await tick();
    // A new record the timeline shows is progress.
    emit.item({ kind: "assistant", id: "reply", md: "", streaming: true });
    const recorded = store.quietRunSince();
    expect(recorded!).toBeGreaterThan(started!);
    await tick();
    // So is streamed text.
    emit.delta("reply", "我先看一下");
    expect(store.quietRunSince()!).toBeGreaterThan(recorded!);
    // The run ends: the line has nothing to say.
    emit.item({ kind: "assistant", id: "reply", md: "我先看一下。", streaming: false });
    emit.turn(null);
    expect(store.quietRunSince()).toBeNull();
  } finally { f.restore(); }
});

test("a reply that never records the id is still matched by its text, once", async () => {
  const fake = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 200 });
  const store = createStore(fake);
  try {
    await store.load();
    await store.select(thread);
    await store.submit("再确认一下退款回调");
    // The fake source records the message the moment it is sent, under an id of its own.
    const rows = store.items().filter((item) => item.kind === "user" && item.md === "再确认一下退款回调");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind === "user" && rows[0]!.meta).not.toBe("正在发送…");
    expect(store.working()).toBe(true);
    // The reply's first row ends the wait.
    expect(store.displayItems().some((item) => item.kind === "working")).toBe(false);
  } finally { store.dispose(); }
});

test("a failed send keeps the row, marks it failed, ends the indicator and gives the text back", async () => {
  const f = await fixture();
  try {
    const { store, source } = f;
    let failure: unknown;
    store.draft.set("这条会失败");
    void store.submit(store.draft()).catch((error) => { failure = error; });
    expect(f.mentions("这条会失败")).toHaveLength(1);
    expect(store.working()).toBe(true);
    source.sends[0]!.reject(new Error("relay refused"));
    await tick();
    expect(failure instanceof Error).toBe(true);
    const [row] = f.mentions("这条会失败");
    expect(row).toMatchObject({ meta: "未能发送 · 文字已放回输入框" });
    expect(store.draft()).toBe("这条会失败");
    expect(store.working()).toBe(false);
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
    // Sending the restored text again replaces the failed row cleanly with a quiet optimistic echo.
    void store.submit(store.draft()).catch(() => {});
    expect(f.mentions("这条会失败")).toHaveLength(1);
    const [retried] = f.mentions("这条会失败");
    expect(retried).toMatchObject({ deliveryStatus: "sending" });
    expect(retried!.kind === "user" ? retried!.meta : undefined).toBeUndefined();
    expect(store.working()).toBe(true);
  } finally { f.restore(); }
});

test("a steer shows at once as an 插话 row and its record replaces it by id", async () => {
  const f = await fixture();
  try {
    const { store, source, emit } = f;
    emit.item({ kind: "assistant", id: "r1", md: "先看日志", streaming: true });
    emit.turn("r1");
    expect(store.generating()).toBe(true);
    void store.submit("顺便看下签名").catch(() => {});
    expect(source.steers).toHaveLength(1);
    const [steerEcho] = f.mentions("顺便看下签名");
    expect(steerEcho).toMatchObject({ id: "msg_steer_1", steer: true, deliveryStatus: "sending" });
    expect(steerEcho!.kind === "user" ? steerEcho!.meta : undefined).toBeUndefined();
    emit.item({ kind: "user", id: "msg_steer_1", md: "顺便看下签名", steer: true, meta: "插话 · 已送达当前回合 · 10:05" });
    expect(f.mentions("顺便看下签名")).toHaveLength(1);
    expect(f.mentions("顺便看下签名")[0]).toMatchObject({ meta: "插话 · 已送达当前回合 · 10:05" });
  } finally { f.restore(); }
});

test("a queued message shows in the queued list at once and the queue update replaces it", async () => {
  const f = await fixture();
  try {
    const { store, source, emit } = f;
    emit.item({ kind: "assistant", id: "r1", md: "先看日志", streaming: true });
    emit.turn("r1");
    void store.submitAlternate("等这轮结束再发").catch(() => {});
    expect(source.queues).toHaveLength(1);
    expect(store.queuedEchoes().map((q) => q.md)).toEqual(["等这轮结束再发"]);
    // Not in the timeline: a queued message is not a record yet.
    expect(f.mentions("等这轮结束再发")).toHaveLength(0);
    source.queues[0]!.resolve();
    await tick();
    expect(store.queuedEchoes()).toHaveLength(1);
    emit.queue([{ id: "q_1", text: "等这轮结束再发" }]);
    expect(store.queuedEchoes()).toHaveLength(0);
    expect(store.queued().map((q) => q.text)).toEqual(["等这轮结束再发"]);
  } finally { f.restore(); }
});

test("stop pressed before the run is known goes out when the run starts", async () => {
  const f = await fixture();
  try {
    const { store, source, emit } = f;
    void store.submit("开始").catch(() => {});
    expect(store.working()).toBe(true);
    await store.interrupt();
    expect(source.interrupts).toEqual([]);
    emit.turn("run_9");
    expect(source.interrupts).toEqual([thread]);
  } finally { f.restore(); }
});

test("the working row stays quiet while a tool runs, returns once settled, and hides while waiting on the person", async () => {
  const f = await fixture();
  try {
    const { store, emit } = f;
    emit.item({ kind: "assistant", id: "a-done", md: "我跑几条命令。", streaming: false });
    // No run: nothing is working.
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
    emit.turn("run_2");
    // A run, the last row is complete and nothing new has arrived.
    expect(f.rows().at(-1)?.kind).toBe("working");
    // A running tool call renders its own live indicator; never stack a duplicate bottom "• 思考中".
    emit.item({ kind: "tools", id: "tools-1", calls: [{ id: "c1", status: "running", summary: "运行 pytest", duration: "" }] });
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
    // The call finished: now the working indicator appears cleanly below the settled row while the agent thinks next.
    emit.item({ kind: "tools", id: "tools-1", calls: [{ id: "c1", status: "ok", summary: "运行 pytest", duration: "12s" }] });
    expect(f.rows().at(-1)).toEqual({ kind: "working", id: "working" });
    // An approval waiting on the person is not working.
    emit.item({ kind: "approval", id: "ap-1", state: "pending" });
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
    emit.item({ kind: "approval", id: "ap-1", state: "approved" });
    expect(f.rows().at(-1)?.kind).toBe("working");
    // A question waiting on the person, and then answered.
    emit.item({ kind: "question", id: "qn-1", state: "waiting" });
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
    emit.item({ kind: "question", id: "qn-1", state: "answered" });
    expect(f.rows().at(-1)?.kind).toBe("working");
    // The run ends: nothing is working any more.
    emit.turn(null);
    expect(store.working()).toBe(false);
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
  } finally { f.restore(); }
});

test("a signed live frame (a tentative streaming item, then deltas) ends the indicator and fills in", async () => {
  const f = await fixture();
  try {
    const { store, emit } = f;
    void store.submit("流式").catch(() => {});
    f.source.sends[0]!.resolve();
    emit.item({ kind: "user", id: "msg_1", md: "流式" });
    emit.turn("run_4");
    expect(f.rows().at(-1)?.kind).toBe("working");
    // The data layer shows the item before its first delta, as #310's live projection does.
    emit.item({ kind: "assistant", id: "live2", md: "", streaming: true }, true);
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
    emit.delta("live2", "你");
    emit.delta("live2", "好");
    f.frame();
    expect(store.liveFor("live2")?.md).toBe("你好");
    // Reasoning frames end the wait too.
    expect(f.rows().some((item) => item.kind === "working")).toBe(false);
  } finally { f.restore(); }
});

test("text and reasoning frames render as they arrive, merged once per frame", async () => {
  const f = await fixture();
  try {
    const { store, source, emit } = f;
    emit.turn("run_3");
    emit.item({ kind: "assistant", id: "live", md: "", streaming: true });
    for (const piece of ["一", "二", "三"]) emit.delta("live", piece);
    // Nothing waits for the whole item: the frame shows what has arrived.
    f.frame();
    expect(store.liveFor("live")?.md).toBe("一二三");
    source.notify?.({ type: "reasoning", threadId: thread, itemId: "think", text: "先看", summary: [], streaming: true });
    source.notify?.({ type: "reasoning", threadId: thread, itemId: "think", text: "先看日志", summary: [], streaming: true });
    f.frame();
    expect(store.reasoning().get("think")).toMatchObject({ text: "先看日志", streaming: true });
    emit.delta("live", "四");
    f.frame();
    expect(store.liveFor("live")?.md).toBe("一二三四");
  } finally { f.restore(); }
});

test("5 consecutive Enter sends during cold-start clear the draft immediately and enqueue messages 2-5 with zero wait", async () => {
  const f = await fixture();
  try {
    const { store, source } = f;
    expect(store.working()).toBe(false);
    expect(store.generating()).toBe(false);

    // Fire 5 messages back-to-back via submit() while Message 1's cold-start send is still awaiting daemon ACK.
    for (let i = 1; i <= 5; i++) {
      const text = `连续消息 ${i}`;
      store.draft.set(text);
      void store.submit(text).catch(() => {});
      // Draft clears synchronously on every single press.
      expect(store.draft()).toBe("");
      expect(store.heldNotice()).toBeNull();
    }

    // Message 1 went via sendMessage; Messages 2..5 went immediately via queue (no StaleRunError, no wait).
    expect(source.sends.map((s) => s.text)).toEqual(["连续消息 1"]);
    expect(source.steers).toEqual([]);
    expect(source.queues.map((q) => q.text)).toEqual(["连续消息 2", "连续消息 3", "连续消息 4", "连续消息 5"]);
    expect(store.working()).toBe(true);
    expect(store.generating()).toBe(false);
    expect(f.mentions("连续消息 1")).toHaveLength(1);
    expect(store.queuedEchoes().map((q) => q.md)).toEqual(["连续消息 2", "连续消息 3", "连续消息 4", "连续消息 5"]);
  } finally { f.restore(); }
});
