// User retries of subtasks that run in their own worktree (protocol §§8.4.1, 8.8), through a daemon on a real
// repository.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addEntry, createDevice, deviceSigner, joinRequest } from "@bosun/identity";
import { parseTaskRetry, ProtocolError, resultCommandId, WORKSPACE_ITEM } from "@bosun/protocol";
import type { Bosund } from "../bosund.ts";
import { CommandError } from "../commands.ts";
import { presentFences } from "../local-fences.ts";
import { ProfileRefusal } from "../profiles.ts";
import type { InitialObservation, Workspaces } from "../projects/workspaces.ts";
import { StaticProjectRegistry } from "../projects.ts";
import type { DaemonStore } from "../store.ts";
import { fixture, TestClient, until, type Fixture } from "../testing/e2e.ts";
import { watchFenceBoundary } from "../testing/fence-boundary.ts";
import {
  childTurn, decodeReply, fixtureGit, fixtureRepo, providerFailure, retryBody, scriptedAdapters, spawnWorktreeChild, taskCard, worktreeTasks,
  type ScriptedAdapters, type Turn,
} from "../testing/worktree-tasks.ts";
import { ThreadRuntime } from "../thread.ts";
import type { TaskTarget } from "./tools.ts";

watchFenceBoundary();

test("an ordinary spawn with an uppercase full base starts at that commit and offers no retry", async () => {
  const f = await fixture({ signedRelay: true });
  const adapters = scriptedAdapters();
  try {
    const { bosund, store, thread, parentTurn, commit } = await worktreeTasks(f, adapters);
    const { machines } = decodeReply(await parentTurn.taskMcp!.call("list_targets", {}, 9, new AbortController().signal));
    expect(machines[0]).toMatchObject({ worktreeWorkspace: true });
    expect(machines[0]).not.toHaveProperty("worktreeBaseExact");
    const { task, attempt } = await spawnWorktreeChild(f, parentTurn, { workspace: "worktree", base: commit.toUpperCase() });
    const running = await taskCard(f, thread, task, card => card.data.state === "running", "running child");
    const turn = await childTurn(adapters, running);
    expect(bosund.subtasks.journal.target(attempt)).toMatchObject({ isolated: { base: commit.toUpperCase() } });
    const row = store.log.db.query<{ data: string }, [string]>("SELECT data FROM isolated_workspaces WHERE id = ?")
      .get(running.data.childThread as string)!;
    expect(JSON.parse(row.data)).toMatchObject({ requestedBase: commit.toUpperCase(), baseCommit: commit });
    turn.finish({ status: "failed", failure: providerFailure });
    const failed = await taskCard(f, thread, task, card => card.data.state === "failed", "failed child");
    await Bun.sleep(100);
    expect(f.client.latest(thread, record => record.item === task)!.data.retry).toBeUndefined();
    expect(failed.data.retry).toBeUndefined();
    await until(() => !!bosund.subtasks.parent(task)?.outcome, 3_000, "settled");
  } finally {
    await f.cleanup();
  }
}, 30_000);

type Daemon = Awaited<ReturnType<typeof worktreeTasks>>;
type Internal = {
  threads: Map<string, ThreadRuntime>;
  workspaces: Workspaces;
  taskRelaySession: number;
  wakeTasks(): void;
};
const internal = (bosund: Bosund) => bosund as unknown as Internal;

const row = (store: DaemonStore, workspace: string) => {
  const found = store.log.db.query<{ data: string }, [string]>("SELECT data FROM isolated_workspaces WHERE id = ?").get(workspace);
  return found ? JSON.parse(found.data) as { path: string; gitDir?: string; baseCommit: string; branch: string } : undefined;
};

/** A worktree child that ended failed, with its retry offered. `leave` changes its tree before it ends. */
async function failedChild(f: Fixture, adapters: ScriptedAdapters, daemon: Daemon, leave?: (path: string) => Promise<void>) {
  const { task, attempt } = await spawnWorktreeChild(f, daemon.parentTurn);
  const running = await taskCard(f, daemon.thread, task, card => card.data.state === "running", "running child");
  const child = running.data.childThread as string;
  const turn = await childTurn(adapters, running);
  const path = row(daemon.store, child)!.path;
  await leave?.(path);
  turn.finish({ status: "failed", failure: providerFailure });
  const failed = await taskCard(f, daemon.thread, task, card => card.data.state === "failed" && !!card.data.retry, "retry card");
  return { task, attempt, child, path, failed };
}

/** Send the retry and return the card of the new attempt once it reaches `state`. */
async function retryTo(f: Fixture, daemon: Daemon, old: Awaited<ReturnType<typeof failedChild>>, state: string) {
  expect(await f.client.call(retryBody(old.failed))).toMatchObject({ outcome: "accepted" });
  return taskCard(f, daemon.thread, old.task, card => card.data.attempt === `${old.task}.a2` && card.data.state === state,
    `retried attempt ${state}`);
}

const nextChild = (daemon: Daemon, task: string) => daemon.bosund.subtasks.journal.target(`${task}.a2`)!;

/** Run `fn` with a daemon whose parent turn is open on a real repository. */
async function scenario(fn: (f: Fixture, adapters: ScriptedAdapters, daemon: Daemon) => Promise<void>,
  options: Parameters<typeof worktreeTasks>[2] = {}) {
  const f = await fixture({ signedRelay: true });
  const adapters = scriptedAdapters();
  try {
    await fn(f, adapters, await worktreeTasks(f, adapters, options));
  } finally {
    await f.cleanup();
  }
}

/** Everything of the ended attempt's worktree that a retry must leave as it was. */
async function snapshot(daemon: Daemon, child: string) {
  // The size is only as new as the last look at the tree, which can come after this. The files themselves are compared below.
  const { bytes: _measured, ...workspace } = row(daemon.store, child)! as NonNullable<ReturnType<typeof row>> & { bytes?: number };
  const read = (file: string) => new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
  return {
    workspace,
    files: (readdirSync(workspace.path, { recursive: true }) as string[]).sort()
      .filter(name => statSync(join(workspace.path, name)).isFile()).map(name => [name, read(join(workspace.path, name))]),
    index: read(join(workspace.gitDir!, "index")),
    head: await fixtureGit(workspace.path, "rev-parse", "HEAD"),
    branch: await fixtureGit(daemon.repo, "rev-parse", `refs/heads/${workspace.branch}`),
    stash: await fixtureGit(daemon.repo, "stash", "list"),
  };
}

