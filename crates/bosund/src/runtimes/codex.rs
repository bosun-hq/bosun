//! Official OpenAI Codex (`codex app-server`) JSON-RPC 2.0 adapter driver with
//! 5-minute idle release, transparent `thread/resume`, live tool/diff/rate-limit/context events,
//! `effort`/`serviceTier`/attachments support, and interactive approvals & questions.

mod approvals;
#[cfg(unix)]
mod bun_path;
mod child_transcript;
pub(super) mod failure;
mod turn_items;

use chrono::Utc;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, watch, Mutex, Notify};
use tracing::{debug, warn};

use crate::approvals::{
    classify_approval_path, compute_bind_digest, compute_exact_action_key, compute_question_bind,
    sha256_b64u, ActionKind, ApprovalChoice, ApprovalPolicyAction, ApprovalResolution,
    ApprovalScope, ApprovalType, PendingApprovalDetails, PolicyEvalContext, QuestionAnswerEntry,
    QuestionDef, QuestionOptionDef, RuleEffect, NATIVE_DECLINE_FEEDBACK,
};
use crate::config::user_home;
use crate::crypto::{b64u, hmac_sha256, random_bytes};
use crate::protocol::{PermissionMode, RuntimeId};
use crate::thread_ops::{FailureClass, RunFailure};
use crate::runtimes::catalog::parse_codex_rate_limits;
use crate::native_children::NativeChildren;
use crate::runtimes::agent_group::{AgentGroup, AgentGroupGuard};
use crate::prs::RuntimeBillingMode;
use crate::runtimes::billing::{codex_payer, BillingGate, Payer};
use crate::runtimes::gateway::{self, Gateway, SavedKey};
use crate::runtimes::discovery::find_runtime_binary;
use crate::runtimes::{
    ensure_loopback_no_proxy, format_attachment_prompt_suffix, is_image_attachment,
    is_native_secret_prompt, merge_extra_env, model_effort_str, new_interaction_id,
    parse_shell_command_segments, scrubbed_base_env, shell_script, shell_script_argv, AdapterError, AdapterFuture, McpFailures, RuntimeAdapter,
    RuntimeInteractionCtx, RuntimeSessionConfig, RuntimeSessionExtras, TaskMcpEndpointConfig,
    TurnEvent, TurnRequest, TurnResult,
};

/// No-telemetry flags matching `apps/bosund/src/adapters/codex/launch.ts`.
pub const CODEX_NO_TELEMETRY_ARGS: &[&str] = &[
    "-c",
    "analytics.enabled=false",
    "-c",
    "feedback.enabled=false",
    "-c",
    r#"otel.exporter="none""#,
    "-c",
    r#"otel.trace_exporter="none""#,
    "-c",
    r#"otel.metrics_exporter="none""#,
    "-c",
    "otel.log_user_prompt=false",
];

pub fn codex_launch_env() -> HashMap<String, String> {
    let mut env = scrubbed_base_env();
    env.insert(
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE".to_owned(),
        "Bosun".to_owned(),
    );
    remove_codex_credentials(&mut env);
    ensure_loopback_no_proxy(&mut env);
    env
}

/// Codex uses its saved login. An inherited credential could bill a different account.
fn remove_codex_credentials(env: &mut HashMap<String, String>) {
    for key in ["CODEX_ACCESS_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"] {
        env.remove(key);
    }
}

/// Scrubbed Codex launch environment merged with session `extra_env` (`BOSUN_*`, etc.).
pub fn codex_launch_env_with_extra(extra: &HashMap<String, String>) -> HashMap<String, String> {
    let mut env = codex_launch_env();
    merge_extra_env(&mut env, extra);
    env.insert(
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE".to_owned(),
        "Bosun".to_owned(),
    );
    remove_codex_credentials(&mut env);
    ensure_loopback_no_proxy(&mut env);
    env
}

pub fn build_codex_app_server_args() -> Vec<String> {
    let mut args = vec![
        "app-server".to_owned(),
        "-c".to_owned(),
        "thread_unload_delay_secs=0".to_owned(),
        "--listen".to_owned(),
        "stdio://".to_owned(),
    ];
    args.extend(CODEX_NO_TELEMETRY_ARGS.iter().map(|s| (*s).to_owned()));
    args.extend([
        "-c".to_owned(),
        "features.hooks=false".to_owned(),
        // Codex says what it writes to a file while it writes it, not only at the end. It warns the person about
        // every feature that is not finished.
        "-c".to_owned(),
        "features.apply_patch_streaming_events=true".to_owned(),
        "-c".to_owned(),
        "suppress_unstable_features_warning=true".to_owned(),
        "-c".to_owned(),
        "web_search=disabled".to_owned(),
        "-c".to_owned(),
        "allow_login_shell=false".to_owned(),
        // Commands get the inherited environment without its keys, tokens and secrets.
        "-c".to_owned(),
        "shell_environment_policy.ignore_default_excludes=false".to_owned(),
        "-c".to_owned(),
        "sandbox_workspace_write.network_access=false".to_owned(),
        "-c".to_owned(),
        "sandbox_workspace_write.exclude_tmpdir_env_var=true".to_owned(),
        "-c".to_owned(),
        "sandbox_workspace_write.exclude_slash_tmp=true".to_owned(),
    ]);
    args
}

/// Sets `PATH` for the commands Codex runs, as one TOML string. A relative or empty entry would
/// find programs in the project.
fn codex_shell_path_args(path: &str) -> [String; 2] {
    let dirs: Vec<&str> = path.split(':').filter(|dir| dir.starts_with('/')).collect();
    let path = if dirs.is_empty() { "/usr/bin:/bin:/usr/sbin:/sbin".to_owned() } else { dirs.join(":") };
    let literal = Value::from(path).to_string().replace('\u{7f}', "\\u007f");
    [
        "-c".to_owned(),
        format!("shell_environment_policy.set.PATH={literal}"),
    ]
}

/// Maps Bosun `PermissionMode` to Codex `(sandbox, approvalPolicy)`.
pub fn codex_policy(mode: PermissionMode) -> (&'static str, &'static str) {
    match mode {
        PermissionMode::ReadOnly => ("read-only", "never"),
        PermissionMode::ApprovalRequired => ("read-only", "untrusted"),
        PermissionMode::Auto | PermissionMode::AutoEdit => ("workspace-write", "untrusted"),
        PermissionMode::FullAccess => ("danger-full-access", "never"),
    }
}

/// The first Codex whose own reviewer decides about what leaves the sandbox. An earlier one refuses the name of
/// the reviewer, or ignores it and asks nobody.
const FIRST_AUTO_REVIEW: (u64, u64) = (0, 124);

/// Whether the app-server that answered `initialize` has the reviewer. A version that can't be read has none.
fn has_auto_review(hello: &Value) -> bool {
    let version = hello["userAgent"].as_str().and_then(|agent| agent.split_once('/')).map_or("", |(_, rest)| rest);
    let mut parts = version.split(['.', ' ', '-']).map(|part| part.parse::<u64>());
    let (Some(Ok(major)), Some(Ok(minor))) = (parts.next(), parts.next()) else { return false };
    (major, minor) >= FIRST_AUTO_REVIEW
}

/// Who may decide about what leaves the sandbox. Codex refuses a turn that names somebody else.
#[derive(Clone, Copy, Default)]
struct Reviewers {
    codex: bool,
    person: bool,
}

impl Reviewers {
    /// From `configRequirements/read`: what the organization that manages this Codex leaves to its users.
    fn allowed_by(answer: &Value) -> Self {
        let allows = |list: &str, values: &[&str]| {
            answer["requirements"][list].as_array()
                .is_none_or(|allowed| allowed.iter().any(|entry| values.iter().any(|value| entry == value)))
        };
        Self {
            codex: allows("allowedApprovalPolicies", &["on-request"])
                && allows("allowedApprovalsReviewers", &["auto_review", "guardian_subagent"]),
            person: allows("allowedApprovalsReviewers", &["user"]),
        }
    }
}

/// Whether the person wrote a rule that Codex would not know of. Its sandbox runs commands without asking, so
/// such a thread goes on asking Bosun about each one.
fn has_own_limits(ctx: &RuntimeInteractionCtx, thread: &str) -> bool {
    let context = PolicyEvalContext { project: ctx.project_id.clone(), thread: Some(thread.to_owned()), runtime_gen: None };
    ctx.permissions.applicable_rules(&context).iter().any(|rule| {
        rule.effect != RuleEffect::Allow && !matches!(rule.pattern, crate::approvals::RulePattern::McpTool { .. })
    })
}

/// The folders where package managers keep downloads. Installing packages fails if they can't write there.
fn package_caches(home: &Path) -> Vec<String> {
    [
        ".npm", ".cache", ".pnpm-store", ".yarn", ".bun/install/cache", ".cargo/registry", ".cargo/git", ".gradle", ".m2",
        "go/pkg", ".local/share/pnpm", "Library/pnpm", "Library/Caches",
    ]
    .iter()
    .map(|folder| home.join(folder))
    .filter(|folder| folder.is_dir())
    .map(|folder| folder.to_string_lossy().into_owned())
    .collect()
}

/// Maps Bosun `PermissionMode` to Codex app-server v2 `turn/start` `(approvalPolicy, sandboxPolicy)`.
pub fn codex_turn_policies(mode: PermissionMode, cwd: &str) -> (&'static str, Value) {
    match mode {
        PermissionMode::ReadOnly => ("never", json!({ "type": "readOnly" })),
        PermissionMode::ApprovalRequired => ("untrusted", json!({ "type": "readOnly" })),
        PermissionMode::Auto | PermissionMode::AutoEdit => {
            let project = (!cwd.is_empty()).then(|| cwd.to_owned());
            let roots: Vec<String> = project.into_iter().chain(package_caches(&crate::config::user_home())).collect();
            (
                // For a Codex without its own reviewer, or a person with rules of their own: Codex asks Bosun about
                // each command, and Bosun's rules decide which ones a person sees. See `reviewed_turn_policies`.
                "untrusted",
                json!({
                    "type": "workspaceWrite",
                    "writableRoots": roots,
                    "networkAccess": true,
                    "excludeTmpdirEnvVar": false,
                    "excludeSlashTmp": false,
                }),
            )
        }
        PermissionMode::FullAccess => ("never", json!({ "type": "dangerFullAccess" })),
    }
}

/// Automatic mode with Codex's own reviewer. The sandbox runs what stays in the project. Whatever needs more,
/// the network too, goes to the reviewer, and only what Codex leaves to a person reaches Bosun.
fn reviewed_turn_policies(cwd: &str) -> (&'static str, Value) {
    let (_, mut sandbox) = codex_turn_policies(PermissionMode::AutoEdit, cwd);
    sandbox["networkAccess"] = json!(false);
    ("on-request", sandbox)
}

/// One user message: the text, with the paths of its files, and its images.
fn codex_input(text: String, attachments: Vec<PathBuf>) -> Vec<Value> {
    let (images, files): (Vec<_>, Vec<_>) = attachments.into_iter().partition(|path| is_image_attachment(path));
    let text = match format_attachment_prompt_suffix(&files) {
        Some(suffix) if text.is_empty() => suffix,
        Some(suffix) => format!("{text}\n{suffix}"),
        None => text,
    };
    let images = images.iter().map(|path| json!({ "type": "localImage", "path": path.to_string_lossy() }));
    std::iter::once(json!({ "type": "text", "text": text })).chain(images).collect()
}

fn codex_reasoning_summary(config: &Value) -> &'static str {
    match config
        .pointer("/config/model_reasoning_summary")
        .and_then(Value::as_str)
    {
        Some("none") => "none",
        Some("concise") => "concise",
        Some("detailed") => "detailed",
        _ => "auto",
    }
}

fn codex_ts_ms(item: &Value, key: &str) -> Option<i64> {
    item.get(key).and_then(Value::as_i64).filter(|&v| v >= 0)
}

fn codex_item_id(params: &Value, item: &Value) -> Option<String> {
    item.get("id")
        .or_else(|| item.get("itemId"))
        .or_else(|| item.get("callId"))
        .or_else(|| params.get("itemId"))
        .and_then(|v| {
            v.as_str()
                .map(str::to_owned)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        })
        .filter(|s| !s.is_empty())
}

fn extract_reasoning_summary(item: &Value) -> (Vec<String>, Option<u64>) {
    // The app-server keeps its displayable summary and raw model reasoning separate.
    let summary = item
        .get("summary")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|part| {
            part.as_str()
                .or_else(|| part.get("text").and_then(Value::as_str))
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        })
        .collect();
    let duration_ms = item.get("durationMs").and_then(Value::as_u64).or_else(|| {
        let start = codex_ts_ms(item, "startedAtMs")?;
        let end = codex_ts_ms(item, "completedAtMs")?;
        (end >= start).then_some((end - start) as u64)
    });
    (summary, duration_ms)
}

