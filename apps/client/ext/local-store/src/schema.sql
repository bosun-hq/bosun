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
