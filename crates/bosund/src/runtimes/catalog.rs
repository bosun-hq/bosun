//! Official non-turn model catalog & Codex quota probes for V1's 3 active runtimes:
//! - Codex (`codex app-server`): `initialize` -> `account/read` + `model/list` + `account/rateLimits/read`
//! - Claude Code (`claude --print --bare --input-format stream-json --output-format stream-json`):
//!   SDK `initialize` + `get_settings` control requests
//! - Antigravity (`agy acp` with `AGY_CLI_DISABLE_AUTO_UPDATE=true`):
//!   `initialize` -> `session/new` (empty temp dir, zero turns) -> `session/delete|close`
//!
//! Never executes a user prompt or spends a model turn. Never scrapes private DBs or OAuth files.

use chrono::Utc;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tracing::debug;

use crate::config::user_home;
use crate::protocol::{
    LimitWindowKind, LoginState, ModelEffort, RuntimeId, RuntimeLimitSummary, RuntimeModel,
};
use crate::quota::QuotaErrorReason;
use crate::runtimes::acp::dialect::Dialect;
use crate::runtimes::codex::{codex_launch_env, CODEX_NO_TELEMETRY_ARGS};
use crate::service::uuid_v4;

pub const CODEX_PROBE_TIMEOUT_SECS: u64 = 15;
pub const CLAUDE_PROBE_TIMEOUT_SECS: u64 = 15;
pub const AGY_CATALOG_PROBE_TIMEOUT_SECS: u64 = 25;

const MAX_MODELS: usize = 32;
const MAX_LABEL_CHARS: usize = 40;
const MAX_DESC_CHARS: usize = 80;

const CANONICAL_EFFORTS: [ModelEffort; 5] = [
    ModelEffort::Low,
    ModelEffort::Medium,
    ModelEffort::High,
    ModelEffort::Xhigh,
    ModelEffort::Max,
];

fn parse_effort(s: &str) -> Option<ModelEffort> {
    match s {
        "low" => Some(ModelEffort::Low),
        "medium" => Some(ModelEffort::Medium),
        "high" => Some(ModelEffort::High),
        "xhigh" => Some(ModelEffort::Xhigh),
        "max" => Some(ModelEffort::Max),
        _ => None,
    }
}

fn clean_text(raw: Option<&str>, max_chars: usize) -> Option<String> {
    let s = raw?;
    let collapsed: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.chars().any(|c| c.is_control()) {
        return None;
    }
    let truncated: String = collapsed.chars().take(max_chars).collect();
    if truncated.is_empty() {
        None
    } else {
        Some(truncated)
    }
}

pub(crate) fn is_valid_model_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn ordered_efforts(raw: &[&str]) -> Vec<ModelEffort> {
    let set: HashSet<ModelEffort> = raw.iter().filter_map(|s| parse_effort(s)).collect();
    CANONICAL_EFFORTS
        .into_iter()
        .filter(|e| set.contains(e))
        .collect()
}

/// Ensures wire-protocol invariants enforced by `@bosun/identity` `readRuntimeModels`:
/// 1..=32 unique models, valid labels/descriptions, ordered efforts, and EXACTLY ONE `default: true`.
fn finalize_catalog(mut models: Vec<RuntimeModel>, require_native_default: bool) -> Option<Vec<RuntimeModel>> {
    if models.is_empty() {
        return None;
    }
    let default_idx = models.iter().position(|m| m.default == Some(true));
    if require_native_default && default_idx.is_none() {
        return None;
    }
    let chosen_id = models[default_idx.unwrap_or(0)].id.clone();

    if models.len() > MAX_MODELS {
        let mut visible = models.drain(..MAX_MODELS).collect::<Vec<_>>();
        if !visible.iter().any(|m| m.id == chosen_id) {
            if let Some(chosen) = models.into_iter().find(|m| m.id == chosen_id) {
                visible[MAX_MODELS - 1] = chosen;
            }
        }
        models = visible;
    }

    for m in &mut models {
        m.default = if m.id == chosen_id { Some(true) } else { None };
        // Ensure default_effort is always present in efforts.
        if let Some(def) = m.default_effort {
            if !m.efforts.as_ref().is_some_and(|e| e.contains(&def)) {
                m.default_effort = None;
            }
        }
        if m.efforts.as_ref().is_some_and(Vec::is_empty) {
            m.efforts = None;
        }
    }
    Some(models)
}

// ---------------------------------------------------------------------------
// 1. Codex (`codex app-server`) Model Catalog + Rate-Limit Normalization & Probe
// ---------------------------------------------------------------------------

/// Normalizes Codex `model/list` rows into `@bosun/identity`-compatible `RuntimeModel`s.
pub fn normalize_codex_models(rows: &[Value]) -> Option<Vec<RuntimeModel>> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for row in rows {
        let obj = row.as_object()?;
        if obj.get("hidden").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let id = obj
            .get("model")
            .or_else(|| obj.get("id"))
            .and_then(Value::as_str)?;
        if !is_valid_model_id(id) || !seen.insert(id.to_owned()) {
            continue;
        }
        let label = clean_text(
            obj.get("displayName")
                .and_then(Value::as_str)
                .or(Some(id)),
            MAX_LABEL_CHARS,
        )?;
        let description = clean_text(
            obj.get("description").and_then(Value::as_str),
            MAX_DESC_CHARS,
        );
        let raw_efforts: Vec<&str> = obj
            .get("supportedReasoningEfforts")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|e| {
                        e.as_str()
                            .or_else(|| e.get("reasoningEffort").and_then(Value::as_str))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let efforts = ordered_efforts(&raw_efforts);
        let default_effort = obj
            .get("defaultReasoningEffort")
            .and_then(Value::as_str)
            .and_then(parse_effort)
            .filter(|e| efforts.contains(e));

        let fast = obj
            .get("serviceTiers")
            .and_then(Value::as_array)
            .map(|tiers| {
                tiers.iter().any(|t| {
                    matches!(
                        t.get("id").and_then(Value::as_str),
                        Some("fast") | Some("priority")
                    )
                })
            })
            .unwrap_or_else(|| {
                obj.get("additionalSpeedTiers")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("fast")))
            });

        let is_default = obj.get("isDefault").and_then(Value::as_bool) == Some(true);

        out.push(RuntimeModel {
            id: id.to_owned(),
            label,
            description,
            default: if is_default { Some(true) } else { None },
            efforts: if efforts.is_empty() {
                None
            } else {
                Some(efforts)
            },
            default_effort,
            no_efforts: None,
            fast: if fast { Some(true) } else { None },
        });
    }

    finalize_catalog(out, false)
}

/// Makes the model of the user's `config.toml` the default. A model of the user's own provider is
/// missing from Codex's list, so it is added.
fn prefer_configured_model(models: &mut Option<Vec<RuntimeModel>>, config: &Value) {
    let Some(id) = config["model"].as_str().filter(|id| is_valid_model_id(id)) else {
        return;
    };
    let mut list = models.take().unwrap_or_default();
    let mut model = match list.iter().position(|model| model.id == id) {
        Some(at) => list.remove(at),
        None => RuntimeModel {
            id: id.to_owned(),
            label: id.to_owned(),
            description: None,
            default: None,
            efforts: None,
            default_effort: None,
            no_efforts: None,
            fast: None,
        },
    };
    let effort = config["model_reasoning_effort"].as_str().and_then(parse_effort);
    if let Some(effort) = effort.filter(|effort| model.efforts.as_ref().is_some_and(|all| all.contains(effort))) {
        model.default_effort = Some(effort);
    }
    for other in &mut list {
        other.default = None;
    }
    model.default = Some(true);
    list.insert(0, model);
    *models = finalize_catalog(list, false);
}

pub(super) fn parse_codex_reset_ms(val: Option<&Value>) -> Option<i64> {
    let n = val?.as_f64().filter(|x| x.is_finite() && *x > 0.0)?;
    // Codex reports `resetsAt` in Unix seconds; guard if already ms.
    let ms = if n < 1_000_000_000_000.0 {
        (n * 1000.0).round() as i64
    } else {
        n.round() as i64
    };
    if ms > 0 { Some(ms) } else { None }
}

