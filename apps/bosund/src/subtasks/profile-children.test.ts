// Profile subtasks on the journal: the wire form, the source authorization at the sealing boundary, the approval
// deadline, the version-8 fence and the one-time handling of child state written before profiles were enforced.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64u, commandDigest } from "@bosun/protocol";
import { NATIVE_PROFILE_SCHEMA_VERSION, SqliteEventLog, USER_RETRY_SCHEMA_VERSION } from "../eventlog.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../profiles.ts";
import { childRuntimeMatches, receivedSpawn, wireSpawn } from "./profile-children.ts";
import {
  profileSpawnDigest, SubtaskJournal, Subtasks, type Effect, type ParentAttempt, type Spawn, type TaskAck, type VerifiedSender,
} from "./index.ts";

const parent = { role: "machine", device: "dev_parent" } as const;
const child = { role: "machine", device: "dev_child" } as const;
const client = { role: "client", device: "dev_client" } as const;
const DAY = 24 * 60 * 60 * 1_000;

const clock = { at: 1 };
const policyContext = {
  activeMachine: () => true,
  activeClient: () => true,
  projectDirectory: (project: string) => project === "prj_test" ? "/fixture" : undefined,
  supportedRuntime: (runtime: string) => runtime === "codex" || runtime === "dsh",
  profileEnabled: () => true,
};

let dir: string;
let open: Database[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-profile-children-"));
  clock.at = 1;
  setProfileEnforcement(true);
});
afterEach(() => {
  for (const db of open) db.close();
  open = [];
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
  rmSync(dir, { recursive: true, force: true });
});

function database(name: string): Database {
  const { db } = new SqliteEventLog(join(dir, name + ".db"));
  open.push(db);
  return db;
}

const version = (db: Database) => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
const fences = (db: Database) => db.query<{ kind: string; key: string }, []>("SELECT kind, key FROM native_profile_fence ORDER BY kind, key").all();

function coordinator(device: string, db: Database, options: ConstructorParameters<typeof Subtasks>[5] = {}) {
  return new Subtasks(device, new SubtaskJournal(db), () => clock.at, policyContext, undefined, options);
}

function dshSpawn(task = "tsk_dsh", n = 1, extra: Partial<Spawn> = {}): Omit<Spawn, "notAfter"> {
  return {
    task, attempt: `${task}.a${n}`, parentThread: "thr_parent", parentRun: "run_parent", target: child.device,
    runtime: "dsh", project: "prj_test", mode: "approval_required", text: "Synthetic DSH task", refs: [], attachments: [],
    childKey: { thread: `thr_${task}_${n}`, nonce: b64u(new Uint8Array(16).fill(n)), key: "k1", secret: b64u(new Uint8Array(32).fill(n)) },
    orchestrationVersion: 1, profile: "dsh_native_default", ...extra,
  };
}

/** A codex spawn without a profile. */
function codexSpawn(task: string): Omit<Spawn, "notAfter"> {
  const { profile: _profile, ...spawn } = dshSpawn(task, 1, { runtime: "codex", mode: "auto_edit" });
  return spawn;
}

const plan = { runtimeGen: "gen_1", deliveryRun: "run_parent", dependencies: [] as string[], includeResults: false, callerMode: "full_access" as const };
const consent = (spawn: Omit<Spawn, "notAfter">) => ({ client: client.device, digest: profileSpawnDigest(spawn) });

function effects<T extends Effect["kind"]>(subtasks: Subtasks, kind: T): Extract<Effect, { kind: T }>[] {
  return subtasks.journal.effects(500).map(({ effect }) => effect)
    .filter((effect): effect is Extract<Effect, { kind: T }> => effect.kind === kind);
}

function deliver(target: Subtasks, body: object, sender: VerifiedSender = parent) {
  return target.receiveCommand(sender, crypto.randomUUID(), { op: "task_spawn", ...body });
}

function acks(target: Subtasks): TaskAck[] {
  return effects(target, "ack").map(effect => effect.ack);
}

/** Drive a sent attempt through the target's acknowledgements to `done`. */
function finish(source: Subtasks, spawn: { task: string; attempt: string }, result = "done"): void {
  for (const state of ["accepted", "running"] as const) {
    expect(source.observeAck(child, { task: spawn.task, attempt: spawn.attempt, state, ...(state === "running" && { run: "run_child" }) })).toBe(true);
  }
  expect(source.observeAck(child, { task: spawn.task, attempt: spawn.attempt, state: "done", result })).toBe(true);
}

