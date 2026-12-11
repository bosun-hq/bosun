// Two commands for one attempt, and a change that lands while a reassign reads history (protocol §§5.5, 8.1b, 8.8): the
// writer's serialization gives exactly one winner, the loser is answered by the refusal order, and nothing is left over.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { openCommand, buildCommand } from "@bosun/identity";
import type { CarryRead } from "./carry.ts";
import type { ParentAttempt } from "./journal.ts";
import { DELEGATION, pausedParent, type PausedParent } from "../testing/paused-parent.ts";

let f: PausedParent;
beforeEach(() => { f = pausedParent(); });
afterEach(() => f.cleanup());

const current = (task = "tsk_1") => f.p.journal.current(task)!;
const attempts = (task = "tsk_1") => f.p.journal.parents().filter(row => row.task === task).map(row => row.attempt);
const used = (task = "tsk_1") => f.p.journal.userRetriesUsed(task);
const effectsOf = (kind: string) => f.effects().filter(effect => effect.kind === kind);

/** Exactly one successor was created and one retry spent; nothing of the loser remains. */
function oneWinner(old: ParentAttempt) {
  expect(attempts()).toEqual([old.attempt, "tsk_1.a2"]);
  expect(used()).toBe(1);
  expect(f.store.log.db.query("SELECT count(*) AS n FROM subtask_user_retry").get()).toEqual({ n: 1 });
  expect(f.store.log.db.query("SELECT count(*) AS n FROM subtask_reassign").get()).toEqual({ n: 1 });
  expect(effectsOf("cancel")).toHaveLength(1);
  expect(effectsOf("revoke")).toHaveLength(0);
  expect(f.cancelled).toEqual([old.attempt]);
  expect(f.p.journal.parent(old.attempt)).toMatchObject({ state: "cancelling", current: false, cancelReason: "reassigned" });
  expect(current()).toMatchObject({ attempt: "tsk_1.a2", state: "blocked", retiring: old.attempt });
}

test("two clients reassign one attempt: one is applied, the other is told it is stale", () => {
  const old = f.paused("tsk_1");
  f.drain();
  const first = f.reassignBody(old);
  const secondBody = f.reassignBody(old, {}, f.to({ target: f.machine.device }));
  expect(f.command(first)).toMatchObject({ outcome: "accepted", disposition: "applied" });
  const after = f.state();
  expect(f.command(secondBody, { as: f.second })).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
  expect(f.state()).toBe(after);
  oneWinner(old);
});

test("one client's reassign sent twice: the same id replays, a new id is stale, a changed body is dropped", () => {
  const old = f.paused("tsk_1");
  f.drain();
  const body = f.reassignBody(old);
  // The same signed envelope delivered again, as a client that lost the result resends it.
  const envelope = buildCommand({ list: f.list, from: f.client, to: f.machine.device, id: "cmd_once", body });
  const deliver = () => {
    const opened = openCommand(envelope, { list: f.list, me: f.machine });
    return f.p.receiveCommand(opened.sender, opened.envelope.id, opened.body);
  };
  const first = deliver();
  expect(first).toMatchObject({ kind: "final", result: { outcome: "accepted" } });
  const after = f.state();
  expect(deliver()).toMatchObject({ kind: "replay", result: (first as { result: object }).result });
  expect(f.command({ ...body, mode: "auto_edit" }, { id: "cmd_once" })).toEqual({ outcome: "dropped" });
  expect(f.command(body)).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
  expect(f.state()).toBe(after);
  oneWinner(old);
});

test("a saved refusal replays as itself after the state that caused it is gone", () => {
  const old = f.paused("tsk_1");
  f.env.seal = () => "busy";
  expect(f.reassign(old, {}, { id: "cmd_refused" })).toMatchObject({ reason: "busy" });
  f.env.seal = undefined;
  const before = f.state();
  expect(f.command(f.reassignBody(old), { id: "cmd_refused" })).toMatchObject({ reason: "busy" });
  expect(f.state()).toBe(before);
});

test("two give-ups of one attempt: one is applied, the other is stale, and one notice is written", () => {
  const old = f.running("tsk_1");
  f.p.reassign(f.spawn("tsk_1", {}, 2, f.machine.device), "cmd_agent");
  f.revoke();
  f.drain();
  expect(f.giveUp(old)).toMatchObject({ outcome: "accepted", disposition: "applied" });
  const after = f.state();
  expect(f.giveUp(old, {}, { as: f.second })).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
  expect(f.state()).toBe(after);
  expect(effectsOf("notice")).toHaveLength(1);
  expect(f.abandoned).toEqual([old.attempt]);
  expect(f.p.journal.parent(old.attempt)!.abandoned).toMatchObject({ client: f.client.device });
});

test("a reassign and a give-up of a removed machine's attempt, in either order", () => {
  const old = f.paused("tsk_1");
  f.revoke();
  // The revocation ended it. Until the person gives up, nothing may succeed it.
  expect(current()).toMatchObject({ state: "failed", outcome: { reason: "target_revoked" } });
  const body = f.reassignBody(old);
  const before = f.state();
  expect(f.command(body)).toMatchObject({ reason: "closed" });
  expect(f.state()).toBe(before);
  expect(f.giveUp(old)).toMatchObject({ outcome: "accepted" });
  f.drain();
  // Now the person's next reassign wins, and a second give-up is stale.
  expect(f.reassign(current())).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(f.giveUp(old, {}, { as: f.second })).toMatchObject({ reason: "stale_attempt" });
  expect(attempts()).toEqual([old.attempt, "tsk_1.a2"]);
  expect(used()).toBe(1);
  // A given-up attempt is terminal: nothing is cancelled or sent to its removed machine.
  expect(effectsOf("cancel")).toHaveLength(0);
  expect(current()).toMatchObject({ attempt: "tsk_1.a2", target: f.third.device, retiring: old.attempt });
  // The link names an attempt the person gave up, so nothing waits for it.
  expect(f.p.taskRetirementPending("tsk_1")).toBe(false);
});

