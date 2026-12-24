//! A thread whose runtime reached its usage limit waits, and goes on after the limit resets.
//!
//! The `limit` record says that a thread waits and until when. While it waits, messages stay in the
//! queue. The continue is a normal turn: if the limit still holds, that turn reports it again.

use chrono::Utc;
use rand::Rng;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::Notify;
use tracing::error;

use crate::crypto::{b64u, canonical_bytes, sha256_parts};
use crate::engine::{gen_id, EngineShared};
use crate::protocol::{QueueItem, QueueStatus, QueueVia, RecordBody};
use crate::run_progress::is_terminal;
use crate::store::EventStore;
use crate::thread_ops::{
    build_limit_record, FailureClass, LimitRecordInput, LimitResumeTarget, LimitState, LimitStatus,
    ParsedLimitResume, RunFailure, LIMIT_JITTER_MAX_MS, LIMIT_MAX_POSTPONEMENTS, LIMIT_RESUME_TEXT,
};

/// A reset further away than this is not waited for on its own.
const MAX_AUTO_WAIT_MS: i64 = 12 * 60 * 60_000;
const MAX_SLEEP: Duration = Duration::from_secs(60);
const ON_LIMIT: &str = "settings.chat.usageLimit.onLimit";
/// Whether `ON_LIMIT` counts for subtasks too. It does when unset.
const SUBTASKS: &str = "settings.chat.usageLimit.subtasks";

pub(crate) fn is_limit_setting(field: &str) -> bool {
    matches!(field, ON_LIMIT | SUBTASKS)
}

struct Pause {
    run: String,
    state: LimitState,
    /// The run of a continue that has not started yet.
    continuing: Option<String>,
}

/// A run that continues a paused one.
struct Continued {
    run: String,
    resumes: String,
    automatic: bool,
    postponed: u32,
}

#[derive(Default)]
struct State {
    pauses: HashMap<String, Pause>,
    continued: HashMap<String, Continued>,
    settings: HashMap<String, ((u64, u64, String), Value)>,
}

impl State {
    /// Whether the account wants paused threads, or paused subtasks, to go on by themselves.
    fn automatic(&self, is_subtask: bool) -> bool {
        let value = |field: &str| self.settings.get(field).map(|(_, value)| value);
        value(ON_LIMIT).is_some_and(|on| on == "auto")
            && (!is_subtask || value(SUBTASKS).is_none_or(|on| on.is_null() || on == "on"))
    }
}

pub(crate) struct Limits {
    state: Mutex<State>,
    changed: Arc<Notify>,
}

impl Limits {
    pub(crate) fn load(events: &EventStore) -> Self {
        let rows = events.pauses().unwrap_or_else(|err| {
            error!(error = %err, "failed to read paused threads");
            Vec::new()
        });
        let pauses = rows
            .into_iter()
            .filter_map(|(thread, run, state)| {
                let state = LimitState::parse(&serde_json::from_str(&state).ok()?).ok()?;
                Some((thread, Pause { run, state, continuing: None }))
            })
            .collect();
        Self {
            state: Mutex::new(State { pauses, ..State::default() }),
            changed: Arc::new(Notify::new()),
        }
    }

    pub(crate) fn is_waiting(&self, thread: &str) -> bool {
        self.state.lock().unwrap().pauses.contains_key(thread)
    }

    pub(crate) fn paused_run(&self, thread: &str) -> Option<String> {
        self.state.lock().unwrap().pauses.get(thread).map(|pause| pause.run.clone())
    }

    pub(crate) fn forget(&self, thread: &str) {
        let mut state = self.state.lock().unwrap();
        state.pauses.remove(thread);
        state.continued.remove(thread);
    }

    /// The pause that stopped `attempt`, which runs in `thread`.
    pub(crate) fn of_attempt(&self, thread: &str, attempt: &str) -> Option<LimitState> {
        let state = self.state.lock().unwrap();
        let pause = state.pauses.get(thread)?;
        (pause.state.attempt.as_deref() == Some(attempt)).then(|| pause.state.clone())
    }

    pub(crate) fn apply_setting(&self, field: &str, clock: (u64, u64, String), value: &Value) {
        let mut state = self.state.lock().unwrap();
        if state.settings.get(field).is_none_or(|(known, _)| *known < clock) {
            state.settings.insert(field.to_owned(), (clock, value.clone()));
        }
    }

    /// What the record of a continue says besides the run itself.
    pub(crate) fn describe(&self, thread: &str, body: &RecordBody) -> Option<RecordBody> {
        if body.kind != "run" {
            return None;
        }
        let state = self.state.lock().unwrap();
        let resumes = match (state.pauses.get(thread), state.continued.get(thread)) {
            (Some(pause), _) if pause.continuing.as_ref() == Some(&body.item) => &pause.run,
            (_, Some(continued)) if continued.run == body.item => &continued.resumes,
            _ => return None,
        };
        let mut body = body.clone();
        body.data["trigger"] = json!("limit_resume");
        body.data["resumes"] = json!(resumes);
        Some(body)
    }

