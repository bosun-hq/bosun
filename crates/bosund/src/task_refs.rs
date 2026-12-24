//! Captured passages a parent shows to its subtask.
//!
//! The child gets the passage as it was captured, and while it works also the file the passage is from,
//! as long as that file has not changed. The rest of the parent's thread and files stays closed to it.

use std::time::Duration;

use serde_json::{json, Value};
use tracing::error;

use crate::crypto::{b64u, sha256_parts, DeviceRole};
use crate::engine::EngineShared;
use crate::files::{StoredRefEntry, MAX_REF_SNAPSHOT_BYTES};
use crate::identity_ext::DeviceInfo;
use crate::protocol::TaskState;

const MAX_REFS: usize = 32;
const READ_TIMEOUT: Duration = Duration::from_secs(5);

/// Reads `[{ "ref": id }]`. Every one must have been captured in `thread`.
pub(crate) fn chosen(shared: &EngineShared, thread: &str, refs: Option<&Value>) -> Result<Vec<String>, &'static str> {
    let Some(refs) = refs.filter(|refs| !refs.is_null()) else {
        return Ok(Vec::new());
    };
    let refs = refs.as_array().filter(|refs| refs.len() <= MAX_REFS).ok_or("invalid")?;
    let mut ids: Vec<String> = Vec::new();
    for entry in refs {
        let id = entry["ref"].as_str().filter(|id| !ids.iter().any(|known| known == id)).ok_or("invalid")?;
        shared.stored_ref(id).filter(|stored| stored.thread == thread).ok_or("invalid_ref")?;
        ids.push(id.to_owned());
    }
    Ok(ids)
}

pub(crate) fn to_json(ids: &[String]) -> Value {
    ids.iter().map(|id| json!({ "ref": id })).collect()
}

/// The passages as `target` gets them. An older daemon does not know the copies.
pub(crate) fn to_wire(shared: &EngineShared, target: &str, ids: &[String]) -> Value {
    if !shared.peer_inventories.lock().unwrap().get(target).is_some_and(|peer| peer.inventory["taskRefCopies"] == true) {
        return to_json(ids);
    }
    ids.iter()
        .filter_map(|id| Some(json!({ "ref": id, "record": shared.stored_ref(id)?.record })))
        .collect()
}

/// Checks the passages of an incoming spawn and returns those that came with their contents.
pub(crate) fn from_wire(refs: &Value, parent_thread: &str, source: &str) -> Result<Vec<(String, StoredRefEntry)>, &'static str> {
    let refs = refs.as_array().filter(|refs| refs.len() <= MAX_REFS).ok_or("invalid")?;
    let mut entries = Vec::new();
    for entry in refs {
        let Some(record) = entry.get("record") else {
            continue;
        };
        let id = entry["ref"].as_str().ok_or("invalid")?;
        let stored = StoredRefEntry { thread: parent_thread.to_owned(), record: record.clone(), root: None };
        crate::files::handle_read_ref(&json!({ "op": "read_ref", "ref": id }), source, |_| Some(stored.clone()))
            .map_err(|_| "invalid")?;
        entries.push((id.to_owned(), stored));
    }
    Ok(entries)
}

/// Lets `child` read the passages.
pub(crate) fn share(shared: &EngineShared, child: &str, entries: impl IntoIterator<Item = (String, StoredRefEntry)>) {
    for (id, mut entry) in entries {
        entry.root = None;
        if let Err(err) = shared.events.put_reference(&format!("{child}/{id}"), &entry) {
            error!(thread = %child, id, error = %err, "failed to share a reference with a subtask");
        }
    }
}

/// Answers `read_ref` for `thread`: a passage captured in it, or one its parent shared.
pub(crate) async fn read_tool(shared: &EngineShared, thread: &str, args: &Value) -> Result<Value, &'static str> {
    let mut request = json!({ "op": "read_ref", "ref": args.get("ref").or_else(|| args.get("id")) });
    if let Some(range) = args.get("range") {
        request["range"] = range.clone();
    }
    let id = crate::files::parse_read_ref(&request)?.ref_id;
    let own = &shared.identity.device;
    if let Some(entry) = shared.stored_ref(&id).filter(|entry| entry.thread == thread) {
        return crate::files::handle_read_ref(&request, own, |_| Some(entry));
    }
    let mut entry = shared.stored_ref(&format!("{thread}/{id}")).ok_or("not_found")?;
    let machine = entry.record["data"]["machine"].as_str().unwrap_or_default().to_owned();
    let mut reference = if machine == *own {
        if granted(shared, own, Some(thread), &id) {
            entry.root = shared.stored_ref(&id).and_then(|original| original.root);
        }
        crate::files::handle_read_ref(&request, own, |_| Some(entry.clone()))?
    } else {
        match read_from_source(shared, thread, &machine, &id, &request).await {
            Some(answer) => match checked_answer(&answer, &request, &machine, &entry) {
                Err("unavailable") => crate::files::handle_read_ref(&request, &machine, |_| Some(entry.clone()))?,
                checked => checked?,
            },
            None => crate::files::handle_read_ref(&request, &machine, |_| Some(entry.clone()))?,
        }
    };
    let data = &entry.record["data"];
    let mut original = json!({ "machine": machine, "uri": data["uri"], "contentHash": data["contentHash"] });
    for field in ["lines", "path", "base"] {
        if let Some(value) = data.get(field) {
            original[field] = value.clone();
        }
    }
    reference["original"] = original;
    Ok(reference)
}

