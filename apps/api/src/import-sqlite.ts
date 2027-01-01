import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createPostgres, migratePostgres, parsePostgresPoolMax, parsePostgresPoolMode } from "./postgres.ts";
import { abandonedOwner, requireStoppedApi } from "./serving.ts";
import { STORE_FORMAT } from "./store.ts";
import { restoredDeletionRows, restoredPurgeObjects, sqlitePurgeCharges } from "./thread-deletion-restore.ts";
import { envSetting, readSecretSetting } from "./config-env.ts";

// Parents precede foreign keys. This list also prevents importing arbitrary SQLite data.
const tables = [
  "user", "account", "session", "verification", "passkey", "relay_admin", "relay_invites", "relay_auth_policy",
  "relay_accounts", "relay_join_announcements", "account_key_vaults", "relay_presence", "pair_burns",
  "records", "heads", "mailbox", "meta", "meta_stream", "devlist", "recovery_rotation_aborts", "discovery", "grants",
  "key_commits", "account_settings", "account_settings_heads", "relay_blobs", "meta_checkpoints", "meta_checkpoint_pins",
  "meta_blob_reservations", "meta_blob_credits", "meta_blob_holds", "meta_usage",
  "thread_deletion_journal", "thread_purge_objects", "thread_purge_charges",
  "push_registrations", "push_token_owners", "push_wake_dedupe", "cloud_machines",
] as const;
const required = [
  "relay_accounts", "relay_presence", "pair_burns", "records", "heads", "mailbox", "meta",
  "meta_stream", "devlist", "discovery", "grants", "key_commits", "meta_checkpoints",
  "meta_checkpoint_pins", "meta_blob_reservations", "meta_blob_credits", "meta_blob_holds", "meta_usage", "thread_deletion_journal", "thread_purge_objects",
];
const sequences = ["mailbox", "meta", "grants"];
const admissionTriggers: Record<string, readonly string[]> = {
  user: ["relay_user_registration", "relay_first_admin"],
  session: ["relay_disabled_session"],
};
const ident = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const relation = (table: string) => `public.${ident(table)}`;

class ImportError extends Error {}
type SourceTable = { name: string; columns: string[]; count: number; sequence: bigint | undefined };

function sourceSnapshot(db: Database, latest?: Database) {
  const names = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).all().map(row => row.name);
  if (!names.includes("store_meta") ||
      db.query<{ value: string }, []>("SELECT value FROM store_meta WHERE key = 'format'").get()?.value !== String(STORE_FORMAT)) {
    throw new ImportError("Source must use the current relay SQLite format. Upgrade a working copy with the SQLite relay first.");
  }
  if (required.some(name => !names.includes(name)) || names.some(name =>
    name !== "store_meta" && !(tables as readonly string[]).includes(name))) {
    throw new ImportError("Source relay tables do not match the supported SQLite schema.");
  }
  if (names.includes("user") && db.query('SELECT 1 FROM "user" LIMIT 1').get() && (
    !names.includes("relay_admin") ||
    !db.query('SELECT 1 FROM relay_admin a JOIN "user" u ON u.id = a.userId WHERE a.singleton = 1').get()
  )) {
    throw new ImportError("Source has auth users but no valid admin. Repair the source SQLite relay before importing.");
  }
  const hash = new Bun.CryptoHasher("sha256");
  const sources: SourceTable[] = [];
  for (const name of tables) {
    if (!names.includes(name) && !(name === "thread_purge_charges" && latest)) continue;
    // The migration gives every legacy row an implicit generation of zero. Preserve the
    // pre-migration snapshot fingerprint and rely on the destination defaults for those rows.
    const legacyRecovery = (name === "devlist" || name === "grants") && !db.query(
      `SELECT 1 FROM ${ident(name)} WHERE recovery_generation > 0 LIMIT 1`,
    ).get();
    // Reset local purge progress so older restored ciphertext and keys are reconciled before startup.
    const columns = name === "thread_purge_charges" ? ["account", "thread", "reservation", "checkpoint_frame", "bytes"]
      : db.query<{ name: string }, []>(`PRAGMA table_info(${ident(name)})`).all()
        .map(row => row.name).filter(column => !(name === "thread_deletion_journal" && column === "purge_phase") &&
          !(legacyRecovery && column === "recovery_generation"));
    const sequence = sequences.includes(name)
      ? db.query<{ seq: bigint }, [string]>("SELECT seq FROM sqlite_sequence WHERE name = ?").get(name)?.seq ?? 0n
      : undefined;
    const header = JSON.stringify([name, columns, sequence?.toString()]) + "\n";
    if (name !== "thread_purge_charges") hash.update(header);
    let count = 0;
    for (const row of sourceRows(db, name, columns, latest)) {
      if (name === "thread_purge_charges" && count === 0) hash.update(header);
      hash.update(JSON.stringify(row, (_key, value: unknown) => {
        if (typeof value === "bigint") return { integer: value.toString() };
        if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString("base64") };
        return value;
      }) + "\n");
      count++;
    }
    if (name === "thread_purge_charges" && count === 0) continue;
    sources.push({ name, columns, count, sequence });
  }
  return { sources, fingerprint: hash.digest("hex") };
}

