//! Modular encrypted command & `device_direct` dispatch for the native Rust `bosund` engine.
//!
//! Wires all 50+ client and peer operations across:
//! - Thread lifecycle, runtime switch, fork, deletion, artifacts, and queue editing (`thread_ops`)
//! - Interactive approvals, questions, permission policies, and MCP servers (`approvals`)
//! - Files, projects, workspaces, scratch directories, and timeline references (`files`)
//! - Native PTY terminals and policy updates (`terminal`)
//! - On-demand GitHub PRs, previews, machine preferences, and Codex reset credits (`prs`)
//! - Usage history import and custom HTTP usage sources (`usage_history`)
//! - Multi-machine subtask orchestration (`orchestration`)

use chrono::Utc;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tracing::{debug, info, warn};

use crate::account_store::ForkSeed;
use crate::approvals::{
    build_answer_reply, build_approve_reply, build_mcp_reply, build_permission_reply,
    is_mcp_client_op, is_permission_client_op, parse_answer_command, parse_approve_command,
    ApprovalChoice, PermissionCommandResponse, PermissionResult, NATIVE_RULE_REVOKE_OP,
};
use crate::automation_dispatch::{handle_automation_command, is_automation_op};
use crate::config::{save_config, user_home, TaskPolicyPeer};
use crate::crypto::{
    b64u, base32_encode, build_command, command_digest, from_b64u, genesis_hash, is_device_id,
    is_spawn_digest, random_bytes, result_command_id, thread_id_of, user_message_item_id,
    DeviceRole,
};
use crate::engine::{
    deliver_task_result_to_parent, emit_task_card_if_tracked, end_with_result, gen_id, parse_permission_mode_strict,
    ask_agent, provision_child_thread_for_subtask, spawn_background_runtime_probes, thread_exists,
    ChildThreadKeyMaterial, ChildThreadProvisionInput, EngineSession, EngineShared,
    IncomingTargetTask, ThreadRuntimeState,
};
use crate::files::{
    self, is_candidate_id, is_file_op, is_framed_file_op, StoredRefEntry,
};
use crate::identity_ext::{
    build_thread_grant, commit_thread_key, is_key_id, is_project_id, is_thread_id, DeviceInfo,
    ListCheckpoint,
};
use crate::orchestration::{OrchestrationError, PeerDispatch};
use crate::protocol::{
    Checkpoint, PeerMessage, PermissionMode, QueueVia, RecordBody, RuntimeId, TaskSpawnRequest,
    TaskState,
};
use crate::prs::{
    self, is_pr_or_github_op, CODEX_RESET_CREDIT_DETAILS, MACHINE_DIRECT_SET, RUNTIME_BILLING_SET,
    RUNTIME_UPDATE_CHECKS_SET,
};
use crate::queue::QueueEngine;
use crate::runtimes::gateway::Refusal;
use crate::runtimes::sign_in_command::RUNTIME_SIGN_IN;
use crate::runtimes::discovery::find_runtime_binary;
use crate::service;
use crate::terminal::{
    verify_terminal_cwd, TerminalBinding, TerminalCwdResolution, TerminalCwdResolver,
    TerminalErrorCode, TERMINAL_POLICY_SET,
};
use crate::repeats;
use crate::thread_fork;
use crate::thread_settings::RunSettings;
use crate::thread_ops::{
    build_handoff_preview_accepted_reply, build_handoff_preview_rejected_reply,
    build_runtime_switch_record, build_task_command_accepted_reply,
    build_task_command_rejected_reply, build_thread_delete_accepted_reply,
    build_thread_delete_rejected_reply, build_thread_genesis_record, is_client_task_cancellation,
    model_effort_wire_str, parse_model_effort, mode_cap_for_runtime, permission_mode_wire_str,
    profile_for_runtime, runtime_offers_mode,
    ParsedArtifactDelete, ParsedArtifactReply, ParsedInterrupt, ParsedLimitResume,
    ParsedQueueEdit, ParsedSend, ParsedSessionRestart, ParsedTaskAbandon, ParsedTaskAck,
    ParsedTaskCancel, ParsedTaskIntegrate, ParsedTaskHandoffPreview, ParsedTaskReassign, ParsedTaskReopen,
    ParsedTaskRetry, ParsedThreadCreate, ParsedThreadDelete, ParsedThreadFork, PROJECT_CHAT_ROLE,
    ParsedThreadForkSeedSettle, ParsedThreadRuntimeSwitch, QueueEditAction,
    RuntimeSwitchRecordInput, SendDelivery, ThreadGenesisInput, WorkspaceSelection,
};
use crate::secrets::is_secret_op;
use crate::thread_move;
use crate::upgrade::DirectRouteTarget;
use crate::usage_history::{
    parse_machine_usage_source_action, parse_machine_usage_source_add,
    parse_usage_history_import_command, UsageImportStatus, UsageSourceAction,
};

const PROJECT_REMOVE_MAX_TTL_MS: i64 = 300_000;

fn current_list_ckpt(session: &EngineSession) -> Option<ListCheckpoint> {
    session.list.checkpoint().ok()
}

fn current_proto_ckpt(session: &EngineSession) -> Option<Checkpoint> {
    session.list.checkpoint().ok().map(|c| Checkpoint {
        seq: c.seq,
        hash: c.hash,
    })
}

/// Top-level encrypted command dispatcher invoked after signature/decryption verification.
pub(crate) async fn dispatch_command(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    queue_engine: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let op = body.get("op").and_then(Value::as_str).unwrap_or_default();

    let is_peer_op = matches!(
        op,
        "task_spawn"
            | "task_send"
            | "task_peer_send"
            | "peer_message"
            | "task_ack"
            | "read_ref"
            | "project_threads"
            | "project_context"
            | "project_decision"
            | "project_links"
            | "project_link"
            | "project_recall"
            | "task_commits"
            | "task_base"
            | "task_merged"
            | "command_result"
    ) || (op == "task_cancel" && !is_client_task_cancellation(body));
    if !is_peer_op && sender.role != DeviceRole::Client {
        send_op_rejection(session, shared, sender, cmd_id, op, "not_client");
        return;
    }

    // It has its own answers for a thread that is not here.
    if op == "pr.checkout" {
        return crate::pr_checkout::handle_pr_checkout(session, shared, sender, cmd_id, body).await;
    }

    // A verified inbox grant lets clients read task cards. Decisions use
    // task_decide (task + attempt + request), never a conversation command.
    if !is_peer_op
        && ["thread", "sourceThread"]
            .iter()
            .filter_map(|field| body.get(*field).and_then(Value::as_str))
            .any(|thread| !shared.allows_thread_commands(thread))
    {
        return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
    }

    if let Some(reason) = crate::native_children::refusal(shared, op, body) {
        return session.send_rejected(shared, sender, cmd_id, reason);
    }
    if let Some((reason, to)) = thread_move::refusal(shared, op, body) {
        return thread_move::reject(session, shared, sender, cmd_id, reason, to);
    }
    if let Some(reason) = crate::native_import::refusal(shared, op, body) {
        return send_op_rejection(session, shared, sender, cmd_id, op, reason);
    }
    if crate::worktree_cleanup::starts_work(op)
        && body["thread"].as_str().is_some_and(|thread| shared.worktree_is_gone(thread))
    {
        shared.settle_missing_worktree(body["thread"].as_str().unwrap_or_default());
        return session.send_rejected(shared, sender, cmd_id, "closed");
    }
    match op {
        // --- Thread & Interactive Ops ---
        "thread_create" => handle_thread_create(session, shared, sender, cmd_id, body).await,
        "thread_move" => {
            thread_move::handle_thread_move(session, shared, queue_engine, sender, cmd_id, body).await
        }
        "send" => handle_send(session, shared, queue_engine, sender, cmd_id, body).await,
        "queue_edit" => {
            handle_queue_edit(session, shared, queue_engine, sender, cmd_id, body).await
        }
        "approve" => handle_approve(session, shared, sender, cmd_id, body).await,
        "answer" => handle_answer(session, shared, sender, cmd_id, body),
        "interrupt" => handle_interrupt(session, shared, sender, cmd_id, body).await,
        "project_context_set" => crate::project_context::handle_set(session, shared, sender, cmd_id, body),
        "project_context_edit" => crate::project_context::handle_edit(session, shared, sender, cmd_id, body),
        "thread_brief_set" => crate::thread_brief::handle_set(session, shared, sender, cmd_id, body),
        "project_ticket_set" | "project_ticket_close" => {
            crate::project_tickets::handle(session, shared, sender, cmd_id, body)
        }
        "thread_link" => crate::thread_links::handle_link(session, shared, sender, cmd_id, body),
        "thread_settings" => handle_thread_settings(session, shared, sender, cmd_id, body).await,
        "thread_runtime_switch" => {
            handle_thread_runtime_switch(session, shared, sender, cmd_id, body).await
        }
        "thread_fork" => handle_thread_fork(session, shared, sender, cmd_id, body).await,
        "thread_continue_import" => {
            crate::native_import::handle_continue(session, shared, sender, cmd_id, body).await
        }
        "thread_fork_seed_settle" => {
            handle_thread_fork_seed_settle(session, shared, sender, cmd_id, body).await
        }
        "thread_delete" => {
            handle_thread_delete(session, shared, queue_engine, sender, cmd_id, body).await
        }
        op if is_secret_op(op) => match shared.apply_secret_command(body, &sender.device).await {
            Ok(()) => {
                let mut extra = Map::new();
                extra.insert("item".into(), body["item"].clone());
                session.send_accepted(shared, sender, cmd_id, "applied", extra);
            }
            Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
        },
        "thread_recall_grant" => match shared.grant_recall(body, &sender.device) {
            Ok(()) => {
                let mut extra = Map::new();
                extra.insert("thread".into(), body["thread"].clone());
                session.send_accepted(shared, sender, cmd_id, "applied", extra);
            }
            Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
        },
        "session_restart" => handle_session_restart(session, shared, sender, cmd_id, body).await,
        "limit_resume" => {
            handle_limit_resume(session, shared, sender, cmd_id, body).await
        }
        "artifact_reply" => {
            handle_artifact_reply(session, shared, queue_engine, sender, cmd_id, body).await
        }
        "artifact_delete" => handle_artifact_delete(session, shared, sender, cmd_id, body),

        // --- Files, Projects, Workspaces & Scratch Ops ---
        "project_folders" => handle_project_folders(session, shared, sender, cmd_id, body),
        "project_folder_add" => {
            handle_project_folder_add(session, shared, sender, cmd_id, body).await
        }
        "project_clone" => {
            crate::project_clone::handle_project_clone(session, shared, sender, cmd_id, body)
        }
        "project_add" => handle_project_add(session, shared, sender, cmd_id, body).await,
        "project_remove" => handle_project_remove(session, shared, sender, cmd_id, body).await,
        "project_workspaces" => handle_project_workspaces(session, shared, sender, cmd_id, body),
        "workspace_action" => {
            handle_workspace_action(session, shared, sender, cmd_id, body).await
        }
        "workspace_cleanup_settings" => {
            handle_workspace_cleanup_settings(session, shared, sender, cmd_id, body).await
        }
        "scratch_list" => handle_scratch_list(session, shared, sender, cmd_id),
        "scratch_remove" => handle_scratch_remove(session, shared, sender, cmd_id, body),
        op if is_file_op(op) => handle_file_command(session, shared, sender, cmd_id, body),
        "read_ref" => handle_read_ref(session, shared, sender, cmd_id, body),
        "project_threads" | "project_context" | "project_decision" => {
            match crate::project_context::answer_machine(shared, sender, body) {
                Ok(extra) => session.send_accepted(shared, sender, cmd_id, "applied", extra),
                Err(code) => session.send_rejected(shared, sender, cmd_id, code),
            }
        }
        "project_links" | "project_link" => match crate::thread_links::answer_machine(shared, sender, body) {
            Ok(extra) => session.send_accepted(shared, sender, cmd_id, "applied", extra),
            Err(code) => session.send_rejected(shared, sender, cmd_id, code),
        },
        "project_recall" => match shared.answer_recall(sender, body).await {
            Ok(extra) => session.send_accepted(shared, sender, cmd_id, "applied", extra),
            Err(code) => session.send_rejected(shared, sender, cmd_id, code),
        },
        "task_commits" | "task_base" | "task_merged" => {
            match crate::task_integration::answer_machine(shared, sender, body).await {
                Ok(extra) => session.send_accepted(shared, sender, cmd_id, "applied", extra),
                Err(code) => session.send_rejected(shared, sender, cmd_id, code),
            }
        }
        "capture_ref" => handle_capture_ref(session, shared, sender, cmd_id, body),

        // --- Permissions & MCP Ops ---
        op if is_permission_client_op(op) || op == NATIVE_RULE_REVOKE_OP => {
            handle_permission_command(session, shared, sender, cmd_id, body).await
        }
        op if is_mcp_client_op(op) => {
            handle_mcp_command(session, shared, sender, cmd_id, op, body).await
        }

        // --- Terminal Policy Op ---
        TERMINAL_POLICY_SET => {
            handle_terminal_policy_set(session, shared, sender, cmd_id, body).await
        }

        // --- PRs, GitHub, Preferences & Reset Credits Ops ---
        op if is_pr_or_github_op(op) => {
            handle_pr_or_github_command(session, shared, sender, cmd_id, op, body).await
        }
        RUNTIME_BILLING_SET => {
            handle_runtime_billing_set(session, shared, sender, cmd_id, body).await
        }
        RUNTIME_SIGN_IN => match crate::runtimes::sign_in_command::apply(shared, body).await {
            Ok(extra) => {
                let _ = session.publish_discovery(shared, true).await;
                session.send_accepted(shared, sender, cmd_id, "applied", extra);
            }
            Err(Refusal { reason, detail: None }) => session.send_rejected(shared, sender, cmd_id, reason),
            Err(Refusal { reason, detail: Some(detail) }) => {
                let body = json!({ "outcome": "rejected", "reason": reason, "detail": detail });
                session.send_command_result(shared, sender, cmd_id, body.as_object().cloned().unwrap_or_default());
            }
        },
        RUNTIME_UPDATE_CHECKS_SET => {
            handle_runtime_update_checks_set(session, shared, sender, cmd_id, body).await
        }
        MACHINE_DIRECT_SET => {
            handle_machine_direct_set(session, shared, sender, cmd_id, body).await
        }
        "development_ports_set" => match crate::ports::handle_set(shared, body) {
            Ok(()) => {
                let _ = session.publish_discovery(shared, false).await;
                shared.discovery_notify.notify_one();
                session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
            }
            Err(code) => session.send_rejected(shared, sender, cmd_id, code),
        },
        CODEX_RESET_CREDIT_DETAILS => {
            handle_codex_reset_credit_details(session, shared, sender, cmd_id, body).await
        }

        // --- Usage & Sources Ops ---
        "usage_history_import" => {
            handle_usage_history_import(session, shared, sender, cmd_id, body).await
        }
        "machine_usage_source_add" => {
            handle_machine_usage_source_add(session, shared, sender, cmd_id, body).await
        }
        "machine_usage_source_refresh" | "machine_usage_source_remove" => {
            handle_machine_usage_source_action(session, shared, sender, cmd_id, body).await
        }

        // --- Machine Settings & Runtime Refresh Ops ---
        "quota_refresh" | "runtime_refresh" => {
            handle_quota_or_runtime_refresh(session, shared, sender, cmd_id, op).await
        }
        "machine_status_get" => {
            handle_machine_status_get(session, shared, sender, cmd_id, body).await
        }
        "machine_rename" => handle_machine_rename(session, shared, sender, cmd_id, body).await,
        "machine_runtime_set" => {
            handle_machine_runtime_set(session, shared, sender, cmd_id, body).await
        }
        "machine_usage_consent_set" => {
            handle_machine_usage_consent_set(session, shared, sender, cmd_id, body).await
        }
        "machine_task_policy_set" => {
            handle_machine_task_policy_set(session, shared, sender, cmd_id, body).await
        }

        // --- Subtask Orchestration Ops ---
        "task_spawn" => handle_task_spawn(session, shared, queue_engine, sender, cmd_id, body),
        "task_decide" => {
            handle_task_decide(session, shared, queue_engine, sender, cmd_id, body).await
        }
        "policy_set" => handle_policy_set(session, shared, sender, cmd_id, body).await,
        "command_result" => handle_inbound_command_result(session, shared, sender, cmd_id, body),
        "task_send" => handle_task_send(session, shared, queue_engine, sender, cmd_id, body).await,
        "task_peer_send" | "peer_message" => {
            handle_task_peer_send(session, shared, queue_engine, sender, cmd_id, body)
        }
        "task_cancel" => handle_task_cancel(session, shared, sender, cmd_id, body).await,
        "task_reopen" => handle_task_reopen(session, shared, sender, cmd_id, body),
        "task_integrate" => handle_task_integrate(session, shared, sender, cmd_id, body).await,
        "task_stages_set" => handle_task_stages_set(session, shared, sender, cmd_id, body),
        "task_retry" => handle_task_retry(session, shared, sender, cmd_id, body).await,
        "task_handoff_preview" => {
            handle_task_handoff_preview(session, shared, sender, cmd_id, body).await
        }
        "task_reassign" => handle_task_reassign(session, shared, sender, cmd_id, body).await,
        "task_abandon" => handle_task_abandon(session, shared, sender, cmd_id, body).await,
        "task_ack" => handle_task_ack(session, shared, sender, cmd_id, body),

        // --- Automation, Plan Lifecycle, Delivery Watch & Browser Share Ops ---
        op if is_automation_op(op) => {
            handle_automation_command(session, shared, sender, cmd_id, op, body).await
        }

        _ => {
            session.send_rejected(shared, sender, cmd_id, "unsupported_op");
        }
    }
}

/// Rejects a command before its handler ran, in the reply form of its operation.
pub(crate) fn send_op_rejection(
    session: &EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    op: &str,
    reason: &str,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_list_ckpt(session);
    match op {
        "thread_delete" => {
            if let Ok(val) = build_thread_delete_rejected_reply(cmd_id, reason, now_ms, ckpt.as_ref()) {
                session.send_command_result_value(shared, sender, cmd_id, &val);
                return;
            }
        }
        "task_cancel" | "task_reopen" | "task_integrate" | "task_retry" | "task_reassign" | "task_abandon" => {
            if let Ok(val) = build_task_command_rejected_reply(
                cmd_id,
                reason,
                op == "task_retry",
                now_ms,
                ckpt.as_ref(),
            ) {
                session.send_command_result_value(shared, sender, cmd_id, &val);
                return;
            }
        }
        "task_handoff_preview" => {
            if let Ok(val) =
                build_handoff_preview_rejected_reply(cmd_id, reason, now_ms, ckpt.as_ref())
            {
                session.send_command_result_value(shared, sender, cmd_id, &val);
                return;
            }
        }
        _ => {}
    }
    session.send_rejected(shared, sender, cmd_id, reason);
}

// ---------------------------------------------------------------------------
// Inbound `device_direct` (Terminal PTY + Cross-Transport Bridge)
// ---------------------------------------------------------------------------

struct EngineTerminalCwdResolver {
    shared: Arc<EngineShared>,
}

impl TerminalCwdResolver for EngineTerminalCwdResolver {
    fn resolve(&self, binding: &TerminalBinding, _verify_header: bool) -> TerminalCwdResolution {
        let thread = self.shared.original_thread(&binding.thread);
        if !self.shared.allows_thread_commands(&thread) {
            return TerminalCwdResolution::Error(TerminalErrorCode::UnknownProject);
        }
        let candidate = {
            let threads = self.shared.threads.lock().unwrap();
            threads.get(&thread).and_then(|st| {
                if st.project_id.as_deref() == Some(binding.project.as_str()) {
                    Some(st.workspace_root.clone().unwrap_or_else(|| st.cwd.clone()))
                } else {
                    None
                }
            })
        }
        .or_else(|| {
            self.shared
                .projects
                .resolve(&binding.project)
                .map(|p| PathBuf::from(p.path))
        });

        let Some(path) = candidate else {
            return TerminalCwdResolution::Error(TerminalErrorCode::UnknownProject);
        };
        let allowed = vec![path.clone(), self.shared.paths.home.join("worktrees")];
        match verify_terminal_cwd(&path, &allowed) {
            Ok(dir) => TerminalCwdResolution::Ready(dir),
            Err(code) => TerminalCwdResolution::Error(code),
        }
    }
}

pub(crate) async fn handle_device_direct_message(
    session: &EngineSession,
    shared: &Arc<EngineShared>,
    msg: &Value,
    route: crate::ports::Route,
) {
    let raw = match serde_json::to_string(msg) {
        Ok(s) => s,
        Err(_) => return,
    };
    let to_device = msg
        .get("cmd")
        .and_then(|c| c.get("to"))
        .and_then(Value::as_str);

    // If addressed to a different device, forward across the local <-> remote bridge.
    if to_device.is_some_and(|t| t != shared.identity.device) {
        let source = match route {
            crate::ports::Route::LocalRelay => DirectRouteTarget::Local,
            crate::ports::Route::Relay | crate::ports::Route::Private => DirectRouteTarget::Remote,
            crate::ports::Route::Door => return,
        };
        let _ = shared.direct_bridge.forward_inbound_direct(&raw, source);
        return;
    }

    // Keep TerminalManager's DeviceList view synced with the latest verified list.
    shared.sync_terminal_device_list(&session.list);
    if crate::ports::receive(shared, msg, route) {
        return;
    }
    let resolver = EngineTerminalCwdResolver {
        shared: Arc::clone(shared),
    };
    if let Err(err) = shared.terminals.handle_direct_frame(msg, &resolver).await {
        debug!(error = %err, "ignored or rejected inbound device_direct terminal frame");
    }
}

// ---------------------------------------------------------------------------
// Thread & Interactive Ops
// ---------------------------------------------------------------------------

async fn handle_thread_create(
    session: &EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let mut parsed = match ParsedThreadCreate::parse(body) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    if !admit_thread_create(session, shared, sender, cmd_id, &parsed) {
        return;
    }
    if shared.cannot_run(parsed.runtime).await {
        return session.send_rejected(shared, sender, cmd_id, "runtime_unavailable");
    }
    match RunSettings::default().patched(body, parsed.runtime, &shared.models_of(parsed.runtime)) {
        Ok(settings) => (parsed.model, parsed.effort) = (settings.model, settings.effort),
        Err(reason) => return session.send_rejected(shared, sender, cmd_id, reason),
    }
    if parsed.continues.as_ref().is_some_and(|c| c.package.is_some()) {
        thread_move::create_from_package(session, shared, sender, cmd_id, parsed);
    } else {
        finish_thread_create(session, shared, sender, cmd_id, parsed, None).await;
    }
}

