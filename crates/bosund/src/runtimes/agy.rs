//! Official Antigravity (`agy`) quota runner & ACP JSON-RPC 2.0 adapter driver.
//!
//! Antigravity Compliance Guardrails (enforced unconditionally):
//! - NEVER reads `~/.gemini/*/conversations/*.db` or any private SQLite/protobuf DB.
//! - NEVER calls private Google/Antigravity HTTP endpoints.
//! - NEVER reads, copies, or logs Antigravity OAuth token files (`antigravity-oauth-token`,
//!   `acp-auth-state.json`).
//! - Uses ONLY official `agy` CLI public interfaces (`agy --version`, `agy usage --json`, `agy acp`)
//!   with `AGY_CLI_DISABLE_AUTO_UPDATE=true`.
//! - Enforces the zero-turn `usage_turned` circuit breaker, 30s timeout, 180s manual cooldown,
//!   and `notStarted` sliding-window detection.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, Mutex};
use tracing::{debug, warn};

use crate::approvals::{
    classify_approval_path, compute_bind_digest, compute_exact_action_key, compute_question_bind,
    denied_project_component, sha256_b64u, ActionKind, ApprovalChoice, ApprovalPolicyAction,
    ApprovalScope, ApprovalType, PendingApprovalDetails, PolicyEvalContext, QuestionAnswerEntry,
    QuestionDef, QuestionOptionDef, RuleEffect,
};
use crate::config::user_home;
use crate::protocol::{
    LimitWindowKind, ModelEffort, PermissionMode, RuntimeId, RuntimeQuotaGroup, RuntimeQuotaWindow,
};
use crate::runtimes::agent_group::{AgentGroup, AgentGroupGuard};
use crate::runtimes::discovery::find_runtime_binary;
use crate::runtimes::{
    build_unified_diff, format_attachment_prompt_suffix, is_native_secret_prompt,
    is_secret_text_heuristic, merge_extra_env, model_effort_str, new_interaction_id,
    parse_shell_command_segments, scrubbed_base_env, AdapterError, AdapterFuture, RuntimeAdapter,
    RuntimeInteractionCtx, RuntimeSessionConfig, RuntimeSessionExtras, TurnEvent, TurnRequest,
    TurnResult,
};
use crate::store::UsageStore;

pub const AGY_DISABLE_AUTO_UPDATE_ENV: &str = "AGY_CLI_DISABLE_AUTO_UPDATE";
pub const AGY_MINIMUM_VERSION: &str = "1.5.25";
pub const AGY_USAGE_MINIMUM_VERSION: &str = "1.5.22";
pub const AGY_USAGE_TIMEOUT_SECS: u64 = 30;
pub const AGY_MANUAL_COOLDOWN_SECS: i64 = 180;
const AGY_NO_RESET_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;

/// Returns true iff a quota window is still current at `now_ms` (matching `@bosun/identity`
/// `runtimeLimitIsCurrent` so expired cached readings never pretend to be live).
pub fn quota_window_is_current(window: &RuntimeQuotaWindow, now_ms: i64) -> bool {
    if let Some(reset_at) = window.reset_at {
        return reset_at > now_ms;
    }
    window
        .observed_at
        .is_some_and(|at| at > 0 && now_ms >= at && now_ms - at < AGY_NO_RESET_MAX_AGE_MS)
}

/// Drops expired windows and empty groups so stale cached quota cannot pose as live balance.
pub fn filter_current_quota_groups(
    groups: &[RuntimeQuotaGroup],
    now_ms: i64,
) -> Vec<RuntimeQuotaGroup> {
    groups
        .iter()
        .filter_map(|group| {
            let windows: Vec<RuntimeQuotaWindow> = group
                .windows
                .iter()
                .filter(|w| quota_window_is_current(w, now_ms))
                .cloned()
                .collect();
            if windows.is_empty() {
                None
            } else {
                Some(RuntimeQuotaGroup {
                    key: group.key.clone(),
                    label: group.label.clone(),
                    windows,
                })
            }
        })
        .collect()
}
/// Sliding-window tolerance (`NOT_STARTED_SLACK = 120` seconds) for untouched windows.
pub const NOT_STARTED_SLACK_SECS: i64 = 120;

/// Exact turn/token counters checked by the zero-turn `usage_turned` circuit breaker.
pub const TOKEN_COUNTERS: [&str; 5] = [
    "input_tokens",
    "output_tokens",
    "thinking_tokens",
    "cache_read_tokens",
    "total_tokens",
];

/// Scrubbed launch environment for every `agy` subprocess, ALWAYS setting
/// `AGY_CLI_DISABLE_AUTO_UPDATE=true`.
pub fn agy_launch_env() -> HashMap<String, String> {
    let mut env = scrubbed_base_env();
    env.insert(AGY_DISABLE_AUTO_UPDATE_ENV.to_owned(), "true".to_owned());
    env
}

/// Scrubbed launch environment merged with `extra_env`, unconditionally enforcing
/// `AGY_CLI_DISABLE_AUTO_UPDATE=true` last so it can never be disabled.
pub fn agy_launch_env_with_extra(extra: &HashMap<String, String>) -> HashMap<String, String> {
    let mut env = agy_launch_env();
    merge_extra_env(&mut env, extra);
    env.insert(AGY_DISABLE_AUTO_UPDATE_ENV.to_owned(), "true".to_owned());
    env
}

