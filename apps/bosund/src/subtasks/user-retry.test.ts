import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest,
  openCommand, subtaskKey } from "@bosun/identity";
import { commandDigest, retryActionDigest, type CommandEnvelope, type ResultReason } from "@bosun/protocol";
import { type ParentAttempt, type SealedSpawn, type Spawn, Subtasks, SubtaskJournal, type UserRetryHost } from "./index.ts";
import type { TaskTarget } from "./tools.ts";
import { RetryInvariantError } from "./user-retry.ts";

const delegation = { runtimeGen: "parent_generation", deliveryRun: "run_parent", dependencies: [],
  includeResults: false, callerMode: "full_access" } as const;
const parentThread = "thr_parent";
const failure = { class: "provider_error", retryable: false, message: "synthetic failure" } as const;

function fixture(options: { maxActiveChildren?: number; queueLimit?: number } = {}) {
  const { keys } = createAccount();
  const client = createDevice("client");
  const other = createDevice("client");
  const machine = createDevice("machine");
  const target = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  for (const device of [other, machine, target]) list.append(addEntry(list, deviceSigner(client), joinRequest(device, keys.account), 2));
  const policy = { activeMachine: (device: string) => device === machine.device || device === target.device,
    activeClient: (device: string) => device === client.device || device === other.device,
    projectDirectory: () => "/fixture", supportedRuntime: (runtime: string) => runtime === "codex" };
  const db = new Database(":memory:");
  const clock = { at: 1_000 };
  const fenced = new Set<string>();
  const staged: { spawn: Spawn; id: string; sealed?: SealedSpawn }[] = [];
  const seals: SealedSpawn[] = [];
  let revalidations = 0;
  const targets: TaskTarget[] = [{
    device: target.device, name: "Target", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    runtimes: [{ id: "codex", models: ["gpt-a", "gpt-b"], loggedIn: true, limited: false }],
    projects: [{ id: "prj_test", name: "Project" }], defaultModels: { codex: "gpt-a" },
  }];
  const env = {
    parentMode: "full_access" as string | undefined, child: false, allowChildSpawn: false, ready: true,
    cap: "full_access" as UserRetryHost extends { cap(t: string): infer C } ? C : never,
    seal: undefined as ResultReason | undefined,
    withdrawal: (_row: ParentAttempt) => "busy" as "busy" | (() => void),
  };
  const host: UserRetryHost = {
    targets: () => targets, cap: () => env.cap, unknownPolicyAdmitted: false,
    parentMode: () => env.parentMode, childThread: () => env.child, allowChildSpawn: () => env.allowChildSpawn,
    runtimeGen: () => "generation_now",
    sealSpawn: (spawn, id) => {
      if (env.seal) return { reason: env.seal };
      const sealed = { spawn: structuredClone(spawn), envelope: { id, to: spawn.target } as unknown as CommandEnvelope, at: clock.at };
      seals.push(sealed);
      return sealed;
    },
    withdrawal: row => env.withdrawal(row),
    dequeueReady: () => env.ready,
  };
  const coordinator = () => new Subtasks(machine.device, new SubtaskJournal(db), () => clock.at, policy, {
    stage: (spawn, id, sealed) => { staged.push({ spawn: structuredClone(spawn), id, ...(sealed && { sealed }) }); },
    cancel: () => {},
    revalidate: () => { revalidations++; return true; },
    retry: host,
  }, { account: keys.account, deletionFenced: thread => fenced.has(thread), ...options });
  const p = coordinator();
  const fromTarget = { role: "machine", device: target.device } as const;
  const spawn = (task: string, extra: Partial<Spawn> = {}, attempt = 1): Omit<Spawn, "notAfter"> => ({
    task, attempt: `${task}.a${attempt}`, parentThread, parentRun: "run_parent", target: target.device,
    runtime: "codex", project: "prj_test", mode: "auto_edit", text: "Synthetic retry fixture",
    refs: [], attachments: [], childKey: subtaskKey({ account: keys.account, target: target.device }).spawn,
    orchestrationVersion: 1, ...extra,
  });
  /** Spawn and end an attempt with the given terminal ack. */
  const ended = (task: string, extra: Partial<Spawn> = {}, state: "failed" | "cancelled" | "done" | "declined" = "failed") => {
    const row = p.spawn(spawn(task, extra), `cmd_${task}`, delegation);
    const id = { task: row.task, attempt: row.attempt };
    if (state === "declined") {
      expect(p.observeAck(fromTarget, { ...id, state: "pending_policy" })).toBe(true);
      expect(p.observeAck(fromTarget, { ...id, state: "declined" })).toBe(true);
      return p.parent(task)!;
    }
    expect(p.observeAck(fromTarget, { ...id, state: "accepted" })).toBe(true);
    expect(p.observeAck(fromTarget, { ...id, state: "running", run: "run_" + task })).toBe(true);
    const ack = state === "failed" ? { ...id, state, failure } : state === "done" ? { ...id, state, result: "ok" } : { ...id, state };
    expect(p.observeAck(fromTarget, ack)).toBe(true);
    return p.parent(task)!;
  };
  let commands = 0;
  const retry = (row: ParentAttempt, change: { action?: string; mode?: string; id?: string; as?: typeof client;
    body?: Record<string, unknown> } = {}) => {
    const card = p.retryCard(row);
    const body = { op: "task_retry", thread: row.parentThread, task: row.task, attempt: row.attempt,
      action: change.action ?? (card ? retryActionDigest(card.action) : "A".repeat(43)), mode: change.mode ?? "full_access",
      origin: "user", ...change.body };
    const id = change.id ?? `cmd_retry_${++commands}`;
    const envelope = buildCommand({ list, from: change.as ?? client, to: machine.device, id, body });
    const opened = openCommand(envelope, { list, me: machine });
    const { ckpt: _checkpoint, ...operation } = opened.body;
    const receipt = p.receiveCommand(opened.sender, opened.envelope.id, operation);
    if (receipt.kind === "drop") throw new Error("dropped");
    return receipt.result;
  };
  const version = () => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  /** Everything a refusal must leave unchanged. */
  const state = () => ({
    parents: p.journal.parents(),
    counters: db.query("SELECT * FROM subtask_task_counter").all(),
    snapshots: db.query("SELECT * FROM subtask_user_retry").all(),
    fences: db.query("SELECT * FROM subtask_user_retry_fence").all(),
    claims: db.query("SELECT * FROM subtask_result_claim").all(),
    staged: staged.length,
    version: version(),
  });
  return { p, db, clock, fenced, staged, seals, targets, env, coordinator, spawn, ended, retry, state, version, fromTarget,
    client, other, machine, target, keys, revalidations: () => revalidations };
}

