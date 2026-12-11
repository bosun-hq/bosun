// Native history continuation beside attached worktrees (protocol §5.2): a directory inside one is refused, and a
// pending continuation keeps one from being attached around it. Rows are written by the admission transaction here;
// no command attaches yet.
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Bosund } from "../bosund.ts";
import type { Attachment } from "../projects/attachments.ts";
import { attachWorktree } from "../projects/attach-targets.ts";
import { deleteAttachment } from "../projects/attachments.ts";
import { ancestorChain, directoryIdentityAt, systemReaders } from "../projects/linked-identity.ts";
import { workspaceGit } from "../projects/workspace-git.ts";
import type { Workspaces } from "../projects/workspaces.ts";
import { until } from "../testing/e2e.ts";
import { continuationHarness } from "../testing/native-continuation.ts";

type Daemon = Awaited<ReturnType<Awaited<ReturnType<typeof continuationHarness>>["start"]>>;
const workspaces = (daemon: Daemon) => daemon.bosund["workspaces"] as Workspaces;
const refused = { outcome: "rejected", reason: "unavailable" };
const accepted = { outcome: "accepted", disposition: "applied" };

/** Record every pin written and removed, with what had committed by the time of the removal. */
function watchPins(daemon: Daemon) {
  const db = daemon.store.log.db;
  db.run(`CREATE TEMP TABLE pin_log (event TEXT, thread TEXT, complete INTEGER, committed INTEGER, rejected TEXT);
    CREATE TEMP TRIGGER pin_written AFTER INSERT ON main.continuation_pins BEGIN
      INSERT INTO pin_log VALUES ('written', new.thread, new.complete, 0, NULL); END;
    CREATE TEMP TRIGGER pin_removed AFTER DELETE ON main.continuation_pins BEGIN
      INSERT INTO pin_log VALUES ('removed', old.thread, old.complete,
        (SELECT COUNT(*) FROM thread_state WHERE thread = old.thread),
        (SELECT json_extract(intent, '$.rejected') FROM thread_prepare WHERE thread = old.thread)); END;`);
  return (thread: string) => db.query<{ event: string; complete: number; committed: number; rejected: string | null }, [string]>(
    "SELECT event, complete, committed, rejected FROM pin_log WHERE thread = ?").all(thread);
}
const pinned = (daemon: Daemon) => daemon.store.log.db.query<{ thread: string }, []>("SELECT thread FROM continuation_pins ORDER BY thread")
  .all().map(row => row.thread);
const absent = (daemon: Daemon, thread: string) => {
  expect(daemon.store.thread(thread)).toBeNull();
  expect(daemon.store.preparedThread(thread)).toBeNull();
  expect(pinned(daemon)).not.toContain(thread);
};

let rows = 0;
function row(project: string, directory: string, patch: Partial<Attachment> = {}): Attachment {
  const n = ++rows;
  return {
    thread: `thr_attacher_${n}`, source: "linked", target: "wtl_" + "a".repeat(26), project, state: "prepared", data: {},
    root: directoryIdentityAt(directory)!, ...patch,
  };
}
/** The answer of one attach admission, and the row removed again so cases stay independent. */
function tryAttach(daemon: Daemon, attachment: Attachment): string {
  try { workspaces(daemon).recordAttachment(attachment); } catch (error) { return (error as { code: string }).code; }
  deleteAttachment(daemon.store.log.db, attachment.thread);
  return "recorded";
}

async function world() {
  const h = await continuationHarness();
  const { f, checkout } = h;
  const userTree = join(checkout, "user-tree");
  await workspaceGit(checkout)("worktree", "add", "-q", "-b", "user", "--", userTree);
  const shared = join(checkout, "shared");
  const inner = join(shared, "inner");
  const sub = join(checkout, "sub");
  const elsewhere = join(f.dir, "elsewhere");
  const deep = join(checkout, ...Array<string>(70).fill("d"));
  for (const path of [inner, sub, elsewhere, deep]) await mkdir(path, { recursive: true });
  for (const path of [checkout, userTree, inner, sub, deep]) await h.session(path);
  return { ...h, userTree, shared, inner, sub, elsewhere, deep };
}

