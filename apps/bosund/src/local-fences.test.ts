// Named local fences under local state version 9 (protocol §8.8). Two test fences stand in for features: `test_alpha`
// holds while `test_alpha_rows` has a row, `test_beta` likewise. Builds are simulated through testing/local-fences.ts.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  legacyRequiredVersion, LOCAL_STATE_VERSION, NATIVE_PROFILE_SCHEMA_VERSION, requiredSchemaVersion, SqliteEventLog,
  syncSchemaVersion, USER_RETRY_SCHEMA_VERSION,
} from "./eventlog.ts";
import {
  checkLocalState, installFenceGuards, LOCAL_FENCES, LocalStateRefusedError, ownedTransaction, presentFences,
  repairLocalState, syncLocalFences, withLocalStateInspection,
} from "./local-fences.ts";
import { bundledStagingLocations, channelLocations, ensureLocalDaemon, inspectDataDirectory, type LocalBinarySpec } from "./local-takeover.ts";
import { DaemonStore } from "./store.ts";
import { SubtaskJournal, type ParentAttempt } from "./subtasks/journal.ts";
import { S3DeleteOutbox, ensureS3OutboxSchema } from "./s3-outbox.ts";
import { asBuild, downgradeReopen, fenceTable, preMechanismBuild, setTestBuild, tableFence, type TestBuild } from "./testing/local-fences.ts";

const ALPHA = tableFence("test_alpha", "test_alpha_rows");
const BETA = tableFence("test_beta", "test_beta_rows");
const BOTH: TestBuild = { fences: [ALPHA, BETA], release: "9.9.0" };
const ONLY_ALPHA: TestBuild = { fences: [ALPHA], release: "9.9.1" };
const ONLY_BETA: TestBuild = { fences: [BETA], release: "9.9.1" };

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-local-fences-"));
  path = join(dir, "state.db");
});
afterEach(() => {
  setTestBuild(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const version = (db: Database) => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
const names = (db: Database) => presentFences(db).map(row => row.name);
const sha = (file: string) => existsSync(file) ? new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex") : null;
const rows = (table: string) => `test_${table}_rows`;

/** Open as the current build, with both fence tables created and guarded. */
function open(file = path): SqliteEventLog {
  const log = new SqliteEventLog(file);
  fenceTable(log.db, "test_alpha_rows");
  fenceTable(log.db, "test_beta_rows");
  installFenceGuards(log.db);
  return log;
}

function set(db: Database, fence: "alpha" | "beta", on: boolean, id = "r1"): void {
  ownedTransaction(db, () => {
    if (on) db.query(`INSERT OR IGNORE INTO ${rows(fence)} VALUES (?)`).run(id);
    else db.query(`DELETE FROM ${rows(fence)}`).run();
  });
}

/** What a second connection sees: the committed state. */
function committed(file = path): { version: number; names: string[] } {
  const db = new Database(file, { readonly: true });
  try { return { version: version(db), names: names(db) }; } finally { db.close(); }
}

/** A raw connection without guards, for states a bug, a restore or another build could leave. */
function raw<T>(fn: (db: Database) => T, file = path): T {
  const db = new Database(file);
  try { return fn(db); } finally { db.close(); }
}

const queuedRetry: ParentAttempt = {
  task: "tsk_1", attempt: "tsk_1.a2", parentThread: "thr_parent", parentRun: "run_parent", target: "dev_target",
  childThread: "thr_child", spawnCommand: "cmd_1", state: "queued", since: 1, requestedAt: 1, current: true,
  orchestrationVersion: 1, userRetry: { from: "tsk_1.a1" },
};

// ── calculation and sync ──────────────────────────────────────────────────────────────────────────────────────────

test("the production registry holds one name per feature", () => {
  expect(LOCAL_FENCES.map(fence => fence.name)).toEqual(["runtime_submission_open", "retry_exact_base", "thread_fork_prepared", "thread_fork_seed",
    "worktree_attach", "subtask_reassign"]);
});

test("an empty registry adds no SQL, no guard and no name to any commit", () => {
  setTestBuild({ fences: [] });
  const store = new DaemonStore(new SqliteEventLog(path));
  const db = store.log.db;
  const journal = new SubtaskJournal(db);
  journal.putParent(queuedRetry);
  store.atomic(() => db.run("INSERT INTO threads VALUES ('thr_1', 1)"));
  expect(db.query("SELECT COUNT(*) AS n FROM temp.sqlite_schema").get()).toEqual({ n: 0 });
  expect(names(db)).toEqual([]);
  expect(version(db)).toBe(USER_RETRY_SCHEMA_VERSION);
  expect(requiredSchemaVersion(db)).toBe(legacyRequiredVersion(db));
  store.close();
});

test("the production registry adds its guards but no name and no version while nothing is held", () => {
  const store = new DaemonStore(new SqliteEventLog(path));
  const db = store.log.db;
  const journal = new SubtaskJournal(db);
  journal.putParent(queuedRetry);
  store.atomic(() => db.run("INSERT INTO threads VALUES ('thr_1', 1)"));
  expect(db.query("SELECT DISTINCT tbl_name AS name FROM temp.sqlite_schema WHERE type = 'trigger' ORDER BY name").all())
    .toEqual(["ref_task_outbox", "required_feature", "runtime_submission", "subtask_parent", "subtask_reassign",
      "subtask_reassign_incoming", "subtask_target", "subtask_user_retry", "thread_fork_prepare", "thread_fork_seed",
      "workspace_attachments"]
      .map(name => ({ name })));
  expect(names(db)).toEqual([]);
  expect(version(db)).toBe(USER_RETRY_SCHEMA_VERSION);
  expect(requiredSchemaVersion(db)).toBe(legacyRequiredVersion(db));
  store.close();
});

test("a held fence takes precedence over versions 8 and 7, and its release lowers to the numbered level", () => {
  setTestBuild(BOTH);
  const store = new DaemonStore(open());
  const db = store.log.db;
  new SubtaskJournal(db).putParent(queuedRetry);
  expect(version(db)).toBe(USER_RETRY_SCHEMA_VERSION);
  set(db, "alpha", true);
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: ["test_alpha"] });
  expect(requiredSchemaVersion(db)).toBe(LOCAL_STATE_VERSION);
  store.atomic(() => {
    db.query("INSERT INTO native_profile_fence (kind, key) VALUES ('parent', 'tsk_2.a1')").run();
    syncSchemaVersion(db);
  });
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: ["test_alpha"] });
  set(db, "alpha", false);
  expect(committed()).toEqual({ version: NATIVE_PROFILE_SCHEMA_VERSION, names: [] });
  store.atomic(() => {
    db.run("DELETE FROM native_profile_fence");
    syncSchemaVersion(db);
  });
  expect(version(db)).toBe(USER_RETRY_SCHEMA_VERSION);
  set(db, "alpha", true);
  set(db, "alpha", false);
  expect(committed()).toEqual({ version: USER_RETRY_SCHEMA_VERSION, names: [] });
  store.close();
});

