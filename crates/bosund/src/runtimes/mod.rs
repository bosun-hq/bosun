//! Runtime adapter abstraction, strictly-V1 registry (`claude`, `codex`, `agy`),
//! and 5-minute idle subprocess supervisor (`IdleSupervisor`).

mod agent_group;
pub(crate) mod approval_display;
pub mod acp;
pub mod agy;
pub(crate) mod billing;
mod protected_paths;
pub(crate) mod risky_command;
pub mod catalog;
pub mod claude;
pub mod codex;
pub(crate) mod devin;
pub mod discovery;
pub(crate) mod dsh;
mod effort_caps;
pub(crate) mod grok;
pub(crate) mod gateway;
pub(crate) mod sign_in;
pub(crate) mod sign_in_command;
pub(crate) mod watch;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::sync::{mpsc, Mutex};
use tracing::{debug, info, warn};

use crate::approvals::{ApprovalResolution, InteractionBroker, PermissionPolicyStore};
use crate::config::DEFAULT_IDLE_RELEASE_SECS;
use crate::crypto::{base32_encode, random_bytes};
use crate::protocol::{LimitWindowKind, ModelEffort, PermissionMode, RuntimeId};
use crate::thread_ops::{FailureClass, RunFailure};
use crate::tool_images::ExtractedImage;

pub type AdapterFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Error)]
pub enum AdapterError {
    #[error("runtime {0} is not installed or unavailable: {1}")]
    Unavailable(RuntimeId, String),
    #[error("runtime {0} protocol error: {1}")]
    Protocol(RuntimeId, String),
    #[error("runtime {0} timed out: {1}")]
    Timeout(RuntimeId, String),
    #[error("runtime {0} I/O error: {1}")]
    Io(RuntimeId, #[source] std::io::Error),
    #[error("runtime {0} rejected request: {1}")]
    Rejected(RuntimeId, String),
    /// A JSON-RPC error, with what an adapter needs to classify it.
    #[error("runtime {runtime} rejected request: {message}")]
    Rpc {
        runtime: RuntimeId,
        code: Option<i64>,
        message: String,
        data: Value,
    },
    /// A failure already classified for the client. Its message is fit to show.
    #[error("{}", .1.message)]
    Failed(RuntimeId, RunFailure),
    /// The provider can't continue the native session. The thread needs a new one.
    #[error("runtime {0} cannot continue the native session")]
    SessionLost(RuntimeId, SessionLoss),
}

/// Why a native session cannot continue (`SessionFailure` in `adapters/types.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionLoss {
    ResumeFailed,
    SessionSize,
    ModelChanged,
}

impl SessionLoss {
    pub const fn as_str(self) -> &'static str {
        match self {
            SessionLoss::ResumeFailed => "resume_failed",
            SessionLoss::SessionSize => "session_size",
            SessionLoss::ModelChanged => "model_changed",
        }
    }
}