fn map_codex_window_kind(slot: &str, minutes: Option<i64>) -> LimitWindowKind {
    if let Some(m) = minutes {
        if m == 300 {
            return LimitWindowKind::FiveHour;
        }
        if m == 10_080 {
            return LimitWindowKind::Weekly;
        }
    }
    match slot {
        "primary" => LimitWindowKind::Primary,
        "secondary" => LimitWindowKind::Secondary,
        _ => LimitWindowKind::Unknown,
    }
}

/// Parses Codex `account/rateLimits/read` result ONLY when its claimed `accountId` (if present)
/// matches the verified `expected_workspace` (`workspaceRouting.chatgptAccountId`) from the same
/// `account/read` session, preventing cross-account quota misattribution across account switches.
pub fn parse_bound_codex_rate_limits(
    raw: &Value,
    expected_workspace: Option<&str>,
    observed_at_ms: i64,
) -> Vec<RuntimeLimitSummary> {
    let Some(expected) = expected_workspace.filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let claimed = raw
        .get("accountId")
        .or_else(|| raw.pointer("/rateLimits/accountId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    if let Some(claimed_ws) = claimed {
        if claimed_ws != expected {
            return Vec::new();
        }
    }
    parse_codex_rate_limits(raw, observed_at_ms)
}

/// Parses Codex `account/rateLimits/read` result into `RuntimeLimitSummary` windows.
pub fn parse_codex_rate_limits(raw: &Value, observed_at_ms: i64) -> Vec<RuntimeLimitSummary> {
    let Some(root) = raw.as_object() else {
        return Vec::new();
    };

    // The account's own bucket is `"codex"`. A bucket of one model says nothing about the account.
    let account_wide = |bucket: &&serde_json::Map<String, Value>| {
        let id = bucket.get("limitId").or_else(|| bucket.get("limit_id")).and_then(Value::as_str);
        id.is_none_or(|id| id == "codex")
    };
    let by_id = root.get("rateLimitsByLimitId").and_then(Value::as_object);
    let nested = by_id.is_some() || root.contains_key("rateLimits");
    let bucket = by_id
        .and_then(|by_id| by_id.get("codex"))
        .and_then(Value::as_object)
        .or_else(|| root.get("rateLimits").and_then(Value::as_object).filter(account_wide))
        .or_else(|| (!nested).then_some(root).filter(account_wide));

    let Some(bucket) = bucket else {
        return Vec::new();
    };

    let mut out = Vec::new();
    let mut seen_kinds = HashSet::new();
    for slot in ["primary", "secondary"] {
        let Some(w) = bucket.get(slot).and_then(Value::as_object) else {
            continue;
        };
        let used_percent = w
            .get("usedPercent")
            .or_else(|| w.get("used_percent"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0);
        let Some(used_pct) = used_percent else {
            continue;
        };
        let minutes = w
            .get("windowDurationMins")
            .or_else(|| w.get("window_minutes"))
            .and_then(Value::as_i64)
            .filter(|&m| m > 0);
        let kind = map_codex_window_kind(slot, minutes);
        if !seen_kinds.insert(kind) {
            continue;
        }
        let remaining = (1.0 - used_pct / 100.0).clamp(0.0, 1.0);
        let reset_at = parse_codex_reset_ms(w.get("resetsAt").or_else(|| w.get("resets_at")));
        out.push(RuntimeLimitSummary {
            window: kind,
            remaining: Some(remaining),
            reset_at,
            observed_at: Some(observed_at_ms),
            limited: used_pct >= 100.0,
        });
    }
    // Codex can stop an account while its windows still have room, for example at a spending limit.
    let blocked = root.get("ordinaryUsageAllowed") == Some(&Value::Bool(false))
        || bucket.get("spendControlReached") == Some(&Value::Bool(true))
        || bucket.get("rateLimitReachedType").is_some_and(Value::is_string);
    if blocked && !out.iter().any(|limit| limit.limited) {
        out.push(RuntimeLimitSummary {
            window: LimitWindowKind::Unknown,
            remaining: None,
            reset_at: None,
            observed_at: Some(observed_at_ms),
            limited: true,
        });
    }
    out
}

#[derive(Debug, Default, Clone)]
pub struct CodexLiveProbe {
    pub login: Option<LoginState>,
    pub api_key_auth: bool,
    pub account_id: Option<String>,
    pub models: Option<Vec<RuntimeModel>>,
    /// Codex was asked for its limits, which only a subscription with a known identity is.
    pub quota_asked: bool,
    /// Why Codex could not be asked, or gave no limits.
    pub failure: Option<QuotaErrorReason>,
    pub limits: Vec<RuntimeLimitSummary>,
}

pub(super) async fn write_json_line(stdin: &mut ChildStdin, payload: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())
}

pub(super) async fn read_rpc_response(
    lines: &mut Lines<BufReader<ChildStdout>>,
    expected_id: u64,
) -> Result<Value, String> {
    while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        // Each side numbers its own requests, so a request can carry the same ID.
        if msg.get("method").is_none() && msg.get("id").and_then(Value::as_u64) == Some(expected_id) {
            if let Some(err) = msg.get("error") {
                return Err(format!("rpc error: {err}"));
            }
            return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
        }
    }
    Err("eof waiting for rpc response".to_owned())
}

/// Spawns a short-lived `codex app-server` over stdio to read account login, model catalog, and rate limits.
pub async fn probe_codex_live(binary: &Path, timeout_secs: u64) -> CodexLiveProbe {
    probe_codex_live_with_usage(binary, timeout_secs, true).await
}

pub async fn probe_codex_live_with_usage(
    binary: &Path,
    timeout_secs: u64,
    read_usage: bool,
) -> CodexLiveProbe {
    let fut = probe_codex_live_inner(binary, read_usage);
    match tokio::time::timeout(Duration::from_secs(timeout_secs), fut).await {
        Ok(res) => res,
        Err(_) => {
            debug!("codex app-server live catalog probe timed out");
            CodexLiveProbe { failure: Some(QuotaErrorReason::Timeout), ..Default::default() }
        }
    }
}

