import { exportPostgresDeletionJournal } from "./postgres-deletion-restore.ts";
import { createPostgres } from "./postgres.ts";
import { readSecretSetting } from "./config-env.ts";

try {
  const url = await readSecretSetting("BOSUN_API_DATABASE_URL_FILE", "BOSUN_ACCOUNT_DATABASE_URL_FILE");
  if (!url) throw new Error("Missing PostgreSQL connection secret");
  const client = createPostgres(url);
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
