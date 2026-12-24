import { SQL, type TransactionSQL } from "bun";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { fileURLToPath } from "node:url";

const migrationsFolder = fileURLToPath(new URL("../drizzle/", import.meta.url));

export function createPostgres(url: string): SQL {
  // Connection options (including sslmode) are supplied by the deployment URL.
  // Bun otherwise defaults to a short idle timeout that can retire connections between bursts.
  return new SQL({ url, adapter: "postgres", max: 10, idleTimeout: 30, connectionTimeout: 10 });
}

export async function tryPostgresStartupGuard(tx: TransactionSQL) {
  const [guard] = await tx<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(1819504042, 2) AS acquired`;
  return guard?.acquired === true;
}

// Guard startup writes and then promote to serving ownership on one backend.
// The serving lease must not live in the ordinary pool, which can retire sessions.
export async function acquirePostgresRelayLease(
  url: string, onLost: () => void, initialize?: (tx: TransactionSQL) => Promise<void>,
): Promise<() => Promise<void>> {
  let closed = false;
  let protectedStartup = false;
  let serving = false;
  let reserved: Awaited<ReturnType<SQL["reserve"]>> | undefined;
  let closing: Promise<void> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const lost = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(deadline);
    if (protectedStartup) onLost();
  };
  const client = new SQL({
    url, adapter: "postgres", max: 1, idleTimeout: 0, maxLifetime: 0,
    connectionTimeout: 10, onclose: lost,
  });
  const close = () => {
    if (closing) return closing;
    const release = !closed && serving ? reserved : undefined;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(deadline);
    closing = (async () => {
      // Closing Bun's connection can return before PostgreSQL processes its
      // disconnect. Confirm normal handoff with an explicit unlock first.
      const timeout = release && setTimeout(() => { void client.close({ timeout: 0 }).catch(() => {}); }, 5_000);
      try {
        if (release) await release`SELECT pg_advisory_unlock(1819504042, 2)`;
      } finally {
        clearTimeout(timeout);
        reserved?.release();
        reserved = undefined;
        await client.close({ timeout: 0 });
      }
    })();
    return closing;
  };
  try {
    const session = await client.reserve();
    reserved = session;
    await session.begin(async tx => {
      const acquired = await tryPostgresStartupGuard(tx);
      if (closed || !acquired) throw new Error("PostgreSQL relay is already running");
      protectedStartup = true;
      await initialize?.(tx);
      if (closed) throw new Error("PostgreSQL startup guard was lost");
      // The transaction and session locks can overlap on the same PostgreSQL
      // backend. COMMIT drops only the startup guard, leaving no takeover gap.
      const [owner] = await tx<{ acquired: boolean }[]>`SELECT pg_try_advisory_lock(1819504042, 2) AS acquired`;
      if (closed || !owner?.acquired) throw new Error("PostgreSQL serving lease was not acquired");
    });
    if (closed) throw new Error("PostgreSQL serving lease was lost");
    serving = true;
    heartbeat = setInterval(() => {
      if (deadline !== undefined) return;
      deadline = setTimeout(lost, 5_000);
      void session<{ held: boolean }[]>`SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
          AND classid = 1819504042 AND objid = 2 AND objsubid = 2 AND granted
      ) AS held`.then(([owner]) => {
        if (!owner?.held) { lost(); return; }
        clearTimeout(deadline);
        deadline = undefined;
      }, lost);
    }, 5_000);
    heartbeat.unref();
    return close;
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

export async function migratePostgres(client: SQL): Promise<void> {
  const migrations = readMigrationFiles({ migrationsFolder });
  await client.begin(async tx => {
    // Run the Drizzle journal and every unapplied statement within the lock's transaction.
    await tx`SELECT pg_advisory_xact_lock(1819504042, 1)`;
    await tx`CREATE TABLE IF NOT EXISTS bosun_relay_migrations (
      version bigint PRIMARY KEY, hash text NOT NULL
    )`;
    const applied = await tx<{ version: string; hash: string }[]>`SELECT version, hash FROM bosun_relay_migrations`;
    const expected = new Map(migrations.map(migration => [String(migration.folderMillis), migration.hash]));
    for (const { version, hash } of applied) {
      if (expected.get(String(version)) !== hash) throw new Error("Incompatible PostgreSQL migration history");
    }
    const completed = new Set(applied.map(row => String(row.version)));
    for (const migration of migrations) {
      if (completed.has(String(migration.folderMillis))) continue;
      for (const statement of migration.sql) {
        if (statement.trim()) await tx.unsafe(statement);
      }
      await tx`INSERT INTO bosun_relay_migrations (version, hash) VALUES (${migration.folderMillis}, ${migration.hash})`;
    }
  });
}