impl AdapterError {
    /// The failure to publish in the thread's `run` and `error` records.
    pub fn failure(&self) -> RunFailure {
        let generic = |class, message: &str| RunFailure::generic(class, true, message);
        match self {
            AdapterError::Failed(_, failure) => failure.clone(),
            AdapterError::Rejected(_, message) | AdapterError::Rpc { message, .. } => {
                generic(FailureClass::ProviderError, message)
            }
            AdapterError::Unavailable(..) => {
                generic(FailureClass::RuntimeUnavailable, &self.to_string())
            }
            AdapterError::SessionLost(..) => {
                generic(FailureClass::ProviderError, &self.to_string())
            }
            AdapterError::Protocol(..) | AdapterError::Timeout(..) | AdapterError::Io(..) => {
                generic(FailureClass::TransportError, &self.to_string())
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeSessionConfig {
    pub thread_id: String,
    pub cwd: PathBuf,
    pub mode: PermissionMode,
    pub model: Option<String>,
    pub binary_override: Option<PathBuf>,
    pub native_session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnRequest {
    pub prompt: String,
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TurnEvent {
    SessionStarted {
        native_session_id: String,
    },
    TextDelta {
        text: String,
    },
    AssistantMessageCompleted {
        item_id: Option<String>,
        text: String,
        phase: Option<String>,
    },
    ReasoningStarted {
        item_id: String,
        started_at_ms: Option<i64>,
    },
    ReasoningDelta {
        text: String,
    },
    ReasoningItemDelta {
        item_id: String,
        text: String,
    },
    ReasoningCompleted {
        item_id: String,
        summary: Vec<String>,
        text: Option<String>,
        duration_ms: Option<u64>,
    },
    ToolCall {
        name: String,
        input: Value,
    },
    ToolCallStarted {
        call_id: String,
        name: String,
        #[serde(rename = "tool_kind")]
        kind: String,
        input: Value,
    },
    ToolCallCompleted {
        call_id: String,
        name: String,
        output: Value,
        is_error: bool,
        diff: Option<String>,
    },
    ToolCallProgress {
        call_id: String,
        message: String,
    },
    /// A call that has ended brought pictures after all.
    ToolCallPictures {
        call_id: String,
        #[serde(skip)]
        images: Vec<crate::tool_images::ExtractedImage>,
    },
    /// Bosun or the person refused this call. Its completion follows.
    ToolCallDeclined {
        call_id: String,
    },
    PlanUpdated {
        text: Option<String>,
        steps: Vec<Value>,
    },
    /// The files of a running change, once Codex knows more of them.
    FileChangeUpdated {
        call_id: String,
        changes: Value,
    },
    CompactionCompleted,
    /// A record the adapter builds whole. The same `item` updates it.
    Item {
        item: String,
        #[serde(rename = "item_kind")]
        kind: String,
        status: String,
        data: Value,
        native: Option<Value>,
        /// The engine seals them and adds them to `data` as attachments.
        #[serde(skip)]
        images: Vec<ExtractedImage>,
    },
    ApprovalRequested {
        item_id: String,
        request_id: String,
        bind: String,
        approval_type: String,
        tool: String,
        summary: String,
        detail: Value,
    },
    ApprovalResolved {
        item_id: String,
        request_id: String,
        decision: String,
    },
    NativeApprovalDeclinedWithFeedback {
        resolution: ApprovalResolution,
    },
    QuestionRequested {
        item_id: String,
        request_id: String,
        bind: String,
        questions: Value,
    },
    QuestionResolved {
        item_id: String,
        request_id: String,
        declined: bool,
        /// What the person answered. `None` when the runtime withdrew the question.
        resolution: Option<crate::approvals::QuestionResolution>,
    },
    ContextUsageUpdate {
        used: u64,
        size: u64,
    },
    RateLimitUpdate {
        runtime: RuntimeId,
        window: LimitWindowKind,
        remaining: Option<f64>,
        reset_at: Option<i64>,
        limited: bool,
    },
    Usage {
        input_tokens: u64,
        output_tokens: u64,
        cached_tokens: u64,
        #[serde(default)]
        cache_write_tokens: u64,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        native_session_id: Option<String>,
        #[serde(default)]
        input_includes_cached: bool,
    },
    Notice {
        level: String,
        code: String,
        text: String,
    },
    Completed {
        text: String,
        native_session_id: Option<String>,
        #[serde(default)]
        interrupted: bool,
    },
    Failed {
        class: String,
        retryable: bool,
        message: String,
    },
    /// The provider failed and the runtime is trying again. The turn goes on.
    Retrying {
        class: String,
        message: String,
    },
}

/// Interactive broker + permission policy context attached to a runtime adapter.
#[derive(Clone)]
pub struct RuntimeInteractionCtx {
    pub broker: Arc<InteractionBroker>,
    pub permissions: Arc<PermissionPolicyStore>,
    pub project_id: Option<String>,
    pub project_root: Option<PathBuf>,
    pub mode: PermissionMode,
}

impl fmt::Debug for RuntimeInteractionCtx {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RuntimeInteractionCtx")
            .field("project_id", &self.project_id)
            .field("project_root", &self.project_root)
            .field("mode", &self.mode)
            .finish()
    }
}

/// Embedded loopback Streamable-HTTP MCP server configuration (`mcp_servers.bosun`) injected
/// into runtime sessions so agents can call `list_targets`, `spawn_task`, `spawn_tasks`, etc.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskMcpEndpointConfig {
    pub url: String,
    pub auth_header: String,
    pub catalog_id: String,
    pub guidance: String,
    pub is_child: bool,
}

/// Optional per-session runtime settings & environment overrides (`effort`, `fast`, `BOSUN_*` env, `task_mcp`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RuntimeSessionExtras {
    pub effort: Option<ModelEffort>,
    pub fast: Option<bool>,
    pub extra_env: HashMap<String, String>,
    pub task_mcp: Option<TaskMcpEndpointConfig>,
    /// The user message of the next turn, so a runtime that keeps IDs can name it in its log.
    pub message_item: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnResult {
    pub text: String,
    pub native_session_id: Option<String>,
    pub interrupted: bool,
}

/// Called with the version of the agent, a model and the levels it has.
pub type LevelNotes = Arc<dyn Fn(&str, &str, &[ModelEffort]) + Send + Sync>;

/// Unified async interface implemented by `ClaudeAdapter`, `CodexAdapter`, and `AgyAcpAdapter`.
pub trait RuntimeAdapter: Send + Sync {
    fn runtime_id(&self) -> RuntimeId;

    fn is_alive<'a>(&'a self) -> AdapterFuture<'a, bool>;

    fn native_session_id<'a>(&'a self) -> AdapterFuture<'a, Option<String>>;

    /// Attaches an interactive approval/question broker and permission policy store.
    fn set_interaction_ctx(&self, _ctx: RuntimeInteractionCtx) {}

    /// Where the adapter shows what native subagents do in threads of their own.
    fn set_native_children(&self, _children: Arc<crate::native_children::NativeChildren>) {}

    /// Takes the levels that a session reports for its model.
    fn set_level_notes(&self, _notes: LevelNotes) {}

    /// Decides before each message whether the account that would pay for it is the right one.
    fn set_billing_gate(&self, _gate: Arc<billing::BillingGate>) {}

    /// Configures per-session effort, fast tier, and extra subprocess environment variables.
    fn set_session_extras(&self, _extras: RuntimeSessionExtras) {}

    /// Updates the active permission mode for subsequent tool evaluations and turns.
    fn update_mode(&self, _mode: PermissionMode) {}

    /// Stages materialized local attachment file paths for the next turn.
    fn set_attachments(&self, _paths: Vec<PathBuf>) {}

    /// Starts a fresh native session or resumes `native_session_id` if provided.
    /// Whether the live process can take the next turn with `config`. An adapter whose process cannot
    /// ends it, and the caller starts a new one.
    fn goes_on<'a>(&'a self, _config: &'a RuntimeSessionConfig) -> AdapterFuture<'a, bool> {
        self.is_alive()
    }

    fn start_or_resume<'a>(
        &'a self,
        config: RuntimeSessionConfig,
    ) -> AdapterFuture<'a, Result<String, AdapterError>>;

    /// Executes one turn, optionally streaming incremental events to `events_tx`.
    fn send_turn<'a>(
        &'a self,
        req: TurnRequest,
        events_tx: Option<mpsc::UnboundedSender<TurnEvent>>,
    ) -> AdapterFuture<'a, Result<TurnResult, AdapterError>>;

    /// Whether a message can join the running turn. The others end the turn and start a new one.
    fn can_steer(&self) -> bool {
        false
    }

    /// Adds a message to the running turn, if [`Self::can_steer`].
    fn steer<'a>(
        &'a self,
        _item: &'a str,
        _text: String,
        _attachments: Vec<PathBuf>,
    ) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async { Err(AdapterError::Rejected(self.runtime_id(), "cannot steer".into())) })
    }

    /// Interrupts or steers an active turn.
    fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>>;

    /// Gracefully stops the underlying CLI subprocess while preserving `native_session_id` for resume.
    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>>;

    /// Like `shutdown`, for a process that nobody needs at the moment. It never ends a running turn.
    fn release<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        self.shutdown()
    }
}

/// Strictly V1 runtime registry: only `claude`, `codex`, and `agy` exist.
pub struct RuntimeRegistry;

impl RuntimeRegistry {
    pub const fn active_runtimes() -> &'static [RuntimeId] {
        &RuntimeId::ALL
    }

    pub fn is_supported(id: &str) -> bool {
        id.parse::<RuntimeId>().is_ok()
    }

    /// `agy_questions`: whether the operator lets questions of Antigravity become cards.
    pub fn create_adapter(runtime: RuntimeId, agy_questions: bool) -> Arc<dyn RuntimeAdapter> {
        match runtime {
            RuntimeId::Claude => Arc::new(claude::ClaudeAdapter::new()),
            RuntimeId::Codex => Arc::new(codex::CodexAdapter::new()),
            RuntimeId::Agy => Arc::new(agy::AgyAcpAdapter::new(agy_questions)),
            RuntimeId::Grok => Arc::new(grok::adapter()),
            RuntimeId::Dsh => Arc::new(dsh::adapter()),
            RuntimeId::Devin => Arc::new(devin::adapter()),
        }
    }
}

