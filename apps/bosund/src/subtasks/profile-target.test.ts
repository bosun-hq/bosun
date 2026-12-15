// The executing machine's permission for profile subtasks: the policy `profiles` list, the admission decision, the
// accept-once decision bound to its offer, and the checks at claim and immediately before launch.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64u, parseMachineSettingsCommand, parseTaskRequest, readTaskProfilePolicy, type RecordBody } from "@bosun/protocol";
import { SqliteEventLog } from "../eventlog.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../profiles.ts";
import { wireSpawn } from "./profile-children.ts";
import { profileSpawnDigest, SubtaskJournal, Subtasks, type Effect, type Spawn, type TaskAck, type VerifiedSender } from "./index.ts";

const PROFILE = "dsh_native_default" as const;
const parent = { role: "machine", device: "dev_parent" } as const;
const child = { role: "machine", device: "dev_child" } as const;
const client = { role: "client", device: "dev_client" } as const;
const DAY = 24 * 60 * 60 * 1_000;

const clock = { at: 1 };
const machine = { enabled: true, clients: new Set<string>([client.device]), cap: undefined as string | undefined };
const policyContext = {
  activeMachine: () => true,
  activeClient: (device: string) => machine.clients.has(device),
  projectDirectory: (project: string) => project === "prj_test" ? "/fixture" : undefined,
  supportedRuntime: (runtime: string) => runtime === "codex" || runtime === "dsh" || runtime === "agy",
  runtimeCap: () => machine.cap as "read_only" | "approval_required" | undefined,
  profileEnabled: () => machine.enabled,
};

let dir: string;
let open: Database[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-profile-target-"));
  clock.at = 1;
  machine.enabled = true;
  machine.clients = new Set<string>([client.device]);
  machine.cap = undefined;
  setProfileEnforcement(true);
});
afterEach(() => {
  for (const db of open) db.close();
  open = [];
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
  rmSync(dir, { recursive: true, force: true });
});

function coordinator(device: string, name: string, options: ConstructorParameters<typeof Subtasks>[5] = {}) {
  const { db } = new SqliteEventLog(join(dir, name + ".db"));
  open.push(db);
  return new Subtasks(device, new SubtaskJournal(db), () => clock.at, policyContext, undefined, options);
}

function dshSpawn(task: string, extra: Partial<Spawn> = {}): Spawn {
  return {
    task, attempt: `${task}.a1`, parentThread: "thr_parent", parentRun: "run_parent", target: child.device,
    runtime: "dsh", project: "prj_test", mode: "approval_required", text: "Synthetic DSH task", refs: [], attachments: [],
    childKey: { thread: `thr_${task}`, nonce: b64u(new Uint8Array(16).fill(1)), key: "k1", secret: b64u(new Uint8Array(32).fill(1)) },
    orchestrationVersion: 1, profile: PROFILE, notAfter: DAY, ...extra,
  };
}

function deliver(target: Subtasks, spawn: Spawn, sender: VerifiedSender = parent) {
  return target.receiveCommand(sender, crypto.randomUUID(), { op: "task_spawn", ...wireSpawn(spawn) });
}

function effects<T extends Effect["kind"]>(subtasks: Subtasks, kind: T): Extract<Effect, { kind: T }>[] {
  return subtasks.journal.effects(500).map(({ effect }) => effect)
    .filter((effect): effect is Extract<Effect, { kind: T }> => effect.kind === kind);
}
const acks = (target: Subtasks): TaskAck[] => effects(target, "ack").map(effect => effect.ack);
const ackOf = (target: Subtasks, attempt: string) => acks(target).filter(ack => ack.attempt === attempt).at(-1);

function cards(target: Subtasks): RecordBody[] {
  const out: RecordBody[] = [];
  for (let next = target.journal.nextCard(); next; next = target.journal.nextCard()) {
    out.push(next.card as RecordBody);
    target.journal.finishCard(next.id);
  }
  return out;
}

let commandSeq = 0;
function policy(target: Subtasks, rule: Record<string, unknown>, source = "default") {
  return target.receiveCommand(client, `cmd_policy_${++commandSeq}`, {
    op: "policy_set", source, decision: "accept", maxMode: "approval_required", projects: "all", runtimes: "all",
    ifRevision: target.journal.policyRevision(), ...rule,
  });
}

