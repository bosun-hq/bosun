import { Database } from "bun:sqlite";
// node:fs because Bun has no native mkdtemp/rm -r/chmod; node:os for tmpdir, node:path for join.
import { chmodSync, existsSync, mkdtempSync, openSync, readSync, rmSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** T3 schema versions (`effect_sql_migrations.migration_id`) whose projection columns the importer was verified against. */
export const VERIFIED_SCHEMAS: ReadonlySet<number> = new Set([102]);

export interface SchemaVersion {
  id: number;
  name: string;
}

export class UnverifiedSchemaError extends Error {
  constructor(readonly schema: SchemaVersion) {
    super(
      `T3 schema ${schema.id} (${schema.name}) is not verified; verified: ${[...VERIFIED_SCHEMAS].join(", ")}. Re-run with --unverified to try anyway.`,
    );
    this.name = "UnverifiedSchemaError";
  }
}

export interface T3Snapshot {
  db: Database;
  schema: SchemaVersion;
  /** Wall-clock time for local bookkeeping. Capture ordering is assigned by ImportState. */
  takenAt: number;
  close(): void;
}

/** Preflight the live schema before creating any destination state. */
export function readT3SourceSchema(source: string): SchemaVersion {
  if (!existsSync(source)) throw new Error("T3 database not found");
  const db = new Database(source, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return readSchemaVersion(db);
  } finally {
    db.close();
  }
}

/**
 * Take a consistent, private copy of T3's live database and open the copy read-only (plan §7.10).
 *
 * - The source is opened `readonly`: T3's database content is never modified, and the main file and
 *   the `-wal` file stay byte-identical. The connection still sees the WAL, so the copy includes
 *   committed-but-uncheckpointed transactions. Like any SQLite reader in WAL mode it takes a read
 *   lock through the shared-memory index, so the `-shm` file's bytes (reader marks, not data) can
 *   change; SQLite rebuilds that file from the WAL whenever needed. Reading without touching `-shm`
 *   would need copying the files outside SQLite, which is not a consistent snapshot while T3 writes.
 * - `VACUUM INTO` writes the copy inside one read transaction: it is a consistent snapshot even while
 *   T3 keeps writing (the same guarantee as the backup API, which bun:sqlite does not expose).
 * - The copy goes to a fresh 0700 temp directory and is deleted on `close()`.
 * - If the copy still says WAL in its header (file format bytes 18/19 = 2), they are reset to 1
 *   (rollback journal) so the read-only copy opens without a -wal/-shm pair (BOS-014's header trick).
 */
export function openT3Snapshot(source: string, options: { tmpRoot?: string } = {}): T3Snapshot {
  if (!existsSync(source)) throw new Error("T3 database not found");
  const dir = mkdtempSync(join(options.tmpRoot ?? tmpdir(), "bosun-t3-"));
  chmodSync(dir, 0o700);
  const copy = join(dir, "statev2.snapshot.sqlite");
  const takenAt = Date.now();
  try {
    const live = new Database(source, { readonly: true });
    try {
      live.run("PRAGMA busy_timeout = 5000");
      live.query("VACUUM INTO ?").run(copy);
    } finally {
      live.close();
    }
    chmodSync(copy, 0o600);
    clearWalHeader(copy);
    const db = new Database(copy, { readonly: true });
    let schema: SchemaVersion;
    try {
      schema = readSchemaVersion(db);
    } catch (error) {
      db.close();
      throw error;
    }
    return {
      db,
      schema,
      takenAt,
      close() {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function clearWalHeader(path: string): void {
  const fd = openSync(path, "r+");
  try {
    const header = new Uint8Array(20);
    readSync(fd, header, 0, 20, 0);
    if (header[18] === 2 || header[19] === 2) writeSync(fd, new Uint8Array([1, 1]), 0, 2, 18);
  } finally {
    closeSync(fd);
  }
}

export function readSchemaVersion(db: Database): SchemaVersion {
  const row = db
    .query<{ id: number; name: string }, []>(
      "SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id DESC LIMIT 1",
    )
    .get();
  if (!row) throw new Error("not a T3 database (no effect_sql_migrations)");
  return { id: row.id, name: row.name };
}

/** Throws UnverifiedSchemaError unless the version is verified or the caller opted in. */
export function checkSchema(schema: SchemaVersion, allowUnverified: boolean): void {
  if (!VERIFIED_SCHEMAS.has(schema.id) && !allowUnverified) throw new UnverifiedSchemaError(schema);
}
