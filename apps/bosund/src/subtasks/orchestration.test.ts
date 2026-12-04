import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest,
  openCommand, subtaskKey } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { type Effect, type ParentAttempt, type Spawn, Subtasks, SubtaskJournal, type TaskAck } from "./index.ts";
import { waitForAttempts } from "./wait.ts";

const delegation = { runtimeGen: "parent_generation", deliveryRun: "run_parent", dependencies: [],
  includeResults: false, callerMode: "full_access" } as const;
const parentThread = "thr_parent";

function fixture(options: { maxActiveChildren?: number; queueLimit?: number } = {}) {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const target = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  for (const device of [machine, target]) list.append(addEntry(list, deviceSigner(client), joinRequest(device, keys.account), 2));
  const activeMachine = (device: string) => device === machine.device || device === target.device;
  const policy = { activeMachine, activeClient: (device: string) => device === client.device,
    projectDirectory: () => "/fixture", supportedRuntime: (runtime: string) => runtime === "codex" };
  const db = new Database(":memory:");
  const clock = { at: 10 };
  const spawnIntents: string[] = [];
  const cancelIntents: string[] = [];
  const coordinator = () => new Subtasks(machine.device, new SubtaskJournal(db), () => clock.at, policy, {
    stage: spawn => { spawnIntents.push(spawn.attempt); },
    cancel: row => { cancelIntents.push(row.attempt); },
  }, { account: keys.account, ...options });
  const p = coordinator();
  const fromTarget = { role: "machine", device: target.device } as const;
  const spawn = (task: string, attempt = 1, thread = parentThread): Omit<Spawn, "notAfter"> => ({
    task, attempt: `${task}.a${attempt}`, parentThread: thread, parentRun: "run_parent", target: target.device,
    runtime: "codex", project: "prj_test", mode: "auto_edit", text: "Synthetic scheduler fixture",
    refs: [], attachments: [], childKey: subtaskKey({ account: keys.account, target: target.device }).spawn,
    orchestrationVersion: 1,
  });
  const userCommand = (op: "task_cancel" | "task_reopen", row: ParentAttempt, commandId: string, chain?: string) => {
    const envelope = buildCommand({ list, from: client, to: machine.device, id: commandId, body: {
      op, thread: row.parentThread, task: row.task, attempt: row.attempt, origin: "user", ...(chain !== undefined && { chain }),
    } });
    const opened = openCommand(envelope, { list, me: machine });
    const { ckpt: _checkpoint, ...operation } = opened.body;
    return p.receiveCommand(opened.sender, opened.envelope.id, operation);
  };
  return { p, clock, coordinator, spawn, spawnIntents, cancelIntents, fromTarget, userCommand, db, machine, target };
}

function effects<T extends Effect["kind"]>(parent: Subtasks, kind: T): Extract<Effect, { kind: T }>[] {
  return parent.journal.effects(1_000).map(({ effect }) => effect)
    .filter((effect): effect is Extract<Effect, { kind: T }> => effect.kind === kind);
}

function rejection(run: () => unknown): string {
  try { run(); } catch (error) { if (error instanceof ProtocolError) return error.code; throw error; }
  throw new Error("expected ProtocolError");
}

function dispose(db: Database, run: () => void): void {
  try { run(); } finally { db.close(); }
}

test("the fifth child waits in FIFO for an earlier child to end and keeps its place after restart", () => {
  const f = fixture();
  dispose(f.db, () => {
    for (const task of ["tsk_1", "tsk_2", "tsk_3", "tsk_4", "tsk_5", "tsk_6"]) {
      f.p.spawn(f.spawn(task), `cmd_${task}`, delegation);
    }
    expect(f.spawnIntents).toEqual(["tsk_1.a1", "tsk_2.a1", "tsk_3.a1", "tsk_4.a1"]);
    expect(f.p.parent("tsk_5")).toMatchObject({ state: "queued", queue: { position: 1, limit: 4, reason: "fan_out" },
      lifecycle: { settled: false, ended: false, destroyed: false } });
    expect(f.p.parent("tsk_6")).toMatchObject({ state: "queued", queue: { position: 2 } });
    expect(f.p.spawn(f.spawn("tsk_other", 1, "thr_other"), "cmd_other", delegation).state).toBe("requested");

    const restarted = f.coordinator();
    restarted.advanceQueue();
    expect(f.spawnIntents).toHaveLength(5);
    const first = { task: "tsk_1", attempt: "tsk_1.a1" };
    expect(restarted.observeAck(f.fromTarget, { ...first, state: "accepted" })).toBe(true);
    expect(restarted.observeAck(f.fromTarget, { ...first, state: "running", run: "run_1" })).toBe(true);
    expect(restarted.observeAck(f.fromTarget, { ...first, state: "done", result: "finished" })).toBe(true);
    restarted.advanceQueue();
    expect(f.spawnIntents.slice(4)).toEqual(["tsk_other.a1", "tsk_5.a1"]);
    expect(restarted.parent("tsk_5")?.state).toBe("requested");
    expect(restarted.parent("tsk_6")).toMatchObject({ state: "queued", queue: { position: 1 } });
    expect(effects(restarted, "result")).toHaveLength(1);
  });
});