function relayAcks(target: Subtasks, source: Subtasks): void {
  for (const { id, effect } of target.journal.effects(500)) {
    if (effect.kind !== "ack") continue;
    source.observeAck(child, effect.ack);
    target.journal.finishEffect(id);
  }
}

test("a profile spawn goes on the wire as orchestration version 2 and comes back as version 1 with its profile", () => {
  const spawn = { ...dshSpawn(), notAfter: 10 };
  const wire = wireSpawn(spawn);
  expect(wire).toEqual({ ...spawn, orchestrationVersion: 2 });
  expect(receivedSpawn(wire as Spawn)).toEqual({ spawn });
  const { profile: _profile, ...plain } = spawn;
  expect(wireSpawn(plain)).toBe(plain);
  expect(receivedSpawn(plain)).toEqual({ spawn: plain });
  expect(() => wireSpawn({ ...spawn, orchestrationVersion: undefined } as unknown as Spawn)).toThrow();
  expect(receivedSpawn({ ...plain, orchestrationVersion: 2 } as unknown as Spawn)).toEqual({ reason: "invalid_schema" });
  expect(receivedSpawn({ ...spawn, orchestrationVersion: 1 })).toEqual({ reason: "invalid_schema" });
  expect(receivedSpawn({ ...wire, profile: "agy_native_default" } as unknown as Spawn)).toEqual({ reason: "invalid_schema" });
  expect(receivedSpawn({ ...wire, runtime: "codex" } as unknown as Spawn)).toEqual({ reason: "invalid_schema" });
  expect(receivedSpawn({ ...wire, profile: "unknown" } as unknown as Spawn)).toEqual({ reason: "invalid_schema" });
});

test("a profile-aware target admits version 2 only with a child profile of the spawn's runtime and acks every refusal", () => {
  const target = coordinator(child.device, database("target"));
  target.receiveCommand(client, "policy", { op: "policy_set", source: "default", decision: "accept", maxMode: "approval_required",
    projects: "all", runtimes: "all", profiles: ["dsh_native_default"], ifRevision: 0 });
  const spawn = { ...dshSpawn("tsk_ok"), notAfter: DAY };
  expect(deliver(target, wireSpawn(spawn))).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "queued" } });
  const row = target.journal.target(spawn.attempt)!;
  expect(row).toMatchObject({ state: "requested", orchestrationVersion: 1, profile: "dsh_native_default",
    spawn: { orchestrationVersion: 1, profile: "dsh_native_default" } });
  // A replay compares the body exactly as signed.
  expect(row.spawnDigest).toBe(commandDigest({ op: "task_spawn", ...wireSpawn(spawn) }));
  expect(deliver(target, wireSpawn(spawn))).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "queued" } });
  expect(deliver(target, spawn)).toMatchObject({ kind: "final", result: { outcome: "rejected", reason: "stale_task" } });
  expect(target.journal.target(spawn.attempt)).toEqual(row);

  const refused = (task: string, body: Record<string, unknown>) => {
    expect(deliver(target, body)).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "applied" } });
    expect(acks(target).find(ack => ack.task === task)).toEqual({ task, attempt: `${task}.a1`, state: "not_started", reason: "invalid_schema" });
    expect(target.journal.target(`${task}.a1`)).toMatchObject({ state: "not_started", orchestrationVersion: 1 });
    expect(target.journal.target(`${task}.a1`)!.profile).toBeUndefined();
  };
  const { profile: _profile, ...bare } = { ...dshSpawn("tsk_bare"), notAfter: DAY };
  refused("tsk_bare", { ...bare, orchestrationVersion: 2 });
  refused("tsk_v1", { ...dshSpawn("tsk_v1"), notAfter: DAY });
  refused("tsk_agy", { ...wireSpawn({ ...dshSpawn("tsk_agy"), notAfter: DAY }), profile: "agy_native_default" });
  refused("tsk_cross", { ...wireSpawn({ ...dshSpawn("tsk_cross", 1, { runtime: "codex" }), notAfter: DAY }) });

  // A version-1 spawn of a runtime that runs only under a profile is not admitted, and neither is one whose runtime the
  // machine's rule does not list.
  const { profile: _p, ...legacy } = { ...dshSpawn("tsk_legacy"), notAfter: DAY };
  deliver(target, legacy);
  expect(acks(target).find(ack => ack.task === "tsk_legacy")).toMatchObject({ state: "not_started", reason: "runtime_not_allowed" });
  target.receiveCommand(client, "policy-2", { op: "policy_set", source: "default", decision: "accept", maxMode: "approval_required",
    projects: "all", runtimes: ["codex"], profiles: ["dsh_native_default"], ifRevision: 1 });
  deliver(target, wireSpawn({ ...dshSpawn("tsk_closed"), notAfter: DAY }));
  expect(acks(target).find(ack => ack.task === "tsk_closed")).toMatchObject({ state: "not_started", reason: "runtime_not_allowed" });
});