pub fn parse_semver_triple(v: &str) -> Option<(u64, u64, u64)> {
    let core = v.trim().trim_start_matches('v').split('-').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub fn agy_version_is_supported(version: &str) -> bool {
    let Some(v) = parse_semver_triple(version) else {
        return false;
    };
    let min = parse_semver_triple(AGY_MINIMUM_VERSION).unwrap();
    v >= min
}

pub fn agy_usage_version_is_supported(version: &str) -> bool {
    let Some(v) = parse_semver_triple(version) else {
        return false;
    };
    let min = parse_semver_triple(AGY_USAGE_MINIMUM_VERSION).unwrap();
    v >= min
}

// ---------------------------------------------------------------------------
// Official `agy usage --json` Parser + Zero-Turn Circuit Breaker
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum AgyUsageReading {
    /// Clean zero-turn quota reading parsed into structured `RuntimeQuotaGroup`s.
    Landed {
        quota_groups: Vec<RuntimeQuotaGroup>,
        unparseable: Vec<String>,
    },
    /// `agy` reported `status: "ERROR"` or a non-zero exit code.
    Failed(String),
    /// CRITICAL: A turn or token counter was non-zero! Reading is discarded and the
    /// `usage_turned` circuit breaker MUST trip for this `agy` version.
    Turned(Value),
    /// Schema drift / missing counters / unparseable JSON — fails closed, never published.
    Drift(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum AgyQuotaOutcome {
    Fresh {
        quota_groups: Vec<RuntimeQuotaGroup>,
        unparseable: Vec<String>,
        observed_at: i64,
    },
    Cooldown {
        retry_after_secs: i64,
        cached_groups: Vec<RuntimeQuotaGroup>,
    },
    CircuitBreakerTripped {
        agy_version: String,
        counters_json: String,
        cached_groups: Vec<RuntimeQuotaGroup>,
    },
    Turned {
        agy_version: String,
        counters: Value,
        cached_groups: Vec<RuntimeQuotaGroup>,
    },
    ErrorRetainedCache {
        error: String,
        cached_groups: Vec<RuntimeQuotaGroup>,
    },
}

fn check_zero_turn_counters(obj: &Map<String, Value>) -> Result<Option<Value>, String> {
    let get_int = |v: Option<&Value>, name: &str| -> Result<i64, String> {
        v.and_then(Value::as_i64)
            .ok_or_else(|| format!("turn counter {name} is missing or not an integer"))
    };

    let turns = get_int(obj.get("num_turns"), "num_turns")?;
    let usage = obj
        .get("usage")
        .and_then(Value::as_object)
        .ok_or_else(|| "turn counters usage object is missing".to_owned())?;

    let mut counts = Map::new();
    counts.insert("num_turns".into(), json!(turns));
    let mut nonzero = turns != 0;

    for name in TOKEN_COUNTERS {
        let n = get_int(usage.get(name), &format!("usage.{name}"))?;
        nonzero |= n != 0;
        counts.insert(name.into(), json!(n));
    }

    Ok(nonzero.then_some(Value::Object(counts)))
}

fn agy_window_spec(window: &str) -> Option<(LimitWindowKind, i64)> {
    match window {
        "5h" => Some((LimitWindowKind::FiveHour, 5 * 3600)),
        "weekly" => Some((LimitWindowKind::Weekly, 7 * 24 * 3600)),
        _ => None,
    }
}

fn normalize_group_label(key: &str, raw_name: &str) -> String {
    let trimmed = raw_name.trim();
    match key {
        "gemini" => {
            if trimmed.is_empty()
                || trimmed.eq_ignore_ascii_case("gemini")
                || trimmed.eq_ignore_ascii_case("gemini models")
                || trimmed == "Gemini 模型"
            {
                "Gemini 模型".to_owned()
            } else {
                trimmed.chars().take(64).collect()
            }
        }
        "3p" => {
            if trimmed.is_empty()
                || trimmed.eq_ignore_ascii_case("3p")
                || trimmed.eq_ignore_ascii_case("claude & gpt")
                || trimmed.eq_ignore_ascii_case("claude & gpt models")
                || trimmed.eq_ignore_ascii_case("claude and gpt models")
                || trimmed.eq_ignore_ascii_case("third-party models")
                || trimmed == "Claude & GPT 模型"
            {
                "Claude & GPT 模型".to_owned()
            } else {
                trimmed.chars().take(64).collect()
            }
        }
        _ => {
            if trimmed.is_empty() {
                key.to_owned()
            } else {
                trimmed.chars().take(64).collect()
            }
        }
    }
}

fn parse_bucket(bucket: &Value, observed_ms: i64) -> Result<RuntimeQuotaWindow, String> {
    let id = bucket["id"].as_str().unwrap_or("?");
    let window_str = bucket["window"].as_str().unwrap_or_default();
    let (window, length_secs) = agy_window_spec(window_str)
        .ok_or_else(|| format!("bucket {id}: unknown window {window_str:?}"))?;

    let fraction = bucket["remaining_fraction"]
        .as_f64()
        .filter(|f| f.is_finite() && (0.0..=1.0).contains(f))
        .ok_or_else(|| format!("bucket {id}: remaining_fraction not in [0, 1]"))?;

    #[allow(clippy::float_cmp)]
    let untouched = fraction == 1.0;

    // `agy usage --json` omits `reset_time` (or sets null/"") for untouched/not-started windows
    // such as "Claude and GPT models" (`3p-weekly` / `3p-5h`) at 100% remaining.
    let (reset_at, is_not_started) = match bucket.get("reset_time") {
        None | Some(Value::Null) => (None, untouched),
        Some(Value::String(s)) if s.trim().is_empty() => (None, untouched),
        Some(Value::String(s)) => {
            let reset_dt = DateTime::parse_from_rfc3339(s)
                .map_err(|_| format!("bucket {id}: reset_time is not RFC 3339"))?;
            let reset_secs = reset_dt.timestamp();
            let reset_ms = reset_dt.timestamp_millis();
            let observed_secs = observed_ms / 1000;
            // Dual-condition `notStarted` check:
            // 1. remaining_fraction == 1.0 (untouched)
            // 2. reset_time ≈ observed_at + window_length within ±120s slack (sliding reset window)
            let not_started = untouched
                && (reset_secs - (observed_secs + length_secs)).abs() <= NOT_STARTED_SLACK_SECS;
            (if not_started { None } else { Some(reset_ms) }, not_started)
        }
        Some(_) => return Err(format!("bucket {id}: reset_time is not RFC 3339")),
    };

    Ok(RuntimeQuotaWindow {
        window,
        remaining: Some(fraction),
        reset_at,
        observed_at: Some(observed_ms),
        limited: fraction <= 0.0,
        not_started: is_not_started.then_some(true),
    })
}

/// Parses stdout + exit code from official `agy usage --json` into a verified `AgyUsageReading`.
///
/// Enforces a fail-closed zero-turn contract:
/// 1. Check `num_turns` and all 5 `usage.*` token counters FIRST.
/// 2. Reject missing/non-integer counters as `Drift`, any non-zero counter as `Turned`.
/// 3. Parse `command.data.groups[]` into Bosun's structured `RuntimeQuotaGroup` list.
pub fn parse_agy_usage_output(
    stdout: &str,
    exit_code: Option<i32>,
    observed_ms: i64,
) -> AgyUsageReading {
    let trimmed = stdout.trim();
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) else {
        return AgyUsageReading::Drift("agy usage output is not a JSON object".into());
    };

    // Zero-turn check runs BEFORE status check (even an error that spent a model turn must trip!).
    match check_zero_turn_counters(&obj) {
        Err(why) => return AgyUsageReading::Drift(why),
        Ok(Some(counters)) => return AgyUsageReading::Turned(counters),
        Ok(None) => {}
    }

    match (obj.get("status").and_then(Value::as_str), exit_code) {
        (Some("SUCCESS"), Some(0)) => {}
        (Some("ERROR"), _) => {
            let msg = obj
                .get("error")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("agy usage command failed with no message");
            return AgyUsageReading::Failed(msg.to_owned());
        }
        (Some("SUCCESS"), code) => {
            return AgyUsageReading::Failed(format!("agy usage command exited with {code:?}"));
        }
        (status, _) => {
            return AgyUsageReading::Drift(format!("unknown agy usage status {status:?}"));
        }
    }

    let Some(command) = obj.get("command").and_then(Value::as_object) else {
        return AgyUsageReading::Drift("missing command object".into());
    };
    if command.get("name").and_then(Value::as_str) != Some("usage") {
        return AgyUsageReading::Drift("command.name is not \"usage\"".into());
    }
    let Some(groups) = command
        .get("data")
        .and_then(|d| d.get("groups"))
        .and_then(Value::as_array)
    else {
        return AgyUsageReading::Drift("command.data.groups is not an array".into());
    };

    let mut out_groups = Vec::new();
    let mut unparseable = Vec::new();

    for group in groups.iter().take(16) {
        let raw_name = group["name"].as_str().unwrap_or_default();
        let Some(buckets) = group["buckets"].as_array() else {
            unparseable.push(format!("group {raw_name:?}: buckets is not an array"));
            continue;
        };

        // Derive stable group key from consistent bucket id prefix (`gemini-5h` -> `gemini`, `3p-5h` -> `3p`).
        let keys: Vec<&str> = buckets
            .iter()
            .filter_map(|b| b["id"].as_str()?.split_once('-').map(|(k, _)| k))
            .collect();
        let Some(&key) = keys.first().filter(|&&k| !k.is_empty() && keys.iter().all(|&o| o == k))
        else {
            unparseable.push(format!("group {raw_name:?}: no single bucket id prefix"));
            continue;
        };

        let mut windows = Vec::new();
        for b in buckets.iter().take(16) {
            match parse_bucket(b, observed_ms) {
                Ok(w) => {
                    if !windows.iter().any(|existing: &RuntimeQuotaWindow| existing.window == w.window) {
                        windows.push(w);
                    }
                }
                Err(why) => unparseable.push(why),
            }
        }

        if !windows.is_empty() {
            out_groups.push(RuntimeQuotaGroup {
                key: key.to_owned(),
                label: Some(normalize_group_label(key, raw_name)),
                windows,
            });
        }
    }

    AgyUsageReading::Landed {
        quota_groups: out_groups,
        unparseable,
    }
}

/// Executes official `agy usage --json` with:
/// - `AGY_CLI_DISABLE_AUTO_UPDATE=true`
/// - 30s timeout
/// - 180s manual cooldown gate
/// - Persistent zero-turn `usage_turned` circuit breaker per `agy` version
/// - Retention of last good `quotaGroups` across transient CLI errors
pub async fn fetch_agy_quota(
    binary: &Path,
    agy_version: &str,
    usage_store: &UsageStore,
    manual: bool,
    now_ms: Option<i64>,
) -> AgyQuotaOutcome {
    let now = now_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
    let cached_groups = usage_store
        .load_quota(RuntimeId::Agy)
        .ok()
        .flatten()
        .map(|c| c.quota_groups)
        .unwrap_or_default();

    // 1. Version check for `agy usage --json`.
    if !agy_usage_version_is_supported(agy_version) {
        let error = format!(
            "agy version {agy_version} is below minimum {AGY_USAGE_MINIMUM_VERSION} for `agy usage --json`"
        );
        let _ = usage_store.record_quota_error(RuntimeId::Agy, &error, now);
        return AgyQuotaOutcome::ErrorRetainedCache {
            error,
            cached_groups,
        };
    }

    // 2. Zero-turn circuit breaker gate.
    if let Ok(Some(tripped)) = usage_store.agy_circuit_breaker(agy_version) {
        return AgyQuotaOutcome::CircuitBreakerTripped {
            agy_version: tripped.agy_version,
            counters_json: tripped.counters_json,
            cached_groups,
        };
    }

    // 3. 180-second manual refresh cooldown gate (checked before spawning CLI;
    //    cooldown timestamp is only recorded after a completed CLI response so transient
    //    spawn/timeout errors never lock the user out of retrying).
    if manual {
        if let Ok(Some(last_ms)) = usage_store.last_manual_refresh_ms(RuntimeId::Agy) {
            let elapsed_secs = (now - last_ms) / 1000;
            if elapsed_secs >= 0 && elapsed_secs < AGY_MANUAL_COOLDOWN_SECS {
                return AgyQuotaOutcome::Cooldown {
                    retry_after_secs: AGY_MANUAL_COOLDOWN_SECS - elapsed_secs,
                    cached_groups,
                };
            }
        }
    }

    // 4. Execute official `agy usage --json` with 30s timeout and auto-update disabled.
    let env = agy_launch_env();
    let mut cmd = Command::new(binary);
    cmd.args(["usage", "--json"])
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let output = match tokio::time::timeout(
        Duration::from_secs(AGY_USAGE_TIMEOUT_SECS),
        cmd.output(),
    )
    .await
    {
        Ok(Ok(out)) => out,
        Ok(Err(err)) => {
            let msg = format!("failed to spawn `agy usage --json`: {err}");
            let _ = usage_store.record_quota_error(RuntimeId::Agy, &msg, now);
            return AgyQuotaOutcome::ErrorRetainedCache {
                error: msg,
                cached_groups,
            };
        }
        Err(_) => {
            let msg = format!("`agy usage --json` timed out after {AGY_USAGE_TIMEOUT_SECS}s");
            let _ = usage_store.record_quota_error(RuntimeId::Agy, &msg, now);
            return AgyQuotaOutcome::ErrorRetainedCache {
                error: msg,
                cached_groups,
            };
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let reading = parse_agy_usage_output(&stdout, output.status.code(), now);
    let outcome = apply_agy_usage_reading(agy_version, reading, usage_store, now);
    if manual && matches!(outcome, AgyQuotaOutcome::Fresh { .. } | AgyQuotaOutcome::Turned { .. }) {
        let _ = usage_store.record_manual_refresh_ms(RuntimeId::Agy, now);
    }
    outcome
}

/// Applies a parsed `AgyUsageReading` to `UsageStore`, enforcing circuit breaker & cache retention.
pub fn apply_agy_usage_reading(
    agy_version: &str,
    reading: AgyUsageReading,
    usage_store: &UsageStore,
    observed_ms: i64,
) -> AgyQuotaOutcome {
    let cached_groups = usage_store
        .load_quota(RuntimeId::Agy)
        .ok()
        .flatten()
        .map(|c| c.quota_groups)
        .unwrap_or_default();

    match reading {
        AgyUsageReading::Landed {
            quota_groups,
            unparseable,
        } => {
            if !quota_groups.is_empty() {
                let _ = usage_store.save_quota_good(
                    RuntimeId::Agy,
                    "agy_active",
                    &quota_groups,
                    observed_ms,
                );
            }
            AgyQuotaOutcome::Fresh {
                quota_groups,
                unparseable,
                observed_at: observed_ms,
            }
        }
        AgyUsageReading::Turned(counters) => {
            let counters_json = counters.to_string();
            warn!(
                agy_version = %agy_version,
                counters = %counters_json,
                "CRITICAL: agy usage reported non-zero turn counters; tripping circuit breaker!"
            );
            let _ = usage_store.trip_agy_circuit_breaker(agy_version, &counters_json, observed_ms);
            let _ = usage_store.record_quota_error(
                RuntimeId::Agy,
                &format!("usage_turned on agy {agy_version}"),
                observed_ms,
            );
            AgyQuotaOutcome::Turned {
                agy_version: agy_version.to_owned(),
                counters,
                cached_groups,
            }
        }
        AgyUsageReading::Failed(error) | AgyUsageReading::Drift(error) => {
            let _ = usage_store.record_quota_error(RuntimeId::Agy, &error, observed_ms);
            AgyQuotaOutcome::ErrorRetainedCache {
                error,
                cached_groups,
            }
        }
    }
}

// ---------------------------------------------------------------------------
// `agy acp` JSON-RPC 2.0 Adapter Driver (Interactive Permissions, Forms, Tools)
// ---------------------------------------------------------------------------

const AGY_QUESTION_TOOL: &str = "ask_question";
const ACP_FORM_MAX_QUESTIONS: usize = 4;
const ACP_FORM_MAX_OPTIONS: usize = 16;

#[derive(Debug, Clone)]
pub struct ParsedAcpFormQuestion {
    pub id: String,
    pub other_id: Option<String>,
    pub prompt: String,
    pub multi_select: bool,
    pub allow_other: bool,
    /// `(const_value, display_label)`
    pub options: Vec<(String, String)>,
}

#[derive(Debug, Clone)]
pub struct ParsedAcpForm {
    pub questions: Vec<ParsedAcpFormQuestion>,
}

impl ParsedAcpForm {
    pub fn to_question_defs(&self) -> Vec<QuestionDef> {
        self.questions
            .iter()
            .map(|q| QuestionDef {
                id: q.id.clone(),
                header: None,
                prompt: q.prompt.clone(),
                multi_select: q.multi_select,
                allow_other: q.allow_other,
                options: q
                    .options
                    .iter()
                    .map(|(_, label)| QuestionOptionDef {
                        label: label.clone(),
                        description: None,
                        recommended: false,
                        preview: None,
                    })
                    .collect(),
            })
            .collect()
    }

    /// Formats resolved Bosun answers into ACP `elicitation/create` `accept` `content`,
    /// mapping displayed option labels back to their schema `const` values (matching
    /// `formContent` in `apps/bosund/src/adapters/acp/elicitation.ts`).
    pub fn build_accept_content(
        &self,
        answer: &BTreeMap<String, QuestionAnswerEntry>,
    ) -> Map<String, Value> {
        let mut content = Map::new();
        for q in &self.questions {
            let Some(entry) = answer.get(&q.id) else {
                continue;
            };
            if !entry.selected.is_empty() {
                let const_vals: Vec<String> = q
                    .options
                    .iter()
                    .filter(|(_, label)| entry.selected.contains(label))
                    .map(|(const_val, _)| const_val.clone())
                    .collect();
                if !const_vals.is_empty() {
                    if q.multi_select {
                        content.insert(q.id.clone(), json!(const_vals));
                    } else {
                        content.insert(q.id.clone(), json!(const_vals[0]));
                    }
                }
            }
            if let Some(ref other) = entry.other {
                if !other.trim().is_empty() {
                    let target_key = q.other_id.as_ref().unwrap_or(&q.id);
                    content.insert(target_key.clone(), json!(other));
                }
            }
        }
        content
    }
}

fn parse_agy_form_key(name: &str) -> Option<(usize, bool)> {
    let rest = name.strip_prefix('q')?;
    let (digits, other) = if let Some(prefix) = rest.strip_suffix("_other") {
        (prefix, true)
    } else {
        (rest, false)
    };
    if digits.is_empty() || digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let idx = digits.parse::<usize>().ok()?;
    (idx >= 1).then_some((idx, other))
}

fn parse_acp_choice_options(raw: Option<&Value>) -> Option<Vec<(String, String)>> {
    let arr = raw?.as_array()?;
    if arr.is_empty() || arr.len() > ACP_FORM_MAX_OPTIONS {
        return None;
    }
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let obj = entry.as_object()?;
        let const_val = obj
            .get("const")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())?;
        let title = obj
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())?;
        if out.iter().any(|(c, l)| c == const_val || l == title) {
            return None;
        }
        out.push((const_val.to_owned(), title.to_owned()));
    }
    Some(out)
}

fn form_contains_secret_cue(params: &Value, form: &ParsedAcpForm) -> bool {
    if is_native_secret_prompt(params) {
        return true;
    }
    if let Some(msg) = params.get("message").and_then(Value::as_str) {
        if is_secret_text_heuristic(msg) {
            return true;
        }
    }
    for q in &form.questions {
        if is_secret_text_heuristic(&q.prompt) {
            return true;
        }
        if q.options.iter().any(|(_, l)| is_secret_text_heuristic(l)) {
            return true;
        }
    }
    false
}

/// Parses ACP `elicitation/create` params (`mode == "form"`) into a structured `ParsedAcpForm`.
/// Supports Agy's `q<N>` / `q<N>_other` grammar (`oneOf` / `items.anyOf` with `{ const, title }`)
/// as well as simple flat string/enum schema properties.
pub fn parse_acp_elicitation_form(params: &Value) -> Option<ParsedAcpForm> {
    if params.get("mode").and_then(Value::as_str) != Some("form") {
        return None;
    }
    let schema = params.get("requestedSchema")?.as_object()?;
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        return None;
    }
    let props = schema.get("properties")?.as_object()?;
    if props.is_empty() {
        return None;
    }

    let message = params
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();

    // First try Agy's canonical indexed `q<N>` + `q<N>_other` grammar.
    let mut pairs: BTreeMap<usize, (Option<(String, &Value)>, Option<(String, &Value)>)> =
        BTreeMap::new();
    let mut all_agy_keys = true;
    for (name, field) in props {
        if let Some((idx, is_other)) = parse_agy_form_key(name) {
            let slot = pairs.entry(idx).or_insert((None, None));
            if is_other {
                if slot.1.is_some() {
                    all_agy_keys = false;
                    break;
                }
                slot.1 = Some((name.clone(), field));
            } else {
                if slot.0.is_some() {
                    all_agy_keys = false;
                    break;
                }
                slot.0 = Some((name.clone(), field));
            }
        } else {
            all_agy_keys = false;
            break;
        }
    }

    let mut questions = Vec::new();
    let mut titles = Vec::new();

    if all_agy_keys && !pairs.is_empty() {
        for idx in 1..=pairs.len() {
            let (choice_opt, other_opt) = pairs.get(&idx)?;
            let (choice_name, choice_val) = choice_opt.as_ref()?;
            let field_obj = choice_val.as_object()?;
            let title = field_obj
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())?
                .to_owned();
            let field_type = field_obj.get("type").and_then(Value::as_str)?;
            let (multi_select, options) = if field_type == "array" {
                let any_of = field_obj.get("items").and_then(|i| i.get("anyOf"));
                (true, parse_acp_choice_options(any_of)?)
            } else if field_type == "string" {
                if let Some(one_of) = field_obj.get("oneOf") {
                    (false, parse_acp_choice_options(Some(one_of))?)
                } else {
                    (false, Vec::new())
                }
            } else {
                return None;
            };
            let other_id = other_opt.as_ref().map(|(n, _)| n.clone());
            titles.push(title.clone());
            questions.push(ParsedAcpFormQuestion {
                id: choice_name.clone(),
                other_id,
                prompt: title,
                multi_select,
                allow_other: true,
                options,
            });
        }
    } else {
        // Fallback for flat JSON-schema properties (string / enum / oneOf / array).
        for (name, field_val) in props {
            let field_obj = field_val.as_object()?;
            let title = field_obj
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(name)
                .to_owned();
            let field_type = field_obj.get("type").and_then(Value::as_str).unwrap_or("string");
            let (multi_select, options) = if field_type == "array" {
                let opts = parse_acp_choice_options(
                    field_obj.get("items").and_then(|i| i.get("anyOf")),
                )
                .unwrap_or_default();
                (true, opts)
            } else if let Some(opts) = parse_acp_choice_options(field_obj.get("oneOf")) {
                (false, opts)
            } else if let Some(enum_arr) = field_obj.get("enum").and_then(Value::as_array) {
                let opts = enum_arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|s| (s.to_owned(), s.to_owned()))
                    .collect();
                (false, opts)
            } else {
                (false, Vec::new())
            };
            titles.push(title.clone());
            questions.push(ParsedAcpFormQuestion {
                id: name.clone(),
                other_id: None,
                prompt: title,
                multi_select,
                allow_other: true,
                options,
            });
        }
    }

    if questions.is_empty() || questions.len() > ACP_FORM_MAX_QUESTIONS {
        return None;
    }
    if !message.is_empty() && !titles.iter().any(|t| t == message) {
        questions[0].prompt = format!("{message}\n\n{}", questions[0].prompt);
    }

    Some(ParsedAcpForm { questions })
}