test("a fence is a name, not a floor; floors up to 8 behave as before", () => {
  setTestBuild(BOTH);
  const log = open();
  expect(() => syncSchemaVersion(log.db, LOCAL_STATE_VERSION)).toThrow("a local fence is a name, not a floor");
  expect(syncSchemaVersion(log.db, 4)).toBe(4);
  expect(version(log.db)).toBe(4);
  expect(syncSchemaVersion(log.db)).toBe(1);
  log.close();
});

test("names and moves into or out of 9 change only inside a transaction; numbered changes still may not", () => {
  setTestBuild(BOTH);
  const log = new SqliteEventLog(path);
  // A row a bug or another connection left without its name (the guards are per connection).
  raw(db => db.run("INSERT INTO test_alpha_rows VALUES ('r1')"));
  expect(() => syncLocalFences(log.db)).toThrow("outside a transaction");
  expect(committed()).toEqual({ version: 1, names: [] });
  // A numbered-only change outside a transaction is allowed, as clearThreadPrepare relies on.
  raw(db => db.run("DELETE FROM test_alpha_rows"));
  expect(syncSchemaVersion(log.db, 2)).toBe(2);
  // Leaving 9 with no name to change is still a transition.
  raw(db => db.run(`PRAGMA user_version = ${LOCAL_STATE_VERSION}`));
  expect(() => syncLocalFences(log.db)).toThrow("outside a transaction");
  expect(committed().version).toBe(LOCAL_STATE_VERSION);
  ownedTransaction(log.db, () => {});
  expect(committed()).toEqual({ version: 1, names: [] });
  log.close();
});

test("holds is safe before the fence tables exist", () => {
  setTestBuild(BOTH);
  const db = new Database(":memory:");
  expect(requiredSchemaVersion(db)).toBe(1);
  db.close();
});

test("the first setter's release is kept while the name holds; only new names are inserted", () => {
  setTestBuild({ ...BOTH, release: "1.0.0" });
  const log = open();
  set(log.db, "alpha", true);
  log.close();
  setTestBuild({ ...BOTH, release: "2.0.0" });
  const again = open();
  set(again.db, "alpha", true, "r2");
  set(again.db, "beta", true);
  expect(presentFences(again.db)).toEqual([{ name: "test_alpha", release: "1.0.0" }, { name: "test_beta", release: "2.0.0" }]);
  again.close();
});

test("sync refuses an unknown present name before it deletes anything", () => {
  setTestBuild(BOTH);
  const log = open();
  set(log.db, "alpha", true);
  set(log.db, "beta", true);
  setTestBuild(ONLY_ALPHA);
  log.db.run("DELETE FROM temp.local_fence_owner"); // no owner: the raw transaction below needs the guard lifted
  raw(db => db.transaction(() => {
    db.run("DELETE FROM test_alpha_rows");
    expect(() => syncLocalFences(db)).toThrow("unknown names test_beta");
  }).immediate());
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: ["test_alpha", "test_beta"] });
  log.close();
});

// ── commit ownership ──────────────────────────────────────────────────────────────────────────────────────────────

test("an owned commit carries the rows, the name and version 9 together, checked at the boundary", () => {
  const seen: { names: string[]; version: number }[] = [];
  setTestBuild({ ...BOTH, onBoundary: db => seen.push({ names: names(db), version: version(db) }) });
  const store = new DaemonStore(open());
  store.durable(() => store.log.db.run("INSERT INTO test_alpha_rows VALUES ('r1')"));
  expect(seen.at(-1)).toEqual({ names: ["test_alpha"], version: LOCAL_STATE_VERSION });
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: ["test_alpha"] });
  // The subtask journal's transactions own their commits too.
  const journal = new SubtaskJournal(store.log.db);
  journal.atomic(() => store.log.db.run("DELETE FROM test_alpha_rows"));
  expect(seen.at(-1)).toEqual({ names: [], version: 1 });
  expect(committed()).toEqual({ version: 1, names: [] });
  store.close();
});

test("a direct transaction, an autocommit write and an unowned nesting are refused at the statement", () => {
  setTestBuild(BOTH);
  const store = new DaemonStore(open());
  const db = store.log.db;
  const refused = "test_alpha_rows changed outside an owned transaction";
  expect(() => db.run("INSERT INTO test_alpha_rows VALUES ('r1')")).toThrow(refused);
  expect(() => db.transaction(() => db.run("INSERT INTO test_alpha_rows VALUES ('r1')")).immediate()).toThrow(refused);
  expect(() => db.transaction(() => store.atomic(() => db.run("INSERT INTO test_alpha_rows VALUES ('r1')"))).immediate())
    .toThrow(refused);
  expect(() => db.run("INSERT INTO required_feature VALUES ('test_alpha', '0', 0)"))
    .toThrow("required_feature changed outside an owned transaction");
  store.atomic(() => db.run("INSERT INTO test_beta_rows VALUES ('b1')"));
  expect(() => db.run("UPDATE test_beta_rows SET id = 'x'")).toThrow("test_beta_rows changed outside an owned transaction");
  expect(db.query("SELECT COUNT(*) AS n FROM test_alpha_rows").get()).toEqual({ n: 0 });
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: ["test_beta"] });
  store.close();
});

