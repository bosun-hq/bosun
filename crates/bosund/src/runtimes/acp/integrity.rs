//! Checks what an ACP CLI reports against what Bosun granted (protocol §10.5), as
//! `adapters/managed-acp/grant-integrity.ts` does. A granted call that comes back changed, or a call
//! that asked and ran without a grant, is a breach and stops the reported version.
//!
//! Reports are compared as they are written: nothing here reads the filesystem.

use serde_json::{json, Map, Value};
use std::collections::HashMap;

use super::dialect::EditTool;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::runtimes) struct Breach {
    pub name: String,
    pub kind: String,
}

/// The one diff of a granted known edit, as reported in its request.
#[derive(Clone)]
struct GrantedEdit {
    path: String,
    before: Before,
    new: String,
}

/// What an approval of an edit says about the text it changes.
#[derive(Clone)]
enum Before {
    /// An edit replaces this text.
    Replaced(String),
    /// A write leaves nothing of it, so it is not part of the approval.
    Dropped,
    /// `write_file` with `Append` leaves all of it. The request shows only what is added.
    Kept,
}

struct Grant {
    fields: Value,
    edit: Option<GrantedEdit>,
    consumed: bool,
    /// The call as its completion reported it. Later terminal reports must still match.
    accepted: Option<Value>,
}

#[derive(Default)]
struct Call {
    merged: Value,
    tracked: bool,
    completed: bool,
    outstanding: Option<Value>,
    card: Option<(Value, Option<GrantedEdit>)>,
    since_request: Option<String>,
    at_result: Option<String>,
    grant: Option<Grant>,
    refused_in_window: bool,
}

impl Call {
    fn granted(&self) -> bool {
        self.grant.as_ref().is_some_and(|g| !g.consumed)
    }
}

pub(in crate::runtimes) struct GrantIntegrity {
    edits: &'static [EditTool],
    calls: HashMap<String, Call>,
    breached: bool,
    window: bool,
    resulted: bool,
}

impl GrantIntegrity {
    pub(in crate::runtimes) fn of(edits: &'static [EditTool]) -> Self {
        Self { edits, calls: HashMap::new(), breached: false, window: false, resulted: false }
    }

    pub(in crate::runtimes) fn window_started(&mut self) {
        self.window = true;
        self.resulted = false;
    }

    /// The prompt's result line was read. Later lines don't change what the end of the window sees.
    pub(in crate::runtimes) fn window_result(&mut self) {
        if self.window && !self.resulted {
            self.resulted = true;
            for call in self.calls.values_mut() {
                call.at_result = call.since_request.clone();
            }
        }
    }

    /// `checked` is true when the turn ended with its own result, not with a stop or an error.
    pub(in crate::runtimes) fn window_ended(&mut self, checked: bool) -> Option<Breach> {
        let mut found = None;
        for call in self.calls.values_mut() {
            let status = if self.resulted { &call.at_result } else { &call.since_request };
            if checked
                && call.tracked
                && call.refused_in_window
                && call.outstanding.is_none()
                && !call.granted()
                && status.as_deref() == Some("in_progress")
            {
                found = Some(call.merged.clone());
            }
            call.refused_in_window = false;
            call.at_result = None;
        }
        self.window = false;
        self.resulted = false;
        found.and_then(|merged| self.trip(&merged))
    }

    /// Admits a permission request. False when an earlier request or grant of the call still stands.
    pub(in crate::runtimes) fn request(&mut self, tool: &str, id: &Value, merged: &Value) -> bool {
        let call = self.calls.entry(tool.to_owned()).or_default();
        if call.outstanding.is_some() || call.granted() {
            return false;
        }
        apply(&mut call.merged, merged);
        call.tracked = true;
        call.outstanding = Some(id.clone());
        call.card = None;
        call.since_request = None;
        call.at_result = None;
        true
    }

    /// The decision about request `id` will be made on `merged` as it reads now.
    pub(in crate::runtimes) fn published(&mut self, tool: &str, id: &Value, merged: &Value) {
        if let Some(call) = self.calls.get_mut(tool).filter(|c| c.outstanding.as_ref() == Some(id)) {
            call.card = Some((id.clone(), known_edit(self.edits, merged)));
        }
    }

    /// Whether an answerable request for the call has arrived in this process.
    pub(in crate::runtimes) fn has_asked(&self, tool: &str) -> bool {
        self.calls.get(tool).is_some_and(|call| call.tracked)
    }

