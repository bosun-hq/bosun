//! Encrypted client command dispatch for P0/P1 automation features:
//! - Wake timers & Cron schedules (`wake_*`)
//! - Authenticated Webhooks (`webhook_*`)
//! - Plan full lifecycle (`plan_lifecycle_*`)
//! - Parent Agent child decisions (`child_decision_*`)
//! - CI / PR / Deployment status watches (`delivery_watch_*`)
//! - Scoped, revocable browser sharing (`browser_share_*`)

use chrono::Utc;
use serde_json::{json, Map, Value};

use crate::approvals::{
    build_question_answer_map, build_question_resolved_record, PendingQuestionSnapshot,
};
use crate::browser_share::{
    BrowserActionKind, BrowserActionRequest, BrowserExecuteRequest, BrowserShareError,
    BrowserShareScope, CreateBrowserShareRequest,
};
use crate::crypto::{b64u, DeviceRole};
use crate::engine::{
    emit_task_card_if_tracked, gen_id, parse_permission_mode_strict, EngineSession, EngineShared,
};
use crate::identity_ext::DeviceInfo;
use crate::orchestration::{BlockingQuestion, Orchestrator, SubtaskRecord};
use crate::plan_lifecycle::{
    AutomationStore, ChildDecisionDelivery, ChildDecisionInput, ChildDecisionPolicyVerdict,
    ChildDecisionState, DecisionRisk, ExternalEventStatus, ExternalStatusEvent, PlanWorkItem,
    PrLink, RegisterWatchRequest, WatchEventOutcome, WatchKind,
};
use crate::protocol::{Checkpoint, PermissionMode, RecordBody};
use crate::wake::{
    CreateWebhookRequest, InboundWebhookRequest, MisfirePolicy, ScheduleWakeRequest, WakeAction,
    WakeError, WakeKind, WebhookIngestResult,
};

pub(crate) fn is_automation_op(op: &str) -> bool {
    matches!(
        op,
        "wake_schedule"
            | "wake_list"
            | "wake_pause"
            | "wake_resume"
            | "wake_cancel"
            | "wake_delete"
            | "webhook_create"
            | "webhook_list"
            | "webhook_pause"
            | "webhook_delete"
            | "webhook_ingest"
            | "plan_lifecycle_create"
            | "plan_lifecycle_update"
            | "plan_lifecycle_confirm"
            | "plan_lifecycle_request_revision"
            | "plan_lifecycle_assign"
            | "plan_lifecycle_pause"
            | "plan_lifecycle_resume"
            | "plan_lifecycle_complete"
            | "plan_lifecycle_cancel"
            | "plan_lifecycle_list"
            | "child_decision_submit"
            | "child_decision_answer"
            | "child_decision_list"
            | "delivery_watch_register"
            | "delivery_watch_event"
            | "delivery_watch_cancel"
            | "delivery_watch_list"
            | "browser_share_create"
            | "browser_share_revoke"
            | "browser_share_authorize"
            | "browser_share_execute"
            | "browser_share_list"
    )
}

fn emit_watch_continuation_notice(
    shared: &EngineShared,
    outcome: &WatchEventOutcome,
    now_ms: i64,
) {
    if let WatchEventOutcome::ContinueOnce {
        watch,
        passed,
        authority,
    } = outcome
    {
        let title = if *passed {
            format!("外部检查已通过：{}", watch.workflow)
        } else {
            format!("外部检查失败：{}", watch.workflow)
        };
        let summary = if *passed {
            watch
                .next_step
                .clone()
                .unwrap_or_else(|| "已达到通过状态，计划可继续执行（合并或发布仍需显式确认）。".into())
        } else {
            format!(
                "{}{}",
                watch.failure_reason.as_deref().unwrap_or("检查未通过"),
                watch
                    .next_step
                    .as_deref()
                    .map(|s| format!(" · 下一步：{s}"))
                    .unwrap_or_default()
            )
        };
        let notice = RecordBody {
            item: format!("ntc_watch_{}_{}", watch.id, watch.continuation_count),
            kind: "notice".to_owned(),
            run: None,
            ts: now_ms,
            status: "completed".to_owned(),
            data: json!({
                "title": title,
                "body": summary,
                "automationKind": "delivery_watch_continue",
                "watchId": watch.id,
                "planId": watch.plan_id,
                "passed": passed,
                "repo": watch.repo,
                "commitSha": watch.commit_sha,
                "workflow": watch.workflow,
                "environment": watch.environment,
                "logUrl": watch.log_url,
                "authority": authority,
            }),
            native: None,
        };
        let _ = shared.emit_thread_record(&watch.thread_id, &notice);
    }
}

fn parse_external_status(raw: &str) -> Option<ExternalEventStatus> {
    match raw {
        "queued" | "in_progress" | "pending" | "running" => Some(ExternalEventStatus::Pending),
        "passed" | "success" | "succeeded" | "completed_success" => Some(ExternalEventStatus::Passed),
        "failed" | "failure" | "error" => Some(ExternalEventStatus::Failed),
        "rate_limited" => Some(ExternalEventStatus::RateLimited),
        _ => None,
    }
}

fn try_route_webhook_to_delivery_watch(
    shared: &EngineShared,
    account: &str,
    binding_thread_id: &str,
    delivery_id: &str,
    raw_body: &[u8],
    now_ms: i64,
) -> Option<WatchEventOutcome> {
    let payload: Value = serde_json::from_slice(raw_body).ok()?;
    let status_raw = payload.get("status").and_then(Value::as_str)?;
    let status = parse_external_status(status_raw)?;
    let repo = payload.get("repo").and_then(Value::as_str)?;
    let commit_sha = payload.get("commitSha").and_then(Value::as_str)?;
    let workflow = payload
        .get("workflow")
        .and_then(Value::as_str)
        .unwrap_or("ci");
    let environment = payload
        .get("environment")
        .and_then(Value::as_str)
        .unwrap_or("ci");
    let deployment_version = payload
        .get("deploymentVersion")
        .and_then(Value::as_str)
        .map(str::to_owned);

    // Resolve target watch strictly within the same account AND the webhook binding's bound thread.
    let target_watch_id = if let Some(explicit_id) = payload.get("watchId").and_then(Value::as_str) {
        match shared.automation_store.get_watch(explicit_id) {
            Ok(Some(w)) if w.account_id == account && w.thread_id == binding_thread_id => Some(w.id),
            _ => None,
        }
    } else {
        let active: Vec<_> = shared
            .automation_store
            .list_watches_for_account(account, Some(binding_thread_id))
            .ok()?
            .into_iter()
            .filter(|w| {
                w.repo == repo
                    && w.workflow == workflow
                    && w.environment == environment
                    && matches!(
                        w.state,
                        crate::plan_lifecycle::WatchState::Watching
                            | crate::plan_lifecycle::WatchState::RateLimited
                    )
            })
            .collect();
        active
            .iter()
            .find(|w| {
                w.commit_sha == commit_sha
                    && w.deployment_version
                        .as_deref()
                        .is_none_or(|ver| deployment_version.as_deref() == Some(ver))
            })
            .or_else(|| active.iter().find(|w| w.commit_sha == commit_sha))
            .or_else(|| active.first())
            .map(|w| w.id.clone())
    }?;

    let event = ExternalStatusEvent {
        event_id: payload
            .get("eventId")
            .and_then(Value::as_str)
            .unwrap_or(delivery_id)
            .to_owned(),
        watch_id: target_watch_id,
        repo: repo.to_owned(),
        commit_sha: commit_sha.to_owned(),
        workflow: workflow.to_owned(),
        environment: environment.to_owned(),
        deployment_version,
        status,
        failure_reason: payload
            .get("failureReason")
            .and_then(Value::as_str)
            .map(str::to_owned),
        log_url: payload
            .get("logUrl")
            .and_then(Value::as_str)
            .map(str::to_owned),
        next_step: payload
            .get("nextStep")
            .and_then(Value::as_str)
            .map(str::to_owned),
        retry_after_ms: payload.get("retryAfterMs").and_then(Value::as_i64),
        observed_at_ms: payload
            .get("observedAtMs")
            .and_then(Value::as_i64)
            .unwrap_or(now_ms),
    };
    let outcome = shared.automation_store.ingest_status_event(event).ok()?;
    emit_watch_continuation_notice(shared, &outcome, now_ms);
    Some(outcome)
}