test("a failure after the protected write, or at the boundary, rolls back rows, names and version", () => {
  let fail = false;
  setTestBuild({ ...BOTH, onBoundary: () => { if (fail) throw new Error("boundary check"); } });
  const store = new DaemonStore(open());
  const db = store.log.db;
  expect(() => store.durable(() => {
    db.run("INSERT INTO test_alpha_rows VALUES ('r1')");
    throw new Error("after the write");
  })).toThrow("after the write");
  fail = true;
  expect(() => store.atomic(() => db.run("INSERT INTO test_alpha_rows VALUES ('r1')"))).toThrow("boundary check");
  expect(committed()).toEqual({ version: 1, names: [] });
  expect(db.query("SELECT COUNT(*) AS n FROM test_alpha_rows").get()).toEqual({ n: 0 });
  fail = false;
  // A savepoint: the inner owner rolls back alone, and the outer commit is still synced.
  store.atomic(() => {
    db.run("INSERT INTO test_beta_rows VALUES ('b1')");
    expect(() => store.atomic(() => {
      db.run("INSERT INTO test_alpha_rows VALUES ('r1')");
      throw new Error("inner");
    })).toThrow("inner");
  });
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: ["test_beta"] });
  store.close();
});

test("a process killed before commit leaves no row, no name and the old version; after commit, all three", async () => {
  const script = join(dir, "crash.ts");
  const here = import.meta.dir;
  writeFileSync(script, `
    import { SqliteEventLog } from ${JSON.stringify(join(here, "eventlog.ts"))};
    import { ownedTransaction } from ${JSON.stringify(join(here, "local-fences.ts"))};
    import { fenceTable, setTestBuild, tableFence } from ${JSON.stringify(join(here, "testing/local-fences.ts"))};
    const [path, when] = process.argv.slice(2);
    let armed = false;
    setTestBuild({ fences: [tableFence("test_alpha", "test_alpha_rows")], onBoundary: () => {
      if (armed && when === "before") process.kill(process.pid, "SIGKILL");
    } });
    const log = new SqliteEventLog(path);
    fenceTable(log.db, "test_alpha_rows");
    armed = true;
    ownedTransaction(log.db, () => log.db.run("INSERT INTO test_alpha_rows VALUES ('r1')"));
    process.kill(process.pid, "SIGKILL");
  `);
  for (const when of ["before", "after"] as const) {
    const file = join(dir, `${when}.db`);
    const child = Bun.spawn([process.execPath, script, file, when], { stdout: "ignore", stderr: "pipe" });
    expect(await child.exited).not.toBe(0);
    expect(child.signalCode).toBe("SIGKILL");
    const db = new Database(file, { readonly: true });
    const count = (db.query("SELECT COUNT(*) AS n FROM test_alpha_rows").get() as { n: number }).n;
    expect({ count, version: version(db), names: names(db) }).toEqual(when === "before"
      ? { count: 0, version: 1, names: [] }
      : { count: 1, version: LOCAL_STATE_VERSION, names: ["test_alpha"] });
    db.close();
  }
});

// ── admission ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A store at 9 holding alpha, closed, with a schema table removed so any DDL on open would show. */
function fencedStore(journal: "wal" | "delete"): void {
  asBuild(BOTH, () => {
    const log = open();
    set(log.db, "alpha", true);
    log.db.run("DROP TABLE thread_delete_source");
    log.close();
  });
  if (journal === "delete") raw(db => db.run("PRAGMA journal_mode = DELETE"));
}

for (const journal of ["delete", "wal"] as const) {
  test(`an unknown name is refused before anything changes (${journal === "delete" ? "rollback journal" : "WAL"})`, () => {
    fencedStore(journal);
    const beforeFiles = readdirSync(dir).sort();
    const before = [sha(path), sha(`${path}-wal`)];
    if (journal === "delete") expect(existsSync(`${path}-wal`)).toBe(false);
    setTestBuild(ONLY_BETA);
    expect(() => new SqliteEventLog(path)).toThrow(LocalStateRefusedError);
    expect(() => new SqliteEventLog(path)).toThrow("  test_alpha (set by bosun 9.9.0)");
    expect([sha(path), sha(`${path}-wal`)]).toEqual(before);
    expect(readdirSync(dir).sort()).toEqual(beforeFiles);
    setTestBuild(undefined);
    raw(db => {
      expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: journal });
      expect(db.query("SELECT 1 FROM sqlite_schema WHERE name = 'thread_delete_source'").get()).toBeNull();
    });
  });
}

test("an unknown name is refused without touching a live writer's database or WAL sidecar", () => {
  setTestBuild(BOTH);
  const live = open();
  live.db.run("PRAGMA wal_autocheckpoint = 0");
  set(live.db, "alpha", true);
  expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
  const before = [sha(path), sha(`${path}-wal`)];
  setTestBuild(ONLY_BETA);
  expect(() => new SqliteEventLog(path)).toThrow("test_alpha (set by bosun 9.9.0)");
  expect([sha(path), sha(`${path}-wal`)]).toEqual(before);
  setTestBuild(BOTH);
  live.close();
});

test("the check is repeated under the write lock before any DDL, and a refusal there changes no file", () => {
  fencedStore("delete");
  const before = sha(path);
  const files = readdirSync(dir).sort();
  let calls = 0;
  // Known while the read-only pre-check runs, unknown when migration revalidates: another writer's change in between.
  setTestBuild({ fences: [{ ...ALPHA, enabled: () => calls++ === 0 }, BETA] });
  expect(() => new SqliteEventLog(path)).toThrow("test_alpha (set by bosun 9.9.0)");
  expect(calls).toBe(2);
  // The journal-mode conversion waits for admission: the rollback-journal store keeps its bytes and gains no sidecar.
  expect(sha(path)).toBe(before);
  expect(readdirSync(dir).sort()).toEqual(files);
  raw(db => {
    expect(names(db)).toEqual(["test_alpha"]);
    expect(version(db)).toBe(LOCAL_STATE_VERSION);
    expect(db.query("SELECT 1 FROM sqlite_schema WHERE name = 'thread_delete_source'").get()).toBeNull();
  });
});

