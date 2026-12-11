import { join } from "node:path";
import { constants as sqliteConstants, Database } from "bun:sqlite";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, rmdirSync, rmSync } from "node:fs";
import { WORKTREE_ATTACH_FENCE } from "./projects/attachment-fence.ts";
import {
  LOCAL_STATE_VERSION, NATIVE_PROFILE_SCHEMA_VERSION, legacyCeiling, legacyRequiredVersion, userVersion,
} from "./state-version.ts";
import { submissionFence } from "./submissions.ts";
import { SUBTASK_REASSIGN_FENCE } from "./subtasks/reassign-fence.ts";
import { RETRY_EXACT_BASE } from "./subtasks/retry-fence.ts";
import { THREAD_FORK_FENCES } from "./thread-fork-fences.ts";
import { VERSION } from "./version.ts";

// Named local fences (protocol §8.8). `user_version` 9 means the `required_feature` table is authoritative: a writer
// opens the store only if it knows every name in it and would open the numbered state that remains. A feature derives
// its name from its own rows (`holds`); the owner of each outer transaction makes the names and the version match those
// rows immediately before commit, so a name always commits with the state it protects.

export interface LocalFence {
  /** The row value. Its meaning is frozen forever; new protected state takes a new name. */
  readonly name: string;
  /** Every table whose rows `holds` reads. Writes to them are refused outside an owned transaction. */
  readonly tables: readonly string[];
  /**
   * Creates (or migrates) every table in `tables`, idempotently. Migration runs it after admission, and the guards on
   * those tables are installed before the event log's constructor returns, so no code can write a registered table
   * before it is guarded. Feature code must not create, rename or drop a registered table itself.
   */
  readonly schema: (db: Database) => void;
  /** An indexed existence query: true while state an older binary would misread exists. Safe when tables are absent. */
  readonly holds: (db: Database) => boolean;
  /** Build switch. When false this build does not know the name, and a store that holds it is refused. */
  readonly enabled?: () => boolean;
  /** Operator text for `bosun local-state show`: what to do so that this name is released. */
  readonly remedy?: string;
}

/** One entry per feature, appended by that feature. Names are never removed (a retired fence keeps `holds`). */
export const LOCAL_FENCES: readonly LocalFence[] = Object.freeze(
  [submissionFence(), RETRY_EXACT_BASE, ...THREAD_FORK_FENCES, WORKTREE_ATTACH_FENCE, SUBTASK_REASSIGN_FENCE]);

export const REQUIRED_FEATURE_SCHEMA = `
CREATE TABLE IF NOT EXISTS required_feature (
  name TEXT PRIMARY KEY CHECK (length(name) BETWEEN 3 AND 48 AND name NOT GLOB '*[^a-z0-9_]*' AND substr(name, 1, 1) BETWEEN 'a' AND 'z'),
  release TEXT NOT NULL,
  since INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
`;

/** A build that tests simulate. Read only under `bun test`; set only by `testing/local-fences.ts`. */
export interface LocalFenceTestBuild {
  readonly fences: readonly LocalFence[];
  /** false simulates a release from before named fences: only the numbered ceiling applies. */
  readonly namedFences?: boolean;
  /** The release this build records as provenance. */
  readonly release?: string;
  /** Runs at each owned commit boundary after the sync, inside the transaction. A throw rolls back. */
  readonly onBoundary?: (db: Database) => void;
}

const TEST_BUILD = Symbol.for("bosund.localFences.testBuild");

function testBuild(): LocalFenceTestBuild | undefined {
  if (process.env.NODE_ENV !== "test") return undefined;
  return (globalThis as Record<symbol, LocalFenceTestBuild | undefined>)[TEST_BUILD];
}

export function activeFences(): readonly LocalFence[] {
  return testBuild()?.fences ?? LOCAL_FENCES;
}

function namedFences(): boolean {
  return testBuild()?.namedFences !== false;
}

/** Whether this build keeps names at all. An empty registry has nothing to keep, so it adds no work to any commit. */
export function fencesActive(): boolean {
  return namedFences() && activeFences().length > 0;
}

/** The newest version this process opens: 9 for a build with named fences, else its numbered ceiling. */
export function maxLocalStateVersion(): number {
  return namedFences() ? LOCAL_STATE_VERSION : legacyCeiling();
}

