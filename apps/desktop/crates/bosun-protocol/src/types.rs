//! Wire-compatible protocol types for Bosun v0.

use std::collections::HashMap;
use std::fmt;
use std::str::FromStr;

use bosun_crypto::canonicalize;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL_VERSION: u8 = 0;
pub const MAX_ENVELOPE_BYTES: usize = 1_048_576;
pub const MAX_COMMAND_TEXT_UNITS: usize = 256 * 1024;

pub const FRAME_FRESHNESS_MS: i64 = 120_000;
pub const FRAME_FUTURE_MS: i64 = 30_000;
pub const FRAME_BOOT_LIMIT: usize = 16;

// ---------------------------------------------------------------------------
// Runtimes, Permission Modes, Workspace Modes
// ---------------------------------------------------------------------------

/// The runtimes of a writer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeId {
    Claude,
    Codex,
    Agy,
    Grok,
    Dsh,
    Devin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuntimeMetadata {
    pub id: RuntimeId,
    pub wire_id: &'static str,
    pub display_name: &'static str,
    pub short_label: &'static str,
    pub binary_name: &'static str,
    pub series_color_token: &'static str,
    pub supports_subtasks: bool,
    pub supports_live_quota: bool,
}

impl RuntimeId {
    pub const ALL: [RuntimeId; 6] = [
        RuntimeId::Claude,
        RuntimeId::Codex,
        RuntimeId::Agy,
        RuntimeId::Grok,
        RuntimeId::Dsh,
        RuntimeId::Devin,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            RuntimeId::Claude => "claude",
            RuntimeId::Codex => "codex",
            RuntimeId::Agy => "agy",
            RuntimeId::Grok => "grok",
            RuntimeId::Dsh => "dsh",
            RuntimeId::Devin => "devin",
        }
    }

    pub const fn display_name(self) -> &'static str {
        match self {
            RuntimeId::Claude => "Claude Code",
            RuntimeId::Codex => "Codex",
            RuntimeId::Agy => "Antigravity",
            RuntimeId::Grok => "Grok",
            RuntimeId::Dsh => "DSH",
            RuntimeId::Devin => "Devin",
        }
    }

    pub const fn short_label(self) -> &'static str {
        match self {
            RuntimeId::Claude => "Claude",
            RuntimeId::Codex => "Codex",
            RuntimeId::Agy => "Antigravity",
            RuntimeId::Grok => "Grok",
            RuntimeId::Dsh => "DSH",
            RuntimeId::Devin => "Devin",
        }
    }

    pub const fn binary_name(self) -> &'static str {
        match self {
            RuntimeId::Claude => "claude",
            RuntimeId::Codex => "codex",
            RuntimeId::Agy => "agy",
            RuntimeId::Grok => "grok",
            RuntimeId::Dsh => "dsh",
            RuntimeId::Devin => "devin",
        }
    }

    pub const fn metadata(self) -> RuntimeMetadata {
        match self {
            RuntimeId::Claude => RuntimeMetadata {
                id: RuntimeId::Claude,
                wire_id: "claude",
                display_name: "Claude Code",
                short_label: "Claude",
                binary_name: "claude",
                series_color_token: "series-claude",
                supports_subtasks: true,
                supports_live_quota: true,
            },
            RuntimeId::Codex => RuntimeMetadata {
                id: RuntimeId::Codex,
                wire_id: "codex",
                display_name: "Codex",
                short_label: "Codex",
                binary_name: "codex",
                series_color_token: "series-codex",
                supports_subtasks: true,
                supports_live_quota: true,
            },
            RuntimeId::Agy => RuntimeMetadata {
                id: RuntimeId::Agy,
                wire_id: "agy",
                display_name: "Antigravity",
                short_label: "Antigravity",
                binary_name: "agy",
                series_color_token: "fish-2",
                supports_subtasks: true,
                supports_live_quota: true,
            },
            RuntimeId::Grok => RuntimeMetadata {
                id: RuntimeId::Grok,
                wire_id: "grok",
                display_name: "Grok",
                short_label: "Grok",
                binary_name: "grok",
                series_color_token: "fish-4",
                supports_subtasks: true,
                supports_live_quota: false,
            },
            RuntimeId::Dsh => RuntimeMetadata {
                id: RuntimeId::Dsh,
                wire_id: "dsh",
                display_name: "DSH",
                short_label: "DSH",
                binary_name: "dsh",
                series_color_token: "series-dsh",
                supports_subtasks: true,
                supports_live_quota: false,
            },
            RuntimeId::Devin => RuntimeMetadata {
                id: RuntimeId::Devin,
                wire_id: "devin",
                display_name: "Devin",
                short_label: "Devin",
                binary_name: "devin",
                series_color_token: "fish-3",
                supports_subtasks: true,
                supports_live_quota: false,
            },
        }
    }

    /// The execution profile of a runtime that decides itself what it asks for. It can't be kept to reading.
    pub const fn native_profile(self) -> Option<&'static str> {
        match self {
            RuntimeId::Claude | RuntimeId::Codex => None,
            RuntimeId::Agy => Some("agy_native_default"),
            RuntimeId::Grok => Some("grok_native_default"),
            RuntimeId::Dsh => Some("dsh_native_default"),
            RuntimeId::Devin => Some("devin_native_default"),
        }
    }

    pub const fn supports_subtasks(self) -> bool {
        true
    }
}

