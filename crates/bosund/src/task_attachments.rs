//! Files of a parent thread's messages that it hands to a subtask.
//!
//! The account's storage shows a file only to machines that hold the key of the thread it was sent
//! in. The target of a subtask on another machine has no such key, so it gets a copy that belongs to
//! no thread, and the child's thread gets one of its own.

use std::time::Duration;

use serde_json::{json, Value};
use tracing::{error, warn};

use crate::engine::EngineShared;
use crate::protocol::RecordBody;
use crate::task_queue::Delegation;
use crate::thread_move::copy_blob;
use crate::thread_ops::{parse_attachment_metas, AttachmentMeta};

const MAX_ATTACHMENTS: usize = 32;

type Refusal = (&'static str, String);

fn of_thread(shared: &EngineShared, thread: &str) -> Vec<AttachmentMeta> {
    let records = shared.events.record_pages(thread).flatten().flatten();
    let messages = records
        .filter_map(|record| serde_json::from_str::<RecordBody>(&record.payload_json).ok())
        .filter(|body| body.kind == "user_message");
    let mut found: Vec<AttachmentMeta> = Vec::new();
    for body in messages {
        for item in body.data["attachments"].as_array().into_iter().flatten() {
            if let Ok(meta) = parse_attachment_metas(std::slice::from_ref(item)) {
                found.retain(|known| known.id != meta[0].id);
                found.extend(meta);
            }
        }
    }
    found
}

/// Picks files of the thread by `id` or `name`. Whatever else an entry says has to be true.
fn pick(known: &[AttachmentMeta], asked: &Value) -> Option<Vec<AttachmentMeta>> {
    let asked = asked.as_array().filter(|asked| asked.len() <= MAX_ATTACHMENTS)?;
    let mut picked: Vec<AttachmentMeta> = Vec::new();
    for entry in asked {
        let entry = entry.as_object().filter(|entry| entry.contains_key("id") || entry.contains_key("name"))?;
        // The newest one of that name.
        let meta = known.iter().rev().find(|meta| {
            let meta = json!(meta);
            entry.iter().all(|(key, value)| meta.get(key) == Some(value))
        })?;
        if picked.iter().any(|other| other.id == meta.id) {
            return None;
        }
        picked.push(meta.clone());
    }
    Some(picked)
}

pub(crate) fn chosen(shared: &EngineShared, thread: &str, asked: Option<&Value>) -> Result<Vec<AttachmentMeta>, Refusal> {
    let Some(asked) = asked.filter(|asked| !asked.is_null() && *asked != &json!([])) else {
        return Ok(Vec::new());
    };
    let known = of_thread(shared, thread);
    pick(&known, asked).ok_or_else(|| {
        let known: Value = known.iter().map(shown).collect();
        ("invalid", format!("attachments must name files that the user sent in this thread: {known}"))
    })
}

/// Without the key.
pub(crate) fn shown(meta: &AttachmentMeta) -> Value {
    json!({ "id": meta.id, "name": meta.name, "mime": meta.mime, "size": meta.size })
}

/// Makes the files readable for the machine the attempt goes to.
pub(crate) async fn share(shared: &EngineShared, d: &mut Delegation) -> Result<(), Refusal> {
    let e = &mut d.entry;
    if e.is_local || e.attachments.is_empty() {
        return Ok(());
    }
    let Some(from) = e.attachments_of.clone() else { return Ok(()) };
    let scope = shared.attachment_scope(&from);
    for meta in &mut e.attachments {
        let copy = copy_blob(shared, &json!(meta), scope.as_deref(), None).await;
        *meta = copy
            .ok()
            // A file that is gone comes back unchanged, and the other machine could not read it.
            .filter(|copy| scope.is_none() || meta.storage_id.is_some() || copy["blob"] != json!(meta.blob))
            .and_then(|copy| serde_json::from_value(copy).ok())
            .ok_or_else(|| ("attachment_unavailable", format!("{} could not be read or stored", meta.name)))?;
    }
    e.attachments_of = None;
    Ok(())
}

/// Adds the files to the child's first message and turn. `item` is that message.
pub(crate) fn attach(payload: &mut Value, item: &str, attachments: &[AttachmentMeta], of: Option<&str>) {
    if !attachments.is_empty() {
        payload["attachments"] = json!(attachments);
        payload["handed"] = json!({ "item": item, "of": of });
    }
}

/// Gives the child's thread its own copies before its first turn, so that the user's devices can open
/// them there. The turn needs none of this: what could not be copied stays as it was sent.
pub(crate) async fn adopt(shared: &EngineShared, thread: &str, payload: &mut Value) {
    let Some(item) = payload["handed"]["item"].as_str().map(str::to_owned) else { return };
    let from = payload["handed"]["of"].as_str().and_then(|of| shared.attachment_scope(of));
    let scope = shared.attachment_scope(thread);
    if from == scope {
        return;
    }
    let mut attachments = payload["attachments"].as_array().cloned().unwrap_or_default();
    // The relay may not have stored the new thread's keys yet.
    'copies: for attachment in &mut attachments {
        for wait in [0, 500, 1_000, 2_000] {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            if let Ok(copy) = copy_blob(shared, attachment, from.as_deref(), scope.as_deref()).await {
                *attachment = copy;
                continue 'copies;
            }
        }
        warn!(%thread, "a file of a subtask stays closed to the user's devices");
        break;
    }
    payload["attachments"] = json!(attachments);
    let shown = shared.events.latest_record_of_item(thread, &item).ok().flatten();
    if let Some(mut body) = shown.and_then(|body| serde_json::from_str::<RecordBody>(&body).ok()) {
        body.data["attachments"] = json!(attachments);
        if let Err(err) = shared.emit_thread_record(thread, &body) {
            error!(%thread, error = %err, "failed to show the files of a subtask");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_is_picked_by_what_is_said_about_it() {
        let meta = |id: &str, name: &str| AttachmentMeta {
            id: id.to_owned(),
            name: name.to_owned(),
            mime: "text/plain".to_owned(),
            size: 3,
            blob: "b".to_owned(),
            file_key: "k".to_owned(),
            storage_id: None,
            writer_local: false,
            width: None,
            height: None,
        };
        let known = [meta("att_1", "a.txt"), meta("att_2", "b.txt"), meta("att_3", "a.txt")];
        let ids = |asked: Value| pick(&known, &asked).map(|picked| picked.into_iter().map(|meta| meta.id).collect::<Vec<_>>());
        assert_eq!(ids(json!([{ "name": "a.txt" }, { "id": "att_1" }])), Some(vec!["att_3".to_owned(), "att_1".to_owned()]));
        assert_eq!(ids(json!([{ "id": "att_2", "name": "b.txt", "mime": "text/plain", "size": 3, "blob": "b", "fileKey": "k" }])),
            Some(vec!["att_2".to_owned()]));
        for wrong in [json!([{ "id": "att_2", "name": "a.txt" }]), json!([{ "id": "att_2" }, { "name": "b.txt" }]), json!([{}]), json!("att_1")] {
            assert_eq!(ids(wrong), None);
        }
    }
}
