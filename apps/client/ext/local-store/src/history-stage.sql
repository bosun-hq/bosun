-- Cutoff replay stays private to the encrypted store until the final anchor is verified.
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
