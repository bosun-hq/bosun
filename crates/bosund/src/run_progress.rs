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
    /// Subagents by their card, and background commands by their own item.
    children: Vec<(String, RecordBody)>,
}

/// More children than this in one turn have no progress of their own.
const MAX_CHILDREN: usize = 64;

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
    /// The records that end the turn and what it started, to be written before `body` ends its run.
    pub(crate) fn before(&self, thread: &str, body: &RecordBody) -> Vec<RecordBody> {
        let mut turns = self.0.lock().unwrap();
        if body.kind != "run" || !is_terminal(&body.status) || turns.get(thread).is_none_or(|turn| turn.run != body.item) {
            return Vec::new();
        }
        let Some(mut turn) = turns.remove(thread) else { return Vec::new() };
        let ended_at = time(&body.data["endedAt"]).unwrap_or(body.ts).max(turn.started_at);
        let mut ended: Vec<_> = std::mem::take(&mut turn.children).into_iter()
            .filter(|(_, child)| !is_terminal(&child.status))
            .map(|(_, child)| finish(child, "interrupted", ended_at))
            .collect();
        ended.push(turn.record(&body.status, ended_at, json!({ "endedAt": ended_at })));
        ended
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
                children: Vec::new(),
            };
            let record = turn.record("running", turn.started_at, json!({}));
            turns.insert(thread.to_owned(), turn);
            return Some(record);
        }
        if matches!(body.kind.as_str(), "subagent" | "run_progress") {
            return turns.get_mut(thread).filter(|turn| body.run.as_ref() == Some(&turn.run))?.child(body);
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

    /// Takes up what a daemon before this one left open, so that it ends with its run.
    pub(crate) fn restore(&self, thread: &str, body: RecordBody) {
        let (Some(run), started_at) = (body.run.clone(), time(&body.data["startedAt"])) else {
            return;
        };
        let mut turns = self.0.lock().unwrap();
        if body.data["type"] != "turn" {
            if let Some(turn) = turns.get_mut(thread).filter(|turn| turn.run == run) {
                turn.children.push((body.item.clone(), body));
            }
        } else if let Some(started_at) = started_at {
            turns.entry(thread.to_owned()).or_insert(Turn {
                run,
                item: body.item,
                started_at,
                waiting: BTreeMap::new(),
                shown: None,
                children: Vec::new(),
            });
        }
    }
}

/// Ends a child, never before it began.
fn finish(mut child: RecordBody, status: &str, at: i64) -> RecordBody {
    let began = ["startedAt", "spawnedAt"].iter().filter_map(|key| time(&child.data[*key])).max().unwrap_or(0);
    child.ts = at.max(began);
    child.data["endedAt"] = json!(child.ts);
    child.status = status.to_owned();
    child
}

impl Turn {
    /// The progress of a subagent, from its card. A background command brings its own record.
    fn child(&mut self, body: &RecordBody) -> Option<RecordBody> {
        let known = self.children.iter().position(|(key, _)| *key == body.item);
        if body.kind == "run_progress" {
            match known {
                Some(at) => self.children[at].1 = body.clone(),
                None if body.data["type"] == "background" => self.children.push((body.item.clone(), body.clone())),
                None => {}
            }
            return None;
        }
        let live = match body.status.as_str() {
            "pending" => Some("spawnedAt"),
            "running" => Some("startedAt"),
            status if is_terminal(status) => None,
            _ => return None,
        };
        let mut next = match known {
            Some(at) => self.children[at].1.clone(),
            None if live.is_none() || body.data["origin"] != "native" || self.children.len() >= MAX_CHILDREN => return None,
            None => RecordBody {
                item: gen_id("itm"),
                kind: "run_progress".to_owned(),
                run: Some(self.run.clone()),
                ts: body.ts,
                status: "pending".to_owned(),
                data: json!({ "type": "subagent", "title": "Subagent", "childItem": body.item }),
                native: None,
            },
        };
        if is_terminal(&next.status) {
            return None;
        }
        match live {
            Some(began) => {
                if !next.data[began].is_null() || (next.status == "running" && body.status == "pending") {
                    return None;
                }
                next.data[began] = json!(body.ts);
                next.status = body.status.clone();
                next.ts = body.ts;
            }
            None => next = finish(next, &body.status, body.ts),
        }
        match known {
            Some(at) => self.children[at].1 = next.clone(),
            None => self.children.push((body.item.clone(), next.clone())),
        }
        Some(next)
    }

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
        assert_eq!(state(progress.before("thr", &end).pop()), Some(("failed".into(), turn(json!({ "endedAt": 20 })))));
        assert_eq!(progress.before("thr", &end), []);
        assert_eq!(after("late", "question", "waiting", 21), None);
    }

    #[test]
    fn what_a_turn_started_ends_with_it() {
        let progress = RunProgress::default();
        let card = |item: &str, status: &str, ts| {
            let mut card = body(item, "subagent", status, ts);
            card.data = json!({ "origin": "native" });
            progress.after("thr", &card)
        };
        let child = |card: &str, extra: Value| {
            let mut data = json!({ "type": "subagent", "title": "Subagent", "childItem": card });
            data.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            data
        };
        progress.after("thr", &body("run_1", "run", "running", 5));

        assert_eq!(card("late", "completed", 6), None);
        let spawned = card("a", "pending", 6).unwrap();
        assert_eq!((spawned.status.as_str(), &spawned.data), ("pending", &child("a", json!({ "spawnedAt": 6 }))));
        let started = card("a", "running", 7).unwrap();
        assert_eq!((started.item == spawned.item, &started.data), (true, &child("a", json!({ "spawnedAt": 6, "startedAt": 7 }))));
        assert_eq!(card("a", "running", 8), None);
        let done = card("a", "completed", 9).unwrap();
        assert_eq!((done.status.as_str(), &done.data["endedAt"]), ("completed", &json!(9)));
        assert_eq!(card("a", "running", 10), None);

        card("b", "running", 11).unwrap();
        let mut command = body("itm_bg", "run_progress", "running", 12);
        command.data = json!({ "type": "background", "name": "Background command", "startedAt": 12 });
        assert_eq!(progress.after("thr", &command), None);
        let ended = progress.before("thr", &body("run_1", "run", "completed", 20));
        let states: Vec<_> = ended.iter().map(|r| (r.status.as_str(), &r.data["type"], &r.data["endedAt"])).collect();
        assert_eq!(states, [
            ("interrupted", &json!("subagent"), &json!(20)),
            ("interrupted", &json!("background"), &json!(20)),
            ("completed", &json!("turn"), &json!(20)),
        ]);
    }
}
