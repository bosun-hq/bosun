//! Official Claude Code (`claude`) `stream-json` adapter driver with 5-minute idle release,
//! transparent `--resume <session_id>`, live tool/diff events, rate-limit & context usage tracking,
//! and interactive `control_request` (`can_use_tool` / `AskUserQuestion`) mediation.

mod kept;
mod outcome;
mod plan;
mod policy;
mod steer;
mod subagents;
#[cfg(unix)]
pub(crate) mod terminal;
mod turn;
mod writing;

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, Mutex, Notify};
use tracing::debug;

use crate::approvals::{
    classify_approval_path, compute_bind_digest, compute_exact_action_key, compute_plan_bind,
    compute_question_bind, denied_project_component, permission_mode_str, plan_hash,
    plan_modes_for_ceiling, sha256_b64u, strictest_mode, ActionKind, ApprovalChoice,
    ApprovalPolicyAction, ApprovalScope, ApprovalType, McpActionRef, PendingApprovalDetails,
    PolicyEvalContext, QuestionAnswerEntry, QuestionDef, QuestionOptionDef, RuleEffect,
};
use crate::config::user_home;
use crate::protocol::{LimitWindowKind, PermissionMode, RuntimeId};
use crate::runtimes::billing::{claude_payer, BillingGate, Payer};
use crate::runtimes::agent_group::{AgentGroup, AgentGroupGuard};
use crate::runtimes::discovery::find_runtime_binary;
use crate::runtimes::codex::read_json_line;
use crate::thread_ops::{FailureClass, RunFailure};
use crate::usage_history::read_local_active_accounts_from_disk_filtered;
use crate::runtimes::{
    build_unified_diff, ensure_loopback_no_proxy, is_native_secret_prompt, merge_extra_env, model_effort_str, new_interaction_id,
    parse_shell_command_segments, scrubbed_base_env, unified_diff_hunk, AdapterError,
    AdapterFuture, McpFailures, RuntimeAdapter, RuntimeInteractionCtx, RuntimeSessionConfig,
    RuntimeSessionExtras, TurnEvent, TurnRequest, TurnResult,
};

const OUTPUT_LIMIT: usize = 64 * 1024;
/// How the CLI names Bosun in its transcripts.
const ENTRYPOINT: &str = "bosun";

/// The first version with `--effort`. An older one ends at once, because it knows no such option.
pub const CLAUDE_MINIMUM_VERSION: &str = "2.1.38";

/// Whether `version` is known to be too old. One that can't be read is not.
pub fn claude_is_outdated(version: &str) -> bool {
    let number = |version| crate::runtimes::agy::parse_semver_triple(version);
    number(version).is_some_and(|version| Some(version) < number(CLAUDE_MINIMUM_VERSION))
}

fn claude_config_dir() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| user_home().join(".claude"))
}

/// The key in the environment of this daemon. Claude Code gets it only after a person chose to pay with it.
pub(crate) fn environment_key() -> Option<String> {
    std::env::var("ANTHROPIC_API_KEY").ok().filter(|key| !key.trim().is_empty())
}

/// The account Claude Code is signed in to on this machine.
pub(crate) fn signed_in_account() -> Option<String> {
    read_local_active_accounts_from_disk_filtered(Some(&[RuntimeId::Claude])).remove(&RuntimeId::Claude)
}

/// Scrubbed launch environment for `claude`, matching `apps/bosund/src/adapters/claude/launch.ts`.
pub fn claude_launch_env() -> HashMap<String, String> {
    let mut env = scrubbed_base_env();
    env.remove("CLAUDE_CODE_PROJECT_DIR_NAME");
    env.insert("CLAUDE_CODE_ENTRYPOINT".to_owned(), ENTRYPOINT.to_owned());
    env.insert("DISABLE_TELEMETRY".to_owned(), "1".to_owned());
    env.insert("DISABLE_ERROR_REPORTING".to_owned(), "1".to_owned());
    ensure_loopback_no_proxy(&mut env);
    env
}

/// Scrubbed launch environment for `claude` merged with session `extra_env` (`BOSUN_*`, etc.).
pub fn claude_launch_env_with_extra(extra: &HashMap<String, String>) -> HashMap<String, String> {
    let mut env = claude_launch_env();
    merge_extra_env(&mut env, extra);
    env.insert("CLAUDE_CODE_ENTRYPOINT".to_owned(), ENTRYPOINT.to_owned());
    ensure_loopback_no_proxy(&mut env);
    env
}

/// Maps Bosun permission modes onto Claude CLI `--permission-mode` values.
pub fn claude_permission_flag(mode: PermissionMode) -> &'static str {
    match mode {
        // Bosun decides every call before Claude Code's own rules. `bypassPermissions` would skip
        // the person's deny rules, and Claude Code refuses it for root.
        PermissionMode::ReadOnly | PermissionMode::ApprovalRequired | PermissionMode::FullAccess => {
            "default"
        }
        PermissionMode::AutoEdit | PermissionMode::Auto => "acceptEdits",
    }
}

/// Tells Claude Code that the address and the key in its environment win over the person's settings files.
pub(crate) const MANAGED_PROVIDER: &str = "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST";

/// Claude Code's own mode in which its safety check decides instead of Bosun.
const REVIEWED_MODE: &str = "auto";

/// The first Claude Code that keeps this check after 16 February 2027. An earlier one then asks about everything
/// or refuses it, and may bill each check apart.
const FIRST_AUTO_REVIEW: (u64, u64, u64) = (2, 1, 345);

/// Whether the CLI that answered `initialize` can check calls itself. What it doesn't say counts as a no.
fn has_auto_review(hello: &Value) -> bool {
    let version = hello["claude_code_version"].as_str().and_then(crate::runtimes::agy::parse_semver_triple);
    hello["account"]["apiProvider"] == "firstParty" && version.is_some_and(|version| version >= FIRST_AUTO_REVIEW)
}

/// Whether requests go through a gateway, from Bosun's settings or the person's own. Few pass the check on, and
/// without it Claude Code refuses each call that needs one.
fn uses_gateway(env: &HashMap<String, String>, state: &Path, cwd: &Path) -> bool {
    if env.contains_key(MANAGED_PROVIDER) {
        // Claude Code then ignores an address in the settings files.
        return env.contains_key("ANTHROPIC_BASE_URL");
    }
    [state.join("settings.json"), cwd.join(".claude/settings.json"), cwd.join(".claude/settings.local.json")]
        .iter()
        .filter_map(|file| serde_json::from_slice::<Value>(&std::fs::read(file).ok()?).ok())
        .any(|settings| names_gateway(&settings))
}

/// Whether these settings send requests somewhere else than to Anthropic.
pub(super) fn names_gateway(settings: &Value) -> bool {
    settings["env"]["ANTHROPIC_BASE_URL"].as_str()
        .is_some_and(|url| !url.is_empty() && url.trim_end_matches('/') != "https://api.anthropic.com")
}

/// The person's own settings of Claude Code, or none when they can't be read. A test has none.
pub(super) fn own_settings() -> Value {
    if cfg!(test) {
        return json!({});
    }
    std::fs::read(claude_config_dir().join("settings.json")).ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_else(|| json!({}))
}

/// Claude Code refused a call because nothing checks calls in this session.
fn lacks_review(message: &Value) -> bool {
    message["type"] == "system"
        && message["subtype"] == "permission_denied"
        && message["decision_reason_code"] == "auto_mode_no_check_in_session"
}

fn set_mode_request(mode: &str) -> Value {
    json!({
        "type": "control_request",
        "request_id": new_interaction_id("mod"),
        "request": { "subtype": "set_permission_mode", "mode": mode },
    })
}

/// Builds the official `claude` `stream-json` CLI arguments, including `--resume` when resuming
/// after an idle release or daemon restart.
pub fn build_claude_args(config: &RuntimeSessionConfig) -> Vec<String> {
    let mut args = vec![
        "--print".to_owned(),
        "--verbose".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--input-format".to_owned(),
        "stream-json".to_owned(),
        "--include-partial-messages".to_owned(),
        "--permission-mode".to_owned(),
        claude_permission_flag(config.mode).to_owned(),
    ];
    if let Some(ref model) = config.model {
        args.push("--model".to_owned());
        args.push(model.clone());
    }
    if let Some(ref sid) = config.native_session_id {
        args.push("--resume".to_owned());
        args.push(sid.clone());
    }
    args
}

/// Builds Claude CLI arguments including `--effort` from `RuntimeSessionExtras` and optional
/// `--permission-prompt-tool stdio` when interactive tool approval mediation is enabled.
pub fn build_claude_args_with_extras(
    config: &RuntimeSessionConfig,
    extras: &RuntimeSessionExtras,
    interactive_permissions: bool,
) -> Vec<String> {
    let mut args = build_claude_args(config);
    if let Some(effort) = extras.effort {
        args.push("--effort".to_owned());
        args.push(model_effort_str(effort).to_owned());
    }
    // The CLI keeps the person's settings, but a hook of theirs must not answer for Bosun.
    // In plan mode the CLI must ask Bosun too, and not its own classifier.
    let mut settings =
        json!({ "apiKeyHelper": "", "disableAllHooks": true, "useAutoModeDuringPlan": false });
    if let Some(fast) = extras.fast {
        settings["fastMode"] = json!(fast);
    }
    args.push("--settings".to_owned());
    args.push(settings.to_string());
    if interactive_permissions {
        args.push("--permission-prompt-tool".to_owned());
        args.push("stdio".to_owned());
    }
    if let Some(ref mcp) = extras.task_mcp {
        let cfg = json!({
            "mcpServers": {
                (crate::task_mcp::TASK_MCP_NAME): {
                    "type": "http",
                    "url": mcp.url,
                    "headers": {
                        "Authorization": mcp.auth_header,
                    },
                    // Without it the CLI gives up after 60 seconds.
                    "timeout": crate::task_mcp::TASK_TOOL_TIMEOUT_SEC * 1000,
                }
            }
        });
        args.push("--mcp-config".to_owned());
        args.push(cfg.to_string());
        if !mcp.guidance.trim().is_empty() {
            args.push("--append-system-prompt".to_owned());
            args.push(mcp.guidance.clone());
        }
    }
    args
}

/// Classifies a Claude tool name into a Bosun tool kind matching `classifyTool` in
/// `apps/bosund/src/adapters/claude/map.ts`.
pub fn classify_claude_tool(name: &str) -> &'static str {
    match name {
        "Bash" => "command",
        "Edit" | "MultiEdit" | "Write" | "NotebookEdit" => "file_change",
        "TodoWrite" | "TaskCreate" | "TaskUpdate" | "TaskList" | "TaskGet" => "plan",
        "Agent" | "Task" => "subagent",
        "AskUserQuestion" => "question",
        "ExitPlanMode" => "plan_review",
        _ => "tool",
    }
}

/// Splits `mcp__<server>__<tool>` into `(server, tool)`, or `("claude", name)` for built-ins.
pub fn split_claude_tool_name(name: &str) -> (&str, &str) {
    if let Some(rest) = name.strip_prefix("mcp__") {
        if let Some((server, tool)) = rest.split_once("__") {
            if !server.is_empty() && !tool.is_empty() {
                return (server, tool);
            }
        }
    }
    ("claude", name)
}

fn display_path(raw_path: &str, cwd: &Path) -> String {
    let p = Path::new(raw_path);
    if p.is_absolute() {
        if let Ok(rel) = p.strip_prefix(cwd) {
            let s = rel.to_string_lossy();
            if !s.is_empty() {
                return s.into_owned();
            }
        }
    }
    raw_path.to_owned()
}