fn extract_acp_tool_diff(content: Option<&Value>, cwd: &Path) -> Option<String> {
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

fn map_acp_tool_kind(raw_kind: Option<&str>) -> &'static str {
    match raw_kind {
        Some("execute") => "command",
        Some("edit") => "file_change",
        _ => "tool",
    }
}

fn extract_acp_tool_output(call: &Value) -> Value {
    if let Some(raw_out) = call.get("rawOutput") {
        if !raw_out.is_null() {
            return raw_out.clone();
        }
    }
    if let Some(arr) = call.get("content").and_then(Value::as_array) {
        let mut texts = Vec::new();
        let mut image_blocks = Vec::new();
        for entry in arr {
            let block = entry.get("content").unwrap_or(entry);
            if matches!(
                block.get("type").and_then(Value::as_str),
                Some("image" | "output_image")
            ) {
                image_blocks.push(block.clone());
                continue;
            }
            if let Some(t) = block
                .get("text")
                .or_else(|| entry.get("text"))
                .and_then(Value::as_str)
            {
                if !t.is_empty() {
                    texts.push(t.to_owned());
                }
            }
        }
        if !image_blocks.is_empty() {
            let mut combined = image_blocks;
            if !texts.is_empty() {
                combined.push(json!({ "type": "text", "text": texts.join("\n") }));
            }
            return Value::Array(combined);
        }
        if !texts.is_empty() {
            return Value::String(texts.join("\n"));
        }
    }
    Value::Null
}

fn merge_acp_tool_call(existing: Option<&Value>, update: &Value) -> Value {
    let mut merged = existing
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(obj) = update.as_object() {
        for (k, v) in obj {
            if k != "sessionUpdate" {
                merged.insert(k.clone(), v.clone());
            }
        }
    }
    Value::Object(merged)
}