/// Returns `true` if `key` belongs to Bosun's transport/direct-LAN/Tailscale internals
/// that must never be exposed to child agent runtimes (`claude`, `codex`, `agy`).
fn is_isolated_transport_env_key(key: &str) -> bool {
    key.starts_with("BOSUN_RELAY")
        || key.starts_with("BOSUN_LIVE_RELAY")
        || key.starts_with("BOSUN_DIRECT")
        || key.starts_with("BOSUN_PRIVATE_")
        || key.starts_with("BOSUN_ACCOUNT_")
        || key.starts_with("BOSUN_STAGING_")
        || key.starts_with("BOSUN_HELPER_")
        || key.starts_with("TAILSCALE_")
        || key.starts_with("TS_")
}

/// The MCP servers of a session that did not start. Each is told once, until it works again.
#[derive(Default)]
pub(crate) struct McpFailures(std::collections::HashSet<String>);

impl McpFailures {
    pub(crate) fn note(&mut self, server: &str, failed: bool) -> Option<TurnEvent> {
        if !failed {
            self.0.remove(server);
            return None;
        }
        self.0.insert(server.to_owned()).then(|| TurnEvent::Notice {
            level: "warning".to_owned(),
            code: "mcp_server_failed".to_owned(),
            text: format!("MCP 服务器“{server}”没有启动，这个会话用不了它的工具。请在这台机器上检查它的配置。"),
        })
    }
}

/// Removes wrapper/nested-session and daemon transport/LAN/Tailscale variables
/// so child CLI runtimes (`claude`, `codex`, `agy`) launch cleanly and remain
/// strictly isolated from Bosun's private LAN / Tailscale direct transport.
pub fn scrubbed_base_env() -> HashMap<String, String> {
    let path = crate::login_path::current_path().map(|path| ("PATH".into(), path));
    // `vars()` panics on a value that isn't UTF-8.
    scrub_env_iter(
        std::env::vars_os().chain(path)
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))),
    )
}

fn scrub_env_iter<I: IntoIterator<Item = (String, String)>>(vars: I) -> HashMap<String, String> {
    const PARENT_SESSION: &[&str] = &[
        "CLAUDECODE",
        "CLAUDE_AGENT_SDK_VERSION",
        "CLAUDE_EFFORT",
        "CLAUDE_PID",
        "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS",
        "CODEX_CI",
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
        "CODEX_MANAGED_BY_T3CODE",
        "CODEX_SANDBOX",
        "CODEX_SANDBOX_NETWORK_DISABLED",
        "CODEX_SESSION_ID",
        "CODEX_THREAD_ID",
        "CODEX_TOOL_CALL_ID",
        "CODEX_TURN_ID",
        "CODEX_VERSION",
        "ELECTRON_RUN_AS_NODE",
        "NODE_OPTIONS",
        "T3CODE_THREAD_ID",
    ];
    // A thread uses the account its CLI is signed in to, never a key left in the daemon's shell.
    const ACCOUNT_OVERRIDES: &[&str] = &[
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_BEDROCK_BASE_URL",
        "ANTHROPIC_CUSTOM_HEADERS",
        "ANTHROPIC_CUSTOM_HEADERS_B64",
        "ANTHROPIC_FOUNDRY_BASE_URL",
        "ANTHROPIC_UNIX_SOCKET",
        "ANTHROPIC_VERTEX_BASE_URL",
        "AWS_BEARER_TOKEN_BEDROCK",
        "CLAUDE_SECURESTORAGE_CONFIG_DIR",
        "CODEX_ACCESS_TOKEN",
        "CODEX_API_KEY",
        "DEEPSEEK_API_KEY",
        "OPENAI_API_KEY",
        "WINDSURF_API_KEY",
        "XAI_API_KEY",
    ];
    vars.into_iter()
        .filter(|(k, _)| {
            !PARENT_SESSION.contains(&k.as_str())
                && !ACCOUNT_OVERRIDES.contains(&k.as_str())
                && !k.starts_with("CLAUDE_CODE_")
                && !k.starts_with("BOSUN_")
                && !is_isolated_transport_env_key(k)
        })
        .collect()
}

/// Merges caller-provided session environment variables (`BOSUN_HOME`, `BOSUN_THREAD_ID`,
/// `BOSUN_TASK_CLI`, etc.) into a scrubbed runtime environment map while still blocking
/// Bosun relay, direct LAN, and Tailscale transport keys.
pub fn merge_extra_env(base: &mut HashMap<String, String>, extra: &HashMap<String, String>) {
    for (k, v) in extra {
        if !k.is_empty()
            && !k.contains('\0')
            && !v.contains('\0')
            && !is_isolated_transport_env_key(k)
        {
            base.insert(k.clone(), v.clone());
        }
    }
}

/// Ensures loopback MCP hosts (`127.0.0.1`, `localhost`, `[::1]`) are bypassed by system or
/// environment HTTP/HTTPS/SOCKS proxies (matching `apps/bosund/src/adapters/codex/launch.ts`).
pub fn ensure_loopback_no_proxy(env: &mut HashMap<String, String>) {
    fn bypass(raw: Option<&str>) -> String {
        let mut hosts: Vec<String> = raw
            .unwrap_or("")
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        if !hosts.iter().any(|h| h == "*") {
            for required in ["127.0.0.1", "localhost", "[::1]"] {
                if !hosts.iter().any(|h| h.eq_ignore_ascii_case(required)) {
                    hosts.push(required.to_owned());
                }
            }
        }
        hosts.join(",")
    }

    let upper = env.get("NO_PROXY").cloned();
    let lower = env.get("no_proxy").cloned();
    let merged_upper = bypass(upper.as_deref().filter(|s| !s.trim().is_empty()).or(lower.as_deref()));
    let merged_lower = bypass(lower.as_deref().filter(|s| !s.trim().is_empty()).or(upper.as_deref()));
    env.insert("NO_PROXY".to_owned(), merged_upper);
    env.insert("no_proxy".to_owned(), merged_lower);
}

/// Wire string for a `ModelEffort` setting (`low` | `medium` | `high` | `xhigh` | `max`).
pub const fn model_effort_str(effort: ModelEffort) -> &'static str {
    match effort {
        ModelEffort::Low => "low",
        ModelEffort::Medium => "medium",
        ModelEffort::High => "high",
        ModelEffort::Xhigh => "xhigh",
        ModelEffort::Max => "max",
    }
}

/// Formats materialized local attachment paths matching `attachmentPaths` in
/// `apps/bosund/src/adapters/types.ts`.
pub fn format_attachment_prompt_suffix(paths: &[PathBuf]) -> Option<String> {
    if paths.is_empty() {
        return None;
    }
    let strs: Vec<String> = paths
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    let encoded = serde_json::to_string(&strs).ok()?;
    Some(format!("Read the attached local files as needed: {encoded}"))
}

