use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

// The native projection occupies one enrollment slot. The cursor and markers
// are account-scoped; deleting an enrollment also removes its replay state.
pub(crate) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS thread_deletion_cursor (
        account TEXT PRIMARY KEY, position INTEGER NOT NULL CHECK (position >= 0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS thread_tombstones (
        account TEXT NOT NULL, thread TEXT NOT NULL, digest TEXT NOT NULL,
        marker TEXT NOT NULL, position INTEGER,
        PRIMARY KEY(account, thread), UNIQUE(account, position)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tombstones_by_thread ON thread_tombstones(thread);
    CREATE TRIGGER IF NOT EXISTS deleted_thread_insert BEFORE INSERT ON threads
    WHEN EXISTS (SELECT 1 FROM thread_tombstones WHERE thread=new.id)
    BEGIN SELECT RAISE(ABORT, 'Thread was deleted'); END;
";

#[derive(Deserialize)]
pub(crate) struct Commit {
    after: i64,
    next: i64,
    entries: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    marker: Value,
    digest: String,
}

fn cursor(db: &Connection, account: &str) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT position FROM thread_deletion_cursor WHERE account=?1",
        [account],
        |row| row.get(0),
    )
    .optional()
    .map(|position| position.unwrap_or_default())
}

pub(crate) fn state(db: &Connection, account: &str) -> rusqlite::Result<Value> {
    let after = cursor(db, account)?;
    let tombstones = crate::projection::rows(
        db,
        "SELECT thread, digest FROM thread_tombstones WHERE account=?1",
        [account],
        |row| Ok(json!({"thread": row.get::<_, String>(0)?, "digest": row.get::<_, String>(1)?})),
    )?;
    Ok(json!({ "after": after, "tombstones": tombstones }))
}

pub(crate) fn is_deleted(db: &Connection, thread: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM thread_tombstones WHERE thread=?1)",
        [thread],
        |row| row.get(0),
    )
}

pub(crate) fn commit(db: &mut Connection, account: &str, commit: Commit) -> rusqlite::Result<()> {
    let invalid = || rusqlite::Error::InvalidQuery;
    let Commit {
        after,
        next,
        entries,
    } = commit;
    let journal = next != after;
    if after < 0
        || next > 9_007_199_254_740_991
        || entries.is_empty()
        || entries.len() > 128
        || if journal {
            after.checked_add(entries.len() as i64) != Some(next)
        } else {
            entries.len() != 1
        }
    {
        return Err(invalid());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if cursor(&tx, account)? != after {
        return Err(invalid());
    }
    let mut retired = false;
    for (index, entry) in entries.into_iter().enumerate() {
        let marker = entry.marker;
        let thread = marker["thread"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or_else(invalid)?;
        if marker["account"].as_str() != Some(account)
            || marker["t"].as_str() != Some("thread_deleted")
        {
            return Err(invalid());
        }
        let position = journal.then_some(after + index as i64 + 1);
        let existing = tx
            .query_row(
                "SELECT digest, position FROM thread_tombstones WHERE account=?1 AND thread=?2",
                params![account, thread],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?)),
            )
            .optional()?;
        if let Some((digest, prior_position)) = existing {
            if digest != entry.digest || (journal && prior_position.is_some()) {
                return Err(invalid());
            }
            if journal {
                tx.execute(
                    "UPDATE thread_tombstones SET position=?3 WHERE account=?1 AND thread=?2",
                    params![account, thread, position],
                )?;
            }
            continue;
        }
        tx.execute(
            "INSERT INTO thread_tombstones VALUES (?1,?2,?3,?4,?5)",
            params![account, thread, entry.digest, marker.to_string(), position],
        )?;
        tx.execute(
            "DELETE FROM attachment_cache WHERE id IN (SELECT id FROM attachments WHERE thread_id=?1)",
            [thread],
        )?;
        tx.execute(
            "DELETE FROM artifact_storage WHERE account=?1 AND artifact_id IN (
                SELECT item_id FROM records WHERE thread_id=?2 AND json_extract(item, '$.kind')='artifact'
            )",
            params![account, thread],
        )?;
        tx.execute("DELETE FROM history_stage WHERE thread_id=?1", [thread])?;
        tx.execute("DELETE FROM frame_counters WHERE thread=?1", [thread])?;
        tx.execute(
            "DELETE FROM outbox WHERE json_extract(command, '$.op') IS NOT 'scratch_remove'
                AND (json_extract(command, '$.thread')=?1 OR json_extract(command, '$.sourceThread')=?1)",
            [thread],
        )?;
        tx.execute("DELETE FROM threads WHERE id=?1", [thread])?;
        retired = true;
    }
    if retired {
        scrub_account_settings(&tx, account)?;
    }
    if journal {
        tx.execute(
            "INSERT INTO thread_deletion_cursor VALUES (?1,?2) ON CONFLICT(account) DO UPDATE SET position=excluded.position",
            params![account, next],
        )?;
    }
    tx.commit()
}

