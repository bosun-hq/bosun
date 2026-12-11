import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { b64u, commandDigest, parseCommandResult, resultCommandId } from "@bosun/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountKey, addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, openCommand,
} from "@bosun/identity";
import { computeQuestionBind } from "../adapters/bind.ts";
import { provenanceHeader } from "../adapters/types.ts";
import { type AttemptId, type ChildAnswer, type Effect, type Spawn, SubtaskJournal, Subtasks, type TaskAck,
  type TaskCommandResult, type VerifiedSender } from "./index.ts";

const parent = { role: "machine", device: "dev_parent" } as const;
const child = { role: "machine", device: "dev_child" } as const;
const client = { role: "client", device: "dev_client" } as const;
const stranger = { role: "machine", device: "dev_stranger" } as const;
const id = { task: "tsk_demo", attempt: "tsk_demo.a1" } as const;

function spawn(n = 1): Omit<Spawn, "notAfter"> {
  return {
    task: id.task, attempt: `tsk_demo.a${n}`, parentThread: "thr_parent", parentRun: "run_parent",
    target: child.device, runtime: "codex", project: "prj_test", mode: "auto",
    text: "Synthetic fixture", refs: [], attachments: [],
    childKey: { thread: `thr_child_${n}`, nonce: b64u(new Uint8Array(16).fill(n)), key: "k1", secret: b64u(new Uint8Array(32).fill(n)) },
  };
}

const clock = { at: 0 };
const policyContext = {
  activeMachine: () => true,
  activeClient: () => true,
  projectDirectory: (project: string) => project === "prj_test" ? "/fixture" : undefined,
  supportedRuntime: (runtime: string) => runtime === "codex",
};

function setup(db = new Database(":memory:"), autoAccept = true) {
  clock.at = 1;
  const p = new Subtasks(parent.device, new SubtaskJournal(new Database(":memory:")), () => clock.at, policyContext);
  const c = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
  if (autoAccept) setPolicy(c, "default", "accept");
  return { p, c, db };
}

function setPolicy(coordinator: Subtasks, source: string, decision: "accept" | "ask" | "reject") {
  return coordinator.receiveCommand(client, crypto.randomUUID(), {
    op: "policy_set", source, decision, ifRevision: coordinator.taskPolicy(source).revision,
    maxMode: "approval_required", projects: "all", runtimes: "all",
  });
}

function decide(coordinator: Subtasks, attempt: string, decision: "accept" | "decline") {
  const card = coordinator.incomingTaskRequests().find(card => card.attempt === attempt)!;
  const { task, request, spawnDigest } = card;
  return coordinator.receiveCommand(client, crypto.randomUUID(), {
    op: "task_decide", task, attempt, request, spawnDigest, decision,
  });
}

function effects<T extends Effect["kind"]>(subtasks: Subtasks, kind: T): Extract<Effect, { kind: T }>[] {
  return subtasks.journal.effects().map(({ effect }) => effect)
    .filter((effect): effect is Extract<Effect, { kind: T }> => effect.kind === kind);
}

function drainAcks(target: Subtasks, coordinator: Subtasks): void {
  for (const { id: outbox, effect } of target.journal.effects()) {
    if (effect.kind !== "ack") continue;
    coordinator.observeAck(child, effect.ack);
    target.journal.finishEffect(outbox);
  }
}

function admit() { return { state: "accepted", cap: "approval_required" } as const; }

function deliverSpawn(target: Subtasks, body: Spawn, command = `spawn:${body.attempt}`) {
  return target.receiveCommand(parent, command, { op: "task_spawn", ...body });
}

function deliverCancel(target: Subtasks, sender: VerifiedSender, attempt: AttemptId, command = `cancel:${attempt.attempt}`) {
  return target.receiveCommand(sender, command, { op: "task_cancel", ...attempt, reason: "cancelled" });
}

function replayOf(original: TaskCommandResult): TaskCommandResult {
  if (original.kind !== "final") throw new Error("command did not finalize");
  return { kind: "replay", result: original.result };
}

function stage(p: Subtasks, c: Subtasks) {
  p.spawn(spawn(), "cmd_spawn_a1");
  deliverSpawn(c, effects(p, "spawn")[0]!.spawn);
}

function start(p: Subtasks, c: Subtasks) {
  const token = c.connect();
  stage(p, c);
  c.mailboxEnd(token);
  const started = c.claimStart(token, admit)!;
  expect(c.beginStart(token, started)).toBe(true);
  c.runtimeStarted(started, "run_child", "runtime_1");
  drainAcks(c, p);
  return { ...started, run: "run_child", runtimeGen: "runtime_1" };
}

test("loseWorkspace settles only the bound attempt once, drops pending sends, and preserves accepted handoff rules", () => {
  const { p, c, db } = setup();
  try {
    const launch = start(p, c);
    c.journal.emit({ kind: "send", id, childThread: launch.childThread, delivery: "queue",
      input: { item: "itm_send_1", text: "queued follow-up", refs: [], attachments: [], origin: "agent", from: "thr_parent" } });
    expect(c.loseWorkspace(id, "thr_other")).toBe(false);
    expect(c.loseWorkspace({ task: "tsk_other", attempt: id.attempt }, launch.childThread)).toBe(false);
    expect(c.loseWorkspace(id, launch.childThread)).toBe(true);
    expect(c.loseWorkspace(id, launch.childThread)).toBe(false);
    expect(effects(c, "send")).toEqual([]);
    expect(effects(c, "ack")).toMatchObject([{
      ack: { ...id, state: "failed", reason: "worktree_missing",
        failure: { class: "runtime_unavailable", retryable: false } },
    }]);
    drainAcks(c, p);
    expect(p.parent(id.task)?.state).toBe("failed");
  } finally { db.close(); }

  // An accepted attempt before native handoff settles to not_started and stays not_started on repeated checks.
  const preHandoff = setup();
  try {
    const token = preHandoff.c.connect();
    stage(preHandoff.p, preHandoff.c);
    preHandoff.c.mailboxEnd(token);
    const claimed = preHandoff.c.claimStart(token, admit)!;
    expect(preHandoff.c.loseWorkspace(id, claimed.childThread)).toBe(true);
    expect(preHandoff.c.journal.target(id.attempt)?.state).toBe("not_started");
    expect(preHandoff.c.loseWorkspace(id, claimed.childThread)).toBe(false);
    expect(preHandoff.c.journal.target(id.attempt)?.state).toBe("not_started");
  } finally { preHandoff.db.close(); }

  // An accepted attempt after native handoff started settles to cancelled rather than not_started.
  const postHandoff = setup();
  try {
    const token = postHandoff.c.connect();
    stage(postHandoff.p, postHandoff.c);
    postHandoff.c.mailboxEnd(token);
    const claimed = postHandoff.c.claimStart(token, admit)!;
    expect(postHandoff.c.beginStart(token, claimed)).toBe(true);
    expect(postHandoff.c.loseWorkspace(id, claimed.childThread)).toBe(true);
    expect(postHandoff.c.journal.target(id.attempt)?.state).toBe("cancelled");
    expect(postHandoff.c.loseWorkspace(id, claimed.childThread)).toBe(false);
  } finally { postHandoff.db.close(); }
});

