// Pending retirement is the task's (protocol §8.2): what a waiting replacement does to the queue and its limits, what
// every successor path answers meanwhile, and what releases it.
import { afterEach, expect, test } from "bun:test";
import type { ParentAttempt, Spawn } from "./journal.ts";
import { RetryInvariantError } from "./user-retry.ts";
import { DELEGATION, PARENT_THREAD, pausedParent, type PausedParent, type PausedParentOptions } from "../testing/paused-parent.ts";

let f: PausedParent;
afterEach(() => f.cleanup());
function setup(options: PausedParentOptions = {}) { f = pausedParent(options); return f; }

const current = (task: string) => f.p.journal.current(task)!;
const spawnEffects = () => f.effects().flatMap(effect => effect.kind === "spawn" ? [effect.spawn.attempt] : []);
const confirmCancel = (old: ParentAttempt) =>
  f.p.observeAck(f.from(old.target), { task: old.task, attempt: old.attempt, state: "cancelled" });
const queueView = (task: string) => {
  const row = current(task);
  return { state: row.state, position: row.queue?.position, sequence: row.queueSequence };
};
/** An ordinary delegated task, as the parent agent creates it. */
const spawnTask = (task: string) => f.p.spawn(f.spawn(task, {}, 1, f.machine.device), `cmd_${task}`, DELEGATION);

test("a waiting reservation takes no queue position, is passed by later tasks and goes first once eligible", () => {
  setup({ maxActiveChildren: 2, queueLimit: 8 });
  const old = f.paused("tsk_x");
  expect(f.reassign(old)).toMatchObject({ outcome: "accepted" });
  const reserved = current("tsk_x").queueSequence!;
  spawnTask("tsk_y");
  // The second slot is free: a later task is sent although the reservation waits ahead of it.
  expect(current("tsk_y").state).toBe("requested");
  spawnTask("tsk_z");
  spawnTask("tsk_w");
  f.p.advanceQueue();
  expect(queueView("tsk_x")).toEqual({ state: "blocked", position: undefined, sequence: reserved });
  expect(queueView("tsk_z")).toMatchObject({ state: "queued", position: 1 });
  expect(queueView("tsk_w")).toMatchObject({ state: "queued", position: 2 });

  // The old attempt proves its end: its slot frees, and the reservation goes before the rows queued after it.
  expect(confirmCancel(old)).toBe(true);
  f.p.advanceQueue();
  expect(current("tsk_x")).toMatchObject({ attempt: "tsk_x.a2", state: "requested" });
  expect(queueView("tsk_z")).toMatchObject({ state: "queued", position: 1 });
  expect(spawnEffects()).toEqual(["tsk_x.a1", "tsk_y.a1", "tsk_x.a2"]);
});

test("an eligible reservation without a free slot is overtaken by nothing", () => {
  setup({ maxActiveChildren: 2, queueLimit: 8 });
  const old = f.paused("tsk_x");
  expect(f.reassign(old)).toMatchObject({ outcome: "accepted" });
  spawnTask("tsk_y");
  spawnTask("tsk_z");
  // The old attempt retires while the queue is not advanced; another task takes the slot it held first.
  expect(confirmCancel(old)).toBe(true);
  f.p.advanceQueue();
  expect(current("tsk_x").state).toBe("requested");
  const y = current("tsk_y");
  expect(f.p.observeAck(f.from(y.target), { task: y.task, attempt: y.attempt, state: "cancelled" })).toBe(false);
  // Both slots are taken now: a later task cannot pass a row that only lacks a slot.
  const z = current("tsk_z");
  expect(z.state).toBe("queued");
  spawnTask("tsk_w");
  f.p.advanceQueue();
  expect(current("tsk_w").state).toBe("queued");
  expect(queueView("tsk_z").position).toBe(1);
});

test("waiting reservations count toward neither the active slots nor the queue limit", () => {
  setup({ maxActiveChildren: 3, queueLimit: 1 });
  const first = f.paused("tsk_1");
  expect(f.reassign(first)).toMatchObject({ outcome: "accepted" });
  const second = f.paused("tsk_2");
  // A second reservation is admitted although the first one waits and the limit of the queue is one.
  expect(f.reassign(second)).toMatchObject({ outcome: "accepted" });
  expect(current("tsk_1").state).toBe("blocked");
  expect(current("tsk_2").state).toBe("blocked");
  // Two old attempts hold two of three slots; the reservations hold none.
  expect(f.p.canAdmitBatch(PARENT_THREAD, 2)).toBe(true);
  spawnTask("tsk_3");
  expect(current("tsk_3").state).toBe("requested");
  spawnTask("tsk_4");
  expect(current("tsk_4").state).toBe("queued");
  expect(f.p.canAdmitBatch(PARENT_THREAD, 1)).toBe(false);
});