fn file_tool_path(input: &Value) -> Option<&str> {
    input
        .get("file_path")
        .or_else(|| input.get("notebook_path"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// Computes a unified diff preview for Claude file-editing tools (`Edit`, `MultiEdit`, `Write`, `NotebookEdit`).
pub fn compute_claude_file_diff(tool: &str, input: &Value, cwd: &Path) -> Option<String> {
    if classify_claude_tool(tool) != "file_change" {
        return None;
    }
    let raw_path = file_tool_path(input).unwrap_or("unknown");
    let shown = display_path(raw_path, cwd);
    match tool {
        "Edit" => {
            let old = input["old_string"].as_str().unwrap_or("");
            let new = input["new_string"].as_str().unwrap_or("");
            Some(build_unified_diff(&shown, "update", old, new))
        }
        "MultiEdit" => {
            let edits = input["edits"].as_array()?;
            let mut hunks = String::new();
            for edit in edits {
                let old = edit["old_string"].as_str().unwrap_or("");
                let new = edit["new_string"].as_str().unwrap_or("");
                hunks.push_str(&unified_diff_hunk(old, new));
            }
            Some(format!("--- a/{shown}\n+++ b/{shown}\n{hunks}"))
        }
        "Write" => {
            let content = input["content"].as_str().unwrap_or("");
            let kind = if Path::new(raw_path).exists() {
                "update"
            } else {
                "add"
            };
            Some(build_unified_diff(&shown, kind, "", content))
        }
        "NotebookEdit" => {
            let new = input["new_source"].as_str().unwrap_or("");
            Some(build_unified_diff(&shown, "update", "", new))
        }
        _ => None,
    }
}

/// The input of a file call with the `changes` its card shows from the start.
fn file_change_input(tool: &str, input: &Value, cwd: &Path) -> Value {
    let raw_path = file_tool_path(input).unwrap_or("");
    let kind = if tool == "Write" && !Path::new(raw_path).exists() { "add" } else { "update" };
    let mut diff = compute_claude_file_diff(tool, input, cwd).unwrap_or_default();
    let mut change = json!({ "path": display_path(raw_path, cwd), "kind": kind });
    if diff.len() > OUTPUT_LIMIT {
        let end = (0..=OUTPUT_LIMIT).rev().find(|&i| diff.is_char_boundary(i)).unwrap_or(0);
        diff.truncate(end);
        change["diffTruncated"] = json!(true);
    }
    change["diff"] = json!(diff);
    let mut input = input.clone();
    if let Some(fields) = input.as_object_mut() {
        fields.insert("changes".to_owned(), json!([change]));
    }
    input
}

/// The same `changes` for a card that asks first, with what would hide in the text made visible.
fn approval_changes(tool: &str, input: &Value, cwd: &Path) -> Option<Value> {
    if classify_claude_tool(tool) != "file_change" {
        return None;
    }
    let mut change = file_change_input(tool, input, cwd)["changes"][0].take();
    let kind = change["kind"].take();
    // The text is a diff for a new file too.
    change["kind"] = json!("update");
    let shown = crate::runtimes::approval_display::changes(&json!([change]), cwd)[0].take();
    change["additions"] = shown["additions"].clone();
    change["deletions"] = shown["deletions"].clone();
    change["path"] = json!(crate::runtimes::approval_display::visible(change["path"].as_str().unwrap_or("")));
    change["diff"] = shown.get("diff").cloned().unwrap_or_else(|| json!(""));
    change["kind"] = kind;
    Some(json!([change]))
}

/// Text of a `tool_result`. Blocks without text are named by their type.
fn tool_result_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return crate::tool_images::strip_data_image_uris(text);
    }
    let blocks = content.as_array().map(Vec::as_slice).unwrap_or_default();
    let parts: Vec<String> = blocks
        .iter()
        .filter_map(|block| match block["type"].as_str()? {
            "text" => Some(crate::tool_images::strip_data_image_uris(block["text"].as_str()?)),
            other => Some(format!("[{other}]")),
        })
        .filter(|part| !part.is_empty())
        .collect();
    parts.join("\n")
}

/// The file a tool was given names the image in its result.
pub(crate) fn image_name(input: &Value) -> Option<&str> {
    ["file_path", "path", "filename"].iter().find_map(|key| input[key].as_str())
}

/// What the engine records for a result: text, or the blocks when they hold an image to attach.
fn tool_output(name: &str, content: Value, structured: &Value) -> Value {
    if classify_claude_tool(name) == "command" {
        let text = tool_result_text(&content);
        let exit_code = text
            .strip_prefix("Exit code ")
            .and_then(|rest| rest.split('\n').next()?.trim().parse::<i64>().ok());
        let mut output = json!({ "output": text });
        let holds_image = |text: &str| text.contains("data:image/");
        if content.as_str().is_some_and(holds_image)
            || content.as_array().into_iter().flatten()
                .any(|b| b["type"] == "image" || b["text"].as_str().is_some_and(holds_image))
        {
            output["images"] = content;
        }
        if let Some(code) = exit_code {
            output["exitCode"] = json!(code);
        }
        if structured["interrupted"] == true {
            output["status"] = json!("interrupted");
        }
        return output;
    }
    let only_text = content
        .as_array()
        .is_some_and(|blocks| !blocks.is_empty() && blocks.iter().all(|b| b["type"] == "text"));
    if only_text && !name.starts_with("mcp__bosun__") {
        // Images written into the text are still in it: the engine attaches them.
        let blocks = content.as_array().into_iter().flatten();
        json!(blocks.filter_map(|b| b["text"].as_str()).filter(|t| !t.is_empty()).collect::<Vec<_>>().join("\n"))
    } else {
        content
    }
}

/// Parses Claude `AskUserQuestion` input into Bosun `QuestionDef` entries matching
/// `questionsFromInput` in `apps/bosund/src/adapters/claude/map.ts`.
pub fn parse_claude_questions(input: &Value) -> Vec<QuestionDef> {
    let Some(raw) = input.get("questions").and_then(Value::as_array) else {
        return Vec::new();
    };
    raw.iter()
        .enumerate()
        .map(|(i, q)| {
            let header = q
                .get("header")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let prompt = q
                .get("question")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let multi_select = q
                .get("multiSelect")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let options = q
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|o| {
                            let label = o.get("label").and_then(Value::as_str)?.to_owned();
                            let description = o
                                .get("description")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned);
                            let preview = o
                                .get("preview")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned);
                            Some(QuestionOptionDef {
                                label,
                                description,
                                recommended: false,
                                preview,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            QuestionDef {
                id: format!("q{}", i + 1),
                header,
                prompt,
                multi_select,
                allow_other: true,
                options,
            }
        })
        .collect()
}

/// Formats resolved Bosun question answers into Claude `AskUserQuestion` `updatedInput`
/// (`answers` keyed by question prompt text + optional `annotations`), matching `claudeAnswers`
/// in `apps/bosund/src/adapters/claude/map.ts`.
pub fn build_claude_question_updated_input(
    original_input: &Value,
    questions: &[QuestionDef],
    answer: &std::collections::BTreeMap<String, QuestionAnswerEntry>,
) -> Value {
    let mut answers_map = Map::new();
    let mut annotations_map = Map::new();

    for q in questions {
        if let Some(entry) = answer.get(&q.id) {
            let mut parts: Vec<String> = entry.selected.clone();
            if let Some(ref other) = entry.other {
                if !other.is_empty() {
                    parts.push(other.clone());
                }
            }
            answers_map.insert(q.prompt.clone(), Value::String(parts.join(", ")));
            if let Some(ref note) = entry.note {
                if !note.is_empty() {
                    annotations_map.insert(q.prompt.clone(), json!({ "notes": note }));
                }
            }
        }
    }

    let mut updated = original_input.as_object().cloned().unwrap_or_default();
    updated.insert("answers".to_owned(), Value::Object(answers_map));
    if !annotations_map.is_empty() {
        updated.insert("annotations".to_owned(), Value::Object(annotations_map));
    }
    Value::Object(updated)
}

fn parse_reset_ms(val: Option<&Value>) -> Option<i64> {
    let n = val?.as_f64().filter(|x| x.is_finite() && *x > 0.0)?;
    let ms = if n < 1_000_000_000_000.0 {
        (n * 1000.0).round() as i64
    } else {
        n.round() as i64
    };
    (ms > 0).then_some(ms)
}

fn map_claude_limit_window(rate_limit_type: Option<&str>) -> LimitWindowKind {
    match rate_limit_type.map(|s| s.to_ascii_lowercase()) {
        Some(ref s) if s == "five_hour" => LimitWindowKind::FiveHour,
        // `seven_day_opus` and the like are one model's window, not the account's.
        Some(ref s) if s == "seven_day" => LimitWindowKind::Weekly,
        _ => LimitWindowKind::Unknown,
    }
}

fn extract_claude_context_window(v: &Value, reported_model: Option<&str>) -> Option<u64> {
    if let Some(model_usage) = v.get("modelUsage").and_then(Value::as_object) {
        if let Some(model) = reported_model {
            if let Some(size) = model_usage
                .get(model)
                .and_then(|u| u.get("contextWindow").or_else(|| u.get("context_window")))
                .and_then(Value::as_u64)
                .filter(|&s| s > 0)
            {
                return Some(size);
            }
        }
        for entry in model_usage.values() {
            if let Some(size) = entry
                .get("contextWindow")
                .or_else(|| entry.get("context_window"))
                .and_then(Value::as_u64)
                .filter(|&s| s > 0)
            {
                return Some(size);
            }
        }
    }
    v.pointer("/usage/contextWindow")
        .or_else(|| v.pointer("/usage/context_window"))
        .or_else(|| v.get("contextWindow"))
        .or_else(|| v.get("context_window"))
        .and_then(Value::as_u64)
        .filter(|&s| s > 0)
}

/// Parsed event from one NDJSON line emitted by `claude --output-format stream-json`.
#[derive(Debug, Clone, PartialEq)]
pub enum ClaudeStreamLine {
    Init {
        session_id: String,
        model: Option<String>,
    },
    ApiRetry {
        attempt: u32,
        max_retries: Option<u32>,
        retry_delay_ms: Option<u64>,
        error_status: Option<u16>,
        error: Option<String>,
    },
    AssistantError {
        error: String,
        text: String,
    },
    TextDelta(String),
    AssistantText(String),
    ThinkingStart {
        index: usize,
    },
    ContentBlockStop {
        index: usize,
    },
    /// The model starts to write the input of a file call.
    FileCallStart {
        index: usize,
        call_id: String,
        name: String,
    },
    FileCallInput {
        index: usize,
        json: String,
    },
    ReasoningDelta(String),
    RedactedThinking,
    Compaction,
    ToolUse {
        call_id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        call_id: String,
        output: Value,
        is_error: bool,
    },
    ControlRequest {
        request_id: String,
        subtype: String,
        request: Value,
    },
    RateLimit {
        window: LimitWindowKind,
        remaining: Option<f64>,
        reset_at: Option<i64>,
        limited: bool,
    },
    ContextUsage {
        used: u64,
        size: u64,
    },
    Result {
        text: String,
        session_id: Option<String>,
        is_error: bool,
        input_tokens: u64,
        output_tokens: u64,
        cached_tokens: u64,
        cache_write_tokens: u64,
    },
    Ignored,
}

/// Parses one NDJSON line emitted by `claude --output-format stream-json` into all normalized
/// stream events contained in that frame (multi-block `assistant`/`user` messages, `control_request`,
/// `rate_limit_event`, `result` + `contextWindow`, etc.).
pub fn parse_claude_stream_events(line: &str) -> Vec<ClaudeStreamLine> {
    match serde_json::from_str::<Value>(line.trim()) {
        Ok(v) => parse_claude_message(&v),
        Err(_) => Vec::new(),
    }
}

fn parse_claude_message(v: &Value) -> Vec<ClaudeStreamLine> {
    let Some(msg_type) = v.get("type").and_then(Value::as_str) else {
        return Vec::new();
    };
    match msg_type {
        "system" => {
            match v.get("subtype").and_then(Value::as_str) {
                Some("init") => {
                    if let Some(sid) = v.get("session_id").and_then(Value::as_str) {
                        let model = v.get("model").and_then(Value::as_str).map(str::to_owned);
                        return vec![ClaudeStreamLine::Init {
                            session_id: sid.to_owned(),
                            model,
                        }];
                    }
                }
                Some("api_retry") => {
                    let attempt = v
                        .get("attempt")
                        .and_then(Value::as_u64)
                        .and_then(|n| u32::try_from(n).ok())
                        .unwrap_or(1);
                    let max_retries = v
                        .get("max_retries")
                        .and_then(Value::as_u64)
                        .and_then(|n| u32::try_from(n).ok());
                    let retry_delay_ms = v.get("retry_delay_ms").and_then(Value::as_u64);
                    let error_status = v
                        .get("error_status")
                        .and_then(Value::as_u64)
                        .and_then(|n| u16::try_from(n).ok());
                    let error = v.get("error").and_then(Value::as_str).map(str::to_owned);
                    return vec![ClaudeStreamLine::ApiRetry {
                        attempt,
                        max_retries,
                        retry_delay_ms,
                        error_status,
                        error,
                    }];
                }
                Some("compact_boundary") => {
                    return vec![ClaudeStreamLine::Compaction];
                }
                _ => {}
            }
            vec![ClaudeStreamLine::Ignored]
        }
        "stream_event" => {
            let Some(event) = v.get("event") else {
                return vec![ClaudeStreamLine::Ignored];
            };
            match event.get("type").and_then(Value::as_str) {
                Some("content_block_start") => {
                    let index = event.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let block_type = event
                        .pointer("/content_block/type")
                        .and_then(Value::as_str);
                    if matches!(block_type, Some("thinking" | "redacted_thinking")) {
                        vec![ClaudeStreamLine::ThinkingStart { index }]
                    } else if block_type == Some("tool_use") {
                        let block = &event["content_block"];
                        match (block["id"].as_str(), block["name"].as_str()) {
                            (Some(id), Some(name)) if classify_claude_tool(name) == "file_change" => {
                                vec![ClaudeStreamLine::FileCallStart { index, call_id: id.into(), name: name.into() }]
                            }
                            _ => vec![ClaudeStreamLine::Ignored],
                        }
                    } else {
                        vec![ClaudeStreamLine::Ignored]
                    }
                }
                Some("content_block_stop") => {
                    let index = event.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                    vec![ClaudeStreamLine::ContentBlockStop { index }]
                }
                _ => {
                    let Some(delta) = event.get("delta") else {
                        return vec![ClaudeStreamLine::Ignored];
                    };
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => delta
                            .get("text")
                            .and_then(Value::as_str)
                            .map(|t| vec![ClaudeStreamLine::TextDelta(t.to_owned())])
                            .unwrap_or_else(|| vec![ClaudeStreamLine::Ignored]),
                        Some("thinking_delta") => delta
                            .get("thinking")
                            .and_then(Value::as_str)
                            .map(|t| vec![ClaudeStreamLine::ReasoningDelta(t.to_owned())])
                            .unwrap_or_else(|| vec![ClaudeStreamLine::Ignored]),
                        Some("input_json_delta") => {
                            let index = event.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                            let json = delta["partial_json"].as_str().unwrap_or("").to_owned();
                            vec![ClaudeStreamLine::FileCallInput { index, json }]
                        }
                        _ => vec![ClaudeStreamLine::Ignored],
                    }
                }
            }
        }
        "assistant" => {
            if let Some(err_code) = v
                .get("error")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let mut err_text = String::new();
                if let Some(content) = v.pointer("/message/content").and_then(Value::as_array) {
                    for block in content {
                        if block.get("type").and_then(Value::as_str) == Some("text") {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    if !err_text.is_empty() {
                                        err_text.push('\n');
                                    }
                                    err_text.push_str(t);
                                }
                            }
                        }
                    }
                }
                return vec![ClaudeStreamLine::AssistantError {
                    error: err_code.to_owned(),
                    text: err_text,
                }];
            }
            let mut events = Vec::new();
            if let Some(content) = v.pointer("/message/content").and_then(Value::as_array) {
                for (idx, block) in content.iter().enumerate() {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    events.push(ClaudeStreamLine::AssistantText(t.to_owned()));
                                }
                            }
                        }
                        Some("thinking") => {
                            if let Some(t) = block.get("thinking").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    events.push(ClaudeStreamLine::ReasoningDelta(t.to_owned()));
                                }
                            }
                        }
                        Some("redacted_thinking") => {
                            events.push(ClaudeStreamLine::RedactedThinking);
                        }
                        Some("tool_use") => {
                            let call_id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("toolu_{idx}"));
                            let name = block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_owned();
                            let input = block.get("input").cloned().unwrap_or(Value::Null);
                            events.push(ClaudeStreamLine::ToolUse {
                                call_id,
                                name,
                                input,
                            });
                        }
                        _ => {}
                    }
                }
            }
            if events.is_empty() {
                vec![ClaudeStreamLine::Ignored]
            } else {
                events
            }
        }
        "user" => {
            let mut events = Vec::new();
            if let Some(content) = v.pointer("/message/content").and_then(Value::as_array) {
                for block in content {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let call_id = block
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        let is_error = block
                            .get("is_error")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let output = block.get("content").cloned().unwrap_or(Value::Null);
                        events.push(ClaudeStreamLine::ToolResult {
                            call_id,
                            output,
                            is_error,
                        });
                    }
                }
            }
            if events.is_empty() {
                vec![ClaudeStreamLine::Ignored]
            } else {
                events
            }
        }
        "control_request" => {
            let request_id = v
                .get("request_id")
                .or_else(|| v.get("requestId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let request = v.get("request").cloned().unwrap_or(Value::Null);
            let subtype = request
                .get("subtype")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if request_id.is_empty() || subtype.is_empty() {
                vec![ClaudeStreamLine::Ignored]
            } else {
                vec![ClaudeStreamLine::ControlRequest {
                    request_id,
                    subtype,
                    request,
                }]
            }
        }
        "rate_limit_event" => {
            let Some(info) = v.get("rate_limit_info") else {
                return vec![ClaudeStreamLine::Ignored];
            };
            let rate_limit_type = info
                .get("rateLimitType")
                .or_else(|| info.get("rate_limit_type"))
                .and_then(Value::as_str);
            let window = map_claude_limit_window(rate_limit_type);
            let remaining = info
                .get("utilization")
                .and_then(Value::as_f64)
                .filter(|u| u.is_finite() && *u >= 0.0)
                .map(|u| (1.0 - u.min(1.0)).clamp(0.0, 1.0));
            let reset_at = if window == LimitWindowKind::Unknown {
                None
            } else {
                parse_reset_ms(info.get("resetsAt").or_else(|| info.get("resets_at")))
            };
            let limited = info.get("status").and_then(Value::as_str) == Some("rejected");
            if window == LimitWindowKind::Unknown && !limited {
                return vec![ClaudeStreamLine::Ignored];
            }
            vec![ClaudeStreamLine::RateLimit {
                window,
                remaining: if window == LimitWindowKind::Unknown { None } else { remaining },
                reset_at,
                limited,
            }]
        }
        "result" => {
            let text = v
                .get("result")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let session_id = v
                .get("session_id")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let is_error = v.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let usage = v.get("usage");
            let input_tokens = usage
                .and_then(|u| u.get("input_tokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let output_tokens = usage
                .and_then(|u| u.get("output_tokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let cached_tokens = usage
                .and_then(|u| u.get("cache_read_input_tokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let cache_creation_tokens = usage
                .and_then(|u| u.get("cache_creation_input_tokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let mut out = vec![ClaudeStreamLine::Result {
                text,
                session_id,
                is_error,
                input_tokens,
                output_tokens,
                cached_tokens,
                cache_write_tokens: cache_creation_tokens,
            }];
            if let Some(size) = extract_claude_context_window(v, None) {
                let used = input_tokens
                    .saturating_add(cached_tokens)
                    .saturating_add(cache_creation_tokens);
                out.push(ClaudeStreamLine::ContextUsage { used, size });
            }
            out
        }
        _ => vec![ClaudeStreamLine::Ignored],
    }
}

/// Convenience parser returning the primary event from one Claude stream-json NDJSON line.
pub fn parse_claude_stream_line(line: &str) -> Option<ClaudeStreamLine> {
    parse_claude_stream_events(line).into_iter().next()
}

fn build_claude_control_allow(
    request_id: &str,
    updated_input: Value,
    tool_use_id: Option<&str>,
) -> Value {
    let mut inner = Map::new();
    inner.insert("behavior".to_owned(), json!("allow"));
    inner.insert("updatedInput".to_owned(), updated_input);
    if let Some(id) = tool_use_id {
        inner.insert("toolUseID".to_owned(), json!(id));
    }
    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": Value::Object(inner),
        }
    })
}

fn build_claude_control_deny(
    request_id: &str,
    message: &str,
    interrupt: bool,
    tool_use_id: Option<&str>,
) -> Value {
    let mut inner = Map::new();
    inner.insert("behavior".to_owned(), json!("deny"));
    inner.insert("message".to_owned(), json!(message));
    if interrupt {
        inner.insert("interrupt".to_owned(), json!(true));
    }
    if let Some(id) = tool_use_id {
        inner.insert("toolUseID".to_owned(), json!(id));
    }
    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": Value::Object(inner),
        }
    })
}