test("connect drains cancels and rejects stale mailbox boundaries before launch", () => {
  const { p, c, db } = setup();
  const session = c.connect();
  stage(p, c);
  expect(c.claimStart(session, admit)).toBeNull();
  clock.at += 10_000;
  p.tick();
  expect(p.parent(id.task)?.state).toBe("requested");
  const parentSession = p.connect();
  p.observePresence(child.device, false);
  p.disconnect(parentSession);
  p.tick();
  expect(p.parent(id.task)?.state).toBe("requested");
  p.connect();
  p.observePresence(child.device, false);
  p.tick();
  expect(p.parent(id.task)?.state).toBe("not_delivered");
  p.cancel(id.task, "stopped");
  expect(effects(p, "card").map(({ card }) => card.state)).toEqual(["requested", "not_delivered", "cancelling"]);
  expect(p.observeRevoke(id, "cmd_spawn_a1", "already_delivered")).toBe(false);
  expect(deliverCancel(c, stranger, id)).toMatchObject({ result: { outcome: "rejected", reason: "denied" } });
  expect(deliverCancel(c, parent, id)).toMatchObject({ result: { outcome: "accepted" } });
  const restarted = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
  const current = restarted.connect();
  expect(restarted.claimStart(current, admit)).toBeNull();
  expect(c.mailboxEnd(session)).toBe(true);
  c.disconnect(session);
  const next = c.connect();
  expect(c.mailboxEnd(session)).toBe(false);
  expect(c.claimStart(next, admit)).toBeNull();
  restarted.mailboxEnd(current);
  expect(restarted.claimStart(current, admit)).toBeNull();
  drainAcks(restarted, p);
  expect(p.parent(id.task)).toMatchObject({ state: "cancelled", proof: "target_ack" });
});

test("an early tombstone is scoped to its parent and preserved on restart", () => {
  const { p, c, db } = setup();
  p.spawn(spawn(), "cmd_a1");
  expect(deliverCancel(c, stranger, id)).toMatchObject({ result: { outcome: "accepted" } });
  expect(deliverSpawn(c, effects(p, "spawn")[0]!.spawn)).toMatchObject({ result: { outcome: "accepted" } });
  expect(c.journal.target(id.attempt)?.parent).toBe(parent.device);
  const id2 = { task: id.task, attempt: "tsk_demo.a2" };
  expect(deliverCancel(c, parent, id2)).toMatchObject({ result: { outcome: "accepted" } });
  const restarted = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
  expect(deliverSpawn(restarted, { ...spawn(2), notAfter: clock.at + 60_000 })).toMatchObject({ result: { reason: "cancelled" } });
  expect(restarted.journal.target(id2.attempt)).toBeNull();
  expect(effects(restarted, "ack").at(-1)?.ack).toMatchObject({ ...id2, state: "cancelled" });
});

test("the exact revoke is the only shortcut and cancel retries until terminal proof", () => {
  const { p } = setup();
  p.spawn(spawn(), "cmd_spawn_a1");
  expect(p.cancel(id.task, "stopped")).toBe(true);
  expect(p.observeRevoke(id, "wrong_command", "revoked")).toBe(false);
  expect(p.parent(id.task)?.state).toBe("cancelling");
  clock.at += 86_400_000;
  p.tick();
  p.observePresence(child.device, true);
  p.observePresence(child.device, true);
  expect(effects(p, "cancel")).toHaveLength(3);
  expect(p.observeRevoke(id, "cmd_spawn_a1", "revoked")).toBe(true);
  expect(p.parent(id.task)).toMatchObject({ state: "cancelled", proof: "revoked" });
  clock.at += 86_400_000;
  p.tick();
  expect(effects(p, "cancel")).toHaveLength(3);
});

test("terminal target outcome wins a cancellation race and queues one bounded parent result", () => {
  const { p, c } = setup();
  const run = start(p, c);
  expect(p.parent(id.task)?.state).toBe("running");
  expect(c.runtimeState(run, { ...id, state: "waiting_approval", pending: { approval: "apr_1" } })).toBe(true);
  drainAcks(c, p);
  expect(p.cancel(id.task, "stopped")).toBe(true);
  expect(deliverCancel(c, parent, id)).toMatchObject({ result: { outcome: "accepted" } });
  const interrupt = effects(c, "interrupt")[0]!;
  expect(interrupt).toEqual({
    kind: "interrupt", id, childThread: "thr_child_1", claim: run.claim, run: "run_child", runtimeGen: "runtime_1",
  });
  expect(c.needsInterrupt(interrupt)).toBe(true);
  const done: TaskAck = { ...id, state: "done", result: "a".repeat(16_383) + "文" };
  expect(c.runtimeState({ ...run, claim: "other_launch" }, done)).toBe(false);
  expect(c.runtimeState(run, done)).toBe(true);
  expect(c.needsInterrupt(interrupt)).toBe(false);
  expect(deliverCancel(c, parent, id)).toMatchObject({ result: { outcome: "accepted" } });
  drainAcks(c, p);
  expect(p.parent(id.task)).toMatchObject({ state: "done", proof: "target_ack" });
  expect(effects(p, "result")).toEqual([{
    kind: "result", id, parentThread: "thr_parent", parentRun: "run_parent", result: "a".repeat(16_383),
  }]);
});

test("reassignment keeps the old cancellation alive and never updates the new attempt with its ack", () => {
  const { p, c } = setup();
  const old = start(p, c);
  const replacement = p.reassign(spawn(2), "cmd_spawn_a2");
  expect(replacement.attempt).toBe("tsk_demo.a2");
  expect(p.journal.parent(id.attempt)?.state).toBe("cancelling");
  // The replacement is not sent while the old attempt may still run.
  expect(effects(p, "spawn")).toHaveLength(1);
  expect(deliverCancel(c, parent, id)).toMatchObject({ result: { outcome: "accepted" } });
  expect(c.runtimeState(old, { ...id, state: "done", result: "historical" })).toBe(true);
  drainAcks(c, p);
  expect(p.parent(id.task)?.state).toBe("blocked");
  p.advanceQueue();
  expect(p.parent(id.task)?.state).toBe("requested");
  expect(deliverSpawn(c, effects(p, "spawn")[1]!.spawn)).toMatchObject({ result: { outcome: "accepted" } });
  expect(p.journal.parent(id.attempt)?.state).toBe("done");
  expect(effects(p, "result")).toHaveLength(0);
  expect(effects(c, "interrupt").map(({ id }) => id.attempt)).toEqual(["tsk_demo.a1"]);
  const token = c.connect();
  c.mailboxEnd(token);
  expect(c.claimStart(token, admit)?.id.attempt).toBe("tsk_demo.a2");
});

