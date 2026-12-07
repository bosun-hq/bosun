import { expect, test } from "bun:test";
import { openClaudeAdapter } from "../../apps/bosund/src/adapters/claude/adapter.ts";
import { fakeQueryFn, sdk } from "../../apps/bosund/src/adapters/claude/fake-query.ts";
import type { AdapterConfig } from "../../apps/bosund/src/adapters/types.ts";
import { fixture, TestClient, until } from "../../apps/bosund/src/testing/e2e.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A Claude parent with one child on a remote machine whose final acknowledgement the test sends. */
async function remoteChild(f: Fixture, holdParent = false) {
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  const releaseParent = Promise.withResolvers<void>();
  let mcp: AdapterConfig["taskMcp"];
  let now = Date.now();
  const provider = fakeQueryFn(async (q, index) => {
    const message = (await q.nextInput())!;
    const session = (q.options.resume ?? q.options.sessionId)!;
    q.emit(sdk.init(session));
    if (index === 0) await releaseParent.promise;
    else q.emit(sdk.assistant("reply", [sdk.text("received: " + message.message.content)], { session }));
    q.emit({ ...sdk.result({ uuids: [message.uuid!] }), session_id: session });
  });
  const options = {
    now: () => now,
    taskMcp: {
      targets: () => [{
        device: f.peer.device, name: "fixture", online: true, lastSeen: 1,
        projects: [{ id: f.project.id, name: "fixture" }],
        runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept" as const,
      }],
      cap: () => "auto" as const,
    },
    openAdapter: async (_info: unknown, config: AdapterConfig) => {
      mcp = config.taskMcp;
      return openClaudeAdapter({ ...config, mode: "full_access", modeCap: "full_access", query: provider.fn });
    },
  };
  await peer.connect();
  const source = await f.bosund(options);
  const thread = await f.createThread("claude", { mode: "auto" });
  expect(await f.client.call({ op: "send", thread, text: "parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => !!source.store.nativeSession(thread, "claude")?.initialized, 3000, "initialized native session");
  const native = source.store.nativeSession(thread, "claude")!.native;
  const spawned = await mcp!.call("spawn_task", {
    target: f.peer.device, project: f.project.id, runtime: "codex", text: "fixture child",
  }, 1, new AbortController().signal);
  const { task, attempt } = JSON.parse(spawned.content[0]!.text) as { task: string; attempt: string };
  for (const state of ["accepted", "running"]) {
    expect(await peer.call({ op: "task_ack", task, attempt, state })).toMatchObject({ outcome: "accepted" });
  }
  if (!holdParent) {
    releaseParent.resolve();
    await until(() => !source.bosund.threads.get(thread)?.activeRun, 3000, "parent turn finished");
  }
  const finish = async (result: string) =>
    expect(await peer.call({ op: "task_ack", task, attempt, state: "done", result })).toMatchObject({ outcome: "accepted" });
  const item = "itm_task_result_" + attempt;
  return {
    peer, source, options, thread, native, task, attempt, item, provider, finish,
    mcp: () => mcp!,
    advance: (ms: number) => { now += ms; },
    release: () => releaseParent.resolve(),
  };
}

const keptEffect = (journal: Awaited<ReturnType<Fixture["bosund"]>>["bosund"]["subtasks"]["journal"], attempt: string) =>
  journal.effects(500).some(({ effect }) => effect.kind === "result" && effect.id.attempt === attempt);

const deliveredResults = (store: Awaited<ReturnType<Fixture["bosund"]>>["store"], thread: string, item: string) =>
  store.items(thread, "user_message", "completed").filter(body => body.item === item || body.item.startsWith(item + "_"));

const receipts = (store: Awaited<ReturnType<Fixture["bosund"]>>["store"], thread: string) =>
  store.items(thread, "notice").filter(body => body.data.code === "task_result_delivered");

test("a result for a parent whose runtime is not loaded waits and is delivered once the runtime opens", async () => {
  const f = await fixture({ signedRelay: true });
  let t: Awaited<ReturnType<typeof remoteChild>> | undefined;
  try {
    t = await remoteChild(f);
    const { bosund, store } = t.source;
    const runtime = bosund.threads.get(t.thread)!;
    bosund.threads.delete(t.thread);
    await t.finish("finished while unloaded");
    await until(() => bosund.subtasks.journal.parent(t!.attempt)?.state === "done", 3000, "terminal child result");
    await Bun.sleep(1_200); // At least one effect pass runs while the runtime is absent.
    expect(keptEffect(bosund.subtasks.journal, t.attempt)).toBe(true);
    expect(bosund.subtasks.journal.resultDelivery(t.attempt)).toBeUndefined();
    expect(store.item(t.thread, t.item)).toBeNull();

    bosund.threads.set(t.thread, runtime);
    await f.client.waitFor(t.thread, body => body.data.code === "task_result_delivered", "result delivered after load");
    expect(f.client.items(t.thread).find(body => body.item === t!.task)).toMatchObject({ data: { state: "done" } });
    const delivered = deliveredResults(store, t.thread, t.item);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.data.text).toBe(`[result of ${t.task}]\nfinished while unloaded`);
    expect(bosund.subtasks.journal.resultDelivery(t.attempt)).toBe("delivered");
    expect(keptEffect(bosund.subtasks.journal, t.attempt)).toBe(false);
    await Bun.sleep(300);
    expect(receipts(store, t.thread)).toHaveLength(1);
    expect(t.provider.calls).toHaveLength(2);
  } finally {
    t?.release();
    t?.peer.disconnect();
    await f.cleanup();
  }
}, 15_000);

test("a result kept for an unloaded parent survives a daemon restart and is delivered once", async () => {
  const f = await fixture({ signedRelay: true });
  let t: Awaited<ReturnType<typeof remoteChild>> | undefined;
  try {
    t = await remoteChild(f);
    const { bosund, store } = t.source;
    const runtime = bosund.threads.get(t.thread)!;
    bosund.threads.delete(t.thread);
    await t.finish("finished before restart");
    await until(() => bosund.subtasks.journal.parent(t!.attempt)?.state === "done", 3000, "terminal child result");
    await Bun.sleep(1_200);
    expect(keptEffect(bosund.subtasks.journal, t.attempt)).toBe(true);
    await bosund.stop();
    await runtime.close();
    store.close();

    const recovered = await f.bosund(t.options);
    await f.client.waitFor(t.thread, body => body.data.code === "task_result_delivered", "result delivered after restart");
    expect(t.provider.calls.at(-1)?.options.resume).toBe(t.native);
    const delivered = deliveredResults(recovered.store, t.thread, t.item);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.data.text).toBe(`[result of ${t.task}]\nfinished before restart`);
    expect(recovered.bosund.subtasks.journal.resultDelivery(t.attempt)).toBe("delivered");
    await Bun.sleep(300);
    expect(receipts(recovered.store, t.thread)).toHaveLength(1);
  } finally {
    t?.release();
    t?.peer.disconnect();
    await f.cleanup();
  }
}, 20_000);

test.each([true, false])("a replaced session gets the result once (original session recorded: %s)", async recorded => {
  const f = await fixture({ signedRelay: true });
  let t: Awaited<ReturnType<typeof remoteChild>> | undefined;
  try {
    t = await remoteChild(f);
    const { bosund, store } = t.source;
    if (!recorded) {
      const row = bosund.subtasks.journal.parent(t.attempt)!;
      delete row.delegation!.deliverySession;
      bosund.subtasks.journal.putParent(row);
    }
    expect(await f.client.call({ op: "session_restart", thread: t.thread })).toMatchObject({ outcome: "accepted" });
    await until(() => store.sessionReplacement(t!.thread) === null, 3000, "replacement settled");
    await t.finish("finished after the session changed");
    await f.client.waitFor(t.thread, body => body.data.code === "task_result_delivered", "result delivered to the new session");
    const last = t.provider.calls.at(-1)!;
    expect(last.options.resume ?? last.options.sessionId).not.toBe(t.native);
    const delivered = deliveredResults(store, t.thread, t.item);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.data.text).toBe(`[result of ${t.task}]\nfinished after the session changed`);
    expect(bosund.subtasks.journal.resultDelivery(t.attempt)).toBe("delivered");
    expect(keptEffect(bosund.subtasks.journal, t.attempt)).toBe(false);
    await Bun.sleep(300);
    expect(receipts(store, t.thread)).toHaveLength(1);
  } finally {
    t?.release();
    t?.peer.disconnect();
    await f.cleanup();
  }
}, 15_000);

