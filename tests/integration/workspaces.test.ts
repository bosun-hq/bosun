import { expect, test } from "bun:test";
import { chmodSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { subtaskKey } from "@bosun/identity";
import { WORKSPACE_CLEANED, WORKSPACE_ITEM } from "@bosun/protocol";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import type { AdapterConfig } from "../../apps/bosund/src/adapters/types.ts";
import { StaticProjectRegistry } from "../../apps/bosund/src/projects.ts";
import { makeRepo } from "../../apps/bosund/src/projects/testkit.ts";
import { FileProjectRegistry } from "../../apps/bosund/src/projects/registry.ts";
import { workspaceGit } from "../../apps/bosund/src/projects/workspace-git.ts";
import { probeTerminalDirectory } from "../../apps/bosund/src/terminal/cwd.ts";
import { fixture, TestClient, until, type Fixture } from "../../apps/bosund/src/testing/e2e.ts";
import { summarize } from "../../apps/client/src/data/record-view.ts";

const hour = 60 * 60_000;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await workspaceGit(cwd)("-c", "user.name=Workspace Fixture", "-c", "user.email=workspace@example.test",
    "-c", "commit.gpgsign=false", ...args);
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

async function repo(f: Fixture, remote: string | null = null) {
  const checkout = join(f.dir, "checkout");
  await makeRepo(checkout, remote);
  await Bun.write(join(checkout, "common.txt"), "base");
  await Bun.write(join(checkout, ".gitignore"), "build/\n");
  await git(checkout, "add", "--", "common.txt", ".gitignore");
  await git(checkout, "commit", "-qm", "Base");
  return { checkout, projects: new StaticProjectRegistry([{ ...f.project, path: checkout }, { id: "prj_plain", path: f.dir }]) };
}

function action(f: Fixture, workspace: string, action: string, extra: Record<string, unknown> = {}) {
  return f.client.call({ op: "workspace_action", workspace, action, ...extra });
}

async function run(f: Fixture, thread: string, text = "finish workspace") {
  const result = await f.client.call({ op: "send", thread, text, delivery: "new" });
  expect(result.outcome).toBe("accepted");
  await f.client.waitFor(thread, record => record.kind === "run" && record.run === result.run &&
    record.status === (text.startsWith("hold") ? "running" : "completed"), "workspace turn");
}

test("signed workspaces retain their intent and apply cleanup settings across a daemon restart", async () => {
  const f = await fixture({ signedRelay: true });
  let now = Date.now();
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  let editor: Bun.Subprocess | undefined;
  try {
    const { checkout, projects } = await repo(f);
    const opts = { projects, now: () => now };
    const first = await f.bosund(opts);
    const original = await git(checkout, "rev-parse", "HEAD");
    const shared = await f.createThread();
    expect(first.store.thread(shared)?.cwd).toBe(checkout);

    const descriptor = f.newThread();
    const create = { op: "thread_create", ...descriptor, project: f.project.id, runtime: "fake", workspace: "worktree", base: "main" };
    expect(await f.client.call({ ...create, project: "prj_plain" })).toMatchObject({ reason: "not_a_repo" });
    expect(await f.client.call({ ...create, base: "--help" })).toMatchObject({ reason: "invalid_base" });
    expect(await f.client.call(create)).toMatchObject({ outcome: "accepted" });
    const { thread } = descriptor;
    await f.follow(thread);
    await f.client.waitFor(thread, body => body.kind === "workspace", "signed workspace item");
    const cwd = first.store.thread(thread)!.cwd;
    expect(cwd).toBe(join(f.dir, "worktrees", thread));
    expect(JSON.stringify(f.client.bodies(thread))).not.toContain(cwd);
    expect(f.client.bodies(thread).find(body => body.kind === "thread")?.data.project).toEqual({ id: f.project.id });
    expect(await git(cwd, "branch", "--show-current")).toBe(`bosun/${thread}`);
    await git(checkout, "commit", "--allow-empty", "-qm", "Advance main");
    expect(await f.client.call(create)).toMatchObject({ outcome: "accepted" });
    expect(await f.client.call({ ...create, base: original })).toMatchObject({ reason: "thread_exists" });
    const { base: _base, ...selection } = create;
    expect(await f.client.call({ ...selection, workspace: "shared" })).toMatchObject({ reason: "thread_exists" });
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(original);

    const pinned = await f.createThread("fake", { workspace: "worktree" });
    const active = await f.createThread("fake", { workspace: "worktree" });
    const editing = await f.createThread("fake", { workspace: "worktree" });
    await run(f, thread);
    await run(f, pinned);
    await run(f, active, "hold workspace");
    await run(f, editing);
    const editingCwd = first.store.thread(editing)!.cwd;
    editor = await first.bosund.openWorkspaceEditor(editingCwd, isolated => {
      expect(isolated).toBe(true);
      return Bun.spawn({ cmd: [process.execPath, "-e", "setInterval(() => {}, 1000)"], stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    });
    await Bun.write(join(cwd, "build", "output.bin"), new Uint8Array(32 * 1024).fill(1));
    await f.client.waitFor(thread, body => body.item === WORKSPACE_ITEM && body.data.cleanAt === now + 2 * hour, "default 2h deadline");

    await peer.connect();
    expect(await peer.call({ op: "workspace_cleanup_settings", after: "1h" })).toMatchObject({ reason: "not_client" });
    expect(await peer.call({ op: "workspace_action", action: "clean_completed" })).toMatchObject({ reason: "not_client" });
    expect(await action(f, pinned, "pin")).toMatchObject({ outcome: "accepted" });
    expect(await action(f, active, "clean_now")).toMatchObject({ outcome: "accepted" });
    expect(existsSync(first.store.thread(active)!.cwd)).toBe(true);
    expect(await f.client.call({ op: "workspace_cleanup_settings", after: "1h" })).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, body => body.item === WORKSPACE_ITEM && body.data.cleanAt === now + hour, "1h deadline");

    await first.bosund.stop();
    first.store.close();
    now += hour + 1;
    const second = await f.bosund(opts);
    const notice = await f.client.waitFor(thread, body => body.item === WORKSPACE_CLEANED, "scheduled removal after restart", 6000);
    expect(notice.data).toMatchObject({ code: "worktree_cleaned", workspace: thread });
    expect(notice.data.freedBytes).toBeGreaterThanOrEqual(32 * 1024);
    expect(existsSync(cwd)).toBe(false);
    expect(existsSync(checkout)).toBe(true);
    expect(existsSync(second.store.thread(pinned)!.cwd)).toBe(true);
    expect(await git(checkout, "branch", "--list", `bosun/${thread}`)).toBe("");
    expect(summarize(thread, f.machine.device, f.client.bodies(thread)).workspace).toMatchObject({ state: "cleaned", cleanAt: null });
    expect(await f.client.call({ op: "send", thread, text: "resume removed checkout", delivery: "new" })).toMatchObject({ reason: "closed" });
    // The first cleanup notice can arrive before the startup sweep finishes.
    // Finish that sweep with the editor alive so the post-exit sweep is fresh.
    await second.bosund.sweepWorkspaces();
    expect(existsSync(editingCwd)).toBe(true);
    editor.kill();
    await editor.exited;
    await second.bosund.sweepWorkspaces();
    await f.client.waitFor(editing, body => body.item === WORKSPACE_CLEANED, "cleanup after the editor closes");
    expect(f.client.bodies(thread).filter(body => body.item === WORKSPACE_CLEANED)).toHaveLength(1);
    expect(f.client.alerts).toEqual([]);
  } finally {
    editor?.kill();
    peer.disconnect();
    await f.cleanup();
  }
}, 20_000);

test("cleanup preserves unmerged and dirty state, and discard is tied to the displayed files", async () => {
  const f = await fixture({ signedRelay: true });
  let now = Date.now();
  try {
    const { checkout, projects } = await repo(f);
    const { bosund, store } = await f.bosund({ projects, now: () => now });
    const worktree = await f.createThread("fake", { workspace: "worktree" });
    const integrated = await f.createThread("fake", { workspace: "worktree" });
    const cwd = store.thread(worktree)!.cwd;
    const pristine = store.thread(integrated)!.cwd;
    await Bun.write(join(cwd, "common.txt"), "unmerged");
    await git(cwd, "add", "--", "common.txt");
    await git(cwd, "commit", "-qm", "Keep this unmerged branch");
    const head = await git(cwd, "rev-parse", "HEAD");
    await Bun.write(join(cwd, "untracked.txt"), "before");
    await run(f, worktree);
    await run(f, integrated);
    const view = await f.client.waitFor(worktree, body => body.item === WORKSPACE_ITEM && typeof body.data.discardBind === "string", "discard preview");
    expect(view.data).toMatchObject({ state: "kept", head, statusSummary: { modified: 0, untracked: 1 } });
    expect(await f.client.call({ op: "workspace_cleanup_settings", after: "off" })).toMatchObject({ outcome: "accepted" });
    now += 3 * hour;
    await bosund.sweepWorkspaces();
    expect(existsSync(pristine)).toBe(true);
    expect(existsSync(cwd)).toBe(true);
    expect(await action(f, worktree, "discard", { discardBind: view.data.discardBind })).toMatchObject({ reason: "bind_mismatch" });
    const later = () => f.client.waitFor(worktree, body => body.item === WORKSPACE_ITEM && body.data.discardBind !== view.data.discardBind &&
      typeof body.data.discardBind === "string", "renewed discard preview");
    const newView = await later();

    await Bun.write(join(cwd, "untracked.txt"), "after!");
    expect(await action(f, worktree, "discard", { discardBind: newView.data.discardBind })).toMatchObject({ reason: "bind_mismatch" });
    const dirty = join(pristine, "common.txt");
    await Bun.write(dirty, "user edits");
    expect(await f.client.call({ op: "workspace_action", action: "clean_completed" })).toMatchObject({ outcome: "accepted" });
    expect(existsSync(pristine)).toBe(true);
    expect(existsSync(cwd)).toBe(true);
    await bosund.sweepWorkspaces();

    const latest = await f.client.waitFor(worktree, body => body.item === WORKSPACE_ITEM && typeof body.data.discardBind === "string" &&
      body.data.discardBind !== view.data.discardBind && body.data.discardBind !== newView.data.discardBind, "changed contents");
    expect(await action(f, worktree, "discard", { discardBind: latest.data.discardBind })).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(worktree, body => body.item === WORKSPACE_CLEANED, "discard notice");
    expect(existsSync(cwd)).toBe(false);
    expect(await git(checkout, "rev-parse", "--verify", `refs/heads/bosun/${worktree}`)).toBe(head);
    expect(await Bun.file(dirty).text()).toBe("user edits");
    expect(await action(f, "thr_unknown", "pin")).toMatchObject({ reason: "not_found" });
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("recovery limits a blocked worktree folder check per checkout", async () => {
  const f = await fixture({ signedRelay: true });
  const unlock = Promise.withResolvers<void>();
  try {
    const { checkout } = await repo(f);
    const file = join(f.dir, "projects.json");
    await Bun.write(file, JSON.stringify({ projects: [
      { id: f.project.id, path: checkout }, { id: "prj_plain", path: f.project.path },
    ] }));
    let denied = false;
    let opens = 0;
    const projects = new FileProjectRegistry(file, { probeDirectory: path =>
      probeTerminalDirectory(path, denied && path === checkout ? () => {
        opens++;
        return unlock.promise.then(() => { throw Object.assign(new Error(), { code: "EACCES" }); });
      } : undefined, path === checkout ? "/fixture/Desktop" : "state"),
    });
    const first = await f.bosund({ projects });
    const child = await f.createThread("fake", { workspace: "worktree", base: "main" });
    expect(first.store.item(child, WORKSPACE_ITEM)?.data.state).toBe("active");
    await first.bosund.stop();
    denied = true;
    const restarted = await f.bosund({ projects });
    await until(() => opens === 1, 3_000, "recovery entered the blocked folder open");
    expect(restarted.bosund.relayConnected).toBe(true);
    const healthy = await f.createThread("fake", { project: "prj_plain" });
    expect(await f.client.call({ op: "send", thread: healthy, text: "fixture", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    expect(await f.client.call({ op: "send", thread: child, text: "fixture", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "not_readable" });
    expect(opens).toBe(1);
    expect(f.logs.some(line => line === `project needs folder access id=${f.project.id}`)).toBe(true);
    denied = false;
    unlock.resolve();
    const path = restarted.store.thread(child)!.cwd;
    renameSync(path, join(f.dir, "preserved-missing-worktree"));
    expect(await f.client.call({ op: "send", thread: child, text: "fixture", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "not_found" });
  } finally {
    unlock.resolve();
    await f.cleanup();
  }
}, 15_000);

test("folder timeouts preserve a prepared child and a queued turn until access returns", async () => {
  const f = await fixture({ signedRelay: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    const { checkout } = await repo(f);
    const file = join(f.dir, "projects.json");
    await Bun.write(file, JSON.stringify({ projects: [
      { id: f.project.id, path: checkout }, { id: "prj_plain", path: f.project.path },
    ] }));
    const deny = new Set<string>();
    const projects = new FileProjectRegistry(file, {
      // Exercise the daemon's response to a probe timeout independently of the worker pool's timers.
      probeDirectory: async path => deny.has(path) ? { status: "folder_access" } : probeTerminalDirectory(path),
    });
    const opts = {
      projects,
      taskMcp: { targets: () => [], cap: () => "auto" as const,
        admit: () => ({ state: "accepted" as const, cap: "auto" as const }) },
    };
    const { bosund, store } = await f.bosund(opts);
    const ordinary = await f.createThread("fake", { project: "prj_plain" });
    expect(await f.client.call({ op: "policy_set", source: "default", ifRevision: 0,
      decision: "accept", maxMode: "auto", projects: [f.project.id], runtimes: ["codex"] })).toMatchObject({ outcome: "accepted" });
    await peer.connect();
    const childKey = subtaskKey({ account: f.account, target: f.machine.device }).spawn;
    const task = "tsk_folder";
    const attempt = task + ".a1";
    const child = join(f.dir, "worktrees", childKey.thread);
    deny.add(child);
    deny.add(f.project.path);
    const queued = await f.client.call({ op: "send", thread: ordinary, text: "queued fixture", delivery: "queue" });
    expect(queued).toMatchObject({ outcome: "accepted", disposition: "queued" });
    expect(await peer.call({ op: "task_spawn", task, attempt, parentThread: "thr_parent",
      parentRun: "run_parent", target: f.machine.device, project: f.project.id, runtime: "codex", mode: "auto",
      workspace: "worktree", base: "main", text: "child fixture", refs: [], attachments: [],
      childKey, notAfter: Date.now() + 60_000 })).toMatchObject({ outcome: "accepted" });
    await until(() => ["prj_plain", f.project.id].every(id =>
      f.logs.includes(`project needs folder access id=${id}`)), 4_000, "daemon handles both folder timeouts");
    expect(bosund.subtasks.journal.target(attempt)).toMatchObject({ state: "accepted", startHandoff: false });
    expect(store.item(ordinary, queued.item!)?.status).toBe("pending");
    expect(await Bun.file(join(child, "common.txt")).text()).toBe("base");
    expect(projects.get(f.project.id)?.terminalIdentity).toBeUndefined();
    deny.clear();
    await until(() => bosund.subtasks.journal.target(attempt)?.state === "done", 7_000, "child after folder access");
    await f.client.waitFor(ordinary, item => item.item === queued.item && item.status === "completed", "queued turn after folder access");
  } finally {
    peer.disconnect();
    await f.cleanup();
  }
}, 20_000);

test("parallel signed subtasks use different worktrees on the same registered project", async () => {
  const f = await fixture({ signedRelay: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    const { checkout, projects } = await repo(f);
    const runners = new Map<string, AdapterConfig>();
    const { store } = await f.bosund({
      projects,
      taskMcp: {
        targets: () => [{
          device: f.machine.device, name: "Fixture", online: true, lastSeen: 0, worktreeWorkspace: true,
          projects: [{ id: f.project.id, name: "Fixture" }],
          runtimes: [{ id: "claude", models: [], loggedIn: true, limited: false }], policy: "accept",
        }],
        cap: () => "auto", admit: () => ({ state: "accepted", cap: "auto" }),
      },
      openAdapter: async (_info, config) => {
        runners.set(config.thread, config);
        return Object.assign(await FakeRuntimeAdapter.open(config), { route: { provider: "claude", model: null, mode: "approval_required" as const } });
      },
    });
    expect(await f.client.call({ op: "policy_set", source: "default", ifRevision: 0,
      decision: "accept", maxMode: "auto", projects: [f.project.id], runtimes: ["codex", "claude"] })).toMatchObject({ outcome: "accepted" });
    await peer.connect();
    const inputs = ["a", "b"].map(letter => ({
      op: "task_spawn", task: `tsk_${letter}`, attempt: `tsk_${letter}.a1`, parentThread: "thr_parent",
      parentRun: "run_parent", target: f.machine.device, project: f.project.id, runtime: "codex", mode: "auto",
      workspace: "worktree", base: "main", text: `hold ${letter}`, refs: [], attachments: [],
      childKey: subtaskKey({ account: f.account, target: f.machine.device }).spawn, notAfter: Date.now() + 60_000,
    }));
    for (const input of inputs) expect(await peer.call(input)).toMatchObject({ outcome: "accepted" });
    await until(() => runners.size === 2, 6000, "both isolated child adapters");
    await Promise.all(inputs.map(async (input, index) => {
      const thread = input.childKey.thread;
      const cwd = runners.get(thread)!.cwd;
      await Bun.write(join(cwd, "common.txt"), `parallel edit ${index}`);
      expect(await git(cwd, "branch", "--show-current")).toBe(`bosun/${thread}`);
      expect(store.item(thread, WORKSPACE_ITEM)?.data).toMatchObject({ id: thread, owner: f.machine.device, state: "active" });
    }));
    expect(await Bun.file(join(checkout, "common.txt")).text()).toBe("base");
    for (const [index, input] of inputs.entries()) {
      expect(await Bun.file(join(runners.get(input.childKey.thread)!.cwd, "common.txt")).text()).toBe(`parallel edit ${index}`);
    }
    expect(await peer.call(inputs[0]!)).toMatchObject({ outcome: "accepted" });
    expect(await peer.call({ ...inputs[0], base: "missing" })).toMatchObject({ reason: "thread_exists" });
    expect(runners.size).toBe(2);

    const parent = await f.createThread("claude");
    await run(f, parent, "hold parent workspace");
    const mcp = runners.get(parent)!.taskMcp!;
    const call = mcp.call("spawn_task", {
      target: f.machine.device, project: f.project.id, runtime: "claude", text: "hold from MCP",
      workspace: "worktree", base: "refs/heads/main",
    }, 1, new AbortController().signal);
    const approval = await f.client.waitFor(parent, record =>
      record.kind === "approval_request" && record.status === "waiting", "spawn approval");
    expect(approval.data.action).toMatchObject({ input: { workspace: "worktree", base: "refs/heads/main" } });
    expect(await f.client.call({ op: "approve", thread: parent, request: approval.data.request,
      bind: approval.data.bind, decision: "approve_once", scope: "once" })).toMatchObject({ outcome: "accepted" });
    const task = JSON.parse((await call).content[0]!.text);
    expect(task.task).toBeString();
    const card = await f.client.waitFor(parent, record =>
      record.item === task.task && record.data.state === "running", "isolated MCP child");
    const child = String(card.data.childThread);
    expect(runners.get(child)?.cwd).toBe(join(f.dir, "worktrees", child));
    expect(store.item(child, WORKSPACE_ITEM)?.data).toMatchObject({ id: child, owner: f.machine.device });
  } finally {
    peer.disconnect();
    await f.cleanup();
  }
}, 20_000);

test("startup settles a child whose worktree disappeared once and leaves its history and Git metadata", async () => {
  const f = await fixture({ signedRelay: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    const { checkout, projects } = await repo(f);
    const opts = {
      projects,
      taskMcp: { targets: () => [], cap: () => "auto" as const,
        admit: () => ({ state: "accepted" as const, cap: "auto" as const }) },
    };
    const first = await f.bosund(opts);
    expect(await f.client.call({ op: "policy_set", source: "default", ifRevision: 0,
      decision: "accept", maxMode: "auto", projects: [f.project.id], runtimes: ["codex"] })).toMatchObject({ outcome: "accepted" });
    await peer.connect();
    const childKey = subtaskKey({ account: f.account, target: f.machine.device }).spawn;
    const attempt = "tsk_missing.a1";
    const thread = childKey.thread;
    const path = join(f.dir, "worktrees", thread);
    const moved = join(f.dir, "preserved-checkout");
    expect(await peer.call({ op: "task_spawn", task: "tsk_missing", attempt, parentThread: "thr_parent",
      parentRun: "run_parent", target: f.machine.device, project: f.project.id, runtime: "codex", mode: "auto",
      workspace: "worktree", base: "main", text: "hold child", refs: [], attachments: [],
      childKey, notAfter: Date.now() + 60_000 })).toMatchObject({ outcome: "accepted" });
    const tasks = first.bosund.subtasks.journal;
    await until(() => tasks.target(attempt)?.state === "running", 6_000, "child running");
    const active = tasks.target(attempt)!;
    const history = first.store.items(thread, "user_message");
    expect(history).toHaveLength(1);
    await first.bosund.stop();
    // A crash can leave the journal's last active state instead of the graceful stop's outcome.
    tasks.putTarget(active);
    renameSync(path, moved);
    const reopened = await f.bosund(opts);
    await until(() => reopened.bosund.subtasks.journal.target(attempt)?.state === "failed", 3_000, "missing workspace settled");
    expect(reopened.bosund.subtasks.journal.target(attempt)?.outcome).toMatchObject({
      state: "failed", reason: "worktree_missing", failure: { retryable: false },
    });
    expect(reopened.store.items(thread, "user_message")).toEqual(history);
    const notice = reopened.store.item(thread, "itm_worktree_missing");
    expect(notice?.data.code).toBe("worktree_missing");
    const endedAt = reopened.bosund.subtasks.journal.target(attempt)?.terminalAt;
    await reopened.bosund.stop();
    const again = await f.bosund(opts);
    await f.createThread("fake"); // Wait for the reconnect's recovery and mailbox drain.
    expect(again.bosund.subtasks.journal.target(attempt)?.terminalAt).toBe(endedAt);
    expect(again.store.item(thread, "itm_worktree_missing")).toEqual(notice);
    expect(f.logs.some(line => line.startsWith(`recover failed thread=${thread} `))).toBe(false);
    expect(await Bun.file(join(moved, "common.txt")).text()).toBe("base");
    expect(await git(checkout, "worktree", "list", "--porcelain")).toContain(path);
  } finally {
    peer.disconnect();
    await f.cleanup();
  }
}, 20_000);

test("repeated startup settles only a confirmed missing Claude subtask, preserves sibling worktrees, and ignores EACCES", async () => {
  const f = await fixture({ signedRelay: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    const { checkout, projects } = await repo(f);
    const opts = {
      projects,
      taskMcp: { targets: () => [], cap: () => "auto" as const,
        admit: () => ({ state: "accepted" as const, cap: "auto" as const }) },
    };
    const first = await f.bosund(opts);
    expect(await f.client.call({ op: "policy_set", source: "default", ifRevision: 0,
      decision: "accept", maxMode: "auto", projects: [f.project.id], runtimes: ["claude"] })).toMatchObject({ outcome: "accepted" });
    await peer.connect();
    const spawnChild = async (task: string) => {
      const childKey = subtaskKey({ account: f.account, target: f.machine.device }).spawn;
      const attempt = `${task}.a1`;
      expect(await peer.call({ op: "task_spawn", task, attempt, parentThread: "thr_parent",
        parentRun: "run_parent", target: f.machine.device, project: f.project.id, runtime: "claude", mode: "auto",
        workspace: "worktree", base: "main", text: `hold ${task}`, refs: [], attachments: [],
        childKey, notAfter: Date.now() + 60_000 })).toMatchObject({ outcome: "accepted" });
      await until(() => first.bosund.subtasks.journal.target(attempt)?.state === "running", 6_000, `${task} running`);
      return { attempt, thread: childKey.thread, path: join(f.dir, "worktrees", childKey.thread) };
    };
    const lost = await spawnChild("tsk_claude_lost");
    const kept = await spawnChild("tsk_claude_kept");
    const lostActive = first.bosund.subtasks.journal.target(lost.attempt)!;
    const keptActive = first.bosund.subtasks.journal.target(kept.attempt)!;
    const lostHead = first.store.log.head(lost.thread)!;
    const lostOriginal = first.store.envelopeAt(lost.thread, lostHead.epoch, lostHead.seq);
    const keptHead = first.store.log.head(kept.thread)!;
    const keptOriginal = first.store.envelopeAt(kept.thread, keptHead.epoch, keptHead.seq);
    await Bun.write(join(kept.path, "untracked.txt"), "retained sibling file");
    await first.bosund.stop();

    first.bosund.subtasks.journal.putTarget(lostActive);
    first.bosund.subtasks.journal.putTarget(keptActive);
    const worktreesRoot = join(f.dir, "worktrees");
    const moved = join(f.dir, "relocated-claude-worktree");
    renameSync(lost.path, moved);

    // An unreadable worktrees root (EACCES) must NOT settle either attempt as missing.
    if (process.getuid?.() !== 0) {
      chmodSync(worktreesRoot, 0o000);
      try {
        const denied = await f.bosund(opts);
        await f.createThread("fake");
        expect(denied.bosund.subtasks.journal.target(lost.attempt)?.state).toBe("running");
        expect(denied.store.item(lost.thread, "itm_worktree_missing")).toBeNull();
        expect(denied.bosund.subtasks.journal.target(kept.attempt)?.state).toBe("running");
        await denied.bosund.stop();
        denied.bosund.subtasks.journal.putTarget(lostActive);
        denied.bosund.subtasks.journal.putTarget(keptActive);
      } finally {
        chmodSync(worktreesRoot, 0o700);
      }
    }

    const logOffset = f.logs.length;
    const resumed = await f.bosund(opts);
    await until(() => resumed.bosund.subtasks.journal.target(lost.attempt)?.state === "failed", 3_000, "lost Claude child settled");
    const settledRow = resumed.bosund.subtasks.journal.target(lost.attempt)!;
    expect(settledRow.outcome).toMatchObject({
      state: "failed", reason: "worktree_missing", failure: { class: "runtime_unavailable", retryable: false },
    });
    expect(resumed.store.items(lost.thread, "notice").filter(item => item.data.code === "worktree_missing")).toHaveLength(1);
    expect(resumed.store.envelopeAt(lost.thread, lostHead.epoch, lostHead.seq)).toEqual(lostOriginal);
    expect(resumed.bosund.subtasks.journal.target(kept.attempt)?.state).toBe("running");
    expect(resumed.store.envelopeAt(kept.thread, keptHead.epoch, keptHead.seq)).toEqual(keptOriginal);
    expect(resumed.store.items(kept.thread, "notice").some(item => item.data.code === "worktree_missing")).toBe(false);
    expect(await Bun.file(join(kept.path, "untracked.txt")).text()).toBe("retained sibling file");
    const endedHead = resumed.store.log.head(lost.thread);
    await resumed.bosund.stop();

    const again = await f.bosund(opts);
    await f.createThread("fake");
    expect(again.bosund.subtasks.journal.target(lost.attempt)).toEqual(settledRow);
    expect(again.store.log.head(lost.thread)).toEqual(endedHead);
    expect(f.logs.slice(logOffset).some(line => line.startsWith(`recover failed thread=${lost.thread} `))).toBe(false);
    expect(await git(checkout, "worktree", "list", "--porcelain")).toContain(lost.path);
    expect(await Bun.file(join(moved, "common.txt")).text()).toBe("base");
  } finally {
    peer.disconnect();
    await f.cleanup();
  }
}, 25_000);

test("startup recovery leaves cleanly removed workspaces settled without error notices or CommandError logs", async () => {
  const f = await fixture({ signedRelay: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    const { projects } = await repo(f);
    const opts = {
      projects,
      taskMcp: { targets: () => [], cap: () => "auto" as const,
        admit: () => ({ state: "accepted" as const, cap: "auto" as const }) },
    };
    const first = await f.bosund(opts);
    expect(await f.client.call({ op: "policy_set", source: "default", ifRevision: 0,
      decision: "accept", maxMode: "auto", projects: [f.project.id], runtimes: ["claude"] })).toMatchObject({ outcome: "accepted" });
    await peer.connect();
    const childKey = subtaskKey({ account: f.account, target: f.machine.device }).spawn;
    const attempt = "tsk_cleaned.a1";
    const thread = childKey.thread;
    expect(await peer.call({ op: "task_spawn", task: "tsk_cleaned", attempt, parentThread: "thr_parent",
      parentRun: "run_parent", target: f.machine.device, project: f.project.id, runtime: "claude", mode: "auto",
      workspace: "worktree", base: "main", text: "quick", refs: [], attachments: [],
      childKey, notAfter: Date.now() + 60_000 })).toMatchObject({ outcome: "accepted" });
    await until(() => first.bosund.subtasks.journal.target(attempt)?.state === "done", 6_000, "child finished");
    expect(await f.client.call({ op: "workspace_action", action: "clean_now", workspace: thread }))
      .toMatchObject({ outcome: "accepted" });
    expect(first.store.item(thread, WORKSPACE_CLEANED)).not.toBeNull();
    expect(existsSync(join(f.dir, "worktrees", thread))).toBe(false);
    await first.bosund.stop();

    const logOffset = f.logs.length;
    const reopened = await f.bosund(opts);
    await f.createThread("fake");
    expect(reopened.store.item(thread, "itm_worktree_missing")).toBeNull();
    expect(f.logs.slice(logOffset).some(line => line.startsWith(`recover failed thread=${thread} `))).toBe(false);
  } finally {
    peer.disconnect();
    await f.cleanup();
  }
}, 20_000);

test("squash-merge cleanup requires the exact PR head and waits from verified merge time", async () => {
  const f = await fixture({ signedRelay: true });
  let now = Date.now();
  try {
    const { checkout, projects } = await repo(f, "https://github.com/fixture/workspace.git");
    const executable = join(f.dir, "fake-gh");
    const responseFile = join(f.dir, "pr.json");
    await Bun.write(executable, `#!${process.execPath}
const args = process.argv.slice(2);
if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) process.exit(1);
const pr = await Bun.file(${JSON.stringify(responseFile)}).json().catch(() => null);
const pull = args.includes("graphql");
const workspaceLookup = args.includes("base=main") && args.includes("state=closed");
const matches = !!pr && args.includes("head=fixture:" + pr.headRefName);
const result = pull ? { data: { repository: { pullRequest: pr } } }
  : workspaceLookup ? { count: matches ? 1 : 0, candidates: matches && args.join(" ").includes(pr.headRefOid) ? [pr.number] : [] }
  : [];
process.stdout.write("HTTP/2.0 200 OK\\ncontent-type: application/json\\n\\n" + JSON.stringify(result));
`);
    chmodSync(executable, 0o700);
    const { bosund, store } = await f.bosund({
      projects, now: () => now, github: { executable, env: { ...process.env, GH_TOKEN: "fixture-must-not-be-forwarded" } },
    });
    // The pre-existing PR watcher may use configured credentials. The new cleanup lookup must use the local credential store.
    expect(await f.client.call({ op: "workspace_cleanup_settings", after: "1h" })).toMatchObject({ outcome: "accepted" });
    const thread = await f.createThread("fake", { workspace: "worktree" });
    const cwd = store.thread(thread)!.cwd;
    const branch = `bosun/${thread}`;
    await Bun.write(join(cwd, "common.txt"), "squashed");
    await git(cwd, "add", "--", "common.txt");
    await git(cwd, "commit", "-qm", "Workspace branch");
    const head = await git(cwd, "rev-parse", "HEAD");
    await git(checkout, "merge", "--squash", branch);
    await git(checkout, "commit", "-qm", "Squash workspace");
    expect((await workspaceGit(checkout)("merge-base", "--is-ancestor", head, "HEAD")).exitCode).toBe(1);
    const terminal = now;
    await run(f, thread);
    const mergedAt = terminal + 30 * 60_000;
    now = mergedAt;
    const pr = {
      number: 42, state: "CLOSED", title: "Fixture", url: "https://github.com/fixture/workspace/pull/42",
      headRefName: branch, headRefOid: head, baseRefName: "main", closedAt: new Date(mergedAt).toISOString(),
      isDraft: false, isCrossRepository: false, mergeStateStatus: "UNKNOWN",
    };
    await Bun.write(responseFile, JSON.stringify(pr));
    expect(await action(f, thread, "clean_now")).toMatchObject({ outcome: "accepted" });
    expect(existsSync(cwd)).toBe(true);
    await Bun.write(responseFile, JSON.stringify({ ...pr, state: "MERGED", headRefOid: "b".repeat(40) }));
    expect(await action(f, thread, "clean_now")).toMatchObject({ outcome: "accepted" });
    expect(existsSync(cwd)).toBe(true);

    await Bun.write(responseFile, JSON.stringify({ ...pr, state: "MERGED" }));
    // Advancing from the terminal time alone would clean 30 minutes too early.
    now = terminal + hour + 1;
    await bosund.sweepWorkspaces();
    expect(existsSync(cwd)).toBe(true);
    await f.client.waitFor(thread, record => record.item === WORKSPACE_ITEM && record.data.cleanAt === mergedAt + hour, "verified merge deadline");
    now = mergedAt + hour + 1;
    await git(cwd, "commit", "--allow-empty", "-qm", "Preserve newer commit");
    await bosund.sweepWorkspaces();
    expect(existsSync(cwd)).toBe(true);
    await git(cwd, "reset", "--hard", head);
    await bosund.sweepWorkspaces();
    await f.client.waitFor(thread, record => record.item === WORKSPACE_CLEANED, "squash cleanup");
    expect(existsSync(cwd)).toBe(false);
    expect(await git(checkout, "branch", "--list", branch)).toBe("");
  } finally {
    await f.cleanup();
  }
}, 20_000);
