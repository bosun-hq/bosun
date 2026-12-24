//! Official Claude Code (`claude`) `stream-json` adapter driver with 5-minute idle release,
//! transparent `--resume <session_id>`, live tool/diff events, rate-limit & context usage tracking,
//! and interactive `control_request` (`can_use_tool` / `AskUserQuestion`) mediation.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, Mutex};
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
use crate::runtimes::agent_group::{AgentGroup, AgentGroupGuard};
use crate::runtimes::discovery::find_runtime_binary;
use crate::runtimes::{
    build_unified_diff, ensure_loopback_no_proxy, format_attachment_prompt_suffix,
    is_native_secret_prompt, merge_extra_env, model_effort_str, new_interaction_id,
    parse_shell_command_segments, scrubbed_base_env, unified_diff_hunk, AdapterError,
    AdapterFuture, RuntimeAdapter, RuntimeInteractionCtx, RuntimeSessionConfig,
    RuntimeSessionExtras, TurnEvent, TurnRequest, TurnResult,
};

/// Scrubbed launch environment for `claude`, matching `apps/bosund/src/adapters/claude/launch.ts`.
pub fn claude_launch_env() -> HashMap<String, String> {
    let mut env = scrubbed_base_env();
    env.insert("CLAUDE_CODE_ENTRYPOINT".to_owned(), "bosun".to_owned());
    env.insert("DISABLE_TELEMETRY".to_owned(), "1".to_owned());
    env.insert("DISABLE_ERROR_REPORTING".to_owned(), "1".to_owned());
    ensure_loopback_no_proxy(&mut env);
    env
}

/// Scrubbed launch environment for `claude` merged with session `extra_env` (`BOSUN_*`, etc.).
pub fn claude_launch_env_with_extra(extra: &HashMap<String, String>) -> HashMap<String, String> {
    let mut env = claude_launch_env();
    merge_extra_env(&mut env, extra);
    env.insert("CLAUDE_CODE_ENTRYPOINT".to_owned(), "bosun".to_owned());
    ensure_loopback_no_proxy(&mut env);
    env
}

/// Maps Bosun permission modes onto Claude CLI `--permission-mode` values.
pub fn claude_permission_flag(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::ReadOnly => "plan",
        PermissionMode::ApprovalRequired => "default",
        PermissionMode::AutoEdit => "acceptEdits",
        PermissionMode::Auto => "acceptEdits",
        PermissionMode::FullAccess => "bypassPermissions",
    }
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
        "TodoWrite" => "plan",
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
        Some(ref s) if s.starts_with("seven_day") => LimitWindowKind::Weekly,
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
    },
    Ignored,
}