fn combine_codex_changes_diff(changes: Option<&Value>) -> Option<String> {
    let arr = changes?.as_array()?;
    let mut parts = Vec::new();
    for entry in arr {
        if let Some(diff) = entry.get("diff").and_then(Value::as_str) {
            if !diff.is_empty() {
                parts.push(diff.to_owned());
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

fn sanitize_bosun_mcp_entry(val: &Value) -> Value {
    let Some(obj) = val.as_object() else {
        return val.clone();
    };
    let mut out = obj.clone();
    if let Some(child_key) = out.remove("childKey") {
        if let Some(thr) = child_key.get("thread").and_then(Value::as_str) {
            out.insert("childThread".to_owned(), json!(thr));
        }
    }
    if let Some(atts) = out.get_mut("attachments").and_then(Value::as_array_mut) {
        for att in atts.iter_mut() {
            if let Some(att_obj) = att.as_object_mut() {
                att_obj.remove("fileKey");
            }
        }
    }
    Value::Object(out)
}

fn sanitize_bosun_mcp_tool_input(raw: &Value) -> Value {
    let Some(obj) = raw.as_object() else {
        return raw.clone();
    };
    if let Some(tasks) = obj.get("tasks").and_then(Value::as_array) {
        let mut out = obj.clone();
        out.insert(
            "tasks".to_owned(),
            Value::Array(tasks.iter().map(sanitize_bosun_mcp_entry).collect()),
        );
        return Value::Object(out);
    }
    sanitize_bosun_mcp_entry(raw)
}

/// Codex writes an unset field as `null`, which must not hide the field that is set.
fn without_nulls(item: &Value) -> Value {
    let mut item = item.clone();
    if let Some(fields) = item.as_object_mut() {
        fields.retain(|_, value| !value.is_null());
    }
    item
}

/// Codex names the kind of a change `{"type":"update","move_path":null}`. The record holds the name.
fn codex_file_changes(item: &Value) -> Value {
    let mut changes = item.get("changes").cloned().unwrap_or_else(|| json!([]));
    for change in changes.as_array_mut().into_iter().flatten() {
        let Some(kind) = change["kind"]["type"].as_str().map(str::to_owned) else { continue };
        let moved = change["kind"]["move_path"].as_str().map(str::to_owned);
        change["kind"] = json!(kind);
        if let Some(moved) = moved {
            change["movePath"] = json!(moved);
        }
    }
    changes
}

struct WrittenPatch {
    /// The size that was shown last.
    shown: usize,
    /// The model's response with this patch has ended.
    complete: bool,
}

/// The patches that the model writes and Codex has not started to apply. Codex sends each one again twice a second,
/// whole, so it is only passed on when it has grown by a quarter.
#[derive(Default)]
struct Written(HashMap<String, WrittenPatch>);

impl Written {
    fn update(&mut self, call_id: &str, changes: Value, started: bool) -> Option<TurnEvent> {
        let call_id = call_id.to_owned();
        let size = changes.to_string().len();
        match self.0.get_mut(&call_id) {
            Some(patch) if size < patch.shown + patch.shown / 4 => return None,
            Some(patch) => patch.shown = size,
            None if started => {}
            None if changes.as_array().is_none_or(Vec::is_empty) => return None,
            None => {
                self.0.insert(call_id.clone(), WrittenPatch { shown: size, complete: false });
                return Some(TurnEvent::ToolCallStarted {
                    call_id,
                    name: "fileChange".to_owned(),
                    kind: "file_change".to_owned(),
                    input: json!({ "changes": changes }),
                });
            }
        }
        Some(TurnEvent::FileChangeUpdated { call_id, changes })
    }

    /// Codex starts to apply a patch: one that is shown already gets its final text.
    fn finish(&mut self, event: &mut TurnEvent) {
        let TurnEvent::ToolCallStarted { call_id, input, .. } = event else { return };
        if self.0.remove(call_id).is_some() {
            *event = TurnEvent::FileChangeUpdated { call_id: std::mem::take(call_id), changes: input["changes"].take() };
        }
    }

    fn response_ended(&mut self) {
        self.0.values_mut().for_each(|patch| patch.complete = true);
    }

    /// Codex says nothing about a patch that does not fit its file. It is over when the turn goes on with something
    /// else, because Codex applies the patches of a response before it asks the model again.
    fn refused(&mut self, next: Option<&str>) -> Vec<TurnEvent> {
        let over: Vec<String> =
            self.0.iter().filter(|(id, patch)| patch.complete && next != Some(id.as_str())).map(|(id, _)| id.clone()).collect();
        over.into_iter()
            .map(|call_id| {
                self.0.remove(&call_id);
                TurnEvent::ToolCallCompleted {
                    call_id, name: "fileChange".to_owned(), output: json!({ "status": "failed" }), is_error: true, diff: None,
                }
            })
            .collect()
    }
}

fn is_codex_image_gen_extension(item: &Value) -> bool {
    let is_ext = matches!(
        item.get("type").and_then(Value::as_str),
        Some("Extension" | "extension")
    );
    is_ext
        && item.get("kind").and_then(Value::as_str) == Some("image_gen.generation")
}

fn codex_image_gen_prompt(item: &Value) -> Option<String> {
    item.get("prompt")
        .or_else(|| item.get("revisedPrompt"))
        .or_else(|| item.pointer("/input/prompt"))
        .or_else(|| item.pointer("/arguments/prompt"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn parse_codex_item_started_with_params(params: &Value, item: &Value) -> Option<TurnEvent> {
    let item = &without_nulls(item);
    let call_id = codex_item_id(params, item)?;
    let item_type = item.get("type").and_then(Value::as_str)?;
    if matches!(item_type, "imageGeneration" | "imageGenerationCall")
        || is_codex_image_gen_extension(item)
    {
        let input = codex_image_gen_prompt(item)
            .map(|p| json!({ "prompt": p }))
            .unwrap_or(Value::Null);
        return Some(TurnEvent::ToolCallStarted {
            call_id,
            name: "imageGeneration".to_owned(),
            kind: "codex".to_owned(),
            input,
        });
    }
    match item_type {
        "reasoning" => Some(TurnEvent::ReasoningStarted {
            item_id: call_id,
            started_at_ms: codex_ts_ms(item, "startedAtMs"),
        }),
        "imageView" => {
            let raw_path = item
                .get("path")
                .or_else(|| item.get("imagePath"))
                .or_else(|| item.get("filePath"))
                .and_then(Value::as_str);
            Some(TurnEvent::ToolCallStarted {
                call_id,
                name: "imageView".to_owned(),
                kind: "codex".to_owned(),
                input: raw_path.map(|p| json!({ "path": p })).unwrap_or(Value::Null),
            })
        }
        "commandExecution" | "command_execution" => Some(TurnEvent::ToolCallStarted {
            call_id,
            name: "commandExecution".to_owned(),
            kind: "command".to_owned(),
            input: json!({
                "command": item.get("command").cloned().unwrap_or(Value::Null),
                "cwd": item.get("cwd").cloned().unwrap_or(Value::Null),
                "commandActions": item.get("commandActions").cloned().unwrap_or_else(|| json!([])),
            }),
        }),
        "fileChange" => Some(TurnEvent::ToolCallStarted {
            call_id,
            name: "fileChange".to_owned(),
            kind: "file_change".to_owned(),
            input: json!({
                "changes": codex_file_changes(item),
            }),
        }),
        "mcpToolCall" | "dynamicToolCall" | "functionCallOutput" => {
            let server = item
                .get("server")
                .or_else(|| item.get("namespace"))
                .and_then(Value::as_str)
                .unwrap_or(if item_type == "mcpToolCall" { "mcp" } else { "codex" });
            let tool = item
                .get("tool")
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let raw_args = item.get("arguments").cloned().unwrap_or(Value::Null);
            let input = if server == crate::task_mcp::TASK_MCP_NAME {
                sanitize_bosun_mcp_tool_input(&raw_args)
            } else if item_type == "mcpToolCall" && server == "chrome-devtools"
                && matches!(tool, "new_page" | "take_snapshot") {
                reviewable_external_mcp_input(server, tool, &raw_args)
                    .unwrap_or_else(|| json!({ "redacted": true }))
            } else {
                raw_args
            };
            Some(TurnEvent::ToolCallStarted {
                call_id,
                name: tool.to_owned(),
                kind: server.to_owned(),
                input,
            })
        }
        "webSearch" => Some(TurnEvent::ToolCallStarted {
            call_id,
            name: "webSearch".to_owned(),
            kind: "tool".to_owned(),
            input: item
                .get("query")
                .map(|q| json!({ "query": q }))
                .unwrap_or_else(|| item.clone()),
        }),
        "collabAgentToolCall" => {
            let tool = item
                .get("tool")
                .and_then(Value::as_str)
                .unwrap_or("collabAgent");
            let mut input = serde_json::Map::new();
            if let Some(prompt) = item.get("prompt").filter(|v| !v.is_null()) {
                input.insert("prompt".to_owned(), prompt.clone());
            }
            if let Some(model) = item.get("model").filter(|v| !v.is_null()) {
                input.insert("model".to_owned(), model.clone());
            }
            if let Some(receivers) = item.get("receiverThreadIds").filter(|v| !v.is_null()) {
                input.insert("receiverThreadIds".to_owned(), receivers.clone());
            }
            Some(TurnEvent::ToolCallStarted {
                call_id,
                name: tool.to_owned(),
                kind: "codex".to_owned(),
                input: Value::Object(input),
            })
        }
        _ => None,
    }
}

fn parse_codex_item_completed_with_params(params: &Value, item: &Value) -> Option<TurnEvent> {
    let item = &without_nulls(item);
    let call_id = codex_item_id(params, item)?;
    let item_type = item.get("type").and_then(Value::as_str)?;
    let status = item.get("status").and_then(Value::as_str);
    let exit_code_nonzero = item
        .get("exitCode")
        .and_then(Value::as_i64)
        .is_some_and(|c| c != 0);
    let is_error = matches!(status, Some("failed" | "declined" | "cancelled" | "interrupted"))
        || item.get("error").is_some_and(|e| !e.is_null())
        || item.get("failure").is_some_and(|e| !e.is_null())
        || exit_code_nonzero;

    if matches!(item_type, "imageGeneration" | "imageGenerationCall")
        || is_codex_image_gen_extension(item)
    {
        let mut out = serde_json::Map::new();
        if let Some(res_str) = item.get("result").and_then(Value::as_str) {
            out.insert("b64_json".to_owned(), Value::String(res_str.to_owned()));
        } else if let Some(res_val) = item.get("result").filter(|v| !v.is_null()) {
            out.insert("result".to_owned(), res_val.clone());
        }
        for key in [
            "savedPath",
            "outputPath",
            "path",
            "filePath",
            "revisedPrompt",
            "prompt",
            "status",
            "error",
            "failure",
            "b64_json",
            "imageBase64",
            "image_base64",
        ] {
            if let Some(v) = item.get(key).filter(|v| !v.is_null()) {
                out.insert(key.to_owned(), v.clone());
            }
        }
        return Some(TurnEvent::ToolCallCompleted {
            call_id,
            name: "imageGeneration".to_owned(),
            output: Value::Object(out),
            is_error,
            diff: None,
        });
    }

    match item_type {
        "imageView" => Some(TurnEvent::ToolCallCompleted {
            call_id,
            name: "imageView".to_owned(),
            output: item.clone(),
            is_error,
            diff: None,
        }),
        "agentMessage" => {
            let text = item
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let phase = item
                .get("phase")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            Some(TurnEvent::AssistantMessageCompleted {
                item_id: Some(call_id),
                text,
                phase,
            })
        }
        "reasoning" => {
            let (summary, duration_ms) = extract_reasoning_summary(item);
            Some(TurnEvent::ReasoningCompleted {
                item_id: call_id,
                summary,
                text: None,
                duration_ms,
            })
        }
        "commandExecution" | "command_execution" => {
            let out_val = item
                .get("aggregatedOutput")
                .filter(|v| !v.is_null())
                .or_else(|| item.get("output").filter(|v| !v.is_null()))
                .or_else(|| item.pointer("/error/message"))
                .or_else(|| item.get("error").filter(|v| !v.is_null()))
                .cloned()
                .unwrap_or(Value::Null);
            Some(TurnEvent::ToolCallCompleted {
                call_id,
                name: "commandExecution".to_owned(),
                output: json!({
                    "command": item.get("command").cloned().unwrap_or(Value::Null),
                    "cwd": item.get("cwd").cloned().unwrap_or(Value::Null),
                    "output": out_val,
                    "exitCode": item.get("exitCode").cloned().unwrap_or(Value::Null),
                    "commandActions": item.get("commandActions").cloned().unwrap_or_else(|| json!([])),
                    "status": item.get("status").cloned().unwrap_or(Value::Null),
                    "durationMs": item.get("durationMs").cloned().unwrap_or(Value::Null),
                }),
                is_error,
                diff: None,
            })
        }
        "fileChange" => {
            let diff = combine_codex_changes_diff(item.get("changes"));
            Some(TurnEvent::ToolCallCompleted {
                call_id,
                name: "fileChange".to_owned(),
                output: json!({
                    "changes": codex_file_changes(item),
                }),
                is_error,
                diff,
            })
        }
        "mcpToolCall" | "dynamicToolCall" | "functionCallOutput" => {
            let tool = item
                .get("tool")
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let output = item
                .get("result")
                .or_else(|| item.get("contentItems"))
                .or_else(|| item.get("output"))
                .or_else(|| item.get("error"))
                .cloned()
                .unwrap_or(Value::Null);
            Some(TurnEvent::ToolCallCompleted {
                call_id,
                name: tool.to_owned(),
                output,
                is_error,
                diff: None,
            })
        }
        "webSearch" => {
            let output = item
                .get("results")
                .or_else(|| item.get("action"))
                .cloned()
                .unwrap_or(Value::Null);
            Some(TurnEvent::ToolCallCompleted {
                call_id,
                name: "webSearch".to_owned(),
                output,
                is_error,
                diff: None,
            })
        }
        "collabAgentToolCall" => {
            let tool = item
                .get("tool")
                .and_then(Value::as_str)
                .unwrap_or("collabAgent");
            let output = item
                .get("agentsStates")
                .or_else(|| item.get("status"))
                .cloned()
                .unwrap_or(Value::Null);
            Some(TurnEvent::ToolCallCompleted {
                call_id,
                name: tool.to_owned(),
                output,
                is_error,
                diff: None,
            })
        }
        "plan" => {
            let text = item
                .get("text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            text.map(|t| TurnEvent::PlanUpdated {
                text: Some(t),
                steps: Vec::new(),
            })
        }
        "contextCompaction" => Some(TurnEvent::CompactionCompleted),
        _ => None,
    }
}

/// Parses a Codex app-server JSON-RPC notification into zero or more normalized `TurnEvent`s.
pub fn parse_codex_notifications(method: &str, params: &Value) -> Vec<TurnEvent> {
    match method {
        "item/agentMessage/delta" => params["delta"]
            .as_str()
            .map(|d| vec![TurnEvent::TextDelta { text: d.to_owned() }])
            .unwrap_or_default(),
        "item/reasoning/summaryTextDelta" | "item/reasoning/summaryPartAdded" => {
            let Some(item_id) = codex_item_id(params, params) else {
                return Vec::new();
            };
            let text = if method == "item/reasoning/summaryTextDelta" {
                params["delta"].as_str()
            } else {
                params
                    .get("text")
                    .or_else(|| params.get("delta"))
                    .and_then(Value::as_str)
                    .or_else(|| (params["summaryIndex"].as_u64()? > 0).then_some("\n\n"))
            };
            text.filter(|text| !text.is_empty())
                .map(|text| {
                    vec![TurnEvent::ReasoningItemDelta {
                        item_id,
                        text: text.to_owned(),
                    }]
                })
                .unwrap_or_default()
        }
        "item/mcpToolCall/progress" => {
            let call_id = params
                .get("itemId")
                .or_else(|| params.get("callId"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let message = params
                .get("message")
                .or_else(|| params.get("status"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match (call_id, message) {
                (Some(cid), Some(msg)) => vec![TurnEvent::ToolCallProgress {
                    call_id: cid.to_owned(),
                    message: msg.to_owned(),
                }],
                _ => Vec::new(),
            }
        }
        "turn/plan/updated" => {
            let text = params
                .get("explanation")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let steps: Vec<Value> = params
                .get("plan")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|entry| {
                            let label = entry
                                .get("step")
                                .or_else(|| entry.get("text"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())?;
                            let status = match entry.get("status").and_then(Value::as_str) {
                                Some("completed") => "completed",
                                Some("inProgress" | "in_progress" | "running") => "running",
                                _ => "pending",
                            };
                            Some(json!({ "text": label, "status": status }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            if text.is_some() || !steps.is_empty() {
                vec![TurnEvent::PlanUpdated { text, steps }]
            } else {
                Vec::new()
            }
        }
        "codex/event/agent_reasoning_delta" => params
            .pointer("/msg/delta")
            .or_else(|| params.get("delta"))
            .and_then(Value::as_str)
            .filter(|d| !d.is_empty())
            .map(|d| vec![TurnEvent::ReasoningDelta { text: d.to_owned() }])
            .unwrap_or_default(),
        "codex/event/agent_reasoning_section_break" => {
            vec![TurnEvent::ReasoningDelta {
                text: "\n\n".to_owned(),
            }]
        }
        "codex/event/agent_reasoning" => params
            .pointer("/msg/text")
            .or_else(|| params.get("text"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| vec![TurnEvent::ReasoningDelta { text: t.to_owned() }])
            .unwrap_or_default(),
        "codex/event/exec_command_begin" => {
            let msg = params.get("msg").unwrap_or(params);
            let Some(call_id) = msg
                .get("call_id")
                .or_else(|| msg.get("callId"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Vec::new();
            };
            vec![TurnEvent::ToolCallStarted {
                call_id: call_id.to_owned(),
                name: "commandExecution".to_owned(),
                kind: "command".to_owned(),
                input: json!({
                    "command": msg.get("command").cloned().unwrap_or(Value::Null),
                    "cwd": msg.get("cwd").cloned().unwrap_or(Value::Null),
                    "commandActions": msg.get("parsed_cmd").cloned().unwrap_or_else(|| json!([])),
                }),
            }]
        }
        "codex/event/exec_command_end" => {
            let msg = params.get("msg").unwrap_or(params);
            let Some(call_id) = msg
                .get("call_id")
                .or_else(|| msg.get("callId"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Vec::new();
            };
            let exit_code = msg.get("exit_code").or_else(|| msg.get("exitCode"));
            let status = msg.get("status").and_then(Value::as_str);
            let is_error = matches!(status, Some("failed" | "declined" | "cancelled" | "interrupted"))
                || exit_code.and_then(Value::as_i64).is_some_and(|c| c != 0);
            let out_val = msg
                .get("aggregated_output")
                .or_else(|| msg.get("formatted_output"))
                .or_else(|| msg.get("stderr").filter(|v| v.as_str().is_some_and(|s| !s.is_empty())))
                .or_else(|| msg.get("stdout"))
                .cloned()
                .unwrap_or(Value::Null);
            vec![TurnEvent::ToolCallCompleted {
                call_id: call_id.to_owned(),
                name: "commandExecution".to_owned(),
                output: json!({
                    "command": msg.get("command").cloned().unwrap_or(Value::Null),
                    "cwd": msg.get("cwd").cloned().unwrap_or(Value::Null),
                    "output": out_val,
                    "exitCode": exit_code.cloned().unwrap_or(Value::Null),
                    "commandActions": msg.get("parsed_cmd").cloned().unwrap_or_else(|| json!([])),
                    "status": msg.get("status").cloned().unwrap_or(Value::Null),
                }),
                is_error,
                diff: None,
            }]
        }
        "item/started" => params
            .get("item")
            .and_then(|item| parse_codex_item_started_with_params(params, item))
            .into_iter()
            .collect(),
        "item/completed" => params
            .get("item")
            .and_then(|item| parse_codex_item_completed_with_params(params, item))
            .into_iter()
            .collect(),
        "account/rateLimits/updated" => {
            let now_ms = Utc::now().timestamp_millis();
            parse_codex_rate_limits(params, now_ms)
                .into_iter()
                .map(|lim| TurnEvent::RateLimitUpdate {
                    runtime: RuntimeId::Codex,
                    window: lim.window,
                    remaining: lim.remaining,
                    reset_at: lim.reset_at,
                    limited: lim.limited,
                })
                .collect()
        }
        "thread/tokenUsage/updated" => {
            let Some(root) = params.get("tokenUsage").or_else(|| params.get("usage")) else {
                return Vec::new();
            };
            let sample = root
                .get("last")
                .or_else(|| root.get("total"))
                .unwrap_or(root);
            let input = sample["inputTokens"].as_u64().unwrap_or(0);
            let output = sample["outputTokens"].as_u64().unwrap_or(0);
            let cached = sample["cachedInputTokens"].as_u64().unwrap_or(0);

            let mut out = vec![TurnEvent::Usage {
                input_tokens: input,
                output_tokens: output,
                cached_tokens: cached,
                cache_write_tokens: 0,
                model: None,
                native_session_id: None,
                input_includes_cached: true,
            }];

            if let Some(size) = root
                .get("modelContextWindow")
                .or_else(|| params.get("modelContextWindow"))
                .and_then(Value::as_u64)
                .filter(|&s| s > 0)
            {
                let used = root
                    .pointer("/last/inputTokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(input);
                out.push(TurnEvent::ContextUsageUpdate { used, size });
            }
            out
        }
        "turn/completed" => {
            let status = params["turn"]["status"]
                .as_str()
                .or_else(|| params["status"].as_str())
                .unwrap_or("completed");
            if status == "failed" {
                let failure = failure::classify(&params["turn"]["error"], None, None).failure;
                vec![TurnEvent::Failed {
                    class: failure.class.as_str().to_owned(),
                    retryable: failure.retryable,
                    message: failure.message,
                }]
            } else {
                vec![TurnEvent::Completed {
                    text: String::new(),
                    native_session_id: params["threadId"].as_str().map(str::to_owned),
                    interrupted: matches!(status, "interrupted" | "cancelled"),
                }]
            }
        }
        "configWarning" | "deprecationNotice" | "warning" | "guardianWarning" => {
            let text = ["text", "message", "summary"]
                .iter()
                .find_map(|key| params[*key].as_str())
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or("Codex configuration notice");
            // Codex also reports each request that its reviewer let through.
            if method == "guardianWarning" && text.starts_with("Automatic approval review approved") {
                return Vec::new();
            }
            vec![TurnEvent::Notice {
                level: "warning".to_owned(),
                code: method.to_owned(),
                text: text.to_owned(),
            }]
        }
        _ => Vec::new(),
    }
}

/// Parses a Codex app-server JSON-RPC notification into its primary normalized `TurnEvent`.
pub fn parse_codex_notification(method: &str, params: &Value) -> Option<TurnEvent> {
    parse_codex_notifications(method, params).into_iter().next()
}

/// Parses Codex `item/tool/requestUserInput` `questions` array into Bosun `QuestionDef`s
/// matching `nativeQuestions` in `apps/bosund/src/adapters/codex/records.ts`.
pub fn parse_codex_questions(raw: &Value) -> Option<Vec<QuestionDef>> {
    let arr = raw.as_array()?;
    if arr.is_empty() || arr.len() > 4 {
        return None;
    }
    let mut out = Vec::with_capacity(arr.len());
    let mut seen_ids = std::collections::HashSet::new();
    for entry in arr {
        let obj = entry.as_object()?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())?
            .to_owned();
        if !seen_ids.insert(id.clone()) {
            return None;
        }
        let prompt = obj.get("question").and_then(Value::as_str)?.to_owned();
        let header = obj
            .get("header")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let mut options = Vec::new();
        let mut seen_labels = std::collections::HashSet::new();
        if let Some(raw_opts) = obj.get("options").and_then(Value::as_array) {
            for opt in raw_opts {
                if let Some(label) = opt
                    .get("label")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    if !seen_labels.insert(label.to_owned()) {
                        return None;
                    }
                    let description = opt
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    options.push(QuestionOptionDef {
                        label: label.to_owned(),
                        description,
                        recommended: false,
                        preview: None,
                    });
                }
            }
        }
        let allow_other = obj
            .get("isOther")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || options.is_empty();
        out.push(QuestionDef {
            id,
            header,
            prompt,
            multi_select: false,
            allow_other,
            options,
        });
    }
    Some(out)
}

/// Formats Bosun answers into Codex's `{ answers: { <id>: { answers: [<val>] } } }` wire payload
/// matching `nativeAnswers` in `apps/bosund/src/adapters/codex/records.ts`.
pub fn build_codex_question_answers(
    questions: &[QuestionDef],
    answer: &BTreeMap<String, QuestionAnswerEntry>,
) -> Value {
    let mut map = Map::new();
    for q in questions {
        if let Some(entry) = answer.get(&q.id) {
            let values: Vec<String> = if !entry.selected.is_empty() {
                entry.selected.clone()
            } else if let Some(ref other) = entry.other {
                if !other.trim().is_empty() {
                    vec![other.clone()]
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            };
            map.insert(q.id.clone(), json!({ "answers": values }));
        }
    }
    json!({ "answers": Value::Object(map) })
}

/// `None` once Bosun has closed the stream to let the app-server exit.
type CodexStdin = Arc<Mutex<Option<ChildStdin>>>;

async fn write_codex_frame(stdin: &CodexStdin, payload: &Value) -> std::io::Result<()> {
    let mut guard = stdin.lock().await;
    let s = guard.as_mut().ok_or(std::io::ErrorKind::BrokenPipe)?;
    s.write_all(format!("{payload}\n").as_bytes()).await?;
    s.flush().await
}

async fn write_codex_reply(stdin: &CodexStdin, payload: &Value) {
    let _ = write_codex_frame(stdin, payload).await;
}

const MAX_CODEX_FRAME_BYTES: usize = 32 * 1024 * 1024;

/// Reads one line into `line`. Returns `false` at the end of the stream. A line over the limit
/// is dropped, so one huge tool result can't use up the daemon's memory or end the session.
pub(super) async fn read_json_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    line: &mut Vec<u8>,
) -> std::io::Result<bool> {
    line.clear();
    let mut oversized = false;
    loop {
        let chunk = reader.fill_buf().await?;
        if chunk.is_empty() {
            return Ok(!line.is_empty());
        }
        let end = chunk.iter().position(|&b| b == b'\n');
        let part = &chunk[..end.unwrap_or(chunk.len())];
        oversized |= line.len() + part.len() > MAX_CODEX_FRAME_BYTES;
        if oversized {
            line.clear();
        } else {
            line.extend_from_slice(part);
        }
        let used = end.map_or(chunk.len(), |at| at + 1);
        reader.consume(used);
        if end.is_some() {
            if oversized {
                warn!("dropped a runtime message over the size limit");
            }
            return Ok(true);
        }
    }
}

#[derive(Default)]
struct CodexHooks {
    interaction_ctx: Option<RuntimeInteractionCtx>,
    extras: RuntimeSessionExtras,
    mode_override: Option<PermissionMode>,
    attachments: Vec<PathBuf>,
    billing: Option<Arc<BillingGate>>,
    children: Option<Arc<NativeChildren>>,
    mcp: McpFailures,
}

pub(super) fn codex_approval_outcome(
    item_id: String,
    request_id: String,
    decision: String,
    resolution: Option<ApprovalResolution>,
) -> TurnEvent {
    if let Some(resolution) = resolution.filter(|res| {
        !res.cancelled && res.decision == ApprovalChoice::Decline
            && res.scope == ApprovalScope::Once && res.feedback.is_some()
    }) {
        TurnEvent::NativeApprovalDeclinedWithFeedback { resolution }
    } else {
        TurnEvent::ApprovalResolved { item_id, request_id, decision }
    }
}

fn notify_unsupported_input(events: Option<&mpsc::UnboundedSender<TurnEvent>>, secret: bool) {
    let (code, text) = if secret {
        ("native_secret_unsupported", "Ask for credentials through Bosun's request_secret tool.")
    } else {
        ("mcp_elicitation_unsupported", "Bosun cancelled an MCP input request it cannot display.")
    };
    if let Some(tx) = events {
        let _ = tx.send(TurnEvent::Notice {
            level: "warning".to_owned(),
            code: code.to_owned(),
            text: text.to_owned(),
        });
    }
}

fn empty_task_discovery_input(input: &Value) -> bool {
    input.is_null() || input.as_object().is_some_and(Map::is_empty)
}

const MAX_EXTERNAL_MCP_ARGS_BYTES: usize = 16 * 1024;
const MAX_EXTERNAL_MCP_CALLS: usize = 32;

fn external_mcp_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
    })
}

/// Only approve tools whose complete material input can be shown in the card.
fn reviewable_external_mcp_input(server: &str, tool: &str, value: &Value) -> Option<Value> {
    if (server, tool) == ("chrome-devtools", "take_snapshot") {
        // A page ID is an explicit target. Do not accept a selected-tab fallback,
        // a file export or extra parameters, even for a full-access thread.
        let args = value.as_object()?;
        let id = args.get("pageId")?.as_u64()?;
        if !(1..=9_007_199_254_740_991).contains(&id)
            || args.keys().any(|key| !matches!(key.as_str(), "pageId" | "verbose"))
            || args.get("verbose").is_some_and(|v| !v.is_boolean())
        {
            return None;
        }
        return Some(value.clone());
    }
    if (server, tool) != ("chrome-devtools", "new_page") {
        return None;
    }
    let args = value.as_object()?;
    let url = args.get("url")?.as_str()?;
    if args
        .keys()
        .any(|key| !matches!(key.as_str(), "url" | "isolatedContext"))
        || !reviewable_page_url(url)
        || args.get("isolatedContext").is_some_and(|context| {
            !context.as_str().is_some_and(|label| {
                !label.is_empty()
                    && label.len() <= 64
                    && label.bytes().all(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b' ')
                    })
            })
        })
    {
        return None;
    }
    Some(value.clone())
}

fn reviewable_page_url(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    if url.len() > 2048 || !matches!(scheme, "http" | "https") {
        return false;
    }
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    let (host, port) = authority
        .split_once(':')
        .map_or((authority, None), |(host, port)| (host, Some(port)));
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && port.is_none_or(|port| {
            port.bytes().all(|b| b.is_ascii_digit())
                && port.parse::<u16>().is_ok_and(|port| port > 0)
        })
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'.' | b'~'))
}

struct ExternalMcpCall {
    server: String,
    tool: String,
    arguments: Value,
    live: watch::Sender<()>,
    claimed: bool,
}

struct ExternalMcpApproval {
    item: String,
    thread: String,
    turn: String,
    input: Value,
    input_digest: String,
    live: watch::Receiver<()>,
}

enum ExternalMcpClaim {
    Review(ExternalMcpApproval),
    DenyUnboundSnapshot,
}

fn claim_external_mcp_call(
    calls: &mut HashMap<String, ExternalMcpCall>,
    params: &Value,
    request_id: &Value,
    thread: &str,
    turn: &str,
) -> Option<ExternalMcpClaim> {
    let server = external_mcp_id(&params["serverName"])?;
    let metadata = params.get("_meta")?.as_object()?;
    let tool = external_mcp_id(metadata.get("tool_name")?)?;
    let arguments = metadata.get("tool_params")?;
    if server == crate::task_mcp::TASK_MCP_NAME
        || params["mode"] != "form"
        || params["threadId"] != thread
        || params["turnId"] != turn
        || params["requestedSchema"] != json!({ "type": "object", "properties": {} })
        || metadata.get("codex_approval_kind").and_then(Value::as_str) != Some("mcp_tool_call")
        || (request_id.as_u64().is_none() && external_mcp_id(request_id).is_none())
        || params.get("environmentId") != Some(&Value::Null)
        || !arguments.is_object()
    {
        return None;
    }
    let mut matching = calls.iter_mut().filter(|(item_id, call)| {
        call.server == server
            && call.tool == tool
            && &call.arguments == arguments
            && ["itemId", "callId"].iter().all(|field| {
                params
                    .get(field)
                    .is_none_or(|id| id.as_str() == Some(item_id.as_str()))
            })
    });
    let (item, call) = matching.next()?;
    if call.claimed || matching.next().is_some() {
        return None;
    }
    let bytes = serde_json::to_vec(arguments).ok()?;
    if bytes.len() > MAX_EXTERNAL_MCP_ARGS_BYTES {
        return None;
    }
    let reviewed = reviewable_external_mcp_input(server, tool, arguments);
    if server == "chrome-devtools" && tool == "take_snapshot" && reviewed.is_none() {
        call.claimed = true;
        return Some(ExternalMcpClaim::DenyUnboundSnapshot);
    }
    let input = reviewed?;
    call.claimed = true;
    Some(ExternalMcpClaim::Review(ExternalMcpApproval {
        item: item.clone(),
        thread: thread.to_owned(),
        turn: turn.to_owned(),
        input,
        input_digest: b64u(&hmac_sha256(&random_bytes::<32>(), &bytes)),
        live: call.live.subscribe(),
    }))
}

async fn reply_mcp_elicitation(stdin: &CodexStdin, request_id: &Value, action: &str) {
    write_codex_reply(
        stdin,
        &json!({
            "id": request_id,
            "result": { "action": action, "content": null, "_meta": null },
        }),
    )
    .await;
}

struct TaskMcpRegistration {
    endpoint: TaskMcpEndpointConfig,
    thread_id: String,
}

impl TaskMcpRegistration {
    async fn attests_tool(&self, rpc: &CodexRpc, tool_name: &str) -> bool {
        let Some(origin) = self.endpoint.url.strip_suffix("/mcp") else {
            return false;
        };
        let Ok(status) = rpc
            .request_with_timeout(
                "mcpServerStatus/list",
                json!({
                    "threadId": self.thread_id,
                    "serverName": crate::task_mcp::TASK_MCP_NAME,
                    "detail": "toolsAndAuthOnly",
                }),
                Duration::from_secs(3),
            )
            .await
        else {
            return false;
        };
        let Some([entry]) = status
            .get("data")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
        else {
            return false;
        };
        status.get("nextCursor") == Some(&Value::Null)
            && entry["name"].as_str() == Some(crate::task_mcp::TASK_MCP_NAME)
            && entry.get("environmentId") == Some(&Value::Null)
            && entry.get("pluginId") == Some(&Value::Null)
            && entry["runtimeStatus"].as_str() == Some("connected")
            && entry["authStatus"].as_str() == Some("bearerToken")
            && entry["httpOrigin"].as_str() == Some(origin)
            && entry
                .get("httpUrl")
                .is_none_or(|url| url.as_str() == Some(&self.endpoint.url))
            && entry
                .pointer("/toolListMeta/bosunEndpoint")
                .and_then(Value::as_str)
                == Some(self.endpoint.catalog_id.as_str())
            && entry.get("toolsError") == Some(&Value::Null)
            && entry["tools"][tool_name]["name"].as_str() == Some(tool_name)
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_codex_server_request(
    req_id: Value,
    method: String,
    params: Value,
    thread_id: String,
    cwd: PathBuf,
    fallback_mode: PermissionMode,
    runtime_gen: String,
    rpc: Arc<CodexRpc>,
    active_turn_tx: Arc<Mutex<Option<mpsc::UnboundedSender<TurnEvent>>>>,
    hooks: Arc<StdMutex<CodexHooks>>,
    patches: Arc<approvals::Patches>,
    req_turn_gen: u64,
    turn_gen: Arc<AtomicU64>,
    task_mcp_registration: Arc<StdMutex<Option<Arc<TaskMcpRegistration>>>>,
    matches_live_task_call: bool,
    external_mcp: Option<ExternalMcpClaim>,
    child: bool,
    withdrawn: oneshot::Receiver<()>,
) {
    let stdin = Arc::clone(&rpc.stdin);
    let (interaction_ctx, mode_override) = {
        let g = hooks.lock().unwrap_or_else(|e| e.into_inner());
        (g.interaction_ctx.clone(), g.mode_override)
    };
    let live_mode = mode_override
        .or_else(|| {
            interaction_ctx
                .as_ref()
                .and_then(|c| c.permissions.thread_mode(&thread_id))
        })
        .or_else(|| interaction_ctx.as_ref().map(|c| c.mode))
        .unwrap_or(fallback_mode);
    let events_tx = active_turn_tx.lock().await.clone();
    let mut withdrawn = Some(withdrawn);
    let mut approvals = || approvals::ApprovalRequests {
        rpc: Arc::clone(&rpc),
        req_id: req_id.clone(),
        thread_id: thread_id.clone(),
        cwd: cwd.clone(),
        runtime_gen: runtime_gen.clone(),
        mode: live_mode,
        interaction: interaction_ctx.clone(),
        events: events_tx.clone(),
        req_turn_gen,
        turn_gen: Arc::clone(&turn_gen),
        child,
        withdrawn: withdrawn.take().expect("one request"),
    };

    match method.as_str() {
        "item/commandExecution/requestApproval" => approvals().command(params).await,
        "item/fileChange/requestApproval" => approvals().file_change(params, &patches).await,
        "item/permissions/requestApproval" => approvals().permissions(params).await,
        "item/tool/call" => {
            // Bosun registers no client tools. Tell the model, and let the turn go on.
            if let Some(tx) = events_tx.as_ref() {
                let call_id = params["callId"].as_str().or_else(|| params["itemId"].as_str())
                    .map_or_else(|| new_interaction_id("call"), str::to_owned);
                let name = params["tool"].as_str().unwrap_or("tool").to_owned();
                let _ = tx.send(TurnEvent::ToolCallStarted {
                    call_id: call_id.clone(),
                    name: name.clone(),
                    kind: params["namespace"].as_str().unwrap_or("codex").to_owned(),
                    input: sanitize_bosun_mcp_tool_input(&params["arguments"]),
                });
                let _ = tx.send(TurnEvent::ToolCallCompleted {
                    call_id,
                    name,
                    output: json!("Codex requested an unregistered client tool"),
                    is_error: true,
                    diff: None,
                });
            }
            write_codex_reply(&stdin, &json!({
                "id": req_id,
                "result": { "success": false, "contentItems": [] },
            })).await;
        }
        "item/tool/requestUserInput" => {
            if is_native_secret_prompt(&params) {
                notify_unsupported_input(events_tx.as_ref(), true);
                write_codex_reply(
                    &stdin,
                    &json!({
                        "id": req_id,
                        "error": { "code": -32602, "message": "Secret prompts are not supported" }
                    }),
                )
                .await;
                return;
            }
            let Some(questions) = params.get("questions").and_then(parse_codex_questions) else {
                write_codex_reply(
                    &stdin,
                    &json!({
                        "id": req_id,
                        "error": { "code": -32602, "message": "Invalid user input question payload" }
                    }),
                )
                .await;
                return;
            };
            let Some(ctx) = interaction_ctx else {
                write_codex_reply(&stdin, &json!({ "id": req_id, "result": { "answers": {} } })).await;
                return;
            };
            let q_req_id = new_interaction_id("qst");
            let item_id = new_interaction_id("itm");
            let questions_val = serde_json::to_value(&questions).unwrap_or_else(|_| json!([]));
            let bind = compute_question_bind(&q_req_id, &questions_val, &runtime_gen)
                .unwrap_or_else(|_| sha256_b64u(&q_req_id));

            if turn_gen.load(Ordering::SeqCst) != req_turn_gen {
                write_codex_reply(&stdin, &json!({ "id": req_id, "result": { "answers": {} } }))
                    .await;
                return;
            }

            let asked_in = thread_id.clone();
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

            let withdrawn = withdrawn.take().expect("one request");
            let answer = tokio::select! {
                answer = rx => answer.ok(),
                Ok(()) = withdrawn => {
                    ctx.broker.cancel_question(&asked_in, &q_req_id);
                    None
                }
            };
            let reply = match answer {
                Some(res) if !res.decline && !res.cancelled => {
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::QuestionResolved {
                            item_id,
                            request_id: q_req_id,
                            declined: false,
                            resolution: Some(res.clone()),
                        });
                    }
                    let result = build_codex_question_answers(&questions, &res.answer);
                    json!({ "id": req_id, "result": result })
                }
                answer => {
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::QuestionResolved {
                            item_id,
                            request_id: q_req_id,
                            declined: true,
                            resolution: answer,
                        });
                    }
                    json!({ "id": req_id, "result": { "answers": {} } })
                }
            };
            write_codex_reply(&stdin, &reply).await;
        }
        "mcpServer/elicitation/request" => {
            let external_mcp = match external_mcp {
                Some(ExternalMcpClaim::Review(request)) => Some(request),
                Some(ExternalMcpClaim::DenyUnboundSnapshot) => {
                    if turn_gen.load(Ordering::SeqCst) == req_turn_gen {
                        if let Some(tx) = events_tx.as_ref() {
                            let _ = tx.send(TurnEvent::Notice {
                                level: "warning".to_owned(),
                                code: "browser_snapshot_target_unverified".to_owned(),
                                text: "Bosun 已阻止读取浏览器快照。无法确认当前选中的页面，未向你发起审批。".to_owned(),
                            });
                        }
                    }
                    reply_mcp_elicitation(&stdin, &req_id, "cancel").await;
                    return;
                }
                None => None,
            };
            let mode_str = params.get("mode").and_then(Value::as_str);
            let server_name = params.get("serverName").and_then(Value::as_str);
            let meta = params.get("_meta").and_then(Value::as_object);
            let approval_kind = meta
                .and_then(|m| m.get("codex_approval_kind"))
                .and_then(Value::as_str);
            let tool_name = meta
                .and_then(|m| m.get("tool_name"))
                .and_then(Value::as_str);

            let is_valid_bosun_elicitation = mode_str == Some("form")
                && server_name == Some(crate::task_mcp::TASK_MCP_NAME)
                && approval_kind == Some("mcp_tool_call")
                && tool_name.is_some_and(crate::task_mcp::is_bosun_task_tool);

            if !is_valid_bosun_elicitation && external_mcp.is_none() {
                notify_unsupported_input(events_tx.as_ref(), is_native_secret_prompt(&params));
                reply_mcp_elicitation(&stdin, &req_id, "cancel").await;
                return;
            }

            let (Some(ctx), Some(server_name), Some(tool_name)) =
                (interaction_ctx, server_name, tool_name)
            else {
                reply_mcp_elicitation(&stdin, &req_id, "cancel").await;
                return;
            };
            let external_allowed = || {
                ctx.permissions.effective_thread_mode(&thread_id, live_mode)
                    != PermissionMode::ReadOnly
            };
            if external_mcp.as_ref().is_some_and(|request| {
                events_tx.is_none() || !external_allowed() || request.live.has_changed().is_err()
            }) {
                reply_mcp_elicitation(&stdin, &req_id, "cancel").await;
                return;
            }

            // Only the injected registration can attest this native call. The daemon
            // independently enforces spawn authorization, profiles and peer intake.
            // Under `AutoEdit` / `Auto` / `FullAccess` (or for read-only inspection tools),
            // attested internal `bosun` MCP calls avoid stacking a redundant Codex elicitation
            // card while `task_mcp.rs` enforces Bosun's authoritative signed authorization gate.
            let registration = task_mcp_registration
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let allows_auto_bosun_elicitation = || {
                let effective = ctx
                    .permissions
                    .effective_thread_mode(&thread_id, PermissionMode::ApprovalRequired);
                matches!(
                    effective,
                    PermissionMode::AutoEdit | PermissionMode::Auto | PermissionMode::FullAccess
                ) || crate::task_mcp::is_bosun_readonly_tool(tool_name)
            };
            if external_mcp.is_none()
                && is_valid_bosun_elicitation
                && ctx
                    .permissions
                    .effective_thread_mode(&thread_id, live_mode)
                    == PermissionMode::ReadOnly
                && !crate::task_mcp::is_bosun_readonly_tool(tool_name)
            {
                reply_mcp_elicitation(&stdin, &req_id, "decline").await;
                return;
            }
            if let Some(registration) = registration {
                let is_current = || {
                    let hooks = hooks.lock().unwrap_or_else(|e| e.into_inner());
                    hooks.extras.task_mcp.as_ref() == Some(&registration.endpoint)
                };
                if external_mcp.is_none()
                    && is_valid_bosun_elicitation
                    && matches_live_task_call
                    && events_tx.is_some()
                    && turn_gen.load(Ordering::SeqCst) == req_turn_gen
                    && params["threadId"].as_str() == Some(registration.thread_id.as_str())
                    && allows_auto_bosun_elicitation()
                    && is_current()
                    && registration.attests_tool(&rpc, tool_name).await
                    && allows_auto_bosun_elicitation()
                    && is_current()
                    && turn_gen.load(Ordering::SeqCst) == req_turn_gen
                {
                    reply_mcp_elicitation(&stdin, &req_id, "accept").await;
                    return;
                }
            }

            let apr_id = new_interaction_id("apr");
            let item_id = new_interaction_id("itm");
            let qualified_tool = external_mcp.as_ref().map_or_else(
                || tool_name.to_owned(),
                // This explicit consent does not enter the managed mcp__ policy shortcut.
                |_| format!("mcp:{server_name}.{tool_name}"),
            );
            let mut action = json!({
                "server": server_name,
                "name": tool_name,
                "input": external_mcp.as_ref().map_or_else(
                    || meta.and_then(|m| m.get("tool_params")).map(sanitize_bosun_mcp_tool_input)
                        .unwrap_or_else(|| json!({})),
                    |external| external.input.clone(),
                ),
            });
            let choices = vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline];
            let scopes = vec![ApprovalScope::Once];
            let native = if let Some(external) = external_mcp.as_ref() {
                action["inputDigest"] = json!(external.input_digest);
                action["declineFeedback"] = json!(NATIVE_DECLINE_FEEDBACK);
                json!({
                    "provider": "codex",
                    "thread": external.thread,
                    "turn": external.turn,
                    "item": external.item,
                    "requestId": req_id,
                })
            } else {
                json!({
                    "provider": "codex",
                    "thread": thread_id,
                    "item": params.get("itemId").or_else(|| params.get("callId"))
                        .cloned().unwrap_or_else(|| json!(format!("mcp_{apr_id}"))),
                    "requestId": req_id,
                })
            };
            let details = PendingApprovalDetails {
                item_id: item_id.clone(),
                run_id: None,
                approval_type: ApprovalType::Tool,
                action_kind: Some(ActionKind::Mcp),
                tool: Some(qualified_tool.clone()),
                action: action.clone(),
                choices: choices.clone(),
                scopes: scopes.clone(),
                native: native.clone(),
                runtime_gen: runtime_gen.clone(),
                project: ctx.project_id.clone(),
                workspace: Some(cwd.to_string_lossy().into_owned()),
                runtime: Some("codex".to_owned()),
                reason: is_valid_bosun_elicitation
                    .then(|| params["message"].as_str().map(str::to_owned))
                    .flatten(),
                title: None,
                cwd: Some(cwd.to_string_lossy().into_owned()),
                path: None,
                command: None,
                changes: None,
                plan_hash: None,
                plan_modes: Vec::new(),
                exact_action_key: None,
                profile: None,
            };
            let bind = match compute_bind_digest(&details.bind_input(&apr_id)) {
                Ok(bind) => bind,
                Err(_) if is_valid_bosun_elicitation => sha256_b64u(&apr_id),
                Err(_) => {
                    reply_mcp_elicitation(&stdin, &req_id, "cancel").await;
                    return;
                }
            };

            if turn_gen.load(Ordering::SeqCst) != req_turn_gen {
                reply_mcp_elicitation(&stdin, &req_id, "cancel").await;
                return;
            }

            let rx = if external_mcp.is_some() {
                ctx.broker
                    .register_manual_approval(&thread_id, &apr_id, &bind, details)
            } else {
                ctx.broker
                    .register_approval(&thread_id, &apr_id, &bind, details)
            };
            if let Some(ref tx) = events_tx {
                let _ = tx.send(TurnEvent::ApprovalRequested {
                    item_id: item_id.clone(),
                    request_id: apr_id.clone(),
                    bind,
                    approval_type: "tool".to_owned(),
                    tool: qualified_tool,
                    summary: format!("{server_name}.{tool_name}"),
                    detail: json!({
                        "action": action,
                        "native": native,
                        "choices": choices.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
                        "scopes": scopes.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
                    }),
                });
            }

            let supports_feedback = external_mcp.is_some();
            let resolution = if let Some(mut external) = external_mcp {
                let resolution = tokio::select! {
                    biased;
                    _ = external.live.changed() => {
                        ctx.broker.cancel_approval(&thread_id, &apr_id, "mcp_call_ended");
                        None
                    }
                    Ok(()) = withdrawn.take().expect("one request") => {
                        ctx.broker.cancel_approval(&thread_id, &apr_id, "resolved_elsewhere");
                        None
                    }
                    result = rx => result.ok(),
                };
                resolution.filter(|_| {
                    external.live.has_changed().is_ok()
                        && external_allowed()
                        && turn_gen.load(Ordering::SeqCst) == req_turn_gen
                })
            } else {
                tokio::select! {
                    Ok(()) = withdrawn.take().expect("one request") => {
                        ctx.broker.cancel_approval(&thread_id, &apr_id, "resolved_elsewhere");
                        None
                    }
                    result = rx => result.ok(),
                }
            };
            let (elicit_action, event_decision) = match resolution.as_ref() {
                Some(res) if !res.cancelled && res.decision.is_approved() => {
                    ("accept", res.decision.as_str().to_owned())
                }
                Some(res) if !res.cancelled && res.decision == ApprovalChoice::Decline => {
                    ("decline", "decline".to_owned())
                }
                _ => ("cancel", "cancel".to_owned()),
            };

            if let Some(ref tx) = events_tx {
                let _ = tx.send(codex_approval_outcome(
                    item_id, apr_id, event_decision, resolution.filter(|_| supports_feedback),
                ));
            }
            reply_mcp_elicitation(&stdin, &req_id, elicit_action).await;
        }
        _ => {
            // Reject unhandled server->client requests cleanly.
            let refusal = json!({
                "id": req_id,
                "error": { "code": -32601, "message": "Unsupported Bosun client request" }
            });
            write_codex_reply(&stdin, &refusal).await;
        }
    }
}

struct CodexRpc {
    stdin: CodexStdin,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, AdapterError>>>>,
    next_id: AtomicU64,
    alive: AtomicBool,
    /// The commands a person approved, by item. Codex asks a second time when its sandbox got in the way.
    approved: StdMutex<HashMap<String, Value>>,
    /// Codex's own reviewer decides in this turn. What still arrives is meant for a person.
    reviewed: AtomicBool,
}

impl CodexRpc {
    async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AdapterError> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(AdapterError::Unavailable(
                RuntimeId::Codex,
                "codex app-server is not running".into(),
            ));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let frame = json!({ "id": id, "method": method, "params": params });
        // The deadline covers the write too: an app-server that stops reading blocks it.
        let result = tokio::time::timeout(timeout, async {
            write_codex_frame(&self.stdin, &frame)
                .await
                .map_err(|e| AdapterError::Io(RuntimeId::Codex, e))?;
            rx.await.map_err(|_| {
                AdapterError::Protocol(
                    RuntimeId::Codex,
                    format!("codex RPC {method} channel dropped"),
                )
            })?
        })
        .await
        .unwrap_or_else(|_| {
            Err(AdapterError::Timeout(RuntimeId::Codex, format!("codex RPC {method} timed out")))
        });
        if result.is_err() {
            self.pending.lock().await.remove(&id);
        }
        result
    }
}

/// Tells the messages of the running turn from late ones of an earlier turn.
#[derive(Default)]
struct TurnRouting {
    turn: Option<String>,
    dispatch: u64,
    ended: Option<String>,
}

impl TurnRouting {
    /// The response to `turn/start` and `turn/started` both name the turn, in either order.
    fn started(&mut self, turn: Option<&str>, dispatch: u64) {
        if self.dispatch != dispatch {
            self.ended = None;
        }
        if turn.is_none() || self.ended.as_deref() != turn {
            self.turn = turn.map(str::to_owned);
            self.dispatch = dispatch;
        }
    }

    fn accepts(&mut self, method: &str, params: &Value, dispatch: u64) -> bool {
        let turn = params["turnId"].as_str().or_else(|| params["turn"]["id"].as_str());
        if method == "turn/started" {
            self.started(turn, dispatch);
            return true;
        }
        let Some(turn) = turn else { return true };
        if self.ended.as_deref() == Some(turn)
            || self.turn.as_deref().is_some_and(|active| active != turn || self.dispatch != dispatch)
        {
            return false;
        }
        if method == "turn/completed" {
            self.ended = self.turn.take().or_else(|| Some(turn.to_owned()));
        }
        true
    }
}

/// Items are numbered per native thread.
fn patch_key(params: &Value, item: &str) -> String {
    format!("{}/{item}", params["threadId"].as_str().unwrap_or(""))
}

/// Keeps the patch of each running file change for its `item/fileChange/requestApproval`.
fn track_patch(patches: &approvals::Patches, method: &str, params: &Value) {
    let (item, changes) = match method {
        "item/started" if params["item"]["type"] == "fileChange" => (&params["item"]["id"], params["item"].get("changes")),
        "item/fileChange/patchUpdated" => (&params["itemId"], params.get("changes")),
        "item/completed" if params["item"]["type"] == "fileChange" => (&params["item"]["id"], None),
        _ => return,
    };
    let Some(item) = item.as_str() else {
        return;
    };
    patches.set(&patch_key(params, item), changes.cloned());
}

struct CodexProcess {
    /// Removed once the app-server is gone.
    #[cfg(unix)]
    bun_path: Option<bun_path::BunPath>,
    group: AgentGroupGuard,
    child: Child,
    rpc: Arc<CodexRpc>,
    active_turn_tx: Arc<Mutex<Option<mpsc::UnboundedSender<TurnEvent>>>>,
    turn_gen: Arc<AtomicU64>,
    /// Counts `turn/start` requests, so a late message of an earlier turn can't reach a new one.
    dispatches: Arc<AtomicU64>,
    /// The model picked for the next turn, for its usage record.
    turn_model: Arc<StdMutex<Option<String>>>,
    /// The thread is being created here, so it has used nothing yet.
    new_thread: Arc<AtomicBool>,
    /// The native error behind the last failed turn, for `send_turn` to classify.
    turn_error: Arc<StdMutex<Option<Value>>>,
    interrupt_requested: Arc<AtomicBool>,
    interrupted: Arc<Notify>,
    task_mcp_registration: Arc<StdMutex<Option<Arc<TaskMcpRegistration>>>>,
    native_thread_id: Arc<StdMutex<Option<String>>>,
    reader_task: tokio::task::JoinHandle<()>,
}

impl CodexProcess {
    async fn spawn(
        binary: &Path,
        cwd: &Path,
        thread_id: String,
        fallback_mode: PermissionMode,
        hooks: Arc<StdMutex<CodexHooks>>,
        group: &AgentGroup,
        gateway: Option<&SavedKey>,
    ) -> Result<Self, AdapterError> {
        let extra_env = {
            let g = hooks.lock().unwrap_or_else(|e| e.into_inner());
            g.extras.extra_env.clone()
        };
        let env = codex_launch_env_with_extra(&extra_env);
        let mut args = build_codex_app_server_args();
        args.extend(gateway.map(|saved| saved.codex_args()).unwrap_or_default());
        let path = env.get("PATH").map_or("", String::as_str);
        #[cfg(unix)]
        let bun_path = bun_path::BunPath::new(cwd, path, &user_home());
        #[cfg(unix)]
        let with_bun = bun_path.as_ref().map(bun_path::BunPath::search_path);
        #[cfg(unix)]
        let path = with_bun.as_deref().unwrap_or(path);
        args.extend(codex_shell_path_args(path));
        let mut cmd = Command::new(binary);
        cmd.args(&args)
            .current_dir(cwd)
            .env_clear()
            .envs(&env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        AgentGroup::prepare(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| AdapterError::Io(RuntimeId::Codex, e))?;
        let group = group.track(&child, &env);
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AdapterError::Unavailable(RuntimeId::Codex, "missing stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AdapterError::Unavailable(RuntimeId::Codex, "missing stdout".into()))?;

        let rpc = Arc::new(CodexRpc {
            stdin: Arc::new(Mutex::new(Some(stdin))),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            alive: AtomicBool::new(true),
            approved: StdMutex::default(),
            reviewed: AtomicBool::new(false),
        });
        let active_turn_tx: Arc<Mutex<Option<mpsc::UnboundedSender<TurnEvent>>>> =
            Arc::new(Mutex::new(None));
        let turn_gen = Arc::new(AtomicU64::new(0));
        let interrupt_requested = Arc::new(AtomicBool::new(false));
        let reader_interrupt = Arc::clone(&interrupt_requested);
        let dispatches = Arc::new(AtomicU64::new(0));
        let reader_dispatches = Arc::clone(&dispatches);
        let turn_model = Arc::new(StdMutex::new(None::<String>));
        let reader_turn_model = Arc::clone(&turn_model);
        let new_thread = Arc::new(AtomicBool::new(false));
        let reader_new_thread = Arc::clone(&new_thread);
        let turn_error = Arc::new(StdMutex::new(None::<Value>));
        let reader_turn_error = Arc::clone(&turn_error);
        let patches = Arc::new(approvals::Patches::default());
        let runtime_gen = new_interaction_id("gen");
        let task_mcp_registration = Arc::new(StdMutex::new(None));
        let reader_task_mcp_registration = Arc::clone(&task_mcp_registration);
        let native_thread_id = Arc::new(StdMutex::new(None::<String>));
        let reader_native_thread_id = Arc::clone(&native_thread_id);

        let reader_rpc = Arc::clone(&rpc);
        let reader_turn = Arc::clone(&active_turn_tx);
        let reader_turn_gen = Arc::clone(&turn_gen);
        let reader_hooks = Arc::clone(&hooks);
        let reader_patches = Arc::clone(&patches);
        let reader_cwd = cwd.to_path_buf();

        let reader_task = tokio::spawn(async move {
            let mut stdout = BufReader::new(stdout);
            let mut line = Vec::new();
            let mut routing = TurnRouting::default();
            let mut warnings: HashSet<String> = HashSet::new();
            let mut subagents = child_transcript::Children::default();
            let mut usage = turn_items::UsageMeter::default();
            // `thread/compacted` can stand in for a compaction item, or repeat it.
            let (mut compacted, mut compaction_noted) = (false, false);
            let mut open_requests: HashMap<String, oneshot::Sender<()>> = HashMap::new();
            let mut saw_v2_event = false;
            let mut reasoning_started_at_ms: HashMap<String, i64> = HashMap::new();
            let mut ended_reasoning: HashSet<String> = HashSet::new();
            let mut started_tool_items: HashSet<String> = HashSet::new();
            let mut written = Written::default();
            let mut native_turn_id: Option<String> = None;
            let mut task_calls: HashMap<String, Value> = HashMap::new();
            let mut external_calls = HashMap::new();
            let mut external_turn_thread = None::<String>;
            let mut early: Vec<TurnEvent> = Vec::new();
            while let Ok(true) = read_json_line(&mut stdout, &mut line).await {
                if line.trim_ascii().is_empty() {
                    continue;
                }
                let Ok(frame) = serde_json::from_slice::<Value>(&line) else {
                    debug!("ignoring non-JSON line from codex app-server");
                    continue;
                };

                if frame.get("method").is_none() {
                    if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                        // Only `thread/start` and `thread/resume` name a thread and its model.
                        if let (Some(_), Some(model)) =
                            (frame["result"]["thread"]["id"].as_str(), frame["result"]["model"].as_str())
                        {
                            usage.model = Some(model.to_owned());
                        }
                        if frame["result"]["thread"]["id"].is_string()
                            && reader_new_thread.swap(false, Ordering::SeqCst)
                        {
                            usage.start_at_zero();
                        }
                        if let Some(turn) = frame["result"]["turn"]["id"].as_str() {
                            routing.started(Some(turn), reader_dispatches.load(Ordering::SeqCst));
                        }
                        if let Some(tx) = reader_rpc.pending.lock().await.remove(&id) {
                            if let Some(err) = frame.get("error") {
                                let _ = tx.send(Err(AdapterError::Rpc {
                                    runtime: RuntimeId::Codex,
                                    code: err["code"].as_i64(),
                                    message: err["message"]
                                        .as_str()
                                        .unwrap_or("Codex RPC error")
                                        .to_owned(),
                                    data: err["data"].clone(),
                                }));
                            } else {
                                let _ = tx
                                    .send(Ok(frame.get("result").cloned().unwrap_or(Value::Null)));
                            }
                        }
                    }
                    continue;
                }

                let method = frame["method"].as_str().unwrap_or_default().to_owned();
                let params = frame.get("params").cloned().unwrap_or(Value::Null);

                let own_thread =
                    reader_native_thread_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                let foreign = params["threadId"].as_str().zip(own_thread.as_deref())
                    .is_some_and(|(thread, own)| thread != own);
                if let Some(own) = &own_thread {
                    subagents.bind(own, reader_hooks.lock().unwrap_or_else(|e| e.into_inner()).children.clone());
                }
                if frame.get("id").is_none() {
                    // Also the patches of subagents: their approvals name only the item.
                    track_patch(&reader_patches, &method, &params);
                    // A subagent runs in a thread of its own on the same connection. Its turns and
                    // messages must not end or enter this thread's turn.
                    if method == "thread/tokenUsage/updated"
                        && own_thread.as_deref().is_none_or(|own| params["threadId"] == own)
                    {
                        written.response_ended();
                        // Also the total that a resumed thread repeats before its first turn.
                        if !usage.observe(&params["tokenUsage"]) {
                            continue;
                        }
                    }
                    if foreign {
                        if let Some(event) = subagents.foreign(&method, &params) {
                            match reader_turn.lock().await.as_ref() {
                                Some(tx) => drop(tx.send(event)),
                                None => subagents.write_card(event),
                            }
                        }
                        continue;
                    }
                    if !routing.accepts(&method, &params, reader_dispatches.load(Ordering::SeqCst)) {
                        continue;
                    }
                    // The app-server can repeat one warning under two methods.
                    if matches!(method.as_str(), "configWarning" | "warning")
                        && !warnings.insert(params["message"].as_str().or(params["summary"].as_str()).unwrap_or("").to_owned())
                    {
                        continue;
                    }
                }

                if method == "serverRequest/resolved" {
                    // Answered by Bosun already, or ended by Codex itself.
                    if let Some(withdraw) = open_requests.remove(&params["requestId"].to_string()) {
                        let _ = withdraw.send(());
                    }
                    continue;
                }

                if method == "turn/started" || method.starts_with("item/") {
                    saw_v2_event = true;
                }

                match method.as_str() {
                    "turn/started" => {
                        usage.begin();
                        if let Some(model) = reader_turn_model.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                            usage.model = Some(model);
                        }
                        (compacted, compaction_noted) = (false, false);
                        reasoning_started_at_ms.clear();
                        ended_reasoning.clear();
                        started_tool_items.clear();
                        written = Written::default();
                        native_turn_id = params
                            .pointer("/turn/id")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        task_calls.clear();
                        external_calls.clear();
                        let expected = reader_native_thread_id
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        external_turn_thread = params["threadId"]
                            .as_str()
                            .filter(|id| Some(*id) == expected.as_deref())
                            .map(str::to_owned);
                    }
                    "item/started" => {
                        let item = &params["item"];
                        if item["type"] == "mcpToolCall"
                            && item["server"] == crate::task_mcp::TASK_MCP_NAME
                            && item["tool"]
                                .as_str()
                                .is_some_and(crate::task_mcp::is_bosun_task_tool)
                            && item.get("environmentId") == Some(&Value::Null)
                            && item.get("pluginId") == Some(&Value::Null)
                            && native_turn_id
                                .as_deref()
                                .zip(params["turnId"].as_str())
                                .is_some_and(|(active, item_turn)| active == item_turn)
                        {
                            if let Some(id) = item["id"].as_str() {
                                task_calls.insert(id.to_owned(), params.clone());
                            }
                        }
                        // The confirmation has no plugin ID. Only correlate the
                        // explicitly supported local, non-plugin registration.
                        if item["type"] == "mcpToolCall"
                            && item["server"] == "chrome-devtools"
                            // The live item and the approval must have the same exact arguments.
                            && matches!(item["tool"].as_str(), Some("new_page" | "take_snapshot"))
                            && item.get("environmentId") == Some(&Value::Null)
                            && item.get("pluginId") == Some(&Value::Null)
                            && external_turn_thread
                                .as_deref()
                                .is_some_and(|thread| params["threadId"] == thread)
                            && native_turn_id
                                .as_deref()
                                .is_some_and(|turn| params["turnId"] == turn)
                        {
                            if let (Some(id), Some(server), Some(tool)) = (
                                external_mcp_id(&item["id"]),
                                external_mcp_id(&item["server"]),
                                external_mcp_id(&item["tool"]),
                            ) {
                                if external_calls.len() >= MAX_EXTERNAL_MCP_CALLS
                                    || external_calls.contains_key(id)
                                {
                                    external_calls.clear();
                                    external_turn_thread = None;
                                } else if item["arguments"].is_object()
                                    && serde_json::to_vec(&item["arguments"]).is_ok_and(|bytes| {
                                        bytes.len() <= MAX_EXTERNAL_MCP_ARGS_BYTES
                                    })
                                {
                                    external_calls.insert(
                                        id.to_owned(),
                                        ExternalMcpCall {
                                            server: server.to_owned(),
                                            tool: tool.to_owned(),
                                            arguments: item["arguments"].clone(),
                                            live: watch::channel(()).0,
                                            claimed: false,
                                        },
                                    );
                                }
                            }
                        }
                    }
                    "item/completed" => {
                        if let Some(id_str) = params.pointer("/item/id").and_then(Value::as_str) {
                            task_calls.remove(id_str);
                            if external_turn_thread
                                .as_deref()
                                .is_some_and(|thread| params["threadId"] == thread)
                                && native_turn_id
                                    .as_deref()
                                    .is_some_and(|turn| params["turnId"] == turn)
                            {
                                external_calls.remove(id_str);
                            }
                        }
                    }
                    _ => {}
                }

                // Server->client JSON-RPC request: spawn handler so reader loop never blocks!
                if let Some(req_id) = frame.get("id").cloned() {
                    let req_turn_gen = reader_turn_gen.load(Ordering::SeqCst);
                    let matches_live_task_call = method == "mcpServer/elicitation/request"
                        && params.get("environmentId") == Some(&Value::Null)
                        && params["requestedSchema"]
                            == json!({ "type": "object", "properties": {} })
                        && native_turn_id
                            .as_deref()
                            .zip(params["turnId"].as_str())
                            .is_some_and(|(active, requested)| active == requested)
                        && task_calls
                            .values()
                            .filter(|call| {
                                call["threadId"] == params["threadId"]
                                    && call["item"]["tool"] == params["_meta"]["tool_name"]
                                    && match params["_meta"]["tool_name"].as_str() {
                                        Some("list_targets") => {
                                            empty_task_discovery_input(&call["item"]["arguments"])
                                                && empty_task_discovery_input(
                                                    &params["_meta"]["tool_params"],
                                                )
                                        }
                                        _ => {
                                            call["item"]["arguments"]
                                                == params["_meta"]["tool_params"]
                                        }
                                    }
                            })
                            .count()
                            == 1;
                    let external_mcp = if method == "mcpServer/elicitation/request" {
                        external_turn_thread
                            .as_deref()
                            .zip(native_turn_id.as_deref())
                            .and_then(|(thread, turn)| {
                                claim_external_mcp_call(
                                    &mut external_calls,
                                    &params,
                                    &req_id,
                                    thread,
                                    turn,
                                )
                            })
                    } else {
                        None
                    };
                    open_requests.retain(|_, tx: &mut oneshot::Sender<()>| !tx.is_closed());
                    let (withdraw, withdrawn) = oneshot::channel();
                    open_requests.insert(req_id.to_string(), withdraw);
                    tokio::spawn(handle_codex_server_request(
                        req_id,
                        method,
                        params,
                        thread_id.clone(),
                        reader_cwd.clone(),
                        fallback_mode,
                        runtime_gen.clone(),
                        Arc::clone(&reader_rpc),
                        Arc::clone(&reader_turn),
                        Arc::clone(&reader_hooks),
                        Arc::clone(&reader_patches),
                        req_turn_gen,
                        Arc::clone(&reader_turn_gen),
                        Arc::clone(&reader_task_mcp_registration),
                        matches_live_task_call,
                        external_mcp,
                        foreign,
                        withdrawn,
                    ));
                    continue;
                }

                // Codex app-server v2 emits legacy `codex/event/*` mirrors alongside v2 `item/*`
                // notifications; skip mirrors once v2 notifications are active to prevent duplicates.
                if saw_v2_event && method.starts_with("codex/event/") {
                    continue;
                }

                // A detached summary from an earlier turn must not enter the current transcript.
                let reasoning_notification = method.starts_with("item/reasoning/")
                    || (matches!(method.as_str(), "item/started" | "item/completed")
                        && params.pointer("/item/type").and_then(Value::as_str) == Some("reasoning"));
                if reasoning_notification
                    && params["turnId"]
                        .as_str()
                        .is_some_and(|turn| native_turn_id.as_deref() != Some(turn))
                {
                    continue;
                }
                // A late delta must not open the finished item again.
                if method.starts_with("item/reasoning/")
                    && params["itemId"].as_str().is_some_and(|id| ended_reasoning.contains(id))
                {
                    continue;
                }
                let mut events = parse_codex_notifications(&method, &params);
                let own = own_thread.as_deref().unwrap_or_default();
                match method.as_str() {
                    "item/started" | "item/completed" => {
                        let completed = method == "item/completed";
                        if let Some(cards) = subagents.item(&params, completed) {
                            events = cards;
                        }
                        if completed && params["item"]["type"] == "agentMessage" {
                            events.extend(turn_items::follow_up_questions(own, &params, &runtime_gen));
                        }
                        if let Some(call_id) = codex_item_id(&params, &params["item"])
                            .filter(|_| completed && params["item"]["status"] == "declined")
                        {
                            events.insert(0, TurnEvent::ToolCallDeclined { call_id });
                        }
                        compacted |= completed && params["item"]["type"] == "contextCompaction";
                    }
                    "item/fileChange/patchUpdated" => {
                        if let Some(call_id) = params["itemId"].as_str() {
                            let mut changes = codex_file_changes(&params);
                            // While Codex writes them, the paths are still as the model names them.
                            for change in changes.as_array_mut().into_iter().flatten() {
                                if let Some(path) = change["path"].as_str() {
                                    change["path"] = json!(reader_cwd.join(path).to_string_lossy());
                                }
                            }
                            events.extend(written.update(call_id, changes, started_tool_items.contains(call_id)));
                        }
                    }
                    "thread/compacted" => compaction_noted = true,
                    "mcpServer/startupStatus/updated" => {
                        let failed = match params["status"].as_str() {
                            Some("failed") => Some(true),
                            Some("ready") => Some(false),
                            _ => None,
                        };
                        if let (Some(server), Some(failed)) = (params["name"].as_str(), failed) {
                            events.extend(reader_hooks.lock().unwrap_or_else(|e| e.into_inner()).mcp.note(server, failed));
                        }
                    }
                    "model/rerouted" => {
                        if let Some(model) = params["toModel"].as_str() {
                            usage.model = Some(model.to_owned());
                        }
                    }
                    "turn/completed" => {
                        if compaction_noted && !compacted {
                            events.insert(0, TurnEvent::CompactionCompleted);
                        }
                        let turn = params["turn"]["id"].as_str().unwrap_or("turn");
                        if let Some(record) = usage.finish(turn, own) {
                            events.insert(0, record);
                        }
                        if matches!(params["turn"]["status"].as_str(), Some("interrupted" | "cancelled")) {
                            events.splice(0..0, subagents.interrupted());
                        }
                    }
                    _ => {}
                }

                // Track reasoning start timestamps and started tool calls so `item/completed`
                // can backfill `duration_ms` and synthesize missing `ToolCallStarted` when a
                // read-only sandboxed command fails immediately without an `item/started`.
                let next = match method.as_str() {
                    "item/started" => Some(&params["item"]["id"]),
                    "item/fileChange/patchUpdated" => Some(&params["itemId"]),
                    _ => None,
                };
                if let Some(next) = next {
                    for refused in written.refused(next.as_str()) {
                        if let TurnEvent::ToolCallCompleted { call_id, .. } = &refused {
                            started_tool_items.remove(call_id);
                        }
                        events.insert(0, refused);
                    }
                }
                for ev in &mut events {
                    if method == "item/started" {
                        written.finish(ev);
                    }
                    match ev {
                        TurnEvent::ReasoningStarted {
                            item_id,
                            started_at_ms: Some(s),
                        } => {
                            reasoning_started_at_ms.insert(item_id.clone(), *s);
                        }
                        TurnEvent::ReasoningCompleted {
                            item_id,
                            duration_ms,
                            ..
                        } => {
                            ended_reasoning.insert(item_id.clone());
                            if let Some(start) = reasoning_started_at_ms.remove(item_id) {
                                if duration_ms.is_none() {
                                    if let Some(end) = params
                                        .get("item")
                                        .and_then(|it| codex_ts_ms(it, "completedAtMs"))
                                    {
                                        if end >= start {
                                            *duration_ms = Some((end - start) as u64);
                                        }
                                    }
                                }
                            }
                        }
                        TurnEvent::ToolCallStarted { call_id, .. } => {
                            started_tool_items.insert(call_id.clone());
                        }
                        _ => {}
                    }
                }

                if method == "item/completed" {
                    let missing_start = events.iter().find_map(|ev| match ev {
                        TurnEvent::ToolCallCompleted { call_id, .. } => {
                            if started_tool_items.remove(call_id) {
                                None
                            } else {
                                Some(())
                            }
                        }
                        _ => None,
                    });
                    if missing_start.is_some() {
                        if let Some(item) = params.get("item") {
                            if let Some(synth_start) =
                                parse_codex_item_started_with_params(&params, item)
                            {
                                events.insert(0, synth_start);
                            }
                        }
                    }
                }

                if method == "turn/completed" {
                    reader_turn_gen.fetch_add(1, Ordering::SeqCst);
                    reasoning_started_at_ms.clear();
                    started_tool_items.clear();
                    written = Written::default();
                    native_turn_id = None;
                    task_calls.clear();
                    external_turn_thread = None;
                    external_calls.clear();
                }
                if method == "error" && params["willRetry"] != true {
                    *reader_turn_error.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some(params["error"].clone());
                } else if method == "error" {
                    let failure = failure::classify(&params["error"], None, None).failure;
                    if failure.class != FailureClass::UsageLimit {
                        events.push(TurnEvent::Retrying {
                            class: failure.class.as_str().to_owned(),
                            message: failure.message,
                        });
                    }
                } else if method == "turn/completed" {
                    let error = &params["turn"]["error"];
                    if !error.is_null() {
                        *reader_turn_error.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(error.clone());
                    }
                }
                if !events.is_empty() {
                    if let Some(tx) = reader_turn.lock().await.as_ref() {
                        for ev in early.drain(..).chain(events) {
                            let _ = tx.send(ev);
                        }
                    } else if method == "mcpServer/startupStatus/updated" {
                        // The servers start with the thread, before its first turn.
                        early.extend(events);
                    }
                }
            }

            reader_rpc.alive.store(false, Ordering::SeqCst);
            // Nothing else will end the turn that was running.
            reader_turn_gen.fetch_add(1, Ordering::SeqCst);
            if let Some(tx) = reader_turn.lock().await.take() {
                let _ = tx.send(if reader_interrupt.load(Ordering::SeqCst) {
                    TurnEvent::Completed {
                        text: String::new(),
                        native_session_id: None,
                        interrupted: true,
                    }
                } else {
                    TurnEvent::Failed {
                        class: FailureClass::TransportError.as_str().to_owned(),
                        retryable: true,
                        message: failure::DISCONNECTED.to_owned(),
                    }
                });
            }
            let mut map = reader_rpc.pending.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err(AdapterError::Protocol(
                    RuntimeId::Codex,
                    "codex app-server disconnected".into(),
                )));
            }
        });

        Ok(Self {
            #[cfg(unix)]
            bun_path,
            group,
            child,
            rpc,
            active_turn_tx,
            turn_gen,
            dispatches,
            turn_model,
            new_thread,
            turn_error,
            interrupt_requested,
            interrupted: Arc::new(Notify::new()),
            task_mcp_registration,
            native_thread_id,
            reader_task,
        })
    }

    async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), AdapterError> {
        let frame = match params {
            Some(p) => json!({ "method": method, "params": p }),
            None => json!({ "method": method }),
        };
        write_codex_frame(&self.rpc.stdin, &frame)
            .await
            .map_err(|e| AdapterError::Io(RuntimeId::Codex, e))
    }

    async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AdapterError> {
        self.rpc.request_with_timeout(method, params, timeout).await
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, AdapterError> {
        self.request_with_timeout(method, params, Duration::from_secs(30))
            .await
    }

    async fn initialize(&self) -> Result<Value, AdapterError> {
        let hello = self
            .request(
                "initialize",
                json!({
                    "clientInfo": { "name": "Bosun", "title": "Bosun", "version": env!("CARGO_PKG_VERSION") },
                    "capabilities": { "experimentalApi": true, "requestAttestation": false, "explicitGatewayOauth": true }
                }),
            )
            .await?;
        self.notify("initialized", None).await?;
        Ok(hello)
    }

    async fn shutdown(mut self) -> Result<(), AdapterError> {
        self.rpc.alive.store(false, Ordering::SeqCst);
        // End of input lets the app-server write out its state. Kill it only if it stays.
        let grace = Duration::from_secs(2);
        if let Ok(mut stdin) = tokio::time::timeout(grace, self.rpc.stdin.lock()).await {
            stdin.take();
        }
        self.group.leave(grace).await;
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(grace, self.child.wait()).await;
        // The reader ends a turn that is still running when it sees the end of the output.
        if tokio::time::timeout(grace, &mut self.reader_task).await.is_err() {
            self.reader_task.abort();
        }
        Ok(())
    }
}

async fn warn_unless_task_mcp_connected(rpc: Arc<CodexRpc>, native_tid: String, thread: String) {
    let status = rpc
        .request_with_timeout(
            "mcpServerStatus/list",
            json!({
                "threadId": native_tid,
                "serverName": crate::task_mcp::TASK_MCP_NAME,
                "detail": "toolsAndAuthOnly",
            }),
            Duration::from_secs(10),
        )
        .await;
    let Ok(status) = status else { return };
    let entry = &status["data"][0];
    let runtime_status = entry["runtimeStatus"].as_str().unwrap_or("missing");
    let tools_error = entry["toolsError"].as_str();
    if runtime_status != "connected" || tools_error.is_some() {
        warn!(thread = %thread, runtime_status, ?tools_error, "codex bosun task MCP server did not connect cleanly");
    }
}

/// How long a stop waits for a turn that is just starting.
const START_WAIT: Duration = Duration::from_millis(200);

/// How long Codex has to end a turn that was stopped.
const STOP_LIMIT: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });

struct CodexState {
    process: Option<CodexProcess>,
    /// None may be named when this app-server has no reviewer of its own.
    reviewers: Reviewers,
    thread_id: Option<String>,
    active_turn_id: Option<String>,
    config: Option<RuntimeSessionConfig>,
    /// The model provider that Codex uses for this thread.
    provider: Option<String>,
    /// What this app-server was started with.
    gateway: Option<Gateway>,
}

/// Official `codex app-server` JSON-RPC 2.0 adapter with idle release + `thread/resume`,
/// interactive approvals/questions, live tool/diff/rate-limit/context usage, effort & fast tier.
pub struct CodexAdapter {
    group: AgentGroup,
    state: Mutex<CodexState>,
    hooks: Arc<StdMutex<CodexHooks>>,
}

impl CodexAdapter {
    pub fn new() -> Self {
        Self {
            group: AgentGroup::default(),
            state: Mutex::new(CodexState {
                process: None,
                reviewers: Reviewers::default(),
                thread_id: None,
                active_turn_id: None,
                config: None,
                provider: None,
                gateway: None,
            }),
            hooks: Arc::new(StdMutex::new(CodexHooks::default())),
        }
    }

    fn resolve_binary(cfg: &RuntimeSessionConfig) -> Result<PathBuf, AdapterError> {
        if let Some(ref custom) = cfg.binary_override {
            return Ok(custom.clone());
        }
        find_runtime_binary(RuntimeId::Codex, &user_home()).ok_or_else(|| {
            AdapterError::Unavailable(RuntimeId::Codex, "codex binary not found on PATH".into())
        })
    }

    fn snapshot_extras_and_mode(&self) -> (RuntimeSessionExtras, Option<PermissionMode>) {
        let g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        (g.extras.clone(), g.mode_override)
    }

    /// Asks Codex who pays for the next message, and refuses it if that is not the right account.
    /// Returns the effective configuration, `Null` when Codex doesn't give it. Both are asked at once,
    /// because the message waits for them.
    async fn admit_payer(
        &self, rpc: &CodexRpc, provider: Option<&str>, gateway: Option<&Gateway>, cwd: &str,
    ) -> Result<Value, AdapterError> {
        if gateway.is_some() && provider != Some(gateway::PROVIDER) {
            // A thread stays with the provider it started with, so this one would still go to OpenAI.
            return Err(AdapterError::SessionLost(RuntimeId::Codex, crate::runtimes::SessionLoss::ResumeFailed));
        }
        let gate = self.hooks.lock().unwrap_or_else(|e| e.into_inner()).billing.clone();
        let config = rpc.request_with_timeout(
            "config/read",
            json!({ "cwd": cwd, "includeLayers": false }),
            Duration::from_secs(2),
        );
        let account = async {
            if gate.is_none() || gateway.is_some() {
                return Value::Null;
            }
            rpc.request_with_timeout("account/read", json!({ "refreshToken": false }), Duration::from_secs(5))
                .await
                .unwrap_or(Value::Null)
        };
        let (config, account) = tokio::join!(config, account);
        let config = config.unwrap_or_else(|_| {
            debug!("Codex configuration unavailable");
            Value::Null
        });
        if let Some(gate) = gate {
            let payer = match gateway {
                Some(gateway) => Some(Payer { mode: RuntimeBillingMode::ApiKey, account: None, gateway: Some(gateway.url.clone()) }),
                None => codex_payer(&account, provider, &config),
            };
            gate.admit(payer)?;
        }
        Ok(config)
    }

    fn take_attachments(&self) -> Vec<PathBuf> {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut g.attachments)
    }
}

