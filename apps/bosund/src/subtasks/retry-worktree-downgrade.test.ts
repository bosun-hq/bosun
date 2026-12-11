// Downgrading a machine that holds an exact attempt (protocol §8.8, local fence `retry_exact_base`): while the name is held
// an older build refuses the store and changes nothing; after each release point an older build opens it and carries on.
//
// The older builds, each on its own copy of the store this build wrote:
//   - one with named fences and without this name, and one from before named fences, both simulated: only their admission
//     rules differ, the code that runs is this checkout's;
//   - BOSUN_PRE_FEATURE_SOURCE=/path/to/an/older/checkout (with its dependencies installed): that release's own code;
//   - BOSUN_PRE_FENCE_BINARY=/path/to/bosun: a real pre-mechanism daemon binary, which only opens the store.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest,
  openCommand, subtaskKey } from "@bosun/identity";
import { b64u, commandDigest, retryActionDigest, type CommandEnvelope } from "@bosun/protocol";
import { LOCAL_STATE_VERSION, SqliteEventLog } from "../eventlog.ts";
import { presentFences } from "../local-fences.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../profile-enforcement.ts";
import { TaskRefGrants } from "../refs/task-grants.ts";
import { DaemonStore } from "../store.ts";
import { fixture } from "../testing/e2e.ts";
import { asBuild, preMechanismBuild, setTestBuild, type TestBuild } from "../testing/local-fences.ts";
import { purgeThreadLocal } from "../thread-deletion-local.ts";
import { VERSION } from "../version.ts";
import { SubtaskJournal, Subtasks, type Spawn, type TaskAck, type UserRetryHost } from "./index.ts";
import { wireSpawn } from "./profile-children.ts";
import type { TaskTarget } from "./tools.ts";

const PRE_FEATURE_SOURCE = process.env.BOSUN_PRE_FEATURE_SOURCE;
const PRE_FENCE_BINARY = process.env.BOSUN_PRE_FENCE_BINARY;
const BASE = "89abcdef0123456789abcdef0123456789abcdef";
const DAY = 24 * 60 * 60 * 1_000;
const NAMED = ["retry_exact_base"];

/** What a release is made of, as far as these tests drive it. */
interface Release {
  SqliteEventLog: typeof SqliteEventLog;
  DaemonStore: typeof DaemonStore;
  SubtaskJournal: typeof SubtaskJournal;
  Subtasks: typeof Subtasks;
  TaskRefGrants: typeof TaskRefGrants;
  purgeThreadLocal: typeof purgeThreadLocal;
}
const CURRENT: Release = { SqliteEventLog, DaemonStore, SubtaskJournal, Subtasks, TaskRefGrants, purgeThreadLocal };

async function sourceRelease(root: string): Promise<Release> {
  const load = (file: string) => import(join(root, "apps/bosund/src", file));
  return {
    SqliteEventLog: (await load("eventlog.ts")).SqliteEventLog,
    DaemonStore: (await load("store.ts")).DaemonStore,
    SubtaskJournal: (await load("subtasks/journal.ts")).SubtaskJournal,
    Subtasks: (await load("subtasks/index.ts")).Subtasks,
    TaskRefGrants: (await load("refs/task-grants.ts")).TaskRefGrants,
    purgeThreadLocal: (await load("thread-deletion-local.ts")).purgeThreadLocal,
  };
}

const olderBuilds: { name: string; build?: TestBuild; source?: string }[] = [
  { name: "a build without the name", build: { fences: [], profiles: true } },
  { name: "a pre-mechanism build", build: preMechanismBuild(true) },
  ...(PRE_FEATURE_SOURCE ? [{ name: "the older release's own code", source: PRE_FEATURE_SOURCE }] : []),
];

let dir: string;
let copies = 0;
// A state store as a daemon of this build leaves it, with every table thread deletion reads.
let template: string;
beforeAll(async () => {
  template = join(mkdtempSync(join(tmpdir(), "bosun-exact-template-")), "state.db");
  const f = await fixture();
  try {
    const { bosund, store } = await f.bosund();
    await bosund.stop();
    store.log.db.query("VACUUM INTO ?").run(template);
  } finally {
    await f.cleanup();
  }
});
afterAll(() => { rmSync(join(template, ".."), { recursive: true, force: true }); });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-exact-downgrade-"));
  chmodSync(dir, 0o700);
  copyFileSync(template, join(dir, "state.db"));
});
afterEach(() => {
  setTestBuild(undefined);
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
  rmSync(dir, { recursive: true, force: true });
});

