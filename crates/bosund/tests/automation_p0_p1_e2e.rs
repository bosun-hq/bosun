//! End-to-end integration tests for Bosun P0 (#1-#4) & P1 (#5, #8) automation subsystems.
//!
//! All tests run hermetically against temporary SQLite WAL files, an in-process `RunningDaemon` +
//! `LocalRelayBroker` with real v0 Ed25519/XChaCha20 encrypted commands, and a strictly test-only
//! in-memory `BrowserTabAdapter` fixture — zero external network calls, zero real credentials,
//! zero production accounts or personal browser profiles.

use bosund::approvals::{compute_question_bind, QuestionDef, QuestionOptionDef};
use bosund::browser_share::{
    BrowserActionDecision, BrowserActionKind, BrowserActionRequest, BrowserExecuteRequest,
    BrowserExecuteResult, BrowserShareError, BrowserShareScope, BrowserShareStore,
    BrowserTabAdapter, BrowserTabAttachment, CreateBrowserShareRequest, TabAdapterOutput,
    VerifiedTabActionContext,
};
use bosund::config::{load_or_create_identity, BosunPaths};
use bosund::crypto::{
    b64u, build_command, create_device, open_command, random_bytes, relay_auth_response,
    result_command_id, thread_id_of, DeviceIdentity, DeviceRole, RelayAuthChallenge,
};
use bosund::engine::{start_daemon, DaemonRunOptions};
use bosund::identity_ext::{
    build_add_entry, create_local_identity_bundle, join_request, DeviceList,
};
use bosund::local_relay::{InProcessRelayClient, LocalRelayBroker, LocalRelayOptions};
use bosund::plan_lifecycle::{
    AutomationError, AutomationStore, ChildDecisionDelivery, ChildDecisionInput,
    ChildDecisionState, DecisionRisk, DecisionSource, ExternalEventStatus, ExternalStatusEvent,
    PlanItemStage, PlanStatus, PlanWorkItem, PrLink, RegisterWatchRequest, WatchEventOutcome,
    WatchKind, WatchState,
};
use bosund::protocol::{
    CommandEnvelope, LoginState, PermissionMode, RecordBody, RuntimeId, RuntimeSummary,
    TaskSpawnRequest, TaskState,
};
use bosund::runtimes::discovery::DiscoveredRuntime;
use bosund::wake::{
    next_cron_trigger_ms, sign_webhook_payload, CreateWebhookRequest, InboundWebhookRequest,
    MisfirePolicy, ScheduleWakeRequest, WakeAction, WakeError, WakeKind, WakeSchedulerStore,
    WakeState, WebhookIngestResult,
};
use chrono::TimeZone;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;

fn make_at_wake(store: &WakeSchedulerStore, key: &str, run_at_ms: i64) -> bosund::wake::WakeJob {
    store
        .schedule_wake(ScheduleWakeRequest {
            account_id: "acc_e2e".into(),
            thread_id: format!("thr_{key}"),
            machine_id: "dev_machine_a".into(),
            title: format!("Wake {key}"),
            kind: WakeKind::At,
            action: WakeAction::NotifyOnly,
            owner_device_id: Some("dev_client".into()),
            continuation_prompt: None,
            timezone: "UTC".into(),
            run_at_ms: Some(run_at_ms),
            delay_ms: None,
            interval_ms: None,
            cron_expr: None,
            misfire_policy: MisfirePolicy::CoalesceOnce,
            max_retries: Some(2),
            min_interval_ms: Some(5_000),
            idempotency_key: Some(key.into()),
            permission_mode: PermissionMode::AutoEdit,
            machine_cap: PermissionMode::AutoEdit,
            project_id: Some("proj_bosun".into()),
            payload: serde_json::json!({ "note": key }),
            now_ms: 1_000,
        })
        .unwrap()
}

// ---------------------------------------------------------------------------
// P0 (1): Durable Wake Timers, Crash Recovery, Offline Catch-up & Race Guards
// ---------------------------------------------------------------------------

#[test]
fn p0_wake_restart_recovery_bounded_retries_and_run_binding() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("automation.sqlite");

    // 1. Claim a job due at 10_000, drop store before finish_run (simulated crash), reopen at 100_000.
    let store = WakeSchedulerStore::open(&db_path).unwrap();
    let job = make_at_wake(&store, "restart_case", 10_000);
    let claimed_1 = store.claim_due_jobs("dev_machine_a", true, 10_000, 10).unwrap();
    assert_eq!(claimed_1.len(), 1);
    let stale_run_id = claimed_1[0].run_id.clone();
    drop(store);

    let store = WakeSchedulerStore::open(&db_path).unwrap();
    assert_eq!(store.recover_after_restart(100_000).unwrap(), 1);
    let recovered = store.get_job(&job.id).unwrap().unwrap();
    assert_eq!(recovered.state, WakeState::Scheduled);
    assert_eq!(recovered.retry_count, 1);

    // Must claim ONCE across 110_000 and 1_000_000 (not permanently stalled, not duplicated!).
    let mut claimed_2 = store.claim_due_jobs("dev_machine_a", true, 110_000, 10).unwrap();
    claimed_2.extend(store.claim_due_jobs("dev_machine_a", true, 1_000_000, 10).unwrap());
    assert_eq!(claimed_2.len(), 1);

    // Stale pre-restart run_id MUST be rejected without mutating the active recovered job!
    let stale_err = store.finish_run(&job.id, &stale_run_id, true, Some("stale"), 111_000);
    assert!(matches!(stale_err, Err(WakeError::InvalidState(_))));
    assert_eq!(store.get_job(&job.id).unwrap().unwrap().state, WakeState::Running);

    // Completing with the active recovered run_id transitions cleanly to Completed.
    let done = store
        .finish_run(&job.id, &claimed_2[0].run_id, true, Some("ok"), 112_000)
        .unwrap();
    assert_eq!(done.state, WakeState::Completed);

    // Repeating finish_run on an already-succeeded run_id is rejected cleanly.
    let repeat_err = store.finish_run(&job.id, &claimed_2[0].run_id, true, Some("dup"), 113_000);
    assert!(matches!(repeat_err, Err(WakeError::InvalidState(_))));

    // 2. Transactional binding: claiming jobs A and B, run_id_of_A CANNOT complete job B!
    let job_a = make_at_wake(&store, "job_a", 200_000);
    let job_b = make_at_wake(&store, "job_b", 200_000);
    let claimed_pair = store.claim_due_jobs("dev_machine_a", true, 200_000, 10).unwrap();
    assert_eq!(claimed_pair.len(), 2);
    let run_a = claimed_pair.iter().find(|c| c.job.id == job_a.id).unwrap();
    let run_b = claimed_pair.iter().find(|c| c.job.id == job_b.id).unwrap();

    let mismatch = store.finish_run(&job_b.id, &run_a.run_id, true, Some("wrong"), 201_000);
    assert!(matches!(mismatch, Err(WakeError::InvalidState(_))));
    assert_eq!(store.get_job(&job_b.id).unwrap().unwrap().state, WakeState::Running);
    assert_eq!(store.get_job(&job_a.id).unwrap().unwrap().state, WakeState::Running);

    // Proper run_ids complete each cleanly.
    assert_eq!(
        store
            .finish_run(&job_a.id, &run_a.run_id, true, Some("a_done"), 202_000)
            .unwrap()
            .state,
        WakeState::Completed
    );
    assert_eq!(
        store
            .finish_run(&job_b.id, &run_b.run_id, true, Some("b_done"), 202_000)
            .unwrap()
            .state,
        WakeState::Completed
    );

    // 3. Bounded crash-recovery budget: crashing beyond max_retries=2 exhausts the job!
    let budget_job = make_at_wake(&store, "budget", 300_000);
    for step in 0..3 {
        let t = 300_000 + step * 50_000;
        let c = store.claim_due_jobs("dev_machine_a", true, t, 10).unwrap();
        assert_eq!(c.len(), 1);
        store.recover_after_restart(t + 10_000).unwrap();
    }
    let exhausted = store.get_job(&budget_job.id).unwrap().unwrap();
    assert_eq!(exhausted.state, WakeState::Exhausted);
    assert!(exhausted.next_run_at_ms.is_none());
}

#[test]
fn p0_wake_offline_coalesce_once_cancellation_race_and_frequency_floor() {
    let store = WakeSchedulerStore::open_in_memory().unwrap();

    // Loop-frequency floor: interval < min_interval_ms rejected!
    let too_fast = store.schedule_wake(ScheduleWakeRequest {
        account_id: "acc_e2e".into(),
        thread_id: "thr_fast".into(),
        machine_id: "dev_machine_a".into(),
        title: "Too fast loop".into(),
        kind: WakeKind::NextCheck,
        action: WakeAction::NotifyOnly,
        owner_device_id: Some("dev_client".into()),
        continuation_prompt: None,
        timezone: "Asia/Shanghai".into(),
        run_at_ms: None,
        delay_ms: None,
        interval_ms: Some(1_000),
        cron_expr: None,
        misfire_policy: MisfirePolicy::CoalesceOnce,
        max_retries: Some(3),
        min_interval_ms: Some(5_000),
        idempotency_key: None,
        permission_mode: PermissionMode::AutoEdit,
        machine_cap: PermissionMode::AutoEdit,
        project_id: None,
        payload: serde_json::json!({}),
        now_ms: 1_000,
    });
    assert!(matches!(too_fast, Err(WakeError::InvalidInput(_))));

    // Offline machine: due job transitions to WaitingOnline, and returning online hours later
    // coalesces ALL missed triggers into ONE single catch-up firing!
    let base_ts = chrono::Utc.with_ymd_and_hms(2026, 6, 1, 8, 0, 0).unwrap().timestamp_millis();
    let cron_job = store
        .schedule_wake(ScheduleWakeRequest {
            account_id: "acc_e2e".into(),
            thread_id: "thr_cron".into(),
            machine_id: "dev_laptop".into(),
            title: "Hourly health check".into(),
            kind: WakeKind::Cron,
            action: WakeAction::NotifyOnly,
            owner_device_id: Some("dev_client".into()),
            continuation_prompt: None,
            timezone: "Asia/Shanghai".into(),
            run_at_ms: None,
            delay_ms: None,
            interval_ms: None,
            cron_expr: Some("0 * * * *".into()),
            misfire_policy: MisfirePolicy::CoalesceOnce,
            max_retries: Some(3),
            min_interval_ms: Some(5_000),
            idempotency_key: Some("hourly_check".into()),
            permission_mode: PermissionMode::ReadOnly,
            machine_cap: PermissionMode::AutoEdit,
            project_id: None,
            payload: serde_json::json!({}),
            now_ms: base_ts,
        })
        .unwrap();

    // Machine sleeps for 3 hours (misses 09:00, 10:00, 11:00)
    let wake_up_ts = base_ts + 3 * 3_600_000 + 600_000;
    let none = store.claim_due_jobs("dev_laptop", false, wake_up_ts, 10).unwrap();
    assert!(none.is_empty());
    assert_eq!(store.get_job(&cron_job.id).unwrap().unwrap().state, WakeState::WaitingOnline);

    // Machine comes back online -> CoalesceOnce fires EXACTLY ONCE at wake_up_ts, then schedules 12:00!
    let online_jobs = store.on_machine_online("dev_laptop", wake_up_ts).unwrap();
    assert_eq!(online_jobs.len(), 1);
    let claimed = store.claim_due_jobs("dev_laptop", true, wake_up_ts, 10).unwrap();
    assert_eq!(claimed.len(), 1);
    let finished = store
        .finish_run(&cron_job.id, &claimed[0].run_id, true, Some("caught_up"), wake_up_ts + 500)
        .unwrap();
    assert_eq!(finished.state, WakeState::Scheduled);
    assert!(finished.next_run_at_ms.unwrap() > wake_up_ts);

    // Cancellation race: cancel while running -> finish_run MUST stay Cancelled and NEVER reschedule!
    let next_slot = finished.next_run_at_ms.unwrap();
    let claimed_2 = store.claim_due_jobs("dev_laptop", true, next_slot, 10).unwrap();
    assert_eq!(claimed_2.len(), 1);
    store.cancel_job(&cron_job.id, next_slot + 50).unwrap();
    let after_finish = store
        .finish_run(&cron_job.id, &claimed_2[0].run_id, true, Some("late_ok"), next_slot + 100)
        .unwrap();
    assert_eq!(after_finish.state, WakeState::Cancelled);
    assert!(after_finish.next_run_at_ms.is_none());
    assert!(store.claim_due_jobs("dev_laptop", true, next_slot + 7_200_000, 10).unwrap().is_empty());
}

// ---------------------------------------------------------------------------
// P0 (2) + (3) + (4): Complete Cross-Machine Acceptance E2E
// ---------------------------------------------------------------------------