test("a dormant target leaves a version-1 profile field as opaque wire data", () => {
  setProfileEnforcement(false);
  const target = coordinator(child.device, database("dormant-target"));
  target.receiveCommand(client, "policy", { op: "policy_set", source: "default", decision: "accept", maxMode: "approval_required",
    projects: "all", runtimes: "all", ifRevision: 0 });
  const spawn = { ...dshSpawn(), notAfter: DAY };
  expect(deliver(target, spawn)).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "queued" } });
  const row = target.journal.target(spawn.attempt)!;
  expect(row.spawn).toMatchObject({ profile: spawn.profile });
  expect(row.profile).toBeUndefined();
  expect(deliver(target, spawn)).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "queued" } });
});

test("a target that knows only version 1 acks a version-2 spawn not_started, and the parent settles it and its dependents", () => {
  setProfileEnforcement(false);
  const old = coordinator(child.device, database("old-target"));
  setProfileEnforcement(true);
  const source = coordinator(parent.device, database("source"));
  const spawn = dshSpawn();
  source.spawn(spawn, "cmd_profile", plan, consent(spawn));
  const dependent = codexSpawn("tsk_next");
  source.spawn(dependent, "cmd_next", { ...plan, dependencies: [spawn.task] });
  expect(source.parent("tsk_next")?.state).toBe("blocked");
  const sent = effects(source, "spawn").find(effect => effect.spawn.attempt === spawn.attempt)!.spawn;
  // The old target's process keeps its switch: its store was opened, and is guarded, as a build without profiles.
  setProfileEnforcement(false);
  expect(deliver(old, wireSpawn(sent))).toMatchObject({ kind: "final", result: { outcome: "accepted", disposition: "applied" } });
  setProfileEnforcement(true);
  expect(acks(old)).toEqual([{ task: spawn.task, attempt: spawn.attempt, state: "not_started", reason: "invalid_schema" }]);
  relayAcks(old, source);
  expect(source.parent(spawn.task)).toMatchObject({ state: "not_started", proof: "target_ack", outcome: { reason: "invalid_schema" } });
  expect(source.parent("tsk_next")).toMatchObject({ state: "blocked_failed", blockedBy: [spawn.task] });
  expect(effects(source, "result").map(effect => effect.id.attempt)).toEqual([spawn.attempt]);
});