type Fixture = ReturnType<typeof fixture>;

function dispose(f: Fixture, run: () => void): void {
  try { run(); } finally { f.db.close(); }
}

test("an ended attempt publishes a retry action that pins the target's current default model", () => {
  const f = fixture();
  dispose(f, () => {
    const omitted = f.ended("tsk_default");
    const card = f.p.retryCard(omitted)!;
    expect(card).toEqual({ used: 0, limit: 3, mode: "auto_edit", action: {
      v: 1, orchestrationVersion: 1, thread: parentThread, task: "tsk_default", from: "tsk_default.a1", target: f.target.device,
      project: "prj_test", runtime: "codex", model: "gpt-a", modelSource: "default", workspace: "shared", base: null,
      returns: null, text: commandDigest("Synthetic retry fixture"), attachments: [], refs: [], dependencies: [], peers: [],
      includeResults: false,
    } });
    const sent = f.ended("tsk_sent", { model: "gpt-b", returns: { type: "object" } }, "cancelled");
    expect(f.p.retryCard(sent)?.action).toMatchObject({ model: "gpt-b", modelSource: "sent", returns: commandDigest({ type: "object" }) });
    expect(f.p.retryCard(f.ended("tsk_not_started"))?.action.from).toBe("tsk_not_started.a1");
  });
});

