//! GPUI-friendly, cloneable view-model state types rendered directly by `bosun-desktop`.

use std::collections::{BTreeMap, HashMap};

use bosun_protocol::{ArtifactKind, PermissionMode, RuntimeId, WorkStatus, WorkspaceMode};
use serde::{Deserialize, Serialize};

use crate::editor::EditorId;
use crate::engine::Replacements;

/// Account / session authentication state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AuthState {
    SignedOut,
    LocalOnly,
    SignedIn {
        account_id: String,
        device_id: String,
        email: String,
    },
}

/// Live relay / backend transport state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConnectionState {
    Disconnected,
    Connecting,
    Connected,
    Reconnecting { attempt: u32, next_retry_ms: u64 },
    Demo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeMode {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageChartStyle {
    Swimlanes,
    Stacked,
    CumulativeMatrix,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOptionView {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub context_window: Option<u64>,
    pub supports_effort: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    /// The agent said that this model has no levels, which is more than that it named none.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_efforts: bool,
    #[serde(default)]
    pub fast_output: bool,
    pub is_default: bool,
}

/// Runtime availability and health on a specific Bosun machine.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatusView {
    pub id: RuntimeId,
    pub display_name: String,
    pub installed: bool,
    pub enabled: bool,
    pub logged_in: bool,
    pub healthy: bool,
    pub version: Option<String>,
    pub status_detail: Option<String>,
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_cap: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_fraction: Option<f64>,
    #[serde(default)]
    pub limited: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub limits: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quota_groups: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub native_usage: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_error: Option<serde_json::Value>,
    /// What the machine's row says about tokens and context (`turnUsage`, `threadUsages`,
    /// `contextUsage`, `contextUsages`, `quotaNone`), as the daemon sent it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_usage: Option<serde_json::Value>,
    #[serde(default)]
    pub login_probe_failed: bool,
    #[serde(default)]
    pub api_key_auth: bool,
    /// `RUNTIME_REPORT_KEYS` of the runtime, as the daemon sent them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported: Option<serde_json::Value>,
    pub models: Vec<ModelOptionView>,
}

impl RuntimeStatusView {
    /// An API key says nothing about a subscription, so `logged_in` stays false for it.
    pub fn is_signed_in(&self) -> bool {
        self.logged_in || self.api_key_auth
    }

    /// Bosun iron rule: only `installed && enabled && logged_in && healthy` runtimes may appear
    /// in new-thread pickers, model selectors, or status bars.
    pub fn is_visible(&self) -> bool {
        self.installed && self.enabled && self.is_signed_in() && self.healthy
    }

    /// Whether a thread may start on it. The machine could not read the sign-in of some that are not visible, and
    /// tells by itself when they turn out to be signed out. One it stopped (`buildState`) starts nothing.
    pub fn may_start(&self) -> bool {
        let stopped = self.reported.as_ref().is_some_and(|row| row.get("buildState").is_some());
        self.is_visible()
            || (self.installed && self.enabled && !stopped && (self.is_signed_in() || self.login_probe_failed))
    }
}

/// Enforces the Bosun runtime visibility rule (`installed && enabled && logged_in && healthy`).
pub fn visible_runtimes(machine: &MachineView) -> Vec<&RuntimeStatusView> {
    machine.runtimes.iter().filter(|rt| rt.is_visible()).collect()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineView {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub online: bool,
    #[serde(default)]
    pub presence_unknown: bool,
    pub is_local: bool,
    pub active_runs: u32,
    /// The daemon keeps main chats for projects.
    #[serde(default)]
    pub supports_project_chat: bool,
    /// The daemon keeps the goal, rules and decisions that a project's threads share.
    #[serde(default)]
    pub supports_project_context: bool,
    /// The daemon lists its folders and registers one of them.
    #[serde(default)]
    pub supports_project_folders: bool,
    #[serde(default)]
    pub supports_project_clone: bool,
    /// The daemon keeps what a thread has to do apart from its messages.
    #[serde(default)]
    pub supports_thread_brief: bool,
    /// The daemon ends a pause at a usage limit, switches the runtime at one, and reassigns paused subtasks.
    #[serde(default)]
    pub supports_pause_actions: bool,
    /// A main chat on this machine keeps work for later.
    #[serde(default)]
    pub supports_project_tickets: bool,
    /// The daemon says why it refused to check out a pull request.
    #[serde(default)]
    pub supports_checkout_details: bool,
    /// The daemon lists the uncommitted changes in the folder of a thread.
    #[serde(default)]
    pub supports_workspace_changes: bool,
    /// The daemon hands threads over to other machines, and takes them over.
    #[serde(default)]
    pub supports_thread_move: bool,
    /// Directories its agents used lately that are not registered, as the daemon sent them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discovered: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_cap: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<serde_json::Value>,
    /// The account key that the ids of its log sources were made under.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_key: Option<String>,
    /// How long finished worktrees are kept (`off`, `1h`, `2h`, `6h`, `24h`), as the machine reports it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_cleanup: Option<String>,
    /// The machine's own settings with their revisions, as the daemon sent them (`MACHINE_REPORT_KEYS`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported: Option<serde_json::Value>,
    pub runtimes: Vec<RuntimeStatusView>,
    pub last_seen_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectView {
    pub id: String,
    pub machine_id: String,
    pub name: String,
    pub path: String,
    /// Normalized Git remote (`host/owner/repo`) from the machine's verified inventory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    pub branch: Option<String>,
    pub is_git: bool,
    pub thread_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitingKind {
    Approval,
    Question,
    PlanReview,
    Secret,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadBadge {
    Running,
    Waiting(WaitingKind),
    Unread,
    Done,
    Failed,
}

/// How a thread ended, in its agent's words.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadResultView {
    pub summary: String,
    pub ts: i64,
}

/// A thread's place in a project.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadProjectView {
    /// `"project"` marks a project's main chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// The main chat of the project in which the user opened this thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_thread_id: Option<String>,
    /// The thread whose agent started this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_thread_id: Option<String>,
    /// The task this thread runs, and which attempt of it, from 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_attempt: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,
    /// `{rev, goal, rules, decisions}` as the daemon recorded it. Only a main chat has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_context: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<ThreadResultView>,
    /// The newest `thread_brief` and the one before it, as recorded, with the time in `ts`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief_before: Option<serde_json::Value>,
    /// A copy of a conversation that another program wrote.
    #[serde(default)]
    pub imported: bool,
    /// The ticket that this thread was started from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket_id: Option<String>,
    /// When its machine asks about the stages of its subtasks: `each`, `merge` or `auto`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stages: Option<String>,
    /// On a main chat: each `project_ticket` as recorded, with the time in `ts`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tickets: Vec<serde_json::Value>,
    /// The synced fields that say what the person thinks of this task, by name: `{ value, at }`.
    #[serde(default, skip_serializing_if = "serde_json::Map::is_empty")]
    pub task_fields: serde_json::Map<String, serde_json::Value>,
    /// Its machine reported work in its directory that is not pushed anywhere.
    #[serde(default)]
    pub local_changes: bool,
    /// `{kind, data}` of the last record about the working tree it uses, as its machine wrote it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_record: Option<serde_json::Value>,
    /// `{run, status, data, ts}` of the newest `limit` record: `waiting` while the thread is paused at a usage limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<serde_json::Value>,
    /// `{data, ts}` of the newest record about the pull request of its branch, as its machine wrote it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<serde_json::Value>,
    /// The thread on another machine that this one says it carries on. It proves nothing by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continues: Option<String>,
    /// The message of another thread that this one goes on from (`forkedFrom` of its header).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<serde_json::Value>,
    /// What this thread's machine last recorded about moving it.
    #[serde(default, rename = "move", skip_serializing_if = "Option::is_none")]
    pub move_record: Option<ThreadMoveView>,
    /// The thread that a client signed as the one that carries on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved_to: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMoveView {
    pub state: ThreadMoveState,
    pub to: String,
    pub at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadMoveState {
    Moving,
    Moved,
    Cancelled,
}

impl ThreadProjectView {
    /// Whether the thread takes nothing new because it is moving or was moved.
    pub fn is_handed_over(&self) -> bool {
        self.moved_to.is_some()
            || self
                .move_record
                .as_ref()
                .is_some_and(|m| m.state != ThreadMoveState::Cancelled)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummaryView {
    pub id: String,
    pub title: String,
    pub machine_id: String,
    pub machine_name: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub runtime: RuntimeId,
    #[serde(default)]
    pub runtime_epoch: u64,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default)]
    pub fast: bool,
    pub permission_mode: PermissionMode,
    pub workspace_mode: WorkspaceMode,
    pub branch: Option<String>,
    pub work_status: WorkStatus,
    pub badge: ThreadBadge,
    pub unread_count: u32,
    pub pending_attention_count: u32,
    pub pinned: bool,
    pub archived: bool,
    pub preview: String,
    pub updated_at_ms: i64,
    #[serde(flatten)]
    pub project: ThreadProjectView,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowForSession,
    /// The same action is allowed again in this project.
    AllowForProject,
    /// The same action is allowed again on this machine.
    AllowForMachine,
    Deny,
    /// Declines and stops the turn.
    StopTurn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalStatus {
    Pending,
    ApprovedOnce,
    ApprovedSession,
    Denied,
    /// It ended without an answer, such as when the run was stopped.
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanDecisionForkView {
    pub id: String,
    pub question: String,
    pub options: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chosen: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanDecision {
    Approve,
    RequestChanges,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanReviewStatus {
    Pending,
    Approved,
    ChangesRequested,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretRequestStatus {
    Pending,
    Submitted,
    Cancelled,
    /// The stored secret was deleted on the machine after it had been provided.
    Deleted,
}

/// How a provided secret is handed to the runtime on the target machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretDelivery {
    /// Kept in the daemon's protected memory and attached to requests for the declared consumer.
    Use,
    /// Piped once into the runtime's own login command.
    RuntimeLogin,
    /// Written to an owner-only file on the machine for the agent to read.
    File,
}

impl SecretDelivery {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Use => "use",
            Self::RuntimeLogin => "runtime_login",
            Self::File => "file",
        }
    }

    pub fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "use" => Some(Self::Use),
            "runtime_login" => Some(Self::RuntimeLogin),
            "file" => Some(Self::File),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeTone {
    Info,
    Success,
    Warning,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubtaskStatus {
    Queued,
    Running,
    WaitingInput,
    /// Its agent reached a usage limit.
    Paused,
    Completed,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAttachment {
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    pub byte_len: usize,
    pub preview: Option<String>,
    /// Optional raw bytes (kept in memory until encrypted upload/dispatch; omitted from logs).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<Vec<u8>>,
}

/// Answer to one question: picked option labels and optional free text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionAnswer {
    pub selected: Vec<String>,
    #[serde(default)]
    pub other: Option<String>,
}

/// How the user closes a question card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuestionReply {
    /// Answers a card's only question, by option ID or label.
    First {
        selected: Vec<String>,
        freeform: Option<String>,
    },
    /// Answers every question, keyed by question ID.
    Each(std::collections::BTreeMap<String, QuestionAnswer>),
    Skip,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessageView {
    pub id: String,
    pub text: String,
    pub attachment_count: usize,
    pub queued_at_ms: i64,
    /// The question that it answers, as in `TimelineItemView::UserMessage`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeEntryView {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub diff: String,
    pub additions: u32,
    pub deletions: u32,
}

fn default_artifact_version() -> u64 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TimelineItemView {
    UserMessage {
        id: String,
        text: String,
        attachments: Vec<String>,
        /// `id`, `name`, `size` and `mime` of what was sent along.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<serde_json::Value>,
        /// It went into the turn that was already running.
        #[serde(default)]
        steer: bool,
        /// The artifact it was sent from, as `artifact` and `version`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        via: Option<serde_json::Value>,
        /// The follow-up question that it answers: `question`, `questions` and `answer`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answers: Option<serde_json::Value>,
        ts_ms: i64,
    },
    AssistantMessage {
        id: String,
        markdown: String,
        streaming: bool,
        #[serde(default)]
        interrupted: bool,
        model: Option<String>,
        ts_ms: i64,
    },
    Reasoning {
        id: String,
        summary: String,
        text: String,
        duration_ms: Option<u64>,
        streaming: bool,
        ts_ms: i64,
    },
    ToolCall {
        id: String,
        tool: String,
        title: String,
        command: Option<String>,
        output: Option<String>,
        status: String,
        duration_ms: Option<u64>,
        /// `kind`, `status` and `data` of the signed record, with long texts cut. The page words the row from it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        record: Option<serde_json::Value>,
        ts_ms: i64,
    },
    FileEdit {
        id: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        change_kind: Option<String>,
        summary: String,
        diff: String,
        additions: u32,
        deletions: u32,
        /// The new path of a renamed file.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        moved_to: Option<String>,
        /// The machine recorded only the start of the diff.
        #[serde(default)]
        truncated: bool,
        /// The record's status. Absent on a change that was made.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        ts_ms: i64,
    },
    ApprovalRequest {
        id: String,
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bind: Option<String>,
        /// The runtime profile that the approval names. The machine wants it back with the answer.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile: Option<String>,
        /// It can't be allowed for the rest of the session.
        #[serde(default)]
        once_only: bool,
        /// The scopes that the machine offers besides this one time.
        #[serde(default)]
        scopes: Vec<String>,
        /// The machine can stop the whole turn instead of only declining.
        #[serde(default)]
        can_stop_turn: bool,
        /// Whether a declined request takes words: `none`, or `next_turn` for the next message. Without it they go with the answer.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decline_note: Option<String>,
        tool: String,
        /// The daemon's `data.type` (`kind` is the serde tag of this enum).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval_type: Option<String>,
        title: String,
        command: Option<String>,
        /// `command` is everything being approved: no hidden arguments, environment or extra permissions.
        #[serde(default)]
        command_complete: bool,
        /// The signed tool call of a `tool` approval, such as the subtasks that Bosun would start.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        action: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        hosts: Vec<String>,
        /// The parts of the action that give more than `command` and the changes show.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        grants: Option<serde_json::Value>,
        reason: Option<String>,
        /// What the machine found in the text of a command: why it asks, and the files it reads, writes and deletes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effects: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diff: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        changes: Vec<FileChangeEntryView>,
        status: ApprovalStatus,
        decision_id: Option<String>,
        /// What the machine recorded about the decision. The clients check it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resolution: Option<serde_json::Value>,
        ts_ms: i64,
    },
    QuestionCard {
        id: String,
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bind: Option<String>,
        /// First question's prompt and options; `questions` holds every signed question.
        prompt: String,
        multi_select: bool,
        options: Vec<QuestionOption>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        questions: Vec<serde_json::Value>,
        selected: Vec<String>,
        freeform_answer: Option<String>,
        /// What was answered to each question, by its id.
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        answers: BTreeMap<String, QuestionAnswer>,
        answered: bool,
        /// Closed without an answer (skipped, cancelled or expired).
        #[serde(default)]
        skipped: bool,
        /// The agent does not wait for it. The answer is a message of the person.
        #[serde(default)]
        follow_up: bool,
        /// Its machine ties the answer to it, so no other message closes it. Before that, the next message did.
        #[serde(default)]
        linked: bool,
        /// When its machine noted that it was answered or closed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resolved_at: Option<i64>,
        ts_ms: i64,
    },
    PlanReview {
        id: String,
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bind: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plan_hash: Option<String>,
        title: String,
        markdown: String,
        #[serde(default)]
        steps: Vec<String>,
        #[serde(default)]
        allowed_modes: Vec<PermissionMode>,
        #[serde(default)]
        decisions: Vec<PlanDecisionForkView>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chosen_mode: Option<PermissionMode>,
        #[serde(default)]
        continuous_auto_run: bool,
        status: PlanReviewStatus,
        feedback: Option<String>,
        ts_ms: i64,
    },
    SecretRequest {
        id: String,
        request_id: String,
        env_name: String,
        description: String,
        status: SecretRequestStatus,
        /// Page where the user can create the requested credential, when the agent named one.
        #[serde(default)]
        url: Option<String>,
        /// Host the secret may be attached to (`use` delivery is offered only when set).
        #[serde(default)]
        consumer_host: Option<String>,
        /// Runtime whose login command may receive it (`runtime_login` is offered only when set).
        #[serde(default)]
        login_runtime: Option<String>,
        /// How long the machine keeps a provided secret before deleting it.
        #[serde(default)]
        ttl_secs: Option<u64>,
        /// Delivery the machine recorded once the secret was provided.
        #[serde(default)]
        delivered_mode: Option<SecretDelivery>,
        /// Until when the machine waits for it.
        #[serde(default)]
        expires_at: Option<u64>,
        /// When the machine deletes what was provided.
        #[serde(default)]
        delete_at: Option<u64>,
        /// The machine's code for why the request ended without an answer.
        #[serde(default)]
        cancel_reason: Option<String>,
        ts_ms: i64,
    },
    SubtaskCard {
        id: String,
        subtask_id: String,
        title: String,
        status: SubtaskStatus,
        summary: String,
        ts_ms: i64,
    },
    SubagentCard {
        id: String,
        agent_name: String,
        role: String,
        status: String,
        summary: String,
        ts_ms: i64,
    },
    ArtifactCard {
        id: String,
        artifact_id: String,
        title: String,
        artifact_kind: ArtifactKind,
        entry: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        files: Option<u64>,
        byte_len: u64,
        preview_url: Option<String>,
        #[serde(default = "default_artifact_version")]
        version: u64,
        /// The artifact was deleted; only its title and kind remain.
        #[serde(default)]
        deleted: bool,
        /// Its page may send messages to the thread.
        #[serde(default)]
        replies: bool,
        /// The public address of this version.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        website: Option<String>,
        ts_ms: i64,
    },
    Notice {
        id: String,
        tone: NoticeTone,
        text: String,
        ts_ms: i64,
        /// The record behind it. A notice with a code has no text of its own.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data: Option<serde_json::Value>,
        /// The status of a `compaction` record.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        compaction: Option<String>,
    },
    /// A `plan` record: the steps an agent works through. The clients read its `data` themselves.
    StepList {
        id: String,
        status: String,
        data: serde_json::Value,
        ts_ms: i64,
    },
    ThreadResult {
        id: String,
        markdown: String,
        ts_ms: i64,
    },
}

impl TimelineItemView {
    pub fn id(&self) -> &str {
        match self {
            Self::UserMessage { id, .. }
            | Self::AssistantMessage { id, .. }
            | Self::Reasoning { id, .. }
            | Self::ToolCall { id, .. }
            | Self::FileEdit { id, .. }
            | Self::ApprovalRequest { id, .. }
            | Self::QuestionCard { id, .. }
            | Self::PlanReview { id, .. }
            | Self::SecretRequest { id, .. }
            | Self::SubtaskCard { id, .. }
            | Self::SubagentCard { id, .. }
            | Self::ArtifactCard { id, .. }
            | Self::Notice { id, .. }
            | Self::StepList { id, .. }
            | Self::ThreadResult { id, .. } => id,
        }
    }

    pub fn searchable_text(&self) -> String {
        match self {
            Self::UserMessage { text, .. } => text.clone(),
            Self::AssistantMessage { markdown, .. } | Self::ThreadResult { markdown, .. } => {
                markdown.clone()
            }
            Self::Reasoning { summary, text, .. } => format!("{summary} {text}"),
            Self::ToolCall {
                tool,
                title,
                command,
                output,
                ..
            } => format!(
                "{tool} {title} {} {}",
                command.as_deref().unwrap_or(""),
                output.as_deref().unwrap_or("")
            ),
            Self::FileEdit {
                path,
                summary,
                diff,
                ..
            } => format!("{path} {summary} {diff}"),
            Self::ApprovalRequest {
                tool,
                title,
                command,
                reason,
                ..
            } => format!(
                "{tool} {title} {} {}",
                command.as_deref().unwrap_or(""),
                reason.as_deref().unwrap_or("")
            ),
            Self::QuestionCard { prompt, .. } => prompt.clone(),
            Self::PlanReview {
                title, markdown, ..
            } => format!("{title} {markdown}"),
            // Note: SecretRequest NEVER stores secret plaintext — only env_name + description.
            Self::SecretRequest {
                env_name,
                description,
                ..
            } => format!("{env_name} {description}"),
            Self::SubtaskCard { title, summary, .. } => format!("{title} {summary}"),
            Self::SubagentCard {
                agent_name,
                role,
                summary,
                ..
            } => format!("{agent_name} {role} {summary}"),
            Self::ArtifactCard { title, .. } => title.clone(),
            Self::Notice { text, .. } => text.clone(),
            Self::StepList { data, .. } => {
                let steps = data["steps"].as_array().into_iter().flatten().filter_map(|step| step["text"].as_str());
                data["text"].as_str().into_iter().chain(steps).collect::<Vec<_>>().join("\n")
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDetailView {
    pub summary: ThreadSummaryView,
    pub timeline: Vec<TimelineItemView>,
    pub streaming_text: Option<String>,
    pub streaming_reasoning: Option<String>,
    pub is_running: bool,
    /// The runtime is still starting, so the run has not begun its work.
    #[serde(default)]
    pub is_starting: bool,
    pub queued_messages: Vec<QueuedMessageView>,
    pub context_used_tokens: u64,
    pub context_limit_tokens: u64,
    pub changed_files: Vec<String>,
    /// What each run used, oldest first.
    #[serde(default)]
    pub run_usage: Vec<RunUsageView>,
    /// The agents of the answers and cards that the thread's current agent did not write, by item.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub item_runtimes: BTreeMap<String, RuntimeId>,
    /// The run of each message.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub turns: BTreeMap<String, TurnView>,
    /// The run of each answer and card, and the agent of each run. `item_runtimes` follows from them.
    #[serde(skip)]
    pub item_runs: HashMap<String, String>,
    #[serde(skip)]
    pub run_runtimes: HashMap<String, RuntimeId>,
    /// Where the files of each message and tool are kept, with their keys, by item. They never reach the page.
    #[serde(skip)]
    pub attachment_refs: HashMap<String, Vec<serde_json::Value>>,
    /// Rises when a file that was only on its machine has reached the storage of the account.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub attachments_ready: u32,
}

fn is_zero(count: &u32) -> bool {
    *count == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnView {
    pub run: String,
    /// The user wrote the message, and the run began with it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub opens: bool,
}

impl ThreadDetailView {
    /// Takes the run and the agent from a record that is already part of the view.
    pub(crate) fn attribute_record(&mut self, kind: &str, item: &str, run: Option<&str>, runtime: Option<RuntimeId>) {
        match kind {
            "assistant_message" | "approval_request" | "question" | "plan_review" | "secret_request" => {
                let Some(run) = run else { return };
                self.item_runs.insert(item.to_owned(), run.to_owned());
                match self.run_runtimes.get(run) {
                    Some(&runtime) if runtime != self.summary.runtime => {
                        self.item_runtimes.insert(item.to_owned(), runtime);
                    }
                    _ => {
                        self.item_runtimes.remove(item);
                    }
                }
            }
            "run" | "thread" => {
                if kind == "run" {
                    let Some(runtime) = runtime else { return };
                    if self.run_runtimes.insert(item.to_owned(), runtime) == Some(runtime) {
                        return;
                    }
                }
                self.item_runtimes = self
                    .item_runs
                    .iter()
                    .filter_map(|(item, run)| Some((item.clone(), *self.run_runtimes.get(run)?)))
                    .filter(|(_, runtime)| *runtime != self.summary.runtime)
                    .collect();
            }
            _ => {}
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunUsageView {
    pub id: String,
    pub ts_ms: i64,
    /// All input tokens. `cached_input` is the part of them that was read from the cache.
    pub input: u64,
    pub cached_input: u64,
    pub output: u64,
    /// Millionths of a US dollar. Absent when the agent reports no cost.
    pub cost_micros: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttentionKind {
    Approval,
    Question,
    PlanReview,
    Secret,
    SubtaskInput,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionItem {
    pub id: String,
    pub request_id: String,
    pub thread_id: String,
    pub thread_title: String,
    pub machine_name: String,
    pub kind: AttentionKind,
    pub title: String,
    pub subtitle: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtaskView {
    pub id: String,
    pub thread_id: String,
    pub thread_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_thread_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub machine_id: String,
    #[serde(default)]
    pub machine_name: String,
    #[serde(default = "default_true")]
    pub machine_online: bool,
    pub runtime: RuntimeId,
    pub status: SubtaskStatus,
    #[serde(default)]
    pub phase: String,
    #[serde(default)]
    pub current_action: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub progress_completed: u32,
    #[serde(default)]
    pub progress_total: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocking_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_summary: Option<String>,
    #[serde(default = "default_one")]
    pub attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub can_retry: bool,
    pub latest_output: String,
    /// What its machine recorded about running this task again or elsewhere, see `task_offers`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offers: Option<serde_json::Value>,
    /// The question it asked with `bosun task report`: its `id` and `options`. The text is `blocking_reason`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_question: Option<serde_json::Value>,
    pub updated_at_ms: i64,
}

impl SubtaskView {
    /// Counts the attempt that follows `replaced`, unless the card already shows a later one.
    pub(crate) fn next_attempt(&mut self, replaced: &str) -> bool {
        if self.attempt_id.as_ref().is_some_and(|now| now != replaced) {
            return false;
        }
        self.attempt = self.attempt.saturating_add(1);
        self.attempt_id = Some(format!("{}.a{}", self.id, self.attempt));
        true
    }
}

const fn default_true() -> bool {
    true
}

const fn default_one() -> u32 {
    1
}

/// Live quota bar (e.g., 5h rolling window or 7d weekly allowance).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBarView {
    pub id: String,
    pub runtime: RuntimeId,
    pub label: String,
    /// Remaining fraction in `0.0..=1.0`.
    pub remaining_fraction: f64,
    /// Used fraction in `0.0..=1.0`.
    pub used_fraction: f64,
    /// `true` when remaining capacity is <= 15% (triggers Bosun warm low-quota warning).
    pub low_remaining_warning: bool,
    pub resets_in_label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDayPoint {
    pub date: String,
    pub claude_tokens: u64,
    pub codex_tokens: u64,
    pub agy_tokens: u64,
    pub claude_cost_usd: f64,
    pub codex_cost_usd: f64,
    pub agy_cost_usd: f64,
}

impl UsageDayPoint {
    pub fn total_tokens(&self) -> u64 {
        self.claude_tokens
            .saturating_add(self.codex_tokens)
            .saturating_add(self.agy_tokens)
    }

    pub fn total_cost_usd(&self) -> f64 {
        self.claude_cost_usd + self.codex_cost_usd + self.agy_cost_usd
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRuntimeBreakdown {
    pub runtime: RuntimeId,
    pub label: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
    pub cost_usd: f64,
    pub session_count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshotView {
    pub window_label: String,
    pub total_tokens: u64,
    pub total_cost_usd: f64,
    pub active_sessions: u32,
    pub daily: Vec<UsageDayPoint>,
    pub by_runtime: Vec<UsageRuntimeBreakdown>,
    pub quotas: Vec<QuotaBarView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub relay_url: String,
    pub account_url: String,
    pub keep_awake_when_running: bool,
    pub preferred_editor: Option<EditorId>,
    pub installed_editors: Vec<EditorId>,
    pub local_daemon_running: bool,
    /// Set while this computer could run tasks for the account and does not yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_machine_offer: Option<LocalMachineOffer>,
    /// The server can delete a thread for good.
    #[serde(default)]
    pub thread_deletion: bool,
    /// The computer that this app runs on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_machine: Option<LocalMachineView>,
    /// This version of the app can't read the sign-in of an earlier one, so the person signs in again.
    #[serde(default)]
    pub earlier_sign_in_unreadable: bool,
    /// An earlier build signed in on this computer, and its keys can be read if the person allows it.
    pub earlier_sign_in_locked: bool,
    /// The person has seen the page with the agents of this computer.
    #[serde(default)]
    pub agent_setup_done: bool,
    /// The account of a sign-in that waits for the keys from a device of the account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_account: Option<PendingAccountView>,
    /// A sign-in to another account waits until the person agrees that this computer leaves the old one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_switch: Option<AccountSwitchView>,
    /// Absent until the settings of the account were read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_limit: Option<UsageLimitChoice>,
    /// Absent until the settings of the account were read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website: Option<WebsiteChoice>,
    /// Which old enrollments of a computer a newer one replaced.
    #[serde(default, skip_serializing_if = "Replacements::is_empty")]
    pub machine_replacements: Replacements,
    /// Absent until the settings of the account were read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<StorageView>,
    pub default_workspace_mode: WorkspaceMode,
    pub default_permission_mode: PermissionMode,
}

/// Where the files of the account go.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageView {
    pub mode: StorageMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<StorageConfigView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_success_at: Option<u64>,
    /// The code of the newest failure. A success clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_failure: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StorageMode {
    #[serde(rename = "server")]
    Server,
    #[serde(rename = "user_s3")]
    UserS3,
    #[serde(rename = "user_s3_paused")]
    UserS3Paused,
    /// A newer version wrote the setting.
    #[serde(rename = "unsupported")]
    Unsupported,
}

/// The settings of the account's own bucket, without its keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageConfigView {
    pub storage_id: String,
    pub enabled: bool,
    pub provider: String,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: String,
    pub access_key_id_mask: String,
    pub force_path_style: bool,
    pub allow_insecure_local: bool,
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_rotated_at: Option<u64>,
}

/// Whether the pages that agents make get a public address by themselves, and with whose key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteChoice {
    pub auto: bool,
    /// The account has its own key for here.now. The key stays in the engine.
    pub own_key: bool,
}

/// What the account wants to happen when work reaches a usage limit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimitChoice {
    /// `ask` or `auto`.
    pub on_limit: String,
    pub subtasks: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSwitchView {
    /// The email addresses of both accounts.
    pub from: String,
    pub to: String,
    /// How many conversations of the old account this computer still keeps.
    pub threads: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAccountView {
    pub account_id: String,
    pub email: String,
    pub service_url: String,
    /// False once the session is gone, after a restart for example. The person signs in again then.
    pub active: bool,
    /// The keys came, but this computer could not store them. The session is used up then.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub not_saved: bool,
    /// A device of the account answered, and the keys are on their way.
    #[serde(default)]
    pub joining: bool,
    /// The digits that both sides show. Only an earlier version of the app asks its person to compare them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMachineView {
    pub name: String,
    pub platform: String,
    /// Set only while the computer is being connected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<LocalMachineStep>,
    /// Set only while the daemon that should run here has a fault.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fault: Option<LocalMachineFault>,
    /// Set with `UpdateWaits`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waits_for: Option<LocalDaemonWork>,
}

/// What the end of the daemon would cut off.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonWork {
    /// The threads with a turn. Empty with no terminals if the daemon did not tell.
    pub threads: Vec<String>,
    pub terminals: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalMachineFault {
    /// It is there and gives no answer.
    Silent,
    /// It is replaced.
    Restarting,
    /// It was ended, and no new one started.
    Failed,
    /// macOS runs the app from a place that is gone later, so no service can be installed from there.
    Misplaced,
    /// The new version of the daemon waits until the turns and terminals of the running one have ended.
    UpdateWaits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalMachineStep {
    /// The background service is installed, or replaced by the one of this app.
    Installing,
    /// It runs, and is not ready yet.
    Starting,
    /// It joins the account.
    Pairing,
    /// It is in the account, and comes online.
    Connecting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalMachineOffer {
    /// The person has not answered yet.
    Ask,
    /// The person said no, or starting it failed. Settings can still do it.
    Available,
    /// This computer is in another account. It changes accounts only if the person says so.
    OtherAccount,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToastMessage {
    pub id: String,
    pub tone: NoticeTone,
    pub title: String,
    pub detail: Option<String>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub thread_id: String,
    pub thread_title: String,
    pub item_id: String,
    pub snippet: String,
    pub ts_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeRunView {
    pub run_id: String,
    pub job_id: String,
    pub dedup_key: String,
    pub scheduled_for_ms: i64,
    pub fired_at_ms: i64,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Authoritative daemon Wake/Cron schedule record mirrored into `AppState`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeJobView {
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    pub machine_id: String,
    pub title: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_prompt: Option<String>,
    pub state: String,
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron_expr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval_ms: Option<i64>,
    pub misfire_policy: String,
    pub retry_count: u32,
    pub max_retries: u32,
    pub min_interval_ms: i64,
    pub revision: u64,
    pub idempotency_key: String,
    pub permission_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fired_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recent_runs: Vec<WakeRunView>,
}

/// A task another machine asks a machine of this account to run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingTaskView {
    pub thread_id: String,
    /// The machine that would run it, and the verified writer of the record.
    pub machine_id: String,
    /// The newest `task_request` record, as the machine wrote it.
    pub record: serde_json::Value,
}

/// Top-level immutable snapshot of the Bosun Desktop client state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppState {
    pub auth_state: AuthState,
    pub connection_state: ConnectionState,
    pub onboarding_completed: bool,
    pub theme_mode: ThemeMode,
    pub usage_chart_style: UsageChartStyle,
    pub machines: Vec<MachineView>,
    pub projects: Vec<ProjectView>,
    pub threads: Vec<ThreadSummaryView>,
    pub attention: Vec<AttentionItem>,
    pub selected_thread_id: Option<String>,
    pub active_thread: Option<ThreadDetailView>,
    pub subtasks: Vec<SubtaskView>,
    #[serde(default)]
    pub incoming_tasks: Vec<IncomingTaskView>,
    #[serde(default)]
    pub wake_jobs: Vec<WakeJobView>,
    pub usage: UsageSnapshotView,
    pub settings: SettingsView,
    pub toasts: Vec<ToastMessage>,
    /// Machines that were removed from the account. Their threads stay readable.
    #[serde(default)]
    pub removed_machine_ids: Vec<String>,
    /// Threads deleted for good while this app was showing them.
    #[serde(default)]
    pub deleted_thread_ids: Vec<String>,
    /// Connected to this computer alone, because the server does not answer.
    #[serde(default)]
    pub server_away: bool,
    /// The server refused this device for good: it was removed (`revoked`), or the account is closed (`disabled`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_refusal: Option<String>,
}

impl AppState {
    pub fn visible_runtimes_for_machine(&self, machine_id: &str) -> Vec<&RuntimeStatusView> {
        self.machines
            .iter()
            .find(|m| m.id == machine_id)
            .map(visible_runtimes)
            .unwrap_or_default()
    }

    pub fn pending_approval_ids_in_active_thread(&self) -> Vec<String> {
        self.active_thread
            .as_ref()
            .map(|detail| {
                detail
                    .timeline
                    .iter()
                    .filter_map(|item| match item {
                        TimelineItemView::ApprovalRequest {
                            request_id,
                            status: ApprovalStatus::Pending,
                            ..
                        } => Some(request_id.clone()),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod attempt_tests {
    #[test]
    fn a_retry_counts_its_attempt_once() {
        let mut task = crate::demo::build_demo_world().state.subtasks.remove(0);
        task.attempt = 1;
        let first = format!("{}.a1", task.id);
        task.attempt_id = Some(first.clone());
        assert!(task.next_attempt(&first));
        assert_eq!((task.attempt, task.attempt_id.clone()), (2, Some(format!("{}.a2", task.id))));
        // The new card came before the answer to the command.
        assert!(!task.next_attempt(&first));
        assert_eq!(task.attempt, 2);
    }
}