test("a directory inside an attached worktree of any project is refused for both methods, and writes nothing", async () => {
  const w = await world();
  const { f } = w;
  try {
    await w.start();
    const managed = f.newThread();
    expect(await f.client.call({ op: "thread_create", ...managed, project: w.project, runtime: "claude", workspace: "worktree" }))
      .toMatchObject({ outcome: "accepted" });
    const worktree = join(f.dir, "worktrees", managed.thread);
    await w.stop();
    mkdirSync(join(worktree, "sub"));
    await w.session(worktree);
    await w.session(join(worktree, "sub"));
    const daemon = await w.start();
    const log = watchPins(daemon);
    const both = async (cwd: string, expected: Record<string, unknown>) => {
      for (const method of ["context", "native"] as const) {
        const request = w.request(cwd, method);
        expect(await f.client.call(request)).toMatchObject(expected);
        if (expected === refused) {
          absent(daemon, request.thread);
          expect(log(request.thread)).toEqual([]);
        } else {
          // A pin is written for every continuation and removed with the commit.
          expect(log(request.thread).map(entry => entry.event)).toEqual(["written", "removed"]);
          expect(pinned(daemon)).toEqual([]);
        }
      }
    };
    const during = async (attachment: Attachment, work: () => Promise<void>) => {
      workspaces(daemon).recordAttachment(attachment);
      try { await work(); } finally { deleteAttachment(daemon.store.log.db, attachment.thread); }
    };

    for (const state of ["prepared", "attached"] as const) {
      await during(row(w.project, w.userTree, { state }), async () => {
        await both(w.userTree, refused);
        await both(w.checkout, accepted);
      });
      await during(row(w.project, worktree, { state, source: "managed", target: managed.thread }), async () => {
        await both(worktree, refused);
        await both(join(worktree, "sub"), refused);
        await both(w.userTree, accepted);
      });
    }
    // A worktree attached under another project that physically contains the session's directory.
    await during(row(w.otherProject, w.shared), () => both(w.inner, refused));
    // A worktree found missing no longer counts.
    await during(row(w.project, w.userTree, { state: "missing" }), () => both(w.userTree, accepted));
    // A changed device number: the inode and birth time still identify the directory; without a birth time they cannot.
    const real = directoryIdentityAt(w.userTree)!;
    await during(row(w.project, w.userTree, { root: { ...real, device: "999999" } }), () => both(w.userTree, refused));
    await during(row(w.project, w.userTree, { root: { ...real, device: "999999", birthtimeNs: "0" } }),
      () => both(w.userTree, accepted));
    // Replaced at the same path, the directory is another one.
    await during(row(w.project, w.userTree), async () => {
      renameSync(w.userTree, `${w.userTree}-moved`);
      mkdirSync(w.userTree);
      await both(w.userTree, accepted);
    });
  } finally {
    await f.cleanup();
  }
}, 60_000);

test("a directory whose ancestors cannot all be read is refused only while a worktree is attached, and blocks attaching", async () => {
  const w = await world();
  const { f } = w;
  try {
    const daemon = await w.start();
    const pins = workspaces(daemon).continuations;
    let clock = 0;
    const cases: [string, string, typeof pins.readChain][] = [
      ["too deep", w.deep, ancestorChain],
      ["too slow", w.sub, path => ancestorChain(path, { ...systemReaders, now: () => (clock += 100) })],
      ["unreadable", w.sub, path => ancestorChain(path, { ...systemReaders, lstat: candidate => {
        if (candidate === dirname(w.checkout)) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return systemReaders.lstat(candidate);
      } })],
    ];
    const log = watchPins(daemon);
    for (const [, cwd, readChain] of cases) {
      pins.readChain = readChain;
      // With nothing attached the answer is as before, and while the pin lives nothing can be attached.
      const attempts: string[] = [];
      w.gate.wait = async () => { attempts.push(tryAttach(daemon, row(w.project, w.elsewhere))); };
      const request = w.request(cwd, "native");
      expect(await f.client.call(request)).toMatchObject(accepted);
      expect(attempts).toEqual(["busy"]);
      expect(log(request.thread)).toMatchObject([{ event: "written", complete: 0 }, { event: "removed" }]);
      expect(tryAttach(daemon, row(w.project, w.elsewhere))).toBe("recorded");
      w.gate.wait = undefined;

      const attached = row(w.project, w.elsewhere);
      workspaces(daemon).recordAttachment(attached);
      const blocked = w.request(cwd);
      expect(await f.client.call(blocked)).toMatchObject(refused);
      absent(daemon, blocked.thread);
      deleteAttachment(daemon.store.log.db, attached.thread);
    }
  } finally {
    await f.cleanup();
  }
}, 60_000);

