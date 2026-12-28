//! Snapshots of threads in an account (§7). A new device starts at the last one instead of reading the
//! whole history. A snapshot opens a new epoch, and the key of the thread stays the same.

use chrono::Utc;
use serde_json::{json, Value};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::Notify;
use tracing::{error, info, warn};

use crate::crypto::{b64u, build_record, canonical_bytes, from_b64u_fixed};
use crate::engine::EngineShared;
use crate::protocol::{RecordBody, MAX_ENVELOPE_BYTES};
use crate::record_projection::{batches, RecordProjection};
use crate::thread_grants::{opening_record, ThreadKey};
use crate::thread_metadata::{verified, Context, Head, Keys, MetadataReader};
use crate::thread_ops::{BlobReference, MAX_BLOB_PLAINTEXT_BYTES};
use crate::upgrade::{DirectRouteTarget, RemoteRelayStatus};

const RECORDS: u64 = 2_000;
const AGE_MS: i64 = 24 * 60 * 60 * 1000;
const CHECK_EVERY: Duration = Duration::from_secs(30);
const STATE_PARTS: usize = 16;
const META_PARTS: usize = 4;
/// Room for a later header with longer numbers.
const BUDGET: usize = MAX_ENVELOPE_BYTES - 1024;
const TOO_LARGE: &str = "snapshot_too_large";

#[derive(Default)]
pub(crate) struct Snapshots {
    connected: Notify,
    pub(crate) metadata: MetadataReader,
}

/// The end of a thread that the relay has confirmed.
pub(crate) struct Position {
    pub(crate) epoch: u64,
    pub(crate) seq: u64,
    pub(crate) hash: String,
    pub(crate) key: ThreadKey,
    pub(crate) keys: Keys,
}

impl Position {
    pub(crate) fn is_at(&self, epoch: u64, seq: u64, key: &ThreadKey) -> bool {
        (self.epoch, self.seq, &self.key.id) == (epoch, seq, &key.id)
    }
}

pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let weak: Weak<EngineShared> = Arc::downgrade(shared);
    let snapshots = Arc::clone(&shared.snapshots);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = snapshots.connected.notified() => {}
                _ = tokio::time::sleep(CHECK_EVERY) => {}
            }
            let Some(shared) = weak.upgrade() else { return };
            shared.write_snapshots().await;
        }
    });
}

fn is_due(epoch: u64, seq: u64, opened_at: i64, now: i64) -> bool {
    let records = if epoch == 0 { seq } else { seq - 1 };
    records >= RECORDS || (records > 0 && now - opened_at >= AGE_MS)
}

impl EngineShared {
    pub(crate) fn snapshots_connected(&self) {
        self.snapshots.connected.notify_one();
    }

    async fn write_snapshots(self: &Arc<Self>) {
        let synced: Vec<String> = self.threads.lock().unwrap().iter()
            .filter(|(_, state)| state.route == DirectRouteTarget::Remote).map(|(id, _)| id.clone()).collect();
        for thread in synced.into_iter().chain(self.account_copy_ids()) {
            // An older relay cannot show that metadata is complete.
            let can_read = self.remote_relay.lock().unwrap().as_ref().is_some_and(|relay| {
                matches!(&*relay.status_rx().borrow(), RemoteRelayStatus::Connected { welcome, .. } if welcome.meta_resume)
            });
            if !can_read {
                return;
            }
            match self.write_snapshot(&thread).await {
                Ok(Some(epoch)) => info!(%thread, epoch, "wrote a snapshot of a thread"),
                Ok(None) => {}
                Err(err) => warn!(%thread, error = %err, "a snapshot waits"),
            }
        }
    }

