//! Realistic scripted Bosun demo world for `ClientEngine::new_demo()`.

use std::collections::HashMap;

use bosun_protocol::{ArtifactKind, PermissionMode, RuntimeId, WorkStatus, WorkspaceMode};

use crate::editor::EditorId;
use crate::state::{
    AppState, ApprovalStatus, AttentionItem, AttentionKind, AuthState, ConnectionState,
    MachineView, ModelOptionView, NoticeTone, PlanReviewStatus, ProjectView, QuestionOption,
    QueuedMessageView, QuotaBarView, RuntimeStatusView, SecretRequestStatus, SettingsView,
    SubtaskStatus, SubtaskView, ThemeMode, ThreadBadge, ThreadDetailView, ThreadProjectView,
    ThreadSummaryView, TimelineItemView, UsageChartStyle, UsageDayPoint, UsageRuntimeBreakdown, UsageSnapshotView,
    WaitingKind,
};

pub(crate) struct DemoWorld {
    pub state: AppState,
    pub thread_details: HashMap<String, ThreadDetailView>,
    pub artifact_blobs: HashMap<String, (String, Vec<u8>)>,
}

const DEMO_BASE_TS: i64 = 1_765_000_000_000;

pub(crate) fn build_demo_world() -> DemoWorld {
    let machines = vec![
        MachineView {
            id: "dev_demo_macbook_0000000001".into(),
            name: "MacBook Pro (M4 Max)".into(),
            platform: "macos-arm64".into(),
            online: true,
            presence_unknown: false,
            is_local: true,
            active_runs: 1,
            supports_project_chat: true,
            supports_project_context: true,
            supports_project_folders: false,
            supports_project_clone: false,
            supports_thread_brief: false,
            supports_pause_actions: false,
            supports_project_tickets: false,
            supports_checkout_details: false,
            supports_workspace_changes: false,
            supports_thread_move: false,
            discovered: None,
            permission_cap: Some(PermissionMode::AutoEdit),
            usage: None,
            usage_key: None,
            workspace_cleanup: None,
            reported: None,
            last_seen_ms: DEMO_BASE_TS,
            runtimes: vec![
                RuntimeStatusView {
                    id: RuntimeId::Claude,
                    display_name: "Claude Code".into(),
                    installed: true,
                    enabled: true,
                    logged_in: true,
                    healthy: true,
                    version: Some("2.1.14".into()),
                    status_detail: Some("Connected via Anthropic OAuth".into()),
                    default_model: Some("claude-sonnet-4-6".into()),
                    permission_cap: Some(PermissionMode::AutoEdit),
                    remaining_fraction: Some(0.11),
                    limited: false,
                    observed_at_ms: Some(DEMO_BASE_TS),
                    limits: vec![],
                    quota_groups: vec![],
                    native_usage: vec![],
                    quota_error: None,
                    reported_usage: None,
                    login_probe_failed: false,
                    api_key_auth: false,
                    reported: None,
                    models: vec![
                        ModelOptionView {
                            no_efforts: false,
                            id: "claude-sonnet-4-6".into(),
                            label: "Claude Sonnet 4.6".into(),
                            description: Some("200k 上下文 · 均衡代码修改与工具编排".into()),
                            context_window: Some(200_000),
                            supports_effort: true,
                            efforts: vec!["low".into(), "medium".into(), "high".into()],
                            default_effort: Some("medium".into()),
                            fast_output: true,
                            is_default: true,
                        },
                        ModelOptionView {
                            no_efforts: false,
                            id: "claude-opus-4-6".into(),
                            label: "Claude Opus 4.6".into(),
                            description: Some("200k 上下文 · 复杂架构设计与深度推理".into()),
                            context_window: Some(200_000),
                            supports_effort: true,
                            efforts: vec!["medium".into(), "high".into(), "max".into()],
                            default_effort: Some("high".into()),
                            fast_output: false,
                            is_default: false,
                        },
                    ],
                },
                RuntimeStatusView {
                    id: RuntimeId::Codex,
                    display_name: "Codex".into(),
                    installed: true,
                    enabled: true,
                    logged_in: true,
                    healthy: true,
                    version: Some("0.38.0".into()),
                    status_detail: Some("ChatGPT Pro workspace active".into()),
                    default_model: Some("gpt-5.3-codex".into()),
                    permission_cap: Some(PermissionMode::AutoEdit),
                    remaining_fraction: Some(0.64),
                    limited: false,
                    observed_at_ms: Some(DEMO_BASE_TS),
                    limits: vec![],
                    quota_groups: vec![],
                    native_usage: vec![],
                    quota_error: None,
                    reported_usage: None,
                    login_probe_failed: false,
                    api_key_auth: false,
                    reported: None,
                    models: vec![
                        ModelOptionView {
                            no_efforts: false,
                            id: "gpt-5.3-codex".into(),
                            label: "GPT-5.3 Codex".into(),
                            description: Some("272k 上下文 · 代码生成与终端排障".into()),
                            context_window: Some(272_000),
                            supports_effort: true,
                            efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
                            default_effort: Some("medium".into()),
                            fast_output: false,
                            is_default: true,
                        },
                        ModelOptionView {
                            no_efforts: false,
                            id: "gpt-5.4".into(),
                            label: "GPT-5.4".into(),
                            description: Some("400k 上下文 · 长上下文架构分析".into()),
                            context_window: Some(400_000),
                            supports_effort: true,
                            efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
                            default_effort: Some("high".into()),
                            fast_output: true,
                            is_default: false,
                        },
                    ],
                },
                // Installed & enabled, but logged_in = false -> MUST NOT appear in visible_runtimes!
                RuntimeStatusView {
                    id: RuntimeId::Agy,
                    display_name: "Antigravity".into(),
                    installed: true,
                    enabled: true,
                    logged_in: false,
                    healthy: true,
                    version: Some("1.4.2".into()),
                    status_detail: Some("Sign in required".into()),
                    default_model: Some("gemini-2.5-pro".into()),
                    permission_cap: Some(PermissionMode::AutoEdit),
                    remaining_fraction: None,
                    limited: false,
                    observed_at_ms: None,
                    limits: vec![],
                    quota_groups: vec![],
                    native_usage: vec![],
                    quota_error: None,
                    reported_usage: None,
                    login_probe_failed: false,
                    api_key_auth: false,
                    reported: None,
                    models: vec![ModelOptionView {
                        no_efforts: false,
                        id: "gemini-2.5-pro".into(),
                        label: "Gemini 2.5 Pro".into(),
                        description: Some("1M 上下文".into()),
                        context_window: Some(1_000_000),
                        supports_effort: true,
                        efforts: vec!["low".into(), "medium".into(), "high".into()],
                        default_effort: Some("medium".into()),
                        fast_output: false,
                        is_default: true,
                    }],
                },
            ],
        },
        MachineView {
            id: "dev_demo_linux_000000000002".into(),
            name: "linux-gpu-box".into(),
            platform: "linux-x86_64".into(),
            online: true,
            presence_unknown: false,
            is_local: false,
            active_runs: 0,
            supports_project_chat: true,
            supports_project_context: true,
            supports_project_folders: false,
            supports_project_clone: false,
            supports_thread_brief: false,
            supports_pause_actions: false,
            supports_project_tickets: false,
            supports_checkout_details: false,
            supports_workspace_changes: false,
            supports_thread_move: false,
            discovered: None,
            permission_cap: Some(PermissionMode::AutoEdit),
            usage: None,
            usage_key: None,
            workspace_cleanup: None,
            reported: None,
            last_seen_ms: DEMO_BASE_TS - 12_000,
            runtimes: vec![
                RuntimeStatusView {
                    id: RuntimeId::Claude,
                    display_name: "Claude Code".into(),
                    installed: true,
                    enabled: true,
                    logged_in: true,
                    healthy: true,
                    version: Some("2.1.14".into()),
                    status_detail: Some("Ready".into()),
                    default_model: Some("claude-sonnet-4-6".into()),
                    permission_cap: Some(PermissionMode::AutoEdit),
                    remaining_fraction: Some(0.81),
                    limited: false,
                    observed_at_ms: Some(DEMO_BASE_TS - 12_000),
                    limits: vec![],
                    quota_groups: vec![],
                    native_usage: vec![],
                    quota_error: None,
                    reported_usage: None,
                    login_probe_failed: false,
                    api_key_auth: false,
                    reported: None,
                    models: vec![ModelOptionView {
                        no_efforts: false,
                        id: "claude-sonnet-4-6".into(),
                        label: "Claude Sonnet 4.6".into(),
                        description: Some("200k 上下文 · 常规开发与验证".into()),
                        context_window: Some(200_000),
                        supports_effort: true,
                        efforts: vec!["low".into(), "medium".into(), "high".into()],
                        default_effort: Some("medium".into()),
                        fast_output: false,
                        is_default: true,
                    }],
                },
                // Disabled runtime -> MUST NOT appear in visible_runtimes!
                RuntimeStatusView {
                    id: RuntimeId::Codex,
                    display_name: "Codex".into(),
                    installed: true,
                    enabled: false,
                    logged_in: true,
                    healthy: true,
                    version: Some("0.38.0".into()),
                    status_detail: Some("Disabled in machine settings".into()),
                    default_model: Some("gpt-5.3-codex".into()),
                    permission_cap: Some(PermissionMode::AutoEdit),
                    remaining_fraction: None,
                    limited: false,
                    observed_at_ms: None,
                    limits: vec![],
                    quota_groups: vec![],
                    native_usage: vec![],
                    quota_error: None,
                    reported_usage: None,
                    login_probe_failed: false,
                    api_key_auth: false,
                    reported: None,
                    models: vec![],
                },
            ],
        },
    ];

    let projects = vec![
        ProjectView {
            id: "prj_bosun".into(),
            machine_id: "dev_demo_macbook_0000000001".into(),
            name: "bosun".into(),
            path: "/Users/demo/dev/bosun".into(),
            remote: None,
            branch: Some("feat/gpui-desktop".into()),
            is_git: true,
            thread_count: 3,
        },
        ProjectView {
            id: "prj_web_pwa".into(),
            machine_id: "dev_demo_macbook_0000000001".into(),
            name: "bosun-web-pwa".into(),
            path: "/Users/demo/dev/bosun/apps/web".into(),
            remote: None,
            branch: Some("feat/mobile-pwa".into()),
            is_git: true,
            thread_count: 1,
        },
        ProjectView {
            id: "prj_relay_infra".into(),
            machine_id: "dev_demo_linux_000000000002".into(),
            name: "relay-infra".into(),
            path: "/srv/bosun/relay-infra".into(),
            remote: None,
            branch: Some("main".into()),
            is_git: true,
            thread_count: 1,
        },
    ];

    let thr1_summary = ThreadSummaryView {
        id: "thr_gpui_migration".into(),
        title: "Build Rust Desktop Core & GPUI Client Engine".into(),
        machine_id: "dev_demo_macbook_0000000001".into(),
        machine_name: "MacBook Pro (M4 Max)".into(),
        project_id: Some("prj_bosun".into()),
        project_name: Some("bosun".into()),
        runtime: RuntimeId::Claude,
        runtime_epoch: 0,
        model: "claude-sonnet-4-6".into(),
        effort: Some("medium".into()),
        fast: false,
        permission_mode: PermissionMode::AutoEdit,
        workspace_mode: WorkspaceMode::Worktree,
        branch: Some("feat/gpui-desktop".into()),
        work_status: WorkStatus::Review,
        badge: ThreadBadge::Waiting(WaitingKind::Approval),
        unread_count: 2,
        pending_attention_count: 5,
        pinned: true,
        archived: false,
        preview: "Awaiting approval for cargo test and benchmark report ready".into(),
        updated_at_ms: DEMO_BASE_TS,
        project: ThreadProjectView::default(),
    };

    let thr1_detail = ThreadDetailView {
        summary: thr1_summary.clone(),
        timeline: vec![
            TimelineItemView::UserMessage {
                id: "itm_u1".into(),
                text: "Port the native crypto, SQLCipher store, and loopback artifact host into `bosun-client-core` with zero `nsh-core` dependencies.".into(),
                attachments: vec!["gpui-and-web-migration.md".into()],
                files: vec![],
                steer: false,
                via: None,
                answers: None,
                ts_ms: DEMO_BASE_TS - 240_000,
            },
            TimelineItemView::Reasoning {
                id: "itm_r1".into(),
                summary: "Checked golden vectors and SQLCipher schema v1..v7".into(),
                text: "Verified strict RFC 8032 Ed25519 canonical point checks, JCS float formatting, and trigram + short-gram FTS5 tables.".into(),
                duration_ms: Some(1_840),
                streaming: false,
                ts_ms: DEMO_BASE_TS - 230_000,
            },
            TimelineItemView::ToolCall {
                id: "itm_t1".into(),
                tool: "bash".into(),
                title: "Verify crypto golden vectors".into(),
                command: Some("cargo test -p bosun-crypto --test vectors".into()),
                output: Some("running 6 tests\ntest crypto_vectors_match_byte_for_byte ... ok\ntest result: ok. 6 passed; 0 failed".into()),
                status: "completed".into(),
                duration_ms: Some(2_310),
                record: None,
                ts_ms: DEMO_BASE_TS - 210_000,
            },
            TimelineItemView::FileEdit {
                id: "itm_f1".into(),
                path: "apps/desktop/crates/bosun-client-core/src/artifact_host/mod.rs".into(),
                change_kind: Some("update".into()),
                summary: "Added validated system-browser launcher for loopback artifacts".into(),
                diff: "@@ -182,6 +182,12 @@\n+pub fn open_in_system_browser(url: &str) -> Result<(), ArtifactHostError> {\n+    let validated = validate_browser_url(url)?;\n+    launch_os_browser(validated.as_str())\n+}\n".into(),
                additions: 48,
                deletions: 6,
                moved_to: None,
                truncated: false,
                status: None,
                ts_ms: DEMO_BASE_TS - 180_000,
            },
            TimelineItemView::AssistantMessage {
                id: "itm_a1".into(),
                markdown: "Completed `bosun-crypto`, `bosun-protocol`, and the SQLCipher + loopback `ArtifactHost` foundation. I also generated an interactive migration benchmark artifact below and queued two commands for approval.".into(),
                streaming: false,
                interrupted: false,
                model: Some("claude-sonnet-4-6".into()),
                ts_ms: DEMO_BASE_TS - 160_000,
            },
            TimelineItemView::ArtifactCard {
                id: "itm_art1".into(),
                artifact_id: "art_perf_report".into(),
                title: "GPUI Core Migration Benchmark Report".into(),
                artifact_kind: ArtifactKind::Html,
                entry: Some("index.html".into()),
                files: None,
                byte_len: DEMO_ARTIFACT_HTML.len() as u64,
                preview_url: None,
                version: 1,
                deleted: false,
                replies: false,
                website: None,
                ts_ms: DEMO_BASE_TS - 140_000,
            },
            TimelineItemView::ApprovalRequest {
                id: "itm_apr1".into(),
                request_id: "apr_cargo_test".into(),
                bind: Some("bind_demo_apr1".into()),
                profile: None,
                once_only: false,
                scopes: vec!["session".to_owned()],
                can_stop_turn: false,
                decline_note: None,
                tool: "bash".into(),
                title: "Run workspace test suite".into(),
                approval_type: Some("command".into()),
                command: Some("cargo test --manifest-path apps/desktop/Cargo.toml".into()),
                command_complete: true,
                action: None,
                cwd: None,
                hosts: vec![],
                grants: None,
                reason: Some("Verify crypto vectors, SQLCipher FTS, and relay handshake".into()),
                effects: None,
                diff: None,
                changes: vec![],
                status: ApprovalStatus::Pending,
                decision_id: None,
                resolution: None,
                ts_ms: DEMO_BASE_TS - 120_000,
            },
            TimelineItemView::ApprovalRequest {
                id: "itm_apr2".into(),
                request_id: "apr_clippy_check".into(),
                bind: Some("bind_demo_apr2".into()),
                profile: None,
                once_only: false,
                scopes: vec!["session".to_owned()],
                can_stop_turn: false,
                decline_note: None,
                tool: "bash".into(),
                title: "Run clippy lints across desktop crates".into(),
                approval_type: Some("command".into()),
                command: Some("cargo clippy --manifest-path apps/desktop/Cargo.toml --all-targets".into()),
                command_complete: true,
                action: None,
                cwd: None,
                hosts: vec![],
                grants: None,
                reason: Some("Confirm zero compiler or clippy warnings before handoff".into()),
                effects: None,
                diff: None,
                changes: vec![],
                status: ApprovalStatus::Pending,
                decision_id: None,
                resolution: None,
                ts_ms: DEMO_BASE_TS - 110_000,
            },
            TimelineItemView::QuestionCard {
                id: "itm_q1".into(),
                request_id: "q_artifact_viewer".into(),
                bind: None,
                questions: vec![],
                skipped: false,
                follow_up: false,
                linked: false,
                resolved_at: None,
                prompt: "How should GPUI Desktop open HTML/site artifacts when clicked?".into(),
                multi_select: false,
                options: vec![
                    QuestionOption {
                        id: "system_browser".into(),
                        label: "System Browser (127.0.0.1 loopback)".into(),
                        description: Some("Recommended: zero embedded WebView overhead, full sandbox CSP".into()),
                    },
                    QuestionOption {
                        id: "copy_url".into(),
                        label: "Copy loopback URL only".into(),
                        description: Some("Start loopback host and place URL on clipboard".into()),
                    },
                ],
                selected: vec![],
                freeform_answer: None,
                answers: Default::default(),
                answered: false,
                ts_ms: DEMO_BASE_TS - 95_000,
            },
            TimelineItemView::PlanReview {
                id: "itm_plan1".into(),
                request_id: "plan_gpui_shell".into(),
                bind: Some("bind_demo_plan1".into()),
                plan_hash: Some("hash_demo_plan1".into()),
                title: "Artifact 回环预览与沙箱加固计划".into(),
                markdown: "### 执行步骤\n1. 在本机回环启动令牌鉴权的 Artifact 预览服务，拒绝非本机访问。\n2. 为静态 HTML 与站点归档配置严格 CSP 沙箱策略与 `nosniff` 响应头。\n3. 点击 Artifact 卡片时直接调用系统浏览器打开隔离预览页。".into(),
                steps: vec![
                    "在本机回环启动令牌鉴权的 Artifact 预览服务，拒绝非本机访问".into(),
                    "为静态 HTML 与站点归档配置严格 CSP 沙箱策略与 nosniff 响应头".into(),
                    "点击 Artifact 卡片时直接调用系统浏览器打开隔离预览页".into(),
                ],
                allowed_modes: vec![
                    PermissionMode::ReadOnly,
                    PermissionMode::ApprovalRequired,
                    PermissionMode::AutoEdit,
                ],
                decisions: vec![crate::state::PlanDecisionForkView {
                    id: "artifact_preview".into(),
                    question: "桌面端 Artifact 预览方式".into(),
                    options: vec!["系统浏览器打开（推荐）".into(), "仅复制本地回环链接".into()],
                    recommended: Some("系统浏览器打开（推荐）".into()),
                    chosen: None,
                }],
                chosen_mode: None,
                continuous_auto_run: false,
                status: PlanReviewStatus::Pending,
                feedback: None,
                ts_ms: DEMO_BASE_TS - 80_000,
            },
            TimelineItemView::SecretRequest {
                id: "itm_sec1".into(),
                request_id: "sec_relay_token".into(),
                env_name: "BOSUN_STAGING_RELAY_TOKEN".into(),
                description: "Staging relay token for end-to-end encrypted WebSocket smoke test (sealed directly to target machine; never stored locally).".into(),
                status: SecretRequestStatus::Pending,
                url: None,
                consumer_host: Some("relay.staging.bosun.dev".into()),
                login_runtime: None,
                ttl_secs: Some(7_200),
                delivered_mode: None,
                expires_at: None,
                delete_at: None,
                cancel_reason: None,
                ts_ms: DEMO_BASE_TS - 60_000,
            },
            TimelineItemView::SubtaskCard {
                id: "itm_sub1".into(),
                subtask_id: "sub_vectors".into(),
                title: "Cross-check identity revocation cutoff vectors".into(),
                status: SubtaskStatus::Running,
                summary: "Validating 18 invalid deviceList vectors from packages/identity/vectors.json".into(),
                ts_ms: DEMO_BASE_TS - 40_000,
            },
            TimelineItemView::SubagentCard {
                id: "itm_sa1".into(),
                agent_name: "crypto-auditor".into(),
                role: "Protocol Verifier".into(),
                status: "completed".into(),
                summary: "Confirmed zero small-order Ed25519 malleability paths and strict JCS float parity.".into(),
                ts_ms: DEMO_BASE_TS - 25_000,
            },
        ],
        streaming_text: None,
        streaming_reasoning: None,
        is_running: false,
        is_starting: false,
        queued_messages: vec![QueuedMessageView {
            id: "qmsg_1".into(),
            text: "After tests pass, print the public Rust API table for Track 3.".into(),
            attachment_count: 0,
            queued_at_ms: DEMO_BASE_TS - 10_000,
            answers: None,
        }],
        context_used_tokens: 72_513,
        context_limit_tokens: 200_000,
        run_usage: vec![],
        changed_files: vec![
            "apps/desktop/Cargo.toml".into(),
            "apps/desktop/crates/bosun-crypto/src/primitives.rs".into(),
            "apps/desktop/crates/bosun-protocol/src/identity.rs".into(),
            "apps/desktop/crates/bosun-client-core/src/engine.rs".into(),
        ],
        item_runtimes: Default::default(),
        item_runs: Default::default(),
        turns: Default::default(),
        run_runtimes: Default::default(),
        attachment_refs: Default::default(),
        attachments_ready: 0,
    };

    let thr2_summary = ThreadSummaryView {
        id: "thr_mobile_pwa".into(),
        title: "Mobile Web PWA Touch Composer & IndexedDB Sync".into(),
        machine_id: "dev_demo_macbook_0000000001".into(),
        machine_name: "MacBook Pro (M4 Max)".into(),
        project_id: Some("prj_web_pwa".into()),
        project_name: Some("bosun-web-pwa".into()),
        runtime: RuntimeId::Codex,
        runtime_epoch: 0,
        model: "gpt-5.3-codex".into(),
        effort: Some("medium".into()),
        fast: false,
        permission_mode: PermissionMode::AutoEdit,
        workspace_mode: WorkspaceMode::Worktree,
        branch: Some("feat/mobile-pwa".into()),
        work_status: WorkStatus::InProgress,
        badge: ThreadBadge::Running,
        unread_count: 0,
        pending_attention_count: 0,
        pinned: false,
        archived: false,
        preview: "Streaming virtualized timeline layout for 390px iOS Safari viewport...".into(),
        updated_at_ms: DEMO_BASE_TS - 5_000,
        project: ThreadProjectView::default(),
    };

    let thr2_detail = ThreadDetailView {
        summary: thr2_summary.clone(),
        timeline: vec![
            TimelineItemView::UserMessage {
                id: "itm_m_u1".into(),
                text: "Ensure the PWA composer handles 400KB paste promotion and safe-area bottom insets on iOS.".into(),
                attachments: vec![],
                files: vec![],
                steer: false,
                via: None,
                answers: None,
                ts_ms: DEMO_BASE_TS - 90_000,
            },
            TimelineItemView::AssistantMessage {
                id: "itm_m_a1".into(),
                markdown: "Updating the mobile composer hook to check `PASTE_TEXT_LIMIT` and render pending `.txt` attachment pills cleanly above the safe-area bar.".into(),
                streaming: true,
                interrupted: false,
                model: Some("gpt-5.3-codex".into()),
                ts_ms: DEMO_BASE_TS - 5_000,
            },
        ],
        streaming_text: Some("Wiring WebCrypto IndexedDB persistence for offline mobile catch-up...".into()),
        streaming_reasoning: Some("Checking Safari private-browsing quota limits".into()),
        is_running: true,
        is_starting: false,
        queued_messages: vec![],
        context_used_tokens: 41_200,
        context_limit_tokens: 272_000,
        run_usage: vec![],
        changed_files: vec!["apps/web/src/components/Composer.tsx".into()],
        item_runtimes: Default::default(),
        item_runs: Default::default(),
        turns: Default::default(),
        run_runtimes: Default::default(),
        attachment_refs: Default::default(),
        attachments_ready: 0,
    };

    let thr3_summary = ThreadSummaryView {
        id: "thr_sqlcipher_fts".into(),
        title: "Audit SQLCipher Trigram & CJK Short-Gram Search".into(),
        machine_id: "dev_demo_linux_000000000002".into(),
        machine_name: "linux-gpu-box".into(),
        project_id: Some("prj_relay_infra".into()),
        project_name: Some("relay-infra".into()),
        runtime: RuntimeId::Claude,
        runtime_epoch: 0,
        model: "claude-sonnet-4-6".into(),
        effort: Some("medium".into()),
        fast: false,
        permission_mode: PermissionMode::ReadOnly,
        workspace_mode: WorkspaceMode::MainDir,
        branch: Some("main".into()),
        work_status: WorkStatus::Done,
        badge: ThreadBadge::Done,
        unread_count: 0,
        pending_attention_count: 0,
        pinned: false,
        archived: false,
        preview: "Verified trigram and 2-char CJK short-gram queries complete in < 4ms.".into(),
        updated_at_ms: DEMO_BASE_TS - 3_600_000,
        project: ThreadProjectView::default(),
    };

    let thr3_detail = ThreadDetailView {
        summary: thr3_summary.clone(),
        timeline: vec![
            TimelineItemView::UserMessage {
                id: "itm_s_u1".into(),
                text: "Benchmark SQLCipher FTS5 trigram search and short CJK queries like 中文搜索.".into(),
                attachments: vec![],
                files: vec![],
                steer: false,
                via: None,
                answers: None,
                ts_ms: DEMO_BASE_TS - 3_700_000,
            },
            TimelineItemView::AssistantMessage {
                id: "itm_s_a1".into(),
                markdown: "Both trigram queries (`SQLCipher`) and 1-2 character short-gram queries (`中文`) hit the `search_short` FTS index in 2.8 ms p95.".into(),
                streaming: false,
                interrupted: false,
                model: Some("claude-sonnet-4-6".into()),
                ts_ms: DEMO_BASE_TS - 3_600_000,
            },
        ],
        streaming_text: None,
        streaming_reasoning: None,
        is_running: false,
        is_starting: false,
        queued_messages: vec![],
        context_used_tokens: 18_900,
        context_limit_tokens: 200_000,
        run_usage: vec![],
        changed_files: vec![],
        item_runtimes: Default::default(),
        item_runs: Default::default(),
        turns: Default::default(),
        run_runtimes: Default::default(),
        attachment_refs: Default::default(),
        attachments_ready: 0,
    };

    let thr4_summary = ThreadSummaryView {
        id: "thr_archived_cleanup".into(),
        title: "Legacy NSH WebView Cleanup Notes".into(),
        machine_id: "dev_demo_macbook_0000000001".into(),
        machine_name: "MacBook Pro (M4 Max)".into(),
        project_id: Some("prj_bosun".into()),
        project_name: Some("bosun".into()),
        runtime: RuntimeId::Claude,
        runtime_epoch: 0,
        model: "claude-sonnet-4-6".into(),
        effort: Some("medium".into()),
        fast: false,
        permission_mode: PermissionMode::ReadOnly,
        workspace_mode: WorkspaceMode::Scratch,
        branch: None,
        work_status: WorkStatus::Done,
        badge: ThreadBadge::Done,
        unread_count: 0,
        pending_attention_count: 0,
        pinned: false,
        archived: true,
        preview: "Archived notes on deprecating nsh-core bindings.".into(),
        updated_at_ms: DEMO_BASE_TS - 86_400_000,
        project: ThreadProjectView::default(),
    };

    let thr4_detail = ThreadDetailView {
        summary: thr4_summary.clone(),
        timeline: vec![TimelineItemView::Notice {
            id: "itm_arc_1".into(),
            tone: NoticeTone::Info,
            text: "Archived legacy NSH WebView teardown checklist (archived-only sentinel token: nsh_retired_marker).".into(),
            ts_ms: DEMO_BASE_TS - 86_400_000,
            data: None,
            compaction: None,
        }],
        streaming_text: None,
        streaming_reasoning: None,
        is_running: false,
        is_starting: false,
        queued_messages: vec![],
        context_used_tokens: 4_120,
        context_limit_tokens: 200_000,
        run_usage: vec![],
        changed_files: vec![],
        item_runtimes: Default::default(),
        item_runs: Default::default(),
        turns: Default::default(),
        run_runtimes: Default::default(),
        attachment_refs: Default::default(),
        attachments_ready: 0,
    };

    let subtasks = vec![
        SubtaskView {
            id: "sub_vectors".into(),
            thread_id: "thr_gpui_migration".into(),
            thread_title: thr1_summary.title.clone(),
            child_thread_id: None,
            title: "Cross-check identity revocation cutoff vectors".into(),
            machine_id: "dev_demo_macbook_0000000001".into(),
            machine_name: "MacBook Pro (M4 Max)".into(),
            machine_online: true,
            runtime: RuntimeId::Claude,
            status: SubtaskStatus::Running,
            phase: "testing".into(),
            current_action: "Validating 18 negative deviceList assertions (AutoEdit · 0 extra prompts)".into(),
            depends_on: vec![],
            progress_completed: 3,
            progress_total: 4,
            blocking_reason: None,
            error_detail: None,
            result_summary: None,
            attempt: 1,
            attempt_id: Some("sub_vectors.a1".into()),
            permission_mode: Some(PermissionMode::AutoEdit),
            can_retry: false,
            latest_output: "18/18 negative deviceList assertions verified".into(),
            offers: None,
            open_question: None,
            updated_at_ms: DEMO_BASE_TS - 20_000,
        },
        SubtaskView {
            id: "sub_vectors_done".into(),
            thread_id: "thr_gpui_migration".into(),
            thread_title: thr1_summary.title.clone(),
            child_thread_id: None,
            title: "Verify RFC 8032 canonical Ed25519 golden vectors".into(),
            machine_id: "dev_demo_macbook_0000000001".into(),
            machine_name: "MacBook Pro (M4 Max)".into(),
            machine_online: true,
            runtime: RuntimeId::Codex,
            status: SubtaskStatus::Completed,
            phase: "done".into(),
            current_action: "All 9 crypto golden vectors passed".into(),
            depends_on: vec![],
            progress_completed: 4,
            progress_total: 4,
            blocking_reason: None,
            error_detail: None,
            result_summary: Some("9/9 golden vectors match byte-for-byte".into()),
            attempt: 1,
            attempt_id: Some("sub_vectors_done.a1".into()),
            permission_mode: Some(PermissionMode::AutoEdit),
            can_retry: false,
            latest_output: "9/9 golden vectors match byte-for-byte".into(),
            offers: None,
            open_question: None,
            updated_at_ms: DEMO_BASE_TS - 55_000,
        },
        SubtaskView {
            id: "sub_remote_failed".into(),
            thread_id: "thr_gpui_migration".into(),
            thread_title: thr1_summary.title.clone(),
            child_thread_id: None,
            title: "Run cross-machine Linux ARM64 relay reconnection & Web Push byte-parity stress verification".into(),
            machine_id: "dev_demo_linux_000000000002".into(),
            machine_name: "linux-gpu-box".into(),
            machine_online: true,
            runtime: RuntimeId::Claude,
            status: SubtaskStatus::Failed,
            phase: "failed".into(),
            current_action: "Stress test exited with code 101".into(),
            depends_on: vec!["sub_vectors_done".into()],
            progress_completed: 2,
            progress_total: 3,
            blocking_reason: Some("Relay TLS probe timed out before retry".into()),
            error_detail: Some("ECONNRESET while waiting for encrypted mailbox replay on linux-gpu-box".into()),
            result_summary: None,
            attempt: 1,
            attempt_id: Some("sub_remote_failed.a1".into()),
            permission_mode: Some(PermissionMode::AutoEdit),
            can_retry: true,
            latest_output: "ECONNRESET while waiting for encrypted mailbox replay".into(),
            offers: None,
            open_question: None,
            updated_at_ms: DEMO_BASE_TS - 18_000,
        },
        SubtaskView {
            id: "sub_css_audit".into(),
            thread_id: "thr_mobile_pwa".into(),
            thread_title: thr2_summary.title.clone(),
            child_thread_id: None,
            title: "Verify dark-mode contrast ratios on quota bars".into(),
            machine_id: "dev_demo_macbook_0000000001".into(),
            machine_name: "MacBook Pro (M4 Max)".into(),
            machine_online: true,
            runtime: RuntimeId::Codex,
            status: SubtaskStatus::WaitingInput,
            phase: "blocked".into(),
            current_action: "Waiting for warning threshold preference".into(),
            depends_on: vec![],
            progress_completed: 2,
            progress_total: 3,
            blocking_reason: Some("Confirm amber warning threshold: 15% or 20% remaining?".into()),
            error_detail: None,
            result_summary: None,
            attempt: 1,
            attempt_id: Some("sub_css_audit.a1".into()),
            permission_mode: Some(PermissionMode::AutoEdit),
            can_retry: false,
            latest_output: "Confirm amber warning threshold: 15% or 20% remaining?".into(),
            offers: None,
            open_question: None,
            updated_at_ms: DEMO_BASE_TS - 15_000,
        },
    ];

    let daily = vec![
        UsageDayPoint { date: "2026-12-10".into(), claude_tokens: 1_820_000, codex_tokens: 940_000, agy_tokens: 0, claude_cost_usd: 29.40, codex_cost_usd: 11.20, agy_cost_usd: 0.0 },
        UsageDayPoint { date: "2026-12-11".into(), claude_tokens: 2_310_000, codex_tokens: 1_120_000, agy_tokens: 240_000, claude_cost_usd: 38.10, codex_cost_usd: 14.05, agy_cost_usd: 1.90 },
        UsageDayPoint { date: "2026-12-12".into(), claude_tokens: 1_950_000, codex_tokens: 1_450_000, agy_tokens: 0, claude_cost_usd: 31.80, codex_cost_usd: 17.60, agy_cost_usd: 0.0 },
        UsageDayPoint { date: "2026-12-13".into(), claude_tokens: 2_890_000, codex_tokens: 1_680_000, agy_tokens: 410_000, claude_cost_usd: 46.20, codex_cost_usd: 21.15, agy_cost_usd: 3.10 },
        UsageDayPoint { date: "2026-12-14".into(), claude_tokens: 3_140_000, codex_tokens: 1_890_000, agy_tokens: 0, claude_cost_usd: 52.80, codex_cost_usd: 23.40, agy_cost_usd: 0.0 },
        UsageDayPoint { date: "2026-12-15".into(), claude_tokens: 2_450_000, codex_tokens: 1_320_000, agy_tokens: 180_000, claude_cost_usd: 41.05, codex_cost_usd: 16.50, agy_cost_usd: 1.45 },
        UsageDayPoint { date: "2026-12-16".into(), claude_tokens: 3_620_000, codex_tokens: 2_110_000, agy_tokens: 320_000, claude_cost_usd: 61.90, codex_cost_usd: 26.80, agy_cost_usd: 2.60 },
        UsageDayPoint { date: "2026-12-17".into(), claude_tokens: 2_980_000, codex_tokens: 1_760_000, agy_tokens: 0, claude_cost_usd: 49.30, codex_cost_usd: 22.10, agy_cost_usd: 0.0 },
        UsageDayPoint { date: "2026-12-18".into(), claude_tokens: 4_120_000, codex_tokens: 2_450_000, agy_tokens: 510_000, claude_cost_usd: 69.85, codex_cost_usd: 30.90, agy_cost_usd: 4.05 },
        UsageDayPoint { date: "2026-12-19".into(), claude_tokens: 3_750_000, codex_tokens: 2_010_000, agy_tokens: 0, claude_cost_usd: 63.10, codex_cost_usd: 25.40, agy_cost_usd: 0.0 },
        UsageDayPoint { date: "2026-12-20".into(), claude_tokens: 3_210_000, codex_tokens: 1_840_000, agy_tokens: 220_000, claude_cost_usd: 54.40, codex_cost_usd: 23.00, agy_cost_usd: 1.75 },
        UsageDayPoint { date: "2026-12-21".into(), claude_tokens: 3_890_000, codex_tokens: 2_310_000, agy_tokens: 0, claude_cost_usd: 65.20, codex_cost_usd: 29.10, agy_cost_usd: 0.0 },
        UsageDayPoint { date: "2026-12-22".into(), claude_tokens: 4_340_000, codex_tokens: 2_680_000, agy_tokens: 290_000, claude_cost_usd: 73.12, codex_cost_usd: 33.40, agy_cost_usd: 2.30 },
        UsageDayPoint { date: "2026-12-23".into(), claude_tokens: 2_610_000, codex_tokens: 1_590_000, agy_tokens: 0, claude_cost_usd: 44.15, codex_cost_usd: 19.85, agy_cost_usd: 0.0 },
    ];

    let total_tokens: u64 = daily.iter().map(UsageDayPoint::total_tokens).sum();
    let total_cost_usd: f64 = daily.iter().map(UsageDayPoint::total_cost_usd).sum();
    let claude_tokens: u64 = daily.iter().map(|d| d.claude_tokens).sum();
    let codex_tokens: u64 = daily.iter().map(|d| d.codex_tokens).sum();
    let agy_tokens: u64 = daily.iter().map(|d| d.agy_tokens).sum();
    let claude_cost: f64 = daily.iter().map(|d| d.claude_cost_usd).sum();
    let codex_cost: f64 = daily.iter().map(|d| d.codex_cost_usd).sum();
    let agy_cost: f64 = daily.iter().map(|d| d.agy_cost_usd).sum();

    let usage = UsageSnapshotView {
        window_label: "Last 14 days".into(),
        total_tokens,
        total_cost_usd,
        active_sessions: 42,
        daily,
        by_runtime: vec![
            UsageRuntimeBreakdown {
                runtime: RuntimeId::Claude,
                label: "Claude Code".into(),
                input_tokens: claude_tokens / 4,
                output_tokens: claude_tokens / 12,
                cached_tokens: claude_tokens * 2 / 3,
                total_tokens: claude_tokens,
                cost_usd: claude_cost,
                session_count: 26,
            },
            UsageRuntimeBreakdown {
                runtime: RuntimeId::Codex,
                label: "Codex".into(),
                input_tokens: codex_tokens / 3,
                output_tokens: codex_tokens / 10,
                cached_tokens: codex_tokens * 17 / 30,
                total_tokens: codex_tokens,
                cost_usd: codex_cost,
                session_count: 14,
            },
            UsageRuntimeBreakdown {
                runtime: RuntimeId::Agy,
                label: "Antigravity".into(),
                input_tokens: agy_tokens / 2,
                output_tokens: agy_tokens / 6,
                cached_tokens: agy_tokens / 3,
                total_tokens: agy_tokens,
                cost_usd: agy_cost,
                session_count: 2,
            },
        ],
        quotas: vec![
            QuotaBarView {
                id: "quota_claude_5h".into(),
                runtime: RuntimeId::Claude,
                label: "Claude 5h window".into(),
                remaining_fraction: 0.11,
                used_fraction: 0.89,
                low_remaining_warning: true,
                resets_in_label: "Resets in 1h 18m".into(),
            },
            QuotaBarView {
                id: "quota_claude_7d".into(),
                runtime: RuntimeId::Claude,
                label: "Claude 7d weekly".into(),
                remaining_fraction: 0.64,
                used_fraction: 0.36,
                low_remaining_warning: false,
                resets_in_label: "Resets in 3d 9h".into(),
            },
            QuotaBarView {
                id: "quota_codex_5h".into(),
                runtime: RuntimeId::Codex,
                label: "Codex 5h window".into(),
                remaining_fraction: 0.78,
                used_fraction: 0.22,
                low_remaining_warning: false,
                resets_in_label: "Resets in 3h 42m".into(),
            },
        ],
    };

    let mut thread_details = HashMap::new();
    thread_details.insert(thr1_summary.id.clone(), thr1_detail.clone());
    thread_details.insert(thr2_summary.id.clone(), thr2_detail);
    thread_details.insert(thr3_summary.id.clone(), thr3_detail);
    thread_details.insert(thr4_summary.id.clone(), thr4_detail);

    let threads = vec![thr1_summary.clone(), thr2_summary, thr3_summary, thr4_summary];

    let mut state = AppState {
        auth_state: AuthState::LocalOnly,
        connection_state: ConnectionState::Demo,
        onboarding_completed: true,
        theme_mode: ThemeMode::System,
        usage_chart_style: UsageChartStyle::Swimlanes,
        machines,
        projects,
        threads,
        attention: Vec::new(),
        selected_thread_id: Some(thr1_summary.id.clone()),
        active_thread: Some(thr1_detail),
        subtasks,
        wake_jobs: vec![],
        usage,
        settings: SettingsView {
            relay_url: "wss://relay.bosun.sh/ws".into(),
            account_url: "https://relay.bosun.sh".into(),
            keep_awake_when_running: true,
            preferred_editor: Some(EditorId::Cursor),
            installed_editors: vec![EditorId::Cursor, EditorId::VsCode, EditorId::Zed],
            local_daemon_running: true,
            local_machine_offer: None,
            thread_deletion: false,
            local_machine: None,
            earlier_sign_in_unreadable: false,
            earlier_sign_in_locked: false,
            agent_setup_done: true,
            pending_account: None,
            account_switch: None,
            usage_limit: None,
            website: None,
            machine_replacements: Default::default(),
            storage: None,
            default_workspace_mode: WorkspaceMode::Worktree,
            default_permission_mode: PermissionMode::AutoEdit,
        },
        toasts: vec![],
        removed_machine_ids: Vec::new(),
        incoming_tasks: Vec::new(),
        deleted_thread_ids: Vec::new(),
        server_away: false,
        account_refusal: None,
    };

    recompute_attention(&mut state, &thread_details);

    let mut artifact_blobs = HashMap::new();
    artifact_blobs.insert(
        "art_perf_report".into(),
        (
            "GPUI Core Migration Benchmark Report".into(),
            DEMO_ARTIFACT_HTML.as_bytes().to_vec(),
        ),
    );

    DemoWorld {
        state,
        thread_details,
        artifact_blobs,
    }
}