// Also apply these rules to late writes so a journal or cache read that began
// before retirement cannot put deleted data back after the transaction.
pub(crate) fn scrub_setting(
    db: &Connection,
    account: &str,
    key: &str,
    mut value: Value,
) -> rusqlite::Result<Option<Value>> {
    let deleted = |thread: &str| {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM thread_tombstones WHERE account=?1 AND thread=?2)",
            params![account, thread],
            |row| row.get::<_, bool>(0),
        )
    };
    for prefix in [
        "composer.draft.v1:",
        "meta.resume.v0:",
        "meta.checkpoint.provenance.v0:",
    ] {
        if let Some(thread) = key.strip_prefix(prefix) {
            return if deleted(thread)? {
                Ok(None)
            } else {
                Ok(Some(value))
            };
        }
    }
    if let Some((thread, _)) = key
        .strip_prefix("meta.read.v0:")
        .and_then(|rest| rest.split_once(':'))
    {
        return if deleted(thread)? {
            Ok(None)
        } else {
            Ok(Some(value))
        };
    }
    let many = if key.starts_with("commands.first-message.v1.") {
        value.get_mut("entries").and_then(Value::as_array_mut)
    } else if matches!(key, "github.preview.v0" | "github.preview.v1") {
        value.as_array_mut()
    } else {
        None
    };
    if let Some(rows) = many {
        let mut kept = Vec::with_capacity(rows.len());
        for row in std::mem::take(rows) {
            if let Some(thread) = row["thread"].as_str()
                && deleted(thread)?
            {
                continue;
            }
            kept.push(row);
        }
        *rows = kept;
    }
    let single = if key.starts_with("composer.draft.receipt.v1:") {
        [
            value["draftThread"].as_str(),
            value["command"]["thread"].as_str(),
        ]
    } else if key.starts_with("commands.import-continuation.v1.") {
        [value["sourceThread"].as_str(), value["thread"].as_str()]
    } else {
        [None, None]
    };
    for thread in single.into_iter().flatten() {
        if deleted(thread)? {
            return Ok(None);
        }
    }
    Ok(Some(value))
}

fn scrub_account_settings(db: &Connection, account: &str) -> rusqlite::Result<()> {
    let mut query = db.prepare(
        "SELECT key, value FROM settings WHERE scope='account' AND owner=?1 AND
         (key GLOB 'composer.draft.*' OR key GLOB 'meta.*' OR key GLOB 'commands.first-message.v1.*'
          OR key GLOB 'commands.import-continuation.v1.*' OR key IN ('github.preview.v0', 'github.preview.v1'))",
    )?;
    let settings = query
        .query_map([account], |row| {
            Ok((row.get::<_, String>(0)?, crate::projection::value(row, 1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (key, value) in settings {
        match scrub_setting(db, account, &key, value.clone())? {
            None => {
                db.execute(
                    "DELETE FROM settings WHERE scope='account' AND owner=?1 AND key=?2",
                    params![account, key],
                )?;
            }
            Some(kept) if kept != value => {
                db.execute(
                    "UPDATE settings SET value=?3 WHERE scope='account' AND owner=?1 AND key=?2",
                    params![account, key, kept.to_string()],
                )?;
            }
            _ => {}
        }
    }
    Ok(())
}