/** The remedy of a name this code has a fence for, whether or not its switch is on. */
export function fenceRemedy(name: string): string | undefined {
  return activeFences().find(fence => fence.name === name)?.remedy;
}

export function knownFences(): Set<string> {
  return new Set(activeFences().filter(fence => fence.enabled?.() !== false).map(fence => fence.name));
}

function tableExists(db: Database, name: string, schema = "main"): boolean {
  return !!db.query(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(name);
}

export interface PresentFence { name: string; release: string }

/**
 * The table's shape must be the one every version-9 build writes: `name` the primary key, `release` and `since` required.
 * A later column is allowed only if it is nullable or has a default, so that this build's inserts still succeed.
 */
function validateFenceTable(db: Database): void {
  const columns = db.query<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }, []>(
    "PRAGMA main.table_info(required_feature)").all();
  const column = (name: string) => columns.find(c => c.name === name);
  const name = column("name");
  const release = column("release");
  const since = column("since");
  const ok = name?.pk === 1 && name.notnull === 1 && name.type.toUpperCase() === "TEXT" && columns.filter(c => c.pk > 0).length === 1 &&
    release?.type.toUpperCase() === "TEXT" && release.notnull === 1 &&
    since?.type.toUpperCase() === "INTEGER" && since.notnull === 1 &&
    columns.every(c => ["name", "release", "since"].includes(c.name) || c.notnull === 0 || c.dflt_value !== null);
  if (!ok) throw new Error("required_feature has an unexpected shape");
}

/** The names on disk. Throws when the table exists but cannot be read as names, or has an unexpected shape. */
export function presentFences(db: Database): PresentFence[] {
  const entry = db.query<{ type: string }, []>(
    "SELECT type FROM main.sqlite_schema WHERE name = 'required_feature' AND type IN ('table', 'view')").get();
  if (!entry) return [];
  if (entry.type !== "table") throw new Error("required_feature is not a table");
  validateFenceTable(db);
  return db.query<PresentFence, []>("SELECT name, release FROM main.required_feature ORDER BY name").all()
    .map(({ name, release }) => ({ name: String(name), release: String(release) }));
}

/** Names of known fences whose state exists. */
export function heldFences(db: Database): string[] {
  if (!namedFences()) return [];
  const known = knownFences();
  return activeFences()
    .filter(fence => known.has(fence.name) && fence.tables.some(table => tableExists(db, table)) && fence.holds(db))
    .map(fence => fence.name);
}

export function requiredSchemaVersion(db: Database): number {
  return heldFences(db).length ? LOCAL_STATE_VERSION : legacyRequiredVersion(db);
}

function setVersion(db: Database, version: number): void {
  if (userVersion(db) !== version) db.run(`PRAGMA user_version = ${version}`);
}

/**
 * The numbered sync, unchanged for versions 1 to 8: raise or lower `user_version` to at least `floor` and whatever
 * present numbered state requires. While names are set the version stays 9; the names belong to the commit boundary.
 */
export function syncSchemaVersion(db: Database, floor = 1): number {
  if (floor > NATIVE_PROFILE_SCHEMA_VERSION) throw new Error("a local fence is a name, not a floor");
  if (fencesActive() && presentFences(db).length) {
    if (userVersion(db) !== LOCAL_STATE_VERSION) {
      if (!db.inTransaction) throw new Error("local fence: a change into version 9 outside a transaction");
      setVersion(db, LOCAL_STATE_VERSION);
    }
    return LOCAL_STATE_VERSION;
  }
  const version = Math.max(floor, legacyRequiredVersion(db));
  setVersion(db, version);
  return version;
}

/**
 * Make the names and the version match the known fences' state. Runs at every owned commit boundary and in migration
 * after admission. It refuses an unknown name before it deletes anything, and any change, including a move into or
 * out of 9, happens only inside a transaction.
 */