test("a profile spawn is sealed only with a source authorization for its exact attempt, profile and spawn", () => {
  const db = database("seal");
  const source = coordinator(parent.device, db);
  const spawn = dshSpawn();
  expect(() => source.spawn(spawn, "cmd_1", plan)).toThrow("source consent");
  expect(source.parent(spawn.task)).toBeNull();
  expect(effects(source, "spawn")).toEqual([]);

  // A record for another spawn of the same attempt does not seal this one.
  source.journal.putProfileAuthorization({ attempt: spawn.attempt, task: spawn.task, profile: "dsh_native_default",
    digest: profileSpawnDigest({ ...spawn, text: "Another task" }), source: "approval", client: client.device, at: 1 });
  expect(() => source.spawn(spawn, "cmd_1", plan)).toThrow("source consent");
  expect(() => source.spawn(spawn, "cmd_1", plan, { client: client.device, digest: profileSpawnDigest({ ...spawn, mode: "read_only" }) }))
    .toThrow("different spawn");
  expect(effects(source, "spawn")).toEqual([]);

  // A profile on a spawn that is not orchestration version 1 in approval_required is never created.
  expect(() => source.spawn({ ...spawn, mode: "auto_edit" }, "cmd_1", plan, consent({ ...spawn, mode: "auto_edit" }))).toThrow("profile spawn");
  expect(() => source.spawn({ ...spawn, runtime: "codex" }, "cmd_1", plan, consent({ ...spawn, runtime: "codex" }))).toThrow("profile spawn");

  const row = source.spawn(spawn, "cmd_1", plan, consent(spawn));
  expect(row).toMatchObject({ state: "requested", profile: "dsh_native_default", orchestrationVersion: 1 });
  expect(effects(source, "spawn")).toHaveLength(1);
  expect(source.journal.profileAuthorization(spawn.attempt)).toMatchObject({ profile: "dsh_native_default", source: "approval",
    client: client.device, digest: profileSpawnDigest(spawn) });
  // Settlement ends the consent with the attempt.
  source.observeAck(child, { task: spawn.task, attempt: spawn.attempt, state: "not_started", reason: "expired" });
  expect(source.journal.profileAuthorization(spawn.attempt)).toBeNull();
});

test("a change to the staged intent invalidates its authorization, and a staged attempt is never sent without one", () => {
  const db = database("intent");
  const source = coordinator(parent.device, db);
  const first = codexSpawn("tsk_first");
  source.spawn(first, "cmd_first", plan);
  const spawn = dshSpawn();
  source.spawn(spawn, "cmd_dsh", { ...plan, dependencies: [first.task] });
  finish(source, first, "first done");
  const staged = source.parent(spawn.task)!;
  expect(staged).toMatchObject({ state: "blocked", staged: { spawn: { profile: "dsh_native_default" } } });
  expect(() => source.dispatchStaged(spawn.attempt, staged.staged!.digest)).toThrow("source consent");
  expect(source.parent(spawn.task)!.state).toBe("blocked");

  source.authorizeProfile(staged.staged!.spawn, consent(staged.staged!.spawn));
  expect(source.hasProfileConsent(source.parent(spawn.task)!)).toBe(true);
  // A new generation narrows the staged mode: the consent no longer names this spawn and is removed.
  const bound = source.bindStaged(spawn.attempt, staged.staged!.digest, "gen_2", "run_parent", "read_only");
  expect(bound?.spawn.mode).toBe("read_only");
  expect(source.journal.profileAuthorization(spawn.attempt)).toBeNull();
  expect(() => source.dispatchStaged(spawn.attempt, bound!.digest)).toThrow("source consent");
  expect(source.parent(spawn.task)!.state).toBe("blocked");
  expect(effects(source, "spawn").map(effect => effect.spawn.attempt)).toEqual([first.attempt]);
});