test("queue saturation rejects new tasks atomically and cancelling a queued task blocks its dependents", () => {
  const f = fixture({ maxActiveChildren: 2, queueLimit: 1 });
  dispose(f.db, () => {
    expect(f.p.spawn(f.spawn("tsk_active"), "cmd_active", delegation).state).toBe("requested");
    expect(f.p.spawn(f.spawn("tsk_active_2"), "cmd_active_2", delegation).state).toBe("requested");
    expect(f.p.spawn(f.spawn("tsk_queued"), "cmd_queued", delegation)).toMatchObject({
      state: "queued", queue: { position: 1, limit: 2, reason: "fan_out" },
    });
    expect(rejection(() => f.p.spawn(f.spawn("tsk_rejected"), "cmd_rejected", delegation))).toBe("queue_full");
    expect(f.p.parent("tsk_rejected")).toBeNull();
    f.p.spawn(f.spawn("tsk_dependent"), "cmd_dependent", { ...delegation, dependencies: ["tsk_queued"] });
    expect(f.p.parent("tsk_dependent")).toMatchObject({ state: "blocked", blockedBy: ["tsk_queued"] });

    expect(f.p.cancel("tsk_queued", "cancelled in queue")).toBe(true);
    expect(f.p.parent("tsk_queued")).toMatchObject({ state: "cancelled", lifecycle: { settled: true, ended: true } });
    expect(f.p.parent("tsk_dependent")).toMatchObject({ state: "blocked_failed", blockedBy: ["tsk_queued"] });
    expect(f.cancelIntents).toEqual([]);
    expect(f.p.spawn(f.spawn("tsk_rejected"), "cmd_rejected", delegation).state).toBe("queued");
    expect(f.spawnIntents).toEqual(["tsk_active.a1", "tsk_active_2.a1"]);
  });
});

test("signed cancellation of a stalled and offline child holds the slot until exact end proof", async () => {
  const f = fixture({ maxActiveChildren: 1 });
  try {
    const old = f.p.spawn(f.spawn("tsk_stalled"), "cmd_stalled", delegation);
    const waiting = f.p.spawn(f.spawn("tsk_waiting"), "cmd_waiting", delegation);
    const attempt = { task: old.task, attempt: old.attempt };
    expect(f.p.observeAck(f.fromTarget, { ...attempt, state: "accepted" })).toBe(true);
    expect(f.p.observeAck(f.fromTarget, { ...attempt, state: "running", run: "run_old" })).toBe(true);
    f.clock.at += 60_001;
    f.p.observePresence(f.target.device, false);
    f.p.tick();
    expect(f.p.parent(old.task)).toMatchObject({ state: "stalled", lifecycle: { settled: false, ended: false } });
    expect(await waitForAttempts(f.p.journal, [old.attempt, waiting.attempt], { until: "any", timeoutSec: 0 },
      new AbortController().signal, 30)).toMatchObject({ timedOut: true });

    const stopped = f.userCommand("task_cancel", old, "cmd_user_cancel");
    expect(stopped).toMatchObject({ kind: "final", result: { outcome: "accepted" } });
    expect(f.userCommand("task_cancel", old, "cmd_user_cancel")).toMatchObject({ kind: "replay" });
    expect(f.p.observeRevoke(attempt, "cmd_stalled", "already_delivered")).toBe(false);
    expect(f.p.observeAck({ device: f.machine.device, role: "machine" }, { ...attempt, state: "cancelled" })).toBe(false);
    f.p.advanceQueue();
    expect(f.p.parent(old.task)).toMatchObject({ state: "cancelling", lifecycle: { ended: false } });
    expect(f.spawnIntents).toEqual([old.attempt]);
    expect(f.cancelIntents).toEqual([old.attempt]);

    const wake = waitForAttempts(f.p.journal, [old.attempt], { until: "all", timeoutSec: 5 }, new AbortController().signal, 30);
    expect(f.p.observeAck(f.fromTarget, { ...attempt, state: "cancelled" })).toBe(true);
    expect(await wake).toMatchObject({ timedOut: false, rows: [{ state: "cancelled", lifecycle: { ended: true } }] });
    f.p.advanceQueue();
    expect(f.spawnIntents).toEqual([old.attempt, waiting.attempt]);
  } finally { f.db.close(); }
});

