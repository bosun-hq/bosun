// The parent writer of a user retry for a worktree attempt (protocol §8.8): which attempts get one, what is sent, how a
// refusal or a failed start of it is read, how far the exact-start requirement reaches, and the parent side of the fence.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest,
  openCommand, subtaskKey } from "@bosun/identity";
import { commandDigest, resultCommandId, retryActionDigest, type CommandEnvelope, type CommandResultBody,
  type ResultReason } from "@bosun/protocol";
import { SqliteEventLog } from "../eventlog.ts";
import { ownedTransaction, presentFences } from "../local-fences.ts";
import { setProfileEnforcement, NATIVE_PROFILE_ENFORCEMENT } from "../profiles.ts";
import { watchFenceBoundary } from "../testing/fence-boundary.ts";
import { setTestBuild, tableFence } from "../testing/local-fences.ts";
import { profileSpawnDigest as profileDigest, type ParentAttempt, type SealedSpawn, type Spawn, SubtaskJournal, Subtasks,
  type TaskAck, type UserRetryHost } from "./index.ts";
import { wireSpawn } from "./profile-children.ts";
import { RETRY_EXACT_BASE } from "./retry-fence.ts";
import { TaskTools, type TaskCaller, type TaskTarget, type TaskToolsHost } from "./tools.ts";
import { rowAction } from "./user-retry.ts";

const PROFILE = "dsh_native_default" as const;
const BASE = "89abcdef0123456789abcdef0123456789abcdef";
const parentThread = "thr_parent";
const delegation = { runtimeGen: "parent_generation", deliveryRun: "run_parent", dependencies: [],
  includeResults: false, callerMode: "full_access" } as const;
const providerError = { class: "provider_error", retryable: false, message: "synthetic failure" } as const;
const held = ["retry_exact_base"];

watchFenceBoundary();

let dir: string;
let open: Database[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-exact-parent-"));
  setProfileEnforcement(true);
});
afterEach(() => {
  for (const db of open) { try { db.close(); } catch {} }
  open = [];
  setTestBuild(undefined);
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
  rmSync(dir, { recursive: true, force: true });
});