fn report_declined(events: Option<&mpsc::UnboundedSender<TurnEvent>>, tool_use_id: &Value) {
    if let (Some(tx), Some(id)) = (events, tool_use_id.as_str()) {
        let _ = tx.send(TurnEvent::ToolCallDeclined { call_id: id.to_owned() });
    }
}

async fn answer_claude<W: AsyncWrite + Unpin>(
    stdin: &Arc<Mutex<W>>,
    events: Option<&mpsc::UnboundedSender<TurnEvent>>,
    reply: &Value,
) {
    let answer = &reply["response"]["response"];
    if answer["behavior"] == "deny" {
        report_declined(events, &answer["toolUseID"]);
    }
    write_claude_stdin(stdin, reply).await;
}

async fn write_claude_stdin<W: AsyncWrite + Unpin>(stdin: &Arc<Mutex<W>>, payload: &Value) {
    let mut guard = stdin.lock().await;
    let _ = guard.write_all(format!("{payload}\n").as_bytes()).await;
    let _ = guard.flush().await;
}

fn extract_plan_markdown(input: &Value) -> Option<String> {
    if let Some(plan) = input
        .get("plan")
        .or_else(|| input.get("markdown"))
        .and_then(Value::as_str)
    {
        if !plan.trim().is_empty() {
            return Some(plan.to_owned());
        }
    }
    if let Some(steps) = input.get("steps").and_then(Value::as_array) {
        let rendered: Vec<String> = steps
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .enumerate()
            .map(|(idx, s)| format!("{}. {}", idx + 1, s))
            .collect();
        if !rendered.is_empty() {
            return Some(rendered.join("\n"));
        }
    }
    None
}

fn build_updated_plan_input(
    original_input: &Value,
    res: &crate::approvals::ApprovalResolution,
) -> Value {
    let mut obj = original_input
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(steps) = &res.plan_steps {
        obj.insert("planSteps".to_owned(), json!(steps));
        let mut rendered = steps
            .iter()
            .enumerate()
            .map(|(idx, step)| format!("{}. {}", idx + 1, step))
            .collect::<Vec<_>>()
            .join("\n");
        if let Some(decisions) = &res.plan_decisions {
            if !decisions.is_empty() {
                rendered.push_str("\n\nSelected decisions:\n");
                for (k, v) in decisions {
                    rendered.push_str(&format!("- {k}: {v}\n"));
                }
            }
        }
        obj.insert("plan".to_owned(), Value::String(rendered));
    }
    if let Some(decisions) = &res.plan_decisions {
        obj.insert("planDecisions".to_owned(), json!(decisions));
    }
    if let Some(eff_mode) = res.effective_mode {
        obj.insert(
            "mode".to_owned(),
            Value::String(permission_mode_str(eff_mode).to_owned()),
        );
    }
    if let Some(fb) = &res.feedback {
        if !fb.trim().is_empty() {
            obj.insert("feedback".to_owned(), Value::String(fb.clone()));
        }
    }
    Value::Object(obj)
}

/// Whether an absolute path names a regular file that really is inside `dir`, which is already resolved.
fn is_file_in(raw_path: &str, dir: &Path) -> bool {
    let path = Path::new(raw_path);
    path.is_absolute() && std::fs::canonicalize(path).is_ok_and(|real| real.starts_with(dir) && real.is_file())
}