async fn probe_codex_live_inner(binary: &Path, read_usage: bool) -> CodexLiveProbe {
    let mut args = vec![
        "app-server".to_owned(),
        "--listen".to_owned(),
        "stdio://".to_owned(),
    ];
    args.extend(CODEX_NO_TELEMETRY_ARGS.iter().map(|s| (*s).to_owned()));

    let mut cmd = Command::new(binary);
    cmd.args(&args)
        .current_dir(user_home())
        .env_clear()
        .envs(codex_launch_env())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let Ok(mut child) = cmd.spawn() else {
        return CodexLiveProbe::default();
    };
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        let _ = child.kill().await;
        return CodexLiveProbe::default();
    };
    let mut lines = BufReader::new(stdout).lines();

    let result = (async {
        let mut probe = CodexLiveProbe::default();

        // 1. initialize + initialized
        write_json_line(
            &mut stdin,
            &json!({
                "id": 1,
                "method": "initialize",
                "params": {
                    "clientInfo": { "name": "Bosun", "title": "Bosun", "version": crate::VERSION },
                    "capabilities": {
                        "experimentalApi": true,
                        "requestAttestation": false,
                        "explicitGatewayOauth": true
                    }
                }
            }),
        )
        .await?;
        let _ = read_rpc_response(&mut lines, 1).await?;
        write_json_line(&mut stdin, &json!({ "method": "initialized" })).await?;

        // 2. account/read
        write_json_line(
            &mut stdin,
            &json!({
                "id": 2,
                "method": "account/read",
                "params": { "refreshToken": false }
            }),
        )
        .await?;
        let acc_res = read_rpc_response(&mut lines, 2).await?;
        // A provider from `config.toml` may need no account.
        let needs_account = acc_res["requiresOpenaiAuth"] != false;
        let no_account = serde_json::Map::new();
        let account_obj =
            acc_res.get("account").and_then(Value::as_object).or((!needs_account).then_some(&no_account));
        let Some(account) = account_obj else {
            // Codex also names no account while the system keychain is locked or refuses it.
            write_json_line(
                &mut stdin,
                &json!({ "id": 3, "method": "config/read", "params": { "includeLayers": false } }),
            )
            .await?;
            let config = read_rpc_response(&mut lines, 3).await?;
            let store = config["config"]["cli_auth_credentials_store"].as_str().unwrap_or("file");
            probe.login = (store == "file").then_some(LoginState::LoggedOut);
            return Ok::<_, String>(probe);
        };
        let acc_type = account.get("type").and_then(Value::as_str).unwrap_or("");
        let mut verified_workspace: Option<String> = None;
        if acc_type == "apiKey" {
            probe.login = Some(LoginState::Unknown);
            probe.api_key_auth = true;
        } else {
            probe.login = Some(LoginState::LoggedIn);
            if read_usage && acc_type == "chatgpt" {
                // Earlier versions do not tell whose limits they would report.
                probe.failure = Some(QuotaErrorReason::Outdated);
                let user_id = acc_res
                    .get("userId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty());
                let workspace = acc_res
                    .pointer("/workspaceRouting/chatgptAccountId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty());
                if let (Some(u), Some(w)) = (user_id, workspace) {
                    verified_workspace = Some(w.to_owned());
                    probe.failure = None;
                    probe.account_id = Some(crate::usage_history::account_id(
                        RuntimeId::Codex,
                        &crate::usage_history::codex_account_key(u, w),
                    ));
                }
            }
        }

        // 3. model/list (paginated up to 8 pages)
        let mut raw_models: Vec<Value> = Vec::new();
        let mut seen_cursors: HashSet<String> = HashSet::new();
        let mut cursor: Option<String> = None;
        let mut next_id: u64 = 3;
        for _ in 0..8 {
            let req_id = next_id;
            next_id += 1;
            let mut params = json!({ "limit": 32, "includeHidden": false });
            if let Some(ref c) = cursor {
                params["cursor"] = json!(c);
            }
            if write_json_line(
                &mut stdin,
                &json!({ "id": req_id, "method": "model/list", "params": params }),
            )
            .await
            .is_err()
            {
                break;
            }
            let Ok(page) = read_rpc_response(&mut lines, req_id).await else {
                break;
            };
            let Some(data) = page.get("data").and_then(Value::as_array) else {
                break;
            };
            if data.len() > 32 {
                break;
            }
            raw_models.extend(data.iter().cloned());
            match page.get("nextCursor") {
                Some(Value::String(c)) if !c.is_empty() && seen_cursors.insert(c.clone()) => {
                    cursor = Some(c.clone());
                }
                _ => break,
            }
        }
        if !raw_models.is_empty() {
            probe.models = normalize_codex_models(&raw_models);
        }

        // 4. config/read: the model that the user chose for Codex itself
        let config_id = next_id;
        next_id += 1;
        let request = json!({
            "id": config_id,
            "method": "config/read",
            "params": { "includeLayers": false }
        });
        if write_json_line(&mut stdin, &request).await.is_ok() {
            let answer = read_rpc_response(&mut lines, config_id);
            if let Ok(Ok(config)) = tokio::time::timeout(Duration::from_secs(3), answer).await {
                prefer_configured_model(&mut probe.models, &config["config"]);
            }
        }

        // 5. account/rateLimits/read (subscription accounts with verified identity only)
        if read_usage && !probe.api_key_auth && probe.account_id.is_some() {
            probe.quota_asked = true;
            let rl_id = next_id;
            if write_json_line(
                &mut stdin,
                &json!({
                    "id": rl_id,
                    "method": "account/rateLimits/read",
                    "params": { "excludeResetCreditDetails": true, "supportsLunaReserve": false }
                }),
            )
            .await
            .is_ok()
            {
                // The answer names the workspace at most, never the user, who can have changed since.
                let same_user = |after: &Value| {
                    after["userId"] == acc_res["userId"] && after["workspaceRouting"] == acc_res["workspaceRouting"]
                };
                let limits = read_rpc_response(&mut lines, rl_id).await;
                let ask = json!({ "id": rl_id + 1, "method": "account/read", "params": { "refreshToken": false } });
                let after = match write_json_line(&mut stdin, &ask).await {
                    Ok(()) => read_rpc_response(&mut lines, rl_id + 1).await.unwrap_or(Value::Null),
                    Err(_) => Value::Null,
                };
                if !same_user(&after) {
                    probe.account_id = None;
                } else {
                    match limits {
                        Ok(rl) => {
                            let now_ms = Utc::now().timestamp_millis();
                            probe.limits = parse_bound_codex_rate_limits(
                                &rl,
                                verified_workspace.as_deref(),
                                now_ms,
                            );
                            if probe.limits.is_empty() {
                                probe.failure = Some(QuotaErrorReason::Unreadable);
                            }
                        }
                        Err(said) => probe.failure = Some(QuotaErrorReason::of_message(&said)),
                    }
                }
            }
        }

        Ok(probe)
    })
    .await;

    drop(stdin);
    let _ = child.kill().await;
    let _ = child.wait().await;
    result.unwrap_or_else(|said| CodexLiveProbe {
        failure: Some(QuotaErrorReason::of_message(&said)),
        ..Default::default()
    })
}

// ---------------------------------------------------------------------------
// 2. Claude Code SDK Initialization Model Catalog Probe
// ---------------------------------------------------------------------------

/// Models that a Claude Code runs although it was released before them, so its own list lacks them.
const NEWER_CLAUDE_MODELS: [(&str, &str); 2] =
    [("claude-opus-5-6", "Opus 5.6"), ("claude-sonnet-5-6", "Sonnet 5.6")];

/// Nothing proves that the account has these models. The client says this in the person's language.
const UNLISTED_CLAUDE_MODEL: &str = "Not listed by this Claude Code. Your account may not have it.";

/// Adds the models above after the one they succeed. A provider with names of its own keeps the list it gave, and so
/// does a list without the family.
fn add_newer_claude_models(rows: &mut Vec<Value>) {
    /// The family and version of a plain `claude-opus-5-5`.
    fn version(id: &str) -> Option<(&str, Vec<u32>)> {
        let (family, version) = id.strip_prefix("claude-")?.split_once('-')?;
        Some((family, version.split('-').map(str::parse).collect::<Result<_, _>>().ok()?))
    }
    for (id, label) in NEWER_CLAUDE_MODELS {
        let Some((family, newer)) = version(id) else { continue };
        // The default model repeats one of the others.
        let listed: Vec<(usize, Vec<u32>)> = rows.iter().enumerate()
            .filter(|(_, row)| row["value"] != "default")
            .filter_map(|(at, row)| {
                let model = row["resolvedModel"].as_str().or_else(|| row["value"].as_str())?;
                if !model.starts_with("claude-") {
                    return None;
                }
                let model = super::effort_caps::canonical(model);
                version(&model).filter(|(name, _)| *name == family).map(|(_, version)| (at, version))
            })
            .collect();
        let Some((at, known)) = listed.into_iter().max_by(|a, b| a.1.cmp(&b.1)) else { continue };
        if known >= newer {
            continue;
        }
        let mut row = json!({ "value": id, "resolvedModel": id, "displayName": label, "description": UNLISTED_CLAUDE_MODEL });
        // Fast output is left out: this Claude Code does not know whether the model has it.
        for key in ["supportedEffortLevels", "defaultEffort"] {
            if let Some(value) = rows[at].get(key) {
                row[key] = value.clone();
            }
        }
        rows.insert(at + 1, row);
    }
}

/// The models to offer from the ones that a Claude Code listed in its `initialize` answer. Every reader of that list
/// goes through here. `settings` is the answer to `get_settings`, where the reader asked for it.
pub fn read_claude_models(rows: Vec<Value>, settings: Option<&Value>) -> Option<Vec<RuntimeModel>> {
    read_claude_models_with(rows, settings, &super::claude::own_settings())
}

/// `own` are the person's settings of Claude Code. The probe leaves them out, so that it starts nothing of theirs, but a turn
/// has them: the limit on the effort counts there, and a gateway has the models that it has.
fn read_claude_models_with(mut rows: Vec<Value>, settings: Option<&Value>, own: &Value) -> Option<Vec<RuntimeModel>> {
    let mut settings = settings.filter(|settings| settings.is_object()).cloned().unwrap_or_else(|| json!({}));
    let elsewhere = settings["applied"]["apiProvider"].as_str().is_some_and(|provider| provider != "firstParty");
    if !elsewhere && !super::claude::names_gateway(own) {
        add_newer_claude_models(&mut rows);
    }
    let mut sources = settings["sources"].as_array().cloned().unwrap_or_else(|| vec![json!({ "settings": settings["effective"] })]);
    sources.push(json!({ "settings": own }));
    settings["sources"] = json!(sources);
    super::effort_caps::apply(&mut rows, &settings);
    normalize_claude_models(&rows)
}

/// Normalizes Claude SDK `initialize` `response.models` into `RuntimeModel`s.
fn normalize_claude_models(rows: &[Value]) -> Option<Vec<RuntimeModel>> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for row in rows {
        let Some(obj) = row.as_object() else {
            continue;
        };
        let Some(id) = obj.get("value").and_then(Value::as_str) else {
            continue;
        };
        if !is_valid_model_id(id) || !seen.insert(id.to_owned()) {
            continue;
        }
        let Some(label) = clean_text(
            obj.get("displayName")
                .and_then(Value::as_str)
                .or(Some(id)),
            MAX_LABEL_CHARS,
        ) else {
            continue;
        };
        let description = clean_text(
            obj.get("description").and_then(Value::as_str),
            MAX_DESC_CHARS,
        );
        let raw_efforts: Vec<&str> = obj
            .get("supportedEffortLevels")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let efforts = ordered_efforts(&raw_efforts);
        let default_effort = obj
            .get("defaultEffort")
            .and_then(Value::as_str)
            .and_then(parse_effort)
            .filter(|e| efforts.contains(e));
        let fast = obj.get("supportsFastMode").and_then(Value::as_bool) == Some(true);
        let is_default = id == "default";

        out.push(RuntimeModel {
            id: id.to_owned(),
            label,
            description,
            default: if is_default { Some(true) } else { None },
            efforts: if efforts.is_empty() {
                None
            } else {
                Some(efforts)
            },
            default_effort,
            no_efforts: None,
            fast: if fast { Some(true) } else { None },
        });
    }

    finalize_catalog(out, false)
}

