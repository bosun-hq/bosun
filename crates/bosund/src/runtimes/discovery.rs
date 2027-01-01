//! Fast parallel CLI discovery & read-only login probe of every runtime in `RuntimeId::ALL`.
//!
//! Antigravity red lines: never reads `~/.gemini/*/conversations/*.db`, never reads
//! `antigravity-oauth-token` / `acp-auth-state.json`, never calls private Google endpoints.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

use crate::config::user_home;
use crate::protocol::{RuntimeBuildState, LoginState, RuntimeId, RuntimeSummary};
use crate::runtimes::agy::{
    agy_version_is_supported, is_canonical_version, filter_current_quota_groups, AGY_DISABLE_AUTO_UPDATE_ENV,
};
use crate::runtimes::claude::{claude_is_outdated, claude_launch_env};
use crate::runtimes::scrubbed_base_env;
use crate::store::UsageStore;

const VERSION_PROBE_TIMEOUT_SECS: u64 = 8;
const AGY_VERSION_PROBE_TIMEOUT_SECS: u64 = 15;
const CLAUDE_AUTH_PROBE_TIMEOUT_SECS: u64 = 5;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredRuntime {
    pub id: RuntimeId,
    pub display_name: String,
    pub installed: bool,
    pub binary_path: Option<PathBuf>,
    pub summary: RuntimeSummary,
}

/// Discovers all runtimes in parallel.
pub async fn discover_active_runtimes(usage_store: Option<&UsageStore>) -> Vec<DiscoveredRuntime> {
    futures_util::future::join_all(RuntimeId::ALL.map(|runtime| probe_one(runtime, usage_store))).await
}

pub async fn probe_one(
    runtime: RuntimeId,
    usage_store: Option<&UsageStore>,
) -> DiscoveredRuntime {
    let home = user_home();
    let binary = find_runtime_binary(runtime, &home);
    let now_ms = Utc::now().timestamp_millis();
    let cached_quota = usage_store
        .and_then(|s| s.load_quota(runtime).ok())
        .flatten()
        .map(|q| {
            if runtime == RuntimeId::Agy {
                filter_current_quota_groups(&q.quota_groups, now_ms)
            } else {
                q.quota_groups
            }
        })
        .filter(|groups| !groups.is_empty());
    let cached_limits = usage_store
        .and_then(|s| s.load_limits(runtime).ok())
        .unwrap_or_default();

    let Some(bin_path) = binary else {
        return DiscoveredRuntime {
            id: runtime,
            display_name: runtime.display_name().to_owned(),
            installed: false,
            binary_path: None,
            summary: RuntimeSummary {
                id: runtime,
                version: None,
                login: LoginState::Unknown,
                api_key_auth: None,
                login_probe_failed: None,
                account_count: None,
                healthy: Some(false),
                limits: Vec::new(),
                quota_groups: cached_quota,
                models: None,
                build_state: None,
                relays_questions: None,
            },
        };
    };

    let version = probe_cli_version(runtime, &bin_path).await;
    let mut build_state = None;
    let mut healthy = version.is_some();

    let (login, api_key_auth) = match runtime {
        RuntimeId::Claude => {
            if version.as_deref().is_some_and(claude_is_outdated) {
                build_state = Some(RuntimeBuildState::Outdated);
                healthy = false;
            }
            probe_claude_login(&home, &bin_path).await
        }
        RuntimeId::Codex => (probe_codex_login(&home), None),
        RuntimeId::Agy => {
            if let Some(ref v) = version {
                if !agy_version_is_supported(v) {
                    // One that can't be read is not known to be old.
                    build_state = is_canonical_version(v).then_some(RuntimeBuildState::Outdated);
                    healthy = false;
                }
            }
            // Compliance guard: NEVER inspect Antigravity OAuth files or SQLite DBs.
            // If cached `agy usage --json` succeeded recently, we know the user is logged in;
            // otherwise login stays Unknown until checked via official `agy acp` / `agy usage --json`.
            if cached_quota.is_some() {
                (LoginState::LoggedIn, None)
            } else {
                (LoginState::Unknown, None)
            }
        }
        RuntimeId::Dsh if crate::runtimes::dsh::has_credentials() => (LoginState::LoggedIn, None),
        // They tell it themselves (`sign_in.rs`).
        RuntimeId::Grok | RuntimeId::Dsh | RuntimeId::Devin => (LoginState::Unknown, None),
    };

    let cached_models = usage_store
        .and_then(|s| s.load_models(runtime, version.as_deref()).ok())
        .flatten();

    let account_count = match login {
        LoginState::LoggedIn => Some(1),
        LoginState::LoggedOut => Some(0),
        LoginState::Unknown => None,
    };

    DiscoveredRuntime {
        id: runtime,
        display_name: runtime.display_name().to_owned(),
        installed: true,
        binary_path: Some(bin_path),
        summary: RuntimeSummary {
            id: runtime,
            version,
            login,
            api_key_auth,
            login_probe_failed: None,
            account_count,
            healthy: Some(healthy),
            limits: cached_limits,
            quota_groups: cached_quota,
            models: cached_models,
            build_state,
            relays_questions: None,
        },
    }
}