impl Default for CodexAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl RuntimeAdapter for CodexAdapter {
    fn runtime_id(&self) -> RuntimeId {
        RuntimeId::Codex
    }

    fn is_alive<'a>(&'a self) -> AdapterFuture<'a, bool> {
        Box::pin(async {
            let st = self.state.lock().await;
            st.process
                .as_ref()
                .is_some_and(|p| p.rpc.alive.load(Ordering::SeqCst))
        })
    }

    fn native_session_id<'a>(&'a self) -> AdapterFuture<'a, Option<String>> {
        Box::pin(async { self.state.lock().await.thread_id.clone() })
    }

    fn set_interaction_ctx(&self, ctx: RuntimeInteractionCtx) {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        g.mode_override = Some(ctx.mode);
        g.interaction_ctx = Some(ctx);
    }

    fn set_native_children(&self, children: Arc<NativeChildren>) {
        self.hooks.lock().unwrap_or_else(|e| e.into_inner()).children = Some(children);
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

    fn start_or_resume<'a>(
        &'a self,
        config: RuntimeSessionConfig,
    ) -> AdapterFuture<'a, Result<String, AdapterError>> {
        Box::pin(async move {
            let binary = Self::resolve_binary(&config)?;
            let (extras, mode_override) = self.snapshot_extras_and_mode();
            let effective_mode = mode_override.unwrap_or(config.mode);

            let gate = self.hooks.lock().unwrap_or_else(|e| e.into_inner()).billing.clone();
            let saved = gate.and_then(|gate| gate.prefs.key_in_use(RuntimeId::Codex)).filter(|saved| saved.gateway.is_some());
            let gateway = saved.as_ref().and_then(|saved| saved.gateway.clone());
            let proc = CodexProcess::spawn(
                &binary,
                &config.cwd,
                config.thread_id.clone(),
                effective_mode,
                Arc::clone(&self.hooks),
                &self.group,
                saved.as_deref(),
            )
            .await?;
            let hello = proc.initialize().await?;
            let mut reviewers = Reviewers::default();
            // The check is a service of OpenAI.
            if has_auto_review(&hello) && gateway.is_none() {
                match proc.request_with_timeout("configRequirements/read", Value::Null, Duration::from_secs(3)).await {
                    Ok(answer) => reviewers = Reviewers::allowed_by(&answer),
                    Err(err) => warn!(error = %err, "Codex did not say what its organization allows"),
                }
            }

            let (sandbox, approval_policy) = codex_policy(effective_mode);
            let mut open_config = Map::new();
            let mut developer_instructions: Option<String> = None;
            if let Some(ref mcp) = extras.task_mcp {
                open_config.insert(
                    format!("mcp_servers.{}", crate::task_mcp::TASK_MCP_NAME),
                    json!({
                        "enabled": true,
                        "url": mcp.url,
                        "http_headers": {
                            "Authorization": mcp.auth_header,
                        },
                        "tool_timeout_sec": crate::task_mcp::TASK_TOOL_TIMEOUT_SEC,
                    }),
                );
                if !mcp.guidance.trim().is_empty() {
                    let mut combined = mcp.guidance.clone();
                    if config.binary_override.is_none() {
                        if let Ok(cfg_res) = proc
                            .request_with_timeout(
                                "config/read",
                                json!({ "cwd": config.cwd, "includeLayers": false }),
                                Duration::from_secs(3),
                            )
                            .await
                        {
                            if let Some(existing) = cfg_res
                                .pointer("/config/developer_instructions")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                combined = format!("{existing}\n\n{}", mcp.guidance);
                            }
                        }
                    }
                    developer_instructions = Some(combined);
                }
            }

            let provider = |res: &Value| {
                res["modelProvider"].as_str().or_else(|| res["thread"]["modelProvider"].as_str()).map(str::to_owned)
            };
            let (native_tid, provider) = if let Some(ref existing) = config.native_session_id {
                let mut params = json!({
                    "threadId": existing,
                    "cwd": config.cwd,
                    "sandbox": sandbox,
                    "approvalPolicy": approval_policy,
                    "approvalsReviewer": "user",
                    "excludeTurns": true,
                });
                if let Some(ref instr) = developer_instructions {
                    params["developerInstructions"] = json!(instr);
                }
                if !open_config.is_empty() {
                    params["config"] = Value::Object(open_config);
                }
                let res = match proc.request("thread/resume", params).await {
                    Ok(res) => res,
                    Err(err) => {
                        let err = failure::refine(&proc.rpc, err, true).await;
                        let _ = proc.shutdown().await;
                        return Err(err);
                    }
                };
                let id = res["thread"]["id"]
                    .as_str()
                    .or_else(|| res["threadId"].as_str())
                    .unwrap_or(existing)
                    .to_owned();
                (id, provider(&res))
            } else {
                let mut params = json!({
                    "cwd": config.cwd,
                    "sandbox": sandbox,
                    "approvalPolicy": approval_policy,
                    "approvalsReviewer": "user",
                    "ephemeral": false,
                });
                let model = gateway.as_ref().map(|gateway| gateway.model_for(config.model.as_deref()));
                if let Some(model) = model.or_else(|| config.model.clone()) {
                    params["model"] = json!(model);
                }
                if let Some(ref instr) = developer_instructions {
                    params["developerInstructions"] = json!(instr);
                }
                if !open_config.is_empty() {
                    params["config"] = Value::Object(open_config);
                }
                proc.new_thread.store(true, Ordering::SeqCst);
                let res = match proc.request("thread/start", params).await {
                    Ok(res) => res,
                    Err(err) => {
                        let err = failure::refine(&proc.rpc, err, false).await;
                        let _ = proc.shutdown().await;
                        return Err(err);
                    }
                };
                let id = res["thread"]["id"]
                    .as_str()
                    .or_else(|| res["threadId"].as_str())
                    .ok_or_else(|| {
                        AdapterError::Protocol(
                            RuntimeId::Codex,
                            "thread/start returned no thread id".into(),
                        )
                    })?
                    .to_owned();
                (id, provider(&res))
            };

            *proc
                .native_thread_id
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some(native_tid.clone());
            if let Some(endpoint) = extras.task_mcp.clone() {
                *proc
                    .task_mcp_registration
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(TaskMcpRegistration {
                    endpoint,
                    thread_id: native_tid.clone(),
                }));
            }

            if extras.task_mcp.is_some() && config.binary_override.is_none() {
                // Only a warning comes from this, so the first message doesn't wait for it.
                tokio::spawn(warn_unless_task_mcp_connected(
                    Arc::clone(&proc.rpc),
                    native_tid.clone(),
                    config.thread_id.clone(),
                ));
            }

            let mut st = self.state.lock().await;
            st.process = Some(proc);
            st.reviewers = reviewers;
            st.thread_id = Some(native_tid.clone());
            st.config = Some(config);
            st.provider = provider;
            st.gateway = gateway;
            Ok(native_tid)
        })
    }

    fn send_turn<'a>(
        &'a self,
        req: TurnRequest,
        events_tx: Option<mpsc::UnboundedSender<TurnEvent>>,
    ) -> AdapterFuture<'a, Result<TurnResult, AdapterError>> {
        Box::pin(async move {
            // Re-spawn & `thread/resume` transparently if released during idle timeout.
            {
                let needs_restart = {
                    let st = self.state.lock().await;
                    st.process
                        .as_ref()
                        .is_none_or(|p| !p.rpc.alive.load(Ordering::SeqCst))
                };
                if needs_restart {
                    let mut cfg = self
                        .state
                        .lock()
                        .await
                        .config
                        .clone()
                        .ok_or_else(|| {
                            AdapterError::Unavailable(
                                RuntimeId::Codex,
                                "codex session not initialized".into(),
                            )
                        })?;
                    cfg.native_session_id = self.state.lock().await.thread_id.clone();
                    // The old process has gone, but its reader task and exit status remain.
                    let old = self.state.lock().await.process.take();
                    if let Some(old) = old {
                        let _ = old.shutdown().await;
                    }
                    self.start_or_resume(cfg).await?;
                }
            }

            let (extras, mode_override) = self.snapshot_extras_and_mode();
            let attachments = self.take_attachments();
            let input_blocks = codex_input(req.prompt, attachments);

            let (tap_tx, mut tap_rx) = mpsc::unbounded_channel::<TurnEvent>();
            let (native_tid, bosun_tid, proc_interrupt_flag, interrupted, rpc, turn_error) = {
                let mut st = self.state.lock().await;
                let tid = st.thread_id.clone().ok_or_else(|| {
                    AdapterError::Protocol(RuntimeId::Codex, "missing codex threadId".into())
                })?;
                let bosun_tid = st
                    .config
                    .as_ref()
                    .map(|c| c.thread_id.clone())
                    .unwrap_or_default();
                let effective_mode = mode_override
                    .or_else(|| st.config.as_ref().map(|c| c.mode))
                    .unwrap_or(PermissionMode::AutoEdit);
                let cwd_str = st
                    .config
                    .as_ref()
                    .map(|c| c.cwd.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let interaction = self.hooks.lock().unwrap_or_else(|e| e.into_inner()).interaction_ctx.clone();
                let reviewers = st.reviewers;
                let reviewed = reviewers.codex
                    && crate::approvals::canonical_permission_mode(effective_mode) == PermissionMode::AutoEdit
                    && interaction.is_some_and(|ctx| !has_own_limits(&ctx, &bosun_tid));
                let (approval_policy, sandbox_policy) =
                    if reviewed { reviewed_turn_policies(&cwd_str) } else { codex_turn_policies(effective_mode, &cwd_str) };
                let proc = st.process.as_ref().ok_or_else(|| {
                    AdapterError::Unavailable(RuntimeId::Codex, "codex not running".into())
                })?;
                // `turn/start.summary` overrides the effective config, even for a resumed thread.
                // Preserve provider-specific preferences and fall back to Codex's automatic summary.
                let config = self.admit_payer(&proc.rpc, st.provider.as_deref(), st.gateway.as_ref(), &cwd_str).await?;
                let summary = codex_reasoning_summary(&config);
                #[cfg(unix)]
                if let Some(bun) = &proc.bun_path {
                    bun.refresh();
                }
                proc.interrupt_requested.store(false, Ordering::SeqCst);
                proc.rpc.reviewed.store(reviewed, Ordering::SeqCst);
                proc.turn_gen.fetch_add(1, Ordering::SeqCst);
                proc.dispatches.fetch_add(1, Ordering::SeqCst);
                proc.turn_error.lock().unwrap_or_else(|e| e.into_inner()).take();
                let model = st.gateway.as_ref().map(|gateway| gateway.model_for(req.model.as_deref())).or_else(|| req.model.clone());
                *proc.turn_model.lock().unwrap_or_else(|e| e.into_inner()) = model.clone();
                let interrupt_flag = Arc::clone(&proc.interrupt_requested);
                let interrupted = Arc::clone(&proc.interrupted);
                // Save the session before the turn runs, so it survives a daemon crash.
                if let Some(ref outer) = events_tx {
                    let _ = outer.send(TurnEvent::SessionStarted { native_session_id: tid.clone() });
                }
                *proc.active_turn_tx.lock().await = Some(tap_tx);

                let mut params = json!({
                    "threadId": tid,
                    "input": input_blocks,
                    "summary": summary,
                    "approvalPolicy": approval_policy,
                    "sandboxPolicy": sandbox_policy,
                });
                // The reviewer stays with the native thread, so every turn names it.
                if reviewed {
                    params["approvalsReviewer"] = json!("auto_review");
                } else if reviewers.person {
                    params["approvalsReviewer"] = json!("user");
                }
                if let Some(ref item) = extras.message_item {
                    params["clientUserMessageId"] = json!(item);
                }
                if let Some(ref model) = model {
                    params["model"] = json!(model);
                }
                // Nobody knows which levels and tiers the models of a gateway have.
                if st.gateway.is_none() {
                    if let Some(effort) = extras.effort {
                        params["effort"] = json!(model_effort_str(effort));
                    }
                    // The tier stays with the native thread, so name it even when fast mode is off.
                    let fast = extras.fast == Some(true);
                    params["serviceTier"] = json!(if fast { "priority" } else { "default" });
                }
                let rpc = Arc::clone(&proc.rpc);
                let turn_error = Arc::clone(&proc.turn_error);
                let start_res = match proc.request("turn/start", params).await {
                    Ok(res) => res,
                    Err(err) => {
                        proc.active_turn_tx.lock().await.take();
                        proc.turn_gen.fetch_add(1, Ordering::SeqCst);
                        let refused = matches!(err, AdapterError::Rpc { .. });
                        let err = failure::refine(&proc.rpc, err, true).await;
                        if !refused {
                            // Codex may have started the turn. Don't leave it running unseen.
                            if let Some(proc) = st.process.take() {
                                let _ = proc.shutdown().await;
                            }
                            return Err(AdapterError::Failed(
                                RuntimeId::Codex,
                                RunFailure::generic(
                                    FailureClass::TransportError,
                                    false,
                                    "Codex disconnected before delivery could be confirmed",
                                ),
                            ));
                        }
                        return Err(err);
                    }
                };
                st.active_turn_id = start_res["turn"]["id"]
                    .as_str()
                    .or_else(|| start_res["turnId"].as_str())
                    .map(str::to_owned);
                (tid, bosun_tid, interrupt_flag, interrupted, rpc, turn_error)
            };

            let mut accumulated = String::new();
            let mut segment_had_deltas = false;
            let mut had_completed_segment = false;
            let mut turn_interrupted = false;
            let mut failed: Option<RunFailure> = None;

            let stop_ignored = async {
                while !proc_interrupt_flag.load(Ordering::SeqCst) {
                    interrupted.notified().await;
                }
                tokio::time::sleep(STOP_LIMIT).await;
            };
            tokio::pin!(stop_ignored);
            loop {
                let ev = tokio::select! {
                    ev = tap_rx.recv() => ev,
                    _ = &mut stop_ignored => {
                        warn!(thread = %bosun_tid, "Codex did not end a stopped turn, ending its process");
                        turn_interrupted = true;
                        let process = self.state.lock().await.process.take();
                        if let Some(process) = process {
                            let _ = process.shutdown().await;
                        }
                        // Codex never says so itself, and what it wrote so far would stay unfinished.
                        if let Some(outer) = &events_tx {
                            let _ = outer.send(TurnEvent::Completed {
                                text: accumulated.clone(),
                                native_session_id: Some(native_tid.clone()),
                                interrupted: true,
                            });
                        }
                        break;
                    }
                };
                let Some(mut ev) = ev else {
                    break;
                };
                if let TurnEvent::Failed { class, retryable, message } = &mut ev {
                    turn_interrupted = proc_interrupt_flag.load(Ordering::SeqCst);
                    let raw = turn_error.lock().unwrap_or_else(|e| e.into_inner()).take();
                    let disconnected = class == FailureClass::TransportError.as_str()
                        && message == failure::DISCONNECTED;
                    let failure = if disconnected {
                        RunFailure::generic(FailureClass::TransportError, true, message.clone())
                    } else {
                        let raw = raw.unwrap_or(Value::Null);
                        failure::qualify(&rpc, failure::classify(&raw, None, None), &raw).await
                    };
                    *class = failure.class.as_str().to_owned();
                    *retryable = failure.retryable;
                    *message = failure.message.clone();
                    failed = Some(failure);
                }
                if let Some(ref outer) = events_tx {
                    let _ = outer.send(ev.clone());
                }
                match ev {
                    TurnEvent::TextDelta { text } => {
                        if had_completed_segment && !segment_had_deltas && !accumulated.is_empty() {
                            accumulated.push_str("\n\n");
                        }
                        accumulated.push_str(&text);
                        segment_had_deltas = true;
                    }
                    TurnEvent::AssistantMessageCompleted { text, .. } => {
                        if !segment_had_deltas && !text.is_empty() {
                            if !accumulated.is_empty() {
                                accumulated.push_str("\n\n");
                            }
                            accumulated.push_str(&text);
                        }
                        segment_had_deltas = false;
                        had_completed_segment = true;
                    }
                    TurnEvent::Completed { interrupted, .. } => {
                        turn_interrupted =
                            interrupted || proc_interrupt_flag.load(Ordering::SeqCst);
                        break;
                    }
                    TurnEvent::Failed { .. } => break,
                    _ => {}
                }
            }

            {
                let mut st = self.state.lock().await;
                st.active_turn_id = None;
                if let Some(ref proc) = st.process {
                    proc.turn_gen.fetch_add(1, Ordering::SeqCst);
                    *proc.active_turn_tx.lock().await = None;
                }
            }
            if !bosun_tid.is_empty() {
                let ctx_opt = self
                    .hooks
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .interaction_ctx
                    .clone();
                if let Some(ctx) = ctx_opt {
                    let _ = ctx.broker.cancel_thread(
                        &bosun_tid,
                        if turn_interrupted {
                            "interrupted"
                        } else {
                            "turn_ended"
                        },
                    );
                }
            }

            if let Some(failure) = failed {
                return Err(AdapterError::Failed(RuntimeId::Codex, failure));
            }
            Ok(TurnResult {
                text: accumulated,
                native_session_id: Some(native_tid),
                interrupted: turn_interrupted,
            })
        })
    }

    fn can_steer(&self) -> bool {
        true
    }

    fn steer<'a>(
        &'a self,
        item: &'a str,
        text: String,
        attachments: Vec<PathBuf>,
    ) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            // A stop must not wait for the answer, so the lock is not held during the request.
            let (rpc, thread, turn, provider, gateway, cwd) = {
                let st = self.state.lock().await;
                let (Some(proc), Some(thread), Some(turn)) =
                    (st.process.as_ref(), st.thread_id.clone(), st.active_turn_id.clone())
                else {
                    return Err(AdapterError::Unavailable(RuntimeId::Codex, "no active turn".into()));
                };
                if proc.interrupt_requested.load(Ordering::SeqCst) || proc.active_turn_tx.lock().await.is_none() {
                    return Err(AdapterError::Unavailable(RuntimeId::Codex, "turn ended".into()));
                }
                (Arc::clone(&proc.rpc), thread, turn, st.provider.clone(), st.gateway.clone(), st.config.as_ref().map(|c| c.cwd.clone()))
            };
            let cwd = cwd.map(|cwd| cwd.to_string_lossy().into_owned()).unwrap_or_default();
            self.admit_payer(&rpc, provider.as_deref(), gateway.as_ref(), &cwd).await?;
            let result = rpc.request_with_timeout("turn/steer", json!({
                "threadId": thread, "expectedTurnId": turn, "clientUserMessageId": item,
                "input": codex_input(text, attachments),
            }), Duration::from_secs(30)).await.map_err(|e| match e {
                // The turn ended meanwhile, or it takes no messages.
                AdapterError::Rpc { code, ref data, .. }
                    if code == Some(-32600) || !data["codexErrorInfo"]["activeTurnNotSteerable"].is_null()
                        || data["codexErrorInfo"] == "activeTurnNotSteerable" =>
                {
                    AdapterError::Unavailable(RuntimeId::Codex, "turn ended".into())
                }
                e => e,
            })?;
            if result["turnId"].as_str() != Some(turn.as_str()) {
                return Err(AdapterError::Protocol(RuntimeId::Codex, "steer turn mismatch".into()));
            }
            Ok(())
        })
    }

    fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            let st = self.state.lock().await;
            if let Some(ref proc) = st.process {
                proc.interrupt_requested.store(true, Ordering::SeqCst);
                proc.interrupted.notify_one();
                proc.turn_gen.fetch_add(1, Ordering::SeqCst);
            }
            if let Some(ref cfg) = st.config {
                let ctx_opt = self
                    .hooks
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .interaction_ctx
                    .clone();
                if let Some(ctx) = ctx_opt {
                    let _ = ctx.broker.cancel_thread(&cfg.thread_id, "interrupted");
                }
            }
            let request = st.process.as_ref().zip(st.thread_id.as_ref()).zip(st.active_turn_id.as_ref()).map(
                |((proc, thread), turn)| (Arc::clone(&proc.rpc), json!({ "threadId": thread, "turnId": turn })),
            );
            // `send_turn` needs the state to end a turn that Codex does not.
            drop(st);
            if let Some((rpc, params)) = request {
                let _ = rpc.request_with_timeout("turn/interrupt", params, STOP_LIMIT).await;
            }
            Ok(())
        })
    }

    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            // The lock is held while a turn starts, and a process that still opens isn't in the state.
            let idle = tokio::time::timeout(START_WAIT, self.state.lock()).await;
            let mut proc = idle.ok().and_then(|mut st| st.process.take());
            if proc.is_none() {
                self.group.stop().await;
                proc = self.state.lock().await.process.take();
            }
            if let Some(p) = proc {
                p.shutdown().await?;
            }
            Ok(())
        })
    }
}

