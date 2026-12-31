//! Subtasks on their way to a target.
//!
//! Every spawn is written down first. An attempt is sent once its dependencies are done and its
//! parent thread has a free slot, also after a restart. The same description lets a later attempt
//! repeat the task, here or on another machine.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tracing::{error, warn};

use crate::crypto::b64u;
use crate::engine::{
    deliver_task_result_to_parent, emit_task_card_if_tracked, provision_child_thread_for_subtask,
    ChildThreadProvisionInput, EngineShared, PendingRemoteSpawn,
};
use crate::orchestration::{Orchestrator, SubtaskRecord, Waiting};
use crate::protocol::{
    Checkpoint, PermissionMode, QueueVia, RecordBody, RuntimeId, TaskSpawnRequest, TaskState,
};
use crate::task_outcome::{self, Contract};
use crate::task_mcp::{next_attempt_id, PreparedSpawnEntry};
use crate::task_attachments;
use crate::task_carry;
use crate::task_integration::{self, Level};
use crate::task_refs;
use crate::task_store;
use crate::thread_ops::{permission_mode_wire_str, profile_for_runtime};

/// How long a sent spawn stays valid while its target is unreachable.
const SPAWN_VALID_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_ACTIVE_CHILDREN: u32 = 4;
/// Subtasks that may wait for a free slot per parent thread.
const DEFAULT_QUEUE_LIMIT: u32 = 64;
/// Starts in a row that may fail before the user has to decide.
pub(crate) const FAILED_START_LIMIT: u32 = 3;

/// One attempt as it was asked for, before dependency results are added to its text.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Delegation {
    pub(crate) entry: PreparedSpawnEntry,
    pub(crate) parent_thread: String,
    pub(crate) parent_run: String,
    /// Nesting depth of the child.
    pub(crate) depth: u8,
    pub(crate) include_results: bool,
    /// Place in line. Lower goes first.
    pub(crate) seq: i64,
    /// Attempts the user asked for on the task's card.
    #[serde(default)]
    pub(crate) user_retries: u32,
    /// The text the target received, once sent.
    #[serde(default)]
    pub(crate) sent_text: Option<String>,
    #[serde(default)]
    pub(crate) failed_starts: u32,
    /// Names the current run of attempts to the user's decision about its failed starts.
    #[serde(default = "new_chain")]
    pub(crate) chain: String,
    /// The user let this stage start, where a thread asks before each one.
    #[serde(default)]
    pub(crate) may_start: bool,
    /// The commit that the target machine is known to have for this attempt.
    #[serde(default)]
    pub(crate) base_sent: Option<String>,
}

pub(crate) fn new_chain() -> String {
    crate::runtimes::new_interaction_id("chn")
}

/// What a new attempt changes. Everything else repeats the task as it was first asked for.
#[derive(Default)]
pub(crate) struct AttemptChange {
    pub(crate) target: Option<String>,
    pub(crate) project: Option<String>,
    pub(crate) runtime: Option<RuntimeId>,
    pub(crate) model: Option<String>,
    pub(crate) text: Option<String>,
    pub(crate) mode: Option<PermissionMode>,
    pub(crate) by_user: bool,
}

