// Managed worktrees with attached threads take no part in cleanup, and no removal and attachment of one workspace
// can coexist (protocol §5.11 "Cleanup"). Rows are inserted through the admission transaction or, where a test needs a
// state the checks prevent, through the row operations directly.
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize } from "@bosun/crypto";
import { createDevice } from "@bosun/identity";
import { WORKSPACE_ITEM, type WorkspaceCommand } from "@bosun/protocol";
import { SqliteEventLog } from "../eventlog.ts";
import type { IdentityProvider } from "../identity.ts";
import { presentFences } from "../local-fences.ts";
import { StaticProjectRegistry } from "../projects.ts";
import { DaemonStore } from "../store.ts";
import { ThreadWriter } from "../writer.ts";
import { attachSeq, attachmentsOf, deleteAttachment, insertAttachment, setAttachmentState, type Attachment, type AttachmentState } from "./attachments.ts";
import { directoryIdentityAt } from "./linked-identity.ts";
import { makeRepo } from "./testkit.ts";
import { workspaceGit } from "./workspace-git.ts";
import { Workspaces } from "./workspaces.ts";

const project = "prj_fixture";
const HOUR = 60 * 60_000;
const ONE = "thr_owner_one";
const TWO = "thr_owner_two";
const ATTACHER = "thr_attacher";
const realGit = Bun.which("git")!;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await workspaceGit(cwd)(
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args,
  );
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