#[test]
fn p0_cross_machine_plan_parent_decision_ci_watch_restart_and_cancel_e2e() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("automation.sqlite");
    let commit_new = "a".repeat(40);
    let commit_old = "b".repeat(40);

    let (plan_id, watch_id) = {
        let store = AutomationStore::open(&db_path).unwrap();

        // 1. Parent thread on Machine A creates a multi-step Plan
        let plan = store
            .create_plan(
                "acc_e2e",
                "thr_parent_a",
                "发布构建与 CI 验证计划",
                "跨机在 Machine B 运行构建并通过 CI 检查",
                PermissionMode::AutoEdit,
                vec![
                    PlanWorkItem {
                        id: "item_build".into(),
                        title: "在 Machine B 执行构建与测试".into(),
                        owner: "parent".into(),
                        owner_machine: Some("dev_machine_a".into()),
                        stage: PlanItemStage::Planning,
                        progress: "待确认".into(),
                        depends_on: vec![],
                        external_wait: None,
                        pending_decision_id: None,
                        subtask_id: None,
                        pr_url: None,
                        outcome: None,
                    },
                    PlanWorkItem {
                        id: "item_ci".into(),
                        title: "等待 GitHub CI 与预发部署检查".into(),
                        owner: "parent".into(),
                        owner_machine: None,
                        stage: PlanItemStage::Backlog,
                        progress: "待构建完成".into(),
                        depends_on: vec!["item_build".into()],
                        external_wait: None,
                        pending_decision_id: None,
                        subtask_id: None,
                        pr_url: None,
                        outcome: None,
                    },
                ],
                vec![PrLink {
                    repo: "acme/bosun".into(),
                    number: 42,
                    url: "https://example.local/acme/bosun/pull/42".into(),
                    commit_sha: Some(commit_new.clone()),
                    state: "open".into(),
                }],
                1_000,
            )
            .unwrap();
        assert_eq!(plan.status, PlanStatus::WaitingUser);

        // Request revision (`退回重拟`) does not execute, then update & confirm ONCE!
        let rev_req = store.request_plan_revision(&plan.id, "补充部署版本号校验", 1_100).unwrap();
        assert_eq!(rev_req.status, PlanStatus::RevisionRequested);
        assert_eq!(rev_req.confirmed_executions, 0);

        let updated = store
            .update_plan(&plan.id, 1, Some("发布构建与 CI 验证计划 v2".into()), None, None, 1_200)
            .unwrap();
        assert_eq!(updated.revision, 2);
        // Stale revision edit must fail with RevisionConflict
        assert!(matches!(
            store.update_plan(&plan.id, 1, Some("stale".into()), None, None, 1_250),
            Err(AutomationError::RevisionConflict { .. })
        ));

        // Confirm Plan: first confirmation executes, duplicate replay is strictly idempotent!
        let c1 = store
            .confirm_plan(&plan.id, 2, PermissionMode::AutoEdit, PermissionMode::AutoEdit, 1_300)
            .unwrap();
        assert!(c1.executed);
        assert_eq!(c1.plan.confirmed_executions, 1);
        let c2 = store
            .confirm_plan(&plan.id, 2, PermissionMode::AutoEdit, PermissionMode::AutoEdit, 1_301)
            .unwrap();
        assert!(!c2.executed);
        assert_eq!(c2.plan.confirmed_executions, 1);

        // 2. Delegate item_build to trusted Machine B
        let assigned = store
            .assign_plan_item_to_subtask(&plan.id, "item_build", "sub_b_1", "dev_machine_b", 1_400)
            .unwrap();
        assert_eq!(assigned.status, PlanStatus::Running);

        // 3. Child asks a routine in-scope decision on trusted Machine B:
        //    (a) Unknown/default risk MUST escalate — NEVER default to routine Auto!
        let unknown_risk = store
            .evaluate_child_decision(ChildDecisionInput {
                account_id: Some("acc_e2e".into()),
                parent_thread_id: "thr_parent_a".into(),
                subtask_id: "sub_b_1".into(),
                request_id: Some("q_unknown_1".into()),
                child_thread_id: Some("thr_child_b_1".into()),
                child_machine_id: "dev_machine_b".into(),
                remote: true,
                trusted_machine: true,
                question: "未知风险项是否自动放行？".into(),
                options: vec!["放行".into(), "拒绝".into()],
                recommended_answer: Some("放行".into()),
                parent_context_rationale: None,
                risk: DecisionRisk::default(),
                requires_secret: false,
                out_of_scope: false,
                explicit_ask: false,
                needs_human_choice: false,
                parent_mode: PermissionMode::AutoEdit,
                requested_mode: PermissionMode::AutoEdit,
                machine_cap: PermissionMode::AutoEdit,
                executed_delivery: Some(ChildDecisionDelivery {
                    path: "remote_task_send".into(),
                    delivered_at_ms: 1_480,
                }),
                idempotency_key: "dec_unknown_risk_1".into(),
                now_ms: 1_480,
            })
            .unwrap();
        assert_eq!(unknown_risk.risk, DecisionRisk::Unknown);
        assert_eq!(unknown_risk.state, ChildDecisionState::PendingUser);
        assert!(!unknown_risk.delivered);
        assert!(unknown_risk.answer.is_none());
        assert_eq!(unknown_risk.policy_basis.as_deref(), Some("unknown_risk"));

        //    (b) Unbound child request (request_id = None) MUST escalate — NEVER auto-resolve!
        let unbound_req = store
            .evaluate_child_decision(ChildDecisionInput {
                account_id: Some("acc_e2e".into()),
                parent_thread_id: "thr_parent_a".into(),
                subtask_id: "sub_b_1".into(),
                request_id: None,
                child_thread_id: None,
                child_machine_id: "dev_machine_b".into(),
                remote: true,
                trusted_machine: true,
                question: "未绑定待处理请求的决策".into(),
                options: vec!["复用缓存".into()],
                recommended_answer: Some("复用缓存".into()),
                parent_context_rationale: None,
                risk: DecisionRisk::Routine,
                requires_secret: false,
                out_of_scope: false,
                explicit_ask: false,
                needs_human_choice: false,
                parent_mode: PermissionMode::AutoEdit,
                requested_mode: PermissionMode::AutoEdit,
                machine_cap: PermissionMode::AutoEdit,
                executed_delivery: None,
                idempotency_key: "dec_unbound_1".into(),
                now_ms: 1_485,
            })
            .unwrap();
        assert_eq!(unbound_req.state, ChildDecisionState::PendingUser);
        assert!(!unbound_req.delivered);
        assert!(unbound_req.answer.is_none());
        assert_eq!(unbound_req.policy_basis.as_deref(), Some("unbound_child_request"));

        //    (c) Stored suggested answer alone (`executed_delivery: None`) MUST NEVER be reported as executed!
        let suggested_only = store
            .evaluate_child_decision(ChildDecisionInput {
                account_id: Some("acc_e2e".into()),
                parent_thread_id: "thr_parent_a".into(),
                subtask_id: "sub_b_1".into(),
                request_id: Some("q_suggest_only".into()),
                child_thread_id: Some("thr_child_b_1".into()),
                child_machine_id: "dev_machine_b".into(),
                remote: true,
                trusted_machine: true,
                question: "仅保存建议答案但未投递到子任务".into(),
                options: vec!["复用缓存".into(), "全量清理".into()],
                recommended_answer: Some("复用缓存".into()),
                parent_context_rationale: None,
                risk: DecisionRisk::Routine,
                requires_secret: false,
                out_of_scope: false,
                explicit_ask: false,
                needs_human_choice: false,
                parent_mode: PermissionMode::AutoEdit,
                requested_mode: PermissionMode::AutoEdit,
                machine_cap: PermissionMode::AutoEdit,
                executed_delivery: None,
                idempotency_key: "dec_suggested_only_1".into(),
                now_ms: 1_490,
            })
            .unwrap();
        assert_eq!(suggested_only.state, ChildDecisionState::PendingUser);
        assert!(!suggested_only.delivered);
        assert!(suggested_only.answer.is_none());
        assert_eq!(suggested_only.suggested_answer.as_deref(), Some("复用缓存"));
        assert_eq!(
            suggested_only.policy_basis.as_deref(),
            Some("suggested_only_not_delivered")
        );

        //    (d) Routine in-scope decision WITH verified bound delivery -> Parent resolves under Auto!
        let routine_dec = store
            .evaluate_child_decision(ChildDecisionInput {
                account_id: Some("acc_e2e".into()),
                parent_thread_id: "thr_parent_a".into(),
                subtask_id: "sub_b_1".into(),
                request_id: Some("q_routine_1".into()),
                child_thread_id: Some("thr_child_b_1".into()),
                child_machine_id: "dev_machine_b".into(),
                remote: true,
                trusted_machine: true,
                question: "是否使用已有缓存目录加速编译？".into(),
                options: vec!["复用缓存".into(), "全量清理".into()],
                recommended_answer: Some("复用缓存".into()),
                parent_context_rationale: Some("常规构建选项，在 Auto 授权与工作区范围内".into()),
                risk: DecisionRisk::Routine,
                requires_secret: false,
                out_of_scope: false,
                explicit_ask: false,
                needs_human_choice: false,
                parent_mode: PermissionMode::AutoEdit,
                requested_mode: PermissionMode::AutoEdit,
                machine_cap: PermissionMode::AutoEdit,
                executed_delivery: Some(ChildDecisionDelivery {
                    path: "remote_task_send".into(),
                    delivered_at_ms: 1_500,
                }),
                idempotency_key: "dec_routine_1".into(),
                now_ms: 1_500,
            })
            .unwrap();
        assert_eq!(routine_dec.state, ChildDecisionState::ResolvedByParent);
        assert_eq!(routine_dec.source, Some(DecisionSource::ParentAgent));
        assert_eq!(routine_dec.answer.as_deref(), Some("复用缓存"));
        assert!(routine_dec.delivered);
        assert_eq!(routine_dec.delivery_path.as_deref(), Some("remote_task_send"));

        // High-risk / secret / untrusted remote decisions MUST escalate to human user!
        let escalated = store
            .evaluate_child_decision(ChildDecisionInput {
                account_id: Some("acc_e2e".into()),
                parent_thread_id: "thr_parent_a".into(),
                subtask_id: "sub_b_1".into(),
                request_id: Some("q_high_1".into()),
                child_thread_id: Some("thr_child_b_1".into()),
                child_machine_id: "dev_untrusted_c".into(),
                remote: true,
                trusted_machine: false,
                question: "是否向生产集群写入配置？".into(),
                options: vec!["批准".into(), "拒绝".into()],
                recommended_answer: None,
                parent_context_rationale: None,
                risk: DecisionRisk::High,
                requires_secret: true,
                out_of_scope: false,
                explicit_ask: true,
                needs_human_choice: true,
                parent_mode: PermissionMode::AutoEdit,
                requested_mode: PermissionMode::FullAccess,
                machine_cap: PermissionMode::AutoEdit,
                executed_delivery: None,
                idempotency_key: "dec_high_1".into(),
                now_ms: 1_550,
            })
            .unwrap();
        assert_eq!(escalated.state, ChildDecisionState::PendingUser);
        assert!(!escalated.delivered);
        assert_eq!(store.pending_user_escalations("thr_parent_a").unwrap().pending_count, 4);

        // Approving without verified delivery MUST fail closed!
        assert!(matches!(
            store.answer_escalated_decision(&escalated.id, true, "批准", None, None, 1_590),
            Err(AutomationError::InvalidState(_))
        ));

        // Human rejects once; duplicate answer rejected!
        let answered = store
            .answer_escalated_decision(
                &escalated.id,
                false,
                "仅允许预发验证，禁止写生产",
                Some("安全边界"),
                None,
                1_600,
            )
            .unwrap();
        assert_eq!(answered.state, ChildDecisionState::Rejected);
        assert!(!answered.delivered);
        assert!(answered.answer.is_none());
        assert!(matches!(
            store.answer_escalated_decision(
                &escalated.id,
                true,
                "dup",
                None,
                Some(ChildDecisionDelivery {
                    path: "orchestrator_question".into(),
                    delivered_at_ms: 1_610,
                }),
                1_610,
            ),
            Err(AutomationError::DecisionAlreadyResolved(_))
        ));

        // 4. Child finishes item_build -> register commit-bound CI & Deployment watch -> Plan enters WaitingExternal!
        store
            .update_plan_item(
                &plan.id,
                "item_build",
                PlanItemStage::Done,
                Some("构建完成".into()),
                None,
                None,
                Some("tests passed".into()),
                1_700,
            )
            .unwrap();
        let watch = store
            .register_watch(RegisterWatchRequest {
                account_id: "acc_e2e".into(),
                thread_id: "thr_parent_a".into(),
                plan_id: Some(plan.id.clone()),
                plan_item_id: Some("item_ci".into()),
                subtask_id: Some("sub_b_1".into()),
                kind: WatchKind::Deployment,
                repo: "acme/bosun".into(),
                pr_number: Some(42),
                pr_url: Some("https://example.local/acme/bosun/pull/42".into()),
                commit_sha: commit_new.clone(),
                workflow: "release-verify".into(),
                environment: "staging".into(),
                deployment_version: Some("v1.2.0".into()),
                timeout_ms: 600_000,
                now_ms: 1_800,
            })
            .unwrap();
        // Read-only observation authority enforced
        assert!(watch.authority.observe_status);
        assert!(!watch.authority.can_merge);
        assert!(!watch.authority.can_release);
        assert!(!watch.authority.can_write_prod);

        // Plan MUST be WaitingExternal, strictly separate from WaitingUser!
        let waiting_plan = store.get_plan(&plan.id).unwrap().unwrap();
        assert_eq!(waiting_plan.status, PlanStatus::WaitingExternal);
        assert_ne!(waiting_plan.status, PlanStatus::WaitingUser);

        (plan.id, watch.id)
    }; // Simulate closing UI and restarting bosund daemon!

    // 5. Reopen SQLite store after daemon restart
    let store = AutomationStore::open(&db_path).unwrap();
    assert_eq!(store.get_plan(&plan_id).unwrap().unwrap().status, PlanStatus::WaitingExternal);

    // Wrong workflow, wrong deployment version, and stale old commit MUST all be ignored without mutating version!
    let wrong_wf = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_wrong_wf".into(),
            watch_id: watch_id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: commit_new.clone(),
            workflow: "unrelated-lint".into(),
            environment: "staging".into(),
            deployment_version: Some("v1.2.0".into()),
            status: ExternalEventStatus::Passed,
            failure_reason: None,
            log_url: None,
            next_step: None,
            retry_after_ms: None,
            observed_at_ms: 2_000,
        })
        .unwrap();
    assert!(matches!(wrong_wf, WatchEventOutcome::IgnoredMismatch { .. }));

    let wrong_ver = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_wrong_ver".into(),
            watch_id: watch_id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: commit_new.clone(),
            workflow: "release-verify".into(),
            environment: "staging".into(),
            deployment_version: Some("v1.1.9".into()),
            status: ExternalEventStatus::Passed,
            failure_reason: None,
            log_url: None,
            next_step: None,
            retry_after_ms: None,
            observed_at_ms: 2_100,
        })
        .unwrap();
    assert!(matches!(wrong_ver, WatchEventOutcome::IgnoredMismatch { .. }));
    assert_eq!(
        store.get_watch(&watch_id).unwrap().unwrap().deployment_version.as_deref(),
        Some("v1.2.0")
    );

    let stale_sha = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_stale_sha".into(),
            watch_id: watch_id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: commit_old,
            workflow: "release-verify".into(),
            environment: "staging".into(),
            deployment_version: Some("v1.2.0".into()),
            status: ExternalEventStatus::Passed,
            failure_reason: None,
            log_url: None,
            next_step: None,
            retry_after_ms: None,
            observed_at_ms: 2_200,
        })
        .unwrap();
    assert!(matches!(stale_sha, WatchEventOutcome::IgnoredStaleCommit { .. }));

    // Rate limit backs off cleanly without failing
    let limited = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_rate_limit".into(),
            watch_id: watch_id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: commit_new.clone(),
            workflow: "release-verify".into(),
            environment: "staging".into(),
            deployment_version: Some("v1.2.0".into()),
            status: ExternalEventStatus::RateLimited,
            failure_reason: None,
            log_url: None,
            next_step: None,
            retry_after_ms: Some(30_000),
            observed_at_ms: 2_300,
        })
        .unwrap();
    assert!(matches!(
        limited,
        WatchEventOutcome::StillWaiting { retry_after_ms: Some(30_000), .. }
    ));

    // Exact matching Passed event resumes ONCE; replay is deduplicated!
    let pass_evt = ExternalStatusEvent {
        event_id: "evt_pass_1".into(),
        watch_id: watch_id.clone(),
        repo: "acme/bosun".into(),
        commit_sha: commit_new.clone(),
        workflow: "release-verify".into(),
        environment: "staging".into(),
        deployment_version: Some("v1.2.0".into()),
        status: ExternalEventStatus::Passed,
        failure_reason: None,
        log_url: Some("https://example.local/runs/99".into()),
        next_step: Some("检查已通过；如需正式发布请用户单独确认".into()),
        retry_after_ms: None,
        observed_at_ms: 3_000,
    };
    let once = store.ingest_status_event(pass_evt.clone()).unwrap();
    match once {
        WatchEventOutcome::ContinueOnce { watch, passed, authority } => {
            assert!(passed);
            assert_eq!(watch.continuation_count, 1);
            assert!(!authority.can_merge && !authority.can_release && !authority.can_write_prod);
        }
        other => panic!("expected ContinueOnce, got {other:?}"),
    }
    let replay = store.ingest_status_event(pass_evt).unwrap();
    assert!(matches!(replay, WatchEventOutcome::IgnoredDuplicate { .. }));
    assert_eq!(store.get_watch(&watch_id).unwrap().unwrap().continuation_count, 1);

    // 6. Completed plan rejects new watches & cancel_plan; cancelling an ACTIVE plan cascades cancellation!
    assert_eq!(store.get_plan(&plan_id).unwrap().unwrap().status, PlanStatus::Completed);
    assert!(matches!(
        store.register_watch(RegisterWatchRequest {
            account_id: "acc_e2e".into(),
            thread_id: "thr_parent_a".into(),
            plan_id: Some(plan_id.clone()),
            plan_item_id: Some("item_ci".into()),
            subtask_id: None,
            kind: WatchKind::Ci,
            repo: "acme/bosun".into(),
            pr_number: Some(42),
            pr_url: None,
            commit_sha: commit_new.clone(),
            workflow: "ci-tests".into(),
            environment: "ci".into(),
            deployment_version: None,
            timeout_ms: 600_000,
            now_ms: 3_050,
        }),
        Err(AutomationError::InvalidState(_))
    ));
    assert!(matches!(
        store.cancel_plan(&plan_id, Some("completed"), 3_060),
        Err(AutomationError::InvalidState(_))
    ));

    let plan2 = store
        .create_plan(
            "acc_e2e",
            "thr_parent_a",
            "次轮 CI 验证计划",
            "测试取消计划时级联取消活跃监听",
            PermissionMode::AutoEdit,
            vec![PlanWorkItem {
                id: "item_ci_2".into(),
                title: "等待次轮 CI".into(),
                owner: "parent".into(),
                owner_machine: None,
                stage: PlanItemStage::Planning,
                progress: "待执行".into(),
                depends_on: vec![],
                external_wait: None,
                pending_decision_id: None,
                subtask_id: None,
                pr_url: None,
                outcome: None,
            }],
            vec![],
            3_070,
        )
        .unwrap();
    store
        .confirm_plan(&plan2.id, 1, PermissionMode::AutoEdit, PermissionMode::AutoEdit, 3_080)
        .unwrap();
    let watch2 = store
        .register_watch(RegisterWatchRequest {
            account_id: "acc_e2e".into(),
            thread_id: "thr_parent_a".into(),
            plan_id: Some(plan2.id.clone()),
            plan_item_id: Some("item_ci_2".into()),
            subtask_id: None,
            kind: WatchKind::Ci,
            repo: "acme/bosun".into(),
            pr_number: Some(42),
            pr_url: None,
            commit_sha: commit_new.clone(),
            workflow: "ci-tests".into(),
            environment: "ci".into(),
            deployment_version: None,
            timeout_ms: 600_000,
            now_ms: 3_100,
        })
        .unwrap();
    store.cancel_plan(&plan2.id, Some("用户取消"), 3_200).unwrap();
    assert_eq!(store.get_watch(&watch2.id).unwrap().unwrap().state, WatchState::Cancelled);
    let after_cancel = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_after_cancel".into(),
            watch_id: watch2.id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: commit_new,
            workflow: "ci-tests".into(),
            environment: "ci".into(),
            deployment_version: None,
            status: ExternalEventStatus::Passed,
            failure_reason: None,
            log_url: None,
            next_step: None,
            retry_after_ms: None,
            observed_at_ms: 3_300,
        })
        .unwrap();
    assert!(matches!(after_cancel, WatchEventOutcome::IgnoredCancelled { .. }));
    assert_eq!(store.get_watch(&watch2.id).unwrap().unwrap().continuation_count, 0);
}