type Refusal = (&'static str, String);

fn active_limit(shared: &EngineShared) -> usize {
    let set = shared.config.lock().unwrap().max_active_children;
    set.filter(|limit| *limit > 0).unwrap_or(DEFAULT_ACTIVE_CHILDREN) as usize
}

fn queue_limit(shared: &EngineShared) -> usize {
    let set = shared.config.lock().unwrap().queue_limit;
    set.filter(|limit| *limit > 0).unwrap_or(DEFAULT_QUEUE_LIMIT) as usize
}

fn active_children(orch: &Orchestrator, parent: &str) -> usize {
    orch.list_tasks()
        .iter()
        .filter(|t| t.root_thread == parent && !t.state.is_unsent() && !t.state.is_ended())
        .count()
}

/// Whether `roots` more subtasks without dependencies fit the parent's slots and queue.
pub(crate) fn can_admit(shared: &EngineShared, orch: &Orchestrator, parent: &str, roots: usize) -> bool {
    let queued = orch
        .list_tasks()
        .iter()
        .filter(|t| t.root_thread == parent && t.state == TaskState::Queued)
        .count();
    let free = if queued == 0 {
        active_limit(shared).saturating_sub(active_children(orch, parent))
    } else {
        0
    };
    roots <= free + queue_limit(shared).saturating_sub(queued)
}

fn spawn_request(shared: &EngineShared, d: &Delegation) -> TaskSpawnRequest {
    let e = &d.entry;
    TaskSpawnRequest {
        task_id: e.task_id.clone(),
        attempt_id: e.attempt_id.clone(),
        parent_thread: d.parent_thread.clone(),
        child_thread: e.child_thread.clone(),
        source_account: shared.current_account_id(),
        source_machine: shared.identity.device.clone(),
        target_machine: e.target.clone(),
        project: e.project_id.clone(),
        runtime: e.runtime,
        mode: e.effective_mode,
        model: e.model.clone(),
        effort: e.effort.clone(),
        prompt: e.text.clone(),
        peers: e.resolved_peers.clone(),
        depends_on: e.resolved_deps.clone(),
        created_at: Utc::now().timestamp_millis(),
        not_after_ms: e.not_after_ms,
    }
}

fn store_failed(err: impl std::fmt::Display) -> Refusal {
    ("unavailable", err.to_string())
}

/// Writes the attempts down as unsent. `advance` sends them.
pub(crate) fn stage(shared: &EngineShared, orch: &Orchestrator, batch: &[Delegation]) -> Result<(), Refusal> {
    let _turn = shared.task_queue.lock().unwrap();
    for d in batch {
        orch.stage_task(spawn_request(shared, d), &d.parent_run).map_err(store_failed)?;
        let task = &d.entry.task_id;
        shared.task_store.put(task_store::DELEGATION, task, d).map_err(store_failed)?;
        shared.task_store.put(task_store::STAGED, task, d).map_err(store_failed)?;
        task_integration::staged(shared, d);
    }
    Ok(())
}

pub(crate) fn delegation(shared: &EngineShared, task: &str) -> Option<Delegation> {
    shared.task_store.get(task_store::DELEGATION, task).unwrap_or_else(|err| {
        error!(task, error = %err, "failed to read a task's delegation");
        None
    })
}

/// An attempt that was not sent yet.
pub(crate) fn waiting(shared: &EngineShared, task: &str) -> Option<Delegation> {
    shared.task_store.get(task_store::STAGED, task).unwrap_or_else(|err| {
        error!(task, error = %err, "failed to read a waiting task");
        None
    })
}

fn change_waiting(shared: &EngineShared, task: &str, attempt: &str, edit: impl FnOnce(&mut Delegation)) -> Result<(), &'static str> {
    let _turn = shared.task_queue.lock().unwrap();
    let mut d = waiting(shared, task).filter(|d| d.entry.attempt_id == attempt).ok_or("closed")?;
    edit(&mut d);
    shared.task_store.put(task_store::STAGED, task, &d).map_err(|_| "unavailable")
}

/// The user lets a held stage start.
pub(crate) fn let_start(shared: &EngineShared, task: &SubtaskRecord) -> Result<(), &'static str> {
    match change_waiting(shared, &task.task_id, &task.attempt_id, |d| d.may_start = true) {
        // Another device was faster.
        Err("closed") if !task.state.is_unsent() => Ok(()),
        result => result,
    }
}

pub(crate) fn base_sent(shared: &EngineShared, task: &str, attempt: &str, base: &str) {
    let _ = change_waiting(shared, task, attempt, |d| d.base_sent = Some(base.to_owned()));
}

fn forget_staged(shared: &EngineShared, task: &str) {
    if let Err(err) = shared.task_store.remove(task_store::STAGED, task) {
        error!(task, error = %err, "failed to forget a sent task");
    }
}

fn result_text(task: &SubtaskRecord) -> String {
    task.result_summary
        .clone()
        .or_else(|| task.reason.clone())
        .unwrap_or_else(|| "done".to_owned())
}