test.each([
  ["a done attempt", (f: Fixture) => f.ended("tsk_x", {}, "done")],
  ["a declined attempt", (f: Fixture) => f.ended("tsk_x", {}, "declined")],
  ["a worktree attempt", (f: Fixture) => f.ended("tsk_x", { workspace: "worktree", base: "a".repeat(40) })],
  ["a worktree attempt without a base", (f: Fixture) => f.ended("tsk_x", { workspace: "worktree" })],
  ["references", (f: Fixture) => f.ended("tsk_x", { refs: [{ ref: "ref_1" }] })],
  ["attachments", (f: Fixture) => f.ended("tsk_x", { attachments: [{ id: "att_1", name: "a.txt", mime: "text/plain", size: 1 }] })],
  ["an unresolved default model", (f: Fixture) => { delete f.targets[0]!.defaultModels; return f.ended("tsk_x"); }],
  ["a running attempt", (f: Fixture) => f.p.spawn(f.spawn("tsk_x"), "cmd_x", delegation)],
])("no retry action for %s", (_name, make) => {
  const f = fixture();
  dispose(f, () => {
    expect(f.p.retryCard(make(f))).toBeUndefined();
  });
});

test("no retry action for a task with dependencies, or once its three retries are spent", () => {
  const f = fixture();
  dispose(f, () => {
    f.ended("tsk_dep", {}, "done");
    const blocked = f.p.spawn(f.spawn("tsk_x"), "cmd_x", { ...delegation, dependencies: ["tsk_dep"] });
    expect(f.p.dispatchStaged(blocked.attempt, f.p.parent("tsk_x")!.staged!.digest)).toBe(true);
    const row = f.p.parent("tsk_x")!;
    const id = { task: row.task, attempt: row.attempt };
    f.p.observeAck(f.fromTarget, { ...id, state: "accepted" });
    f.p.observeAck(f.fromTarget, { ...id, state: "running", run: "run_x" });
    f.p.observeAck(f.fromTarget, { ...id, state: "failed", failure });
    expect(f.p.parent("tsk_x")?.state).toBe("failed");
    expect(f.p.retryCard(f.p.parent("tsk_x")!)).toBeUndefined();
    f.db.run("INSERT INTO subtask_task_counter VALUES ('tsk_dep', 3)");
    const limited = f.ended("tsk_limited");
    f.db.run("INSERT INTO subtask_task_counter VALUES ('tsk_limited', 3)");
    expect(f.p.retryCard(limited)).toBeUndefined();
  });
});

test("an admitted retry spends one retry, supersedes the ended attempt and dispatches its exact stored spawn", () => {
  const f = fixture();
  dispose(f, () => {
    const old = f.ended("tsk_1");
    const card = f.p.retryCard(old)!;
    expect(f.retry(old)).toMatchObject({ outcome: "accepted", disposition: "applied", thread: parentThread });
    const next = f.p.parent("tsk_1")!;
    expect(next).toMatchObject({ attempt: "tsk_1.a2", state: "requested", current: true, userRetry: { from: "tsk_1.a1" },
      supersedes: "tsk_1.a1", effectiveMode: "auto_edit", sentText: "Synthetic retry fixture" });
    expect(next.pendingSpawn).toBeUndefined();
    expect(next.staged).toBeUndefined();
    expect(next.retiring).toBeUndefined();
    expect(next.delegation).toMatchObject({ number: 2, runtimeGen: "generation_now", deliveryRun: "run_parent",
      dependencies: [], includeResults: false, callerMode: "full_access", input: { model: "gpt-a", mode: "auto_edit" } });
    expect(next.delegation?.deliverySession).toBeUndefined();
    expect(f.p.journal.parent("tsk_1.a1")?.current).toBe(false);
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(1);

    const snapshot = f.p.journal.userRetry("tsk_1.a2")!;
    expect(snapshot).toMatchObject({ task: "tsk_1", from: "tsk_1.a1", command: next.spawnCommand, ceiling: "full_access",
      action: retryActionDigest(card.action), modelSource: "default", sender: f.client.device });
    expect(snapshot.digest).toBe(commandDigest(snapshot.spawn));
    // The outbox entry is the one checked before the first mutation, with its real command id.
    const [first, second] = f.staged;
    expect(second!.id).toBe(next.spawnCommand);
    expect(second!.sealed).toBe(f.seals.at(-1)!);
    expect(second!.sealed!.envelope.id).toBe(next.spawnCommand);
    expect(second!.spawn).toEqual(snapshot.spawn);
    // Wire equivalence: only the attempt id, child key, expiry, mode and the now explicit model differ.
    const strip = ({ attempt: _a, childKey: _k, notAfter: _n, mode: _m, model: _model, ...rest }: Spawn) => rest;
    expect(strip(second!.spawn)).toEqual(strip(first!.spawn));
    expect(first!.spawn.model).toBeUndefined();
    expect(second!.spawn).toMatchObject({ attempt: "tsk_1.a2", model: "gpt-a", mode: "auto_edit", notAfter: f.clock.at + 7 * 86_400_000 });
    expect(second!.spawn.childKey.thread).not.toBe(first!.spawn.childKey.thread);
  });
});