export function syncLocalFences(db: Database): void {
  if (!fencesActive()) return;
  const known = knownFences();
  const present = presentFences(db).map(row => row.name);
  const unknown = present.filter(name => !known.has(name));
  if (unknown.length) throw new Error(`local fence: unknown names ${unknown.join(", ")} cannot be changed by this bosun`);
  const held = heldFences(db);
  const insert = held.filter(name => !present.includes(name));
  const remove = present.filter(name => !held.includes(name));
  const current = userVersion(db);
  const version = held.length ? LOCAL_STATE_VERSION : current === LOCAL_STATE_VERSION ? legacyRequiredVersion(db) : current;
  if ((insert.length || remove.length || version !== current) && !db.inTransaction) {
    throw new Error("local fence: a change of names or of version 9 outside a transaction");
  }
  const release = testBuild()?.release ?? VERSION;
  for (const name of remove) db.query("DELETE FROM main.required_feature WHERE name = ?").run(name);
  // Only newly held names are written: a name that holds keeps its first setter's release.
  for (const name of insert) db.query("INSERT INTO main.required_feature (name, release, since) VALUES (?, ?, ?)").run(name, release, Date.now());
  setVersion(db, version);
  testBuild()?.onBoundary?.(db);
}

// ── commit ownership ──────────────────────────────────────────────────────────────────────────────────────────────

const ownedDepth = new WeakMap<Database, number>();
const guarded = new WeakSet<Database>();

/** Known fences: the ones whose tables this build creates and guards. */
function knownActive(): LocalFence[] {
  if (!namedFences()) return [];
  return activeFences().filter(fence => fence.enabled?.() !== false);
}

/** Create every known fence's tables. Runs inside migration's transaction, after admission. */
export function createFenceTables(db: Database): void {
  for (const fence of knownActive()) fence.schema(db);
}

function guardTables(): string[] {
  return [...new Set(["required_feature", ...knownActive().flatMap(fence => fence.tables)])];
}

const guardName = (table: string, op: string) => `local_fence_guard_${table}_${op.toLowerCase()}`;

/**
 * Create, for this connection, the guards that refuse a write to a known fence's tables (and to `required_feature`)
 * outside an owned transaction: direct transactions and autocommit statements fail at the statement. TEMP objects never
 * change `state.db`. Runs when the event log's constructor finishes, after migration created every registered table, so
 * each table is guarded before anything can write it. A registered table that does not exist then is a bug in its
 * fence's `schema`, and the open fails.
 */
export function installFenceGuards(db: Database): void {
  if (!fencesActive()) return;
  if (db.inTransaction) throw new Error("local fence: guards must be installed outside a transaction");
  db.run("CREATE TEMP TABLE IF NOT EXISTS local_fence_owner (owner INTEGER NOT NULL)");
  for (const table of guardTables()) {
    if (!tableExists(db, table)) throw new Error(`local fence: registered table ${table} was not created by its fence's schema`);
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      db.run(`CREATE TEMP TRIGGER IF NOT EXISTS ${guardName(table, op)} BEFORE ${op} ON main.${table}
        WHEN NOT EXISTS (SELECT 1 FROM temp.local_fence_owner)
        BEGIN SELECT RAISE(ABORT, 'local fence: ${table} changed outside an owned transaction'); END`);
    }
  }
  guarded.add(db);
}

/**
 * Before each owned commit: every guard must still exist and point at its registered table. Dropping, renaming or
 * recreating a registered table removes or retargets its TEMP triggers, and writes in between would be unguarded, so a
 * lost guard fails the transaction rather than being reinstalled.
 */
function verifyFenceGuards(db: Database): void {
  const expected = guardTables().flatMap(table => ["insert", "update", "delete"].map(op => [guardName(table, op), table] as const));
  const present = new Map(db.query<{ name: string; tbl_name: string }, []>(
    "SELECT name, tbl_name FROM temp.sqlite_schema WHERE type = 'trigger'").all()
    .map(row => [row.name, row.tbl_name]));
  const lost = expected.filter(([name, table]) => present.get(name) !== table).map(([name]) => name);
  if (lost.length) throw new Error(`local fence: guards lost (${lost.join(", ")}); a registered table was recreated`);
}

/**
 * Run `fn` in an owned IMMEDIATE transaction. The outermost owner syncs names and version immediately before commit, so
 * a failure rolls back the state, its names and the version together. A nested owner is a savepoint. Called inside a
 * transaction the mechanism does not own, it is a savepoint without ownership, and fence-relevant writes fail.
 */