/** A copy of the closed store in a data directory of its own. */
function copyOf(path: string): string {
  const home = join(dir, `copy-${++copies}`);
  mkdirSync(home, { mode: 0o700 });
  const copy = join(home, "state.db");
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(path + suffix)) copyFileSync(path + suffix, copy + suffix);
  return copy;
}

const sha = (path: string) => new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");

function state(path: string): { version: number; names: string[] } {
  const db = new Database(path);
  try {
    return { version: db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version,
      names: presentFences(db).map(row => row.name) };
  } finally {
    db.close();
  }
}

async function binaryStatus(path: string): Promise<{ code: number; err: string }> {
  const child = Bun.spawn([PRE_FENCE_BINARY!, "status", "--json"], {
    env: { ...process.env, HOME: join(path, ".."), BOSUN_HOME: join(path, ".."), NODE_ENV: "" }, stdout: "pipe", stderr: "pipe",
  });
  return { code: await child.exited, err: await new Response(child.stderr).text() };
}

/** While the name is held, every older build refuses the store and leaves it as it was. */
async function refusedByOlder(path: string): Promise<void> {
  expect(state(path)).toEqual({ version: LOCAL_STATE_VERSION, names: NAMED });
  for (const [build, message] of [
    [{ fences: [], profiles: true } satisfies TestBuild, `retry_exact_base (set by bosun ${VERSION})`],
    [preMechanismBuild(true), "state.db schema 9 is newer than this bosun (8)"],
  ] as const) {
    const copy = copyOf(path);
    const before = sha(copy);
    asBuild(build, () => expect(() => new SqliteEventLog(copy)).toThrow(message));
    expect(sha(copy)).toBe(before);
  }
  if (PRE_FEATURE_SOURCE) {
    const older = await sourceRelease(PRE_FEATURE_SOURCE);
    const copy = copyOf(path);
    expect(() => new older.SqliteEventLog(copy)).toThrow("state.db schema 9 is newer than this bosun (8)");
  }
  if (PRE_FENCE_BINARY) {
    const refused = await binaryStatus(copyOf(path));
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("state.db schema 9 is newer than this bosun (8)");
  }
}

/** After a release point: the name is gone, and each older build opens its own copy and runs `operation` on it. */
async function openedByOlder(path: string, operation: (release: Release, store: DaemonStore,
  journal: SubtaskJournal) => void): Promise<void> {
  const after = state(path);
  expect(after.names).toEqual([]);
  expect(after.version).toBeLessThan(LOCAL_STATE_VERSION);
  if (PRE_FENCE_BINARY) {
    const opened = await binaryStatus(copyOf(path));
    expect([opened.code, opened.err]).toEqual([0, opened.err]);
  }
  for (const older of olderBuilds) {
    const release = older.source ? await sourceRelease(older.source) : CURRENT;
    const run = () => {
      const store = new release.DaemonStore(new release.SqliteEventLog(copyOf(path)));
      try { operation(release, store, new release.SubtaskJournal(store.log.db)); } finally { store.close(); }
    };
    if (older.build) asBuild(older.build, run);
    else run();
  }
}

// ── the parent ────────────────────────────────────────────────────────────────────────────────────────────────────

