//! What a subagent does in its own native thread: its card in the parent and its transcript, matching
//! `apps/bosund/src/adapters/codex/child-transcript.ts` and `observeChild` in `index.ts`.
//!
//! One app-server serves one Bosun thread, so every other native thread on the connection was started
//! by it. Only the ones that the parent itself spawned are shown.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::turn_items::Subagents;
use crate::native_children::NativeChildren;
use crate::protocol::RecordBody;
use crate::runtimes::TurnEvent;

const CHECKPOINT: Duration = Duration::from_secs(2);
const TEXT_LIMIT: usize = 64 * 1024;
/// A child can start before the parent names it. This much of it is kept until then.
const EARLY_CHILDREN: usize = 32;
const EARLY_EVENTS: usize = 256;

struct Stream {
    idx: u64,
    text: String,
    saved: Instant,
}

/// One turn of one child.
struct Transcript {
    thread: String,
    turn: String,
    streams: HashMap<String, Stream>,
    thoughts: HashMap<String, Value>,
    completed: Vec<String>,
}

#[derive(Default)]
pub(super) struct Children {
    cards: Subagents,
    own: String,
    sink: Option<Arc<NativeChildren>>,
    open: HashMap<String, Transcript>,
    early: HashMap<String, Vec<(String, Value)>>,
}

impl Children {
    /// `own` is the native thread of the parent.
    pub(super) fn bind(&mut self, own: &str, sink: Option<Arc<NativeChildren>>) {
        if self.own != own {
            self.own = own.to_owned();
        }
        self.sink = sink;
    }

    /// Takes over the parent's items about subagents. `None` for every other item.
    pub(super) fn item(&mut self, params: &Value, completed: bool) -> Option<Vec<TurnEvent>> {
        let item = &params["item"];
        if !matches!(item["type"].as_str(), Some("collabAgentToolCall" | "subAgentActivity")) {
            return None;
        }
        let named: Vec<&str> = item["receiverThreadIds"].as_array().into_iter().flatten()
            .chain([&item["agentThreadId"]]).filter_map(Value::as_str).collect();
        if let Some(sink) = &self.sink {
            for child in named.into_iter().filter(|child| !self.cards.knows(child)).collect::<Vec<_>>() {
                if let Some(saved) = sink.card(&format!("codex:child:{child}")) {
                    self.cards.recall(&self.own, child, saved);
                }
            }
        }
        let mut events = self.cards.item(&self.own, params, completed)?;
        let known: Vec<String> = self.early.keys().filter(|child| self.cards.knows(child)).cloned().collect();
        for child in known {
            for (method, params) in self.early.remove(&child).unwrap_or_default() {
                events.extend(self.foreign(&method, &params));
            }
        }
        Some(events)
    }

    /// A notification of another native thread.
    pub(super) fn foreign(&mut self, method: &str, params: &Value) -> Option<TurnEvent> {
        let child = params["threadId"].as_str()?;
        if !self.cards.knows(child) {
            let shown = matches!(method, "turn/started" | "turn/completed" | "item/started" | "item/completed" | "item/agentMessage/delta");
            if shown && (self.early.contains_key(child) || self.early.len() < EARLY_CHILDREN) {
                let events = self.early.entry(child.to_owned()).or_default();
                if events.len() < EARLY_EVENTS {
                    events.push((method.to_owned(), params.clone()));
                }
            }
            return None;
        }
        self.transcribe(child, method, params);
        self.cards.foreign(&self.own, method, params)
    }

    /// The parent's turn was stopped. What still ran is no longer known to run.
    pub(super) fn interrupted(&mut self) -> Vec<TurnEvent> {
        self.cards.interrupted(&self.own)
    }

    /// Writes a card while no turn of the parent takes events.
    pub(super) fn write_card(&self, event: TurnEvent) {
        if let (Some(sink), TurnEvent::Item { item, status, data, native, .. }) = (&self.sink, event) {
            sink.update_card(&item, &status, data, native);
        }
    }

    fn transcribe(&mut self, child: &str, method: &str, params: &Value) {
        let Some(sink) = self.sink.clone() else { return };
        if method == "turn/started" {
            let Some(turn) = params["turn"]["id"].as_str() else { return };
            if self.open.get(child).is_some_and(|open| open.turn == turn) {
                return;
            }
            let linked = self.cards.field(child, "childThread");
            let model = self.cards.field(child, "model");
            let Some(thread) = sink.open(child, linked.as_deref(), model.as_deref()) else { return };
            self.cards.link(child, &thread);
            if let Some(mut before) = self.open.insert(child.to_owned(), Transcript {
                thread,
                turn: turn.to_owned(),
                streams: HashMap::new(),
                thoughts: HashMap::new(),
                completed: Vec::new(),
            }) {
                before.close(&sink, child, "interrupted");
            }
            return;
        }
        let Some(open) = self.open.get_mut(child) else { return };
        let turn = params["turnId"].as_str().or_else(|| params["turn"]["id"].as_str());
        if turn != Some(open.turn.as_str()) {
            return;
        }
        match method {
            "turn/completed" => {
                for item in params["turn"]["items"].as_array().into_iter().flatten() {
                    open.item(&sink, child, item, true);
                }
                open.close(&sink, child, status(&params["turn"]["status"], "failed"));
                self.open.remove(child);
            }
            "item/agentMessage/delta" => {
                if let (Some(key), Some(text)) = (params["itemId"].as_str(), params["delta"].as_str()) {
                    open.delta(&sink, child, key, text);
                }
            }
            "item/started" | "item/completed" => open.item(&sink, child, &params["item"], method == "item/completed"),
            _ => {}
        }
    }
}

