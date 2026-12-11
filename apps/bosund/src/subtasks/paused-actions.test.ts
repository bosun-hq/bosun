// The parent writer's rules for work that has not retired (protocol §§8.1b, 8.2, 8.8): pending retirement is the task's,
// the person's give-up releases it without being end proof, and the local fence follows the same rows.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest,
  openCommand, subtaskKey } from "@bosun/identity";
import type { DeviceList as Revocations } from "@bosun/identity";
import { commandDigest } from "@bosun/protocol";
import { LOCAL_STATE_VERSION, SqliteEventLog } from "../eventlog.ts";
import { presentFences } from "../local-fences.ts";
import { TaskRefGrants } from "../refs/task-grants.ts";
import type { IdentityProvider } from "../identity.ts";
import { DaemonStore } from "../store.ts";
import { downgradeReopen, preMechanismBuild, setTestBuild } from "../testing/local-fences.ts";
import { purgeThreadLocal } from "../thread-deletion-local.ts";
import { retirementOpen, Subtasks } from "./index.ts";
import { SubtaskJournal, type ParentAttempt, type Spawn, type TargetAttempt } from "./journal.ts";
import { REASSIGN_RETIRING } from "./reassign-fence.ts";

const FENCE = "subtask_reassign";
const parentThread = "thr_parent";
const delegation = { runtimeGen: "gen", deliveryRun: "run_parent", dependencies: [], includeResults: false,
  callerMode: "full_access" } as const;

