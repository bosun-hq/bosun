//! Wire-compatible protocol types for Bosun v0 + V1 active runtimes + durable queue + orchestration.
//!
//! Strictly locked to the 3 V1 active runtimes: `claude`, `codex`, and `agy`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::str::FromStr;

pub const PROTOCOL_VERSION: u8 = 0;
pub const MAX_ENVELOPE_BYTES: usize = 1_048_576;

/// V1 active runtimes only. Other runtimes are intentionally absent.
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

    /// Whether `runtimes/acp.rs` drives it. Such a CLI runs in its own way of asking, and only Bosun's own record
    /// tells what its turns used.
    pub const fn speaks_acp(self) -> bool {
        !matches!(self, RuntimeId::Claude | RuntimeId::Codex)
    }

    /// All runtimes are first-class subtask targets in Rust `bosund`.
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
            "claude" => Ok(RuntimeId::Claude),
            "codex" => Ok(RuntimeId::Codex),
            "agy" => Ok(RuntimeId::Agy),
            "grok" => Ok(RuntimeId::Grok),
            "dsh" => Ok(RuntimeId::Dsh),
            "devin" => Ok(RuntimeId::Devin),
            other => Err(format!(
                "unsupported runtime '{other}' (supported: claude, codex, agy, grok, dsh, devin)"
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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
    /// Canonical ordering: `ReadOnly (0) < ApprovalRequired (1) < AutoEdit/Auto (2) < FullAccess (3)`.
    pub const fn rank(self) -> u8 {
        match self {
            PermissionMode::ReadOnly => 0,
            PermissionMode::ApprovalRequired => 1,
            PermissionMode::AutoEdit | PermissionMode::Auto => 2,
            PermissionMode::FullAccess => 3,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub efforts: Option<Vec<ModelEffort>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ModelEffort>,
    /// The agent said that this model has no levels. Without it and without `efforts`, Antigravity has not told yet.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_efforts: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast: Option<bool>,
}

/// Wire-compatible with `@bosun/identity` `RuntimeLimitSummary`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLimitSummary {
    pub window: LimitWindowKind,
    pub remaining: Option<f64>,
    pub reset_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<i64>,
    pub limited: bool,
}

/// Wire-compatible with `@bosun/identity` `RuntimeQuotaWindow`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeQuotaWindow {
    pub window: LimitWindowKind,
    pub remaining: Option<f64>,
    pub reset_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<i64>,
    pub limited: bool,
    /// True when the window has not started consuming yet (100% left and resetAt ≈ observedAt + windowLength).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_started: Option<bool>,
}

/// Wire-compatible with `@bosun/identity` `RuntimeQuotaGroup`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeQuotaGroup {
    /// Stable group key, e.g. `"gemini"`, `"3p"`, `"default"`.
    pub key: String,
    /// Human-readable heading (e.g. `"Gemini 模型"`, `"Claude & GPT 模型"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub windows: Vec<RuntimeQuotaWindow>,
}

/// Wire-compatible with `@bosun/identity` `RuntimeSummary`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSummary {
    pub id: RuntimeId,
    pub version: Option<String>,
    pub login: LoginState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_auth: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_probe_failed: Option<bool>,
    pub account_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub healthy: Option<bool>,
    pub limits: Vec<RuntimeLimitSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_groups: Option<Vec<RuntimeQuotaGroup>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<RuntimeModel>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_state: Option<RuntimeBuildState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relays_questions: Option<bool>,
}

// ---------------------------------------------------------------------------
// Bosun v0 Wire Envelopes (§2, §3.1, §4, §5.1, §11.5)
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
pub struct InventoryBody {
    pub name: String,
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtimes: Option<Vec<RuntimeSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_orchestration_v1: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trusted_auto_accept: Option<bool>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecordBody {
    pub item: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    pub ts: i64,
    pub status: String,
    pub data: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native: Option<Value>,
}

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

/// Unified thread wire unit: either a persisted record (`t = "rec"`) or an ephemeral frame (`t = "frm"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RecordFrame {
    Record(RecordEnvelope),
    Frame(FrameEnvelope),
}

// ---------------------------------------------------------------------------
// Always-Sendable Per-Thread Queue Protocol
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

impl QueueStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            QueueStatus::Queued => "queued",
            QueueStatus::Delivering => "delivering",
            QueueStatus::Delivered => "delivered",
            QueueStatus::Cancelled => "cancelled",
            QueueStatus::Failed => "failed",
        }
    }
}

impl FromStr for QueueStatus {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "queued" => Ok(QueueStatus::Queued),
            "delivering" => Ok(QueueStatus::Delivering),
            "delivered" => Ok(QueueStatus::Delivered),
            "cancelled" => Ok(QueueStatus::Cancelled),
            "failed" => Ok(QueueStatus::Failed),
            other => Err(format!("unknown queue status: {other}")),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueVia {
    App,
    User,
    Hub,
    Automation,
    Agent,
    Other,
}

impl QueueVia {
    pub const fn as_str(self) -> &'static str {
        match self {
            QueueVia::App => "app",
            QueueVia::User => "user",
            QueueVia::Hub => "hub",
            QueueVia::Automation => "automation",
            QueueVia::Agent => "agent",
            QueueVia::Other => "other",
        }
    }

