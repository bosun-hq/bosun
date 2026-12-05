import { expect, test } from "bun:test";
import { openClaudeAdapter } from "../../apps/bosund/src/adapters/claude/adapter.ts";
import { fakeQueryFn, sdk } from "../../apps/bosund/src/adapters/claude/fake-query.ts";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import type { AdapterConfig } from "../../apps/bosund/src/adapters/types.ts";
import { fixture, TestClient, until } from "../../apps/bosund/src/testing/e2e.ts";

for (const scenario of ["receipt", "uncertain", "reassigned"] as const) {
  test(`Claude result injection: ${scenario}`, async () => {
    const f = await fixture({ signedRelay: true });
    const releaseParent = Promise.withResolvers<void>();
    const releaseResult = Promise.withResolvers<void>();
    let mcp: AdapterConfig["taskMcp"];
    const provider = fakeQueryFn(async (q, ix) => {
      const message = (await q.nextInput())!;
      const session = (q.options.resume ?? q.options.sessionId)!;
      q.emit(sdk.init(session));
      if (!ix) {
        await releaseParent.promise;
      } else {
        expect(message.message.content).toMatch(/\[result of tsk_.*\]\necho: fixture child/);
        await releaseResult.promise;
      }
      // Older SDK events echo just the singular UUID. An unrelated one cannot settle this receipt.
      const result = sdk.result({ uuids: [ix && scenario === "uncertain" ? crypto.randomUUID() : message.uuid!] });
      if (result.type === "result") delete result.user_message_uuids;
      q.emit({ ...result, session_id: session });
    });
    try {
      const { bosund, store } = await f.bosund({
        taskMcp: {
          targets: () => [{
            device: f.machine.device, name: "fixture", online: true, lastSeen: 1,
            projects: [{ id: f.project.id, name: "fixture" }],
            runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept",
          }],
          cap: () => "auto",
          admit: () => ({ state: "accepted", cap: "auto" }),
        },
        openAdapter: async (info, config) => {
          if (info.runtime !== "claude") return FakeRuntimeAdapter.open(config);
          mcp = config.taskMcp;
          return openClaudeAdapter({ ...config, mode: "full_access", modeCap: "full_access", query: provider.fn });
        },
      });
      const thread = await f.createThread("claude", { mode: "auto" });
      expect(await f.client.call({ op: "send", thread, text: "parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
      const spawned = await mcp!.call("spawn_task", {
        target: f.machine.device, project: f.project.id, runtime: "codex", text: "fixture child",
      }, 1, new AbortController().signal);
      const { task, attempt: initialAttempt } = JSON.parse(spawned.content[0]!.text);
      let attempt: string = initialAttempt;
      await f.client.waitFor(thread, item => item.item === task && item.data.state === "done", "terminal child result");
      await until(() => bosund.subtasks.journal.resultDelivery(attempt) === "claimed", 3000, "native delivery claim");
      expect(await f.client.call({ op: "queue_edit", thread, queuedItem: `itm_task_result_${attempt}`, text: "replaced" }))
        .toMatchObject({ outcome: "rejected", reason: "denied" });
      if (scenario === "reassigned") {
        const retry = await mcp!.call("retry_task", { task }, 2, new AbortController().signal);
        attempt = JSON.parse(retry.content[0]!.text).attempt;
        expect(attempt).not.toBe(initialAttempt);
        await until(() => bosund.subtasks.journal.resultDelivery(attempt) === "claimed", 3000, "replacement delivery claim");
      }
      releaseParent.resolve();
      await until(() => provider.calls[1]?.inputs.length === 1, 3000, "injected native turn started");
      const injected = store.items(thread, "user_message", "completed").find(item => item.item === `itm_task_result_${attempt}`)!;
      expect(injected.data).toMatchObject({ origin: "agent", text: `[result of ${task}]\necho: fixture child` });
      expect(bosund.subtasks.journal.resultDelivery(attempt)).toBe("claimed");
      const notices = () => store.items(thread, "notice").filter(item => item.data.code === "task_result_delivered");
      expect(notices()).toEqual([]);
      releaseResult.resolve();
      await until(() => bosund.subtasks.journal.resultDelivery(attempt) === (scenario === "uncertain" ? "uncertain" : "delivered"),
        3000, "native delivery resolution");
      if (scenario !== "uncertain") {
        expect(await f.client.waitFor(thread, item => item.data.code === "task_result_delivered", "signed receipt notice"))
          .toMatchObject({ kind: "notice", run: injected.run, data: { attempt } });
        expect(notices()).toHaveLength(1);
      } else expect(notices()).toEqual([]);
      if (scenario === "reassigned") {
        expect(store.item(thread, `itm_task_result_${initialAttempt}`)?.status).toBe("cancelled");
        expect(bosund.subtasks.journal.resultDelivery(initialAttempt)).toBe("refused");
      }
      expect(provider.calls).toHaveLength(2);
    } finally {
      releaseParent.resolve();
      releaseResult.resolve();
      await f.cleanup();
    }
  });
}

test("an unclaimed remote result resumes the same native session after the parent restarts", async () => {
  const f = await fixture({ signedRelay: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  const releaseParent = Promise.withResolvers<void>();
  let mcp: AdapterConfig["taskMcp"];
  let now = Date.now();
  let resumed = 0;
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
        runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "ask" as const,
      }],
      cap: () => "approval_required" as const,
    },
    openAdapter: async (_info: unknown, config: AdapterConfig) => {
      if (config.resume && ++resumed === 1) throw new Error("transient fixture startup failure");
      mcp = config.taskMcp;
      return openClaudeAdapter({ ...config, mode: "approval_required", modeCap: "approval_required", query: provider.fn });
    },
  };
  try {
    await peer.connect();
    const source = await f.bosund(options);
    const thread = await f.createThread("claude");
    expect(await f.client.call({ op: "send", thread, text: "parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    await until(() => !!source.store.nativeSession(thread, "claude")?.initialized, 3000, "initialized native session");
    const native = source.store.nativeSession(thread, "claude")!.native;
    const spawning = mcp!.call("spawn_task", {
      target: f.peer.device, project: f.project.id, runtime: "codex", text: "fixture child",
    }, 1, new AbortController().signal);
    const approval = await f.client.waitFor(thread, item => item.kind === "approval_request" && item.status === "waiting", "spawn approval");
    expect(await f.client.call({ op: "approve", thread, request: approval.data.request, bind: approval.data.bind,
      scope: "once", decision: "approve_once" })).toMatchObject({ outcome: "accepted" });
    const { task, attempt } = JSON.parse((await spawning).content[0]!.text);
    for (const state of ["accepted", "running"]) {
      expect(await peer.call({ op: "task_ack", task, attempt, state })).toMatchObject({ outcome: "accepted" });
    }
    releaseParent.resolve();
    await until(() => !source.bosund.threads.get(thread)?.activeRun, 3000, "parent turn finished");
    await source.bosund.stop();
    source.store.close();

    const queued = peer.call({ op: "task_ack", task, attempt, state: "done", result: "finished while offline" });
    const recovered = await f.bosund(options);
    expect(await queued).toMatchObject({ outcome: "accepted" });
    await until(() => f.logs.some(line => line.startsWith("task result recovery id=")), 3000, "failed first resume");
    expect(recovered.bosund.subtasks.journal.resultDelivery(attempt)).toBeUndefined();
    now += 31_000;
    await f.client.waitFor(thread, item => item.data.code === "task_result_delivered", "result injected after restart");
    expect(provider.calls[1]?.options.resume).toBe(native);
    expect(resumed).toBe(2);
    const results = recovered.store.items(thread, "user_message", "completed")
      .filter(item => item.item === "itm_task_result_" + attempt);
    expect(results).toHaveLength(1);
    expect(results[0]?.data.text).toBe("[result of " + task + "]\nfinished while offline");
    expect(recovered.bosund.subtasks.journal.resultDelivery(attempt)).toBe("delivered");
  } finally {
    releaseParent.resolve();
    peer.disconnect();
    await f.cleanup();
  }
}, 15_000);

const localTaskOptions = (f: Awaited<ReturnType<typeof fixture>>) => ({
  targets: () => [{
    device: f.machine.device, name: "fixture", online: true, lastSeen: 1,
    projects: [{ id: f.project.id, name: "fixture" }],
    runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept" as const,
  }],
  cap: () => "auto" as const,
  admit: () => ({ state: "accepted" as const, cap: "auto" as const }),
});

test("a result queued behind a busy parent turn is delivered once after a daemon restart", async () => {
  const f = await fixture({ signedRelay: true });
  const releaseParent = Promise.withResolvers<void>();
  let mcp: AdapterConfig["taskMcp"];
  const provider = fakeQueryFn(async (q, index) => {
    const message = (await q.nextInput())!;
    const session = (q.options.resume ?? q.options.sessionId)!;
    q.emit(sdk.init(session));
    if (index === 0) await releaseParent.promise;
    else q.emit(sdk.assistant("reply", [sdk.text("received: " + message.message.content)], { session }));
    q.emit({ ...sdk.result({ uuids: [message.uuid!] }), session_id: session });
  });
  const options = {
    taskMcp: localTaskOptions(f),
    openAdapter: async (info: { runtime: string }, config: AdapterConfig) => {
      if (info.runtime !== "claude") return FakeRuntimeAdapter.open(config);
      mcp = config.taskMcp;
      return openClaudeAdapter({ ...config, mode: "full_access", modeCap: "full_access", query: provider.fn });
    },
  };
  try {
    const source = await f.bosund(options);
    const thread = await f.createThread("claude", { mode: "auto" });
    expect(await f.client.call({ op: "send", thread, text: "parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    await until(() => !!source.store.nativeSession(thread, "claude")?.initialized, 3000, "initialized native session");
    const native = source.store.nativeSession(thread, "claude")!.native;
    const spawned = await mcp!.call("spawn_task", {
      target: f.machine.device, project: f.project.id, runtime: "codex", text: "fixture child",
    }, 1, new AbortController().signal);
    const { task, attempt } = JSON.parse(spawned.content[0]!.text);
    await f.client.waitFor(thread, item => item.item === task && item.data.state === "done", "terminal child result");
    const item = "itm_task_result_" + attempt;
    await until(() => source.bosund.subtasks.journal.resultDelivery(attempt) === "claimed", 3000, "native delivery claim");
    expect(source.store.item(thread, item)?.status).toBe("pending");
    expect(source.bosund.threads.get(thread)?.activeRun).toBeTruthy();
    // The parent turn never ends before the daemon goes away.
    await source.bosund.stop();
    source.store.close();

    const recovered = await f.bosund(options);
    await f.client.waitFor(thread, body => body.data.code === "task_result_delivered", "result delivered after restart");
    expect(provider.calls.at(-1)?.options.resume).toBe(native);
    expect(recovered.store.item(thread, item)?.status).toBe("cancelled");
    // The runtime's delivered record carries no binding fields; the item id names the result.
    const delivered = recovered.store.items(thread, "user_message", "completed")
      .filter(body => body.item.startsWith(item));
    expect(delivered.map(body => body.item)).toEqual([item + "_2"]);
    expect(delivered[0]!.data.text).toBe(`[result of ${task}]\necho: fixture child`);
    expect(recovered.bosund.subtasks.journal.resultDelivery(attempt)).toBe("delivered");
    expect(recovered.store.items(thread, "notice").filter(body => body.data.code === "task_result_delivered")).toHaveLength(1);

    // A second restart finds the claim delivered and never hands the result over again.
    await recovered.bosund.stop();
    recovered.store.close();
    const again = await f.bosund(options);
    await Bun.sleep(300);
    expect(again.bosund.subtasks.journal.resultDelivery(attempt)).toBe("delivered");
    expect(again.store.items(thread, "user_message").filter(body => body.item.startsWith(item))
      .map(body => body.status).sort()).toEqual(["cancelled", "completed"]);
  } finally {
    releaseParent.resolve();
    await f.cleanup();
  }
}, 20_000);

test("a result already handed to the runtime stays uncertain across a restart and is not sent again", async () => {
  const f = await fixture({ signedRelay: true });
  const hold = Promise.withResolvers<void>();
  const releaseParent = Promise.withResolvers<void>();
  let mcp: AdapterConfig["taskMcp"];
  const provider = fakeQueryFn(async (q, index) => {
    const message = (await q.nextInput())!;
    const session = (q.options.resume ?? q.options.sessionId)!;
    q.emit(sdk.init(session));
    if (index === 0) await releaseParent.promise;
    else await hold.promise; // The result turn never reports receipt.
    q.emit({ ...sdk.result({ uuids: [message.uuid!] }), session_id: session });
  });
  const options = {
    taskMcp: localTaskOptions(f),
    openAdapter: async (info: { runtime: string }, config: AdapterConfig) => {
      if (info.runtime !== "claude") return FakeRuntimeAdapter.open(config);
      mcp = config.taskMcp;
      return openClaudeAdapter({ ...config, mode: "full_access", modeCap: "full_access", query: provider.fn });
    },
  };
  try {
    const source = await f.bosund(options);
    const thread = await f.createThread("claude", { mode: "auto" });
    expect(await f.client.call({ op: "send", thread, text: "parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    await until(() => !!source.bosund.threads.get(thread)?.activeRun, 3000, "parent turn running");
    const spawned = await mcp!.call("spawn_task", {
      target: f.machine.device, project: f.project.id, runtime: "codex", text: "fixture child",
    }, 1, new AbortController().signal);
    const { attempt } = JSON.parse(spawned.content[0]!.text);
    const item = "itm_task_result_" + attempt;
    await until(() => source.bosund.subtasks.journal.resultDelivery(attempt) === "claimed", 3000, "native delivery claim");
    releaseParent.resolve();
    await until(() => provider.calls.length === 2, 3000, "result turn started");
    await until(() => source.store.item(thread, item)?.status !== "pending", 3000, "result handed to the runtime");
    expect(source.bosund.subtasks.journal.resultDelivery(attempt)).toBe("claimed");
    await source.bosund.stop();
    source.store.close();

    const recovered = await f.bosund(options);
    await until(() => recovered.bosund.threads.get(thread) !== undefined, 3000, "thread reopened");
    await Bun.sleep(500);
    expect(recovered.bosund.subtasks.journal.resultDelivery(attempt)).toBe("uncertain");
    expect(provider.calls).toHaveLength(2);
    expect(recovered.store.items(thread, "user_message").filter(body => body.item.startsWith(item))).toHaveLength(1);
  } finally {
    releaseParent.resolve();
    hold.resolve();
    await f.cleanup();
  }
}, 20_000);