const leaveWork = async (path: string) => {
  writeFileSync(join(path, "tracked.txt"), "stashed work");
  await fixtureGit(path, "stash", "push", "-q");
  writeFileSync(join(path, "tracked.txt"), "uncommitted work");
  writeFileSync(join(path, "untracked.txt"), "new file");
};

for (const format of ["sha1", "sha256"] as const) {
  test(`a retry starts in a new worktree at the original base and leaves the ended one as it was (${format})`, async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon, leaveWork);
      await until(() => daemon.store.item(old.child, WORKSPACE_ITEM)?.data.state === "kept", 5_000, "ended tree kept");
      expect(parseTaskRetry(old.failed.data.retry).action).toMatchObject({ workspace: "worktree", base: daemon.commit });
      const before = await snapshot(daemon, old.child);
      // The project moved on meanwhile; the retry still starts at the signed base.
      await fixtureGit(daemon.repo, "commit", "--allow-empty", "-qm", "Moved on");

      const next = await retryTo(f, daemon, old, "running");
      expect(next.data).toMatchObject({ supersedes: old.attempt });
      const child = next.data.childThread as string;
      expect(child).not.toBe(old.child);
      const turn = await childTurn(adapters, next);
      const workspace = row(daemon.store, child)! as NonNullable<ReturnType<typeof row>> & { bytes?: number };
      expect(workspace).toMatchObject({ baseCommit: daemon.commit, branch: `bosun/${child}`, requestedBase: daemon.commit });
      expect(await fixtureGit(workspace.path, "rev-parse", "HEAD")).toBe(daemon.commit);
      expect(await fixtureGit(workspace.path, "status", "--porcelain")).toBe("");
      expect(nextChild(daemon, old.task)).toMatchObject({ exactStart: true, startHandoff: true });
      expect(presentFences(daemon.store.log.db)).toEqual([]);
      turn.finish();
      await taskCard(f, daemon.thread, old.task, card => card.data.state === "done", "retried child done");
      expect(await snapshot(daemon, old.child)).toEqual(before);
    }, { format });
  }, 40_000);
}

describe("the final check, after the runtime session is prepared", () => {
  const cases: [string, (cwd: string) => Promise<void>, string][] = [
    ["a tracked edit", async cwd => { writeFileSync(join(cwd, "tracked.txt"), "changed"); }, "conflict"],
    ["an untracked file", async cwd => { writeFileSync(join(cwd, "new.txt"), "new"); }, "conflict"],
    ["a clean checkout at another commit", async cwd => {
      await fixtureGit(cwd, "commit", "--allow-empty", "-qm", "Outside");
    }, "conflict"],
    ["a registration rewritten", async cwd => { writeFileSync(join(cwd, ".git"), `gitdir: ${join(cwd, "elsewhere")}\n`); }, "conflict"],
    ["a hidden index entry", async cwd => { await fixtureGit(cwd, "update-index", "--skip-worktree", "--", "tracked.txt"); }, "unavailable"],
    ["a deleted tree", async cwd => { rmSync(cwd, { recursive: true, force: true }); }, "conflict"],
  ];
  for (const [name, change, reason] of cases) {
    test(`${name} ends the attempt not_started with ${reason}, before any handoff`, async () => {
      await scenario(async (f, adapters, daemon) => {
        const old = await failedChild(f, adapters, daemon);
        let prepared = "";
        adapters.hooks.preparing = async (_thread, cwd) => { prepared = cwd; await change(cwd); };
        const card = await retryTo(f, daemon, old, "not_started");
        expect(prepared).not.toBe("");
        const target = nextChild(daemon, old.task);
        expect(target).toMatchObject({ state: "not_started", startHandoff: false, outcome: { reason } });
        expect(card.data).toMatchObject({ reason, isolation: "worktree" });
        expect(adapters.turns.get(target.childThread!)).toBeUndefined();
        // The tree is left as it is, and the retry stays spent.
        expect(existsSync(prepared)).toBe(name !== "a deleted tree");
        expect(daemon.bosund.subtasks.journal.userRetriesUsed(old.task)).toBe(1);
        await until(() => presentFences(daemon.store.log.db).length === 0, 3_000, "fence released");
      });
    }, 40_000);
  }
});