    pub const fn is_person(self) -> bool {
        matches!(self, QueueVia::App | QueueVia::User)
    }
}

impl Default for QueueVia {
    fn default() -> Self {
        QueueVia::User
    }
}

impl FromStr for QueueVia {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "app" => Ok(QueueVia::App),
            "user" => Ok(QueueVia::User),
            "hub" => Ok(QueueVia::Hub),
            "automation" => Ok(QueueVia::Automation),
            "agent" => Ok(QueueVia::Agent),
            _ => Ok(QueueVia::Other),
        }
    }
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

/// Queue operations exposed over encrypted commands and local IPC.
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
        /// Existing queued item id to promote & steer, or `None` when supplying a fresh `payload`.
        #[serde(skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        payload: Option<Value>,
        #[serde(default)]
        via: QueueVia,
    },
}

// ---------------------------------------------------------------------------
// Cross-Machine Subtask & Peer Messaging Protocol (§8)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    /// Not sent yet: a dependency is unfinished.
    Blocked,
    /// Not sent yet: a dependency failed or was cancelled.
    BlockedFailed,
    /// Not sent yet: the parent thread runs as many subtasks as it may.
    Queued,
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

    /// True while the attempt exists only on the parent's machine.
    pub const fn is_unsent(self) -> bool {
        matches!(self, TaskState::Blocked | TaskState::BlockedFailed | TaskState::Queued)
    }

    /// True once an attempt can no longer run (includes `NotStarted` alongside terminal outcomes).
    pub const fn is_ended(self) -> bool {
        self.is_terminal() || matches!(self, TaskState::NotStarted)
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
    #[serde(default)]
    pub depends_on: Vec<String>,
    pub created_at: i64,
    /// Optional absolute expiry timestamp (epoch ms). Expired spawns must never execute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_after_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_attempt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_attempt: Option<String>,
    /// When the recipient's runtime, or the machine it runs on, took the message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_at: Option<i64>,
    /// Queue item that brings the message to a recipient on this machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_item: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_runtimes_of_this_writer_have_an_id() {
        for runtime in RuntimeId::ALL {
            assert_eq!(runtime.as_str().parse::<RuntimeId>().unwrap(), runtime);
            assert_eq!(serde_json::to_value(runtime).unwrap(), runtime.as_str());
        }
        assert_eq!("claude".parse::<RuntimeId>().unwrap(), RuntimeId::Claude);
        assert_eq!("codex".parse::<RuntimeId>().unwrap(), RuntimeId::Codex);
        assert_eq!("agy".parse::<RuntimeId>().unwrap(), RuntimeId::Agy);
        for hidden in ["cursor", "opencode", "kiro", "pi", "muse", "fx"] {
            assert!(
                hidden.parse::<RuntimeId>().is_err(),
                "hidden runtime {hidden} must be rejected in V1"
            );
            assert!(
                serde_json::from_str::<RuntimeId>(&format!("\"{hidden}\"")).is_err(),
                "hidden runtime {hidden} must fail deserialization"
            );
        }
    }

    #[test]
    fn quota_groups_wire_format_matches_identity() {
        let summary = RuntimeSummary {
            id: RuntimeId::Agy,
            version: Some("1.5.25".into()),
            login: LoginState::LoggedIn,
            api_key_auth: None,
            login_probe_failed: None,
            account_count: Some(1),
            healthy: Some(true),
            limits: vec![],
            quota_groups: Some(vec![RuntimeQuotaGroup {
                key: "gemini".into(),
                label: Some("Gemini 模型".into()),
                windows: vec![RuntimeQuotaWindow {
                    window: LimitWindowKind::FiveHour,
                    remaining: Some(1.0),
                    reset_at: None,
                    observed_at: Some(1734000000000),
                    limited: false,
                    not_started: Some(true),
                }],
            }]),
            models: None,
            build_state: None,
            relays_questions: None,
        };
        let v = serde_json::to_value(&summary).unwrap();
        assert_eq!(v["id"], "agy");
        assert_eq!(v["login"], "logged_in");
        assert_eq!(v["quotaGroups"][0]["key"], "gemini");
        assert_eq!(v["quotaGroups"][0]["label"], "Gemini 模型");
        assert_eq!(v["quotaGroups"][0]["windows"][0]["window"], "five_hour");
        assert_eq!(v["quotaGroups"][0]["windows"][0]["notStarted"], true);
        assert!(v["quotaGroups"][0]["windows"][0]["resetAt"].is_null());
    }

    #[test]
    fn queue_op_serde_roundtrip() {
        let op = QueueOp::Steer {
            thread_id: "thr_abc".into(),
            item_id: Some("q_1".into()),
            payload: Some(serde_json::json!({"text": "focus on tests"})),
            via: QueueVia::User,
        };
        let raw = serde_json::to_string(&op).unwrap();
        let parsed: QueueOp = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed, op);
    }
}