test("takeover reports the unknown names, both listed, with the release that set each", async () => {
  const home = mkdtempSync(join(dir, "home-"));
  const loc = channelLocations(home, "production");
  mkdirSync(loc.defaultDataDir, { recursive: true, mode: 0o700 });
  const file = join(loc.defaultDataDir, "state.db");
  asBuild(BOTH, () => {
    const log = open(file);
    set(log.db, "alpha", true);
    log.close();
  });
  asBuild({ ...BOTH, release: "9.9.5" }, () => {
    const log = open(file);
    set(log.db, "beta", true);
    log.close();
  });
  const before = sha(file);
  const unknownFeatures = [{ name: "test_alpha", release: "9.9.0" }, { name: "test_beta", release: "9.9.5" }];
  expect(inspectDataDirectory(loc.defaultDataDir, "local")).toEqual({ kind: "schema_too_new", schemaVersion: 9, unknownFeatures });
  const reply = await ensureLocalDaemon({ home, channel: "production", identityScope: "local", bundled, uid: 501 });
  expect(reply).toEqual({ state: "schema_too_new", channel: "production", dataDir: loc.defaultDataDir, foundSchemaVersion: 9,
    supportedSchemaVersion: 9, unknownFeatures });
  expect(sha(file)).toBe(before);
});

test("version 9 with no names and names below 9 are refused; repair only raises or drops names it can account for", () => {
  setTestBuild(BOTH);
  open().close();
  raw(db => db.run(`PRAGMA user_version = ${LOCAL_STATE_VERSION}`));
  let before = sha(path);
  expect(() => new SqliteEventLog(path)).toThrow("lists no local state names, so no build can tell what it holds. " +
    "Restore the data directory from a verified backup.");
  expect(() => repairLocalState(path)).toThrow("Restore the data directory from a verified backup.");
  expect(sha(path)).toBe(before);

  // Names below 9: a held known name raises the store to 9.
  raw(db => {
    db.run("PRAGMA user_version = 7");
    db.run("INSERT INTO test_alpha_rows VALUES ('r1')");
    db.run("INSERT INTO required_feature VALUES ('test_alpha', '9.9.0', 1)");
  });
  before = sha(path);
  expect(() => new SqliteEventLog(path)).toThrow("lists local state names at version 7, below 9");
  expect(sha(path)).toBe(before);
  expect(repairLocalState(path)).toEqual({ repaired: true, version: LOCAL_STATE_VERSION, names: ["test_alpha"] });
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: ["test_alpha"] });

  // Names below 9 whose state is gone: dropped, and the version is not lowered.
  raw(db => {
    db.run("DELETE FROM test_alpha_rows");
    db.run("PRAGMA user_version = 4");
  });
  expect(repairLocalState(path)).toEqual({ repaired: true, version: 4, names: [] });
  expect(committed()).toEqual({ version: 4, names: [] });

  // An unknown name below 9 cannot be repaired by this build.
  raw(db => {
    db.run("INSERT INTO required_feature VALUES ('test_alpha', '9.9.0', 1)");
    db.run("PRAGMA user_version = 7");
  });
  setTestBuild(ONLY_BETA);
  before = sha(path);
  expect(() => repairLocalState(path)).toThrow("test_alpha (set by bosun 9.9.0)");
  expect(sha(path)).toBe(before);
});

test("repair never lowers a version-9 store with protected rows but no names, with any build", () => {
  setTestBuild(BOTH);
  const log = open();
  set(log.db, "alpha", true);
  log.close();
  raw(db => db.run("DELETE FROM required_feature"));
  const before = sha(path);
  for (const build of [undefined, ONLY_ALPHA, BOTH]) {
    setTestBuild(build);
    expect(() => repairLocalState(path)).toThrow("lists no local state names");
    expect(sha(path)).toBe(before);
    expect(() => new SqliteEventLog(path)).toThrow("lists no local state names");
  }
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: [] });
});

test("a malformed name table is refused and is not repaired", () => {
  setTestBuild(BOTH);
  raw(db => {
    db.run("CREATE TABLE required_feature (other TEXT)");
    db.run(`PRAGMA user_version = ${LOCAL_STATE_VERSION}`);
  });
  expect(() => new SqliteEventLog(path)).toThrow("required_feature table this bosun cannot read");
  expect(() => repairLocalState(path)).toThrow("cannot read");
});

test("a fence whose build switch is off is unknown, and the store is refused", () => {
  let on = true;
  const switched = tableFence("test_alpha", "test_alpha_rows", () => on);
  setTestBuild({ fences: [switched, BETA] });
  const log = open();
  set(log.db, "alpha", true);
  log.close();
  on = false;
  expect(() => new SqliteEventLog(path)).toThrow("test_alpha (set by bosun");
  on = true;
  new SqliteEventLog(path).close();
});

test("with profiles off, known names with hidden profile state report both the version and the numbered level", async () => {
  const home = mkdtempSync(join(dir, "home-"));
  const loc = channelLocations(home, "production");
  mkdirSync(loc.defaultDataDir, { recursive: true, mode: 0o700 });
  const file = join(loc.defaultDataDir, "state.db");
  asBuild({ ...BOTH, profiles: true }, () => {
    const store = new DaemonStore(open(file));
    set(store.log.db, "alpha", true);
    store.atomic(() => {
      store.log.db.run("INSERT INTO native_profile_fence (kind, key) VALUES ('operator', 'dsh_native_default')");
      syncSchemaVersion(store.log.db);
    });
    store.close();
  });
  setTestBuild({ ...BOTH, profiles: false });
  expect(() => new SqliteEventLog(file)).toThrow(
    "state.db is at version 9 and holds numbered state that needs version 8; this bosun opens numbered state up to 7.");
  expect(inspectDataDirectory(loc.defaultDataDir, "local")).toEqual({ kind: "schema_too_new", schemaVersion: 9, requiredSchemaVersion: 8 });
  expect(await ensureLocalDaemon({ home, channel: "production", identityScope: "local", bundled, uid: 501 })).toMatchObject({
    state: "schema_too_new", foundSchemaVersion: 9, requiredSchemaVersion: 8, supportedSchemaVersion: 7,
  });
  setTestBuild({ ...BOTH, profiles: true });
  raw(db => db.run("DELETE FROM native_profile_fence"), file);
  setTestBuild({ ...BOTH, profiles: false });
  new SqliteEventLog(file).close();
});

test("version 10 is newer; a fresh store and the 5 to 6 repair open as before", () => {
  setTestBuild(BOTH);
  const log = open();
  expect(committed()).toEqual({ version: 1, names: [] });
  log.close();
  raw(db => db.run("PRAGMA user_version = 10"));
  expect(() => new SqliteEventLog(path)).toThrow("state.db schema 10 is newer than this bosun (9). Nothing was changed.");
  raw(db => db.run("PRAGMA user_version = 5"));
  open().close();
  expect(committed().version).toBe(6);
});