describe("the handoff of an exact attempt", () => {
  /** Watch the final check of the daemon, running `around` for each call. */
  const wrapCheck = (daemon: Daemon, around: (call: number, thread: string, check: (between?: InitialObservation) => Promise<void>)
    => Promise<void>) => {
    const workspaces = internal(daemon.bosund).workspaces;
    const original = workspaces.verifyInitial.bind(workspaces);
    let calls = 0;
    workspaces.verifyInitial = (id, options) => around(++calls, id, between => original(id, { ...options, ...(between && { between }) }));
    return () => calls;
  };

  test("runs adapter preparation, then the final check, then the guard and the handoff with nothing awaited after it", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      const order: string[] = [];
      adapters.hooks.preparing = async () => { order.push("prepare"); };
      adapters.hooks.starting = async () => { order.push("start"); };
      let handedOffByThen: unknown;
      wrapCheck(daemon, async (_call, _thread, check) => {
        order.push("check");
        await check(after => {
          if (after !== "index") return;
          // A macrotask queued at the last observation runs only after the handoff has committed.
          setImmediate(() => { handedOffByThen = nextChild(daemon, old.task).startHandoff; });
        });
        order.push("checked");
      });
      await retryTo(f, daemon, old, "running");
      expect(order).toEqual(["prepare", "check", "checked", "start"]);
      await until(() => handedOffByThen !== undefined, 1_000, "macrotask");
      expect(handedOffByThen).toBe(true);
    });
  }, 40_000);

  const deferrals: [string, (daemon: Daemon, thread: string) => () => void][] = [
    ["a run already active", (daemon, thread) => {
      const adapter = internal(daemon.bosund).threads.get(thread)!.currentAdapter!;
      const active = Object.getOwnPropertyDescriptor(adapter, "activeRunId")!;
      Object.defineProperty(adapter, "activeRunId", { configurable: true, get: () => "run_other" });
      return () => { Object.defineProperty(adapter, "activeRunId", active); };
    }],
    ["a session replacement", (daemon, thread) => {
      daemon.store.atomic(() => daemon.store.setSessionReplacement(thread, { native: "native" } as never));
      return () => daemon.store.atomic(() => daemon.store.setSessionReplacement(thread, null));
    }],
    ["a closed adapter", (daemon, thread) => {
      void internal(daemon.bosund).threads.get(thread)!.currentAdapter!.close();
      return () => {};
    }],
    ["a locked thread", (daemon, thread) => {
      const runtime = internal(daemon.bosund).threads.get(thread) as unknown as { locked: string | null };
      runtime.locked = "itm_other";
      return () => { runtime.locked = null; };
    }],
  ];
  for (const [name, disturb] of deferrals) {
    test(`${name} during preparation releases the claim, and the next one checks again`, async () => {
      await scenario(async (f, adapters, daemon) => {
        const old = await failedChild(f, adapters, daemon);
        const claims: unknown[] = [];
        let restore = () => {};
        const calls = wrapCheck(daemon, async (call, thread, check) => {
          claims.push(nextChild(daemon, old.task).startClaim);
          await check();
          if (call === 1) {
            restore = disturb(daemon, thread);
            // The deferral is seen as soon as the check returns; the cause then goes away before the next claim.
            setTimeout(restore, 100);
          }
        });
        const next = await retryTo(f, daemon, old, "running");
        await childTurn(adapters, next);
        expect(calls()).toBe(2);
        expect(claims[0]).not.toBe(claims[1]);
        expect(adapters.turns.get(next.data.childThread as string)).toHaveLength(1);
      });
    }, 40_000);
  }

  test("a ticket consumed without a settlement is claimed again", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      const calls = wrapCheck(daemon, async (call, _thread, check) => {
        await check();
        if (call > 1) return;
        const journal = daemon.bosund.subtasks.journal;
        const target = journal.target(`${old.task}.a2`)!;
        // `beginStart` deletes the ticket before it finds the row differs from the claim.
        journal.putTarget({ ...target, effectiveMode: "read_only" });
        setTimeout(() => journal.putTarget({ ...journal.target(target.attempt)!, effectiveMode: target.effectiveMode! }), 100);
      });
      await childTurn(adapters, await retryTo(f, daemon, old, "running"));
      expect(calls()).toBe(2);
    });
  }, 40_000);

  test("a launch whose attempt was claimed again records nothing, releases nothing and delays nothing", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      const first = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const calls = wrapCheck(daemon, async (call, _thread, check) => {
        if (call > 1) return check();
        await first.promise;
        try { await check(); } finally { setTimeout(() => finished.resolve(), 200); }
      });
      expect(await f.client.call(retryBody(old.failed))).toMatchObject({ outcome: "accepted" });
      await until(() => calls() === 1, 5_000, "first launch holding");
      // A renewed relay session starts with no tickets, so the attempt is claimed again.
      const daemonInternal = internal(daemon.bosund);
      const token = daemon.bosund.subtasks.connect();
      daemon.bosund.subtasks.mailboxEnd(token);
      daemonInternal.taskRelaySession = token;
      daemonInternal.wakeTasks();
      await taskCard(f, daemon.thread, old.task, card => card.data.attempt === `${old.task}.a2` && card.data.state === "running",
        "newer launch running");
      const settled = structuredClone(nextChild(daemon, old.task));
      first.resolve();
      await finished.promise;
      expect(nextChild(daemon, old.task)).toEqual(settled);
      expect(adapters.turns.get(settled.childThread!)).toHaveLength(1);
      expect((daemon.bosund as unknown as { childFolderRetry: Map<string, number> }).childFolderRetry.size).toBe(0);
    });
  }, 40_000);

  test("a folder that stays unreadable defers until the spawn expires", async () => {
    const clock = { skew: 0 };
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      const workspaces = internal(daemon.bosund).workspaces;
      const provision = workspaces.provision.bind(workspaces);
      let launches = 0;
      workspaces.provision = async () => { launches++; throw new CommandError("not_readable"); };
      expect(await f.client.call(retryBody(old.failed))).toMatchObject({ outcome: "accepted" });
      await until(() => launches >= 2, 10_000, "a second try after the delay");
      expect(nextChild(daemon, old.task)).toMatchObject({ state: "accepted", startHandoff: false });
      expect(presentFences(daemon.store.log.db).map(entry => entry.name)).toEqual(["retry_exact_base"]);
      clock.skew = 8 * 24 * 60 * 60 * 1_000;
      await until(() => nextChild(daemon, old.task).state === "not_started", 10_000, "expired");
      expect(nextChild(daemon, old.task).outcome).toMatchObject({ reason: "expired" });
      expect(presentFences(daemon.store.log.db)).toEqual([]);
      workspaces.provision = provision;
    }, { clock });
  }, 40_000);

  test("a base that is gone by the retry ends invalid_base before any worktree", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      // The object is removed from the target's repository, as a prune would.
      await fixtureGit(daemon.repo, "commit", "--allow-empty", "-qm", "Keeps main");
      const object = join(daemon.repo, ".git/objects", daemon.commit.slice(0, 2), daemon.commit.slice(2));
      rmSync(object, { force: true });
      await retryTo(f, daemon, old, "not_started");
      const target = nextChild(daemon, old.task);
      expect(target.outcome).toMatchObject({ reason: "invalid_base" });
      expect(row(daemon.store, target.childThread!)).toBeUndefined();
    });
  }, 40_000);
});

