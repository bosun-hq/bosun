//! Cards for Claude's native subagents and the tagged records of their own work, matching the
//! `task_*` and `parent_tool_use_id` handling in `apps/bosund/src/adapters/claude/adapter.ts`.

use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;

use super::{classify_claude_tool, file_change_input, image_name, split_claude_tool_name, tool_result_text};
use crate::runtimes::{new_interaction_id, TurnEvent};
use crate::tool_images::{extract_tool_images, strip_data_image_uris, ExtractedImage};

const PROMPT_LIMIT: usize = 2048;
const RESULT_LIMIT: usize = 16 * 1024;
const OUTPUT_LIMIT: usize = 64 * 1024;
/// Later records of one subagent are dropped; its card keeps updating.
const INNER_LIMIT: usize = 500;
/// Later shell commands of one turn have no progress of their own.
const COMMAND_LIMIT: usize = 64;

fn clip(text: &str, limit: usize) -> &str {
    let mut end = text.len().min(limit);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn with_images(mut event: TurnEvent, found: Vec<ExtractedImage>) -> TurnEvent {
    if let TurnEvent::Item { images, .. } = &mut event {
        *images = found;
    }
    event
}

fn is_final(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled" | "interrupted" | "declined")
}

struct Record {
    kind: &'static str,
    status: String,
    data: Map<String, Value>,
    native: Value,
}

/// The subagents of one turn.
#[derive(Default)]
pub(super) struct Subagents {
    records: HashMap<String, Record>,
    /// Native tool call to item: the cards, and the calls subagents make.
    calls: HashMap<String, String>,
    /// Native task to card.
    tasks: HashMap<String, String>,
    inner: HashMap<String, usize>,
    /// Background work the CLI still waits for.
    background: HashSet<String>,
    any_background: bool,
    /// A shell command or monitor went to the background.
    any_command: bool,
    /// Shell commands and monitors by native task: their name, and their progress once in the background.
    commands: HashMap<String, Command>,
}

struct Command {
    name: &'static str,
    /// The progress item and when it began.
    shown: Option<(String, i64)>,
    ended: bool,
}

fn command_name(task_type: Option<&str>, monitor: bool) -> Option<&'static str> {
    match task_type? {
        "monitor_mcp" | "monitor_ws" => Some("Monitor"),
        "local_bash" => Some(if monitor { "Monitor" } else { "Background command" }),
        _ => None,
    }
}

impl Subagents {
    /// The CLI may start another turn by itself to report background work.
    pub(super) fn may_continue(&self) -> bool {
        self.any_background
    }

    pub(super) fn running(&self) -> bool {
        !self.background.is_empty()
    }

    /// Whether the CLI has nothing left to do or to report. It starts a turn of its own when a command in
    /// the background ends.
    pub(super) fn at_rest(&self) -> bool {
        !self.running() && !self.any_command
    }

    fn put(&mut self, item: &str, kind: &'static str, status: &str, mut data: Map<String, Value>, native: Value) -> TurnEvent {
        if kind == "subagent" {
            let now = chrono::Utc::now().timestamp_millis();
            data.entry("startedAt").or_insert(json!(now));
            if is_final(status) {
                data.entry("endedAt").or_insert(json!(now));
            }
        }
        self.records.insert(item.to_owned(), Record {
            kind, status: status.to_owned(), data: data.clone(), native: native.clone(),
        });
        TurnEvent::Item {
            item: item.to_owned(),
            kind: kind.to_owned(),
            status: status.to_owned(),
            data: Value::Object(data),
            native: Some(native),
            images: Vec::new(),
        }
    }

    fn patch(&mut self, item: &str, status: Option<&str>, changes: Value) -> Option<TurnEvent> {
        let previous = self.records.get(item)?;
        // A late progress update never reopens a finished card.
        let status = match status {
            Some(status) if !is_final(&previous.status) || is_final(status) => status.to_owned(),
            _ => previous.status.clone(),
        };
        let (kind, native, mut data) = (previous.kind, previous.native.clone(), previous.data.clone());
        if let Value::Object(changes) = changes {
            data.extend(changes);
        }
        Some(self.put(item, kind, &status, data, native))
    }

