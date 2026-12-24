import type { Database } from "bun:sqlite";
import { META_RETENTION_SCHEMA } from "./meta-retention.ts";
import { THREAD_DELETION_JOURNAL_SQL } from "./thread-deletion-journal.ts";
import { THREAD_PURGE_CHARGES_SQL, THREAD_PURGE_OBJECTS_SQL } from "./thread-purge.ts";

export function migrateBlobStorage(db: Database) {
  db.run(THREAD_DELETION_JOURNAL_SQL);
  if (!db.query("SELECT 1 FROM pragma_table_info('thread_deletion_journal') WHERE name = 'purge_phase'").get()) {
    db.run("ALTER TABLE thread_deletion_journal ADD COLUMN purge_phase INTEGER NOT NULL DEFAULT 0 CHECK (purge_phase BETWEEN 0 AND 2)");
  }
  db.run("CREATE INDEX IF NOT EXISTS thread_deletion_pending ON thread_deletion_journal (account, position) WHERE state = 'pending'");
  db.run(THREAD_PURGE_OBJECTS_SQL);
  db.run(THREAD_PURGE_CHARGES_SQL);
  db.run(`CREATE TABLE IF NOT EXISTS relay_blobs (
    account TEXT NOT NULL, blob TEXT NOT NULL, object_key TEXT NOT NULL, bytes INTEGER NOT NULL,
    state TEXT NOT NULL, ticket TEXT UNIQUE, device TEXT NOT NULL, expires INTEGER NOT NULL,
    cleanup_after INTEGER NOT NULL DEFAULT 0, published_key TEXT,
    PRIMARY KEY (account, blob)
  )`);
  if (!db.query("SELECT 1 FROM pragma_table_info('relay_blobs') WHERE name = 'published_key'").get()) {
    db.transaction(() => {
      db.run("ALTER TABLE relay_blobs ADD COLUMN published_key TEXT");
      // Older relays left in-flight provider writes in 'reserved'.
      db.run("UPDATE relay_blobs SET state = 'uploading', ticket = NULL WHERE state = 'reserved' AND cleanup_after > 0");
    })();
  }
  db.transaction(() => {
    // BlobService is also used independently of Store by the blob conformance tests.
    for (const statement of META_RETENTION_SCHEMA) db.run(statement.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "));
    for (const [name, definition] of [
      ["thread", "TEXT"],
      ["purge_thread", "TEXT"],
      ["checkpoint_owner", "TEXT"],
      ["checkpoint_only", "INTEGER NOT NULL DEFAULT 0"],
      ["checkpoint_stage", "TEXT"],
      ["quota_released", "INTEGER NOT NULL DEFAULT 0"],
    ]) {
      if (!db.query("SELECT 1 FROM pragma_table_info('relay_blobs') WHERE name = ?").get(name!)) {
        db.run(`ALTER TABLE relay_blobs ADD COLUMN ${name} ${definition}`);
      }
    }
  })();
  db.run("CREATE INDEX IF NOT EXISTS relay_blobs_expires ON relay_blobs (expires)");
  db.run("CREATE INDEX IF NOT EXISTS relay_blobs_thread ON relay_blobs (account, thread) WHERE thread IS NOT NULL");
  db.run("CREATE INDEX IF NOT EXISTS relay_blobs_purge ON relay_blobs (account, purge_thread) WHERE purge_thread IS NOT NULL");
  db.run("CREATE INDEX IF NOT EXISTS thread_purge_objects_blob ON thread_purge_objects (account, blob)");
  db.run("CREATE INDEX IF NOT EXISTS thread_purge_objects_retry ON thread_purge_objects (retry_at)");
  db.run("CREATE INDEX IF NOT EXISTS meta_checkpoint_pins_thread ON meta_checkpoint_pins (account, thread)");
}
