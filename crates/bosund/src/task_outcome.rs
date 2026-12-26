//! How a subtask ends: the text or structured result its last turn leaves for the parent.

use std::collections::{BTreeMap, HashSet};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tracing::error;

use crate::approvals::sha256_b64u;
use crate::crypto::canonicalize_value;
use crate::engine::{deliver_task_result_to_parent, emit_task_card_if_tracked, end_with_result, EngineShared};
use crate::orchestration::{Orchestrator, SubtaskRecord, TaskPhase};
use crate::protocol::{QueueStatus, RecordBody, TaskState};
use crate::task_schema::{result_depth_ok, ResultSchema};
use crate::task_store;
use crate::task_watch;
use crate::thread_ops::{FailureClass, RunFailure};

/// Longest result that travels inside a task's own records and messages.
pub(crate) const MAX_RESULT_BYTES: usize = 16 * 1024;
const MAX_STRUCTURED_BYTES: usize = 256 * 1024;
const MAX_SUBMISSIONS: usize = 3;
const OUTPUT_ITEM: &str = "itm_task_output";

/// The structured result a parent asked for, and what the child has submitted so far.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Contract {
    pub(crate) schema: Value,
    /// Answers already given, by request, so a repeated request gets the same one.
    #[serde(default)]
    replies: BTreeMap<String, (String, Value)>,
    #[serde(default)]
    result: Option<Value>,
}

impl Contract {
    pub(crate) fn new(schema: Value) -> Self {
        Self { schema, replies: BTreeMap::new(), result: None }
    }
}

/// A structured result as cards and acknowledgements carry it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum JsonResult {
    Result(Value),
    /// Too large to travel: a `task_output` record of the child thread holds it.
    ResultOverflow { item: String, bytes: usize, digest: String },
}

impl JsonResult {
    pub(crate) fn insert_into(&self, data: &mut Value) {
        data["resultFormat"] = json!("json");
        match self {
            Self::Result(value) => data["result"] = value.clone(),
            Self::ResultOverflow { item, bytes, digest } => {
                data["resultOverflow"] = json!({ "item": item, "bytes": bytes, "digest": digest });
            }
        }
    }

    pub(crate) fn text(&self, child_thread: &str) -> String {
        match self {
            Self::Result(value) => canonicalize_value(value).unwrap_or_default(),
            Self::ResultOverflow { item, .. } => {
                format!("Full JSON result in child thread {child_thread}, item {item}.")
            }
        }
    }
}

pub(crate) fn contract(shared: &EngineShared, attempt: &str) -> Option<Contract> {
    shared.task_store.get(task_store::CONTRACT, attempt).unwrap_or_else(|err| {
        error!(attempt, error = %err, "failed to read a task's result schema");
        None
    })
}

pub(crate) fn put_contract(shared: &EngineShared, attempt: &str, contract: &Contract) {
    if let Err(err) = shared.task_store.put(task_store::CONTRACT, attempt, contract) {
        error!(attempt, error = %err, "failed to save a task's result schema");
    }
}

/// The result has a record of its own, so the row of the call that submits it repeats nothing.
pub(crate) fn is_submission(server: &str, tool: &str) -> bool {
    server == crate::task_mcp::TASK_MCP_NAME && tool == crate::task_mcp::RESULT_TOOL
}

pub(crate) fn shown_submission(failed: bool) -> Value {
    if failed { json!({ "message": "Bosun task result submission failed" }) } else { Value::Null }
}

