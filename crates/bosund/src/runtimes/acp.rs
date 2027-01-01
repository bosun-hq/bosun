//! Driver of the CLIs that speak the Agent Client Protocol, version 1, over their input and output: one process
//! for each open session, its turns, and what the person is asked. `dialect.rs` says how the CLIs differ.

use futures_util::future::OptionFuture;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, Mutex, Notify};
use tracing::{debug, warn};

use crate::approvals::{
    classify_approval_path, compute_bind_digest, compute_exact_action_key, compute_question_bind,
    denied_project_component, sha256_b64u, ActionKind, ApprovalChoice, ApprovalPolicyAction,
    ApprovalScope, ApprovalType, PendingApprovalDetails, PolicyEvalContext,
};
use crate::config::user_home;
use crate::protocol::{ModelEffort, PermissionMode, RuntimeId};
use crate::runtimes::agent_group::AgentGroup;
use crate::runtimes::discovery::find_runtime_binary;
use crate::runtimes::{
    build_unified_diff, format_attachment_prompt_suffix, model_effort_str, new_interaction_id,
    parse_shell_command_segments, unified_diff_hunk, AdapterError, AdapterFuture, RuntimeAdapter,
    RuntimeInteractionCtx, RuntimeSessionConfig, RuntimeSessionExtras, TurnEvent, TurnRequest,
    TurnResult,
};

pub(crate) mod dialect;
pub(in crate::runtimes) mod integrity;
pub(in crate::runtimes) mod link;
pub(in crate::runtimes) mod outcome;
pub(in crate::runtimes) mod quarantine;
mod silence;
#[cfg(test)]
mod cli_tests;
#[cfg(test)]
pub(in crate::runtimes) mod testing;

use dialect::{Dialect, OwnLog};
use link::{AcpHooks, AcpProcess, Halt};
pub(crate) use link::LaunchFile;

/// How each CLI that speaks ACP does so. `None` for the others.
pub(crate) const fn dialect_of(runtime: RuntimeId) -> Option<&'static Dialect> {
    match runtime {
        RuntimeId::Claude | RuntimeId::Codex => None,
        RuntimeId::Agy => Some(&super::agy::DIALECT),
        RuntimeId::Grok => Some(&super::grok::DIALECT),
        RuntimeId::Dsh => Some(&super::dsh::DIALECT),
        RuntimeId::Devin => Some(&super::devin::DIALECT),
    }
}

/// Whether this machine stopped `version` of the CLI after a breach.
pub(crate) fn quarantined(d: &Dialect, data_dir: &Path, version: &str) -> Option<crate::protocol::RuntimeBuildState> {
    quarantine::state(d, data_dir, version)
}

pub(in crate::runtimes) fn extract_acp_tool_diff(content: Option<&Value>, cwd: &Path) -> Option<String> {
    let arr = content?.as_array()?;
    let mut diffs = Vec::new();
    for entry in arr {
        if entry.get("type").and_then(Value::as_str) != Some("diff") {
            continue;
        }
        let raw_path = entry.get("path").and_then(Value::as_str).unwrap_or("file");
        let new_text = entry.get("newText").and_then(Value::as_str).unwrap_or("");
        let old_text = entry.get("oldText").and_then(Value::as_str);
        let shown = Path::new(raw_path)
            .strip_prefix(cwd)
            .ok()
            .and_then(|p| p.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(raw_path);
        let kind = if old_text.is_none() { "add" } else { "update" };
        diffs.push(build_unified_diff(shown, kind, old_text.unwrap_or(""), new_text));
    }
    if diffs.is_empty() {
        None
    } else {
        Some(diffs.join("\n"))
    }
}

pub(in crate::runtimes) fn map_acp_tool_kind(d: &Dialect, raw_kind: Option<&str>) -> &'static str {
    match raw_kind {
        Some("execute") => "command",
        Some("edit") => "file_change",
        _ => d.id.as_str(),
    }
}

fn is_image_block(block: &Value) -> bool {
    matches!(block["type"].as_str(), Some("image" | "output_image"))
}

/// What a call returned: `rawOutput`, or the texts of its content. Pictures are only in the content, so they come
/// with either.
pub(in crate::runtimes) fn extract_acp_tool_output(call: &Value) -> Value {
    let blocks = call["content"].as_array().into_iter().flatten();
    let (mut images, others): (Vec<_>, Vec<_>) =
        blocks.map(|entry| entry.get("content").unwrap_or(entry)).partition(|block| is_image_block(block));
    let texts: Vec<_> = others.iter().filter_map(|block| block["text"].as_str()).filter(|text| !text.is_empty()).collect();
    let output = match call.get("rawOutput").filter(|raw| !raw.is_null()) {
        Some(raw) => raw.clone(),
        None if texts.is_empty() => Value::Null,
        None => json!(texts.join("\n")),
    };
    if images.is_empty() {
        return output;
    }
    let text = match output {
        Value::Null => None,
        Value::String(text) => Some(text),
        other => Some(other.to_string()),
    };
    let text = text.filter(|text| !text.is_empty()).map(|text| json!({ "type": "text", "text": text }));
    images.extend(&text);
    json!(images)
}

/// The pictures of a message chunk, checked like those of a tool. `None` when it has no picture.
fn extract_acp_chunk_images(update: &Value) -> Option<Vec<crate::tool_images::ExtractedImage>> {
    let content = &update["content"];
    let blocks = content.as_array().map_or(std::slice::from_ref(content), Vec::as_slice);
    let images: Vec<_> = blocks.iter().filter(|block| is_image_block(block)).collect();
    (!images.is_empty()).then(|| crate::tool_images::extract_tool_images(&json!(images), None).0)
}