    /// None if nothing is to be done now.
    async fn write_snapshot(self: &Arc<Self>, thread: &str) -> Result<Option<u64>, String> {
        let text = |err: crate::store::StoreError| err.to_string();
        let Some(head) = self.events.head(thread).map_err(text)? else { return Ok(None) };
        let opened_at = self.events.opened_at(thread, head.epoch).map_err(text)?.unwrap_or(i64::MAX);
        if !is_due(head.epoch, head.seq, opened_at, Utc::now().timestamp_millis())
            || self.events.uplink_cursor(thread).map_err(text)? != Some((head.epoch, head.seq))
        {
            return Ok(None);
        }
        let position = |shared: &Self| shared.snapshot_position(thread, &head.record_hash);
        let (Some(at), Some(list)) = (position(self), self.account_list.lock().unwrap().clone()) else {
            return Ok(None);
        };
        if (at.epoch, at.seq) != (head.epoch, head.seq) || list.require_open().is_err() {
            return Ok(None);
        }
        let context = Context { list: &list, keys: &at.keys, epoch: at.epoch };
        let relay = Head { thread, epoch: at.epoch, seq: at.seq, hash: &at.hash };
        let Some(mut proofs) = self.read_thread_metadata(&relay, &context).await else {
            return Err("the metadata cannot be read completely".to_owned());
        };

        let (shared, id) = (Arc::clone(self), thread.to_owned());
        let (items, earlier) = tokio::task::spawn_blocking(move || shared.project_records(&id))
            .await.map_err(|err| err.to_string())??;
        let backend = self.blob_backend.lock().unwrap().clone().ok_or("no storage")?;
        let scope = self.account_files_are_scoped().ok_or("no session")?.then_some(thread);
        for meta in earlier {
            if let Some(inline) = meta["inline"].as_array() {
                proofs.extend(inline.iter().cloned());
            }
            for part in meta["parts"].as_array().into_iter().flatten() {
                let part: BlobReference = serde_json::from_value(part.clone()).map_err(|err| err.to_string())?;
                let part = backend.download_attachment_blob(scope, &part).await.map_err(|err| err.to_string())?;
                proofs.extend(serde_json::from_slice::<Vec<Value>>(&part).map_err(|err| err.to_string())?);
            }
        }
        let proofs = encoded(&verified(&proofs, thread, &context))?;
        let count = items.len() as u64;
        let hash = from_b64u_fixed::<32>(&at.hash).map_err(|err| err.to_string())?;
        let build = |state: Value, meta: Value| opening_record(at.epoch, at.seq, &hash, count, state, meta);
        let fits = |body: &RecordBody| {
            build_record(thread, at.epoch + 1, 1, &hash, body, &at.key.id, &at.key.secret, &self.identity, None)
                .ok().and_then(|(envelope, _)| serde_json::to_vec(&envelope).ok()).is_some_and(|raw| raw.len() <= BUDGET)
        };

        let state_parts = batches(&items, MAX_BLOB_PLAINTEXT_BYTES, STATE_PARTS);
        let meta_parts = batches(&proofs, MAX_BLOB_PLAINTEXT_BYTES, META_PARTS);
        let mut opener = None;
        if let (Some(state_parts), Some(meta_parts)) = (state_parts, meta_parts) {
            let bytes: usize = state_parts.iter().map(Vec::len).sum();
            let inline = |parts: &[Vec<u8>]| match parts {
                [] => Some(json!({ "inline": [] })),
                [part] if part.len() <= BUDGET => Some(json!({ "inline": serde_json::from_slice::<Value>(part).ok()? })),
                _ => None,
            };
            let (state, meta) = (inline(&state_parts), inline(&meta_parts));
            if let (Some(state), Some(meta)) = (&state, &meta) {
                opener = Some(build(state.clone(), meta.clone())).filter(fits);
            }
            // The parts are stored before anything names them.
            let store = |parts: Vec<Vec<u8>>| {
                let backend = Arc::clone(&backend);
                async move {
                    let mut references = Vec::new();
                    for part in parts {
                        references.push(backend.store_snapshot_part(scope, &part).await.map_err(|err| err.to_string())?);
                    }
                    Ok::<_, String>(references)
                }
            };
            if opener.is_none() {
                let no_state = state_parts.is_empty();
                let state = if no_state { json!({ "inline": [] }) } else {
                    json!({ "parts": store(state_parts).await?, "items": count, "bytes": bytes })
                };
                opener = meta.map(|meta| build(state.clone(), meta)).filter(fits);
                if opener.is_none() {
                    opener = Some(build(state, json!({ "parts": store(meta_parts).await? }))).filter(fits);
                }
            }
        }
        let too_large = opener.is_none();
        let opener = opener.unwrap_or_else(|| build(json!({ "carry": true }), json!({ "inline": [] })));

        let current = self.account_list.lock().unwrap().as_ref().and_then(|list| list.head());
        if current != list.head() || !self.append_snapshot(thread, &at, &opener, too_large)? {
            return Ok(None);
        }
        Ok(Some(at.epoch + 1))
    }