/** One account and one parent's store, with an exact retry waiting behind a busy slot. */
function parentSide() {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const target = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  for (const device of [machine, target]) list.append(addEntry(list, deviceSigner(client), joinRequest(device, keys.account), 2));
  const policy = { activeMachine: () => true, activeClient: (device: string) => device === client.device,
    projectDirectory: () => "/fixture", supportedRuntime: () => true };
  const targets: TaskTarget[] = [{
    device: target.device, name: "Target", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    worktreeWorkspace: true, worktreeBaseExact: true,
    runtimes: [{ id: "codex", models: ["gpt-a"], loggedIn: true, limited: false }],
    projects: [{ id: "prj_test", name: "Project" }], defaultModels: { codex: "gpt-a" },
  }];
  const clock = { at: 1_000 };
  const env = { parentMode: "full_access", seal: false };
  const parentThread = "thr_parent";
  const seal = (spawn: Spawn, id: string) => buildCommand({ list, from: machine, to: spawn.target, id,
    body: { ...wireSpawn(spawn), op: "task_spawn" } }) as CommandEnvelope;
  const host: UserRetryHost = {
    targets: () => targets, cap: () => "full_access", unknownPolicyAdmitted: false,
    parentMode: () => env.parentMode, childThread: () => false, allowChildSpawn: () => false,
    runtimeGen: () => "gen",
    sealSpawn: (spawn, id) => env.seal ? { reason: "too_large" } : { spawn: structuredClone(spawn), envelope: seal(spawn, id), at: clock.at },
    withdrawal: () => "busy", dequeueReady: () => true,
  };
  /** The coordinator of `release` over an open store. */
  const coordinator = (release: Release, store: DaemonStore, journal: SubtaskJournal) => {
    const grants = new release.TaskRefGrants(store);
    return new release.Subtasks(machine.device, journal, () => clock.at, policy, {
      stage: (spawn, id, sealed) => grants.record(spawn.parentThread, sealed?.envelope ?? seal(spawn, id),
        { ...wireSpawn(spawn), op: "task_spawn" }, [], sealed?.at ?? clock.at),
      cancel: row => grants.beginCancel(row.task, row.attempt, row.parentThread, row.target),
      revalidate: () => true, retry: host,
    }, { account: keys.account, maxActiveChildren: 1 });
  };
  const sender = { role: "machine", device: target.device } as const;
  const path = join(dir, "state.db");
  const open = () => {
    const store = new DaemonStore(new SqliteEventLog(path));
    return { store, p: coordinator(CURRENT, store, new SubtaskJournal(store.log.db)) };
  };
  const input = (task: string): Omit<Spawn, "notAfter"> => ({
    task, attempt: `${task}.a1`, parentThread, parentRun: "run_parent", target: target.device, runtime: "codex",
    project: "prj_test", mode: "auto_edit", text: "Synthetic retry fixture", refs: [], attachments: [],
    childKey: subtaskKey({ account: keys.account, target: target.device }).spawn, orchestrationVersion: 1,
    workspace: "worktree", base: BASE,
  });
  const delegation = { runtimeGen: "gen", deliveryRun: "run_parent", dependencies: [], includeResults: false,
    callerMode: "full_access" } as const;
  /** Queue an exact retry behind a busy attempt, and close. */
  const queued = () => {
    const { store, p } = open();
    const ended = p.spawn(input("tsk_1"), "cmd_1", delegation);
    const grants = new TaskRefGrants(store);
    for (const [at, ack] of [["accepted", {}], ["running", { run: "run_1" }], ["cancelled", {}]] as const) {
      expect(p.observeAck(sender, { task: "tsk_1", attempt: ended.attempt, state: at, ...ack })).toBe(true);
      grants.acknowledge(sender.device, { task: "tsk_1", attempt: ended.attempt, state: at });
    }
    p.spawn(input("tsk_busy"), "cmd_busy", delegation);
    const card = p.retryCard(p.parent("tsk_1")!)!;
    const body = { op: "task_retry", thread: parentThread, task: "tsk_1", attempt: "tsk_1.a1",
      action: retryActionDigest(card.action), mode: "full_access", origin: "user" };
    const opened = openCommand(buildCommand({ list, from: client, to: machine.device, id: "cmd_retry", body }), { list, me: machine });
    const { ckpt: _checkpoint, ...operation } = opened.body;
    expect(p.receiveCommand(opened.sender, opened.envelope.id, operation)).toMatchObject({ result: { outcome: "accepted" } });
    expect(p.parent("tsk_1")).toMatchObject({ state: "queued", attempt: "tsk_1.a2" });
    store.close();
  };
  /** Run one release on the held store, then close. */
  const release = (act: (p: Subtasks, free: () => void, store: DaemonStore) => void) => {
    const { store, p } = open();
    act(p, () => {
      p.observeAck(sender, { task: "tsk_busy", attempt: "tsk_busy.a1", state: "not_started", reason: "project_not_allowed" });
      p.advanceQueue();
    }, store);
    store.close();
  };
  const outbox = (release: Release, store: DaemonStore) => new release.TaskRefGrants(store).unsent(clock.at)
    .map(entry => entry.envelope);
  return { path, queued, release, coordinator, sender, env, clock, targets, parentThread, outbox };
}