#[test]
fn p0_watch_plan_binding_replacement_cancel_utf8_and_overflow_regressions() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("watch_regressions.sqlite");
    let store = AutomationStore::open(&db_path).unwrap();

    let sha_v1 = "1".repeat(40);
    let sha_v2 = "2".repeat(40);
    let sha_v3 = "3".repeat(40);
    let sha_v4 = "4".repeat(40);
    let sha_v5 = "5".repeat(40);

    let make_item = |id: &str, stage: PlanItemStage| PlanWorkItem {
        id: id.into(),
        title: format!("步骤 {id}"),
        owner: "parent".into(),
        owner_machine: None,
        stage,
        progress: "待执行".into(),
        depends_on: vec![],
        external_wait: None,
        pending_decision_id: None,
        subtask_id: None,
        pr_url: None,
        outcome: None,
    };

    let plan = store
        .create_plan(
            "acc_a",
            "thr_a",
            "Watch 一致性回归计划",
            "验证归属、替换、取消、暂停保护与 UTF-8 安全",
            PermissionMode::AutoEdit,
            vec![
                make_item("step_ci", PlanItemStage::Planning),
                make_item("step_done", PlanItemStage::Done),
                make_item("step_tail", PlanItemStage::Backlog),
            ],
            vec![],
            1_000,
        )
        .unwrap();
    store
        .confirm_plan(&plan.id, 1, PermissionMode::AutoEdit, PermissionMode::AutoEdit, 1_100)
        .unwrap();

    // 1. register_watch ownership, thread, partial pairing, terminal item, and commit_sha validation!
    let base_req = |account_id: &str, thread_id: &str, plan_id: Option<&str>, item_id: Option<&str>, sha: &str| {
        RegisterWatchRequest {
            account_id: account_id.into(),
            thread_id: thread_id.into(),
            plan_id: plan_id.map(str::to_owned),
            plan_item_id: item_id.map(str::to_owned),
            subtask_id: None,
            kind: WatchKind::Ci,
            repo: "acme/bosun".into(),
            pr_number: None,
            pr_url: None,
            commit_sha: sha.into(),
            workflow: "ci".into(),
            environment: "ci".into(),
            deployment_version: None,
            timeout_ms: 60_000,
            now_ms: 1_200,
        }
    };

    // Wrong account
    assert!(matches!(
        store.register_watch(base_req("acc_other", "thr_a", Some(&plan.id), Some("step_ci"), &sha_v1)),
        Err(AutomationError::PolicyRejected(_))
    ));
    // Wrong thread
    assert!(matches!(
        store.register_watch(base_req("acc_a", "thr_other", Some(&plan.id), Some("step_ci"), &sha_v1)),
        Err(AutomationError::PolicyRejected(_))
    ));
    // Missing plan / missing item / partial pair
    assert!(matches!(
        store.register_watch(base_req("acc_a", "thr_a", Some("pln_missing"), Some("step_ci"), &sha_v1)),
        Err(AutomationError::PlanNotFound(_))
    ));
    assert!(matches!(
        store.register_watch(base_req("acc_a", "thr_a", Some(&plan.id), Some("step_missing"), &sha_v1)),
        Err(AutomationError::PlanItemNotFound(_))
    ));
    assert!(matches!(
        store.register_watch(base_req("acc_a", "thr_a", Some(&plan.id), None, &sha_v1)),
        Err(AutomationError::InvalidInput(_))
    ));
    assert!(matches!(
        store.register_watch(base_req("acc_a", "thr_a", None, Some("step_ci"), &sha_v1)),
        Err(AutomationError::InvalidInput(_))
    ));
    // Terminal plan item
    assert!(matches!(
        store.register_watch(base_req("acc_a", "thr_a", Some(&plan.id), Some("step_done"), &sha_v1)),
        Err(AutomationError::InvalidState(_))
    ));
    // Invalid / non-ASCII commit_sha rejected cleanly (never panics on byte slice!)
    for bad_sha in ["", "abc", "not-hex-sha", "中文提交哈希值1234"] {
        assert!(matches!(
            store.register_watch(base_req("acc_a", "thr_a", Some(&plan.id), Some("step_ci"), bad_sha)),
            Err(AutomationError::InvalidInput(_))
        ));
    }
    // Zero orphan watches created by any rejected registration!
    assert!(store.list_watches(None).unwrap().is_empty());

    // 2. timeout_ms overflow protection (no panic even near i64::MAX)
    let w_overflow = store
        .register_watch(RegisterWatchRequest {
            timeout_ms: i64::MAX,
            now_ms: i64::MAX - 5_000,
            ..base_req("acc_a", "thr_a", None, None, &sha_v1)
        })
        .unwrap();
    assert_eq!(w_overflow.timeout_at_ms, i64::MAX);

    // 3. Watch replacement: rebind step_ci from w_old_pass -> w_old_fail -> w_old_to -> w_old_cancel -> w_active!
    let w_old_pass = store
        .register_watch(base_req("acc_a", "thr_a", Some(&plan.id), Some("step_ci"), &sha_v1))
        .unwrap();
    let w_old_fail = store
        .register_watch(base_req("acc_a", "thr_a", Some(&plan.id), Some("step_ci"), &sha_v2))
        .unwrap();
    let w_old_to = store
        .register_watch(RegisterWatchRequest {
            timeout_ms: 5_000,
            now_ms: 1_250,
            ..base_req("acc_a", "thr_a", Some(&plan.id), Some("step_ci"), &sha_v3)
        })
        .unwrap();
    let w_old_cancel = store
        .register_watch(base_req("acc_a", "thr_a", Some(&plan.id), Some("step_ci"), &sha_v4))
        .unwrap();
    let w_active = store
        .register_watch(RegisterWatchRequest {
            timeout_ms: 600_000,
            now_ms: 1_300,
            ..base_req("acc_a", "thr_a", Some(&plan.id), Some("step_ci"), &sha_v5)
        })
        .unwrap();

    // Late Passed, Failed, TimedOut, and cancel_watch on REPLACED watches MUST NOT clobber w_active!
    let late_pass = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_old_pass".into(),
            watch_id: w_old_pass.id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: sha_v1.clone(),
            workflow: "ci".into(),
            environment: "ci".into(),
            deployment_version: None,
            status: ExternalEventStatus::Passed,
            failure_reason: None,
            log_url: None,
            next_step: None,
            retry_after_ms: None,
            observed_at_ms: 2_000,
        })
        .unwrap();
    assert!(matches!(late_pass, WatchEventOutcome::ContinueOnce { passed: true, .. }));

    let late_fail = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_old_fail".into(),
            watch_id: w_old_fail.id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: sha_v2.clone(),
            workflow: "ci".into(),
            environment: "ci".into(),
            deployment_version: None,
            status: ExternalEventStatus::Failed,
            failure_reason: Some("old commit failed".into()),
            log_url: None,
            next_step: None,
            retry_after_ms: None,
            observed_at_ms: 2_100,
        })
        .unwrap();
    assert!(matches!(late_fail, WatchEventOutcome::ContinueOnce { passed: false, .. }));

    let timed_out = store.check_watch_timeouts(10_000).unwrap();
    assert!(timed_out.iter().any(|w| w.id == w_old_to.id));

    let cancelled_old = store.cancel_watch(&w_old_cancel.id, 10_500).unwrap();
    assert_eq!(cancelled_old.state, WatchState::Cancelled);

    // Terminal watch cannot be cancelled after passing!
    assert!(matches!(
        store.cancel_watch(&w_old_pass.id, 10_600),
        Err(AutomationError::InvalidState(_))
    ));

    // Plan and step_ci MUST still be cleanly bound to w_active!
    let p_check = store.get_plan(&plan.id).unwrap().unwrap();
    assert_eq!(p_check.status, PlanStatus::WaitingExternal);
    let ci_item = p_check.items.iter().find(|i| i.id == "step_ci").unwrap();
    assert_eq!(ci_item.stage, PlanItemStage::WaitingCi);
    assert_eq!(
        ci_item.external_wait.as_ref().map(|w| w.watch_id.as_str()),
        Some(w_active.id.as_str())
    );

    // 4. Cancelling the CURRENT active watch releases step_ci out of WaitingCi -> InProgress & plan -> Running!
    let cancelled_active = store.cancel_watch(&w_active.id, 11_000).unwrap();
    assert_eq!(cancelled_active.state, WatchState::Cancelled);
    // Idempotent second cancel returns Ok
    assert_eq!(store.cancel_watch(&w_active.id, 11_050).unwrap().state, WatchState::Cancelled);

    let p_released = store.get_plan(&plan.id).unwrap().unwrap();
    assert_eq!(p_released.status, PlanStatus::Running);
    let ci_released = p_released.items.iter().find(|i| i.id == "step_ci").unwrap();
    assert_eq!(ci_released.stage, PlanItemStage::InProgress);
    assert!(ci_released.external_wait.is_none());

    // 5. Paused plan protection + resume reconciliation across ALL terminal watch outcomes
    //    (Passed, Failed, TimedOut, Cancelled) — NEVER auto-unpauses while paused, ALWAYS
    //    reconciles ONLY the item's current watch on resume!
    // (a) Passed during pause -> stays Paused, then resume reconciles item -> Done & plan -> Running
    let w_before_pause_pass = store
        .register_watch(RegisterWatchRequest {
            now_ms: 12_000,
            ..base_req("acc_a", "thr_a", Some(&plan.id), Some("step_ci"), &sha_v5)
        })
        .unwrap();
    store.pause_plan(&plan.id, 12_100).unwrap();
    assert!(matches!(
        store.register_watch(RegisterWatchRequest {
            now_ms: 12_200,
            ..base_req("acc_a", "thr_a", Some(&plan.id), Some("step_ci"), &sha_v1)
        }),
        Err(AutomationError::InvalidState(_))
    ));
    let _ = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_while_paused_pass".into(),
            watch_id: w_before_pause_pass.id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: sha_v5.clone(),
            workflow: "ci".into(),
            environment: "ci".into(),
            deployment_version: None,
            status: ExternalEventStatus::Passed,
            failure_reason: None,
            log_url: None,
            next_step: None,
            retry_after_ms: None,
            observed_at_ms: 12_300,
        })
        .unwrap();
    let p_still_paused = store.get_plan(&plan.id).unwrap().unwrap();
    assert_eq!(p_still_paused.status, PlanStatus::Paused);
    let p_resumed_pass = store.resume_plan(&plan.id, 12_400).unwrap();
    assert_eq!(p_resumed_pass.status, PlanStatus::Running);
    let ci_done = p_resumed_pass.items.iter().find(|i| i.id == "step_ci").unwrap();
    assert_eq!(ci_done.stage, PlanItemStage::Done);
    assert!(ci_done.external_wait.is_none());

    // (b) Cancelled during pause -> stays Paused, then resume clears external_wait & sets InProgress/Running
    let plan_pause_cancel = store
        .create_plan(
            "acc_a",
            "thr_a",
            "暂停期间取消监听恢复测试",
            "恢复后释放外部等待",
            PermissionMode::AutoEdit,
            vec![make_item("step_pc", PlanItemStage::Planning)],
            vec![],
            12_500,
        )
        .unwrap();
    store
        .confirm_plan(&plan_pause_cancel.id, 1, PermissionMode::AutoEdit, PermissionMode::AutoEdit, 12_510)
        .unwrap();
    let w_pc = store
        .register_watch(RegisterWatchRequest {
            now_ms: 12_520,
            ..base_req("acc_a", "thr_a", Some(&plan_pause_cancel.id), Some("step_pc"), &sha_v1)
        })
        .unwrap();
    store.pause_plan(&plan_pause_cancel.id, 12_530).unwrap();
    store.cancel_watch(&w_pc.id, 12_540).unwrap();
    assert_eq!(store.get_plan(&plan_pause_cancel.id).unwrap().unwrap().status, PlanStatus::Paused);
    let resumed_pc = store.resume_plan(&plan_pause_cancel.id, 12_550).unwrap();
    assert_eq!(resumed_pc.status, PlanStatus::Running);
    assert!(resumed_pc.items[0].external_wait.is_none());
    assert_eq!(resumed_pc.items[0].stage, PlanItemStage::InProgress);

    // (c) TimedOut during pause -> stays Paused, then resume clears external_wait & moves to WaitingUser
    let plan_pause_to = store
        .create_plan(
            "acc_a",
            "thr_a",
            "暂停期间超时恢复测试",
            "恢复后同步超时状态",
            PermissionMode::AutoEdit,
            vec![make_item("step_pt", PlanItemStage::Planning)],
            vec![],
            12_600,
        )
        .unwrap();
    store
        .confirm_plan(&plan_pause_to.id, 1, PermissionMode::AutoEdit, PermissionMode::AutoEdit, 12_610)
        .unwrap();
    let w_pt = store
        .register_watch(RegisterWatchRequest {
            timeout_ms: 5_000,
            now_ms: 12_620,
            ..base_req("acc_a", "thr_a", Some(&plan_pause_to.id), Some("step_pt"), &sha_v1)
        })
        .unwrap();
    store.pause_plan(&plan_pause_to.id, 12_630).unwrap();
    let to_ts = w_pt.timeout_at_ms + 10;
    store.check_watch_timeouts(to_ts).unwrap();
    assert_eq!(store.get_plan(&plan_pause_to.id).unwrap().unwrap().status, PlanStatus::Paused);
    let resumed_pt = store.resume_plan(&plan_pause_to.id, to_ts + 1).unwrap();
    assert_eq!(resumed_pt.status, PlanStatus::WaitingUser);
    assert!(resumed_pt.items[0].external_wait.is_none());
    assert_eq!(resumed_pt.items[0].stage, PlanItemStage::WaitingUser);

    // (d) Failed during pause (with a replaced older watch also Passing) -> only CURRENT watch reconciles!
    let plan_pause_fail = store
        .create_plan(
            "acc_a",
            "thr_a",
            "暂停期间失败且旧监听通过恢复测试",
            "仅当前监听生效",
            PermissionMode::AutoEdit,
            vec![make_item("step_pf", PlanItemStage::Planning)],
            vec![],
            12_700,
        )
        .unwrap();
    store
        .confirm_plan(&plan_pause_fail.id, 1, PermissionMode::AutoEdit, PermissionMode::AutoEdit, 12_710)
        .unwrap();
    let w_pf_old = store
        .register_watch(RegisterWatchRequest {
            now_ms: 12_720,
            ..base_req("acc_a", "thr_a", Some(&plan_pause_fail.id), Some("step_pf"), &sha_v1)
        })
        .unwrap();
    let w_pf_cur = store
        .register_watch(RegisterWatchRequest {
            now_ms: 12_730,
            ..base_req("acc_a", "thr_a", Some(&plan_pause_fail.id), Some("step_pf"), &sha_v2)
        })
        .unwrap();
    store.pause_plan(&plan_pause_fail.id, 12_740).unwrap();
    // Old watch passes, current watch fails while paused
    let _ = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_pf_old_pass".into(),
            watch_id: w_pf_old.id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: sha_v1.clone(),
            workflow: "ci".into(),
            environment: "ci".into(),
            deployment_version: None,
            status: ExternalEventStatus::Passed,
            failure_reason: None,
            log_url: None,
            next_step: None,
            retry_after_ms: None,
            observed_at_ms: 12_750,
        })
        .unwrap();
    let _ = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_pf_cur_fail".into(),
            watch_id: w_pf_cur.id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: sha_v2.clone(),
            workflow: "ci".into(),
            environment: "ci".into(),
            deployment_version: None,
            status: ExternalEventStatus::Failed,
            failure_reason: Some("current commit failed".into()),
            log_url: None,
            next_step: Some("fix build".into()),
            retry_after_ms: None,
            observed_at_ms: 12_760,
        })
        .unwrap();
    assert_eq!(store.get_plan(&plan_pause_fail.id).unwrap().unwrap().status, PlanStatus::Paused);
    let resumed_pf = store.resume_plan(&plan_pause_fail.id, 12_770).unwrap();
    assert_eq!(resumed_pf.status, PlanStatus::WaitingUser);
    assert!(resumed_pf.items[0].external_wait.is_none());
    assert_eq!(resumed_pf.items[0].stage, PlanItemStage::WaitingUser);
    assert_eq!(resumed_pf.items[0].progress, "current commit failed");

    // 6. Unconfirmed (WaitingUser) & RevisionRequested plans MUST NOT skip confirmation via
    //    `register_watch` OR `pause_plan` + `resume_plan`!
    let unconfirmed_plan = store
        .create_plan(
            "acc_a",
            "thr_u",
            "未确认计划防绕过回归",
            "未确认计划禁止直接挂监听或暂停恢复为执行中",
            PermissionMode::AutoEdit,
            vec![make_item("step_u", PlanItemStage::Planning)],
            vec![],
            13_000,
        )
        .unwrap();
    assert_eq!(unconfirmed_plan.status, PlanStatus::WaitingUser);
    // register_watch on unconfirmed plan rejected; plan remains WaitingUser
    assert!(matches!(
        store.register_watch(RegisterWatchRequest {
            now_ms: 13_100,
            ..base_req("acc_a", "thr_u", Some(&unconfirmed_plan.id), Some("step_u"), &sha_v1)
        }),
        Err(AutomationError::InvalidState(_))
    ));
    assert_eq!(store.get_plan(&unconfirmed_plan.id).unwrap().unwrap().status, PlanStatus::WaitingUser);
    // pause_plan on unconfirmed plan rejected
    assert!(matches!(
        store.pause_plan(&unconfirmed_plan.id, 13_120),
        Err(AutomationError::InvalidState(_))
    ));
    // Even if a legacy DB row was paused while unconfirmed, resume_plan MUST NOT return Running!
    {
        let raw_conn = rusqlite::Connection::open(&db_path).unwrap();
        let raw_json: String = raw_conn
            .query_row(
                "SELECT record_json FROM plans WHERE id = ?1",
                rusqlite::params![unconfirmed_plan.id],
                |r| r.get(0),
            )
            .unwrap();
        let mut parsed: serde_json::Value = serde_json::from_str(&raw_json).unwrap();
        parsed["status"] = serde_json::Value::String("paused".into());
        raw_conn
            .execute(
                "UPDATE plans SET status = 'paused', record_json = ?2 WHERE id = ?1",
                rusqlite::params![unconfirmed_plan.id, serde_json::to_string(&parsed).unwrap()],
            )
            .unwrap();
    }
    let resumed_unconfirmed = store.resume_plan(&unconfirmed_plan.id, 13_150).unwrap();
    assert_eq!(resumed_unconfirmed.status, PlanStatus::WaitingUser);
    assert_ne!(resumed_unconfirmed.status, PlanStatus::Running);

    // RevisionRequested plan also rejects register_watch and pause_plan!
    store
        .request_plan_revision(&unconfirmed_plan.id, "补充回滚方案", 13_200)
        .unwrap();
    assert!(matches!(
        store.register_watch(RegisterWatchRequest {
            now_ms: 13_210,
            ..base_req("acc_a", "thr_u", Some(&unconfirmed_plan.id), Some("step_u"), &sha_v1)
        }),
        Err(AutomationError::InvalidState(_))
    ));
    assert!(matches!(
        store.pause_plan(&unconfirmed_plan.id, 13_220),
        Err(AutomationError::InvalidState(_))
    ));

    // 7. Legacy non-ASCII `commit_sha` row persisted in SQLite MUST NOT panic during watch sync!
    let legacy_plan = store
        .create_plan(
            "acc_a",
            "thr_legacy",
            "旧数据非 ASCII commit_sha 保护",
            "兼容旧行不 panic",
            PermissionMode::AutoEdit,
            vec![make_item("step_legacy", PlanItemStage::Planning)],
            vec![],
            14_000,
        )
        .unwrap();
    store
        .confirm_plan(&legacy_plan.id, 1, PermissionMode::AutoEdit, PermissionMode::AutoEdit, 14_050)
        .unwrap();
    let w_leg = store
        .register_watch(RegisterWatchRequest {
            now_ms: 14_100,
            ..base_req("acc_a", "thr_legacy", Some(&legacy_plan.id), Some("step_legacy"), &sha_v1)
        })
        .unwrap();
    let non_ascii_sha = "中文提交哈希值9999";
    {
        let raw_conn = rusqlite::Connection::open(&db_path).unwrap();
        let raw_json: String = raw_conn
            .query_row(
                "SELECT record_json FROM delivery_watches WHERE id = ?1",
                rusqlite::params![w_leg.id],
                |r| r.get(0),
            )
            .unwrap();
        let mut parsed: serde_json::Value = serde_json::from_str(&raw_json).unwrap();
        parsed["commitSha"] = serde_json::Value::String(non_ascii_sha.into());
        raw_conn
            .execute(
                "UPDATE delivery_watches SET commit_sha = ?2, record_json = ?3 WHERE id = ?1",
                rusqlite::params![w_leg.id, non_ascii_sha, serde_json::to_string(&parsed).unwrap()],
            )
            .unwrap();
    }
    let legacy_outcome = store
        .ingest_status_event(ExternalStatusEvent {
            event_id: "evt_legacy_utf8".into(),
            watch_id: w_leg.id.clone(),
            repo: "acme/bosun".into(),
            commit_sha: non_ascii_sha.into(),
            workflow: "ci".into(),
            environment: "ci".into(),
            deployment_version: None,
            status: ExternalEventStatus::Passed,
            failure_reason: None,
            log_url: None,
            next_step: None,
            retry_after_ms: None,
            observed_at_ms: 14_200,
        })
        .unwrap();
    assert!(matches!(legacy_outcome, WatchEventOutcome::ContinueOnce { passed: true, .. }));
    let legacy_plan_done = store.get_plan(&legacy_plan.id).unwrap().unwrap();
    assert_eq!(legacy_plan_done.status, PlanStatus::Completed);
    assert!(legacy_plan_done.items[0]
        .outcome
        .as_deref()
        .is_some_and(|o| o.contains("passed@中文提交哈希值")));

    // 8. Cancelled plan rejects new watch registration
    let cancelled_plan = store
        .create_plan(
            "acc_a",
            "thr_can",
            "已取消计划拒绝挂监听",
            "拒绝挂已取消计划",
            PermissionMode::AutoEdit,
            vec![make_item("step_can", PlanItemStage::Planning)],
            vec![],
            15_000,
        )
        .unwrap();
    store.cancel_plan(&cancelled_plan.id, Some("stop"), 15_100).unwrap();
    assert!(matches!(
        store.register_watch(RegisterWatchRequest {
            now_ms: 15_200,
            ..base_req("acc_a", "thr_can", Some(&cancelled_plan.id), Some("step_can"), &sha_v1)
        }),
        Err(AutomationError::InvalidState(_))
    ));
}

