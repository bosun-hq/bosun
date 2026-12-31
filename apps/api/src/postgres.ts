import { SQL } from "bun";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { fileURLToPath } from "node:url";

const migrationsFolder = fileURLToPath(new URL("../drizzle/", import.meta.url));

const POSTGRES_LOCK_NAMESPACE = 1819504042;
const POSTGRES_MIGRATION_LOCK_KEY = 1;
/** Held shared by each write, and alone by whoever takes over. Older releases hold it for as long as they run. */
const POSTGRES_SERVING_LOCK_KEY = 2;

export type PostgresPoolMode = "direct" | "transaction";
export const DEFAULT_POSTGRES_POOL_MODE: PostgresPoolMode = "direct";
export const DIRECT_POSTGRES_POOL_MAX = 10;
export const TRANSACTION_POSTGRES_POOL_MAX = 6;
export const MIN_POSTGRES_POOL_MAX = 1;
export const MAX_POSTGRES_POOL_MAX = 20;

export interface PostgresClientOptions {
  poolMode?: PostgresPoolMode;
  max?: number;
}

/** True for failures that end by themselves, such as a restart of PostgreSQL. A wrong password or database is not one. */
export function isPostgresUnavailable(error: unknown): boolean {
  if (!(error instanceof SQL.PostgresError)) return false;
  return error.code.startsWith("ERR_POSTGRES_CONNECTION_") || /^(08|57P)/.test(error.errno ?? "");
}

export function parsePostgresPoolMode(raw: string | undefined): PostgresPoolMode {
  if (raw === undefined) return DEFAULT_POSTGRES_POOL_MODE;
  const trimmed = raw.trim();
  if (trimmed === "") return DEFAULT_POSTGRES_POOL_MODE;
  if (trimmed === "direct" || trimmed === "transaction") return trimmed;
  throw new Error("BOSUN_API_PG_POOL_MODE must be direct or transaction");
}

export function resolvePostgresPoolMax(poolMode: PostgresPoolMode, max?: number): number {
  const resolved = max ?? (poolMode === "transaction" ? TRANSACTION_POSTGRES_POOL_MAX : DIRECT_POSTGRES_POOL_MAX);
  if (!Number.isSafeInteger(resolved) || resolved < MIN_POSTGRES_POOL_MAX || resolved > MAX_POSTGRES_POOL_MAX) {
    throw new Error(
      `PostgreSQL pool max must be an integer between ${MIN_POSTGRES_POOL_MAX} and ${MAX_POSTGRES_POOL_MAX}`,
    );
  }
  return resolved;
}

export function parsePostgresPoolMax(raw: string | undefined, poolMode: PostgresPoolMode): number {
  if (raw === undefined) return resolvePostgresPoolMax(poolMode);
  const trimmed = raw.trim();
  if (trimmed === "") return resolvePostgresPoolMax(poolMode);
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `BOSUN_API_PG_POOL_MAX must be an integer between ${MIN_POSTGRES_POOL_MAX} and ${MAX_POSTGRES_POOL_MAX}`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < MIN_POSTGRES_POOL_MAX || value > MAX_POSTGRES_POOL_MAX) {
    throw new Error(
      `BOSUN_API_PG_POOL_MAX must be an integer between ${MIN_POSTGRES_POOL_MAX} and ${MAX_POSTGRES_POOL_MAX}`,
    );
  }
  return value;
}

export function postgresClientConfig(
  url: string,
  options?: PostgresClientOptions,
): SQL.PostgresOrMySQLOptions {
  const poolMode = options?.poolMode ?? DEFAULT_POSTGRES_POOL_MODE;
  if (poolMode !== "direct" && poolMode !== "transaction") {
    throw new Error("BOSUN_API_PG_POOL_MODE must be direct or transaction");
  }
  const max = resolvePostgresPoolMax(poolMode, options?.max);
  if (poolMode === "transaction") {
    return {
      url,
      adapter: "postgres",
      max,
      idleTimeout: 30,
      connectionTimeout: 10,
      // Transaction poolers rotate backend connections between transactions, so
      // disable persistent named prepared statements on pooled connections.
      prepare: false,
    };
  }
  return { url, adapter: "postgres", max, idleTimeout: 30, connectionTimeout: 10 };
}