fn find_allow_once_option_id(params: &Value) -> Option<String> {
    // Compliance: ONLY ever select `allow_once`. Never `allow_always` or `reject_always`.
    params["options"].as_array()?.iter().find_map(|opt| {
        (opt["kind"].as_str() == Some("allow_once"))
            .then(|| {
                opt["optionId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .flatten()
    })
}

fn acp_permission_has_meta(params: &Value) -> bool {
    if params.as_object().is_some_and(|o| o.contains_key("_meta")) {
        return true;
    }
    params["options"].as_array().is_some_and(|opts| {
        opts.iter()
            .any(|opt| opt.as_object().is_some_and(|o| o.contains_key("_meta")))
    })
}

fn acp_cancelled_permission_reply(id: &Value) -> Value {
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

fn build_acp_policy_and_binding(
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
    let raw_name = merged_call
        .get("name")
        .or_else(|| merged_call.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("agy_tool");
    let raw_kind = merged_call.get("kind").and_then(Value::as_str);
    let raw_input = merged_call.get("rawInput").cloned().unwrap_or(Value::Null);

    let (mut policy_action, approval_type, tool_label, summary, mut detail) =
        if raw_kind == Some("execute") || raw_name == "run_command" {
            let cmd = raw_input
                .get("CommandLine")
                .or_else(|| raw_input.get("command"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let pa = ApprovalPolicyAction {
                kind: Some(ActionKind::Command),
                tool: "Bash".to_owned(),
                shell_segments: parse_shell_command_segments(cmd),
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
            });
            (pa, ApprovalType::Command, "Bash".to_owned(), summary, detail)
        } else if raw_kind == Some("edit")
            || matches!(raw_name, "edit_file" | "write_file")
        {
            let raw_path = raw_input
                .get("Path")
                .or_else(|| raw_input.get("path"))
                .or_else(|| merged_call.pointer("/content/0/path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let cls = classify_approval_path(project_root, raw_path);
            let is_create =
                raw_name == "write_file" && !raw_path.is_empty() && !Path::new(raw_path).exists();
            let rule_tool = if is_create { "Write" } else { "Edit" };
            let action_kind = if is_create {
                ActionKind::Create
            } else {
                ActionKind::Edit
            };
            let diff = extract_acp_tool_diff(merged_call.get("content"), cwd);
            let pa = ApprovalPolicyAction {
                kind: Some(action_kind),
                tool: rule_tool.to_owned(),
                paths: cls.canonical.into_iter().collect(),
                lexical_paths: cls.lexical.into_iter().collect(),
                outside_project: cls.outside_project,
                path_targets_unknown: !cls.resolved,
                protected_edit: cls.protected_path || cls.regular_file_or_new != Some(true),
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
            let raw_path = raw_input
                .get("Path")
                .or_else(|| raw_input.get("path"))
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
        "server": "agy",
        "name": raw_name,
        "cwd": cwd_str,
        "input": merged_call,
    });
    let exact_key = compute_exact_action_key(
        project_id,
        Some(&cwd_str),
        Some("agy"),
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

async fn write_acp_reply(stdin: &Arc<Mutex<ChildStdin>>, payload: &Value) {
    let mut s = stdin.lock().await;
    let _ = s.write_all(format!("{payload}\n").as_bytes()).await;
    let _ = s.flush().await;
}

#[derive(Default)]
struct AgyHooks {
    interaction_ctx: Option<RuntimeInteractionCtx>,
    extras: RuntimeSessionExtras,
    mode_override: Option<PermissionMode>,
    attachments: Vec<PathBuf>,
}

#[allow(clippy::too_many_arguments)]
async fn handle_acp_permission_request(
    req_id: Value,
    params: Value,
    thread_id: String,
    cwd: PathBuf,
    fallback_mode: PermissionMode,
    runtime_gen: String,
    stdin: Arc<Mutex<ChildStdin>>,
    active_events_tx: Arc<Mutex<Option<mpsc::UnboundedSender<TurnEvent>>>>,
    hooks: Arc<StdMutex<AgyHooks>>,
    tools: Arc<Mutex<HashMap<String, Value>>>,
) {
    // Compliance: never grant `ask_question` or requests carrying unshown `_meta`.
    let tool_call = params.get("toolCall").cloned().unwrap_or(Value::Null);
    let tool_call_id = tool_call
        .get("toolCallId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let merged = {
        let mut map = tools.lock().await;
        if let Some(ref tid) = tool_call_id {
            let next = merge_acp_tool_call(map.get(tid), &tool_call);
            map.insert(tid.clone(), next.clone());
            next
        } else {
            tool_call
        }
    };

    if merged.get("name").and_then(Value::as_str) == Some(AGY_QUESTION_TOOL)
        || acp_permission_has_meta(&params)
    {
        write_acp_reply(&stdin, &acp_cancelled_permission_reply(&req_id)).await;
        return;
    }

    let Some(allow_once_id) = find_allow_once_option_id(&params) else {
        // Never fall back to `allow_always`! Fail closed with `cancelled`.
        write_acp_reply(&stdin, &acp_cancelled_permission_reply(&req_id)).await;
        return;
    };

    let (interaction_ctx, mode_override) = {
        let g = hooks.lock().unwrap_or_else(|e| e.into_inner());
        (g.interaction_ctx.clone(), g.mode_override)
    };
    let effective_fallback = mode_override.unwrap_or(fallback_mode);

    let Some(ctx) = interaction_ctx else {
        let reply = build_acp_permission_reply(&req_id, &params, effective_fallback);
        write_acp_reply(&stdin, &reply).await;
        return;
    };

    let project_root = ctx.project_root.clone().unwrap_or_else(|| cwd.clone());
    let (policy_action, approval_type, tool_label, action, summary, mut detail, exact_key) =
        build_acp_policy_and_binding(&merged, &cwd, &project_root, ctx.project_id.as_deref());

    let eval_ctx = PolicyEvalContext {
        project: ctx.project_id.clone(),
        thread: Some(thread_id.clone()),
        runtime_gen: Some(runtime_gen.clone()),
    };
    let effective_mode = ctx.permissions.thread_mode(&thread_id).unwrap_or(ctx.mode);

    match ctx
        .permissions
        .evaluate(effective_mode, &policy_action, &eval_ctx)
    {
        RuleEffect::Allow => {
            write_acp_reply(
                &stdin,
                &acp_allow_once_permission_reply(&req_id, &allow_once_id),
            )
            .await;
        }
        RuleEffect::Deny => {
            write_acp_reply(&stdin, &acp_cancelled_permission_reply(&req_id)).await;
        }
        RuleEffect::Ask => {
            let apr_id = new_interaction_id("apr");
            let item_id = new_interaction_id("itm");
            // Compliance: Agy ONLY offers one-time approval (`allow_once`) or cancel/decline,
            // never session/always persistence (`allow_always`).
            let choices = vec![
                ApprovalChoice::ApproveOnce,
                ApprovalChoice::Decline,
                ApprovalChoice::Cancel,
            ];
            let scopes = vec![ApprovalScope::Once];
            let native = json!({
                "provider": "agy",
                "thread": thread_id,
                "item": tool_call_id,
                "requestId": req_id,
            });
            let details = PendingApprovalDetails {
                item_id: item_id.clone(),
                run_id: None,
                approval_type,
                action_kind: policy_action.kind,
                tool: Some(tool_label.clone()),
                action,
                choices: choices.clone(),
                scopes: scopes.clone(),
                native,
                runtime_gen: runtime_gen.clone(),
                project: ctx.project_id.clone(),
                workspace: Some(cwd.to_string_lossy().into_owned()),
                runtime: Some("agy".to_owned()),
                reason: None,
                title: merged
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                cwd: Some(cwd.to_string_lossy().into_owned()),
                path: None,
                command: None,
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
                obj.insert("scopes".to_owned(), json!(["once"]));
            }

            let rx = ctx.broker.register_approval(
                thread_id,
                apr_id.clone(),
                bind.clone(),
                details,
            );
            let events_tx = active_events_tx.lock().await.clone();
            if let Some(ref tx) = events_tx {
                let _ = tx.send(TurnEvent::ApprovalRequested {
                    item_id: item_id.clone(),
                    request_id: apr_id.clone(),
                    bind,
                    approval_type: approval_type.as_str().to_owned(),
                    tool: tool_label,
                    summary,
                    detail,
                });
            }

            let reply = match rx.await {
                Ok(res) if res.decision == ApprovalChoice::ApproveOnce && !res.cancelled => {
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::ApprovalResolved {
                            item_id,
                            request_id: apr_id,
                            decision: "approve_once".to_owned(),
                        });
                    }
                    acp_allow_once_permission_reply(&req_id, &allow_once_id)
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
                    acp_cancelled_permission_reply(&req_id)
                }
                Err(_) => {
                    if let Some(ref tx) = events_tx {
                        let _ = tx.send(TurnEvent::ApprovalResolved {
                            item_id,
                            request_id: apr_id,
                            decision: "cancel".to_owned(),
                        });
                    }
                    acp_cancelled_permission_reply(&req_id)
                }
            };
            write_acp_reply(&stdin, &reply).await;
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_acp_elicitation_request(
    req_id: Value,
    params: Value,
    thread_id: String,
    runtime_gen: String,
    stdin: Arc<Mutex<ChildStdin>>,
    active_events_tx: Arc<Mutex<Option<mpsc::UnboundedSender<TurnEvent>>>>,
    hooks: Arc<StdMutex<AgyHooks>>,
) {
    let Some(form) = parse_acp_elicitation_form(&params) else {
        write_acp_reply(
            &stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "action": "cancel" }
            }),
        )
        .await;
        return;
    };

    if form_contains_secret_cue(&params, &form) {
        write_acp_reply(
            &stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "action": "decline" }
            }),
        )
        .await;
        return;
    }

    let interaction_ctx = {
        let g = hooks.lock().unwrap_or_else(|e| e.into_inner());
        g.interaction_ctx.clone()
    };
    let Some(ctx) = interaction_ctx else {
        write_acp_reply(
            &stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "action": "decline" }
            }),
        )
        .await;
        return;
    };

    let questions = form.to_question_defs();
    let questions_val = serde_json::to_value(&questions).unwrap_or_else(|_| json!([]));
    let q_req_id = new_interaction_id("qst");
    let item_id = new_interaction_id("itm");
    let bind = compute_question_bind(&q_req_id, &questions_val, &runtime_gen)
        .unwrap_or_else(|_| sha256_b64u(&q_req_id));

    let rx = ctx.broker.register_question(
        thread_id,
        item_id.clone(),
        q_req_id.clone(),
        bind.clone(),
        questions,
        true,
    );

    let events_tx = active_events_tx.lock().await.clone();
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
            let content = form.build_accept_content(&res.answer);
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "action": "accept", "content": Value::Object(content) }
            })
        }
        Ok(res) if res.decline => {
            if let Some(ref tx) = events_tx {
                let _ = tx.send(TurnEvent::QuestionResolved {
                    item_id,
                    request_id: q_req_id,
                    declined: true,
                });
            }
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "action": "decline" }
            })
        }
        _ => {
            if let Some(ref tx) = events_tx {
                let _ = tx.send(TurnEvent::QuestionResolved {
                    item_id,
                    request_id: q_req_id,
                    declined: true,
                });
            }
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "action": "cancel" }
            })
        }
    };
    write_acp_reply(&stdin, &reply).await;
}

struct AcpProcess {
    group: StdMutex<AgentGroupGuard>,
    child: Mutex<Child>,
    stdin: Arc<Mutex<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, AdapterError>>>>>,
    active_events_tx: Arc<Mutex<Option<mpsc::UnboundedSender<TurnEvent>>>>,
    next_id: AtomicU64,
    last_activity_ms: Arc<AtomicU64>,
    alive: Arc<AtomicBool>,
    reader_task: tokio::task::JoinHandle<()>,
}