function fixture(options: { maxActiveChildren?: number; queueLimit?: number } = {}) {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const target = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  for (const device of [machine, target]) list.append(addEntry(list, deviceSigner(client), joinRequest(device, keys.account), 2));
  const policy = { activeMachine: (device: string) => device === machine.device || device === target.device,
    activeClient: (device: string) => device === client.device, projectDirectory: () => "/fixture",
    supportedRuntime: () => true };
  const targets: TaskTarget[] = [{
    device: target.device, name: "Target", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    worktreeWorkspace: true, worktreeBaseExact: true, taskProfileChildren: true,
    runtimes: [{ id: "codex", models: ["gpt-a", "gpt-b"], loggedIn: true, limited: false },
      { id: "dsh", models: ["gpt-a"], loggedIn: true, limited: false, profiles: [PROFILE] }],
    projects: [{ id: "prj_test", name: "Project" }], defaultModels: { codex: "gpt-a", dsh: "gpt-a" },
  }];
  const env = { parentMode: "full_access" as string | undefined, cap: "full_access" as "full_access" | "read_only",
    seal: undefined as ResultReason | undefined, ready: true };
  const sealed: SealedSpawn[] = [];
  const staged: Spawn[] = [];
  const host: UserRetryHost = {
    targets: () => targets, cap: () => env.cap, unknownPolicyAdmitted: false,
    parentMode: () => env.parentMode, childThread: () => false, allowChildSpawn: () => false,
    runtimeGen: () => "generation_now",
    sealSpawn: (spawn, id) => {
      if (env.seal) return { reason: env.seal };
      const entry = { spawn: structuredClone(spawn), envelope: { id, to: spawn.target } as unknown as CommandEnvelope, at: clock.at };
      sealed.push(entry);
      return entry;
    },
    withdrawal: () => "busy",
    dequeueReady: () => env.ready,
  };
  const clock = { at: 1_000 };
  const path = join(dir, "parent.db");
  let db!: Database;
  let p!: Subtasks;
  const start = () => {
    db = new SqliteEventLog(path).db;
    open.push(db);
    p = new Subtasks(machine.device, new SubtaskJournal(db), () => clock.at, policy, {
      stage: spawn => { staged.push(structuredClone(spawn)); },
      cancel: () => {},
      revalidate: () => true,
      retry: host,
    }, { account: keys.account, ...options });
  };
  start();
  const sender = { role: "machine", device: target.device } as const;
  /** A spawn input as stored: an override of `undefined` leaves the key out. */
  const input = (task: string, extra: Override = {}): Omit<Spawn, "notAfter"> => JSON.parse(JSON.stringify({
    task, attempt: `${task}.a1`, parentThread, parentRun: "run_parent", target: target.device,
    runtime: "codex", project: "prj_test", mode: "auto_edit", text: "Synthetic retry fixture", refs: [], attachments: [],
    childKey: subtaskKey({ account: keys.account, target: target.device }).spawn, orchestrationVersion: 1,
    workspace: "worktree", base: BASE, ...extra,
  }));
  const ack = (row: ParentAttempt, state: TaskAck["state"], fields: Partial<TaskAck> = {}) =>
    p.observeAck(sender, { task: row.task, attempt: row.attempt, state, ...fields });
  /** Spawn and end an attempt; a profile attempt is spawned with its source consent. */
  const ended = (task: string, extra: Override = {}, state: "failed" | "cancelled" = "failed") => {
    const body = input(task, extra);
    const consent = body.profile === undefined ? undefined : { client: client.device, digest: profileDigest(body) };
    const row = p.spawn(body, `cmd_${task}`, delegation, consent);
    expect(ack(row, "accepted")).toBe(true);
    expect(ack(row, "running", { run: "run_" + task })).toBe(true);
    expect(ack(row, state, state === "failed" ? { failure: providerError } : {})).toBe(true);
    return p.parent(task)!;
  };
  let commands = 0;
  const retry = (row: ParentAttempt, change: { action?: string; mode?: string; id?: string } = {}) => {
    const card = p.retryCard(row);
    const body = { op: "task_retry", thread: row.parentThread, task: row.task, attempt: row.attempt,
      action: change.action ?? (card ? retryActionDigest(card.action) : "A".repeat(43)), mode: change.mode ?? "full_access",
      origin: "user" };
    const envelope = buildCommand({ list, from: client, to: machine.device, id: change.id ?? `cmd_retry_${++commands}`, body });
    const opened = openCommand(envelope, { list, me: machine });
    const { ckpt: _checkpoint, ...operation } = opened.body;
    const receipt = p.receiveCommand(opened.sender, opened.envelope.id, operation);
    if (receipt.kind === "drop") throw new Error("dropped");
    return receipt.result;
  };
  /** The target's rejection of the sealed spawn of `row`, as the daemon receives it. */
  const rejection = (row: ParentAttempt, change: Partial<CommandResultBody> = {}) => ({
    op: "command_result", replyTo: row.spawnCommand, at: clock.at, outcome: "rejected", reason: "invalid", ...change,
  }) as CommandResultBody;
  const resultId = (row: ParentAttempt) => resultCommandId({ from: machine.device, to: target.device, id: row.spawnCommand });
  const reject = (row: ParentAttempt) => p.spawnRejected(sender, resultId(row), rejection(row));
  return {
    get p() { return p; }, get db() { return db; }, clock, env, targets, sealed, staged, input, ack, ended, retry, rejection,
    resultId, reject, sender, client, machine, target, keys, policy,
    fences: () => presentFences(db).map(row => row.name),
    version: () => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version,
    effects: <T extends string>(kind: T) => p.journal.effects(500).map(row => row.effect).filter(effect => effect.kind === kind),
    snapshots: () => db.query("SELECT * FROM subtask_user_retry").all(),
    state: () => ({ parents: p.journal.parents(), counters: db.query("SELECT * FROM subtask_task_counter").all(),
      snapshots: db.query("SELECT * FROM subtask_user_retry").all(), names: presentFences(db), staged: staged.length }),
    restart: () => { db.close(); start(); },
  };
}

type Fixture = ReturnType<typeof fixture>;
/** Spawn fields to override; `undefined` removes one. */
type Override = { [K in keyof Spawn]?: Spawn[K] | undefined };
const latest = (f: Fixture, task = "tsk_1") => f.p.parent(task)!;
/** An ended worktree attempt with its retry admitted and dispatched. */
function retried(f: Fixture, extra: Override = {}, task = "tsk_1") {
  expect(f.retry(f.ended(task, extra))).toMatchObject({ outcome: "accepted" });
  return latest(f, task);
}
const wireOf = (f: Fixture) => wireSpawn(f.sealed.at(-1)!.spawn) as unknown as Record<string, unknown>;