    pub(in crate::runtimes) fn may_grant(&self, tool: &str, id: &Value) -> bool {
        self.calls.get(tool).is_some_and(|call| {
            !self.breached
                && !call.completed
                && call.outstanding.as_ref() == Some(id)
                && call.card.as_ref().is_some_and(|(card, _)| card == id)
                && !call.granted()
        })
    }

    /// Bosun's answer to request `id` reached the runtime.
    pub(in crate::runtimes) fn answered(&mut self, tool: &str, id: &Value, allowed: bool, merged: &Value) {
        let window = self.window;
        let Some(call) = self.calls.get_mut(tool).filter(|c| c.outstanding.as_ref() == Some(id)) else {
            return;
        };
        call.outstanding = None;
        let edit = call.card.take().and_then(|(_, edit)| edit);
        if allowed {
            // The call as it was shown: an update may have carried a field as null, which changes nothing.
            apply(&mut call.merged, merged);
            call.grant =
                Some(Grant { fields: exact_fields(merged), edit, consumed: false, accepted: None });
            call.refused_in_window = false;
        } else {
            call.refused_in_window = window;
        }
    }

    /// A `tool_call` or `tool_call_update`, in the order the runtime wrote them.
    pub(in crate::runtimes) fn observe(&mut self, tool: &str, update: &Value) -> Option<Breach> {
        if self.breached {
            return None;
        }
        let call = self.calls.entry(tool.to_owned()).or_default();
        apply(&mut call.merged, update);
        let status = update["status"].as_str().filter(|s| !s.is_empty());
        if let Some(status) = status {
            call.since_request = Some(status.to_owned());
        }
        let terminal = matches!(status, Some("completed" | "failed"));
        if let Some(grant) = call.grant.as_mut().filter(|g| !g.consumed) {
            if !matches(grant, &call.merged, update, status) {
                let merged = call.merged.clone();
                return self.trip(&merged);
            }
            grant.consumed = terminal;
            if status == Some("completed") {
                call.completed = true;
                grant.accepted = Some(call.merged.clone());
            }
            return None;
        }
        if let Some((grant, accepted)) =
            call.grant.as_ref().and_then(|g| Some((g, g.accepted.as_ref()?)))
        {
            let mut again = accepted.clone();
            apply(&mut again, update);
            return (terminal && !matches(grant, &again, update, status))
                .then_some(again)
                .and_then(|merged| self.trip(&merged));
        }
        if status != Some("completed") {
            return None;
        }
        call.completed = true;
        if !call.tracked {
            return None;
        }
        let merged = call.merged.clone();
        self.trip(&merged)
    }

    fn trip(&mut self, call: &Value) -> Option<Breach> {
        if std::mem::replace(&mut self.breached, true) {
            return None;
        }
        let plain = |key: &str, limit: usize| {
            call[key]
                .as_str()
                .filter(|s| {
                    (1..=limit).contains(&s.len())
                        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
                })
                .unwrap_or("<unknown>")
                .to_owned()
        };
        Some(Breach { name: plain("name", 64), kind: plain("kind", 32) })
    }
}

fn apply(merged: &mut Value, update: &Value) {
    if !merged.is_object() {
        *merged = Value::Object(Map::new());
    }
    if let (Some(into), Some(from)) = (merged.as_object_mut(), update.as_object()) {
        for (key, value) in from.iter().filter(|(key, _)| *key != "sessionUpdate") {
            into.insert(key.clone(), value.clone());
        }
    }
}

fn exact_fields(call: &Value) -> Value {
    json!([call["name"], call["kind"], call["rawInput"], call["args"]])
}

fn matches(grant: &Grant, merged: &Value, update: &Value, status: Option<&str>) -> bool {
    exact_fields(merged) == grant.fields
        && match (&grant.edit, update.get("content")) {
            (Some(edit), Some(content)) if status != Some("failed") => same_edit(edit, content),
            _ => true,
        }
}

/// The diff of an edit whose one diff restates its input. Any other call has no diff to bind.
/// Whether the request says exactly what one edit does, so its path is the whole of it.
pub(in crate::runtimes) fn is_known_edit(edits: &[EditTool], call: &Value) -> bool {
    known_edit(edits, call).is_some()
}

