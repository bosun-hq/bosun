mod artifact_storage;
#[cfg(target_os = "macos")]
mod desktop_instance;
mod connection;
mod legacy_projection;
mod model;
mod projection;
#[cfg(target_os = "macos")]
mod recovery;
mod session;
mod thread_deletion;

use model::Projection;
use nsh_core::{JsonValue, prelude::*};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::json;

static STORE: session::Store = session::Store::new();
const PROJECTION_ACCOUNT: &str = "projection-account-v0";

#[native_module("bosun/local-store")]
fn native(registry: &mut Registry) {
    registry.module::<LocalStore>();
}

#[module]
pub struct LocalStore;

#[module(name = "localStore")]
impl LocalStore {
    /// Discard an unreadable store after the user confirms loss of local data.
    pub async fn reset_unreadable() -> Result<(), String> {
        blocking(|| STORE.access(true, connection::open_default, |_| Ok(())))
            .await
            .map_err(|_| "Store worker stopped".to_owned())?
    }

    /// Back up this Mac's local data and reset its credentials after user confirmation.
    pub async fn backup_and_reset() -> Result<(), String> {
        #[cfg(target_os = "macos")]
        return blocking(|| STORE.recover(recovery::reset_default))
            .await
            .map_err(|_| "Store worker stopped".to_owned())?;
        #[cfg(not(target_os = "macos"))]
        Err("STORE_RECOVERY_UNSUPPORTED".into())
    }

    /// Claim the local projection before exposing it to an authenticated account.
    pub async fn bind_account(account: String, legacy: Option<JsonValue>) -> Result<bool, String> {
        if account.is_empty() {
            return Err("Missing account ID".into());
        }
        run(move |db| bind_account(db, &account, legacy.as_ref()).map_err(|_| "Could not bind account data".into())).await
    }

    /// Purge the projection and account settings. Ordinary sign-out keeps account-scoped draft text.
    pub async fn purge_account(account: String, discard_drafts: Option<bool>, replacement_account: Option<String>) -> Result<(), String> {
        if account.is_empty() || replacement_account.as_ref().is_some_and(|next| next.is_empty() || next == &account) {
            return Err("Missing account ID".into());
        }
        run(move |db| {
            purge_account(db, &account, discard_drafts.unwrap_or(false), replacement_account.as_deref())
                .map_err(|_| "Could not purge account data".into())
        })
        .await
    }

    /// Load the account replay cursor and the durable tombstone index.
    pub async fn thread_deletion_state(account: String) -> Result<JsonValue, String> {
        run(move |db| thread_deletion::state(db, &account).map_err(|_| "Could not read deletion state".into())).await
    }

    /// Atomically install verified markers, retire local data, and advance replay.
    pub async fn commit_thread_deletions(account: String, commit: JsonValue) -> Result<(), String> {
        let commit = serde_json::from_value(commit).map_err(|_| "Invalid thread deletion update")?;
        run(move |db| thread_deletion::commit(db, &account, commit).map_err(|_| "Could not commit deletion state".into())).await
    }

    /// Apply decrypted, validated relay data and its cursors together.
    pub async fn apply_projection(batch: JsonValue) -> Result<(), String> {
        update(batch, false).await
    }

    /// Replace the projection with a complete snapshot and tail.
    pub async fn refresh_projection(batch: JsonValue) -> Result<(), String> {
        update(batch, true).await
    }

    /// Check an authenticated frame and commit its replay state before returning.
    pub async fn accept_frame(
        thread: String,
        author: String,
        boot: String,
        n: f64,
        at: f64,
        now: f64,
    ) -> Result<String, String> {
        for value in [n, at, now] {
            if !(0.0..=9_007_199_254_740_991.0).contains(&value) || value.fract() != 0.0 {
                return Err("Invalid frame counter or timestamp".into());
            }
        }
        run(move |db| {
            accept_frame(db, &thread, &author, &boot, n as i64, at as i64, now as i64)
                .map(str::to_owned)
                .map_err(|_| "Could not save frame replay state".into())
        })
        .await
    }

