import { expect, test } from "bun:test";
import { join } from "node:path";
import { committedAccountKey, Keyring, openDiscovery } from "@bosun/identity";
import { normalizePermissionMode, WORKSPACE_ITEM } from "@bosun/protocol";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import type { AdapterConfig } from "../../apps/bosund/src/adapters/types.ts";
import type { DiscoveryInventory } from "../../apps/bosund/src/inventory/discovery.ts";
import type { RuntimeInventory } from "../../apps/bosund/src/inventory/types.ts";
import { makeRepo } from "../../apps/bosund/src/projects/testkit.ts";
import { workspaceGit } from "../../apps/bosund/src/projects/workspace-git.ts";
import { fixture, TestClient, until } from "../../apps/bosund/src/testing/e2e.ts";
import type { AdapterFactory } from "../../apps/bosund/src/thread.ts";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await workspaceGit(cwd)(
    "-c", "user.name=Bosun Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args,
  );
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

test("two signed daemons queue the fifth task, pin a worktree and validate the child result", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const targetClient = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  const bindings = new Map<string, AdapterConfig>();
  const openAdapter: AdapterFactory = async (info, config) => {
    bindings.set(config.thread, config);
    const mode = normalizePermissionMode(info.mode) ?? "approval_required";
    return Object.assign(await FakeRuntimeAdapter.open(config), { runtime: "codex", route: { provider: "codex", model: null, mode } });
  };
  openAdapter.permissionModeCap = () => "full_access";
  const runtimes: RuntimeInventory[] = [{
    id: "codex", name: "Codex", installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: Date.now(), failure: null },
  }];
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown",
  };
  const projectAt = (path: string) => {
    const project = { id: f.project.id, path };
    return { resolve: (id: string) => id === project.id ? project : undefined, list: () => [project] };
  };
  let requestId = 0;
  const signal = new AbortController().signal;
  const call = async (thread: string, tool: string, args: object, id = ++requestId) => {
    const mcp = bindings.get(thread)?.taskMcp;
    if (!mcp) throw new Error("task tools missing from fixture adapter");
    return JSON.parse((await mcp.call(tool, args, id, signal)).content[0]!.text);
  };
  try {
    const source = join(f.dir, "source-checkout");
    const target = join(f.dir, "target-checkout");
    await makeRepo(source, null);
    await Bun.write(join(source, "base.txt"), "parent commit");
    await git(source, "add", "--", "base.txt");
    await git(source, "commit", "-qm", "Shared fixture commit");
    const pinned = await git(source, "rev-parse", "HEAD");
    await git(f.dir, "clone", "--quiet", "--no-hardlinks", "--", source, target);
    await git(target, "commit", "--allow-empty", "-qm", "Target HEAD differs from the parent");
    const targetHead = await git(target, "rev-parse", "HEAD");
    expect(targetHead).not.toBe(pinned);

    const childMachine = await f.bosund({ machine: f.peer, projects: projectAt(target), openAdapter,
      discovery: { name: "Fixture target", inventory } });
    // Both fixture sockets use the same signed client identity. Route the
    // private policy result only to the socket which sent it.
    f.client.disconnect();
    await targetClient.connect();
    expect(await targetClient.call({
      op: "policy_set", source: f.machine.device, ifRevision: 0, decision: "accept",
      maxMode: "approval_required", projects: [f.project.id], runtimes: ["codex"],
    })).toMatchObject({ outcome: "accepted" });
    expect(targetClient.alerts).toEqual([]);
    targetClient.disconnect();
    await f.client.connect();
    const parentMachine = await f.bosund({ projects: projectAt(source), openAdapter,
      discovery: { name: "Fixture parent", inventory } });
    const discovery = parentMachine.store.log.db.query<{ envelope: string }, [string]>(
      "SELECT envelope FROM bosun_task_discovery WHERE author = ?",
    );
    const accountKeys = new Keyring(f.account);
    accountKeys.add(committedAccountKey(f.account, f.accountMaterial));
    await until(() => {
      const row = discovery.get(f.peer.device);
      if (!row) return false;
      const { inventory } = openDiscovery(JSON.parse(row.envelope), { list: f.client.list, accountKeys });
      return inventory.taskOrchestrationV1 === true && inventory.worktreeWorkspace === true &&
        !!inventory.runtimes?.some(runtime => runtime.id === "codex" && runtime.login === "logged_in") &&
        Array.isArray(inventory.policy) &&
        inventory.policy.some(policy => policy.source === f.machine.device && policy.decision === "accept");
    }, 6000, "verified capability and policy for the target");
    const thread = await f.createThread("codex", { mode: "full_access" });
    expect(await f.client.call({ op: "send", thread, text: "hold parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    expect(await call(thread, "list_targets", {})).toMatchObject({ machines: expect.arrayContaining([
      expect.objectContaining({ device: f.peer.device, policy: "accept", worktreeWorkspace: true }),
    ]) });

    const spawn = (text: string, fields: object = {}) => call(thread, "spawn_task", {
      target: f.peer.device, project: f.project.id, runtime: "codex", text, ...fields,
    });
    const card = (task: string, state: string) =>
      f.client.waitFor(thread, row => row.item === task && row.data.state === state, `task state ${state}`, 6000);

    const isolated = await spawn("hold isolated child", { isolation: "worktree" });
    const schema = {
      type: "object", required: ["checks", "note"], additionalProperties: false,
      properties: { checks: { type: "integer", minimum: 0 }, note: { type: "null" } },
    };
    const structured = await spawn("hold structured child", { returns: schema });
    const third = await spawn("hold third child");
    const fourth = await spawn("hold fourth child");
    const firstFour = [isolated, structured, third, fourth];
    for (const child of firstFour) {
      expect(child.state).toBe("requested");
      expect(child.task).toBeString();
    }
    const running = await Promise.all(firstFour.map(child => card(child.task, "running")));

    const fifth = await spawn("hold fifth child");
    expect(fifth).toMatchObject({ state: "queued" });
    const queued = await card(fifth.task, "queued");
    expect(queued).toMatchObject({ status: "pending", data: {
      queue: { reason: "fan_out", position: 1, limit: 4 },
      lifecycle: { settled: false, ended: false, destroyed: false },
    } });
    expect(queued.data.childThread).toBeUndefined();
    expect(childMachine.bosund.subtasks.journal.target(fifth.attempt)).toBeNull();
    expect(await call(thread, "task_status", { tasks: [fifth.task] })).toMatchObject({
      tasks: [{ task: fifth.task, state: "queued", thread: null, queue: { position: 1, limit: 4 } }],
    });

    const isolatedThread = String(running[0]!.data.childThread);
    const isolatedCwd = bindings.get(isolatedThread)?.cwd;
    expect(isolatedCwd).toBeString();
    expect(isolatedCwd).not.toBe(target);
    expect(await git(isolatedCwd!, "rev-parse", "HEAD")).toBe(pinned);
    expect(await git(target, "rev-parse", "HEAD")).toBe(targetHead);
    expect(await git(isolatedCwd!, "branch", "--show-current")).toBe(`bosun/${isolatedThread}`);
    expect(running[0]!.data).toMatchObject({ isolation: "worktree" });
    expect(childMachine.store.item(isolatedThread, WORKSPACE_ITEM)?.data).toMatchObject({
      owner: f.peer.device, baseCommit: pinned, bytes: expect.any(Number),
    });

    const resultThread = String(running[1]!.data.childThread);
    expect(bindings.get(resultThread)?.taskMcp?.resultSchema).toEqual(schema);
    const invalid = { result: { checks: "2", note: null } };
    const invalidId = ++requestId;
    expect(await call(resultThread, "submit_task_result", invalid, invalidId)).toEqual({ error: "result_invalid", remaining: 2 });
    expect(await call(resultThread, "submit_task_result", invalid, invalidId)).toEqual({ error: "result_invalid", remaining: 2 });
    const result = { checks: 2, note: null };
    expect(await call(resultThread, "submit_task_result", { result })).toEqual({ accepted: true });
    expect(await call(thread, "send_to_task", {
      task: structured.task, text: "finish", delivery: "steer", expectedRun: running[1]!.data.run,
    })).toMatchObject({ outcome: "dispatched" });
    expect((await card(structured.task, "done")).data).toMatchObject({
      resultFormat: "json", result, lifecycle: { attemptState: "done", settled: true, ended: true },
    });
    expect((await card(fifth.task, "running")).data.attempt).toBe(fifth.attempt);
    expect(f.client.alerts).toEqual([]);
  } finally {
    targetClient.disconnect();
    await f.cleanup();
  }
}, 30_000);
