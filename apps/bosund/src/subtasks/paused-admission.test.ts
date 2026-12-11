// The admission of a signed reassign (protocol §8.8): the refusal order, byte-for-byte nothing written by a refusal, the
// spawn it builds, what its replacement's retries carry, and the preview.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { threadIdOf } from "@bosun/identity";
import { commandDigest, parseHandoffText, parseLimit } from "@bosun/protocol";
import { setProfileEnforcement } from "../profile-enforcement.ts";
import { NATIVE_PROFILE_ENFORCEMENT } from "../profiles.ts";
import { profileSpawnDigest } from "./index.ts";
import type { CarryRead } from "./carry.ts";
import type { ParentAttempt, Spawn } from "./journal.ts";
import { DELEGATION, pausedParent, type PausedParent } from "../testing/paused-parent.ts";

let f: PausedParent;
beforeEach(() => { f = pausedParent(); });
afterEach(() => {
  f.cleanup();
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

const current = (task = "tsk_1") => f.p.journal.current(task)!;
const cards = () => f.effects().filter(effect => effect.kind === "card").length;
const preview = (row: ParentAttempt, carried?: CarryRead) =>
  f.p.handoffPreview({ thread: row.parentThread, task: row.task, attempt: row.attempt }, carried);

/** A carry command for `row` with the records the writer would read, and what the preview of them says. */
function carrying(row: ParentAttempt, change: Parameters<PausedParent["history"]>[1] = {}) {
  const records = f.history(row, change);
  const shown = preview(row, { records });
  const excerpt = "handoff" in shown ? shown.handoff.excerpt : commandDigest("none");
  return { records, carried: { records } as CarryRead, carry: { pauseId: "pause_1", boundary: f.boundaryOf(records), excerpt } };
}

/** Each step of the order, as one change to a world in which the command would otherwise be applied. */
const refusals: {
  step: string; reason: string;
  prepare?: (row: ParentAttempt) => void;
  body?: (row: ParentAttempt) => Record<string, unknown>;
  to?: () => ReturnType<PausedParent["to"]>;
  carried?: (row: ParentAttempt) => CarryRead;
}[] = [
  { step: "1 carry without to", reason: "invalid", body: () => ({ to: undefined, carry: { pauseId: "pause_1",
    boundary: { epoch: 0, seq: 1, hash: commandDigest("x") } } }) },
  { step: "1 a literal carry", reason: "invalid", body: () => ({ carry: true }) },
  { step: "2 parent fenced", reason: "busy", prepare: row => { f.env.fenced = thread => thread === row.parentThread; } },
  { step: "2 child fenced", reason: "busy", prepare: row => { f.env.fenced = thread => thread === row.childThread; } },
  { step: "4 another attempt", reason: "stale_attempt", body: row => ({ attempt: `${row.task}.a9` }) },
  { step: "4 another thread", reason: "stale_attempt", body: () => ({ thread: "thr_other" }) },
  { step: "4 another pause", reason: "stale_attempt", body: row => ({ carry: { ...carrying(row).carry, pauseId: "pause_2" } }) },
  { step: "6 no destination for a paused attempt", reason: "closed", body: () => ({ to: undefined }) },
  { step: "6a delivery of a continue unknown", reason: "dispatch_unknown", prepare: row => {
    row.outcome!.limit = { ...row.outcome!.limit!, dispatch: { state: "unknown", run: "run_continue" } };
    f.p.journal.putParent(row);
  } },
  { step: "6a before 6b", reason: "dispatch_unknown", prepare: row => {
    row.outcome!.limit = { ...row.outcome!.limit!, dispatch: { state: "unknown", run: "run_continue" },
      noCarry: "secret_request" };
    f.p.journal.putParent(row);
  }, body: row => ({ carry: carrying(row).carry }) },
  { step: "6b the child asked for a secret", reason: "carry_secret", prepare: row => {
    row.outcome!.limit = { ...row.outcome!.limit!, noCarry: "secret_request" };
    f.p.journal.putParent(row);
  }, body: row => ({ carry: { pauseId: "pause_1", boundary: f.boundaryOf(f.history(row)) } }) },
  { step: "7 another machine without the reviewed digest", reason: "bind_mismatch",
    body: row => ({ carry: { pauseId: "pause_1", boundary: f.boundaryOf(f.history(row)) } }) },
  { step: "8 breaker open", reason: "breaker_open", prepare: row => {
    row.breaker = { ...row.breaker!, state: "open" };
    f.p.journal.putParent(row);
  } },
  { step: "8 retries spent", reason: "retry_limit", prepare: row => {
    f.store.atomic(() => { for (let i = 0; i < 3; i++) f.p.journal.spendUserRetry(row.task, 3); });
  } },
  { step: "9 an input a reassign cannot form", reason: "bind_mismatch", prepare: row => {
    (row.delegation!.input as { handoff?: unknown }).handoff = { fromAttempt: "x" };
    f.p.journal.putParent(row);
  } },
  { step: "9 an attempt that carried references", reason: "bind_mismatch", prepare: row => {
    row.delegation!.input.refs = [{ ref: "ref_a" }];
    f.p.journal.putParent(row);
  } },
  { step: "10 the paused machine and runtime", reason: "same_runtime", to: () => f.to({ target: f.target.device }) },
  { step: "11 read-only parent", reason: "read_only", prepare: () => { f.env.parentMode = "read_only"; } },
  { step: "11 a child parent may not spawn", reason: "child_spawn_denied", prepare: () => { f.env.child = true; } },
  { step: "12 unknown destination", reason: "unknown_target", body: () => ({ to: f.to({ target: "dev_nowhere" }) }) },
  { step: "12 rejecting policy", reason: "policy_rejected", prepare: () => { f.targets[2]!.policy = "reject"; } },
  { step: "12 unknown policy", reason: "runtime_unavailable", prepare: () => { f.targets[2]!.policy = "unknown"; } },
  { step: "12 no task orchestration", reason: "unsupported_target",
    prepare: () => { delete f.targets[2]!.taskOrchestrationV1; } },
  { step: "12 destination cannot carry", reason: "unsupported_target", prepare: () => { delete f.targets[2]!.pauseActions; },
    body: row => ({ carry: carrying(row).carry }) },
  { step: "12 paused machine cannot report a secret", reason: "unsupported_target",
    prepare: () => { delete f.targets[1]!.pauseActions; },
    body: row => ({ carry: { pauseId: "pause_1", boundary: f.boundaryOf(f.history(row)), excerpt: commandDigest("x") } }) },
  { step: "12 unknown project", reason: "unknown_project", body: () => ({ to: f.to({ project: "prj_other" }) }) },
  { step: "12 a profile runtime the destination cannot run", reason: "unsupported_target",
    body: () => ({ to: f.to({ runtime: "dsh" }) }) },
  { step: "12 runtime not published", reason: "runtime_unavailable", prepare: () => { f.targets[2]!.runtimes.pop(); },
    body: () => ({ to: f.to({ runtime: "claude" }) }) },
  { step: "12 model not published", reason: "runtime_unavailable",
    prepare: () => { f.targets[2]!.runtimes[0]!.models = []; } },
  { step: "14 a changed action", reason: "bind_mismatch", body: () => ({ action: commandDigest("changed") }) },
  { step: "16 queue full", reason: "queue_full", prepare: () => {
    f.cleanup();
    f = pausedParent({ queueLimit: 0 });
  } },
  { step: "17 base spawn too large, before any read", reason: "too_large", prepare: row => {
    row.sentText = row.delegation!.input.text = "x".repeat(256 * 1024 + 1);
    f.p.journal.putParent(row);
  } },
  { step: "18 seal refusal", reason: "not_target", prepare: () => { f.env.seal = () => "not_target"; } },
  { step: "19 a claimed result handoff", reason: "busy", prepare: row => {
    f.revoke();
    expect(f.giveUp(row)).toMatchObject({ outcome: "accepted" });
    f.store.atomic(() => expect(f.p.journal.claimResult(f.p.journal.current(row.task)!, "native", "receipt", "gen", "run"))
      .toBe(true));
  } },
  // Phase 3: the read came back, and these are judged only after every check above.
  { step: "21 the read failed", reason: "unavailable", body: row => ({ carry: carrying(row).carry }),
    carried: () => ({ failed: true }) },
  { step: "21 the chain names another attempt", reason: "unavailable", body: row => ({ carry: carrying(row).carry }),
    carried: row => ({ records: f.history({ ...row, attempt: "tsk_1.a7" }) }) },
  { step: "21 the chain ends before the boundary", reason: "unavailable", body: row => ({ carry: carrying(row).carry }),
    carried: row => ({ records: f.history(row).slice(0, 2) }) },
  { step: "22 another record at the boundary", reason: "bind_mismatch", body: row => ({ carry: { ...carrying(row).carry,
    boundary: { ...carrying(row).carry.boundary, hash: commandDigest("other") } } }),
    carried: row => carrying(row).carried },
  { step: "23 the pause moved on", reason: "closed", body: row => ({ carry: carrying(row).carry }),
    carried: row => ({ records: f.history(row, { extra: [{ item: "itm_limit", kind: "limit", run: "run_child",
      status: "completed", data: { pauseId: "pause_1" } }] }) }) },
  { step: "23a a secret request in the verified chain", reason: "carry_secret", body: row => ({ carry: carrying(row).carry }),
    carried: row => ({ records: f.history(row, { extra: [{ item: "itm_s", kind: "secret_request", run: "run_child",
      status: "cancelled", data: {} }] }) }) },
  { step: "24 other bytes than were reviewed", reason: "bind_mismatch",
    body: row => ({ carry: { ...carrying(row).carry, excerpt: commandDigest("other") } }),
    carried: row => carrying(row).carried },
  { step: "26 the full spawn does not seal", reason: "too_large", prepare: () => {
    f.env.seal = spawn => spawn.handoff ? "too_large" : undefined;
  }, body: row => ({ carry: carrying(row).carry }), carried: row => carrying(row).carried },
];

test("the world every refusal starts from admits the command", () => {
  const row = f.paused("tsk_1");
  const { carry, carried } = carrying(row);
  expect(f.reassign(row, { carry }, { carried })).toMatchObject({ outcome: "accepted", disposition: "applied" });
});

for (const refusal of refusals) {
  test(`step ${refusal.step}: ${refusal.reason}, with nothing written`, () => {
    let row = f.paused("tsk_1");
    if (refusal.step.startsWith("16")) {
      refusal.prepare!(row);
      row = f.paused("tsk_1");
    } else refusal.prepare?.(row);
    const to = refusal.to?.() ?? f.to();
    const change = refusal.body?.(row) ?? {};
    const body = f.reassignBody(row, change, to) as Record<string, unknown> & { op: string };
    // A refusal case may name another destination; the action is then the one a client would sign for it.
    if (change.to && !change.action) body.action = f.actionFor(row, change.to as ReturnType<PausedParent["to"]>);
    for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
    f.drain();
    const before = f.state();
    const carried = refusal.carried?.(row);
    expect(f.command(body as never, { ...(carried && { carried }) })).toMatchObject({ outcome: "rejected", reason: refusal.reason });
    // The only refusal that emits anything is a changed action: one card refresh.
    const refresh = refusal.step.startsWith("14");
    if (refresh) expect(cards()).toBe(1);
    const rest = (state: string) => refresh ? JSON.stringify({ ...JSON.parse(state), effects: null }) : state;
    expect(rest(f.state())).toBe(rest(before));
  });
}

test("with the switch off, a reassign and a carry are unsupported and nothing is offered", () => {
  f.cleanup();
  setProfileEnforcement(false);
  f = pausedParent();
  const row = f.paused("tsk_1");
  f.env.pauseActions = false;
  expect(f.p.reassignCard(row)).toBeUndefined();
  const before = f.state();
  expect(f.command({ ...f.reassignBody(row), action: "A".repeat(43) })).toMatchObject({ reason: "unsupported_op" });
  expect(f.state()).toBe(before);
});

test("only an active client may reassign", () => {
  const row = f.paused("tsk_1");
  const before = f.state();
  const { ...operation } = f.reassignBody(row);
  const receipt = f.p.receiveCommand({ device: f.target.device, role: "machine" }, "cmd_machine", operation);
  expect(receipt).toMatchObject({ result: { outcome: "rejected", reason: "not_client" } });
  expect(f.state()).toBe(before);
});

test("a carried command with no read applied to it is unavailable, and an invalid base spawn starts no read", () => {
  const row = f.paused("tsk_1");
  const { carry } = carrying(row);
  expect(f.reassign(row, { carry })).toMatchObject({ reason: "unavailable" });
  const body = f.reassignBody(row, { carry });
  const { op: _op, ...rest } = body;
  const sender = { device: f.client.device, role: "client" as const };
  expect(f.p.carryFetch(sender, { op: "task_retry", ...rest } as never)).toMatchObject({ attempt: row.attempt,
    writer: f.target.device, childThread: row.childThread });
  // The base spawn is checked first: no read for a command that could never be applied.
  f.env.seal = () => "invalid";
  expect(f.p.carryFetch(sender, { op: "task_retry", ...rest } as never)).toBeNull();
});

test("the spawn is built only from the listed sources", () => {
  const row = f.paused("tsk_1", { returns: { type: "object" }, model: "gpt-b", mode: "auto_edit" });
  const to = f.to();
  f.env.cap = "approval_required";
  const { carry, carried } = carrying(row);
  expect(f.reassign(row, { carry, mode: "full_access" }, { carried, to })).toMatchObject({ outcome: "accepted" });
  const next = current();
  const snapshot = f.p.journal.userRetry(next.attempt)!;
  const spawn = snapshot.spawn;
  expect(spawn).toEqual({
    task: "tsk_1", attempt: "tsk_1.a2", parentThread: row.parentThread, parentRun: row.parentRun, target: to.target,
    project: to.project, runtime: to.runtime, model: "gpt-b", mode: "approval_required", workspace: "shared",
    text: row.sentText!, returns: { type: "object" }, refs: [], attachments: [], childKey: spawn.childKey,
    notAfter: f.clock.at + 7 * 24 * 60 * 60 * 1000, orchestrationVersion: 1,
    handoff: { fromAttempt: row.attempt, excerpt: carry.excerpt, text: expect.any(String) },
  } as unknown as Spawn);
  // The child key commits to the destination, and the carried text belongs to this attempt's approval alone.
  expect(spawn.childKey.thread).toBe(threadIdOf({ account: f.keys.account, writer: to.target, nonce: spawn.childKey.nonce }));
  expect(spawn.childKey.thread).not.toBe(row.childThread);
  expect(next).toMatchObject({ target: to.target, state: "blocked", retiring: row.attempt, supersedes: row.attempt,
    queueApproved: true, userRetry: { from: row.attempt }, carriedFirstTurn: true });
  expect(next.delegation!.input).not.toHaveProperty("handoff");
  expect(next.delegation!.input).not.toHaveProperty("childKey");
  expect(f.p.journal.reassignIntent(next.attempt)!.intent).toEqual({ to,
    carry: { kind: "reviewed", pauseId: "pause_1", boundary: carry.boundary, excerpt: carry.excerpt } });
  // Nothing is sealed or sent for a reservation.
  expect(f.effects().filter(effect => effect.kind === "spawn" && effect.spawn.attempt === next.attempt)).toEqual([]);
  expect(f.staged.filter(entry => entry.spawn.attempt === next.attempt)).toEqual([]);
  // The consent digest of a profile spawn covers the carried text.
  const { handoff, ...base } = spawn;
  expect(profileSpawnDigest(base as Spawn)).not.toBe(profileSpawnDigest(spawn));
});

test("a carry to the paused machine needs no reviewed digest, and a digest it names is still compared", () => {
  const to = f.to({ target: f.target.device, runtime: "claude" });
  const row = f.paused("tsk_1");
  const { carry, carried } = carrying(row);
  const { excerpt, ...unreviewed } = carry;
  expect(f.reassign(row, { carry: { ...unreviewed, excerpt: commandDigest("other") } }, { carried, to }))
    .toMatchObject({ reason: "bind_mismatch" });
  expect(f.reassign(row, { carry: unreviewed }, { carried, to })).toMatchObject({ outcome: "accepted" });
  expect(f.p.journal.reassignIntent("tsk_1.a2")!.intent.carry).toMatchObject({ kind: "same_machine", excerpt });
});

test("the mode is the strictest of the signed, stored, parent and destination ceilings", () => {
  for (const [signed, stored, parent, cap, expected] of [
    ["approval_required", "auto_edit", "full_access", "full_access", "approval_required"],
    ["full_access", "approval_required", "full_access", "full_access", "approval_required"],
    ["full_access", "auto_edit", "approval_required", "full_access", "approval_required"],
    ["full_access", "auto_edit", "full_access", "approval_required", "approval_required"],
    ["full_access", "auto_edit", "full_access", "full_access", "auto_edit"],
    ["full_access", "auto_edit", "full_access", null, "approval_required"],
  ] as const) {
    f.cleanup();
    f = pausedParent();
    const row = f.paused("tsk_1", { mode: stored });
    f.env.parentMode = parent;
    f.env.cap = cap;
    expect(f.reassign(row, { mode: signed })).toMatchObject({ outcome: "accepted" });
    expect(f.p.journal.userRetry("tsk_1.a2")!.spawn.mode as string).toBe(expected);
  }
});

/** A carried replacement that was sent after its old attempt proved its end. */
function sentCarried() {
  const row = f.paused("tsk_1");
  const { carry, carried } = carrying(row);
  expect(f.reassign(row, { carry }, { carried })).toMatchObject({ outcome: "accepted" });
  expect(f.p.observeAck(f.from(row.target), { task: row.task, attempt: row.attempt, state: "cancelled" })).toBe(true);
  f.p.advanceQueue();
  const next = current();
  expect(next.state).toBe("requested");
  expect(f.staged.at(-1)!.spawn.handoff).toMatchObject({ fromAttempt: row.attempt });
  return next;
}

test("no retry of a carried attempt carries its context", () => {
  // A failed start retries on its own, without the context.
  let next = sentCarried();
  expect(f.p.observeAck(f.from(next.target), { task: next.task, attempt: next.attempt, state: "not_started",
    reason: "runtime_unavailable", startFailure: "native_start_refused" })).toBe(true);
  const automatic = current();
  expect(automatic.attempt).toBe("tsk_1.a3");
  expect(automatic.pendingSpawn ?? automatic.staged?.spawn).not.toHaveProperty("handoff");
  expect(automatic.carriedFirstTurn).toBeUndefined();
  expect(automatic.delegation!.input).not.toHaveProperty("handoff");

  // The person's own retry.
  f.cleanup();
  f = pausedParent();
  next = sentCarried();
  for (const ack of [{ state: "accepted" }, { state: "running", run: "run_next" }] as const) {
    expect(f.p.observeAck(f.from(next.target), { task: next.task, attempt: next.attempt, ...ack })).toBe(true);
  }
  expect(f.p.observeAck(f.from(next.target), { task: next.task, attempt: next.attempt, state: "failed",
    failure: { class: "provider_error", retryable: false, message: "failed" } })).toBe(true);
  const offer = f.p.retryCard(current())!;
  expect(offer).toBeDefined();
  expect(offer.action).not.toHaveProperty("handoff");

  // The parent agent's retry spreads the old input, which never held it.
  const input = current().delegation!.input;
  const sent = f.p.reassign({ ...input, task: "tsk_1", attempt: "tsk_1.a3", parentThread: next.parentThread,
    parentRun: next.parentRun, childKey: f.spawn("tsk_1", {}, 3, next.target).childKey }, "cmd_agent", "reassigned", DELEGATION);
  expect(sent.carriedFirstTurn).toBeUndefined();
  expect(sent.pendingSpawn ?? {}).not.toHaveProperty("handoff");
});

test("a spawn with context that no signed carry approved is refused outright", () => {
  const text = "[[bosun-handoff v1 entry=0 kind=header bytes=1]]\nh\n";
  const handoff = { fromAttempt: "tsk_1.a1", excerpt: commandDigest(text), text };
  const before = f.state();
  expect(() => f.p.spawn({ ...f.spawn("tsk_1", {}, 2), handoff }, "cmd_x", DELEGATION)).toThrow();
  expect(f.state()).toBe(before);
});

test("a preview writes nothing and answers each of its refusals", () => {
  const row = f.paused("tsk_1");
  const read = () => ({ records: f.history(row) });
  const before = f.state();
  expect(preview(row)).toMatchObject({ fetch: { writer: row.target, childThread: row.childThread, pauseId: "pause_1" } });
  const shown = preview(row, read());
  if (!("handoff" in shown)) throw new Error("no preview");
  expect(shown.handoff).toMatchObject({ fromAttempt: row.attempt, pauseId: "pause_1",
    boundary: { epoch: 0, seq: 3 }, excerpt: commandDigest(shown.handoff.text) });
  // The header names no machine label, title or time: a rename changes no byte.
  f.targets[1]!.name = "Renamed";
  expect(preview(row, read())).toEqual(shown);
  expect(shown.handoff.text).not.toContain("Target");
  expect(Buffer.byteLength(parseHandoffText(shown.handoff.text)[0]!.content)).toBeLessThanOrEqual(1024);

  expect(preview(row, { failed: true })).toEqual({ reason: "unavailable" });
  expect(preview(row, { records: f.history(row).slice(0, 2) })).toEqual({ reason: "unavailable" });
  expect(preview(row, { records: f.history(row, { extra: [{ item: "run_next", kind: "run", run: "run_next",
    status: "running", data: { trigger: "limit_resume" } }] }) })).toEqual({ reason: "closed" });
  // An unknown dispatch of the same pause is not proof that it moved on.
  expect(preview(row, { records: f.history(row, { extra: [{ item: "itm_limit", kind: "limit", run: "run_child",
    status: "waiting", data: { pauseId: "pause_1", dispatch: { state: "unknown", run: "run_next" } } }] }) }))
    .toHaveProperty("handoff");
  expect(preview(row, { records: f.history(row, { extra: [{ item: "itm_s", kind: "secret_request", run: "run_child",
    status: "waiting", data: {} }] }) })).toEqual({ reason: "carry_secret" });
  expect(preview({ ...row, attempt: "tsk_1.a9" })).toEqual({ reason: "stale_attempt" });
  f.env.fenced = thread => thread === row.childThread;
  expect(preview(row)).toEqual({ reason: "busy" });
  f.env.fenced = () => false;
  delete f.targets[1]!.pauseActions;
  expect(preview(row)).toEqual({ reason: "unsupported_target" });
  f.targets[1]!.pauseActions = true;
  expect(f.state()).toBe(before);
  row.outcome!.limit = parseLimit({ ...row.outcome!.limit!, noCarry: "secret_request" });
  f.p.journal.putParent(row);
  expect(preview(row)).toEqual({ reason: "carry_secret" });
});