/// The task's text followed by the results it depends on.
fn dependency_text(text: &str, deps: &[SubtaskRecord]) -> String {
    let mut out = text.to_owned();
    for dep in deps {
        out.push_str(&format!(
            "\n\n[result of {} from {} · {}]\n{}",
            dep.task_id,
            dep.target_machine,
            dep.runtime.as_str(),
            result_text(dep)
        ));
    }
    out
}

/// Sends every waiting attempt that may run now and updates the others' reasons to wait.
///
/// Attempts in `quiet` that cannot be sent are returned instead of being reported to their parent
/// thread, because their caller still waits for the answer.
pub(crate) fn advance(shared: &EngineShared, quiet: &HashSet<String>) -> HashMap<String, Refusal> {
    let mut refused = HashMap::new();
    if shared.is_stopping() {
        return refused;
    }
    let Some(orch) = shared.current_orchestrator() else {
        return refused;
    };
    let _turn = shared.task_queue.lock().unwrap();
    let mut staged: Vec<Delegation> = match shared.task_store.load(task_store::STAGED) {
        Ok(entries) => entries.into_iter().map(|(_, d)| d).collect(),
        Err(err) => {
            error!(error = %err, "failed to read waiting tasks");
            return refused;
        }
    };
    staged.sort_by_key(|d: &Delegation| d.seq);
    let (limit, places_in_queue) = (active_limit(shared), queue_limit(shared));
    let mut places: HashMap<String, usize> = HashMap::new();
    for mut d in staged {
        let task = d.entry.task_id.clone();
        let current = orch.get_task(&task);
        if !current.is_some_and(|t| t.attempt_id == d.entry.attempt_id && t.state.is_unsent()) {
            forget_staged(shared, &task);
            continue;
        }
        // The parent's key and mode are known only once its thread is open again.
        if !shared.threads.lock().unwrap().contains_key(&d.parent_thread) {
            continue;
        }
        let deps: Vec<SubtaskRecord> =
            d.entry.resolved_deps.iter().filter_map(|id| orch.get_task(id)).collect();
        let names = |list: Vec<&SubtaskRecord>| list.iter().map(|t| t.task_id.clone()).collect::<Vec<_>>();
        let unfinished: Vec<_> = deps
            .iter()
            .filter(|t| t.state != TaskState::Done || !task_integration::lets_start(shared, &d, t))
            .collect();
        if !unfinished.is_empty() {
            let failed: Vec<_> = deps
                .iter()
                .filter(|t| {
                    t.state == TaskState::BlockedFailed || (t.state.is_ended() && t.state != TaskState::Done)
                })
                .collect();
            let (state, blocked_by) = if failed.is_empty() {
                (TaskState::Blocked, names(unfinished))
            } else {
                (TaskState::BlockedFailed, names(failed))
            };
            if let Some(rec) = orch.set_waiting(&task, state, Waiting { blocked_by, ..Default::default() }) {
                emit_task_card_if_tracked(shared, &orch, &rec);
                shared.task_wait_notify.notify_waiters();
            }
            continue;
        }
        if !deps.is_empty() && !d.may_start && task_integration::level(shared, &d.parent_thread) == Level::Each {
            let waiting = Waiting { held: true, ..Default::default() };
            if let Some(rec) = orch.set_waiting(&task, TaskState::Blocked, waiting) {
                emit_task_card_if_tracked(shared, &orch, &rec);
            }
            continue;
        }
        let place = places.entry(d.parent_thread.clone()).or_default();
        if *place > 0 || active_children(&orch, &d.parent_thread) >= limit {
            *place += 1;
            let (state, waiting) = if *place > places_in_queue {
                (TaskState::Blocked, Waiting { queue_full: true, ..Default::default() })
            } else {
                (TaskState::Queued, Waiting { queue: Some((*place, limit)), ..Default::default() })
            };
            if let Some(rec) = orch.set_waiting(&task, state, waiting) {
                emit_task_card_if_tracked(shared, &orch, &rec);
            }
            continue;
        }
        if let Some(mode) = shared.permissions.thread_mode(&d.parent_thread) {
            if mode == PermissionMode::ReadOnly {
                continue;
            }
            d.entry.effective_mode = PermissionMode::strictest(d.entry.effective_mode, mode);
        }
        // The commit is only known now, and another machine may have to get it first.
        let is_away = d.entry.has_stages() && !d.entry.is_local;
        let mut unready = None;
        let mut sends_base = is_away && task_integration::is_sending_base(shared, &d);
        if d.entry.late_base && !sends_base {
            match task_integration::late_base(shared, &d) {
                Ok(base) => d.entry.base = Some(base),
                Err(refusal) => unready = Some(refusal),
            }
        }
        if is_away && unready.is_none() && !sends_base {
            let base = d.entry.base.clone().unwrap_or_default();
            match task_integration::base_is_there(shared, &d, &base) {
                Ok(is_there) => sends_base = !is_there,
                Err(refusal) => unready = Some(refusal),
            }
        }
        if sends_base {
            if let Some(rec) = orch.set_waiting(&task, TaskState::Blocked, Waiting { sends_base, ..Default::default() }) {
                emit_task_card_if_tracked(shared, &orch, &rec);
            }
            continue;
        }
        let mut text = if d.include_results && !deps.is_empty() {
            dependency_text(&d.entry.text, &deps)
        } else {
            d.entry.text.clone()
        };
        text.extend(task_integration::review_note(shared, &d));
        let sent = if let Some(refusal) = unready {
            Err(refusal)
        } else if text.len() > crate::task_mcp::MAX_SPAWN_TEXT_BYTES {
            Err(("too_large", "The task and its dependency results are too large".to_owned()))
        } else if d.entry.not_after_ms.is_some_and(|exp| Utc::now().timestamp_millis() > exp) {
            Err(("expired", "Subtask authorization expired before dispatch".to_owned()))
        } else {
            send(shared, &orch, &d, &text)
        };
        forget_staged(shared, &task);
        match sent {
            Ok(rec) => {
                d.sent_text = Some(text);
                if let Err(err) = shared.task_store.put(task_store::DELEGATION, &task, &d) {
                    error!(task, error = %err, "failed to save a sent task");
                }
                emit_task_card_if_tracked(shared, &orch, &rec);
            }
            Err((code, message)) => {
                warn!(task, code, %message, "subtask was not sent");
                if let Some(rec) = orch.fail_send(&task, code) {
                    emit_task_card_if_tracked(shared, &orch, &rec);
                    if !quiet.contains(&task) {
                        deliver_task_result_to_parent(shared, &rec, code, true);
                    }
                }
                refused.insert(task, (code, message));
            }
        }
        shared.task_wait_notify.notify_waiters();
    }
    refused
}