test("pending policy, decline, missing runtimes, expiry and current mode caps are real gates", () => {
  const { p, c } = setup();
  const token = c.connect();
  c.mailboxEnd(token);
  stage(p, c);
  expect(c.claimStart(token, () => ({ state: "pending_policy" }))).toBeNull();
  drainAcks(c, p);
  expect(p.parent(id.task)?.state).toBe("pending_policy");
  expect(decide(c, id.attempt, "decline")).toMatchObject({ result: { outcome: "accepted" } });
  drainAcks(c, p);
  expect(p.parent(id.task)?.state).toBe("declined");
  const next = p.reassign(spawn(2), "cmd_spawn_a2");
  deliverSpawn(c, effects(p, "spawn")[1]!.spawn);
  expect(c.claimStart(token, () => ({ state: "not_started", reason: "runtime_logged_out" }))).toBeNull();
  drainAcks(c, p);
  expect(p.parent(id.task)).toMatchObject({ state: "not_started", childThread: next.childThread,
    outcome: { reason: "runtime_logged_out" } });
  p.reassign(spawn(3), "cmd_spawn_a3");
  deliverSpawn(c, effects(p, "spawn")[2]!.spawn);
  expect(c.claimStart(token, () => ({ state: "pending_policy" }))).toBeNull();
  expect(decide(c, "tsk_demo.a3", "accept")).toMatchObject({ result: { outcome: "accepted" } });
  expect(c.claimStart(token, () => ({ state: "accepted", cap: "read_only" }))?.mode).toBe("read_only");
  p.reassign(spawn(4), "cmd_spawn_a4");
  deliverCancel(c, parent, { task: id.task, attempt: "tsk_demo.a3" });
  drainAcks(c, p);
  p.advanceQueue();
  clock.at += 8 * 86_400_000;
  deliverSpawn(c, effects(p, "spawn")[3]!.spawn);
  expect(c.claimStart(token, admit)).toBeNull();
  drainAcks(c, p);
  expect(p.parent(id.task)).toMatchObject({ state: "not_started", outcome: { reason: "expired" } });
});

test("waiting approval stalls and only a fresh heartbeat from the attempt's writer restores it", () => {
  const { p, c } = setup();
  const run = start(p, c);
  expect(c.runtimeState(run, { ...id, state: "waiting_approval", pending: { approval: "apr_1" } })).toBe(true);
  drainAcks(c, p);
  expect(c.childHeartbeatState(run.childThread, run.run)).toBe("waiting_approval");
  const heartbeat = { run: run.run, state: "waiting_approval", at: clock.at, boot: "A".repeat(22), counter: 1 };
  expect(p.observeHeartbeat(child, id.attempt, heartbeat)).toBe(true);
  clock.at += 59_999;
  p.tick();
  expect(p.parent(id.task)?.state).toBe("waiting_approval");
  clock.at += 1;
  p.tick();
  expect(p.parent(id.task)?.state).toBe("stalled");
  expect(p.observeHeartbeat(child, id.attempt, heartbeat)).toBe(false);
  const next = { ...heartbeat, at: clock.at, counter: 2 };
  expect(p.observeHeartbeat(stranger, id.attempt, next)).toBe(false);
  expect(p.observeHeartbeat(child, id.attempt, { ...next, run: "other_run" })).toBe(false);
  expect(p.observeHeartbeat(child, id.attempt, next)).toBe(true);
  expect(p.parent(id.task)?.state).toBe("waiting_approval");
  expect(c.runtimeState(run, { ...id, state: "failed",
    failure: { class: "transport_error", retryable: true, message: "Disconnected" } })).toBe(true);
  drainAcks(c, p);
  expect(p.parent(id.task)?.state).toBe("failed");
});

test("approval replacement stays scoped to the live run and later attempts ignore retired prompts", () => {
  const { p, c } = setup();
  const run = start(p, c);
  expect(c.runtimeApproval(run, "apr_old")).toBe(true);
  drainAcks(c, p);
  expect(c.runtimeApproval({ ...run, runtimeGen: "other_generation" }, "apr_wrong")).toBe(false);
  expect(c.runtimeApproval({ ...run, run: "other_run" }, undefined)).toBe(false);
  expect(c.runtimeApproval(run, "apr_new")).toBe(true);
  expect(c.runtimeApproval(run, "apr_new")).toBe(false);
  drainAcks(c, p);
  expect(p.parent(id.task)).toMatchObject({ state: "waiting_approval", outcome: { pending: { approval: "apr_new" } } });
  expect(p.observeAck(child, { ...id, run: "other_run", state: "running" })).toBe(false);

  const current = p.reassign(spawn(2), "cmd_spawn_a2");
  expect(c.runtimeApproval(run, undefined)).toBe(true);
  drainAcks(c, p);
  expect(p.parent(id.task)).toMatchObject({ attempt: current.attempt, state: "blocked" });
  deliverCancel(c, parent, id);
  expect(c.runtimeApproval(run, "apr_late")).toBe(false);
});