#[test]
fn p1_wake_terminal_cancel_and_overflow_safety_regressions() {
    let store = WakeSchedulerStore::open_in_memory().unwrap();
    // Extreme delay_ms rejected without overflow panic
    assert!(matches!(
        store.schedule_wake(ScheduleWakeRequest {
            account_id: "acc_e2e".into(),
            thread_id: "thr_ovf".into(),
            machine_id: "dev_a".into(),
            title: "overflow delay".into(),
            kind: WakeKind::Delay,
            action: WakeAction::NotifyOnly,
            owner_device_id: Some("dev_client".into()),
            continuation_prompt: None,
            timezone: "UTC".into(),
            run_at_ms: None,
            delay_ms: Some(i64::MAX),
            interval_ms: None,
            cron_expr: None,
            misfire_policy: MisfirePolicy::CoalesceOnce,
            max_retries: Some(1),
            min_interval_ms: Some(1_000),
            idempotency_key: None,
            permission_mode: PermissionMode::AutoEdit,
            machine_cap: PermissionMode::AutoEdit,
            project_id: None,
            payload: serde_json::json!({}),
            now_ms: 10_000,
        }),
        Err(WakeError::InvalidInput(_))
    ));

    // Completed wake job cannot be overwritten to Cancelled
    let job = store
        .schedule_wake(ScheduleWakeRequest {
            account_id: "acc_e2e".into(),
            thread_id: "thr_done".into(),
            machine_id: "dev_a".into(),
            title: "one-shot done".into(),
            kind: WakeKind::At,
            action: WakeAction::NotifyOnly,
            owner_device_id: Some("dev_client".into()),
            continuation_prompt: None,
            timezone: "UTC".into(),
            run_at_ms: Some(10_000),
            delay_ms: None,
            interval_ms: None,
            cron_expr: None,
            misfire_policy: MisfirePolicy::CoalesceOnce,
            max_retries: Some(1),
            min_interval_ms: Some(1_000),
            idempotency_key: Some("done_guard_1".into()),
            permission_mode: PermissionMode::AutoEdit,
            machine_cap: PermissionMode::AutoEdit,
            project_id: None,
            payload: serde_json::json!({}),
            now_ms: 9_000,
        })
        .unwrap();
    let claimed = store.claim_due_jobs("dev_a", true, 10_000, 10).unwrap();
    assert_eq!(claimed.len(), 1);
    let done = store
        .finish_run(&job.id, &claimed[0].run_id, true, Some("ok"), 10_500)
        .unwrap();
    assert_eq!(done.state, WakeState::Completed);
    assert!(matches!(
        store.cancel_job(&job.id, 11_000),
        Err(WakeError::InvalidState(_))
    ));
    assert_eq!(store.get_job(&job.id).unwrap().unwrap().state, WakeState::Completed);

    // Webhook extreme timestamp_ms (i64::MIN) rejects cleanly without arithmetic overflow!
    let secret = "whsec_overflow_regression_secret_0001";
    let wh = store
        .create_webhook(CreateWebhookRequest {
            account_id: "acc_e2e".into(),
            name: "Overflow Check".into(),
            thread_id: "thr_done".into(),
            machine_id: "dev_a".into(),
            project_id: None,
            permission_mode: PermissionMode::AutoEdit,
            machine_cap: PermissionMode::AutoEdit,
            allowed_events: vec!["ci".into()],
            secret: secret.into(),
            rate_limit_per_min: 10,
            now_ms: 10_000,
        })
        .unwrap();
    assert!(matches!(
        store.ingest_webhook(InboundWebhookRequest {
            binding_id: &wh.id,
            delivery_id: "del_min_ts",
            event_type: "ci",
            timestamp_ms: i64::MIN,
            signature_header: "sha256=ignored",
            raw_body: b"{}",
            now_ms: 10_000,
            machine_cap: PermissionMode::AutoEdit,
        }),
        Err(WakeError::WebhookUnauthorized(_))
    ));
}

// ---------------------------------------------------------------------------
// P1 (5): Cron DST Timezones & Authenticated Webhooks
// ---------------------------------------------------------------------------