fn send(
    shared: &EngineShared,
    orch: &Orchestrator,
    d: &Delegation,
    text: &str,
) -> Result<SubtaskRecord, Refusal> {
    if d.entry.is_local {
        send_local(shared, orch, d, text)
    } else {
        send_remote(shared, orch, d, text)
    }
}

/// Creates the child's own worktree. Without one the task must not run, because it would edit the
/// project's shared checkout.
pub(crate) fn create_worktree(
    shared: &EngineShared,
    project: &str,
    child_thread: &str,
    base: Option<&str>,
) -> Result<PathBuf, Refusal> {
    let mut request = json!({
        "op": "workspace_action",
        "action": "create",
        "project": project,
        "thread": child_thread,
    });
    if let Some(base) = base {
        request["base"] = json!(base);
    }
    let created = crate::files::apply_workspace_action(&request, &shared.projects)
        .map_err(|err| ("worktree_failed", format!("Could not create the worktree: {err}")))?;
    created
        .get("path")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
        .ok_or_else(|| ("worktree_failed", "Could not create the worktree".to_owned()))
}

pub(crate) fn use_worktree(shared: &EngineShared, child_thread: &str, path: PathBuf) {
    if let Some(st) = shared.threads.lock().unwrap().get_mut(child_thread) {
        st.cwd = path.clone();
        st.workspace_root = Some(path);
        st.worktree_id = Some(child_thread.to_owned());
    }
}

