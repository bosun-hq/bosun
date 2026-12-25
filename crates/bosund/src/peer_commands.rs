//! Commands between the machines of one account.
//!
//! The relay keeps a command for a machine that is offline, but not for a sender that cannot reach
//! the relay. So every command is written down first and sent again, with the same id and bytes, on
//! each new connection until its target answers. The target's command ledger answers a repeated one.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::oneshot;
use tracing::error;

use crate::engine::EngineShared;
use crate::task_store;
use crate::upgrade::DirectRouteTarget;

/// As long as the relay keeps an undelivered command.
pub(crate) const KEEP_MS: i64 = 7 * 24 * 60 * 60 * 1000;

#[derive(Serialize, Deserialize)]
struct Outgoing {
    to: String,
    route: DirectRouteTarget,
    envelope: String,
    at: i64,
}

pub(crate) fn send(shared: &EngineShared, route: DirectRouteTarget, to: &str, id: &str, envelope: String) {
    let command = Outgoing { to: to.to_owned(), route, envelope, at: Utc::now().timestamp_micros() };
    if let Err(err) = shared.task_store.put(task_store::OUTGOING, id, &command) {
        error!(id, error = %err, "failed to save a command for another machine");
    }
    shared.send_raw_envelope_on(route, command.envelope);
}

/// Sends the unanswered commands again, in their first order.
pub(crate) fn resend(shared: &EngineShared, route: DirectRouteTarget) {
    let oldest = Utc::now().timestamp_micros() - KEEP_MS * 1000;
    let mut commands: Vec<(String, Outgoing)> =
        shared.task_store.load(task_store::OUTGOING).unwrap_or_else(|err| {
            error!(error = %err, "failed to read commands for other machines");
            Vec::new()
        });
    commands.sort_by_key(|(_, command)| command.at);
    for (id, command) in commands {
        if command.at < oldest {
            forget(shared, &id);
        } else if command.route == route {
            shared.send_raw_envelope_on(route, command.envelope);
        }
    }
}

fn forget(shared: &EngineShared, id: &str) {
    if let Err(err) = shared.task_store.remove(task_store::OUTGOING, id) {
        error!(id, error = %err, "failed to forget an answered command");
    }
}

/// Takes the target's answer to command `id`.
pub(crate) fn settle(shared: &EngineShared, from: &str, id: &str, result: &Value) {
    let sent_to_sender = shared
        .task_store
        .get::<Outgoing>(task_store::OUTGOING, id)
        .is_ok_and(|command| command.is_some_and(|command| command.to == from));
    if sent_to_sender {
        forget(shared, id);
    }
    let mut waiting = shared.peer_answers.lock().unwrap();
    if waiting.get(id).is_some_and(|waiter| waiter.target == from) {
        if let Some(waiter) = waiting.remove(id) {
            let _ = waiter.answer.send(result.clone());
        }
    }
}

pub(crate) struct Waiter {
    target: String,
    answer: oneshot::Sender<Value>,
}

/// Call before sending the command to `target`.
pub(crate) fn expect_answer(shared: &EngineShared, target: &str, id: &str) -> oneshot::Receiver<Value> {
    let (answer, rx) = oneshot::channel();
    let mut waiting = shared.peer_answers.lock().unwrap();
    waiting.retain(|_, waiter| !waiter.answer.is_closed());
    waiting.insert(id.to_owned(), Waiter { target: target.to_owned(), answer });
    rx
}
