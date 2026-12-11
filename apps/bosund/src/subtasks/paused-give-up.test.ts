// What a give-up closes (protocol §8.1b), what it leaves deletable (§5.2.4), and the stop proof recorded before a retired
// attempt's child is deleted (§8.2).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { commandDigest } from "@bosun/protocol";
import type { IdentityProvider } from "../identity.ts";
import { setProfileEnforcement } from "../profile-enforcement.ts";
import { NATIVE_PROFILE_ENFORCEMENT } from "../profiles.ts";
import { purgeThreadLocal } from "../thread-deletion-local.ts";
import { deletionPlan, type DeletionDependency } from "../thread-deletion.ts";
import type { ParentAttempt } from "./journal.ts";
import { DELEGATION, PARENT_THREAD, pausedParent, type PausedParent } from "../testing/paused-parent.ts";

let f: PausedParent;
beforeEach(() => { f = pausedParent(); });
afterEach(() => {
  f.cleanup();
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

const current = (task: string) => f.p.journal.current(task)!;
const ack = (row: ParentAttempt, change: Record<string, unknown>) =>
  f.p.observeAck(f.from(row.target), { task: row.task, attempt: row.attempt, ...change } as never);
/** What the host does for a replacement whose old attempt has retired. */
const send = (task: string) => {
  f.p.advanceQueue();
  const row = current(task);
  if (row.staged) expect(f.p.dispatchStaged(row.attempt, row.staged.digest)).toBe(true);
  expect(current(task).state).toBe("requested");
  return current(task);
};
const finish = (row: ParentAttempt, run: string) => {
  expect(ack(row, { state: "accepted" })).toBe(true);
  expect(ack(row, { state: "running", run })).toBe(true);
  expect(ack(row, { state: "done", result: "ok" })).toBe(true);
};

test("a peer message queued for the given-up attempt is never delivered, and every later send or read is closed", () => {
  // X is local and may message Y, which started local and was reassigned to another machine.
  f.p.spawn(f.spawn("tsk_y", {}, 1, f.machine.device), "cmd_y", DELEGATION);
  const x = f.p.spawn(f.spawn("tsk_x", {}, 1, f.machine.device), "cmd_x", { ...DELEGATION, peers: ["tsk_y"] });
  expect(ack(x, { state: "accepted" })).toBe(true);
  expect(ack(x, { state: "running", run: "run_x" })).toBe(true);
  const local = current("tsk_y");
  expect(ack(local, { state: "accepted" })).toBe(true);
  f.p.reassign(f.spawn("tsk_y", {}, 2), "cmd_y2", "reassigned", DELEGATION);
  expect(ack(local, { state: "cancelled" })).toBe(true);
  const remote = send("tsk_y");
  expect(remote.target).toBe(f.target.device);
  finish(remote, "run_y2");

  const from = { task: "tsk_x", attempt: x.attempt };
  const { message } = f.p.sendPeerMessage(from, "tsk_y", "look at this");
  const queued = () => f.effects().filter(effect => effect.kind === "peer_message" && effect.to.attempt === remote.attempt);
  expect(queued().length).toBeGreaterThan(0);

  f.revoke();
  expect(f.giveUp(current("tsk_y"))).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(queued()).toEqual([]);
  expect(f.p.journal.peerMessage(message.id)).toMatchObject({ deliveredAt: null });
  expect(f.p.undeliveredPeerMessages({ task: "tsk_y", attempt: remote.attempt })).toEqual([]);
  expect(() => f.p.sendPeerMessage(from, "tsk_y", "again")).toThrow("recipient attempt is closed");
  expect(() => f.p.readPeerInbox({ task: "tsk_y", attempt: remote.attempt })).toThrow();
  // An agent reassignment of the finished task sends nothing to the given-up attempt.
  f.drain();
  f.p.reassign(f.spawn("tsk_y", {}, 3, f.machine.device), "cmd_y3", "reassigned", DELEGATION);
  expect(f.effects().filter(effect => effect.kind === "cancel")).toEqual([]);
  expect(current("tsk_y").retiring).toBeUndefined();
});

test("a given-up edge is neither cascaded nor foreign; every other remote child still is", () => {
  const edge = (child: string, change: Partial<DeletionDependency> = {}): DeletionDependency =>
    ({ parent: "root", child, writer: "local", settled: true, ...change });
  const abandoned = edge("given_up", { writer: "removed", detached: true });
  expect(deletionPlan("root", "local", [abandoned, edge("local_child")])).toEqual(["local_child", "root"]);
  expect(() => deletionPlan("root", "local", [abandoned, edge("retired_remote", { writer: "peer" })]))
    .toThrow(expect.objectContaining({ code: "unavailable" }));
  expect(() => deletionPlan("root", "local", [abandoned, edge("running", { settled: false })]))
    .toThrow(expect.objectContaining({ code: "busy" }));
});

test("a signed command whose checkpoint predates the revocation decides nothing", () => {
  const old = f.paused("tsk_1");
  // The writer has applied a revocation the client's checkpoint does not reach.
  f.revoke(f.target.device, 10_000);
  const state = f.state();
  expect(f.giveUp(old)).toMatchObject({ reason: "target_not_revoked" });
  expect(f.state()).toBe(state);
});

/** A is a local attempt replaced by B, with everything deletion needs to judge it. */
function replaced(end: "cancelled" | "done" | "running") {
  const old = f.running("tsk_1", { target: f.machine.device });
  if (end === "done") expect(ack(old, { state: "done", result: "ok" })).toBe(true);
  f.p.reassign(f.spawn("tsk_1", {}, 2, f.third.device), "cmd_2", "reassigned", DELEGATION);
  if (end === "cancelled") expect(ack(old, { state: "cancelled" })).toBe(true);
  const row = f.p.journal.parent(old.attempt)!;
  f.store.atomic(() => f.p.journal.putTarget({ task: old.task, attempt: old.attempt, parent: f.machine.device,
    childThread: old.childThread, state: end, orchestrationVersion: 1, ...(end === "done" && { outcome: { task: old.task, attempt: old.attempt,
      state: "done", result: "ok" } }) }));
  return row;
}
const record = (row: ParentAttempt) => f.store.atomic(() => f.p.recordDeletionRetirement(new Set([row.childThread])));
const link = () => f.p.journal.parent("tsk_1.a2")!;

function purge(thread: string) {
  f.store.log.db.run("CREATE TABLE IF NOT EXISTS t3_publication (writer_thread TEXT, staged_thread TEXT)");
  purgeThreadLocal(f.store, { forgetThreadKeys: () => {} } as unknown as IdentityProvider, thread, undefined, () => {});
}

test("deleting a retired old child records the proof, and the spent retries stay spent", () => {
  const old = replaced("cancelled");
  f.store.atomic(() => { for (let i = 0; i < 3; i++) f.p.journal.spendUserRetry("tsk_1", 3); });
  expect(record(old)).toBe(true);
  expect(link().retirementProven).toMatchObject({ attempt: old.attempt });
  purge(old.childThread);
  expect(f.p.journal.parent(old.attempt)).toBeNull();
  expect(f.p.taskRetirementPending("tsk_1")).toBe(false);
  expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(3);
  send("tsk_1");
  expect(ack(current("tsk_1"), { state: "accepted" })).toBe(true);
  expect(ack(current("tsk_1"), { state: "running", run: "run_2" })).toBe(true);
  expect(ack(current("tsk_1"), { state: "failed", failure: { class: "provider_error", retryable: false, message: "x" } }))
    .toBe(true);
  expect(f.p.retryCard(current("tsk_1"))).toBeUndefined();
  expect(f.command({ op: "task_retry", thread: PARENT_THREAD, task: "tsk_1", attempt: "tsk_1.a2",
    action: commandDigest("any"), mode: "full_access", origin: "user" }))
    .toMatchObject({ reason: "retry_limit" });
});

test("an unproven attempt makes the deletion busy, with no mark and no follow-up change", () => {
  const old = replaced("running");
  const before = JSON.stringify(f.p.journal.parents());
  expect(record(old)).toBe(false);
  expect(JSON.stringify(f.p.journal.parents())).toBe(before);
});

test("a finished attempt with open follow-ups is closed and recorded", () => {
  const old = replaced("done");
  expect(old).toMatchObject({ state: "done" });
  expect(record(old)).toBe(true);
  expect(f.p.journal.parent(old.attempt)!.outcome).toMatchObject({ followupsClosed: true });
  expect(link().retirementProven).toMatchObject({ attempt: old.attempt });
});

test("neither a given-up nor a revoked attempt is ever marked proven", () => {
  const old = f.running("tsk_1");
  f.p.reassign(f.spawn("tsk_1", {}, 2, f.machine.device), "cmd_2", "reassigned", DELEGATION);
  f.revoke();
  for (const abandon of [false, true]) {
    if (abandon) expect(f.giveUp(old)).toMatchObject({ outcome: "accepted" });
    expect(f.store.atomic(() => f.p.recordDeletionRetirement(new Set([old.childThread])))).toBe(false);
    expect(link().retirementProven).toBeUndefined();
  }
});

test("a destination with the switch off does not accept carried context", () => {
  f.cleanup();
  setProfileEnforcement(false);
  f = pausedParent();
  const text = "[[bosun-handoff v1 entry=0 kind=header bytes=1]]\nh\n";
  const spawn = { ...f.spawn("tsk_h", {}, 2, f.machine.device), notAfter: 5_000_000,
    handoff: { fromAttempt: "tsk_h.a1", excerpt: commandDigest(text), text } };
  f.p.receiveCommand({ role: "machine", device: f.third.device }, "cmd_h", { op: "task_spawn", ...spawn });
  expect(f.p.journal.target("tsk_h.a2")!.outcome).toMatchObject({ state: "not_started", reason: "unsupported_target" });
});
