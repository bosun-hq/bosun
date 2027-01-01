//! Cross-machine subtask orchestration, Manager <-> Helper coordination & sibling peer-messaging dispatcher.
//!
//! V1 guarantees:
//! - Supports ALL 3 V1 active runtimes (`claude`, `codex`, `agy`) as subtask targets.
//! - Same-account trusted-machine `trusted_auto_accept: bool` policy:
//!   - When enabled for a verified active machine on the same account (within `task_approval_cap`),
//!     subtasks auto-accept immediately with zero stacked approval cards.
//!   - When disabled, explicit human approval (`AskApproval`) is strictly preserved.
//! - Structured Manager <-> Helper coordination:
//!   - Live execution phases (`TaskPhase`) and concise current-action status (`now`, <= 200 chars)
//!     projected directly into task cards for `TaskBoard` and `OrchestrationMap`.
//!   - Blocking questions (`BlockingQuestion`) with top-level open-question aggregation and
//!     automatic helper wakeup enqueueing onto `child_thread` upon Lead/human resolution.
//!   - Shared orchestration plans (`SharedPlan` + `PlanStep`) with optimistic revision concurrency.
//!   - Cross-machine `peers` messaging between sibling subtasks across different machines with
//!     bounded per-task peer history (last 64 messages): local siblings route straight into
//!     `QueueEngine`; remote siblings seal into E2E encrypted `CommandEnvelope`s addressed to the
//!     sibling's host machine.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use thiserror::Error;

use crate::crypto::{build_command, CryptoError, DeviceIdentity};
use crate::protocol::{
    Checkpoint, CommandEnvelope, PeerMessage, PermissionMode, QueueAck, QueueVia, RuntimeId,
    TaskSpawnRequest, TaskState,
};
use crate::queue::{QueueEngine, QueueError};
use crate::store::StoreError;
use crate::task_store::{TaskStore, PLAN, TASK};

/// Maximum Unicode scalar characters retained in `TaskRecord::now`.
pub const MAX_NOW_CHARS: usize = 200;

/// Maximum sibling peer messages retained in `TaskRecord::peer_history`.
pub const MAX_PEER_HISTORY: usize = 64;

/// Maximum characters retained when deriving a task card title from an initial prompt.
const MAX_TITLE_CHARS: usize = 120;

#[derive(Debug, Error)]
pub enum OrchestrationError {
    #[error("illegal task transition from {from:?} to {to:?}")]
    IllegalTransition { from: TaskState, to: TaskState },
    #[error("task not found: {0}")]
    TaskNotFound(String),
    #[error("peer messaging denied: {0}")]
    PeerDenied(String),
    #[error("blocking question not found: {question_id} on task {task_id}")]
    QuestionNotFound {
        task_id: String,
        question_id: String,
    },
    #[error("blocking question already answered: {0}")]
    QuestionAlreadyAnswered(String),
    #[error("shared plan revision conflict: expected {expected}, actual {actual}")]
    PlanRevisionConflict { expected: u64, actual: u64 },
    #[error("policy rejected: {0}")]
    PolicyRejected(String),
    #[error("invalid orchestration input: {0}")]
    InvalidInput(String),
    #[error("queue error: {0}")]
    Queue(#[from] QueueError),
    #[error("crypto error: {0}")]
    Crypto(#[from] CryptoError),
    #[error("task store error: {0}")]
    Store(#[from] StoreError),
}

// ---------------------------------------------------------------------------
// Structured Execution Phases, Blocking Questions & Shared Plans
// ---------------------------------------------------------------------------

/// Structured execution phase reported by a helper (or transitioned by orchestration lifecycle).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskPhase {
    #[default]
    Planning,
    Building,
    Testing,
    Reviewing,
    Blocked,
    Done,
    Failed,
    Cancelled,
}

impl TaskPhase {
    pub const ALL: [TaskPhase; 8] = [
        TaskPhase::Planning,
        TaskPhase::Building,
        TaskPhase::Testing,
        TaskPhase::Reviewing,
        TaskPhase::Blocked,
        TaskPhase::Done,
        TaskPhase::Failed,
        TaskPhase::Cancelled,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            TaskPhase::Planning => "planning",
            TaskPhase::Building => "building",
            TaskPhase::Testing => "testing",
            TaskPhase::Reviewing => "reviewing",
            TaskPhase::Blocked => "blocked",
            TaskPhase::Done => "done",
            TaskPhase::Failed => "failed",
            TaskPhase::Cancelled => "cancelled",
        }
    }

    /// True while the helper is actively making forward progress (not blocked or terminal).
    pub const fn is_active(self) -> bool {
        matches!(
            self,
            TaskPhase::Planning | TaskPhase::Building | TaskPhase::Testing | TaskPhase::Reviewing
        )
    }

    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            TaskPhase::Done | TaskPhase::Failed | TaskPhase::Cancelled
        )
    }
}

impl fmt::Display for TaskPhase {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for TaskPhase {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "planning" => Ok(TaskPhase::Planning),
            "building" => Ok(TaskPhase::Building),
            "testing" => Ok(TaskPhase::Testing),
            "reviewing" => Ok(TaskPhase::Reviewing),
            "blocked" => Ok(TaskPhase::Blocked),
            "done" => Ok(TaskPhase::Done),
            "failed" => Ok(TaskPhase::Failed),
            "cancelled" | "canceled" => Ok(TaskPhase::Cancelled),
            other => Err(format!(
                "unknown task phase '{other}' (expected one of: planning, building, testing, reviewing, blocked, done, failed, cancelled)"
            )),
        }
    }
}

/// Blocking decision raised by a Helper and resolved by the Lead agent or a human operator.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockingQuestion {
    pub id: String,
    pub task_id: String,
    pub text: String,
    #[serde(default)]
    pub options: Vec<String>,
    pub asked_by: String,
    pub asked_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_at: Option<i64>,
}

impl BlockingQuestion {
    pub fn is_open(&self) -> bool {
        self.answer.is_none()
    }
}

/// Single step in a shared multi-machine orchestration plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanStep {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_task: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_machine: Option<String>,
    #[serde(default)]
    pub phase: TaskPhase,
    #[serde(default)]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

/// Revisioned orchestration plan shared across a Lead thread and all of its Helper subtasks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedPlan {
    pub parent_thread: String,
    pub revision: u64,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub markdown: String,
    #[serde(default)]
    pub steps: Vec<PlanStep>,
    pub updated_at: i64,
    pub updated_by: String,
}

// ---------------------------------------------------------------------------
// Spawn Admission Policy & State Machine
// ---------------------------------------------------------------------------

/// Caller-side policy metadata for a verified remote peer machine.
/// New/unknown remote machines NEVER default to `trusted_auto_accept: true`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteTargetPolicy {
    pub trusted_auto_accept: bool,
    pub explicit_reject: bool,
    pub cap: PermissionMode,
    pub online: bool,
    pub projects: Vec<String>,
    pub runtimes: Vec<RuntimeId>,
}

impl Default for RemoteTargetPolicy {
    fn default() -> Self {
        Self {
            trusted_auto_accept: false,
            explicit_reject: false,
            cap: PermissionMode::ApprovalRequired,
            online: true,
            projects: Vec::new(),
            runtimes: Vec::new(),
        }
    }
}

/// Verified machine directory entry used to authenticate same-account peers & seal remote commands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedPeerMachine {
    pub device_id: String,
    pub account_id: String,
    pub active: bool,
    pub box_public: [u8; 32],
    pub sign_public: [u8; 32],
}

/// Policy context evaluated on the target machine when a `TaskSpawnRequest` arrives.
#[derive(Debug, Clone)]
pub struct SpawnPolicyContext {
    pub local_account: String,
    pub local_machine: String,
    /// V1 same-account trusted-machine toggle (`config.trusted_auto_accept`).
    pub trusted_auto_accept: bool,
    pub task_approval_cap: PermissionMode,
    pub allow_child_spawn: bool,
    /// Verified active machines belonging to the account.
    pub known_machines: HashMap<String, TrustedPeerMachine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum SpawnPolicyDecision {
    /// Immediately admitted without stacking an approval card.
    AutoAccept,
    /// Explicit approval card required from a client device.
    AskApproval,
    /// Refused immediately with a protocol reason.
    Reject { reason: String },
}

/// Evaluates whether an incoming `TaskSpawnRequest` should auto-accept, ask for explicit approval,
/// or be rejected.
///
/// Supports all 3 V1 runtimes (`claude`, `codex`, `agy`).
pub fn evaluate_spawn_policy(
    req: &TaskSpawnRequest,
    ctx: &SpawnPolicyContext,
) -> SpawnPolicyDecision {
    if !ctx.allow_child_spawn {
        return SpawnPolicyDecision::Reject {
            reason: "child_spawn_denied".into(),
        };
    }

    if !req.runtime.supports_subtasks() {
        return SpawnPolicyDecision::Reject {
            reason: "unsupported_target".into(),
        };
    }

    // Account isolation: never accept tasks from another account.
    if req.source_account != ctx.local_account {
        return SpawnPolicyDecision::Reject {
            reason: "wrong_account".into(),
        };
    }

    // Sender must be either this machine itself or a verified active machine in the same account.
    let sender_is_trusted_same_account = req.source_machine == ctx.local_machine
        || ctx
            .known_machines
            .get(&req.source_machine)
            .is_some_and(|m| m.active && m.account_id == ctx.local_account);

    if !sender_is_trusted_same_account {
        return SpawnPolicyDecision::Reject {
            reason: "unknown_target".into(),
        };
    }

    // Enforce machine permission ceiling.
    if !req.mode.within_cap(ctx.task_approval_cap) {
        return SpawnPolicyDecision::Reject {
            reason: "policy_rejected".into(),
        };
    }

    if ctx.trusted_auto_accept {
        SpawnPolicyDecision::AutoAccept
    } else {
        SpawnPolicyDecision::AskApproval
    }
}

/// Bosun §8.2 subtask state transition rules.
pub fn can_transition(from: TaskState, to: TaskState) -> bool {
    use TaskState::*;
    matches!(
        (from, to),
        (Requested, NotDelivered | Accepted | PendingPolicy | NotStarted | Cancelling)
            | (NotDelivered, Accepted | PendingPolicy | NotStarted | Cancelling)
            | (PendingPolicy, Accepted | NotStarted | Declined | Cancelling | Cancelled)
            | (
                Accepted,
                Running | WaitingApproval | WaitingInput | Done | Failed | NotStarted | Cancelling
                    | Cancelled
            )
            | (NotStarted, Cancelled)
            | (
                Running,
                WaitingApproval | WaitingInput | Stalled | Paused | Done | Failed | Cancelling | Cancelled
            )
            | (WaitingApproval, Running | Stalled | Done | Failed | Cancelling | Cancelled)
            | (WaitingInput, Running | Stalled | Done | Failed | Cancelling | Cancelled)
            | (
                Stalled,
                Running | WaitingApproval | WaitingInput | Paused | Done | Failed | Cancelling | Cancelled
            )
            | (Paused, Running | Cancelling | Cancelled)
            | (Cancelling, Cancelled | Done | Failed | Declined | NotStarted)
    )
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtaskRecord {
    pub task_id: String,
    pub attempt_id: String,
    pub root_thread: String,
    pub child_thread: String,
    pub source_machine: String,
    pub target_machine: String,
    pub runtime: RuntimeId,
    pub mode: PermissionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub state: TaskState,
    pub peers: HashSet<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub phase: TaskPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now: Option<String>,
    #[serde(default)]
    pub artifacts: Vec<String>,
    #[serde(default)]
    pub open_questions: Vec<BlockingQuestion>,
    #[serde(default)]
    pub peer_history: Vec<PeerMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Alias for `SubtaskRecord` used throughout Manager <-> Helper coordination.
pub type TaskRecord = SubtaskRecord;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct TaskMeta {
    pub(crate) project: String,
    pub(crate) title: String,
    pub(crate) prompt: String,
    /// Parent turn that asked for the task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) run: Option<String>,
    /// The child's latest turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) child_run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) json_result: Option<crate::task_outcome::JsonResult>,
    /// The usage limit that a paused task waits for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) limit: Option<Value>,
    /// The task was called off, and its machine has not said yet that it no longer runs.
    #[serde(default)]
    pub(crate) stopping: bool,
}

/// Everything the orchestrator keeps about one task, as stored in `tasks.sqlite`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredTask {
    pub(crate) record: SubtaskRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) meta: Option<TaskMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) not_after: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) prior_phase: Option<TaskPhase>,
    #[serde(default)]
    pub(crate) questions: Vec<BlockingQuestion>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PeerDispatch {
    /// Target sibling lives on this machine: message enqueued directly into its `QueueEngine`.
    LocalQueued(QueueAck),
    /// Target sibling lives on another machine: E2E sealed & signed `CommandEnvelope` ready for relay/LAN.
    RemoteEnvelope {
        target_machine: String,
        envelope: CommandEnvelope,
    },
}

// ---------------------------------------------------------------------------
// Text Normalization & Task-Card Projection Helpers
// ---------------------------------------------------------------------------

fn normalize_single_line(raw: &str, max_chars: usize) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if max_chars == 0 {
        return None;
    }
    if collapsed.chars().count() <= max_chars {
        Some(collapsed)
    } else if max_chars == 1 {
        Some("…".to_owned())
    } else {
        let mut out: String = collapsed.chars().take(max_chars - 1).collect();
        out.push('…');
        Some(out)
    }
}

fn normalize_now(raw: &str) -> Option<String> {
    normalize_single_line(raw, MAX_NOW_CHARS)
}

fn derive_title(prompt: &str, task_id: &str) -> String {
    let first_line = prompt
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or(task_id);
    normalize_single_line(first_line, MAX_TITLE_CHARS).unwrap_or_else(|| task_id.to_owned())
}

fn is_task_attempt_pair(task_id: &str, attempt_id: &str) -> bool {
    !task_id.is_empty()
        && attempt_id.len() > task_id.len() + 1
        && attempt_id.starts_with(task_id)
        && attempt_id.as_bytes()[task_id.len()] == b'.'
}

fn append_bounded_peer_message(history: &mut Vec<PeerMessage>, msg: PeerMessage) {
    if history.iter().any(|existing| existing.message_id == msg.message_id) {
        return;
    }
    history.push(msg);
    if history.len() > MAX_PEER_HISTORY {
        let overflow = history.len() - MAX_PEER_HISTORY;
        history.drain(..overflow);
    }
}

fn phase_to_target_state(current: TaskState, phase: TaskPhase) -> Result<TaskState, OrchestrationError> {
    use TaskPhase::*;
    use TaskState as S;

    let desired = match phase {
        Planning | Building | Testing | Reviewing => S::Running,
        Blocked => S::WaitingInput,
        Done => S::Done,
        Failed => S::Failed,
        Cancelled => S::Cancelled,
    };

    if current.is_terminal() {
        // Idempotent metadata/summary/artifact updates are allowed only for the matching terminal state.
        return if current == desired {
            Ok(current)
        } else {
            Err(OrchestrationError::IllegalTransition {
                from: current,
                to: desired,
            })
        };
    }

    match current {
        S::Blocked | S::BlockedFailed | S::Queued | S::PendingPolicy | S::Requested | S::NotDelivered => {
            if desired == S::Cancelled {
                Ok(S::Cancelled)
            } else {
                Err(OrchestrationError::IllegalTransition {
                    from: current,
                    to: desired,
                })
            }
        }
        S::NotStarted => {
            if desired == S::Cancelled {
                Ok(S::Cancelled)
            } else {
                Err(OrchestrationError::IllegalTransition {
                    from: current,
                    to: desired,
                })
            }
        }
        S::Cancelling => match desired {
            S::Cancelled | S::Done | S::Failed => Ok(desired),
            _ => Err(OrchestrationError::IllegalTransition {
                from: current,
                to: desired,
            }),
        },
        // Admitted / live states: an Accepted helper immediately reporting building/blocked/done/failed
        // implicitly transitions through Running.
        S::Accepted | S::Running | S::WaitingApproval | S::WaitingInput | S::Stalled | S::Paused => {
            Ok(desired)
        }
        S::Done | S::Failed | S::Cancelled | S::Declined => unreachable!("handled above"),
    }
}

fn build_task_card_json_inner(task: &TaskRecord, meta: Option<&TaskMeta>) -> Value {
    let mut data = Map::new();
    data.insert("task".to_owned(), json!(task.task_id));
    data.insert("attempt".to_owned(), json!(task.attempt_id));
    data.insert(
        "state".to_owned(),
        serde_json::to_value(task.state).unwrap_or_else(|_| json!("running")),
    );
    data.insert("since".to_owned(), json!(task.created_at));
    data.insert("updatedAt".to_owned(), json!(task.updated_at));
    data.insert("childThread".to_owned(), json!(task.child_thread));
    data.insert("rootThread".to_owned(), json!(task.root_thread));
    data.insert("sourceMachine".to_owned(), json!(task.source_machine));

    let mut target = Map::new();
    target.insert("machine".to_owned(), json!(task.target_machine));
    target.insert("runtime".to_owned(), json!(task.runtime.as_str()));
    if let Some(m) = meta {
        if !m.project.is_empty() {
            target.insert("project".to_owned(), json!(m.project));
        }
    }
    data.insert("target".to_owned(), Value::Object(target));

    if let Some(profile) = crate::thread_ops::profile_for_runtime(task.runtime) {
        data.insert("profile".to_owned(), json!(profile));
    }

    let title = meta
        .map(|m| m.title.as_str())
        .filter(|t| !t.is_empty())
        .unwrap_or(task.task_id.as_str());
    data.insert("title".to_owned(), json!(title));
    data.insert(
        "mode".to_owned(),
        serde_json::to_value(task.mode).unwrap_or_else(|_| json!("auto")),
    );

    let mut peers: Vec<&String> = task.peers.iter().collect();
    peers.sort();
    data.insert("peers".to_owned(), json!(peers));
    if !task.depends_on.is_empty() {
        data.insert("dependsOn".to_owned(), json!(task.depends_on));
    }

    data.insert("phase".to_owned(), json!(task.phase.as_str()));
    if let Some(ref now_text) = task.now {
        data.insert("now".to_owned(), json!(now_text));
    }

    // Align directly with `apps/client/src/data/record-view.ts` (`subtaskBody` & `summarize`):
    // `latest` reads `data.result.summary || data.summary`, so publishing `now` into `summary`
    // surfaces live helper progress directly on TaskBoard and OrchestrationMap cards.
    let live_summary = task
        .now
        .as_deref()
        .or_else(|| task.open_questions.first().map(|q| q.text.as_str()))
        .or(task.result_summary.as_deref());
    if let Some(summary) = live_summary {
        data.insert("summary".to_owned(), json!(summary));
    }

    if let Some(ref result_summary) = task.result_summary {
        data.insert("result".to_owned(), json!({ "summary": result_summary }));
    }
    if let Some(ref reason) = task.reason {
        data.insert("reason".to_owned(), json!(reason));
    }

    if let Some(first_open) = task.open_questions.iter().find(|q| q.is_open()) {
        data.insert("pending".to_owned(), json!({ "question": first_open.text }));
    }

    data.insert("artifacts".to_owned(), json!(task.artifacts));
    data.insert("openQuestions".to_owned(), json!(task.open_questions));
    data.insert("openQuestionCount".to_owned(), json!(task.open_questions.len()));
    data.insert("peerCount".to_owned(), json!(task.peer_history.len()));
    data.insert("peerHistory".to_owned(), json!(task.peer_history));

    Value::Object(data)
}