    pub async fn list_threads() -> Result<JsonValue, String> {
        run(|db| {
            projection::rows(db, "SELECT id, machine_id, project_id, header, unread, pinned, archived
                FROM threads ORDER BY archived, pinned DESC, id", [], |row| Ok(json!({
                "id": row.get::<_, String>(0)?, "machineId": row.get::<_, String>(1)?,
                "projectId": row.get::<_, Option<String>>(2)?, "header": projection::value(row, 3)?,
                "unread": row.get::<_, i64>(4)?, "pinned": row.get::<_, bool>(5)?,
                "archived": row.get::<_, bool>(6)?,
            }))).map(JsonValue::Array).map_err(|_| "Could not list threads".into())
        }).await
    }

    pub async fn get_thread(thread_id: String) -> Result<JsonValue, String> {
        run(move |db| {
            let mut stmt = db.prepare_cached(
                "SELECT id, machine_id, project_id, header, unread, pinned, archived FROM threads WHERE id=?1",
            ).map_err(|_| "Could not read thread")?;
            stmt.query_row([&thread_id], |row| Ok(json!({
                "id": row.get::<_, String>(0)?, "machineId": row.get::<_, String>(1)?,
                "projectId": row.get::<_, Option<String>>(2)?, "header": projection::value(row, 3)?,
                "unread": row.get::<_, i64>(4)?, "pinned": row.get::<_, bool>(5)?,
                "archived": row.get::<_, bool>(6)?,
            }))).optional().map(|v| v.unwrap_or(JsonValue::Null))
            .map_err(|_| "Could not read thread".into())
        }).await
    }

    pub async fn thread_state(
        thread_id: String,
        include_meta_proofs: Option<bool>,
        metadata_account: Option<String>,
    ) -> Result<JsonValue, String> {
        run(move |db| {
            let cursors = projection::rows(db, "SELECT epoch, seq, head_hash, frame_key FROM cursors WHERE thread_id=?1 ORDER BY epoch",
                [&thread_id], |row| Ok(json!({"epoch": row.get::<_, i64>(0)?, "seq": row.get::<_, i64>(1)?, "headHash": row.get::<_, Option<String>>(2)?, "frameKey": row.get::<_, Option<String>>(3)?})));
            let meta = projection::rows(db, "SELECT field, value, wall, counter, device FROM meta WHERE thread_id=?1 ORDER BY field",
                [&thread_id], |row| Ok(json!({
                    "field": row.get::<_, String>(0)?, "value": projection::value(row, 1)?,
                    "hlc": {"wall": row.get::<_, i64>(2)?, "n": row.get::<_, i64>(3)?, "dev": row.get::<_, String>(4)?}
                })));
            let mut state = json!({
                "cursors": cursors.map_err(|_| "Could not read thread cursors")?,
                "meta": meta.map_err(|_| "Could not read thread metadata")?,
            });
            if include_meta_proofs.unwrap_or(false) {
                let search_archive: Option<bool> = db.query_row(
                    "SELECT archived FROM search_archive_flags WHERE thread_id=?1",
                    [&thread_id], |row| row.get(0),
                ).optional().map_err(|_| "Could not read the thread search archive flag")?;
                state["searchArchive"] = json!(search_archive);
                let envelopes = projection::rows(db, "SELECT envelope FROM meta_envelopes WHERE thread_id=?1",
                    [&thread_id], |row| projection::value(row, 0))
                    .map_err(|_| "Could not read thread metadata proofs")?;
                state["metaEnvelopes"] = JsonValue::Array(envelopes);
                if let Some(account) = metadata_account {
                    let prefix = format!("meta.read.v0:{thread_id}:");
                    let admitted = projection::rows(db, "SELECT e.signature FROM meta_envelopes e
                        JOIN settings s ON s.scope='account' AND s.owner=?2 AND s.key=?3 || e.signature
                        WHERE e.thread_id=?1", params![thread_id, account, prefix], |row| row.get::<_, String>(0).map(JsonValue::String))
                        .map_err(|_| "Could not read metadata clock admissions")?;
                    state["admittedReadProofs"] = JsonValue::Array(admitted);
                }
            }
            Ok(state)
        }).await
    }

    /// Newest first, using an exclusive {epoch, seq, itemId} cursor.
    pub async fn timeline(
        thread_id: String,
        before: JsonValue,
        limit: i32,
        visible_only: Option<bool>,
    ) -> Result<JsonValue, String> {
        let before: Option<projection::TimelineCursor> =
            serde_json::from_value(before).map_err(|_| "Invalid timeline cursor")?;
        run(move |db| {
            projection::timeline(
                db,
                &thread_id,
                before,
                limit.into(),
                visible_only.unwrap_or(false),
            )
            .map(JsonValue::Array)
            .map_err(|_| "Could not read timeline".into())
        })
        .await
    }

    /// Oldest first, using an exclusive {epoch, seq, itemId} cursor.
    pub async fn timeline_after(
        thread_id: String,
        after: JsonValue,
        limit: i32,
        visible_only: Option<bool>,
    ) -> Result<JsonValue, String> {
        let after: projection::TimelineCursor =
            serde_json::from_value(after).map_err(|_| "Invalid timeline cursor")?;
        run(move |db| {
            projection::timeline_after(
                db,
                &thread_id,
                after,
                limit.into(),
                visible_only.unwrap_or(false),
            )
            .map(JsonValue::Array)
            .map_err(|_| "Could not read timeline".into())
        })
        .await
    }

    /// Read the current item and up to limit neighbors on either side.
    pub async fn timeline_around(
        thread_id: String,
        item_id: String,
        limit: i32,
        visible_only: Option<bool>,
    ) -> Result<JsonValue, String> {
        run(move |db| {
            projection::timeline_around(
                db,
                &thread_id,
                &item_id,
                limit.into(),
                visible_only.unwrap_or(false),
            )
            .map_err(|_| "Could not locate timeline item".into())
        })
        .await
    }

    pub async fn search_thread(
        thread_id: String,
        query: String,
        limit: i32,
    ) -> Result<JsonValue, String> {
        run(move |db| {
            projection::search(db, &query, Some(&thread_id), limit.into(), true)
                .map(JsonValue::Array)
                .map_err(|_| "Could not search records".into())
        })
        .await
    }

    /// Search all active threads. Pass true to also include archived threads.
    pub async fn search(
        query: String,
        limit: i32,
        include_archived: Option<bool>,
    ) -> Result<JsonValue, String> {
        run(move |db| {
            projection::search(
                db,
                &query,
                None,
                limit.into(),
                include_archived.unwrap_or(false),
            )
            .map(JsonValue::Array)
            .map_err(|_| "Could not search records".into())
        })
        .await
    }

    pub async fn directory() -> Result<JsonValue, String> {
        run(|db| {
            let mut directory = serde_json::Map::new();
            for (name, query) in [
                ("devices", "SELECT id, value FROM devices ORDER BY id"),
                ("machines", "SELECT id, value FROM machines ORDER BY id"),
                ("projects", "SELECT id, value FROM projects ORDER BY id"),
            ] {
                let entries = projection::rows(db, query, [], |row| {
                    Ok(json!({
                        "id": row.get::<_, String>(0)?, "value": projection::value(row, 1)?,
                    }))
                })
                .map_err(|_| "Could not read the directory")?;
                directory.insert(name.into(), JsonValue::Array(entries));
            }
            Ok(JsonValue::Object(directory))
        })
        .await
    }

    pub async fn attachment(id: String) -> Result<JsonValue, String> {
        run(move |db| {
            db.query_row("SELECT a.thread_id, a.metadata, c.path, a.file_key FROM attachments a
            LEFT JOIN attachment_cache c ON c.id=a.id AND c.file_key=a.file_key WHERE a.id=?1",
            [id], |row| Ok(json!({
                "threadId": row.get::<_, String>(0)?, "metadata": projection::value(row, 1)?,
                "cachePath": row.get::<_, Option<String>>(2)?, "fileKey": row.get::<_, String>(3)?,
            }))).optional().map(|row| row.unwrap_or_default())
            .map_err(|_| "Could not read the attachment".into())
        })
        .await
    }

    /// Store or clear the local path after caching an attachment.
    pub async fn set_attachment_cache(id: String, path: Option<String>) -> Result<(), String> {
        run(move |db| {
            if let Some(path) = path {
                let count = db.execute("INSERT INTO attachment_cache SELECT id, file_key, ?2 FROM attachments WHERE id=?1
                    ON CONFLICT(id) DO UPDATE SET file_key=excluded.file_key, path=excluded.path",
                    params![id, path]).map_err(|_| "Could not save the attachment cache path")?;
                if count == 0 {
                    return Err("Attachment does not exist".into());
                }
            } else {
                db.execute("DELETE FROM attachment_cache WHERE id=?1", [id])
                    .map_err(|_| "Could not clear the attachment cache path")?;
            }
            Ok(())
        }).await
    }

    /// Pass null for device-local settings.
    pub async fn get_setting(account_id: Option<String>, key: String) -> Result<JsonValue, String> {
        let (scope, owner) = setting_scope(account_id)?;
        run(move |db| {
            db.query_row(
                "SELECT value FROM settings WHERE scope=?1 AND owner=?2 AND key=?3",
                params![scope, owner, key],
                |row| projection::value(row, 0),
            )
            .optional()
            .map(|value| value.unwrap_or_default())
            .map_err(|_| "Could not read the setting".into())
        })
        .await
    }

    pub async fn set_setting(
        account_id: Option<String>,
        key: String,
        value: JsonValue,
    ) -> Result<(), String> {
        let (scope, owner) = setting_scope(account_id)?;
        run(move |db| write_setting(db, scope, &owner, &key, value)).await
    }

    pub async fn enqueue(id: String, command: JsonValue) -> Result<(), String> {
        run(move |db| enqueue(db, &id, command)).await
    }

    pub async fn pending_commands(limit: i32) -> Result<JsonValue, String> {
        run(move |db| pending_commands(db, limit.into()).map(JsonValue::Array)).await
    }

    /// Call after the relay acknowledges this ID. Repeated acknowledgments are safe.
    pub async fn acknowledge(id: String) -> Result<(), String> {
        run(move |db| acknowledge(db, &id)).await
    }

    /// Reads persisted `{ local, session }` storage maps for one artifact and updates its LRU timestamp.
    pub async fn get_artifact_storage(
        account: String,
        artifact_id: String,
        now: f64,
    ) -> Result<JsonValue, String> {
        if !(0.0..=9_007_199_254_740_991.0).contains(&now) || now.fract() != 0.0 {
            return Err("Invalid timestamp".into());
        }
        run(move |db| artifact_storage::get(db, &account, &artifact_id, now as i64)).await
    }

    /// Persists one area (`local` or `session`) of an artifact's storage shim, enforcing 5 MiB per-area and 2 MiB LRU caps.
    pub async fn set_artifact_storage(
        account: String,
        artifact_id: String,
        area: String,
        data_json: String,
        now: f64,
    ) -> Result<JsonValue, String> {
        if !(0.0..=9_007_199_254_740_991.0).contains(&now) || now.fract() != 0.0 {
            return Err("Invalid timestamp".into());
        }
        run(move |db| artifact_storage::set(db, &account, &artifact_id, &area, &data_json, now as i64))
            .await
    }

    /// Deletes persisted storage for one artifact.
    pub async fn delete_artifact_storage(
        account: String,
        artifact_id: String,
    ) -> Result<(), String> {
        run(move |db| artifact_storage::delete(db, &account, &artifact_id)).await
    }
}