    fn due(&self, now: i64) -> (Vec<String>, Duration) {
        let mut sleep = MAX_SLEEP;
        let mut due = Vec::new();
        for (thread, pause) in &self.state.lock().unwrap().pauses {
            let Some(at) = pause.state.resume_at.filter(|_| pause.continuing.is_none()) else {
                continue;
            };
            if at <= now {
                due.push(thread.clone());
            } else {
                sleep = sleep.min(Duration::from_millis((at - now) as u64));
            }
        }
        (due, sleep)
    }
}

/// Continues paused threads when their limit has reset.
pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let changed = Arc::clone(&shared.limits.changed);
    let shared: Weak<EngineShared> = Arc::downgrade(shared);
    tokio::spawn(async move {
        loop {
            let sleep = {
                let Some(shared) = shared.upgrade() else {
                    return;
                };
                let (due, sleep) = shared.limits.due(Utc::now().timestamp_millis());
                let mut busy = false;
                for thread in due {
                    busy |= shared.continue_paused(&thread).is_err();
                }
                if busy { Duration::from_secs(1) } else { sleep }
            };
            tokio::select! {
                _ = changed.notified() => {}
                _ = tokio::time::sleep(sleep) => {}
            }
        }
    });
}

fn scheduled(reset_at: i64) -> i64 {
    reset_at + rand::thread_rng().gen_range(0..=LIMIT_JITTER_MAX_MS)
}

fn limit_record(run: &str, state: &LimitState, status: LimitStatus) -> Option<RecordBody> {
    let input = LimitRecordInput {
        run: run.to_owned(),
        ts: Utc::now().timestamp_millis(),
        status,
        state: state.clone(),
    };
    build_limit_record(&input).inspect_err(|err| error!(error = %err, "invalid limit record")).ok()
}

fn notice(code: &str, text: &str, run: &str, state: &LimitState) -> RecordBody {
    let mut data = json!({ "level": "warning", "code": code, "text": text });
    if matches!(code, "usage_limited" | "limit_resumed" | "limit_resume_stopped") {
        let until = state.reset_at.map_or_else(|| json!(state.pause_id), |at| json!(at));
        let group = json!(["bosun.push.limit.v0", state.account, state.window.bucket, until]);
        if let Ok(bytes) = canonical_bytes(&group) {
            data["pushGroup"] = json!(b64u(&sha256_parts(&[&bytes])));
        }
    }
    RecordBody {
        item: gen_id("ntc"),
        kind: "notice".to_owned(),
        run: Some(run.to_owned()),
        ts: Utc::now().timestamp_millis(),
        status: "completed".to_owned(),
        data,
        native: None,
    }
}

impl EngineShared {
    /// The records that follow `body` because it pauses or continues `thread`.
    pub(crate) fn limit_records(&self, thread: &str, task: Option<&str>, body: &RecordBody) -> Vec<RecordBody> {
        if body.kind != "run" {
            return Vec::new();
        }
        let attempt = task.and_then(|task| crate::task_pause::working_attempt(self, thread, task));
        let mut state = self.limits.state.lock().unwrap();
        let mut records = Vec::new();
        if state.pauses.get(thread).is_some_and(|pause| pause.continuing.as_ref() == Some(&body.item)) {
            let Pause { run, state: mut ended, .. } = state.pauses.remove(thread).unwrap();
            state.continued.insert(thread.to_owned(), Continued {
                run: body.item.clone(),
                resumes: run.clone(),
                automatic: ended.auto_resume,
                postponed: ended.postponed,
            });
            ended.auto_resume = false;
            ended.resume_at = None;
            self.save_pause(thread, None);
            records.extend(limit_record(&run, &ended, LimitStatus::Completed));
            records.push(notice("limit_resumed", "Continued the paused run", &body.item, &ended));
        }
        if !is_terminal(&body.status) {
            return records;
        }
        let continued = state.continued.remove(thread).filter(|continued| continued.run == body.item);
        let failure = RunFailure::parse(&body.data["failure"]).ok();
        let Some(failure) = failure.filter(|failure| failure.class == FailureClass::UsageLimit) else {
            return records;
        };
        if task.is_some_and(|task| crate::task_pause::is_called_off(self, task, &body.item)) {
            return records;
        }
        let (Some(window), Some(account)) = (failure.window, failure.account) else {
            return records;
        };
        let reset_at = failure.reset_at.flatten();
        let automatic = state.automatic(attempt.is_some());
        let postponed = continued.as_ref().map_or(0, |continued| continued.postponed);
        let auto_resume = reset_at.is_some_and(|at| match &continued {
            Some(continued) => continued.automatic && postponed < LIMIT_MAX_POSTPONEMENTS,
            None => automatic && at <= Utc::now().timestamp_millis() + MAX_AUTO_WAIT_MS,
        });
        let paused = LimitState {
            pause_id: gen_id("pause"),
            account,
            window,
            reset_at,
            auto_resume,
            resume_at: reset_at.filter(|_| auto_resume).map(scheduled),
            postponed: postponed + u32::from(auto_resume && continued.is_some()),
            attempt,
            dispatch: None,
            no_carry: None,
        };
        let run = &body.item;
        records.extend(limit_record(run, &paused, LimitStatus::Waiting));
        records.push(notice("usage_limited", "A thread paused at its usage limit", run, &paused));
        if continued.is_some_and(|continued| continued.automatic) {
            records.push(if auto_resume {
                notice("limit_postponed", "Usage is still limited. The continue was postponed.", run, &paused)
            } else {
                notice("limit_resume_stopped", "Auto-continue stopped", run, &paused)
            });
        }
        self.save_pause(thread, Some((run, &paused)));
        state.pauses.insert(thread.to_owned(), Pause { run: run.clone(), state: paused, continuing: None });
        self.limits.changed.notify_one();
        records
    }