test("whichever of a continuation and an attachment is written first excludes the other", async () => {
  const w = await world();
  const { f } = w;
  try {
    const daemon = await w.start();
    const paused = async (during: (thread: string) => void) => {
      const request = w.request(w.userTree, "native");
      w.gate.wait = async () => { during(request.thread); };
      const result = await f.client.call(request);
      w.gate.wait = undefined;
      return { request, result };
    };

    // Continuation first, from no rows at all.
    let first = "";
    const continued = await paused(() => { first = tryAttach(daemon, row(w.project, w.userTree)); });
    expect(first).toBe("busy");
    expect(continued.result).toMatchObject(accepted);
    expect(tryAttach(daemon, row(w.project, w.userTree))).toBe("recorded");

    // An unrelated attachment in between: the destination write checks again and admits.
    const unrelated = row(w.project, w.elsewhere);
    const admitted = await paused(() => workspaces(daemon).recordAttachment(unrelated));
    expect(admitted.result).toMatchObject(accepted);
    deleteAttachment(daemon.store.log.db, unrelated.thread);

    // A pin an attachment missed: the destination write finds the row and refuses.
    const missed = row(w.project, w.userTree);
    const lost = await paused(thread => {
      daemon.store.atomic(() => workspaces(daemon).continuations.remove(thread));
      workspaces(daemon).recordAttachment(missed);
    });
    expect(lost.result).toMatchObject(refused);
    absent(daemon, lost.request.thread);

    // Attachment first.
    const later = w.request(w.userTree, "native");
    expect(await f.client.call(later)).toMatchObject(refused);
    absent(daemon, later.thread);
  } finally {
    await f.cleanup();
  }
}, 60_000);

test("a pin lives until the destination commits or is rejected, in that transaction, and no longer than a failure", async () => {
  const w = await world();
  const { f } = w;
  const grant = spyOn(Bosund.prototype as unknown as { waitForSelfGrant(thread: string): Promise<string> }, "waitForSelfGrant");
  grant.mockRestore();
  try {
    let daemon = await w.start();
    let log = watchPins(daemon);

    // Grant-first, the path of a signed daemon: removed with genesis.
    const granted = w.request(w.checkout);
    expect(await f.client.call(granted)).toMatchObject(accepted);
    expect(log(granted.thread)).toMatchObject([{ event: "written" }, { event: "removed", committed: 1 }]);

    // Direct, as under a shared development token: also removed with genesis.
    const writable = daemon.bosund as unknown as { grantFirst: boolean };
    writable.grantFirst = false;
    const direct = w.request(w.checkout);
    expect(await f.client.call(direct)).toMatchObject(accepted);
    expect(log(direct.thread)).toMatchObject([{ event: "written" }, { event: "removed", committed: 1 }]);
    writable.grantFirst = true;

    // Rejection: removed with it.
    const rejection = spyOn(Bosund.prototype as any, "waitForSelfGrant").mockResolvedValue("unavailable");
    const rejected = w.request(w.checkout);
    expect(await f.client.call(rejected)).toMatchObject(refused);
    rejection.mockRestore();
    expect(daemon.store.preparedThread(rejected.thread)).toMatchObject({ rejected: "unavailable" });
    expect(log(rejected.thread)).toMatchObject([{ event: "written" }, { event: "removed", committed: 0, rejected: "unavailable" }]);

    // A failure after the pin was written.
    w.gate.wait = async () => { throw new Error("fork refused"); };
    const abandoned = w.request(w.checkout, "native");
    expect(await f.client.call(abandoned)).toMatchObject({ outcome: "rejected" });
    w.gate.wait = undefined;
    expect(log(abandoned.thread).map(entry => entry.event)).toEqual(["written", "removed"]);
    absent(daemon, abandoned.thread);

    // Grant-first with the grant outstanding: the pin survives the request and a restart.
    const holding = spyOn(Bosund.prototype as any, "waitForSelfGrant").mockResolvedValue("retry");
    const waiting = w.request(w.userTree);
    const command = await f.client.command(waiting);
    await until(() => !!daemon.store.preparedThread(waiting.thread), 5_000, "preparation");
    expect(pinned(daemon)).toEqual([waiting.thread]);
    expect(tryAttach(daemon, row(w.project, w.userTree))).toBe("busy");

    // Pins a restart must drop: committed, rejected and never prepared, one of them with an incomplete chain.
    const seed = (thread: string, complete = 1) => daemon.store.log.db.run(
      "INSERT INTO continuation_pins VALUES (?, '[]', ?)", [thread, complete]);
    seed(granted.thread);
    seed(rejected.thread);
    seed("thr_never_prepared");
    seed("thr_never_prepared_incomplete", 0);
    await w.stop();
    daemon = await w.start();
    expect(pinned(daemon)).toEqual([waiting.thread]);
    expect(tryAttach(daemon, row(w.project, w.userTree))).toBe("busy");
    expect(tryAttach(daemon, row(w.project, w.elsewhere))).toBe("recorded");

    log = watchPins(daemon);
    holding.mockRestore();
    expect(await f.client.result(command)).toMatchObject(accepted);
    expect(log(waiting.thread)).toMatchObject([{ event: "removed", committed: 1 }]);
    expect(pinned(daemon)).toEqual([]);
    expect(tryAttach(daemon, row(w.project, w.userTree))).toBe("recorded");
  } finally {
    await f.cleanup();
  }
}, 60_000);