test("a result task_status already claimed while the parent was unloaded is not injected as well", async () => {
  const f = await fixture({ signedRelay: true });
  let t: Awaited<ReturnType<typeof remoteChild>> | undefined;
  try {
    t = await remoteChild(f, true);
    const { bosund, store } = t.source;
    const runtime = bosund.threads.get(t.thread)!;
    bosund.threads.delete(t.thread);
    await t.finish("read by the agent");
    await until(() => bosund.subtasks.journal.parent(t!.attempt)?.state === "done", 3000, "terminal child result");
    const status = await t.mcp().call("task_status", { tasks: [t.task] }, 2, new AbortController().signal);
    expect(JSON.parse(status.content[0]!.text).tasks[0]).toMatchObject({ result: "read by the agent" });
    expect(bosund.subtasks.journal.resultDelivery(t.attempt)).toBe("claimed");

    bosund.threads.set(t.thread, runtime);
    t.release();
    await until(() => !runtime.activeRun, 3000, "parent turn finished");
    await Bun.sleep(1_500);
    expect(bosund.subtasks.journal.resultDelivery(t.attempt)).not.toBe("delivered");
    expect(store.items(t.thread, "user_message").filter(body => body.item.startsWith(t!.item))).toEqual([]);
    expect(t.provider.calls).toHaveLength(1);
  } finally {
    t?.release();
    t?.peer.disconnect();
    await f.cleanup();
  }
}, 15_000);

test("a resumed result stays durable when the runtime cannot queue it", async () => {
  const f = await fixture({ signedRelay: true });
  let t: Awaited<ReturnType<typeof remoteChild>> | undefined;
  try {
    t = await remoteChild(f);
    const { bosund, store } = t.source;
    const runtime = bosund.threads.get(t.thread)!;
    const queue = runtime.queueTaskResult.bind(runtime);
    const resumed = Promise.withResolvers<void>();
    const resume = runtime.resumeTaskResultSession.bind(runtime);
    runtime.queueTaskResult = () => false;
    runtime.resumeTaskResultSession = async session => {
      const gen = await resume(session);
      expect(typeof gen).toBe("string");
      resumed.resolve();
      return gen;
    };
    await t.finish("queue temporarily unavailable");
    await resumed.promise;
    await Bun.sleep(0);
    expect(keptEffect(bosund.subtasks.journal, t.attempt)).toBe(true);
    expect(bosund.subtasks.journal.resultDelivery(t.attempt)).toBeUndefined();
    runtime.queueTaskResult = queue;
    t.advance(30_001);
    await f.client.waitFor(t.thread, body => body.data.code === "task_result_delivered", "retried result delivered");
    expect(deliveredResults(store, t.thread, t.item)).toHaveLength(1);
  } finally {
    t?.release();
    t?.peer.disconnect();
    await f.cleanup();
  }
}, 15_000);