function decide(target: Subtasks, attempt: string, fields: Record<string, unknown> = {}) {
  const row = target.journal.target(attempt)!;
  const offer = row.policyOffer!.data;
  return target.receiveCommand(client, `cmd_decide_${++commandSeq}`, {
    op: "task_decide", task: row.task, attempt, request: offer.request, spawnDigest: offer.spawnDigest, decision: "accept",
    ...(offer.profile && { profile: offer.profile }), ...fields,
  });
}

const result = (outcome: ReturnType<Subtasks["receiveCommand"]>) => outcome.kind === "final" ? outcome.result : undefined;

/** Claim and begin the next start, returning what each step said. */
function launch(target: Subtasks) {
  const token = target.connect();
  target.mailboxEnd(token);
  const start = target.claimStart(token);
  return { token, start, begin: () => start ? target.beginStart(token, start) : false };
}

describe("admission of a profile spawn under the target's rule", () => {
  const cases: [string, Record<string, unknown> | null, string, string?][] = [
    ["the default rule (runtimes all, no stored policy) only asks", null, "pending_policy"],
    ["an accept rule for all runtimes without the profile only asks", { runtimes: "all" }, "pending_policy"],
    ["an explicit runtime list naming dsh without the profile only asks", { runtimes: ["dsh"] }, "pending_policy"],
    ["a matching profiles entry follows accept", { profiles: [PROFILE] }, "requested"],
    ["a matching profiles entry follows ask", { decision: "ask", profiles: [PROFILE] }, "pending_policy"],
    ["reject refuses", { decision: "reject", profiles: [PROFILE] }, "not_started", "policy_rejected"],
    ["a runtime list without dsh refuses", { runtimes: ["codex"], profiles: [PROFILE] }, "not_started", "runtime_not_allowed"],
    ["a ceiling below approval_required refuses", { maxMode: "read_only", profiles: [PROFILE] }, "not_started", "runtime_not_allowed"],
  ];
  for (const [name, rule, state, reason] of cases) {
    test(name, () => {
      const target = coordinator(child.device, "target");
      if (rule) expect(result(policy(target, rule))).toMatchObject({ outcome: "accepted" });
      const spawn = dshSpawn("tsk_case");
      expect(result(deliver(target, spawn))).toMatchObject({ outcome: "accepted" });
      expect(target.journal.target(spawn.attempt)).toMatchObject({ state, ...(reason && { outcome: { reason } }) });
      if (reason) expect(ackOf(target, spawn.attempt)).toEqual({ task: spawn.task, attempt: spawn.attempt, state: "not_started", reason });
      if (state === "pending_policy") {
        const [card] = cards(target);
        expect(card).toMatchObject({ kind: "task_request", status: "pending", data: { profile: PROFILE, runtime: "dsh", mode: "approval_required" } });
        // A reader that knows profiles keeps the card; one that does not drops it.
        expect(() => parseTaskRequest(card!, { profiles: true })).not.toThrow();
        expect(() => parseTaskRequest(card!)).toThrow();
      }
    });
  }

  test("the machine's own default accept rule asks for a same-machine profile spawn", () => {
    const local = coordinator(child.device, "local");
    const spawn = dshSpawn("tsk_self", { parentThread: "thr_self" });
    deliver(local, spawn, child);
    expect(local.journal.target(spawn.attempt)?.state).toBe("pending_policy");
    // An ordinary spawn under the same rule is accepted at once, as before.
    const { profile: _profile, ...plain } = dshSpawn("tsk_plain", { runtime: "codex", mode: "auto_edit" });
    deliver(local, plain, child);
    expect(local.journal.target(plain.attempt)?.state).toBe("requested");
  });

  test("a profile the operator disabled refuses even with a matching entry", () => {
    const target = coordinator(child.device, "target");
    policy(target, { profiles: [PROFILE] });
    deliver(target, dshSpawn("tsk_on"));
    expect(target.journal.target("tsk_on.a1")?.state).toBe("requested");
    machine.enabled = false;
    deliver(target, dshSpawn("tsk_off"));
    expect(ackOf(target, "tsk_off.a1")).toMatchObject({ state: "not_started", reason: "runtime_not_allowed" });
  });

  test("Antigravity is admitted under agy_native_default while a non-subtask profiled runtime is refused under every rule", () => {
    const target = coordinator(child.device, "target");
    const agy = (task: string, extra: Partial<Spawn> = {}) =>
      dshSpawn(task, { runtime: "agy", profile: "agy_native_default", text: "Synthetic agy task", ...extra });
    // Under the default rule without agy_native_default, Antigravity asks (pending_policy), and bare without profile is refused.
    deliver(target, agy("tsk_agy_ask"));
    expect(target.journal.target("tsk_agy_ask.a1")?.state).toBe("pending_policy");
    const { profile: _agyProfile, ...agyBare } = agy("tsk_agy_bare");
    deliver(target, agyBare);
    expect(ackOf(target, "tsk_agy_bare.a1")).toMatchObject({ state: "not_started", reason: "runtime_not_allowed" });

    // Once policy names agy_native_default, Antigravity is auto-accepted at admission.
    expect(result(policy(target, { runtimes: ["agy"], profiles: ["agy_native_default"] }))).toMatchObject({ outcome: "accepted" });
    deliver(target, agy("tsk_agy_accept"));
    expect(target.journal.target("tsk_agy_accept.a1")?.state).toBe("requested");

    // A non-subtask profiled runtime (Cursor) stays refused at admission under every rule, with or without its profile.
    const cursor = (task: string, extra: Partial<Spawn> = {}) =>
      dshSpawn(task, { runtime: "cursor", profile: "cursor_native_default" as never, text: "Synthetic cursor task", ...extra });
    expect(result(policy(target, { runtimes: "all", profiles: [PROFILE, "agy_native_default"] }))).toMatchObject({ outcome: "accepted" });
    deliver(target, cursor("tsk_cursor_all"));
    const { profile: _cursorProfile, ...cursorBare } = cursor("tsk_cursor_bare");
    deliver(target, cursorBare);
    for (const attempt of ["tsk_cursor_all.a1", "tsk_cursor_bare.a1"]) {
      expect(ackOf(target, attempt)).toMatchObject({ state: "not_started" });
      expect(target.journal.target(attempt)?.state).not.toBe("requested");
    }
    expect(result(policy(target, { runtimes: ["cursor"] }))).toMatchObject({ outcome: "rejected" });
    expect(result(policy(target, { profiles: ["cursor_native_default"] }))).not.toMatchObject({ outcome: "accepted" });
    expect(cards(target).filter(card => card.data.runtime === "cursor")).toEqual([]);
  });

  test("a runtime cap below approval_required refuses", () => {
    const target = coordinator(child.device, "target");
    policy(target, { profiles: [PROFILE] });
    machine.cap = "approval_required";
    deliver(target, dshSpawn("tsk_wide"));
    expect(target.journal.target("tsk_wide.a1")?.state).toBe("requested");
    machine.cap = "read_only";
    deliver(target, dshSpawn("tsk_cap"));
    expect(ackOf(target, "tsk_cap.a1")).toMatchObject({ state: "not_started", reason: "runtime_not_allowed" });
  });
});