fn projection_account(db: &Connection) -> rusqlite::Result<Option<String>> {
    let raw: Option<String> = db.query_row(
        "SELECT value FROM settings WHERE scope='local' AND owner='' AND key=?1",
        [PROJECTION_ACCOUNT], |row| row.get(0),
    ).optional()?;
    raw.map(|value| serde_json::from_str(&value).map_err(|_| rusqlite::Error::InvalidQuery)).transpose()
}

fn bind_account(db: &mut Connection, account: &str, legacy: Option<&JsonValue>) -> rusqlite::Result<bool> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some(owner) = projection_account(&tx)? {
        return Ok(owner == account);
    }
    legacy_projection::adopt(&tx, account, legacy)?;
    assign_projection(&tx, account)?;
    tx.commit()?;
    // Restore WAL mode if an earlier `purge_account` switched this live handle to DELETE.
    let _ = db.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA journal_size_limit = 33554432;",
    );
    Ok(true)
}

fn assign_projection(db: &Connection, account: &str) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO settings VALUES ('local', '', ?1, ?2)",
        params![PROJECTION_ACCOUNT, json!(account).to_string()],
    )?;
    Ok(())
}

fn clear_projection(db: &Connection) -> rusqlite::Result<()> {
    // The desktop projection, directory and outbox belong to a single
    // enrollment slot. Thread-owned tables and their indexes cascade.
    db.execute_batch(
        "DELETE FROM history_stage;
         DELETE FROM attachment_cache;
         DELETE FROM threads;
         INSERT INTO search(search) VALUES('optimize');
         INSERT INTO search_short(search_short) VALUES('optimize');
         DELETE FROM outbox;
         DELETE FROM devices;
         DELETE FROM machines;
         DELETE FROM projects;
         DELETE FROM frame_counters;
         DELETE FROM frame_clock;",
    )
}

