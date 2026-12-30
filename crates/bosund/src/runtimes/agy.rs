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
use futures_util::future::OptionFuture;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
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
    ApprovalScope, ApprovalType, PendingApprovalDetails, PolicyEvalContext, QuestionAnswerEntry,
    QuestionDef, QuestionOptionDef,
};
use crate::config::user_home;
use crate::quota::QuotaErrorReason;
use crate::protocol::{
    LimitWindowKind, ModelEffort, PermissionMode, RuntimeId, RuntimeQuotaGroup, RuntimeQuotaWindow,
};
use crate::runtimes::agent_group::AgentGroup;
use crate::runtimes::discovery::find_runtime_binary;
use crate::runtimes::{
    build_unified_diff, unified_diff_hunk, format_attachment_prompt_suffix, is_native_secret_prompt,
    is_secret_text_heuristic, merge_extra_env, model_effort_str, new_interaction_id,
    parse_shell_command_segments, scrubbed_base_env, AdapterError, AdapterFuture, RuntimeAdapter,
    RuntimeInteractionCtx, RuntimeSessionConfig, RuntimeSessionExtras, TurnEvent, TurnRequest,
    TurnResult,
};
use crate::store::UsageStore;

mod integrity;
#[cfg(all(test, unix))]
mod lifecycle_tests;
pub(crate) mod drawn;
mod link;
mod outcome;
mod quarantine;
pub(crate) mod questions;
mod silence;

use link::{AcpProcess, AgyHooks, Halt};
pub(crate) use outcome::SIGN_IN;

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

/// Whether this machine stopped `version` after a breach.
pub(crate) fn quarantined(data_dir: &Path, version: &str) -> Option<crate::protocol::RuntimeBuildState> {
    quarantine::state(data_dir, version)
}

/// Whether questions of the installed CLI become cards, as clients tell the person before the first use.
pub(crate) fn relays_questions(agy: &crate::protocol::RuntimeSummary, allowed: bool) -> bool {
    allowed
        && agy.build_state.is_none()
        && agy.login != crate::protocol::LoginState::LoggedOut
        && agy.version.as_deref().is_some_and(|version| questions::RELAYED_VERSIONS.contains(&version))
}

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

/// Whether `version` is `x.y.z`, each a number of at most 8 digits without a leading zero. Bosun compares
/// and stops no other version (protocol §10.5).
pub(crate) fn is_canonical_version(version: &str) -> bool {
    version.split('.').count() == 3
        && version.split('.').all(|part| {
            (1..=8).contains(&part.len())
                && part.bytes().all(|b| b.is_ascii_digit())
                && (part == "0" || !part.starts_with('0'))
        })
}

