import { expect, test } from "bun:test";
import { openClaudeAdapter } from "../../apps/bosund/src/adapters/claude/adapter.ts";
import { type FakeQuery, fakeQueryFn, sdk } from "../../apps/bosund/src/adapters/claude/fake-query.ts";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import type { AdapterConfig, RuntimeAdapter, StartRunInput } from "../../apps/bosund/src/adapters/types.ts";
import { fixture, until } from "../../apps/bosund/src/testing/e2e.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
type SDKUserMessage = FakeQuery["inputs"][number];
type SDKMessage = Parameters<FakeQuery["emit"]>[0];
type Script = (q: FakeQuery, index: number, session: string, message: SDKUserMessage) => Promise<void>;

const answer = (q: FakeQuery, session: string, ...messages: SDKUserMessage[]) =>
  q.emit({ ...sdk.result({ uuids: messages.map(message => message.uuid!) }), session_id: session });

const content = (message: SDKUserMessage | undefined) => message?.message.content;

/** A Claude parent whose children run on a scripted local runtime and finish as soon as they start. */
async function claudeParent(f: Fixture, script: Script, wrap?: (adapter: RuntimeAdapter) => RuntimeAdapter) {
  let mcp: AdapterConfig["taskMcp"];
  let call = 0;
  const provider = fakeQueryFn(async (q, index) => {
    const message = (await q.nextInput())!;
    const session = (q.options.resume ?? q.options.sessionId)!;
    q.emit(sdk.init(session));
    await script(q, index, session, message);
  });
  const options = {
    taskMcp: {
      targets: () => [{
        device: f.machine.device, name: "fixture", online: true, lastSeen: 1,
        projects: [{ id: f.project.id, name: "fixture" }],
        runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept" as const,
      }],
      cap: () => "auto" as const,
      admit: () => ({ state: "accepted" as const, cap: "auto" as const }),
    },
    openAdapter: async (info: { runtime: string }, config: AdapterConfig) => {
      if (info.runtime !== "claude") return FakeRuntimeAdapter.open(config);
      mcp = config.taskMcp;
      const adapter = await openClaudeAdapter({ ...config, mode: "full_access", modeCap: "full_access", query: provider.fn });
      return wrap ? wrap(adapter) : adapter;
    },
  };
  const source = await f.bosund(options);
  const thread = await f.createThread("claude", { mode: "auto" });
  expect(await f.client.call({ op: "send", thread, text: "parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => !!source.store.nativeSession(thread, "claude")?.initialized, 3000, "initialized native session");
  /** Start a child and wait until its result is claimed for the parent, so results finish in call order. */
  const spawn = async (text: string, journal = source.bosund.subtasks.journal) => {
    const spawned = await mcp!.call("spawn_task", {
      target: f.machine.device, project: f.project.id, runtime: "codex", text,
    }, ++call, new AbortController().signal);
    const { task, attempt } = JSON.parse(spawned.content[0]!.text) as { task: string; attempt: string };
    await until(() => journal.resultDelivery(attempt) === "claimed", 3000, "result claimed: " + text);
    return { task, attempt, item: "itm_task_result_" + attempt, text: `[result of ${task}]\necho: ${text}` };
  };
  return { source, thread, provider, options, spawn };
}

test("the fake runtime acknowledges every accepted batch member", async () => {
  const accepted: string[] = [];
  const fake = new FakeRuntimeAdapter({
    thread: "thr_parent", cwd: "/tmp", runtimeGen: "gen_parent",
    sink: { record() {}, frame() {}, nativeMessageAccepted: (_, item) => accepted.push(item) },
  });
  const message = (item: string) => ({ item, text: item, origin: "agent" as const, from: "thr_child" });
  try {
    const started = await fake.startRun({ run: "run_batch", trigger: "queue", delivery: "queue",
      message: message("itm_first"), batch: [message("itm_second")] });
    expect(started.ok).toBe(true);
    expect(accepted).toEqual(["itm_first", "itm_second"]);
  } finally {
    await fake.close();
  }
});

test("results that finish while the parent is busy reach it in one turn, in the order they finished", async () => {
  const f = await fixture({ signedRelay: true });
  const releaseParent = Promise.withResolvers<void>();
  try {
    const { source, thread, provider, spawn } = await claudeParent(f, async (q, index, session, message) => {
      if (index === 0) await releaseParent.promise;
      answer(q, session, message);
    });
    const results = [await spawn("one"), await spawn("two"), await spawn("three")];
    for (const result of results) expect(source.store.item(thread, result.item)?.status).toBe("pending");
    releaseParent.resolve();
    await until(() => results.every(result => source.bosund.subtasks.journal.resultDelivery(result.attempt) === "delivered"),
      3000, "every result delivered");
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]!.inputs).toHaveLength(1);
    expect(content(provider.calls[1]!.inputs[0])).toBe(results.map(result => result.text).join("\n\n"));
    const delivered = results.map(result => source.store.item(thread, result.item)!);
    const run = delivered[0]!.run;
    expect(run).toBeTruthy();
    for (const [index, body] of delivered.entries()) {
      // One record per result, all in the same run.
      expect(body).toMatchObject({ status: "completed", run, data: { origin: "agent", delivery: "queue", text: results[index]!.text } });
    }
    await until(() => source.store.items(thread, "notice").filter(body => body.data.code === "task_result_delivered").length === 3,
      3000, "a receipt notice per result");
  } finally {
    releaseParent.resolve();
    await f.cleanup();
  }
}, 20_000);

test("a result that finishes after its siblings were handed over waits for the next turn", async () => {
  const f = await fixture({ signedRelay: true });
  const releaseParent = Promise.withResolvers<void>();
  const releaseBatch = Promise.withResolvers<void>();
  try {
    const { source, thread, provider, spawn } = await claudeParent(f, async (q, index, session, message) => {
      if (index === 0) await releaseParent.promise;
      if (index === 1) await releaseBatch.promise;
      answer(q, session, message);
    });
    const early = [await spawn("one"), await spawn("two")];
    releaseParent.resolve();
    await until(() => provider.calls.length === 2, 3000, "batch turn started");
    const late = await spawn("three");
    await Bun.sleep(100);
    expect(source.store.item(thread, late.item)?.status).toBe("pending");
    expect(provider.calls[1]!.inputs).toHaveLength(1);
    expect(content(provider.calls[1]!.inputs[0])).toBe(early.map(result => result.text).join("\n\n"));
    releaseBatch.resolve();
    await until(() => source.bosund.subtasks.journal.resultDelivery(late.attempt) === "delivered", 3000, "late result delivered");
    expect(provider.calls).toHaveLength(3);
    expect(content(provider.calls[2]!.inputs[0])).toBe(late.text);
    expect(source.store.item(thread, late.item)!.run).not.toBe(source.store.item(thread, early[0]!.item)!.run);
    for (const result of early) expect(source.bosund.subtasks.journal.resultDelivery(result.attempt)).toBe("delivered");
  } finally {
    releaseParent.resolve();
    releaseBatch.resolve();
    await f.cleanup();
  }
}, 20_000);

test("a user message queued between two results keeps its place and is never joined to them", async () => {
  const f = await fixture({ signedRelay: true });
  const releaseParent = Promise.withResolvers<void>();
  try {
    const { source, thread, provider, spawn } = await claudeParent(f, async (q, index, session, message) => {
      if (index === 0) await releaseParent.promise;
      answer(q, session, message);
    });
    const first = await spawn("one");
    const queued = await f.client.call({ op: "send", thread, text: "also check the retry path", delivery: "queue" });
    expect(queued).toMatchObject({ outcome: "accepted", disposition: "queued" });
    const second = await spawn("two");
    const third = await spawn("three");
    releaseParent.resolve();
    await until(() => [second, third].every(result =>
      source.bosund.subtasks.journal.resultDelivery(result.attempt) === "delivered"), 3000, "later results delivered");
    expect(provider.calls.map(call => content(call.inputs[0]))).toEqual([
      "parent", first.text, "also check the retry path", [second.text, third.text].join("\n\n"),
    ]);
    const user = source.store.item(thread, (queued as { item: string }).item)!;
    expect(user).toMatchObject({ status: "completed", data: { origin: "user", text: "also check the retry path" } });
    expect(user.run).not.toBe(source.store.item(thread, first.item)!.run);
    expect(user.run).not.toBe(source.store.item(thread, second.item)!.run);
  } finally {
    releaseParent.resolve();
    await f.cleanup();
  }
}, 20_000);

test("results still queued when the daemon stops are each delivered once after the restart", async () => {
  const f = await fixture({ signedRelay: true });
  const releaseParent = Promise.withResolvers<void>();
  try {
    const { source, thread, provider, options, spawn } = await claudeParent(f, async (q, index, session, message) => {
      if (index === 0) await releaseParent.promise;
      answer(q, session, message);
    });
    const results = [await spawn("one"), await spawn("two"), await spawn("three")];
    // The parent turn never ends before the daemon goes away; no batch was chosen.
    await source.bosund.stop();
    source.store.close();

    const recovered = await f.bosund(options);
    const journal = recovered.bosund.subtasks.journal;
    await until(() => results.every(result => journal.resultDelivery(result.attempt) === "delivered"), 5000, "redelivered");
    for (const result of results) {
      const records = recovered.store.items(thread, "user_message").filter(body => body.item.startsWith(result.item));
      expect(records.filter(body => body.status === "completed").map(body => body.data.text)).toEqual([result.text]);
    }
    const handed = provider.calls.slice(1).flatMap(call => call.inputs.map(content)).join("\n\n");
    for (const result of results) expect(handed.split(result.text)).toHaveLength(2);
  } finally {
    releaseParent.resolve();
    await f.cleanup();
  }
}, 20_000);

test("a batch written for dispatch when the daemon stops is uncertain as a whole and never sent again", async () => {
  const f = await fixture({ signedRelay: true });
  const releaseParent = Promise.withResolvers<void>();
  const batchStarting = Promise.withResolvers<StartRunInput>();
  try {
    // The daemon stops after the batch was recorded as dispatching and before the runtime received it.
    const stall = (adapter: RuntimeAdapter): RuntimeAdapter => {
      const start = adapter.startRun.bind(adapter);
      adapter.startRun = async (input) => {
        if (!input.batch?.length) return start(input);
        batchStarting.resolve(input);
        return new Promise(() => {});
      };
      return adapter;
    };
    const { source, thread, provider, options, spawn } = await claudeParent(f, async (q, index, session, message) => {
      if (index === 0) await releaseParent.promise;
      answer(q, session, message);
    }, stall);
    const results = [await spawn("one"), await spawn("two"), await spawn("three")];
    releaseParent.resolve();
    const input = await batchStarting.promise;
    expect([input.message.item, ...input.batch!.map(message => message.item)]).toEqual(results.map(result => result.item));
    for (const result of results) {
      expect(source.store.item(thread, result.item)).toMatchObject({ status: "running", data: { dispatch: { state: "dispatching" } } });
    }
    await source.bosund.stop();
    source.store.close();

    const recovered = await f.bosund(options);
    await until(() => recovered.bosund.threads.get(thread) !== undefined, 3000, "thread reopened");
    await Bun.sleep(500);
    for (const result of results) {
      expect(recovered.bosund.subtasks.journal.resultDelivery(result.attempt)).toBe("uncertain");
      expect(recovered.store.items(thread, "user_message").filter(body => body.item.startsWith(result.item)))
        .toEqual([expect.objectContaining({ status: "waiting", data: expect.objectContaining({ dispatch: expect.objectContaining({ state: "unknown" }) }) })]);
    }
    expect(provider.calls).toHaveLength(1);
  } finally {
    releaseParent.resolve();
    await f.cleanup();
  }
}, 20_000);

test("a batch the runtime received before the daemon stopped is never sent again", async () => {
  const f = await fixture({ signedRelay: true });
  const releaseParent = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  try {
    const { source, thread, provider, options, spawn } = await claudeParent(f, async (q, index, session, message) => {
      if (index === 0) await releaseParent.promise;
      else await hold.promise; // The batch turn never reports receipt.
      answer(q, session, message);
    });
    const results = [await spawn("one"), await spawn("two"), await spawn("three")];
    releaseParent.resolve();
    await until(() => provider.calls.length === 2 && provider.calls[1]!.inputs.length === 1, 3000, "batch handed to the runtime");
    await until(() => results.every(result => source.store.item(thread, result.item)?.status === "completed"), 3000, "batch recorded");
    for (const result of results) expect(source.bosund.subtasks.journal.resultDelivery(result.attempt)).toBe("claimed");
    await source.bosund.stop();
    source.store.close();

    const recovered = await f.bosund(options);
    await until(() => recovered.bosund.threads.get(thread) !== undefined, 3000, "thread reopened");
    await Bun.sleep(500);
    for (const result of results) {
      expect(recovered.bosund.subtasks.journal.resultDelivery(result.attempt)).toBe("uncertain");
      expect(recovered.store.items(thread, "user_message").filter(body => body.item.startsWith(result.item))).toHaveLength(1);
    }
    expect(provider.calls).toHaveLength(2);
  } finally {
    releaseParent.resolve();
    hold.resolve();
    await f.cleanup();
  }
}, 20_000);

const stream = (session: string, event: Record<string, unknown>) =>
  ({ type: "stream_event", parent_tool_use_id: null, session_id: session, uuid: crypto.randomUUID(), event }) as unknown as SDKMessage;
const background = (session: string, tasks: Record<string, unknown>[]) =>
  ({ ...sdk.system("background_tasks_changed", { tasks }), session_id: session }) as SDKMessage;

test("a background command left running when the turn ends does not hold back a result", async () => {
  const f = await fixture({ signedRelay: true });
  const childClaimed = Promise.withResolvers<void>();
  let shellAlive = true;
  let aliveAtDelivery: boolean | undefined;
  try {
    const { source, thread, provider, spawn } = await claudeParent(f, async (q, index, session, message) => {
      if (index === 0) {
        // The agent starts a dev server in the background and ends its reply; the shell keeps running.
        q.emit({ ...sdk.system("task_started", { task_id: "shell-1", task_type: "local_bash", is_backgrounded: true,
          description: "dev server" }), session_id: session } as SDKMessage);
        q.emit(background(session, [{ task_id: "shell-1", task_type: "local_bash", description: "dev server" }]));
        q.emit(stream(session, { type: "message_start", message: { id: "msg_1" } }));
        q.emit(stream(session, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }));
        await childClaimed.promise;
      } else aliveAtDelivery = shellAlive;
      answer(q, session, message);
    });
    const result = await spawn("one");
    childClaimed.resolve();
    await until(() => source.bosund.subtasks.journal.resultDelivery(result.attempt) === "delivered", 3000, "result delivered");
    expect(aliveAtDelivery).toBe(true);
    expect(provider.calls).toHaveLength(2);
    expect(content(provider.calls[1]!.inputs[0])).toBe(result.text);
    expect(provider.calls[0]!.interrupts).toBe(0);
    expect(source.store.item(thread, result.item)).toMatchObject({ status: "completed", data: { delivery: "queue" } });
  } finally {
    shellAlive = false;
    childClaimed.resolve();
    await f.cleanup();
  }
}, 20_000);

