//! Unified `ClientEngine` driving GPUI `AppState` across both Demo (`ClientEngine::new_demo()`)
//! and Live (`ClientEngine::new_live(...)`) modes with reactive `broadcast` + `watch` streams.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::pin::Pin;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use bosun_crypto::{
    BlobReference, account_from_entropy, b64u, ed25519_sign, from_b64u_fixed, genesis_hash,
    blob_ciphertext_bytes, is_blob_id, open_blob, random_bytes, recovery_code_of, seal_blob,
    sha256,
};
use bosun_protocol::ArtifactKind;
use bosun_protocol::{
    CommandEnvelope, DeviceIdentity, DeviceList, DeviceRole, FrameAcceptStatus, FrameBody,
    FrameReplayWindow, Hlc, HlcClock, Keyring, MetaState, MetaStreamCursor, MetaUpdate,
    OpenedRecord, PermissionMode, ReadPosition, RecordBody, RelayAuthMode, RuntimeId, StoredDevice, WorkStatus,
    WorkspaceMode, build_genesis_entry, build_grant, build_key_entry, build_meta,
    committed_account_key, compare_read_position, create_device, device_from_secrets,
    empty_meta_cursor, entry_hash, equal_meta_cursor, export_device, extend_meta_cursor,
    import_device, join_request, merge_meta, meta_envelope_digest, open_frame, open_grant,
    open_meta, open_record, parse_frame_envelope, parse_meta_envelope, parse_meta_stream_cursor,
    parse_record_envelope, verify_and_open_discovery,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use thiserror::Error;
use tokio::sync::{Notify, broadcast, oneshot, watch};
use tokio::task::JoinHandle;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::account_http::{
    AccountHttpClient, AccountHttpError, AccountSession, NATIVE_OAUTH_TTL_MS, OAuthPollOutcome,
    BlobDownloadError, OAuthProvider, default_service_endpoints, download_presigned_blob,
    normalize_service_endpoints, oauth_state_from_poll_secret,
};
use crate::artifact_host::{
    ArtifactHost, ArtifactHostError, ArtifactHostKind, ArtifactSessionInfo, ArtifactStartOptions,
    clear_cache_dir, open_in_system_browser, validate_browser_url, write_cache_file,
};
use crate::live_records::{
    ActiveArtifact, ArtifactRecord, MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_SITE_ARCHIVE_BYTES,
    parse_artifact_record, validate_blob_download_url,
};
use crate::credentials::{
    CredentialError, CredentialKey, CredentialStore, MemoryCredentialStore, add_self_device,
    clear_recovery_sync, forget_account_device, load_account_device, load_recovery_sync,
    load_self_devices, save_account_device, save_recovery_sync, set_self_devices,
};
use crate::demo::{build_demo_world, recompute_attention};
use crate::editor::{self, EditorError};
use crate::live_records::parse_secret_request;
use crate::local_store::{
    FrameAcceptStatus as StoreFrameAcceptStatus, LocalStore, LocalStoreError, LogPosition,
    ProjectionBatch, SearchArchiveFlag, StoredCursor, StoredHlc, StoredMeta, StoredRecord,
    StoredThread,
};
#[cfg(unix)]
use crate::pairing::run_local_machine_pair_sponsor;
use crate::oauth_return::OAuthReturnListener;
use crate::pairing::{
    JoinRequestError, finish_pair_joiner_ws, open_pair_joiner_ws, run_pair_sponsor_ws,
};
use crate::power;
#[cfg(unix)]
use crate::relay::{prepare_local_direct_relay, spawn_account_link, spawn_local_unix_relay};
use crate::relay::{
    BLOB_EXCHANGE_ID_PREFIX, BackoffSchedule, RelayClient, RelayClientConfig, RelayError,
    RelayEvent, RelayHandle, RelayOutbound, RelayWireMessage, build_signed_command, build_signed_command_with_checkpoint,
    open_signed_command, provision_staged_first_device_ws, recover_joined_device_ws,
    verify_device_on_relay_ws,
};
use crate::secret_answer::seal_secret_answer;
use crate::user_s3::S3Draft;
use crate::state::{
    AppState, ApprovalDecision, ApprovalStatus, AuthState, ConnectionState, FileChangeEntryView,
    IncomingTaskView, MachineView, ModelOptionView, NoticeTone, PendingAttachment,
    PlanDecision, PlanDecisionForkView, PlanReviewStatus, ProjectView, QuestionOption,
    QuestionAnswer, QuestionReply, QueuedMessageView, QuotaBarView, RuntimeStatusView, SearchHit,
    LocalMachineOffer, PendingAccountView, SecretDelivery, SecretRequestStatus, SettingsView, SubtaskStatus, SubtaskView, ThemeMode,
    ThreadBadge, ThreadDetailView, ThreadMoveState, ThreadMoveView, ThreadProjectView,
    RunUsageView, TurnView, ThreadResultView, ThreadSummaryView, TimelineItemView, ToastMessage, UsageChartStyle,
    UsageSnapshotView, WakeJobView,
};

mod account_choices;
mod account_rows;
mod account_settings;
mod background;
mod before_sign_in;
mod device_profiles;
mod machine_replacements;
pub use machine_replacements::{MachineReplacement, Replacements};
mod device_removal;
mod direct;
mod ended_threads;
mod follow_ups;
mod local_folder;
mod local_machine;
mod local_sign_out;
mod handover;
mod local_use;
mod cloud_machines;
mod login_methods;
mod machine_invite;
mod publish_website;
mod snapshots;
mod thread_changes;
mod user_storage;
mod waiting_records;

pub use direct::{DirectEvent, DirectRequest};
pub use machine_invite::MachineInviteStage;
pub use thread_changes::{ShownThreads, ThreadChange, ThreadChanges};

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("Thread not found: {0}")]
    ThreadNotFound(String),
    #[error("Machine not found: {0}")]
    MachineNotFound(String),
    /// With the name of the machine.
    #[error("{agent} 在 {machine} 上现在不能用：没有安装、没有登录，或者已停用。请到“设置 → 运行时”查看。", agent = .0.metadata().display_name, machine = .1)]
    RuntimeUnavailable(RuntimeId, String),
    #[error("Request not found: {0}")]
    RequestNotFound(String),
    #[error("Subtask not found: {0}")]
    SubtaskNotFound(String),
    #[error("Artifact not found: {0}")]
    ArtifactNotFound(String),
    #[error("Invalid input: {0}")]
    InvalidInput(String),
    #[error("Command rejected by daemon: {0}")]
    CommandRejected(String),
    /// A refusal that also says when to ask again, or why.
    #[error("Command rejected by daemon: {code}")]
    CommandRefused { code: String, retry_at: Option<i64>, detail: Option<String> },
    /// The thread is moving (`moving`) or was moved (`closed`), and `to` carries it on.
    #[error("Command rejected by daemon: {code}")]
    ThreadMoved { code: String, to: String },
    /// The command may have run, so callers must not present it as failed or send it again on their own.
    #[error("机器尚未确认，内容可能已经送达。请先查看会话，再决定是否重发。")]
    DeliveryUnknown,
    #[error("Local store is already bound to account '{existing}', cannot open for '{requested}'")]
    AccountMismatch { existing: String, requested: String },
    #[error("Local profile is already bound to device '{existing}', cannot open with device '{requested}'")]
    DeviceMismatch { existing: String, requested: String },
    #[error("Local device '{0}' has been revoked from this account")]
    DeviceRevoked(String),
    #[error("Store error: {0}")]
    Store(#[from] LocalStoreError),
    #[error("Credential error: {0}")]
    Credential(#[from] CredentialError),
    #[error("Artifact host error: {0}")]
    ArtifactHost(#[from] ArtifactHostError),
    #[error("Relay error: {0}")]
    Relay(#[from] RelayError),
    #[error("Account HTTP error: {0}")]
    AccountHttp(#[from] AccountHttpError),
    /// Browser OAuth sign-in could not start or finish. `code` is machine-readable: the account
    /// service's own code where it sent one (`oauth_failed`, `account_disabled`, `expired`, ...),
    /// otherwise one of `no_pending`, `cancelled`, `invalid_provider`, `provider_unavailable`.
    #[error("OAuth sign-in failed ({code}): {message}")]
    OAuthSignIn { code: String, message: String },
    /// An attachment could not be encrypted and stored. `code` is machine-readable:
    /// `missing_bytes`, `too_large`, `too_many`, `storage_unavailable`, `quota`, `offline`,
    /// `rejected`, `timeout`, `transfer`, or `own_storage` when the account's own bucket refused it.
    #[error("Attachment upload failed ({code}): {message}")]
    AttachmentUpload { code: String, message: String },
    /// An artifact's content could not be fetched and verified. `code` is machine-readable:
    /// `not_found`, `not_synced`, `unsupported`, `too_large`, `offline`, `storage_unavailable`,
    /// `integrity`, `timeout` or `transfer`.
    #[error("Artifact unavailable ({code}): {message}")]
    ArtifactLoad { code: String, message: String },
    /// A machine invite could not start, or no longer takes this step. `code` is machine-readable.
    #[error("Machine invite failed ({code})")]
    MachineInvite { code: String },
    /// The one-time code was right and is used up, but the sign-in did not finish.
    #[error("{0}")]
    SignInUnfinished(Box<EngineError>),
    /// This computer could not be used or joined. `code` is machine-readable.
    #[error("Local machine unavailable ({code})")]
    LocalMachine { code: String },
    #[error("Editor/daemon error: {0}")]
    Editor(#[from] EditorError),
}

impl EngineError {
    /// What a failed sign-in step can be told by: the account service's own code where it sent one,
    /// with its HTTP status, or a code for what went wrong on the way to it.
    pub fn sign_in_failure(&self) -> Option<(String, Option<u16>)> {
        let own = |code: &str| Some((code.to_owned(), None));
        match self {
            Self::AccountHttp(AccountHttpError::HttpStatus { status, message }) => {
                let code = if *status == 429 {
                    Some("rate_limit".to_owned())
                } else {
                    serde_json::from_str::<Value>(message).ok().and_then(|body| {
                        ["code", "error", "message"]
                            .iter()
                            .find_map(|key| body.get(key)?.as_str().map(str::to_owned))
                    })
                };
                Some((code.unwrap_or_else(|| "http_error".into()), Some(*status)))
            }
            Self::AccountHttp(AccountHttpError::Transport(_)) => own("offline"),
            Self::AccountHttp(AccountHttpError::InvalidUrl(_)) => own("invalid_server"),
            Self::AccountHttp(_) => own("bad_response"),
            Self::OAuthSignIn { code, .. } => own(code),
            Self::Relay(RelayError::Transport(_) | RelayError::Closed) => own("offline"),
            Self::Relay(RelayError::InvalidUrl(_)) => own("invalid_server"),
            Self::Relay(RelayError::Protocol(code)) => own(code),
            Self::Relay(RelayError::AuthFailed(_) | RelayError::Crypto(_)) => {
                own("verification_failed")
            }
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateThreadRequest {
    pub machine_id: String,
    pub project_id: Option<String>,
    pub workspace_mode: WorkspaceMode,
    /// The branch or commit that a new working tree starts from.
    #[serde(default)]
    pub base: Option<String>,
    /// Works in this one of the project's working trees instead of a new one.
    #[serde(default)]
    pub worktree: Option<String>,
    pub runtime: RuntimeId,
    pub model: Option<String>,
    pub permission_mode: PermissionMode,
    pub title: Option<String>,
    pub initial_prompt: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// `"project"` starts a project's main chat.
    #[serde(default)]
    pub role: Option<String>,
    /// The main chat of the project that the thread belongs to.
    #[serde(default)]
    pub home: Option<String>,
    /// Set when the thread carries on one from another machine.
    #[serde(default)]
    pub successor: Option<SuccessorRequest>,
    /// `{ text, by }`: what it has to do and why.
    #[serde(default)]
    pub brief: Option<Value>,
    /// The ticket of `home` that it is started from.
    #[serde(default)]
    pub ticket: Option<String>,
    /// The open tickets of a main chat that this one carries on.
    #[serde(default)]
    pub tickets: Vec<Value>,
}

impl CreateThreadRequest {
    /// Where the thread works in its project, as `thread_create` says it.
    pub fn workspace_fields(&self) -> serde_json::Map<String, Value> {
        let fields = match (&self.worktree, &self.base) {
            (Some(worktree), _) => json!({ "workspace": "attach", "worktree": worktree }),
            _ if self.workspace_mode == WorkspaceMode::MainDir => json!({ "workspace": "shared" }),
            (_, Some(base)) => json!({ "workspace": "worktree", "base": base }),
            _ => json!({ "workspace": "worktree" }),
        };
        serde_json::from_value(fields).unwrap_or_default()
    }
}

/// A change to a task of a project, or to what is known about it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum TaskChange {
    /// `None` leaves the state to what the thread does.
    WorkStatus { value: Option<WorkStatus> },
    Group { name: Option<String> },
    /// The key of the task in an issue tracker. `None` also hides the one that the title or the branch names.
    TicketKey { key: Option<String> },
    /// On a main chat, about one of its tickets.
    TicketMark { ticket: String, done: bool, group: Option<String> },
    /// Adds a ticket (`rev` 0) or changes one.
    SaveTicket { ticket: String, rev: u64, title: String, text: String },
    CloseTicket { ticket: String },
    /// What is typed on this device and not sent. `None` takes it back.
    Draft { text: Option<String> },
    SaveBrief { rev: u64, text: String },
}

/// What a new thread needs to carry on one from another machine.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuccessorRequest {
    /// Chosen before the old machine was asked, because it has to name the new thread.
    pub nonce: String,
    /// `{thread, history, package?}`, sent as it is.
    pub continues: Value,
    /// The machine creates nothing after this time (Unix ms).
    pub expires_at: u64,
    /// The project context for a main chat.
    #[serde(default)]
    pub context: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleWakeInput {
    pub thread_id: String,
    pub machine_id: String,
    pub title: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_prompt: Option<String>,
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron_expr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub misfire_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_interval_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

/// The fields of a `limit_resume` command (protocol §5.2). A subtask is addressed by its own thread and `attempt`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitResume {
    pub machine_id: String,
    pub thread: String,
    pub pause_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<String>,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<bool>,
}

/// A new thread that goes on from a message of another one (protocol, *Thread fork*).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadFork {
    /// The thread to fork.
    pub thread: String,
    pub item: String,
    /// The same one again when the last answer never came.
    pub nonce: String,
    pub mode: PermissionMode,
    /// `shared` or `worktree`.
    pub workspace: String,
}

/// What the user decided about an excerpt that may not have arrived.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForkSettlement {
    pub thread: String,
    pub item: String,
    pub attempt: String,
    /// `resend` or `without`.
    pub choice: String,
}

/// A command about the current attempt of a subtask or its stages (protocol §8.8, §8.10), signed as it is. Its thread is the parent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum SubtaskMove {
    /// Runs it again in another place.
    TaskRetry {
        thread: String,
        task: String,
        attempt: String,
        action: String,
        mode: PermissionMode,
        origin: String,
        to: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        carry: Option<Value>,
    },
    /// Gives up an attempt whose machine is no longer part of the account.
    TaskCancel { thread: String, task: String, attempt: String, origin: String, abandon: Value },
    /// Asks what context would go along.
    TaskHandoffPreview { thread: String, task: String, attempt: String, origin: String },
    /// Lets it start again after too many failed starts, which `chain` names.
    TaskReopen { thread: String, task: String, attempt: String, chain: String, origin: String },
    /// Merges its commits, sends them back with a reason, or lets it start.
    TaskIntegrate {
        thread: String,
        task: String,
        attempt: String,
        action: String,
        origin: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        head: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// When the machine asks about the stages of a thread.
    TaskStagesSet { thread: String, level: String, origin: String },
}

impl SubtaskMove {
    fn thread(&self) -> &str {
        match self {
            Self::TaskRetry { thread, .. }
            | Self::TaskCancel { thread, .. }
            | Self::TaskHandoffPreview { thread, .. }
            | Self::TaskReopen { thread, .. }
            | Self::TaskIntegrate { thread, .. }
            | Self::TaskStagesSet { thread, .. } => thread,
        }
    }
}

/// Every user-initiated command supported by `ClientEngine::dispatch`.
#[derive(Clone)]
pub enum ClientAction {
    SelectThread {
        thread_id: Option<String>,
    },
    MarkThreadRead {
        thread_id: String,
    },
    SetThreadPinned {
        thread_id: String,
        pinned: bool,
    },
    SetThreadArchived {
        thread_id: String,
        archived: bool,
    },
    /// Stores a file before its message is sent. The message then names it without its bytes.
    UploadAttachment {
        thread_id: String,
        attachment: PendingAttachment,
    },
    SendMessage {
        thread_id: String,
        text: String,
        attachments: Vec<PendingAttachment>,
    },
    SteerMessage {
        thread_id: String,
        text: String,
        attachments: Vec<PendingAttachment>,
    },
    QueueMessage {
        thread_id: String,
        text: String,
        attachments: Vec<PendingAttachment>,
    },
    /// A message that answers a follow-up question. `answers` names the question and what was picked.
    SendReply {
        thread_id: String,
        text: String,
        answers: Value,
        /// Into the turn that is running.
        steer: bool,
    },
    EditQueued {
        thread_id: String,
        queued_id: String,
        text: String,
    },
    RemoveQueued {
        thread_id: String,
        queued_id: String,
    },
    /// Sends a queued message into the turn that is running.
    PromoteQueued {
        thread_id: String,
        queued_id: String,
    },
    InterruptRun {
        thread_id: String,
    },
    CreateThread(CreateThreadRequest),
    /// Replaces what a project's threads share. `context.rev` names the version it was based on.
    ChangeTask {
        thread_id: String,
        change: TaskChange,
    },
    SetProjectContext {
        thread_id: String,
        context: Value,
    },
    /// Looks at, registers or clones a directory on a machine.
    Directory {
        machine_id: String,
        action: DirectoryAction,
    },
    /// Lists the uncommitted changes in a thread's folder. With `path`, reads the diff of that file, against the
    /// commit `base` or the last one.
    ReadWorkspace {
        thread_id: String,
        path: Option<String>,
        base: Option<String>,
    },
    /// Reads a pull request or issue of a thread's repository from GitHub on the thread's machine, or merges it or checks
    /// it out there. `command` is one of `github_command_timeout`, complete with the commit it is about.
    GitHubCommand {
        thread_id: String,
        command: Value,
    },
    /// Reads one file of a thread's project, or with `list` the files below a directory. With `whole`, the file comes
    /// as it is, up to 32 MB, and not as text.
    ReadProjectFile {
        thread_id: String,
        path: String,
        list: bool,
        whole: bool,
    },
    /// Reads a file that came with a message or that a tool made.
    ReadAttachment {
        thread_id: String,
        item_id: String,
        attachment_id: String,
    },
    /// Asks a thread's machine to freeze, close or release it because it moves to another machine.
    MoveThread {
        thread_id: String,
        to: String,
        phase: ThreadMovePhase,
    },
    SetThreadTitle {
        thread_id: String,
        title: String,
    },
    /// Names the thread that carries this one on.
    SetThreadMovedTo {
        thread_id: String,
        to: String,
    },
    DecideApproval {
        thread_id: String,
        request_id: String,
        decision: ApprovalDecision,
        /// Optional reason typed while declining; sent inside the signed `approve` command.
        feedback: Option<String>,
    },
    /// Batch approval: signs and dispatches one independent decision per `(request_id, decision)`.
    DecideApprovalsBatch {
        thread_id: String,
        decisions: Vec<(String, ApprovalDecision)>,
    },
    AnswerQuestion {
        thread_id: String,
        request_id: String,
        reply: QuestionReply,
    },
    DecidePlan {
        thread_id: String,
        request_id: String,
        decision: PlanDecision,
        mode: Option<PermissionMode>,
        feedback: Option<String>,
        steps: Option<Vec<String>>,
        decisions: Option<BTreeMap<String, String>>,
    },
    SetThreadPermissionMode {
        thread_id: String,
        mode: PermissionMode,
    },
    SetThreadModel {
        thread_id: String,
        runtime: Option<RuntimeId>,
        expected_runtime_epoch: Option<u64>,
        model: Option<String>,
        effort: Option<String>,
        fast: Option<bool>,
        /// The usage limit pause that a new runtime ends. Without it a paused thread keeps its runtime.
        pause_id: Option<String>,
    },
    /// Submits a requested secret. `value` is zeroized immediately after sealing/sending and
    /// is NEVER persisted in `AppState`, `LocalStore`, or logs.
    SubmitSecret {
        thread_id: String,
        request_id: String,
        value: Zeroizing<String>,
        /// How the machine should hand the value to the runtime. `None` picks the least exposing
        /// delivery the request offers (`use`, then `runtime_login`, then `file`).
        delivery: Option<SecretDelivery>,
    },
    /// Tells the machine the user will not provide the requested secret (`secret_decline`).
    DeclineSecret {
        thread_id: String,
        request_id: String,
    },
    /// Lets the machine delete a secret that it still holds, before its time (`secret_delete`).
    DeleteSecret {
        thread_id: String,
        request_id: String,
    },
    /// Sets how long a machine keeps finished worktrees (`workspace_cleanup_settings`).
    SetWorkspaceCleanup {
        machine_id: String,
        after: String,
    },
    ReplySubtask {
        thread_id: String,
        subtask_id: String,
        text: String,
        /// The open question that this answers.
        question: Option<String>,
    },
    CancelSubtask {
        thread_id: String,
        subtask_id: String,
    },
    /// Accepts or declines a task another machine sent (`task_decide`). With `remember` the target treats every
    /// later task of that machine the same way.
    DecideIncomingTask {
        thread_id: String,
        request_id: String,
        accept: bool,
        remember: bool,
    },
    RetrySubtask {
        thread_id: String,
        subtask_id: String,
    },
    OpenArtifact {
        thread_id: String,
        artifact_id: String,
        /// When `true`, launches the OS system browser at the loopback `shell_url`.
        open_browser: bool,
    },
    /// Fetches, verifies and returns an artifact's content for an inline preview.
    LoadArtifactPreview {
        thread_id: String,
        artifact_id: String,
    },
    SetRuntimeEnabled {
        machine_id: String,
        runtime: RuntimeId,
        enabled: bool,
    },
    /// Changes what a machine keeps, or lists it. `command` is one of `MACHINE_OPS`, complete with its revision.
    ChangeMachine {
        machine_id: String,
        command: Value,
    },
    /// Takes a device or a machine off the account for good. It loses access to everything written later.
    RemoveDevice {
        device_id: String,
    },
    CompleteOnboarding,
    SetThemeMode(ThemeMode),
    SetUsageChartStyle(UsageChartStyle),
    SearchGlobal {
        query: String,
        include_archived: bool,
    },
    ConnectLiveRelay {
        relay_url: String,
    },
    /// Connects Mac/Linux desktop `LocalOnly` direct mode to local `bosund` over the verified
    /// same-UID `local-relay.sock` (reusing persisted local credentials or bootstrapping fresh).
    ConnectLocalRelay {
        socket_path: Option<PathBuf>,
    },
    RefreshWakeJobs {
        machine_id: Option<String>,
    },
    ScheduleWake(ScheduleWakeInput),
    PauseWake {
        job_id: String,
    },
    ResumeWake {
        job_id: String,
    },
    CancelWake {
        job_id: String,
    },
    DeleteWake {
        job_id: String,
    },
    RefreshUsage {
        machine_id: Option<String>,
    },
    RefreshRuntimes {
        machine_id: String,
    },
    /// Use this computer without an account.
    StartLocalUse,
    /// The same on a computer that is in an account, which it leaves first. Its conversations stay on it.
    LeaveAccountForLocalUse,
    /// Finishes the sign-in that waits for a device with the keys an earlier build kept. The system asks the person.
    UnlockEarlierSignIn,
    /// The person is done with the page that lists the agents of this computer.
    FinishAgentSetup,
    /// Give up a sign-in that waits for an approval from another device.
    ForgetPendingAccount,
    SendEmailOtp {
        service_url: String,
        email: String,
    },
    SignInEmailOtp {
        account_url: String,
        email: String,
        otp: String,
    },
    /// Reads which sign-in methods the account service at `service_url` offers.
    FetchAuthProviders {
        service_url: String,
    },
    /// Starts a GitHub / Google sign-in in the system browser. The poll secret is generated and kept
    /// inside the engine; any previous attempt is dropped.
    StartOAuthSignIn {
        service_url: String,
        provider: String,
    },
    /// Asks the account service once whether the pending browser sign-in has finished.
    PollOAuthSignIn,
    /// One request about the machines that the server rents for this account; see `engine/cloud_machines.rs`.
    CloudMachines {
        operation: String,
        agent: Option<String>,
    },
    /// One request about the account's sign-in methods; see `engine/login_methods.rs`.
    LoginMethods {
        operation: String,
        body: Option<Value>,
    },
    /// Opens the browser again on the pending attempt's start URL.
    ReopenOAuthSignIn,
    /// Drops the pending attempt (idempotent).
    CancelOAuthSignIn,
    RecoverAccountWithCode {
        service_url: String,
        account_id: String,
        recovery_code: Zeroizing<String>,
        email: Option<String>,
    },
    StartDevicePairing {
        service_url: String,
        account_id: String,
        email: Option<String>,
    },
    CancelDevicePairing,
    /// Asks the account service whether a device that can approve this one is there.
    CheckDeviceSponsors,
    /// Takes this computer out of the account it is in, and adds it to the one signed in to.
    SwitchLocalMachineAccount,
    /// Opens a single-use invite for one machine. It ends any earlier one.
    CreateMachineInvite,
    /// Waits for the invite to leave the stage `seen`.
    PollMachineInvite {
        id: String,
        seen: Option<String>,
    },
    /// Answers for the digits, or with `machine` for the machine of that device id.
    AnswerMachineInvite {
        id: String,
        machine: Option<String>,
        accept: bool,
    },
    CancelMachineInvite {
        id: String,
    },
    SignOut,
    /// Deletes what this app still keeps of an account that took this device out.
    DeleteAccountCopies,
    /// Changes whether work paused at a usage limit goes on by itself, continues it now, or ends the pause.
    ResumeLimit(LimitResume),
    ForkThread(ThreadFork),
    SettleFork(ForkSettlement),
    MoveSubtask(SubtaskMove),
    /// What the account wants to happen at a usage limit. A field that is absent stays as it is.
    SetUsageLimitChoice { on_limit: Option<String>, subtasks: Option<bool> },
    /// Whether pages of agents go public, and the account's own key for here.now. An empty key removes it.
    SetWebsiteChoice { auto: Option<bool>, key: Option<String> },
    /// Decisions about old enrollments of a computer, by their id.
    ReplaceMachines(Replacements),
    /// Writes, reads and deletes a small object in the bucket of `draft`, or in the saved one.
    TestStorage { draft: Option<S3Draft>, rotate_only: bool },
    /// Keeps files in this bucket from now on. With `rotate_only`, only its keys change.
    SaveStorage { draft: S3Draft, rotate_only: bool },
    SwitchStorage { enabled: bool },
    DeleteStorage,
    /// The answer to `SettingsView::account_switch`.
    AnswerAccountSwitch { accept: bool },
    StartLocalDaemon,
    /// Reconciles this host's local Bosun daemon against the signed-in account:
    /// reuses an already CLI-paired Mac daemon, refuses foreign/revoked daemons without mutation,
    /// or provisions & enrolls a fresh Mac via the bundled daemon over `pair.sock`.
    /// Sending it is the person's consent to the background daemon.
    ReconcileLocalMachine,
    /// Updates the daemon of this computer at once, which ends its turns and terminals.
    UpdateLocalMachine,
    /// The person does not want this computer to run tasks. Nothing is installed or paired.
    DeclineLocalMachine,
    SwitchToDemo,
    DismissToast {
        toast_id: String,
    },
}

impl std::fmt::Debug for ClientAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SubmitSecret {
                thread_id,
                request_id,
                delivery,
                ..
            } => f
                .debug_struct("SubmitSecret")
                .field("thread_id", thread_id)
                .field("request_id", request_id)
                .field("value", &"<redacted>")
                .field("delivery", delivery)
                .finish(),
            Self::SelectThread { thread_id } => f
                .debug_struct("SelectThread")
                .field("thread_id", thread_id)
                .finish(),
            Self::MarkThreadRead { thread_id } => f
                .debug_struct("MarkThreadRead")
                .field("thread_id", thread_id)
                .finish(),
            Self::SetThreadPinned { thread_id, pinned } => f
                .debug_struct("SetThreadPinned")
                .field("thread_id", thread_id)
                .field("pinned", pinned)
                .finish(),
            Self::SetThreadArchived {
                thread_id,
                archived,
            } => f
                .debug_struct("SetThreadArchived")
                .field("thread_id", thread_id)
                .field("archived", archived)
                .finish(),
            Self::SendMessage {
                thread_id,
                text,
                attachments,
            } => f
                .debug_struct("SendMessage")
                .field("thread_id", thread_id)
                .field("text_len", &text.len())
                .field("attachments", &attachments.len())
                .finish(),
            Self::SteerMessage { thread_id, text, .. } => f
                .debug_struct("SteerMessage")
                .field("thread_id", thread_id)
                .field("text_len", &text.len())
                .finish(),
            Self::SendReply { thread_id, text, steer, .. } => f
                .debug_struct("SendReply")
                .field("thread_id", thread_id)
                .field("text_len", &text.len())
                .field("steer", steer)
                .finish(),
            Self::QueueMessage {
                thread_id,
                text,
                attachments,
            } => f
                .debug_struct("QueueMessage")
                .field("thread_id", thread_id)
                .field("text_len", &text.len())
                .field("attachments", &attachments.len())
                .finish(),
            Self::EditQueued {
                thread_id,
                queued_id,
                text,
            } => f
                .debug_struct("EditQueued")
                .field("thread_id", thread_id)
                .field("queued_id", queued_id)
                .field("text_len", &text.len())
                .finish(),
            Self::RemoveQueued {
                thread_id,
                queued_id,
            } => f
                .debug_struct("RemoveQueued")
                .field("thread_id", thread_id)
                .field("queued_id", queued_id)
                .finish(),
            Self::PromoteQueued { thread_id, queued_id } => f
                .debug_struct("PromoteQueued")
                .field("thread_id", thread_id)
                .field("queued_id", queued_id)
                .finish(),
            Self::InterruptRun { thread_id } => f
                .debug_struct("InterruptRun")
                .field("thread_id", thread_id)
                .finish(),
            Self::CreateThread(req) => f.debug_tuple("CreateThread").field(req).finish(),
            Self::MoveThread {
                thread_id,
                to,
                phase,
            } => f
                .debug_struct("MoveThread")
                .field("thread_id", thread_id)
                .field("to", to)
                .field("phase", phase)
                .finish(),
            Self::SetThreadTitle { thread_id, .. } => f
                .debug_struct("SetThreadTitle")
                .field("thread_id", thread_id)
                .finish(),
            Self::SetThreadMovedTo { thread_id, to } => f
                .debug_struct("SetThreadMovedTo")
                .field("thread_id", thread_id)
                .field("to", to)
                .finish(),
            Self::ChangeTask { thread_id, .. } => f
                .debug_struct("ChangeTask")
                .field("thread_id", thread_id)
                .finish_non_exhaustive(),
            Self::SetProjectContext { thread_id, .. } => f
                .debug_struct("SetProjectContext")
                .field("thread_id", thread_id)
                .finish(),
            Self::ReadWorkspace { thread_id, .. } => f
                .debug_struct("ReadWorkspace")
                .field("thread_id", thread_id)
                .finish(),
            Self::GitHubCommand { thread_id, command } => f
                .debug_struct("GitHubCommand")
                .field("thread_id", thread_id)
                .field("op", &command["op"])
                .finish(),
            Self::ReadProjectFile { thread_id, .. } => f
                .debug_struct("ReadProjectFile")
                .field("thread_id", thread_id)
                .finish(),
            Self::ReadAttachment { thread_id, item_id, attachment_id } => f
                .debug_struct("ReadAttachment")
                .field("thread_id", thread_id)
                .field("item_id", item_id)
                .field("attachment_id", attachment_id)
                .finish(),
            Self::Directory { machine_id, .. } => f
                .debug_struct("Directory")
                .field("machine_id", machine_id)
                .finish(),
            Self::DecideApproval {
                thread_id,
                request_id,
                decision,
                feedback,
            } => f
                .debug_struct("DecideApproval")
                .field("thread_id", thread_id)
                .field("request_id", request_id)
                .field("decision", decision)
                .field("feedback_len", &feedback.as_ref().map(String::len))
                .finish(),
            Self::DecideApprovalsBatch {
                thread_id,
                decisions,
            } => f
                .debug_struct("DecideApprovalsBatch")
                .field("thread_id", thread_id)
                .field("count", &decisions.len())
                .finish(),
            Self::AnswerQuestion {
                thread_id,
                request_id,
                ..
            } => f
                .debug_struct("AnswerQuestion")
                .field("thread_id", thread_id)
                .field("request_id", request_id)
                .finish(),
            Self::DecidePlan {
                thread_id,
                request_id,
                decision,
                ..
            } => f
                .debug_struct("DecidePlan")
                .field("thread_id", thread_id)
                .field("request_id", request_id)
                .field("decision", decision)
                .finish(),
            Self::SetThreadPermissionMode { thread_id, mode } => f
                .debug_struct("SetThreadPermissionMode")
                .field("thread_id", thread_id)
                .field("mode", mode)
                .finish(),
            Self::SetThreadModel {
                thread_id,
                runtime,
                expected_runtime_epoch,
                model,
                effort,
                fast,
                pause_id,
            } => f
                .debug_struct("SetThreadModel")
                .field("thread_id", thread_id)
                .field("runtime", runtime)
                .field("expected_runtime_epoch", expected_runtime_epoch)
                .field("model", model)
                .field("effort", effort)
                .field("fast", fast)
                .field("pause_id", pause_id)
                .finish(),
            Self::DeclineSecret {
                thread_id,
                request_id,
            } => f
                .debug_struct("DeclineSecret")
                .field("thread_id", thread_id)
                .field("request_id", request_id)
                .finish(),
            Self::DeleteSecret {
                thread_id,
                request_id,
            } => f
                .debug_struct("DeleteSecret")
                .field("thread_id", thread_id)
                .field("request_id", request_id)
                .finish(),
            Self::SetWorkspaceCleanup { machine_id, after } => f
                .debug_struct("SetWorkspaceCleanup")
                .field("machine_id", machine_id)
                .field("after", after)
                .finish(),
            Self::ReplySubtask {
                thread_id,
                subtask_id,
                ..
            } => f
                .debug_struct("ReplySubtask")
                .field("thread_id", thread_id)
                .field("subtask_id", subtask_id)
                .finish(),
            Self::CancelSubtask {
                thread_id,
                subtask_id,
            } => f
                .debug_struct("CancelSubtask")
                .field("thread_id", thread_id)
                .field("subtask_id", subtask_id)
                .finish(),
            Self::DecideIncomingTask {
                request_id,
                accept,
                remember,
                ..
            } => f
                .debug_struct("DecideIncomingTask")
                .field("request_id", request_id)
                .field("accept", accept)
                .field("remember", remember)
                .finish(),
            Self::RetrySubtask {
                thread_id,
                subtask_id,
            } => f
                .debug_struct("RetrySubtask")
                .field("thread_id", thread_id)
                .field("subtask_id", subtask_id)
                .finish(),
            Self::OpenArtifact {
                thread_id,
                artifact_id,
                open_browser,
            } => f
                .debug_struct("OpenArtifact")
                .field("thread_id", thread_id)
                .field("artifact_id", artifact_id)
                .field("open_browser", open_browser)
                .finish(),
            Self::LoadArtifactPreview {
                thread_id,
                artifact_id,
            } => f
                .debug_struct("LoadArtifactPreview")
                .field("thread_id", thread_id)
                .field("artifact_id", artifact_id)
                .finish(),
            Self::SetRuntimeEnabled {
                machine_id,
                runtime,
                enabled,
            } => f
                .debug_struct("SetRuntimeEnabled")
                .field("machine_id", machine_id)
                .field("runtime", runtime)
                .field("enabled", enabled)
                .finish(),
            Self::ChangeMachine { machine_id, command } => f
                .debug_struct("ChangeMachine")
                .field("machine_id", machine_id)
                .field("op", &command["op"])
                .finish(),
            Self::RemoveDevice { device_id } => f
                .debug_struct("RemoveDevice")
                .field("device_id", device_id)
                .finish(),
            Self::CompleteOnboarding => f.write_str("CompleteOnboarding"),
            Self::SetThemeMode(m) => f.debug_tuple("SetThemeMode").field(m).finish(),
            Self::SetUsageChartStyle(s) => f.debug_tuple("SetUsageChartStyle").field(s).finish(),
            Self::SearchGlobal {
                query,
                include_archived,
            } => f
                .debug_struct("SearchGlobal")
                .field("query", query)
                .field("include_archived", include_archived)
                .finish(),
            Self::ConnectLiveRelay { relay_url } => f
                .debug_struct("ConnectLiveRelay")
                .field("relay_url", relay_url)
                .finish(),
            Self::ConnectLocalRelay { socket_path } => f
                .debug_struct("ConnectLocalRelay")
                .field("socket_path", socket_path)
                .finish(),
            Self::RefreshWakeJobs { machine_id } => f
                .debug_struct("RefreshWakeJobs")
                .field("machine_id", machine_id)
                .finish(),
            Self::ScheduleWake(req) => f
                .debug_struct("ScheduleWake")
                .field("thread_id", &req.thread_id)
                .field("machine_id", &req.machine_id)
                .field("kind", &req.kind)
                .finish(),
            Self::PauseWake { job_id } => f.debug_struct("PauseWake").field("job_id", job_id).finish(),
            Self::ResumeWake { job_id } => f.debug_struct("ResumeWake").field("job_id", job_id).finish(),
            Self::CancelWake { job_id } => f.debug_struct("CancelWake").field("job_id", job_id).finish(),
            Self::DeleteWake { job_id } => f.debug_struct("DeleteWake").field("job_id", job_id).finish(),
            Self::RefreshUsage { machine_id } => f
                .debug_struct("RefreshUsage")
                .field("machine_id", machine_id)
                .finish(),
            Self::RefreshRuntimes { machine_id } => f
                .debug_struct("RefreshRuntimes")
                .field("machine_id", machine_id)
                .finish(),
            Self::StartLocalUse => f.write_str("StartLocalUse"),
            Self::LeaveAccountForLocalUse => f.write_str("LeaveAccountForLocalUse"),
            Self::UnlockEarlierSignIn => f.write_str("UnlockEarlierSignIn"),
            Self::AnswerAccountSwitch { accept } => f
                .debug_struct("AnswerAccountSwitch")
                .field("accept", accept)
                .finish(),
            Self::SetUsageLimitChoice { on_limit, subtasks } => f
                .debug_struct("SetUsageLimitChoice")
                .field("on_limit", on_limit)
                .field("subtasks", subtasks)
                .finish(),
            Self::SetWebsiteChoice { auto, .. } => f.debug_struct("SetWebsiteChoice").field("auto", auto).finish_non_exhaustive(),
            Self::ReplaceMachines(changes) => f.debug_tuple("ReplaceMachines").field(changes).finish(),
            Self::TestStorage { .. } => f.write_str("TestStorage"),
            Self::SaveStorage { .. } => f.write_str("SaveStorage"),
            Self::SwitchStorage { enabled } => f.debug_struct("SwitchStorage").field("enabled", enabled).finish(),
            Self::DeleteStorage => f.write_str("DeleteStorage"),
            Self::ResumeLimit(resume) => f.debug_tuple("ResumeLimit").field(resume).finish(),
            Self::ForkThread(fork) => f.debug_tuple("ForkThread").field(fork).finish(),
            Self::SettleFork(settlement) => f.debug_tuple("SettleFork").field(settlement).finish(),
            Self::MoveSubtask(command) => f.debug_tuple("MoveSubtask").field(command).finish(),
            Self::DeleteAccountCopies => f.write_str("DeleteAccountCopies"),
            Self::FinishAgentSetup => f.write_str("FinishAgentSetup"),
            Self::ForgetPendingAccount => f.write_str("ForgetPendingAccount"),
            Self::SendEmailOtp { service_url, email } => f
                .debug_struct("SendEmailOtp")
                .field("service_url", service_url)
                .field("email", email)
                .finish(),
            Self::SignInEmailOtp {
                account_url, email, ..
            } => f
                .debug_struct("SignInEmailOtp")
                .field("account_url", account_url)
                .field("email", email)
                .field("otp", &"<redacted>")
                .finish(),
            Self::FetchAuthProviders { service_url } => f
                .debug_struct("FetchAuthProviders")
                .field("service_url", service_url)
                .finish(),
            Self::StartOAuthSignIn {
                service_url,
                provider,
            } => f
                .debug_struct("StartOAuthSignIn")
                .field("service_url", service_url)
                .field("provider", provider)
                .finish(),
            Self::PollOAuthSignIn => f.write_str("PollOAuthSignIn"),
            Self::CloudMachines { operation, agent } => {
                f.debug_struct("CloudMachines").field("operation", operation).field("agent", agent).finish()
            }
            Self::LoginMethods { operation, .. } => {
                f.debug_struct("LoginMethods").field("operation", operation).finish_non_exhaustive()
            }
            Self::ReopenOAuthSignIn => f.write_str("ReopenOAuthSignIn"),
            Self::CancelOAuthSignIn => f.write_str("CancelOAuthSignIn"),
            Self::RecoverAccountWithCode {
                service_url,
                account_id,
                email,
                ..
            } => f
                .debug_struct("RecoverAccountWithCode")
                .field("service_url", service_url)
                .field("account_id", account_id)
                .field("email", email)
                .field("recovery_code", &"<redacted>")
                .finish(),
            Self::StartDevicePairing {
                service_url,
                account_id,
                email,
            } => f
                .debug_struct("StartDevicePairing")
                .field("service_url", service_url)
                .field("account_id", account_id)
                .field("email", email)
                .finish(),
            Self::CancelDevicePairing => f.write_str("CancelDevicePairing"),
            Self::CheckDeviceSponsors => f.write_str("CheckDeviceSponsors"),
            Self::CreateMachineInvite => f.write_str("CreateMachineInvite"),
            Self::PollMachineInvite { id, seen } => f
                .debug_struct("PollMachineInvite")
                .field("id", id)
                .field("seen", seen)
                .finish(),
            Self::AnswerMachineInvite {
                id,
                machine,
                accept,
            } => f
                .debug_struct("AnswerMachineInvite")
                .field("id", id)
                .field("machine", machine)
                .field("accept", accept)
                .finish(),
            Self::CancelMachineInvite { id } => f
                .debug_struct("CancelMachineInvite")
                .field("id", id)
                .finish(),
            Self::UploadAttachment { thread_id, .. } => f
                .debug_struct("UploadAttachment")
                .field("thread_id", thread_id)
                .finish_non_exhaustive(),
            Self::SignOut => f.write_str("SignOut"),
            Self::StartLocalDaemon => f.write_str("StartLocalDaemon"),
            Self::SwitchLocalMachineAccount => f.write_str("SwitchLocalMachineAccount"),
            Self::ReconcileLocalMachine => f.write_str("ReconcileLocalMachine"),
            Self::UpdateLocalMachine => f.write_str("UpdateLocalMachine"),
            Self::DeclineLocalMachine => f.write_str("DeclineLocalMachine"),
            Self::SwitchToDemo => f.write_str("SwitchToDemo"),
            Self::DismissToast { toast_id } => f
                .debug_struct("DismissToast")
                .field("toast_id", toast_id)
                .finish(),
        }
    }
}

/// Outcome of reconciling this host's local Bosun machine daemon against the signed-in account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LocalMachineReconcileOutcome {
    /// Detected an already-paired local daemon for this exact `(account_id, relay_origin)` and active `device_id`; reused with zero duplicates.
    ReusedExisting { device_id: String },
    /// Started the bundled daemon on a clean Mac and enrolled it over verified same-UID `pair.sock`.
    AutoEnrolled { device_id: String },
    /// Local daemon is bound to a different account or service; refused takeover and preserved existing identity.
    RefusedForeignAccount {
        existing_account: Option<String>,
        existing_relay: Option<String>,
    },
    /// Local daemon's machine device ID is revoked in this account's verified `DeviceList`; refused reuse/takeover.
    RefusedRevoked { device_id: String },
    /// The daemon would have to be started or paired, and the person has not agreed to that.
    AwaitingConsent,
    /// Not currently signed into a cloud account with a verified active device list.
    NotSignedIn,
    /// Skipped (e.g. demo mode, disabled, or another reconciliation already running).
    Skipped,
}

/// A machine names its folders by handles, so no path leaves this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DirectoryAction {
    /// The home folder without a `folder`. With one, its `child` or its next page.
    Browse {
        folder: Option<String>,
        child: Option<u32>,
    },
    Register {
        folder: String,
    },
    RegisterDiscovered {
        candidate: String,
    },
    Clone {
        folder: String,
        remote: String,
        name: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadMovePhase {
    Prepare,
    Commit,
    Cancel,
}

/// Packing and uploading a large workspace takes minutes.
const MOVE_TIMEOUT: Duration = Duration::from_secs(300);
/// Folder commands must reach the machine within a minute. This leaves room for a clock that is off.
const DIRECTORY_COMMAND_TTL_MS: i64 = 30_000;
const COMMAND_ACK_TIMEOUT: Duration = Duration::from_secs(15);
/// The machine answers a clone when it is done, which takes minutes for a large repository.
const CLONE_TIMEOUT: Duration = Duration::from_secs(600);

fn first_message_command(thread: &str, text: &str) -> Value {
    json!({ "op": "send", "thread": thread, "delivery": "new", "text": text })
}

/// The files of a `site` artifact. The page unpacks them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SiteArchive {
    /// base64url.
    pub archive: String,
    pub entry: Option<String>,
}

/// Structured result returned by `ClientEngine::dispatch`.
#[derive(Debug, Clone)]
pub enum ActionOutcome {
    Ok,
    ThreadCreated { thread_id: String },
    /// The thread is there, but its first message failed for the reason that `code` names.
    ThreadCreatedUnsent { thread_id: String, code: String, error: String },
    /// One page of folders, as the machine sent it.
    Folders(Value),
    /// The uncommitted changes in a thread's folder, or the diff of one file, as the machine sent it.
    Workspace(Value),
    /// A file, or a list of files as canonical JSON. A binary file has no bytes.
    ProjectFile { format: String, bytes: Vec<u8>, truncated: bool },
    ProjectRegistered { project_id: String },
    /// What a machine answered to a change, or to a question about what it keeps, as it sent it.
    MachineAnswer(Value),
    /// What the old machine answered to a move, as it sent it. Null when it had nothing to add.
    ThreadMove(Value),
    ApprovalSigned { request_id: String, decision_id: String },
    ApprovalBatchSigned { count: usize, decision_ids: Vec<String> },
    /// `remember_skipped`: the target's rules changed meanwhile, so the decision counts for this task only.
    IncomingTaskDecided { remember_skipped: bool },
    /// `failed` names the step that failed, and why.
    StorageTested { checked_at: u64, failed: Option<(&'static str, &'static str)> },
    /// Whether the paused work goes on right now.
    LimitResumed { goes_on: bool },
    /// The context that would go along with a subtask, as its machine sent it. Null for any other move.
    SubtaskMoved { handoff: Value },
    ArtifactOpened(ArtifactSessionInfo),
    /// Verified artifact content for an inline preview: `html` for an `html` artifact, `text`
    /// for `markdown` / `text`, `site` for the archive of a `site`.
    ArtifactPreview {
        artifact_id: String,
        version: u64,
        html: Option<String>,
        text: Option<String>,
        site: Option<SiteArchive>,
    },
    SearchResults(Vec<SearchHit>),
    RelayConnecting,
    SignedIn {
        account_id: String,
        email: String,
    },
    EnrollmentRequired {
        account_id: String,
        email: String,
        sponsor_online: bool,
        sponsor_reachable: bool,
        pair_v1: bool,
        has_passphrase_vault: bool,
    },
    DeviceSponsors {
        online: bool,
        reachable: bool,
        pair_v1: bool,
    },
    PairingStarted {
        pairing_id: String,
        sas: String,
        expires_at_ms: u64,
        auto_completing: bool,
    },
    /// The room is open. `locator` and `relay_url` are what the join command names.
    MachineInviteCreated {
        id: String,
        locator: String,
        relay_url: String,
        expires_at_ms: u64,
    },
    MachineInvite(MachineInviteStage),
    /// Sign-in methods offered by an account service (`FetchAuthProviders`).
    AuthProviders {
        email: bool,
        github: bool,
        google: bool,
    },
    /// The browser was opened for an OAuth attempt that lapses at `expires_at_ms` (Unix ms).
    OAuthStarted {
        provider: OAuthProvider,
        expires_at_ms: u64,
    },
    /// The user has not finished authorizing in the browser yet; poll again.
    OAuthPending,
    /// The server's answer about cloud machines.
    CloudMachines {
        status: u16,
        body: Value,
    },
    /// The account service's answer about sign-in methods.
    LoginMethods {
        status: u16,
        body: Value,
        retry_after: Option<u64>,
    },
    LocalMachineReconciled(LocalMachineReconcileOutcome),
    WakeJob(WakeJobView),
    WakeJobs(Vec<WakeJobView>),
    WakeDeleted {
        job_id: String,
        deleted: bool,
    },
}

/// Configuration for initializing a real live Bosun Desktop backend (`ClientEngine::new_live`).
pub struct LiveEngineConfig {
    pub data_dir: Option<PathBuf>,
    pub credentials: Arc<dyn CredentialStore>,
    pub relay_url: String,
    pub account_url: String,
    pub account_id: Option<String>,
    pub email: Option<String>,
    pub device_identity: Option<DeviceIdentity>,
    pub dev_token: Option<String>,
    /// Automatically detect/reuse an existing CLI-paired Mac daemon or provision the bundled
    /// standalone TS CLI daemon on clean first run after cloud sign-in (macOS production default).
    pub local_machine_auto_provision: bool,
    /// Optional isolated `$BOSUN_HOME` override for local daemon inspection/provisioning (tests).
    pub local_daemon_home: Option<PathBuf>,
    /// Optional isolated socket directory (`local-relay.sock`, `pair.sock`) override (tests).
    pub local_socket_dir: Option<PathBuf>,
    /// Optional explicit standalone TS CLI binary/script path override (tests).
    pub bundled_cli_bin: Option<PathBuf>,
}

impl Default for LiveEngineConfig {
    fn default() -> Self {
        let (account_url, relay_url) = default_service_endpoints();
        Self {
            data_dir: None,
            credentials: Arc::new(MemoryCredentialStore::new()),
            relay_url,
            account_url,
            account_id: None,
            email: None,
            device_identity: None,
            dev_token: None,
            local_machine_auto_provision: cfg!(target_os = "macos") && !cfg!(test),
            local_daemon_home: None,
            local_socket_dir: None,
            bundled_cli_bin: None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EngineMode {
    Demo,
    Live,
}

/// The most a machine sends of one file.
const FILE_BLOB_LIMIT: usize = 32 * 1024 * 1024;
/// The storage of the account keeps a file for this long after somebody last read it.
const STORED_FILE_KEPT_MS: i64 = 90 * 24 * 60 * 60 * 1000;
const SETTING_ACCOUNT_PROFILE: &str = "account-profile-v0";
/// Whether the person lets this computer run a background daemon for the account.
const SETTING_LOCAL_MACHINE_ALLOWED: &str = "local-machine-allowed-v0";
const SETTING_SYNC_DEVS: &str = "sync.devs.v0";
const SETTING_SYNC_GRANTS: &str = crate::local_store::GRANTS_KEY;
const GRANTS_SAVE_EVERY: Duration = Duration::from_secs(1);
const SETTING_SYNC_GRANT_CURSOR: &str = "sync.grant_cursor.v0";
const SETTING_SYNC_DISCS: &str = "sync.discs.v0";
const SETTING_SYNC_PENDING_META: &str = "sync.pending_meta.v0";
const META_FUTURE_MS: u64 = 5 * 60 * 1_000;
/// Upper bound of timeline items replayed per thread on cold start (`LocalStore::timeline`
/// serves at most 200 rows per page, so restore pages through it).
const RESTORE_TIMELINE_MAX_ROWS: usize = 10_000;
/// How long the account relay may take to answer a `blob_put` reservation.
const BLOB_EXCHANGE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the storage has for itself before the machine of a small artifact is asked too. Same values as the web
/// client (`artifact-source.ts`).
const STORAGE_HEAD_START: Duration = Duration::from_millis(1_000);
const LATE_MACHINE_BYTES: usize = 1024 * 1024;
/// `blob_commit` can copy the object server-side before it answers.
const BLOB_COMMIT_TIMEOUT: Duration = Duration::from_secs(300);
/// Same bound as the TypeScript `BlobTransfer`: more than this many open exchanges is a bug.
const MAX_PENDING_BLOB_EXCHANGES: usize = 32;
/// A message carries at most this many attachments (the daemon materializes each one).
const MAX_ATTACHMENTS_PER_MESSAGE: usize = 16;

/// Reads a device key from the credential store. This app stores the 32 raw bytes; the old desktop
/// client stored them as base64url text under the same name.
pub(crate) fn stored_device_key(value: &[u8]) -> Option<[u8; 32]> {
    value.try_into().ok().or_else(|| {
        bosun_crypto::from_b64u_fixed(std::str::from_utf8(value).ok()?).ok()
    })
}

fn attachment_error(code: &str, message: impl Into<String>) -> EngineError {
    EngineError::AttachmentUpload {
        code: code.to_owned(),
        message: message.into(),
    }
}

fn artifact_error(code: &str, message: impl Into<String>) -> EngineError {
    EngineError::ArtifactLoad {
        code: code.to_owned(),
        message: message.into(),
    }
}

/// Why one request/reply exchange with the relay's blob storage produced no usable answer. The
/// caller decides how to present it: an upload and a download word the same failure differently.
#[derive(Debug)]
enum BlobExchangeError {
    /// The local device was revoked from the account.
    Revoked(String),
    /// Not connected to the account relay (a local daemon socket has no object storage).
    Offline,
    /// The relay connection went away during the exchange.
    Closed,
    /// Too many exchanges are already waiting for an answer.
    Busy,
    Timeout,
    /// The relay answered `rejected` with this code.
    Rejected(String),
    /// The relay answered with a frame this operation does not expect.
    Unexpected,
}

impl BlobExchangeError {
    fn into_attachment_error(self, op: &str) -> EngineError {
        match self {
            Self::Revoked(device) => EngineError::DeviceRevoked(device),
            Self::Offline => attachment_error(
                "offline",
                "attachments need a connection to the account relay",
            ),
            Self::Closed => attachment_error("offline", "the relay connection closed"),
            Self::Busy => attachment_error("transfer", "too many uploads in progress"),
            Self::Timeout => attachment_error("timeout", format!("no answer to {op}")),
            Self::Rejected(code) => match code.as_str() {
                "quota" => attachment_error("quota", "attachment storage for this account is full"),
                "storage_unavailable" | "unsupported" | "disabled" => attachment_error(
                    "storage_unavailable",
                    "this server has no attachment storage",
                ),
                other => attachment_error("rejected", format!("{op} was refused ({other})")),
            },
            Self::Unexpected => attachment_error("rejected", format!("unexpected reply to {op}")),
        }
    }

    fn into_artifact_error(self) -> EngineError {
        match self {
            Self::Revoked(device) => EngineError::DeviceRevoked(device),
            Self::Offline => artifact_error(
                "offline",
                "artifacts need a connection to the account relay",
            ),
            Self::Closed => artifact_error("offline", "the relay connection closed"),
            Self::Busy => artifact_error("transfer", "too many transfers in progress"),
            Self::Timeout => artifact_error("timeout", "the relay did not answer"),
            Self::Rejected(code) => match code.as_str() {
                "not_found" | "thread_deleted" => {
                    artifact_error("not_found", "the stored object no longer exists")
                }
                "storage_unavailable" | "unsupported" | "disabled" => artifact_error(
                    "storage_unavailable",
                    "this server has no artifact storage",
                ),
                other => artifact_error("transfer", format!("the download was refused ({other})")),
            },
            Self::Unexpected => artifact_error("transfer", "unexpected reply from the relay"),
        }
    }
}

/// Verified plaintext of one artifact version, kept in memory for previews.
#[derive(Clone)]
struct LoadedArtifact {
    thread_id: String,
    artifact: String,
    version: u64,
    bytes: Arc<Vec<u8>>,
}

/// A loopback preview session serving one verified Live artifact version.
#[derive(Clone)]
struct LiveArtifactSession {
    thread_id: String,
    artifact: String,
    version: u64,
    info: ArtifactSessionInfo,
}

/// Verified artifact contents kept in memory at once; the oldest is dropped first.
const MAX_CACHED_ARTIFACTS: usize = 6;
/// Memory the cached contents may take together. The newest entry always stays, so one large
/// site archive is still served from memory when it is opened right after being previewed.
const MAX_CACHED_ARTIFACT_BYTES: usize = 64 * 1024 * 1024;
/// A change of the verified version during a download restarts it at most this many times.
const MAX_ARTIFACT_LOAD_ATTEMPTS: usize = 3;

fn escape_html_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + raw.len() / 8);
    for c in raw.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

/// A minimal page showing a `markdown` / `text` artifact as plain text. The content is escaped:
/// nothing in it is ever interpreted as markup.
fn text_artifact_page(title: &str, text: &str) -> Vec<u8> {
    format!(
        "<!doctype html>\n<html><head><meta charset=\"utf-8\">\
         <meta name=\"color-scheme\" content=\"light dark\"><title>{}</title>\
         <style>body{{margin:24px}}pre{{white-space:pre-wrap;overflow-wrap:anywhere;\
         font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}}</style></head>\
         <body><pre>{}</pre></body></html>\n",
        escape_html_text(title),
        escape_html_text(text),
    )
    .into_bytes()
}

/// Drops the cached content and preview sessions of one artifact (new version or deletion). The
/// sessions are stopped by `ClientEngine::stop_retired_artifact_sessions`.
fn forget_artifact_content(d: &mut EngineData, thread_id: &str, artifact_id: &str) {
    d.live_artifact_content
        .retain(|c| !(c.thread_id == thread_id && c.artifact == artifact_id));
    let mut kept = Vec::with_capacity(d.live_artifact_sessions.len());
    for session in d.live_artifact_sessions.drain(..) {
        if session.thread_id == thread_id && session.artifact == artifact_id {
            d.retired_artifact_sessions.push(session.info.id);
        } else {
            kept.push(session);
        }
    }
    d.live_artifact_sessions = kept;
}

/// Latest verified metadata of a Live artifact, or why there is nothing to load.
fn verified_artifact_in(
    d: &EngineData,
    thread_id: &str,
    artifact_id: &str,
) -> Result<ActiveArtifact, EngineError> {
    if let Some(meta) = d
        .verified_artifacts
        .get(&(thread_id.to_owned(), artifact_id.to_owned()))
    {
        return Ok(meta.clone());
    }
    let deleted = d.thread_details.get(thread_id).is_some_and(|detail| {
        detail.timeline.iter().any(|it| {
            matches!(
                it,
                TimelineItemView::ArtifactCard { artifact_id: aid, deleted: true, .. }
                    if aid == artifact_id
            )
        })
    });
    Err(if deleted {
        artifact_error("not_found", "the artifact was deleted")
    } else {
        artifact_error(
            "not_synced",
            "this client has no verified record of the artifact yet",
        )
    })
}

/// Forgets every Live artifact (sign-out, leaving Live mode); open sessions are retired.
fn clear_live_artifacts(d: &mut EngineData) {
    d.verified_artifacts.clear();
    d.live_artifact_content.clear();
    let retired = d.live_artifact_sessions.drain(..).map(|s| s.info.id);
    d.retired_artifact_sessions.extend(retired);
}

/// Whether a validated `artifact` record may replace what its card shows. Versions only move
/// forward: an older record, or an active record at the version that was already deleted, does
/// not (the same rule as the web client).
fn artifact_record_applies(d: &EngineData, thread_id: &str, record: &ArtifactRecord) -> bool {
    let incoming_active = matches!(record, ArtifactRecord::Active(_));
    let superseded = d.thread_details.get(thread_id).is_some_and(|detail| {
        detail.timeline.iter().any(|it| {
            matches!(
                it,
                TimelineItemView::ArtifactCard { artifact_id, version: shown, deleted, .. }
                    if artifact_id == record.artifact()
                        && (record.version() < *shown
                            || (record.version() == *shown && *deleted && incoming_active))
            )
        })
    });
    !superseded
}

/// An `artifact` record the projection refuses: invalid, or behind what its card shows. Such a
/// record must not replace the stored record of its item either, or the next cold start would
/// replay it in place of the one the card was built from.
fn is_refused_artifact_record(d: &EngineData, thread_id: &str, body: &Value) -> bool {
    body.get("kind").and_then(Value::as_str) == Some("artifact")
        && parse_artifact_record(body)
            .is_none_or(|record| !artifact_record_applies(d, thread_id, &record))
}

/// Projects one validated `artifact` record onto its card.
fn apply_artifact_record(d: &mut EngineData, thread_id: &str, record: ArtifactRecord) {
    if !artifact_record_applies(d, thread_id, &record) {
        return;
    }
    let artifact_id = record.artifact().to_owned();
    let version = record.version();
    let key = (thread_id.to_owned(), artifact_id.clone());
    let Some(detail) = d.thread_details.get_mut(thread_id) else {
        return;
    };
    let slot = detail.timeline.iter().position(|it| {
        matches!(it, TimelineItemView::ArtifactCard { artifact_id: aid, .. } if aid == &artifact_id)
    });
    let kept_preview_url = match slot.map(|i| &detail.timeline[i]) {
        Some(TimelineItemView::ArtifactCard { preview_url, .. }) => preview_url.clone(),
        _ => None,
    };
    // The same record delivered again (reconnect, replay) keeps what was already loaded.
    let unchanged = match &record {
        ArtifactRecord::Active(active) => d.verified_artifacts.get(&key) == Some(active),
        ArtifactRecord::Deleted { .. } => false,
    };
    let view = match &record {
        ArtifactRecord::Active(active) => TimelineItemView::ArtifactCard {
            id: artifact_id.clone(),
            artifact_id: artifact_id.clone(),
            title: active.title.clone(),
            artifact_kind: active.kind,
            entry: active.entry.clone(),
            files: active.files,
            byte_len: active.bytes,
            preview_url: kept_preview_url.filter(|_| unchanged),
            version,
            deleted: false,
            replies: active.replies,
            website: active.website.clone(),
            ts_ms: active.updated_at,
        },
        ArtifactRecord::Deleted {
            title,
            kind,
            updated_at,
            ..
        } => TimelineItemView::ArtifactCard {
            id: artifact_id.clone(),
            artifact_id: artifact_id.clone(),
            title: title.clone(),
            artifact_kind: *kind,
            entry: None,
            files: None,
            byte_len: 0,
            preview_url: None,
            version,
            deleted: true,
            replies: false,
            website: None,
            ts_ms: *updated_at,
        },
    };
    match slot.or_else(|| detail.timeline.iter().position(|it| it.id() == artifact_id)) {
        Some(index) => detail.timeline[index] = view,
        None => detail.timeline.push(view),
    }
    if unchanged {
        return;
    }
    match record {
        ArtifactRecord::Active(active) => {
            d.verified_artifacts.insert(key, active);
        }
        ArtifactRecord::Deleted { .. } => {
            d.verified_artifacts.remove(&key);
        }
    }
    forget_artifact_content(d, thread_id, &artifact_id);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAccountProfile {
    account_id: String,
    device_id: String,
    email: String,
    relay_url: String,
    account_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StagedFirstDeviceJournal {
    v: u8,
    relay_url: String,
    login_identity: String,
    account_id: String,
    bound: bool,
    genesis: Value,
    device: StoredDevice,
    commit_entry: Value,
    local_grant: Value,
    escrow_grant: Value,
}

#[derive(Debug, Default, Clone)]
struct StreamItemBuffer {
    item_id: String,
    /// Complete text through delta `next - 1`, from delta 0 or from a `delta_snapshot`.
    text: String,
    next: u64,
    /// Text the item already showed when this buffer started, or a longer durable prefix. It is used until `text`
    /// reaches further.
    base: String,
    /// Deltas past a missing one. They are shown after a "…" until the gap closes.
    ahead: BTreeMap<u64, String>,
    /// Text of deltas without an index.
    fallback: String,
    started_at: i64,
}

impl StreamItemBuffer {
    fn new(item_id: &str, started_at: i64, base: String) -> Self {
        Self {
            item_id: item_id.to_owned(),
            started_at,
            base,
            ..Default::default()
        }
    }

    fn push(&mut self, idx: Option<u64>, piece: &str) {
        match idx {
            Some(i) if i >= self.next => {
                self.ahead.entry(i).or_insert_with(|| piece.to_owned());
                self.close_gap();
            }
            Some(_) => {}
            None => self.fallback.push_str(piece),
        }
    }

    /// Replaces the text with a complete prefix, unless ours already reaches further.
    fn push_snapshot(&mut self, through: u64, text: &str) {
        let Some(next) = through.checked_add(1).filter(|next| *next > self.next) else {
            return;
        };
        self.text = text.to_owned();
        self.next = next;
        self.ahead.retain(|idx, _| *idx >= next);
        self.close_gap();
    }

    fn close_gap(&mut self) {
        while let Some(piece) = self.ahead.remove(&self.next) {
            self.text.push_str(&piece);
            self.next += 1;
        }
    }

    /// A durable record carries text up to some delta, without saying which one. Deltas received before it are
    /// treated as part of it, so nothing is shown twice.
    fn push_durable(&mut self, text: &str) {
        if text.len() > self.text.len() && text.len() > self.base.len() {
            self.base = text.to_owned();
            self.ahead.clear();
        }
    }

    /// A device that joins mid-reply keeps following it. The "…" marks text it has not received yet.
    fn assembled(&self) -> String {
        let mut out = if self.text.len() >= self.base.len() {
            self.text.clone()
        } else {
            self.base.clone()
        };
        let mut next = self.next;
        for (idx, piece) in &self.ahead {
            if *idx != next {
                out.push('…');
            }
            out.push_str(piece);
            next = idx.saturating_add(1);
        }
        out.push_str(&self.fallback);
        out
    }
}

#[derive(Debug, Default, Clone)]
struct ThreadStreamState {
    assistant: Option<StreamItemBuffer>,
    reasoning: Option<StreamItemBuffer>,
    finalized_items: HashSet<String>,
}

#[derive(Debug, Clone)]
struct ActiveMetaSub {
    id: String,
    live: bool,
    cursor: MetaStreamCursor,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingMetaUpdate {
    thread_id: String,
    update: MetaUpdate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    in_flight_digest: Option<String>,
}

/// Metadata that cannot be applied yet: its key or author is not known here, or its clock is ahead of ours.
#[derive(Debug, Clone)]
struct DeferredMeta {
    envelope: Value,
    digest: String,
    /// Earliest time to try again. `None` waits for a new key or device entry.
    retry_at: Option<u64>,
}

type OnStored = Arc<dyn Fn() + Send + Sync>;

tokio::task_local! {
    /// Called when the service keeps the command that this task sends.
    static ON_STORED: OnStored;
}

struct PendingCommand {
    /// Runs while the engine's data is locked, so it only passes the news on.
    on_stored: Option<OnStored>,
    waiter: oneshot::Sender<Result<Value, CommandFailure>>,
    /// The signed envelope of a command in the outbox, once handed to the relay. It is sent again under the
    /// same id after a reconnect, and the relay drops the copy it already has.
    resend: Option<Value>,
    created: std::time::Instant,
    /// Set for a file read, whose content arrives in frames beside the result.
    file: Option<FileReply>,
}

const FILE_FRAME_BYTES: usize = 65_536;

/// Hands a reply to the file read that waits for it. Gives back a reply to any other command.
fn accept_file_reply(d: &mut EngineData, body: Value) -> Option<Value> {
    let Some(reply_to) = body["replyTo"].as_str().map(str::to_owned) else {
        return Some(body);
    };
    let Some(file) = d.pending_cmd_acks.get_mut(&reply_to).and_then(|p| p.file.as_mut()) else {
        return Some(body);
    };
    if let Some(result) = file.accept(body)
        && let Some(pending) = d.pending_cmd_acks.remove(&reply_to)
    {
        let _ = pending.waiter.send(result);
    }
    None
}

/// The artifact that a message was sent from. Anything else in the field is not shown.
fn shown_via(data: &Value) -> Option<Value> {
    let via = &data["via"];
    let artifact = via["artifact"].as_str().filter(|id| crate::live_records::is_artifact_id(id))?;
    let version = via["version"].as_u64().filter(|n| *n > 0)?;
    (via["kind"] == "artifact").then(|| json!({ "artifact": artifact, "version": version }))
}

/// What the page may know of the files in a record: not where they are kept, and not their keys.
fn shown_attachments(data: &Value) -> Vec<Value> {
    data["attachments"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| json!({ "id": a["id"], "name": a["name"], "size": a["size"], "mime": a["mime"] }))
        .collect()
}

/// Collects the reply to one file read (docs/protocol.md §5.6).
#[derive(Default)]
struct FileReply {
    limit: usize,
    frames: BTreeMap<usize, Vec<u8>>,
    result: Option<Value>,
}

impl FileReply {
    /// `None` while parts are missing, then the result with its verified content in `file.data`.
    fn accept(&mut self, body: Value) -> Option<Result<Value, CommandFailure>> {
        let invalid = || Some(Err(CommandFailure::Rejected("invalid".into())));
        if body["op"] == "result_frame" {
            let (Some(seq), Some(data)) = (body["seq"].as_u64(), body["data"].as_str()) else {
                return None;
            };
            let seq = usize::try_from(seq).ok().filter(|seq| *seq < self.limit / FILE_FRAME_BYTES)?;
            let data = URL_SAFE_NO_PAD.decode(data).ok().filter(|d| d.len() <= FILE_FRAME_BYTES)?;
            self.frames.entry(seq).or_insert(data);
        } else if body["outcome"] == "accepted" {
            self.result = Some(body);
        } else {
            return Some(Err(rejection(&body)));
        }
        let result = self.result.as_ref()?;
        let (Some(count), Some(size)) = (result["blob"]["count"].as_u64(), result["blob"]["bytes"].as_u64()) else {
            return invalid();
        };
        if size > self.limit as u64 || count != size.div_ceil(FILE_FRAME_BYTES as u64) {
            return invalid();
        }
        if (self.frames.len() as u64) < count {
            return None;
        }
        let content: Vec<u8> = std::mem::take(&mut self.frames).into_values().flatten().collect();
        if content.len() as u64 != size
            || result["blob"]["sha256"].as_str() != Some(b64u(&sha256(&content)).as_str())
        {
            return invalid();
        }
        let mut result = self.result.take()?;
        result["file"]["data"] = json!(b64u(&content));
        Some(Ok(result))
    }
}

/// Runs when it goes out of scope, so also when the future that holds it is dropped.
struct OnDrop<F: FnMut()>(F);

impl<F: FnMut()> Drop for OnDrop<F> {
    fn drop(&mut self) {
        (self.0)();
    }
}

enum CommandFailure {
    Rejected(String),
    Refused { code: String, retry_at: Option<i64>, detail: Option<String> },
    Moved { code: String, to: String },
    Unknown,
}

enum OutboundSyncAction {
    OpenThread {
        thread_id: String,
    },
    SendRaw {
        raw: Value,
    },
    ResendCommand {
        envelope: Value,
    },
    RequestDevs {
        account: String,
        after: u64,
    },
    RequestGrants {
        after: u64,
    },
    RequestDiscs {
        account: String,
        after: Option<String>,
    },
    SubscribeThread {
        thread_id: String,
        epoch: u64,
        after: u64,
        meta_resume: Option<(String, MetaStreamCursor)>,
    },
    AckMetaPage {
        thread_id: String,
        id: String,
        next: MetaStreamCursor,
    },
    PublishMetaRaw {
        raw_json: String,
    },
}

struct PendingAccountSession {
    account_id: String,
    email: String,
    http_origin: String,
    ws_url: String,
    session_cookie: Zeroizing<String>,
}

struct ActivePairingJoin {
    cancel_tx: Option<oneshot::Sender<()>>,
    handle: JoinHandle<()>,
}

/// The single in-progress browser OAuth sign-in. `poll_secret` never leaves the engine except in
/// the body of `POST /v0/auth/oauth/poll` or `/exchange`; only the `state` derived from it is put in `start_url`.
struct PendingOAuthSignIn {
    attempt_id: u64,
    provider: OAuthProvider,
    http_origin: String,
    ws_url: String,
    start_url: String,
    state: String,
    poll_secret: Zeroizing<String>,
    /// Receives the one-time code; absent when no loopback port could be opened.
    returns: Option<OAuthReturnListener>,
    expires_at_ms: u64,
    /// A poll (or the sign-in completion that follows a successful one) is running for this attempt.
    poll_in_flight: bool,
}

impl std::fmt::Debug for PendingOAuthSignIn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // `start_url` carries the state; it is not a secret but there is no reason to log it either.
        f.debug_struct("PendingOAuthSignIn")
            .field("attempt_id", &self.attempt_id)
            .field("provider", &self.provider)
            .field("http_origin", &self.http_origin)
            .field("expires_at_ms", &self.expires_at_ms)
            .field("poll_in_flight", &self.poll_in_flight)
            .field("poll_secret", &"<redacted>")
            .finish_non_exhaustive()
    }
}

static NEXT_OAUTH_ATTEMPT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Launches a URL in the user's browser; replaceable so tests and headless hosts never spawn one.
type BrowserOpener = Arc<dyn Fn(&str) -> Result<(), ArtifactHostError> + Send + Sync>;

/// Marks an OAuth attempt's poll as finished when the polling future ends or is dropped: releases
/// the in-flight flag, or removes the attempt once it reached a final answer.
struct OAuthPollGuard {
    inner: Arc<EngineInner>,
    attempt_id: u64,
    clear_on_drop: bool,
}

impl Drop for OAuthPollGuard {
    fn drop(&mut self) {
        let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .pending_oauth
            .as_ref()
            .is_some_and(|p| p.attempt_id == self.attempt_id)
        {
            if self.clear_on_drop {
                guard.pending_oauth = None;
            } else if let Some(pending) = guard.pending_oauth.as_mut() {
                pending.poll_in_flight = false;
            }
        }
    }
}

fn oauth_error(code: &str, message: impl Into<String>) -> EngineError {
    EngineError::OAuthSignIn {
        code: code.to_owned(),
        message: message.into(),
    }
}

fn oauth_no_pending_error() -> EngineError {
    oauth_error("no_pending", "no OAuth sign-in is in progress")
}

fn oauth_expired_error() -> EngineError {
    oauth_error(
        "expired",
        "the login request expired; start the sign-in again",
    )
}

fn oauth_cancelled_error() -> EngineError {
    oauth_error("cancelled", "the OAuth sign-in was cancelled")
}

/// Whether a failed poll says nothing about the attempt itself (network blip, throttling, gateway
/// error): the server keeps its entry in all of these, so the attempt stays alive.
fn oauth_poll_error_is_transient(err: &AccountHttpError) -> bool {
    match err {
        AccountHttpError::Transport(_) => true,
        AccountHttpError::HttpStatus { status, .. } => *status == 429 || *status >= 500,
        _ => false,
    }
}

/// Maps a final (non-transient) poll failure to an `EngineError`, keeping the server's error code.
fn oauth_poll_failure(err: AccountHttpError) -> EngineError {
    let AccountHttpError::HttpStatus { status, message } = &err else {
        return EngineError::AccountHttp(err);
    };
    let server_code = serde_json::from_str::<Value>(message)
        .ok()
        .and_then(|body| body.get("error").and_then(Value::as_str).map(str::to_owned))
        .filter(|code| {
            (1..=64).contains(&code.len())
                && code
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        });
    match (*status, server_code.as_deref()) {
        (410, _) | (_, Some("expired")) => oauth_expired_error(),
        (_, Some("oauth_failed")) => oauth_error(
            "oauth_failed",
            "authorization was cancelled or could not be completed in the browser",
        ),
        (_, Some("account_disabled")) => {
            oauth_error("account_disabled", "this account has been disabled")
        }
        (status, Some(code)) => oauth_error(
            code,
            format!("the account service rejected the sign-in (HTTP {status})"),
        ),
        (status, None) => oauth_error(
            "oauth_failed",
            format!("the account service rejected the sign-in (HTTP {status})"),
        ),
    }
}

struct EngineData {
    mode: EngineMode,
    state: AppState,
    thread_details: thread_changes::ThreadDetails,
    /// How often a window was told what there is.
    looks: u64,
    artifact_blobs: HashMap<String, (String, Vec<u8>)>,
    /// Latest verified active version of each artifact keyed by `(thread_id, artifact_id)`.
    verified_artifacts: HashMap<(String, String), ActiveArtifact>,
    /// Downloaded and verified artifact plaintext, oldest first (at most `MAX_CACHED_ARTIFACTS`).
    live_artifact_content: Vec<LoadedArtifact>,
    /// Loopback sessions serving the current version of Live artifacts, oldest first.
    live_artifact_sessions: Vec<LiveArtifactSession>,
    /// Sessions whose artifact was replaced or deleted and that still have to be stopped.
    retired_artifact_sessions: Vec<u32>,
    /// Local device identity used for Ed25519 signing (approval receipts, relay auth, commands).
    identity: DeviceIdentity,
    /// Verified append-only Bosun device list for the active account (§11.2).
    device_list: Option<DeviceList>,
    /// Verified account & per-thread epoch key material opened from signed `grant` envelopes.
    keyring: Option<Keyring>,
    /// Whether the active local device has been revoked in the verified `DeviceList`.
    local_device_revoked: bool,
    /// Whether the connected relay advertised `metaResume: true` in `welcome`.
    relay_supports_meta_resume: bool,
    /// Whether the initial `devs` catch-up completed on the current socket (`devs_end.more == false`).
    devs_synced: bool,
    /// Last `devs` `after` cursor requested on the current socket (zero-progress loop guard).
    last_devs_after: Option<u64>,
    /// Highest verified `grants` row cursor (persisted across reconnects & cold restarts).
    grant_cursor: u64,
    /// Last `grants` `after` cursor requested on the current socket (zero-progress loop guard).
    last_grants_after: Option<u64>,
    /// Last `discs` `after` author cursor requested on the current socket (zero-progress loop guard).
    last_discs_after: Option<String>,
    /// Verified raw `grant` envelopes (sealed boxes, never plaintext keys) persisted for cold restart re-verification.
    verified_grant_envelopes: Vec<Value>,
    grants_unsaved: bool,
    grants_saved: Option<std::time::Instant>,
    /// A task that saves them is waiting.
    grants_save_due: bool,
    /// Latest verified raw `disc` envelope per machine author persisted for cold restart re-verification.
    verified_disc_envelopes: HashMap<String, Value>,
    /// Buffered out-of-order `dev` entries awaiting genesis/predecessor entries.
    pending_dev_entries: Vec<Value>,
    /// Buffered `grant` envelopes awaiting verified `DeviceList` entries/checkpoints.
    pending_grants: Vec<Value>,
    /// Buffered `disc` envelopes awaiting account key grants in `Keyring`.
    pending_discoveries: Vec<Value>,
    /// Buffered `rec` envelopes awaiting thread key grants in `Keyring`.
    pending_records: waiting_records::WaitingRecords,
    /// Thread IDs subscribed on the current Relay socket connection (cleared on reconnect).
    subscribed_threads: HashSet<String>,
    /// The subscribed threads whose stored records have all arrived.
    caught_up_threads: HashSet<String>,
    /// Latest verified `(epoch, seq, hash, frame_key)` applied per thread for chain verification & incremental resume.
    thread_record_heads: HashMap<String, (u64, u64, [u8; 32], String)>,
    /// Highest incoming message/card record position per thread for deterministic unread calculation.
    thread_latest_incoming_pos: HashMap<String, ReadPosition>,
    /// In-memory frame replay window fallback (SQLCipher `LocalStore::accept_frame` is primary when open).
    frame_replay: FrameReplayWindow,
    /// Ephemeral live streaming assembly buffers per thread (cleared on final record, interrupt, or disconnect).
    thread_streams: HashMap<String, ThreadStreamState>,
    /// Local HLC clock for authoring `meta` updates (`readUpTo`, `pinned`, `archived`).
    hlc_clock: HlcClock,
    /// Merged LWW metadata state per thread.
    thread_meta_states: HashMap<String, MetaState>,
    /// Persisted incremental `MetaStreamCursor` per thread (`metaResume`).
    thread_meta_cursors: HashMap<String, MetaStreamCursor>,
    /// Active `metaResume` subscription tracking on the current connection.
    thread_meta_subs: HashMap<String, ActiveMetaSub>,
    /// Already-applied metadata envelope digests (deduplication across echoes & reconnects).
    seen_meta_digests: HashSet<String>,
    /// Queued outbound metadata updates persisted across disconnects & cold restarts.
    pending_outbound_meta: Vec<PendingMetaUpdate>,
    /// Live online device IDs from `welcome` and `presence` frames.
    online_devices: HashSet<String>,
    /// Latest verified discovery envelope sequence per machine author (prevents stale replay).
    latest_discovery_seq: HashMap<String, u64>,
    /// Verified machine-wide permission cap learned from encrypted discovery `permissionCaps`.
    machine_permission_caps: HashMap<String, PermissionMode>,
    /// Verified per-runtime permission caps per machine learned from encrypted discovery.
    machine_runtime_caps: HashMap<String, HashMap<RuntimeId, PermissionMode>>,
    /// Verified peer Ed25519 signing pubkeys per machine (populated from verified `DeviceList`).
    machine_sign_pks: HashMap<String, [u8; 32]>,
    /// Verified peer X25519 box pubkeys per machine (populated from verified `DeviceList`).
    machine_box_pks: HashMap<String, [u8; 32]>,
    /// Latest verified `"thread"` header state per thread (writer, runtime, runtimeEpoch, imported).
    /// Cross-runtime switches (`thread_runtime_switch`) require a verified header and its exact epoch.
    verified_thread_headers: HashMap<String, VerifiedThreadHeader>,
    /// Wire identifiers of verified `secret_request` records keyed by `(thread_id, request_id)`.
    secret_wire: HashMap<(String, String), SecretWire>,
    /// Metadata envelopes waiting for a key, a device entry or the clock, per thread.
    deferred_meta: HashMap<String, Vec<DeferredMeta>>,
    /// Titles from `thread` records. A `title` metadata value is shown instead while it is set.
    record_titles: HashMap<String, String>,
    /// Full texts of dispatched subtasks, by the machine that sent them and the attempt.
    /// Pending live daemon `command_result` acknowledgments keyed by command ID.
    pending_cmd_acks: HashMap<String, PendingCommand>,
    /// Open `blob_put` / `blob_commit` exchanges on the account relay, keyed by exchange id.
    pending_blob_exchanges: HashMap<String, oneshot::Sender<Value>>,
    /// The relay's `welcome` said this account binds stored blobs to their thread.
    relay_thread_delete: bool,
    /// The connected relay said that it stores files.
    relay_stores_files: bool,
    ended: ended_threads::EndedThreads,
    snapshots: snapshots::Snapshots,
    /// Authenticated HTTP account session retained solely for completing pending device approval.
    pending_account_session: Option<PendingAccountSession>,
    /// Tells the sign-in that waits whether this computer may leave the account that refused it.
    switch_answer: Option<oneshot::Sender<bool>>,
    device_profiles: device_profiles::DeviceProfiles,
    account_choices: account_choices::AccountChoices,
    machine_replacements: machine_replacements::MachineReplacements,
    storage_log: user_storage::StorageLog,
    copies_of_earlier_threads: HashMap<String, String>,
    /// The single in-progress browser OAuth sign-in, if any.
    pending_oauth: Option<PendingOAuthSignIn>,
    /// The HTTP session that changes sign-in methods. Lives in memory only.
    login_methods_session: Option<Zeroizing<String>>,
    /// Whether the page for them is on the screen.
    login_methods_open: bool,
    login_link: Option<login_methods::OpenLink>,
    /// Active outgoing secondary-device pairing task (Mac as Joiner).
    active_pairing_join: Option<ActivePairingJoin>,
    /// Active incoming device-approval decision responders (Mac as Sponsor).
    /// The open invite for a machine, if any.
    machine_invite: Option<machine_invite::ActiveMachineInvite>,
    /// Deduplication set of rendezvous IDs already handled on this session.
    seen_join_announcements: HashSet<String>,
    answered_sign_ins: handover::AnsweredSignIns,
    /// Verified local-mode account ID while connected directly to local `bosund` (`LocalOnly`).
    local_direct_account_id: Option<String>,
    /// Verified local daemon device ID while connected directly to local `bosund` (`LocalOnly`).
    local_direct_daemon_device: Option<String>,
    /// Verified local Mac machine device ID reconciled for the active cloud account.
    local_machine_device_id: Option<String>,
    /// Whether signed-in sessions automatically reconcile/auto-provision the local Mac daemon.
    local_machine_auto_provision: bool,
    local_daemon_home: Option<PathBuf>,
    local_socket_dir: Option<PathBuf>,
    bundled_cli_bin: Option<PathBuf>,
    /// `(account_id, relay_url)` last reconciled on this session to prevent redundant probes.
    local_machine_reconciled_key: Option<(String, String)>,
    local_machine_reconcile_in_flight: bool,
    /// Deduplication key for local-daemon startup/pairing/conflict notices on this session.
    /// Authoritative running `run` item ID per thread so intermediate completed assistant
    /// commentary never clears `is_running` before the run reaches a terminal state.
    active_run_items: HashMap<String, String>,
    /// Authoritative Wake/Cron jobs grouped by owning machine ID.
    wake_jobs_by_machine: HashMap<String, Vec<WakeJobView>>,
    /// Authoritative mapping `job_id -> machine_id` so mutations never guess a machine.
    wake_owner_machine: HashMap<String, String>,
    /// Monotonic per-machine mutation generation preventing stale `wake_list` overwrites.
    wake_mutation_gen: HashMap<String, u64>,
    dev_token: Option<String>,
    relay_handle: Option<RelayHandle>,
    active_stream_tasks: HashMap<String, JoinHandle<()>>,
}

/// Wire identifiers of a verified `secret_request` record: an answer must repeat the daemon's
/// request id and binding, and may only name a delivery the request offered.
#[derive(Debug, Clone)]
struct SecretWire {
    item_id: String,
    bind: String,
    /// The request declares a consumer, so `use` delivery is offered.
    offers_use: bool,
    /// The request declares a runtime login, so `runtime_login` delivery is offered.
    offers_login: bool,
}

impl SecretWire {
    fn offers(&self, delivery: SecretDelivery) -> bool {
        match delivery {
            SecretDelivery::Use => self.offers_use,
            SecretDelivery::RuntimeLogin => self.offers_login,
            SecretDelivery::File => true,
        }
    }

    /// The least exposing delivery this request offers: `use` keeps the value inside the daemon,
    /// `runtime_login` hands it to the runtime once, `file` leaves it readable on disk.
    fn least_exposing_delivery(&self) -> SecretDelivery {
        if self.offers_use {
            SecretDelivery::Use
        } else if self.offers_login {
            SecretDelivery::RuntimeLogin
        } else {
            SecretDelivery::File
        }
    }
}

#[derive(Debug, Clone)]
struct VerifiedThreadHeader {
    writer_id: String,
    runtime: RuntimeId,
    runtime_epoch: u64,
    imported: bool,
}

struct EngineInner {
    data: Mutex<EngineData>,
    store: Mutex<Option<LocalStore>>,
    credentials: Arc<dyn CredentialStore>,
    artifact_host: ArtifactHost,
    /// Browser launcher used for OAuth sign-in (`open_in_system_browser` unless overridden).
    oauth_browser_opener: Mutex<BrowserOpener>,
    /// Signalled when the browser brings an OAuth sign-in back to this machine.
    oauth_returned: Arc<Notify>,
    /// Held by who replaces a daemon that gives no answer, until the new one runs.
    daemon_replacement: tokio::sync::Mutex<()>,
    /// A newer daemon waits for the work of the running one.
    daemon_update_waits: std::sync::atomic::AtomicBool,
    /// What holds the daemon's socket gives no answer and could not be ended.
    daemon_is_stuck: std::sync::atomic::AtomicBool,
    tx: broadcast::Sender<AppState>,
    watch_tx: watch::Sender<AppState>,
    direct: broadcast::Sender<DirectEvent>,
    /// Held while this device removes another or changes the account key after a removal.
    device_removal: Arc<tokio::sync::Mutex<()>>,
    publishing: publish_website::PublishDesk,
    /// Held while this computer is taken out of an account.
    leaving: tokio::sync::Mutex<()>,
    background: Mutex<background::Background>,
    /// References of files that were stored before their message, by thread and attachment.
    uploaded: Mutex<HashMap<(String, String), Value>>,
}

/// Thread-safe, cheaply cloneable Bosun Desktop client engine for GPUI.
#[derive(Clone)]
pub struct ClientEngine {
    inner: Arc<EngineInner>,
}

impl ClientEngine {
    /// Creates a rich, interactive demo backend with live simulated streaming, working artifact
    /// loopback serving, multi-machine projects, approvals/questions/plans/secrets, and usage data.
    pub fn new_demo() -> Self {
        let world = build_demo_world();
        let initial_state = world.state.clone();
        let (tx, _) = broadcast::channel(64);
        let (watch_tx, _) = watch::channel(initial_state);
        let identity = create_device(DeviceRole::Client);
        let hlc_clock = HlcClock::new(identity.device.clone());

        let inner = EngineInner {
            leaving: Default::default(),
            background: Default::default(),
            uploaded: Default::default(),
            direct: broadcast::Sender::new(DIRECT_EVENTS),
            data: Mutex::new(EngineData {
                mode: EngineMode::Demo,
                state: world.state,
                looks: 0,
                thread_details: world.thread_details.into(),
                artifact_blobs: world.artifact_blobs,
                verified_artifacts: HashMap::new(),
                live_artifact_content: Vec::new(),
                live_artifact_sessions: Vec::new(),
                retired_artifact_sessions: Vec::new(),
                identity,
                device_list: None,
                keyring: None,
                local_device_revoked: false,
                relay_supports_meta_resume: false,
                devs_synced: false,
                last_devs_after: None,
                grant_cursor: 0,
                last_grants_after: None,
                last_discs_after: None,
                verified_grant_envelopes: Vec::new(),
                grants_unsaved: false,
                grants_saved: None,
                grants_save_due: false,
                verified_disc_envelopes: HashMap::new(),
                pending_dev_entries: Vec::new(),
                pending_grants: Vec::new(),
                pending_discoveries: Vec::new(),
                pending_records: Default::default(),
                subscribed_threads: HashSet::new(),
                caught_up_threads: HashSet::new(),
                thread_record_heads: HashMap::new(),
                thread_latest_incoming_pos: HashMap::new(),
                frame_replay: FrameReplayWindow::new(),
                thread_streams: HashMap::new(),
                hlc_clock,
                thread_meta_states: HashMap::new(),
                thread_meta_cursors: HashMap::new(),
                thread_meta_subs: HashMap::new(),
                seen_meta_digests: HashSet::new(),
                pending_outbound_meta: Vec::new(),
                online_devices: HashSet::new(),
                latest_discovery_seq: HashMap::new(),
                machine_permission_caps: HashMap::new(),
                machine_runtime_caps: HashMap::new(),
                machine_sign_pks: HashMap::new(),
                machine_box_pks: HashMap::new(),
                verified_thread_headers: HashMap::new(),
                secret_wire: HashMap::new(),
                pending_cmd_acks: HashMap::new(),
                deferred_meta: HashMap::new(),
                record_titles: HashMap::new(),
                pending_blob_exchanges: HashMap::new(),
                relay_thread_delete: false,
                relay_stores_files: false,
                ended: Default::default(),
                snapshots: Default::default(),
                device_profiles: Default::default(),
                account_choices: Default::default(),
                copies_of_earlier_threads: Default::default(),
                machine_replacements: Default::default(),
            storage_log: Default::default(),
                pending_account_session: None,
                switch_answer: None,
                pending_oauth: None,
                login_methods_session: None,
                login_methods_open: false,
                login_link: None,
                active_pairing_join: None,
                machine_invite: None,
                seen_join_announcements: HashSet::new(),
                answered_sign_ins: Default::default(),
                local_direct_account_id: None,
                local_direct_daemon_device: None,
                local_machine_device_id: None,
                local_machine_auto_provision: false,
                local_daemon_home: None,
                local_socket_dir: None,
                bundled_cli_bin: None,
                local_machine_reconciled_key: None,
                local_machine_reconcile_in_flight: false,
                active_run_items: HashMap::new(),
                wake_jobs_by_machine: HashMap::new(),
                wake_owner_machine: HashMap::new(),
                wake_mutation_gen: HashMap::new(),
                dev_token: None,
                relay_handle: None,
                active_stream_tasks: HashMap::new(),
            }),
            store: Mutex::new(None),
            credentials: Arc::new(MemoryCredentialStore::new()),
            artifact_host: ArtifactHost::new(),
            oauth_browser_opener: Mutex::new(Arc::new(open_in_system_browser) as BrowserOpener),
                oauth_returned: Arc::default(),
                daemon_replacement: tokio::sync::Mutex::default(),
                daemon_update_waits: Default::default(),
                daemon_is_stuck: Default::default(),
            tx,
            watch_tx,
            device_removal: Default::default(),
            publishing: Default::default(),
        };
        Self {
            inner: Arc::new(inner),
        }
    }

    /// Returns `true` if `data_dir` contains an existing SQLCipher database (indicating prior live enrollment/state).
    pub fn has_persisted_store(data_dir: &std::path::Path) -> bool {
        data_dir.join("client.sqlite").is_file()
    }

    /// Creates a live backend backed by SQLCipher `LocalStore`, `CredentialStore`, local `bosund`
    /// discovery, `ArtifactHost`, and live Relay WebSocket transport.
    ///
    /// On cold restart against an existing `data_dir` + `CredentialStore`, this restores the same
    /// device identity from `CredentialStore` (never plaintext on disk) and cryptographically
    /// re-verifies cached `DeviceList`, sealed `grant` envelopes, encrypted `disc` inventories,
    /// thread record cursors/timelines, and `meta` state so offline viewing works immediately and
    /// reconnecting fetches only incremental deltas from verified cursors.
    pub fn new_live(config: LiveEngineConfig) -> Result<Self, EngineError> {
        let (mut store, old_client_backup) = match &config.data_dir {
            Some(dir) => LocalStore::open_replacing_old_client(dir, config.credentials.as_ref())?,
            None => (LocalStore::open_in_memory()?, None),
        };

        // 1. Inspect existing persisted profile, account binding, and credential store BEFORE
        // writing any credentials or mutating SQLCipher settings.
        let stored_profile: Option<StoredAccountProfile> =
            match store.get_setting(None, SETTING_ACCOUNT_PROFILE)? {
                // Signing out can leave an explicit null behind.
                None | Some(Value::Null) => None,
                Some(raw) => Some(serde_json::from_value::<StoredAccountProfile>(raw).map_err(
                    |e| EngineError::InvalidInput(format!("corrupted local account profile: {e}")),
                )?),
            };
        let bound_account: Option<String> = store
            .get_setting(None, "projection-account-v0")?
            .and_then(|v| v.as_str().map(str::to_owned));

        let stored_sign = config.credentials.get_bytes(&CredentialKey::DeviceSigning)?;
        let stored_box = config
            .credentials
            .get_bytes(&CredentialKey::DeviceEncryption)?;
        let stored_identity: Option<DeviceIdentity> = match (stored_sign, stored_box) {
            (Some(s), Some(b)) => {
                let sign_seed = stored_device_key(&s)
                    .ok_or(EngineError::Credential(CredentialError::Unreadable))?;
                let box_secret = stored_device_key(&b)
                    .ok_or(EngineError::Credential(CredentialError::Unreadable))?;
                Some(device_from_secrets(DeviceRole::Client, sign_seed, box_secret))
            }
            (None, None) => None,
            _ => {
                // Half-written or corrupted credential pair: never silently overwrite or wipe.
                return Err(EngineError::Credential(CredentialError::Unreadable));
            }
        };

        // 2. Enforce account binding BEFORE mutating credentials or SQLCipher profile/settings.
        let effective_account_id = config
            .account_id
            .clone()
            .or_else(|| stored_profile.as_ref().map(|p| p.account_id.clone()))
            .or_else(|| bound_account.clone());
        if let Some(ref existing_acc) = bound_account
            && let Some(ref req_acc) = effective_account_id
            && existing_acc != req_acc
        {
            return Err(EngineError::AccountMismatch {
                existing: existing_acc.clone(),
                requested: req_acc.clone(),
            });
        }
        if let Some(ref prof) = stored_profile
            && let Some(ref req_acc) = effective_account_id
            && !prof.account_id.is_empty()
            && prof.account_id != *req_acc
        {
            return Err(EngineError::AccountMismatch {
                existing: prof.account_id.clone(),
                requested: req_acc.clone(),
            });
        }

        // 3. Enforce device identity consistency across explicit config, CredentialStore, and
        // persisted SQLCipher profile BEFORE mutating any credentials or profile state.
        let identity = match (config.device_identity.clone(), stored_identity.clone()) {
            (Some(explicit), Some(existing)) => {
                if explicit.device != existing.device {
                    return Err(EngineError::DeviceMismatch {
                        existing: existing.device.clone(),
                        requested: explicit.device.clone(),
                    });
                }
                if let Some(ref prof) = stored_profile
                    && !prof.device_id.is_empty()
                    && prof.device_id != explicit.device
                {
                    return Err(EngineError::DeviceMismatch {
                        existing: prof.device_id.clone(),
                        requested: explicit.device.clone(),
                    });
                }
                explicit
            }
            (Some(explicit), None) => {
                if let Some(ref prof) = stored_profile
                    && !prof.device_id.is_empty()
                    && prof.device_id != explicit.device
                {
                    return Err(EngineError::DeviceMismatch {
                        existing: prof.device_id.clone(),
                        requested: explicit.device.clone(),
                    });
                }
                explicit
            }
            (None, Some(existing)) => {
                if let Some(ref prof) = stored_profile
                    && !prof.device_id.is_empty()
                    && prof.device_id != existing.device
                {
                    return Err(EngineError::DeviceMismatch {
                        existing: prof.device_id.clone(),
                        requested: existing.device.clone(),
                    });
                }
                existing
            }
            (None, None) => {
                if let Some(ref prof) = stored_profile
                    && !prof.device_id.is_empty()
                {
                    // An existing local profile is bound to a specific device, yet device signing
                    // credentials are missing: never silently generate a replacement device or
                    // overwrite the profile.
                    return Err(EngineError::Store(LocalStoreError::CredentialMissing));
                }
                create_device(DeviceRole::Client)
            }
        };

        let effective_email = config
            .email
            .clone()
            .or_else(|| stored_profile.as_ref().map(|p| p.email.clone()));
        let effective_relay_url = if config.relay_url != LiveEngineConfig::default().relay_url
            || stored_profile.is_none()
        {
            config.relay_url.clone()
        } else {
            stored_profile
                .as_ref()
                .map(|p| p.relay_url.clone())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| config.relay_url.clone())
        };
        let effective_account_url = if config.account_url != LiveEngineConfig::default().account_url
            || stored_profile.is_none()
        {
            config.account_url.clone()
        } else {
            stored_profile
                .as_ref()
                .map(|p| p.account_url.clone())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| config.account_url.clone())
        };

        // 4. All account & device invariants passed — persist device keys only when an enrolled
        // account is actually bound (never pollute Keychain while signed out).
        if config.data_dir.is_some()
            && stored_identity.is_none()
            && effective_account_id.is_some()
        {
            config
                .credentials
                .set_bytes(&CredentialKey::DeviceSigning, &identity.sign_seed)?;
            config
                .credentials
                .set_bytes(&CredentialKey::DeviceEncryption, &identity.box_secret)?;
        }

        let mut startup_warnings: Vec<(String, String)> = Vec::new();
        if let Some(backup) = &old_client_backup {
            startup_warnings.push((
                "Sign in again".into(),
                format!(
                    "This version can't read the data of the previous Bosun app. It was moved to {}.",
                    backup.display()
                ),
            ));
        }
        if let Some(ref acc_id) = effective_account_id {
            if !store.bind_account(acc_id)? {
                let existing = store
                    .get_setting(None, "projection-account-v0")?
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_else(|| "unknown".into());
                return Err(EngineError::AccountMismatch {
                    existing,
                    requested: acc_id.clone(),
                });
            }
            let next_profile = StoredAccountProfile {
                account_id: acc_id.clone(),
                device_id: identity.device.clone(),
                email: effective_email
                    .clone()
                    .unwrap_or_else(|| "signed-in@bosun.sh".into()),
                relay_url: effective_relay_url.clone(),
                account_url: effective_account_url.clone(),
            };
            store.set_setting(
                None,
                SETTING_ACCOUNT_PROFILE,
                serde_json::to_value(&next_profile).unwrap_or(Value::Null),
            )?;
        }

        let discovery = editor::discover_editors();
        let local_status = editor::inspect_local_daemon(
            config.local_socket_dir.as_deref(),
            config.local_daemon_home.as_deref(),
        );
        let installed_editors: Vec<_> = discovery
            .programs
            .installed()
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        let preferred_editor = installed_editors.first().copied();

        // Only enter `LocalOnly` when a local daemon is explicitly running in local-only mode
        // (`local_mode == true && !paired`). A Mac already paired via CLI (`paired == true`) or a
        // clean first run starts at `SignedOut` so the user signs in cleanly and reuses/enrolls.
        // A computer that was used without an account before goes straight back to that.
        let first_run = local_use::FirstRun::load(&store)?;
        let can_enter_local_only = !local_status.paired
            && (first_run.local_use || (local_status.running && local_status.local_mode));

        let auth_state = match (effective_account_id.clone(), effective_email.clone()) {
            (Some(account_id), Some(email)) => AuthState::SignedIn {
                account_id,
                device_id: identity.device.clone(),
                email,
            },
            (Some(account_id), None) => AuthState::SignedIn {
                account_id,
                device_id: identity.device.clone(),
                email: "signed-in@bosun.sh".into(),
            },
            _ if can_enter_local_only => AuthState::LocalOnly,
            _ => AuthState::SignedOut,
        };

        let state = AppState {
            auth_state,
            connection_state: ConnectionState::Disconnected,
            onboarding_completed: effective_account_id.is_some() || can_enter_local_only,
            theme_mode: ThemeMode::System,
            usage_chart_style: UsageChartStyle::Swimlanes,
            machines: vec![],
            projects: vec![],
            threads: vec![],
            attention: vec![],
            selected_thread_id: None,
            active_thread: None,
            subtasks: vec![],
            incoming_tasks: vec![],
            wake_jobs: vec![],
            usage: UsageSnapshotView {
                window_label: "Last 14 days".into(),
                total_tokens: 0,
                total_cost_usd: 0.0,
                active_sessions: 0,
                daily: vec![],
                by_runtime: vec![],
                quotas: vec![],
            },
            settings: SettingsView {
                relay_url: effective_relay_url,
                account_url: effective_account_url,
                keep_awake_when_running: true,
                preferred_editor,
                installed_editors,
                local_daemon_running: local_status.running,
                local_machine_offer: None,
                thread_deletion: false,
                local_machine: Some(local_machine::this_computer()),
                earlier_sign_in_unreadable: false,
                earlier_sign_in_locked: false,
                agent_setup_done: first_run.agent_setup_done,
                account_switch: None,
                usage_limit: None,
                website: None,
                machine_replacements: Default::default(),
                storage: None,
                pending_account: first_run.pending_account,
                default_workspace_mode: WorkspaceMode::Worktree,
                default_permission_mode: PermissionMode::AutoEdit,
            },
            removed_machine_ids: Vec::new(),
            deleted_thread_ids: Vec::new(),
            server_away: false,
            account_refusal: None,
            toasts: vec![],
        };

        let initial_device_list = effective_account_id
            .as_deref()
            .and_then(|acc| DeviceList::new(acc).ok());
        let initial_keyring = effective_account_id.as_deref().map(Keyring::new);
        let hlc_clock = HlcClock::new(identity.device.clone());

        let mut engine_data = EngineData {
            mode: EngineMode::Live,
            state,
            looks: 0,
            thread_details: Default::default(),
            artifact_blobs: HashMap::new(),
            verified_artifacts: HashMap::new(),
            live_artifact_content: Vec::new(),
            live_artifact_sessions: Vec::new(),
            retired_artifact_sessions: Vec::new(),
            identity,
            device_list: initial_device_list,
            keyring: initial_keyring,
            local_device_revoked: false,
            relay_supports_meta_resume: false,
            devs_synced: false,
            last_devs_after: None,
            grant_cursor: 0,
            last_grants_after: None,
            last_discs_after: None,
            verified_grant_envelopes: Vec::new(),
            grants_unsaved: false,
            grants_saved: None,
            grants_save_due: false,
            verified_disc_envelopes: HashMap::new(),
            pending_dev_entries: Vec::new(),
            pending_grants: Vec::new(),
            pending_discoveries: Vec::new(),
            pending_records: Default::default(),
            subscribed_threads: HashSet::new(),
            caught_up_threads: HashSet::new(),
            thread_record_heads: HashMap::new(),
            thread_latest_incoming_pos: HashMap::new(),
            frame_replay: FrameReplayWindow::new(),
            thread_streams: HashMap::new(),
            hlc_clock,
            thread_meta_states: HashMap::new(),
            thread_meta_cursors: HashMap::new(),
            thread_meta_subs: HashMap::new(),
            seen_meta_digests: HashSet::new(),
            pending_outbound_meta: Vec::new(),
            online_devices: HashSet::new(),
            latest_discovery_seq: HashMap::new(),
            machine_permission_caps: HashMap::new(),
            machine_runtime_caps: HashMap::new(),
            machine_sign_pks: HashMap::new(),
            machine_box_pks: HashMap::new(),
            verified_thread_headers: HashMap::new(),
            secret_wire: HashMap::new(),
            pending_cmd_acks: HashMap::new(),
            deferred_meta: HashMap::new(),
            record_titles: HashMap::new(),
            pending_blob_exchanges: HashMap::new(),
            relay_thread_delete: false,
            relay_stores_files: false,
            ended: Default::default(),
            snapshots: Default::default(),
            device_profiles: Default::default(),
            account_choices: Default::default(),
            machine_replacements: Default::default(),
            copies_of_earlier_threads: Default::default(),
            storage_log: Default::default(),
            pending_account_session: None,
            switch_answer: None,
            pending_oauth: None,
            login_methods_session: None,
            login_methods_open: false,
            login_link: None,
            active_pairing_join: None,
            machine_invite: None,
            seen_join_announcements: HashSet::new(),
            answered_sign_ins: Default::default(),
            local_direct_account_id: None,
            local_direct_daemon_device: None,
            local_machine_device_id: None,
            local_machine_auto_provision: config.local_machine_auto_provision,
            local_daemon_home: config.local_daemon_home,
            local_socket_dir: config.local_socket_dir,
            bundled_cli_bin: config.bundled_cli_bin,
            local_machine_reconciled_key: None,
            local_machine_reconcile_in_flight: false,
            active_run_items: HashMap::new(),
            wake_jobs_by_machine: HashMap::new(),
            wake_owner_machine: HashMap::new(),
            wake_mutation_gen: HashMap::new(),
            dev_token: config.dev_token,
            relay_handle: None,
            active_stream_tasks: HashMap::new(),
        };

        // 3. Cryptographically re-verify cached envelopes & restore verified offline state from SQLCipher.
        if let Some(ref acc_id) = effective_account_id {
            // Up to 0.1.6 a sign-in left the threads from before it in the store.
            store.drop_threads_of_other_accounts(acc_id)?;
            restore_verified_state_from_store(&mut engine_data, &store, acc_id, &mut startup_warnings)?;
            engine_data.copies_of_earlier_threads = before_sign_in::copies(&engine_data);
            before_sign_in::move_unsent(&store, acc_id, &engine_data.copies_of_earlier_threads)?;
        }

        for (title, detail) in startup_warnings {
            push_toast(&mut engine_data.state, NoticeTone::Warning, title, Some(detail));
        }

        let initial_state = engine_data.state.clone();
        let (tx, _) = broadcast::channel(64);
        let (watch_tx, _) = watch::channel(initial_state);

        Ok(Self {
            inner: Arc::new(EngineInner {
                leaving: Default::default(),
            background: Default::default(),
            uploaded: Default::default(),
            direct: broadcast::Sender::new(DIRECT_EVENTS),
                data: Mutex::new(engine_data),
                store: Mutex::new(Some(store)),
                credentials: config.credentials,
                artifact_host: ArtifactHost::new(),
            oauth_browser_opener: Mutex::new(Arc::new(open_in_system_browser) as BrowserOpener),
                oauth_returned: Arc::default(),
                daemon_replacement: tokio::sync::Mutex::default(),
                daemon_update_waits: Default::default(),
                daemon_is_stuck: Default::default(),
                tx,
                watch_tx,
                device_removal: Default::default(),
                publishing: Default::default(),
            }),
        })
    }

    /// Returns a cloned snapshot of the current `AppState`.
    pub fn state(&self) -> AppState {
        self.inner
            .data
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .state
            .clone()
    }

    /// Returns verified device roster items from the active account's verified `DeviceList`
    /// (for truthful active/removed device display in Settings).
    pub fn verified_devices(&self) -> Vec<Value> {
        let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref list) = guard.device_list else {
            return Vec::new();
        };
        let mut out: Vec<Value> = Vec::new();
        let mut by_id: HashMap<String, usize> = HashMap::new();
        for raw in list.entries() {
            let Some(op) = raw.get("op").and_then(Value::as_str) else {
                continue;
            };
            let at = raw.get("at").and_then(Value::as_u64).unwrap_or(0);
            if op == "add" {
                let Some(dev_id) = raw.get("device").and_then(Value::as_str) else {
                    continue;
                };
                let role = raw.get("role").and_then(Value::as_str).unwrap_or("client");
                let machine = guard.state.machines.iter().find(|m| m.id == dev_id);
                let is_current = dev_id == guard.identity.device;
                let security_code: Vec<String> = if let Some(info) = list.get(dev_id) {
                    let mut combined = [0u8; 64];
                    combined[..32].copy_from_slice(&info.sign);
                    combined[32..].copy_from_slice(&info.box_pub);
                    let digest = sha256(&combined);
                    let hex: String = digest[..16]
                        .iter()
                        .map(|b| format!("{b:02X}"))
                        .collect();
                    (0..8)
                        .map(|i| hex[i * 4..i * 4 + 4].to_owned())
                        .collect()
                } else {
                    Vec::new()
                };
                let profile = if is_current {
                    Some(device_profiles::Profile::own())
                } else {
                    guard.device_profiles.get(dev_id).cloned()
                };
                let (name, platform) = match (machine, profile) {
                    (Some(m), _) => (m.name.clone(), m.platform.clone()),
                    (None, Some(profile)) => (profile.name, profile.platform),
                    (None, None) if role == "machine" => ("运行机器".into(), String::new()),
                    (None, None) => ("未命名设备".into(), "客户端".into()),
                };
                let online = machine
                    .map(|m| m.online)
                    .unwrap_or_else(|| {
                        (is_current && matches!(guard.state.connection_state, ConnectionState::Connected))
                            || guard.online_devices.contains(dev_id)
                    });
                let idx = out.len();
                by_id.insert(dev_id.to_owned(), idx);
                out.push(json!({
                    "device": dev_id,
                    "name": name,
                    "role": role,
                    "platform": platform,
                    "addedAt": at,
                    "current": is_current,
                    "online": online,
                    "securityCode": security_code,
                }));
            } else if op == "revoke" {
                if let Some(dev_id) = raw.get("device").and_then(Value::as_str)
                    && let Some(&idx) = by_id.get(dev_id)
                    && let Some(obj) = out[idx].as_object_mut()
                {
                    obj.insert("revokedAt".into(), json!(at));
                    obj.insert("online".into(), json!(false));
                }
            }
        }
        out
    }

    /// Returns a cloned map of all thread details (with synchronized summaries) for the
    /// local desktop shared Web UI bridge.
    pub fn all_thread_details(&self) -> HashMap<String, ThreadDetailView> {
        let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = HashMap::with_capacity(guard.thread_details.len());
        for (id, detail) in guard.thread_details.iter() {
            let mut copy = detail.clone();
            if let Some(summary) = guard.state.threads.iter().find(|t| t.id == *id) {
                copy.summary = summary.clone();
            }
            out.insert(id.clone(), copy);
        }
        out
    }

    /// Returns UTF-8 preview content for a small in-memory artifact (used for optional
    /// sandboxed preview; desktop primary open action still launches the OS system browser).
    pub fn artifact_preview_html(&self, artifact_id: &str) -> Option<String> {
        let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        let (_, bytes) = guard.artifact_blobs.get(artifact_id)?;
        if bytes.len() > 512 * 1024 {
            return None;
        }
        String::from_utf8(bytes.clone()).ok()
    }

    /// Subscribes to every `AppState` update as a Tokio broadcast stream.
    pub fn subscribe(&self) -> broadcast::Receiver<AppState> {
        self.inner.tx.subscribe()
    }

    /// Subscribes to latest-value `AppState` notifications via a Tokio watch channel.
    pub fn subscribe_watch(&self) -> watch::Receiver<AppState> {
        self.inner.watch_tx.subscribe()
    }

    /// Accesses the underlying loopback `ArtifactHost` directly (e.g. to stop sessions).
    pub fn artifact_host(&self) -> &ArtifactHost {
        &self.inner.artifact_host
    }

    /// Returns a cloned copy of the client's `DeviceIdentity` (public keys + device id).
    pub fn device_identity(&self) -> DeviceIdentity {
        self.inner
            .data
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .identity
            .clone()
    }

    /// Stops any active live Relay session cleanly and drops pending reconnects.
    /// The store stays open for this engine. To open its folder again, wait for `close`.
    pub fn disconnect_relay(&self) {
        self.end_background_work();
        let _ = self.mutate(|d| {
            if let Some(old) = d.relay_handle.take() {
                old.close();
            }
            d.subscribed_threads.clear();
            d.caught_up_threads.clear();
            if d.mode == EngineMode::Live {
                d.state.connection_state = ConnectionState::Disconnected;
            }
            Ok(())
        });
    }

    /// Finishes a sign-in once the account service has issued an HTTP session: looks the account
    /// up, stages / resumes first-device enrollment, re-joins through local keys or recovery sync,
    /// or reports that a device of the account has to hand over the keys. Shared by every sign-in method.
    async fn complete_account_sign_in(
        &self,
        client: &AccountHttpClient,
        session: AccountSession,
        http_origin: String,
        ws_url: String,
    ) -> Result<ActionOutcome, EngineError> {
        let profile = client.get_account(&session.session_cookie).await?;
        let now_ms = Utc::now().timestamp_millis().max(0) as u64;
        let login_identity = session.email.trim().to_ascii_lowercase();
        let next = profile.as_ref().map(|existing| existing.account_id.as_str());
        if let Err(err) = self.agree_to_switch(next, &session.email).await {
            let _ = client.sign_out(&session.session_cookie).await;
            return Err(err);
        }

        // 1. Inspect any resumable first-device stage in protected credentials BEFORE remote mutation.
        let mut staged_journal: Option<StagedFirstDeviceJournal> =
            match self
                .inner
                .credentials
                .get_bytes(&CredentialKey::FirstDeviceEnrollment)?
            {
                Some(raw_bytes) => {
                    let parsed = serde_json::from_slice::<StagedFirstDeviceJournal>(&raw_bytes)
                        .ok()
                        .filter(|j| {
                            j.v == 1
                                && j.relay_url == ws_url
                                && j.login_identity == login_identity
                        });
                    parsed
                }
                None => None,
            };

        // If another device won the race with a different accountId, discard our unbound stale stage.
        if let (Some(existing), Some(stage)) = (&profile, &staged_journal)
            && existing.account_id != stage.account_id
        {
            let _ = self
                .inner
                .credentials
                .delete(&CredentialKey::FirstDeviceEnrollment);
            staged_journal = None;
        }

        let resume_matching_stage = staged_journal.as_ref().is_some_and(|stage| {
            profile.is_none()
                || profile
                    .as_ref()
                    .is_some_and(|existing| existing.account_id == stage.account_id)
        });

        let mut used_first_device_stage = false;
        let (account_id, device, verified_entries) = if resume_matching_stage || profile.is_none() {
            used_first_device_stage = true;
            let mut stage = if let Some(existing_stage) = staged_journal {
                // Ensure durable recovery-sync code still exists before resuming.
                let has_recovery = load_recovery_sync(
                    self.inner.credentials.as_ref(),
                    &existing_stage.account_id,
                )?
                .is_some();
                if !has_recovery {
                    let _ = client.sign_out(&session.session_cookie).await;
                    return Err(EngineError::Credential(CredentialError::Unreadable));
                }
                existing_stage
            } else {
                // Brand-new fresh account: build & persist BOTH recovery-sync and resumable
                // first-device stage in protected credentials BEFORE any remote mutation.
                let mut entropy = random_bytes::<16>();
                let recovery_code = Zeroizing::new(
                    recovery_code_of(&entropy, None)
                        .map_err(|e| EngineError::InvalidInput(e.to_string()))?,
                );
                let keys = account_from_entropy(&entropy, None)
                    .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                entropy.fill(0);

                let device = create_device(DeviceRole::Client);
                let req = join_request(&device, &keys.account);
                let genesis = build_genesis_entry(&keys, &req, now_ms)
                    .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                let mut secret = random_bytes::<32>();
                let committed = committed_account_key(&keys.account, "k1", secret)
                    .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                secret.fill(0);
                let mut staged_list =
                    DeviceList::verify(&keys.account, std::slice::from_ref(&genesis), None)
                        .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                let commit_entry = build_key_entry(
                    &staged_list,
                    &device.device,
                    &device.sign_seed,
                    "k1",
                    &committed.commit,
                    now_ms,
                )
                .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                staged_list
                    .append(&commit_entry)
                    .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                let local_grant = build_grant(
                    &committed,
                    &device.device,
                    &device.box_public,
                    &device,
                    &staged_list,
                )
                .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                let rbox = staged_list.account_rbox().ok_or_else(|| {
                    EngineError::InvalidInput("Missing account rbox in genesis".into())
                })?;
                let escrow_grant = build_grant(
                    &committed,
                    &keys.account,
                    &rbox,
                    &device,
                    &staged_list,
                )
                .map_err(|e| EngineError::InvalidInput(e.to_string()))?;

                let next_stage = StagedFirstDeviceJournal {
                    v: 1,
                    relay_url: ws_url.clone(),
                    login_identity: login_identity.clone(),
                    account_id: keys.account.clone(),
                    bound: false,
                    genesis,
                    device: export_device(&device),
                    commit_entry,
                    local_grant,
                    escrow_grant,
                };
                let stage_bytes = Zeroizing::new(
                    serde_json::to_vec(&next_stage)
                        .map_err(|e| EngineError::InvalidInput(e.to_string()))?,
                );

                // Fail closed BEFORE POST /v0/accounts if protected credential storage fails!
                if let Err(err) = save_recovery_sync(
                    self.inner.credentials.as_ref(),
                    &keys.account,
                    recovery_code.as_str(),
                ) {
                    let _ = client.sign_out(&session.session_cookie).await;
                    return Err(EngineError::Credential(err));
                }
                if let Err(err) = self
                    .inner
                    .credentials
                    .set_bytes(&CredentialKey::FirstDeviceEnrollment, &stage_bytes)
                {
                    clear_recovery_sync(self.inner.credentials.as_ref(), &keys.account);
                    let _ = client.sign_out(&session.session_cookie).await;
                    return Err(EngineError::Credential(err));
                }
                next_stage
            };

            let device = import_device(&stage.device)
                .map_err(|e| EngineError::InvalidInput(e.to_string()))?;

            if !stage.bound && profile.is_none() {
                let bound_account_id = client
                    .bind_first_device(&session.session_cookie, &stage.genesis)
                    .await?;
                if bound_account_id != stage.account_id {
                    return Err(EngineError::InvalidInput(
                        "Account service returned unexpected account ID".into(),
                    ));
                }
                stage.bound = true;
                let updated_bytes = Zeroizing::new(
                    serde_json::to_vec(&stage)
                        .map_err(|e| EngineError::InvalidInput(e.to_string()))?,
                );
                let _ = self
                    .inner
                    .credentials
                    .set_bytes(&CredentialKey::FirstDeviceEnrollment, &updated_bytes);
            } else if !stage.bound && profile.is_some() {
                stage.bound = true;
                let updated_bytes = Zeroizing::new(
                    serde_json::to_vec(&stage)
                        .map_err(|e| EngineError::InvalidInput(e.to_string()))?,
                );
                let _ = self
                    .inner
                    .credentials
                    .set_bytes(&CredentialKey::FirstDeviceEnrollment, &updated_bytes);
            }

            let entries = provision_staged_first_device_ws(
                &ws_url,
                &stage.account_id,
                &device,
                &stage.genesis,
                &stage.commit_entry,
                &stage.local_grant,
                &stage.escrow_grant,
                now_ms,
            )
            .await?;
            (stage.account_id, device, entries)
        } else {
            let existing = profile.expect("profile is Some in else branch");
            // 1. Reuse already-enrolled active device keys on this Mac if valid for this account.
            let existing_stored_device = {
                let s = self
                    .inner
                    .credentials
                    .get_bytes(&CredentialKey::DeviceSigning)
                    .ok()
                    .flatten();
                let b = self
                    .inner
                    .credentials
                    .get_bytes(&CredentialKey::DeviceEncryption)
                    .ok()
                    .flatten();
                match (s, b) {
                    (Some(sign), Some(box_k)) => {
                        match (stored_device_key(&sign), stored_device_key(&box_k)) {
                            (Some(sa), Some(ba)) => {
                                Some(device_from_secrets(DeviceRole::Client, sa, ba))
                            }
                            _ => None,
                        }
                    }
                    _ => None,
                }
            };

            let mut joined: Option<(DeviceIdentity, Vec<Value>)> = None;
            for dev in existing_stored_device
                .into_iter()
                .chain(self.account_device(&ws_url, &existing.account_id))
            {
                match verify_device_on_relay_ws(&ws_url, &existing.account_id, &dev).await {
                    Ok(()) => {
                        joined = Some((dev, Vec::new()));
                        break;
                    }
                    Err(err) => self.forget_removed_device(&ws_url, &existing.account_id, &dev, &err),
                }
            }

            // 2. Seamless re-login via OS Keychain / iCloud recovery-sync slot (zero recovery UI!).
            if joined.is_none()
                && let Ok(Some(synced_code)) =
                    load_recovery_sync(self.inner.credentials.as_ref(), &existing.account_id)
            {
                loop {
                    let kept = self.account_device(&ws_url, &existing.account_id).is_some();
                    let fresh_device = self.device_for_account(&ws_url, &existing.account_id);
                    let prior_self = load_self_devices(
                        self.inner.credentials.as_ref(),
                        &ws_url,
                        &existing.account_id,
                    );
                    add_self_device(
                        self.inner.credentials.as_ref(),
                        &ws_url,
                        &existing.account_id,
                        &fresh_device.device,
                    );
                    let recovered = recover_joined_device_ws(
                        &ws_url,
                        &existing.account_id,
                        synced_code.as_str(),
                        &fresh_device,
                        &prior_self,
                        now_ms,
                    )
                    .await;
                    if let Err(err) = &recovered {
                        self.forget_removed_device(&ws_url, &existing.account_id, &fresh_device, err);
                    }
                    match recovered {
                        Ok(entries) => {
                            joined = Some((fresh_device, entries));
                        }
                        Err(RelayError::Crypto(msg))
                            if msg.contains("invalid_recovery")
                                || msg.contains("wrong_account") =>
                        {
                            clear_recovery_sync(
                                self.inner.credentials.as_ref(),
                                &existing.account_id,
                            );
                        }
                        // The account removed this device meanwhile, so it needs new keys.
                        Err(_) if kept && self.account_device(&ws_url, &existing.account_id).is_none() => continue,
                        // This computer's copy of the recovery key does not open the account now, for example
                        // after the key was changed. A device that is online hands the keys over instead.
                        Err(err @ RelayError::AuthFailed(_)) => {
                            tracing::warn!(%err, "the kept recovery key does not open the account");
                        }
                        Err(err @ RelayError::Crypto(_)) if err.to_string().contains("missing_key") => {
                            tracing::warn!(%err, "the kept recovery key does not open the account");
                        }
                        // The records of the account do not check out, or there is no connection.
                        Err(err) => {
                            tracing::warn!(%err, "signing in with the kept recovery key stopped");
                            let _ = client.sign_out(&session.session_cookie).await;
                            return Err(EngineError::Relay(err));
                        }
                    }
                    break;
                }
            }

            let Some((dev, entries)) = joined else {
                // Cross-device or legacy recovery-only account without local keys or recovery sync:
                // preserve account & data — never silently reset! Retain the authenticated HTTP
                // session cookie: a device of the account hands the keys over once one is online.
                let old_session = {
                    let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    guard.pending_account_session.replace(PendingAccountSession {
                        account_id: existing.account_id.clone(),
                        email: session.email.clone(),
                        http_origin: http_origin.clone(),
                        ws_url: ws_url.clone(),
                        session_cookie: Zeroizing::new(session.session_cookie),
                    })
                };
                if let Some(old) = old_session
                    && let Ok(old_client) = AccountHttpClient::new(&old.http_origin)
                {
                    let _ = old_client.sign_out(&old.session_cookie).await;
                }
                self.set_pending_account(Some(PendingAccountView {
                    account_id: existing.account_id.clone(),
                    email: session.email.clone(),
                    service_url: http_origin.clone(),
                    active: true,
                    not_saved: false,
                    joining: false,
                    code: None,
                }))?;
                return Ok(ActionOutcome::EnrollmentRequired {
                    account_id: existing.account_id,
                    email: session.email,
                    sponsor_online: existing.sponsor_online,
                    sponsor_reachable: existing.sponsor_reachable,
                    pair_v1: existing.pair_v1,
                    has_passphrase_vault: existing.has_passphrase_vault,
                });
            };
            (existing.account_id, dev, entries)
        };

        let active_device_id = device.device.clone();
        {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending_account_session = None;
            if let Some(mut old_join) = guard.active_pairing_join.take() {
                if let Some(cancel) = old_join.cancel_tx.take() {
                    let _ = cancel.send(());
                }
                old_join.handle.abort();
            }
        }
        self.finalize_live_sign_in(
            &account_id,
            &session.email,
            &http_origin,
            &ws_url,
            device,
            &verified_entries,
        )?;
        // Record THIS installation's active client device ID (pruning any retired prior IDs).
        let verified_list = DeviceList::verify(&account_id, &verified_entries, None).ok();
        let mut next_self: Vec<String> = load_self_devices(
            self.inner.credentials.as_ref(),
            &ws_url,
            &account_id,
        )
        .into_iter()
        .filter(|id| {
            id != &active_device_id
                && verified_list.as_ref().is_some_and(|l| l.is_active(id))
        })
        .collect();
        next_self.push(active_device_id);
        set_self_devices(
            self.inner.credentials.as_ref(),
            &ws_url,
            &account_id,
            &next_self,
        );
        if used_first_device_stage {
            // Only clear staged journal AFTER verified key publication, device key persistence,
            // and SQLCipher binding all succeeded.
            self.inner
                .credentials
                .delete(&CredentialKey::FirstDeviceEnrollment)?;
        }
        self.retire_sign_in_session(client.clone(), account_id.clone(), session.session_cookie);
        Ok(ActionOutcome::SignedIn {
            account_id,
            email: session.email,
        })
    }

    /// Replaces the launcher used to open the browser for OAuth sign-in (the default is
    /// `open_in_system_browser`). URLs are validated with `validate_browser_url` before any launcher
    /// runs. Meant for tests and hosts without a desktop browser.
    pub fn set_oauth_browser_opener<F>(&self, opener: F)
    where
        F: Fn(&str) -> Result<(), ArtifactHostError> + Send + Sync + 'static,
    {
        *self
            .inner
            .oauth_browser_opener
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Arc::new(opener);
    }

    /// Keeps this computer from going to sleep while an agent works, or lets it.
    pub fn set_keep_awake_when_running(&self, on: bool) -> Result<bool, power::PowerError> {
        let mut d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        d.state.settings.keep_awake_when_running = on;
        sync_keep_awake(&d)
    }

    /// Waits until the browser brings an OAuth sign-in back, so the host can show its window again.
    pub fn oauth_returned(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let returned = self.inner.oauth_returned.clone();
        async move { returned.notified().await }
    }

    /// Test hook: makes the pending OAuth attempt (if any) count as expired right now.
    #[doc(hidden)]
    pub fn expire_pending_oauth_sign_in_for_tests(&self) {
        let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pending) = guard.pending_oauth.as_mut() {
            pending.expires_at_ms = 0;
        }
    }

    fn open_oauth_browser(&self, url: &str) -> Result<(), EngineError> {
        validate_browser_url(url)?;
        let opener = self
            .inner
            .oauth_browser_opener
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        opener(url)?;
        Ok(())
    }

    /// Drops the pending OAuth attempt: any attempt for `None`, otherwise only the given one.
    fn clear_pending_oauth(&self, attempt_id: Option<u64>) {
        let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        if attempt_id.is_none_or(|id| {
            guard
                .pending_oauth
                .as_ref()
                .is_some_and(|p| p.attempt_id == id)
        }) {
            guard.pending_oauth = None;
        }
    }

    /// `FetchAuthProviders`: never fails. An unreachable or unreadable service is reported as
    /// "email only", the same fallback the web client's `fetchProviders` uses.
    async fn fetch_auth_providers(&self, service_url: &str) -> ActionOutcome {
        let fetched = async {
            let (http_origin, _) = normalize_service_endpoints(service_url)?;
            AccountHttpClient::new(&http_origin)?
                .fetch_sign_in_providers()
                .await
        }
        .await;
        match fetched {
            Ok(providers) => ActionOutcome::AuthProviders {
                email: providers.email,
                github: providers.github,
                google: providers.google,
            },
            Err(_) => ActionOutcome::AuthProviders {
                email: true,
                github: false,
                google: false,
            },
        }
    }

    /// `StartOAuthSignIn`: checks the provider is enabled on that service, creates the poll secret
    /// and its public state, records the attempt, then opens the browser on the start URL.
    async fn start_oauth_sign_in(
        &self,
        service_url: &str,
        provider: &str,
    ) -> Result<ActionOutcome, EngineError> {
        let provider = OAuthProvider::parse(provider).ok_or_else(|| {
            oauth_error(
                "invalid_provider",
                "unsupported sign-in provider; expected \"github\" or \"google\"",
            )
        })?;
        let (http_origin, ws_url) = normalize_service_endpoints(service_url)?;
        // A new start always supersedes whatever attempt was pending, even if this one fails below.
        self.clear_pending_oauth(None);

        let client = AccountHttpClient::new(&http_origin)?;
        let providers = client.fetch_sign_in_providers().await?;
        let enabled = match provider {
            OAuthProvider::Github => providers.github,
            OAuthProvider::Google => providers.google,
        };
        if !enabled {
            return Err(oauth_error(
                "provider_unavailable",
                format!(
                    "{} sign-in is not enabled on this server",
                    provider.as_str()
                ),
            ));
        }

        let mut secret = random_bytes::<32>();
        let poll_secret = Zeroizing::new(b64u(&secret));
        let state = oauth_state_from_poll_secret(&secret);
        secret.zeroize();
        let returns = OAuthReturnListener::bind(
            state.clone(),
            client.oauth_done_url()?.into(),
            self.inner.oauth_returned.clone(),
        )
        .await
        .ok();
        let return_port = returns.as_ref().map(OAuthReturnListener::port);
        let start_url = String::from(client.oauth_start_url(provider, &state, return_port)?);
        validate_browser_url(&start_url)?;

        let attempt_id =
            NEXT_OAUTH_ATTEMPT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let expires_at_ms =
            (Utc::now().timestamp_millis().max(0) as u64).saturating_add(NATIVE_OAUTH_TTL_MS);
        {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending_oauth = Some(PendingOAuthSignIn {
                attempt_id,
                provider,
                http_origin,
                ws_url,
                start_url: start_url.clone(),
                state,
                poll_secret,
                returns,
                expires_at_ms,
                poll_in_flight: false,
            });
        }
        if let Err(err) = self.open_oauth_browser(&start_url) {
            self.clear_pending_oauth(Some(attempt_id));
            return Err(err);
        }
        Ok(ActionOutcome::OAuthStarted {
            provider,
            expires_at_ms,
        })
    }

    /// `PollOAuthSignIn`: redeems the code the browser brought back, or else asks once with
    /// `POST /v0/auth/oauth/poll`, which also reports a refused authorization. A finished authorization continues into
    /// `complete_account_sign_in`, exactly like a verified email code.
    async fn poll_oauth_sign_in(&self) -> Result<ActionOutcome, EngineError> {
        let (attempt_id, http_origin, ws_url, state, code, poll_secret) = {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let now_ms = Utc::now().timestamp_millis().max(0) as u64;
            let Some(pending) = guard.pending_oauth.as_mut() else {
                return Err(oauth_no_pending_error());
            };
            if pending.poll_in_flight {
                // Another poll (or the sign-in it led to) is still running; let that one answer.
                return Ok(ActionOutcome::OAuthPending);
            }
            if now_ms >= pending.expires_at_ms {
                guard.pending_oauth = None;
                return Err(oauth_expired_error());
            }
            pending.poll_in_flight = true;
            (
                pending.attempt_id,
                pending.http_origin.clone(),
                pending.ws_url.clone(),
                pending.state.clone(),
                pending.returns.as_ref().and_then(OAuthReturnListener::code),
                pending.poll_secret.clone(),
            )
        };
        let mut in_flight = OAuthPollGuard {
            inner: self.inner.clone(),
            attempt_id,
            clear_on_drop: false,
        };

        let client = AccountHttpClient::new(&http_origin)?;
        let polled = match &code {
            Some(code) => client.exchange_oauth_code(code, &state, poll_secret.as_str()).await,
            None => client.poll_oauth_sign_in(poll_secret.as_str()).await,
        };
        drop(poll_secret);
        let still_current = self
            .inner
            .data
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending_oauth
            .as_ref()
            .is_some_and(|p| p.attempt_id == attempt_id);

        match polled {
            Ok(OAuthPollOutcome::SignedIn(session)) => {
                if !still_current {
                    // Cancelled or superseded while the request was in the air: the server already
                    // consumed its entry, so revoke the session instead of signing in behind the
                    // user's back.
                    let _ = client.sign_out(&session.session_cookie).await;
                    return Err(oauth_cancelled_error());
                }
                in_flight.clear_on_drop = true;
                self.complete_account_sign_in(&client, session, http_origin, ws_url)
                    .await
            }
            _ if !still_current => Err(oauth_cancelled_error()),
            Ok(OAuthPollOutcome::Pending) => Ok(ActionOutcome::OAuthPending),
            Err(err) if oauth_poll_error_is_transient(&err) => Ok(ActionOutcome::OAuthPending),
            Err(err) => {
                in_flight.clear_on_drop = true;
                Err(oauth_poll_failure(err))
            }
        }
    }

    /// Refuses a requested secret, or deletes one that was provided.
    async fn settle_secret(
        &self,
        thread_id: String,
        request_id: String,
        op: &str,
    ) -> Result<ActionOutcome, EngineError> {
        let (from, to) = match op {
            "secret_delete" => (SecretRequestStatus::Submitted, SecretRequestStatus::Deleted),
            _ => (SecretRequestStatus::Pending, SecretRequestStatus::Cancelled),
        };
        let (engine_mode, machine_id, wire, projected_item) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let detail = d
                .thread_details
                .get(&thread_id)
                .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
            (
                d.mode,
                detail.summary.machine_id.clone(),
                d.secret_wire
                    .get(&(thread_id.clone(), request_id.clone()))
                    .cloned(),
                detail.timeline.iter().find_map(|item| match item {
                    TimelineItemView::SecretRequest { id, request_id: rid, .. }
                        if rid == &request_id || id == &request_id =>
                    {
                        Some(id.clone())
                    }
                    _ => None,
                }),
            )
        };
        if engine_mode == EngineMode::Live {
            // The agent keeps waiting until the machine hears the refusal, and a secret is there until
            // the machine deleted it, so the card only changes once the machine accepted it.
            let body = match wire {
                // The machine accepts it only when it repeats the request id and
                // binding of the verified `secret_request` record.
                Some(wire) => json!({
                    "op": op,
                    "thread": thread_id,
                    "item": wire.item_id,
                    "request": request_id,
                    "bind": wire.bind,
                    "origin": "user",
                }),
                // Let the machine judge a request this client has no verified record of;
                // its refusal is returned to the caller.
                None => json!({
                    "op": op,
                    "thread": thread_id,
                    "item": projected_item.unwrap_or_else(|| request_id.clone()),
                }),
            };
            self.send_live_command_and_await_ack(&machine_id, &body)
                .await?;
        }
        self.mutate(|d| {
            let detail = d
                .thread_details
                .get_mut(&thread_id)
                .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
            let mut found = false;
            for item in &mut detail.timeline {
                if let TimelineItemView::SecretRequest {
                    id,
                    request_id: rid,
                    status,
                    ..
                } = item
                    && (rid == &request_id || id == &request_id)
                {
                    found = true;
                    // In Live mode the machine's own record may already have replaced
                    // the card; never overwrite a status it published.
                    if *status == from {
                        *status = to;
                    } else if engine_mode == EngineMode::Demo {
                        return Err(EngineError::CommandRejected(
                            "already_resolved".into(),
                        ));
                    }
                    break;
                }
            }
            if !found && engine_mode == EngineMode::Demo {
                return Err(EngineError::RequestNotFound(request_id));
            }
            recompute_attention(&mut d.state, &d.thread_details);
            sync_selected_if_matches(d, &thread_id);
            Ok(ActionOutcome::Ok)
        })
    }

    /// Dispatches a `ClientAction` and broadcasts any state transitions.
    pub fn dispatch(
        &self,
        action: ClientAction,
    ) -> Pin<Box<dyn Future<Output = Result<ActionOutcome, EngineError>> + Send + '_>> {
        // Its state is large: on the heap it does not fill the stack of whoever waits for it.
        Box::pin(self.carry_out(action))
    }

    /// The same for a message to a machine. `on_stored` is called when the service keeps it, which is before the
    /// machine has answered. It must not call the engine.
    pub async fn dispatch_message(
        &self,
        action: ClientAction,
        on_stored: impl Fn() + Send + Sync + 'static,
    ) -> Result<ActionOutcome, EngineError> {
        let told = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let tell: OnStored = {
            let told = Arc::clone(&told);
            Arc::new(move || {
                if !told.swap(true, std::sync::atomic::Ordering::Relaxed) {
                    on_stored();
                }
            })
        };
        let outcome = ON_STORED.scope(Arc::clone(&tell), self.dispatch(action)).await?;
        // A machine on this computer can answer without the service.
        tell();
        Ok(outcome)
    }

    async fn carry_out(&self, action: ClientAction) -> Result<ActionOutcome, EngineError> {
        match action {
            ClientAction::SelectThread { thread_id } => {
                let opened = thread_id.clone();
                let mut outbound_meta_raw: Vec<(RelayHandle, String)> = Vec::new();
                self.mutate(|d| {
                    if let Some(ref tid) = thread_id {
                        if !d.thread_details.contains_key(tid) {
                            return Err(EngineError::ThreadNotFound(tid.clone()));
                        }
                        if let Some(summary) = d.state.threads.iter_mut().find(|t| &t.id == tid) {
                            summary.unread_count = 0;
                        }
                        if let Some(detail) = d.thread_details.get_mut(tid) {
                            detail.summary.unread_count = 0;
                        }
                        if d.mode == EngineMode::Live
                            && !d.local_device_revoked
                            && let Some((epoch, seq)) = d
                                .thread_record_heads
                                .get(tid)
                                .map(|(e, s, _, _)| (*e, *s))
                        {
                            let pos = ReadPosition { epoch, seq };
                            let needs_advance = d
                                .thread_meta_states
                                .get(tid)
                                .and_then(|ms| ms.fields.get("readUpTo"))
                                .and_then(|(v, _)| serde_json::from_value::<ReadPosition>(v.clone()).ok())
                                .is_none_or(|cur| {
                                    compare_read_position(pos, cur) == std::cmp::Ordering::Greater
                                });
                            if needs_advance {
                                let mut actions = Vec::new();
                                apply_and_queue_local_meta_update(
                                    d,
                                    &self.inner.store,
                                    tid,
                                    "readUpTo",
                                    json!({ "epoch": pos.epoch, "seq": pos.seq }),
                                    &mut actions,
                                );
                                for (rh, act) in actions {
                                    if let OutboundSyncAction::PublishMetaRaw { raw_json } = act {
                                        outbound_meta_raw.push((rh, raw_json));
                                    }
                                }
                            }
                        }
                        recompute_attention(&mut d.state, &d.thread_details);
                        sync_active_thread(d, Some(tid.clone()));
                    } else {
                        d.state.selected_thread_id = None;
                        d.state.active_thread = None;
                    }
                    Ok(ActionOutcome::Ok)
                })?;
                for (rh, raw_json) in outbound_meta_raw {
                    let _ = rh.submit_meta_raw(raw_json).await;
                }
                let relay = self.inner.data.lock().unwrap_or_else(|e| e.into_inner()).relay_handle.clone();
                if let (Some(relay), Some(thread)) = (relay, opened) {
                    let _ = relay.open_thread(thread).await;
                }
                Ok(ActionOutcome::Ok)
            }

            ClientAction::MarkThreadRead { thread_id } => {
                let mut outbound_meta_raw: Vec<(RelayHandle, String)> = Vec::new();
                self.mutate(|d| {
                    if !d.thread_details.contains_key(&thread_id) {
                        return Err(EngineError::ThreadNotFound(thread_id.clone()));
                    }
                    if d.local_device_revoked && d.mode == EngineMode::Live {
                        return Err(EngineError::DeviceRevoked(d.identity.device.clone()));
                    }
                    if let Some(summary) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                        summary.unread_count = 0;
                    }
                    if let Some(detail) = d.thread_details.get_mut(&thread_id) {
                        detail.summary.unread_count = 0;
                    }
                    if d.mode == EngineMode::Live {
                        let (epoch, seq) = d
                            .thread_record_heads
                            .get(&thread_id)
                            .map(|(e, s, _, _)| (*e, *s))
                            .unwrap_or((0, 0));
                        let mut actions = Vec::new();
                        apply_and_queue_local_meta_update(
                            d,
                            &self.inner.store,
                            &thread_id,
                            "readUpTo",
                            json!({ "epoch": epoch, "seq": seq }),
                            &mut actions,
                        );
                        for (rh, act) in actions {
                            if let OutboundSyncAction::PublishMetaRaw { raw_json } = act {
                                outbound_meta_raw.push((rh, raw_json));
                            }
                        }
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })?;
                for (rh, raw_json) in outbound_meta_raw {
                    let _ = rh.submit_meta_raw(raw_json).await;
                }
                Ok(ActionOutcome::Ok)
            }

            ClientAction::SetThreadPinned { thread_id, pinned } => {
                let mut outbound_meta_raw: Vec<(RelayHandle, String)> = Vec::new();
                self.mutate(|d| {
                    if !d.thread_details.contains_key(&thread_id) {
                        return Err(EngineError::ThreadNotFound(thread_id.clone()));
                    }
                    if d.local_device_revoked && d.mode == EngineMode::Live {
                        return Err(EngineError::DeviceRevoked(d.identity.device.clone()));
                    }
                    if d.mode == EngineMode::Live {
                        let mut actions = Vec::new();
                        apply_and_queue_local_meta_update(
                            d,
                            &self.inner.store,
                            &thread_id,
                            "pinned",
                            json!(pinned),
                            &mut actions,
                        );
                        for (rh, act) in actions {
                            if let OutboundSyncAction::PublishMetaRaw { raw_json } = act {
                                outbound_meta_raw.push((rh, raw_json));
                            }
                        }
                    } else {
                        if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                            sum.pinned = pinned;
                        }
                        if let Some(detail) = d.thread_details.get_mut(&thread_id) {
                            detail.summary.pinned = pinned;
                        }
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })?;
                for (rh, raw_json) in outbound_meta_raw {
                    let _ = rh.submit_meta_raw(raw_json).await;
                }
                Ok(ActionOutcome::Ok)
            }

            ClientAction::SetThreadArchived {
                thread_id,
                archived,
            } => {
                let mut outbound_meta_raw: Vec<(RelayHandle, String)> = Vec::new();
                self.mutate(|d| {
                    if !d.thread_details.contains_key(&thread_id) {
                        return Err(EngineError::ThreadNotFound(thread_id.clone()));
                    }
                    if d.local_device_revoked && d.mode == EngineMode::Live {
                        return Err(EngineError::DeviceRevoked(d.identity.device.clone()));
                    }
                    if d.mode == EngineMode::Live {
                        let mut actions = Vec::new();
                        apply_and_queue_local_meta_update(
                            d,
                            &self.inner.store,
                            &thread_id,
                            "archived",
                            json!(archived),
                            &mut actions,
                        );
                        for (rh, act) in actions {
                            if let OutboundSyncAction::PublishMetaRaw { raw_json } = act {
                                outbound_meta_raw.push((rh, raw_json));
                            }
                        }
                    } else {
                        if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                            sum.archived = archived;
                        }
                        if let Some(detail) = d.thread_details.get_mut(&thread_id) {
                            detail.summary.archived = archived;
                        }
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })?;
                for (rh, raw_json) in outbound_meta_raw {
                    let _ = rh.submit_meta_raw(raw_json).await;
                }
                Ok(ActionOutcome::Ok)
            }

            ClientAction::UploadAttachment { thread_id, attachment } => {
                if self.inner.data.lock().unwrap_or_else(|e| e.into_inner()).mode == EngineMode::Live {
                    let key = (thread_id.clone(), attachment.id.clone());
                    let refs = self.upload_live_attachments(&thread_id, vec![attachment]).await?;
                    if let Some(reference) = refs.into_iter().next() {
                        self.inner.uploaded.lock().unwrap_or_else(|e| e.into_inner()).insert(key, reference);
                    }
                }
                Ok(ActionOutcome::Ok)
            }

            ClientAction::SendMessage {
                thread_id,
                text,
                attachments,
            } => {
                let trimmed = text.trim();
                if trimmed.is_empty() && attachments.is_empty() {
                    return Err(EngineError::InvalidInput(
                        "Message text and attachments cannot both be empty".into(),
                    ));
                }
                let text_owned = text.clone();
                let att_names: Vec<String> =
                    attachments.iter().map(|a| a.filename.clone()).collect();
                let ts = now_ms();
                let msg_id = format!("itm_usr_{}", Uuid::new_v4().simple());

                let (mode, machine_id) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = guard
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (guard.mode, detail.summary.machine_id.clone())
                };

                if mode == EngineMode::Live {
                    // Every attachment is sealed and stored before the command is signed: the
                    // daemon only ever receives references it can fetch and decrypt.
                    let refs = self
                        .upload_live_attachments(&thread_id, attachments)
                        .await?;
                    let mut payload = json!({
                        "op": "send",
                        "thread": thread_id,
                        "delivery": "new",
                        "text": text_owned,
                    });
                    if !refs.is_empty() {
                        payload["attachments"] = Value::Array(refs);
                    }
                    self.send_live_command_and_await_ack(&machine_id, &payload)
                        .await?;
                    // The writer's verified `user_message` / `run` records are authoritative in
                    // Live mode (same as the TypeScript `WebLiveSession`): a local echo with a
                    // client-minted item id would duplicate the daemon's record, and optimistic
                    // `is_running` could outlive a run that already finished.
                    return Ok(ActionOutcome::Ok);
                }

                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    detail.timeline.push(TimelineItemView::UserMessage {
                        id: msg_id.clone(),
                        text: text_owned.clone(),
                        attachments: att_names,
                        files: vec![],
                        steer: false,
                        via: None,
                        answers: None,
                        ts_ms: ts,
                    });
                    detail.is_running = true;
                    detail.streaming_reasoning = Some("Analyzing request...".into());
                    detail.streaming_text = Some(String::new());
                    detail.summary.updated_at_ms = ts;
                    detail.summary.preview = text_owned.chars().take(90).collect();

                    if let Some(summary) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                        summary.updated_at_ms = ts;
                        summary.preview = text_owned.chars().take(90).collect();
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    if d.state.settings.keep_awake_when_running {
                        let _ = power::set_keep_awake(true);
                    }
                    Ok(())
                })?;

                self.spawn_demo_stream(thread_id, text_owned);
                Ok(ActionOutcome::Ok)
            }

            ClientAction::SteerMessage {
                thread_id,
                text,
                attachments,
            } => {
                if text.trim().is_empty() && attachments.is_empty() {
                    return Err(EngineError::InvalidInput("Steer text cannot be empty".into()));
                }
                let (mode, machine_id, run) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = guard
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (
                        guard.mode,
                        detail.summary.machine_id.clone(),
                        guard.active_run_items.get(&thread_id).cloned(),
                    )
                };
                if mode == EngineMode::Live {
                    // The daemon refuses a steer that does not name the run it is meant for.
                    let run = run.ok_or_else(|| EngineError::CommandRejected("stale_run".into()))?;
                    let refs = self
                        .upload_live_attachments(&thread_id, attachments)
                        .await?;
                    let mut payload = json!({
                        "op": "send",
                        "thread": thread_id,
                        "delivery": "steer",
                        "expectedRun": run,
                        "text": text,
                    });
                    if !refs.is_empty() {
                        payload["attachments"] = Value::Array(refs);
                    }
                    self.send_live_command_and_await_ack(&machine_id, &payload)
                        .await?;
                    // The daemon's verified steer `user_message` record is authoritative.
                    return Ok(ActionOutcome::Ok);
                }
                let ts = now_ms();
                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    detail.timeline.push(TimelineItemView::Notice {
                        id: format!("itm_steer_{}", Uuid::new_v4().simple()),
                        tone: NoticeTone::Info,
                        text: format!("Steered active run: {text}"),
                        ts_ms: ts,
                        data: None,
                        compaction: None,
                    });
                    detail.summary.updated_at_ms = ts;
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::SendReply { thread_id, text, answers, steer } => {
                if text.trim().is_empty() {
                    return Err(EngineError::InvalidInput("Answer cannot be empty".into()));
                }
                let (mode, machine_id, run) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = guard
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (guard.mode, detail.summary.machine_id.clone(), guard.active_run_items.get(&thread_id).cloned())
                };
                if mode != EngineMode::Live {
                    let send = ClientAction::SendMessage { thread_id, text, attachments: vec![] };
                    return Box::pin(self.dispatch(send)).await;
                }
                let mut payload = json!({ "op": "send", "thread": thread_id, "delivery": "new", "text": text, "answers": answers });
                if steer {
                    payload["delivery"] = json!("steer");
                    payload["expectedRun"] = json!(run.ok_or_else(|| EngineError::CommandRejected("stale_run".into()))?);
                }
                self.send_live_command_and_await_ack(&machine_id, &payload).await?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::QueueMessage {
                thread_id,
                text,
                attachments,
            } => {
                if text.trim().is_empty() && attachments.is_empty() {
                    return Err(EngineError::InvalidInput(
                        "Queued message cannot be empty".into(),
                    ));
                }
                let (mode, machine_id) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = guard
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (guard.mode, detail.summary.machine_id.clone())
                };
                let attachment_count = attachments.len();
                // The daemon names the queued item; later edits and removals must use that ID.
                let mut item_id = None;
                if mode == EngineMode::Live {
                    let refs = self
                        .upload_live_attachments(&thread_id, attachments)
                        .await?;
                    let mut payload = json!({
                        "op": "send",
                        "thread": thread_id,
                        "delivery": "queue",
                        "text": text,
                    });
                    if !refs.is_empty() {
                        payload["attachments"] = Value::Array(refs);
                    }
                    let (_, ack) = self
                        .send_live_command_and_await_ack(&machine_id, &payload)
                        .await?;
                    item_id = ack.get("item").and_then(Value::as_str).map(str::to_owned);
                }
                let id = match item_id {
                    Some(id) => id,
                    // Live without the daemon's item id: a locally minted bubble could never be
                    // edited or cancelled (`queue_edit` needs that id) and would never clear, so
                    // wait for the daemon's verified record instead.
                    None if mode == EngineMode::Live => return Ok(ActionOutcome::Ok),
                    None => format!("qmsg_{}", Uuid::new_v4().simple()),
                };
                let ts = now_ms();
                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    // The signed record may have arrived before the ACK, queued or already sent.
                    if detail.queued_messages.iter().any(|m| m.id == id)
                        || detail.timeline.iter().any(|it| it.id() == id)
                    {
                        return Ok(ActionOutcome::Ok);
                    }
                    detail.queued_messages.push(QueuedMessageView {
                        id,
                        text,
                        attachment_count,
                        queued_at_ms: ts,
                        answers: None,
                    });
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::EditQueued {
                thread_id,
                queued_id,
                text,
            } => {
                if text.trim().is_empty() {
                    return Err(EngineError::InvalidInput(
                        "Queued message cannot be empty".into(),
                    ));
                }
                let (mode, machine_id) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = guard
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (guard.mode, detail.summary.machine_id.clone())
                };
                if mode == EngineMode::Live {
                    self.send_live_command_and_await_ack(
                        &machine_id,
                        &json!({
                            "op": "queue_edit",
                            "thread": thread_id,
                            "queuedItem": queued_id,
                            "text": text,
                        }),
                    )
                    .await?;
                }
                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    match detail.queued_messages.iter_mut().find(|m| m.id == queued_id) {
                        Some(message) => message.text = text,
                        // Live: the edited message may have been sent before this ACK landed.
                        None if mode == EngineMode::Live => {}
                        None => return Err(EngineError::RequestNotFound(queued_id)),
                    }
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::RemoveQueued {
                thread_id,
                queued_id,
            } => {
                let (mode, machine_id) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = guard
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (guard.mode, detail.summary.machine_id.clone())
                };
                if mode == EngineMode::Live {
                    self.send_live_command_and_await_ack(
                        &machine_id,
                        &json!({
                            "op": "queue_edit",
                            "thread": thread_id,
                            "queuedItem": queued_id,
                            "cancel": true,
                        }),
                    )
                    .await?;
                }
                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    let before = detail.queued_messages.len();
                    detail.queued_messages.retain(|m| m.id != queued_id);
                    // Live: the daemon's `cancelled` record may have removed it before this ACK.
                    if mode != EngineMode::Live && detail.queued_messages.len() == before {
                        return Err(EngineError::RequestNotFound(queued_id));
                    }
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::PromoteQueued { thread_id, queued_id } => {
                let (mode, machine_id, run) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = guard
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (guard.mode, detail.summary.machine_id.clone(), guard.active_run_items.get(&thread_id).cloned())
                };
                if mode == EngineMode::Live {
                    let run = run.ok_or_else(|| EngineError::CommandRejected("stale_run".into()))?;
                    self.send_live_command_and_await_ack(
                        &machine_id,
                        &json!({ "op": "queue_edit", "thread": thread_id, "queuedItem": queued_id, "promote": true, "expectedRun": run }),
                    )
                    .await?;
                }
                Ok(ActionOutcome::Ok)
            }

            ClientAction::InterruptRun { thread_id } => {
                let (mode, machine_id) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = guard
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (guard.mode, detail.summary.machine_id.clone())
                };
                if mode == EngineMode::Live {
                    self.send_live_command_and_await_ack(
                        &machine_id,
                        &json!({
                            "op": "interrupt",
                            "thread": thread_id,
                        }),
                    )
                    .await?;
                }
                self.mutate(|d| {
                    if let Some(handle) = d.active_stream_tasks.remove(&thread_id) {
                        handle.abort();
                    }
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    detail.is_running = false;
                    detail.streaming_text = None;
                    detail.streaming_reasoning = None;
                    for item in &mut detail.timeline {
                        if let TimelineItemView::AssistantMessage {
                            streaming,
                            interrupted,
                            ..
                        } = item
                            && *streaming
                        {
                            *streaming = false;
                            *interrupted = true;
                        }
                    }
                    d.thread_streams.remove(&thread_id);
                    d.active_run_items.remove(&thread_id);
                    // The machine writes its own notice.
                    if mode != EngineMode::Live {
                        detail.timeline.push(TimelineItemView::Notice {
                            id: format!("itm_int_{}", Uuid::new_v4().simple()),
                            tone: NoticeTone::Info,
                            text: "Interrupt requested".into(),
                            ts_ms: now_ms(),
                            data: Some(json!({ "code": "interrupt_requested" })),
                            compaction: None,
                        });
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    if !d.thread_details.values().any(|t| t.is_running) {
                        let _ = power::set_keep_awake(false);
                    }
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::CreateThread(req) => {
                let ts = now_ms();
                let mut initial_prompt = req.initial_prompt.clone();

                let (
                    engine_mode,
                    account_id,
                    relay_handle_opt,
                    validated_machine_model,
                    machine_cap,
                    remote_context,
                ) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let machine = d
                        .state
                        .machines
                        .iter()
                        .find(|m| m.id == req.machine_id)
                        .ok_or_else(|| EngineError::MachineNotFound(req.machine_id.clone()))?
                        .clone();

                    let rt = machine
                        .runtimes
                        .iter()
                        .find(|r| r.id == req.runtime && r.may_start())
                        .ok_or_else(|| EngineError::RuntimeUnavailable(req.runtime, machine.name.clone()))?;

                    let model = req
                        .model
                        .clone()
                        .or_else(|| rt.default_model.clone())
                        .unwrap_or_else(|| "default".into());
                    let account_id = match &d.state.auth_state {
                        AuthState::SignedIn { account_id, .. } => account_id.clone(),
                        // The daemon derives the thread id from the account of the local connection.
                        _ => d
                            .local_direct_account_id
                            .clone()
                            .unwrap_or_else(|| "acc_local_0000000000000000000000".into()),
                    };
                    let cap = effective_cap_for(&d, &req.machine_id, req.runtime)
                        .or(rt.permission_cap)
                        .or(machine.permission_cap);
                    // Another machine cannot read the main chat, so the thread takes a copy along.
                    let remote_context = req
                        .home
                        .as_deref()
                        .and_then(|home| d.state.threads.iter().find(|t| t.id == home))
                        .filter(|home| home.machine_id != req.machine_id)
                        .and_then(|home| home.project.project_context.clone())
                        .map(|mut context| {
                            if let Some(fields) = context.as_object_mut() {
                                fields.remove("rev");
                            }
                            context
                        });
                    (
                        d.mode,
                        account_id,
                        d.relay_handle.clone(),
                        (machine, model),
                        cap,
                        remote_context,
                    )
                };

                let brief = req.brief.clone().filter(|_| req.home.is_some());
                let keeps_brief = validated_machine_model.0.supports_thread_brief;
                if !keeps_brief
                    && let (Some(prompt), Some(text)) = (initial_prompt.as_mut(), brief.as_ref().and_then(|b| b["text"].as_str()))
                    && !prompt.trim().is_empty()
                {
                    // Without a brief on the machine, only the first message carries the text.
                    prompt.push_str("\n\n");
                    prompt.push_str(text);
                }

                let is_scratch =
                    req.project_id.is_none() || req.workspace_mode == WorkspaceMode::Scratch;
                let requested = match canonical_permission_mode(req.permission_mode) {
                    // A runtime with a profile can't be kept to reading.
                    PermissionMode::ReadOnly if req.runtime.native_profile().is_some() => PermissionMode::ApprovalRequired,
                    mode => mode,
                };
                let effective_mode = match machine_cap {
                    Some(cap) => PermissionMode::strictest(requested, cap),
                    None if req.runtime.native_profile().is_some() => PermissionMode::ApprovalRequired,
                    None => requested,
                };

                let first_text = initial_prompt.as_ref().filter(|text| !text.trim().is_empty());
                let mut first_message = None;
                let thread_id = if engine_mode == EngineMode::Live {
                    let nonce = match &req.successor {
                        Some(successor) => successor.nonce.clone(),
                        None => b64u(&bosun_crypto::random_bytes::<16>()),
                    };
                    let tid = bosun_crypto::thread_id_of(&account_id, &req.machine_id, &nonce)
                        .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                    let mut body = Map::new();
                    body.insert("op".into(), json!("thread_create"));
                    body.insert("thread".into(), json!(tid));
                    body.insert("nonce".into(), json!(nonce));
                    body.insert(
                        "project".into(),
                        if is_scratch {
                            Value::Null
                        } else {
                            json!(req.project_id.as_deref().unwrap_or_default())
                        },
                    );
                    if !is_scratch {
                        body.extend(req.workspace_fields());
                    }
                    body.insert("runtime".into(), json!(runtime_wire_str(req.runtime)));
                    body.insert(
                        "mode".into(),
                        json!(permission_mode_wire_str(effective_mode)),
                    );
                    if let Some(profile) = req.runtime.native_profile() {
                        body.insert("profile".into(), json!(profile));
                    }
                    if let Some(ref m) = req.model
                        && !m.trim().is_empty()
                    {
                        body.insert("model".into(), json!(m));
                    }
                    let title = req
                        .title
                        .as_ref()
                        .filter(|_| req.role.is_some() || req.home.is_some());
                    for (key, value) in [
                        ("effort", req.effort.as_ref()),
                        ("role", req.role.as_ref()),
                        ("home", req.home.as_ref()),
                        ("title", title),
                    ] {
                        if let Some(value) = value.filter(|v| !v.trim().is_empty()) {
                            body.insert(key.into(), json!(value));
                        }
                    }
                    if let Some(context) = remote_context {
                        body.insert("context".into(), context);
                    }
                    if keeps_brief && req.home.is_some() {
                        if let Some(brief) = &brief {
                            body.insert("brief".into(), json!({ "text": brief["text"], "by": brief["by"] }));
                        }
                        if let Some(ticket) = &req.ticket {
                            body.insert("ticket".into(), json!(ticket));
                        }
                    }
                    if !req.tickets.is_empty() && validated_machine_model.0.supports_project_tickets {
                        body.insert("tickets".into(), json!(req.tickets));
                    }
                    let mut timeout = COMMAND_ACK_TIMEOUT;
                    if let Some(successor) = &req.successor {
                        timeout = MOVE_TIMEOUT;
                        body.insert("continues".into(), successor.continues.clone());
                        body.insert("expiresAt".into(), json!(successor.expires_at));
                        if let Some(context) = &successor.context {
                            body.insert("context".into(), context.clone());
                        }
                    }
                    let body = Value::Object(body);
                    let mut create = Box::pin(self.send_live_command_within(&req.machine_id, &body, true, timeout));
                    // The machine takes commands in order, so the message doesn't wait for the answer
                    // to the first one. Without the thread it is refused.
                    let mut sending = first_text.map(|text| {
                        let (engine, machine) = (self.clone(), req.machine_id.clone());
                        let message = first_message_command(&tid, text);
                        Box::pin(async move {
                            engine
                                .send_live_command_within(&machine, &message, true, timeout + COMMAND_ACK_TIMEOUT)
                                .await
                        })
                    });
                    let mut answered = None;
                    let created = loop {
                        tokio::select! {
                            biased;
                            created = &mut create => break created,
                            sent = async { sending.as_mut().expect("checked by the guard").await },
                                if sending.is_some() && answered.is_none() => answered = Some(sent),
                        }
                    };
                    drop(create);
                    if answered.is_some() {
                        sending = None;
                    }
                    if let Err(err) = created {
                        if let Some(sending) = sending {
                            tokio::spawn(sending);
                        }
                        return Err(err);
                    }
                    first_message = Some((sending, answered));
                    if let Some(relay) = relay_handle_opt {
                        self.follow_created_thread(relay, &tid).await;
                    }
                    tid
                } else {
                    format!("thr_{}", Uuid::new_v4().simple())
                };

                let (machine, model) = validated_machine_model;
                self.mutate(|d| {
                    let project = req
                        .project_id
                        .as_deref()
                        .and_then(|pid| d.state.projects.iter().find(|p| p.id == pid))
                        .cloned();

                    let title = req
                        .title
                        .clone()
                        .filter(|t| !t.trim().is_empty())
                        .or_else(|| {
                            req.initial_prompt
                                .as_deref()
                                .map(title_from_message)
                                .filter(|t| !t.is_empty())
                        })
                        .unwrap_or_else(|| {
                            format!("New {} thread", req.runtime.metadata().display_name)
                        });

                    let summary = ThreadSummaryView {
                        id: thread_id.clone(),
                        title,
                        machine_id: machine.id.clone(),
                        machine_name: machine.name.clone(),
                        project_id: if is_scratch {
                            None
                        } else {
                            req.project_id.clone()
                        },
                        project_name: if is_scratch {
                            None
                        } else {
                            project
                                .as_ref()
                                .map(|p| p.name.clone())
                                .or_else(|| req.project_id.clone())
                        },
                        runtime: req.runtime,
                        runtime_epoch: 0,
                        model,
                        effort: req.effort.clone(),
                        fast: false,
                        permission_mode: effective_mode,
                        workspace_mode: if is_scratch {
                            WorkspaceMode::Scratch
                        } else {
                            req.workspace_mode
                        },
                        branch: project.and_then(|p| p.branch),
                        work_status: WorkStatus::InProgress,
                        badge: ThreadBadge::Done,
                        unread_count: 0,
                        pending_attention_count: 0,
                        pinned: false,
                        archived: false,
                        preview: String::new(),
                        updated_at_ms: ts,
                        project: ThreadProjectView {
                            role: req.role.clone(),
                            home_thread_id: req.home.clone(),
                            created_at_ms: Some(ts),
                            ticket_id: req.ticket.clone().filter(|_| req.home.is_some()),
                            brief: brief.as_ref().filter(|_| keeps_brief).map(|brief| {
                                json!({ "rev": 0, "text": brief["text"], "by": brief["by"], "ts": ts })
                            }),
                            continues: req.successor.as_ref().and_then(|successor| {
                                let old = successor.continues.get("thread")?;
                                old.as_str().map(str::to_owned)
                            }),
                            ..ThreadProjectView::default()
                        },
                    };

                    let detail = ThreadDetailView {
                        summary: summary.clone(),
                        timeline: vec![],
                        streaming_text: None,
                        streaming_reasoning: None,
                        is_running: false,
                        is_starting: false,
                        queued_messages: vec![],
                        context_used_tokens: 0,
                        context_limit_tokens: 200_000,
                        run_usage: vec![],
                        changed_files: vec![],
                        item_runtimes: Default::default(),
                        item_runs: Default::default(),
                turns: Default::default(),
                        attachment_refs: Default::default(),
                        attachments_ready: 0,
                        run_runtimes: Default::default(),
                    };

                    if !d.state.threads.iter().any(|t| t.id == thread_id) {
                        d.state.threads.insert(0, summary);
                    }
                    if !d.thread_details.contains_key(&thread_id) {
                        d.thread_details.insert(thread_id.clone(), detail);
                    }
                    sync_active_thread(d, Some(thread_id.clone()));
                    Ok(())
                })?;

                if let Some((sending, answered)) = first_message {
                    let mut sent = match (answered, sending) {
                        (Some(sent), _) => Some(sent),
                        (None, Some(sending)) => Some(sending.await),
                        (None, None) => None,
                    };
                    if let (Some(text), Some(Err(EngineError::CommandRejected(reason)))) = (first_text, &sent)
                        && reason == "unknown_thread"
                    {
                        // It got there before the thread, so it certainly did not run.
                        let message = first_message_command(&thread_id, text);
                        sent = Some(self.send_live_command_and_await_ack(&req.machine_id, &message).await);
                    }
                    if let Some(Err(err)) = sent {
                        let code = match &err {
                            EngineError::CommandRejected(reason) => reason.clone(),
                            EngineError::DeliveryUnknown => "delivery_unknown".into(),
                            EngineError::Relay(RelayError::Closed) => "offline".into(),
                            EngineError::Store(err) => err.not_saved().unwrap_or("internal").into(),
                            _ => "internal".into(),
                        };
                        match (&req.home, &req.ticket) {
                            (Some(home), Some(ticket)) if keeps_brief => {
                                self.close_started_ticket(home, ticket, &thread_id);
                            }
                            // The ticket is still the only copy of its text.
                            _ => self.mutate(|d| {
                                update_thread_summary(d, &thread_id, |summary| summary.project.ticket_id = None);
                                Ok(())
                            })?,
                        }
                        return Ok(ActionOutcome::ThreadCreatedUnsent { thread_id, code, error: err.to_string() });
                    }
                } else if let Some(prompt) = initial_prompt
                    && !prompt.trim().is_empty()
                {
                    let _ = Box::pin(self.dispatch(ClientAction::SendMessage {
                        thread_id: thread_id.clone(),
                        text: prompt,
                        attachments: vec![],
                    }))
                    .await?;
                }

                if let (EngineMode::Live, Some(home), Some(ticket)) = (engine_mode, &req.home, &req.ticket) {
                    self.close_started_ticket(home, ticket, &thread_id);
                }
                Ok(ActionOutcome::ThreadCreated { thread_id })
            }

            ClientAction::ChangeTask { thread_id, change } => self.change_task(&thread_id, change).await,

            ClientAction::SetProjectContext {
                thread_id,
                mut context,
            } => {
                let rev = context
                    .get("rev")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| EngineError::InvalidInput("project context has no rev".into()))?;
                let stored_rev = |summary: &ThreadSummaryView| {
                    summary
                        .project
                        .project_context
                        .as_ref()
                        .and_then(|c| c.get("rev"))
                        .and_then(Value::as_u64)
                        .unwrap_or(0)
                };
                let (mode, machine_id, current_rev) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = d
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (
                        d.mode,
                        detail.summary.machine_id.clone(),
                        stored_rev(&detail.summary),
                    )
                };
                if mode == EngineMode::Live {
                    // Not kept for a later retry: by then the text it replaces may have changed.
                    self.send_live_command_and_await_ack_opts(
                        &machine_id,
                        &json!({
                            "op": "project_context_set",
                            "thread": thread_id,
                            "rev": rev,
                            "goal": context.get("goal"),
                            "rules": context.get("rules"),
                            "decisions": context.get("decisions"),
                        }),
                        false,
                    )
                    .await?;
                } else if rev != current_rev {
                    return Err(EngineError::CommandRejected("conflict".into()));
                }
                // The record follows the receipt. Until then this shows what was just accepted.
                context["rev"] = json!(rev + 1);
                self.mutate(|d| {
                    update_thread_summary(d, &thread_id, |summary| {
                        if stored_rev(summary) <= rev {
                            summary.project.project_context = Some(context.clone());
                        }
                    });
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::MoveThread {
                thread_id,
                to,
                phase,
            } => {
                let (machine_id, moved_to) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    if d.mode != EngineMode::Live {
                        return Err(EngineError::CommandRejected("unsupported".into()));
                    }
                    let detail = d
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    let meta = d.thread_meta_states.get(&thread_id);
                    (
                        detail.summary.machine_id.clone(),
                        meta.and_then(|ms| ms.fields.get("movedTo")).cloned(),
                    )
                };
                let mut payload = json!({
                    "op": "thread_move",
                    "thread": thread_id,
                    "phase": phase,
                    "to": to,
                });
                if phase == ThreadMovePhase::Prepare {
                    payload["expiresAt"] = json!(now_ms() + MOVE_TIMEOUT.as_millis() as i64);
                }
                if phase == ThreadMovePhase::Commit {
                    // The newest choice with its clock, so that the old machine picks the same one
                    // as every client.
                    let (to, hlc) =
                        moved_to.ok_or_else(|| EngineError::CommandRejected("invalid".into()))?;
                    payload["to"] = to;
                    payload["hlc"] = json!(hlc);
                }
                let (_, body) = self
                    .send_live_command_within(&machine_id, &payload, true, MOVE_TIMEOUT)
                    .await?;
                Ok(ActionOutcome::ThreadMove(
                    body.get("move").cloned().unwrap_or(Value::Null),
                ))
            }

            ClientAction::SetThreadTitle { thread_id, title } => {
                self.set_thread_meta(&thread_id, "title", json!(title)).await
            }

            ClientAction::SetThreadMovedTo { thread_id, to } => {
                self.set_thread_meta(&thread_id, "movedTo", json!(to)).await
            }

            ClientAction::Directory { machine_id, action } => {
                self.directory_command(&machine_id, action).await
            }

            ClientAction::GitHubCommand { thread_id, command } => {
                self.github_command(&thread_id, &command).await.map(ActionOutcome::MachineAnswer)
            }
            ClientAction::ReadWorkspace { thread_id, path, base } => {
                self.read_workspace(&thread_id, path, base).await
            }

            ClientAction::ReadProjectFile { thread_id, path, list, whole } => {
                self.read_project_file(&thread_id, path, list, whole).await
            }

            ClientAction::ReadAttachment { thread_id, item_id, attachment_id } => {
                self.read_attachment(&thread_id, &item_id, &attachment_id).await
            }

            ClientAction::DecideApproval {
                thread_id,
                request_id,
                decision,
                feedback,
            } => {
                let (mode, machine_id, bind, profile) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = d
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    let signed = detail.timeline.iter().find_map(|item| {
                        if let TimelineItemView::ApprovalRequest {
                            request_id: rid,
                            bind,
                            profile,
                            ..
                        } = item
                            && rid == &request_id
                        {
                            Some((bind.clone().unwrap_or_default(), profile.clone()))
                        } else {
                            None
                        }
                    });
                    let (bind, profile) = signed.unwrap_or_default();
                    (d.mode, detail.summary.machine_id.clone(), bind, profile)
                };

                if mode == EngineMode::Live {
                    let (wire_decision, wire_scope) = match decision {
                        ApprovalDecision::AllowOnce => ("approve_once", "once"),
                        ApprovalDecision::AllowForSession => ("approve_session", "session"),
                        ApprovalDecision::AllowForProject => ("approve_once", "project"),
                        ApprovalDecision::AllowForMachine => ("approve_once", "machine"),
                        ApprovalDecision::Deny => ("decline", "once"),
                        ApprovalDecision::StopTurn => ("cancel", "once"),
                    };
                    let mut payload = json!({
                        "op": "approve",
                        "thread": thread_id,
                        "request": request_id,
                        "decision": wire_decision,
                        "bind": bind,
                        "scope": wire_scope,
                    });
                    if let Some(profile) = profile {
                        payload["profile"] = json!(profile);
                    }
                    if let Some(fb) = feedback.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        payload["feedback"] = json!(fb);
                    }
                    let (cmd_id, _) = self
                        .send_live_command_and_await_ack(&machine_id, &payload)
                        .await?;
                    self.mutate(|d| {
                        apply_approval_in_memory(d, &thread_id, &request_id, decision, &cmd_id)?;
                        recompute_attention(&mut d.state, &d.thread_details);
                        sync_selected_if_matches(d, &thread_id);
                        Ok(())
                    })?;
                    return Ok(ActionOutcome::ApprovalSigned {
                        request_id,
                        decision_id: cmd_id,
                    });
                }

                let decision_id = self.mutate(|d| {
                    let sign_sk = d.identity.sign_seed;
                    let did = sign_single_approval_decision(&sign_sk, &thread_id, &request_id, decision)?;
                    apply_approval_in_memory(d, &thread_id, &request_id, decision, &did)?;
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(did)
                })?;
                Ok(ActionOutcome::ApprovalSigned {
                    request_id,
                    decision_id,
                })
            }

            ClientAction::DecideApprovalsBatch {
                thread_id,
                decisions,
            } => {
                if decisions.is_empty() {
                    return Err(EngineError::InvalidInput(
                        "Batch approval requires at least one decision".into(),
                    ));
                }
                let engine_mode = self
                    .inner
                    .data
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .mode;
                if engine_mode == EngineMode::Live {
                    // Each decision is its own signed `approve` command awaited against the
                    // daemon's `command_result`; signing locally without sending would mark the
                    // cards approved while the run stays blocked on the machine.
                    let mut decision_ids = Vec::with_capacity(decisions.len());
                    for (request_id, decision) in decisions {
                        if let ActionOutcome::ApprovalSigned { decision_id, .. } =
                            Box::pin(self.dispatch(ClientAction::DecideApproval {
                                thread_id: thread_id.clone(),
                                request_id,
                                decision,
                                feedback: None,
                            }))
                            .await?
                        {
                            decision_ids.push(decision_id);
                        }
                    }
                    return Ok(ActionOutcome::ApprovalBatchSigned {
                        count: decision_ids.len(),
                        decision_ids,
                    });
                }
                // Sign ONE independent Ed25519 decision per approval request — never collapsed!
                let decision_ids = self.mutate(|d| {
                    let sign_sk = d.identity.sign_seed;
                    let mut ids = Vec::with_capacity(decisions.len());
                    for (request_id, decision) in &decisions {
                        let did = sign_single_approval_decision(
                            &sign_sk,
                            &thread_id,
                            request_id,
                            *decision,
                        )?;
                        apply_approval_in_memory(d, &thread_id, request_id, *decision, &did)?;
                        ids.push(did);
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    push_toast(
                        &mut d.state,
                        NoticeTone::Success,
                        format!("Signed {} approval decisions", ids.len()),
                        None,
                    );
                    Ok(ids)
                })?;
                Ok(ActionOutcome::ApprovalBatchSigned {
                    count: decision_ids.len(),
                    decision_ids,
                })
            }

            ClientAction::AnswerQuestion {
                thread_id,
                request_id,
                reply,
            } => {
                let (mode, machine_id, item_id, bind, answers, follow_up) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = guard
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    let (item_id, bind, options, first_id, questions, follow_up, linked) = detail
                        .timeline
                        .iter()
                        .find_map(|item| match item {
                            TimelineItemView::QuestionCard {
                                id, request_id: rid, bind, questions, options, follow_up, linked, ..
                            } if rid == &request_id => Some((
                                id.clone(),
                                bind.clone(),
                                options,
                                questions.first().and_then(|q| q.get("id")).and_then(Value::as_str),
                                questions,
                                *follow_up,
                                *linked,
                            )),
                            _ => None,
                        })
                        .ok_or_else(|| EngineError::RequestNotFound(request_id.clone()))?;
                    // `None` skips the question.
                    let answers = match reply {
                        QuestionReply::Skip => None,
                        QuestionReply::Each(answers) => Some(answers),
                        QuestionReply::First { selected, freeform } => {
                            // Native cards pick by option ID; the wire names options by label.
                            let selected = selected
                                .into_iter()
                                .map(|pick| {
                                    options
                                        .iter()
                                        .find(|o| o.id == pick)
                                        .map_or(pick, |o| o.label.clone())
                                })
                                .collect();
                            Some(BTreeMap::from([(
                                first_id.unwrap_or("q0").to_owned(),
                                QuestionAnswer { selected, other: freeform },
                            )]))
                        }
                    };
                    if answers.as_ref().is_some_and(BTreeMap::is_empty) {
                        return Err(EngineError::InvalidInput("Answer cannot be empty".into()));
                    }
                    // Its machine closes one that is linked without a reply, as it does with a question that the agent waits for.
                    let follow_up = (follow_up && !(linked && answers.is_none()))
                        .then(|| answers.as_ref().map(|answers| follow_ups::reply(questions, answers)));
                    (guard.mode, detail.summary.machine_id.clone(), item_id, bind, answers, follow_up)
                };
                // Nothing waits for this one. The answer is an ordinary message.
                if let Some(reply) = follow_up {
                    let text = reply.ok_or_else(|| {
                        EngineError::InvalidInput("A follow-up question cannot be skipped".into())
                    })?;
                    let answers = json!({ "question": item_id, "answer": answers });
                    return Box::pin(self.dispatch(ClientAction::SendReply { thread_id, text, answers, steer: false })).await;
                }
                if mode == EngineMode::Live {
                    let mut payload = json!({
                        "op": "answer",
                        "thread": thread_id,
                        "item": item_id,
                        "request": request_id,
                        "bind": bind.unwrap_or_default(),
                        "origin": "user",
                        "answer": {},
                    });
                    match &answers {
                        None => payload["decline"] = json!(true),
                        Some(answers) => {
                            for (question, answer) in answers {
                                let other =
                                    answer.other.as_deref().map(str::trim).filter(|s| !s.is_empty());
                                payload["answer"][question] =
                                    json!({ "selected": answer.selected, "other": other, "note": null });
                            }
                        }
                    }
                    // Only a daemon `command_result` may mark the question answered.
                    self.send_live_command_and_await_ack(&machine_id, &payload).await?;
                }
                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    for item in &mut detail.timeline {
                        if let TimelineItemView::QuestionCard {
                            request_id: rid,
                            questions,
                            selected,
                            freeform_answer,
                            answers: given,
                            answered,
                            skipped,
                            ..
                        } = item
                            && rid == &request_id
                            // The daemon's resolved record may have arrived before this ACK.
                            && !*answered
                        {
                            *answered = true;
                            *skipped = answers.is_none();
                            let first_id =
                                questions.first().and_then(|q| q.get("id")).and_then(Value::as_str);
                            if let Some(answer) = answers.as_ref().and_then(|all| match first_id {
                                Some(id) => all.get(id),
                                None => all.values().next(),
                            }) {
                                *selected = answer.selected.clone();
                                *freeform_answer = answer.other.clone();
                            }
                            if let Some(answers) = &answers {
                                *given = answers.clone();
                            }
                        }
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::DecidePlan {
                thread_id,
                request_id,
                decision,
                mode,
                feedback,
                steps,
                decisions,
            } => {
                let cleaned_steps: Option<Vec<String>> = steps.as_ref().map(|raw| {
                    raw.iter()
                        .map(|s| s.trim().to_owned())
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                }).filter(|v| !v.is_empty());

                let (engine_mode, machine_id, bind_opt, plan_hash_str, chosen_mode_opt) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = d
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    let plan_item = detail.timeline.iter().find(|it| {
                        matches!(
                            it,
                            TimelineItemView::PlanReview { request_id: rid, id, .. }
                            if rid == &request_id || id == &request_id
                        )
                    });
                    let Some(TimelineItemView::PlanReview {
                        bind,
                        plan_hash,
                        markdown,
                        allowed_modes,
                        status,
                        ..
                    }) = plan_item
                    else {
                        return Err(EngineError::RequestNotFound(request_id));
                    };
                    if *status != PlanReviewStatus::Pending {
                        return Err(EngineError::CommandRejected("already_resolved".into()));
                    }
                    let chosen_mode = if decision == PlanDecision::Approve {
                        let req_m = canonical_permission_mode(
                            mode.unwrap_or(detail.summary.permission_mode),
                        );
                        if let Some(cap) = effective_cap_for(
                            &d,
                            &detail.summary.machine_id,
                            detail.summary.runtime,
                        ) && canonical_mode_rank(req_m) > canonical_mode_rank(cap)
                        {
                            return Err(EngineError::CommandRejected("choice_not_offered".into()));
                        }
                        if !allowed_modes.is_empty()
                            && !allowed_modes
                                .iter()
                                .any(|m| canonical_permission_mode(*m) == req_m)
                        {
                            return Err(EngineError::CommandRejected("choice_not_offered".into()));
                        }
                        Some(req_m)
                    } else {
                        None
                    };
                    let computed_hash = plan_hash
                        .clone()
                        .unwrap_or_else(|| b64u(&sha256(markdown.as_bytes())));
                    (
                        d.mode,
                        detail.summary.machine_id.clone(),
                        bind.clone(),
                        computed_hash,
                        chosen_mode,
                    )
                };

                if engine_mode == EngineMode::Live {
                    let mut body = Map::new();
                    body.insert("op".into(), json!("approve"));
                    body.insert("thread".into(), json!(thread_id));
                    body.insert("request".into(), json!(request_id));
                    body.insert("bind".into(), json!(bind_opt.unwrap_or_default()));
                    body.insert("planHash".into(), json!(plan_hash_str));
                    body.insert("scope".into(), json!("once"));
                    match decision {
                        PlanDecision::Approve => {
                            body.insert("decision".into(), json!("approve_once"));
                            if let Some(m) = chosen_mode_opt {
                                body.insert("mode".into(), json!(permission_mode_wire_str(m)));
                            }
                            if let Some(ref st) = cleaned_steps {
                                body.insert("planSteps".into(), json!(st));
                            }
                            if let Some(ref decs) = decisions
                                && !decs.is_empty()
                            {
                                body.insert("planDecisions".into(), json!(decs));
                            }
                            if let Some(ref fb) = feedback
                                && !fb.trim().is_empty()
                            {
                                body.insert("feedback".into(), json!(fb));
                            }
                        }
                        PlanDecision::RequestChanges => {
                            body.insert("decision".into(), json!("decline"));
                            body.insert(
                                "feedback".into(),
                                json!(feedback.as_deref().unwrap_or("")),
                            );
                        }
                    }
                    // Strictly await real daemon `command_result` before changing local plan or mode!
                    self.send_live_command_and_await_ack(&machine_id, &Value::Object(body))
                        .await?;
                }

                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    let mut found = false;
                    let mut transitioned_from_pending = false;
                    for item in &mut detail.timeline {
                        if let TimelineItemView::PlanReview {
                            id,
                            request_id: rid,
                            steps: plan_steps,
                            markdown,
                            decisions: plan_decisions,
                            chosen_mode,
                            continuous_auto_run,
                            status,
                            feedback: fb,
                            ..
                        } = item
                            && (rid == &request_id || id == &request_id)
                        {
                            found = true;
                            if *status != PlanReviewStatus::Pending {
                                if engine_mode == EngineMode::Live {
                                    // The daemon already accepted our command and streamed the
                                    // authoritative resolved `plan_review` record before this
                                    // post-ACK continuation acquired the state lock; keep the
                                    // daemon's verified record intact without false error.
                                    break;
                                }
                                return Err(EngineError::CommandRejected(
                                    "already_resolved".into(),
                                ));
                            }
                            transitioned_from_pending = true;
                            if let Some(clean) = cleaned_steps.as_ref() {
                                *plan_steps = clean.clone();
                                *markdown = clean
                                    .iter()
                                    .enumerate()
                                    .map(|(i, s)| format!("{}. {s}", i + 1))
                                    .collect::<Vec<_>>()
                                    .join("\n");
                            }
                            if let Some(ref chosen_map) = decisions {
                                for fork in plan_decisions.iter_mut() {
                                    if let Some(val) = chosen_map.get(&fork.id) {
                                        fork.chosen = Some(val.clone());
                                    }
                                }
                            }
                            match decision {
                                PlanDecision::Approve => {
                                    *continuous_auto_run = true;
                                    *status = PlanReviewStatus::Approved;
                                    *chosen_mode = chosen_mode_opt;
                                }
                                PlanDecision::RequestChanges => {
                                    *status = PlanReviewStatus::ChangesRequested;
                                    *chosen_mode = None;
                                }
                            }
                            *fb = feedback.clone();
                            break;
                        }
                    }
                    if !found {
                        return Err(EngineError::RequestNotFound(request_id));
                    }
                    // NEVER mutate thread permission_mode on decline/rejection — ONLY on accepted Approve
                    // (and never overwrite an authoritative mode already applied by the streamed record).
                    if transitioned_from_pending
                        && decision == PlanDecision::Approve
                        && let Some(applied_mode) = chosen_mode_opt
                    {
                        detail.summary.permission_mode = applied_mode;
                        if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                            sum.permission_mode = applied_mode;
                        }
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::SetThreadPermissionMode { thread_id, mode } => {
                let canonical = canonical_permission_mode(mode);
                let (engine_mode, machine_id) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = d
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    if let Some(cap) = effective_cap_for(
                        &d,
                        &detail.summary.machine_id,
                        detail.summary.runtime,
                    ) && canonical_mode_rank(canonical) > canonical_mode_rank(cap)
                    {
                        return Err(EngineError::CommandRejected("choice_not_offered".into()));
                    }
                    (d.mode, detail.summary.machine_id.clone())
                };
                if engine_mode == EngineMode::Live {
                    self.send_live_command_and_await_ack(
                        &machine_id,
                        &json!({
                            "op": "permission_mode_set",
                            "thread": thread_id,
                            "mode": permission_mode_wire_str(canonical),
                        }),
                    )
                    .await?;
                }
                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    detail.summary.permission_mode = canonical;
                    if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                        sum.permission_mode = canonical;
                    }
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::SetThreadModel {
                thread_id,
                runtime,
                expected_runtime_epoch,
                model,
                effort,
                fast,
                pause_id,
            } => {
                let (engine_mode, machine_id, current_runtime, verified_header) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = d
                        .thread_details
                        .get(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    (
                        d.mode,
                        detail.summary.machine_id.clone(),
                        detail.summary.runtime,
                        d.verified_thread_headers.get(&thread_id).cloned(),
                    )
                };
                let target_runtime = runtime.unwrap_or(current_runtime);
                let is_runtime_switch = target_runtime != current_runtime;

                if engine_mode == EngineMode::Live {
                    if is_runtime_switch {
                        let verified = verified_header.ok_or_else(|| {
                            EngineError::InvalidInput(
                                "Verified thread header is unavailable for runtime switch".into(),
                            )
                        })?;
                        if verified.writer_id != machine_id {
                            return Err(EngineError::InvalidInput(
                                "Thread header writer does not match target machine".into(),
                            ));
                        }
                        if verified.imported {
                            return Err(EngineError::InvalidInput(
                                "Imported thread is read-only".into(),
                            ));
                        }
                        if let Some(expected) = expected_runtime_epoch
                            && expected != verified.runtime_epoch
                        {
                            return Err(EngineError::InvalidInput("stale_runtime".into()));
                        }
                        if target_runtime == verified.runtime {
                            return Err(EngineError::InvalidInput("same_runtime".into()));
                        }

                        let mut body = Map::new();
                        body.insert("op".into(), json!("thread_runtime_switch"));
                        body.insert("thread".into(), json!(thread_id));
                        body.insert(
                            "expectedRuntimeEpoch".into(),
                            json!(verified.runtime_epoch),
                        );
                        body.insert("runtime".into(), json!(runtime_wire_str(target_runtime)));
                        if let Some(profile) = target_runtime.native_profile() {
                            body.insert("profile".into(), json!(profile));
                        }
                        if let Some(ref m) = model
                            && !m.trim().is_empty()
                        {
                            body.insert("model".into(), json!(m));
                        }
                        if let Some(ref eff) = effort
                            && !eff.trim().is_empty()
                        {
                            body.insert("effort".into(), json!(eff));
                        }
                        if let Some(f) = fast {
                            body.insert("fast".into(), json!(f));
                        }
                        if let Some(pause) = pause_id {
                            body.insert("pauseId".into(), json!(pause));
                        }
                        self.send_live_command_and_await_ack(&machine_id, &Value::Object(body))
                            .await?;
                        // Never optimistically mutate runtime or bump runtime_epoch in Live mode:
                        // the writer's canonical verified `"thread"` record updates state & epoch.
                        return Ok(ActionOutcome::Ok);
                    }

                    let mut body = Map::new();
                    body.insert("op".into(), json!("thread_settings"));
                    body.insert("thread".into(), json!(thread_id));
                    if let Some(ref m) = model
                        && !m.trim().is_empty()
                    {
                        body.insert("model".into(), json!(m));
                    }
                    if let Some(ref eff) = effort
                        && !eff.trim().is_empty()
                    {
                        body.insert("effort".into(), json!(eff));
                    }
                    if let Some(f) = fast {
                        body.insert("fast".into(), json!(f));
                    }
                    self.send_live_command_and_await_ack(&machine_id, &Value::Object(body))
                        .await?;
                    // Do not optimistically overwrite state in Live mode; verified thread record is authoritative.
                    return Ok(ActionOutcome::Ok);
                }
                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    if is_runtime_switch {
                        detail.summary.runtime = target_runtime;
                        detail.summary.runtime_epoch = detail.summary.runtime_epoch.saturating_add(1);
                    }
                    if let Some(ref m) = model
                        && !m.trim().is_empty()
                    {
                        detail.summary.model = m.clone();
                    }
                    if effort.is_some() {
                        detail.summary.effort = effort.clone().filter(|s| !s.trim().is_empty());
                    } else if is_runtime_switch {
                        detail.summary.effort = None;
                    }
                    if let Some(f) = fast {
                        detail.summary.fast = f;
                    } else if is_runtime_switch {
                        detail.summary.fast = false;
                    }
                    if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                        sum.runtime = detail.summary.runtime;
                        sum.runtime_epoch = detail.summary.runtime_epoch;
                        sum.model = detail.summary.model.clone();
                        sum.effort = detail.summary.effort.clone();
                        sum.fast = detail.summary.fast;
                    }
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::SubmitSecret {
                thread_id,
                request_id,
                mut value,
                delivery,
            } => {
                if value.trim().is_empty() {
                    return Err(EngineError::InvalidInput(
                        "Secret value cannot be empty".into(),
                    ));
                }
                // Live: the value goes only to the machine that asked, sealed to its box key
                // (wire shape: `apps/bosund/src/secrets` `applyAuthorized` / `secretValue`).
                let live_target = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    if d.mode == EngineMode::Live {
                        let detail = d
                            .thread_details
                            .get(&thread_id)
                            .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                        let wire = d
                            .secret_wire
                            .get(&(thread_id.clone(), request_id.clone()))
                            .cloned()
                            .ok_or_else(|| EngineError::RequestNotFound(request_id.clone()))?;
                        let machine_id = detail.summary.machine_id.clone();
                        let box_pk = active_machine_box_key(&d, &machine_id)?;
                        Some((machine_id, box_pk, wire))
                    } else {
                        None
                    }
                };
                if let Some((machine_id, box_pk, wire)) = live_target {
                    let delivery = match delivery {
                        // Refused here, with nothing sent: the machine would reject it anyway
                        // (`delivery_not_offered`), and the choice is never replaced silently.
                        Some(chosen) if !wire.offers(chosen) => {
                            return Err(EngineError::InvalidInput(format!(
                                "delivery_not_offered: this secret request does not offer '{}' delivery",
                                chosen.as_wire()
                            )));
                        }
                        Some(chosen) => chosen,
                        None => wire.least_exposing_delivery(),
                    };
                    let sealed =
                        seal_secret_answer(&box_pk, &request_id, &wire.bind, value.as_str());
                    // The plaintext is gone before anything is awaited; only the sealed box
                    // leaves this scope.
                    value.zeroize();
                    drop(value);
                    let sealed = sealed.map_err(|_| {
                        EngineError::Relay(RelayError::Crypto(
                            "could not seal the secret to the target machine's box key".into(),
                        ))
                    })?;
                    let mut body = Map::new();
                    body.insert("op".into(), json!("secret_provide"));
                    body.insert("thread".into(), json!(thread_id));
                    body.insert("item".into(), json!(wire.item_id));
                    body.insert("request".into(), json!(request_id));
                    body.insert("bind".into(), json!(wire.bind));
                    body.insert("sealed".into(), json!(sealed));
                    body.insert("delivery".into(), json!(delivery.as_wire()));
                    body.insert("origin".into(), json!("user"));
                    // Never written to the local outbox: a sealed secret must not sit on disk
                    // waiting to be replayed.
                    self.send_live_command_and_await_ack_opts(
                        &machine_id,
                        &Value::Object(body),
                        false,
                    )
                    .await?;
                    // The machine accepted. Its own `completed` record follows and replaces the
                    // card; until then show what it confirmed. A rejection or timeout returned
                    // above and left the card pending.
                    return self.mutate(|d| {
                        if let Some(detail) = d.thread_details.get_mut(&thread_id) {
                            for item in &mut detail.timeline {
                                if let TimelineItemView::SecretRequest {
                                    request_id: rid,
                                    status,
                                    delivered_mode,
                                    ..
                                } = item
                                    && rid == &request_id
                                    && *status == SecretRequestStatus::Pending
                                {
                                    *status = SecretRequestStatus::Submitted;
                                    *delivered_mode = Some(delivery);
                                    break;
                                }
                            }
                        }
                        recompute_attention(&mut d.state, &d.thread_details);
                        sync_selected_if_matches(d, &thread_id);
                        Ok(ActionOutcome::Ok)
                    });
                }
                // Demo: nothing is sent anywhere; seal to a throwaway key and zeroize.
                let secret_byte_len = value.len();
                let ephemeral_pk =
                    bosun_crypto::x25519_public_key(&bosun_crypto::random_bytes::<32>());
                let _sealed_preview = bosun_crypto::seal_box(&ephemeral_pk, value.as_bytes());
                // Explicitly zeroize and drop plaintext BEFORE touching state or returning.
                use zeroize::Zeroize;
                value.zeroize();
                drop(value);

                self.mutate(|d| {
                    let detail = d
                        .thread_details
                        .get_mut(&thread_id)
                        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.clone()))?;
                    let mut found = false;
                    let mut env_name_label = String::new();
                    for item in &mut detail.timeline {
                        if let TimelineItemView::SecretRequest {
                            request_id: rid,
                            env_name,
                            status,
                            ..
                        } = item
                            && rid == &request_id
                        {
                            *status = SecretRequestStatus::Submitted;
                            env_name_label = env_name.clone();
                            found = true;
                            break;
                        }
                    }
                    if !found {
                        return Err(EngineError::RequestNotFound(request_id));
                    }
                    detail.timeline.push(TimelineItemView::Notice {
                        id: format!("itm_sec_done_{}", Uuid::new_v4().simple()),
                        tone: NoticeTone::Success,
                        text: format!(
                            "Sealed {env_name_label} ({secret_byte_len} bytes) and zeroized local memory"
                        ),
                        ts_ms: now_ms(),
                        data: None,
                        compaction: None,
                    });
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::DeclineSecret { thread_id, request_id } => {
                self.settle_secret(thread_id, request_id, "secret_decline").await
            }

            ClientAction::DeleteSecret { thread_id, request_id } => {
                self.settle_secret(thread_id, request_id, "secret_delete").await
            }

            ClientAction::SetWorkspaceCleanup { machine_id, after } => {
                let mode = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    if !guard.state.machines.iter().any(|m| m.id == machine_id) {
                        return Err(EngineError::MachineNotFound(machine_id));
                    }
                    guard.mode
                };
                if mode == EngineMode::Live {
                    self.send_live_command_and_await_ack(
                        &machine_id,
                        &json!({ "op": "workspace_cleanup_settings", "after": after }),
                    )
                    .await?;
                }
                self.mutate(|d| {
                    if let Some(machine) = d.state.machines.iter_mut().find(|m| m.id == machine_id) {
                        machine.workspace_cleanup = Some(after);
                    }
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::ReplySubtask {
                thread_id,
                subtask_id,
                text,
                question,
            } => {
                if text.trim().is_empty() {
                    return Err(EngineError::InvalidInput(
                        "Subtask reply cannot be empty".into(),
                    ));
                }
                let (engine_mode, parent_machine_id) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let sub = d
                        .state
                        .subtasks
                        .iter()
                        .find(|s| s.id == subtask_id && s.thread_id == thread_id)
                        .ok_or_else(|| EngineError::SubtaskNotFound(subtask_id.clone()))?;
                    let mid = d
                        .thread_details
                        .get(&thread_id)
                        .map(|t| t.summary.machine_id.clone())
                        .unwrap_or_else(|| sub.machine_id.clone());
                    (d.mode, mid)
                };
                if engine_mode == EngineMode::Live {
                    let mut command = json!({
                        "op": "task_send",
                        "taskId": subtask_id,
                        "thread": thread_id,
                        "text": text,
                    });
                    if let Some(question) = question {
                        command["question"] = json!(question);
                    }
                    self.send_live_command_and_await_ack(&parent_machine_id, &command).await?;
                }
                self.mutate(|d| {
                    let sub = d
                        .state
                        .subtasks
                        .iter_mut()
                        .find(|s| s.id == subtask_id && s.thread_id == thread_id)
                        .ok_or_else(|| EngineError::SubtaskNotFound(subtask_id.clone()))?;
                    sub.status = SubtaskStatus::Running;
                    sub.latest_output = format!("你的回复：{text}");
                    sub.updated_at_ms = now_ms();
                    if let Some(detail) = d.thread_details.get_mut(&thread_id) {
                        for item in &mut detail.timeline {
                            if let TimelineItemView::SubtaskCard {
                                subtask_id: sid,
                                status,
                                summary,
                                ..
                            } = item
                                && sid == &subtask_id
                            {
                                *status = SubtaskStatus::Running;
                                *summary = format!("收到回复，继续执行：{text}");
                            }
                        }
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::CancelSubtask {
                thread_id,
                subtask_id,
            } => {
                let (engine_mode, parent_machine_id, attempt_id) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let sub = d
                        .state
                        .subtasks
                        .iter()
                        .find(|s| s.id == subtask_id && s.thread_id == thread_id)
                        .ok_or_else(|| EngineError::SubtaskNotFound(subtask_id.clone()))?;
                    let mid = d
                        .thread_details
                        .get(&thread_id)
                        .map(|t| t.summary.machine_id.clone())
                        .unwrap_or_else(|| sub.machine_id.clone());
                    let aid = sub
                        .attempt_id
                        .clone()
                        .unwrap_or_else(|| format!("{subtask_id}.a{}", sub.attempt));
                    (d.mode, mid, aid)
                };
                if engine_mode == EngineMode::Live {
                    self.send_live_command_and_await_ack(
                        &parent_machine_id,
                        &json!({
                            "op": "task_cancel",
                            "thread": thread_id,
                            "task": subtask_id,
                            "attempt": attempt_id,
                            "origin": "user",
                        }),
                    )
                    .await?;
                }
                self.mutate(|d| {
                    let sub = d
                        .state
                        .subtasks
                        .iter_mut()
                        .find(|s| s.id == subtask_id && s.thread_id == thread_id)
                        .ok_or_else(|| EngineError::SubtaskNotFound(subtask_id.clone()))?;
                    sub.status = SubtaskStatus::Cancelled;
                    sub.phase = "cancelled".into();
                    sub.current_action = "已由你取消".into();
                    sub.can_retry = true;
                    sub.latest_output = "已由你取消".into();
                    sub.updated_at_ms = now_ms();
                    if let Some(detail) = d.thread_details.get_mut(&thread_id) {
                        for item in &mut detail.timeline {
                            if let TimelineItemView::SubtaskCard {
                                subtask_id: sid,
                                status,
                                summary,
                                ..
                            } = item
                                && sid == &subtask_id
                            {
                                *status = SubtaskStatus::Cancelled;
                                *summary = "已取消".into();
                            }
                        }
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::DecideIncomingTask {
                thread_id,
                request_id,
                accept,
                remember,
            } => {
                let (machine_id, payload) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let task = d
                        .state
                        .incoming_tasks
                        .iter()
                        .find(|t| t.thread_id == thread_id && t.record["item"] == request_id.as_str())
                        .ok_or_else(|| EngineError::RequestNotFound(request_id.clone()))?;
                    if task.record["status"] != "pending" {
                        return Err(EngineError::CommandRejected("stale_task".into()));
                    }
                    let data = &task.record["data"];
                    let mut payload = json!({
                        "op": "task_decide",
                        "task": data["task"],
                        "attempt": data["attempt"],
                        "request": data["request"],
                        "spawnDigest": data["spawnDigest"],
                        "decision": if accept { "accept" } else { "decline" },
                    });
                    // The target remembers no decision about its own tasks or one with its own permission profile.
                    if let Some(profile) = data.get("profile") {
                        payload["profile"] = profile.clone();
                    } else if remember && data["source"] != task.machine_id.as_str() {
                        payload["remember"] = json!(true);
                    }
                    (task.machine_id.clone(), payload)
                };
                // Not kept for a retry: the user decides about the request as it is now.
                let (_, result) = self
                    .send_live_command_and_await_ack_opts(&machine_id, &payload, false)
                    .await?;
                Ok(ActionOutcome::IncomingTaskDecided {
                    remember_skipped: result.get("rememberSkipped") == Some(&json!(true)),
                })
            }

            ClientAction::RetrySubtask {
                thread_id,
                subtask_id,
            } => {
                let (engine_mode, parent_machine_id, attempt_id, action_digest, task_mode, online) = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let sub = d
                        .state
                        .subtasks
                        .iter()
                        .find(|s| s.id == subtask_id && s.thread_id == thread_id)
                        .ok_or_else(|| EngineError::SubtaskNotFound(subtask_id.clone()))?;
                    let mid = d
                        .thread_details
                        .get(&thread_id)
                        .map(|t| t.summary.machine_id.clone())
                        .unwrap_or_else(|| sub.machine_id.clone());
                    let aid = sub
                        .attempt_id
                        .clone()
                        .unwrap_or_else(|| format!("{subtask_id}.a{}", sub.attempt));
                    // The machine compares the digest with the action that it put on the card.
                    let retry = sub.offers.as_ref().map(|offers| &offers["retry"]).filter(|retry| retry["action"].is_object());
                    if d.mode == EngineMode::Live && retry.is_none() {
                        return Err(EngineError::CommandRejected("already_closed".into()));
                    }
                    let digest = retry
                        .map(|retry| bosun_crypto::canonical_bytes(&retry["action"]).map(|bytes| b64u(&sha256(&bytes))))
                        .transpose()
                        .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                    let mode = retry.and_then(|retry| retry["mode"].as_str()).unwrap_or("auto_edit").to_owned();
                    (d.mode, mid, aid, digest, mode, sub.machine_online)
                };
                if engine_mode == EngineMode::Live {
                    if !online {
                        return Err(EngineError::CommandRejected("target_offline".into()));
                    }
                    self.send_live_command_and_await_ack(
                        &parent_machine_id,
                        &json!({
                            "op": "task_retry",
                            "thread": thread_id,
                            "task": subtask_id,
                            "attempt": attempt_id,
                            "action": action_digest,
                            "mode": task_mode,
                            "origin": "user",
                        }),
                    )
                    .await?;
                }
                self.mutate(|d| {
                    let sub = d
                        .state
                        .subtasks
                        .iter_mut()
                        .find(|s| s.id == subtask_id && s.thread_id == thread_id)
                        .ok_or_else(|| EngineError::SubtaskNotFound(subtask_id.clone()))?;
                    if !sub.machine_online {
                        sub.blocking_reason = Some(format!("{} is offline", sub.machine_name));
                        return Ok(ActionOutcome::Ok);
                    }
                    // The card of the new attempt can arrive before the answer to the command.
                    if !sub.next_attempt(&attempt_id) {
                        return Ok(ActionOutcome::Ok);
                    }
                    sub.status = SubtaskStatus::Running;
                    sub.phase = "building".into();
                    sub.current_action = format!("正在进行第 {} 次尝试", sub.attempt);
                    sub.blocking_reason = None;
                    sub.error_detail = None;
                    sub.can_retry = false;
                    sub.latest_output =
                        format!("正在“{}”上进行第 {} 次尝试", sub.machine_name, sub.attempt);
                    sub.updated_at_ms = now_ms();
                    if let Some(detail) = d.thread_details.get_mut(&thread_id) {
                        for item in &mut detail.timeline {
                            if let TimelineItemView::SubtaskCard {
                                subtask_id: sid,
                                status,
                                summary,
                                ..
                            } = item
                                && sid == &subtask_id
                            {
                                *status = SubtaskStatus::Running;
                                *summary = sub.latest_output.clone();
                            }
                        }
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &thread_id);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::OpenArtifact {
                thread_id,
                artifact_id,
                open_browser,
            } => {
                let demo = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.mode == EngineMode::Demo {
                        let Some((title, bytes)) = guard.artifact_blobs.get(&artifact_id) else {
                            return Err(EngineError::ArtifactNotFound(artifact_id));
                        };
                        let scheme = match guard.state.theme_mode {
                            ThemeMode::Dark => "dark",
                            _ => "light",
                        };
                        Some((title.clone(), bytes.clone(), scheme.to_owned()))
                    } else {
                        None
                    }
                };

                let session = match demo {
                    Some((title, html_bytes, color_scheme)) => {
                        self.inner.artifact_host.start_inline_html(
                            artifact_id.clone(),
                            Some(title),
                            &html_bytes,
                            None,
                            Some(color_scheme),
                        )?
                    }
                    // Live: only content that matched the signed record is ever served.
                    None => self.open_live_artifact(&thread_id, &artifact_id).await?,
                };

                if open_browser {
                    open_in_system_browser(&session.shell_url)?;
                }

                let preview_url = session.shell_url.clone();
                self.mutate(|d| {
                    if let Some(detail) = d.thread_details.get_mut(&thread_id) {
                        for item in &mut detail.timeline {
                            if let TimelineItemView::ArtifactCard {
                                artifact_id: aid,
                                preview_url: url_slot,
                                ..
                            } = item
                                && aid == &artifact_id
                            {
                                *url_slot = Some(preview_url.clone());
                            }
                        }
                    }
                    sync_selected_if_matches(d, &thread_id);
                    Ok(())
                })?;

                Ok(ActionOutcome::ArtifactOpened(session))
            }

            ClientAction::LoadArtifactPreview {
                thread_id,
                artifact_id,
            } => {
                let unsupported = || {
                    artifact_error(
                        "unsupported",
                        "this kind of artifact has no inline preview; open it in the browser",
                    )
                };
                // Demo artifacts are answered from the built-in blobs; Live ones only after the
                // record says that the page can show them, so nothing is downloaded in vain.
                let demo = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.mode == EngineMode::Demo {
                        let Some((_, bytes)) = guard.artifact_blobs.get(&artifact_id) else {
                            return Err(EngineError::ArtifactNotFound(artifact_id));
                        };
                        let shown = guard.thread_details.get(&thread_id).and_then(|detail| {
                            detail.timeline.iter().find_map(|it| match it {
                                TimelineItemView::ArtifactCard {
                                    artifact_id: aid,
                                    artifact_kind,
                                    version,
                                    ..
                                } if aid == &artifact_id => Some((*artifact_kind, *version)),
                                _ => None,
                            })
                        });
                        let (kind, version) = shown.unwrap_or((ArtifactKind::Html, 1));
                        Some((kind, version, None, Arc::new(bytes.clone())))
                    } else {
                        let meta = verified_artifact_in(&guard, &thread_id, &artifact_id)?;
                        if meta.kind == ArtifactKind::Site && meta.bytes > MAX_SITE_PREVIEW_BYTES {
                            return Err(artifact_error("too_large", "the site is too large for a preview"));
                        }
                        None
                    }
                };
                let (kind, version, entry, bytes) = match demo {
                    Some(found) => found,
                    None => {
                        let (meta, bytes) =
                            self.load_live_artifact(&thread_id, &artifact_id).await?;
                        (meta.kind, meta.version, meta.entry, bytes)
                    }
                };
                // Lossy, like the web client: an artifact with a stray byte still previews.
                let content = || Some(String::from_utf8_lossy(&bytes).into_owned());
                let (html, text, site) = match kind {
                    ArtifactKind::Html => (content(), None, None),
                    ArtifactKind::Markdown | ArtifactKind::Text => (None, content(), None),
                    ArtifactKind::Site => (None, None, Some(SiteArchive { archive: URL_SAFE_NO_PAD.encode(bytes.as_slice()), entry })),
                    _ => return Err(unsupported()),
                };
                Ok(ActionOutcome::ArtifactPreview {
                    artifact_id,
                    version,
                    html,
                    text,
                    site,
                })
            }

            ClientAction::SetRuntimeEnabled {
                machine_id,
                runtime,
                enabled,
            } => {
                let command = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let machine = d
                        .state
                        .machines
                        .iter()
                        .find(|m| m.id == machine_id)
                        .ok_or_else(|| EngineError::MachineNotFound(machine_id.clone()))?;
                    let mut command = json!({
                        "op": "machine_runtime_set",
                        "runtime": runtime.as_str(),
                        "enabled": enabled,
                        "expiresAt": now_ms() + MACHINE_SETTING_TTL_MS,
                    });
                    if let Some(revision) = machine.reported.as_ref()
                        .and_then(|r| r.pointer("/machineSettings/runtimePreferences/revision"))
                    {
                        command["ifRevision"] = revision.clone();
                    }
                    (d.mode == EngineMode::Live).then_some(command)
                };
                if let Some(command) = command {
                    self.change_machine(&machine_id, command).await?;
                }
                self.mutate(|d| {
                    let machine = d
                        .state
                        .machines
                        .iter_mut()
                        .find(|m| m.id == machine_id)
                        .ok_or_else(|| EngineError::MachineNotFound(machine_id.clone()))?;
                    let rt = machine
                        .runtimes
                        .iter_mut()
                        .find(|r| r.id == runtime)
                        .ok_or_else(|| EngineError::RuntimeUnavailable(runtime, machine.name.clone()))?;
                    rt.enabled = enabled;
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::ChangeMachine { machine_id, command } => {
                self.change_machine(&machine_id, command).await.map(ActionOutcome::MachineAnswer)
            }

            ClientAction::RemoveDevice { device_id } => self.remove_device(&device_id).await,

            ClientAction::CompleteOnboarding => self.mutate(|d| {
                d.state.onboarding_completed = true;
                Ok(ActionOutcome::Ok)
            }),

            ClientAction::SetThemeMode(mode) => self.mutate(|d| {
                d.state.theme_mode = mode;
                Ok(ActionOutcome::Ok)
            }),

            ClientAction::SetUsageChartStyle(style) => self.mutate(|d| {
                d.state.usage_chart_style = style;
                Ok(ActionOutcome::Ok)
            }),

            ClientAction::SearchGlobal {
                query,
                include_archived,
            } => {
                let trimmed = query.trim();
                if trimmed.is_empty() {
                    return Ok(ActionOutcome::SearchResults(vec![]));
                }
                // Try SQLCipher FTS5 first if a live store is attached.
                // Lock order is `data` -> `store` everywhere else (relay event handling persists
                // while holding `data`), so release `store` before touching `data` here.
                let db_rows = {
                    let store_guard = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
                    match store_guard.as_ref() {
                        Some(store) => Some(store.search(trimmed, 50, include_archived)?),
                        None => None,
                    }
                };
                let db_hits: Option<Vec<SearchHit>> = {
                    if let Some(rows) = db_rows {
                        let data_guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                        let hits = rows
                            .into_iter()
                            .map(|row| {
                                let thread_title = data_guard
                                    .state
                                    .threads
                                    .iter()
                                    .find(|t| t.id == row.thread_id)
                                    .map(|t| t.title.clone())
                                    .unwrap_or_else(|| row.thread_id.clone());
                                let snippet = row
                                    .item
                                    .pointer("/data/text")
                                    .or_else(|| row.item.get("text"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .chars()
                                    .take(160)
                                    .collect();
                                SearchHit {
                                    thread_id: row.thread_id,
                                    thread_title,
                                    item_id: row.item_id,
                                    snippet,
                                    ts_ms: row.item.get("ts").and_then(|v| v.as_i64()).unwrap_or(0),
                                }
                            })
                            .collect();
                        Some(hits)
                    } else {
                        None
                    }
                };
                if let Some(hits) = db_hits
                    && !hits.is_empty()
                {
                    return Ok(ActionOutcome::SearchResults(hits));
                }

                // In-memory scan (used in Demo mode and for unpersisted live timeline entries).
                let needle = trimmed.to_lowercase();
                let hits = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let mut out = Vec::new();
                    for summary in &guard.state.threads {
                        if !include_archived && summary.archived {
                            continue;
                        }
                        if summary.title.to_lowercase().contains(&needle) {
                            out.push(SearchHit {
                                thread_id: summary.id.clone(),
                                thread_title: summary.title.clone(),
                                item_id: format!("title:{}", summary.id),
                                snippet: summary.title.clone(),
                                ts_ms: summary.updated_at_ms,
                            });
                        }
                        if let Some(detail) = guard.thread_details.get(&summary.id) {
                            for item in &detail.timeline {
                                let hay = item.searchable_text();
                                if hay.to_lowercase().contains(&needle) {
                                    out.push(SearchHit {
                                        thread_id: summary.id.clone(),
                                        thread_title: summary.title.clone(),
                                        item_id: item.id().to_owned(),
                                        snippet: hay.chars().take(160).collect(),
                                        ts_ms: summary.updated_at_ms,
                                    });
                                }
                            }
                        }
                    }
                    out
                };
                Ok(ActionOutcome::SearchResults(hits))
            }

            ClientAction::ConnectLiveRelay { relay_url } => {
                self.connect_live_relay_internal(relay_url)?;
                Ok(ActionOutcome::RelayConnecting)
            }

            ClientAction::ConnectLocalRelay { socket_path } => {
                self.connect_local_relay_internal(socket_path).await?;
                Ok(ActionOutcome::RelayConnecting)
            }

            ClientAction::RefreshWakeJobs { machine_id } => {
                let jobs = self.refresh_wake_jobs_live(machine_id).await?;
                Ok(ActionOutcome::WakeJobs(jobs))
            }

            ClientAction::ScheduleWake(input) => {
                let job = self.schedule_wake_live(input).await?;
                Ok(ActionOutcome::WakeJob(job))
            }

            ClientAction::PauseWake { job_id } => {
                let job = self.mutate_wake_live(&job_id, "wake_pause").await?;
                Ok(ActionOutcome::WakeJob(job))
            }

            ClientAction::ResumeWake { job_id } => {
                let job = self.mutate_wake_live(&job_id, "wake_resume").await?;
                Ok(ActionOutcome::WakeJob(job))
            }

            ClientAction::CancelWake { job_id } => {
                let job = self.mutate_wake_live(&job_id, "wake_cancel").await?;
                Ok(ActionOutcome::WakeJob(job))
            }

            ClientAction::DeleteWake { job_id } => {
                let deleted = self.delete_wake_live(&job_id).await?;
                Ok(ActionOutcome::WakeDeleted { job_id, deleted })
            }

            ClientAction::RefreshUsage { machine_id } => {
                self.refresh_usage_or_runtimes_live(machine_id, "quota_refresh")
                    .await?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::RefreshRuntimes { machine_id } => {
                self.refresh_usage_or_runtimes_live(Some(machine_id), "runtime_refresh")
                    .await?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::UnlockEarlierSignIn => self.unlock_earlier_sign_in().await,

            ClientAction::StartLocalUse | ClientAction::LeaveAccountForLocalUse => {
                let leave = matches!(action, ClientAction::LeaveAccountForLocalUse);
                self.start_local_use(leave).await?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::FinishAgentSetup => {
                self.finish_agent_setup()?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::ForgetPendingAccount => {
                self.forget_pending_account().await?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::SendEmailOtp { service_url, email } => {
                let (http_origin, _) = normalize_service_endpoints(&service_url)?;
                let client = AccountHttpClient::new(&http_origin)?;
                client.send_email_otp(email.trim()).await?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::SignInEmailOtp {
                account_url,
                email,
                otp,
            } => {
                let (http_origin, ws_url) = normalize_service_endpoints(&account_url)?;
                let client = AccountHttpClient::new(&http_origin)?;
                let session = client.verify_email_otp(email.trim(), otp.trim()).await?;
                self.complete_account_sign_in(&client, session, http_origin, ws_url)
                    .await
                    .map_err(|err| EngineError::SignInUnfinished(Box::new(err)))
            }

            ClientAction::FetchAuthProviders { service_url } => {
                Ok(self.fetch_auth_providers(&service_url).await)
            }

            ClientAction::StartOAuthSignIn {
                service_url,
                provider,
            } => self.start_oauth_sign_in(&service_url, &provider).await,

            ClientAction::PollOAuthSignIn => self.poll_oauth_sign_in().await,

            ClientAction::CloudMachines { operation, agent } => self.cloud_machines(&operation, agent.as_deref()).await,
            ClientAction::LoginMethods { operation, body } => self.login_methods(&operation, body).await,

            ClientAction::ReopenOAuthSignIn => {
                let start_url = {
                    let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let now_ms = Utc::now().timestamp_millis().max(0) as u64;
                    match guard.pending_oauth.as_ref() {
                        None => return Err(oauth_no_pending_error()),
                        Some(pending)
                            if !pending.poll_in_flight && now_ms >= pending.expires_at_ms =>
                        {
                            guard.pending_oauth = None;
                            return Err(oauth_expired_error());
                        }
                        Some(pending) => pending.start_url.clone(),
                    }
                };
                self.open_oauth_browser(&start_url)?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::CancelOAuthSignIn => {
                self.clear_pending_oauth(None);
                Ok(ActionOutcome::Ok)
            }

            ClientAction::RecoverAccountWithCode {
                service_url,
                account_id,
                recovery_code,
                email,
            } => {
                let (http_origin, ws_url) = normalize_service_endpoints(&service_url)?;
                let now_ms = Utc::now().timestamp_millis().max(0) as u64;
                let fresh_device = create_device(DeviceRole::Client);
                let trimmed_account = account_id.trim();
                self.agree_to_switch(Some(trimmed_account), email.as_deref().unwrap_or_default()).await?;
                let prior_self = load_self_devices(
                    self.inner.credentials.as_ref(),
                    &ws_url,
                    trimmed_account,
                );
                add_self_device(
                    self.inner.credentials.as_ref(),
                    &ws_url,
                    trimmed_account,
                    &fresh_device.device,
                );
                let entries = recover_joined_device_ws(
                    &ws_url,
                    trimmed_account,
                    recovery_code.as_str().trim(),
                    &fresh_device,
                    &prior_self,
                    now_ms,
                )
                .await?;
                save_recovery_sync(
                    self.inner.credentials.as_ref(),
                    trimmed_account,
                    recovery_code.as_str().trim(),
                )?;
                let active_device_id = fresh_device.device.clone();
                let resolved_email = email
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "signed-in@bosun.sh".into());
                let old_session = {
                    let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(mut old_join) = guard.active_pairing_join.take() {
                        if let Some(cancel) = old_join.cancel_tx.take() {
                            let _ = cancel.send(());
                        }
                        old_join.handle.abort();
                    }
                    guard.pending_account_session.take()
                };
                if let Some(old) = old_session
                    && let Ok(old_client) = AccountHttpClient::new(&old.http_origin)
                {
                    let _ = old_client.sign_out(&old.session_cookie).await;
                }
                self.finalize_live_sign_in(
                    trimmed_account,
                    &resolved_email,
                    &http_origin,
                    &ws_url,
                    fresh_device,
                    &entries,
                )?;
                set_self_devices(
                    self.inner.credentials.as_ref(),
                    &ws_url,
                    trimmed_account,
                    &[active_device_id],
                );
                Ok(ActionOutcome::SignedIn {
                    account_id: trimmed_account.to_owned(),
                    email: resolved_email,
                })
            }

            ClientAction::StartDevicePairing {
                service_url,
                account_id,
                email,
            } => {
                let (req_http_origin, req_ws_url) = normalize_service_endpoints(&service_url)?;
                let trimmed_account = account_id.trim().to_owned();
                let (http_origin, ws_url, session_cookie, resolved_email) = {
                    let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(mut old_join) = guard.active_pairing_join.take() {
                        if let Some(cancel) = old_join.cancel_tx.take() {
                            let _ = cancel.send(());
                        }
                        old_join.handle.abort();
                    }
                    let Some(pending) = guard.pending_account_session.as_ref() else {
                        return Err(EngineError::InvalidInput(
                            "登录已过期，请重新登录。".into(),
                        ));
                    };
                    if pending.account_id != trimmed_account
                        || pending.http_origin != req_http_origin
                        || pending.ws_url != req_ws_url
                    {
                        return Err(EngineError::InvalidInput(
                            "账号或服务器地址已变更，请重新登录。".into(),
                        ));
                    }
                    let mail = email
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| pending.email.clone());
                    (
                        pending.http_origin.clone(),
                        pending.ws_url.clone(),
                        pending.session_cookie.clone(),
                        mail,
                    )
                };

                // The same keys at every attempt, so this computer is one device of the account.
                let fresh_device = self.device_for_account(&ws_url, &trimmed_account);
                save_account_device(
                    self.inner.credentials.as_ref(),
                    &ws_url,
                    &trimmed_account,
                    &fresh_device,
                )?;
                let device_name = crate::device_name::computer_name();
                let platform = crate::device_name::platform_label().to_owned();

                let (sas_tx, sas_rx) = oneshot::channel();
                let (cancel_tx, mut cancel_rx) = oneshot::channel();
                let engine = self.clone();
                let bg_http_origin = http_origin.clone();
                let bg_ws_url = ws_url.clone();
                let bg_account = trimmed_account.clone();
                let bg_email = resolved_email.clone();
                let bg_cookie = session_cookie.clone();
                let bg_device = fresh_device.clone();

                let handle = tokio::spawn(async move {
                    let session = match open_pair_joiner_ws(
                        &bg_http_origin,
                        &bg_ws_url,
                        bg_cookie.as_str(),
                        &bg_account,
                        &bg_device,
                        &device_name,
                        &platform,
                        &mut cancel_rx,
                    )
                    .await
                    {
                        Ok(session) => session,
                        Err(err) => {
                            let _ = sas_tx.send(Err(err));
                            return;
                        }
                    };
                    let _ = sas_tx.send(Ok(session.prompt.clone()));
                    let res = finish_pair_joiner_ws(
                        session,
                        &bg_ws_url,
                        &bg_account,
                        &bg_device,
                        &device_name,
                        &platform,
                        cancel_rx,
                    )
                    .await;
                    match res {
                        Ok(verified_entries) => {
                            let active_dev_id = bg_device.device.clone();
                            let pending_cookie = {
                                let mut guard =
                                    engine.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                                guard.active_pairing_join = None;
                                guard.pending_account_session.take()
                            };
                            if let Some(old) = pending_cookie
                                && let Ok(c) = AccountHttpClient::new(&old.http_origin)
                            {
                                let _ = c.sign_out(&old.session_cookie).await;
                            }
                            if engine.finalize_live_sign_in(
                                &bg_account,
                                &bg_email,
                                &bg_http_origin,
                                &bg_ws_url,
                                bg_device,
                                &verified_entries,
                            )
                            .is_err()
                            {
                                engine.sign_in_not_saved();
                                return;
                            }
                            engine.replace_own_devices(&bg_ws_url, &bg_account, &active_dev_id).await;
                        }
                        Err(err) => {
                            engine.handover_failed(&bg_ws_url, &bg_account, &bg_device, &err);
                        }
                    }
                });

                {
                    let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    guard.active_pairing_join = Some(ActivePairingJoin {
                        cancel_tx: Some(cancel_tx),
                        handle,
                    });
                }

                let answer = sas_rx.await;
                self.set_joining(answer.as_ref().ok().and_then(|a| a.as_ref().ok()).map(|prompt| prompt.sas.clone()));
                match answer {
                    Ok(Ok(prompt)) => Ok(ActionOutcome::PairingStarted {
                        pairing_id: prompt.pairing_id,
                        sas: prompt.sas,
                        expires_at_ms: prompt.expires_at_ms,
                        auto_completing: prompt.auto_completing,
                    }),
                    Ok(Err(err)) => {
                        tracing::warn!(%err, "no device of the account answered this sign-in");
                        let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                        guard.active_pairing_join = None;
                        Err(match err {
                            JoinRequestError::Account(err) => EngineError::AccountHttp(err),
                            JoinRequestError::Relay(err) => EngineError::Relay(err),
                        })
                    }
                    Err(_) => {
                        let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                        guard.active_pairing_join = None;
                        Err(EngineError::InvalidInput(
                            "账号里的电脑没有回应，会自动再试。".into(),
                        ))
                    }
                }
            }

            ClientAction::CancelDevicePairing => {
                let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(mut active) = guard.active_pairing_join.take() {
                    if let Some(cancel) = active.cancel_tx.take() {
                        let _ = cancel.send(());
                    }
                    active.handle.abort();
                }
                drop(guard);
                self.set_joining(None);
                Ok(ActionOutcome::Ok)
            }

            ClientAction::CheckDeviceSponsors => {
                let (http_origin, account_id, session_cookie) = {
                    let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(pending) = guard.pending_account_session.as_ref() else {
                        return Err(EngineError::InvalidInput(
                            "登录会话已过期，请重新登录。".into(),
                        ));
                    };
                    (
                        pending.http_origin.clone(),
                        pending.account_id.clone(),
                        pending.session_cookie.clone(),
                    )
                };
                let profile = AccountHttpClient::new(&http_origin)?
                    .get_account(&session_cookie)
                    .await
                    .inspect_err(|err| {
                        if matches!(err, AccountHttpError::HttpStatus { status: 401, .. }) {
                            self.expire_pending_account();
                        }
                    })?
                    .filter(|profile| profile.account_id == account_id)
                    .ok_or_else(|| {
                        EngineError::InvalidInput("登录会话已变更，请重新登录。".into())
                    })?;
                Ok(ActionOutcome::DeviceSponsors {
                    online: profile.sponsor_online,
                    reachable: profile.sponsor_reachable,
                    pair_v1: profile.pair_v1,
                })
            }

            ClientAction::SwitchLocalMachineAccount => self.switch_local_machine_account().await,


            ClientAction::CreateMachineInvite => self.create_machine_invite().await,

            ClientAction::PollMachineInvite { id, seen } => {
                self.poll_machine_invite(&id, seen.as_deref()).await
            }

            ClientAction::AnswerMachineInvite {
                id,
                machine,
                accept,
            } => self.answer_machine_invite(&id, machine.as_deref(), accept),

            ClientAction::CancelMachineInvite { id } => {
                self.cancel_machine_invite(&id);
                Ok(ActionOutcome::Ok)
            }

            ClientAction::SignOut => {
                self.sign_out_here().await?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::AnswerAccountSwitch { accept } => {
                self.answer_switch(accept);
                Ok(ActionOutcome::Ok)
            }
            ClientAction::SetUsageLimitChoice { on_limit, subtasks } => {
                self.set_usage_limit_choice(on_limit.as_deref(), subtasks).await?;
                Ok(ActionOutcome::Ok)
            }
            ClientAction::SetWebsiteChoice { auto, key } => {
                self.set_website_choice(auto, key).await?;
                Ok(ActionOutcome::Ok)
            }
            ClientAction::ReplaceMachines(changes) => {
                self.replace_machines(changes).await?;
                Ok(ActionOutcome::Ok)
            }
            ClientAction::TestStorage { draft, rotate_only } => Ok(self.test_storage(draft, rotate_only).await),
            ClientAction::SaveStorage { draft, rotate_only } => {
                self.save_storage(draft, rotate_only).await?;
                Ok(ActionOutcome::Ok)
            }
            ClientAction::SwitchStorage { enabled } => {
                self.switch_storage(enabled).await?;
                Ok(ActionOutcome::Ok)
            }
            ClientAction::DeleteStorage => {
                self.delete_storage().await?;
                Ok(ActionOutcome::Ok)
            }
            ClientAction::ResumeLimit(resume) => {
                let mut payload = serde_json::to_value(&resume).map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                payload["op"] = json!("limit_resume");
                payload["origin"] = json!("user");
                if let Some(fields) = payload.as_object_mut() {
                    fields.remove("machineId");
                }
                let (_, result) = self.send_live_command_within(&resume.machine_id, &payload, false, MOVE_TIMEOUT).await?;
                Ok(ActionOutcome::LimitResumed { goes_on: result["disposition"] == "dispatched" || result["run"].is_string() })
            }
            ClientAction::ForkThread(fork) => {
                let thread_id = self.fork_thread(&fork).await?;
                Ok(ActionOutcome::ThreadCreated { thread_id })
            }
            ClientAction::SettleFork(settlement) => {
                let mut payload = serde_json::to_value(&settlement).map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                payload["op"] = json!("thread_fork_seed_settle");
                let machine = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = d.thread_details.get(&settlement.thread);
                    detail.ok_or_else(|| EngineError::ThreadNotFound(settlement.thread.clone()))?.summary.machine_id.clone()
                };
                self.send_live_command_and_await_ack(&machine, &payload).await?;
                Ok(ActionOutcome::Ok)
            }
            ClientAction::MoveSubtask(command) => {
                let machine = {
                    let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    let detail = d.thread_details.get(command.thread());
                    detail.ok_or_else(|| EngineError::ThreadNotFound(command.thread().to_owned()))?.summary.machine_id.clone()
                };
                let payload = serde_json::to_value(&command).map_err(|e| EngineError::InvalidInput(e.to_string()))?;
                let preview = matches!(command, SubtaskMove::TaskHandoffPreview { .. });
                let (_, result) = self.send_live_command_and_await_ack_opts(&machine, &payload, !preview).await?;
                Ok(ActionOutcome::SubtaskMoved { handoff: result["handoff"].clone() })
            }
            ClientAction::DeleteAccountCopies => {
                self.delete_account_copies()?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::StartLocalDaemon => {
                editor::start_local_daemon_service()?;
                let running = editor::probe_local_daemon().is_some();
                self.mutate(|d| {
                    d.state.settings.local_daemon_running = running;
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::ReconcileLocalMachine => {
                Ok(ActionOutcome::LocalMachineReconciled(self.connect_local_machine().await?))
            }

            ClientAction::UpdateLocalMachine => {
                self.update_local_machine().await?;
                Ok(ActionOutcome::Ok)
            }

            ClientAction::DeclineLocalMachine => {
                self.set_local_machine_allowed(false);
                self.mutate(|d| {
                    d.state.settings.local_machine_offer = Some(LocalMachineOffer::Available);
                    Ok(ActionOutcome::Ok)
                })
            }

            ClientAction::SwitchToDemo => self.mutate(|d| {
                for (_, h) in d.active_stream_tasks.drain() {
                    h.abort();
                }
                if let Some(old) = d.relay_handle.take() {
                    old.close();
                }
                let world = build_demo_world();
                d.mode = EngineMode::Demo;
                d.machine_invite = None;
                d.local_direct_account_id = None;
                d.local_direct_daemon_device = None;
                d.local_machine_device_id = None;
                d.local_machine_reconciled_key = None;
                d.local_machine_reconcile_in_flight = false;
                d.state.settings.local_machine_offer = None;
                d.active_run_items.clear();
                d.wake_jobs_by_machine.clear();
                d.wake_owner_machine.clear();
                d.wake_mutation_gen.clear();
                d.state = world.state;
                d.thread_details.replace(world.thread_details);
                d.artifact_blobs = world.artifact_blobs;
                clear_live_artifacts(d);
                Ok(ActionOutcome::Ok)
            })
            .inspect(|_| self.stop_retired_artifact_sessions()),

            ClientAction::DismissToast { toast_id } => self.mutate(|d| {
                d.state.toasts.retain(|t| t.id != toast_id);
                Ok(ActionOutcome::Ok)
            }),
        }
    }

    // ---- Ergonomic typed async helper methods for GPUI callers ----

    fn connect_live_relay_internal(&self, relay_url: String) -> Result<(), EngineError> {
        let (account_id, identity, dev_token) = self.mutate(|d| {
            d.mode = EngineMode::Live;
            d.local_direct_account_id = None;
            d.local_direct_daemon_device = None;
            // A reconnect keeps the invite. It has its own socket, but only on the relay it names.
            if d.state.settings.relay_url != relay_url {
                d.machine_invite = None;
            }
            d.state.settings.relay_url = relay_url.clone();
            d.state.connection_state = ConnectionState::Connecting;
            if let Some(old) = d.relay_handle.take() {
                old.close();
            }
            let account_id = match &d.state.auth_state {
                AuthState::SignedIn { account_id, .. } => account_id.clone(),
                _ => "acc_local_0000000000000000000000".into(),
            };
            let account_changed = d
                .device_list
                .as_ref()
                .is_none_or(|l| l.account() != account_id);
            if account_changed {
                d.device_list = DeviceList::new(&account_id).ok();
                d.keyring = Some(Keyring::new(&account_id));
                d.local_device_revoked = false;
                d.state.account_refusal = None;
                d.devs_synced = false;
                d.last_devs_after = None;
                d.grant_cursor = 0;
                d.ended = Default::default();
                d.snapshots = Default::default();
                d.state.removed_machine_ids.clear();
                d.state.deleted_thread_ids.clear();
                d.last_grants_after = None;
                d.last_discs_after = None;
                d.verified_grant_envelopes.clear();
                d.verified_disc_envelopes.clear();
                d.pending_dev_entries.clear();
                d.pending_grants.clear();
                d.pending_discoveries.clear();
                d.pending_records.clear();
                d.thread_record_heads.clear();
                d.thread_latest_incoming_pos.clear();
                d.thread_streams.clear();
                d.active_run_items.clear();
                d.thread_meta_states.clear();
                d.thread_meta_cursors.clear();
                d.thread_meta_subs.clear();
                d.seen_meta_digests.clear();
                d.deferred_meta.clear();
                d.record_titles.clear();
                d.pending_outbound_meta.clear();
                d.latest_discovery_seq.clear();
                d.wake_jobs_by_machine.clear();
                d.wake_owner_machine.clear();
                d.wake_mutation_gen.clear();
                d.state.wake_jobs.clear();
            }
            d.subscribed_threads.clear();
            d.caught_up_threads.clear();
            d.thread_meta_subs.clear();
            Ok((account_id, d.identity.clone(), d.dev_token.clone()))
        })?;

        let cfg = RelayClientConfig {
            relay_url,
            account_id,
            identity,
            mode: RelayAuthMode::Device,
            dev_token,
            backoff: BackoffSchedule::default(),
            handshake_timeout: Duration::from_secs(10),
        };
        #[cfg(unix)]
        let socket = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let signed_in = matches!(d.state.auth_state, AuthState::SignedIn { .. });
            editor::resolve_local_socket_dir(d.local_socket_dir.as_deref())
                .filter(|_| signed_in)
                .map(|dir| dir.join("local-relay.sock"))
        };
        #[cfg(not(unix))]
        let socket: Option<PathBuf> = None;
        let (handle, mut events) = match socket {
            #[cfg(unix)]
            Some(socket) => spawn_account_link(cfg, socket)?,
            _ => RelayClient::spawn(cfg)?,
        };
        {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.relay_handle = Some(handle.clone());
        }

        let engine = self.clone();
        tokio::spawn(async move {
            while let Some(ev) = events.recv().await {
                engine.handle_relay_event(&handle, ev);
            }
        });
        Ok(())
    }

    #[cfg(unix)]
    async fn connect_local_relay_internal(
        &self,
        socket_path: Option<PathBuf>,
    ) -> Result<(), EngineError> {
        {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(guard.state.auth_state, AuthState::SignedIn { .. }) {
                return Err(EngineError::InvalidInput(
                    "已登录云端账号时请使用中继连接，避免覆盖账号上下文。".into(),
                ));
            }
        }
        let prep = prepare_local_direct_relay(
            socket_path.as_deref(),
            self.inner.credentials.as_ref(),
            Duration::from_secs(10),
        )
        .await?;

        self.mutate(|d| {
            for (_, h) in d.active_stream_tasks.drain() {
                h.abort();
            }
            if let Some(old) = d.relay_handle.take() {
                old.close();
            }
            d.mode = EngineMode::Live;
            d.identity = prep.identity.clone();
            d.hlc_clock = HlcClock::new(prep.identity.device.clone());
            d.local_direct_account_id = Some(prep.account_id.clone());
            d.local_direct_daemon_device = Some(prep.daemon_device.clone());
            d.device_list = DeviceList::new(&prep.account_id).ok();
            d.keyring = Some(Keyring::new(&prep.account_id));
            d.local_device_revoked = false;
            d.state.account_refusal = None;
            d.devs_synced = false;
            d.last_devs_after = None;
            d.grant_cursor = 0;
            d.ended = Default::default();
            d.snapshots = Default::default();
            d.device_profiles = Default::default();
            d.account_choices = Default::default();
            d.machine_replacements = Default::default();
            d.state.settings.machine_replacements = Default::default();
            d.state.settings.usage_limit = None;
            d.state.settings.website = None;
            d.storage_log = Default::default();
            d.state.settings.storage = None;
            d.state.removed_machine_ids.clear();
            d.state.deleted_thread_ids.clear();
            d.last_grants_after = None;
            d.last_discs_after = None;
            d.verified_grant_envelopes.clear();
            d.verified_disc_envelopes.clear();
            d.pending_dev_entries.clear();
            d.pending_grants.clear();
            d.pending_discoveries.clear();
            d.pending_records.clear();
            d.subscribed_threads.clear();
            d.caught_up_threads.clear();
            d.thread_record_heads.clear();
            d.thread_latest_incoming_pos.clear();
            d.thread_streams.clear();
            d.thread_meta_states.clear();
            d.thread_meta_cursors.clear();
            d.thread_meta_subs.clear();
            d.seen_meta_digests.clear();
            d.deferred_meta.clear();
            d.record_titles.clear();
            d.pending_outbound_meta.clear();
            d.online_devices.clear();
            d.latest_discovery_seq.clear();
            d.machine_permission_caps.clear();
            d.machine_runtime_caps.clear();
            d.machine_sign_pks.clear();
            d.machine_box_pks.clear();
            d.verified_thread_headers.clear();
            d.wake_jobs_by_machine.clear();
            d.wake_owner_machine.clear();
            d.wake_mutation_gen.clear();
            d.state.auth_state = AuthState::LocalOnly;
            d.state.onboarding_completed = true;
            d.state.settings.local_daemon_running = true;
            d.state.connection_state = ConnectionState::Connecting;
            d.state.wake_jobs.clear();
            Ok(())
        })?;

        let (handle, mut events) = spawn_local_unix_relay(
            prep.socket_path,
            prep.account_id,
            prep.identity,
            BackoffSchedule::default(),
            Duration::from_secs(10),
        )?;
        {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.relay_handle = Some(handle.clone());
        }

        let engine = self.clone();
        tokio::spawn(async move {
            while let Some(ev) = events.recv().await {
                engine.handle_relay_event(&handle, ev);
            }
        });
        Ok(())
    }

    #[cfg(not(unix))]
    async fn connect_local_relay_internal(
        &self,
        _socket_path: Option<PathBuf>,
    ) -> Result<(), EngineError> {
        Err(EngineError::InvalidInput(
            "本地直连通道仅支持 Unix 域套接字平台。".into(),
        ))
    }

    fn sync_wake_jobs_state(d: &mut EngineData) {
        let mut all: Vec<WakeJobView> = Vec::new();
        d.wake_owner_machine.clear();
        for (machine_id, jobs) in &d.wake_jobs_by_machine {
            for job in jobs {
                d.wake_owner_machine
                    .insert(job.id.clone(), machine_id.clone());
                all.push(job.clone());
            }
        }
        all.sort_by(|a, b| {
            b.updated_at_ms
                .cmp(&a.updated_at_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        d.state.wake_jobs = all;
    }

    fn require_live_wake_mode(&self) -> Result<(), EngineError> {
        let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        if guard.mode == EngineMode::Demo {
            return Err(EngineError::InvalidInput(
                "演示模式不执行真实定时唤醒调度，请连接本地守护进程或在线中继。".into(),
            ));
        }
        if guard.local_device_revoked {
            return Err(EngineError::DeviceRevoked(guard.identity.device.clone()));
        }
        if guard.state.connection_state != ConnectionState::Connected {
            return Err(EngineError::Relay(RelayError::Closed));
        }
        Ok(())
    }

    fn resolve_target_machines(&self, machine_id: Option<&str>) -> Result<Vec<String>, EngineError> {
        let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mid) = machine_id {
            let trimmed = mid.trim();
            if trimmed.is_empty() {
                return Err(EngineError::InvalidInput("machineId is required".into()));
            }
            let active = match guard.device_list.as_ref().filter(|l| l.head().is_some()) {
                Some(list) => list
                    .require_active(trimmed, Some(DeviceRole::Machine))
                    .is_ok(),
                None => guard.machine_box_pks.contains_key(trimmed),
            };
            if !active {
                return Err(EngineError::MachineNotFound(trimmed.to_owned()));
            }
            return Ok(vec![trimmed.to_owned()]);
        }
        let mut targets: Vec<String> = guard
            .state
            .machines
            .iter()
            .filter(|m| m.online)
            .map(|m| m.id.clone())
            .collect();
        if targets.is_empty()
            && let Some(ref local_dev) = guard.local_direct_daemon_device
            && guard.online_devices.contains(local_dev)
        {
            targets.push(local_dev.clone());
        }
        Ok(targets)
    }

    async fn refresh_wake_jobs_live(
        &self,
        machine_id: Option<String>,
    ) -> Result<Vec<WakeJobView>, EngineError> {
        self.require_live_wake_mode()?;
        let targets = self.resolve_target_machines(machine_id.as_deref())?;
        if targets.is_empty() {
            if let Some(mid) = machine_id {
                return Err(EngineError::MachineNotFound(mid));
            }
            return Ok(self.state().wake_jobs);
        }

        let mut first_err: Option<EngineError> = None;
        let mut refreshed_any = false;
        for target_machine in targets {
            let start_gen = {
                let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                *guard.wake_mutation_gen.get(&target_machine).unwrap_or(&0)
            };
            let res = self
                .send_live_command_and_await_ack_opts(
                    &target_machine,
                    &json!({ "op": "wake_list" }),
                    false,
                )
                .await;
            match res {
                Ok((_, body)) => {
                    let Some(arr) = body.get("jobs").and_then(Value::as_array) else {
                        if first_err.is_none() {
                            first_err = Some(EngineError::CommandRejected(
                                "daemon wake_list response missing jobs array".into(),
                            ));
                        }
                        continue;
                    };
                    let mut parsed: Vec<WakeJobView> = Vec::with_capacity(arr.len());
                    let mut parse_failed = false;
                    for raw_job in arr {
                        match serde_json::from_value::<WakeJobView>(raw_job.clone()) {
                            Ok(mut job) => {
                                if job.machine_id.trim().is_empty() {
                                    job.machine_id = target_machine.clone();
                                }
                                parsed.push(job);
                            }
                            Err(err) => {
                                parse_failed = true;
                                if first_err.is_none() {
                                    first_err = Some(EngineError::CommandRejected(format!(
                                        "invalid wake_list job entry: {err}"
                                    )));
                                }
                                break;
                            }
                        }
                    }
                    if parse_failed {
                        continue;
                    }
                    refreshed_any = true;
                    let _ = self.mutate(|d| {
                        let current_gen =
                            *d.wake_mutation_gen.get(&target_machine).unwrap_or(&0);
                        if current_gen != start_gen {
                            return Ok(());
                        }
                        d.wake_jobs_by_machine.insert(target_machine.clone(), parsed);
                        Self::sync_wake_jobs_state(d);
                        Ok(())
                    });
                }
                Err(err) => {
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
            }
        }

        if !refreshed_any
            && let Some(err) = first_err
        {
            return Err(err);
        }
        Ok(self.state().wake_jobs)
    }

    async fn schedule_wake_live(
        &self,
        input: ScheduleWakeInput,
    ) -> Result<WakeJobView, EngineError> {
        self.require_live_wake_mode()?;
        let thread_id = input.thread_id.trim();
        let machine_id = input.machine_id.trim();
        let title = input.title.trim();
        let kind = input.kind.trim();
        if thread_id.is_empty() || machine_id.is_empty() || title.is_empty() {
            return Err(EngineError::InvalidInput(
                "threadId, machineId, and title are required".into(),
            ));
        }
        if !matches!(kind, "at" | "delay" | "next_check" | "cron" | "ci_wait") {
            return Err(EngineError::InvalidInput(format!(
                "unsupported wake kind: {kind}"
            )));
        }
        let action = input.action.as_deref().unwrap_or("notify_only");
        if !matches!(action, "notify_only" | "continue_thread") {
            return Err(EngineError::InvalidInput(format!(
                "unsupported wake action: {action}"
            )));
        }
        let continuation_prompt = input
            .continuation_prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if action == "continue_thread" && continuation_prompt.is_none() {
            return Err(EngineError::InvalidInput(
                "continuationPrompt is required for continue_thread wake jobs".into(),
            ));
        }
        let timezone = if input.timezone.trim().is_empty() {
            "UTC".to_owned()
        } else {
            input.timezone.trim().to_owned()
        };
        let mut payload = json!({
            "op": "wake_schedule",
            "thread": thread_id,
            "machineId": machine_id,
            "title": title,
            "kind": kind,
            "action": action,
            "timezone": timezone,
            "misfirePolicy": input.misfire_policy.as_deref().unwrap_or("coalesce_once"),
        });
        let map = payload.as_object_mut().unwrap();
        if let Some(prompt) = continuation_prompt {
            map.insert("continuationPrompt".into(), json!(prompt));
        }
        if let Some(v) = input.run_at_ms {
            map.insert("runAtMs".into(), json!(v));
        }
        if let Some(v) = input.delay_ms {
            map.insert("delayMs".into(), json!(v));
        }
        if let Some(v) = input.interval_ms {
            map.insert("intervalMs".into(), json!(v));
        }
        if let Some(ref expr) = input.cron_expr
            && !expr.trim().is_empty()
        {
            map.insert("cronExpr".into(), json!(expr.trim()));
        }
        if let Some(v) = input.max_retries {
            map.insert("maxRetries".into(), json!(v));
        }
        if let Some(v) = input.min_interval_ms {
            map.insert("minIntervalMs".into(), json!(v));
        }
        if let Some(ref key) = input.idempotency_key
            && !key.trim().is_empty()
        {
            map.insert("idempotencyKey".into(), json!(key.trim()));
        }
        if let Some(mode) = input.permission_mode {
            map.insert(
                "permissionMode".into(),
                json!(permission_mode_wire_str(mode)),
            );
        }
        if let Some(ref pid) = input.project_id
            && !pid.trim().is_empty()
        {
            map.insert("projectId".into(), json!(pid.trim()));
        }

        let (_, body) = self
            .send_live_command_and_await_ack_opts(machine_id, &payload, true)
            .await?;
        let raw_job = body.get("job").cloned().ok_or_else(|| {
            EngineError::CommandRejected("daemon wake_schedule ACK missing authoritative job".into())
        })?;
        let mut job: WakeJobView = serde_json::from_value(raw_job).map_err(|e| {
            EngineError::CommandRejected(format!("invalid wake_schedule job ACK: {e}"))
        })?;
        if job.id.trim().is_empty() {
            return Err(EngineError::CommandRejected(
                "daemon wake_schedule ACK returned empty job id".into(),
            ));
        }
        if job.machine_id.trim().is_empty() {
            job.machine_id = machine_id.to_owned();
        }
        let owner_machine = job.machine_id.clone();
        self.mutate(|d| {
            let mut_gen = d.wake_mutation_gen.entry(owner_machine.clone()).or_insert(0);
            *mut_gen = mut_gen.saturating_add(1);
            let list = d.wake_jobs_by_machine.entry(owner_machine).or_default();
            if let Some(existing) = list.iter_mut().find(|j| j.id == job.id) {
                *existing = job.clone();
            } else {
                list.push(job.clone());
            }
            Self::sync_wake_jobs_state(d);
            Ok(())
        })?;
        Ok(job)
    }

    async fn mutate_wake_live(
        &self,
        job_id: &str,
        op: &str,
    ) -> Result<WakeJobView, EngineError> {
        self.require_live_wake_mode()?;
        let machine_id = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .wake_owner_machine
                .get(job_id)
                .cloned()
                .ok_or_else(|| EngineError::RequestNotFound(job_id.to_owned()))?
        };
        let (_, body) = self
            .send_live_command_and_await_ack_opts(
                &machine_id,
                &json!({ "op": op, "jobId": job_id }),
                true,
            )
            .await?;
        let raw_job = body.get("job").cloned().ok_or_else(|| {
            EngineError::CommandRejected(format!("daemon {op} ACK missing authoritative job"))
        })?;
        let mut job: WakeJobView = serde_json::from_value(raw_job).map_err(|e| {
            EngineError::CommandRejected(format!("invalid {op} job ACK: {e}"))
        })?;
        if job.id != job_id {
            return Err(EngineError::CommandRejected(format!(
                "daemon {op} ACK job id mismatch"
            )));
        }
        if job.machine_id.trim().is_empty() {
            job.machine_id = machine_id.clone();
        }
        self.mutate(|d| {
            let mut_gen = d.wake_mutation_gen.entry(machine_id.clone()).or_insert(0);
            *mut_gen = mut_gen.saturating_add(1);
            let list = d.wake_jobs_by_machine.entry(machine_id).or_default();
            if let Some(existing) = list.iter_mut().find(|j| j.id == job.id) {
                *existing = job.clone();
            } else {
                list.push(job.clone());
            }
            Self::sync_wake_jobs_state(d);
            Ok(())
        })?;
        Ok(job)
    }

    async fn delete_wake_live(&self, job_id: &str) -> Result<bool, EngineError> {
        self.require_live_wake_mode()?;
        let machine_id = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .wake_owner_machine
                .get(job_id)
                .cloned()
                .ok_or_else(|| EngineError::RequestNotFound(job_id.to_owned()))?
        };
        let (_, body) = self
            .send_live_command_and_await_ack_opts(
                &machine_id,
                &json!({ "op": "wake_delete", "jobId": job_id }),
                true,
            )
            .await?;
        if body.get("deleted").and_then(Value::as_bool) != Some(true) {
            return Err(EngineError::CommandRejected(
                "daemon did not confirm wake_delete".into(),
            ));
        }
        self.mutate(|d| {
            let mut_gen = d.wake_mutation_gen.entry(machine_id.clone()).or_insert(0);
            *mut_gen = mut_gen.saturating_add(1);
            if let Some(list) = d.wake_jobs_by_machine.get_mut(&machine_id) {
                list.retain(|j| j.id != job_id);
            }
            Self::sync_wake_jobs_state(d);
            Ok(())
        })?;
        Ok(true)
    }

    async fn refresh_usage_or_runtimes_live(
        &self,
        machine_id: Option<String>,
        op: &str,
    ) -> Result<(), EngineError> {
        {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if guard.mode == EngineMode::Demo {
                return Ok(());
            }
            if guard.local_device_revoked {
                return Err(EngineError::DeviceRevoked(guard.identity.device.clone()));
            }
            if guard.state.connection_state != ConnectionState::Connected {
                return Err(EngineError::Relay(RelayError::Closed));
            }
        }
        let targets = self.resolve_target_machines(machine_id.as_deref())?;
        if targets.is_empty() {
            if let Some(mid) = machine_id {
                return Err(EngineError::MachineNotFound(mid));
            }
            return Ok(());
        }
        let mut first_err: Option<EngineError> = None;
        let mut succeeded = false;
        for target in targets {
            match self
                .send_live_command_and_await_ack_opts(&target, &json!({ "op": op }), false)
                .await
            {
                Ok(_) => succeeded = true,
                Err(err) => {
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
            }
        }
        if !succeeded
            && let Some(err) = first_err
        {
            return Err(err);
        }
        Ok(())
    }

    fn finalize_live_sign_in(
        &self,
        account_id: &str,
        email: &str,
        account_url: &str,
        relay_url: &str,
        device: DeviceIdentity,
        verified_entries: &[Value],
    ) -> Result<(), EngineError> {
        // Bind SQLCipher store BEFORE writing active device keys so an AccountMismatch never
        // overwrites Keychain credentials for another account.
        {
            let mut store_guard = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(store) = store_guard.as_mut() {
                if !store.bind_account(account_id)? {
                    let existing = store
                        .get_setting(None, "projection-account-v0")?
                        .and_then(|v| v.as_str().map(str::to_owned))
                        .unwrap_or_else(|| "unknown".into());
                    return Err(EngineError::AccountMismatch {
                        existing,
                        requested: account_id.to_owned(),
                    });
                }
            }
        }

        self.inner
            .credentials
            .set_bytes(&CredentialKey::DeviceSigning, &device.sign_seed)?;
        self.inner
            .credentials
            .set_bytes(&CredentialKey::DeviceEncryption, &device.box_secret)?;
        let _ = save_account_device(self.inner.credentials.as_ref(), relay_url, account_id, &device);

        {
            let mut store_guard = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(store) = store_guard.as_mut() {
                let next_profile = StoredAccountProfile {
                    account_id: account_id.to_owned(),
                    device_id: device.device.clone(),
                    email: email.to_owned(),
                    relay_url: relay_url.to_owned(),
                    account_url: account_url.to_owned(),
                };
                store.set_setting(
                    None,
                    SETTING_ACCOUNT_PROFILE,
                    serde_json::to_value(&next_profile).unwrap_or(Value::Null),
                )?;
                if !verified_entries.is_empty() {
                    let _ = store.set_setting(
                        Some(account_id),
                        SETTING_SYNC_DEVS,
                        Value::Array(verified_entries.to_vec()),
                    );
                }
            }
        }

        let verified_list = if !verified_entries.is_empty() {
            DeviceList::verify(account_id, verified_entries, None).ok()
        } else {
            DeviceList::new(account_id).ok()
        };

        self.forget_local_use();
        self.set_pending_account(None)?;
        self.mutate(|d| {
            for (_, h) in d.active_stream_tasks.drain() {
                h.abort();
            }
            if let Some(old) = d.relay_handle.take() {
                old.close();
            }
            if matches!(d.state.auth_state, AuthState::LocalOnly) {
                // The grants tell later whose threads these were.
                save_grants(d, &self.inner.store);
                local_use::clear_local_workspace(d);
            }
            if let Some(store) = self.inner.store.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                store.drop_threads_of_other_accounts(account_id)?;
            }
            d.mode = EngineMode::Live;
            d.local_direct_account_id = None;
            d.local_direct_daemon_device = None;
            d.local_machine_device_id = None;
            d.local_machine_reconciled_key = None;
            d.local_machine_reconcile_in_flight = false;
            d.state.settings.local_machine_offer = None;
            d.active_run_items.clear();
            d.wake_jobs_by_machine.clear();
            d.wake_owner_machine.clear();
            d.wake_mutation_gen.clear();
            d.state.wake_jobs.clear();
            d.identity = device.clone();
            d.machine_invite = None;
            d.hlc_clock = HlcClock::new(device.device.clone());
            d.device_list = verified_list;
            d.keyring = Some(Keyring::new(account_id));
            d.local_device_revoked = false;
            d.state.account_refusal = None;
            d.devs_synced = false;
            d.last_devs_after = None;
            d.grant_cursor = 0;
            d.ended = Default::default();
            d.snapshots = Default::default();
            d.state.removed_machine_ids.clear();
            d.state.deleted_thread_ids.clear();
            d.last_grants_after = None;
            d.last_discs_after = None;
            d.verified_grant_envelopes.clear();
            d.verified_disc_envelopes.clear();
            d.pending_dev_entries.clear();
            d.pending_grants.clear();
            d.pending_discoveries.clear();
            d.pending_records.clear();
            d.subscribed_threads.clear();
            d.caught_up_threads.clear();
            d.thread_meta_subs.clear();
            d.state.settings.account_url = account_url.to_owned();
            d.state.settings.relay_url = relay_url.to_owned();
            d.state.auth_state = AuthState::SignedIn {
                account_id: account_id.to_owned(),
                device_id: device.device.clone(),
                email: email.to_owned(),
            };
            d.state.onboarding_completed = true;
            push_toast(
                &mut d.state,
                NoticeTone::Success,
                format!("已登录 {email}"),
                None,
            );
            Ok(())
        })?;

        self.connect_live_relay_internal(relay_url.to_owned())?;
        Ok(())
    }

    fn sign_out_live(&self) -> Result<(), EngineError> {
        self.inner.uploaded.lock().unwrap_or_else(|e| e.into_inner()).clear();
        let (previous_account, previous_device, previous_relay) = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            match &guard.state.auth_state {
                AuthState::SignedIn {
                    account_id,
                    device_id,
                    ..
                } => (
                    Some(account_id.clone()),
                    Some(device_id.clone()),
                    guard.state.settings.relay_url.clone(),
                ),
                _ => (None, None, guard.state.settings.relay_url.clone()),
            }
        };

        // Record departing self-enrollment device ID locally (never iCloud-synced) BEFORE wiping
        // active device keys, so re-login on this Mac cleanly revokes the stale self-device.
        if let (Some(acc), Some(dev)) = (previous_account.as_deref(), previous_device.as_deref()) {
            add_self_device(self.inner.credentials.as_ref(), &previous_relay, acc, dev);
        }

        if let Some(acc) = previous_account.as_deref() {
            self.keep_account_device(&previous_relay, acc);
        }

        // 1. Immediately tear down live network connections and in-memory session state FIRST so
        // logout can never silently retain an active socket or workspace even if persistence fails.
        self.mutate(|d| {
            for (_, h) in d.active_stream_tasks.drain() {
                h.abort();
            }
            if let Some(old) = d.relay_handle.take() {
                old.close();
            }
            d.mode = EngineMode::Live;
            d.identity = create_device(DeviceRole::Client);
            d.hlc_clock = HlcClock::new(d.identity.device.clone());
            d.device_list = None;
            d.keyring = None;
            d.local_device_revoked = false;
            d.state.account_refusal = None;
            d.devs_synced = false;
            d.last_devs_after = None;
            d.grant_cursor = 0;
            d.ended = Default::default();
            d.snapshots = Default::default();
            d.state.removed_machine_ids.clear();
            d.state.deleted_thread_ids.clear();
            d.last_grants_after = None;
            d.last_discs_after = None;
            d.verified_grant_envelopes.clear();
            d.verified_disc_envelopes.clear();
            d.pending_dev_entries.clear();
            d.pending_grants.clear();
            d.pending_discoveries.clear();
            d.pending_records.clear();
            d.subscribed_threads.clear();
            d.caught_up_threads.clear();
            d.thread_record_heads.clear();
            d.thread_latest_incoming_pos.clear();
            d.thread_streams.clear();
            d.thread_meta_states.clear();
            d.thread_meta_cursors.clear();
            d.thread_meta_subs.clear();
            d.seen_meta_digests.clear();
            d.deferred_meta.clear();
            d.record_titles.clear();
            d.pending_outbound_meta.clear();
            d.online_devices.clear();
            d.latest_discovery_seq.clear();
            d.machine_permission_caps.clear();
            d.machine_runtime_caps.clear();
            d.machine_sign_pks.clear();
            d.machine_box_pks.clear();
            d.verified_thread_headers.clear();
            d.secret_wire.clear();
            d.pending_cmd_acks.clear();
            d.pending_blob_exchanges.clear();
            d.relay_thread_delete = false;
            d.relay_stores_files = false;
            d.state.settings.thread_deletion = false;
            d.pending_account_session = None;
            d.pending_oauth = None;
            d.login_methods_session = None;
            d.login_link = None;
            if let Some(mut active) = d.active_pairing_join.take() {
                if let Some(cancel) = active.cancel_tx.take() {
                    let _ = cancel.send(());
                }
                active.handle.abort();
            }
            d.machine_invite = None;
            d.seen_join_announcements.clear();
            d.local_direct_account_id = None;
            d.local_direct_daemon_device = None;
            d.local_machine_device_id = None;
            d.local_machine_reconciled_key = None;
            d.local_machine_reconcile_in_flight = false;
            d.state.settings.local_machine_offer = None;
            d.active_run_items.clear();
            d.wake_jobs_by_machine.clear();
            d.wake_owner_machine.clear();
            d.wake_mutation_gen.clear();
            d.thread_details.clear();
            d.artifact_blobs.clear();
            clear_live_artifacts(d);
            let _ = power::set_keep_awake(false);
            d.state.auth_state = AuthState::SignedOut;
            d.state.connection_state = ConnectionState::Disconnected;
            d.state.onboarding_completed = false;
            d.state.machines.clear();
            d.state.projects.clear();
            d.state.threads.clear();
            d.state.attention.clear();
            d.state.selected_thread_id = None;
            d.state.active_thread = None;
            d.state.subtasks.clear();
            d.state.incoming_tasks.clear();
            d.state.wake_jobs.clear();
            Ok(())
        })?;
        // Verified artifact content of the departing account is no longer served or kept.
        self.stop_retired_artifact_sessions();
        if let Some(acc) = previous_account.as_deref() {
            clear_cache_dir(Some(acc));
        }

        // 2. Delete active device keys & staged enrollment while preserving the separate
        // `RecoverySync` slot for direct re-login. Propagate errors so logout never silently
        // leaves active credentials on disk/Keychain.
        self.inner.credentials.delete(&CredentialKey::DeviceSigning)?;
        self.inner
            .credentials
            .delete(&CredentialKey::DeviceEncryption)?;
        self.inner
            .credentials
            .delete(&CredentialKey::FirstDeviceEnrollment)?;

        // Verify device signing/encryption keys are actually gone.
        if self
            .inner
            .credentials
            .get_bytes(&CredentialKey::DeviceSigning)?
            .is_some()
            || self
                .inner
                .credentials
                .get_bytes(&CredentialKey::DeviceEncryption)?
                .is_some()
        {
            return Err(EngineError::Credential(CredentialError::Unreadable));
        }

        // 3. Purge SQLCipher account profile & cached projections cleanly; fail loudly on DB error.
        {
            let mut store_guard = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(store) = store_guard.as_mut() {
                if let Some(ref acc) = previous_account {
                    store.purge_account(acc, true, None)?;
                } else {
                    store.set_setting(None, SETTING_ACCOUNT_PROFILE, Value::Null)?;
                }
            }
        }
        Ok(())
    }

    pub async fn select_thread(&self, thread_id: Option<String>) -> Result<(), EngineError> {
        self.dispatch(ClientAction::SelectThread { thread_id }).await?;
        Ok(())
    }

    pub async fn send_message(
        &self,
        thread_id: impl Into<String>,
        text: impl Into<String>,
        attachments: Vec<PendingAttachment>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::SendMessage {
            thread_id: thread_id.into(),
            text: text.into(),
            attachments,
        })
        .await?;
        Ok(())
    }

    pub async fn steer_message(
        &self,
        thread_id: impl Into<String>,
        text: impl Into<String>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::SteerMessage {
            thread_id: thread_id.into(),
            text: text.into(),
            attachments: vec![],
        })
        .await?;
        Ok(())
    }

    pub async fn queue_message(
        &self,
        thread_id: impl Into<String>,
        text: impl Into<String>,
        attachments: Vec<PendingAttachment>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::QueueMessage {
            thread_id: thread_id.into(),
            text: text.into(),
            attachments,
        })
        .await?;
        Ok(())
    }

    pub async fn remove_queued(
        &self,
        thread_id: impl Into<String>,
        queued_id: impl Into<String>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::RemoveQueued {
            thread_id: thread_id.into(),
            queued_id: queued_id.into(),
        })
        .await?;
        Ok(())
    }

    pub async fn interrupt_run(&self, thread_id: impl Into<String>) -> Result<(), EngineError> {
        self.dispatch(ClientAction::InterruptRun {
            thread_id: thread_id.into(),
        })
        .await?;
        Ok(())
    }

    pub async fn create_thread(&self, req: CreateThreadRequest) -> Result<String, EngineError> {
        match self.dispatch(ClientAction::CreateThread(req)).await? {
            ActionOutcome::ThreadCreated { thread_id }
            | ActionOutcome::ThreadCreatedUnsent { thread_id, .. } => Ok(thread_id),
            _ => unreachable!(),
        }
    }

    pub async fn decide_approval(
        &self,
        thread_id: impl Into<String>,
        request_id: impl Into<String>,
        decision: ApprovalDecision,
    ) -> Result<String, EngineError> {
        match self
            .dispatch(ClientAction::DecideApproval {
                thread_id: thread_id.into(),
                request_id: request_id.into(),
                decision,
                feedback: None,
            })
            .await?
        {
            ActionOutcome::ApprovalSigned { decision_id, .. } => Ok(decision_id),
            _ => unreachable!(),
        }
    }

    pub async fn decide_approvals_batch(
        &self,
        thread_id: impl Into<String>,
        decisions: Vec<(String, ApprovalDecision)>,
    ) -> Result<Vec<String>, EngineError> {
        match self
            .dispatch(ClientAction::DecideApprovalsBatch {
                thread_id: thread_id.into(),
                decisions,
            })
            .await?
        {
            ActionOutcome::ApprovalBatchSigned { decision_ids, .. } => Ok(decision_ids),
            _ => unreachable!(),
        }
    }

    pub async fn answer_question(
        &self,
        thread_id: impl Into<String>,
        request_id: impl Into<String>,
        selected: Vec<String>,
        freeform: Option<String>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::AnswerQuestion {
            thread_id: thread_id.into(),
            request_id: request_id.into(),
            reply: QuestionReply::First { selected, freeform },
        })
        .await?;
        Ok(())
    }

    pub async fn decide_plan(
        &self,
        thread_id: impl Into<String>,
        request_id: impl Into<String>,
        decision: PlanDecision,
        feedback: Option<String>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::DecidePlan {
            thread_id: thread_id.into(),
            request_id: request_id.into(),
            decision,
            mode: None,
            feedback,
            steps: None,
            decisions: None,
        })
        .await?;
        Ok(())
    }

    /// Provides a requested secret with the least exposing delivery the request offers.
    pub async fn submit_secret(
        &self,
        thread_id: impl Into<String>,
        request_id: impl Into<String>,
        value: Zeroizing<String>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::SubmitSecret {
            thread_id: thread_id.into(),
            request_id: request_id.into(),
            value,
            delivery: None,
        })
        .await?;
        Ok(())
    }

    pub async fn decline_secret(
        &self,
        thread_id: impl Into<String>,
        request_id: impl Into<String>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::DeclineSecret {
            thread_id: thread_id.into(),
            request_id: request_id.into(),
        })
        .await?;
        Ok(())
    }

    pub async fn reply_subtask(
        &self,
        thread_id: impl Into<String>,
        subtask_id: impl Into<String>,
        text: impl Into<String>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::ReplySubtask {
            thread_id: thread_id.into(),
            subtask_id: subtask_id.into(),
            text: text.into(),
            question: None,
        })
        .await?;
        Ok(())
    }

    pub async fn cancel_subtask(
        &self,
        thread_id: impl Into<String>,
        subtask_id: impl Into<String>,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::CancelSubtask {
            thread_id: thread_id.into(),
            subtask_id: subtask_id.into(),
        })
        .await?;
        Ok(())
    }

    pub async fn open_artifact(
        &self,
        thread_id: impl Into<String>,
        artifact_id: impl Into<String>,
        open_browser: bool,
    ) -> Result<ArtifactSessionInfo, EngineError> {
        match self
            .dispatch(ClientAction::OpenArtifact {
                thread_id: thread_id.into(),
                artifact_id: artifact_id.into(),
                open_browser,
            })
            .await?
        {
            ActionOutcome::ArtifactOpened(info) => Ok(info),
            _ => unreachable!(),
        }
    }

    pub async fn set_runtime_enabled(
        &self,
        machine_id: impl Into<String>,
        runtime: RuntimeId,
        enabled: bool,
    ) -> Result<(), EngineError> {
        self.dispatch(ClientAction::SetRuntimeEnabled {
            machine_id: machine_id.into(),
            runtime,
            enabled,
        })
        .await?;
        Ok(())
    }

    pub async fn search_global(
        &self,
        query: impl Into<String>,
        include_archived: bool,
    ) -> Result<Vec<SearchHit>, EngineError> {
        match self
            .dispatch(ClientAction::SearchGlobal {
                query: query.into(),
                include_archived,
            })
            .await?
        {
            ActionOutcome::SearchResults(hits) => Ok(hits),
            _ => unreachable!(),
        }
    }

    // ---- Internal helpers ----

    fn mutate<T>(
        &self,
        f: impl FnOnce(&mut EngineData) -> Result<T, EngineError>,
    ) -> Result<T, EngineError> {
        let (result, snapshot) = {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let res = f(&mut guard)?;
            (res, guard.state.clone())
        };
        let _ = self.inner.watch_tx.send(snapshot.clone());
        let _ = self.inner.tx.send(snapshot);
        Ok(result)
    }

    /// Seals and stores every attachment of one outgoing message and returns the references the
    /// `send` command carries (`{ id, name, mime, blob, fileKey, size }`, the shape the TypeScript
    /// client sends and `bosund` materializes). Fails as a whole: a message is never sent with
    /// some of its attachments missing.
    async fn upload_live_attachments(
        &self,
        thread_id: &str,
        attachments: Vec<PendingAttachment>,
    ) -> Result<Vec<Value>, EngineError> {
        if attachments.is_empty() {
            return Ok(Vec::new());
        }
        if attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
            return Err(attachment_error(
                "too_many",
                format!("a message can carry at most {MAX_ATTACHMENTS_PER_MESSAGE} attachments"),
            ));
        }
        let stored = |att: &PendingAttachment| {
            if att.bytes.is_some() {
                return None;
            }
            let uploaded = self.inner.uploaded.lock().unwrap_or_else(|e| e.into_inner());
            uploaded.get(&(thread_id.to_string(), att.id.clone())).cloned()
        };
        // Check everything that can be checked before the first byte is uploaded.
        for att in &attachments {
            if stored(att).is_some() {
                continue;
            }
            let Some(bytes) = att.bytes.as_ref() else {
                return Err(attachment_error(
                    "missing_bytes",
                    format!("attachment '{}' arrived without its content", att.filename),
                ));
            };
            if bytes.len() > bosun_crypto::MAX_BLOB_PLAINTEXT_BYTES {
                return Err(attachment_error(
                    "too_large",
                    format!("attachment '{}' is larger than 64 MB", att.filename),
                ));
            }
        }
        let mut refs = Vec::with_capacity(attachments.len());
        for att in attachments {
            if let Some(reference) = stored(&att) {
                refs.push(reference);
                continue;
            }
            let bytes = Zeroizing::new(att.bytes.unwrap_or_default());
            let reference = self.upload_thread_blob(thread_id, &bytes).await?;
            let mut entry = json!({
                "id": att.id,
                "name": att.filename,
                "mime": att.mime_type,
                "blob": reference.blob,
                "fileKey": reference.file_key,
                "size": reference.size,
            });
            if let Some(storage_id) = reference.storage_id {
                entry["storageId"] = json!(storage_id);
            }
            refs.push(entry);
        }
        Ok(refs)
    }

    /// Encrypts `plaintext` into a BSB0 object, reserves it on the account relay (`blob_put`),
    /// uploads the ciphertext with the returned one-time ticket and commits it (`blob_commit`).
    /// The file key exists only in the returned reference, which travels inside the signed and
    /// encrypted command; the relay and object storage only ever see ciphertext.
    async fn upload_thread_blob(
        &self,
        thread_id: &str,
        plaintext: &[u8],
    ) -> Result<BlobReference, EngineError> {
        if let Some(stored) = self.upload_to_own_storage(plaintext).await {
            return stored;
        }
        let (reference, ciphertext) = seal_blob(plaintext)
            .map_err(|e| attachment_error("too_large", e.to_string()))?;
        let blob = reference.blob.clone();

        let ticket_reply = self
            .blob_exchange(
                "blob_put",
                thread_id,
                json!({ "blob": blob, "bytes": ciphertext.len() }),
                &["blob_put_ticket", "blob_exists"],
                BLOB_EXCHANGE_TIMEOUT,
            )
            .await
            .map_err(|e| e.into_attachment_error("blob_put"))?;
        if ticket_reply.get("blob").and_then(Value::as_str) != Some(blob.as_str()) {
            return Err(attachment_error("rejected", "blob reservation answered for another object"));
        }
        if ticket_reply.get("t").and_then(Value::as_str) == Some("blob_exists") {
            return Ok(reference);
        }
        let ticket = ticket_reply
            .get("ticket")
            .and_then(Value::as_str)
            .filter(|t| is_blob_id(t))
            .ok_or_else(|| attachment_error("rejected", "blob reservation carried no usable ticket"))?;
        let url = ticket_reply
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| attachment_error("rejected", "blob reservation carried no upload URL"))?;
        let expires_at = ticket_reply
            .get("expiresAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if expires_at <= now_ms().max(0) as u64 {
            return Err(attachment_error("rejected", "blob reservation already expired"));
        }

        // The ticket is only ever presented to the account service this relay belongs to.
        let relay_url = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.state.settings.relay_url.clone()
        };
        let (http_origin, _) = normalize_service_endpoints(&relay_url)?;
        let client = AccountHttpClient::new(&http_origin)?;
        client
            .put_blob(url, &blob, ticket, ciphertext)
            .await
            .map_err(|e| match e {
                AccountHttpError::HttpStatus { status: 413, .. } => {
                    attachment_error("too_large", "the account service refused the object size")
                }
                AccountHttpError::HttpStatus { status, .. } => {
                    attachment_error("transfer", format!("upload answered HTTP {status}"))
                }
                AccountHttpError::InvalidUrl(reason) => attachment_error("rejected", reason),
                other => attachment_error("transfer", other.to_string()),
            })?;

        let committed = self
            .blob_exchange(
                "blob_commit",
                thread_id,
                json!({ "blob": blob }),
                &["blob_committed"],
                BLOB_COMMIT_TIMEOUT,
            )
            .await
            .map_err(|e| e.into_attachment_error("blob_commit"))?;
        if committed.get("blob").and_then(Value::as_str) != Some(blob.as_str()) {
            return Err(attachment_error("rejected", "blob commit answered for another object"));
        }
        Ok(reference)
    }

    /// One request/reply exchange with the account relay's blob storage. The reply is matched by
    /// a fresh `blob:<uuid>` id. The failure is neutral: an upload turns it into an
    /// `AttachmentUpload` error, an artifact download into an `ArtifactLoad` error.
    async fn blob_exchange(
        &self,
        op: &str,
        thread_id: &str,
        body: Value,
        expected: &[&str],
        timeout: Duration,
    ) -> Result<Value, BlobExchangeError> {
        let id = format!("{BLOB_EXCHANGE_ID_PREFIX}{}", Uuid::new_v4());
        let (tx, rx) = oneshot::channel::<Value>();
        let (relay_handle, scoped) = {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if guard.local_device_revoked {
                return Err(BlobExchangeError::Revoked(guard.identity.device.clone()));
            }
            // The local daemon socket has no object storage behind it.
            if guard.state.connection_state != ConnectionState::Connected
                || guard.local_direct_account_id.is_some()
            {
                return Err(BlobExchangeError::Offline);
            }
            let relay_handle = guard
                .relay_handle
                .clone()
                .ok_or(BlobExchangeError::Offline)?;
            if guard.pending_blob_exchanges.len() >= MAX_PENDING_BLOB_EXCHANGES {
                return Err(BlobExchangeError::Busy);
            }
            guard.pending_blob_exchanges.insert(id.clone(), tx);
            (relay_handle, guard.relay_thread_delete)
        };
        // Also when the caller no longer waits.
        let _forget = OnDrop(|| {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending_blob_exchanges.remove(&id);
        });

        let mut frame = json!({ "v": 0, "t": op, "id": id });
        if let (Some(frame_map), Some(body_map)) = (frame.as_object_mut(), body.as_object()) {
            for (key, value) in body_map {
                frame_map.insert(key.clone(), value.clone());
            }
            // Accounts with thread deletion bind every stored object to its thread.
            if scoped {
                frame_map.insert("thread".into(), json!(thread_id));
            }
        }
        if relay_handle.send(RelayOutbound::Raw(frame)).await.is_err() {
            return Err(BlobExchangeError::Closed);
        }

        let reply = match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => return Err(BlobExchangeError::Closed),
            Err(_) => return Err(BlobExchangeError::Timeout),
        };
        let kind = reply.get("t").and_then(Value::as_str).unwrap_or_default();
        if kind == "rejected" {
            let code = reply.get("code").and_then(Value::as_str).unwrap_or("rejected");
            return Err(BlobExchangeError::Rejected(code.to_owned()));
        }
        if !expected.contains(&kind) {
            return Err(BlobExchangeError::Unexpected);
        }
        Ok(reply)
    }

    /// Stops the loopback sessions of artifacts that were replaced, deleted or signed out of.
    fn stop_retired_artifact_sessions(&self) {
        let retired = {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut guard.retired_artifact_sessions)
        };
        for id in retired {
            self.inner.artifact_host.stop(id);
        }
    }

    /// Returns the verified plaintext of a Live artifact at its currently verified version,
    /// downloading it through the account relay unless it is already in memory. Content is only
    /// ever returned or cached after its ciphertext, length and plaintext hash all matched the
    /// signed record; if the record moves on while a download is in flight, that download is
    /// discarded and the new version is fetched instead.
    async fn load_live_artifact(
        &self,
        thread_id: &str,
        artifact_id: &str,
    ) -> Result<(ActiveArtifact, Arc<Vec<u8>>), EngineError> {
        let key = (thread_id.to_owned(), artifact_id.to_owned());
        for _ in 0..MAX_ARTIFACT_LOAD_ATTEMPTS {
            let (meta, cached) = {
                let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                let meta = verified_artifact_in(&guard, thread_id, artifact_id)?;
                let cached = guard
                    .live_artifact_content
                    .iter()
                    .find(|c| {
                        c.thread_id == thread_id
                            && c.artifact == artifact_id
                            && c.version == meta.version
                    })
                    .map(|c| Arc::clone(&c.bytes));
                (meta, cached)
            };
            if let Some(bytes) = cached {
                return Ok((meta, bytes));
            }
            let bytes = Arc::new(self.download_artifact(thread_id, &meta).await?);

            let still_current = {
                let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                let still_current = guard.verified_artifacts.get(&key) == Some(&meta);
                if still_current {
                    let cache = &mut guard.live_artifact_content;
                    cache.retain(|c| !(c.thread_id == thread_id && c.artifact == artifact_id));
                    cache.push(LoadedArtifact {
                        thread_id: thread_id.to_owned(),
                        artifact: artifact_id.to_owned(),
                        version: meta.version,
                        bytes: Arc::clone(&bytes),
                    });
                    while cache.len() > MAX_CACHED_ARTIFACTS
                        || (cache.len() > 1
                            && cache.iter().map(|c| c.bytes.len()).sum::<usize>()
                                > MAX_CACHED_ARTIFACT_BYTES)
                    {
                        cache.remove(0);
                    }
                }
                still_current
            };
            if still_current {
                return Ok((meta, bytes));
            }
        }
        Err(artifact_error(
            "transfer",
            "the artifact kept changing while it was loading",
        ))
    }

    /// Fetches one artifact version from the account relay's object storage and authenticates
    /// it against the signed record: `blob_get` yields a short-lived presigned link, the object
    /// behind it must be exactly the announced ciphertext, every chunk must open with the file
    /// key, and the plaintext must have the recorded length and SHA-256.
    async fn download_artifact(
        &self,
        thread_id: &str,
        meta: &ActiveArtifact,
    ) -> Result<Vec<u8>, EngineError> {
        let limit = if meta.kind == ArtifactKind::Site {
            MAX_ARTIFACT_SITE_ARCHIVE_BYTES
        } else {
            MAX_ARTIFACT_FILE_BYTES
        };
        let too_large = || artifact_error("too_large", "the artifact exceeds the size limit");
        let size = usize::try_from(meta.bytes)
            .ok()
            .filter(|_| meta.bytes <= limit)
            .ok_or_else(too_large)?;
        let reference = BlobReference {
            blob: meta.blob.clone(),
            file_key: meta.file_key.clone(),
            size,
            storage_id: meta.storage_id.clone(),
        };
        let verified = |plaintext: Vec<u8>| {
            if plaintext.len() == size && b64u(&sha256(&plaintext)) == meta.sha256 {
                Ok(plaintext)
            } else {
                Err(artifact_error("integrity", "the content does not match the signed record"))
            }
        };
        let started = std::time::Instant::now();
        // Durations and states only: neither names nor the link belong in the log.
        let note = |source: &str, machine: &str| {
            tracing::info!(source, machine, bytes = size, ms = started.elapsed().as_millis() as u64, "artifact read");
        };
        if let Some(plaintext) = self.read_own_copy(&reference).await.and_then(|bytes| verified(bytes).ok()) {
            note("this_computer", "not_asked");
            return Ok(plaintext);
        }

        // The machine that made it may still have it. `None` when it gave nothing.
        let from_machine = async {
            Some(verified(self.read_kept_artifact(thread_id, &meta.artifact, size).await?))
        };
        let from_storage = async { verified(self.download_blob(thread_id, &reference).await?) };
        tokio::pin!(from_machine, from_storage);
        let in_time = if size <= LATE_MACHINE_BYTES {
            tokio::time::timeout(STORAGE_HEAD_START, &mut from_storage).await.ok()
        } else {
            Some((&mut from_storage).await)
        };
        // The first verified answer wins. Dropping the other one ends its request.
        let mut kept = None;
        let slow = in_time.is_none();
        let answer = match in_time {
            Some(answer) => answer,
            None => tokio::select! {
                answer = &mut from_storage => answer,
                copy = &mut from_machine => match copy {
                    Some(Ok(plaintext)) => {
                        note("machine", "storage_slow");
                        return Ok(plaintext);
                    }
                    other => {
                        kept = Some(other);
                        from_storage.await
                    }
                },
            },
        };
        match answer {
            Ok(plaintext) => {
                note("storage", if slow { "storage_slow" } else { "not_asked" });
                Ok(plaintext)
            }
            Err(error @ EngineError::ArtifactLoad { .. }) => {
                let copy = match kept {
                    Some(copy) => copy,
                    None => from_machine.await,
                };
                note(if matches!(copy, Some(Ok(_))) { "machine" } else { "none" }, "storage_failed");
                // A damaged copy is worth more to know than a missing object.
                copy.unwrap_or(Err(error))
            }
            Err(error) => Err(error),
        }
    }

    /// The sealed file that the daemon of this computer kept after it uploaded it. Reading it asks nobody, so nothing
    /// is uploaded again. It is opened and checked like a download.
    async fn read_own_copy(&self, reference: &BlobReference) -> Option<Vec<u8>> {
        let home = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if guard.local_device_revoked || !is_blob_id(&reference.blob) {
                return None;
            }
            guard.local_daemon_home.clone().or_else(editor::daemon_state_home)?
        };
        let path = home.join("blobs").join(format!("{}.enc", reference.blob));
        let length = blob_ciphertext_bytes(reference.size).ok()?;
        let reference = reference.clone();
        tokio::task::spawn_blocking(move || {
            let sealed = editor::read_owner_bytes(&path, length as u64)?;
            open_blob(&reference, &sealed, false).ok()
        })
        .await
        .ok()
        .flatten()
    }

    async fn read_kept_artifact(&self, thread_id: &str, artifact: &str, size: usize) -> Option<Vec<u8>> {
        {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let writer = &guard.thread_details.get(thread_id)?.summary.machine_id;
            guard.state.machines.iter().find(|machine| {
                &machine.id == writer
                    && machine.online
                    && machine.reported.as_ref().is_some_and(|row| row["attachmentRead"] == true)
            })?;
        }
        let path = format!("{artifact}/{artifact}");
        match self.read_file_of_thread(thread_id, "fs.readAttachment", FILE_BLOB_LIMIT, path).await {
            Ok(ActionOutcome::ProjectFile { bytes, .. }) if bytes.len() == size => Some(bytes),
            _ => None,
        }
    }

    /// Fetches one object from the account relay's object storage and opens it.
    async fn download_blob(
        &self,
        thread_id: &str,
        reference: &BlobReference,
    ) -> Result<Vec<u8>, EngineError> {
        if let Some(storage_id) = &reference.storage_id {
            return self.download_from_own_storage(storage_id, reference).await;
        }
        let ciphertext_len = blob_ciphertext_bytes(reference.size)
            .map_err(|_| artifact_error("too_large", "the object exceeds the size limit"))?;

        let reply = self
            .blob_exchange(
                "blob_get",
                thread_id,
                json!({ "blob": reference.blob }),
                &["blob_get_url"],
                BLOB_EXCHANGE_TIMEOUT,
            )
            .await
            .map_err(BlobExchangeError::into_artifact_error)?;
        if reply.get("blob").and_then(Value::as_str) != Some(reference.blob.as_str()) {
            return Err(artifact_error("transfer", "the relay answered for another object"));
        }
        let expires_at = reply.get("expiresAt").and_then(Value::as_u64).unwrap_or(0);
        if expires_at <= now_ms().max(0) as u64 {
            return Err(artifact_error("transfer", "the download link already expired"));
        }
        // The link is a bearer capability on a host the relay chose: it is checked before use and
        // never logged or repeated in an error. Plain HTTP is only followed to loopback, and only
        // when the account service itself is a loopback development server.
        let insecure_loopback = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            normalize_service_endpoints(&guard.state.settings.relay_url)
                .is_ok_and(|(http_origin, _)| http_origin.starts_with("http://"))
        };
        let url = reply
            .get("url")
            .and_then(Value::as_str)
            .and_then(|raw| validate_blob_download_url(raw, insecure_loopback).ok())
            .ok_or_else(|| {
                artifact_error("transfer", "the relay returned an unusable download link")
            })?;

        let ciphertext = download_presigned_blob(url, ciphertext_len)
            .await
            .map_err(|e| match e {
                BlobDownloadError::NotFound => {
                    artifact_error("not_found", "the stored object no longer exists")
                }
                BlobDownloadError::Integrity => {
                    artifact_error("integrity", "the stored object has an unexpected size")
                }
                BlobDownloadError::Transfer => artifact_error("transfer", "the download failed"),
            })?;
        open_blob(reference, &ciphertext, false).map_err(|_| {
            artifact_error("integrity", "the stored object failed authentication")
        })
    }

    /// Serves the current verified version of a Live artifact from a loopback session: `html`
    /// as is, a `site` archive through the tar host, `markdown` / `text` as an escaped plain-text
    /// page. Opening the same version again reuses its session.
    async fn open_live_artifact(
        &self,
        thread_id: &str,
        artifact_id: &str,
    ) -> Result<ArtifactSessionInfo, EngineError> {
        self.stop_retired_artifact_sessions();
        let host = &self.inner.artifact_host;
        let (reusable, color_scheme, account) = {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let meta = verified_artifact_in(&guard, thread_id, artifact_id)?;
            // A session someone stopped through `artifact_host()` is no longer worth keeping.
            guard
                .live_artifact_sessions
                .retain(|s| host.is_active(s.info.id));
            let reusable = guard
                .live_artifact_sessions
                .iter()
                .find(|s| {
                    s.thread_id == thread_id
                        && s.artifact == artifact_id
                        && s.version == meta.version
                })
                .map(|s| s.info.clone());
            let scheme = match guard.state.theme_mode {
                ThemeMode::Dark => "dark",
                _ => "light",
            };
            (reusable, scheme.to_owned(), active_account_id(&guard))
        };
        if let Some(info) = reusable {
            let _ = host.update_theme(info.id, String::new(), &color_scheme);
            return Ok(info);
        }

        let (meta, bytes) = self.load_live_artifact(thread_id, artifact_id).await?;
        let start = || -> Result<ArtifactSessionInfo, EngineError> {
            match meta.kind {
                ArtifactKind::Html => Ok(host.start_inline_html(
                    artifact_id,
                    Some(meta.title.clone()),
                    &bytes,
                    None,
                    Some(color_scheme.clone()),
                )?),
                ArtifactKind::Site => {
                    // The tar host reads from a file: an owner-only one that exists only for
                    // as long as this session serves it.
                    let file_path = write_cache_file(
                        if account.is_empty() { "live" } else { account.as_str() },
                        artifact_id,
                        u32::try_from(meta.version).unwrap_or(u32::MAX),
                        &meta.sha256,
                        &bytes,
                    )
                    .map_err(ArtifactHostError::Io)?;
                    Ok(host.start_owned_file(ArtifactStartOptions {
                        file_path,
                        kind: ArtifactHostKind::Site,
                        entry: meta.entry.clone(),
                        artifact_id: artifact_id.to_owned(),
                        title: Some(meta.title.clone()),
                        theme_css: None,
                        color_scheme: Some(color_scheme.clone()),
                        storage_seed_json: None,
                    })?)
                }
                ArtifactKind::Markdown | ArtifactKind::Text => {
                    let page = text_artifact_page(&meta.title, &String::from_utf8_lossy(&bytes));
                    if page.len() as u64 > MAX_ARTIFACT_FILE_BYTES {
                        return Err(artifact_error(
                            "too_large",
                            "the text is too large to show as a page",
                        ));
                    }
                    Ok(host.start_inline_html(
                        artifact_id,
                        Some(meta.title.clone()),
                        &page,
                        None,
                        Some(color_scheme.clone()),
                    )?)
                }
                _ => Err(artifact_error(
                    "unsupported",
                    "this kind of artifact cannot be opened here",
                )),
            }
        };
        let info = match start() {
            // Every slot is taken: give up the oldest Live session and try once more.
            Err(EngineError::ArtifactHost(ArtifactHostError::TooManySessions)) => {
                let oldest = {
                    let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                    (!guard.live_artifact_sessions.is_empty())
                        .then(|| guard.live_artifact_sessions.remove(0).info.id)
                };
                match oldest {
                    Some(id) => {
                        host.stop(id);
                        start()?
                    }
                    None => return Err(ArtifactHostError::TooManySessions.into()),
                }
            }
            other => other?,
        };

        // The record may have moved on while the content was being prepared: a session is only
        // kept for the version that is still the verified one.
        let current = {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let current = guard
                .verified_artifacts
                .get(&(thread_id.to_owned(), artifact_id.to_owned()))
                == Some(&meta);
            if current {
                guard.live_artifact_sessions.push(LiveArtifactSession {
                    thread_id: thread_id.to_owned(),
                    artifact: artifact_id.to_owned(),
                    version: meta.version,
                    info: info.clone(),
                });
            }
            current
        };
        if !current {
            host.stop(info.id);
            return Err(artifact_error(
                "transfer",
                "the artifact changed while it was being opened",
            ));
        }
        Ok(info)
    }

    /// The command names what the user sees now, so it reaches only a machine that is online, and is never sent again.
    async fn change_machine(&self, machine_id: &str, mut command: Value) -> Result<Value, EngineError> {
        if !command["op"].as_str().is_some_and(|op| MACHINE_OPS.contains(&op)) {
            return Err(EngineError::InvalidInput("not a machine setting".into()));
        }
        {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let machine = d
                .state
                .machines
                .iter()
                .find(|m| m.id == machine_id)
                .ok_or_else(|| EngineError::MachineNotFound(machine_id.to_owned()))?;
            if d.mode != EngineMode::Live {
                return Err(EngineError::CommandRejected("unsupported_op".into()));
            }
            if !machine.online {
                return Err(EngineError::CommandRejected("target_offline".into()));
            }
            if let Some(Value::String(key)) = command.as_object_mut().and_then(|command| command.remove("key")) {
                let key = Zeroizing::new(key);
                let sealed = seal_secret_answer(&active_machine_box_key(&d, machine_id)?, machine_id, RUNTIME_SIGN_IN, &key)
                    .map_err(|_| EngineError::CommandRejected("sign_in_failed".into()))?;
                command["sealed"] = json!(sealed);
            }
        }
        let (_, answer) = if command["op"] == RUNTIME_SIGN_IN {
            self.send_live_command_within(machine_id, &command, false, RUNTIME_SIGN_IN_TIMEOUT).await?
        } else {
            self.send_live_command_and_await_ack_opts(machine_id, &command, false).await?
        };
        Ok(answer)
    }

    async fn send_live_command_and_await_ack(
        &self,
        target_machine_id: &str,
        payload: &Value,
    ) -> Result<(String, Value), EngineError> {
        self.send_live_command_and_await_ack_opts(target_machine_id, payload, true)
            .await
    }

    /// The machine's answer can come before the key it made for the thread. The relay refuses a request without the
    /// key for good, so then the arrival of the key asks for the thread.
    async fn follow_created_thread(&self, relay: RelayHandle, thread: &str) {
        let mut outbound = vec![(relay, OutboundSyncAction::OpenThread { thread_id: thread.to_owned() })];
        {
            let mut d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if d.keyring.as_ref().is_some_and(|keyring| keyring.thread_writer(thread).is_some()) {
                queue_thread_subscriptions(&mut d, vec![thread.to_owned()], &mut outbound);
            }
        }
        send_outbound(outbound).await;
    }

    async fn fork_thread(&self, fork: &ThreadFork) -> Result<String, EngineError> {
        let (account_id, source, header, relay_handle) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let detail = d.thread_details.get(&fork.thread).ok_or_else(|| EngineError::ThreadNotFound(fork.thread.clone()))?;
            let account_id = match &d.state.auth_state {
                AuthState::SignedIn { account_id, .. } => Some(account_id.clone()),
                // The daemon derives the thread id from the account of the local connection.
                _ => d.local_direct_account_id.clone(),
            };
            (account_id, detail.summary.clone(), d.verified_thread_headers.get(&fork.thread).cloned(), d.relay_handle.clone())
        };
        let machine = source.machine_id.clone();
        let (Some(account_id), Some(header)) = (account_id, header.filter(|header| header.writer_id == machine)) else {
            return Err(EngineError::CommandRejected("closed".into()));
        };
        let thread_id = bosun_crypto::thread_id_of(&account_id, &machine, &fork.nonce)
            .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
        let mut body = json!({
            "op": "thread_fork",
            "thread": thread_id,
            "nonce": fork.nonce,
            "sourceThread": fork.thread,
            "item": fork.item,
            "expectedRuntimeEpoch": header.runtime_epoch,
            "method": "context",
            "mode": permission_mode_wire_str(fork.mode),
            "workspace": fork.workspace,
        });
        if let Some(profile) = header.runtime.native_profile() {
            body["profile"] = json!(profile);
        }
        self.send_live_command_and_await_ack(&machine, &body).await?;

        let worktree = fork.workspace == "worktree";
        self.mutate(|d| {
            // Its records can come before the answer.
            if d.thread_details.contains_key(&thread_id) {
                update_thread_summary(d, &thread_id, |summary| {
                    if summary.title == UNREAD_TITLE {
                        summary.title = EMPTY_TITLE.to_owned();
                    }
                });
                return Ok(());
            }
            let checkout = d.state.projects.iter().find(|p| Some(&p.id) == source.project_id.as_ref());
            let summary = ThreadSummaryView {
                id: thread_id.clone(),
                title: EMPTY_TITLE.to_owned(),
                runtime_epoch: 0,
                permission_mode: fork.mode,
                workspace_mode: if worktree { WorkspaceMode::Worktree } else { WorkspaceMode::MainDir },
                branch: if worktree { Some(format!("bosun/{thread_id}")) } else { checkout.and_then(|p| p.branch.clone()) },
                work_status: WorkStatus::InProgress,
                badge: ThreadBadge::Done,
                unread_count: 0,
                pending_attention_count: 0,
                pinned: false,
                archived: false,
                preview: String::new(),
                updated_at_ms: now_ms(),
                project: ThreadProjectView::default(),
                ..source
            };
            d.state.threads.insert(0, summary.clone());
            d.thread_details.insert(
                thread_id.clone(),
                ThreadDetailView {
                    summary,
                    timeline: vec![],
                    streaming_text: None,
                    streaming_reasoning: None,
                    is_running: false,
                    is_starting: false,
                    queued_messages: vec![],
                    context_used_tokens: 0,
                    context_limit_tokens: 200_000,
                    run_usage: vec![],
                    changed_files: vec![],
                    item_runtimes: Default::default(),
                    item_runs: Default::default(),
                    turns: Default::default(),
                    attachment_refs: Default::default(),
                    attachments_ready: 0,
                    run_runtimes: Default::default(),
                },
            );
            Ok(())
        })?;
        if let Some(relay) = relay_handle {
            self.follow_created_thread(relay, &thread_id).await;
        }
        Ok(thread_id)
    }

    async fn set_thread_meta(
        &self,
        thread_id: &str,
        field: &str,
        value: Value,
    ) -> Result<ActionOutcome, EngineError> {
        let mut outbound: Vec<(RelayHandle, OutboundSyncAction)> = Vec::new();
        self.mutate(|d| {
            if d.mode != EngineMode::Live {
                return Err(EngineError::CommandRejected("unsupported".into()));
            }
            if d.local_device_revoked {
                return Err(EngineError::DeviceRevoked(d.identity.device.clone()));
            }
            if !d.thread_details.contains_key(thread_id) {
                return Err(EngineError::ThreadNotFound(thread_id.to_owned()));
            }
            apply_and_queue_local_meta_update(
                d,
                &self.inner.store,
                thread_id,
                field,
                value,
                &mut outbound,
            );
            recompute_attention(&mut d.state, &d.thread_details);
            sync_selected_if_matches(d, thread_id);
            Ok(())
        })?;
        for (relay, action) in outbound {
            if let OutboundSyncAction::PublishMetaRaw { raw_json } = action {
                let _ = relay.submit_meta_raw(raw_json).await;
            }
        }
        Ok(ActionOutcome::Ok)
    }

    async fn change_task(&self, thread_id: &str, change: TaskChange) -> Result<ActionOutcome, EngineError> {
        let group = |name: Option<String>| name.map(|n| n.trim().to_owned()).filter(|n| !n.is_empty());
        let command = match change {
            TaskChange::WorkStatus { value } => return self.set_thread_meta(thread_id, "workStatus", json!(value)).await,
            TaskChange::Group { name } => return self.set_thread_meta(thread_id, "group", json!(group(name))).await,
            TaskChange::TicketKey { key } => return self.set_thread_meta(thread_id, "ticket", json!(key)).await,
            TaskChange::TicketMark { ticket, done, group: name } => {
                let mark = json!({ "done": done, "group": group(name) });
                return self.set_thread_meta(thread_id, &format!("{TICKET_MARK}{ticket}"), mark).await;
            }
            TaskChange::Draft { text } => {
                let device = self.inner.data.lock().unwrap_or_else(|e| e.into_inner()).identity.device.clone();
                let draft = text.map(|text| json!({ "text": text, "refs": [], "attachments": [] }));
                return self.set_thread_meta(thread_id, &format!("{DRAFT}{device}"), json!(draft)).await;
            }
            TaskChange::SaveTicket { ticket, rev, title, text } => {
                json!({ "op": "project_ticket_set", "thread": thread_id, "ticket": ticket, "rev": rev, "title": title, "text": text })
            }
            TaskChange::CloseTicket { ticket } => {
                json!({ "op": "project_ticket_close", "thread": thread_id, "ticket": ticket })
            }
            TaskChange::SaveBrief { rev, text } => {
                json!({ "op": "thread_brief_set", "thread": thread_id, "rev": rev, "text": text })
            }
        };
        let machine_id = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if d.mode != EngineMode::Live {
                return Err(EngineError::CommandRejected("unsupported".into()));
            }
            let detail = d.thread_details.get(thread_id).ok_or_else(|| EngineError::ThreadNotFound(thread_id.to_owned()))?;
            detail.summary.machine_id.clone()
        };
        // Not kept for a later retry: by then the text it replaces may have changed.
        self.send_live_command_and_await_ack_opts(&machine_id, &command, false).await?;
        // The record follows the receipt. Until then this shows what was just accepted.
        self.mutate(|d| {
            let ts = now_ms();
            update_thread_summary(d, thread_id, |summary| {
                let project = &mut summary.project;
                let next = |rev: u64| json!({ "rev": rev + 1, "text": command["text"], "by": "user", "ts": ts });
                match (command["op"].as_str(), command["ticket"].as_str()) {
                    (Some("thread_brief_set"), _) => {
                        let rev = command["rev"].as_u64().unwrap_or_default();
                        let before = project.brief.take().filter(|brief| brief["rev"].as_u64() != Some(0));
                        keep_brief(&mut project.brief, next(rev));
                        project.brief_before = before.or(project.brief_before.take());
                    }
                    (op, Some(ticket)) => {
                        let known = project.tickets.iter().find(|t| t["id"] == ticket).cloned();
                        let mut shown = known.unwrap_or_else(|| json!({ "id": ticket, "by": "user", "createdAt": ts, "rev": 0 }));
                        shown["ts"] = json!(ts);
                        if op == Some("project_ticket_close") {
                            shown["rev"] = json!(shown["rev"].as_u64().unwrap_or_default() + 1);
                            shown["state"] = json!("closed");
                        } else {
                            shown["rev"] = json!(command["rev"].as_u64().unwrap_or_default() + 1);
                            shown["title"] = command["title"].clone();
                            shown["text"] = command["text"].clone();
                            shown["state"] = json!("open");
                        }
                        keep_ticket(&mut project.tickets, shown);
                    }
                    _ => {}
                }
            });
            sync_selected_if_matches(d, thread_id);
            Ok(ActionOutcome::Ok)
        })
    }

    /// Tells the main chat which thread a ticket became. The thread names the ticket too, so a chat
    /// whose machine is off can hear it later.
    fn close_started_ticket(&self, home: &str, ticket: &str, thread: &str) {
        let machine = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            d.thread_details.get(home).map(|detail| detail.summary.machine_id.clone())
        };
        let command = json!({ "op": "project_ticket_close", "thread": home, "ticket": ticket, "startedAs": thread });
        let Some(machine) = machine else { return };
        let engine = self.clone();
        self.in_background(async move {
            if let Err(err) = engine.send_live_command_and_await_ack(&machine, &command).await {
                tracing::debug!("the ticket stays open until its machine hears of the thread: {err}");
            }
        });
    }

    /// Never kept for a later retry: it acts on what the user sees right now.
    async fn directory_command(
        &self,
        machine_id: &str,
        action: DirectoryAction,
    ) -> Result<ActionOutcome, EngineError> {
        if self.inner.data.lock().unwrap_or_else(|e| e.into_inner()).mode != EngineMode::Live {
            return Err(EngineError::CommandRejected("unsupported".into()));
        }
        let expires_at = now_ms() + DIRECTORY_COMMAND_TTL_MS;
        let timeout = match action {
            DirectoryAction::Clone { .. } => CLONE_TIMEOUT,
            _ => COMMAND_ACK_TIMEOUT,
        };
        let payload = match action {
            DirectoryAction::Browse { folder, child } => {
                let mut payload = json!({ "op": "project_folders", "expiresAt": expires_at });
                if let Some(folder) = folder {
                    payload["folder"] = json!(folder);
                    match child {
                        Some(child) => payload["child"] = json!(child),
                        None => payload["next"] = json!(true),
                    }
                }
                let (_, body) = self
                    .send_live_command_within(machine_id, &payload, false, timeout)
                    .await?;
                let page = body.get("projectFolders").cloned();
                return page.map(ActionOutcome::Folders).ok_or_else(|| {
                    EngineError::CommandRejected("daemon ACK missing projectFolders".into())
                });
            }
            DirectoryAction::Register { folder } => {
                json!({ "op": "project_folder_add", "folder": folder, "expiresAt": expires_at })
            }
            DirectoryAction::RegisterDiscovered { candidate } => {
                json!({ "op": "project_add", "candidate": candidate })
            }
            DirectoryAction::Clone {
                folder,
                remote,
                name,
            } => json!({
                "op": "project_clone",
                "folder": folder,
                "remote": remote,
                "name": name,
                "expiresAt": expires_at,
            }),
        };
        let (_, body) = self
            .send_live_command_within(machine_id, &payload, false, timeout)
            .await?;
        let project_id = body.get("project").and_then(Value::as_str);
        project_id
            .map(|id| ActionOutcome::ProjectRegistered {
                project_id: id.to_owned(),
            })
            .ok_or_else(|| EngineError::CommandRejected("daemon ACK missing project".into()))
    }

    /// Never kept for a later retry: it shows the folder as it is now.
    /// The command names what the user sees now, so it is never sent again. One without an answer is a `timeout`.
    async fn github_command(&self, thread_id: &str, command: &Value) -> Result<Value, EngineError> {
        let timeout = command["op"].as_str().and_then(github_command_timeout);
        let Some(timeout) = timeout.filter(|_| command["thread"] == thread_id) else {
            return Err(EngineError::InvalidInput("not a GitHub command of this thread".into()));
        };
        let machine_id = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let detail =
                d.thread_details.get(thread_id).ok_or_else(|| EngineError::ThreadNotFound(thread_id.to_owned()))?;
            if d.mode != EngineMode::Live {
                return Err(EngineError::CommandRejected("unsupported_op".into()));
            }
            let machine_id = detail.summary.machine_id.clone();
            if !d.state.machines.iter().any(|machine| machine.id == machine_id && machine.online) {
                return Err(EngineError::CommandRejected("target_offline".into()));
            }
            machine_id
        };
        match self.send_live_command_within(&machine_id, command, false, timeout).await {
            Ok((_, answer)) => Ok(answer),
            Err(EngineError::Relay(RelayError::Transport(_))) => Err(EngineError::CommandRejected("timeout".into())),
            Err(error) => Err(error),
        }
    }

    async fn read_workspace(
        &self,
        thread_id: &str,
        path: Option<String>,
        base: Option<String>,
    ) -> Result<ActionOutcome, EngineError> {
        let (mode, machine_id) = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let detail = guard
                .thread_details
                .get(thread_id)
                .ok_or_else(|| EngineError::ThreadNotFound(thread_id.to_owned()))?;
            (guard.mode, detail.summary.machine_id.clone())
        };
        if mode != EngineMode::Live {
            return Err(EngineError::CommandRejected("unsupported".into()));
        }
        let payload = match path {
            Some(path) => {
                let base = base.as_deref().unwrap_or("HEAD");
                json!({ "op": "git.diff", "thread": thread_id, "path": path, "base": base })
            }
            None => json!({ "op": "git.status", "thread": thread_id }),
        };
        let (_, body) = self
            .send_live_command_within(&machine_id, &payload, false, COMMAND_ACK_TIMEOUT)
            .await?;
        Ok(ActionOutcome::Workspace(body))
    }

    /// Reads a file of a message from the storage of the account, or from the machine that has the
    /// thread. That machine is asked first when it is this computer, which needs no server. The refusal's
    /// code says why there is none.
    async fn read_attachment(
        &self,
        thread_id: &str,
        item_id: &str,
        attachment_id: &str,
    ) -> Result<ActionOutcome, EngineError> {
        let refused = |code: &str| EngineError::CommandRejected(code.to_owned());
        let (entry, machine) = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let detail = guard
                .thread_details
                .get(thread_id)
                .ok_or_else(|| EngineError::ThreadNotFound(thread_id.to_owned()))?;
            let entry = detail
                .attachment_refs
                .get(item_id)
                .and_then(|files| files.iter().find(|file| file["id"] == attachment_id))
                .cloned()
                .ok_or_else(|| refused("attachment_not_synced"))?;
            let machine = guard
                .state
                .machines
                .iter()
                .find(|machine| machine.id == detail.summary.machine_id)
                .filter(|machine| machine.reported.as_ref().is_some_and(|row| row["attachmentRead"] == true))
                .map(|machine| (machine.online, machine.is_local));
            (entry, machine)
        };
        let picture = |bytes| Ok(ActionOutcome::ProjectFile { format: "blob".into(), bytes, truncated: false });
        let size = entry["size"].as_u64().and_then(|size| usize::try_from(size).ok()).unwrap_or(0);
        let path = format!("{item_id}/{attachment_id}");
        let ask = || async {
            match self.read_file_of_thread(thread_id, "fs.readAttachment", FILE_BLOB_LIMIT, path.clone()).await {
                Ok(ActionOutcome::ProjectFile { bytes, .. }) if bytes.len() == size => Ok(bytes),
                Ok(_) => Err("invalid".to_owned()),
                Err(EngineError::CommandRejected(code)) => Err(code),
                Err(_) => Err("unavailable".to_owned()),
            }
        };
        let mut answer = None;
        if machine == Some((true, true)) {
            match ask().await {
                Ok(bytes) => return picture(bytes),
                Err(code) => answer = Some(code),
            }
        }
        let missing = match self.read_stored_attachment(thread_id, &entry, size).await {
            Ok(bytes) => return picture(bytes),
            Err(EngineError::CommandRejected(code)) => code,
            Err(other) => return Err(other),
        };
        if missing == "unsupported_storage" {
            return Err(refused(&missing));
        }
        let writer_local = entry["writerLocal"] == true;
        let Some((online, _)) = machine else {
            return Err(refused(if writer_local { "attachment_writer_local" } else { &missing }));
        };
        if online {
            if answer.is_none() {
                match ask().await {
                    Ok(bytes) => return picture(bytes),
                    Err(code) => answer = Some(code),
                }
            }
            return Err(refused(match answer.as_deref() {
                Some("not_found") if writer_local => "attachment_expired",
                Some("not_found") => &missing,
                _ => "attachment_not_synced",
            }));
        }
        let old = entry["at"].as_i64().is_some_and(|at| now_ms() - at > STORED_FILE_KEPT_MS);
        Err(refused(match missing.as_str() {
            "storage_unavailable" => "attachment_waits_without_storage",
            "attachment_corrupted" => &missing,
            "attachment_expired" if old && !writer_local => &missing,
            "attachment_not_synced" if !writer_local => &missing,
            _ => "attachment_waits_for_machine",
        }))
    }

    async fn read_stored_attachment(
        &self,
        thread_id: &str,
        entry: &Value,
        size: usize,
    ) -> Result<Vec<u8>, EngineError> {
        let refused = |code: &str| EngineError::CommandRejected(code.to_owned());
        let storage_id = entry["storageId"].as_str().map(str::to_owned);
        if storage_id.is_none() && !entry["storageId"].is_null() {
            return Err(refused("unsupported_storage"));
        }
        let reference = BlobReference {
            blob: entry["blob"].as_str().unwrap_or_default().to_owned(),
            file_key: entry["fileKey"].as_str().unwrap_or_default().to_owned(),
            size,
            storage_id,
        };
        if !is_blob_id(&reference.blob) {
            return Err(refused("attachment_corrupted"));
        }
        self.download_blob(thread_id, &reference).await.map_err(|error| match error {
            EngineError::ArtifactLoad { code, .. } => refused(match code.as_str() {
                "not_found" => "attachment_expired",
                "integrity" | "too_large" => "attachment_corrupted",
                "unsupported" => "unsupported_storage",
                "storage_unavailable" => "storage_unavailable",
                _ => "attachment_not_synced",
            }),
            other => other,
        })
    }

    async fn read_project_file(
        &self,
        thread_id: &str,
        path: String,
        list: bool,
        whole: bool,
    ) -> Result<ActionOutcome, EngineError> {
        let (op, limit) = if list {
            ("fs.listTree", 4 * 1024 * 1024)
        } else if whole {
            ("fs.readBlob", FILE_BLOB_LIMIT)
        } else {
            ("fs.readFile", 1024 * 1024)
        };
        self.read_file_of_thread(thread_id, op, limit, path).await
    }

    async fn read_file_of_thread(
        &self,
        thread_id: &str,
        op: &str,
        limit: usize,
        path: String,
    ) -> Result<ActionOutcome, EngineError> {
        let (machine_id, epoch) = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let detail = guard
                .thread_details
                .get(thread_id)
                .ok_or_else(|| EngineError::ThreadNotFound(thread_id.to_owned()))?;
            if guard.mode != EngineMode::Live {
                return Err(EngineError::CommandRejected("unsupported".into()));
            }
            let epoch = guard
                .keyring
                .as_ref()
                .and_then(|keys| keys.thread_epoch(thread_id))
                .ok_or_else(|| EngineError::CommandRejected("not_found".into()))?;
            (detail.summary.machine_id.clone(), epoch)
        };
        let payload = json!({ "op": op, "thread": thread_id, "epoch": epoch, "path": path });
        let (_, body) = self
            .send_live_command_expecting(
                &machine_id,
                &payload,
                false,
                COMMAND_ACK_TIMEOUT,
                Some(FileReply { limit, ..Default::default() }),
            )
            .await?;
        let bytes = body["file"]["data"]
            .as_str()
            .and_then(|data| URL_SAFE_NO_PAD.decode(data).ok())
            .unwrap_or_default();
        Ok(ActionOutcome::ProjectFile {
            format: body["blob"]["format"].as_str().unwrap_or_default().to_owned(),
            bytes,
            truncated: body["file"]["truncated"] == true,
        })
    }

    async fn send_live_command_and_await_ack_opts(
        &self,
        target_machine_id: &str,
        payload: &Value,
        persist_outbox: bool,
    ) -> Result<(String, Value), EngineError> {
        self.send_live_command_within(
            target_machine_id,
            payload,
            persist_outbox,
            COMMAND_ACK_TIMEOUT,
        )
        .await
    }

    async fn send_live_command_within(
        &self,
        target_machine_id: &str,
        payload: &Value,
        persist_outbox: bool,
        ack_timeout: Duration,
    ) -> Result<(String, Value), EngineError> {
        self.send_live_command_expecting(target_machine_id, payload, persist_outbox, ack_timeout, None)
            .await
    }

    async fn send_live_command_expecting(
        &self,
        target_machine_id: &str,
        payload: &Value,
        persist_outbox: bool,
        ack_timeout: Duration,
        file: Option<FileReply>,
    ) -> Result<(String, Value), EngineError> {
        let cmd_id = format!("cmd_{}", b64u(&bosun_crypto::random_bytes::<18>()));
        let (tx, rx) = oneshot::channel::<Result<Value, CommandFailure>>();
        let (identity, box_pk, relay_handle, checkpoint) = {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if guard.local_device_revoked {
                return Err(EngineError::DeviceRevoked(guard.identity.device.clone()));
            }
            if guard.state.connection_state != ConnectionState::Connected {
                return Err(EngineError::Relay(RelayError::Closed));
            }
            let relay_handle = guard
                .relay_handle
                .clone()
                .ok_or(EngineError::Relay(RelayError::Closed))?;
            let box_pk = active_machine_box_key(&guard, target_machine_id)?;
            let checkpoint = guard
                .device_list
                .as_ref()
                .and_then(|l| l.checkpoint().ok());
            guard.pending_cmd_acks.insert(
                cmd_id.clone(),
                PendingCommand {
                    on_stored: ON_STORED.try_with(Arc::clone).ok(),
                    waiter: tx,
                    resend: None,
                    created: std::time::Instant::now(),
                    file,
                },
            );
            (guard.identity.clone(), box_pk, relay_handle, checkpoint)
        };
        // A command outside the outbox ends with whoever waits for it.
        let _forget = (!persist_outbox).then(|| {
            OnDrop(|| {
                let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                guard.pending_cmd_acks.remove(&cmd_id);
            })
        });
        let cleanup_failed = |cmd_id: &str| {
            {
                let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                guard.pending_cmd_acks.remove(cmd_id);
            }
            if persist_outbox
                && let Ok(store_guard) = self.inner.store.lock()
                && let Some(store) = store_guard.as_ref()
            {
                let _ = store.acknowledge_command(cmd_id);
            }
        };
        let env_res = match checkpoint.as_ref() {
            Some(ckpt) => build_signed_command_with_checkpoint(
                &identity,
                target_machine_id,
                &box_pk,
                &cmd_id,
                payload,
                ckpt,
            ),
            None => build_signed_command(&identity, target_machine_id, &box_pk, &cmd_id, payload),
        };
        let envelope = match env_res {
            Ok(env) => env,
            Err(err) => {
                cleanup_failed(&cmd_id);
                return Err(EngineError::Relay(err));
            }
        };
        if persist_outbox {
            let store_guard = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(store) = store_guard.as_ref() {
                store.enqueue_command(&cmd_id, payload)?;
            }
        }
        if persist_outbox {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(pending) = guard.pending_cmd_acks.get_mut(&cmd_id) {
                pending.resend = serde_json::to_value(&envelope).ok();
            }
        }
        if let Err(err) = relay_handle.submit_command(&envelope).await {
            cleanup_failed(&cmd_id);
            return Err(EngineError::Relay(err));
        }

        match tokio::time::timeout(ack_timeout, rx).await {
            Ok(Ok(Ok(result_body))) => Ok((cmd_id.clone(), result_body)),
            Ok(Ok(Err(failure))) => {
                cleanup_failed(&cmd_id);
                Err(match failure {
                    CommandFailure::Rejected(reason) => EngineError::CommandRejected(reason),
                    CommandFailure::Refused { code, retry_at, detail } => {
                        EngineError::CommandRefused { code, retry_at, detail }
                    }
                    CommandFailure::Moved { code, to } => EngineError::ThreadMoved { code, to },
                    CommandFailure::Unknown => EngineError::DeliveryUnknown,
                })
            }
            Ok(Err(_)) => {
                cleanup_failed(&cmd_id);
                Err(EngineError::Relay(RelayError::Closed))
            }
            Err(_) if persist_outbox => {
                cleanup_failed(&cmd_id);
                Err(EngineError::DeliveryUnknown)
            }
            Err(_) => {
                cleanup_failed(&cmd_id);
                Err(EngineError::Relay(RelayError::Transport(format!(
                    "Timed out waiting for daemon command_result for {cmd_id}"
                ))))
            }
        }
    }

    fn spawn_demo_stream(&self, thread_id: String, prompt: String) {
        let engine = self.clone();
        let tid = thread_id.clone();
        let handle = tokio::spawn(async move {
            let chunks = [
                format!("Acknowledged your request (`{}`).\n\n", prompt.chars().take(48).collect::<String>()),
                "Inspecting workspace symbols and running local checks... ".to_owned(),
                "All core invariants verified cleanly with zero warnings.".to_owned(),
            ];
            let mut accumulated = String::new();
            for chunk in chunks {
                tokio::time::sleep(Duration::from_millis(18)).await;
                accumulated.push_str(&chunk);
                let _ = engine.mutate(|d| {
                    if let Some(detail) = d.thread_details.get_mut(&tid) {
                        detail.streaming_text = Some(accumulated.clone());
                        sync_selected_if_matches(d, &tid);
                    }
                    Ok(())
                });
            }
            tokio::time::sleep(Duration::from_millis(12)).await;
            let _ = engine.mutate(|d| {
                d.active_stream_tasks.remove(&tid);
                if let Some(detail) = d.thread_details.get_mut(&tid) {
                    let ts = now_ms();
                    detail.is_running = false;
                    detail.streaming_text = None;
                    detail.streaming_reasoning = None;
                    detail.timeline.push(TimelineItemView::AssistantMessage {
                        id: format!("itm_asst_{}", Uuid::new_v4().simple()),
                        markdown: accumulated.clone(),
                        streaming: false,
                        interrupted: false,
                        model: Some(detail.summary.model.clone()),
                        ts_ms: ts,
                    });
                    detail.summary.updated_at_ms = ts;
                    detail.summary.preview = accumulated.chars().take(90).collect();
                    if let Some(summary) = d.state.threads.iter_mut().find(|t| t.id == tid) {
                        summary.updated_at_ms = ts;
                        summary.preview = accumulated.chars().take(90).collect();
                    }
                    recompute_attention(&mut d.state, &d.thread_details);
                    sync_selected_if_matches(d, &tid);
                }
                if !d.thread_details.values().any(|t| t.is_running) {
                    let _ = power::set_keep_awake(false);
                }
                Ok(())
            });
        });

        let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.active_stream_tasks.insert(thread_id, handle) {
            prev.abort();
        }
    }

    /// Drops what only counts for the connection that just ended.
    fn connection_lost(&self, d: &mut EngineData) {
        d.state.server_away = false;
        // Dropping the senders fails every waiting upload with `offline`.
        d.pending_blob_exchanges.clear();
        d.devs_synced = false;
        d.subscribed_threads.clear();
        d.caught_up_threads.clear();
        d.thread_meta_subs.clear();
        d.last_devs_after = None;
        d.last_grants_after = None;
        d.last_discs_after = None;
        d.ended.disconnected();
        d.snapshots.disconnected();
        for pending in &mut d.pending_outbound_meta {
            pending.in_flight_digest = None;
        }
        // Clear ephemeral live streaming state on disconnect so reconnect catch-up
        // restores cleanly from authoritative persisted records without stale fragments.
        clear_all_ephemeral_streams(d);
        // The relay may already hold a command from the outbox, so it stays pending and is sent
        // again under the same id after the reconnect.
        let (kept, failed): (HashMap<_, _>, HashMap<_, _>) =
            std::mem::take(&mut d.pending_cmd_acks)
                .into_iter()
                .partition(|(_, pending)| pending.resend.is_some());
        d.pending_cmd_acks = kept;
        for (cmd_id, pending) in failed {
            if let Ok(store_guard) = self.inner.store.lock()
                && let Some(store) = store_guard.as_ref()
            {
                let _ = store.acknowledge_command(&cmd_id);
            }
            let _ = pending
                .waiter
                .send(Err(CommandFailure::Rejected("disconnected".into())));
        }
    }

    /// `from` is the connection that the event came from. One that was replaced, for example by a sign-in to
    /// another server, can still report that it failed. That says nothing about the connection in use.
    fn handle_relay_event(&self, from: &RelayHandle, event: RelayEvent) {
        if let RelayEvent::Message(message) = &event
            && self.take_direct(from, message)
        {
            return;
        }
        let mut outbound: Vec<(RelayHandle, OutboundSyncAction)> = Vec::new();
        let mut hydrate_local_wakes: Option<String> = None;
        let mut trigger_local_reconcile = false;
        let mut save_grants_later = false;
        let mut lend_identity = false;
        let mut finish_removal = None;
        let mut local_removed = false;
        let _ = self.mutate(|d| {
            if !d.relay_handle.as_ref().is_some_and(|current| current.is_same(from)) {
                return Ok(());
            }
            retry_deferred_meta(d, &self.inner.store, false);
            match event {
                RelayEvent::Connecting { attempt } => {
                    d.state.connection_state = if attempt <= 1 {
                        ConnectionState::Connecting
                    } else {
                        ConnectionState::Reconnecting {
                            attempt,
                            next_retry_ms: 0,
                        }
                    };
                }
                RelayEvent::Connected {
                    online,
                    meta_resume,
                    thread_delete,
                    stores_files,
                    server_away,
                    ..
                } => {
                    d.state.connection_state = ConnectionState::Connected;
                    d.state.server_away = server_away;
                    d.relay_supports_meta_resume = meta_resume;
                    d.relay_thread_delete = thread_delete;
                    d.relay_stores_files = stores_files;
                    d.state.settings.thread_deletion = thread_delete;
                    // Replies to exchanges of the previous socket can never arrive.
                    d.pending_blob_exchanges.clear();
                    d.devs_synced = false;
                    d.online_devices = online.into_iter().collect();
                    d.subscribed_threads.clear();
                    d.caught_up_threads.clear();
                    d.thread_meta_subs.clear();
                    d.last_grants_after = None;
                    d.last_discs_after = None;
                    d.ended.disconnected();
                    d.snapshots.disconnected();
                    for pending in &mut d.pending_outbound_meta {
                        pending.in_flight_digest = None;
                    }
                    for machine in &mut d.state.machines {
                        machine.online = d.online_devices.contains(&machine.id);
                    }
                    for sub in &mut d.state.subtasks {
                        if !sub.machine_id.is_empty() {
                            sub.machine_online = d.online_devices.contains(&sub.machine_id);
                        }
                    }
                    if let Some(rh) = d.relay_handle.clone() {
                        let account_id = active_account_id(d);
                        let dev_after = d
                            .device_list
                            .as_ref()
                            .and_then(|l| l.head())
                            .map(|(s, _)| s)
                            .unwrap_or(0);
                        d.last_devs_after = Some(dev_after);
                        if !account_id.is_empty() {
                            outbound.push((
                                rh,
                                OutboundSyncAction::RequestDevs {
                                    account: account_id,
                                    after: dev_after,
                                },
                            ));
                        }
                    }
                }
                RelayEvent::Disconnected { next_retry_ms, .. } => {
                    d.state.connection_state = ConnectionState::Reconnecting {
                        attempt: 1,
                        next_retry_ms,
                    };
                    self.connection_lost(d);
                }
                RelayEvent::Refused { code } => {
                    d.state.connection_state = ConnectionState::Disconnected;
                    d.local_device_revoked = d.local_device_revoked || code == "revoked";
                    d.state.account_refusal = Some(code.to_owned());
                    d.machine_invite = None;
                    if let Some(relay) = d.relay_handle.take() {
                        relay.close();
                    }
                    self.connection_lost(d);
                }
                RelayEvent::Message(msg) => match msg {
                    RelayWireMessage::Devs { entries, .. } => {
                        if !entries.is_empty() {
                            apply_verified_dev_entries(d, entries, &self.inner.store);
                            let unlocked = drain_verified_grants(d, &self.inner.store);
                            drain_verified_discoveries(d, &self.inner.store);
                            drain_verified_records(d, &self.inner.store);
                            retry_deferred_meta(d, &self.inner.store, true);
                            queue_thread_subscriptions(d, unlocked, &mut outbound);
                            local_removed = local_machine::takes_removal(d);
                            if d.devs_synced {
                                ended_threads::follow_removed_writers(d, &mut outbound);
                                finish_removal = device_removal::help_after(d, false);
                            }
                        }
                    }
                    RelayWireMessage::DevsEnd {
                        account,
                        after,
                        next,
                        more,
                        ..
                    } => {
                        let prev_after = d.last_devs_after.unwrap_or(after);
                        if more {
                            if next > prev_after {
                                d.last_devs_after = Some(next);
                                if let Some(rh) = d.relay_handle.clone() {
                                    let acc = if account.is_empty() {
                                        active_account_id(d)
                                    } else {
                                        account
                                    };
                                    outbound.push((
                                        rh,
                                        OutboundSyncAction::RequestDevs {
                                            account: acc,
                                            after: next,
                                        },
                                    ));
                                }
                            } else {
                                push_toast(
                                    &mut d.state,
                                    NoticeTone::Warning,
                                    "设备列表分页游标未前进，已停止继续拉取".into(),
                                    Some(format!("after={prev_after}, next={next}")),
                                );
                            }
                        } else {
                            d.devs_synced = true;
                            ended_threads::request_deletions(d, &self.inner.store, &mut outbound);
                            let unlocked = drain_verified_grants(d, &self.inner.store);
                            drain_verified_discoveries(d, &self.inner.store);
                            drain_verified_records(d, &self.inner.store);
                            retry_deferred_meta(d, &self.inner.store, true);
                            queue_thread_subscriptions(d, unlocked, &mut outbound);

                            if let Some(rh) = d.relay_handle.clone() {
                                let acc = if account.is_empty() {
                                    active_account_id(d)
                                } else {
                                    account
                                };
                                d.last_grants_after = Some(d.grant_cursor);
                                outbound.push((
                                    rh.clone(),
                                    OutboundSyncAction::RequestGrants {
                                        after: d.grant_cursor,
                                    },
                                ));
                                if !acc.is_empty() {
                                    d.last_discs_after = Some(String::new());
                                    outbound.push((
                                        rh,
                                        OutboundSyncAction::RequestDiscs {
                                            account: acc,
                                            after: None,
                                        },
                                    ));
                                }
                                device_profiles::request(d, &mut outbound);
                            }
                            if let Some(kr) = d.keyring.as_ref() {
                                let mut known = kr.known_threads();
                                // The relay connection asks for the last one first.
                                let updated: HashMap<_, _> =
                                    d.state.threads.iter().map(|thread| (&thread.id, thread.updated_at_ms)).collect();
                                known.sort_by_key(|thread| updated.get(thread).copied().unwrap_or(i64::MAX));
                                if let (Some(relay), Some(selected)) = (&d.relay_handle, &d.state.selected_thread_id) {
                                    outbound.push((
                                        relay.clone(),
                                        OutboundSyncAction::OpenThread { thread_id: selected.clone() },
                                    ));
                                }
                                queue_thread_subscriptions(d, known, &mut outbound);
                            }
                            if let Some(rh) = d.relay_handle.clone() {
                                let mut commands: Vec<_> = d.pending_cmd_acks.values().collect();
                                commands.sort_by_key(|pending| pending.created);
                                for envelope in
                                    commands.into_iter().filter_map(|pending| pending.resend.clone())
                                {
                                    outbound.push((
                                        rh.clone(),
                                        OutboundSyncAction::ResendCommand { envelope },
                                    ));
                                }
                            }
                            if d.local_machine_auto_provision
                                && !d.local_device_revoked
                                && !d.local_machine_reconcile_in_flight
                                && let AuthState::SignedIn { ref account_id, .. } = d.state.auth_state
                            {
                                let key = (account_id.clone(), d.state.settings.relay_url.clone());
                                if d.local_machine_reconciled_key.as_ref() != Some(&key) {
                                    trigger_local_reconcile = true;
                                }
                            }
                        }
                    }
                    RelayWireMessage::Grants { grants, .. } => {
                        if !grants.is_empty() {
                            for g in grants {
                                if d.pending_grants.len() < 4096 {
                                    d.pending_grants.push(g);
                                }
                            }
                            let unlocked = drain_verified_grants(d, &self.inner.store);
                            drain_verified_discoveries(d, &self.inner.store);
                            drain_verified_records(d, &self.inner.store);
                            retry_deferred_meta(d, &self.inner.store, true);
                            queue_thread_subscriptions(d, unlocked, &mut outbound);
                            device_profiles::settle(d, &self.inner.store, &mut outbound);
                            save_grants_later = d.grants_unsaved && !std::mem::replace(&mut d.grants_save_due, true);
                        }
                    }
                    RelayWireMessage::GrantsEnd { next, more, .. } => {
                        let prev_after = d.last_grants_after.unwrap_or(d.grant_cursor);
                        save_grants(d, &self.inner.store);
                        if next > d.grant_cursor {
                            d.grant_cursor = next;
                            persist_grant_cursor(d, &self.inner.store);
                        }
                        if more {
                            if next > prev_after {
                                d.last_grants_after = Some(next);
                                if let Some(rh) = d.relay_handle.clone() {
                                    outbound.push((
                                        rh,
                                        OutboundSyncAction::RequestGrants { after: next },
                                    ));
                                }
                            } else {
                                push_toast(
                                    &mut d.state,
                                    NoticeTone::Warning,
                                    "授权分页游标未前进，已停止继续拉取".into(),
                                    Some(format!("after={prev_after}, next={next}")),
                                );
                            }
                        } else {
                            let unlocked = drain_verified_grants(d, &self.inner.store);
                            drain_verified_discoveries(d, &self.inner.store);
                            drain_verified_records(d, &self.inner.store);
                            retry_deferred_meta(d, &self.inner.store, true);
                            queue_thread_subscriptions(d, unlocked, &mut outbound);
                            device_profiles::settle(d, &self.inner.store, &mut outbound);
                            finish_removal = device_removal::help_after(d, true);
                        }
                    }
                    RelayWireMessage::Discovery { envelope } => {
                        if d.pending_discoveries.len() < 1024 {
                            d.pending_discoveries.push(envelope);
                        }
                        drain_verified_discoveries(d, &self.inner.store);
                    }
                    RelayWireMessage::DiscsEnd {
                        account,
                        next,
                        more,
                        ..
                    } => {
                        if more {
                            let advances = !next.is_empty()
                                && d.last_discs_after
                                    .as_deref()
                                    .is_none_or(|prev| next.as_str() > prev);
                            if advances {
                                d.last_discs_after = Some(next.clone());
                                if let Some(rh) = d.relay_handle.clone() {
                                    let acc = if account.is_empty() {
                                        active_account_id(d)
                                    } else {
                                        account
                                    };
                                    outbound.push((
                                        rh,
                                        OutboundSyncAction::RequestDiscs {
                                            account: acc,
                                            after: Some(next),
                                        },
                                    ));
                                }
                            } else {
                                push_toast(
                                    &mut d.state,
                                    NoticeTone::Warning,
                                    "机器发现分页游标未前进，已停止继续拉取".into(),
                                    Some(format!("next={next}")),
                                );
                            }
                        } else if let Some(ref local_dev) = d.local_direct_daemon_device
                            && d.online_devices.contains(local_dev)
                        {
                            hydrate_local_wakes = Some(local_dev.clone());
                        }
                    }
                    RelayWireMessage::Record {
                        thread, envelope, ..
                    } => {
                        if !ended_threads::collect_record(d, &thread, &envelope)
                            && !snapshots::take_record(self, d, &thread, &envelope, &mut outbound)
                        {
                            d.pending_records.add(thread.clone(), envelope);
                            drain_thread_records(d, &self.inner.store, &thread);
                        }
                    }
                    RelayWireMessage::PageEnd { thread, epoch, more } => {
                        // Note: `apps/account` sends all catch-up pages automatically on a single
                        // `sub` (re-subbing on `more: true` would cancel its ongoing catch-up).
                        // When `more == false` and relay doesn't use `metaResume`, thread is live
                        // for outbound metadata publishing.
                        if !more {
                            if d.subscribed_threads.contains(&thread) {
                                d.caught_up_threads.insert(thread.clone());
                            }
                            ended_threads::finish_read(d, &self.inner.store, &thread, &mut outbound);
                        }
                        snapshots::page_end(d, &thread, epoch, more, &mut outbound);
                        if !more && !d.relay_supports_meta_resume {
                            flush_pending_meta_for_thread(
                                d,
                                &self.inner.store,
                                &thread,
                                &mut outbound,
                            );
                        }
                    }
                    RelayWireMessage::Frame { thread, envelope } => {
                        handle_verified_frame(d, &self.inner.store, &thread, &envelope);
                    }
                    RelayWireMessage::Meta {
                        thread,
                        envelope,
                        raw,
                    } => {
                        handle_verified_meta_envelope(
                            d,
                            &self.inner.store,
                            &thread,
                            &envelope,
                            &raw,
                        );
                    }
                    RelayWireMessage::MetaPageEnd {
                        thread, id, next, ..
                    } => {
                        handle_meta_page_end(
                            d,
                            &self.inner.store,
                            &thread,
                            &id,
                            next,
                            &mut outbound,
                        );
                    }
                    RelayWireMessage::MetaLive { thread, id, meta } => {
                        handle_meta_live(
                            d,
                            &self.inner.store,
                            &thread,
                            &id,
                            meta,
                            &mut outbound,
                        );
                    }
                    RelayWireMessage::MetaStored {
                        thread,
                        digest,
                        ..
                    } => {
                        clear_in_flight_meta_digest(d, &self.inner.store, &thread, &digest);
                    }
                    RelayWireMessage::MetaRejected {
                        thread,
                        digest,
                        reason,
                        ..
                    } => {
                        handle_meta_rejected(
                            d,
                            &self.inner.store,
                            &thread,
                            &digest,
                            &reason,
                            &mut outbound,
                        );
                    }
                    RelayWireMessage::MetaResetRequired { thread, .. } => {
                        reset_thread_meta_cursor_and_resub(
                            d,
                            &self.inner.store,
                            &thread,
                            &mut outbound,
                        );
                    }
                    RelayWireMessage::Command { envelope } => {
                        if let Ok(env) = serde_json::from_value::<CommandEnvelope>(envelope) {
                            if let Some(rh) = d.relay_handle.clone() {
                                let ack_id = env.id.clone();
                                let ack_from = env.from.clone();
                                tokio::spawn(async move {
                                    let _ = rh.acknowledge_from(ack_id, Some(ack_from)).await;
                                });
                            }
                            let sender_sign_pk = match d
                                .device_list
                                .as_ref()
                                .filter(|l| l.head().is_some())
                            {
                                Some(list) => list
                                    .require_active(&env.from, Some(DeviceRole::Machine))
                                    .ok()
                                    .map(|info| info.sign),
                                None => d.machine_sign_pks.get(&env.from).copied(),
                            };
                            let body = sender_sign_pk
                                .and_then(|pk| open_signed_command(&env, &pk, &d.identity).ok())
                                .and_then(|body| accept_file_reply(d, body));
                            if let Some(body) = body
                                && body.get("op").and_then(Value::as_str) == Some("command_result")
                                && let Some(reply_to) =
                                    body.get("replyTo").and_then(Value::as_str)
                            {
                                if let Ok(store_guard) = self.inner.store.lock()
                                    && let Some(store) = store_guard.as_ref()
                                {
                                    let _ = store.acknowledge_command(reply_to);
                                }
                                if let Some(pending) = d.pending_cmd_acks.remove(reply_to) {
                                    let outcome = body.get("outcome").and_then(Value::as_str);
                                    // A directory that is already registered comes back as a
                                    // rejection that names its project.
                                    let registered = body.get("reason").and_then(Value::as_str)
                                        == Some("duplicate")
                                        && body.get("project").is_some_and(Value::is_string);
                                    let result = match outcome {
                                        _ if registered => Ok(body),
                                        Some("accepted") => Ok(body),
                                        Some("indeterminate") => Err(CommandFailure::Unknown),
                                        _ => Err(rejection(&body)),
                                    };
                                    let _ = pending.waiter.send(result);
                                }
                            }
                        }
                    }
                    RelayWireMessage::Presence { device, online } => {
                        if online {
                            d.online_devices.insert(device.clone());
                            if d.local_direct_daemon_device.as_deref() == Some(device.as_str()) {
                                hydrate_local_wakes = Some(device.clone());
                            }
                            // It may have started again, without the keys to answer sign-ins with.
                            lend_identity |= d.local_machine_device_id.as_deref() == Some(device.as_str());
                        } else {
                            d.online_devices.remove(&device);
                        }
                        if let Some(m) = d.state.machines.iter_mut().find(|m| m.id == device) {
                            m.online = online;
                            m.last_seen_ms = now_ms();
                        }
                        for sub in &mut d.state.subtasks {
                            if sub.machine_id == device {
                                sub.machine_online = online;
                            }
                        }
                    }
                    RelayWireMessage::JoinAnnounce {
                        rv,
                        device,
                        role,
                        expires_at,
                    } => {
                        self.answer_sign_in(d, rv, device, role, expires_at);
                    }
                    RelayWireMessage::CmdAck { id, accepted, .. } => {
                        if accepted
                            && let Some(on_stored) = d.pending_cmd_acks.get_mut(&id).and_then(|pending| pending.on_stored.take())
                        {
                            on_stored();
                        }
                        if accepted
                            && let Ok(store_guard) = self.inner.store.lock()
                            && let Some(store) = store_guard.as_ref()
                        {
                            let _ = store.acknowledge_command(&id);
                        }
                    }
                    RelayWireMessage::Unknown(raw)
                        if raw["t"] == "thread_deleted" || raw["t"] == "thread_deletions_page" =>
                    {
                        ended_threads::handle_deletion(d, &self.inner.store, &raw, &mut outbound);
                    }
                    RelayWireMessage::Unknown(raw) if raw["t"] == "acct" || raw["t"] == "accts_end" => {
                        device_profiles::receive(d, &self.inner.store, raw, &mut outbound);
                    }
                    RelayWireMessage::BlobReply(reply) => {
                        if let Some(waiter) = reply
                            .get("id")
                            .and_then(Value::as_str)
                            .and_then(|id| d.pending_blob_exchanges.remove(id))
                        {
                            let _ = waiter.send(reply);
                        }
                    }
                    // A relay before 0.1.8 without blob storage answers blob requests with an untagged
                    // `unknown_type`: fail the waiting uploads instead of raising a stray toast. One
                    // that has storage means another request.
                    RelayWireMessage::Error { code, id: None, .. }
                        if code == "unknown_type"
                            && !d.relay_stores_files
                            && !d.pending_blob_exchanges.is_empty() =>
                    {
                        for (_, waiter) in d.pending_blob_exchanges.drain() {
                            let _ = waiter.send(json!({
                                "v": 0, "t": "rejected", "code": "storage_unavailable",
                            }));
                        }
                    }
                    RelayWireMessage::Error { code, id: None, .. }
                        if code == "invalid" && snapshots::refused(d, &mut outbound) => {}
                    // The relay refused one command and stored nothing.
                    RelayWireMessage::Error { code, id: Some(id), .. } => {
                        if let Ok(store_guard) = self.inner.store.lock()
                            && let Some(store) = store_guard.as_ref()
                        {
                            let _ = store.acknowledge_command(&id);
                        }
                        if let Some(pending) = d.pending_cmd_acks.remove(&id) {
                            let _ = pending.waiter.send(Err(CommandFailure::Rejected(code)));
                        }
                    }
                    RelayWireMessage::Error { code, message, id: None } => {
                        push_toast(&mut d.state, NoticeTone::Error, code, Some(message));
                    }
                    _ => {}
                },
            }
            Ok(())
        });

        // One task for the batch, so requests reach the relay in the order they were queued.
        tokio::spawn(send_outbound(outbound));
        if let Some(target_machine) = hydrate_local_wakes {
            let engine = self.clone();
            self.in_background(async move {
                let _ = engine.refresh_wake_jobs_live(Some(target_machine)).await;
            });
        }
        if let Some(delay) = finish_removal {
            self.finish_removal_in(delay);
        }
        if lend_identity {
            self.lend_identity();
        }
        if local_removed {
            self.offer_to_join_again();
        }
        if save_grants_later {
            // The store of an engine that is gone must be free for the next one.
            let inner = Arc::downgrade(&self.inner);
            tokio::spawn(async move {
                tokio::time::sleep(GRANTS_SAVE_EVERY).await;
                let Some(inner) = inner.upgrade() else { return };
                let engine = Self { inner };
                let mut d = engine.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                d.grants_save_due = false;
                save_grants(&mut d, &engine.inner.store);
            });
        }
        if trigger_local_reconcile {
            let engine = self.clone();
            self.in_background(async move {
                engine.finish_leaving_account().await;
                if let Ok(outcome) = engine.reconcile_local_machine_and_offer(false).await {
                    engine.local_machine_checked(&outcome);
                }
            });
        }
        self.stop_retired_artifact_sessions();
    }
}

async fn send_outbound(outbound: Vec<(RelayHandle, OutboundSyncAction)>) {
    for (rh, action) in outbound {
        match action {
            OutboundSyncAction::ResendCommand { envelope } => {
                let _ = rh.submit_command_raw(envelope).await;
            }
            OutboundSyncAction::SendRaw { raw } => {
                let _ = rh.submit_command_raw(raw).await;
            }
            OutboundSyncAction::OpenThread { thread_id } => {
                let _ = rh.open_thread(thread_id).await;
            }
            OutboundSyncAction::RequestDevs { account, after } => {
                let _ = rh.request_devs(account, after).await;
            }
            OutboundSyncAction::RequestGrants { after } => {
                let _ = rh.request_grants(after).await;
            }
            OutboundSyncAction::RequestDiscs { account, after } => {
                let _ = rh.subscribe_discovery_after(account, after).await;
            }
            OutboundSyncAction::SubscribeThread {
                thread_id,
                epoch,
                after,
                meta_resume,
            } => {
                let _ = rh
                    .subscribe_thread_with_meta(thread_id, epoch, after, meta_resume)
                    .await;
            }
            OutboundSyncAction::AckMetaPage {
                thread_id,
                id,
                next,
            } => {
                let _ = rh.acknowledge_meta_page(thread_id, id, next).await;
            }
            OutboundSyncAction::PublishMetaRaw { raw_json } => {
                let _ = rh.submit_meta_raw(raw_json).await;
            }
        }
    }
}

fn active_account_id(d: &EngineData) -> String {
    if let Some(list) = d.device_list.as_ref() {
        return list.account().to_owned();
    }
    match &d.state.auth_state {
        AuthState::SignedIn { account_id, .. } => account_id.clone(),
        AuthState::LocalOnly => d.local_direct_account_id.clone().unwrap_or_default(),
        AuthState::SignedOut => String::new(),
    }
}

fn persist_account_setting(
    store_mutex: &Mutex<Option<LocalStore>>,
    account_id: &str,
    key: &str,
    value: Value,
) {
    if account_id.is_empty() {
        return;
    }
    if let Ok(store_guard) = store_mutex.lock()
        && let Some(store) = store_guard.as_ref()
    {
        let _ = store.set_setting(Some(account_id), key, value);
    }
}

fn prepare_meta_resume_for_thread(
    d: &mut EngineData,
    thread_id: &str,
) -> Option<(String, MetaStreamCursor)> {
    if !d.relay_supports_meta_resume {
        return None;
    }
    let cursor = d
        .thread_meta_cursors
        .get(thread_id)
        .cloned()
        .unwrap_or_else(empty_meta_cursor);
    let sub_id = b64u(&random_bytes::<16>());
    d.thread_meta_subs.insert(
        thread_id.to_owned(),
        ActiveMetaSub {
            id: sub_id.clone(),
            live: false,
            cursor: cursor.clone(),
        },
    );
    Some((sub_id, cursor))
}

fn queue_thread_subscriptions(
    d: &mut EngineData,
    threads: Vec<String>,
    out: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    let Some(rh) = d.relay_handle.clone() else {
        return;
    };
    for thread_id in threads {
        if ended_threads::is_writer_removed(d, &thread_id) {
            ended_threads::follow_removed_writer(d, &thread_id, out);
            continue;
        }
        if thread_id.starts_with("thr_") && d.subscribed_threads.insert(thread_id.clone()) {
            d.caught_up_threads.remove(&thread_id);
            if let Some(request) = snapshots::first_request(d, &thread_id) {
                out.push((rh.clone(), request));
                continue;
            }
            let (epoch, seq) = d
                .thread_record_heads
                .get(&thread_id)
                .map(|(e, s, _, _)| (*e, *s))
                .unwrap_or((0, 0));
            let meta_resume = prepare_meta_resume_for_thread(d, &thread_id);
            out.push((
                rh.clone(),
                OutboundSyncAction::SubscribeThread {
                    thread_id,
                    epoch,
                    after: seq,
                    meta_resume,
                },
            ));
        }
    }
}

/// Stops the live indicators. The buffers stay: deltas missed while offline leave a gap, and the text already
/// shown remains until a snapshot or the durable record replaces it.
fn clear_all_ephemeral_streams(d: &mut EngineData) {
    let tids: Vec<String> = d.thread_streams.keys().cloned().collect();
    for tid in tids {
        if let Some(detail) = d.thread_details.get_mut(&tid) {
            detail.is_running = false;
            detail.streaming_text = None;
            detail.streaming_reasoning = None;
            for item in &mut detail.timeline {
                match item {
                    TimelineItemView::AssistantMessage { streaming, .. }
                    | TimelineItemView::Reasoning { streaming, .. } => {
                        *streaming = false;
                    }
                    _ => {}
                }
            }
        }
        sync_selected_if_matches(d, &tid);
    }
    recompute_attention(&mut d.state, &d.thread_details);
}

/// Strictly verifies incoming `dev` entries through `bosun_protocol::DeviceList::append`
/// (Ed25519 signatures, genesis root, hash-chain continuity, join-proof, revocations).
/// Replayed entries on reconnect that match the already-verified hash at `seq` are skipped idempotently.
fn apply_verified_dev_entries(
    d: &mut EngineData,
    incoming: Vec<Value>,
    store_mutex: &Mutex<Option<LocalStore>>,
) {
    for entry in incoming {
        if d.pending_dev_entries.len() < 4096 {
            d.pending_dev_entries.push(entry);
        }
    }
    if d.device_list.is_none() {
        let configured_acc = match &d.state.auth_state {
            AuthState::SignedIn { account_id, .. } => Some(account_id.as_str()),
            _ => None,
        };
        if let Some(acc) = configured_acc {
            d.device_list = DeviceList::new(acc).ok();
            if d.keyring.is_none() {
                d.keyring = Some(Keyring::new(acc));
            }
        } else if let Some(acc) = d
            .pending_dev_entries
            .iter()
            .find_map(|e| e.get("account").and_then(Value::as_str))
        {
            d.device_list = DeviceList::new(acc).ok();
            if d.keyring.is_none() {
                d.keyring = Some(Keyring::new(acc));
            }
        }
    }
    let Some(list) = d.device_list.as_mut() else {
        return;
    };

    let mut any_appended = false;
    loop {
        let mut progressed = false;
        let mut remaining = Vec::new();
        let batch = std::mem::take(&mut d.pending_dev_entries);
        for entry in batch {
            let seq = entry.get("seq").and_then(Value::as_u64).unwrap_or(0);
            let head_seq = list.head().map(|(s, _)| s).unwrap_or(0);
            if seq > 0 && seq <= head_seq {
                // Reconnect replay: verify exact hash match at `seq` (reject silent tampering) and skip.
                if let (Ok(h), Some(existing)) = (entry_hash(&entry), list.hash_at(seq))
                    && &h == existing
                {
                    continue;
                }
                // Divergent entry at already-applied seq -> drop cleanly (never overwrite verified head).
                continue;
            }
            if seq > head_seq + 1 {
                remaining.push(entry);
                continue;
            }
            if list.append(&entry).is_ok() {
                progressed = true;
                any_appended = true;
            }
        }
        d.pending_dev_entries = remaining;
        if !progressed {
            break;
        }
    }

    // Sync active machine keys & detect local device revocation strictly from verified `DeviceList`.
    if let Some(list) = d.device_list.as_ref() {
        let was_revoked = d.local_device_revoked;
        d.local_device_revoked = list
            .get(&d.identity.device)
            .is_some_and(|info| info.revoked_seq.is_some());
        if d.local_device_revoked {
            d.machine_invite = None;
        }
        if d.local_device_revoked && !was_revoked {
            d.state.account_refusal = Some("revoked".into());
            push_toast(
                &mut d.state,
                NoticeTone::Error,
                "当前设备已被账号撤权".into(),
                Some("已停止发送命令与元数据同步，本地只读记录已保留。".into()),
            );
        }

        let mut verified_sign = HashMap::new();
        let mut verified_box = HashMap::new();
        for entry in list.entries() {
            if let Some(dev_id) = entry.get("device").and_then(Value::as_str)
                && let Ok(info) = list.require_active(dev_id, Some(DeviceRole::Machine))
            {
                verified_sign.insert(info.device.clone(), info.sign);
                verified_box.insert(info.device.clone(), info.box_pub);
            }
        }
        d.machine_sign_pks = verified_sign;
        d.machine_box_pks = verified_box;

        if any_appended {
            let acc = list.account().to_owned();
            let raw_entries = Value::Array(list.entries().to_vec());
            persist_account_setting(store_mutex, &acc, SETTING_SYNC_DEVS, raw_entries);
        }
    }
    ended_threads::mark_removed_machines(d);
}

/// Strictly verifies & decrypts buffered `grant` envelopes via `bosun_protocol::open_grant`
/// and adds verified account/thread keys into `Keyring`. Returns unlocked thread scopes.
/// Buffered grants live in memory only, so the stored cursor must not pass them.
fn persist_grant_cursor(d: &EngineData, store_mutex: &Mutex<Option<LocalStore>>) {
    if d.pending_grants.is_empty() {
        persist_account_setting(
            store_mutex,
            &active_account_id(d),
            SETTING_SYNC_GRANT_CURSOR,
            json!(d.grant_cursor),
        );
    }
}

fn drain_verified_grants(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
) -> Vec<String> {
    let mut unlocked_threads = Vec::new();
    let (Some(list), Some(keyring)) = (d.device_list.as_ref(), d.keyring.as_mut()) else {
        return unlocked_threads;
    };
    if list.head().is_none() {
        return unlocked_threads;
    }

    let mut remaining = Vec::new();
    let mut persisted_changed = false;
    let batch = std::mem::take(&mut d.pending_grants);
    for raw in batch {
        if raw["scope"].as_str().is_some_and(|s| d.ended.is_deleted(s)) {
            continue;
        }
        match open_grant(&raw, list, &d.identity) {
            Ok(opened) => {
                if keyring.add_opened_grant(&opened).is_ok() {
                    let sig = raw.get("sig").and_then(Value::as_str);
                    let already_cached = sig.is_some_and(|s| {
                        d.verified_grant_envelopes
                            .iter()
                            .any(|g| g.get("sig").and_then(Value::as_str) == Some(s))
                    });
                    if !already_cached {
                        d.verified_grant_envelopes.push(raw);
                        persisted_changed = true;
                    }
                    if opened.scope.starts_with("thr_") {
                        unlocked_threads.push(opened.scope.clone());
                    }
                }
            }
            Err(err) if matches!(err.code(), "list_behind" | "unknown_device" | "unknown_key") => {
                remaining.push(raw);
            }
            Err(_) => {
                // Unauthorized, wrong-recipient, revoked, or bad-signature grant dropped cleanly.
            }
        }
    }
    d.pending_grants = remaining;
    if persisted_changed {
        d.grants_unsaved = true;
        if d.grants_saved.is_none_or(|at| at.elapsed() >= GRANTS_SAVE_EVERY) {
            save_grants(d, store_mutex);
        }
    }
    unlocked_threads
}

/// Stores the grants that came since the last time. All are stored together, and an account can have thousands, which
/// arrive one by one. The cursor must never pass one that is not stored, so that a crash loses none.
fn save_grants(d: &mut EngineData, store_mutex: &Mutex<Option<LocalStore>>) {
    if !std::mem::take(&mut d.grants_unsaved) {
        return;
    }
    let Some(account) = d.device_list.as_ref().map(|list| list.account().to_owned()) else { return };
    let grants = Value::Array(d.verified_grant_envelopes.clone());
    persist_account_setting(store_mutex, &account, SETTING_SYNC_GRANTS, grants);
    persist_grant_cursor(d, store_mutex);
    d.grants_saved = Some(std::time::Instant::now());
}

/// Strictly verifies & decrypts buffered `disc` envelopes via `bosun_protocol::verify_and_open_discovery`,
/// requires an active machine author, and projects machine inventory + projects + permission caps.
fn drain_verified_discoveries(d: &mut EngineData, store_mutex: &Mutex<Option<LocalStore>>) {
    let (Some(list), Some(keyring)) = (d.device_list.as_ref(), d.keyring.as_ref()) else {
        return;
    };
    if list.head().is_none() {
        return;
    }

    let mut remaining = Vec::new();
    let mut verified: Vec<(bosun_protocol::DiscoveryEnvelope, Value, Value)> = Vec::new();
    let batch = std::mem::take(&mut d.pending_discoveries);
    for raw in batch {
        match verify_and_open_discovery::<Value>(&raw, list, keyring) {
            Ok((env, inventory)) => {
                if list
                    .require_active(&env.author, Some(DeviceRole::Machine))
                    .is_ok()
                {
                    verified.push((env, inventory, raw));
                }
            }
            Err(err) if matches!(err.code(), "missing_key" | "unknown_key" | "unknown_device") => {
                remaining.push(raw);
            }
            Err(_) => {
                // Unauthorized or tampered discovery dropped cleanly.
            }
        }
    }
    d.pending_discoveries = remaining;

    let mut persisted_changed = false;
    for (env, inventory, raw) in verified {
        if d.latest_discovery_seq
            .get(&env.author)
            .is_some_and(|&prev| env.seq < prev)
        {
            continue;
        }
        let is_newer = d
            .latest_discovery_seq
            .get(&env.author)
            .is_none_or(|&prev| env.seq > prev)
            || !d.verified_disc_envelopes.contains_key(&env.author);
        d.latest_discovery_seq.insert(env.author.clone(), env.seq);
        if is_newer {
            d.verified_disc_envelopes.insert(env.author.clone(), raw);
            persisted_changed = true;
        }
        apply_verified_discovery_inventory(d, &env.author, &env.key, &inventory);
    }
    if persisted_changed {
        let acc = active_account_id(d);
        let obj: Map<String, Value> = d
            .verified_disc_envelopes
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        persist_account_setting(store_mutex, &acc, SETTING_SYNC_DISCS, Value::Object(obj));
    }
}

fn canonical_mode_rank(mode: PermissionMode) -> u8 {
    match canonical_permission_mode(mode) {
        PermissionMode::ReadOnly => 0,
        PermissionMode::ApprovalRequired => 1,
        PermissionMode::AutoEdit | PermissionMode::Auto => 2,
        PermissionMode::FullAccess => 3,
    }
}

fn modes_up_to_cap(cap: PermissionMode) -> Vec<PermissionMode> {
    let cap_rank = canonical_mode_rank(cap);
    [
        PermissionMode::ReadOnly,
        PermissionMode::ApprovalRequired,
        PermissionMode::AutoEdit,
        PermissionMode::FullAccess,
    ]
    .into_iter()
    .filter(|m| canonical_mode_rank(*m) <= cap_rank)
    .collect()
}

fn effective_cap_for(
    d: &EngineData,
    machine_id: &str,
    runtime: RuntimeId,
) -> Option<PermissionMode> {
    if let Some(rt_cap) = d
        .machine_runtime_caps
        .get(machine_id)
        .and_then(|m| m.get(&runtime))
        .copied()
    {
        return Some(rt_cap);
    }
    let cap = d.machine_permission_caps.get(machine_id).copied();
    // A machine that says nothing about a runtime with a profile is older and runs it only with approval.
    if runtime.native_profile().is_some() {
        return cap.map(|cap| PermissionMode::strictest(cap, PermissionMode::ApprovalRequired));
    }
    cap
}

fn reported_usage(row: &Value) -> Option<Value> {
    let parts: serde_json::Map<String, Value> =
        ["turnUsage", "threadUsages", "contextUsage", "contextUsages", "quotaNone"]
            .into_iter()
            .filter_map(|key| Some((key.to_owned(), row.get(key)?.clone())))
            .collect();
    (!parts.is_empty()).then_some(Value::Object(parts))
}

fn apply_verified_discovery_inventory(d: &mut EngineData, machine_id: &str, account_key: &str, inventory: &Value) {
    let name = inventory
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("未命名机器")
        .to_owned();
    let platform = inventory
        .get("os")
        .and_then(Value::as_str)
        .unwrap_or("Linux")
        .to_owned();
    let last_seen_ms = inventory
        .get("at")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_ms);
    let online = d.online_devices.contains(machine_id);

    // Parse disabled runtime preferences (`machineSettings.runtimePreferences.disabled` or `runtimePreferences.disabled`)
    let disabled_rts: HashSet<RuntimeId> = inventory
        .pointer("/machineSettings/runtimePreferences/disabled")
        .or_else(|| inventory.pointer("/runtimePreferences/disabled"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter_map(parse_wire_runtime_id)
                .collect()
        })
        .unwrap_or_default();

    // Parse verified machine/runtime permission caps (`permissionCaps` + optional `taskPolicy.approvalCap`)
    let mut rt_caps: HashMap<RuntimeId, PermissionMode> = HashMap::new();
    let mut widest_cap: Option<PermissionMode> = None;
    if let Some(caps_obj) = inventory.get("permissionCaps").and_then(Value::as_object) {
        for (rt_key, entry) in caps_obj {
            let Some(rt_id) = parse_wire_runtime_id(rt_key) else {
                continue;
            };
            let cap_from_field = entry
                .get("cap")
                .and_then(Value::as_str)
                .and_then(parse_wire_permission_mode);
            let cap_from_modes = entry
                .get("modes")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter_map(parse_wire_permission_mode)
                        .max_by_key(|m| canonical_mode_rank(*m))
                });
            let resolved_cap = match (cap_from_field, cap_from_modes) {
                (Some(a), Some(b)) => Some(PermissionMode::strictest(a, b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };
            if let Some(cap) = resolved_cap {
                let c = canonical_permission_mode(cap);
                rt_caps.insert(rt_id, c);
                widest_cap = Some(match widest_cap {
                    Some(prev) if canonical_mode_rank(prev) >= canonical_mode_rank(c) => prev,
                    _ => c,
                });
            }
        }
    }
    let machine_cap = widest_cap.or_else(|| {
        inventory
            .pointer("/machineSettings/taskPolicy/cap")
            .or_else(|| inventory.pointer("/machineSettings/taskPolicy/localCap"))
            .or_else(|| inventory.pointer("/taskPolicy/cap"))
            .or_else(|| inventory.pointer("/taskPolicy/approvalCap"))
            .and_then(Value::as_str)
            .and_then(parse_wire_permission_mode)
            .map(canonical_permission_mode)
    });
    if inventory.get("permissionCaps").is_some() {
        if rt_caps.is_empty() {
            d.machine_runtime_caps.remove(machine_id);
        } else {
            d.machine_runtime_caps
                .insert(machine_id.to_owned(), rt_caps.clone());
        }
    }
    if let Some(cap) = machine_cap {
        d.machine_permission_caps.insert(machine_id.to_owned(), cap);
    }

    // Parse runtime summaries cleanly
    let runtimes: Vec<RuntimeStatusView> = inventory
        .get("runtimes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|rt| {
                    let rt_id = rt.get("id").and_then(Value::as_str).and_then(parse_wire_runtime_id)?;
                    let installed = rt.get("installed").and_then(Value::as_bool).unwrap_or(true);
                    let login_str = rt.get("login").and_then(Value::as_str);
                    let logged_in = login_str == Some("logged_in")
                        || rt.get("loggedIn").and_then(Value::as_bool) == Some(true);
                    let login_probe_failed = rt
                        .get("loginProbeFailed")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                        || login_str == Some("unknown");
                    let api_key_auth = rt
                        .get("apiKeyAuth")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let healthy = rt.get("healthy").and_then(Value::as_bool).unwrap_or(true);
                    let enabled = !disabled_rts.contains(&rt_id);
                    let version = rt.get("version").and_then(Value::as_str).map(str::to_owned);
                    let models: Vec<ModelOptionView> = rt
                        .get("models")
                        .and_then(Value::as_array)
                        .map(|m_arr| {
                            m_arr
                                .iter()
                                .filter_map(|m| {
                                    let id = m.get("id").and_then(Value::as_str)?.to_owned();
                                    let label = m
                                        .get("label")
                                        .or_else(|| m.get("name"))
                                        .and_then(Value::as_str)
                                        .unwrap_or(&id)
                                        .to_owned();
                                    let is_default = m
                                        .get("default")
                                        .or_else(|| m.get("isDefault"))
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false);
                                    let efforts: Vec<String> = m
                                        .get("efforts")
                                        .and_then(Value::as_array)
                                        .map(|arr| {
                                            arr.iter()
                                                .filter_map(Value::as_str)
                                                .map(str::to_owned)
                                                .collect()
                                        })
                                        .unwrap_or_default();
                                    let supports_effort = !efforts.is_empty();
                                    let description = m
                                        .get("description")
                                        .and_then(Value::as_str)
                                        .map(str::to_owned);
                                    let default_effort = m
                                        .get("defaultEffort")
                                        .or_else(|| m.get("default_effort"))
                                        .and_then(Value::as_str)
                                        .map(str::to_owned);
                                    let fast_output = m
                                        .get("fast")
                                        .or_else(|| m.get("fastOutput"))
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false);
                                    Some(ModelOptionView {
                                        id,
                                        label,
                                        description,
                                        context_window: m
                                            .get("contextWindow")
                                            .and_then(Value::as_u64),
                                        supports_effort,
                                        efforts,
                                        default_effort,
                                        no_efforts: m.get("noEfforts").and_then(Value::as_bool).unwrap_or(false),
                                        fast_output,
                                        is_default,
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let raw_limits: Vec<Value> = rt
                        .get("limits")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let raw_quota_groups: Vec<Value> = rt
                        .get("quotaGroups")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let raw_native_usage: Vec<Value> = rt
                        .get("nativeUsage")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let observed_at_ms = raw_limits
                        .iter()
                        .filter_map(|lim| lim.get("observedAt").and_then(Value::as_i64))
                        .chain(
                            raw_quota_groups
                                .iter()
                                .filter_map(|grp| grp.get("windows").and_then(Value::as_array))
                                .flatten()
                                .filter_map(|win| win.get("observedAt").and_then(Value::as_i64)),
                        )
                        .max()
                        .or(Some(last_seen_ms));
                    let (remaining_fraction, limited) = extract_scalar_quota_fallback(
                        &raw_limits,
                        &raw_quota_groups,
                    );
                    let default_model = models
                        .iter()
                        .find(|m| m.is_default)
                        .or_else(|| models.first())
                        .map(|m| m.id.clone());
                    let rt_cap = effective_cap_for(d, machine_id, rt_id);
                    Some(RuntimeStatusView {
                        id: rt_id,
                        display_name: rt_id.metadata().display_name.to_owned(),
                        installed,
                        enabled,
                        logged_in,
                        healthy,
                        version,
                        status_detail: None,
                        default_model,
                        permission_cap: rt_cap,
                        remaining_fraction,
                        limited,
                        observed_at_ms,
                        limits: raw_limits,
                        quota_groups: raw_quota_groups,
                        native_usage: raw_native_usage,
                        quota_error: rt.get("quotaError").cloned(),
                        reported_usage: reported_usage(rt),
                        login_probe_failed,
                        api_key_auth,
                        reported: report_of(rt, RUNTIME_REPORT_KEYS),
                        models,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let active_runs = d
        .thread_details
        .values()
        .filter(|t| t.summary.machine_id == machine_id && t.is_running)
        .count() as u32;
    let is_local = d.local_direct_daemon_device.as_deref() == Some(machine_id)
        || d.local_machine_device_id.as_deref() == Some(machine_id);
    let machine_usage = inventory.get("usage").cloned();
    let machine_view = MachineView {
        id: machine_id.to_owned(),
        name: name.clone(),
        platform,
        online,
        presence_unknown: false,
        is_local,
        active_runs,
        supports_project_chat: inventory.get("projectChat").and_then(Value::as_bool) == Some(true),
        supports_project_context: inventory.get("projectContext").and_then(Value::as_bool)
            == Some(true),
        supports_project_folders: inventory.get("projectFolders").and_then(Value::as_bool)
            == Some(true),
        supports_project_clone: inventory.get("projectClone").and_then(Value::as_bool)
            == Some(true),
        supports_thread_brief: inventory.get("threadBrief").and_then(Value::as_bool) == Some(true),
        supports_pause_actions: inventory.get("pauseActions").and_then(Value::as_bool) == Some(true),
        supports_project_tickets: inventory.get("projectTickets").and_then(Value::as_bool) == Some(true),
        supports_checkout_details: inventory.get("prCheckoutRefusalDetails").and_then(Value::as_bool) == Some(true),
        supports_workspace_changes: inventory.get("workspaceChanges").and_then(Value::as_bool)
            == Some(true),
        supports_thread_move: inventory.get("threadMove").and_then(Value::as_bool) == Some(true),
        discovered: inventory.get("discovered").cloned(),
        permission_cap: machine_cap,
        usage_key: machine_usage.is_some().then(|| account_key.to_owned()),
        usage: machine_usage,
        workspace_cleanup: inventory
            .pointer("/workspaceCleanup/after")
            .and_then(Value::as_str)
            .map(str::to_owned),
        reported: report_of(inventory, MACHINE_REPORT_KEYS),
        runtimes,
        last_seen_ms,
    };
    if let Some(existing) = d.state.machines.iter_mut().find(|m| m.id == machine_id) {
        *existing = machine_view;
    } else {
        d.state.machines.push(machine_view);
    }
    rebuild_live_quota_bars(&mut d.state);

    // Upsert verified machine projects (deduplicated by machine_id + project_id)
    if let Some(proj_arr) = inventory.get("projects").and_then(Value::as_array) {
        d.state.projects.retain(|p| p.machine_id != machine_id);
        for p in proj_arr {
            let Some(pid) = p.get("id").and_then(Value::as_str) else {
                continue;
            };
            let pname = p.get("name").and_then(Value::as_str).unwrap_or(pid);
            let ppath = p.get("path").and_then(Value::as_str).unwrap_or("");
            let remote = p.get("remote").and_then(Value::as_str).map(str::to_owned);
            let branch = p.get("branch").and_then(Value::as_str).map(str::to_owned);
            let thread_count = d
                .thread_details
                .values()
                .filter(|t| {
                    t.summary.machine_id == machine_id
                        && t.summary.project_id.as_deref() == Some(pid)
                })
                .count() as u32;
            d.state.projects.push(ProjectView {
                id: pid.to_owned(),
                machine_id: machine_id.to_owned(),
                name: pname.to_owned(),
                path: ppath.to_owned(),
                remote,
                branch,
                is_git: true,
                thread_count,
            });
        }
    }

    // Retroactively sync machine name, online status, and clamped permission caps across existing threads, plans & subtasks.
    let thread_ids: Vec<String> = d
        .thread_details
        .iter()
        .filter(|(_, t)| t.summary.machine_id == machine_id)
        .map(|(id, _)| id.clone())
        .collect();
    for tid in thread_ids {
        let rt = d.thread_details[&tid].summary.runtime;
        let cap = effective_cap_for(d, machine_id, rt);
        if let Some(detail) = d.thread_details.get_mut(&tid) {
            detail.summary.machine_name = name.clone();
            if let Some(c) = cap {
                detail.summary.permission_mode =
                    PermissionMode::strictest(detail.summary.permission_mode, c);
                for item in &mut detail.timeline {
                    if let TimelineItemView::PlanReview { allowed_modes, .. } = item {
                        let clamped: Vec<PermissionMode> = if allowed_modes.is_empty() {
                            modes_up_to_cap(c)
                        } else {
                            allowed_modes
                                .iter()
                                .copied()
                                .filter(|m| canonical_mode_rank(*m) <= canonical_mode_rank(c))
                                .collect()
                        };
                        *allowed_modes = if clamped.is_empty() {
                            vec![PermissionMode::ReadOnly]
                        } else {
                            clamped
                        };
                    }
                }
            }
        }
        if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == tid) {
            sum.machine_name = name.clone();
            if let Some(c) = cap {
                sum.permission_mode = PermissionMode::strictest(sum.permission_mode, c);
            }
        }
        sync_selected_if_matches(d, &tid);
    }

    for sub in &mut d.state.subtasks {
        if sub.machine_id == machine_id {
            sub.machine_name = name.clone();
            sub.machine_online = online;
            if let Some(c) = rt_caps.get(&sub.runtime).copied().or(machine_cap)
                && let Some(pm) = sub.permission_mode
            {
                sub.permission_mode = Some(PermissionMode::strictest(pm, c));
            }
        }
    }
    recompute_attention(&mut d.state, &d.thread_details);
}

/// Strictly verifies & decrypts buffered `rec` envelopes using `parse_record_envelope`,
/// `Keyring::thread_writer`, `DeviceList::require_known` + revocation cutoff enforcement,
/// `Keyring::thread_key`, `open_record`, and hash-chain + reconnect `(epoch, seq)` dedup.
/// Applies what can be applied after a new key or a change of the device list.
fn drain_verified_records(d: &mut EngineData, store_mutex: &Mutex<Option<LocalStore>>) {
    for thread in d.pending_records.threads() {
        drain_thread_records(d, store_mutex, &thread);
    }
}

fn drain_thread_records(d: &mut EngineData, store_mutex: &Mutex<Option<LocalStore>>, thread: &str) {
    let mut applied_any = false;
    // Without the thread's key its records wait for the grant.
    while d.device_list.as_ref().is_some_and(|list| list.head().is_some())
        && d.keyring.as_ref().is_some_and(|keyring| keyring.thread_writer(thread).is_some())
    {
        // Only the first record of all starts a thread here. `snapshots` starts it at a later epoch.
        let last = d.thread_record_heads.get(thread).map(|(epoch, seq, ..)| (*epoch, *seq));
        let mut progressed = false;
        let mut waiting = Vec::new();
        for raw in d.pending_records.take_next(thread, last) {
            match open_next_record(d, thread, &raw) {
                NextRecord::Opened(record) if !progressed => {
                    progressed = true;
                    apply_opened_record(d, store_mutex, *record);
                }
                NextRecord::Waits => waiting.push(raw),
                _ => {}
            }
        }
        if !progressed {
            waiting.into_iter().for_each(|raw| d.pending_records.add(thread.to_owned(), raw));
            break;
        }
        applied_any = true;
    }
    d.pending_records.trim();
    if applied_any {
        let _ = sync_keep_awake(d);
    }
}

enum NextRecord {
    Opened(Box<OpenedRecord>),
    /// Its key or the last records of the epoch before it have not come yet.
    Waits,
    Refused,
}

/// Checks a record whose position follows the thread's last one.
fn open_next_record(d: &EngineData, thread: &str, raw: &Value) -> NextRecord {
    let (Some(list), Some(keyring), Ok(env)) = (&d.device_list, &d.keyring, parse_record_envelope(raw)) else {
        return NextRecord::Refused;
    };
    // Preserve strict writer authorization from verified grant's `ThreadKeyAuthority`.
    if env.thread != thread || keyring.thread_writer(thread) != Some(env.author.as_str()) {
        return NextRecord::Refused;
    }
    let Some(thread_key) = keyring.thread_key(thread, &env.key, env.epoch) else {
        return NextRecord::Waits;
    };
    // Preserve strict `DeviceList` membership & machine role check.
    // `ended_threads` checks the records of a removed machine against the signed cutoff.
    let Some(author) =
        list.require_known(&env.author, Some(DeviceRole::Machine)).ok().filter(|author| author.revoked_seq.is_none())
    else {
        return NextRecord::Refused;
    };
    // Hash chain. Seq 1 of a new epoch (§7) follows the last record of the epoch before.
    let prev = d.thread_record_heads.get(thread).map_or_else(genesis_hash, |(_, _, hash, _)| *hash);
    if env.prev != b64u(&prev) {
        let (epoch, seq) = d.thread_record_heads.get(thread).map_or((0, 0), |(epoch, seq, ..)| (*epoch, *seq));
        return if (env.epoch, env.seq) == (epoch, seq + 1) { NextRecord::Refused } else { NextRecord::Waits };
    }
    // Verify Ed25519 signature + XChaCha20-Poly1305 AEAD & AAD.
    match open_record::<RecordBody>(&env, &author.sign, thread_key) {
        Ok((body, hash)) => NextRecord::Opened(Box::new(OpenedRecord { envelope: env, body, hash })),
        Err(_) => NextRecord::Refused,
    }
}

/// Applies one verified record in memory and in the store.
fn apply_opened_record(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    record: OpenedRecord,
) {
    let OpenedRecord { envelope: env, body, hash } = record;
    d.thread_record_heads.insert(
        env.thread.clone(),
        (env.epoch, env.seq, hash, env.key.clone()),
    );
    let body_val = serde_json::to_value(&body).unwrap_or_else(|_| json!({}));
    if is_incoming_unread_record(&body_val) {
        let pos = ReadPosition {
            epoch: env.epoch,
            seq: env.seq,
        };
        d.thread_latest_incoming_pos
            .entry(env.thread.clone())
            .and_modify(|cur| {
                if compare_read_position(pos, *cur) == std::cmp::Ordering::Greater {
                    *cur = pos;
                }
            })
            .or_insert(pos);
    }
    let refused_artifact = is_refused_artifact_record(d, &env.thread, &body_val);
    apply_verified_record_body(d, &env.thread, &env.author, &body_val);
    recompute_thread_unread_from_meta(d, &env.thread);

    // Persist verified record + cursor + rich thread header into SQLCipher LocalStore.
    if let Ok(mut store_guard) = store_mutex.lock()
        && let Some(store) = store_guard.as_mut()
    {
        let mut proj = ProjectionBatch::default();
        let listed = d.state.threads.iter().find(|t| t.id == env.thread);
        let kept = d.thread_details.get(&env.thread).map(|t| &t.summary);
        if let Some(summary) = listed.or(kept) {
            proj.threads.push(stored_thread_from_summary(summary));
        }
        proj.cursors.push(StoredCursor {
            thread_id: env.thread.clone(),
            head_hash: Some(b64u(&hash)),
            frame_key: Some(env.key.clone()),
            position: LogPosition {
                epoch: env.epoch as i64,
                seq: env.seq as i64,
            },
        });
        // The chain position always advances. A refused artifact record is not stored.
        if !refused_artifact {
            proj.records.push(StoredRecord {
                thread_id: env.thread.clone(),
                position: LogPosition {
                    epoch: env.epoch as i64,
                    seq: env.seq as i64,
                },
                first_epoch: None,
                first_seq: None,
                item_id: body.item.clone(),
                item: body_val,
                searchable: searchable_text(&body.data),
                seed: false,
                seed_order: None,
            });
        }
        let _ = store.apply_projection(proj);
    }
}

fn searchable_text(data: &Value) -> String {
    data.get("text")
        .or_else(|| data.get("markdown"))
        .or_else(|| data.get("title"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

/// Holds the system keep-awake assertion only while some thread has an active run (and the
/// setting allows it), so a finished live run never leaves the machine awake indefinitely.
fn sync_keep_awake(d: &EngineData) -> Result<bool, power::PowerError> {
    let want = d.state.settings.keep_awake_when_running
        && d.thread_details.values().any(|t| t.is_running);
    power::set_keep_awake(want)
}

fn is_incoming_unread_record(body: &Value) -> bool {
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("");
    let status = body.get("status").and_then(Value::as_str).unwrap_or("completed");
    match kind {
        "assistant_message" => status != "running",
        "approval_request" | "question" | "plan_review" | "secret_request" | "task" | "error" => {
            true
        }
        _ => false,
    }
}

fn stored_thread_from_summary(summary: &ThreadSummaryView) -> StoredThread {
    StoredThread {
        id: summary.id.clone(),
        machine_id: summary.machine_id.clone(),
        project_id: summary.project_id.clone(),
        header: json!({
            "title": summary.title,
            "machineName": summary.machine_name,
            "projectName": summary.project_name,
            "runtime": runtime_wire_str(summary.runtime),
            "model": summary.model,
            "mode": permission_mode_wire_str(summary.permission_mode),
            "workspaceMode": match summary.workspace_mode {
                WorkspaceMode::MainDir => "main_dir",
                WorkspaceMode::Scratch => "scratch",
                WorkspaceMode::Worktree => "worktree",
            },
            "branch": summary.branch,
            "updatedAtMs": summary.updated_at_ms,
            "role": summary.project.role,
            "home": summary.project.home_thread_id,
            "parentThread": summary.project.parent_thread_id,
            "task": summary.project.task_id,
            "attempt": summary.project.task_id.as_ref().zip(summary.project.task_attempt).map(|(task, attempt)| format!("{task}.a{attempt}")),
            "createdAt": summary.project.created_at_ms,
            "continues": summary.project.continues,
            "forkedFrom": summary.project.forked_from,
            "ticket": summary.project.ticket_id,
            "stages": summary.project.stages,
        }),
        unread: i64::from(summary.unread_count),
        pinned: summary.pinned,
        archived: summary.archived,
        preserve_local_flags: false,
    }
}

fn recompute_thread_unread_from_meta(d: &mut EngineData, thread_id: &str) {
    let latest_incoming = d.thread_latest_incoming_pos.get(thread_id).copied();
    let read_up_to = d
        .thread_meta_states
        .get(thread_id)
        .and_then(|ms| ms.fields.get("readUpTo"))
        .and_then(|(v, _)| serde_json::from_value::<ReadPosition>(v.clone()).ok());
    let unread = match (latest_incoming, read_up_to) {
        (Some(latest), Some(read)) => {
            if compare_read_position(latest, read) == std::cmp::Ordering::Greater {
                1
            } else {
                0
            }
        }
        (Some(_), None) => 1,
        (None, _) => 0,
    };
    if let Some(detail) = d.thread_details.get_mut(thread_id) {
        detail.summary.unread_count = unread;
    }
    if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
        sum.unread_count = unread;
    }
    recompute_attention(&mut d.state, &d.thread_details);
    sync_selected_if_matches(d, thread_id);
}

/// Text the timeline already shows for a streamed item.
fn shown_stream_text(timeline: &[TimelineItemView], item_id: &str) -> String {
    timeline
        .iter()
        .find_map(|it| match it {
            TimelineItemView::AssistantMessage { id, markdown, .. } if id == item_id => {
                Some(markdown.clone())
            }
            TimelineItemView::Reasoning { id, text, .. } if id == item_id => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_default()
}

/// Strictly verifies & projects an ephemeral `frm` frame envelope (`open_frame` + `accept_frame` replay guard).
/// Matches `packages/identity/src/records.ts::openThreadFrame` and `crates/bosund/src/engine.rs::emit_thread_frame`.
fn handle_verified_frame(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    outer_thread: &str,
    raw: &Value,
) {
    let (Some(list), Some(keyring)) = (d.device_list.as_ref(), d.keyring.as_ref()) else {
        return;
    };
    if list.require_open().is_err() {
        return;
    }
    let Ok(env) = parse_frame_envelope(raw) else {
        return;
    };
    if !outer_thread.is_empty() && env.thread != outer_thread {
        return;
    }
    let Some(expected_writer) = keyring.thread_writer(&env.thread) else {
        return;
    };
    if list
        .require_active(expected_writer, Some(DeviceRole::Machine))
        .is_err()
    {
        return;
    }
    let Ok(author) = list.require_active(&env.author, None) else {
        return;
    };
    let (applied_epoch, applied_key) = match d.thread_record_heads.get(&env.thread) {
        Some((epoch, _, _, key_id)) => (*epoch, key_id.as_str()),
        None => return,
    };
    if env.key != applied_key {
        return;
    }
    let Some(thread_key) = keyring.thread_key(&env.thread, &env.key, applied_epoch) else {
        return;
    };
    let Ok(body) = open_frame::<FrameBody>(&env, &author.sign, thread_key) else {
        return;
    };

    // Enforce author role by frame kind (verbatim `openThreadFrame` rule).
    if body.kind == "typing" {
        if author.role != DeviceRole::Client {
            return;
        }
        if body.extra.get("device").and_then(Value::as_str) != Some(author.device.as_str()) {
            return;
        }
        return;
    } else if author.role != DeviceRole::Machine || env.author != expected_writer {
        return;
    }

    // Replay & freshness check via persisted SQLCipher `accept_frame` (or in-memory fallback).
    let now = now_ms();
    let accepted = if let Ok(mut store_guard) = store_mutex.lock()
        && let Some(store) = store_guard.as_mut()
    {
        matches!(
            store.accept_frame(
                &env.thread,
                &env.author,
                &body.fctr.boot,
                body.fctr.n as i64,
                body.at,
                now,
            ),
            Ok(StoreFrameAcceptStatus::Accepted)
        )
    } else {
        d.frame_replay
            .check_and_record(&env.thread, &env.author, &body, now)
            == FrameAcceptStatus::Accepted
    };
    if !accepted {
        return;
    }

    let snapshot_through = match body.kind.as_str() {
        "attachment_ready" => {
            if let Some(detail) = d.thread_details.get_mut(&env.thread) {
                detail.attachments_ready += 1;
            }
            sync_selected_if_matches(d, &env.thread);
            return;
        }
        "delta" | "text_delta" => None,
        "delta_snapshot" => match body.extra.get("through").and_then(Value::as_u64) {
            Some(through) => Some(through),
            None => return,
        },
        _ => return,
    };
    let piece = body
        .extra
        .get("text")
        .or_else(|| body.extra.get("delta"))
        .and_then(Value::as_str);
    // An empty delta still takes up an index.
    let Some(piece) = piece else {
        return;
    };
    let item_id = body
        .extra
        .get("item")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("itm_stream_{}", env.thread));
    let part = body
        .extra
        .get("part")
        .and_then(Value::as_str)
        .unwrap_or("text");
    let idx = body.extra.get("idx").and_then(Value::as_u64);

    let shown = d
        .thread_details
        .get(&env.thread)
        .map(|detail| shown_stream_text(&detail.timeline, &item_id))
        .unwrap_or_default();
    let stream = d.thread_streams.entry(env.thread.clone()).or_default();
    if stream.finalized_items.contains(&item_id) {
        // Final authoritative record for this item already arrived -> drop late/replayed delta!
        return;
    }

    if part == "reasoning" {
        let buf = stream
            .reasoning
            .take()
            .filter(|buf| buf.item_id == item_id)
            .unwrap_or_else(|| StreamItemBuffer::new(&item_id, body.at, shown));
        let buf = stream.reasoning.insert(buf);
        match snapshot_through {
            Some(through) => buf.push_snapshot(through, piece),
            None => buf.push(idx, piece),
        }
        let assembled = buf.assembled();
        let started_at = buf.started_at;
        if let Some(detail) = d.thread_details.get_mut(&env.thread) {
            detail.is_running = true;
            detail.streaming_reasoning = (!assembled.is_empty()).then(|| assembled.clone());
            let view = TimelineItemView::Reasoning {
                id: item_id.clone(),
                summary: "思考中".into(),
                text: assembled,
                duration_ms: Some((body.at - started_at).max(0) as u64),
                streaming: true,
                ts_ms: started_at,
            };
            if let Some(slot) = detail.timeline.iter_mut().find(|it| it.id() == item_id) {
                *slot = view;
            } else {
                detail.timeline.push(view);
            }
        }
    } else {
        let buf = stream
            .assistant
            .take()
            .filter(|buf| buf.item_id == item_id)
            .unwrap_or_else(|| StreamItemBuffer::new(&item_id, body.at, shown));
        let buf = stream.assistant.insert(buf);
        match snapshot_through {
            Some(through) => buf.push_snapshot(through, piece),
            None => buf.push(idx, piece),
        }
        let assembled = buf.assembled();
        let started_at = buf.started_at;
        if let Some(detail) = d.thread_details.get_mut(&env.thread) {
            detail.is_running = true;
            detail.streaming_text = (!assembled.is_empty()).then(|| assembled.clone());
            let existing_model = detail.timeline.iter().find_map(|it| match it {
                TimelineItemView::AssistantMessage { id, model, .. } if id == &item_id => {
                    model.clone()
                }
                _ => None,
            });
            let view = TimelineItemView::AssistantMessage {
                id: item_id.clone(),
                markdown: assembled.clone(),
                streaming: true,
                interrupted: false,
                model: existing_model.or_else(|| {
                    (!detail.summary.model.is_empty()).then(|| detail.summary.model.clone())
                }),
                ts_ms: started_at,
            };
            if let Some(slot) = detail.timeline.iter_mut().find(|it| it.id() == item_id) {
                *slot = view;
            } else {
                detail.timeline.push(view);
            }
            detail.summary.preview = assembled.chars().take(90).collect();
        }
        if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == env.thread) {
            sum.preview = d
                .thread_details
                .get(&env.thread)
                .map(|det| det.summary.preview.clone())
                .unwrap_or_default();
        }
    }
    recompute_attention(&mut d.state, &d.thread_details);
    sync_selected_if_matches(d, &env.thread);
}

/// Verifies, decrypts, and merges an inbound `t: "meta"` envelope (`readUpTo`, `pinned`, `archived`, etc.).
fn handle_verified_meta_envelope(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    outer_thread: &str,
    raw_val: &Value,
    raw_text: &str,
) {
    let digest = meta_envelope_digest(raw_text.as_bytes());
    let account_id = active_account_id(d);
    let target_thread = if !outer_thread.is_empty() {
        outer_thread.to_owned()
    } else {
        raw_val
            .get("thread")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };

    // Always advance active `metaResume` stream cursor over exact raw wire bytes BEFORE author/key
    // admission so a revoked or unreadable historical entry never diverges the log cursor.
    if !account_id.is_empty()
        && !target_thread.is_empty()
        && let Some(sub) = d.thread_meta_subs.get_mut(&target_thread)
        && let Ok(next_cursor) = extend_meta_cursor(&account_id, &target_thread, &sub.cursor, &digest)
    {
        sub.cursor = next_cursor;
    }

    if !outer_thread.is_empty()
        && raw_val.get("thread").and_then(Value::as_str) != Some(outer_thread)
    {
        return;
    }
    admit_meta_envelope(d, store_mutex, raw_val, digest);
}

/// Applies one metadata envelope, or keeps it for `retry_deferred_meta` when it cannot be judged yet.
fn admit_meta_envelope(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    raw_val: &Value,
    digest: String,
) {
    let (Some(list), Some(keyring)) = (d.device_list.as_ref(), d.keyring.as_ref()) else {
        return;
    };
    if list.require_open().is_err() {
        return;
    }
    let Ok(env) = parse_meta_envelope(raw_val) else {
        return;
    };
    let mut defer = |retry_at: Option<u64>| {
        let waiting = d.deferred_meta.entry(env.thread.clone()).or_default();
        if !waiting.iter().any(|entry| entry.digest == digest) {
            waiting.push(DeferredMeta {
                envelope: raw_val.clone(),
                digest: digest.clone(),
                retry_at,
            });
        }
    };
    // Strictly authenticate active client device signer (matches `apps/account/src/server.ts:987`).
    let author = match list.require_active(&env.author, Some(DeviceRole::Client)) {
        Ok(author) => author,
        Err(err) => {
            if err.code() == "unknown_device" {
                defer(None);
            }
            return;
        }
    };
    let Some(thread_key) = keyring.thread_key_by_id(&env.thread, &env.key) else {
        defer(None);
        return;
    };
    let Ok(update) = open_meta::<MetaUpdate>(&env, &author.sign, thread_key) else {
        return;
    };
    if update.hlc.dev != env.author {
        return;
    }
    let now_u64 = now_ms().max(0) as u64;
    if update.hlc.wall > now_u64.saturating_add(META_FUTURE_MS) {
        defer(Some(update.hlc.wall.saturating_sub(META_FUTURE_MS)));
        return;
    }

    // Clear matching outbound pending update if this is our own confirmed echo.
    clear_in_flight_meta_digest(d, store_mutex, &env.thread, &digest);

    if !d.seen_meta_digests.insert(digest) {
        // Already applied (duplicate / echo) -> cursor extended above, no duplicate mutation.
        return;
    }

    d.hlc_clock.observe(&update.hlc, now_u64);
    apply_verified_meta_update(d, store_mutex, &env.thread, update, Some(raw_val.clone()));
}

/// Tries deferred metadata again. `keys_changed` includes entries that wait for a key or a device entry.
fn retry_deferred_meta(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    keys_changed: bool,
) {
    let now = now_ms().max(0) as u64;
    let due = |entry: &DeferredMeta| entry.retry_at.map_or(keys_changed, |at| at <= now);
    let threads: Vec<String> = d
        .deferred_meta
        .iter()
        .filter(|(_, entries)| entries.iter().any(due))
        .map(|(thread, _)| thread.clone())
        .collect();
    for thread in threads {
        for entry in d.deferred_meta.remove(&thread).unwrap_or_default() {
            admit_meta_envelope(d, store_mutex, &entry.envelope, entry.digest);
        }
        persist_meta_cursor(d, store_mutex, &thread);
    }
}

/// Deferred metadata lives in memory only, so the stored cursor must not pass it.
fn persist_meta_cursor(d: &EngineData, store_mutex: &Mutex<Option<LocalStore>>, thread_id: &str) {
    if d.deferred_meta.contains_key(thread_id) {
        return;
    }
    if let Some(cursor) = d.thread_meta_cursors.get(thread_id) {
        persist_account_setting(
            store_mutex,
            &active_account_id(d),
            &meta_cursor_setting_key(thread_id),
            serde_json::to_value(cursor).unwrap_or(Value::Null),
        );
    }
}

/// The person's decision about a ticket is a field of the main chat, named after the ticket.
const TICKET_MARK: &str = "ticketMark:";

/// What a device has typed is a field of the thread, named after the device.
const DRAFT: &str = "draft:";

/// The synced fields about a task, with the time each was set.
fn task_fields_of(ms: &MetaState) -> Map<String, Value> {
    ms.fields
        .iter()
        .filter(|(name, (_, hlc))| {
            matches!(name.as_str(), "workStatus" | "group" | "ticket")
                || name.starts_with(TICKET_MARK)
                || name.strip_prefix(DRAFT).is_some_and(|device| device == hlc.dev)
        })
        .filter(|(name, (value, _))| !value.is_null() || *name == "ticket")
        .map(|(name, (value, hlc))| (name.clone(), json!({ "value": value, "at": hlc.wall })))
        .collect()
}

fn keep_brief(slot: &mut Option<Value>, brief: Value) {
    let rev = |brief: &Value| brief["rev"].as_u64().unwrap_or_default();
    // A replay must not put an older version back.
    if brief["text"].is_string() && slot.as_ref().is_none_or(|known| rev(known) <= rev(&brief)) {
        *slot = Some(brief);
    }
}

fn keep_ticket(tickets: &mut Vec<Value>, ticket: Value) {
    let rev = |ticket: &Value| ticket["rev"].as_u64().unwrap_or_default();
    match tickets.iter_mut().find(|known| known["id"] == ticket["id"]) {
        Some(known) if rev(known) > rev(&ticket) => {}
        Some(known) => *known = ticket,
        None => tickets.push(ticket),
    }
}

fn moved_to_of(ms: &MetaState) -> Option<String> {
    let (value, _) = ms.fields.get("movedTo")?;
    value.as_str().filter(|to| !to.is_empty()).map(str::to_owned)
}

fn apply_verified_meta_update(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    thread_id: &str,
    update: MetaUpdate,
    envelope_opt: Option<Value>,
) {
    let meta_state = d
        .thread_meta_states
        .entry(thread_id.to_owned())
        .or_default();
    let changed = merge_meta(meta_state, update.clone());
    if !changed && envelope_opt.is_none() {
        return;
    }

    // Project authoritative LWW meta state onto ThreadDetailView & AppState.threads.
    let meta_state_snapshot = d.thread_meta_states.get(thread_id).cloned();
    if let Some(ms) = meta_state_snapshot {
        let pinned_opt = ms.fields.get("pinned").and_then(|(v, _)| v.as_bool());
        let archived_opt = ms.fields.get("archived").and_then(|(v, _)| v.as_bool());
        let title_opt = shown_thread_title(d, thread_id);
        let work_status_opt = ms
            .fields
            .get("workStatus")
            .and_then(|(v, _)| serde_json::from_value::<WorkStatus>(v.clone()).ok());

        if let Some(detail) = d.thread_details.get_mut(thread_id) {
            if let Some(p) = pinned_opt {
                detail.summary.pinned = p;
            }
            if let Some(a) = archived_opt {
                detail.summary.archived = a;
            }
            if let Some(ref t) = title_opt {
                detail.summary.title = t.clone();
            }
            if let Some(ws) = work_status_opt {
                detail.summary.work_status = ws;
            }
        }
        let task_fields = task_fields_of(&ms);
        update_thread_summary(d, thread_id, |summary| summary.project.task_fields = task_fields.clone());
        if let Some(to) = moved_to_of(&ms) {
            update_thread_summary(d, thread_id, |summary| {
                summary.project.moved_to = Some(to.clone());
            });
        }
        if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
            if let Some(p) = pinned_opt {
                sum.pinned = p;
            }
            if let Some(a) = archived_opt {
                sum.archived = a;
            }
            if let Some(t) = title_opt {
                sum.title = t;
            }
            if let Some(ws) = work_status_opt {
                sum.work_status = ws;
            }
        }
    }

    recompute_thread_unread_from_meta(d, thread_id);

    // Persist meta row, thread flags, search archive flag, and raw signed meta envelope in SQLCipher.
    if let Ok(mut store_guard) = store_mutex.lock()
        && let Some(store) = store_guard.as_mut()
    {
        let mut proj = ProjectionBatch::default();
        if let Some(summary) = d.state.threads.iter().find(|t| t.id == thread_id) {
            proj.threads.push(stored_thread_from_summary(summary));
            proj.search_archives.push(SearchArchiveFlag {
                thread: thread_id.to_owned(),
                archived: Some(summary.archived),
            });
        }
        if changed {
            proj.meta.push(StoredMeta {
                thread_id: thread_id.to_owned(),
                field: update.field.clone(),
                value: update.value.clone(),
                hlc: StoredHlc {
                    wall: update.hlc.wall as i64,
                    n: update.hlc.n as i64,
                    dev: update.hlc.dev.clone(),
                },
            });
        }
        if let Some(env) = envelope_opt {
            proj.meta_envelopes.push(env);
        }
        let _ = store.apply_projection(proj);
    }
}

/// The `title` metadata value, or the title from the thread's record when there is none.
/// Stands in until the thread's own title or its first message has been read.
/// What a machine is called until its own name is here.
const UNNAMED_MACHINE: &str = "电脑";
const UNREAD_TITLE: &str = "正在读取的会话";
/// A thread that nobody has written to yet.
const EMPTY_TITLE: &str = "新会话";

/// Title of a thread that was never named. Every client derives the same one from the first message.
fn title_from_message(text: &str) -> String {
    text.trim().chars().take(48).collect()
}

fn title_unnamed_thread(d: &mut EngineData, thread_id: &str, first_message: &str) {
    let title = title_from_message(first_message);
    if title.is_empty() {
        return;
    }
    if let Some(detail) = d.thread_details.get_mut(thread_id)
        && [UNREAD_TITLE, EMPTY_TITLE].contains(&detail.summary.title.as_str())
    {
        detail.summary.title = title.clone();
    }
    if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id)
        && [UNREAD_TITLE, EMPTY_TITLE].contains(&sum.title.as_str())
    {
        sum.title = title;
    }
}

fn shown_thread_title(d: &EngineData, thread_id: &str) -> Option<String> {
    d.thread_meta_states
        .get(thread_id)
        .and_then(|ms| ms.fields.get("title"))
        .and_then(|(value, _)| value.as_str())
        .filter(|title| !title.trim().is_empty())
        .or_else(|| d.record_titles.get(thread_id).map(String::as_str))
        .map(str::to_owned)
}

fn meta_cursor_setting_key(thread_id: &str) -> String {
    format!("meta.cursor.v0:{thread_id}")
}

fn handle_meta_page_end(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    thread_id: &str,
    sub_id: &str,
    next: MetaStreamCursor,
    outbound: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    let Some(sub) = d.thread_meta_subs.get_mut(thread_id) else {
        return;
    };
    if sub.id != sub_id {
        return;
    }
    if !equal_meta_cursor(&sub.cursor, &next) {
        // Server cursor diverged from verified page hashes -> reset cursor and re-sync cleanly.
        reset_thread_meta_cursor_and_resub(d, store_mutex, thread_id, outbound);
        return;
    }
    let is_live = sub.live;
    d.thread_meta_cursors
        .insert(thread_id.to_owned(), next.clone());
    persist_meta_cursor(d, store_mutex, thread_id);
    // Only ack during catch-up (`!live`); `apps/account` rejects `meta_page_ack` once `sub.live == true`.
    if !is_live
        && let Some(rh) = d.relay_handle.clone()
    {
        outbound.push((
            rh,
            OutboundSyncAction::AckMetaPage {
                thread_id: thread_id.to_owned(),
                id: sub_id.to_owned(),
                next,
            },
        ));
    }
}

fn handle_meta_live(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    thread_id: &str,
    sub_id: &str,
    meta_cursor: MetaStreamCursor,
    outbound: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    if let Some(sub) = d.thread_meta_subs.get_mut(thread_id)
        && sub.id == sub_id
    {
        sub.live = true;
        sub.cursor = meta_cursor.clone();
    }
    d.thread_meta_cursors
        .insert(thread_id.to_owned(), meta_cursor);
    persist_meta_cursor(d, store_mutex, thread_id);
    flush_pending_meta_for_thread(d, store_mutex, thread_id, outbound);
}

fn handle_meta_rejected(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    thread_id: &str,
    digest: &str,
    reason: &str,
    outbound: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    if reason == "stale_key" {
        for item in &mut d.pending_outbound_meta {
            if item.thread_id == thread_id && item.in_flight_digest.as_deref() == Some(digest) {
                item.in_flight_digest = None;
            }
        }
        flush_pending_meta_for_thread(d, store_mutex, thread_id, outbound);
    } else if reason == "outcome_unknown" {
        reset_thread_meta_cursor_and_resub(d, store_mutex, thread_id, outbound);
    }
}

fn reset_thread_meta_cursor_and_resub(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    thread_id: &str,
    outbound: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    let empty = empty_meta_cursor();
    d.thread_meta_cursors
        .insert(thread_id.to_owned(), empty.clone());
    d.thread_meta_subs.remove(thread_id);
    d.subscribed_threads.remove(thread_id);
    let acc = active_account_id(d);
    persist_account_setting(
        store_mutex,
        &acc,
        &meta_cursor_setting_key(thread_id),
        serde_json::to_value(&empty).unwrap_or(Value::Null),
    );
    queue_thread_subscriptions(d, vec![thread_id.to_owned()], outbound);
}

fn clear_in_flight_meta_digest(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    thread_id: &str,
    digest: &str,
) {
    let before = d.pending_outbound_meta.len();
    d.pending_outbound_meta.retain(|p| {
        !(p.thread_id == thread_id && p.in_flight_digest.as_deref() == Some(digest))
    });
    if d.pending_outbound_meta.len() != before {
        persist_pending_meta_queue(d, store_mutex);
    }
}

fn persist_pending_meta_queue(d: &EngineData, store_mutex: &Mutex<Option<LocalStore>>) {
    let acc = active_account_id(d);
    persist_account_setting(
        store_mutex,
        &acc,
        SETTING_SYNC_PENDING_META,
        serde_json::to_value(&d.pending_outbound_meta).unwrap_or(Value::Array(vec![])),
    );
}

fn apply_and_queue_local_meta_update(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    thread_id: &str,
    field: &str,
    value: Value,
    outbound: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    let hlc = d.hlc_clock.tick(now_ms().max(0) as u64);
    let update = MetaUpdate {
        field: field.to_owned(),
        value,
        hlc,
    };
    apply_verified_meta_update(d, store_mutex, thread_id, update.clone(), None);

    // Coalesce pending updates for the same `(thread_id, field)` keeping the newest local HLC.
    d.pending_outbound_meta
        .retain(|p| !(p.thread_id == thread_id && p.update.field == field));
    d.pending_outbound_meta.push(PendingMetaUpdate {
        thread_id: thread_id.to_owned(),
        update,
        in_flight_digest: None,
    });
    persist_pending_meta_queue(d, store_mutex);
    flush_pending_meta_for_thread(d, store_mutex, thread_id, outbound);
}

fn flush_pending_meta_for_thread(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    thread_id: &str,
    outbound: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    if d.local_device_revoked || d.state.connection_state != ConnectionState::Connected {
        return;
    }
    let Some(rh) = d.relay_handle.clone() else {
        return;
    };
    // When using `metaResume`, wait until `meta_live` so `apps/account` accepts writes cleanly.
    if d.relay_supports_meta_resume
        && !d
            .thread_meta_subs
            .get(thread_id)
            .is_some_and(|sub| sub.live)
    {
        return;
    }
    let Some(keyring) = d.keyring.as_ref() else {
        return;
    };
    let Some((key_id, key_secret)) = d
        .thread_record_heads
        .get(thread_id)
        .and_then(|(epoch, _, _, kid)| {
            keyring
                .thread_key(thread_id, kid, *epoch)
                .map(|k| (kid.as_str(), *k))
        })
        .or_else(|| keyring.latest_thread_key(thread_id).map(|(kid, k)| (kid, *k)))
    else {
        return;
    };

    let mut changed = false;
    for item in &mut d.pending_outbound_meta {
        if item.thread_id != thread_id || item.in_flight_digest.is_some() {
            continue;
        }
        if let Ok(env) = build_meta(
            thread_id,
            key_id,
            &key_secret,
            &d.identity,
            &item.update,
            None,
        ) && let Ok(raw_json) = serde_json::to_string(&env)
        {
            let digest = meta_envelope_digest(raw_json.as_bytes());
            item.in_flight_digest = Some(digest);
            changed = true;
            outbound.push((rh.clone(), OutboundSyncAction::PublishMetaRaw { raw_json }));
        }
    }
    if changed {
        persist_pending_meta_queue(d, store_mutex);
    }
}

/// Cryptographically re-verifies cached protocol envelopes and restores verified offline state
/// from SQLCipher on cold restart. Never lowers verification and never deletes user data on corruption.
/// Where each stored item belongs in the timeline. Rows hold an item's latest version, but live the item stays
/// where it first appeared, so a restart must not move it. A user message is the exception: one that waited in
/// the queue belongs where it was sent to the agent.
fn timeline_item_order(rows: &[crate::local_store::TimelineRow]) -> HashMap<String, (i64, i64, i64)> {
    let position = |row: &crate::local_store::TimelineRow| {
        if row.item.get("kind").and_then(Value::as_str) == Some("user_message")
            && !snapshots::is_from_snapshot(row)
        {
            (row.epoch, row.seq, 0)
        } else {
            (row.first_epoch, row.first_seq, row.seed_order.unwrap_or(0))
        }
    };
    // Every attempt of a subtask shares one card.
    let task_of = |row: &crate::local_store::TimelineRow| {
        (row.item.get("kind").and_then(Value::as_str) == Some("task"))
            .then(|| row.item.pointer("/data/task").and_then(Value::as_str))
            .flatten()
            .map(str::to_owned)
    };
    let mut tasks: HashMap<String, (i64, i64, i64)> = HashMap::new();
    for row in rows {
        if let Some(task) = task_of(row) {
            let first = tasks.entry(task).or_insert_with(|| position(row));
            *first = (*first).min(position(row));
        }
    }
    rows.iter()
        .map(|row| {
            let at = task_of(row).and_then(|task| tasks.get(&task).copied());
            (row.item_id.clone(), at.unwrap_or_else(|| position(row)))
        })
        .collect()
}

fn restore_verified_state_from_store(
    d: &mut EngineData,
    store: &LocalStore,
    account_id: &str,
    warnings: &mut Vec<(String, String)>,
) -> Result<(), EngineError> {
    d.ended.load(store, account_id);

    // 1. Re-verify persisted DeviceList entries (`sync.devs.v0`).
    let mut devs_ok = false;
    if let Some(Value::Array(raw_devs)) = store.get_setting(Some(account_id), SETTING_SYNC_DEVS)?
        && !raw_devs.is_empty()
    {
        if let Ok(mut list) = DeviceList::new(account_id) {
            let mut failed = false;
            for entry in &raw_devs {
                if list.append(entry).is_err() {
                    failed = true;
                    break;
                }
            }
            if !failed && list.head().is_some() {
                devs_ok = true;
                d.local_device_revoked = list
                    .get(&d.identity.device)
                    .is_some_and(|info| info.revoked_seq.is_some());
                if d.local_device_revoked {
                    d.state.account_refusal = Some("revoked".into());
                    warnings.push((
                        "当前设备已被撤权".into(),
                        "离线缓存已以只读方式恢复，无法向中继发送新命令或元数据。".into(),
                    ));
                }
                let mut sign_pks = HashMap::new();
                let mut box_pks = HashMap::new();
                for entry in list.entries() {
                    if let Some(dev_id) = entry.get("device").and_then(Value::as_str)
                        && let Ok(info) = list.require_active(dev_id, Some(DeviceRole::Machine))
                    {
                        sign_pks.insert(info.device.clone(), info.sign);
                        box_pks.insert(info.device.clone(), info.box_pub);
                    }
                }
                d.machine_sign_pks = sign_pks;
                d.machine_box_pks = box_pks;
                d.device_list = Some(list);
            } else {
                warnings.push((
                    "设备链缓存校验失败".into(),
                    "联网后将从头重新验证设备链，未清空本地对话记录。".into(),
                ));
            }
        }
    }

    // 2. Re-open persisted sealed `grant` envelopes via `open_grant` into fresh `Keyring`.
    if devs_ok
        && let (Some(list), Some(keyring)) = (d.device_list.as_ref(), d.keyring.as_mut())
    {
        let mut grants_corrupted = false;
        if let Some(Value::Array(raw_grants)) =
            store.get_setting(Some(account_id), SETTING_SYNC_GRANTS)?
        {
            for raw in raw_grants {
                if raw["scope"].as_str().is_some_and(|s| d.ended.is_deleted(s)) {
                    continue;
                }
                match open_grant(&raw, list, &d.identity) {
                    Ok(opened) => {
                        if keyring.add_opened_grant(&opened).is_ok() {
                            d.verified_grant_envelopes.push(raw);
                        }
                    }
                    Err(_) => {
                        grants_corrupted = true;
                    }
                }
            }
        }
        if !grants_corrupted
            && let Some(cursor_val) =
                store.get_setting(Some(account_id), SETTING_SYNC_GRANT_CURSOR)?
            && let Some(c) = cursor_val.as_u64()
        {
            d.grant_cursor = c;
        } else if grants_corrupted {
            d.grant_cursor = 0;
            warnings.push((
                "部分授权缓存已过期或无法打开".into(),
                "联网后将重新增量拉取授权，本地内容已保留。".into(),
            ));
        }
    }

    machine_replacements::restore(d, store.get_setting(Some(account_id), machine_replacements::SETTING_KEPT)?);

    // 3. Re-verify persisted encrypted `disc` envelopes via `verify_and_open_discovery`.
    if devs_ok
        && let (Some(list), Some(keyring)) = (d.device_list.as_ref(), d.keyring.as_ref())
        && let Some(Value::Object(disc_map)) =
            store.get_setting(Some(account_id), SETTING_SYNC_DISCS)?
    {
        let mut restored_discs: Vec<(bosun_protocol::DiscoveryEnvelope, Value, Value)> = Vec::new();
        for (_author, raw) in disc_map {
            if let Ok((env, inv)) = verify_and_open_discovery::<Value>(&raw, list, keyring)
                && list
                    .require_active(&env.author, Some(DeviceRole::Machine))
                    .is_ok()
            {
                restored_discs.push((env, inv, raw));
            }
        }
        for (env, inv, raw) in restored_discs {
            d.latest_discovery_seq.insert(env.author.clone(), env.seq);
            d.verified_disc_envelopes.insert(env.author.clone(), raw);
            apply_verified_discovery_inventory(d, &env.author, &env.key, &inv);
        }
    }

    // 4. Restore threads, verified record cursors, timelines, and metadata from SQLCipher.
    for stored in store.list_threads()? {
        let tid = stored.id.clone();
        let snap = store.thread_state(&tid, true, Some(account_id))?;

        // Restore highest verified record cursor `(epoch, seq, head_hash, frame_key)`.
        if let Some(latest_cursor) = snap
            .cursors
            .iter()
            .max_by_key(|c| (c.position.epoch, c.position.seq))
            && let Some(hash_b64) = latest_cursor.head_hash.as_deref()
            && let Ok(hash_bytes) = from_b64u_fixed::<32>(hash_b64)
        {
            let frame_key = latest_cursor
                .frame_key
                .clone()
                .or_else(|| {
                    d.keyring
                        .as_ref()
                        .and_then(|k| k.latest_thread_key(&tid))
                        .map(|(kid, _)| kid.to_owned())
                })
                .unwrap_or_else(|| "k1".into());
            d.thread_record_heads.insert(
                tid.clone(),
                (
                    latest_cursor.position.epoch.max(0) as u64,
                    latest_cursor.position.seq.max(0) as u64,
                    hash_bytes,
                    frame_key,
                ),
            );
        }

        // Seed thread summary from persisted header before replaying records.
        let writer_id = d
            .keyring
            .as_ref()
            .and_then(|k| k.thread_writer(&tid))
            .map(str::to_owned)
            .unwrap_or_else(|| stored.machine_id.clone());
        let title = stored
            .header
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(UNREAD_TITLE)
            .to_owned();
        let machine_name = d
            .state
            .machines
            .iter()
            .find(|m| m.id == writer_id)
            .map(|m| m.name.clone())
            .or_else(|| {
                stored
                    .header
                    .get("machineName")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| UNNAMED_MACHINE.to_owned());
        let rt = stored
            .header
            .get("runtime")
            .and_then(Value::as_str)
            .and_then(parse_wire_runtime_id)
            .unwrap_or(RuntimeId::Claude);
        let cap = effective_cap_for(d, &writer_id, rt);
        let raw_mode = stored
            .header
            .get("mode")
            .and_then(Value::as_str)
            .and_then(parse_wire_permission_mode)
            .unwrap_or(PermissionMode::AutoEdit);
        let permission_mode = match cap {
            Some(c) => PermissionMode::strictest(raw_mode, c),
            None => canonical_permission_mode(raw_mode),
        };
        let workspace_mode = match stored.header.get("workspaceMode").and_then(Value::as_str) {
            Some("main_dir") => WorkspaceMode::MainDir,
            Some("scratch") => WorkspaceMode::Scratch,
            _ => WorkspaceMode::Worktree,
        };
        let mut summary = ThreadSummaryView {
            id: tid.clone(),
            title,
            machine_id: writer_id.clone(),
            machine_name,
            project_id: stored.project_id.clone(),
            project_name: stored
                .header
                .get("projectName")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| stored.project_id.clone()),
            runtime: rt,
            runtime_epoch: stored
                .header
                .get("runtimeEpoch")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            model: stored
                .header
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            effort: stored
                .header
                .get("effort")
                .and_then(Value::as_str)
                .map(str::to_owned),
            fast: stored
                .header
                .get("fast")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            permission_mode,
            workspace_mode,
            branch: stored
                .header
                .get("branch")
                .and_then(Value::as_str)
                .map(str::to_owned),
            work_status: WorkStatus::Done,
            badge: if stored.unread > 0 {
                ThreadBadge::Unread
            } else {
                ThreadBadge::Done
            },
            unread_count: stored.unread.max(0) as u32,
            pending_attention_count: 0,
            pinned: stored.pinned,
            archived: stored.archived,
            preview: String::new(),
            updated_at_ms: stored
                .header
                .get("updatedAtMs")
                .and_then(Value::as_i64)
                .unwrap_or_else(now_ms),
            project: ThreadProjectView::default(),
        };
        read_thread_identity(&mut summary, &stored.header);
        d.state.threads.push(summary.clone());
        d.thread_details.insert(
            tid.clone(),
            ThreadDetailView {
                summary,
                timeline: vec![],
                streaming_text: None,
                streaming_reasoning: None,
                is_running: false,
                is_starting: false,
                queued_messages: vec![],
                context_used_tokens: 0,
                context_limit_tokens: 200_000,
                run_usage: vec![],
                changed_files: vec![],
                item_runtimes: Default::default(),
                item_runs: Default::default(),
                turns: Default::default(),
                attachment_refs: Default::default(),
                attachments_ready: 0,
                run_runtimes: Default::default(),
            },
        );

        // Replay persisted timeline records in chronological order so offline view has full content.
        let mut rows: Vec<crate::local_store::TimelineRow> = Vec::new();
        let mut before: Option<crate::local_store::TimelineCursor> = None;
        loop {
            // `LocalStore::timeline` clamps every page to 200 rows (newest first).
            let page = store.timeline(&tid, before.take(), 200, false)?;
            let page_len = page.len();
            if let Some(oldest) = page.last() {
                before = Some(crate::local_store::TimelineCursor {
                    epoch: oldest.epoch,
                    seq: oldest.seq,
                    first_epoch: Some(oldest.first_epoch),
                    first_seq: Some(oldest.first_seq),
                    item_id: Some(oldest.item_id.clone()),
                    seed_order: oldest.seed_order,
                });
            }
            rows.extend(page);
            if page_len < 200 || rows.len() >= RESTORE_TIMELINE_MAX_ROWS {
                break;
            }
        }
        // The items of a snapshot share its position. Their time tells which one changed last.
        rows.sort_by_key(|r| (r.epoch, r.seq, r.item["ts"].as_i64(), r.seed_order));
        let order = timeline_item_order(&rows);
        for row in rows {
            if is_incoming_unread_record(&row.item) {
                let closed = snap.cursors.iter().find(|c| {
                    snapshots::is_from_snapshot(&row) && c.position.epoch == row.epoch - 1
                });
                let (epoch, seq) =
                    closed.map_or((row.epoch, row.seq), |c| (c.position.epoch, c.position.seq));
                let pos = ReadPosition {
                    epoch: epoch.max(0) as u64,
                    seq: seq.max(0) as u64,
                };
                d.thread_latest_incoming_pos
                    .entry(tid.clone())
                    .and_modify(|cur| {
                        if compare_read_position(pos, *cur) == std::cmp::Ordering::Greater {
                            *cur = pos;
                        }
                    })
                    .or_insert(pos);
            }
            apply_verified_record_body(d, &tid, &writer_id, &row.item);
        }
        if let Some(detail) = d.thread_details.get_mut(&tid) {
            detail.timeline.sort_by_key(|it| {
                let item = it.id().split("::fc::").next().unwrap_or_default();
                order.get(item).copied().unwrap_or((i64::MAX, i64::MAX, i64::MAX))
            });
        }

        // Restore persisted MetaState, HLC clock, seen digests, and meta stream cursor.
        let now_u64 = now_ms().max(0) as u64;
        let meta_state = d.thread_meta_states.entry(tid.clone()).or_default();
        for sm in snap.meta {
            let hlc = Hlc {
                wall: sm.hlc.wall.max(0) as u64,
                n: sm.hlc.n.max(0) as u64,
                dev: sm.hlc.dev,
            };
            d.hlc_clock.observe(&hlc, now_u64);
            let _ = merge_meta(
                meta_state,
                MetaUpdate {
                    field: sm.field,
                    value: sm.value,
                    hlc,
                },
            );
        }
        for env in snap.meta_envelopes {
            if let Ok(raw) = serde_json::to_string(&env) {
                d.seen_meta_digests
                    .insert(meta_envelope_digest(raw.as_bytes()));
            }
        }
        if let Some(cur_val) = store.get_setting(Some(account_id), &meta_cursor_setting_key(&tid))?
            && let Ok(cursor) = parse_meta_stream_cursor(&cur_val)
        {
            d.thread_meta_cursors.insert(tid.clone(), cursor);
        }

        // Re-apply persisted pinned/archived/title/workStatus & recompute unread against readUpTo.
        if let Some(ms) = d.thread_meta_states.get(&tid).cloned() {
            let pinned = ms
                .fields
                .get("pinned")
                .and_then(|(v, _)| v.as_bool())
                .unwrap_or(stored.pinned);
            let archived = ms
                .fields
                .get("archived")
                .and_then(|(v, _)| v.as_bool())
                .unwrap_or(stored.archived);
            let title_opt = ms
                .fields
                .get("title")
                .and_then(|(v, _)| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned);
            let task_fields = task_fields_of(&ms);
            update_thread_summary(d, &tid, |summary| summary.project.task_fields = task_fields.clone());
            if let Some(to) = moved_to_of(&ms) {
                update_thread_summary(d, &tid, |summary| {
                    summary.project.moved_to = Some(to.clone());
                });
            }
            if let Some(detail) = d.thread_details.get_mut(&tid) {
                detail.summary.pinned = pinned;
                detail.summary.archived = archived;
                if let Some(ref t) = title_opt {
                    detail.summary.title = t.clone();
                }
            }
            if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == tid) {
                sum.pinned = pinned;
                sum.archived = archived;
                if let Some(t) = title_opt {
                    sum.title = t;
                }
            }
        }
        recompute_thread_unread_from_meta(d, &tid);
    }

    // 5. Restore queued offline outbound metadata updates for next connect.
    if let Some(val) = store.get_setting(Some(account_id), SETTING_SYNC_PENDING_META)?
        && let Ok(mut pending) = serde_json::from_value::<Vec<PendingMetaUpdate>>(val)
    {
        for p in &mut pending {
            p.in_flight_digest = None;
            d.hlc_clock.observe(&p.update.hlc, now_ms().max(0) as u64);
        }
        d.pending_outbound_meta = pending;
    }

    // Select first active (non-archived) thread if present so offline view shows content immediately.
    let initial_sel = d
        .state
        .threads
        .iter()
        .find(|t| !t.archived)
        .or_else(|| d.state.threads.first())
        .map(|t| t.id.clone());
    recompute_attention(&mut d.state, &d.thread_details);
    sync_active_thread(d, initial_sel);
    ended_threads::mark_removed_machines(d);
    Ok(())
}

fn rejection(result: &Value) -> CommandFailure {
    let code = result
        .get("reason")
        .and_then(Value::as_str)
        .unwrap_or("rejected")
        .to_owned();
    if let Some(to) = result["to"].as_str().filter(|_| matches!(code.as_str(), "moving" | "closed")) {
        return CommandFailure::Moved { code, to: to.to_owned() };
    }
    match (result["retryAt"].as_i64(), result["detail"].as_str().map(str::to_owned)) {
        (None, None) => CommandFailure::Rejected(code),
        (retry_at, detail) => CommandFailure::Refused { code, retry_at, detail },
    }
}

fn update_thread_summary(
    d: &mut EngineData,
    thread_id: &str,
    mut change: impl FnMut(&mut ThreadSummaryView),
) {
    if let Some(detail) = d.thread_details.get_mut(thread_id) {
        change(&mut detail.summary);
    }
    if let Some(summary) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
        change(summary);
    }
}

/// Reads a thread's place in a project from its record, or from the header kept on this device.
fn read_thread_identity(summary: &mut ThreadSummaryView, header: &Value) {
    let other_thread = |pointer: &str| {
        header
            .pointer(pointer)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty() && *id != summary.id)
            .map(str::to_owned)
    };
    let parent = other_thread("/parentThread").or_else(|| other_thread("/parent/thread"));
    let home = other_thread("/home");
    let continues = other_thread("/continues");
    let ticket = other_thread("/ticket");
    let task = other_thread("/task").or_else(|| other_thread("/parent/task"));
    let attempt = other_thread("/attempt")
        .or_else(|| other_thread("/parent/attempt"))
        .and_then(|id| id.rsplit_once(".a")?.1.parse().ok());
    let project = &mut summary.project;
    project.parent_thread_id = parent.or(project.parent_thread_id.take());
    project.home_thread_id = home.or(project.home_thread_id.take());
    project.continues = continues.or(project.continues.take());
    project.task_id = task.or(project.task_id.take());
    project.task_attempt = attempt.or(project.task_attempt);
    project.ticket_id = ticket.or(project.ticket_id.take());
    project.stages = header.get("stages").and_then(Value::as_str).map(str::to_owned).or(project.stages.take());
    project.imported |= header.get("importedFrom").is_some();
    let own = header.get("machine").is_none_or(|machine| machine == summary.machine_id.as_str());
    if own && !["continuedFrom", "importedFrom", "parent"].iter().any(|field| header.get(field).is_some()) {
        project.forked_from = header.get("forkedFrom").filter(|origin| origin.is_object()).cloned().or(project.forked_from.take());
    }
    if header.get("role").and_then(Value::as_str) == Some("project") {
        project.role = Some("project".into());
    }
    if let Some(created) = header.get("createdAt").and_then(Value::as_i64) {
        project.created_at_ms = Some(created);
    }
}

/// Live messages that wait for a window. One that is further behind misses the oldest.
const DIRECT_EVENTS: usize = 1024;

/// How long to wait for the machine's answer, or nothing for a command that is not about GitHub.
fn github_command_timeout(op: &str) -> Option<Duration> {
    let seconds = match op {
        "github.preview" | "github.previewPage" => 60,
        "pr.mergeTarget" => 20,
        "pr.merge" => 60,
        "pr.checkout" => 90,
        _ => return None,
    };
    Some(Duration::from_secs(seconds))
}

/// Signs Codex or Claude Code in on a machine. Its `key` is sealed here, before anything else sees the command.
const RUNTIME_SIGN_IN: &str = "runtime_sign_in";
/// The machine starts the CLI, and may ask its login shell for a key first.
const RUNTIME_SIGN_IN_TIMEOUT: Duration = Duration::from_secs(60);

/// What a user may change or list on a machine from its settings, each a signed command of its own.
const MACHINE_OPS: &[&str] = &[
    RUNTIME_SIGN_IN,
    "machine_runtime_set",
    "machine_rename",
    "machine_usage_consent_set",
    "machine_task_policy_set",
    "runtime_update_checks_set",
    "development_ports_set",
    "terminal_policy_set",
    "machine_usage_source_add",
    "machine_usage_source_refresh",
    "machine_usage_source_remove",
    "usage_history_import",
    "permission_rule_list",
    "permission_rule_revoke",
    "native_rule_revoke",
    "mcp_tool_setting",
    "mcp_rule_revoke",
    "project_remove",
    "project_workspaces",
    "workspace_action",
    "scratch_list",
    "scratch_remove",
    "thread_delete",
    "artifact_reply",
    "artifact_delete",
    "webhook_create",
    "webhook_list",
    "webhook_pause",
    "webhook_delete",
    "webhook_ingest",
    "plan_lifecycle_list",
    "plan_lifecycle_update",
    "plan_lifecycle_confirm",
    "plan_lifecycle_request_revision",
    "plan_lifecycle_pause",
    "plan_lifecycle_resume",
    "plan_lifecycle_complete",
    "plan_lifecycle_cancel",
    "child_decision_list",
    "child_decision_answer",
    "delivery_watch_list",
    "delivery_watch_event",
    "delivery_watch_cancel",
    "browser_share_list",
    "browser_share_create",
    "browser_share_revoke",
];
const MACHINE_SETTING_TTL_MS: i64 = 30_000;
/// The same limit as in the browser (`MAX_WEB_SITE_ARCHIVE_BYTES`).
const MAX_SITE_PREVIEW_BYTES: u64 = 32 * 1024 * 1024;

/// What the clients read of a machine's inventory with the readers they share (`machine-settings.ts` in client-core).
const MACHINE_REPORT_KEYS: &[&str] = &[
    "leftAccount",
    "machineSettings",
    "runtimeUpdateChecks",
    "runtimeBilling",
    "runtimeSignIn",
    "gatewayModels",
    "developmentPorts",
    "terminalInstance",
    "terminalPolicy",
    "ownTaskDecision",
    "taskPolicyPeerReset",
    "taskOrchestrationV1",
    "taskProfileChildren",
    "taskIntegration",
    "usageImport",
    "workspaceCleanup",
    "workspaceAttach",
    "scratchDirectoryManagement",
    "projectRemoval",
    "attachmentRead",
    "threadDeletion",
    "threadFork",
    "nativeImport",
    "mcpServers",
    "permissionCaps",
    "sshHost",
    "homeDirectory",
];

const RUNTIME_REPORT_KEYS: &[&str] = &["accountCount", "privacy", "update", "buildState", "relaysQuestions", "apiKeyHost"];

fn report_of(source: &Value, keys: &[&str]) -> Option<Value> {
    let found: serde_json::Map<String, Value> = keys
        .iter()
        .filter_map(|&key| Some((key.to_owned(), source.get(key)?.clone())))
        .collect();
    (!found.is_empty()).then_some(Value::Object(found))
}

/// The X25519 box public key of `machine_id`, taken from the verified device list (the machine
/// must be an active device with the machine role) or, before a list exists, from the verified
/// local-direct key map. Commands and secrets for a machine are only ever sealed to this key.
fn active_machine_box_key(d: &EngineData, machine_id: &str) -> Result<[u8; 32], EngineError> {
    match d.device_list.as_ref().filter(|l| l.head().is_some()) {
        Some(list) => list
            .require_active(machine_id, Some(DeviceRole::Machine))
            .ok()
            .map(|info| info.box_pub),
        None => d.machine_box_pks.get(machine_id).copied(),
    }
    .ok_or_else(|| EngineError::MachineNotFound(machine_id.to_owned()))
}

/// A machine keeps the tasks other machines send it in a thread of its own. It is no conversation, so it stays out
/// of the thread list. Its details stay, for syncing.
fn is_incoming_tasks_record(kind: &str, data: &Value) -> bool {
    kind == "task_request"
        || (kind == "thread" && data.get("purpose").and_then(Value::as_str) == Some("incoming_tasks"))
}

fn hide_incoming_tasks_thread(d: &mut EngineData, thread_id: &str) {
    d.state.threads.retain(|t| t.id != thread_id);
    if d.state.selected_thread_id.as_deref() == Some(thread_id) {
        sync_active_thread(d, None);
    }
}

/// Keeps the newest record of one request. The clients read it, so they check it in one place.
fn upsert_incoming_task(d: &mut EngineData, thread_id: &str, machine_id: &str, body: &Value) {
    let view = IncomingTaskView {
        thread_id: thread_id.to_owned(),
        machine_id: machine_id.to_owned(),
        record: body.clone(),
    };
    let slot = d
        .state
        .incoming_tasks
        .iter_mut()
        .find(|t| t.thread_id == thread_id && t.record["item"] == body["item"]);
    match slot {
        Some(slot) => *slot = view,
        None => d.state.incoming_tasks.push(view),
    }
}

fn apply_verified_record_body(
    d: &mut EngineData,
    thread_id: &str,
    writer_id: &str,
    body: &Value,
) {
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or_default();
    let item_id = body
        .get("item")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let status = body
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("completed");
    let ts = body.get("ts").and_then(Value::as_i64).unwrap_or_else(now_ms);
    let data = body.get("data").cloned().unwrap_or_else(|| json!({}));

    // Some of the kinds below take `data` with them.
    let runtime = data.get("runtime").and_then(Value::as_str).and_then(parse_wire_runtime_id);
    let attachments = data["attachments"].as_array().cloned();
    // The user wrote the message, and its run began with it.
    let mut opens_turn = false;

    let machine_name = d
        .state
        .machines
        .iter()
        .find(|m| m.id == writer_id)
        .map(|m| m.name.clone())
        .unwrap_or_else(|| UNNAMED_MACHINE.to_owned());

    if !d.thread_details.contains_key(thread_id) {
        let initial_rt = data
            .get("runtime")
            .and_then(Value::as_str)
            .and_then(parse_wire_runtime_id)
            .unwrap_or(RuntimeId::Claude);
        let base_default = PermissionMode::AutoEdit;
        let default_mode = match effective_cap_for(d, writer_id, initial_rt) {
            Some(c) => PermissionMode::strictest(base_default, c),
            None => base_default,
        };
        let summary = ThreadSummaryView {
            id: thread_id.to_owned(),
            title: data
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(UNREAD_TITLE)
                .to_owned(),
            machine_id: writer_id.to_owned(),
            machine_name: machine_name.clone(),
            project_id: None,
            project_name: None,
            runtime: initial_rt,
            runtime_epoch: 0,
            model: String::new(),
            effort: None,
            fast: false,
            permission_mode: default_mode,
            // A thread in its own worktree also has a `workspace` record.
            workspace_mode: WorkspaceMode::MainDir,
            branch: None,
            work_status: WorkStatus::InProgress,
            badge: ThreadBadge::Done,
            unread_count: 0,
            pending_attention_count: 0,
            pinned: false,
            archived: false,
            preview: String::new(),
            updated_at_ms: ts,
            project: ThreadProjectView::default(),
        };
        let listed = !is_incoming_tasks_record(kind, &data);
        if listed {
            d.state.threads.insert(0, summary.clone());
        }
        d.thread_details.insert(
            thread_id.to_owned(),
            ThreadDetailView {
                summary,
                timeline: vec![],
                streaming_text: None,
                streaming_reasoning: None,
                is_running: false,
                is_starting: false,
                queued_messages: vec![],
                context_used_tokens: 0,
                context_limit_tokens: 200_000,
                run_usage: vec![],
                changed_files: vec![],
                item_runtimes: Default::default(),
                item_runs: Default::default(),
                turns: Default::default(),
                attachment_refs: Default::default(),
                attachments_ready: 0,
                run_runtimes: Default::default(),
            },
        );
        if listed && d.state.selected_thread_id.is_none() {
            sync_active_thread(d, Some(thread_id.to_owned()));
        }
    }
    if is_incoming_tasks_record(kind, &data) {
        hide_incoming_tasks_thread(d, thread_id);
    }

    if kind == "user_message" && !matches!(status, "pending" | "waiting" | "cancelled") {
        title_unnamed_thread(d, thread_id, data["text"].as_str().unwrap_or_default());
    }

    match kind {
        "task_request" => upsert_incoming_task(d, thread_id, writer_id, body),
        "project_context" => {
            if data.get("rev").and_then(Value::as_u64).is_some() {
                update_thread_summary(d, thread_id, |summary| {
                    summary.project.project_context = Some(data.clone());
                });
            }
        }
        "thread_brief" => {
            let mut brief = data.clone();
            brief["ts"] = json!(ts);
            let current = item_id == "itm_brief";
            update_thread_summary(d, thread_id, |summary| {
                let project = &mut summary.project;
                keep_brief(if current { &mut project.brief } else { &mut project.brief_before }, brief.clone());
            });
        }
        "limit" => {
            let limit = json!({ "run": body["run"], "status": status, "data": data, "ts": ts });
            update_thread_summary(d, thread_id, |summary| {
                let newer = summary.project.limit.as_ref().and_then(|limit| limit["ts"].as_i64()).is_none_or(|old| old <= ts);
                if newer {
                    summary.project.limit = Some(limit.clone());
                }
            });
        }
        "notice" if item_id == "itm_pr_snapshot" => {
            update_thread_summary(d, thread_id, |summary| {
                let known = &mut summary.project.pull_request;
                if known.as_ref().and_then(|known| known["ts"].as_i64()).is_none_or(|old| old <= ts) {
                    *known = Some(json!({ "data": data, "ts": ts }));
                }
            });
        }
        "project_ticket" => {
            if data["id"].is_string() && data["rev"].is_u64() {
                let mut ticket = data.clone();
                ticket["ts"] = json!(ts);
                update_thread_summary(d, thread_id, |summary| keep_ticket(&mut summary.project.tickets, ticket.clone()));
            }
        }
        "thread_moved" => {
            let state = data
                .get("state")
                .and_then(|state| serde_json::from_value::<ThreadMoveState>(state.clone()).ok());
            if let (Some(state), Some(to)) = (state, data.get("to").and_then(Value::as_str)) {
                update_thread_summary(d, thread_id, |summary| {
                    summary.project.move_record = Some(ThreadMoveView {
                        state,
                        to: to.to_owned(),
                        at: ts,
                    });
                });
            }
        }
        "thread_result" => {
            let text = data.get("summary").and_then(Value::as_str).unwrap_or_default().trim();
            if !text.is_empty() {
                update_thread_summary(d, thread_id, |summary| {
                    summary.project.result = Some(ThreadResultView {
                        summary: text.to_owned(),
                        ts,
                    });
                    summary.updated_at_ms = summary.updated_at_ms.max(ts);
                });
                if let Some(detail) = d.thread_details.get_mut(thread_id) {
                    // A thread that was continued and finished again shows its result at the end.
                    detail.timeline.retain(|item| item.id() != item_id);
                    detail.timeline.push(TimelineItemView::ThreadResult {
                        id: item_id.clone(),
                        markdown: text.to_owned(),
                        ts_ms: ts,
                    });
                }
            }
        }
        "thread" => {
            update_thread_summary(d, thread_id, |summary| read_thread_identity(summary, &data));
            let rt_opt = data
                .get("runtime")
                .and_then(Value::as_str)
                .and_then(parse_wire_runtime_id);
            let prev_rt = d.thread_details[thread_id].summary.runtime;
            let effective_rt = rt_opt.unwrap_or(prev_rt);
            let runtime_changed = rt_opt.is_some_and(|rt| rt != prev_rt);
            let runtime_epoch = data
                .get("runtimeEpoch")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let header_machine = data
                .get("machine")
                .and_then(Value::as_str)
                .unwrap_or(writer_id);
            if status == "completed" && header_machine == writer_id {
                d.verified_thread_headers.insert(
                    thread_id.to_owned(),
                    VerifiedThreadHeader {
                        writer_id: writer_id.to_owned(),
                        runtime: effective_rt,
                        runtime_epoch,
                        imported: data.get("importedFrom").is_some(),
                    },
                );
            }
            let cap = effective_cap_for(d, writer_id, effective_rt);
            let mode_opt = data
                .get("mode")
                .and_then(Value::as_str)
                .and_then(parse_wire_permission_mode)
                .map(|m| match cap {
                    Some(c) => PermissionMode::strictest(m, c),
                    None => canonical_permission_mode(m),
                });
            let title_opt = data
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned);
            if let Some(title) = title_opt.as_ref() {
                d.record_titles.insert(thread_id.to_owned(), title.clone());
            }
            // A rename from any device wins over the title in the record.
            let title_opt = shown_thread_title(d, thread_id);
            let model_opt = data
                .get("model")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned);
            let effort_opt = data
                .get("effort")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned);
            let clear_effort =
                matches!(data.get("effort"), Some(Value::Null)) || (runtime_changed && effort_opt.is_none());
            let fast_opt = data.get("fast").and_then(Value::as_bool);
            let clear_fast =
                matches!(data.get("fast"), Some(Value::Null)) || (runtime_changed && fast_opt.is_none());
            let (proj_id_opt, proj_name_opt, ws_mode_opt) = match data.get("project") {
                Some(Value::Null) => (Some(None), Some(None), Some(WorkspaceMode::Scratch)),
                Some(Value::Object(po)) => {
                    let pid = po.get("id").and_then(Value::as_str).map(str::to_owned);
                    let pname = po
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .or_else(|| {
                            pid.as_deref().and_then(|id| {
                                d.state
                                    .projects
                                    .iter()
                                    .find(|p| p.id == id && p.machine_id == writer_id)
                                    .map(|p| p.name.clone())
                            })
                        });
                    (Some(pid), Some(pname), None)
                }
                _ => (None, None, None),
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                detail.summary.machine_id = writer_id.to_owned();
                detail.summary.machine_name = machine_name.clone();
                detail.summary.runtime_epoch = runtime_epoch;
                if let Some(m) = mode_opt {
                    detail.summary.permission_mode = m;
                }
                if let Some(rt) = rt_opt {
                    detail.summary.runtime = rt;
                }
                if let Some(ref t) = title_opt {
                    detail.summary.title = t.clone();
                }
                if let Some(ref model) = model_opt {
                    detail.summary.model = model.clone();
                } else if runtime_changed {
                    detail.summary.model.clear();
                }
                if let Some(ref effort) = effort_opt {
                    detail.summary.effort = Some(effort.clone());
                } else if clear_effort {
                    detail.summary.effort = None;
                }
                if let Some(fast) = fast_opt {
                    detail.summary.fast = fast;
                } else if clear_fast {
                    detail.summary.fast = false;
                }
                if let Some(pid) = proj_id_opt.clone() {
                    detail.summary.project_id = pid;
                }
                if let Some(pname) = proj_name_opt.clone() {
                    detail.summary.project_name = pname;
                }
                if let Some(ws) = ws_mode_opt {
                    detail.summary.workspace_mode = ws;
                }
                detail.summary.updated_at_ms = detail.summary.updated_at_ms.max(ts);
            }
            if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                sum.machine_id = writer_id.to_owned();
                sum.machine_name = machine_name;
                sum.runtime_epoch = runtime_epoch;
                if let Some(m) = mode_opt {
                    sum.permission_mode = m;
                }
                if let Some(rt) = rt_opt {
                    sum.runtime = rt;
                }
                if let Some(t) = title_opt {
                    sum.title = t;
                }
                if let Some(model) = model_opt {
                    sum.model = model;
                } else if runtime_changed {
                    sum.model.clear();
                }
                if let Some(effort) = effort_opt {
                    sum.effort = Some(effort);
                } else if clear_effort {
                    sum.effort = None;
                }
                if let Some(fast) = fast_opt {
                    sum.fast = fast;
                } else if clear_fast {
                    sum.fast = false;
                }
                if let Some(pid) = proj_id_opt {
                    sum.project_id = pid;
                }
                if let Some(pname) = proj_name_opt {
                    sum.project_name = pname;
                }
                if let Some(ws) = ws_mode_opt {
                    sum.workspace_mode = ws;
                }
                sum.updated_at_ms = sum.updated_at_ms.max(ts);
            }
        }
        "workspace" | "workspace_attachment" => {
            // Absent when the machine does not say whether this work exists anywhere else.
            let changed = |key: &str| {
                data.get(key)
                    .map(|v| v.as_bool().unwrap_or(false) || v.as_u64().is_some_and(|n| n > 0))
            };
            let local_changes = match (changed("dirty"), changed("unpushed")) {
                (None, None) => None,
                (dirty, unpushed) => Some(dirty == Some(true) || unpushed == Some(true)),
            };
            let detail = d.thread_details.get_mut(thread_id).map(|t| &mut t.summary);
            let listed = d.state.threads.iter_mut().find(|t| t.id == thread_id);
            for sum in detail.into_iter().chain(listed) {
                sum.workspace_mode = WorkspaceMode::Worktree;
                sum.project.workspace_record = Some(json!({ "kind": kind, "data": data }));
                if let Some(local_changes) = local_changes {
                    sum.project.local_changes = local_changes;
                }
            }
        }
        "plan_review" => {
            let request_id = data
                .get("request")
                .and_then(Value::as_str)
                .unwrap_or(&item_id)
                .to_owned();
            let bind = data.get("bind").and_then(Value::as_str).map(str::to_owned);
            let plan_hash = data
                .get("planHash")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let markdown = data
                .get("markdown")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let resolution = data.get("resolution");
            let res_steps: Option<Vec<String>> = resolution
                .and_then(|r| r.get("steps"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                });
            let steps = res_steps.filter(|s| !s.is_empty()).unwrap_or_else(|| {
                markdown
                    .lines()
                    .map(|l| {
                        l.trim()
                            .trim_start_matches(|c: char| {
                                c.is_ascii_digit() || c == '.' || c == '-' || c == '*' || c == ' '
                            })
                            .trim()
                            .to_owned()
                    })
                    .filter(|l| !l.is_empty() && !l.starts_with('#'))
                    .collect()
            });

            let thread_rt = d.thread_details[thread_id].summary.runtime;
            let cap = effective_cap_for(d, writer_id, thread_rt);
            let raw_modes: Vec<PermissionMode> = data
                .get("modes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter_map(parse_wire_permission_mode)
                        .map(canonical_permission_mode)
                        .collect()
                })
                .unwrap_or_default();
            let mut allowed_modes: Vec<PermissionMode> = match cap {
                Some(c) if !raw_modes.is_empty() => raw_modes
                    .into_iter()
                    .filter(|m| canonical_mode_rank(*m) <= canonical_mode_rank(c))
                    .collect(),
                Some(c) => modes_up_to_cap(c),
                None => raw_modes,
            };
            if allowed_modes.is_empty() && cap.is_some() {
                allowed_modes.push(PermissionMode::ReadOnly);
            }

            let chosen_decisions_map = resolution
                .and_then(|r| r.get("decisions"))
                .and_then(Value::as_object);
            let decisions: Vec<PlanDecisionForkView> = data
                .get("decisions")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|entry| {
                            let id = entry.get("id").and_then(Value::as_str)?.to_owned();
                            let question = entry
                                .get("question")
                                .or_else(|| entry.get("prompt"))
                                .and_then(Value::as_str)?
                                .to_owned();
                            let options: Vec<String> = entry
                                .get("options")
                                .and_then(Value::as_array)?
                                .iter()
                                .filter_map(Value::as_str)
                                .map(str::to_owned)
                                .collect();
                            let recommended = entry
                                .get("recommended")
                                .or_else(|| entry.get("selected"))
                                .and_then(Value::as_str)
                                .map(str::to_owned);
                            let chosen = chosen_decisions_map
                                .and_then(|m| m.get(&id))
                                .and_then(Value::as_str)
                                .or_else(|| entry.get("chosen").and_then(Value::as_str))
                                .map(str::to_owned);
                            Some(PlanDecisionForkView {
                                id,
                                question,
                                options,
                                recommended,
                                chosen,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let chosen_mode = resolution
                .and_then(|r| r.get("effectiveMode").or_else(|| r.get("mode")))
                .and_then(Value::as_str)
                .and_then(parse_wire_permission_mode)
                .map(|m| match cap {
                    Some(c) => PermissionMode::strictest(m, c),
                    None => canonical_permission_mode(m),
                });
            let feedback = resolution
                .and_then(|r| r.get("feedback"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let res_decision = resolution
                .and_then(|r| r.get("decision"))
                .and_then(Value::as_str);
            let review_status = match status {
                "waiting" => PlanReviewStatus::Pending,
                "completed"
                    if res_decision != Some("decline")
                        && res_decision != Some("deny")
                        && res_decision != Some("reject") =>
                {
                    PlanReviewStatus::Approved
                }
                _ => PlanReviewStatus::ChangesRequested,
            };
            let pending_current_mode = if review_status == PlanReviewStatus::Pending {
                data.get("currentMode")
                    .and_then(Value::as_str)
                    .and_then(parse_wire_permission_mode)
                    .map(|m| match cap {
                        Some(c) => PermissionMode::strictest(m, c),
                        None => canonical_permission_mode(m),
                    })
            } else {
                None
            };
            let view = TimelineItemView::PlanReview {
                id: item_id.clone(),
                request_id: request_id.clone(),
                bind,
                plan_hash,
                title: data
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("执行计划")
                    .to_owned(),
                markdown,
                steps,
                allowed_modes,
                decisions,
                chosen_mode: if review_status == PlanReviewStatus::Approved {
                    chosen_mode
                } else {
                    None
                },
                continuous_auto_run: review_status == PlanReviewStatus::Approved,
                status: review_status,
                feedback,
                ts_ms: ts,
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                detail.summary.machine_id = writer_id.to_owned();
                detail.summary.machine_name = machine_name.clone();
                if let Some(slot) = detail.timeline.iter_mut().find(|it| {
                    (!item_id.is_empty() && it.id() == item_id)
                        || matches!(it, TimelineItemView::PlanReview { request_id: rid, .. } if rid == &request_id)
                }) {
                    *slot = view;
                } else {
                    detail.timeline.push(view);
                }
                if review_status == PlanReviewStatus::Approved
                    && let Some(applied) = chosen_mode
                {
                    detail.summary.permission_mode = applied;
                } else if let Some(cur) = pending_current_mode {
                    detail.summary.permission_mode = cur;
                }
                detail.summary.updated_at_ms = detail.summary.updated_at_ms.max(ts);
            }
            if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                sum.machine_id = writer_id.to_owned();
                sum.machine_name = machine_name;
                if review_status == PlanReviewStatus::Approved
                    && let Some(applied) = chosen_mode
                {
                    sum.permission_mode = applied;
                } else if let Some(cur) = pending_current_mode {
                    sum.permission_mode = cur;
                }
                sum.updated_at_ms = sum.updated_at_ms.max(ts);
            }
        }
        "task" => {
            let task_id = data
                .get("task")
                .and_then(Value::as_str)
                .unwrap_or(&item_id)
                .to_owned();
            let attempt_id = data
                .get("attempt")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let attempt_num = attempt_id
                .as_deref()
                .and_then(|a| a.rsplit(".a").next())
                .and_then(|n| n.parse::<u32>().ok())
                .unwrap_or(1);
            let task_status = match data.get("state").and_then(Value::as_str).unwrap_or(status) {
                "running" | "stalled" | "cancelling" => SubtaskStatus::Running,
                "paused" => SubtaskStatus::Paused,
                "waiting_input" | "waiting_approval" => SubtaskStatus::WaitingInput,
                "done" | "completed" => SubtaskStatus::Completed,
                "cancelled" => SubtaskStatus::Cancelled,
                "failed" | "declined" | "not_started" => SubtaskStatus::Failed,
                _ => SubtaskStatus::Queued,
            };
            // The daemon nests the target and the result. Older cards kept them flat.
            let text_at = |paths: &[&str]| {
                paths
                    .iter()
                    .filter_map(|path| data.pointer(path).and_then(Value::as_str))
                    .find(|text| !text.trim().is_empty())
            };
            let target_machine = text_at(&["/target/machine", "/target", "/machine"])
                .filter(|s| !s.is_empty())
                .unwrap_or(writer_id)
                .to_owned();
            let target_machine_name = d
                .state
                .machines
                .iter()
                .find(|m| m.id == target_machine)
                .map(|m| m.name.clone())
                .unwrap_or_else(|| UNNAMED_MACHINE.to_owned());
            let target_online = d
                .state
                .machines
                .iter()
                .find(|m| m.id == target_machine)
                .map(|m| m.online)
                .unwrap_or_else(|| d.online_devices.contains(&target_machine));
            let task_rt = text_at(&["/target/runtime", "/runtime"])
                .and_then(parse_wire_runtime_id)
                .unwrap_or(RuntimeId::Codex);
            let cap = effective_cap_for(d, &target_machine, task_rt);
            let task_mode = data
                .get("mode")
                .and_then(Value::as_str)
                .and_then(parse_wire_permission_mode)
                .map(|m| match cap {
                    Some(c) => PermissionMode::strictest(m, c),
                    None => canonical_permission_mode(m),
                });
            let thread_title = d
                .thread_details
                .get(thread_id)
                .map(|t| t.summary.title.clone())
                .unwrap_or_else(|| thread_id.to_owned());
            let title = data
                .get("title")
                .or_else(|| data.get("summary"))
                .and_then(Value::as_str)
                .unwrap_or(&task_id)
                .to_owned();
            let latest_output = text_at(&["/result/summary", "/result", "/resultSummary", "/summary", "/now", "/currentAction"])
                .unwrap_or_default()
                .to_owned();
            let progress_completed = data
                .pointer("/progress/completed")
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32;
            let progress_total = data
                .pointer("/progress/total")
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32;
            let sub = SubtaskView {
                id: task_id.clone(),
                thread_id: thread_id.to_owned(),
                thread_title,
                child_thread_id: data
                    .get("childThread")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                title: title.clone(),
                machine_id: target_machine,
                machine_name: target_machine_name,
                machine_online: target_online,
                runtime: task_rt,
                status: task_status,
                phase: data
                    .get("phase")
                    .and_then(Value::as_str)
                    .unwrap_or(match task_status {
                        SubtaskStatus::Completed => "done",
                        SubtaskStatus::Failed => "failed",
                        SubtaskStatus::Cancelled => "cancelled",
                        SubtaskStatus::WaitingInput => "blocked",
                        _ => "building",
                    })
                    .to_owned(),
                current_action: text_at(&["/now", "/currentAction"])
                    .unwrap_or_default()
                    .to_owned(),
                depends_on: data
                    .get("dependsOn")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default(),
                progress_completed,
                progress_total,
                blocking_reason: text_at(&["/pending/question", "/blockingReason"])
                    .map(str::to_owned),
                error_detail: text_at(&["/error", "/errorDetail", "/reason"])
                    .map(str::to_owned),
                result_summary: text_at(&["/result/summary", "/result", "/resultSummary"])
                    .map(str::to_owned),
                attempt: attempt_num,
                attempt_id,
                permission_mode: task_mode,
                can_retry: data["retry"]["action"].is_object(),
                latest_output: latest_output.clone(),
                offers: task_offers(&data, ts),
                open_question: data["openQuestions"]
                    .as_array()
                    .and_then(|open| open.iter().find(|q| q["answer"].is_null() && q["id"].is_string()))
                    .map(|q| json!({ "id": q["id"], "options": q["options"] })),
                updated_at_ms: ts,
            };
            if let Some(existing) = d.state.subtasks.iter_mut().find(|s| s.id == task_id) {
                *existing = sub;
            } else {
                d.state.subtasks.push(sub);
            }
            let card = TimelineItemView::SubtaskCard {
                id: if item_id.is_empty() {
                    format!("itm_sub_{task_id}")
                } else {
                    item_id.clone()
                },
                subtask_id: task_id.clone(),
                title,
                status: task_status,
                summary: latest_output,
                ts_ms: ts,
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                if let Some(slot) = detail.timeline.iter_mut().find(|it| {
                    (!item_id.is_empty() && it.id() == item_id)
                        || matches!(it, TimelineItemView::SubtaskCard { subtask_id: sid, .. } if sid == &task_id)
                }) {
                    *slot = card;
                } else {
                    detail.timeline.push(card);
                }
                detail.summary.updated_at_ms = detail.summary.updated_at_ms.max(ts);
            }
            if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                sum.updated_at_ms = sum.updated_at_ms.max(ts);
            }
        }
        "approval_request" => {
            let request_id = data
                .get("request")
                .and_then(Value::as_str)
                .unwrap_or(&item_id)
                .to_owned();
            let bind = data.get("bind").and_then(Value::as_str).map(str::to_owned);
            let ap_status = match status {
                "waiting" => ApprovalStatus::Pending,
                "completed" => {
                    if data.pointer("/resolution/decision").and_then(Value::as_str)
                        == Some("approve_session")
                    {
                        ApprovalStatus::ApprovedSession
                    } else {
                        ApprovalStatus::ApprovedOnce
                    }
                }
                "cancelled" => ApprovalStatus::Cancelled,
                _ => ApprovalStatus::Denied,
            };
            let changes = extract_file_change_entries(&data);
            let combined_diff = combine_file_change_diffs(&changes, data.get("diff").and_then(Value::as_str));
            let data_text = |key: &str| {
                data.get(key)
                    .and_then(Value::as_str)
                    .filter(|text| !text.trim().is_empty())
                    .map(str::to_owned)
            };
            let approval_type = data_text("type");
            let is_command = approval_type.as_deref() == Some("command");
            let command = approval_command_text(&data);
            let view = TimelineItemView::ApprovalRequest {
                id: item_id.clone(),
                request_id: request_id.clone(),
                bind,
                profile: data_text("profile"),
                once_only: is_once_only(&data),
                scopes: offered_scopes(&data),
                can_stop_turn: lists(&data, "choices", "cancel"),
                decline_note: decline_note(&data),
                tool: data
                    .get("tool")
                    .or_else(|| data.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("command")
                    .to_owned(),
                title: data_text("title")
                    .or_else(|| command.clone())
                    .or_else(|| data_text("path"))
                    .unwrap_or_else(|| "待审批操作".to_owned()),
                command_complete: is_command && command.is_some() && !approval_asks_for_more(&data),
                action: (approval_type.as_deref() == Some("tool"))
                    .then(|| data.get("action").cloned())
                    .flatten(),
                command: command
                    .or_else(|| if is_command { None } else { data_text("path") })
                    .or_else(|| data.pointer("/action/permissions").map(Value::to_string)),
                grants: approval_grants(&data),
                cwd: data_text("cwd").or_else(|| {
                    data.pointer("/action/cwd")
                        .and_then(Value::as_str)
                        .filter(|cwd| !cwd.is_empty())
                        .map(str::to_owned)
                }),
                hosts: approval_hosts(&data),
                approval_type,
                reason: data
                    .get("reason")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                effects: data.get("effects").filter(|effects| effects.is_object()).cloned(),
                diff: combined_diff,
                changes,
                status: ap_status,
                decision_id: data
                    .pointer("/resolution/by")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                resolution: data.get("resolution").filter(|resolution| resolution.is_object()).cloned(),
                ts_ms: ts,
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                if let Some(slot) = detail.timeline.iter_mut().find(|it| {
                    it.id() == item_id
                        || matches!(it, TimelineItemView::ApprovalRequest { request_id: rid, .. } if rid == &request_id)
                }) {
                    *slot = view;
                } else {
                    detail.timeline.push(view);
                }
            }
        }
        "usage" => {
            let count = |path: &str| data.pointer(path).and_then(Value::as_u64);
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                if let (Some(used), Some(size)) = (count("/context/used"), count("/context/size"))
                    && size > 0
                    && detail.run_usage.last().is_none_or(|run| run.ts_ms <= ts)
                {
                    detail.context_used_tokens = used;
                    detail.context_limit_tokens = size;
                }
                if count("/input").is_some() || count("/output").is_some() {
                    detail.run_usage.retain(|run| run.id != item_id);
                    detail.run_usage.push(RunUsageView {
                        id: item_id.clone(),
                        ts_ms: ts,
                        input: count("/input").unwrap_or(0),
                        cached_input: count("/cachedInput").unwrap_or(0),
                        output: count("/output").unwrap_or(0),
                        cost_micros: data["costUsd"]
                            .as_f64()
                            .filter(|cost| *cost >= 0.0)
                            .map(|cost| (cost * 1_000_000.0).round() as u64),
                    });
                    detail.run_usage.sort_by_key(|run| run.ts_ms);
                }
            }
        }
        // A subagent and Bosun's own tools have cards of their own.
        "command" | "tool_call"
            if data["subagent"].is_null() && data["server"].as_str() != Some("bosun") =>
        {
            let command = approval_command_text(&data);
            let tool = data["name"].as_str().unwrap_or(kind).to_owned();
            let mut shown = data.clone();
            let mut cut = false;
            cut_long_texts(&mut shown, &mut cut);
            if cut {
                shown["outputTruncated"] = true.into();
            }
            if data["attachments"].is_array() {
                shown["attachments"] = shown_attachments(&data).into();
            }
            let view = TimelineItemView::ToolCall {
                id: item_id.clone(),
                title: command.clone().unwrap_or_else(|| tool.clone()),
                tool,
                command,
                output: None,
                status: status.to_owned(),
                duration_ms: data["durationMs"].as_u64(),
                record: Some(serde_json::json!({ "kind": kind, "status": status, "data": shown })),
                ts_ms: ts,
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                if let Some(slot) = detail.timeline.iter_mut().find(|it| it.id() == item_id) {
                    *slot = view;
                } else {
                    detail.timeline.push(view);
                }
            }
        }
        "file_change" => {
            let changes = extract_file_change_entries(&data);
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                let base_id = if item_id.is_empty() {
                    format!("itm_fc_{ts}")
                } else {
                    item_id.clone()
                };
                let prefix = format!("{base_id}::fc::");
                if !changes.is_empty() {
                    let next_ids: HashSet<String> = changes
                        .iter()
                        .map(|ch| {
                            if changes.len() == 1 {
                                base_id.clone()
                            } else {
                                format!("{prefix}{}", ch.path)
                            }
                        })
                        .collect();
                    // Remove any stale sub-entries from an earlier version of this same `file_change` item.
                    detail.timeline.retain(|it| {
                        let existing_id = it.id();
                        if existing_id == base_id || existing_id.starts_with(&prefix) {
                            next_ids.contains(existing_id)
                        } else {
                            true
                        }
                    });

                    for ch in changes {
                        let entry_id = if next_ids.len() == 1 {
                            base_id.clone()
                        } else {
                            format!("{prefix}{}", ch.path)
                        };
                        let raw = data["changes"]
                            .as_array()
                            .and_then(|all| all.iter().rfind(|raw| raw["path"].as_str().map(str::trim) == Some(&ch.path)))
                            .unwrap_or(&Value::Null);
                        let action_label = match ch.kind.as_deref() {
                            Some("create" | "add") => "创建",
                            Some("delete" | "remove") => "删除",
                            _ => "修改",
                        };
                        let view = TimelineItemView::FileEdit {
                            id: entry_id.clone(),
                            path: ch.path.clone(),
                            change_kind: ch.kind.clone(),
                            summary: format!("{action_label} {}", ch.path),
                            diff: ch.diff,
                            additions: ch.additions,
                            deletions: ch.deletions,
                            moved_to: raw["movePath"].as_str().filter(|to| *to != ch.path).map(str::to_owned),
                            truncated: raw["diffTruncated"] == true,
                            status: (status != "completed").then(|| status.to_owned()),
                            ts_ms: ts,
                        };
                        if let Some(slot) = detail.timeline.iter_mut().find(|it| it.id() == entry_id) {
                            *slot = view;
                        } else {
                            detail.timeline.push(view);
                        }
                    }
                }

                // Rebuild deduplicated `changed_files` from authoritative timeline `FileEdit` items.
                let mut seen_paths = HashSet::new();
                let mut next_changed = Vec::new();
                for it in &detail.timeline {
                    if let TimelineItemView::FileEdit { path, status, .. } = it
                        && !path.is_empty()
                        && status.as_deref().is_none_or(file_change_may_apply)
                        && seen_paths.insert(path.clone())
                    {
                        next_changed.push(path.clone());
                    }
                }
                detail.changed_files = next_changed;
                detail.summary.updated_at_ms = detail.summary.updated_at_ms.max(ts);
            }
            if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                sum.updated_at_ms = sum.updated_at_ms.max(ts);
            }
        }
        "question" => {
            let request_id = data
                .get("request")
                .and_then(Value::as_str)
                .unwrap_or(&item_id)
                .to_owned();
            let questions =
                data.get("questions").and_then(Value::as_array).cloned().unwrap_or_default();
            let first_q = questions.first();
            let answers: BTreeMap<String, QuestionAnswer> = data
                .get("answer")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .filter_map(|(id, a)| Some((id.clone(), serde_json::from_value(a.clone()).ok()?)))
                .collect();
            let first_answer =
                first_q.and_then(|q| q.get("id")).and_then(Value::as_str).and_then(|id| answers.get(id)).cloned();
            let prompt = first_q
                .and_then(|q| q.get("prompt"))
                .and_then(Value::as_str)
                .unwrap_or("请确认")
                .to_owned();
            let multi_select = first_q
                .and_then(|q| q.get("multiSelect").or_else(|| q.get("multi_select")))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let options: Vec<QuestionOption> = first_q
                .and_then(|q| q.get("options"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .enumerate()
                        .filter_map(|(i, o)| {
                            let label = o.get("label").and_then(Value::as_str)?.to_owned();
                            Some(QuestionOption {
                                id: format!("opt_{i}"),
                                label,
                                description: o
                                    .get("description")
                                    .and_then(Value::as_str)
                                    .map(str::to_owned),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let (selected, freeform_answer) =
                first_answer.map(|a| (a.selected, a.other)).unwrap_or_default();
            let view = TimelineItemView::QuestionCard {
                id: item_id.clone(),
                request_id: request_id.clone(),
                bind: data.get("bind").and_then(Value::as_str).map(str::to_owned),
                prompt,
                multi_select,
                options,
                questions,
                selected,
                freeform_answer,
                answers,
                answered: status != "waiting",
                skipped: !matches!(status, "waiting" | "completed"),
                follow_up: data.get("delivery").and_then(Value::as_str) == Some("follow_up"),
                linked: data["linked"] == true,
                resolved_at: data["resolution"]["at"].as_i64(),
                ts_ms: ts,
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                if let Some(slot) = detail.timeline.iter_mut().find(|it| {
                    it.id() == item_id
                        || matches!(it, TimelineItemView::QuestionCard { request_id: rid, .. } if rid == &request_id)
                }) {
                    *slot = view;
                } else {
                    detail.timeline.push(view);
                }
                follow_ups::settle(&mut detail.timeline, &detail.queued_messages);
            }
        }
        "secret_request" => {
            // A record without the request id or binding an answer needs gets no card: it could
            // only ever be shown, never answered.
            if let Some(rec) = parse_secret_request(body) {
                d.secret_wire.insert(
                    (thread_id.to_owned(), rec.request.clone()),
                    SecretWire {
                        item_id: rec.item.clone(),
                        bind: rec.bind.clone(),
                        offers_use: rec.consumer_host.is_some(),
                        offers_login: rec.login_runtime.is_some(),
                    },
                );
                if let Some(detail) = d.thread_details.get_mut(thread_id) {
                    let slot = detail.timeline.iter_mut().find(|it| {
                        it.id() == rec.item
                            || matches!(it, TimelineItemView::SecretRequest { request_id: rid, .. } if rid == &rec.request)
                    });
                    // A cancelled record replaces `reason` with its cancellation code, so the
                    // card keeps the description it already showed.
                    let description = rec.reason.unwrap_or_else(|| match slot.as_deref() {
                        Some(TimelineItemView::SecretRequest { description, .. }) => {
                            description.clone()
                        }
                        _ => String::new(),
                    });
                    let view = TimelineItemView::SecretRequest {
                        id: rec.item,
                        request_id: rec.request,
                        env_name: rec.label,
                        description,
                        status: rec.status,
                        url: rec.url,
                        consumer_host: rec.consumer_host,
                        login_runtime: rec.login_runtime,
                        ttl_secs: rec.ttl_secs,
                        delivered_mode: rec.delivered_mode,
                        expires_at: rec.expires_at,
                        delete_at: rec.delete_at,
                        cancel_reason: rec.cancel_reason,
                        ts_ms: ts,
                    };
                    match slot {
                        Some(slot) => *slot = view,
                        None => detail.timeline.push(view),
                    }
                }
            }
        }
        "user_message" => {
            opens_turn = status == "completed"
                && data["origin"] == "user"
                && (data["delivery"] == "new" || data["delivery"] == "queue")
                && data.get("via").is_none()
                && !item_id.starts_with("itm_task_result_");
            let text = data
                .get("text")
                .or_else(|| data.get("markdown"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            // `pending`/`waiting` messages are still in the daemon's queue, not in the conversation.
            // Agent-origin ones (wakes, subtask results) are not the user's to edit or remove.
            let from_user = data.get("origin").and_then(Value::as_str) != Some("agent");
            let queued = from_user && matches!(status, "pending" | "waiting");
            // Removed or expired before it was ever sent.
            let withdrawn = from_user && status == "cancelled" && data.get("queue").is_some();
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                if queued {
                    let attachment_count = data
                        .get("attachments")
                        .and_then(Value::as_array)
                        .map_or(0, Vec::len);
                    if let Some(message) =
                        detail.queued_messages.iter_mut().find(|m| m.id == item_id)
                    {
                        message.text = text.clone();
                        message.attachment_count = attachment_count;
                        message.answers = follow_ups::answers_of(&data);
                    } else {
                        detail.queued_messages.push(QueuedMessageView {
                            id: item_id.clone(),
                            text: text.clone(),
                            attachment_count,
                            queued_at_ms: ts,
                            answers: follow_ups::answers_of(&data),
                        });
                    }
                } else {
                    detail.queued_messages.retain(|m| m.id != item_id);
                }
            }
            if !queued && !withdrawn {
                let view = TimelineItemView::UserMessage {
                    id: item_id.clone(),
                    text: text.clone(),
                    attachments: vec![],
                    files: shown_attachments(&data),
                    steer: data["delivery"] == "steer",
                    via: shown_via(&data),
                    answers: follow_ups::answers_of(&data),
                    ts_ms: ts,
                };
                if let Some(detail) = d.thread_details.get_mut(thread_id) {
                    if let Some(slot) = detail.timeline.iter_mut().find(|it| it.id() == item_id) {
                        *slot = view;
                    } else {
                        detail.timeline.push(view);
                    }
                    detail.summary.updated_at_ms = detail.summary.updated_at_ms.max(ts);
                    detail.summary.preview = text.chars().take(90).collect();
                }
                if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                    sum.updated_at_ms = sum.updated_at_ms.max(ts);
                    sum.preview = text.chars().take(90).collect();
                }
            }
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                follow_ups::settle(&mut detail.timeline, &detail.queued_messages);
            }
        }
        "assistant_message" => {
            let markdown = data
                .get("markdown")
                .or_else(|| data.get("text"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let streaming = status == "running";
            let interrupted = matches!(status, "interrupted" | "cancelled");
            let buffered_text = d
                .thread_streams
                .get_mut(thread_id)
                .and_then(|s| s.assistant.as_mut())
                .filter(|b| b.item_id == item_id)
                .map(|buf| {
                    if streaming {
                        buf.push_durable(&markdown);
                    }
                    buf.assembled()
                });
            if !streaming {
                let stream = d.thread_streams.entry(thread_id.to_owned()).or_default();
                stream.finalized_items.insert(item_id.clone());
                if stream
                    .assistant
                    .as_ref()
                    .is_some_and(|buf| buf.item_id == item_id)
                {
                    stream.assistant = None;
                }
            }
            // If this is a `running` placeholder or an `interrupted`/`cancelled` record with empty
            // `text`, preserve the already-buffered streamed text rather than blanking it out.
            // A `running` record can also carry a durable prefix that is behind the live text.
            let effective_markdown = if let (true, Some(live)) = (streaming, &buffered_text) {
                live.clone()
            } else if streaming {
                let live = d
                    .thread_details
                    .get(thread_id)
                    .map(|detail| shown_stream_text(&detail.timeline, &item_id))
                    .unwrap_or_default();
                if live.starts_with(&markdown) {
                    live
                } else {
                    markdown
                }
            } else if interrupted && markdown.is_empty() {
                buffered_text.unwrap_or(markdown)
            } else {
                markdown
            };
            let view = TimelineItemView::AssistantMessage {
                id: item_id.clone(),
                markdown: effective_markdown.clone(),
                streaming,
                interrupted,
                model: data.get("model").and_then(Value::as_str).map(str::to_owned),
                ts_ms: ts,
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                if let Some(slot) = detail.timeline.iter_mut().find(|it| it.id() == item_id) {
                    *slot = view;
                } else {
                    detail.timeline.push(view);
                }
                if streaming {
                    detail.is_running = true;
                    if !effective_markdown.is_empty() {
                        detail.streaming_text = Some(effective_markdown.clone());
                    }
                } else {
                    detail.streaming_text = None;
                    // Only clear `is_running` when no authoritative `run` record is still active;
                    // completed intermediate commentary messages MUST NOT end a live run early.
                    if !d.active_run_items.contains_key(thread_id) {
                        detail.is_running = false;
                    }
                }
                detail.summary.updated_at_ms = detail.summary.updated_at_ms.max(ts);
                if !effective_markdown.is_empty() {
                    detail.summary.preview = effective_markdown.chars().take(90).collect();
                }
            }
            if let Some(sum) = d.state.threads.iter_mut().find(|t| t.id == thread_id) {
                sum.updated_at_ms = sum.updated_at_ms.max(ts);
                if !effective_markdown.is_empty() {
                    sum.preview = effective_markdown.chars().take(90).collect();
                }
            }
        }
        "reasoning" => {
            let text = data
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let summary = data
                .get("summary")
                .and_then(|v| {
                    v.as_str().map(str::to_owned).or_else(|| {
                        v.as_array().map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join(" · ")
                        })
                    })
                })
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| if status == "running" { "思考中".into() } else { "思考过程".into() });
            let streaming = status == "running";
            if !streaming {
                let stream = d.thread_streams.entry(thread_id.to_owned()).or_default();
                stream.finalized_items.insert(item_id.clone());
                if stream
                    .reasoning
                    .as_ref()
                    .is_some_and(|buf| buf.item_id == item_id)
                {
                    stream.reasoning = None;
                }
            }
            let effective_text = if streaming && text.is_empty() {
                d.thread_streams
                    .get(thread_id)
                    .and_then(|s| s.reasoning.as_ref())
                    .filter(|b| b.item_id == item_id)
                    .map(StreamItemBuffer::assembled)
                    .unwrap_or(text)
            } else {
                text
            };
            let view = TimelineItemView::Reasoning {
                id: item_id.clone(),
                summary,
                text: effective_text.clone(),
                duration_ms: data.get("durationMs").and_then(Value::as_u64),
                streaming,
                ts_ms: ts,
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                if let Some(slot) = detail.timeline.iter_mut().find(|it| it.id() == item_id) {
                    *slot = view;
                } else {
                    detail.timeline.push(view);
                }
                if !streaming {
                    detail.streaming_reasoning = None;
                } else if !effective_text.is_empty() {
                    detail.streaming_reasoning = Some(effective_text);
                }
            }
        }
        "run" => {
            // A run that waits for an approval is still the run that a steer has to name.
            let running = matches!(status, "running" | "pending" | "waiting");
            let interrupted = matches!(status, "interrupted" | "cancelled");
            if data["failure"]["class"] == "usage_limit"
                && let Some(detail) = d.thread_details.get_mut(thread_id)
            {
                // The row of a run that stopped at a usage limit. The clients read the record itself.
                let view = TimelineItemView::Notice {
                    id: format!("{item_id}:limit"),
                    tone: NoticeTone::Info,
                    text: String::new(),
                    ts_ms: data["endedAt"].as_i64().unwrap_or(ts),
                    data: Some(json!({ "code": "usage_limited", "item": item_id, "status": status, "runtime": data["runtime"], "failure": data["failure"] })),
                    compaction: None,
                };
                match detail.timeline.iter_mut().find(|item| item.id() == view.id()) {
                    Some(slot) => *slot = view,
                    None => detail.timeline.push(view),
                }
            }
            if running {
                d.active_run_items.insert(
                    thread_id.to_owned(),
                    if item_id.is_empty() {
                        "run".to_owned()
                    } else {
                        item_id.clone()
                    },
                );
            } else {
                d.active_run_items.remove(thread_id);
                if let Some(stream) = d.thread_streams.get_mut(thread_id) {
                    if let Some(buf) = stream.assistant.take() {
                        stream.finalized_items.insert(buf.item_id);
                    }
                    if let Some(buf) = stream.reasoning.take() {
                        stream.finalized_items.insert(buf.item_id);
                    }
                }
            }
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                detail.is_running = running;
                detail.is_starting = running && data["starting"] == true;
                if !running {
                    detail.streaming_text = None;
                    detail.streaming_reasoning = None;
                    for item in &mut detail.timeline {
                        match item {
                            TimelineItemView::AssistantMessage {
                                streaming,
                                interrupted: item_int,
                                ..
                            } if *streaming => {
                                *streaming = false;
                                if interrupted {
                                    *item_int = true;
                                }
                            }
                            TimelineItemView::Reasoning { streaming, .. } if *streaming => {
                                *streaming = false;
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        "artifact" => {
            // Machine-authored metadata is validated once; a rejected record leaves no card.
            if let Some(record) = parse_artifact_record(body) {
                apply_artifact_record(d, thread_id, record);
            }
        }
        // The status of the branch's pull request is not a message.
        "notice" if item_id == "itm_pr_snapshot" => {}
        "notice" | "error" => {
            // While the runtime retries, the run goes on.
            let failed = kind == "error" && data["willRetry"] != true;
            if failed {
                d.active_run_items.remove(thread_id);
                if let Some(stream) = d.thread_streams.get_mut(thread_id) {
                    stream.assistant = None;
                    stream.reasoning = None;
                }
                if let Some(detail) = d.thread_details.get_mut(thread_id) {
                    detail.is_running = false;
                    detail.streaming_text = None;
                    detail.streaming_reasoning = None;
                }
            }
            let text = data
                .get("body")
                .or_else(|| data.get("message"))
                .or_else(|| data.get("text"))
                .or_else(|| data.get("title"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let view = TimelineItemView::Notice {
                id: item_id.clone(),
                tone: if failed {
                    NoticeTone::Error
                } else {
                    NoticeTone::Info
                },
                text,
                ts_ms: ts,
                data: Some(data),
                compaction: None,
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                if let Some(slot) = detail.timeline.iter_mut().find(|it| it.id() == item_id) {
                    *slot = view;
                } else {
                    detail.timeline.push(view);
                }
            }
        }
        "plan" => {
            let view = TimelineItemView::StepList { id: item_id.clone(), status: status.to_owned(), data, ts_ms: ts };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                match detail.timeline.iter_mut().find(|it| it.id() == item_id) {
                    Some(slot) => *slot = view,
                    None => detail.timeline.push(view),
                }
            }
        }
        "compaction" => {
            let view = TimelineItemView::Notice {
                id: item_id.clone(),
                tone: NoticeTone::Info,
                text: String::new(),
                ts_ms: ts,
                data: Some(data),
                compaction: Some(status.to_owned()),
            };
            if let Some(detail) = d.thread_details.get_mut(thread_id) {
                match detail.timeline.iter_mut().find(|it| it.id() == item_id) {
                    Some(slot) => *slot = view,
                    None => detail.timeline.push(view),
                }
            }
        }
        _ => {}
    }

    if let Some(detail) = d.thread_details.get_mut(thread_id) {
        let run = body.get("run").and_then(Value::as_str);
        if let (Some(run), "user_message" | "assistant_message") = (run, kind) {
            detail.turns.insert(item_id.clone(), TurnView { run: run.to_owned(), opens: opens_turn });
        }
        detail.attribute_record(kind, &item_id, run, runtime);
        match attachments {
            Some(mut files) => {
                for file in files.iter_mut().filter(|file| file.is_object()) {
                    file["at"] = json!(ts);
                }
                detail.attachment_refs.insert(item_id, files)
            }
            None => detail.attachment_refs.remove(&item_id),
        };
    }
    recompute_attention(&mut d.state, &d.thread_details);
    sync_selected_if_matches(d, thread_id);
}

/// The parts of a task card that say what the user can do with the task next. The clients check them.
fn task_offers(data: &Value, ts: i64) -> Option<Value> {
    const OFFERS: [&str; 8] = ["limit", "retry", "reassign", "retirement", "giveUp", "abandoned", "breaker", "integration"];
    const ABOUT: [&str; 9] = ["task", "attempt", "state", "reason", "target", "isolation", "supersedes", "reviews", "held"];
    let mut offers: serde_json::Map<String, Value> =
        OFFERS.iter().filter(|key| data[**key].is_object()).map(|key| ((*key).to_owned(), data[*key].clone())).collect();
    let unsent = data["contextSent"]["unsent"] == true;
    let is_stage = data["reviews"].is_string() || data["held"] == true || data["reason"] == "sending_commits";
    if offers.is_empty() && !unsent && !is_stage && data["reason"] != "delivery_unconfirmed" && !data["supersedes"].is_string() {
        return None;
    }
    // Both show the text that was sent, and check it.
    let text = (unsent || offers.contains_key("reassign") || offers.contains_key("retry")).then_some("contextSent");
    for key in ABOUT.into_iter().chain(text) {
        if let Some(value) = data.get(key) {
            offers.insert(key.to_owned(), value.clone());
        }
    }
    offers.insert("ts".to_owned(), json!(ts));
    Some(Value::Object(offers))
}

fn extract_scalar_quota_fallback(
    limits: &[Value],
    quota_groups: &[Value],
) -> (Option<f64>, bool) {
    for lim in limits {
        let rem = lim.get("remaining").and_then(Value::as_f64);
        let is_lim = lim.get("limited").and_then(Value::as_bool).unwrap_or(false);
        if rem.is_some() || is_lim {
            return (rem, is_lim);
        }
    }
    for grp in quota_groups {
        if let Some(windows) = grp.get("windows").and_then(Value::as_array) {
            for win in windows {
                let rem = win.get("remaining").and_then(Value::as_f64);
                let is_lim = win.get("limited").and_then(Value::as_bool).unwrap_or(false);
                if rem.is_some() || is_lim {
                    return (rem, is_lim);
                }
            }
        }
    }
    (None, false)
}

fn format_reset_in_label(reset_at_ms: i64, now: i64) -> String {
    let diff_ms = reset_at_ms - now;
    if diff_ms <= 0 {
        return "即将重置".into();
    }
    let mins = (diff_ms + 59_999) / 60_000;
    if mins < 60 {
        return format!("{mins}m 后重置");
    }
    let hours = mins / 60;
    let rem_mins = mins % 60;
    if hours < 24 {
        return if rem_mins > 0 {
            format!("{hours}h {rem_mins}m 后重置")
        } else {
            format!("{hours}h 后重置")
        };
    }
    let days = hours / 24;
    let rem_hours = hours % 24;
    if rem_hours > 0 {
        format!("{days}d {rem_hours}h 后重置")
    } else {
        format!("{days}d 后重置")
    }
}

fn rebuild_live_quota_bars(state: &mut AppState) {
    let now = now_ms();
    let mut bars: Vec<QuotaBarView> = Vec::new();
    for m in &state.machines {
        for rt in &m.runtimes {
            if !rt.logged_in || !rt.enabled || !rt.installed {
                continue;
            }
            let mut added = false;
            for (idx, lim) in rt.limits.iter().enumerate() {
                let rem = lim.get("remaining").and_then(Value::as_f64);
                let is_lim = lim.get("limited").and_then(Value::as_bool).unwrap_or(false);
                let Some(rem_val) = rem.or(if is_lim { Some(0.0) } else { None }) else {
                    continue;
                };
                let clamped = rem_val.clamp(0.0, 1.0);
                let win = lim
                    .get("window")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let resets_in_label = lim
                    .get("resetAt")
                    .and_then(Value::as_i64)
                    .map(|r| format_reset_in_label(r, now))
                    .unwrap_or_default();
                bars.push(QuotaBarView {
                    id: format!("{}:{}:{idx}", m.id, runtime_wire_str(rt.id)),
                    runtime: rt.id,
                    label: format!("{} ({win})", rt.display_name),
                    remaining_fraction: clamped,
                    used_fraction: (1.0 - clamped).clamp(0.0, 1.0),
                    low_remaining_warning: is_lim || clamped <= 0.15,
                    resets_in_label,
                });
                added = true;
            }
            if !added {
                for grp in &rt.quota_groups {
                    let grp_label = grp
                        .get("label")
                        .and_then(Value::as_str)
                        .or_else(|| grp.get("key").and_then(Value::as_str))
                        .unwrap_or(rt.display_name.as_str());
                    if let Some(windows) = grp.get("windows").and_then(Value::as_array) {
                        for (idx, win) in windows.iter().enumerate() {
                            let rem = win.get("remaining").and_then(Value::as_f64);
                            let is_lim = win
                                .get("limited")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            let Some(rem_val) = rem.or(if is_lim { Some(0.0) } else { None }) else {
                                continue;
                            };
                            let clamped = rem_val.clamp(0.0, 1.0);
                            let resets_in_label = win
                                .get("resetAt")
                                .and_then(Value::as_i64)
                                .map(|r| format_reset_in_label(r, now))
                                .unwrap_or_default();
                            bars.push(QuotaBarView {
                                id: format!(
                                    "{}:{}:{}:{idx}",
                                    m.id,
                                    runtime_wire_str(rt.id),
                                    grp.get("key").and_then(Value::as_str).unwrap_or("default")
                                ),
                                runtime: rt.id,
                                label: grp_label.to_owned(),
                                remaining_fraction: clamped,
                                used_fraction: (1.0 - clamped).clamp(0.0, 1.0),
                                low_remaining_warning: is_lim || clamped <= 0.15,
                                resets_in_label,
                            });
                        }
                    }
                }
            }
        }
    }
    state.usage.quotas = bars;
}

fn canonical_permission_mode(mode: PermissionMode) -> PermissionMode {
    match mode {
        PermissionMode::Auto => PermissionMode::AutoEdit,
        other => other,
    }
}

fn permission_mode_wire_str(mode: PermissionMode) -> &'static str {
    match canonical_permission_mode(mode) {
        PermissionMode::ReadOnly => "read_only",
        PermissionMode::ApprovalRequired => "approval_required",
        PermissionMode::AutoEdit | PermissionMode::Auto => "auto_edit",
        PermissionMode::FullAccess => "full_access",
    }
}

fn parse_wire_permission_mode(raw: &str) -> Option<PermissionMode> {
    match raw {
        "read_only" => Some(PermissionMode::ReadOnly),
        "approval_required" | "approval-required" => Some(PermissionMode::ApprovalRequired),
        "auto_edit" | "auto" => Some(PermissionMode::AutoEdit),
        "full_access" => Some(PermissionMode::FullAccess),
        _ => None,
    }
}

fn runtime_wire_str(rt: RuntimeId) -> &'static str {
    rt.as_str()
}

fn parse_wire_runtime_id(raw: &str) -> Option<RuntimeId> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "antigravity" => Some(RuntimeId::Agy),
        name => RuntimeId::ALL.into_iter().find(|runtime| runtime.as_str() == name),
    }
}

fn sign_single_approval_decision(
    sign_sk: &[u8; 32],
    thread_id: &str,
    request_id: &str,
    decision: ApprovalDecision,
) -> Result<String, EngineError> {
    let payload = json!({
        "t": "approval_decision",
        "thread": thread_id,
        "requestId": request_id,
        "decision": decision,
        "nonce": Uuid::new_v4().to_string(),
        "at": now_ms(),
    });
    let canonical = bosun_crypto::canonical_bytes(&payload)
        .map_err(|e| EngineError::InvalidInput(e.to_string()))?;
    let digest = sha256(&canonical);
    let sig = ed25519_sign(sign_sk, &digest);
    let short_sig = b64u(&sig[..12]);
    Ok(format!("dec_{short_sig}"))
}

fn apply_approval_in_memory(
    d: &mut EngineData,
    thread_id: &str,
    request_id: &str,
    decision: ApprovalDecision,
    decision_id: &str,
) -> Result<(), EngineError> {
    let detail = d
        .thread_details
        .get_mut(thread_id)
        .ok_or_else(|| EngineError::ThreadNotFound(thread_id.to_owned()))?;
    for item in &mut detail.timeline {
        if let TimelineItemView::ApprovalRequest {
            request_id: rid,
            status,
            decision_id: did_slot,
            ..
        } = item
            && rid == request_id
        {
            *status = match decision {
                ApprovalDecision::AllowOnce
                | ApprovalDecision::AllowForProject
                | ApprovalDecision::AllowForMachine => ApprovalStatus::ApprovedOnce,
                ApprovalDecision::AllowForSession => ApprovalStatus::ApprovedSession,
                ApprovalDecision::Deny => ApprovalStatus::Denied,
                ApprovalDecision::StopTurn => ApprovalStatus::Cancelled,
            };
            *did_slot = Some(decision_id.to_owned());
            return Ok(());
        }
    }
    Err(EngineError::RequestNotFound(request_id.to_owned()))
}

fn sync_active_thread(d: &mut EngineData, selected_id: Option<String>) {
    d.state.selected_thread_id = selected_id.clone();
    d.state.active_thread = selected_id.and_then(|id| {
        let mut detail = d.thread_details.get(&id)?.clone();
        if let Some(summary) = d.state.threads.iter().find(|t| t.id == id) {
            detail.summary = summary.clone();
        }
        Some(detail)
    });
}

fn sync_selected_if_matches(d: &mut EngineData, thread_id: &str) {
    if d.state.selected_thread_id.as_deref() == Some(thread_id) {
        let sel = d.state.selected_thread_id.clone();
        sync_active_thread(d, sel);
    }
}

fn push_toast(state: &mut AppState, tone: NoticeTone, title: String, detail: Option<String>) {
    state.toasts.push(ToastMessage {
        id: format!("toast_{}", Uuid::new_v4().simple()),
        tone,
        title,
        detail,
        created_at_ms: now_ms(),
    });
    if state.toasts.len() > 8 {
        state.toasts.remove(0);
    }
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

#[cfg(unix)]
fn relay_origins_match(a: &str, b: &str) -> bool {
    match (
        normalize_service_endpoints(a),
        normalize_service_endpoints(b),
    ) {
        (Ok((ha, _)), Ok((hb, _))) => ha.eq_ignore_ascii_case(&hb),
        _ => false,
    }
}

const MAX_FILE_DIFF_BYTES: usize = 128 * 1024;

fn bound_diff_text(raw: &str) -> String {
    if raw.len() <= MAX_FILE_DIFF_BYTES {
        return raw.to_owned();
    }
    let mut end = MAX_FILE_DIFF_BYTES;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = raw[..end].to_owned();
    out.push_str("\n… [diff truncated]");
    out
}

fn count_diff_stats(diff: &str) -> (u32, u32) {
    let mut add = 0u32;
    let mut del = 0u32;
    for line in diff.lines() {
        if line.starts_with("+++") || line.starts_with("---") || line.starts_with("@@") {
            continue;
        }
        if line.starts_with('+') {
            add = add.saturating_add(1);
        } else if line.starts_with('-') {
            del = del.saturating_add(1);
        }
    }
    (add, del)
}

/// Whether the files of a change in this state count as changed.
fn file_change_may_apply(status: &str) -> bool {
    !matches!(status, "failed" | "declined" | "cancelled" | "interrupted" | "error")
}

/// Longest text of a command or tool the page gets. Every change sends the whole thread again.
const TOOL_TEXT_BYTES: usize = 16 * 1024;

fn cut_long_texts(value: &mut Value, cut: &mut bool) {
    match value {
        Value::String(text) if text.len() > TOOL_TEXT_BYTES => {
            text.truncate(text.floor_char_boundary(TOOL_TEXT_BYTES));
            *cut = true;
        }
        Value::Array(items) => items.iter_mut().for_each(|item| cut_long_texts(item, cut)),
        Value::Object(fields) => fields.values_mut().for_each(|field| cut_long_texts(field, cut)),
        _ => {}
    }
}

/// Whether an approval offers no answer for the rest of the session.
fn is_once_only(data: &Value) -> bool {
    let lists_without = |key: &str, wanted: &str| {
        data.get(key).and_then(Value::as_array).is_some_and(|list| !list.iter().any(|entry| entry == wanted))
    };
    lists_without("choices", "approve_session") || lists_without("scope", "session")
}

fn lists(data: &Value, key: &str, wanted: &str) -> bool {
    data.get(key).and_then(Value::as_array).is_some_and(|list| list.iter().any(|entry| entry == wanted))
}

/// The scopes of an approval besides this one time, narrowest first.
fn offered_scopes(data: &Value) -> Vec<String> {
    ["session", "project", "machine"]
        .into_iter()
        .filter(|scope| if *scope == "session" { !is_once_only(data) } else { lists(data, "scope", scope) })
        .map(str::to_owned)
        .collect()
}

/// Codex and the runtimes with a profile take only a choice. Where the machine can, it sends the words as the next message.
fn decline_note(data: &Value) -> Option<String> {
    let provider = data.pointer("/native/provider").and_then(Value::as_str).and_then(parse_wire_runtime_id);
    if !provider.is_some_and(|runtime| runtime == RuntimeId::Codex || runtime.native_profile().is_some()) {
        return None;
    }
    let next_turn = data.pointer("/action/declineFeedback").and_then(Value::as_str) == Some("next_turn");
    Some(if next_turn { "next_turn" } else { "none" }.to_owned())
}

/// The command of a record or an approval, written as a string, as an argv array or as `{ "shell": … }`.
fn approval_command_text(data: &Value) -> Option<String> {
    let format = |value: &Value| -> Option<String> {
        let text = match value {
            Value::String(text) => text.clone(),
            Value::Array(argv) => argv
                .iter()
                .map(|part| part.as_str().map_or_else(|| part.to_string(), str::to_owned))
                .collect::<Vec<_>>()
                .join(" "),
            Value::Object(object) => object.get("shell")?.as_str()?.to_owned(),
            _ => return None,
        };
        (!text.trim().is_empty()).then_some(text)
    };
    data.get("command")
        .and_then(format)
        .or_else(|| data.pointer("/action/command").and_then(format))
}

fn approval_hosts(data: &Value) -> Vec<String> {
    let hosts = |at: &str| data.pointer(at).and_then(Value::as_array).filter(|h| !h.is_empty());
    hosts("/hosts")
        .or_else(|| hosts("/action/hosts"))
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|host| !host.is_empty())
        .map(str::to_owned)
        .collect()
}

/// What the card has to show besides the command and the changes, for `approvalGrants` in
/// `packages/client-core/src/models/diff-parser.ts`.
fn approval_grants(data: &Value) -> Option<Value> {
    let grants: serde_json::Map<String, Value> =
        ["permissions", "additionalPermissions", "grantRoot", "env"]
            .into_iter()
            .filter_map(|key| {
                let value = data.get("action")?.get(key).filter(|v| !v.is_null())?;
                Some((key.to_owned(), value.clone()))
            })
            .collect();
    (!grants.is_empty()).then_some(Value::Object(grants))
}

/// Whether approving grants something the command text does not show.
/// Mirrors `isCompleteCommandApproval` in `packages/client-core/src/models/diff-parser.ts`.
fn approval_asks_for_more(data: &Value) -> bool {
    let is_set = |value: Option<&Value>| match value {
        None | Some(Value::Null) => false,
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(fields)) => !fields.is_empty(),
        Some(_) => true,
    };
    is_set(data.get("hosts"))
        || is_set(data.get("changes"))
        || is_set(data.get("diffs"))
        || ["env", "additionalPermissions", "network"]
            .iter()
            .any(|key| is_set(data.pointer(&format!("/action/{key}"))))
}

fn extract_file_change_entries(data: &Value) -> Vec<FileChangeEntryView> {
    let mut out = Vec::new();
    let mut seen_idx: HashMap<String, usize> = HashMap::new();
    if let Some(arr) = data.get("changes").and_then(Value::as_array) {
        for item in arr {
            let Some(path) = item
                .get("path")
                .or_else(|| item.get("file"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|p| !p.is_empty())
            else {
                continue;
            };
            let kind = item
                .get("kind")
                .or_else(|| item.get("type"))
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty());
            let raw_diff = item
                .get("diff")
                .or_else(|| item.get("patch"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let diff = bound_diff_text(raw_diff);
            let (counted_add, counted_del) = count_diff_stats(&diff);
            let additions = item
                .get("additions")
                .or_else(|| item.get("added"))
                .and_then(Value::as_u64)
                .map(|n| n.min(u64::from(u32::MAX)) as u32)
                .unwrap_or(counted_add);
            let deletions = item
                .get("deletions")
                .or_else(|| item.get("removed"))
                .and_then(Value::as_u64)
                .map(|n| n.min(u64::from(u32::MAX)) as u32)
                .unwrap_or(counted_del);
            let entry = FileChangeEntryView {
                path: path.to_owned(),
                kind,
                diff,
                additions,
                deletions,
            };
            if let Some(&idx) = seen_idx.get(path) {
                out[idx] = entry;
            } else {
                seen_idx.insert(path.to_owned(), out.len());
                out.push(entry);
            }
        }
    }
    if out.is_empty()
        && let Some(path) = data
            .get("path")
            .or_else(|| data.get("file"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|p| !p.is_empty())
    {
        let raw_diff = data
            .get("diff")
            .or_else(|| data.get("patch"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let diff = bound_diff_text(raw_diff);
        let (counted_add, counted_del) = count_diff_stats(&diff);
        let kind = data
            .get("actionKind")
            .or_else(|| data.get("kind"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        out.push(FileChangeEntryView {
            path: path.to_owned(),
            kind,
            diff,
            additions: counted_add,
            deletions: counted_del,
        });
    }
    out
}

fn combine_file_change_diffs(
    changes: &[FileChangeEntryView],
    top_level_diff: Option<&str>,
) -> Option<String> {
    if let Some(raw) = top_level_diff.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(bound_diff_text(raw));
    }
    let parts: Vec<String> = changes
        .iter()
        .filter(|c| !c.diff.trim().is_empty())
        .map(|c| {
            if changes.len() > 1 {
                format!("--- {}\n+++ {}\n{}", c.path, c.path, c.diff)
            } else {
                c.diff.clone()
            }
        })
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(bound_diff_text(&parts.join("\n")))
    }
}