pub fn agy_version_is_supported(version: &str) -> bool {
    let Some(v) = parse_semver_triple(version).filter(|_| is_canonical_version(version)) else {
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
        reason: QuotaErrorReason,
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

    if out_groups.is_empty() {
        return AgyUsageReading::Drift(format!("no readable quota group: {}", unparseable.join("; ")));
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
        return keep_cache(usage_store, QuotaErrorReason::Outdated, error, now);
    }

    // 2. Zero-turn circuit breaker gate.
    if let Ok(Some(tripped)) = usage_store.agy_circuit_breaker(agy_version) {
        // A good reading of another version in between has cleared the reason.
        let stopped = QuotaErrorReason::Stopped.as_str();
        let said = usage_store.load_quota(RuntimeId::Agy).ok().flatten().and_then(|known| known.last_error);
        if said.as_deref() != Some(stopped) {
            if let Err(err) = usage_store.record_quota_error(RuntimeId::Agy, stopped, now) {
                warn!(error = %err, "that agy quota is no longer read was not saved");
            }
        }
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
    let output = match run_agy_usage(binary, Duration::from_secs(AGY_USAGE_TIMEOUT_SECS)).await {
        Ok(output) => output,
        Err((reason, error)) => return keep_cache(usage_store, reason, error, now),
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let reading = match parse_agy_usage_output(&stdout, output.status.code(), now) {
        AgyUsageReading::Drift(_) if !output.status.success() => {
            let told = serde_json::from_str::<Value>(&stdout).ok().and_then(|v| v["error"].as_str().map(str::to_owned));
            let said = told.unwrap_or_else(|| String::from_utf8_lossy(&output.stderr).trim().to_owned());
            AgyUsageReading::Failed(if said.is_empty() {
                format!("agy usage command exited with {:?}", output.status.code())
            } else {
                said
            })
        }
        reading => reading,
    };
    let outcome = apply_agy_usage_reading(agy_version, reading, usage_store, now);
    if manual && matches!(outcome, AgyQuotaOutcome::Fresh { .. } | AgyQuotaOutcome::Turned { .. }) {
        let _ = usage_store.record_manual_refresh_ms(RuntimeId::Agy, now);
    }
    outcome
}

async fn run_agy_usage(binary: &Path, limit: Duration) -> Result<std::process::Output, (QuotaErrorReason, String)> {
    let mut cmd = Command::new(binary);
    cmd.args(["usage", "--json"])
        .env_clear()
        .envs(&agy_launch_env())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    match tokio::time::timeout(limit, cmd.output()).await {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(err)) => Err((QuotaErrorReason::Failed, format!("failed to spawn `agy usage --json`: {err}"))),
        Err(_) => Err((QuotaErrorReason::Timeout, format!("`agy usage --json` timed out after {}s", limit.as_secs()))),
    }
}

fn keep_cache(usage_store: &UsageStore, reason: QuotaErrorReason, error: String, at_ms: i64) -> AgyQuotaOutcome {
    if let Err(err) = usage_store.record_quota_error(RuntimeId::Agy, reason.as_str(), at_ms) {
        warn!(error = %err, "the failed agy quota reading was not saved");
    }
    let cached = usage_store.load_quota(RuntimeId::Agy).ok().flatten();
    AgyQuotaOutcome::ErrorRetainedCache {
        reason,
        error,
        cached_groups: cached.map(|c| c.quota_groups).unwrap_or_default(),
    }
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
                QuotaErrorReason::Stopped.as_str(),
                observed_ms,
            );
            AgyQuotaOutcome::Turned {
                agy_version: agy_version.to_owned(),
                counters,
                cached_groups,
            }
        }
        AgyUsageReading::Failed(error) => {
            keep_cache(usage_store, QuotaErrorReason::of_message(&error), error, observed_ms)
        }
        AgyUsageReading::Drift(error) => {
            // Bosun's own words about the shape of the answer, so they name no account.
            warn!(agy_version = %agy_version, error = %error, "the answer of `agy usage --json` was not readable");
            keep_cache(usage_store, QuotaErrorReason::Unreadable, error, observed_ms)
        }
    }
}

// ---------------------------------------------------------------------------
// `agy acp` JSON-RPC 2.0 Adapter Driver (Interactive Permissions, Forms, Tools)
// ---------------------------------------------------------------------------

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
        _ => "agy",
    }
}

fn is_image_block(block: &Value) -> bool {
    matches!(block["type"].as_str(), Some("image" | "output_image"))
}