/// Rebuilds `state.attention` and per-thread badges from current thread timelines and subtasks.
pub(crate) fn recompute_attention(
    state: &mut AppState,
    thread_details: &HashMap<String, ThreadDetailView>,
) {
    let mut attention = Vec::new();
    for summary in &mut state.threads {
        // Nobody waits for an answer in a thread whose machine is gone, or that moved to another one.
        if state.removed_machine_ids.contains(&summary.machine_id)
            || summary.project.is_handed_over()
        {
            summary.pending_attention_count = 0;
            summary.work_status = WorkStatus::Done;
            summary.badge = if summary.unread_count > 0 {
                ThreadBadge::Unread
            } else {
                ThreadBadge::Done
            };
            continue;
        }
        let Some(detail) = thread_details.get(&summary.id) else {
            continue;
        };
        let mut pending = 0u32;
        let mut first_waiting: Option<WaitingKind> = None;

        for item in &detail.timeline {
            match item {
                TimelineItemView::ApprovalRequest {
                    id,
                    request_id,
                    title,
                    command,
                    status: ApprovalStatus::Pending,
                    ts_ms,
                    ..
                } => {
                    pending += 1;
                    first_waiting.get_or_insert(WaitingKind::Approval);
                    attention.push(AttentionItem {
                        id: format!("att_{id}"),
                        request_id: request_id.clone(),
                        thread_id: summary.id.clone(),
                        thread_title: summary.title.clone(),
                        machine_name: summary.machine_name.clone(),
                        kind: AttentionKind::Approval,
                        title: title.clone(),
                        subtitle: command.clone().unwrap_or_else(|| "工具审批".into()),
                        created_at_ms: *ts_ms,
                    });
                }
                TimelineItemView::QuestionCard {
                    id,
                    request_id,
                    prompt,
                    answered: false,
                    ts_ms,
                    ..
                } => {
                    pending += 1;
                    first_waiting.get_or_insert(WaitingKind::Question);
                    attention.push(AttentionItem {
                        id: format!("att_{id}"),
                        request_id: request_id.clone(),
                        thread_id: summary.id.clone(),
                        thread_title: summary.title.clone(),
                        machine_name: summary.machine_name.clone(),
                        kind: AttentionKind::Question,
                        title: prompt.clone(),
                        subtitle: "等待回答".into(),
                        created_at_ms: *ts_ms,
                    });
                }
                TimelineItemView::PlanReview {
                    id,
                    request_id,
                    title,
                    status: PlanReviewStatus::Pending,
                    ts_ms,
                    ..
                } => {
                    pending += 1;
                    first_waiting.get_or_insert(WaitingKind::PlanReview);
                    attention.push(AttentionItem {
                        id: format!("att_{id}"),
                        request_id: request_id.clone(),
                        thread_id: summary.id.clone(),
                        thread_title: summary.title.clone(),
                        machine_name: summary.machine_name.clone(),
                        kind: AttentionKind::PlanReview,
                        title: title.clone(),
                        subtitle: "确认执行计划".into(),
                        created_at_ms: *ts_ms,
                    });
                }
                TimelineItemView::SecretRequest {
                    id,
                    request_id,
                    env_name,
                    description,
                    status: SecretRequestStatus::Pending,
                    ts_ms,
                    ..
                } => {
                    pending += 1;
                    first_waiting.get_or_insert(WaitingKind::Secret);
                    attention.push(AttentionItem {
                        id: format!("att_{id}"),
                        request_id: request_id.clone(),
                        thread_id: summary.id.clone(),
                        thread_title: summary.title.clone(),
                        machine_name: summary.machine_name.clone(),
                        kind: AttentionKind::Secret,
                        title: format!("需要密钥：{env_name}"),
                        subtitle: description.clone(),
                        created_at_ms: *ts_ms,
                    });
                }
                _ => {}
            }
        }

        summary.pending_attention_count = pending;
        summary.badge = if let Some(kind) = first_waiting {
            summary.work_status = WorkStatus::Review;
            ThreadBadge::Waiting(kind)
        } else if detail.is_running {
            summary.work_status = WorkStatus::InProgress;
            ThreadBadge::Running
        } else if summary.unread_count > 0 {
            ThreadBadge::Unread
        } else {
            summary.work_status = WorkStatus::Done;
            ThreadBadge::Done
        };
    }

    for sub in &state.subtasks {
        // The request itself, when this device has it, already asks for the user.
        let asks_in_child = sub
            .child_thread_id
            .as_ref()
            .is_some_and(|child| attention.iter().any(|item| &item.thread_id == child));
        if sub.status == SubtaskStatus::WaitingInput
            && !asks_in_child
            && !state.removed_machine_ids.contains(&sub.machine_id)
        {
            attention.push(AttentionItem {
                id: format!("att_sub_{}", sub.id),
                request_id: sub.id.clone(),
                thread_id: sub.thread_id.clone(),
                thread_title: sub.thread_title.clone(),
                machine_name: sub.machine_name.clone(),
                kind: AttentionKind::SubtaskInput,
                title: sub.title.clone(),
                subtitle: sub.latest_output.clone(),
                created_at_ms: sub.updated_at_ms,
            });
        }
    }

    attention.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
    state.attention = attention;
}

