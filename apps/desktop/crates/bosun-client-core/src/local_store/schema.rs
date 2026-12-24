//! SQLCipher schema v1..v7, FTS trigram + short-gram indexes, and auxiliary tables.

pub(crate) const SCHEMA_V1: &str = r#"
CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    machine_id TEXT NOT NULL,
    project_id TEXT,
    header TEXT NOT NULL,
    unread INTEGER NOT NULL CHECK (unread >= 0),
    pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
    archived INTEGER NOT NULL CHECK (archived IN (0, 1))
) STRICT;
CREATE TABLE cursors (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    epoch INTEGER NOT NULL CHECK (epoch >= 0),
    seq INTEGER NOT NULL CHECK (seq >= 0),
    head_hash TEXT,
    PRIMARY KEY (thread_id, epoch)
) STRICT;
CREATE TABLE records (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    epoch INTEGER NOT NULL CHECK (epoch >= 0),
    seq INTEGER NOT NULL CHECK (seq >= 0),
    item_id TEXT NOT NULL,
    item TEXT NOT NULL,
    searchable TEXT NOT NULL,
    UNIQUE (thread_id, epoch, seq),
    UNIQUE (thread_id, item_id)
) STRICT;
CREATE VIRTUAL TABLE search USING fts5(searchable, content='records', content_rowid='rowid', tokenize='trigram');
CREATE TRIGGER records_insert AFTER INSERT ON records BEGIN
    INSERT INTO search(rowid, searchable) VALUES (new.rowid, new.searchable);
END;
CREATE TRIGGER records_delete AFTER DELETE ON records BEGIN
    INSERT INTO search(search, rowid, searchable) VALUES ('delete', old.rowid, old.searchable);
END;
CREATE TRIGGER records_update AFTER UPDATE ON records BEGIN
    INSERT INTO search(search, rowid, searchable) VALUES ('delete', old.rowid, old.searchable);
    INSERT INTO search(rowid, searchable) VALUES (new.rowid, new.searchable);