test("every refusal is ordered and leaves the task, its counter and the outbox unchanged", () => {
  const f = fixture({ maxActiveChildren: 1, queueLimit: 1 });
  dispose(f, () => {
    const old = f.ended("tsk_1");
    const before = f.state();
    const refused = (reason: string, run: () => { outcome: string; reason?: string }) => {
      expect(run()).toMatchObject({ outcome: "rejected", reason });
      expect(f.state()).toEqual(before);
    };
    refused("invalid", () => f.retry(old, { mode: "auto" }));
    refused("invalid", () => f.retry(old, { body: { extra: true } }));
    refused("stale_attempt", () => f.retry({ ...old, attempt: "tsk_1.a9" }));
    refused("stale_attempt", () => f.retry({ ...old, task: "tsk_missing", attempt: "tsk_missing.a1" }));
    refused("stale_attempt", () => f.retry({ ...old, parentThread: "thr_other" }));
    f.fenced.add(old.childThread);
    refused("busy", () => f.retry(old));
    f.fenced.add(old.parentThread);
    refused("busy", () => f.retry({ ...old, attempt: "tsk_1.a9" }));
    f.fenced.clear();
    f.db.run("INSERT INTO subtask_task_counter VALUES ('tsk_1', 3)");
    const spent = f.state();
    expect(f.retry(old, { action: "A".repeat(43) })).toMatchObject({ outcome: "rejected", reason: "retry_limit" });
    expect(f.state()).toEqual(spent);
    f.db.run("DELETE FROM subtask_task_counter");
    f.env.parentMode = "read_only";
    refused("read_only", () => f.retry(old));
    f.env.parentMode = "full_access";
    f.env.child = true;
    refused("child_spawn_denied", () => f.retry(old));
    f.env.child = false;
    const machine = f.targets[0]!;
    const saved = structuredClone(machine);
    const restore = () => Object.assign(machine, structuredClone(saved));
    const action = retryActionDigest(f.p.retryCard(old)!.action);
    f.targets.length = 0;
    refused("unknown_target", () => f.retry(old, { action }));
    f.targets.push(machine);
    machine.policy = "reject";
    refused("policy_rejected", () => f.retry(old, { action }));
    machine.policy = "unknown";
    refused("runtime_unavailable", () => f.retry(old, { action }));
    restore();
    delete machine.taskOrchestrationV1;
    refused("unsupported_target", () => f.retry(old, { action }));
    restore();
    machine.projects = [];
    refused("unknown_project", () => f.retry(old, { action }));
    restore();
    machine.runtimes = [];
    refused("runtime_unavailable", () => f.retry(old, { action }));
    restore();
    delete machine.defaultModels;
    refused("runtime_unavailable", () => f.retry(old, { action }));
    restore();
    // The pinned default left the catalog: refused, never substituted by another model.
    machine.runtimes[0]!.models = ["gpt-b"];
    machine.defaultModels = { codex: "gpt-a" };
    refused("runtime_unavailable", () => f.retry(old, { action }));
    restore();
    f.env.seal = "too_large";
    refused("too_large", () => f.retry(old));
    f.env.seal = "unknown_target";
    refused("unknown_target", () => f.retry(old));
    f.env.seal = undefined;

    // A changed default is a different action: refused, and the card is republished with the new action.
    machine.defaultModels = { codex: "gpt-b" };
    const effects = f.p.journal.effects(1_000).length;
    refused("bind_mismatch", () => f.retry(old, { action }));
    const refresh = f.p.journal.effects(1_000).slice(effects);
    expect(refresh).toEqual([expect.objectContaining({ effect: { kind: "card", card: expect.objectContaining({ attempt: "tsk_1.a1" }) } })]);
    restore();

    // The parent queue is full and the retry would have to wait.
    const busy = f.p.spawn(f.spawn("tsk_busy"), "cmd_busy", delegation);
    f.p.spawn(f.spawn("tsk_queued"), "cmd_queued", delegation);
    const full = f.state();
    expect(f.retry(old)).toMatchObject({ outcome: "rejected", reason: "queue_full" });
    expect(f.state()).toEqual(full);
    expect(busy.state).toBe("requested");
  });
});