// ── ordering, subsets and older builds ────────────────────────────────────────────────────────────────────────────

for (const order of [["alpha", "beta"], ["beta", "alpha"]] as const) {
  test(`two fences set, then released ${order.join(" before ")}`, () => {
    setTestBuild(BOTH);
    const log = open();
    const steps: { version: number; names: string[] }[] = [];
    set(log.db, "alpha", true);
    steps.push(committed());
    set(log.db, "beta", true);
    steps.push(committed());
    set(log.db, order[0], false);
    steps.push(committed());
    set(log.db, order[1], false);
    steps.push(committed());
    expect(steps).toEqual([
      { version: 9, names: ["test_alpha"] },
      { version: 9, names: ["test_alpha", "test_beta"] },
      { version: 9, names: [`test_${order[1]}`] },
      { version: 1, names: [] },
    ]);
    log.close();
  });
}

test("a build that knows a subset opens only stores whose names it knows", () => {
  setTestBuild(BOTH);
  const log = open();
  set(log.db, "alpha", true);
  set(log.db, "beta", true);
  log.close();
  setTestBuild(ONLY_ALPHA);
  let message = "";
  try { new SqliteEventLog(path); } catch (error) { message = (error as Error).message; }
  expect(message).toContain("test_beta (set by bosun 9.9.0)");
  expect(message).not.toContain("test_alpha");
  setTestBuild(BOTH);
  const both = open();
  set(both.db, "beta", false);
  both.close();
  setTestBuild(ONLY_ALPHA);
  const alpha = new SqliteEventLog(path);
  fenceTable(alpha.db, "test_alpha_rows");
  set(alpha.db, "alpha", false);
  alpha.close();
  expect(committed()).toEqual({ version: 1, names: [] });

  setTestBuild(BOTH);
  const again = open();
  set(again.db, "alpha", true);
  again.close();
  setTestBuild(ONLY_BETA);
  expect(() => new SqliteEventLog(path)).toThrow("test_alpha (set by bosun 9.9.0)");
});

test("open reconciles known predicates: a stale name is removed and a missing known name is restored", () => {
  setTestBuild(BOTH);
  open().close();
  raw(db => {
    db.run("INSERT INTO required_feature VALUES ('test_alpha', '0.0.1', 1)");
    db.run(`PRAGMA user_version = ${LOCAL_STATE_VERSION}`);
  });
  open().close();
  expect(committed()).toEqual({ version: 1, names: [] });
  raw(db => {
    db.run("INSERT INTO test_alpha_rows VALUES ('r1')");
    db.run("INSERT INTO test_beta_rows VALUES ('b1')");
    db.run("INSERT INTO required_feature VALUES ('test_beta', '0.0.1', 1)");
    db.run(`PRAGMA user_version = ${LOCAL_STATE_VERSION}`);
  });
  open().close();
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: ["test_alpha", "test_beta"] });
});

test("releases before named fences refuse version 9 with their own message and change nothing", () => {
  fencedStore("delete");
  const before = sha(path);
  for (const [profiles, ceiling] of [[true, 8], [false, 7]] as const) {
    setTestBuild(preMechanismBuild(profiles));
    expect(() => new SqliteEventLog(path)).toThrow(`state.db schema 9 is newer than this bosun (${ceiling})`);
    expect(sha(path)).toBe(before);
  }
});

test("after the last release lowers the version, an older build reopens the store and runs its recovery", () => {
  setTestBuild(BOTH);
  const store = new DaemonStore(open());
  new SubtaskJournal(store.log.db).putParent(queuedRetry);
  set(store.log.db, "alpha", true);
  store.close();
  expect(() => downgradeReopen(path, preMechanismBuild(), () => {})).toThrow("state.db schema 9 is newer than this bosun (8)");
  expect(() => downgradeReopen(path, ONLY_BETA, () => {})).toThrow("test_alpha");
  setTestBuild(BOTH);
  const again = open();
  set(again.db, "alpha", false);
  again.close();
  expect(committed()).toEqual({ version: USER_RETRY_SCHEMA_VERSION, names: [] });
  // The older build's startup pruning and its own handling of the remaining (numbered) state both run.
  downgradeReopen(path, preMechanismBuild(), (_store, journal) => {
    expect(journal.parent(queuedRetry.attempt)?.state).toBe("queued");
    journal.putParent({ ...queuedRetry, state: "requested" });
  });
  expect(committed()).toEqual({ version: 1, names: [] });
  downgradeReopen(path, preMechanismBuild(false), () => {});
});

// ── takeover ──────────────────────────────────────────────────────────────────────────────────────────────────────

const bundled: LocalBinarySpec = { path: "/nonexistent/bosund", version: "1.0.0", build: 1, commit: "c".repeat(40), sha256: "0".repeat(64) };