fn send_local(
    shared: &EngineShared,
    orch: &Orchestrator,
    d: &Delegation,
    text: &str,
) -> Result<SubtaskRecord, Refusal> {
    let e = &d.entry;
    let queue = shared.current_queue_engine().ok_or(("unavailable", "Queue engine unavailable".to_owned()))?;
    let worktree = match e.workspace.as_deref() {
        Some("worktree") => Some(create_worktree(shared, &e.project_id, &e.child_thread, e.base.as_deref())?),
        _ => None,
    };
    let account = shared.current_account_id();
    let device_list = shared.terminal_device_list.lock().unwrap().clone();
    provision_child_thread_for_subtask(
        shared,
        &ChildThreadProvisionInput {
            account: &account,
            list: Some(&device_list),
            task_id: &e.task_id,
            attempt_id: &e.attempt_id,
            parent_thread: &d.parent_thread,
            child_thread: &e.child_thread,
            tnonce: Some(&e.tnonce),
            project: &e.project_id,
            runtime: e.runtime,
            mode: e.effective_mode,
            model: e.model.as_deref(),
            effort: e.effort.as_deref(),
            prompt: text,
            thread_key: Some(e.child_secret),
            key_id: Some("k1"),
            route_override: Some(shared.thread_route(&d.parent_thread)),
        },
    )
    .map_err(|code| (code, "Failed to provision child thread".to_owned()))?;
    if let Some(path) = worktree {
        use_worktree(shared, &e.child_thread, path);
    }
    if let Some(ref schema) = e.returns {
        task_outcome::put_contract(shared, &e.attempt_id, &Contract::new(schema.clone()));
    }
    if let Some(ref handoff) = e.handoff {
        task_carry::put(shared, &e.attempt_id, handoff);
    }
    task_refs::share(shared, &e.child_thread, e.refs.iter().filter_map(|id| Some((id.clone(), shared.stored_ref(id)?))));
    // The child's first message, so an opened child thread shows what it was asked.
    let item = crate::runtimes::new_interaction_id("itm");
    let _ = shared.emit_thread_record(
        &e.child_thread,
        &RecordBody {
            item: item.clone(),
            kind: "user_message".to_owned(),
            run: None,
            ts: Utc::now().timestamp_millis(),
            status: "completed".to_owned(),
            data: json!({ "text": text, "origin": "agent", "from": d.parent_thread, "refs": task_refs::to_json(&e.refs),
                "attachments": e.attachments }),
            native: None,
        },
    );
    let mut payload = json!({
        "text": text,
        "taskId": e.task_id,
        "attemptId": e.attempt_id,
        "runtime": e.runtime.as_str(),
        "depth": d.depth,
        "refs": task_refs::to_json(&e.refs),
    });
    task_attachments::attach(&mut payload, &item, &e.attachments, e.attachments_of.as_deref());
    if let Some(ref model) = e.model {
        payload["model"] = json!(model);
    }
    if let Some(ref effort) = e.effort {
        payload["effort"] = json!(effort);
    }
    // Admitted before the queue can start the turn, so the turn finds the task ready to run.
    let record = orch
        .mark_sent(&e.task_id, TaskState::Accepted, e.effective_mode)
        .ok_or(("closed", "The task ended before it was sent".to_owned()))?;
    if let Err(err) = queue.enqueue(&e.child_thread, &payload, QueueVia::Agent) {
        return Err(("unavailable", format!("Failed to enqueue child task: {err}")));
    }
    Ok(record)
}