impl fmt::Display for RuntimeId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for RuntimeId {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "claude" | "claude code" => Ok(RuntimeId::Claude),
            "codex" => Ok(RuntimeId::Codex),
            "agy" | "antigravity" => Ok(RuntimeId::Agy),
            "grok" => Ok(RuntimeId::Grok),
            "dsh" => Ok(RuntimeId::Dsh),
            "devin" => Ok(RuntimeId::Devin),
            other => Err(format!(
                "unsupported runtime '{other}' (supported: claude, codex, agy, grok, dsh, devin)"
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    ReadOnly,
    ApprovalRequired,
    Auto,
    AutoEdit,
    FullAccess,
}

impl PermissionMode {
    /// Numeric privilege rank for enforcing `task_approval_cap`.
    pub const fn rank(self) -> u8 {
        match self {
            PermissionMode::ReadOnly => 0,
            PermissionMode::ApprovalRequired => 1,
            PermissionMode::AutoEdit => 2,
            PermissionMode::Auto => 3,
            PermissionMode::FullAccess => 4,
        }
    }

    pub const fn within_cap(self, cap: PermissionMode) -> bool {
        self.rank() <= cap.rank()
    }

    /// Returns the stricter of two modes under canonical ordering
    /// (`ReadOnly < ApprovalRequired < AutoEdit/Auto < FullAccess`), ensuring modes only narrow.
    pub const fn strictest(a: PermissionMode, b: PermissionMode) -> PermissionMode {
        const fn canonical_rank(mode: PermissionMode) -> u8 {
            match mode {
                PermissionMode::ReadOnly => 0,
                PermissionMode::ApprovalRequired => 1,
                PermissionMode::AutoEdit | PermissionMode::Auto => 2,
                PermissionMode::FullAccess => 3,
            }
        }
        if canonical_rank(b) < canonical_rank(a) {
            b
        } else {
            a
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            PermissionMode::ReadOnly => "Read-only",
            PermissionMode::ApprovalRequired => "Approval required",
            PermissionMode::AutoEdit => "Auto-edit",
            PermissionMode::Auto => "Auto",
            PermissionMode::FullAccess => "Full access",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceMode {
    Worktree,
    MainDir,
    Scratch,
}

impl WorkspaceMode {
    pub const fn label(self) -> &'static str {
        match self {
            WorkspaceMode::Worktree => "Worktree",
            WorkspaceMode::MainDir => "Main directory",
            WorkspaceMode::Scratch => "Scratch directory",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkStatus {
    Todo,
    InProgress,
    Review,
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactKind {
    Html,
    Site,
    Markdown,
    Text,
    Json,
    Image,
    Pdf,
    Binary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoginState {
    LoggedIn,
    LoggedOut,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitWindowKind {
    FiveHour,
    Weekly,
    Primary,
    Secondary,
    Other,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelEffort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeBuildState {
    Outdated,
    Quarantined,
    QuarantineUnsaved,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeModel {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub efforts: Option<Vec<ModelEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ModelEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_efforts: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLimitSummary {
    pub window: LimitWindowKind,
    pub remaining: Option<f64>,
    pub reset_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<i64>,
    pub limited: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeQuotaWindow {
    pub window: LimitWindowKind,
    pub remaining: Option<f64>,
    pub reset_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<i64>,
    pub limited: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_started: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeQuotaGroup {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub windows: Vec<RuntimeQuotaWindow>,
}

/// Wire-compatible with `@bosun/identity` `RuntimeSummary`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSummary {
    pub id: RuntimeId,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default = "default_login_unknown")]
    pub login: LoginState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_auth: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_probe_failed: Option<bool>,
    #[serde(default)]
    pub account_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub healthy: Option<bool>,
    #[serde(default)]
    pub limits: Vec<RuntimeLimitSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_groups: Option<Vec<RuntimeQuotaGroup>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<RuntimeModel>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_state: Option<RuntimeBuildState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relays_questions: Option<bool>,
}

fn default_login_unknown() -> LoginState {
    LoginState::Unknown
}

// ---------------------------------------------------------------------------
// Wire Envelopes (§2, §3.1, §4, §5.1, §6, §11.5)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Checkpoint {
    pub seq: u64,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveryHeader {
    pub v: u8,
    pub t: String,
    pub account: String,
    pub author: String,
    pub seq: u64,
    pub key: String,
    pub nonce: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveryEnvelope {
    pub v: u8,
    pub t: String,
    pub account: String,
    pub author: String,
    pub seq: u64,
    pub key: String,
    pub nonce: String,
    pub ct: String,
    pub sig: String,
}

impl DiscoveryEnvelope {
    pub fn header(&self) -> DiscoveryHeader {
        DiscoveryHeader {
            v: self.v,
            t: self.t.clone(),
            account: self.account.clone(),
            author: self.author.clone(),
            seq: self.seq,
            key: self.key.clone(),
            nonce: self.nonce.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInventory {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDayInventory {
    pub day: String,
    pub runtime: RuntimeId,
    pub cost_usd: f64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub cache_write_tokens: u64,
    #[serde(default)]
    pub requests: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshotInventory {
    pub days: Vec<UsageDayInventory>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryBody {
    pub name: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtimes: Option<Vec<RuntimeSummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<Vec<ProjectInventory>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageSnapshotInventory>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_orchestration_v1: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trusted_auto_accept: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_lan_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_workspace: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scratch_threads: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandHeader {
    pub v: u8,
    pub t: String,
    pub to: String,
    pub from: String,
    pub id: String,
    pub nonce: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandEnvelope {
    pub v: u8,
    pub t: String,
    pub to: String,
    pub from: String,
    pub id: String,
    pub nonce: String,
    pub ct: String,
    pub sig: String,
}

impl CommandEnvelope {
    pub fn header(&self) -> CommandHeader {
        CommandHeader {
            v: self.v,
            t: self.t.clone(),
            to: self.to.clone(),
            from: self.from.clone(),
            id: self.id.clone(),
            nonce: self.nonce.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordHeader {
    pub v: u8,
    pub t: String,
    pub thread: String,
    pub epoch: u64,
    pub seq: u64,
    pub key: String,
    pub prev: String,
    pub author: String,
    pub nonce: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordEnvelope {
    pub v: u8,
    pub t: String,
    pub thread: String,
    pub epoch: u64,
    pub seq: u64,
    pub key: String,
    pub prev: String,
    pub author: String,
    pub nonce: String,
    pub ct: String,
    pub sig: String,
}

impl RecordEnvelope {
    pub fn header(&self) -> RecordHeader {
        RecordHeader {
            v: self.v,
            t: self.t.clone(),
            thread: self.thread.clone(),
            epoch: self.epoch,
            seq: self.seq,
            key: self.key.clone(),
            prev: self.prev.clone(),
            author: self.author.clone(),
            nonce: self.nonce.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemStatus {
    Pending,
    Running,
    Waiting,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
    Declined,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    Thread,
    Run,
    UserMessage,
    AssistantMessage,
    Reasoning,
    Command,
    FileChange,
    ToolCall,
    ApprovalRequest,
    Question,
    SecretRequest,
    PlanReview,
    Plan,
    Subagent,
    Task,
    Notice,
    Error,
    Compaction,
    Usage,
    Ref,
    Snapshot,
    Limit,
    TaskRequest,
    TaskOutput,
    Workspace,
    WorkspaceAttachment,
    RunProgress,
    Artifact,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeIds {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecordBody {
    pub item: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    pub ts: i64,
    pub status: String,
    pub data: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native: Option<Value>,
}

impl RecordBody {
    pub fn parsed_kind(&self) -> Option<ItemKind> {
        serde_json::from_value(Value::String(self.kind.clone())).ok()
    }

    pub fn parsed_status(&self) -> Option<ItemStatus> {
        serde_json::from_value(Value::String(self.status.clone())).ok()
    }

    pub fn typed(&self) -> TypedRecordBody {
        let data = &self.data;
        match self.kind.as_str() {
            "user_message" => TypedRecordBody::UserMessage {
                text: data["text"].as_str().unwrap_or_default().to_owned(),
            },
            "assistant_message" => TypedRecordBody::AssistantMessage {
                text: data["text"].as_str().unwrap_or_default().to_owned(),
            },
            "reasoning" => TypedRecordBody::Reasoning {
                text: data["text"]
                    .as_str()
                    .or_else(|| data["summary"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
            },
            "tool_call" | "command" => TypedRecordBody::ToolCall {
                tool: data["tool"]
                    .as_str()
                    .or_else(|| data["name"].as_str())
                    .unwrap_or("command")
                    .to_owned(),
                input: data["input"]
                    .as_str()
                    .or_else(|| data["command"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
                output: data["output"].as_str().map(str::to_owned),
            },
            "file_change" => TypedRecordBody::FileEdit {
                path: data["path"].as_str().unwrap_or_default().to_owned(),
                diff: data["diff"].as_str().unwrap_or_default().to_owned(),
            },
            "approval_request" => TypedRecordBody::ApprovalRequest {
                request_id: data["requestId"]
                    .as_str()
                    .unwrap_or(&self.item)
                    .to_owned(),
                tool: data["tool"].as_str().unwrap_or("command").to_owned(),
                summary: data["summary"]
                    .as_str()
                    .or_else(|| data["command"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
                decision: data["decision"].as_str().map(str::to_owned),
            },
            "question" => TypedRecordBody::Question {
                request_id: data["requestId"]
                    .as_str()
                    .unwrap_or(&self.item)
                    .to_owned(),
                prompt: data["prompt"]
                    .as_str()
                    .or_else(|| data["question"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
                answer: data["answer"].as_str().map(str::to_owned),
            },
            "plan_review" | "plan" => TypedRecordBody::PlanReview {
                request_id: data["requestId"]
                    .as_str()
                    .unwrap_or(&self.item)
                    .to_owned(),
                title: data["title"].as_str().unwrap_or("Plan").to_owned(),
                markdown: data["markdown"]
                    .as_str()
                    .or_else(|| data["summary"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
                decision: data["decision"].as_str().map(str::to_owned),
            },
            "secret_request" => TypedRecordBody::SecretRequest {
                request_id: data["requestId"]
                    .as_str()
                    .unwrap_or(&self.item)
                    .to_owned(),
                label: data["label"].as_str().unwrap_or("Secret").to_owned(),
                env_var: data["envVar"].as_str().map(str::to_owned),
            },
            "task" | "task_request" => TypedRecordBody::Subtask {
                task_id: data["taskId"].as_str().unwrap_or(&self.item).to_owned(),
                title: data["title"].as_str().unwrap_or("Subtask").to_owned(),
                state: data["state"].as_str().unwrap_or(&self.status).to_owned(),
            },
            "subagent" => TypedRecordBody::Subagent {
                name: data["name"].as_str().unwrap_or("Subagent").to_owned(),
                summary: data["summary"].as_str().unwrap_or_default().to_owned(),
            },
            "artifact" => TypedRecordBody::Artifact {
                artifact_id: data["artifactId"].as_str().unwrap_or(&self.item).to_owned(),
                title: data["title"].as_str().unwrap_or("Artifact").to_owned(),
                kind: data["kind"].as_str().unwrap_or("html").to_owned(),
            },
            "usage" => TypedRecordBody::Usage {
                input_tokens: data["inputTokens"].as_u64().unwrap_or(0),
                output_tokens: data["outputTokens"].as_u64().unwrap_or(0),
                cost_usd: data["costUsd"].as_f64(),
            },
            "limit" => TypedRecordBody::Limit {
                pause_id: data["pauseId"].as_str().unwrap_or_default().to_owned(),
                reset_at: data["resetAt"].as_i64(),
            },
            "notice" | "error" => TypedRecordBody::Notice {
                title: data["title"].as_str().unwrap_or(&self.kind).to_owned(),
                body: data["body"]
                    .as_str()
                    .or_else(|| data["message"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
            },
            other => TypedRecordBody::Other {
                kind: other.to_owned(),
                data: data.clone(),
            },
        }
    }
}

/// High-level typed interpretation of a persisted `RecordBody`.
#[derive(Debug, Clone, PartialEq)]
pub enum TypedRecordBody {
    UserMessage { text: String },
    AssistantMessage { text: String },
    Reasoning { text: String },
    ToolCall { tool: String, input: String, output: Option<String> },
    FileEdit { path: String, diff: String },
    ApprovalRequest { request_id: String, tool: String, summary: String, decision: Option<String> },
    Question { request_id: String, prompt: String, answer: Option<String> },
    PlanReview { request_id: String, title: String, markdown: String, decision: Option<String> },
    SecretRequest { request_id: String, label: String, env_var: Option<String> },
    Subtask { task_id: String, title: String, state: String },
    Subagent { name: String, summary: String },
    Artifact { artifact_id: String, title: String, kind: String },
    Usage { input_tokens: u64, output_tokens: u64, cost_usd: Option<f64> },
    Limit { pause_id: String, reset_at: Option<i64> },
    Notice { title: String, body: String },
    Other { kind: String, data: Value },
}

// ---------------------------------------------------------------------------
// Frames (§4) & Replay Window
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrameHeader {
    pub v: u8,
    pub t: String,
    pub thread: String,
    pub author: String,
    pub key: String,
    pub nonce: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrameEnvelope {
    pub v: u8,
    pub t: String,
    pub thread: String,
    pub author: String,
    pub key: String,
    pub nonce: String,
    pub ct: String,
    pub sig: String,
}

impl FrameEnvelope {
    pub fn header(&self) -> FrameHeader {
        FrameHeader {
            v: self.v,
            t: self.t.clone(),
            thread: self.thread.clone(),
            author: self.author.clone(),
            key: self.key.clone(),
            nonce: self.nonce.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrameCounter {
    pub boot: String,
    pub n: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FrameBody {
    pub kind: String,
    pub at: i64,
    pub fctr: FrameCounter,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameAcceptStatus {
    Accepted,
    StaleFrame,
    Replay,
    TooManyBoots,
}

/// In-memory frame replay & freshness guard matching `apps/client/ext/local-store` and `@bosun/protocol`.
#[derive(Debug, Default, Clone)]
pub struct FrameReplayWindow {
    clock_wall: i64,
    // (thread, author) -> boot -> (highest_n, highest_at)
    boots: HashMap<(String, String), HashMap<String, (u64, i64)>>,
}

impl FrameReplayWindow {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn check_and_record(
        &mut self,
        thread: &str,
        author: &str,
        body: &FrameBody,
        now_ms: i64,
    ) -> FrameAcceptStatus {
        self.clock_wall = self.clock_wall.max(now_ms);
        let earliest = self.clock_wall - FRAME_FRESHNESS_MS;

        let entry = self
            .boots
            .entry((thread.to_owned(), author.to_owned()))
            .or_default();
        entry.retain(|_, (_, signed_at)| *signed_at >= earliest);

        if body.at < earliest || body.at - self.clock_wall > FRAME_FUTURE_MS {
            return FrameAcceptStatus::StaleFrame;
        }
        if let Some(&(high_n, high_at)) = entry.get(&body.fctr.boot) {
            if body.fctr.n <= high_n || body.at < high_at {
                return FrameAcceptStatus::Replay;
            }
        } else if entry.len() >= FRAME_BOOT_LIMIT {
            return FrameAcceptStatus::TooManyBoots;
        }
        entry.insert(body.fctr.boot.clone(), (body.fctr.n, body.at));
        FrameAcceptStatus::Accepted
    }
}

/// Unified thread wire unit: either a persisted record (`t = "rec"`) or an ephemeral frame (`t = "frm"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RecordFrame {
    Record(RecordEnvelope),
    Frame(FrameEnvelope),
}

// ---------------------------------------------------------------------------
// Thread Metadata & HLC (§6)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetaHeader {
    pub v: u8,
    pub t: String,
    pub thread: String,
    pub author: String,
    pub key: String,
    pub nonce: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetaEnvelope {
    pub v: u8,
    pub t: String,
    pub thread: String,
    pub author: String,
    pub key: String,
    pub nonce: String,
    pub ct: String,
    pub sig: String,
}

impl MetaEnvelope {
    pub fn header(&self) -> MetaHeader {
        MetaHeader {
            v: self.v,
            t: self.t.clone(),
            thread: self.thread.clone(),
            author: self.author.clone(),
            key: self.key.clone(),
            nonce: self.nonce.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetaStreamCursor {
    pub seq: u64,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hlc {
    pub wall: u64,
    pub n: u64,
    pub dev: String,
}

pub fn compare_hlc(a: &Hlc, b: &Hlc) -> std::cmp::Ordering {
    a.wall
        .cmp(&b.wall)
        .then_with(|| a.n.cmp(&b.n))
        .then_with(|| a.dev.cmp(&b.dev))
}

#[derive(Debug, Clone)]
pub struct HlcClock {
    last: Hlc,
}

impl HlcClock {
    pub fn new(dev: impl Into<String>) -> Self {
        Self {
            last: Hlc {
                wall: 0,
                n: 0,
                dev: dev.into(),
            },
        }
    }

    pub fn tick(&mut self, now_ms: u64) -> Hlc {
        let wall = now_ms.max(self.last.wall);
        let n = if wall == self.last.wall {
            self.last.n + 1
        } else {
            0
        };
        self.last = Hlc {
            wall,
            n,
            dev: self.last.dev.clone(),
        };
        self.last.clone()
    }

    pub fn observe(&mut self, remote: &Hlc, now_ms: u64) {
        let wall = now_ms.max(self.last.wall).max(remote.wall);
        let n = if wall == self.last.wall && wall == remote.wall {
            self.last.n.max(remote.n) + 1
        } else if wall == self.last.wall {
            self.last.n + 1
        } else if wall == remote.wall {
            remote.n + 1
        } else {
            0
        };
        self.last = Hlc {
            wall,
            n,
            dev: self.last.dev.clone(),
        };
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadPosition {
    pub epoch: u64,
    pub seq: u64,
}

pub fn compare_read_position(a: ReadPosition, b: ReadPosition) -> std::cmp::Ordering {
    a.epoch.cmp(&b.epoch).then_with(|| a.seq.cmp(&b.seq))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MetaUpdate {
    pub field: String,
    pub value: Value,
    pub hlc: Hlc,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct MetaState {
    pub fields: HashMap<String, (Value, Hlc)>,
}

/// Last-writer-wins HLC merge matching `packages/protocol/src/hlc.ts`.
pub fn merge_meta(state: &mut MetaState, update: MetaUpdate) -> bool {
    if let Some((cur_val, cur_hlc)) = state.fields.get(&update.field) {
        let pos_ord = if update.field == "readUpTo" {
            let a = serde_json::from_value::<ReadPosition>(update.value.clone()).ok();
            let b = serde_json::from_value::<ReadPosition>(cur_val.clone()).ok();
            match (a, b) {
                (Some(a), Some(b)) => compare_read_position(a, b),
                _ => std::cmp::Ordering::Equal,
            }
        } else {
            std::cmp::Ordering::Equal
        };
        let ord = pos_ord.then_with(|| compare_hlc(&update.hlc, cur_hlc));
        match ord {
            std::cmp::Ordering::Less => return false,
            std::cmp::Ordering::Equal => {
                let next_c = canonicalize(&update.value).unwrap_or_default();
                let cur_c = canonicalize(cur_val).unwrap_or_default();
                if next_c <= cur_c {
                    return false;
                }
            }
            std::cmp::Ordering::Greater => {}
        }
    }
    state
        .fields
        .insert(update.field, (update.value, update.hlc));
    true
}

// ---------------------------------------------------------------------------
// Durable Queue & Cross-Machine Subtasks (§8)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueStatus {
    Queued,
    Delivering,
    Delivered,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueVia {
    App,
    #[default]
    User,
    Hub,
    Automation,
    Agent,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub id: String,
    pub thread_id: String,
    pub queue_seq: u64,
    pub sort_order: i64,
    pub payload_json: String,
    pub status: QueueStatus,
    pub via: QueueVia,
    pub held: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueAck {
    pub id: String,
    pub thread_id: String,
    pub queue_seq: u64,
    pub queue_depth: usize,
    pub rev: u64,
    pub accepted_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum QueueOp {
    Enqueue {
        thread_id: String,
        payload: Value,
        #[serde(default)]
        via: QueueVia,
    },
    Edit {
        thread_id: String,
        item_id: String,
        payload: Value,
    },
    Remove {
        thread_id: String,
        item_id: String,
    },
    Clear {
        thread_id: String,
    },
    Steer {
        thread_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        payload: Option<Value>,
        #[serde(default)]
        via: QueueVia,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    Requested,
    NotDelivered,
    Accepted,
    PendingPolicy,
    NotStarted,
    Running,
    WaitingApproval,
    WaitingInput,
    Stalled,
    Paused,
    Cancelling,
    Done,
    Failed,
    Cancelled,
    Declined,
}

impl TaskState {
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            TaskState::Done | TaskState::Failed | TaskState::Cancelled | TaskState::Declined
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSpawnRequest {
    pub task_id: String,
    pub attempt_id: String,
    pub parent_thread: String,
    pub child_thread: String,
    pub source_account: String,
    pub source_machine: String,
    pub target_machine: String,
    pub project: String,
    pub runtime: RuntimeId,
    pub mode: PermissionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub peers: Vec<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerMessage {
    pub message_id: String,
    pub root_thread: String,
    pub from_task: String,
    pub from_thread: String,
    pub from_machine: String,
    pub to_task: String,
    pub to_thread: String,
    pub to_machine: String,
    pub text: String,
    pub sent_at: i64,
}