test("a queue at its limit refuses a reassign and writes nothing", () => {
  setup({ maxActiveChildren: 1, queueLimit: 1 });
  const old = f.paused("tsk_1");
  spawnTask("tsk_2");
  expect(current("tsk_2").state).toBe("queued");
  const before = f.state();
  expect(f.reassign(old)).toMatchObject({ reason: "queue_full" });
  expect(f.state()).toBe(before);
});

/** A is retiring with its target silent; the reassigned B has since ended without being sent. */
function surviving(end: "cancelled" | "expired") {
  setup();
  const old = f.paused("tsk_1");
  expect(f.reassign(old)).toMatchObject({ outcome: "accepted" });
  const waiting = current("tsk_1");
  if (end === "cancelled") f.p.cancel("tsk_1", "cancelled");
  else {
    // The reservation outlives its approval while the old target stays silent.
    f.clock.at += 8 * 24 * 60 * 60 * 1000;
    f.p.tick();
    expect(current("tsk_1")).toMatchObject({ state: "not_started", outcome: { reason: "expired" } });
  }
  return { old, waiting };
}

const successors: [string, (waiting: ParentAttempt) => void][] = [
  ["an agent retry without a caller mode", () => {
    expect(() => f.p.reassign(f.spawn("tsk_1", {}, 3, f.machine.device), "cmd_x")).toThrow("attempt is retiring");
  }],
  ["an agent retry with a caller mode", () => {
    expect(() => f.p.reassign(f.spawn("tsk_1", {}, 3, f.machine.device), "cmd_x", "reassigned", DELEGATION))
      .toThrow("attempt is retiring");
  }],
  ["a signed user retry", () => {
    const row = current("tsk_1");
    expect(f.command({ op: "task_retry", thread: PARENT_THREAD, task: row.task, attempt: row.attempt,
      action: "A".repeat(43), mode: "full_access", origin: "user" })).toMatchObject({ reason: "busy" });
  }],
  ["a signed reassign", () => { expect(f.reassign(current("tsk_1"))).toMatchObject({ reason: "busy" }); }],
  ["a reopen", () => {
    const row = current("tsk_1");
    expect(f.command({ op: "task_reopen", thread: PARENT_THREAD, task: row.task, attempt: row.attempt,
      chain: row.breaker!.chain, origin: "user" })).toMatchObject({ outcome: "rejected" });
  }],
  ["an automatic retry", () => {
    const row = current("tsk_1");
    expect((f.p as unknown as { retryPersisted(row: ParentAttempt, breaker: object): boolean })
      .retryPersisted(row, row.breaker!)).toBe(false);
  }],
  ["a forced dispatch of any row of the task", () => {
    for (const row of f.p.journal.parents()) {
      expect(() => (f.p as unknown as { dispatch(row: ParentAttempt, spawn: Spawn, deps: []): void })
        .dispatch(row, { ...f.spawn("tsk_1", {}, 3), notAfter: f.clock.at + 1000 }, [])).toThrow(RetryInvariantError);
    }
  }],
];

for (const end of ["cancelled", "expired"] as const) {
  test(`the obligation outlives a replacement that is ${end} unsent: no path creates or sends a successor`, () => {
    const { old, waiting } = surviving(end);
    expect(current("tsk_1")).toMatchObject({ attempt: waiting.attempt, proof: "unsent", retiring: old.attempt });
    expect(f.p.taskRetirementPending("tsk_1")).toBe(true);
    const attempts = f.p.journal.parents().length;
    const sent = spawnEffects();
    for (const [name, attempt] of successors) {
      attempt(current("tsk_1"));
      expect([name, f.p.journal.parents().length]).toEqual([name, attempts]);
    }
    f.p.advanceQueue();
    f.p.advanceAutomaticRetries();
    expect(spawnEffects()).toEqual(sent);
    expect(f.p.retryCard(current("tsk_1"))).toBeUndefined();
    expect(f.p.reassignCard(current("tsk_1"))).toBeUndefined();
    expect(f.p.retirementCard(current("tsk_1")).retirement)
      .toEqual({ attempt: old.attempt, target: old.target, proof: "awaited" });
    // The proof admits each path again: the signed retry is no longer busy (a digest that is not the card's is refused as
    // such; the card's own offer is applied in paused-unsent.test.ts).
    expect(confirmCancel(old)).toBe(true);
    expect(f.p.taskRetirementPending("tsk_1")).toBe(false);
    const row = current("tsk_1");
    expect(f.command({ op: "task_retry", thread: PARENT_THREAD, task: row.task, attempt: row.attempt,
      action: "A".repeat(43), mode: "full_access", origin: "user" })).toMatchObject({ reason: "bind_mismatch" });
    expect(f.p.reassign(f.spawn("tsk_1", {}, 3, f.machine.device), "cmd_ok", "reassigned", DELEGATION).state).toBe("requested");
  });
}