test("pins an older writer left behind by finishing its continuations are swept", async () => {
  const w = await world();
  const { f } = w;
  const holding = spyOn(Bosund.prototype as any, "waitForSelfGrant").mockResolvedValue("retry");
  try {
    let daemon = await w.start();
    const requests = [w.request(w.userTree), w.request(w.checkout)];
    for (const request of requests) {
      await f.client.command(request);
      await until(() => !!daemon.store.preparedThread(request.thread), 5_000, "preparation");
    }
    // A writer without pins commits one and rejects the other, leaving both rows.
    const [committed, rejected] = requests as [typeof requests[number], typeof requests[number]];
    daemon.store.durable(() => {
      daemon.store.createThread(daemon.store.preparedThread(committed.thread)!, Date.now());
      daemon.store.clearThreadPrepare(committed.thread);
      daemon.store.rejectThreadPrepare(daemon.store.preparedThread(rejected.thread)!, "unavailable");
    });
    expect(pinned(daemon).length).toBe(2);
    await w.stop();
    daemon = await w.start();
    expect(pinned(daemon)).toEqual([]);
    expect(tryAttach(daemon, row(w.project, w.userTree))).toBe("recorded");
  } finally {
    holding.mockRestore();
    await f.cleanup();
  }
}, 60_000);

test("a continuation inside a subdirectory of an unattached managed worktree counts as activity in it", async () => {
  const h = await continuationHarness();
  const { f } = h;
  try {
    await h.start();
    const managed = f.newThread();
    expect(await f.client.call({ op: "thread_create", ...managed, project: h.project, runtime: "claude", workspace: "worktree" }))
      .toMatchObject({ outcome: "accepted" });
    const worktree = join(f.dir, "worktrees", managed.thread);
    const sub = join(worktree, "sub", "dir");
    await h.stop();
    mkdirSync(sub, { recursive: true });
    await h.session(sub);
    const daemon = await h.start();
    // The owner has finished a turn, so only the continued thread can keep its worktree.
    await f.follow(managed.thread);
    expect(await f.client.call({ op: "send", thread: managed.thread, text: "done", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(managed.thread, body => body.kind === "run" && body.status === "completed");
    const request = h.request(sub);
    expect(await f.client.call(request)).toMatchObject(accepted);
    expect(daemon.store.thread(request.thread)?.cwd).toBe(sub);

    const clean = { op: "workspace_action", action: "clean_now", workspace: managed.thread };
    const recovered = daemon.bosund["recovered"] as Set<string>;
    recovered.delete(request.thread);
    await f.client.call(clean);
    expect(existsSync(worktree)).toBe(true);
    recovered.add(request.thread);
    expect(await f.client.call(clean)).toMatchObject({ outcome: "accepted" });
    expect(existsSync(worktree)).toBe(false);
  } finally {
    await f.cleanup();
  }
}, 60_000);

// Through `thread_create` itself, starting with no attachment row anywhere.
test("a real attach and a continuation into the same worktree exclude each other in either order", async () => {
  const w = await world();
  const { f } = w;
  try {
    const daemon = await w.start();
    const listing = await daemon.bosund["listWorkspaces"](w.project);
    const worktree = listing.worktrees.find(row => row.branch === "refs/heads/user")!.worktree;
    const admission = { thread: "thr_attacher", project: w.project, checkout: w.checkout, worktree, request: "intent" };
    const attach = async () => attachWorktree(daemon.bosund["attachHost"](), () => true, admission);

    // The continuation first: while it is pending, admission finds its directory inside the target.
    let first = "";
    w.gate.wait = async () => {
      await attach().then(() => { first = "recorded"; }, error => { first = (error as { code: string }).code; });
    };
    expect(await f.client.call(w.request(w.userTree, "native"))).toMatchObject(accepted);
    w.gate.wait = undefined;
    expect(first).toBe("busy");

    const request = { op: "thread_create", ...f.newThread(), project: w.project, runtime: "fake", mode: "approval_required",
      workspace: "attach", worktree };
    expect(await f.client.call(request)).toMatchObject(accepted);

    // The attachment first.
    for (const method of ["context", "native"] as const) {
      const continuation = w.request(w.userTree, method);
      expect(await f.client.call(continuation)).toMatchObject(refused);
      absent(daemon, continuation.thread);
    }
  } finally {
    await f.cleanup();
  }
}, 60_000);
