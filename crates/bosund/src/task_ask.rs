//! Tasks that wait for the user to accept them (§8.6): the request card, and how a wait ends without a start.

use chrono::Utc;
use serde_json::{json, Map, Value};

use crate::crypto::command_digest;
use crate::engine_dispatch::target_policy_for_source;
use crate::engine::{
    deliver_task_result_to_parent, emit_task_card_if_tracked, end_with_result, ChildThreadKeyMaterial, EngineShared,
    IncomingTargetTask, NO_PARENT_THREAD,
};
use crate::orchestration::{Orchestrator, SubtaskRecord};
use crate::protocol::{PermissionMode, RecordBody, TaskSpawnRequest, TaskState};
use crate::thread_ops::profile_for_runtime;

const PREVIEW_MAX_BYTES: usize = 1024;
pub(crate) const REQUEST_MAX_TTL_MS: i64 = 24 * 60 * 60 * 1000;

fn plan_mode(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::ReadOnly => "read_only",
        PermissionMode::ApprovalRequired => "approval_required",
        PermissionMode::AutoEdit | PermissionMode::Auto | PermissionMode::FullAccess => "auto",
    }
}

fn cut_utf8(text: &str, max_bytes: usize) -> &str {
    let mut end = text.len().min(max_bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn is_own(shared: &EngineShared, entry: &IncomingTargetTask) -> bool {
    entry.source == shared.identity.device
}

/// Writes the request card for `entry` into the `inbox` thread, and has its sender wait.
pub(crate) fn offer(shared: &EngineShared, inbox: String, mut entry: IncomingTargetTask) -> Result<(), &'static str> {
    let request = format!("req_{}", new_uuid());
    let mut card = json!({
        "request": request,
        "source": entry.source,
        "task": entry.task,
        "attempt": entry.attempt,
        "spawnDigest": entry.spawn_digest,
        "project": shown_project(shared, &entry),
        "runtime": entry.runtime.as_str(),
        "mode": plan_mode(entry.effective_mode),
        "textPreview": cut_utf8(&entry.text, PREVIEW_MAX_BYTES),
        "expiresAt": entry.expires_at,
        "policyRevision": entry.policy_revision,
    });
    // The person decides on the task as this machine received it, so a preview that may be cut comes
    // with all of it. A cut inside a character leaves up to three bytes unused.
    if entry.text.len() + 3 >= PREVIEW_MAX_BYTES {
        card["text"] = json!(entry.text);
    }
    if let Some(ref profile) = entry.profile {
        card["profile"] = json!(profile);
    }
    let record = card_record(&request, "pending", card.clone());
    shared.emit_thread_record(&inbox, &record).map_err(|_| "unavailable")?;
    let ack = json!({ "op": "task_ack", "task": entry.task, "attempt": entry.attempt, "state": "pending_policy" });
    entry.state = TaskState::PendingPolicy;
    entry.request_id = Some(request);
    entry.inbox_thread = Some(inbox);
    entry.request_card_data = Some(card);
    entry.outcome_ack = Some(ack.clone());
    shared.put_incoming_task(entry.clone());
    shared.send_task_ack_to_source(entry.route, &entry.source, &ack);
    Ok(())
}

/// Asks about a task whose spawn came from a client or this machine's own command. It has a child
/// thread already, and nothing runs in it before the user accepts.
pub(crate) fn offer_spawn(
    shared: &EngineShared,
    orch: &Orchestrator,
    inbox: Result<String, &'static str>,
    request: &TaskSpawnRequest,
) -> Result<(), &'static str> {
    let offered = inbox.and_then(|inbox| offer(shared, inbox, spawn_entry(shared, request)?));
    if let Err(reason) = offered {
        // Nobody can see the request, so it must not wait.
        if let Some(ended) = orch.fail(&request.task_id, TaskState::NotStarted, reason) {
            emit_task_card_if_tracked(shared, orch, &ended);
        }
    }
    offered
}

fn spawn_entry(shared: &EngineShared, request: &TaskSpawnRequest) -> Result<IncomingTargetTask, &'static str> {
    let child = shared.threads.lock().unwrap().get(&request.child_thread).cloned().ok_or("unavailable")?;
    let expires_at = Utc::now().timestamp_millis() + REQUEST_MAX_TTL_MS;
    Ok(IncomingTargetTask {
        task: request.task_id.clone(),
        attempt: request.attempt_id.clone(),
        source: request.source_machine.clone(),
        parent_thread: request.parent_thread.clone(),
        project: request.project.clone(),
        runtime: request.runtime,
        // What the child thread was really given.
        effective_mode: child.mode,
        model: request.model.clone(),
        effort: request.effort.clone(),
        workspace: None,
        base: None,
        profile: profile_for_runtime(request.runtime).map(str::to_owned),
        context: None,
        attachments: Vec::new(),
        handoff: None,
        text: request.prompt.clone(),
        child_key: ChildThreadKeyMaterial {
            thread: request.child_thread.clone(),
            nonce: child.nonce.unwrap_or_default(),
            key_id: child.key_id,
            secret: child.thread_key,
        },
        spawn_digest: command_digest(&json!(request)).map_err(|_| "invalid")?,
        state: TaskState::Requested,
        outcome_ack: None,
        request_id: None,
        inbox_thread: None,
        refs: Vec::new(),
        request_card_data: None,
        expires_at: request.not_after_ms.map_or(expires_at, |at| at.min(expires_at)),
        policy_revision: shared.config.lock().unwrap().task_policy_revision,
        route: child.route,
    })
}

