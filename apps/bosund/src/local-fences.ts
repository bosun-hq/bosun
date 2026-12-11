import { Database } from "bun:sqlite";
import { existsSync, lstatSync } from "node:fs";
import {
  LOCAL_STATE_VERSION, NATIVE_PROFILE_SCHEMA_VERSION, legacyCeiling, legacyRequiredVersion, userVersion,
} from "./state-version.ts";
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
  /** An indexed existence query: true while state an older binary would misread exists. Safe when tables are absent. */
  readonly holds: (db: Database) => boolean;
  /** Build switch. When false this build does not know the name, and a store that holds it is refused. */
  readonly enabled?: () => boolean;
}

/** One entry per feature, appended by that feature. Names are never removed (a retired fence keeps `holds`). */
export const LOCAL_FENCES: readonly LocalFence[] = Object.freeze([]);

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
function fencesActive(): boolean {
  return namedFences() && activeFences().length > 0;
}

/** The newest version this process opens: 9 for a build with named fences, else its numbered ceiling. */
export function maxLocalStateVersion(): number {
  return namedFences() ? LOCAL_STATE_VERSION : legacyCeiling();
}

export function knownFences(): Set<string> {
  return new Set(activeFences().filter(fence => fence.enabled?.() !== false).map(fence => fence.name));
}

function tableExists(db: Database, name: string, schema = "main"): boolean {
  return !!db.query(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(name);
}

export interface PresentFence { name: string; release: string }

/** The names on disk. Throws when the table exists but cannot be read as names. */
export function presentFences(db: Database): PresentFence[] {
  if (!tableExists(db, "required_feature")) return [];
  return db.query<PresentFence, []>("SELECT name, release FROM required_feature ORDER BY name").all()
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
  for (const name of remove) db.query("DELETE FROM required_feature WHERE name = ?").run(name);
  // Only newly held names are written: a name that holds keeps its first setter's release.
  for (const name of insert) db.query("INSERT INTO required_feature (name, release, since) VALUES (?, ?, ?)").run(name, release, Date.now());
  setVersion(db, version);
  testBuild()?.onBoundary?.(db);
}

// ── commit ownership ──────────────────────────────────────────────────────────────────────────────────────────────

const ownedDepth = new WeakMap<Database, number>();
const guarded = new WeakMap<Database, Set<string>>();

/**
 * Create, for this connection, the guards that refuse a write to a fence's tables (and to `required_feature`) outside
 * an owned transaction: direct transactions and autocommit statements fail at the statement. TEMP objects never change
 * `state.db`. Idempotent; tables created later are guarded on the next call.
 */
export function installFenceGuards(db: Database): void {
  if (!fencesActive() || db.inTransaction) return;
  let done = guarded.get(db);
  if (!done) {
    db.run("CREATE TEMP TABLE IF NOT EXISTS local_fence_owner (owner INTEGER NOT NULL)");
    guarded.set(db, done = new Set());
  }
  const tables = new Set(["required_feature", ...activeFences().flatMap(fence => fence.tables)]);
  for (const table of tables) {
    if (done.has(table) || !tableExists(db, table)) continue;
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      db.run(`CREATE TEMP TRIGGER IF NOT EXISTS local_fence_guard_${table}_${op.toLowerCase()} BEFORE ${op} ON main.${table}
        WHEN NOT EXISTS (SELECT 1 FROM temp.local_fence_owner)
        BEGIN SELECT RAISE(ABORT, 'local fence: ${table} changed outside an owned transaction'); END`);
    }
    done.add(table);
  }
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
  const active = fencesActive();
  if (active) installFenceGuards(db);
  ownedDepth.set(db, 1);
  try {
    return db.transaction(() => {
      if (active) db.run("INSERT INTO temp.local_fence_owner VALUES (1)");
      const result = fn();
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
  | { kind: "inconsistent"; found: number; reason: "version_without_names" | "names_below_version" | "malformed" };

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

const REPAIR = "Run 'bosun local-state repair' with the newest bosun release that has used this data directory.";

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
          return `state.db is at version ${refusal.found} but lists no local state names, so this bosun cannot tell what it holds. ${REPAIR} ${unchanged}`;
        case "names_below_version":
          return `state.db lists local state names at version ${refusal.found}, below 9, so it is inconsistent. ${REPAIR} ${unchanged}`;
        case "malformed":
          return `state.db has a required_feature table this bosun cannot read. Run the bosun release that wrote it, or restore the data directory from a backup. ${unchanged}`;
      }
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
  return {};
}

/** The supported version a reply reports for a refusal described by `refusalFields`. */
export function supportedSchemaVersion(found: number, fields: ReturnType<typeof refusalFields>): number {
  if (fields.requiredSchemaVersion !== undefined) return legacyCeiling();
  if (!namedFences()) return legacyCeiling();
  return found >= LOCAL_STATE_VERSION || fields.unknownFeatures || fields.inconsistent ? LOCAL_STATE_VERSION : legacyCeiling();
}

export interface LocalStateInspection { found: number; names: PresentFence[]; refusal?: LocalStateRefusal }

/** Read the version, the names and the numbered rows in one snapshot, read-only. Undefined for an absent store. */
export function inspectLocalStateFile(path: string): LocalStateInspection | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st?.isFile() || (st.size === 0 && !existsSync(`${path}-wal`))) return undefined;
  const db = new Database(path, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return inspectSnapshot(db);
  } finally {
    db.close();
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
 * Check an existing store read-only before any persistent pragma. A refusal throws and changes nothing. A store that a
 * read-only connection cannot read is left to the check that `migrate()` repeats under the write lock.
 */
export function precheckLocalState(path: string): void {
  let inspection: LocalStateInspection | undefined;
  try { inspection = inspectLocalStateFile(path); } catch { return; }
  if (inspection?.refusal) throw new LocalStateRefusedError(inspection.refusal);
}

/**
 * Repair an inconsistent store with this build: derive the names from this build's own fences, write exactly those
 * names and the version they need. Only the two repairable states are accepted; an unknown name, a malformed table or a
 * numbered refusal is refused unchanged. The caller holds the operator and daemon slots.
 */
export function repairLocalState(path: string): { repaired: boolean; version: number; names: string[] } {
  const db = new Database(path, { strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return db.transaction(() => {
      const refusal = checkLocalState(db);
      if (!refusal) return { repaired: false, version: userVersion(db), names: presentFences(db).map(row => row.name) };
      if (refusal.kind !== "inconsistent" || refusal.reason === "malformed") throw new LocalStateRefusedError(refusal);
      db.run(REQUIRED_FEATURE_SCHEMA);
      const held = heldFences(db);
      const present = presentFences(db).map(row => row.name);
      for (const name of present) if (!held.includes(name)) db.query("DELETE FROM required_feature WHERE name = ?").run(name);
      for (const name of held) {
        if (!present.includes(name)) {
          db.query("INSERT INTO required_feature (name, release, since) VALUES (?, ?, ?)").run(name, testBuild()?.release ?? VERSION, Date.now());
        }
      }
      setVersion(db, held.length ? LOCAL_STATE_VERSION : legacyRequiredVersion(db));
      const after = checkLocalState(db);
      if (after) throw new LocalStateRefusedError(after);
      return { repaired: true, version: userVersion(db), names: held };
    }).immediate();
  } finally {
    db.close();
  }
}
