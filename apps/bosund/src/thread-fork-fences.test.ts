// The two fork fences (protocol §8.8). Release points are exercised against the daemon in thread-fork-downgrade.test.ts.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_STATE_VERSION, SqliteEventLog } from "./eventlog.ts";
import { LocalStateRefusedError, presentFences } from "./local-fences.ts";
import { DaemonStore, type ForkSeedRow } from "./store.ts";
import { THREAD_FORK_FENCES } from "./thread-fork-fences.ts";
import { setThreadForkEnabled, THREAD_FORK_ENABLED } from "./thread-fork-switch.ts";
import { purgeThreadLocal } from "./thread-deletion-local.ts";
import type { IdentityProvider } from "./identity.ts";
import { SubtaskJournal } from "./subtasks/journal.ts";
import { T3PublicationQueue } from "./t3/publication.ts";
import { TaskRefGrants } from "./refs/task-grants.ts";
import { asBuild, preMechanismBuild, type TestBuild } from "./testing/local-fences.ts";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-fork-fences-"));
  path = join(dir, "state.db");
  setThreadForkEnabled(true);
});
afterEach(() => {
  setThreadForkEnabled(THREAD_FORK_ENABLED);
  rmSync(dir, { recursive: true, force: true });
});

const open = () => new DaemonStore(new SqliteEventLog(path));
const committed = () => {
  const db = new Database(path, { readonly: true });
  try {
    return {
      version: db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version,
      names: presentFences(db).map(row => row.name),
    };
  } finally { db.close(); }
};
const seed: ForkSeedRow = { sealed: "sealed", state: "pending", attempt: null, item: null, run: null, session: null, combined: false };
const held = {
  thread_fork_prepared: { set: (store: DaemonStore) => store.setForkPrepare("thr_fork", true), clear: (store: DaemonStore) => store.setForkPrepare("thr_fork", false) },
  thread_fork_seed: { set: (store: DaemonStore) => store.setForkSeed("thr_fork", seed), clear: (store: DaemonStore) => store.setForkSeed("thr_fork", null) },
} as const;
/** A fork-capable release with the switch off, and a release from before named fences. */
const WITHOUT: [string, TestBuild][] = [["a build without the names", { fences: [], release: "1.0.0" }], ["a build before named fences", preMechanismBuild()]];

function reopenRefused(build: TestBuild): string {
  const before = committed();
  let message = "";
  expect(() => asBuild(build, () => {
    try { open().close(); } catch (error) { message = (error as Error).message; throw error; }
  })).toThrow(LocalStateRefusedError);
  expect(committed()).toEqual(before);
  return message;
}

for (const name of ["thread_fork_prepared", "thread_fork_seed"] as const) {
  test(`${name}: set refuses older builds, survives a restart, and releases to a numbered level`, () => {
    let store = open();
    const numbered = committed().version;
    store.durable(() => held[name].set(store));
    store.close();
    expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: [name] });
    for (const [, build] of WITHOUT) reopenRefused(build);
    store = open();
    expect(committed()).toEqual({ version: LOCAL_STATE_VERSION, names: [name] });
    store.durable(() => held[name].clear(store));
    store.close();
    expect(committed()).toEqual({ version: numbered, names: [] });
    for (const [, build] of WITHOUT) asBuild(build, () => open().close());
  });
}

test("both names are reported together, and show prints their remedies", () => {
  const store = open();
  store.durable(() => { held.thread_fork_prepared.set(store); held.thread_fork_seed.set(store); });
  store.close();
  const message = reopenRefused({ fences: [], release: "1.0.0" });
  expect(message).toContain("thread_fork_prepared");
  expect(message).toContain("thread_fork_seed");
  const shown = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "local-state", "show"],
    { env: { ...process.env, BOSUN_HOME: dir } }).stdout.toString();
  for (const fence of THREAD_FORK_FENCES) expect(shown).toContain(`${fence.name} (set by bosun `);
  for (const fence of THREAD_FORK_FENCES) expect(shown).toContain(`    ${fence.remedy}\n`);
});

test("with the switch off the build creates no fork table, knows no name and refuses a held store", () => {
  let store = open();
  store.durable(() => held.thread_fork_seed.set(store));
  store.close();
  setThreadForkEnabled(false);
  expect(() => open()).toThrow("thread_fork_seed");
  // The whole store: a sidecar left without its database is not a new store.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
  store = open();
  expect(store.log.db.query("SELECT name FROM sqlite_schema WHERE name IN ('thread_fork_seed', 'thread_fork_prepare')").all()).toEqual([]);
  expect(store.forkSeed("thr_fork")).toBeNull();
  store.close();
});

test("fork rows cannot be written outside an owned transaction", () => {
  const store = open();
  expect(() => store.setForkSeed("thr_fork", seed)).toThrow("changed outside an owned transaction");
  expect(() => store.setForkPrepare("thr_fork", true)).toThrow("changed outside an owned transaction");
  store.close();
});

test("permanent deletion of a fork releases its name and drops its intent", () => {
  const store = open();
  new SubtaskJournal(store.log.db);
  new T3PublicationQueue(store.log.db);
  new TaskRefGrants(store);
  store.atomic(() => {
    store.createThread({ thread: "thr_fork", runtime: "claude", project: "prj", cwd: dir, model: null, mode: "approval_required" }, 1);
    store.saveForkIntent("thr_fork", "sealed intent");
    held.thread_fork_seed.set(store);
  });
  expect(committed().names).toEqual(["thread_fork_seed"]);
  purgeThreadLocal(store, { forgetThreadKeys() {} } as unknown as IdentityProvider, "thr_fork", undefined, () => {});
  expect(committed().names).toEqual([]);
  expect(store.forkSeed("thr_fork")).toBeNull();
  expect(store.forkIntent("thr_fork")).toBeUndefined();
  store.close();
});

test("an intent whose thread an older release deleted is pruned at open", () => {
  let store = open();
  store.atomic(() => {
    store.createThread({ thread: "thr_kept", runtime: "claude", project: "prj", cwd: dir, model: null, mode: "approval_required" }, 1);
    store.saveForkIntent("thr_kept", "kept");
    store.log.db.query("INSERT INTO thread_prepare VALUES ('thr_prepared', '{\"thread\":\"thr_prepared\"}')").run();
    store.saveForkIntent("thr_prepared", "prepared");
    store.saveForkIntent("thr_gone", "gone");
  });
  store.close();
  store = open();
  expect(["thr_kept", "thr_prepared", "thr_gone"].map(thread => store.forkIntent(thread))).toEqual(["kept", "prepared", undefined]);
  store.close();
});