const retryRow = (p: Subtasks) => p.parent("tsk_1")!;
/** Startup recovery over the rows on disk. */
function recover(p: Subtasks): void {
  p.tick();
  const token = p.connect();
  p.mailboxEnd(token);
  p.advanceQueue();
  p.advanceAutomaticRetries();
}

describe("a parent with a queued exact retry", () => {
  test("is refused while queued, and the name holds across a restart until the retry is sealed", async () => {
    const parent = parentSide();
    parent.queued();
    await refusedByOlder(parent.path);
    parent.release(p => { recover(p); expect(retryRow(p).state).toBe("queued"); });
    await refusedByOlder(parent.path);
  }, 60_000);

  test("after sealing, an older build resends the signed bytes and applies the answers without a successor", async () => {
    const parent = parentSide();
    parent.queued();
    parent.release((p, free) => { free(); expect([retryRow(p).state, retryRow(p).outcome]).toEqual(["requested", undefined]); });
    let sealed: string[] = [];
    parent.release((_p, _free, store) => { sealed = parent.outbox(CURRENT, store); });
    // The first attempt's spawn, the busy one's and the retry's.
    expect(sealed).toHaveLength(3);

    const answers: [Partial<TaskAck> & { state: TaskAck["state"] }, string][] = [
      [{ state: "not_started", reason: "invalid_schema" }, "not_started"],
      [{ state: "not_started", reason: "runtime_unavailable" }, "not_started"],
    ];
    for (const [answer, expected] of answers) {
      await openedByOlder(parent.path, (release, store, journal) => {
        const p = parent.coordinator(release, store, journal);
        recover(p);
        expect(retryRow(p)).toMatchObject({ attempt: "tsk_1.a2", state: "requested" });
        // Byte for byte the envelopes this build sealed, the version-3 spawn among them.
        expect(parent.outbox(release, store)).toEqual(sealed);
        const rows = p.journal.parents().length;
        expect(p.observeAck(parent.sender, { task: "tsk_1", attempt: "tsk_1.a2", ...answer })).toBe(true);
        recover(p);
        expect(retryRow(p)).toMatchObject({ attempt: "tsk_1.a2", state: expected });
        expect(p.journal.parents()).toHaveLength(rows);
        expect(parent.outbox(release, store)).toEqual(sealed);
      });
    }
    await openedByOlder(parent.path, (release, store, journal) => {
      const p = parent.coordinator(release, store, journal);
      recover(p);
      expect(p.cancel("tsk_1", "cancelled")).toBe(true);
      expect(retryRow(p).state).toBe("cancelling");
    });
  }, 120_000);

  const settlements: [string, (parent: ReturnType<typeof parentSide>, p: Subtasks, free: () => void) => void, string,
    string | undefined][] = [
    ["its expiry", (parent, p) => { parent.clock.at += 8 * DAY; p.tick(); }, "not_started", "expired"],
    ["a missing capability", (parent, _p, free) => { delete parent.targets[0]!.worktreeBaseExact; free(); }, "not_started",
      "unsupported_target"],
    ["a read-only parent", (parent, _p, free) => { parent.env.parentMode = "read_only"; free(); }, "not_started", "read_only"],
    ["a preflight failure", (parent, _p, free) => { parent.env.seal = true; free(); }, "not_started", "too_large"],
    ["a user cancel", (_parent, p) => { p.cancel("tsk_1", "cancelled"); }, "cancelled", undefined],
  ];
  for (const [name, settle, expected, reason] of settlements) {
    test(`after ${name} settles it, an older build recovers, refreshes cards and deletes the thread`, async () => {
      const parent = parentSide();
      parent.queued();
      parent.release((p, free) => {
        settle(parent, p, free);
        expect([retryRow(p).state, retryRow(p).outcome?.reason]).toEqual([expected, reason]);
      });
      await openedByOlder(parent.path, (release, store, journal) => {
        const p = parent.coordinator(release, store, journal);
        recover(p);
        expect(retryRow(p).state).toBe(expected as never);
        p.retryCard(retryRow(p));
        p.refreshRetryCards(parent.sender.device);
        release.purgeThreadLocal(store, { forgetThreadKeys: () => {} } as never, parent.parentThread, undefined, () => {});
        expect(p.journal.parents()).toEqual([]);
        recover(p);
      });
    }, 60_000);
  }

  test("after the parent thread is deleted, an older build recovers over the rest", async () => {
    const parent = parentSide();
    parent.queued();
    parent.release((p, _free, store) => {
      CURRENT.purgeThreadLocal(store, { forgetThreadKeys: () => {} } as never, parent.parentThread, undefined, () => {});
      expect(p.journal.parents()).toEqual([]);
    });
    await openedByOlder(parent.path, (release, store, journal) => recover(parent.coordinator(release, store, journal)));
  }, 60_000);
});