fn purge_account(db: &mut Connection, account: &str, discard_drafts: bool, replacement_account: Option<&str>) -> rusqlite::Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if projection_account(&tx)?.is_some_and(|owner| owner != account) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    clear_projection(&tx)?;
    tx.execute(
        "DELETE FROM settings WHERE (scope='account' AND owner=?1
            AND (?2 OR (key NOT GLOB 'composer.draft.v1:*' AND key NOT GLOB 'composer.draft.receipt.v1:*')))
          OR (scope='local' AND (key IN ('draft', 'device-identity-v0', 'account-profile-v0', 'projection-account-v0')
            OR instr(key, 'acct/v0/' || ?1 || '/')=1
            OR instr(key, 'pair-invitation-')=1))",
        params![account, discard_drafts],
    )?;
    // A later enrollment can read its text and original outcome, but cannot reuse the retired key.
    tx.execute(
        "UPDATE settings SET value=json_remove(value, '$.command.replay')
         WHERE scope='account' AND owner=?1 AND key GLOB 'composer.draft.receipt.v1:*'",
        [account],
    )?;
    tx.execute("DELETE FROM thread_tombstones WHERE account=?1", [account])?;
    tx.execute("DELETE FROM thread_deletion_cursor WHERE account=?1", [account])?;
    artifact_storage::purge_account(&tx, account)?;
    if discard_drafts {
        legacy_projection::discard_recovery(&tx, account)?;
    }
    if let Some(next) = replacement_account {
        // The reservation and disappearance of the old snapshot are one durable operation.
        assign_projection(&tx, next)?;
    }
    tx.commit()?;
    // SQLite checkpoints and removes WAL sidecars when switching to rollback
    // journaling. Keep the device database and its existing credential.
    let mode: String = db.query_row("PRAGMA journal_mode=DELETE", [], |row| row.get(0))?;
    if mode != "delete" {
        return Err(rusqlite::Error::ExecuteReturnedResults);
    }
    // In rollback DELETE mode, restore `synchronous = FULL` for crash safety.
    db.execute_batch("PRAGMA synchronous=FULL;")?;
    Ok(())
}

