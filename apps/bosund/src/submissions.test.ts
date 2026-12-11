// The table, fence and witnesses of the stop proof of a cancelled paused attempt (protocol §5.7, §8.8): release points
// (R10), what an earlier release leaves behind, and what the first upgrade captures.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMIT_ITEM, type TaskState } from "@bosun/protocol";
import { LOCAL_STATE_VERSION, SqliteEventLog } from "./eventlog.ts";
import { presentFences } from "./local-fences.ts";
import { bootId, evaluate, HOST_PROOF } from "./process-proof.ts";
import { DaemonStore } from "./store.ts";
import { submissionFence } from "./submissions.ts";
import { SubtaskJournal, type TargetAttempt } from "./subtasks/journal.ts";
import { asBuild, downgradeReopen, preMechanismBuild, setTestBuild } from "./testing/local-fences.ts";

const FENCE = "runtime_submission_open";
let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-submissions-"));
  path = join(dir, "state.db");
});
afterEach(() => {
  setTestBuild(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const open = () => new DaemonStore(new SqliteEventLog(path));
const sha = () => new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");

function state(file = path) {
  const db = new Database(file, { readonly: true });
  try {
    return {
      version: db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version,
      names: presentFences(db).map(row => row.name),
    };
  } finally { db.close(); }
}

const insert = (store: DaemonStore, run = "run_1", attempt = "tsk_1.a1") => store.atomic(() => store.submissions.insert({
  run, thread: "thr_child", attempt, purpose: "limit_resume", runtime: "fixture", boot: "boot-a", createdAt: 1,
}));

test("a submitted turn sets the fence, and closing the last open row releases it", () => {
  let store = open();
  const numbered = state().version;
  expect(state().names).toEqual([]);
  insert(store);
  insert(store, "run_2");
  store.close();
  expect(state()).toEqual({ version: LOCAL_STATE_VERSION, names: [FENCE] });
  const before = sha();
  expect(() => downgradeReopen(path, preMechanismBuild(), () => {})).toThrow("state.db schema 9 is newer than this bosun (8)");
  expect(() => downgradeReopen(path, { fences: [] }, () => {})).toThrow(FENCE);
  expect(sha()).toBe(before);

  // The name survives a restart of this build.
  store = open();
  expect(state()).toEqual({ version: LOCAL_STATE_VERSION, names: [FENCE] });
  // Settled is not closed: an open stop still depends on the row.
  store.atomic(() => {
    store.submissions.settle("run_1", "native_end", 2);
    store.submissions.close("run_1", 2);
    store.submissions.settle("run_2", "refused", 2);
  });
  expect(state().names).toEqual([FENCE]);
  store.atomic(() => store.submissions.close("run_2", 3));
  expect(state()).toEqual({ version: numbered, names: [] });
  store.close();

  downgradeReopen(path, preMechanismBuild(), older => older.setLimitRuntime("thr_other", null));
  const again = open();
  expect(again.submissions.get("run_1")).toMatchObject({ settled: "native_end", settledAt: 2, closedAt: 2 });
  expect(again.submissions.open({ attempt: "tsk_1.a1" })).toEqual([]);
  again.close();
});

test("rows change only inside an owned transaction", () => {
  const store = open();
  expect(() => store.submissions.insert({
    run: "run_1", thread: "thr_child", attempt: "tsk_1.a1", purpose: "limit_resume", runtime: "fixture", boot: "b", createdAt: 1,
  })).toThrow("local fence");
  insert(store);
  expect(() => store.submissions.close("run_1", 2)).toThrow("local fence");
  store.close();
});

test("a receipt is final and a settlement is recorded once", () => {
  const store = open();
  insert(store);
  store.atomic(() => {
    store.submissions.markDelivery("run_1", "accepted", "run_1");
    store.submissions.markDelivery("run_1", "unknown");
    store.submissions.settle("run_1", "native_end", 2);
    store.submissions.settle("run_1", "rebooted", 3);
  });
  expect(store.submissions.get("run_1")).toMatchObject({ delivery: "accepted", receipt: "run_1", settled: "native_end", settledAt: 2 });
  store.close();
});

const genesis = (db: Database, thread: string, attempt?: string) => db.query(
  "INSERT INTO items VALUES (?, 'itm_thread', 'thread', 'completed', NULL, 1, 1, ?)")
  .run(thread, JSON.stringify({ data: attempt ? { parent: { attempt } } : {} }));

const saved = (run: string, marked: boolean) =>
  JSON.stringify({ session: "s", route: {}, handoff: { input: { run }, pauseId: "p", ...(marked && { submission: run }) } });

const upsert = (db: Database, thread: string, value: string) => db.query(
  "INSERT INTO limit_runtime VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET state = excluded.state").run(thread, value);

const witnesses = (db: Database) =>
  db.query("SELECT thread, run, attempt FROM runtime_submission_witness ORDER BY thread, run").all();

test("a continue saved without the marker leaves a witness with its attempt, on any connection", () => {
  const store = open();
  genesis(store.log.db, "thr_child", "tsk_1.a1");
  genesis(store.log.db, "thr_top");
  store.close();
  // A connection that knows nothing of this feature, as an earlier release's.
  const db = new Database(path);
  upsert(db, "thr_child", saved("run_marked", true));
  expect(witnesses(db)).toEqual([]);
  upsert(db, "thr_child", saved("run_a", false));
  upsert(db, "thr_child", saved("run_b", false));
  upsert(db, "thr_top", saved("run_top", false));
  db.query("DELETE FROM limit_runtime").run();
  expect(witnesses(db)).toEqual([
    { thread: "thr_child", run: "run_a", attempt: "tsk_1.a1" },
    { thread: "thr_child", run: "run_b", attempt: "tsk_1.a1" },
    { thread: "thr_top", run: "run_top", attempt: null },
  ]);
  db.close();
});

test("every open converts witnesses into obligations kept by attempt, even for a thread that is gone", () => {
  open().close();
  const older = new Database(path);
  genesis(older, "thr_child", "tsk_1.a1");
  genesis(older, "thr_top");
  upsert(older, "thr_child", saved("run_a", false));
  upsert(older, "thr_top", saved("run_top", false));
  // The earlier release deletes the child and its records afterwards.
  older.query("DELETE FROM limit_runtime").run();
  older.query("DELETE FROM items").run();
  older.close();

  const store = open();
  expect(witnesses(store.log.db)).toEqual([]);
  expect(store.submissions.open({ attempt: "tsk_1.a1" })).toMatchObject([{
    run: "legacy:thr_child:run_a", thread: "thr_child", purpose: "legacy", delivery: "unknown", boot: bootId() ?? "",
    process: null, settled: null,
  }]);
  expect(store.submissions.open({ thread: "thr_top" })).toEqual([]);
  expect(state().names).toEqual([FENCE]);
  store.close();
});

test("a witness that cannot be written fails the earlier release's handoff save before anything is sent", () => {
  open().close();
  const db = new Database(path);
  genesis(db, "thr_child", "tsk_1.a1");
  // A witness write that fails, the same way on every SQLite build: renaming the table would let some builds
  // rewrite the trigger to follow it.
  db.run(`CREATE TRIGGER witness_write_fails BEFORE INSERT ON runtime_submission_witness
    BEGIN SELECT RAISE(ABORT, 'witness write failed'); END`);
  expect(() => db.transaction(() => upsert(db, "thr_child", saved("run_a", false)))()).toThrow();
  expect(db.query("SELECT COUNT(*) AS n FROM limit_runtime").get()).toEqual({ n: 0 });
  db.close();
});

test("a store only the event log has opened can still be migrated by renaming and dropping columns", () => {
  const log = new SqliteEventLog(path);
  log.db.run("CREATE TABLE other (a TEXT, b TEXT)");
  log.db.run("ALTER TABLE other RENAME COLUMN a TO c");
  log.db.run("ALTER TABLE other DROP COLUMN b");
  log.close();
});

// ── first upgrade ─────────────────────────────────────────────────────────────────────────────────────────────────

const limit = (db: Database, thread: string) => db.query(
  `INSERT INTO items VALUES (?, '${LIMIT_ITEM}', 'limit', 'waiting', NULL, 1, 2, '{}')`).run(thread);

const target = (attempt: string, child: string, taskState: TaskState) => ({
  task: attempt.split(".")[0]!, attempt, parent: "dev_parent", childThread: child, state: taskState,
}) as unknown as TargetAttempt;

/** A store as the release before this rule left it. */
function preUpgrade() {
  asBuild(preMechanismBuild(), () => {
    const store = open();
    const journal = new SubtaskJournal(store.log.db);
    const add = (attempt: string, child: string, taskState: TaskState, paused = true) => {
      journal.putTarget(target(attempt, child, taskState));
      if (paused) limit(store.log.db, child);
    };
    add("tsk_waiting.a1", "thr_waiting", "paused");
    add("tsk_held.a1", "thr_held", "cancelled");
    journal.emit({ kind: "cancel_limit", id: { task: "tsk_held", attempt: "tsk_held.a1" }, childThread: "thr_held",
      run: "run_1", pauseId: "pause_1" });
    add("tsk_running.a1", "thr_running", "running");
    add("tsk_queued.a1", "thr_queued", "done");
    journal.emit({ kind: "ack", to: "dev_parent", ack: { task: "tsk_queued", attempt: "tsk_queued.a1", state: "done" } });
    add("tsk_done.a1", "thr_done", "done");
    add("tsk_never.a1", "thr_never", "running", false);
    store.close();
  });
}

const captured = (store: DaemonStore) => store.log.db.query<{ run: string; attempt: string; boot: string }, []>(
  "SELECT run, attempt, boot FROM runtime_submission ORDER BY run").all();

test("the first upgrade records an obligation for every attempt that may still owe one, before anything recovers", () => {
  preUpgrade();
  const store = open();
  expect(captured(store).map(row => row.run)).toEqual(
    ["legacy:thr_held:1", "legacy:thr_queued:1", "legacy:thr_running:1", "legacy:thr_waiting:1"]);
  expect(captured(store)[0]).toMatchObject({ attempt: "tsk_held.a1", boot: bootId()! });
  expect(state()).toEqual({ version: LOCAL_STATE_VERSION, names: [FENCE] });
  // Captured once, when the table is created.
  store.atomic(() => store.log.db.run("DELETE FROM runtime_submission"));
  store.close();
  const again = open();
  expect(captured(again)).toEqual([]);
  again.close();
});

test("a boot that cannot be read at capture is left empty", () => {
  preUpgrade();
  asBuild({ fences: [submissionFence(() => null)] }, () => {
    const store = open();
    expect(captured(store).map(row => row.boot)).toEqual(["", "", "", ""]);
    store.atomic(() => store.submissions.stampBoot("legacy:thr_held:1", "boot-later"));
    expect(store.submissions.get("legacy:thr_held:1")?.boot).toBe("boot-later");
    store.close();
  });
});

// The released binary from before named fences (BOSUN_PRE_FENCE_BINARY=/path/to/bosun), on throwaway data directories and
// with `status` only. Its own continue, overwrite and delete need a running daemon with a relay, so those writes are made
// here as it makes them, by a connection that knows nothing of this feature; the triggers are the file's own.
const PRE_FENCE_BINARY = process.env.BOSUN_PRE_FENCE_BINARY;
test.skipIf(!PRE_FENCE_BINARY)("downgrade, overwrite and delete, re-upgrade around a real pre-mechanism binary", async () => {
  const home = mkdtempSync(join(dir, "older-"));
  chmodSync(home, 0o700);
  const file = join(home, "state.db");
  const reopen = () => new DaemonStore(new SqliteEventLog(file));
  const status = async () => {
    const child = Bun.spawn([PRE_FENCE_BINARY!, "status", "--json"],
      { env: { PATH: process.env.PATH!, HOME: home, BOSUN_HOME: home, NODE_ENV: "" }, stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, err: await new Response(child.stderr).text() };
  };

  // 1. A held store is refused, and nothing changes.
  let store = reopen();
  genesis(store.log.db, "thr_child", "tsk_1.a1");
  insert(store);
  store.close();
  const digest = () => new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
  const held = digest();
  const refused = await status();
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("state.db schema 9 is newer than this bosun (8)");
  expect(digest()).toBe(held);

  // 2. After release it opens the store, and the triggers stay in the file.
  store = reopen();
  store.atomic(() => {
    store.submissions.settle("run_1", "native_end", 2);
    store.submissions.close("run_1", 2);
  });
  store.close();
  expect((await status()).code).toBe(0);

  const older = new Database(file);
  upsert(older, "thr_child", saved("run_first", false));
  upsert(older, "thr_child", saved("run_second", false));
  older.query("DELETE FROM limit_runtime WHERE thread = 'thr_child'").run();
  older.query("DELETE FROM items WHERE thread = 'thr_child'").run();
  older.query("DELETE FROM thread_state WHERE thread = 'thr_child'").run();
  older.close();
  expect((await status()).code).toBe(0);

  // 3. This build keeps both continues as obligations of the attempt until a reboot, and the older binary is refused again.
  store = reopen();
  expect(store.submissions.open({ attempt: "tsk_1.a1" }).map(row => row.run).sort())
    .toEqual(["legacy:thr_child:run_first", "legacy:thr_child:run_second"]);
  const journal = new SubtaskJournal(store.log.db);
  journal.emit({ kind: "ack", to: "dev_parent", ack: { task: "tsk_1", attempt: "tsk_1.a1", state: "cancelled" } });
  expect(journal.acks()).toEqual([]);
  store.close();
  expect((await status()).code).not.toBe(0);

  store = reopen();
  const obligations = store.submissions.open({ attempt: "tsk_1.a1" });
  store.atomic(() => {
    for (const obligation of obligations) {
      const proof = evaluate(obligation, false, { ...HOST_PROOF, bootId: () => "fixture-reboot" });
      expect(proof).toBe("rebooted");
      store.submissions.settle(obligation.run, proof!, 3);
      store.submissions.close(obligation.run, 3);
    }
  });
  expect(new SubtaskJournal(store.log.db).acks()).toHaveLength(1);
  store.close();
  expect((await status()).code).toBe(0);
}, 60_000);
