// `project_workspaces` (protocol §5.11 "Listing"): the candidates, the one verdict each gets, and the limits of the
// result. Admission of the same states is tested where `thread_create` attaches.
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalBytes } from "@bosun/crypto";
import { createDevice } from "@bosun/identity";
import { PROJECT_WORKSPACES_MAX_BYTES, readProjectWorkspaces, type ProjectWorkspaces } from "@bosun/protocol";
import { SqliteEventLog } from "../eventlog.ts";
import type { IdentityProvider } from "../identity.ts";
import { DaemonStore } from "../store.ts";
import { commitRepo } from "../testing/native-continuation.ts";
import { ThreadWriter } from "../writer.ts";
import { insertAttachment, type Attachment } from "./attachments.ts";
import { directoryIdentityAt } from "./linked-identity.ts";
import { listProjectWorkspaces, trimToCap, type ListingHost } from "./listing.ts";
import { workspaceGit } from "./workspace-git.ts";
import { Workspaces } from "./workspaces.ts";

const project = "prj_fixture";
const other = "prj_other";
const ONE = "thr_owner_one";
const TWO = "thr_owner_two";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await workspaceGit(cwd)("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", ...args);
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-listing-")));
  const f = await setup(home);
  try {
    await run(f);
  } finally {
    await f.workspaces.stop();
    f.store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

async function setup(home: string) {
  const store = new DaemonStore(new SqliteEventLog(join(home, "state.db")));
  const checkout = join(home, "checkout");
  const otherCheckout = join(home, "other-checkout");
  const trees = join(home, "trees");
  mkdirSync(trees);
  await commitRepo(checkout);
  await git(checkout, "worktree", "add", "-q", "-b", "other-project", "--", otherCheckout);
  const machine = createDevice("machine");
  const key = { id: "k1", key: new Uint8Array(32) };
  const identity = { machine, threadKey: () => key } as unknown as IdentityProvider;
  const writers = new Map([ONE, TWO].map(id => [id, new ThreadWriter(id, store, identity, () => {})]));
  const projects = {
    resolve: (id: string) => id === project ? { id, path: checkout } : id === other ? { id, path: otherCheckout } : undefined,
    list: () => [{ id: project, path: checkout }, { id: other, path: otherCheckout }],
  };
  const deleted = new Set<string>();
  const threads: { thread: string; cwd: string }[] = [];
  let at = 1_000;
  const workspaces = new Workspaces({
    home, owner: machine.device, store, projects, now: () => ++at, activeOwner: () => true,
    runtime: () => ({ active: false, terminalAt: 1, generation: "gen_1" }), idleAdapter: async () => {}, hasTunnel: () => false,
    writer: id => writers.get(id), mergedPr: async () => null, changed: () => {}, error: () => {},
  });
  const host: ListingHost = {
    home, store, projects, workspaces, deleted: thread => deleted.has(thread), committed: thread => !!store.thread(thread),
    threads: () => threads,
  };
  /** A committed thread working in `cwd`, with a record at `ts`. */
  const thread = (id: string, cwd: string, ts: number) => {
    store.atomic(() => {
      if (!store.thread(id)) store.createThread({ thread: id, runtime: "fake", project, cwd, model: null, mode: "approval_required" }, ts);
      store.log.db.query("INSERT INTO items (thread, item, kind, status, body, epoch, seq) VALUES (?, 'itm_x', 'run', 'completed', ?, 0, 99)")
        .run(id, JSON.stringify({ ts }));
    });
    threads.push({ thread: id, cwd });
  };
  const managed = async (id: string, version?: 1) => {
    const cwd = await workspaces.reserve(id, project, checkout, version ? await git(checkout, "rev-parse", "HEAD") : undefined, id, version);
    await workspaces.provision(id);
    store.atomic(() => store.createThread({ thread: id, runtime: "fake", project, cwd, model: null, mode: "approval_required" }, 1));
    workspaces.publishInitial(id, writers.get(id)!);
    threads.push({ thread: id, cwd });
    return cwd;
  };
  const linked = async (name: string, branch = name) => {
    const path = join(trees, name);
    await git(checkout, "worktree", "add", "-q", "-b", branch, "--", path);
    return path;
  };
  const list = (): Promise<ProjectWorkspaces> => listProjectWorkspaces(host, project, checkout);
  let rows = 0;
  const attachment = (path: string, patch: Partial<Attachment> = {}): Attachment => ({
    thread: `thr_attacher_${++rows}`, source: "linked", target: "wtl_x", project, state: "attached", data: { path },
    root: directoryIdentityAt(path)!, ...patch,
  });
  return {
    home, checkout, otherCheckout, trees, store, workspaces, host, deleted, threads, thread, managed, linked, list, attachment,
    git: (cwd: string, ...args: string[]) => git(cwd, ...args),
  };
}

/** The row of the worktree on a branch. */
const byBranch = (listing: ProjectWorkspaces, branch: string) => listing.worktrees.find(row => row.branch === `refs/heads/${branch}`);

test("the listing names the checkout, managed and user-made worktrees, refs and commits, and no location", async () => {
  await fixture(async f => {
    const one = await f.managed(ONE);
    await f.managed(TWO, 1);
    const alpha = await f.linked("alpha");
    mkdirSync(join(alpha, "sub"));
    writeFileSync(join(alpha, "sub", "new.txt"), "x");
    await f.git(f.checkout, "commit", "-q", "--allow-empty", "-m", "Second ☃ commit\n\nwith a body");
    await f.git(f.checkout, "update-ref", "refs/remotes/origin/main", "HEAD");
    await f.git(f.checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    f.thread("thr_in_checkout", f.checkout, 50);
    f.thread("thr_continued", join(one, "deeper"), 5_000);
    f.thread("thr_in_alpha", join(alpha, "sub"), 7_000);

    const listing = await f.list();
    expect(readProjectWorkspaces(JSON.parse(JSON.stringify(listing)))).toEqual(listing);
    const text = JSON.stringify(listing);
    for (const location of [f.home, f.checkout, f.trees, "worktrees/"]) expect(text).not.toContain(location);
    expect(listing.truncated).toEqual({ worktrees: false, branches: false, commits: false, retained: false });
    expect(listing.checkout).toMatchObject({ branch: "refs/heads/main", dirty: false, threads: ["thr_in_checkout"], threadCount: 1 });

    // Newest use first; unused ones after, by id. The owner leads its own worktree.
    expect(listing.worktrees.map(row => [row.source, row.branch])).toEqual([
      ["linked", "refs/heads/alpha"], ["managed", `refs/heads/bosun/${ONE}`], ["managed", `refs/heads/bosun/${TWO}`],
    ]);
    expect(listing.worktrees[0]).toMatchObject({ source: "linked", dirty: true, locked: false, attachedCount: 0,
      threads: ["thr_in_alpha"], threadCount: 1, lastUsedAt: 7_000 });
    expect(listing.worktrees[0]!.worktree).toMatch(/^wtl_[a-z2-7]{26}$/);
    expect(listing.worktrees[0]).not.toHaveProperty("owner");
    expect(listing.worktrees[1]).toMatchObject({ worktree: ONE, owner: ONE, state: "active", pinned: false, dirty: false,
      threads: [ONE, "thr_continued"], threadCount: 2, lastUsedAt: 5_000 });
    expect(listing.worktrees[1]).not.toHaveProperty("task");
    expect(listing.worktrees[2]).toMatchObject({ worktree: TWO, task: true });
    for (const row of listing.worktrees) expect(row).not.toHaveProperty("blocked");

    expect(listing.branches.map(row => row.ref).sort()).toEqual(["refs/heads/alpha", "refs/heads/bosun/thr_owner_one",
      "refs/heads/bosun/thr_owner_two", "refs/heads/main", "refs/heads/other-project", "refs/remotes/origin/main"]);
    expect(listing.commits.map(row => row.subject)).toEqual(["Second ☃ commit", "Base"]);
  });
}, 30_000);

test("hidden entries are never shown and unidentified ones are only counted", async () => {
  await fixture(async f => {
    await f.managed(ONE);
    const alpha = await f.linked("alpha");
    const gone = await f.linked("gone");
    rmSync(gone, { recursive: true });
    const listing = await f.list();
    // Not the main checkout, Bosun's own worktrees, another project's checkout or a worktree whose directory is gone.
    expect(listing.worktrees.map(row => row.branch).sort()).toEqual(["refs/heads/alpha", `refs/heads/bosun/${ONE}`]);
    expect(listing.truncated.worktrees).toBe(false);
    expect(existsSync(alpha)).toBe(true);
  });
}, 30_000);

test("an id is stable, and changes when the worktree moves, is recreated or the writer's key changes", async () => {
  await fixture(async f => {
    const alpha = await f.linked("alpha");
    const id = async () => byBranch(await f.list(), "alpha")!.worktree;
    const first = await id();
    expect(await id()).toBe(first);
    await f.git(f.checkout, "worktree", "move", alpha, `${alpha}-moved`);
    const moved = await id();
    expect(moved).not.toBe(first);
    await f.git(f.checkout, "worktree", "remove", `${alpha}-moved`);
    await f.git(f.checkout, "worktree", "add", "-q", "--", alpha, "alpha");
    const recreated = await id();
    expect(recreated).not.toBe(first);
    f.store.durable(() => f.store.log.db.run("DELETE FROM workspace_link_key"));
    expect(await id()).not.toBe(recreated);
  });
}, 30_000);

test("each verdict row is listed for its state, and a hidden candidate takes no slot", async () => {
  await fixture(async f => {
    const alpha = await f.linked("alpha");
    const one = await f.managed(ONE);
    const verdicts = async () => {
      const listing = await f.list();
      return { linked: byBranch(listing, "alpha")?.blocked ?? "attachable", managed: listing.worktrees.find(row => row.worktree === ONE)?.blocked ?? "attachable" };
    };
    expect(await verdicts()).toEqual({ linked: "attachable", managed: "attachable" });

    // Row 1: a checkout lock, a recorded removal, and a pending continuation inside or not fully known.
    const release = f.workspaces.lockCheckout(alpha);
    expect(await verdicts()).toEqual({ linked: "busy", managed: "attachable" });
    release();
    const pins = f.workspaces.continuations;
    // A live pin needs a continuation that can still commit.
    const held = pins.hold("thr_pending", alpha);
    expect(await verdicts()).toEqual({ linked: "busy", managed: "attachable" });
    held[Symbol.dispose]();
    pins.readChain = () => ({ ancestors: [], complete: false });
    const unknown = pins.hold("thr_pending", f.home);
    expect(await verdicts()).toEqual({ linked: "busy", managed: "busy" });
    unknown[Symbol.dispose]();
    f.store.log.db.query("UPDATE isolated_workspaces SET data = json_set(data, '$.removal', json('{}')) WHERE id = ?").run(ONE);
    expect(await verdicts()).toEqual({ linked: "attachable", managed: "busy" });
    f.store.log.db.query("UPDATE isolated_workspaces SET data = json_remove(data, '$.removal') WHERE id = ?").run(ONE);

    // Row 2: no identity to rely on. It concerns user-made worktrees only.
    f.host.capable = () => false;
    expect(await verdicts()).toEqual({ linked: "identity", managed: "attachable" });
    delete f.host.capable;

    // Row 3: it cannot be verified now. A remounted volume and a probe that never returns look the same.
    f.host.verifyLinked = async () => "unavailable";
    expect(await verdicts()).toEqual({ linked: "unavailable", managed: "attachable" });
    delete f.host.verifyLinked;
    if (process.getuid?.() !== 0) {
      chmodSync(join(alpha, ".git"), 0o000);
      expect((await verdicts()).linked).toBe("unavailable");
      chmodSync(join(alpha, ".git"), 0o644);
    }
    chmodSync(join(one, ".git"), 0o000);
    if (process.getuid?.() !== 0) expect((await verdicts()).managed).toBe("unavailable");
    chmodSync(join(one, ".git"), 0o644);

    // Row 4: proof that it is gone or replaced hides it.
    f.host.verifyLinked = async () => "replaced";
    expect(byBranch(await f.list(), "alpha")).toBeUndefined();
    delete f.host.verifyLinked;

    // Row 5: 32 attached or being attached, counted by identity whatever the project; missing ones do not count.
    for (let n = 0; n < 31; n++) insertAttachment(f.store.log.db, f.attachment(alpha, { project: n % 2 ? other : project }));
    insertAttachment(f.store.log.db, f.attachment(alpha, { state: "missing" }));
    expect((await verdicts()).linked).toBe("attachable");
    insertAttachment(f.store.log.db, f.attachment(alpha, { state: "prepared" }));
    expect((await verdicts()).linked).toBe("full");
    expect(byBranch(await f.list(), "alpha")!.attachedCount).toBe(33);
  });
}, 60_000);

test("a workspace whose owner thread is deleted is shown as retained, for display only", async () => {
  await fixture(async f => {
    const one = await f.managed(ONE);
    await f.managed(TWO, 1);
    insertAttachment(f.store.log.db, f.attachment(one, { source: "managed", target: ONE }));
    f.deleted.add(ONE);
    f.deleted.add(TWO);
    const listing = await f.list();
    expect(listing.worktrees).toEqual([]);
    expect(listing.retained).toEqual([
      { worktree: ONE, owner: ONE, branch: `refs/heads/bosun/${ONE}`, bytes: expect.any(Number), attachedCount: 1 },
      { worktree: TWO, owner: TWO, task: true, branch: `refs/heads/bosun/${TWO}`, bytes: expect.any(Number), attachedCount: 0 },
    ]);
    expect(listing.truncated.retained).toBe(false);
  });
}, 30_000);

test("a status that does not answer in time is unknown", async () => {
  await fixture(async f => {
    await f.linked("alpha");
    const bin = join(f.home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" status "*) exec sleep 5 ;; esac\nexec '${Bun.which("git")}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const listing = await f.list();
      expect(listing.checkout.dirty).toBeNull();
      expect(listing.worktrees[0]!.dirty).toBeNull();
    } finally {
      process.env.PATH = path;
    }
  });
}, 30_000);

test("the object stays within 64 KiB with its section budgets, the same on every call", async () => {
  await fixture(async f => {
    const long = "x".repeat(180);
    const head = await f.git(f.checkout, "rev-parse", "HEAD");
    for (let n = 0; n < 110; n++) await f.git(f.checkout, "update-ref", `refs/heads/${long}-${String(n).padStart(3, "0")}`, head);
    for (let n = 0; n < 36; n++) await f.git(f.checkout, "commit", "-q", "--allow-empty", "-m", `${long} ${n}`);
    await f.git(f.checkout, "update-ref", `refs/heads/${"y".repeat(100)}/${"z".repeat(150)}`, head);
    for (let n = 0; n < 34; n++) {
      const path = join(f.trees, `tree-${n}`);
      await f.git(f.checkout, "worktree", "add", "-q", "-b", `${long}/${String(n).padStart(2, "0")}`, "--", path);
      for (let t = 0; t < 9; t++) f.thread(`thr_${String(n).padStart(2, "0")}_${t}_${"a".repeat(80)}`, path, 1_000 + n);
    }
    const listing = await f.list();
    expect(readProjectWorkspaces(listing)).toEqual(listing);
    const size = (value: unknown) => canonicalBytes(value).length;
    expect(size(listing)).toBeLessThanOrEqual(PROJECT_WORKSPACES_MAX_BYTES);
    expect(size(listing.checkout) + size(listing.worktrees)).toBeLessThanOrEqual(38 * 1024);
    expect(size(listing.branches)).toBeLessThanOrEqual(12 * 1024);
    expect(size(listing.commits)).toBeLessThanOrEqual(8 * 1024);
    expect(listing.truncated).toEqual({ worktrees: true, branches: true, commits: true, retained: false });
    expect(listing.commits.every(row => canonicalBytes(row.subject).length <= 122)).toBe(true);
    // The most recently used come first, and what does not fit is the tail.
    expect(listing.worktrees[0]!.branch).toBe(`refs/heads/${long}/33`);
    expect(listing.worktrees[0]!.threads).toHaveLength(8);
    expect(listing.worktrees[0]!.threadCount).toBe(9);
    expect(await f.list()).toEqual(listing);
  });
}, 120_000);

test("an oversized object drops retained, then commits, branches and worktrees", () => {
  const big = "x".repeat(8_000);
  const entries = (n: number) => Array.from({ length: n }, () => ({ big }));
  const result = {
    checkout: {}, worktrees: entries(5), branches: entries(2), commits: entries(2), retained: entries(2),
    truncated: { worktrees: false, branches: false, commits: false, retained: false },
  } as unknown as ProjectWorkspaces;
  trimToCap(result);
  expect(canonicalBytes(result).length).toBeLessThanOrEqual(PROJECT_WORKSPACES_MAX_BYTES);
  expect([result.retained.length, result.commits.length, result.branches.length, result.worktrees.length]).toEqual([0, 1, 2, 5]);
  expect(result.truncated).toEqual({ worktrees: false, branches: false, commits: true, retained: true });
});
