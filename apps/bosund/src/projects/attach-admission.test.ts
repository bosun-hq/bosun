// `thread_create` with `workspace: "attach"` (protocol §5.11 "Attaching"): admission, replay, refusals that write
// nothing, the verdict it shares with the listing, and every path that releases a row.
import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addEntry, buildCommand, createDevice, deviceSigner, joinRequest, THREAD_DELETE } from "@bosun/identity";
import { LOCAL_STATE_VERSION } from "../eventlog.ts";
import { presentFences } from "../local-fences.ts";
import { Bosund } from "../bosund.ts";
import { fixture, TestClient, until, type Fixture } from "../testing/e2e.ts";
import { commitRepo } from "../testing/native-continuation.ts";
import { attachCandidates } from "./attach-targets.ts";
import { insertAttachment } from "./attachments.ts";
import { directoryIdentityAt } from "./linked-identity.ts";
import { workspaceGit } from "./workspace-git.ts";
import type { Workspaces } from "./workspaces.ts";

async function git(cwd: string, ...args: string[]): Promise<void> {
  const result = await workspaceGit(cwd)("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args);
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
}

async function world(options: Parameters<typeof fixture>[0] = {}, extra: Parameters<Fixture["bosund"]>[0] = {}) {
  const f = await fixture(options);
  const repository = join(f.dir, "repository");
  await commitRepo(repository);
  f.project.path = repository;
  mkdirSync(join(f.dir, "trees"));
  let daemon = await f.bosund(extra);
  const workspaces = () => daemon.bosund["workspaces"] as Workspaces;
  const linked = async (name: string) => {
    const path = join(f.dir, "trees", name);
    await git(repository, "worktree", "add", "-q", "-b", name, "--", path);
    return path;
  };
  const listing = () => daemon.bosund["listWorkspaces"](f.project.id);
  const idOf = async (branch: string) => (await listing()).worktrees.find(row => row.branch === `refs/heads/${branch}`)!.worktree;
  const create = (worktree: string, patch: Record<string, unknown> = {}) => ({
    op: "thread_create", ...f.newThread(), project: f.project.id, runtime: "fake", mode: "approval_required", workspace: "attach",
    worktree, ...patch,
  });
  const db = () => daemon.store.log.db;
  const rows = () => db().query<{ thread: string; target: string; state: string }, []>(
    "SELECT thread, target, state FROM workspace_attachments ORDER BY thread").all();
  /** Everything a refusal must leave alone. */
  const snapshot = () => ({
    rows: rows(), preparations: daemon.store.preparedThreads().map(row => row.thread), threads: daemon.store.threads().map(row => row.thread),
    workspaces: db().query("SELECT data FROM isolated_workspaces ORDER BY id").all(), fences: presentFences(db()).map(row => row.name),
    sequence: db().query("SELECT value FROM workspace_attach_seq").get(),
  });
  const owner = async () => {
    const thread = await f.createThread("fake", { workspace: "worktree" });
    return { thread, path: daemon.store.thread(thread)!.cwd };
  };
  const item = (thread: string) => daemon.store.item(thread, "itm_workspace")?.data;
  const row = (id: string) => JSON.parse(db().query<{ data: string }, [string]>("SELECT data FROM isolated_workspaces WHERE id = ?")
    .get(id)!.data) as Record<string, unknown>;
  return {
    f, repository, workspaces, linked, listing, idOf, create, db, rows, snapshot, owner, item, row,
    daemon: () => daemon,
    async restart() {
      await daemon.bosund.stop();
      daemon.store.close();
      daemon = await f.bosund(extra);
    },
  };
}

test("a thread attaches to a managed and to a user-made worktree, replays, and releases both when deleted", async () => {
  const w = await world({ signedRelay: true, deletionFixture: true });
  const { f } = w;
  const path = process.env.PATH;
  try {
    const owner = await w.owner();
    const mine = await w.linked("mine");
    writeFileSync(join(mine, "untracked.txt"), "keep");
    // Every git invocation from here on is recorded.
    const bin = join(f.dir, "bin");
    mkdirSync(bin);
    const calls = join(f.dir, "git.log");
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${calls}'\nexec '${Bun.which("git")}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${path}`;

    const managed = w.create(owner.thread);
    const userMade = w.create(await w.idOf("mine"));
    for (const request of [managed, userMade]) {
      expect(await f.client.call(request)).toMatchObject({ outcome: "accepted", disposition: "applied" });
      await f.follow(request.thread);
    }
    expect(w.rows().map(row => row.state)).toEqual(["attached", "attached"]);
    expect(presentFences(w.db()).map(row => row.name)).toEqual(["worktree_attach"]);
    expect(w.db().query("PRAGMA user_version").get()).toEqual({ user_version: LOCAL_STATE_VERSION });

    const store = w.daemon().store;
    expect(store.thread(managed.thread)!.cwd).toBe(owner.path);
    expect(store.thread(userMade.thread)!.cwd).toBe(mine);
    expect(store.item(managed.thread, "itm_workspace_attachment")!.data).toEqual({
      workspace: owner.thread, source: "managed", owner: owner.thread, branch: `refs/heads/bosun/${owner.thread}`, state: "attached",
    });
    expect(store.item(userMade.thread, "itm_workspace_attachment")!.data).toEqual(
      { workspace: userMade.worktree, source: "linked", branch: "refs/heads/mine", state: "attached" });
    for (const request of [managed, userMade]) expect(store.item(request.thread, "itm_thread")!.data.project).toEqual({ id: f.project.id });
    // The owner's item says who holds its workspace.
    await until(() => !!w.item(owner.thread)?.attached, 5_000, "owner item");
    expect(w.item(owner.thread)).toMatchObject({ state: "kept", cleanAt: null, held: true, attached: [managed.thread] });

    // A replay compares the stored intent and never resolves the id again.
    expect(await f.client.call(managed)).toMatchObject({ outcome: "accepted" });
    for (const patch of [{ worktree: userMade.worktree }, { workspace: "shared", worktree: undefined }, { workspace: "worktree", worktree: undefined },
      { mode: "read_only" }]) {
      const body = Object.fromEntries(Object.entries({ ...managed, ...patch }).filter(([, value]) => value !== undefined));
      expect(await f.client.call(body as never)).toMatchObject({ outcome: "rejected", reason: "thread_exists" });
    }
    expect(w.rows()).toHaveLength(2);

    expect(await f.client.call({ op: "send", thread: userMade.thread, text: "hello", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(userMade.thread, body => body.kind === "run" && body.status === "completed", "run");

    // Nothing names a location: not the items, and nothing the relay stores in the clear.
    for (const file of [join(f.dir, "relay.db"), join(f.dir, "relay.db-wal")].filter(existsSync)) {
      const stored = readFileSync(file).toString("latin1");
      for (const secret of [mine, owner.path, "workspace_attachment"]) expect(stored).not.toContain(secret);
    }

    const roster = w.row(owner.thread).roster as number;
    for (const request of [managed, userMade]) {
      expect(await f.client.call({ op: THREAD_DELETE, thread: request.thread, expiresAt: Date.now() + 30_000 }))
        .toMatchObject({ outcome: "accepted" });
    }
    expect(w.rows()).toEqual([]);
    expect(presentFences(w.db()).map(row => row.name)).toEqual([]);
    expect(w.row(owner.thread).roster).toBe(roster + 1);
    await until(() => !w.item(owner.thread)?.held, 5_000, "owner released");

    // Bosun never wrote to, locked, pruned, moved or removed the user-made worktree.
    const forbidden = readFileSync(calls, "utf8").split("\n").filter(line =>
      / worktree (prune|lock|move|remove|repair|unlock)( |$)/.test(line) ||
      line.includes(mine) && / (checkout|switch|commit|update-ref|reset|clean|stash|merge|rebase) /.test(line));
    expect(forbidden).toEqual([]);
    expect(existsSync(join(mine, "untracked.txt"))).toBe(true);
  } finally {
    process.env.PATH = path;
    await f.cleanup();
  }
}, 60_000);

test("each refusal writes nothing, and the listing gave the same verdict for the same state", async () => {
  const w = await world();
  const { f } = w;
  try {
    const owner = await w.owner();
    const mine = await w.linked("mine");
    const id = await w.idOf("mine");
    const verdict = async (worktree: string) => (await w.listing()).worktrees.find(row => row.worktree === worktree)?.blocked;
    const refused = async (worktree: string, listed: string | undefined, reason: string, patch: Record<string, unknown> = {}) => {
      const before = w.snapshot();
      expect(await verdict(worktree)).toBe(listed as never);
      expect(await f.client.call(w.create(worktree, patch))).toMatchObject({ outcome: "rejected", reason });
      expect(w.snapshot()).toEqual(before);
    };
    const admitted = async (worktree: string) => {
      expect(await verdict(worktree)).toBeUndefined();
      const request = w.create(worktree);
      expect(await f.client.call(request)).toMatchObject({ outcome: "accepted" });
      w.daemon().store.atomic(() => {
        w.db().query("DELETE FROM workspace_attachments WHERE thread = ?").run(request.thread);
      });
    };

    for (const patch of [{ base: "main" }, { workspace: "shared" }, { workspace: "worktree" }, { project: null }, { worktree: "/somewhere" }]) {
      const before = w.snapshot();
      expect(await f.client.call(w.create(id, patch))).toMatchObject({ outcome: "rejected", reason: "invalid" });
      expect(w.snapshot()).toEqual(before);
    }
    const other = w.create(id);
    expect(await f.client.call({ ...other, thread: w.create(id).thread })).toMatchObject({ outcome: "rejected", reason: "bad_thread_id" });
    // Another machine cannot attach: the attach form is a client's decision.
    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
    await peer.connect();
    expect(await peer.result(await peer.command(w.create(id)))).toMatchObject({ outcome: "rejected", reason: "not_client" });
    peer.disconnect();
    await refused(`wtl_${"a".repeat(26)}`, undefined, "not_found");
    await refused("thr_nobody", undefined, "not_found");

    await admitted(id);
    await admitted(owner.thread);

    // busy: a pending continuation inside, and a recorded removal.
    const pin = w.workspaces().continuations.hold("thr_pending", mine);
    await refused(id, "busy", "busy");
    pin[Symbol.dispose]();
    w.db().query("UPDATE isolated_workspaces SET data = json_set(data, '$.removal', json('{}')) WHERE id = ?").run(owner.thread);
    await refused(owner.thread, "busy", "busy");
    w.db().query("UPDATE isolated_workspaces SET data = json_remove(data, '$.removal') WHERE id = ?").run(owner.thread);

    // identity and unavailable, through the file system seams.
    const host = w.daemon().bosund["attachHost"]();
    const attachHost = spyOn(w.daemon().bosund as unknown as { attachHost(): typeof host }, "attachHost");
    attachHost.mockImplementation(() => ({ ...host, capable: () => false }));
    await refused(id, "identity", "workspace_ineligible");
    attachHost.mockImplementation(() => ({ ...host, verifyLinked: async () => "unavailable" }));
    await refused(id, "unavailable", "unavailable");
    attachHost.mockRestore();
    if (process.getuid?.() !== 0) {
      chmodSync(join(mine, ".git"), 0o000);
      await refused(id, "unavailable", "not_readable");
      chmodSync(join(mine, ".git"), 0o644);
    }

    // full: 32 attached through any project, counted by the directory's identity.
    for (let n = 0; n < 32; n++) {
      insertAttachment(w.db(), { thread: `thr_full_${n}`, source: "linked", target: "wtl_other", project: n < 16 ? f.project.id : "prj_other",
        state: "attached", data: {}, root: directoryIdentityAt(mine)! });
    }
    await refused(id, "full", "workspace_ineligible");
    w.daemon().store.atomic(() => w.db().run("DELETE FROM workspace_attachments"));

    // The id names identities and the writer's key: a recreated worktree and a new key both retire it.
    await git(w.repository, "worktree", "remove", mine);
    await git(w.repository, "worktree", "add", "-q", "--", mine, "mine");
    await refused(id, undefined, "not_found");
    const fresh = await w.idOf("mine");
    w.daemon().store.durable(() => w.db().run("DELETE FROM workspace_link_key"));
    await refused(fresh, undefined, "not_found");
    // A worktree that cannot be identified might be the one named.
    const gone = await w.linked("gone");
    const absent = `wtl_${"b".repeat(26)}`;
    await refused(absent, undefined, "not_found");
    Bun.spawnSync(["rm", "-rf", gone]);
    await refused(absent, undefined, "unavailable");
  } finally {
    await f.cleanup();
  }
}, 90_000);

test("the verdict runs under the target's lock, and the transaction decides on what changed meanwhile", async () => {
  const w = await world();
  const { f } = w;
  try {
    const mine = await w.linked("mine");
    const id = await w.idOf("mine");
    const identity = directoryIdentityAt(mine)!;
    const host = w.daemon().bosund["attachHost"]();
    const attachHost = spyOn(w.daemon().bosund as unknown as { attachHost(): typeof host }, "attachHost");
    const during = async (change: () => void, reason: string) => {
      const held: boolean[] = [];
      attachHost.mockImplementation(() => ({ ...host, verifyLinked: async () => {
        held.push(w.workspaces()["tails"].has(`root:${identity.device}:${identity.inode}`));
        change();
        return "verified";
      } }));
      const before = w.rows().length;
      expect(await f.client.call(w.create(id))).toMatchObject({ outcome: "rejected", reason });
      expect(held).toEqual([true]);
      return w.rows().length - before;
    };
    let pin: Disposable | undefined;
    expect(await during(() => { pin = w.workspaces().continuations.hold("thr_pending", mine); }, "busy")).toBe(0);
    pin![Symbol.dispose]();
    expect(await during(() => {
      for (let n = 0; n < 32; n++) insertAttachment(w.db(), { thread: `thr_full_${n}`, source: "linked", target: "wtl_other",
        project: f.project.id, state: "prepared", data: {}, root: identity });
    }, "workspace_ineligible")).toBe(32);
    attachHost.mockRestore();
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("every release path drops the row with its counter: rejection, rollback, startup sweep and purge", async () => {
  const w = await world({ signedRelay: true, deletionFixture: true });
  const { f } = w;
  try {
    const owner = await w.owner();
    const roster = () => (w.row(owner.thread).roster ?? 0) as number;

    // Rejected by the relay: the row goes in the transaction that rejects; the intent stays for replay.
    const rejection = spyOn(Bosund.prototype as any, "waitForSelfGrant").mockResolvedValue("unavailable");
    const rejected = w.create(owner.thread);
    expect(await f.client.call(rejected)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    rejection.mockRestore();
    expect(w.rows()).toEqual([]);
    expect(roster()).toBe(2);
    expect(presentFences(w.db())).toEqual([]);
    expect(await f.client.call(rejected)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(await f.client.call({ ...rejected, mode: "read_only" })).toMatchObject({ outcome: "rejected", reason: "thread_exists" });
    expect(w.rows()).toEqual([]);

    // The direct path failing before genesis.
    const writable = w.daemon().bosund as unknown as { grantFirst: boolean };
    writable.grantFirst = false;
    const key = spyOn(w.daemon().identity, "createThreadKey").mockImplementationOnce(() => { throw new Error("crash"); });
    const rolled = w.create(owner.thread);
    expect(await f.client.call(rolled)).toMatchObject({ outcome: "rejected" });
    key.mockRestore();
    writable.grantFirst = true;
    expect(w.rows()).toEqual([]);
    expect(roster()).toBe(4);

    // A preparation holds the workspace before its thread exists, and survives a restart.
    const holding = spyOn(Bosund.prototype as any, "waitForSelfGrant").mockResolvedValue("retry");
    const pending = w.create(owner.thread);
    const command = await f.client.command(pending);
    await until(() => !!w.daemon().store.preparedThread(pending.thread), 5_000, "preparation");
    await until(() => !!w.item(owner.thread)?.held, 5_000, "held while preparing");
    expect(w.item(owner.thread)).not.toHaveProperty("attached");
    // A prepared row with neither preparation nor thread is a crash before the preparation was written.
    w.workspaces().recordAttachment({ thread: "thr_orphan", source: "managed", target: owner.thread, project: f.project.id,
      state: "prepared", data: {}, root: directoryIdentityAt(owner.path)! });
    await w.restart();
    expect(w.rows()).toEqual([{ thread: pending.thread, target: owner.thread, state: "prepared" }]);
    expect(roster()).toBe(7);
    holding.mockRestore();
    expect(await f.client.result(command)).toMatchObject({ outcome: "accepted" });
    expect(w.rows()).toEqual([{ thread: pending.thread, target: owner.thread, state: "attached" }]);

    // Purge: the row, the counter and the thread go together or not at all.
    await f.follow(pending.thread);
    w.db().run(`CREATE TEMP TRIGGER fail_purge BEFORE DELETE ON main.thread_state WHEN old.thread = '${pending.thread}'
      BEGIN SELECT RAISE(ABORT, 'crash'); END`);
    const before = { rows: w.rows(), roster: roster() };
    const deletion = await f.client.command({ op: THREAD_DELETE, thread: pending.thread, expiresAt: Date.now() + 30_000 });
    await until(() => w.daemon().store.deletionFenced(pending.thread), 5_000, "deletion admitted");
    await Bun.sleep(300);
    expect({ rows: w.rows(), roster: roster() }).toEqual(before);
    w.db().run("DROP TRIGGER temp.fail_purge");
    await w.restart();
    await f.client.result(deletion, 10_000);
    await until(() => w.rows().length === 0, 10_000, "purged");
    expect(roster()).toBe(before.roster + 1);
    expect(presentFences(w.db())).toEqual([]);
  } finally {
    await f.cleanup();
  }
}, 60_000);

test("a worktree the listing could not fit is still admitted, and an attached one is never cleaned", async () => {
  const w = await world();
  const { f } = w;
  try {
    const owner = await w.owner();
    for (let n = 0; n < 33; n++) await w.linked(`tree-${String(n).padStart(2, "0")}`);
    const listing = await w.listing();
    expect(listing.truncated.worktrees).toBe(true);
    const shown = new Set(listing.worktrees.map(row => row.worktree));
    const all = await attachCandidates(w.daemon().bosund["attachHost"](), f.project.id, w.repository);
    const unlisted = all.candidates.find(candidate => !shown.has(candidate.id))!;
    expect(await f.client.call(w.create(unlisted.id))).toMatchObject({ outcome: "accepted" });

    const attacher = w.create(owner.thread);
    expect(await f.client.call(attacher)).toMatchObject({ outcome: "accepted" });
    expect(await f.client.call({ op: "workspace_action", action: "clean_now", workspace: owner.thread }))
      .toMatchObject({ outcome: "rejected", reason: "workspace_ineligible" });
    expect(await f.client.call({ op: "workspace_action", action: "clean_completed" })).toMatchObject({ outcome: "accepted" });
    expect(existsSync(owner.path)).toBe(true);
  } finally {
    await f.cleanup();
  }
}, 90_000);

test("clean now is refused while a thread is attached, archiving it changes nothing, and deleting it lifts the hold", async () => {
  const archived = new Set<string>();
  const w = await world({ signedRelay: true, deletionFixture: true }, { isThreadArchived: thread => archived.has(thread) });
  const { f } = w;
  const device = createDevice("client");
  const attacherClient = new TestClient(device, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    const added = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(device, f.account), Date.now());
    f.client.list.append(added);
    await f.client.publish(added);
    await until(() => w.daemon().identity.list.isActive(device.device), 5_000, "second client enrolled");
    await attacherClient.connect();
    const owner = await w.owner();
    expect(await f.client.call({ op: "send", thread: owner.thread, text: "work", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(owner.thread, body => body.kind === "run" && body.status === "completed", "owner run");
    const attacher = w.create(owner.thread);
    expect(await attacherClient.call(attacher)).toMatchObject({ outcome: "accepted" });
    await attacherClient.fetchGrants();
    await until(() => attacherClient.keyrings.has(attacher.thread), 5_000, "second client attachment grant");
    attacherClient.sub(attacher.thread);
    expect(await attacherClient.waitFor(attacher.thread, body => body.kind === "workspace_attachment"))
      .toMatchObject({ data: { workspace: owner.thread, owner: owner.thread, state: "attached" } });
    const clean = () => f.client.call({ op: "workspace_action", action: "clean_now", workspace: owner.thread });
    expect(await clean()).toMatchObject({ outcome: "rejected", reason: "workspace_ineligible" });
    archived.add(attacher.thread);
    await w.daemon().bosund.sweepWorkspaces();
    expect(await clean()).toMatchObject({ outcome: "rejected", reason: "workspace_ineligible" });
    expect(w.item(owner.thread)).toMatchObject({ state: "kept", held: true, attached: [attacher.thread] });
    expect(existsSync(owner.path)).toBe(true);

    expect(await attacherClient.call({ op: THREAD_DELETE, thread: attacher.thread, expiresAt: Date.now() + 30_000 }))
      .toMatchObject({ outcome: "accepted" });
    await until(() => !w.item(owner.thread)?.held, 5_000, "owner released");
    expect(await clean()).toMatchObject({ outcome: "accepted" });
    await until(() => !existsSync(owner.path), 5_000, "worktree removed");
  } finally {
    attacherClient.disconnect();
    await f.cleanup();
  }
}, 60_000);

test("listing refuses a machine and replays the saved client answer", async () => {
  const w = await world();
  const { f } = w;
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
  try {
    const request = { op: "project_workspaces", project: f.project.id };
    const before = w.snapshot();
    await peer.connect();
    expect(await peer.result(await peer.command(request))).toMatchObject({ outcome: "rejected", reason: "not_client" });
    expect(w.snapshot()).toEqual(before);

    const id = "cmd_workspace_listing_replay";
    const envelope = buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device, id, body: request });
    await f.client.command(request, { id });
    const initial = await f.client.result(id);
    expect(initial).toMatchObject({ outcome: "accepted" });
    await w.linked("added-after-listing");
    expect((await w.listing()).worktrees).toHaveLength(1);
    const { bosund, store } = w.daemon();
    const saved = store.ledger(f.client.keys.device, id)!;
    expect(saved.resultQueued).toBe(true);
    const send = spyOn(bosund as unknown as { sendMailbox(message: unknown): void }, "sendMailbox");
    try {
      await bosund.handleCommand(envelope as unknown as Record<string, unknown>);
      expect(send).toHaveBeenCalledWith(saved.result);
      expect(store.ledger(f.client.keys.device, id)).toEqual(saved);
    } finally {
      send.mockRestore();
    }
  } finally {
    peer.disconnect();
    await f.cleanup();
  }
}, 30_000);

test("missing and forged client signatures cannot execute either attach command", async () => {
  const w = await world();
  const { f } = w;
  try {
    await w.linked("mine");
    const requests = [{ op: "project_workspaces", project: f.project.id }, w.create(await w.idOf("mine"))];
    const { bosund, store } = w.daemon();
    const forged = { ...createDevice("client"), device: f.client.keys.device };
    for (const body of requests) {
      const id = `cmd_unsigned_${body.op}`;
      const build = (from: typeof f.client.keys) =>
        buildCommand({ list: f.client.list, from, to: f.machine.device, id, body });
      const { sig: _signature, ...unsigned } = build(f.client.keys);
      const before = w.snapshot();
      for (const envelope of [unsigned, build(forged)]) {
        await bosund.handleCommand(envelope);
        expect(store.ledger(f.client.keys.device, id)).toBeNull();
        expect(w.snapshot()).toEqual(before);
      }
      expect(await f.client.call(body, { id })).toMatchObject({ outcome: "accepted" });
    }
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("two standing matches for a listed id refuse attachment without writing state", async () => {
  const w = await world();
  try {
    const owner = await w.owner();
    const workspaces = w.workspaces();
    const original = workspaces.managedTargets.bind(workspaces);
    const seam = spyOn(workspaces, "managedTargets").mockImplementation(project => {
      const targets = original(project);
      const match = targets.find(target => target.id === owner.thread);
      return match ? [...targets, match] : targets;
    });
    try {
      const before = w.snapshot();
      expect((await w.listing()).worktrees.filter(row => row.worktree === owner.thread)).toHaveLength(2);
      expect(await w.f.client.call(w.create(owner.thread))).toMatchObject({ outcome: "rejected", reason: "conflict" });
      expect(w.snapshot()).toEqual(before);
    } finally {
      seam.mockRestore();
    }
  } finally {
    await w.f.cleanup();
  }
}, 30_000);