#[cfg(all(test, unix))]
#[path = "codex/lifecycle_tests.rs"]
mod lifecycle_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approvals::{InteractionBroker, PermissionPolicyStore};
    use crate::protocol::{LimitWindowKind, ModelEffort};

    #[test]
    fn codex_args_and_policy_match_bosun_contract() {
        let args = build_codex_app_server_args();
        assert_eq!(args[0], "app-server");
        assert!(args.contains(&"stdio://".to_owned()));
        assert!(args.contains(&"analytics.enabled=false".to_owned()));

        assert_eq!(codex_policy(PermissionMode::ReadOnly), ("read-only", "never"));
        assert_eq!(
            codex_policy(PermissionMode::Auto),
            ("workspace-write", "untrusted")
        );
        assert_eq!(
            codex_policy(PermissionMode::FullAccess),
            ("danger-full-access", "never")
        );

        let env = codex_launch_env_with_extra(&HashMap::from([
            ("BOSUN_TASK_CLI".into(), "/bin/bosun".into()),
            ("CODEX_ACCESS_TOKEN".into(), "should_strip".into()),
        ]));
        assert_eq!(env.get("BOSUN_TASK_CLI").map(String::as_str), Some("/bin/bosun"));
        assert!(!env.contains_key("CODEX_ACCESS_TOKEN"));
        assert_eq!(
            env.get("CODEX_INTERNAL_ORIGINATOR_OVERRIDE").map(String::as_str),
            Some("Bosun")
        );
    }

    #[test]
    fn parse_codex_notifications_to_turn_events() {
        let delta = parse_codex_notification(
            "item/agentMessage/delta",
            &json!({"delta": "chunk-1"}),
        );
        assert_eq!(
            delta,
            Some(TurnEvent::TextDelta {
                text: "chunk-1".into()
            })
        );

        let done = parse_codex_notification(
            "turn/completed",
            &json!({"threadId": "cthr_1", "turn": {"status": "completed"}}),
        );
        assert_eq!(
            done,
            Some(TurnEvent::Completed {
                text: String::new(),
                native_session_id: Some("cthr_1".into()),
                interrupted: false,
            })
        );
        let interrupted_done = parse_codex_notification(
            "turn/completed",
            &json!({"threadId": "cthr_1", "turn": {"status": "interrupted"}}),
        );
        assert_eq!(
            interrupted_done,
            Some(TurnEvent::Completed {
                text: String::new(),
                native_session_id: Some("cthr_1".into()),
                interrupted: true,
            })
        );

        let usage_evs = parse_codex_notifications(
            "thread/tokenUsage/updated",
            &json!({
                "tokenUsage": {
                    "last": { "inputTokens": 4500, "outputTokens": 300, "cachedInputTokens": 1200 },
                    "modelContextWindow": 200000
                }
            }),
        );
        assert_eq!(usage_evs.len(), 2);
        assert_eq!(
            usage_evs[0],
            TurnEvent::Usage {
                input_tokens: 4500,
                output_tokens: 300,
                cached_tokens: 1200,
                cache_write_tokens: 0,
                model: None,
                native_session_id: None,
                input_includes_cached: true,
            }
        );
        assert_eq!(
            usage_evs[1],
            TurnEvent::ContextUsageUpdate {
                used: 4500,
                size: 200_000,
            }
        );

        let rl_evs = parse_codex_notifications(
            "account/rateLimits/updated",
            &json!({
                "rateLimits": {
                    "primary": { "usedPercent": 25, "windowDurationMins": 300, "resetsAt": 1800000000 },
                    "secondary": { "usedPercent": 100, "windowDurationMins": 10080, "resetsAt": 1800500000 }
                }
            }),
        );
        assert_eq!(rl_evs.len(), 2);
        assert!(matches!(
            rl_evs[0],
            TurnEvent::RateLimitUpdate {
                runtime: RuntimeId::Codex,
                window: LimitWindowKind::FiveHour,
                limited: false,
                ..
            }
        ));
        assert!(matches!(
            rl_evs[1],
            TurnEvent::RateLimitUpdate {
                runtime: RuntimeId::Codex,
                window: LimitWindowKind::Weekly,
                limited: true,
                ..
            }
        ));
    }

    #[test]
    fn a_patch_is_shown_while_the_model_writes_it() {
        let changes = |lines: usize| json!([{ "path": "/w/doc.md", "kind": "add", "diff": "a line\n".repeat(lines) }]);
        let mut written = Written::default();
        assert!(written.update("c1", json!([]), false).is_none());
        let Some(TurnEvent::ToolCallStarted { name, input, .. }) = written.update("c1", changes(0), false) else {
            panic!("the file is named at once");
        };
        assert_eq!((name.as_str(), &input["changes"]), ("fileChange", &changes(0)));
        let shown = (1..=2000).filter(|lines| written.update("c1", changes(*lines), true).is_some()).count();
        assert!((10..40).contains(&shown), "{shown}");

        let start = |id: &str| TurnEvent::ToolCallStarted {
            call_id: id.into(), name: "fileChange".into(), kind: "file_change".into(), input: json!({ "changes": changes(2000) }),
        };
        let (mut same, mut other) = (start("c1"), start("c2"));
        written.finish(&mut same);
        written.finish(&mut other);
        assert!(matches!(same, TurnEvent::FileChangeUpdated { call_id, changes: last } if call_id == "c1" && last == changes(2000)));
        assert!(matches!(other, TurnEvent::ToolCallStarted { .. }));
    }

    #[test]
    fn a_patch_that_codex_refuses_ends_when_the_turn_goes_on() {
        let changes = json!([{ "path": "/w/doc.md", "kind": "update", "diff": "-gone" }]);
        let mut written = Written::default();
        written.update("c1", changes.clone(), false);
        // Another item of the same response says nothing about it.
        assert!(written.refused(Some("c0")).is_empty());
        written.response_ended();
        assert!(written.refused(Some("c1")).is_empty());
        let refused = written.refused(Some("msg"));
        assert!(matches!(&refused[..], [TurnEvent::ToolCallCompleted { call_id, is_error: true, .. }] if call_id == "c1"));
        assert!(written.refused(Some("msg_2")).is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_app_server_adapter_idle_release_and_thread_resume() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-codex.sh");
        let script = r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"id":%s,"result":{"serverInfo":{"version":"0.172.0"}}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      printf '{"id":%s,"result":{"thread":{"id":"codex_thr_88"}}}\n' "$id"
      ;;
    *'"method":"thread/resume"'*)
      printf '{"id":%s,"result":{"thread":{"id":"codex_thr_88"}}}\n' "$id"
      ;;
    *'"method":"config/read"'*)
      printf '{"id":%s,"result":{"config":{}}}\n' "$id"
      ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn_1"}}}\n' "$id"
      printf '{"method":"item/agentMessage/delta","params":{"delta":"codex-ok"}}\n'
      printf '{"method":"turn/completed","params":{"threadId":"codex_thr_88","turn":{"status":"completed"}}}\n'
      ;;
  esac