test("a refused isolated target is reported before the incumbent is stopped", async () => {
  const home = mkdtempSync(join(dir, "home-"));
  const loc = channelLocations(home, "production");
  mkdirSync(loc.defaultDataDir, { recursive: true, mode: 0o700 });
  raw(db => {
    db.run("CREATE TABLE identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    db.run(`INSERT INTO identity_state VALUES ('account', 'acc_${"o".repeat(26)}')`);
  }, join(loc.defaultDataDir, "state.db"));
  const isolated = join(loc.root, "identities", "local");
  mkdirSync(isolated, { recursive: true, mode: 0o700 });
  asBuild(BOTH, () => {
    const log = open(join(isolated, "state.db"));
    set(log.db, "alpha", true);
    log.close();
  });
  writeFileSync(join(isolated, "bosund.pid"), JSON.stringify({ pid: 4242, nonce: "n", exe: "/x/bosund", startedAt: "s" }));
  mkdirSync(loc.launchAgentsDir, { recursive: true });
  writeFileSync(loc.plistPath, "<plist/>");
  const actions: string[] = [];
  const reply = await ensureLocalDaemon({
    home, channel: "production", identityScope: "local", bundled, uid: 501,
    signalProcess: (pid, signal) => { actions.push(`signal ${pid} ${signal}`); },
    bootoutLaunchd: async label => { actions.push(`bootout ${label}`); },
    spawnChild: async () => { actions.push("spawn"); return { pid: 1 }; },
  });
  expect(reply).toMatchObject({ state: "schema_too_new", dataDir: isolated, foundSchemaVersion: 9,
    unknownFeatures: [{ name: "test_alpha", release: "9.9.0" }] });
  expect(actions).toEqual([]);
  expect(existsSync(loc.plistPath)).toBeTrue();
  expect(existsSync(join(isolated, "bosund.pid"))).toBeTrue();
});

test("app-managed staging reports a refused selected directory as such and does not stop the managed unit", async () => {
  const home = mkdtempSync(join(dir, "home-"));
  chmodSync(home, 0o700);
  const loc = bundledStagingLocations(home);
  mkdirSync(loc.defaultDataDir, { recursive: true, mode: 0o700 });
  const file = join(loc.defaultDataDir, "state.db");
  raw(db => {
    db.run("CREATE TABLE identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    db.run(`INSERT INTO identity_state VALUES ('account', 'acc_${"o".repeat(26)}')`);
  }, file);
  chmodSync(file, 0o600);
  const isolated = join(loc.root, "identities", "local");
  mkdirSync(isolated, { recursive: true, mode: 0o700 });
  for (const folder of [loc.root, join(loc.root, ".."), join(loc.root, "identities")]) chmodSync(folder, 0o700);
  asBuild(BOTH, () => {
    const log = open(join(isolated, "state.db"));
    set(log.db, "alpha", true);
    log.close();
  });
  for (const name of readdirSync(isolated)) chmodSync(join(isolated, name), 0o600);
  let stopped = false;
  const reply = await ensureLocalDaemon({
    home, channel: "staging", identityScope: "local", bundled, uid: 501,
    stopManagedLaunchd: async () => { stopped = true; },
  });
  expect(reply).toMatchObject({ state: "schema_too_new", dataDir: isolated, unknownFeatures: [{ name: "test_alpha" }] });
  expect(stopped).toBeFalse();
});

// ── registry hygiene ──────────────────────────────────────────────────────────────────────────────────────────────

test("production code cannot reach the test registry", () => {
  const root = import.meta.dir;
  const offenders: string[] = [];
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name);
      const name = relative(root, file);
      if (entry.isDirectory()) { if (name !== "testing") walk(file); continue; }
      if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name === "local-fences.ts") continue;
      const text = readFileSync(file, "utf8");
      if (text.includes("bosund.localFences.testBuild") || /testing\/local-fences/.test(text)) offenders.push(name);
    }
  };
  walk(root);
  expect(offenders).toEqual([]);
  expect(checkLocalState(new Database(":memory:"))).toBeUndefined();
});

// ── changes after code review ─────────────────────────────────────────────────────────────────────────────────────

test("a WAL copy without sidecars is checked without creating them, and refused unchanged", () => {
  fencedStore("wal");
  const copy = join(dir, "copy");
  mkdirSync(copy);
  raw(db => db.run("PRAGMA wal_checkpoint(TRUNCATE)")); // everything is in the main file
  writeFileSync(join(copy, "state.db"), readFileSync(path)); // copied without -wal and -shm
  const file = join(copy, "state.db");
  const before = sha(file);
  setTestBuild(ONLY_BETA);
  expect(() => new SqliteEventLog(file)).toThrow("test_alpha (set by bosun 9.9.0)");
  expect(sha(file)).toBe(before);
  expect(readdirSync(copy)).toEqual(["state.db"]);
  // The build that knows the name opens it; sidecars appear only after admission.
  setTestBuild(BOTH);
  open(file).close();
});

test("a store that cannot be inspected without changing it is refused, and nothing is created", () => {
  setTestBuild(BOTH);
  const live = open();
  live.db.run("PRAGMA wal_autocheckpoint = 0");
  set(live.db, "alpha", true);
  const copy = join(dir, "copy");
  mkdirSync(copy);
  const file = join(copy, "state.db");
  try {
    writeFileSync(file, readFileSync(path));
    writeFileSync(`${file}-wal`, readFileSync(`${path}-wal`)); // a -wal without its -shm
  } finally {
    live.close();
  }
  const before = [sha(file), sha(`${file}-wal`)];
  setTestBuild(BOTH);
  expect(() => new SqliteEventLog(file)).toThrow("state.db could not be checked without changing it (a -wal file without its -shm file)");
  expect([sha(file), sha(`${file}-wal`)]).toEqual(before);
  expect(readdirSync(copy).sort()).toEqual(["state.db", "state.db-wal"]);
  expect(inspectDataDirectory(copy, "local").kind).toBe("unreadable");
  expect(readdirSync(copy).sort()).toEqual(["state.db", "state.db-wal"]);
});

test("a malformed name table is refused before migration, even empty and below 9", () => {
  setTestBuild(BOTH);
  open().close();
  raw(db => {
    db.run("DROP TABLE required_feature");
    db.run("CREATE TABLE required_feature (name TEXT PRIMARY KEY, release TEXT NOT NULL) STRICT");
    db.run("PRAGMA user_version = 8");
  });
  const before = sha(path);
  for (const build of [BOTH, undefined]) {
    setTestBuild(build);
    expect(() => new SqliteEventLog(path)).toThrow("required_feature table this bosun cannot read");
    expect(sha(path)).toBe(before);
  }
  // A later optional column is accepted; a required one without a default is not.
  raw(db => {
    db.run("DROP TABLE required_feature");
    db.run("CREATE TABLE required_feature (name TEXT PRIMARY KEY, release TEXT NOT NULL, since INTEGER NOT NULL, note TEXT) STRICT");
  });
  setTestBuild(BOTH);
  open().close();
  raw(db => db.run("ALTER TABLE required_feature ADD COLUMN level INTEGER NOT NULL DEFAULT 0"));
  open().close();
  raw(db => {
    db.run("DROP TABLE required_feature");
    db.run("CREATE TABLE required_feature (name TEXT PRIMARY KEY, release TEXT NOT NULL, since INTEGER NOT NULL, level INTEGER NOT NULL) STRICT");
  });
  expect(() => new SqliteEventLog(path)).toThrow("required_feature table this bosun cannot read");
});

/** A fence on an existing feature table whose constructor creates it and then writes in autocommit. */
const OUTBOX: TestBuild = { fences: [{
  name: "test_outbox", tables: ["s3_delete_outbox"], schema: ensureS3OutboxSchema,
  holds: db => !!db.query("SELECT 1 FROM s3_delete_outbox LIMIT 1").get(),
}] };
const entry = { storageId: "st_1", blob: "blob_1", thread: "thr_1" };

