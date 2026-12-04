-- An additive projection table lets v5 readers coexist with the signed replay schema migration.
CREATE TABLE IF NOT EXISTS snapshot_item_order (
    thread_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    seed_order INTEGER NOT NULL CHECK (seed_order > 0),
    PRIMARY KEY (thread_id, item_id),
    FOREIGN KEY (thread_id, item_id) REFERENCES records(thread_id, item_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

-- A later live revision has its own timeline position, including when written by an older client.
CREATE TRIGGER IF NOT EXISTS snapshot_item_order_update
AFTER UPDATE OF epoch, seq ON records
WHEN old.epoch <> new.epoch OR old.seq <> new.seq
BEGIN
    DELETE FROM snapshot_item_order WHERE thread_id=old.thread_id AND item_id=old.item_id;
END;