done
"#;
        crate::test_program::write(&stub, script).unwrap();

        let adapter = CodexAdapter::new();
        let tid = adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_x".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::Auto,
                model: None,
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();
        assert_eq!(tid, "codex_thr_88");

        let t1 = adapter
            .send_turn(
                TurnRequest {
                    prompt: "hi".into(),
                    model: None,
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(t1.text, "codex-ok");

        adapter.shutdown().await.unwrap();
        assert!(!adapter.is_alive().await);

        let t2 = adapter
            .send_turn(
                TurnRequest {
                    prompt: "after idle".into(),
                    model: None,
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(t2.text, "codex-ok");
        assert_eq!(t2.native_session_id.as_deref(), Some("codex_thr_88"));
        adapter.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_interactive_approvals_questions_tools_effort_fast_and_attachments() {
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-codex-interactive.sh");
        let img = dir.path().join("shot.png");
        let doc = dir.path().join("notes.txt");
        let edit_target = dir.path().join("lib.rs");
        std::fs::write(&img, b"PNG").unwrap();
        std::fs::write(&doc, "hello").unwrap();
        std::fs::write(&edit_target, "fn a() {}").unwrap();

        let script = format!(
            r#"#!/bin/sh
if [ "$BOSUN_HOME" != "{home}" ]; then
  echo "missing BOSUN_HOME" >&2
  exit 91
fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"serverInfo":{{"version":"0.172.0"}}}}}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"codex_thr_int"}}}}}}\n' "$id"
      ;;
    *'"method":"config/read"'*)
      printf '{{"id":%s,"result":{{"config":{{"model_reasoning_summary":"concise"}}}}}}\n' "$id"
      ;;
    *'"method":"turn/start"'*)
      case "$line" in *'"summary":"concise"'*) ;; *) echo "missing configured reasoning summary" >&2; exit 92 ;; esac
      case "$line" in *'"effort":"xhigh"'*) ;; *) echo "missing effort: $line" >&2; exit 92 ;; esac
      case "$line" in *'"serviceTier":"priority"'*) ;; *) echo "missing serviceTier: $line" >&2; exit 92 ;; esac
      case "$line" in *'"type":"localImage"'*) ;; *) echo "missing localImage: $line" >&2; exit 92 ;; esac
      case "$line" in *'notes.txt'*) ;; *) echo "missing notes.txt: $line" >&2; exit 92 ;; esac
      printf '{{"id":%s,"result":{{"turn":{{"id":"turn_int_1"}}}}}}\n' "$id"
      # Emit tool start + command approval request
      printf '{{"method":"item/started","params":{{"item":{{"id":"cmd_1","type":"commandExecution","command":"cargo test","cwd":"{cwd}"}}}}}}\n'
      printf '{{"id":501,"method":"item/commandExecution/requestApproval","params":{{"itemId":"cmd_1","command":"cargo test","cwd":"{cwd}"}}}}\n'
      IFS= read -r cmd_reply
      case "$cmd_reply" in
        *'"id":501'*'"decision":"acceptForSession"'*) ;;
        *) echo "expected acceptForSession, got: $cmd_reply" >&2; exit 93 ;;
      esac
      printf '{{"method":"item/completed","params":{{"item":{{"id":"cmd_1","type":"commandExecution","status":"completed","aggregatedOutput":"ok","exitCode":0}}}}}}\n'
      # Emit fileChange started + approval request
      printf '{{"method":"item/started","params":{{"item":{{"id":"fc_1","type":"fileChange","changes":[{{"path":"{target}","kind":"update","diff":"--- a/lib.rs\\n+++ b/lib.rs\\n@@\\n-fn a() {{}}\\n+fn b() {{}}"}}]}}}}}}\n'
      printf '{{"id":502,"method":"item/fileChange/requestApproval","params":{{"itemId":"fc_1"}}}}\n'
      IFS= read -r fc_reply
      case "$fc_reply" in
        *'"id":502'*'"decision":"accept"'*) ;;
        *) echo "expected file accept, got: $fc_reply" >&2; exit 94 ;;
      esac
      printf '{{"method":"item/completed","params":{{"item":{{"id":"fc_1","type":"fileChange","status":"completed","changes":[{{"path":"{target}","kind":"update","diff":"--- a/lib.rs\\n+++ b/lib.rs\\n@@\\n-fn a() {{}}\\n+fn b() {{}}"}}]}}}}}}\n'
      # Emit user input question request
      printf '{{"id":503,"method":"item/tool/requestUserInput","params":{{"questions":[{{"id":"env","header":"Env","question":"Which env?","options":[{{"label":"Dev"}},{{"label":"Prod"}}]}}]}}}}\n'
      IFS= read -r q_reply
      case "$q_reply" in
        *'"id":503'*'"env":{{"answers":["Dev"]}}'* ) ;;
        *) echo "expected Dev answer, got: $q_reply" >&2; exit 95 ;;
      esac
      printf '{{"method":"account/rateLimits/updated","params":{{"rateLimits":{{"primary":{{"usedPercent":10,"windowDurationMins":300,"resetsAt":1800000000}}}}}}}}\n'
      printf '{{"method":"thread/tokenUsage/updated","params":{{"tokenUsage":{{"last":{{"inputTokens":900,"outputTokens":100,"cachedInputTokens":50}},"modelContextWindow":128000}}}}}}\n'
      printf '{{"method":"item/agentMessage/delta","params":{{"delta":"codex-interactive-done"}}}}\n'
      printf '{{"method":"turn/completed","params":{{"threadId":"codex_thr_int","turn":{{"status":"completed"}}}}}}\n'
      ;;
  esac
