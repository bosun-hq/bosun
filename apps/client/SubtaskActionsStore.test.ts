// Store-level rules of the subtask controls (停止, 取消, 重新打开): a press signs the exact task and attempt of the card it was made
// on, once at a time; its answer never changes the card (only the verified record does, so a press belongs to the attempt and state
// it was made for); a late answer for a1 never holds a2; refusals are words; and nothing is offered offline, to a read-only
// source, or for a writer that does not serve the commands. Fake source, no UI:
//   nsh test SubtaskActionsStore.test.ts
import { expect, test } from "nsh/test";
import { taskCommandMessage, type TaskCommandOutcome } from "./src/data/subtask-actions";
import type { SubtaskSummary } from "./src/data/types";
import { createStore } from "./src/store";
import { FakeDataSource } from "./testing/fixtures/fake";

type Call = string;

class Source extends FakeDataSource {
  advertising = new Set(["mac-mini"]);
  override async machines() {
    return (await super.machines()).map((machine) => this.advertising.has(machine.id) ? { ...machine, taskOrchestrationV1: true as const } : machine);
  }
}

const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const make = async (answer: (call: Call) => Promise<TaskCommandOutcome> | TaskCommandOutcome = () => ({ kind: "applied" }), advertising = ["mac-mini"]) => {
  const calls: Call[] = [];
  const fake = new Source({ connectDelayMs: 0 });
  fake.advertising = new Set(advertising);
  const source = Object.assign(fake, {
    subtaskCommands: {
      async cancel(parent: string, binding: { item: string; task: string; attempt: string }) {
        const call = `cancel ${parent} ${binding.item} ${binding.task} ${binding.attempt}`;
        calls.push(call);
        return answer(call);
      },
      async reopen(parent: string, binding: { item: string; task: string; attempt: string; chain: string }) {
        const call = `reopen ${parent} ${binding.item} ${binding.task} ${binding.attempt} ${binding.chain}`;
        calls.push(call);
        return answer(call);
      },
    },
  });
  const store = createStore(source);
  await store.load();
  await until(() => store.connection() === "connected" && store.machines().length > 0);
  return { fake, store, calls };
};

const task = (overrides: Partial<SubtaskSummary> = {}): SubtaskSummary => ({
  id: "s_1", task: "tsk_1", attempt: "tsk_1.a1", title: "Fix it", machine: "dev-vm", runtime: "Codex", state: "running", ...overrides,
});
const labels = (store: Awaited<ReturnType<typeof make>>["store"], subtask: SubtaskSummary) => store.subtaskControls("t-pay", subtask).map((control) => control.label);

test("a press signs the exact task and attempt of the card, once, and the answer does not change the card", async () => {
  const { store, calls } = await make();
  const subtask = task();
  expect(labels(store, subtask)).toEqual(["停止"]);
  await store.runSubtaskControl("t-pay", subtask, "stop");
  expect(calls).toEqual(["cancel t-pay s_1 tsk_1 tsk_1.a1"]);
  // Applied is a request the writer made durable, not a stopped task: the press stays held for this attempt and state.
  expect(store.subtaskPress("t-pay", subtask)).toMatchObject({ phase: "applied", action: "stop" });
  await store.runSubtaskControl("t-pay", subtask, "stop");
  expect(calls).toHaveLength(1);
});

test("a press belongs to the attempt and state it was made for: when the record moves on, it is forgotten", async () => {
  const { store, calls } = await make();
  await store.runSubtaskControl("t-pay", task(), "stop");
  expect(store.subtaskPress("t-pay", task({ state: "cancelling" }))).toBeUndefined();
  expect(labels(store, task({ state: "cancelling" }))).toEqual([]);
  // A replacement attempt is its own card: not held, and its press names a2, never a1.
  const next = task({ attempt: "tsk_1.a2" });
  expect(store.subtaskPress("t-pay", next)).toBeUndefined();
  await store.runSubtaskControl("t-pay", next, "stop");
  expect(calls).toEqual(["cancel t-pay s_1 tsk_1 tsk_1.a1", "cancel t-pay s_1 tsk_1 tsk_1.a2"]);
});

test("a late answer for a1 never settles or releases the press of a2", async () => {
  const releases: (() => void)[] = [];
  const { store, calls } = await make(() => new Promise<TaskCommandOutcome>((resolve) => { releases.push(() => resolve({ kind: "stale" })); }));
  const first = store.runSubtaskControl("t-pay", task(), "stop");
  const next = task({ attempt: "tsk_1.a2" });
  const second = store.runSubtaskControl("t-pay", next, "stop");
  expect(calls).toEqual(["cancel t-pay s_1 tsk_1 tsk_1.a1", "cancel t-pay s_1 tsk_1 tsk_1.a2"]);
  releases[0]!();
  await first;
  // a1's refusal says nothing about a2: a2 is still held, and a1's card shows no refusal of its own either.
  expect(store.subtaskPress("t-pay", next)?.phase).toBe("busy");
  releases[1]!();
  await second;
  expect(store.subtaskPress("t-pay", next)?.phase).toBe("failed");
});