// ── the target ────────────────────────────────────────────────────────────────────────────────────────────────────

const parentMachine = { role: "machine", device: "dev_parent" } as const;
const clientDevice = { role: "client", device: "dev_client" } as const;

/** One target's store with a received exact attempt, in the given requested mode. */
function targetSide(mode = "approval_required") {
  const path = join(dir, "state.db");
  const clock = { at: 1_000 };
  const policy = {
    activeMachine: () => true, activeClient: (device: string) => device === clientDevice.device,
    projectDirectory: () => "/fixture", supportedRuntime: (runtime: string) => runtime === "codex",
    runtimeCap: () => undefined, profileEnabled: () => true,
  };
  const coordinator = (release: Release, journal: SubtaskJournal) =>
    new release.Subtasks("dev_child", journal, () => clock.at, policy);
  let n = 0;
  const act = <T>(work: (p: Subtasks, store: DaemonStore) => T): T => {
    const store = new DaemonStore(new SqliteEventLog(path));
    try { return work(coordinator(CURRENT, new SubtaskJournal(store.log.db)), store); } finally { store.close(); }
  };
  const body = {
    task: "tsk_t", attempt: "tsk_t.a2", parentThread: "thr_parent", parentRun: "run_parent", target: "dev_child",
    runtime: "codex", project: "prj_test", mode, text: "Synthetic retried task", refs: [], attachments: [],
    childKey: { thread: "thr_child", nonce: b64u(new Uint8Array(16).fill(1)), key: "k1", secret: b64u(new Uint8Array(32).fill(1)) },
    workspace: "worktree", base: BASE, orchestrationVersion: 3, notAfter: DAY,
  };
  const receive = (decision: "accept" | "ask" = "accept") => act(p => {
    p.receiveCommand(clientDevice, `cmd_policy_${++n}`, { op: "policy_set", source: "default", decision, maxMode: "auto",
      projects: "all", runtimes: "all", ifRevision: p.journal.policyRevision() });
    p.receiveCommand(parentMachine, "cmd_spawn", { op: "task_spawn", ...body });
    expect(p.journal.target("tsk_t.a2")).toMatchObject({ state: decision === "ask" ? "pending_policy" : "requested",
      exactStart: true });
  });
  const claim = (p: Subtasks) => {
    const token = p.connect();
    p.mailboxEnd(token);
    return { token, start: p.claimStart(token) };
  };
  const row = (p: Subtasks) => p.journal.target("tsk_t.a2")!;
  return { path, clock, receive, act, claim, row, coordinator, body };
}