fn clamp_mode(requested: PermissionMode, ceiling: PermissionMode) -> PermissionMode {
    if requested.within_cap(ceiling) {
        requested
    } else {
        ceiling
    }
}

fn machine_cap(shared: &EngineShared) -> PermissionMode {
    shared.effective_automation_cap()
}

fn parse_mode_or_auto(body: &Value, key: &str) -> Result<PermissionMode, &'static str> {
    match body.get(key).and_then(Value::as_str) {
        None => Ok(PermissionMode::AutoEdit),
        Some(raw) => parse_permission_mode_strict(raw).map_err(|_| "invalid_permission_mode"),
    }
}

enum BoundChildRequest {
    OrchestratorQuestion {
        question: BlockingQuestion,
        remote: bool,
    },
    InteractionQuestion(PendingQuestionSnapshot),
}

impl BoundChildRequest {
    fn request_id(&self) -> &str {
        match self {
            Self::OrchestratorQuestion { question, .. } => &question.id,
            Self::InteractionQuestion(snap) => &snap.request_id,
        }
    }

    fn prompt_text(&self) -> String {
        match self {
            Self::OrchestratorQuestion { question, .. } => question.text.clone(),
            Self::InteractionQuestion(snap) => snap
                .questions
                .first()
                .map(|q| q.prompt.clone())
                .unwrap_or_default(),
        }
    }

    fn options(&self) -> Vec<String> {
        match self {
            Self::OrchestratorQuestion { question, .. } => question.options.clone(),
            Self::InteractionQuestion(snap) => snap
                .questions
                .first()
                .map(|q| q.options.iter().map(|o| o.label.clone()).collect())
                .unwrap_or_default(),
        }
    }
}

fn bind_pending_child_request(
    shared: &EngineShared,
    task: &SubtaskRecord,
    requested_id: Option<&str>,
    question_hint: Option<&str>,
) -> Option<BoundChildRequest> {
    let remote = task.target_machine != shared.identity.device;
    let req_id_clean = requested_id.map(str::trim).filter(|s| !s.is_empty());
    let hint_clean = question_hint.map(str::trim).filter(|s| !s.is_empty());

    // 1. Check active open BlockingQuestions on the Orchestrator subtask.
    if let Some(rid) = req_id_clean {
        if let Some(q) = task
            .open_questions
            .iter()
            .find(|q| q.is_open() && q.id == rid)
        {
            return Some(BoundChildRequest::OrchestratorQuestion {
                question: q.clone(),
                remote,
            });
        }
    } else if let Some(hint) = hint_clean {
        let mut matching: Vec<&BlockingQuestion> = task
            .open_questions
            .iter()
            .filter(|q| q.is_open() && q.text.trim() == hint)
            .collect();
        if matching.len() == 1 {
            return Some(BoundChildRequest::OrchestratorQuestion {
                question: matching.pop().unwrap().clone(),
                remote,
            });
        }
    }

    // 2. Check active pending interactive question cards on the local child thread's InteractionBroker.
    if !remote {
        if let Some(snap) = shared.interactions.find_pending_question_for_thread(
            &task.child_thread,
            req_id_clean,
            hint_clean,
        ) {
            return Some(BoundChildRequest::InteractionQuestion(snap));
        }
    }
    None
}

fn deliver_bound_child_answer(
    shared: &EngineShared,
    orch: &Orchestrator,
    task: &SubtaskRecord,
    bound: &BoundChildRequest,
    answer_text: &str,
    responder: &str,
    now_ms: i64,
) -> Result<ChildDecisionDelivery, &'static str> {
    let clean = answer_text.trim();
    if clean.is_empty() {
        return Err("missing_answer");
    }
    match bound {
        BoundChildRequest::OrchestratorQuestion { question, remote } => {
            if !*remote {
                let (updated_task, _q) = orch
                    .answer_question(&task.task_id, &question.id, clean, responder)
                    .map_err(|_| "stale_child_request")?;
                emit_task_card_if_tracked(shared, orch, &updated_task);
                shared.task_wait_notify.notify_waiters();
                Ok(ChildDecisionDelivery {
                    path: "orchestrator_question".to_owned(),
                    delivered_at_ms: now_ms,
                })
            } else {
                // Authorized cross-machine path: send signed peer `task_send` on the parent's route
                // BEFORE marking the remote question resolved.
                let route = shared.thread_route(&task.root_thread);
                let ckpt = shared
                    .terminal_device_list
                    .lock()
                    .ok()
                    .and_then(|l| l.head())
                    .map(|(seq, hash)| Checkpoint {
                        seq,
                        hash: b64u(&hash),
                    });
                let wakeup_text = format!(
                    "[blocking question answered ({})]\nQuestion: {}\nAnswer (by {}): {}\nResume work and report updated progress.",
                    question.id, question.text, responder, clean
                );
                let send_body = json!({
                    "op": "task_send",
                    "task": task.task_id,
                    "attempt": task.attempt_id,
                    "text": wakeup_text,
                    "delivery": "queue",
                    "refs": [],
                });
                let cmd_id = format!("cmd_task_send_{}", gen_id("snd"));
                shared
                    .send_peer_command_on(route, &task.target_machine, &cmd_id, &send_body, ckpt)
                    .map_err(|_| "remote_delivery_unavailable")?;
                let (updated_task, _q) = orch
                    .resolve_remote_question(&task.task_id, &question.id, clean, responder)
                    .map_err(|_| "stale_child_request")?;
                emit_task_card_if_tracked(shared, orch, &updated_task);
                shared.task_wait_notify.notify_waiters();
                Ok(ChildDecisionDelivery {
                    path: "remote_task_send".to_owned(),
                    delivered_at_ms: now_ms,
                })
            }
        }
        BoundChildRequest::InteractionQuestion(snap) => {
            let answer_map = build_question_answer_map(&snap.questions, clean)
                .ok_or("invalid_answer")?;
            let resolution = shared
                .interactions
                .resolve_question(
                    &snap.thread,
                    &snap.item_id,
                    &snap.request_id,
                    &snap.bind,
                    "user",
                    answer_map,
                    false,
                    responder,
                )
                .map_err(|_| "stale_child_request")?;
            let resolved_rec = build_question_resolved_record(
                &snap.item_id,
                None,
                now_ms,
                &snap.request_id,
                &snap.bind,
                "",
                &snap.questions,
                &resolution,
            );
            let _ = shared.emit_thread_record(&snap.thread, &resolved_rec);
            shared.task_wait_notify.notify_waiters();
            Ok(ChildDecisionDelivery {
                path: "interaction_broker_question".to_owned(),
                delivered_at_ms: now_ms,
            })
        }
    }
}