    /// An `Agent` call. `owner` is the card of the subagent that made it.
    pub(super) fn spawn(&mut self, call: &str, name: &str, input: &Value, owner: Option<&str>) -> Option<TurnEvent> {
        let text = |key: &str| input[key].as_str();
        if let Some(item) = self.calls.get(call).cloned() {
            return self.patch(&item, None, text("prompt").map_or(json!({}), |p| json!({ "prompt": clip(p, PROMPT_LIMIT) })));
        }
        let item = new_interaction_id("itm");
        self.calls.insert(call.to_owned(), item.clone());
        let mut data = json!({
            "origin": "native",
            "title": text("description").unwrap_or(name),
            "subagentType": text("subagent_type"),
            "nativeChild": null, "lastActivity": null, "result": null,
        });
        if let Some(prompt) = text("prompt") {
            data["prompt"] = json!(clip(prompt, PROMPT_LIMIT));
        }
        if let Some(owner) = owner {
            data["subagent"] = json!(owner);
        }
        let Value::Object(data) = data else { unreachable!() };
        Some(self.put(&item, "subagent", "running", data, json!({ "provider": "claude", "item": call })))
    }

    /// The progress of shell commands and monitors that run in the background.
    pub(super) fn commands(&mut self, message: &Value, monitor: bool) -> Vec<TurnEvent> {
        let task = message["task_id"].as_str().unwrap_or("");
        match message["subtype"].as_str() {
            Some("background_tasks_changed") => message["tasks"].as_array().into_iter().flatten()
                .filter(|t| t["ambient"] != true)
                .filter_map(|t| {
                    let task = t["task_id"].as_str().filter(|id| !id.is_empty())?;
                    if !self.commands.contains_key(task) {
                        self.know(task, command_name(t["task_type"].as_str(), false)?);
                    }
                    self.command(task, None)
                })
                .collect(),
            Some("task_started") => {
                if let Some(name) = command_name(message["task_type"].as_str(), monitor) {
                    self.know(task, name);
                }
                if message["is_backgrounded"] == true { self.command(task, None) } else { None }.into_iter().collect()
            }
            Some("task_updated") => {
                let patch = &message["patch"];
                let moved = if patch["is_backgrounded"] == true { self.command(task, None) } else { None };
                let ended = matches!(patch["status"].as_str(), Some("completed" | "failed" | "killed"))
                    .then(|| patch["end_time"].as_i64().unwrap_or_else(|| chrono::Utc::now().timestamp_millis()))
                    .and_then(|at| self.command(task, Some(at)));
                moved.into_iter().chain(ended).collect()
            }
            Some("task_notification") if matches!(message["status"].as_str(), Some("completed" | "failed" | "stopped")) =>
                self.command(task, Some(chrono::Utc::now().timestamp_millis())).into_iter().collect(),
            _ => Vec::new(),
        }
    }

    fn know(&mut self, task: &str, name: &'static str) {
        if !task.is_empty() && self.commands.len() < COMMAND_LIMIT {
            self.commands.entry(task.to_owned()).or_insert(Command { name, shown: None, ended: false });
        }
    }

    /// Shows that a command runs in the background, or that it ended.
    fn command(&mut self, task: &str, ended_at: Option<i64>) -> Option<TurnEvent> {
        let command = self.commands.get_mut(task).filter(|command| !command.ended)?;
        let mut data = json!({ "type": "background", "name": command.name });
        let (item, status) = match (&command.shown, ended_at) {
            (Some((item, began)), Some(at)) => {
                data["startedAt"] = json!(began);
                data["endedAt"] = json!(at.max(*began));
                (item.clone(), "completed")
            }
            (None, None) => {
                let (item, now) = (new_interaction_id("itm"), chrono::Utc::now().timestamp_millis());
                data["startedAt"] = json!(now);
                command.shown = Some((item.clone(), now));
                self.any_command = true;
                (item, "running")
            }
            _ => return None,
        };
        command.ended = ended_at.is_some();
        Some(TurnEvent::Item {
            item, kind: "run_progress".to_owned(), status: status.to_owned(), data, native: None, images: Vec::new(),
        })
    }