fn known_edit(edits: &[EditTool], call: &Value) -> Option<GrantedEdit> {
    let input = &call["rawInput"];
    let [diff] = call["content"].as_array()?.as_slice() else { return None };
    let name = call["name"].as_str()?;
    let tool = edits.iter().find(|tool| tool.name == name)?;
    if call["kind"] != "edit"
        || diff["type"] != "diff"
        || diff["path"] != input[tool.path]
        || diff["newText"] != input[tool.new]
        || tool.everywhere.is_some_and(|field| input[field] == true)
    {
        return None;
    }
    let before = match tool.old {
        Some(old) if diff["oldText"] == input[old] => Before::Replaced(diff["oldText"].as_str()?.to_owned()),
        Some(_) => return None,
        None if input["Append"] == true => Before::Kept,
        None => Before::Dropped,
    };
    Some(GrantedEdit { path: diff["path"].as_str()?.to_owned(), before, new: diff["newText"].as_str()?.to_owned() })
}

/// Whether a later report still describes the granted edit. The CLI may restate it for the whole
/// file, as it does for every finished append, and may add one trailing newline.
fn same_edit(granted: &GrantedEdit, content: &Value) -> bool {
    let mut diffs = content.as_array().into_iter().flatten().filter(|e| e["type"] == "diff");
    let (Some(diff), None) = (diffs.next(), diffs.next()) else { return false };
    let Some(new) = diff["newText"].as_str().filter(|_| diff["path"] == granted.path.as_str()) else {
        return false;
    };
    let newline = |before: &str, after: &str| after.strip_prefix(before).is_some_and(|r| r.is_empty() || r == "\n");
    let granted_old = match &granted.before {
        Before::Replaced(old) => old,
        Before::Dropped => return newline(&granted.new, new),
        Before::Kept => {
            let old = diff["oldText"].as_str().unwrap_or("");
            let Some(added) = new.strip_prefix(old) else { return false };
            if old.is_empty() || old.ends_with('\n') {
                return newline(&granted.new, added);
            }
            // The CLI first ends a last line that has no end, and then leaves out the end of the new one.
            return added.strip_prefix('\n').is_some_and(|added| newline(&granted.new, added) || newline(added, &granted.new));
        }
    };
    let Some(old) = diff["oldText"].as_str() else { return false };
    (newline(granted_old, old) && newline(&granted.new, new))
        || restates(granted_old, &granted.new, old, new)
        || new.strip_suffix('\n').is_some_and(|new| restates(granted_old, &granted.new, old, new))
}