/// Checks a creation before it changes anything. Answers and returns `false` when it can't go on
/// or when the thread exists already.
pub(crate) fn admit_thread_create(
    session: &EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    parsed: &ParsedThreadCreate,
) -> bool {
    let reject = |reason: &str| {
        session.send_rejected(shared, sender, cmd_id, reason);
        false
    };
    match thread_id_of(&session.account, &shared.identity.device, &parsed.nonce) {
        Ok(expected) if expected == parsed.thread => {}
        _ => return reject("bad_thread_id"),
    }

    let disabled = {
        let cfg = shared.config.lock().unwrap();
        cfg.runtimes_off()
            .iter()
            .any(|d| d == parsed.runtime.as_str())
    };
    if disabled {
        return reject("runtime_unavailable");
    }

    // Enforce profile validity when specified.
    if let Some(ref prof) = parsed.profile {
        match profile_for_runtime(parsed.runtime) {
            None => return reject("invalid"),
            Some(expected) if prof != expected => return reject("unsupported_setting"),
            Some(_) => {}
        }
    }

    // Idempotent retry check before creating any worktrees or scratch directories.
    {
        let existing = shared.threads.lock().unwrap();
        if let Some(st) = existing.get(&parsed.thread) {
            if st.runtime == parsed.runtime
                && st.project_id == parsed.project
                && st.mode == parsed.mode
                && st.is_project_chat() == parsed.project_chat
                && st.last_header.as_ref().and_then(|h| h.data["continues"].as_str())
                    == parsed.continues.as_ref().map(|c| c.thread.as_str())
                && crate::project_context::home_of(st) == parsed.home.as_deref()
            {
                let mut extra = Map::new();
                extra.insert("item".into(), json!("itm_thread"));
                extra.insert("thread".into(), json!(parsed.thread));
                session.send_accepted(shared, sender, cmd_id, "applied", extra);
                return false;
            }
            return reject("thread_exists");
        }
    }
    if parsed.continues.is_some() {
        if !matches!(shared.events.get_thread(&parsed.thread), Ok(None)) {
            return reject("unavailable");
        }
        if parsed.expired() {
            return reject("expired");
        }
    }
    true
}

/// Creates an admitted thread and answers. A thread that takes over another one leaves nothing
/// behind when this fails.
pub(crate) async fn finish_thread_create(
    session: &EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    parsed: ParsedThreadCreate,
    carried: Option<thread_move::Carried>,
) {
    let continues = parsed.continues.is_some();
    if carried.is_none() {
        if let Err(reason) = thread_move::note_history(shared, &sender.device, &parsed) {
            return session.send_rejected(shared, sender, cmd_id, reason);
        }
    }
    let thread = parsed.thread.clone();
    // Restoring the workspace can take longer than the person's device waits.
    let created =
        if parsed.expired() { Err("expired") } else { create_thread(session, shared, parsed, carried) };
    match created {
        Ok(()) => {
            if continues {
                thread_move::start_queue(shared, &thread).await;
            }
            let mut extra = Map::new();
            extra.insert("item".into(), json!("itm_thread"));
            extra.insert("thread".into(), json!(thread));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(reason) => {
            if continues {
                thread_move::undo_arrival(shared, &thread).await;
            }
            session.send_rejected(shared, sender, cmd_id, reason);
        }
    }
}

fn create_thread(
    session: &EngineSession,
    shared: &EngineShared,
    parsed: ParsedThreadCreate,
    carried: Option<thread_move::Carried>,
) -> Result<(), &'static str> {
    enum CreatedWorkspaceMeta {
        None,
        OwnedWorktree {
            branch: String,
            base_commit: String,
        },
        AttachedWorktree {
            workspace: String,
            source: String,
            owner: Option<String>,
            branch: Option<String>,
        },
    }

    let restored = carried.and_then(|c| c.snapshot.map(|snapshot| (snapshot, c.dest)));
    // Until the thread is known, nothing else shows that it needs the worktree.
    let _attaching = match &parsed.workspace {
        WorkspaceSelection::Attach { worktree } => Some(shared.attach_worktree(worktree)?),
        _ => None,
    };
    let (project_id, project_name, cwd, workspace_root, worktree_id, ws_meta) =
        match &parsed.project {
            None => {
                let scratch = shared.paths.home.join("scratch").join(&parsed.thread);
                if service::create_private_dir(&scratch).is_err() {
                    return Err("unavailable");
                }
                (
                    None,
                    None,
                    scratch,
                    None,
                    None,
                    CreatedWorkspaceMeta::None,
                )
            }
            Some(pid) => {
                let Some(proj) = shared.projects.resolve(pid) else {
                    return Err("unknown_project");
                };
                let proj_path = PathBuf::from(&proj.path);
                let proj_name = Some(proj.name.clone());
                match &parsed.workspace {
                    WorkspaceSelection::Worktree { .. } if restored.is_some() => {
                        let (snapshot, path) = restored.clone().ok_or("invalid")?;
                        shared.refresh_worktrees_bytes_async();
                        (
                            Some(proj.id),
                            proj_name,
                            path.clone(),
                            Some(path),
                            Some(parsed.thread.clone()),
                            CreatedWorkspaceMeta::OwnedWorktree {
                                branch: format!("bosun/{}", parsed.thread),
                                base_commit: snapshot.head.unwrap_or_default(),
                            },
                        )
                    }
                    WorkspaceSelection::Shared => (
                        Some(proj.id),
                        proj_name,
                        proj_path,
                        None,
                        None,
                        CreatedWorkspaceMeta::None,
                    ),
                    WorkspaceSelection::Worktree { base } => {
                        let mut req = json!({
                            "op": "workspace_action",
                            "action": "create",
                            "project": proj.id,
                            "thread": parsed.thread,
                        });
                        if let Some(b) = base {
                            req["base"] = json!(b);
                        }
                        match files::apply_workspace_action(&req, &shared.projects) {
                            Ok(res) => {
                                let ws_id = res
                                    .get("worktree")
                                    .and_then(Value::as_str)
                                    .unwrap_or(&parsed.thread)
                                    .to_owned();
                                let wt_path = res
                                    .get("path")
                                    .and_then(Value::as_str)
                                    .map(PathBuf::from)
                                    .unwrap_or_else(|| {
                                        shared.paths.home.join("worktrees").join(&ws_id)
                                    });
                                let branch = format!("bosun/{ws_id}");
                                let base_commit = res
                                    .get("baseCommit")
                                    .and_then(Value::as_str)
                                    .map(str::to_owned)
                                    .or_else(|| files::probe_git_branch_and_head(&wt_path).1)
                                    .unwrap_or_default();
                                shared.refresh_worktrees_bytes_async();
                                (
                                    Some(proj.id),
                                    proj_name,
                                    wt_path.clone(),
                                    Some(wt_path),
                                    Some(ws_id),
                                    CreatedWorkspaceMeta::OwnedWorktree {
                                        branch,
                                        base_commit,
                                    },
                                )
                            }
                            Err(code) => return Err(code),
                        }
                    }
                    WorkspaceSelection::Attach { worktree } => {
                        let req = json!({
                            "op": "workspace_action",
                            "action": "attach",
                            "project": proj.id,
                            "worktree": worktree,
                        });
                        match files::apply_workspace_action(&req, &shared.projects) {
                            Ok(res) => {
                                let managed_path =
                                    shared.paths.home.join("worktrees").join(worktree);
                                let eff_cwd = res
                                    .get("path")
                                    .and_then(Value::as_str)
                                    .map(PathBuf::from)
                                    .filter(|p| p.is_dir())
                                    .unwrap_or_else(|| {
                                        if managed_path.is_dir() {
                                            managed_path.clone()
                                        } else {
                                            proj_path
                                        }
                                    });
                                let source = res
                                    .get("source")
                                    .and_then(Value::as_str)
                                    .unwrap_or(if worktree.starts_with("wtl_") {
                                        "linked"
                                    } else {
                                        "managed"
                                    })
                                    .to_owned();
                                let branch = res
                                    .get("branch")
                                    .and_then(Value::as_str)
                                    .map(str::to_owned);
                                let owner = (source == "managed").then(|| worktree.clone());
                                (
                                    Some(proj.id),
                                    proj_name,
                                    eff_cwd.clone(),
                                    Some(eff_cwd),
                                    Some(worktree.clone()),
                                    CreatedWorkspaceMeta::AttachedWorktree {
                                        workspace: worktree.clone(),
                                        source,
                                        owner,
                                        branch,
                                    },
                                )
                            }
                            Err(code) => return Err(code),
                        }
                    }
                }
            }
        };

    // Generate thread key k1, commit, and grant to active clients + self + account escrow.
    let k1 = random_bytes::<32>();
    let committed = match commit_thread_key(
        &session.account,
        &parsed.thread,
        &parsed.nonce,
        "k1",
        k1,
        0,
        &shared.identity,
    ) {
        Ok(c) => c,
        Err(_) => return Err("invalid"),
    };
    let grants = match build_thread_grant(&committed, &session.list, &shared.identity) {
        Ok(g) => g,
        Err(e) => return Err(e.code()),
    };
    session.send_thread_grants(shared, &grants);

    let effective_mode = shared
        .permissions
        .set_thread_mode(&parsed.thread, parsed.mode);
    let now = Utc::now().timestamp_millis();
    let project_data = match &project_id {
        Some(pid) => {
            let mut obj = Map::new();
            obj.insert("id".into(), json!(pid));
            if let Some(ref name) = project_name {
                obj.insert("name".into(), json!(name));
            }
            obj.insert("path".into(), json!(cwd.to_string_lossy()));
            Value::Object(obj)
        }
        None => Value::Null,
    };
    let header_branch = match &ws_meta {
        CreatedWorkspaceMeta::OwnedWorktree { branch, .. } => Some(branch.clone()),
        CreatedWorkspaceMeta::AttachedWorktree { branch, .. } => branch
            .as_deref()
            .map(|b| b.strip_prefix("refs/heads/").unwrap_or(b).to_owned()),
        CreatedWorkspaceMeta::None => project_id
            .as_ref()
            .and_then(|_| files::probe_git_branch_and_head(&cwd).0),
    };
    let mut data = Map::new();
    data.insert("project".into(), project_data);
    if let Some(ref br) = header_branch {
        data.insert("branch".into(), json!(br));
    }
    data.insert("runtime".into(), json!(parsed.runtime.as_str()));
    data.insert("runtimeEpoch".into(), json!(0u64));
    data.insert("mode".into(), json!(permission_mode_wire_str(effective_mode)));
    if let Some(ref t) = parsed.title {
        data.insert("title".into(), json!(t));
    }
    if parsed.project_chat {
        data.insert("role".into(), json!(PROJECT_CHAT_ROLE));
    }
    if let Some(ref continues) = parsed.continues {
        data.insert("continues".into(), json!(continues.thread));
    }
    if let Some(ref home) = parsed.home {
        data.insert("home".into(), json!(home));
    }
    if let Some(ref ticket) = parsed.ticket {
        data.insert("ticket".into(), json!(ticket));
    }
    if let Some(ref m) = parsed.model {
        data.insert("model".into(), json!(m));
    }
    data.insert(
        "effort".into(),
        parsed
            .effort
            .map_or(Value::Null, |e| json!(model_effort_wire_str(e))),
    );
    if let Some(f) = parsed.fast {
        data.insert("fast".into(), json!(f));
    }
    if let Some(ref prof) = parsed.profile {
        data.insert("profile".into(), json!({ "id": prof, "runtimeEpoch": 0 }));
    }
    data.insert("createdAt".into(), json!(now));
    data.insert("writer".into(), json!(shared.identity.device));
    data.insert("machine".into(), json!(shared.identity.device));

    let genesis = RecordBody {
        item: "itm_thread".to_owned(),
        kind: "thread".to_owned(),
        run: None,
        ts: now,
        status: "completed".to_owned(),
        data: Value::Object(data),
        native: None,
    };

    // Register thread runtime state before emitting genesis record.
    {
        let mut threads = shared.threads.lock().unwrap();
        threads.insert(
            parsed.thread.clone(),
            ThreadRuntimeState {
                project_id: project_id.clone(),
                cwd: cwd.clone(),
                workspace_root,
                worktree_id,
                runtime: parsed.runtime,
                mode: effective_mode,
                model: parsed.model.clone(),
                effort: parsed.effort.map(|e| model_effort_wire_str(e).to_owned()),
                fast: parsed.fast,
                profile: parsed.profile.clone(),
                task_id: None,
                parent_thread: None,
                nonce: Some(parsed.nonce.clone()),
                runtime_epoch: 0,
                last_header: Some(genesis.clone()),
                active_run: None,
                key_id: "k1".to_owned(),
                thread_key: k1,
                epoch: 0,
                seq: 0,
                last_hash: genesis_hash(),
                frame_counter: 0,
                has_workspace_record: false,
                hydrated_clean_at: None,
                route: session.route,
            },
        );
    }

    if let Err(err) = shared.emit_thread_record(&parsed.thread, &genesis) {
        warn!(thread = %parsed.thread, error = %err, "failed to emit genesis record");
        shared.threads.lock().unwrap().remove(&parsed.thread);
        return Err("unavailable");
    }
    if let Some(ref context) = parsed.context {
        crate::project_context::save_snapshot(shared, &parsed.thread, context);
    }
    if let Some(ref brief) = parsed.brief {
        crate::thread_brief::save_first(shared, &parsed.thread, brief);
    }
    crate::project_tickets::save_moved(shared, &parsed.thread, &parsed.tickets);
    if !parsed.links.is_empty() {
        if let Err(reason) = crate::thread_links::save(shared, &parsed.thread, &parsed.links) {
            warn!(thread = %parsed.thread, reason, "failed to link a new thread");
        }
    }

    match ws_meta {
        CreatedWorkspaceMeta::OwnedWorktree {
            branch,
            base_commit,
        } if !base_commit.is_empty() => {
            let work = thread_move::workspace_work(&cwd, &parsed.thread);
            let mut ws_rec = RecordBody {
                item: "itm_workspace".to_owned(),
                kind: "workspace".to_owned(),
                run: None,
                ts: now,
                status: "completed".to_owned(),
                data: json!({
                    "id": parsed.thread,
                    "owner": shared.identity.device,
                    "branch": branch,
                    "baseCommit": base_commit,
                    "pinned": false,
                    "state": "active",
                    "cleanAt": Value::Null,
                }),
                native: None,
            };
            if let Some((dirty, unpushed)) = work {
                ws_rec.data["dirty"] = json!(dirty);
                ws_rec.data["unpushed"] = json!(unpushed);
            }
            if let Err(err) = shared.emit_thread_record(&parsed.thread, &ws_rec) {
                warn!(thread = %parsed.thread, error = %err, "failed to emit workspace record");
            }
        }
        CreatedWorkspaceMeta::AttachedWorktree {
            workspace,
            source,
            owner,
            branch,
        } => {
            let mut att_data = Map::new();
            att_data.insert("workspace".into(), json!(workspace));
            att_data.insert("source".into(), json!(source));
            if let Some(owner_id) = owner {
                att_data.insert("owner".into(), json!(owner_id));
            }
            att_data.insert(
                "branch".into(),
                branch.map_or(Value::Null, Value::String),
            );
            att_data.insert("state".into(), json!("attached"));
            let att_rec = RecordBody {
                item: "itm_workspace_attachment".to_owned(),
                kind: "workspace_attachment".to_owned(),
                run: None,
                ts: now,
                status: "completed".to_owned(),
                data: Value::Object(att_data),
                native: None,
            };
            if let Err(err) = shared.emit_thread_record(&parsed.thread, &att_rec) {
                warn!(thread = %parsed.thread, error = %err, "failed to emit workspace_attachment record");
            }
        }
        _ => {}
    }

    Ok(())
}

async fn handle_send(
    session: &mut EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    // Normalize omitted delivery to `"new"` if a caller didn't pass it, while keeping
    // strict validation via `ParsedSend::parse_at`.
    let normalized;
    let body_ref = if body.is_object() && body.get("delivery").is_none() {
        let mut obj = body.as_object().cloned().unwrap();
        obj.insert("delivery".into(), json!("new"));
        normalized = Value::Object(obj);
        &normalized
    } else {
        body
    };

    let parsed = match ParsedSend::parse_at(body_ref, now_ms) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    if !is_thread_id(&parsed.thread) {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }

    let thread_info = {
        let threads = shared.threads.lock().unwrap();
        threads.get(&parsed.thread).cloned()
    };
    let Some(thread_info) = thread_info else {
        let reason = match shared.events.get_thread(&parsed.thread) {
            Ok(None) => "unknown_thread",
            _ => "unavailable",
        };
        return session.send_rejected(shared, sender, cmd_id, reason);
    };
    let runtime = thread_info.runtime;

    let disabled = {
        let cfg = shared.config.lock().unwrap();
        cfg.runtimes_off()
            .iter()
            .any(|d| d == runtime.as_str())
    };
    if disabled {
        return session.send_rejected(shared, sender, cmd_id, "runtime_unavailable");
    }

    let Ok(item_id) = user_message_item_id(&sender.device, &shared.identity.device, cmd_id) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };

    let thread = &parsed.thread;
    let _guard = queue_engine.lock_mutation(thread).await;
    if parsed.not_after.is_some_and(|n| n <= Utc::now().timestamp_millis()) {
        return session.send_rejected(shared, sender, cmd_id, "expired");
    }
    let answers = match body.get("answers").filter(|answers| !answers.is_null()) {
        None => Value::Null,
        Some(answers) => match crate::question_replies::admit(shared, thread, answers) {
            Ok(answers) => answers,
            Err(reason) => return session.send_rejected(shared, sender, cmd_id, reason),
        },
    };
    if let Some(context) = body.get("context") {
        crate::project_context::take_from_client(shared, thread, context);
    }
    let limited = shared.limits.is_waiting(thread);
    if limited && parsed.delivery == SendDelivery::Steer {
        return session.send_rejected(shared, sender, cmd_id, "limited");
    }
    let queued = parsed.delivery == SendDelivery::Queue || must_wait(shared, queue_engine, thread);
    let mut payload = json!({
        "text": parsed.text, "item": item_id, "from": sender.device,
        "delivery": parsed.delivery.as_str(), "runtime": runtime.as_str(),
        "model": body.get("model").and_then(Value::as_str),
        "attachments": parsed.attachments, "refs": parsed.refs, "notAfter": parsed.not_after,
        "signedQueue": queued || parsed.delivery == SendDelivery::Steer,
    });
    if !answers.is_null() {
        payload["answers"] = answers;
    }
    let mut extra = Map::new();
    extra.insert("item".into(), json!(item_id));
    extra.insert("thread".into(), json!(thread));
    if parsed.delivery == SendDelivery::Steer {
        let run = parsed.expected_run.as_deref().unwrap_or_default();
        match steer_message(shared, queue_engine, thread, &payload, run, None).await {
            Ok(()) => {
                extra.insert("run".into(), json!(run));
                return session.send_accepted(shared, sender, cmd_id, "applied", extra);
            }
            Err(reason) => return reject_queue(session, shared, sender, cmd_id, reason, extra),
        }
    }

    if !queued {
        let run = gen_id("run");
        extra.insert("run".into(), json!(run));
        payload["run"] = json!(run);
    }
    match enqueue_message(shared, queue_engine, thread, &payload, &item_id, queued) {
        Ok(()) => session.send_accepted(shared, sender, cmd_id, if queued { "queued" } else { "dispatched" }, extra),
        Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
    }
}

/// Whether a new message of a person waits in the queue. Ask under the queue's lock.
fn must_wait(shared: &EngineShared, queue: &QueueEngine, thread: &str) -> bool {
    shared.limits.is_waiting(thread) || shared.fork_seed_unsettled(thread) || queue.depth(thread).unwrap_or(0) > 0
}

/// Puts a person's message in the queue, and its record in the thread. The caller holds the queue's lock.
fn enqueue_message(
    shared: &EngineShared, queue: &Arc<QueueEngine>, thread: &str, payload: &Value, item: &str, queued: bool,
) -> Result<(), &'static str> {
    // Do not wake the FIFO until the signed record and durable item agree. A pump
    // already running on this thread waits for the same lock before its next claim.
    let stored = queue.store().enqueue_idempotent(thread, &payload.to_string(), QueueVia::User, item, None);
    let Ok((ack, true)) = stored else { return Err("unavailable") };
    let (status, run) = if queued { ("pending", None) } else { ("completed", payload["run"].as_str()) };
    if publish_message(shared, thread, payload, ack.queue_seq, status, run).is_err() {
        let _ = queue.remove(thread, &ack.id);
        return Err("unavailable");
    }
    queue.wake_pump(thread);
    Ok(())
}

fn reject_queue(
    session: &EngineSession, shared: &EngineShared, sender: &DeviceInfo, cmd_id: &str,
    reason: &str, mut extra: Map<String, Value>,
) {
    if reason == "delivery_unknown" {
        extra.insert("outcome".into(), json!("indeterminate"));
        extra.insert("reason".into(), json!(reason));
        session.send_command_result(shared, sender, cmd_id, extra);
    } else {
        session.send_rejected(shared, sender, cmd_id, reason);
    }
}

/// The title a client gives a thread it creates: the start of the first message.
fn title_of(text: &str) -> Option<String> {
    let mut units = 0;
    let title: String = text
        .trim()
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 48
        })
        .collect();
    (!title.is_empty()).then_some(title)
}

/// Puts a title in the header of a thread that has none. Only the client that created the thread knows
/// one otherwise; the others would show its id.
pub(crate) fn name_thread(shared: &EngineShared, thread: &str, title: String) {
    {
        let mut threads = shared.threads.lock().unwrap();
        let Some(header) = threads.get_mut(thread).and_then(|state| state.last_header.as_mut()) else {
            return;
        };
        let named = header.data["title"].as_str().is_some_and(|title| !title.trim().is_empty());
        if named || header.data["purpose"] == "incoming_tasks" || !header.data.is_object() {
            return;
        }
        header.data["title"] = json!(title);
    }
    emit_thread_header_update(shared, thread);
}

/// Names a thread from before titles were part of the header.
pub(crate) fn name_from_history(shared: &EngineShared, thread: &str) {
    let untitled = shared.threads.lock().unwrap().get(thread).is_some_and(|state| {
        state.last_header.as_ref().is_some_and(|header| header.data["title"].as_str().is_none())
    });
    if !untitled {
        return;
    }
    let records = shared.events.read_records(thread, 0, 0, 64).unwrap_or_default();
    let first = records.iter().find_map(|record| {
        let body: RecordBody = serde_json::from_str(&record.payload_json).ok()?;
        (body.kind == "user_message").then(|| title_of(body.data["text"].as_str()?)).flatten()
    });
    if let Some(title) = first {
        name_thread(shared, thread, title);
    }
}