export function ownedTransaction<T>(db: Database, fn: () => T): T {
  const depth = ownedDepth.get(db) ?? 0;
  if (depth > 0) {
    ownedDepth.set(db, depth + 1);
    try { return db.transaction(fn).immediate(); } finally { ownedDepth.set(db, depth); }
  }
  if (db.inTransaction) return db.transaction(fn).immediate();
  // Guards exist on every event log connection once its constructor returns; migration's own transaction runs before.
  const active = fencesActive() && guarded.has(db);
  if (active) verifyFenceGuards(db);
  ownedDepth.set(db, 1);
  try {
    return db.transaction(() => {
      if (active) db.run("INSERT INTO temp.local_fence_owner VALUES (1)");
      const result = fn();
      if (active) verifyFenceGuards(db);
      syncLocalFences(db);
      if (active) db.run("DELETE FROM temp.local_fence_owner");
      return result;
    }).immediate();
  } finally {
    ownedDepth.delete(db);
  }
}

// ── admission ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type LocalStateRefusal =
  | { kind: "newer_version"; found: number; supported: number }
  | { kind: "unknown_features"; found: number; features: PresentFence[] }
  | { kind: "legacy_state"; found: number; required: number; supported: number }
  | { kind: "inconsistent"; found: number; reason: "version_without_names" | "names_below_version" | "malformed" }
  /** The store could not be read without changing it, so this build did not open it. */
  | { kind: "unreadable"; found: number; detail: string };

/** Whether this build opens the store. The caller provides one read snapshot. Never writes. */
export function checkLocalState(db: Database): LocalStateRefusal | undefined {
  const found = userVersion(db);
  const ceiling = legacyCeiling();
  if (!namedFences()) return found > ceiling ? { kind: "newer_version", found, supported: ceiling } : undefined;
  if (found > LOCAL_STATE_VERSION) return { kind: "newer_version", found, supported: LOCAL_STATE_VERSION };
  let rows: PresentFence[];
  try { rows = presentFences(db); } catch { return { kind: "inconsistent", found, reason: "malformed" }; }
  if (found < LOCAL_STATE_VERSION && !rows.length) {
    return found > ceiling ? { kind: "newer_version", found, supported: ceiling } : undefined;
  }
  const known = knownFences();
  const unknown = rows.filter(row => !known.has(row.name));
  if (unknown.length) return { kind: "unknown_features", found, features: unknown };
  if (found < LOCAL_STATE_VERSION) return { kind: "inconsistent", found, reason: "names_below_version" };
  if (!rows.length) return { kind: "inconsistent", found, reason: "version_without_names" };
  const required = legacyRequiredVersion(db);
  if (required > ceiling) return { kind: "legacy_state", found, required, supported: ceiling };
  return undefined;
}

const REPAIR = "Run 'bosun local-state repair' with a bosun build that knows every listed name.";
const WRITER = "Run the bosun build that wrote it, or restore the data directory from a backup.";

export function refusalMessage(refusal: LocalStateRefusal): string {
  const unchanged = "Nothing was changed.";
  switch (refusal.kind) {
    case "newer_version":
      return `state.db schema ${refusal.found} is newer than this bosun (${refusal.supported}). ${unchanged}`;
    case "unknown_features":
      return [
        `state.db needs local state that this bosun (${VERSION}) does not know:`,
        ...refusal.features.map(({ name, release }) => `  ${name} (set by bosun ${release})`),
        "The release shown is the one that set each name. Run a bosun build that knows these names, with the same " +
          `features enabled, and let it finish that work. ${unchanged}`,
      ].join("\n");
    case "legacy_state":
      return `state.db is at version ${refusal.found} and holds numbered state that needs version ${refusal.required}; ` +
        `this bosun opens numbered state up to ${refusal.supported}. ${unchanged}`;
    case "inconsistent":
      switch (refusal.reason) {
        case "version_without_names":
          return `state.db is at version ${refusal.found} but lists no local state names, so no build can tell what it holds. Restore the data directory from a verified backup. ${unchanged}`;
        case "names_below_version":
          return `state.db lists local state names at version ${refusal.found}, below 9, so it is inconsistent. ${REPAIR} ${unchanged}`;
        case "malformed":
          return `state.db has a required_feature table this bosun cannot read. ${WRITER} ${unchanged}`;
      }
    case "unreadable":
      return `state.db could not be checked without changing it (${refusal.detail}), so this bosun did not open it. ` +
        `Stop the service and try 'bosun local-state recover --into <new directory>', or restore a verified backup. ${unchanged}`;
  }
}