pub(in crate::runtimes) fn merge_acp_tool_call(existing: Option<&Value>, update: &Value) -> Value {
    let mut merged = existing
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(obj) = update.as_object() {
        for (k, v) in obj {
            // In ACP version 1 null leaves a field of the call as it was, as leaving it out does.
            if k != "sessionUpdate" && !v.is_null() {
                merged.insert(k.clone(), v.clone());
            }
        }
    }
    Value::Object(merged)
}

pub(in crate::runtimes) fn acp_permission_has_meta(params: &Value) -> bool {
    if params.as_object().is_some_and(|o| o.contains_key("_meta")) {
        return true;
    }
    params["options"].as_array().is_some_and(|opts| {
        opts.iter()
            .any(|opt| opt.as_object().is_some_and(|o| o.contains_key("_meta")))
    })
}

pub(in crate::runtimes) fn acp_cancelled_permission_reply(id: &Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": { "outcome": { "outcome": "cancelled" } }
    })
}

fn acp_allow_once_permission_reply(id: &Value, option_id: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": { "outcome": { "outcome": "selected", "optionId": option_id } }
    })
}

fn named_path<'a>(d: &Dialect, input: &'a Value) -> Option<&'a Value> {
    d.paths.iter().find_map(|field| input.get(field))
}

pub(in crate::runtimes) fn build_acp_policy_and_binding(
    d: &Dialect,
    merged_call: &Value,
    cwd: &Path,
    project_root: &Path,
    project_id: Option<&str>,
) -> (
    ApprovalPolicyAction,
    ApprovalType,
    String,
    Value,
    String,
    Value,
    Option<String>,
) {
    let cwd_str = cwd.to_string_lossy().into_owned();
    let nameless = format!("{}_tool", d.id.as_str());
    let raw_name = merged_call
        .get("name")
        .or_else(|| merged_call.get("title"))
        .and_then(Value::as_str)
        .unwrap_or(&nameless);
    let raw_kind = merged_call.get("kind").and_then(Value::as_str);
    let raw_input = merged_call.get("rawInput").cloned().unwrap_or(Value::Null);

    let (mut policy_action, approval_type, tool_label, summary, mut detail) =
        if raw_kind == Some("execute") || raw_name == "run_command" {
            let cmd = raw_input
                .get("CommandLine")
                .or_else(|| raw_input.get("command"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let place = crate::runtimes::risky_command::Place { cwd, project: project_root };
            let pa = ApprovalPolicyAction {
                kind: Some(ActionKind::Command),
                tool: "Bash".to_owned(),
                shell_segments: parse_shell_command_segments(cmd),
                needs_person: cmd.is_empty() || crate::runtimes::risky_command::needs_person(cmd, &place),
                ..Default::default()
            };
            let summary = if cmd.is_empty() {
                raw_name.to_owned()
            } else {
                cmd.chars().take(200).collect()
            };
            let detail = json!({
                "command": { "shell": cmd },
                "cwd": cwd_str,
                "rawInput": raw_input,
                "effects": crate::runtimes::risky_command::card_effects(&json!(cmd), &place),
            });
            (pa, ApprovalType::Command, "Bash".to_owned(), summary, detail)
        } else if raw_kind == Some("edit")
            || d.edits.iter().any(|tool| tool.name == raw_name)
        {
            let raw_path = named_path(d, &raw_input)
                .or_else(|| merged_call.pointer("/content/0/path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let cls = classify_approval_path(project_root, raw_path);
            // Of an edit that is none of the two known ones, or that shows another file, only the first path is known.
            let one_file = d.edits.iter().any(|tool| tool.name == raw_name)
                && merged_call["content"].as_array().is_some_and(|blocks| {
                    blocks.iter().filter(|block| block["type"] == "diff").all(|diff| diff["path"] == raw_path)
                });
            let temporary = cls.outside_project && crate::runtimes::risky_command::is_temporary(raw_path);
            let writes = d.edits.iter().any(|tool| tool.name == raw_name && tool.old.is_none());
            let is_create = writes && !raw_path.is_empty() && !Path::new(raw_path).exists();
            let rule_tool = if is_create { "Write" } else { "Edit" };
            let action_kind = if is_create {
                ActionKind::Create
            } else {
                ActionKind::Edit
            };
            let diff = extract_acp_tool_diff(link::with_text_before(merged_call, cwd).get("content"), cwd);
            let pa = ApprovalPolicyAction {
                kind: Some(action_kind),
                tool: rule_tool.to_owned(),
                paths: cls.canonical.into_iter().collect(),
                lexical_paths: cls.lexical.into_iter().collect(),
                outside_project: cls.outside_project,
                path_targets_unknown: !cls.resolved || !one_file,
                protected_edit: cls.protected_path || (!temporary && cls.regular_file_or_new != Some(true)),
                temporary: temporary && one_file,
                ..Default::default()
            };
            let summary = format!("{raw_name} {raw_path}");
            let detail = json!({
                "tool": raw_name,
                "path": raw_path,
                "diff": diff,
                "rawInput": raw_input,
            });
            (
                pa,
                ApprovalType::FileChange,
                rule_tool.to_owned(),
                summary,
                detail,
            )
        } else if raw_kind == Some("read") || raw_name == "read_file" {
            let raw_path = named_path(d, &raw_input)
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
                tool: "Read".to_owned(),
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
            let summary = format!("{raw_name} {raw_path}");
            let detail = json!({
                "tool": raw_name,
                "path": raw_path,
                "rawInput": raw_input,
            });
            (pa, ApprovalType::Tool, "Read".to_owned(), summary, detail)
        } else {
            let pa = ApprovalPolicyAction {
                kind: Some(ActionKind::Unknown),
                tool: raw_name.to_owned(),
                // What it removes or moves can't be read from the request.
                needs_person: matches!(raw_kind, Some("delete" | "move")),
                ..Default::default()
            };
            let detail = json!({
                "tool": raw_name,
                "rawInput": raw_input,
            });
            (
                pa,
                ApprovalType::Tool,
                raw_name.to_owned(),
                raw_name.to_owned(),
                detail,
            )
        };

    let action = json!({
        "server": d.id.as_str(),
        "name": raw_name,
        "cwd": cwd_str,
        "input": merged_call,
    });
    let exact_key = compute_exact_action_key(
        project_id,
        Some(&cwd_str),
        Some(d.id.as_str()),
        approval_type,
        &action,
    )
    .ok();
    policy_action.exact_action_key = exact_key.clone();
    if let Some(obj) = detail.as_object_mut() {
        obj.insert("action".to_owned(), action.clone());
    }
    (
        policy_action,
        approval_type,
        tool_label,
        action,
        summary,
        detail,
        exact_key,
    )
}

/// A link to a resource as Markdown (`messageText` in `adapters/dsh/adapter.ts`).
fn resource_link(content: &Value) -> Option<String> {
    let uri = content["uri"].as_str().filter(|_| content["type"] == "resource_link")?;
    let name = content["title"].as_str().filter(|title| !title.is_empty()).or_else(|| content["name"].as_str())?;
    let mut link = String::from("[");
    for c in name.chars() {
        if matches!(c, '[' | ']' | '\\') {
            link.push('\\');
        }
        link.push(c);
    }
    link.push_str("](<");
    for c in uri.chars() {
        if c.is_whitespace() || matches!(c, '<' | '>') {
            for byte in c.encode_utf8(&mut [0; 4]).bytes() {
                link.push_str(&format!("%{byte:02X}"));
            }
        } else {
            link.push(c);
        }
    }
    Some(link + ">)")
}

pub(in crate::runtimes) fn extract_acp_chunk_text(update: &Value) -> Option<String> {
    if let Some(content) = update.get("content") {
        if let Some(link) = resource_link(content) {
            return Some(link);
        }
        if let Some(t) = content
            .get("text")
            .or_else(|| content.get("thinking"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            return Some(t.to_owned());
        }
        if let Some(arr) = content.as_array() {
            let mut joined = String::new();
            for entry in arr {
                if let Some(t) = entry
                    .get("text")
                    .or_else(|| entry.get("thinking"))
                    .and_then(Value::as_str)
                {
                    joined.push_str(t);
                }
            }
            if !joined.is_empty() {
                return Some(joined);
            }
        }
    }
    update
        .get("text")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Parses an ACP `session/update` notification into zero or more normalized `TurnEvent`s.
pub(in crate::runtimes) fn parse_acp_session_updates(d: &Dialect, params: &Value) -> Vec<TurnEvent> {
    let update = params.get("update").unwrap_or(params);
    let Some(kind) = update["sessionUpdate"].as_str() else {
        return Vec::new();
    };
    match kind {
        "agent_message_chunk" => {
            let mut out: Vec<_> = extract_acp_chunk_text(update).map(|text| TurnEvent::TextDelta { text }).into_iter().collect();
            match extract_acp_chunk_images(update) {
                None => {}
                Some(images) if images.is_empty() => out.push(TurnEvent::Notice {
                    level: "info".into(),
                    code: d.code("picture_unreadable"),
                    text: d.say("{name} sent a picture that Bosun cannot show"),
                }),
                Some(images) => out.push(TurnEvent::Item {
                    item: crate::engine::gen_id("itm"),
                    kind: "assistant_message".into(),
                    status: "completed".into(),
                    data: json!({ "text": "" }),
                    native: None,
                    images,
                }),
            }
            out
        }
        "agent_thought_chunk" => extract_acp_chunk_text(update)
            .map(|t| vec![TurnEvent::ReasoningDelta { text: t }])
            .unwrap_or_default(),
        "plan" | "plan_update" => {
            let steps: Vec<Value> = update
                .get("entries")
                .or_else(|| update.get("steps"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|entry| {
                            let label = entry
                                .get("content")
                                .or_else(|| entry.get("text"))
                                .or_else(|| entry.get("title"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())?;
                            let status = match entry.get("status").and_then(Value::as_str) {
                                Some("completed" | "done") => "completed",
                                Some("in_progress" | "inProgress" | "running") => "running",
                                _ => "pending",
                            };
                            Some(json!({ "text": label, "status": status }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            if steps.is_empty() {
                Vec::new()
            } else {
                vec![TurnEvent::PlanUpdated { text: None, steps }]
            }
        }
        "compaction_update" => {
            if update["status"] == "completed" {
                vec![TurnEvent::CompactionCompleted]
            } else {
                Vec::new()
            }
        }
        "usage_update" => {
            let mut out = Vec::new();
            let has_tokens = update.get("inputTokens").is_some()
                || update.get("outputTokens").is_some()
                || update.get("cachedReadTokens").is_some()
                || update.get("cachedWriteTokens").is_some();
            if has_tokens {
                let input = update["inputTokens"].as_u64().unwrap_or(0);
                let output = update["outputTokens"].as_u64().unwrap_or(0);
                let cached = update["cachedReadTokens"].as_u64().unwrap_or(0);
                let cache_write = update["cachedWriteTokens"].as_u64().unwrap_or(0);
                if input > 0 || output > 0 || cached > 0 || cache_write > 0 {
                    out.push(TurnEvent::Usage {
                        input_tokens: input,
                        output_tokens: output,
                        cached_tokens: cached,
                        cache_write_tokens: cache_write,
                        model: None,
                        native_session_id: None,
                        input_includes_cached: true,
                    });
                }
            }
            if let (Some(used), Some(size)) = (
                update.get("used").and_then(Value::as_u64),
                update.get("size").and_then(Value::as_u64).filter(|&s| s > 0),
            ) {
                out.push(TurnEvent::ContextUsageUpdate { used, size });
            }
            out
        }
        "tool_call" | "tool_call_update" => {
            let Some(call_id) = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(str::to_owned)
            else {
                return Vec::new();
            };
            let name = update
                .get("name")
                .or_else(|| update.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let status = update.get("status").and_then(Value::as_str);
            if matches!(status, Some("completed" | "failed")) {
                let diff = extract_acp_tool_diff(update.get("content"), Path::new("/"));
                let output = extract_acp_tool_output(update);
                vec![TurnEvent::ToolCallCompleted {
                    call_id,
                    name,
                    output,
                    is_error: status == Some("failed"),
                    diff,
                }]
            } else {
                let tool_kind = map_acp_tool_kind(d, update.get("kind").and_then(Value::as_str)).to_owned();
                let input = update
                    .get("rawInput")
                    .or_else(|| update.get("args"))
                    .cloned()
                    .unwrap_or(Value::Null);
                vec![TurnEvent::ToolCallStarted {
                    call_id,
                    name,
                    kind: tool_kind,
                    input,
                }]
            }
        }
        _ => Vec::new(),
    }
}

/// Extracts the active model ID reported in an ACP `session/new`, `session/resume`, or
/// `session/set_config_option` result (`configOptions[].currentValue` or legacy `models.currentModelId`).
pub fn extract_acp_config_model(value: &Value) -> Option<String> {
    if let Some(opts) = value.get("configOptions").and_then(Value::as_array) {
        for opt in opts.iter().filter_map(Value::as_object) {
            let is_model = opt.get("id").and_then(Value::as_str) == Some("model")
                || opt.get("category").and_then(Value::as_str) == Some("model");
            if is_model {
                if let Some(cur) = opt
                    .get("currentValue")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some(cur.to_owned());
                }
            }
        }
    }
    value
        .pointer("/models/currentModelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Parses per-turn token usage returned on an ACP `session/prompt` JSON-RPC result (`result.usage`).
pub fn parse_acp_prompt_usage(
    value: &Value,
    model: Option<String>,
    native_session_id: Option<String>,
) -> Option<TurnEvent> {
    let usage = value.get("usage").and_then(Value::as_object)?;
    let input_tokens = usage.get("inputTokens").and_then(Value::as_u64).unwrap_or(0);
    let output_tokens = usage
        .get("outputTokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cached_tokens = usage
        .get("cachedReadTokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write_tokens = usage
        .get("cachedWriteTokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if input_tokens == 0 && output_tokens == 0 && cached_tokens == 0 && cache_write_tokens == 0 {
        return None;
    }
    Some(TurnEvent::Usage {
        input_tokens,
        output_tokens,
        cached_tokens,
        cache_write_tokens,
        model,
        native_session_id,
        input_includes_cached: true,
    })
}

/// The sum of what a turn reported while it ran.
#[derive(Default)]
struct Spent {
    input: u64,
    output: u64,
    cached: u64,
}

impl Spent {
    fn add(&mut self, input: u64, output: u64, cached: u64) {
        self.input += input;
        self.output += output;
        self.cached += cached;
    }

    fn to_usage(&self) -> Value {
        json!({ "inputTokens": self.input, "outputTokens": self.output, "cachedReadTokens": self.cached })
    }
}

/// What the turn used, as its thread shows it. Thinking is counted apart, and is part of the output.
pub(in crate::runtimes) fn usage_row(result: Option<&Value>, model: Option<&str>, context: Option<(u64, u64)>) -> Option<Value> {
    let usage = result.map_or(&Value::Null, |result| &result["usage"]);
    let count = |key: &str| usage[key].as_u64();
    let mut data = json!({ "model": model });
    if let (Some(input), Some(output)) = (count("inputTokens"), count("outputTokens")) {
        data["input"] = json!(input);
        data["cachedInput"] = json!(count("cachedReadTokens").unwrap_or(0));
        data["output"] = json!(output);
        data["reasoning"] = json!(count("thoughtTokens").unwrap_or(0));
    } else if context.is_none() {
        return None;
    }
    if let Some((used, size)) = context {
        data["context"] = json!({ "used": used, "size": size });
    }
    Some(data)
}

/// Time a stopped turn gets to end by itself before its process is ended.
const FORCE_STOP: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 10_000 });
/// Time the command loop waits until a stop is written. After it, the stop is still on its way.
const CANCEL_LIMIT: Duration = Duration::from_millis(if cfg!(test) { 100 } else { 1_000 });
/// Time the CLI gets to show that it received a prompt.
pub(in crate::runtimes) const RECEIPT_LIMIT: Duration = Duration::from_millis(if cfg!(test) { 1_500 } else { 60_000 });

#[derive(Default)]
pub(in crate::runtimes) struct AcpAdapterState {
    pub(in crate::runtimes) process: Option<Arc<AcpProcess>>,
    session_id: Option<String>,
    config: Option<RuntimeSessionConfig>,
}

/// Drives a CLI that speaks the Agent Client Protocol, with idle release and resume, one-time approvals,
/// questions, tool calls with their changes, and the model and level of each turn. What one CLI does in its
/// own way is in its `Dialect`.
pub struct AcpAdapter {
    d: &'static Dialect,
    group: AgentGroup,
    pub(in crate::runtimes) state: Mutex<AcpAdapterState>,
    pub(in crate::runtimes) hooks: Arc<StdMutex<AcpHooks>>,
    interrupted: AtomicBool,
    closing: AtomicBool,
    signal: Arc<Notify>,
    /// The versions whose questions become cards.
    question_versions: &'static [&'static str],
}

impl AcpAdapter {
    pub(in crate::runtimes) fn speaking(d: &'static Dialect, question_versions: &'static [&'static str]) -> Self {
        Self {
            d,
            group: AgentGroup::default(),
            state: Mutex::default(),
            hooks: Arc::default(),
            interrupted: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            signal: Arc::default(),
            question_versions,
        }
    }

    fn resolve_binary(&self, cfg: &RuntimeSessionConfig) -> Result<PathBuf, AdapterError> {
        if let Some(ref custom) = cfg.binary_override {
            return Ok(custom.clone());
        }
        find_runtime_binary(self.d.id, &user_home()).ok_or_else(|| {
            AdapterError::Unavailable(self.d.id, format!("{} binary not found on PATH", self.d.id.binary_name()))
        })
    }

    fn effort(&self) -> Option<ModelEffort> {
        self.hooks.lock().unwrap_or_else(|e| e.into_inner()).extras.effort
    }

    /// Sends the prompt and waits for its result. There is no limit on a turn that has begun: it may be waiting
    /// for the person, or for a tool that runs for hours. A long silence only gets a notice.
    async fn prompt(&self, proc: &AcpProcess, prompt: Value) -> link::Reply {
        let receipts = proc.link.receipts();
        let mut sending = Box::pin(proc.link.send("session/prompt", prompt));
        let mut answer: Option<oneshot::Receiver<link::Reply>> = None;
        let mut receipt = tokio::time::Instant::now() + RECEIPT_LIMIT;
        let mut received = false;
        let mut limit: Option<tokio::time::Instant> = None;
        let mut look = tokio::time::Instant::now();
        loop {
            // The stop may have come before this turn listened to the signal.
            if limit.is_none() && (self.interrupted.load(Ordering::SeqCst) || proc.link.halted().is_some()) {
                limit = Some(tokio::time::Instant::now() + FORCE_STOP);
            }
            let expired = async {
                match limit {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                sent = &mut sending, if answer.is_none() => {
                    answer = Some(sent?);
                    receipt = tokio::time::Instant::now() + RECEIPT_LIMIT;
                }
                Some(answer) = OptionFuture::from(answer.as_mut()) => {
                    return answer.unwrap_or_else(|_| Err(outcome::gone(self.d)));
                }
                () = self.signal.notified() => {
                    if self.closing.load(Ordering::SeqCst) {
                        return Err(outcome::gone(self.d));
                    }
                }
                () = expired => {
                    proc.shutdown().await;
                    return Err(outcome::gone(self.d));
                }
                () = tokio::time::sleep_until(look) => look = proc.link.watch_silence(),
                () = tokio::time::sleep_until(receipt), if !received => {
                    received = true;
                    // Without an answer to wait for, the CLI stopped reading in the middle of the line.
                    if answer.is_none() || proc.link.receipts() == receipts {
                        proc.shutdown().await;
                        return Err(unconfirmed(self.d));
                    }
                }
            }
        }
    }

    fn take_attachments(&self) -> Vec<PathBuf> {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut g.attachments)
    }
}

impl RuntimeAdapter for AcpAdapter {
    fn runtime_id(&self) -> RuntimeId {
        self.d.id
    }

    fn is_alive<'a>(&'a self) -> AdapterFuture<'a, bool> {
        Box::pin(async {
            let st = self.state.lock().await;
            st.process
                .as_ref()
                .is_some_and(|p| p.link.is_alive())
        })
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

    fn set_native_children(&self, children: Arc<crate::native_children::NativeChildren>) {
        self.hooks.lock().unwrap_or_else(|e| e.into_inner()).children = Some(children);
    }

    fn set_level_notes(&self, notes: super::LevelNotes) {
        self.hooks.lock().unwrap_or_else(|e| e.into_inner()).level_notes = Some(notes);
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
            let binary = self.resolve_binary(&config)?;
            let effort = self.effort();
            let mut relaying = !self.question_versions.is_empty();
            let (proc, session_id) = loop {
                let proc = Arc::new(AcpProcess::spawn(
                    self.d,
                    &binary,
                    &config.cwd,
                    config.thread_id.clone(),
                    Arc::clone(&self.hooks),
                    Arc::clone(&self.signal),
                    &self.group,
                    relaying,
                )?);
                match open_session(self.d, &proc, &binary, &config, effort, relaying.then_some(self.question_versions)).await {
                    Ok(Some(session_id)) => break (proc, session_id),
                    Ok(None) => relaying = false,
                    Err(error) => {
                        proc.shutdown().await;
                        return Err(error);
                    }
                }
                proc.shutdown().await;
            };
            let mut st = self.state.lock().await;
            st.process = Some(proc);
            st.session_id = Some(session_id.clone());
            st.config = Some(config);
            Ok(session_id)
        })
    }

    fn send_turn<'a>(
        &'a self,
        req: TurnRequest,
        events_tx: Option<mpsc::UnboundedSender<TurnEvent>>,
    ) -> AdapterFuture<'a, Result<TurnResult, AdapterError>> {
        Box::pin(async move {
            self.interrupted.store(false, Ordering::SeqCst);
            let (mut proc, config) = {
                let st = self.state.lock().await;
                let config = st.config.clone().ok_or_else(|| {
                    AdapterError::Unavailable(self.d.id, "session not initialized".into())
                })?;
                let config = RuntimeSessionConfig { native_session_id: st.session_id.clone(), ..config };
                (st.process.clone(), config)
            };
            // A process that left its approval mode may only come back with a new check.
            if let Some(stopped) = proc.take_if(|p| {
                p.link.halted().or_else(|| p.link.fence()).is_some_and(|h| h != Halt::Rules)
            }) {
                stopped.shutdown().await;
            }
            let model = req.model.clone().or_else(|| config.model.clone());
            // Re-spawn transparently if released during idle timeout.
            let proc = match proc.filter(|p| p.link.is_alive()) {
                Some(proc) => proc,
                None => {
                    let sid = self.start_or_resume(RuntimeSessionConfig { model: model.clone(), ..config }).await?;
                    debug!(runtime = self.d.id.as_str(), session = %sid, "ACP session reopened");
                    self.state.lock().await.process.clone().ok_or_else(|| outcome::gone(self.d))?
                }
            };
            let link = Arc::clone(&proc.link);
            let sid = self.state.lock().await.session_id.clone().ok_or_else(|| outcome::gone(self.d))?;
            let rules = link.restrictive_rules();
            if !rules.is_empty() {
                return Err(outcome::rules(self.d, &rules));
            }

            // Apply updated model / thought_level before running the turn.
            let native = link.native.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(model) = model.filter(|m| native.model.as_ref() != Some(m)) {
                link.configure("model", &model, "model").await?;
            }
            if let Some(effort) = self.effort().map(model_effort_str) {
                if native.effort.as_deref() != Some(effort) {
                    link.configure(&link.level_option(), effort, "thought level").await?;
                }
            }
            if link.halted().is_none() && link.needs_other_mode() {
                link.pin_mode().await?;
            }
            // Setting them may have shown another mode. The next message opens the session again.
            if let Some(failure) = link.halted().and_then(|halt| halt_failure(self.d, halt)) {
                return Err(failure);
            }
            if !link.in_native_mode() {
                proc.shutdown().await;
                return Err(outcome::permission(self.d, outcome::MODE));
            }
            let active_model = link.native.lock().unwrap_or_else(|e| e.into_inner()).model.clone();
            if self.interrupted.load(Ordering::SeqCst) {
                return Ok(TurnResult { text: String::new(), native_session_id: Some(sid), interrupted: true });
            }

            let attachments = self.take_attachments();
            let mut prompt_blocks: Vec<Value> = Vec::new();
            let mut non_image_files: Vec<PathBuf> = Vec::new();
            let mut given = Vec::new();
            for path in &attachments {
                if let Some(bytes) = std::fs::File::open(path).ok().and_then(|file| {
                    crate::tool_images::read_bounded_regular_file(file, crate::tool_images::MAX_TOOL_IMAGE_BYTES)
                }) {
                    given.push(crate::crypto::sha256_parts(&[&bytes]).to_vec());
                }
                let image = link.images.load(Ordering::SeqCst).then(|| crate::tool_images::encode_image_file_base64(path));
                if let Some((b64, mime, _, _)) = image.flatten() {
                    prompt_blocks.push(json!({
                        "type": "image",
                        "mimeType": mime,
                        "data": b64,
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
            prompt_blocks.push(json!({ "type": "text", "text": prompt_text }));

            // Stream events LIVE to `events_tx` while accumulating text so interactive approvals
            // and form questions can be resolved mid-turn without deadlocking!
            let (tap_tx, mut tap_rx) = mpsc::unbounded_channel::<TurnEvent>();
            link.turn_begins(tap_tx);
            link.given(given);

            let forward_outer = events_tx.clone();
            let forward_model = active_model.clone();
            let forward_sid = sid.clone();
            let thinking = self.d.code("think");
            let forwarder = tokio::spawn(async move {
                let mut accumulated = String::new();
                let mut saw_usage_event = false;
                let mut spent = Spent::default();
                let mut context = None;
                let mut thought_seq: u64 = 0;
                let mut active_thought: Option<(String, std::time::Instant, String)> = None;
                let flush_thought = |slot: &mut Option<(String, std::time::Instant, String)>,
                                     outer: &Option<mpsc::UnboundedSender<TurnEvent>>| {
                    if let Some((item_id, started_at, buf)) = slot.take() {
                        if let Some(ref tx) = outer {
                            let _ = tx.send(TurnEvent::ReasoningCompleted {
                                item_id,
                                summary: Vec::new(),
                                text: (!buf.trim().is_empty()).then_some(buf),
                                duration_ms: Some(started_at.elapsed().as_millis().max(1) as u64),
                            });
                        }
                    }
                };
                while let Some(mut ev) = tap_rx.recv().await {
                    match ev {
                        TurnEvent::ReasoningDelta { text } => {
                            let (item_id, _, buf) = active_thought.get_or_insert_with(|| {
                                thought_seq += 1;
                                let item_id = format!("{thinking}_{thought_seq}");
                                if let Some(ref outer) = forward_outer {
                                    let _ = outer.send(TurnEvent::ReasoningStarted {
                                        item_id: item_id.clone(),
                                        started_at_ms: Some(chrono::Utc::now().timestamp_millis()),
                                    });
                                }
                                (item_id, std::time::Instant::now(), String::new())
                            });
                            buf.push_str(&text);
                            ev = TurnEvent::ReasoningItemDelta {
                                item_id: item_id.clone(),
                                text,
                            };
                        }
                        TurnEvent::TextDelta { ref text } => {
                            flush_thought(&mut active_thought, &forward_outer);
                            accumulated.push_str(text);
                        }
                        TurnEvent::AssistantMessageCompleted { .. } if !accumulated.is_empty() => {
                            accumulated.push_str("\n\n");
                        }
                        TurnEvent::Usage {
                            input_tokens,
                            output_tokens,
                            cached_tokens,
                            ref mut model,
                            ref mut native_session_id,
                            ..
                        } => {
                            saw_usage_event = true;
                            spent.add(input_tokens, output_tokens, cached_tokens);
                            if model.is_none() {
                                *model = forward_model.clone();
                            }
                            if native_session_id.is_none() {
                                *native_session_id = Some(forward_sid.clone());
                            }
                        }
                        TurnEvent::ContextUsageUpdate { used, size } => context = Some((used, size)),
                        TurnEvent::ToolCallStarted { .. }
                        | TurnEvent::ToolCallCompleted { .. }
                        | TurnEvent::PlanUpdated { .. }
                        | TurnEvent::CompactionCompleted => {
                            flush_thought(&mut active_thought, &forward_outer);
                        }
                        _ => {}
                    }
                    if let Some(ref outer) = forward_outer {
                        let _ = outer.send(ev);
                    }
                }
                flush_thought(&mut active_thought, &forward_outer);
                (accumulated, saw_usage_event, context, spent)
            });

            let prompt = json!({ "sessionId": sid, "prompt": prompt_blocks });
            let started_at = chrono::Utc::now().timestamp_millis();
            let logged = self.d.log.as_ref().and_then(|log| (log.file)(&link.env(), &sid)?.metadata().ok()).map_or(0, |file| file.len());
            let mut res = self.prompt(&proc, prompt).await;
            let extras = res.as_mut().map(|value| link.report(value)).unwrap_or_default();
            if let (Some(log), Some(usage)) = (&self.d.log, res.as_mut().ok().map(|value| &mut value["usage"]).filter(|usage| usage.is_null())) {
                *usage = logged_usage(log, &link.env(), &sid, started_at, logged).await.unwrap_or(Value::Null);
            }

            let stopped = self.interrupted.load(Ordering::SeqCst);
            let reason = match (&res, stopped) {
                _ if !link.is_alive() => "runtime_restarted",
                (_, true) => "interrupted",
                _ => "run_ended",
            };
            let silent_decline = link.take_unanswered_decline();
            if silent_decline && !stopped && res.as_ref().is_ok_and(|value| value["stopReason"] != "cancelled") {
                link.tell_ended_by_decline();
            }
            link.turn_ends(reason, res.is_ok() && !stopped).await;
            let (accumulated, saw_usage_event, context, spent) = forwarder.await.unwrap_or_default();
            let context = context.or_else(|| extras.used.zip(link.window_of(active_model.as_deref())));
            if let (true, true, Ok(value)) = (self.d.sums_usage, saw_usage_event, &mut res) {
                value["usage"] = spent.to_usage();
            }

            if let (Some(tx), Some(data)) = (&events_tx, usage_row(res.as_ref().ok(), active_model.as_deref(), context)) {
                let _ = tx.send(TurnEvent::Item {
                    item: new_interaction_id("use"),
                    kind: "usage".to_owned(),
                    status: "completed".to_owned(),
                    data,
                    native: Some(json!({ "provider": self.d.id.as_str(), "thread": sid })),
                    images: Vec::new(),
                });
            }
            if let Some(usage) = res.as_ref().ok().filter(|_| !saw_usage_event).and_then(|value| {
                parse_acp_prompt_usage(value, active_model, Some(sid.clone()))
            }) {
                if let Some(ref tx) = events_tx {
                    let _ = tx.send(usage);
                }
            }
            if let Some(failure) = link.halted().and_then(|halt| halt_failure(self.d, halt)) {
                return Err(failure);
            }
            let interrupted = stopped
                || link.halted().is_some()
                || match &res {
                    Ok(value) => value["stopReason"] == "cancelled",
                    Err(error) => matches!(error, AdapterError::Rpc { code: Some(-32800), .. }),
                };
            if !interrupted {
                let value = res.map_err(|error| outcome::classify(self.d, error, false))?;
                if let Some(failure) = outcome::stop_failure(self.d, value["stopReason"].as_str()) {
                    return Err(failure);
                }
            }
            if let Some(ref tx) = events_tx {
                let _ = tx.send(TurnEvent::Completed {
                    text: accumulated.clone(),
                    native_session_id: Some(sid.clone()),
                    interrupted,
                });
            }
            Ok(TurnResult {
                text: accumulated,
                native_session_id: Some(sid),
                interrupted,
            })
        })
    }

    fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            self.interrupted.store(true, Ordering::SeqCst);
            let proc = self.state.lock().await.process.clone();
            // First, since a CLI that stopped reading holds up what follows.
            self.signal.notify_one();
            if let Some(proc) = proc {
                let link = Arc::clone(&proc.link);
                // A prompt that is still being written holds the input.
                let cancel = tokio::spawn(async move { link.cancel_turn().await });
                let _ = tokio::time::timeout(CANCEL_LIMIT, cancel).await;
                proc.link.close_cards("interrupted");
            }
            Ok(())
        })
    }

    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            self.closing.store(true, Ordering::SeqCst);
            self.signal.notify_one();
            let proc = self.state.lock().await.process.take();
            match proc {
                Some(p) => p.shutdown().await,
                // A process that still opens its session isn't in the state yet.
                None => self.group.stop().await,
            }
            self.closing.store(false, Ordering::SeqCst);
            Ok(())
        })
    }
}

fn unconfirmed(d: &Dialect) -> AdapterError {
    outcome::failed(
        d,
        crate::thread_ops::FailureClass::TransportError,
        false,
        "{name} did not confirm it received the message",
    )
}

/// The largest part of a CLI's own log that one turn is read from.
const LOG_LIMIT: u64 = 64 * 1024 * 1024;

/// What a turn used, from the CLI's own log behind the first `from` bytes. The CLI may still be writing its end.
async fn logged_usage(log: &OwnLog, env: &HashMap<String, String>, session: &str, since: i64, from: u64) -> Option<Value> {
    let (file, spent) = (log.file, log.spent);
    let mut found = None;
    for wait in [0, 50, 200, 500] {
        tokio::time::sleep(Duration::from_millis(wait)).await;
        let (env, session) = (env.clone(), session.to_owned());
        let (usage, ended) = tokio::task::spawn_blocking(move || {
            use std::io::{Read, Seek};
            let mut file = std::fs::File::open(file(&env, &session)?).ok()?;
            // A log that became shorter was written again.
            let start = if file.metadata().ok()?.len() >= from { from } else { 0 };
            file.seek(std::io::SeekFrom::Start(start)).ok()?;
            let mut bytes = Vec::new();
            file.take(LOG_LIMIT).read_to_end(&mut bytes).ok()?;
            Some(spent(&bytes, since))
        })
        .await
        .ok()?
        .unwrap_or_default();
        found = usage.or(found);
        if ended {
            break;
        }
    }
    found
}

/// How a turn that Bosun stopped fails. A new rule only cancels it.
fn halt_failure(d: &Dialect, halt: Halt) -> Option<AdapterError> {
    match halt {
        Halt::Rules => None,
        Halt::Drift => Some(outcome::permission(d, outcome::DRIFT)),
        Halt::Quarantine => Some(outcome::permission(d, outcome::QUARANTINED)),
        Halt::Breach => Some(outcome::permission(d, outcome::UNMEDIATED)),
    }
}

/// The version of a CLI that doesn't tell it in the protocol. Asked once for each file that is installed.
pub(crate) async fn version_of(runtime: RuntimeId, binary: &Path) -> Option<String> {
    type Known = HashMap<(PathBuf, Option<std::time::SystemTime>), String>;
    static KNOWN: std::sync::OnceLock<StdMutex<Known>> = std::sync::OnceLock::new();
    let known = KNOWN.get_or_init(Default::default);
    let file = (binary.to_path_buf(), std::fs::metadata(binary).and_then(|meta| meta.modified()).ok());
    if let Some(version) = known.lock().unwrap_or_else(|e| e.into_inner()).get(&file) {
        return Some(version.clone());
    }
    let version = crate::runtimes::discovery::probe_cli_version(runtime, binary).await?;
    known.lock().unwrap_or_else(|e| e.into_inner()).insert(file, version.clone());
    Some(version)
}

/// Opens or resumes the session and brings it into the state a turn needs. `None` when the CLI was told
/// that its questions are shown, and its version is not one of `relayed`.
async fn open_session(
    d: &'static Dialect,
    proc: &AcpProcess,
    binary: &Path,
    config: &RuntimeSessionConfig,
    effort: Option<ModelEffort>,
    relayed: Option<&[&str]>,
) -> Result<Option<String>, AdapterError> {
    let link = &proc.link;
    let init = link
        .request(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": if relayed.is_some() { json!({ "elicitation": { "form": {} } }) } else { json!({}) },
                "clientInfo": { "name": "bosun", "version": env!("CARGO_PKG_VERSION") }
            }),
        )
        .await
        .map_err(|e| outcome::classify(d, e, false))?;
    if init["protocolVersion"] != 1 {
        return Err(outcome::failed(
            d,
            crate::thread_ops::FailureClass::RuntimeUnavailable,
            false,
            "{name} speaks a version of ACP that Bosun does not support",
        ));
    }
    let version = match d.version {
        Some(told) => told(&init),
        None => version_of(d.id, binary).await,
    };
    if let Some(failure) = quarantine::gate(d, link.data_dir().as_deref(), version.as_deref()) {
        return Err(AdapterError::Failed(d.id, failure));
    }
    if relayed.is_some_and(|versions| !version.as_deref().is_some_and(|v| versions.contains(&v))) {
        return Ok(None);
    }
    *link.version.lock().unwrap_or_else(|e| e.into_inner()) = version;
    let capabilities = &init["agentCapabilities"];
    // Every later open continues the session.
    let continues =
        if d.loads { capabilities["loadSession"] == true } else { capabilities["sessionCapabilities"]["resume"].is_object() };
    if !continues {
        return Err(outcome::failed(
            d,
            crate::thread_ops::FailureClass::RuntimeUnavailable,
            false,
            "{name} cannot resume sessions",
        ));
    }
    link.images.store(capabilities["promptCapabilities"]["image"] == true, Ordering::SeqCst);

    if let Some(method) = (d.sign_in)(&init, &link.env()) {
        link.request("authenticate", json!({ "methodId": method })).await.map_err(|e| outcome::classify(d, e, false))?;
    }

    let mut params = json!({ "cwd": config.cwd, "mcpServers": [] });
    if let Some(meta) = (d.session_meta)() {
        params["_meta"] = meta;
    }
    let resume = config.native_session_id.as_deref();
    let method = if let Some(existing) = resume {
        params["sessionId"] = json!(existing);
        if d.loads { "session/load" } else { "session/resume" }
    } else {
        "session/new"
    };
    let opened =
        link.request(method, params).await.map_err(|e| outcome::classify(d, e, resume.is_some()))?;
    let session = link.session.lock().unwrap_or_else(|e| e.into_inner()).clone().ok_or_else(|| {
        AdapterError::Protocol(d.id, "session/new returned no sessionId".into())
    })?;
    link.pin_mode().await?;
    if let Some(model) = extract_acp_config_model(&opened) {
        link.native.lock().unwrap_or_else(|e| e.into_inner()).model = Some(model);
    }

    // Resuming may reset both, so they are set again on every open.
    if let Some(model) = &config.model {
        link.configure("model", model, "model").await?;
    }
    if let Some(effort) = effort {
        link.configure(&link.level_option(), model_effort_str(effort), "thought level").await?;
    }
    Ok(Some(session))
}