test.each([true, false])("a result reaches a held Claude turn without stopping the agent (answer UUIDs: %s)", async (answerUuids) => {
  const f = await fixture({ signedRelay: true });
  const agentFinished = Promise.withResolvers<void>();
  let queued: SDKUserMessage | null = null;
  try {
    const { source, thread, provider, spawn } = await claudeParent(f, async (q, index, session, message) => {
      // The agent started a background agent and ended its reply; Claude Code holds the result until it is done.
      q.emit(background(session, [{ task_id: "agent-1", task_type: "local_agent", subagent_type: "general-purpose",
        description: "review" }]));
      q.emit(stream(session, { type: "message_start", message: { id: "msg_1" } }));
      q.emit(stream(session, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }));
      queued = await q.nextInput();
      await agentFinished.promise;
      q.emit(background(session, []));
      if (answerUuids) answer(q, session, message, queued!);
      else {
        q.emit({ ...sdk.result(), session_id: session });
        q.emit({ ...sdk.result(), session_id: session });
      }
    });
    await until(() => source.bosund.threads.get(thread)?.currentAdapter?.awaitingBackground === true, 3000, "turn held open");
    const result = await spawn("one");
    await until(() => queued !== null, 3000, "result queued behind the reply");
    expect(queued!).toMatchObject({ priority: "later", message: { content: result.text } });
    const run = source.bosund.threads.get(thread)!.activeRun;
    expect(source.store.item(thread, result.item)).toMatchObject({ status: "completed", run, data: { delivery: "steer" } });
    // The answer to the queued message is the receipt.
    expect(source.bosund.subtasks.journal.resultDelivery(result.attempt)).toBe("claimed");
    agentFinished.resolve();
    await until(() => source.bosund.subtasks.journal.resultDelivery(result.attempt) === "delivered", 3000, "result delivered");
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]!.interrupts).toBe(0);
    await f.client.waitFor(thread, body => body.data.code === "task_result_delivered", "receipt notice");
  } finally {
    agentFinished.resolve();
    await f.cleanup();
  }
}, 20_000);