test("only a verified, bound user answer resolves waiting input; sends preserve provenance", async () => {
  const { p, c } = setup();
  const run = start(p, c);
  expect(run.mode).toBe("approval_required");
  expect(provenanceHeader(run.input, true)).toBe("[from the parent agent in thr_parent]");
  const questions = [{ id: "question", text: "Choose your fixture" }];
  c.runtimeQuestion(run, { item: "itm_q", request: "req_q", questions });
  drainAcks(c, p);
  expect(p.parent(id.task)).toMatchObject({ state: "waiting_input", outcome: { pending: { question: "itm_q" } } });
  const command = { op: "task_send", ...id, text: "example", refs: [], delivery: "queue" };
  for (const sender of [parent, client, parent]) {
    expect(c.receiveCommand(sender, "cmd_reply", command))
      .toMatchObject({ result: { outcome: "accepted", disposition: "queued" } });
  }
  expect(c.receiveCommand(stranger, "different_command", command))
    .toMatchObject({ result: { outcome: "rejected", reason: "denied" } });
  expect(effects(c, "send").map(({ input }) => provenanceHeader(input, true))).toEqual([
    "[from the parent agent in thr_parent]", "[from the user via dev_client]",
  ]);
  expect(c.journal.target(id.attempt)?.state).toBe("waiting_input");
  const answer: ChildAnswer = {
    item: "itm_q", request: "req_q", bind: computeQuestionBind({ request: "req_q", questions, runtimeGen: "runtime_1" }),
    origin: "user", by: client.device, childThread: run.spawn.childKey.thread,
    answer: { question: { selected: [], other: "example", note: null } },
  };
  let applied = 0;
  const apply = async () => { applied++; return { ok: true } as const; };
  await expect(c.answer(id, parent, answer, "runtime_1", apply)).resolves.toEqual({ ok: false, code: "stale_question" });
  await expect(c.answer(id, client, { ...answer, childThread: "another" }, "runtime_1", apply))
    .resolves.toEqual({ ok: false, code: "stale_question" });
  await expect(c.answer(id, client, answer, "runtime_2", apply)).resolves.toEqual({ ok: false, code: "stale_question" });
  await expect(c.answer(id, client, answer, "runtime_1", apply)).resolves.toEqual({ ok: true });
  await expect(c.answer(id, client, answer, "runtime_1", apply)).resolves.toEqual({ ok: false, code: "stale_question" });
  expect(applied).toBe(1);
  drainAcks(c, p);
  expect(p.parent(id.task)?.state).toBe("running");
});

test("a persisted unconfirmed launch is never automatically replayed after restart", () => {
  const { p, c, db } = setup();
  const before = c.connect();
  stage(p, c);
  c.mailboxEnd(before);
  const first = c.claimStart(before, admit)!;
  expect(c.beginStart(before, first)).toBe(true);
  expect(c.beginStart(before, first)).toBe(false);
  const replacement = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
  const after = replacement.connect();
  replacement.mailboxEnd(after);
  expect(replacement.claimStart(after, admit)).toBeNull();
  expect(replacement.beginStart(after, first)).toBe(false);
  expect(replacement.runtimeStarted(first, "run_child", "gen_recovered")).toBe(true);
  drainAcks(replacement, p);
  expect(p.parent(id.task)?.state).toBe("running");
});

test("cancelling a reservation before handoff fences the ticket without asking the runtime", () => {
  const { p, c } = setup();
  const token = c.connect();
  stage(p, c);
  c.mailboxEnd(token);
  const launch = c.claimStart(token, admit)!;
  drainAcks(c, p);
  expect(p.cancel(id.task, "stopped")).toBe(true);
  expect(deliverCancel(c, parent, id)).toMatchObject({ result: { outcome: "accepted" } });

  expect(c.beginStart(token, launch)).toBe(false);
  expect(c.runtimeStarted(launch, "run_child", "runtime_1")).toBe(false);
  expect(c.pendingCancelledStarts()).toEqual([]);
  expect(effects(c, "interrupt")).toEqual([]);
  drainAcks(c, p);
  expect(p.parent(id.task)).toMatchObject({ state: "cancelled", proof: "target_ack" });
});

test("a drained replacement session can reclaim only a reservation that never entered handoff", () => {
  const { p, c, db } = setup();
  const before = c.connect();
  stage(p, c);
  c.mailboxEnd(before);
  const abandoned = c.claimStart(before, admit)!;
  expect(c.claimStart(before, admit)).toBeNull();

  const reopened = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
  const after = reopened.connect();
  expect(reopened.claimStart(after, admit)).toBeNull();
  reopened.mailboxEnd(after);
  const replacement = reopened.claimStart(after, admit)!;
  expect(replacement.claim).not.toBe(abandoned.claim);
  expect(c.beginStart(before, abandoned)).toBe(false);
  expect(reopened.beginStart(after, abandoned)).toBe(false);
  expect(reopened.beginStart(after, replacement)).toBe(true);
  expect(reopened.runtimeStarted(replacement, "run_child", "gen_recovered")).toBe(true);
});