fn build_claude_policy_and_binding(
    tool_name: &str,
    input: &Value,
    cwd: &Path,
    project_root: &Path,
    project_id: Option<&str>,
    attachments: Option<&Path>,
) -> (
    ApprovalPolicyAction,
    ApprovalType,
    Value,
    String,
    Value,
    Option<String>,
) {
    let cwd_str = cwd.to_string_lossy().into_owned();
    let kind = classify_claude_tool(tool_name);
    let (server, split_name) = split_claude_tool_name(tool_name);

    let (mut policy_action, approval_type, action, summary, mut detail) = match kind {
        "command" => {
            let cmd = input["command"].as_str().unwrap_or("");
            let mut options = Map::new();
            if let Some(obj) = input.as_object() {
                for (k, v) in obj {
                    if k != "command" && k != "description" {
                        options.insert(k.clone(), v.clone());
                    }
                }
            }
            let place = crate::runtimes::risky_command::Place { cwd, project: project_root };
            let action = json!({
                "command": { "shell": cmd },
                "cwd": cwd_str,
                "options": Value::Object(options),
            });
            let pa = ApprovalPolicyAction {
                kind: Some(ActionKind::Command),
                tool: "Bash".to_owned(),
                shell_segments: parse_shell_command_segments(cmd),
                needs_person: crate::runtimes::risky_command::needs_person(cmd, &place),
                ..Default::default()
            };
            let summary = if cmd.is_empty() {
                "Bash".to_owned()
            } else {
                cmd.chars().take(200).collect()
            };
            let detail = json!({
                "command": { "shell": cmd },
                "cwd": cwd_str,
                "input": input,
                "effects": crate::runtimes::risky_command::card_effects(&json!(cmd), &place),
            });
            (pa, ApprovalType::Command, action, summary, detail)
        }
        "file_change" => {
            let raw_path = file_tool_path(input).unwrap_or("");
            let cls = classify_approval_path(project_root, raw_path);
            let temporary = cls.outside_project && crate::runtimes::risky_command::is_temporary(raw_path);
            let is_create = tool_name == "Write" && !raw_path.is_empty() && !Path::new(raw_path).exists();
            let action_kind = if is_create {
                ActionKind::Create
            } else {
                ActionKind::Edit
            };
            let diff = compute_claude_file_diff(tool_name, input, cwd).unwrap_or_default();
            let change_kind = if is_create { "add" } else { "update" };
            let action = json!({
                "tool": tool_name,
                "changes": [{
                    "path": raw_path,
                    "kind": change_kind,
                    "diffSha256": sha256_b64u(&diff),
                }],
                "grantRoot": cwd_str,
                "options": policy::file_options(tool_name, input).unwrap_or(Value::Null),
            });
            let pa = ApprovalPolicyAction {
                kind: Some(action_kind),
                tool: tool_name.to_owned(),
                paths: cls.canonical.into_iter().collect(),
                lexical_paths: cls.lexical.into_iter().collect(),
                outside_project: cls.outside_project,
                path_targets_unknown: !cls.resolved,
                protected_edit: cls.protected_path || (!temporary && cls.regular_file_or_new != Some(true)),
                temporary,
                ..Default::default()
            };
            let summary = format!("{tool_name} {}", display_path(raw_path, cwd));
            let detail = json!({
                "tool": tool_name,
                "path": display_path(raw_path, cwd),
                "diff": diff,
                "input": input,
            });
            (pa, ApprovalType::FileChange, action, summary, detail)
        }
        _ if server != "claude" => {
            let pa = ApprovalPolicyAction::mcp(server, split_name, false);
            let action = json!({
                "server": server,
                "name": split_name,
                "input": input,
            });
            let summary = format!("{server}:{split_name}");
            let detail = json!({
                "server": server,
                "name": split_name,
                "input": input,
            });
            (
                ApprovalPolicyAction {
                    tool: tool_name.to_owned(),
                    mcp: Some(McpActionRef {
                        server: server.to_owned(),
                        tool: split_name.to_owned(),
                    }),
                    ..pa
                },
                ApprovalType::Tool,
                action,
                summary,
                detail,
            )
        }
        _ if matches!(tool_name, "Read" | "Glob" | "Grep" | "LS") => {
            let raw_path = input
                .get("file_path")
                .or_else(|| input.get("path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let cls = if raw_path.is_empty() {
                None
            } else {
                Some(classify_approval_path(project_root, raw_path))
            };
            let denied = cls.as_ref().is_some_and(|c| {
                c.canonical
                    .as_deref()
                    .is_some_and(|p| p.split('/').any(denied_project_component))
                    || c.lexical
                        .as_deref()
                        .is_some_and(|p| p.split('/').any(denied_project_component))
            }) || crate::runtimes::risky_command::is_credential_file(&project_root.join(raw_path));
            // The person gave this conversation the file by attaching it, so reading it needs no question.
            let attached = matches!(tool_name, "Read" | "Grep") && attachments.is_some_and(|dir| is_file_in(raw_path, dir));
            let outside = !attached && cls.as_ref().is_some_and(|c| c.outside_project);
            let confined_read = attached || !denied
                && !outside
                && (raw_path.is_empty()
                    || cls
                        .as_ref()
                        .is_some_and(|c| c.resolved && c.canonical.is_some()))
                // A search through a folder can print files a person must allow first.
                && (tool_name != "Grep" || Path::new(raw_path).is_file());
            let pa = ApprovalPolicyAction {
                kind: Some(if confined_read {
                    ActionKind::Read
                } else {
                    ActionKind::Unknown
                }),
                tool: tool_name.to_owned(),
                paths: cls
                    .as_ref()
                    .and_then(|c| c.canonical.clone())
                    .into_iter()
                    .collect(),
                lexical_paths: cls
                    .as_ref()
                    .and_then(|c| c.lexical.clone())
                    .into_iter()
                    .collect(),
                outside_project: outside,
                path_targets_unknown: !confined_read,
                needs_person: denied || crate::runtimes::risky_command::is_credential(raw_path),
                ..Default::default()
            };
            let action = json!({
                "server": "claude",
                "name": tool_name,
                "input": input,
            });
            let summary = if raw_path.is_empty() {
                tool_name.to_owned()
            } else {
                format!("{tool_name} {}", display_path(raw_path, cwd))
            };
            let detail = json!({
                "tool": tool_name,
                "path": raw_path,
                "input": input,
            });
            (pa, ApprovalType::Tool, action, summary, detail)
        }
        _ => {
            let pa = ApprovalPolicyAction {
                kind: Some(ActionKind::Unknown),
                tool: tool_name.to_owned(),
                ..Default::default()
            };
            let action = json!({
                "server": "claude",
                "name": tool_name,
                "input": input,
            });
            let detail = json!({
                "tool": tool_name,
                "input": input,
            });
            (pa, ApprovalType::Tool, action, tool_name.to_owned(), detail)
        }
    };

    // How long Claude waits for a command is its own guess each time, not part of what the command does.
    let mut same_action = action.clone();
    if let Some(options) = same_action.get_mut("options").and_then(Value::as_object_mut) {
        options.remove("timeout");
    }
    let exact_key = compute_exact_action_key(
        project_id,
        Some(&cwd_str),
        Some("claude"),
        approval_type,
        &same_action,
    )
    .ok();
    policy_action.exact_action_key = exact_key.clone();
    if let Some(obj) = detail.as_object_mut() {
        obj.insert("action".to_owned(), action.clone());
    }
    (policy_action, approval_type, action, summary, detail, exact_key)
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_claude_control_request<W: AsyncWrite + Unpin>(
    request_id: String,
    subtype: String,
    request: Value,
    thread_id: String,
    cwd: PathBuf,
    fallback_mode: PermissionMode,
    runtime_gen: String,
    stdin: Arc<Mutex<W>>,
    events_tx: Option<mpsc::UnboundedSender<TurnEvent>>,
    interaction_ctx: Option<RuntimeInteractionCtx>,
    has_task_mcp: bool,
) {
    let (_open, withdrawn) = oneshot::channel();
    answer_control_request(
        request_id, subtype, request, thread_id, cwd, fallback_mode, runtime_gen, stdin, events_tx,
        interaction_ctx, has_task_mcp, policy::Checks::default(), Arc::default(), withdrawn,
    )
    .await;
}

fn notify_native_secret(events: Option<&mpsc::UnboundedSender<TurnEvent>>) {
    if let Some(tx) = events {
        let _ = tx.send(TurnEvent::Notice {
            level: "warning".to_owned(),
            code: "native_secret_unsupported".to_owned(),
            text: "Ask for credentials through Bosun's request_secret tool.".to_owned(),
        });
    }
}

/// `withdrawn` fires when Claude Code no longer waits for the answer.
#[allow(clippy::too_many_arguments)]
async fn answer_control_request<W: AsyncWrite + Unpin>(
    request_id: String,
    subtype: String,
    request: Value,
    thread_id: String,
    cwd: PathBuf,
    fallback_mode: PermissionMode,
    runtime_gen: String,
    stdin: Arc<Mutex<W>>,
    events_tx: Option<mpsc::UnboundedSender<TurnEvent>>,
    interaction_ctx: Option<RuntimeInteractionCtx>,
    has_task_mcp: bool,
    checks: policy::Checks,
    unreviewed: Arc<AtomicBool>,
    withdrawn: oneshot::Receiver<()>,
) {
    if subtype == "hook_callback" {
        let answer = match &interaction_ctx {
            Some(ctx) => policy::pre_tool_use(
                ctx, &thread_id, &cwd, &runtime_gen, has_task_mcp, &checks, &request["input"],
            ),
            None => json!({}),
        };
        if answer["hookSpecificOutput"]["permissionDecision"] == "deny" {
            report_declined(events_tx.as_ref(), &request["input"]["tool_use_id"]);
        }
        let reply = json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": request_id, "response": answer },
        });
        answer_claude(&stdin, events_tx.as_ref(), &reply).await;
        return;
    }
    if subtype == "elicitation" {
        if is_native_secret_prompt(&request["requested_schema"]) {
            notify_native_secret(events_tx.as_ref());
        }
        let reply = json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": request_id, "response": { "action": "cancel" } },
        });
        answer_claude(&stdin, events_tx.as_ref(), &reply).await;
        return;
    }
    if subtype != "can_use_tool" {
        let ack = json!({
            "type": "control_response",
            "response": {
                "subtype": "error",
                "request_id": request_id,
                "error": format!("Unsupported control request subtype: {subtype}"),
            }
        });
        answer_claude(&stdin, events_tx.as_ref(), &ack).await;
        return;
    }

    let tool_name = request
        .get("tool_name")
        .or_else(|| request.get("toolName"))
        .and_then(Value::as_str)
        .unwrap_or("tool")
        .to_owned();
    let input = request.get("input").cloned().unwrap_or_else(|| json!({}));
    let tool_use_id = request
        .get("tool_use_id")
        .or_else(|| request.get("toolUseId"))
        .or_else(|| request.get("toolUseID"))
        .and_then(Value::as_str)
        .map(str::to_owned);

    // 0. Authenticated Bosun Task MCP tools (`mcp__bosun__*`) enforce their own read_only /
    // child_cannot_spawn / once-only signed `Bosun 子任务授权` broker inside `task_mcp`
    // (matching `isTaskMcpTool` in `apps/bosund/src/adapters/claude/adapter.ts`).
    if has_task_mcp {
        let (server, split_name) = split_claude_tool_name(&tool_name);
        if server == crate::task_mcp::TASK_MCP_NAME
            && crate::task_mcp::is_bosun_task_tool(split_name)
        {
            let allow = build_claude_control_allow(&request_id, input, tool_use_id.as_deref());
            answer_claude(&stdin, events_tx.as_ref(), &allow).await;
            return;
        }
    }

    // 1. AskUserQuestion -> QuestionRequested / InteractionBroker::register_question
    if classify_claude_tool(&tool_name) == "question" {
        if is_native_secret_prompt(&input) {
            let deny = build_claude_control_deny(
                &request_id,
                "Use Bosun's request_secret tool for credentials.",
                false,
                tool_use_id.as_deref(),
            );
            answer_claude(&stdin, events_tx.as_ref(), &deny).await;
            notify_native_secret(events_tx.as_ref());
            return;
        }
        let questions = parse_claude_questions(&input);
        let Some(ctx) = interaction_ctx else {
            let deny = build_claude_control_deny(
                &request_id,
                "Interactive question broker is unavailable.",
                false,
                tool_use_id.as_deref(),
            );
            answer_claude(&stdin, events_tx.as_ref(), &deny).await;
            return;
        };
        let q_req_id = new_interaction_id("qst");
        let item_id = new_interaction_id("itm");
        let questions_val = serde_json::to_value(&questions).unwrap_or_else(|_| json!([]));
        let bind = compute_question_bind(&q_req_id, &questions_val, &runtime_gen)
            .unwrap_or_else(|_| sha256_b64u(&q_req_id));

        let question_thread = thread_id.clone();
        let rx = ctx.broker.register_question(
            thread_id,
            item_id.clone(),
            q_req_id.clone(),
            bind.clone(),
            questions.clone(),
            true,
        );
        if let Some(ref tx) = events_tx {
            let _ = tx.send(TurnEvent::QuestionRequested {
                item_id: item_id.clone(),
                request_id: q_req_id.clone(),
                bind,
                questions: questions_val,
            });
        }
        let answer = tokio::select! {
            answer = rx => answer,
            Ok(()) = withdrawn => {
                ctx.broker.cancel_question(&question_thread, &q_req_id);
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(TurnEvent::QuestionResolved { item_id, request_id: q_req_id, declined: true, resolution: None });
                }
                return;
            }
        };
        let reply = match answer {
            Ok(res) if !res.decline && !res.cancelled => {
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(TurnEvent::QuestionResolved {
                        item_id,
                        request_id: q_req_id,
                        declined: false,
                        resolution: Some(res.clone()),
                    });
                }
                let updated = build_claude_question_updated_input(&input, &questions, &res.answer);
                build_claude_control_allow(&request_id, updated, tool_use_id.as_deref())
            }
            answer => {
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(TurnEvent::QuestionResolved {
                        item_id,
                        request_id: q_req_id,
                        declined: true,
                        resolution: answer.ok(),
                    });
                }
                build_claude_control_deny(
                    &request_id,
                    "The user declined the question.",
                    false,
                    tool_use_id.as_deref(),
                )
            }
        };
        answer_claude(&stdin, events_tx.as_ref(), &reply).await;
        return;
    }

    // 1a. ExitPlanMode -> plan_review / InteractionBroker with planHash + plan_modes binding
    if classify_claude_tool(&tool_name) == "plan_review" {
        let Some(ctx) = interaction_ctx else {
            let deny = build_claude_control_deny(
                &request_id,
                "Interactive plan review broker is unavailable.",
                false,
                tool_use_id.as_deref(),
            );
            answer_claude(&stdin, events_tx.as_ref(), &deny).await;
            return;
        };
        let markdown = match extract_plan_markdown(&input) {
            Some(plan) if plan.len() <= MAX_PLAN_BYTES => plan,
            unreadable => {
                let (code, text) = if unreadable.is_some() {
                    ("record_too_large", "The plan is too large to display in full. Submit a shorter plan for review.")
                } else {
                    ("plan_unavailable", "Bosun could not read this session’s plan. Write a readable plan and submit it again.")
                };
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(TurnEvent::Notice {
                        level: "warning".to_owned(),
                        code: code.to_owned(),
                        text: text.to_owned(),
                    });
                }
                let deny = build_claude_control_deny(&request_id, text, false, tool_use_id.as_deref());
                answer_claude(&stdin, events_tx.as_ref(), &deny).await;
                return;
            }
        };
        let p_hash = plan_hash(&markdown);
        let live_mode = ctx
            .permissions
            .thread_mode(&thread_id)
            .unwrap_or(ctx.mode);
        let cap = ctx.permissions.mode_cap();
        let plan_ceiling = if live_mode == PermissionMode::FullAccess {
            cap
        } else {
            strictest_mode(cap, PermissionMode::AutoEdit)
        };
        let plan_modes = plan_modes_for_ceiling(plan_ceiling);
        let mode_strings: Vec<String> = plan_modes
            .iter()
            .map(|m| permission_mode_str(*m).to_owned())
            .collect();
        let apr_id = new_interaction_id("pln");
        let item_id = new_interaction_id("itm");
        let bind = compute_plan_bind(&apr_id, &p_hash, &mode_strings, &runtime_gen)
            .unwrap_or_else(|_| sha256_b64u(&apr_id));
        let title = input
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let decisions = input.get("decisions").cloned();
        let native = json!({
            "provider": "claude",
            "thread": thread_id,
            "item": tool_use_id,
            "requestId": request_id,
        });
        let mut action_obj = Map::new();
        action_obj.insert("markdown".to_owned(), Value::String(markdown.clone()));
        action_obj.insert(
            "currentMode".to_owned(),
            Value::String(permission_mode_str(live_mode).to_owned()),
        );
        if let Some(ref t) = title {
            action_obj.insert("title".to_owned(), Value::String(t.clone()));
        }
        if let Some(ref d) = decisions {
            action_obj.insert("decisions".to_owned(), d.clone());
        }
        let details = PendingApprovalDetails {
            item_id: item_id.clone(),
            run_id: None,
            approval_type: ApprovalType::Tool,
            action_kind: None,
            tool: Some(tool_name.clone()),
            action: Value::Object(action_obj),
            choices: vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline],
            scopes: vec![ApprovalScope::Once],
            native,
            runtime_gen: runtime_gen.clone(),
            project: ctx.project_id.clone(),
            workspace: Some(cwd.to_string_lossy().into_owned()),
            runtime: Some("claude".to_owned()),
            reason: request
                .get("decision_reason")
                .or_else(|| request.get("description"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            title: title.clone(),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            path: None,
            command: None,
            changes: None,
            plan_hash: Some(p_hash.clone()),
            plan_modes: plan_modes.clone(),
            exact_action_key: None,
            profile: None,
        };
        let rx = ctx.broker.register_approval(
            thread_id.clone(),
            apr_id.clone(),
            bind.clone(),
            details,
        );
        if let Some(ref tx) = events_tx {
            let mut detail_obj = Map::new();
            detail_obj.insert("markdown".to_owned(), Value::String(markdown));
            detail_obj.insert("planHash".to_owned(), Value::String(p_hash));
            detail_obj.insert("modes".to_owned(), json!(mode_strings));
            detail_obj.insert(
                "currentMode".to_owned(),
                Value::String(permission_mode_str(live_mode).to_owned()),
            );
            detail_obj.insert("runtimeGen".to_owned(), Value::String(runtime_gen));
            if let Some(ref t) = title {
                detail_obj.insert("title".to_owned(), Value::String(t.clone()));
            }
            if let Some(ref d) = decisions {
                detail_obj.insert("decisions".to_owned(), d.clone());
            }
            let _ = tx.send(TurnEvent::ApprovalRequested {
                item_id: item_id.clone(),
                request_id: apr_id.clone(),
                bind,
                approval_type: "plan_review".to_owned(),
                tool: tool_name,
                summary: title.unwrap_or_else(|| "Plan review".to_owned()),
                detail: Value::Object(detail_obj),
            });
        }
        let answer = await_approval(rx, withdrawn, &ctx, &thread_id, &apr_id).await;
        let reply = match answer {
            Ok(res) if res.decision == ApprovalChoice::ApproveOnce && !res.cancelled => {
                if let Some(eff_mode) = res.effective_mode {
                    ctx.permissions.set_thread_mode(&thread_id, eff_mode);
                }
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(TurnEvent::ApprovalResolved {
                        item_id,
                        request_id: apr_id,
                        decision: res.decision.as_str().to_owned(),
                    });
                }
                let updated = build_updated_plan_input(&input, &res);
                let mut allow =
                    build_claude_control_allow(&request_id, updated, tool_use_id.as_deref());
                // Leaves plan mode in the mode the person chose.
                allow["response"]["response"]["updatedPermissions"] = json!([{
                    "type": "setMode",
                    "mode": native_mode(res.effective_mode.unwrap_or(live_mode), &unreviewed),
                    "destination": "session",
                }]);
                allow
            }
            Ok(res) => {
                let cancelled = res.cancelled || res.decision == ApprovalChoice::Cancel;
                let decision_str = if cancelled { "cancelled" } else { "decline" };
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(TurnEvent::ApprovalResolved {
                        item_id,
                        request_id: apr_id,
                        decision: decision_str.to_owned(),
                    });
                }
                let msg = match res.feedback.as_deref().filter(|s| !cancelled && !s.trim().is_empty()) {
                    Some(feedback) => {
                        if let Some(ref tx) = events_tx {
                            let _ = tx.send(TurnEvent::Item {
                                item: new_interaction_id("itm"),
                                kind: "user_message".to_owned(),
                                status: "completed".to_owned(),
                                data: json!({ "text": feedback, "origin": "user", "from": res.by, "delivery": "steer" }),
                                native: None,
                                images: Vec::new(),
                            });
                        }
                        format!("The user declined the plan and asked for changes: {feedback}")
                    }
                    None => "The user declined the plan. Keep planning.".to_owned(),
                };
                build_claude_control_deny(&request_id, &msg, cancelled, tool_use_id.as_deref())
            }
            Err(_) => {
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(TurnEvent::ApprovalResolved {
                        item_id,
                        request_id: apr_id,
                        decision: "cancelled".to_owned(),
                    });
                }
                build_claude_control_deny(
                    &request_id,
                    "The plan review was cancelled.",
                    true,
                    tool_use_id.as_deref(),
                )
            }
        };
        answer_claude(&stdin, events_tx.as_ref(), &reply).await;
        return;
    }

    // 1b. Bosun's own embedded loopback Task MCP server (`mcp__bosun__<tool>`).
    // `task_mcp.rs` enforces Bosun's authoritative signed policy + scope approval gate.
    // Do NOT stack a redundant Claude-layer approval card on top of `task_mcp.rs`!
    if let Some(bosun_tool) = tool_name.strip_prefix("mcp__bosun__") {
        if crate::task_mcp::is_bosun_task_tool(bosun_tool) {
            let live_mode = interaction_ctx
                .as_ref()
                .map(|ctx| ctx.permissions.thread_mode(&thread_id).unwrap_or(ctx.mode))
                .unwrap_or(fallback_mode);
            let reply = if live_mode == PermissionMode::ReadOnly
                && !crate::task_mcp::is_bosun_readonly_tool(bosun_tool)
            {
                build_claude_control_deny(
                    &request_id,
                    "Read-only mode forbids mutating Bosun orchestration tools.",
                    false,
                    tool_use_id.as_deref(),
                )
            } else {
                build_claude_control_allow(&request_id, input, tool_use_id.as_deref())
            };
            answer_claude(&stdin, events_tx.as_ref(), &reply).await;
            return;
        }
    }

    // 2. General tool -> evaluate PermissionPolicyStore, then prompt via InteractionBroker if Ask.
    let Some(ctx) = interaction_ctx else {
        let reply = if matches!(
            fallback_mode,
            PermissionMode::Auto | PermissionMode::AutoEdit | PermissionMode::FullAccess
        ) {
            build_claude_control_allow(&request_id, input, tool_use_id.as_deref())
        } else {
            build_claude_control_deny(
                &request_id,
                "Interactive approval broker is unavailable.",
                false,
                tool_use_id.as_deref(),
            )
        };
        answer_claude(&stdin, events_tx.as_ref(), &reply).await;
        return;
    };

    let project_root = ctx.project_root.clone().unwrap_or_else(|| cwd.clone());
    let attachments = ctx.permissions.attachments_dir(&thread_id);
    let (mut policy_action, approval_type, action, summary, mut detail, exact_key) =
        build_claude_policy_and_binding(
            &tool_name,
            &input,
            &cwd,
            &project_root,
            ctx.project_id.as_deref(),
            attachments.as_deref(),
        );
    if approval_type == ApprovalType::FileChange {
        crate::runtimes::protected_paths::guard(&mut policy_action, &ctx, &project_root, Some(claude_config_dir())).await;
        if let Err(reason) = policy::file_options(&tool_name, &input) {
            // The card could not show exactly what would happen, so nobody may allow it.
            if let Some(ref tx) = events_tx {
                let _ = tx.send(TurnEvent::Notice {
                    level: "warning".to_owned(),
                    code: "unsupported_tool_input".to_owned(),
                    text: format!("Declined {reason}"),
                });
            }
            let deny = build_claude_control_deny(
                &request_id,
                &format!("Bosun cannot approve this call ({reason})."),
                false,
                tool_use_id.as_deref(),
            );
            answer_claude(&stdin, events_tx.as_ref(), &deny).await;
            return;
        }
    }
    let (plan_check, reviewed) = tool_use_id.as_deref().map_or((false, false), |id| {
        let mut checks = checks.lock().unwrap_or_else(|e| e.into_inner());
        (checks.plan.remove(id), checks.reviewed.remove(id))
    });
    let policy_tool = tool_name.clone();
    let bound_paths = policy_action.paths.clone();
    let bound_changes = action["changes"].clone();

    match policy::decide(&ctx, &thread_id, &runtime_gen, &tool_name, &input, &policy_action, reviewed) {
        RuleEffect::Allow if !plan_check => {
            let allow = build_claude_control_allow(&request_id, input, tool_use_id.as_deref());
            answer_claude(&stdin, events_tx.as_ref(), &allow).await;
        }
        RuleEffect::Deny => {
            let deny = build_claude_control_deny(
                &request_id,
                "Bosun policy denies this action.",
                false,
                tool_use_id.as_deref(),
            );
            answer_claude(&stdin, events_tx.as_ref(), &deny).await;
        }
        RuleEffect::Ask | RuleEffect::Allow => {
            let apr_id = new_interaction_id("apr");
            let item_id = new_interaction_id("itm");
            let eligible =
                !plan_check && !policy_action.protected_edit && !policy_action.outside_project;
            let mut choices = vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline, ApprovalChoice::Cancel];
            let mut scopes = vec![ApprovalScope::Once];
            if eligible {
                choices.insert(1, ApprovalChoice::ApproveSession);
                scopes.push(ApprovalScope::Session);
                if ctx.project_id.is_some() {
                    scopes.push(ApprovalScope::Project);
                }
                scopes.push(ApprovalScope::Machine);
            }
            let native = json!({
                "provider": "claude",
                "thread": thread_id,
                "item": tool_use_id,
                "requestId": request_id,
            });
            let details = PendingApprovalDetails {
                item_id: item_id.clone(),
                run_id: None,
                approval_type,
                action_kind: policy_action.kind,
                tool: Some(tool_name.clone()),
                action,
                choices: choices.clone(),
                scopes: scopes.clone(),
                native,
                runtime_gen: runtime_gen.clone(),
                project: ctx.project_id.clone(),
                workspace: Some(cwd.to_string_lossy().into_owned()),
                runtime: Some("claude".to_owned()),
                reason: ["decision_reason", "description"]
                    .iter()
                    .find_map(|key| request[*key].as_str().filter(|s| !s.is_empty()))
                    .map(str::to_owned),
                title: request
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                cwd: Some(cwd.to_string_lossy().into_owned()),
                path: file_tool_path(&input).map(str::to_owned),
                command: input.get("command").cloned(),
                changes: approval_changes(&tool_name, &input, &cwd),
                plan_hash: None,
                plan_modes: Vec::new(),
                exact_action_key: exact_key,
                profile: None,
            };
            let bind = compute_bind_digest(&details.bind_input(&apr_id))
                .unwrap_or_else(|_| sha256_b64u(&apr_id));
            if let Some(obj) = detail.as_object_mut() {
                obj.insert(
                    "choices".to_owned(),
                    json!(choices.iter().map(|c| c.as_str()).collect::<Vec<_>>()),
                );
                obj.insert(
                    "scopes".to_owned(),
                    json!(scopes.iter().map(|s| s.as_str()).collect::<Vec<_>>()),
                );
            }

            let rx = ctx.broker.register_approval(
                thread_id.clone(),
                apr_id.clone(),
                bind.clone(),
                details,
            );
            if let Some(ref tx) = events_tx {
                let _ = tx.send(TurnEvent::ApprovalRequested {
                    item_id: item_id.clone(),
                    request_id: apr_id.clone(),
                    bind,
                    approval_type: approval_type.as_str().to_owned(),
                    tool: tool_name,
                    summary,
                    detail,
                });
            }

            let answer = await_approval(rx, withdrawn, &ctx, &thread_id, &apr_id).await;
            // The rules or the target may have changed while the card waited.
            let refused = answer.as_ref().ok().filter(|res| res.decision.is_approved() && !res.cancelled).and_then(|_| {
                let (now, _, now_action, ..) = build_claude_policy_and_binding(
                    &policy_tool, &input, &cwd, &project_root, ctx.project_id.as_deref(), attachments.as_deref(),
                );
                if policy::decide(&ctx, &thread_id, &runtime_gen, &policy_tool, &input, &now, reviewed) == RuleEffect::Deny {
                    Some("Bosun policy denies this action.")
                } else if now.paths != bound_paths || now_action["changes"] != bound_changes {
                    Some("The file changed while the request waited. Try again.")
                } else {
                    None
                }
            });
            let reply = match answer {
                Ok(_) if refused.is_some() => {
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::Notice {
                            level: "warning".to_owned(),
                            code: "approval_outdated".to_owned(),
                            text: refused.unwrap_or("").to_owned(),
                        });
                        let _ = tx.send(TurnEvent::ApprovalResolved {
                            item_id,
                            request_id: apr_id,
                            decision: "cancel".to_owned(),
                        });
                    }
                    build_claude_control_deny(&request_id, refused.unwrap_or(""), false, tool_use_id.as_deref())
                }
                Ok(res) if res.decision.is_approved() && !res.cancelled => {
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::ApprovalResolved {
                            item_id,
                            request_id: apr_id,
                            decision: res.decision.as_str().to_owned(),
                        });
                    }
                    build_claude_control_allow(&request_id, input, tool_use_id.as_deref())
                }
                Ok(res) => {
                    let decision = if res.cancelled {
                        "cancel"
                    } else {
                        res.decision.as_str()
                    };
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::ApprovalResolved {
                            item_id,
                            request_id: apr_id,
                            decision: decision.to_owned(),
                        });
                    }
                    let said = res.feedback.as_deref().map(str::trim).filter(|s| !s.is_empty());
                    let message = match said {
                        Some(said) => format!("The user declined this action and said: {said}"),
                        None => "The user declined this action.".to_owned(),
                    };
                    build_claude_control_deny(
                        &request_id,
                        &message,
                        res.cancelled || res.decision == ApprovalChoice::Cancel,
                        tool_use_id.as_deref(),
                    )
                }
                Err(_) => {
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::ApprovalResolved {
                            item_id,
                            request_id: apr_id,
                            decision: "cancel".to_owned(),
                        });
                    }
                    build_claude_control_deny(
                        &request_id,
                        "The approval request was cancelled.",
                        true,
                        tool_use_id.as_deref(),
                    )
                }
            };
            answer_claude(&stdin, events_tx.as_ref(), &reply).await;
        }
    }
}