describe("policy writes", () => {
  test("policy_set takes six or seven fields; six keeps the stored profiles; every change moves the revision", () => {
    const target = coordinator(child.device, "target");
    expect(result(policy(target, { profiles: [PROFILE] }))).toEqual(expect.objectContaining({ outcome: "accepted", revision: 1 }));
    expect(target.journal.policy("default")).toEqual({ decision: "accept", maxMode: "approval_required", projects: "all",
      runtimes: "all", profiles: [PROFILE] });
    // An old client's six-field command keeps the stored list.
    expect(result(policy(target, { decision: "ask" }))).toMatchObject({ outcome: "accepted", revision: 2 });
    expect(target.journal.policy("default")).toMatchObject({ decision: "ask", profiles: [PROFILE] });
    // An empty list clears it.
    expect(result(policy(target, { profiles: [] }))).toMatchObject({ outcome: "accepted", revision: 3 });
    expect(target.journal.policy("default")).not.toHaveProperty("profiles");
    // Unknown, non-subtask, repeated or extra fields are invalid, and change nothing.
    for (const rule of [{ profiles: ["unknown"] }, { profiles: ["cursor_native_default"] }, { profiles: [PROFILE, PROFILE] },
      { profiles: "all" }, { profiles: [PROFILE], extra: true }]) {
      expect(result(policy(target, rule))).toEqual(expect.objectContaining({ outcome: "rejected", reason: "invalid" }));
    }
    expect(target.journal.policyRevision()).toBe(3);
    // The closed settings projection never shows the list.
    policy(target, { profiles: [PROFILE] });
    expect(target.machineTaskPolicy().default).not.toHaveProperty("profiles");

    // With enforcement off a seven-field policy_set is invalid, as before, and a six-field one stores no list.
    setProfileEnforcement(false);
    const off = coordinator(child.device, "off");
    expect(result(policy(off, { profiles: [PROFILE] }))).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(result(policy(off, {}))).toMatchObject({ outcome: "accepted" });
    expect(off.journal.policy("default")).not.toHaveProperty("profiles");
  });

  test("machine_task_policy_set has a closed profiles patch for the default rule and a peer", () => {
    const target = coordinator(child.device, "target");
    const body = (patch: unknown) => ({ op: "machine_task_policy_set", patch, ifRevision: target.journal.policyRevision(), expiresAt: 10 });
    const peerDevice = "dev_" + "a".repeat(26);
    expect(() => parseMachineSettingsCommand(body({ profiles: { source: "default", profiles: [PROFILE] } }))).toThrow();
    const read = (patch: unknown) => parseMachineSettingsCommand(body(patch), { profiles: true });
    const set = read({ profiles: { source: "default", profiles: [PROFILE] } });
    expect(set).toMatchObject({ patch: { profiles: { source: "default", profiles: [PROFILE] } } });
    for (const bad of [{ source: "default", profiles: ["unknown"] }, { source: "default" }, { source: "nope", profiles: [] },
      { source: "default", profiles: [PROFILE], extra: 1 }]) {
      expect(() => read({ profiles: bad })).toThrow();
    }
    if (set.op !== "machine_task_policy_set") throw new Error("unexpected command");
    target.patchMachineTaskPolicy(set.patch, set.ifRevision);
    // The default rule keeps its decision (ask by default) and gains the list.
    expect(target.journal.policy("default")).toMatchObject({ decision: "ask", profiles: [PROFILE] });
    expect(target.journal.policyRevision()).toBe(1);
    const peerPatch = read({ profiles: { source: peerDevice, profiles: [PROFILE] } });
    if (peerPatch.op !== "machine_task_policy_set") throw new Error("unexpected command");
    target.patchMachineTaskPolicy(peerPatch.patch, peerPatch.ifRevision);
    expect(target.taskPolicy(peerDevice)).toMatchObject({ revision: 2, rule: { profiles: [PROFILE] } });
    // Other patch kinds keep the list.
    target.patchMachineTaskPolicy({ default: { decision: "accept" } }, 2);
    expect(target.journal.policy("default")).toMatchObject({ decision: "accept", profiles: [PROFILE] });
    target.patchMachineTaskPolicy({ profiles: { source: "default", profiles: [] } }, 3);
    expect(target.journal.policy("default")).not.toHaveProperty("profiles");
    expect(() => target.patchMachineTaskPolicy({ profiles: { source: child.device, profiles: [] } }, 4)).toThrow();
  });
});