/// Queue row IDs are private to SQLite. All revisions on the wire share the
/// deterministic message item ID, including after cold replay on another client.
pub(crate) fn publish_message(
    shared: &EngineShared, thread: &str, payload: &Value, position: u64,
    status: &str, run: Option<&str>,
) -> Result<(), &'static str> {
    let Some(item) = payload["item"].as_str() else { return Ok(()) };
    // The text of an artifact's message begins with a fixed line.
    if let Some(title) = title_of(payload["text"].as_str().unwrap_or_default()).filter(|_| payload["via"].is_null()) {
        name_thread(shared, thread, title);
    }
    let mut data = json!({
        "text": payload["text"], "from": payload["from"],
        "origin": payload["origin"].as_str().unwrap_or("user"),
        "delivery": payload["delivery"].as_str().unwrap_or("queue"),
    });
    // A message of the agent's own that came with a moved thread (protocol §5.17).
    if payload["origin"] == "agent" {
        data["origin"] = json!("agent");
        // Another thread wrote it, or nobody: never the device that moved the queue.
        if !payload["from"].as_str().is_some_and(|from| from.starts_with("thr_")) {
            data.as_object_mut().map(|data| data.remove("from"));
        }
    }
    for field in ["attachments", "refs"] {
        if payload[field].as_array().is_some_and(|a| !a.is_empty()) {
            data[field] = payload[field].clone();
        }
    }
    for field in ["notAfter", "answers", "via"] {
        if !payload[field].is_null() {
            data[field] = payload[field].clone();
        }
    }
    let ts = Utc::now().timestamp_millis();
    if status != "completed" {
        data["queue"] = json!({ "position": position });
    }
    if status == "waiting" {
        data["dispatch"] = json!({ "state": "unknown", "run": run, "at": ts });
    }
    shared.emit_thread_record(thread, &RecordBody {
        item: item.to_owned(), kind: "user_message".to_owned(), status: status.to_owned(),
        run: run.map(str::to_owned), data, ts, native: None,
    }).map_err(|_| "unavailable")?;
    if status == "completed" && !payload["answers"].is_null() {
        crate::question_replies::delivered(shared, thread, item, &payload["from"], &payload["answers"], ts);
    }
    Ok(())
}

pub(crate) async fn steer_message(
    shared: &EngineShared, queue: &Arc<QueueEngine>, thread: &str, payload: &Value,
    expected: &str, promote: Option<&crate::protocol::QueueItem>,
) -> Result<(), &'static str> {
    use crate::runtimes::AdapterError;
    let (adapter, _) = shared.supervisor.get_adapter(thread).await.ok_or("stale_run")?;
    let current = shared.threads.lock().unwrap().get(thread).and_then(|s| s.active_run.clone());
    if current.as_deref() != Some(expected) {
        return Err("stale_run");
    }
    let item = payload["item"].as_str().ok_or("unknown_item")?;
    let text = payload["text"].as_str().ok_or("invalid")?;
    let header = {
        let threads = shared.threads.lock().unwrap();
        threads.get(thread).filter(|t| t.parent_thread.is_some())
            .and_then(|t| crate::runtime_handoff::provenance_header(
                payload["from"].as_str(), t.parent_thread.as_deref(), payload["origin"] == "agent",
            ))
    };
    let hint = crate::task_refs::hint(payload);
    let told = [header.as_deref(), Some(text), hint.as_deref()].into_iter().flatten().collect::<Vec<_>>().join("\n");
    if !adapter.can_steer() {
        // Preserve interrupted-turn delivery for runtimes without native steering.
        let (row, _) = queue.steer(thread, promote.map(|r| r.id.as_str()), Some(payload), QueueVia::User)
            .await.map_err(|_| "unavailable")?;
        return publish_message(shared, thread, payload, row.queue_seq, "pending", None);
    }
    let attachments: Vec<crate::thread_ops::BlobReference> = match &payload["attachments"] {
        Value::Null => Vec::new(),
        list => serde_json::from_value(list.clone()).map_err(|_| "attachment_unavailable")?,
    };
    let mut paths = Vec::new();
    if !attachments.is_empty() {
        let files = crate::turn_attachments::read(shared, thread, &attachments).await
            .map_err(|_| "attachment_unavailable")?;
        paths = files.entries.iter().map(|file| file.path.clone()).collect();
        crate::turn_attachments::keep(shared, thread, expected, files);
        // Reading them can outlast the turn or the message.
        let current = shared.threads.lock().unwrap().get(thread).and_then(|s| s.active_run.clone());
        if current.as_deref() != Some(expected) {
            return Err("stale_run");
        }
        if payload["notAfter"].as_i64().is_some_and(|at| at <= Utc::now().timestamp_millis()) {
            return Err("expired");
        }
    }
    let mut payload = payload.clone();
    payload["delivery"] = json!("steer");
    let payload = &payload;
    // A native injection must never be automatically replayed as a fresh prompt,
    // even if the process exits between persisting the intent and calling Codex.
    let (id, seq) = if let Some(row) = promote {
        queue.store().set_held(thread, &row.id, true).map_err(|_| "unavailable")?;
        (row.id.clone(), row.queue_seq)
    } else {
        let ack = queue.store().enqueue_with_hold(thread, &payload.to_string(), QueueVia::User, true, Some(item))
            .map_err(|_| "unavailable")?;
        (ack.id, ack.queue_seq)
    };
    match adapter.steer(item, told, paths).await {
        Ok(()) => {
            queue.store().mark_delivered(thread, &id).map_err(|_| "delivery_unknown")?;
            publish_message(shared, thread, payload, seq, "completed", Some(expected)).map_err(|_| "delivery_unknown")
        }
        Err(e @ (AdapterError::Unavailable(..) | AdapterError::Rejected(..)
            | AdapterError::Rpc { .. } | AdapterError::Failed(..) | AdapterError::SessionLost(..))) => {
            if promote.is_some() {
                queue.store().set_held(thread, &id, false).map_err(|_| "unavailable")?;
            } else {
                queue.remove(thread, &id).map_err(|_| "unavailable")?;
            }
            Err(match e {
                AdapterError::Unavailable(..) => "stale_run",
                // The account that would pay changed since the turn began.
                AdapterError::Failed(..) | AdapterError::SessionLost(..) => "runtime_unavailable",
                _ => "runtime_error",
            })
        }
        Err(_) => {
            let _ = publish_message(shared, thread, payload, seq, "waiting", Some(expected));
            Err("delivery_unknown")
        }
    }
}

async fn handle_queue_edit(
    session: &mut EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let parsed = match ParsedQueueEdit::parse(body) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    if !is_thread_id(&parsed.thread) {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }

    let thread = &parsed.thread;
    if !shared.threads.lock().unwrap().contains_key(thread) {
        return session.send_rejected(shared, sender, cmd_id, "unavailable");
    }
    let mut extra = Map::new();
    extra.insert("thread".into(), json!(thread));
    let _guard = queue_engine.lock_mutation(thread).await;
    let result = async {
        let (_, rows) = queue_engine.list(thread).map_err(|_| "unavailable")?;
        let all = matches!(parsed.action, QueueEditAction::ClearAll);
        for row in rows {
            if row.via != QueueVia::User { continue; }
            let mut payload: Value = serde_json::from_str(&row.payload_json).map_err(|_| "unavailable")?;
            if payload.get("taskResultAttempt").is_some() || payload.get("clientTaskAttempt").is_some()
                || (payload.get("item").is_some() && payload["signedQueue"] != true) {
                continue;
            }
            let item = payload["item"].as_str().unwrap_or(&row.id);
            if !all && parsed.queued_item != item { continue; }
            if row.status != crate::protocol::QueueStatus::Queued {
                if all { continue; }
                return Err("already_dispatched");
            }
            if !all { extra.insert("item".into(), json!(item)); }
            let expired = payload["notAfter"].as_i64().is_some_and(|n| n <= Utc::now().timestamp_millis());
            if all || matches!(parsed.action, QueueEditAction::Cancel) || (expired && !row.held) {
                queue_engine.remove(thread, &row.id).map_err(|_| "already_dispatched")?;
                publish_message(shared, thread, &payload, row.queue_seq, "cancelled", None)?;
                if all { continue; }
                return if expired { Err("expired") } else { Ok(()) };
            }
            if expired { return Err("expired"); }
            return match &parsed.action {
                QueueEditAction::Retry => {
                    if row.held {
                        publish_message(shared, thread, &payload, row.queue_seq, "pending", None)?;
                        queue_engine.store().set_held(thread, &row.id, false).map_err(|_| "unavailable")?;
                    }
                    queue_engine.wake_pump(thread);
                    Ok(())
                }
                _ if row.held => Err("already_dispatched"),
                QueueEditAction::Text { text } => {
                    if text.trim().is_empty() { return Err("invalid"); }
                    payload["text"] = json!(text);
                    if !payload["answers"].is_null() {
                        crate::question_replies::rewritten(&mut payload["answers"], text);
                    }
                    queue_engine.edit(thread, &row.id, &payload).map_err(|_| "already_dispatched")?;
                    if let Err(error) = publish_message(shared, thread, &payload, row.queue_seq, "pending", None) {
                        let _ = queue_engine.store().edit(thread, &row.id, &row.payload_json);
                        return Err(error);
                    }
                    Ok(())
                }
                QueueEditAction::Promote { expected_run } => {
                    let run = expected_run.as_deref().ok_or("stale_run")?;
                    extra.insert("run".into(), json!(run));
                    steer_message(shared, queue_engine, thread, &payload, run, Some(&row)).await
                }
                _ => Err("invalid"),
            };
        }
        if all { Ok(()) } else { Err("unknown_item") }
    }.await;
    // A subtask may have waited for a message that is gone now.
    crate::task_outcome::settle_deferred(shared, thread, "");
    match result {
        Ok(()) => session.send_accepted(shared, sender, cmd_id, "applied", extra),
        Err(reason) => reject_queue(session, shared, sender, cmd_id, reason, extra),
    }
}

async fn handle_approve(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_proto_ckpt(session);
    let parsed = match parse_approve_command(body) {
        Ok(cmd) => cmd,
        Err(reason) => {
            let reply = build_approve_reply(cmd_id, now_ms, Err(reason), ckpt.as_ref());
            session.send_command_result_value(shared, sender, cmd_id, &reply);
            return;
        }
    };
    match shared
        .interactions
        .resolve_approve_command(&parsed, &sender.device, Some(cmd_id))
    {
        Ok(res) => {
            if res.rule_id.is_some() {
                shared.discovery_notify.notify_one();
            }
            if res.decision == ApprovalChoice::ApproveOnce {
                if let Some(eff_mode) = res.effective_mode {
                    let applied = shared.permissions.set_thread_mode(&parsed.thread, eff_mode);
                    apply_thread_mode(shared, &parsed.thread, applied).await;
                }
            }
            let reply = build_approve_reply(cmd_id, now_ms, Ok(()), ckpt.as_ref());
            session.send_command_result_value(shared, sender, cmd_id, &reply);
        }
        Err(reason) => {
            if reason == "unknown_request" && is_thread_id(&parsed.thread) {
                let reconciled = shared.reconcile_orphaned_thread_items(
                    &parsed.thread,
                    "daemon_restarted",
                    true,
                );
                let final_reason = if reconciled > 0 { "expired" } else { reason };
                let reply = build_approve_reply(cmd_id, now_ms, Err(final_reason), ckpt.as_ref());
                session.send_command_result_value(shared, sender, cmd_id, &reply);
                return;
            }
            let reply = build_approve_reply(cmd_id, now_ms, Err(reason), ckpt.as_ref());
            session.send_command_result_value(shared, sender, cmd_id, &reply);
        }
    }
}

fn handle_answer(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_proto_ckpt(session);
    let parsed = match parse_answer_command(body) {
        Ok(cmd) => cmd,
        Err(reason) => {
            let reply = build_answer_reply(cmd_id, now_ms, "", Err(reason), ckpt.as_ref());
            session.send_command_result_value(shared, sender, cmd_id, &reply);
            return;
        }
    };
    let outcome = crate::question_replies::dismiss(shared, &parsed, &sender.device, now_ms).unwrap_or_else(|| {
        shared.interactions.resolve_answer_command(&parsed, &sender.device).map(|_| ())
    });
    let reply = build_answer_reply(cmd_id, now_ms, &parsed.item, outcome, ckpt.as_ref());
    session.send_command_result_value(shared, sender, cmd_id, &reply);
}