/// What still fits into one sealed record.
const MAX_PLAN_BYTES: usize = (crate::protocol::MAX_ENVELOPE_BYTES - 2048) * 3 / 4;

const UNGUARDED: &str = "Claude Code did not accept Bosun's permission check, so the turn was stopped. Update Claude Code and try again.";

const NO_REVIEW: &str = "Claude Code can't check actions itself over this connection and refused one. Bosun checks them again from now on. Ask Claude to try once more.";

/// The mode a session that asks Bosun is put into.
fn native_mode(mode: PermissionMode, unreviewed: &AtomicBool) -> &'static str {
    let automatic = crate::approvals::canonical_permission_mode(mode) == PermissionMode::AutoEdit;
    if automatic && !unreviewed.load(Ordering::SeqCst) { REVIEWED_MODE } else { claude_permission_flag(mode) }
}

/// The reply to `initialize` says that no tool call would ask Bosun first.
fn is_unguarded(response: &Value) -> bool {
    response["request_id"].as_str().is_some_and(|id| id.starts_with("ini"))
        && (response["subtype"] == "error" || response["response"]["hooks_applied"] == false)
}

fn continue_limit(turn: &turn::Turn) -> Duration {
    if turn.agents.running() { BACKGROUND_LIMIT } else { CONTINUE_LIMIT }
}

fn begins_turn(message: &Value) -> bool {
    // A subagent in the background has messages of its own.
    message["parent_tool_use_id"].is_null()
        && (matches!(message["type"].as_str(), Some("assistant" | "stream_event" | "user"))
            || (message["subtype"] == "status" && message["status"] == "requesting"))
}

async fn await_approval(
    answer: oneshot::Receiver<crate::approvals::ApprovalResolution>,
    withdrawn: oneshot::Receiver<()>,
    ctx: &RuntimeInteractionCtx,
    thread: &str,
    request: &str,
) -> Result<crate::approvals::ApprovalResolution, oneshot::error::RecvError> {
    tokio::pin!(answer);
    tokio::select! {
        answer = &mut answer => answer,
        Ok(()) = withdrawn => {
            ctx.broker.cancel_approval(thread, request, "resolved_elsewhere");
            answer.await
        }
    }
}

const CLAUDE_MAX_CONSECUTIVE_AUTH_RETRIES: u32 = 3;

fn is_claude_auth_error_code(code: &str) -> bool {
    matches!(
        code,
        "authentication_failed"
            | "oauth_org_not_allowed"
            | "account_on_hold"
            | "verification_required"
            | "cloud_credential_error"
    )
}

fn is_claude_auth_error_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("not logged in")
        || lower.contains("invalid api key")
        || lower.contains("authentication_failed")
        || lower.contains("please run /login")
        || lower.contains("unauthorized")
}

struct ClaudeProcess {
    group: AgentGroupGuard,
    child: Child,
    /// `None` once the CLI was told to leave.
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    /// The CLI's output. A line that is half read must survive an interrupt, so its reader is a task of its own.
    lines: mpsc::Receiver<Vec<u8>>,
    _reader: tokio::task::JoinSet<()>,
    runtime_gen: String,
    launch: kept::Launch,
}

impl ClaudeProcess {
    /// Ends the process and everything it started.
    async fn end(&mut self) {
        self.group.finish();
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await;
    }

    /// Lets a CLI without a turn save its session and leave by itself.
    async fn leave(self) {
        let Self { mut group, mut child, stdin, lines: _lines, _reader, .. } = self;
        drop(stdin);
        group.leave(Duration::from_secs(2)).await;
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
}

/// How long a stop waits for a running turn before it ends the agent.
const TURN_WAIT: Duration = Duration::from_millis(200);
/// How long an interrupted turn may take to stop by itself.
const FORCE_STOP: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 5_000 });
/// After its last result the CLI only saves the session and leaves.
const EXIT_LIMIT: Duration = Duration::from_secs(10);
/// After background work ended, the CLI may start another turn to report it.
const CONTINUE_LIMIT: Duration = Duration::from_millis(500);
/// How long background work may stay silent while the turn waits for it, as in the Agent SDK.
const BACKGROUND_LIMIT: Duration = Duration::from_secs(if cfg!(test) { 10 } else { 600 });
/// How long the CLI may take to say which account it uses.
const ACCOUNT_LIMIT: Duration = Duration::from_secs(30);

#[derive(Default)]
struct ClaudeHooks {
    interaction_ctx: Option<RuntimeInteractionCtx>,
    extras: RuntimeSessionExtras,
    mode_override: Option<PermissionMode>,
    attachments: Vec<PathBuf>,
    billing: Option<Arc<BillingGate>>,
    /// The account the running process said it uses.
    payer: Option<Payer>,
}

struct ClaudeState {
    /// Started for a turn that has not begun.
    process: Option<ClaudeProcess>,
    /// Waits for the next turn since the last one ended.
    kept: Option<kept::Kept>,
    session_id: Option<String>,
    config: Option<RuntimeSessionConfig>,
    plan: plan::Plan,
    mcp: McpFailures,
}

impl ClaudeState {
    async fn take_process(&mut self) -> Option<ClaudeProcess> {
        match (self.process.take(), self.kept.take()) {
            (Some(process), _) => Some(process),
            (None, Some(kept)) => kept.wake().await,
            (None, None) => None,
        }
    }
}

/// Official `claude` (`stream-json`) adapter with idle release + `--resume`, interactive
/// approvals/questions, tool calls/diffs, live rate-limit/context usage, effort & extra env.
pub struct ClaudeAdapter {
    group: AgentGroup,
    state: Mutex<ClaudeState>,
    hooks: Arc<StdMutex<ClaudeHooks>>,
    active_stdin: Arc<Mutex<Option<Arc<Mutex<ChildStdin>>>>>,
    alive: Arc<AtomicBool>,
    /// Where Claude Code keeps the person's settings.
    config_dir: PathBuf,
    /// Claude Code can't check calls itself here, so automatic mode stays with Bosun's rules.
    unreviewed: Arc<AtomicBool>,
    interrupt_flag: Arc<AtomicBool>,
    closing: AtomicBool,
    unanswered: steer::Unanswered,
    /// Wakes the running turn after `interrupt_flag` or `closing` changed.
    signal: Notify,
}

impl ClaudeAdapter {
    pub fn new() -> Self {
        // A test must not depend on the settings of whoever runs it.
        Self::with_config_dir(if cfg!(test) { PathBuf::from("/nonexistent/.claude") } else { claude_config_dir() })
    }

    fn with_config_dir(config_dir: PathBuf) -> Self {
        Self {
            config_dir,
            group: AgentGroup::default(),
            state: Mutex::new(ClaudeState {
                process: None,
                kept: None,
                session_id: None,
                config: None,
                plan: plan::Plan::default(),
                mcp: McpFailures::default(),
            }),
            hooks: Arc::new(StdMutex::new(ClaudeHooks::default())),
            active_stdin: Arc::new(Mutex::new(None)),
            alive: Arc::new(AtomicBool::new(false)),
            unreviewed: Arc::default(),
            interrupt_flag: Arc::new(AtomicBool::new(false)),
            closing: AtomicBool::new(false),
            unanswered: steer::Unanswered::default(),
            signal: Notify::new(),
        }
    }

    fn resolve_binary(cfg: &RuntimeSessionConfig) -> Result<PathBuf, AdapterError> {
        if let Some(ref custom) = cfg.binary_override {
            return Ok(custom.clone());
        }
        find_runtime_binary(RuntimeId::Claude, &user_home()).ok_or_else(|| {
            AdapterError::Unavailable(RuntimeId::Claude, "claude binary not found on PATH".into())
        })
    }

    fn snapshot_hooks(&self) -> (Option<RuntimeInteractionCtx>, RuntimeSessionExtras, Option<PermissionMode>) {
        let g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        (g.interaction_ctx.clone(), g.extras.clone(), g.mode_override)
    }

    /// The gate, if the CLI has to say who pays before it gets a message.
    fn checked_billing(&self) -> Option<Arc<BillingGate>> {
        let gate = self.hooks.lock().unwrap_or_else(|e| e.into_inner()).billing.clone()?;
        gate.must_know().then_some(gate)
    }