function* sourceRows(db: Database, name: string, columns: readonly string[], latest?: Database): Iterable<Record<string, SQLQueryBindings>> {
  if (name === "thread_deletion_journal") {
    try {
      for (const row of restoredDeletionRows(db, latest)) yield { ...row };
    } catch {
      throw new ImportError("Deletion journal could not be reconciled with the SQLite snapshot.");
    }
    return;
  }
  if (name === "thread_purge_objects") {
    try {
      yield* restoredPurgeObjects(db, latest);
    } catch {
      throw new ImportError("Thread purge work could not be reconciled with the SQLite snapshot.");
    }
    return;
  }
  if (name === "thread_purge_charges" && latest) {
    try {
      for (const row of sqlitePurgeCharges(latest)) yield { ...row };
    } catch {
      throw new ImportError("Thread purge quota could not be reconciled with the SQLite snapshot.");
    }
    return;
  }
  using stmt = db.prepare<Record<string, SQLQueryBindings>, []>(
    `SELECT ${columns.map(ident).join(", ")} FROM ${ident(name)} ORDER BY rowid`,
  );
  yield* stmt.iterate();
}

function convert(value: SQLQueryBindings, type: string) {
  if (value === null) return null;
  if (type === "boolean") {
    if (value === 0n || value === 0) return false;
    if (value === 1n || value === 1) return true;
    throw new ImportError("Source contains an invalid boolean.");
  }
  if (type === "timestamp with time zone" || type === "timestamp without time zone") {
    const date = new Date(typeof value === "string" ? value : Number(value));
    if (!Number.isFinite(date.getTime())) throw new ImportError("Source contains an invalid timestamp.");
    return date.toISOString();
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}

async function run() {
  const args = process.argv.slice(2);
  const dryRun = args.length === 1 && args[0] === "--dry-run";
  if (args.length && !dryRun) throw new ImportError("Usage: bun src/import-sqlite.ts [--dry-run]");
  const source = envSetting(Bun.env, "BOSUN_API_SQLITE_SNAPSHOT", "BOSUN_ACCOUNT_SQLITE_SNAPSHOT");
  if (!source) throw new ImportError("Set BOSUN_API_SQLITE_SNAPSHOT (or BOSUN_ACCOUNT_SQLITE_SNAPSHOT) to the SQLite snapshot path.");
  const db = new Database(source, { readonly: true, safeIntegers: true });
  const latestPath = envSetting(Bun.env, "BOSUN_API_DELETION_JOURNAL_SNAPSHOT", "BOSUN_ACCOUNT_DELETION_JOURNAL_SNAPSHOT");
  let latest: Database | undefined;
  try {
    db.run("BEGIN");
    if (latestPath) {
      latest = new Database(latestPath, { readonly: true, safeIntegers: true });
      latest.run("BEGIN");
    }
    const { sources, fingerprint } = sourceSnapshot(db, latest);
    const counts = Object.fromEntries(sources.map(({ name, count }) => [name, count]));
    if (dryRun) {
      console.log(JSON.stringify({ event: "dry_run", tables: counts }));
      return;
    }
    const url = await readSecretSetting("BOSUN_API_DATABASE_URL_FILE", "BOSUN_ACCOUNT_DATABASE_URL_FILE");
    if (!url) throw new ImportError("Set BOSUN_API_DATABASE_URL_FILE (or BOSUN_ACCOUNT_DATABASE_URL_FILE) to the mounted target connection secret.");
    let poolMode;
    let max;
    try {
      poolMode = parsePostgresPoolMode(
        envSetting(Bun.env, "BOSUN_API_PG_POOL_MODE", "BOSUN_ACCOUNT_PG_POOL_MODE"),
      );
      max = Math.max(
        2,
        parsePostgresPoolMax(
          envSetting(Bun.env, "BOSUN_API_PG_POOL_MAX", "BOSUN_ACCOUNT_PG_POOL_MAX"),
          poolMode,
        ),
      );
    } catch (error) {
      throw new ImportError(error instanceof Error ? error.message : "Invalid PostgreSQL pool configuration.");
    }
    const client = createPostgres(url, { poolMode, max });
    try {
      const abandoned = await abandonedOwner(client);
      const imported = await client.begin(async tx => {
        if (!await requireStoppedApi(tx, abandoned)) throw new ImportError("Stop the PostgreSQL relay before importing.");
        await migratePostgres(client);
        await tx.unsafe(`LOCK TABLE ${[...tables, "relay_sqlite_import"].map(relation).join(", ")} IN ACCESS EXCLUSIVE MODE`);
        const [prior] = await tx`SELECT fingerprint FROM public.relay_sqlite_import`;
        if (prior) {
          if (prior.fingerprint === fingerprint) return false;
          throw new ImportError("Target already contains an import from a different SQLite snapshot.");
        }
        for (const name of tables) {
          const [present] = await tx.unsafe(`SELECT 1 FROM ${relation(name)} LIMIT 1`);
          if (present) throw new ImportError("Target relay tables must be empty before import.");
        }
        const columns = await tx<{ table_name: string; column_name: string; data_type: string }[]>`
          SELECT table_name, column_name, data_type
          FROM information_schema.columns WHERE table_schema = 'public'
        `;
        for (const { name, columns: names, sequence } of sources) {
          const target = relation(name);
          const types = names.map(column => columns.find(row => row.table_name === name && row.column_name === column)?.data_type);
          if (types.some(type => type === undefined)) throw new ImportError(`Target schema is missing a column for ${name}.`);
          // Session and registration triggers protect live admission. A cold import
          // restores already-admitted rows, including the original first admin.
          const triggers = admissionTriggers[name] ?? [];
          for (const trigger of triggers) await tx.unsafe(`ALTER TABLE ${target} DISABLE TRIGGER ${ident(trigger)}`);
          const parameters = names.map((_, index) => `$${index + 1}`).join(", ");
          const insert = `INSERT INTO ${target} (${names.map(ident).join(", ")}) VALUES (${parameters})`;
          for (const row of sourceRows(db, name, names, latest)) {
            await tx.unsafe(insert, names.map((column, index) => convert(row[column]!, types[index]!)));
          }
          for (const trigger of triggers) await tx.unsafe(`ALTER TABLE ${target} ENABLE TRIGGER ${ident(trigger)}`);
          if (sequence !== undefined) {
            const [serial] = await tx<{ schema: string; name: string }[]>`
              SELECT n.nspname AS schema, c.relname AS name FROM pg_class c
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE c.oid = pg_get_serial_sequence(${target}, 'n')::regclass
            `;
            if (!serial) throw new ImportError(`Target schema is missing a sequence for ${name}.`);
            // RESTART is transactional. SQLite may have deleted rows above MAX(n).
            await tx.unsafe(`ALTER SEQUENCE ${ident(serial.schema)}.${ident(serial.name)} RESTART WITH ${sequence + 1n}`);
          }
        }
        await tx`INSERT INTO public.relay_sqlite_import VALUES (true, ${fingerprint})`;
        return true;
      });
      console.log(JSON.stringify({ event: imported ? "imported" : "already_imported", tables: counts }));
    } finally {
      await client.close();
    }
  } finally {
    latest?.close();
    db.close();
  }
}

try {
  await run();
} catch (error) {
  // Driver errors may include connection strings, SQL values, or filesystem paths.
  console.error(error instanceof ImportError ? error.message : "Relay database import failed.");
  process.exitCode = 1;
}
