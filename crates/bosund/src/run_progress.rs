//! The `run_progress` record of a turn: whether it works, waits for the user and for what, or ended.

use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;

use crate::engine::gen_id;
use crate::protocol::RecordBody;

struct Turn {
    run: String,
    item: String,
    started_at: i64,
    waiting: BTreeMap<String, &'static str>,
    shown: Option<&'static str>,
}

/// The turn in progress of each thread.
#[derive(Default)]
pub(crate) struct RunProgress(Mutex<HashMap<String, Turn>>);

/// What a waiting card of this kind keeps the turn waiting for, by precedence.
const BLOCKERS: [(&str, &str); 4] = [
    ("approval_request", "approval"),
    ("secret_request", "secret_request"),
    ("plan_review", "plan_review"),
    ("question", "question"),
];

pub(crate) fn is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled" | "interrupted")
}

fn time(value: &Value) -> Option<i64> {
    value.as_i64().filter(|at| *at >= 0)
}

impl RunProgress {
    /// The record that ends the turn, to be written before `body` ends its run.
    pub(crate) fn before(&self, thread: &str, body: &RecordBody) -> Option<RecordBody> {
        if body.kind != "run" || !is_terminal(&body.status) {
            return None;
        }
        let mut turns = self.0.lock().unwrap();
        if turns.get(thread)?.run != body.item {
            return None;
        }
        let turn = turns.remove(thread)?;
        let ended_at = time(&body.data["endedAt"]).unwrap_or(body.ts).max(turn.started_at);
        Some(turn.record(&body.status, ended_at, json!({ "endedAt": ended_at })))
    }

    /// The new state of the turn, if `body` changed it.
    pub(crate) fn after(&self, thread: &str, body: &RecordBody) -> Option<RecordBody> {
        let mut turns = self.0.lock().unwrap();
        if body.kind == "run" {
            if is_terminal(&body.status) || turns.get(thread).is_some_and(|turn| turn.run == body.item) {
                return None;
            }
            let turn = Turn {
                run: body.item.clone(),
                item: gen_id("itm"),
                started_at: time(&body.data["startedAt"]).unwrap_or(body.ts),
                waiting: BTreeMap::new(),
                shown: None,
            };
            let record = turn.record("running", turn.started_at, json!({}));
            turns.insert(thread.to_owned(), turn);
            return Some(record);
        }
        let (_, blocker) = BLOCKERS.iter().find(|(kind, _)| *kind == body.kind)?;
        let turn = turns.get_mut(thread).filter(|turn| body.run.as_ref() == Some(&turn.run))?;
        if body.status == "waiting" {
            turn.waiting.insert(body.item.clone(), *blocker);
        } else {
            turn.waiting.remove(&body.item);
        }
        let shown = BLOCKERS.iter().map(|(_, name)| *name).find(|name| turn.waiting.values().any(|one| one == name));
        if shown == turn.shown {
            return None;
        }
        turn.shown = shown;
        Some(match shown {
            Some(reason) => turn.record("waiting", body.ts, json!({ "waitingFor": reason })),
            None => turn.record("running", body.ts, json!({})),
        })
    }

    /// Threads with a turn in progress, and what each waits for.
    pub(crate) fn active(&self) -> Vec<(String, Option<&'static str>)> {
        self.0.lock().unwrap().iter().map(|(thread, turn)| (thread.clone(), turn.shown)).collect()
    }

    pub(crate) fn forget(&self, thread: &str) {
        self.0.lock().unwrap().remove(thread);
    }

    /// Takes up a turn that a daemon before this one left open, so that it ends with its run.
    pub(crate) fn restore(&self, thread: &str, body: RecordBody) {
        let (Some(run), Some(started_at)) = (body.run, time(&body.data["startedAt"])) else {
            return;
        };
        if body.data["type"] == "turn" {
            self.0.lock().unwrap().entry(thread.to_owned()).or_insert(Turn {
                run,
                item: body.item,
                started_at,
                waiting: BTreeMap::new(),
                shown: None,
            });
        }
    }
}

impl Turn {
    fn record(&self, status: &str, ts: i64, extra: Value) -> RecordBody {
        let mut data = json!({ "type": "turn", "startedAt": self.started_at });
        if let (Some(data), Value::Object(extra)) = (data.as_object_mut(), extra) {
            data.extend(extra);
        }
        RecordBody {
            item: self.item.clone(),
            kind: "run_progress".to_owned(),
            run: Some(self.run.clone()),
            ts,
            status: status.to_owned(),
            data,
            native: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(item: &str, kind: &str, status: &str, ts: i64) -> RecordBody {
        serde_json::from_value(json!({
            "item": item, "kind": kind, "run": "run_1", "ts": ts, "status": status, "data": {},
        }))
        .unwrap()
    }

    #[test]
    fn a_turn_waits_for_the_first_blocker_and_ends_once() {
        let progress = RunProgress::default();
        let state = |record: Option<RecordBody>| record.map(|record| (record.status, record.data));
        let turn = |extra: Value| {
            let mut data = json!({ "type": "turn", "startedAt": 5 });
            data.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            data
        };
        let after = |item, kind, status, ts| state(progress.after("thr", &body(item, kind, status, ts)));

        assert_eq!(after("run_1", "run", "running", 5), Some(("running".into(), turn(json!({})))));
        assert_eq!(after("run_1", "run", "running", 6), None);
        assert_eq!(after("q", "question", "waiting", 7), Some(("waiting".into(), turn(json!({ "waitingFor": "question" })))));
        assert_eq!(after("a", "approval_request", "waiting", 8), Some(("waiting".into(), turn(json!({ "waitingFor": "approval" })))));
        assert_eq!(after("q", "question", "completed", 9), None);
        assert_eq!(after("a", "approval_request", "completed", 9), Some(("running".into(), turn(json!({})))));

        let end = body("run_1", "run", "failed", 20);
        assert_eq!(state(progress.before("thr", &end)), Some(("failed".into(), turn(json!({ "endedAt": 20 })))));
        assert_eq!(progress.before("thr", &end), None);
        assert_eq!(after("late", "question", "waiting", 21), None);
    }
}