describe("task_decide on a profile request", () => {
  function asked(name = "target") {
    const target = coordinator(child.device, name);
    const spawn = dshSpawn("tsk_ask");
    deliver(target, spawn);
    expect(target.journal.target(spawn.attempt)?.state).toBe("pending_policy");
    return { target, spawn };
  }

  test("needs the equal profile, refuses remember, and binds the accept-once decision to the exact offer", () => {
    const { target, spawn } = asked();
    const { profile: _profile, ...noProfile } = {} as Record<string, unknown>;
    const bare = target.journal.target(spawn.attempt)!.policyOffer!.data;
    const without = target.receiveCommand(client, "cmd_without", {
      op: "task_decide", task: spawn.task, attempt: spawn.attempt, request: bare.request, spawnDigest: bare.spawnDigest, decision: "accept",
      ...noProfile,
    });
    expect(result(without)).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(result(decide(target, spawn.attempt, { profile: "agy_native_default" }))).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(result(decide(target, spawn.attempt, { remember: true }))).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(target.journal.target(spawn.attempt)?.state).toBe("pending_policy");
    expect(target.journal.policyRevision()).toBe(0);

    expect(result(decide(target, spawn.attempt, { remember: false }))).toMatchObject({ outcome: "accepted", state: "accepted" });
    const row = target.journal.target(spawn.attempt)!;
    expect(row.policyApproval).toEqual({ revision: 0, directory: "/fixture", client: client.device, profile: PROFILE,
      spawnDigest: row.spawnDigest! });
    // The decision never became policy.
    expect(target.journal.policy("default")).toBeNull();
    const { start, begin } = launch(target);
    expect(start?.id.attempt).toBe(spawn.attempt);
    expect(begin()).toBe(true);
    expect(target.journal.target(spawn.attempt)).toMatchObject({ state: "accepted", startHandoff: true });

    // A profile on a request without one is invalid too.
    policy(target, { decision: "ask" });
    const { profile: _plainProfile, ...plain } = dshSpawn("tsk_plain", { runtime: "codex", mode: "auto_edit" });
    deliver(target, plain);
    expect(result(decide(target, plain.attempt, { profile: PROFILE }))).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(result(decide(target, plain.attempt))).toMatchObject({ outcome: "accepted", state: "accepted" });
  });

  test("a decision on a stale offer cannot store authorization", () => {
    const { target, spawn } = asked();
    policy(target, { decision: "ask" }, "dev_other");
    expect(result(decide(target, spawn.attempt))).toMatchObject({ outcome: "rejected", reason: "stale_task" });
    expect(target.journal.target(spawn.attempt)!.policyApproval).toBeUndefined();
    expect(ackOf(target, spawn.attempt)).toMatchObject({ state: "not_started", reason: "policy_changed" });
    expect(cards(target).at(-1)).toMatchObject({ status: "cancelled", data: { reason: "withdrawn" } });
  });

  test("remembering an ordinary acceptance cannot grant standing profile permission", () => {
    const target = coordinator(child.device, "remember");
    policy(target, { decision: "ask", profiles: [PROFILE] });
    const { profile: _profile, ...plain } = dshSpawn("tsk_plain_remember", { runtime: "codex" });
    deliver(target, plain);
    expect(result(decide(target, plain.attempt, { remember: true }))).toMatchObject({
      outcome: "accepted", state: "accepted", rememberSkipped: true,
    });
    const spawn = dshSpawn("tsk_after_remember");
    deliver(target, spawn);
    expect(ackOf(target, spawn.attempt)).toMatchObject({ state: "pending_policy" });
  });

  test("disabling a profile withdraws its pending offer and acknowledges refusal", () => {
    const { target, spawn } = asked();
    machine.enabled = false;
    target.tick();
    expect(ackOf(target, spawn.attempt)).toMatchObject({ state: "not_started", reason: "runtime_not_allowed" });
    expect(cards(target).at(-1)).toMatchObject({ status: "cancelled", data: { reason: "withdrawn" } });
  });

  test("expired comes before every other check, and an unanswered card settles with a terminal acknowledgement", () => {
    const { target, spawn } = asked();
    clock.at = DAY + 1;
    expect(result(decide(target, spawn.attempt, { remember: true }))).toMatchObject({ outcome: "rejected", reason: "expired" });
    expect(target.journal.target(spawn.attempt)).toMatchObject({ state: "not_started", outcome: { reason: "expired" } });
    expect(ackOf(target, spawn.attempt)).toEqual({ task: spawn.task, attempt: spawn.attempt, state: "not_started", reason: "expired" });
    expect(result(decide(target, spawn.attempt, { remember: true }))).toMatchObject({ outcome: "rejected", reason: "expired" });
  });

  test("an old client cannot read or decide the request; it expires on the target's own clock", () => {
    const { target, spawn } = asked();
    const [card] = cards(target);
    expect(() => parseTaskRequest(card!)).toThrow();
    // What an old client would sign: no profile.
    const offer = card!.data;
    expect(result(target.receiveCommand(client, "cmd_old", { op: "task_decide", task: spawn.task, attempt: spawn.attempt,
      request: offer.request, spawnDigest: offer.spawnDigest, decision: "accept" }))).toMatchObject({ outcome: "rejected", reason: "invalid" });
    clock.at = DAY + 1;
    target.tick();
    expect(target.journal.target(spawn.attempt)).toMatchObject({ state: "not_started", outcome: { reason: "expired" } });
    expect(ackOf(target, spawn.attempt)).toMatchObject({ state: "not_started", reason: "expired" });
    const [expired] = cards(target);
    expect(expired).toMatchObject({ status: "cancelled", data: { reason: "expired", profile: PROFILE } });
  });
});