async fn handle_interrupt(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let (thread, named, force) = match ParsedInterrupt::parse(body) {
        Ok(p) => (p.thread, Some(p.run), p.force),
        Err(_) => {
            let Some(tid) = body
                .get("thread")
                .and_then(Value::as_str)
                .filter(|s| is_thread_id(s))
            else {
                return session.send_rejected(shared, sender, cmd_id, "invalid");
            };
            let f = body.get("force").and_then(Value::as_bool).unwrap_or(false);
            (tid.to_owned(), None, f)
        }
    };
    if !is_thread_id(&thread) {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }

    let active = shared.threads.lock().unwrap().get(&thread).and_then(|st| st.active_run.clone());
    let running = active.is_some();
    if let Some(run) = active {
        // A stop meant for a run that has ended must not stop the next one.
        if named.is_some_and(|named| named != run) {
            return session.send_rejected(shared, sender, cmd_id, "stale_run");
        }
        if shared.stopped_runs.lock().unwrap().insert(run.clone()) {
            let _ = shared.emit_thread_record(&thread, &RecordBody {
                item: gen_id("ntc"), kind: "notice".to_owned(), run: Some(run),
                ts: Utc::now().timestamp_millis(), status: "completed".to_owned(),
                data: json!({ "level": "info", "code": "interrupt_requested", "text": "Interrupt requested" }),
                native: None,
            });
        }
    }
    let _ = shared.interactions.cancel_thread(&thread, "interrupted");
    let mut had_live_adapter = false;
    if let Some((adapter, _)) = shared.supervisor.get_adapter(&thread).await {
        if adapter.is_alive().await {
            // The process of an idle thread has no turn whose items it could still end.
            had_live_adapter = running;
            let _ = adapter.interrupt().await;
            if force {
                let _ = adapter.shutdown().await;
            }
        }
    }
    if !had_live_adapter || force {
        let _ = shared.reconcile_orphaned_thread_items(&thread, "interrupted", false);
    }
    let mut extra = Map::new();
    extra.insert("thread".into(), json!(thread));
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

/// Emits an updated canonical `itm_thread` (`kind: "thread"`, `status: "completed"`) header
/// record reflecting the current `ThreadRuntimeState` so connected clients immediately update
/// `location.permissionMode`, `location.mode`, `location.model`, and `writerSettings`. Returns whether it is stored.
pub(crate) fn emit_thread_header_update(shared: &EngineShared, thread_id: &str) -> bool {
    let now = Utc::now().timestamp_millis();
    let header_opt = {
        let mut threads = shared.threads.lock().unwrap();
        let Some(st) = threads.get_mut(thread_id) else {
            return false;
        };
        let mut data = match st.last_header.as_ref().and_then(|h| h.data.as_object()) {
            Some(existing) => existing.clone(),
            None => Map::new(),
        };
        let project_val = match &st.project_id {
            Some(pid) => {
                let mut proj_map = data
                    .get("project")
                    .and_then(Value::as_object)
                    .filter(|m| m.get("id").and_then(Value::as_str) == Some(pid.as_str()))
                    .cloned()
                    .unwrap_or_default();
                proj_map.insert("id".into(), json!(pid));
                proj_map.insert("path".into(), json!(st.cwd.to_string_lossy()));
                Value::Object(proj_map)
            }
            None => Value::Null,
        };
        data.insert("project".into(), project_val);
        data.insert("runtime".into(), json!(st.runtime.as_str()));
        data.insert("runtimeEpoch".into(), json!(st.runtime_epoch));
        data.insert("mode".into(), json!(permission_mode_wire_str(st.mode)));
        match &st.model {
            Some(m) => {
                data.insert("model".into(), json!(m));
            }
            None => {
                data.remove("model");
            }
        }
        match &st.effort {
            Some(e) => {
                data.insert("effort".into(), json!(e));
            }
            None => {
                data.insert("effort".into(), Value::Null);
            }
        }
        match st.fast {
            Some(f) => {
                data.insert("fast".into(), json!(f));
            }
            None => {
                data.remove("fast");
            }
        }
        match &st.profile {
            Some(p) => {
                data.insert(
                    "profile".into(),
                    json!({ "id": p, "runtimeEpoch": st.runtime_epoch }),
                );
            }
            None => {
                data.remove("profile");
            }
        }
        data.entry("createdAt".to_owned())
            .or_insert_with(|| json!(now));
        data.insert("writer".into(), json!(shared.identity.device));
        data.insert("machine".into(), json!(shared.identity.device));

        let header = RecordBody {
            item: "itm_thread".to_owned(),
            kind: "thread".to_owned(),
            run: None,
            ts: now,
            status: "completed".to_owned(),
            data: Value::Object(data),
            native: None,
        };
        st.last_header = Some(header.clone());
        Some(header)
    };

    header_opt.is_some_and(|header| shared.emit_thread_record(thread_id, &header).is_ok())
}

async fn handle_thread_settings(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let Some(thread) = body
        .get("thread")
        .and_then(Value::as_str)
        .filter(|s| is_thread_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };

    // Pre-validate the mode before mutating thread state.
    let parsed_mode: Option<PermissionMode> = match body.get("mode").and_then(Value::as_str) {
        None => None,
        Some(m_str) => match parse_permission_mode_strict(m_str) {
            Ok(m) => Some(m),
            Err(_) => return session.send_rejected(shared, sender, cmd_id, "invalid"),
        },
    };

    let mut updated_mode: Option<PermissionMode> = None;
    let (before, settings, changed, mode_before, active_run) = {
        let mut threads = shared.threads.lock().unwrap();
        let Some(st) = threads.get_mut(thread) else {
            return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
        };
        if let Some(exp_rt) = body.get("expectedRuntime").and_then(Value::as_str) {
            if exp_rt != st.runtime.as_str() {
                return session.send_rejected(shared, sender, cmd_id, "stale_runtime");
            }
        }
        if let Some(exp_epoch) = body.get("expectedRuntimeEpoch").and_then(Value::as_u64) {
            if exp_epoch != st.runtime_epoch {
                return session.send_rejected(shared, sender, cmd_id, "stale_runtime");
            }
        }
        if parsed_mode.is_some_and(|mode| !runtime_offers_mode(st.runtime, mode)) {
            return session.send_rejected(shared, sender, cmd_id, "unsupported_setting");
        }
        let before = RunSettings::of(st);
        let settings = match before.patched(body, st.runtime, &shared.models_of(st.runtime)) {
            Ok(settings) => settings,
            Err(reason) => return session.send_rejected(shared, sender, cmd_id, reason),
        };
        let changed = settings != before;
        let mode_before = st.mode;
        if changed {
            st.model = settings.model.clone();
            st.effort = settings.effort_str();
            st.fast = Some(settings.fast);
        }
        if let Some(p) = body.get("profile") {
            st.profile = p.as_str().map(str::to_owned);
        }
        if let Some(req_mode) = parsed_mode {
            let effective = shared.permissions.set_thread_mode(thread, req_mode);
            st.mode = effective;
            updated_mode = Some(effective);
        }
        (before, settings, changed, mode_before, st.active_run.clone())
    };

    if let Some(mode) = updated_mode {
        if let Some((adapter, _)) = shared.supervisor.get_adapter(thread).await {
            adapter.update_mode(mode);
        }
        if mode == PermissionMode::FullAccess {
            let _ = shared
                .interactions
                .approve_all_pending_for_thread(thread, &sender.device);
        }
    }

    if changed || parsed_mode.is_some() || body.get("profile").is_some() {
        emit_thread_header_update(shared, thread);
    }

    let new_mode = updated_mode.filter(|mode| *mode != mode_before);
    if changed || new_mode.is_some() {
        let mode = new_mode.map(|mode| (mode_before, mode));
        note_settings_change(shared, thread, &before, &settings, mode, active_run);
    }

    let mut extra = Map::new();
    extra.insert("thread".into(), json!(thread));
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

/// Writes into the conversation what changed about a thread, from what and to what. `mode` is the permission mode
/// before and after, if it changed.
fn note_settings_change(
    shared: &EngineShared,
    thread: &str,
    before: &RunSettings,
    settings: &RunSettings,
    mode: Option<(PermissionMode, PermissionMode)>,
    active_run: Option<String>,
) {
    let mut data = json!({
        "code": "settings_changed", "model": settings.model, "effort": settings.effort_str(), "fast": settings.fast,
        "from": { "model": before.model, "effort": before.effort_str(), "fast": before.fast },
        "running": active_run.is_some(),
    });
    if let Some((from, to)) = mode {
        data["mode"] = json!(permission_mode_wire_str(to));
        data["from"]["mode"] = json!(permission_mode_wire_str(from));
    }
    data["after"] = json!(active_run.or_else(|| shared.events.latest_run(thread).ok().flatten()));
    let _ = shared.emit_thread_record(
        thread,
        &RecordBody {
            item: gen_id("ntc"),
            kind: "notice".to_owned(),
            run: None,
            ts: Utc::now().timestamp_millis(),
            status: "completed".to_owned(),
            data,
            native: None,
        },
    );
}

/// Takes over the mode that a person gave a thread, in the running session, the header and the conversation.
async fn apply_thread_mode(shared: &EngineShared, thread: &str, mode: PermissionMode) {
    let changed = shared.threads.lock().unwrap().get_mut(thread).and_then(|st| {
        let before = std::mem::replace(&mut st.mode, mode);
        (before != mode).then(|| (before, RunSettings::of(st), st.active_run.clone()))
    });
    if let Some((adapter, _)) = shared.supervisor.get_adapter(thread).await {
        adapter.update_mode(mode);
    }
    emit_thread_header_update(shared, thread);
    if let Some((before, settings, active_run)) = changed {
        note_settings_change(shared, thread, &settings, &settings, Some((before, mode)), active_run);
    }
}

async fn handle_thread_runtime_switch(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let mut parsed = match ParsedThreadRuntimeSwitch::parse(body) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };

    let disabled = {
        let cfg = shared.config.lock().unwrap();
        cfg.runtimes_off()
            .iter()
            .any(|d| d == parsed.runtime.as_str())
    };
    if disabled {
        return session.send_rejected(shared, sender, cmd_id, "runtime_unavailable");
    }

    let (prev_header, current_mode, current_runtime, current_epoch) = {
        let threads = shared.threads.lock().unwrap();
        let Some(st) = threads.get(&parsed.thread) else {
            return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
        };
        let header = st.last_header.clone().unwrap_or_else(|| RecordBody {
            item: "itm_thread".to_owned(),
            kind: "thread".to_owned(),
            run: None,
            ts: Utc::now().timestamp_millis(),
            status: "completed".to_owned(),
            data: json!({
                "project": st.project_id,
                "runtime": st.runtime.as_str(),
                "mode": permission_mode_wire_str(st.mode),
                "writer": shared.identity.device,
                "machine": shared.identity.device,
            }),
            native: None,
        });
        (header, st.mode, st.runtime, st.runtime_epoch)
    };

    if parsed.expected_runtime_epoch != current_epoch {
        return session.send_rejected(shared, sender, cmd_id, "stale_runtime");
    }
    if parsed.runtime == current_runtime {
        return session.send_rejected(shared, sender, cmd_id, "same_runtime");
    }
    if shared.fork_seed_unsettled(&parsed.thread) {
        return session.send_rejected(shared, sender, cmd_id, "busy");
    }
    // Only a switch that names the pause gives up the paused run.
    let paused = match &parsed.pause_id {
        Some(pause) => shared.waits_at(&parsed.thread, pause),
        None if shared.limits.is_waiting(&parsed.thread) => Err("busy"),
        None => Ok(()),
    };
    if let Err(reason) = paused {
        return session.send_rejected(shared, sender, cmd_id, reason);
    }
    if let Err(err) = parsed.validate_profile_and_effort(current_mode) {
        return session.send_rejected(shared, sender, cmd_id, err.code());
    }
    if shared.cannot_run(parsed.runtime).await {
        return session.send_rejected(shared, sender, cmd_id, "runtime_unavailable");
    }

    match RunSettings::default().patched(body, parsed.runtime, &shared.models_of(parsed.runtime)) {
        Ok(settings) => (parsed.effort, parsed.model) = (settings.effort_str(), settings.model),
        Err(_) => return session.send_rejected(shared, sender, cmd_id, "unsupported_target"),
    }

    let new_epoch = current_epoch + 1;
    let now_ms = Utc::now().timestamp_millis();
    let target_cap = PermissionMode::strictest(mode_cap_for_runtime(parsed.runtime), shared.permissions.mode_cap());
    let narrowed_mode = PermissionMode::strictest(current_mode, target_cap);
    let parsed_effort = parsed
        .effort
        .as_deref()
        .and_then(|s| parse_model_effort(s).ok());
    let switch_rec = match build_runtime_switch_record(
        &prev_header,
        &RuntimeSwitchRecordInput {
            runtime: parsed.runtime,
            new_runtime_epoch: new_epoch,
            mode: narrowed_mode,
            profile: parsed.profile.clone(),
            model: parsed.model.clone(),
            effort: parsed_effort,
            fast: parsed.fast.unwrap_or(false),
            ts: now_ms,
        },
    ) {
        Ok(r) => r,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };

    let previous_adapter = shared.supervisor.get_adapter(&parsed.thread).await;
    {
        let mut threads = shared.threads.lock().unwrap();
        let Some(st) = threads.get_mut(&parsed.thread) else {
            return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
        };
        if st.runtime_epoch != current_epoch || st.mode != current_mode {
            return session.send_rejected(shared, sender, cmd_id, "stale_runtime");
        }
        // Messages that waited for the limit go to the new runtime.
        if st.active_run.is_some() || parsed.pause_id.is_none() && shared.current_queue_engine()
            .is_some_and(|queue| !matches!(queue.depth(&parsed.thread), Ok(0)))
        {
            return session.send_rejected(shared, sender, cmd_id, "busy");
        }
        // Commit the new header and invalidate the previous runtime's native
        // session ID together. A failed append leaves the old chat usable.
        let mut next = st.clone();
        let before = RunSettings::of(st);
        let old_runtime = st.runtime;
        next.runtime = parsed.runtime;
        next.runtime_epoch = new_epoch;
        next.profile = parsed.profile;
        next.model = parsed.model;
        next.effort = parsed.effort;
        next.fast = parsed.fast;
        if shared.emit_thread_record_locked(&parsed.thread, &mut next, &switch_rec).is_err() {
            return session.send_rejected(shared, sender, cmd_id, "internal_error");
        }
        next.last_header = Some(switch_rec);
        next.mode = shared.permissions.set_thread_mode(&parsed.thread, narrowed_mode);
        // The header is one record that is written over, so the place of the switch needs one of its own. That the new
        // runtime has the conversation is told by the receipt of its first turn.
        let after = RunSettings::of(&next);
        let side = |runtime: RuntimeId, settings: &RunSettings, mode| {
            json!({
                "runtime": runtime.as_str(), "model": settings.model, "effort": settings.effort_str(),
                "mode": permission_mode_wire_str(mode),
            })
        };
        let data = json!({
            "code": "runtime_switched", "runtimeEpoch": new_epoch,
            "from": side(old_runtime, &before, current_mode), "to": side(next.runtime, &after, next.mode),
        });
        let switched = RecordBody {
            item: gen_id("ntc"),
            kind: "notice".to_owned(),
            run: None,
            ts: now_ms,
            status: "completed".to_owned(),
            data,
            native: None,
        };
        if let Err(error) = shared.emit_thread_record_locked(&parsed.thread, &mut next, &switched) {
            warn!(%error, "the place of a runtime switch was not recorded");
        }
        *st = next;
    }

    if parsed.pause_id.is_some() {
        let runtime = parsed.runtime.as_str();
        let text = format!("Switched to {runtime}. This run will not be continued.");
        shared.end_pause(&parsed.thread, "runtime_switched", &text, Some(runtime));
    }

    // A selection is not delivery. The first successful turn records its own
    // runtime_handoff receipt only after the adapter has consumed the prefix.
    let _ = shared.interactions.cancel_thread(&parsed.thread, "runtime_switch");
    shared.end_secret_session(&parsed.thread, "runtime_switched");
    shared.permissions.expire_session(&parsed.thread);
    shared.mcp.expire_session(&parsed.thread, None);
    if let Some((adapter, _)) = previous_adapter {
        let _ = adapter.shutdown().await;
    }

    let mut extra = Map::new();
    extra.insert("thread".into(), json!(parsed.thread));
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

async fn handle_thread_fork(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let parsed = match ParsedThreadFork::parse(body) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    if !is_thread_id(&parsed.thread) || !is_thread_id(&parsed.source_thread) {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    match thread_id_of(&session.account, &shared.identity.device, &parsed.nonce) {
        Ok(expected) if expected == parsed.thread => {}
        _ => return session.send_rejected(shared, sender, cmd_id, "bad_thread_id"),
    }

    let intent = thread_fork::intent(body);
    let mut extra = Map::new();
    extra.insert("item".into(), json!("itm_thread"));
    extra.insert("thread".into(), json!(parsed.thread));
    if thread_exists(shared, &parsed.thread) {
        if shared.events.fork_intent(&parsed.thread).ok().flatten() == Some(intent) {
            return session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        return session.send_rejected(shared, sender, cmd_id, "thread_exists");
    }
    if shared.events.is_retired(&parsed.thread).unwrap_or(true) {
        return session.send_rejected(shared, sender, cmd_id, "thread_exists");
    }

    let Some(source) = shared.threads.lock().unwrap().get(&parsed.source_thread).cloned() else {
        return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
    };
    if let Err(reason) = thread_fork::admit(shared, &parsed, &source) {
        return session.send_rejected(shared, sender, cmd_id, reason);
    }
    if shared.cannot_run(source.runtime).await {
        return session.send_rejected(shared, sender, cmd_id, "runtime_unavailable");
    }
    let Some(project) = source.project_id.as_deref().and_then(|id| shared.projects.resolve(id)) else {
        return session.send_rejected(shared, sender, cmd_id, "unknown_project");
    };
    let checkout = PathBuf::from(&project.path);
    let source_directory = source.workspace_root.clone().unwrap_or_else(|| source.cwd.clone());
    let workspace = match &parsed.workspace {
        WorkspaceSelection::Worktree { .. } => thread_fork::ForkWorkspace::Worktree,
        _ if checkout == source_directory => thread_fork::ForkWorkspace::Same,
        _ => thread_fork::ForkWorkspace::Checkout,
    };
    // Its clients know a local thread by the id of its copy in the account.
    let source_id = match session.route {
        DirectRouteTarget::Remote => shared.account_copy_of(&parsed.source_thread),
        DirectRouteTarget::Local => None,
    };
    let source_id = source_id.unwrap_or_else(|| parsed.source_thread.clone());
    let fork = match thread_fork::prepare(&shared.events, &parsed, source_id, workspace, &source_directory) {
        Ok(fork) => fork,
        Err(reason) => return session.send_rejected(shared, sender, cmd_id, reason),
    };

    let (cwd, workspace_root, worktree_id, fork_ws_meta) =
        match &parsed.workspace {
            WorkspaceSelection::Worktree { base } => {
                let mut req = json!({
                    "op": "workspace_action",
                    "action": "create",
                    "project": project.id,
                    "thread": parsed.thread,
                });
                if let Some(b) = base {
                    req["base"] = json!(b);
                }
                match files::apply_workspace_action(&req, &shared.projects) {
                    Ok(res) => {
                        let ws_id = res
                            .get("worktree")
                            .and_then(Value::as_str)
                            .unwrap_or(&parsed.thread)
                            .to_owned();
                        let wt_path = res
                            .get("path")
                            .and_then(Value::as_str)
                            .map(PathBuf::from)
                            .unwrap_or_else(|| {
                                shared.paths.home.join("worktrees").join(&ws_id)
                            });
                        let base_commit = res
                            .get("baseCommit")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .or_else(|| files::probe_git_branch_and_head(&wt_path).1)
                            .unwrap_or_default();
                        let branch = format!("bosun/{ws_id}");
                        shared.refresh_worktrees_bytes_async();
                        (
                            wt_path.clone(),
                            Some(wt_path),
                            Some(ws_id),
                            Some((branch, base_commit)),
                        )
                    }
                    Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
                }
            }
            _ => (checkout, None, None, None),
        };

    let k1 = random_bytes::<32>();
    let committed = match commit_thread_key(
        &session.account,
        &parsed.thread,
        &parsed.nonce,
        "k1",
        k1,
        0,
        &shared.identity,
    ) {
        Ok(c) => c,
        Err(_) => return session.send_rejected(shared, sender, cmd_id, "invalid"),
    };
    let grants = match build_thread_grant(&committed, &session.list, &shared.identity) {
        Ok(g) => g,
        Err(e) => return session.send_rejected(shared, sender, cmd_id, e.code()),
    };
    session.send_thread_grants(shared, &grants);

    let now_ms = Utc::now().timestamp_millis();
    let mode = shared.permissions.set_thread_mode(&parsed.thread, parsed.mode);
    let branch = match &fork_ws_meta {
        Some((branch, _)) => Some(branch.clone()),
        None => files::probe_git_branch_and_head(&cwd).0,
    };
    let mut genesis = build_thread_genesis_record(&ThreadGenesisInput {
        writer: shared.identity.device.clone(),
        machine: shared.identity.device.clone(),
        runtime: source.runtime,
        mode,
        project: source
            .project_id
            .clone()
            .map(|pid| (pid, Some(cwd.to_string_lossy().into_owned()))),
        profile: parsed.profile.clone().or_else(|| source.profile.clone()),
        model: source.model.clone(),
        effort: source
            .effort
            .as_deref()
            .and_then(|s| parse_model_effort(s).ok()),
        fast: source.fast,
        workspace: Some(parsed.workspace.clone()),
        title: None,
        forked_from: Some(fork.lineage.clone()),
        parent: None,
        created_at: now_ms,
    });
    if let Some(home) = crate::project_context::fork_home(shared, &parsed.source_thread) {
        genesis.data["home"] = json!(home);
    }
    if let Some(branch) = branch {
        genesis.data["branch"] = json!(branch);
    }

    let seed = ForkSeed { text: fork.seed.clone(), attempt: None };
    if let Err(err) = shared.events.put_fork(&parsed.thread, &intent, &seed) {
        warn!(thread = %parsed.thread, error = %err, "failed to save the excerpt of a fork");
        return session.send_rejected(shared, sender, cmd_id, "unavailable");
    }

    {
        let mut threads = shared.threads.lock().unwrap();
        threads.insert(
            parsed.thread.clone(),
            ThreadRuntimeState {
                project_id: source.project_id.clone(),
                cwd,
                workspace_root,
                worktree_id,
                runtime: source.runtime,
                mode,
                model: source.model.clone(),
                effort: source.effort.clone(),
                fast: source.fast,
                profile: parsed.profile.clone().or_else(|| source.profile.clone()),
                task_id: None,
                parent_thread: None,
                nonce: Some(parsed.nonce.clone()),
                runtime_epoch: 0,
                last_header: Some(genesis.clone()),
                active_run: None,
                key_id: "k1".to_owned(),
                thread_key: k1,
                epoch: 0,
                seq: 0,
                last_hash: genesis_hash(),
                frame_counter: 0,
                has_workspace_record: false,
                hydrated_clean_at: None,
                route: session.route,
            },
        );
    }

    if let Err(err) = shared.emit_thread_record(&parsed.thread, &genesis) {
        warn!(thread = %parsed.thread, error = %err, "failed to emit fork genesis record");
        shared.threads.lock().unwrap().remove(&parsed.thread);
        return session.send_rejected(shared, sender, cmd_id, "unavailable");
    }
    shared.announce_fork(&parsed.thread, &fork);

    crate::project_context::copy_snapshot(shared, &parsed.source_thread, &parsed.thread);
    crate::thread_brief::copy(shared, &parsed.source_thread, &parsed.thread);

    if let Some((branch, base_commit)) = fork_ws_meta {
        if !base_commit.is_empty() {
            let ws_rec = RecordBody {
                item: "itm_workspace".to_owned(),
                kind: "workspace".to_owned(),
                run: None,
                ts: now_ms,
                status: "completed".to_owned(),
                data: json!({
                    "id": parsed.thread,
                    "owner": shared.identity.device,
                    "branch": branch,
                    "baseCommit": base_commit,
                    "pinned": false,
                    "state": "active",
                    "cleanAt": Value::Null,
                }),
                native: None,
            };
            if let Err(err) = shared.emit_thread_record(&parsed.thread, &ws_rec) {
                warn!(thread = %parsed.thread, error = %err, "failed to emit fork workspace record");
            }
        }
    }

    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

async fn handle_thread_fork_seed_settle(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let parsed = match ParsedThreadForkSeedSettle::parse(body) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    if !thread_exists(shared, &parsed.thread) {
        return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
    }
    if let Err(reason) = shared.choose_seed(&parsed).await {
        return session.send_rejected(shared, sender, cmd_id, reason);
    }
    let mut extra = Map::new();
    extra.insert("thread".into(), json!(parsed.thread));
    extra.insert("item".into(), json!(parsed.item));
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

async fn handle_thread_delete(
    session: &mut EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_list_ckpt(session);

    let send_del_rejected = |session: &EngineSession, reason: &str| {
        if let Ok(reply) = build_thread_delete_rejected_reply(cmd_id, reason, now_ms, ckpt.as_ref())
        {
            session.send_command_result_value(shared, sender, cmd_id, &reply);
        }
    };

    let parsed = match ParsedThreadDelete::parse(body) {
        Ok(p) => p,
        Err(err) => return send_del_rejected(session, err.code()),
    };
    if let Err(err) = parsed.check_deadline(now_ms) {
        return send_del_rejected(session, err.code());
    }
    let mut reply = build_thread_delete_accepted_reply(cmd_id, &parsed.thread, now_ms, ckpt.as_ref());
    if !shared.threads.lock().unwrap().contains_key(&parsed.thread) {
        // A repeat joins the deletion that is under way or done.
        return match reply {
            Ok(reply) if shared.events.was_deleted(&parsed.thread).unwrap_or(false) => {
                session.send_command_result_value(shared, sender, cmd_id, &reply)
            }
            _ => send_del_rejected(session, "unknown_thread"),
        };
    }
    if session.route == DirectRouteTarget::Remote && !shared.account_deletes_threads() {
        return send_del_rejected(session, "unavailable");
    }
    let orch = shared.current_orchestrator();
    let family = match orch {
        Some(ref orch) => crate::thread_removal::family(shared, orch, &parsed.thread),
        None => shared.threads_to_delete(&parsed.thread),
    };
    let threads = match family {
        Ok(threads) => threads,
        Err(reason) => return send_del_rejected(session, reason),
    };
    let has_terminal = |thread: &String| {
        shared.terminals.has_thread(thread)
            || shared.account_copy_of(thread).is_some_and(|copy| shared.terminals.has_thread(&copy))
    };
    if threads.iter().any(|thread| has_terminal(thread) || shared.has_port(thread)) {
        return send_del_rejected(session, "busy");
    }
    if let Err(reason) = crate::thread_removal::check_children_elsewhere(shared, &threads).await {
        return send_del_rejected(session, reason);
    }

    if let Ok(reply) = &mut reply {
        // Afterwards the thread has no copy to name.
        shared.use_account_ids(session.route, reply);
    }
    for thread in &threads {
        let _ = shared.interactions.cancel_thread(thread, "thread_deleted");
        shared.end_secret_session(thread, "thread_deleted");
        if let Some((adapter, _)) = shared.supervisor.get_adapter(thread).await {
            let _ = adapter.shutdown().await;
        }
    }
    let retired = match shared.retire_threads(&threads) {
        Ok(retired) => retired,
        Err(reason) => return send_del_rejected(session, reason),
    };
    for thread in &threads {
        crate::thread_removal::clean(shared, orch.as_deref(), queue_engine, thread);
    }
    for thread in &retired {
        shared.continue_deletion(thread);
    }

    if let Ok(reply) = reply {
        session.send_command_result_value(shared, sender, cmd_id, &reply);
    }
}

async fn handle_session_restart(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let parsed = match ParsedSessionRestart::parse(body) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    if !thread_exists(shared, &parsed.thread) {
        return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
    }

    let running = shared.threads.lock().unwrap().get(&parsed.thread).is_some_and(|state| state.active_run.is_some());
    if running || shared.limits.is_waiting(&parsed.thread) || shared.fork_seed_unsettled(&parsed.thread) {
        return session.send_rejected(shared, sender, cmd_id, "busy");
    }

    let _ = shared
        .interactions
        .cancel_thread(&parsed.thread, "session_restart");
    shared.end_secret_session(&parsed.thread, "runtime_restarted");
    shared.permissions.expire_session(&parsed.thread);
    shared.mcp.expire_session(&parsed.thread, None);

    if let Some((adapter, _)) = shared.supervisor.get_adapter(&parsed.thread).await {
        let _ = adapter.shutdown().await;
    }
    let runtime = shared
        .threads
        .lock()
        .unwrap()
        .get(&parsed.thread)
        .map(|s| s.runtime)
        .unwrap_or(RuntimeId::Claude);
    // Replace supervisor slot with a fresh clean adapter and cleared native_session_id.
    let fresh = shared.create_runtime_adapter(&parsed.thread, runtime);
    shared
        .supervisor
        .register(&parsed.thread, fresh, None)
        .await;
    let _ = shared.events.clear_native_session(&parsed.thread);

    let mut extra = Map::new();
    extra.insert("thread".into(), json!(parsed.thread));
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

async fn handle_limit_resume(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let parsed = ParsedLimitResume::parse(body).map_err(|err| err.code()).and_then(|parsed| {
        if thread_exists(shared, &parsed.thread) { Ok(parsed) } else { Err("unknown_thread") }
    });
    let result = match parsed {
        Ok(parsed) => {
            let mut result = shared.resume_limited(&parsed);
            // The queue may be looking at the paused thread right now, which takes a moment.
            for _ in 0..10 {
                if result.as_ref().err() != Some(&"busy") {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                result = shared.resume_limited(&parsed);
            }
            result
        }
        Err(reason) => Err(reason),
    };
    match result {
        Ok((disposition, extra)) => session.send_accepted(shared, sender, cmd_id, disposition, extra),
        Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
    }
}

async fn handle_artifact_reply(
    session: &mut EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let parsed = match ParsedArtifactReply::parse(body) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    if !thread_exists(shared, &parsed.thread) {
        return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
    }
    let Ok(item_id) = user_message_item_id(&sender.device, &shared.identity.device, cmd_id) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    // From here on it is an ordinary message that names its artifact.
    let thread = &parsed.thread;
    let _guard = queue_engine.lock_mutation(thread).await;
    let queued = must_wait(shared, queue_engine, thread);
    let now_ms = Utc::now().timestamp_millis();
    let outcome = match shared.artifacts.handle_reply(&parsed, &sender.device, &item_id, now_ms) {
        Ok(o) => o,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    let delivery = if queued { SendDelivery::Queue } else { SendDelivery::New };
    let mut payload = json!({
        "text": outcome.prompt, "item": item_id, "from": sender.device,
        "delivery": delivery.as_str(), "via": outcome.via, "signedQueue": queued,
    });
    let mut extra = Map::new();
    extra.insert("thread".into(), json!(thread));
    extra.insert("item".into(), json!(item_id));
    if !queued {
        let run = gen_id("run");
        extra.insert("run".into(), json!(run));
        payload["run"] = json!(run);
    }
    match enqueue_message(shared, queue_engine, thread, &payload, &item_id, queued) {
        Ok(()) => session.send_accepted(shared, sender, cmd_id, if queued { "queued" } else { "dispatched" }, extra),
        Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
    }
}

fn handle_artifact_delete(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let parsed = match ParsedArtifactDelete::parse(body) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    if !thread_exists(shared, &parsed.thread) {
        return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
    }
    let now_ms = Utc::now().timestamp_millis();
    match shared
        .artifacts
        .handle_delete(&parsed, Some(&sender.device), now_ms)
    {
        Ok(outcome) => {
            if !outcome.already_deleted {
                let _ = shared.emit_thread_record(&parsed.thread, &outcome.tombstone_record);
            }
            let mut extra = Map::new();
            extra.insert("thread".into(), json!(parsed.thread));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(err) => session.send_rejected(shared, sender, cmd_id, err.code()),
    }
}

// ---------------------------------------------------------------------------
// Files, Projects, Workspaces & Scratch Ops
// ---------------------------------------------------------------------------

fn handle_project_folders(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let home = user_home();
    let res = {
        let browser = shared.folder_browser.lock().unwrap();
        browser
            .list_folders(body, &home, &shared.paths.home, &shared.projects, None)
            .and_then(|listing| serde_json::to_value(&listing).map_err(|_| "internal_error"))
    };
    match res {
        Ok(listing) => {
            let mut extra = Map::new();
            extra.insert("projectFolders".into(), listing);
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

async fn handle_project_folder_add(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let home = user_home();
    let res = {
        let browser = shared.folder_browser.lock().unwrap();
        browser.add_folder(body, &home, &shared.paths.home, &shared.projects, None)
    };
    match res {
        Ok((project_id, duplicate)) => {
            if !duplicate {
                let _ = session.publish_discovery(shared, false).await;
            }
            let mut extra = Map::new();
            extra.insert("project".into(), json!(project_id));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

async fn handle_project_add(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let Some(obj) = body.as_object() else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "op" | "candidate" | "ckpt"))
    {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    let Some(cand) = obj
        .get("candidate")
        .and_then(Value::as_str)
        .filter(|s| is_candidate_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let candidates = shared.cached_discovered_projects.lock().unwrap().clone();
    match files::handle_project_add_candidate(cand, &candidates, &shared.projects) {
        Ok((project_id, false)) => {
            let _ = session.publish_discovery(shared, false).await;
            let mut extra = Map::new();
            extra.insert("project".into(), json!(project_id));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Ok((project_id, true)) => {
            let mut map = Map::new();
            map.insert("outcome".into(), json!("rejected"));
            map.insert("reason".into(), json!("duplicate"));
            map.insert("project".into(), json!(project_id));
            session.send_command_result(shared, sender, cmd_id, map);
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

async fn handle_project_remove(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let Some(obj) = body.as_object() else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "op" | "project" | "expiresAt" | "ckpt"))
    {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    if let Some(exp) = obj.get("expiresAt").and_then(Value::as_i64) {
        let now_ms = Utc::now().timestamp_millis();
        if exp <= now_ms {
            return session.send_rejected(shared, sender, cmd_id, "expired");
        }
        if exp.saturating_sub(now_ms) > PROJECT_REMOVE_MAX_TTL_MS {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        }
    }
    let Some(project) = obj
        .get("project")
        .and_then(Value::as_str)
        .filter(|s| is_project_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    if shared.project_busy(project) {
        return session.send_rejected(shared, sender, cmd_id, "busy");
    }

    match shared.projects.remove(project) {
        Ok(true) => {
            let _ = session.publish_discovery(shared, false).await;
            let mut extra = Map::new();
            extra.insert("project".into(), json!(project));
            extra.insert("removed".into(), json!(true));
            extra.insert("already".into(), json!(false));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Ok(false) => {
            let mut extra = Map::new();
            extra.insert("project".into(), json!(project));
            extra.insert("removed".into(), json!(false));
            extra.insert("already".into(), json!(true));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(_) => session.send_rejected(shared, sender, cmd_id, "unavailable"),
    }
}

fn handle_project_workspaces(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let Some(pid) = body
        .get("project")
        .and_then(Value::as_str)
        .filter(|s| is_project_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(proj) = shared.projects.resolve(pid) else {
        return session.send_rejected(shared, sender, cmd_id, "unknown_project");
    };
    match files::list_project_workspaces(Path::new(&proj.path), &proj.id) {
        Ok(listing) => {
            let mut extra = Map::new();
            extra.insert("projectWorkspaces".into(), listing);
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

async fn handle_workspace_action(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    match shared.apply_worktree_command(body).await {
        Ok(()) => {
            let _ = session.publish_discovery(shared, false).await;
            session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

async fn handle_workspace_cleanup_settings(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let res = {
        let mut cfg = shared.workspace_cleanup.lock().unwrap();
        cfg.apply_settings(body, &shared.paths.home)
    };
    match res {
        Ok(_) => {
            crate::worktree_cleanup::settings_changed(shared);
            let _ = session.publish_discovery(shared, false).await;
            session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

fn handle_scratch_list(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
) {
    let dirs = files::list_scratch_directories_with_state(&shared.paths.home, |tid| {
        shared.scratch_busy(tid)
    });
    let mut extra = Map::new();
    extra.insert("scratchDirectories".into(), dirs);
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

fn handle_scratch_remove(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    match files::handle_scratch_remove(body, &shared.paths.home, now_ms, |tid| {
        shared.scratch_busy(tid) || thread_move::keeps_worktree(shared, tid, true).is_some()
    }) {
        Ok(val) => {
            let mut extra = Map::new();
            if let Some(tid) = val.get("thread").and_then(Value::as_str) {
                extra.insert("thread".into(), json!(tid));
            }
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

fn resolve_target_root(shared: &EngineShared, body: &Value) -> Result<(PathBuf, Option<String>), &'static str> {
    if let Some(tid) = body.get("thread").and_then(Value::as_str) {
        if !is_thread_id(tid) {
            return Err("invalid");
        }
        let threads = shared.threads.lock().unwrap();
        let st = threads.get(tid).ok_or("unknown_thread")?;
        let root = st.workspace_root.clone().unwrap_or_else(|| st.cwd.clone());
        return Ok((root, Some(tid.to_owned())));
    }
    if let Some(pid) = body.get("project").and_then(Value::as_str) {
        if !is_project_id(pid) {
            return Err("invalid");
        }
        let proj = shared.projects.resolve(pid).ok_or("unknown_project")?;
        return Ok((PathBuf::from(proj.path), None));
    }
    Err("invalid")
}

fn handle_file_command(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let op = body.get("op").and_then(Value::as_str).unwrap_or_default();

    // A missing epoch is not a request for the legacy inline API.
    if is_framed_file_op(op) {
        let req = match files::parse_file_request(body) {
            Ok(r) => r,
            Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
        };
        // Bind the read to the active thread key (not the runtime switch
        // generation), and to the actual worktree used by the terminal.
        let current_root = || {
            let threads = shared.threads.lock().unwrap();
            let st = threads.get(&req.thread)?;
            let root = st.workspace_root.as_ref().unwrap_or(&st.cwd);
            // Without a project, only the folder that was made for the thread is open to clients.
            let shown = st.project_id.is_some()
                || req.op == "fs.readAttachment"
                || root.starts_with(shared.paths.home.join("scratch"));
            (st.epoch == req.epoch && shown).then(|| root.clone())
        };
        let Some(root) = current_root() else {
            return session.send_rejected(shared, sender, cmd_id, "not_found");
        };
        let Ok(ckpt) = session.list.checkpoint() else {
            return session.send_rejected(shared, sender, cmd_id, "unavailable");
        };
        let (from, to) = (&sender.device, &shared.identity.device);
        let prepared = if req.op == "fs.readAttachment" {
            shared
                .read_attachment(session.route, &req.thread, &req.path)
                .map(|bytes| files::frame_file_result(&req.op, "blob", false, &bytes, from, to, cmd_id))
        } else {
            files::prepare_file_result(&req, &root, from, to, cmd_id)
        };
        let prepared = match prepared {
            Ok(p) => p,
            Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
        };

        // ClientIdentity verifies the device list before FileResultCollector
        // processes *each* frame. The terminal command_result alone isn't enough.
        if current_root().as_ref() != Some(&root) {
            return session.send_rejected(shared, sender, cmd_id, "not_found");
        }
        for mut frame in prepared.frames {
            frame.body["ckpt"] = json!(ckpt);
            shared.use_account_ids(session.route, &mut frame.body);
            let Ok(env) = build_command(
                &shared.identity,
                &sender.device,
                &sender.box_pub,
                &frame.id,
                &frame.body,
                None,
                None,
            ) else {
                return session.send_rejected(shared, sender, cmd_id, "unavailable");
            };
            let Ok(raw) = serde_json::to_string(&env) else {
                return session.send_rejected(shared, sender, cmd_id, "unavailable");
            };
            session.send_raw_envelope(shared, raw);
        }

        let mut extra = Map::new();
        extra.insert("thread".into(), json!(req.thread));
        if let Ok(blob_val) = serde_json::to_value(&prepared.blob) {
            extra.insert("blob".into(), blob_val);
        }
        if let Ok(file_val) = serde_json::to_value(&prepared.file) {
            extra.insert("file".into(), file_val);
        }
        session.send_accepted(shared, sender, cmd_id, "applied", extra);
        return;
    }

    let (root, thread_opt) = match resolve_target_root(shared, body) {
        Ok(pair) => pair,
        Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
    };
    match files::handle_file_op(body, &root) {
        Ok(val) => {
            let mut extra = Map::new();
            if let Some(tid) = thread_opt {
                extra.insert("thread".into(), json!(tid));
            }
            if let Value::Object(map) = val {
                for (k, v) in map {
                    extra.insert(k, v);
                }
            }
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

fn handle_read_ref(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let res = crate::task_refs::answer(shared, sender, body);
    match res {
        Ok(reference) => {
            let mut extra = Map::new();
            extra.insert("reference".into(), reference);
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

fn handle_capture_ref(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let res = files::handle_capture_ref(
        body,
        &shared.identity.device,
        now_ms,
        |thread, epoch, seq| {
            let records = shared
                .events
                .read_records(thread, epoch, seq.saturating_sub(1), 4)
                .ok()?;
            let found = records.into_iter().find(|r| r.seq == seq)?;
            serde_json::from_str::<Value>(&found.payload_json).ok()
        },
    );
    match res {
        Ok(captured) => {
            let root = shared
                .threads
                .lock()
                .unwrap()
                .get(&captured.thread)
                .map(|s| s.workspace_root.clone().unwrap_or_else(|| s.cwd.clone()));
            let entry = StoredRefEntry {
                thread: captured.thread.clone(),
                record: captured.record.clone(),
                root,
            };
            if let Err(err) = shared.events.put_reference(&captured.ref_id, &entry) {
                tracing::error!(error = %err, "failed to store a reference");
                return session.send_rejected(shared, sender, cmd_id, "internal");
            }
            if let Ok(rec_body) = serde_json::from_value::<RecordBody>(captured.record.clone()) {
                let _ = shared.emit_thread_record(&captured.thread, &rec_body);
            }
            let mut extra = Map::new();
            extra.insert("thread".into(), json!(captured.thread));
            extra.insert("item".into(), json!(captured.ref_id));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(code) => session.send_rejected(shared, sender, cmd_id, code),
    }
}

// ---------------------------------------------------------------------------
// Permissions & MCP Ops
// ---------------------------------------------------------------------------

async fn handle_permission_command(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_proto_ckpt(session);
    let extra_mcp_rules = shared.mcp.managed_permission_rules();
    let reading_only = body["op"] == "permission_mode_set"
        && body["mode"] == "read_only"
        && body["thread"].as_str().is_some_and(|thread| {
            shared.threads.lock().unwrap().get(thread).is_some_and(|st| profile_for_runtime(st.runtime).is_some())
        });
    if reading_only {
        return session.send_rejected(shared, sender, cmd_id, "unsupported_setting");
    }

    let runtime = body["thread"].as_str().and_then(|tid| shared.threads.lock().unwrap().get(tid).map(|st| st.runtime));
    let mode = body["mode"].as_str().and_then(crate::thread_ops::parse_permission_mode_command);
    let refused = body["op"] == "permission_mode_set"
        && runtime.zip(mode).is_some_and(|(runtime, mode)| !runtime_offers_mode(runtime, mode));
    let res = if refused {
        Err("unsupported_setting")
    } else {
        shared.permissions.handle_command(
            body,
            &sender.device,
            cmd_id,
            &extra_mcp_rules,
            |tid| thread_exists(shared, tid),
            |_tid| false,
        )
    };

    // The list also shows the rules of MCP servers, which are kept apart.
    let res = match (res, body["rule"].as_str()) {
        (Err("unknown_rule"), Some(rule)) if body["op"] == "permission_rule_revoke" => shared
            .mcp
            .revoke_rule(rule, body["ifRevision"].as_u64())
            .map(|revoked| PermissionCommandResponse::Permission(PermissionResult::Revoked { revoked })),
        (res, _) => res,
    };

    let mut changed_discovery = false;
    if let Ok(ref resp) = res {
        match resp {
            PermissionCommandResponse::Permission(PermissionResult::Mode { mode }) => {
                if let Some(tid) = body.get("thread").and_then(Value::as_str) {
                    apply_thread_mode(shared, tid, *mode).await;
                    if *mode == PermissionMode::FullAccess {
                        let _ = shared
                            .interactions
                            .approve_all_pending_for_thread(tid, &sender.device);
                    }
                }
            }
            PermissionCommandResponse::Permission(
                PermissionResult::Rule { .. } | PermissionResult::Revoked { .. },
            )
            | PermissionCommandResponse::NativeRuleRevoked(_) => {
                changed_discovery = true;
            }
            PermissionCommandResponse::Permission(PermissionResult::List { .. }) => {}
        }
    }

    if changed_discovery {
        shared.discovery_notify.notify_one();
    }
    let reply = build_permission_reply(cmd_id, now_ms, res, ckpt.as_ref());
    session.send_command_result_value(shared, sender, cmd_id, &reply);
}

async fn handle_mcp_command(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    op: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_proto_ckpt(session);
    let res = shared.mcp.handle_command(body, &sender.device);
    if res.is_ok() {
        let _ = session.publish_discovery(shared, false).await;
    }
    let reply = build_mcp_reply(op, cmd_id, now_ms, res, ckpt.as_ref());
    session.send_command_result_value(shared, sender, cmd_id, &reply);
}

// ---------------------------------------------------------------------------
// Terminal Policy Op
// ---------------------------------------------------------------------------

async fn handle_terminal_policy_set(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    match shared.terminals.handle_terminal_policy_set(body) {
        Ok(_) => {
            let _ = session.publish_discovery(shared, false).await;
            session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
        }
        Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
    }
}

// ---------------------------------------------------------------------------
// PRs, GitHub, Preferences & Codex Reset Credits Ops
// ---------------------------------------------------------------------------

async fn handle_pr_or_github_command(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    op: &str,
    body: &Value,
) {
    let (cwd, thread_opt) = match resolve_target_root(shared, body) {
        Ok(pair) => pair,
        Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
    };

    if prs::is_github_preview_op(op) {
        let thread = thread_opt.unwrap_or_default();
        let read = shared.github_previews.read(&sender.device, &thread, &cwd, body).await;
        // The thread may have gone elsewhere meanwhile.
        let read = read.and_then(|preview| match resolve_target_root(shared, body) {
            Ok((root, _)) if root == cwd => Ok(preview),
            _ => Err("not_found".into()),
        });
        return match read {
            Ok(preview) => {
                let extra = Map::from_iter([("thread".into(), json!(thread)), ("githubPreview".into(), preview)]);
                session.send_accepted(shared, sender, cmd_id, "applied", extra);
            }
            Err(failure) => {
                let mut map = Map::from_iter([("outcome".into(), json!("rejected")), ("reason".into(), json!(failure.code))]);
                map.extend(failure.retry_at.map(|at| ("retryAt".to_owned(), json!(at))));
                session.send_command_result(shared, sender, cmd_id, map);
            }
        };
    }

    let res = match op {
        "pr.read" | "pr.detail" => prs::handle_pr_read(body, &cwd).await,
        "pr.checks" => prs::handle_pr_checks(body, &cwd).await,
        "pr.diff" => prs::handle_pr_diff(body, &cwd).await,
        "pr.mergeTarget" | "pr.merge" => match thread_opt.as_deref() {
            None => Err("invalid"),
            Some(thread) if op == "pr.merge" => shared.merge_pr(thread, body).await,
            Some(thread) => shared.pr_merge_target(thread).await.map(|target| json!({ "pr": target })),
        },
        _ => Err("unsupported_op"),
    };

    match res {
        Ok(val) => {
            let mut extra = Map::new();
            if let Some(tid) = thread_opt {
                extra.insert("thread".into(), json!(tid));
            }
            if let Value::Object(map) = val {
                for (k, v) in map {
                    extra.insert(k, v);
                }
            }
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err("indeterminate") => {
            let mut map = Map::new();
            map.insert("outcome".into(), json!("indeterminate"));
            map.insert("reason".into(), json!("delivery_unknown"));
            session.send_command_result(shared, sender, cmd_id, map);
        }
        Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
    }
}

async fn handle_runtime_billing_set(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let busy = |runtime: &str| {
        let threads = shared.threads.lock().unwrap();
        threads.values().any(|thread| thread.active_run.is_some() && thread.runtime.as_str() == runtime)
    };
    match shared.machine_prefs.set_runtime_billing(body, now_ms, busy) {
        Ok(_) => {
            // An idle process may still use the gateway, or not use it yet.
            if body["runtime"] == "codex" && shared.machine_prefs.has_key(RuntimeId::Codex) {
                shared.supervisor.retire(RuntimeId::Codex).await;
            }
            let _ = session.publish_discovery(shared, false).await;
            session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
        }
        Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
    }
}

async fn handle_runtime_update_checks_set(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    match shared
        .machine_prefs
        .handle_runtime_update_checks_set(body, now_ms)
    {
        Ok(_) => {
            let _ = session.publish_discovery(shared, false).await;
            session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
        }
        Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
    }
}

async fn handle_machine_direct_set(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    match shared.machine_prefs.handle_machine_direct_set(body) {
        Ok(_) => {
            shared
                .direct_lan
                .set_enabled(shared.machine_prefs.direct_enabled());
            let _ = session.publish_discovery(shared, false).await;
            session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
        }
        Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
    }
}

async fn handle_codex_reset_credit_details(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let codex_bin = find_runtime_binary(RuntimeId::Codex, &user_home());
    match prs::handle_codex_reset_credit_details(body, codex_bin.as_deref(), now_ms).await {
        Ok(val) => {
            let mut extra = Map::new();
            if let Value::Object(map) = val {
                for (k, v) in map {
                    extra.insert(k, v);
                }
            }
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
    }
}

// ---------------------------------------------------------------------------
// Usage & Sources Ops
// ---------------------------------------------------------------------------

async fn handle_usage_history_import(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    if let Err(rej) = parse_usage_history_import_command(body, now_ms) {
        return session.send_rejected(shared, sender, cmd_id, rej.as_str());
    }

    if !shared.config.lock().unwrap().has_any_usage_allowed() {
        return session.send_rejected(shared, sender, cmd_id, "unavailable");
    }

    // Never block the main command loop on multi-GB local JSONL/.zst scans, and NEVER silently
    // skip an explicit user import click: always kick off the serialized background scan (unchanged
    // files are skipped in milliseconds via SQLite `usage_file_cache`) while publishing `running`
    // immediately so the UI shows loading until all history & live quotas finish syncing.
    *shared.usage_import_status.lock().unwrap() = UsageImportStatus::Running;
    shared.discovery_notify.notify_one();
    let shared_clone = Arc::clone(shared);
    tokio::spawn(async move {
        let _ = crate::engine::ensure_usage_history_scanned(shared_clone, 0).await;
    });
    session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
}

async fn handle_machine_usage_source_add(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let input = match parse_machine_usage_source_add(body, now_ms) {
        Ok(i) => i,
        Err(rej) => return session.send_rejected(shared, sender, cmd_id, rej.as_str()),
    };
    let source_id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("src_{}", &base32_encode(&random_bytes::<10>())[..16]));
    match shared.usage_sources.add_source(&source_id, input) {
        Ok(_) => {
            let _ = session.publish_discovery(shared, false).await;
            session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
        }
        Err(err) => session.send_rejected(shared, sender, cmd_id, err.reason_code()),
    }
}

async fn handle_machine_usage_source_action(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let action = match parse_machine_usage_source_action(body, now_ms) {
        Ok(a) => a,
        Err(rej) => return session.send_rejected(shared, sender, cmd_id, rej.as_str()),
    };
    match action {
        UsageSourceAction::Refresh { source_id, .. } => {
            let disabled = shared.config.lock().unwrap().disabled_runtimes.clone();
            match shared
                .usage_sources
                .refresh_source(&source_id, now_ms, &disabled)
                .await
            {
                Ok(_) => {
                    let _ = session.publish_discovery(shared, false).await;
                    session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
                }
                Err(err) => session.send_rejected(shared, sender, cmd_id, err.reason_code()),
            }
        }
        UsageSourceAction::Remove { source_id, .. } => {
            match shared.usage_sources.remove_source(&source_id) {
                Ok(()) => {
                    let _ = session.publish_discovery(shared, false).await;
                    session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
                }
                Err(err) => session.send_rejected(shared, sender, cmd_id, err.reason_code()),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Machine Settings & Runtime Refresh Ops
// ---------------------------------------------------------------------------

async fn handle_quota_or_runtime_refresh(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    op: &str,
) {
    info!(op = %op, from = %sender.device, "handling refresh command");
    // Refresh immediate CLI discovery BEFORE launching serialized background probes so
    // `agy --version`, `agy acp`, and `agy usage --json` never spawn concurrently.
    let _ = session.publish_discovery(shared, true).await;
    let allow_probe = op == "runtime_refresh" || shared.config.lock().unwrap().has_any_usage_allowed();
    if session.disable_background_probes || !allow_probe {
        return session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
    }
    if op == "runtime_refresh" {
        spawn_background_runtime_probes(Arc::clone(shared), true);
        return session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
    }
    crate::engine::count_usage_soon(shared);
    let shared = Arc::clone(shared);
    let sender = sender.clone();
    let cmd_id = cmd_id.to_owned();
    let session = session.detached(&shared);
    let later = shared.commands.later(&sender.device, &cmd_id);
    tokio::spawn(async move {
        let ask = |runtime| tokio::spawn(ask_agent(Arc::clone(&shared), runtime, true));
        let asked = RuntimeId::ALL.map(ask);
        // Clients wait 15 seconds for the answer. A slower agent's numbers still arrive on their own.
        let wait = tokio::time::timeout(std::time::Duration::from_secs(12), async {
            let mut answers = Vec::new();
            for one in asked {
                answers.extend(one.await.ok());
            }
            answers
        });
        let answers = wait.await.unwrap_or_default();
        shared.discovery_notify.notify_one();
        let session = session.detached(&shared);
        match crate::quota::refusal(&answers) {
            Some(reason) => session.send_rejected(&shared, &sender, &cmd_id, reason),
            None => session.send_accepted(&shared, &sender, &cmd_id, "applied", Map::new()),
        }
        later.done(&session);
    });
}

fn check_optional_expiry(body: &Value) -> Result<(), &'static str> {
    if let Some(exp) = body.get("expiresAt").and_then(Value::as_i64) {
        if exp <= Utc::now().timestamp_millis() {
            return Err("expired");
        }
    }
    Ok(())
}

async fn handle_machine_status_get(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    if let Err(code) = check_optional_expiry(body) {
        return session.send_rejected(shared, sender, cmd_id, code);
    }
    let _ = session.publish_discovery(shared, false).await;
    let mut extra = Map::new();
    extra.insert(
        "machineStatus".into(),
        json!({ "inventorySeq": session.last_disc_seq }),
    );
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

async fn handle_machine_rename(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    if let Err(code) = check_optional_expiry(body) {
        return session.send_rejected(shared, sender, cmd_id, code);
    }
    let Some(raw_name) = body.get("name").and_then(Value::as_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let name = raw_name.trim();
    if name.is_empty() || name.len() > 128 || name.chars().any(char::is_control) {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }

    {
        let mut cfg = shared.config.lock().unwrap();
        if let Some(expected_rev) = body.get("ifRevision").and_then(Value::as_u64) {
            if expected_rev != cfg.label_revision {
                return session.send_rejected(shared, sender, cmd_id, "stale_revision");
            }
        }
        cfg.machine_name = name.to_owned();
        cfg.label_revision += 1;
        if let Err(err) = save_config(&shared.paths, &cfg) {
            warn!(error = %err, "failed to persist machine_rename");
            return session.send_rejected(shared, sender, cmd_id, "unavailable");
        }
    }

    let _ = session.publish_discovery(shared, false).await;
    // Notify the engine loop so both local and remote relay sessions immediately
    // publish the updated custom machine name to every connected device.
    shared.discovery_notify.notify_one();
    session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
}

async fn handle_machine_runtime_set(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    if let Err(code) = check_optional_expiry(body) {
        return session.send_rejected(shared, sender, cmd_id, code);
    }
    let Some(rt_str) = body.get("runtime").and_then(Value::as_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Ok(runtime) = rt_str.parse::<RuntimeId>() else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };

    {
        let mut cfg = shared.config.lock().unwrap();
        if let Some(expected_rev) = body.get("ifRevision").and_then(Value::as_u64) {
            if expected_rev != cfg.runtime_preferences_revision {
                return session.send_rejected(shared, sender, cmd_id, "stale_revision");
            }
        }
        if enabled {
            cfg.disabled_runtimes.retain(|r| r != runtime.as_str());
        } else if !cfg.disabled_runtimes.iter().any(|r| r == runtime.as_str()) {
            cfg.disabled_runtimes.push(runtime.as_str().to_owned());
            cfg.disabled_runtimes.sort();
        }
        cfg.runtime_preferences_revision += 1;
        if let Err(err) = save_config(&shared.paths, &cfg) {
            warn!(error = %err, "failed to persist machine_runtime_set");
            return session.send_rejected(shared, sender, cmd_id, "unavailable");
        }
    }

    let _ = session.publish_discovery(shared, false).await;
    // The other relay sessions of this machine publish it too.
    shared.discovery_notify.notify_one();
    session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
}

async fn handle_machine_usage_consent_set(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    if let Err(code) = check_optional_expiry(body) {
        return session.send_rejected(shared, sender, cmd_id, code);
    }
    let Some(raw_allowed) = body.get("allowedRuntimes").and_then(Value::as_array) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    if raw_allowed.len() > 16 {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    let mut allowed: Vec<String> = Vec::with_capacity(raw_allowed.len());
    for entry in raw_allowed {
        let Some(rt_str) = entry.as_str() else {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        };
        let Ok(rt) = rt_str.parse::<RuntimeId>() else {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        };
        let canonical = rt.as_str().to_owned();
        if allowed.contains(&canonical) {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        }
        allowed.push(canonical);
    }
    allowed.sort();

    let known = shared.cached_runtimes.lock().unwrap().clone();
    let any_allowed = {
        let mut cfg = shared.config.lock().unwrap();
        let current = cfg.usage_consent_state();
        if let Some(expected_rev) = body.get("ifRevision").and_then(Value::as_u64) {
            if expected_rev != current.revision {
                return session.send_rejected(shared, sender, cmd_id, "stale_revision");
            }
        }
        cfg.usage_consent = Some(current.choose(allowed, |id| known.iter().find(|rt| rt.id == id).is_none_or(|rt| rt.installed)));
        if let Err(err) = save_config(&shared.paths, &cfg) {
            warn!(error = %err, "failed to persist machine_usage_consent_set");
            return session.send_rejected(shared, sender, cmd_id, "unavailable");
        }
        cfg.has_any_usage_allowed()
    };

    // Immediately drop stale cached usage/turn data so revoked agents disappear at once.
    *shared.cached_local_usage.lock().unwrap() = None;
    shared.cached_active_accounts.lock().unwrap().clear();
    shared.cached_live_limits.lock().unwrap().clear();
    shared.cached_runtime_turn_usage.lock().unwrap().clear();
    *shared.usage_last_scanned_at.lock().unwrap() = None;
    *shared.usage_import_status.lock().unwrap() = UsageImportStatus::Idle;

    if any_allowed && !session.disable_background_probes {
        let shared_scan = Arc::clone(shared);
        tokio::spawn(async move {
            let _ = crate::engine::ensure_usage_history_scanned(shared_scan, 0).await;
        });
        spawn_background_runtime_probes(Arc::clone(shared), true);
    }

    let _ = session.publish_discovery(shared, false).await;
    shared.discovery_notify.notify_one();
    session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
}

async fn handle_machine_task_policy_set(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    if let Err(code) = check_optional_expiry(body) {
        return session.send_rejected(shared, sender, cmd_id, code);
    }
    let Some(patch) = body.get("patch").and_then(Value::as_object) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    if patch.is_empty() {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }

    let mut new_auto_accept: Option<bool> = None;
    let mut new_cap: Option<PermissionMode> = None;
    let mut new_default_decision: Option<String> = None;
    let mut new_projects: Option<Option<Vec<String>>> = None;
    let mut new_peer_policy: Option<(String, String)> = None;
    {
        let mut cfg = shared.config.lock().unwrap();
        if let Some(expected_rev) = body.get("ifRevision").and_then(Value::as_u64) {
            if expected_rev != cfg.task_policy_revision {
                return session.send_rejected(shared, sender, cmd_id, "stale_revision");
            }
        }

        let mut applied_any = false;
        if let Some(cap_val) = patch.get("cap") {
            let Some(cap_str) = cap_val.as_str() else {
                return session.send_rejected(shared, sender, cmd_id, "invalid");
            };
            let Ok(cap_mode) = parse_permission_mode_strict(cap_str) else {
                return session.send_rejected(shared, sender, cmd_id, "invalid");
            };
            cfg.task_approval_cap = Some(cap_mode);
            new_cap = Some(cap_mode);
            applied_any = true;
        }
        if let Some(def_val) = patch.get("default") {
            let Some(def_obj) = def_val.as_object() else {
                return session.send_rejected(shared, sender, cmd_id, "invalid");
            };
            if let Some(dec_val) = def_obj.get("decision") {
                let Some(dec) = dec_val.as_str() else {
                    return session.send_rejected(shared, sender, cmd_id, "invalid");
                };
                if !matches!(dec, "accept" | "ask" | "reject") {
                    return session.send_rejected(shared, sender, cmd_id, "invalid");
                }
                let auto = dec == "accept";
                cfg.trusted_auto_accept = auto;
                cfg.task_policy_default_decision = Some(dec.to_owned());
                new_auto_accept = Some(auto);
                new_default_decision = Some(dec.to_owned());
                applied_any = true;
            }
            if let Some(proj_val) = def_obj.get("projects") {
                if proj_val.as_str() == Some("all") {
                    cfg.task_policy_projects = None;
                    new_projects = Some(None);
                    applied_any = true;
                } else if let Some(arr) = proj_val.as_array() {
                    let mut ids = Vec::with_capacity(arr.len());
                    for entry in arr {
                        let Some(pid) = entry.as_str().filter(|s| is_project_id(s)) else {
                            return session.send_rejected(shared, sender, cmd_id, "invalid");
                        };
                        if !ids.iter().any(|x| x == pid) {
                            ids.push(pid.to_owned());
                        }
                    }
                    cfg.task_policy_projects = Some(ids.clone());
                    new_projects = Some(Some(ids));
                    applied_any = true;
                } else {
                    return session.send_rejected(shared, sender, cmd_id, "invalid");
                }
            }
        }
        if let Some(peer_val) = patch.get("peer") {
            let Some(peer_obj) = peer_val.as_object() else {
                return session.send_rejected(shared, sender, cmd_id, "invalid");
            };
            let Some(source) = peer_obj
                .get("source")
                .and_then(Value::as_str)
                .filter(|s| is_device_id(s))
            else {
                return session.send_rejected(shared, sender, cmd_id, "invalid");
            };
            let Some(dec) = peer_obj
                .get("decision")
                .and_then(Value::as_str)
                .filter(|s| matches!(*s, "accept" | "ask" | "reject" | "default"))
            else {
                return session.send_rejected(shared, sender, cmd_id, "invalid");
            };
            // Only the default rule covers this machine's own tasks.
            if source == shared.identity.device && dec != "default" {
                return session.send_rejected(shared, sender, cmd_id, "invalid");
            }
            // `default` forgets the machine's own rule.
            if dec == "default" {
                cfg.task_policy_peers.retain(|p| p.source != source);
            } else if let Some(existing) = cfg.task_policy_peers.iter_mut().find(|p| p.source == source) {
                existing.decision = dec.to_owned();
            } else {
                cfg.task_policy_peers.push(TaskPolicyPeer {
                    source: source.to_owned(),
                    decision: dec.to_owned(),
                });
            }
            cfg.task_policy_peers
                .sort_by(|a, b| a.source.cmp(&b.source));
            new_peer_policy = Some((source.to_owned(), dec.to_owned()));
            applied_any = true;
        }

        if !applied_any {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        }
        cfg.task_policy_revision += 1;
        if let Err(err) = save_config(&shared.paths, &cfg) {
            warn!(error = %err, "failed to persist machine_task_policy_set");
            return session.send_rejected(shared, sender, cmd_id, "unavailable");
        }
    }

    if let Some(orch) = shared.current_orchestrator() {
        if let Some(auto) = new_auto_accept {
            orch.set_trusted_auto_accept(auto);
        }
        if let Some(cap_mode) = new_cap {
            orch.set_task_approval_cap(cap_mode);
        }
        if let Some(def_dec) = new_default_decision {
            orch.set_default_decision(Some(def_dec));
        }
        if let Some(projs) = new_projects {
            orch.set_allowed_projects(projs);
        }
        if let Some((source, dec)) = new_peer_policy {
            if dec == "default" {
                orch.clear_peer_decision(&source);
            } else {
                orch.set_peer_decision(source, dec);
            }
        }
    }

    let _ = session.publish_discovery(shared, false).await;
    shared.discovery_notify.notify_one();
    session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
}

// ---------------------------------------------------------------------------
// Subtask Orchestration Client & Peer Ops
// ---------------------------------------------------------------------------

const TASK_SPAWN_MAX_TEXT_BYTES: usize = 256 * 1024;

fn is_wire_task_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

fn is_valid_attempt_for_task(task: &str, attempt: &str) -> bool {
    is_wire_task_id(task)
        && is_wire_task_id(attempt)
        && attempt.len() > task.len() + 1
        && attempt.starts_with(task)
        && attempt.as_bytes()[task.len()] == b'.'
}

fn strip_ckpt_from_body(body: &Value) -> Value {
    match body.as_object() {
        Some(map) => {
            let mut out = map.clone();
            out.remove("ckpt");
            Value::Object(out)
        }
        None => body.clone(),
    }
}

pub(crate) fn target_policy_for_source(
    cfg: &crate::config::BosunConfig,
    self_device: &str,
    source: &str,
) -> &'static str {
    if source == self_device {
        return "accept";
    }
    if let Some(peer) = cfg.task_policy_peers.iter().find(|p| p.source == source) {
        return match peer.decision.as_str() {
            "accept" => "accept",
            "reject" => "reject",
            _ => "ask",
        };
    }
    cfg.effective_task_policy_decision()
}

fn is_canonical_task_spawn(body: &Value) -> bool {
    let Some(obj) = body.as_object() else {
        return false;
    };
    obj.contains_key("childKey")
        || (obj.contains_key("text")
            && !obj.contains_key("prompt")
            && obj.contains_key("task")
            && obj.contains_key("attempt"))
}

fn launch_admitted_incoming_task(
    session: &EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    orch: &crate::orchestration::Orchestrator,
    entry: &mut IncomingTargetTask,
) -> Result<(), &'static str> {
    let worktree = match entry.workspace.as_deref() {
        Some("worktree") => Some(
            crate::task_queue::create_worktree(shared, &entry.project, &entry.child_key.thread, entry.base.as_deref())
                .map_err(|(code, message)| {
                    warn!(task = %entry.task, %message, "incoming task has no worktree");
                    code
                })?,
        ),
        _ => None,
    };
    provision_child_thread_for_subtask(
        shared,
        &ChildThreadProvisionInput {
            account: &session.account,
            list: Some(&session.list),
            task_id: &entry.task,
            attempt_id: &entry.attempt,
            parent_thread: &entry.parent_thread,
            child_thread: &entry.child_key.thread,
            tnonce: Some(&entry.child_key.nonce),
            project: &entry.project,
            runtime: entry.runtime,
            mode: entry.effective_mode,
            model: entry.model.as_deref(),
            effort: entry.effort.as_deref(),
            prompt: &entry.text,
            thread_key: Some(entry.child_key.secret),
            key_id: Some(&entry.child_key.key_id),
            route_override: Some(entry.route),
        },
    )?;
    if let Some(ref context) = entry.context {
        crate::project_context::save_snapshot(shared, &entry.child_key.thread, context);
    }
    if let Some(handoff) = entry.handoff.take() {
        crate::task_carry::put(shared, &entry.attempt, &handoff);
    }

    if let Some(path) = worktree {
        crate::task_integration::base_used(shared, &entry.project, entry.base.as_deref());
        crate::task_queue::use_worktree(shared, &entry.child_key.thread, path);
    }

    let now_ms = Utc::now().timestamp_millis();
    let item = format!("itm_first_{}", entry.attempt);
    let _ = shared.emit_thread_record(
        &entry.child_key.thread,
        &RecordBody {
            item: item.clone(),
            kind: "user_message".to_owned(),
            run: None,
            ts: now_ms,
            status: "completed".to_owned(),
            data: json!({
                "text": entry.text,
                "origin": "agent",
                "from": entry.parent_thread,
                "refs": crate::task_refs::to_json(&entry.refs),
                "attachments": entry.attachments,
            }),
            native: None,
        },
    );

    let spawn_req = TaskSpawnRequest {
        task_id: entry.task.clone(),
        attempt_id: entry.attempt.clone(),
        parent_thread: entry.parent_thread.clone(),
        child_thread: entry.child_key.thread.clone(),
        source_account: session.account.clone(),
        source_machine: entry.source.clone(),
        target_machine: shared.identity.device.clone(),
        project: entry.project.clone(),
        runtime: entry.runtime,
        mode: entry.effective_mode,
        model: entry.model.clone(),
        effort: entry.effort.clone(),
        prompt: entry.text.clone(),
        peers: Vec::new(),
        depends_on: Vec::new(),
        created_at: now_ms,
        not_after_ms: None,
    };
    let mut record = orch
        .register_authorized_spawn(spawn_req)
        .map_err(|_| "unavailable")?;
    if record.state == TaskState::PendingPolicy {
        record = orch.transition_task(&entry.task, TaskState::Accepted).map_err(|_| "unavailable")?;
    }
    // An earlier process stopped between accepting the task and queueing it.
    if record.state.is_ended() {
        return Err("daemon_restarted");
    }
    emit_task_card_if_tracked(shared, orch, &record);

    let ack = json!({
        "op": "task_ack",
        "task": entry.task,
        "attempt": entry.attempt,
        "state": "accepted",
    });
    entry.state = TaskState::Accepted;
    entry.outcome_ack = Some(ack.clone());
    // Before the child can start, so a repeated spawn finds it.
    shared.put_incoming_task(entry.clone());
    shared.send_task_ack_to_source(entry.route, &entry.source, &ack);

    let mut payload = json!({
        "text": entry.text,
        "taskId": entry.task,
        "attemptId": entry.attempt,
        "runtime": entry.runtime.as_str(),
        "refs": crate::task_refs::to_json(&entry.refs),
    });
    crate::task_attachments::attach(&mut payload, &item, &entry.attachments, None);
    if let Some(ref m) = entry.model {
        payload["model"] = json!(m);
    }
    if let Some(ref e) = entry.effort {
        payload["effort"] = json!(e);
    }
    if queue_engine
        .enqueue(&entry.child_key.thread, &payload, QueueVia::Agent)
        .is_err()
    {
        return Err("unavailable");
    }
    shared.task_wait_notify.notify_waiters();
    Ok(())
}

fn handle_canonical_task_spawn(
    session: &mut EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    orch: &crate::orchestration::Orchestrator,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    if sender.role != DeviceRole::Machine {
        return session.send_rejected(shared, sender, cmd_id, "denied");
    }
    let Some(obj) = body.as_object() else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(task) = obj.get("task").and_then(Value::as_str).filter(|s| is_wire_task_id(s)) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(attempt) = obj
        .get("attempt")
        .and_then(Value::as_str)
        .filter(|s| is_valid_attempt_for_task(task, s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(parent_thread) = obj
        .get("parentThread")
        .and_then(Value::as_str)
        .filter(|s| is_wire_task_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(_parent_run) = obj
        .get("parentRun")
        .and_then(Value::as_str)
        .filter(|s| is_wire_task_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(target) = obj.get("target").and_then(Value::as_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    if target != shared.identity.device {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    let Some(project) = obj
        .get("project")
        .and_then(Value::as_str)
        .filter(|s| is_wire_task_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(runtime_str) = obj
        .get("runtime")
        .and_then(Value::as_str)
        .filter(|s| is_wire_task_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(text) = obj.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    if text.len() > TASK_SPAWN_MAX_TEXT_BYTES {
        return session.send_rejected(shared, sender, cmd_id, "too_large");
    }
    let Some(not_after) = obj.get("notAfter").and_then(Value::as_i64).filter(|&n| n >= 0) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(mode_str) = obj.get("mode").and_then(Value::as_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Ok(requested_mode) = parse_permission_mode_strict(mode_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(refs_val) = obj.get("refs").and_then(Value::as_array) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    for r in refs_val {
        let Some(ro) = r.as_object() else {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        };
        if ro.get("ref").and_then(Value::as_str).is_none_or(|s| !is_wire_task_id(s)) {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        }
    }
    let refs = match crate::task_refs::from_wire(&obj["refs"], parent_thread, &sender.device) {
        Ok(refs) => refs,
        Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
    };
    let Some(atts_val) = obj.get("attachments").and_then(Value::as_array) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let attachments = match crate::thread_ops::parse_attachment_metas(atts_val) {
        Ok(attachments) => attachments,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };

    let workspace = match obj.get("workspace") {
        None => None,
        Some(Value::String(s)) if matches!(s.as_str(), "shared" | "worktree") => Some(s.clone()),
        Some(_) => return session.send_rejected(shared, sender, cmd_id, "invalid"),
    };
    if obj.contains_key("worktree") {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    let base = match obj.get("base") {
        None => None,
        Some(Value::String(s))
            if workspace.as_deref() == Some("worktree")
                && !s.is_empty()
                && s.len() <= 1024
                && !s.contains('\0') =>
        {
            Some(s.clone())
        }
        Some(_) => return session.send_rejected(shared, sender, cmd_id, "invalid"),
    };

    // Strict canonical `childKey` validation (`acceptChildKey`).
    let Some(ck) = obj.get("childKey").and_then(Value::as_object) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    if ck.len() != 4 {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    let Some(ck_thread) = ck.get("thread").and_then(Value::as_str).filter(|s| is_wire_task_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(ck_nonce) = ck.get("nonce").and_then(Value::as_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(ck_key) = ck.get("key").and_then(Value::as_str).filter(|s| is_key_id(s)) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(ck_secret_str) = ck.get("secret").and_then(Value::as_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Ok(nonce_bytes) = from_b64u(ck_nonce) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Ok(secret_vec) = from_b64u(ck_secret_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    if nonce_bytes.len() != 16 || secret_vec.len() != 32 {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    let mut secret_arr = [0u8; 32];
    secret_arr.copy_from_slice(&secret_vec);
    if thread_id_of(&session.account, &shared.identity.device, ck_nonce)
        .ok()
        .as_deref()
        != Some(ck_thread)
    {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }

    let model = obj
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let effort = match obj.get("effort") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        Some(Value::String(s)) => {
            if parse_model_effort(s.trim()).is_err() {
                return session.send_rejected(shared, sender, cmd_id, "invalid");
            }
            Some(s.trim().to_owned())
        }
        Some(_) => return session.send_rejected(shared, sender, cmd_id, "invalid"),
    };
    let profile = match obj.get("profile") {
        None => None,
        Some(Value::String(s)) if is_wire_task_id(s) => Some(s.clone()),
        Some(_) => return session.send_rejected(shared, sender, cmd_id, "invalid"),
    };

    let context = match obj.get("context").map(crate::project_context::ProjectContext::parse_snapshot) {
        None => None,
        Some(Ok(context)) => Some(context),
        Some(Err(err)) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };

    let wire_without_ckpt = strip_ckpt_from_body(body);
    let Ok(spawn_digest) = command_digest(&wire_without_ckpt) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };

    // Idempotent replay or conflict check on `attempt`.
    let known = shared.incoming_target_tasks.lock().unwrap().get(attempt).cloned();
    if let Some(existing) = known {
        if existing.source == sender.device
            && existing.task == task
            && (existing.workspace != workspace || existing.base != base)
        {
            return session.send_rejected(shared, sender, cmd_id, "thread_exists");
        }
        if existing.task != task
            || existing.source != sender.device
            || existing.spawn_digest != spawn_digest
        {
            return session.send_rejected(shared, sender, cmd_id, "stale_task");
        }
        if let Some(ref ack) = existing.outcome_ack {
            shared.send_task_ack_to_source(session.route, &existing.source, ack);
        }
        let disp = if existing.state == TaskState::Requested {
            "queued"
        } else {
            "applied"
        };
        return session.send_accepted(shared, sender, cmd_id, disp, Map::new());
    }

    let now_ms = Utc::now().timestamp_millis();
    let child_key = ChildThreadKeyMaterial {
        thread: ck_thread.to_owned(),
        nonce: ck_nonce.to_owned(),
        key_id: ck_key.to_owned(),
        secret: secret_arr,
    };

    let record_refusal_and_ack = |reason: &str, runtime_fallback: RuntimeId| {
        let ack = json!({
            "op": "task_ack",
            "task": task,
            "attempt": attempt,
            "state": "not_started",
            "reason": reason,
        });
        shared.put_incoming_task(IncomingTargetTask {
            task: task.to_owned(),
            attempt: attempt.to_owned(),
            source: sender.device.clone(),
            parent_thread: parent_thread.to_owned(),
            project: project.to_owned(),
            runtime: runtime_fallback,
            effective_mode: requested_mode,
            model: model.clone(),
            effort: effort.clone(),
            workspace: workspace.clone(),
            base: base.clone(),
            profile: profile.clone(),
            context: context.clone(),
            attachments: Vec::new(),
            handoff: None,
            text: text.to_owned(),
            child_key: child_key.clone(),
            spawn_digest: spawn_digest.clone(),
            state: TaskState::NotStarted,
            outcome_ack: Some(ack.clone()),
            request_id: None,
            inbox_thread: None,
            refs: Vec::new(),
            request_card_data: None,
            expires_at: not_after,
            policy_revision: 0,
            route: session.route,
        });
        shared.send_task_ack_to_source(session.route, &sender.device, &ack);
        session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
    };

    // Version / schema check.
    if obj.contains_key("exactStart") {
        return record_refusal_and_ack("invalid_schema", RuntimeId::Codex);
    }
    if let Some(ver) = obj.get("orchestrationVersion") {
        if !matches!(ver.as_u64(), Some(1 | 2 | 3)) {
            return record_refusal_and_ack("invalid_schema", RuntimeId::Codex);
        }
    }

    if let Some(schema) = obj.get("returns") {
        if profile.is_some() || crate::task_schema::ResultSchema::new(schema).is_err() {
            return record_refusal_and_ack("invalid_schema", RuntimeId::Codex);
        }
    }

    let handoff = match obj.get("handoff").map(|value| crate::task_carry::from_wire(value, task, attempt)) {
        None => None,
        Some(Ok(handoff)) => Some(handoff),
        Some(Err(reason)) => return record_refusal_and_ack(reason, RuntimeId::Codex),
    };

    if not_after <= now_ms {
        return record_refusal_and_ack("expired", RuntimeId::Codex);
    }

    let Ok(runtime) = runtime_str.parse::<RuntimeId>() else {
        return record_refusal_and_ack("runtime_not_allowed", RuntimeId::Codex);
    };

    // Target policy, project, runtime, profile, and strict permission narrowing (NO widening!).
    let cfg = shared.config.lock().unwrap().clone();
    let policy_decision = target_policy_for_source(&cfg, &shared.identity.device, &sender.device);
    if !cfg.allow_child_spawn.unwrap_or(true) || policy_decision == "reject" {
        return record_refusal_and_ack("policy_rejected", runtime);
    }
    if shared.projects.resolve(project).is_none() {
        return record_refusal_and_ack("project_not_allowed", runtime);
    }
    if let Some(ref allowed_projects) = cfg.task_policy_projects {
        if !allowed_projects.iter().any(|p| p == project) {
            return record_refusal_and_ack("project_not_allowed", runtime);
        }
    }
    if cfg.runtimes_off().iter().any(|d| d == runtime.as_str()) {
        return record_refusal_and_ack("runtime_not_allowed", runtime);
    }
    let cached_runtimes = shared.cached_runtimes.lock().unwrap().clone();
    if !cached_runtimes.is_empty()
        && !cached_runtimes
            .iter()
            .any(|rt| rt.id == runtime && rt.installed)
    {
        return record_refusal_and_ack("runtime_not_allowed", runtime);
    }

    let expected_profile = profile_for_runtime(runtime);
    let mut cap = PermissionMode::strictest(
        cfg.task_approval_cap.unwrap_or(PermissionMode::Auto),
        shared.permissions.mode_cap(),
    );
    if expected_profile.is_some() || profile.is_some() {
        cap = PermissionMode::strictest(cap, mode_cap_for_runtime(runtime));
        if expected_profile != profile.as_deref()
            || !runtime_offers_mode(runtime, requested_mode)
            || cap == PermissionMode::ReadOnly
        {
            return record_refusal_and_ack("runtime_not_allowed", runtime);
        }
    }
    let effective_mode = PermissionMode::strictest(requested_mode, cap);

    // The same for every runtime: where the parent's mode asks, its person was asked on the machine that sent this.
    let must_ask = policy_decision == "ask";

    crate::task_refs::share(shared, &child_key.thread, refs.iter().cloned());
    if let Some(schema) = obj.get("returns") {
        let contract = crate::task_outcome::Contract::new(schema.clone());
        crate::task_outcome::put_contract(shared, attempt, &contract);
    }
    let mut entry = IncomingTargetTask {
        task: task.to_owned(),
        attempt: attempt.to_owned(),
        source: sender.device.clone(),
        parent_thread: parent_thread.to_owned(),
        project: project.to_owned(),
        runtime,
        effective_mode,
        model: model.clone(),
        effort: effort.clone(),
        workspace: workspace.clone(),
        base: base.clone(),
        profile: profile.clone(),
        context: context.clone(),
        attachments,
        handoff,
        text: text.to_owned(),
        child_key: child_key.clone(),
        spawn_digest: spawn_digest.clone(),
        state: TaskState::Requested,
        outcome_ack: None,
        request_id: None,
        inbox_thread: None,
        refs: refs.iter().map(|(id, _)| id.clone()).collect(),
        request_card_data: None,
        expires_at: not_after.min(now_ms + crate::task_ask::REQUEST_MAX_TTL_MS),
        policy_revision: cfg.task_policy_revision,
        route: session.route,
    };

    if must_ask {
        let Ok(inbox_thread) = shared.ensure_incoming_tasks_thread(session) else {
            return session.send_rejected(shared, sender, cmd_id, "unavailable");
        };
        if let Err(reason) = crate::task_ask::offer(shared, inbox_thread, entry) {
            return session.send_rejected(shared, sender, cmd_id, reason);
        }
        return session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
    }

    match launch_admitted_incoming_task(session, shared, queue_engine, orch, &mut entry) {
        Ok(()) => {
            session.send_accepted(shared, sender, cmd_id, "queued", Map::new());
        }
        Err(reason) => {
            record_refusal_and_ack(reason, runtime);
        }
    }
}

/// Client spawns can be redelivered under a new command ID after reconnect.
/// Check the logical attempt before provisioning keys, writing a card or queueing work.
fn check_client_spawn<'a>(
    request: &TaskSpawnRequest,
    local_machine: &str,
    disabled: &[String],
    current_attempt: Option<&str>,
    restored_parents: impl Iterator<Item = &'a Value>,
) -> Result<(), &'static str> {
    let local = request.target_machine == local_machine;
    if local && disabled.iter().any(|rt| rt == request.runtime.as_str()) {
        return Err("runtime_unavailable");
    }
    let mut parents = restored_parents;
    if current_attempt == Some(request.attempt_id.as_str())
        || (local && parents.any(|parent| {
            parent["task"].as_str() == Some(request.task_id.as_str())
                && parent["attempt"].as_str() == Some(request.attempt_id.as_str())
        }))
    {
        return Err("stale_attempt");
    }
    Ok(())
}

fn handle_task_spawn(
    session: &mut EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let Some(orch) = shared.current_orchestrator() else {
        return session.send_rejected(shared, sender, cmd_id, "unavailable");
    };
    if is_canonical_task_spawn(body) {
        return handle_canonical_task_spawn(
            session,
            shared,
            queue_engine,
            &orch,
            sender,
            cmd_id,
            body,
        );
    }
    // Another machine asks in the signed form above, which carries what §8.6 checks.
    if sender.role == DeviceRole::Machine {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    let Some(runtime_str) = body.get("runtime").and_then(Value::as_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Ok(runtime) = runtime_str.parse::<RuntimeId>() else {
        return session.send_rejected(shared, sender, cmd_id, "unsupported_target");
    };
    let Some(prompt) = body
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };

    let task_id = body
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| repeats::task_id(&sender.device, cmd_id));
    let attempt_id = body
        .get("attemptId")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{task_id}.a1"));
    let parent_thread = body
        .get("parentThread")
        .and_then(Value::as_str)
        .unwrap_or(crate::engine::NO_PARENT_THREAD)
        .to_owned();
    let (child_thread, child_tnonce) = match body.get("childThread").and_then(Value::as_str) {
        Some(explicit) if !explicit.is_empty() => {
            let matching_nonce = body
                .get("nonce")
                .and_then(Value::as_str)
                .filter(|n| {
                    thread_id_of(&session.account, &shared.identity.device, n)
                        .is_ok_and(|derived| derived == explicit)
                })
                .map(str::to_owned);
            (explicit.to_owned(), matching_nonce)
        }
        _ => {
            let tnonce = b64u(&random_bytes::<16>());
            let derived = thread_id_of(&session.account, &shared.identity.device, &tnonce)
                .unwrap_or_else(|_| gen_id("thr"));
            (derived, Some(tnonce))
        }
    };
    let target_machine = body
        .get("targetMachine")
        .and_then(Value::as_str)
        .unwrap_or(&shared.identity.device)
        .to_owned();
    // Only an agent's own tools send work to another machine, in the signed form with a key for the child.
    if target_machine != shared.identity.device {
        return session.send_rejected(shared, sender, cmd_id, "unsupported_target");
    }
    let project = body
        .get("project")
        .and_then(Value::as_str)
        .unwrap_or(crate::engine::NO_PROJECT)
        .to_owned();
    let mode = body
        .get("mode")
        .and_then(Value::as_str)
        .and_then(|s| parse_permission_mode_strict(s).ok())
        .unwrap_or(PermissionMode::AutoEdit);
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let effort = match body.get("effort") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        Some(Value::String(s)) => {
            if parse_model_effort(s.trim()).is_err() {
                return session.send_rejected(shared, sender, cmd_id, "unsupported_setting");
            }
            Some(s.trim().to_owned())
        }
        Some(_) => return session.send_rejected(shared, sender, cmd_id, "unsupported_setting"),
    };
    let peers: Vec<String> = body
        .get("peers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let depends_on: Vec<String> = body
        .get("dependsOn")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let not_after_ms = body.get("notAfter").and_then(Value::as_i64);

    let req = TaskSpawnRequest {
        task_id: task_id.clone(),
        attempt_id: attempt_id.clone(),
        parent_thread: parent_thread.clone(),
        child_thread: child_thread.clone(),
        source_account: session.account.clone(),
        source_machine: shared.identity.device.clone(),
        target_machine: target_machine.clone(),
        project: project.clone(),
        runtime,
        mode,
        model: model.clone(),
        effort: effort.clone(),
        prompt: prompt.to_owned(),
        peers,
        depends_on,
        created_at: Utc::now().timestamp_millis(),
        not_after_ms,
    };

    match orch.evaluate_spawn(&req) {
        crate::orchestration::SpawnPolicyDecision::Reject { reason } => {
            return session.send_rejected(shared, sender, cmd_id, &reason);
        }
        // A client cannot read or answer a request with other ids.
        crate::orchestration::SpawnPolicyDecision::AskApproval if !is_valid_attempt_for_task(&task_id, &attempt_id) => {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        }
        _ => {}
    }

    let its_task = shared.threads.lock().unwrap().get(&child_thread).and_then(|child| child.task_id.clone());
    if thread_exists(shared, &child_thread) && its_task.as_ref() != Some(&task_id) {
        return session.send_rejected(shared, sender, cmd_id, "thread_exists");
    }

    let disabled = shared.config.lock().unwrap().runtimes_off();
    let current = orch.get_task(&task_id);
    let already_exists = current.is_some();
    let admission = {
        // Child headers are restored from signed grants even when the in-memory
        // orchestrator was recreated, or has already advanced to another attempt.
        let threads = shared.threads.lock().unwrap();
        let parents = threads.values()
            .filter(|st| st.task_id.as_deref() == Some(task_id.as_str()))
            .filter_map(|st| st.last_header.as_ref())
            // The header of a task without a parent thread names the attempt itself.
            .map(|header| header.data.get("parent").unwrap_or(&header.data));
        check_client_spawn(
            &req,
            &shared.identity.device,
            &disabled,
            current.as_ref().map(|t| t.attempt_id.as_str()),
            parents,
        )
    };
    if let Err(reason) = admission {
        return session.send_rejected(shared, sender, cmd_id, reason);
    }

    if target_machine == shared.identity.device && !already_exists {
        if let Err(reason) = provision_child_thread_for_subtask(
            shared,
            &ChildThreadProvisionInput {
                account: &session.account,
                list: Some(&session.list),
                task_id: &task_id,
                attempt_id: &attempt_id,
                parent_thread: &parent_thread,
                child_thread: &child_thread,
                tnonce: child_tnonce.as_deref(),
                project: &project,
                runtime,
                mode,
                model: model.as_deref(),
                effort: effort.as_deref(),
                prompt,
                thread_key: None,
                key_id: None,
                route_override: None,
            },
        ) {
            return session.send_rejected(shared, sender, cmd_id, reason);
        }
    }

    let spawned = orch.handle_spawn(req.clone());
    if matches!(spawned, Ok((crate::orchestration::SpawnPolicyDecision::AskApproval, _))) {
        let inbox = shared.ensure_incoming_tasks_thread(session);
        if let Err(reason) = crate::task_ask::offer_spawn(shared, &orch, inbox, &req) {
            return session.send_rejected(shared, sender, cmd_id, reason);
        }
    }
    match spawned {
        Ok((decision, Some(record))) => {
            emit_task_card_if_tracked(shared, &orch, &record);
            let _ = queue_engine;
            shared.task_wait_notify.notify_waiters();
            let mut extra = Map::new();
            extra.insert("decision".into(), json!(decision));
            extra.insert("task".into(), json!(record));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Ok((crate::orchestration::SpawnPolicyDecision::Reject { reason }, None)) => {
            session.send_rejected(shared, sender, cmd_id, &reason);
        }
        Ok((_, None)) => session.send_rejected(shared, sender, cmd_id, "policy_rejected"),
        Err(_) => session.send_rejected(shared, sender, cmd_id, "unavailable"),
    }
}

/// Client-only `op: "task_decide"` accepting or declining a pending target intake request
/// (`packages/protocol/src/task-policy.ts:parseTaskPolicyResult`).
async fn handle_task_decide(
    session: &mut EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let Some(orch) = shared.current_orchestrator() else {
        return session.send_rejected(shared, sender, cmd_id, "unavailable");
    };
    let Some(obj) = body.as_object() else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let allowed_keys = [
        "op",
        "task",
        "attempt",
        "request",
        "spawnDigest",
        "decision",
        "remember",
        "profile",
        "ckpt",
    ];
    if obj.keys().any(|k| !allowed_keys.contains(&k.as_str())) {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    let Some(task) = obj.get("task").and_then(Value::as_str).filter(|s| is_wire_task_id(s)) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(attempt) = obj
        .get("attempt")
        .and_then(Value::as_str)
        .filter(|s| is_valid_attempt_for_task(task, s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(request) = obj
        .get("request")
        .and_then(Value::as_str)
        .filter(|s| is_wire_task_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(spawn_digest) = obj
        .get("spawnDigest")
        .and_then(Value::as_str)
        .filter(|s| is_spawn_digest(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(decision) = obj
        .get("decision")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "accept" | "decline"))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let remember = match obj.get("remember") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return session.send_rejected(shared, sender, cmd_id, "invalid"),
    };
    let named_profile = match obj.get("profile") {
        None => None,
        Some(Value::String(s)) if is_wire_task_id(s) => Some(s.clone()),
        Some(_) => return session.send_rejected(shared, sender, cmd_id, "invalid"),
    };

    let Some(entry) = shared
        .incoming_target_tasks
        .lock()
        .unwrap()
        .get(attempt)
        .cloned()
    else {
        return session.send_rejected(shared, sender, cmd_id, "stale_task");
    };
    if entry.task != task || entry.request_id.as_deref() != Some(request) {
        return session.send_rejected(shared, sender, cmd_id, "stale_task");
    }

    let now_ms = Utc::now().timestamp_millis();
    if entry.expires_at <= now_ms || entry.state == TaskState::PendingPolicy {
        if let Some(reason) = crate::task_ask::close_if_over(shared, &entry) {
            return session.send_rejected(shared, sender, cmd_id, reason);
        }
    }

    let once_only = entry.profile.is_some() || entry.source == shared.identity.device;
    if named_profile != entry.profile || (once_only && remember == Some(true)) {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    if entry.state != TaskState::PendingPolicy || entry.spawn_digest != spawn_digest {
        return session.send_rejected(shared, sender, cmd_id, "stale_task");
    }
    if session
        .list
        .require_active(&entry.source, Some(DeviceRole::Machine))
        .is_err()
    {
        return session.send_rejected(shared, sender, cmd_id, "stale_task");
    }
    let Some(mut entry) = crate::task_ask::claim(shared, attempt) else {
        return session.send_rejected(shared, sender, cmd_id, "stale_task");
    };

    if let Some(reason) = crate::task_ask::refusal_now(shared, &entry).filter(|_| decision == "accept") {
        crate::task_ask::close_card(shared, &entry, "cancelled", json!({ "reason": "withdrawn" }));
        crate::task_ask::end(shared, entry, TaskState::NotStarted, Some(reason));
        return session.send_rejected(shared, sender, cmd_id, "stale_task");
    }

    // Optional standing peer policy update (`remember: true`, non-profile only).
    let (revision, remember_skipped, policy_updated) = {
        let mut cfg = shared.config.lock().unwrap();
        let current_rev = cfg.task_policy_revision;
        let skipped = remember == Some(true) && current_rev != entry.policy_revision;
        let should_update = remember == Some(true) && !skipped;
        if should_update {
            let new_dec = if decision == "accept" {
                "accept"
            } else {
                "reject"
            };
            if let Some(peer) = cfg
                .task_policy_peers
                .iter_mut()
                .find(|p| p.source == entry.source)
            {
                peer.decision = new_dec.to_owned();
            } else {
                cfg.task_policy_peers.push(TaskPolicyPeer {
                    source: entry.source.clone(),
                    decision: new_dec.to_owned(),
                });
            }
            cfg.task_policy_peers
                .sort_by(|a, b| a.source.cmp(&b.source));
            cfg.task_policy_revision += 1;
            let _ = save_config(&shared.paths, &cfg);
            orch.set_peer_decision(&entry.source, new_dec);
            (cfg.task_policy_revision, false, true)
        } else {
            (current_rev, skipped, false)
        }
    };

    if policy_updated {
        shared.discovery_notify.notify_one();
    }

    let decided = json!({ "decision": decision, "decidedBy": sender.device, "at": now_ms });
    crate::task_ask::close_card(shared, &entry, "completed", decided);

    let state_str = if decision == "accept" {
        if let Err(reason) =
            launch_admitted_incoming_task(session, shared, queue_engine, &orch, &mut entry)
        {
            crate::task_ask::end(shared, entry, TaskState::NotStarted, Some(reason));
            return session.send_rejected(shared, sender, cmd_id, reason);
        }
        "accepted"
    } else {
        crate::task_ask::end(shared, entry, TaskState::Declined, None);
        "declined"
    };

    let mut extra = Map::new();
    extra.insert("revision".into(), json!(revision));
    extra.insert("attempt".into(), json!(attempt));
    extra.insert("state".into(), json!(state_str));
    if remember_skipped {
        extra.insert("rememberSkipped".into(), json!(true));
    }
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

/// Client-only `op: "policy_set"` matching `packages/protocol/src/task-policy.ts`.
async fn handle_policy_set(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let Some(obj) = body.as_object() else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let allowed_keys = [
        "op",
        "source",
        "decision",
        "maxMode",
        "projects",
        "runtimes",
        "ifRevision",
        "profiles",
        "ckpt",
    ];
    if obj.keys().any(|k| !allowed_keys.contains(&k.as_str())) {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }
    let Some(source) = obj.get("source").and_then(Value::as_str).filter(|s| is_wire_task_id(s))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(decision) = obj
        .get("decision")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "accept" | "ask" | "reject"))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(max_mode_str) = obj
        .get("maxMode")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "read_only" | "approval_required" | "auto"))
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Ok(max_mode) = parse_permission_mode_strict(max_mode_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(if_revision) = obj.get("ifRevision").and_then(Value::as_u64) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    // Only the default rule covers this machine's own tasks.
    if source == shared.identity.device
        || (source != "default" && session.list.require_active(source, Some(DeviceRole::Machine)).is_err())
    {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    }

    let projects_opt = match obj.get("projects") {
        Some(Value::String(s)) if s == "all" => None,
        Some(Value::Array(arr)) => {
            let mut ids = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(pid) = item.as_str().filter(|s| is_project_id(s)) else {
                    return session.send_rejected(shared, sender, cmd_id, "invalid");
                };
                if shared.projects.resolve(pid).is_none() {
                    return session.send_rejected(shared, sender, cmd_id, "invalid");
                }
                if !ids.iter().any(|x| x == pid) {
                    ids.push(pid.to_owned());
                }
            }
            Some(ids)
        }
        _ => return session.send_rejected(shared, sender, cmd_id, "invalid"),
    };

    match obj.get("runtimes") {
        Some(Value::String(s)) if s == "all" => {}
        Some(Value::Array(arr)) => {
            for item in arr {
                if item
                    .as_str()
                    .and_then(|s| s.parse::<RuntimeId>().ok())
                    .is_none()
                {
                    return session.send_rejected(shared, sender, cmd_id, "invalid");
                }
            }
        }
        _ => return session.send_rejected(shared, sender, cmd_id, "invalid"),
    }

    let (new_revision, new_auto_accept, new_projects) = {
        let mut cfg = shared.config.lock().unwrap();
        if if_revision != cfg.task_policy_revision {
            return session.send_rejected(shared, sender, cmd_id, "stale_revision");
        }
        let mut auto_opt = None;
        let mut projects_updated = None;
        if source == "default" {
            let auto = decision == "accept";
            cfg.trusted_auto_accept = auto;
            cfg.task_policy_default_decision = Some(decision.to_owned());
            cfg.task_approval_cap = Some(max_mode);
            cfg.task_policy_projects = projects_opt.clone();
            auto_opt = Some(auto);
            projects_updated = Some(projects_opt);
        } else {
            if let Some(peer) = cfg.task_policy_peers.iter_mut().find(|p| p.source == source) {
                peer.decision = decision.to_owned();
            } else {
                cfg.task_policy_peers.push(TaskPolicyPeer {
                    source: source.to_owned(),
                    decision: decision.to_owned(),
                });
            }
            cfg.task_policy_peers
                .sort_by(|a, b| a.source.cmp(&b.source));
        }
        cfg.task_policy_revision += 1;
        if save_config(&shared.paths, &cfg).is_err() {
            return session.send_rejected(shared, sender, cmd_id, "unavailable");
        }
        (cfg.task_policy_revision, auto_opt, projects_updated)
    };

    if let Some(orch) = shared.current_orchestrator() {
        if let Some(auto) = new_auto_accept {
            orch.set_trusted_auto_accept(auto);
            orch.set_task_approval_cap(max_mode);
            orch.set_default_decision(Some(decision.to_owned()));
            if let Some(projs) = new_projects {
                orch.set_allowed_projects(projs);
            }
        } else {
            orch.set_peer_decision(source, decision);
        }
    }
    let _ = session.publish_discovery(shared, false).await;

    let mut extra = Map::new();
    extra.insert("revision".into(), json!(new_revision));
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

/// Processes a peer machine's `command_result` reply to one of this machine's commands.
/// Never emits a `command_result` reply back (prevents reply loops).
fn handle_inbound_command_result(
    session: &EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    if sender.role != DeviceRole::Machine {
        return;
    }
    let Some(reply_to) = body.get("replyTo").and_then(Value::as_str) else {
        return;
    };
    // Verify derived §5.5 result command ID matches `(self -> target, replyTo)`.
    if result_command_id(&shared.identity.device, &sender.device, reply_to)
        .ok()
        .as_deref()
        != Some(cmd_id)
    {
        return;
    }
    crate::peer_commands::settle(shared, &sender.device, reply_to, body);
    if body.get("outcome").and_then(Value::as_str) != Some("rejected") {
        return;
    }
    // The task has already ended there, or never began.
    crate::task_mcp::stop_confirmed(shared, &sender.device, |_, command| command == reply_to);

    let pending = shared
        .take_remote_spawns(|id, p| {
            id == reply_to && p.target == sender.device && p.route == session.route
        })
        .pop();
    let Some(pending) = pending else {
        return;
    };

    let reason = body
        .get("reason")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("rejected");
    let summary = format!("Target machine {} rejected task spawn ({reason}).", sender.device);

    if let Some(orch) = shared.current_orchestrator() {
        let refuse = || {
            let (updated, changed) = orch
                .apply_remote_ack(
                    &pending.task,
                    &pending.attempt,
                    &sender.device,
                    TaskState::NotStarted,
                    Some(reason),
                    Some(&summary),
                )
                .ok()?;
            if changed {
                emit_task_card_if_tracked(shared, &orch, &updated);
            }
            Some(updated)
        };
        let task = orch.get_task(&pending.task).filter(|task| task.attempt_id == pending.attempt);
        let refused = task.and_then(|task| end_with_result(shared, &task, &summary, true, refuse));
        if let Some(updated) = refused {
            deliver_task_result_to_parent(shared, &updated, &summary, true);
        }
    }
    shared.task_wait_notify.notify_waiters();
}

async fn handle_task_send(
    session: &mut EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    match crate::task_followup::receive(shared, queue_engine, &sender.device, sender.role, cmd_id, body).await {
        Ok((thread, disposition, run)) => {
            shared.task_wait_notify.notify_waiters();
            let mut extra = Map::new();
            extra.insert("thread".into(), json!(thread));
            if let Some(run) = run {
                extra.insert("run".into(), json!(run));
            }
            session.send_accepted(shared, sender, cmd_id, disposition, extra);
        }
        Err(reason) => reject_queue(session, shared, sender, cmd_id, reason, Map::new()),
    }
}

fn handle_task_peer_send(
    session: &mut EngineSession,
    shared: &EngineShared,
    queue_engine: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    // Direct incoming sibling peer_message sealed by another machine.
    if body.get("op").and_then(Value::as_str) == Some("peer_message") {
        let Ok(peer_msg) = serde_json::from_value::<PeerMessage>(
            body.get("message").cloned().unwrap_or(Value::Null),
        ) else {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        };
        let is_child_thread = shared
            .current_orchestrator()
            .and_then(|orch| orch.get_task(&peer_msg.to_task))
            .is_some_and(|task| task.child_thread == peer_msg.to_thread);
        if sender.role != DeviceRole::Machine || !is_child_thread {
            return session.send_rejected(shared, sender, cmd_id, "denied");
        }
        let queued = repeats::message_item(shared, &sender.device, cmd_id).and_then(|key| {
            let payload = json!({ "type": "peer_message", "message": peer_msg });
            queue_engine
                .enqueue_idempotent(&peer_msg.to_thread, &payload, QueueVia::Agent, &key, None)
                .map_err(|_| "unavailable")
        });
        if queued.is_err() {
            return session.send_rejected(shared, sender, cmd_id, "unavailable");
        }
        if let Some(orch) = shared.current_orchestrator() {
            let to_task = peer_msg.to_task.clone();
            orch.record_inbound_peer_message(peer_msg);
            if let Some(task) = orch.get_task(&to_task) {
                emit_task_card_if_tracked(shared, &orch, &task);
            }
        }
        shared.task_wait_notify.notify_waiters();
        return session.send_accepted(shared, sender, cmd_id, "dispatched", Map::new());
    }

    if sender.role == DeviceRole::Machine {
        return match crate::task_peers::receive(shared, &sender.device, cmd_id, body) {
            Ok(message) => {
                let mut extra = Map::new();
                extra.insert("item".into(), json!(message.message_id));
                extra.insert("run".into(), json!(message.to_attempt));
                session.send_accepted(shared, sender, cmd_id, "queued", extra);
            }
            Err("peer_denied") => {
                let mut extra = Map::new();
                extra.insert("outcome".into(), json!("rejected"));
                extra.insert("reason".into(), json!("denied"));
                extra.insert("item".into(), json!("peer_denied"));
                session.send_command_result(shared, sender, cmd_id, extra);
            }
            Err(reason) => session.send_rejected(shared, sender, cmd_id, reason),
        };
    }

    // Orchestrated sibling dispatch (`task_peer_send`).
    let Some(orch) = shared.current_orchestrator() else {
        return session.send_rejected(shared, sender, cmd_id, "unavailable");
    };
    let Some(from_task) = body.get("fromTask").and_then(Value::as_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(to_task) = body.get("toTask").and_then(Value::as_str) else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let Some(text) = body
        .get("text")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let ckpt = current_proto_ckpt(session).unwrap_or(Checkpoint {
        seq: 1,
        hash: b64u(&genesis_hash()),
    });

    match orch.send_peer_message(from_task, to_task, text, ckpt) {
        Ok(PeerDispatch::LocalQueued(ack)) => {
            if let Some(task) = orch.get_task(to_task) {
                emit_task_card_if_tracked(shared, &orch, &task);
            }
            shared.task_wait_notify.notify_waiters();
            let mut extra = Map::new();
            extra.insert("queue".into(), json!(ack));
            session.send_accepted(shared, sender, cmd_id, "dispatched", extra);
        }
        Ok(PeerDispatch::RemoteEnvelope { envelope, .. }) => {
            if let Ok(raw) = serde_json::to_string(&envelope) {
                session.send_raw_envelope(shared, raw);
            }
            if let Some(task) = orch.get_task(from_task) {
                emit_task_card_if_tracked(shared, &orch, &task);
            }
            shared.task_wait_notify.notify_waiters();
            session.send_accepted(shared, sender, cmd_id, "dispatched", Map::new());
        }
        Err(_) => session.send_rejected(shared, sender, cmd_id, "denied"),
    }
}

fn map_orch_error_to_task_reason(err: &OrchestrationError, is_retry: bool) -> &'static str {
    match err {
        OrchestrationError::TaskNotFound(_) => "stale_attempt",
        OrchestrationError::IllegalTransition { from, .. } => {
            if from.is_terminal() && !is_retry {
                "closed"
            } else {
                "stale_attempt"
            }
        }
        OrchestrationError::PolicyRejected(_) => "policy_rejected",
        OrchestrationError::InvalidInput(_) => "invalid",
        _ => "unavailable",
    }
}

async fn handle_task_cancel(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_list_ckpt(session);
    let client_form = is_client_task_cancellation(body);

    let send_cancel_rejected = |session: &EngineSession, reason: &str| {
        if client_form {
            if let Ok(reply) =
                build_task_command_rejected_reply(cmd_id, reason, false, now_ms, ckpt.as_ref())
            {
                session.send_command_result_value(shared, sender, cmd_id, &reply);
            }
        } else {
            session.send_rejected(shared, sender, cmd_id, reason);
        }
    };

    let Some(orch) = shared.current_orchestrator() else {
        return send_cancel_rejected(session, "unavailable");
    };

    let parsed = if client_form {
        ParsedTaskCancel::parse(body)
    } else {
        ParsedTaskCancel::parse_machine(body)
    };
    let parsed = match parsed {
        Ok(p) => p,
        Err(err) => return send_cancel_rejected(session, err.code()),
    };

    // Machine-to-machine `task_cancel` may withdraw a pending target intake card before launch.
    if !client_form && sender.role == DeviceRole::Machine {
        let pending_opt = shared
            .incoming_target_tasks
            .lock()
            .unwrap()
            .get(&parsed.attempt)
            .cloned();
        if let Some(entry) = pending_opt {
            if entry.source != sender.device || entry.task != parsed.task {
                return send_cancel_rejected(session, "denied");
            }
            if let Some(entry) = crate::task_ask::claim(shared, &entry.attempt) {
                crate::task_ask::close_card(shared, &entry, "cancelled", json!({ "reason": "withdrawn" }));
                crate::task_ask::end(shared, entry, TaskState::Cancelled, None);
                return session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
            }
        }
    }

    let Some(existing) = orch.get_task(&parsed.task) else {
        return send_cancel_rejected(session, "stale_attempt");
    };
    if existing.attempt_id != parsed.attempt {
        return send_cancel_rejected(session, "stale_attempt");
    }
    if let Some(ref req_parent) = parsed.thread {
        if &existing.root_thread != req_parent {
            return send_cancel_rejected(session, "stale_attempt");
        }
    }
    if existing.state.is_ended() {
        return send_cancel_rejected(session, "closed");
    }

    let reason = parsed.reason.as_deref().unwrap_or("cancelled");
    let stopped = if existing.source_machine == shared.identity.device {
        crate::task_actions::cancel(shared, &orch, &parsed.task, reason).await
    } else {
        crate::task_mcp::stop_attempt(shared, &orch, &parsed.task, reason).await.map_err(|(code, _)| code)
    };
    let record = match stopped {
        Ok(record) => record,
        Err(code) => return send_cancel_rejected(session, code),
    };
    if record.source_machine != shared.identity.device {
        let ack = crate::task_outcome::cancelled_ack(&record);
        shared.settle_incoming_task(&record.attempt_id, TaskState::Cancelled, &ack);
        // A turn that still runs says so when it is over.
        if !shared.running_attempts.lock().unwrap().contains(&record.attempt_id) {
            shared.send_task_ack_to_source(shared.thread_route(&record.child_thread), &record.source_machine, &ack);
        }
    }
    if client_form {
        let parent = parsed.thread.as_deref().unwrap_or(&record.root_thread);
        if let Ok(reply) = build_task_command_accepted_reply(cmd_id, parent, now_ms, ckpt.as_ref()) {
            session.send_command_result_value(shared, sender, cmd_id, &reply);
        }
    } else {
        session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
    }
}

fn handle_task_reopen(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_list_ckpt(session);

    let send_reopen_rejected = |session: &EngineSession, reason: &str| {
        if let Ok(reply) =
            build_task_command_rejected_reply(cmd_id, reason, false, now_ms, ckpt.as_ref())
        {
            session.send_command_result_value(shared, sender, cmd_id, &reply);
        }
    };

    let Some(orch) = shared.current_orchestrator() else {
        return send_reopen_rejected(session, "unavailable");
    };
    let parsed = match ParsedTaskReopen::parse(body) {
        Ok(p) => p,
        Err(err) => return send_reopen_rejected(session, err.code()),
    };
    let Some(existing) = orch.get_task(&parsed.task) else {
        return send_reopen_rejected(session, "stale_attempt");
    };
    if existing.attempt_id != parsed.attempt || existing.root_thread != parsed.thread {
        return send_reopen_rejected(session, "stale_attempt");
    }

    let reopened = match crate::task_queue::delegation(shared, &parsed.task) {
        Some(delegation) => crate::task_watch::reopen(shared, &orch, &existing, delegation, &parsed.chain)
            .map(|()| orch.get_task(&parsed.task).unwrap_or(existing)),
        None => orch.reopen_task(&parsed.task, None).map_err(|err| map_orch_error_to_task_reason(&err, false)),
    };
    match reopened {
        Ok(record) => {
            emit_task_card_if_tracked(shared, &orch, &record);
            shared.task_wait_notify.notify_waiters();
            if let Ok(reply) =
                build_task_command_accepted_reply(cmd_id, &parsed.thread, now_ms, ckpt.as_ref())
            {
                session.send_command_result_value(shared, sender, cmd_id, &reply);
            }
        }
        Err(reason) => send_reopen_rejected(session, reason),
    }
}

/// The user merges a subtask's commits, sends them back or lets a held stage start.
async fn handle_task_integrate(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let decided = match (ParsedTaskIntegrate::parse(body), repeats::message_item(shared, &sender.device, cmd_id)) {
        (Ok(command), Ok(item)) => {
            let thread = command.thread.clone();
            crate::task_integration::decide(shared, command, &sender.device, item).await.map(|()| thread)
        }
        _ => Err("invalid"),
    };
    let (now_ms, ckpt) = (Utc::now().timestamp_millis(), current_list_ckpt(session));
    let reply = match decided {
        Ok(thread) => build_task_command_accepted_reply(cmd_id, &thread, now_ms, ckpt.as_ref()),
        Err(reason) => build_task_command_rejected_reply(cmd_id, reason, false, now_ms, ckpt.as_ref()),
    };
    if let Ok(reply) = reply {
        session.send_command_result_value(shared, sender, cmd_id, &reply);
    }
}

/// The user decides how often the stages of a thread's tasks ask.
fn handle_task_stages_set(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let is_closed = body.as_object().is_some_and(|map| {
        map.keys().all(|key| matches!(key.as_str(), "op" | "thread" | "level" | "origin" | "ckpt"))
    });
    let level = body["level"].as_str().and_then(crate::task_integration::Level::parse);
    let (Some(level), Some(thread), true, true) = (level, body["thread"].as_str(), is_closed, body["origin"] == "user") else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };
    let put = |level: Value| {
        let mut threads = shared.threads.lock().unwrap();
        let data = threads.get_mut(thread).and_then(|st| st.last_header.as_mut())?.data.as_object_mut()?;
        Some(if level.is_null() { data.remove("stages") } else { data.insert("stages".into(), level) }.unwrap_or_default())
    };
    let Some(before) = put(json!(level.as_str())) else {
        return session.send_rejected(shared, sender, cmd_id, "unknown_thread");
    };
    if !emit_thread_header_update(shared, thread) {
        // Another level would come back with the next start.
        put(before);
        return session.send_rejected(shared, sender, cmd_id, "unavailable");
    }
    if let Some(orch) = shared.current_orchestrator() {
        // Held stages and finished work are judged again.
        orch.changed.notify_one();
    }
    let mut extra = Map::new();
    extra.insert("thread".into(), json!(thread));
    session.send_accepted(shared, sender, cmd_id, "applied", extra);
}

async fn handle_task_retry(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_list_ckpt(session);

    let send_retry_rejected = |session: &EngineSession, reason: &str| {
        if let Ok(reply) =
            build_task_command_rejected_reply(cmd_id, reason, true, now_ms, ckpt.as_ref())
        {
            session.send_command_result_value(shared, sender, cmd_id, &reply);
        }
    };

    let Some(orch) = shared.current_orchestrator() else {
        return send_retry_rejected(session, "unavailable");
    };
    let parsed = match ParsedTaskRetry::parse(body) {
        Ok(p) => p,
        Err(err) => return send_retry_rejected(session, err.code()),
    };
    let Some(existing) = orch.get_task(&parsed.task) else {
        return send_retry_rejected(session, "stale_attempt");
    };
    if existing.attempt_id != parsed.attempt || existing.root_thread != parsed.thread {
        return send_retry_rejected(session, "stale_attempt");
    }

    match crate::task_actions::retry(shared, &orch, &existing, &parsed).await {
        Ok(_) => {
            if let Ok(reply) =
                build_task_command_accepted_reply(cmd_id, &parsed.thread, now_ms, ckpt.as_ref())
            {
                session.send_command_result_value(shared, sender, cmd_id, &reply);
            }
        }
        Err(reason) => send_retry_rejected(session, reason),
    }
}

async fn handle_task_handoff_preview(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_list_ckpt(session);

    let send_hp_rejected = |session: &EngineSession, reason: &str| {
        if let Ok(reply) =
            build_handoff_preview_rejected_reply(cmd_id, reason, now_ms, ckpt.as_ref())
        {
            session.send_command_result_value(shared, sender, cmd_id, &reply);
        }
    };

    let Some(orch) = shared.current_orchestrator() else {
        return send_hp_rejected(session, "unavailable");
    };
    let parsed = match ParsedTaskHandoffPreview::parse(body) {
        Ok(p) => p,
        Err(err) => return send_hp_rejected(session, err.code()),
    };
    let Some(task) = orch.get_task(&parsed.task) else {
        return send_hp_rejected(session, "stale_attempt");
    };
    if task.attempt_id != parsed.attempt || task.root_thread != parsed.thread {
        return send_hp_rejected(session, "stale_attempt");
    }

    let preview = match crate::task_carry::preview(shared, &orch, &task).await {
        Ok(p) => p,
        Err(reason) => return send_hp_rejected(session, reason),
    };

    if let Ok(reply) =
        build_handoff_preview_accepted_reply(cmd_id, &preview, now_ms, ckpt.as_ref())
    {
        session.send_command_result_value(shared, sender, cmd_id, &reply);
    }
}

async fn handle_task_reassign(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_list_ckpt(session);

    let send_err = |session: &EngineSession, reason: &str| {
        if let Ok(reply) =
            build_task_command_rejected_reply(cmd_id, reason, true, now_ms, ckpt.as_ref())
        {
            session.send_command_result_value(shared, sender, cmd_id, &reply);
        }
    };

    let Some(orch) = shared.current_orchestrator() else {
        return send_err(session, "unavailable");
    };
    let parsed = match ParsedTaskReassign::parse(body) {
        Ok(p) => p,
        Err(err) => return send_err(session, err.code()),
    };
    let Some(existing) = orch.get_task(&parsed.task) else {
        return send_err(session, "stale_attempt");
    };
    if existing.attempt_id != parsed.attempt || existing.root_thread != parsed.thread {
        return send_err(session, "stale_attempt");
    }

    let retry = ParsedTaskRetry {
        thread: parsed.thread.clone(),
        task: parsed.task,
        attempt: parsed.attempt,
        action: parsed.action,
        mode: parsed.mode,
        to: Some(parsed.to),
        carry: parsed.carry,
    };
    match crate::task_actions::retry(shared, &orch, &existing, &retry).await {
        Ok(_) => {
            if let Ok(reply) =
                build_task_command_accepted_reply(cmd_id, &parsed.thread, now_ms, ckpt.as_ref())
            {
                session.send_command_result_value(shared, sender, cmd_id, &reply);
            }
        }
        Err(reason) => send_err(session, reason),
    }
}

async fn handle_task_abandon(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let ckpt = current_list_ckpt(session);

    let send_err = |session: &EngineSession, reason: &str| {
        if let Ok(reply) =
            build_task_command_rejected_reply(cmd_id, reason, false, now_ms, ckpt.as_ref())
        {
            session.send_command_result_value(shared, sender, cmd_id, &reply);
        }
    };

    let Some(orch) = shared.current_orchestrator() else {
        return send_err(session, "unavailable");
    };
    let parsed = match ParsedTaskAbandon::parse(body) {
        Ok(p) => p,
        Err(err) => return send_err(session, err.code()),
    };
    let Some(existing) = orch.get_task(&parsed.task) else {
        return send_err(session, "stale_attempt");
    };
    if existing.attempt_id != parsed.attempt || existing.root_thread != parsed.thread {
        return send_err(session, "stale_attempt");
    }
    if existing.state.is_terminal() {
        return send_err(session, "closed");
    }

    match crate::task_actions::cancel(shared, &orch, &parsed.task, "abandoned").await {
        Ok(_) => {
            if let Ok(reply) =
                build_task_command_accepted_reply(cmd_id, &parsed.thread, now_ms, ckpt.as_ref())
            {
                session.send_command_result_value(shared, sender, cmd_id, &reply);
            }
        }
        Err(reason) => send_err(session, reason),
    }
}

fn handle_task_ack(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    if sender.role != DeviceRole::Machine {
        return session.send_rejected(shared, sender, cmd_id, "denied");
    }
    let structured = body["task"]
        .as_str()
        .and_then(|task| crate::task_queue::delegation(shared, task))
        .is_some_and(|delegation| delegation.entry.returns.is_some());
    let parsed = match ParsedTaskAck::parse(body, true, structured) {
        Ok(p) => p,
        Err(err) => return session.send_rejected(shared, sender, cmd_id, err.code()),
    };
    let Some(orch) = shared.current_orchestrator() else {
        return session.send_rejected(shared, sender, cmd_id, "unavailable");
    };
    let Some(existing) = orch.get_task(&parsed.task) else {
        return session.send_rejected(shared, sender, cmd_id, "stale_attempt");
    };
    if existing.target_machine != sender.device {
        return session.send_rejected(shared, sender, cmd_id, "denied");
    }
    if existing.attempt_id != parsed.attempt {
        return session.send_rejected(shared, sender, cmd_id, "stale_attempt");
    }

    let next_state = match parsed.state.as_str() {
        "pending_policy" => Some(TaskState::PendingPolicy),
        "accepted" => Some(TaskState::Accepted),
        "not_started" => Some(TaskState::NotStarted),
        "running" => Some(TaskState::Running),
        "waiting_approval" => Some(TaskState::WaitingApproval),
        "waiting_input" => Some(TaskState::WaitingInput),
        "paused" => Some(TaskState::Paused),
        "done" => Some(TaskState::Done),
        "failed" => Some(TaskState::Failed),
        "cancelled" => Some(TaskState::Cancelled),
        "declined" => Some(TaskState::Declined),
        "stalled" => Some(TaskState::Stalled),
        _ => None,
    };

    let Some(target_state) = next_state else {
        return session.send_rejected(shared, sender, cmd_id, "invalid");
    };

    let summary_text = match target_state {
        TaskState::Done => parsed
            .result_text
            .clone()
            .or_else(|| crate::task_outcome::acked_result(&orch, &parsed.task, body)),
        TaskState::Failed => parsed
            .failure
            .as_ref()
            .map(|f| f.message.clone())
            .or_else(|| {
                parsed
                    .reason
                    .as_deref()
                    .map(|r| format!("Subtask failed on target ({r})."))
            }),
        TaskState::Declined => Some("Target declined the incoming task request.".to_owned()),
        TaskState::NotStarted => Some(match parsed.reason.as_deref() {
            Some(r) => format!("Target did not start task ({r})."),
            None => "Target did not start task.".to_owned(),
        }),
        TaskState::Cancelled => Some(match parsed.reason.as_deref() {
            Some(r) => format!("Subtask cancelled ({r})."),
            None => "Subtask cancelled.".to_owned(),
        }),
        _ => None,
    };

    if target_state.is_ended() {
        crate::task_mcp::stop_confirmed(shared, &sender.device, |task, _| task.task_id == existing.task_id);
    }
    if parsed.start_failure.is_some() && !existing.state.is_ended() {
        crate::task_watch::failed_start(shared, &orch, &existing);
        return session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
    }
    if let Some(ref run) = parsed.run {
        orch.set_child_run(&parsed.task, run);
    }
    if target_state == TaskState::Paused {
        let limit = parsed.limit.filter(|limit| limit.attempt.as_ref() == Some(&parsed.attempt));
        let Some(limit) = limit.filter(|_| parsed.reason.as_deref() == Some("usage_limit")) else {
            return session.send_rejected(shared, sender, cmd_id, "invalid");
        };
        if let Some(record) = orch.pause(&parsed.task, &json!(limit)) {
            emit_task_card_if_tracked(shared, &orch, &record);
        }
        shared.task_wait_notify.notify_waiters();
        return session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
    }
    let apply = || {
        let applied = orch.apply_remote_ack(
            &parsed.task,
            &parsed.attempt,
            &sender.device,
            target_state,
            parsed.reason.as_deref(),
            summary_text.as_deref(),
        );
        let (record, changed) = applied.ok()?;
        if changed {
            emit_task_card_if_tracked(shared, &orch, &record);
        }
        shared.task_wait_notify.notify_waiters();
        Some(record).filter(|record| changed && record.state.is_ended())
    };
    if target_state.is_ended() {
        let failed = target_state != TaskState::Done;
        let receipt_summary = summary_text
            .as_deref()
            .or(existing.result_summary.as_deref())
            .unwrap_or(if failed {
                "Subtask did not complete."
            } else {
                "Subtask completed."
            });
        if let Some(record) = end_with_result(shared, &existing, receipt_summary, failed, apply) {
            // Clear any pending outbound spawn command binding for this attempt.
            shared.take_remote_spawns(|_, v| {
                v.task == record.task_id && v.attempt == record.attempt_id
            });
            deliver_task_result_to_parent(shared, &record, receipt_summary, failed);
            shared.task_wait_notify.notify_waiters();
        }
    } else {
        apply();
    }
    session.send_accepted(shared, sender, cmd_id, "applied", Map::new());
}

#[cfg(test)]
mod client_spawn_tests {
    use super::*;

    fn request() -> TaskSpawnRequest {
        TaskSpawnRequest {
            task_id: "tsk_one".into(),
            attempt_id: "tsk_one.a1".into(),
            parent_thread: "thr_parent".into(),
            child_thread: "thr_child".into(),
            source_account: "account".into(),
            source_machine: "local".into(),
            target_machine: "local".into(),
            project: "prj_default".into(),
            runtime: RuntimeId::Codex,
            mode: PermissionMode::ReadOnly,
            model: None,
            effort: None,
            prompt: "probe".into(),
            peers: vec![],
            depends_on: vec![],
            created_at: 1,
            not_after_ms: None,
        }
    }

    #[test]
    fn disabled_runtime_is_rejected_only_on_its_target_machine() {
        let mut req = request();
        for rt in RuntimeId::ALL {
            req.runtime = rt;
            let disabled = vec![rt.as_str().to_owned()];
            assert_eq!(
                check_client_spawn(&req, "local", &disabled, None, std::iter::empty()),
                Err("runtime_unavailable")
            );
            assert!(check_client_spawn(&req, "other", &disabled, None, std::iter::empty()).is_ok());
        }
    }

    #[test]
    fn repeated_attempt_is_rejected_live_and_after_recovery_but_retry_is_distinct() {
        let mut req = request();
        let parents = [json!({"task":"tsk_one", "attempt":"tsk_one.a1"})];
        assert!(check_client_spawn(&req, "local", &[], None, std::iter::empty()).is_ok());
        req.child_thread = "thr_new_nonce".into();
        assert_eq!(
            check_client_spawn(&req, "local", &[], Some("tsk_one.a1"), std::iter::empty()),
            Err("stale_attempt")
        );
        assert_eq!(
            check_client_spawn(&req, "local", &[], None, parents.iter()),
            Err("stale_attempt")
        );
        req.attempt_id = "tsk_one.a2".into();
        assert!(check_client_spawn(&req, "local", &[], Some("tsk_one.a1"), parents.iter()).is_ok());
    }
}