test.each(["not_launched", "found_native"] as const)(
  "a crash after handoff keeps cancellation durable until the host reports %s",
  (evidence) => {
    const dir = mkdtempSync(join(tmpdir(), "bosun-task-handoff-"));
    const file = join(dir, "tasks.db");
    let db = new Database(file);
    try {
      const { p, c } = setup(db);
      const token = c.connect();
      stage(p, c);
      c.mailboxEnd(token);
      const launch = c.claimStart(token, admit)!;
      expect(c.beginStart(token, launch)).toBe(true);
      drainAcks(c, p);
      expect(p.cancel(id.task, "stopped")).toBe(true);

      db.close();
      db = new Database(file);
      const restarted = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
      const session = restarted.connect();
      const cancel = deliverCancel(restarted, parent, id);
      expect(cancel).toMatchObject({ kind: "final", result: { outcome: "accepted" } });
      expect(deliverCancel(restarted, parent, id, "cancel_retry")).toMatchObject({ result: { outcome: "accepted" } });
      restarted.mailboxEnd(session);
      expect(restarted.claimStart(session, admit)).toBeNull();
      expect(restarted.beginStart(session, launch)).toBe(false);
      expect(effects(restarted, "ack")).toEqual([]);

      db.close();
      db = new Database(file);
      const recovered = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
      expect(deliverCancel(recovered, parent, id)).toEqual(replayOf(cancel));
      expect(recovered.pendingCancelledStarts()).toEqual([
        { id, childThread: launch.childThread, claim: launch.claim },
      ]);
      const reconcile = recovered.pendingCancelledStarts()[0]!;
      expect(recovered.needsStartReconciliation(reconcile)).toBe(true);
      expect(recovered.confirmStartNotLaunched({ ...reconcile, childThread: "thr_other" })).toBe(false);
      expect(recovered.confirmStartNotLaunched({ ...reconcile, claim: "other_claim" })).toBe(false);
      expect(p.parent(id.task)?.state).toBe("cancelling");
      expect(recovered.journal.tombstoned(parent.device, id.attempt, clock.at)).toBe(true);

      if (evidence === "not_launched") {
        expect(recovered.confirmStartNotLaunched(reconcile)).toBe(true);
        expect(recovered.runtimeStarted(launch, "run_child", "gen_recovered")).toBe(false);
        expect(effects(recovered, "interrupt")).toEqual([]);
      } else {
        expect(recovered.runtimeStarted(launch, "run_child", "gen_recovered")).toBe(true);
        expect(recovered.runtimeStarted(launch, "run_child", "gen_recovered")).toBe(false);
        expect(effects(recovered, "ack")).toEqual([]);
        expect(effects(recovered, "interrupt")).toHaveLength(1);
        db.close();
        db = new Database(file);
        const confirmed = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
        const [entry] = confirmed.journal.effects();
        const interrupt = effects(confirmed, "interrupt")[0]!;
        expect(confirmed.pendingCancelledStarts()).toEqual([]);
        expect(confirmed.needsInterrupt(interrupt)).toBe(true);
        expect(confirmed.needsInterrupt({ ...interrupt, run: "other_run" })).toBe(false);
        expect(confirmed.needsInterrupt({ ...interrupt, runtimeGen: "other_gen" })).toBe(false);
        confirmed.journal.finishEffect(entry!.id);
        expect(confirmed.pendingInterrupts()).toEqual([
          { id, childThread: launch.childThread, claim: launch.claim, run: "run_child", runtimeGen: "gen_recovered" },
        ]);
        expect(confirmed.runtimeState(interrupt, { ...id, state: "done", result: "finished before interrupt" })).toBe(true);
        expect(confirmed.needsInterrupt(interrupt)).toBe(false);
        expect(confirmed.pendingInterrupts()).toEqual([]);
        drainAcks(confirmed, p);
      }

      const latest = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
      expect(latest.needsStartReconciliation(reconcile)).toBe(false);
      expect(latest.confirmStartNotLaunched(reconcile)).toBe(false);
      drainAcks(latest, p);
      expect(p.parent(id.task)).toMatchObject({ state: evidence === "not_launched" ? "cancelled" : "done", proof: "target_ack" });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("a limit pause persists without stalling and only the matching continuation can start", () => {
  const { p, c, db } = setup();
  const run = start(p, c);
  const paused = {
    ...id, state: "paused", reason: "usage_limit",
    limit: { attempt: id.attempt, pauseId: "pause_first", account: "acct_fixture",
      window: { kind: "weekly" }, resetAt: 100_000, autoResume: false, resumeAt: null, postponed: 0 },
  } satisfies TaskAck;
  expect(c.runtimeState(run, { ...id, state: "paused", reason: "usage_limit" })).toBe(false);
  expect(c.runtimeState(run, paused)).toBe(true);
  drainAcks(c, p);
  const reopened = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
  clock.at += 70_000;
  p.tick();
  expect(p.parent(id.task)?.state).toBe("paused");
  expect(reopened.childHeartbeatState(run.childThread, run.run)).toBeUndefined();
  expect(effects(p, "result")).toEqual([]);
  expect(reopened.runtimeState(run, { ...paused, limit: { ...paused.limit, pauseId: "pause_other" } })).toBe(false);
  const scheduled = { ...paused, limit: { ...paused.limit, autoResume: true, resumeAt: 100_000 } };
  expect(reopened.runtimeState(run, scheduled)).toBe(true);
  drainAcks(reopened, p);
  expect(p.parent(id.task)?.outcome?.limit).toEqual(scheduled.limit);
  expect(reopened.receiveCommand(parent, "cmd_while_paused", { op: "task_send", ...id, text: "Test follow-up", delivery: "new", refs: [] }))
    .toMatchObject({ result: { outcome: "accepted", disposition: "queued" } });
  expect(effects(reopened, "send").at(-1)).toMatchObject({ delivery: "queue" });
  expect(reopened.runtimeStarted(run, "run_continue", "gen_continue", "pause_other")).toBe(false);
  expect(reopened.runtimeStarted(run, "run_continue", "gen_continue", "pause_first")).toBe(true);
  drainAcks(reopened, p);
  expect(p.parent(id.task)?.state).toBe("running");
  expect(reopened.childHeartbeatState(run.childThread, "run_continue")).toBe("running");
  expect(reopened.runtimeState(run, { ...id, state: "done", result: "stale completion" })).toBe(false);
  expect(reopened.runtimeQuestion(run, { item: "item_old", request: "request_old", questions: [] })).toBe(false);
  expect(reopened.journal.target(id.attempt)?.run).toBe("run_continue");
});

test("a quota stop racing cancellation queues limit cleanup and makes the interrupt stale", () => {
  const { p, c } = setup();
  const run = start(p, c);
  const limit = { attempt: id.attempt, pauseId: "pause_racing_cancel", account: "acct_fixture",
    window: { kind: "weekly" }, resetAt: 60_000, autoResume: true, resumeAt: 60_000, postponed: 0 } as const;
  expect(p.cancel(id.task, "stopped")).toBe(true);
  deliverCancel(c, parent, id);
  const interrupt = effects(c, "interrupt")[0]!;
  expect(c.needsInterrupt(interrupt)).toBe(true);
  expect(c.runtimeState({ ...run, runtimeGen: "stale_gen" }, { ...id, state: "paused", reason: "usage_limit", limit })).toBe(false);
  expect(c.runtimeState(run, { ...id, state: "paused", reason: "usage_limit", limit })).toBe(true);
  expect(c.needsInterrupt(interrupt)).toBe(false);
  expect(c.journal.effects().map(({ effect }) => effect)).toEqual([
    interrupt,
    { kind: "cancel_limit", id, childThread: run.childThread, run: run.run, pauseId: limit.pauseId },
    { kind: "ack", to: parent.device, ack: { ...id, state: "cancelled" } },
  ]);
  // The terminal ACK waits for the pause record to be written cancelled on the child thread.
  expect(c.journal.acks()).toEqual([]);
  c.journal.finishEffect(c.journal.effects().find(({ effect }) => effect.kind === "interrupt")!.id);
  expect(c.journal.acks()).toEqual([]);
  c.journal.finishEffect(c.journal.effects().find(({ effect }) => effect.kind === "cancel_limit")!.id);
  expect(c.journal.acks()).toMatchObject([{ effect: { ack: { ...id, state: "cancelled" } } }]);
  drainAcks(c, p);
  expect(p.parent(id.task)).toMatchObject({ state: "cancelled", proof: "target_ack" });
});

test("reopening a #152 journal scopes a legacy pending interrupt to its saved run", () => {
  const { p, c, db } = setup();
  const run = start(p, c);
  expect(p.cancel(id.task, "stopped")).toBe(true);
  deliverCancel(c, parent, id);
  const [pending] = c.journal.effects();
  const before = pending!.id;
  const legacy = { kind: "interrupt", id, childThread: run.childThread } as const;
  db.query("UPDATE subtask_effect SET body = ? WHERE id = ?").run(JSON.stringify(legacy), before);

  const reopened = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
  const [entry] = reopened.journal.effects();
  expect(entry?.id).toBe(before);
  expect(entry?.effect).toEqual({ ...legacy, claim: run.claim, run: run.run, runtimeGen: run.runtimeGen });
  expect(entry?.effect.kind === "interrupt" && reopened.needsInterrupt(entry.effect)).toBe(true);
});

test("a cancel after a target restart clears only the paused attempt and acknowledges the parent", () => {
  const { p, c, db } = setup();
  const run = start(p, c);
  const limit = { attempt: id.attempt, pauseId: "pause_cancel", account: "acct_fixture",
    window: { kind: "weekly" }, resetAt: 60_000, autoResume: true, resumeAt: 60_000, postponed: 0 } as const;
  expect(c.runtimeState(run, { ...id, state: "paused", reason: "usage_limit", limit })).toBe(true);
  drainAcks(c, p);
  const queued = { op: "task_send", ...id, text: "held while paused", delivery: "queue" };
  const before = c.receiveCommand(parent, "cmd_queued", queued);
  expect(effects(c, "send")).toHaveLength(1);
  expect(p.cancel(id.task, "user_cancelled")).toBe(true);

  const restarted = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
  const cancelled = deliverCancel(restarted, parent, id);
  expect(cancelled).toMatchObject({
    kind: "final", result: { outcome: "accepted", disposition: "applied" },
  });
  expect(restarted.journal.target(id.attempt)?.state).toBe("cancelled");
  expect(restarted.journal.tombstoned(parent.device, id.attempt, clock.at)).toBe(true);
  expect(restarted.runtimeStarted(run, "late_continue", "late_gen", limit.pauseId)).toBe(false);
  expect(effects(restarted, "interrupt")).toEqual([]);
  expect(effects(restarted, "send")).toEqual([]);
  expect(restarted.receiveCommand(parent, "cmd_queued", queued)).toEqual(replayOf(before));
  const reopened = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, policyContext);
  expect(deliverCancel(reopened, parent, id)).toEqual(replayOf(cancelled));
  expect(reopened.journal.effects().map(({ effect }) => effect)).toEqual([
    { kind: "cancel_limit", id, childThread: "thr_child_1", run: "run_child", pauseId: limit.pauseId },
    { kind: "ack", to: parent.device, ack: { ...id, state: "cancelled" } },
  ]);
  expect(reopened.journal.acks()).toEqual([]);
  const cleanup = reopened.journal.effects().find(({ effect }) => effect.kind === "cancel_limit")!;
  reopened.journal.finishEffect(cleanup.id);
  expect(reopened.journal.acks()).toMatchObject([{ effect: { ack: { state: "cancelled" } } }]);
  drainAcks(reopened, p);
  expect(p.parent(id.task)).toMatchObject({ state: "cancelled", proof: "target_ack" });
});

test("a late target cancel for a1 leaves running a2 and its pending input alone", () => {
  const { p, c } = setup();
  const token = c.connect();
  stage(p, c);
  c.mailboxEnd(token);
  const first = c.claimStart(token, admit)!; // a1 has a claim and never confirmed a native run
  expect(c.beginStart(token, first)).toBe(true);
  const replacement = p.reassign(spawn(2), "cmd_spawn_a2");
  // This writer holds the replacement back; a target that is sent both, as by an earlier release, keeps them apart.
  deliverSpawn(c, p.journal.parent(replacement.attempt)!.pendingSpawn!);
  const second = c.claimStart(token, admit)!;
  expect(second.id.attempt).toBe(replacement.attempt);
  expect(c.beginStart(token, second)).toBe(true);
  expect(c.runtimeStarted(second, "run_a2", "gen_a2")).toBe(true);
  expect(c.receiveCommand(client, "cmd_for_a2", {
    op: "task_send", ...second.id, text: "for a2", delivery: "queue",
  })).toMatchObject({ result: { outcome: "accepted" } });

  expect(deliverCancel(c, parent, id)).toMatchObject({ result: { outcome: "accepted" } });
  expect(c.journal.target(id.attempt)).toMatchObject({ state: "accepted", cancellingAt: clock.at });
  expect(c.pendingCancelledStarts()).toEqual([
    { id, childThread: "thr_child_1", claim: first.claim },
  ]);
  expect(c.confirmStartNotLaunched({ ...second, id })).toBe(false);
  expect(c.runtimeStarted({ ...second, id }, "run_a2", "gen_a2")).toBe(false);
  expect(c.runtimeStarted(first, "late_a1", "gen_a1")).toBe(true);
  const interrupt = effects(c, "interrupt")[0]!;
  expect(interrupt).toEqual({
    kind: "interrupt", id, childThread: "thr_child_1", claim: first.claim, run: "late_a1", runtimeGen: "gen_a1",
  });
  expect(c.needsInterrupt(interrupt)).toBe(true);
  expect(c.needsInterrupt({ ...interrupt, ...second, run: "run_a2", runtimeGen: "gen_a2" })).toBe(false);
  expect(effects(c, "send")).toMatchObject([{ id: second.id, input: { text: "for a2" } }]);
  expect(c.journal.target(second.id.attempt)).toMatchObject({ state: "running", run: "run_a2", runtimeGen: "gen_a2" });
});

test("task outcomes and digest conflicts survive reopening SQLite", () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-task-ledger-"));
  const file = join(dir, "tasks.db");
  let db = new Database(file);
  try {
    const { c } = setup(db);
    const spawnBody = { op: "task_spawn", ...spawn(), notAfter: 60_000 };
    const send = { op: "task_send", ...id, text: "queued once", delivery: "queue" };
    const rejected = c.receiveCommand(parent, "cmd_missing_attempt", send);
    expect(rejected).toMatchObject({ kind: "final", result: { outcome: "rejected", reason: "unknown_item" } });
    const invalid = c.receiveCommand(parent, "cmd_invalid", { ...spawnBody, childKey: null });
    expect(invalid).toMatchObject({ kind: "final", result: { outcome: "rejected", reason: "invalid" } });
    const identityFailure = c.receiveCommand(parent, "cmd_checkpoint", spawnBody, "missing_checkpoint");
    expect(identityFailure).toMatchObject({ kind: "final", result: { reason: "missing_checkpoint" } });
    const queued = c.receiveCommand(parent, "cmd_spawn", spawnBody);
    expect(queued).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "queued" } });
    const token = c.connect();
    c.mailboxEnd(token);
    const launch = c.claimStart(token, admit)!;
    expect(c.beginStart(token, launch)).toBe(true);
    expect(c.runtimeStarted(launch, "run_1", "gen_1")).toBe(true);
    const sent = c.receiveCommand(parent, "cmd_send", send);
    expect(sent).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "queued" } });
    const cancel = deliverCancel(c, parent, id);
    expect(cancel).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "applied" } });
    expect(c.runtimeState({ ...launch, run: "run_1", runtimeGen: "gen_1" }, { ...id, state: "cancelled" })).toBe(true);
    expect(effects(c, "send")).toHaveLength(0);
    expect(effects(c, "interrupt")).toHaveLength(1);

    db.close();
    db = new Database(file);
    const reopened = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at + 3000, policyContext);
    expect(reopened.receiveCommand(parent, "cmd_missing_attempt", send)).toEqual(replayOf(rejected));
    expect(reopened.receiveCommand(parent, "cmd_send", { ...send, ckpt: { seq: 2 } })).toEqual(replayOf(sent));
    expect(reopened.receiveCommand(parent, "cmd_send", { ...send, text: "changed" })).toEqual({ kind: "drop" });
    expect(reopened.receiveCommand(parent, "cmd_spawn", spawnBody)).toEqual(replayOf(queued));
    expect(reopened.receiveCommand(parent, "cmd_checkpoint", { ...spawnBody, ckpt: { seq: 2 } })).toEqual(replayOf(identityFailure));
    expect(deliverCancel(reopened, parent, id)).toEqual(replayOf(cancel));
    expect(reopened.receiveCommand(client, "cmd_send", send)).toMatchObject({
      kind: "final", result: { outcome: "rejected", reason: "cancelled" },
    });
    expect(effects(reopened, "send")).toHaveLength(0);
    expect(effects(reopened, "interrupt")).toHaveLength(1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("the real device identity keeps task plaintext sealed and a parent signature cannot answer", async () => {
  const account = createAccount().keys;
  const phone = createDevice("client");
  const writer = createDevice("machine");
  const requester = createDevice("machine");
  const list = new DeviceList(account.account);
  const root = genesisEntry(account, joinRequest(phone, account.account), 1);
  list.append(root);
  const key = accountKey({ list, author: phone, at: 2 }).entry;
  list.append(key);
  const addWriter = addEntry(list, deviceSigner(phone), joinRequest(writer, account.account), 3);
  list.append(addWriter);
  const addRequester = addEntry(list, deviceSigner(phone), joinRequest(requester, account.account), 4);
  list.append(addRequester);

  const db = new Database(":memory:");
  try {
    const context = { list, me: writer };
    const coordinator = new Subtasks(writer.device, new SubtaskJournal(db), () => 1, policyContext);
    setPolicy(coordinator, "default", "accept");
    const token = coordinator.connect();
    const task = { ...spawn(), target: writer.device, notAfter: 99_000 };
    const spawnEnvelope = buildCommand({
      list, from: requester, to: writer.device, id: "cmd_spawn_test", body: { op: "task_spawn", ...task },
    });
    expect(JSON.stringify(spawnEnvelope)).not.toContain(task.text);
    expect(JSON.stringify(spawnEnvelope)).not.toContain(task.childKey.secret);
    const received = openCommand(spawnEnvelope, context);
    expect(received.body.text).toBe(task.text);
    const receipt = coordinator.receiveCommand(received.sender, received.envelope.id, received.body);
    expect(receipt).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "queued" } });
    if (receipt.kind !== "final") throw new Error("spawn was not finalized");
    const reply = buildCommand({ list, from: writer, to: requester.device,
      id: resultCommandId(received.envelope), body: { ...receipt.result } });
    expect(parseCommandResult(openCommand(reply, { list, me: requester }).body)).toEqual(receipt.result);
    coordinator.mailboxEnd(token);
    const launch = coordinator.claimStart(token, admit)!;
    expect(coordinator.beginStart(token, launch)).toBe(true);
    coordinator.runtimeStarted(launch, "run_child", "gen_current");
    const questions = [{ id: "q", text: "Select an example" }];
    coordinator.runtimeQuestion({ ...launch, run: "run_child", runtimeGen: "gen_current" },
      { item: "itm_q", request: "req_q", questions });

    const answer: ChildAnswer = {
      childThread: task.childKey.thread, item: "itm_q", request: "req_q", origin: "user", by: phone.device,
      bind: computeQuestionBind({ request: "req_q", questions, runtimeGen: "gen_current" }),
      answer: { q: { selected: ["example"], other: null, note: null } },
    };
    const signedAnswer = (signer: typeof phone, cmd: string) => buildCommand({
      list, from: signer, to: writer.device, id: cmd, body: { op: "answer", ...answer },
    });
    let calls = 0;
    const apply = async () => { calls++; return { ok: true } as const; };
    const forged = signedAnswer(requester, "cmd_forged_test");
    expect(() => openCommand(forged, context)).toThrow(expect.objectContaining({ code: "not_client" }));
    await expect(coordinator.answer(id, list.requireActive(requester.device), answer, "gen_current", apply))
      .resolves.toEqual({ ok: false, code: "stale_question" });
    const verified = openCommand(signedAnswer(phone, "cmd_answer_test"), context);
    await expect(coordinator.answer(id, verified.sender, answer, "gen_current", apply)).resolves.toEqual({ ok: true });
    expect(calls).toBe(1);
  } finally {
    db.close();
  }
});