test("state and ownership refusals: not_client, busy, closed and breaker_open", () => {
  const f = fixture();
  dispose(f, () => {
    const running = f.p.spawn(f.spawn("tsk_running"), "cmd_running", delegation);
    expect(f.retry(running)).toMatchObject({ outcome: "rejected", reason: "busy" });
    const done = f.ended("tsk_done", {}, "done");
    expect(f.retry(done)).toMatchObject({ outcome: "rejected", reason: "closed" });
    const declined = f.ended("tsk_declined", {}, "declined");
    expect(f.retry(declined)).toMatchObject({ outcome: "rejected", reason: "closed" });
    const old = f.ended("tsk_open");
    f.db.run(`UPDATE subtask_parent SET body = json_set(body, '$.breaker.state', 'open', '$.breaker.failedStarts', 3)
      WHERE attempt = 'tsk_open.a1'`);
    expect(f.retry(old, { action: "A".repeat(43) })).toMatchObject({ outcome: "rejected", reason: "breaker_open" });
    const machineSender = f.p.receiveCommand({ role: "machine", device: f.target.device }, "cmd_machine", {
      op: "task_retry", thread: parentThread, task: "tsk_done", attempt: "tsk_done.a1", action: "A".repeat(43),
      mode: "full_access", origin: "user" });
    expect(machineSender).toMatchObject({ kind: "final", result: { outcome: "rejected", reason: "not_client" } });
    expect(f.p.journal.userRetriesUsed("tsk_open")).toBe(0);
  });
});

test("the result handoff of the ended attempt: settled claims allow the retry, an open handoff is busy", () => {
  const f = fixture();
  dispose(f, () => {
    const delivered = f.ended("tsk_delivered");
    expect(f.p.journal.claimResult(delivered, "native", "msg_1", "gen", "run")).toBe(true);
    expect(f.p.journal.finishResult("native", "msg_1", parentThread, "gen", "delivered")).toBe(delivered.attempt);
    let asked = 0;
    f.env.withdrawal = () => { asked++; return "busy"; };
    expect(f.retry(delivered)).toMatchObject({ outcome: "accepted" });

    const uncertain = f.ended("tsk_uncertain");
    f.p.journal.claimResult(uncertain, "native", "msg_2", "gen", "run");
    f.p.journal.finishResult("native", "msg_2", parentThread, "gen", "uncertain");
    expect(f.retry(uncertain)).toMatchObject({ outcome: "accepted" });
    expect(asked).toBe(0);

    const tool = f.ended("tsk_tool");
    f.p.journal.claimResult(tool, "tool", "receipt", "gen", "run");
    f.env.withdrawal = () => { asked++; return () => {}; };
    expect(f.retry(tool)).toMatchObject({ outcome: "rejected", reason: "busy" });

    const unmatched = f.ended("tsk_unmatched");
    f.p.journal.claimResult(unmatched, "native", "msg_3", "gen", "run");
    f.env.withdrawal = () => "busy";
    const before = f.state();
    expect(f.retry(unmatched)).toMatchObject({ outcome: "rejected", reason: "busy" });
    expect(f.state()).toEqual(before);

    let withdrawn = 0;
    f.env.withdrawal = row => () => {
      withdrawn++;
      expect(f.p.journal.finishResult("native", "msg_3", parentThread, "gen", "refused")).toBe(row.attempt);
    };
    expect(f.retry(unmatched)).toMatchObject({ outcome: "accepted" });
    expect(withdrawn).toBe(1);
    expect(f.p.journal.resultDelivery("tsk_unmatched.a1")).toBe("refused");
    // A superseded attempt's result can never be claimed again.
    expect(f.p.journal.claimResult(f.p.journal.parent("tsk_unmatched.a1")!, "tool", "late", "gen", "run")).toBe(false);
  });
});

