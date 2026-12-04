-- A snapshot can seed several items at a single verified log position.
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