test("allow once and its final replay survive SQLite reopen under an unchanged ask rule", () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-task-policy-"));
  const file = join(dir, "tasks.db");
  try {
    const { p, c, db } = setup(new Database(file), false);
    stage(p, c);
    const token = c.connect();
    c.mailboxEnd(token);
    expect(c.claimStart(token, admit)).toBeNull();
    const [card] = c.incomingTaskRequests();
    const { request, spawnDigest } = card!;
    const body = { op: "task_decide", ...id, request, spawnDigest, decision: "accept" };
    for (const change of [{ request: "wrong" }, { spawnDigest: commandDigest("wrong") }, { attempt: "tsk_demo.a2" }]) {
      expect(c.receiveCommand(client, crypto.randomUUID(), { ...body, ...change })).toMatchObject({
        result: { outcome: "rejected", reason: "stale_task" },
      });
    }
    expect(c.receiveCommand(client, "noncanonical_digest", { ...body, spawnDigest: "A".repeat(42) + "B" }))
      .toMatchObject({ result: { outcome: "rejected", reason: "invalid" } });
    const first = c.receiveCommand(client, "allow_once", body);
    expect(first).toMatchObject({ result: { outcome: "accepted" } });
    db.close();
    using reopened = new Database(file);
    const restarted = new Subtasks(child.device, new SubtaskJournal(reopened), () => clock.at, policyContext);
    expect(restarted.receiveCommand(client, "allow_once", { ...body, ckpt: { refreshed: true } })).toEqual(replayOf(first));
    expect(restarted.receiveCommand(client, "allow_once", { ...body, remember: true })).toEqual({ kind: "drop" });
    expect(restarted.receiveCommand(client, "allow_again", body)).toMatchObject({
      result: { outcome: "rejected", reason: "stale_task" },
    });
    const synced = restarted.connect();
    expect(restarted.claimStart(synced)).toBeNull();
    restarted.mailboxEnd(synced);
    expect(restarted.claimStart(synced)).toMatchObject({ id, mode: "approval_required" });
    expect(restarted.claimStart(synced)).toBeNull();
    expect(restarted.taskPolicy(parent.device).rule.decision).toBe("ask");
    expect(restarted.incomingTaskRequests()).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy revision changes and expiry fence decisions, including remember", () => {
  const { p, c, db } = setup(new Database(":memory:"), false);
  try {
    const token = c.connect();
    c.mailboxEnd(token);
    stage(p, c);
    expect(c.claimStart(token)).toBeNull();
    const [original] = c.incomingTaskRequests();
    expect(setPolicy(c, "default", "ask")).toMatchObject({ result: { outcome: "accepted" } });
    const { request, spawnDigest } = original!;
    const body = { op: "task_decide", ...id, request, spawnDigest, decision: "accept", remember: true };
    expect(c.incomingTaskRequests()).toEqual([original!]);
    expect(c.receiveCommand(client, "stale_card", body)).toMatchObject({
      result: { outcome: "accepted", attempt: id.attempt, state: "accepted", revision: 1, rememberSkipped: true },
    });
    expect(c.taskPolicy(parent.device)).toMatchObject({ revision: 1, rule: { decision: "ask" } });
    setPolicy(c, "default", "ask");
    expect(c.claimStart(token)).toBeNull();
    expect(c.journal.target(id.attempt)?.outcome).toMatchObject({ state: "not_started", reason: "policy_changed" });

    drainAcks(c, p);
    p.reassign(spawn(2), "next_spawn");
    deliverSpawn(c, effects(p, "spawn")[1]!.spawn);
    expect(c.claimStart(token)).toBeNull();
    const [expiring] = c.incomingTaskRequests();
    c.disconnect(token);
    clock.at = expiring!.expiresAt;
    expect(c.receiveCommand(client, "expired_card", {
      ...body, attempt: expiring!.attempt, request: expiring!.request, spawnDigest: expiring!.spawnDigest,
    })).toMatchObject({ result: { reason: "expired" } });
    c.tick();
    expect(c.journal.target(expiring!.attempt)?.outcome).toMatchObject({ state: "not_started", reason: "expired" });
    expect(c.taskPolicy(parent.device).rule.decision).toBe("ask");
    expect(c.incomingTaskRequests()).toEqual([]);
  } finally {
    db.close();
  }
});