fn accept_frame(
    db: &mut Connection,
    thread: &str,
    author: &str,
    boot: &str,
    n: i64,
    at: i64,
    now: i64,
) -> rusqlite::Result<&'static str> {
    const MAX_AGE_MS: i64 = 120_000;
    const MAX_FUTURE_MS: i64 = 30_000;
    const MAX_BOOTS: i64 = 16;

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if thread_deletion::is_deleted(&tx, thread)? {
        return Ok("stale_frame");
    }
    let effective_now: i64 = tx.prepare_cached(
        "INSERT INTO frame_clock (id, wall) VALUES (1, ?1)
         ON CONFLICT (id) DO UPDATE SET wall=max(frame_clock.wall, excluded.wall)
         RETURNING wall",
    )?.query_row([now], |row| row.get(0))?;
    let earliest = effective_now - MAX_AGE_MS;
    // Keep a boot at the exact expiry boundary. Persist the floor even when the
    // frame is rejected, so a later clock correction cannot undo the eviction.
    tx.prepare_cached(
        "DELETE FROM frame_counters WHERE thread=?1 AND author=?2 AND signed_at < ?3",
    )?.execute(params![thread, author, earliest])?;
    let result = if at < earliest || at - effective_now > MAX_FUTURE_MS {
        "stale_frame"
    } else {
        let previous: Option<(i64, i64)> = tx
            .prepare_cached(
                "SELECT counter, signed_at FROM frame_counters WHERE thread=?1 AND author=?2 AND boot=?3",
            )?
            .query_row(params![thread, author, boot], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?;
        if previous.is_some_and(|(high_n, high_at)| n <= high_n || at < high_at) {
            "replay"
        } else if previous.is_none()
            && tx.prepare_cached(
                "SELECT count(*) FROM frame_counters WHERE thread=?1 AND author=?2",
            )?.query_row(params![thread, author], |row| row.get::<_, i64>(0))? >= MAX_BOOTS
        {
            "too_many_boots"
        } else {
            tx.prepare_cached(
                "INSERT INTO frame_counters (thread, author, boot, counter, signed_at) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (thread, author, boot) DO UPDATE SET counter=excluded.counter, signed_at=excluded.signed_at",
            )?.execute(params![thread, author, boot, n, at])?;
            "accepted"
        }
    };
    tx.commit()?;
    Ok(result)
}