/// Locates a V1 runtime binary on `PATH` or standard install paths.
pub fn find_runtime_binary(runtime: RuntimeId, home: &Path) -> Option<PathBuf> {
    runtime_binary_candidates(runtime, home).into_iter().find(|file| is_executable_file(file))
}

/// Every place `find_runtime_binary` looks, in its order.
pub(crate) fn runtime_binary_candidates(runtime: RuntimeId, home: &Path) -> Vec<PathBuf> {
    let cmd = runtime.binary_name();
    let mut search_dirs: Vec<PathBuf> = crate::login_path::current_path()
        .map(|paths| env::split_paths(&paths).collect())
        .unwrap_or_default();

    search_dirs.push(home.join(".local/bin"));
    search_dirs.push(PathBuf::from("/opt/homebrew/bin"));
    search_dirs.push(PathBuf::from("/usr/local/bin"));
    search_dirs.push(home.join(".local/share/mise/shims"));
    search_dirs.push(home.join(".bun/bin"));
    search_dirs.push(home.join(".npm-global/bin"));
    search_dirs.push(PathBuf::from("/snap/bin"));

    let extra_candidates: Vec<PathBuf> = match runtime {
        RuntimeId::Claude => vec![home.join(".claude/local/claude")],
        RuntimeId::Codex => vec![
            PathBuf::from("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
            home.join("Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
        ],
        RuntimeId::Agy => vec![home.join(".local/bin/agy")],
        RuntimeId::Grok => vec![home.join(".grok/bin/grok")],
        RuntimeId::Dsh => {
            let app = "Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
            vec![Path::new("/").join(app), home.join(app)]
        }
        RuntimeId::Devin => Vec::new(),
    };

    search_dirs.into_iter().map(|dir| dir.join(cmd)).chain(extra_candidates).collect()
}

pub(crate) fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Runs `<binary> --version` with scrubbed environment and strict timeout.
/// Always injects `AGY_CLI_DISABLE_AUTO_UPDATE=true` for `agy`.
pub async fn probe_cli_version(runtime: RuntimeId, binary: &Path) -> Option<String> {
    let mut env_map: HashMap<String, String> = scrubbed_base_env();
    if runtime == RuntimeId::Agy {
        env_map.insert(AGY_DISABLE_AUTO_UPDATE_ENV.to_owned(), "true".to_owned());
    }

    let mut cmd = Command::new(binary);
    cmd.arg("--version")
        .env_clear()
        .envs(&env_map)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let timeout_secs = if runtime == RuntimeId::Agy {
        AGY_VERSION_PROBE_TIMEOUT_SECS
    } else {
        VERSION_PROBE_TIMEOUT_SECS
    };
    let output = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .ok()?
        .ok()?;

    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    extract_semver(&stdout).or_else(|| extract_semver(&stderr))
}

/// Extracts a clean `x.y.z` (or `x.y`) version token from CLI `--version` output.
pub fn extract_semver(text: &str) -> Option<String> {
    for token in text.split(|c: char| c.is_whitespace() || c == '(' || c == ')' || c == ',') {
        let trimmed = token.trim_start_matches('v').trim_end_matches('.');
        if is_valid_semver(trimmed) {
            return Some(trimmed.to_owned());
        }
    }
    None
}

pub fn is_valid_semver(s: &str) -> bool {
    let base = s.split('-').next().unwrap_or(s);
    let parts: Vec<&str> = base.split('.').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return false;
    }
    parts
        .iter()
        .all(|p| !p.is_empty() && p.len() <= 8 && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Parses `claude auth status --json` output into `(LoginState, api_key_auth)`.
/// Strictly reads only boolean/method fields; never logs or retains credentials, tokens, or account PII.
pub fn parse_claude_auth_status_json(stdout: &str) -> (LoginState, Option<bool>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(stdout) else {
        return (LoginState::Unknown, None);
    };
    let Some(logged_in) = val.get("loggedIn").and_then(serde_json::Value::as_bool) else {
        return (LoginState::Unknown, None);
    };
    if !logged_in {
        return (LoginState::LoggedOut, None);
    }
    let method = val
        .get("authMethod")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let api_key_auth = if matches!(method, "api_key" | "apiKey" | "anthropic_api_key") {
        Some(true)
    } else {
        None
    };
    (LoginState::LoggedIn, api_key_auth)
}

/// Read-only Claude login check: first inspects `oauthAccount` presence in `.claude.json` or
/// `.credentials.json` existence; when neither file exists (e.g. macOS Keychain / OAuth token
/// accounts in Claude Code 2.1+), falls back to `claude auth status --json` with a scrubbed
/// environment and strict timeout without logging any credentials or account data.
async fn probe_claude_login(home: &Path, binary: &Path) -> (LoginState, Option<bool>) {
    let config_dir = env::var("CLAUDE_CONFIG_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let config_file = match &config_dir {
        Some(dir) => dir.join(".claude.json"),
        None => home.join(".claude.json"),
    };
    if let Ok(raw) = fs::read_to_string(&config_file) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if val.get("oauthAccount").is_some_and(|v| v.is_object()) {
                return (LoginState::LoggedIn, None);
            }
        }
    }
    let state_dir = config_dir.unwrap_or_else(|| home.join(".claude"));
    if state_dir.join(".credentials.json").exists() {
        return (LoginState::LoggedIn, None);
    }

    let mut cmd = Command::new(binary);
    cmd.args(["auth", "status", "--json"])
        .env_clear()
        .envs(claude_launch_env())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let Ok(Ok(output)) = tokio::time::timeout(
        Duration::from_secs(CLAUDE_AUTH_PROBE_TIMEOUT_SECS),
        cmd.output(),
    )
    .await
    else {
        return (LoginState::Unknown, None);
    };

    if !output.status.success() && output.stdout.is_empty() {
        return (LoginState::Unknown, None);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_claude_auth_status_json(&stdout)
}

/// Read-only Codex login check: checks `$CODEX_HOME/auth.json` presence without reading secrets.
fn probe_codex_login(home: &Path) -> LoginState {
    let codex_home = env::var("CODEX_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    if codex_home.join("auth.json").exists() {
        LoginState::LoggedIn
    } else {
        // The sign-in may be in the keychain. Codex's own answer decides (`sign_in.rs`).
        LoginState::Unknown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_semver_handles_common_cli_outputs() {
        assert_eq!(
            extract_semver("1.0.32 (Claude Code)\n"),
            Some("1.0.32".into())
        );
        assert_eq!(extract_semver("codex-cli 0.172.0"), Some("0.172.0".into()));
        assert_eq!(extract_semver("1.5.25\n"), Some("1.5.25".into()));
        assert_eq!(
            extract_semver("agy version v1.5.26-beta.1"),
            Some("1.5.26-beta.1".into())
        );
        assert_eq!(extract_semver("unknown output"), None);
    }

    #[test]
    fn parse_claude_auth_status_json_handles_oauth_apikey_and_logged_out() {
        assert_eq!(
            parse_claude_auth_status_json(
                r#"{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}"#
            ),
            (LoginState::LoggedIn, None)
        );
        assert_eq!(
            parse_claude_auth_status_json(r#"{"loggedIn":true,"authMethod":"claude.ai"}"#),
            (LoginState::LoggedIn, None)
        );
        assert_eq!(
            parse_claude_auth_status_json(r#"{"loggedIn":true,"authMethod":"api_key"}"#),
            (LoginState::LoggedIn, Some(true))
        );
        assert_eq!(
            parse_claude_auth_status_json(r#"{"loggedIn":false,"authMethod":"none"}"#),
            (LoginState::LoggedOut, None)
        );
        assert_eq!(
            parse_claude_auth_status_json("not json"),
            (LoginState::Unknown, None)
        );
    }

    #[tokio::test]
    async fn discovery_reports_every_runtime() {
        let usage = UsageStore::open_in_memory().unwrap();
        let found = discover_active_runtimes(Some(&usage)).await;
        let ids: Vec<RuntimeId> = found.iter().map(|r| r.id).collect();
        assert_eq!(ids, RuntimeId::ALL);
    }
}
