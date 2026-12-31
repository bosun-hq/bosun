//! Records that need more than one app-server message: subagent cards, token usage per turn and
//! questions attached to a message. Matches the same parts of `apps/bosund/src/adapters/codex/index.ts`.

use serde_json::{json, Map, Value};
use std::collections::HashMap;

use crate::approvals::compute_question_bind;
use crate::protocol::RecordBody;
use crate::runtimes::TurnEvent;

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|s| !s.is_empty())
}

fn native(thread: &str, params: &Value, item: &Value) -> Value {
    let mut native = json!({ "provider": "codex", "thread": thread });
    if let Some(turn) = text(params, "turnId") {
        native["turn"] = json!(turn);
    }
    if let Some(id) = text(item, "id") {
        native["item"] = json!(id);
    }
    native
}

#[derive(Clone)]
struct Child {
    status: &'static str,
    data: Map<String, Value>,
    native: Value,
}

/// One card per native subagent, kept for as long as the app-server runs.
#[derive(Default)]
pub(super) struct Subagents {
    children: HashMap<String, Child>,
    /// Calls seen only as started. The completed half may leave out the prompt or the receivers.
    started: HashMap<String, Value>,
}

fn is_live(status: &str) -> bool {
    matches!(status, "pending" | "running")
}

impl Subagents {
    pub(super) fn knows(&self, child: &str) -> bool {
        self.children.contains_key(child)
    }

    pub(super) fn field(&self, child: &str, name: &str) -> Option<String> {
        self.children.get(child)?.data.get(name)?.as_str().map(str::to_owned)
    }

    /// Names the thread that shows the transcript, in every later version of the card.
    pub(super) fn link(&mut self, child: &str, thread: &str) {
        if let Some(child) = self.children.get_mut(child) {
            child.data.insert("childThread".to_owned(), json!(thread));
        }
    }

    /// Takes up a card that an earlier app-server process of the same thread left.
    pub(super) fn recall(&mut self, own: &str, child: &str, saved: RecordBody) {
        let native = saved.native.unwrap_or(Value::Null);
        let status = ["pending", "running", "completed", "failed", "cancelled", "interrupted"].into_iter()
            .find(|status| *status == saved.status);
        if let (Some(status), Value::Object(data), true) = (status, saved.data, native["thread"] == own) {
            self.children.insert(child.to_owned(), Child { status, data, native });
        }
    }

    /// Takes over the item kinds about subagents. `None` for every other item.
    pub(super) fn item(&mut self, own: &str, params: &Value, completed: bool) -> Option<Vec<TurnEvent>> {
        let item = &params["item"];
        match item["type"].as_str()? {
            "collabAgentToolCall" => Some(self.collaboration(own, params, item, completed)),
            "subAgentActivity" => Some(self.activity(own, params, item).into_iter().collect()),
            _ => None,
        }
    }

    fn collaboration(&mut self, own: &str, params: &Value, item: &Value, completed: bool) -> Vec<TurnEvent> {
        if text(item, "senderThreadId").is_some_and(|sender| sender != own) {
            return Vec::new();
        }
        let id = item["id"].as_str().unwrap_or("").to_owned();
        let started = if completed {
            self.started.remove(&id).unwrap_or(Value::Null)
        } else {
            self.started.insert(id, item.clone());
            Value::Null
        };
        let receivers = |item: &Value| -> Vec<String> {
            item["receiverThreadIds"].as_array().into_iter().flatten()
                .filter_map(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned).collect()
        };
        let mut named = receivers(item);
        if named.is_empty() {
            named = receivers(&started);
        }
        let spawn = item["tool"] == "spawnAgent";
        let mut events = Vec::new();
        for child in named {
            let previous = self.children.get(&child).cloned();
            let state = &item["agentsStates"][&child];
            let observed = match state["status"].as_str() {
                Some("pendingInit") => Some("pending"),
                Some("running") => Some("running"),
                Some("completed") => Some("completed"),
                Some("interrupted") => Some("interrupted"),
                Some("errored") => Some("failed"),
                Some("shutdown") => Some("cancelled"),
                None if spawn && matches!(item["status"].as_str(), Some("inProgress" | "completed")) => Some("pending"),
                _ => None,
            };
            if child == own
                || (!spawn && (previous.is_none() || (observed.is_none() && state["status"] != "notFound")))
                || !accepts(previous.as_ref(), observed)
            {
                continue;
            }
            let status = match (observed, &previous) {
                (Some("pending"), Some(previous)) => previous.status,
                (Some(observed), _) => observed,
                (None, Some(previous)) => previous.status,
                (None, None) => continue,
            };
            let mut data = previous.map(|p| p.data).unwrap_or_default();
            if spawn {
                data.insert("tool".to_owned(), json!("spawnAgent"));
                for (field, source) in [("title", "prompt"), ("model", "model"), ("reasoningEffort", "reasoningEffort")] {
                    if let Some(value) = text(item, source).or_else(|| text(&started, source)) {
                        data.insert(field.to_owned(), json!(value));
                    }
                }
            }
            if state.is_object() {
                data.insert("agentsStates".to_owned(), json!({ &child: state }));
            }
            if let Some(message) = text(state, "message") {
                data.insert("result".to_owned(), json!(message));
            }
            events.push(self.record(own, &child, status, data, native(own, params, item)));
        }
        events
    }