/// What a call returned: `rawOutput`, or the texts of its content. Pictures are only in the content, so they come
/// with either.
fn extract_acp_tool_output(call: &Value) -> Value {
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

fn merge_acp_tool_call(existing: Option<&Value>, update: &Value) -> Value {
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
            || matches!(raw_name, "edit_file" | "write_file")
        {
            let raw_path = raw_input
                .get("Path")
                .or_else(|| raw_input.get("path"))
                .or_else(|| merged_call.pointer("/content/0/path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let cls = classify_approval_path(project_root, raw_path);
            // Of an edit that is none of the two known ones, or that shows another file, only the first path is known.
            let one_file = matches!(raw_name, "edit_file" | "write_file")
                && merged_call["content"].as_array().is_some_and(|blocks| {
                    blocks.iter().filter(|block| block["type"] == "diff").all(|diff| diff["path"] == raw_path)
                });
            let temporary = cls.outside_project && crate::runtimes::risky_command::is_temporary(raw_path);
            let is_create =
                raw_name == "write_file" && !raw_path.is_empty() && !Path::new(raw_path).exists();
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

fn extract_acp_chunk_text(update: &Value) -> Option<String> {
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
pub fn parse_acp_session_updates(params: &Value) -> Vec<TurnEvent> {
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
                    code: "agy_picture_unreadable".into(),
                    text: "Antigravity sent a picture that Bosun cannot show".into(),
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

/// What the turn used, as its thread shows it. Thinking is counted apart, and is part of the output.
fn usage_row(result: Option<&Value>, model: Option<&str>, context: Option<(u64, u64)>) -> Option<Value> {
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
const RECEIPT_LIMIT: Duration = Duration::from_millis(if cfg!(test) { 1_500 } else { 60_000 });

#[derive(Default)]
struct AgyAdapterState {
    process: Option<Arc<AcpProcess>>,
    session_id: Option<String>,
    config: Option<RuntimeSessionConfig>,
}

/// Official `agy acp` JSON-RPC 2.0 adapter implementing `RuntimeAdapter` with idle release + resume,
/// interactive one-time approvals (`allow_once` / `cancelled`), `elicitation/create` form questions,
/// tool call/diff events, and `model` / `thought_level` config options.
pub struct AgyAcpAdapter {
    group: AgentGroup,
    state: Mutex<AgyAdapterState>,
    hooks: Arc<StdMutex<AgyHooks>>,
    interrupted: AtomicBool,
    closing: AtomicBool,
    signal: Arc<Notify>,
    /// The versions whose questions become cards.
    question_versions: &'static [&'static str],
}

impl AgyAcpAdapter {
    /// `questions` is the operator's `agyQuestions` setting.
    pub fn new(questions: bool) -> Self {
        Self::relaying(if questions { questions::RELAYED_VERSIONS } else { &[] })
    }

    fn relaying(question_versions: &'static [&'static str]) -> Self {
        Self {
            group: AgentGroup::default(),
            state: Mutex::default(),
            hooks: Arc::default(),
            interrupted: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            signal: Arc::default(),
            question_versions,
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
                    return answer.unwrap_or_else(|_| Err(outcome::gone()));
                }
                () = self.signal.notified() => {
                    if self.closing.load(Ordering::SeqCst) {
                        return Err(outcome::gone());
                    }
                }
                () = expired => {
                    proc.shutdown().await;
                    return Err(outcome::gone());
                }
                () = tokio::time::sleep_until(look) => look = proc.link.watch_silence(),
                () = tokio::time::sleep_until(receipt), if !received => {
                    received = true;
                    // Without an answer to wait for, the CLI stopped reading in the middle of the line.
                    if answer.is_none() || proc.link.receipts() == receipts {
                        proc.shutdown().await;
                        return Err(unconfirmed());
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

impl RuntimeAdapter for AgyAcpAdapter {
    fn runtime_id(&self) -> RuntimeId {
        RuntimeId::Agy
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
            let binary = Self::resolve_binary(&config)?;
            let effort = self.effort();
            let mut relaying = !self.question_versions.is_empty();
            let (proc, session_id) = loop {
                let proc = Arc::new(AcpProcess::spawn(
                    &binary,
                    &config.cwd,
                    config.thread_id.clone(),
                    Arc::clone(&self.hooks),
                    Arc::clone(&self.signal),
                    &self.group,
                    relaying,
                )?);
                match open_session(&proc, &config, effort, relaying.then_some(self.question_versions)).await {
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
                    AdapterError::Unavailable(RuntimeId::Agy, "session not initialized".into())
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
                    debug!(session = %sid, "agy acp session reopened");
                    self.state.lock().await.process.clone().ok_or_else(outcome::gone)?
                }
            };
            let link = Arc::clone(&proc.link);
            let sid = self.state.lock().await.session_id.clone().ok_or_else(outcome::gone)?;
            let rules = link.restrictive_rules();
            if !rules.is_empty() {
                return Err(outcome::rules(&rules));
            }

            // Apply updated model / thought_level before running the turn.
            let native = link.native.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(model) = model.filter(|m| native.model.as_ref() != Some(m)) {
                link.configure("model", &model, "model").await?;
            }
            if let Some(effort) = self.effort().map(model_effort_str) {
                if native.effort.as_deref() != Some(effort) {
                    link.configure("thought_level", effort, "thought level").await?;
                }
            }
            if link.halted().is_none() && link.needs_other_mode() {
                link.pin_mode().await?;
            }
            // Setting them may have shown another mode. The next message opens the session again.
            if let Some(failure) = link.halted().and_then(halt_failure) {
                return Err(failure);
            }
            if !link.in_native_mode() {
                proc.shutdown().await;
                return Err(outcome::permission(outcome::MODE));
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
            let forwarder = tokio::spawn(async move {
                let mut accumulated = String::new();
                let mut saw_usage_event = false;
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
                        TurnEvent::AssistantMessageCompleted { .. } if !accumulated.is_empty() => {
                            accumulated.push_str("\n\n");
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
                (accumulated, saw_usage_event, context)
            });

            let prompt = json!({ "sessionId": sid, "prompt": prompt_blocks });
            let res = self.prompt(&proc, prompt).await;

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
            let (accumulated, saw_usage_event, context) =
                forwarder.await.unwrap_or_else(|_| (String::new(), false, None));

            if let (Some(tx), Some(data)) = (&events_tx, usage_row(res.as_ref().ok(), active_model.as_deref(), context)) {
                let _ = tx.send(TurnEvent::Item {
                    item: new_interaction_id("use"),
                    kind: "usage".to_owned(),
                    status: "completed".to_owned(),
                    data,
                    native: Some(json!({ "provider": "agy", "thread": sid })),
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
            if let Some(failure) = link.halted().and_then(halt_failure) {
                return Err(failure);
            }
            let interrupted = stopped
                || link.halted().is_some()
                || match &res {
                    Ok(value) => value["stopReason"] == "cancelled",
                    Err(error) => matches!(error, AdapterError::Rpc { code: Some(-32800), .. }),
                };
            if !interrupted {
                let value = res.map_err(|error| outcome::classify(error, false))?;
                if let Some(failure) = outcome::stop_failure(value["stopReason"].as_str()) {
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

fn unconfirmed() -> AdapterError {
    outcome::failed(
        crate::thread_ops::FailureClass::TransportError,
        false,
        "Antigravity did not confirm it received the message",
    )
}

/// How a turn that Bosun stopped fails. A new rule only cancels it.
fn halt_failure(halt: Halt) -> Option<AdapterError> {
    match halt {
        Halt::Rules => None,
        Halt::Drift => Some(outcome::permission(outcome::DRIFT)),
        Halt::Quarantine => Some(outcome::permission(outcome::QUARANTINED)),
        Halt::Breach => Some(outcome::permission(outcome::UNMEDIATED)),
    }
}

/// Opens or resumes the session and brings it into the state a turn needs. `None` when the CLI was told
/// that its questions are shown, and its version is not one of `relayed`.
async fn open_session(
    proc: &AcpProcess,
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
        .map_err(|e| outcome::classify(e, false))?;
    if init["protocolVersion"] != 1 {
        return Err(outcome::failed(
            crate::thread_ops::FailureClass::RuntimeUnavailable,
            false,
            "Antigravity speaks a version of ACP that Bosun does not support",
        ));
    }
    let version = init["agentInfo"]["version"].as_str().map(str::to_owned);
    if let Some(failure) = quarantine::gate(link.data_dir().as_deref(), version.as_deref()) {
        return Err(AdapterError::Failed(RuntimeId::Agy, failure));
    }
    if relayed.is_some_and(|versions| !version.as_deref().is_some_and(|v| versions.contains(&v))) {
        return Ok(None);
    }
    *link.version.lock().unwrap_or_else(|e| e.into_inner()) = version;
    let capabilities = &init["agentCapabilities"];
    // Every later open continues the session.
    if !capabilities["sessionCapabilities"]["resume"].is_object() {
        return Err(outcome::failed(
            crate::thread_ops::FailureClass::RuntimeUnavailable,
            false,
            "Antigravity cannot resume sessions",
        ));
    }
    link.images.store(capabilities["promptCapabilities"]["image"] == true, Ordering::SeqCst);

    let mut params = json!({ "cwd": config.cwd, "mcpServers": [] });
    let resume = config.native_session_id.as_deref();
    let method = if let Some(existing) = resume {
        params["sessionId"] = json!(existing);
        "session/resume"
    } else {
        "session/new"
    };
    let opened =
        link.request(method, params).await.map_err(|e| outcome::classify(e, resume.is_some()))?;
    let session = link.session.lock().unwrap_or_else(|e| e.into_inner()).clone().ok_or_else(|| {
        AdapterError::Protocol(RuntimeId::Agy, "session/new returned no sessionId".into())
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
        link.configure("thought_level", model_effort_str(effort), "thought level").await?;
    }
    Ok(Some(session))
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
        let saved = || usage.load_quota(RuntimeId::Agy).unwrap().unwrap().last_error;
        assert_eq!(saved().as_deref(), Some("stopped"));

        // Another version read it since, and this one is back.
        usage.save_quota_good(RuntimeId::Agy, "agy_active", &[], now_ms + 600_000).unwrap();
        assert_eq!(saved(), None);
        fetch_agy_quota(Path::new("/nonexistent/agy"), "1.5.25", &usage, false, Some(now_ms + 700_000)).await;
        assert_eq!(saved().as_deref(), Some("stopped"));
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
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":1,"agentInfo":{{"name":"agy","version":"1.5.25"}},"agentCapabilities":{{"promptCapabilities":{{"image":true}},"sessionCapabilities":{{"resume":{{}}}}}}}}}}\n' "$id"
        ;;
      *'"method":"session/new"'*)
        id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"agy_sess_1","modes":{{"currentModeId":"default","availableModes":[]}}}}}}\n' "$id"
        ;;
      *'"method":"session/resume"'*)
        id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"agy_sess_1","modes":{{"currentModeId":"default","availableModes":[]}}}}}}\n' "$id"
        ;;
      *'"method":"session/prompt"'*)
        id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
        printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy_sess_1","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"agy-ok"}}}}}}}}\n'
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
        crate::test_program::write(&stub, script).unwrap();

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
        let adapter = AgyAcpAdapter::new(true);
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
    fn agy_never_selects_a_lasting_or_ambiguous_option() {
        let option = |kind: &str, id: &str| json!({ "kind": kind, "optionId": id });
        let (allow, reject) = (option("allow_once", "yes"), option("reject_once", "no"));
        let chosen = |options: &[Value]| link::one_time_options(&json!({ "options": options }));
        assert_eq!(chosen(&[option("allow_always", "always"), allow.clone(), reject.clone()]), Some(("yes".into(), "no".into())));
        for options in [
            vec![option("allow_always", "always"), option("reject_always", "never")],
            vec![allow.clone()],
            vec![allow.clone(), option("allow_once", "also"), reject.clone()],
            vec![allow.clone(), option("reject_once", "yes")],
            vec![allow, reject, option("allow_always", "")],
        ] {
            assert_eq!(chosen(&options), None, "{options:?}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_acp_interactive_permission_elicitation_tools_and_thought_level() {
        use crate::approvals::{InteractionBroker, PermissionPolicyStore};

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
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":1,"agentInfo":{{"name":"agy","version":"1.5.25"}},"agentCapabilities":{{"promptCapabilities":{{"image":true}},"sessionCapabilities":{{"resume":{{}}}}}}}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"agy_int_1","modes":{{"currentModeId":"default","availableModes":[]}}}}}}\n' "$id"
      ;;
    *'"method":"session/set_config_option"'*)
      case "$line" in
        *'"configId":"model"'*'"value":"gemini-3-pro"'*) saw_model=1 ;;
        *'"configId":"thought_level"'*'"value":"high"'*) saw_thought=1 ;;
      esac
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"configOptions":[{{"id":"model","name":"Model","type":"select","currentValue":"gemini-3-pro","options":[{{"value":"gemini-3-pro","name":"Pro"}}]}},{{"id":"thought_level","name":"Thought level","type":"select","currentValue":"high","options":[{{"value":"high","name":"High"}}]}}]}}}}\n' "$id"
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
      printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy_int_1","update":{{"sessionUpdate":"tool_call","toolCallId":"tc_1","title":"run_command","name":"run_command","kind":"execute","status":"in_progress","rawInput":{{"CommandLine":"cargo check"}}}}}}}}\n'
      # 2. Request permission offering allow_always AND allow_once -> MUST pick allow_once!
      printf '{{"jsonrpc":"2.0","id":701,"method":"session/request_permission","params":{{"sessionId":"agy_int_1","toolCall":{{"toolCallId":"tc_1","name":"run_command","kind":"execute","rawInput":{{"CommandLine":"cargo check"}}}},"options":[{{"kind":"allow_always","name":"allow_always","optionId":"opt_always"}},{{"kind":"allow_once","name":"allow_once","optionId":"opt_once"}},{{"kind":"reject_once","name":"reject_once","optionId":"opt_reject"}}]}}}}\n'
      IFS= read -r perm1
      case "$perm1" in
        *'"id":701'*'"optionId":"opt_once"'*) ;;
        *) echo "expected opt_once, got: $perm1" >&2; exit 96 ;;
      esac
      # 3. Request permission offering ONLY allow_always -> MUST reply cancelled!
      printf '{{"jsonrpc":"2.0","id":702,"method":"session/request_permission","params":{{"sessionId":"agy_int_1","toolCall":{{"toolCallId":"tc_2","name":"run_command","kind":"execute","rawInput":{{"CommandLine":"rm -rf /tmp/x"}}}},"options":[{{"kind":"allow_always","name":"allow_always","optionId":"opt_always_only"}}]}}}}\n'
      IFS= read -r perm2
      case "$perm2" in
        *'"id":702'*'"outcome":"cancelled"'*) ;;
        *) echo "expected cancelled when only allow_always offered, got: $perm2" >&2; exit 97 ;;
      esac
      # 4. Elicitation form question
      printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy_int_1","update":{{"sessionUpdate":"tool_call","toolCallId":"tc_q","title":"ask_question","name":"ask_question","kind":"other","status":"in_progress"}}}}}}\n'
      printf '{{"jsonrpc":"2.0","id":703,"method":"elicitation/create","params":{{"sessionId":"agy_int_1","toolCallId":"tc_q","mode":"form","message":"Deployment choice","requestedSchema":{{"type":"object","properties":{{"q1":{{"type":"string","title":"Select region","oneOf":[{{"const":"us_east","title":"US East"}},{{"const":"eu_west","title":"EU West"}}]}},"q1_other":{{"type":"string"}}}}}}}}}}\n'
      IFS= read -r q_reply
      case "$q_reply" in
        *'"id":703'*'"action":"accept"'*'"q1":"eu_west"'*) ;;
        *) echo "expected accept eu_west, got: $q_reply" >&2; exit 98 ;;
      esac
      # 5. Tool call update with diff + completion + context usage update
      printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy_int_1","update":{{"sessionUpdate":"tool_call","toolCallId":"tc_edit","title":"edit_file","name":"edit_file","kind":"edit","status":"completed","rawInput":{{"Path":"{edit}"}},"content":[{{"type":"diff","path":"{edit}","oldText":"let x = 1;","newText":"let x = 2;"}}]}}}}}}\n'
      printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy_int_1","update":{{"sessionUpdate":"usage_update","used":4200,"size":1000000}}}}}}\n'
      printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy_int_1","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"agy-interactive-ok"}}}}}}}}\n'
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"stopReason":"end_turn"}}}}\n' "$id"
      ;;
  esac