describe("the parent of a retry", () => {
  test("a failure while applying spends nothing and holds no name, and the same command replays that answer", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      const db = daemon.store.log.db;
      db.run(`CREATE TRIGGER fail_retry BEFORE INSERT ON subtask_user_retry BEGIN SELECT RAISE(ABORT, 'synthetic'); END`);
      const body = retryBody(old.failed);
      const refused = await f.client.call(body);
      expect(refused).toMatchObject({ outcome: "rejected", reason: "internal_error" });
      expect(daemon.bosund.subtasks.journal.userRetriesUsed(old.task)).toBe(0);
      expect(presentFences(db)).toEqual([]);
      db.run("DROP TRIGGER fail_retry");
      await f.client.command(body, { id: refused.id });
      await Bun.sleep(200);
      expect(daemon.bosund.subtasks.parent(old.task)).toMatchObject({ attempt: old.attempt, state: "failed" });
      // A new command is a new decision. Sending it twice starts one attempt.
      const accepted = await f.client.call(body);
      expect(accepted).toMatchObject({ outcome: "accepted" });
      await f.client.command(body, { id: accepted.id });
      await childTurn(adapters, await taskCard(f, daemon.thread, old.task,
        card => card.data.attempt === `${old.task}.a2` && card.data.state === "running", "retried child"));
      await Bun.sleep(200);
      expect(daemon.bosund.subtasks.journal.userRetriesUsed(old.task)).toBe(1);
      expect(daemon.bosund.subtasks.journal.targets()).toHaveLength(2);
    });
  }, 40_000);

  test("a queued retry keeps its approval across a daemon restart and is sealed as version 3 when a slot frees", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      const busy = await spawnWorktreeChild(f, daemon.parentTurn, { isolation: "worktree" }, 2);
      await childTurn(adapters, await taskCard(f, daemon.thread, busy.task, card => card.data.state === "running", "busy child"));
      expect(await f.client.call(retryBody(old.failed))).toMatchObject({ outcome: "accepted" });
      expect(daemon.bosund.subtasks.parent(old.task)).toMatchObject({ attempt: `${old.task}.a2`, state: "queued" });
      const approved = structuredClone(daemon.bosund.subtasks.journal.userRetry(`${old.task}.a2`)!);
      expect(presentFences(daemon.store.log.db).map(entry => entry.name)).toEqual(["retry_exact_base"]);

      await daemon.bosund.stop();
      daemon.store.close();
      const restarted = await daemon.start();
      expect(presentFences(restarted.store.log.db).map(entry => entry.name)).toEqual(["retry_exact_base"]);
      expect(restarted.bosund.subtasks.journal.userRetry(`${old.task}.a2`)).toEqual(approved);
      expect(await f.client.call({ op: "task_cancel", thread: daemon.thread, task: busy.task, attempt: busy.attempt,
        origin: "user" })).toMatchObject({ outcome: "accepted" });
      // The interrupted child cannot confirm its stop here, so the slot is freed by what its target records.
      await until(() => restarted.bosund.subtasks.journal.target(busy.attempt)!.cancellingAt !== undefined, 5_000, "cancel");
      restarted.bosund.subtasks.loseWorkspace({ task: busy.task, attempt: busy.attempt },
        restarted.bosund.subtasks.journal.target(busy.attempt)!.childThread!);
      internal(restarted.bosund).wakeTasks();
      await until(() => restarted.bosund.subtasks.journal.target(`${old.task}.a2`)?.startHandoff === true, 15_000, "dispatched");
      expect(restarted.bosund.subtasks.journal.target(`${old.task}.a2`)).toMatchObject({ exactStart: true });
      expect(restarted.bosund.subtasks.parent(old.task)!.state).not.toBe("queued");
      expect(restarted.bosund.subtasks.journal.userRetriesUsed(old.task)).toBe(1);
      expect(presentFences(restarted.store.log.db)).toEqual([]);
    }, { maxActiveChildren: 1 });
  }, 60_000);

  test("the card is withdrawn and offered again as the target's flags change", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      const offered = () => f.client.latest(daemon.thread, record => record.item === old.task)!.data.retry !== undefined;
      const publish = () => (daemon.bosund as unknown as { publishInventory(): void }).publishInventory();
      delete daemon.target.worktreeBaseExact;
      publish();
      await until(() => !offered(), 5_000, "offer withdrawn");
      daemon.target.worktreeBaseExact = true;
      publish();
      await until(offered, 5_000, "offer back");
    });
  }, 40_000);

  test("a target that rejects the sealed version-3 spawn ends the attempt unsupported_target", async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    const adapters = scriptedAdapters();
    const target = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    try {
      const repo = join(f.dir, "repo");
      await fixtureRepo(repo);
      const peer: TaskTarget = {
        device: f.peer.device, name: "Target", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
        worktreeWorkspace: true, worktreeBaseExact: true,
        runtimes: [{ id: "claude", models: ["test/model"], loggedIn: true, limited: false }],
        projects: [{ id: "prj_child", name: "Child" }], defaultModels: { claude: "test/model" },
      };
      const daemon = await f.bosund({ openAdapter: adapters.openAdapter, projects: new StaticProjectRegistry([
        { id: f.project.id, path: repo }]), taskMcp: { cap: () => "full_access", targets: () => [peer] } });
      await target.connect();
      const thread = await f.createThread("claude", { mode: "full_access" });
      expect(await f.client.call({ op: "send", thread, text: "Delegate", delivery: "new" })).toMatchObject({ outcome: "accepted" });
      await until(() => (adapters.turns.get(thread)?.length ?? 0) === 1, 3_000, "parent turn");
      const { task, attempt } = decodeReply(await adapters.turns.get(thread)![0]!.taskMcp!.call("spawn_task", {
        target: f.peer.device, project: "prj_child", runtime: "claude", text: "Remote synthetic task", isolation: "worktree" },
      1, new AbortController().signal)) as { task: string; attempt: string };
      for (const ack of [{ state: "accepted" }, { state: "running", run: "run_child" },
        { state: "failed", failure: providerFailure }]) {
        expect(await target.call({ op: "task_ack", task, attempt, ...ack })).toMatchObject({ outcome: "accepted" });
      }
      const failed = await taskCard(f, thread, task, card => card.data.state === "failed" && !!card.data.retry, "retry card");
      expect(await f.client.call(retryBody(failed))).toMatchObject({ outcome: "accepted" });
      const sealed = daemon.bosund.subtasks.parent(task)!;
      const replyTo = sealed.spawnCommand;
      await target.command({ op: "command_result", replyTo, outcome: "rejected", reason: "invalid", at: Date.now() },
        { id: resultCommandId({ from: f.machine.device, to: f.peer.device, id: replyTo }) });
      const card = await taskCard(f, thread, task,
        card => card.data.attempt === `${task}.a2` && card.data.state === "not_started", "rejected attempt");
      expect(card.data).toMatchObject({ reason: "unsupported_target", isolation: "worktree" });
      expect(daemon.bosund.subtasks.journal.userRetriesUsed(task)).toBe(1);
      expect(daemon.store.log.db.query("SELECT state FROM ref_task_attempts WHERE task = ?").get(task))
        .toEqual({ state: "not_started" });
      const edge = (daemon.bosund as unknown as { deletionGraph(): { child: string; settled: boolean }[] })
        .deletionGraph().find(entry => entry.child === sealed.childThread);
      expect(edge?.settled).toBe(true);
    } finally {
      target.disconnect();
      await f.cleanup();
    }
  }, 60_000);

  test("a target rejection with a newer checkpoint is kept unacked until devices sync and then settles", async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    const adapters = scriptedAdapters();
    const target = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    try {
      const repo = join(f.dir, "repo");
      await fixtureRepo(repo);
      const peer: TaskTarget = {
        device: f.peer.device, name: "Target", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
        worktreeWorkspace: true, worktreeBaseExact: true,
        runtimes: [{ id: "claude", models: ["test/model"], loggedIn: true, limited: false }],
        projects: [{ id: "prj_child", name: "Child" }], defaultModels: { claude: "test/model" },
      };
      const startDaemon = () => f.bosund({ openAdapter: adapters.openAdapter, projects: new StaticProjectRegistry([
        { id: f.project.id, path: repo }]), taskMcp: { cap: () => "full_access", targets: () => [peer] } });
      const daemon = await startDaemon();
      await target.connect();
      const thread = await f.createThread("claude", { mode: "full_access" });
      expect(await f.client.call({ op: "send", thread, text: "Delegate", delivery: "new" })).toMatchObject({ outcome: "accepted" });
      await until(() => (adapters.turns.get(thread)?.length ?? 0) === 1, 3_000, "parent turn");
      const { task, attempt } = decodeReply(await adapters.turns.get(thread)![0]!.taskMcp!.call("spawn_task", {
        target: f.peer.device, project: "prj_child", runtime: "claude", text: "Remote synthetic task", isolation: "worktree" },
      1, new AbortController().signal)) as { task: string; attempt: string };
      for (const ack of [{ state: "accepted" }, { state: "running", run: "run_child" },
        { state: "failed", failure: providerFailure }]) {
        expect(await target.call({ op: "task_ack", task, attempt, ...ack })).toMatchObject({ outcome: "accepted" });
      }
      const failed = await taskCard(f, thread, task, card => card.data.state === "failed" && !!card.data.retry, "retry card");
      expect(await f.client.call(retryBody(failed))).toMatchObject({ outcome: "accepted" });
      const sealed = daemon.bosund.subtasks.parent(task)!;
      const replyTo = sealed.spawnCommand;

      // Stamp the target's rejection with a device-list entry the parent has not seen yet.
      const extra = addEntry(f.client.list, deviceSigner(f.client.keys),
        joinRequest(createDevice("client"), f.client.list.account), Date.now());
      f.client.list.append(extra);
      await target.command({ op: "command_result", replyTo, outcome: "rejected", reason: "invalid", at: Date.now() },
        { id: resultCommandId({ from: f.machine.device, to: f.peer.device, id: replyTo }) });
      await Bun.sleep(300);
      expect(daemon.bosund.subtasks.parent(task)?.state).toBe("requested");

      // Once the missing entry reaches the relay and the parent reconnects, the unacked rejection is redelivered and settles it.
      await daemon.bosund.stop();
      daemon.store.close();
      await f.client.publish(extra);
      const restarted = await startDaemon();
      const card = await taskCard(f, thread, task,
        card => card.data.attempt === `${task}.a2` && card.data.state === "not_started", "redelivered rejection");
      expect(card.data).toMatchObject({ reason: "unsupported_target", isolation: "worktree" });
      expect(restarted.bosund.subtasks.parent(task)).toMatchObject({ state: "not_started", proof: "target_ack" });
    } finally {
      target.disconnect();
      await f.cleanup();
    }
  }, 60_000);
});