/// Answers the child's `submit_task_result`. `request` identifies the call within its run.
pub(crate) fn submit(shared: &EngineShared, attempt: &str, request: &str, value: &Value) -> Value {
    // One submission at a time, so two parallel calls cannot both be accepted.
    let _turn = shared.task_queue.lock().unwrap();
    let Some(mut contract) = contract(shared, attempt) else {
        return json!({ "error": "invalid" });
    };
    let encoded = if result_depth_ok(value) { canonicalize_value(value).ok() } else { None };
    let digest = sha256_b64u(encoded.as_deref().unwrap_or("invalid"));
    if let Some((saved, reply)) = contract.replies.get(request) {
        return if *saved == digest { reply.clone() } else { json!({ "error": "invalid" }) };
    }
    if contract.result.is_some() {
        return json!({ "error": "result_already_submitted" });
    }
    let used = contract.replies.len();
    if used >= MAX_SUBMISSIONS {
        return json!({ "error": "result_attempts_exhausted" });
    }
    let remaining = MAX_SUBMISSIONS - 1 - used;
    let reply = match encoded {
        Some(text) if text.len() > MAX_STRUCTURED_BYTES => json!({ "error": "too_large", "remaining": remaining }),
        Some(_) if ResultSchema::new(&contract.schema).is_ok_and(|schema| schema.accepts(value)) => {
            contract.result = Some(value.clone());
            json!({ "accepted": true })
        }
        _ => json!({ "error": "result_invalid", "remaining": remaining }),
    };
    contract.replies.insert(request.to_owned(), (digest, reply.clone()));
    put_contract(shared, attempt, &contract);
    reply
}