describe("launch checks", () => {
  test("a policy change between admission and claim ends the attempt policy_changed", () => {
    const target = coordinator(child.device, "target");
    policy(target, { profiles: [PROFILE] });
    const spawn = dshSpawn("tsk_change");
    deliver(target, spawn);
    expect(target.journal.target(spawn.attempt)?.state).toBe("requested");
    // The entry goes: the rule now only asks, so the requested attempt is offered as a card instead.
    policy(target, { profiles: [] });
    expect(launch(target).start).toBeNull();
    expect(target.journal.target(spawn.attempt)?.state).toBe("pending_policy");
  });

  test("between claim and the start handoff: revision, operator, ceiling and the deciding client", () => {
    const run = (name: string, change: (target: Subtasks) => void, reason: string, asked = false) => {
      const target = coordinator(child.device, name);
      if (!asked) policy(target, { profiles: [PROFILE] });
      const spawn = dshSpawn("tsk_" + name);
      deliver(target, spawn);
      if (asked) decide(target, spawn.attempt);
      const { start, begin } = launch(target);
      expect(start?.id.attempt).toBe(spawn.attempt);
      change(target);
      expect(begin()).toBe(false);
      expect(target.journal.target(spawn.attempt)).toMatchObject({ state: "not_started", outcome: { reason } });
      expect(ackOf(target, spawn.attempt)).toMatchObject({ state: "not_started", reason });
    };
    run("revision", target => policy(target, { decision: "accept", profiles: [PROFILE] }, "dev_other"), "policy_changed");
    run("operator", () => { machine.enabled = false; }, "runtime_not_allowed");
    machine.enabled = true;
    run("ceiling", () => { machine.cap = "read_only"; }, "runtime_not_allowed");
    machine.cap = undefined;
    run("revoked", () => { machine.clients.delete(client.device); }, "policy_rejected", true);
  });

  test("an accepted attempt without a decision naming its exact spawn and profile never launches", () => {
    const target = coordinator(child.device, "target");
    const spawn = dshSpawn("tsk_forged");
    deliver(target, spawn);
    decide(target, spawn.attempt);
    const row = target.journal.target(spawn.attempt)!;
    // An approval recorded without the profile (as an ordinary decision would be) does not cover a profile attempt.
    const { profile: _profile, spawnDigest: _digest, ...ordinary } = row.policyApproval!;
    target.journal.putTarget({ ...row, policyApproval: ordinary });
    expect(launch(target).start).toBeNull();
    expect(ackOf(target, spawn.attempt)).toMatchObject({ state: "not_started", reason: "policy_changed" });
  });

  test("once the handoff began, no profile rule declares the attempt not_started; cancel alone does not either", () => {
    const target = coordinator(child.device, "target");
    policy(target, { profiles: [PROFILE] });
    const spawn = dshSpawn("tsk_handoff");
    deliver(target, spawn);
    const { token, start, begin } = launch(target);
    expect(begin()).toBe(true);
    // Every permission goes away while the launch is unconfirmed.
    policy(target, { decision: "reject", profiles: [] });
    machine.enabled = false;
    target.tick();
    expect(target.claimStart(token)).toBeNull();
    expect(target.journal.target(spawn.attempt)).toMatchObject({ state: "accepted", startHandoff: true });
    expect(acks(target).filter(ack => ack.attempt === spawn.attempt && ack.state === "not_started")).toEqual([]);
    target.receiveCommand(parent, "cmd_cancel", { op: "task_cancel", task: spawn.task, attempt: spawn.attempt, reason: "cancelled" });
    expect(target.journal.target(spawn.attempt)).toMatchObject({ state: "accepted", startHandoff: true });
    expect(target.journal.target(spawn.attempt)!.cancellingAt).toBeDefined();
    // Only the host's proof that nothing launched settles it, as cancelled.
    expect(target.confirmStartNotLaunched(start!)).toBe(true);
    expect(ackOf(target, spawn.attempt)).toMatchObject({ state: "cancelled" });
  });

  test("a refusal at launch releases the parent's slot, wakes its dependents and delivers the result", () => {
    const source = coordinator(parent.device, "source", { maxActiveChildren: 1 });
    const target = coordinator(child.device, "target");
    policy(target, { profiles: [PROFILE] });
    const { notAfter: _n, ...input } = dshSpawn("tsk_root");
    const plan = { runtimeGen: "gen", deliveryRun: "run_parent", dependencies: [] as string[], includeResults: false,
      callerMode: "full_access" as const };
    source.spawn(input, "cmd_root", plan, { client: client.device, digest: profileSpawnDigest(input) });
    const { profile: _p, ...next } = dshSpawn("tsk_next", { runtime: "codex", mode: "auto_edit" });
    const { notAfter: _x, ...nextInput } = next;
    source.spawn(nextInput, "cmd_next", { ...plan, dependencies: ["tsk_root"] });
    const sent = effects(source, "spawn").find(effect => effect.spawn.attempt === input.attempt)!.spawn;
    deliver(target, sent);
    const { start, begin } = launch(target);
    expect(start?.id.attempt).toBe(input.attempt);
    machine.enabled = false;
    expect(begin()).toBe(false);
    for (const { id, effect } of target.journal.effects(500)) {
      if (effect.kind !== "ack") continue;
      source.observeAck(child, effect.ack);
      target.journal.finishEffect(id);
    }
    expect(source.parent("tsk_root")).toMatchObject({ state: "not_started", outcome: { reason: "runtime_not_allowed" } });
    expect(source.parent("tsk_next")).toMatchObject({ state: "blocked_failed", blockedBy: ["tsk_root"] });
    expect(effects(source, "result").map(effect => effect.id.attempt)).toEqual([input.attempt]);
    expect(source.canAdmitBatch("thr_parent", 1)).toBe(true);
  });
});