/// Parses one NDJSON line emitted by `claude --output-format stream-json` into all normalized
/// stream events contained in that frame (multi-block `assistant`/`user` messages, `control_request`,
/// `rate_limit_event`, `result` + `contextWindow`, etc.).
pub fn parse_claude_stream_events(line: &str) -> Vec<ClaudeStreamLine> {
    let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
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
            vec![ClaudeStreamLine::RateLimit {
                window,
                remaining,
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
            }];
            if let Some(size) = extract_claude_context_window(&v, None) {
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

async fn write_claude_stdin<W: AsyncWrite + Unpin>(stdin: &Arc<Mutex<W>>, payload: &Value) {
    let mut guard = stdin.lock().await;
    let _ = guard.write_all(format!("{payload}\n").as_bytes()).await;
    let _ = guard.flush().await;
}

fn extract_plan_markdown(input: &Value) -> String {
    if let Some(plan) = input
        .get("plan")
        .or_else(|| input.get("markdown"))
        .and_then(Value::as_str)
    {
        if !plan.trim().is_empty() {
            return plan.to_owned();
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
            return rendered.join("\n");
        }
    }
    serde_json::to_string_pretty(input).unwrap_or_else(|_| "{}".to_owned())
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

fn build_claude_policy_and_binding(
    tool_name: &str,
    input: &Value,
    cwd: &Path,
    project_root: &Path,
    project_id: Option<&str>,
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
            let action = json!({
                "command": { "shell": cmd },
                "cwd": cwd_str,
                "options": Value::Object(options),
            });
            let pa = ApprovalPolicyAction {
                kind: Some(ActionKind::Command),
                tool: "Bash".to_owned(),
                shell_segments: parse_shell_command_segments(cmd),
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
            });
            (pa, ApprovalType::Command, action, summary, detail)
        }
        "file_change" => {
            let raw_path = file_tool_path(input).unwrap_or("");
            let cls = classify_approval_path(project_root, raw_path);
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
            });
            let pa = ApprovalPolicyAction {
                kind: Some(action_kind),
                tool: tool_name.to_owned(),
                paths: cls.canonical.into_iter().collect(),
                lexical_paths: cls.lexical.into_iter().collect(),
                outside_project: cls.outside_project,
                path_targets_unknown: !cls.resolved,
                protected_edit: cls.protected_path
                    || cls.regular_file_or_new != Some(true)
                    || (tool_name == "NotebookEdit"
                        && input["edit_mode"].as_str() == Some("delete")),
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
            });
            let outside = cls.as_ref().is_some_and(|c| c.outside_project);
            let confined_read = !denied
                && !outside
                && (raw_path.is_empty()
                    || cls
                        .as_ref()
                        .is_some_and(|c| c.resolved && c.canonical.is_some()));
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

    let exact_key = compute_exact_action_key(
        project_id,
        Some(&cwd_str),
        Some("claude"),
        approval_type,
        &action,
    )
    .ok();
    policy_action.exact_action_key = exact_key.clone();
    if let Some(obj) = detail.as_object_mut() {
        obj.insert("action".to_owned(), action.clone());
    }
    (policy_action, approval_type, action, summary, detail, exact_key)
}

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
    if subtype != "can_use_tool" {
        let ack = json!({
            "type": "control_response",
            "response": {
                "subtype": "error",
                "request_id": request_id,
                "error": format!("Unsupported control request subtype: {subtype}"),
            }
        });
        write_claude_stdin(&stdin, &ack).await;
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
            write_claude_stdin(&stdin, &allow).await;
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
            write_claude_stdin(&stdin, &deny).await;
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
            write_claude_stdin(&stdin, &deny).await;
            return;
        };
        let q_req_id = new_interaction_id("qst");
        let item_id = new_interaction_id("itm");
        let questions_val = serde_json::to_value(&questions).unwrap_or_else(|_| json!([]));
        let bind = compute_question_bind(&q_req_id, &questions_val, &runtime_gen)
            .unwrap_or_else(|_| sha256_b64u(&q_req_id));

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
        let reply = match rx.await {
            Ok(res) if !res.decline && !res.cancelled => {
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(TurnEvent::QuestionResolved {
                        item_id,
                        request_id: q_req_id,
                        declined: false,
                    });
                }
                let updated = build_claude_question_updated_input(&input, &questions, &res.answer);
                build_claude_control_allow(&request_id, updated, tool_use_id.as_deref())
            }
            _ => {
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(TurnEvent::QuestionResolved {
                        item_id,
                        request_id: q_req_id,
                        declined: true,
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
        write_claude_stdin(&stdin, &reply).await;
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
            write_claude_stdin(&stdin, &deny).await;
            return;
        };
        let markdown = extract_plan_markdown(&input);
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
        let reply = match rx.await {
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
                build_claude_control_allow(&request_id, updated, tool_use_id.as_deref())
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
                let msg = res
                    .feedback
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("The user declined the plan and requested changes.");
                build_claude_control_deny(&request_id, msg, cancelled, tool_use_id.as_deref())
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
        write_claude_stdin(&stdin, &reply).await;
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
            write_claude_stdin(&stdin, &reply).await;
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
        write_claude_stdin(&stdin, &reply).await;
        return;
    };

    let project_root = ctx.project_root.clone().unwrap_or_else(|| cwd.clone());
    let (policy_action, approval_type, action, summary, mut detail, exact_key) =
        build_claude_policy_and_binding(
            &tool_name,
            &input,
            &cwd,
            &project_root,
            ctx.project_id.as_deref(),
        );
    let eval_ctx = PolicyEvalContext {
        project: ctx.project_id.clone(),
        thread: Some(thread_id.clone()),
        runtime_gen: Some(runtime_gen.clone()),
    };
    let effective_mode = ctx
        .permissions
        .thread_mode(&thread_id)
        .unwrap_or(ctx.mode);

    match ctx
        .permissions
        .evaluate(effective_mode, &policy_action, &eval_ctx)
    {
        RuleEffect::Allow => {
            let allow = build_claude_control_allow(&request_id, input, tool_use_id.as_deref());
            write_claude_stdin(&stdin, &allow).await;
        }
        RuleEffect::Deny => {
            let deny = build_claude_control_deny(
                &request_id,
                "Bosun policy denies this action.",
                false,
                tool_use_id.as_deref(),
            );
            write_claude_stdin(&stdin, &deny).await;
        }
        RuleEffect::Ask => {
            let apr_id = new_interaction_id("apr");
            let item_id = new_interaction_id("itm");
            let eligible = !policy_action.protected_edit && !policy_action.outside_project;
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
                reason: request
                    .get("decision_reason")
                    .or_else(|| request.get("description"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                title: request
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                cwd: Some(cwd.to_string_lossy().into_owned()),
                path: file_tool_path(&input).map(str::to_owned),
                command: input.get("command").cloned(),
                changes: None,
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
                thread_id,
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

            let reply = match rx.await {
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
                    build_claude_control_deny(
                        &request_id,
                        "The user declined this action.",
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
            write_claude_stdin(&stdin, &reply).await;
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
    stdin: Arc<Mutex<ChildStdin>>,
    stdout_lines: Lines<BufReader<ChildStdout>>,
    runtime_gen: String,
}

#[derive(Default)]
struct ClaudeHooks {
    interaction_ctx: Option<RuntimeInteractionCtx>,
    extras: RuntimeSessionExtras,
    mode_override: Option<PermissionMode>,
    attachments: Vec<PathBuf>,
}

struct ClaudeState {
    process: Option<ClaudeProcess>,
    session_id: Option<String>,
    config: Option<RuntimeSessionConfig>,
}

/// Official `claude` (`stream-json`) adapter with idle release + `--resume`, interactive
/// approvals/questions, tool calls/diffs, live rate-limit/context usage, effort & extra env.
pub struct ClaudeAdapter {
    group: AgentGroup,
    state: Mutex<ClaudeState>,
    hooks: Arc<StdMutex<ClaudeHooks>>,
    active_stdin: Arc<Mutex<Option<Arc<Mutex<ChildStdin>>>>>,
    alive: Arc<AtomicBool>,
    interrupt_flag: Arc<AtomicBool>,
}

impl ClaudeAdapter {
    pub fn new() -> Self {
        Self {
            group: AgentGroup::default(),
            state: Mutex::new(ClaudeState {
                process: None,
                session_id: None,
                config: None,
            }),
            hooks: Arc::new(StdMutex::new(ClaudeHooks::default())),
            active_stdin: Arc::new(Mutex::new(None)),
            alive: Arc::new(AtomicBool::new(false)),
            interrupt_flag: Arc::new(AtomicBool::new(false)),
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

    fn take_attachments(&self) -> Vec<PathBuf> {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut g.attachments)
    }

    async fn spawn_process(
        &self,
        config: &RuntimeSessionConfig,
    ) -> Result<ClaudeProcess, AdapterError> {
        let binary = Self::resolve_binary(config)?;
        let (interaction_ctx, extras, mode_override) = self.snapshot_hooks();
        let mut effective_cfg = config.clone();
        if let Some(mode) = mode_override {
            effective_cfg.mode = mode;
        }
        let args = build_claude_args_with_extras(&effective_cfg, &extras, interaction_ctx.is_some());
        let env = claude_launch_env_with_extra(&extras.extra_env);

        let mut cmd = Command::new(&binary);
        cmd.args(&args)
            .current_dir(&config.cwd)
            .env_clear()
            .envs(&env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        AgentGroup::prepare(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| AdapterError::Io(RuntimeId::Claude, e))?;
        let group = self.group.track(&child);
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

        Ok(ClaudeProcess {
            group,
            child,
            stdin,
            stdout_lines: BufReader::new(stdout).lines(),
            runtime_gen: new_interaction_id("gen"),
        })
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

    fn start_or_resume<'a>(
        &'a self,
        config: RuntimeSessionConfig,
    ) -> AdapterFuture<'a, Result<String, AdapterError>> {
        Box::pin(async move {
            let proc = self.spawn_process(&config).await?;
            let remembered = config.native_session_id.clone();
            let mut st = self.state.lock().await;
            st.process = Some(proc);
            if let Some(ref sid) = remembered {
                st.session_id = Some(sid.clone());
            }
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

            // Transparently cold-start with `--resume <session_id>` if released while idle!
            if st.process.is_none() {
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
                let proc = self.spawn_process(&cfg).await?;
                st.process = Some(proc);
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
            let mut image_blocks: Vec<Value> = Vec::new();
            let mut non_image_files: Vec<PathBuf> = Vec::new();
            for path in &attachments {
                if let Some((b64, mime, _, _)) = crate::tool_images::encode_image_file_base64(path) {
                    image_blocks.push(json!({
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": mime,
                            "data": b64,
                        }
                    }));
                } else {
                    non_image_files.push(path.clone());
                }
            }
            let prompt_text = match format_attachment_prompt_suffix(&non_image_files) {
                Some(suffix) if !req.prompt.is_empty() => format!("{}\n\n{suffix}", req.prompt),
                Some(suffix) => suffix,
                None => req.prompt,
            };

            let mut accumulated = String::new();
            let mut saw_stream_text_delta = false;
            let mut saw_stream_thinking = false;
            let mut thinking_seq: u64 = 0;
            let mut active_thinking: Option<(Option<usize>, String, std::time::Instant, String)> =
                None;
            let mut observed_sid = st.session_id.clone();
            let mut active_tools: HashMap<String, (String, Option<String>)> = HashMap::new();
            let mut control_tasks: Vec<tokio::task::JoinHandle<()>> = Vec::new();
            let mut auth_retry_reported = false;
            let mut consecutive_auth_retries: u32 = 0;
            let mut saw_auth_error: Option<String> = None;
            let mut bounded_auth_failure: Option<String> = None;

            let proc = st.process.as_mut().unwrap();
            let runtime_gen = proc.runtime_gen.clone();
            let stdin_arc = Arc::clone(&proc.stdin);

            let user_content = if image_blocks.is_empty() {
                Value::String(prompt_text)
            } else {
                let mut blocks = image_blocks;
                if !prompt_text.is_empty() {
                    blocks.push(json!({ "type": "text", "text": prompt_text }));
                }
                Value::Array(blocks)
            };
            let user_msg = json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": user_content
                }
            });
            {
                let mut s = stdin_arc.lock().await;
                s.write_all(format!("{user_msg}\n").as_bytes())
                    .await
                    .map_err(|e| AdapterError::Io(RuntimeId::Claude, e))?;
                s.flush()
                    .await
                    .map_err(|e| AdapterError::Io(RuntimeId::Claude, e))?;
            }

            while let Some(line) = proc
                .stdout_lines
                .next_line()
                .await
                .map_err(|e| AdapterError::Io(RuntimeId::Claude, e))?
            {
                let events = parse_claude_stream_events(&line);
                if events.is_empty() {
                    debug!("skipping unparsed claude stream line");
                    continue;
                }

                // Process non-terminal events first (e.g. ContextUsage accompanying Result).
                let mut result_event = None;
                for parsed in events {
                    match parsed {
                        ClaudeStreamLine::Init { session_id, .. } => {
                            observed_sid = Some(session_id.clone());
                            if let Some(ref tx) = events_tx {
                                let _ = tx.send(TurnEvent::SessionStarted {
                                    native_session_id: session_id,
                                });
                            }
                        }
                        ClaudeStreamLine::ApiRetry {
                            attempt,
                            error_status,
                            error,
                            ..
                        } => {
                            let is_auth = error_status == Some(401)
                                || error
                                    .as_deref()
                                    .is_some_and(is_claude_auth_error_code);
                            if is_auth {
                                consecutive_auth_retries =
                                    consecutive_auth_retries.saturating_add(1).max(attempt);
                                if !auth_retry_reported {
                                    auth_retry_reported = true;
                                    if let Some(ref tx) = events_tx {
                                        let _ = tx.send(TurnEvent::Notice {
                                            level: "warning".to_owned(),
                                            code: "runtime_auth_retry".to_owned(),
                                            text: "Authentication failed. The runtime is retrying."
                                                .to_owned(),
                                        });
                                    }
                                }
                                if consecutive_auth_retries >= CLAUDE_MAX_CONSECUTIVE_AUTH_RETRIES
                                {
                                    bounded_auth_failure = Some(
                                        "Claude authentication failed (HTTP 401 authentication_failed). Please check your Claude login (/login) or provider credentials on this machine."
                                            .to_owned(),
                                    );
                                    break;
                                }
                            }
                        }
                        ClaudeStreamLine::AssistantError { error, text } => {
                            if is_claude_auth_error_code(&error) {
                                saw_auth_error = Some(if text.is_empty() {
                                    "Not logged in · Please run /login".to_owned()
                                } else {
                                    text
                                });
                            }
                        }
                        ClaudeStreamLine::TextDelta(t) => {
                            if let Some((_, item_id, started_at, buf)) = active_thinking.take() {
                                if let Some(ref tx) = events_tx {
                                    let _ = tx.send(TurnEvent::ReasoningCompleted {
                                        item_id,
                                        summary: Vec::new(),
                                        text: (!buf.trim().is_empty()).then_some(buf),
                                        duration_ms: Some(
                                            started_at.elapsed().as_millis().max(1) as u64,
                                        ),
                                    });
                                }
                            }
                            consecutive_auth_retries = 0;
                            saw_stream_text_delta = true;
                            accumulated.push_str(&t);
                            if let Some(ref tx) = events_tx {
                                let _ = tx.send(TurnEvent::TextDelta { text: t });
                            }
                        }
                        ClaudeStreamLine::AssistantText(t) => {
                            if let Some((_, item_id, started_at, buf)) = active_thinking.take() {
                                if let Some(ref tx) = events_tx {
                                    let _ = tx.send(TurnEvent::ReasoningCompleted {
                                        item_id,
                                        summary: Vec::new(),
                                        text: (!buf.trim().is_empty()).then_some(buf),
                                        duration_ms: Some(
                                            started_at.elapsed().as_millis().max(1) as u64,
                                        ),
                                    });
                                }
                            }
                            consecutive_auth_retries = 0;
                            if !saw_stream_text_delta {
                                accumulated.push_str(&t);
                                if let Some(ref tx) = events_tx {
                                    let _ = tx.send(TurnEvent::TextDelta { text: t });
                                }
                            }
                        }
                        ClaudeStreamLine::ThinkingStart { index } => {
                            saw_stream_thinking = true;
                            if let Some((_, item_id, started_at, buf)) = active_thinking.take() {
                                if let Some(ref tx) = events_tx {
                                    let _ = tx.send(TurnEvent::ReasoningCompleted {
                                        item_id,
                                        summary: Vec::new(),
                                        text: (!buf.trim().is_empty()).then_some(buf),
                                        duration_ms: Some(
                                            started_at.elapsed().as_millis().max(1) as u64,
                                        ),
                                    });
                                }
                            }
                            thinking_seq += 1;
                            let item_id = format!("claude_think_{thinking_seq}");
                            if let Some(ref tx) = events_tx {
                                let _ = tx.send(TurnEvent::ReasoningStarted {
                                    item_id: item_id.clone(),
                                    started_at_ms: Some(chrono::Utc::now().timestamp_millis()),
                                });
                            }
                            active_thinking = Some((
                                Some(index),
                                item_id,
                                std::time::Instant::now(),
                                String::new(),
                            ));
                        }
                        ClaudeStreamLine::ContentBlockStop { index } => {
                            if active_thinking
                                .as_ref()
                                .is_some_and(|(idx, ..)| *idx == Some(index))
                            {
                                if let Some((_, item_id, started_at, buf)) = active_thinking.take()
                                {
                                    if let Some(ref tx) = events_tx {
                                        let _ = tx.send(TurnEvent::ReasoningCompleted {
                                            item_id,
                                            summary: Vec::new(),
                                            text: (!buf.trim().is_empty()).then_some(buf),
                                            duration_ms: Some(
                                                started_at.elapsed().as_millis().max(1) as u64,
                                            ),
                                        });
                                    }
                                }
                            }
                        }
                        ClaudeStreamLine::ReasoningDelta(t) => {
                            // If thinking already streamed via stream_event deltas and closed, skip duplicate assistant snapshot.
                            let from_assistant_dup = saw_stream_thinking && active_thinking.is_none();
                            if !from_assistant_dup {
                                if active_thinking.is_none() {
                                    thinking_seq += 1;
                                    let item_id = format!("claude_think_{thinking_seq}");
                                    if let Some(ref tx) = events_tx {
                                        let _ = tx.send(TurnEvent::ReasoningStarted {
                                            item_id: item_id.clone(),
                                            started_at_ms: Some(
                                                chrono::Utc::now().timestamp_millis(),
                                            ),
                                        });
                                    }
                                    active_thinking = Some((
                                        None,
                                        item_id,
                                        std::time::Instant::now(),
                                        String::new(),
                                    ));
                                }
                                if let Some((_, item_id, _, buf)) = active_thinking.as_mut() {
                                    buf.push_str(&t);
                                    if let Some(ref tx) = events_tx {
                                        let _ = tx.send(TurnEvent::ReasoningItemDelta {
                                            item_id: item_id.clone(),
                                            text: t,
                                        });
                                    }
                                }
                            }
                        }
                        ClaudeStreamLine::RedactedThinking => {
                            if active_thinking.is_none() && !saw_stream_thinking {
                                thinking_seq += 1;
                                let item_id = format!("claude_think_{thinking_seq}");
                                if let Some(ref tx) = events_tx {
                                    let _ = tx.send(TurnEvent::ReasoningCompleted {
                                        item_id,
                                        summary: Vec::new(),
                                        text: None,
                                        duration_ms: None,
                                    });
                                }
                            }
                        }
                        ClaudeStreamLine::Compaction => {
                            if let Some(ref tx) = events_tx {
                                let _ = tx.send(TurnEvent::CompactionCompleted);
                            }
                        }
                        ClaudeStreamLine::ToolUse {
                            call_id,
                            name,
                            input,
                        } => {
                            if let Some((_, item_id, started_at, buf)) = active_thinking.take() {
                                if let Some(ref tx) = events_tx {
                                    let _ = tx.send(TurnEvent::ReasoningCompleted {
                                        item_id,
                                        summary: Vec::new(),
                                        text: (!buf.trim().is_empty()).then_some(buf),
                                        duration_ms: Some(
                                            started_at.elapsed().as_millis().max(1) as u64,
                                        ),
                                    });
                                }
                            }
                            consecutive_auth_retries = 0;
                            if name == "TodoWrite" {
                                if let Some(todos) = input.get("todos").and_then(Value::as_array) {
                                    let steps: Vec<Value> = todos
                                        .iter()
                                        .filter_map(|todo| {
                                            let label = todo
                                                .get("content")
                                                .or_else(|| todo.get("text"))
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|s| !s.is_empty())?;
                                            let status = match todo
                                                .get("status")
                                                .and_then(Value::as_str)
                                            {
                                                Some("completed") => "completed",
                                                Some("in_progress" | "inProgress" | "running") => {
                                                    "running"
                                                }
                                                _ => "pending",
                                            };
                                            Some(json!({ "text": label, "status": status }))
                                        })
                                        .collect();
                                    if !steps.is_empty() {
                                        if let Some(ref tx) = events_tx {
                                            let _ = tx.send(TurnEvent::PlanUpdated {
                                                text: None,
                                                steps,
                                            });
                                        }
                                    }
                                }
                            }
                            let kind = classify_claude_tool(&name).to_owned();
                            let diff = compute_claude_file_diff(&name, &input, &cwd);
                            active_tools.insert(call_id.clone(), (name.clone(), diff));
                            if let Some(ref tx) = events_tx {
                                let _ = tx.send(TurnEvent::ToolCallStarted {
                                    call_id,
                                    name,
                                    kind,
                                    input,
                                });
                            }
                        }
                        ClaudeStreamLine::ToolResult {
                            call_id,
                            output,
                            is_error,
                        } => {
                            let (name, diff) = active_tools
                                .remove(&call_id)
                                .unwrap_or_else(|| ("tool".to_owned(), None));
                            if let Some(ref tx) = events_tx {
                                let _ = tx.send(TurnEvent::ToolCallCompleted {
                                    call_id,
                                    name,
                                    output,
                                    is_error,
                                    diff,
                                });
                            }
                        }
                        ClaudeStreamLine::ControlRequest {
                            request_id,
                            subtype,
                            request,
                        } => {
                            let (ctx_snap, extras_snap, mode_override) = self.snapshot_hooks();
                            let effective_fallback = mode_override.unwrap_or(fallback_mode);
                            let task = tokio::spawn(handle_claude_control_request(
                                request_id,
                                subtype,
                                request,
                                thread_id.clone(),
                                cwd.clone(),
                                effective_fallback,
                                runtime_gen.clone(),
                                Arc::clone(&stdin_arc),
                                events_tx.clone(),
                                ctx_snap,
                                extras_snap.task_mcp.is_some(),
                            ));
                            control_tasks.push(task);
                        }
                        ClaudeStreamLine::RateLimit {
                            window,
                            remaining,
                            reset_at,
                            limited,
                        } => {
                            if let Some(ref tx) = events_tx {
                                let _ = tx.send(TurnEvent::RateLimitUpdate {
                                    runtime: RuntimeId::Claude,
                                    window,
                                    remaining,
                                    reset_at,
                                    limited,
                                });
                            }
                        }
                        ClaudeStreamLine::ContextUsage { used, size } => {
                            if let Some(ref tx) = events_tx {
                                let _ = tx.send(TurnEvent::ContextUsageUpdate { used, size });
                            }
                        }
                        ClaudeStreamLine::Result {
                            text,
                            session_id,
                            is_error,
                            input_tokens,
                            output_tokens,
                            cached_tokens,
                        } => {
                            result_event = Some((
                                text,
                                session_id,
                                is_error,
                                input_tokens,
                                output_tokens,
                                cached_tokens,
                            ));
                        }
                        ClaudeStreamLine::Ignored => {}
                    }
                }

                if let Some(auth_msg) = bounded_auth_failure {
                    for task in control_tasks.drain(..) {
                        task.abort();
                    }
                    // Drop the dead-auth subprocess immediately so a subsequent retry after
                    // `/login` spawns a clean process instead of reusing stale credentials.
                    if let Some(mut dead) = st.process.take() {
                        let _ = dead.child.start_kill();
                    }
                    *self.active_stdin.lock().await = None;
                    self.alive.store(false, Ordering::SeqCst);
                    st.session_id = observed_sid.clone();
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::Failed {
                            class: "runtime_unavailable".into(),
                            retryable: false,
                            message: auth_msg.clone(),
                        });
                    }
                    return Err(AdapterError::Rejected(RuntimeId::Claude, auth_msg));
                }

                if let Some((
                    text,
                    session_id,
                    is_error,
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                )) = result_event
                {
                    if let Some((_, item_id, started_at, buf)) = active_thinking.take() {
                        if let Some(ref tx) = events_tx {
                            let _ = tx.send(TurnEvent::ReasoningCompleted {
                                item_id,
                                summary: Vec::new(),
                                text: (!buf.trim().is_empty()).then_some(buf),
                                duration_ms: Some(started_at.elapsed().as_millis().max(1) as u64),
                            });
                        }
                    }
                    for task in control_tasks.drain(..) {
                        task.abort();
                    }
                    if let Some(sid) = session_id {
                        observed_sid = Some(sid);
                    }
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::Usage {
                            input_tokens,
                            output_tokens,
                            cached_tokens,
                            cache_write_tokens: 0,
                            model: None,
                            native_session_id: observed_sid.clone(),
                            input_includes_cached: false,
                        });
                    }
                    let final_text = if accumulated.is_empty() {
                        if text.is_empty() {
                            saw_auth_error.clone().unwrap_or_default()
                        } else {
                            text
                        }
                    } else {
                        accumulated
                    };
                    st.session_id = observed_sid.clone();
                    if is_error || saw_auth_error.is_some() {
                        let is_auth =
                            saw_auth_error.is_some() || is_claude_auth_error_text(&final_text);
                        if is_auth {
                            if let Some(mut dead) = st.process.take() {
                                let _ = dead.child.start_kill();
                            }
                            *self.active_stdin.lock().await = None;
                            self.alive.store(false, Ordering::SeqCst);
                        }
                        let msg = if final_text.is_empty() {
                            "Claude returned an error".to_owned()
                        } else {
                            final_text
                        };
                        if let Some(ref tx) = events_tx {
                            let _ = tx.send(TurnEvent::Failed {
                                class: if is_auth {
                                    "runtime_unavailable".into()
                                } else {
                                    "provider_error".into()
                                },
                                retryable: !is_auth,
                                message: msg.clone(),
                            });
                        }
                        return Err(AdapterError::Rejected(RuntimeId::Claude, msg));
                    }
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::Completed {
                            text: final_text.clone(),
                            native_session_id: observed_sid.clone(),
                            interrupted: self.interrupt_flag.load(Ordering::SeqCst),
                        });
                    }
                    return Ok(TurnResult {
                        text: final_text,
                        native_session_id: observed_sid,
                        interrupted: self.interrupt_flag.load(Ordering::SeqCst),
                    });
                }
            }

            // Subprocess closed stdout before sending `result`.
            for task in control_tasks {
                task.abort();
            }
            st.process = None;
            *self.active_stdin.lock().await = None;
            self.alive.store(false, Ordering::SeqCst);
            st.session_id = observed_sid.clone();
            if !self.interrupt_flag.load(Ordering::SeqCst) {
                return Err(AdapterError::Protocol(
                    RuntimeId::Claude,
                    "Claude stopped before the turn ended".to_owned(),
                ));
            }
            Ok(TurnResult {
                text: accumulated,
                native_session_id: observed_sid,
                interrupted: true,
            })
        })
    }

    fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            self.interrupt_flag.store(true, Ordering::SeqCst);
            let stdin_opt = self.active_stdin.lock().await.clone();
            if let Some(stdin) = stdin_opt {
                let control = json!({
                    "type": "control_request",
                    "request_id": new_interaction_id("int"),
                    "request": { "subtype": "interrupt" }
                });
                write_claude_stdin(&stdin, &control).await;
            }
            Ok(())
        })
    }

    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            self.group.stop().await;
            *self.active_stdin.lock().await = None;
            let proc = self.state.lock().await.process.take();
            self.alive.store(false, Ordering::SeqCst);
            if let Some(mut p) = proc {
                p.group.finish();
                let _ = tokio::time::timeout(Duration::from_secs(2), p.child.wait()).await;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approvals::{InteractionBroker, PermissionPolicyStore};
    use crate::protocol::ModelEffort;
    use std::collections::BTreeMap;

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

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_stream_json_adapter_idle_release_and_resume() {
        use std::os::unix::fs::PermissionsExt;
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
        std::fs::write(&stub, script).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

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
        use std::os::unix::fs::PermissionsExt;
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
        std::fs::write(&stub, script).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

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

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_policy_auto_allows_confined_edit_and_handles_declined_question() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let target = dir.path().join("auto.rs");
        std::fs::write(&target, "old").unwrap();
        let stub = dir.path().join("fake-claude-auto.sh");
        let script = format!(
            r#"#!/bin/sh
printf '{{"type":"system","subtype":"init","session_id":"claude_auto_1"}}\n'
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
        std::fs::write(&stub, script).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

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
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("claude-auth-recover.sh");
        std::fs::write(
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
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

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
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("claude-auth-loop.sh");
        std::fs::write(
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
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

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
        assert!(err.to_string().contains("401"));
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
        use std::os::unix::fs::PermissionsExt;
        use crate::approvals::{InteractionBroker, PermissionPolicyStore};
        use crate::runtimes::{RuntimeInteractionCtx, RuntimeSessionExtras, TaskMcpEndpointConfig};

        let dir = tempfile::tempdir().unwrap();
        let log_file = dir.path().join("claude-mcp-log.jsonl");
        let stub = dir.path().join("claude-mcp-stub.sh");
        std::fs::write(
            &stub,
            format!(
                r#"#!/bin/sh
LOG="{}"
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
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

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
