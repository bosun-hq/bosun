// Test-only builds for named local fences (protocol §8.8). Production code must not import this module; a repository
// test enforces it, and local-fences.ts reads the build only under `bun test`.
import type { Database } from "bun:sqlite";
import { SqliteEventLog } from "../eventlog.ts";
import type { LocalFence, LocalFenceTestBuild } from "../local-fences.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../profile-enforcement.ts";
import { DaemonStore } from "../store.ts";
import { SubtaskJournal } from "../subtasks/journal.ts";

const KEY = Symbol.for("bosund.localFences.testBuild");

export interface TestBuild extends LocalFenceTestBuild {
  /** The profile switch of the simulated build; restored afterwards. */
  readonly profiles?: boolean;
}

export function setTestBuild(build: TestBuild | undefined): void {
  (globalThis as Record<symbol, unknown>)[KEY] = build;
  setProfileEnforcement(build?.profiles ?? NATIVE_PROFILE_ENFORCEMENT);
}

/** Run `fn` as `build`, then return to the production registry. */
export function asBuild<T>(build: TestBuild, fn: () => T): T {
  const previous = (globalThis as Record<symbol, TestBuild | undefined>)[KEY];
  setTestBuild(build);
  try { return fn(); } finally { setTestBuild(previous); }
}

/** A fence that holds while `table` (one TEXT key column) has a row. */
export function tableFence(name: string, table: string, enabled?: () => boolean): LocalFence {
  return {
    name, tables: [table],
    holds: (db: Database) => !!db.query(`SELECT 1 FROM ${table} LIMIT 1`).get(),
    ...(enabled && { enabled }),
  };
}

export function fenceTable(db: Database, table: string): void {
  db.run(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY) STRICT, WITHOUT ROWID`);
}

/** A release from before named fences, with the numbered ceiling of its profile switch (8 on, 7 off). */
export function preMechanismBuild(profiles = true): TestBuild {
  return { fences: [], namedFences: false, profiles };
}

/**
 * The release-point rule (R10): open the store as `build` and run the affected recovery or cleanup operation on it.
 * The store is opened the way the daemon opens it (event log, store, subtask journal), so startup pruning and the
 * open-time check both run. Throws when the build refuses the store.
 */
export function downgradeReopen<T>(path: string, build: TestBuild, operation: (store: DaemonStore, journal: SubtaskJournal) => T): T {
  return asBuild(build, () => {
    const store = new DaemonStore(new SqliteEventLog(path));
    try {
      return operation(store, new SubtaskJournal(store.log.db));
    } finally {
      store.close();
    }
  });
}