impl AcpProcess {
    async fn spawn(
        binary: &Path,
        cwd: &Path,
        thread_id: String,
        fallback_mode: PermissionMode,
        hooks: Arc<StdMutex<AgyHooks>>,
        group: &AgentGroup,
    ) -> Result<Self, AdapterError> {
        let extra_env = {
            let g = hooks.lock().unwrap_or_else(|e| e.into_inner());
            g.extras.extra_env.clone()
        };
        let env = agy_launch_env_with_extra(&extra_env);
        let mut cmd = Command::new(binary);
        // Official ACP invocation ONLY: never pass `--dangerously-skip-permissions`, `--sandbox`, etc.
        cmd.arg("acp")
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
            .map_err(|e| AdapterError::Io(RuntimeId::Agy, e))?;
        let group = StdMutex::new(group.track(&child));
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AdapterError::Unavailable(RuntimeId::Agy, "missing stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AdapterError::Unavailable(RuntimeId::Agy, "missing stdout".into()))?;

        let stdin = Arc::new(Mutex::new(stdin));
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, AdapterError>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let active_events_tx: Arc<Mutex<Option<mpsc::UnboundedSender<TurnEvent>>>> =
            Arc::new(Mutex::new(None));
        let alive = Arc::new(AtomicBool::new(true));
        let last_activity_ms = Arc::new(AtomicU64::new(
            chrono::Utc::now().timestamp_millis().max(0) as u64,
        ));
        let tools: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
        let started_tools: Arc<Mutex<std::collections::HashSet<String>>> =
            Arc::new(Mutex::new(std::collections::HashSet::new()));
        let runtime_gen = new_interaction_id("gen");

        let reader_pending = Arc::clone(&pending);
        let reader_events = Arc::clone(&active_events_tx);
        let reader_stdin = Arc::clone(&stdin);
        let reader_alive = Arc::clone(&alive);
        let reader_activity = Arc::clone(&last_activity_ms);
        let reader_hooks = Arc::clone(&hooks);
        let reader_tools = Arc::clone(&tools);
        let reader_started = Arc::clone(&started_tools);
        let reader_cwd = cwd.to_path_buf();

        let reader_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(frame) = serde_json::from_str::<Value>(&line) else {
                    debug!("ignoring non-JSON line from agy acp");
                    continue;
                };
                reader_activity.store(
                    chrono::Utc::now().timestamp_millis().max(0) as u64,
                    Ordering::SeqCst,
                );

                // 1. JSON-RPC response to our outgoing request
                if frame.get("method").is_none() {
                    if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                        if let Some(tx) = reader_pending.lock().await.remove(&id) {
                            if let Some(err) = frame.get("error") {
                                let msg = err["message"]
                                    .as_str()
                                    .unwrap_or("ACP error")
                                    .to_owned();
                                let _ = tx.send(Err(AdapterError::Rejected(RuntimeId::Agy, msg)));
                            } else {
                                let _ = tx
                                    .send(Ok(frame.get("result").cloned().unwrap_or(Value::Null)));
                            }
                        }
                    }
                    continue;
                }

                // 2. Incoming notification or agent-to-client request
                let method = frame["method"].as_str().unwrap_or_default();
                let params = frame.get("params").cloned().unwrap_or(Value::Null);
                let req_id = frame.get("id").cloned();

                match method {
                    "session/update" => {
                        let update = params.get("update").unwrap_or(&params);
                        let kind = update["sessionUpdate"].as_str().unwrap_or_default();
                        if kind == "tool_call" || kind == "tool_call_update" {
                            if let Some(call_id) = update
                                .get("toolCallId")
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                            {
                                let merged = {
                                    let mut map = reader_tools.lock().await;
                                    let next = merge_acp_tool_call(map.get(&call_id), update);
                                    map.insert(call_id.clone(), next.clone());
                                    next
                                };
                                let status = merged.get("status").and_then(Value::as_str);
                                let terminal = matches!(status, Some("completed" | "failed"));
                                let name = merged
                                    .get("name")
                                    .or_else(|| merged.get("title"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_owned();
                                let tool_kind =
                                    map_acp_tool_kind(merged.get("kind").and_then(Value::as_str))
                                        .to_owned();
                                let first_seen = reader_started.lock().await.insert(call_id.clone());

                                if let Some(tx) = reader_events.lock().await.as_ref() {
                                    if first_seen {
                                        let input = merged
                                            .get("rawInput")
                                            .or_else(|| merged.get("args"))
                                            .cloned()
                                            .unwrap_or(Value::Null);
                                        let _ = tx.send(TurnEvent::ToolCallStarted {
                                            call_id: call_id.clone(),
                                            name: name.clone(),
                                            kind: tool_kind,
                                            input,
                                        });
                                    } else if !terminal {
                                        if let Some(progress) = update
                                            .get("message")
                                            .or_else(|| update.get("progress"))
                                            .or_else(|| update.get("statusText"))
                                            .or_else(|| update.get("title"))
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .filter(|s| !s.is_empty())
                                        {
                                            let _ = tx.send(TurnEvent::ToolCallProgress {
                                                call_id: call_id.clone(),
                                                message: progress.to_owned(),
                                            });
                                        }
                                    }
                                    if terminal {
                                        let diff = extract_acp_tool_diff(
                                            merged.get("content"),
                                            &reader_cwd,
                                        );
                                        let output = extract_acp_tool_output(&merged);
                                        let _ = tx.send(TurnEvent::ToolCallCompleted {
                                            call_id: call_id.clone(),
                                            name,
                                            output,
                                            is_error: status == Some("failed"),
                                            diff,
                                        });
                                        reader_tools.lock().await.remove(&call_id);
                                        reader_started.lock().await.remove(&call_id);
                                    }
                                }
                            }
                        } else {
                            let events = parse_acp_session_updates(&params);
                            if !events.is_empty() {
                                if let Some(tx) = reader_events.lock().await.as_ref() {
                                    for ev in events {
                                        let _ = tx.send(ev);
                                    }
                                }
                            }
                        }
                    }
                    "session/request_permission" => {
                        if let Some(id) = req_id {
                            tokio::spawn(handle_acp_permission_request(
                                id,
                                params,
                                thread_id.clone(),
                                reader_cwd.clone(),
                                fallback_mode,
                                runtime_gen.clone(),
                                Arc::clone(&reader_stdin),
                                Arc::clone(&reader_events),
                                Arc::clone(&reader_hooks),
                                Arc::clone(&reader_tools),
                            ));
                        }
                    }
                    "elicitation/create" => {
                        if let Some(id) = req_id {
                            tokio::spawn(handle_acp_elicitation_request(
                                id,
                                params,
                                thread_id.clone(),
                                runtime_gen.clone(),
                                Arc::clone(&reader_stdin),
                                Arc::clone(&reader_events),
                                Arc::clone(&reader_hooks),
                            ));
                        }
                    }
                    _ => {
                        // Refuse unsupported agent->client requests cleanly per ACP v1 table.
                        if let Some(id) = req_id {
                            let refusal = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32601, "message": "Method not supported by bosund" }
                            });
                            write_acp_reply(&reader_stdin, &refusal).await;
                        }
                    }
                }
            }

            reader_alive.store(false, Ordering::SeqCst);
            let mut map = reader_pending.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err(AdapterError::Protocol(
                    RuntimeId::Agy,
                    "agy acp stdout closed".into(),
                )));
            }
        });

        Ok(Self {
            group,
            child: Mutex::new(child),
            stdin,
            pending,
            active_events_tx,
            next_id: AtomicU64::new(1),
            last_activity_ms,
            alive,
            reader_task,
        })
    }

    async fn send_request_wire(
        &self,
        method: &str,
        params: Value,
    ) -> Result<oneshot::Receiver<Result<Value, AdapterError>>, AdapterError> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(AdapterError::Unavailable(
                RuntimeId::Agy,
                "agy acp process is not alive".into(),
            ));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        {
            let mut stdin = self.stdin.lock().await;
            stdin
                .write_all(format!("{payload}\n").as_bytes())
                .await
                .map_err(|e| AdapterError::Io(RuntimeId::Agy, e))?;
            stdin
                .flush()
                .await
                .map_err(|e| AdapterError::Io(RuntimeId::Agy, e))?;
        }
        Ok(rx)
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, AdapterError> {
        let rx = self.send_request_wire(method, params).await?;
        tokio::time::timeout(Duration::from_secs(600), rx)
            .await
            .map_err(|_| AdapterError::Timeout(RuntimeId::Agy, format!("ACP {method} timed out")))?
            .map_err(|_| {
                AdapterError::Protocol(RuntimeId::Agy, format!("ACP {method} channel dropped"))
            })?
    }

    /// Activity-aware wait for long-running `session/prompt` turns: resets the 10-minute idle
    /// deadline on every incoming `session/update`, permission, or elicitation frame (up to 4h total).
    async fn request_prompt(&self, params: Value) -> Result<Value, AdapterError> {
        const IDLE_TIMEOUT_MS: u64 = 600_000;
        const MAX_TURN_DURATION: Duration = Duration::from_secs(4 * 3600);
        let mut rx = self.send_request_wire("session/prompt", params).await?;
        let started = std::time::Instant::now();
        self.last_activity_ms.store(
            chrono::Utc::now().timestamp_millis().max(0) as u64,
            Ordering::SeqCst,
        );
        loop {
            match tokio::time::timeout(Duration::from_secs(30), &mut rx).await {
                Ok(res) => {
                    return res.map_err(|_| {
                        AdapterError::Protocol(
                            RuntimeId::Agy,
                            "ACP session/prompt channel dropped".to_owned(),
                        )
                    })?;
                }
                Err(_) => {
                    let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
                    let last = self.last_activity_ms.load(Ordering::SeqCst);
                    if started.elapsed() >= MAX_TURN_DURATION
                        || now_ms.saturating_sub(last) >= IDLE_TIMEOUT_MS
                    {
                        return Err(AdapterError::Timeout(
                            RuntimeId::Agy,
                            "ACP session/prompt timed out due to inactivity".to_owned(),
                        ));
                    }
                }
            }
        }
    }

    async fn shutdown(&self) -> Result<(), AdapterError> {
        self.alive.store(false, Ordering::SeqCst);
        let mut child = self.child.lock().await;
        self.group.lock().unwrap().finish();
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        self.reader_task.abort();
        Ok(())
    }
}