fn send_remote(
    shared: &EngineShared,
    orch: &Orchestrator,
    d: &Delegation,
    text: &str,
) -> Result<SubtaskRecord, Refusal> {
    let e = &d.entry;
    let ckpt = shared
        .terminal_device_list
        .lock()
        .unwrap()
        .head()
        .map(|(seq, hash)| Checkpoint { seq, hash: b64u(&hash) });
    if !e.has_peer_inventory {
        // A same-account peer known only to the orchestrator, without published discovery.
        let mut request = spawn_request(shared, d);
        request.prompt = text.to_owned();
        let ckpt = ckpt.unwrap_or_else(|| Checkpoint { seq: 0, hash: String::new() });
        let (_, envelope) = orch
            .seal_remote_spawn(&request, ckpt)
            .map_err(|err| ("policy_rejected", err.to_string()))?;
        if let Ok(raw) = serde_json::to_string(&envelope) {
            shared.send_raw_envelope(raw);
        }
        return orch
            .mark_sent(&e.task_id, TaskState::Accepted, e.effective_mode)
            .ok_or(("closed", "The task ended before it was sent".to_owned()));
    }

    let route = shared.thread_route(&d.parent_thread);
    let mut wire = Map::new();
    wire.insert("op".into(), json!("task_spawn"));
    wire.insert("task".into(), json!(e.task_id));
    wire.insert("attempt".into(), json!(e.attempt_id));
    wire.insert("parentThread".into(), json!(d.parent_thread));
    wire.insert("parentRun".into(), json!(d.parent_run));
    wire.insert("target".into(), json!(e.target));
    wire.insert("project".into(), json!(e.project_id));
    wire.insert("runtime".into(), json!(e.runtime.as_str()));
    wire.insert("mode".into(), json!(permission_mode_wire_str(e.effective_mode)));
    wire.insert("text".into(), json!(text));
    wire.insert("refs".into(), task_refs::to_wire(shared, &e.target, &e.refs));
    wire.insert("attachments".into(), json!(e.attachments));
    wire.insert(
        "childKey".into(),
        json!({
            "thread": e.child_thread,
            "nonce": e.tnonce,
            "key": "k1",
            "secret": b64u(&e.child_secret),
        }),
    );
    wire.insert(
        "notAfter".into(),
        json!(e.not_after_ms.unwrap_or(Utc::now().timestamp_millis() + SPAWN_VALID_MS)),
    );
    wire.insert(
        "orchestrationVersion".into(),
        json!(if e.profile.is_some() { 2 } else { 1 }),
    );
    for (key, value) in [
        ("model", &e.model),
        ("effort", &e.effort),
        ("workspace", &e.workspace),
        ("base", &e.base),
        ("profile", &e.profile),
    ] {
        if let Some(value) = value {
            wire.insert(key.into(), json!(value));
        }
    }
    if let Some(ref schema) = e.returns {
        wire.insert("returns".into(), schema.clone());
    }
    if let Some(ref handoff) = e.handoff {
        wire.insert("handoff".into(), json!(handoff));
    }

    // An older daemon does not know the field.
    let knows_context = shared
        .peer_inventories
        .lock()
        .unwrap()
        .get(&e.target)
        .is_some_and(|peer| peer.inventory["projectContext"] == true);
    if let Some(context) =
        crate::project_context::for_remote_task(shared, &d.parent_thread).filter(|_| knows_context)
    {
        wire.insert("context".into(), json!(context));
    }

    // One command id per attempt: a target that already has the spawn ignores a repeat.
    let cmd_id = format!("cmd_task_spawn_{}", e.attempt_id);
    let record = orch
        .mark_sent(&e.task_id, TaskState::Requested, e.effective_mode)
        .ok_or(("closed", "The task ended before it was sent".to_owned()))?;
    shared.put_remote_spawn(
        cmd_id.clone(),
        PendingRemoteSpawn {
            task: e.task_id.clone(),
            attempt: e.attempt_id.clone(),
            target: e.target.clone(),
            route,
        },
    );
    if let Err(code) = shared.send_peer_command_on(route, &e.target, &cmd_id, &Value::Object(wire), ckpt) {
        shared.take_remote_spawns(|id, _| id == cmd_id);
        return Err((code, "Failed to dispatch remote task".to_owned()));
    }
    Ok(record)
}