#[test]
fn p1_cron_dst_and_authenticated_webhooks_security() {
    // US DST transition (2026-03-08 02:00 EST springs forward to 03:00 EDT)
    let before_dst = chrono::Utc.with_ymd_and_hms(2026, 3, 8, 6, 30, 0).unwrap().timestamp_millis();
    let next_ny = next_cron_trigger_ms("30 3 * * *", "America/New_York", before_dst).unwrap();
    let expected_edt = chrono::Utc.with_ymd_and_hms(2026, 3, 8, 7, 30, 0).unwrap().timestamp_millis();
    assert_eq!(next_ny, expected_edt);

    let store = WakeSchedulerStore::open_in_memory().unwrap();
    let secret = "whsec_local_fixture_secret_9876543210";
    let binding = store
        .create_webhook(CreateWebhookRequest {
            account_id: "acc_e2e".into(),
            name: "CI Hook".into(),
            thread_id: "thr_ci".into(),
            machine_id: "dev_machine_a".into(),
            project_id: Some("proj_bosun".into()),
            permission_mode: PermissionMode::AutoEdit,
            machine_cap: PermissionMode::AutoEdit,
            allowed_events: vec!["workflow_run".into()],
            secret: secret.into(),
            rate_limit_per_min: 2,
            now_ms: 10_000,
        })
        .unwrap();

    let body = br#"{"status":"completed","conclusion":"success"}"#;
    let sig = sign_webhook_payload(secret, 20_000, body);

    // Invalid signature rejected
    assert!(matches!(
        store.ingest_webhook(InboundWebhookRequest {
            binding_id: &binding.id,
            delivery_id: "del_bad_sig",
            event_type: "workflow_run",
            timestamp_ms: 20_000,
            signature_header: "sha256=deadbeef",
            raw_body: body,
            now_ms: 20_000,
            machine_cap: PermissionMode::AutoEdit,
        }),
        Err(WakeError::WebhookUnauthorized(_))
    ));

    // Stale timestamp (> 300s) rejected
    assert!(matches!(
        store.ingest_webhook(InboundWebhookRequest {
            binding_id: &binding.id,
            delivery_id: "del_old",
            event_type: "workflow_run",
            timestamp_ms: 20_000,
            signature_header: &sig,
            raw_body: body,
            now_ms: 400_000,
            machine_cap: PermissionMode::AutoEdit,
        }),
        Err(WakeError::WebhookUnauthorized(_))
    ));

    // Disallowed event rejected
    assert!(matches!(
        store.ingest_webhook(InboundWebhookRequest {
            binding_id: &binding.id,
            delivery_id: "del_wrong_ev",
            event_type: "release_publish",
            timestamp_ms: 20_000,
            signature_header: &sig,
            raw_body: body,
            now_ms: 20_500,
            machine_cap: PermissionMode::AutoEdit,
        }),
        Err(WakeError::PolicyRejected(_))
    ));

    // Valid delivery accepted and schedules Wake job
    let res1 = store
        .ingest_webhook(InboundWebhookRequest {
            binding_id: &binding.id,
            delivery_id: "del_1",
            event_type: "workflow_run",
            timestamp_ms: 20_000,
            signature_header: &sig,
            raw_body: body,
            now_ms: 20_500,
            machine_cap: PermissionMode::AutoEdit,
        })
        .unwrap();
    assert!(matches!(res1, WebhookIngestResult::Accepted { .. }));

    // Replayed delivery_id deduplicated
    let dup = store
        .ingest_webhook(InboundWebhookRequest {
            binding_id: &binding.id,
            delivery_id: "del_1",
            event_type: "workflow_run",
            timestamp_ms: 20_000,
            signature_header: &sig,
            raw_body: body,
            now_ms: 20_600,
            machine_cap: PermissionMode::AutoEdit,
        })
        .unwrap();
    assert!(matches!(dup, WebhookIngestResult::Duplicate { .. }));

    // 2nd distinct delivery succeeds, 3rd within 60s hits rate limit (2/min)
    let _ = store
        .ingest_webhook(InboundWebhookRequest {
            binding_id: &binding.id,
            delivery_id: "del_2",
            event_type: "workflow_run",
            timestamp_ms: 20_000,
            signature_header: &sig,
            raw_body: body,
            now_ms: 21_000,
            machine_cap: PermissionMode::AutoEdit,
        })
        .unwrap();
    assert!(matches!(
        store.ingest_webhook(InboundWebhookRequest {
            binding_id: &binding.id,
            delivery_id: "del_3",
            event_type: "workflow_run",
            timestamp_ms: 20_000,
            signature_header: &sig,
            raw_body: body,
            now_ms: 22_000,
            machine_cap: PermissionMode::AutoEdit,
        }),
        Err(WakeError::WebhookRateLimited(_))
    ));
}

// ---------------------------------------------------------------------------
// Test-Only Isolated In-Memory Browser Tab Fixture (NEVER ships in production)
// ---------------------------------------------------------------------------

struct FixtureTabState {
    owner_account_id: String,
    owner_device_id: String,
    current_url: String,
    current_origin: String,
    title: String,
    dom_text: String,
    clicks: usize,
    typed_values: HashMap<String, String>,
    next_action_navigates_to: Option<String>,
}

struct TestIsolatedTabBridge {
    bridge_id: String,
    tabs: Mutex<HashMap<String, FixtureTabState>>,
    invocations: AtomicUsize,
}

impl TestIsolatedTabBridge {
    fn new(bridge_id: &str) -> Self {
        Self {
            bridge_id: bridge_id.to_owned(),
            tabs: Mutex::new(HashMap::new()),
            invocations: AtomicUsize::new(0),
        }
    }

    fn attach_tab(
        &self,
        tab_id: &str,
        owner_account_id: &str,
        owner_device_id: &str,
        url: &str,
        origin: &str,
        title: &str,
        dom_text: &str,
    ) {
        self.tabs.lock().unwrap().insert(
            tab_id.to_owned(),
            FixtureTabState {
                owner_account_id: owner_account_id.to_owned(),
                owner_device_id: owner_device_id.to_owned(),
                current_url: url.to_owned(),
                current_origin: origin.to_owned(),
                title: title.to_owned(),
                dom_text: dom_text.to_owned(),
                clicks: 0,
                typed_values: HashMap::new(),
                next_action_navigates_to: None,
            },
        );
    }

    fn invocation_count(&self) -> usize {
        self.invocations.load(Ordering::SeqCst)
    }

    fn clicks_for(&self, tab_id: &str) -> usize {
        self.tabs.lock().unwrap().get(tab_id).map(|t| t.clicks).unwrap_or(0)
    }

    fn typed_for(&self, tab_id: &str, selector: &str) -> Option<String> {
        self.tabs
            .lock()
            .unwrap()
            .get(tab_id)
            .and_then(|t| t.typed_values.get(selector).cloned())
    }

    fn set_tab_url(&self, tab_id: &str, url: &str, origin: &str) {
        if let Some(tab) = self.tabs.lock().unwrap().get_mut(tab_id) {
            tab.current_url = url.to_owned();
            tab.current_origin = origin.to_owned();
        }
    }

    fn set_tab_owner_device(&self, tab_id: &str, owner_device_id: &str) {
        if let Some(tab) = self.tabs.lock().unwrap().get_mut(tab_id) {
            tab.owner_device_id = owner_device_id.to_owned();
        }
    }

    fn simulate_escape_on_next_action(&self, tab_id: &str, escape_url: Option<&str>) {
        if let Some(tab) = self.tabs.lock().unwrap().get_mut(tab_id) {
            tab.next_action_navigates_to = escape_url.map(str::to_owned);
        }
    }
}

impl BrowserTabAdapter for TestIsolatedTabBridge {
    fn inspect_attached_tab(
        &self,
        _account_id: &str,
        tab_id: &str,
    ) -> Option<BrowserTabAttachment> {
        let tabs = self.tabs.lock().unwrap();
        let tab = tabs.get(tab_id)?;
        Some(BrowserTabAttachment {
            bridge_id: self.bridge_id.clone(),
            owner_account_id: tab.owner_account_id.clone(),
            owner_device_id: tab.owner_device_id.clone(),
            tab_id: tab_id.to_owned(),
            current_url: tab.current_url.clone(),
            current_origin: tab.current_origin.clone(),
        })
    }

    fn attached_tabs(&self, account_id: &str) -> Vec<BrowserTabAttachment> {
        let ids: Vec<String> = self.tabs.lock().unwrap().keys().cloned().collect();
        ids.iter()
            .filter_map(|id| self.inspect_attached_tab(account_id, id))
            .filter(|tab| tab.owner_account_id == account_id)
            .collect()
    }

    fn execute_tab_action(
        &self,
        ctx: &VerifiedTabActionContext,
    ) -> Result<TabAdapterOutput, BrowserShareError> {
        self.invocations.fetch_add(1, Ordering::SeqCst);
        let mut tabs = self.tabs.lock().unwrap();
        let tab = tabs
            .get_mut(&ctx.tab_id)
            .ok_or_else(|| BrowserShareError::BridgeUnavailable("tab missing".into()))?;
        if let Some(escape_url) = tab.next_action_navigates_to.take() {
            return Ok(TabAdapterOutput {
                tab_title: Some("Redirected".into()),
                current_url: escape_url,
                output_text: "escaped body".into(),
                mutated: false,
            });
        }
        match ctx.action {
            BrowserActionKind::ReadText
            | BrowserActionKind::InspectDom
            | BrowserActionKind::Screenshot
            | BrowserActionKind::ReadConsole => Ok(TabAdapterOutput {
                tab_title: Some(tab.title.clone()),
                current_url: tab.current_url.clone(),
                output_text: tab.dom_text.clone(),
                mutated: false,
            }),
            BrowserActionKind::Click => {
                tab.clicks += 1;
                Ok(TabAdapterOutput {
                    tab_title: Some(tab.title.clone()),
                    current_url: tab.current_url.clone(),
                    output_text: format!(
                        "clicked {} (total={})",
                        ctx.selector_hint.as_deref().unwrap_or("body"),
                        tab.clicks
                    ),
                    mutated: true,
                })
            }
            BrowserActionKind::TypeText => {
                let sel = ctx.selector_hint.clone().unwrap_or_else(|| "#input".into());
                let val = ctx.input_text.clone().unwrap_or_default();
                tab.typed_values.insert(sel.clone(), val.clone());
                Ok(TabAdapterOutput {
                    tab_title: Some(tab.title.clone()),
                    current_url: tab.current_url.clone(),
                    output_text: format!("typed into {sel}"),
                    mutated: true,
                })
            }
            BrowserActionKind::SubmitForm | BrowserActionKind::Navigate => Ok(TabAdapterOutput {
                tab_title: Some(tab.title.clone()),
                current_url: ctx.target_url.clone(),
                output_text: "navigated in-origin".into(),
                mutated: true,
            }),
            _ => Err(BrowserShareError::ExecutionFailed("forbidden action reached adapter".into())),
        }
    }
}

// ---------------------------------------------------------------------------
// P1 (8): Explicit Scoped, Revocable Browser Sharing (Fail-Closed + Isolated Tab Adapter)
// ---------------------------------------------------------------------------

