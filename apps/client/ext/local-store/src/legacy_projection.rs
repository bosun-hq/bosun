use nsh_core::JsonValue;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::json;

const RECOVERY_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS legacy_outbox_recovery (
    account TEXT NOT NULL,
    id TEXT NOT NULL,
    draft TEXT NOT NULL,
    PRIMARY KEY (account, id)
) STRICT;";

/// The legacy projection stored the verified writer beside each thread, but not
/// the signed key statement that also names its account. Keep history for the
/// same verified device and roster. Mixed-account stores require a retained,
/// account-scoped metadata admission for each thread before it can be shown.
pub(crate) fn adopt(
    db: &Connection,
    account: &str,
    legacy: Option<&JsonValue>,
) -> rusqlite::Result<()> {
    let identity: Option<JsonValue> = db.query_row(
        "SELECT value FROM settings WHERE scope='local' AND owner='' AND key='device-identity-v0'",
        [], |row| super::projection::value(row, 0),
    ).optional()?;
    let snapshot: Option<JsonValue> = identity
        .as_ref()
        .and_then(|value| serde_json::from_str(value.as_str()?).ok());
    let device = legacy
        .and_then(|proof| proof["device"].as_str())
        .unwrap_or("");
    let same_device = !device.is_empty()
        && snapshot.is_some_and(|snapshot| {
            snapshot["account"].as_str() == Some(account)
                && snapshot["device"].as_str() == Some(device)
        });
    let writers: Vec<String> = legacy
        .map(|proof| serde_json::from_value(proof["writers"].clone()))
        .transpose()
        .map_err(|_| rusqlite::Error::InvalidQuery)?
        .unwrap_or_default();
    let writers = serde_json::to_string(&writers).map_err(|_| rusqlite::Error::InvalidQuery)?;
    // An ordinary sign-out already removed its projection and intentionally
    // retained its account-scoped draft text. These drafts alone are not a conflict.
    let mixed: bool = db.query_row(
        "SELECT EXISTS (SELECT 1 FROM settings WHERE
             (scope='account' AND owner<>?1 AND key NOT GLOB 'composer.draft.v1:*'
                  AND key NOT GLOB 'composer.draft.receipt.v1:*')
             OR (scope='local' AND key GLOB 'acct/v0/*' AND instr(key, 'acct/v0/' || ?1 || '/')<>1))
         OR EXISTS (SELECT 1 FROM thread_tombstones WHERE account<>?1)
         OR EXISTS (SELECT 1 FROM thread_deletion_cursor WHERE account<>?1)
         OR EXISTS (SELECT 1 FROM outbox WHERE json_extract(command, '$.account')<>?1
              OR (json_extract(command, '$.t')='cmd' AND json_extract(command, '$.from')<>?2))
         OR EXISTS (SELECT 1 FROM threads WHERE machine_id NOT IN (SELECT value FROM json_each(?3)))",
        params![account, device, writers], |row| row.get(0),
    )?;
    db.execute_batch(
        "CREATE TEMP TABLE legacy_hidden_threads (id TEXT PRIMARY KEY);
         CREATE TEMP TABLE legacy_held_outbox (id TEXT PRIMARY KEY);",
    )?;
    let hidden_threads = db.execute(
        "INSERT INTO legacy_hidden_threads SELECT t.id FROM threads t WHERE
             NOT ?2 OR t.machine_id NOT IN (SELECT value FROM json_each(?3))
             OR (?4 AND NOT EXISTS (
                 SELECT 1 FROM meta_envelopes e JOIN settings s ON
                     s.scope='account' AND s.owner=?1 AND s.value='true'
                     AND s.key='meta.read.v0:' || t.id || ':' || e.signature
                 WHERE e.thread_id=t.id))",
        params![account, same_device, writers, mixed],
    )?;
    db.execute(
        "INSERT INTO legacy_held_outbox SELECT o.id FROM outbox o WHERE o.command IS NOT NULL AND (
              NOT ?2 OR json_extract(o.command, '$.account')<>?1
              OR (json_extract(o.command, '$.t')='cmd' AND json_extract(o.command, '$.from') IS NOT ?3)
              OR json_extract(o.command, '$.thread') IN (SELECT id FROM legacy_hidden_threads)
              OR json_extract(o.command, '$.sourceThread') IN (SELECT id FROM legacy_hidden_threads)
              OR (?4 AND json_extract(o.command, '$.account') IS NOT ?1
                  AND json_extract(o.command, '$.from') IS NOT ?3))",
        params![account, same_device, device, mixed],
    )?;
    // Unattributed drafts remain encrypted in a separate table, with no route
    // into the active outbox or a different account's composer.
    db.execute_batch(RECOVERY_SCHEMA)?;
    db.execute(
        "INSERT OR IGNORE INTO legacy_outbox_recovery
         SELECT COALESCE(json_extract(o.command, '$.account'), ''), o.id, o.command
         FROM outbox o JOIN legacy_held_outbox h ON o.id=h.id",
        [],
    )?;
    if same_device {
        restore_owned_drafts(db, account)?;
    }
    db.execute_batch(
        "DELETE FROM outbox WHERE id IN (SELECT id FROM legacy_held_outbox);
         DELETE FROM history_stage WHERE thread_id IN (SELECT id FROM legacy_hidden_threads)
             OR thread_id NOT IN (SELECT id FROM threads);
         DELETE FROM attachment_cache WHERE id IN (SELECT a.id FROM attachments a
             JOIN legacy_hidden_threads h ON a.thread_id=h.id);
         DELETE FROM threads WHERE id IN (SELECT id FROM legacy_hidden_threads);
         DROP TABLE legacy_hidden_threads;
         DROP TABLE legacy_held_outbox;",
    )?;
    if !same_device || mixed || hidden_threads != 0 {
        db.execute_batch("DELETE FROM machines; DELETE FROM projects; DELETE FROM devices;")?;
    }
    // Replay counters and the monotonic wall clock survive even if a legacy
    // row could not be attributed. The verified enrollment may reuse its keys.
    Ok(())
}