describe("a start that the runtime refuses", () => {
  for (const [name, entry] of [["not installed", { installed: false }], ["signed out", { installed: true, login: "logged_out" }]] as const) {
    test(`with the runtime ${name} names no failed start for an exact attempt`, async () => {
      await scenario(async (f, adapters, daemon) => {
        const old = await failedChild(f, adapters, daemon);
        const options = (daemon.bosund as unknown as { opts: { discovery?: unknown } }).opts;
        options.discovery = { inventory: { inventory: () => [{ id: "claude", ...entry }] } };
        adapters.hooks.refuse = () => "provider_error";
        try {
          await retryTo(f, daemon, old, "not_started");
        } finally {
          delete options.discovery;
        }
        expect(nextChild(daemon, old.task).outcome).toEqual({ task: old.task, attempt: `${old.task}.a2`, state: "not_started",
          reason: "runtime_unavailable" });
      });
    }, 40_000);
  }

  test("is not_started runtime_unavailable with no startFailure, and the retry stays spent", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      adapters.hooks.refuse = () => "provider_error";
      await retryTo(f, daemon, old, "not_started");
      const target = nextChild(daemon, old.task);
      expect(target.outcome).toEqual({ task: old.task, attempt: `${old.task}.a2`, state: "not_started",
        reason: "runtime_unavailable" });
      expect(daemon.bosund.subtasks.parent(old.task)!.outcome).not.toHaveProperty("startFailure");
      expect(daemon.bosund.subtasks.parent(old.task)).toMatchObject({ attempt: `${old.task}.a2`, breaker: { state: "closed" } });
      expect(daemon.bosund.subtasks.journal.userRetriesUsed(old.task)).toBe(1);
    });
  }, 40_000);

  test("by the profile gate is not_started runtime_not_allowed", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      // The writer gate runs on every open of a runtime session; here it refuses the child's.
      const gate = ThreadRuntime.prototype as unknown as { profileRefusal(): ProfileRefusal | undefined };
      const original = gate.profileRefusal;
      gate.profileRefusal = function (this: ThreadRuntime) {
        return this.info.thread === daemon.thread ? original.call(this)
          : new ProfileRefusal({ class: "permission_error", retryable: false, message: "refused" });
      };
      try {
        await retryTo(f, daemon, old, "not_started");
      } finally {
        gate.profileRefusal = original;
      }
      expect(nextChild(daemon, old.task)).toMatchObject({ outcome: { reason: "runtime_not_allowed" }, startHandoff: false });
    });
  }, 40_000);

  for (const refusal of ["transport_error", "throw"] as const) {
    test(`with an unknown result (${refusal}) records nothing, keeps the handoff and is never launched again`, async () => {
      await scenario(async (f, adapters, daemon) => {
        const old = await failedChild(f, adapters, daemon);
        let submissions = 0;
        adapters.hooks.refuse = () => { submissions++; return refusal; };
        expect(await f.client.call(retryBody(old.failed))).toMatchObject({ outcome: "accepted" });
        await until(() => submissions === 1, 5_000, "submission");
        await Bun.sleep(2_500);
        expect(submissions).toBe(1);
        expect(nextChild(daemon, old.task)).toMatchObject({ state: "accepted", startHandoff: true });
        expect(presentFences(daemon.store.log.db)).toEqual([]);
      });
    }, 40_000);
  }
});

