use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use bosun_client_core::{
    ApprovalDecision, ApprovalStatus, ClientAction, ClientEngine, ConnectionState,
    CreateThreadRequest, EngineError, PASTE_TEXT_LIMIT, PasteClassification, PlanDecision,
    PlanReviewStatus, SANDBOX_CSP, SecretRequestStatus, SubtaskStatus, ThemeMode,
    TimelineItemView, UsageChartStyle, classify_paste, format_compact_number, format_usd,
    visible_runtimes,
};
use bosun_protocol::{PermissionMode, RuntimeId, WorkspaceMode};
use zeroize::Zeroizing;

#[tokio::test]
async fn demo_engine_full_interactive_flow() {
    let engine = ClientEngine::new_demo();
    let initial = engine.state();
    assert_eq!(initial.connection_state, ConnectionState::Demo);
    assert_eq!(initial.selected_thread_id.as_deref(), Some("thr_gpui_migration"));
    assert!(initial.usage.quotas.iter().any(|q| q.low_remaining_warning));

    // 1. Runtime visibility iron rule: installed && enabled && logged_in && healthy
    let mac = initial
        .machines
        .iter()
        .find(|m| m.id == "dev_demo_macbook_0000000001")
        .unwrap();
    let mac_visible: Vec<RuntimeId> = visible_runtimes(mac).into_iter().map(|r| r.id).collect();
    assert_eq!(mac_visible, vec![RuntimeId::Claude, RuntimeId::Codex]); // Agy is logged_in=false -> hidden!

    let linux = initial
        .machines
        .iter()
        .find(|m| m.id == "dev_demo_linux_000000000002")
        .unwrap();
    let linux_visible: Vec<RuntimeId> = visible_runtimes(linux).into_iter().map(|r| r.id).collect();
    assert_eq!(linux_visible, vec![RuntimeId::Claude]); // Codex is enabled=false -> hidden!

    // Toggling SetRuntimeEnabled hides Codex on MacBook Pro and prevents CreateThread with it
    engine
        .set_runtime_enabled("dev_demo_macbook_0000000001", RuntimeId::Codex, false)
        .await
        .unwrap();
    let after_toggle = engine.state();
    let visible_after = after_toggle.visible_runtimes_for_machine("dev_demo_macbook_0000000001");
    assert_eq!(visible_after.len(), 1);
    assert_eq!(visible_after[0].id, RuntimeId::Claude);

    // Attempting to create thread on logged-out Agy or disabled Codex fails with RuntimeUnavailable
    let err = engine
        .create_thread(CreateThreadRequest {
            machine_id: "dev_demo_macbook_0000000001".into(),
            project_id: Some("prj_bosun".into()),
            workspace_mode: WorkspaceMode::Worktree,
            base: None,
            worktree: None,
            runtime: RuntimeId::Agy,
            model: None,
            permission_mode: PermissionMode::AutoEdit,
            title: Some("Should fail".into()),
            initial_prompt: None,
            effort: None,
            role: None,
            home: None,
            successor: None,
            brief: None,
            ticket: None,
            tickets: vec![],
        })
        .await
        .unwrap_err();
    assert!(matches!(err, EngineError::RuntimeUnavailable(RuntimeId::Agy, _)));

    // Re-enable Codex
    engine
        .set_runtime_enabled("dev_demo_macbook_0000000001", RuntimeId::Codex, true)
        .await
        .unwrap();

    // 2. Single approval decision + batch approval signing (distinct signatures per request!)
    let mut rx = engine.subscribe();
    let batch_ids = engine
        .decide_approvals_batch(
            "thr_gpui_migration",
            vec![
                ("apr_cargo_test".into(), ApprovalDecision::AllowOnce),
                ("apr_clippy_check".into(), ApprovalDecision::AllowForSession),
            ],
        )
        .await
        .unwrap();
    assert_eq!(batch_ids.len(), 2);
    assert_ne!(batch_ids[0], batch_ids[1], "Each approval MUST have its own signed decision");

    let active = engine.state().active_thread.unwrap();
    let mut approved_once = false;
    let mut approved_session = false;
    for item in &active.timeline {
        if let TimelineItemView::ApprovalRequest {
            request_id,
            status,
            decision_id,
            ..
        } = item
        {
            if request_id == "apr_cargo_test" {
                assert_eq!(*status, ApprovalStatus::ApprovedOnce);
                assert_eq!(decision_id.as_deref(), Some(batch_ids[0].as_str()));
                approved_once = true;
            } else if request_id == "apr_clippy_check" {
                assert_eq!(*status, ApprovalStatus::ApprovedSession);
                assert_eq!(decision_id.as_deref(), Some(batch_ids[1].as_str()));
                approved_session = true;
            }
        }
    }
    assert!(approved_once && approved_session);

    // 3. Answer question & decide plan
    engine
        .answer_question(
            "thr_gpui_migration",
            "q_artifact_viewer",
            vec!["system_browser".into()],
            Some("Always open in default macOS browser".into()),
        )
        .await
        .unwrap();
    engine
        .decide_plan(
            "thr_gpui_migration",
            "plan_gpui_shell",
            PlanDecision::Approve,
            Some("Ship Track 3!".into()),
        )
        .await
        .unwrap();
    let active = engine.state().active_thread.unwrap();
    assert!(active.timeline.iter().any(|it| matches!(
        it,
        TimelineItemView::PlanReview {
            request_id,
            status: PlanReviewStatus::Approved,
            ..
        } if request_id == "plan_gpui_shell"
    )));

    // 4. Submit secret: zeroized immediately, NEVER leaked into AppState JSON!
    let sentinel_secret = "bosun_top_secret_token_do_not_persist_998877";
    engine
        .submit_secret(
            "thr_gpui_migration",
            "sec_relay_token",
            Zeroizing::new(sentinel_secret.to_owned()),
        )
        .await
        .unwrap();
    let post_secret_state = engine.state();
    let state_json = serde_json::to_string(&post_secret_state).unwrap();
    assert!(
        !state_json.contains(sentinel_secret),
        "Secret plaintext MUST NEVER appear in AppState"
    );
    assert!(post_secret_state
        .active_thread
        .as_ref()
        .unwrap()
        .timeline
        .iter()
        .any(|it| matches!(
            it,
            TimelineItemView::SecretRequest {
                request_id,
                status: SecretRequestStatus::Submitted,
                ..
            } if request_id == "sec_relay_token"
        )));

    // 5. Open artifact spins up REAL loopback ArtifactHost HTTP server
    let artifact_session = engine
        .open_artifact("thr_gpui_migration", "art_perf_report", false)
        .await
        .unwrap();
    assert!(artifact_session.shell_url.starts_with("http://127.0.0.1:"));
    let authority = artifact_session.origin.strip_prefix("http://").unwrap();
    let content_path = artifact_session
        .content_url
        .strip_prefix(&artifact_session.origin)
        .unwrap();
    let mut tcp = TcpStream::connect(authority).unwrap();
    tcp.write_all(
        format!("GET {content_path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n")
            .as_bytes(),
    )
    .unwrap();
    let mut resp = String::new();
    tcp.read_to_string(&mut resp).unwrap();
    assert!(resp.starts_with("HTTP/1.1 200 OK"));
    assert!(resp.contains(SANDBOX_CSP));
    assert!(resp.contains("Bosun GPUI Desktop Core"));

    // 6. Send message & observe streamed assistant updates via broadcast channel
    engine
        .send_message("thr_gpui_migration", "Run final verification checks", vec![])
        .await
        .unwrap();

    let mut saw_streaming = false;
    let mut saw_completed_reply = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(snap)) = tokio::time::timeout(Duration::from_millis(250), rx.recv()).await
            && let Some(active) = snap.active_thread
            && active.summary.id == "thr_gpui_migration"
        {
            if active.streaming_text.as_deref().is_some_and(|t| !t.is_empty()) {
                saw_streaming = true;
            }
            if !active.is_running
                && active.timeline.iter().any(|it| {
                    matches!(
                        it,
                        TimelineItemView::AssistantMessage { markdown, streaming: false, .. }
                        if markdown.contains("Run final verification checks")
                    )
                })
            {
                saw_completed_reply = true;
                break;
            }
        }
    }
    assert!(saw_streaming, "Should receive live streaming deltas");
    assert!(saw_completed_reply, "Should receive finalized assistant message");

    // 7. Create a new thread, queue/remove/steer/interrupt, reply & cancel subtasks
    let new_tid = engine
        .create_thread(CreateThreadRequest {
            machine_id: "dev_demo_macbook_0000000001".into(),
            project_id: Some("prj_bosun".into()),
            workspace_mode: WorkspaceMode::Worktree,
            base: None,
            worktree: None,
            runtime: RuntimeId::Codex,
            model: Some("gpt-5.3-codex".into()),
            permission_mode: PermissionMode::AutoEdit,
            title: Some("Track 3 Smoke Thread".into()),
            initial_prompt: None,
            effort: None,
            role: None,
            home: None,
            successor: None,
            brief: None,
            ticket: None,
            tickets: vec![],
        })
        .await
        .unwrap();
    assert_eq!(engine.state().selected_thread_id.as_deref(), Some(new_tid.as_str()));

    engine.queue_message(&new_tid, "Queued follow-up", vec![]).await.unwrap();
    let qid = engine.state().active_thread.unwrap().queued_messages[0].id.clone();
    engine
        .dispatch(ClientAction::EditQueued {
            thread_id: new_tid.clone(),
            queued_id: qid.clone(),
            text: "Edited follow-up".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        engine.state().active_thread.unwrap().queued_messages[0].text,
        "Edited follow-up"
    );
    engine.remove_queued(&new_tid, &qid).await.unwrap();
    assert!(engine.state().active_thread.unwrap().queued_messages.is_empty());

    engine.steer_message(&new_tid, "Focus on GPUI layout").await.unwrap();
    engine.interrupt_run(&new_tid).await.unwrap();

    engine
        .reply_subtask("thr_mobile_pwa", "sub_css_audit", "Use 15% threshold")
        .await
        .unwrap();
    engine
        .cancel_subtask("thr_gpui_migration", "sub_vectors")
        .await
        .unwrap();
    assert!(engine
        .state()
        .subtasks
        .iter()
        .any(|s| s.id == "sub_vectors" && s.status == SubtaskStatus::Cancelled));

    // 8. Global search respects archived flag
    let active_hits = engine.search_global("SQLCipher", false).await.unwrap();
    assert!(!active_hits.is_empty());
    assert!(engine
        .search_global("nsh_retired_marker", false)
        .await
        .unwrap()
        .is_empty());
    assert!(!engine
        .search_global("nsh_retired_marker", true)
        .await
        .unwrap()
        .is_empty());

    // 9. Theme, chart style, onboarding, formatting, and 400KB paste helpers
    engine.dispatch(ClientAction::SetThemeMode(ThemeMode::Dark)).await.unwrap();
    engine
        .dispatch(ClientAction::SetUsageChartStyle(UsageChartStyle::CumulativeMatrix))
        .await
        .unwrap();
    assert_eq!(engine.state().theme_mode, ThemeMode::Dark);
    assert_eq!(
        engine.state().usage_chart_style,
        UsageChartStyle::CumulativeMatrix
    );
    assert_eq!(format_compact_number(72_513.0), "72.5k");
    assert_eq!(format_usd(946.42), "US$946.42");

    let huge_paste = "z".repeat(PASTE_TEXT_LIMIT + 10);
    assert!(matches!(
        classify_paste(&huge_paste),
        PasteClassification::Attachment { ref mime_type, .. } if mime_type == "text/plain"
    ));
}