fn extract_acp_chunk_text(update: &Value) -> Option<String> {
    if let Some(content) = update.get("content") {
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
pub fn parse_acp_session_updates(params: &Value) -> Vec<TurnEvent> {
    let update = params.get("update").unwrap_or(params);
    let Some(kind) = update["sessionUpdate"].as_str() else {
        return Vec::new();
    };
    match kind {
        "agent_message_chunk" => extract_acp_chunk_text(update)
            .map(|t| vec![TurnEvent::TextDelta { text: t }])
            .unwrap_or_default(),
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
            let st = update.get("status").and_then(Value::as_str);
            if matches!(st, None | Some("completed")) {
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
                let tool_kind = map_acp_tool_kind(update.get("kind").and_then(Value::as_str)).to_owned();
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

/// Parses an ACP `session/update` notification into its primary normalized `TurnEvent`.
pub fn parse_acp_session_update(params: &Value) -> Option<TurnEvent> {
    parse_acp_session_updates(params).into_iter().next()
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

/// Replies to ACP `session/request_permission` using only one-time options (`allow_once` or `cancelled`),
/// never `allow_always` / `reject_always`.
fn build_acp_permission_reply(id: &Value, params: &Value, mode: PermissionMode) -> Value {
    let allow_once_id = find_allow_once_option_id(params);

    match (mode, allow_once_id) {
        (PermissionMode::Auto | PermissionMode::AutoEdit | PermissionMode::FullAccess, Some(opt_id)) => {
            acp_allow_once_permission_reply(id, &opt_id)
        }
        _ => acp_cancelled_permission_reply(id),
    }
}

struct AgyAdapterState {
    process: Option<Arc<AcpProcess>>,
    session_id: Option<String>,
    config: Option<RuntimeSessionConfig>,
    applied_model: Option<String>,
    applied_effort: Option<ModelEffort>,
}

/// Official `agy acp` JSON-RPC 2.0 adapter implementing `RuntimeAdapter` with idle release + resume,
/// interactive one-time approvals (`allow_once` / `cancelled`), `elicitation/create` form questions,
/// tool call/diff events, and `model` / `thought_level` config options.
pub struct AgyAcpAdapter {
    group: AgentGroup,
    state: Mutex<AgyAdapterState>,
    hooks: Arc<StdMutex<AgyHooks>>,
}

impl AgyAcpAdapter {
    pub fn new() -> Self {
        Self {
            group: AgentGroup::default(),
            state: Mutex::new(AgyAdapterState {
                process: None,
                session_id: None,
                config: None,
                applied_model: None,
                applied_effort: None,
            }),
            hooks: Arc::new(StdMutex::new(AgyHooks::default())),
        }
    }

    fn resolve_binary(cfg: &RuntimeSessionConfig) -> Result<PathBuf, AdapterError> {
        if let Some(ref custom) = cfg.binary_override {
            return Ok(custom.clone());
        }
        find_runtime_binary(RuntimeId::Agy, &user_home()).ok_or_else(|| {
            AdapterError::Unavailable(RuntimeId::Agy, "agy binary not found on PATH".into())
        })
    }

    fn snapshot_extras_and_mode(&self) -> (RuntimeSessionExtras, Option<PermissionMode>) {
        let g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        (g.extras.clone(), g.mode_override)
    }

    fn take_attachments(&self) -> Vec<PathBuf> {
        let mut g = self.hooks.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut g.attachments)
    }
}

impl Default for AgyAcpAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl RuntimeAdapter for AgyAcpAdapter {
    fn runtime_id(&self) -> RuntimeId {
        RuntimeId::Agy
    }

    fn is_alive<'a>(&'a self) -> AdapterFuture<'a, bool> {
        Box::pin(async {
            let st = self.state.lock().await;
            st.process
                .as_ref()
                .is_some_and(|p| p.alive.load(Ordering::SeqCst))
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

            let proc = Arc::new(
                AcpProcess::spawn(
                    &binary,
                    &config.cwd,
                    config.thread_id.clone(),
                    effective_mode,
                    Arc::clone(&self.hooks),
                    &self.group,
                )
                .await?,
            );

            // 1. ACP initialize handshake (advertise form elicitation capability)
            let init = proc
                .request(
                    "initialize",
                    json!({
                        "protocolVersion": 1,
                        "clientCapabilities": { "elicitation": { "form": {} } },
                        "clientInfo": { "name": "bosund", "version": env!("CARGO_PKG_VERSION") }
                    }),
                )
                .await?;
            if let Some(ver) = init["agentInfo"]["version"].as_str() {
                if !agy_version_is_supported(ver) {
                    let _ = proc.shutdown().await;
                    return Err(AdapterError::Unavailable(
                        RuntimeId::Agy,
                        format!("agy version {ver} is below supported minimum {AGY_MINIMUM_VERSION}"),
                    ));
                }
            }

            // 2. session/resume or session/new
            let (session_id, session_res) = if let Some(ref existing) = config.native_session_id {
                let res = proc
                    .request(
                        "session/resume",
                        json!({ "sessionId": existing, "cwd": config.cwd }),
                    )
                    .await?;
                let sid = res["sessionId"]
                    .as_str()
                    .unwrap_or(existing)
                    .to_owned();
                (sid, res)
            } else {
                let res = proc
                    .request(
                        "session/new",
                        json!({ "cwd": config.cwd, "mcpServers": [] }),
                    )
                    .await?;
                let sid = res["sessionId"]
                    .as_str()
                    .ok_or_else(|| {
                        AdapterError::Protocol(
                            RuntimeId::Agy,
                            "session/new returned no sessionId".into(),
                        )
                    })?
                    .to_owned();
                (sid, res)
            };

            let mut active_model = extract_acp_config_model(&session_res);

            // 3. Optional model & thought_level (`effort`) selection via `session/set_config_option`
            if let Some(ref model) = config.model {
                match proc
                    .request(
                        "session/set_config_option",
                        json!({ "sessionId": session_id, "configId": "model", "value": model }),
                    )
                    .await
                {
                    Ok(set_res) => {
                        active_model =
                            extract_acp_config_model(&set_res).or_else(|| Some(model.clone()));
                    }
                    Err(_) => {
                        if active_model.is_none() {
                            active_model = Some(model.clone());
                        }
                    }
                }
            }
            if let Some(effort) = extras.effort {
                let _ = proc
                    .request(
                        "session/set_config_option",
                        json!({
                            "sessionId": session_id,
                            "configId": "thought_level",
                            "value": model_effort_str(effort),
                        }),
                    )
                    .await;
            }

            let mut st = self.state.lock().await;
            st.process = Some(proc);
            st.session_id = Some(session_id.clone());
            st.applied_model = active_model;
            st.applied_effort = extras.effort;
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
            // Re-spawn transparently if released during idle timeout.
            {
                let needs_restart = {
                    let st = self.state.lock().await;
                    st.process
                        .as_ref()
                        .is_none_or(|p| !p.alive.load(Ordering::SeqCst))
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
                                RuntimeId::Agy,
                                "session not initialized".into(),
                            )
                        })?;
                    cfg.native_session_id = self.state.lock().await.session_id.clone();
                    self.start_or_resume(cfg).await?;
                }
            }

            let (extras, _) = self.snapshot_extras_and_mode();
            let (proc, sid, prev_model, prev_effort) = {
                let st = self.state.lock().await;
                let proc = st.process.clone().ok_or_else(|| {
                    AdapterError::Unavailable(RuntimeId::Agy, "agy acp not running".into())
                })?;
                let sid = st.session_id.clone().ok_or_else(|| {
                    AdapterError::Protocol(RuntimeId::Agy, "missing ACP sessionId".into())
                })?;
                (proc, sid, st.applied_model.clone(), st.applied_effort)
            };

            // Apply updated model / thought_level before running the turn.
            let mut active_model = prev_model;
            if let Some(ref model) = req.model {
                if active_model.as_deref() != Some(model.as_str()) {
                    let set_res = proc
                        .request(
                            "session/set_config_option",
                            json!({ "sessionId": sid, "configId": "model", "value": model }),
                        )
                        .await;
                    active_model = set_res
                        .ok()
                        .and_then(|v| extract_acp_config_model(&v))
                        .or_else(|| Some(model.clone()));
                    self.state.lock().await.applied_model = active_model.clone();
                }
            }
            if let Some(effort) = extras.effort {
                if prev_effort != Some(effort) {
                    let _ = proc
                        .request(
                            "session/set_config_option",
                            json!({
                                "sessionId": sid,
                                "configId": "thought_level",
                                "value": model_effort_str(effort),
                            }),
                        )
                        .await;
                    self.state.lock().await.applied_effort = Some(effort);
                }
            }

            let attachments = self.take_attachments();
            let mut prompt_blocks: Vec<Value> = Vec::new();
            let mut non_image_files: Vec<PathBuf> = Vec::new();
            for path in &attachments {
                if let Some((b64, mime, _, _)) = crate::tool_images::encode_image_file_base64(path) {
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
                Some(suffix) if !req.prompt.is_empty() => format!("{}\n{suffix}", req.prompt),
                Some(suffix) => suffix,
                None => req.prompt,
            };
            prompt_blocks.push(json!({ "type": "text", "text": prompt_text }));

            // Stream events LIVE to `events_tx` while accumulating text so interactive approvals
            // and form questions can be resolved mid-turn without deadlocking!
            let (tap_tx, mut tap_rx) = mpsc::unbounded_channel::<TurnEvent>();
            *proc.active_events_tx.lock().await = Some(tap_tx);

            let forward_outer = events_tx.clone();
            let forward_model = active_model.clone();
            let forward_sid = sid.clone();
            let forwarder = tokio::spawn(async move {
                let mut accumulated = String::new();
                let mut saw_usage_event = false;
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
                                let item_id = format!("agy_think_{thought_seq}");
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
                        TurnEvent::Usage {
                            ref mut model,
                            ref mut native_session_id,
                            ..
                        } => {
                            saw_usage_event = true;
                            if model.is_none() {
                                *model = forward_model.clone();
                            }
                            if native_session_id.is_none() {
                                *native_session_id = Some(forward_sid.clone());
                            }
                        }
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
                (accumulated, saw_usage_event)
            });

            let res = proc
                .request_prompt(json!({
                    "sessionId": sid,
                    "prompt": prompt_blocks
                }))
                .await;

            // Drop tap sender so forwarder drains all queued updates and exits cleanly.
            *proc.active_events_tx.lock().await = None;
            let (accumulated, saw_usage_event) =
                forwarder.await.unwrap_or_else(|_| (String::new(), false));

            let value = res?;
            let stop_reason = value["stopReason"].as_str().unwrap_or("end_turn");
            let interrupted = stop_reason == "cancelled";
            if let Some(ref tx) = events_tx {
                if !saw_usage_event {
                    if let Some(usage_ev) =
                        parse_acp_prompt_usage(&value, active_model, Some(sid.clone()))
                    {
                        let _ = tx.send(usage_ev);
                    }
                }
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
            let (proc_opt, sid_opt) = {
                let st = self.state.lock().await;
                (st.process.clone(), st.session_id.clone())
            };
            if let (Some(proc), Some(sid)) = (proc_opt, sid_opt) {
                let _ = proc
                    .request("session/cancel", json!({ "sessionId": sid }))
                    .await;
            }
            Ok(())
        })
    }

    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async move {
            self.group.stop().await;
            let proc = self.state.lock().await.process.take();
            if let Some(p) = proc {
                p.shutdown().await?;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn sample_agy_usage_json(
        observed_secs: i64,
        num_turns: i64,
        output_tokens: i64,
        gemini_5h_remaining: f64,
        gemini_5h_reset_offset_secs: i64,
    ) -> String {
        let g5_reset = Utc
            .timestamp_opt(observed_secs + gemini_5h_reset_offset_secs, 0)
            .unwrap()
            .to_rfc3339();
        let gw_reset = Utc
            .timestamp_opt(observed_secs + 7 * 24 * 3600 - 3600, 0)
            .unwrap()
            .to_rfc3339();
        let p5_reset = Utc
            .timestamp_opt(observed_secs + 5 * 3600 + 10, 0)
            .unwrap()
            .to_rfc3339();
        let pw_reset = Utc
            .timestamp_opt(observed_secs + 7 * 24 * 3600 - 1200, 0)
            .unwrap()
            .to_rfc3339();

        json!({
            "status": "SUCCESS",
            "num_turns": num_turns,
            "usage": {
                "input_tokens": 0,
                "output_tokens": output_tokens,
                "thinking_tokens": 0,
                "cache_read_tokens": 0,
                "total_tokens": output_tokens
            },
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini",
                            "buckets": [
                                { "id": "gemini-5h", "window": "5h", "remaining_fraction": gemini_5h_remaining, "reset_time": g5_reset },
                                { "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.72, "reset_time": gw_reset }
                            ]
                        },
                        {
                            "name": "Claude & GPT",
                            "buckets": [
                                { "id": "3p-5h", "window": "5h", "remaining_fraction": 1.0, "reset_time": p5_reset },
                                { "id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.40, "reset_time": pw_reset }
                            ]
                        }
                    ]
                }
            }
        })
        .to_string()
    }

    #[test]
    fn parses_gemini_and_3p_quota_groups_with_not_started_detection() {
        let now_secs = 1_734_000_000i64;
        let now_ms = now_secs * 1000;
        let stdout = sample_agy_usage_json(now_secs, 0, 0, 0.85, 3 * 3600);

        let reading = parse_agy_usage_output(&stdout, Some(0), now_ms);
        let AgyUsageReading::Landed {
            quota_groups,
            unparseable,
        } = reading
        else {
            panic!("expected Landed, got {reading:?}");
        };

        assert!(unparseable.is_empty());
        assert_eq!(quota_groups.len(), 2);

        // Gemini group
        assert_eq!(quota_groups[0].key, "gemini");
        assert_eq!(quota_groups[0].label.as_deref(), Some("Gemini 模型"));
        assert_eq!(quota_groups[0].windows.len(), 2);
        assert_eq!(quota_groups[0].windows[0].window, LimitWindowKind::FiveHour);
        assert_eq!(quota_groups[0].windows[0].remaining, Some(0.85));
        assert!(quota_groups[0].windows[0].reset_at.is_some());
        assert_eq!(quota_groups[0].windows[0].not_started, None);

        // Claude & GPT (3p) group: 5h window is untouched (1.0) and reset ≈ now + 5h (+10s <= 120s slack)
        assert_eq!(quota_groups[1].key, "3p");
        assert_eq!(quota_groups[1].label.as_deref(), Some("Claude & GPT 模型"));
        assert_eq!(quota_groups[1].windows[0].window, LimitWindowKind::FiveHour);
        assert_eq!(quota_groups[1].windows[0].remaining, Some(1.0));
        assert_eq!(quota_groups[1].windows[0].reset_at, None);
        assert_eq!(quota_groups[1].windows[0].not_started, Some(true));
        // Weekly window has remaining 0.40 -> started, keeps resetAt
        assert_eq!(quota_groups[1].windows[1].window, LimitWindowKind::Weekly);
        assert_eq!(quota_groups[1].windows[1].not_started, None);
        assert!(quota_groups[1].windows[1].reset_at.is_some());
    }

    #[test]
    fn parses_3p_claude_and_gpt_group_when_reset_time_is_omitted_at_full_quota() {
        let now_ms = 1_797_226_213_798i64;
        let real_stdout = json!({
            "conversation_id": "",
            "status": "SUCCESS",
            "duration_seconds": 0,
            "num_turns": 0,
            "usage": {
                "input_tokens": 0,
                "output_tokens": 0,
                "thinking_tokens": 0,
                "cache_read_tokens": 0,
                "total_tokens": 0
            },
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {
                                    "id": "gemini-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 0.9688935279846191,
                                    "reset_time": "2026-12-21T01:49:28Z"
                                },
                                {
                                    "id": "gemini-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 0.8629440069198608,
                                    "reset_time": "2026-12-14T06:42:50Z"
                                }
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {
                                    "id": "3p-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 1
                                },
                                {
                                    "id": "3p-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 1
                                }
                            ]
                        }
                    ]
                }
            }
        })
        .to_string();

        let reading = parse_agy_usage_output(&real_stdout, Some(0), now_ms);
        let AgyUsageReading::Landed {
            quota_groups,
            unparseable,
        } = reading
        else {
            panic!("expected Landed, got {reading:?}");
        };

        assert!(unparseable.is_empty(), "unexpected unparseable: {unparseable:?}");
        assert_eq!(quota_groups.len(), 2);
        assert_eq!(quota_groups[0].key, "gemini");
        assert_eq!(quota_groups[1].key, "3p");
        assert_eq!(quota_groups[1].label.as_deref(), Some("Claude & GPT 模型"));
        assert_eq!(quota_groups[1].windows.len(), 2);
        for w in &quota_groups[1].windows {
            assert_eq!(w.remaining, Some(1.0));
            assert_eq!(w.reset_at, None);
            assert_eq!(w.not_started, Some(true));
            assert_eq!(w.observed_at, Some(now_ms));
            assert!(!w.limited);
        }
    }

    #[test]
    fn zero_turn_circuit_breaker_trips_on_nonzero_turns_or_tokens_and_retains_cache() {
        let usage = UsageStore::open_in_memory().unwrap();
        let now_secs = 1_734_000_000i64;
        let now_ms = now_secs * 1000;

        // First: a clean zero-turn reading caches good quota groups.
        let good = parse_agy_usage_output(
            &sample_agy_usage_json(now_secs, 0, 0, 0.9, 3600),
            Some(0),
            now_ms,
        );
        let fresh = apply_agy_usage_reading("1.5.25", good, &usage, now_ms);
        assert!(matches!(fresh, AgyQuotaOutcome::Fresh { .. }));

        // Second: a buggy agy release reports output_tokens = 12 -> MUST trip circuit breaker!
        let turned = parse_agy_usage_output(
            &sample_agy_usage_json(now_secs + 60, 0, 12, 0.8, 3600),
            Some(0),
            now_ms + 60_000,
        );
        assert!(matches!(turned, AgyUsageReading::Turned(_)));

        let outcome = apply_agy_usage_reading("1.5.26", turned, &usage, now_ms + 60_000);
        match outcome {
            AgyQuotaOutcome::Turned {
                agy_version,
                cached_groups,
                ..
            } => {
                assert_eq!(agy_version, "1.5.26");
                // Last good quota groups are preserved!
                assert_eq!(cached_groups.len(), 2);
            }
            other => panic!("expected Turned, got {other:?}"),
        }

        // Circuit breaker is now durably tripped for 1.5.26 (and NOT for 1.5.27).
        assert!(usage.agy_circuit_breaker("1.5.26").unwrap().is_some());
        assert!(usage.agy_circuit_breaker("1.5.27").unwrap().is_none());
    }

    #[test]
    fn missing_turn_counters_fail_closed_as_drift() {
        let malformed = json!({
            "status": "SUCCESS",
            "command": { "name": "usage", "data": { "groups": [] } }
        })
        .to_string();
        assert!(matches!(
            parse_agy_usage_output(&malformed, Some(0), 1_734_000_000_000),
            AgyUsageReading::Drift(_)
        ));
    }

    #[tokio::test]
    async fn manual_cooldown_and_circuit_breaker_short_circuit_before_spawning_cli() {
        let usage = UsageStore::open_in_memory().unwrap();
        let now_ms = 1_734_000_000_000i64;
        usage.record_manual_refresh_ms(RuntimeId::Agy, now_ms).unwrap();

        // Within 180s cooldown: returns Cooldown without executing the nonexistent binary!
        let res = fetch_agy_quota(
            Path::new("/nonexistent/agy"),
            "1.5.25",
            &usage,
            true,
            Some(now_ms + 60_000),
        )
        .await;
        assert!(matches!(
            res,
            AgyQuotaOutcome::Cooldown {
                retry_after_secs: 120,
                ..
            }
        ));

        // Tripped circuit breaker blocks immediately even when manual=false!
        usage
            .trip_agy_circuit_breaker("1.5.25", r#"{"num_turns":1}"#, now_ms)
            .unwrap();
        let blocked = fetch_agy_quota(
            Path::new("/nonexistent/agy"),
            "1.5.25",
            &usage,
            false,
            Some(now_ms + 500_000),
        )
        .await;
        assert!(matches!(
            blocked,
            AgyQuotaOutcome::CircuitBreakerTripped { .. }
        ));
    }

    #[test]
    fn agy_launch_env_always_disables_auto_update() {
        let env = agy_launch_env();
        assert_eq!(
            env.get(AGY_DISABLE_AUTO_UPDATE_ENV).map(String::as_str),
            Some("true")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_usage_and_acp_stub_subprocesses_verify_env_and_resume() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let now_secs = 1_734_000_000i64;
        let payload = sample_agy_usage_json(now_secs, 0, 0, 0.80, 3600);

        // Stub `agy` binary handling both `agy usage --json` and `agy acp` JSON-RPC 2.0!
        let stub = dir.path().join("fake-agy.sh");
        let script = format!(
            r#"#!/bin/sh
if [ "$AGY_CLI_DISABLE_AUTO_UPDATE" != "true" ]; then
  echo "missing AGY_CLI_DISABLE_AUTO_UPDATE=true" >&2
  exit 99
fi
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then
  printf '%s\n' '{}'
  exit 0
fi
if [ "$1" = "acp" ]; then
  while IFS= read -r line; do
    case "$line" in
      *'"method":"initialize"'*)
        id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"agentInfo":{{"version":"1.5.25"}}}}}}\n' "$id"
        ;;
      *'"method":"session/new"'*)
        id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"agy_sess_1"}}}}\n' "$id"
        ;;
      *'"method":"session/resume"'*)
        id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"agy_sess_1"}}}}\n' "$id"
        ;;
      *'"method":"session/prompt"'*)
        id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
        printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"agy-ok"}}}}}}}}\n'
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"stopReason":"end_turn"}}}}\n' "$id"
        ;;
    esac
  done
  exit 0