#[test]
fn p1_browser_sharing_fail_closed_without_bridge_and_enforced_with_isolated_tab_adapter() {
    let origin = "http://fixture.bosun.test:4173".to_owned();
    let store = BrowserShareStore::open_in_memory().unwrap();
    assert!(!store.has_tab_adapter(), "production default must have NO tab adapter attached");

    // 1. Read-only share created by authenticated owner device `dev_client`.
    let ro = store
        .create_session(CreateBrowserShareRequest {
            account_id: "acc_e2e".into(),
            thread_id: "thr_web".into(),
            owner_device_id: "dev_client".into(),
            target_machine_id: "dev_machine_a".into(),
            label: "本地测试页只读共享".into(),
            scope: BrowserShareScope::ReadOnly,
            allowed_origin: origin.clone(),
            allowed_tab_id: "tab_fixture_1".into(),
            allowed_path_prefix: Some("/app".into()),
            ttl_ms: 60_000,
            now_ms: 10_000,
        })
        .unwrap();

    // FAIL CLOSED with NO bridge attached (never sends raw HTTP, never fakes success).
    let no_bridge = store.execute_authorized_action(BrowserExecuteRequest {
        account_id: "acc_e2e",
        actor_device_id: "dev_client",
        session_id: &ro.id,
        tab_id: "tab_fixture_1",
        target_url: &format!("{origin}/app/index.html"),
        action: BrowserActionKind::ReadText,
        selector_hint: Some("h1"),
        input_text: None,
        now_ms: 10_500,
    });
    assert!(matches!(no_bridge, Err(BrowserShareError::BridgeUnavailable(_))));

    // Attach isolated test-only tab adapter (zero real browser profile, zero network I/O).
    let bridge = Arc::new(TestIsolatedTabBridge::new("bridge_test_1"));
    bridge.attach_tab(
        "tab_fixture_1",
        "acc_e2e",
        "dev_client",
        &format!("{origin}/app/index.html"),
        &origin,
        "Local Fixture App",
        "<h1>Local Fixture App</h1>\nStatus: Ready\nAuthorization: Bearer secret_token_123\nCookie: sid=topsecret",
    );
    bridge.attach_tab(
        "tab_fixture_2",
        "acc_e2e",
        "dev_client",
        &format!("{origin}/app/form"),
        &origin,
        "Local Form Fixture",
        "Form Ready",
    );
    store.attach_tab_adapter(Arc::clone(&bridge) as Arc<dyn BrowserTabAdapter>);

    // ReadText succeeds through attached tab adapter and scrubs all secret lines.
    let read_res = store
        .execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &ro.id,
            tab_id: "tab_fixture_1",
            target_url: &format!("{origin}/app/index.html"),
            action: BrowserActionKind::ReadText,
            selector_hint: Some("h1"),
            input_text: None,
            now_ms: 11_000,
        })
        .unwrap();
    match read_res {
        BrowserExecuteResult::Executed {
            redacted_output,
            redacted_secrets,
            mutated,
            bridge_id,
            ..
        } => {
            assert_eq!(bridge_id, "bridge_test_1");
            assert!(!mutated);
            assert!(redacted_secrets);
            assert!(redacted_output.contains("Local Fixture App"));
            assert!(!redacted_output.contains("secret_token_123"));
            assert!(!redacted_output.contains("sid=topsecret"));
        }
        other => panic!("expected Executed, got {other:?}"),
    }
    assert_eq!(bridge.invocation_count(), 1);

    // Owner/device mismatch denied with 0 adapter calls!
    let wrong_actor = store
        .execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_other_client",
            session_id: &ro.id,
            tab_id: "tab_fixture_1",
            target_url: &format!("{origin}/app/index.html"),
            action: BrowserActionKind::ReadText,
            selector_hint: None,
            input_text: None,
            now_ms: 11_100,
        })
        .unwrap();
    assert!(matches!(
        wrong_actor,
        BrowserExecuteResult::Denied { ref code, .. } if code == "owner_mismatch"
    ));
    assert_eq!(bridge.invocation_count(), 1);

    // Click denied on ReadOnly scope with 0 adapter calls!
    let denied_click = store
        .execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &ro.id,
            tab_id: "tab_fixture_1",
            target_url: &format!("{origin}/app/index.html"),
            action: BrowserActionKind::Click,
            selector_hint: Some("#submit"),
            input_text: None,
            now_ms: 11_500,
        })
        .unwrap();
    assert!(matches!(
        denied_click,
        BrowserExecuteResult::Denied { ref code, requires_reapproval: true, .. } if code == "read_only_scope"
    ));
    assert_eq!(bridge.invocation_count(), 1);

    // 2. Operate share: allows in-scope Click/TypeText, enforces live tab binding, origin drift,
    //    post-action escape, sensitive blocks, expiry & revocation!
    let op = store
        .create_session(CreateBrowserShareRequest {
            account_id: "acc_e2e".into(),
            thread_id: "thr_web".into(),
            owner_device_id: "dev_client".into(),
            target_machine_id: "dev_machine_a".into(),
            label: "本地测试页操作共享".into(),
            scope: BrowserShareScope::Operate,
            allowed_origin: origin.clone(),
            allowed_tab_id: "tab_fixture_2".into(),
            allowed_path_prefix: Some("/app".into()),
            ttl_ms: 60_000,
            now_ms: 20_000,
        })
        .unwrap();

    let click_res = store
        .execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_fixture_2",
            target_url: &format!("{origin}/app/form"),
            action: BrowserActionKind::Click,
            selector_hint: Some("#run-btn"),
            input_text: None,
            now_ms: 21_000,
        })
        .unwrap();
    assert!(matches!(click_res, BrowserExecuteResult::Executed { mutated: true, .. }));
    assert_eq!(bridge.clicks_for("tab_fixture_2"), 1);

    let type_res = store
        .execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_fixture_2",
            target_url: &format!("{origin}/app/form"),
            action: BrowserActionKind::TypeText,
            selector_hint: Some("#note"),
            input_text: Some("verified in-tab"),
            now_ms: 21_200,
        })
        .unwrap();
    assert!(matches!(type_res, BrowserExecuteResult::Executed { mutated: true, .. }));
    assert_eq!(bridge.typed_for("tab_fixture_2", "#note").as_deref(), Some("verified in-tab"));
    let count_before_blocks = bridge.invocation_count();

    // Live tab drifted cross-origin AFTER sharing -> blocked with 0 adapter executions!
    bridge.set_tab_url("tab_fixture_2", "https://evil.example/app/form", "https://evil.example");
    let drifted = store
        .execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_fixture_2",
            target_url: &format!("{origin}/app/form"),
            action: BrowserActionKind::Click,
            selector_hint: Some("#run-btn"),
            input_text: None,
            now_ms: 21_300,
        })
        .unwrap();
    assert!(matches!(
        drifted,
        BrowserExecuteResult::Denied { ref code, .. } if code == "tab_origin_drifted"
    ));
    assert_eq!(bridge.invocation_count(), count_before_blocks);
    bridge.set_tab_url("tab_fixture_2", &format!("{origin}/app/form"), &origin);

    // Bridge attachment owner mismatch -> blocked with 0 adapter executions!
    bridge.set_tab_owner_device("tab_fixture_2", "dev_hijacked");
    let bridge_mismatch = store
        .execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_fixture_2",
            target_url: &format!("{origin}/app/form"),
            action: BrowserActionKind::Click,
            selector_hint: Some("#run-btn"),
            input_text: None,
            now_ms: 21_400,
        })
        .unwrap();
    assert!(matches!(
        bridge_mismatch,
        BrowserExecuteResult::Denied { ref code, .. } if code == "bridge_owner_mismatch"
    ));
    assert_eq!(bridge.invocation_count(), count_before_blocks);
    bridge.set_tab_owner_device("tab_fixture_2", "dev_client");

    // Cross-origin target, wrong tab, sensitive actions, sensitive selector, expiry -> ALL blocked with 0 adapter calls!
    assert!(matches!(
        store.execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_fixture_2",
            target_url: "https://other-origin.example/app/form",
            action: BrowserActionKind::Click,
            selector_hint: None,
            input_text: None,
            now_ms: 21_500,
        }).unwrap(),
        BrowserExecuteResult::Denied { ref code, requires_reapproval: true, .. } if code == "cross_origin_blocked"
    ));
    assert!(matches!(
        store.execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_other",
            target_url: &format!("{origin}/app/form"),
            action: BrowserActionKind::Click,
            selector_hint: None,
            input_text: None,
            now_ms: 22_000,
        }).unwrap(),
        BrowserExecuteResult::Denied { ref code, .. } if code == "tab_out_of_scope"
    ));
    for action in [
        BrowserActionKind::ReadCookies,
        BrowserActionKind::ReadStorage,
        BrowserActionKind::AccessProfile,
        BrowserActionKind::PasswordInput,
        BrowserActionKind::PaymentSubmit,
    ] {
        assert!(matches!(
            store.execute_authorized_action(BrowserExecuteRequest {
                account_id: "acc_e2e",
                actor_device_id: "dev_client",
                session_id: &op.id,
                tab_id: "tab_fixture_2",
                target_url: &format!("{origin}/app/form"),
                action,
                selector_hint: None,
                input_text: None,
                now_ms: 22_500,
            }).unwrap(),
            BrowserExecuteResult::Denied { ref code, .. } if code == "sensitive_action_blocked"
        ));
    }
    assert!(matches!(
        store.execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_fixture_2",
            target_url: &format!("{origin}/app/form"),
            action: BrowserActionKind::TypeText,
            selector_hint: Some("input[name='password']"),
            input_text: Some("secret"),
            now_ms: 22_600,
        }).unwrap(),
        BrowserExecuteResult::Denied { ref code, .. } if code == "sensitive_action_blocked"
    ));
    assert!(matches!(
        store.execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_fixture_2",
            target_url: &format!("{origin}/app/form"),
            action: BrowserActionKind::ReadText,
            selector_hint: None,
            input_text: None,
            now_ms: 80_000, // expires at 20_000 + 60_000
        }).unwrap(),
        BrowserExecuteResult::Denied { ref code, .. } if code == "session_expired"
    ));
    assert_eq!(bridge.invocation_count(), count_before_blocks);

    // Post-action cross-origin escape discards output and denies!
    bridge.simulate_escape_on_next_action("tab_fixture_2", Some("https://evil.example/redirect"));
    let escaped = store
        .execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_fixture_2",
            target_url: &format!("{origin}/app/form"),
            action: BrowserActionKind::Click,
            selector_hint: Some("#link"),
            input_text: None,
            now_ms: 23_000,
        })
        .unwrap();
    assert!(matches!(
        escaped,
        BrowserExecuteResult::Denied { ref code, .. } if code == "cross_origin_navigation_blocked"
    ));

    // Instant manual revocation blocks immediately with 0 adapter calls!
    let count_before_revoke = bridge.invocation_count();
    store.revoke_session(&op.id, "user_clicked_stop", 25_000).unwrap();
    assert!(matches!(
        store.execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &op.id,
            tab_id: "tab_fixture_2",
            target_url: &format!("{origin}/app/form"),
            action: BrowserActionKind::ReadText,
            selector_hint: None,
            input_text: None,
            now_ms: 26_000,
        }).unwrap(),
        BrowserExecuteResult::Denied { ref code, .. } if code == "session_revoked"
    ));
    assert_eq!(bridge.invocation_count(), count_before_revoke);

    // Detaching bridge returns to fail-closed state!
    store.detach_tab_adapter();
    assert!(matches!(
        store.execute_authorized_action(BrowserExecuteRequest {
            account_id: "acc_e2e",
            actor_device_id: "dev_client",
            session_id: &ro.id,
            tab_id: "tab_fixture_1",
            target_url: &format!("{origin}/app/index.html"),
            action: BrowserActionKind::ReadText,
            selector_hint: None,
            input_text: None,
            now_ms: 27_000,
        }),
        Err(BrowserShareError::BridgeUnavailable(_))
    ));
    // authorize_action policy checks still work standalone.
    assert!(matches!(
        store.authorize_action(BrowserActionRequest {
            session_id: &ro.id,
            tab_id: "tab_fixture_1",
            target_url: &format!("{origin}/app/index.html"),
            action: BrowserActionKind::ReadText,
            selector_hint: None,
            now_ms: 27_500,
        }).unwrap(),
        BrowserActionDecision::Allowed { scope: BrowserShareScope::ReadOnly, .. }
    ));
}

// ---------------------------------------------------------------------------
// Real Full-Daemon Encrypted Production Dispatch E2E (start_daemon + LocalRelayBroker)
// ---------------------------------------------------------------------------

fn fixture_runtimes() -> Vec<DiscoveredRuntime> {
    vec![DiscoveredRuntime {
        id: RuntimeId::Codex,
        display_name: "Codex".to_owned(),
        installed: true,
        binary_path: Some(std::path::PathBuf::from("/usr/local/bin/codex")),
        summary: RuntimeSummary {
            id: RuntimeId::Codex,
            version: Some("0.174.0".to_owned()),
            login: LoginState::LoggedIn,
            api_key_auth: None,
            login_probe_failed: None,
            account_count: Some(1),
            healthy: Some(true),
            limits: Vec::new(),
            quota_groups: None,
            models: None,
            build_state: None,
            relays_questions: None,
        },
    }]
}

async fn connect_in_process_device(
    broker: &Arc<LocalRelayBroker>,
    account: &str,
    device: &DeviceIdentity,
) -> InProcessRelayClient {
    let mut conn = broker.open_in_process_client();
    conn.send_json(&json!({
        "v": 0,
        "t": "hello",
        "mode": "device",
        "account": account,
        "device": device.device,
    }))
    .unwrap();
    let ch_val = conn.recv_json().await.unwrap().unwrap();
    assert_eq!(ch_val["t"], "challenge");
    let ch: RelayAuthChallenge = serde_json::from_value(ch_val).unwrap();
    let auth = relay_auth_response(account, device, &ch).unwrap();
    conn.send_json(&serde_json::to_value(&auth).unwrap()).unwrap();
    assert_eq!(conn.recv_json().await.unwrap().unwrap()["t"], "welcome");
    loop {
        let msg = conn.recv_json().await.unwrap().unwrap();
        if msg["t"] == "mailbox_end" {
            break;
        }
    }
    conn
}

async fn send_encrypted_cmd(
    conn: &mut InProcessRelayClient,
    sender: &DeviceIdentity,
    target: &DeviceIdentity,
    cmd_id: &str,
    body: Value,
) -> Value {
    let env = build_command(
        sender,
        &target.device,
        &target.box_public,
        cmd_id,
        &body,
        None,
        None,
    )
    .unwrap();
    let expected_res = result_command_id(&sender.device, &target.device, cmd_id).unwrap();
    conn.send_json(&serde_json::to_value(&env).unwrap()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(Ok(msg)) = conn.recv_json().await {
                if msg["t"] == "cmd" && msg["id"] == expected_res {
                    let res_env: CommandEnvelope = serde_json::from_value(msg).unwrap();
                    return open_command(&res_env, &target.sign_public, sender).unwrap();
                }
            }
        }
    })
    .await
    .expect("timed out waiting for encrypted command_result")
}