fn setting_scope(account_id: Option<String>) -> Result<(&'static str, String), String> {
    match account_id {
        Some(id) if id.is_empty() => Err("Missing account ID".into()),
        Some(id) => Ok(("account", id)),
        None => Ok(("local", String::new())),
    }
}

fn write_setting(
    db: &Connection,
    scope: &str,
    owner: &str,
    key: &str,
    value: JsonValue,
) -> Result<(), String> {
    let value = if scope == "account" {
        let Some(kept) = thread_deletion::scrub_setting(db, owner, key, value)
            .map_err(|_| "Could not check the thread deletion fence")? else { return Ok(()); };
        kept
    } else { value };
    db.execute(
        "INSERT INTO settings VALUES (?1,?2,?3,?4)
        ON CONFLICT(scope,owner,key) DO UPDATE SET value=excluded.value",
        params![scope, owner, key, value.to_string()],
    )
    .map(|_| ())
    .map_err(|_| "Could not write the setting".into())
}

fn enqueue(db: &Connection, id: &str, command: JsonValue) -> Result<(), String> {
    if id.is_empty() {
        return Err("Missing command ID".into());
    }
    if command["op"].as_str() != Some("scratch_remove") {
        for thread in [command["thread"].as_str(), command["sourceThread"].as_str()].into_iter().flatten() {
            if thread_deletion::is_deleted(db, thread).map_err(|_| "Could not check the thread deletion fence")? {
                return Err("Thread was deleted".into());
            }
        }
    }
    db.execute(
        "INSERT INTO outbox(id, command) VALUES (?1,?2) ON CONFLICT(id) DO NOTHING",
        params![id, command.to_string()],
    )
    .map(|_| ())
    .map_err(|_| "Could not enqueue the command".into())
}

fn pending_commands(db: &Connection, limit: i64) -> Result<Vec<JsonValue>, String> {
    projection::rows(
        db,
        "SELECT id, command FROM outbox WHERE command IS NOT NULL ORDER BY ordinal LIMIT ?1",
        [limit.clamp(1, 200)],
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?, "command": projection::value(row, 1)?,
            }))
        },
    )
    .map_err(|_| "Could not list pending commands".into())
}

fn acknowledge(db: &Connection, id: &str) -> Result<(), String> {
    db.execute("UPDATE outbox SET command=NULL WHERE id=?1", [id])
        .map(|_| ())
        .map_err(|_| "Could not acknowledge the command".into())
}

async fn update(batch: JsonValue, refresh: bool) -> Result<(), String> {
    let batch: Projection =
        serde_json::from_value(batch).map_err(|_| "Invalid relay projection")?;
    run(move |db| projection::apply(db, batch, refresh)).await
}

async fn run<T: Send + 'static>(
    operation: impl FnOnce(&mut Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    blocking(move || STORE.access(false, connection::open_default, operation))
        .await
        .map_err(|_| "Store worker stopped".to_owned())?
}

#[cfg(test)]
mod tests;