test("a throw after the first mutation rolls the whole retry back and is never a routine refusal", () => {
  const f = fixture();
  dispose(f, () => {
    const old = f.ended("tsk_1");
    const before = f.state();
    f.env.withdrawal = () => () => { throw new Error("synthetic failure after the counter was spent"); };
    f.p.journal.claimResult(old, "native", "msg_1", "gen", "run");
    const claimed = f.state();
    expect(() => f.retry(old, { id: "cmd_throw" })).toThrow(RetryInvariantError);
    expect(f.state()).toEqual(claimed);
    expect(f.p.journal.command(f.client.device, "cmd_throw")).toBeNull();
    f.env.withdrawal = () => () => {};
    expect(f.retry(old, { id: "cmd_next" })).toMatchObject({ outcome: "accepted" });
    expect(before.counters).toEqual([]);
  });
});

test("the stored spawn is the only source: a tampered snapshot is refused at dispatch and at dequeue", () => {
  const f = fixture({ maxActiveChildren: 1 });
  dispose(f, () => {
    const old = f.ended("tsk_1");
    f.db.run(`CREATE TRIGGER tamper AFTER INSERT ON subtask_user_retry BEGIN
      UPDATE subtask_user_retry SET spawn = json_set(spawn, '$.text', 'Tampered text') WHERE attempt = NEW.attempt; END`);
    const before = f.state();
    expect(() => f.retry(old)).toThrow(RetryInvariantError);
    expect(f.state()).toEqual(before);
    f.db.run("DROP TRIGGER tamper");

    // Queue the retry behind another child, then change the stored spawn while it waits.
    const busy = f.p.spawn(f.spawn("tsk_busy"), "cmd_busy", delegation);
    expect(f.retry(old)).toMatchObject({ outcome: "accepted" });
    expect(f.p.parent("tsk_1")).toMatchObject({ state: "queued", userRetry: { from: "tsk_1.a1" } });
    f.db.run(`UPDATE subtask_user_retry SET spawn = json_set(spawn, '$.mode', 'full_access')`);
    f.p.observeAck(f.fromTarget, { task: busy.task, attempt: busy.attempt, state: "not_started", reason: "project_not_allowed" });
    f.p.advanceQueue();
    expect(f.p.parent("tsk_1")).toMatchObject({ state: "not_started", outcome: { reason: "dispatch_preflight_failed" } });
    expect(f.staged.map(entry => entry.spawn.attempt)).toEqual(["tsk_1.a1", "tsk_busy.a1"]);
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(1);
  });
});

test("a queued retry keeps its place, never re-resolves or renews, narrows its mode and raises the downgrade fence", () => {
  const f = fixture({ maxActiveChildren: 1 });
  dispose(f, () => {
    const old = f.ended("tsk_1");
    expect(f.version()).toBe(1);
    // Dependency evaluation never runs for a user retry.
    const evaluated: ParentAttempt[] = [];
    const prototype = Subtasks.prototype as unknown as { evaluateDependencies(row: ParentAttempt, creating: boolean): void };
    const evaluate = prototype.evaluateDependencies;
    prototype.evaluateDependencies = function (this: Subtasks, row: ParentAttempt, creating: boolean) {
      evaluated.push(row);
      return evaluate.call(this, row, creating);
    };
    try { queuedRetry(f, old, evaluated); } finally { prototype.evaluateDependencies = evaluate; }
  });
});