    fn activity(&mut self, own: &str, params: &Value, item: &Value) -> Option<TurnEvent> {
        let child = text(item, "agentThreadId").filter(|child| *child != own)?;
        let previous = self.children.get(child).cloned();
        let observed = match item["kind"].as_str() {
            Some("started") => Some("running"),
            Some("completed") => Some("completed"),
            Some("interrupted") => Some("interrupted"),
            _ => None,
        };
        let status = observed.or(previous.as_ref().map(|p| p.status))?;
        if !accepts(previous.as_ref(), observed) {
            return None;
        }
        let mut data = previous.map(|p| p.data).unwrap_or_default();
        if observed.is_some() {
            data.remove("agentsStates");
        }
        data.insert("lastActivity".to_owned(), item["kind"].clone());
        for field in ["agentPath", "model", "reasoningEffort"] {
            if let Some(value) = text(item, field) {
                data.insert(field.to_owned(), json!(value));
            }
        }
        Some(self.record(own, child, status, data, native(own, params, item)))
    }

    /// A message of another native thread. It counts only for a subagent of this thread.
    pub(super) fn foreign(&mut self, own: &str, method: &str, params: &Value) -> Option<TurnEvent> {
        let id = text(params, "threadId")?;
        let mut child = self.children.get(id)?.clone();
        let status = match method {
            "turn/started" => {
                child.data.remove("agentsStates");
                child.data.remove("result");
                child.data.insert("lastActivity".to_owned(), json!("started"));
                "running"
            }
            "turn/completed" => {
                child.data.remove("agentsStates");
                child.data.insert("lastActivity".to_owned(), Value::Null);
                match params["turn"]["status"].as_str() {
                    Some("completed") => "completed",
                    Some("interrupted") => "interrupted",
                    Some("cancelled") => "cancelled",
                    _ => "failed",
                }
            }
            "item/completed" if params["item"]["type"] == "agentMessage" => {
                child.data.insert("result".to_owned(), json!(text(&params["item"], "text")?));
                child.status
            }
            _ => return None,
        };
        Some(self.record(own, id, status, child.data, child.native))
    }

    /// The parent stopped watching. What still ran is no longer known to run.
    pub(super) fn interrupted(&mut self, own: &str) -> Vec<TurnEvent> {
        self.started.clear();
        let live: Vec<(String, Child)> = self.children.iter()
            .filter(|(_, child)| is_live(child.status))
            .map(|(id, child)| (id.clone(), child.clone()))
            .collect();
        live.into_iter().map(|(id, mut child)| {
            child.data.insert("agentsStates".to_owned(), json!({ &id: { "status": "notFound" } }));
            child.data.insert("lastActivity".to_owned(), Value::Null);
            self.record(own, &id, child.status, child.data, child.native)
        }).collect()
    }