test("a registered table is guarded before its feature's constructor can write it", () => {
  setTestBuild(OUTBOX);
  const store = new DaemonStore(new SqliteEventLog(path));
  const outbox = new S3DeleteOutbox(store.log.db, () => undefined);
  const refused = "s3_delete_outbox changed outside an owned transaction";
  expect(() => outbox.enqueue([entry])).toThrow(refused);
  expect(() => store.log.db.transaction(() => outbox.enqueue([entry])).immediate()).toThrow(refused);
  expect(committed()).toEqual({ version: 1, names: [] });
  expect(store.log.db.query("SELECT COUNT(*) AS n FROM s3_delete_outbox").get()).toEqual({ n: 0 });
  store.atomic(() => outbox.enqueue([entry]));
  expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: ["test_outbox"] });
  store.close();
  // Every new connection is guarded the same way before it returns.
  const again = new SqliteEventLog(path);
  expect(() => again.db.run("DELETE FROM s3_delete_outbox")).toThrow(refused);
  again.close();
});

test("a registered table recreated after the guards fails the next owned commit instead of going unguarded", () => {
  setTestBuild(BOTH);
  const store = new DaemonStore(new SqliteEventLog(path));
  store.log.db.run("DROP TABLE test_alpha_rows");
  fenceTable(store.log.db, "test_alpha_rows");
  expect(() => store.atomic(() => store.log.db.run("INSERT INTO test_alpha_rows VALUES ('r1')")))
    .toThrow("guards lost (local_fence_guard_test_alpha_rows_insert");
  expect(committed()).toEqual({ version: 1, names: [] });
  store.close();
});

test("a registered fence whose schema does not create its table fails the open", () => {
  setTestBuild({ fences: [{ name: "test_broken", tables: ["test_broken_rows"], schema: () => {}, holds: () => false }] });
  expect(() => new SqliteEventLog(path)).toThrow("registered table test_broken_rows was not created by its fence's schema");
});

// A real release from before named fences, for release checks: BOSUN_PRE_FENCE_BINARY=/path/to/bosun bun test …
const PRE_FENCE_BINARY = process.env.BOSUN_PRE_FENCE_BINARY;
test.skipIf(!PRE_FENCE_BINARY)("a real pre-mechanism binary opens this build's store and refuses version 9", async () => {
  const home = mkdtempSync(join(dir, "older-"));
  chmodSync(home, 0o700);
  const file = join(home, "state.db");
  setTestBuild(undefined); // the production registry: what this release writes
  new DaemonStore(new SqliteEventLog(file)).close();
  const status = async () => {
    const child = Bun.spawn([PRE_FENCE_BINARY!, "status", "--json"], { env: { ...process.env, BOSUN_HOME: home, NODE_ENV: "" },
      stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, err: await new Response(child.stderr).text() };
  };
  expect((await status()).code).toBe(0);
  raw(db => db.run(`PRAGMA user_version = ${LOCAL_STATE_VERSION}`), file);
  const refused = await status();
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("state.db schema 9 is newer than this bosun (8)");
}, 30_000);

test("dropping and recreating a registered table inside an owned write rolls back", () => {
  setTestBuild(BOTH);
  const log = open();
  try {
    expect(() => ownedTransaction(log.db, () => {
      log.db.run("DROP TABLE test_alpha_rows");
      fenceTable(log.db, "test_alpha_rows");
    })).toThrow("guards lost");
    expect(() => log.db.run("INSERT INTO test_alpha_rows VALUES ('unguarded')")).toThrow();
  } finally { log.close(); }
});

test("repair rolls back if a missing held name violates a constraint", () => {
  setTestBuild(BOTH);
  open().close();
  raw(db => db.run(`
    DROP TABLE IF EXISTS required_feature;
    CREATE TABLE required_feature (name TEXT NOT NULL PRIMARY KEY CHECK(name = 'test_alpha'),
      release TEXT NOT NULL, since INTEGER NOT NULL);
    INSERT INTO required_feature VALUES ('test_alpha', '9.9.0', 1);
    INSERT INTO test_alpha_rows VALUES ('a');
    INSERT INTO test_beta_rows VALUES ('b');
  `));
  const before = committed();
  expect(() => repairLocalState(path)).toThrow();
  expect(committed()).toEqual(before);
});

function localStateCli(...args: string[]) {
  return Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "local-state", ...args],
    { env: { ...process.env, BOSUN_HOME: dir } });
}

test("show and repair leave a healthy version-5 DELETE store unchanged", () => {
  raw(db => db.run("PRAGMA user_version = 5"));
  const before = sha(path);
  expect(localStateCli("show").exitCode).toBe(0);
  expect(localStateCli("repair").exitCode).toBe(0);
  expect(sha(path)).toBe(before);
});

test("unreadable data directory is distinguished from an unrecognized identity", () => {
  writeFileSync(path, "not sqlite");
  expect(inspectDataDirectory(dir, "local").kind).toBe("unreadable");
});

test("recovery admits a detached WAL copy with committed data and leaves sources intact", () => {
  const source = join(dir, "source.db");
  const writer = new Database(source);
  try {
    writer.run("PRAGMA journal_mode=WAL; CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('committed')");
    writeFileSync(path, readFileSync(source));
    writeFileSync(path + "-wal", readFileSync(source + "-wal"));
    const before = [sha(path), sha(path + "-wal"), sha(path + "-shm")];
    expect(localStateCli("show").exitCode).toBe(1);
    const into = join(dir, "recovered");
    const result = localStateCli("recover", "--into", into);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(raw(db => db.query("SELECT value FROM sample").get(), join(into, "state.db"))).toEqual({ value: "committed" });
    expect([sha(path), sha(path + "-wal"), sha(path + "-shm")]).toEqual(before);
  } finally { writer.close(); }
});

test("an immutable snapshot is discarded when another connection commits during inspection", () => {
  raw(db => db.run("PRAGMA user_version = 8"));
  expect(() => withLocalStateInspection(path, db => {
    expect(version(db)).toBe(8);
    raw(writer => writer.run("PRAGMA user_version = 9"));
    expect(version(db)).toBe(8);
    return version(db);
  })).toThrow("changed during inspection");
});