    fn take_attachments(&self) -> Vec<PathBuf> {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut g.attachments)
    }

    /// What a process for `config` is started with, apart from the session it resumes.
    fn launch(&self, config: &RuntimeSessionConfig) -> Result<kept::Launch, AdapterError> {
        let binary = Self::resolve_binary(config)?;
        let file = std::fs::canonicalize(&binary).unwrap_or_else(|_| binary.clone());
        let (interaction_ctx, mut extras, mode_override) = self.snapshot_hooks();
        let mut config = RuntimeSessionConfig { native_session_id: None, ..config.clone() };
        if let Some(mode) = mode_override {
            config.mode = mode;
        }
        let gate = self.hooks.lock().unwrap_or_else(|e| e.into_inner()).billing.clone();
        let (gateway, key) = gate.map_or((None, None), |gate| {
            (gate.prefs.gateway_in_use(RuntimeId::Claude), gate.prefs.claude_key_env())
        });
        if let Some(gateway) = gateway {
            config.model = Some(gateway.model_for(config.model.as_deref()));
            // Nobody knows which levels its models have.
            extras.effort = None;
            extras.fast = None;
        }
        let args = build_claude_args_with_extras(&config, &extras, interaction_ctx.is_some());
        let mut env = claude_launch_env_with_extra(&extras.extra_env);
        env.extend(key.into_iter().flatten());
        // Without this the text of a file can arrive all at once, after the model has written it. A gateway may refuse it.
        if !uses_gateway(&env, &self.config_dir, &config.cwd) {
            env.insert("CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING".to_owned(), "1".to_owned());
        }
        Ok(kept::Launch { binary, file, args, env, cwd: config.cwd, account: signed_in_account() })
    }

    /// Whether another program has had the session since the last turn, or has it now.
    async fn left_alone(launch: &kept::Launch, session: &str) -> bool {
        let state = launch.env.get("CLAUDE_CONFIG_DIR").map_or_else(claude_config_dir, PathBuf::from);
        let (cwd, id) = (launch.cwd.clone(), session.to_owned());
        let place = state.clone();
        let ours = tokio::task::spawn_blocking(move || {
            let transcript = kept::transcript(&place, &cwd, &id);
            let read = match &transcript {
                Some(file) => kept::wrote_last(file, ENTRYPOINT),
                None => Err(std::io::ErrorKind::NotFound.into()),
            };
            read.unwrap_or_else(|error| {
                kept::report_unreadable(&id, transcript.as_deref(), &error);
                false
            })
        })
        .await;
        if !ours.unwrap_or(false) {
            return false;
        }
        #[cfg(unix)]
        if terminal::has_session_open(session, &launch.binary, &state).await {
            return false;
        }
        true
    }

    async fn spawn_process(
        &self,
        config: &RuntimeSessionConfig,
    ) -> Result<ClaudeProcess, AdapterError> {
        let launch = self.launch(config)?;
        #[cfg(unix)]
        if let Some(session) = &config.native_session_id {
            if terminal::has_session_open(session, &launch.binary, &self.config_dir).await {
                return Err(AdapterError::Failed(
                    RuntimeId::Claude,
                    RunFailure::generic(FailureClass::PermissionError, true, terminal::OCCUPIED),
                ));
            }
        }
        let interactive = self.snapshot_hooks().0.is_some();

        let mut cmd = Command::new(&launch.binary);
        cmd.args(&launch.args);
        if let Some(session) = &config.native_session_id {
            cmd.args(["--resume", session]);
        }
        cmd.current_dir(&launch.cwd)
            .env_clear()
            .envs(&launch.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        AgentGroup::prepare(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| AdapterError::Io(RuntimeId::Claude, e))?;
        let group = self.group.track(&child, &launch.env);
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AdapterError::Unavailable(RuntimeId::Claude, "missing stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AdapterError::Unavailable(RuntimeId::Claude, "missing stdout".into()))?;

        let stdin = Arc::new(Mutex::new(stdin));
        *self.active_stdin.lock().await = Some(Arc::clone(&stdin));
        let (lines_tx, lines) = mpsc::channel::<Vec<u8>>(64);
        let mut reader = tokio::task::JoinSet::new();
        reader.spawn(async move {
            let mut stdout = BufReader::new(stdout);
            let mut line = Vec::new();
            while read_json_line(&mut stdout, &mut line).await.unwrap_or(false) {
                if lines_tx.send(std::mem::take(&mut line)).await.is_err() {
                    break;
                }
            }
        });
        self.closing.store(false, Ordering::SeqCst);
        self.hooks.lock().unwrap_or_else(|e| e.into_inner()).payer = None;
        if interactive {
            // Every tool call asks Bosun first, also the ones Claude Code would allow itself.
            let initialize = json!({
                "type": "control_request",
                "request_id": new_interaction_id("ini"),
                "request": {
                    "subtype": "initialize",
                    "hooks": { "PreToolUse": [{ "hookCallbackIds": ["bosun"], "onFailure": "block" }] },
                    "forwardSubagentText": true,
                },
            });
            write_claude_stdin(&stdin, &initialize).await;
            if uses_gateway(&launch.env, &self.config_dir, &launch.cwd) {
                self.unreviewed.store(true, Ordering::SeqCst);
            }
            // Before the first message, since the check belongs to the request. A CLI that knows no such mode, or
            // whose settings forbid it, refuses this and stays in the mode of its arguments.
            let mode = self.snapshot_hooks().2.unwrap_or(config.mode);
            if native_mode(mode, &self.unreviewed) == REVIEWED_MODE {
                write_claude_stdin(&stdin, &set_mode_request(REVIEWED_MODE)).await;
            }
        }

        Ok(ClaudeProcess {
            group,
            child,
            stdin: Some(stdin),
            lines,
            _reader: reader,
            runtime_gen: new_interaction_id("gen"),
            launch,
        })
    }
}

impl ClaudeAdapter {
    /// Goes back to Bosun's own rules for automatic mode. False if they were in use already.
    async fn leave_review(&self, stdin: Option<&Arc<Mutex<ChildStdin>>>, fallback: PermissionMode) -> bool {
        if self.unreviewed.swap(true, Ordering::SeqCst) {
            return false;
        }
        let mode = self.snapshot_hooks().2.unwrap_or(fallback);
        if let Some(stdin) = stdin {
            write_claude_stdin(stdin, &set_mode_request(claude_permission_flag(mode))).await;
        }
        true
    }

    /// Closing the input tells the CLI to leave. Every holder of it must let go first.
    async fn release_stdin(
        &self,
        stdin: &mut Option<Arc<Mutex<ChildStdin>>>,
        control_tasks: &mut tokio::task::JoinSet<()>,
    ) {
        self.unanswered.close();
        control_tasks.shutdown().await;
        *self.active_stdin.lock().await = None;
        *stdin = None;
    }
}

impl Default for ClaudeAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl RuntimeAdapter for ClaudeAdapter {
    fn runtime_id(&self) -> RuntimeId {
        RuntimeId::Claude
    }

    fn is_alive<'a>(&'a self) -> AdapterFuture<'a, bool> {
        Box::pin(async { self.alive.load(Ordering::SeqCst) })
    }

    fn native_session_id<'a>(&'a self) -> AdapterFuture<'a, Option<String>> {
        Box::pin(async { self.state.lock().await.session_id.clone() })
    }

    fn set_interaction_ctx(&self, ctx: RuntimeInteractionCtx) {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        g.mode_override = Some(ctx.mode);
        g.interaction_ctx = Some(ctx);
    }

    fn set_billing_gate(&self, gate: Arc<BillingGate>) {
        self.hooks.lock().unwrap_or_else(|e| e.into_inner()).billing = Some(gate);
    }

    fn set_session_extras(&self, extras: RuntimeSessionExtras) {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        g.extras = extras;
    }

    fn update_mode(&self, mode: PermissionMode) {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        g.mode_override = Some(mode);
        if let Some(ref mut ctx) = g.interaction_ctx {
            ctx.mode = mode;
        }
    }

    fn set_attachments(&self, paths: Vec<PathBuf>) {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        g.attachments = paths;
    }

    fn goes_on<'a>(&'a self, config: &'a RuntimeSessionConfig) -> AdapterFuture<'a, bool> {
        Box::pin(async move {
            let mut st = self.state.lock().await;
            let unused = st.process.is_some();
            let Some(mut process) = st.take_process().await else { return false };
            let session = st.session_id.clone().filter(|_| !unused && st.session_id == config.native_session_id);
            let fits = self.launch(config).is_ok_and(|launch| launch == process.launch)
                && matches!(process.child.try_wait(), Ok(None));
            if let Some(session) = session.filter(|_| fits) {
                if Self::left_alone(&process.launch, &session).await {
                    st.config = Some(config.clone());
                    st.kept = Some(kept::Kept::new(process, Arc::clone(&self.alive)));
                    return true;
                }
            }
            self.alive.store(false, Ordering::SeqCst);
            process.leave().await;
            false
        })
    }

    fn start_or_resume<'a>(
        &'a self,
        config: RuntimeSessionConfig,
    ) -> AdapterFuture<'a, Result<String, AdapterError>> {
        Box::pin(async move {
            let proc = self.spawn_process(&config).await?;
            let remembered = config.native_session_id.clone();
            let mut st = self.state.lock().await;
            st.kept = None;
            st.process = Some(proc);
            st.session_id = remembered.clone();
            st.config = Some(config);
            self.alive.store(true, Ordering::SeqCst);
            Ok(remembered.unwrap_or_else(|| "pending_init".to_owned()))
        })
    }

    fn send_turn<'a>(
        &'a self,
        req: TurnRequest,
        events_tx: Option<mpsc::UnboundedSender<TurnEvent>>,
    ) -> AdapterFuture<'a, Result<TurnResult, AdapterError>> {
        Box::pin(async move {
            self.interrupt_flag.store(false, Ordering::SeqCst);
            let mut st = self.state.lock().await;
            let again = st.process.is_none();
            let mut process = st.take_process().await;
            let again = again && process.is_some();

            // Transparently cold-start with `--resume <session_id>` if released while idle!
            if process.is_none() {
                let mut cfg = st.config.clone().ok_or_else(|| {
                    AdapterError::Unavailable(
                        RuntimeId::Claude,
                        "claude session not initialized".into(),
                    )
                })?;
                cfg.native_session_id = st.session_id.clone();
                if let Some(model) = req.model.clone() {
                    cfg.model = Some(model);
                }
                process = Some(self.spawn_process(&cfg).await?);
                st.config = Some(cfg);
                self.alive.store(true, Ordering::SeqCst);
            }

            let thread_id = st
                .config
                .as_ref()
                .map(|c| c.thread_id.clone())
                .unwrap_or_else(|| "thr_claude".to_owned());
            let cwd = st
                .config
                .as_ref()
                .map(|c| c.cwd.clone())
                .unwrap_or_else(|| PathBuf::from("."));
            let fallback_mode = st
                .config
                .as_ref()
                .map(|c| c.mode)
                .unwrap_or(PermissionMode::AutoEdit);

            let attachments = self.take_attachments();
            let user_msg = steer::user_message(req.prompt, &attachments, false);

            let Some(mut process) = process else {
                return Err(AdapterError::Unavailable(RuntimeId::Claude, "claude process missing".into()));
            };
            let runtime_gen = process.runtime_gen.clone();
            let binary = process.launch.binary.clone();

            // With a chosen way to pay or a gateway, the message waits until the CLI has said which account it uses.
            let mut held = self.checked_billing().map(|gate| (gate, user_msg.clone()));
            if again {
                *self.active_stdin.lock().await = process.stdin.clone();
                // This process has said it already.
                if let Some((gate, _)) = held.take() {
                    let payer = self.hooks.lock().unwrap_or_else(|e| e.into_inner()).payer.clone();
                    if let Err(err) = gate.admit(payer) {
                        *self.active_stdin.lock().await = None;
                        st.kept = Some(kept::Kept::new(process, Arc::clone(&self.alive)));
                        return Err(err);
                    }
                }
                // The agent may have left the CLI in its plan mode, which a new process would not be in.
                let mode = self.snapshot_hooks().2.unwrap_or(fallback_mode);
                if let Some(stdin) = &process.stdin {
                    let interactive = self.snapshot_hooks().0.is_some();
                    let native = if interactive { native_mode(mode, &self.unreviewed) } else { claude_permission_flag(mode) };
                    write_claude_stdin(stdin, &set_mode_request(native)).await;
                }
            }
            let mut refused = None;
            if held.is_none() {
                // A CLI that refuses to start says why on its output, so a failed write is no answer.
                if let Some(stdin) = &process.stdin {
                    write_claude_stdin(stdin, &user_msg).await;
                }
                self.unanswered.open(&user_msg);
            }

            let mut turn = turn::Turn::new(events_tx.clone(), cwd.clone(), st.session_id.clone());
            turn.plan = std::mem::take(&mut st.plan);
            turn.mcp = std::mem::take(&mut st.mcp);
            turn.plan.begin_turn();
            let checks = policy::Checks::default();
            let mut waiting: HashMap<String, oneshot::Sender<()>> = HashMap::new();
            let mut control_tasks = tokio::task::JoinSet::new();
            let mut answered = false;
            let mut limit = held.is_some().then(|| tokio::time::Instant::now() + ACCOUNT_LIMIT);
            // A stop is repeated until the turn is over, and only the first one counts.
            let mut stop_by = None;
            let mut may_continue = false;
            let mut keep = false;
            loop {
                let expired = async {
                    match limit {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending().await,
                    }
                };
                let line = tokio::select! {
                    line = process.lines.recv() => line,
                    () = self.signal.notified() => {
                        if self.closing.load(Ordering::SeqCst) {
                            break;
                        }
                        if self.interrupt_flag.load(Ordering::SeqCst) {
                            if held.is_some() {
                                break;
                            }
                            if answered {
                                // No result follows this stop. What it stopped is not complete.
                                if turn.agents.running() {
                                    turn.ending.result = None;
                                }
                                may_continue = false;
                                self.release_stdin(&mut process.stdin, &mut control_tasks).await;
                            }
                            limit = Some(*stop_by.get_or_insert_with(|| tokio::time::Instant::now() + FORCE_STOP));
                        }
                        continue;
                    }
                    () = expired => {
                        if may_continue && self.unanswered.waits() {
                            limit = None;
                            continue;
                        }
                        while control_tasks.try_join_next().is_some() {}
                        if may_continue && !control_tasks.is_empty() {
                            // A person has yet to answer.
                            limit = Some(tokio::time::Instant::now() + BACKGROUND_LIMIT);
                            continue;
                        }
                        if !std::mem::take(&mut may_continue) {
                            break;
                        }
                        if turn.leaves_nothing() {
                            if self.unanswered.finish() {
                                keep = true;
                                break;
                            }
                            limit = None;
                            continue;
                        }
                        self.release_stdin(&mut process.stdin, &mut control_tasks).await;
                        limit = Some(tokio::time::Instant::now() + EXIT_LIMIT);
                        continue;
                    }
                };
                let Some(line) = line else { break };
                let Ok(message) = serde_json::from_slice::<Value>(&line) else {
                    debug!("skipping unparsed claude stream line");
                    continue;
                };
                match message["type"].as_str() {
                    Some("control_request") => {
                        let id = message["request_id"].as_str().unwrap_or("").to_owned();
                        let Some(stdin) = process.stdin.clone().filter(|_| !id.is_empty()) else { continue };
                        let request = message["request"].clone();
                        let (ctx, extras, mode) = self.snapshot_hooks();
                        let (withdraw, withdrawn) = oneshot::channel();
                        waiting.insert(id.clone(), withdraw);
                        control_tasks.spawn(answer_control_request(
                            id,
                            request["subtype"].as_str().unwrap_or("").to_owned(),
                            request,
                            thread_id.clone(),
                            cwd.clone(),
                            mode.unwrap_or(fallback_mode),
                            runtime_gen.clone(),
                            stdin,
                            events_tx.clone(),
                            ctx,
                            extras.task_mcp.is_some(),
                            Arc::clone(&checks),
                            Arc::clone(&self.unreviewed),
                            withdrawn,
                        ));
                        continue;
                    }
                    Some("control_cancel_request") => {
                        if let Some(cancel) = message["request_id"].as_str().and_then(|id| waiting.remove(id)) {
                            let _ = cancel.send(());
                        }
                        continue;
                    }
                    Some("control_response") if is_unguarded(&message["response"]) => {
                        refused = Some(AdapterError::Failed(
                            RuntimeId::Claude,
                            RunFailure::generic(FailureClass::RuntimeUnavailable, false, UNGUARDED),
                        ));
                        break;
                    }
                    Some("control_response") => {
                        let hello = &message["response"];
                        if hello["request_id"].as_str().is_some_and(|id| id.starts_with("ini")) && !has_auto_review(&hello["response"]) {
                            self.leave_review(process.stdin.as_ref(), fallback_mode).await;
                        }
                        let account = &message["response"]["response"]["account"];
                        let gateway = process.launch.env.get("ANTHROPIC_BASE_URL");
                        if !account.is_object() {
                            continue;
                        }
                        self.hooks.lock().unwrap_or_else(|e| e.into_inner()).payer = claude_payer(account, gateway);
                        let Some((gate, user_msg)) = held.take() else { continue };
                        limit = None;
                        if let Err(err) = gate.admit(claude_payer(account, gateway)) {
                            refused = Some(err);
                            break;
                        }
                        if let Some(stdin) = &process.stdin {
                            write_claude_stdin(stdin, &user_msg).await;
                            self.unanswered.open(&user_msg);
                        }
                        continue;
                    }
                    Some("keep_alive") => continue,
                    _ if lacks_review(&message) && self.leave_review(process.stdin.as_ref(), fallback_mode).await => {
                        if let Some(tx) = &events_tx {
                            let _ = tx.send(TurnEvent::Notice {
                                level: "warning".to_owned(),
                                code: "claude_review_unavailable".to_owned(),
                                text: NO_REVIEW.to_owned(),
                            });
                        }
                    }
                    _ => {}
                }
                if turn.handle(&message) {
                    self.unanswered.answered(&message);
                    if (message["is_error"] == true && !outcome::only_unchecked(&message))
                        || self.interrupt_flag.load(Ordering::SeqCst) {
                        self.unanswered.close();
                    }
                    if self.unanswered.waits() {
                        // It answered an earlier message. The next one has a result of its own.
                        turn.ending.result = None;
                        limit = None;
                        continue;
                    }
                    answered = true;
                    may_continue = turn.agents.may_continue()
                        && turn.ending.is_clean()
                        && !self.interrupt_flag.load(Ordering::SeqCst);
                    if !may_continue {
                        let stopped = self.interrupt_flag.load(Ordering::SeqCst) && !turn.ending.is_auth();
                        if (stopped || turn.ending.is_clean()) && turn.leaves_nothing() {
                            if self.unanswered.finish() {
                                keep = true;
                                break;
                            }
                            // One more message has just arrived.
                            turn.ending.result = None;
                            answered = false;
                            limit = None;
                            continue;
                        }
                        self.release_stdin(&mut process.stdin, &mut control_tasks).await;
                    }
                    let wait = if may_continue { continue_limit(&turn) } else { EXIT_LIMIT };
                    limit = Some(tokio::time::Instant::now() + wait);
                } else if answered && begins_turn(&message) {
                    // Another turn has begun. It ends with its own result.
                    answered = false;
                    may_continue = false;
                    limit = self.interrupt_flag.load(Ordering::SeqCst)
                        .then(|| tokio::time::Instant::now() + FORCE_STOP);
                } else if may_continue {
                    limit = Some(tokio::time::Instant::now() + continue_limit(&turn));
                }
                if turn.auth_failed {
                    break;
                }
            }
            if keep {
                // Half an answer in its input would spoil the next message.
                let answers = async { while control_tasks.join_next().await.is_some() {} };
                keep = tokio::time::timeout(kept::ANSWER_LIMIT, answers).await.is_ok()
                    && !self.closing.load(Ordering::SeqCst);
            }
            if keep {
                *self.active_stdin.lock().await = None;
                st.kept = Some(kept::Kept::new(process, Arc::clone(&self.alive)));
            } else {
                self.release_stdin(&mut process.stdin, &mut control_tasks).await;
                process.end().await;
                self.alive.store(false, Ordering::SeqCst);
            }
            let interrupted = self.interrupt_flag.load(Ordering::SeqCst);
            if turn.ending.is_silent() && !turn.auth_failed && !interrupted {
                turn.outdated = crate::runtimes::discovery::probe_cli_version(RuntimeId::Claude, &binary).await
                    .filter(|version| claude_is_outdated(version));
            }
            if let Some((gate, _)) = held.filter(|_| !interrupted && !turn.auth_failed) {
                refused = gate.admit(None).err();
            }
            if let Some(err) = refused {
                return Err(err);
            }
            st.plan = std::mem::take(&mut turn.plan);
            st.mcp = std::mem::take(&mut turn.mcp);
            let result = turn.session.clone();
            let settled = turn.settle(interrupted);
            st.session_id = match settled {
                Err(AdapterError::SessionLost(..)) => None,
                _ => result,
            };
            settled
        })
    }

    fn can_steer(&self) -> bool {
        true
    }

    fn steer<'a>(
        &'a self,
        _item: &'a str,
        text: String,
        attachments: Vec<PathBuf>,
    ) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            let ended = || AdapterError::Unavailable(RuntimeId::Claude, "turn ended".into());
            if !self.unanswered.is_open() {
                return Err(ended());
            }
            if let Some(gate) = self.checked_billing() {
                let payer = self.hooks.lock().unwrap_or_else(|e| e.into_inner()).payer.clone();
                gate.admit(payer)?;
            }
            let message = steer::user_message(text, &attachments, true);
            let stdin = self.active_stdin.lock().await.clone().ok_or_else(ended)?;
            // Under the lock, so that a stop is never followed by a message it did not stop.
            let mut stdin = stdin.lock().await;
            if !self.unanswered.add(&message) {
                return Err(ended());
            }
            let written = stdin.write_all(format!("{message}\n").as_bytes()).await;
            written.and(stdin.flush().await).map_err(|_| ended())
        })
    }

    fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            self.interrupt_flag.store(true, Ordering::SeqCst);
            self.unanswered.close();
            let stdin_opt = self.active_stdin.lock().await.clone();
            if let Some(stdin) = stdin_opt {
                let control = json!({
                    "type": "control_request",
                    "request_id": new_interaction_id("int"),
                    "request": { "subtype": "interrupt", "cancel_queued": true }
                });
                write_claude_stdin(&stdin, &control).await;
            }
            self.signal.notify_one();
            Ok(())
        })
    }

    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            self.closing.store(true, Ordering::SeqCst);
            self.signal.notify_one();
            // A running turn holds the lock, and ends with its process.
            let idle = tokio::time::timeout(TURN_WAIT, self.state.lock()).await;
            let mut process = match idle {
                Ok(mut st) => st.take_process().await,
                Err(_) => None,
            };
            if process.is_none() {
                self.group.stop().await;
                process = self.state.lock().await.take_process().await;
            }
            *self.active_stdin.lock().await = None;
            self.alive.store(false, Ordering::SeqCst);
            if let Some(process) = process {
                process.leave().await;
            }
            Ok(())
        })
    }

    fn release<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            // Whoever holds the lock has a turn for the process.
            let Ok(mut st) = self.state.try_lock() else { return Ok(()) };
            if let Some(process) = st.take_process().await {
                self.alive.store(false, Ordering::SeqCst);
                process.leave().await;
            }
            Ok(())
        })
    }
}

