// Schema version 8 holds profile state away from writers that do not enforce profiles. It is the one maximum the
// state calculation returns, above the queued user retry's version 7.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  legacyCeiling, LOCAL_STATE_VERSION, maxSchemaVersion, MAX_SCHEMA_VERSION, NATIVE_PROFILE_FENCE_SCHEMA, NATIVE_PROFILE_SCHEMA_VERSION, requiredSchemaVersion,
  SqliteEventLog, syncSchemaVersion, USER_RETRY_SCHEMA_VERSION,
} from "./eventlog.ts";
import { inspectDataDirectory } from "./local-takeover.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "./profiles.ts";
import { DaemonStore } from "./store.ts";
import { SubtaskJournal, type ParentAttempt } from "./subtasks/journal.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bosun-profile-fence-")); });
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

const version = (db: Database) => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;

const queuedRetry: ParentAttempt = {
  task: "tsk_1", attempt: "tsk_1.a2", parentThread: "thr_parent", parentRun: "run_parent", target: "dev_target",
  childThread: "thr_child", spawnCommand: "cmd_1", state: "queued", since: 1, requestedAt: 1, current: true,
  orchestrationVersion: 1, userRetry: { from: "tsk_1.a1" },
};

test("this build opens version 8 because it enforces profiles; with the switch off it stays at 7", () => {
  expect(NATIVE_PROFILE_SCHEMA_VERSION).toBe(8);
  expect(NATIVE_PROFILE_ENFORCEMENT).toBe(true);
  // Named local fences (version 9) are opened either way; the switch acts on the numbered ceiling.
  expect(MAX_SCHEMA_VERSION).toBe(LOCAL_STATE_VERSION);
  expect(legacyCeiling()).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  setProfileEnforcement(false);
  expect(maxSchemaVersion()).toBe(LOCAL_STATE_VERSION);
  expect(legacyCeiling()).toBe(USER_RETRY_SCHEMA_VERSION);
  setProfileEnforcement(true);
  expect(legacyCeiling()).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
});

test("no state requires version 8 before a profile fence row exists, and nothing writes one", () => {
  for (const enforced of [false, true]) {
    setProfileEnforcement(enforced);
    const path = join(dir, `state-${enforced}.db`);
    const store = new DaemonStore(new SqliteEventLog(path));
    const table = !!store.log.db.query("SELECT 1 FROM sqlite_schema WHERE name = 'native_profile_fence'").get();
    expect(table).toBe(enforced);
    expect(requiredSchemaVersion(store.log.db)).toBe(1);
    expect(version(store.log.db)).toBe(1);
    store.close();
  }
});

test("version 8 takes precedence over the queued retry fence and lowers back to 7 while the retry remains", () => {
  setProfileEnforcement(true);
  const store = new DaemonStore(new SqliteEventLog(join(dir, "state.db")));
  const db = store.log.db;
  const journal = new SubtaskJournal(db);
  journal.putParent(queuedRetry);
  expect(version(db)).toBe(USER_RETRY_SCHEMA_VERSION);
  store.atomic(() => {
    db.query("INSERT INTO native_profile_fence (kind, key) VALUES ('parent', 'tsk_2.a1')").run();
    syncSchemaVersion(db);
  });
  expect(requiredSchemaVersion(db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  expect(version(db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  // The retry's own fence write keeps the higher version while a profile row remains.
  journal.putParent({ ...queuedRetry, state: "blocked" });
  expect(version(db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  store.atomic(() => {
    db.query("DELETE FROM native_profile_fence").run();
    syncSchemaVersion(db);
  });
  expect(version(db)).toBe(USER_RETRY_SCHEMA_VERSION);
  journal.putParent({ ...queuedRetry, state: "requested" });
  expect(version(db)).toBe(1);
  store.close();
});

test("the calculation is safe on a database whose fence table came from a newer writer", () => {
  const db = new Database(":memory:");
  db.run(NATIVE_PROFILE_FENCE_SCHEMA);
  expect(requiredSchemaVersion(db)).toBe(1);
  db.run("INSERT INTO native_profile_fence VALUES ('operator', 'dsh_native_default')");
  expect(requiredSchemaVersion(db)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  db.close();
});

test("the writer and the launcher refuse version 8 unless the build enforces profiles", () => {
  const home = join(dir, "home");
  const path = join(home, "state.db");
  setProfileEnforcement(true);
  mkdirSync(home);
  const log = new SqliteEventLog(path);
  log.db.run(`PRAGMA user_version = ${NATIVE_PROFILE_SCHEMA_VERSION}`);
  log.db.close();
  expect(inspectDataDirectory(home, "local")).toMatchObject({ kind: "same_identity", schemaVersion: NATIVE_PROFILE_SCHEMA_VERSION });
  new SqliteEventLog(path).db.close();
  setProfileEnforcement(false);
  expect(inspectDataDirectory(home, "local")).toEqual({ kind: "schema_too_new", schemaVersion: NATIVE_PROFILE_SCHEMA_VERSION });
  expect(() => new SqliteEventLog(path)).toThrow(`state.db schema 8 is newer than this bosun (7)`);
});