test("a reassign racing a cancel of the same attempt: whichever is applied first, the other writes nothing", () => {
  const cancel = (row: ParentAttempt, as = f.client) =>
    f.command({ op: "task_cancel", thread: row.parentThread, task: row.task, attempt: row.attempt, origin: "user" }, { as });

  const first = f.paused("tsk_1");
  const body = f.reassignBody(first);
  expect(cancel(first)).toMatchObject({ outcome: "accepted" });
  const cancelled = f.state();
  expect(f.command(body, { as: f.second })).toMatchObject({ reason: "closed" });
  expect(f.state()).toBe(cancelled);
  expect(attempts()).toEqual([first.attempt]);
  expect(used()).toBe(0);

  const other = f.paused("tsk_2");
  expect(f.reassign(other)).toMatchObject({ outcome: "accepted" });
  const reassigned = f.state();
  expect(cancel(other, f.second)).toMatchObject({ reason: "stale_attempt" });
  expect(f.state()).toBe(reassigned);
  // The replacement is the task's current attempt; cancelling it leaves the old one retiring.
  expect(cancel(current("tsk_2"))).toMatchObject({ outcome: "accepted" });
  expect(current("tsk_2")).toMatchObject({ state: "cancelled", proof: "unsent", retiring: other.attempt });
  expect(f.p.taskRetirementPending("tsk_2")).toBe(true);
  expect(used("tsk_2")).toBe(1);
});

/**
 * The daemon reads the history off the command chain and applies later (§8.8): another change lands between the two.
 * `carried` is what the read came back with.
 */
function reassignAfterRead(change: (old: ParentAttempt) => void, carried: "failed" | "verified" = "failed") {
  const old = f.paused("tsk_1");
  const records = f.history(old);
  const body = f.reassignBody(old, { carry: { pauseId: "pause_1", boundary: f.boundaryOf(records),
    excerpt: excerptOf(old, records) } });
  // Phase 1 admits it and asks for the read.
  const opened = openCommand(buildCommand({ list: f.list, from: f.client, to: f.machine.device, id: "cmd_read", body }),
    { list: f.list, me: f.machine });
  const { op: _op, ...rest } = body;
  expect(f.p.carryFetch(opened.sender, { op: "task_retry", ...rest } as never)).not.toBeNull();
  change(old);
  const before = f.state();
  const cards = effectsOf("card").length;
  const read: CarryRead = carried === "failed" ? { failed: true } : { records };
  const result = f.command(body, { id: "cmd_read", carried: read });
  return { old, result, before, refreshed: effectsOf("card").length - cards };
}

/** The digest the writer's own preview gives for these records. */
function excerptOf(old: ParentAttempt, records: ReturnType<PausedParent["history"]>): string {
  const built = f.p.handoffPreview({ thread: old.parentThread, task: old.task, attempt: old.attempt }, { records });
  if (!("handoff" in built)) throw new Error("no preview");
  return built.handoff.excerpt;
}

const interleaved: [string, (old: ParentAttempt) => void, string, number][] = [
  ["nothing else", () => {}, "unavailable", 0],
  ["a second reassign", old => { expect(f.reassign(old, {}, { as: f.second })).toMatchObject({ outcome: "accepted" }); },
    "stale_attempt", 0],
  ["an agent retry", () => { f.p.reassign(f.spawn("tsk_1", {}, 2, f.machine.device), "cmd_agent"); }, "stale_attempt", 0],
  ["a user cancel", old => {
    f.command({ op: "task_cancel", thread: old.parentThread, task: old.task, attempt: old.attempt, origin: "user" });
  }, "closed", 0],
  ["an observed continue", old => {
    expect(f.p.observeAck(f.from(old.target), { task: old.task, attempt: old.attempt, state: "running", run: "run_continue" }))
      .toBe(true);
  }, "closed", 0],
  // The signed action names the destination's default model.
  ["a changed destination inventory", () => { f.targets[2]!.defaultModels = { codex: "gpt-b" }; f.drain(); },
    "bind_mismatch", 1],
];

for (const carried of ["failed", "verified"] as const) {
  for (const [name, change, reason, refreshes] of interleaved) {
    const expected = carried === "verified" && reason === "unavailable" ? "applied" : reason;
    test(`${name} lands during a ${carried} history read: ${expected}`, () => {
      const { result, before, refreshed } = reassignAfterRead(change, carried);
      if (expected === "applied") {
        expect(result).toMatchObject({ outcome: "accepted", disposition: "applied" });
        return;
      }
      expect(result).toMatchObject({ outcome: "rejected", reason: expected });
      expect(refreshed).toBe(refreshes);
      // The one card refresh of a changed action is the only effect a refusal may leave.
      const rest = (state: string) => refreshes ? JSON.stringify({ ...JSON.parse(state), effects: null }) : state;
      expect(rest(f.state())).toBe(rest(before));
    });
  }
}

test("an automatic or agent successor never joins a waiting reassign", () => {
  const old = f.paused("tsk_1");
  expect(f.reassign(old)).toMatchObject({ outcome: "accepted" });
  const before = f.state();
  expect(() => f.p.reassign(f.spawn("tsk_1", {}, 3, f.machine.device), "cmd_a", "reassigned",
    { ...DELEGATION, dependencies: [] })).toThrow("attempt is retiring");
  expect(f.state()).toBe(before);
});
