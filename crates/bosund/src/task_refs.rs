//! Captured passages a parent shows to its subtask.
//!
//! The child gets the passage as it was captured. The parent's thread and files stay closed to it.

use serde_json::{json, Value};
use tracing::error;

use crate::engine::EngineShared;
use crate::files::StoredRefEntry;
use crate::task_store::REFERENCE;

const MAX_REFS: usize = 32;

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

/// The passages as a spawn carries them to another machine.
pub(crate) fn to_wire(shared: &EngineShared, ids: &[String]) -> Value {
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
        if let Err(err) = shared.task_store.put(REFERENCE, &format!("{child}/{id}"), &entry) {
            error!(thread = %child, id, error = %err, "failed to share a reference with a subtask");
        }
    }
}

/// Answers `read_ref` for `thread`: a passage captured in it, or one its parent shared.
pub(crate) fn read_tool(shared: &EngineShared, thread: &str, args: &Value) -> Result<Value, &'static str> {
    let mut request = json!({ "op": "read_ref", "ref": args.get("ref").or_else(|| args.get("id")) });
    if let Some(range) = args.get("range") {
        request["range"] = range.clone();
    }
    let id = request["ref"].as_str().ok_or("invalid_ref")?;
    let entry = shared
        .stored_ref(id)
        .filter(|entry| entry.thread == thread)
        .or_else(|| shared.stored_ref(&format!("{thread}/{id}")))
        .ok_or("not_found")?;
    let machine = entry.record["data"]["machine"].as_str().unwrap_or_default().to_owned();
    crate::files::handle_read_ref(&request, &machine, |_| Some(entry))
}

/// Tells the child which passages it may open.
pub(crate) fn hint(payload: &Value) -> Option<String> {
    let ids: Vec<&str> = payload["refs"].as_array()?.iter().filter_map(|entry| entry["ref"].as_str()).collect();
    let is_subtask = payload["taskId"].is_string() && !ids.is_empty();
    is_subtask.then(|| format!("Use the Bosun read_ref tool to open these shared references: {}", json!(ids)))
}

/// Forgets the passages captured in, or shared with, a deleted thread.
pub(crate) fn forget(shared: &EngineShared, thread: &str) {
    let stored = shared.task_store.load::<StoredRefEntry>(REFERENCE).unwrap_or_default();
    let is_shared = format!("{thread}/");
    for (id, _) in stored.iter().filter(|(id, entry)| entry.thread == thread || id.starts_with(&is_shared)) {
        if let Err(err) = shared.task_store.remove(REFERENCE, id) {
            error!(id, error = %err, "failed to forget a deleted thread's reference");
        }
    }
}
