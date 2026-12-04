-- ASCII terms encode Unicode code points so punctuation and CJK boundaries are literal.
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