fi
exit 1
"#,
            payload.replace('\'', "'\\''")
        );
        std::fs::write(&stub, script).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

        // 1. Live `agy usage --json` subprocess test + SQLite persistence
        let usage = UsageStore::open_in_memory().unwrap();
        let outcome = fetch_agy_quota(&stub, "1.5.25", &usage, true, Some(now_secs * 1000)).await;
        match outcome {
            AgyQuotaOutcome::Fresh { quota_groups, .. } => {
                assert_eq!(quota_groups.len(), 2);
                assert_eq!(quota_groups[0].label.as_deref(), Some("Gemini 模型"));
                assert_eq!(quota_groups[1].label.as_deref(), Some("Claude & GPT 模型"));
            }
            other => panic!("expected Fresh, got {other:?}"),
        }

        // 2. Live `agy acp` JSON-RPC 2.0 start -> turn -> idle shutdown -> transparent session/resume!
        let adapter = AgyAcpAdapter::new();
        let sid = adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_agy".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::Auto,
                model: None,
                binary_override: Some(stub.clone()),
                native_session_id: None,
            })
            .await
            .unwrap();
        assert_eq!(sid, "agy_sess_1");

        let t1 = adapter
            .send_turn(
                TurnRequest {
                    prompt: "hello".into(),
                    model: None,
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(t1.text, "agy-ok");

        // Simulate idle release shutdown
        adapter.shutdown().await.unwrap();
        assert!(!adapter.is_alive().await);

        // Next turn transparently cold-starts and calls `session/resume`!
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
        assert_eq!(t2.text, "agy-ok");
        assert_eq!(t2.native_session_id.as_deref(), Some("agy_sess_1"));
        adapter.shutdown().await.unwrap();
    }

    #[test]
    fn agy_launch_env_with_extra_cannot_disable_auto_update() {
        let env = agy_launch_env_with_extra(&HashMap::from([
            (AGY_DISABLE_AUTO_UPDATE_ENV.into(), "false".into()),
            ("BOSUN_TASK_CLI".into(), "/usr/local/bin/bosun".into()),
        ]));
        assert_eq!(
            env.get(AGY_DISABLE_AUTO_UPDATE_ENV).map(String::as_str),
            Some("true")
        );
        assert_eq!(
            env.get("BOSUN_TASK_CLI").map(String::as_str),
            Some("/usr/local/bin/bosun")
        );
    }

    #[test]
    fn agy_never_selects_allow_always_and_refuses_secret_forms() {
        let only_always = json!({
            "options": [
                { "kind": "allow_always", "optionId": "always_1" },
                { "kind": "reject_always", "optionId": "reject_1" }
            ]
        });
        assert_eq!(find_allow_once_option_id(&only_always), None);
        let reply = build_acp_permission_reply(&json!(9), &only_always, PermissionMode::FullAccess);
        assert_eq!(reply["result"]["outcome"]["outcome"], "cancelled");

        let secret_params = json!({
            "mode": "form",
            "message": "Enter your API key",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": { "type": "string", "title": "Choose key type", "oneOf": [{ "const": "a", "title": "Personal" }] },
                    "q1_other": { "type": "string" }
                }
            }
        });
        let form = parse_acp_elicitation_form(&secret_params).unwrap();
        assert!(form_contains_secret_cue(&secret_params, &form));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_acp_interactive_permission_elicitation_tools_and_thought_level() {
        use crate::approvals::{InteractionBroker, PermissionPolicyStore};
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let edit_path = dir.path().join("app.rs");
        std::fs::write(&edit_path, "let x = 1;").unwrap();
        let attached = dir.path().join("design.md");
        std::fs::write(&attached, "notes").unwrap();
        let stub = dir.path().join("fake-agy-interactive.sh");

        let script = format!(
            r#"#!/bin/sh
if [ "$AGY_CLI_DISABLE_AUTO_UPDATE" != "true" ]; then
  echo "missing AGY_CLI_DISABLE_AUTO_UPDATE=true" >&2
  exit 91
fi
if [ "$BOSUN_TASK_CLI" != "/bin/bosun" ]; then
  echo "missing BOSUN_TASK_CLI" >&2
  exit 92
fi
saw_model=0
saw_thought=0
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      case "$line" in
        *'"elicitation"'*) ;;
        *) echo "expected elicitation capability" >&2; exit 93 ;;
      esac
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"agentInfo":{{"version":"1.5.25"}}}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"agy_int_1"}}}}\n' "$id"
      ;;
    *'"method":"session/set_config_option"'*)
      case "$line" in
        *'"configId":"model"'*'"value":"gemini-3-pro"'*) saw_model=1 ;;
        *'"configId":"thought_level"'*'"value":"high"'*) saw_thought=1 ;;
      esac
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      if [ "$saw_model" != "1" ] || [ "$saw_thought" != "1" ]; then
        echo "missing model/thought_level config options" >&2
        exit 94
      fi
      case "$line" in
        *'design.md'*) ;;
        *) echo "missing attachment path" >&2; exit 95 ;;
      esac
      # 1. Tool call started
      printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"update":{{"sessionUpdate":"tool_call","toolCallId":"tc_1","name":"run_command","kind":"execute","status":"in_progress","rawInput":{{"CommandLine":"cargo check"}}}}}}}}\n'
      # 2. Request permission offering allow_always AND allow_once -> MUST pick allow_once!
      printf '{{"jsonrpc":"2.0","id":701,"method":"session/request_permission","params":{{"sessionId":"agy_int_1","toolCall":{{"toolCallId":"tc_1","name":"run_command","kind":"execute","rawInput":{{"CommandLine":"cargo check"}}}},"options":[{{"kind":"allow_always","optionId":"opt_always"}},{{"kind":"allow_once","optionId":"opt_once"}},{{"kind":"reject_once","optionId":"opt_reject"}}]}}}}\n'
      IFS= read -r perm1
      case "$perm1" in
        *'"id":701'*'"optionId":"opt_once"'*) ;;
        *) echo "expected opt_once, got: $perm1" >&2; exit 96 ;;
      esac
      # 3. Request permission offering ONLY allow_always -> MUST reply cancelled!
      printf '{{"jsonrpc":"2.0","id":702,"method":"session/request_permission","params":{{"sessionId":"agy_int_1","toolCall":{{"toolCallId":"tc_2","name":"run_command","kind":"execute","rawInput":{{"CommandLine":"rm -rf /tmp/x"}}}},"options":[{{"kind":"allow_always","optionId":"opt_always_only"}}]}}}}\n'
      IFS= read -r perm2
      case "$perm2" in
        *'"id":702'*'"outcome":"cancelled"'*) ;;
        *) echo "expected cancelled when only allow_always offered, got: $perm2" >&2; exit 97 ;;
      esac
      # 4. Elicitation form question
      printf '{{"jsonrpc":"2.0","id":703,"method":"elicitation/create","params":{{"sessionId":"agy_int_1","toolCallId":"tc_q","mode":"form","message":"Deployment choice","requestedSchema":{{"type":"object","properties":{{"q1":{{"type":"string","title":"Select region","oneOf":[{{"const":"us_east","title":"US East"}},{{"const":"eu_west","title":"EU West"}}]}},"q1_other":{{"type":"string"}}}}}}}}}}\n'
      IFS= read -r q_reply
      case "$q_reply" in
        *'"id":703'*'"action":"accept"'*'"q1":"eu_west"'*) ;;
        *) echo "expected accept eu_west, got: $q_reply" >&2; exit 98 ;;
      esac
      # 5. Tool call update with diff + completion + context usage update
      printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"update":{{"sessionUpdate":"tool_call","toolCallId":"tc_edit","name":"edit_file","kind":"edit","status":"completed","rawInput":{{"Path":"{edit}"}},"content":[{{"type":"diff","path":"{edit}","oldText":"let x = 1;","newText":"let x = 2;"}}]}}}}}}\n'
      printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"update":{{"sessionUpdate":"usage_update","used":4200,"size":1000000}}}}}}\n'
      printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"agy-interactive-ok"}}}}}}}}\n'
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"stopReason":"end_turn"}}}}\n' "$id"
      ;;
  esac
