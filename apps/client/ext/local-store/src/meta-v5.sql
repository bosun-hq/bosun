-- Signed envelopes are the source of live metadata. Legacy folded rows are kept for existing local readers.
CREATE TABLE IF NOT EXISTS meta_envelopes (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    signature TEXT NOT NULL,
    envelope TEXT NOT NULL,
    PRIMARY KEY (thread_id, signature)
) STRICT;