let dir: string;
let path: string;
let store: DaemonStore | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-paused-actions-"));
  path = join(dir, "state.db");
});
afterEach(() => {
  store?.close();
  store = undefined;
  setTestBuild(undefined);
  rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  store = new DaemonStore(new SqliteEventLog(path));
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const target = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  for (const device of [machine, target]) list.append(addEntry(list, deviceSigner(client), joinRequest(device, keys.account), 2));
  const revoked = new Map<string, number>();
  const clock = { at: 1_000 };
  const journal = new SubtaskJournal(store.log.db);
  const p = new Subtasks(machine.device, journal, () => clock.at, {
    activeMachine: () => true, activeClient: device => device === client.device, projectDirectory: () => "/fixture",
    supportedRuntime: () => true,
  }, { stage: () => {}, cancel: () => {} }, { account: keys.account, revokedSeq: device => revoked.get(device) });
  const spawn = (task: string, attempt = 1, onto = target.device): Omit<Spawn, "notAfter"> => ({
    task, attempt: `${task}.a${attempt}`, parentThread, parentRun: "run_parent", target: onto, runtime: "codex",
    project: "prj_test", mode: "auto_edit", text: "Synthetic fixture", refs: [], attachments: [],
    childKey: subtaskKey({ account: keys.account, target: onto }).spawn, orchestrationVersion: 1,
  });
  const from = (device: string) => ({ role: "machine", device }) as const;
  /** A running attempt on the target machine. */
  const running = (task: string) => {
    const row = p.spawn(spawn(task), `cmd_${task}`, delegation);
    const id = { task: row.task, attempt: row.attempt };
    expect(p.observeAck(from(target.device), { ...id, state: "accepted" })).toBe(true);
    expect(p.observeAck(from(target.device), { ...id, state: "running", run: `run_${task}` })).toBe(true);
    return id;
  };
  let commands = 0;
  const command = (body: Record<string, unknown> & { op: string }, id = `cmd_c${++commands}`) => {
    const opened = openCommand(buildCommand({ list, from: client, to: machine.device, id, body }), { list, me: machine });
    const receipt = p.receiveCommand(opened.sender, opened.envelope.id, opened.body);
    if (receipt.kind === "drop") throw new Error("dropped");
    return receipt.result;
  };
  const giveUp = (attempt: string, change: Record<string, unknown> = {}, id?: string) => command({
    op: "task_cancel", thread: parentThread, task: attempt.split(".")[0], attempt, origin: "user",
    abandon: { target: target.device }, ...change,
  }, id);
  /** The signed device list revokes the target machine. */
  const revoke = () => {
    revoked.set(target.device, 1);
    p.applyRevocations({ get: (device: string) => device === target.device ? { revokedSeq: 1 } : undefined } as unknown as Revocations);
  };
  const row = (attempt: string) => journal.parent(attempt)!;
  const effects = () => journal.effects(500).map(({ effect }) => effect);
  return { p, journal, client, machine, target, spawn, running, command, giveUp, revoke, row, effects, from };
}

const names = () => presentFences(store!.log.db).map(row => row.name);

test("pending retirement outlives a cancelled replacement and holds every successor path", () => {
  const f = fixture();
  const old = f.running("tsk_1");
  f.p.reassign(f.spawn("tsk_1", 2, f.machine.device), "cmd_re");
  expect(f.row(old.attempt).state).toBe("cancelling");
  expect(f.row("tsk_1.a2").state).toBe("blocked");
  expect(f.p.cancel("tsk_1", "cancelled")).toBe(true);
  expect(f.row("tsk_1.a2")).toMatchObject({ state: "cancelled", proof: "unsent", retiring: old.attempt });
  expect(f.p.taskRetirementPending("tsk_1")).toBe(true);
  expect(() => f.p.reassign(f.spawn("tsk_1", 3, f.machine.device), "cmd_again")).toThrow("attempt is retiring");
  expect(f.p.retryCard(f.row("tsk_1.a2"))).toBeUndefined();
  expect(f.p.retirementCard(f.row("tsk_1.a2")).retirement).toEqual({ attempt: old.attempt, target: f.target.device, proof: "awaited" });

  expect(f.p.observeAck(f.from(f.target.device), { ...old, state: "cancelled" })).toBe(true);
  expect(f.p.taskRetirementPending("tsk_1")).toBe(false);
  expect(f.p.reassign(f.spawn("tsk_1", 3, f.machine.device), "cmd_again").state).toBe("requested");
});

test("give-up applies only after the checkpoint includes the revocation, and releases without proving anything", () => {
  const f = fixture();
  const old = f.running("tsk_1");
  f.p.reassign(f.spawn("tsk_1", 2, f.machine.device), "cmd_re");
  expect(f.giveUp(old.attempt)).toMatchObject({ outcome: "rejected", reason: "target_not_revoked" });
  f.revoke();
  expect(f.row(old.attempt)).toMatchObject({ state: "failed", outcome: { reason: "target_revoked" }, proof: "revoked" });
  expect(f.p.taskRetirementPending("tsk_1")).toBe(true);
  expect(f.p.retirementCard(f.row("tsk_1.a2"))).toMatchObject({
    retirement: { attempt: old.attempt, proof: "unobtainable" }, giveUp: { attempt: old.attempt, target: f.target.device },
  });
  const before = JSON.stringify(f.journal.parents());
  expect(f.giveUp(old.attempt, { abandon: { target: f.machine.device } })).toMatchObject({ reason: "stale_attempt" });
  expect(f.giveUp(old.attempt, { thread: "thr_other" })).toMatchObject({ reason: "stale_attempt" });
  expect(f.giveUp("tsk_1.a9")).toMatchObject({ reason: "stale_attempt" });
  expect(f.giveUp(old.attempt, { abandon: { target: f.target.device, extra: 1 } })).toMatchObject({ reason: "invalid" });
  expect(JSON.stringify(f.journal.parents())).toBe(before);

  const proof = { state: f.row(old.attempt).state, outcome: f.row(old.attempt).outcome, proof: f.row(old.attempt).proof };
  expect(f.giveUp(old.attempt, {}, "cmd_giveup")).toMatchObject({ outcome: "accepted", disposition: "applied", thread: parentThread });
  expect(f.row(old.attempt)).toMatchObject({ ...proof, abandoned: { client: f.client.device, command: "cmd_giveup", revokedSeq: 1 } });
  expect(f.row(old.attempt).lifecycle?.ended).toBe(false);
  expect(f.p.taskRetirementPending("tsk_1")).toBe(false);
  expect(f.effects().filter(effect => effect.kind === "notice")).toMatchObject([{ item: `ntc_task_abandoned_${old.attempt}` }]);
  expect(f.effects().some(effect => effect.kind === "cancel" && effect.id.attempt === old.attempt)).toBe(false);
  expect(f.p.retirementCard(f.row("tsk_1.a2")).abandoned).toMatchObject({ attempt: old.attempt, target: f.target.device });
  expect(f.p.observeAck(f.from(f.target.device), { ...old, state: "done", result: "late" })).toBe(false);
  // The waiting replacement can now be sent: the host dispatches its staged spawn.
  const staged = f.row("tsk_1.a2").staged!;
  expect(f.p.dispatchStaged("tsk_1.a2", staged.digest)).toBe(true);
  expect(f.row("tsk_1.a2").state).toBe("requested");
  // A second command is told it already retired; a replay of the first gets its saved answer.
  expect(f.giveUp(old.attempt)).toMatchObject({ reason: "stale_attempt" });
  expect(f.giveUp(old.attempt, {}, "cmd_giveup")).toMatchObject({ outcome: "accepted" });
});

test("a given-up attempt that succeeded keeps its result and gets no user successor", () => {
  const f = fixture();
  const old = f.running("tsk_1");
  expect(f.p.observeAck(f.from(f.target.device), { ...old, state: "done", result: "ok" })).toBe(true);
  f.revoke();
  expect(f.p.retirementCard(f.row(old.attempt)).giveUp).toEqual({ attempt: old.attempt, target: f.target.device });
  expect(f.giveUp(old.attempt)).toMatchObject({ outcome: "accepted" });
  expect(f.row(old.attempt)).toMatchObject({ state: "done", outcome: { state: "done", result: "ok" }, proof: "target_ack" });
  expect(f.p.peerFollowupsOpen(f.row(old.attempt))).toBe(false);
  expect(f.p.canAcceptPeerMessage(f.row(old.attempt))).toBe(false);
  expect(f.p.reassignCard(f.row(old.attempt))).toBeUndefined();
});

test("the fence's first predicate is the retirement predicate over every state of the replaced attempt", () => {
  const f = fixture();
  const db = store!.log.db;
  const states = ["queued", "blocked", "requested", "paused", "cancelling", "running", "not_started", "declined", "done", "failed", "cancelled"] as const;
  const replacement: ParentAttempt = { task: "tsk_m", attempt: "tsk_m.a2", target: "dev_t", childThread: "thr_b", parentThread,
    parentRun: "run", spawnCommand: "cmd_b", state: "blocked", current: true, since: 1, requestedAt: 1, retiring: "tsk_m.a1" };
  store!.atomic(() => {
    f.journal.putReassign(replacement.attempt, "tsk_m.a1", "tsk_m",
      { to: { target: "dev_t", project: "prj", runtime: "codex" } });
  });
  let compared = 0;
  const check = (old: ParentAttempt | undefined, proven: boolean) => {
    store!.atomic(() => {
      f.journal.putParent({ ...replacement, ...(proven && { retirementProven: { attempt: "tsk_m.a1", at: 1 } }) });
      db.query("DELETE FROM subtask_parent WHERE attempt = 'tsk_m.a1'").run();
      if (old) f.journal.putParent(old);
    });
    const held = db.query(REASSIGN_RETIRING).get() !== null;
    expect([old?.state, old?.proof, old?.outcome, old?.orchestrationVersion, !!old?.abandoned, proven, held])
      .toEqual([old?.state, old?.proof, old?.outcome, old?.orchestrationVersion, !!old?.abandoned, proven,
        !proven && (!old || retirementOpen(old))]);
    compared++;
  };
  for (const proven of [false, true]) check(undefined, proven);
  for (const state of states) for (const proof of [undefined, "unsent", "target_ack", "revoked"] as const) {
    for (const outcome of [undefined, { state: "done" }, { state: "failed", reason: "target_revoked" }, { state: "done", followupsClosed: true }]) {
      for (const orchestrationVersion of [undefined, 1] as const) for (const abandoned of [false, true]) {
        check({ task: "tsk_m", attempt: "tsk_m.a1", target: "dev_t", childThread: "thr_a", parentThread, parentRun: "run",
          spawnCommand: "cmd_a", current: false, since: 1, requestedAt: 1, state, ...(proof && { proof }),
          ...(outcome && { outcome: { task: "tsk_m", attempt: "tsk_m.a1", ...outcome } as NonNullable<ParentAttempt["outcome"]> }),
          ...(orchestrationVersion && { orchestrationVersion }),
          ...(abandoned && { abandoned: { at: 1, client: "c", command: "x", revokedSeq: 1 } }) }, false);
      }
    }
  }
  expect(compared).toBeGreaterThan(600);
});

/** A reassigned pair as the apply transaction leaves it, written through owned transactions. */
function reservation(journal: SubtaskJournal, atomic: <T>(work: () => T) => T, oldTarget = "dev_t") {
  const base = { target: "dev_t", parentThread, parentRun: "run", since: 1, requestedAt: 1 };
  const old: ParentAttempt = { ...base, task: "tsk_f", attempt: "tsk_f.a1", childThread: "thr_a", spawnCommand: "cmd_a",
    state: "cancelling", current: false, target: oldTarget };
  const next: ParentAttempt = { ...base, task: "tsk_f", attempt: "tsk_f.a2", childThread: "thr_b", spawnCommand: "cmd_b",
    state: "blocked", current: true, retiring: old.attempt };
  atomic(() => {
    journal.putParent(old);
    journal.putParent(next);
    journal.putReassign(next.attempt, old.attempt, next.task, { to: { target: "dev_t", project: "prj", runtime: "codex" } });
  });
  /** The old attempt proves its end and the replacement gets its target's answer. */
  const settle = () => atomic(() => {
    journal.putParent({ ...old, state: "cancelled", proof: "target_ack" });
    journal.putParent({ ...next, state: "done", proof: "target_ack", outcome: { task: "tsk_f", attempt: next.attempt, state: "done" } });
  });
  return { old, next, settle };
}

const digest = (file: string) => new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
const version = (file: string) => {
  const db = new Database(file, { readonly: true });
  try { return db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version; } finally { db.close(); }
};

test("a reservation holds the fence, and each release point lets an earlier release open the store", () => {
  const f = fixture();
  expect(names()).toEqual([]);
  const pair = reservation(f.journal, work => store!.atomic(work));
  expect(names()).toEqual([FENCE]);
  expect(() => store!.log.db.run("DELETE FROM subtask_reassign")).toThrow("outside an owned transaction");
  store!.close();
  expect(version(path)).toBe(LOCAL_STATE_VERSION);
  const held = digest(path);
  expect(() => downgradeReopen(path, preMechanismBuild(), () => {})).toThrow("state.db schema 9 is newer than this bosun (8)");
  expect(() => downgradeReopen(path, { fences: [] }, () => {})).toThrow(FENCE);
  expect(digest(path)).toBe(held);

  store = new DaemonStore(new SqliteEventLog(path));
  expect(names()).toEqual([FENCE]);
  const journal = new SubtaskJournal(store.log.db);
  // A replaced attempt without a proof holds it even when its row is gone.
  store.atomic(() => {
    journal.putParent({ ...pair.next, state: "done", proof: "target_ack", outcome: { task: "tsk_f", attempt: pair.next.attempt, state: "done" } });
    store!.log.db.query("DELETE FROM subtask_parent WHERE attempt = ?").run(pair.old.attempt);
  });
  expect(names()).toEqual([FENCE]);
  store.atomic(() => journal.putParent({ ...pair.next, state: "done", proof: "target_ack",
    outcome: { task: "tsk_f", attempt: pair.next.attempt, state: "done" }, retirementProven: { attempt: pair.old.attempt, at: 2 } }));
  expect(names()).toEqual([]);
  store.close();
  store = undefined;
  downgradeReopen(path, preMechanismBuild(), (_older, older) => older.parents());
});

test("an incoming carried attempt holds the fence until it is accepted or terminal", () => {
  const f = fixture();
  const row: TargetAttempt = { task: "tsk_i", attempt: "tsk_i.a2", parent: "dev_p", state: "accepted" };
  store!.atomic(() => {
    f.journal.putTarget(row);
    f.journal.putIncoming(row.attempt);
  });
  expect(names()).toEqual([FENCE]);
  store!.atomic(() => f.journal.acceptIncoming(row.attempt));
  expect(names()).toEqual([]);
  store!.atomic(() => store!.log.db.query("UPDATE subtask_reassign_incoming SET accepted = 0").run());
  expect(names()).toEqual([FENCE]);
  store!.atomic(() => f.journal.putTarget({ ...row, state: "not_started" }));
  expect(names()).toEqual([]);
});

// The released binary from before named fences (BOSUN_PRE_FENCE_BINARY=/path/to/bosun), on a throwaway data directory,
// with `status` only.
const PRE_FENCE_BINARY = process.env.BOSUN_PRE_FENCE_BINARY;
test.skipIf(!PRE_FENCE_BINARY)("a real earlier release refuses a held reassign and opens the store after it settles", async () => {
  const home = mkdtempSync(join(dir, "older-"));
  chmodSync(home, 0o700);
  const file = join(home, "state.db");
  const status = async () => {
    const child = Bun.spawn([PRE_FENCE_BINARY!, "status", "--json"],
      { env: { ...process.env, BOSUN_HOME: home, NODE_ENV: "" }, stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, err: await new Response(child.stderr).text() };
  };
  let older = new DaemonStore(new SqliteEventLog(file));
  const pair = reservation(new SubtaskJournal(older.log.db), work => older.atomic(work));
  older.close();
  const held = digest(file);
  const refused = await status();
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("state.db schema 9 is newer than this bosun (8)");
  expect(digest(file)).toBe(held);

  older = new DaemonStore(new SqliteEventLog(file));
  const journal = new SubtaskJournal(older.log.db);
  older.atomic(() => {
    journal.putParent({ ...pair.old, state: "cancelled", proof: "target_ack" });
    journal.putParent({ ...pair.next, state: "done", proof: "target_ack", outcome: { task: "tsk_f", attempt: pair.next.attempt, state: "done" } });
  });
  older.close();
  expect(version(file)).toBeLessThan(LOCAL_STATE_VERSION);
  expect((await status()).code).toBe(0);
}, 60_000);

test("a destination refuses a malformed or oversize handoff and records the block of a good one", () => {
  const f = fixture();
  const text = "[[bosun-handoff v1 entry=0 kind=header bytes=1]]\nh\n";
  const handoff = { fromAttempt: "tsk_h.a1", excerpt: commandDigest(text), text };
  const receive = (attempt: number, carried: unknown) => {
    const parent = createDevice("machine");
    const task = `tsk_h${attempt}`;
    const spawn = { ...f.spawn(task, 2, f.machine.device), notAfter: 5_000_000,
      handoff: carried && { ...carried as object, fromAttempt: `${task}.a1` } };
    f.p.receiveCommand({ role: "machine", device: parent.device }, `cmd_h${attempt}`, { op: "task_spawn", ...spawn });
    return { row: f.journal.target(`${task}.a2`), incoming: f.journal.incoming(`${task}.a2`) };
  };
  expect(receive(1, { ...handoff, excerpt: commandDigest("other") }).row?.outcome).toMatchObject({ state: "not_started", reason: "invalid_schema" });
  expect(receive(2, { ...handoff, extra: true }).row?.outcome).toMatchObject({ reason: "invalid_schema" });
  const big = "x".repeat(65_537);
  expect(receive(3, { ...handoff, text: big, excerpt: commandDigest(big) }).row?.outcome).toMatchObject({ reason: "too_large" });
  const good = receive(4, handoff);
  expect(good.row?.state).not.toBe("not_started");
  expect(good.incoming).toEqual({ accepted: false, selection: null });
});

test("a replacement spawn the relay has not taken, and a carried one whose end is not applied, keep the fence", () => {
  const f = fixture();
  const pair = reservation(f.journal, work => store!.atomic(work));
  const proven = { retirementProven: { attempt: pair.old.attempt, at: 2 } };
  const sent: ParentAttempt = { ...pair.next, ...proven, state: "accepted",
    outcome: { task: "tsk_f", attempt: pair.next.attempt, state: "accepted" } };
  store!.atomic(() => {
    store!.log.db.run(`INSERT INTO ref_task_outbox (id, task, attempt, envelope, not_after) VALUES ('cmd_b', 'tsk_f', 'tsk_f.a2', '{}', 9)`);
    f.journal.putParent(sent);
  });
  // H3: the relay has not taken the sealed spawn.
  expect(names()).toEqual([FENCE]);
  new TaskRefGrants(store!).markQueued("cmd_b");
  expect(names()).toEqual([]);

  // H5: a carried spawn may still need the `accepted → failed` edge, until the terminal acknowledgement is applied.
  store!.atomic(() => f.journal.putParent({ ...sent, carriedFirstTurn: true }));
  expect(names()).toEqual([FENCE]);
  // Revocation alone releases nothing.
  store!.atomic(() => f.journal.putParent({ ...sent, carriedFirstTurn: true, state: "failed", proof: "revoked",
    outcome: { task: "tsk_f", attempt: pair.next.attempt, state: "failed", reason: "target_revoked" } }));
  expect(names()).toEqual([FENCE]);
  store!.atomic(() => f.journal.putParent({ ...sent, carriedFirstTurn: true, state: "failed", proof: "target_ack",
    outcome: { task: "tsk_f", attempt: pair.next.attempt, state: "failed", reason: "delivery_unconfirmed" } }));
  expect(names()).toEqual([]);

  // A reservation that never left needs no support for the edge.
  store!.atomic(() => f.journal.putParent({ ...pair.next, ...proven, carriedFirstTurn: true, state: "cancelled", proof: "unsent" }));
  expect(names()).toEqual([]);
});

/** Closes the store, opens it as the release before named fences, and opens it again as this build. */
function reopenOlder() {
  expect(names()).toEqual([]);
  store!.close();
  downgradeReopen(path, preMechanismBuild(), (_older, journal) => journal.parents());
  store = new DaemonStore(new SqliteEventLog(path));
}

test("giving up on the replaced attempt releases the fence, with the replacement ended unsent or settled", () => {
  for (const settled of [false, true]) {
    const f = fixture();
    const pair = reservation(f.journal, work => store!.atomic(work), f.target.device);
    f.revoke();
    expect(f.row(pair.old.attempt)).toMatchObject({ state: "failed", proof: "revoked" });
    store!.atomic(() => f.journal.putParent(settled
      ? { ...pair.next, state: "done", proof: "target_ack", outcome: { task: "tsk_f", attempt: pair.next.attempt, state: "done" } }
      : { ...pair.next, state: "cancelled", proof: "unsent" }));
    // Revocation alone releases nothing.
    expect(names()).toEqual([FENCE]);
    expect(f.giveUp(pair.old.attempt)).toMatchObject({ outcome: "accepted", disposition: "applied" });
    reopenOlder();
    store!.close();
    store = undefined;
    rmSync(path, { force: true });
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
  }
});

const noKeys = { forgetThreadKeys: () => {} } as unknown as IdentityProvider;

/** The local part of thread deletion, with the tables it reads that only a whole daemon creates. */
function purge(thread: string) {
  new TaskRefGrants(store!);
  store!.log.db.run("CREATE TABLE IF NOT EXISTS t3_publication (writer_thread TEXT, staged_thread TEXT)");
  purgeThreadLocal(store!, noKeys, thread, undefined, () => {});
}

test("deleting the parent thread removes the reassignment and its fence", () => {
  const f = fixture();
  reservation(f.journal, work => store!.atomic(work));
  expect(names()).toEqual([FENCE]);
  purge(parentThread);
  reopenOlder();
});

test("deleting a retired attempt's child records the proof first, so the settled replacement releases the fence", () => {
  const f = fixture();
  const pair = reservation(f.journal, work => store!.atomic(work), f.machine.device);
  const old: ParentAttempt = { ...pair.old, state: "cancelled", proof: "target_ack" };
  store!.atomic(() => {
    f.journal.putParent(old);
    f.journal.putTarget({ task: old.task, attempt: old.attempt, parent: f.machine.device, state: "cancelled", childThread: old.childThread });
  });
  expect(store!.atomic(() => f.p.recordDeletionRetirement(new Set([old.childThread])))).toBe(true);
  purge(old.childThread);
  expect(f.journal.parent(old.attempt)).toBeNull();
  // The proof stands in for the purged row, while the replacement is still unsettled.
  expect(f.p.taskRetirementPending("tsk_f")).toBe(false);
  expect(names()).toEqual([FENCE]);
  const next = f.row(pair.next.attempt);
  store!.atomic(() => f.journal.putParent({ ...next, state: "done", proof: "target_ack",
    outcome: { task: "tsk_f", attempt: next.attempt, state: "done" } }));
  reopenOlder();
});
