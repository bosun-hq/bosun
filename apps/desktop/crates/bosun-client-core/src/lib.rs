//! Bosun Desktop Core (`bosun-client-core`) — pure Rust client engine, encrypted SQLCipher store,
//! platform services, loopback ArtifactHost (with system browser launch), live Relay WebSocket
//! client, and GPUI-ready `AppState` view models. Zero `nsh-core` dependencies.

pub mod account_http;
pub mod artifact_host;
pub mod credentials;
pub mod demo;
pub mod device_name;
pub mod editor;
pub mod engine;
pub mod formatting;
pub mod live_records;
pub mod local_store;
mod oauth_return;
pub mod pairing;
pub mod power;
pub mod private_ws;
pub mod profiles;
pub mod relay;
mod secret_answer;
pub mod state;
mod user_s3;
mod website_publish;
mod website_service;
pub use website_publish::{EarlierSite, PublishFile, PublishPreview, PublishProgress};

// Top-level ergonomic re-exports for `bosun-desktop` (GPUI) consumers.
pub use account_http::{
    AccountHttpClient, AccountHttpError, AccountProfile, AccountSession, AuthProviders,
    FALLBACK_SERVICE_ORIGIN, LoginMethodsReply, NATIVE_OAUTH_TTL_MS, OAuthPollOutcome,
    OAuthProvider, default_service_endpoints, normalize_service_endpoints,
    oauth_state_from_poll_secret, resolve_default_service_endpoints,
};
pub use artifact_host::{
    ArtifactHost, ArtifactHostError, ArtifactHostKind, ArtifactSessionInfo, ArtifactStartOptions,
    SANDBOX_CSP, SHELL_CSP, open_in_system_browser, validate_browser_url,
};
pub use credentials::{
    CredentialError, CredentialKey, CredentialStore, EncryptedFileCredentialStore,
    MemoryCredentialStore, OsCredentialStore, add_self_device, clear_recovery_sync,
    default_data_directory, load_recovery_sync, load_self_devices, save_recovery_sync,
    set_self_devices,
};
#[cfg(unix)]
pub use editor::resolve_local_socket_dir;
pub use editor::{
    EditorDiscovery, EditorError, EditorId, EditorPrograms, LocalDaemonInfo, LocalDaemonStatus,
    LocalOpenRequest, LocalOpener, PickedProjectDirectory, bundled_helper_manifest_path, discover_editors,
    has_local_service, inspect_local_daemon, locate_bundled_bosun_cli, remove_local_service, open_in_editor, open_remote_editor,
    open_via_local_daemon, save_custom_editor,
    probe_local_daemon, start_bundled_bosun_daemon, start_local_daemon_service,
};
pub use engine::{
    MachineReplacement, Replacements,
    ActionOutcome, SiteArchive, ClientAction, ClientEngine, CreateThreadRequest, DirectEvent, DirectRequest, DirectoryAction, EngineError, ForkSettlement,
    LimitResume, ThreadFork,
    SubtaskMove, SuccessorRequest, TaskChange, ThreadMovePhase,
    LiveEngineConfig, LocalMachineReconcileOutcome, MachineInviteStage, ScheduleWakeInput,
    ShownThreads, ThreadChange, ThreadChanges,
};
pub use formatting::{
    MAX_COMMAND_TEXT_UNITS, PASTE_TEXT_LIMIT, PasteClassification, classify_paste,
    format_compact_number, format_percent, format_usd,
};
pub use local_store::{
    LocalStore, LocalStoreError, LogPosition, OutboxEntry, ProjectionBatch, SearchResultRow,
    StoredRecord, StoredThread, TimelineCursor, TimelineRow,
};
pub use pairing::LocalMachinePairOutcome;
pub use power::{KeepAwakeGuard, PowerError, set_keep_awake};
pub use private_ws::{
    PrivateWsConnection, PrivateWsError, PrivateWsEvent, parse_pin, validate_private_destination,
};
#[cfg(unix)]
pub use relay::{
    LocalDirectBootstrapResult, prepare_local_direct_relay, spawn_local_unix_relay,
};
pub use relay::{
    BackoffSchedule, RelayClient, RelayClientConfig, RelayError, RelayEvent, RelayHandle,
    RelayOutbound, RelayWireMessage, build_signed_command, build_signed_command_with_checkpoint,
    open_signed_command, parse_relay_message, provision_first_device_ws,
    provision_staged_first_device_ws, recover_joined_device_ws, verify_device_on_relay_ws,
};
pub use user_s3::S3Draft;
pub use state::{
    AppState, ApprovalDecision, ApprovalStatus, AttentionItem, AttentionKind, AuthState, IncomingTaskView,
    ConnectionState, FileChangeEntryView, MachineView, ModelOptionView, NoticeTone,
    PendingAttachment, PlanDecision, StorageConfigView, StorageMode, StorageView, PlanDecisionForkView,
    PlanReviewStatus, ProjectView, QuestionAnswer, QuestionOption, QuestionReply, QueuedMessageView, QuotaBarView,
    LocalMachineOffer, RuntimeStatusView, SearchHit, SecretDelivery, SecretRequestStatus, SettingsView, SubtaskStatus, SubtaskView,
    ThemeMode, ThreadBadge, ThreadDetailView, ThreadMoveState, ThreadMoveView, ThreadProjectView, ThreadResultView, ThreadSummaryView, TimelineItemView, ToastMessage,
    UsageChartStyle, UsageDayPoint, UsageRuntimeBreakdown, UsageSnapshotView, WaitingKind,
    WakeJobView, WakeRunView, visible_runtimes,
};

// Re-export protocol & crypto crates so `bosun-desktop` can use common enums directly.
pub use bosun_crypto;
pub use bosun_protocol;