export class LocalStateRefusedError extends Error {
  constructor(readonly refusal: LocalStateRefusal) {
    super(refusalMessage(refusal));
    this.name = "LocalStateRefusedError";
  }
}

/** The structured fields a takeover or staging reply carries for a refusal; numbered refusals add none. */
export function refusalFields(refusal: LocalStateRefusal): {
  unknownFeatures?: PresentFence[]; requiredSchemaVersion?: number; inconsistent?: string;
} {
  if (refusal.kind === "unknown_features") return { unknownFeatures: refusal.features };
  if (refusal.kind === "legacy_state") return { requiredSchemaVersion: refusal.required };
  if (refusal.kind === "inconsistent") return { inconsistent: refusal.reason };
  if (refusal.kind === "unreadable") return { inconsistent: "unreadable" };
  return {};
}

/** The supported version a reply reports for a refusal described by `refusalFields`. */
export function supportedSchemaVersion(found: number, fields: ReturnType<typeof refusalFields>): number {
  if (fields.requiredSchemaVersion !== undefined) return legacyCeiling();
  if (!namedFences()) return legacyCeiling();
  return found >= LOCAL_STATE_VERSION || fields.unknownFeatures || fields.inconsistent ? LOCAL_STATE_VERSION : legacyCeiling();
}

export interface LocalStateInspection { found: number; names: PresentFence[]; refusal?: LocalStateRefusal }

/** A store that does not exist yet, or an empty file: initialization has nothing to protect. */
export function freshStore(path: string): boolean {
  if (path === ":memory:") return true;
  const st = lstatSync(path, { throwIfNoEntry: false });
  return (!st || (st.isFile() && st.size === 0)) && !existsSync(`${path}-wal`) && !existsSync(`${path}-journal`);
}

const SIDECARS = ["-wal", "-journal", "-shm"] as const;

function fileStamp(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`not a regular file: ${path}`);
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Read the admission and identity queries through the same checked snapshot. */
export function withLocalStateInspection<T>(path: string, read: (db: Database) => T): T {
  const before = fileStamp(path);
  if (!before) throw new Error("state.db disappeared");
  const wal = existsSync(path + "-wal");
  const shm = existsSync(path + "-shm");
  const journal = existsSync(path + "-journal");
  if (wal && !shm) throw new Error("a -wal file without its -shm file");
  const immutable = !wal && !journal && !shm;
  // Pass SQLITE_OPEN_URI explicitly so `file:...?immutable=1` works on Linux builds compiled without SQLITE_USE_URI.
  const db = immutable
    ? new Database(
        `file:${path.split("/").map(encodeURIComponent).join("/")}?immutable=1`,
        sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
      )
    : new Database(path, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("BEGIN");
    const result = read(db);
    // Immutable readers take no locks. Discard the result if a writer changed the main file or left sidecars.
    if (immutable && (SIDECARS.some(suffix => existsSync(path + suffix)) || fileStamp(path) !== before)) {
      throw new Error("state.db changed during inspection; retry when the store is idle");
    }
    return result;
  } finally {
    db.close();
  }
}

/**
 * Read the version, the names and the numbered rows in one snapshot, without changing any file. Undefined for a fresh
 * store. A store that cannot be read that way is refused as `unreadable`.
 */
export function inspectLocalStateFile(path: string): LocalStateInspection | undefined {
  try {
    if (freshStore(path)) return undefined;
    return withLocalStateInspection(path, inspectSnapshot);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { found: 0, names: [], refusal: { kind: "unreadable", found: 0, detail } };
  }
}

/** One read snapshot on an open connection, without writing. */
export function inspectSnapshot(db: Database): LocalStateInspection {
  const owns = !db.inTransaction;
  if (owns) db.run("BEGIN");
  try {
    const refusal = checkLocalState(db);
    let names: PresentFence[] = [];
    try { names = presentFences(db); } catch { /* reported as malformed */ }
    return { found: userVersion(db), names, ...(refusal && { refusal }) };
  } finally {
    if (owns) db.run("COMMIT");
  }
}