/// Builds clean `kind: "task"` card data JSON ready for `thread_ops::build_task_card_record`
/// and client `TaskBoard` / `OrchestrationMap` projections.
pub fn to_task_card_json(task: &TaskRecord) -> Value {
    build_task_card_json_inner(task, None)
}

// ---------------------------------------------------------------------------
// Agent Coordination Guidance & Environment Builders
// ---------------------------------------------------------------------------

/// Role played by an agent session within a Bosun orchestration tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentCoordinationRole {
    Lead,
    Helper,
}

/// Inputs used to format a concise, token-efficient coordination instruction block for an agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentGuidanceContext<'a> {
    pub role: AgentCoordinationRole,
    pub runtime: RuntimeId,
    pub thread_id: &'a str,
    pub task_id: Option<&'a str>,
    pub parent_thread: Option<&'a str>,
    pub peers: &'a [String],
}

/// Generates a concise, token-efficient (< 350 tokens) system instruction block for Claude / Codex /
/// Antigravity Lead or Helper sessions documenting exact Bosun coordination CLI commands.
pub fn format_agent_coordination_guidance(ctx: &AgentGuidanceContext<'_>) -> String {
    let task_ref = ctx.task_id.filter(|s| !s.trim().is_empty()).unwrap_or("<id>");
    let parent_ref = ctx
        .parent_thread
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(ctx.thread_id);

    match ctx.role {
        AgentCoordinationRole::Helper => {
            let peer_hint = if ctx.peers.is_empty() {
                String::new()
            } else {
                const MAX_SHOWN: usize = 6;
                let shown: Vec<&str> = ctx.peers.iter().take(MAX_SHOWN).map(String::as_str).collect();
                if ctx.peers.len() > MAX_SHOWN {
                    format!(" (peers: {}, +{} more)", shown.join(", "), ctx.peers.len() - MAX_SHOWN)
                } else {
                    format!(" (peers: {})", shown.join(", "))
                }
            };
            format!(
                "Bosun Coordination (helper · {rt} · task {task} · parent {parent})\n\
Follow system and user instructions first. Report live status via CLI (no polling; answers wake your thread):\n\
- Progress: `bosun task report --task {task} --phase <planning|building|testing|reviewing|done|blocked> --now \"<what you are doing right now>\"`\n\
- Blocked: `bosun task report --task {task} --phase blocked --now \"<summary>\" --question \"<exact decision needed>\"`\n\
- Peer sync{peer_hint}: `bosun task peer-send --from {task} --to <peer_id> --text \"<message>\"`\n\
- Shared plan: `bosun task plan get --thread {parent}` / `bosun task plan set --thread {parent} --title \"<title>\" --summary \"<summary>\"`\n\
Rules: Keep `--now` <= 200 chars, never spawn child tasks, never put secrets in plans or reports. When blocked, report once and yield until answered. Report `done` with a concise outcome summary.",
                rt = ctx.runtime.as_str(),
                task = task_ref,
                parent = parent_ref,
                peer_hint = peer_hint,
            )
        }
        AgentCoordinationRole::Lead => {
            format!(
                "Bosun Coordination (lead · {rt} · thread {thread})\n\
Follow system and user instructions first. Child completions and blocking questions wake you; yield and do not poll.\n\
- Shared plan: `bosun task plan get --thread {thread}` / `bosun task plan set --thread {thread} --title \"<title>\" --summary \"<summary>\"`\n\
- Helper progress contract: `bosun task report --task <id> --phase <planning|building|testing|reviewing|done|blocked> --now \"<what you are doing right now>\"`\n\
- Blocking questions: helpers run `bosun task report --task <id> --phase blocked --now \"<summary>\" --question \"<exact decision needed>\"`; answer or escalate promptly.\n\
- Sibling sync: `bosun task peer-send --from <id> --to <peer_id> --text \"<message>\"`\n\
Rules: Keep secrets out of plans and task prompts. Fix small findings yourself and synthesize helper artifacts on completion.",
                rt = ctx.runtime.as_str(),
                thread = ctx.thread_id,
            )
        }
    }
}

/// Builds environment variables injected into Claude / Codex / Antigravity agent child processes
/// so `bosun task ...` CLI subcommands automatically target the active Bosun daemon, thread, and task.
pub fn build_agent_task_env(
    bosun_home: &str,
    thread_id: &str,
    task_id: Option<&str>,
    parent_thread: Option<&str>,
    bin_path: Option<&str>,
) -> HashMap<String, String> {
    let mut env = HashMap::new();
    if !bosun_home.trim().is_empty() {
        env.insert("BOSUN_HOME".to_owned(), bosun_home.trim().to_owned());
    }
    if !thread_id.trim().is_empty() {
        env.insert("BOSUN_THREAD_ID".to_owned(), thread_id.trim().to_owned());
    }
    if let Some(tid) = task_id.map(str::trim).filter(|s| !s.is_empty()) {
        env.insert("BOSUN_TASK_ID".to_owned(), tid.to_owned());
    }
    if let Some(parent) = parent_thread.map(str::trim).filter(|s| !s.is_empty()) {
        env.insert("BOSUN_PARENT_THREAD_ID".to_owned(), parent.to_owned());
    }
    if let Some(bin) = bin_path.map(str::trim).filter(|s| !s.is_empty()) {
        env.insert("BOSUN_TASK_BIN".to_owned(), bin.to_owned());
    }
    env
}

/// Runtime-aware variant of `build_agent_task_env` that additionally enforces
/// `AGY_CLI_DISABLE_AUTO_UPDATE=true` whenever spawning Antigravity (`agy`).
pub fn build_agent_task_env_for_runtime(
    runtime: RuntimeId,
    bosun_home: &str,
    thread_id: &str,
    task_id: Option<&str>,
    parent_thread: Option<&str>,
    bin_path: Option<&str>,
) -> HashMap<String, String> {
    let mut env = build_agent_task_env(bosun_home, thread_id, task_id, parent_thread, bin_path);
    if runtime == RuntimeId::Agy {
        env.insert("AGY_CLI_DISABLE_AUTO_UPDATE".to_owned(), "true".to_owned());
    }
    env
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/// Coordinates cross-machine subtasks across `claude`, `codex`, `agy`, tracks live phase/progress,
/// manages blocking questions and shared plans, and routes sibling peer messages.
pub struct Orchestrator {
    local_identity: DeviceIdentity,
    policy: Mutex<SpawnPolicyContext>,
    peer_decisions: Mutex<HashMap<String, String>>,
    default_decision: Mutex<Option<String>>,
    disabled_runtimes: Mutex<HashSet<RuntimeId>>,
    allowed_projects: Mutex<Option<HashSet<String>>>,
    remote_targets: Mutex<HashMap<String, RemoteTargetPolicy>>,
    task_not_after: Mutex<HashMap<String, i64>>,
    tasks: Mutex<HashMap<String, SubtaskRecord>>,
    task_meta: Mutex<HashMap<String, TaskMeta>>,
    prior_phases: Mutex<HashMap<String, TaskPhase>>,
    questions: Mutex<HashMap<String, BlockingQuestion>>,
    plans: Mutex<HashMap<String, SharedPlan>>,
    seq: AtomicU64,
    queue: Option<Arc<QueueEngine>>,
    store: Option<Arc<TaskStore>>,
    /// Why an unsent task waits. Worked out again after a restart.
    waiting: Mutex<HashMap<String, Waiting>>,
    /// Signalled after every task change, so the task queue can move on.
    pub(crate) changed: tokio::sync::Notify,
}

/// What an unsent task waits for.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Waiting {
    pub(crate) blocked_by: Vec<String>,
    /// Place in the parent's fan-out queue, and how many subtasks may run at once.
    pub(crate) queue: Option<(usize, usize)>,
    /// The queue has no place left. It goes on by itself.
    pub(crate) queue_full: bool,
    /// The user has to let this stage start.
    pub(crate) held: bool,
    /// The commit it starts from is on its way to the target.
    pub(crate) sends_base: bool,
}

impl Orchestrator {
    pub fn new(
        local_identity: DeviceIdentity,
        policy: SpawnPolicyContext,
        queue: Option<Arc<QueueEngine>>,
    ) -> Self {
        Self {
            local_identity,
            policy: Mutex::new(policy),
            peer_decisions: Mutex::new(HashMap::new()),
            default_decision: Mutex::new(None),
            disabled_runtimes: Mutex::new(HashSet::new()),
            allowed_projects: Mutex::new(None),
            remote_targets: Mutex::new(HashMap::new()),
            task_not_after: Mutex::new(HashMap::new()),
            tasks: Mutex::new(HashMap::new()),
            task_meta: Mutex::new(HashMap::new()),
            prior_phases: Mutex::new(HashMap::new()),
            questions: Mutex::new(HashMap::new()),
            plans: Mutex::new(HashMap::new()),
            seq: AtomicU64::new(1),
            queue,
            store: None,
            waiting: Mutex::new(HashMap::new()),
            changed: tokio::sync::Notify::new(),
        }
    }

    /// Attaches the durable store and restores everything it holds. Later changes are saved even if
    /// restoring fails.
    pub fn attach_store(&mut self, store: Arc<TaskStore>) -> Result<(), OrchestrationError> {
        self.store = Some(Arc::clone(&store));
        {
            let tasks = self.tasks.get_mut().unwrap();
            let meta = self.task_meta.get_mut().unwrap();
            let not_after = self.task_not_after.get_mut().unwrap();
            let prior = self.prior_phases.get_mut().unwrap();
            let questions = self.questions.get_mut().unwrap();
            for (id, stored) in store.load::<StoredTask>(TASK)? {
                if let Some(m) = stored.meta {
                    meta.insert(id.clone(), m);
                }
                if let Some(exp) = stored.not_after {
                    not_after.insert(id.clone(), exp);
                }
                if let Some(phase) = stored.prior_phase {
                    prior.insert(id.clone(), phase);
                }
                questions.extend(stored.questions.into_iter().map(|q| (q.id.clone(), q)));
                tasks.insert(id, stored.record);
            }
        }
        self.plans.get_mut().unwrap().extend(store.load::<SharedPlan>(PLAN)?);
        Ok(())
    }

    /// Writes the current state of `task_id`. It snapshots under the `tasks` lock, so concurrent
    /// writers of one task always leave the newest state on disk.
    fn persist_task(&self, task_id: &str) -> Result<(), OrchestrationError> {
        let Some(ref store) = self.store else {
            return Ok(());
        };
        let tasks = self.tasks.lock().unwrap();
        let Some(record) = tasks.get(task_id).cloned() else {
            return Ok(());
        };
        let stored = StoredTask {
            record,
            meta: self.task_meta.lock().unwrap().get(task_id).cloned(),
            not_after: self.task_not_after.lock().unwrap().get(task_id).copied(),
            prior_phase: self.prior_phases.lock().unwrap().get(task_id).copied(),
            questions: self
                .questions
                .lock()
                .unwrap()
                .values()
                .filter(|q| q.task_id == task_id)
                .cloned()
                .collect(),
        };
        store.put(TASK, task_id, &stored)?;
        Ok(())
    }

    /// Saves a change that is already visible in memory. The task keeps running on a write error,
    /// and its next change saves the whole state again.
    fn save_task(&self, task_id: &str) {
        if let Err(err) = self.persist_task(task_id) {
            tracing::error!(task = %task_id, error = %err, "failed to persist task state");
        }
        self.changed.notify_one();
    }

    /// Records a new attempt that is not sent yet, replacing an ended earlier attempt.
    pub(crate) fn stage_task(
        &self,
        req: TaskSpawnRequest,
        run: &str,
    ) -> Result<SubtaskRecord, OrchestrationError> {
        let now = Utc::now().timestamp_millis();
        let previous = self.get_task(&req.task_id);
        let record = SubtaskRecord {
            task_id: req.task_id.clone(),
            attempt_id: req.attempt_id,
            root_thread: req.parent_thread,
            child_thread: req.child_thread,
            source_machine: req.source_machine,
            target_machine: req.target_machine,
            runtime: req.runtime,
            mode: req.mode,
            model: req.model,
            effort: req.effort,
            state: TaskState::Blocked,
            peers: req.peers.into_iter().collect(),
            depends_on: req.depends_on,
            created_at: previous.as_ref().map_or(req.created_at, |p| p.created_at),
            updated_at: now,
            phase: TaskPhase::Planning,
            now: None,
            artifacts: Vec::new(),
            open_questions: Vec::new(),
            peer_history: previous.map(|p| p.peer_history).unwrap_or_default(),
            result_summary: None,
            reason: None,
        };
        let title = derive_title(&req.prompt, &req.task_id);
        self.tasks.lock().unwrap().insert(record.task_id.clone(), record.clone());
        self.task_meta.lock().unwrap().insert(
            record.task_id.clone(),
            TaskMeta { project: req.project, title, prompt: req.prompt, run: Some(run.to_owned()), child_run: None, json_result: None, limit: None, stopping: false },
        );
        self.task_not_after.lock().unwrap().remove(&record.task_id);
        self.persist_new_task(&record.task_id)?;
        Ok(record)
    }

    /// Moves an unsent task to `state`. Returns the record when anything a reader sees changed.
    pub(crate) fn set_waiting(
        &self,
        task_id: &str,
        state: TaskState,
        waiting: Waiting,
    ) -> Option<SubtaskRecord> {
        let mut tasks = self.tasks.lock().unwrap();
        let rec = tasks.get_mut(task_id).filter(|t| t.state.is_unsent())?;
        let same_reason = self.waiting.lock().unwrap().insert(task_id.to_owned(), waiting.clone())
            == Some(waiting);
        if rec.state == state && same_reason {
            return None;
        }
        rec.state = state;
        rec.updated_at = Utc::now().timestamp_millis();
        let updated = rec.clone();
        drop(tasks);
        self.save_task(task_id);
        Some(updated)
    }

    /// The attempt left the queue for its target.
    pub(crate) fn mark_sent(
        &self,
        task_id: &str,
        state: TaskState,
        mode: PermissionMode,
    ) -> Option<SubtaskRecord> {
        let mut tasks = self.tasks.lock().unwrap();
        let rec = tasks.get_mut(task_id).filter(|t| t.state.is_unsent())?;
        self.waiting.lock().unwrap().remove(task_id);
        rec.state = state;
        rec.mode = mode;
        rec.now = (state == TaskState::Requested).then(|| "Waiting for target machine".to_owned());
        rec.updated_at = Utc::now().timestamp_millis();
        let updated = rec.clone();
        drop(tasks);
        self.save_task(task_id);
        Some(updated)
    }

    /// The attempt could not be sent.
    pub(crate) fn fail_send(&self, task_id: &str, reason: &str) -> Option<SubtaskRecord> {
        self.fail(task_id, TaskState::NotStarted, reason)
    }

    /// The attempt waits for a usage limit. Returns the record when anything a reader sees changed.
    pub(crate) fn pause(&self, task_id: &str, limit: &Value) -> Option<SubtaskRecord> {
        let mut tasks = self.tasks.lock().unwrap();
        let rec = tasks.get_mut(task_id).filter(|t| !t.state.is_ended() && !t.state.is_unsent())?;
        let previous = self.task_meta.lock().unwrap().get_mut(task_id)?.limit.replace(limit.clone());
        if rec.state == TaskState::Paused && previous.as_ref() == Some(limit) {
            return None;
        }
        if rec.phase.is_active() {
            self.prior_phases.lock().unwrap().insert(task_id.to_owned(), rec.phase);
        }
        rec.state = TaskState::Paused;
        rec.phase = TaskPhase::Blocked;
        rec.reason = Some("usage_limit".to_owned());
        rec.now = Some("Paused at its usage limit".to_owned());
        rec.updated_at = Utc::now().timestamp_millis();
        let updated = rec.clone();
        drop(tasks);
        self.save_task(task_id);
        Some(updated)
    }

    /// Ends an attempt whose target will not end it itself.
    pub(crate) fn fail(&self, task_id: &str, state: TaskState, reason: &str) -> Option<SubtaskRecord> {
        let mut tasks = self.tasks.lock().unwrap();
        let rec = tasks.get_mut(task_id).filter(|t| !t.state.is_ended())?;
        self.waiting.lock().unwrap().remove(task_id);
        rec.state = state;
        rec.phase = TaskPhase::Failed;
        rec.reason = Some(reason.to_owned());
        rec.now = None;
        rec.open_questions.clear();
        rec.updated_at = Utc::now().timestamp_millis();
        let updated = rec.clone();
        drop(tasks);
        self.save_task(task_id);
        Some(updated)
    }