pub(crate) const DEMO_ARTIFACT_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>GPUI Core Migration Benchmark Report</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; margin: 0; padding: 32px; background: #fbfaf9; color: #1d1d1c; }
    .card { max-width: 720px; margin: 0 auto; background: #fff; border: 1px solid #e6e2dc; border-radius: 14px; padding: 28px; box-shadow: 0 2px 12px rgba(0,0,0,0.04); }
    h1 { margin-top: 0; font-size: 22px; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin: 20px 0; }
    .metric { background: #f6f4f0; border-radius: 10px; padding: 14px; }
    .metric .label { font-size: 12px; color: #6c675f; }
    .metric .value { font-size: 22px; font-weight: 650; margin-top: 4px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Bosun GPUI Desktop Core — Benchmark Report</h1>
    <p>Served over isolated loopback HTTP (<code>127.0.0.1</code>) with <code>Content-Security-Policy: sandbox</code> and zero embedded WebView overhead.</p>
    <div class="grid">
      <div class="metric"><div class="label">Cold Start</div><div class="value">142 ms</div></div>
      <div class="metric"><div class="label">FTS5 Trigram p95</div><div class="value">2.8 ms</div></div>
      <div class="metric"><div class="label">Idle RSS</div><div class="value">48 MB</div></div>
    </div>
  </div>
</body>
</html>
"#;
