import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDevice } from "@bosun/identity";
import { WORKSPACE_CLEANED, WORKSPACE_ITEM } from "@bosun/protocol";
import { SqliteEventLog } from "../eventlog.ts";
import type { IdentityProvider } from "../identity.ts";
import { StaticProjectRegistry } from "../projects.ts";
import { DaemonStore } from "../store.ts";
import { ThreadWriter } from "../writer.ts";
import { runArgv } from "../exec.ts";
import { makeRepo } from "./testkit.ts";
import { workspaceGit } from "./workspace-git.ts";
import { Workspaces } from "./workspaces.ts";

const thread = "thr_isolated_child";
const project = "prj_fixture";
const hour = 60 * 60_000;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await workspaceGit(cwd)(
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args,
  );
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

async function fixture(run: (f: {
  checkout: string;
  cwd: string;
  workspaces: Workspaces;
  clock: { now: number; ended: number | null };
  hooks: { idle: () => Promise<void> };
  store: DaemonStore;
  view: () => Record<string, unknown> | undefined;
}) => Promise<void>, detachedTarget = false) {
  const home = mkdtempSync(join(tmpdir(), "bosun-v1-workspace-"));
  const store = new DaemonStore(new SqliteEventLog(join(home, "state.db")));
  try {
    const checkout = join(home, "checkout");
    await makeRepo(checkout, null);
    await Bun.write(join(checkout, "tracked.txt"), "base");
    await Bun.write(join(checkout, ".gitignore"), "build/\n");
    await git(checkout, "add", "--", "tracked.txt", ".gitignore");
    await git(checkout, "commit", "-qm", "Base");
    const commit = await git(checkout, "rev-parse", "HEAD");
    if (detachedTarget) await git(checkout, "switch", "--detach", commit);

    const machine = createDevice("machine");
    const key = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
    const identity = { machine, threadKey: () => key } as unknown as IdentityProvider;
    const writer = new ThreadWriter(thread, store, identity, () => {});
    const clock = { now: Date.now(), ended: null as number | null };
    const hooks = { idle: async (): Promise<void> => {} };
    const workspaces = new Workspaces({
      home, owner: machine.device, store, projects: new StaticProjectRegistry([{ id: project, path: checkout }]),
      now: () => clock.now, activeOwner: () => true,
      runtime: () => ({ active: false, terminalAt: clock.now, attemptEndedAt: clock.ended, generation: "gen_1" }),
      idleAdapter: () => hooks.idle(), hasTunnel: () => false, writer: id => id === thread ? writer : undefined,
      mergedPr: async () => null, changed: () => {},
      error: () => { throw new Error("unexpected workspace cleanup error"); },
    });
    const cwd = await workspaces.reserve(thread, project, checkout, commit, "v1 attempt", 1);
    expect(workspaces.destroyed(thread)).toBe(false);
    await workspaces.provision(thread);
    workspaces.publishInitial(thread, writer);
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(commit);
    try {
      await run({ checkout, cwd, workspaces, clock, hooks, store, view: () => store.item(thread, WORKSPACE_ITEM)?.data });
    } finally {
      await workspaces.stop();
    }
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

test("v1 worktree starts cleanup only at attempt end and cleans an unchanged pinned SHA with ignored files", async () => {
  await fixture(async ({ checkout, cwd, workspaces, clock, store, view }) => {
    await Bun.write(join(cwd, "build", "fixture.bin"), new Uint8Array(32 * 1024).fill(1));
    clock.now += 3 * hour;
    await workspaces.sweep();
    expect(view()).toMatchObject({ state: "kept", cleanAt: null, cleanupBlockers: ["unverified"] });
    expect(view()?.discardBind).toBeUndefined();
    expect(existsSync(cwd)).toBe(true);

    clock.ended = clock.now;
    await workspaces.sweep();
    expect(view()).toMatchObject({ state: "eligible", cleanAt: clock.ended + 2 * hour });
    expect(view()?.bytes).toBeGreaterThanOrEqual(32 * 1024);
    expect(view()?.cleanupBlockers).toBeUndefined();

    clock.now += 2 * hour;
    await workspaces.sweep();
    expect(workspaces.destroyed(thread)).toBe(true);
    expect(view()).toMatchObject({ state: "cleaned", cleanAt: null, bytes: 0 });
    expect(store.item(thread, WORKSPACE_CLEANED)?.data.freedBytes).toBeGreaterThanOrEqual(32 * 1024);
    expect(existsSync(cwd)).toBe(false);
    expect(await Bun.file(join(checkout, "tracked.txt")).text()).toBe("base");
  }, true);
}, 15_000);

test("v1 worktree refuses an earlier signed discard for dirty or stashed data and cleans after correction", async () => {
  await fixture(async ({ checkout, cwd, workspaces, clock, view }) => {
    clock.ended = clock.now;
    await workspaces.sweep();
    const discardBind = view()?.discardBind;
    expect(typeof discardBind).toBe("string");
    await Bun.write(join(cwd, "tracked.txt"), "changed");
    await Bun.write(join(cwd, "untracked.txt"), "keep");
    await expect(workspaces.command({
      op: "workspace_action", action: "discard", workspace: thread, discardBind: discardBind as string,
    }, () => { throw new Error("dirty discard was applied"); })).rejects.toMatchObject({ code: "workspace_ineligible" });
    expect(view()).toMatchObject({ state: "kept", cleanAt: null, cleanupBlockers: ["changes"] });
    expect(view()?.discardBind).toBeUndefined();
    expect(await Bun.file(join(cwd, "tracked.txt")).text()).toBe("changed");
    expect(await Bun.file(join(cwd, "untracked.txt")).text()).toBe("keep");

    await git(cwd, "restore", "--", "tracked.txt");
    rmSync(join(cwd, "untracked.txt"));
    await Bun.write(join(checkout, "tracked.txt"), "stashed");
    await git(checkout, "stash", "push", "-m", "fixture");
    const clean = { op: "workspace_action", action: "clean_now", workspace: thread } as const;
    await expect(workspaces.command(clean, () => {
      throw new Error("cleanup was applied with a stash");
    })).rejects.toMatchObject({ code: "workspace_ineligible" });
    expect(view()).toMatchObject({ state: "kept", cleanupBlockers: ["stash"] });
    expect(await git(checkout, "stash", "list")).toContain("fixture");
    expect(workspaces.destroyed(thread)).toBe(false);

    await git(checkout, "stash", "drop");
    await workspaces.command(clean, () => {});
    expect(view()).toMatchObject({ state: "cleaned", bytes: 0 });
  });
}, 15_000);

test("v1 worktree keeps detached commits until they are retained and integrated into the saved ref", async () => {
  await fixture(async ({ checkout, cwd, workspaces, clock, view }) => {
    clock.ended = clock.now;
    await git(cwd, "switch", "--detach", "HEAD");
    await git(cwd, "commit", "--allow-empty", "-qm", "Unreachable child commit");
    const head = await git(cwd, "rev-parse", "HEAD");
    await workspaces.sweep();
    expect(view()).toMatchObject({ state: "kept", cleanAt: null, cleanupBlockers: ["detached_commits", "unverified"] });
    const clean = { op: "workspace_action", action: "clean_now", workspace: thread } as const;
    await expect(workspaces.command(clean, () => {
      throw new Error("detached work was removed");
    })).rejects.toMatchObject({ code: "workspace_ineligible" });
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(head);

    await git(cwd, "branch", "retained-child");
    await workspaces.sweep();
    expect(view()).toMatchObject({ state: "kept", cleanupBlockers: ["unverified"] });
    await git(checkout, "merge", "--ff-only", "--", "retained-child");
    await workspaces.command(clean, () => {});
    expect(view()).toMatchObject({ state: "cleaned", bytes: 0 });
    expect(await git(checkout, "rev-parse", "retained-child")).toBe(head);
  });
}, 15_000);

test("v1 worktree rechecks for user edits after preparing a removal", async () => {
  await fixture(async ({ cwd, workspaces, clock, hooks, view }) => {
    clock.ended = clock.now;
    await workspaces.sweep();
    const discardBind = view()?.discardBind;
    expect(typeof discardBind).toBe("string");
    hooks.idle = async () => { await Bun.write(join(cwd, "late.txt"), "changed during removal"); };
    await expect(workspaces.command({
      op: "workspace_action", action: "discard", workspace: thread, discardBind: discardBind as string,
    }, () => { throw new Error("discard bypassed the final dirty check"); })).rejects.toMatchObject({
      code: "workspace_ineligible",
    });
    expect(view()).toMatchObject({ state: "kept", cleanAt: null, cleanupBlockers: ["changes"] });
    expect(view()?.discardBind).toBeUndefined();
    expect(await Bun.file(join(cwd, "late.txt")).text()).toBe("changed during removal");
    expect(workspaces.blocked(thread)).toBe(false);
  });
}, 15_000);

test("missing worktree detection verifies the retained binding and distinguishes EACCES and cleaned workspaces from ENOENT", async () => {
  await fixture(async ({ cwd, workspaces }) => {
    const worktreesRoot = dirname(cwd);
    expect(await workspaces.missing(thread, project, cwd)).toBe(false);
    expect(await workspaces.missing(thread, "prj_other", cwd)).toBe(false);
    expect(await workspaces.missing(thread, project, join(worktreesRoot, "thr_other"))).toBe(false);

    const moved = join(dirname(worktreesRoot), "relocated-worktree");
    renameSync(cwd, moved);
    try {
      if (process.getuid?.() !== 0) {
        chmodSync(worktreesRoot, 0o000);
        try {
          expect(await workspaces.missing(thread, project, cwd)).toBe(false);
        } finally {
          chmodSync(worktreesRoot, 0o700);
        }
      }
      expect(await workspaces.missing(thread, "prj_other", cwd)).toBe(false);
      expect(await workspaces.missing(thread, project, join(worktreesRoot, "thr_other"))).toBe(false);
      expect(await workspaces.missing(thread, project, cwd)).toBe(true);
    } finally {
      renameSync(moved, cwd);
    }
  });

  await fixture(async ({ cwd, workspaces, clock }) => {
    clock.ended = clock.now;
    await workspaces.command({ op: "workspace_action", action: "clean_now", workspace: thread }, () => {});
    expect(workspaces.destroyed(thread)).toBe(true);
    expect(existsSync(cwd)).toBe(false);
    expect(await workspaces.missing(thread, project, cwd)).toBe(false);
  });
}, 15_000);

async function baseFixture(run: (f: { checkout: string; workspaces: Workspaces }) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "bosun-workspace-base-pin-"));
  const store = new DaemonStore(new SqliteEventLog(join(home, "state.db")));
  try {
    const checkout = join(home, "checkout");
    await makeRepo(checkout, null);
    const machine = createDevice("machine");
    const workspaces = new Workspaces({
      home, owner: machine.device, store, projects: new StaticProjectRegistry([{ id: project, path: checkout }]),
      now: () => Date.now(), activeOwner: () => true,
      runtime: () => ({ active: true, terminalAt: null, attemptEndedAt: null, generation: "gen_1" }),
      idleAdapter: async () => {}, hasTunnel: () => false, writer: () => undefined,
      mergedPr: async () => null, changed: () => {},
      error: () => { throw new Error("unexpected workspace error"); },
    });
    try {
      await run({ checkout, workspaces });
    } finally {
      await workspaces.stop();
    }
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

async function commitFile(checkout: string, text: string): Promise<string> {
  await Bun.write(join(checkout, "tracked.txt"), text);
  await git(checkout, "add", "--", "tracked.txt");
  await git(checkout, "commit", "-qm", text);
  return git(checkout, "rev-parse", "HEAD");
}

test("a worktree pinned to a commit checks out that commit even when a replacement ref exists", async () => {
  await baseFixture(async ({ checkout, workspaces }) => {
    const requested = await commitFile(checkout, "requested");
    const substitute = await commitFile(checkout, "substitute");
    const replaced = await runArgv(["git", "-C", checkout, "replace", requested, substitute],
      { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(replaced.exitCode).toBe(0);
    const cwd = await workspaces.reserve(thread, project, checkout, requested, "pinned base", 1);
    await workspaces.provision(thread);
    expect(await Bun.file(join(cwd, "tracked.txt")).text()).toBe("requested");
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(requested);
  });
}, 15_000);

test("a symbolic base is provisioned at the commit recorded when it was reserved", async () => {
  await baseFixture(async ({ checkout, workspaces }) => {
    const reserved = await commitFile(checkout, "reserved");
    const cwd = await workspaces.reserve(thread, project, checkout, "main", "symbolic base", 1);
    await commitFile(checkout, "moved");
    await workspaces.provision(thread);
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(reserved);
    expect(await Bun.file(join(cwd, "tracked.txt")).text()).toBe("reserved");
  });
}, 15_000);

test("a top-level worktree publishes bytes only once measured, and 0 once cleaned", async () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-workspace-bytes-"));
  const store = new DaemonStore(new SqliteEventLog(join(home, "state.db")));
  try {
    const checkout = join(home, "checkout");
    await makeRepo(checkout, null);
    await Bun.write(join(checkout, ".gitignore"), "build/\n");
    await git(checkout, "add", "--", ".gitignore");
    await git(checkout, "commit", "-qm", "Ignore build output");
    const machine = createDevice("machine");
    const key = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
    const identity = { machine, threadKey: () => key } as unknown as IdentityProvider;
    const writer = new ThreadWriter(thread, store, identity, () => {});
    const now = Date.now();
    const workspaces = new Workspaces({
      home, owner: machine.device, store, projects: new StaticProjectRegistry([{ id: project, path: checkout }]),
      now: () => now, activeOwner: () => true,
      runtime: () => ({ active: false, terminalAt: now, generation: "gen_1" }),
      idleAdapter: async () => {}, hasTunnel: () => false, writer: id => id === thread ? writer : undefined,
      mergedPr: async () => null, changed: () => {},
      error: () => { throw new Error("unexpected workspace cleanup error"); },
    });
    const view = () => store.item(thread, WORKSPACE_ITEM)?.data;
    try {
      const cwd = await workspaces.reserve(thread, project, checkout, undefined, "top-level thread");
      workspaces.publishInitial(thread, writer);
      expect(view()).toMatchObject({ id: thread, state: "active" });
      expect(view()).not.toHaveProperty("bytes");
      expect(workspaces.inventory().bytes).toBe(0);

      await workspaces.provision(thread);
      workspaces.publishInitial(thread, writer);
      const provisioned = view()?.bytes as number;
      expect(provisioned).toBeGreaterThan(0);
      expect(workspaces.inventory().bytes).toBe(provisioned);

      await Bun.write(join(cwd, "build", "fixture.bin"), new Uint8Array(32 * 1024).fill(1));
      // Unpinned and integrated, so the first sweep only inspects: the delay has not passed.
      await workspaces.sweep();
      expect(view()).toMatchObject({ state: "eligible" });
      const inspected = view()?.bytes as number;
      expect(inspected).toBeGreaterThanOrEqual(provisioned + 32 * 1024);
      expect(workspaces.inventory().bytes).toBe(inspected);

      await workspaces.command({ op: "workspace_action", action: "clean_now", workspace: thread }, () => {});
      expect(view()).toMatchObject({ state: "cleaned", bytes: 0 });
      expect(workspaces.inventory().bytes).toBe(0);
    } finally {
      await workspaces.stop();
    }
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 15_000);

test("a version-1 worktree reports no bytes before it is measured", async () => {
  await baseFixture(async ({ checkout, workspaces }) => {
    const reserved = await commitFile(checkout, "reserved");
    await workspaces.reserve(thread, project, checkout, reserved, "unmeasured attempt", 1);
    expect(workspaces.inventory().bytes).toBe(0);
    await workspaces.provision(thread);
    expect(workspaces.inventory().bytes).toBeGreaterThan(0);
  });
}, 15_000);