#[cfg(all(test, unix))]
mod lifecycle_tests;

#[cfg(all(test, unix))]
mod kept_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approvals::{InteractionBroker, PermissionPolicyStore};
    use crate::protocol::ModelEffort;
    use std::collections::BTreeMap;

    #[test]
    fn a_command_that_is_always_allowed_does_not_ask_again() {
        use crate::approvals::{derive_exact_rule_id, PermissionPolicyStore, PolicyEvalContext, RuleTarget};
        let home = tempfile::tempdir().unwrap();
        let store = PermissionPolicyStore::open(home.path(), "dev_machine1", PermissionMode::FullAccess).unwrap();
        let context = PolicyEvalContext {
            project: Some("prj_1".into()),
            thread: Some("thr_1".into()),
            runtime_gen: Some("gen_1".into()),
        };
        let evaluate = |input: Value, cwd: &str| {
            let cwd = Path::new(cwd);
            let (action, _, _, _, _, key) =
                build_claude_policy_and_binding("Bash", &input, cwd, cwd, Some("prj_1"), None);
            (store.evaluate(PermissionMode::ApprovalRequired, &action, &context), key.unwrap())
        };
        // One plain command, and one that can't be split into plain commands.
        for (n, command) in ["touch notes.txt", "echo \"$(date)\" > notes.txt && sh build.sh"].iter().enumerate() {
            let (first, key) = evaluate(json!({ "command": command, "description": "Make a note" }), "/work/app");
            assert_eq!(first, RuleEffect::Ask);
            let id = derive_exact_rule_id("dev_client1", "dev_machine1", &format!("cmd_{n}")).unwrap();
            store.remember_exact_approval(id, RuleTarget::Machine, key, Some("Bash".into()), None, "dev_client1", 1).unwrap();
            // Claude words the same call anew each time.
            let again = json!({ "command": command, "description": "Write the note", "timeout": 5000 });
            assert_eq!(evaluate(again, "/work/app").0, RuleEffect::Allow, "{command}");
            assert_eq!(evaluate(json!({ "command": format!("{command} x") }), "/work/app").0, RuleEffect::Ask);
            assert_eq!(evaluate(json!({ "command": command }), "/work/other").0, RuleEffect::Ask);
            assert_eq!(evaluate(json!({ "command": command, "run_in_background": true }), "/work/app").0, RuleEffect::Ask);
        }
    }

    #[test]
    fn build_claude_args_includes_stream_json_and_resume() {
        let cfg = RuntimeSessionConfig {
            thread_id: "thr_1".into(),
            cwd: PathBuf::from("/tmp"),
            mode: PermissionMode::Auto,
            model: Some("claude-sonnet-4-6".into()),
            binary_override: None,
            native_session_id: Some("sess_abc123".into()),
        };
        let args = build_claude_args(&cfg);
        assert!(args.contains(&"stream-json".to_owned()));
        assert!(args.windows(2).any(|w| w == ["--resume", "sess_abc123"]));
        assert!(args.windows(2).any(|w| w == ["--model", "claude-sonnet-4-6"]));

        let extras = RuntimeSessionExtras {
            message_item: None,
            effort: Some(ModelEffort::High),
            fast: None,
            extra_env: HashMap::from([("BOSUN_TASK_CLI".into(), "/usr/local/bin/bosun".into())]),
            task_mcp: Some(crate::runtimes::TaskMcpEndpointConfig {
                url: "http://127.0.0.1:41234/mcp".into(),
                auth_header: "Bearer claude-tok".into(),
                catalog_id: "cat_1".into(),
                guidance: crate::task_mcp::ORCHESTRATION_GUIDANCE.into(),
                is_child: false,
            }),
        };
        let args_ex = build_claude_args_with_extras(&cfg, &extras, true);
        assert!(args_ex.windows(2).any(|w| w == ["--effort", "high"]));
        assert!(args_ex
            .windows(2)
            .any(|w| w == ["--permission-prompt-tool", "stdio"]));
        assert!(args_ex.windows(2).any(|w| {
            w[0] == "--mcp-config"
                && w[1].contains("http://127.0.0.1:41234/mcp")
                && w[1].contains("Bearer claude-tok")
                && w[1].contains(r#""timeout":604800000"#)
        }));
        assert!(args_ex.windows(2).any(|w| {
            w[0] == "--append-system-prompt" && w[1].contains("Bosun orchestration v1")
        }));

        let env = claude_launch_env_with_extra(&extras.extra_env);
        assert_eq!(
            env.get("BOSUN_TASK_CLI").map(String::as_str),
            Some("/usr/local/bin/bosun")
        );
        assert_eq!(
            env.get("CLAUDE_CODE_ENTRYPOINT").map(String::as_str),
            Some("bosun")
        );
    }

    #[test]
    fn parse_claude_stream_json_events() {
        let init = r#"{"type":"system","subtype":"init","session_id":"sess_999"}"#;
        assert_eq!(
            parse_claude_stream_line(init),
            Some(ClaudeStreamLine::Init {
                session_id: "sess_999".into(),
                model: None,
            })
        );

        let delta = r#"{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"hello "}}}"#;
        assert_eq!(
            parse_claude_stream_line(delta),
            Some(ClaudeStreamLine::TextDelta("hello ".into()))
        );

        let res = r#"{"type":"result","result":"hello world","session_id":"sess_999","is_error":false,"usage":{"input_tokens":10,"output_tokens":20,"cache_read_input_tokens":5},"modelUsage":{"claude-sonnet-4-6":{"contextWindow":200000}}}"#;
        let events = parse_claude_stream_events(res);
        assert_eq!(
            events[0],
            ClaudeStreamLine::Result {
                text: "hello world".into(),
                session_id: Some("sess_999".into()),
                is_error: false,
                input_tokens: 10,
                output_tokens: 20,
                cached_tokens: 5,
                cache_write_tokens: 0,
            }
        );
        assert_eq!(
            events[1],
            ClaudeStreamLine::ContextUsage {
                used: 15,
                size: 200_000,
            }
        );

        let rl = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","rateLimitType":"five_hour","utilization":0.75,"resetsAt":1800000000}}"#;
        assert_eq!(
            parse_claude_stream_line(rl),
            Some(ClaudeStreamLine::RateLimit {
                window: LimitWindowKind::FiveHour,
                remaining: Some(0.25),
                reset_at: Some(1_800_000_000_000),
                limited: false,
            })
        );
    }

    #[test]
    fn a_limit_of_one_model_is_not_the_accounts_week() {
        let event = |kind: &str, status: &str| {
            let info = json!({ "status": status, "rateLimitType": kind, "utilization": 0.9, "resetsAt": 1_800_000_000 });
            parse_claude_stream_line(&json!({ "type": "rate_limit_event", "rate_limit_info": info }).to_string())
        };
        assert!(matches!(
            event("seven_day", "allowed"),
            Some(ClaudeStreamLine::RateLimit { window: LimitWindowKind::Weekly, limited: false, .. })
        ));
        assert_eq!(event("seven_day_opus", "allowed"), Some(ClaudeStreamLine::Ignored));
        // The turn was refused all the same.
        assert_eq!(
            event("seven_day_opus", "rejected"),
            Some(ClaudeStreamLine::RateLimit { window: LimitWindowKind::Unknown, remaining: None, reset_at: None, limited: true })
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_stream_json_adapter_idle_release_and_resume() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-claude.sh");
        let script = r#"#!/bin/sh
resumed=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--resume" ]; then resumed="$arg"; fi
  prev="$arg"
done
sid="${resumed:-claude_sess_77}"
printf '{"type":"system","subtype":"init","session_id":"%s"}\n' "$sid"
while IFS= read -r line; do
  printf '{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"reply(%s)"}}}\n' "$sid"
  printf '{"type":"result","result":"reply(%s)","session_id":"%s","is_error":false,"usage":{"input_tokens":3,"output_tokens":4,"cache_read_input_tokens":0}}\n' "$sid" "$sid"
done
"#;
        crate::test_program::write(&stub, script).unwrap();

        let adapter = ClaudeAdapter::new();
        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_c".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::Auto,
                model: None,
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();

        let t1 = adapter
            .send_turn(
                TurnRequest {
                    prompt: "first".into(),
                    model: None,
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(t1.text, "reply(claude_sess_77)");
        assert_eq!(t1.native_session_id.as_deref(), Some("claude_sess_77"));

        // Release on idle timeout
        adapter.shutdown().await.unwrap();
        assert!(!adapter.is_alive().await);

        // Transparently cold-starts with `--resume claude_sess_77`!
        let t2 = adapter
            .send_turn(
                TurnRequest {
                    prompt: "second".into(),
                    model: None,
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(t2.text, "reply(claude_sess_77)");
        assert_eq!(t2.native_session_id.as_deref(), Some("claude_sess_77"));
        adapter.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_interactive_approval_question_tools_rate_limit_effort_and_attachments() {
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-claude-interactive.sh");
        let attached_file = dir.path().join("spec.md");
        std::fs::write(&attached_file, "# Spec").unwrap();
        let target_file = dir.path().join("hello.txt");
        std::fs::write(&target_file, "old line").unwrap();

        let script = format!(
            r#"#!/bin/sh
if [ "$BOSUN_THREAD_ID" != "thr_c_int" ]; then
  echo "missing BOSUN_THREAD_ID" >&2
  exit 91
fi
saw_effort=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--effort" ]; then saw_effort="$arg"; fi
  prev="$arg"
done
if [ "$saw_effort" != "high" ]; then
  echo "missing --effort high" >&2
  exit 92
fi
IFS= read -r _initialize
printf '{{"type":"system","subtype":"init","session_id":"claude_int_1"}}\n'
IFS= read -r user_line
case "$user_line" in
  *"spec.md"*) ;;
  *) echo "missing attachment path" >&2; exit 93 ;;
esac
# 1. Tool use (Edit) + tool result
printf '{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"toolu_edit_1","name":"Edit","input":{{"file_path":"{}","old_string":"old line","new_string":"new line"}}}}]}}}}\n'
# 2. Interactive approval control_request (Bash)
printf '{{"type":"control_request","request_id":"creq_bash_1","request":{{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"toolu_bash_1","input":{{"command":"cargo test"}}}}}}\n'
IFS= read -r approval_reply
case "$approval_reply" in
  *'"behavior":"allow"'*) ;;
  *) echo "expected allow reply, got: $approval_reply" >&2; exit 94 ;;
esac
# 3. Interactive AskUserQuestion control_request
printf '{{"type":"control_request","request_id":"creq_q_1","request":{{"subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":"toolu_q_1","input":{{"questions":[{{"header":"Deploy","question":"Pick target?","multiSelect":false,"options":[{{"label":"Staging","description":"Test env"}},{{"label":"Prod","description":"Live env"}}]}}]}}}}}}\n'
IFS= read -r q_reply
case "$q_reply" in
  *'"behavior":"allow"'*'"Pick target?":"Staging"'*) ;;
  *) echo "expected question answer reply, got: $q_reply" >&2; exit 95 ;;
esac
# 4. Tool result + rate limit + result with contextWindow
printf '{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"toolu_edit_1","content":"updated","is_error":false}}]}}}}\n'
printf '{{"type":"rate_limit_event","rate_limit_info":{{"status":"allowed","rateLimitType":"five_hour","utilization":0.2,"resetsAt":1800000000}}}}\n'
printf '{{"type":"result","result":"all done","session_id":"claude_int_1","is_error":false,"usage":{{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":20}},"modelUsage":{{"claude-sonnet-4-6":{{"contextWindow":200000}}}}}}\n'
"#,
            target_file.display()
        );
        crate::test_program::write(&stub, script).unwrap();

        let store = Arc::new(
            PermissionPolicyStore::open(home.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&store))));

        let adapter = ClaudeAdapter::new();
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&store),
            project_id: Some("prj_1".into()),
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });
        adapter.set_session_extras(RuntimeSessionExtras {
            message_item: None,
            effort: Some(ModelEffort::High),
            fast: None,
            extra_env: HashMap::from([("BOSUN_THREAD_ID".into(), "thr_c_int".into())]),
            task_mcp: None,
        });
        adapter.set_attachments(vec![attached_file]);

        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_c_int".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::ApprovalRequired,
                model: None,
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let broker_task = Arc::clone(&broker);
        let collector = tokio::spawn(async move {
            let mut seen = Vec::new();
            while let Some(ev) = ev_rx.recv().await {
                match &ev {
                    TurnEvent::ApprovalRequested {
                        request_id, bind, ..
                    } => {
                        broker_task
                            .resolve_approval(
                                "thr_c_int",
                                request_id,
                                bind,
                                ApprovalChoice::ApproveOnce,
                                ApprovalScope::Once,
                                None,
                                None,
                                "dev_client",
                            )
                            .unwrap();
                    }
                    TurnEvent::QuestionRequested {
                        item_id,
                        request_id,
                        bind,
                        ..
                    } => {
                        let mut ans = BTreeMap::new();
                        ans.insert(
                            "q1".into(),
                            QuestionAnswerEntry {
                                selected: vec!["Staging".into()],
                                other: None,
                                note: None,
                            },
                        );
                        broker_task
                            .resolve_question(
                                "thr_c_int",
                                item_id,
                                request_id,
                                bind,
                                "user",
                                ans,
                                false,
                                "dev_client",
                            )
                            .unwrap();
                    }
                    _ => {}
                }
                seen.push(ev);
            }
            seen
        });

        let turn = adapter
            .send_turn(
                TurnRequest {
                    prompt: "please edit and deploy".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .unwrap();
        assert_eq!(turn.text, "all done");

        let events = collector.await.unwrap();
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ToolCallStarted { call_id, name, kind, .. }
            if call_id == "toolu_edit_1" && name == "Edit" && kind == "file_change"
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ToolCallCompleted { call_id, diff: Some(d), is_error: false, .. }
            if call_id == "toolu_edit_1" && d.contains("-old line") && d.contains("+new line")
        )));
        assert!(events
            .iter()
            .any(|e| matches!(e, TurnEvent::ApprovalResolved { decision, .. } if decision == "approve_once")));
        assert!(events
            .iter()
            .any(|e| matches!(e, TurnEvent::QuestionResolved { declined: false, .. })));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::RateLimitUpdate {
                runtime: RuntimeId::Claude,
                window: LimitWindowKind::FiveHour,
                limited: false,
                ..
            }
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ContextUsageUpdate {
                used: 120,
                size: 200_000
            }
        )));
        adapter.shutdown().await.unwrap();
    }

    #[test]
    fn an_edit_that_asks_first_shows_its_lines() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("math.ts");
        std::fs::write(&file, "old").unwrap();
        let input = json!({ "file_path": file, "old_string": "old", "new_string": "new\u{202e}" });
        let shown = approval_changes("Edit", &input, dir.path()).unwrap();
        assert_eq!((&shown[0]["path"], &shown[0]["kind"]), (&json!("math.ts"), &json!("update")));
        assert_eq!((&shown[0]["additions"], &shown[0]["deletions"]), (&json!(1), &json!(1)));
        let diff = shown[0]["diff"].as_str().unwrap();
        assert!(diff.contains("-old") && diff.contains("+new\\u{202e}"), "{diff}");

        let created = json!({ "file_path": dir.path().join("new.ts"), "content": "a\nb\n" });
        let shown = approval_changes("Write", &created, dir.path()).unwrap();
        assert_eq!((&shown[0]["kind"], &shown[0]["additions"]), (&json!("add"), &json!(2)));
        assert_eq!(approval_changes("Bash", &json!({ "command": "ls" }), dir.path()), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_policy_auto_allows_confined_edit_and_handles_declined_question() {
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let target = dir.path().join("auto.rs");
        std::fs::write(&target, "old").unwrap();
        let stub = dir.path().join("fake-claude-auto.sh");
        let script = format!(
            r#"#!/bin/sh
IFS= read -r _initialize
printf '{{"type":"system","subtype":"init","session_id":"claude_auto_1"}}\n'
IFS= read -r _mode
IFS= read -r _user
# Confined Edit under AutoEdit MUST be auto-allowed immediately without prompting
printf '{{"type":"control_request","request_id":"creq_auto_1","request":{{"subtype":"can_use_tool","tool_name":"Edit","tool_use_id":"toolu_auto_1","input":{{"file_path":"{}","old_string":"old","new_string":"new"}}}}}}\n'
IFS= read -r edit_reply
case "$edit_reply" in
  *'"behavior":"allow"'*) ;;
  *) echo "expected auto-allow, got: $edit_reply" >&2; exit 91 ;;
esac
# Declined AskUserQuestion MUST reply deny
printf '{{"type":"control_request","request_id":"creq_q_decl","request":{{"subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":"toolu_q_decl","input":{{"questions":[{{"question":"Continue?","options":[{{"label":"Yes"}}]}}]}}}}}}\n'
IFS= read -r q_reply
case "$q_reply" in
  *'"behavior":"deny"'*) ;;
  *) echo "expected deny on declined question, got: $q_reply" >&2; exit 92 ;;