function queuedRetry(f: Fixture, old: ParentAttempt, evaluated: ParentAttempt[]): void {
  {
    const busy = f.p.spawn(f.spawn("tsk_busy"), "cmd_busy", delegation);
    expect(f.retry(old)).toMatchObject({ outcome: "accepted" });
    const queued = f.p.parent("tsk_1")!;
    expect(queued).toMatchObject({ state: "queued", queue: { position: 1 } });
    expect(queued.pendingSpawn).toBeUndefined();
    expect(f.version()).toBe(7);
    // A restart keeps the fence and the queue.
    const restarted = f.coordinator();
    expect(f.version()).toBe(7);
    f.env.ready = false;
    restarted.advanceQueue();
    // The default changes and the parent narrows while the retry waits; the approved model stays.
    f.targets[0]!.defaultModels = { codex: "gpt-b" };
    f.env.parentMode = "approval_required";
    f.p.observeAck(f.fromTarget, { task: busy.task, attempt: busy.attempt, state: "not_started", reason: "project_not_allowed" });
    restarted.advanceQueue();
    expect(restarted.parent("tsk_1")?.state).toBe("queued");
    f.env.ready = true;
    restarted.advanceQueue();
    const sent = restarted.parent("tsk_1")!;
    expect(sent).toMatchObject({ state: "requested", effectiveMode: "approval_required" });
    expect(f.staged.at(-1)!.spawn).toMatchObject({ attempt: "tsk_1.a2", model: "gpt-a", mode: "approval_required" });
    expect(f.staged.at(-1)!.sealed?.spawn.mode).toBe("approval_required");
    expect(f.revalidations()).toBe(0);
    expect(evaluated.filter(row => row.userRetry)).toEqual([]);
    expect(f.version()).toBe(1);
  }
}

test.each([
  ["read_only", (f: Fixture) => { f.env.parentMode = "read_only"; }],
  ["runtime_unavailable", (f: Fixture) => { f.targets[0]!.runtimes[0]!.models = ["gpt-b"]; }],
  ["unsupported_target", (f: Fixture) => { delete f.targets[0]!.taskOrchestrationV1; }],
  ["unknown_target", (f: Fixture) => { f.targets.length = 0; }],
  ["policy_rejected", (f: Fixture) => { f.targets[0]!.policy = "reject"; }],
  ["unknown_project", (f: Fixture) => { f.targets[0]!.projects = []; }],
  ["child_spawn_denied", (f: Fixture) => { f.env.child = true; }],
  ["too_large", (f: Fixture) => { f.env.seal = "too_large"; }],
  ["dispatch_preflight_failed", (f: Fixture) => { f.env.seal = "busy"; }],
])("a queued retry ends not_started with %s and keeps the spent retry", (reason, change) => {
  const f = fixture({ maxActiveChildren: 1 });
  dispose(f, () => {
    const old = f.ended("tsk_1");
    const busy = f.p.spawn(f.spawn("tsk_busy"), "cmd_busy", delegation);
    expect(f.retry(old)).toMatchObject({ outcome: "accepted" });
    change(f);
    f.p.observeAck(f.fromTarget, { task: busy.task, attempt: busy.attempt, state: "not_started", reason: "project_not_allowed" });
    f.p.advanceQueue();
    expect(f.p.parent("tsk_1")).toMatchObject({ state: "not_started", proof: "unsent", outcome: { reason } });
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(1);
    expect(f.version()).toBe(1);
  });
});