done
"#,
            home = home.path().display(),
            cwd = dir.path().display(),
            target = edit_target.display(),
        );
        crate::test_program::write(&stub, script).unwrap();

        let store = Arc::new(
            PermissionPolicyStore::open(home.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&store))));

        let adapter = CodexAdapter::new();
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&store),
            project_id: Some("prj_x".into()),
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });
        adapter.set_session_extras(RuntimeSessionExtras {
            message_item: None,
            effort: Some(ModelEffort::Xhigh),
            fast: Some(true),
            extra_env: HashMap::from([("BOSUN_HOME".into(), home.path().display().to_string())]),
            task_mcp: None,
        });
        adapter.set_attachments(vec![img, doc]);

        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_codex_int".into(),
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
                        request_id,
                        bind,
                        approval_type,
                        ..
                    } => {
                        let (choice, scope) = if approval_type == "command" {
                            (ApprovalChoice::ApproveSession, ApprovalScope::Session)
                        } else {
                            (ApprovalChoice::ApproveOnce, ApprovalScope::Once)
                        };
                        broker_task
                            .resolve_approval(
                                "thr_codex_int",
                                request_id,
                                bind,
                                choice,
                                scope,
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
                            "env".into(),
                            QuestionAnswerEntry {
                                selected: vec!["Dev".into()],
                                other: None,
                                note: None,
                            },
                        );
                        broker_task
                            .resolve_question(
                                "thr_codex_int",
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

        let res = adapter
            .send_turn(
                TurnRequest {
                    prompt: "update lib.rs".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .unwrap();
        assert_eq!(res.text, "codex-interactive-done");

        let events = collector.await.unwrap();
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ToolCallCompleted { call_id, diff: Some(d), .. }
            if call_id == "fc_1" && d.contains("+fn b()")
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ApprovalResolved { decision, .. } if decision == "approve_session"
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::QuestionResolved { declined: false, .. }
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::RateLimitUpdate {
                runtime: RuntimeId::Codex,
                window: LimitWindowKind::FiveHour,
                limited: false,
                ..
            }
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ContextUsageUpdate {
                used: 900,
                size: 128_000
            }
        )));
        adapter.shutdown().await.unwrap();
    }

    #[test]
    fn codex_turn_policies_and_reasoning_notifications_match_v2_schema() {
        assert_eq!(
            codex_turn_policies(PermissionMode::ReadOnly, "/work/repo"),
            ("never", json!({ "type": "readOnly" }))
        );
        assert_eq!(
            codex_turn_policies(PermissionMode::ApprovalRequired, "/work/repo"),
            ("untrusted", json!({ "type": "readOnly" }))
        );
        let (asks, mut sandbox) = codex_turn_policies(PermissionMode::AutoEdit, "/work/repo");
        let roots = sandbox.as_object_mut().unwrap().remove("writableRoots").unwrap();
        assert_eq!(roots[0], "/work/repo");
        assert_eq!(
            (asks, sandbox),
            (
                "untrusted",
                json!({
                    "type": "workspaceWrite",
                    "networkAccess": true,
                    "excludeTmpdirEnvVar": false,
                    "excludeSlashTmp": false
                })
            )
        );
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join(".cargo/registry")).unwrap();
        assert_eq!(package_caches(home.path()), [home.path().join(".cargo/registry").to_string_lossy()]);
        assert_eq!(
            codex_turn_policies(PermissionMode::FullAccess, "/work/repo"),
            ("never", json!({ "type": "dangerFullAccess" }))
        );

        assert_eq!(
            parse_codex_notifications(
                "item/reasoning/summaryTextDelta",
                &json!({ "itemId": "rs_1", "delta": "step 1" })
            ),
            vec![TurnEvent::ReasoningItemDelta {
                item_id: "rs_1".into(),
                text: "step 1".into(),
            }]
        );
        assert_eq!(
            parse_codex_notifications(
                "item/reasoning/summaryPartAdded",
                &json!({ "itemId": "rs_1", "summaryIndex": 1 })
            ),
            vec![TurnEvent::ReasoningItemDelta {
                item_id: "rs_1".into(),
                text: "\n\n".into(),
            }]
        );
        assert!(parse_codex_notifications(
            "item/reasoning/textDelta",
            &json!({ "itemId": "rs_1", "delta": "raw content" })
        )
        .is_empty());
        assert_eq!(
            parse_codex_notifications(
                "codex/event/agent_reasoning_delta",
                &json!({ "msg": { "delta": "legacy-delta" } })
            ),
            vec![TurnEvent::ReasoningDelta {
                text: "legacy-delta".into()
            }]
        );
        assert!(parse_codex_notifications(
            "codex/event/agent_reasoning_raw_content_delta",
            &json!({ "msg": { "delta": "legacy-raw" } })
        )
        .is_empty());
        assert_eq!(
            parse_codex_notifications(
                "item/completed",
                &json!({ "item": {
                    "id": "rs_1",
                    "type": "reasoning",
                    "summary": ["step 1", {"text": "step 2"}],
                    "content": ["raw content"],
                    "text": "raw text",
                    "durationMs": 1200
                } })
            ),
            vec![TurnEvent::ReasoningCompleted {
                item_id: "rs_1".into(),
                summary: vec!["step 1".into(), "step 2".into()],
                text: None,
                duration_ms: Some(1200),
            }]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_send_turn_propagates_live_mode_override_and_auto_approves_mid_turn() {
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-codex-live-mode.sh");
        let script = format!(
            r#"#!/bin/sh
turn_num=0
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"serverInfo":{{"version":"0.172.0"}}}}}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"codex_thr_mode"}}}}}}\n' "$id"
      ;;
    *'"method":"config/read"'*)
      printf '{{"id":%s,"result":{{"config":{{}}}}}}\n' "$id"
      ;;
    *'"method":"turn/start"'*)
      turn_num=$((turn_num + 1))
      if [ "$turn_num" = "1" ]; then
        case "$line" in *'"approvalPolicy":"never"'*'"type":"dangerFullAccess"'*) ;; *) echo "turn1 missing full_access policy: $line" >&2; exit 81 ;; esac
        printf '{{"id":%s,"result":{{"turn":{{"id":"t1"}}}}}}\n' "$id"
        printf '{{"id":601,"method":"item/commandExecution/requestApproval","params":{{"itemId":"c1","command":"rm -rf tmp","cwd":"{cwd}"}}}}\n'
        IFS= read -r r1
        case "$r1" in *'"id":601'*'"decision":"acceptForSession"'*) ;; *) echo "expected acceptForSession, got: $r1" >&2; exit 82 ;; esac
        printf '{{"id":602,"method":"item/fileChange/requestApproval","params":{{"itemId":"f1","changes":[{{"path":"a.txt","kind":"update","diff":"+x"}}]}}}}\n'
        IFS= read -r r2
        case "$r2" in *'"id":602'*'"decision":"accept"'*) ;; *) echo "expected file accept, got: $r2" >&2; exit 83 ;; esac
        printf '{{"method":"item/agentMessage/delta","params":{{"delta":"full-ok"}}}}\n'
        printf '{{"method":"turn/completed","params":{{"threadId":"codex_thr_mode","turn":{{"status":"completed"}}}}}}\n'
      else
        case "$line" in *'"approvalPolicy":"untrusted"'*'"type":"workspaceWrite"'*) ;; *) echo "turn2 missing auto_edit policy: $line" >&2; exit 84 ;; esac
        printf '{{"id":%s,"result":{{"turn":{{"id":"t2"}}}}}}\n' "$id"
        printf '{{"id":603,"method":"item/fileChange/requestApproval","params":{{"itemId":"f2","changes":[{{"path":"b.txt","kind":"update","diff":"+y"}}]}}}}\n'
        IFS= read -r r3
        case "$r3" in *'"id":603'*'"decision":"accept"'*) ;; *) echo "expected auto_edit file accept, got: $r3" >&2; exit 85 ;; esac
        printf '{{"method":"item/agentMessage/delta","params":{{"delta":"auto-edit-ok"}}}}\n'
        printf '{{"method":"turn/completed","params":{{"threadId":"codex_thr_mode","turn":{{"status":"completed"}}}}}}\n'
      fi
      ;;
  esac