    /// `system` messages about background tasks.
    pub(super) fn system(&mut self, message: &Value) -> Option<TurnEvent> {
        let task = message["task_id"].as_str().unwrap_or("");
        match message["subtype"].as_str()? {
            "background_tasks_changed" => {
                self.any_command |= message["tasks"].as_array().into_iter().flatten()
                    .any(|t| t["ambient"] != true && command_name(t["task_type"].as_str(), false).is_some());
                self.background = message["tasks"].as_array().into_iter().flatten()
                    .filter(|t| t["ambient"] != true && t["subagent_type"] != "main-session")
                    .filter(|t| !matches!(t["task_type"].as_str(), Some("local_bash" | "monitor_mcp" | "monitor_ws")))
                    .filter_map(|t| t["task_id"].as_str().map(str::to_owned))
                    .collect();
                self.any_background |= !self.background.is_empty();
                None
            }
            "task_started" => {
                let kind = message["task_type"].as_str();
                if matches!(kind, Some("local_bash" | "monitor_mcp" | "monitor_ws"))
                    || message["subagent_type"] == "main-session"
                {
                    return None;
                }
                let call = message["tool_use_id"].as_str();
                let known = call.and_then(|c| self.calls.get(c)).or_else(|| self.tasks.get(task)).cloned();
                let item = known.unwrap_or_else(|| new_interaction_id("itm"));
                self.tasks.insert(task.to_owned(), item.clone());
                if let Some(call) = call {
                    self.calls.entry(call.to_owned()).or_insert_with(|| item.clone());
                }
                let mut data = json!({ "nativeChild": task, "subagentType": message["subagent_type"] });
                let prompt = message["prompt"].as_str().map(|p| clip(p, PROMPT_LIMIT));
                if let Some(card) = self.records.get(&item) {
                    if let Some(prompt) = prompt.filter(|_| !card.data.contains_key("prompt")) {
                        data["prompt"] = json!(prompt);
                    }
                    return self.patch(&item, Some("running"), data);
                }
                data["origin"] = json!("native");
                data["title"] = message["description"].clone();
                data["lastActivity"] = Value::Null;
                data["result"] = Value::Null;
                if let Some(prompt) = prompt {
                    data["prompt"] = json!(prompt);
                }
                let Value::Object(data) = data else { unreachable!() };
                Some(self.put(&item, "subagent", "running", data, json!({ "provider": "claude", "item": call })))
            }
            "task_progress" => {
                let item = self.tasks.get(task)?.clone();
                let activity = ["summary", "last_tool_name", "description"].iter()
                    .find_map(|k| message[k].as_str());
                self.patch(&item, Some("running"), json!({ "lastActivity": activity, "usage": message["usage"] }))
            }
            "task_updated" => {
                let item = self.tasks.get(task)?.clone();
                let patch = &message["patch"];
                let status = patch["status"].as_str().map(|s| match s {
                    "completed" => "completed",
                    "failed" => "failed",
                    "killed" => "cancelled",
                    "paused" => "waiting",
                    "pending" => "pending",
                    _ => "running",
                });
                let mut data = json!({});
                for (field, source) in [("title", "description"), ("error", "error")] {
                    if let Some(text) = patch[source].as_str().filter(|s| !s.is_empty()) {
                        data[field] = json!(text);
                    }
                }
                self.patch(&item, status, data)
            }
            "task_notification" => {
                self.background.remove(task);
                let item = self.tasks.get(task)?.clone();
                let status = match message["status"].as_str() {
                    Some("completed") => "completed",
                    Some("failed") => "failed",
                    _ => "cancelled",
                };
                let mut data = json!({ "result": clip(message["summary"].as_str().unwrap_or(""), RESULT_LIMIT) });
                if message["usage"].is_object() {
                    data["usage"] = message["usage"].clone();
                }
                self.patch(&item, Some(status), data)
            }
            _ => None,
        }
    }