/**
 * Check an existing store before the event log opens it for writing. A refusal throws, and so does a store that cannot be
 * inspected without changing it: the open fails closed.
 */
export function precheckLocalState(path: string): void {
  const refusal = inspectLocalStateFile(path)?.refusal;
  if (refusal) throw new LocalStateRefusedError(refusal);
}

/**
 * Repair a store that lists names below version 9, with a build that knows every name: drop each name whose state this
 * build can show is gone, and raise the store to 9 if any name still holds. It never lowers a store out of version 9 and
 * never drops a name it cannot account for: a version-9 store without names, an unknown name, a malformed table and every
 * other refusal stay refused unchanged. The caller holds the operator and daemon slots.
 */
export function repairLocalState(path: string): { repaired: boolean; version: number; names: string[] } {
  const before = inspectLocalStateFile(path);
  if (!before) throw new Error("no local state to repair");
  if (before.refusal && !(before.refusal.kind === "inconsistent" && before.refusal.reason === "names_below_version")) {
    throw new LocalStateRefusedError(before.refusal);
  }
  if (!before.refusal) return { repaired: false, version: before.found, names: before.names.map(row => row.name) };
  const db = new Database(path, { strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return db.transaction(() => {
      const refusal = checkLocalState(db);
      if (!refusal) return { repaired: false, version: userVersion(db), names: presentFences(db).map(row => row.name) };
      if (refusal.kind !== "inconsistent" || refusal.reason !== "names_below_version") throw new LocalStateRefusedError(refusal);
      // Every present name is known here: an unknown one is refused first. Each is dropped only if its predicate is false.
      const held = heldFences(db);
      const existing = presentFences(db).map(row => row.name);
      for (const name of existing) {
        if (!held.includes(name)) db.query("DELETE FROM main.required_feature WHERE name = ?").run(name);
      }
      const release = testBuild()?.release ?? VERSION;
      for (const name of held) {
        if (existing.includes(name)) continue;
        db.query("INSERT INTO main.required_feature (name, release, since) VALUES (?, ?, ?)").run(name, release, Date.now());
      }
      setVersion(db, held.length ? LOCAL_STATE_VERSION : Math.max(userVersion(db), legacyRequiredVersion(db)));
      const after = checkLocalState(db);
      if (after) throw new LocalStateRefusedError(after);
      const persisted = presentFences(db).map(row => row.name);
      if (persisted.length !== held.length || persisted.some(name => !held.includes(name))) {
        throw new Error("repair could not persist the required local state names");
      }
      return { repaired: true, version: userVersion(db), names: persisted };
    }).immediate();
  } finally {
    db.close();
  }
}

/** Recover a stopped store in a private directory. SQLite rebuilds its transient WAL index. */
export function recoverLocalState(path: string, into: string): LocalStateInspection {
  const files = ["", ...SIDECARS];
  const before = files.map(suffix => fileStamp(path + suffix));
  if (!before[0] || freshStore(path)) throw new Error("no local state to recover");
  mkdirSync(into, { mode: 0o700 });
  const copy = join(into, "state.db");
  try {
    for (const [index, suffix] of files.entries()) {
      if (before[index] && suffix !== "-shm") {
        copyFileSync(path + suffix, copy + suffix, constants.COPYFILE_EXCL);
        chmodSync(copy + suffix, 0o600);
      }
    }
    if (files.some((suffix, index) => before[index] !== fileStamp(path + suffix))) {
      throw new Error("state.db changed during recovery; stop the service and retry");
    }
    const db = new Database(copy, { readwrite: true });
    try {
      const integrity = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
      if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
        throw new Error("recovered state.db failed SQLite integrity_check");
      }
      const result = inspectSnapshot(db);
      if (result.refusal) throw new LocalStateRefusedError(result.refusal);
      const checkpoint = db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (checkpoint?.busy !== 0) throw new Error("could not checkpoint the recovered state.db");
      return result;
    } finally { db.close(); }
  } catch (error) {
    for (const suffix of files) rmSync(copy + suffix, { force: true });
    rmdirSync(into);
    throw error;
  }
}