done
"#,
            cwd = dir.path().display()
        );
        crate::test_program::write(&stub, script).unwrap();

        let store = Arc::new(
            PermissionPolicyStore::open(home.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&store))));
        let adapter = CodexAdapter::new();
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&store),
            project_id: Some("prj_m".into()),
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });

        // Start session in ApprovalRequired, then switch live to FullAccess before turn 1.
        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_codex_mode".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::ApprovalRequired,
                model: None,
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();
        adapter.update_mode(PermissionMode::FullAccess);

        let (ev_tx1, mut ev_rx1) = mpsc::unbounded_channel();
        let res1 = adapter
            .send_turn(
                TurnRequest {
                    prompt: "run in full_access".into(),
                    model: None,
                },
                Some(ev_tx1),
            )
            .await
            .unwrap();
        assert_eq!(res1.text, "full-ok");
        // No approval card should have been registered or emitted!
        assert!(!broker.has_pending("thr_codex_mode"));
        while let Ok(ev) = ev_rx1.try_recv() {
            assert!(!matches!(ev, TurnEvent::ApprovalRequested { .. }));
        }

        // Switch live to AutoEdit before turn 2: fileChange auto-accepts without approval card!
        adapter.update_mode(PermissionMode::AutoEdit);
        let (ev_tx2, mut ev_rx2) = mpsc::unbounded_channel();
        let res2 = adapter
            .send_turn(
                TurnRequest {
                    prompt: "edit in auto_edit".into(),
                    model: None,
                },
                Some(ev_tx2),
            )
            .await
            .unwrap();
        assert_eq!(res2.text, "auto-edit-ok");
        assert!(!broker.has_pending("thr_codex_mode"));
        while let Ok(ev) = ev_rx2.try_recv() {
            assert!(!matches!(ev, TurnEvent::ApprovalRequested { .. }));
        }

        adapter.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_v0177_textless_reasoning_summary_auto_multisegment_and_failed_readonly_command() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-codex-v0177.sh");
        let script = format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"serverInfo":{{"version":"0.177.4"}}}}}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"codex_thr_v177"}}}}}}\n' "$id"
      ;;
    *'"method":"config/read"'*)
      printf '{{"id":%s,"error":{{"code":-32601,"message":"config unavailable"}}}}\n' "$id"
      ;;
    *'"method":"turn/start"'*)
      case "$line" in *'"summary":"auto"'*) ;; *) echo "missing summary:auto: $line" >&2; exit 71 ;; esac
      case "$line" in *'"type":"readOnly"'*) ;; *) echo "missing readOnly sandboxPolicy: $line" >&2; exit 72 ;; esac
      printf '{{"id":%s,"result":{{"turn":{{"id":"turn_v177"}}}}}}\n' "$id"
      printf '{{"method":"turn/started","params":{{"threadId":"codex_thr_v177","turn":{{"id":"turn_v177"}}}}}}\n'
      # A delayed update from an old turn must not leak into the current turn.
      printf '{{"method":"item/reasoning/summaryTextDelta","params":{{"turnId":"turn_old","itemId":"rs_old","delta":"old summary"}}}}\n'
      # 1. Textless reasoning lifecycle with startedAtMs/completedAtMs (gpt-6.3-astra style)
      printf '{{"method":"item/started","params":{{"item":{{"id":"rs_tl","type":"reasoning","startedAtMs":1700000001000}}}}}}\n'
      printf '{{"method":"item/completed","params":{{"item":{{"id":"rs_tl","type":"reasoning","summary":[],"content":[],"startedAtMs":1700000001000,"completedAtMs":1700000004800}}}}}}\n'
      # 2. Failed read-only commandExecution emitted ONLY via item/completed (immediate sandbox fail)
      printf '{{"method":"item/completed","params":{{"item":{{"id":"cmd_ro_1","type":"commandExecution","command":"touch blocked.txt","cwd":"{cwd}","status":"failed","exitCode":1,"aggregatedOutput":"Read-only file system"}}}}}}\n'
      # 3. Declined commandExecution emitted via item/started + item/completed
      printf '{{"method":"item/started","params":{{"item":{{"id":"cmd_ro_2","type":"commandExecution","command":"rm -f x","cwd":"{cwd}"}}}}}}\n'
      printf '{{"method":"item/completed","params":{{"item":{{"id":"cmd_ro_2","type":"commandExecution","command":"rm -f x","cwd":"{cwd}","status":"declined","exitCode":null}}}}}}\n'
      # 4. Multi-segment agentMessage (commentary + final answer)
      printf '{{"method":"item/started","params":{{"item":{{"id":"am_1","type":"agentMessage"}}}}}}\n'
      printf '{{"method":"item/agentMessage/delta","params":{{"itemId":"am_1","delta":"Commentary paragraph."}}}}\n'
      printf '{{"method":"item/completed","params":{{"item":{{"id":"am_1","type":"agentMessage","text":"Commentary paragraph."}}}}}}\n'
      printf '{{"method":"item/started","params":{{"item":{{"id":"am_2","type":"agentMessage"}}}}}}\n'
      printf '{{"method":"item/agentMessage/delta","params":{{"itemId":"am_2","delta":"Final answer."}}}}\n'
      printf '{{"method":"item/completed","params":{{"item":{{"id":"am_2","type":"agentMessage","text":"Final answer."}}}}}}\n'
      printf '{{"method":"turn/completed","params":{{"threadId":"codex_thr_v177","turn":{{"status":"completed"}}}}}}\n'
      ;;
  esac
done
"#,
            cwd = dir.path().display()
        );
        crate::test_program::write(&stub, script).unwrap();

        let adapter = CodexAdapter::new();
        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_v177".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::ReadOnly,
                model: None,
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let res = adapter
            .send_turn(
                TurnRequest {
                    prompt: "try writing".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .unwrap();

        // Multi-segment agentMessage MUST be separated by "\n\n".
        assert_eq!(res.text, "Commentary paragraph.\n\nFinal answer.");

        let mut events = Vec::new();
        while let Ok(ev) = ev_rx.try_recv() {
            events.push(ev);
        }

        assert!(!events.iter().any(|event| matches!(
            event,
            TurnEvent::ReasoningItemDelta { item_id, .. } if item_id == "rs_old"
        )));

        // Verify ReasoningStarted + textless ReasoningCompleted with duration_ms=3800.
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ReasoningStarted { item_id, started_at_ms: Some(1_700_000_001_000) }
            if item_id == "rs_tl"
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ReasoningCompleted { item_id, summary, text: None, duration_ms: Some(3_800) }
            if item_id == "rs_tl" && summary.is_empty()
        )));

        // Verify BOTH failed read-only commands emitted ToolCallStarted AND ToolCallCompleted(is_error: true).
        for cid in ["cmd_ro_1", "cmd_ro_2"] {
            assert!(
                events.iter().any(|e| matches!(
                    e,
                    TurnEvent::ToolCallStarted { call_id, kind, .. }
                    if call_id == cid && kind == "command"
                )),
                "expected ToolCallStarted for {cid}"
            );
            assert!(
                events.iter().any(|e| matches!(
                    e,
                    TurnEvent::ToolCallCompleted { call_id, is_error: true, .. }
                    if call_id == cid
                )),
                "expected ToolCallCompleted(is_error=true) for {cid}"
            );
        }

        adapter.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_injects_bosun_mcp_and_routes_elicitation_through_signed_broker() {
        let dir = tempfile::tempdir().unwrap();
        let log_file = dir.path().join("codex-rpc.log");
        let stub = dir.path().join("fake-codex-mcp");
        let script = format!(
            r#"#!/bin/sh
turn_count=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> "{log}"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"serverInfo":{{"name":"fake-codex"}}}}}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"codex_thr_mcp"}}}}}}\n' "$id"
      ;;
    *'"method":"config/read"'*)
      printf '{{"id":%s,"result":{{"config":{{}}}}}}\n' "$id"
      ;;
    *'"method":"turn/start"'*)
      turn_count=$((turn_count + 1))
      printf '{{"id":%s,"result":{{"turn":{{"id":"turn_mcp_1"}}}}}}\n' "$id"
      printf '{{"method":"turn/started","params":{{"threadId":"codex_thr_mcp","turn":{{"id":"turn_mcp_1"}}}}}}\n'
      printf '%s\n' '{{"method":"item/started","params":{{"threadId":"codex_thr_mcp","turnId":"turn_mcp_1","item":{{"id":"mc_1","type":"mcpToolCall","server":"bosun","environmentId":null,"pluginId":null,"tool":"spawn_tasks","arguments":{{"tasks":[{{"target":"dev_1","project":"prj_1","runtime":"codex","text":"hi"}}]}}}}}}}}'
      while [ ! -f "{gate_dir}/gate-$turn_count" ]; do sleep 0.01; done
      printf '%s\n' '{{"id":9001,"method":"mcpServer/elicitation/request","params":{{"threadId":"codex_thr_mcp","turnId":"turn_mcp_1","environmentId":null,"mode":"form","serverName":"bosun","message":"Allow bosun spawn_tasks?","requestedSchema":{{"type":"object","properties":{{}}}},"_meta":{{"codex_approval_kind":"mcp_tool_call","tool_name":"spawn_tasks","tool_params":{{"tasks":[{{"target":"dev_1","project":"prj_1","runtime":"codex","text":"hi"}}]}}}}}}}}'
      ;;
    *'"method":"mcpServerStatus/list"'*)
      origin=http://127.0.0.1:45123
      if [ "$turn_count" -eq 4 ]; then origin=http://127.0.0.1:32154; fi
      printf '{{"id":%s,"result":{{"nextCursor":null,"data":[{{"name":"bosun","environmentId":null,"pluginId":null,"runtimeStatus":"connected","authStatus":"bearerToken","httpOrigin":"%s","toolListMeta":{{"bosunEndpoint":"cat_test"}},"toolsError":null,"tools":{{"spawn_tasks":{{"name":"spawn_tasks"}}}}}}]}}}}\n' "$id" "$origin"
      ;;
    *'"id":9001'*)
      printf '{{"method":"item/completed","params":{{"item":{{"id":"mc_1","type":"mcpToolCall","server":"bosun","tool":"spawn_tasks","status":"completed","result":{{"tasks":[]}}}}}}}}\n'
      printf '{{"method":"item/completed","params":{{"item":{{"id":"am_mcp","type":"agentMessage","text":"Spawned via bosun MCP."}}}}}}\n'
      printf '{{"method":"turn/completed","params":{{"threadId":"codex_thr_mcp","turn":{{"status":"completed"}}}}}}\n'
      ;;
  esac