test("taskProfilePolicy publishes each rule's profiles beside the closed settings projection, which never carries them", () => {
  const target = coordinator(child.device, "published");
  expect(target.taskProfilePolicy()).toEqual({ revision: 0, default: [], peers: [] });
  policy(target, { profiles: [PROFILE] });
  policy(target, { decision: "ask", runtimes: ["dsh"] }, parent.device);
  policy(target, { decision: "ask", profiles: [PROFILE] }, "dev_another");
  const published = target.taskProfilePolicy()!;
  expect(published).toEqual({ revision: 3, default: [PROFILE],
    peers: [{ source: "dev_another", profiles: [PROFILE] }, { source: parent.device, profiles: [] }] });
  expect(readTaskProfilePolicy(published)).toEqual(published);
  const settings = target.machineTaskPolicy();
  expect(settings.default).toEqual({ decision: "accept", maxMode: "approval_required", projects: "all", runtimes: "all" });
  expect(JSON.stringify(settings)).not.toContain("profiles");
  // A writer that does not enforce profiles publishes none.
  setProfileEnforcement(false);
  expect(coordinator(child.device, "dormant").taskProfilePolicy()).toBeUndefined();
});

test("a task spawn cannot attach a thread to an existing worktree", () => {
  const target = coordinator(child.device, "attach");
  const send = (patch: Record<string, unknown>) => result(target.receiveCommand(parent, crypto.randomUUID(),
    { op: "task_spawn", ...wireSpawn(dshSpawn("tsk_attach")), ...patch }));
  for (const patch of [{ workspace: "attach", worktree: "thr_owner" }, { workspace: "attach" }, { worktree: "thr_owner" }]) {
    expect(send(patch)).toMatchObject({ outcome: "rejected", reason: "invalid" });
  }
  expect(target.journal.target("tsk_attach.a1")).toBeFalsy();
  expect(send({})).not.toMatchObject({ reason: "invalid" });
});
