//! Messages for the running turn: they go to the same process at once, matching `deliver` and
//! `handleResult` in `apps/bosund/src/adapters/claude/adapter.ts`.

use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;

use crate::runtimes::format_attachment_prompt_suffix;

/// The messages the CLI has not answered. `None` while no turn takes messages.
#[derive(Default)]
pub(super) struct Unanswered(Mutex<Option<Vec<String>>>);

impl Unanswered {
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Vec<String>>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn open(&self, first: &Value) {
        *self.lock() = Some(vec![first["uuid"].as_str().unwrap_or("").to_owned()]);
    }

    pub(super) fn close(&self) {
        *self.lock() = None;
    }

    /// Closes it unless a message still waits. Returns `false` when one does.
    pub(super) fn finish(&self) -> bool {
        let mut open = self.lock();
        let done = open.as_ref().is_none_or(Vec::is_empty);
        if done {
            *open = None;
        }
        done
    }

    pub(super) fn is_open(&self) -> bool {
        self.lock().is_some()
    }

    /// Returns `false` when the turn takes no more messages.
    pub(super) fn add(&self, message: &Value) -> bool {
        self.lock().as_mut().map(|open| open.push(message["uuid"].as_str().unwrap_or("").to_owned())).is_some()
    }

    pub(super) fn waits(&self) -> bool {
        self.lock().as_ref().is_some_and(|open| !open.is_empty())
    }

    /// Takes a result. Older CLIs do not name the messages it answers: then it is the oldest.
    pub(super) fn answered(&self, result: &Value) {
        let mut open = self.lock();
        let Some(open) = open.as_mut() else { return };
        match result["user_message_uuids"].as_array().filter(|ids| !ids.is_empty()) {
            Some(ids) => open.retain(|id| !ids.iter().any(|answered| answered == id.as_str())),
            // Its own report about background work answers nobody.
            None if result["origin"]["kind"] == "task-notification" => {}
            None if !open.is_empty() => drop(open.remove(0)),
            None => {}
        }
    }
}

/// `now` makes the CLI end its current reply, or wait for the running tool, and then answer this.
pub(super) fn user_message(prompt: String, attachments: &[PathBuf], now: bool) -> Value {
    let mut blocks: Vec<Value> = Vec::new();
    let mut files: Vec<PathBuf> = Vec::new();
    for path in attachments {
        match crate::tool_images::encode_image_file_base64(path) {
            Some((data, mime, _, _)) => blocks.push(json!({
                "type": "image", "source": { "type": "base64", "media_type": mime, "data": data },
            })),
            None => files.push(path.clone()),
        }
    }
    let text = match format_attachment_prompt_suffix(&files) {
        Some(suffix) if !prompt.is_empty() => format!("{prompt}\n\n{suffix}"),
        Some(suffix) => suffix,
        None => prompt,
    };
    let content = if blocks.is_empty() {
        Value::String(text)
    } else {
        if !text.is_empty() {
            blocks.push(json!({ "type": "text", "text": text }));
        }
        Value::Array(blocks)
    };
    let mut message = json!({
        "type": "user", "uuid": crate::service::uuid_v4(), "parent_tool_use_id": null,
        "message": { "role": "user", "content": content },
    });
    if now {
        message["priority"] = json!("now");
    }
    message
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_report_about_background_work_answers_no_message() {
        let open = Unanswered::default();
        open.open(&json!({ "uuid": "a" }));
        open.answered(&json!({ "origin": { "kind": "task-notification" } }));
        assert!(open.waits());
        open.answered(&json!({}));
        assert!(!open.waits());
    }
}