fn ok_extra(key: &str, value: Value) -> Map<String, Value> {
    let mut extra = Map::new();
    extra.insert(key.to_owned(), value);
    extra
}

pub(crate) async fn handle_automation_command(
    session: &mut EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    op: &str,
    body: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let cap = machine_cap(shared);
    let account = session.account.clone();

    match op {
        "wake_schedule" => {
            let Some(thread_id) = body.get("thread").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_thread");
            };
            let machine_id = body
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or(&shared.identity.device);
            if machine_id != shared.identity.device {
                return session.send_rejected(shared, sender, cmd_id, "wrong_target_machine");
            }
            let title = body
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Scheduled wake")
                .to_owned();
            let kind: WakeKind = match body.get("kind").cloned() {
                Some(v) => match serde_json::from_value(v) {
                    Ok(k) => k,
                    Err(_) => return session.send_rejected(shared, sender, cmd_id, "invalid_kind"),
                },
                None => WakeKind::Delay,
            };
            let action: WakeAction = match body.get("action") {
                None | Some(Value::Null) => WakeAction::NotifyOnly,
                Some(v) => match serde_json::from_value(v.clone()) {
                    Ok(a) => a,
                    Err(_) => {
                        return session.send_rejected(shared, sender, cmd_id, "invalid_action");
                    }
                },
            };
            let misfire_policy: MisfirePolicy = body
                .get("misfirePolicy")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            let mode = match parse_mode_or_auto(body, "permissionMode") {
                Ok(m) => m,
                Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
            };
            let payload = body.get("payload").cloned().unwrap_or_else(|| json!({}));
            let requested_project = body
                .get("projectId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let (bound_project_id, continuation_prompt) = match action {
                WakeAction::NotifyOnly => (requested_project, None),
                WakeAction::ContinueThread => {
                    if payload.get("source").and_then(Value::as_str) == Some("webhook") {
                        return session.send_rejected(
                            shared,
                            sender,
                            cmd_id,
                            "untrusted_continuation_source",
                        );
                    }
                    let Some(prompt) = body
                        .get("continuationPrompt")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                    else {
                        return session.send_rejected(
                            shared,
                            sender,
                            cmd_id,
                            "missing_continuation_prompt",
                        );
                    };
                    let live_thread = shared.threads.lock().unwrap().get(thread_id).cloned();
                    let Some(st) = live_thread else {
                        return session.send_rejected(shared, sender, cmd_id, "thread_not_ready");
                    };
                    if !mode.within_cap(cap) || !mode.within_cap(st.mode) {
                        return session.send_rejected(
                            shared,
                            sender,
                            cmd_id,
                            "permission_mode_exceeds_cap",
                        );
                    }
                    if let Some(ref req_proj) = requested_project {
                        if st.project_id.as_deref() != Some(req_proj.as_str()) {
                            return session.send_rejected(
                                shared,
                                sender,
                                cmd_id,
                                "project_scope_mismatch",
                            );
                        }
                    }
                    // Bind continuation strictly to the target thread's verified workspace/project scope.
                    (st.project_id, Some(prompt))
                }
            };
            let req = ScheduleWakeRequest {
                account_id: account,
                thread_id: thread_id.to_owned(),
                machine_id: machine_id.to_owned(),
                title,
                kind,
                action,
                owner_device_id: Some(sender.device.clone()),
                continuation_prompt,
                timezone: body
                    .get("timezone")
                    .and_then(Value::as_str)
                    .unwrap_or("UTC")
                    .to_owned(),
                run_at_ms: body.get("runAtMs").and_then(Value::as_i64),
                delay_ms: body.get("delayMs").and_then(Value::as_i64),
                interval_ms: body.get("intervalMs").and_then(Value::as_i64),
                cron_expr: body
                    .get("cronExpr")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                misfire_policy,
                max_retries: body
                    .get("maxRetries")
                    .and_then(Value::as_u64)
                    .map(|v| v as u32),
                min_interval_ms: body.get("minIntervalMs").and_then(Value::as_i64),
                idempotency_key: body
                    .get("idempotencyKey")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                permission_mode: mode,
                machine_cap: cap,
                project_id: bound_project_id,
                payload,
                now_ms,
            };
            match shared.wake_store.schedule_wake(req) {
                Ok(job) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("job", json!(job)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "wake_schedule_rejected"),
            }
        }
        "wake_list" => {
            let thread = body.get("thread").and_then(Value::as_str);
            match shared.wake_store.list_jobs_for_account(&account, thread) {
                Ok(jobs) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("jobs", json!(jobs)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
        }
        "wake_pause" | "wake_resume" | "wake_cancel" | "wake_delete" => {
            let Some(job_id) = body.get("jobId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_job_id");
            };
            match shared.wake_store.get_job(job_id) {
                Ok(Some(existing)) if existing.account_id == account => {}
                Ok(_) => return session.send_rejected(shared, sender, cmd_id, "not_found"),
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
            if op == "wake_delete" {
                match shared.wake_store.delete_job(job_id) {
                    Ok(deleted) => {
                        if deleted {
                            shared.cancel_pending_wake_queue_items(job_id, "wake_deleted");
                        }
                        session.send_accepted(
                            shared,
                            sender,
                            cmd_id,
                            "applied",
                            ok_extra("deleted", json!(deleted)),
                        );
                    }
                    Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
                }
                return;
            }
            let res = match op {
                "wake_pause" => shared.wake_store.pause_job(job_id, now_ms),
                "wake_resume" => shared.wake_store.resume_job(job_id, now_ms),
                _ => shared.wake_store.cancel_job(job_id, now_ms),
            };
            match res {
                Ok(job) => {
                    if op == "wake_cancel" || op == "wake_pause" {
                        shared.cancel_pending_wake_queue_items(job_id, op);
                    }
                    session.send_accepted(
                        shared,
                        sender,
                        cmd_id,
                        "applied",
                        ok_extra("job", json!(job)),
                    )
                }
                Err(_) => session.send_rejected(shared, sender, cmd_id, "invalid_state"),
            }
        }
        "webhook_create" => {
            let Some(thread_id) = body.get("thread").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_thread");
            };
            let Some(name) = body.get("name").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_name");
            };
            let Some(secret) = body.get("secret").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_secret");
            };
            let allowed_events: Vec<String> = body
                .get("allowedEvents")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            let mode = match parse_mode_or_auto(body, "permissionMode") {
                Ok(m) => m,
                Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
            };
            let machine_id = body
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or(&shared.identity.device);
            if machine_id != shared.identity.device {
                return session.send_rejected(shared, sender, cmd_id, "wrong_target_machine");
            }
            let req = CreateWebhookRequest {
                account_id: account,
                name: name.to_owned(),
                thread_id: thread_id.to_owned(),
                machine_id: machine_id.to_owned(),
                project_id: body
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                permission_mode: mode,
                machine_cap: cap,
                allowed_events,
                secret: secret.to_owned(),
                rate_limit_per_min: body
                    .get("rateLimitPerMin")
                    .and_then(Value::as_u64)
                    .unwrap_or(30) as u32,
                now_ms,
            };
            match shared.wake_store.create_webhook(req) {
                Ok(binding) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("webhook", json!(binding)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "webhook_create_rejected"),
            }
        }
        "webhook_list" => match shared.wake_store.list_webhooks_for_account(&account) {
            Ok(webhooks) => session.send_accepted(
                shared,
                sender,
                cmd_id,
                "applied",
                ok_extra("webhooks", json!(webhooks)),
            ),
            Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
        },
        "webhook_pause" | "webhook_delete" => {
            let Some(binding_id) = body.get("bindingId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_binding_id");
            };
            let owns = shared
                .wake_store
                .list_webhooks_for_account(&account)
                .map(|list| list.iter().any(|w| w.id == binding_id))
                .unwrap_or(false);
            if !owns {
                return session.send_rejected(shared, sender, cmd_id, "not_found");
            }
            if op == "webhook_delete" {
                match shared.wake_store.delete_webhook(binding_id) {
                    Ok(deleted) => session.send_accepted(
                        shared,
                        sender,
                        cmd_id,
                        "applied",
                        ok_extra("deleted", json!(deleted)),
                    ),
                    Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
                }
            } else {
                let paused = body.get("paused").and_then(Value::as_bool).unwrap_or(true);
                match shared
                    .wake_store
                    .set_webhook_paused(binding_id, paused, now_ms)
                {
                    Ok(binding) => session.send_accepted(
                        shared,
                        sender,
                        cmd_id,
                        "applied",
                        ok_extra("webhook", json!(binding)),
                    ),
                    Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
                }
            }
        }
        "webhook_ingest" => {
            let Some(binding_id) = body.get("bindingId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_binding_id");
            };
            let Some(delivery_id) = body.get("deliveryId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_delivery_id");
            };
            let Some(event_type) = body.get("eventType").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_event_type");
            };
            let Some(timestamp_ms) = body.get("timestampMs").and_then(Value::as_i64) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_timestamp");
            };
            let Some(signature) = body.get("signature").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_signature");
            };
            let binding = match shared.wake_store.get_webhook(binding_id) {
                Ok(Some(existing)) if existing.account_id == account => existing,
                Ok(_) => return session.send_rejected(shared, sender, cmd_id, "not_found"),
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "internal_error"),
            };
            let raw_body = body
                .get("rawBody")
                .or_else(|| body.get("body"))
                .and_then(Value::as_str)
                .unwrap_or("{}")
                .as_bytes();
            let req = InboundWebhookRequest {
                binding_id,
                delivery_id,
                event_type,
                timestamp_ms,
                signature_header: signature,
                raw_body,
                now_ms,
                machine_cap: cap,
            };
            match shared.wake_store.ingest_webhook(req) {
                Ok(res) => {
                    let mut extra = ok_extra("result", json!(res));
                    if matches!(res, WebhookIngestResult::Accepted { .. }) {
                        if let Some(watch_outcome) = try_route_webhook_to_delivery_watch(
                            shared,
                            &account,
                            &binding.thread_id,
                            delivery_id,
                            raw_body,
                            now_ms,
                        ) {
                            extra.insert("watchOutcome".to_owned(), json!(watch_outcome));
                        }
                    }
                    session.send_accepted(shared, sender, cmd_id, "applied", extra)
                }
                Err(WakeError::WebhookUnauthorized(_)) => {
                    session.send_rejected(shared, sender, cmd_id, "webhook_unauthorized")
                }
                Err(WakeError::WebhookRateLimited(_)) => {
                    session.send_rejected(shared, sender, cmd_id, "webhook_rate_limited")
                }
                Err(WakeError::PolicyRejected(_)) => {
                    session.send_rejected(shared, sender, cmd_id, "webhook_policy_rejected")
                }
                Err(_) => session.send_rejected(shared, sender, cmd_id, "webhook_rejected"),
            }
        }
        "plan_lifecycle_create" => {
            let Some(thread_id) = body.get("thread").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_thread");
            };
            let Some(title) = body.get("title").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_title");
            };
            let goal = body.get("goal").and_then(Value::as_str).unwrap_or("");
            let mode = match parse_mode_or_auto(body, "permissionMode") {
                Ok(m) => m,
                Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
            };
            let items: Vec<PlanWorkItem> = match body
                .get("items")
                .cloned()
                .ok_or(())
                .and_then(|v| serde_json::from_value(v).map_err(|_| ()))
            {
                Ok(v) => v,
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "invalid_items"),
            };
            let pr_links: Vec<PrLink> = body
                .get("prLinks")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            match shared.automation_store.create_plan(
                &account, thread_id, title, goal, mode, items, pr_links, now_ms,
            ) {
                Ok(plan) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("plan", json!(plan)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "plan_create_rejected"),
            }
        }
        "plan_lifecycle_list" => {
            let thread = body.get("thread").and_then(Value::as_str);
            match shared
                .automation_store
                .list_plans_for_account(&account, thread)
            {
                Ok(plans) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("plans", json!(plans)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
        }
        "plan_lifecycle_update"
        | "plan_lifecycle_confirm"
        | "plan_lifecycle_request_revision"
        | "plan_lifecycle_assign"
        | "plan_lifecycle_pause"
        | "plan_lifecycle_resume"
        | "plan_lifecycle_complete"
        | "plan_lifecycle_cancel" => {
            let Some(plan_id) = body.get("planId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_plan_id");
            };
            match shared.automation_store.get_plan(plan_id) {
                Ok(Some(existing)) if existing.account_id == account => {}
                Ok(_) => return session.send_rejected(shared, sender, cmd_id, "not_found"),
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
            match op {
                "plan_lifecycle_update" => {
                    let expected_rev = body
                        .get("expectedRevision")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let title = body.get("title").and_then(Value::as_str).map(str::to_owned);
                    let items: Option<Vec<PlanWorkItem>> = body
                        .get("items")
                        .cloned()
                        .and_then(|v| serde_json::from_value(v).ok());
                    let pr_links: Option<Vec<PrLink>> = body
                        .get("prLinks")
                        .cloned()
                        .and_then(|v| serde_json::from_value(v).ok());
                    match shared.automation_store.update_plan(
                        plan_id,
                        expected_rev,
                        title,
                        items,
                        pr_links,
                        now_ms,
                    ) {
                        Ok(plan) => session.send_accepted(
                            shared,
                            sender,
                            cmd_id,
                            "applied",
                            ok_extra("plan", json!(plan)),
                        ),
                        Err(_) => {
                            session.send_rejected(shared, sender, cmd_id, "plan_update_rejected")
                        }
                    }
                }
                "plan_lifecycle_confirm" => {
                    let expected_rev = body
                        .get("expectedRevision")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let mode = match parse_mode_or_auto(body, "permissionMode") {
                        Ok(m) => m,
                        Err(code) => return session.send_rejected(shared, sender, cmd_id, code),
                    };
                    match shared
                        .automation_store
                        .confirm_plan(plan_id, expected_rev, mode, cap, now_ms)
                    {
                        Ok(confirm_out) => {
                            let mut extra = ok_extra("plan", json!(confirm_out.plan));
                            extra.insert("confirmation".to_owned(), json!(confirm_out));
                            session.send_accepted(shared, sender, cmd_id, "applied", extra)
                        }
                        Err(_) => {
                            session.send_rejected(shared, sender, cmd_id, "plan_confirm_rejected")
                        }
                    }
                }
                "plan_lifecycle_request_revision" => {
                    let feedback = body.get("feedback").and_then(Value::as_str).unwrap_or("");
                    match shared
                        .automation_store
                        .request_plan_revision(plan_id, feedback, now_ms)
                    {
                        Ok(plan) => session.send_accepted(
                            shared,
                            sender,
                            cmd_id,
                            "applied",
                            ok_extra("plan", json!(plan)),
                        ),
                        Err(_) => session.send_rejected(shared, sender, cmd_id, "invalid_state"),
                    }
                }
                "plan_lifecycle_assign" => {
                    let Some(item_id) = body.get("itemId").and_then(Value::as_str) else {
                        return session.send_rejected(shared, sender, cmd_id, "missing_item_id");
                    };
                    let Some(subtask_id) = body.get("subtaskId").and_then(Value::as_str) else {
                        return session.send_rejected(shared, sender, cmd_id, "missing_subtask_id");
                    };
                    let owner_machine = body
                        .get("ownerMachine")
                        .and_then(Value::as_str)
                        .unwrap_or(&shared.identity.device);
                    match shared.automation_store.assign_plan_item_to_subtask(
                        plan_id,
                        item_id,
                        subtask_id,
                        owner_machine,
                        now_ms,
                    ) {
                        Ok(plan) => session.send_accepted(
                            shared,
                            sender,
                            cmd_id,
                            "applied",
                            ok_extra("plan", json!(plan)),
                        ),
                        Err(_) => session.send_rejected(shared, sender, cmd_id, "invalid_state"),
                    }
                }
                "plan_lifecycle_pause" => {
                    match shared.automation_store.pause_plan(plan_id, now_ms) {
                        Ok(plan) => session.send_accepted(
                            shared,
                            sender,
                            cmd_id,
                            "applied",
                            ok_extra("plan", json!(plan)),
                        ),
                        Err(_) => session.send_rejected(shared, sender, cmd_id, "invalid_state"),
                    }
                }
                "plan_lifecycle_resume" => {
                    match shared.automation_store.resume_plan(plan_id, now_ms) {
                        Ok(plan) => session.send_accepted(
                            shared,
                            sender,
                            cmd_id,
                            "applied",
                            ok_extra("plan", json!(plan)),
                        ),
                        Err(_) => session.send_rejected(shared, sender, cmd_id, "invalid_state"),
                    }
                }
                "plan_lifecycle_complete" => {
                    let summary = body
                        .get("resultSummary")
                        .and_then(Value::as_str)
                        .unwrap_or("计划已完成");
                    match shared
                        .automation_store
                        .complete_plan(plan_id, summary, now_ms)
                    {
                        Ok(plan) => session.send_accepted(
                            shared,
                            sender,
                            cmd_id,
                            "applied",
                            ok_extra("plan", json!(plan)),
                        ),
                        Err(_) => session.send_rejected(shared, sender, cmd_id, "invalid_state"),
                    }
                }
                _ => {
                    let reason = body.get("reason").and_then(Value::as_str);
                    match shared.automation_store.cancel_plan(plan_id, reason, now_ms) {
                        Ok(plan) => session.send_accepted(
                            shared,
                            sender,
                            cmd_id,
                            "applied",
                            ok_extra("plan", json!(plan)),
                        ),
                        Err(_) => session.send_rejected(shared, sender, cmd_id, "invalid_state"),
                    }
                }
            }
        }
        "child_decision_submit" => {
            let Some(parent_thread) = body
                .get("parentThread")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return session.send_rejected(shared, sender, cmd_id, "missing_parent_thread");
            };
            let Some(subtask_id) = body
                .get("subtaskId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return session.send_rejected(shared, sender, cmd_id, "missing_subtask_id");
            };
            let Some(question) = body
                .get("question")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return session.send_rejected(shared, sender, cmd_id, "missing_question");
            };

            // Fail closed on missing or unknown risk: NEVER default to `DecisionRisk::Routine`!
            let risk: DecisionRisk = match body.get("risk") {
                None | Some(Value::Null) => {
                    return session.send_rejected(shared, sender, cmd_id, "missing_risk");
                }
                Some(v) => match serde_json::from_value::<DecisionRisk>(v.clone()) {
                    Ok(DecisionRisk::Routine) => DecisionRisk::Routine,
                    Ok(DecisionRisk::High) => DecisionRisk::High,
                    Ok(DecisionRisk::Unknown) | Err(_) => {
                        return session.send_rejected(shared, sender, cmd_id, "invalid_risk");
                    }
                },
            };

            // Require an actual live, command-allowed parent thread: NEVER default a missing parent to Auto!
            if !shared.allows_thread_commands(parent_thread) {
                return session.send_rejected(shared, sender, cmd_id, "unknown_parent_thread");
            }
            let Some(parent_state) = shared.threads.lock().unwrap().get(parent_thread).cloned()
            else {
                return session.send_rejected(shared, sender, cmd_id, "unknown_parent_thread");
            };

            // Require an actual bound, non-terminal child subtask belonging to `parent_thread`.
            let Some(orch) = shared.current_orchestrator() else {
                return session.send_rejected(shared, sender, cmd_id, "orchestrator_unavailable");
            };
            let Some(task) = orch.get_task(subtask_id) else {
                return session.send_rejected(shared, sender, cmd_id, "unknown_subtask");
            };
            if task.root_thread != parent_thread {
                return session.send_rejected(shared, sender, cmd_id, "subtask_parent_mismatch");
            }

            let idempotency_key = body
                .get("idempotencyKey")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{parent_thread}:{subtask_id}:{cmd_id}"));

            // Idempotent replay: return previously recorded decision WITHOUT re-delivering to the child,
            // even if the subtask already finished running after the original delivery!
            if let Ok(Some(existing)) = shared
                .automation_store
                .get_decision_by_idempotency(&idempotency_key)
            {
                let account_ok = existing
                    .account_id
                    .as_deref()
                    .is_none_or(|a| a == account);
                if account_ok
                    && existing.parent_thread_id == parent_thread
                    && existing.subtask_id == subtask_id
                {
                    return session.send_accepted(
                        shared,
                        sender,
                        cmd_id,
                        "applied",
                        ok_extra("decision", json!(existing)),
                    );
                }
                return session.send_rejected(shared, sender, cmd_id, "idempotency_conflict");
            }

            if task.state.is_terminal() {
                return session.send_rejected(shared, sender, cmd_id, "subtask_terminal");
            }

            // Authoritative machine & remote binding derived from the bound subtask, never spoofed.
            let child_machine_id = task.target_machine.clone();
            if let Some(claimed_machine) = body.get("childMachineId").and_then(Value::as_str) {
                if claimed_machine != child_machine_id {
                    return session.send_rejected(shared, sender, cmd_id, "child_machine_mismatch");
                }
            }
            let remote = child_machine_id != shared.identity.device;

            let parent_mode = match body.get("parentMode").and_then(Value::as_str) {
                None => parent_state.mode,
                Some(raw) => match parse_permission_mode_strict(raw) {
                    Ok(m) => clamp_mode(m, parent_state.mode),
                    Err(_) => {
                        return session.send_rejected(shared, sender, cmd_id, "invalid_permission_mode");
                    }
                },
            };
            let requested_mode = match body.get("requestedMode").and_then(Value::as_str) {
                None => task.mode,
                Some(raw) => match parse_permission_mode_strict(raw) {
                    Ok(m) => m,
                    Err(_) => {
                        return session.send_rejected(shared, sender, cmd_id, "invalid_permission_mode");
                    }
                },
            };

            let requested_trusted = body
                .get("trustedMachine")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            // Verified peer trust check: an unlisted/non-machine remote device can NEVER claim trusted_machine=true!
            let trusted_machine = if !remote {
                true
            } else if requested_trusted {
                let is_verified_machine = session
                    .list
                    .require_active(&child_machine_id, Some(DeviceRole::Machine))
                    .is_ok();
                let cfg = shared.config.lock().unwrap();
                let rule = cfg.task_policy_peers.iter().find(|p| p.source == child_machine_id);
                let peer_policy_trusted =
                    rule.map_or_else(|| cfg.accepts_account_tasks(), |rule| rule.decision == "accept");
                is_verified_machine && peer_policy_trusted
            } else {
                false
            };

            // Bind strictly to an actual matching open pending child request (`BlockingQuestion` or `InteractionBroker`).
            let explicit_req_id = body
                .get("requestId")
                .or_else(|| body.get("questionId"))
                .and_then(Value::as_str);
            let Some(bound_req) =
                bind_pending_child_request(shared, &task, explicit_req_id, Some(question))
            else {
                return session.send_rejected(
                    shared,
                    sender,
                    cmd_id,
                    "no_matching_pending_child_request",
                );
            };

            let bound_options = {
                let req_opts = bound_req.options();
                if !req_opts.is_empty() {
                    req_opts
                } else {
                    body.get("options")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(str::to_owned))
                                .collect()
                        })
                        .unwrap_or_default()
                }
            };
            let task_project = orch
                .task_project(&task.task_id)
                .filter(|p| !p.trim().is_empty() && p != crate::engine::NO_PROJECT);
            let out_of_scope = body
                .get("outOfScope")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || match (&parent_state.project_id, &task_project) {
                    (Some(parent_proj), Some(child_proj)) => parent_proj != child_proj,
                    (None, Some(_)) => true,
                    _ => false,
                };

            let mut input = ChildDecisionInput {
                account_id: Some(account.clone()),
                parent_thread_id: parent_thread.to_owned(),
                subtask_id: subtask_id.to_owned(),
                request_id: Some(bound_req.request_id().to_owned()),
                child_thread_id: Some(task.child_thread.clone()),
                child_machine_id,
                remote,
                trusted_machine,
                question: bound_req.prompt_text(),
                options: bound_options,
                recommended_answer: body
                    .get("recommendedAnswer")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                parent_context_rationale: body
                    .get("rationale")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                risk,
                requires_secret: body
                    .get("requiresSecret")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                out_of_scope,
                explicit_ask: body
                    .get("explicitAsk")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                needs_human_choice: body
                    .get("needsHumanChoice")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                parent_mode,
                requested_mode,
                machine_cap: cap,
                executed_delivery: None,
                idempotency_key,
                now_ms,
            };

            // Only deliver and mark executed if policy explicitly allows Auto!
            match AutomationStore::evaluate_child_decision_policy(&input) {
                Ok(ChildDecisionPolicyVerdict::AutoAllowed { answer, .. }) => {
                    let responder = format!("parent_agent:{parent_thread}");
                    match deliver_bound_child_answer(
                        shared,
                        &orch,
                        &task,
                        &bound_req,
                        &answer,
                        &responder,
                        now_ms,
                    ) {
                        Ok(delivery) => {
                            input.executed_delivery = Some(delivery);
                        }
                        Err(reason) => {
                            return session.send_rejected(shared, sender, cmd_id, reason);
                        }
                    }
                }
                Ok(ChildDecisionPolicyVerdict::EscalateToUser { .. }) => {}
                Err(_) => {
                    return session.send_rejected(shared, sender, cmd_id, "decision_rejected");
                }
            }

            match shared.automation_store.evaluate_child_decision(input) {
                Ok(rec) => {
                    if rec.state == ChildDecisionState::PendingUser {
                        let notice = RecordBody {
                            item: format!("ntc_decision_{}", rec.id),
                            kind: "notice".to_owned(),
                            run: None,
                            ts: now_ms,
                            status: "completed".to_owned(),
                            data: json!({
                                "title": format!("子任务需要你的确认：{}", rec.subtask_id),
                                "body": rec.question,
                                "automationKind": "child_decision_escalated",
                                "decisionId": rec.id,
                                "subtaskId": rec.subtask_id,
                                "requestId": rec.request_id,
                                "policyBasis": rec.policy_basis,
                            }),
                            native: None,
                        };
                        let _ = shared.emit_thread_record(&rec.parent_thread_id, &notice);
                    }
                    session.send_accepted(
                        shared,
                        sender,
                        cmd_id,
                        "applied",
                        ok_extra("decision", json!(rec)),
                    )
                }
                Err(_) => session.send_rejected(shared, sender, cmd_id, "decision_rejected"),
            }
        }
        "child_decision_answer" => {
            let Some(decision_id) = body.get("decisionId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_decision_id");
            };
            let approved = body.get("approved").and_then(Value::as_bool).unwrap_or(false);
            let answer_text = body.get("answer").and_then(Value::as_str).unwrap_or("");
            let rationale = body.get("rationale").and_then(Value::as_str);

            let existing = match shared.automation_store.get_decision(decision_id) {
                Ok(Some(rec))
                    if rec
                        .account_id
                        .as_deref()
                        .is_none_or(|a| a == account) =>
                {
                    rec
                }
                Ok(_) => return session.send_rejected(shared, sender, cmd_id, "not_found"),
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "internal_error"),
            };
            if existing.state != ChildDecisionState::PendingUser {
                return session.send_rejected(shared, sender, cmd_id, "decision_already_resolved");
            }
            if !shared.allows_thread_commands(&existing.parent_thread_id) {
                return session.send_rejected(shared, sender, cmd_id, "unknown_parent_thread");
            }

            let delivery = if approved {
                if answer_text.trim().is_empty() {
                    return session.send_rejected(shared, sender, cmd_id, "missing_answer");
                }
                let Some(orch) = shared.current_orchestrator() else {
                    return session.send_rejected(shared, sender, cmd_id, "orchestrator_unavailable");
                };
                let Some(task) = orch.get_task(&existing.subtask_id) else {
                    return session.send_rejected(shared, sender, cmd_id, "unknown_subtask");
                };
                if task.root_thread != existing.parent_thread_id || task.state.is_terminal() {
                    return session.send_rejected(shared, sender, cmd_id, "stale_child_request");
                }
                let Some(bound_req) = bind_pending_child_request(
                    shared,
                    &task,
                    existing.request_id.as_deref(),
                    Some(&existing.question),
                ) else {
                    return session.send_rejected(shared, sender, cmd_id, "stale_child_request");
                };
                let responder = format!("user:{}", sender.device);
                match deliver_bound_child_answer(
                    shared,
                    &orch,
                    &task,
                    &bound_req,
                    answer_text,
                    &responder,
                    now_ms,
                ) {
                    Ok(del) => Some(del),
                    Err(reason) => return session.send_rejected(shared, sender, cmd_id, reason),
                }
            } else {
                // If user rejected a declinable pending InteractionBroker question, decline it cleanly.
                if let Some(orch) = shared.current_orchestrator() {
                    if let Some(task) = orch.get_task(&existing.subtask_id) {
                        if let Some(BoundChildRequest::InteractionQuestion(snap)) =
                            bind_pending_child_request(
                                shared,
                                &task,
                                existing.request_id.as_deref(),
                                Some(&existing.question),
                            )
                        {
                            if snap.declinable {
                                if let Ok(res) = shared.interactions.resolve_question(
                                    &snap.thread,
                                    &snap.item_id,
                                    &snap.request_id,
                                    &snap.bind,
                                    "user",
                                    std::collections::BTreeMap::new(),
                                    true,
                                    &format!("user:{}", sender.device),
                                ) {
                                    let rec = build_question_resolved_record(
                                        &snap.item_id,
                                        None,
                                        now_ms,
                                        &snap.request_id,
                                        &snap.bind,
                                        "",
                                        &snap.questions,
                                        &res,
                                    );
                                    let _ = shared.emit_thread_record(&snap.thread, &rec);
                                }
                            }
                        }
                    }
                }
                None
            };

            match shared.automation_store.answer_escalated_decision(
                decision_id,
                approved,
                answer_text,
                rationale,
                delivery,
                now_ms,
            ) {
                Ok(rec) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("decision", json!(rec)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "decision_already_resolved"),
            }
        }
        "child_decision_list" => {
            let parent_thread = body.get("parentThread").and_then(Value::as_str);
            match shared.automation_store.list_decisions(parent_thread) {
                Ok(decisions) => {
                    let scoped: Vec<_> = decisions
                        .into_iter()
                        .filter(|d| {
                            d.account_id.as_deref() == Some(account.as_str())
                                || (d.account_id.is_none()
                                    && shared.allows_thread_commands(&d.parent_thread_id))
                        })
                        .collect();
                    session.send_accepted(
                        shared,
                        sender,
                        cmd_id,
                        "applied",
                        ok_extra("decisions", json!(scoped)),
                    )
                }
                Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
        }
        "delivery_watch_register" => {
            let Some(thread_id) = body.get("thread").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_thread");
            };
            let Some(repo) = body.get("repo").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_repo");
            };
            let Some(commit_sha) = body.get("commitSha").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_commit_sha");
            };
            let kind: WatchKind = body
                .get("kind")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or(WatchKind::Ci);
            let req = RegisterWatchRequest {
                account_id: account,
                thread_id: thread_id.to_owned(),
                plan_id: body.get("planId").and_then(Value::as_str).map(str::to_owned),
                plan_item_id: body
                    .get("planItemId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                subtask_id: body
                    .get("subtaskId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                kind,
                repo: repo.to_owned(),
                pr_number: body.get("prNumber").and_then(Value::as_u64),
                pr_url: body.get("prUrl").and_then(Value::as_str).map(str::to_owned),
                commit_sha: commit_sha.to_owned(),
                workflow: body
                    .get("workflow")
                    .and_then(Value::as_str)
                    .unwrap_or("ci")
                    .to_owned(),
                environment: body
                    .get("environment")
                    .and_then(Value::as_str)
                    .unwrap_or("ci")
                    .to_owned(),
                deployment_version: body
                    .get("deploymentVersion")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                timeout_ms: body
                    .get("timeoutMs")
                    .and_then(Value::as_i64)
                    .unwrap_or(1_800_000),
                now_ms,
            };
            match shared.automation_store.register_watch(req) {
                Ok(watch) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("watch", json!(watch)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "watch_register_rejected"),
            }
        }
        "delivery_watch_event" => {
            let event: ExternalStatusEvent = match body
                .get("event")
                .cloned()
                .ok_or(())
                .and_then(|v| serde_json::from_value(v).map_err(|_| ()))
            {
                Ok(e) => e,
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "invalid_event"),
            };
            match shared.automation_store.get_watch(&event.watch_id) {
                Ok(Some(existing)) if existing.account_id == account => {}
                Ok(_) => return session.send_rejected(shared, sender, cmd_id, "not_found"),
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
            match shared.automation_store.ingest_status_event(event) {
                Ok(outcome) => {
                    emit_watch_continuation_notice(shared, &outcome, now_ms);
                    session.send_accepted(
                        shared,
                        sender,
                        cmd_id,
                        "applied",
                        ok_extra("watchOutcome", json!(outcome)),
                    )
                }
                Err(_) => session.send_rejected(shared, sender, cmd_id, "watch_event_rejected"),
            }
        }
        "delivery_watch_cancel" => {
            let Some(watch_id) = body.get("watchId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_watch_id");
            };
            match shared.automation_store.get_watch(watch_id) {
                Ok(Some(existing)) if existing.account_id == account => {}
                Ok(_) => return session.send_rejected(shared, sender, cmd_id, "not_found"),
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
            match shared.automation_store.cancel_watch(watch_id, now_ms) {
                Ok(watch) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("watch", json!(watch)),
                ),
                Err(crate::plan_lifecycle::AutomationError::InvalidState(_)) => {
                    session.send_rejected(shared, sender, cmd_id, "invalid_state")
                }
                Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
        }
        "delivery_watch_list" => {
            let thread = body.get("thread").and_then(Value::as_str);
            match shared
                .automation_store
                .list_watches_for_account(&account, thread)
            {
                Ok(watches) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("watches", json!(watches)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
        }
        "browser_share_create" => {
            let Some(thread_id) = body.get("thread").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_thread");
            };
            let Some(allowed_origin) = body.get("allowedOrigin").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_origin");
            };
            let Some(allowed_tab_id) = body.get("allowedTabId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_tab_id");
            };
            let scope: BrowserShareScope = body
                .get("scope")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or(BrowserShareScope::ReadOnly);
            let target_machine_id = body
                .get("targetMachineId")
                .and_then(Value::as_str)
                .unwrap_or(&shared.identity.device);
            if target_machine_id != shared.identity.device {
                return session.send_rejected(shared, sender, cmd_id, "wrong_target_machine");
            }
            // Nothing could ever happen in a tab that is not attached, or that shows another site.
            let attached = shared.browser_shares.attached_tabs(&account);
            if !attached.iter().any(|tab| tab.tab_id == allowed_tab_id && tab.current_origin == allowed_origin) {
                return session.send_rejected(shared, sender, cmd_id, "browser_tab_unavailable");
            }
            let req = CreateBrowserShareRequest {
                account_id: account,
                thread_id: thread_id.to_owned(),
                owner_device_id: sender.device.clone(),
                target_machine_id: target_machine_id.to_owned(),
                label: body
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or("共享标签页")
                    .to_owned(),
                scope,
                allowed_origin: allowed_origin.to_owned(),
                allowed_tab_id: allowed_tab_id.to_owned(),
                allowed_path_prefix: body
                    .get("allowedPathPrefix")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                ttl_ms: body.get("ttlMs").and_then(Value::as_i64).unwrap_or(900_000),
                now_ms,
            };
            match shared.browser_shares.create_session(req) {
                Ok(share) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("session", json!(share)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "browser_share_rejected"),
            }
        }
        "browser_share_revoke" => {
            let Some(session_id) = body.get("sessionId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_session_id");
            };
            match shared.browser_shares.get_session(session_id) {
                Ok(Some(existing)) if existing.account_id == account => {}
                Ok(_) => return session.send_rejected(shared, sender, cmd_id, "not_found"),
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
            let reason = body
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("user_revoked");
            match shared.browser_shares.revoke_session(session_id, reason, now_ms) {
                Ok(share) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("session", json!(share)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
        }
        "browser_share_authorize" => {
            let Some(session_id) = body.get("sessionId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_session_id");
            };
            let Some(tab_id) = body.get("tabId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_tab_id");
            };
            let Some(target_url) = body.get("targetUrl").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_target_url");
            };
            let action: BrowserActionKind = match body
                .get("action")
                .cloned()
                .ok_or(())
                .and_then(|v| serde_json::from_value(v).map_err(|_| ()))
            {
                Ok(a) => a,
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "invalid_action"),
            };
            match shared.browser_shares.get_session(session_id) {
                Ok(Some(existing)) if existing.account_id == account => {}
                Ok(_) => return session.send_rejected(shared, sender, cmd_id, "not_found"),
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
            let decision = shared.browser_shares.authorize_action(BrowserActionRequest {
                session_id,
                tab_id,
                target_url,
                action,
                selector_hint: body.get("selectorHint").and_then(Value::as_str),
                now_ms,
            });
            match decision {
                Ok(d) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("decision", json!(d)),
                ),
                Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
        }
        "browser_share_execute" => {
            let Some(session_id) = body.get("sessionId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_session_id");
            };
            let Some(tab_id) = body.get("tabId").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_tab_id");
            };
            let Some(target_url) = body.get("targetUrl").and_then(Value::as_str) else {
                return session.send_rejected(shared, sender, cmd_id, "missing_target_url");
            };
            let action: BrowserActionKind = match body
                .get("action")
                .cloned()
                .ok_or(())
                .and_then(|v| serde_json::from_value(v).map_err(|_| ()))
            {
                Ok(a) => a,
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "invalid_action"),
            };
            match shared.browser_shares.get_session(session_id) {
                Ok(Some(existing)) if existing.account_id == account => {}
                Ok(_) => return session.send_rejected(shared, sender, cmd_id, "not_found"),
                Err(_) => return session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
            let exec_res = shared.browser_shares.execute_authorized_action(BrowserExecuteRequest {
                account_id: &account,
                actor_device_id: &sender.device,
                session_id,
                tab_id,
                target_url,
                action,
                selector_hint: body.get("selectorHint").and_then(Value::as_str),
                input_text: body.get("text").and_then(Value::as_str),
                now_ms,
            });
            match exec_res {
                Ok(result) => session.send_accepted(
                    shared,
                    sender,
                    cmd_id,
                    "applied",
                    ok_extra("execution", json!(result)),
                ),
                Err(BrowserShareError::BridgeUnavailable(_)) => {
                    session.send_rejected(shared, sender, cmd_id, "bridge_unavailable")
                }
                Err(BrowserShareError::NotFound(_)) => {
                    session.send_rejected(shared, sender, cmd_id, "not_found")
                }
                Err(_) => session.send_rejected(shared, sender, cmd_id, "browser_execute_failed"),
            }
        }
        "browser_share_list" => {
            let thread = body.get("thread").and_then(Value::as_str);
            match shared
                .browser_shares
                .list_sessions_for_account(&account, thread)
            {
                Ok(sessions) => {
                    let mut extra = ok_extra("sessions", json!(sessions));
                    let tabs = shared.browser_shares.attached_tabs(&account);
                    extra.insert(
                        "tabs".into(),
                        tabs.iter().map(|tab| json!({ "id": tab.tab_id, "url": tab.current_url, "origin": tab.current_origin })).collect(),
                    );
                    session.send_accepted(shared, sender, cmd_id, "applied", extra)
                }
                Err(_) => session.send_rejected(shared, sender, cmd_id, "internal_error"),
            }
        }
        _ => session.send_rejected(shared, sender, cmd_id, "unsupported_op"),
    }
}
