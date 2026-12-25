//! What a deleted thread takes with it: the finished subtasks it asked for and their threads here.

use chrono::Utc;
use tracing::error;

use crate::engine::EngineShared;
use crate::orchestration::Orchestrator;
use crate::queue::QueueEngine;
use crate::task_queue;
use crate::task_store;

/// The threads that go with `root`, each after its own subtasks. Refused while one of their
/// subtasks is still open.
pub(crate) fn family(shared: &EngineShared, orch: &Orchestrator, root: &str) -> Result<Vec<String>, &'static str> {
    let tasks = orch.list_tasks();
    let has_queue =
        |thread: &str| shared.queue_store.list_pending(thread).is_ok_and(|(_, items)| !items.is_empty());
    let mut family = shared.threads_to_delete(root)?;
    if has_queue(root) {
        return Err("busy");
    }
    let mut next = 0;
    while next < family.len() {
        let thread = family[next].clone();
        next += 1;
        for task in &tasks {
            let is_child = task.child_thread == thread;
            if !is_child && task.root_thread != thread {
                continue;
            }
            let is_open = || {
                task_queue::delegation(shared, &task.task_id).is_some() || has_queue(&task.child_thread)
            };
            if !task.state.is_ended() && is_open() {
                return Err("busy");
            }
            if is_child {
                continue;
            }
            // Every attempt had a thread of its own.
            for (id, state) in shared.threads.lock().unwrap().iter() {
                let is_attempt = *id == task.child_thread || state.task_id.as_ref() == Some(&task.task_id);
                if is_attempt && !family.contains(id) {
                    family.push(id.clone());
                }
            }
        }
    }
    family.reverse();
    Ok(family)
}

/// Only the machine that writes a thread can delete it. A subtask's thread on another machine has to be
/// deleted there first, or nobody would find it again. One on a machine that was removed stays.
pub(crate) async fn check_children_elsewhere(shared: &EngineShared, family: &[String]) -> Result<(), &'static str> {
    let mut children = Vec::new();
    for thread in family {
        let found = shared.events.children_elsewhere(thread, &shared.identity.device).map_err(|err| {
            error!(%thread, error = %err, "failed to read the subtasks of a thread");
            "unavailable"
        })?;
        children.extend(found);
    }
    {
        let list = shared.terminal_device_list.lock().unwrap();
        children.retain(|(_, machine)| list.is_active(machine));
    }
    let children: Vec<String> = children.into_iter().map(|(thread, _)| thread).collect();
    if !children.is_empty() && crate::recall::any_exists(shared, &children).await? {
        return Err("unavailable");
    }
    Ok(())
}

/// Removes what this machine keeps about a deleted thread, apart from its records.
pub(crate) fn clean(shared: &EngineShared, orch: Option<&Orchestrator>, queue: &QueueEngine, thread: &str) {
    let _ = shared.wake_store.cancel_jobs_for_thread(thread, Utc::now().timestamp_millis());
    let _ = queue.clear(thread);
    shared.permissions.expire_session(thread);
    shared.mcp.expire_session(thread, None);
    shared.context_usages.lock().unwrap().remove(thread);
    let _ = std::fs::remove_dir_all(shared.paths.home.join("attachments").join(thread));
    crate::thread_move::forget(shared, thread);
    crate::thread_links::forget(shared, thread);
    crate::interrupted_reply::forget(shared, thread);
    if let Some(orch) = orch {
        forget_tasks(shared, orch, thread);
    }
}

/// Goes on with deletions that a restart cut off. The relays are told once they are connected.
pub(crate) fn resume(shared: &EngineShared, queue: &QueueEngine) {
    match shared.events.deletions() {
        Ok(deletions) => {
            let orch = shared.current_orchestrator();
            for deletion in deletions {
                clean(shared, orch.as_deref(), queue, &deletion.thread);
            }
        }
        Err(err) => error!(error = %err, "failed to read thread deletions"),
    }
}

/// Removes the stored tasks of a deleted thread, with the copies of their texts and keys.
pub(crate) fn forget_tasks(shared: &EngineShared, orch: &Orchestrator, thread: &str) {
    for task in orch.forget_thread(thread) {
        for (kind, id) in [
            (task_store::DELEGATION, &task.task_id),
            (task_store::STAGED, &task.task_id),
            (task_store::CONTRACT, &task.attempt_id),
            (task_store::HANDOFF, &task.attempt_id),
            (task_store::RESULT_PENDING, &task.attempt_id),
        ] {
            if let Err(err) = shared.task_store.remove(kind, id) {
                error!(kind, id, error = %err, "failed to forget a deleted thread's task");
            }
        }
        // The entry itself stays: it refuses a late repeat and repeats the outcome to the source.
        let incoming = shared.incoming_target_tasks.lock().unwrap().get(&task.attempt_id).cloned();
        if let Some(mut entry) = incoming.filter(|entry| entry.child_key.thread == thread) {
            entry.child_key.secret = [0; 32];
            entry.text.clear();
            entry.attachments.clear();
            entry.handoff = None;
            entry.request_card_data = None;
            shared.put_incoming_task(entry);
        }
    }
}