type Policy = "schedule" | "clean_completed" | "clean_now" | "discard";

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "bosun-attached-workspace-"));
  const path = process.env.PATH;
  const f = await setup(home);
  try {
    await run(f);
  } finally {
    process.env.PATH = path;
    await f.current().stop();
    f.store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

async function setup(home: string) {
  // A recording `git` in front of the real one; `fail-remove` makes it refuse `worktree remove`.
  const bin = join(home, "bin");
  mkdirSync(bin);
  const calls = join(home, "git.log");
  writeFileSync(join(bin, "git"), `#!/bin/sh
echo "$*" >> '${calls}'
case " $* " in *" worktree remove "*) if [ -e '${join(home, "fail-remove")}' ]; then exit 1; fi ;; esac
exec '${realGit}' "$@"
`);
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;

  const store = new DaemonStore(new SqliteEventLog(join(home, "state.db")));
  const db = store.log.db;
  const checkout = join(home, "checkout");
  await makeRepo(checkout, null);
  await Bun.write(join(checkout, "tracked.txt"), "base");
  await git(checkout, "add", "--", "tracked.txt");
  await git(checkout, "commit", "-qm", "Base");

  const machine = createDevice("machine");
  const key = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
  const identity = { machine, threadKey: () => key } as unknown as IdentityProvider;
  const writers = new Map([ONE, TWO].map(id => [id, new ThreadWriter(id, store, identity, () => {})]));
  const clock = { now: Date.now(), ended: null as number | null };
  const idleSince = clock.now;
  const state = { active: new Set<string>(), threads: [] as { thread: string; cwd: string; recovered: boolean }[] };
  const hooks = { idle: async (): Promise<void> => {}, tunnel: (_thread: string): void => {}, step: (): void => {} };
  const logs: string[] = [];
  const errors: number[] = [];
  const create = () => new Workspaces({
    home, owner: machine.device, store, projects: new StaticProjectRegistry([{ id: project, path: checkout }]),
    now: () => { hooks.step(); return clock.now; }, activeOwner: () => { hooks.step(); return true; },
    runtime: thread => {
      hooks.step();
      return { active: state.active.has(thread), terminalAt: idleSince, attemptEndedAt: clock.ended, generation: "gen_1" };
    },
    idleAdapter: async () => { hooks.step(); await hooks.idle(); hooks.step(); },
    hasTunnel: thread => { hooks.step(); hooks.tunnel(thread); return false; },
    writer: id => { hooks.step(); return writers.get(id); }, mergedPr: async () => null, changed: () => {},
    error: () => { errors.push(1); },
    log: message => { logs.push(message); }, threadRoots: () => state.threads,
  });
  let workspaces = create();

  const provision = async (id: string, version?: 1) => {
    const cwd = await workspaces.reserve(id, project, checkout, version ? await git(checkout, "rev-parse", "HEAD") : undefined, id, version);
    await workspaces.provision(id);
    workspaces.publishInitial(id, writers.get(id)!);
    return cwd;
  };
  const row = (id: string) => JSON.parse(db.query<{ data: string }, [string]>(
    "SELECT data FROM isolated_workspaces WHERE id = ?").get(id)!.data) as Record<string, any>;
  const attachment = (target: string, patch: Partial<Attachment> = {}): Attachment => ({
    thread: ATTACHER, source: "managed", target, project, state: "prepared", data: { workspace: target },
    root: directoryIdentityAt(row(target).path)!, ...patch,
  });
  /** A committed attached thread, so the owner can name it. */
  const attacher = (thread = ATTACHER) => store.atomic(() => store.createThread(
    { thread, runtime: "fake", project, cwd: checkout, model: null, mode: "approval_required" }, clock.now));
  const refused = (work: () => unknown): string => {
    try { work(); return "recorded"; } catch (error) { return (error as { code?: string }).code ?? String(error); }
  };
  const act = async (policy: Policy, id: string, bind?: string) => {
    let committed = false;
    const commit = () => { committed = true; };
    if (policy === "schedule") await workspaces.sweep();
    else {
      const command = policy === "clean_completed" ? { op: "workspace_action", action: policy }
        : { op: "workspace_action", action: policy, workspace: id, ...(bind && { discardBind: bind }) };
      await workspaces.command(command as WorkspaceCommand, commit);
    }
    return committed;
  };
  const addWriter = (id: string) => writers.set(id, new ThreadWriter(id, store, identity, () => {}));
  return {
    addWriter, home, checkout, store, db, clock, state, hooks, logs, errors, machine, provision, row, attachment, attacher, refused, act,
    current: () => workspaces,
    /** A new process on the same state: nothing in memory survives. */
    restart: () => (workspaces = create()),
    view: (id: string) => store.item(id, WORKSPACE_ITEM)?.data as Record<string, any> | undefined,
    removals: () => existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(line => line.includes(" worktree remove ")) : [],
    failRemovals: () => writeFileSync(join(home, "fail-remove"), ""),
    names: () => presentFences(db).map(fence => fence.name),
  };
}

for (const rowState of ["prepared", "attached", "missing"] as const satisfies readonly AttachmentState[]) {
  test(`a workspace with a ${rowState} row is kept and published held while others are cleaned`, async () => {
    await fixture(async f => {
      const one = await f.provision(ONE);
      const two = await f.provision(TWO);
      f.attacher();
      await f.current().command({ op: "workspace_action", action: "unpin", workspace: ONE }, () => {});
      const bind = f.view(ONE)!.discardBind as string;
      expect(typeof bind).toBe("string");
      insertAttachment(f.db, f.attachment(ONE, { state: rowState }));
      expect(f.names()).toEqual(["worktree_attach"]);
      f.clock.now += 3 * HOUR;

      // The bulk command succeeds and removes only the eligible one.
      expect(await f.act("clean_completed", ONE)).toBe(true);
      expect(existsSync(two)).toBe(false);
      expect(f.view(TWO)).toMatchObject({ state: "cleaned" });
      expect(f.view(ONE)).toEqual({
        id: ONE, owner: f.machine.device, branch: `bosun/${ONE}`, baseCommit: expect.any(String), pinned: false,
        state: "kept", cleanAt: null, bytes: expect.any(Number), held: true, ...(rowState !== "prepared" && { attached: [ATTACHER] }),
      });
      await expect(f.act("clean_now", ONE)).rejects.toMatchObject({ code: "workspace_ineligible" });
      await expect(f.act("discard", ONE, bind)).rejects.toMatchObject({ code: "workspace_ineligible" });
      await f.act("schedule", ONE);
      for (const action of ["pin", "unpin"] as const) {
        await f.current().command({ op: "workspace_action", action, workspace: ONE }, () => {});
        expect(f.view(ONE)).toMatchObject({ pinned: action === "pin", state: "kept", held: true, cleanAt: null });
      }
      // The row outlives the process, and the owner's writer: a deleted owner changes nothing.
      f.restart();
      await f.act("schedule", ONE);
      expect(existsSync(one)).toBe(true);
      expect(f.removals().some(line => line.includes(ONE))).toBe(false);
      expect(f.row(ONE).removal).toBeUndefined();
      expect(f.errors).toEqual([]);

      deleteAttachment(f.db, ATTACHER);
      expect(f.names()).toEqual([]);
      await f.act("schedule", ONE);
      expect(existsSync(one)).toBe(false);
      expect(f.view(ONE)).toMatchObject({ state: "cleaned", bytes: 0 });
      expect(f.view(ONE)).not.toHaveProperty("held");
    });
  }, 30_000);
}

test("a version-1 workspace is held in the same way, with no blockers", async () => {
  await fixture(async f => {
    const cwd = await f.provision(ONE, 1);
    await Bun.write(join(cwd, "untracked.txt"), "x");
    f.clock.ended = f.clock.now;
    await f.act("schedule", ONE);
    expect(f.view(ONE)).toMatchObject({ cleanupBlockers: ["changes"] });
    insertAttachment(f.db, f.attachment(ONE));
    await f.act("schedule", ONE);
    expect(f.view(ONE)).toMatchObject({ state: "kept", cleanAt: null, held: true });
    expect(f.view(ONE)).not.toHaveProperty("cleanupBlockers");
    await expect(f.act("clean_now", ONE)).rejects.toMatchObject({ code: "workspace_ineligible" });
  });
}, 30_000);

test("an owner without a writer keeps its workspace while attached", async () => {
  await fixture(async f => {
    const cwd = await f.provision(ONE, 1);
    f.clock.ended = f.clock.now;
    insertAttachment(f.db, f.attachment(ONE));
    // The owner thread is deleted: nothing can be published, and nothing is removed.
    f.db.query("DELETE FROM items WHERE thread = ?").run(ONE);
    f.clock.now += 3 * HOUR;
    await f.act("schedule", ONE);
    expect(existsSync(cwd)).toBe(true);
    expect(f.row(ONE).removal).toBeUndefined();
  });
}, 30_000);

// ── attach first ──────────────────────────────────────────────────────────────────────────────────────────────────

for (const policy of ["schedule", "clean_completed", "clean_now", "discard"] as const) {
  for (const lock of [true, false]) {
    test(`attach first, ${lock ? "under the workspace lock" : "with the lock bypassed"}: ${policy} records no removal`, async () => {
      await fixture(async f => {
        const cwd = await f.provision(ONE);
        await f.current().command({ op: "workspace_action", action: "unpin", workspace: ONE }, () => {});
        const bind = f.view(ONE)!.discardBind as string;
        f.clock.now += 3 * HOUR;
        // A discard binding lasts ten minutes, so it is reissued at the later time.
        await f.current().command({ op: "workspace_action", action: "unpin", workspace: ONE }, () => {});
        const current = (f.view(ONE)!.discardBind as string | undefined) ?? bind;
        let inside = 0;
        if (lock) f.current().recordAttachment(f.attachment(ONE));
        // Between the early check and the removal record, as if no lock excluded the attach.
        else f.hooks.idle = async () => { inside++; insertAttachment(f.db, f.attachment(ONE)); };
        // Only an explicit action reports the refusal; the sweep and the bulk command skip the workspace.
        if (policy === "clean_now" || policy === "discard") {
          await expect(f.act(policy, ONE, current)).rejects.toMatchObject({ code: "workspace_ineligible" });
        } else {
          expect(await f.act(policy, ONE)).toBe(policy === "clean_completed");
        }
        expect(inside).toBe(lock ? 0 : 1);
        expect(existsSync(cwd)).toBe(true);
        expect(f.removals()).toEqual([]);
        expect(f.row(ONE).removal).toBeUndefined();
        // The stale copy the inspection held did not undo the change counter.
        expect(f.row(ONE)).toMatchObject({ roster: 1, discard: null });
        expect(f.view(ONE)).toMatchObject({ state: "kept", held: true, cleanAt: null });
        expect(f.errors).toEqual([]);
      });
    }, 30_000);
  }
}

// The database is shared by one thread of JavaScript, so an attach can only land between two of the points below. Each
// round runs one cleanup and attaches, bypassing the workspace lock, at the next point of it.
for (const policy of ["schedule", "clean_completed", "clean_now", "discard"] as const) {
  test(`an attach at any point of ${policy} either stops the removal or is refused`, async () => {
    await fixture(async f => {
      f.clock.now += 3 * HOUR;
      let id = "";
      let provisioned = 0;
      const outcomes = new Set<string>();
      for (let point = 0; ; point++) {
        if (!id || f.row(id).cleaned) {
          // A sweep visits every workspace; one round has exactly one, so that its points can run out.
          f.db.run("DELETE FROM isolated_workspaces");
          id = `thr_round_${++provisioned}`;
          f.addWriter(id);
          await f.provision(id);
        }
        await f.current().command({ op: "workspace_action", action: "unpin", workspace: id }, () => {});
        const bind = f.view(id)!.discardBind as string;
        const attachment = f.attachment(id);
        const removalsBefore = f.removals().length;
        let step = 0;
        let outcome = "";
        let removalsAtAttach = 0;
        const invariant = () => {
          if (attachmentsOf(f.db, id).length) expect(f.row(id).removal).toBeUndefined();
        };
        f.hooks.step = () => {
          // Nothing else runs while a transaction is open, so no attach can land there.
          if (f.db.inTransaction) return;
          if (step++ !== point) return invariant();
          // The steps taken by the attach itself are not points of the cleanup.
          const hook = f.hooks.step;
          f.hooks.step = () => {};
          removalsAtAttach = f.removals().length;
          outcome = f.refused(() => f.current().recordAttachment(attachment));
          f.hooks.step = hook;
          invariant();
        };
        await f.act(policy, id, bind).catch(error => expect((error as { code: string }).code).toBe("workspace_ineligible"));
        f.hooks.step = () => {};
        if (!outcome) break;
        outcomes.add(outcome);
        if (outcome === "recorded") {
          expect(f.row(id).removal).toBeUndefined();
          expect(f.row(id).cleaned).toBeUndefined();
          expect(existsSync(f.row(id).path)).toBe(true);
          expect(f.removals().length).toBe(removalsAtAttach);
          deleteAttachment(f.db, ATTACHER);
        } else {
          expect(outcome).toBe("busy");
          expect(f.row(id).cleaned).toBeDefined();
          expect(f.removals().length).toBe(removalsBefore + 1);
        }
      }
      expect([...outcomes].sort()).toEqual(["busy", "recorded"]);
      expect(f.errors).toEqual([]);
    });
  }, 120_000);
}

// ── removal first ─────────────────────────────────────────────────────────────────────────────────────────────────

test("removal first: an attach is busy while it is in progress, recorded or done", async () => {
  await fixture(async f => {
    const cwd = await f.provision(ONE);
    f.clock.now += 3 * HOUR;
    const outcomes: string[] = [];
    let queued: Promise<void> | undefined;
    const row = f.attachment(ONE);
    const attempt = () => outcomes.push(f.refused(() => f.current().recordAttachment(row)));
    // In progress, not yet recorded.
    f.hooks.idle = async () => { attempt(); };
    // Recorded, before Git runs. One attempt bypasses the lock; one waits for it.
    f.hooks.tunnel = () => {
      if (!f.row(ONE).removal) return;
      f.hooks.tunnel = () => {};
      attempt();
      expect(f.row(ONE).roster).toBeUndefined();
      expect(f.names()).toEqual([]);
      expect(attachmentsOf(f.db, ONE)).toEqual([]);
      queued = f.current()["serial"](ONE, async () => { attempt(); });
    };
    await f.act("schedule", ONE);
    await queued;
    expect(outcomes).toEqual(["busy", "busy", "busy"]);
    expect(existsSync(cwd)).toBe(false);
    expect(f.row(ONE).cleaned).toBeDefined();
    expect(attachSeq(f.db)).toBe(0);
  });
}, 30_000);

/** Record a removal and stop before Git runs, as a killed process would. */
async function recordedRemoval(f: Parameters<Parameters<typeof fixture>[0]>[0]): Promise<string> {
  const cwd = await f.provision(ONE);
  f.clock.now += 3 * HOUR;
  f.hooks.tunnel = () => { if (f.row(ONE).removal) throw new Error("killed"); };
  await f.act("schedule", ONE);
  f.hooks.tunnel = () => {};
  expect(f.row(ONE).removal).toBeDefined();
  expect(f.removals()).toEqual([]);
  f.errors.length = 0;
  f.restart();
  return cwd;
}

test("a recorded removal survives a restart and keeps attach busy until recovery removes the worktree", async () => {
  await fixture(async f => {
    const cwd = await recordedRemoval(f);
    expect(f.refused(() => f.current().recordAttachment(f.attachment(ONE)))).toBe("busy");
    await f.act("schedule", ONE);
    expect(existsSync(cwd)).toBe(false);
    expect(f.row(ONE).cleaned).toBeDefined();
  });
}, 30_000);

test("an attach succeeds once recovery abandons a recorded removal", async () => {
  await fixture(async f => {
    const cwd = await recordedRemoval(f);
    await Bun.write(join(cwd, "late.txt"), "keep");
    await f.act("schedule", ONE);
    expect(f.row(ONE).removal).toBeUndefined();
    expect(f.refused(() => f.current().recordAttachment(f.attachment(ONE)))).toBe("recorded");
    await f.act("schedule", ONE);
    expect(existsSync(cwd)).toBe(true);
    expect(f.view(ONE)).toMatchObject({ held: true });
  });
}, 30_000);

test("a removal that keeps failing keeps attach busy across sweeps and a restart", async () => {
  await fixture(async f => {
    const cwd = await f.provision(ONE);
    f.clock.now += 3 * HOUR;
    f.failRemovals();
    for (const sweep of [0, 1, 2]) {
      if (sweep === 2) f.restart();
      await f.act("schedule", ONE);
      expect(f.row(ONE).removal).toBeDefined();
      expect(f.refused(() => f.current().recordAttachment(f.attachment(ONE)))).toBe("busy");
    }
    expect(f.removals().length).toBe(3);
    expect(existsSync(cwd)).toBe(true);
  });
}, 30_000);

// An existing limit, independent of attachment: recovery abandons a partly deleted tree, which is then attachable.
test("a tree damaged by an interrupted removal is abandoned by recovery, shows its changes and can be attached", async () => {
  await fixture(async f => {
    const cwd = await recordedRemoval(f);
    rmSync(join(cwd, "tracked.txt"));
    await f.act("schedule", ONE);
    expect(f.row(ONE).removal).toBeUndefined();
    expect(existsSync(cwd)).toBe(true);
    await f.act("schedule", ONE);
    expect(f.view(ONE)).toMatchObject({ state: "kept", statusSummary: { modified: 1, untracked: 0 } });
    expect(f.refused(() => f.current().recordAttachment(f.attachment(ONE)))).toBe("recorded");
  });
}, 30_000);

test("a recorded removal beside a row is neither resumed nor changed", async () => {
  await fixture(async f => {
    const cwd = await recordedRemoval(f);
    // A state no path writes: only a damaged store has both.
    insertAttachment(f.db, f.attachment(ONE));
    const before = { row: f.row(ONE), item: f.view(ONE) };
    await f.act("schedule", ONE);
    await expect(f.act("clean_now", ONE)).rejects.toMatchObject({ code: "workspace_ineligible" });
    expect(await f.act("clean_completed", ONE)).toBe(true);
    expect({ row: f.row(ONE), item: f.view(ONE) }).toEqual(before);
    expect(f.removals()).toEqual([]);
    expect(existsSync(cwd)).toBe(true);
    expect(f.logs).toContain(`removal_attachment_conflict workspace=${ONE}`);
    expect(f.refused(() => f.current().recordAttachment(f.attachment(ONE, { thread: "thr_other" })))).toBe("busy");
  });
}, 30_000);

// ── discard bindings and the change counter ───────────────────────────────────────────────────────────────────────

const bindOf = (version: 0 | 1, f: { machine: { device: string }; row: (id: string) => Record<string, any> }, ...rest: unknown[]) => {
  const discard = f.row(ONE).discard;
  return new Bun.CryptoHasher("sha256").update(canonicalize([`bosun/workspace-discard/v${version}`, f.machine.device, ONE,
    discard.head, discard.status, discard.generation, discard.expiresAt, ...rest])).digest("base64url");
};

test("a discard binding issued before a workspace's first attachment never matches again", async () => {
  await fixture(async f => {
    const cwd = await f.provision(ONE);
    await Bun.write(join(cwd, "dirty.txt"), "x");
    const view = () => f.current().command({ op: "workspace_action", action: "unpin", workspace: ONE }, () => {});
    await view();
    const before = f.view(ONE)!.discardBind as string;
    expect(before).toBe(bindOf(0, f));
    const frozen = f.row(ONE).discard;

    f.attacher();
    f.current().recordAttachment(f.attachment(ONE));
    await view();
    expect(f.view(ONE)).not.toHaveProperty("discardBind");
    deleteAttachment(f.db, ATTACHER);
    // Head, status, generation and clock are as they were: only the change counter differs.
    await expect(f.act("discard", ONE, before)).rejects.toMatchObject({ code: "bind_mismatch" });
    await view();
    const after = f.view(ONE)!.discardBind as string;
    expect(f.row(ONE).discard).toMatchObject({ head: frozen.head, status: frozen.status, expiresAt: frozen.expiresAt });
    expect(after).not.toBe(before);
    expect(after).toBe(bindOf(1, f, "2"));
    await f.act("discard", ONE, after);
    expect(existsSync(cwd)).toBe(false);
  });
}, 30_000);

test("a row change commits with the counter, the sequence and the cleared binding, or not at all", async () => {
  await fixture(async f => {
    const cwd = await f.provision(ONE);
    await Bun.write(join(cwd, "dirty.txt"), "x");
    const reissue = () => f.current().command({ op: "workspace_action", action: "unpin", workspace: ONE }, () => {});
    const snapshot = () => ({ rows: attachmentsOf(f.db, ONE), roster: f.row(ONE).roster, discard: f.row(ONE).discard,
      seq: attachSeq(f.db), names: f.names() });
    const changes: [string, () => void, number][] = [
      ["insert", () => insertAttachment(f.db, f.attachment(ONE)), 1],
      ["genesis", () => setAttachmentState(f.db, ATTACHER, "attached"), 2],
      ["missing", () => setAttachmentState(f.db, ATTACHER, "missing"), 3],
      ["release", () => deleteAttachment(f.db, ATTACHER), 4],
    ];
    await reissue();
    for (const [name, change, count] of changes) {
      const before = snapshot();
      expect(() => f.store.durable(() => { change(); throw new Error(`crash before ${name} commits`); })).toThrow("crash");
      expect(snapshot()).toEqual(before);
      change();
      expect({ roster: f.row(ONE).roster, discard: f.row(ONE).discard, seq: attachSeq(f.db) })
        .toEqual({ roster: count, discard: null, seq: count });
      expect(f.names()).toEqual(name === "release" ? [] : ["worktree_attach"]);
    }
    // No change, no count: a repeated state, a row that is gone, and `missing`, which is terminal.
    insertAttachment(f.db, f.attachment(ONE, { state: "missing" }));
    setAttachmentState(f.db, ATTACHER, "attached");
    setAttachmentState(f.db, ATTACHER, "missing");
    deleteAttachment(f.db, "thr_absent");
    expect(attachmentsOf(f.db, ONE)).toEqual([{ thread: ATTACHER, state: "missing" }]);
    expect([f.row(ONE).roster, attachSeq(f.db)]).toEqual([5, 5]);
  });
}, 30_000);

// ── activity of threads that are not attached ─────────────────────────────────────────────────────────────────────

test("a thread working inside an unattached workspace makes it busy until it is recovered and idle", async () => {
  await fixture(async f => {
    const cwd = await f.provision(ONE);
    const sub = join(cwd, "sub", "dir");
    mkdirSync(sub, { recursive: true });
    f.clock.now += 3 * HOUR;
    const other = { thread: "thr_continued", cwd: sub, recovered: true };
    f.state.threads = [other, { thread: "thr_elsewhere", cwd: f.checkout, recovered: false }];
    const kept = async () => {
      await f.act("schedule", ONE);
      await f.act("clean_now", ONE);
      expect(existsSync(cwd)).toBe(true);
      expect(f.row(ONE).removal).toBeUndefined();
    };
    f.state.active.add(other.thread);
    await kept();
    f.state.active.clear();
    other.recovered = false;
    await kept();
    other.recovered = true;
    // An editor opened in the subdirectory.
    await f.current().openEditor(sub, isolated => {
      expect(isolated).toBe(false);
      return { pid: process.pid, exited: new Promise<number>(() => {}) };
    });
    await kept();
    f.db.query("UPDATE isolated_workspaces SET data = json_remove(data, '$.editorPids') WHERE id = ?").run(ONE);
    // Another registration of the same directory under another path, known by the identity its folder check recorded.
    f.state.threads = [{ thread: "thr_alias", cwd: "/alias/of/the/worktree", recovered: true }];
    f.current().recordRoot("thr_alias", directoryIdentityAt(cwd)!);
    f.state.active.add("thr_alias");
    await kept();
    f.state.active.clear();
    f.state.threads.push(other);
    expect(f.errors).toEqual([]);
    await f.act("schedule", ONE);
    expect(existsSync(cwd)).toBe(false);
  });
}, 30_000);