/// Describes a task that was started before its delegation was recorded, or by a client.
fn delegation_of(shared: &EngineShared, orch: &Orchestrator, task: &SubtaskRecord) -> Option<Delegation> {
    if let Some(d) = delegation(shared, &task.task_id) {
        return Some(d);
    }
    let meta = orch.task_meta(&task.task_id)?;
    let is_local = task.target_machine == shared.identity.device;
    Some(Delegation {
        entry: PreparedSpawnEntry {
            task_id: task.task_id.clone(),
            attempt_id: task.attempt_id.clone(),
            child_thread: task.child_thread.clone(),
            tnonce: String::new(),
            child_secret: [0; 32],
            client_key: None,
            target: task.target_machine.clone(),
            is_local,
            has_peer_inventory: false,
            same_workspace: false,
            target_trusted_auto_accept: false,
            target_cap: task.mode,
            project_id: meta.project,
            runtime: task.runtime,
            profile: profile_for_runtime(task.runtime).map(str::to_owned),
            effective_mode: task.mode,
            model: task.model.clone(),
            effort: task.effort.clone(),
            text: meta.prompt,
            workspace: None,
            base: None,
            returns: None,
            refs: Vec::new(),
            attachments: Vec::new(),
            attachments_of: None,
            handoff: None,
            integrate: false,
            reviews: None,
            late_base: false,
            names_base: false,
            not_after_ms: None,
            raw_peers: Vec::new(),
            raw_deps: Vec::new(),
            resolved_peers: task.peers.iter().cloned().collect(),
            resolved_deps: task.depends_on.clone(),
        },
        parent_thread: task.root_thread.clone(),
        parent_run: meta.run.unwrap_or_else(|| crate::runtimes::new_interaction_id("run")),
        depth: 1,
        include_results: false,
        seq: 0,
        user_retries: 0,
        sent_text: None,
        failed_starts: 0,
        chain: new_chain(),
        may_start: false,
        base_sent: None,
    })
}

/// Describes the next attempt of `task`. It gets its own child thread, like the first one did.
pub(crate) fn next_attempt(
    shared: &EngineShared,
    orch: &Orchestrator,
    task: &SubtaskRecord,
    change: AttemptChange,
) -> Result<Delegation, Refusal> {
    let mut d = delegation_of(shared, orch, task)
        .ok_or(("unknown_task", "The task's original request is not known".to_owned()))?;
    if d.failed_starts >= FAILED_START_LIMIT {
        return Err(("breaker_open", "The task's runtime failed to start three times in a row".to_owned()));
    }
    if orch.task_meta(&task.task_id).is_some_and(|meta| meta.child_run.is_some()) {
        d.failed_starts = 0;
    }
    let e = &mut d.entry;
    e.attempt_id = next_attempt_id(&task.task_id, &task.attempt_id);
    if let Some(runtime) = change.runtime.filter(|rt| *rt != e.runtime) {
        e.runtime = runtime;
        e.profile = profile_for_runtime(runtime).map(str::to_owned);
        // A model or effort belongs to the runtime it was chosen for.
        e.model = None;
        e.effort = None;
    }
    if let Some(target) = change.target.filter(|t| *t != e.target) {
        if change.project.is_none() {
            return Err(("unknown_project", "A task moved to another machine needs a project there".to_owned()));
        }
        e.is_local = target == shared.identity.device;
        e.target = target;
        // The user let the context go to the first machine only.
        e.handoff = None;
    }
    if change.project.is_some() || change.model.is_some() {
        e.project_id = change.project.unwrap_or_else(|| e.project_id.clone());
        e.model = change.model.or_else(|| e.model.clone());
    }
    e.has_peer_inventory = shared.peer_inventories.lock().unwrap().contains_key(&e.target);
    if let Some(text) = change.text {
        e.text = if e.integrate { task_integration::with_commit_note(&text) } else { text };
    }
    if change.by_user && e.integrate && e.base.is_some() {
        // The user signs for the commit that the card names.
        e.late_base = false;
    }
    if let Some(mode) = change.mode {
        e.effective_mode = mode;
    }
    let nonce = b64u(&crate::crypto::random_bytes::<16>());
    e.child_thread = crate::crypto::thread_id_of(&shared.current_account_id(), &e.target, &nonce)
        .map_err(|_| ("unavailable", "No child thread id".to_owned()))?;
    e.tnonce = nonce;
    e.child_secret = crate::crypto::random_bytes::<32>();
    e.not_after_ms = None;
    d.seq = Utc::now().timestamp_micros();
    d.sent_text = None;
    d.base_sent = None;
    // Whoever runs it again has decided that it may start.
    d.may_start = change.by_user;
    if change.by_user {
        d.user_retries += 1;
    }
    Ok(d)
}
