//! Commands that a sender repeats because the daemon stopped before it saved their answer.
//!
//! What a command put in a queue carries an id made from its sender and the command's own id, so the
//! repeat finds it there, also after it ran.

use std::sync::Arc;

use serde_json::Value;

use crate::crypto::{b64u, sha256_parts, user_message_item_id};
use crate::engine::EngineShared;
use crate::engine_dispatch::publish_message;
use crate::protocol::{QueueStatus, RecordBody};
use crate::queue::QueueEngine;

/// The id of the message that `command` of `sender` brings.
pub(crate) fn message_item(shared: &EngineShared, sender: &str, command: &str) -> Result<String, &'static str> {
    user_message_item_id(sender, &shared.identity.device, command).map_err(|_| "invalid")
}

/// The id of a task that its sender did not name.
pub(crate) fn task_id(sender: &str, command: &str) -> String {
    let digest = sha256_parts(&[b"bosun-task", sender.as_bytes(), b"\0", command.as_bytes()]);
    format!("tsk_{}", b64u(&digest[..12]))
}

pub(crate) fn status_of(shared: &EngineShared, thread: &str, item: &str) -> Option<String> {
    let record = shared.events.latest_record_of_item(thread, item).ok().flatten()?;
    serde_json::from_str::<RecordBody>(&record).ok().map(|record| record.status)
}

/// The answer to a message that is already here: its disposition, or `delivery_unknown`. Finishes what
/// the stop cut off. `run` is the turn it was to be steered into. None if the message can be taken now.
pub(crate) async fn answer(
    shared: &EngineShared,
    queue: &Arc<QueueEngine>,
    thread: &str,
    item: &str,
    run: Option<&str>,
) -> Option<Result<&'static str, &'static str>> {
    let _guard = queue.lock_mutation(thread).await;
    let row = match queue.store().find_message(thread, item) {
        Ok(row) => row?,
        Err(_) => return Some(Err("delivery_unknown")),
    };
    let payload: Value = serde_json::from_str(&row.payload_json).unwrap_or_default();
    let status = status_of(shared, thread, item);
    let publish = |status: &str, run: Option<&str>| {
        let _ = publish_message(shared, thread, &payload, row.queue_seq, status, run);
    };
    let started = if payload["delivery"] == "steer" { "applied" } else { "dispatched" };
    match row.status {
        QueueStatus::Queued if row.held => {
            if status.is_none() {
                publish("waiting", run);
            }
            Some(Err("delivery_unknown"))
        }
        QueueStatus::Queued => {
            if status.is_none() {
                publish("pending", None);
            }
            queue.wake_pump(thread);
            Some(Ok(if started == "applied" { started } else { "queued" }))
        }
        QueueStatus::Delivered => {
            if status.is_none() {
                publish("completed", run);
            }
            Some(Ok(started))
        }
        QueueStatus::Delivering | QueueStatus::Failed => Some(Ok(started)),
        // Withdrawn by the person, or never accepted.
        QueueStatus::Cancelled => status.map(|_| Ok("queued")),
    }
}