    fn record(
        &mut self,
        own: &str,
        id: &str,
        status: &'static str,
        mut data: Map<String, Value>,
        native: Value,
    ) -> TurnEvent {
        for field in ["title", "model", "reasoningEffort", "result"] {
            data.entry(field).or_insert(Value::Null);
        }
        data.insert("origin".to_owned(), json!("native"));
        data.insert("nativeChild".to_owned(), json!(id));
        data.insert("parent".to_owned(), json!(own));
        self.children.insert(id.to_owned(), Child { status, data: data.clone(), native: native.clone() });
        TurnEvent::Item {
            item: format!("codex:child:{id}"),
            kind: "subagent".to_owned(),
            status: status.to_owned(),
            data: Value::Object(data),
            native: Some(native),
            images: Vec::new(),
        }
    }
}

/// A parent's snapshot can describe an earlier run of a worker, so it never reopens a closed card.
fn accepts(previous: Option<&Child>, observed: Option<&str>) -> bool {
    previous.is_none_or(|p| is_live(p.status)) || observed.is_some_and(|status| !is_live(status))
}

type Counts = [u64; 4];
const FIELDS: [(&str, &str); 4] = [
    ("inputTokens", "input"),
    ("cachedInputTokens", "cachedInput"),
    ("outputTokens", "output"),
    ("reasoningOutputTokens", "reasoning"),
];

/// Codex reports totals for the whole thread. The record needs what this turn used.
#[derive(Default)]
pub(super) struct UsageMeter {
    pub model: Option<String>,
    total: Option<Counts>,
    baseline: Option<Counts>,
    usage: Option<Value>,
}

impl UsageMeter {
    pub(super) fn start_at_zero(&mut self) {
        self.total = Some([0; 4]);
    }

    pub(super) fn begin(&mut self) {
        self.baseline = self.total;
        self.usage = None;
    }

    /// False when Codex only repeats the total it told last.
    pub(super) fn observe(&mut self, raw: &Value) -> bool {
        let sample = |value: &Value| -> Option<Counts> {
            let mut counts = [0; 4];
            for (slot, (name, _)) in counts.iter_mut().zip(FIELDS) {
                *slot = value[name].as_u64()?;
            }
            Some(counts)
        };
        let since = |total: Counts, base: Counts| -> Option<Counts> {
            let mut counts = [0; 4];
            for i in 0..4 {
                counts[i] = total[i].checked_sub(base[i])?;
            }
            Some(counts)
        };
        let (Some(total), Some(last)) = (sample(&raw["total"]), sample(&raw["last"])) else { return true };
        if self.total.replace(total) == Some(total) {
            return false;
        }
        let used = self.baseline.and_then(|base| since(total, base));
        if used.is_none() {
            self.baseline = since(total, last);
        }
        let mut usage = json!({
            "basis": if used.is_some() { "turn_delta" } else { "last_request" },
            "last": raw["last"], "total": raw["total"], "modelContextWindow": raw["modelContextWindow"],
        });
        for (count, (_, name)) in used.unwrap_or(last).into_iter().zip(FIELDS) {
            usage[name] = json!(count);
        }
        self.usage = Some(usage);
        true
    }

    pub(super) fn finish(&mut self, turn: &str, own: &str) -> Option<TurnEvent> {
        let mut usage = self.usage.take()?;
        if let Some(model) = &self.model {
            usage["model"] = json!(model);
        }
        Some(TurnEvent::Item {
            item: format!("usage:{turn}"),
            kind: "usage".to_owned(),
            status: "completed".to_owned(),
            data: usage,
            native: Some(json!({ "provider": "codex", "thread": own, "turn": turn })),
            images: Vec::new(),
        })
    }
}