/// A task without a project of its own runs in the project of its parent.
fn shown_project(shared: &EngineShared, entry: &IncomingTargetTask) -> String {
    let parents = || shared.threads.lock().unwrap().get(&entry.parent_thread).and_then(|parent| parent.project_id.clone());
    let own = Some(&entry.project).filter(|id| shared.projects.resolve(id).is_some()).cloned();
    own.or_else(parents).unwrap_or_else(|| entry.project.clone())
}

fn card_record(request: &str, status: &str, data: Value) -> RecordBody {
    RecordBody {
        item: request.to_owned(),
        kind: "task_request".to_owned(),
        run: None,
        ts: Utc::now().timestamp_millis(),
        status: status.to_owned(),
        data,
        native: None,
    }
}

/// Shows on the request card how the wait ended.
pub(crate) fn close_card(shared: &EngineShared, entry: &IncomingTargetTask, status: &str, more: Value) {
    let (Some(inbox), Some(request), Some(Value::Object(card))) =
        (&entry.inbox_thread, &entry.request_id, &entry.request_card_data)
    else {
        return;
    };
    let mut data: Map<String, Value> = card.clone();
    data.extend(more.as_object().cloned().unwrap_or_default());
    let _ = shared.emit_thread_record(inbox, &card_record(request, status, Value::Object(data)));
}

/// Takes a waiting task to end its wait. Only the first caller gets it, so that a decision, an expiry
/// and a cancel never act on the same request.
pub(crate) fn claim(shared: &EngineShared, attempt: &str) -> Option<IncomingTargetTask> {
    let mut tasks = shared.incoming_target_tasks.lock().unwrap();
    let entry = tasks.get_mut(attempt).filter(|entry| entry.state == TaskState::PendingPolicy)?;
    let claimed = entry.clone();
    entry.state = TaskState::Requested;
    Some(claimed)
}

/// Ends a task that never started here and tells who asked for it.
pub(crate) fn end(shared: &EngineShared, mut entry: IncomingTargetTask, state: TaskState, reason: Option<&str>) {
    let mut ack = json!({ "op": "task_ack", "task": entry.task, "attempt": entry.attempt, "state": state });
    if let Some(reason) = reason {
        ack["reason"] = json!(reason);
    }
    entry.state = state;
    entry.outcome_ack = Some(ack.clone());
    if is_own(shared, &entry) {
        end_own(shared, &entry, state, reason);
    } else {
        shared.send_task_ack_to_source(entry.route, &entry.source, &ack);
    }
    shared.put_incoming_task(entry);
    shared.task_wait_notify.notify_waiters();
}

/// The task's record as the parent sees it, while its request is still open.
fn waiting_record(orch: &Orchestrator, entry: &IncomingTargetTask) -> Option<SubtaskRecord> {
    orch.get_task(&entry.task).filter(|task| task.attempt_id == entry.attempt && !task.state.is_ended())
}

fn end_own(shared: &EngineShared, entry: &IncomingTargetTask, state: TaskState, reason: Option<&str>) {
    let Some(orch) = shared.current_orchestrator() else {
        return;
    };
    let Some(task) = waiting_record(&orch, entry) else {
        return;
    };
    let summary = match reason {
        Some(reason) => format!("The task was not started ({reason})."),
        None => "The user declined the task.".to_owned(),
    };
    let ended = end_with_result(shared, &task, &summary, true, || {
        let applied = orch.apply_remote_ack(&entry.task, &entry.attempt, &entry.source, state, reason, Some(&summary));
        applied.ok().map(|(task, _)| task)
    });
    if let Some(ended) = ended {
        emit_task_card_if_tracked(shared, &orch, &ended);
        deliver_task_result_to_parent(shared, &ended, &summary, true);
        if entry.parent_thread == NO_PARENT_THREAD {
            say_not_run(shared, entry, state, reason, &summary);
        }
    }
}

/// A task without a parent has no other place that says why its thread stays empty.
fn say_not_run(shared: &EngineShared, entry: &IncomingTargetTask, state: TaskState, reason: Option<&str>, summary: &str) {
    let notice = RecordBody {
        item: format!("ntc_{}", entry.attempt),
        kind: "notice".to_owned(),
        run: None,
        ts: Utc::now().timestamp_millis(),
        status: "completed".to_owned(),
        data: json!({ "code": "task_not_run", "level": "info", "state": state, "reason": reason, "text": summary }),
        native: None,
    };
    let _ = shared.emit_thread_record(&entry.child_key.thread, &notice);
}