export function createPostgres(url: string, options?: PostgresClientOptions): SQL {
  // Connection options (including sslmode) are supplied by the deployment URL.
  // Bun otherwise defaults to a short idle timeout that can retire connections between bursts.
  return new SQL(postgresClientConfig(url, options));
}

/**
 * A client whose connections can be replaced. After a failover, or when a firewall dropped them, open connections can be
 * dead without a sign. Their queries end only when TCP gives up, which takes many minutes.
 */
export function renewablePostgres(url: string, options?: PostgresClientOptions, answerMs = 5_000) {
  let current = createPostgres(url, options);
  const client = new Proxy(current, {
    apply: (_, __, args) => Reflect.apply(current, undefined, args),
    get(_, key) {
      const value = Reflect.get(current, key);
      return typeof value === "function" ? value.bind(current) : value;
    },
  });
  return {
    client,
    /** Call it when the open connections fail or do not answer. If a new one gets an answer, it replaces them, and their queries fail. */
    async renew(): Promise<void> {
      const next = createPostgres(url, options);
      const answer = next`SELECT 1`.then(() => true, () => false);
      const old = await Promise.race([answer, Bun.sleep(answerMs)]) ? current : next;
      if (old === current) current = next;
      // Bun 1.4.3 takes 0 as "no limit" and would leave the queries hanging.
      void old.close({ timeout: 0.001 }).catch(() => {});
    },
  };
}

/**
 * Brings the schema up to date. Replicas can call this at the same time, and while others serve.
 *
 * A database can be ahead of this release: during a rolling update a replica of the old release can restart after the
 * new one has migrated, and a rollback starts the old release on the new schema. Later migrations are therefore
 * accepted, which obliges every migration to keep the previous release working. See docs/high-availability.md.
 */
export async function migratePostgres(client: SQL, folder = migrationsFolder): Promise<void> {
  const migrations = readMigrationFiles({ migrationsFolder: folder });
  await client.begin(async tx => {
    // Run the Drizzle journal and every unapplied statement within the lock's transaction.
    await tx`SELECT pg_advisory_xact_lock(${POSTGRES_LOCK_NAMESPACE}, ${POSTGRES_MIGRATION_LOCK_KEY})`;
    await tx`CREATE TABLE IF NOT EXISTS bosun_relay_migrations (
      version bigint PRIMARY KEY, hash text NOT NULL
    )`;
    const applied = await tx<{ version: string; hash: string }[]>`SELECT version, hash FROM bosun_relay_migrations`;
    const expected = new Map(migrations.map(migration => [String(migration.folderMillis), migration.hash]));
    const latest = Math.max(...migrations.map(migration => migration.folderMillis));
    for (const { version, hash } of applied) {
      const known = expected.get(String(version));
      if (known === undefined ? Number(version) <= latest : known !== hash) throw new Error("Incompatible PostgreSQL migration history");
    }
    const completed = new Set(applied.map(row => String(row.version)));
    // Other replicas may be serving. A statement that waits for a table lock would block all of their queries behind it.
    if (applied.length) await tx`SET LOCAL lock_timeout = '5s'`;
    for (const migration of migrations) {
      if (completed.has(String(migration.folderMillis))) continue;
      for (const statement of migration.sql) {
        if (statement.trim()) await tx.unsafe(statement);
      }
      await tx`INSERT INTO bosun_relay_migrations (version, hash) VALUES (${migration.folderMillis}, ${migration.hash})`;
    }
  });
}

export { POSTGRES_LOCK_NAMESPACE, POSTGRES_MIGRATION_LOCK_KEY, POSTGRES_SERVING_LOCK_KEY };