describe("which worktree attempts get a retry action", () => {
  test("only a lowercase full object id gets one, kept exactly as sent", () => {
    const f = fixture();
    for (const [task, base] of [["tsk_sha1", BASE], ["tsk_sha256", "a".repeat(64)]] as const) {
      expect(f.p.retryCard(f.ended(task, { base }))?.action).toMatchObject({ v: 1, orchestrationVersion: 1,
        workspace: "worktree", base });
    }
    let n = 0;
    for (const base of [undefined, "main", "HEAD", BASE.slice(0, 12), BASE.toUpperCase(), BASE + "a", "g".repeat(40)]) {
      expect([base, f.p.retryCard(f.ended(`tsk_no_${++n}`, { base }))]).toEqual([base, undefined]);
    }
    // A writer that does not enforce profiles forms no worktree action.
    const row = f.ended("tsk_dormant");
    expect(rowAction(row, true)).toMatchObject({ workspace: "worktree" });
    expect(rowAction(row, false)).toBeUndefined();
  });

  test("it is offered only to a target with both flags, withdrawn and offered again as they change", () => {
    const f = fixture();
    const row = f.ended("tsk_1");
    for (const flag of ["worktreeWorkspace", "worktreeBaseExact"] as const) {
      delete f.targets[0]![flag];
      expect(f.p.retryCard(row)).toBeUndefined();
      const before = f.effects("card").length;
      f.p.refreshRetryCards(f.target.device);
      expect(f.effects("card")).toHaveLength(before + 1);
      f.targets[0]![flag] = true;
      expect(f.p.retryCard(row)?.action.base).toBe(BASE);
    }
  });

  test("a refusal for a missing flag spends nothing, writes nothing and answers the same command the same way", () => {
    const f = fixture();
    const row = f.ended("tsk_1");
    const action = retryActionDigest(f.p.retryCard(row)!.action);
    for (const flag of ["worktreeWorkspace", "worktreeBaseExact"] as const) {
      delete f.targets[0]![flag];
      const before = f.state();
      const id = `cmd_forced_${flag}`;
      expect(f.retry(row, { action, id })).toMatchObject({ outcome: "rejected", reason: "unsupported_target" });
      expect(f.state()).toEqual(before);
      f.targets[0]![flag] = true;
      expect(f.retry(row, { action, id })).toMatchObject({ outcome: "rejected", reason: "unsupported_target" });
      expect(f.state()).toEqual(before);
    }
    expect(f.fences()).toEqual([]);
  });

  test("an admitted retry is sent as version 3 with the same workspace and base, under the strictest mode", () => {
    const f = fixture();
    const next = retried(f);
    expect(next).toMatchObject({ attempt: "tsk_1.a2", state: "requested" });
    const snapshot = f.p.journal.userRetry("tsk_1.a2")!;
    expect(snapshot.spawn).toMatchObject({ workspace: "worktree", base: BASE, exactStart: true, orchestrationVersion: 1,
      mode: "auto_edit" });
    const version1 = Object.keys(f.staged[0]!).sort();
    expect(wireOf(f)).toMatchObject({ orchestrationVersion: 3, workspace: "worktree", base: BASE });
    expect(wireOf(f)).not.toHaveProperty("exactStart");
    // Version 3 adds no key to the version-1 body.
    expect(Object.keys(wireOf(f)).filter(key => !version1.includes(key))).toEqual(["model"]);
    // The retry travels no further than this signed approval.
    expect(next.delegation!.input).not.toHaveProperty("exactStart");
    expect(next.delegation!.input).toMatchObject({ workspace: "worktree", base: BASE });
    // A directly dispatched retry never holds the name.
    expect(f.fences()).toEqual([]);
  });

  for (const [change, mode] of [
    [(f: Fixture) => { f.env.cap = "read_only"; }, "read_only"],
    [(f: Fixture) => { f.env.parentMode = "approval_required"; }, "approval_required"],
  ] as const) {
    test(`narrows the mode to ${mode}`, () => {
      const f = fixture();
      const row = f.ended("tsk_1");
      change(f);
      expect(f.retry(row)).toMatchObject({ outcome: "accepted" });
      expect(f.p.journal.userRetry("tsk_1.a2")!.spawn.mode).toBe(mode);
    });
  }

  test("a signed ceiling narrows it too", () => {
    const f = fixture();
    expect(f.retry(f.ended("tsk_1"), { mode: "approval_required" })).toMatchObject({ outcome: "accepted" });
    expect(f.p.journal.userRetry("tsk_1.a2")!.spawn.mode).toBe("approval_required");
  });
});

