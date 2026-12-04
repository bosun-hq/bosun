CREATE TABLE IF NOT EXISTS search_archive_flags (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    archived INTEGER NOT NULL CHECK (archived IN (0, 1))
) STRICT;