/// Runs Claude Code in non-turn `stream-json` mode (without `--bare` so OAuth / Keychain
/// subscription catalogs are readable while hooks, tools, MCP, and persistence stay disabled).
/// `key` is what Claude Code gets to pay with an API key, if it uses one.
pub(crate) async fn probe_claude_models(binary: &Path, key: Option<HashMap<String, String>>, timeout_secs: u64) -> Option<Vec<RuntimeModel>> {
    match tokio::time::timeout(
        Duration::from_secs(timeout_secs),
        probe_claude_models_inner(binary, key),
    )
    .await
    {
        Ok(res) => res,
        Err(_) => {
            debug!("claude model catalog probe timed out");
            None
        }
    }
}

async fn probe_claude_models_inner(binary: &Path, key: Option<HashMap<String, String>>) -> Option<Vec<RuntimeModel>> {
    let mut env_map = crate::runtimes::claude::claude_launch_env();
    env_map.extend(key.into_iter().flatten());
    env_map.insert("ENABLE_CLAUDEAI_MCP_SERVERS".to_owned(), "false".to_owned());
    env_map.insert("CLAUDE_CODE_AUTO_CONNECT_IDE".to_owned(), "0".to_owned());
    env_map.insert(
        "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL".to_owned(),
        "1".to_owned(),
    );
    let mut cmd = Command::new(binary);
    cmd.args([
        "--print",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--tools=",
        "--setting-sources=",
        "--settings",
        "{\"disableAllHooks\":true}",
    ])
    .current_dir(user_home())
    .env_clear()
    .envs(&env_map)
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);

    let mut child: Child = cmd.spawn().ok()?;
    let mut stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;

    let init_req = json!({
        "type": "control_request",
        "request_id": "bosun_model_catalog",
        "request": { "subtype": "initialize", "hooks": {}, "sdkMcpServers": [] }
    });
    let settings_req = json!({
        "type": "control_request",
        "request_id": "bosun_effort_settings",
        "request": { "subtype": "get_settings" }
    });
    let _ = write_json_line(&mut stdin, &init_req).await;
    let _ = write_json_line(&mut stdin, &settings_req).await;
    // Close stdin after writing requests so CLI exits promptly if it doesn't stream further.
    drop(stdin);

    let mut lines = BufReader::new(stdout).lines();
    let mut total_bytes = 0usize;
    let mut raw_models: Option<Vec<Value>> = None;
    let mut settings: Option<Value> = None;

    loop {
        // The models are of use without the settings, which an older CLI may not answer.
        let wait = Duration::from_secs(if raw_models.is_some() { 3 } else { CLAUDE_PROBE_TIMEOUT_SECS });
        let Ok(Ok(Some(line))) = tokio::time::timeout(wait, lines.next_line()).await else { break };
        total_bytes += line.len() + 1;
        if total_bytes > 512 * 1024 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if msg.get("type").and_then(Value::as_str) != Some("control_response") {
            continue;
        }
        let Some(reply) = msg.get("response").and_then(Value::as_object) else {
            continue;
        };
        if reply.get("request_id").and_then(Value::as_str) == Some("bosun_model_catalog") {
            if reply.get("subtype").and_then(Value::as_str) == Some("success") {
                if let Some(arr) = reply
                    .get("response")
                    .and_then(|r| r.get("models"))
                    .and_then(Value::as_array)
                {
                    raw_models = Some(arr.clone());
                }
            }
            if raw_models.is_none() {
                break;
            }
        } else if reply.get("request_id").and_then(Value::as_str) == Some("bosun_effort_settings") {
            settings = Some(reply.get("response").cloned().unwrap_or(Value::Null));
        }
        if raw_models.is_some() && settings.is_some() {
            break;
        }
    }

    let _ = child.kill().await;
    let _ = child.wait().await;
    raw_models.and_then(|models| read_claude_models(models, settings.as_ref()))
}

// ---------------------------------------------------------------------------
// 3. Antigravity (`agy acp`) Official ACP `session/new` Model Catalog Probe
// ---------------------------------------------------------------------------

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn flatten_select_options(option: &serde_json::Map<String, Value>) -> Vec<(String, String)> {
    let Some(arr) = option.get("options").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut flat = Vec::new();
    for entry in arr {
        if let Some(group_opts) = entry.get("options").and_then(Value::as_array) {
            for sub in group_opts {
                if let Some(v) = sub.get("value").and_then(Value::as_str) {
                    let name = sub
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(v);
                    flat.push((v.to_owned(), name.to_owned()));
                }
            }
        } else if let Some(v) = entry.get("value").and_then(Value::as_str) {
            let name = entry
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(v);
            flat.push((v.to_owned(), name.to_owned()));
        }
    }
    flat
}

fn level_option(options: &[Value]) -> Option<&serde_json::Map<String, Value>> {
    options.iter().filter_map(Value::as_object).find(|o| {
        matches!(
            o.get("id").and_then(Value::as_str),
            Some("thought_level") | Some("effort") | Some("reasoning_effort")
        ) || o.get("category").and_then(Value::as_str) == Some("thought_level")
    })
}