describe("a queued exact retry", () => {
  for (const [name, extra] of [["a plain one", {}], ["a profiled one", { runtime: "dsh", profile: PROFILE, mode: "approval_required" }]] as const) {
    test(`keeps its approval across a restart and releases the name when it is sealed: ${name}`, () => {
      const f = fixture({ maxActiveChildren: 1 });
      const row = f.ended("tsk_1", extra);
      const busy = f.p.spawn(f.input("tsk_busy"), "cmd_busy", delegation);
      expect(f.retry(row)).toMatchObject({ outcome: "accepted" });
      expect(latest(f)).toMatchObject({ state: "queued", attempt: "tsk_1.a2" });
      expect(f.fences()).toEqual(held);
      expect(f.version()).toBe(9);
      const stored = f.p.journal.userRetry("tsk_1.a2")!;
      f.restart();
      expect(f.fences()).toEqual(held);
      f.env.cap = "full_access";
      f.env.parentMode = "approval_required";
      f.sealed.length = 0;
      f.ack(f.p.parent(busy.task)!, "not_started", { reason: "project_not_allowed" });
      f.p.advanceQueue();
      expect(latest(f)).toMatchObject({ state: "requested", effectiveMode: "approval_required" });
      expect(f.sealed).toHaveLength(1);
      expect(f.sealed[0]!.spawn).toEqual({ ...stored.spawn, mode: "approval_required" });
      expect(wireOf(f)).toMatchObject({ orchestrationVersion: 3, base: BASE, ...("profile" in extra && { profile: PROFILE }) });
      expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(1);
      expect(f.fences()).toEqual([]);
      expect(f.version()).toBeLessThan(9);
    });
  }

  const settlements: [string, (f: Fixture, free: () => void) => void, string][] = [
    ["its expiry", f => { f.clock.at += 8 * 24 * 60 * 60 * 1_000; f.p.tick(); }, "expired"],
    ["a flag going away", (f, free) => { delete f.targets[0]!.worktreeBaseExact; free(); }, "unsupported_target"],
    ["a read-only parent", (f, free) => { f.env.parentMode = "read_only"; free(); }, "read_only"],
    ["a preflight failure", (f, free) => { f.env.seal = "too_large"; free(); }, "too_large"],
  ];
  for (const [name, settle, reason] of settlements) {
    test(`releases the name when ${name} ends it`, () => {
      const f = fixture({ maxActiveChildren: 1 });
      const row = f.ended("tsk_1");
      const busy = f.p.spawn(f.input("tsk_busy"), "cmd_busy", delegation);
      f.retry(row);
      expect(f.fences()).toEqual(held);
      const free = () => {
        f.ack(f.p.parent(busy.task)!, "not_started", { reason: "project_not_allowed" });
        f.p.advanceQueue();
      };
      settle(f, free);
      expect(latest(f)).toMatchObject({ state: "not_started", outcome: { reason } });
      expect(f.fences()).toEqual([]);
      expect(f.version()).toBeLessThan(9);
    });
  }

  test("a user cancel releases it, and the legacy retry level stays while another retry waits", () => {
    const f = fixture({ maxActiveChildren: 1 });
    const exact = f.ended("tsk_1");
    const shared = f.ended("tsk_2", { workspace: "shared", base: undefined });
    f.p.spawn(f.input("tsk_busy"), "cmd_busy", delegation);
    f.retry(exact);
    expect(f.retry(shared)).toMatchObject({ outcome: "accepted" });
    expect(f.version()).toBe(9);
    expect(f.p.cancel("tsk_1", "cancelled")).toBe(true);
    expect(f.fences()).toEqual([]);
    expect(f.version()).toBe(7);
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(1);
  });

  test("a waiting profile attempt keeps version 8 once the exact retry is gone", () => {
    const f = fixture({ maxActiveChildren: 1 });
    const exact = f.ended("tsk_1");
    f.p.spawn(f.input("tsk_busy"), "cmd_busy", delegation);
    const profiled = f.input("tsk_profile", { runtime: "dsh", profile: PROFILE, mode: "approval_required" });
    f.p.spawn(profiled, "cmd_profile", delegation, { client: f.client.device, digest: profileDigest(profiled) });
    f.retry(exact);
    expect(f.version()).toBe(9);
    f.p.cancel("tsk_1", "cancelled");
    expect(f.version()).toBe(8);
  });

  test("another feature's name is listed beside it, and each is released on its own", () => {
    setTestBuild({ fences: [RETRY_EXACT_BASE, tableFence("test_other", "test_other_rows")], profiles: true });
    const f = fixture({ maxActiveChildren: 1 });
    const row = f.ended("tsk_1");
    f.p.spawn(f.input("tsk_busy"), "cmd_busy", delegation);
    ownedTransaction(f.db, () => f.db.run("INSERT INTO test_other_rows VALUES ('o1')"));
    f.retry(row);
    expect(f.fences()).toEqual(["retry_exact_base", "test_other"]);
    f.p.cancel("tsk_1", "cancelled");
    expect(f.fences()).toEqual(["test_other"]);
    ownedTransaction(f.db, () => f.db.run("DELETE FROM test_other_rows"));
    expect(f.fences()).toEqual([]);
  });
});

