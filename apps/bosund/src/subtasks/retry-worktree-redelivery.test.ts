// A version-3 spawn redelivered to a target downgraded after its start handoff or its settlement (protocol §8.8). The older
// target answers from its command records, or from the saved row, and never launches the attempt again.
//
// The older target is simulated as this checkout with the profile switch off, which reads a version-3 body as `4168ac8`
// does. With BOSUN_PRE_FEATURE_SOURCE=/path/to/that/checkout (dependencies installed) it is also that release's own daemon.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { subtaskKey } from "@bosun/identity";
import { resultCommandId } from "@bosun/protocol";
import type { Bosund, BosundOptions } from "../bosund.ts";
import { StaticProjectRegistry } from "../projects.ts";
import type { DaemonStore } from "../store.ts";
import { fixture, relayUrl, TestClient, until, type Fixture } from "../testing/e2e.ts";
import { setTestBuild } from "../testing/local-fences.ts";
import { decodeReply, fixtureRepo, providerFailure, retryBody, scriptedAdapters, taskCard,
  type ScriptedAdapters } from "../testing/worktree-tasks.ts";
import type { TaskTarget } from "./tools.ts";

const PRE_FEATURE_SOURCE = process.env.BOSUN_PRE_FEATURE_SOURCE;
const MODES = ["read_only", "approval_required", "auto_edit", "full_access"] as const;
type Running = { bosund: Bosund; store: DaemonStore; stop(): Promise<void> };

interface Options {
  openAdapter: ScriptedAdapters["openAdapter"];
  repo: string;
  /** The task tools host; the default is a target that sends nothing of its own. */
  taskMcp?: NonNullable<BosundOptions["taskMcp"]>;
}

const projects = (f: Fixture, repo: string) => [{ id: f.project.id, path: repo }];
const taskMcp = { targets: () => [], cap: () => undefined, admit: () => ({ state: "accepted" as const, cap: "full_access" as const }) };

async function currentDaemon(f: Fixture, options: Options): Promise<Running> {
  const { bosund, store } = await f.bosund({ openAdapter: options.openAdapter, taskMcp: options.taskMcp ?? taskMcp,
    projects: new StaticProjectRegistry(projects(f, options.repo)) });
  return { bosund, store, stop: async () => { await bosund.stop(); store.close(); } };
}

/** The daemon of the older release's own sources, on the same data directory. */
async function sourceDaemon(f: Fixture, options: Options): Promise<Running> {
  const load = (file: string) => import(join(PRE_FEATURE_SOURCE!, "apps/bosund/src", file));
  const [{ Bosund: Older }, { MachineIdentity }, { DaemonStore: Store }, { SqliteEventLog }, { bosunPaths }, registry] =
    await Promise.all(["bosund.ts", "identity.ts", "store.ts", "eventlog.ts", "config.ts", "projects.ts"].map(load));
  const store = new Store(new SqliteEventLog(bosunPaths(f.dir).stateDb));
  const bosund = new Older({
    home: f.dir, store, identity: new MachineIdentity(f.machine, f.account, store.log.db), openAdapter: options.openAdapter,
    projects: new registry.StaticProjectRegistry(projects(f, options.repo)), taskMcp: options.taskMcp ?? taskMcp,
    relay: { url: relayUrl(f.relay.port!) },
    log: (line: string) => f.logs.push(line), heartbeatMs: 0, relayBackoff: { minDelayMs: 20, maxDelayMs: 100 },
  });
  const synced = f.logs.filter(line => line.startsWith("device list synced")).length;
  await bosund.start();
  await until(() => f.logs.filter(line => line.startsWith("device list synced")).length > synced, 5_000, "older daemon sync");
  return { bosund, store, stop: async () => { await bosund.stop(); store.close(); } };
}

const olderTargets: [string, (f: Fixture, options: Options) => Promise<Running>][] = [
  ["a simulated older target", async (f, options) => {
    setTestBuild({ fences: [], profiles: false });
    return currentDaemon(f, options);
  }],
  ...(PRE_FEATURE_SOURCE ? [["the older release's own daemon", sourceDaemon] as [string, typeof sourceDaemon]] : []),
];

