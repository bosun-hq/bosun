//! What a deleted thread takes with it: the finished subtasks it asked for and their threads here.

use tracing::error;

use crate::engine::EngineShared;
use crate::orchestration::Orchestrator;
use crate::task_queue;
use crate::task_store;

/// The threads that go with `root`, each after its own subtasks. Refused while one of their
/// subtasks is still open.
pub(crate) fn family(shared: &EngineShared, orch: &Orchestrator, root: &str) -> Result<Vec<String>, &'static str> {
    let tasks = orch.list_tasks();
    let mut family = shared.threads_to_delete(root)?;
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
                task_queue::delegation(shared, &task.task_id).is_some()
                    || shared.queue_store.list_pending(&task.child_thread).is_ok_and(|(_, items)| !items.is_empty())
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