test("three distinct failed starts open the breaker, a signed reopen queues behind an occupied slot", () => {
  const f = fixture({ maxActiveChildren: 1, queueLimit: 1 });
  dispose(f.db, () => {
    const initial = f.p.spawn(f.spawn("tsk_breaker"), "cmd_initial", delegation);
    const chain = initial.breaker!.chain;
    expect(f.userCommand("task_reopen", initial, "cmd_closed", chain)).toMatchObject({ result: { reason: "breaker_not_open" } });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const id = { task: initial.task, attempt: `${initial.task}.a${attempt}` };
      expect(f.p.observeAck(f.fromTarget, { ...id, state: "accepted" })).toBe(true);
      const refusal: TaskAck = { ...id, state: "not_started", startFailure: "native_start_refused", reason: "runtime_unavailable" };
      expect(f.p.observeAck(f.fromTarget, refusal)).toBe(true);
      expect(f.p.observeAck(f.fromTarget, refusal)).toBe(false);
      if (attempt < 3) {
        const retry = f.p.parent(initial.task)!;
        expect(retry).toMatchObject({ attempt: `${initial.task}.a${attempt + 1}`, breaker: { chain, failedStarts: attempt },
          lifecycle: { settled: false } });
        expect(effects(f.p, "result")).toHaveLength(0);
        f.p.advanceAutomaticRetries();
        expect(f.p.parent(initial.task)?.state).toBe("requested");
      }
    }
    const failed = f.p.parent(initial.task)!;
    expect(failed).toMatchObject({ state: "failed", breaker: { state: "open", chain, failedStarts: 3 },
      outcome: { state: "not_started" }, lifecycle: { attemptState: "not_started", settled: true, ended: true, destroyed: false } });
    expect(effects(f.p, "result")).toHaveLength(1);
    expect(f.spawnIntents).toEqual(["tsk_breaker.a1", "tsk_breaker.a2", "tsk_breaker.a3"]);
    expect(rejection(() => f.p.reassign(f.spawn(initial.task, 4), "cmd_agent_retry", "retry", delegation))).toBe("breaker_open");
    expect(f.p.receiveCommand(f.fromTarget, "cmd_machine_reopen", { op: "task_reopen", thread: parentThread, task: failed.task,
      attempt: failed.attempt, chain, origin: "user" })).toMatchObject({ result: { reason: "not_client" } });
    expect(f.userCommand("task_reopen", failed, "cmd_stale_chain", "stale-chain")).toMatchObject({ result: { reason: "stale_attempt" } });

    f.p.spawn(f.spawn("tsk_occupant"), "cmd_occupant", delegation);
    f.p.spawn(f.spawn("tsk_queued"), "cmd_queued", delegation);
    expect(f.userCommand("task_reopen", failed, "cmd_user_reopen", chain)).toMatchObject({ kind: "final", result: { outcome: "accepted" } });
    expect(f.userCommand("task_reopen", failed, "cmd_user_reopen", chain)).toMatchObject({ kind: "replay" });
    const reopened = f.p.parent(failed.task)!;
    expect(reopened).toMatchObject({ attempt: "tsk_breaker.a4", breaker: { state: "closed", failedStarts: 0 } });
    expect(reopened.breaker?.chain).not.toBe(chain);
    f.p.advanceAutomaticRetries();
    expect(f.p.parent(reopened.task)).toMatchObject({ state: "blocked", queueApproved: true });
    expect(f.p.cancel("tsk_queued", "freed a queue position")).toBe(true);
    f.p.advanceQueue();
    expect(f.p.parent(reopened.task)).toMatchObject({ state: "queued", queue: { position: 1, limit: 1 } });
    expect(f.spawnIntents).not.toContain(reopened.attempt);
  });
});

test("the same task cannot launch on a spare slot while its stalled attempt retires", () => {
  const f = fixture({ maxActiveChildren: 2 });
  dispose(f.db, () => {
    const old = f.p.spawn(f.spawn("tsk_reassign"), "cmd_old", delegation);
    const id = { task: old.task, attempt: old.attempt };
    expect(f.p.observeAck(f.fromTarget, { ...id, state: "accepted" })).toBe(true);
    expect(f.p.observeAck(f.fromTarget, { ...id, state: "running", run: "run_old" })).toBe(true);
    f.clock.at += 60_001;
    f.p.tick();
    expect(f.p.parent(old.task)?.state).toBe("stalled");

    const replacement = f.p.reassign(f.spawn(old.task, 2), "cmd_next", "reassigned", delegation);
    expect(replacement).toMatchObject({ state: "blocked", retiring: old.attempt });
    f.p.advanceQueue();
    expect(f.spawnIntents).toEqual([old.attempt]);
    expect(f.p.observeAck(f.fromTarget, { ...id, state: "cancelled" })).toBe(true);
    const ready = f.p.parent(old.task)!;
    expect(f.p.dispatchStaged(ready.attempt, ready.staged!.digest)).toBe(true);
    expect(f.spawnIntents).toEqual([old.attempt, replacement.attempt]);
  });
});