test("recovery rolls back a hot journal without changing the original files", () => {
  raw(db => {
    db.run("CREATE TABLE sample (value TEXT)");
    db.run("INSERT INTO sample VALUES ('original')");
    db.run("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<64) INSERT INTO sample SELECT hex(zeroblob(4000)) FROM n");
  });
  const crash = Bun.spawnSync([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv[1]);
    db.run("PRAGMA cache_size=3");
    db.run("PRAGMA cache_spill=3");
    db.run("PRAGMA synchronous=FULL");
    db.run("BEGIN");
    db.run("UPDATE sample SET value='uncommitted' || value");
    process.kill(process.pid, "SIGKILL");
  `, path]);
  expect(crash.signalCode).toBe("SIGKILL");
  expect(localStateCli("show").exitCode).toBe(1);
  const before = [sha(path), sha(path + "-journal")];
  const into = join(dir, "recovered");
  const result = localStateCli("recover", "--into", into);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(raw(db => db.query("SELECT value FROM sample WHERE rowid = 1").get(), join(into, "state.db"))).toEqual({ value: "original" });
  expect([sha(path), sha(path + "-journal")]).toEqual(before);
});

test("a leftover non-hot journal is readable and remains untouched", () => {
  raw(db => db.run("PRAGMA user_version = 8"));
  writeFileSync(path + "-journal", Buffer.alloc(1024));
  const before = [sha(path), sha(path + "-journal")];
  expect(localStateCli("show").exitCode).toBe(0);
  expect(localStateCli("repair").exitCode).toBe(0);
  expect([sha(path), sha(path + "-journal")]).toEqual(before);
});

test("a nullable rowid primary key is a malformed name table", () => {
  raw(db => db.run("CREATE TABLE required_feature (name TEXT PRIMARY KEY, release TEXT NOT NULL, since INTEGER NOT NULL)"));
  expect(() => new SqliteEventLog(path)).toThrow("required_feature table this bosun cannot read");
});

test("renaming and recreating a registered table fails the next owned commit", () => {
  setTestBuild(BOTH);
  const store = new DaemonStore(new SqliteEventLog(path));
  try {
    store.log.db.run("ALTER TABLE test_alpha_rows RENAME TO test_alpha_rows_old");
    fenceTable(store.log.db, "test_alpha_rows");
    expect(() => store.atomic(() => store.log.db.run("INSERT INTO test_alpha_rows VALUES ('r1')")))
      .toThrow("guards lost (local_fence_guard_test_alpha_rows_insert");
    expect(committed()).toEqual({ version: 1, names: [] });
  } finally { store.close(); }
});

test("repair raises the numbered version when clearing names would otherwise under-fence higher numbered state", () => {
  setTestBuild({ ...BOTH, profiles: true });
  const store = new DaemonStore(open());
  store.log.db.run("INSERT INTO native_profile_fence (kind, key) VALUES ('operator', 'dsh_native_default')");
  store.close();
  raw(db => {
    db.run("PRAGMA user_version = 7");
    db.run("INSERT INTO required_feature VALUES ('test_alpha', '9.9.0', 1)");
  });
  // A profiles-off build (ceiling 7) refuses to commit a repair that leaves live version-8 state behind.
  setTestBuild({ ...BOTH, profiles: false });
  const before = sha(path);
  expect(() => repairLocalState(path)).toThrow("state.db schema 8 is newer than this bosun (7)");
  expect(sha(path)).toBe(before);
  // A profiles-on build clears the stale name and raises the store to 8 so profiles-off builds still refuse it.
  setTestBuild({ ...BOTH, profiles: true });
  expect(repairLocalState(path)).toEqual({ repaired: true, version: NATIVE_PROFILE_SCHEMA_VERSION, names: [] });
  expect(committed()).toEqual({ version: NATIVE_PROFILE_SCHEMA_VERSION, names: [] });
  setTestBuild({ ...BOTH, profiles: false });
  expect(() => new SqliteEventLog(path)).toThrow("state.db schema 8 is newer than this bosun (7)");
});

test("a view named required_feature is refused as a malformed name table", () => {
  raw(db => {
    db.run("CREATE VIEW required_feature AS SELECT 'test_alpha' AS name, '9.9.0' AS release, 1 AS since");
    db.run("PRAGMA user_version = 1");
  });
  const before = sha(path);
  for (const build of [undefined, BOTH]) {
    setTestBuild(build);
    expect(() => new SqliteEventLog(path)).toThrow("required_feature table this bosun cannot read");
    expect(sha(path)).toBe(before);
  }
});

test("installFenceGuards refuses to silently skip when called inside a transaction", () => {
  setTestBuild(BOTH);
  const log = new SqliteEventLog(path);
  try {
    expect(() => log.db.transaction(() => installFenceGuards(log.db)).immediate()).toThrow("outside a transaction");
  } finally { log.close(); }
});

test("recovering a read-only WAL backup succeeds with private 0600 permissions and missing BOSUN_HOME creates nothing", () => {
  const source = join(dir, "source.db");
  const writer = new Database(source);
  try {
    writer.run("PRAGMA journal_mode=WAL; CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('ok')");
    writeFileSync(path, readFileSync(source));
    writeFileSync(path + "-wal", readFileSync(source + "-wal"));
    chmodSync(path, 0o400);
    chmodSync(path + "-wal", 0o400);
    const into = join(dir, "recovered-ro");
    const result = localStateCli("recover", "--into", into);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(statSync(join(into, "state.db")).mode & 0o777).toBe(0o600);
    expect(raw(db => db.query("SELECT value FROM sample").get(), join(into, "state.db"))).toEqual({ value: "ok" });
  } finally {
    chmodSync(path, 0o600);
    chmodSync(path + "-wal", 0o600);
    writer.close();
  }
  const missing = join(dir, "nonexistent-home");
  const missingRes = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "local-state", "repair"],
    { env: { ...process.env, BOSUN_HOME: missing } });
  expect(missingRes.exitCode).not.toBe(0);
  expect(existsSync(missing)).toBeFalse();
});

test("an orphan -wal file without state.db is refused instead of treated as a fresh store", () => {
  const orphan = join(dir, "orphan.db");
  writeFileSync(`${orphan}-wal`, "orphan wal");
  expect(() => new SqliteEventLog(orphan)).toThrow(LocalStateRefusedError);
  expect(existsSync(orphan)).toBeFalse();
});