describe("profiles and spawn versions", () => {
  const dsh = { runtime: "dsh", profile: PROFILE, mode: "approval_required" } as const;

  test("a profiled retry is version 2 in a shared workspace and version 3 in a worktree, both signed as action version 2", () => {
    const f = fixture();
    for (const [task, extra, version] of [
      ["tsk_shared", { ...dsh, workspace: "shared", base: undefined }, 2], ["tsk_tree", dsh, 3],
    ] as const) {
      const row = f.ended(task, extra);
      expect(f.p.retryCard(row)!.action).toMatchObject({ v: 2, orchestrationVersion: 2, profile: PROFILE });
      expect(f.retry(row)).toMatchObject({ outcome: "accepted" });
      expect(wireOf(f)).toMatchObject({ orchestrationVersion: version, profile: PROFILE, mode: "approval_required" });
      expect(f.p.journal.profileAuthorization(`${task}.a2`)).toMatchObject({ source: "user_retry" });
    }
  });

  test("both refuse the same way: a read-only parent, any other read-only input, and a target without profiles", () => {
    for (const extra of [{ ...dsh, workspace: "shared", base: undefined }, dsh] as const) {
      // The whole store: a sidecar left without its database is not a new store.
      for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dir, "parent.db" + suffix), { force: true });
      const f = fixture();
      const row = f.ended("tsk_1", extra);
      const action = retryActionDigest(f.p.retryCard(row)!.action);
      f.env.parentMode = "read_only";
      expect(f.retry(row, { action })).toMatchObject({ outcome: "rejected", reason: "read_only" });
      f.env.parentMode = "full_access";
      expect(f.retry(row, { action, mode: "read_only" })).toMatchObject({ outcome: "rejected", reason: "unsupported_target" });
      f.env.cap = "read_only";
      expect(f.retry(row, { action })).toMatchObject({ outcome: "rejected", reason: "unsupported_target" });
      f.env.cap = "full_access";
      delete f.targets[0]!.taskProfileChildren;
      expect(f.retry(row, { action })).toMatchObject({ outcome: "rejected", reason: "unsupported_target" });
      f.targets[0]!.taskProfileChildren = true;
      delete f.targets[0]!.runtimes[1]!.profiles;
      expect(f.retry(row, { action })).toMatchObject({ outcome: "rejected", reason: "unsupported_target" });
      expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(0);
      f.db.close();
    }
  });
});