done
"#,
            edit = edit_path.display()
        );
        std::fs::write(&stub, script).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

        let store = Arc::new(
            PermissionPolicyStore::open(home.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&store))));

        let adapter = AgyAcpAdapter::new();
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&store),
            project_id: Some("prj_a".into()),
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });
        adapter.set_session_extras(RuntimeSessionExtras {
            effort: Some(ModelEffort::High),
            fast: None,
            extra_env: HashMap::from([("BOSUN_TASK_CLI".into(), "/bin/bosun".into())]),
            task_mcp: None,
        });
        adapter.set_attachments(vec![attached]);

        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_agy_int".into(),
                cwd: dir.path().to_path_buf(),
                mode: PermissionMode::ApprovalRequired,
                model: Some("gemini-3-pro".into()),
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
                                "thr_agy_int",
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
                                selected: vec!["EU West".into()],
                                other: None,
                                note: None,
                            },
                        );
                        broker_task
                            .resolve_question(
                                "thr_agy_int",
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
                    prompt: "ship it".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .unwrap();
        assert_eq!(turn.text, "agy-interactive-ok");

        let events = collector.await.unwrap();
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ToolCallStarted { call_id, kind, .. }
            if call_id == "tc_1" && kind == "command"
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ToolCallCompleted { call_id, diff: Some(d), .. }
            if call_id == "tc_edit" && d.contains("-let x = 1;") && d.contains("+let x = 2;")
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ApprovalResolved { decision, .. } if decision == "approve_once"
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::QuestionResolved { declined: false, .. }
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ContextUsageUpdate {
                used: 4200,
                size: 1_000_000
            }
        )));
        adapter.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_acp_decline_permission_and_elicitation_form() {
        use crate::approvals::{InteractionBroker, PermissionPolicyStore};
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-agy-decline.sh");

        let script = r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"agentInfo":{"version":"1.5.25"}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"agy_decl_1"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","id":801,"method":"session/request_permission","params":{"sessionId":"agy_decl_1","toolCall":{"toolCallId":"tc_d1","name":"run_command","kind":"execute","rawInput":{"CommandLine":"rm -rf build"}},"options":[{"kind":"allow_once","optionId":"once_1"}]}}\n'
      IFS= read -r p_reply
      case "$p_reply" in
        *'"id":801'*'"outcome":"cancelled"'*) ;;
        *) echo "expected cancelled, got: $p_reply" >&2; exit 91 ;;
      esac
      printf '{"jsonrpc":"2.0","id":802,"method":"elicitation/create","params":{"sessionId":"agy_decl_1","toolCallId":"tc_d2","mode":"form","message":"Optional","requestedSchema":{"type":"object","properties":{"q1":{"type":"string","title":"Proceed?","oneOf":[{"const":"yes","title":"Yes"}]},"q1_other":{"type":"string"}}}}}\n'
      IFS= read -r q_reply
      case "$q_reply" in
        *'"id":802'*'"action":"decline"'*) ;;
        *) echo "expected decline, got: $q_reply" >&2; exit 92 ;;
      esac
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"declined-cleanly"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
  esac
done
"#;
        std::fs::write(&stub, script).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

        let store = Arc::new(
            PermissionPolicyStore::open(home.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&store))));

        let adapter = AgyAcpAdapter::new();
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&store),
            project_id: Some("prj_d".into()),
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });
        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_agy_decl".into(),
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
                                "thr_agy_decl",
                                request_id,
                                bind,
                                ApprovalChoice::Decline,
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
                        broker_task
                            .resolve_question(
                                "thr_agy_decl",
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
                    _ => {}
                }
                seen.push(ev);
            }
            seen
        });

        let turn = adapter
            .send_turn(
                TurnRequest {
                    prompt: "try".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .unwrap();
        assert_eq!(turn.text, "declined-cleanly");

        let events = collector.await.unwrap();
        assert!(events
            .iter()
            .any(|e| matches!(e, TurnEvent::ApprovalResolved { decision, .. } if decision == "decline")));
        assert!(events
            .iter()
            .any(|e| matches!(e, TurnEvent::QuestionResolved { declined: true, .. })));
        adapter.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn agy_acp_prompt_result_usage_and_default_config_model() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-agy-usage.sh");
        let script = r#"#!/usr/bin/env bash
set -euo pipefail
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentInfo":{"name":"agy","version":"1.5.30"}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"agy_usage_sess_1","configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"}]}]}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"usage_update","used":12000,"size":1000000}}}\n'
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"pong"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":12780,"outputTokens":23,"cachedReadTokens":10000,"cachedWriteTokens":0,"thoughtTokens":21,"totalTokens":12803}}}\n' "$id"
      ;;
  esac
done
"#;
        std::fs::write(&stub, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&stub).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&stub, perms).unwrap();
        }

        let adapter = AgyAcpAdapter::new();
        let sid = adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr_agy_usage".into(),
                cwd: dir.path().to_path_buf(),
                model: None,
                mode: PermissionMode::ApprovalRequired,
                native_session_id: None,
                binary_override: Some(stub),
            })
            .await
            .unwrap();
        assert_eq!(sid, "agy_usage_sess_1");

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let collector = tokio::spawn(async move {
            let mut seen = Vec::new();
            while let Some(ev) = ev_rx.recv().await {
                seen.push(ev);
            }
            seen
        });

        let turn = adapter
            .send_turn(
                TurnRequest {
                    prompt: "ping".into(),
                    model: None,
                },
                Some(ev_tx),
            )
            .await
            .unwrap();
        assert_eq!(turn.text, "pong");

        let events = collector.await.unwrap();
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::Usage {
                input_tokens: 12_780,
                output_tokens: 23,
                cached_tokens: 10_000,
                cache_write_tokens: 0,
                model: Some(m),
                native_session_id: Some(nsid),
                input_includes_cached: true,
            } if m == "gemini-4-neon" && nsid == "agy_usage_sess_1"
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            TurnEvent::ContextUsageUpdate {
                used: 12_000,
                size: 1_000_000,
            }
        )));
        adapter.shutdown().await.unwrap();
    }

    #[test]
    fn acp_parses_thought_array_plan_compaction_and_tool_image_output() {
        let thought_arr = parse_acp_session_updates(&json!({
            "update": {
                "sessionUpdate": "agent_thought_chunk",
                "content": [
                    { "type": "text", "text": "Step 1: " },
                    { "type": "thinking", "thinking": "audit files" }
                ]
            }
        }));
        assert!(matches!(
            thought_arr.as_slice(),
            [TurnEvent::ReasoningDelta { text }] if text == "Step 1: audit files"
        ));

        let plan = parse_acp_session_updates(&json!({
            "update": {
                "sessionUpdate": "plan",
                "entries": [
                    { "content": "Inspect module", "status": "completed" },
                    { "content": "Patch bug", "status": "in_progress" }
                ]
            }
        }));
        assert!(matches!(
            plan.as_slice(),
            [TurnEvent::PlanUpdated { text: None, steps }]
            if steps.len() == 2 && steps[0]["status"] == "completed" && steps[1]["status"] == "running"
        ));

        let compact = parse_acp_session_updates(&json!({
            "update": { "sessionUpdate": "compaction_update", "status": "completed" }
        }));
        assert!(matches!(compact.as_slice(), [TurnEvent::CompactionCompleted]));

        let img_out = extract_acp_tool_output(&json!({
            "content": [
                { "type": "content", "content": { "type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo=" } },
                { "type": "content", "content": { "type": "text", "text": "rendered" } }
            ]
        }));
        assert!(img_out.is_array());
        assert_eq!(img_out.as_array().unwrap().len(), 2);
        assert_eq!(img_out[0]["type"], "image");
    }

    #[test]
    fn filter_current_quota_groups_drops_expired_windows_and_empty_groups() {
        let now_ms = 1_734_100_000_000i64;
        let groups = vec![
            RuntimeQuotaGroup {
                key: "expired_group".into(),
                label: Some("Expired".into()),
                windows: vec![RuntimeQuotaWindow {
                    window: crate::protocol::LimitWindowKind::Weekly,
                    remaining: Some(0.50),
                    reset_at: Some(now_ms - 1_000),
                    observed_at: Some(now_ms - 60_000),
                    limited: false,
                    not_started: None,
                }],
            },
            RuntimeQuotaGroup {
                key: "stale_no_reset".into(),
                label: Some("Stale".into()),
                windows: vec![RuntimeQuotaWindow {
                    window: crate::protocol::LimitWindowKind::Weekly,
                    remaining: Some(0.40),
                    reset_at: None,
                    observed_at: Some(now_ms - 25 * 60 * 60 * 1000),
                    limited: false,
                    not_started: None,
                }],
            },
            RuntimeQuotaGroup {
                key: "live_group".into(),
                label: Some("Gemini".into()),
                windows: vec![
                    RuntimeQuotaWindow {
                        window: crate::protocol::LimitWindowKind::FiveHour,
                        remaining: Some(0.10),
                        reset_at: Some(now_ms),
                        observed_at: Some(now_ms - 5_000),
                        limited: false,
                        not_started: None,
                    },
                    RuntimeQuotaWindow {
                        window: crate::protocol::LimitWindowKind::Weekly,
                        remaining: Some(0.91),
                        reset_at: Some(now_ms + 3_600_000),
                        observed_at: Some(now_ms - 5_000),
                        limited: false,
                        not_started: None,
                    },
                ],
            },
        ];
        let filtered = filter_current_quota_groups(&groups, now_ms);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].key, "live_group");
        assert_eq!(filtered[0].windows.len(), 1);
        assert_eq!(
            filtered[0].windows[0].window,
            crate::protocol::LimitWindowKind::Weekly
        );
        assert_eq!(filtered[0].windows[0].remaining, Some(0.91));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn manual_agy_probe_failure_does_not_burn_cooldown_and_immediate_retry_succeeds() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let usage = UsageStore::open_in_memory().unwrap();
        let now_secs = 1_734_000_000i64;
        let now_ms = now_secs * 1000;
        let payload = sample_agy_usage_json(now_secs, 0, 0, 0.91, 86_400);
        let flag = dir.path().join("first-failed");
        let stub = dir.path().join("flaky-agy.sh");
        let script = format!(
            r#"#!/bin/sh
if [ "$AGY_CLI_DISABLE_AUTO_UPDATE" != "true" ]; then
  exit 99
fi
if [ ! -f "{flag}" ]; then
  touch "{flag}"
  echo "transient failure" >&2
  exit 1
fi
printf '%s\n' '{payload}'
exit 0
"#,
            flag = flag.display(),
            payload = payload.replace('\'', "'\\''"),
        );
        std::fs::write(&stub, script).unwrap();
        let mut perms = std::fs::metadata(&stub).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&stub, perms).unwrap();

        // Attempt 1 (manual): transient CLI failure MUST NOT record manual cooldown!
        let first = fetch_agy_quota(&stub, "1.5.25", &usage, true, Some(now_ms)).await;
        assert!(matches!(first, AgyQuotaOutcome::ErrorRetainedCache { .. }));
        assert_eq!(usage.last_manual_refresh_ms(RuntimeId::Agy).unwrap(), None);

        // Attempt 2 (5 seconds later, manual retry): NOT blocked by 180s cooldown, recovers to 91%!
        let retry = fetch_agy_quota(&stub, "1.5.25", &usage, true, Some(now_ms + 5_000)).await;
        match retry {
            AgyQuotaOutcome::Fresh { quota_groups, .. } => {
                assert!(!quota_groups.is_empty());
                assert_eq!(quota_groups[0].windows[0].remaining, Some(0.91));
            }
            other => panic!("expected Fresh after transient failure retry, got {other:?}"),
        }

        // Attempt 3 (10 seconds after success, manual): real success DID record 180s cooldown!
        let throttled = fetch_agy_quota(&stub, "1.5.25", &usage, true, Some(now_ms + 15_000)).await;
        assert!(matches!(
            throttled,
            AgyQuotaOutcome::Cooldown {
                retry_after_secs: 170,
                ..
            }
        ));
    }
}