describe("a target with an exact attempt not yet handed off", () => {
  const held: [string, (target: ReturnType<typeof targetSide>) => void][] = [
    ["requested", target => target.receive()],
    ["awaiting policy", target => target.receive("ask")],
    ["claimed", target => { target.receive(); target.act(p => { target.claim(p); }); }],
    ["deferred", target => {
      target.receive();
      target.act(p => { const { token, start } = target.claim(p); p.releaseUnstarted(token, start!); });
    }],
  ];
  for (const [name, set] of held) {
    test(`is refused while ${name}, also after a restart`, async () => {
      const target = targetSide();
      set(target);
      await refusedByOlder(target.path);
      target.act(p => { expect(p.journal.targets()).toHaveLength(1); });
      expect(state(target.path)).toEqual({ version: LOCAL_STATE_VERSION, names: NAMED });
    }, 60_000);
  }

  /** What an older build does with a target store after a release: recovery claims nothing and provisions nothing. */
  const recoveredByOlder = async (target: ReturnType<typeof targetSide>,
    check: (p: Subtasks, release: Release, store: DaemonStore) => void = () => {}) => {
    await openedByOlder(target.path, (release, store, journal) => {
      const p = target.coordinator(release, journal);
      p.tick();
      expect(target.claim(p).start).toBeNull();
      expect(p.pendingInterrupts()).toEqual([]);
      check(p, release, store);
    });
  };

  const settlements: [string, (target: ReturnType<typeof targetSide>) => void][] = [
    ["not_started", target => {
      target.receive();
      target.act(p => {
        const { start } = target.claim(p);
        p.runtimeState(start!, { ...start!.id, state: "not_started", reason: "conflict" });
      });
    }],
    ["declined", target => {
      target.receive("ask");
      target.act(p => {
        const offer = target.row(p).policyOffer!.data;
        p.receiveCommand(clientDevice, "cmd_decide", { op: "task_decide", task: "tsk_t", attempt: "tsk_t.a2",
          request: offer.request, spawnDigest: offer.spawnDigest, decision: "decline" });
      });
    }],
    ["cancelled", target => {
      target.receive();
      target.act(p => { p.receiveCommand(parentMachine, "cmd_cancel",
        { op: "task_cancel", task: "tsk_t", attempt: "tsk_t.a2", reason: "cancelled" }); });
    }],
  ];
  for (const [outcome, settle] of settlements) {
    for (const mode of ["read_only", "approval_required", "auto_edit", "full_access"]) {
      test(`after it ends ${outcome} (${mode}), an older build recovers and deletes the thread`, async () => {
        const target = targetSide(mode);
        settle(target);
        target.act(p => { expect(target.row(p).state).toBe(outcome as never); });
        await recoveredByOlder(target, (p, release, store) => {
          expect(target.row(p).state).toBe(outcome as never);
          release.purgeThreadLocal(store, { forgetThreadKeys: () => {} } as never, "thr_parent", undefined, () => {});
          expect(p.journal.targets()).toEqual([]);
        });
      }, 60_000);
    }
  }

  for (const [name, run] of [["before the runtime started", false], ["with a run recorded", true]] as const) {
    test(`after the start handoff ${name}, an older build never claims it again and can cancel or lose it`, async () => {
      const target = targetSide();
      target.receive();
      target.act(p => {
        const { token, start } = target.claim(p);
        expect(p.beginStart(token, start!)).toBe(true);
        if (run) expect(p.runtimeStarted(start!, "run_child", "gen_child")).toBe(true);
      });
      const expected = run ? "running" : "accepted";
      // A cancellation is recorded and, with a run, reconciled by an interrupt.
      await openedByOlder(target.path, (release, _store, journal) => {
        const p = target.coordinator(release, journal);
        p.tick();
        expect(target.claim(p).start).toBeNull();
        expect(target.row(p).state).toBe(expected as never);
        p.receiveCommand(parentMachine, "cmd_cancel", { op: "task_cancel", task: "tsk_t", attempt: "tsk_t.a2", reason: "cancelled" });
        expect(target.row(p).cancellingAt).toBeDefined();
        expect(p.pendingInterrupts()).toHaveLength(run ? 1 : 0);
      });
      // A confirmed missing worktree settles it.
      await openedByOlder(target.path, (release, _store, journal) => {
        const p = target.coordinator(release, journal);
        expect(p.loseWorkspace({ task: "tsk_t", attempt: "tsk_t.a2" }, "thr_child")).toBe(true);
        expect(target.row(p)).toMatchObject({ state: run ? "failed" : "cancelled", outcome: { reason: "worktree_missing" } });
      });
    }, 60_000);
  }

  test("after its thread is deleted, an older build recovers over the rest", async () => {
    const target = targetSide();
    target.receive();
    target.act((_p, store) => {
      CURRENT.purgeThreadLocal(store, { forgetThreadKeys: () => {} } as never, "thr_parent", undefined, () => {});
    });
    await recoveredByOlder(target, p => expect(p.journal.targets()).toEqual([]));
  }, 60_000);

  test("the digest of the received body is what an older build's replay compares", () => {
    const target = targetSide();
    target.receive();
    expect(target.act(p => target.row(p).spawnDigest)).toBe(commandDigest({ op: "task_spawn", ...target.body }));
  });
});
