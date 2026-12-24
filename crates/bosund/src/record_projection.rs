//! The latest version of every item of a thread, as the clients make it from the records
//! (`packages/protocol/src/snapshot.ts`), and its division into the parts of a snapshot (§7).

use std::collections::HashMap;

use crate::protocol::RecordBody;

const MAX_REASONING_MS: f64 = (7 * 24 * 60 * 60 * 1000) as f64;

/// Items in the order in which they first appeared.
#[derive(Default)]
pub(crate) struct RecordProjection {
    at: HashMap<String, usize>,
    items: Vec<RecordBody>,
}

fn is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled" | "interrupted")
}

impl RecordProjection {
    pub(crate) fn apply(&mut self, mut body: RecordBody) {
        // An epoch's opener is not part of the thread's content.
        if body.kind == "snapshot" {
            return;
        }
        let Some(&at) = self.at.get(&body.item) else {
            fold_reasoning(&mut body, None);
            self.at.insert(body.item.clone(), self.items.len());
            return self.items.push(body);
        };
        let previous = &self.items[at];
        let ended = (body.kind == "reasoning" && previous.kind == "reasoning" && is_terminal(&previous.status))
            .then_some(previous);
        if ended.is_some() && !is_terminal(&body.status) {
            return;
        }
        fold_reasoning(&mut body, ended);
        self.items[at] = body;
    }

    pub(crate) fn items(self) -> Vec<RecordBody> {
        self.items
    }
}

/// The first version that ended a thought decides how long it took, or that this is unknown.
fn fold_reasoning(body: &mut RecordBody, ended: Option<&RecordBody>) {
    if body.kind != "reasoning" {
        return;
    }
    let source = ended.unwrap_or(body);
    let duration = source.data.get("durationMs").filter(|value| {
        is_terminal(&source.status)
            && value.as_f64().is_some_and(|ms| ms.fract() == 0.0 && (0.0..=MAX_REASONING_MS).contains(&ms))
    });
    let duration = duration.cloned();
    if let Some(data) = body.data.as_object_mut() {
        data.remove("durationMs");
        if let Some(duration) = duration {
            data.insert("durationMs".to_owned(), duration);
        }
    }
}

/// Joins encoded rows into JSON arrays of at most `limit` bytes. None if that takes more than `max` arrays.
pub(crate) fn batches(rows: &[Vec<u8>], limit: usize, max: usize) -> Option<Vec<Vec<u8>>> {
    let mut batches: Vec<Vec<u8>> = Vec::new();
    for row in rows {
        if row.len() + 2 > limit {
            return None;
        }
        match batches.last_mut() {
            // The closing bracket comes last.
            Some(batch) if batch.len() + 1 + row.len() < limit => {
                batch.push(b',');
                batch.extend_from_slice(row);
            }
            _ => {
                if batches.len() == max {
                    return None;
                }
                batches.push([b"[", row.as_slice()].concat());
            }
        }
    }
    batches.iter_mut().for_each(|batch| batch.push(b']'));
    Some(batches)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn body(item: &str, kind: &str, status: &str, data: Value) -> RecordBody {
        serde_json::from_value(json!({ "item": item, "kind": kind, "status": status, "ts": 1, "data": data })).unwrap()
    }

    #[test]
    fn keeps_the_latest_version_in_the_first_place() {
        let mut projection = RecordProjection::default();
        projection.apply(body("a", "assistant_message", "running", json!({ "text": "x" })));
        projection.apply(body("b", "assistant_message", "completed", json!({})));
        projection.apply(body("snapshot:1", "snapshot", "completed", json!({})));
        projection.apply(body("a", "assistant_message", "completed", json!({ "text": "xy" })));
        let items = projection.items();
        assert_eq!(items.iter().map(|item| item.item.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        assert_eq!(items[0].data["text"], "xy");
    }

    #[test]
    fn the_first_end_of_a_thought_fixes_its_duration() {
        let folded = |versions: &[(&str, Value)]| {
            let mut projection = RecordProjection::default();
            for (status, data) in versions {
                projection.apply(body("a", "reasoning", status, data.clone()));
            }
            let item = projection.items().remove(0);
            (item.status, item.data)
        };
        assert_eq!(
            folded(&[("running", json!({ "durationMs": 1 })), ("completed", json!({ "durationMs": 5 })),
                ("running", json!({})), ("completed", json!({ "text": "t", "durationMs": 9 }))]),
            ("completed".to_owned(), json!({ "text": "t", "durationMs": 5 }))
        );
        assert_eq!(folded(&[("completed", json!({})), ("completed", json!({ "durationMs": 9 }))]).1, json!({}));
        assert_eq!(folded(&[("completed", json!({ "durationMs": -1 }))]).1, json!({}));
    }

    #[test]
    fn parts_are_whole_arrays_within_the_limit() {
        let rows = |n: usize| vec![b"12345".to_vec(); n];
        assert_eq!(batches(&rows(3), 13, 2).unwrap(), [b"[12345,12345]".to_vec(), b"[12345]".to_vec()]);
        assert_eq!(batches(&rows(3), 12, 3).unwrap().len(), 3);
        assert_eq!(batches(&rows(5), 13, 2), None);
        assert_eq!(batches(&rows(1), 6, 2), None);
        assert_eq!(batches(&[], 13, 2).unwrap(), Vec::<Vec<u8>>::new());
    }
}
