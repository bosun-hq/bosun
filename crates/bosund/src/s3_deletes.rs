//! Removes a deleted thread's files from the user's own S3 storage. What is left to remove is stored:
//! the storage may be out of reach, or its settings may not have arrived yet.

use chrono::Utc;
use rusqlite::{params, Transaction};
use serde_json::Value;
use std::sync::{Arc, Weak};
use std::time::Duration;
use tracing::{error, info};

use crate::engine::EngineShared;
use crate::s3_storage::{S3StorageError, UserS3Client};
use crate::store::{EventStore, StoreError};

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS s3_deletes (
  storage_id TEXT NOT NULL,
  file_key   TEXT NOT NULL,
  blob       TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  retry_at   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (storage_id, file_key, blob)
) WITHOUT ROWID;";

const RETRY_SECS: [i64; 6] = [5, 15, 60, 5 * 60, 15 * 60, 60 * 60];
const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_SLEEP: Duration = Duration::from_secs(60 * 60);

struct Object {
    storage_id: String,
    file_key: String,
    blob: String,
    attempts: usize,
}

fn objects_of(value: &Value, found: &mut Vec<(String, String, String)>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| objects_of(item, found)),
        Value::Object(fields) => {
            if let [Some(storage), Some(key), Some(blob)] =
                ["storageId", "fileKey", "blob"].map(|name| value[name].as_str().map(str::to_owned))
            {
                found.push((storage, key, blob));
            }
            fields.values().for_each(|field| objects_of(field, found));
        }
        _ => {}
    }
}

/// Queues the files that the thread's records name, or only those of `item`.
pub(crate) fn queue_in(tx: &Transaction<'_>, thread: &str, item: Option<&str>) -> Result<(), StoreError> {
    let mut found = Vec::new();
    let mut stmt = tx.prepare(
        "SELECT payload_json FROM records WHERE thread_id = ?1 AND payload_json LIKE '%\"storageId\"%'
         AND (?2 IS NULL OR json_extract(payload_json, '$.item') = ?2)",
    )?;
    let mut rows = stmt.query(params![thread, item])?;
    while let Some(row) = rows.next()? {
        objects_of(&serde_json::from_str::<Value>(&row.get::<_, String>(0)?)?["data"], &mut found);
    }
    for (storage, key, blob) in found {
        tx.execute(
            "INSERT OR IGNORE INTO s3_deletes (storage_id, file_key, blob) VALUES (?1, ?2, ?3)",
            params![storage, key, blob],
        )?;
    }
    Ok(())
}

impl EventStore {
    fn queue_s3_deletes(&self, thread: &str, item: &str) -> Result<(), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        queue_in(&tx, thread, Some(item))?;
        Ok(tx.commit()?)
    }

    fn due_s3_deletes(&self, now: i64) -> Result<Vec<Object>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT storage_id, file_key, blob, attempts FROM s3_deletes WHERE retry_at <= ?1 ORDER BY retry_at LIMIT 50",
        )?;
        let rows = stmt.query_map(params![now], |r| {
            Ok(Object { storage_id: r.get(0)?, file_key: r.get(1)?, blob: r.get(2)?, attempts: r.get(3)? })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn next_s3_delete(&self) -> Result<Option<i64>, StoreError> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row("SELECT min(retry_at) FROM s3_deletes", [], |r| r.get(0))?)
    }

    fn finish_s3_delete(&self, object: &Object, retry_at: Option<i64>) -> Result<(), StoreError> {
        let sql = match retry_at {
            None => "DELETE FROM s3_deletes WHERE storage_id = ?1 AND file_key = ?2 AND blob = ?3 AND ?4 IS NULL",
            Some(_) => "UPDATE s3_deletes SET attempts = attempts + 1, retry_at = ?4
                        WHERE storage_id = ?1 AND file_key = ?2 AND blob = ?3",
        };
        self.conn.lock().unwrap().execute(sql, params![object.storage_id, object.file_key, object.blob, retry_at])?;
        Ok(())
    }

    fn retry_s3_deletes_now(&self) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute("UPDATE s3_deletes SET retry_at = 0", [])?;
        Ok(())
    }
}

/// Removes queued files as they come due.
pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let changed = Arc::clone(&shared.s3_deletes_changed);
    let shared: Weak<EngineShared> = Arc::downgrade(shared);
    tokio::spawn(async move {
        loop {
            let sleep = {
                let Some(shared) = shared.upgrade() else {
                    return;
                };
                shared.remove_due_files().await.unwrap_or_else(|err| {
                    error!(error = %err, "failed to read the files to delete");
                    MAX_SLEEP
                })
            };
            tokio::select! {
                _ = changed.notified() => {}
                _ = tokio::time::sleep(sleep) => {}
            }
        }
    });
}

impl EngineShared {
    async fn remove_due_files(&self) -> Result<Duration, StoreError> {
        loop {
            let due = self.events.due_s3_deletes(Utc::now().timestamp_millis())?;
            if due.is_empty() {
                break;
            }
            for object in due {
                let retry_at = self.remove_file(&object).await.err().map(|reason| {
                    let wait = RETRY_SECS[object.attempts.min(RETRY_SECS.len() - 1)];
                    info!(storage = %object.storage_id, attempts = object.attempts + 1, reason, "file not deleted yet");
                    Utc::now().timestamp_millis() + wait * 1000
                });
                self.events.finish_s3_delete(&object, retry_at)?;
            }
        }
        let next = self.events.next_s3_delete()?;
        Ok(next.map_or(MAX_SLEEP, |at| {
            Duration::from_millis((at - Utc::now().timestamp_millis()).max(1000) as u64).min(MAX_SLEEP)
        }))
    }

    async fn remove_file(&self, object: &Object) -> Result<(), &'static str> {
        let config = self.user_s3.config_for_storage_id(&object.storage_id).ok_or("storage_unconfigured")?;
        let client = UserS3Client::new(config).map_err(|_| "invalid_config")?;
        let key = client.object_key(&object.file_key, &object.blob).map_err(|_| "invalid_key")?;
        client.delete_object(&key, TIMEOUT).await.map_err(|err: S3StorageError| err.code())
    }

    /// A deleted artifact leaves its files behind.
    pub(crate) fn remove_artifact_files(&self, thread: &str, item: &str) {
        if let Err(err) = self.events.queue_s3_deletes(thread, item) {
            error!(%thread, error = %err, "failed to queue the files of a deleted artifact");
        }
        self.s3_deletes_changed.notify_one();
    }

    /// The storage settings changed, so what failed before may work now.
    pub(crate) fn retry_s3_deletes(&self) {
        if let Err(err) = self.events.retry_s3_deletes_now() {
            error!(error = %err, "failed to retry the deletion of files");
        }
        self.s3_deletes_changed.notify_one();
    }
}
