// The local fence `retry_exact_base` (protocol §8.8), registered as production registers it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_STATE_VERSION, SqliteEventLog } from "../eventlog.ts";
import { LOCAL_FENCES, presentFences } from "../local-fences.ts";
import { setProfileEnforcement } from "../profile-enforcement.ts";
import { DaemonStore } from "../store.ts";
import { watchFenceBoundary } from "../testing/fence-boundary.ts";
import { setTestBuild } from "../testing/local-fences.ts";
import { type ParentAttempt, type Spawn, SubtaskJournal, type TargetAttempt, type UserRetrySnapshot } from "./journal.ts";
import { RETRY_EXACT_BASE, RETRY_FENCE_PARENT, RETRY_FENCE_TARGET } from "./retry-fence.ts";

watchFenceBoundary();

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-retry-fence-"));
  path = join(dir, "state.db");
});
afterEach(() => {
  setTestBuild(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const TABLES = ["subtask_parent", "subtask_target", "subtask_user_retry"];
const names = (db: Database) => presentFences(db).map(row => row.name);
const version = (db: Database) => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;

const spawn = { task: "tsk_1", attempt: "tsk_1.a2", workspace: "worktree", base: "a".repeat(40), exactStart: true } as unknown as Spawn;
const parent: ParentAttempt = {
  task: "tsk_1", attempt: "tsk_1.a2", parentThread: "thr_parent", parentRun: "run_parent", target: "dev_target",
  childThread: "thr_child", spawnCommand: "cmd_1", state: "queued", since: 1, requestedAt: 1, current: true,
  orchestrationVersion: 1, userRetry: { from: "tsk_1.a1" },
};
const snapshot: UserRetrySnapshot = {
  attempt: "tsk_1.a2", task: "tsk_1", from: "tsk_1.a1", command: "cmd_1", ceiling: "approval_required", action: "digest",
  modelSource: "sent", spawn, digest: "digest", sender: "dev_client", signedId: "cmd_signed", at: 1,
};
const target: TargetAttempt = {
  task: "tsk_2", attempt: "tsk_2.a1", parent: "dev_parent", state: "requested", childThread: "thr_target_child", exactStart: true,
};

test("the production registry holds this name once", () => {
  expect(LOCAL_FENCES.filter(fence => fence.name === "retry_exact_base")).toEqual([RETRY_EXACT_BASE]);
  expect(RETRY_EXACT_BASE.name).toBe("retry_exact_base");
  expect([...RETRY_EXACT_BASE.tables].sort()).toEqual(TABLES);
});

test("a fresh store has the tables, both indexes and guards on them before a journal exists", () => {
  const log = new SqliteEventLog(path);
  const objects = (type: string, schema = "sqlite_schema") => log.db.query<{ name: string }, [string]>(
    `SELECT name FROM ${schema} WHERE type = ?`).all(type).map(row => row.name);
  expect(objects("table")).toEqual(expect.arrayContaining([...TABLES, "required_feature"]));
  expect(objects("index")).toEqual(expect.arrayContaining(["subtask_parent_unsent", "subtask_target_exact_pending"]));
  for (const table of TABLES) {
    for (const op of ["insert", "update", "delete"]) {
      expect(objects("trigger", "temp.sqlite_schema")).toContain(`local_fence_guard_${table}_${op}`);
    }
    expect(() => log.db.run(`INSERT INTO ${table} DEFAULT VALUES`)).toThrow(`${table} changed outside an owned transaction`);
  }
  log.close();
});

test("the journal's writes own their transactions, and writes around them are refused", () => {
  const store = new DaemonStore(new SqliteEventLog(path));
  const db = store.log.db;
  const journal = new SubtaskJournal(db);
  const refused = /changed outside an owned transaction/;
  for (const write of [() => journal.putParent(parent), () => journal.putTarget(target), () => journal.putUserRetry(snapshot)]) {
    expect(() => db.transaction(write).immediate()).toThrow(refused);
  }
  expect(names(db)).toEqual([]);

  journal.putParent(parent);
  expect(names(db)).toEqual([]);
  journal.putUserRetry(snapshot);
  expect(names(db)).toEqual(["retry_exact_base"]);
  expect(version(db)).toBe(LOCAL_STATE_VERSION);
  journal.putParent({ ...parent, state: "requested" });
  expect(names(db)).toEqual([]);
  expect(version(db)).toBeLessThan(LOCAL_STATE_VERSION);
  journal.putTarget(target);
  expect(names(db)).toEqual(["retry_exact_base"]);
  expect(version(db)).toBe(LOCAL_STATE_VERSION);

  for (const raw of ["UPDATE subtask_parent SET current = 0", "DELETE FROM subtask_target", "DELETE FROM subtask_user_retry"]) {
    expect(() => db.run(raw)).toThrow(refused);
    expect(() => db.transaction(() => db.run(raw)).immediate()).toThrow(refused);
  }
  store.close();
});

test("each branch of the predicate holds only for state that is not past its start boundary", () => {
  const store = new DaemonStore(new SqliteEventLog(path));
  const db = store.log.db;
  const journal = new SubtaskJournal(db);
  journal.putUserRetry(snapshot);
  for (const [row, held] of [
    [{ ...parent }, true], [{ ...parent, state: "blocked" }, true], [{ ...parent, state: "blocked_failed" }, true],
    [{ ...parent, current: false }, false], [{ ...parent, state: "requested" }, false], [{ ...parent, state: "not_started" }, false],
    [{ ...parent, state: "cancelled" }, false],
  ] as const) {
    journal.putParent(row);
    expect([row.state, row.current, names(db).length > 0]).toEqual([row.state, row.current, held]);
  }
  journal.putParent({ ...parent, state: "not_started" });
  // A queued retry without the requirement does not hold, whatever the parent's state.
  journal.atomic(() => db.run("UPDATE subtask_user_retry SET spawn = json_remove(spawn, '$.exactStart')"));
  journal.putParent(parent);
  expect(names(db)).toEqual([]);
  journal.putParent({ ...parent, state: "not_started" });

  for (const [row, held] of [
    [{ ...target }, true], [{ ...target, state: "pending_policy" }, true], [{ ...target, state: "accepted" }, true],
    [{ ...target, state: "accepted", startClaim: "claim", startHandoff: false }, true],
    [{ ...target, state: "accepted", startClaim: "claim", startHandoff: true }, false],
    [{ ...target, state: "running" }, false], [{ ...target, state: "not_started" }, false], [{ ...target, state: "declined" }, false],
    [{ ...target, state: "cancelled" }, false],
  ] as const) {
    journal.putTarget(row);
    expect([row.state, "startHandoff" in row && row.startHandoff, names(db).length > 0])
      .toEqual([row.state, "startHandoff" in row && row.startHandoff, held]);
  }
  const { exactStart: _exact, ...ordinary } = target;
  journal.putTarget(ordinary);
  expect(names(db)).toEqual([]);
  store.close();
});

test("the predicate reads only through the two partial indexes and an attempt-key lookup", () => {
  const log = new SqliteEventLog(path);
  const plan = (sql: string) => log.db.query<{ detail: string }, []>("EXPLAIN QUERY PLAN " + sql).all().map(row => row.detail);
  expect(plan(RETRY_FENCE_PARENT)).toEqual([
    expect.stringMatching(/^SCAN p USING (COVERING )?INDEX subtask_parent_unsent$|^SEARCH p USING .*subtask_parent_unsent/),
    expect.stringMatching(/^SEARCH r USING INDEX sqlite_autoindex_subtask_user_retry_1 \(attempt=\?\)$/),
  ]);
  expect(plan(RETRY_FENCE_TARGET)).toEqual([
    expect.stringMatching(/subtask_target_exact_pending/),
  ]);
  log.close();
});

test("a build with the profile switch off does not know the name and refuses a store that holds it", () => {
  const store = new DaemonStore(new SqliteEventLog(path));
  new SubtaskJournal(store.log.db).putTarget(target);
  expect(names(store.log.db)).toEqual(["retry_exact_base"]);
  store.close();
  setProfileEnforcement(false);
  expect(() => new SqliteEventLog(path)).toThrow("retry_exact_base (set by bosun");
});