    /// Forgets the tasks a deleted thread asked for, and what another machine asked it to do.
    pub(crate) fn forget_thread(&self, thread: &str) -> Vec<SubtaskRecord> {
        let mut gone = Vec::new();
        self.tasks.lock().unwrap().retain(|_, task| {
            let keep = task.root_thread != thread
                && (task.child_thread != thread || task.source_machine == self.local_identity.device);
            if !keep {
                gone.push(task.clone());
            }
            keep
        });
        self.plans.lock().unwrap().remove(thread);
        let stored = |kind: &str, id: &str| {
            if let Some(Err(err)) = self.store.as_ref().map(|store| store.remove(kind, id)) {
                tracing::error!(kind, id, error = %err, "failed to forget a deleted thread's task");
            }
        };
        stored(PLAN, thread);
        for task in &gone {
            self.task_meta.lock().unwrap().remove(&task.task_id);
            self.task_not_after.lock().unwrap().remove(&task.task_id);
            self.prior_phases.lock().unwrap().remove(&task.task_id);
            self.waiting.lock().unwrap().remove(&task.task_id);
            self.questions.lock().unwrap().retain(|_, question| question.task_id != task.task_id);
            stored(TASK, &task.task_id);
        }
        gone
    }

    pub(crate) fn waiting(&self, task_id: &str) -> Option<Waiting> {
        self.waiting.lock().unwrap().get(task_id).cloned()
    }

    /// Saved together with the state change that follows it.
    pub(crate) fn set_json_result(&self, task_id: &str, result: crate::task_outcome::JsonResult) {
        if let Some(meta) = self.task_meta.lock().unwrap().get_mut(task_id) {
            meta.json_result = Some(result);
        }
    }

    pub(crate) fn task_meta(&self, task_id: &str) -> Option<TaskMeta> {
        self.task_meta.lock().unwrap().get(task_id).cloned()
    }

    pub(crate) fn set_child_run(&self, task_id: &str, run: &str) {
        if let Some(meta) = self.task_meta.lock().unwrap().get_mut(task_id) {
            meta.child_run = Some(run.to_owned());
        }
        self.save_task(task_id);
    }

    pub(crate) fn await_stop(&self, task_id: &str) {
        self.set_stopping(task_id, true);
    }

    /// Returns whether the task still waited for it.
    pub(crate) fn stop_confirmed(&self, task_id: &str) -> bool {
        self.set_stopping(task_id, false)
    }

    fn set_stopping(&self, task_id: &str, stopping: bool) -> bool {
        let before = self.task_meta.lock().unwrap().get_mut(task_id).map(|meta| std::mem::replace(&mut meta.stopping, stopping));
        let changed = before.is_some_and(|before| before != stopping);
        if changed {
            self.save_task(task_id);
        }
        changed
    }

    /// A new task that cannot be saved is refused, because a restart would silently drop it.
    fn persist_new_task(&self, task_id: &str) -> Result<(), OrchestrationError> {
        self.persist_task(task_id).inspect_err(|_| {
            self.tasks.lock().unwrap().remove(task_id);
            self.task_meta.lock().unwrap().remove(task_id);
            self.task_not_after.lock().unwrap().remove(task_id);
        })
    }

    /// Settles tasks of this machine whose turn did not survive a daemon restart.
    ///
    /// The queue keeps an interrupted turn and runs it again, so a task with pending work stays
    /// live. Without any, an admitted task never started (`NotStarted`) and a running one waits for
    /// a follow-up or retry (`Stalled`). Returns the changed tasks.
    pub(crate) fn settle_after_restart(&self, has_pending_turn: impl Fn(&str) -> bool) -> Vec<TaskRecord> {
        let ts = Utc::now().timestamp_millis();
        let mut changed = Vec::new();
        for rec in self.tasks.lock().unwrap().values_mut() {
            if rec.target_machine != self.local_identity.device {
                continue;
            }
            let next = match (rec.state, has_pending_turn(&rec.child_thread)) {
                (TaskState::WaitingApproval, true) => TaskState::Running,
                (TaskState::Accepted, false) => TaskState::NotStarted,
                (TaskState::Running | TaskState::WaitingApproval, false) => TaskState::Stalled,
                _ => continue,
            };
            rec.state = next;
            match next {
                TaskState::NotStarted => {
                    rec.phase = TaskPhase::Failed;
                    rec.reason = Some("daemon_restarted".to_owned());
                    rec.now = Some("Bosun restarted before the task started".to_owned());
                }
                TaskState::Stalled => {
                    rec.now = Some("Interrupted by a Bosun restart".to_owned());
                }
                _ if rec.phase == TaskPhase::Blocked => {
                    let prior = self.prior_phases.lock().unwrap().remove(&rec.task_id);
                    rec.phase = prior.filter(|p| p.is_active()).unwrap_or(TaskPhase::Building);
                }
                _ => {}
            }
            rec.updated_at = ts;
            changed.push(rec.clone());
        }
        for rec in &changed {
            self.save_task(&rec.task_id);
        }
        changed
    }

    fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::Relaxed)
    }

    pub fn register_peer_machine(&self, machine: TrustedPeerMachine) {
        let device_id = machine.device_id.clone();
        self.policy
            .lock()
            .unwrap()
            .known_machines
            .insert(device_id, machine);
    }

    pub fn known_peer(&self, device_id: &str) -> Option<TrustedPeerMachine> {
        self.policy
            .lock()
            .unwrap()
            .known_machines
            .get(device_id)
            .cloned()
    }

    pub fn set_trusted_auto_accept(&self, enabled: bool) {
        self.policy.lock().unwrap().trusted_auto_accept = enabled;
    }

    pub fn set_task_approval_cap(&self, cap: PermissionMode) {
        self.policy.lock().unwrap().task_approval_cap = cap;
    }

    pub fn set_allow_child_spawn(&self, allow: bool) {
        self.policy.lock().unwrap().allow_child_spawn = allow;
    }

    pub fn set_default_decision(&self, decision: Option<String>) {
        *self.default_decision.lock().unwrap() = decision;
    }

    pub fn set_peer_decision(&self, source_machine: impl Into<String>, decision: impl Into<String>) {
        self.peer_decisions
            .lock()
            .unwrap()
            .insert(source_machine.into(), decision.into());
    }

    pub fn clear_peer_decision(&self, source_machine: &str) {
        self.peer_decisions.lock().unwrap().remove(source_machine);
    }

    pub fn set_disabled_runtimes(&self, runtimes: impl IntoIterator<Item = RuntimeId>) {
        *self.disabled_runtimes.lock().unwrap() = runtimes.into_iter().collect();
    }

    pub fn set_allowed_projects(&self, projects: Option<Vec<String>>) {
        *self.allowed_projects.lock().unwrap() = projects.map(|v| v.into_iter().collect());
    }

    pub fn set_remote_target_policy(&self, device_id: impl Into<String>, policy: RemoteTargetPolicy) {
        self.remote_targets
            .lock()
            .unwrap()
            .insert(device_id.into(), policy);
    }

    pub fn remote_target_policy(&self, device_id: &str) -> RemoteTargetPolicy {
        self.remote_targets
            .lock()
            .unwrap()
            .get(device_id)
            .cloned()
            .unwrap_or_default()
    }

    pub fn set_local_account(&self, account: impl Into<String>) {
        self.policy.lock().unwrap().local_account = account.into();
    }

    pub fn policy_snapshot(&self) -> (bool, PermissionMode, Vec<TrustedPeerMachine>) {
        let ctx = self.policy.lock().unwrap();
        (
            ctx.trusted_auto_accept,
            ctx.task_approval_cap,
            ctx.known_machines.values().cloned().collect(),
        )
    }

    /// Registers a daemon-authorized local or remote subtask in `TaskState::Accepted` without
    /// double-enqueuing, preserving idempotency across duplicate/reconnected events.
    pub fn register_authorized_spawn(
        &self,
        req: TaskSpawnRequest,
    ) -> Result<SubtaskRecord, OrchestrationError> {
        if !req.runtime.supports_subtasks() {
            return Err(OrchestrationError::PolicyRejected(
                "unsupported_target".into(),
            ));
        }
        let now = Utc::now().timestamp_millis();
        if req.not_after_ms.is_some_and(|exp| now > exp) {
            return Err(OrchestrationError::PolicyRejected("expired".into()));
        }
        if self.disabled_runtimes.lock().unwrap().contains(&req.runtime) {
            return Err(OrchestrationError::PolicyRejected(
                "runtime_unavailable".into(),
            ));
        }

        // Idempotent duplicate / closed-task protection.
        {
            let map = self.tasks.lock().unwrap();
            if let Some(existing) = map.get(&req.task_id) {
                if existing.attempt_id == req.attempt_id {
                    if matches!(existing.state, TaskState::Declined | TaskState::Cancelled) {
                        return Err(OrchestrationError::PolicyRejected("already_closed".into()));
                    }
                    return Ok(existing.clone());
                }
                if !existing.state.is_ended() {
                    return Err(OrchestrationError::PolicyRejected(
                        "duplicate_active_task".into(),
                    ));
                }
            }
        }

        let title = derive_title(&req.prompt, &req.task_id);
        let record = SubtaskRecord {
            task_id: req.task_id.clone(),
            attempt_id: req.attempt_id.clone(),
            root_thread: req.parent_thread.clone(),
            child_thread: req.child_thread.clone(),
            source_machine: req.source_machine.clone(),
            target_machine: req.target_machine.clone(),
            runtime: req.runtime,
            mode: req.mode,
            model: req.model.clone(),
            effort: req.effort.clone(),
            state: TaskState::Accepted,
            peers: req.peers.into_iter().collect(),
            depends_on: req.depends_on,
            created_at: req.created_at,
            updated_at: now,
            phase: TaskPhase::Planning,
            now: None,
            artifacts: Vec::new(),
            open_questions: Vec::new(),
            peer_history: Vec::new(),
            result_summary: None,
            reason: None,
        };
        self.tasks
            .lock()
            .unwrap()
            .insert(record.task_id.clone(), record.clone());
        if let Some(exp) = req.not_after_ms {
            self.task_not_after
                .lock()
                .unwrap()
                .insert(record.task_id.clone(), exp);
        }
        self.task_meta.lock().unwrap().insert(
            record.task_id.clone(),
            TaskMeta {
                project: req.project,
                title,
                prompt: req.prompt,
                run: None,
                child_run: None,
                json_result: None,
                limit: None,
                stopping: false,
            },
        );
        self.persist_new_task(&record.task_id)?;
        Ok(record)
    }

    /// Registers a parent-side remote subtask in `TaskState::Requested` without enqueueing locally.
    pub fn register_remote_spawn(
        &self,
        req: TaskSpawnRequest,
    ) -> Result<SubtaskRecord, OrchestrationError> {
        if !req.runtime.supports_subtasks() {
            return Err(OrchestrationError::PolicyRejected(
                "unsupported_target".into(),
            ));
        }
        let now = Utc::now().timestamp_millis();
        let title = derive_title(&req.prompt, &req.task_id);
        let record = SubtaskRecord {
            task_id: req.task_id.clone(),
            attempt_id: req.attempt_id.clone(),
            root_thread: req.parent_thread.clone(),
            child_thread: req.child_thread.clone(),
            source_machine: req.source_machine.clone(),
            target_machine: req.target_machine.clone(),
            runtime: req.runtime,
            mode: req.mode,
            model: req.model.clone(),
            effort: req.effort.clone(),
            state: TaskState::Requested,
            peers: req.peers.into_iter().collect(),
            depends_on: req.depends_on,
            created_at: req.created_at,
            updated_at: now,
            phase: TaskPhase::Planning,
            now: Some("Waiting for target machine".to_owned()),
            artifacts: Vec::new(),
            open_questions: Vec::new(),
            peer_history: Vec::new(),
            result_summary: None,
            reason: None,
        };
        self.tasks
            .lock()
            .unwrap()
            .insert(record.task_id.clone(), record.clone());
        self.task_meta.lock().unwrap().insert(
            record.task_id.clone(),
            TaskMeta {
                project: req.project,
                title,
                prompt: req.prompt,
                run: None,
                child_run: None,
                json_result: None,
                limit: None,
                stopping: false,
            },
        );
        self.persist_new_task(&record.task_id)?;
        Ok(record)
    }

    /// Applies a verified canonical `task_ack` (or target rejection) from the target machine onto
    /// the parent's tracked `SubtaskRecord`. Never regresses an ended attempt.
    pub fn apply_remote_ack(
        &self,
        task_id: &str,
        attempt_id: &str,
        target_machine: &str,
        next_state: TaskState,
        reason: Option<&str>,
        result_summary: Option<&str>,
    ) -> Result<(SubtaskRecord, bool), OrchestrationError> {
        let mut map = self.tasks.lock().unwrap();
        let rec = map
            .get_mut(task_id)
            .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;
        if rec.attempt_id != attempt_id || rec.target_machine != target_machine {
            return Err(OrchestrationError::PolicyRejected("stale_attempt".into()));
        }
        if rec.state.is_ended() {
            return if rec.state == next_state {
                Ok((rec.clone(), false))
            } else {
                Err(OrchestrationError::IllegalTransition {
                    from: rec.state,
                    to: next_state,
                })
            };
        }

        let was_ended = rec.state.is_ended();
        let changed = rec.state != next_state
            || reason.is_some_and(|r| rec.reason.as_deref() != Some(r))
            || result_summary.is_some_and(|s| rec.result_summary.as_deref() != Some(s));

        if rec.state == TaskState::Paused {
            rec.reason = None;
        }
        rec.state = next_state;
        match next_state {
            TaskState::PendingPolicy => {
                rec.phase = TaskPhase::Planning;
                rec.now = Some("Waiting for target approval".to_owned());
            }
            TaskState::Accepted => {
                rec.phase = TaskPhase::Planning;
                rec.now = Some("Accepted by target machine".to_owned());
            }
            TaskState::Running => {
                if !rec.phase.is_active() {
                    rec.phase = TaskPhase::Building;
                }
                rec.now = Some("Running on target machine".to_owned());
            }
            TaskState::WaitingApproval => {
                rec.phase = TaskPhase::Blocked;
                rec.now = Some("Waiting for tool approval on target".to_owned());
            }
            TaskState::WaitingInput => {
                rec.phase = TaskPhase::Blocked;
                rec.now = Some("Waiting for input on target".to_owned());
            }
            TaskState::Paused => {
                rec.phase = TaskPhase::Blocked;
            }
            TaskState::Done => {
                rec.phase = TaskPhase::Done;
                rec.open_questions.clear();
                self.prior_phases.lock().unwrap().remove(task_id);
                if let Some(s) = result_summary.map(str::trim).filter(|s| !s.is_empty()) {
                    rec.result_summary = Some(s.to_owned());
                    rec.now = normalize_now(s);
                }
            }
            TaskState::Failed | TaskState::Declined | TaskState::NotStarted => {
                rec.phase = TaskPhase::Failed;
                rec.open_questions.clear();
                self.prior_phases.lock().unwrap().remove(task_id);
                if let Some(r) = reason.map(str::trim).filter(|s| !s.is_empty()) {
                    rec.reason = Some(r.to_owned());
                }
                if let Some(s) = result_summary.map(str::trim).filter(|s| !s.is_empty()) {
                    rec.result_summary = Some(s.to_owned());
                    rec.now = normalize_now(s);
                } else if let Some(ref r) = rec.reason {
                    let msg = format!("Target ended task ({next_state:?}): {r}");
                    rec.now = normalize_now(&msg);
                }
            }
            TaskState::Cancelled => {
                rec.phase = TaskPhase::Cancelled;
                rec.open_questions.clear();
                self.prior_phases.lock().unwrap().remove(task_id);
                if let Some(r) = reason.map(str::trim).filter(|s| !s.is_empty()) {
                    rec.reason = Some(r.to_owned());
                }
            }
            _ => {}
        }
        rec.updated_at = Utc::now().timestamp_millis();
        let transitioned_to_ended = !was_ended && rec.state.is_ended();
        let updated = rec.clone();
        drop(map);
        self.save_task(task_id);
        Ok((updated, changed || transitioned_to_ended))
    }

    /// Evaluates spawn admission policy for `req` without mutating orchestrator state.
    pub fn evaluate_spawn(&self, req: &TaskSpawnRequest) -> SpawnPolicyDecision {
        let now = Utc::now().timestamp_millis();
        if req.not_after_ms.is_some_and(|exp| now > exp) {
            return SpawnPolicyDecision::Reject {
                reason: "expired".into(),
            };
        }
        if self.disabled_runtimes.lock().unwrap().contains(&req.runtime) {
            return SpawnPolicyDecision::Reject {
                reason: "runtime_unavailable".into(),
            };
        }
        if let Some(ref allowed) = *self.allowed_projects.lock().unwrap() {
            if !allowed.contains(&req.project) {
                return SpawnPolicyDecision::Reject {
                    reason: "unknown_project".into(),
                };
            }
        }
        let base = {
            let ctx = self.policy.lock().unwrap();
            evaluate_spawn_policy(req, &ctx)
        };
        if matches!(base, SpawnPolicyDecision::Reject { .. }) {
            return base;
        }
        // Per-peer policy overrides take precedence over the default machine decision. There are none
        // for this machine itself.
        let is_own = req.source_machine == self.local_identity.device;
        let peer_decision = self.peer_decisions.lock().unwrap().get(&req.source_machine).cloned();
        let default_decision = self.default_decision.lock().unwrap().clone();
        let decision = match peer_decision.filter(|_| !is_own).as_deref() {
            Some("accept") => SpawnPolicyDecision::AutoAccept,
            Some("reject") => SpawnPolicyDecision::Reject { reason: "policy_rejected".into() },
            Some(_) => SpawnPolicyDecision::AskApproval,
            None if default_decision.as_deref() == Some("reject") => {
                SpawnPolicyDecision::Reject { reason: "policy_rejected".into() }
            }
            None => base,
        };
        // No rule grants another machine a runtime that needs its profile accepted (§8.6).
        let needs_profile = !is_own && crate::thread_ops::profile_for_runtime(req.runtime).is_some();
        if needs_profile && decision == SpawnPolicyDecision::AutoAccept {
            return SpawnPolicyDecision::AskApproval;
        }
        decision
    }

    /// Admits an incoming `TaskSpawnRequest` under the configured policy, creating a tracked
    /// `SubtaskRecord` and (if auto-accepted locally) immediately queueing its initial prompt.
    ///
    /// Reconnected / duplicate frames carrying an already-seen `(task_id, attempt_id)` are
    /// handled idempotently (no duplicate execution); declined or cancelled tasks never restart.
    pub fn handle_spawn(
        &self,
        req: TaskSpawnRequest,
    ) -> Result<(SpawnPolicyDecision, Option<SubtaskRecord>), OrchestrationError> {
        let decision = self.evaluate_spawn(&req);
        if matches!(decision, SpawnPolicyDecision::Reject { .. }) {
            return Ok((decision, None));
        }

        // Duplicate / reconnect / revoked-task check BEFORE inserting or enqueueing!
        {
            let map = self.tasks.lock().unwrap();
            if let Some(existing) = map.get(&req.task_id) {
                if existing.attempt_id == req.attempt_id {
                    if matches!(existing.state, TaskState::Declined | TaskState::Cancelled) {
                        return Ok((
                            SpawnPolicyDecision::Reject {
                                reason: "already_closed".into(),
                            },
                            None,
                        ));
                    }
                    let existing_decision = if existing.state == TaskState::PendingPolicy {
                        SpawnPolicyDecision::AskApproval
                    } else {
                        SpawnPolicyDecision::AutoAccept
                    };
                    return Ok((existing_decision, Some(existing.clone())));
                }
                if !existing.state.is_terminal() {
                    return Ok((
                        SpawnPolicyDecision::Reject {
                            reason: "duplicate_active_task".into(),
                        },
                        None,
                    ));
                }
            }
        }

        let now = Utc::now().timestamp_millis();
        let state = match &decision {
            SpawnPolicyDecision::AutoAccept => TaskState::Accepted,
            SpawnPolicyDecision::AskApproval => TaskState::PendingPolicy,
            SpawnPolicyDecision::Reject { .. } => return Ok((decision, None)),
        };

        let title = derive_title(&req.prompt, &req.task_id);
        let record = SubtaskRecord {
            task_id: req.task_id.clone(),
            attempt_id: req.attempt_id.clone(),
            root_thread: req.parent_thread.clone(),
            child_thread: req.child_thread.clone(),
            source_machine: req.source_machine.clone(),
            target_machine: req.target_machine.clone(),
            runtime: req.runtime,
            mode: req.mode,
            model: req.model.clone(),
            effort: req.effort.clone(),
            state,
            peers: req.peers.into_iter().collect(),
            depends_on: req.depends_on,
            created_at: req.created_at,
            updated_at: now,
            phase: TaskPhase::Planning,
            now: None,
            artifacts: Vec::new(),
            open_questions: Vec::new(),
            peer_history: Vec::new(),
            result_summary: None,
            reason: None,
        };

        self.tasks
            .lock()
            .unwrap()
            .insert(record.task_id.clone(), record.clone());
        if let Some(exp) = req.not_after_ms {
            self.task_not_after
                .lock()
                .unwrap()
                .insert(record.task_id.clone(), exp);
        }
        self.task_meta.lock().unwrap().insert(
            record.task_id.clone(),
            TaskMeta {
                project: req.project,
                title,
                prompt: req.prompt.clone(),
                run: None,
                child_run: None,
                json_result: None,
                limit: None,
                stopping: false,
            },
        );
        self.persist_new_task(&record.task_id)?;

        // If auto-accepted on this machine and queue is attached, enqueue initial prompt immediately!
        if state == TaskState::Accepted && req.target_machine == self.local_identity.device {
            if let Some(ref queue) = self.queue {
                let mut payload = json!({
                    "type": "task_prompt",
                    "taskId": record.task_id,
                    "attemptId": record.attempt_id,
                    "runtime": record.runtime,
                    "text": req.prompt,
                });
                if let Some(ref model) = record.model {
                    payload["model"] = json!(model);
                }
                if let Some(ref effort) = record.effort {
                    payload["effort"] = json!(effort);
                }
                let _ = queue.enqueue(&record.child_thread, &payload, QueueVia::Agent)?;
            }
        }

        Ok((decision, Some(record)))
    }

    /// Declines a pending or unstarted task, clears any local queue entries, and permanently
    /// transitions it to `TaskState::Declined` so replays cannot start it.
    pub fn decline_task(
        &self,
        task_id: &str,
        reason: Option<&str>,
    ) -> Result<TaskRecord, OrchestrationError> {
        let ts = Utc::now().timestamp_millis();
        let (record, should_clear_queue) = {
            let mut map = self.tasks.lock().unwrap();
            let rec = map
                .get_mut(task_id)
                .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;
            if rec.state.is_terminal() {
                return Err(OrchestrationError::IllegalTransition {
                    from: rec.state,
                    to: TaskState::Declined,
                });
            }
            rec.state = TaskState::Declined;
            rec.phase = TaskPhase::Failed;
            rec.open_questions.clear();
            rec.now = match reason.and_then(normalize_now) {
                Some(r) => normalize_now(&format!("Declined: {r}")),
                None => Some("Declined".to_owned()),
            };
            rec.updated_at = ts;
            self.prior_phases.lock().unwrap().remove(task_id);
            let is_local = rec.target_machine == self.local_identity.device;
            (rec.clone(), is_local)
        };
        self.save_task(task_id);
        if should_clear_queue {
            if let Some(ref queue) = self.queue {
                let _ = queue.clear(&record.child_thread)?;
            }
        }
        Ok(record)
    }

    /// Approves a `PendingPolicy` task after explicit user authorization, re-verifying expiry
    /// and cap before transitioning to `Accepted` and enqueueing onto `child_thread` once.
    pub fn approve_pending_task(&self, task_id: &str) -> Result<TaskRecord, OrchestrationError> {
        let ts = Utc::now().timestamp_millis();
        if self
            .task_not_after
            .lock()
            .unwrap()
            .get(task_id)
            .is_some_and(|&exp| ts > exp)
        {
            return Err(OrchestrationError::PolicyRejected("expired".into()));
        }
        let cap = self.policy.lock().unwrap().task_approval_cap;
        let (record, prompt) = {
            let mut map = self.tasks.lock().unwrap();
            let rec = map
                .get_mut(task_id)
                .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;
            if rec.state != TaskState::PendingPolicy {
                return Err(OrchestrationError::IllegalTransition {
                    from: rec.state,
                    to: TaskState::Accepted,
                });
            }
            if !rec.mode.within_cap(cap) {
                return Err(OrchestrationError::PolicyRejected("policy_rejected".into()));
            }
            rec.state = TaskState::Accepted;
            rec.phase = TaskPhase::Planning;
            rec.updated_at = ts;
            let saved_prompt = self
                .task_meta
                .lock()
                .unwrap()
                .get(task_id)
                .map(|m| m.prompt.clone());
            (rec.clone(), saved_prompt)
        };
        self.save_task(task_id);
        if record.target_machine == self.local_identity.device {
            if let Some(ref queue) = self.queue {
                let mut payload = json!({
                    "type": "task_prompt",
                    "taskId": record.task_id,
                    "attemptId": record.attempt_id,
                    "runtime": record.runtime,
                    "text": prompt.unwrap_or_default(),
                });
                if let Some(ref model) = record.model {
                    payload["model"] = json!(model);
                }
                if let Some(ref effort) = record.effort {
                    payload["effort"] = json!(effort);
                }
                let _ = queue.enqueue(&record.child_thread, &payload, QueueVia::Agent)?;
            }
        }
        Ok(record)
    }

    /// Seals an E2E encrypted and signed `task_spawn` `CommandEnvelope` addressed to a verified
    /// active same-account remote peer machine.
    pub fn seal_remote_spawn(
        &self,
        req: &TaskSpawnRequest,
        checkpoint: Checkpoint,
    ) -> Result<(String, CommandEnvelope), OrchestrationError> {
        let target_peer = {
            let ctx = self.policy.lock().unwrap();
            if req.source_account != ctx.local_account {
                return Err(OrchestrationError::PolicyRejected("wrong_account".into()));
            }
            ctx.known_machines
                .get(&req.target_machine)
                .filter(|m| m.active && m.account_id == ctx.local_account)
                .cloned()
                .ok_or_else(|| {
                    OrchestrationError::PolicyRejected(format!(
                        "remote target machine {} is not an active same-account peer",
                        req.target_machine
                    ))
                })?
        };

        let now = Utc::now().timestamp_millis();
        let seq = self.next_seq();
        let mut body = json!({
            "op": "task_spawn",
            "taskId": req.task_id,
            "attemptId": req.attempt_id,
            "parentThread": req.parent_thread,
            "childThread": req.child_thread,
            "targetMachine": req.target_machine,
            "project": req.project,
            "runtime": req.runtime.as_str(),
            "mode": crate::thread_ops::permission_mode_wire_str(req.mode),
            "prompt": req.prompt,
            "peers": req.peers,
            "dependsOn": req.depends_on,
            "ckpt": checkpoint,
        });
        if let Some(ref model) = req.model {
            body["model"] = json!(model);
        }
        if let Some(ref effort) = req.effort {
            body["effort"] = json!(effort);
        }
        if let Some(exp) = req.not_after_ms {
            body["notAfter"] = json!(exp);
        }
        let envelope = build_command(
            &self.local_identity,
            &target_peer.device_id,
            &target_peer.box_public,
            &format!("cmd_spawn_{now}_{seq}"),
            &body,
            None,
            None,
        )?;
        Ok((target_peer.device_id, envelope))
    }

    /// Registers an already-tracked sibling task (for example, a remote sibling announced by the
    /// parent orchestrator so cross-machine peer messaging can resolve its host machine).
    pub fn register_sibling(&self, mut record: SubtaskRecord) {
        record.now = record.now.as_deref().and_then(normalize_now);
        if record.peer_history.len() > MAX_PEER_HISTORY {
            let overflow = record.peer_history.len() - MAX_PEER_HISTORY;
            record.peer_history.drain(..overflow);
        }
        let open_qs = record.open_questions.clone();
        let mut tasks = self.tasks.lock().unwrap();
        let mut questions = self.questions.lock().unwrap();
        for q in open_qs {
            questions.insert(q.id.clone(), q);
        }
        let task_id = record.task_id.clone();
        tasks.insert(task_id.clone(), record);
        drop(questions);
        drop(tasks);
        self.save_task(&task_id);
    }

    pub fn transition_task(
        &self,
        task_id: &str,
        next: TaskState,
    ) -> Result<SubtaskRecord, OrchestrationError> {
        let mut map = self.tasks.lock().unwrap();
        let rec = map
            .get_mut(task_id)
            .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;
        if !can_transition(rec.state, next) {
            return Err(OrchestrationError::IllegalTransition {
                from: rec.state,
                to: next,
            });
        }
        if rec.state == TaskState::Paused {
            rec.reason = None;
            rec.now = None;
        }
        rec.state = next;
        match next {
            TaskState::Done => {
                rec.phase = TaskPhase::Done;
                self.prior_phases.lock().unwrap().remove(task_id);
            }
            TaskState::Failed | TaskState::Declined => {
                rec.phase = TaskPhase::Failed;
                self.prior_phases.lock().unwrap().remove(task_id);
            }
            TaskState::Cancelled => {
                rec.phase = TaskPhase::Cancelled;
                self.prior_phases.lock().unwrap().remove(task_id);
            }
            TaskState::WaitingInput => {
                if rec.phase.is_active() {
                    self.prior_phases
                        .lock()
                        .unwrap()
                        .insert(task_id.to_owned(), rec.phase);
                }
                rec.phase = TaskPhase::Blocked;
            }
            TaskState::Running if rec.phase == TaskPhase::Blocked && rec.open_questions.is_empty() => {
                let restored = self
                    .prior_phases
                    .lock()
                    .unwrap()
                    .remove(task_id)
                    .filter(|p| p.is_active())
                    .unwrap_or(TaskPhase::Building);
                rec.phase = restored;
            }
            _ => {}
        }
        rec.updated_at = Utc::now().timestamp_millis();
        let updated = rec.clone();
        drop(map);
        self.save_task(task_id);
        Ok(updated)
    }

    pub fn task_project(&self, task_id: &str) -> Option<String> {
        self.task_meta
            .lock()
            .unwrap()
            .get(task_id)
            .map(|m| m.project.clone())
    }

    pub fn list_tasks(&self) -> Vec<SubtaskRecord> {
        let mut tasks: Vec<SubtaskRecord> = self.tasks.lock().unwrap().values().cloned().collect();
        tasks.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.task_id.cmp(&b.task_id)));
        tasks
    }

    pub fn get_task(&self, task_id: &str) -> Option<SubtaskRecord> {
        self.tasks.lock().unwrap().get(task_id).cloned()
    }

    /// Reports live structured progress from a Helper: updates execution `phase`, clamps `now`
    /// to <= 200 characters, appends optional deduplicated `artifact`, and records optional
    /// `result_summary` while keeping `TaskState` aligned.
    pub fn report_progress(
        &self,
        task_id: &str,
        phase: TaskPhase,
        now: Option<&str>,
        artifact: Option<&str>,
        result_summary: Option<&str>,
    ) -> Result<TaskRecord, OrchestrationError> {
        let ts = Utc::now().timestamp_millis();
        let mut map = self.tasks.lock().unwrap();
        let rec = map
            .get_mut(task_id)
            .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;

        let next_state = phase_to_target_state(rec.state, phase)?;
        let prev_phase = rec.phase;
        rec.state = next_state;
        rec.phase = phase;

        {
            let mut prior = self.prior_phases.lock().unwrap();
            if phase == TaskPhase::Blocked {
                if prev_phase.is_active() {
                    prior.insert(task_id.to_owned(), prev_phase);
                }
            } else {
                prior.remove(task_id);
            }
        }

        if let Some(now_text) = now {
            rec.now = normalize_now(now_text);
        }

        if let Some(art) = artifact.map(str::trim).filter(|s| !s.is_empty()) {
            if !rec.artifacts.iter().any(|existing| existing == art) {
                rec.artifacts.push(art.to_owned());
            }
        }

        if let Some(summary) = result_summary.map(str::trim).filter(|s| !s.is_empty()) {
            rec.result_summary = Some(summary.to_owned());
        }

        if phase.is_terminal() {
            rec.open_questions.clear();
        }

        rec.updated_at = ts;
        let updated = rec.clone();
        drop(map);
        self.save_task(task_id);
        Ok(updated)
    }

    /// Raises a blocking question on a Helper task: marks `phase = TaskPhase::Blocked`, updates
    /// `now` with the question summary, sets `state = TaskState::WaitingInput`, and indexes the
    /// question for top-level aggregation via `list_open_questions()`.
    pub fn raise_question(
        &self,
        task_id: &str,
        text: &str,
        options: Vec<String>,
        asked_by: &str,
    ) -> Result<(TaskRecord, BlockingQuestion), OrchestrationError> {
        let clean_text = text.trim();
        if clean_text.is_empty() {
            return Err(OrchestrationError::InvalidInput(
                "blocking question text cannot be empty".into(),
            ));
        }

        let clean_options: Vec<String> = options
            .into_iter()
            .map(|o| o.trim().to_owned())
            .filter(|o| !o.is_empty())
            .collect();
        let asker = if asked_by.trim().is_empty() {
            task_id.to_owned()
        } else {
            asked_by.trim().to_owned()
        };

        let ts = Utc::now().timestamp_millis();
        let seq = self.next_seq();
        let question = BlockingQuestion {
            id: format!("q_{ts}_{seq}"),
            task_id: task_id.to_owned(),
            text: clean_text.to_owned(),
            options: clean_options,
            asked_by: asker,
            asked_at: ts,
            answer: None,
            answered_by: None,
            answered_at: None,
        };

        let mut map = self.tasks.lock().unwrap();
        let rec = map
            .get_mut(task_id)
            .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;

        let next_state = phase_to_target_state(rec.state, TaskPhase::Blocked)?;

        if rec.phase.is_active() {
            self.prior_phases
                .lock()
                .unwrap()
                .insert(task_id.to_owned(), rec.phase);
        }

        rec.state = next_state;
        rec.phase = TaskPhase::Blocked;
        rec.now = normalize_now(&format!("Blocked: {clean_text}"));
        rec.open_questions.push(question.clone());
        rec.updated_at = ts;

        self.questions
            .lock()
            .unwrap()
            .insert(question.id.clone(), question.clone());

        let updated = rec.clone();
        drop(map);
        self.save_task(task_id);
        Ok((updated, question))
    }

    /// Resolves a Helper's blocking question by Lead or human: marks the question answered,
    /// restores the prior active phase (or `TaskPhase::Building` when no open questions remain),
    /// and automatically enqueues a structured wakeup message onto the Helper's `child_thread`
    /// when a `QueueEngine` is attached.
    pub fn answer_question(
        &self,
        task_id: &str,
        question_id: &str,
        answer: &str,
        answered_by: &str,
    ) -> Result<(TaskRecord, BlockingQuestion), OrchestrationError> {
        let clean_answer = answer.trim();
        if clean_answer.is_empty() {
            return Err(OrchestrationError::InvalidInput(
                "answer text cannot be empty".into(),
            ));
        }
        let responder = if answered_by.trim().is_empty() {
            "lead".to_owned()
        } else {
            answered_by.trim().to_owned()
        };

        let ts = Utc::now().timestamp_millis();
        let (updated_rec, answered_q) = {
            let mut map = self.tasks.lock().unwrap();
            let rec = map
                .get_mut(task_id)
                .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;

            if rec.state.is_terminal() {
                return Err(OrchestrationError::IllegalTransition {
                    from: rec.state,
                    to: TaskState::Running,
                });
            }

            let mut prior = self.prior_phases.lock().unwrap();
            let mut questions = self.questions.lock().unwrap();

            let q = questions
                .get_mut(question_id)
                .filter(|q| q.task_id == task_id)
                .ok_or_else(|| OrchestrationError::QuestionNotFound {
                    task_id: task_id.to_owned(),
                    question_id: question_id.to_owned(),
                })?;

            if q.answer.is_some() {
                return Err(OrchestrationError::QuestionAlreadyAnswered(
                    question_id.to_owned(),
                ));
            }

            q.answer = Some(clean_answer.to_owned());
            q.answered_by = Some(responder.clone());
            q.answered_at = Some(ts);
            let answered_q = q.clone();

            rec.open_questions.retain(|open| open.id != question_id);

            if let Some(next_open) = rec.open_questions.iter().find(|open| open.is_open()) {
                rec.phase = TaskPhase::Blocked;
                rec.state = TaskState::WaitingInput;
                rec.now = normalize_now(&format!("Blocked: {}", next_open.text));
            } else {
                let restored = prior
                    .remove(task_id)
                    .filter(|p| p.is_active())
                    .unwrap_or(TaskPhase::Building);
                rec.phase = restored;
                if matches!(
                    rec.state,
                    TaskState::WaitingInput
                        | TaskState::WaitingApproval
                        | TaskState::Accepted
                        | TaskState::Stalled
                        | TaskState::Paused
                ) {
                    rec.state = TaskState::Running;
                }
                rec.now = normalize_now(&format!("Resumed after answer from {responder}"));
            }
            rec.updated_at = ts;

            (rec.clone(), answered_q)
        };

        self.save_task(task_id);
        // Enqueue wakeup outside all locks so queue I/O never stalls orchestrator state.
        if let Some(ref queue) = self.queue {
            let wakeup_text = format!(
                "[blocking question answered ({})]\nQuestion: {}\nAnswer (by {}): {}\nResume work and report updated progress.",
                answered_q.id,
                answered_q.text,
                responder,
                clean_answer,
            );
            let _ = queue.enqueue(
                &updated_rec.child_thread,
                &json!({
                    "type": "question_answer",
                    "taskId": updated_rec.task_id,
                    "questionId": answered_q.id,
                    "question": answered_q.text,
                    "answer": answered_q.answer,
                    "answeredBy": answered_q.answered_by,
                    "answeredAt": answered_q.answered_at,
                    "phase": updated_rec.phase,
                    "text": wakeup_text,
                }),
                QueueVia::Agent,
            )?;
        }

        Ok((updated_rec, answered_q))
    }

    /// Marks a remote child's blocking question answered after the answer has already been
    /// delivered over the authorized peer `task_send` path (without enqueueing to a non-existent
    /// local child thread queue). Enforces single-answer idempotence identically to `answer_question`.
    pub fn resolve_remote_question(
        &self,
        task_id: &str,
        question_id: &str,
        answer: &str,
        answered_by: &str,
    ) -> Result<(TaskRecord, BlockingQuestion), OrchestrationError> {
        let clean_answer = answer.trim();
        if clean_answer.is_empty() {
            return Err(OrchestrationError::InvalidInput(
                "answer text cannot be empty".into(),
            ));
        }
        let responder = if answered_by.trim().is_empty() {
            "lead".to_owned()
        } else {
            answered_by.trim().to_owned()
        };

        let ts = Utc::now().timestamp_millis();
        let mut map = self.tasks.lock().unwrap();
        let rec = map
            .get_mut(task_id)
            .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;
        if rec.state.is_terminal() {
            return Err(OrchestrationError::IllegalTransition {
                from: rec.state,
                to: TaskState::Running,
            });
        }
        let mut prior = self.prior_phases.lock().unwrap();
        let mut questions = self.questions.lock().unwrap();
        let q = questions
            .get_mut(question_id)
            .filter(|q| q.task_id == task_id)
            .ok_or_else(|| OrchestrationError::QuestionNotFound {
                task_id: task_id.to_owned(),
                question_id: question_id.to_owned(),
            })?;
        if q.answer.is_some() {
            return Err(OrchestrationError::QuestionAlreadyAnswered(
                question_id.to_owned(),
            ));
        }
        q.answer = Some(clean_answer.to_owned());
        q.answered_by = Some(responder.clone());
        q.answered_at = Some(ts);
        let answered_q = q.clone();

        rec.open_questions.retain(|open| open.id != question_id);
        if let Some(next_open) = rec.open_questions.iter().find(|open| open.is_open()) {
            rec.phase = TaskPhase::Blocked;
            rec.state = TaskState::WaitingInput;
            rec.now = normalize_now(&format!("Blocked: {}", next_open.text));
        } else {
            let restored = prior
                .remove(task_id)
                .filter(|p| p.is_active())
                .unwrap_or(TaskPhase::Building);
            rec.phase = restored;
            if matches!(
                rec.state,
                TaskState::WaitingInput
                    | TaskState::WaitingApproval
                    | TaskState::Accepted
                    | TaskState::Stalled
                    | TaskState::Paused
            ) {
                rec.state = TaskState::Running;
            }
            rec.now = normalize_now(&format!("Resumed after answer from {responder}"));
        }
        rec.updated_at = ts;
        let updated = rec.clone();
        drop(questions);
        drop(prior);
        drop(map);
        self.save_task(task_id);
        Ok((updated, answered_q))
    }

    /// Aggregates all currently unanswered blocking questions across active tasks,
    /// optionally scoped to a single parent orchestration thread.
    pub fn list_open_questions(&self, parent_thread: Option<&str>) -> Vec<BlockingQuestion> {
        let tasks = self.tasks.lock().unwrap();
        let mut open: Vec<BlockingQuestion> = tasks
            .values()
            .filter(|t| !t.state.is_terminal())
            .filter(|t| parent_thread.is_none_or(|parent| t.root_thread == parent))
            .flat_map(|t| t.open_questions.iter().filter(|q| q.is_open()).cloned())
            .collect();
        open.sort_by(|a, b| a.asked_at.cmp(&b.asked_at).then_with(|| a.id.cmp(&b.id)));
        open
    }

    /// Looks up any blocking question (open or answered) by ID.
    pub fn get_question(&self, question_id: &str) -> Option<BlockingQuestion> {
        self.questions.lock().unwrap().get(question_id).cloned()
    }

    /// Returns the full chronological Q&A audit history (open and answered) for a single task.
    pub fn list_task_questions(&self, task_id: &str) -> Vec<BlockingQuestion> {
        let mut list: Vec<BlockingQuestion> = self
            .questions
            .lock()
            .unwrap()
            .values()
            .filter(|q| q.task_id == task_id)
            .cloned()
            .collect();
        list.sort_by(|a, b| a.asked_at.cmp(&b.asked_at).then_with(|| a.id.cmp(&b.id)));
        list
    }

    /// Cancels a live/pending task, clears its open blocking questions, sets phase/state to
    /// `Cancelled`, and clears any locally queued pending turns on its `child_thread`.
    pub fn cancel_task(
        &self,
        task_id: &str,
        reason: Option<&str>,
    ) -> Result<TaskRecord, OrchestrationError> {
        let ts = Utc::now().timestamp_millis();
        let (record, should_clear_queue) = {
            let mut map = self.tasks.lock().unwrap();
            let rec = map
                .get_mut(task_id)
                .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;
            if rec.state.is_terminal() {
                return Err(OrchestrationError::IllegalTransition {
                    from: rec.state,
                    to: TaskState::Cancelled,
                });
            }

            rec.state = TaskState::Cancelled;
            rec.phase = TaskPhase::Cancelled;
            rec.open_questions.clear();
            rec.now = match reason.and_then(normalize_now) {
                Some(r) => normalize_now(&format!("Cancelled: {r}")),
                None => Some("Cancelled".to_owned()),
            };
            rec.updated_at = ts;
            self.prior_phases.lock().unwrap().remove(task_id);

            let is_local = rec.target_machine == self.local_identity.device;
            (rec.clone(), is_local)
        };

        self.save_task(task_id);
        if should_clear_queue {
            if let Some(ref queue) = self.queue {
                let _ = queue.clear(&record.child_thread)?;
            }
        }

        Ok(record)
    }

    /// Reopens an ended (`Done`, `Failed`, `Cancelled`, `Declined`, or `NotStarted`) task back
    /// into active execution (`Running` / `Planning`), optionally enqueueing a fresh follow-up
    /// prompt onto `child_thread` when a `QueueEngine` is attached.
    pub fn reopen_task(
        &self,
        task_id: &str,
        prompt: Option<&str>,
    ) -> Result<TaskRecord, OrchestrationError> {
        let ts = Utc::now().timestamp_millis();
        let clean_prompt = prompt.map(str::trim).filter(|s| !s.is_empty());

        let record = {
            let mut map = self.tasks.lock().unwrap();
            let rec = map
                .get_mut(task_id)
                .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;

            if !rec.state.is_terminal() && rec.state != TaskState::NotStarted {
                return Err(OrchestrationError::IllegalTransition {
                    from: rec.state,
                    to: TaskState::Running,
                });
            }

            rec.state = TaskState::Running;
            rec.phase = TaskPhase::Planning;
            rec.result_summary = None;
            rec.open_questions.clear();
            rec.now = match clean_prompt.and_then(normalize_now) {
                Some(p) => normalize_now(&format!("Reopened: {p}")),
                None => Some("Reopened".to_owned()),
            };
            rec.updated_at = ts;
            self.prior_phases.lock().unwrap().remove(task_id);
            rec.clone()
        };

        self.save_task(task_id);
        if let (Some(queue), Some(text)) = (&self.queue, clean_prompt) {
            let _ = queue.enqueue(
                &record.child_thread,
                &json!({
                    "type": "task_reopen",
                    "taskId": record.task_id,
                    "attemptId": record.attempt_id,
                    "text": text,
                }),
                QueueVia::Agent,
            )?;
        }

        Ok(record)
    }

    /// Starts a new attempt for an ended, paused, or stalled task, optionally reassigning it to
    /// another `target_machine` and/or adjusting its `PermissionMode` within `task_approval_cap`.
    pub fn retry_task(
        &self,
        task_id: &str,
        new_attempt_id: &str,
        target_machine: Option<String>,
        mode: Option<PermissionMode>,
    ) -> Result<TaskRecord, OrchestrationError> {
        let clean_attempt = new_attempt_id.trim();
        if !is_task_attempt_pair(task_id, clean_attempt) {
            return Err(OrchestrationError::InvalidInput(format!(
                "attempt_id '{clean_attempt}' must belong to task '{task_id}' (expected '{task_id}.<suffix>')"
            )));
        }

        let (cap, auto_accept, local_account, known_machines) = {
            let ctx = self.policy.lock().unwrap();
            (
                ctx.task_approval_cap,
                ctx.trusted_auto_accept,
                ctx.local_account.clone(),
                ctx.known_machines.clone(),
            )
        };

        let ts = Utc::now().timestamp_millis();
        let (record, retry_prompt) = {
            let mut map = self.tasks.lock().unwrap();
            let rec = map
                .get_mut(task_id)
                .ok_or_else(|| OrchestrationError::TaskNotFound(task_id.to_owned()))?;

            if rec.attempt_id == clean_attempt {
                return Err(OrchestrationError::InvalidInput(format!(
                    "new_attempt_id '{clean_attempt}' must differ from current attempt"
                )));
            }

            let retryable = rec.state.is_terminal()
                || matches!(
                    rec.state,
                    TaskState::NotStarted
                        | TaskState::NotDelivered
                        | TaskState::Paused
                        | TaskState::Stalled
                );
            if !retryable {
                return Err(OrchestrationError::IllegalTransition {
                    from: rec.state,
                    to: TaskState::Accepted,
                });
            }

            let was_declined = rec.state == TaskState::Declined;
            let next_mode = mode.unwrap_or(rec.mode);
            if !next_mode.within_cap(cap) {
                return Err(OrchestrationError::PolicyRejected(format!(
                    "requested mode {next_mode:?} exceeds task_approval_cap {cap:?}"
                )));
            }
            if self.disabled_runtimes.lock().unwrap().contains(&rec.runtime) {
                return Err(OrchestrationError::PolicyRejected(
                    "runtime_unavailable".into(),
                ));
            }

            let target_changed = target_machine
                .as_deref()
                .map(str::trim)
                .is_some_and(|t| t != rec.target_machine);
            let next_target = match target_machine {
                Some(t) => {
                    let trimmed = t.trim();
                    if trimmed.is_empty() {
                        return Err(OrchestrationError::InvalidInput(
                            "target_machine cannot be empty".into(),
                        ));
                    }
                    // If the target machine is registered in the directory, enforce active same-account trust.
                    if let Some(peer) = known_machines.get(trimmed) {
                        if !peer.active || peer.account_id != local_account {
                            return Err(OrchestrationError::PolicyRejected(format!(
                                "target machine {trimmed} is not an active same-account peer"
                            )));
                        }
                    }
                    trimmed.to_owned()
                }
                None => rec.target_machine.clone(),
            };

            let remote_trusted = if next_target == self.local_identity.device {
                auto_accept
            } else {
                let explicit_rp = self.remote_targets.lock().unwrap().get(&next_target).cloned();
                let peer_dec = self.peer_decisions.lock().unwrap().get(&next_target).cloned();
                let active_same_account = known_machines
                    .get(&next_target)
                    .is_some_and(|m| m.active && m.account_id == local_account);
                if !active_same_account {
                    false
                } else if peer_dec.as_deref() == Some("reject") {
                    return Err(OrchestrationError::PolicyRejected("policy_rejected".into()));
                } else if let Some(rp) = explicit_rp {
                    if rp.explicit_reject {
                        return Err(OrchestrationError::PolicyRejected("policy_rejected".into()));
                    }
                    rp.trusted_auto_accept && next_mode.within_cap(rp.cap)
                } else if let Some(dec) = peer_dec {
                    dec == "accept"
                } else {
                    auto_accept
                }
            };
            // Revoked/declined tasks and newly reassigned untrusted targets NEVER inherit auto-accept.
            let can_auto_accept = !was_declined && (!target_changed || remote_trusted) && auto_accept;

            rec.attempt_id = clean_attempt.to_owned();
            rec.target_machine = next_target;
            rec.mode = next_mode;
            rec.state = if can_auto_accept {
                TaskState::Accepted
            } else {
                TaskState::PendingPolicy
            };
            rec.phase = TaskPhase::Planning;
            rec.now = normalize_now(&format!("Retrying attempt {clean_attempt}"));
            rec.open_questions.clear();
            rec.result_summary = None;
            rec.updated_at = ts;

            self.prior_phases.lock().unwrap().remove(task_id);
            let saved_prompt = self
                .task_meta
                .lock()
                .unwrap()
                .get(task_id)
                .map(|m| m.prompt.clone());

            (rec.clone(), saved_prompt)
        };

        self.save_task(task_id);
        if record.state == TaskState::Accepted
            && record.target_machine == self.local_identity.device
        {
            if let Some(ref queue) = self.queue {
                let text = retry_prompt.unwrap_or_else(|| {
                    format!("Retry task {} (attempt {})", record.task_id, record.attempt_id)
                });
                let _ = queue.enqueue(
                    &record.child_thread,
                    &json!({
                        "type": "task_retry",
                        "taskId": record.task_id,
                        "attemptId": record.attempt_id,
                        "runtime": record.runtime,
                        "text": text,
                    }),
                    QueueVia::Agent,
                )?;
            }
        }

        Ok(record)
    }

    /// Records an inbound sibling `PeerMessage` into bounded `peer_history` (last 64 messages)
    /// for the addressed task (and the sender task if also tracked locally).
    pub fn record_inbound_peer_message(&self, msg: PeerMessage) {
        let (to_task, from_task) = (msg.to_task.clone(), msg.from_task.clone());
        let mut map = self.tasks.lock().unwrap();
        if let Some(to_rec) = map.get_mut(&msg.to_task) {
            append_bounded_peer_message(&mut to_rec.peer_history, msg.clone());
            to_rec.updated_at = to_rec.updated_at.max(msg.sent_at);
        }
        if msg.from_task != msg.to_task {
            if let Some(from_rec) = map.get_mut(&msg.from_task) {
                append_bounded_peer_message(&mut from_rec.peer_history, msg);
            }
        }
        drop(map);
        self.save_task(&to_task);
        if from_task != to_task {
            self.save_task(&from_task);
        }
    }

    /// Changes one message in the recipient's history.
    pub(crate) fn update_peer_message(&self, to_task: &str, id: &str, change: impl FnOnce(&mut PeerMessage)) {
        if let Some(message) = self
            .tasks
            .lock()
            .unwrap()
            .get_mut(to_task)
            .and_then(|rec| rec.peer_history.iter_mut().find(|m| m.message_id == id))
        {
            change(message);
        }
        self.save_task(to_task);
    }

    /// Lists the bounded recent sibling peer messages (up to 64) recorded for `task_id`.
    pub fn list_peer_messages(&self, task_id: &str) -> Vec<PeerMessage> {
        self.tasks
            .lock()
            .unwrap()
            .get(task_id)
            .map(|rec| rec.peer_history.clone())
            .unwrap_or_default()
    }

    /// Fetches the current shared orchestration plan for `parent_thread`, if one has been stored.
    pub fn get_plan(&self, parent_thread: &str) -> Option<SharedPlan> {
        self.plans.lock().unwrap().get(parent_thread).cloned()
    }

    /// Creates or updates the shared orchestration plan for `parent_thread` using optimistic
    /// revision concurrency (`expected_revision`).
    ///
    /// - When `expected_revision` is `Some(rev)`, the update succeeds only if the current revision
    ///   equals `rev` (`0` when no plan exists yet), otherwise returns `PlanRevisionConflict`.
    /// - When `expected_revision` is `None`, the plan is unconditionally upserted and its revision
    ///   is incremented by 1.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_plan(
        &self,
        parent_thread: &str,
        title: &str,
        summary: &str,
        markdown: &str,
        steps: Vec<PlanStep>,
        updated_by: &str,
        expected_revision: Option<u64>,
    ) -> Result<SharedPlan, OrchestrationError> {
        let parent = parent_thread.trim();
        if parent.is_empty() {
            return Err(OrchestrationError::InvalidInput(
                "parent_thread cannot be empty".into(),
            ));
        }
        let clean_title = title.trim();
        if clean_title.is_empty() {
            return Err(OrchestrationError::InvalidInput(
                "plan title cannot be empty".into(),
            ));
        }
        let author = if updated_by.trim().is_empty() {
            "lead".to_owned()
        } else {
            updated_by.trim().to_owned()
        };

        let normalized_steps: Vec<PlanStep> = steps
            .into_iter()
            .map(|mut step| {
                if step.status.trim().is_empty() {
                    step.status = step.phase.as_str().to_owned();
                }
                step
            })
            .collect();

        let ts = Utc::now().timestamp_millis();
        let mut plans = self.plans.lock().unwrap();
        let current_rev = plans.get(parent).map(|p| p.revision).unwrap_or(0);
        if let Some(expected) = expected_revision {
            if expected != current_rev {
                return Err(OrchestrationError::PlanRevisionConflict {
                    expected,
                    actual: current_rev,
                });
            }
        }

        let plan = SharedPlan {
            parent_thread: parent.to_owned(),
            revision: current_rev + 1,
            title: clean_title.to_owned(),
            summary: summary.trim().to_owned(),
            markdown: markdown.to_owned(),
            steps: normalized_steps,
            updated_at: ts,
            updated_by: author,
        };
        if let Some(ref store) = self.store {
            store.put(PLAN, parent, &plan)?;
        }
        plans.insert(parent.to_owned(), plan.clone());
        Ok(plan)
    }

    /// Lists all shared orchestration plans tracked by this daemon, sorted by `parent_thread`.
    pub fn list_plans(&self) -> Vec<SharedPlan> {
        let mut plans: Vec<SharedPlan> = self.plans.lock().unwrap().values().cloned().collect();
        plans.sort_by(|a, b| a.parent_thread.cmp(&b.parent_thread));
        plans
    }

    pub(crate) fn task_title(&self, task_id: &str) -> String {
        let meta = self.task_meta.lock().unwrap();
        meta.get(task_id).map(|m| m.title.clone()).filter(|title| !title.is_empty()).unwrap_or_else(|| task_id.to_owned())
    }

    /// Builds clean `kind: "task"` card data JSON enriched with spawn metadata (`project`, `title`)
    /// when tracked by this `Orchestrator`.
    pub fn to_task_card_json(&self, task: &TaskRecord) -> Value {
        let meta = self.task_meta(&task.task_id);
        let mut card = build_task_card_json_inner(task, meta.as_ref());
        if let Some(limit) = meta.as_ref().and_then(|m| m.limit.as_ref()).filter(|_| task.state == TaskState::Paused) {
            card["limit"] = limit.clone();
        }
        if let Some(result) = meta.and_then(|m| m.json_result).filter(|_| task.state == TaskState::Done) {
            if let Some(data) = card.as_object_mut() {
                data.remove("result");
            }
            result.insert_into(&mut card);
        }
        if task.state.is_unsent() {
            let waiting = self.waiting(&task.task_id).unwrap_or_default();
            if !waiting.blocked_by.is_empty() {
                card["blockedBy"] = json!(waiting.blocked_by);
            }
            if waiting.queue_full {
                card["reason"] = json!("queue_full");
            }
            if waiting.held {
                card["held"] = json!(true);
            }
            if waiting.sends_base {
                card["reason"] = json!("sending_commits");
            }
            if task.state == TaskState::Queued {
                // The child thread does not exist before the task is sent.
                if let Some(data) = card.as_object_mut() {
                    data.remove("childThread");
                }
                let (position, limit) = waiting.queue.unwrap_or((1, 1));
                card["queue"] = json!({ "reason": "fan_out", "position": position, "limit": limit });
            }
        }
        card
    }

    /// Routes a peer message between two sibling subtasks — seamlessly supporting BOTH same-machine
    /// siblings (direct enqueue into `QueueEngine`) AND cross-machine siblings (E2E sealed & signed
    /// `CommandEnvelope` to the sibling's host machine!).
    pub fn send_peer_message(
        &self,
        from_task_id: &str,
        to_task_id: &str,
        text: &str,
        checkpoint: Checkpoint,
    ) -> Result<PeerDispatch, OrchestrationError> {
        let (from_rec, to_rec) = {
            let map = self.tasks.lock().unwrap();
            let from = map
                .get(from_task_id)
                .cloned()
                .ok_or_else(|| OrchestrationError::TaskNotFound(from_task_id.to_owned()))?;
            let to = map
                .get(to_task_id)
                .cloned()
                .ok_or_else(|| OrchestrationError::TaskNotFound(to_task_id.to_owned()))?;
            (from, to)
        };

        if from_rec.root_thread != to_rec.root_thread {
            return Err(OrchestrationError::PeerDenied(
                "tasks do not share the same parent root thread".into(),
            ));
        }

        // Siblings are authorized when explicitly listed in peers OR when both belong to the same
        // parent cohort without an explicit restrictive allowlist.
        let allowed = from_rec.peers.is_empty()
            || from_rec.peers.contains(to_task_id)
            || to_rec.peers.contains(from_task_id);
        if !allowed {
            return Err(OrchestrationError::PeerDenied(format!(
                "{from_task_id} is not authorized to message peer {to_task_id}"
            )));
        }

        if to_rec.state.is_terminal() {
            return Err(OrchestrationError::PeerDenied(format!(
                "target peer {to_task_id} is already in terminal state {:?}",
                to_rec.state
            )));
        }

        let now = Utc::now().timestamp_millis();
        let seq = self.next_seq();
        let peer_msg = PeerMessage {
            message_id: format!("pmsg_{now}_{seq}"),
            root_thread: from_rec.root_thread.clone(),
            from_task: from_rec.task_id.clone(),
            from_thread: from_rec.child_thread.clone(),
            from_machine: from_rec.target_machine.clone(),
            to_task: to_rec.task_id.clone(),
            to_thread: to_rec.child_thread.clone(),
            to_machine: to_rec.target_machine.clone(),
            text: text.to_owned(),
            sent_at: now,
            from_attempt: Some(from_rec.attempt_id.clone()),
            to_attempt: Some(to_rec.attempt_id.clone()),
            ..Default::default()
        };

        // Case 1: Local sibling on this machine -> always-sendable direct queue!
        if to_rec.target_machine == self.local_identity.device {
            let queue = self.queue.as_ref().ok_or_else(|| {
                OrchestrationError::PeerDenied("local queue engine not attached".into())
            })?;
            let ack = queue.enqueue(
                &to_rec.child_thread,
                &json!({
                    "type": "peer_message",
                    "message": peer_msg,
                }),
                QueueVia::Agent,
            )?;
            self.record_inbound_peer_message(peer_msg);
            return Ok(PeerDispatch::LocalQueued(ack));
        }

        // Case 2: Cross-machine sibling -> seal & sign wire-compatible CommandEnvelope!
        let target_peer = {
            let ctx = self.policy.lock().unwrap();
            ctx.known_machines
                .get(&to_rec.target_machine)
                .filter(|m| m.active && m.account_id == ctx.local_account)
                .cloned()
                .ok_or_else(|| {
                    OrchestrationError::PeerDenied(format!(
                        "remote sibling machine {} is not an active same-account peer",
                        to_rec.target_machine
                    ))
                })?
        };

        let body = json!({
            "op": "peer_message",
            "message": peer_msg,
            "ckpt": checkpoint,
        });
        let envelope = build_command(
            &self.local_identity,
            &target_peer.device_id,
            &target_peer.box_public,
            &format!("cmd_peer_{now}_{seq}"),
            &body,
            None,
            None,
        )?;

        self.record_inbound_peer_message(peer_msg);

        Ok(PeerDispatch::RemoteEnvelope {
            target_machine: target_peer.device_id,
            envelope,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{create_device, open_command, DeviceRole};
    use crate::protocol::QueueItem;
    use crate::queue::{BoxFuture, DispatchOutcome, TurnDispatcher};
    use crate::store::QueueStore;
    use serde_json::Value;
    use tokio::sync::Mutex as AsyncMutex;

    struct NoopDispatcher;
    impl TurnDispatcher for NoopDispatcher {
        fn dispatch_turn<'a>(
            &'a self,
            _thread_id: &'a str,
            _item: &'a QueueItem,
        ) -> BoxFuture<'a, DispatchOutcome> {
            Box::pin(async { DispatchOutcome::Delivered })
        }
    }

    struct RecordingDispatcher {
        delivered: AsyncMutex<Vec<(String, Value)>>,
    }

    impl RecordingDispatcher {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                delivered: AsyncMutex::new(Vec::new()),
            })
        }
    }

    impl TurnDispatcher for RecordingDispatcher {
        fn dispatch_turn<'a>(
            &'a self,
            thread_id: &'a str,
            item: &'a QueueItem,
        ) -> BoxFuture<'a, DispatchOutcome> {
            Box::pin(async move {
                let payload: Value =
                    serde_json::from_str(&item.payload_json).unwrap_or(Value::Null);
                self.delivered
                    .lock()
                    .await
                    .push((thread_id.to_owned(), payload));
                DispatchOutcome::Delivered
            })
        }
    }

    fn make_spawn(
        task_id: &str,
        runtime: RuntimeId,
        source_account: &str,
        source_machine: &str,
        target_machine: &str,
        mode: PermissionMode,
    ) -> TaskSpawnRequest {
        TaskSpawnRequest {
            task_id: task_id.into(),
            attempt_id: format!("{task_id}.1"),
            parent_thread: "thr_root_1".into(),
            child_thread: format!("thr_{task_id}"),
            source_account: source_account.into(),
            source_machine: source_machine.into(),
            target_machine: target_machine.into(),
            project: "prj_bosun".into(),
            runtime,
            mode,
            model: None,
            effort: None,
            prompt: "Run analysis".into(),
            peers: vec![],
            depends_on: vec![],
            created_at: 1_734_000_000_000,
            not_after_ms: None,
        }
    }

    fn make_record(
        task_id: &str,
        root_thread: &str,
        child_thread: &str,
        source_machine: &str,
        target_machine: &str,
        runtime: RuntimeId,
        state: TaskState,
        peers: HashSet<String>,
        created_at: i64,
    ) -> SubtaskRecord {
        SubtaskRecord {
            task_id: task_id.into(),
            attempt_id: format!("{task_id}.1"),
            root_thread: root_thread.into(),
            child_thread: child_thread.into(),
            source_machine: source_machine.into(),
            target_machine: target_machine.into(),
            runtime,
            mode: PermissionMode::Auto,
            model: None,
            effort: None,
            state,
            peers,
            depends_on: Vec::new(),
            created_at,
            updated_at: created_at,
            phase: TaskPhase::Planning,
            now: None,
            artifacts: Vec::new(),
            open_questions: Vec::new(),
            peer_history: Vec::new(),
            result_summary: None,
            reason: None,
        }
    }

    #[tokio::test]
    async fn trusted_auto_accept_never_covers_a_runtime_with_a_profile_from_another_machine() {
        let mac_a = create_device(DeviceRole::Machine);
        let mac_b = create_device(DeviceRole::Machine);
        let account = "acc_3uxtsdietc2wdvs2p3s27sleh3";

        let mut known = HashMap::new();
        known.insert(
            mac_a.device.clone(),
            TrustedPeerMachine {
                device_id: mac_a.device.clone(),
                account_id: account.into(),
                active: true,
                box_public: mac_a.box_public,
                sign_public: mac_a.sign_public,
            },
        );

        let policy = SpawnPolicyContext {
            local_account: account.into(),
            local_machine: mac_b.device.clone(),
            trusted_auto_accept: true,
            task_approval_cap: PermissionMode::Auto,
            allow_child_spawn: true,
            known_machines: known,
        };

        let store = Arc::new(QueueStore::open_in_memory().unwrap());
        let queue = QueueEngine::new(store, Arc::new(NoopDispatcher));
        let orch = Orchestrator::new(mac_b.clone(), policy, Some(queue));

        // Runtimes without a profile auto-accept when trusted_auto_accept = true, or by a rule for the machine.
        for (idx, rt) in RuntimeId::ALL.iter().enumerate() {
            let req = make_spawn(
                &format!("tsk_{idx}"),
                *rt,
                account,
                &mac_a.device,
                &mac_b.device,
                PermissionMode::Auto,
            );
            let own = TaskSpawnRequest { source_machine: mac_b.device.clone(), ..req.clone() };
            assert_eq!(orch.evaluate_spawn(&own), SpawnPolicyDecision::AutoAccept);
            let (expected, state) = match rt {
                rt if rt.speaks_acp() => (SpawnPolicyDecision::AskApproval, TaskState::PendingPolicy),
                _ => (SpawnPolicyDecision::AutoAccept, TaskState::Accepted),
            };
            orch.set_peer_decision(&mac_a.device, "accept");
            assert_eq!(orch.evaluate_spawn(&req), expected);
            orch.clear_peer_decision(&mac_a.device);
            let (decision, rec) = orch.handle_spawn(req).unwrap();
            assert_eq!(decision, expected);
            let rec = rec.unwrap();
            assert_eq!(rec.state, state);
            assert_eq!(rec.phase, TaskPhase::Planning);
        }

        // Exceeding task_approval_cap is still rejected even when trusted_auto_accept = true!
        let over_cap = make_spawn(
            "tsk_over",
            RuntimeId::Agy,
            account,
            &mac_a.device,
            &mac_b.device,
            PermissionMode::FullAccess,
        );
        let (decision, rec) = orch.handle_spawn(over_cap).unwrap();
        assert!(matches!(decision, SpawnPolicyDecision::Reject { .. }));
        assert!(rec.is_none());

        // When trusted_auto_accept = false, explicit approval is preserved.
        orch.set_trusted_auto_accept(false);
        let req_ask = make_spawn(
            "tsk_ask",
            RuntimeId::Agy,
            account,
            &mac_a.device,
            &mac_b.device,
            PermissionMode::Auto,
        );
        let (decision, rec) = orch.handle_spawn(req_ask).unwrap();
        assert_eq!(decision, SpawnPolicyDecision::AskApproval);
        assert_eq!(rec.unwrap().state, TaskState::PendingPolicy);
    }

    #[tokio::test]
    async fn cross_machine_peer_messaging_seals_e2e_command_between_different_machines() {
        let mac_a = create_device(DeviceRole::Machine);
        let mac_b = create_device(DeviceRole::Machine);
        let account = "acc_3uxtsdietc2wdvs2p3s27sleh3";

        let mut known = HashMap::new();
        known.insert(
            mac_b.device.clone(),
            TrustedPeerMachine {
                device_id: mac_b.device.clone(),
                account_id: account.into(),
                active: true,
                box_public: mac_b.box_public,
                sign_public: mac_b.sign_public,
            },
        );

        let policy = SpawnPolicyContext {
            local_account: account.into(),
            local_machine: mac_a.device.clone(),
            trusted_auto_accept: true,
            task_approval_cap: PermissionMode::Auto,
            allow_child_spawn: true,
            known_machines: known,
        };
        let orch = Orchestrator::new(mac_a.clone(), policy, None);

        // Sibling 1 runs Claude on mac_a; Sibling 2 runs Antigravity on mac_b!
        orch.register_sibling(make_record(
            "tsk_claude",
            "thr_root",
            "thr_child_a",
            &mac_a.device,
            &mac_a.device,
            RuntimeId::Claude,
            TaskState::Running,
            HashSet::from(["tsk_agy".to_owned()]),
            1,
        ));
        orch.register_sibling(make_record(
            "tsk_agy",
            "thr_root",
            "thr_child_b",
            &mac_a.device,
            &mac_b.device,
            RuntimeId::Agy,
            TaskState::Running,
            HashSet::from(["tsk_claude".to_owned()]),
            2,
        ));

        let dispatch = orch
            .send_peer_message(
                "tsk_claude",
                "tsk_agy",
                "API schema ready on branch feat/rust",
                Checkpoint {
                    seq: 3,
                    hash: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
                },
            )
            .unwrap();

        let PeerDispatch::RemoteEnvelope {
            target_machine,
            envelope,
        } = dispatch
        else {
            panic!("expected RemoteEnvelope across machines");
        };
        assert_eq!(target_machine, mac_b.device);

        // Machine B decrypts & verifies the cross-machine peer message with Bosun E2E crypto!
        let opened: Value = open_command(&envelope, &mac_a.sign_public, &mac_b).unwrap();
        assert_eq!(opened["op"], "peer_message");
        assert_eq!(opened["message"]["fromTask"], "tsk_claude");
        assert_eq!(opened["message"]["toTask"], "tsk_agy");
        assert_eq!(opened["message"]["fromMachine"], mac_a.device);
        assert_eq!(opened["message"]["toMachine"], mac_b.device);
        assert_eq!(
            opened["message"]["text"],
            "API schema ready on branch feat/rust"
        );
    }

    #[tokio::test]
    async fn local_sibling_peer_messaging_enqueues_directly_and_cross_account_rejected() {
        let mac_a = create_device(DeviceRole::Machine);
        let account = "acc_3uxtsdietc2wdvs2p3s27sleh3";

        let policy = SpawnPolicyContext {
            local_account: account.into(),
            local_machine: mac_a.device.clone(),
            trusted_auto_accept: true,
            task_approval_cap: PermissionMode::Auto,
            allow_child_spawn: true,
            known_machines: HashMap::new(),
        };
        let store = Arc::new(QueueStore::open_in_memory().unwrap());
        let queue = QueueEngine::new(store, Arc::new(NoopDispatcher));
        let orch = Orchestrator::new(mac_a.clone(), policy, Some(queue));

        // Cross-account spawn MUST always be rejected even when trusted_auto_accept = true.
        let alien = make_spawn(
            "tsk_alien",
            RuntimeId::Claude,
            "acc_otheraccount00000000000000",
            &mac_a.device,
            &mac_a.device,
            PermissionMode::ReadOnly,
        );
        let (decision, rec) = orch.handle_spawn(alien).unwrap();
        assert_eq!(
            decision,
            SpawnPolicyDecision::Reject {
                reason: "wrong_account".into()
            }
        );
        assert!(rec.is_none());

        // Local sibling A (Codex) messages Local sibling B (Agy) -> LocalQueued!
        orch.register_sibling(make_record(
            "tsk_local_a",
            "thr_root",
            "thr_local_a",
            &mac_a.device,
            &mac_a.device,
            RuntimeId::Codex,
            TaskState::Running,
            HashSet::new(),
            1,
        ));
        orch.register_sibling(make_record(
            "tsk_local_b",
            "thr_root",
            "thr_local_b",
            &mac_a.device,
            &mac_a.device,
            RuntimeId::Agy,
            TaskState::Running,
            HashSet::new(),
            2,
        ));

        let dispatch = orch
            .send_peer_message(
                "tsk_local_a",
                "tsk_local_b",
                "tests green",
                Checkpoint {
                    seq: 1,
                    hash: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
                },
            )
            .unwrap();
        assert!(matches!(dispatch, PeerDispatch::LocalQueued(_)));
        assert_eq!(orch.list_peer_messages("tsk_local_a").len(), 1);
        assert_eq!(orch.list_peer_messages("tsk_local_b").len(), 1);
    }

    #[test]
    fn task_phase_display_from_str_serde_and_legacy_record_compat() {
        for phase in TaskPhase::ALL {
            let s = phase.to_string();
            let parsed: TaskPhase = s.parse().unwrap();
            assert_eq!(parsed, phase);
            let encoded = serde_json::to_string(&phase).unwrap();
            assert_eq!(encoded, format!("\"{s}\""));
            let decoded: TaskPhase = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded, phase);
        }
        assert_eq!("BUILDING".parse::<TaskPhase>().unwrap(), TaskPhase::Building);
        assert_eq!("canceled".parse::<TaskPhase>().unwrap(), TaskPhase::Cancelled);
        assert!("unknown_phase".parse::<TaskPhase>().is_err());

        // Legacy SubtaskRecord JSON without new fields deserializes cleanly via #[serde(default)].
        let legacy_json = json!({
            "taskId": "tsk_legacy",
            "attemptId": "tsk_legacy.1",
            "rootThread": "thr_root",
            "childThread": "thr_child",
            "sourceMachine": "dev_a",
            "targetMachine": "dev_b",
            "runtime": "codex",
            "mode": "auto",
            "state": "running",
            "peers": [],
            "createdAt": 100,
            "updatedAt": 100
        });
        let rec: TaskRecord = serde_json::from_value(legacy_json).unwrap();
        assert_eq!(rec.phase, TaskPhase::Planning);
        assert_eq!(rec.now, None);
        assert!(rec.artifacts.is_empty());
        assert!(rec.open_questions.is_empty());
        assert!(rec.peer_history.is_empty());
        assert_eq!(rec.result_summary, None);
    }

    #[tokio::test]
    async fn progress_reporting_clamps_now_dedups_artifacts_and_builds_task_card_json() {
        let mac = create_device(DeviceRole::Machine);
        let account = "acc_3uxtsdietc2wdvs2p3s27sleh3";
        let policy = SpawnPolicyContext {
            local_account: account.into(),
            local_machine: mac.device.clone(),
            trusted_auto_accept: true,
            task_approval_cap: PermissionMode::Auto,
            allow_child_spawn: true,
            known_machines: HashMap::new(),
        };
        let orch = Orchestrator::new(mac.clone(), policy, None);
        let req = make_spawn(
            "tsk_prog",
            RuntimeId::Claude,
            account,
            &mac.device,
            &mac.device,
            PermissionMode::Auto,
        );
        orch.handle_spawn(req).unwrap();

        // Multi-byte UTF-8 status longer than 200 chars must truncate cleanly to <= 200 chars.
        let long_status = format!("正在编译核心模块 {}", "测试".repeat(130));
        let rec = orch
            .report_progress(
                "tsk_prog",
                TaskPhase::Building,
                Some(&long_status),
                Some("crates/bosund/src/orchestration.rs"),
                None,
            )
            .unwrap();
        assert_eq!(rec.phase, TaskPhase::Building);
        assert_eq!(rec.state, TaskState::Running);
        let now_text = rec.now.as_deref().unwrap();
        assert_eq!(now_text.chars().count(), MAX_NOW_CHARS);
        assert!(now_text.ends_with('…'));
        assert_eq!(rec.artifacts, vec!["crates/bosund/src/orchestration.rs"]);

        // Duplicate artifact is ignored; new artifact is appended.
        let rec = orch
            .report_progress(
                "tsk_prog",
                TaskPhase::Testing,
                Some("Running cargo test --offline"),
                Some("crates/bosund/src/orchestration.rs"),
                None,
            )
            .unwrap();
        assert_eq!(rec.phase, TaskPhase::Testing);
        assert_eq!(rec.now.as_deref(), Some("Running cargo test --offline"));
        assert_eq!(rec.artifacts.len(), 1);

        // Complete with result summary & second artifact.
        let done = orch
            .report_progress(
                "tsk_prog",
                TaskPhase::Done,
                Some("All checks green"),
                Some("target/test-report.json"),
                Some("Implemented phase tracking and passed all unit tests."),
            )
            .unwrap();
        assert_eq!(done.phase, TaskPhase::Done);
        assert_eq!(done.state, TaskState::Done);
        assert_eq!(done.artifacts.len(), 2);
        assert_eq!(
            done.result_summary.as_deref(),
            Some("Implemented phase tracking and passed all unit tests.")
        );

        // Task card JSON aligns with client TaskBoard & OrchestrationMap fields.
        let card = orch.to_task_card_json(&done);
        assert_eq!(card["task"], "tsk_prog");
        assert_eq!(card["attempt"], "tsk_prog.1");
        assert_eq!(card["state"], "done");
        assert_eq!(card["phase"], "done");
        assert_eq!(card["now"], "All checks green");
        assert_eq!(card["summary"], "All checks green");
        assert_eq!(
            card["result"]["summary"],
            "Implemented phase tracking and passed all unit tests."
        );
        assert_eq!(card["target"]["machine"], mac.device);
        assert_eq!(card["target"]["runtime"], "claude");
        assert_eq!(card["target"]["project"], "prj_bosun");
        assert_eq!(card["title"], "Run analysis");
        assert_eq!(card["artifacts"].as_array().unwrap().len(), 2);

        // Free function works without an Orchestrator instance as well.
        let standalone_card = to_task_card_json(&done);
        assert_eq!(standalone_card["phase"], "done");
        assert_eq!(standalone_card["now"], "All checks green");

        // Reporting a non-matching active phase on a terminal task is rejected.
        let err = orch
            .report_progress("tsk_prog", TaskPhase::Building, Some("oops"), None, None)
            .unwrap_err();
        assert!(matches!(err, OrchestrationError::IllegalTransition { .. }));
    }

    #[tokio::test]
    async fn blocking_question_resolution_restores_phase_and_enqueues_queue_wakeup() {
        let mac = create_device(DeviceRole::Machine);
        let account = "acc_3uxtsdietc2wdvs2p3s27sleh3";
        let policy = SpawnPolicyContext {
            local_account: account.into(),
            local_machine: mac.device.clone(),
            trusted_auto_accept: true,
            task_approval_cap: PermissionMode::Auto,
            allow_child_spawn: true,
            known_machines: HashMap::new(),
        };

        let store = Arc::new(QueueStore::open_in_memory().unwrap());
        let dispatcher = RecordingDispatcher::new();
        let queue = QueueEngine::new(store, dispatcher.clone());
        let orch = Orchestrator::new(mac.clone(), policy, Some(queue.clone()));

        let mut req1 = make_spawn(
            "tsk_q1",
            RuntimeId::Agy,
            account,
            &mac.device,
            &mac.device,
            PermissionMode::Auto,
        );
        req1.parent_thread = "thr_parent_a".into();
        orch.handle_spawn(req1).unwrap();

        let mut req2 = make_spawn(
            "tsk_q2",
            RuntimeId::Codex,
            account,
            &mac.device,
            &mac.device,
            PermissionMode::Auto,
        );
        req2.parent_thread = "thr_parent_b".into();
        orch.handle_spawn(req2).unwrap();

        // Advance tsk_q1 to Testing so we can verify prior active phase restoration.
        orch.report_progress("tsk_q1", TaskPhase::Testing, Some("Running e2e suite"), None, None)
            .unwrap();

        let (blocked_rec, q1) = orch
            .raise_question(
                "tsk_q1",
                "Should migration backfill legacy rows or start clean?",
                vec!["Backfill legacy rows".into(), "Start clean".into()],
                "helper_agy",
            )
            .unwrap();
        assert_eq!(blocked_rec.phase, TaskPhase::Blocked);
        assert_eq!(blocked_rec.state, TaskState::WaitingInput);
        assert!(blocked_rec
            .now
            .as_deref()
            .unwrap()
            .contains("Should migration backfill legacy rows"));
        assert_eq!(blocked_rec.open_questions.len(), 1);
        assert!(q1.is_open());

        // Task card publishes pending.question while blocked.
        let blocked_card = orch.to_task_card_json(&blocked_rec);
        assert_eq!(
            blocked_card["pending"]["question"],
            "Should migration backfill legacy rows or start clean?"
        );
        assert_eq!(blocked_card["openQuestionCount"], 1);

        // Raise a second question on another parent thread to verify scoped filtering.
        let (_, q2) = orch
            .raise_question("tsk_q2", "Use TLS 1.3 only?", vec![], "helper_codex")
            .unwrap();

        assert_eq!(orch.list_open_questions(None).len(), 2);
        assert_eq!(orch.list_open_questions(Some("thr_parent_a")).len(), 1);
        assert_eq!(orch.list_open_questions(Some("thr_parent_a"))[0].id, q1.id);
        assert_eq!(orch.list_open_questions(Some("thr_parent_b"))[0].id, q2.id);

        // Answer q1 -> restores prior active phase (Testing) and automatically enqueues wakeup!
        let (resumed, answered) = orch
            .answer_question("tsk_q1", &q1.id, "Backfill legacy rows", "human_lead")
            .unwrap();
        assert_eq!(resumed.phase, TaskPhase::Testing);
        assert_eq!(resumed.state, TaskState::Running);
        assert!(resumed.open_questions.is_empty());
        assert_eq!(answered.answer.as_deref(), Some("Backfill legacy rows"));
        assert_eq!(answered.answered_by.as_deref(), Some("human_lead"));
        assert!(answered.answered_at.is_some());
        assert!(!answered.is_open());

        // Double-answering is cleanly rejected.
        let dup = orch
            .answer_question("tsk_q1", &q1.id, "Start clean", "human_lead")
            .unwrap_err();
        assert!(matches!(dup, OrchestrationError::QuestionAlreadyAnswered(_)));

        // Top-level open questions for thr_parent_a is now empty; audit history preserves q1.
        assert!(orch.list_open_questions(Some("thr_parent_a")).is_empty());
        assert_eq!(orch.list_task_questions("tsk_q1").len(), 1);
        assert_eq!(
            orch.get_question(&q1.id).unwrap().answer.as_deref(),
            Some("Backfill legacy rows")
        );

        // Wait for QueueEngine drain loop to deliver the wakeup onto tsk_q1's child_thread!
        for _ in 0..40 {
            let delivered = dispatcher.delivered.lock().await;
            if delivered
                .iter()
                .any(|(tid, p)| tid == "thr_tsk_q1" && p["type"] == "question_answer")
            {
                break;
            }
            drop(delivered);
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let delivered = dispatcher.delivered.lock().await;
        let wakeup = delivered
            .iter()
            .find(|(tid, p)| tid == "thr_tsk_q1" && p["type"] == "question_answer")
            .expect("expected question_answer wakeup enqueued onto helper child_thread");
        assert_eq!(wakeup.1["questionId"], q1.id);
        assert_eq!(wakeup.1["answer"], "Backfill legacy rows");
        assert_eq!(wakeup.1["answeredBy"], "human_lead");
        assert_eq!(wakeup.1["phase"], "testing");
        assert!(wakeup.1["text"]
            .as_str()
            .unwrap()
            .contains("Backfill legacy rows"));

        // Verify fallback to TaskPhase::Building when task started directly in Blocked phase.
        let mut pre_blocked = make_record(
            "tsk_preblocked",
            "thr_parent_c",
            "thr_preblocked",
            &mac.device,
            &mac.device,
            RuntimeId::Claude,
            TaskState::WaitingInput,
            HashSet::new(),
            10,
        );
        pre_blocked.phase = TaskPhase::Blocked;
        orch.register_sibling(pre_blocked);
        let (_, q3) = orch
            .raise_question("tsk_preblocked", "Pick port?", vec!["8080".into()], "claude")
            .unwrap();
        let (unblocked, _) = orch
            .answer_question("tsk_preblocked", &q3.id, "8080", "lead")
            .unwrap();
        assert_eq!(unblocked.phase, TaskPhase::Building);
        assert_eq!(unblocked.state, TaskState::Running);

        // Multiple concurrent blocking questions on the same task remain Blocked until all are answered.
        orch.report_progress("tsk_q1", TaskPhase::Reviewing, Some("Reviewing PR"), None, None)
            .unwrap();
        let (_, qa) = orch
            .raise_question("tsk_q1", "Keep deprecated flag?", vec!["Yes".into(), "No".into()], "agy")
            .unwrap();
        let (still_blocked, qb) = orch
            .raise_question("tsk_q1", "Bump minor version?", vec!["Yes".into(), "No".into()], "agy")
            .unwrap();
        assert_eq!(still_blocked.open_questions.len(), 2);

        let (after_first, _) = orch
            .answer_question("tsk_q1", &qa.id, "No", "lead")
            .unwrap();
        assert_eq!(after_first.phase, TaskPhase::Blocked);
        assert_eq!(after_first.state, TaskState::WaitingInput);
        assert_eq!(after_first.open_questions.len(), 1);
        assert!(after_first.now.as_deref().unwrap().contains("Bump minor version?"));

        let (after_second, _) = orch
            .answer_question("tsk_q1", &qb.id, "Yes", "lead")
            .unwrap();
        assert_eq!(after_second.phase, TaskPhase::Reviewing);
        assert_eq!(after_second.state, TaskState::Running);
        assert!(after_second.open_questions.is_empty());
    }

    #[test]
    fn shared_plan_optimistic_revision_concurrency() {
        let mac = create_device(DeviceRole::Machine);
        let policy = SpawnPolicyContext {
            local_account: "acc_1".into(),
            local_machine: mac.device.clone(),
            trusted_auto_accept: true,
            task_approval_cap: PermissionMode::Auto,
            allow_child_spawn: true,
            known_machines: HashMap::new(),
        };
        let orch = Orchestrator::new(mac, policy, None);

        assert!(orch.get_plan("thr_lead").is_none());

        // Creating with expected_revision = Some(1) on nonexistent plan fails (actual = 0).
        let err = orch
            .upsert_plan(
                "thr_lead",
                "Release v1",
                "Initial",
                "# Plan",
                vec![],
                "lead",
                Some(1),
            )
            .unwrap_err();
        assert!(matches!(
            err,
            OrchestrationError::PlanRevisionConflict {
                expected: 1,
                actual: 0
            }
        ));

        // Create rev 1 with expected_revision = Some(0).
        let v1 = orch
            .upsert_plan(
                "thr_lead",
                "Multi-machine Refactor",
                "Split backend and desktop UI work",
                "# Plan\n- Step 1: Rust daemon\n- Step 2: Client board",
                vec![
                    PlanStep {
                        id: "step_1".into(),
                        title: "Upgrade Rust orchestrator".into(),
                        owner_task: Some("tsk_rust".into()),
                        owner_machine: Some("mac_studio".into()),
                        phase: TaskPhase::Building,
                        status: String::new(), // auto-defaults to "building"
                        notes: Some("Zero warnings".into()),
                    },
                    PlanStep {
                        id: "step_2".into(),
                        title: "Wire TaskBoard drawer".into(),
                        owner_task: Some("tsk_ui".into()),
                        owner_machine: Some("macbook".into()),
                        phase: TaskPhase::Planning,
                        status: "queued".into(),
                        notes: None,
                    },
                ],
                "lead_claude",
                Some(0),
            )
            .unwrap();
        assert_eq!(v1.revision, 1);
        assert_eq!(v1.steps[0].status, "building");
        assert_eq!(v1.steps[1].status, "queued");
        assert_eq!(orch.get_plan("thr_lead").unwrap(), v1);

        // Verify camelCase wire JSON roundtrip for SharedPlan & PlanStep.
        let plan_json = serde_json::to_value(&v1).unwrap();
        assert_eq!(plan_json["parentThread"], "thr_lead");
        assert_eq!(plan_json["updatedBy"], "lead_claude");
        assert_eq!(plan_json["steps"][0]["ownerTask"], "tsk_rust");
        assert_eq!(plan_json["steps"][0]["ownerMachine"], "mac_studio");
        assert_eq!(plan_json["steps"][0]["phase"], "building");
        let roundtripped: SharedPlan = serde_json::from_value(plan_json).unwrap();
        assert_eq!(roundtripped, v1);

        // Update rev 1 -> rev 2 with matching expected_revision = Some(1).
        let v2 = orch
            .upsert_plan(
                "thr_lead",
                "Multi-machine Refactor",
                "Backend complete; testing UI",
                "# Plan v2",
                v1.steps.clone(),
                "helper_rust",
                Some(1),
            )
            .unwrap();
        assert_eq!(v2.revision, 2);
        assert_eq!(v2.updated_by, "helper_rust");

        // Stale writer still passing expected_revision = Some(1) gets conflict!
        let conflict = orch
            .upsert_plan(
                "thr_lead",
                "Stale write",
                "Should fail",
                "# Stale",
                vec![],
                "helper_ui",
                Some(1),
            )
            .unwrap_err();
        assert!(matches!(
            conflict,
            OrchestrationError::PlanRevisionConflict {
                expected: 1,
                actual: 2
            }
        ));

        // Unconditional upsert (expected_revision = None) advances rev 2 -> rev 3.
        let v3 = orch
            .upsert_plan(
                "thr_lead",
                "Multi-machine Refactor",
                "All done",
                "# Plan v3",
                vec![],
                "lead_claude",
                None,
            )
            .unwrap();
        assert_eq!(v3.revision, 3);
        assert_eq!(orch.list_plans().len(), 1);
    }

    #[tokio::test]
    async fn cancel_reopen_and_retry_lifecycle_controls() {
        let mac_a = create_device(DeviceRole::Machine);
        let mac_b = create_device(DeviceRole::Machine);
        let account = "acc_3uxtsdietc2wdvs2p3s27sleh3";

        let mut known = HashMap::new();
        known.insert(
            mac_b.device.clone(),
            TrustedPeerMachine {
                device_id: mac_b.device.clone(),
                account_id: account.into(),
                active: true,
                box_public: mac_b.box_public,
                sign_public: mac_b.sign_public,
            },
        );

        let policy = SpawnPolicyContext {
            local_account: account.into(),
            local_machine: mac_a.device.clone(),
            trusted_auto_accept: true,
            task_approval_cap: PermissionMode::Auto,
            allow_child_spawn: true,
            known_machines: known,
        };
        let store = Arc::new(QueueStore::open_in_memory().unwrap());
        let dispatcher = RecordingDispatcher::new();
        let queue = QueueEngine::new(store, dispatcher.clone());
        let orch = Orchestrator::new(mac_a.clone(), policy, Some(queue));

        let req = make_spawn(
            "tsk_life",
            RuntimeId::Codex,
            account,
            &mac_a.device,
            &mac_a.device,
            PermissionMode::Auto,
        );
        orch.handle_spawn(req).unwrap();

        // Raise a question then cancel -> clears open question and marks Cancelled.
        let (_, q) = orch
            .raise_question("tsk_life", "Continue?", vec![], "codex")
            .unwrap();
        assert_eq!(orch.list_open_questions(None).len(), 1);

        let cancelled = orch
            .cancel_task("tsk_life", Some("Superseded by new plan"))
            .unwrap();
        assert_eq!(cancelled.state, TaskState::Cancelled);
        assert_eq!(cancelled.phase, TaskPhase::Cancelled);
        assert!(cancelled.open_questions.is_empty());
        assert!(orch.list_open_questions(None).is_empty());
        assert_eq!(
            cancelled.now.as_deref(),
            Some("Cancelled: Superseded by new plan")
        );

        // Answering a question on a cancelled task is rejected.
        assert!(matches!(
            orch.answer_question("tsk_life", &q.id, "Yes", "lead"),
            Err(OrchestrationError::IllegalTransition { .. })
        ));

        // Cancelling an already terminal task is rejected.
        assert!(matches!(
            orch.cancel_task("tsk_life", None),
            Err(OrchestrationError::IllegalTransition { .. })
        ));

        // Reopen cancelled task with a follow-up prompt -> Running / Planning + queue wakeup.
        let reopened = orch
            .reopen_task("tsk_life", Some("Resume with updated schema"))
            .unwrap();
        assert_eq!(reopened.state, TaskState::Running);
        assert_eq!(reopened.phase, TaskPhase::Planning);
        assert_eq!(
            reopened.now.as_deref(),
            Some("Reopened: Resume with updated schema")
        );

        // Wait for task_reopen wakeup delivery.
        for _ in 0..40 {
            let delivered = dispatcher.delivered.lock().await;
            if delivered
                .iter()
                .any(|(tid, p)| tid == "thr_tsk_life" && p["type"] == "task_reopen")
            {
                break;
            }
            drop(delivered);
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(dispatcher
            .delivered
            .lock()
            .await
            .iter()
            .any(|(tid, p)| tid == "thr_tsk_life"
                && p["type"] == "task_reopen"
                && p["text"] == "Resume with updated schema"));

        // Cannot retry while actively Running.
        assert!(matches!(
            orch.retry_task("tsk_life", "tsk_life.2", None, None),
            Err(OrchestrationError::IllegalTransition { .. })
        ));

        // Fail task, then retry on mac_b with ReadOnly mode.
        orch.report_progress(
            "tsk_life",
            TaskPhase::Failed,
            Some("Build failed"),
            None,
            Some("OOM on mac_a"),
        )
        .unwrap();

        // Exceeding cap on retry is rejected.
        assert!(matches!(
            orch.retry_task(
                "tsk_life",
                "tsk_life.2",
                Some(mac_b.device.clone()),
                Some(PermissionMode::FullAccess),
            ),
            Err(OrchestrationError::PolicyRejected(_))
        ));

        // Malformed attempt ID not matching task prefix is rejected.
        assert!(matches!(
            orch.retry_task("tsk_life", "wrong_attempt", None, None),
            Err(OrchestrationError::InvalidInput(_))
        ));

        let retried = orch
            .retry_task(
                "tsk_life",
                "tsk_life.2",
                Some(mac_b.device.clone()),
                Some(PermissionMode::ReadOnly),
            )
            .unwrap();
        assert_eq!(retried.attempt_id, "tsk_life.2");
        assert_eq!(retried.target_machine, mac_b.device);
        assert_eq!(retried.mode, PermissionMode::ReadOnly);
        assert_eq!(retried.state, TaskState::Accepted);
        assert_eq!(retried.phase, TaskPhase::Planning);
        assert_eq!(retried.result_summary, None);
    }

    #[test]
    fn peer_message_history_is_bounded_at_64_and_deduplicated() {
        let mac = create_device(DeviceRole::Machine);
        let policy = SpawnPolicyContext {
            local_account: "acc_1".into(),
            local_machine: mac.device.clone(),
            trusted_auto_accept: true,
            task_approval_cap: PermissionMode::Auto,
            allow_child_spawn: true,
            known_machines: HashMap::new(),
        };
        let orch = Orchestrator::new(mac.clone(), policy, None);

        orch.register_sibling(make_record(
            "tsk_1",
            "thr_root",
            "thr_1",
            &mac.device,
            &mac.device,
            RuntimeId::Claude,
            TaskState::Running,
            HashSet::new(),
            1,
        ));
        orch.register_sibling(make_record(
            "tsk_2",
            "thr_root",
            "thr_2",
            &mac.device,
            &mac.device,
            RuntimeId::Agy,
            TaskState::Running,
            HashSet::new(),
            2,
        ));

        for idx in 1..=80_i64 {
            let msg = PeerMessage {
                message_id: format!("pmsg_{idx}"),
                root_thread: "thr_root".into(),
                from_task: "tsk_1".into(),
                from_thread: "thr_1".into(),
                from_machine: mac.device.clone(),
                to_task: "tsk_2".into(),
                to_thread: "thr_2".into(),
                to_machine: mac.device.clone(),
                text: format!("update #{idx}"),
                sent_at: 1_000 + idx,
                ..Default::default()
            };
            orch.record_inbound_peer_message(msg.clone());
            // Re-recording the exact same message_id must deduplicate cleanly.
            orch.record_inbound_peer_message(msg);
        }

        let history_to = orch.list_peer_messages("tsk_2");
        let history_from = orch.list_peer_messages("tsk_1");
        assert_eq!(history_to.len(), MAX_PEER_HISTORY);
        assert_eq!(history_from.len(), MAX_PEER_HISTORY);
        // Oldest 16 (1..=16) evicted; 17..=80 retained in order.
        assert_eq!(history_to.first().unwrap().message_id, "pmsg_17");
        assert_eq!(history_to.last().unwrap().message_id, "pmsg_80");
        assert_eq!(orch.list_peer_messages("tsk_unknown").len(), 0);
    }

    #[test]
    fn agent_coordination_guidance_is_concise_and_env_injects_expected_vars() {
        let peers = vec!["tsk_b".to_owned(), "tsk_c".to_owned()];

        for runtime in RuntimeId::ALL {
            let helper_guidance = format_agent_coordination_guidance(&AgentGuidanceContext {
                role: AgentCoordinationRole::Helper,
                runtime,
                thread_id: "thr_child_a",
                task_id: Some("tsk_a"),
                parent_thread: Some("thr_root"),
                peers: &peers,
            });
            assert!(helper_guidance.contains("bosun task report --task tsk_a --phase <planning|building|testing|reviewing|done|blocked> --now"));
            assert!(helper_guidance.contains("bosun task report --task tsk_a --phase blocked --now"));
            assert!(helper_guidance.contains("--question"));
            assert!(helper_guidance.contains("bosun task peer-send --from tsk_a --to <peer_id> --text"));
            assert!(helper_guidance.contains("bosun task plan get --thread thr_root"));
            assert!(helper_guidance.contains("bosun task plan set --thread thr_root"));
            assert!(helper_guidance.contains("tsk_b, tsk_c"));
            // Strict token budget check (< 350 tokens; conservative upper bound ~3 chars/token => < 1050 chars).
            let est_tokens = helper_guidance.len() / 3;
            assert!(
                est_tokens < 350,
                "helper guidance exceeded 350-token budget: ~{est_tokens} tokens ({} bytes)",
                helper_guidance.len()
            );

            let lead_guidance = format_agent_coordination_guidance(&AgentGuidanceContext {
                role: AgentCoordinationRole::Lead,
                runtime,
                thread_id: "thr_root",
                task_id: None,
                parent_thread: None,
                peers: &[],
            });
            assert!(lead_guidance.contains("bosun task plan get --thread thr_root"));
            assert!(lead_guidance.contains("bosun task plan set --thread thr_root"));
            assert!(lead_guidance.contains("bosun task report --task <id> --phase <planning|building|testing|reviewing|done|blocked> --now"));
            assert!(lead_guidance.contains("bosun task peer-send --from <id> --to <peer_id> --text"));
            let lead_tokens = lead_guidance.len() / 3;
            assert!(
                lead_tokens < 350,
                "lead guidance exceeded 350-token budget: ~{lead_tokens} tokens ({} bytes)",
                lead_guidance.len()
            );
        }

        // Verify env injection for Helper and Lead + Antigravity auto-update guard.
        let helper_env = build_agent_task_env(
            "/Users/me/.bosun",
            "thr_child_a",
            Some("tsk_a"),
            Some("thr_root"),
            Some("/usr/local/bin/bosun"),
        );
        assert_eq!(helper_env.get("BOSUN_HOME").map(String::as_str), Some("/Users/me/.bosun"));
        assert_eq!(helper_env.get("BOSUN_THREAD_ID").map(String::as_str), Some("thr_child_a"));
        assert_eq!(helper_env.get("BOSUN_TASK_ID").map(String::as_str), Some("tsk_a"));
        assert_eq!(helper_env.get("BOSUN_PARENT_THREAD_ID").map(String::as_str), Some("thr_root"));
        assert_eq!(helper_env.get("BOSUN_TASK_BIN").map(String::as_str), Some("/usr/local/bin/bosun"));

        let lead_env = build_agent_task_env("/Users/me/.bosun", "thr_root", None, None, None);
        assert_eq!(lead_env.len(), 2);
        assert!(!lead_env.contains_key("BOSUN_TASK_ID"));
        assert!(!lead_env.contains_key("BOSUN_PARENT_THREAD_ID"));
        assert!(!lead_env.contains_key("BOSUN_TASK_BIN"));

        let agy_env = build_agent_task_env_for_runtime(
            RuntimeId::Agy,
            "/Users/me/.bosun",
            "thr_child_agy",
            Some("tsk_agy"),
            Some("thr_root"),
            Some("/usr/local/bin/bosun"),
        );
        assert_eq!(
            agy_env.get("AGY_CLI_DISABLE_AUTO_UPDATE").map(String::as_str),
            Some("true")
        );
    }

    #[tokio::test]
    async fn duplicate_reconnect_expired_declined_cancelled_and_retry_never_duplicate_or_leak_auth() {
        let mac_a = create_device(DeviceRole::Machine);
        let mac_b = create_device(DeviceRole::Machine);
        let account = "acc_3uxtsdietc2wdvs2p3s27sleh3";

        let mut known = HashMap::new();
        known.insert(
            mac_a.device.clone(),
            TrustedPeerMachine {
                device_id: mac_a.device.clone(),
                account_id: account.into(),
                active: true,
                box_public: mac_a.box_public,
                sign_public: mac_a.sign_public,
            },
        );

        let policy = SpawnPolicyContext {
            local_account: account.into(),
            local_machine: mac_b.device.clone(),
            trusted_auto_accept: true,
            task_approval_cap: PermissionMode::AutoEdit,
            allow_child_spawn: true,
            known_machines: known,
        };
        let store = Arc::new(QueueStore::open_in_memory().unwrap());
        let dispatcher = RecordingDispatcher::new();
        let queue = QueueEngine::new(store, dispatcher.clone());
        let orch = Orchestrator::new(mac_b.clone(), policy, Some(queue));

        // 1. AutoEdit within AutoEdit cap auto-accepts; duplicate reconnect delivers ONCE!
        let req = make_spawn(
            "tsk_dedupe",
            RuntimeId::Claude,
            account,
            &mac_a.device,
            &mac_b.device,
            PermissionMode::AutoEdit,
        );
        let (d1, r1) = orch.handle_spawn(req.clone()).unwrap();
        assert_eq!(d1, SpawnPolicyDecision::AutoAccept);
        assert_eq!(r1.unwrap().state, TaskState::Accepted);

        // Reconnect / duplicate delivery with same (task_id, attempt_id) is idempotent!
        let (d2, r2) = orch.handle_spawn(req).unwrap();
        assert_eq!(d2, SpawnPolicyDecision::AutoAccept);
        assert_eq!(r2.unwrap().task_id, "tsk_dedupe");

        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let delivered_count = dispatcher
            .delivered
            .lock()
            .await
            .iter()
            .filter(|(_, p)| p["taskId"] == "tsk_dedupe")
            .count();
        assert_eq!(delivered_count, 1, "reconnected duplicate frame must never execute twice");

        // 2. Expired spawn is rejected and never starts.
        let mut expired = make_spawn(
            "tsk_expired",
            RuntimeId::Codex,
            account,
            &mac_a.device,
            &mac_b.device,
            PermissionMode::AutoEdit,
        );
        expired.not_after_ms = Some(Utc::now().timestamp_millis() - 5_000);
        let (d_exp, r_exp) = orch.handle_spawn(expired).unwrap();
        assert_eq!(
            d_exp,
            SpawnPolicyDecision::Reject {
                reason: "expired".into()
            }
        );
        assert!(r_exp.is_none());

        // 3. Declined task never starts on replay and retry NEVER inherits auto-accept!
        orch.set_trusted_auto_accept(false);
        let req_pending = make_spawn(
            "tsk_declined",
            RuntimeId::Claude,
            account,
            &mac_a.device,
            &mac_b.device,
            PermissionMode::AutoEdit,
        );
        let (d_p, r_p) = orch.handle_spawn(req_pending.clone()).unwrap();
        assert_eq!(d_p, SpawnPolicyDecision::AskApproval);
        assert_eq!(r_p.unwrap().state, TaskState::PendingPolicy);

        let declined = orch.decline_task("tsk_declined", Some("user declined")).unwrap();
        assert_eq!(declined.state, TaskState::Declined);

        // Even if trusted_auto_accept is later turned on, replaying the declined spawn is rejected!
        orch.set_trusted_auto_accept(true);
        let (d_replay, r_replay) = orch.handle_spawn(req_pending).unwrap();
        assert_eq!(
            d_replay,
            SpawnPolicyDecision::Reject {
                reason: "already_closed".into()
            }
        );
        assert!(r_replay.is_none());

        // Retrying a previously declined task must require fresh PendingPolicy approval (no leaked auth!).
        let retried = orch
            .retry_task("tsk_declined", "tsk_declined.a2", None, None)
            .unwrap();
        assert_eq!(retried.state, TaskState::PendingPolicy);

        // 4. Cancelled task replay is rejected and never restarts.
        let req_cancel = make_spawn(
            "tsk_cancel_replay",
            RuntimeId::Codex,
            account,
            &mac_a.device,
            &mac_b.device,
            PermissionMode::AutoEdit,
        );
        orch.handle_spawn(req_cancel.clone()).unwrap();
        orch.cancel_task("tsk_cancel_replay", Some("stopped")).unwrap();
        let (d_can, r_can) = orch.handle_spawn(req_cancel).unwrap();
        assert_eq!(
            d_can,
            SpawnPolicyDecision::Reject {
                reason: "already_closed".into()
            }
        );
        assert!(r_can.is_none());

        // 5. Explicit disabled runtime and over-cap escalation are rejected.
        orch.set_disabled_runtimes([RuntimeId::Codex]);
        let disabled_req = make_spawn(
            "tsk_disabled_rt",
            RuntimeId::Codex,
            account,
            &mac_a.device,
            &mac_b.device,
            PermissionMode::AutoEdit,
        );
        assert_eq!(
            orch.evaluate_spawn(&disabled_req),
            SpawnPolicyDecision::Reject {
                reason: "runtime_unavailable".into()
            }
        );
    }
}
