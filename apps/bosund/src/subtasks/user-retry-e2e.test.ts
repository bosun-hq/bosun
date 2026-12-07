import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseTaskRetry, retryActionDigest, type RecordBody } from "@bosun/protocol";
import type { AdapterConfig, BosunMode, RunOutcome, RuntimeAdapter, StartRunInput } from "../adapters/types.ts";
import type { AdapterFactory } from "../thread.ts";
import { fixture, TestClient, until, type Fixture } from "../testing/e2e.ts";
import type { Spawn } from "./journal.ts";
import type { TaskTarget } from "./tools.ts";

interface Turn {
  thread: string;
  input: StartRunInput;
  taskMcp: AdapterConfig["taskMcp"];
  finish(outcome?: Partial<RunOutcome>): void;
}

/** Adapters whose turns stay open until the test finishes them. */
function scriptedAdapters() {
  const turns = new Map<string, Turn[]>();
  let seq = 0;
  const openAdapter: AdapterFactory = async (info, config) => {
    const native = `native_${++seq}_${info.thread}`;
    config.sink.nativeThread?.(native);
    let active: string | null = null;
    let closed = false;
    return {
      runtime: info.runtime as RuntimeAdapter["runtime"],
      runtimeGen: config.runtimeGen,
      nativeThreadId: native,
      steerSemantics: "same_turn",
      route: { provider: info.runtime, model: info.model ?? "test/model", mode: info.mode as BosunMode },
      get activeRunId() { return active; },
      get isClosed() { return closed; },
      async startRun(input: StartRunInput) {
        active = input.run;
        config.sink.record({ kind: "user_message", item: input.message.item, run: input.run, ts: Date.now(), status: "completed",
          data: { text: input.message.text, origin: input.message.origin, from: input.message.from, delivery: input.delivery } });
        config.sink.record({ kind: "run", item: input.run, run: input.run, ts: Date.now(), status: "running", data: {} });
        const done = Promise.withResolvers<RunOutcome>();
        const turn: Turn = { thread: info.thread, input, taskMcp: config.taskMcp, finish(override) {
          const outcome: RunOutcome = { run: input.run, status: "completed", ...override };
          config.sink.record({ kind: "assistant_message", item: "asst_" + input.run, run: input.run, ts: Date.now(),
            status: "completed", data: { text: "finished " + input.run } });
          config.sink.record({ kind: "run", item: input.run, run: input.run, ts: Date.now(), status: outcome.status, data: {} });
          config.taskMcp?.turnEnded?.(input.run);
          active = null;
          done.resolve(outcome);
        } };
        turns.set(info.thread, [...turns.get(info.thread) ?? [], turn]);
        return { ok: true, done: done.promise };
      },
      async close() { closed = true; active = null; },
      async steer() { return { ok: false, code: "stale_run" }; },
      async interrupt() { return { ok: false, code: "stale_run" }; },
      async resolveApproval() { return { ok: false, code: "unknown_request" }; },
      async answer() { return { ok: false, code: "stale_question" }; },
    };
  };
  openAdapter.creationModeCap = () => "full_access";
  openAdapter.permissionModeCap = () => "full_access";
  return { openAdapter, turns };
}

const decode = (reply: { content: { text: string }[] }) => JSON.parse(reply.content[0]!.text);
const failure = { class: "provider_error", retryable: false, message: "synthetic child failure" } as const;