#[tokio::test]
async fn project_context_is_saved_on_the_version_it_was_based_on() {
    let engine = ClientEngine::new_demo();
    let machine_id = engine.state().machines[0].id.clone();
    let chat = engine
        .create_thread(CreateThreadRequest {
            machine_id,
            project_id: None,
            workspace_mode: WorkspaceMode::Scratch,
            base: None,
            worktree: None,
            runtime: RuntimeId::Claude,
            model: None,
            permission_mode: PermissionMode::AutoEdit,
            title: Some("接口性能".into()),
            initial_prompt: Some(String::new()),
            effort: None,
            role: Some("project".into()),
            home: None,
            successor: None,
            brief: None,
            ticket: None,
            tickets: vec![],
        })
        .await
        .unwrap();
    let save = |rev: u64, goal: &str| {
        engine.dispatch(ClientAction::SetProjectContext {
            thread_id: chat.clone(),
            context: serde_json::json!({ "rev": rev, "goal": goal, "rules": "", "decisions": [] }),
        })
    };
    save(0, "降到 200 毫秒").await.unwrap();
    let stale = save(0, "旧的修改").await.unwrap_err();
    assert!(matches!(stale, EngineError::CommandRejected(ref r) if r == "conflict"));

    let summary = engine.all_thread_details()[&chat].summary.clone();
    let wire = serde_json::to_value(&summary).unwrap();
    assert_eq!(wire["role"], "project");
    assert_eq!(wire["title"], "接口性能");
    assert_eq!(wire["projectContext"]["rev"], 1);
    assert_eq!(wire["projectContext"]["goal"], "降到 200 毫秒");
}