describe("recovery of a target daemon", () => {
  const never = () => new Promise<never>(() => {});
  /** Stop the daemon where it is and start another on the same state. */
  const restart = async (daemon: Daemon) => {
    await daemon.bosund.stop();
    daemon.store.close();
    const started = await daemon.start();
    return { ...daemon, bosund: started.bosund, store: started.store, identity: started.identity };
  };
  const reached = (daemon: Daemon, task: string, state: string) =>
    until(() => daemon.bosund.subtasks.journal.target(`${task}.a2`)?.state === state, 15_000, `target ${state}`);

  /** Retry, and stop the launch at one boundary of §6.2. */
  async function crashAt(f: Fixture, adapters: ScriptedAdapters, daemon: Daemon, at: "received" | "reserved" | "recorded" |
    "threaded" | "handed off") {
    const old = await failedChild(f, adapters, daemon);
    let stopped = false;
    const workspaces = internal(daemon.bosund).workspaces;
    const hold = () => { stopped = true; return never(); };
    if (at === "received") workspaces.reserve = hold;
    if (at === "reserved") workspaces.provision = hold;
    if (at === "recorded") {
      const provision = workspaces.provision.bind(workspaces);
      workspaces.provision = async (id, launch) => { await provision(id, launch); await hold(); };
    }
    if (at === "threaded") workspaces.verifyInitial = hold;
    if (at === "handed off") adapters.hooks.starting = hold;
    expect(await f.client.call(retryBody(old.failed))).toMatchObject({ outcome: "accepted" });
    await until(() => stopped, 10_000, `stopped at ${at}`);
    adapters.hooks.starting = async () => {};
    const target = structuredClone(daemon.bosund.subtasks.journal.target(`${old.task}.a2`)!);
    return { old, child: target.childThread!, target };
  }

  for (const at of ["received", "reserved", "recorded", "threaded"] as const) {
    test(`a crash with the launch ${at} runs the launch again, checks again and starts`, async () => {
      await scenario(async (f, adapters, daemon) => {
        const { old, child, target } = await crashAt(f, adapters, daemon, at);
        expect(target).toMatchObject({ state: "accepted", startHandoff: false });
        const after = await restart(daemon);
        await until(() => adapters.turns.get(child)?.length === 1, 15_000, "child turn after restart");
        expect(nextChild(after, old.task)).toMatchObject({ startHandoff: true, exactStart: true });
        expect(await fixtureGit(row(after.store, child)!.path, "rev-parse", "HEAD")).toBe(daemon.commit);
        expect(adapters.turns.get(child)).toHaveLength(1);
      });
    }, 60_000);
  }

  test("a crash between the handoff and the runtime start is never launched again", async () => {
    await scenario(async (f, adapters, daemon) => {
      const { old, child } = await crashAt(f, adapters, daemon, "handed off");
      const after = await restart(daemon);
      await Bun.sleep(2_500);
      expect(nextChild(after, old.task)).toMatchObject({ state: "accepted", startHandoff: true });
      expect(adapters.turns.get(child)).toBeUndefined();
    });
  }, 60_000);

  test("a running attempt resumes after a restart without a new check of its tree", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      const next = await retryTo(f, daemon, old, "running");
      const child = next.data.childThread as string;
      await childTurn(adapters, next);
      // The runtime may move HEAD once it runs.
      await fixtureGit(row(daemon.store, child)!.path, "commit", "--allow-empty", "-qm", "Runtime work");
      const after = await restart(daemon);
      await Bun.sleep(1_500);
      const target = nextChild(after, old.task);
      expect(target.outcome?.reason).not.toBe("conflict");
      expect(target.state).not.toBe("not_started");
    });
  }, 60_000);

  test("a tree changed after its registration was recorded ends the next launch in conflict", async () => {
    await scenario(async (f, adapters, daemon) => {
      const { old, child } = await crashAt(f, adapters, daemon, "recorded");
      writeFileSync(join(row(daemon.store, child)!.path, "tracked.txt"), "changed");
      const after = await restart(daemon);
      await reached(after, old.task, "not_started");
      expect(nextChild(after, old.task).outcome).toMatchObject({ reason: "conflict" });
      expect(adapters.turns.get(child)).toBeUndefined();
    });
  }, 60_000);

  const missing: [string, "recorded" | "threaded" | "handed off", string, string | undefined][] = [
    ["before the child thread exists (row 2)", "recorded", "not_started", "conflict"],
    ["after the child thread exists and before the handoff (row 3)", "threaded", "not_started", "worktree_missing"],
    ["after the handoff and before the runtime started (row 4)", "handed off", "cancelled", "worktree_missing"],
  ];
  for (const [name, at, state, reason] of missing) {
    test(`a tree deleted ${name} ends ${state} ${reason}, and is not created again`, async () => {
      await scenario(async (f, adapters, daemon) => {
        const { old, child } = await crashAt(f, adapters, daemon, at);
        const path = row(daemon.store, child)!.path;
        rmSync(path, { recursive: true, force: true });
        const after = await restart(daemon);
        await reached(after, old.task, state);
        expect(nextChild(after, old.task).outcome).toMatchObject({ reason: reason! });
        expect(existsSync(path)).toBe(false);
        expect(after.store.item(child, "itm_worktree_missing") !== null).toBe(at !== "recorded");
        const card = await taskCard(f, daemon.thread, old.task,
          card => card.data.attempt === `${old.task}.a2` && card.data.state === state, `parent card ${state}`);
        expect(card.data.state).toBe(state);
        expect(presentFences(after.store.log.db)).toEqual([]);
      });
    }, 60_000);
  }

  test("a tree deleted while a launch is deferred ends in conflict without a restart (row 3)", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      const workspaces = internal(daemon.bosund).workspaces;
      const check = workspaces.verifyInitial.bind(workspaces);
      let deferred = 0;
      workspaces.verifyInitial = async (id, options) => {
        if (deferred++) return check(id, options);
        rmSync(row(daemon.store, id)!.path, { recursive: true, force: true });
        throw new CommandError("busy");
      };
      await retryTo(f, daemon, old, "not_started");
      expect(nextChild(daemon, old.task).outcome).toMatchObject({ reason: "conflict" });
    });
  }, 40_000);

  const live: [string, (f: Fixture, daemon: Daemon, task: string, child: string) => Promise<void>, string][] = [
    ["running (row 5)", async () => {}, "failed"],
    ["running with a cancellation pending (row 5)", async (f, daemon, task) => {
      expect(await f.client.call({ op: "task_cancel", thread: daemon.thread, task, attempt: `${task}.a2`, origin: "user" }))
        .toMatchObject({ outcome: "accepted" });
      await until(() => nextChild(daemon, task).cancellingAt !== undefined, 5_000, "cancellation intent");
    }, "failed"],
    ["paused (row 6)", async (_f, daemon, task, child) => {
      const target = nextChild(daemon, task);
      const id = { task, attempt: `${task}.a2` };
      expect(daemon.bosund.subtasks.runtimeState({ id, childThread: child, claim: target.startClaim!, run: target.run!,
        runtimeGen: target.runtimeGen! }, { ...id, state: "paused", reason: "usage_limit", limit: { attempt: id.attempt,
        pauseId: "pause_1", account: "acct_fixture", window: { kind: "weekly" }, resetAt: Date.now() + 100_000,
        autoResume: false, resumeAt: null, postponed: 0 } })).toBe(true);
    }, "cancelled"],
  ];
  for (const [name, reach, state] of live) {
    test(`a tree deleted while the attempt is ${name} ends ${state}`, async () => {
      await scenario(async (f, adapters, daemon) => {
        const old = await failedChild(f, adapters, daemon);
        const next = await retryTo(f, daemon, old, "running");
        const child = next.data.childThread as string;
        await childTurn(adapters, next);
        await reach(f, daemon, old.task, child);
        rmSync(row(daemon.store, child)!.path, { recursive: true, force: true });
        const after = await restart(daemon);
        await reached(after, old.task, state);
        expect(nextChild(after, old.task).outcome).toMatchObject({ reason: "worktree_missing" });
        await taskCard(f, daemon.thread, old.task, card => card.data.attempt === `${old.task}.a2` && card.data.state === state,
          `parent card ${state}`);
      });
    }, 60_000);
  }

  for (const [name, end, state] of [
    ["done (row 7)", (turn: Turn) => turn.finish(), "done"],
    ["failed (row 8)", (turn: Turn) => turn.finish({ status: "failed", failure: providerFailure }), "failed"],
  ] as const) {
    test(`a tree deleted after the attempt is ${name} changes no state`, async () => {
      await scenario(async (f, adapters, daemon) => {
        const old = await failedChild(f, adapters, daemon);
        const next = await retryTo(f, daemon, old, "running");
        const child = next.data.childThread as string;
        end(await childTurn(adapters, next));
        await reached(daemon, old.task, state);
        const before = structuredClone(nextChild(daemon, old.task));
        rmSync(row(daemon.store, child)!.path, { recursive: true, force: true });
        const after = await restart(daemon);
        await until(() => after.store.item(child, "itm_worktree_missing") !== null, 15_000, "missing tree noticed");
        expect(nextChild(after, old.task).state).toBe(state);
        expect(nextChild(after, old.task).outcome).toMatchObject({ state: before.outcome!.state });
      });
    }, 60_000);
  }

  test("a tree deleted after the attempt is not_started (row 8) changes no state", async () => {
    await scenario(async (f, adapters, daemon) => {
      const old = await failedChild(f, adapters, daemon);
      let path = "";
      adapters.hooks.preparing = async (_thread, cwd) => { path = cwd; writeFileSync(join(cwd, "new.txt"), "new"); };
      await retryTo(f, daemon, old, "not_started");
      const child = nextChild(daemon, old.task).childThread!;
      rmSync(path, { recursive: true, force: true });
      const after = await restart(daemon);
      await until(() => after.store.item(child, "itm_worktree_missing") !== null, 15_000, "missing tree noticed");
      expect(nextChild(after, old.task)).toMatchObject({ state: "not_started", outcome: { reason: "conflict" } });
    });
  }, 60_000);
});