/// Why the task may not start any more, though the user accepts it: the rules changed since it was offered.
pub(crate) fn refusal_now(shared: &EngineShared, entry: &IncomingTargetTask) -> Option<&'static str> {
    let own = is_own(shared, entry);
    let cfg = shared.config.lock().unwrap().clone();
    let has_profile = entry.profile.is_some();
    if cfg.runtimes_off().iter().any(|off| off == entry.runtime.as_str()) {
        return Some("runtime_not_allowed");
    }
    let cap = PermissionMode::strictest(cfg.task_approval_cap.unwrap_or(PermissionMode::Auto), shared.permissions.mode_cap());
    if PermissionMode::strictest(entry.effective_mode, cap) != entry.effective_mode {
        return Some(if has_profile { "runtime_not_allowed" } else { "policy_changed" });
    }
    let rule = match own {
        true => cfg.effective_task_policy_decision(),
        false => target_policy_for_source(&cfg, &shared.identity.device, &entry.source),
    };
    let project = shown_project(shared, entry);
    let refused = !cfg.allow_child_spawn.unwrap_or(true)
        || rule == "reject"
        || (!own && shared.projects.resolve(&entry.project).is_none())
        || cfg.task_policy_projects.is_some_and(|allowed| !allowed.contains(&project))
        || (has_profile && cfg.task_policy_revision != entry.policy_revision);
    refused.then_some("policy_changed")
}

/// Why the request can no longer be decided: it expired, its sender was removed, the task was cancelled, or
/// the thread it would run in was deleted.
fn is_over(shared: &EngineShared, entry: &IncomingTargetTask) -> Option<&'static str> {
    if entry.expires_at <= Utc::now().timestamp_millis() {
        return Some("expired");
    }
    if is_own(shared, entry) {
        let orch = shared.current_orchestrator()?;
        let is_deleted = shared.events.is_retired(&entry.child_key.thread).unwrap_or(false);
        return (is_deleted || waiting_record(&orch, entry).is_none()).then_some("stale_task");
    }
    let devices = shared.terminal_device_list.lock().unwrap();
    devices.get(&entry.source).is_some_and(|source| source.revoked_seq.is_some()).then_some("stale_task")
}

/// Closes a request that is over. Returns why, as the answer to a decision on it.
pub(crate) fn close_if_over(shared: &EngineShared, entry: &IncomingTargetTask) -> Option<&'static str> {
    let over = is_over(shared, entry)?;
    if let Some(entry) = claim(shared, &entry.attempt) {
        let (shown, state, reason) = match over {
            "expired" => ("expired", TaskState::NotStarted, "expired"),
            _ => ("withdrawn", TaskState::Cancelled, "withdrawn"),
        };
        close_card(shared, &entry, "cancelled", json!({ "reason": shown }));
        end(shared, entry, state, Some(reason));
    }
    Some(over)
}

/// Closes every request that is over, so that its sender doesn't wait for a decision nobody can make.
pub(crate) fn close_all_over(shared: &EngineShared) {
    let waiting: Vec<IncomingTargetTask> = {
        let tasks = shared.incoming_target_tasks.lock().unwrap();
        tasks.values().filter(|entry| entry.state == TaskState::PendingPolicy).cloned().collect()
    };
    for entry in waiting {
        // The card can be written once its thread's key is here.
        let inbox = entry.inbox_thread.as_deref().unwrap_or_default();
        if shared.threads.lock().unwrap().contains_key(inbox) {
            close_if_over(shared, &entry);
        }
    }
}

/// Shows the requests in `inbox` as waiting again whose decision was not carried out before the last stop.
pub(crate) fn reopen_cards(shared: &EngineShared, inbox: &str) {
    // Held until the card is written, so that no decision closes it in between.
    let tasks = shared.incoming_target_tasks.lock().unwrap();
    let waiting = tasks.values().filter(|entry| entry.state == TaskState::PendingPolicy);
    for entry in waiting.filter(|entry| entry.inbox_thread.as_deref() == Some(inbox)) {
        let (Some(request), Some(card)) = (&entry.request_id, &entry.request_card_data) else {
            continue;
        };
        let latest = shared.events.latest_record_of_item(inbox, request).ok().flatten();
        let shown = latest.and_then(|raw| serde_json::from_str::<RecordBody>(&raw).ok());
        if shown.is_some_and(|shown| shown.status != "pending") {
            let _ = shared.emit_thread_record(inbox, &card_record(request, "pending", card.clone()));
        }
    }
}

/// Ends the tasks of this machine that wait for a decision without a request to decide on.
pub(crate) fn end_unasked(shared: &EngineShared, orch: &Orchestrator) -> Vec<SubtaskRecord> {
    let is_asked = |attempt: &str| {
        let tasks = shared.incoming_target_tasks.lock().unwrap();
        tasks.get(attempt).is_some_and(|entry| entry.state == TaskState::PendingPolicy)
    };
    let unasked = orch.list_tasks().into_iter().filter(|task| {
        task.state == TaskState::PendingPolicy
            && task.target_machine == shared.identity.device
            && !is_asked(&task.attempt_id)
    });
    unasked.filter_map(|task| orch.fail(&task.task_id, TaskState::NotStarted, "daemon_restarted")).collect()
}

fn new_uuid() -> String {
    let mut bytes = crate::crypto::random_bytes::<16>();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}