    /// The result of a call this struct owns. `None` when the call is not one of them.
    pub(super) fn result(&mut self, block: &Value) -> Option<TurnEvent> {
        let item = self.calls.get(block["tool_use_id"].as_str()?)?.clone();
        let kind = self.records.get(&item)?.kind;
        let failed = block["is_error"] == true;
        let text = tool_result_text(&block["content"]);
        let data = match kind {
            // An agent in the background answers its call at once. Its card ends with its own notice.
            "subagent" if !failed && self.records[&item].data["nativeChild"].as_str()
                .is_some_and(|task| self.background.contains(task)) => return self.patch(&item, None, json!({})),
            "subagent" if !failed && self.records[&item].data["result"].is_string() => json!({}),
            "subagent" => json!({ "result": clip(&text, RESULT_LIMIT) }),
            "file_change" if failed => json!({ "error": clip(&text, 4096) }),
            "file_change" => json!({}),
            "command" => json!({ "output": clip(&text, OUTPUT_LIMIT), "outputBytes": text.len(),
                "outputTruncated": text.len() > OUTPUT_LIMIT }),
            _ => json!({ "output": clip(&text, OUTPUT_LIMIT), "outputTruncated": text.len() > OUTPUT_LIMIT }),
        };
        let images = match kind {
            "subagent" | "file_change" => Vec::new(),
            _ => extract_tool_images(&block["content"], self.records[&item].data.get("input").and_then(image_name)).0,
        };
        self.patch(&item, Some(if failed { "failed" } else { "completed" }), data).map(|event| with_images(event, images))
    }

    /// A message of a subagent's own transcript: tagged records, never part of the thread's reply.
    pub(super) fn inner(&mut self, message: &Value, cwd: &Path) -> Vec<TurnEvent> {
        let Some(owner) = message["parent_tool_use_id"].as_str().and_then(|c| self.calls.get(c)).cloned() else {
            return Vec::new();
        };
        let blocks = message["message"]["content"].as_array().map(Vec::as_slice).unwrap_or_default();
        let mut events = Vec::new();
        if message["type"] == "user" {
            events.extend(blocks.iter().filter(|b| b["type"] == "tool_result").filter_map(|b| self.result(b)));
            return events;
        }
        if message["type"] != "assistant" || message["error"].is_string() {
            return events;
        }
        if let Some(text) = blocks.iter().find(|b| b["type"] == "text").and_then(|b| b["text"].as_str()) {
            let activity = strip_data_image_uris(text);
            events.extend(self.patch(&owner, Some("running"), json!({ "lastActivity": clip(&activity, 200) })));
        }
        for block in blocks {
            let turn = json!({ "provider": "claude", "turn": message["message"]["id"] });
            let mut images = Vec::new();
            let (kind, status, data, native) = match block["type"].as_str() {
                Some("text") => {
                    let (found, text) = extract_tool_images(&block["text"], None);
                    images = found;
                    ("assistant_message", "completed", json!({ "text": text.as_str().unwrap_or("") }), turn)
                }
                Some("thinking") => {
                    let text = block["thinking"].as_str().filter(|t| !t.trim().is_empty()).map(strip_data_image_uris);
                    ("reasoning", "completed", json!({ "summary": [], "text": text }), turn)
                }
                Some("redacted_thinking") => ("reasoning", "completed",
                    json!({ "summary": [], "text": null, "redacted": true }), turn),
                Some("tool_use") => {
                    let (call, name, input) =
                        (block["id"].as_str().unwrap_or(""), block["name"].as_str().unwrap_or("tool"), &block["input"]);
                    let native = json!({ "provider": "claude", "item": call });
                    match classify_claude_tool(name) {
                        "subagent" => {
                            events.extend(self.spawn(call, name, input, Some(&owner)));
                            continue;
                        }
                        // The thread has one plan, and questions have their own cards.
                        "plan" | "question" | "plan_review" => continue,
                        "command" => ("command", "running", json!({ "command": { "shell": input["command"] }, "cwd": cwd,
                            "commandActions": [], "exitCode": null, "description": input["description"] }), native),
                        "file_change" => ("file_change", "running",
                            json!({ "changes": file_change_input(name, input, cwd)["changes"] }), native),
                        _ => {
                            let (server, tool) = split_claude_tool_name(name);
                            ("tool_call", "running", json!({ "server": server, "name": tool, "input": input }), native)
                        }
                    }
                }
                _ => {
                    images = extract_tool_images(block, None).0;
                    if images.is_empty() {
                        continue;
                    }
                    ("assistant_message", "completed", json!({ "text": "" }), turn)
                }
            };
            let count = self.inner.entry(owner.clone()).or_default();
            if *count >= INNER_LIMIT {
                continue;
            }
            *count += 1;
            let item = new_interaction_id("itm");
            if let Some(call) = block["id"].as_str().filter(|_| status == "running") {
                self.calls.insert(call.to_owned(), item.clone());
            }
            let Value::Object(mut data) = data else { unreachable!() };
            data.insert("subagent".to_owned(), json!(owner));
            events.push(with_images(self.put(&item, kind, status, data, native), images));
        }
        events
    }

