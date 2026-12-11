// The release points of the local fence `subtask_reassign` (protocol §8.8), reached through the writer's own transitions,
// each followed by a reopen as earlier releases; its coexistence with the numbered levels; and the profile switch off.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteEventLog, LOCAL_STATE_VERSION } from "../eventlog.ts";
import { presentFences } from "../local-fences.ts";
import { setProfileEnforcement } from "../profile-enforcement.ts";
import { NATIVE_PROFILE_ENFORCEMENT } from "../profiles.ts";
import { DaemonStore } from "../store.ts";
import { downgradeReopen, preMechanismBuild, setTestBuild } from "../testing/local-fences.ts";
import { DELEGATION, pausedParent, type PausedParent } from "../testing/paused-parent.ts";

setDefaultTimeout(60_000);
const FENCE = "subtask_reassign";
const dirs: string[] = [];
let f: PausedParent | undefined;
let closed = false;
afterEach(() => {
  setTestBuild(undefined);
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
  if (f && !closed) f.cleanup();
  else if (f) rmSync(f.dir, { recursive: true, force: true });
  f = undefined;
  closed = false;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const names = () => presentFences(f!.store.log.db).map(row => row.name);
const holds = () => names().includes(FENCE);
const version = (file: string) => {
  // Not read-only: a copied WAL database has no shared-memory file until a writer opens it.
  const db = new Database(file);
  try { return db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version; } finally { db.close(); }
};
const digest = (file: string) => new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
const current = () => f!.p.journal.current("tsk_1")!;
const ack = (row: { task: string; attempt: string; target: string }, change: Record<string, unknown>) =>
  f!.p.observeAck(f!.from(row.target), { task: row.task, attempt: row.attempt, ...change } as never);

/** Closes the store and opens it as the simulated earlier releases, running their queue pumping. */
function reopenOlder() {
  expect(holds()).toBe(false);
  const path = join(f!.dir, "state.db");
  f!.store.close();
  closed = true;
  for (const build of [preMechanismBuild(), { fences: [] }]) {
    downgradeReopen(path, build, (_store, journal) => journal.parents());
  }
  return path;
}

/** A reassigned paused attempt: A is cancelling and B waits. */
function reassigned() {
  f = pausedParent();
  const old = f.paused("tsk_1");
  expect(f.reassign(old)).toMatchObject({ outcome: "accepted" });
  expect(holds()).toBe(true);
  return old;
}
/** …and A has proven its end, so B is sealed and waits for the relay. */
function sent() {
  const old = reassigned();
  expect(ack(old, { state: "cancelled" })).toBe(true);
  f!.p.advanceQueue();
  expect(current()).toMatchObject({ attempt: "tsk_1.a2", state: "requested" });
  // H3: the relay has not taken the sealed spawn.
  expect(holds()).toBe(true);
  return { old, next: current() };
}

test("release 1: the replacement's first acknowledgement when the relay's receipt was lost", () => {
  const { next } = sent();
  expect(ack(next, { state: "accepted" })).toBe(true);
  expect(f!.store.log.db.query("SELECT queued FROM ref_task_outbox WHERE id = ?").get(next.spawnCommand)).toEqual({ queued: 1 });
  reopenOlder();
});

/** B cancelled after it was sealed, and the relay confirms it took the spawn back before delivery. */
function revokedUnsent() {
  const { next } = sent();
  f!.p.cancel("tsk_1", "cancelled");
  expect(current().state).toBe("cancelling");
  expect(holds()).toBe(true);
  expect(f!.p.observeRevoke({ task: next.task, attempt: next.attempt }, next.spawnCommand, "revoked")).toBe(true);
  expect(current()).toMatchObject({ state: "cancelled", proof: "revoked" });
}

test("release 2: a relay revoke of the replacement before it was delivered", () => {
  revokedUnsent();
  reopenOlder();
});

test("release 3: a finished replacement whose sealed spawn was pruned", () => {
  const { next } = sent();
  expect(ack(next, { state: "accepted" })).toBe(true);
  expect(ack(next, { state: "running", run: "run_b" })).toBe(true);
  expect(ack(next, { state: "done", result: "ok" })).toBe(true);
  f!.grants().prune(next.since + 30 * 24 * 60 * 60 * 1000);
  reopenOlder();
});

test("release 4: a replacement that ended unsent is released only by the old attempt's stop proof", () => {
  const old = reassigned();
  f!.p.cancel("tsk_1", "cancelled");
  expect(current()).toMatchObject({ state: "cancelled", proof: "unsent" });
  expect(holds()).toBe(true);
  expect(ack(old, { state: "cancelled" })).toBe(true);
  reopenOlder();
});

for (const [release, state] of [["6: native acceptance", "accept"], ["7: a terminal failure before acceptance", "end"]] as const) {
  test(`release ${release} on the destination`, () => {
    f = pausedParent();
    const row = { task: "tsk_i", attempt: "tsk_i.a2", parent: f.machine.device, state: "accepted" as const };
    f.store.atomic(() => {
      f!.p.journal.putTarget(row);
      f!.p.journal.putIncoming(row.attempt);
    });
    expect(holds()).toBe(true);
    if (state === "accept") f.store.atomic(() => f!.p.journal.acceptIncoming(row.attempt));
    else f.store.atomic(() => f!.p.journal.putTarget({ ...row, state: "not_started" } as never));
    reopenOlder();
  });
}

test("a held reassign beside a queued user retry, and beside profile state", () => {
  for (const level of [7, 8] as const) {
    f = pausedParent();
    const path = join(f.dir, "state.db");
    const db = f.store.log.db;
    const numbered = () => f!.store.atomic(() => {
      if (level === 7) db.query("INSERT INTO subtask_user_retry_fence VALUES ('tsk_other.a2')").run();
      else db.query("INSERT INTO native_profile_fence (kind, key) VALUES ('operator', 'thr_profile')").run();
    });
    const row = { task: "tsk_i", attempt: "tsk_i.a2", parent: f.machine.device, state: "accepted" as const };
    f.store.atomic(() => {
      f!.p.journal.putTarget(row);
      f!.p.journal.putIncoming(row.attempt);
    });
    numbered();
    expect([holds(), version(path)]).toEqual([true, LOCAL_STATE_VERSION]);
    f.store.atomic(() => f!.p.journal.acceptIncoming(row.attempt));
    expect(holds()).toBe(false);
    expect(version(path)).toBe(level);
    f.store.atomic(() => f!.p.journal.putTarget({ ...row, state: "not_started" } as never));
    // With the numbered row gone and the name held, it is 9 again.
    f.store.atomic(() => {
      db.query("DELETE FROM subtask_user_retry_fence").run();
      db.query("DELETE FROM native_profile_fence").run();
      db.query("UPDATE subtask_reassign_incoming SET accepted = 0").run();
      f!.p.journal.putTarget(row);
    });
    expect([holds(), version(path)]).toEqual([true, LOCAL_STATE_VERSION]);
    f.cleanup();
    f = undefined;
  }
});

test("a build with the profile switch off refuses a held store, which stays unchanged", () => {
  reassigned();
  const path = join(f!.dir, "state.db");
  f!.store.close();
  closed = true;
  const held = digest(path);
  setProfileEnforcement(false);
  expect(() => new DaemonStore(new SqliteEventLog(path))).toThrow();
  expect(digest(path)).toBe(held);
});

test("with the switch off, pending retirement and its exits still work", () => {
  setProfileEnforcement(false);
  f = pausedParent();
  const old = f.running("tsk_1");
  f.p.reassign(f.spawn("tsk_1", {}, 2, f.machine.device), "cmd_agent", "reassigned", DELEGATION);
  expect(current().state).toBe("blocked");
  expect(f.p.taskRetirementPending("tsk_1")).toBe(true);
  f.revoke();
  expect(f.p.retirementCard(current()).giveUp).toMatchObject({ attempt: old.attempt });
  expect(f.giveUp(old)).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(f.p.taskRetirementPending("tsk_1")).toBe(false);
});

// The released binary from before named fences (BOSUN_PRE_FENCE_BINARY=/path/to/bosun), on a throwaway data directory,
// with `status` only: no service and no relay.
const PRE_FENCE_BINARY = process.env.BOSUN_PRE_FENCE_BINARY;
test.skipIf(!PRE_FENCE_BINARY)("a real earlier release opens the store after an unsent replacement is revoked", async () => {
  const status = async (home: string) => {
    const child = Bun.spawn([PRE_FENCE_BINARY!, "status", "--json"],
      { env: { PATH: process.env.PATH!, HOME: home, BOSUN_HOME: home }, stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, err: await new Response(child.stderr).text() };
  };
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "bosun-older-"));
    chmodSync(dir, 0o700);
    dirs.push(dir);
    return dir;
  };
  /** A copy of the closed store, as that release would find it. */
  const snapshot = () => {
    const dir = home();
    f!.store.log.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    copyFileSync(join(f!.dir, "state.db"), join(dir, "state.db"));
    return dir;
  };

  const { next } = sent();
  f!.p.cancel("tsk_1", "cancelled");
  const held = snapshot();
  const before = digest(join(held, "state.db"));
  const refused = await status(held);
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("is newer than this bosun (8)");
  expect(digest(join(held, "state.db"))).toBe(before);

  expect(f!.p.observeRevoke({ task: next.task, attempt: next.attempt }, next.spawnCommand, "revoked")).toBe(true);
  expect(holds()).toBe(false);
  const released = snapshot();
  expect(version(join(released, "state.db"))).toBeLessThan(LOCAL_STATE_VERSION);
  const opened = await status(released);
  expect([opened.code, opened.err]).toEqual([0, ""]);
});