done
"#,
            edit = edit_path.display()
        );
        crate::test_program::write(&stub, script).unwrap();

        let store = Arc::new(
            PermissionPolicyStore::open(home.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&store))));

        let adapter = AgyAcpAdapter::relaying(&["1.5.25"]);
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&store),
            project_id: Some("prj_a".into()),
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });
        adapter.set_session_extras(RuntimeSessionExtras {
            message_item: None,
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

        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let stub = dir.path().join("fake-agy-decline.sh");

        let script = r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentInfo":{"name":"agy","version":"1.5.25"},"agentCapabilities":{"promptCapabilities":{"image":true},"sessionCapabilities":{"resume":{}}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"agy_decl_1","modes":{"currentModeId":"default","availableModes":[]}}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","id":801,"method":"session/request_permission","params":{"sessionId":"agy_decl_1","toolCall":{"toolCallId":"tc_d1","name":"run_command","kind":"execute","rawInput":{"CommandLine":"rm -rf build"}},"options":[{"kind":"allow_once","name":"allow_once","optionId":"once_1"},{"kind":"reject_once","name":"reject_once","optionId":"no_1"}]}}\n'
      IFS= read -r p_reply
      case "$p_reply" in
        *'"id":801'*'"optionId":"no_1"'*) ;;
        *) echo "expected no_1, got: $p_reply" >&2; exit 91 ;;
      esac
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy_decl_1","update":{"sessionUpdate":"tool_call","toolCallId":"tc_d2","title":"ask_question","name":"ask_question","kind":"other","status":"in_progress"}}}\n'
      printf '{"jsonrpc":"2.0","id":802,"method":"elicitation/create","params":{"sessionId":"agy_decl_1","toolCallId":"tc_d2","mode":"form","message":"Optional","requestedSchema":{"type":"object","properties":{"q1":{"type":"string","title":"Proceed?","oneOf":[{"const":"yes","title":"Yes"}]},"q1_other":{"type":"string"}}}}}\n'
      IFS= read -r q_reply
      case "$q_reply" in
        *'"id":802'*'"action":"decline"'*) ;;
        *) echo "expected decline, got: $q_reply" >&2; exit 92 ;;
      esac
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy_decl_1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"declined-cleanly"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
  esac
