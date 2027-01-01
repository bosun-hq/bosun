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
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;
use tracing::warn;

use crate::approvals::{QuestionAnswerEntry, QuestionDef, QuestionOptionDef};
use crate::protocol::{LimitWindowKind, RuntimeId, RuntimeQuotaGroup, RuntimeQuotaWindow};
use crate::quota::QuotaErrorReason;
use crate::runtimes::acp::dialect::{self, Dialect, EditTool, Modes};
use crate::runtimes::acp::AcpAdapter;
use crate::runtimes::{
    is_native_secret_prompt, is_secret_text_heuristic, merge_extra_env, new_interaction_id, scrubbed_base_env, TurnEvent,
};
use crate::store::UsageStore;

#[cfg(test)]
use crate::runtimes::acp::testing::*;
#[cfg(test)]
use in_words_of_agy::{outcome, parse_acp_session_updates, quarantine};

#[cfg(all(test, unix))]
mod lifecycle_tests;
pub(crate) mod drawn;
pub(crate) mod questions;

/// The adapter of Antigravity is the shared one, speaking its dialect.
pub type AgyAcpAdapter = AcpAdapter;

impl AgyAcpAdapter {
    /// An adapter of Antigravity. `questions` is the operator's `agyQuestions` setting.
    pub fn new(questions: bool) -> Self {
        Self::relaying(if questions { questions::RELAYED_VERSIONS } else { &[] })
    }

    fn relaying(question_versions: &'static [&'static str]) -> Self {
        Self::speaking(&DIALECT, question_versions)
    }
}

pub(crate) static DIALECT: Dialect = Dialect {
    id: RuntimeId::Agy,
    args: &["acp"],
    files: &[],
    env: agy_launch_env_with_extra,
    version: Some(|init| init["agentInfo"]["version"].as_str().map(str::to_owned)),
    refuses,
    sign_in: dialect::no_sign_in,
    // A session opens only with a sign-in.
    signed_in: |_, session| {
        let opened = |new: &&Value| new["sessionId"].is_string() || super::catalog::normalize_agy_acp_models(new).is_some();
        session.filter(opened).map(|_| true)
    },
    session_meta: dialect::no_meta,
    loads: false,
    modes: Some(Modes { asks: "default", reviews: Some("auto") }),
    tool: dialect::no_tool,
    report: dialect::no_report,
    log: None,
    edits: &[
        EditTool { name: "edit_file", path: "Path", old: Some("Target"), new: "Replacement", everywhere: None },
        EditTool { name: "write_file", path: "Path", old: None, new: "Content", everywhere: None },
    ],
    paths: &["Path", "path"],
    empty_means_new: false,
    sums_usage: false,
    settings: ".gemini",
    is_agy: true,
    failure: dialect::no_failure,
};

fn refuses(version: Option<&str>) -> Option<String> {
    let Some(version) = version.filter(|v| is_canonical_version(v)) else {
        return Some("did not report a version Bosun can check".to_owned());
    };
    (!agy_version_is_supported(version))
        .then(|| format!("{version} is older than {AGY_MINIMUM_VERSION}, the oldest version Bosun supports"))
}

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

/// The driver as the tests of Antigravity knew it before it served other CLIs, with the texts of that time.
#[cfg(test)]
mod in_words_of_agy {
    use super::*;

    pub(super) fn parse_acp_session_updates(params: &Value) -> Vec<TurnEvent> {
        crate::runtimes::acp::parse_acp_session_updates(&DIALECT, params)
    }

    pub(super) mod outcome {
        pub const DRIFT: &str = "Antigravity left its approval mode; the turn was stopped";
        pub const UNMEDIATED: &str = "Antigravity reported an action that did not match Bosun's answer to its request";
        pub const QUARANTINED: &str = "This Antigravity version was stopped on this writer";
    }

    pub(super) mod quarantine {
        pub fn stop(dir: &std::path::Path, version: &str, breach: &crate::runtimes::acp::integrity::Breach) {
            crate::runtimes::acp::quarantine::stop(&super::DIALECT, dir, version, breach);
        }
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
