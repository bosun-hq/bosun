//! Files that are only on this machine and belong in the storage of the account: those of threads from
//! before it joined, and generated images the storage did not take. Each waits in the database until the
//! account has it, so neither a restart nor a storage that is off for days loses one.

use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::Notify;
use tracing::{error, warn};

use crate::account_copies::file_reference;
use crate::engine::EngineShared;
use crate::files::FILE_BLOB_LIMIT;
use crate::s3_storage::S3StorageError;
use crate::thread_ops::{decrypt_blob_reference, BlobReference};
use crate::upgrade::DirectRouteTarget;

const FIRST_WAIT: Duration = Duration::from_secs(5);
/// Nothing tells when a storage is back, and one small request a minute finds out.
const LONGEST_WAIT: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(crate) struct BlobUploads {
    wake: Notify,
    /// Something changed that makes a refused file worth another try soon.
    restarted: AtomicBool,
    /// Files that the account got since the start, by thread and blob. Asking for one again sends nothing.
    sent: Mutex<HashSet<(String, String)>>,
}

#[derive(Debug, PartialEq, Eq)]
enum Pass {
    /// Nothing waits, or nothing can be sent before the next session.
    Over,
    /// The account did not take everything.
    Again,
}

fn wait_after(failures: u32) -> Duration {
    LONGEST_WAIT.min(FIRST_WAIT * 2u32.pow(failures.saturating_sub(1).min(10)))
}

pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let shared: Weak<EngineShared> = Arc::downgrade(shared);
    tokio::spawn(async move {
        let mut failures = 0;
        while let Some(strong) = shared.upgrade() {
            let uploads = Arc::clone(&strong.blob_uploads);
            if uploads.restarted.swap(false, Ordering::Relaxed) {
                failures = 0;
            }
            let pass = strong.send_waiting_blobs().await;
            drop(strong);
            match pass {
                Pass::Over => {
                    failures = 0;
                    uploads.wake.notified().await;
                }
                Pass::Again => {
                    failures += 1;
                    tokio::select! {
                        _ = uploads.wake.notified() => {}
                        _ = tokio::time::sleep(wait_after(failures)) => {}
                    }
                }
            }
        }
    });
}

impl EngineShared {
    /// Sends the files that wait, now. `restart` when the storage may be back.
    pub(crate) fn send_blobs(&self, restart: bool) {
        if restart {
            self.blob_uploads.restarted.store(true, Ordering::Relaxed);
        }
        self.blob_uploads.wake.notify_one();
    }

    /// Keeps files of a thread for the account until it has them.
    pub(crate) fn queue_blobs(&self, thread: &str, blobs: &[String]) {
        if blobs.is_empty() {
            return;
        }
        if let Err(err) = self.events.put_unsent_blobs(thread, blobs) {
            error!(%thread, error = %err, "failed to keep a file for the account");
        }
        self.send_blobs(false);
    }

    async fn send_waiting_blobs(&self) -> Pass {
        let pending = match self.events.unsent_blobs() {
            Ok(pending) if pending.is_empty() => return Pass::Over,
            Ok(pending) => pending,
            Err(err) => {
                error!(error = %err, "failed to read files for the account");
                return Pass::Again;
            }
        };
        // The next session starts another pass.
        let Some(scoped) = self.account_files_are_scoped() else {
            return Pass::Over;
        };
        let Some(backend) = self.blob_backend.lock().unwrap().clone() else {
            return Pass::Over;
        };
        let Some(account) = backend.storage_account() else {
            return Pass::Over;
        };
        let mut pass = Pass::Over;
        // Storages that do not answer now: the one of the account, or the user's own by its id.
        let mut away: HashSet<Option<String>> = HashSet::new();
        for (thread, blob) in pending {
            let forget = || {
                if let Err(err) = self.events.remove_unsent_blob(&thread, &blob) {
                    error!(%thread, error = %err, "failed to forget a file the account has");
                }
            };
            let Ok(reference) = serde_json::from_str::<BlobReference>(&blob) else {
                forget();
                continue;
            };
            let key = (thread.clone(), reference.blob.clone());
            if self.blob_uploads.sent.lock().unwrap().contains(&key) {
                // Someone asked for it just as it arrived there.
                forget();
                continue;
            }
            if away.contains(&reference.storage_id) {
                continue;
            }
            // It may belong to another account that this machine was in.
            let original = self.original_thread(&thread);
            if original == thread && !self.is_relay_thread(&thread) {
                continue;
            }
            match backend.publish_local_blob(&account, scoped.then_some(thread.as_str()), &reference).await {
                Ok(sent) => {
                    // Before it is forgotten, or a device that asks in between has it sent and announced twice.
                    if sent {
                        self.blob_uploads.sent.lock().unwrap().insert(key);
                    }
                    forget();
                    if sent {
                        // Devices that looked for it in vain look again.
                        let fields = Map::from_iter([("blob".to_owned(), json!(reference.blob))]);
                        self.emit_thread_frame(&original, "attachment_ready", fields);
                    }
                }
                Err(err @ S3StorageError::IntegrityFailed(_)) => {
                    error!(%thread, code = err.code(), "a damaged file cannot reach the account");
                    forget();
                }
                Err(err) => {
                    warn!(%thread, code = err.code(), "a file did not reach the account yet");
                    pass = Pass::Again;
                    // The others for the same storage would meet the same.
                    if reference.storage_id.is_some()
                        || err.is_retryable()
                        || matches!(err, S3StorageError::StorageUnavailable(_))
                    {
                        away.insert(reference.storage_id.clone());
                    }
                }
            }
        }
        pass
    }

