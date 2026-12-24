//! Subtask results on their way into the parent's next turn.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::Value;

use crate::engine::{emit_task_result_delivered, emit_task_result_message_status, EngineShared};
use crate::protocol::QueueStatus;

const BATCH_MAX: usize = 8;
const BATCH_BYTES: usize = 512 * 1024;

struct ResultMessage {
    item: String,
    task: String,
    attempt: String,
    from: Option<String>,
    text: String,
}

impl ResultMessage {
    fn read(payload: &Value) -> Option<Self> {
        let item = payload["item"].as_str().filter(|item| item.starts_with("itm_task_result_"))?;
        let attempt = payload["taskResultAttempt"].as_str()?;
        let task = payload["taskResultTask"]
            .as_str()
            .or_else(|| attempt.rsplit_once(".a").map(|(task, _)| task))?;
        Some(Self {
            item: item.to_owned(),
            task: task.to_owned(),
            attempt: attempt.to_owned(),
            from: payload["from"].as_str().map(str::to_owned),
            text: payload["text"].as_str().unwrap_or_default().to_owned(),
        })
    }

    fn consumed(&self, shared: &EngineShared) -> bool {
        shared.task_status_consumed_results.lock().unwrap().contains(&self.attempt)
    }

    fn show(&self, shared: &EngineShared, thread: &str, run: Option<&str>, status: &str) {
        emit_task_result_message_status(
            shared,
            thread,
            &self.item,
            run,
            status,
            &self.text,
            self.from.as_deref(),
            &self.attempt,
        );
    }
}

/// The results one parent turn takes: the queued message it runs for, and those waiting right
/// behind it. Empty for any other turn.
pub(crate) struct ResultDelivery {
    shared: Arc<EngineShared>,
    thread: String,
    messages: Vec<ResultMessage>,
    /// Queue items of every message but the first, which the queue settles itself.
    joined: Vec<String>,
    accepted: AtomicBool,
}

impl ResultDelivery {
    pub(crate) fn new(shared: &Arc<EngineShared>, thread: &str, payload: &Value) -> Self {
        Self {
            shared: Arc::clone(shared),
            thread: thread.to_owned(),
            messages: ResultMessage::read(payload).into_iter().collect(),
            joined: Vec::new(),
            accepted: AtomicBool::new(false),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.messages.is_empty()
    }

    /// The parent already read this result with `task_status`, so it needs no turn of its own.
    pub(crate) fn withdraw_consumed(&self) -> bool {
        let consumed = self.messages.first().filter(|message| message.consumed(&self.shared));
        if let Some(message) = consumed {
            message.show(&self.shared, &self.thread, None, "cancelled");
        }
        consumed.is_some()
    }

    /// Takes the results queued directly behind the first one into the same turn.
    pub(crate) fn join_waiting(&mut self) {
        let Some(first) = self.messages.first() else {
            return;
        };
        let mut bytes = first.text.len();
        let Ok((_, items)) = self.shared.queue_store.list_pending(&self.thread) else {
            return;
        };
        for item in items.iter().filter(|item| item.status == QueueStatus::Queued) {
            let message = serde_json::from_str(&item.payload_json)
                .ok()
                .and_then(|payload: Value| ResultMessage::read(&payload))
                .filter(|message| !item.held && !message.consumed(&self.shared));
            let Some(message) = message else {
                break;
            };
            bytes += message.text.len();
            if self.messages.len() >= BATCH_MAX
                || bytes > BATCH_BYTES
                || !self.shared.queue_store.claim(&self.thread, &item.id).unwrap_or(false)
            {
                break;
            }
            self.messages.push(message);
            self.joined.push(item.id.clone());
        }
    }

    pub(crate) fn prompt(&self, own: &str) -> String {
        let joined = self.messages.iter().skip(1).map(|message| message.text.as_str());
        std::iter::once(own).chain(joined).collect::<Vec<_>>().join("\n\n")
    }

    pub(crate) fn show(&self, run: &str, status: &str) {
        for message in &self.messages {
            message.show(&self.shared, &self.thread, Some(run), status);
        }
    }

    /// The runtime has the messages. Repeated calls change nothing.
    pub(crate) fn accept(&self, run: &str) {
        if !self.accepted.swap(true, Ordering::SeqCst) {
            self.show(run, "completed");
        }
    }

    /// The turn is over. `confirmed` when it ran to its end, which proves the parent read them.
    pub(crate) fn finish(&self, run: &str, confirmed: bool) {
        self.accept(run);
        for message in self.messages.iter().filter(|_| confirmed) {
            emit_task_result_delivered(&self.shared, &self.thread, &message.task, &message.attempt, run);
        }
        for item in &self.joined {
            let _ = self.shared.queue_store.mark_delivered(&self.thread, item);
        }
    }

    /// The turn runs again later, with its results.
    pub(crate) fn release(&self) {
        for item in &self.joined {
            let _ = self.shared.queue_store.requeue(&self.thread, item);
        }
    }
}