/// Questions Codex adds to a message. It does not wait: the answer is a message that names the question.
pub(super) fn follow_up_questions(own: &str, params: &Value, runtime_gen: &str) -> Vec<TurnEvent> {
    let item = &params["item"];
    let id = item["id"].as_str().unwrap_or("message");
    let questions = item["questions"].as_array().map(Vec::as_slice).unwrap_or_default();
    let asked: Vec<(&str, Vec<Value>)> = questions.iter().filter_map(|question| {
        let options = question["options"].as_array().into_iter().flatten()
            .filter_map(Value::as_str).filter(|s| !s.is_empty())
            .map(|label| json!({ "label": label })).collect();
        Some((text(question, "title")?, options))
    }).collect();
    // One message answers all of them, so they share a card. One card holds up to four.
    asked.chunks(4).enumerate().filter_map(|(index, asked)| {
        let request = format!("question:{id}:{index}");
        let questions: Value = asked.iter().enumerate().map(|(n, (prompt, options))| {
            json!({ "id": format!("{request}:{n}"), "header": "", "prompt": prompt, "options": options,
                "multiSelect": false, "allowOther": true })
        }).collect();
        let bind = compute_question_bind(&request, &questions, runtime_gen).ok()?;
        Some(TurnEvent::Item {
            item: request.clone(),
            kind: "question".to_owned(),
            status: "completed".to_owned(),
            data: json!({ "request": request, "questions": questions, "answer": null,
                "runtimeGen": runtime_gen, "delivery": "follow_up", "linked": true, "bind": bind }),
            native: Some(native(own, params, item)),
            images: Vec::new(),
        })
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(event: &TurnEvent) -> (&str, &str, &Value) {
        let TurnEvent::Item { item, status, data, .. } = event else { panic!("{event:?}") };
        (item, status, data)
    }

    #[test]
    fn a_subagent_has_one_card_from_spawn_to_result() {
        let mut agents = Subagents::default();
        let call = |status: &str, tool: &str, extra: Value| {
            let mut item = json!({ "type": "collabAgentToolCall", "id": "c", "tool": tool, "status": status, "senderThreadId": "own" });
            item.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            json!({ "threadId": "own", "turnId": "t", "item": item })
        };
        let begin = call("inProgress", "spawnAgent", json!({ "prompt": "Look", "model": "m", "receiverThreadIds": [] }));
        assert!(agents.item("own", &begin, false).unwrap().is_empty());
        let end = call("completed", "spawnAgent", json!({ "receiverThreadIds": ["kid"] }));
        let events = agents.item("own", &end, true).unwrap();
        let (item, status, data) = card(&events[0]);
        assert_eq!((item, status), ("codex:child:kid", "pending"));
        assert_eq!((&data["title"], &data["model"], &data["parent"]), (&json!("Look"), &json!("m"), &json!("own")));

        let event = agents.foreign("own", "turn/started", &json!({ "threadId": "kid" })).unwrap();
        assert_eq!(card(&event).1, "running");
        assert!(agents.foreign("own", "turn/started", &json!({ "threadId": "stranger" })).is_none());
        let wait = call("completed", "wait", json!({ "receiverThreadIds": ["kid"],
            "agentsStates": { "kid": { "status": "completed", "message": "Found" } } }));
        let events = agents.item("own", &wait, true).unwrap();
        assert_eq!((card(&events[0]).1, &card(&events[0]).2["result"]), ("completed", &json!("Found")));
        // A late snapshot of the parent does not reopen the card.
        let late = call("completed", "wait", json!({ "receiverThreadIds": ["kid"], "agentsStates": { "kid": { "status": "running" } } }));
        assert!(agents.item("own", &late, true).unwrap().is_empty());
        assert!(agents.interrupted("own").is_empty());
    }

    #[test]
    fn a_turns_usage_is_the_growth_of_the_threads_total() {
        let counts = |n: u64| json!({ "inputTokens": n, "cachedInputTokens": 0, "outputTokens": n, "reasoningOutputTokens": 0 });
        let mut meter = UsageMeter { model: Some("m".into()), ..Default::default() };
        meter.begin();
        meter.observe(&json!({ "total": counts(100), "last": counts(10), "modelContextWindow": 1000 }));
        meter.observe(&json!({ "total": counts(130), "last": counts(30) }));
        let event = meter.finish("t1", "own").unwrap();
        let (item, _, data) = card(&event);
        assert_eq!((item, &data["input"], &data["basis"], &data["model"]),
            ("usage:t1", &json!(40), &json!("turn_delta"), &json!("m")));
        meter.begin();
        meter.observe(&json!({ "total": counts(135), "last": counts(5) }));
        assert_eq!(card(&meter.finish("t2", "own").unwrap()).2["input"], 5);
        meter.begin();
        assert!(meter.finish("t3", "own").is_none());

        // All of a new thread's total belongs to its first turn.
        let mut meter = UsageMeter::default();
        meter.start_at_zero();
        meter.begin();
        meter.observe(&json!({ "total": counts(20), "last": counts(10) }));
        assert_eq!(card(&meter.finish("t1", "own").unwrap()).2["input"], 20);
    }
}