    fn save_pause(&self, thread: &str, pause: Option<(&str, &LimitState)>) {
        if let Err(err) = self.events.put_pause(thread, pause) {
            error!(%thread, error = %err, "failed to save a paused thread");
        }
    }

    /// Changes what a pause waits for and says so in the thread.
    fn reschedule(&self, thread: &str, pause_id: &str, change: impl FnOnce(&mut LimitState)) {
        let record = {
            let mut state = self.limits.state.lock().unwrap();
            let Some(pause) = state.pauses.get_mut(thread).filter(|pause| pause.state.pause_id == pause_id) else {
                return;
            };
            pause.continuing = None;
            change(&mut pause.state);
            self.save_pause(thread, Some((&pause.run, &pause.state)));
            limit_record(&pause.run, &pause.state, LimitStatus::Waiting)
        };
        if let Some(record) = record {
            let _ = self.emit_thread_record(thread, &record);
        }
        crate::task_pause::show_in(self, thread);
        self.limits.changed.notify_one();
    }

    /// Starts the turn that continues a paused run, and returns its run.
    fn continue_paused(self: &Arc<Self>, thread: &str) -> Result<String, &'static str> {
        let queue = self.current_queue_engine().ok_or("busy")?;
        let (runtime, task) = self.threads.lock().unwrap().get(thread)
            .map(|state| (state.runtime, state.task_id.clone())).ok_or("busy")?;
        let run = gen_id("run");
        let now = Utc::now().timestamp_millis();
        let mut payload = json!({
            "text": LIMIT_RESUME_TEXT, "item": gen_id("itm"), "from": thread, "delivery": "new",
            "runtime": runtime.as_str(), "run": run,
        });
        let attempt = task.as_ref().and_then(|task| crate::task_pause::working_attempt(self, thread, task));
        if let (Some(attempt), Some(task)) = (attempt, &task) {
            // A child whose runtime refused to open a conversation has not been told its task yet.
            let has_session = self.events.get_thread(thread).is_ok_and(|row| row.is_some_and(|row| row.native_session_id.is_some()));
            if let Some(text) = crate::task_pause::first_message(self, task).filter(|_| !has_session) {
                payload["text"] = json!(text);
            }
            payload["taskId"] = json!(task);
            payload["attemptId"] = json!(attempt);
        }
        let item = QueueItem {
            id: gen_id("q"),
            thread_id: thread.to_owned(),
            queue_seq: 0,
            sort_order: 0,
            payload_json: payload.to_string(),
            status: QueueStatus::Delivering,
            via: QueueVia::Automation,
            held: false,
            created_at: now,
            updated_at: now,
        };
        let mut state = self.limits.state.lock().unwrap();
        let pause = state.pauses.get_mut(thread).filter(|pause| pause.continuing.is_none()).ok_or("busy")?;
        let turn = queue.dispatch_held(item).ok_or("busy")?;
        pause.continuing = Some(run.clone());
        let pause_id = pause.state.pause_id.clone();
        drop(state);
        let (shared, thread) = (Arc::clone(self), thread.to_owned());
        tokio::spawn(async move {
            turn.await;
            // Still paused: the turn never started. It is not tried again without the user.
            let pause = {
                let state = shared.limits.state.lock().unwrap();
                state.pauses.get(&thread).filter(|pause| pause.state.pause_id == pause_id)
                    .map(|pause| (pause.run.clone(), pause.state.clone()))
            };
            if let Some((run, state)) = pause {
                shared.reschedule(&thread, &pause_id, |state| {
                    state.auto_resume = false;
                    state.resume_at = None;
                });
                let stopped = notice("limit_resume_stopped", "Auto-continue stopped", &run, &state);
                let _ = shared.emit_thread_record(&thread, &stopped);
            }
        });
        Ok(run)
    }

    /// Ends the pause without a continue. Messages in the queue go on.
    pub(crate) fn end_pause(&self, thread: &str, reason: &str, text: &str, runtime: Option<&str>) {
        let Some(mut pause) = self.limits.state.lock().unwrap().pauses.remove(thread) else {
            return;
        };
        self.save_pause(thread, None);
        pause.state.auto_resume = false;
        pause.state.resume_at = None;
        let mut data = json!({ "level": "info", "code": "limit_ended", "reason": reason, "text": text });
        if let Some(runtime) = runtime {
            data["runtime"] = json!(runtime);
        }
        let ended = RecordBody { data, ..notice("limit_ended", text, &pause.run, &pause.state) };
        for record in limit_record(&pause.run, &pause.state, LimitStatus::Cancelled).iter().chain([&ended]) {
            let _ = self.emit_thread_record(thread, record);
        }
        if let Some(queue) = self.current_queue_engine() {
            queue.wake_pump(thread);
        }
    }

    /// Ends the pause of a subtask that was called off.
    pub(crate) fn cancel_pause(&self, thread: &str) {
        let Some(mut pause) = self.limits.state.lock().unwrap().pauses.remove(thread) else {
            return;
        };
        self.save_pause(thread, None);
        pause.state.auto_resume = false;
        pause.state.resume_at = None;
        if let Some(record) = limit_record(&pause.run, &pause.state, LimitStatus::Cancelled) {
            let _ = self.emit_thread_record(thread, &record);
        }
    }

    /// Whether `pause_id` is a pause that nothing continues at the moment.
    pub(crate) fn waits_at(&self, thread: &str, pause_id: &str) -> Result<(), &'static str> {
        let state = self.limits.state.lock().unwrap();
        match state.pauses.get(thread).filter(|pause| pause.state.pause_id == pause_id) {
            None => Err("not_limited"),
            Some(pause) if pause.continuing.is_some() => Err("busy"),
            Some(_) => Ok(()),
        }
    }

    /// `limit_resume`: continue now, change whether the thread continues by itself, or end the pause.
    pub(crate) fn resume_limited(self: &Arc<Self>, command: &ParsedLimitResume) -> Result<(&'static str, Map<String, Value>), &'static str> {
        let ParsedLimitResume { thread, pause_id, .. } = command;
        let mut extra = Map::new();
        extra.insert("thread".to_owned(), json!(thread));
        let reset_at = {
            let state = self.limits.state.lock().unwrap();
            let pause = state.pauses.get(thread).filter(|pause| {
                pause.state.pause_id == *pause_id
                    && match &command.target {
                        LimitResumeTarget::Run(run) => *run == pause.run,
                        LimitResumeTarget::Attempt(attempt) => pause.state.attempt.as_ref() == Some(attempt),
                    }
            });
            let pause = pause.ok_or("not_limited")?;
            // The pause of a subtask belongs to its parent, which cancels or moves the task instead.
            if command.end && pause.state.attempt.is_some() {
                return Err("closed");
            }
            if pause.continuing.is_some() {
                return Err("busy");
            }
            pause.state.reset_at
        };
        if command.end {
            self.end_pause(thread, "user", "This run will not be continued.", None);
        } else if command.now == Some(true) {
            extra.insert("run".to_owned(), json!(self.continue_paused(thread)?));
            return Ok(("dispatched", extra));
        } else {
            let resume_at = match (command.enabled, reset_at) {
                (true, None) => return Err("no_reset_time"),
                (true, Some(at)) => Some(scheduled(at)),
                (false, _) => None,
            };
            self.reschedule(thread, pause_id, |state| {
                state.auto_resume = resume_at.is_some();
                state.resume_at = resume_at;
                if resume_at.is_some() {
                    state.postponed = 0;
                }
            });
        }
        Ok(("applied", extra))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_can_keep_subtasks_from_continuing_by_themselves() {
        let clock = |wall| (wall, 0, "dev".to_owned());
        let limits = Limits { state: Mutex::default(), changed: Arc::default() };
        let automatic = || [false, true].map(|is_subtask| limits.state.lock().unwrap().automatic(is_subtask));
        assert_eq!(automatic(), [false, false]);
        limits.apply_setting(ON_LIMIT, clock(1), &json!("auto"));
        assert_eq!(automatic(), [true, true]);
        limits.apply_setting(SUBTASKS, clock(1), &json!("off"));
        assert_eq!(automatic(), [true, false]);
        limits.apply_setting(SUBTASKS, clock(2), &Value::Null);
        assert_eq!(automatic(), [true, true]);
    }
}
