import { exportPostgresDeletionJournal } from "./postgres-deletion-restore.ts";
import { createPostgres, parsePostgresPoolMax, parsePostgresPoolMode } from "./postgres.ts";
import { envSetting, readSecretSetting } from "./config-env.ts";

try {
  const poolMode = parsePostgresPoolMode(
    envSetting(Bun.env, "BOSUN_API_PG_POOL_MODE", "BOSUN_ACCOUNT_PG_POOL_MODE"),
  );
  const max = parsePostgresPoolMax(
    envSetting(Bun.env, "BOSUN_API_PG_POOL_MAX", "BOSUN_ACCOUNT_PG_POOL_MAX"),
    poolMode,
  );
  const url = await readSecretSetting("BOSUN_API_DATABASE_URL_FILE", "BOSUN_ACCOUNT_DATABASE_URL_FILE");
  if (!url) throw new Error("Missing PostgreSQL connection secret");
  const client = createPostgres(url, { poolMode, max });
  try {
    const snapshot = await exportPostgresDeletionJournal(client);
    await Bun.write(Bun.stdout, JSON.stringify(snapshot) + "\n");
  } finally {
    await client.close();
  }
} catch {
  // Driver errors can contain connection details and row data.
  console.error("Unable to export the PostgreSQL deletion journal from a stopped account database.");
  process.exitCode = 1;
}