esac
printf '{{"type":"result","result":"done-auto","session_id":"claude_auto_1","is_error":false,"usage":{{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0}}}}\n'
"#,
            target.display()
        );
        crate::test_program::write(&stub, script).unwrap();

        let store = Arc::new(
            PermissionPolicyStore::open(home.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&store))));

        let adapter = ClaudeAdapter::new();
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&store),
            project_id: Some("prj_auto".into()),
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });
        // Live mode update to AutoEdit takes effect before control_request evaluation.
        adapter.update_mode(PermissionMode::AutoEdit);

        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_c_auto".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::ApprovalRequired,
                model: None,
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let broker_task = Arc::clone(&broker);
        let collector = tokio::spawn(async move {
            let mut seen = Vec::new();
            while let Some(ev) = ev_rx.recv().await {
                if let TurnEvent::QuestionRequested {
                    item_id,
                    request_id,
                    bind,
                    ..
                } = &ev
                {
                    broker_task
                        .resolve_question(
                            "thr_c_auto",
                            item_id,
                            request_id,
                            bind,
                            "user",
                            BTreeMap::new(),
                            true,
                            "dev_client",
                        )
                        .unwrap();
                }
                seen.push(ev);
            }
            seen
        });

        let turn = adapter
            .send_turn(
                TurnRequest {
                    prompt: "go".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .unwrap();
        assert_eq!(turn.text, "done-auto");

        let events = collector.await.unwrap();
        // No ApprovalRequested card was emitted because AutoEdit auto-allowed the confined edit!
        assert!(!events
            .iter()
            .any(|e| matches!(e, TurnEvent::ApprovalRequested { .. })));
        assert!(events
            .iter()
            .any(|e| matches!(e, TurnEvent::QuestionResolved { declined: true, .. })));
        adapter.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn claude_auth_retry_warns_once_and_recovers_after_two_retries() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("claude-auth-recover.sh");
        crate::test_program::write(
            &stub,
            r#"#!/bin/sh
read -r _line
printf '{"type":"system","subtype":"init","session_id":"sess_recover_1","model":"sluice/claude-haiku-5-5"}\n'
printf '{"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":500,"error_status":401,"error":"authentication_failed","detail":"secret-token-must-not-leak"}\n'
printf '{"type":"system","subtype":"api_retry","attempt":2,"max_retries":10,"retry_delay_ms":1000,"error_status":401,"error":"authentication_failed"}\n'
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"Recovered OK"}]}}\n'
printf '{"type":"result","subtype":"success","is_error":false,"session_id":"sess_recover_1","result":"Recovered OK","usage":{"input_tokens":5,"output_tokens":3}}\n'
"#,
        )
        .unwrap();

        let adapter = ClaudeAdapter::new();
        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_c_recover".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::ReadOnly,
                model: Some("haiku".into()),
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let turn = adapter
            .send_turn(
                TurnRequest {
                    prompt: "hello".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .unwrap();
        assert_eq!(turn.text, "Recovered OK");

        let mut events = Vec::new();
        while let Ok(ev) = ev_rx.try_recv() {
            events.push(ev);
        }
        let auth_notices: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, TurnEvent::Notice { code, .. } if code == "runtime_auth_retry"))
            .collect();
        assert_eq!(auth_notices.len(), 1, "should warn exactly once");
        let serialized = serde_json::to_string(&events).unwrap();
        assert!(!serialized.contains("secret-token-must-not-leak"));
        adapter.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn claude_persistent_401_auth_retry_fails_boundedly_and_drops_process() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("claude-auth-loop.sh");
        crate::test_program::write(
            &stub,
            r#"#!/bin/sh
read -r _line
printf '{"type":"system","subtype":"init","session_id":"sess_loop_1","model":"sluice/claude-haiku-5-5"}\n'
printf '{"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":500,"error_status":401,"error":"authentication_failed","detail":"private-provider-body"}\n'
printf '{"type":"system","subtype":"api_retry","attempt":2,"max_retries":10,"retry_delay_ms":1000,"error_status":401,"error":"authentication_failed"}\n'
printf '{"type":"system","subtype":"api_retry","attempt":3,"max_retries":10,"retry_delay_ms":2000,"error_status":401,"error":"authentication_failed"}\n'
# Simulate CLI sleeping 60s before next retry — Bosun must fail boundedly BEFORE sleeping!
sleep 60
"#,
        )
        .unwrap();

        let adapter = ClaudeAdapter::new();
        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_c_loop".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::ReadOnly,
                model: Some("haiku".into()),
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let started = std::time::Instant::now();
        let err = adapter
            .send_turn(
                TurnRequest {
                    prompt: "hello".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .expect_err("persistent 401 retries must fail boundedly");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "must fail boundedly without waiting for 60s sleep, elapsed={:?}",
            started.elapsed()
        );
        assert!(err.to_string().contains("登录已失效"), "{err}");
        assert!(!adapter.is_alive().await, "dead-auth subprocess must be dropped");

        let mut events = Vec::new();
        while let Ok(ev) = ev_rx.try_recv() {
            events.push(ev);
        }
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, TurnEvent::Notice { code, .. } if code == "runtime_auth_retry"))
                .count(),
            1
        );
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::Failed { class, retryable: false, .. } if class == "runtime_unavailable"
        )));
        let serialized = serde_json::to_string(&events).unwrap();
        assert!(!serialized.contains("private-provider-body"));
    }

    #[test]
    fn claude_parses_thinking_lifecycle_redacted_and_compaction() {
        let start = parse_claude_stream_events(
            r#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}}"#,
        );
        assert!(matches!(
            start.as_slice(),
            [ClaudeStreamLine::ThinkingStart { index: 0 }]
        ));

        let delta = parse_claude_stream_events(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"analyzing..."}}}"#,
        );
        assert!(matches!(
            delta.as_slice(),
            [ClaudeStreamLine::ReasoningDelta(t)] if t == "analyzing..."
        ));

        let stop = parse_claude_stream_events(
            r#"{"type":"stream_event","event":{"type":"content_block_stop","index":0}}"#,
        );
        assert!(matches!(
            stop.as_slice(),
            [ClaudeStreamLine::ContentBlockStop { index: 0 }]
        ));

        let compact = parse_claude_stream_events(r#"{"type":"system","subtype":"compact_boundary"}"#);
        assert!(matches!(compact.as_slice(), [ClaudeStreamLine::Compaction]));
    }

    #[test]
    fn claude_launch_env_sets_loopback_no_proxy() {
        let env = claude_launch_env();
        for key in ["NO_PROXY", "no_proxy"] {
            let val = env.get(key).expect("loopback NO_PROXY must be set");
            let entries: Vec<&str> = val.split(',').map(str::trim).collect();
            assert!(entries.contains(&"127.0.0.1"), "{key}={val}");
            assert!(entries.contains(&"localhost"), "{key}={val}");
            assert!(entries.contains(&"[::1]"), "{key}={val}");
        }
    }

    #[tokio::test]
    async fn claude_allows_bosun_task_mcp_tools_directly_without_bypassing_third_party_mcp() {
        use crate::approvals::{InteractionBroker, PermissionPolicyStore};
        use crate::runtimes::{RuntimeInteractionCtx, RuntimeSessionExtras, TaskMcpEndpointConfig};

        let dir = tempfile::tempdir().unwrap();
        let log_file = dir.path().join("claude-mcp-log.jsonl");
        let stub = dir.path().join("claude-mcp-stub.sh");
        crate::test_program::write(
            &stub,
            format!(
                r#"#!/bin/sh
LOG="{}"
read -r _initialize
read -r _prompt
printf '{{"type":"system","subtype":"init","session_id":"sess_bmcp_1"}}\n'
# 1. Bosun task MCP tool in read_only mode must be allowed directly into TaskMcpServer.
printf '{{"type":"control_request","request_id":"req_bosun_1","request":{{"subtype":"can_use_tool","tool_name":"mcp__bosun__list_targets","input":{{}}}}}}\n'
read -r r1
printf '%s\n' "$r1" >> "$LOG"
# 2. Third-party MCP tool in read_only mode must NOT be auto-allowed by the Bosun bypass.
printf '{{"type":"control_request","request_id":"req_third_1","request":{{"subtype":"can_use_tool","tool_name":"mcp__linear__create_issue","input":{{"title":"x"}}}}}}\n'
read -r r2
printf '%s\n' "$r2" >> "$LOG"
printf '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"mcp-checked"}}]}}}}\n'
printf '{{"type":"result","subtype":"success","is_error":false,"session_id":"sess_bmcp_1","result":"mcp-checked"}}\n'
"#,
                log_file.display()
            ),
        )
        .unwrap();

        let permissions = Arc::new(
            PermissionPolicyStore::open(dir.path(), "dev_m_test", PermissionMode::FullAccess)
                .unwrap(),
        );
        permissions.set_thread_mode("thr_c_bmcp", PermissionMode::ReadOnly);
        let broker = Arc::new(InteractionBroker::new("dev_m_test", Some(Arc::clone(&permissions))));

        let adapter = ClaudeAdapter::new();
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&permissions),
            project_id: Some("prj_demo".into()),
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ReadOnly,
        });
        adapter.set_session_extras(RuntimeSessionExtras {
            message_item: None,
            effort: None,
            fast: None,
            extra_env: HashMap::new(),
            task_mcp: Some(TaskMcpEndpointConfig {
                url: "http://127.0.0.1:45124/mcp".into(),
                auth_header: "Bearer test-token".into(),
                catalog_id: "cat_test_1".into(),
                guidance: "Bosun orchestration v1".into(),
                is_child: false,
            }),
        });
        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_c_bmcp".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::ReadOnly,
                model: None,
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let turn = adapter
            .send_turn(
                TurnRequest {
                    prompt: "check".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .unwrap();
        assert_eq!(turn.text, "mcp-checked");

        let mut events = Vec::new();
        while let Ok(ev) = ev_rx.try_recv() {
            events.push(ev);
        }
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, TurnEvent::ApprovalRequested { .. })),
            "neither bosun read_only bypass nor third-party read_only deny should emit spurious approvals"
        );

        let logged = std::fs::read_to_string(&log_file).unwrap();
        let lines: Vec<Value> = logged
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["response"]["request_id"], "req_bosun_1");
        assert_eq!(lines[0]["response"]["response"]["behavior"], "allow");
        assert_eq!(lines[1]["response"]["request_id"], "req_third_1");
        assert_eq!(lines[1]["response"]["response"]["behavior"], "deny");

        adapter.shutdown().await.unwrap();
    }
}