test("a Claude reply still in progress is not interrupted for a result while a background agent runs", async () => {
  const f = await fixture({ signedRelay: true });
  const release = Promise.withResolvers<void>();
  try {
    const { source, thread, provider, spawn } = await claudeParent(f, async (q, index, session, message) => {
      if (index === 0) {
        q.emit(background(session, [{ task_id: "agent-1", task_type: "local_agent", description: "review" }]));
        q.emit(stream(session, { type: "message_start", message: { id: "msg_1" } }));
        await release.promise;
      }
      answer(q, session, message);
    });
    const result = await spawn("one");
    await Bun.sleep(100);
    expect(source.bosund.threads.get(thread)?.currentAdapter?.awaitingBackground).toBe(false);
    expect(source.store.item(thread, result.item)?.status).toBe("pending");
    expect(provider.calls[0]!.inputs).toHaveLength(1);
    release.resolve();
    await until(() => source.bosund.subtasks.journal.resultDelivery(result.attempt) === "delivered", 3000, "delivered next turn");
    expect(provider.calls).toHaveLength(2);
  } finally {
    release.resolve();
    await f.cleanup();
  }
}, 20_000);

test("a result does not pass the user's queued message into a Claude turn held open by a background agent", async () => {
  const f = await fixture({ signedRelay: true });
  const agentFinished = Promise.withResolvers<void>();
  let extra: SDKUserMessage | null = null;
  try {
    const { source, thread, provider, spawn } = await claudeParent(f, async (q, index, session, message) => {
      if (index === 0) {
        q.emit(background(session, [{ task_id: "agent-1", task_type: "local_agent", description: "review" }]));
        q.emit(stream(session, { type: "message_start", message: { id: "msg_1" } }));
        q.emit(stream(session, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }));
        void q.nextInput().then(next => { extra = next; });
        await agentFinished.promise;
        q.emit(background(session, []));
      }
      answer(q, session, message);
    });
    await until(() => source.bosund.threads.get(thread)?.currentAdapter?.awaitingBackground === true, 3000, "turn held open");
    expect(await f.client.call({ op: "send", thread, text: "after the review", delivery: "queue" }))
      .toMatchObject({ outcome: "accepted", disposition: "queued" });
    const result = await spawn("one");
    await Bun.sleep(100);
    expect(extra).toBeNull();
    expect(source.store.item(thread, result.item)?.status).toBe("pending");
    agentFinished.resolve();
    await until(() => source.bosund.subtasks.journal.resultDelivery(result.attempt) === "delivered", 3000, "result delivered");
    expect(provider.calls.map(call => content(call.inputs[0]))).toEqual(["parent", "after the review", result.text]);
  } finally {
    agentFinished.resolve();
    await f.cleanup();
  }
}, 20_000);