fn restore_owned_drafts(db: &Connection, account: &str) -> rusqlite::Result<()> {
    // Unsendable text with a verified account and retained thread can use the
    // existing composer recovery UI. It carries no replay envelope or receipt.
    let mut select = db.prepare(
        "SELECT o.id, json_extract(o.command, '$.thread'), json_extract(o.command, '$.text')
         FROM outbox o JOIN legacy_held_outbox h ON h.id=o.id
         JOIN threads t ON t.id=json_extract(o.command, '$.thread')
         WHERE json_extract(o.command, '$.account')=?1 AND json_extract(o.command, '$.op')='send'
             AND json_type(o.command, '$.text')='text' AND length(json_extract(o.command, '$.text'))>0
             AND t.id NOT IN (SELECT id FROM legacy_hidden_threads) ORDER BY o.ordinal",
    )?;
    let drafts = select
        .query_map([account], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, thread, text) in drafts {
        let key = format!("composer.draft.v1:{thread}");
        let saved: Option<JsonValue> = db
            .query_row(
                "SELECT value FROM settings WHERE scope='account' AND owner=?1 AND key=?2",
                params![account, key],
                |row| super::projection::value(row, 0),
            )
            .optional()?;
        let mut draft = match saved {
            Some(value) if value.is_object() => value,
            Some(JsonValue::String(text)) => json!({"text": text}),
            _ => json!({"text": ""}),
        };
        let mut recoveries = draft["recoveries"].as_array().cloned().unwrap_or_default();
        recoveries.push(json!({"text": text, "receipt": format!("legacy-outbox:{id}")}));
        draft["recoveries"] = JsonValue::Array(recoveries);
        super::write_setting(db, "account", account, &key, draft)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
    }
    Ok(())
}

pub(crate) fn discard_recovery(db: &Connection, account: &str) -> rusqlite::Result<()> {
    db.execute_batch(RECOVERY_SCHEMA)?;
    db.execute(
        "DELETE FROM legacy_outbox_recovery WHERE account=?1",
        [account],
    )?;
    Ok(())
}