/// Returns `true` if `path` has a standard image extension suitable for native image input blocks.
pub fn is_image_attachment(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp"
    )
}

pub(crate) fn new_interaction_id(prefix: &str) -> String {
    let bytes = random_bytes::<10>();
    format!("{prefix}_{}", base32_encode(&bytes))
}

/// The changed lines with up to three unchanged ones around them. The texts can be parts of a file, so the
/// hunks carry no line numbers.
pub(crate) fn unified_diff_hunk(old_text: &str, new_text: &str) -> String {
    const CONTEXT: usize = 3;
    let lines = |text: &'_ str| -> Vec<String> {
        if text.is_empty() {
            return Vec::new();
        }
        text.strip_suffix('\n').unwrap_or(text).split('\n').map(str::to_owned).collect()
    };
    let (old, new) = (lines(old_text), lines(new_text));
    let rows = line_changes(&old, &new);
    let changed: Vec<usize> = (0..rows.len()).filter(|&at| rows[at].0 != ' ').collect();
    let mut out = String::new();
    let mut shown_to = 0;
    for at in changed {
        let from = at.saturating_sub(CONTEXT);
        if out.is_empty() || from > shown_to {
            out.push_str("@@\n");
            shown_to = from;
        }
        // The lines after this one are context until a later change claims them.
        let to = (at + 1 + CONTEXT).min(rows.len());
        for (sign, line) in &rows[shown_to.min(to)..to] {
            out.push(*sign);
            out.push_str(line);
            out.push('\n');
        }
        shown_to = shown_to.max(to);
    }
    if out.is_empty() { "@@\n".to_owned() } else { out }
}

/// Each line with ' ', '-' or '+'. Texts too large to compare line by line give their whole middle as replaced.
fn line_changes<'a>(old: &'a [String], new: &'a [String]) -> Vec<(char, &'a str)> {
    const MAX_CELLS: usize = 4_000_000;
    let head = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let tail = old[head..].iter().rev().zip(new[head..].iter().rev()).take_while(|(a, b)| a == b).count();
    let (a, b) = (&old[head..old.len() - tail], &new[head..new.len() - tail]);
    let mut rows: Vec<(char, &str)> = old[..head].iter().map(|line| (' ', line.as_str())).collect();
    let (mut i, mut j) = (0, 0);
    let width = b.len() + 1;
    if !a.is_empty() && !b.is_empty() && (a.len() + 1).saturating_mul(width) <= MAX_CELLS {
        // The longest common part of what follows each pair of positions.
        let mut common = vec![0u32; (a.len() + 1) * width];
        for i in (0..a.len()).rev() {
            for j in (0..b.len()).rev() {
                common[i * width + j] = if a[i] == b[j] {
                    common[(i + 1) * width + j + 1] + 1
                } else {
                    common[(i + 1) * width + j].max(common[i * width + j + 1])
                };
            }
        }
        while i < a.len() && j < b.len() {
            if a[i] == b[j] {
                rows.push((' ', &a[i]));
                (i, j) = (i + 1, j + 1);
            } else if common[(i + 1) * width + j] >= common[i * width + j + 1] {
                rows.push(('-', &a[i]));
                i += 1;
            } else {
                rows.push(('+', &b[j]));
                j += 1;
            }
        }
    }
    rows.extend(a[i..].iter().map(|line| ('-', line.as_str())));
    rows.extend(b[j..].iter().map(|line| ('+', line.as_str())));
    rows.extend(old[old.len() - tail..].iter().map(|line| (' ', line.as_str())));
    rows
}

#[cfg(test)]
mod diff_tests {
    use super::unified_diff_hunk;

    #[test]
    fn only_changed_lines_count() {
        assert_eq!(unified_diff_hunk("# a\n\none\ntwo\nthree\n", "# a\n\none\n2\nthree\n"), "@@\n # a\n \n one\n-two\n+2\n three\n");
        assert_eq!(unified_diff_hunk("first", "first\nsecond\n"), "@@\n first\n+second\n");
        assert_eq!(unified_diff_hunk("", "new\n"), "@@\n+new\n");
        assert_eq!(unified_diff_hunk("gone\n", ""), "@@\n-gone\n");
        assert_eq!(unified_diff_hunk("same\n", "same\n"), "@@\n");
    }

    #[test]
    fn distant_changes_get_their_own_hunk() {
        let old: Vec<String> = (1..=20).map(|n| n.to_string()).collect();
        let mut new = old.clone();
        (new[0], new[5], new[19]) = ("a".into(), "b".into(), "c".into());
        assert_eq!(
            unified_diff_hunk(&old.join("\n"), &new.join("\n")),
            "@@\n-1\n+a\n 2\n 3\n 4\n 5\n-6\n+b\n 7\n 8\n 9\n@@\n 17\n 18\n 19\n-20\n+c\n",
        );
    }
}

pub(crate) fn build_unified_diff(path: &str, kind: &str, old_text: &str, new_text: &str) -> String {
    let from = if kind == "add" {
        "/dev/null".to_owned()
    } else {
        format!("a/{path}")
    };
    let to = if kind == "delete" {
        "/dev/null".to_owned()
    } else {
        format!("b/{path}")
    };
    format!("--- {from}\n+++ {to}\n{}", unified_diff_hunk(old_text, new_text))
}

/// Parses shell source into conservative command segments for restrictive `ArgvPrefix` matching,
/// matching `parseApprovalCommandSegments` in `apps/bosund/src/approval-command-segments.ts`.
pub(crate) fn parse_shell_command_segments(source: &str) -> Option<Vec<Vec<String>>> {
    split_shell_commands(source, true)
}

/// The shell and the script of a command that is no more than `<shell> -c <script>`. Codex runs every command so.
pub(crate) fn shell_script(source: &str) -> Option<(String, String)> {
    let mut commands = split_shell_commands(source, false)?;
    let argv = commands.pop().filter(|_| commands.is_empty())?;
    shell_script_argv(&argv)
}

pub(crate) fn shell_script_argv(argv: &[String]) -> Option<(String, String)> {
    let [shell, flag, script] = argv else { return None };
    let known = matches!(shell.rsplit('/').next(), Some("sh" | "bash" | "zsh" | "dash" | "ksh"));
    (known && matches!(flag.as_str(), "-c" | "-lc")).then(|| (shell.clone(), script.clone()))
}