    /// The items of a thread as its clients have them, encoded, and the metadata of earlier snapshots.
    fn project_records(&self, thread: &str) -> Result<(Vec<Vec<u8>>, Vec<Value>), String> {
        let mut projection = RecordProjection::default();
        let mut earlier = Vec::new();
        for page in self.events.record_pages(thread) {
            for record in page.map_err(|err| err.to_string())? {
                let mut body: RecordBody = serde_json::from_str(&record.payload_json).map_err(|err| err.to_string())?;
                if body.kind == "snapshot" {
                    earlier.push(body.data["meta"].take());
                } else {
                    self.use_account_ids(DirectRouteTarget::Remote, &mut body.data);
                    projection.apply(body);
                }
            }
        }
        Ok((encoded(&projection.items())?, earlier))
    }

    fn snapshot_position(&self, thread: &str, hash: &str) -> Option<Position> {
        if let Some(position) = self.account_copy_position(thread, hash) {
            return Some(position);
        }
        let threads = self.threads.lock().unwrap();
        let state = threads.get(thread).filter(|state| state.route == DirectRouteTarget::Remote)?;
        let keys = self.thread_keys.all(thread, state);
        Some(Position {
            epoch: state.epoch,
            seq: state.seq,
            hash: hash.to_owned(),
            key: ThreadKey { id: state.key_id.clone(), secret: state.thread_key },
            keys: keys.into_iter().map(|(from, key)| (key.id, (from, key.secret))).collect(),
        })
    }

    /// Opens the next epoch, unless the thread went on or got a new key since the snapshot was made.
    fn append_snapshot(&self, thread: &str, at: &Position, opener: &RecordBody, too_large: bool) -> Result<bool, String> {
        if self.is_account_copy(thread) {
            return self.append_snapshot_to_copy(thread, at, opener);
        }
        let mut threads = self.threads.lock().unwrap();
        let Some(state) = threads.get_mut(thread) else { return Ok(false) };
        let key = ThreadKey { id: state.key_id.clone(), secret: state.thread_key };
        if !at.is_at(state.epoch, state.seq, &key) || b64u(&state.last_hash) != at.hash {
            return Ok(false);
        }
        state.epoch += 1;
        state.seq = 0;
        if let Err(err) = self.emit_thread_record_locked(thread, state, opener) {
            state.epoch = at.epoch;
            state.seq = at.seq;
            return Err(err);
        }
        if too_large {
            let notice = RecordBody {
                item: format!("snapshot-notice:{}", state.epoch),
                kind: "notice".to_owned(),
                run: None,
                ts: opener.ts,
                status: "completed".to_owned(),
                data: json!({
                    "code": TOO_LARGE, "level": "warning",
                    "text": "Snapshot exceeds the size limit. The full history is still available.",
                }),
                native: None,
            };
            if let Err(err) = self.emit_thread_record_locked(thread, state, &notice) {
                error!(%thread, error = %err, "failed to say that a snapshot is too large");
            }
        }
        Ok(true)
    }
}

fn encoded<T: serde::Serialize>(rows: &[T]) -> Result<Vec<Vec<u8>>, String> {
    rows.iter().map(|row| canonical_bytes(row).map_err(|err| err.to_string())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_snapshot_is_due_after_records_or_time_but_never_without_news() {
        assert!(!is_due(0, 1_999, 0, 1));
        assert!(is_due(0, 2_000, 0, 1));
        assert!(!is_due(1, 2_000, 0, 1));
        assert!(is_due(1, 2_001, 0, 1));
        assert!(is_due(1, 2, 0, AGE_MS));
        assert!(!is_due(1, 1, 0, 10 * AGE_MS));
    }
}
