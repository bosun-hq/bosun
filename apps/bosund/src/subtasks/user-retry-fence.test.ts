import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SCHEMA_VERSION, requiredSchemaVersion, SqliteEventLog, THREAD_DELETE_SCHEMA_VERSION, USER_RETRY_SCHEMA_VERSION } from "../eventlog.ts";
import type { IdentityProvider } from "../identity.ts";
import { TaskRefGrants } from "../refs/task-grants.ts";
import { DaemonStore } from "../store.ts";
import { purgeThreadLocal } from "../thread-deletion-local.ts";
import { SubtaskJournal, type ParentAttempt } from "./journal.ts";

let dir: string;
let path: string;
let store: DaemonStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-retry-fence-"));
  path = join(dir, "state.db");
  store = new DaemonStore(new SqliteEventLog(path));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const version = () => store.log.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;

function successor(state: ParentAttempt["state"], current = true): ParentAttempt {
  return {
    task: "tsk_1", attempt: "tsk_1.a2", parentThread: "thr_parent", parentRun: "run_parent", target: "dev_target",
    childThread: "thr_child", spawnCommand: "cmd_1", state, since: 1, requestedAt: 1, current, orchestrationVersion: 1,
    userRetry: { from: "tsk_1.a1" },
  };
}

test("a queued user retry holds schema version 7 and a dispatch, a cancel or a superseding write lowers it", () => {
  const journal = new SubtaskJournal(store.log.db);
  expect(version()).toBe(1);
  journal.putParent(successor("queued"));
  expect(version()).toBe(USER_RETRY_SCHEMA_VERSION);
  journal.putParent(successor("requested"));
  expect(version()).toBe(1);
  journal.putParent(successor("blocked"));
  expect(version()).toBe(USER_RETRY_SCHEMA_VERSION);
  journal.putParent(successor("blocked", false));
  expect(version()).toBe(1);
  journal.putParent(successor("queued"));
  journal.putParent(successor("cancelled"));
  expect(version()).toBe(1);
});

test("the version follows the transaction: raised inside, restored by a rollback, kept by a commit", () => {
  const journal = new SubtaskJournal(store.log.db);
  expect(() => store.atomic(() => store.atomic(() => {
    journal.putParent(successor("queued"));
    expect(version()).toBe(USER_RETRY_SCHEMA_VERSION);
    throw new Error("roll back");
  }))).toThrow("roll back");
  expect(version()).toBe(1);
  store.durable(() => journal.putParent(successor("queued")));
  expect(version()).toBe(USER_RETRY_SCHEMA_VERSION);
});

test("no other writer of the schema version lowers the fence, and a restart keeps it", () => {
  const journal = new SubtaskJournal(store.log.db);
  journal.putParent(successor("queued"));
  const prepared = { thread: "thr_prepared", runtime: "fake", project: "prj_test", cwd: dir, model: null,
    mode: "approval_required", createdAt: 1, nonce: "nonce" } as Parameters<DaemonStore["prepareThread"]>[0];
  store.prepareThread(prepared);
  expect(version()).toBe(USER_RETRY_SCHEMA_VERSION);
  store.clearThreadPrepare(prepared.thread);
  expect(version()).toBe(USER_RETRY_SCHEMA_VERSION);
  store.log.db.query("INSERT INTO thread_delete_journal (account, writer, root, request_digest) VALUES (?, ?, ?, ?)")
    .run("acct", "dev", "thr_root", "digest");
  expect(requiredSchemaVersion(store.log.db)).toBe(USER_RETRY_SCHEMA_VERSION);
  store.close();
  store = new DaemonStore(new SqliteEventLog(path));
  new SubtaskJournal(store.log.db);
  expect(version()).toBe(USER_RETRY_SCHEMA_VERSION);
  // Once the retry is gone, the deletion journal still requires its own version.
  new SubtaskJournal(store.log.db).putParent(successor("requested"));
  expect(version()).toBe(THREAD_DELETE_SCHEMA_VERSION);
});

test("legacy schema migration preserves a higher live retry fence", () => {
  new SubtaskJournal(store.log.db).putParent(successor("queued"));
  store.log.db.run("PRAGMA user_version = 5");
  store.close();
  store = new DaemonStore(new SqliteEventLog(path));
  expect(version()).toBe(USER_RETRY_SCHEMA_VERSION);
});

test("an older binary refuses the database while the fence holds; a newer version is refused by this one", () => {
  const journal = new SubtaskJournal(store.log.db);
  journal.putParent(successor("queued"));
  store.close();
  // Older binaries accept versions up to the thread deletion schema.
  expect(USER_RETRY_SCHEMA_VERSION).toBeGreaterThan(THREAD_DELETE_SCHEMA_VERSION);
  store = new DaemonStore(new SqliteEventLog(path));
  // This release opens versions up to the native profile schema, which is newer than the retry fence.
  expect(MAX_SCHEMA_VERSION).toBeGreaterThan(USER_RETRY_SCHEMA_VERSION);
  store.log.db.run(`PRAGMA user_version = ${MAX_SCHEMA_VERSION + 1}`);
  store.close();
  expect(() => new SqliteEventLog(path)).toThrow(`state.db schema ${MAX_SCHEMA_VERSION + 1} is newer`);
  store = new DaemonStore(new SqliteEventLog(join(dir, "fresh.db")));
});

test("deleting the parent thread removes the retry rows and its fence", () => {
  const journal = new SubtaskJournal(store.log.db);
  journal.putParent(successor("queued"));
  store.log.db.run("INSERT INTO subtask_task_counter VALUES ('tsk_1', 1)");
  journal.putUserRetry({ attempt: "tsk_1.a2", task: "tsk_1", from: "tsk_1.a1", command: "cmd_1", ceiling: "full_access",
    action: "A".repeat(43), modelSource: "sent", spawn: {} as never, digest: "d", sender: "dev_client", signedId: "cmd_x", at: 1 });
  expect(version()).toBe(USER_RETRY_SCHEMA_VERSION);
  // The publication and grant tables belong to services this test does not start.
  store.log.db.run("CREATE TABLE IF NOT EXISTS t3_publication (writer_thread TEXT, staged_thread TEXT)");
  new TaskRefGrants(store);
  const identity = { forgetThreadKeys: () => {} } as unknown as IdentityProvider;
  purgeThreadLocal(store, identity, "thr_parent", undefined, () => {});
  for (const table of ["subtask_user_retry", "subtask_user_retry_fence", "subtask_task_counter", "subtask_parent"]) {
    expect(store.log.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  }
  expect(version()).toBe(1);
});