for (const [name, older] of olderTargets) {
  for (const point of ["a settlement", "the start handoff"] as const) {
    for (const mode of MODES) {
      test(`${name} never relaunches a version-3 spawn redelivered after ${point} (${mode})`, async () => {
        const f = await fixture({ signedRelay: true, activatedAccountKey: true });
        const parent = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
        const adapters = scriptedAdapters();
        let running: Running | undefined;
        try {
          const repo = join(f.dir, "repo");
          const base = await fixtureRepo(repo);
          let opened = 0;
          adapters.hooks.preparing = async (_thread, cwd) => {
            opened++;
            // For a settlement, the final check finds an untracked file.
            if (point === "a settlement") await Bun.write(join(cwd, "untracked.txt"), "new");
          };
          running = await currentDaemon(f, { openAdapter: adapters.openAdapter, repo });
          await parent.connect();
          expect(await f.client.call({ op: "policy_set", source: "default", decision: "accept", maxMode: "auto",
            projects: "all", runtimes: "all", ifRevision: 0 })).toMatchObject({ outcome: "accepted" });
          const body = {
            op: "task_spawn", task: "tsk_redelivered", attempt: "tsk_redelivered.a2", parentThread: "thr_parent",
            parentRun: "run_parent", target: f.machine.device, runtime: "claude", project: f.project.id, mode,
            text: "Synthetic retried task", refs: [], attachments: [],
            childKey: subtaskKey({ account: f.account, target: f.machine.device }).spawn,
            workspace: "worktree", base, orchestrationVersion: 3, notAfter: Date.now() + 24 * 60 * 60 * 1_000,
          };
          const id = "cmd_redelivered_spawn";
          expect(await parent.call(body, { id })).toMatchObject({ outcome: "accepted" });
          const row = (daemon: Running) => JSON.parse(daemon.store.log.db.query<{ body: string }, []>(
            "SELECT body FROM subtask_target WHERE attempt = 'tsk_redelivered.a2'").get()!.body) as Record<string, any>;
          const expected = point === "a settlement" ? "not_started" : "running";
          await until(() => row(running!).state === expected, 10_000, `target ${expected}`);
          await running.stop();

          running = await older(f, { openAdapter: adapters.openAdapter, repo });
          await Bun.sleep(300);
          const daemon = running;
          // The older release's own version-1 cleanup takes the tree as it finds it.
          const workspaces = (daemon.bosund as unknown as { workspaces: { refresh(policy: "schedule"): Promise<void> } }).workspaces;
          await workspaces.refresh("schedule");
          const tree = JSON.parse(daemon.store.log.db.query<{ data: string }, [string]>(
            "SELECT data FROM isolated_workspaces WHERE id = ?").get(row(daemon).childThread)!.data) as
            { path: string; cleaned?: unknown; cleanupBlockers?: string[] };
          expect(existsSync(tree.path)).toBe(true);
          expect(tree.cleaned).toBeUndefined();
          if (point === "a settlement") expect(tree.cleanupBlockers).toEqual(["changes"]);
          const saved = row(daemon);
          const launches = opened;
          const replies = () => parent.replies.get(id)!.length;
          const acks = () => parent.taskAcks.length;
          // The relay keeps a tombstone for every delivered message; without it the same command and result ids are
          // delivered again, as they are after the tombstones expire.
          const relayMailbox = () => {
            const mailbox = new Database(join(f.dir, "relay.db"));
            mailbox.run("PRAGMA busy_timeout = 5000");
            return mailbox;
          };
          const redeliver = async () => {
            const before = { replies: replies(), acks: acks() };
            const mailbox = relayMailbox();
            mailbox.run("DELETE FROM mailbox");
            await parent.command(body, { id });
            // The daemon received and acknowledged it.
            await until(() => !!mailbox.query("SELECT 1 FROM mailbox WHERE id = ? AND acked_at IS NOT NULL").get(id), 5_000,
              "redelivery acknowledged");
            mailbox.close();
            await Bun.sleep(300);
            expect(opened).toBe(launches);
            expect(row(daemon)).toEqual(saved);
            return { replies: parent.replies.get(id)!.slice(before.replies).map(reply => reply.body),
              acks: parent.taskAcks.slice(before.acks) };
          };
          const db = daemon.store.log.db;
          const forget = (...tables: string[]) => {
            for (const table of tables) {
              db.query(`DELETE FROM ${table} WHERE ${table === "command_ledger" ? "id" : "command"} = ?`).run(id);
            }
          };
          const queued = () => db.query<{ result_queued: number }, [string]>(
            "SELECT result_queued FROM command_ledger WHERE id = ?").get(id)!.result_queued;

          // The daemon's ledger has the command and its result is already queued: only the transport acknowledgement.
          expect(queued()).toBe(1);
          expect(await redeliver()).toEqual({ replies: [], acks: [] });
          // Not queued: the saved command result is sent again.
          db.query("UPDATE command_ledger SET result_queued = 0 WHERE id = ?").run(id);
          const resent = await redeliver();
          expect(resent.replies).toMatchObject([{ outcome: "accepted" }]);
          expect(resent.acks).toEqual([]);
          // Only the subtask journal's record: its saved result, with no new task acknowledgement.
          forget("command_ledger");
          const journalled = await redeliver();
          expect(journalled.replies).toMatchObject([{ outcome: "accepted" }]);
          expect(journalled.acks).toEqual([]);
          // Neither record: the delivery reaches outer validation, which depends on the mode.
          forget("command_ledger", "subtask_command");
          const gated = await redeliver();
          if (mode === "read_only" || mode === "approval_required") {
            expect(gated.replies).toMatchObject([{ outcome: "accepted" }]);
            expect(gated.acks).toHaveLength(1);
            expect(gated.acks[0]).toMatchObject({ task: "tsk_redelivered", attempt: "tsk_redelivered.a2",
              state: saved.outcome.state });
            expect(gated.acks[0]).not.toHaveProperty("startFailure");
          } else {
            expect(gated.replies).toMatchObject([{ outcome: "rejected", reason: "invalid" }]);
            expect(gated.acks).toEqual([]);
          }
        } finally {
          parent.disconnect();
          await running?.stop().catch(() => {});
          setTestBuild(undefined);
          await f.cleanup();
        }
      }, 60_000);
    }
  }
}

