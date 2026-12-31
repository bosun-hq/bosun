//! What the user can do on a subtask's card: cancel it, run it again or move it to another machine.

use serde_json::{json, Value};
use tracing::error;

use crate::crypto::command_digest;
use crate::engine::{deliver_task_result_to_parent, emit_task_card_if_tracked, EngineShared};
use crate::orchestration::{Orchestrator, SharedPlan, SubtaskRecord, TaskPhase};
use crate::protocol::{PermissionMode, RecordBody, RuntimeId, RuntimeModel, TaskState, MAX_ENVELOPE_BYTES};
use crate::task_carry;
use crate::task_mcp::{start_attempt, stop_attempt, TargetChecks};
use crate::task_queue::{self, AttemptChange, Delegation, FAILED_START_LIMIT};
use crate::thread_ops::{permission_mode_wire_str, profile_for_runtime, ParsedTaskRetry, ReassignDestination};

const RETRY_LIMIT: u32 = 3;

type Refusal = &'static str;

fn is_full_commit(base: &str) -> bool {
    matches!(base.len(), 40 | 64) && base.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The one model `target` uses for `runtime` when none is named.
fn default_model(shared: &EngineShared, target: &str, runtime: RuntimeId) -> Option<String> {
    let models: Vec<Value> = if target == shared.identity.device {
        let runtimes = shared.cached_runtimes.lock().unwrap();
        let models: &[RuntimeModel] = runtimes.iter().find(|rt| rt.id == runtime)?.summary.models.as_deref()?;
        serde_json::to_value(models).ok()?.as_array()?.clone()
    } else {
        let inventories = shared.peer_inventories.lock().unwrap();
        let runtimes = inventories.get(target)?.inventory["runtimes"].as_array()?.clone();
        runtimes.iter().find(|rt| rt["id"] == runtime.as_str())?["models"].as_array()?.clone()
    };
    let mut defaults = models.iter().filter(|model| model["default"] == true);
    let id = defaults.next()?["id"].as_str()?.to_owned();
    defaults.next().is_none().then_some(id)
}

/// The exact work another attempt would repeat. The user's client signs its digest.
fn retry_action(shared: &EngineShared, task: &SubtaskRecord, d: &Delegation) -> Option<Value> {
    let mut action = base_action(shared, task, d)?;
    name_unknown_default(&mut action);
    Some(action)
}

/// A computer that has not read its models yet can still run a task again: the CLI knows its default.
fn name_unknown_default(action: &mut Value) {
    if action["model"].is_null() {
        action["model"] = json!("default");
    }
}

/// Its model is missing when none was named and the target publishes no default.
fn base_action(shared: &EngineShared, task: &SubtaskRecord, d: &Delegation) -> Option<Value> {
    let e = &d.entry;
    if !e.resolved_deps.is_empty()
        || e.handoff.is_some()
        || !e.refs.is_empty()
        || !e.attachments.is_empty()
        || !e.resolved_peers.is_empty()
        || d.sent_text.as_ref().is_some_and(|sent| *sent != e.text)
    {
        return None;
    }
    let is_worktree = e.workspace.as_deref() == Some("worktree");
    let base = e.base.as_deref().filter(|base| is_full_commit(base));
    if is_worktree != base.is_some() {
        return None;
    }
    let model = e.model.clone().or_else(|| default_model(shared, &e.target, e.runtime));
    let profile = profile_for_runtime(e.runtime);
    let version = if profile.is_some() { 2 } else { 1 };
    let mut action = json!({
        "v": version,
        "orchestrationVersion": version,
        "thread": task.root_thread,
        "task": task.task_id,
        "from": task.attempt_id,
        "target": e.target,
        "project": e.project_id,
        "runtime": e.runtime.as_str(),
        "model": model,
        "modelSource": if e.model.is_some() { "sent" } else { "default" },
        "workspace": if is_worktree { "worktree" } else { "shared" },
        "base": base,
        "returns": e.returns.as_ref().map(command_digest).transpose().ok()?,
        "text": command_digest(&e.text).ok()?,
        "attachments": [],
        "refs": [],
        "dependencies": [],
        "peers": [],
        "includeResults": false,
    });
    if let Some(profile) = profile {
        action["profile"] = json!(profile);
    }
    Some(action)
}

/// The same work on the machine and runtime that the user picked. The runtime keeps a model that was
/// named for it, and any other gets its default.
fn moved_action(shared: &EngineShared, mut action: Value, to: &ReassignDestination) -> Option<Value> {
    if action["runtime"] != to.runtime.as_str() || action["modelSource"] != "sent" {
        action["model"] = json!(default_model(shared, &to.target, to.runtime)?);
        action["modelSource"] = json!("default");
    }
    let profile = profile_for_runtime(to.runtime);
    let version = if profile.is_some() { 2 } else { 1 };
    for (key, value) in [
        ("v", json!(version)),
        ("orchestrationVersion", json!(version)),
        ("target", json!(to.target)),
        ("project", json!(to.project)),
        ("runtime", json!(to.runtime.as_str())),
        ("workspace", json!("shared")),
        ("base", Value::Null),
    ] {
        action[key] = value;
    }
    match profile {
        Some(profile) => action["profile"] = json!(profile),
        None => drop(action.as_object_mut()?.remove("profile")),
    }
    Some(action)
}

/// Whether the card offers to run the task elsewhere: it waits for its limit, or its machine is gone.
fn can_move(task: &SubtaskRecord, d: &Delegation, limit: Option<&Value>) -> bool {
    let is_stuck = match task.state {
        TaskState::Paused => limit.is_some_and(|limit| limit["dispatch"].is_null()),
        TaskState::Failed => task.reason.as_deref() == Some("target_revoked"),
        _ => false,
    };
    // Another machine would get the task without its worktree.
    is_stuck && !d.entry.has_stages() && d.user_retries < RETRY_LIMIT && d.failed_starts < FAILED_START_LIMIT
}

fn can_retry(task: &SubtaskRecord, d: &Delegation) -> bool {
    matches!(task.state, TaskState::Failed | TaskState::Cancelled | TaskState::NotStarted)
        && d.user_retries < RETRY_LIMIT
        && d.failed_starts < FAILED_START_LIMIT
        && task.reason.as_deref() != Some("target_revoked")
}

/// Adds what the child was sent, and the offer to run it again, to the task's card.
pub(crate) fn add_context(shared: &EngineShared, task: &SubtaskRecord, card: &mut Value) {
    if let Some(integration) = crate::task_integration::shown(shared, task) {
        card["integration"] = integration;
    }
    let Some(d) = task_queue::delegation(shared, &task.task_id).filter(|d| d.entry.attempt_id == task.attempt_id) else {
        return;
    };
    if let Some(ref reviewed) = d.entry.reviews {
        card["reviews"] = json!(reviewed);
    }
    if !d.entry.resolved_deps.is_empty() {
        card["dependsOn"] = json!(d.entry.resolved_deps);
    }
    if let Some(ref workspace) = d.entry.workspace {
        card["isolation"] = json!(workspace);
    }
    if d.failed_starts > 0 {
        card["breaker"] = json!({
            "chain": d.chain,
            "failedStarts": d.failed_starts,
            "state": if d.failed_starts >= FAILED_START_LIMIT { "open" } else { "closed" },
        });
    }
    let text = match d.sent_text {
        Some(ref sent) => sent,
        None if task.state.is_ended() => &d.entry.text,
        None => return,
    };
    // The card still has to fit one record next to everything else it shows.
    if text.len() > MAX_ENVELOPE_BYTES / 4 {
        return;
    }
    let attachments: Vec<&str> = d.entry.attachments.iter().map(|meta| meta.id.as_str()).collect();
    card["contextSent"] = json!({ "text": text, "refs": crate::task_refs::to_json(&d.entry.refs), "attachments": attachments, "parentHistory": false });
    if d.sent_text.is_none() {
        card["contextSent"]["unsent"] = json!(true);
    }
    let limit = shared.current_orchestrator().and_then(|orch| task_carry::pause_of(&orch, task));
    if can_move(task, &d, limit.as_ref()) {
        if let Some(mut action) = base_action(shared, task, &d) {
            name_unknown_default(&mut action);
            card["reassign"] = json!({
                "used": d.user_retries,
                "limit": RETRY_LIMIT,
                "mode": permission_mode_wire_str(task.mode),
                "action": action,
            });
            if let Some(reason) = limit.as_ref().map(|limit| &limit["noCarry"]).filter(|reason| !reason.is_null()) {
                card["reassign"]["noCarry"] = reason.clone();
            }
        }
        return;
    }
    if !can_retry(task, &d) {
        return;
    }
    if let Some(action) = retry_action(shared, task, &d) {
        card["retry"] = json!({
            "used": d.user_retries,
            "limit": RETRY_LIMIT,
            "mode": permission_mode_wire_str(task.mode),
            "action": action,
        });
    }
}

/// Writes the shared plan into the parent thread, where every device of the account reads it. Each
/// change replaces the one before.
pub(crate) fn show_plan(shared: &EngineShared, plan: &SharedPlan) {
    if !shared.threads.lock().unwrap().contains_key(&plan.parent_thread) {
        return;
    }
    let mut data = json!({ "title": plan.title, "summary": plan.summary, "revision": plan.revision });
    if plan.steps.is_empty() {
        let parts = [&plan.title, &plan.summary, &plan.markdown];
        let text: Vec<&str> = parts.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
        data["text"] = json!(text.join("\n\n"));
    }
    let steps: Vec<Value> = plan
        .steps
        .iter()
        .map(|step| {
            let status = match step.phase {
                TaskPhase::Done => "completed",
                _ if step.status == "completed" || step.status == "running" => step.status.as_str(),
                _ => "pending",
            };
            json!({ "text": step.title, "status": status })
        })
        .collect();
    data["steps"] = json!(steps);
    let record = RecordBody {
        item: "itm_shared_plan".to_owned(),
        kind: "plan".to_owned(),
        run: None,
        ts: plan.updated_at,
        status: "completed".to_owned(),
        data,
        native: None,
    };
    if let Err(err) = shared.emit_thread_record(&plan.parent_thread, &record) {
        error!(thread = %plan.parent_thread, error = %err, "failed to show the shared plan");
    }
}

/// The user stops a subtask. Its parent hears about it like about any other end.
pub(crate) async fn cancel(
    shared: &EngineShared,
    orch: &Orchestrator,
    task: &str,
    reason: &str,
) -> Result<SubtaskRecord, Refusal> {
    let stopped = stop_attempt(shared, orch, task, reason).await.map_err(|(code, _)| code)?;
    deliver_task_result_to_parent(shared, &stopped, "cancelled", true);
    Ok(stopped)
}

/// The user runs an ended subtask again, on its machine or on the one named by `to`. A paused one can
/// only move, and may give the new attempt its context.
pub(crate) async fn retry(
    shared: &EngineShared,
    orch: &Orchestrator,
    task: &SubtaskRecord,
    command: &ParsedTaskRetry,
) -> Result<SubtaskRecord, Refusal> {
    let to = command.to.as_ref();
    let limit = task_carry::pause_of(orch, task);
    if !task.state.is_ended() && (limit.is_none() || to.is_none()) {
        return Err("busy");
    }
    if matches!(task.state, TaskState::Done | TaskState::Declined) {
        return Err("closed");
    }
    if limit.as_ref().is_some_and(|limit| !limit["dispatch"].is_null()) {
        return Err("dispatch_unknown");
    }
    if let (Some(carry), Some(to)) = (&command.carry, to) {
        task_carry::check(task, limit.as_ref(), carry, &to.target)?;
    }
    let delegation = task_queue::delegation(shared, &task.task_id);
    if to.is_some() && delegation.as_ref().is_some_and(|d| d.entry.has_stages()) {
        return Err("unsupported_target");
    }
    let mut moved_model = None;
    if let Some(ref d) = delegation {
        if d.failed_starts >= FAILED_START_LIMIT {
            return Err("breaker_open");
        }
        if d.user_retries >= RETRY_LIMIT {
            return Err("retry_limit");
        }
        if to.is_some_and(|to| to.target == task.target_machine && to.runtime == task.runtime) {
            return Err("same_runtime");
        }
        let offered = match to {
            // A model without a name is no promise that could be broken.
            None => retry_action(shared, task, d).filter(|action| action["model"] != "default"),
            Some(to) => {
                let base = base_action(shared, task, d);
                if base.is_none() && limit.is_some() {
                    return Err("bind_mismatch");
                }
                let action = base.map(|base| moved_action(shared, base, to).ok_or("runtime_unavailable")).transpose()?;
                moved_model = action.as_ref().and_then(|action| action["model"].as_str().map(str::to_owned));
                action
            }
        };
        let offered = offered.and_then(|offer| command_digest(&offer).ok());
        if offered.is_some_and(|offered| offered != command.action) {
            // The user decides again on what the card says now.
            emit_task_card_if_tracked(shared, orch, task);
            return Err("bind_mismatch");
        }
    }
    let parent_mode = shared.permissions.thread_mode(&task.root_thread).unwrap_or(task.mode);
    if parent_mode == PermissionMode::ReadOnly {
        return Err("read_only");
    }
    let change = AttemptChange {
        target: to.map(|to| to.target.clone()),
        project: to.map(|to| to.project.clone()),
        runtime: to.map(|to| to.runtime),
        model: moved_model,
        by_user: true,
        ..Default::default()
    };
    let mut next = task_queue::next_attempt(shared, orch, task, change).map_err(|(code, _)| code)?;
    let parent_project = shared.threads.lock().unwrap().get(&task.root_thread).and_then(|st| st.project_id.clone());
    let entry = &mut next.entry;
    let resolved = TargetChecks::new(shared, orch, parent_project)
        .resolve(&entry.target, &entry.project_id, entry.runtime, entry.model.as_deref())
        .map_err(|(code, _)| code)?;
    for cap in [command.mode, parent_mode, resolved.cap, resolved.runtime_cap] {
        entry.effective_mode = PermissionMode::strictest(entry.effective_mode, cap);
    }
    if entry.profile.is_some() && entry.effective_mode == PermissionMode::ReadOnly {
        return Err("unsupported_target");
    }
    entry.project_id = resolved.project_id;
    entry.same_workspace = resolved.same_workspace;
    entry.target_trusted_auto_accept = resolved.trusted;
    entry.target_cap = resolved.cap;
    entry.has_peer_inventory = resolved.has_peer_inventory;
    if to.is_some() {
        entry.workspace = entry.workspace.as_ref().map(|_| "shared".to_owned());
        entry.base = None;
    }
    if let (Some(carry), Some(d)) = (&command.carry, &delegation) {
        let machines = [&task.target_machine, &next.entry.target];
        if !machines.iter().all(|machine| task_carry::is_supported_on(shared, machine)) {
            return Err("unsupported_target");
        }
        next.entry.handoff = Some(task_carry::take(shared, task, d, carry).await?);
        // The pause may have ended while the thread was read.
        if orch.get_task(&task.task_id).is_none_or(|now| now.state != task.state || now.attempt_id != task.attempt_id) {
            return Err("closed");
        }
    }
    if !task_queue::can_admit(shared, orch, &task.root_thread, 1) {
        return Err("queue_full");
    }
    start_attempt(shared, orch, task, next, "reassigned").await.map_err(|(code, _)| code)
}
