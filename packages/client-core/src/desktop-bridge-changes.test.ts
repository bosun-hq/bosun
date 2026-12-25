import { expect, test } from "bun:test";
import { DesktopBridgeDataSource } from "./desktop-bridge.ts";

const message = (id: string, markdown: string) =>
  ({ kind: "assistant_message", id, markdown, streaming: false, interrupted: false, model: null, ts_ms: 1 });
const summary = (id: string, title: string) => ({
  id, title, machineId: "dev_m1", machineName: "Mac", runtime: "claude", permissionMode: "auto_edit", workspaceMode: "shared", badge: "done",
  unreadCount: 0, pendingAttentionCount: 0, pinned: false, archived: false, preview: "", updatedAtMs: 1,
});
const detail = (id: string, title: string, timeline: object[], kept = 0) =>
  ({ summary: summary(id, title), timeline, kept, isRunning: false, queuedMessages: [] });
const quiet = { state: {}, stateGone: [], threadDetails: {}, threadsGone: [], artifactPreviews: {} };

/** A host whose event stream sends what the test writes. */
function host() {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const actions: { follows: boolean }[] = [];
  let look = 0;
  const bridge = new DesktopBridgeDataSource({ baseUrl: "http://127.0.0.1:45678", token: "test_token", client: "bosun-desktop" }, undefined, {
    fetchImpl: async (input, init) => {
      if (String(input).endsWith("/events")) {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller); } }));
      }
      if (String(input).endsWith("/state")) return new Response("", { status: 503 });
      const follows = new Headers(init?.headers).has("X-Bosun-Follows");
      actions.push({ follows });
      return Response.json({ ok: true, outcome: { kind: "ok" }, look: ++look });
    },
  });
  const say = (changes: object, pieces = 1) => {
    const text = `event: state\ndata: ${JSON.stringify({ look: ++look, ...quiet, ...changes })}\n\n`;
    const size = Math.ceil(text.length / pieces);
    for (let at = 0; at < text.length; at += size) streams.at(-1)!.enqueue(new TextEncoder().encode(text.slice(at, at + size)));
  };
  const texts = (thread: string) => bridge.thread(thread)?.items.map(item => (item as { md?: string }).md);
  return { bridge, streams, actions, say, texts };
}

const full = {
  full: true,
  state: { connectionState: "connected", authState: "signed_out", machines: [], projects: [], toasts: [], threads: [summary("thr_1", "One"), summary("thr_2", "Two")] },
  threadDetails: { thr_1: detail("thr_1", "One", [message("a", "first"), message("b", "sec")]), thr_2: detail("thr_2", "Two", [message("c", "other")]) },
};

async function settled(check: () => void) {
  for (let n = 0; n < 200; n++) {
    try { return check(); } catch { await Bun.sleep(5); }
  }
  check();
}

test("the page puts what changed into what it has", async () => {
  const { bridge, streams, say, texts } = host();
  await settled(() => expect(streams).toHaveLength(1));
  say(full, 40);
  await settled(() => expect(texts("thr_1")).toEqual(["first", "sec"]));

  say({ threadDetails: { thr_1: detail("thr_1", "One", [message("b", "second"), message("d", "third")], 1) } }, 7);
  await settled(() => expect(texts("thr_1")).toEqual(["first", "second", "third"]));
  expect(texts("thr_2")).toEqual(["other"]);
  expect(bridge.connection()).toBe("connected");

  // A new name comes with the list alone.
  say({ state: { threads: [summary("thr_1", "Renamed"), summary("thr_2", "Two")] } });
  await settled(() => expect(bridge.thread("thr_1")!.summary.title).toBe("Renamed"));
  expect(texts("thr_1")).toEqual(["first", "second", "third"]);

  say({ threadsGone: ["thr_2"], stateGone: ["toasts"] });
  await settled(() => expect(bridge.thread("thr_2")).toBeUndefined());
  bridge.close();
});

test("an action is done when the page shows its outcome", async () => {
  const { bridge, streams, actions, say, texts } = host();
  await settled(() => expect(streams).toHaveLength(1));
  say(full);
  await settled(() => expect(texts("thr_1")).toHaveLength(2));
  let done = false;
  const read = bridge.markThreadRead("thr_1").then(() => { done = true; });
  await settled(() => expect(actions).toEqual([{ follows: true }]));
  await Bun.sleep(30);
  expect(done).toBe(false);
  say({});
  await read;
  expect(done).toBe(true);
  bridge.close();
});

test("a change that does not fit makes the page ask for everything again", async () => {
  const { bridge, streams, say, texts } = host();
  await settled(() => expect(streams).toHaveLength(1));
  say(full);
  await settled(() => expect(texts("thr_1")).toHaveLength(2));
  say({ threadDetails: { thr_1: detail("thr_1", "One", [message("z", "last")], 9) } });
  await Bun.sleep(1700);
  expect(streams).toHaveLength(2);
  say(full);
  await settled(() => expect(texts("thr_1")).toEqual(["first", "sec"]));
  bridge.close();
});