// Only the older release's own parent shows this: this checkout maps such a rejection, and a simulation runs this checkout.
test.skipIf(!PRE_FEATURE_SOURCE)("the older release's own parent keeps a sealed exact attempt through a rejection and gets no successor", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const target = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  const adapters = scriptedAdapters();
  let running: Running | undefined;
  try {
    const repo = join(f.dir, "repo");
    await fixtureRepo(repo);
    const peer: TaskTarget = {
      device: f.peer.device, name: "Target", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
      worktreeWorkspace: true, worktreeBaseExact: true,
      runtimes: [{ id: "claude", models: ["test/model"], loggedIn: true, limited: false }],
      projects: [{ id: "prj_child", name: "Child" }], defaultModels: { claude: "test/model" },
    };
    const options = { openAdapter: adapters.openAdapter, repo,
      taskMcp: { cap: () => "full_access" as const, targets: () => [peer] } };
    running = await currentDaemon(f, options);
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
    const rows = (daemon: Running) => daemon.store.log.db.query<{ body: string }, []>(
      "SELECT body FROM subtask_parent ORDER BY rowid").all().map(entry => JSON.parse(entry.body) as Record<string, any>);
    const sealed = rows(running).at(-1)!;
    expect(sealed).toMatchObject({ attempt: `${task}.a2`, state: "requested" });
    await running.stop();

    running = await sourceDaemon(f, options);
    await Bun.sleep(300);
    expect(rows(running).at(-1)).toMatchObject({ state: "requested" });
    const id = resultCommandId({ from: f.machine.device, to: f.peer.device, id: sealed.spawnCommand });
    await target.command({ op: "command_result", replyTo: sealed.spawnCommand, outcome: "rejected", reason: "invalid",
      at: Date.now() }, { id });
    await Bun.sleep(500);
    expect(rows(running).at(-1)).toMatchObject({ attempt: `${task}.a2`, state: "requested" });
    expect(await target.call({ op: "task_ack", task, attempt: `${task}.a2`, state: "not_started", reason: "runtime_unavailable" }))
      .toMatchObject({ outcome: "accepted" });
    await Bun.sleep(500);
    expect(rows(running).map(row => row.attempt)).toEqual([attempt, `${task}.a2`]);
    expect(rows(running).at(-1)).toMatchObject({ state: "not_started", current: true });
  } finally {
    target.disconnect();
    await running?.stop().catch(() => {});
    await f.cleanup();
  }
}, 60_000);