/// `plain_only` refuses commands that start another one, whose name says nothing about what runs.
fn split_shell_commands(source: &str, plain_only: bool) -> Option<Vec<Vec<String>>> {
    const MAX_SOURCE_LENGTH: usize = 16_384;
    const MAX_SEGMENTS: usize = 64;
    const MAX_ARGUMENTS: usize = 256;
    const OPAQUE: &[&str] = &[
        "!", "if", "then", "elif", "else", "fi", "for", "select", "while", "until", "do", "done",
        "case", "esac", "function", "coproc", "time", "command", "builtin", "exec", "env", "eval",
        ".", "source", "sudo", "doas", "su", "runuser", "nohup", "nice", "timeout", "stdbuf",
        "setsid", "xargs", "sh", "bash", "dash", "ash", "zsh", "ksh", "fish", "csh", "tcsh",
        "busybox", "toybox",
    ];

    if source.len() > MAX_SOURCE_LENGTH
        || source
            .bytes()
            .any(|b| b <= 0x08 || (0x0b..=0x1f).contains(&b) || b == 0x7f)
    {
        return None;
    }

    let chars: Vec<char> = source.chars().collect();
    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut argv: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut word_started = false;
    let mut quote: Option<char> = None;
    let mut needs_command = false;

    let finish_word = |argv: &mut Vec<String>, word: &mut String, started: &mut bool| -> bool {
        if !*started {
            return true;
        }
        if argv.len() >= MAX_ARGUMENTS {
            return false;
        }
        argv.push(std::mem::take(word));
        *started = false;
        true
    };

    let finish_command = |segments: &mut Vec<Vec<String>>,
                          argv: &mut Vec<String>,
                          word: &mut String,
                          started: &mut bool,
                          needs_cmd: &mut bool|
     -> bool {
        if !finish_word(argv, word, started) || argv.is_empty() || segments.len() >= MAX_SEGMENTS {
            return false;
        }
        let cmd = &argv[0];
        let base = cmd.rsplit('/').next().unwrap_or("");
        if base.is_empty() || (plain_only && OPAQUE.contains(&base)) {
            return false;
        }
        if let Some(eq_idx) = cmd.find('=') {
            let lhs = cmd[..eq_idx].strip_suffix('+').unwrap_or(&cmd[..eq_idx]);
            if !lhs.is_empty()
                && lhs
                    .chars()
                    .enumerate()
                    .all(|(idx, c)| {
                        if idx == 0 {
                            c.is_ascii_alphabetic() || c == '_'
                        } else {
                            c.is_ascii_alphanumeric() || c == '_'
                        }
                    })
            {
                return false;
            }
        }
        segments.push(std::mem::take(argv));
        *needs_cmd = false;
        true
    };

    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if Some(ch) == quote {
            quote = None;
            i += 1;
            continue;
        }
        if quote == Some('\'') {
            word.push(ch);
            i += 1;
            continue;
        }
        if ch == '\\' {
            let next = *chars.get(i + 1)?;
            if next == '\n' {
                i += 2;
                continue;
            }
            word_started = true;
            if quote == Some('"') && !matches!(next, '$' | '`' | '"' | '\\') {
                word.push(ch);
                i += 1;
            } else {
                word.push(next);
                i += 2;
            }
            continue;
        }
        if ch == '$' || ch == '`' {
            return None;
        }
        if quote == Some('"') {
            word.push(ch);
            i += 1;
            continue;
        }
        if ch == '\'' || ch == '"' {
            word_started = true;
            quote = Some(ch);
            i += 1;
            continue;
        }
        if ch == ' ' || ch == '\t' {
            if !finish_word(&mut argv, &mut word, &mut word_started) {
                return None;
            }
            i += 1;
            continue;
        }
        if ch == '\n' {
            if (word_started || !argv.is_empty())
                && !finish_command(
                    &mut segments,
                    &mut argv,
                    &mut word,
                    &mut word_started,
                    &mut needs_command,
                )
            {
                return None;
            }
            i += 1;
            continue;
        }
        if ch == ';' || ch == '|' || ch == '&' {
            let next = chars.get(i + 1).copied();
            if ch == '&' && next != Some('&') {
                return None;
            }
            if ch == '|' && next == Some('&') {
                return None;
            }
            if !finish_command(
                &mut segments,
                &mut argv,
                &mut word,
                &mut word_started,
                &mut needs_command,
            ) {
                return None;
            }
            needs_command = ch != ';';
            if needs_command && next == Some(ch) {
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if matches!(ch, '<' | '>' | '(' | ')' | '{' | '}' | '*' | '?' | '[' | ']' | '~')
            || (ch == '#' && !word_started)
        {
            return None;
        }
        word_started = true;
        word.push(ch);
        i += 1;
    }

    if quote.is_some()
        || ((word_started || !argv.is_empty())
            && !finish_command(
                &mut segments,
                &mut argv,
                &mut word,
                &mut word_started,
                &mut needs_command,
            ))
        || needs_command
    {
        return None;
    }
    if segments.is_empty() {
        None
    } else {
        Some(segments)
    }
}

/// Checks native prompt/schema secret markers (`isSecret === true` or `format === "password"`),
/// matching `isNativeSecretPrompt` in `apps/bosund/src/secrets/tools.ts`.
pub(crate) fn is_native_secret_prompt(value: &Value) -> bool {
    fn check(v: &Value, depth: usize) -> bool {
        if depth > 12 {
            return false;
        }
        let Some(obj) = v.as_object() else {
            return false;
        };
        if obj.get("isSecret").and_then(Value::as_bool) == Some(true)
            || obj.get("format").and_then(Value::as_str) == Some("password")
        {
            return true;
        }
        if let Some(schema) = obj.get("requestedSchema") {
            if check(schema, depth + 1) {
                return true;
            }
        }
        if let Some(props) = obj.get("properties").and_then(Value::as_object) {
            if props.values().any(|p| check(p, depth + 1)) {
                return true;
            }
        }
        if let Some(qs) = obj.get("questions").and_then(Value::as_array) {
            if qs.iter().any(|q| check(q, depth + 1)) {
                return true;
            }
        }
        false
    }
    check(value, 0)
}

/// Checks whether a question form text appears to request a credential (`secrets/tools.ts`).
pub(crate) fn is_secret_text_heuristic(text: &str) -> bool {
    const CJK_TERMS: &[&str] = &[
        "密码", "口令", "密钥", "秘钥", "令牌", "验证码", "私钥", "凭据", "凭证", "助记词",
        "授权码",
    ];
    const LATIN_TERMS: &[&str] = &[
        "password",
        "passwords",
        "passwd",
        "passwds",
        "passphrase",
        "passphrases",
        "passcode",
        "passcodes",
        "pin code",
        "pin codes",
        "secret",
        "secrets",
        "token",
        "tokens",
        "api key",
        "api keys",
        "apikey",
        "apikeys",
        "access key",
        "access keys",
        "private key",
        "private keys",
        "signing key",
        "signing keys",
        "ssh key",
        "ssh keys",
        "client secret",
        "client secrets",
        "credential",
        "credentials",
        "auth code",
        "auth codes",
        "authorization code",
        "authorization codes",
        "bearer",
        "bearers",
        "cookie",
        "cookies",
        "session id",
        "session ids",
        "otp",
        "otps",
        "totp",
        "totps",
        "2fa",
        "mfa",
        "verification code",
        "verification codes",
        "one time code",
        "one time codes",
        "recovery code",
        "recovery codes",
        "seed phrase",
        "seed phrases",
        "mnemonic",
        "mnemonics",
    ];
    const UPPER_TERMS: &[&str] = &["PIN", "PINs", "PINS"];

    if CJK_TERMS.iter().any(|term| text.contains(term)) {
        return true;
    }

    // Split camelCase / snake_case / kebab-case / punctuation into tokens.
    let mut raw_words: Vec<String> = Vec::new();
    let mut cur = String::new();
    let chars: Vec<char> = text.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if ch.is_ascii_alphanumeric() {
            let prev = idx.checked_sub(1).map(|p| chars[p]);
            let next = chars.get(idx + 1).copied();
            let camel_split = prev.is_some_and(|p| p.is_ascii_lowercase()) && ch.is_ascii_uppercase();
            let acronym_split = prev.is_some_and(|p| p.is_ascii_uppercase())
                && ch.is_ascii_uppercase()
                && next.is_some_and(|n| n.is_ascii_lowercase());
            if (camel_split || acronym_split) && !cur.is_empty() {
                raw_words.push(std::mem::take(&mut cur));
            }
            cur.push(ch);
        } else if !cur.is_empty() {
            raw_words.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        raw_words.push(cur);
    }

    if raw_words.iter().any(|w| UPPER_TERMS.contains(&w.as_str())) {
        return true;
    }
    let lowered: Vec<String> = raw_words.iter().map(|w| w.to_ascii_lowercase()).collect();
    let joined = format!(" {} ", lowered.join(" "));
    LATIN_TERMS
        .iter()
        .any(|term| joined.contains(&format!(" {term} ")))
}

// ---------------------------------------------------------------------------
// IdleSupervisor: 5-min idle subprocess release + transparent resume
// ---------------------------------------------------------------------------

struct ManagedSession {
    runtime: RuntimeId,
    adapter: Arc<dyn RuntimeAdapter>,
    native_session_id: Option<String>,
    last_activity: Instant,
    in_turn: bool,
    /// Its process ends with its turn.
    retired: bool,
}

/// How many threads keep a Claude process between their turns. Each one is a whole CLI with the person's MCP
/// servers, and a batch of tasks would leave dozens.
const KEPT_CLAUDE: usize = 4;

/// The idle Claude adapters beyond the ones used last.
fn surplus_claude(sessions: &HashMap<String, ManagedSession>) -> Vec<Arc<dyn RuntimeAdapter>> {
    let mut idle: Vec<&ManagedSession> =
        sessions.values().filter(|s| s.runtime == RuntimeId::Claude && !s.in_turn).collect();
    idle.sort_by_key(|s| std::cmp::Reverse(s.last_activity));
    idle.iter().skip(KEPT_CLAUDE).map(|s| Arc::clone(&s.adapter)).collect()
}

/// How many threads keep their process for longer, and how many times longer. The next message of a
/// conversation that goes on does not wait for a start then.
const KEPT_RECENT: usize = 4;
const RECENT_FACTOR: u32 = 6;

/// Supervises active per-thread runtime subprocesses and releases idle ones after `idle_timeout`
/// (default 5 minutes, and 30 for the threads used last), preserving each thread's `native_session_id` for seamless `--resume` /
/// `thread/resume` / `session/resume` on the next message.
pub struct IdleSupervisor {
    idle_timeout: Duration,
    sessions: Mutex<HashMap<String, ManagedSession>>,
}

impl IdleSupervisor {
    pub fn new(idle_timeout: Duration) -> Arc<Self> {
        Arc::new(Self {
            idle_timeout,
            sessions: Mutex::new(HashMap::new()),
        })
    }

    pub fn default_five_minutes() -> Arc<Self> {
        Self::new(Duration::from_secs(DEFAULT_IDLE_RELEASE_SECS))
    }

    pub fn idle_timeout(&self) -> Duration {
        self.idle_timeout
    }

    /// Registers a live adapter for `thread_id`.
    pub async fn register(
        &self,
        thread_id: impl Into<String>,
        adapter: Arc<dyn RuntimeAdapter>,
        native_session_id: Option<String>,
    ) {
        let tid = thread_id.into();
        let runtime = adapter.runtime_id();
        let mut map = self.sessions.lock().await;
        map.insert(
            tid,
            ManagedSession {
                runtime,
                adapter,
                native_session_id,
                last_activity: Instant::now(),
                in_turn: false,
                retired: false,
            },
        );
    }

    pub async fn mark_turn_started(&self, thread_id: &str) {
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get_mut(thread_id) {
            s.in_turn = true;
            s.last_activity = Instant::now();
        }
    }

    pub async fn mark_turn_finished(&self, thread_id: &str, native_session_id: Option<String>) {
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get_mut(thread_id) {
            s.in_turn = false;
            s.last_activity = Instant::now();
            if let Some(sid) = native_session_id {
                s.native_session_id = Some(sid);
            }
        }
        let mut surplus = surplus_claude(&map);
        if let Some(s) = map.get_mut(thread_id).filter(|s| s.retired) {
            s.retired = false;
            surplus.push(Arc::clone(&s.adapter));
        }
        drop(map);
        if !surplus.is_empty() {
            tokio::spawn(async move {
                for adapter in surplus {
                    let _ = adapter.release().await;
                }
            });
        }
    }

    /// Ends the processes of `runtime`, whose sign-in changed: idle ones now, the others after their turn.
    /// The sessions go on in new processes.
    pub(crate) async fn retire(&self, runtime: RuntimeId) {
        let idle: Vec<Arc<dyn RuntimeAdapter>> = {
            let mut map = self.sessions.lock().await;
            let mut idle = Vec::new();
            for session in map.values_mut().filter(|session| session.runtime == runtime) {
                session.retired = session.in_turn;
                if !session.in_turn {
                    idle.push(Arc::clone(&session.adapter));
                }
            }
            idle
        };
        let mut stopping = tokio::task::JoinSet::new();
        for adapter in idle {
            stopping.spawn(async move {
                if let Err(err) = adapter.release().await {
                    warn!(runtime = %adapter.runtime_id(), error = %err, "failed to end a process after a sign-in");
                }
            });
        }
        while stopping.join_next().await.is_some() {}
    }

    pub async fn get_adapter(&self, thread_id: &str) -> Option<(Arc<dyn RuntimeAdapter>, Option<String>)> {
        let mut map = self.sessions.lock().await;
        let s = map.get_mut(thread_id)?;
        s.last_activity = Instant::now();
        Some((Arc::clone(&s.adapter), s.native_session_id.clone()))
    }

    pub async fn remembered_native_session(&self, thread_id: &str) -> Option<String> {
        let map = self.sessions.lock().await;
        map.get(thread_id).and_then(|s| s.native_session_id.clone())
    }

    pub async fn active_count(&self) -> usize {
        let map = self.sessions.lock().await;
        map.len()
    }

    /// Shuts down every idle subprocess that has been inactive for too long
    /// while NOT currently executing a turn. Returns the released `(thread_id, native_session_id)` pairs.
    pub async fn reap_idle(&self) -> Vec<(String, RuntimeId, Option<String>)> {
        let now = Instant::now();
        let mut to_release = Vec::new();
        {
            let map = self.sessions.lock().await;
            let mut idle: Vec<_> = map.iter().filter(|(_, session)| !session.in_turn).collect();
            idle.sort_by_key(|(_, session)| std::cmp::Reverse(session.last_activity));
            for (place, (tid, session)) in idle.into_iter().enumerate() {
                let limit = if place < KEPT_RECENT { self.idle_timeout * RECENT_FACTOR } else { self.idle_timeout };
                if now.duration_since(session.last_activity) >= limit {
                    to_release.push((
                        tid.clone(),
                        session.runtime,
                        Arc::clone(&session.adapter),
                        session.native_session_id.clone(),
                    ));
                }
            }
        }

        let mut released = Vec::new();
        for (tid, runtime, adapter, saved_sid) in to_release {
            let sid = match adapter.native_session_id().await {
                Some(live_sid) => Some(live_sid),
                None => saved_sid,
            };
            if adapter.is_alive().await {
                if let Err(err) = adapter.release().await {
                    warn!(thread = %tid, runtime = %runtime, error = %err, "idle subprocess shutdown error");
                } else {
                    info!(thread = %tid, runtime = %runtime, native_session = ?sid, "released idle runtime subprocess");
                }
            } else {
                debug!(thread = %tid, runtime = %runtime, "idle runtime subprocess already exited");
            }
            // Keep remembered native_session_id updated while removing the live handle if needed,
            // or mark it cleanly released so the next turn cold-starts with `--resume` / `thread/resume`.
            let mut map = self.sessions.lock().await;
            if let Some(entry) = map.get_mut(&tid) {
                entry.native_session_id = sid.clone();
            }
            released.push((tid, runtime, sid));
        }
        released
    }

    /// Spawns a periodic reaper background task that checks idle subprocesses every `interval`.
    pub fn spawn_reaper(self: &Arc<Self>, interval: Duration) -> tokio::task::JoinHandle<()> {
        let sup = Arc::clone(self);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            loop {
                ticker.tick().await;
                let _ = sup.reap_idle().await;
            }
        })
    }

    pub async fn shutdown_all(&self) {
        let adapters: Vec<Arc<dyn RuntimeAdapter>> = {
            let map = self.sessions.lock().await;
            map.values().map(|s| Arc::clone(&s.adapter)).collect()
        };
        let mut stopping = tokio::task::JoinSet::new();
        for adapter in adapters {
            stopping.spawn(async move {
                if let Err(err) = adapter.shutdown().await {
                    warn!(runtime = %adapter.runtime_id(), error = %err, "runtime shutdown error");
                }
            });
        }
        while stopping.join_next().await.is_some() {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct FakeAdapter {
        id: RuntimeId,
        alive: AtomicBool,
        session: Mutex<Option<String>>,
    }

    impl FakeAdapter {
        fn new(id: RuntimeId, sid: &str) -> Arc<Self> {
            Arc::new(Self {
                id,
                alive: AtomicBool::new(true),
                session: Mutex::new(Some(sid.to_owned())),
            })
        }
    }

    impl RuntimeAdapter for FakeAdapter {
        fn runtime_id(&self) -> RuntimeId {
            self.id
        }
        fn is_alive<'a>(&'a self) -> AdapterFuture<'a, bool> {
            Box::pin(async { self.alive.load(Ordering::SeqCst) })
        }
        fn native_session_id<'a>(&'a self) -> AdapterFuture<'a, Option<String>> {
            Box::pin(async { self.session.lock().await.clone() })
        }
        fn start_or_resume<'a>(
            &'a self,
            config: RuntimeSessionConfig,
        ) -> AdapterFuture<'a, Result<String, AdapterError>> {
            Box::pin(async move {
                self.alive.store(true, Ordering::SeqCst);
                let sid = config.native_session_id.unwrap_or_else(|| "sess_new".into());
                *self.session.lock().await = Some(sid.clone());
                Ok(sid)
            })
        }
        fn send_turn<'a>(
            &'a self,
            req: TurnRequest,
            _events_tx: Option<mpsc::UnboundedSender<TurnEvent>>,
        ) -> AdapterFuture<'a, Result<TurnResult, AdapterError>> {
            Box::pin(async move {
                let sid = self.session.lock().await.clone();
                Ok(TurnResult {
                    text: format!("echo: {}", req.prompt),
                    native_session_id: sid,
                    interrupted: false,
                })
            })
        }
        fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
            Box::pin(async { Ok(()) })
        }
        fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
            Box::pin(async {
                self.alive.store(false, Ordering::SeqCst);
                Ok(())
            })
        }
    }

    #[tokio::test]
    async fn only_the_latest_claude_processes_are_kept() {
        let sup = IdleSupervisor::default_five_minutes();
        let mut claude = Vec::new();
        for n in 0..KEPT_CLAUDE + 2 {
            let adapter = FakeAdapter::new(RuntimeId::Claude, "s");
            sup.register(format!("claude_{n}"), adapter.clone(), None).await;
            claude.push(adapter);
        }
        let codex = FakeAdapter::new(RuntimeId::Codex, "s");
        sup.register("codex", codex.clone(), None).await;
        sup.mark_turn_started("claude_0").await;
        sup.mark_turn_finished("claude_1", None).await;
        let alive = |a: &Arc<FakeAdapter>| a.alive.load(Ordering::SeqCst);
        tokio::time::timeout(Duration::from_secs(5), async {
            while alive(&claude[2]) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        // The running one does not count, and the one used last stays.
        assert_eq!(claude.iter().filter(|a| alive(a)).count(), KEPT_CLAUDE + 1);
        assert!(alive(&claude[0]) && alive(&claude[1]) && alive(&codex));
    }

    #[tokio::test]
    async fn a_new_sign_in_ends_idle_processes_at_once_and_running_ones_after_their_turn() {
        let sup = IdleSupervisor::default_five_minutes();
        let adapters = [RuntimeId::Codex, RuntimeId::Codex, RuntimeId::Claude].map(|id| FakeAdapter::new(id, "s"));
        for (thread, adapter) in ["idle", "busy", "claude"].into_iter().zip(&adapters) {
            sup.register(thread, adapter.clone(), Some("s".into())).await;
        }
        sup.mark_turn_started("busy").await;
        sup.retire(RuntimeId::Codex).await;
        let alive = || adapters.each_ref().map(|a| a.alive.load(Ordering::SeqCst));
        assert_eq!(alive(), [false, true, true]);
        assert_eq!(sup.remembered_native_session("idle").await.as_deref(), Some("s"));
        sup.mark_turn_finished("busy", None).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            while alive()[1] {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert!(alive()[2]);
    }

    #[tokio::test]
    async fn idle_supervisor_reaps_idle_subprocess_and_preserves_session_id() {
        let sup = IdleSupervisor::new(Duration::from_millis(40));
        let claude = FakeAdapter::new(RuntimeId::Claude, "claude_sess_42");
        let codex = FakeAdapter::new(RuntimeId::Codex, "codex_thr_99");

        sup.register("thr_idle", claude.clone(), Some("claude_sess_42".into()))
            .await;
        sup.register("thr_busy", codex.clone(), Some("codex_thr_99".into()))
            .await;
        sup.mark_turn_started("thr_busy").await;

        tokio::time::sleep(Duration::from_millis(260)).await;
        let released = sup.reap_idle().await;

        assert_eq!(released.len(), 1);
        assert_eq!(released[0].0, "thr_idle");
        assert_eq!(released[0].1, RuntimeId::Claude);
        assert_eq!(released[0].2.as_deref(), Some("claude_sess_42"));
        assert!(!claude.is_alive().await);
        // Active turn subprocess is NOT reaped.
        assert!(codex.is_alive().await);
        // Preserved session id remains available for `--resume`.
        assert_eq!(
            sup.remembered_native_session("thr_idle").await.as_deref(),
            Some("claude_sess_42")
        );
    }

    #[tokio::test]
    async fn the_threads_used_last_keep_their_process_for_longer() {
        let sup = IdleSupervisor::new(Duration::from_millis(100));
        for n in 0..=KEPT_RECENT {
            sup.register(format!("thr_{n}"), FakeAdapter::new(RuntimeId::Codex, "codex"), None).await;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
        let released: Vec<String> = sup.reap_idle().await.into_iter().map(|(thread, ..)| thread).collect();
        assert_eq!(released, ["thr_0"]);
    }

    #[test]
    fn shared_runtime_helpers_parse_shell_attachments_and_events() {
        let segs = parse_shell_command_segments("cargo test --offline && git status").unwrap();
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0], vec!["cargo", "test", "--offline"]);
        assert_eq!(segs[1], vec!["git", "status"]);
        assert!(parse_shell_command_segments("echo $(whoami)").is_none());
        assert!(parse_shell_command_segments("sudo rm -rf /").is_none());

        assert!(is_image_attachment(Path::new("/tmp/foo.PNG")));
        assert!(!is_image_attachment(Path::new("/tmp/foo.rs")));

        let suffix = format_attachment_prompt_suffix(&[PathBuf::from("/tmp/a.txt")]).unwrap();
        assert!(suffix.contains("/tmp/a.txt"));

        let ev = TurnEvent::RateLimitUpdate {
            runtime: RuntimeId::Codex,
            window: LimitWindowKind::FiveHour,
            remaining: Some(0.8),
            reset_at: Some(1_800_000_000_000),
            limited: false,
        };
        let encoded = serde_json::to_string(&ev).unwrap();
        let decoded: TurnEvent = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, ev);
    }

    #[test]
    fn runtime_env_strictly_isolates_bosun_relay_direct_lan_and_tailscale_vars() {
        let mut scrubbed = scrub_env_iter(vec![
            ("PATH".into(), "/usr/bin".into()),
            ("HOME".into(), "/Users/test".into()),
            ("BOSUN_RELAY_URL".into(), "wss://relay.example/ws".into()),
            ("BOSUN_LIVE_RELAY_URL".into(), "wss://live.example".into()),
            ("BOSUN_DIRECT_ENABLED".into(), "1".into()),
            ("BOSUN_PRIVATE_TLS_DIR".into(), "/tmp/direct-tls".into()),
            ("BOSUN_STAGING_ACCOUNT_URL".into(), "wss://staging/ws".into()),
            ("TAILSCALE_AUTHKEY".into(), "tskey-secret".into()),
            ("TS_SOCKET".into(), "/var/run/tailscale.sock".into()),
            ("CLAUDECODE".into(), "1".into()),
        ]);
        assert_eq!(scrubbed.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert!(!scrubbed.contains_key("BOSUN_RELAY_URL"));
        assert!(!scrubbed.contains_key("BOSUN_LIVE_RELAY_URL"));
        assert!(!scrubbed.contains_key("BOSUN_DIRECT_ENABLED"));
        assert!(!scrubbed.contains_key("BOSUN_PRIVATE_TLS_DIR"));
        assert!(!scrubbed.contains_key("BOSUN_STAGING_ACCOUNT_URL"));
        assert!(!scrubbed.contains_key("TAILSCALE_AUTHKEY"));
        assert!(!scrubbed.contains_key("TS_SOCKET"));
        assert!(!scrubbed.contains_key("CLAUDECODE"));

        // Even explicit extra_env may pass safe task-coordination keys (BOSUN_THREAD_ID),
        // but can never inject transport/direct-LAN/Tailscale keys into Claude/Codex/Agy.
        let extra = HashMap::from([
            ("BOSUN_THREAD_ID".into(), "thr_safe".into()),
            ("BOSUN_LIVE_RELAY_URL".into(), "wss://leak.example".into()),
            ("BOSUN_DIRECT_PORT".into(), "54321".into()),
            ("TAILSCALE_IP".into(), "100.64.1.2".into()),
        ]);
        merge_extra_env(&mut scrubbed, &extra);
        assert_eq!(
            scrubbed.get("BOSUN_THREAD_ID").map(String::as_str),
            Some("thr_safe")
        );
        assert!(!scrubbed.contains_key("BOSUN_LIVE_RELAY_URL"));
        assert!(!scrubbed.contains_key("BOSUN_DIRECT_PORT"));
        assert!(!scrubbed.contains_key("TAILSCALE_IP"));
    }
}
