//! Keeps every record within what the relay accepts, so a large one cannot stop its thread.

use serde_json::{json, Map, Value};

use crate::protocol::{RecordBody, MAX_ENVELOPE_BYTES};

/// Room for the longer header of a copy of the record in an account.
const MARGIN: usize = 1024;
/// Room for the answer that the same card gets later.
const ANSWER: usize = 4096;
const SMALLEST_CUT: usize = 64;

pub(crate) fn budget(body: &RecordBody) -> usize {
    let answer = body.kind == "approval_request" && body.status == "waiting";
    MAX_ENVELOPE_BYTES - MARGIN - if answer { ANSWER } else { 0 }
}

/// The record to store for a `body` whose envelope has `size` bytes, more than `max`. `measure` gives
/// the size of another body's envelope. None for a kind that is only right when it is complete.
pub(crate) fn shrink(
    body: &RecordBody,
    size: usize,
    max: usize,
    measure: impl Fn(&RecordBody) -> usize,
) -> Option<RecordBody> {
    let fits = |body: &RecordBody| measure(body) <= max;
    match body.kind.as_str() {
        "user_message" if body.native.is_some() => {
            Some(RecordBody { native: None, ..body.clone() }).filter(fits)
        }
        "thread" | "snapshot" | "user_message" | "ref" | "task_request" | "workspace" | "artifact" => None,
        "notice" if body.data["code"] == "worktree_cleaned" => None,
        "approval_request" | "question" | "plan_review" | "secret_request" => {
            let refused = |mut data: Map<String, Value>| {
                data.insert("reason".to_owned(), json!("record_too_large"));
                data.insert("originalBytes".to_owned(), json!(size));
                RecordBody { status: "cancelled".to_owned(), data: Value::Object(data), ..body.clone() }
            };
            let mut keep = body.data.as_object().cloned().unwrap_or_default();
            keep.retain(|key, value| key != "bind" && is_short(value));
            Some(refused(keep)).filter(fits).or_else(|| Some(refused(Map::new())))
        }
        _ => Some(preview(body, size, max, &measure).unwrap_or_else(|| RecordBody {
            data: json!({ "omitted": "record_too_large", "originalBytes": size }),
            ..body.clone()
        })),
    }
}

fn is_short(value: &Value) -> bool {
    match value {
        Value::String(text) => text.len() <= 256,
        Value::Number(_) | Value::Bool(_) => true,
        _ => false,
    }
}

/// Cuts the longest texts until the record fits. None if that is not enough.
fn preview(
    body: &RecordBody,
    original: usize,
    max: usize,
    measure: impl Fn(&RecordBody) -> usize,
) -> Option<RecordBody> {
    let mut short = body.clone();
    let mut fields = std::collections::BTreeSet::new();
    for _ in 0..64 {
        let size = {
            let mut candidate = short.clone();
            candidate.data["truncated"] = json!({ "originalBytes": original, "fields": &fields });
            let size = measure(&candidate);
            if size <= max {
                return Some(candidate);
            }
            size
        };
        let (path, text) = longest_text(&mut short.data)?;
        if text.len() < SMALLEST_CUT {
            return None;
        }
        // Encryption makes text a third longer, and escapes more than that.
        let cut = (size - max) * 3 / 4 + SMALLEST_CUT;
        text.truncate(text.floor_char_boundary(text.len().saturating_sub(cut)));
        text.push('…');
        fields.insert(path);
    }
    None
}

fn longest_text(value: &mut Value) -> Option<(String, &mut String)> {
    let join = |key: &str, (path, text): (String, _)| {
        (if path.is_empty() { key.to_owned() } else { format!("{key}.{path}") }, text)
    };
    let longest = |a: &(String, &mut String), b: &(String, &mut String)| a.1.len().cmp(&b.1.len());
    match value {
        Value::String(text) => Some((String::new(), text)),
        Value::Array(items) => items
            .iter_mut()
            .enumerate()
            .filter_map(|(at, item)| Some(join(&at.to_string(), longest_text(item)?)))
            .max_by(longest),
        Value::Object(items) => items
            .iter_mut()
            .filter_map(|(key, item)| Some(join(key, longest_text(item)?)))
            .max_by(longest),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(kind: &str, status: &str, data: Value) -> RecordBody {
        serde_json::from_value(json!({
            "item": "itm_1", "kind": kind, "run": "run_1", "ts": 1, "status": status, "data": data,
        }))
        .unwrap()
    }

    fn measure(body: &RecordBody) -> usize {
        serde_json::to_vec(body).unwrap().len() * 4 / 3
    }

    fn shrunk(body: &RecordBody, max: usize) -> Option<RecordBody> {
        shrink(body, measure(body), max, measure)
    }

    #[test]
    fn long_texts_are_cut_and_named() {
        let long = "é".repeat(20_000);
        let record = body("command", "completed", json!({
            "command": "cat log", "output": [{ "text": long }], "exit": 0,
        }));
        let kept = shrunk(&record, 8_000).unwrap();
        assert!(measure(&kept) <= 8_000);
        assert_eq!(kept.status, "completed");
        assert_eq!(kept.data["command"], "cat log");
        assert_eq!(kept.data["truncated"]["fields"], json!(["output.0.text"]));
        assert_eq!(kept.data["truncated"]["originalBytes"], json!(measure(&record)));
        let text = kept.data["output"][0]["text"].as_str().unwrap();
        assert!(text.len() > 2_000 && text.ends_with("é…"));
    }

    #[test]
    fn what_texts_alone_cannot_shorten_is_left_out() {
        let record = body("file_change", "completed", json!({ "files": vec![1; 20_000] }));
        let size = measure(&record);
        let kept = shrunk(&record, 8_000).unwrap();
        assert_eq!(kept.data, json!({ "omitted": "record_too_large", "originalBytes": size }));
    }

    #[test]
    fn a_card_is_cancelled_instead_of_shown_in_part() {
        let record = body("approval_request", "waiting", json!({
            "request": "apr_1", "type": "file_change", "bind": "secret-bind", "diff": "x".repeat(20_000),
        }));
        let kept = shrunk(&record, 8_000).unwrap();
        assert_eq!(kept.status, "cancelled");
        assert_eq!(kept.data, json!({
            "request": "apr_1", "type": "file_change", "reason": "record_too_large",
            "originalBytes": measure(&record),
        }));
    }

    #[test]
    fn a_record_that_must_be_complete_is_refused() {
        let mut record = body("user_message", "completed", json!({ "text": "x".repeat(20_000) }));
        assert_eq!(shrunk(&record, 8_000), None);
        record.data = json!({ "text": "hello" });
        record.native = Some(json!({ "raw": "x".repeat(20_000) }));
        let kept = shrunk(&record, 8_000).unwrap();
        assert_eq!((kept.native, kept.data), (None, record.data));
    }
}
