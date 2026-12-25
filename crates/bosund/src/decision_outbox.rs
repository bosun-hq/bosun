//! Decisions of agents whose project's main chat is on a machine that did not answer (§5.18). They are
//! stored here first and delivered when that machine is back. The other side knows each by its ID.
use std::collections::HashSet;
use std::sync::{Arc, Weak};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;
use tracing::{error, warn};

use crate::engine::{gen_id, EngineShared};
use crate::peer_commands::KEEP_MS;
use crate::project_context::{self, Decision, Delivery, ToolError, CHAT_DELETED, UNAVAILABLE};
use crate::task_store::PROJECT_DECISIONS;

/// How long to wait before each further try after a machine came online.
const RETRY_SECS: [u64; 5] = [2, 5, 15, 60, 600];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct WaitingDecision {
    /// The main chat as the Thread knew it.
    pub(crate) chat: String,
    pub(crate) thread: String,
    pub(crate) text: String,
    pub(crate) ts: i64,
}

#[derive(Default)]
pub(crate) struct DecisionOutbox {
    machine_online: Notify,
}

fn waiting(shared: &EngineShared) -> Vec<(String, WaitingDecision)> {
    let mut all = shared.task_store.load::<WaitingDecision>(PROJECT_DECISIONS).unwrap_or_else(|err| {
        error!(error = %err, "failed to read the decisions for other machines");
        Vec::new()
    });
    all.sort_by_key(|(_, decision)| decision.ts);
    all
}

/// The decisions that the main chat with these IDs does not have yet.
pub(crate) fn waiting_for(shared: &EngineShared, chats: &[String]) -> Vec<Decision> {
    let ours = waiting(shared).into_iter().filter(|(_, decision)| chats.contains(&decision.chat));
    ours.map(|(id, d)| Decision { id, text: d.text, ts: d.ts, thread: Some(d.thread) }).collect()
}

fn remove(shared: &EngineShared, id: &str) {
    if let Err(err) = shared.task_store.remove(PROJECT_DECISIONS, id) {
        // It is sent again, and the other side knows it.
        warn!(id, error = %err, "failed to forget a decision");
    }
}

/// Returns the new rev, or `None` when the decision waits for the other machine.
pub(crate) async fn record(shared: &EngineShared, thread: &str, chat: &str, text: &str) -> Result<Option<u64>, ToolError> {
    if waiting(shared).iter().any(|(_, d)| d.thread == thread && d.text == text) {
        return Ok(None);
    }
    let id = gen_id("dec");
    let decision = WaitingDecision {
        chat: chat.to_owned(),
        thread: thread.to_owned(),
        text: text.to_owned(),
        ts: Utc::now().timestamp_millis(),
    };
    shared.task_store.put(PROJECT_DECISIONS, &id, &decision).map_err(|_| UNAVAILABLE)?;
    match project_context::deliver_decision(shared, &id, &decision, false).await {
        Delivery::Saved(rev) => {
            remove(shared, &id);
            Ok(Some(rev))
        }
        Delivery::Refused(error) => {
            remove(shared, &id);
            Err(error)
        }
        Delivery::Deleted => {
            remove(shared, &id);
            Err(CHAT_DELETED)
        }
        Delivery::NoAnswer => {
            shared.decision_outbox.machine_online.notify_one();
            Ok(None)
        }
    }
}

pub(crate) fn machine_online(shared: &EngineShared) {
    shared.decision_outbox.machine_online.notify_one();
}

pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let shared: Weak<EngineShared> = Arc::downgrade(shared);
    tokio::spawn(async move {
        let mut tries = 0;
        while let Some(strong) = shared.upgrade() {
            let left = deliver_all(&strong).await;
            let outbox = Arc::clone(&strong.decision_outbox);
            drop(strong);
            let retry = async {
                match left {
                    true => tokio::time::sleep(Duration::from_secs(RETRY_SECS[tries.min(RETRY_SECS.len() - 1)])).await,
                    false => std::future::pending().await,
                }
            };
            tokio::select! {
                _ = outbox.machine_online.notified() => tries = 0,
                _ = retry => tries += 1,
                // Lets the task end with its daemon.
                _ = tokio::time::sleep(Duration::from_secs(600)) => {}
            }
        }
    });
}

/// Returns whether some still wait.
pub(crate) async fn deliver_all(shared: &EngineShared) -> bool {
    let oldest = Utc::now().timestamp_millis() - KEEP_MS;
    let mut left = false;
    let mut threads = HashSet::new();
    for (id, decision) in waiting(shared) {
        match project_context::deliver_decision(shared, &id, &decision, true).await {
            Delivery::Saved(_) => {
                remove(shared, &id);
                threads.insert(decision.thread);
            }
            Delivery::Deleted => remove(shared, &id),
            Delivery::Refused(_) | Delivery::NoAnswer if decision.ts < oldest => {
                warn!(id, chat = %decision.chat, "gave up on a decision that its main chat never took");
                remove(shared, &id);
            }
            Delivery::Refused(_) | Delivery::NoAnswer => left = true,
        }
    }
    // The copies have to hold the decisions before the machine can go away again.
    for thread in threads {
        project_context::refresh(shared, &thread).await;
    }
    left
}