    /// The turn is over, and nothing it started still runs.
    pub(super) fn close(&mut self, status: &str) -> Vec<TurnEvent> {
        let open: Vec<String> = self.records.iter()
            .filter(|(_, r)| !is_final(&r.status)).map(|(item, _)| item.clone()).collect();
        open.iter().filter_map(|item| self.patch(item, Some(status), json!({}))).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(event: &TurnEvent) -> (&str, &str, &str, &Value) {
        let TurnEvent::Item { item, kind, status, data, .. } = event else { panic!("{event:?}") };
        (item, kind, status, data)
    }

    fn system(subtype: &str, extra: Value) -> Value {
        let mut message = json!({ "type": "system", "subtype": subtype, "task_id": "task_1" });
        message.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        message
    }

    #[test]
    fn a_subagent_has_one_card_and_never_goes_back_to_running() {
        let mut agents = Subagents::default();
        let input = json!({ "description": "Add numbers", "subagent_type": "general-purpose", "prompt": "é".repeat(1500) });
        let spawned = agents.spawn("tu_a", "Agent", &input, None).unwrap();
        let card = view(&spawned).0.to_owned();
        assert_eq!(view(&spawned).3["prompt"].as_str().unwrap().len(), 2048);
        for (message, status, field, value) in [
            (system("task_started", json!({ "tool_use_id": "tu_a", "subagent_type": "general-purpose" })), "running", "nativeChild", json!("task_1")),
            (system("task_progress", json!({ "last_tool_name": "Read" })), "running", "lastActivity", json!("Read")),
            (system("task_updated", json!({ "patch": { "status": "completed" } })), "completed", "title", json!("Add numbers")),
            (system("task_notification", json!({ "status": "completed", "summary": "37" })), "completed", "result", json!("37")),
            (system("task_progress", json!({ "last_tool_name": "Late" })), "completed", "result", json!("37")),
        ] {
            let event = agents.system(&message).unwrap();
            assert_eq!((view(&event).0, view(&event).2), (card.as_str(), status), "{message}");
            assert_eq!(view(&event).3[field], value);
        }
        assert!(agents.system(&json!({ "subtype": "task_started", "task_id": "sh", "task_type": "local_bash" })).is_none());
        assert!(agents.close("completed").is_empty());
    }

    #[test]
    fn a_command_shows_progress_only_in_the_background() {
        let mut agents = Subagents::default();
        let started = |id: &str, background: bool| json!({ "subtype": "task_started", "task_id": id,
            "task_type": "local_bash", "is_backgrounded": background });
        let done = |id: &str| json!({ "subtype": "task_notification", "task_id": id, "status": "completed" });
        assert!(agents.commands(&started("fg", false), false).is_empty());
        assert!(agents.commands(&done("fg"), false).is_empty());
        let running = agents.commands(&started("bg", true), true);
        let (item, kind, status, data) = view(&running[0]);
        assert_eq!((kind, status, &data["name"]), ("run_progress", "running", &json!("Monitor")));
        let listed = json!({ "subtype": "background_tasks_changed", "tasks": [{ "task_id": "bg", "task_type": "local_bash" }] });
        assert!(agents.commands(&listed, false).is_empty());
        let ended = agents.commands(&done("bg"), false);
        assert_eq!((view(&ended[0]).0, view(&ended[0]).2), (item, "completed"));
        assert!(agents.commands(&done("bg"), false).is_empty());
    }

    #[test]
    fn a_subagents_own_work_is_tagged_with_its_card() {
        let mut agents = Subagents::default();
        let card = view(&agents.spawn("tu_a", "Agent", &json!({}), None).unwrap()).0.to_owned();
        let inner = |kind: &str, content: Value| json!({ "type": kind, "parent_tool_use_id": "tu_a", "message": { "id": "m", "content": content } });
        let events = agents.inner(&inner("assistant", json!([
            { "type": "text", "text": "Computing" },
            { "type": "tool_use", "id": "tu_b", "name": "Bash", "input": { "command": "ls" } },
            { "type": "tool_use", "id": "tu_c", "name": "TodoWrite", "input": { "todos": [] } } ])), Path::new("/p"));
        let kinds: Vec<_> = events.iter().map(|e| view(e).1).collect();
        assert_eq!(kinds, ["subagent", "assistant_message", "command"]);
        assert!(events[1..].iter().all(|e| view(e).3["subagent"] == json!(card)));
        let done = agents.inner(&inner("user", json!([{ "type": "tool_result", "tool_use_id": "tu_b", "content": "a.txt" }])), Path::new("/p"));
        assert_eq!((view(&done[0]).2, &view(&done[0]).3["output"]), ("completed", &json!("a.txt")));
        assert_eq!(view(&agents.close("interrupted")[0]).2, "interrupted");
    }

    #[test]
    fn images_of_a_subagents_work_come_with_its_records() {
        const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let mut agents = Subagents::default();
        agents.spawn("tu_a", "Agent", &json!({}), None).unwrap();
        let inner = |kind: &str, content: Value| json!({ "type": kind, "parent_tool_use_id": "tu_a", "message": { "id": "m", "content": content } });
        let names = |event: &TurnEvent| {
            let TurnEvent::Item { images, .. } = event else { panic!("{event:?}") };
            images.iter().map(|image| image.name.clone()).collect::<Vec<_>>()
        };
        let events = agents.inner(&inner("assistant", json!([
            { "type": "text", "text": format!("See data:image/png;base64,{PNG}") },
            { "type": "tool_use", "id": "tu_r", "name": "Read", "input": { "file_path": "/p/shots/home.png" } },
            { "type": "tool_use", "id": "tu_b", "name": "Bash", "input": { "command": "shot" } } ])), Path::new("/p"));
        assert_eq!(names(&events[1]).len(), 1);
        assert_eq!(view(&events[1]).3["text"], "See [image]");
        let image = json!([{ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": PNG } }]);
        for (call, failed, expected) in [("tu_r", false, "home.png"), ("tu_b", true, "image-1.png")] {
            let done = agents.inner(&inner("user", json!([{ "type": "tool_result", "tool_use_id": call,
                "content": image, "is_error": failed }])), Path::new("/p"));
            assert_eq!((view(&done[0]).3["output"].as_str(), names(&done[0])), (Some("[image]"), vec![expected.to_owned()]));
        }
    }
}
