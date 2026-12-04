-- Keep the first appearance separate from the current signed record position.
CREATE TABLE record_timeline_order (
    thread_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    first_epoch INTEGER NOT NULL CHECK (first_epoch >= 0),
    first_seq INTEGER NOT NULL CHECK (first_seq >= 0),
    seed_order INTEGER NOT NULL CHECK (seed_order >= 0),
    PRIMARY KEY (thread_id, item_id),
    FOREIGN KEY (thread_id, item_id) REFERENCES records(thread_id, item_id)
        ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT, WITHOUT ROWID;
CREATE INDEX record_timeline_position
    ON record_timeline_order(thread_id, first_epoch, first_seq, seed_order, item_id);

-- Older stores kept only the latest position. Preserve the seed ties still available there.
INSERT INTO record_timeline_order
    SELECT r.thread_id, r.item_id, r.epoch, r.seq, COALESCE(s.seed_order, 0)
    FROM records r LEFT JOIN snapshot_item_order s
        ON s.thread_id=r.thread_id AND s.item_id=r.item_id;
DROP TRIGGER snapshot_item_order_update;
DROP TABLE snapshot_item_order;

-- Projection writers can insert explicit order before the record in the same transaction.
-- A raw record insert without an explicit order uses its signed position.
CREATE TRIGGER record_timeline_order_insert AFTER INSERT ON records BEGIN
    INSERT INTO record_timeline_order VALUES (new.thread_id, new.item_id, new.epoch, new.seq, 0)
        ON CONFLICT(thread_id, item_id) DO NOTHING;
END;

-- Staging is discarded on open. Recreate its scratch record table with first positions.
DROP TABLE IF EXISTS history_stage_records;
