//! What the user can do on a subtask's card: cancel it, run it again or move it to another machine.

use serde_json::{json, Value};
use tracing::error;

use crate::crypto::command_digest;
use crate::engine::{deliver_task_result_to_parent, EngineShared};
use crate::orchestration::{Orchestrator, SharedPlan, SubtaskRecord, TaskPhase};
use crate::protocol::{PermissionMode, RecordBody, RuntimeId, RuntimeModel, TaskState, MAX_ENVELOPE_BYTES};
use crate::task_mcp::{start_attempt, stop_attempt, TargetChecks};
use crate::task_queue::{self, AttemptChange, Delegation, FAILED_START_LIMIT};
use crate::thread_ops::{permission_mode_wire_str, profile_for_runtime, ReassignDestination};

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
    let e = &d.entry;
    if !e.resolved_deps.is_empty()
        || !e.refs.is_empty()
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
    let model = e.model.clone().or_else(|| default_model(shared, &e.target, e.runtime))?;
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

fn can_retry(task: &SubtaskRecord, d: &Delegation) -> bool {
    matches!(task.state, TaskState::Failed | TaskState::Cancelled | TaskState::NotStarted)
        && d.user_retries < RETRY_LIMIT
        && d.failed_starts < FAILED_START_LIMIT
        && task.reason.as_deref() != Some("target_revoked")
}

/// Adds what the child was sent, and the offer to run it again, to the task's card.
pub(crate) fn add_context(shared: &EngineShared, task: &SubtaskRecord, card: &mut Value) {
    let Some(d) = task_queue::delegation(shared, &task.task_id).filter(|d| d.entry.attempt_id == task.attempt_id) else {
        return;
    };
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
    card["contextSent"] = json!({ "text": text, "refs": crate::task_refs::to_json(&d.entry.refs), "attachments": [], "parentHistory": false });
    if d.sent_text.is_none() {
        card["contextSent"]["unsent"] = json!(true);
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

/// The user runs an ended subtask again, on its machine or on the one named by `to`.
pub(crate) async fn retry(
    shared: &EngineShared,
    orch: &Orchestrator,
    task: &SubtaskRecord,
    action: &str,
    mode: PermissionMode,
    to: Option<&ReassignDestination>,
) -> Result<SubtaskRecord, Refusal> {
    if !task.state.is_ended() {
        return Err("busy");
    }
    if matches!(task.state, TaskState::Done | TaskState::Declined) {
        return Err("closed");
    }
    if let Some(d) = task_queue::delegation(shared, &task.task_id) {
        if d.failed_starts >= FAILED_START_LIMIT {
            return Err("breaker_open");
        }
        if d.user_retries >= RETRY_LIMIT {
            return Err("retry_limit");
        }
        let offered = retry_action(shared, task, &d).and_then(|offer| command_digest(&offer).ok());
        if offered.is_some_and(|offered| offered != action) {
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
        by_user: true,
        ..Default::default()
    };
    let mut next = task_queue::next_attempt(shared, orch, task, change).map_err(|(code, _)| code)?;
    let parent_project = shared.threads.lock().unwrap().get(&task.root_thread).and_then(|st| st.project_id.clone());
    let entry = &mut next.entry;
    let resolved = TargetChecks::new(shared, orch, parent_project)
        .resolve(&entry.target, &entry.project_id, entry.runtime, entry.model.as_deref())
        .map_err(|(code, _)| code)?;
    for cap in [mode, parent_mode, resolved.cap] {
        entry.effective_mode = PermissionMode::strictest(entry.effective_mode, cap);
    }
    if entry.profile.is_some() {
        if entry.effective_mode == PermissionMode::ReadOnly {
            return Err("unsupported_target");
        }
        entry.effective_mode = PermissionMode::ApprovalRequired;
    }
    entry.project_id = resolved.project_id;
    entry.same_workspace = resolved.same_workspace;
    entry.target_trusted_auto_accept = resolved.trusted;
    entry.target_cap = resolved.cap;
    entry.has_peer_inventory = resolved.has_peer_inventory;
    start_attempt(shared, orch, task, next, "reassigned").await.map_err(|(code, _)| code)
}