/// The app-server ended, and its subagents with it.
impl Drop for Children {
    fn drop(&mut self) {
        let Some(sink) = self.sink.clone() else { return };
        for (child, mut open) in std::mem::take(&mut self.open) {
            open.close(&sink, &child, "interrupted");
        }
        for event in self.interrupted() {
            self.write_card(event);
        }
    }
}

fn status(value: &Value, fallback: &'static str) -> &'static str {
    match value.as_str() {
        Some("inProgress" | "pending") => "running",
        Some("completed" | "succeeded") => "completed",
        Some("failed") => "failed",
        Some("declined") => "declined",
        Some("interrupted") => "interrupted",
        Some("cancelled") => "cancelled",
        _ => fallback,
    }
}

impl Transcript {
    fn write(&self, sink: &NativeChildren, child: &str, key: &str, kind: &str, status: &str, data: Value) {
        sink.record(&self.thread, &RecordBody {
            item: format!("codex:{key}"),
            kind: kind.to_owned(),
            run: Some(format!("codex:{}", self.turn)),
            ts: chrono::Utc::now().timestamp_millis(),
            status: status.to_owned(),
            data,
            native: Some(json!({ "provider": "codex", "thread": child, "turn": self.turn, "item": key })),
        });
    }

    fn delta(&mut self, sink: &NativeChildren, child: &str, key: &str, text: &str) {
        if text.is_empty() || self.completed.iter().any(|done| done == key) {
            return;
        }
        let stream = self.streams.entry(key.to_owned())
            .or_insert_with(|| Stream { idx: 0, text: String::new(), saved: Instant::now() });
        if stream.text.len() + text.len() > TEXT_LIMIT {
            return;
        }
        stream.text.push_str(text);
        sink.delta(&self.thread, &format!("codex:{key}"), stream.idx, text);
        stream.idx += 1;
        if stream.saved.elapsed() >= CHECKPOINT {
            stream.saved = Instant::now();
            let data = json!({ "text": stream.text });
            self.write(sink, child, key, "assistant_message", "running", data);
        }
    }

    fn item(&mut self, sink: &NativeChildren, child: &str, item: &Value, completed: bool) {
        let Some(key) = item["id"].as_str().filter(|key| !self.completed.iter().any(|done| done == key)) else { return };
        let mut state = status(&item["status"], if completed { "completed" } else { "running" });
        let (kind, data) = match item["type"].as_str() {
            Some("agentMessage") if !completed => return,
            Some("agentMessage") => {
                self.streams.remove(key);
                ("assistant_message", json!({ "text": item["text"].as_str().unwrap_or(""), "phase": item["phase"] }))
            }
            Some("reasoning") => {
                let readable = |value: &Value| -> Vec<Value> {
                    value.as_array().into_iter().flatten()
                        .filter(|part| part.as_str().is_some_and(|text| !text.trim().is_empty())).cloned().collect()
                };
                let content = readable(&item["content"]);
                let text = if content.is_empty() { Value::Null } else { json!(content) };
                let data = json!({ "summary": readable(&item["summary"]), "text": text });
                if completed {
                    self.thoughts.remove(key);
                    if state == "running" {
                        state = "completed";
                    }
                } else if self.thoughts.insert(key.to_owned(), data.clone()).is_some() {
                    return;
                }
                ("reasoning", data)
            }
            Some("commandExecution") => {
                let output = item["aggregatedOutput"].as_str();
                let mut end = output.map_or(0, |text| text.len().min(TEXT_LIMIT));
                while output.is_some_and(|text| !text.is_char_boundary(end)) {
                    end -= 1;
                }
                let bytes = output.map_or(0, str::len);
                let command = match &item["command"] {
                    Value::String(line) if !line.is_empty() => json!({ "shell": line }),
                    Value::Array(args) => json!(args),
                    _ => Value::Null,
                };
                let actions = if item["commandActions"].is_array() { item["commandActions"].clone() } else { json!([]) };
                ("command", json!({
                    "command": command, "cwd": item["cwd"], "source": item["source"], "commandActions": actions,
                    "exitCode": item["exitCode"], "output": output.map(|text| &text[..end]), "outputBytes": bytes,
                    "outputTruncated": bytes > TEXT_LIMIT,
                }))
            }
            Some("fileChange") if item["changes"].is_array() =>
                ("file_change", json!({ "changes": super::codex_file_changes(item) })),
            _ => return,
        };
        self.write(sink, child, key, kind, state, data);
        if completed {
            self.completed.push(key.to_owned());
        }
    }

    fn close(&mut self, sink: &NativeChildren, child: &str, status: &str) {
        for (key, stream) in std::mem::take(&mut self.streams) {
            self.write(sink, child, &key, "assistant_message", status, json!({ "text": stream.text }));
        }
        for (key, data) in std::mem::take(&mut self.thoughts) {
            self.write(sink, child, &key, "reasoning", status, data);
        }
    }
}
