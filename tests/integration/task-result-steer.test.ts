import { expect, test } from "bun:test";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import type { AdapterConfig, CommandResult, SteerInput } from "../../apps/bosund/src/adapters/types.ts";
import { fixture, until } from "../../apps/bosund/src/testing/e2e.ts";

type Steer = (adapter: FakeRuntimeAdapter, input: SteerInput) => Promise<CommandResult>;

async function busyParent(steer?: Steer) {
  const f = await fixture({ signedRelay: true });
  let mcp: AdapterConfig["taskMcp"];
  let parent: FakeRuntimeAdapter | undefined;
  let parentThread = "";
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
      const adapter = await FakeRuntimeAdapter.open(config);
      if (info.thread !== parentThread) return adapter;
      // A Codex parent joins a steered message to its running turn.
      Object.defineProperty(adapter, "runtime", { value: "codex" });
      Object.defineProperty(adapter, "steerSemantics", { value: "same_turn" });
      Object.defineProperty(adapter, "route", { value: { provider: "codex", model: "fixture", mode: "full_access" } });
      adapter.nativeThreadId = "native-parent";
      if (steer) adapter.steer = input => steer(adapter, input);
      parent = adapter;
      mcp = config.taskMcp;
      return adapter;
    },
  });
  parentThread = await f.createThread("codex", { mode: "auto" });
  const thread = parentThread;
  expect(await f.client.call({ op: "send", thread, text: "hold the turn", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => !!bosund.threads.get(thread)?.activeRun, 3000, "parent turn running");
  const run = bosund.threads.get(thread)!.activeRun!;
  const spawned = await mcp!.call("spawn_task", {
    target: f.machine.device, project: f.project.id, runtime: "codex", text: "fixture child",
  }, 1, new AbortController().signal);
  const { task, attempt } = JSON.parse(spawned.content[0]!.text) as { task: string; attempt: string };
  return { f, bosund, store, thread, run, task, attempt, item: "itm_task_result_" + attempt, parent: () => parent!, mcp: () => mcp! };
}

test("a Codex parent's running turn receives a finished child's result without waiting for the turn to end", async () => {
  const { f, bosund, store, thread, run, task, attempt, item, parent } = await busyParent();
  try {
    await f.client.waitFor(thread, body => body.data.code === "task_result_delivered", "result delivered into the turn");
    const delivered = store.item(thread, item)!;
    expect(delivered).toMatchObject({ status: "completed", run, data: { delivery: "steer", origin: "agent" } });
    expect(delivered.data.text).toBe(`[result of ${task}]\necho: fixture child`);
    expect(bosund.threads.get(thread)?.activeRun).toBe(run);
    expect(bosund.subtasks.journal.resultDelivery(attempt)).toBe("delivered");
    expect(parent().delivered.filter(message => message.item === item)).toHaveLength(1);
    expect(parent().starts).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

test("a refused result steer stays queued under its claim and starts the next run once the turn ends", async () => {
  let refusals = 0;
  const { f, bosund, store, thread, run, attempt, item, parent } = await busyParent(async () => {
    refusals++;
    return { ok: false, code: "runtime_error", failure: { class: "provider_error", retryable: false, message: "refused" } };
  });
  try {
    await until(() => refusals === 1 && store.item(thread, item)?.status === "pending", 3000, "refused steer back in the queue");
    expect(store.item(thread, item)!.data.dispatch).toBeUndefined();
    expect(bosund.subtasks.journal.resultDelivery(attempt)).toBe("claimed");
    await Bun.sleep(100);
    expect(refusals).toBe(1);
    expect(await f.client.call({ op: "interrupt", thread, run })).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, body => body.data.code === "task_result_delivered", "result delivered by the next run");
    expect(store.item(thread, item)).toMatchObject({ status: "completed" });
    expect(store.item(thread, item)!.run).not.toBe(run);
    expect(bosund.subtasks.journal.resultDelivery(attempt)).toBe("delivered");
    expect(parent().delivered.filter(message => message.item === item)).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

test("a result steer lost in transport is delivery-unknown and never sent again", async () => {
  const { f, bosund, store, thread, attempt, item, parent } = await busyParent(async () => {
    throw new Error("connection lost");
  });
  try {
    await until(() => store.item(thread, item)?.status === "waiting", 3000, "delivery-unknown result");
    expect(store.item(thread, item)!.data.dispatch).toMatchObject({ state: "unknown" });
    expect(bosund.subtasks.journal.resultDelivery(attempt)).toBe("uncertain");
    await Bun.sleep(100);
    expect(parent().delivered.filter(message => message.item === item)).toEqual([]);
    expect(store.items(thread, "notice").filter(body => body.data.code === "task_result_delivered")).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("several results reach a running Codex turn one after another, each under its own claim", async () => {
  const { f, bosund, store, thread, run, attempt, item, parent, mcp } = await busyParent();
  try {
    let call = 1;
    const attempts = [attempt];
    await until(() => bosund.subtasks.journal.resultDelivery(attempt) === "delivered", 3000, "first result delivered");
    for (const text of ["second child", "third child"]) {
      expect(bosund.threads.get(thread)?.activeRun).toBe(run);
      const spawned = await mcp().call("spawn_task", {
        target: f.machine.device, project: f.project.id, runtime: "codex", text,
      }, ++call, new AbortController().signal);
      attempts.push(JSON.parse(spawned.content[0]!.text).attempt);
    }
    await until(() => attempts.every(id => bosund.subtasks.journal.resultDelivery(id) === "delivered"), 3000, "every result delivered");
    const items = attempts.map(id => store.item(thread, "itm_task_result_" + id)!);
    for (const body of items) expect(body).toMatchObject({ status: "completed", run, data: { delivery: "steer", origin: "agent" } });
    expect(items[0]!.item).toBe(item);
    expect(parent().starts).toHaveLength(1);
    expect(parent().delivered.filter(message => message.origin === "agent").map(message => message.item))
      .toEqual(items.map(body => body.item));
    expect(bosund.threads.get(thread)?.activeRun).toBe(run);
  } finally {
    await f.cleanup();
  }
});
