//! How a turn ended while the disk was full. Nothing else writes these records again, and without them the turn looks
//! as if it still runs. They wait here until there is room.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::watch;
use tracing::{info, warn};

use crate::engine::EngineShared;
use crate::protocol::RecordBody;
use crate::run_progress::is_terminal;
use crate::thread_ops::{FailureClass, RunFailure};

const TRY_AGAIN: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });

/// The records of each thread, in their order.
#[derive(Default)]
pub(crate) struct UnsavedRecords(Mutex<HashMap<String, Vec<RecordBody>>>);

/// What a runtime reports. What a user's command writes is refused instead, and the user hears about it.
fn waits(body: &RecordBody) -> bool {
    match body.kind.as_str() {
        "run" | "run_progress" | "assistant_message" | "reasoning" | "command" | "tool_call" | "file_change" | "error" => {
            is_terminal(&body.status)
        }
        "approval_request" | "question" | "plan_review" | "secret_request" => {
            matches!(body.status.as_str(), "cancelled" | "interrupted")
        }
        _ => false,
    }
}

impl UnsavedRecords {
    /// Keeps a record that found no room, if nobody else will write it.
    pub(crate) fn keep(&self, thread: &str, body: &RecordBody) {
        if !waits(body) {
            return;
        }
        let mut threads = self.0.lock().unwrap();
        let records = threads.entry(thread.to_owned()).or_default();
        if records.is_empty() {
            warn!(thread, "the disk is full; the end of a turn waits for room");
        }
        records.retain(|known| known.item != body.item);
        records.push(body.clone());
    }

    /// Takes the records of a thread, to write them before anything newer.
    pub(crate) fn take(&self, thread: &str) -> Vec<RecordBody> {
        let mut threads = self.0.lock().unwrap();
        if threads.is_empty() { Vec::new() } else { threads.remove(thread).unwrap_or_default() }
    }

    fn has(&self, thread: &str) -> bool {
        self.0.lock().unwrap().contains_key(thread)
    }

    fn put_back(&self, thread: &str, records: Vec<RecordBody>) {
        self.0.lock().unwrap().insert(thread.to_owned(), records);
    }

    fn threads(&self) -> Vec<String> {
        self.0.lock().unwrap().keys().cloned().collect()
    }
}

impl EngineShared {
    /// Writes what waits for a thread. Fails if there is still no room.
    pub(crate) fn save_waiting(
        &self,
        thread: &str,
        state: &mut crate::engine::ThreadRuntimeState,
    ) -> Result<(), String> {
        let mut waiting = self.unsaved_records.take(thread).into_iter();
        while let Some(body) = waiting.next() {
            if let Err(err) = self.append_now(thread, state, &body) {
                if !self.no_room(&err) {
                    warn!(thread, item = body.item, error = %err, "dropped a record that waited for room");
                    continue;
                }
                self.unsaved_records.put_back(thread, std::iter::once(body).chain(waiting).collect());
                return Err(err.to_string());
            }
        }
        Ok(())
    }
}

/// What to say about a turn that began at `started` and failed. An agent on a full disk gives reasons of its own, such as
/// that it could not start, and none of them tells the person what to do.
pub(crate) fn explained(shared: &EngineShared, thread: &str, started: i64, failure: RunFailure) -> RunFailure {
    let full = shared.unsaved_records.has(thread)
        || crate::store::disk_was_full_since(started)
        || crate::store::disk_is_full(&shared.paths.home);
    if !full || failure.class == FailureClass::UsageLimit {
        return failure;
    }
    warn!(thread, message = failure.message, "a turn failed while the disk was full");
    RunFailure::generic(
        FailureClass::Unknown, failure.retryable, "这台机器的磁盘满了，这一轮没有完成。请先腾出一些空间，再重新发送。",
    )
}

/// Tries again until the daemon ends.
pub(crate) async fn run(shared: Arc<EngineShared>, mut shutdown: watch::Receiver<bool>) {
    loop {
        tokio::select! {
            _ = tokio::time::sleep(TRY_AGAIN) => {}
            _ = shutdown.changed() => return,
        }
        for thread in shared.unsaved_records.threads() {
            let mut threads = shared.threads.lock().unwrap();
            let Some(state) = threads.get_mut(&thread) else {
                shared.unsaved_records.take(&thread);
                continue;
            };
            if shared.save_waiting(&thread, state).is_ok() {
                info!(thread, "saved the end of a turn, the disk has room again");
            }
        }
    }
}