done
"#;
        crate::test_program::write(&stub, script).unwrap();

        let store = Arc::new(
            PermissionPolicyStore::open(home.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&store))));

        let adapter = AgyAcpAdapter::relaying(&["1.5.25"]);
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
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentInfo":{"name":"agy","version":"1.5.30"},"agentCapabilities":{"promptCapabilities":{"image":true},"sessionCapabilities":{"resume":{}}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"agy_usage_sess_1","modes":{"currentModeId":"default","availableModes":[]},"configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"}]}]}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy_usage_sess_1","update":{"sessionUpdate":"usage_update","used":12000,"size":1000000}}}\n'
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy_usage_sess_1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"pong"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":12780,"outputTokens":23,"cachedReadTokens":10000,"cachedWriteTokens":0,"thoughtTokens":21,"totalTokens":12803}}}\n' "$id"
      ;;
  esac
done
"#;
        crate::test_program::write(&stub, script).unwrap();

        let adapter = AgyAcpAdapter::new(true);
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
        let row = events.iter().find_map(|e| match e {
            TurnEvent::Item { kind, data, .. } if kind == "usage" => Some(data),
            _ => None,
        });
        assert_eq!(row, Some(&json!({
            "model": "gemini-4-neon", "input": 12_780, "cachedInput": 10_000, "output": 23, "reasoning": 21,
            "context": { "used": 12_000, "size": 1_000_000 },
        })));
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
        crate::test_program::write(&stub, script).unwrap();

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

    #[cfg(unix)]
    #[tokio::test]
    async fn every_failed_reading_keeps_the_last_numbers_and_says_why() {
        use QuotaErrorReason::*;
        let dir = tempfile::tempdir().unwrap();
        let usage = UsageStore::open_in_memory().unwrap();
        let now_ms = 1_734_000_000_000i64;
        let good = parse_agy_usage_output(&sample_agy_usage_json(now_ms / 1000, 0, 0, 0.91, 86_400), Some(0), now_ms);
        apply_agy_usage_reading("1.5.25", good, &usage, now_ms);
        let reading = |groups: Value| json!({
            "status": "SUCCESS", "num_turns": 0,
            "usage": { "input_tokens": 0, "output_tokens": 0, "thinking_tokens": 0, "cache_read_tokens": 0, "total_tokens": 0 },
            "command": { "name": "usage", "data": { "groups": groups } }
        });
        let cases = [
            ("echo 'dial tcp: lookup example.test: no such host' >&2; exit 1".to_owned(), Network),
            ("echo '{\"status\":\"ERROR\",\"error\":\"connection refused\"}'; exit 1".to_owned(), Network),
            ("echo 'context deadline exceeded' >&2; exit 1".to_owned(), Timeout),
            ("exit 3".to_owned(), Failed),
            ("echo 'Not JSON'".to_owned(), Unreadable),
            (format!("echo '{}'", reading(json!([{ "name": "Gemini", "buckets": "?" }]))), Unreadable),
            (format!("echo '{}'", reading(json!([]))), Unreadable),
        ];
        let mut at = now_ms;
        let check = |outcome: AgyQuotaOutcome, expected: QuotaErrorReason, at: i64| {
            let AgyQuotaOutcome::ErrorRetainedCache { reason, cached_groups, .. } = outcome else {
                panic!("{expected:?}: {outcome:?}");
            };
            assert_eq!(reason, expected);
            assert_eq!(cached_groups[0].windows[0].remaining, Some(0.91));
            let saved = usage.load_quota(RuntimeId::Agy).unwrap().unwrap();
            assert_eq!((saved.last_error.as_deref(), saved.last_error_at), (Some(expected.as_str()), Some(at)));
            assert_eq!((saved.observed_at, saved.quota_groups), (now_ms, cached_groups));
        };
        for (i, (script, expected)) in cases.into_iter().enumerate() {
            at += 1_000;
            let stub = dir.path().join(format!("agy{i}"));
            crate::test_program::write(&stub, format!("#!/bin/sh\n{script}\n")).unwrap();
            check(fetch_agy_quota(&stub, "1.5.25", &usage, true, Some(at)).await, expected, at);
        }
        let silent = dir.path().join("silent");
        crate::test_program::write(&silent, "#!/bin/sh\nexec sleep 30\n").unwrap();
        let (reason, _) = run_agy_usage(&silent, Duration::from_millis(200)).await.unwrap_err();
        assert_eq!(reason, Timeout);
        check(fetch_agy_quota(Path::new("/nonexistent/agy"), "1.5.25", &usage, true, Some(at + 1)).await, Failed, at + 1);

        let turned = parse_agy_usage_output(&sample_agy_usage_json(at / 1000, 0, 12, 0.8, 3600), Some(0), at + 2);
        apply_agy_usage_reading("1.5.25", turned, &usage, at + 2);
        assert_eq!(usage.load_quota(RuntimeId::Agy).unwrap().unwrap().last_error.as_deref(), Some("stopped"));
    }
}