/// The levels that ACP configuration options list, and the one that is set.
fn thought_levels(options: &[Value]) -> (Vec<ModelEffort>, Option<ModelEffort>) {
    let Some(option) = level_option(options) else { return (Vec::new(), None) };
    let flat = flatten_select_options(option);
    let levels = ordered_efforts(&flat.iter().map(|(value, _)| value.as_str()).collect::<Vec<_>>());
    let set = option.get("currentValue").and_then(Value::as_str).and_then(parse_effort).filter(|e| levels.contains(e));
    (levels, set)
}

/// The current model of ACP configuration options and its levels, none of them if it has none. A report
/// without the model says nothing about any.
pub(crate) fn levels_of_current_model(options: &Value) -> Option<(String, Vec<ModelEffort>)> {
    let options = options.as_array()?;
    let model = options.iter().find(|o| o["id"] == "model").or_else(|| options.iter().find(|o| o["category"] == "model"))?;
    let id = model["currentValue"].as_str().filter(|id| is_valid_model_id(id))?;
    Some((id.to_owned(), thought_levels(options).0))
}

/// Notes what was reported for `model`, and returns whether that is new.
pub(crate) fn set_levels(model: &mut RuntimeModel, levels: &[ModelEffort]) -> bool {
    let efforts = (!levels.is_empty()).then(|| levels.to_vec());
    let no_efforts = levels.is_empty().then_some(true);
    let changed = model.efforts != efforts || model.no_efforts != no_efforts;
    model.default_effort = model.default_effort.filter(|effort| levels.contains(effort));
    model.efforts = efforts;
    model.no_efforts = no_efforts;
    changed
}

pub(crate) fn has_unread_levels(models: &[RuntimeModel]) -> bool {
    models.iter().any(|model| model.efforts.is_none() && model.no_efforts != Some(true))
}

/// Normalizes an ACP `session/new` response (`configOptions` or legacy `models.availableModels`)
/// into `@bosun/identity`-compatible `RuntimeModel`s.
pub fn normalize_agy_acp_models(session_new_result: &Value) -> Option<Vec<RuntimeModel>> {
    let obj = session_new_result.as_object()?;
    let config_options = obj.get("configOptions").and_then(Value::as_array);

    // 1. Find model select option (either in `configOptions` or fallback `models.availableModels`).
    let mut raw_entries: Vec<(String, String)> = Vec::new();
    let mut current_model: Option<String> = None;

    if let Some(opts) = config_options {
        let model_opt = opts.iter().filter_map(Value::as_object).find(|o| {
            (o.get("id").and_then(Value::as_str) == Some("model")
                || o.get("category").and_then(Value::as_str) == Some("model"))
                && o.get("options").is_some_and(Value::is_array)
        });
        if let Some(mo) = model_opt {
            raw_entries = flatten_select_options(mo);
            current_model = mo
                .get("currentValue")
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
    }

    if raw_entries.is_empty() {
        if let Some(models_state) = obj.get("models").and_then(Value::as_object) {
            current_model = models_state
                .get("currentModelId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let Some(avail) = models_state.get("availableModels").and_then(Value::as_array) {
                for entry in avail {
                    if let Some(id) = entry.get("modelId").and_then(Value::as_str) {
                        let name = entry
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(id);
                        raw_entries.push((id.to_owned(), name.to_owned()));
                    }
                }
            }
        }
    }

    if raw_entries.is_empty() {
        return None;
    }

    let levels = config_options.map(|options| thought_levels(options)).unwrap_or_default();

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for (id, raw_name) in raw_entries {
        if !is_valid_model_id(&id) || !seen.insert(id.clone()) {
            continue;
        }
        let label = clean_text(Some(&raw_name), MAX_LABEL_CHARS)
            .or_else(|| clean_text(Some(&id), MAX_LABEL_CHARS))?;
        let is_current = current_model.as_deref() == Some(id.as_str());
        let mut model = RuntimeModel {
            id,
            label,
            description: None,
            default: if is_current { Some(true) } else { None },
            efforts: None,
            default_effort: None,
            no_efforts: None,
            fast: None,
        };
        // The answer lists the levels of the current model only.
        if is_current && config_options.is_some() {
            set_levels(&mut model, &levels.0);
            model.default_effort = levels.1.filter(|_| model.efforts.is_some());
        }
        out.push(model);
    }

    finalize_catalog(out, false)
}

pub type AgyCatalogProbe = CatalogProbe;

#[derive(Debug, Default, Clone)]
pub struct CatalogProbe {
    pub version: Option<String>,
    pub logged_in: bool,
    /// The CLI itself answered that it needs a sign-in.
    pub signed_out: bool,
    pub models: Option<Vec<RuntimeModel>>,
}

/// Reads the answer to `expected_id`. The probe offers the CLI nothing, so its own requests are refused.
async fn read_acp_response(
    stdin: &mut ChildStdin,
    lines: &mut Lines<BufReader<ChildStdout>>,
    expected_id: u64,
) -> Result<Value, String> {
    while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        if msg.get("method").is_some() {
            if let Some(id) = msg.get("id") {
                let error = json!({ "code": -32601, "message": "Unsupported ACP request" });
                write_json_line(stdin, &json!({ "jsonrpc": "2.0", "id": id, "error": error })).await?;
            }
        } else if msg["id"].as_u64() == Some(expected_id) {
            return match msg.get("error").filter(|error| !error.is_null()) {
                Some(error) => Err(format!("rpc error: {error}")),
                None => Ok(msg["result"].clone()),
            };
        }
    }
    Err("eof waiting for rpc response".to_owned())
}

/// Time for one change of the model, and for all of them, when the levels are read.
const LEVELS_STEP: Duration = Duration::from_secs(5);
const LEVELS_LIMIT: Duration = Duration::from_secs(20);

/// A short-lived process of an ACP CLI in an empty folder. It never gets a prompt.
struct AcpProbe {
    d: &'static Dialect,
    binary: PathBuf,
    _files: Vec<(&'static str, crate::runtimes::acp::LaunchFile)>,
    child: tokio::process::Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    next_id: u64,
    _dir: TempDirGuard,
}

struct AcpProbeSession {
    id: String,
    close: Option<&'static str>,
    options: Value,
}

impl AcpProbe {
    fn spawn(d: &'static Dialect, binary: &Path) -> Option<Self> {
        let dir = TempDirGuard(std::env::temp_dir().join(format!("bosun-{}-cat-{}", d.id.as_str(), &uuid_v4()[..8])));
        fs::create_dir_all(&dir.0).ok()?;
        let files = d.launch_files().ok()?;
        let mut child = Command::new(binary)
            .args(d.args)
            .args(files.iter().flat_map(|(option, file)| [option.as_ref(), file.path().as_os_str()]))
            .current_dir(&dir.0)
            .env_clear()
            .envs((d.env)(&HashMap::new()))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        let stdin = child.stdin.take()?;
        let lines = BufReader::new(child.stdout.take()?).lines();
        Some(Self { d, binary: binary.to_path_buf(), _files: files, child, stdin, lines, next_id: 0, _dir: dir })
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        write_json_line(&mut self.stdin, &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).await?;
        read_acp_response(&mut self.stdin, &mut self.lines, id).await
    }

