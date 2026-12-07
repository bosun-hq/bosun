// A task result for a parent that runs under a profile passes the writer gate before injection. A refused result is
// never delivered: its claim settles `refused` and the result stays with the task.
import { afterEach, expect, test } from "bun:test";
import type { AdapterConfig, BosunMode, RunOutcome, RuntimeAdapter, StartRunInput } from "./adapters/types.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "./profiles.ts";
import type { TaskTarget } from "./subtasks/tools.ts";
import type { AdapterFactory } from "./thread.ts";
import { fixture, until, type Fixture } from "./testing/e2e.ts";

afterEach(() => setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT));

interface Turn { input: StartRunInput; taskMcp: AdapterConfig["taskMcp"]; finish(): void }

function heldAdapters() {
  const turns = new Map<string, Turn[]>();
  let seq = 0;
  const openAdapter: AdapterFactory = async (info, config) => {
    const native = `native_${++seq}`;
    config.sink.nativeThread?.(native);
    let active: string | null = null;
    return {
      runtime: info.runtime as RuntimeAdapter["runtime"], runtimeGen: config.runtimeGen, nativeThreadId: native,
      steerSemantics: "same_turn",
      route: { provider: info.runtime, model: info.model ?? "test/model", mode: info.mode as BosunMode },
      get activeRunId() { return active; },
      async startRun(input: StartRunInput) {
        active = input.run;
        config.sink.record({ kind: "user_message", item: input.message.item, run: input.run, ts: Date.now(), status: "completed",
          data: { text: input.message.text, origin: input.message.origin, from: input.message.from, delivery: input.delivery } });
        config.sink.record({ kind: "run", item: input.run, run: input.run, ts: Date.now(), status: "running", data: {} });
        const done = Promise.withResolvers<RunOutcome>();
        turns.set(info.thread, [...turns.get(info.thread) ?? [], { input, taskMcp: config.taskMcp, finish() {
          config.sink.record({ kind: "assistant_message", item: "asst_" + input.run, run: input.run, ts: Date.now(),
            status: "completed", data: { text: "finished" } });
          config.sink.record({ kind: "run", item: input.run, run: input.run, ts: Date.now(), status: "completed", data: {} });
          config.taskMcp?.turnEnded?.(input.run);
          active = null;
          done.resolve({ run: input.run, status: "completed" });
        } }]);
        return { ok: true, done: done.promise };
      },
      async close() { active = null; },
      async steer() { return { ok: false, code: "stale_run" }; },
      async interrupt() { return { ok: false, code: "stale_run" }; },
      async resolveApproval() { return { ok: false, code: "unknown_request" }; },
      async answer() { return { ok: false, code: "stale_question" }; },
    };
  };
  return { openAdapter, turns };
}

async function run(f: Fixture, enforced: boolean) {
  setProfileEnforcement(enforced);
  const adapters = heldAdapters();
  const target: TaskTarget = {
    device: f.machine.device, name: "local", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    runtimes: [{ id: "claude", models: ["test/model"], loggedIn: true, limited: false }],
    projects: [{ id: f.project.id, name: f.project.id }], defaultModels: { claude: "test/model" },
  };
  const daemon = await f.bosund({
    openAdapter: adapters.openAdapter,
    taskMcp: { cap: () => "approval_required", admit: () => ({ state: "accepted", cap: "approval_required" }), targets: () => [target] },
  });
  const thread = await f.createThread("dsh", enforced ? { profile: "dsh_native_default" } : {});
  expect(await f.client.call({ op: "send", thread, text: "Coordinate", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => (adapters.turns.get(thread)?.length ?? 0) === 1, 3_000, "parent turn");
  const parentTurn = adapters.turns.get(thread)![0]!;
  const call = parentTurn.taskMcp!.call("spawn_task", { target: f.machine.device, project: f.project.id, runtime: "claude",
    text: "Child work" }, 1, new AbortController().signal);
  const card = await f.client.waitFor(thread, record => record.kind === "approval_request" && record.status === "waiting", "spawn approval");
  expect(await f.client.call({ op: "approve", thread, request: card.data.request, bind: card.data.bind,
    decision: "approve_once", scope: "once" })).toMatchObject({ outcome: "accepted" });
  const { task, attempt } = JSON.parse((await call).content[0]!.text) as { task: string; attempt: string };
  const running = await f.client.waitFor(thread, r => r.kind === "task" && r.item === task && r.data.state === "running", "child", 5_000);
  const child = running.data.childThread as string;
  await until(() => (adapters.turns.get(child)?.length ?? 0) === 1, 3_000, "child turn");
  adapters.turns.get(child)![0]!.finish();
  const result = () => daemon.store.items(thread, "user_message").find(item => item.data.taskResultAttempt === attempt);
  await until(() => result()?.status === "pending", 3_000, "queued result");
  // The parent's header loses its authorization while the result waits in its queue.
  const header = daemon.store.item(thread, "itm_thread")!;
  daemon.bosund.threads.get(thread)!.writer.write({ ...header, data: { ...header.data, profile: "dsh_native_default" } });
  const resultItem = result()!.item;
  parentTurn.finish();
  return { daemon, adapters, thread, attempt, result, resultItem };
}

test("a parent refused by the gate keeps the task result undelivered and settles its claim refused", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { daemon, adapters, thread, attempt, result } = await run(f, true);
    await until(() => result()?.status === "cancelled", 3_000, "refused injection");
    expect(daemon.bosund.subtasks.journal.resultDelivery(attempt)).toBe("refused");
    expect(adapters.turns.get(thread)).toHaveLength(1);
    expect(daemon.store.items(thread, "notice").some(item => item.data.code === "task_result_delivered")).toBe(false);
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("off: the same parent takes the result in its next turn", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { adapters, thread, resultItem } = await run(f, false);
    await until(() => (adapters.turns.get(thread)?.length ?? 0) === 2, 3_000, "parent turn with the result");
    expect(adapters.turns.get(thread)![1]!.input.message.item).toBe(resultItem);
  } finally {
    await f.cleanup();
  }
}, 20_000);