test.each([false, true])("the fixed approval deadline settles the attempt with prior consent %s", alreadyConsented => {
  const db = database("deadline");
  let source = coordinator(parent.device, db, { maxActiveChildren: 1 });
  const first = codexSpawn("tsk_first");
  source.spawn(first, "cmd_first", plan);
  const spawn = dshSpawn();
  source.spawn(spawn, "cmd_dsh", { ...plan, dependencies: [first.task] });
  const after = codexSpawn("tsk_after");
  source.spawn(after, "cmd_after", { ...plan, dependencies: [spawn.task] });
  expect(source.parent(spawn.task)!.approvalDeadline).toBeUndefined();
  clock.at = 100;
  finish(source, first, "first done");
  const deadline = source.parent(spawn.task)!.approvalDeadline!;
  expect(deadline).toBe(100 + DAY);
  expect(fences(db)).toEqual([{ kind: "parent", key: spawn.attempt }]);
  expect(version(db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);

  // Restaging (a new generation binds the staged spawn) keeps the same deadline, and so does a restart.
  clock.at = 200;
  const staged = source.parent(spawn.task)!.staged!;
  source.bindStaged(spawn.attempt, staged.digest, "gen_2", "run_parent", "approval_required");
  source.tick();
  expect(source.parent(spawn.task)!.approvalDeadline).toBe(deadline);
  source = coordinator(parent.device, db, { maxActiveChildren: 1 });
  source.tick();
  expect(source.parent(spawn.task)).toMatchObject({ state: "blocked", approvalDeadline: deadline });

  const expired = source.parent(spawn.task)!.staged!;
  if (alreadyConsented) source.authorizeProfile(expired.spawn, consent(expired.spawn));
  clock.at = deadline;
  expect(source.dispatchStaged(spawn.attempt, expired.digest, consent(expired.spawn))).toBe(false);
  source.tick();
  const ended = source.parent(spawn.task)!;
  expect(ended).toMatchObject({ state: "not_started", proof: "unsent", outcome: { state: "not_started", reason: "expired" } });
  expect(ended.approvalDeadline).toBeUndefined();
  expect(ended.staged).toBeUndefined();
  expect(source.parent("tsk_after")).toMatchObject({ state: "blocked_failed", blockedBy: [spawn.task] });
  expect(effects(source, "result").map(effect => effect.id.attempt)).toContain(spawn.attempt);
  // Nothing of it is left holding the queue, a slot or the fence.
  expect(fences(db)).toEqual([]);
  expect(version(db)).toBe(1);
  expect(source.canAdmitBatch("thr_parent", 1)).toBe(true);
  expect(effects(source, "spawn").map(effect => effect.spawn.attempt)).toEqual([first.attempt]);
});

test("an automatic retry of a profile attempt waits for a new consent instead of reusing the old one", () => {
  const db = database("automatic");
  const source = new Subtasks(parent.device, new SubtaskJournal(db), () => clock.at, policyContext, undefined, { account: "acct_test" });
  const spawn = dshSpawn();
  source.spawn(spawn, "cmd_1", plan, consent(spawn));
  source.observeAck(child, { task: spawn.task, attempt: spawn.attempt, state: "not_started", reason: "runtime_unavailable",
    startFailure: "native_start_refused" });
  const retry = source.parent(spawn.task)!;
  expect(retry).toMatchObject({ attempt: `${spawn.task}.a2`, automaticRetry: true, state: "blocked", profile: "dsh_native_default",
    staged: { spawn: { profile: "dsh_native_default", mode: "approval_required" } } });
  expect(retry.approvalDeadline).toBe(clock.at + DAY);
  expect(source.journal.profileAuthorization(retry.attempt)).toBeNull();
  source.advanceAutomaticRetries();
  expect(source.parent(spawn.task)!.state).toBe("blocked");
  expect(fences(db)).toEqual([{ kind: "parent", key: retry.attempt }]);
});

test("every parent and target fence transition raises and lowers version 8 in the same transaction", () => {
  const db = database("fence");
  const source = coordinator(parent.device, db, { maxActiveChildren: 1 });
  const busy = codexSpawn("tsk_busy");
  source.spawn(busy, "cmd_busy", plan);
  const queued = dshSpawn("tsk_queued");
  source.spawn(queued, "cmd_queued", plan, consent(queued));
  expect(source.parent(queued.task)!.state).toBe("queued");
  expect(fences(db)).toEqual([{ kind: "parent", key: queued.attempt }]);
  expect(version(db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  // A failed write leaves the fence and version as they were.
  expect(() => source.journal.atomic(() => {
    source.cancel(queued.task, "cancelled");
    expect(fences(db)).toEqual([]);
    throw new Error("roll back");
  })).toThrow("roll back");
  expect(fences(db)).toEqual([{ kind: "parent", key: queued.attempt }]);
  expect(version(db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  // Sending commits the version-2 outbox entry: the parent fence goes in the same transaction.
  finish(source, busy, "done");
  source.advanceQueue();
  expect(source.parent(queued.task)!.state).toBe("requested");
  expect(fences(db)).toEqual([]);
  expect(version(db)).toBe(1);

  // A cancelled unsent attempt releases it too.
  const second = dshSpawn("tsk_second");
  const third = codexSpawn("tsk_third");
  source.spawn(third, "cmd_third", plan);
  source.spawn(second, "cmd_second", { ...plan, dependencies: [third.task] });
  expect(fences(db)).toEqual([{ kind: "parent", key: second.attempt }]);
  source.cancel(second.task, "cancelled");
  expect(fences(db)).toEqual([]);

  // On the target: raised while unlaunched, kept while pending a decision or accepted, lowered by the handoff.
  const tdb = database("target-fence");
  const target = coordinator(child.device, tdb);
  target.receiveCommand(client, "policy", { op: "policy_set", source: "default", decision: "accept", maxMode: "approval_required",
    projects: "all", runtimes: "all", profiles: ["dsh_native_default"], ifRevision: 0 });
  const sent = { ...dshSpawn("tsk_target"), notAfter: DAY };
  const token = target.connect();
  deliver(target, wireSpawn(sent));
  expect(fences(tdb)).toEqual([{ kind: "target", key: sent.attempt }]);
  expect(version(tdb)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  target.mailboxEnd(token);
  const start = target.claimStart(token)!;
  expect(target.journal.target(sent.attempt)).toMatchObject({ state: "accepted", startHandoff: false });
  expect(fences(tdb)).toEqual([{ kind: "target", key: sent.attempt }]);
  expect(target.beginStart(token, start)).toBe(true);
  expect(fences(tdb)).toEqual([]);
  expect(version(tdb)).toBe(1);
  // Settlement before any handoff lowers it as well.
  const other = { ...dshSpawn("tsk_target_2"), notAfter: DAY };
  deliver(target, wireSpawn(other));
  expect(fences(tdb)).toEqual([{ kind: "target", key: other.attempt }]);
  target.receiveCommand(parent, "cancel", { op: "task_cancel", task: other.task, attempt: other.attempt, reason: "cancelled" });
  expect(target.journal.target(other.attempt)?.state).toBe("cancelled");
  expect(fences(tdb)).toEqual([]);
});

test("version 8 takes precedence over a queued user retry, lowers to 7 when only the retry remains, and survives restart", () => {
  const path = join(dir, "restart.db");
  let log = new SqliteEventLog(path);
  let journal = new SubtaskJournal(log.db);
  const retry: ParentAttempt = {
    task: "tsk_retry", attempt: "tsk_retry.a2", parentThread: "thr_parent", parentRun: "run_parent", target: child.device,
    childThread: "thr_child", spawnCommand: "cmd_1", state: "queued", since: 1, requestedAt: 1, current: true,
    orchestrationVersion: 1, userRetry: { from: "tsk_retry.a1" },
  };
  const { userRetry: _retry, ...rest } = retry;
  const profiled: ParentAttempt = { ...rest, task: "tsk_profile", attempt: "tsk_profile.a1", profile: "dsh_native_default", state: "blocked" };
  journal.putParent(retry);
  expect(version(log.db)).toBe(USER_RETRY_SCHEMA_VERSION);
  journal.putParent(profiled);
  expect(version(log.db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  log.close();
  log = new SqliteEventLog(path);
  journal = new SubtaskJournal(log.db);
  expect(version(log.db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  // A build whose maximum is 7 refuses the database while version 8 is set.
  log.close();
  setProfileEnforcement(false);
  expect(() => new SqliteEventLog(path)).toThrow("state.db schema 8 is newer than this bosun (7)");
  setProfileEnforcement(true);
  log = new SqliteEventLog(path);
  journal = new SubtaskJournal(log.db);
  journal.putParent({ ...profiled, state: "requested" });
  expect(version(log.db)).toBe(USER_RETRY_SCHEMA_VERSION);
  journal.putParent({ ...retry, state: "requested" });
  expect(version(log.db)).toBe(1);
  log.close();
  setProfileEnforcement(false);
  new SqliteEventLog(path).close();
});

test("an orphan fence row or authorization is removed at startup", () => {
  const db = database("orphans");
  new SubtaskJournal(db);
  db.run("INSERT INTO native_profile_fence VALUES ('parent', 'tsk_gone.a1'), ('target', 'tsk_gone.a1'), ('operator', 'dsh_native_default')");
  db.run("INSERT INTO subtask_profile_authorization VALUES ('tsk_gone.a1', 'tsk_gone', 'dsh_native_default', 'digest', 'approval', 'dev_client', 1)");
  new SubtaskJournal(db);
  expect(fences(db)).toEqual([{ kind: "operator", key: "dsh_native_default" }]);
  expect(db.query("SELECT 1 FROM subtask_profile_authorization").get()).toBeNull();
  expect(version(db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
});

test("pre-profile child state is settled or restaged once, user retries first, and a restart changes nothing", () => {
  const path = join(dir, "migration.db");
  setProfileEnforcement(false);
  let log = new SqliteEventLog(path);
  let source = new Subtasks(parent.device, new SubtaskJournal(log.db), () => clock.at, policyContext, undefined, { maxActiveChildren: 1 });
  const legacy = (task: string, extra: Partial<Spawn> = {}) => {
    const spawn = dshSpawn(task, 1, { mode: "auto_edit", ...extra });
    delete spawn.profile;
    return spawn;
  };
  // A running codex child holds the only slot, so the DSH attempts below stay unsent.
  const busy = legacy("tsk_busy", { runtime: "codex" });
  source.spawn(busy, "cmd_busy", plan);
  const queued = legacy("tsk_queued");
  source.spawn(queued, "cmd_queued", plan);
  const dependent = legacy("tsk_dependent");
  source.spawn(dependent, "cmd_dependent", { ...plan, dependencies: [busy.task] });
  const readOnly = legacy("tsk_read_only", { mode: "read_only" });
  source.spawn(readOnly, "cmd_read_only", { ...plan, dependencies: [busy.task] });
  const bare = legacy("tsk_bare");
  source.spawn(bare, "cmd_bare");
  // A signed version-1 retry of an ended DSH attempt waits in the queue with its retry spent.
  const retry: ParentAttempt = {
    task: "tsk_retry", attempt: "tsk_retry.a2", parentThread: "thr_parent", parentRun: "run_parent", target: child.device,
    childThread: "thr_retry_2", spawnCommand: "cmd_retry", state: "queued", since: 1, requestedAt: 1, current: true,
    orchestrationVersion: 1, userRetry: { from: "tsk_retry.a1" }, queueApproved: true, queueSequence: 99,
    queue: { reason: "fan_out", position: 4, limit: 1 },
  };
  source.journal.atomic(() => {
    source.journal.putParent(retry);
    source.journal.putUserRetry({ attempt: retry.attempt, task: retry.task, from: "tsk_retry.a1", command: "cmd_retry",
      ceiling: "approval_required", action: "A".repeat(43), modelSource: "sent", spawn: { ...legacy("tsk_retry"), attempt: "tsk_retry.a2", notAfter: DAY },
      digest: "digest", sender: client.device, signedId: "signed", at: 1 });
    source.journal.spendUserRetry(retry.task, 3);
  });
  // On the target side of the same machine: a DSH request waiting for a decision.
  const target = new Subtasks(child.device, new SubtaskJournal(log.db), () => clock.at, policyContext);
  target.receiveCommand(client, "policy", { op: "policy_set", source: "default", decision: "ask", maxMode: "approval_required",
    projects: "all", runtimes: "all", ifRevision: 0 });
  deliver(target, { ...legacy("tsk_incoming", { mode: "approval_required" }), notAfter: DAY });
  expect(target.journal.target("tsk_incoming.a1")?.state).toBe("pending_policy");
  expect(source.parent(queued.task)?.state).toBe("queued");
  expect(source.parent(dependent.task)?.state).toBe("blocked");
  log.close();

  setProfileEnforcement(true);
  clock.at = 50;
  log = new SqliteEventLog(path);
  source = new Subtasks(parent.device, new SubtaskJournal(log.db), () => clock.at, policyContext, undefined, { maxActiveChildren: 1 });
  const effectCount = source.journal.effects(500).length;
  source.migrateProfileChildren();
  // 1. The queued version-1 retry ends here and keeps its spent retry.
  expect(source.parent(retry.task)).toMatchObject({ state: "not_started", proof: "unsent", outcome: { reason: "unsupported_target" } });
  expect(source.journal.userRetriesUsed(retry.task)).toBe(1);
  // 2. Unsent attempts wait for a new consent as profile attempts, without their queue place.
  const restaged = source.parent(queued.task)!;
  expect(restaged).toMatchObject({ state: "blocked", profile: "dsh_native_default", effectiveMode: "approval_required",
    pendingSpawn: { profile: "dsh_native_default", mode: "approval_required", orchestrationVersion: 1 },
    delegation: { input: { profile: "dsh_native_default", mode: "approval_required" } },
    staged: { spawn: { profile: "dsh_native_default", mode: "approval_required" } }, approvalDeadline: 50 + DAY });
  expect(restaged.queueApproved).toBeUndefined();
  expect(restaged.queue).toBeUndefined();
  expect(restaged.queueSequence).toBeUndefined();
  expect(source.parent(dependent.task)).toMatchObject({ state: "blocked", profile: "dsh_native_default",
    pendingSpawn: { profile: "dsh_native_default" } });
  // Attempts that cannot run under the profile are settled instead.
  expect(source.parent(readOnly.task)).toMatchObject({ state: "not_started", outcome: { reason: "unsupported_target" } });
  expect(source.parent(bare.task)).toMatchObject({ state: "not_started", outcome: { reason: "unsupported_target" } });
  expect(source.parent(busy.task)).toMatchObject({ state: "requested" });
  // 3. The pending card is withdrawn and its terminal acknowledgement written with it.
  const incoming = source.journal.target("tsk_incoming.a1")!;
  expect(incoming).toMatchObject({ state: "not_started", outcome: { reason: "runtime_not_allowed" } });
  const card = source.journal.nextCard();
  const cards: unknown[] = [];
  for (let next = card; next; next = source.journal.nextCard()) { cards.push(next.card); source.journal.finishCard(next.id); }
  expect(cards.at(-1)).toMatchObject({ status: "cancelled", data: { attempt: "tsk_incoming.a1", reason: "withdrawn" } });
  const newEffects = source.journal.effects(500).slice(effectCount).map(({ effect }) => effect);
  expect(newEffects.filter(effect => effect.kind === "ack")).toEqual([{ kind: "ack", to: parent.device,
    ack: { task: "tsk_incoming", attempt: "tsk_incoming.a1", state: "not_started", reason: "runtime_not_allowed" } }]);
  expect(newEffects.filter(effect => effect.kind === "result").map(effect => (effect as { id: { task: string } }).id.task).sort())
    .toEqual([bare.task, readOnly.task, retry.task].sort());
  expect(fences(log.db)).toEqual([{ kind: "parent", key: dependent.attempt }, { kind: "parent", key: queued.attempt }]);
  expect(version(log.db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);

  // Restart: the marker keeps everything as it is.
  const snapshot = JSON.stringify(source.journal.parents());
  log.close();
  clock.at = 60;
  log = new SqliteEventLog(path);
  source = new Subtasks(parent.device, new SubtaskJournal(log.db), () => clock.at, policyContext, undefined, { maxActiveChildren: 1 });
  const before = source.journal.effects(500).length;
  source.migrateProfileChildren();
  expect(JSON.stringify(source.journal.parents())).toBe(snapshot);
  expect(source.journal.effects(500).length).toBe(before);
  log.close();
});

test("a reopened child thread must still be the spawn's runtime with exactly its profile from the first epoch", () => {
  const spawn = { ...dshSpawn(), notAfter: DAY };
  const header = { runtime: "dsh", profile: { id: "dsh_native_default", runtimeEpoch: 0 } };
  expect(childRuntimeMatches(header, "dsh", spawn)).toBe(true);
  expect(childRuntimeMatches({ runtime: "dsh" }, "dsh", spawn)).toBe(false);
  expect(childRuntimeMatches({ ...header, runtime: "codex" }, "dsh", spawn)).toBe(false);
  expect(childRuntimeMatches(header, "codex", spawn)).toBe(false);
  expect(childRuntimeMatches({ ...header, runtimeEpoch: 2, profile: { id: "dsh_native_default", runtimeEpoch: 2 } }, "dsh", spawn)).toBe(false);
  expect(childRuntimeMatches({ ...header, profile: { id: "dsh_native_default", runtimeEpoch: 1 } }, "dsh", spawn)).toBe(false);
  const { profile: _profile, ...plain } = spawn;
  expect(childRuntimeMatches({ runtime: "dsh" }, "dsh", plain)).toBe(true);
  expect(childRuntimeMatches(header, "dsh", plain)).toBe(false);
});

test("target consent is never opened by a test hook: no module defines or imports one", async () => {
  const { Glob } = Bun;
  const root = join(import.meta.dir, "..");
  const found: string[] = [];
  for await (const file of new Glob("**/*.ts").scan(root)) {
    if (file === "subtasks/profile-children.test.ts") continue;
    const text = await Bun.file(join(root, file)).text();
    if (text.includes("testing/profile-children") || text.includes("TestTargetConsent")) found.push(file);
  }
  expect(found).toEqual([]);
});