END;
CREATE TABLE meta (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    wall INTEGER NOT NULL CHECK (wall >= 0),
    counter INTEGER NOT NULL CHECK (counter >= 0),
    device TEXT NOT NULL,
    read_epoch INTEGER,
    read_seq INTEGER,
    PRIMARY KEY (thread_id, field)
) STRICT;
CREATE TABLE outbox (
    ordinal INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    command TEXT
) STRICT;
CREATE INDEX outbox_pending ON outbox(ordinal) WHERE command IS NOT NULL;
CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    metadata TEXT NOT NULL,
    file_key TEXT NOT NULL
) STRICT;
CREATE TABLE attachment_cache (
    id TEXT PRIMARY KEY,
    file_key TEXT NOT NULL,
    path TEXT NOT NULL
) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE machines (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE projects (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE settings (
    scope TEXT NOT NULL CHECK (scope IN ('local', 'account')),
    owner TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (scope, owner, key)
) STRICT;
PRAGMA user_version = 1;
"#;

pub(crate) const RECORDS_V3: &str = r#"
DROP TRIGGER IF EXISTS search_short_insert;
DROP TRIGGER IF EXISTS search_short_delete;
DROP TRIGGER IF EXISTS search_short_update;
DROP TABLE IF EXISTS search_short;
DROP INDEX IF EXISTS records_position;
DROP TRIGGER records_insert;
DROP TRIGGER records_delete;
DROP TRIGGER records_update;
DROP TABLE search;
ALTER TABLE records RENAME TO records_v1;
CREATE TABLE records (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    epoch INTEGER NOT NULL CHECK (epoch >= 0),
    seq INTEGER NOT NULL CHECK (seq >= 0),
    item_id TEXT NOT NULL,
    item TEXT NOT NULL,
    searchable TEXT NOT NULL,
    UNIQUE (thread_id, item_id)
) STRICT;
CREATE INDEX records_position ON records(thread_id, epoch, seq, item_id);
CREATE VIRTUAL TABLE search USING fts5(searchable, content='records', content_rowid='rowid', tokenize='trigram');
CREATE TRIGGER records_insert AFTER INSERT ON records BEGIN
    INSERT INTO search(rowid, searchable) VALUES (new.rowid, new.searchable);
END;
CREATE TRIGGER records_delete AFTER DELETE ON records BEGIN
    INSERT INTO search(search, rowid, searchable) VALUES ('delete', old.rowid, old.searchable);
END;
CREATE TRIGGER records_update AFTER UPDATE ON records BEGIN
    INSERT INTO search(search, rowid, searchable) VALUES ('delete', old.rowid, old.searchable);
    INSERT INTO search(rowid, searchable) VALUES (new.rowid, new.searchable);
END;
INSERT INTO records(rowid, thread_id, epoch, seq, item_id, item, searchable)
    SELECT rowid, thread_id, epoch, seq, item_id, item, searchable FROM records_v1;
DROP TABLE records_v1;
"#;

pub(crate) const SEARCH_V2: &str = r#"
CREATE VIRTUAL TABLE search_short USING fts5(grams, content='', tokenize='ascii', detail=none, columnsize=0);

INSERT INTO search_short(rowid, grams)
    SELECT rowid, bosun_short_grams(searchable) FROM records WHERE searchable <> '';

CREATE TRIGGER search_short_insert AFTER INSERT ON records WHEN new.searchable <> '' BEGIN
    INSERT INTO search_short(rowid, grams) VALUES (new.rowid, bosun_short_grams(new.searchable));
END;

CREATE TRIGGER search_short_delete AFTER DELETE ON records WHEN old.searchable <> '' BEGIN
    INSERT INTO search_short(search_short, rowid, grams)
    VALUES ('delete', old.rowid, bosun_short_grams(old.searchable));
END;

CREATE TRIGGER search_short_update AFTER UPDATE OF searchable ON records
WHEN old.searchable <> new.searchable BEGIN
    INSERT INTO search_short(search_short, rowid, grams)
        SELECT 'delete', old.rowid, bosun_short_grams(old.searchable) WHERE old.searchable <> '';
    INSERT INTO search_short(rowid, grams)
        SELECT new.rowid, bosun_short_grams(new.searchable) WHERE new.searchable <> '';
END;
PRAGMA user_version = 2;
"#;

pub(crate) const THREAD_INDEX_V4: &str = r#"
WITH legacy AS MATERIALIZED (
    SELECT id FROM threads
    WHERE json_type(header) = 'object' AND json_type(header, '$.cachedIndex') IS NULL
      AND EXISTS (SELECT 1 FROM cursors WHERE thread_id = threads.id AND head_hash IS NOT NULL)
), stats AS MATERIALIZED (
    SELECT r.thread_id,
           MAX(CASE WHEN json_type(r.item, '$.ts') = 'integer' THEN r.item ->> '$.ts' ELSE 0 END) AS updated_at,
           SUM(CASE WHEN r.item ->> '$.kind' = 'assistant_message'
                      OR (r.item ->> '$.kind' = 'user_message' AND r.item ->> '$.status' = 'completed')
                    THEN 1 ELSE 0 END) AS message_count
    FROM legacy JOIN records r ON r.thread_id = legacy.id
    GROUP BY r.thread_id
)
UPDATE threads AS t SET header = json_set(t.header, '$.cachedIndex', json_object(
    'title', COALESCE(NULLIF(t.header ->> '$.title', ''), NULLIF(t.header ->> '$.data.title', ''),
        NULLIF((
            SELECT substr(r.item ->> '$.data.text', 1, 100)
            FROM records r
            WHERE r.thread_id = t.id AND r.item ->> '$.kind' = 'user_message'
              AND r.item ->> '$.status' = 'completed'
            ORDER BY r.epoch, r.seq, r.item_id LIMIT 1
        ), ''), t.id),
    'updatedAt', stats.updated_at,
    'messageCount', stats.message_count
))
FROM stats WHERE t.id = stats.thread_id;
"#;

pub(crate) const META_V5: &str = r#"
CREATE TABLE IF NOT EXISTS meta_envelopes (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    signature TEXT NOT NULL,
    envelope TEXT NOT NULL,
    PRIMARY KEY (thread_id, signature)
) STRICT;
"#;

pub(crate) const FRAME_REPLAY_V6: &str = r#"
ALTER TABLE cursors ADD COLUMN frame_key TEXT;
CREATE TABLE frame_counters (
    thread TEXT NOT NULL,
    author TEXT NOT NULL,
    boot TEXT NOT NULL,
    counter INTEGER NOT NULL CHECK (counter >= 0),
    signed_at INTEGER NOT NULL CHECK (signed_at >= 0),
    PRIMARY KEY (thread, author, boot)
) STRICT, WITHOUT ROWID;
CREATE TABLE frame_clock (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    wall INTEGER NOT NULL CHECK (wall >= 0)
) STRICT;
"#;

pub(crate) const SNAPSHOT_ORDER: &str = r#"
CREATE TABLE IF NOT EXISTS snapshot_item_order (
    thread_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    seed_order INTEGER NOT NULL CHECK (seed_order > 0),
    PRIMARY KEY (thread_id, item_id),
    FOREIGN KEY (thread_id, item_id) REFERENCES records(thread_id, item_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS snapshot_item_order_update
AFTER UPDATE OF epoch, seq ON records
WHEN old.epoch <> new.epoch OR old.seq <> new.seq
BEGIN
    DELETE FROM snapshot_item_order WHERE thread_id=old.thread_id AND item_id=old.item_id;
END;
"#;

pub(crate) const TIMELINE_ORDER_V7: &str = r#"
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

INSERT INTO record_timeline_order
    SELECT r.thread_id, r.item_id, r.epoch, r.seq, COALESCE(s.seed_order, 0)
    FROM records r LEFT JOIN snapshot_item_order s
        ON s.thread_id=r.thread_id AND s.item_id=r.item_id;
DROP TRIGGER snapshot_item_order_update;
DROP TABLE snapshot_item_order;

CREATE TRIGGER record_timeline_order_insert AFTER INSERT ON records BEGIN
    INSERT INTO record_timeline_order VALUES (new.thread_id, new.item_id, new.epoch, new.seq, 0)
        ON CONFLICT(thread_id, item_id) DO NOTHING;
END;

DROP TABLE IF EXISTS history_stage_records;
"#;

pub(crate) const HISTORY_STAGE: &str = r#"
CREATE TABLE IF NOT EXISTS history_stage (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS history_stage_records (
    stage TEXT NOT NULL REFERENCES history_stage(id) ON DELETE CASCADE,
    epoch INTEGER NOT NULL CHECK (epoch >= 0),
    seq INTEGER NOT NULL CHECK (seq > 0),
    item_id TEXT NOT NULL,
    item TEXT NOT NULL,
    searchable TEXT NOT NULL,
    first_epoch INTEGER NOT NULL CHECK (first_epoch >= 0),
    first_seq INTEGER NOT NULL CHECK (first_seq >= 0),
    seed_order INTEGER NOT NULL CHECK (seed_order >= 0),
    PRIMARY KEY (stage, item_id)
) STRICT;
CREATE TABLE IF NOT EXISTS history_stage_cursors (
    stage TEXT NOT NULL REFERENCES history_stage(id) ON DELETE CASCADE,
    epoch INTEGER NOT NULL CHECK (epoch >= 0),
    seq INTEGER NOT NULL CHECK (seq > 0),
    head_hash TEXT NOT NULL,
    frame_key TEXT,
    PRIMARY KEY (stage, epoch)
) STRICT;
CREATE TABLE IF NOT EXISTS history_stage_proofs (
    stage TEXT NOT NULL REFERENCES history_stage(id) ON DELETE CASCADE,
    signature TEXT NOT NULL,
    envelope TEXT NOT NULL,
    PRIMARY KEY (stage, signature)
) STRICT;
DELETE FROM history_stage;
"#;

pub(crate) const ARCHIVE_SEARCH: &str = r#"
CREATE TABLE IF NOT EXISTS search_archive_flags (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    archived INTEGER NOT NULL CHECK (archived IN (0, 1))
) STRICT;
"#;