describe("a rejection of the sealed version-3 spawn", () => {
  test("ends a requested attempt once, persists it and leaves the failed-start counter alone", () => {
    const f = fixture();
    const next = retried(f);
    const breaker = structuredClone(next.breaker);
    const cards = f.effects("card").length;
    expect(f.reject(next)).toEqual({ task: "tsk_1", attempt: "tsk_1.a2" });
    expect(f.reject(next)).toBeUndefined();
    f.restart();
    expect(latest(f)).toMatchObject({ state: "not_started", current: true, proof: "target_ack",
      outcome: { task: "tsk_1", attempt: "tsk_1.a2", state: "not_started", reason: "unsupported_target" } });
    expect(latest(f).breaker).toEqual(breaker!);
    expect(f.effects("card").length).toBeGreaterThan(cards);
    expect(f.effects("result").at(-1)).toMatchObject({ id: { attempt: "tsk_1.a2" }, result: "unsupported_target" });
    // The ended attempt can be retried again, as any not_started one.
    expect(f.p.retryCard(latest(f))?.used).toBe(1);
  });

  test("ends an attempt marked not delivered while the target was offline", () => {
    const f = fixture();
    const next = retried(f);
    f.p.observePresence(f.target.device, false);
    f.clock.at += 60_000;
    f.p.tick();
    expect(latest(f).state).toBe("not_delivered");
    expect(f.reject(next)).toBeDefined();
    expect(latest(f).state).toBe("not_started");
  });

  test("frees the slot for a queued attempt and fails what depends on the rejected one", () => {
    const f = fixture({ maxActiveChildren: 1 });
    const next = retried(f);
    const waiting = f.p.spawn(f.input("tsk_waiting"), "cmd_waiting", delegation);
    const dependent = f.p.spawn(f.input("tsk_after"), "cmd_after", { ...delegation, dependencies: ["tsk_1"] });
    expect([f.p.parent(waiting.task)!.state, f.p.parent(dependent.task)!.state]).toEqual(["queued", "blocked"]);
    expect(f.reject(next)).toBeDefined();
    expect(f.p.parent(dependent.task)).toMatchObject({ state: "blocked_failed", blockedBy: ["tsk_1"] });
    f.p.advanceQueue();
    expect(f.p.parent(waiting.task)!.state).toBe("requested");
  });

  test("changes nothing unless the sender, the envelope id, the spawn, the answer and the state all match", () => {
    const f = fixture();
    const next = retried(f);
    const unchanged = (label: string, act: () => unknown) => {
      const before = f.state();
      expect([label, act()]).toEqual([label, undefined]);
      expect(f.state()).toEqual(before);
    };
    unchanged("another sender", () => f.p.spawnRejected({ role: "machine", device: f.client.device },
      resultCommandId({ from: f.machine.device, to: f.client.device, id: next.spawnCommand }), f.rejection(next)));
    unchanged("a client", () => f.p.spawnRejected({ role: "client", device: f.target.device }, f.resultId(next), f.rejection(next)));
    unchanged("another envelope id", () => f.p.spawnRejected(f.sender, "res_other", f.rejection(next)));
    unchanged("the superseded attempt's spawn", () => f.reject(f.p.journal.parent("tsk_1.a1")!));
    unchanged("another outcome", () => f.p.spawnRejected(f.sender, f.resultId(next),
      { op: "command_result", replyTo: next.spawnCommand, at: 1, outcome: "accepted", disposition: "applied" }));
    unchanged("another reason", () => f.p.spawnRejected(f.sender, f.resultId(next), f.rejection(next, { reason: "denied" })));
    // A version-1 and a version-2 spawn are never answered by this rule.
    for (const [task, extra] of [["tsk_v1", {}], ["tsk_v2", { runtime: "dsh", profile: PROFILE, mode: "approval_required" }]] as const) {
      const body = f.input(task, extra);
      const row = f.p.spawn(body, `cmd_${task}`, delegation,
        "profile" in extra ? { client: f.client.device, digest: profileDigest(body) } : undefined);
      unchanged(task, () => f.reject(row));
    }
    f.ack(next, "accepted");
    unchanged("accepted", () => f.reject(next));
    f.ack(next, "running", { run: "run_next" });
    unchanged("running", () => f.reject(next));
  });

  test("leaves an attempt that a cancel reached first in cancelling", () => {
    const f = fixture();
    const next = retried(f);
    expect(f.p.cancel("tsk_1", "cancelled")).toBe(true);
    expect(f.reject(next)).toBeUndefined();
    expect(latest(f).state).toBe("cancelling");
  });

  test("is not inferred from silence: the attempt waits until the user cancels it", () => {
    const f = fixture();
    const next = retried(f);
    f.p.observePresence(f.target.device, true);
    f.clock.at += 3 * 24 * 60 * 60 * 1_000;
    f.p.tick();
    expect(latest(f).state).toBe("requested");
    f.p.cancel("tsk_1", "cancelled");
    expect(f.ack(next, "cancelled")).toBe(true);
    expect(latest(f).state).toBe("cancelled");
  });
});