    /// Opens a session and reads the models from it.
    async fn open(&mut self, probe: &mut CatalogProbe) -> Result<Option<AcpProbeSession>, String> {
        let init = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": { "name": "bosun", "version": crate::VERSION }
                }),
            )
            .await?;
        if init["protocolVersion"].as_u64() != Some(1) {
            return Ok(None);
        }
        let version = match self.d.version {
            Some(told) => told(&init),
            None => crate::runtimes::acp::version_of(self.d.id, &self.binary).await,
        };
        if (self.d.refuses)(version.as_deref()).is_some() {
            return Ok(None);
        }
        probe.version = version;
        if (self.d.signed_in)(&init, None) == Some(false) {
            probe.signed_out = true;
            return Ok(None);
        }
        if let Some(method) = (self.d.sign_in)(&init, &(self.d.env)(&HashMap::new())) {
            self.request("authenticate", json!({ "methodId": method })).await?;
        }

        let cwd = self._dir.0.to_string_lossy().into_owned();
        let mut params = json!({ "cwd": cwd, "mcpServers": [] });
        if let Some(meta) = (self.d.session_meta)() {
            params["_meta"] = meta;
        }
        let new = match self.request("session/new", params).await {
            Err(error) if error.contains("\"code\":-32000") => {
                probe.signed_out = true;
                return Ok(None);
            }
            other => other?,
        };
        probe.models = normalize_agy_acp_models(&new);
        let id = new["sessionId"].as_str().map(str::to_owned);
        let signed_in = (self.d.signed_in)(&init, Some(&new));
        probe.logged_in = signed_in == Some(true);
        probe.signed_out = signed_in == Some(false);
        let capabilities = &init["agentCapabilities"]["sessionCapabilities"];
        let offers = |name: &str| !matches!(capabilities[name], Value::Null | Value::Bool(false));
        let close = if offers("delete") {
            Some("session/delete")
        } else if offers("close") {
            Some("session/close")
        } else {
            None
        };
        Ok(id.map(|id| AcpProbeSession { id, close, options: new["configOptions"].clone() }))
    }

    async fn set(&mut self, session: &str, option: &str, value: &str) -> Result<Value, String> {
        let params = json!({ "sessionId": session, "configId": option, "value": value });
        match tokio::time::timeout(LEVELS_STEP, self.request("session/set_config_option", params)).await {
            Ok(answer) => Ok(answer?["configOptions"].clone()),
            Err(_) => Err("the CLI did not answer in time".to_owned()),
        }
    }

    /// The CLI lists the levels of the current model only, so each model is made current once. What it then has
    /// set is no default of that model: it can come from the one before. A model it did not switch to stays unread.
    async fn read_levels(&mut self, session: &AcpProbeSession, models: &mut [RuntimeModel]) {
        let Some((first, _)) = levels_of_current_model(&session.options) else { return };
        let until = tokio::time::Instant::now() + LEVELS_LIMIT;
        for model in models.iter_mut().filter(|model| model.id != first) {
            if tokio::time::Instant::now() >= until {
                debug!(runtime = self.d.id.as_str(), "the CLI took too long to tell the levels of its models");
                break;
            }
            match self.set(&session.id, "model", &model.id).await {
                Ok(options) => {
                    if let Some((_, levels)) = levels_of_current_model(&options).filter(|(id, _)| *id == model.id) {
                        set_levels(model, &levels);
                    }
                }
                Err(error) => debug!(runtime = self.d.id.as_str(), model = %model.id, %error, "the CLI did not tell the levels of a model"),
            }
        }
        // In case the CLI keeps the last choice for its next session.
        let _ = self.set(&session.id, "model", &first).await;
        let options = session.options.as_array().map_or(&[][..], Vec::as_slice);
        if let (Some(option), Some(effort)) = (level_option(options), thought_levels(options).1) {
            let id = option.get("id").and_then(Value::as_str).unwrap_or("thought_level");
            let _ = self.set(&session.id, id, crate::thread_ops::model_effort_wire_str(effort)).await;
        }
    }

    async fn close(mut self, session: Option<AcpProbeSession>) {
        if let Some((id, method)) = session.and_then(|session| Some((session.id, session.close?))) {
            let _ = tokio::time::timeout(Duration::from_secs(2), self.request(method, json!({ "sessionId": id }))).await;
        }
        let Self { mut child, stdin, .. } = self;
        drop(stdin);
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
}

pub async fn probe_agy_catalog(binary: &Path, timeout_secs: u64) -> AgyCatalogProbe {
    probe_acp_catalog(&crate::runtimes::agy::DIALECT, binary, timeout_secs).await
}

/// Opens a session of an ACP CLI in an empty folder, reads its models and their levels, and closes it. No turn
/// runs. `timeout_secs` counts until the models are read; the levels have a limit of their own.
pub(crate) async fn probe_acp_catalog(d: &'static Dialect, binary: &Path, timeout_secs: u64) -> CatalogProbe {
    let mut found = CatalogProbe::default();
    let Some(mut cli) = AcpProbe::spawn(d, binary) else { return found };
    let session = match tokio::time::timeout(Duration::from_secs(timeout_secs), cli.open(&mut found)).await {
        Ok(Ok(session)) => session,
        Ok(Err(_)) => None,
        Err(_) => {
            debug!(runtime = d.id.as_str(), "the model catalog probe timed out");
            None
        }
    };
    if let (Some(session), Some(models)) = (&session, found.models.as_mut()) {
        cli.read_levels(session, models).await;
    }
    cli.close(session).await;
    found
}