describe("cleanup of a tree that a check left", () => {
  const settled = async (daemon: Daemon, child: string) => {
    await until(() => daemon.store.item(child, WORKSPACE_ITEM) !== null || !!row(daemon.store, child), 5_000, "workspace");
    const workspaces = internal(daemon.bosund).workspaces as unknown as { refresh(policy: "schedule"): Promise<void> };
    await workspaces.refresh("schedule");
    return row(daemon.store, child) as unknown as { cleanupBlockers?: string[]; cleaned?: unknown; path: string };
  };
  for (const [name, change, blockers] of [
    ["a dirty tree is kept for its changes", async (cwd: string) => { writeFileSync(join(cwd, "new.txt"), "new"); }, ["changes"]],
    ["a hidden flag keeps it unverified", async (cwd: string) => {
      await fixtureGit(cwd, "update-index", "--skip-worktree", "--", "tracked.txt");
    }, ["unverified"]],
  ] as const) {
    test(name, async () => {
      await scenario(async (f, adapters, daemon) => {
        const old = await failedChild(f, adapters, daemon);
        adapters.hooks.preparing = async (_thread, cwd) => change(cwd);
        await retryTo(f, daemon, old, "not_started");
        const left = await settled(daemon, nextChild(daemon, old.task).childThread!);
        expect(left.cleanupBlockers).toEqual([...blockers]);
        expect(existsSync(left.path)).toBe(true);
      });
    }, 40_000);
  }

  for (const [name, thread] of [["with a child thread", true], ["without a child thread", false]] as const) {
    test(`a clean tree at the base is cleaned after the delay ${name}`, async () => {
      const clock = { skew: 0 };
      await scenario(async (f, adapters, daemon) => {
        const old = await failedChild(f, adapters, daemon);
        const workspaces = internal(daemon.bosund).workspaces;
        const provision = workspaces.provision.bind(workspaces);
        // The check cannot complete, which leaves a clean tree at its base.
        const unavailable = () => { throw new ProtocolError("unavailable", "unavailable"); };
        if (thread) workspaces.verifyInitial = async () => unavailable();
        else workspaces.provision = async (id, launch) => { await provision(id, launch); unavailable(); };
        await retryTo(f, daemon, old, "not_started");
        const child = nextChild(daemon, old.task).childThread!;
        expect(daemon.store.item(child, "itm_thread") !== null).toBe(thread);
        expect((await settled(daemon, child)).cleaned).toBeUndefined();
        clock.skew = 3 * 60 * 60 * 1_000;
        const left = await settled(daemon, child);
        expect(left.cleaned).toBeDefined();
        expect(existsSync(left.path)).toBe(false);
      }, { clock });
    }, 40_000);
  }
});