describe("a failed start of an exact attempt", () => {
  const failed = { reason: "runtime_unavailable", startFailure: "native_start_refused" } as const;

  test("is recorded without startFailure and schedules no successor", () => {
    const f = fixture();
    const next = retried(f);
    const rows = f.p.journal.parents().length;
    const spawns = f.effects("spawn").length;
    expect(f.ack(next, "not_started", failed)).toBe(true);
    expect(latest(f)).toMatchObject({ attempt: "tsk_1.a2", state: "not_started", breaker: { failedStarts: 0, state: "closed" } });
    expect(latest(f).outcome).not.toHaveProperty("startFailure");
    expect(f.p.journal.parents()).toHaveLength(rows);
    expect(f.effects("spawn")).toHaveLength(spawns);
    // The same acknowledgement repeated, now reporting the teardown, is applied.
    expect(f.ack(next, "not_started", { ...failed, destroyed: true })).toBe(true);
    expect(latest(f).outcome).toMatchObject({ destroyed: true });
  });

  test("never opens the breaker, even over two inherited failures", () => {
    const f = fixture();
    const row = f.ended("tsk_1");
    ownedTransaction(f.db, () => {
      row.breaker!.failedStarts = 2;
      f.p.journal.putParent(row);
    });
    expect(f.retry(row)).toMatchObject({ outcome: "accepted" });
    expect(f.ack(latest(f), "not_started", failed)).toBe(true);
    expect(latest(f)).toMatchObject({ state: "not_started", breaker: { failedStarts: 2, state: "closed" } });
  });

  test("settles a cancelling attempt that had been running, which the whole acknowledgement would otherwise refuse", () => {
    const f = fixture();
    const next = retried(f);
    f.ack(next, "accepted");
    f.ack(next, "running", { run: "run_next" });
    // A running row is unchanged by it under the ordinary transitions.
    expect(f.ack(next, "not_started", failed)).toBe(false);
    f.p.cancel("tsk_1", "cancelled");
    expect(latest(f)).toMatchObject({ state: "cancelling", activeState: "running" });
    expect(f.ack(next, "not_started", failed)).toBe(true);
    expect(latest(f).state).toBe("not_started");
  });

  test("changes nothing on a stalled row, by the ordinary transitions", () => {
    const f = fixture();
    const next = retried(f);
    f.ack(next, "accepted");
    f.ack(next, "running", { run: "run_next" });
    f.clock.at += 5 * 60_000;
    f.p.tick();
    expect(latest(f).state).toBe("stalled");
    const before = latest(f);
    expect(f.ack(next, "not_started", failed)).toBe(false);
    expect(latest(f)).toEqual(before);
  });

  test("a profiled shared retry, sent as version 2, keeps its failed-start successor", () => {
    const f = fixture();
    const next = retried(f, { runtime: "dsh", profile: PROFILE, mode: "approval_required", workspace: "shared",
      base: undefined });
    expect(f.ack(next, "not_started", failed)).toBe(true);
    expect(latest(f)).toMatchObject({ attempt: "tsk_1.a3", breaker: { failedStarts: 1 }, profile: PROFILE });
  });

  test("an ordinary attempt keeps its successors after one and two failures and opens on the third", () => {
    const f = fixture();
    f.p.spawn(f.input("tsk_1"), "cmd_1", delegation);
    for (const n of [1, 2]) {
      expect(f.ack(latest(f), "not_started", failed)).toBe(true);
      f.p.advanceAutomaticRetries();
      expect(latest(f)).toMatchObject({ attempt: `tsk_1.a${n + 1}`, state: "requested", breaker: { failedStarts: n } });
    }
    expect(f.ack(latest(f), "not_started", failed)).toBe(true);
    expect(latest(f)).toMatchObject({ attempt: "tsk_1.a3", state: "failed", breaker: { state: "open" } });
  });
});