    fn is_relay_thread(&self, thread: &str) -> bool {
        self.threads.lock().unwrap().get(thread).is_some_and(|state| state.route == DirectRouteTarget::Remote)
    }

    /// Opens a file of a message, or an artifact, from what this machine keeps. `path` names the message
    /// and the file in it, or the artifact twice, so a caller can reach nothing that the thread does not show.
    pub(crate) fn read_attachment(
        &self,
        route: DirectRouteTarget,
        thread: &str,
        path: &str,
    ) -> Result<Vec<u8>, &'static str> {
        let (item, id) = path.rsplit_once('/').ok_or("invalid_path")?;
        let record = self.events.latest_record_of_item(thread, item).map_err(|err| {
            error!(%thread, error = %err, "failed to read a message for its file");
            "unavailable"
        })?;
        let record: Value = serde_json::from_str(&record.ok_or("not_found")?).map_err(|_| "unavailable")?;
        let artifact = record["kind"] == "artifact" && item == id && record["data"]["fileKey"].is_string();
        let entry = if artifact {
            file_reference(&record["data"])
        } else {
            attachment_in(&record["data"], id).ok_or("not_found")?.clone()
        };
        let entry = &entry;
        let reference: BlobReference = serde_json::from_value(entry.clone()).map_err(|_| "unavailable")?;
        if reference.size > FILE_BLOB_LIMIT as u64 {
            return Err("too_large");
        }
        let backend = self.blob_backend.lock().unwrap().clone().ok_or("unavailable")?;
        let sealed = backend.local_blobs.get_ciphertext(&reference.blob).map_err(|err| {
            error!(%thread, error = %err, "failed to read a kept file");
            "unavailable"
        })?;
        let bytes = decrypt_blob_reference(&reference, &sealed.ok_or("not_found")?).map_err(|_| "unavailable")?;
        // Another device asks here when the storage did not have it.
        let kept_here = artifact || entry["writerLocal"] == true;
        if kept_here || reference.storage_id.is_none() && route == DirectRouteTarget::Remote {
            self.send_again(thread, entry, &reference.blob);
        }
        Ok(bytes)
    }

    fn send_again(&self, thread: &str, entry: &Value, blob: &str) {
        let copy = self.account_copy_of(thread);
        if copy.is_none() && !self.is_relay_thread(thread) {
            return;
        }
        let target = copy.as_deref().unwrap_or(thread);
        if self.blob_uploads.sent.lock().unwrap().contains(&(target.to_owned(), blob.to_owned())) {
            return;
        }
        self.queue_blobs(target, &[entry.to_string()]);
        // Someone looks at it now, so the waits start over.
        self.send_blobs(true);
    }
}

fn attachment_in<'a>(value: &'a Value, id: &str) -> Option<&'a Value> {
    match value {
        Value::Array(items) => items.iter().find_map(|item| attachment_in(item, id)),
        Value::Object(fields) if fields.get("id").is_some_and(|own| own == id) && fields.contains_key("fileKey") => {
            Some(value)
        }
        Value::Object(fields) => fields.values().find_map(|field| attachment_in(field, id)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_grow_to_a_minute() {
        let waits: Vec<u64> = (1..=9).map(|failures| wait_after(failures).as_secs()).collect();
        assert_eq!(waits, [5, 10, 20, 40, 60, 60, 60, 60, 60]);
        assert_eq!(wait_after(u32::MAX), LONGEST_WAIT);
    }

    #[test]
    fn only_a_file_of_the_message_is_found() {
        let data = json!({ "attachments": [{ "id": "att_1", "blob": "b", "fileKey": "k" }], "id": "att_2", "x": { "id": "att_3" } });
        assert_eq!(attachment_in(&data, "att_1").unwrap()["blob"], "b");
        assert!(attachment_in(&data, "att_2").is_none());
        assert!(attachment_in(&data, "att_3").is_none());
    }
}