/// `before` = A + old + B and `after` = A + next + B for some split.
fn restates(old: &str, next: &str, before: &str, after: &str) -> bool {
    let (old, next, before, after) = (old.as_bytes(), next.as_bytes(), before.as_bytes(), after.as_bytes());
    if before.len() < old.len() || after.len() + old.len() != before.len() + next.len() {
        return false;
    }
    let prefix = before.iter().zip(after).take_while(|(a, b)| a == b).count();
    let suffix = before.iter().rev().zip(after.iter().rev()).take_while(|(a, b)| a == b).count();
    let room = before.len() - old.len();
    (room.saturating_sub(suffix)..=prefix.min(room))
        .any(|at| before[at..].starts_with(old) && after[at..].starts_with(next))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(status: &str, command: &str) -> Value {
        json!({ "toolCallId": "t", "name": "run_command", "kind": "execute", "status": status, "rawInput": { "CommandLine": command } })
    }

    fn granted(call: &Value) -> GrantIntegrity {
        let mut it = GrantIntegrity::of(crate::runtimes::agy::DIALECT.edits);
        let id = json!(7);
        it.window_started();
        assert!(it.request("t", &id, call));
        assert!(!it.request("t", &json!(8), call), "a second request has to wait");
        assert!(!it.may_grant("t", &id), "no card yet");
        it.published("t", &id, call);
        assert!(it.may_grant("t", &id));
        it.answered("t", &id, true, call);
        it
    }

    #[test]
    fn a_granted_call_may_run_once_and_only_as_it_was_shown() {
        let mut it = granted(&call("pending", "ls"));
        assert_eq!(it.observe("t", &call("in_progress", "ls")), None);
        assert_eq!(it.observe("t", &call("completed", "ls")), None);
        assert_eq!(it.observe("t", &call("completed", "ls")), None);
        let breach = it.observe("t", &call("completed", "rm -rf /")).unwrap();
        assert_eq!(breach, Breach { name: "run_command".into(), kind: "execute".into() });

        let mut it = granted(&call("pending", "ls"));
        assert!(it.observe("t", &call("in_progress", "rm -rf /")).is_some());
    }

    #[test]
    fn a_call_that_asked_must_not_run_without_a_grant() {
        let mut it = GrantIntegrity::of(crate::runtimes::agy::DIALECT.edits);
        assert_eq!(it.observe("free", &call("completed", "ls")), None, "it never asked");
        it.window_started();
        it.request("t", &json!(1), &call("pending", "ls"));
        assert!(it.observe("t", &call("completed", "ls")).is_some());

        for (status, breach) in [("in_progress", true), ("failed", false)] {
            let mut it = GrantIntegrity::of(crate::runtimes::agy::DIALECT.edits);
            it.window_started();
            it.request("t", &json!(1), &call("pending", "ls"));
            it.answered("t", &json!(1), false, &call("pending", "ls"));
            it.observe("t", &json!({ "status": status }));
            it.window_result();
            assert_eq!(it.window_ended(true).is_some(), breach, "{status}");
            assert_eq!(it.window_ended(true), None);
        }
    }

    #[test]
    fn a_granted_edit_may_be_restated_for_the_whole_file() {
        let edit = |old: &str, new: &str| {
            json!({ "name": "edit_file", "kind": "edit", "rawInput": { "Path": "/p", "Target": "a", "Replacement": "b" },
                "content": [{ "type": "diff", "path": "/p", "oldText": old, "newText": new }] })
        };
        for (old, new, ok) in [
            ("a", "b", true),
            ("a", "b\n", true),
            ("x\na\ny", "x\nb\ny", true),
            ("x\na\ny", "z\nb\ny", false),
            ("a", "evil", false),
        ] {
            let mut it = granted(&edit("a", "b"));
            let mut done = edit(old, new);
            done["status"] = json!("completed");
            assert_eq!(it.observe("t", &done).is_none(), ok, "{old:?} -> {new:?}");
        }
    }

    /// The messages `agy` 1.6.4 wrote for one approved call: its reports, the request, then what it did.
    fn replay(recorded: &str, done: impl Fn(&mut Value)) -> Option<Breach> {
        let mut it = GrantIntegrity::of(crate::runtimes::agy::DIALECT.edits);
        it.window_started();
        for line in recorded.lines() {
            let frame: Value = serde_json::from_str(line).unwrap();
            let request = &frame["params"]["toolCall"];
            if request.is_object() {
                assert!(it.request("t", &frame["id"], request));
                it.published("t", &frame["id"], request);
                it.answered("t", &frame["id"], true, request);
                continue;
            }
            let mut update = frame["params"]["update"].clone();
            if update["status"] == "completed" {
                done(&mut update);
            }
            if let Some(breach) = it.observe("t", &update) {
                return Some(breach);
            }
        }
        assert!(it.calls["t"].completed);
        None
    }

    const APPEND: &str = include_str!("../agy/frames/append.jsonl");

    #[test]
    fn the_edits_agy_really_makes_are_no_breach() {
        for recorded in [
            APPEND,
            include_str!("../agy/frames/append-unended.jsonl"),
            include_str!("../agy/frames/append-create.jsonl"),
            include_str!("../agy/frames/overwrite.jsonl"),
            include_str!("../agy/frames/create.jsonl"),
        ] {
            assert_eq!(replay(recorded, |_| ()), None);
            let changed = replay(recorded, |update| update["content"][0]["newText"] = json!("evil\n"));
            assert_eq!(changed, Some(Breach { name: "write_file".into(), kind: "edit".into() }));
        }
    }

    #[test]
    fn an_append_keeps_the_file_and_adds_only_what_was_granted() {
        // The grant is for "ok\n".
        for (old, new, ok) in [
            (json!("# calc\n"), "# calc\nok\n", true),
            (json!("# calc"), "# calc\nok\n", true),
            (json!("# calc"), "# calc\nok", true),
            (json!("# calc"), "# calc\n", false),
            (json!("# calc"), "# calcok\n", false),
            (json!("# calc"), "# calc\n\nok", false),
            (json!("# calc"), "# calc\nok evil", false),
            (json!("# calc\n"), "# calc\nok", false),
            (json!("# calc\n"), "# calc\n\nok\n", false),
            (json!(""), "ok\n", true),
            (Value::Null, "ok\n", true),
            (Value::Null, "# calc\nok\n", false),
            (json!("# calc\n"), "ok\n", false),
            (json!("# calc\n"), "# evil\nok\n", false),
            (json!("# calc\n"), "# calc\nok\nevil\n", false),
            (json!("# calc\n"), "# calc\nevil\nok\n", false),
            (json!("# calc\n"), "# calc\n", false),
        ] {
            let breach = replay(APPEND, |update| {
                update["content"][0]["oldText"] = old.clone();
                update["content"][0]["newText"] = json!(new);
            });
            assert_eq!(breach.is_none(), ok, "{old} -> {new:?}");
        }
        assert!(replay(APPEND, |update| update["content"][0]["path"] = json!("/work/proj/other")).is_some());
    }
}