describe("the requirement stays with its approval", () => {
  /** The agent's own task tools over the same coordinator. */
  function agent(f: Fixture) {
    const host: TaskToolsHost = {
      account: f.keys.account, targets: () => f.targets, cap: () => "full_access",
      authorize: async (_caller, _action, _details, commit) => { ownedTransaction(f.db, () => commit()); return true; },
      send: async () => ({ outcome: "queued" }), read: async () => ({}), preflight: () => {}, wake: () => {},
    };
    const tools = new TaskTools(f.p, host);
    const bound = tools.bind({ thread: parentThread, run: "run_parent", runtimeGen: "gen", mode: "full_access",
      signal: new AbortController().signal, current: () => true, toolTimeoutSec: 180 } as TaskCaller);
    let sequence = 0;
    return async (task: string) => JSON.parse((await bound("retry_task", { task }, ++sequence,
      new AbortController().signal)).content[0]!.text);
  }
  const ordinary = (f: Fixture, attempt: string) => {
    const row = f.p.journal.parent(attempt)!;
    expect(row.userRetry).toBeUndefined();
    expect(row.delegation!.input).not.toHaveProperty("exactStart");
    expect(f.p.journal.userRetry(attempt)).toBeNull();
    const spawn = row.pendingSpawn ?? f.staged.find(entry => entry.attempt === attempt)!;
    expect(spawn).not.toHaveProperty("exactStart");
    expect((wireSpawn(spawn) as { orchestrationVersion?: number }).orchestrationVersion).toBe(1);
  };
  /** Give the saved delegation input of the current attempt the marker, as a damaged store would. */
  const taint = (f: Fixture) => ownedTransaction(f.db, () => {
    const row = latest(f);
    (row.delegation!.input as { exactStart?: true }).exactStart = true;
    f.p.journal.putParent(row);
  });

  test("an agent's reassignment, its failed-start successor and a later signed retry", async () => {
    const f = fixture();
    const next = retried(f);
    f.ack(next, "not_started", { reason: "runtime_unavailable" });
    taint(f);
    expect(await agent(f)("tsk_1")).toMatchObject({ attempt: "tsk_1.a3" });
    ordinary(f, "tsk_1.a3");
    expect(f.fences()).toEqual([]);

    // The breaker's own successor drops it too.
    taint(f);
    expect(f.ack(latest(f), "not_started", { reason: "runtime_unavailable", startFailure: "native_start_refused" })).toBe(true);
    expect(latest(f).attempt).toBe("tsk_1.a4");
    f.p.advanceAutomaticRetries();
    ordinary(f, "tsk_1.a4");

    // A later signed retry sets it afresh and spends one more.
    f.ack(latest(f), "not_started", { reason: "runtime_unavailable" });
    expect(f.retry(latest(f))).toMatchObject({ outcome: "accepted" });
    expect(f.p.journal.userRetry("tsk_1.a5")!.spawn.exactStart).toBe(true);
    expect(wireOf(f)).toMatchObject({ orchestrationVersion: 3 });
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(2);
  });

  test("a queued reassignment carries no requirement and holds no name", async () => {
    const f = fixture({ maxActiveChildren: 1 });
    const next = retried(f);
    f.ack(next, "not_started", { reason: "runtime_unavailable" });
    const busy = f.p.spawn(f.input("tsk_busy"), "cmd_busy", delegation);
    expect(await agent(f)("tsk_1")).toMatchObject({ attempt: "tsk_1.a3" });
    expect(latest(f).state).toBe("queued");
    ordinary(f, "tsk_1.a3");
    expect(f.fences()).toEqual([]);
    f.ack(f.p.parent(busy.task)!, "not_started", { reason: "project_not_allowed" });
    f.p.advanceQueue();
    expect(latest(f).state).toBe("requested");
    expect(wireSpawn(f.staged.at(-1)!)).toMatchObject({ orchestrationVersion: 1 });
  });

  test("a later queued signed retry rechecks the target at apply and at dequeue", () => {
    const f = fixture({ maxActiveChildren: 1 });
    const first = retried(f);
    f.ack(first, "not_started", { reason: "runtime_unavailable" });
    const busy = f.p.spawn(f.input("tsk_busy"), "cmd_busy", delegation);
    expect(f.retry(latest(f))).toMatchObject({ outcome: "accepted" });
    expect(f.p.journal.userRetry("tsk_1.a3")!.spawn.exactStart).toBe(true);
    delete f.targets[0]!.worktreeBaseExact;
    f.ack(f.p.parent(busy.task)!, "not_started", { reason: "project_not_allowed" });
    f.p.advanceQueue();
    expect(latest(f)).toMatchObject({ state: "not_started", outcome: { reason: "unsupported_target" } });
    expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(2);
  });

  test("no spawn requires an exact start without a signed user retry", () => {
    const f = fixture();
    expect(() => f.p.spawn({ ...f.input("tsk_1"), exactStart: true }, "cmd_1", delegation))
      .toThrow("an exact start needs a signed user retry");
    expect(f.p.journal.parents()).toEqual([]);
    expect(commandDigest(f.state().snapshots)).toBe(commandDigest([]));
  });
});