pub(crate) enum TurnEnd<'a> {
    Completed(&'a str),
    Interrupted,
    Failed(&'a RunFailure),
}

pub(crate) fn cut_utf8(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn diff_lines(diff: &str) -> (u64, u64) {
    let (mut added, mut removed, mut in_hunk) = (0, 0, false);
    for line in diff.split('\n') {
        if line.starts_with("@@") {
            in_hunk = true;
        } else if line.starts_with("diff --git ") {
            in_hunk = false;
        } else if in_hunk && line.starts_with('+') {
            added += 1;
        } else if in_hunk && line.starts_with('-') {
            removed += 1;
        }
    }
    (added, removed)
}

/// Adds how much the child edited, without patch contents, and `conflict` with another task.
fn with_edits(text: &str, records: &[Value], conflict: Option<&str>) -> String {
    let mut paths = HashSet::new();
    let (mut added, mut removed, mut complete) = (0, 0, true);
    for data in records {
        for change in data["changes"].as_array().into_iter().flatten() {
            let Some(path) = change["path"].as_str() else {
                continue;
            };
            paths.insert(path.to_owned());
            if let (Some(a), Some(d)) = (change["additions"].as_u64(), change["deletions"].as_u64()) {
                added += a;
                removed += d;
            } else if let Some(diff) = change["diff"].as_str().filter(|_| {
                change["diffTruncated"] != json!(true) && data["truncated"] != json!(true)
            }) {
                let (a, d) = diff_lines(diff);
                added += a;
                removed += d;
            } else {
                complete = false;
            }
        }
    }
    if paths.is_empty() {
        return cut_utf8(text, MAX_RESULT_BYTES).to_owned();
    }
    let files = if paths.len() == 1 { "file" } else { "files" };
    let lines = if complete { format!(" (+{added} / −{removed})") } else { String::new() };
    let mut summary = format!("Recorded edits: {} {files}{lines}.", paths.len());
    if let Some(conflict) = conflict {
        summary = format!("{conflict}\n\n{summary}");
    }
    if text.is_empty() {
        return summary;
    }
    let tail = format!("\n\n{summary}");
    format!("{}{tail}", cut_utf8(text, MAX_RESULT_BYTES - tail.len()))
}

/// What a child thread recorded: its file changes in the order they began, and when its records began and ended.
pub(crate) struct Changes {
    pub(crate) items: Vec<Value>,
    pub(crate) span: Option<(i64, i64)>,
}

/// Reads the latest completed version of every file change in the child thread.
pub(crate) fn read_changes(shared: &EngineShared, thread: &str) -> Changes {
    let epoch = shared.events.head(thread).ok().flatten().map_or(0, |head| head.epoch);
    let mut items: Vec<(String, Value)> = Vec::new();
    let mut span: Option<(i64, i64)> = None;
    for record in shared.events.record_pages(thread).map_while(Result::ok).flatten() {
        if record.epoch != epoch {
            continue;
        }
        let at = record.appended_at;
        span = Some(span.map_or((at, at), |(first, last)| (first.min(at), last.max(at))));
        if !record.payload_json.contains("\"file_change\"") {
            continue;
        }
        if let Ok(body) = serde_json::from_str::<RecordBody>(&record.payload_json) {
            if body.kind == "file_change" && body.status == "completed" {
                match items.iter_mut().find(|(item, _)| *item == body.item) {
                    Some((_, data)) => *data = body.data,
                    None => items.push((body.item, body.data)),
                }
            }
        }
    }
    Changes { items: items.into_iter().map(|(_, data)| data).collect(), span }
}

/// Another message is waiting for the child, so its work goes on with the next turn.
fn has_follow_up(shared: &EngineShared, thread: &str, item: &str) -> bool {
    shared.queue_store.list_pending(thread).is_ok_and(|(_, items)| {
        items.iter().any(|i| i.id != item && !i.held && i.status == QueueStatus::Queued)
    })
}

/// Whether `attempt`, which runs in `thread`, was called off.
pub(crate) fn is_cancelled(shared: &EngineShared, thread: &str, attempt: &str) -> bool {
    shared.current_orchestrator().is_some_and(|orch| {
        orch.list_tasks().iter().any(|task| {
            task.child_thread == thread && task.attempt_id == attempt && task.state == TaskState::Cancelled
        })
    })
}

/// The turn of a subtask that was called off is over, and nothing of it runs any more.
pub(crate) fn stop_ended(shared: &EngineShared, thread: &str, attempt: &str) {
    let Some(orch) = shared.current_orchestrator() else { return };
    let Some(task) = orch.list_tasks().into_iter().find(|task| {
        task.child_thread == thread && task.attempt_id == attempt && task.state == TaskState::Cancelled
    }) else {
        return;
    };
    if task.source_machine == shared.identity.device {
        emit_task_card_if_tracked(shared, &orch, &task);
    } else {
        shared.send_task_ack_to_source(shared.thread_route(thread), &task.source_machine, &cancelled_ack(&task));
    }
}

pub(crate) fn cancelled_ack(task: &SubtaskRecord) -> Value {
    json!({ "op": "task_ack", "task": task.task_id, "attempt": task.attempt_id, "state": "cancelled" })
}

/// The end of a turn that did not settle its task, because another message waited.
#[derive(Serialize, Deserialize)]
struct DeferredEnd {
    task: String,
    attempt: String,
    run: String,
    /// `None` is an interrupted turn.
    text: Option<String>,
}

/// The next message takes over: its turn settles the task.
pub(crate) fn turn_starts(shared: &EngineShared, thread: &str) {
    if let Err(err) = shared.task_store.remove(task_store::DEFERRED_END, thread) {
        error!(%thread, error = %err, "failed to clear the end of an earlier turn");
    }
}

/// Settles the task after all when the message it waited for, `item`, never became a turn. Returns
/// whether an earlier turn's end stands.
pub(crate) fn settle_deferred(shared: &EngineShared, thread: &str, item: &str) -> bool {
    let end = shared.task_store.get::<DeferredEnd>(task_store::DEFERRED_END, thread).unwrap_or_else(|err| {
        error!(%thread, error = %err, "failed to read the end of an earlier turn");
        None
    });
    let Some(DeferredEnd { task, attempt, run, text }) = end else {
        return false;
    };
    let current = shared.current_orchestrator().and_then(|orch| orch.get_task(&task));
    if current.is_some_and(|current| current.attempt_id == attempt) {
        finish_turn(shared, thread, &run, item, &task, text.as_deref().map_or(TurnEnd::Interrupted, TurnEnd::Completed));
        shared.task_wait_notify.notify_waiters();
    }
    true
}

/// The child of `task_id` works on `run`.
pub(crate) fn begin_turn(shared: &EngineShared, task_id: &str, run: &str) {
    let Some(orch) = shared.current_orchestrator() else {
        return;
    };
    let Some(task) = orch.get_task(task_id) else {
        return;
    };
    orch.set_child_run(task_id, run);
    if matches!(task.state, TaskState::Accepted | TaskState::Paused | TaskState::Stalled) {
        if let Ok(updated) = orch.transition_task(task_id, TaskState::Running) {
            emit_task_card_if_tracked(shared, &orch, &updated);
            if updated.source_machine != shared.identity.device {
                let ack = json!({
                    "op": "task_ack",
                    "task": updated.task_id,
                    "attempt": updated.attempt_id,
                    "state": "running",
                    "run": run,
                });
                report_to_source(shared, &updated.child_thread, &updated, &ack);
            }
        }
    }
    shared.task_wait_notify.notify_waiters();
}

/// Settles the task of `thread` after a turn, on this machine and with the machine that asked.
pub(crate) fn finish_turn(shared: &EngineShared, thread: &str, run: &str, item: &str, task_id: &str, end: TurnEnd<'_>) {
    let Some(orch) = shared.current_orchestrator() else {
        return;
    };
    let current = orch.get_task(task_id).filter(|task| task.child_thread == thread && !task.state.is_ended());
    let Some(task) = current else {
        return;
    };
    if matches!(end, TurnEnd::Failed(_)) {
        // Only a turn that began can pause, also in the eyes of the source.
        if let Some(run) = shared.limits.paused_run(thread).filter(|_| task.state == TaskState::Accepted) {
            begin_turn(shared, task_id, &run);
        }
        if crate::task_pause::show(shared, &orch, task_id) {
            return;
        }
    }
    let text = match end {
        TurnEnd::Completed(text) => Some(Some(text.to_owned())),
        TurnEnd::Interrupted => Some(None),
        TurnEnd::Failed(_) => None,
    };
    if let Some(text) = text.filter(|_| has_follow_up(shared, thread, item)) {
        let end = DeferredEnd { task: task.task_id, attempt: task.attempt_id, run: run.to_owned(), text };
        if let Err(err) = shared.task_store.put(task_store::DEFERRED_END, thread, &end) {
            error!(%thread, error = %err, "failed to save the end of a turn");
        }
        return;
    }
    turn_starts(shared, thread);
    if matches!(end, TurnEnd::Failed(_)) && task.state == TaskState::Accepted {
        if task.source_machine == shared.identity.device {
            return task_watch::failed_start(shared, &orch, &task);
        }
        let ack = task_watch::not_started_ack(shared, &task);
        shared.settle_incoming_task(&task.attempt_id, TaskState::NotStarted, &ack);
        if let Some(ended) = orch.fail(task_id, TaskState::NotStarted, "runtime_unavailable") {
            report_to_source(shared, thread, &ended, &ack);
        }
        return;
    }
    let (phase, state, failure, text, json) = match end {
        TurnEnd::Completed(text) => match contract(shared, &task.attempt_id) {
            None => {
                let changes = read_changes(shared, thread);
                let conflict = crate::edit_conflicts::note(shared, &orch, &task, &changes);
                (TaskPhase::Done, "done", None, with_edits(text, &changes.items, conflict.as_deref()), None)
            }
            Some(contract) => match structured_result(shared, &task, run, contract) {
                Ok(json) => (TaskPhase::Done, "done", None, json.text(thread), Some(json)),
                Err(message) => {
                    let failure = RunFailure::generic(FailureClass::ValidationError, false, message);
                    (TaskPhase::Failed, "failed", Some(failure), message.to_owned(), None)
                }
            },
        },
        TurnEnd::Interrupted => (TaskPhase::Cancelled, "cancelled", None, "cancelled".to_owned(), None),
        TurnEnd::Failed(failure) => {
            let text = cut_utf8(&failure.message, MAX_RESULT_BYTES).to_owned();
            (TaskPhase::Failed, "failed", Some(RunFailure { message: text.clone(), ..failure.clone() }), text, None)
        }
    };
    if let Some(ref json) = json {
        orch.set_json_result(task_id, json.clone());
    }
    let now = (phase == TaskPhase::Failed).then_some(text.as_str());
    let report = || orch.report_progress(task_id, phase, now, None, Some(&text));
    if task.source_machine == shared.identity.device {
        let failed = phase != TaskPhase::Done;
        let Some(updated) = end_with_result(shared, &task, &text, failed, || report().ok()) else {
            return;
        };
        emit_task_card_if_tracked(shared, &orch, &updated);
        deliver_task_result_to_parent(shared, &updated, &text, failed);
        return;
    }
    let mut ack = json!({
        "op": "task_ack",
        "task": task.task_id,
        "attempt": task.attempt_id,
        "state": state,
    });
    match (json, failure) {
        (Some(json), _) => json.insert_into(&mut ack),
        (None, Some(failure)) => ack["failure"] = json!(failure),
        (None, None) if state == "done" => ack["result"] = json!(text),
        _ => {}
    }
    let ended = match phase {
        TaskPhase::Done => TaskState::Done,
        TaskPhase::Cancelled => TaskState::Cancelled,
        _ => TaskState::Failed,
    };
    // First, so that the source hears of it even if the daemon stops here.
    shared.settle_incoming_task(&task.attempt_id, ended, &ack);
    let Ok(updated) = report() else {
        return;
    };
    emit_task_card_if_tracked(shared, &orch, &updated);
    report_to_source(shared, thread, &updated, &ack);
}

pub(crate) fn report_to_source(shared: &EngineShared, thread: &str, task: &SubtaskRecord, ack: &Value) {
    shared.settle_incoming_task(&task.attempt_id, task.state, ack);
    shared.send_task_ack_to_source(shared.thread_route(thread), &task.source_machine, ack);
}

fn structured_result(
    shared: &EngineShared,
    task: &SubtaskRecord,
    run: &str,
    contract: Contract,
) -> Result<JsonResult, &'static str> {
    let value = contract.result.ok_or("The child ended without a valid structured result.")?;
    let encoded = canonicalize_value(&value).map_err(|_| "The structured output is not valid JSON.")?;
    if encoded.len() <= MAX_RESULT_BYTES {
        return Ok(JsonResult::Result(value));
    }
    let digest = sha256_b64u(&encoded);
    let record = RecordBody {
        item: OUTPUT_ITEM.to_owned(),
        kind: "task_output".to_owned(),
        run: Some(run.to_owned()),
        ts: Utc::now().timestamp_millis(),
        status: "completed".to_owned(),
        data: json!({
            "task": task.task_id,
            "attempt": task.attempt_id,
            "result": value,
            "bytes": encoded.len(),
            "digest": digest,
        }),
        native: None,
    };
    shared
        .emit_thread_record(&task.child_thread, &record)
        .map_err(|_| "The structured output exceeds its record bound.")?;
    Ok(JsonResult::ResultOverflow { item: OUTPUT_ITEM.to_owned(), bytes: encoded.len(), digest })
}

/// Reads the structured result of a `task_ack` whose attempt asked for one.
pub(crate) fn acked_result(orch: &Orchestrator, task: &str, body: &Value) -> Option<String> {
    if body["state"] != "done" || body["resultFormat"] != "json" {
        return None;
    }
    let json = match body.get("resultOverflow") {
        Some(overflow) => JsonResult::ResultOverflow {
            item: overflow["item"].as_str()?.to_owned(),
            bytes: usize::try_from(overflow["bytes"].as_u64()?).ok()?,
            digest: overflow["digest"].as_str()?.to_owned(),
        },
        None => JsonResult::Result(body.get("result")?.clone()),
    };
    let text = json.text(&orch.get_task(task)?.child_thread);
    orch.set_json_result(task, json);
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_result_names_the_recorded_edits_within_its_size_limit() {
        let diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c";
        let one = json!({ "changes": [{ "path": "x", "diff": diff }] });
        assert_eq!(with_edits("ok", &[one.clone()], None), "ok\n\nRecorded edits: 1 file (+2 / −1).");
        let counted = json!({ "changes": [{ "path": "y", "additions": 3, "deletions": 0 }] });
        assert_eq!(with_edits("", &[one.clone(), counted], None), "Recorded edits: 2 files (+5 / −1).");
        assert_eq!(with_edits("ok", &[json!({ "changes": [{ "path": "z" }] })], None), "ok\n\nRecorded edits: 1 file.");
        assert_eq!(with_edits("ok", &[], None), "ok");
        let long = with_edits(&"é".repeat(MAX_RESULT_BYTES), &[one], None);
        assert!(long.len() <= MAX_RESULT_BYTES && long.ends_with("(+2 / −1)."));
    }
}