test("a worktree task without the exact start still starts over a dirty tree and refuses a moved head", async () => {
  await scenario(async (f, adapters, daemon) => {
    let change = async (cwd: string) => { writeFileSync(join(cwd, "new.txt"), "new"); };
    const workspaces = internal(daemon.bosund).workspaces;
    const provision = workspaces.provision.bind(workspaces);
    workspaces.provision = async (id, launch) => {
      await provision(id);
      await change(row(daemon.store, id)!.path);
      await provision(id, launch);
    };
    const dirty = await spawnWorktreeChild(f, daemon.parentTurn);
    await childTurn(adapters, await taskCard(f, daemon.thread, dirty.task, card => card.data.state === "running", "dirty child"));
    change = async cwd => { await fixtureGit(cwd, "commit", "--allow-empty", "-qm", "Outside"); };
    const moved = await spawnWorktreeChild(f, daemon.parentTurn, { isolation: "worktree" }, 2);
    await until(() => daemon.bosund.subtasks.journal.target(moved.attempt)?.state === "not_started", 10_000, "moved head refused");
    expect(daemon.bosund.subtasks.journal.target(moved.attempt)!.outcome).toMatchObject({ reason: "conflict" });
  });
}, 40_000);

test("across two machines the retry leaves the target's ended worktree as it was", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const adapters = scriptedAdapters();
  const childAdapters = scriptedAdapters();
  const childClient = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  try {
    const source = join(f.dir, "source-repo");
    const commit = await fixtureRepo(source);
    const checkout = join(f.dir, "target-repo");
    await fixtureGit(f.dir, "clone", "-q", source, checkout);
    const project = { id: "prj_child", path: checkout };
    const child = await f.bosund({
      machine: f.peer, openAdapter: childAdapters.openAdapter,
      projects: new StaticProjectRegistry([project]),
      taskMcp: { targets: () => [], cap: () => undefined, admit: () => ({ state: "accepted", cap: "full_access" }) },
    });
    await childClient.connect();
    const target: TaskTarget = {
      device: f.peer.device, name: "Target", online: true, lastSeen: null, policy: "ask", taskOrchestrationV1: true,
      worktreeWorkspace: true, worktreeBaseExact: true,
      runtimes: [{ id: "claude", models: ["test/model"], loggedIn: true, limited: false }],
      projects: [{ id: project.id, name: "Child" }], defaultModels: { claude: "test/model" },
    };
    const parent = await f.bosund({ openAdapter: adapters.openAdapter,
      projects: new StaticProjectRegistry([{ id: f.project.id, path: source }]),
      taskMcp: { cap: () => "full_access", targets: () => [target] } });
    const thread = await f.createThread("claude", { mode: "full_access" });
    expect(await f.client.call({ op: "send", thread, text: "Delegate", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    await until(() => (adapters.turns.get(thread)?.length ?? 0) === 1, 3_000, "parent turn");
    const { task, attempt } = decodeReply(await adapters.turns.get(thread)![0]!.taskMcp!.call("spawn_task", {
      target: f.peer.device, project: project.id, runtime: "claude", text: "Remote synthetic task", isolation: "worktree" },
    1, new AbortController().signal)) as { task: string; attempt: string };

    const journal = child.bosund.subtasks.journal;
    const accept = async (id: string) => {
      await until(() => !!journal.target(id)?.policyOffer, 5_000, "target's policy offer");
      const offer = journal.target(id)!.policyOffer!;
      expect(await childClient.call({ op: "task_decide", task, attempt: id, request: offer.data.request,
        spawnDigest: offer.data.spawnDigest, decision: "accept" })).toMatchObject({ outcome: "accepted" });
      await until(() => !!journal.target(id)?.childThread &&
        (childAdapters.turns.get(journal.target(id)!.childThread!)?.length ?? 0) === 1, 5_000, "remote child turn");
      const childThread = journal.target(id)!.childThread!;
      return { childThread, turn: childAdapters.turns.get(childThread)![0]! };
    };
    const first = await accept(attempt);
    const target1 = { repo: checkout, store: child.store, commit } as unknown as Daemon;
    await leaveWork(row(child.store, first.childThread)!.path);
    first.turn.finish({ status: "failed", failure: providerFailure });
    const failed = await taskCard(f, thread, task, card => card.data.state === "failed" && !!card.data.retry, "remote retry card");
    await until(() => child.store.item(first.childThread, WORKSPACE_ITEM)?.data.state === "kept", 5_000, "ended tree kept");
    const before = await snapshot(target1, first.childThread);

    expect(await f.client.call(retryBody(failed))).toMatchObject({ outcome: "accepted" });
    const second = await accept(`${task}.a2`);
    expect(journal.target(`${task}.a2`)).toMatchObject({ exactStart: true, startHandoff: true,
      spawn: { base: commit, workspace: "worktree" } });
    expect(await fixtureGit(row(child.store, second.childThread)!.path, "rev-parse", "HEAD")).toBe(commit);
    second.turn.finish();
    await taskCard(f, thread, task, card => card.data.attempt === `${task}.a2` && card.data.state === "done", "remote retry done");
    expect(await snapshot(target1, first.childThread)).toEqual(before);
    expect(parent.bosund.subtasks.journal.userRetriesUsed(task)).toBe(1);
  } finally {
    childClient.disconnect();
    await f.cleanup();
  }
}, 60_000);