test("a relay revoke proves nothing about a paused attempt, and an unlinked finished attempt holds nothing", () => {
  setup();
  const old = f.paused("tsk_1");
  const id = { task: old.task, attempt: old.attempt };
  expect(f.p.observeRevoke(id, old.spawnCommand, "revoked")).toBe(false);
  expect(current("tsk_1").state).toBe("paused");
  // A finished attempt with open follow-ups that no replacement links to.
  f.store.atomic(() => f.p.journal.putParent({ ...old, attempt: "tsk_1.a0", current: false, state: "done",
    proof: "target_ack", outcome: { task: "tsk_1", attempt: "tsk_1.a0", state: "done" } }));
  expect(f.p.taskRetirementPending("tsk_1")).toBe(false);
  expect(f.reassign(current("tsk_1"))).toMatchObject({ outcome: "accepted" });
});

test("a linked old row that is gone keeps the task pending unless its proof was recorded", () => {
  setup();
  const old = f.paused("tsk_1");
  expect(f.reassign(old)).toMatchObject({ outcome: "accepted" });
  f.store.atomic(() => f.store.log.db.query("DELETE FROM subtask_parent WHERE attempt = ?").run(old.attempt));
  expect(f.p.taskRetirementPending("tsk_1")).toBe(true);
  expect(f.p.retirementCard(current("tsk_1")).retirement).toEqual({ attempt: old.attempt, proof: "unobtainable" });
  f.p.advanceQueue();
  expect(current("tsk_1").state).toBe("blocked");
});

test("revoking the replaced attempt's machine frees nothing until the person gives up", () => {
  setup();
  const old = f.paused("tsk_1");
  expect(f.reassign(old)).toMatchObject({ outcome: "accepted" });
  f.drain();
  f.revoke();
  expect(current("tsk_1").state).toBe("blocked");
  const card = f.p.retirementCard(current("tsk_1"));
  expect(card).toEqual({ retirement: { attempt: old.attempt, target: old.target, proof: "unobtainable" },
    giveUp: { attempt: old.attempt, target: old.target } });
  expect(f.effects().some(effect => effect.kind === "card" && effect.card.attempt === "tsk_1.a2")).toBe(true);
  // Pumps, recovery as a new coordinator and the clock never set `abandoned`.
  const restarted = f.coordinator();
  f.clock.at += 8 * 24 * 60 * 60 * 1000;
  restarted.advanceQueue();
  restarted.advanceAutomaticRetries();
  restarted.tick();
  restarted.applyRevocations({ get: () => ({ revokedSeq: 1 }) } as never);
  expect(f.p.journal.parent(old.attempt)!.abandoned).toBeUndefined();
  expect(() => f.p.reassign(f.spawn("tsk_1", {}, 3, f.machine.device), "cmd_x")).toThrow("attempt is retiring");
  expect(f.reassign(current("tsk_1"))).toMatchObject({ reason: "busy" });
  expect(f.giveUp(old)).toMatchObject({ outcome: "accepted" });
  expect(f.p.taskRetirementPending("tsk_1")).toBe(false);
});

test("revoking a finished attempt with open follow-ups offers give-up and releases nothing by itself", () => {
  setup();
  const old = f.running("tsk_1");
  expect(f.p.observeAck(f.from(old.target), { task: old.task, attempt: old.attempt, state: "done", result: "ok" })).toBe(true);
  // An agent reassignment of a finished attempt links it while its follow-ups are open.
  f.p.reassign(f.spawn("tsk_1", {}, 2, f.machine.device), "cmd_agent", "reassigned", DELEGATION);
  expect(current("tsk_1").state).toBe("blocked");
  f.drain();
  f.revoke();
  expect(f.p.journal.parent(old.attempt)).toMatchObject({ state: "done" });
  expect(current("tsk_1").state).toBe("blocked");
  expect(f.p.retirementCard(current("tsk_1"))).toMatchObject({
    retirement: { attempt: old.attempt, proof: "unobtainable" }, giveUp: { attempt: old.attempt },
  });
  expect(f.effects().some(effect => effect.kind === "card" && effect.card.attempt === "tsk_1.a2")).toBe(true);
  expect(f.p.journal.parent(old.attempt)!.abandoned).toBeUndefined();
});

test("giving up one of two unretired attempts leaves the task pending", () => {
  setup();
  const first = f.paused("tsk_1");
  expect(f.reassign(first)).toMatchObject({ outcome: "accepted" });
  expect(f.p.observeAck(f.from(first.target), { task: first.task, attempt: first.attempt, state: "cancelled" })).toBe(true);
  f.p.advanceQueue();
  const second = current("tsk_1");
  expect(second.state).toBe("requested");
  f.p.reassign(f.spawn("tsk_1", {}, 3, f.machine.device), "cmd_agent", "reassigned", DELEGATION);
  expect(current("tsk_1").state).toBe("blocked");
  expect(f.p.taskRetirementPending("tsk_1")).toBe(true);
});
