//! Replies from artifacts that an earlier version queued. It wrote their record as `pending` and never
//! again, so they looked like they were waiting for good. None of this runs a message.

use std::collections::HashMap;

use chrono::Utc;
use serde_json::{json, Value};

use crate::engine::EngineShared;
use crate::protocol::{QueueStatus, RecordBody};
use crate::thread_ops::ArtifactMessageVia;

/// Replies that still wait become ordinary messages: their turn completes the record, and a person can
/// edit or cancel them. Call it before a queue runs.
pub(crate) fn mark_waiting(shared: &EngineShared) {
    let mut threads: HashMap<String, Vec<_>> = HashMap::new();
    for reply in shared.artifacts.all_replies(None) {
        threads.entry(reply.thread.clone()).or_default().push(reply);
    }
    for (thread, replies) in threads {
        let Ok((_, rows)) = shared.queue_store.list_pending(&thread) else { continue };
        for row in rows {
            let Ok(mut payload) = serde_json::from_str::<Value>(&row.payload_json) else { continue };
            let Some(reply) = replies.iter().find(|reply| payload["item"] == reply.item_id.as_str()) else { continue };
            if !payload["signedQueue"].is_null() {
                continue;
            }
            payload["signedQueue"] = json!(true);
            payload["via"] = json!(ArtifactMessageVia::new(&reply.artifact, reply.version).ok());
            if let Err(err) = shared.queue_store.edit(&thread, &row.id, &payload.to_string()) {
                tracing::warn!(%thread, error = %err, "failed to mark a waiting artifact reply");
            }
        }
    }
}

/// Ends the records of replies that are not in the queue any more.
pub(crate) fn settle(shared: &EngineShared, thread: &str) {
    for reply in shared.artifacts.all_replies(Some(thread)) {
        // The row comes first: its turn writes the record before the row ends.
        let Ok(row) = shared.queue_store.last_row_of(thread, &reply.item_id) else { continue };
        let latest = shared.events.latest_record_of_item(thread, &reply.item_id).ok().flatten();
        let Some(mut record) = latest.and_then(|raw| serde_json::from_str::<RecordBody>(&raw).ok()) else { continue };
        if record.status != "pending" {
            continue;
        }
        record.status = match row.as_ref().map(|row| row.status) {
            Some(QueueStatus::Queued | QueueStatus::Delivering) => continue,
            Some(QueueStatus::Cancelled) => "cancelled",
            // As for any message, a run that failed says so itself.
            Some(QueueStatus::Delivered | QueueStatus::Failed) => "completed",
            // The process stopped between the record and the queue, so it never ran.
            None => "cancelled",
        }
        .to_owned();
        record.ts = row.as_ref().map_or_else(|| Utc::now().timestamp_millis(), |row| row.updated_at);
        if let Some(data) = record.data.as_object_mut() {
            data.remove("queue");
            if record.status == "cancelled" {
                data.insert("queue".into(), json!({ "position": row.map_or(0, |row| row.queue_seq) }));
            }
        }
        let _ = shared.emit_thread_record(thread, &record);
    }
}
