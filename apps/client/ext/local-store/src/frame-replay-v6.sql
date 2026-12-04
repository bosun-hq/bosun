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