async function setup(f: Fixture, adapters: ReturnType<typeof scriptedAdapters>, mode = "approval_required") {
  const target: TaskTarget = {
    device: f.machine.device, name: "local", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    runtimes: [{ id: "claude", models: ["test/model", "other/model"], loggedIn: true, limited: false }],
    projects: [{ id: f.project.id, name: f.project.id }], defaultModels: { claude: "test/model" },
  };
  const daemon = await f.bosund({
    openAdapter: adapters.openAdapter,
    taskMcp: { cap: () => "full_access", admit: () => ({ state: "accepted", cap: "full_access" }), targets: () => [target] },
  });
  const thread = await f.createThread("claude", { mode });
  expect(await f.client.call({ op: "send", thread, text: "Coordinate the child", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => (adapters.turns.get(thread)?.length ?? 0) === 1, 3_000, "parent turn");
  return { ...daemon, thread, parentTurn: adapters.turns.get(thread)![0]!, target };
}

/** Spawn one child from the parent's held turn, approving it when the parent asks. */
async function spawnChild(f: Fixture, thread: string, turn: Turn, approve: boolean) {
  const call = turn.taskMcp!.call("spawn_task", { target: f.machine.device, project: f.project.id, runtime: "claude",
    text: "Run the synthetic child task" }, 1, new AbortController().signal);
  if (approve) {
    const card = await f.client.waitFor(thread, record => record.kind === "approval_request" && record.status === "waiting", "spawn approval");
    expect(await f.client.call({ op: "approve", thread, request: card.data.request, bind: card.data.bind,
      decision: "approve_once", scope: "once" })).toMatchObject({ outcome: "accepted" });
  }
  const spawned = decode(await call);
  expect(spawned.error).toBeUndefined();
  return spawned as { task: string; attempt: string };
}

const taskCard = (f: Fixture, thread: string, task: string, pred: (card: RecordBody) => boolean, what: string) =>
  f.client.waitFor(thread, record => record.kind === "task" && record.item === task && pred(record), what, 5_000);

function retryBody(card: RecordBody) {
  const retry = parseTaskRetry(card.data.retry);
  return { op: "task_retry", thread: retry.action.thread, task: retry.action.task, attempt: retry.action.from,
    action: retryActionDigest(retry.action), mode: retry.mode, origin: "user" };
}

test("a user retry in an approval-required parent needs no parent approval, withdraws the old result and is delivered once", async () => {
  const f = await fixture({ signedRelay: true });
  const adapters = scriptedAdapters();
  try {
    const { bosund, store, thread, parentTurn } = await setup(f, adapters);
    const { task, attempt } = await spawnChild(f, thread, parentTurn, true);
    const running = await taskCard(f, thread, task, card => card.data.state === "running", "running child");
    const firstChild = running.data.childThread as string;
    await until(() => (adapters.turns.get(firstChild)?.length ?? 0) === 1, 3_000, "first child turn");
    expect(adapters.turns.get(firstChild)![0]!.input.message.text).toBe("Run the synthetic child task");
    adapters.turns.get(firstChild)![0]!.finish({ status: "failed", failure });

    const failed = await taskCard(f, thread, task, card => card.data.state === "failed" && !!card.data.retry, "retry on the failed card");
    const retry = parseTaskRetry(failed.data.retry);
    expect(retry).toMatchObject({ used: 0, limit: 3, action: { from: attempt, model: "test/model", modelSource: "default",
      workspace: "shared", base: null } });
    expect((failed.data.contextSent as { text: string }).text).toBe("Run the synthetic child task");
    // The parent's turn is still open, so the failed attempt's result waits in its queue.
    const pendingResult = () => store.items(thread, "user_message").find(item => item.data.taskResultAttempt === attempt);
    await until(() => pendingResult()?.status === "pending", 3_000, "queued result of the failed attempt");
    const approvals = () => f.client.items(thread).filter(record => record.kind === "approval_request").length;
    expect(approvals()).toBe(1);

    expect(await f.client.call(retryBody(failed))).toMatchObject({ outcome: "accepted", disposition: "applied", thread });
    expect(pendingResult()).toMatchObject({ status: "cancelled", data: { reason: "superseded" } });
    expect(bosund.subtasks.journal.resultDelivery(attempt)).toBe("refused");
    const next = await taskCard(f, thread, task, card => card.data.attempt === `${task}.a2` && card.data.state === "running", "retried child");
    expect(next.data).toMatchObject({ supersedes: attempt });
    const secondChild = next.data.childThread as string;
    expect(secondChild).not.toBe(firstChild);
    await until(() => (adapters.turns.get(secondChild)?.length ?? 0) === 1, 3_000, "retried child turn");
    expect(adapters.turns.get(secondChild)![0]!.input.message.text).toBe("Run the synthetic child task");
    expect(store.thread(secondChild)?.model).toBe("test/model");
    adapters.turns.get(secondChild)![0]!.finish();
    await taskCard(f, thread, task, card => card.data.state === "done", "retried child done");
    expect(approvals()).toBe(1);

    // The parent's next turn takes the retried attempt's result once, and never the withdrawn one.
    const queued = () => store.items(thread, "user_message").find(item => item.data.taskResultAttempt === `${task}.a2`);
    await until(() => queued()?.status === "pending", 3_000, "queued result of the retried attempt");
    const resultItem = queued()!.item;
    parentTurn.finish();
    await until(() => (adapters.turns.get(thread)?.length ?? 0) === 2, 3_000, "parent turn with the result");
    expect(adapters.turns.get(thread)![1]!.input.message.text).toStartWith(`[result of ${task}]`);
    expect(adapters.turns.get(thread)![1]!.input.message.item).toBe(resultItem);
    expect(pendingResult()?.status).toBe("cancelled");
    expect(adapters.turns.get(thread)!.filter(turn => turn.input.message.text.startsWith("[result of"))).toHaveLength(1);
    expect(bosund.subtasks.journal.userRetriesUsed(task)).toBe(1);
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("routing refuses a malformed body before any thread lookup, and a failure mid-apply rolls back and replays", async () => {
  const f = await fixture({ signedRelay: true });
  const adapters = scriptedAdapters();
  try {
    const { bosund, store, thread, parentTurn } = await setup(f, adapters, "full_access");
    const unknown = { op: "task_retry", thread: "thr_unknown", task: "tsk_x", attempt: "tsk_x.a1", action: "A".repeat(43),
      mode: "approval_required", origin: "user" };
    expect(await f.client.call({ ...unknown, mode: "auto" })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await f.client.call(unknown)).toMatchObject({ outcome: "rejected", reason: "unknown_thread" });
    const deletionFenced = store.deletionFenced.bind(store);
    store.deletionFenced = id => id === unknown.thread || deletionFenced(id);
    try {
      expect(await f.client.call({ ...unknown, mode: "auto" })).toMatchObject({ outcome: "rejected", reason: "invalid" });
      expect(await f.client.call(unknown)).toMatchObject({ outcome: "rejected", reason: "busy" });
    } finally {
      store.deletionFenced = deletionFenced;
    }


    const { task, attempt } = await spawnChild(f, thread, parentTurn, false);
    const running = await taskCard(f, thread, task, card => card.data.state === "running", "running child");
    await until(() => (adapters.turns.get(running.data.childThread as string)?.length ?? 0) === 1, 3_000, "child turn");
    adapters.turns.get(running.data.childThread as string)![0]!.finish({ status: "failed", failure });
    const failed = await taskCard(f, thread, task, card => card.data.state === "failed" && !!card.data.retry, "retry card");
    const pendingResult = () => store.items(thread, "user_message").find(item => item.data.taskResultAttempt === attempt);
    await until(() => pendingResult()?.status === "pending", 3_000, "queued result");

    // Fail after the counter is spent and the old result was withdrawn through the thread writer.
    const db = store.log.db;
    db.run(`CREATE TRIGGER fail_retry BEFORE INSERT ON subtask_user_retry BEGIN SELECT RAISE(ABORT, 'synthetic'); END`);
    const body = retryBody(failed);
    const first = await f.client.call(body);
    expect(first).toMatchObject({ outcome: "rejected", reason: "internal_error" });
    expect(bosund.subtasks.journal.userRetriesUsed(task)).toBe(0);
    expect(bosund.subtasks.parent(task)).toMatchObject({ attempt, current: true, state: "failed" });
    expect(pendingResult()?.status).toBe("pending");
    expect(bosund.subtasks.journal.resultDelivery(attempt)).toBe("claimed");
    expect(f.logs.some(line => line.includes(`command failed id=${first.id}`))).toBe(true);
    expect(store.ledger(f.client.keys.device, first.id)?.outcome).toBe("rejected:internal_error");

    // The same command id replays the saved failure; only a new decision is a new command.
    db.run("DROP TRIGGER fail_retry");
    const replays = f.logs.length;
    await f.client.command(body, { id: first.id });
    await Bun.sleep(300);
    expect(f.logs.slice(replays).some(line => line.includes(first.id))).toBe(false);
    expect(store.ledger(f.client.keys.device, first.id)?.outcome).toBe("rejected:internal_error");
    expect(bosund.subtasks.journal.userRetriesUsed(task)).toBe(0);
    expect(await f.client.call(body)).toMatchObject({ outcome: "accepted" });
    expect(pendingResult()).toMatchObject({ status: "cancelled", data: { reason: "superseded" } });
    // The writer's chain survived the rollback: the client keeps verifying new records.
    const retried = await taskCard(f, thread, task, card => card.data.attempt === `${task}.a2` && card.data.state === "running",
      "retried card");
    await until(() => (adapters.turns.get(retried.data.childThread as string)?.length ?? 0) === 1, 3_000, "retried child turn");
    expect(bosund.subtasks.journal.userRetriesUsed(task)).toBe(1);
    // A second press of the same card is stale; the parent agent's own tool cannot send a user retry.
    expect(await f.client.call(body)).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
    expect(bosund.subtasks.journal.userRetriesUsed(task)).toBe(1);
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("a result message that already reached dispatch keeps the retry busy and spends nothing", async () => {
  const f = await fixture({ signedRelay: true });
  const adapters = scriptedAdapters();
  try {
    const { bosund, store, thread, parentTurn } = await setup(f, adapters, "full_access");
    const { machines } = decode(await parentTurn.taskMcp!.call("list_targets", {}, 1, new AbortController().signal));
    expect(machines[0]).not.toHaveProperty("defaultModels");
    expect(machines[0]).not.toHaveProperty("taskOrchestrationV1");
    const { task, attempt } = await spawnChild(f, thread, parentTurn, false);
    const running = await taskCard(f, thread, task, card => card.data.state === "running", "running child");
    await until(() => (adapters.turns.get(running.data.childThread as string)?.length ?? 0) === 1, 3_000, "child turn");
    adapters.turns.get(running.data.childThread as string)![0]!.finish({ status: "failed", failure });
    const failed = await taskCard(f, thread, task, card => card.data.state === "failed" && !!card.data.retry, "retry card");
    const message = () => store.items(thread, "user_message").find(item => item.data.taskResultAttempt === attempt);
    await until(() => message()?.status === "pending", 3_000, "queued result");
    // Record the handoff boundary the dispatcher writes before the native call.
    const runtime = (bosund as unknown as { threads: Map<string, { writer: { write(body: RecordBody): unknown } }> }).threads.get(thread)!;
    runtime.writer.write({ ...message()!, status: "running", ts: Date.now(),
      data: { ...message()!.data, dispatch: { state: "dispatching", run: "run_synthetic", at: Date.now() } } });
    expect(await f.client.call(retryBody(failed))).toMatchObject({ outcome: "rejected", reason: "busy" });
    expect(bosund.subtasks.journal.userRetriesUsed(task)).toBe(0);
    expect(bosund.subtasks.parent(task)).toMatchObject({ attempt, current: true });
    expect(bosund.subtasks.journal.resultDelivery(attempt)).toBe("claimed");
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("across two machines the retried spawn meets the target's ask policy and mode cap again", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const adapters = scriptedAdapters();
  const childAdapters = scriptedAdapters();
  const childClient = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  const childProject = { id: "prj_child", path: join(f.dir, "child-project") };
  try {
    mkdirSync(childProject.path);
    const child = await f.bosund({
      machine: f.peer, openAdapter: childAdapters.openAdapter,
      projects: { resolve: id => id === childProject.id ? childProject : undefined, list: () => [childProject] },
      taskMcp: { targets: () => [], cap: () => undefined, admit: () => ({ state: "accepted", cap: "full_access" }) },
    });
    await childClient.connect();
    const target: TaskTarget = {
      device: f.peer.device, name: "Target", online: true, lastSeen: null, policy: "ask", taskOrchestrationV1: true,
      runtimes: [{ id: "claude", models: ["test/model"], loggedIn: true, limited: false }],
      projects: [{ id: childProject.id, name: "Child" }], defaultModels: { claude: "test/model" },
    };
    const source = await f.bosund({ openAdapter: adapters.openAdapter,
      taskMcp: { cap: () => "full_access", targets: () => [target] } });
    const thread = await f.createThread("claude", { mode: "full_access" });
    expect(await f.client.call({ op: "send", thread, text: "Delegate", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    await until(() => (adapters.turns.get(thread)?.length ?? 0) === 1, 3_000, "parent turn");
    const spawned = decode(await adapters.turns.get(thread)![0]!.taskMcp!.call("spawn_task", { target: f.peer.device,
      project: childProject.id, runtime: "claude", text: "Remote synthetic task" }, 1, new AbortController().signal));
    expect(spawned.error).toBeUndefined();
    const task = spawned.task as string;

    const received: Spawn[] = [];
    const acceptAndFinish = async (attempt: string, outcome: Partial<RunOutcome>) => {
      await until(() => !!child.bosund.subtasks.journal.target(attempt)?.policyOffer, 5_000, "target's policy offer");
      const offer = child.bosund.subtasks.journal.target(attempt)!.policyOffer!;
      expect(await childClient.call({ op: "task_decide", task, attempt, request: offer.data.request,
        spawnDigest: offer.data.spawnDigest, decision: "accept" })).toMatchObject({ outcome: "accepted" });
      await until(() => !!child.bosund.subtasks.journal.target(attempt)?.childThread &&
        (childAdapters.turns.get(child.bosund.subtasks.journal.target(attempt)!.childThread!)?.length ?? 0) === 1, 5_000, "remote child turn");
      const childThread = child.bosund.subtasks.journal.target(attempt)!.childThread!;
      expect(childAdapters.turns.get(childThread)![0]!.input.message.text).toBe("Remote synthetic task");
      received.push(structuredClone(child.bosund.subtasks.journal.target(attempt)!.spawn!));
      // The target's own policy still narrows the mode the parent approved.
      expect(child.store.thread(childThread)?.mode).toBe("approval_required");
      childAdapters.turns.get(childThread)![0]!.finish(outcome);
      return childThread;
    };
    const firstChild = await acceptAndFinish(spawned.attempt, { status: "failed", failure });
    const failed = await taskCard(f, thread, task, card => card.data.state === "failed" && !!card.data.retry, "remote retry card");
    expect(parseTaskRetry(failed.data.retry).action).toMatchObject({ target: f.peer.device, model: "test/model", modelSource: "default" });
    expect(await f.client.call(retryBody(failed))).toMatchObject({ outcome: "accepted" });
    const pending = await taskCard(f, thread, task, card => card.data.attempt === `${task}.a2` && card.data.state === "pending_policy",
      "retried attempt waits for the target's decision");
    expect(pending.data.supersedes).toBe(spawned.attempt);
    const secondChild = await acceptAndFinish(`${task}.a2`, {});
    expect(secondChild).not.toBe(firstChild);
    expect(child.store.thread(secondChild)?.model).toBe("test/model");
    // What the target opened from the sealed spawns differs only in attempt, child key, expiry, mode and the explicit model.
    const strip = ({ attempt: _a, childKey: _k, notAfter: _n, mode: _m, model: _model, ...rest }: Spawn) => rest;
    expect(received).toHaveLength(2);
    expect(strip(received[1]!)).toEqual(strip(received[0]!));
    expect(received[0]!.model).toBeUndefined();
    expect(received[1]).toMatchObject({ attempt: `${task}.a2`, model: "test/model" });
    expect(received[1]!.childKey.thread).not.toBe(received[0]!.childKey.thread);
    await taskCard(f, thread, task, card => card.data.attempt === `${task}.a2` && card.data.state === "done", "remote retry done");
    expect(source.bosund.subtasks.journal.userRetriesUsed(task)).toBe(1);
  } finally {
    childClient.disconnect();
    await f.cleanup();
  }
}, 30_000);