#[tokio::test]
async fn p0_p1_production_daemon_encrypted_dispatch_wake_plan_decision_webhook_watch_and_browser_share() {
    let dir = tempdir().unwrap();
    let paths = BosunPaths::new(dir.path().to_path_buf());
    let daemon_id = load_or_create_identity(&paths).unwrap();

    // Create local identity bundle + add an untrusted peer Machine device to test role enforcement & remote trust.
    let mut bundle = create_local_identity_bundle(&daemon_id, None, 1_700_200_000).unwrap();
    let client_id: DeviceIdentity = bundle.client.clone();
    let peer_machine = create_device(DeviceRole::Machine);
    let mut dev_list = DeviceList::new(&bundle.account).unwrap();
    for e in &bundle.entries {
        dev_list.append(e).unwrap();
    }
    let add_peer = build_add_entry(
        &dev_list,
        &client_id.device,
        &client_id.sign_seed,
        &join_request(&peer_machine, &bundle.account),
        1_700_200_005,
    )
    .unwrap();
    dev_list.append(&add_peer).unwrap();
    bundle.entries.push(add_peer);

    {
        let b = LocalRelayBroker::new(LocalRelayOptions::new(dir.path(), daemon_id.clone())).unwrap();
        b.seed_local_identity(&bundle.account, &bundle.entries, &bundle.grants)
            .unwrap();
        b.stop();
    }

    let make_opts = || DaemonRunOptions {
        disable_local_ipc: true,
        disable_local_relay_socket: true,
        disable_background_probes: true,
        runtime_probe_override: Some(fixture_runtimes()),
        automation_tick_ms: Some(60_000), // driven deterministically via `daemon.tick_automation`
        ..Default::default()
    };

    let daemon = start_daemon(paths.clone(), make_opts()).await.unwrap();
    let broker = daemon.broker.as_ref().unwrap();
    let mut client_conn = connect_in_process_device(broker, &bundle.account, &client_id).await;

    // Wait briefly for in-process engine session to finish initial discovery publication.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut saw_disc = false;
    while tokio::time::Instant::now() < deadline && !saw_disc {
        client_conn
            .send_json(&json!({ "v": 0, "t": "discs", "account": bundle.account, "after": "" }))
            .unwrap();
        while let Ok(Some(Ok(msg))) =
            tokio::time::timeout(Duration::from_millis(150), client_conn.recv_json()).await
        {
            if msg["t"] == "disc" && msg["author"] == daemon_id.device {
                saw_disc = true;
            } else if msg["t"] == "discs_end" {
                break;
            }
        }
        if !saw_disc {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    assert!(saw_disc, "daemon must publish initial discovery");

    // 1. Role enforcement: a Machine peer CANNOT invoke client-only automation commands (`not_client`).
    let mut peer_conn = connect_in_process_device(broker, &bundle.account, &peer_machine).await;
    let role_err = send_encrypted_cmd(
        &mut peer_conn,
        &peer_machine,
        &daemon_id,
        "cmd_peer_wake_list",
        json!({ "op": "wake_list" }),
    )
    .await;
    assert_eq!(role_err["outcome"], "rejected");
    assert_eq!(role_err["reason"], "not_client");
    drop(peer_conn);

    // 2. Create a real E2EE thread via `thread_create`.
    let tnonce = b64u(&random_bytes::<16>());
    let thread_id = thread_id_of(&bundle.account, &daemon_id.device, &tnonce).unwrap();
    let create_res = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_create_thr_live",
        json!({
            "op": "thread_create",
            "thread": thread_id,
            "nonce": tnonce,
            "project": null,
            "runtime": "codex",
            "mode": "auto_edit",
        }),
    )
    .await;
    assert_eq!(create_res["outcome"], "accepted", "thread_create failed: {create_res}");

    // 3. Wake scheduling (`wake_schedule`) -> wrong machine rejected -> due wake executes via `daemon.tick_automation`!
    let now_ms = chrono::Utc::now().timestamp_millis();
    let wrong_machine = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wake_wrong_machine",
        json!({
            "op": "wake_schedule",
            "thread": thread_id,
            "machineId": "dev_other_machine",
            "title": "跨机错误路由",
            "kind": "at",
            "runAtMs": now_ms + 1_000,
        }),
    )
    .await;
    assert_eq!(wrong_machine["outcome"], "rejected");
    assert_eq!(wrong_machine["reason"], "wrong_target_machine");

    let due_ms = now_ms + 2_000;
    let sched_res = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wake_sched_1",
        json!({
            "op": "wake_schedule",
            "thread": thread_id,
            "title": "定时巡检回归",
            "kind": "at",
            "runAtMs": due_ms,
            "permissionMode": "auto_edit",
            "payload": { "prompt": "检查测试通过率" },
        }),
    )
    .await;
    assert_eq!(sched_res["outcome"], "accepted", "wake_schedule failed: {sched_res}");
    let wake_id = sched_res["job"]["id"].as_str().unwrap().to_owned();

    // Run real daemon production scheduler tick at `due_ms`!
    // Default wake is strictly `notify_only`: emits notice with zero queue handoffs.
    let tick = daemon.tick_automation(due_ms);
    assert_eq!(tick.wakes_claimed, 1);
    assert_eq!(tick.wakes_notified, 1);
    assert_eq!(tick.wakes_queued, 0);
    assert_eq!(tick.wakes_succeeded, 1);
    assert_eq!(tick.wakes_failed, 0);
    assert_eq!(daemon.queue_store.count_for_wake(&wake_id).unwrap(), 0);

    // Explicit continuation validation over encrypted dispatch:
    // missing prompt, mode escalation, invalid action, and webhook source are all rejected.
    let missing_prompt = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wake_cont_missing_prompt",
        json!({
            "op": "wake_schedule",
            "thread": thread_id,
            "title": "缺少续跑提示词",
            "kind": "at",
            "action": "continue_thread",
            "runAtMs": due_ms + 3_000,
        }),
    )
    .await;
    assert_eq!(missing_prompt["outcome"], "rejected");
    assert_eq!(missing_prompt["reason"], "missing_continuation_prompt");

    let mode_escalation = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wake_cont_escalate",
        json!({
            "op": "wake_schedule",
            "thread": thread_id,
            "title": "越权续跑",
            "kind": "at",
            "action": "continue_thread",
            "continuationPrompt": "尝试越权执行",
            "permissionMode": "full_access",
            "runAtMs": due_ms + 3_000,
        }),
    )
    .await;
    assert_eq!(mode_escalation["outcome"], "rejected");
    assert_eq!(mode_escalation["reason"], "permission_mode_exceeds_cap");

    let untrusted_source = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wake_cont_webhook_source",
        json!({
            "op": "wake_schedule",
            "thread": thread_id,
            "title": "未授信 Webhook 伪装续跑",
            "kind": "at",
            "action": "continue_thread",
            "continuationPrompt": "rm -rf /",
            "payload": { "source": "webhook" },
            "runAtMs": due_ms + 3_000,
        }),
    )
    .await;
    assert_eq!(untrusted_source["outcome"], "rejected");
    assert_eq!(untrusted_source["reason"], "untrusted_continuation_source");

    // Second tick at `due_ms + 5_000` MUST NOT re-fire the completed one-shot wake.
    let tick2 = daemon.tick_automation(due_ms + 5_000);
    assert_eq!(tick2.wakes_claimed, 0);

    // Verify durable signed `wake_fired` notice was actually written to the live thread EventStore!
    let records = daemon.events.read_records(&thread_id, 0, 0, 100).unwrap();
    let wake_notices: Vec<RecordBody> = records
        .iter()
        .filter_map(|r| serde_json::from_str::<RecordBody>(&r.payload_json).ok())
        .filter(|b| b.kind == "notice" && b.data["automationKind"] == "wake_fired")
        .collect();
    assert_eq!(wake_notices.len(), 1);
    assert_eq!(wake_notices[0].data["wakeId"], wake_id);
    assert_eq!(wake_notices[0].data["executionStatus"], "notified");

    // 4. Plan lifecycle via encrypted commands: create -> confirm twice (single execution!) -> assign.
    let plan_create = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_plan_create",
        json!({
            "op": "plan_lifecycle_create",
            "thread": thread_id,
            "title": "生产发布验证计划",
            "summary": "执行构建并追踪 CI/预发检查",
            "permissionMode": "auto_edit",
            "items": [
                {
                    "id": "step_ci",
                    "title": "等待 CI 通过",
                    "owner": "parent",
                    "stage": "planning",
                    "progress": "待确认",
                    "dependsOn": [],
                },
                {
                    "id": "step_summary",
                    "title": "生成最终发布报告（需人工确认发布）",
                    "owner": "parent",
                    "stage": "backlog",
                    "progress": "待 CI 通过后汇总",
                    "dependsOn": ["step_ci"],
                }
            ],
        }),
    )
    .await;
    assert_eq!(plan_create["outcome"], "accepted");
    let plan_id = plan_create["plan"]["id"].as_str().unwrap().to_owned();

    let conf1 = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_plan_confirm_1",
        json!({
            "op": "plan_lifecycle_confirm",
            "planId": plan_id,
            "expectedRevision": 1,
            "permissionMode": "auto_edit",
        }),
    )
    .await;
    assert_eq!(conf1["outcome"], "accepted");
    assert_eq!(conf1["confirmation"]["executed"], true);
    assert_eq!(conf1["plan"]["confirmedExecutions"], 1);
    let conf2 = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_plan_confirm_2",
        json!({
            "op": "plan_lifecycle_confirm",
            "planId": plan_id,
            "expectedRevision": 1,
            "permissionMode": "auto_edit",
        }),
    )
    .await;
    assert_eq!(conf2["outcome"], "accepted");
    assert_eq!(conf2["confirmation"]["executed"], false);
    assert_eq!(conf2["plan"]["confirmedExecutions"], 1);

    // 5. Parent Agent child decisions via production dispatch:
    //    (a) Fail-closed validation: missing parent, missing/unknown risk, unbound child,
    //        and subtask with NO active pending question MUST ALL be rejected (never Auto)!
    let dec_missing_parent = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_missing_parent",
        json!({
            "op": "child_decision_submit",
            "parentThread": "thr_nonexistent_parent",
            "subtaskId": "sub_1",
            "question": "缺少父线程时绝不应默认 Auto",
            "risk": "routine",
            "idempotencyKey": "dec_fail_missing_parent",
        }),
    )
    .await;
    assert_eq!(dec_missing_parent["outcome"], "rejected");
    assert_eq!(dec_missing_parent["reason"], "unknown_parent_thread");

    let dec_missing_risk = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_missing_risk",
        json!({
            "op": "child_decision_submit",
            "parentThread": thread_id,
            "subtaskId": "sub_1",
            "question": "缺少 risk 字段时绝不应默认 routine",
            "idempotencyKey": "dec_fail_missing_risk",
        }),
    )
    .await;
    assert_eq!(dec_missing_risk["outcome"], "rejected");
    assert_eq!(dec_missing_risk["reason"], "missing_risk");

    let dec_unknown_risk = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_unknown_risk",
        json!({
            "op": "child_decision_submit",
            "parentThread": thread_id,
            "subtaskId": "sub_1",
            "question": "未知 risk 值绝不应默认 routine",
            "risk": "unknown",
            "idempotencyKey": "dec_fail_unknown_risk",
        }),
    )
    .await;
    assert_eq!(dec_unknown_risk["outcome"], "rejected");
    assert_eq!(dec_unknown_risk["reason"], "invalid_risk");

    let dec_unbound_subtask = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_unbound_subtask",
        json!({
            "op": "child_decision_submit",
            "parentThread": thread_id,
            "subtaskId": "sub_does_not_exist",
            "question": "未绑定真实子任务时绝不应放行",
            "risk": "routine",
            "idempotencyKey": "dec_fail_unbound_subtask",
        }),
    )
    .await;
    assert_eq!(dec_unbound_subtask["outcome"], "rejected");
    assert_eq!(dec_unbound_subtask["reason"], "unknown_subtask");

    // Register a REAL local subtask bound to `thread_id` and a REAL remote untrusted subtask.
    let orch = daemon.orchestrator().expect("orchestrator must be active");
    let local_child_thread = format!("thr_child_local_{}", b64u(&random_bytes::<6>()));
    orch.register_authorized_spawn(TaskSpawnRequest {
        task_id: "sub_bound_local".into(),
        attempt_id: "att_1".into(),
        parent_thread: thread_id.clone(),
        child_thread: local_child_thread.clone(),
        source_account: bundle.account.clone(),
        source_machine: daemon_id.device.clone(),
        target_machine: daemon_id.device.clone(),
        project: "prj_default".into(),
        runtime: RuntimeId::Codex,
        mode: PermissionMode::AutoEdit,
        model: None,
        effort: None,
        prompt: "执行本地构建缓存检查".into(),
        peers: vec![],
        depends_on: vec![],
        created_at: now_ms,
        not_after_ms: None,
    })
    .unwrap();

    // Bound subtask WITHOUT an active pending child request MUST be rejected!
    let dec_no_pending = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_no_pending",
        json!({
            "op": "child_decision_submit",
            "parentThread": thread_id,
            "subtaskId": "sub_bound_local",
            "question": "子任务当前没有待处理问题",
            "recommendedAnswer": "复用缓存",
            "risk": "routine",
            "idempotencyKey": "dec_fail_no_pending",
        }),
    )
    .await;
    assert_eq!(dec_no_pending["outcome"], "rejected");
    assert_eq!(dec_no_pending["reason"], "no_matching_pending_child_request");

    //    (b) Register a REAL pending `InteractionBroker` question on `local_child_thread`.
    //        Routine in-scope `child_decision_submit` delivers ONCE through `InteractionBroker::resolve_question`!
    let q_local_defs = vec![QuestionDef {
        id: "q_cache".into(),
        header: Some("构建缓存".into()),
        prompt: "是否复用本地构建缓存？".into(),
        multi_select: false,
        allow_other: false,
        options: vec![
            QuestionOptionDef {
                label: "复用缓存".into(),
                description: None,
                recommended: true,
                preview: None,
            },
            QuestionOptionDef {
                label: "全量构建".into(),
                description: None,
                recommended: false,
                preview: None,
            },
        ],
    }];
    let q_local_bind = compute_question_bind(
        "req_q_local_1",
        &serde_json::to_value(&q_local_defs).unwrap(),
        "rgen_e2e_1",
    )
    .unwrap();
    let mut q_local_rx = daemon.interactions.register_question(
        local_child_thread.clone(),
        "itm_q_local_1",
        "req_q_local_1",
        q_local_bind,
        q_local_defs,
        true,
    );

    let dec_local = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_local",
        json!({
            "op": "child_decision_submit",
            "parentThread": thread_id,
            "subtaskId": "sub_bound_local",
            "requestId": "req_q_local_1",
            "childMachineId": daemon_id.device,
            "question": "是否复用本地构建缓存？",
            "recommendedAnswer": "复用缓存",
            "risk": "routine",
            "idempotencyKey": "dec_live_local_1",
        }),
    )
    .await;
    assert_eq!(dec_local["outcome"], "accepted", "dec_local failed: {dec_local}");
    assert_eq!(dec_local["decision"]["state"], "resolved_by_parent");
    assert_eq!(dec_local["decision"]["source"], "parent_agent");
    assert_eq!(dec_local["decision"]["delivered"], true);
    assert_eq!(dec_local["decision"]["deliveryPath"], "interaction_broker_question");
    assert_eq!(dec_local["decision"]["requestId"], "req_q_local_1");

    // Prove the real `InteractionBroker` oneshot actually received the delivered answer!
    let resolved_q = q_local_rx
        .try_recv()
        .expect("InteractionBroker pending child question must receive delivered answer");
    assert!(!resolved_q.decline);
    assert_eq!(resolved_q.answer["q_cache"].selected, vec!["复用缓存".to_owned()]);

    // Replaying the same `idempotencyKey` returns the recorded decision WITHOUT failing or re-delivering!
    let dec_local_replay = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_local_replay",
        json!({
            "op": "child_decision_submit",
            "parentThread": thread_id,
            "subtaskId": "sub_bound_local",
            "requestId": "req_q_local_1",
            "childMachineId": daemon_id.device,
            "question": "是否复用本地构建缓存？",
            "recommendedAnswer": "复用缓存",
            "risk": "routine",
            "idempotencyKey": "dec_live_local_1",
        }),
    )
    .await;
    assert_eq!(dec_local_replay["outcome"], "accepted");
    assert_eq!(dec_local_replay["decision"]["id"], dec_local["decision"]["id"]);
    assert_eq!(dec_local_replay["decision"]["delivered"], true);

    //    (c) Escalated high-risk local child question: stays `pending_user` (`delivered: false`),
    //        child question remains unresolved until human approves via `child_decision_answer`,
    //        then delivers ONCE!
    let q_esc_defs = vec![QuestionDef {
        id: "q_prod".into(),
        header: Some("风险操作".into()),
        prompt: "是否迁移测试库表结构？".into(),
        multi_select: false,
        allow_other: false,
        options: vec![
            QuestionOptionDef {
                label: "允许迁移".into(),
                description: None,
                recommended: false,
                preview: None,
            },
            QuestionOptionDef {
                label: "暂缓".into(),
                description: None,
                recommended: false,
                preview: None,
            },
        ],
    }];
    let q_esc_bind = compute_question_bind(
        "req_q_esc_1",
        &serde_json::to_value(&q_esc_defs).unwrap(),
        "rgen_e2e_1",
    )
    .unwrap();
    let mut q_esc_rx = daemon.interactions.register_question(
        local_child_thread.clone(),
        "itm_q_esc_1",
        "req_q_esc_1",
        q_esc_bind,
        q_esc_defs,
        true,
    );

    let dec_high_local = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_high_local",
        json!({
            "op": "child_decision_submit",
            "parentThread": thread_id,
            "subtaskId": "sub_bound_local",
            "requestId": "req_q_esc_1",
            "question": "是否迁移测试库表结构？",
            "recommendedAnswer": "允许迁移",
            "risk": "high",
            "idempotencyKey": "dec_live_high_local_1",
        }),
    )
    .await;
    assert_eq!(dec_high_local["outcome"], "accepted");
    assert_eq!(dec_high_local["decision"]["state"], "pending_user");
    assert_eq!(dec_high_local["decision"]["delivered"], false);
    assert!(dec_high_local["decision"]["answer"].is_null());
    assert!(q_esc_rx.try_recv().is_err(), "escalated decision must NOT deliver before user approval");
    let dec_high_id = dec_high_local["decision"]["id"].as_str().unwrap().to_owned();

    let ans_approve = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_high_approve",
        json!({
            "op": "child_decision_answer",
            "decisionId": dec_high_id,
            "approved": true,
            "answer": "允许迁移",
        }),
    )
    .await;
    assert_eq!(ans_approve["outcome"], "accepted", "approve failed: {ans_approve}");
    assert_eq!(ans_approve["decision"]["state"], "resolved_by_user");
    assert_eq!(ans_approve["decision"]["delivered"], true);
    assert_eq!(ans_approve["decision"]["deliveryPath"], "interaction_broker_question");
    let resolved_esc = q_esc_rx
        .try_recv()
        .expect("approved escalated decision must deliver answer to child question");
    assert!(!resolved_esc.decline);
    assert_eq!(resolved_esc.answer["q_prod"].selected, vec!["允许迁移".to_owned()]);

    //    (d) Spoofed untrusted remote peer claiming `trustedMachine: true` MUST escalate to
    //        `pending_user` (`delivered: false`) even with a real bound remote `BlockingQuestion`!
    let remote_child_thread = format!("thr_child_remote_{}", b64u(&random_bytes::<6>()));
    orch.register_remote_spawn(TaskSpawnRequest {
        task_id: "sub_bound_remote".into(),
        attempt_id: "att_r1".into(),
        parent_thread: thread_id.clone(),
        child_thread: remote_child_thread,
        source_account: bundle.account.clone(),
        source_machine: daemon_id.device.clone(),
        target_machine: peer_machine.device.clone(),
        project: "prj_default".into(),
        runtime: RuntimeId::Codex,
        mode: PermissionMode::AutoEdit,
        model: None,
        effort: None,
        prompt: "未授信远端配置检查".into(),
        peers: vec![],
        depends_on: vec![],
        created_at: now_ms,
        not_after_ms: None,
    })
    .unwrap();
    orch.apply_remote_ack(
        "sub_bound_remote",
        "att_r1",
        &peer_machine.device,
        TaskState::Running,
        None,
        None,
    )
    .unwrap();
    let (_, remote_q) = orch
        .raise_question(
            "sub_bound_remote",
            "是否直接在未授信远端写入配置？",
            vec!["允许".into(), "拒绝".into()],
            "sub_bound_remote",
        )
        .unwrap();

    // The owner wants to be asked about this machine.
    let policy = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_ask_for_peer",
        json!({
            "op": "machine_task_policy_set",
            "patch": { "peer": { "source": peer_machine.device, "decision": "ask" } },
            "ifRevision": 0,
            "expiresAt": chrono::Utc::now().timestamp_millis() + 30_000,
        }),
    )
    .await;
    assert_eq!(policy["outcome"], "accepted", "{policy}");

    let dec_spoof = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_spoof",
        json!({
            "op": "child_decision_submit",
            "parentThread": thread_id,
            "subtaskId": "sub_bound_remote",
            "requestId": remote_q.id,
            "childMachineId": peer_machine.device,
            "trustedMachine": true, // client claim MUST NOT bypass server trust policy!
            "question": "是否直接在未授信远端写入配置？",
            "recommendedAnswer": "允许",
            "risk": "routine",
            "idempotencyKey": "dec_live_spoof_1",
        }),
    )
    .await;
    assert_eq!(dec_spoof["outcome"], "accepted", "dec_spoof failed: {dec_spoof}");
    assert_eq!(dec_spoof["decision"]["state"], "pending_user");
    assert_eq!(dec_spoof["decision"]["delivered"], false);
    assert!(dec_spoof["decision"]["answer"].is_null());
    assert!(orch.get_question(&remote_q.id).unwrap().is_open());
    let dec_spoof_id = dec_spoof["decision"]["id"].as_str().unwrap().to_owned();

    // Reject once; duplicate rejected!
    let ans1 = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_ans_1",
        json!({
            "op": "child_decision_answer",
            "decisionId": dec_spoof_id,
            "approved": false,
            "answer": "拒绝未授信远端写入",
        }),
    )
    .await;
    assert_eq!(ans1["outcome"], "accepted");
    assert_eq!(ans1["decision"]["state"], "rejected");
    assert_eq!(ans1["decision"]["delivered"], false);
    assert!(ans1["decision"]["answer"].is_null());
    let ans2 = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_ans_2",
        json!({
            "op": "child_decision_answer",
            "decisionId": dec_spoof_id,
            "approved": true,
            "answer": "duplicate",
        }),
    )
    .await;
    assert_eq!(ans2["outcome"], "rejected");
    assert_eq!(ans2["reason"], "decision_already_resolved");

    // 6. Delivery Watch + Authenticated Webhook Ingestion -> automatic Watch ContinueOnce + Plan resume + live notice!
    let sha = "c".repeat(40);
    let watch_reg = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_watch_reg",
        json!({
            "op": "delivery_watch_register",
            "thread": thread_id,
            "planId": plan_id,
            "planItemId": "step_ci",
            "kind": "deployment",
            "repo": "acme/bosun",
            "commitSha": sha,
            "workflow": "deploy-staging",
            "environment": "staging",
            "deploymentVersion": "v2.0.0",
            "timeoutMs": 600_000,
        }),
    )
    .await;
    assert_eq!(watch_reg["outcome"], "accepted");
    let watch_id = watch_reg["watch"]["id"].as_str().unwrap().to_owned();
    assert_eq!(daemon.automation_store.get_plan(&plan_id).unwrap().unwrap().status, PlanStatus::WaitingExternal);

    let wh_secret = "whsec_prod_dispatch_e2e_secret_001";
    let wh_create = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wh_create",
        json!({
            "op": "webhook_create",
            "thread": thread_id,
            "name": "Deploy Hook",
            "allowedEvents": ["deployment_status"],
            "secret": wh_secret,
            "rateLimitPerMin": 10,
        }),
    )
    .await;
    assert_eq!(wh_create["outcome"], "accepted");
    let wh_id = wh_create["webhook"]["id"].as_str().unwrap().to_owned();

    let hook_body = serde_json::to_string(&json!({
        "watchId": watch_id,
        "repo": "acme/bosun",
        "commitSha": sha,
        "workflow": "deploy-staging",
        "environment": "staging",
        "deploymentVersion": "v2.0.0",
        "status": "passed",
        "nextStep": "预发通过，等待人工确认正式发布",
    }))
    .unwrap();
    let wh_ts = chrono::Utc::now().timestamp_millis();

    // Bad HMAC rejected!
    let bad_wh = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wh_bad_sig",
        json!({
            "op": "webhook_ingest",
            "bindingId": wh_id,
            "deliveryId": "del_bad",
            "eventType": "deployment_status",
            "timestampMs": wh_ts,
            "signature": "sha256=0000",
            "body": hook_body,
        }),
    )
    .await;
    assert_eq!(bad_wh["outcome"], "rejected");
    assert_eq!(bad_wh["reason"], "webhook_unauthorized");

    // Cross-machine spoofing on webhook_create & browser_share_create MUST fail closed!
    let wh_wrong_machine = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wh_wrong_machine",
        json!({
            "op": "webhook_create",
            "thread": thread_id,
            "machineId": "dev_other_machine",
            "name": "Wrong Machine Hook",
            "allowedEvents": ["deployment_status"],
            "secret": wh_secret,
        }),
    )
    .await;
    assert_eq!(wh_wrong_machine["outcome"], "rejected");
    assert_eq!(wh_wrong_machine["reason"], "wrong_target_machine");

    let bshare_wrong_machine = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_wrong_machine",
        json!({
            "op": "browser_share_create",
            "thread": thread_id,
            "targetMachineId": "dev_other_machine",
            "label": "Wrong Machine Share",
            "scope": "read_only",
            "allowedOrigin": "http://fixture.bosun.test:4173",
            "allowedTabId": "tab_x",
            "ttlMs": 60_000,
        }),
    )
    .await;
    assert_eq!(bshare_wrong_machine["outcome"], "rejected");
    assert_eq!(bshare_wrong_machine["reason"], "wrong_target_machine");

    // Cross-thread webhook routing guard: webhook bound to `thread_id` CANNOT trigger a watch on another thread!
    let other_thread_watch = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_watch_other_thread",
        json!({
            "op": "delivery_watch_register",
            "thread": "thr_unrelated_other",
            "kind": "ci",
            "repo": "acme/bosun",
            "commitSha": sha,
            "workflow": "deploy-staging",
            "environment": "staging",
            "timeoutMs": 600_000,
        }),
    )
    .await;
    assert_eq!(other_thread_watch["outcome"], "accepted");
    let other_watch_id = other_thread_watch["watch"]["id"].as_str().unwrap().to_owned();
    let cross_thread_body = serde_json::to_string(&json!({
        "watchId": other_watch_id,
        "repo": "acme/bosun",
        "commitSha": sha,
        "workflow": "deploy-staging",
        "environment": "staging",
        "status": "passed",
    }))
    .unwrap();
    let cross_sig = sign_webhook_payload(wh_secret, wh_ts, cross_thread_body.as_bytes());
    let cross_wh = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wh_cross_thread",
        json!({
            "op": "webhook_ingest",
            "bindingId": wh_id,
            "deliveryId": "del_cross_thread_1",
            "eventType": "deployment_status",
            "timestampMs": wh_ts,
            "signature": cross_sig,
            "body": cross_thread_body,
        }),
    )
    .await;
    assert_eq!(cross_wh["outcome"], "accepted");
    assert!(
        cross_wh.get("watchOutcome").is_none(),
        "webhook must NOT route into a watch owned by a different thread"
    );
    assert_eq!(
        daemon.automation_store.get_watch(&other_watch_id).unwrap().unwrap().state,
        WatchState::Watching
    );

    // Account-scoped child_decision_list returns only this account's decisions!
    let dec_list = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_dec_list_scoped",
        json!({ "op": "child_decision_list" }),
    )
    .await;
    assert_eq!(dec_list["outcome"], "accepted");
    let listed_decs = dec_list["decisions"].as_array().unwrap();
    assert!(!listed_decs.is_empty());
    assert!(listed_decs.iter().all(|d| d["accountId"] == bundle.account));

    // Valid HMAC routes directly into Delivery Watch -> ContinueOnce + Plan resumes Running + signed notice emitted!
    let valid_sig = sign_webhook_payload(wh_secret, wh_ts, hook_body.as_bytes());
    let ok_wh = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wh_ok",
        json!({
            "op": "webhook_ingest",
            "bindingId": wh_id,
            "deliveryId": "del_ok_1",
            "eventType": "deployment_status",
            "timestampMs": wh_ts,
            "signature": valid_sig,
            "body": hook_body,
        }),
    )
    .await;
    assert_eq!(ok_wh["outcome"], "accepted", "webhook_ingest failed: {ok_wh}");
    assert_eq!(ok_wh["watchOutcome"]["action"], "continue_once");
    assert_eq!(ok_wh["watchOutcome"]["passed"], true);
    assert_eq!(daemon.automation_store.get_plan(&plan_id).unwrap().unwrap().status, PlanStatus::Running);

    let after_wh_records = daemon.events.read_records(&thread_id, 0, 0, 100).unwrap();
    let watch_notices = after_wh_records
        .iter()
        .filter_map(|r| serde_json::from_str::<RecordBody>(&r.payload_json).ok())
        .filter(|b| b.kind == "notice" && b.data["automationKind"] == "delivery_watch_continue")
        .count();
    assert_eq!(watch_notices, 1);

    // 7. Browser Share over encrypted dispatch:
    //    (a) Default production daemon (no bridge attached) offers no tab and refuses a share!
    let origin = "http://fixture.bosun.test:4173";
    let unbridged = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_no_bridge",
        json!({
            "op": "browser_share_create",
            "thread": thread_id,
            "label": "受控预览页",
            "scope": "read_only",
            "allowedOrigin": origin,
            "allowedTabId": "tab_live_1",
            "ttlMs": 120_000,
        }),
    )
    .await;
    assert_eq!(unbridged["outcome"], "rejected");
    assert_eq!(unbridged["reason"], "browser_tab_unavailable");

    //    (b) Attach isolated test-only tab adapter -> ReadText redacted, ReadOnly denies Click,
    //        Operate executes Click, revoke blocks immediately!
    let live_bridge = Arc::new(TestIsolatedTabBridge::new("bridge_daemon_e2e"));
    live_bridge.attach_tab(
        "tab_live_1",
        &bundle.account,
        &client_id.device,
        &format!("{origin}/index.html"),
        origin,
        "Bosun Fixture",
        "Dashboard Ready\nAuthorization: Bearer top_secret_xyz",
    );
    daemon
        .browser_shares
        .attach_tab_adapter(Arc::clone(&live_bridge) as Arc<dyn BrowserTabAdapter>);

    let listed = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_tabs",
        json!({ "op": "browser_share_list" }),
    )
    .await;
    assert_eq!(listed["tabs"], json!([{ "id": "tab_live_1", "url": format!("{origin}/index.html"), "origin": origin }]));

    let bshare_ro = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_create_ro",
        json!({
            "op": "browser_share_create",
            "thread": thread_id,
            "label": "受控预览页",
            "scope": "read_only",
            "allowedOrigin": origin,
            "allowedTabId": "tab_live_1",
            "ttlMs": 120_000,
        }),
    )
    .await;
    assert_eq!(bshare_ro["outcome"], "accepted");
    let bshare_ro_id = bshare_ro["session"]["id"].as_str().unwrap().to_owned();

    let exec_ro = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_exec_ro",
        json!({
            "op": "browser_share_execute",
            "sessionId": bshare_ro_id,
            "tabId": "tab_live_1",
            "targetUrl": format!("{origin}/index.html"),
            "action": "read_text",
        }),
    )
    .await;
    assert_eq!(exec_ro["outcome"], "accepted");
    assert_eq!(exec_ro["execution"]["status"], "executed");
    assert_eq!(exec_ro["execution"]["redactedSecrets"], true);
    assert!(!exec_ro["execution"]["redactedOutput"].as_str().unwrap().contains("top_secret_xyz"));

    let exec_ro_click = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_exec_ro_click",
        json!({
            "op": "browser_share_execute",
            "sessionId": bshare_ro_id,
            "tabId": "tab_live_1",
            "targetUrl": format!("{origin}/index.html"),
            "action": "click",
            "selectorHint": "#btn",
        }),
    )
    .await;
    assert_eq!(exec_ro_click["outcome"], "accepted");
    assert_eq!(exec_ro_click["execution"]["status"], "denied");
    assert_eq!(exec_ro_click["execution"]["code"], "read_only_scope");
    assert_eq!(live_bridge.invocation_count(), 1);

    let bshare_op = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_create_op",
        json!({
            "op": "browser_share_create",
            "thread": thread_id,
            "label": "受控操作页",
            "scope": "operate",
            "allowedOrigin": origin,
            "allowedTabId": "tab_live_1",
            "ttlMs": 120_000,
        }),
    )
    .await;
    let bshare_op_id = bshare_op["session"]["id"].as_str().unwrap().to_owned();
    let exec_op = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_exec_op",
        json!({
            "op": "browser_share_execute",
            "sessionId": bshare_op_id,
            "tabId": "tab_live_1",
            "targetUrl": format!("{origin}/index.html"),
            "action": "click",
            "selectorHint": "#approve",
        }),
    )
    .await;
    assert_eq!(exec_op["outcome"], "accepted");
    assert_eq!(exec_op["execution"]["status"], "executed");
    assert_eq!(exec_op["execution"]["mutated"], true);
    assert_eq!(live_bridge.clicks_for("tab_live_1"), 1);

    let rev = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_revoke_op",
        json!({
            "op": "browser_share_revoke",
            "sessionId": bshare_op_id,
            "reason": "done",
        }),
    )
    .await;
    assert_eq!(rev["outcome"], "accepted");

    let after_rev = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_bshare_exec_after_rev",
        json!({
            "op": "browser_share_execute",
            "sessionId": bshare_op_id,
            "tabId": "tab_live_1",
            "targetUrl": format!("{origin}/index.html"),
            "action": "read_text",
        }),
    )
    .await;
    assert_eq!(after_rev["outcome"], "accepted");
    assert_eq!(after_rev["execution"]["status"], "denied");
    assert_eq!(after_rev["execution"]["code"], "session_revoked");
    assert_eq!(live_bridge.clicks_for("tab_live_1"), 1);

    daemon.browser_shares.detach_tab_adapter();

    // 8. Schedule a second wake, shut down daemon cleanly, reopen, and verify restart persistence & execution!
    let future_ms = chrono::Utc::now().timestamp_millis() + 60_000;
    let wake2_res = send_encrypted_cmd(
        &mut client_conn,
        &client_id,
        &daemon_id,
        "cmd_wake_restart_persist",
        json!({
            "op": "wake_schedule",
            "thread": thread_id,
            "title": "重启后持久恢复唤醒",
            "kind": "at",
            "runAtMs": future_ms,
            "permissionMode": "auto_edit",
        }),
    )
    .await;
    assert_eq!(wake2_res["outcome"], "accepted");
    let wake2_id = wake2_res["job"]["id"].as_str().unwrap().to_owned();

    drop(client_conn);
    daemon.shutdown().await;

    let daemon2 = start_daemon(paths, make_opts()).await.unwrap();
    // Wait briefly for daemon2 to rehydrate persisted thread keys & grants.
    let mut client2 = connect_in_process_device(
        daemon2.broker.as_ref().unwrap(),
        &bundle.account,
        &client_id,
    )
    .await;
    let listed = send_encrypted_cmd(
        &mut client2,
        &client_id,
        &daemon_id,
        "cmd_wake_list_after_restart",
        json!({ "op": "wake_list", "thread": thread_id }),
    )
    .await;
    assert_eq!(listed["outcome"], "accepted");
    let jobs_arr = listed["jobs"].as_array().unwrap();
    assert!(jobs_arr.iter().any(|j| j["id"] == wake2_id && j["state"] == "scheduled"));

    let tick_restarted = daemon2.tick_automation(future_ms);
    assert_eq!(tick_restarted.wakes_claimed, 1);
    assert_eq!(tick_restarted.wakes_succeeded, 1);

    drop(client2);
    daemon2.shutdown().await;
}
