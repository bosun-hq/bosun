//! A subtask at its usage limit. It keeps its attempt and waits on its machine, and its parent is
//! told what it waits for instead of getting a failure.

use serde_json::{json, Value};
use tracing::error;

use crate::engine::{emit_task_card_if_tracked, EngineShared};
use crate::orchestration::{Orchestrator, SubtaskRecord};
use crate::protocol::{QueueVia, TaskState};
use crate::task_outcome::report_to_source;
use crate::thread_ops::LIMIT_RESUME_TEXT;

/// The attempt of `task` that still works in `thread`.
pub(crate) fn working_attempt(shared: &EngineShared, thread: &str, task: &str) -> Option<String> {
    let task = shared.current_orchestrator()?.get_task(task)?;
    (task.child_thread == thread && !task.state.is_ended()).then_some(task.attempt_id)
}

/// Whether `run` was the work of `task` when somebody cancelled it.
pub(crate) fn is_called_off(shared: &EngineShared, task: &str, run: &str) -> bool {
    shared.current_orchestrator().is_some_and(|orch| {
        orch.get_task(task).is_some_and(|task| task.state == TaskState::Cancelled)
            && orch.task_meta(task).is_some_and(|meta| meta.child_run.as_deref() == Some(run))
    })
}

pub(crate) fn first_message(shared: &EngineShared, task: &str) -> Option<String> {
    let sent = crate::task_queue::delegation(shared, task).and_then(|delegation| delegation.sent_text);
    sent.or_else(|| Some(shared.current_orchestrator()?.task_meta(task)?.prompt))
}

fn limit_of(shared: &EngineShared, task: &SubtaskRecord) -> Option<Value> {
    let mut limit = shared.limits.of_attempt(&task.child_thread, &task.attempt_id)?;
    // Messages of a child that asked for a secret may quote it, so no other attempt gets them.
    let asked = shared.events.latest_status_of_kind(&task.child_thread, "secret_request");
    if asked.map_or(true, |status| status.is_some()) {
        limit.no_carry = Some("secret_request".to_owned());
    }
    Some(json!(limit))
}

/// Shows on the task's card, and to the machine that asked for the task, what the child waits for.
/// False when it is not paused.
pub(crate) fn show(shared: &EngineShared, orch: &Orchestrator, task: &str) -> bool {
    let Some(task) = orch.get_task(task).filter(|task| !task.state.is_ended()) else {
        return false;
    };
    let Some(limit) = limit_of(shared, &task) else {
        return false;
    };
    if let Some(paused) = orch.pause(&task.task_id, &limit) {
        emit_task_card_if_tracked(shared, orch, &paused);
        if paused.source_machine != shared.identity.device {
            let ack = json!({
                "op": "task_ack",
                "task": paused.task_id,
                "attempt": paused.attempt_id,
                "state": "paused",
                "reason": "usage_limit",
                "limit": limit,
            });
            report_to_source(shared, &paused.child_thread, &paused, &ack);
        }
        shared.task_wait_notify.notify_waiters();
    }
    true
}

/// The pause of `thread` changed.
pub(crate) fn show_in(shared: &EngineShared, thread: &str) {
    let task = shared.threads.lock().unwrap().get(thread).and_then(|state| state.task_id.clone());
    if let (Some(task), Some(orch)) = (task, shared.current_orchestrator()) {
        show(shared, &orch, &task);
    }
}

/// Catches up with what the last process did not get to: telling about a pause, or finishing the turn
/// that continued one. A subtask has nobody to ask whether to go on.
pub(crate) fn recover(shared: &EngineShared, orch: &Orchestrator) {
    for task in orch.list_tasks() {
        if task.target_machine != shared.identity.device
            || task.state.is_ended()
            || show(shared, orch, &task.task_id)
            || task.state != TaskState::Running
        {
            continue;
        }
        let thread = &task.child_thread;
        let is_waiting = shared.queue_store.list_pending(thread).map_or(true, |(_, items)| !items.is_empty());
        let run = orch.task_meta(&task.task_id).and_then(|meta| meta.child_run);
        let run = run.and_then(|run| shared.events.latest_record_of_item(thread, &run).ok().flatten());
        let run = run.and_then(|run| serde_json::from_str::<Value>(&run).ok());
        if is_waiting || run.is_none_or(|run| run["data"]["resumes"].is_null()) {
            continue;
        }
        let payload = json!({
            "text": LIMIT_RESUME_TEXT,
            "from": thread,
            "taskId": task.task_id,
            "attemptId": task.attempt_id,
            "runtime": task.runtime.as_str(),
            // As for any turn, only once.
            "continues": true,
        });
        if let Err(err) = shared.queue_store.enqueue(thread, &payload.to_string(), QueueVia::Agent) {
            error!(%thread, error = %err, "failed to go on with an interrupted subtask");
        }
    }
}