/// Whether a subtask that `machine` works on now was given the passage.
fn granted(shared: &EngineShared, machine: &str, child: Option<&str>, id: &str) -> bool {
    shared.current_orchestrator().is_some_and(|orch| {
        orch.list_tasks().iter().any(|task| {
            task.target_machine == machine
                && child.is_none_or(|child| task.child_thread == child)
                && works(task.state)
                && crate::task_queue::delegation(shared, &task.task_id).is_some_and(|d| {
                    d.entry.attempt_id == task.attempt_id && d.entry.refs.iter().any(|known| known == id)
                })
        })
    })
}

fn works(state: TaskState) -> bool {
    matches!(
        state,
        TaskState::Accepted
            | TaskState::Running
            | TaskState::WaitingApproval
            | TaskState::WaitingInput
            | TaskState::Stalled
    )
}

/// Answers `read_ref` from a device. A machine reads only what a subtask it works on was given.
pub(crate) fn answer(shared: &EngineShared, sender: &DeviceInfo, body: &Value) -> Result<Value, &'static str> {
    crate::files::handle_read_ref(body, &shared.identity.device, |id| {
        let may_read = sender.role != DeviceRole::Machine || granted(shared, &sender.device, None, id);
        shared.stored_ref(id).filter(|_| may_read)
    })
}

/// Asks the parent's machine, which has the current file. `None` when it does not answer.
async fn read_from_source(
    shared: &EngineShared,
    thread: &str,
    machine: &str,
    id: &str,
    request: &Value,
) -> Option<Value> {
    let route = shared
        .incoming_target_tasks
        .lock()
        .unwrap()
        .values()
        .find(|task| {
            task.child_key.thread == thread
                && task.source == machine
                && works(task.state)
                && task.refs.iter().any(|known| known == id)
        })?
        .route;
    let command = format!("cmd_read_ref_{}", crate::service::uuid_v4());
    let answer = crate::peer_commands::expect_answer(shared, machine, &command);
    shared.send_peer_command_on(route, machine, &command, request, shared.checkpoint()).ok()?;
    tokio::time::timeout(READ_TIMEOUT, answer).await.ok()?.ok()
}

/// Checks the parent's machine's answer against the passage it shared.
fn checked_answer(
    answer: &Value,
    request: &Value,
    machine: &str,
    entry: &StoredRefEntry,
) -> Result<Value, &'static str> {
    if answer["outcome"] == "rejected" {
        if answer["reason"] == "not_client" {
            // A version that did not answer other machines yet.
            return Err("unavailable");
        }
        let known = ["not_found", "denied", "invalid_ref", "invalid_range", "too_large", "unavailable"];
        return Err(known.into_iter().find(|code| answer["reason"] == *code).unwrap_or("invalid_ref"));
    }
    let snapshot = crate::files::handle_read_ref(request, machine, |_| Some(entry.clone()));
    let value = &answer["reference"];
    if answer["outcome"] != "accepted" {
        return Err("invalid_ref");
    }
    if value["source"] == "snapshot" {
        return snapshot.and_then(|snapshot| if *value == snapshot { Ok(snapshot) } else { Err("invalid_ref") });
    }
    let text = value["text"].as_str().ok_or("invalid_ref")?;
    if text.len() > MAX_REF_SNAPSHOT_BYTES {
        return Err("too_large");
    }
    let mut expected = json!({
        "ref": entry.record["item"],
        "type": "file_range",
        "source": "file",
        "capturedAt": entry.record["ts"],
        "text": text,
    });
    let intact = match request.get("range") {
        Some(range) => {
            expected["lines"] = range.clone();
            let lines = range[1].as_u64().zip(range[0].as_u64()).map_or(0, |(last, first)| last - first + 1);
            let breaks = text.replace("\r\n", "\n").matches(['\r', '\n']).count() as u64;
            breaks + 1 == lines && snapshot.map_or(true, |snapshot| snapshot["text"] == text)
        }
        None => entry.record["data"]["contentHash"] == b64u(&sha256_parts(&[text.as_bytes()])),
    };
    let is_file = entry.record["data"]["type"] == "file_range";
    if !is_file || !intact || *value != expected || text.contains('\0') {
        return Err("invalid_ref");
    }
    Ok(expected)
}

/// Tells the child which passages it may open.
pub(crate) fn hint(payload: &Value) -> Option<String> {
    let ids: Vec<&str> = payload["refs"].as_array()?.iter().filter_map(|entry| entry["ref"].as_str()).collect();
    let is_subtask = payload["taskId"].is_string() && !ids.is_empty();
    is_subtask.then(|| format!("Use the Bosun read_ref tool to open these shared references: {}", json!(ids)))
}
