// A thread attached to a worktree (protocol §5.11): every consumer of its directory, what happens when the worktree is
// replaced or removed, and what is refused. Both bindings behave alike: a managed worktree another thread owns, and a
// user-made one.
import { expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fromB64u, type TerminalBinding } from "@bosun/protocol";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import type { AdapterConfig } from "../adapters/types.ts";
import { attachThread, type AttachTarget } from "../testing/attach.ts";
import { fixture, until, type Fixture } from "../testing/e2e.ts";
import { commitRepo } from "../testing/native-continuation.ts";
import type { AdapterFactory } from "../thread.ts";
import { directoryIdentityAt } from "./linked-identity.ts";
import { workspaceGit } from "./workspace-git.ts";
import type { Workspaces } from "./workspaces.ts";

async function git(cwd: string, ...args: string[]): Promise<void> {
  const result = await workspaceGit(cwd)("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args);
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
}

async function world(source: AttachTarget["source"]) {
  const f = await fixture();
  const repository = join(f.dir, "repository");
  await commitRepo(repository);
  f.project.path = repository;
  const configs = new Map<string, AdapterConfig>();
  const openAdapter: AdapterFactory = async (info, config) => {
    configs.set(info.thread, config);
    return FakeRuntimeAdapter.open(config);
  };
  const options = { openAdapter, taskMcp: { targets: () => [], cap: () => undefined } as never };
  let daemon = await f.bosund(options);
  let target: AttachTarget;
  if (source === "managed") {
    const owner = await f.createThread("fake", { workspace: "worktree" });
    target = { source, owner, path: daemon.store.thread(owner)!.cwd };
  } else {
    const path = join(f.dir, "trees", "mine");
    mkdirSync(join(f.dir, "trees"));
    await git(repository, "worktree", "add", "-q", "-b", "mine", "--", path);
    target = { source, path };
  }
  writeFileSync(join(target.path, "file.txt"), "attached\n");
  writeFileSync(join(repository, "file.txt"), "checkout\n");
  const thread = await attachThread(f, daemon, target);
  const workspaces = () => daemon.bosund["workspaces"] as Workspaces;
  const item = () => daemon.store.item(thread, "itm_workspace_attachment")?.data;
  const state = () => daemon.store.log.db.query<{ state: string }, [string]>("SELECT state FROM workspace_attachments WHERE thread = ?")
    .get(thread)?.state;
  const epoch = () => daemon.store.log.head(thread)!.epoch;
  const read = () => f.client.call({ op: "fs.readFile", thread, epoch: epoch(), path: "file.txt" });
  /** What an accepted read served, from its sealed frames. */
  const content = async () => {
    const result = await read() as unknown as { id: string; outcome: string };
    expect(result.outcome).toBe("accepted");
    const frames = () => (f.client.replies.get(result.id) ?? []).filter(reply => reply.body.op === "result_frame");
    await until(() => frames().length > 0, 3_000, "file frame");
    return frames().map(reply => Buffer.from(fromB64u(String(reply.body.data))).toString()).join("");
  };
  /** A terminal's starting directory for this thread. */
  const terminal = () => daemon.bosund["terminalRoot"](
    { thread, machine: f.machine.device, project: f.project.id, epoch: epoch() } as unknown as TerminalBinding, true);
  const send = (text = "hello") => f.client.call({ op: "send", thread, text, delivery: "new" });
  const missing = () => until(() => state() === "missing", 5_000, "missing settlement");
  return {
    f, repository, target, thread, configs, workspaces, item, state, epoch, read, content, terminal, send, missing,
    daemon: () => daemon,
    async restart() {
      await daemon.bosund.stop();
      daemon.store.close();
      daemon = await f.bosund(options);
    },
    /** Move the worktree away and leave a lookalike with the same marker at its path. */
    replace() {
      const moved = `${target.path}-moved`;
      renameSync(target.path, moved);
      mkdirSync(target.path);
      cpSync(join(moved, ".git"), join(target.path, ".git"));
      writeFileSync(join(target.path, "file.txt"), "replacement\n");
      return () => { rmSync(target.path, { recursive: true, force: true }); renameSync(moved, target.path); };
    },
  };
}

for (const source of ["managed", "linked"] as const) {
  test(`${source}: every consumer of an attached thread's directory uses the attached worktree`, async () => {
    const w = await world(source);
    const { f, target, thread } = w;
    try {
      const daemon = w.daemon();
      const workspaces = w.workspaces();
      expect(workspaces.binding(thread)?.kind).toBe(source);
      expect(workspaces.bound(thread)).toBe(true);
      expect(workspaces.verifiedRoot(thread, "read")).toMatchObject({ path: target.path });

      // The signed header names no path, and the item names no location.
      expect(daemon.store.item(thread, "itm_thread")!.data.project).toEqual({ id: f.project.id });
      expect(w.item()).toEqual({ workspace: source === "managed" ? (target as { owner: string }).owner : expect.any(String),
        source, ...(source === "managed" && { owner: (target as { owner: string }).owner }),
        branch: expect.stringContaining("refs/heads/"), state: "attached" });

      // Runtime launch and dispatch, in the worktree, with the identity its readers check.
      expect(await w.send()).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
      await f.client.waitFor(thread, body => body.kind === "run" && body.status === "completed", "run");
      const config = w.configs.get(thread)!;
      expect(config.cwd).toBe(target.path);
      expect(config.rootIdentity).toEqual(directoryIdentityAt(target.path)!);
      expect(config.projectReadRoot?.()).toMatchObject({ path: target.path });

      expect(await w.content()).toBe("attached\n");
      expect(await daemon.bosund["verifyRuntimeFolder"](daemon.store.thread(thread)!)).toBeUndefined();
      expect(daemon.bosund["prWatcherRoot"](thread)).toBe(target.path);
      expect(daemon.bosund["runtimeProjectMatches"](daemon.store.thread(thread)!)).toBe(true);
      expect(w.terminal()).toEqual({ path: target.path, ...directoryIdentityAt(target.path)! });
      const host = (daemon.bosund["taskTools"] as unknown as { host: { resolveWorktreeBase(caller: { thread: string }): Promise<string> } }).host;
      const head = (await workspaceGit(target.path)("rev-parse", "HEAD")).stdout.trim();
      expect(await host.resolveWorktreeBase({ thread })).toBe(head);

      // §5.6.3: a checkout would switch the branch of a worktree the thread does not own.
      daemon.bosund["opts"].projects.list = () => [{ ...f.project, remote: "github.com/fixture/repo" }];
      expect(() => daemon.bosund["checkoutBinding"](thread, "fixture/repo")).toThrow(expect.objectContaining({ code: "conflict" }));

      // The branch observed after a run follows the worktree.
      await git(target.path, "switch", "-q", "-c", "moved-on");
      if (source === "linked") {
        expect(await w.send("again")).toMatchObject({ outcome: "accepted" });
        await until(() => w.item()?.branch === "refs/heads/moved-on", 5_000, "branch observation");
      }

      await w.restart();
      expect(await w.read()).toMatchObject({ outcome: "accepted" });
      expect(await w.send("after restart")).toMatchObject({ outcome: "accepted" });
    } finally {
      await f.cleanup();
    }
  }, 30_000);

  test(`${source}: a replaced worktree settles as missing once, closes the thread and never reverts`, async () => {
    const w = await world(source);
    const { f, thread } = w;
    try {
      expect(await w.read()).toMatchObject({ outcome: "accepted" });
      const restore = w.replace();
      // Not one byte of the lookalike is served.
      expect(await w.read()).toMatchObject({ outcome: "rejected" });
      await w.missing();
      expect(w.item()).toMatchObject({ state: "missing" });
      const notices = () => w.daemon().store.items(thread, "notice").filter(body => body.data.code === "worktree_missing");
      expect(notices()).toHaveLength(1);
      expect(await w.send()).toMatchObject({ outcome: "rejected", reason: "closed" });
      expect(await w.read()).toMatchObject({ outcome: "rejected", reason: "not_found" });
      expect(w.terminal()).toBeNull();

      restore();
      expect(w.workspaces().verifiedRoot(thread, "read")).toBeUndefined();
      await w.restart();
      expect(w.state()).toBe("missing");
      expect(notices()).toHaveLength(1);
      expect(await w.send()).toMatchObject({ outcome: "rejected", reason: "closed" });
    } finally {
      await f.cleanup();
    }
  }, 30_000);

  test(`${source}: a swap between verification and use is refused, and a swap between dispatches is caught by the next`, async () => {
    const w = await world(source);
    const { f, thread } = w;
    try {
      expect(await w.send()).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
      await f.client.waitFor(thread, body => body.kind === "run" && body.status === "completed", "run");
      let restore = () => {};
      w.workspaces().afterVerify = (_thread, purpose) => {
        if (purpose !== "read") return;
        w.workspaces().afterVerify = undefined as never;
        restore = w.replace();
      };
      const result = await w.read();
      expect(result).toMatchObject({ outcome: "rejected" });
      expect(result).not.toHaveProperty("blob");
      await w.missing();
      restore();
    } finally {
      await f.cleanup();
    }

    const second = await world(source);
    try {
      expect(await second.send()).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
      await second.f.client.waitFor(second.thread, body => body.kind === "run" && body.status === "completed", "run");
      second.replace();
      const sent = await second.send("after the swap");
      expect(sent.outcome === "accepted" ? sent.disposition : sent.outcome).not.toBe("dispatched");
      await second.missing();
    } finally {
      await second.f.cleanup();
    }
  }, 60_000);

  test(`${source}: a different device number is unavailable, never missing, and recovers when it returns`, async () => {
    const w = await world(source);
    const { f, thread } = w;
    try {
      const db = () => w.daemon().store.log.db;
      const saved = db().query<{ data: string; root_dev: string }, [string]>("SELECT data, root_dev FROM workspace_attachments WHERE thread = ?")
        .get(thread)!;
      const remounted = (device: string, data: string) => w.daemon().store.atomic(() => {
        db().query("UPDATE workspace_attachments SET root_dev = ?, data = ? WHERE thread = ?").run(device, data, thread);
      });
      const changed = JSON.parse(saved.data) as { identities?: Record<string, { device: string }> };
      for (const identity of Object.values(changed.identities ?? {})) identity.device = "999999";
      remounted("999999", JSON.stringify(changed));
      expect(await w.read()).toMatchObject({ outcome: "rejected" });
      expect(await w.workspaces().probeAttachment(thread)).toBe("unavailable");
      await Bun.sleep(50);
      expect(w.state()).toBe("attached");
      remounted(saved.root_dev, saved.data);
      expect(await w.read()).toMatchObject({ outcome: "accepted" });
    } finally {
      await f.cleanup();
    }
  }, 30_000);

  test(`${source}: a removed worktree is missing, and a permission failure is not`, async () => {
    const w = await world(source);
    const { f, target } = w;
    try {
      const parent = dirname(target.path);
      if (process.getuid?.() !== 0) {
        chmodSync(parent, 0o000);
        try {
          expect(await w.read()).toMatchObject({ outcome: "rejected" });
          expect(await w.workspaces().probeAttachment(w.thread)).toBe("denied");
        } finally {
          chmodSync(parent, 0o700);
        }
        expect(w.state()).toBe("attached");
        expect(await w.read()).toMatchObject({ outcome: "accepted" });
      }
      rmSync(target.path, { recursive: true });
      await w.restart();
      await w.missing();
      expect(await w.send()).toMatchObject({ outcome: "rejected", reason: "closed" });
      if (target.source === "managed") {
        // Removed outside Bosun: the workspace still takes no part in cleanup, and its row stays.
        await w.daemon().bosund.sweepWorkspaces();
        expect(await f.client.call({ op: "workspace_action", action: "clean_now", workspace: target.owner }))
          .toMatchObject({ outcome: "rejected" });
        const row = w.daemon().store.log.db.query<{ data: string }, [string]>("SELECT data FROM isolated_workspaces WHERE id = ?")
          .get(target.owner)!;
        expect(JSON.parse(row.data)).not.toHaveProperty("cleaned");
        expect(JSON.parse(row.data)).not.toHaveProperty("removal");
        expect(existsSync(target.path)).toBe(false);
      }
    } finally {
      await f.cleanup();
    }
  }, 30_000);
}

test("linked: a repository replaced in place makes its attached worktree missing", async () => {
  const w = await world("linked");
  try {
    const common = join(w.repository, ".git");
    renameSync(common, `${common}-original`);
    cpSync(`${common}-original`, common, { recursive: true });
    expect(await w.read()).toMatchObject({ outcome: "rejected" });
    await w.missing();
  } finally {
    await w.f.cleanup();
  }
}, 30_000);