/// Utility used by tests and `bosun probe`: map runtime -> normalized models from raw JSON.
#[allow(dead_code)]
pub fn models_by_id(models: &[RuntimeModel]) -> HashMap<&str, &RuntimeModel> {
    models.iter().map(|m| (m.id.as_str(), m)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_codex_model_list_with_single_default_efforts_and_fast() {
        let raw = vec![
            json!({
                "model": "gpt-5.4",
                "displayName": "GPT-5.4",
                "description": "Latest frontier coding model",
                "isDefault": true,
                "supportedReasoningEfforts": [
                    { "reasoningEffort": "high" },
                    { "reasoningEffort": "low" },
                    { "reasoningEffort": "xhigh" },
                    { "reasoningEffort": "medium" }
                ],
                "defaultReasoningEffort": "medium",
                "serviceTiers": [{ "id": "priority" }]
            }),
            json!({
                "model": "hidden-model",
                "displayName": "Hidden",
                "hidden": true
            }),
            json!({
                "model": "gpt-5.3-codex",
                "displayName": "GPT-5.3 Codex",
                "isDefault": true,
                "additionalSpeedTiers": ["fast"]
            }),
        ];
        let models = normalize_codex_models(&raw).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gpt-5.4");
        assert_eq!(models[0].default, Some(true));
        assert_eq!(models[0].fast, Some(true));
        assert_eq!(
            models[0].efforts,
            Some(vec![
                ModelEffort::Low,
                ModelEffort::Medium,
                ModelEffort::High,
                ModelEffort::Xhigh
            ])
        );
        assert_eq!(models[0].default_effort, Some(ModelEffort::Medium));
        // Exactly one default guaranteed!
        assert_eq!(models[1].id, "gpt-5.3-codex");
        assert_eq!(models[1].default, None);
        assert_eq!(models[1].fast, Some(true));
    }

    #[test]
    fn the_model_of_the_users_config_is_the_default() {
        let listed = || {
            normalize_codex_models(&[
                json!({ "model": "gpt-a", "displayName": "A", "isDefault": true }),
                json!({
                    "model": "gpt-b", "displayName": "B", "defaultReasoningEffort": "medium",
                    "supportedReasoningEfforts": ["medium", "high"],
                }),
            ])
        };
        let defaults = |models: &Option<Vec<RuntimeModel>>| -> Vec<(String, Option<ModelEffort>)> {
            let models = models.as_ref().unwrap().iter();
            models.filter(|model| model.default == Some(true)).map(|m| (m.id.clone(), m.default_effort)).collect()
        };

        let mut models = listed();
        prefer_configured_model(&mut models, &json!({ "model": null }));
        assert_eq!(models, listed());
        prefer_configured_model(&mut models, &json!({ "model": "gpt-b", "model_reasoning_effort": "high" }));
        assert_eq!(defaults(&models), [("gpt-b".to_owned(), Some(ModelEffort::High))]);
        assert_eq!(models.unwrap().len(), 2);

        for mut models in [listed(), None] {
            let known = models.as_ref().map_or(0, Vec::len);
            prefer_configured_model(&mut models, &json!({ "model": "my/own", "model_reasoning_effort": "high" }));
            assert_eq!(defaults(&models), [("my/own".to_owned(), None)]);
            assert_eq!(models.unwrap().len(), known + 1);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_provider_without_an_account_is_usable_with_its_own_model() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("codex");
        let script = r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"account/read"'*) printf '{"id":%s,"result":{"account":null,"requiresOpenaiAuth":false}}\n' "$id" ;;
    *'"method":"model/list"'*) printf '{"id":%s,"result":{"data":[{"model":"gpt-a","displayName":"A","isDefault":true}]}}\n' "$id" ;;
    *'"method":"config/read"'*) printf '{"id":%s,"result":{"config":{"model":"own"}}}\n' "$id" ;;
  esac
done
"#;
        crate::test_program::write(&binary, script).unwrap();
        let probe = probe_codex_live(&binary, 10).await;
        assert_eq!(probe.login, Some(LoginState::LoggedIn));
        let models = probe.models.unwrap();
        assert_eq!((models[0].id.as_str(), models[0].default), ("own", Some(true)));
        assert_eq!((models[1].id.as_str(), models[1].default), ("gpt-a", None));
    }

    #[test]
    fn a_claude_code_older_than_a_model_still_offers_it() {
        let row = |id: &str, resolved: &str| json!({
            "value": id, "resolvedModel": resolved, "displayName": id,
            "supportedEffortLevels": ["low", "high"], "supportsFastMode": true,
        });
        let ids = |mut rows: Vec<Value>| {
            add_newer_claude_models(&mut rows);
            rows.iter().map(|row| row["value"].as_str().unwrap().to_owned()).collect::<Vec<_>>()
        };
        let old = vec![
            row("default", "claude-opus-5-5"), row("opus", "claude-opus-5-5"), row("fable", "claude-fable-5-2"),
            row("sonnet", "claude-sonnet-5-5-20261101"), row("claude-opus-4-8", "claude-opus-4-8"),
        ];
        assert_eq!(ids(old.clone()), [
            "default", "opus", "claude-opus-5-6", "fable", "sonnet", "claude-sonnet-5-6", "claude-opus-4-8",
        ]);
        let models = read_claude_models_with(old.clone(), None, &json!({})).unwrap();
        let opus = models.iter().find(|model| model.id == "claude-opus-5-6").unwrap();
        assert_eq!(opus.label, "Opus 5.6");
        // It is offered, and not said to be proven.
        assert_eq!(opus.description.as_deref(), Some(UNLISTED_CLAUDE_MODEL));
        assert!(models.iter().filter(|model| model.id != opus.id && model.id != "claude-sonnet-5-6").all(|model| model.description.is_none()));
        assert_eq!(opus.efforts, Some(vec![ModelEffort::Low, ModelEffort::High]));
        assert_eq!((opus.default, opus.fast), (None, None));

        for rows in [
            vec![row("default", "claude-opus-5-6"), row("opus", "claude-opus-5-6"), row("sonnet", "claude-sonnet-5-6")],
            vec![row("opus", "claude-opus-6"), row("haiku", "claude-haiku-5-5")],
            vec![row("opus", "us.anthropic.claude-opus-5-5-v1:0"), row("sonnet", "my-gateway/sonnet")],
        ] {
            let before: Vec<_> = rows.iter().map(|row| row["value"].as_str().unwrap().to_owned()).collect();
            assert_eq!(ids(rows), before);
        }
    }

    /// The answers are what Claude Code 2.1.358 gave without a login, shortened.
    #[test]
    fn the_settings_of_the_person_limit_what_the_probe_lists() {
        let rows = || vec![json!({ "value": "opus", "resolvedModel": "claude-opus-5-5",
            "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"] })];
        let said = |provider: &str| json!({ "effective": { "disableAllHooks": true }, "applied": { "model": "claude-opus-5-5", "effort": "medium", "apiProvider": provider },
            "sources": [{ "source": "flagSettings", "settings": { "disableAllHooks": true } }] });
        let read = |provider: &str, own: Value| read_claude_models_with(rows(), Some(&said(provider)), &own).unwrap();

        let free = read("firstParty", json!({}));
        assert_eq!(free.iter().map(|model| model.id.as_str()).collect::<Vec<_>>(), ["opus", "claude-opus-5-6"]);
        assert_eq!(free[0].efforts.as_ref().unwrap().len(), 5);
        // It told no default of this model, so none is made up.
        assert_eq!(free[0].default_effort, None);

        let limited = read("firstParty", json!({ "maxEffortLevel": "high" }));
        assert_eq!(limited[0].efforts, Some(vec![ModelEffort::Low, ModelEffort::Medium, ModelEffort::High]));

        // Another provider has the models that it lists.
        for (provider, own) in [("bedrock", json!({})), ("firstParty", json!({ "env": { "ANTHROPIC_BASE_URL": "https://gateway.example" } }))] {
            assert_eq!(read(provider, own).len(), 1, "{provider}");
        }
    }

    #[test]
    fn normalizes_claude_sdk_models() {
        let raw = vec![
            json!({
                "value": "default",
                "displayName": "Claude Sonnet 4.6",
                "description": "Balanced default model",
                "supportedEffortLevels": ["medium", "high", "max"],
                "defaultEffort": "high",
                "supportsFastMode": true
            }),
            json!({
                "value": "claude-opus-4-6",
                "displayName": "Claude Opus 4.6",
                "supportedEffortLevels": ["low", "medium", "high", "max"],
                "defaultEffort": "max"
            }),
        ];
        let models = normalize_claude_models(&raw).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "default");
        assert_eq!(models[0].default, Some(true));
        assert_eq!(models[0].fast, Some(true));
        assert_eq!(models[1].default, None);
    }

    #[test]
    fn normalizes_agy_acp_config_options_and_legacy_models() {
        let res = json!({
            "sessionId": "ses_123",
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "gemini-3.1-pro",
                    "options": [
                        { "value": "gemini-3.1-pro", "name": "Gemini 3.1 Pro" },
                        { "value": "claude-sonnet-4-6", "name": "Claude Sonnet 4.6" }
                    ]
                },
                {
                    "id": "thought_level",
                    "type": "select",
                    "currentValue": "high",
                    "options": [
                        { "value": "high", "name": "High" },
                        { "value": "low", "name": "Low" }
                    ]
                }
            ]
        });
        let models = normalize_agy_acp_models(&res).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gemini-3.1-pro");
        assert_eq!(models[0].default, Some(true));
        assert_eq!(models[0].efforts, Some(vec![ModelEffort::Low, ModelEffort::High]));
        assert_eq!(models[0].default_effort, Some(ModelEffort::High));
        assert_eq!(models[1].id, "claude-sonnet-4-6");
        assert_eq!(models[1].default, None);
        assert_eq!(models[1].efforts, None);
    }

    #[test]
    fn parses_codex_rate_limits_into_five_hour_and_weekly_windows() {
        let raw = json!({
            "rateLimitsByLimitId": {
                "codex": {
                    "limitId": "codex",
                    "primary": {
                        "usedPercent": 12,
                        "windowDurationMins": 300,
                        "resetsAt": 1_800_000_000
                    },
                    "secondary": {
                        "usedPercent": 32,
                        "windowDurationMins": 10080,
                        "resetsAt": 1_800_500_000
                    }
                }
            }
        });
        let limits = parse_codex_rate_limits(&raw, 1_799_000_000_000);
        assert_eq!(limits.len(), 2);
        assert_eq!(limits[0].window, LimitWindowKind::FiveHour);
        assert!((limits[0].remaining.unwrap() - 0.88).abs() < 1e-6);
        assert_eq!(limits[0].reset_at, Some(1_800_000_000_000));
        assert_eq!(limits[1].window, LimitWindowKind::Weekly);
        assert!((limits[1].remaining.unwrap() - 0.68).abs() < 1e-6);
        assert!(!limits[1].limited);
    }

    #[test]
    fn codex_windows_follow_their_length_and_ignore_other_buckets() {
        let weekly = json!({ "usedPercent": 32, "windowDurationMins": 10080, "resetsAt": 1_800_500_000 });
        let kinds = |raw: &Value| {
            parse_codex_rate_limits(raw, 1_799_000_000_000)
                .into_iter()
                .map(|limit| (limit.window, limit.remaining, limit.limited))
                .collect::<Vec<_>>()
        };
        // A plan with only a weekly window has it in the first slot.
        let weekly_first = json!({ "rateLimits": { "limitId": "codex", "primary": weekly, "secondary": null } });
        assert_eq!(kinds(&weekly_first), [(LimitWindowKind::Weekly, Some(0.6799999999999999), false)]);

        let other = json!({ "limitId": "codex_other", "primary": weekly });
        assert_eq!(kinds(&json!({ "rateLimits": other })), []);
        assert_eq!(kinds(&json!({ "rateLimits": other, "rateLimitsByLimitId": { "codex_other": other } })), []);
    }

    #[test]
    fn a_codex_account_stopped_with_room_in_its_windows_is_limited() {
        let read = |raw: Value| parse_codex_rate_limits(&raw, 1_799_000_000_000);
        let bucket = json!({ "limitId": "codex", "primary": { "usedPercent": 10, "windowDurationMins": 300 } });
        assert!(read(json!({ "ordinaryUsageAllowed": true, "rateLimits": bucket })).iter().all(|limit| !limit.limited));
        for (key, value) in [("spendControlReached", json!(true)), ("rateLimitReachedType", json!("rate_limit_reached"))] {
            let mut stopped = bucket.clone();
            stopped[key] = value;
            assert!(read(json!({ "rateLimits": stopped })).iter().any(|limit| limit.limited), "{key}");
        }
        assert!(read(json!({ "ordinaryUsageAllowed": false, "rateLimits": bucket })).iter().any(|limit| limit.limited));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_claude_models_omits_bare_so_oauth_catalogs_work() {

        let dir = tempfile::tempdir().unwrap();
        let mock_claude = dir.path().join("mock-claude-models");
        let argv_file = dir.path().join("argv.txt");
        let script = format!(
            r#"#!/bin/sh
printf '%s\n' "$@" > "{}"
read line1
echo '{{"type":"control_response","response":{{"request_id":"bosun_model_catalog","subtype":"success","response":{{"models":[{{"value":"default","displayName":"Claude Opus 4.6","supportsEffort":true,"supportedEffortLevels":["low","medium","high","max"],"supportsFastMode":true}}]}}}}}}'
"#,
            argv_file.display()
        );
        crate::test_program::write(&mock_claude, script).unwrap();

        let models = probe_claude_models(&mock_claude, None, 5).await.unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "default");
        let recorded_args: Vec<String> = fs::read_to_string(&argv_file)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect();
        assert!(
            !recorded_args.iter().any(|a| a == "--bare"),
            "probe_claude_models must never pass --bare: {recorded_args:?}"
        );
        assert!(recorded_args.iter().any(|a| a == "--tools="));
        assert!(recorded_args.iter().any(|a| a == "--setting-sources="));
        assert!(recorded_args.iter().any(|a| a == "{\"disableAllHooks\":true}"));
    }

    #[test]
    fn parse_bound_codex_rate_limits_enforces_matching_workspace_account_id() {
        let now_ms = 1_799_000_000_000;
        let sample = |extra: Value| {
            let mut root = json!({
                "rateLimitsByLimitId": {
                    "codex": {
                        "limitId": "codex",
                        "primary": { "usedPercent": 15, "windowDurationMins": 300, "resetsAt": 1_800_000_000 },
                        "secondary": { "usedPercent": 42, "windowDurationMins": 10080, "resetsAt": 1_800_500_000 }
                    }
                }
            });
            if let Some(obj) = extra.as_object() {
                for (k, v) in obj {
                    root[k] = v.clone();
                }
            }
            root
        };

        // 1. Missing expected workspace MUST reject (never emit unattributed live limits).
        assert!(parse_bound_codex_rate_limits(&sample(json!({})), None, now_ms).is_empty());
        assert!(parse_bound_codex_rate_limits(&sample(json!({})), Some(""), now_ms).is_empty());

        // 2. Matching top-level accountId succeeds.
        let ok_top = parse_bound_codex_rate_limits(
            &sample(json!({ "accountId": "ws_alpha" })),
            Some("ws_alpha"),
            now_ms,
        );
        assert_eq!(ok_top.len(), 2);
        assert!((ok_top[1].remaining.unwrap() - 0.58).abs() < 1e-6);

        // 3. Matching nested rateLimits.accountId succeeds.
        let ok_nested = parse_bound_codex_rate_limits(
            &sample(json!({ "rateLimits": { "accountId": "ws_alpha" } })),
            Some("ws_alpha"),
            now_ms,
        );
        assert_eq!(ok_nested.len(), 2);

        // 4. Mismatched top-level or nested accountId MUST reject.
        assert!(
            parse_bound_codex_rate_limits(
                &sample(json!({ "accountId": "ws_beta" })),
                Some("ws_alpha"),
                now_ms,
            )
            .is_empty()
        );
        assert!(
            parse_bound_codex_rate_limits(
                &sample(json!({ "rateLimits": { "accountId": "ws_beta" } })),
                Some("ws_alpha"),
                now_ms,
            )
            .is_empty()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn no_account_means_signed_out_only_with_the_sign_in_in_a_file() {

        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("codex");
        for (config, login) in [
            (r#"{}"#, Some(LoginState::LoggedOut)),
            (r#"{"cli_auth_credentials_store":"file"}"#, Some(LoginState::LoggedOut)),
            // The keychain can be locked, so the person may well be signed in.
            (r#"{"cli_auth_credentials_store":"keyring"}"#, None),
            (r#"{"cli_auth_credentials_store":"auto"}"#, None),
        ] {
            crate::test_program::write(&binary, format!(r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{{"id":%s,"result":{{}}}}\n' "$id" ;;
    *'"method":"account/read"'*) printf '{{"id":%s,"result":{{"account":null,"requiresOpenaiAuth":true}}}}\n' "$id" ;;
    *'"method":"config/read"'*) printf '{{"id":%s,"result":{{"config":{config}}}}}\n' "$id" ;;
  esac
done
"#)).unwrap();
            assert_eq!(probe_codex_live(&binary, 10).await.login, login, "{config}");
        }
    }

    #[tokio::test]
    async fn limits_that_cross_a_change_of_account_are_dropped() {

        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("codex");
        for (second_user, kept) in [("user_a", 1), ("user_b", 0)] {
            crate::test_program::write(&binary, format!(r#"#!/bin/sh
user=user_a
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{{"id":%s,"result":{{}}}}\n' "$id" ;;
    *'"method":"account/read"'*) printf '{{"id":%s,"result":{{"account":{{"type":"chatgpt"}},"userId":"%s","workspaceRouting":{{"chatgptAccountId":"ws"}}}}}}\n' "$id" "$user" ;;
    *'"method":"account/rateLimits/read"'*) user={second_user}; printf '{{"id":%s,"result":{{"rateLimits":{{"primary":{{"usedPercent":5,"windowDurationMins":300,"resetsAt":4000000000}}}}}}}}\n' "$id" ;;
    *'"id":'*) printf '{{"id":%s,"result":{{}}}}\n' "$id" ;;
  esac
done
"#)).unwrap();
            let probe = probe_codex_live_with_usage(&binary, 10, true).await;
            assert_eq!((probe.limits.len(), probe.account_id.is_some()), (kept, kept == 1), "{second_user}");
            assert!(probe.quota_asked, "{second_user}");
        }
        // A provider of the person's own needs no account, and has no limits to ask for.
        std::fs::write(&binary, r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  [ -n "$id" ] && printf '{"id":%s,"result":{"account":null,"requiresOpenaiAuth":false}}\n' "$id"
done
"#).unwrap();
        let probe = probe_codex_live_with_usage(&binary, 10, true).await;
        assert_eq!((probe.login, probe.account_id.is_some(), probe.quota_asked), (Some(LoginState::LoggedIn), false, false));
    }
}