done
"#,
            log = log_file.display(),
            gate_dir = dir.path().display()
        );
        crate::test_program::write(&stub, script).unwrap();

        let broker = Arc::new(InteractionBroker::new("dev_host", None));
        let perms = Arc::new(
            PermissionPolicyStore::open(dir.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let adapter = CodexAdapter::new();
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&perms),
            project_id: Some("prj_1".into()),
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });
        adapter.set_session_extras(RuntimeSessionExtras {
            message_item: None,
            effort: None,
            fast: None,
            extra_env: HashMap::new(),
            task_mcp: Some(crate::runtimes::TaskMcpEndpointConfig {
                url: "http://127.0.0.1:45123/mcp".into(),
                auth_header: "Bearer test-secret-token".into(),
                catalog_id: "cat_test".into(),
                guidance: crate::task_mcp::ORCHESTRATION_GUIDANCE.into(),
                is_child: false,
            }),
        });

        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_mcp_codex".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::ApprovalRequired,
                model: None,
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();

        let cases = [
            (
                PermissionMode::ApprovalRequired,
                PermissionMode::ApprovalRequired,
                true,
            ),
            (
                PermissionMode::ApprovalRequired,
                PermissionMode::FullAccess,
                false,
            ),
            (
                PermissionMode::FullAccess,
                PermissionMode::ApprovalRequired,
                true,
            ),
            (PermissionMode::FullAccess, PermissionMode::FullAccess, true),
        ];
        for (case, (initial_mode, signed_live_mode, expect_card)) in cases.into_iter().enumerate() {
            perms.set_thread_mode("thr_mcp_codex", initial_mode);
            adapter.update_mode(initial_mode);
            let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
            let broker_approver = Arc::clone(&broker);
            let signed_policy = Arc::clone(&perms);
            let gate = dir.path().join(format!("gate-{}", case + 1));
            let approver = tokio::spawn(async move {
                let mut saw_mcp_start = false;
                let mut saw_approval = false;
                while let Some(ev) = ev_rx.recv().await {
                    match ev {
                        TurnEvent::ToolCallStarted { kind, name, .. }
                            if kind == "bosun" && name == "spawn_tasks" =>
                        {
                            saw_mcp_start = true;
                            signed_policy.set_thread_mode("thr_mcp_codex", signed_live_mode);
                            std::fs::write(&gate, []).unwrap();
                        }
                        TurnEvent::ApprovalRequested {
                            request_id,
                            bind,
                            approval_type,
                            tool,
                            detail,
                            ..
                        } => {
                            assert_eq!(approval_type, "tool");
                            assert_eq!(tool, "spawn_tasks");
                            assert_eq!(detail["action"]["server"], json!("bosun"));
                            assert_eq!(detail["native"]["provider"], json!("codex"));
                            saw_approval = true;
                            broker_approver
                                .resolve_approval(
                                    "thr_mcp_codex",
                                    &request_id,
                                    &bind,
                                    ApprovalChoice::ApproveOnce,
                                    ApprovalScope::Once,
                                    None,
                                    None,
                                    "dev_client",
                                )
                                .unwrap();
                        }
                        _ => {}
                    }
                }
                (saw_mcp_start, saw_approval)
            });

            let turn = tokio::time::timeout(
                Duration::from_secs(5),
                adapter.send_turn(
                    TurnRequest {
                        prompt: "orchestrate".into(),
                        model: None,
                    },
                    Some(ev_tx),
                ),
            )
            .await
            .expect("Codex elicitation fixture timed out")
            .unwrap();
            let (saw_mcp_start, saw_approval) = approver.await.unwrap();
            assert!(saw_mcp_start);
            assert_eq!(saw_approval, expect_card, "approval case {}", case + 1);
            assert_eq!(turn.text, "Spawned via bosun MCP.");
        }

        let logged = std::fs::read_to_string(&log_file).unwrap();
        let thread_start_line = logged
            .lines()
            .find(|l| l.contains("\"method\":\"thread/start\""))
            .expect("thread/start frame logged");
        let start_val: Value = serde_json::from_str(thread_start_line).unwrap();
        assert_eq!(
            start_val["params"]["config"]["mcp_servers.bosun"]["url"],
            json!("http://127.0.0.1:45123/mcp")
        );
        assert_eq!(
            start_val["params"]["config"]["mcp_servers.bosun"]["enabled"],
            json!(true)
        );
        assert_eq!(
            start_val["params"]["config"]["mcp_servers.bosun"]["http_headers"]["Authorization"],
            json!("Bearer test-secret-token")
        );
        assert_eq!(start_val["params"]["ephemeral"], json!(false));
        assert!(start_val["params"]["developerInstructions"]
            .as_str()
            .is_some_and(|s| s.contains("Bosun orchestration v1")));

        let elicit_replies: Vec<Value> = logged
            .lines()
            .filter(|line| line.contains("\"id\":9001"))
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(elicit_replies.len(), cases.len());
        for reply in elicit_replies {
            assert_eq!(
                reply["result"],
                json!({ "action": "accept", "content": null, "_meta": null })
            );
        }
        assert_eq!(
            logged
                .lines()
                .filter(|line| line.contains("\"method\":\"mcpServerStatus/list\""))
                .count(),
            2,
            "Only signed FullAccess built-in calls should check registration",
        );

        adapter.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_external_mcp_approval_binds_live_item_and_is_explicit_once() {

        const THREAD: &str = "thr_external_mcp";
        const NATIVE: &str = "codex_native_external";
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-codex-external-mcp");
        let log = dir.path().join("external-rpc.log");
        let gate = dir.path().join("mcp-card-shown");
        let cases = [
            ("ask", PermissionMode::ApprovalRequired, "accept", true),
            ("url-only", PermissionMode::ApprovalRequired, "accept", true),
            ("snapshot-empty", PermissionMode::ApprovalRequired, "cancel", false),
            ("snapshot-id", PermissionMode::ApprovalRequired, "accept", true),
            ("snapshot-id-deny", PermissionMode::FullAccess, "decline", true),
            ("snapshot-id-changed", PermissionMode::ApprovalRequired, "cancel", false),
            ("snapshot-export", PermissionMode::ApprovalRequired, "cancel", false),
            ("snapshot-false", PermissionMode::ApprovalRequired, "cancel", false),
            ("snapshot-full", PermissionMode::FullAccess, "cancel", false),
            ("snapshot-wrong-args", PermissionMode::ApprovalRequired, "cancel", false),
            ("snapshot-plugin", PermissionMode::ApprovalRequired, "cancel", false),
            ("snapshot-ambiguous", PermissionMode::ApprovalRequired, "cancel", false),
            ("snapshot-wrong-turn", PermissionMode::ApprovalRequired, "cancel", false),
            ("full", PermissionMode::FullAccess, "decline", true),
            ("read-only", PermissionMode::ReadOnly, "cancel", false),
            ("capped", PermissionMode::FullAccess, "cancel", false),
            (
                "tightened",
                PermissionMode::ApprovalRequired,
                "cancel",
                true,
            ),
            (
                "wrong-args",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "wrong-thread",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "wrong-turn",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "wrong-server",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "wrong-tool",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "wrong-scope",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "remote-environment",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "plugin-registration",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "collect-secret",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "url-prompt",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "oversize",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "credential-url",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "query-url",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "fragment-url",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "hidden-body",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "unsupported-tool",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            ("orphan", PermissionMode::ApprovalRequired, "cancel", false),
            (
                "ambiguous",
                PermissionMode::ApprovalRequired,
                "cancel",
                false,
            ),
            (
                "item-ended",
                PermissionMode::ApprovalRequired,
                "cancel",
                true,
            ),
        ];

        let mut script = format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> "{log}"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"serverInfo":{{"name":"external-mcp-fixture"}}}}}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"{NATIVE}"}}}}}}\n' "$id"
      ;;
    *'"method":"config/read"'*)
      printf '{{"id":%s,"result":{{"config":{{}}}}}}\n' "$id"
      ;;
"#,
            log = log.display()
        );

        for (name, _, _, _) in cases {
            let turn = format!("turn_{name}");
            let mut args = json!({
                "url": "https://example.com/fixture/path",
                "isolatedContext": "fixture-scope",
            });
            if name == "oversize" {
                args["isolatedContext"] = json!("x".repeat(MAX_EXTERNAL_MCP_ARGS_BYTES));
            }
            match name {
                "credential-url" => {
                    args["url"] = json!("https://user:private-credential-fixture@example.com/test")
                }
                "query-url" => {
                    args["url"] = json!("https://example.com/test?secret=private-query-fixture")
                }
                "fragment-url" => {
                    args["url"] = json!("https://example.com/test#private-fragment-fixture")
                }
                "url-only" => {
                    args.as_object_mut().unwrap().remove("isolatedContext");
                }
                "hidden-body" => {
                    args["headers"] = json!({ "authorization": "private-header-fixture" })
                }
                _ => {}
            }
            let tool = if name.starts_with("snapshot-") {
                args = match name {
                    "snapshot-false" => json!({ "verbose": false }),
                    "snapshot-export" => json!({ "pageId": 42, "filePath": "private-export" }),
                    x if x.starts_with("snapshot-id") => json!({ "pageId": 42, "verbose": false }),
                    _ => json!({}),
                };
                "take_snapshot"
            } else if name == "unsupported-tool" {
                "click"
            } else {
                "new_page"
            };
            let mut item = json!({
                "type": "mcpToolCall", "status": "inProgress", "id": "call_chrome",
                "server": "chrome-devtools", "tool": tool,
                "environmentId": null, "pluginId": null, "arguments": args,
            });
            if name == "remote-environment" {
                item["environmentId"] = json!("remote_scope");
            }
            if matches!(name, "plugin-registration" | "snapshot-plugin") {
                item["pluginId"] = json!("plugin_scope");
            }
            let start = json!({
                "method": "item/started", "params": { "threadId": NATIVE, "turnId": turn, "item": item },
            });
            let mut request = json!({
                "id": 9002, "method": "mcpServer/elicitation/request",
                "params": {
                    "threadId": NATIVE, "turnId": turn, "environmentId": null,
                    "serverName": "chrome-devtools", "mode": "form",
                    "message": "Untrusted private-message-fixture",
                    "requestedSchema": { "type": "object", "properties": {} },
                    "_meta": {
                        "codex_approval_kind": "mcp_tool_call", "persist": "session",
                        "tool_name": tool, "tool_annotations": {}, "tool_description": "fixture",
                        "tool_params": args, "tool_params_display": "private-display-fixture",
                    },
                },
            });
            let params = &mut request["params"];
            match name {
                "wrong-args" => {
                    params["_meta"]["tool_params"]["isolatedContext"] = json!("changed")
                }
                "wrong-thread" => params["threadId"] = json!("other_thread"),
                "snapshot-wrong-args" => params["_meta"]["tool_params"] = json!({ "verbose": false }),
                "snapshot-id-changed" => params["_meta"]["tool_params"]["pageId"] = json!(43),
                "wrong-turn" | "snapshot-wrong-turn" => params["turnId"] = json!("other_turn"),
                "wrong-server" => params["serverName"] = json!("different-server"),
                "wrong-tool" => params["_meta"]["tool_name"] = json!("other_tool"),
                "wrong-scope" => params["environmentId"] = json!("other_scope"),
                "remote-environment" => params["environmentId"] = json!("remote_scope"),
                "collect-secret" => {
                    params["requestedSchema"]["properties"]["secret"] =
                        json!({ "type": "string", "format": "password" })
                }
                "url-prompt" => params["mode"] = json!("url"),
                _ => {}
            }
            script.push_str(&format!(r#"    *'"text":"{name}"'*)
      current_turn='{turn}'
      printf '{{"id":%s,"result":{{"turn":{{"id":"{turn}"}}}}}}\n' "$id"
      printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"{NATIVE}","turn":{{"id":"{turn}"}}}}}}'
"#));
            if name != "orphan" {
                script.push_str(&format!("      printf '%s\\n' '{start}'\n"));
            }
            if matches!(name, "ambiguous" | "snapshot-ambiguous") {
                let mut duplicate = start.clone();
                duplicate["params"]["item"]["id"] = json!("call_other");
                script.push_str(&format!("      printf '%s\\n' '{duplicate}'\n"));
            }
            script.push_str(&format!("      printf '%s\\n' '{request}'\n"));
            if name == "item-ended" {
                let mut completed = start.clone();
                completed["method"] = json!("item/completed");
                completed["params"]["item"]["status"] = json!("failed");
                script.push_str(&format!(
                    r#"      while [ ! -f "{gate}" ]; do sleep 0.01; done
      printf '%s\n' '{completed}'
"#,
                    gate = gate.display()
                ));
            }
            script.push_str("      ;;\n");
        }
        script.push_str(&format!(r#"    *'"id":9002'*)
      printf '{{"method":"turn/completed","params":{{"threadId":"{NATIVE}","turn":{{"id":"%s","status":"completed"}}}}}}\n' "$current_turn"
      ;;
  esac
done
"#));
        crate::test_program::write(&stub, script).unwrap();

        let perms = Arc::new(
            PermissionPolicyStore::open(dir.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&perms))));
        let adapter = CodexAdapter::new();
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&perms),
            project_id: None,
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });
        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: THREAD.into(),
                cwd: dir.path().to_owned(),
                mode: PermissionMode::ApprovalRequired,
                model: None,
                binary_override: Some(stub),
                native_session_id: None,
            })
            .await
            .unwrap();

        for (name, mode, expected, should_prompt) in cases {
            perms.set_mode_cap(PermissionMode::FullAccess);
            perms.set_thread_mode(THREAD, mode);
            adapter.update_mode(mode);
            if name == "capped" {
                perms.set_mode_cap(PermissionMode::ReadOnly);
            }
            let broker = Arc::clone(&broker);
            let policy = Arc::clone(&perms);
            let gate = gate.clone();
            let assert_broker_clear = Arc::clone(&broker);
            let (tx, mut rx) = mpsc::unbounded_channel();
            let reviewer = tokio::spawn(async move {
                let mut prompts = 0;
                let mut feedback_events = 0;
                let mut snapshot_denials = 0;
                let reviewed_input = if name.starts_with("snapshot-") {
                    if name.starts_with("snapshot-id") { json!({ "pageId": 42, "verbose": false }) }
                    else { json!({ "redacted": true }) }
                } else if name == "url-only" {
                    json!({ "url": "https://example.com/fixture/path" })
                } else {
                    json!({ "url": "https://example.com/fixture/path", "isolatedContext": "fixture-scope" })
                };
                while let Some(event) = rx.recv().await {
                    match event {
                        TurnEvent::NativeApprovalDeclinedWithFeedback { resolution } => {
                            feedback_events += 1;
                            assert_eq!(name, "full");
                            assert_eq!(resolution.feedback.as_deref(), Some("Fixture decline reason"));
                            assert_eq!(resolution.by, "dev_client");
                            assert_eq!(resolution.thread, THREAD);
                            assert_eq!(resolution.scope, ApprovalScope::Once);
                        }
                        TurnEvent::Notice { code, level, text } if code == "browser_snapshot_target_unverified" => {
                            snapshot_denials += 1;
                            assert_eq!(level, "warning");
                            assert_eq!(text, "Bosun 已阻止读取浏览器快照。无法确认当前选中的页面，未向你发起审批。");
                        }
                        TurnEvent::ToolCallStarted { input, kind, .. }
                            if kind == "chrome-devtools" =>
                        {
                            assert_eq!(
                                input,
                                if matches!(
                                    name,
                                    "oversize"
                                        | "credential-url"
                                        | "query-url"
                                        | "fragment-url"
                                        | "hidden-body"
                                ) {
                                    json!({ "redacted": true })
                                } else {
                                    reviewed_input.clone()
                                }
                            );
                        }
                        TurnEvent::ApprovalRequested {
                            request_id,
                            bind,
                            tool,
                            detail,
                            ..
                        } => {
                            prompts += 1;
                            let expected_tool = if name.starts_with("snapshot-id") { "take_snapshot" } else { "new_page" };
                            assert_eq!(tool, format!("mcp:chrome-devtools.{expected_tool}"));
                            assert_eq!(detail["action"]["server"], "chrome-devtools");
                            assert_eq!(detail["action"]["name"], expected_tool);
                            assert_eq!(detail["action"]["input"], reviewed_input);
                            assert_eq!(detail["action"]["inputDigest"].as_str().unwrap().len(), 43);
                            assert_eq!(detail["action"]["declineFeedback"], "next_turn");
                            assert_eq!(detail["native"]["thread"], NATIVE);
                            assert_eq!(detail["native"]["turn"], format!("turn_{name}"));
                            assert_eq!(detail["native"]["item"], "call_chrome");
                            assert_eq!(detail["native"]["requestId"], 9002);
                            assert_eq!(detail["scopes"], json!(["once"]));
                            assert_eq!(detail["choices"], json!(["approve_once", "decline"]));
                            let registered = broker.get_approval_details(&request_id).unwrap();
                            assert!(registered.reason.is_none());
                            assert_eq!(
                                compute_bind_digest(&registered.bind_input(&request_id)).unwrap(),
                                bind
                            );
                            let record = crate::approvals::build_approval_request_record(
                                "itm_fixture",
                                None,
                                1,
                                &request_id,
                                &bind,
                                &registered,
                            );
                            assert_eq!(record.native.unwrap()["item"], "call_chrome");
                            assert!(!record.data.to_string().contains("private-"));
                            assert!(!record.data.to_string().contains("tool_params"));
                            policy.set_thread_mode(THREAD, PermissionMode::FullAccess);
                            assert!(broker
                                .approve_all_pending_for_thread(THREAD, "dev_client")
                                .is_empty());
                            assert_eq!(broker.pending_counts(THREAD), (1, 0));
                            if name == "item-ended" {
                                std::fs::write(&gate, []).unwrap();
                                continue;
                            }
                            assert_eq!(
                                broker
                                    .resolve_approval(
                                        THREAD,
                                        &request_id,
                                        &bind,
                                        ApprovalChoice::ApproveSession,
                                        ApprovalScope::Session,
                                        None,
                                        None,
                                        "dev_client",
                                    )
                                    .unwrap_err(),
                                "choice_not_offered"
                            );
                            if name == "tightened" {
                                policy.set_thread_mode(THREAD, PermissionMode::ReadOnly);
                            }
                            let choice = if expected == "accept" || name == "tightened" {
                                ApprovalChoice::ApproveOnce
                            } else {
                                ApprovalChoice::Decline
                            };
                            broker
                                .resolve_approval(
                                    THREAD,
                                    &request_id,
                                    &bind,
                                    choice,
                                    ApprovalScope::Once,
                                    None,
                                    (name == "full").then(|| "Fixture decline reason".to_owned()),
                                    "dev_client",
                                )
                                .unwrap();
                        }
                        _ => {}
                    }
                }
                assert_eq!(
                    snapshot_denials,
                    usize::from(matches!(name, "snapshot-empty" | "snapshot-false" | "snapshot-full" | "snapshot-export")),
                    "{name}",
                );
                assert_eq!(feedback_events, usize::from(name == "full"));
                prompts
            });
            tokio::time::timeout(
                Duration::from_secs(5),
                adapter.send_turn(
                    TurnRequest {
                        prompt: name.into(),
                        model: None,
                    },
                    Some(tx),
                ),
            )
            .await
            .unwrap_or_else(|_| panic!("Codex external MCP fixture timed out: {name}"))
            .unwrap();
            assert_eq!(
                reviewer.await.unwrap(),
                usize::from(should_prompt),
                "{name}"
            );
            assert_eq!(assert_broker_clear.pending_counts(THREAD), (0, 0), "{name}");
        }
        let replies: Vec<Value> = std::fs::read_to_string(log)
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|frame| frame["id"] == 9002)
            .collect();
        assert_eq!(replies.len(), cases.len());
        for (reply, (name, _, expected, _)) in replies.iter().zip(cases) {
            assert_eq!(
                reply["result"],
                json!({ "action": expected, "content": null, "_meta": null }),
                "{name}"
            );
        }
        adapter.shutdown().await.unwrap();
    }

    #[test]
    fn codex_parses_image_generation_extension_mcp_progress_plan_and_compaction() {
        let start_ext = parse_codex_notifications(
            "item/started",
            &json!({
                "item": {
                    "id": "ig_1",
                    "type": "Extension",
                    "kind": "image_gen.generation",
                    "prompt": "Astra 6.3 hero poster"
                }
            }),
        );
        assert_eq!(start_ext.len(), 1);
        assert!(matches!(
            &start_ext[0],
            TurnEvent::ToolCallStarted { call_id, name, kind, input }
            if call_id == "ig_1" && name == "imageGeneration" && kind == "codex"
                && input["prompt"] == "Astra 6.3 hero poster"
        ));

        let done_ext = parse_codex_notifications(
            "item/completed",
            &json!({
                "item": {
                    "id": "ig_1",
                    "type": "Extension",
                    "kind": "image_gen.generation",
                    "status": "completed",
                    "result": "iVBORw0KGgo=",
                    "savedPath": "/tmp/gen.png"
                }
            }),
        );
        assert_eq!(done_ext.len(), 1);
        assert!(matches!(
            &done_ext[0],
            TurnEvent::ToolCallCompleted { call_id, name, output, is_error: false, .. }
            if call_id == "ig_1" && name == "imageGeneration"
                && output["b64_json"] == "iVBORw0KGgo="
                && output["savedPath"] == "/tmp/gen.png"
        ));

        let progress = parse_codex_notifications(
            "item/mcpToolCall/progress",
            &json!({ "itemId": "mc_42", "message": "Searching issues..." }),
        );
        assert!(matches!(
            progress.as_slice(),
            [TurnEvent::ToolCallProgress { call_id, message }]
            if call_id == "mc_42" && message == "Searching issues..."
        ));

        let plan = parse_codex_notifications(
            "turn/plan/updated",
            &json!({
                "explanation": "Two steps",
                "plan": [
                    { "step": "Read files", "status": "completed" },
                    { "step": "Run tests", "status": "inProgress" }
                ]
            }),
        );
        assert!(matches!(
            plan.as_slice(),
            [TurnEvent::PlanUpdated { text: Some(t), steps }]
            if t == "Two steps" && steps.len() == 2 && steps[1]["status"] == "running"
        ));

        let compact = parse_codex_notifications(
            "item/completed",
            &json!({ "item": { "id": "cmp_1", "type": "contextCompaction", "status": "completed" } }),
        );
        assert!(matches!(compact.as_slice(), [TurnEvent::CompactionCompleted]));

        let collab_start = parse_codex_notifications(
            "item/started",
            &json!({
                "item": {
                    "id": "col_1",
                    "type": "collabAgentToolCall",
                    "tool": "spawn_agent",
                    "prompt": "Audit auth flow",
                    "model": "gpt-5.4"
                }
            }),
        );
        assert!(matches!(
            collab_start.as_slice(),
            [TurnEvent::ToolCallStarted { call_id, name, kind, input }]
            if call_id == "col_1" && name == "spawn_agent" && kind == "codex"
                && input["prompt"] == "Audit auth flow"
        ));

        let collab_done = parse_codex_notifications(
            "item/completed",
            &json!({
                "item": {
                    "id": "col_1",
                    "type": "collabAgentToolCall",
                    "tool": "spawn_agent",
                    "status": "completed",
                    "agentsStates": { "thr_child": { "status": "completed" } }
                }
            }),
        );
        assert!(matches!(
            collab_done.as_slice(),
            [TurnEvent::ToolCallCompleted { call_id, name, is_error: false, .. }]
            if call_id == "col_1" && name == "spawn_agent"
        ));

        let full_reason = parse_codex_notifications(
            "codex/event/agent_reasoning",
            &json!({ "msg": { "text": "**Checking tickets**\nComparing states" } }),
        );
        assert!(matches!(
            full_reason.as_slice(),
            [TurnEvent::ReasoningDelta { text }]
            if text == "**Checking tickets**\nComparing states"
        ));
    }

    #[test]
    fn codex_launch_env_sets_loopback_no_proxy_and_preserves_existing_entries() {
        let env = codex_launch_env();
        for key in ["NO_PROXY", "no_proxy"] {
            let val = env.get(key).expect("loopback NO_PROXY must be set");
            let entries: Vec<&str> = val.split(',').map(str::trim).collect();
            assert!(entries.contains(&"127.0.0.1"), "{key}={val}");
            assert!(entries.contains(&"localhost"), "{key}={val}");
            assert!(entries.contains(&"[::1]"), "{key}={val}");
        }

        let mut custom = HashMap::new();
        custom.insert("NO_PROXY".to_owned(), "internal.corp,127.0.0.1".to_owned());
        ensure_loopback_no_proxy(&mut custom);
        let merged = custom.get("NO_PROXY").unwrap();
        assert!(merged.contains("internal.corp"));
        assert!(merged.contains("127.0.0.1"));
        assert!(merged.contains("localhost"));
        assert!(merged.contains("[::1]"));
        assert_eq!(custom.get("no_proxy"), Some(merged));

        let mut wildcard = HashMap::new();
        wildcard.insert("NO_PROXY".to_owned(), "*".to_owned());
        ensure_loopback_no_proxy(&mut wildcard);
        assert_eq!(wildcard.get("NO_PROXY").map(String::as_str), Some("*"));
        assert_eq!(wildcard.get("no_proxy").map(String::as_str), Some("*"));
    }
}