test("a queued retry expires while it waits for a slot, and a cancel ends it without a refund", () => {
  const f = fixture({ maxActiveChildren: 1 });
  dispose(f, () => {
    const old = f.ended("tsk_1");
    const busy = f.p.spawn(f.spawn("tsk_busy"), "cmd_busy", delegation);
    expect(f.retry(old)).toMatchObject({ outcome: "accepted" });
    f.clock.at += 7 * 86_400_000;
    f.p.tick();
    expect(f.p.parent("tsk_1")).toMatchObject({ state: "not_started", outcome: { reason: "expired" } });
    expect(f.version()).toBe(1);

    // An attempt that was never sent is not offered a retry in this version.
    const expired = f.p.parent("tsk_1")!;
    expect(f.p.retryCard(expired)).toBeUndefined();
    expect(f.retry(expired, { action: "A".repeat(43) })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(1);

    f.p.observeAck(f.fromTarget, { task: busy.task, attempt: busy.attempt, state: "not_started", reason: "project_not_allowed" });
    const other = f.ended("tsk_2");
    f.p.spawn(f.spawn("tsk_busy_2"), "cmd_busy_2", delegation);
    expect(f.retry(other)).toMatchObject({ outcome: "accepted" });
    expect(f.p.parent("tsk_2")).toMatchObject({ attempt: "tsk_2.a2", state: "queued" });
    expect(f.version()).toBe(7);
    expect(f.p.cancel("tsk_2", "cancelled")).toBe(true);
    expect(f.p.parent("tsk_2")?.state).toBe("cancelled");
    expect(f.version()).toBe(1);
    expect(f.p.journal.userRetriesUsed("tsk_2")).toBe(1);
  });
});

test("three user retries per task, spent on admission and never refunded", () => {
  const f = fixture();
  dispose(f, () => {
    let row = f.ended("tsk_1");
    for (let i = 1; i <= 3; i++) {
      expect(f.retry(row)).toMatchObject({ outcome: "accepted" });
      row = f.p.parent("tsk_1")!;
      expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(i);
      expect(f.p.cancel("tsk_1", "cancelled")).toBe(true);
      f.p.observeAck(f.fromTarget, { task: row.task, attempt: row.attempt, state: "cancelled" });
      row = f.p.parent("tsk_1")!;
      expect(row.state).toBe("cancelled");
    }
    expect(f.p.retryCard(row)).toBeUndefined();
    expect(f.retry(row, { action: "A".repeat(43) })).toMatchObject({ outcome: "rejected", reason: "retry_limit" });
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(3);
  });
});

test("two clients race: the first retry applies, the second finds the attempt changed", () => {
  const f = fixture();
  dispose(f, () => {
    const old = f.ended("tsk_1");
    const action = retryActionDigest(f.p.retryCard(old)!.action);
    expect(f.retry(old, { action })).toMatchObject({ outcome: "accepted" });
    expect(f.retry(old, { action, as: f.other })).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(1);
    expect(f.staged).toHaveLength(2);
  });
});

test("an agent retry that lands first leaves the user's retry stale, and the user's retry is not an agent retry", () => {
  const f = fixture();
  dispose(f, () => {
    const old = f.ended("tsk_1");
    const action = retryActionDigest(f.p.retryCard(old)!.action);
    f.p.reassign(f.spawn("tsk_1", { childKey: subtaskKey({ account: f.keys.account, target: f.target.device }).spawn }, 2),
      "cmd_agent", "reassigned", delegation);
    expect(f.retry(old, { action })).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(0);
    expect(f.p.parent("tsk_1")?.userRetry).toBeUndefined();
  });
});

test("an automatic retry after the user retry fails to start runs under the parent's authority", () => {
  const f = fixture();
  dispose(f, () => {
    const old = f.ended("tsk_1");
    expect(f.retry(old)).toMatchObject({ outcome: "accepted" });
    const next = f.p.parent("tsk_1")!;
    expect(f.p.observeAck(f.fromTarget, { task: next.task, attempt: next.attempt, state: "not_started",
      reason: "runtime_missing", startFailure: "runtime_missing" })).toBe(true);
    const automatic = f.p.parent("tsk_1")!;
    expect(automatic).toMatchObject({ attempt: "tsk_1.a3", automaticRetry: true, breaker: { failedStarts: 1 } });
    expect(automatic.userRetry).toBeUndefined();
    expect(automatic.pendingSpawn).toMatchObject({ model: "gpt-a", mode: "auto_edit" });
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(1);
    expect(f.p.journal.userRetry("tsk_1.a3")).toBeNull();
  });
});

test("restart sweeps snapshots and counters orphaned by an older deletion", () => {
  const f = fixture();
  dispose(f, () => {
    const old = f.ended("tsk_1");
    expect(f.retry(old)).toMatchObject({ outcome: "accepted" });
    f.db.run("DELETE FROM subtask_parent WHERE task = 'tsk_1'");
    f.coordinator();
    expect(f.db.query("SELECT COUNT(*) AS n FROM subtask_user_retry").get()).toEqual({ n: 0 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM subtask_task_counter").get()).toEqual({ n: 0 });
  });
});
