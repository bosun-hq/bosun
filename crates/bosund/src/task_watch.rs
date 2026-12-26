//! Subtasks whose target cannot run them: it was removed from the account, went away, or could not
//! start its runtime.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tracing::error;

use crate::engine::{deliver_task_result_to_parent, emit_task_card_if_tracked, EngineShared};
use crate::orchestration::{Orchestrator, SubtaskRecord};
use crate::protocol::{LoginState, PermissionMode, RuntimeId, TaskState};
use crate::task_queue::{self, AttemptChange, Delegation, FAILED_START_LIMIT};
use crate::task_store;

/// How long a target may be away before its running subtasks are shown as stalled.
const STALL_AFTER: Duration = Duration::from_secs(60);

/// Ends the subtasks of removed machines and marks those whose machine has been away for a while. A subtask that was
/// called off stops waiting for a machine that is away.
/// The machine's own report moves a stalled subtask on once it is back.
pub(crate) fn check_targets(shared: &EngineShared, orch: &Orchestrator, away: &mut HashMap<String, Instant>) {
    let is_connected = shared.direct_bridge.is_remote_connected();
    let is_online = |target: &str| {
        shared.direct_bridge.is_peer_online_remote(target) || shared.direct_bridge.is_peer_online_local(target)
    };
    away.retain(|target, _| is_connected && !is_online(target));
    for task in orch.list_tasks() {
        let target = &task.target_machine;
        if *target == shared.identity.device || task.source_machine != shared.identity.device {
            continue;
        }
        if task.state.is_ended() {
            // Nobody will say that a machine which is away has stopped. It gets the cancel once it is back.
            let is_stopping = orch.task_meta(&task.task_id).is_some_and(|meta| meta.stopping);
            if is_stopping && is_connected && !is_online(target) && orch.stop_confirmed(&task.task_id) {
                emit_task_card_if_tracked(shared, orch, &task);
            }
            continue;
        }
        let is_removed = shared
            .terminal_device_list
            .lock()
            .unwrap()
            .get(target)
            .is_some_and(|device| device.revoked_seq.is_some());
        if is_removed {
            if let Some(ended) = orch.fail(&task.task_id, TaskState::Failed, "target_revoked") {
                shared.take_remote_spawns(|_, spawn| spawn.attempt == ended.attempt_id);
                report(shared, orch, &ended, "target_revoked");
            }
        } else if is_connected && !is_online(target) {
            let since = *away.entry(target.clone()).or_insert_with(Instant::now);
            let is_active =
                matches!(task.state, TaskState::Running | TaskState::WaitingApproval | TaskState::WaitingInput);
            if is_active && since.elapsed() >= STALL_AFTER {
                if let Ok(stalled) = orch.transition_task(&task.task_id, TaskState::Stalled) {
                    emit_task_card_if_tracked(shared, orch, &stalled);
                    shared.task_wait_notify.notify_waiters();
                }
            }
        }
    }
}

fn report(shared: &EngineShared, orch: &Orchestrator, task: &SubtaskRecord, text: &str) {
    emit_task_card_if_tracked(shared, orch, task);
    deliver_task_result_to_parent(shared, task, text, true);
    shared.task_wait_notify.notify_waiters();
}

/// What a source is told about a turn of `runtime` that never started here.
pub(crate) fn not_started_ack(shared: &EngineShared, task: &SubtaskRecord) -> Value {
    let mut ack = json!({
        "op": "task_ack",
        "task": task.task_id,
        "attempt": task.attempt_id,
        "state": "not_started",
        "reason": "runtime_unavailable",
    });
    // A profile's start was approved once, so its source must not repeat it.
    if crate::thread_ops::profile_for_runtime(task.runtime).is_none() {
        ack["startFailure"] = json!(start_failure(shared, task.runtime));
    }
    ack
}

fn start_failure(shared: &EngineShared, runtime: RuntimeId) -> &'static str {
    let runtimes = shared.cached_runtimes.lock().unwrap();
    match runtimes.iter().find(|rt| rt.id == runtime) {
        Some(rt) if !rt.installed => "runtime_missing",
        Some(rt) if rt.summary.login == LoginState::LoggedOut => "runtime_logged_out",
        _ => "native_start_refused",
    }
}

/// The runtime of `task`, which this machine asked for, could not start. The task is tried again on
/// its own until too many starts in a row have failed.
pub(crate) fn failed_start(shared: &EngineShared, orch: &Orchestrator, task: &SubtaskRecord) {
    let Some(mut d) = task_queue::delegation(shared, &task.task_id).filter(|d| d.entry.attempt_id == task.attempt_id) else {
        if let Some(ended) = orch.fail(&task.task_id, TaskState::NotStarted, "runtime_unavailable") {
            report(shared, orch, &ended, "runtime_unavailable");
        }
        return;
    };
    d.failed_starts += 1;
    if let Err(err) = shared.task_store.put(task_store::DELEGATION, &task.task_id, &d) {
        error!(task = %task.task_id, error = %err, "failed to count a failed start");
    }
    let is_open = d.failed_starts >= FAILED_START_LIMIT;
    let (state, reason) = if is_open {
        (TaskState::Failed, "start_breaker_open")
    } else {
        (TaskState::NotStarted, "runtime_unavailable")
    };
    let Some(ended) = orch.fail(&task.task_id, state, reason) else {
        return;
    };
    shared.take_remote_spawns(|_, spawn| spawn.attempt == ended.attempt_id);
    if is_open {
        return report(shared, orch, &ended, "Task failed: three consecutive failed starts.");
    }
    if start_again(shared, orch, &ended).is_err() {
        report(shared, orch, &ended, "runtime_unavailable");
    }
}

/// Repeats `task` unchanged. The task queue sends the new attempt.
fn start_again(shared: &EngineShared, orch: &Orchestrator, task: &SubtaskRecord) -> Result<(), &'static str> {
    let can_run = shared.permissions.thread_mode(&task.root_thread).is_none_or(|mode| mode != PermissionMode::ReadOnly);
    if !can_run || crate::thread_ops::profile_for_runtime(task.runtime).is_some() {
        return Err("invalid");
    }
    let next = task_queue::next_attempt(shared, orch, task, AttemptChange::default()).map_err(|(code, _)| code)?;
    task_queue::stage(shared, orch, &[next]).map_err(|(code, _)| code)?;
    orch.changed.notify_one();
    Ok(())
}

/// The user lets a task start again after too many failed starts.
pub(crate) fn reopen(
    shared: &EngineShared,
    orch: &Orchestrator,
    task: &SubtaskRecord,
    mut d: Delegation,
    chain: &str,
) -> Result<(), &'static str> {
    if d.chain != chain {
        return Err("stale_attempt");
    }
    if d.failed_starts < FAILED_START_LIMIT {
        return Err("breaker_not_open");
    }
    d.failed_starts = 0;
    d.chain = task_queue::new_chain();
    shared.task_store.put(task_store::DELEGATION, &task.task_id, &d).map_err(|_| "unavailable")?;
    start_again(shared, orch, task)
}