test("a target reject settles the requested parent card without a launch", () => {
  const { p, c, db } = setup();
  try {
    setPolicy(c, "default", "reject");
    stage(p, c);
    const token = c.connect();
    c.mailboxEnd(token);
    expect(c.claimStart(token, admit)).toBeNull();
    drainAcks(c, p);
    expect(p.parent(id.task)).toMatchObject({ state: "not_started", outcome: { reason: "policy_rejected" } });
    expect(c.incomingTaskRequests()).toEqual([]);
  } finally {
    db.close();
  }
});

test("the handoff fence consumes a ticket and settles an exact denied reservation", () => {
  for (const change of ["none", "policy", "project", "revocation", "approver_revoked", "expiry", "binding", "session"]) {
    using db = new Database(":memory:");
    const { p } = setup(db, false);
    let directory = "/fixture";
    let active = true;
    let approverActive = true;
    const c = new Subtasks(child.device, new SubtaskJournal(db), () => clock.at, {
      ...policyContext, activeMachine: () => active, activeClient: () => approverActive, projectDirectory: () => directory,
    });
    stage(p, c);
    const token = c.connect();
    c.mailboxEnd(token);
    expect(c.claimStart(token)).toBeNull();
    decide(c, id.attempt, "accept");
    const start = c.claimStart(token)!;

    if (change === "none") {
      expect(c.beginStart(token, start)).toBe(true);
      expect(c.beginStart(token, start)).toBe(false);
      continue;
    }
    if (change === "session") {
      const replacement = c.connect();
      c.mailboxEnd(replacement);
      expect(c.beginStart(replacement, start)).toBe(false);
      expect(c.journal.target(id.attempt)?.state).toBe("accepted");
      continue;
    }
    if (change === "binding") {
      expect(c.beginStart(token, { ...start, input: { ...start.input, text: "swapped input" } })).toBe(false);
      expect(c.journal.target(id.attempt)?.startHandoff).toBe(false);
      const retry = c.claimStart(token)!;
      expect(retry.claim).not.toBe(start.claim);
      expect(c.beginStart(token, retry)).toBe(true);
      continue;
    }
    if (change === "policy") setPolicy(c, "default", "reject");
    if (change === "project") directory = "/remapped";
    if (change === "revocation") active = false;
    if (change === "approver_revoked") approverActive = false;
    if (change === "expiry") clock.at = start.spawn.notAfter;
    expect(c.beginStart(token, start)).toBe(false);
    const reason = change === "expiry" ? "expired" : change.endsWith("revoked") || change === "revocation"
      ? "policy_rejected" : "policy_changed";
    expect(c.journal.target(id.attempt)?.outcome).toMatchObject({ state: "not_started", reason });
    expect(c.claimStart(token)).toBeNull();
  }
});


test("the pending decision expires after 24 hours even when the spawn can still run", () => {
  using db = new Database(":memory:");
  const { c } = setup(db, false);
  const offeredAt = clock.at;
  const spawnBody = { ...spawn(), notAfter: offeredAt + 3 * 86_400_000 };
  deliverSpawn(c, spawnBody);
  const [card] = c.incomingTaskRequests();
  expect(card?.expiresAt).toBe(offeredAt + 86_400_000);
  clock.at = card!.expiresAt;
  c.tick();
  const first = c.journal.nextCard()!;
  expect(first.card.status).toBe("pending");
  c.journal.finishCard(first.id);
  expect(c.journal.nextCard()?.card).toMatchObject({ item: card!.request, status: "cancelled", data: { reason: "expired" } });
  const { task, attempt, request, spawnDigest } = card!;
  expect(c.receiveCommand(client, "expired_remember", { op: "task_decide", task, attempt, request, spawnDigest,
    decision: "accept", remember: true })).toMatchObject({ result: { reason: "expired" } });
  expect(c.taskPolicy(parent.device)).toMatchObject({ revision: 0, rule: { decision: "ask" } });
});