test("a control the state does not offer sends nothing, even when asked for", async () => {
  const { store, calls } = await make();
  await store.runSubtaskControl("t-pay", task({ state: "done" }), "stop");
  await store.runSubtaskControl("t-pay", task({ state: "running" }), "reopen");
  await store.runSubtaskControl("t-pay", task({ state: "running" }), "cancel");
  await store.runSubtaskControl("t-pay", task({ attempt: "tsk_2.a1" }), "stop");
  await store.runSubtaskControl("t-pay", task({ task: undefined }), "stop");
  expect(calls).toEqual([]);
});

test("reopen needs an open breaker and names its chain", async () => {
  const { store, calls } = await make();
  const tripped = task({ state: "failed", breaker: { chain: "chain_1", state: "open" } });
  expect(labels(store, tripped)).toEqual(["重新打开"]);
  await store.runSubtaskControl("t-pay", tripped, "reopen");
  expect(calls).toEqual(["reopen t-pay s_1 tsk_1 tsk_1.a1 chain_1"]);
  expect(labels(store, task({ state: "failed", breaker: { chain: "chain_1", state: "closed" } }))).toEqual([]);
});

test("every refusal is words and not success; an uncertain one can be repeated", async () => {
  for (const kind of ["stale", "closed", "busy", "unknown", "offline", "refused", "unsupported", "not_sent", "failed"] as const) {
    const { store, calls } = await make(() => ({ kind }));
    const subtask = task();
    await store.runSubtaskControl("t-pay", subtask, "stop");
    const press = store.subtaskPress("t-pay", subtask);
    expect(press?.phase).toBe("failed");
    expect(press?.message).toBe(taskCommandMessage("stop", kind));
    if (kind === "unknown" || kind === "not_sent" || kind === "offline") {
      expect(press?.retry).toBe(true);
      await store.runSubtaskControl("t-pay", subtask, "stop");
      expect(calls).toHaveLength(2);
    } else {
      expect(calls).toHaveLength(1);
    }
  }
});

test("a port that throws after signing is uncertain, never success", async () => {
  const { store } = await make(() => { throw new Error("socket closed"); });
  const subtask = task();
  await store.runSubtaskControl("t-pay", subtask, "stop");
  expect(store.subtaskPress("t-pay", subtask)).toMatchObject({ phase: "failed", message: taskCommandMessage("stop", "unknown") });
});

test("one press at a time while the answer is awaited", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { store, calls } = await make(async () => { await gate; return { kind: "applied" }; });
  const subtask = task();
  const first = store.runSubtaskControl("t-pay", subtask, "stop");
  expect(store.subtaskPress("t-pay", subtask)?.phase).toBe("busy");
  await store.runSubtaskControl("t-pay", subtask, "stop");
  expect(calls).toHaveLength(1);
  release();
  await first;
  expect(store.subtaskPress("t-pay", subtask)?.phase).toBe("applied");
});

test("nothing is offered for a writer that does not serve the commands, a source without the ports, a read-only source or no connection", async () => {
  expect(labels((await make()).store, task())).toEqual(["停止"]);
  expect(labels((await make(undefined, [])).store, task())).toEqual([]);

  const bare = createStore(new FakeDataSource({ connectDelayMs: 0 }));
  await bare.load();
  await until(() => bare.connection() === "connected" && bare.machines().length > 0);
  expect(bare.subtaskControls("t-pay", task())).toEqual([]);

  const readOnly = new Source({ connectDelayMs: 0 });
  const guarded = createStore(Object.assign(readOnly, { readOnly: true, subtaskCommands: { cancel: async () => ({ kind: "applied" as const }), reopen: async () => ({ kind: "applied" as const }) } }));
  await guarded.load();
  await until(() => guarded.connection() === "connected" && guarded.machines().length > 0);
  expect(guarded.subtaskControls("t-pay", task())).toEqual([]);

  const offline = await make();
  offline.fake.setConnection("offline");
  await until(() => offline.store.connection() !== "connected");
  expect(offline.store.subtaskControls("t-pay", task())).toEqual([]);
  expect(offline.store.subtaskControls("t-unknown", task())).toEqual([]);
});
