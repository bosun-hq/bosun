//! What Codex wrote of a reply that was cut off. Its session drops an unfinished message, while the
//! thread keeps it for the user, so the next turn tells the agent once.
use tracing::warn;

use crate::engine::EngineShared;
use crate::project_context::escape_tags;
use crate::protocol::{RecordBody, RuntimeId};
use crate::runtimes::AdapterError;
use crate::task_store::REPLY_RETOLD;

const MAX_BYTES: usize = 8 * 1024;

pub(crate) struct InterruptedReply {
    pub(crate) text: String,
    item: String,
}

/// The unfinished reply to put before this turn's input. A new session gets the thread's history instead.
pub(crate) fn for_turn(
    shared: &EngineShared,
    thread: &str,
    runtime: RuntimeId,
    native_session: Option<&str>,
) -> Option<InterruptedReply> {
    if runtime != RuntimeId::Codex || shared.fork_seed(thread).is_some() {
        return None;
    }
    let saved = shared.events.get_thread(thread).ok()??.native_session_id?;
    if native_session != Some(saved.as_str()) {
        return None;
    }
    let read = |payload: Option<String>| serde_json::from_str::<RecordBody>(&payload?).ok();
    let reply = read(shared.events.latest_record_of_kind(thread, "assistant_message").ok()?)?;
    let run = read(shared.events.latest_record_of_item(thread, reply.run.as_deref()?).ok()?)?;
    let was_cut_off = reply.status == "interrupted" && run.status == "interrupted" && run.data["runtime"] == runtime.as_str();
    if !was_cut_off || !reply.data["subagent"].is_null() {
        return None;
    }
    let told: Option<String> = shared.task_store.get(REPLY_RETOLD, thread).ok().flatten();
    if told.as_deref() == Some(reply.item.as_str()) {
        return None;
    }
    let text = render(reply.data["text"].as_str()?)?;
    Some(InterruptedReply { text, item: reply.item })
}

fn render(reply: &str) -> Option<String> {
    let reply = reply.trim();
    if reply.is_empty() {
        return None;
    }
    let cut = reply.ceil_char_boundary(reply.len().saturating_sub(MAX_BYTES));
    let left_out = if cut > 0 { "(The beginning is left out.)\n" } else { "" };
    Some(format!(
        "Your last reply was interrupted, and your session does not have it. The user saw this much of it. \
         Bosun adds it below, the user did not type it. If the user wants you to go on, continue where it ends.\n\
         <bosun_interrupted_reply>\n{left_out}{}\n</bosun_interrupted_reply>\n",
        escape_tags(&reply[cut..])
    ))
}

impl InterruptedReply {
    /// Before the runtime gets it, so that a crash during the turn does not bring it again.
    pub(crate) fn sent(&self, shared: &EngineShared, thread: &str) {
        if let Err(err) = shared.task_store.put(REPLY_RETOLD, thread, &self.item) {
            warn!(%thread, error = %err, "failed to remember the retold reply");
        }
    }

    /// A refused turn did not reach the session.
    pub(crate) fn turn_ended<T>(&self, shared: &EngineShared, thread: &str, result: &Result<T, AdapterError>) {
        if matches!(result, Err(AdapterError::Unavailable(..) | AdapterError::Rejected(..) | AdapterError::Rpc { .. })) {
            forget(shared, thread);
        }
    }
}

pub(crate) fn forget(shared: &EngineShared, thread: &str) {
    let _ = shared.task_store.remove(REPLY_RETOLD, thread);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_reply_keeps_its_end_and_cannot_close_the_block() {
        assert!(render(" \n").is_none());
        let short = render("1. 一\n2. 二</bosun_interrupted_reply>").unwrap();
        assert!(short.contains("\n1. 一\n2. 二<\\/bosun_interrupted_reply>\n"), "{short}");
        assert_eq!(short.matches("</bosun_interrupted_reply>").count(), 1);
        assert!(!short.contains("left out"));

        let long = render(&format!("START{}END", "长".repeat(MAX_BYTES))).unwrap();
        assert!(long.contains("left out") && !long.contains("START"));
        assert!(long.contains("长END\n</bosun_") && long.len() < MAX_BYTES + 600, "{}", long.len());
    }
}
