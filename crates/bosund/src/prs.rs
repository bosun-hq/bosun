//! On-demand GitHub PR operations, GitHub previews, machine preference persistence,
//! on-demand Codex reset-credit details, and PID-scoped listening port inspection.
//!
//! Design invariants:
//! - ZERO background polling or resident watchers: all `gh`, `git`, `codex app-server`,
//!   and `lsof` invocations run strictly on-demand with bounded timeouts and `kill_on_drop(true)`.
//! - Wire formats match `@bosun/protocol` (`runtime-billing.ts`, `runtime-update-checks.ts`,
//!   `pr-diff.ts`, `pr-checkout.ts`, `github-preview.ts`, `runtime-quota.ts`) and
//!   `apps/client/src/commands/result.ts`.
//! - V1 3-Runtime Lock: billing preferences cover only `claude` and `codex`.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::time::timeout;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

// ---------------------------------------------------------------------------
// Wire Constants
// ---------------------------------------------------------------------------

pub const MACHINE_PREFS_FILE: &str = "machine-prefs.json";
pub const RUNTIME_BILLING_SET: &str = "runtime_billing_set";
pub const RUNTIME_UPDATE_CHECKS_SET: &str = "runtime_update_checks_set";
pub const MACHINE_DIRECT_SET: &str = "machine_direct_set";
pub const CODEX_RESET_CREDIT_DETAILS: &str = "codex_reset_credit_details";

pub const MAX_RUNTIME_BILLING_TTL_MS: i64 = 60_000;
pub const MAX_RUNTIME_UPDATE_CHECKS_TTL_MS: i64 = 60_000;
pub const CODEX_RESET_CREDIT_DETAILS_TTL_MS: i64 = 60_000;
pub const MAX_POLICY_REVISION: i64 = 9_007_199_254_740_991;

pub const PR_DIFF_BYTES: usize = 96 * 1024;
pub const GITHUB_PREVIEW_BYTES: usize = 96 * 1024;
pub const GITHUB_BODY_BYTES: usize = 16 * 1024;
pub const GITHUB_PATCH_BYTES: usize = 64 * 1024;
pub const GITHUB_PAGE_ROWS: usize = 25;
pub const MAX_CODEX_RESET_CREDIT_ROWS: usize = 16;
pub const MAX_CODEX_RESET_CREDIT_COUNT: u64 = 1_000_000;
pub const MAX_PORT_LISTENERS: usize = 32;

const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(15);
const CODEX_RPC_TIMEOUT: Duration = Duration::from_secs(10);
const LSOF_TIMEOUT: Duration = Duration::from_secs(5);
const GITHUB_HOST: &str = "github.com";

pub const MACHINE_PREFERENCE_REASONS: &[&str] = &[
    "expired",
    "stale_revision",
    "missing_checkpoint",
    "wrong_account",
    "fork",
    "invalid",
    "not_client",
    "unsupported_op",
    "unavailable",
    "internal_error",
];

pub const PR_MERGE_REASONS: &[&str] = &[
    "auth",
    "unauthorized",
    "checks_required",
    "conflict",
    "rate_limited",
    "refused",
    "not_installed",
];

// ---------------------------------------------------------------------------
// 1. MachinePreferencesStore (<bosun_home>/machine-prefs.json, mode 0o600)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeBillingMode {
    Subscription,
    ApiKey,
    Auto,
}

impl RuntimeBillingMode {
    fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "subscription" => Some(Self::Subscription),
            "api_key" => Some(Self::ApiKey),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }

    /// Projects to the strict `"subscription" | "api_key"` wire mode accepted by `readRuntimeBilling`.
    fn wire_snapshot_str(self, api_key_available: bool) -> &'static str {
        match self {
            Self::Subscription => "subscription",
            Self::ApiKey => "api_key",
            Self::Auto => {
                if api_key_available {
                    "api_key"
                } else {
                    "subscription"
                }
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeBillingEntry {
    pub mode: RuntimeBillingMode,
    pub revision: u64,
}

impl Default for RuntimeBillingEntry {
    fn default() -> Self {
        Self {
            mode: RuntimeBillingMode::Subscription,
            revision: 0,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeBillingPrefs {
    #[serde(default)]
    pub claude: RuntimeBillingEntry,
    #[serde(default)]
    pub codex: RuntimeBillingEntry,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeUpdateChecksPrefs {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub local_off: bool,
}

impl Default for RuntimeUpdateChecksPrefs {
    fn default() -> Self {
        // Asking public registries is the person's choice.
        Self {
            enabled: false,
            revision: 0,
            local_off: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachinePreferencesFile {
    #[serde(default = "default_prefs_version")]
    v: u32,
    #[serde(default)]
    runtime_billing: RuntimeBillingPrefs,
    #[serde(default)]
    runtime_update_checks: RuntimeUpdateChecksPrefs,
    #[serde(default)]
    direct_enabled: bool,
}

impl Default for MachinePreferencesFile {
    fn default() -> Self {
        Self {
            v: 1,
            runtime_billing: RuntimeBillingPrefs::default(),
            runtime_update_checks: RuntimeUpdateChecksPrefs::default(),
            direct_enabled: false,
        }
    }
}

const fn default_prefs_version() -> u32 {
    1
}

#[derive(Debug, Default)]
struct MachinePreferencesInner {
    prefs: MachinePreferencesFile,
    claude_api_key_override: Option<bool>,
    codex_api_key_override: Option<bool>,
}

/// Persistent machine preference store (`<bosun_home>/machine-prefs.json`, mode `0o600`).
pub struct MachinePreferencesStore {
    path: PathBuf,
    inner: Mutex<MachinePreferencesInner>,
}

impl MachinePreferencesStore {
    /// Opens or initializes `<bosun_home>/machine-prefs.json`.
    pub fn open(bosun_home: &Path) -> io::Result<Self> {
        let path = bosun_home.join(MACHINE_PREFS_FILE);
        let prefs = match fs::read(&path) {
            Ok(raw) => {
                let mut prefs = serde_json::from_slice::<MachinePreferencesFile>(&raw)
                    .map_err(|err| io::Error::new(ErrorKind::InvalidData, err))?;
                // Files of earlier versions hold an "on" that nobody chose.
                if prefs.runtime_update_checks.revision == 0 {
                    prefs.runtime_update_checks.enabled = false;
                }
                prefs
            }
            Err(err) if err.kind() == ErrorKind::NotFound => MachinePreferencesFile::default(),
            Err(err) => return Err(err),
        };
        Ok(Self {
            path,
            inner: Mutex::new(MachinePreferencesInner {
                prefs,
                claude_api_key_override: None,
                codex_api_key_override: None,
            }),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Optional runtime override for advertised `apiKeyAvailable` flags (primarily for tests/runtime detection).
    pub fn set_api_key_availability(&self, claude: Option<bool>, codex: Option<bool>) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.claude_api_key_override = claude;
            guard.codex_api_key_override = codex;
        }
    }

    /// Configures the local-config `localOff` flag advertised in `runtimeUpdateChecks`.
    pub fn set_local_update_checks_off(&self, local_off: bool) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.prefs.runtime_update_checks.local_off = local_off;
        }
    }

    pub fn direct_enabled(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.prefs.direct_enabled)
            .unwrap_or(false)
    }

    pub fn billing_mode(&self, runtime: &str) -> Option<RuntimeBillingMode> {
        let guard = self.inner.lock().ok()?;
        match runtime {
            "claude" => Some(guard.prefs.runtime_billing.claude.mode),
            "codex" => Some(guard.prefs.runtime_billing.codex.mode),
            _ => None,
        }
    }

    /// Produces exact JSON accepted by `@bosun/protocol` `readRuntimeBilling`.
    pub fn runtime_billing_snapshot_json(&self) -> Value {
        let guard = match self.inner.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let claude_key = guard
            .claude_api_key_override
            .unwrap_or_else(|| non_empty_env("ANTHROPIC_API_KEY"));
        let codex_key = guard
            .codex_api_key_override
            .unwrap_or_else(|| non_empty_env("OPENAI_API_KEY"));
        let claude = &guard.prefs.runtime_billing.claude;
        let codex = &guard.prefs.runtime_billing.codex;
        json!({
            "v": 1,
            "claude": {
                "mode": claude.mode.wire_snapshot_str(claude_key),
                "revision": claude.revision,
                "apiKeyAvailable": claude_key,
            },
            "codex": {
                "mode": codex.mode.wire_snapshot_str(codex_key),
                "revision": codex.revision,
                "apiKeyAvailable": codex_key,
            }
        })
    }

    /// Produces exact JSON accepted by `@bosun/protocol` `readRuntimeUpdateChecks`.
    pub fn runtime_update_checks_snapshot_json(&self) -> Value {
        let guard = match self.inner.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let uc = &guard.prefs.runtime_update_checks;
        json!({
            "v": 1,
            "enabled": uc.enabled,
            "revision": uc.revision,
            "localOff": uc.local_off,
        })
    }

    /// Applies `runtime_billing_set` matching `parseRuntimeBillingSet` and `MACHINE_PREFERENCE_REASONS`.
    pub fn handle_runtime_billing_set(
        &self,
        body: &Value,
        now_ms: i64,
    ) -> Result<Value, &'static str> {
        let obj = body.as_object().ok_or("invalid")?;
        ensure_allowed_keys(obj, &["op", "ckpt", "runtime", "mode", "ifRevision", "expiresAt"])?;
        if let Some(op) = obj.get("op") {
            if op.as_str() != Some(RUNTIME_BILLING_SET) {
                return Err("invalid");
            }
        }
        let runtime = obj.get("runtime").and_then(Value::as_str).ok_or("invalid")?;
        if runtime != "claude" && runtime != "codex" {
            return Err("invalid");
        }
        let mode_str = obj.get("mode").and_then(Value::as_str).ok_or("invalid")?;
        let mode = RuntimeBillingMode::from_wire(mode_str).ok_or("invalid")?;
        let if_revision = parse_policy_revision(obj.get("ifRevision"))?;
        validate_deadline(obj.get("expiresAt"), now_ms, MAX_RUNTIME_BILLING_TTL_MS)?;

        let mut guard = self.inner.lock().map_err(|_| "unavailable")?;
        let current = match runtime {
            "claude" => &guard.prefs.runtime_billing.claude,
            _ => &guard.prefs.runtime_billing.codex,
        };
        if current.revision != if_revision {
            return Err("stale_revision");
        }
        let next_revision = current
            .revision
            .checked_add(1)
            .filter(|&r| r <= MAX_POLICY_REVISION as u64)
            .ok_or("unavailable")?;

        let prev = guard.prefs.clone();
        match runtime {
            "claude" => {
                guard.prefs.runtime_billing.claude.mode = mode;
                guard.prefs.runtime_billing.claude.revision = next_revision;
            }
            _ => {
                guard.prefs.runtime_billing.codex.mode = mode;
                guard.prefs.runtime_billing.codex.revision = next_revision;
            }
        }
        if persist_private_json(&self.path, &guard.prefs).is_err() {
            guard.prefs = prev;
            return Err("unavailable");
        }
        Ok(json!({ "outcome": "accepted", "disposition": "applied" }))
    }

    /// Whether the registries may be asked now, and the revision that says so.
    pub(crate) fn update_checks_effective(&self) -> Option<u64> {
        let guard = self.inner.lock().ok()?;
        let checks = &guard.prefs.runtime_update_checks;
        (checks.enabled && !checks.local_off).then_some(checks.revision)
    }

    /// Applies `runtime_update_checks_set` matching `parseRuntimeUpdateChecksSet` and `MACHINE_PREFERENCE_REASONS`.
    pub fn handle_runtime_update_checks_set(
        &self,
        body: &Value,
        now_ms: i64,
    ) -> Result<Value, &'static str> {
        let obj = body.as_object().ok_or("invalid")?;
        ensure_allowed_keys(obj, &["op", "ckpt", "enabled", "ifRevision", "expiresAt"])?;
        if let Some(op) = obj.get("op") {
            if op.as_str() != Some(RUNTIME_UPDATE_CHECKS_SET) {
                return Err("invalid");
            }
        }
        let enabled = obj.get("enabled").and_then(Value::as_bool).ok_or("invalid")?;
        let if_revision = parse_policy_revision(obj.get("ifRevision"))?;
        validate_deadline(
            obj.get("expiresAt"),
            now_ms,
            MAX_RUNTIME_UPDATE_CHECKS_TTL_MS,
        )?;

        let mut guard = self.inner.lock().map_err(|_| "unavailable")?;
        if guard.prefs.runtime_update_checks.revision != if_revision {
            return Err("stale_revision");
        }
        if guard.prefs.runtime_update_checks.enabled == enabled {
            return Ok(json!({ "outcome": "accepted", "disposition": "applied" }));
        }
        let next_revision = guard
            .prefs
            .runtime_update_checks
            .revision
            .checked_add(1)
            .filter(|&r| r <= MAX_POLICY_REVISION as u64)
            .ok_or("unavailable")?;

        let prev = guard.prefs.clone();
        guard.prefs.runtime_update_checks.enabled = enabled;
        guard.prefs.runtime_update_checks.revision = next_revision;
        if persist_private_json(&self.path, &guard.prefs).is_err() {
            guard.prefs = prev;
            return Err("unavailable");
        }
        Ok(json!({ "outcome": "accepted", "disposition": "applied" }))
    }

    /// Applies `machine_direct_set` matching `parseMachineDirectSet`.
    pub fn handle_machine_direct_set(&self, body: &Value) -> Result<Value, &'static str> {
        let obj = body.as_object().ok_or("invalid")?;
        ensure_allowed_keys(obj, &["op", "ckpt", "enabled"])?;
        if let Some(op) = obj.get("op") {
            if op.as_str() != Some(MACHINE_DIRECT_SET) {
                return Err("invalid");
            }
        }
        let enabled = obj.get("enabled").and_then(Value::as_bool).ok_or("invalid")?;

        let mut guard = self.inner.lock().map_err(|_| "unavailable")?;
        let prev = guard.prefs.clone();
        guard.prefs.direct_enabled = enabled;
        if persist_private_json(&self.path, &guard.prefs).is_err() {
            guard.prefs = prev;
            return Err("unavailable");
        }
        Ok(json!({ "outcome": "accepted", "disposition": "applied" }))
    }
}

fn non_empty_env(name: &str) -> bool {
    std::env::var(name)
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

pub(crate) fn persist_private_json<T: Serialize>(path: &Path, data: &T) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent)?;
            #[cfg(unix)]
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let bytes = serde_json::to_vec_pretty(data)
        .map_err(|err| io::Error::new(ErrorKind::InvalidData, err))?;
    let fname = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("machine-prefs.json");
    let nanos = Utc::now().timestamp_nanos_opt().unwrap_or(0);
    let tmp = path.with_file_name(format!(".{fname}.{}.{nanos}.tmp", std::process::id()));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut file = opts.open(&tmp)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    drop(file);
    #[cfg(unix)]
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
    fs::rename(&tmp, path)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 2. On-Demand GitHub PR Operations (zero background polling, 15s timeout)
// ---------------------------------------------------------------------------

/// Returns `true` for all PR and GitHub preview command operations.
pub fn is_pr_or_github_op(op: &str) -> bool {
    matches!(
        op,
        "pr.read"
            | "pr.detail"
            | "pr.diff"
            | "pr.checks"
            | "pr.merge"
            | "pr.mergeTarget"
            | "pr.checkout"
            | "github.preview"
            | "github.previewPage"
    )
}

/// Returns `true` iff `op` is a `@bosun/protocol` GitHub preview operation.
pub fn is_github_preview_op(op: &str) -> bool {
    matches!(op, "github.preview" | "github.previewPage")
}

#[derive(Debug)]
struct CmdOutput {
    status_code: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
    not_installed: bool,
}

async fn run_cmd(program: &str, args: &[&str], cwd: &Path, limit: Duration) -> CmdOutput {
    let gh = std::env::var("BOSUN_GH_EXECUTABLE").ok().filter(|v| program == "gh" && !v.is_empty());
    let mut cmd = Command::new(gh.as_deref().unwrap_or(program));
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if program == "gh" {
        cmd.env("GH_HOST", GITHUB_HOST)
            .env("GH_PROMPT_DISABLED", "1")
            .env("GH_NO_UPDATE_NOTIFIER", "1")
            .env("GH_NO_EXTENSION_UPDATE_NOTIFIER", "1")
            .env("GH_TELEMETRY", "false");
        // A sign-in for Bosun alone, instead of the one of `gh`.
        let saved = std::fs::read_to_string(crate::config::bosun_home().join("github-token"));
        if let Some(token) = saved.ok().as_deref().map(str::trim).filter(|token| !token.is_empty()) {
            cmd.env("GH_TOKEN", token);
        }
    }
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return CmdOutput {
                status_code: None,
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
                not_installed: true,
            };
        }
        Err(err) => {
            return CmdOutput {
                status_code: None,
                stdout: String::new(),
                stderr: err.to_string(),
                timed_out: false,
                not_installed: false,
            };
        }
    };
    match timeout(limit, child.wait_with_output()).await {
        Ok(Ok(out)) => CmdOutput {
            status_code: out.status.code(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            timed_out: false,
            not_installed: false,
        },
        Ok(Err(err)) => CmdOutput {
            status_code: None,
            stdout: String::new(),
            stderr: err.to_string(),
            timed_out: false,
            not_installed: false,
        },
        Err(_) => CmdOutput {
            status_code: None,
            stdout: String::new(),
            stderr: "timed out".to_owned(),
            timed_out: true,
            not_installed: false,
        },
    }
}

/// Parses HTTP status + body from `gh api --include` stdout.
fn split_gh_http(stdout: &str) -> (Option<u16>, &str) {
    let split = stdout
        .find("\r\n\r\n")
        .map(|i| (i, 4))
        .or_else(|| stdout.find("\n\n").map(|i| (i, 2)));
    let Some((idx, sep_len)) = split else {
        return (None, stdout);
    };
    let head = &stdout[..idx];
    let body = &stdout[idx + sep_len..];
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok());
    (status, body)
}

fn extract_http_status_from_stderr(stderr: &str) -> Option<u16> {
    let lower = stderr.to_ascii_lowercase();
    let idx = lower.find("http ")?;
    let rest = lower[idx + 5..].trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.len() == 3 {
        digits.parse::<u16>().ok()
    } else {
        None
    }
}

/// Maps `gh` CLI merge failures to exact `PR_MERGE_REASONS` (`auth`, `unauthorized`,
/// `checks_required`, `conflict`, `rate_limited`, `refused`, `not_installed`) and standard codes.
pub fn map_gh_merge_error(
    status: Option<u16>,
    exit_code: Option<i32>,
    stderr: &str,
    timed_out: bool,
    not_installed: bool,
) -> &'static str {
    if not_installed {
        return "not_installed";
    }
    if timed_out {
        return "unavailable";
    }
    let lower = stderr.to_ascii_lowercase();
    let http = status.or_else(|| extract_http_status_from_stderr(stderr));

    if http == Some(429)
        || lower.contains("rate limit")
        || lower.contains("secondary rate limit")
        || lower.contains("abuse detection")
        || lower.contains("x-ratelimit-remaining: 0")
    {
        return "rate_limited";
    }
    if http == Some(401)
        || exit_code == Some(4)
        || lower.contains("not logged in")
        || lower.contains("gh auth login")
        || lower.contains("bad credentials")
        || lower.contains("requires authentication")
    {
        return "auth";
    }
    if http == Some(403) {
        if lower.contains("permission")
            || lower.contains("forbidden")
            || lower.contains("not accessible")
            || lower.contains("protected branch")
            || lower.contains("not authorized")
        {
            return "unauthorized";
        }
        return "auth";
    }
    if http == Some(409) || lower.contains("head branch was modified") {
        return "conflict";
    }
    if http == Some(405) || http == Some(422) {
        if lower.contains("required status check")
            || lower.contains("checks are required")
            || lower.contains("check is required")
            || lower.contains("status check")
        {
            return "checks_required";
        }
        if lower.contains("conflict")
            || lower.contains("not mergeable")
            || lower.contains("cannot be merged")
        {
            return "conflict";
        }
        return "refused";
    }
    if http == Some(404)
        || lower.contains("could not resolve to a pullrequest")
        || lower.contains("could not resolve to a repository")
    {
        return "not_found";
    }
    if matches!(http, Some(400..=499)) {
        return "refused";
    }
    "unavailable"
}

fn map_gh_preview_error(out: &CmdOutput, status: Option<u16>) -> &'static str {
    if out.not_installed {
        return "gh_missing";
    }
    if out.timed_out {
        return "unavailable";
    }
    let lower = out.stderr.to_ascii_lowercase();
    let http = status.or_else(|| extract_http_status_from_stderr(&out.stderr));
    if http == Some(429) || lower.contains("rate limit") || lower.contains("abuse detection") {
        return "rate_limited";
    }
    if http == Some(401)
        || out.status_code == Some(4)
        || lower.contains("not logged in")
        || lower.contains("gh auth login")
        || lower.contains("bad credentials")
    {
        return "gh_not_logged_in";
    }
    if http == Some(403) {
        return "github_no_access";
    }
    if http == Some(404) || lower.contains("not found") {
        return "not_found";
    }
    "unavailable"
}

async fn detect_git_repo_and_branch(cwd: &Path) -> Result<(String, String), &'static str> {
    let remote = run_cmd("git", &["remote", "get-url", "origin"], cwd, SUBPROCESS_TIMEOUT).await;
    if remote.status_code != Some(0) {
        return Err("not_found");
    }
    let repo = parse_github_remote(remote.stdout.trim()).ok_or("not_found")?;
    let branch_out = run_cmd(
        "git",
        &["symbolic-ref", "--short", "HEAD"],
        cwd,
        SUBPROCESS_TIMEOUT,
    )
    .await;
    if branch_out.status_code != Some(0) {
        return Err("not_found");
    }
    let branch = branch_out.stdout.trim().to_owned();
    if branch.is_empty() || branch.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("not_found");
    }
    Ok((repo, branch))
}

pub(crate) fn parse_github_remote(remote: &str) -> Option<String> {
    let stripped = remote
        .strip_prefix("https://github.com/")
        .or_else(|| remote.strip_prefix("ssh://git@github.com/"))
        .or_else(|| remote.strip_prefix("git@github.com:"))?;
    let no_git = stripped
        .strip_suffix(".git")
        .or_else(|| stripped.strip_suffix(".GIT"))
        .unwrap_or(stripped);
    let lower = no_git.to_ascii_lowercase();
    if is_valid_repo(&lower) {
        Some(lower)
    } else {
        None
    }
}

/// The pull request of a branch: the open one, or else the newest closed one. Not one from a fork's branch of the
/// same name.
pub(crate) async fn snapshot_of_branch(repo: &str, branch: &str, cwd: &Path) -> Result<Option<Value>, &'static str> {
    let owner = repo.split('/').next().unwrap_or_default();
    let (path, head) = (format!("repos/{repo}/pulls"), format!("head={owner}:{branch}"));
    let mut number = None;
    for state in ["state=open", "state=closed"] {
        let args = [
            "api", "--hostname", GITHUB_HOST, "--include", "--method", "GET", "--raw-field", &head, "--raw-field", state,
            "--raw-field", "per_page=100", "--", &path,
        ];
        let out = run_cmd("gh", &args, cwd, SUBPROCESS_TIMEOUT).await;
        let (status, raw) = split_gh_http(&out.stdout);
        if out.status_code != Some(0) || matches!(status, Some(400..)) {
            let code = map_gh_merge_error(status, out.status_code, &out.stderr, out.timed_out, out.not_installed);
            return Err(if matches!(code, "auth" | "unauthorized") { "auth_required" } else { code });
        }
        let pulls: Vec<Value> = serde_json::from_str(raw).map_err(|_| "invalid_response")?;
        let own = |pr: &&Value| {
            let from = pr["head"]["repo"]["full_name"].as_str();
            from.is_some_and(|from| from.eq_ignore_ascii_case(repo)) && pr["head"]["ref"] == branch
        };
        let own: Vec<&Value> = pulls.iter().filter(own).collect();
        if state == "state=open" && own.len() > 1 {
            return Err("refused");
        }
        number = own.first().and_then(|pr| pr["number"].as_u64());
        if number.is_some() {
            break;
        }
    }
    let Some(number) = number else { return Ok(None) };
    let pr = fetch_pr_snapshot_on_demand(&json!({ "repo": repo, "number": number }), cwd).await?;
    if pr["headBranch"] != branch { Err("invalid_response") } else { Ok(Some(pr)) }
}

async fn fetch_pr_snapshot_on_demand(
    body: &Value,
    cwd: &Path,
) -> Result<Value, &'static str> {
    let explicit_repo = body.get("repo").and_then(Value::as_str);
    let explicit_num = body.get("number").and_then(Value::as_u64);
    let (repo, number_opt) = match (explicit_repo, explicit_num) {
        (Some(r), Some(n)) => {
            if !is_valid_repo(r) || !is_valid_pr_number(n) {
                return Err("invalid");
            }
            (r.to_owned(), Some(n))
        }
        (None, None) => {
            let (r, _branch) = detect_git_repo_and_branch(cwd).await?;
            (r, None)
        }
        _ => return Err("invalid"),
    };

    let fields = "number,title,url,state,isDraft,headRefName,headRefOid,baseRefName,closedAt,mergeStateStatus,reviewDecision,latestReviews,statusCheckRollup";
    let num_str = number_opt.map(|n| n.to_string());
    let mut args = vec!["pr", "view"];
    if let Some(ref ns) = num_str {
        args.push(ns.as_str());
        args.push("--repo");
        args.push(repo.as_str());
    }
    args.push("--json");
    args.push(fields);

    let out = run_cmd("gh", &args, cwd, SUBPROCESS_TIMEOUT).await;
    if out.not_installed {
        return Err("unavailable");
    }
    if out.timed_out || out.status_code != Some(0) {
        let lower = out.stderr.to_ascii_lowercase();
        if lower.contains("no pull requests found") || lower.contains("could not resolve") {
            return Err("not_found");
        }
        if lower.contains("rate limit") {
            return Err("rate_limited");
        }
        return Err("unavailable");
    }
    let raw: Value = serde_json::from_str(&out.stdout).map_err(|_| "unavailable")?;
    let number = raw.get("number").and_then(Value::as_u64).ok_or("unavailable")?;
    let title = raw.get("title").and_then(Value::as_str).ok_or("unavailable")?;
    let url = raw
        .get("url")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("https://{GITHUB_HOST}/{repo}/pull/{number}"));
    let state = raw.get("state").and_then(Value::as_str).ok_or("unavailable")?;
    let draft = raw.get("isDraft").and_then(Value::as_bool).unwrap_or(false);
    let head_branch = raw
        .get("headRefName")
        .and_then(Value::as_str)
        .ok_or("unavailable")?;
    let head_sha = raw
        .get("headRefOid")
        .and_then(Value::as_str)
        .filter(|s| is_valid_sha(s))
        .ok_or("unavailable")?;
    let base_branch = raw
        .get("baseRefName")
        .and_then(Value::as_str)
        .ok_or("unavailable")?;
    let closed_at = if state == "OPEN" {
        Value::Null
    } else {
        raw.get("closedAt")
            .and_then(Value::as_str)
            .and_then(parse_iso_ms)
            .map(|ms| json!(ms))
            .unwrap_or(Value::Null)
    };
    let merge_state = raw
        .get("mergeStateStatus")
        .and_then(Value::as_str)
        .unwrap_or("UNKNOWN");
    let review_decision = raw
        .get("reviewDecision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());

    let reviews: Vec<Value> = raw
        .get("latestReviews")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|r| {
                    let st = r.get("state").and_then(Value::as_str)?;
                    let author = r
                        .get("author")
                        .and_then(|a| a.get("login"))
                        .and_then(Value::as_str)
                        .unwrap_or("ghost");
                    let submitted = r.get("submittedAt").and_then(Value::as_str);
                    Some(json!({ "author": author, "state": st, "submittedAt": submitted }))
                })
                .collect()
        })
        .unwrap_or_default();

    let checks: Vec<Value> = raw
        .get("statusCheckRollup")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|c| {
                    let name = c
                        .get("name")
                        .or_else(|| c.get("context"))
                        .and_then(Value::as_str)?;
                    let st = c
                        .get("conclusion")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .or_else(|| c.get("status").and_then(Value::as_str))
                        .or_else(|| c.get("state").and_then(Value::as_str))?;
                    let check_url = c
                        .get("detailsUrl")
                        .or_else(|| c.get("targetUrl"))
                        .and_then(Value::as_str);
                    Some(json!({ "name": name, "state": st, "url": check_url }))
                })
                .collect()
        })
        .unwrap_or_default();

    let snapshot = json!({
        "repo": repo,
        "number": number,
        "title": title,
        "url": url,
        "state": state,
        "draft": draft,
        "headBranch": head_branch,
        "headSha": head_sha,
        "baseBranch": base_branch,
        "closedAt": closed_at,
        "mergeState": merge_state,
        "reviewDecision": review_decision,
        "reviews": reviews,
        "checks": checks,
    });
    if json_byte_len(&snapshot) > PR_DIFF_BYTES {
        return Err("too_large");
    }
    Ok(snapshot)
}

/// When GitHub merged a pull request of exactly this head into `base`.
pub(crate) async fn merged_pull_request(cwd: &Path, repo: &str, branch: &str, head: &str, base: &str) -> Option<i64> {
    let owner = repo.split('/').next()?;
    let (path, head_field, base_field) = (format!("repos/{repo}/pulls"), format!("head={owner}:{branch}"), format!("base={base}"));
    let args = [
        "api", "--hostname", GITHUB_HOST, "--method", "GET", "--raw-field", &head_field, "--raw-field", &base_field,
        "--raw-field", "state=closed", "--raw-field", "per_page=100", "--", &path,
    ];
    let out = run_cmd("gh", &args, cwd, SUBPROCESS_TIMEOUT).await;
    let pulls: Vec<Value> = serde_json::from_str(&out.stdout).ok().filter(|_| out.status_code == Some(0))?;
    pulls
        .iter()
        .filter(|pr| pr["head"]["sha"] == head && pr["head"]["ref"] == branch && pr["base"]["ref"] == base)
        .find_map(|pr| parse_iso_ms(pr["merged_at"].as_str()?))
}

/// On-demand `pr.read` / `pr.detail` handler returning `{ "pr": PrSnapshot }`.
pub async fn handle_pr_read(body: &Value, cwd: &Path) -> Result<Value, &'static str> {
    let snapshot = fetch_pr_snapshot_on_demand(body, cwd).await?;
    Ok(json!({ "pr": snapshot }))
}

/// On-demand `pr.checks` handler returning `{ "pr": { "headSha", "checks" } }`.
pub async fn handle_pr_checks(body: &Value, cwd: &Path) -> Result<Value, &'static str> {
    let snapshot = fetch_pr_snapshot_on_demand(body, cwd).await?;
    let checks_obj = json!({
        "headSha": snapshot.get("headSha").cloned().unwrap_or(Value::Null),
        "checks": snapshot.get("checks").cloned().unwrap_or_else(|| json!([])),
    });
    if json_byte_len(&checks_obj) > PR_DIFF_BYTES {
        return Err("too_large");
    }
    Ok(json!({ "pr": checks_obj }))
}

/// On-demand `pr.diff` handler returning exact `{ "pr": { repo, number, headSha, baseSha, diff } }`
/// matching `packages/protocol/src/pr-diff.ts` and `apps/client/src/commands/result.ts:144-146`.
pub async fn handle_pr_diff(body: &Value, cwd: &Path) -> Result<Value, &'static str> {
    let (repo, number, expected_sha) = parse_pr_diff_target(body)?;
    let pr_endpoint = format!("repos/{repo}/pulls/{number}");
    let pr_out = run_cmd(
        "gh",
        &["api", "--hostname", GITHUB_HOST, "--include", "--", &pr_endpoint],
        cwd,
        SUBPROCESS_TIMEOUT,
    )
    .await;
    if pr_out.not_installed {
        return Err("unavailable");
    }
    let (status, raw_body) = split_gh_http(&pr_out.stdout);
    if pr_out.timed_out || pr_out.status_code != Some(0) || matches!(status, Some(400..)) {
        let code = map_gh_merge_error(status, pr_out.status_code, &pr_out.stderr, pr_out.timed_out, false);
        return Err(match code {
            "auth" | "rate_limited" | "not_found" => code,
            _ => "unavailable",
        });
    }
    let pr_json: Value = serde_json::from_str(raw_body).map_err(|_| "unavailable")?;
    let head_sha = pr_json
        .get("head")
        .and_then(|h| h.get("sha"))
        .and_then(Value::as_str)
        .filter(|s| is_valid_sha(s))
        .ok_or("unavailable")?;
    if head_sha != expected_sha {
        return Err("stale");
    }
    let base_sha = pr_json
        .get("base")
        .and_then(|b| b.get("sha"))
        .and_then(Value::as_str)
        .filter(|s| is_valid_sha(s))
        .ok_or("unavailable")?;

    let compare_endpoint = format!("repos/{repo}/compare/{base_sha}...{head_sha}");
    let diff_out = run_cmd(
        "gh",
        &[
            "api",
            "--hostname",
            GITHUB_HOST,
            "--include",
            "--method",
            "GET",
            "--header",
            "Accept: application/vnd.github.diff",
            "--",
            &compare_endpoint,
        ],
        cwd,
        SUBPROCESS_TIMEOUT,
    )
    .await;
    let (diff_status, diff_body) = split_gh_http(&diff_out.stdout);
    if diff_out.timed_out || diff_out.status_code != Some(0) || diff_status != Some(200) {
        let code = map_gh_merge_error(
            diff_status,
            diff_out.status_code,
            &diff_out.stderr,
            diff_out.timed_out,
            diff_out.not_installed,
        );
        return Err(match code {
            "auth" | "rate_limited" | "not_found" => code,
            _ => "unavailable",
        });
    }
    if diff_body.len() > PR_DIFF_BYTES {
        return Err("too_large");
    }
    if diff_body.contains('\0') || (!diff_body.is_empty() && !diff_body.starts_with("diff --git "))
    {
        return Err("unsupported_content");
    }
    let pr = json!({
        "repo": repo,
        "number": number,
        "headSha": head_sha,
        "baseSha": base_sha,
        "diff": diff_body,
    });
    if json_byte_len(&pr) > PR_DIFF_BYTES {
        return Err("too_large");
    }
    Ok(json!({ "pr": pr }))
}

/// Validates `pr.merge` inputs strictly (`repo`, `number`, `method == "squash"`,
/// `expectedHeadSha`, `challenge`).
pub fn validate_pr_merge_body(body: &Value) -> Result<(String, u64, String, String), &'static str> {
    let obj = body.as_object().ok_or("invalid")?;
    let (repo, number, expected_sha) = parse_pr_diff_target(body)?;
    if obj.get("method").and_then(Value::as_str) != Some("squash") {
        return Err("invalid");
    }
    let challenge = obj
        .get("challenge")
        .and_then(Value::as_str)
        .filter(|c| !c.is_empty() && c.len() <= 128 && !c.bytes().any(|b| b < 0x20 || b == 0x7f))
        .ok_or("invalid")?;
    Ok((repo, number, expected_sha, challenge.to_owned()))
}

/// On-demand `pr.merge` handler using GitHub's SHA-bound squash endpoint.
pub async fn handle_pr_merge(body: &Value, cwd: &Path) -> Result<Value, &'static str> {
    let (repo, number, expected_sha, _challenge) = validate_pr_merge_body(body)?;
    let endpoint = format!("repos/{repo}/pulls/{number}/merge");
    let sha_field = format!("sha={expected_sha}");
    let out = run_cmd(
        "gh",
        &[
            "api",
            "--hostname",
            GITHUB_HOST,
            "--include",
            "--method",
            "PUT",
            "--raw-field",
            "merge_method=squash",
            "--raw-field",
            &sha_field,
            "--",
            &endpoint,
        ],
        cwd,
        SUBPROCESS_TIMEOUT,
    )
    .await;
    let (status, raw_body) = split_gh_http(&out.stdout);
    if out.timed_out {
        // The merge may have happened.
        return Err("indeterminate");
    }
    if out.not_installed || out.status_code != Some(0) || matches!(status, Some(400..)) {
        return Err(map_gh_merge_error(
            status,
            out.status_code,
            &out.stderr,
            out.timed_out,
            out.not_installed,
        ));
    }
    let parsed: Value = serde_json::from_str(raw_body).map_err(|_| "unavailable")?;
    if parsed.get("merged") == Some(&Value::Bool(false)) {
        return Err("refused");
    }
    let commit = parsed
        .get("sha")
        .and_then(Value::as_str)
        .filter(|s| is_valid_sha(s))
        .ok_or("unavailable")?;
    if parsed.get("merged") != Some(&Value::Bool(true)) {
        return Err("unavailable");
    }
    Ok(json!({ "pr": { "status": "merged", "commit": commit } }))
}

pub const PR_CHECKOUT_REFUSAL_DETAILS: [&str; 4] = ["partial_clone", "sparse_checkout", "git_filter", "unsupported_config"];

/// Refuses repositories whose own configuration would run programs, fetch missing objects or hide files during the
/// checkout. It reads only the file, before any Git command that looks at the working tree.
fn checkout_config_refusal(root: &Path) -> Result<(), &'static str> {
    let git = |args: &[&str]| {
        let (code, out) = crate::files::git(root, args, SUBPROCESS_TIMEOUT).ok_or("unavailable")?;
        String::from_utf8(out).ok().filter(|_| code == 0).ok_or("unavailable")
    };
    let dirs = git(&["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir"])?;
    let (dir, common) = dirs.trim_end().split_once('\n').ok_or("unavailable")?;
    let (dir, common) = (Path::new(dir), Path::new(common));
    let exists = |path: std::path::PathBuf| std::fs::symlink_metadata(path).is_ok();
    if exists(dir.join("config.worktree")) || exists(common.join("objects/info/alternates")) || exists(common.join("info/grafts")) {
        return Err("unsupported_config");
    }
    let config = common.join("config");
    let config = config.to_str().ok_or("unavailable")?;
    let keys = git(&["config", "--file", config, "--no-includes", "--null", "--name-only", "--list"])?.to_ascii_lowercase();
    let any = |matches: &dyn Fn(&str) -> bool| keys.split_terminator('\0').any(matches);
    if any(&|key| key == "extensions.partialclone" || key.starts_with("remote.") && key.ends_with(".promisor")) {
        return Err("partial_clone");
    }
    if any(&|key| matches!(key, "core.sparsecheckout" | "core.sparsecheckoutcone")) {
        return Err("sparse_checkout");
    }
    if any(&|key| key.starts_with("filter.")) {
        return Err("git_filter");
    }
    let runs = |key: &str| {
        matches!(key, "core.worktree" | "diff.external")
            || ["include.", "includeif.", "extensions."].iter().any(|prefix| key.starts_with(prefix))
            || key.starts_with("diff.") && (key.ends_with(".command") || key.ends_with(".textconv"))
            || key.starts_with("merge.") && key.ends_with(".driver")
            || key.starts_with("submodule.") && key.ends_with(".update")
    };
    if any(&runs) {
        return Err("unsupported_config");
    }
    let operations = [
        "index.lock", "HEAD.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-apply",
        "rebase-merge", "sequencer", "BISECT_START", "BISECT_LOG",
    ];
    if operations.iter().any(|name| exists(dir.join(name))) || !crate::files::index_is_visible(root) {
        return Err("conflict");
    }
    Ok(())
}

/// On-demand `pr.checkout` handler returning exact `{ "prCheckout": { repo, number, headSha } }`
/// accepted by `parsePrCheckoutReply`.
pub async fn handle_pr_checkout(body: &Value, cwd: &Path) -> Result<Value, &'static str> {
    let obj = body.as_object().ok_or("invalid")?;
    let (repo, number, expected_sha) = parse_pr_diff_target(body)?;
    if let Some(origin) = obj.get("origin") {
        if origin.as_str() != Some("user") {
            return Err("invalid");
        }
    }
    if let Some(rd) = obj.get("refusalDetails") {
        if rd != &Value::Bool(true) {
            return Err("invalid");
        }
    }
    if let Some(exp) = obj.get("expiresAt") {
        let now_ms = Utc::now().timestamp_millis();
        validate_deadline(Some(exp), now_ms, 90_000)?;
    }

    let thread = obj.get("thread").and_then(Value::as_str).ok_or("invalid")?;
    checkout_config_refusal(cwd)?;
    let git = |args: Vec<String>| async move {
        // A pull request's own hooks must not run by checking it out.
        let mut all = vec!["-c", "core.hooksPath=/dev/null"];
        all.extend(args.iter().map(String::as_str));
        run_cmd("git", &all, cwd, SUBPROCESS_TIMEOUT).await
    };
    let words = |line: &str| line.split(' ').map(str::to_owned).collect::<Vec<_>>();

    // As written in the config: `remote get-url` would apply the user's URL rewrites.
    let remote = git(words("config --get remote.origin.url")).await;
    if parse_github_remote(remote.stdout.trim()).as_deref() != Some(repo.as_str()) {
        return Err("not_found");
    }
    let status = git(words("status --porcelain")).await;
    if status.status_code != Some(0) {
        return Err("unavailable");
    }
    if !status.stdout.trim().is_empty() {
        return Err("conflict");
    }

    let applied = json!({ "prCheckout": { "repo": repo, "number": number, "headSha": expected_sha } });
    // One branch per thread, pull request and head, so that no branch of the user is ever moved.
    let branch = format!("bosun/pr-checkout/{thread}/{number}/{expected_sha}");
    let head = git(words("rev-parse HEAD")).await;
    let on = git(words("symbolic-ref --quiet --short HEAD")).await;
    if git(words(&format!("show-ref --verify --quiet refs/heads/{branch}"))).await.status_code == Some(0) {
        let there = on.stdout.trim() == branch && head.stdout.trim() == expected_sha;
        return if there { Ok(applied) } else { Err("conflict") };
    }
    if on.status_code != Some(0) {
        // Leaving a detached commit that no branch holds would lose it.
        let held = git(words("for-each-ref --count=1 --contains=HEAD refs/heads/")).await;
        if held.status_code != Some(0) || held.stdout.trim().is_empty() {
            return Err("conflict");
        }
    }

    let fetch = git(words(&format!("fetch --no-tags --no-recurse-submodules origin pull/{number}/head"))).await;
    if fetch.status_code != Some(0) {
        let lower = fetch.stderr.to_ascii_lowercase();
        if lower.contains("couldn't find remote ref") || lower.contains("not found") {
            return Err("not_found");
        }
        return Err("unavailable");
    }
    let fetched = git(words("rev-parse FETCH_HEAD")).await;
    if fetched.status_code != Some(0) {
        return Err("unavailable");
    }
    if fetched.stdout.trim() != expected_sha {
        return Err("stale");
    }
    let switch = git(words(&format!(
        "checkout --no-overwrite-ignore --no-guess --no-track --no-recurse-submodules -b {branch} {expected_sha} --"
    )))
    .await;
    if switch.status_code != Some(0) {
        return Err("conflict");
    }
    Ok(applied)
}

/// On-demand `github.preview` / `github.previewPage` handler returning exact `githubPreview`
/// object accepted by `parseGitHubPreviewReply`.
pub async fn handle_github_preview(body: &Value, cwd: &Path) -> Result<Value, &'static str> {
    let obj = body.as_object().ok_or("invalid")?;
    let op = obj.get("op").and_then(Value::as_str).unwrap_or("github.preview");
    if !is_github_preview_op(op) {
        return Err("invalid");
    }
    let kind = obj.get("kind").and_then(Value::as_str).ok_or("invalid")?;
    if kind != "pr" && kind != "issue" {
        return Err("invalid");
    }
    let repo = obj
        .get("repo")
        .and_then(Value::as_str)
        .filter(|r| is_valid_repo(r))
        .ok_or("invalid")?;
    let number = obj
        .get("number")
        .and_then(Value::as_u64)
        .filter(|&n| is_valid_pr_number(n))
        .ok_or("invalid")?;
    let now_ms = Utc::now().timestamp_millis();
    if let Some(exp) = obj.get("expiresAt") {
        validate_deadline(Some(exp), now_ms, 90_000)?;
    }

    if op == "github.preview" {
        return fetch_github_preview_overview(kind, repo, number, cwd, now_ms).await;
    }

    let snapshot = obj
        .get("snapshot")
        .and_then(Value::as_str)
        .filter(|s| is_opaque_token(s))
        .ok_or("invalid")?;
    let section = obj.get("section").and_then(Value::as_str).ok_or("invalid")?;
    if !is_valid_github_section(kind, section) {
        return Err("invalid");
    }
    let cursor = match obj.get("cursor") {
        Some(Value::Null) | None => None,
        Some(Value::String(s)) if is_opaque_token(s) => Some(s.as_str()),
        _ => return Err("invalid"),
    };
    let check_row_v2 = match obj.get("checkRowVersion") {
        None => false,
        Some(v) if v.as_u64() == Some(2) && kind == "pr" && section == "checks" => true,
        _ => return Err("invalid"),
    };

    fetch_github_preview_page(
        kind,
        repo,
        number,
        snapshot,
        section,
        cursor,
        check_row_v2,
        cwd,
        now_ms,
    )
    .await
}

async fn fetch_github_preview_overview(
    kind: &str,
    repo: &str,
    number: u64,
    cwd: &Path,
    now_ms: i64,
) -> Result<Value, &'static str> {
    let endpoint = if kind == "pr" {
        format!("repos/{repo}/pulls/{number}")
    } else {
        format!("repos/{repo}/issues/{number}")
    };
    let out = run_cmd(
        "gh",
        &["api", "--hostname", GITHUB_HOST, "--include", "--", &endpoint],
        cwd,
        SUBPROCESS_TIMEOUT,
    )
    .await;
    let (status, raw_body) = split_gh_http(&out.stdout);
    if out.not_installed || out.timed_out || out.status_code != Some(0) || matches!(status, Some(400..)) {
        return Err(map_gh_preview_error(&out, status));
    }
    let raw: Value = serde_json::from_str(raw_body).map_err(|_| "unavailable")?;
    if kind == "issue" && raw.get("pull_request").is_some() {
        return Err("not_found");
    }

    let title = truncate_utf8(raw.get("title").and_then(Value::as_str).unwrap_or(""), 4096).0;
    let (body_text, body_truncated) = truncate_utf8(
        raw.get("body").and_then(Value::as_str).unwrap_or(""),
        GITHUB_BODY_BYTES,
    );
    let author = raw
        .get("user")
        .and_then(|u| u.get("login"))
        .and_then(Value::as_str)
        .map(|l| json!({ "login": l }))
        .unwrap_or(Value::Null);
    let created_at = raw
        .get("created_at")
        .and_then(Value::as_str)
        .and_then(parse_iso_ms)
        .unwrap_or(now_ms);
    let updated_at = raw
        .get("updated_at")
        .and_then(Value::as_str)
        .and_then(parse_iso_ms)
        .unwrap_or(created_at);

    let snapshot = make_snapshot_id(kind, repo, number, updated_at);
    let summary = if kind == "pr" {
        let state = if raw.get("merged_at").and_then(Value::as_str).is_some()
            || raw.get("merged").and_then(Value::as_bool) == Some(true)
        {
            "merged"
        } else if raw.get("state").and_then(Value::as_str) == Some("closed") {
            "closed"
        } else {
            "open"
        };
        let base_branch = raw
            .get("base")
            .and_then(|b| b.get("ref"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let head_branch = raw
            .get("head")
            .and_then(|h| h.get("ref"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let base_sha = raw
            .get("base")
            .and_then(|b| b.get("sha"))
            .and_then(Value::as_str)
            .filter(|s| is_valid_sha(s))
            .ok_or("unavailable")?;
        let head_sha = raw
            .get("head")
            .and_then(|h| h.get("sha"))
            .and_then(Value::as_str)
            .filter(|s| is_valid_sha(s))
            .ok_or("unavailable")?;
        json!({
            "title": title,
            "body": body_text,
            "bodyTruncated": body_truncated,
            "state": state,
            "author": author,
            "createdAt": created_at,
            "updatedAt": updated_at,
            "draft": raw.get("draft").and_then(Value::as_bool).unwrap_or(false),
            "baseBranch": base_branch,
            "headBranch": head_branch,
            "baseSha": base_sha,
            "headSha": head_sha,
            "additions": raw.get("additions").and_then(Value::as_u64).unwrap_or(0),
            "deletions": raw.get("deletions").and_then(Value::as_u64).unwrap_or(0),
            "changedFiles": raw.get("changed_files").and_then(Value::as_u64).unwrap_or(0),
        })
    } else {
        let state = if raw.get("state").and_then(Value::as_str) == Some("closed") {
            "closed"
        } else {
            "open"
        };
        json!({
            "title": title,
            "body": body_text,
            "bodyTruncated": body_truncated,
            "state": state,
            "author": author,
            "createdAt": created_at,
            "updatedAt": updated_at,
        })
    };

    let preview = json!({
        "kind": kind,
        "repo": repo,
        "number": number,
        "snapshot": snapshot,
        "fetchedAt": now_ms,
        "summary": summary,
    });
    if json_byte_len(&preview) > GITHUB_PREVIEW_BYTES {
        return Err("too_large");
    }
    Ok(json!({ "githubPreview": preview }))
}

#[allow(clippy::too_many_arguments)]
async fn fetch_github_preview_page(
    kind: &str,
    repo: &str,
    number: u64,
    snapshot: &str,
    section: &str,
    cursor: Option<&str>,
    check_row_v2: bool,
    cwd: &Path,
    now_ms: i64,
) -> Result<Value, &'static str> {
    let page_index = match cursor {
        None => 0usize,
        Some(c) => c
            .strip_prefix('p')
            .and_then(|n| n.parse::<usize>().ok())
            .filter(|&n| n >= 1)
            .ok_or("invalid")?,
    };
    let endpoint = match section {
        "comments" => format!("repos/{repo}/issues/{number}/comments?per_page=100"),
        "timeline" => format!("repos/{repo}/issues/{number}/events?per_page=100"),
        "reviews" => format!("repos/{repo}/pulls/{number}/reviews?per_page=100"),
        "files" | "diff" => format!("repos/{repo}/pulls/{number}/files?per_page=100"),
        "checks" => format!("repos/{repo}/pulls/{number}"),
        _ => return Err("invalid"),
    };

    let out = run_cmd(
        "gh",
        &["api", "--hostname", GITHUB_HOST, "--include", "--", &endpoint],
        cwd,
        SUBPROCESS_TIMEOUT,
    )
    .await;
    let (status, raw_body) = split_gh_http(&out.stdout);
    if out.not_installed || out.timed_out || out.status_code != Some(0) || matches!(status, Some(400..)) {
        return Err(map_gh_preview_error(&out, status));
    }
    let raw: Value = serde_json::from_str(raw_body).map_err(|_| "unavailable")?;

    let all_items: Vec<Value> = if section == "checks" {
        let head_sha = raw
            .get("head")
            .and_then(|h| h.get("sha"))
            .and_then(Value::as_str)
            .filter(|s| is_valid_sha(s))
            .ok_or("unavailable")?;
        let runs_ep = format!("repos/{repo}/commits/{head_sha}/check-runs?per_page=100");
        let runs_out = run_cmd(
            "gh",
            &["api", "--hostname", GITHUB_HOST, "--include", "--", &runs_ep],
            cwd,
            SUBPROCESS_TIMEOUT,
        )
        .await;
        let (r_status, r_body) = split_gh_http(&runs_out.stdout);
        if runs_out.not_installed || runs_out.timed_out || runs_out.status_code != Some(0) || matches!(r_status, Some(400..)) {
            return Err(map_gh_preview_error(&runs_out, r_status));
        }
        let runs_json: Value = serde_json::from_str(r_body).map_err(|_| "unavailable")?;
        runs_json
            .get("check_runs")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|cr| project_check_run(cr, repo, check_row_v2))
                    .collect()
            })
            .unwrap_or_default()
    } else {
        let arr = raw.as_array().ok_or("unavailable")?;
        arr.iter()
            .filter_map(|item| project_preview_item(section, item, now_ms))
            .collect()
    };

    let start = page_index.saturating_mul(GITHUB_PAGE_ROWS);
    let end = (start + GITHUB_PAGE_ROWS).min(all_items.len());
    let mut items = if start < all_items.len() {
        all_items[start..end].to_vec()
    } else {
        Vec::new()
    };
    let mut next = if end < all_items.len() && !items.is_empty() {
        Some(format!("p{}", page_index + 1))
    } else {
        None
    };

    // Enforce strict 96 KiB preview budget by shrinking the page slice if needed.
    let mut truncated = false;
    loop {
        let preview = json!({
            "kind": kind,
            "repo": repo,
            "number": number,
            "snapshot": snapshot,
            "fetchedAt": now_ms,
            "section": section,
            "cursor": cursor,
            "next": next,
            "truncated": truncated,
            "items": items,
        });
        if json_byte_len(&preview) <= GITHUB_PREVIEW_BYTES {
            return Ok(json!({ "githubPreview": preview }));
        }
        if items.is_empty() {
            return Err("too_large");
        }
        items.pop();
        next = None;
        truncated = true;
    }
}

fn project_check_run(cr: &Value, repo: &str, v2: bool) -> Option<Value> {
    let run_id = cr.get("id").and_then(Value::as_u64).filter(|&id| id > 0)?;
    let name = truncate_utf8(cr.get("name").and_then(Value::as_str)?, 4096).0;
    let status = cr.get("status").and_then(Value::as_str)?;
    let conclusion = cr.get("conclusion").and_then(Value::as_str);
    let started_at = cr
        .get("started_at")
        .and_then(Value::as_str)
        .and_then(parse_iso_ms);
    let completed_at = cr
        .get("completed_at")
        .and_then(Value::as_str)
        .and_then(parse_iso_ms);
    let at = completed_at.or(started_at);
    let mut map = Map::new();
    map.insert("id".into(), json!(format!("run:{run_id}")));
    map.insert("name".into(), json!(name));
    map.insert("status".into(), json!(status));
    map.insert("conclusion".into(), json!(conclusion));
    map.insert("at".into(), json!(at));
    if v2 {
        let valid_started = match (started_at, completed_at) {
            (Some(s), Some(c)) if s <= c => Some(s),
            (Some(s), None) if at == Some(s) => Some(s),
            _ => None,
        };
        map.insert("startedAt".into(), json!(valid_started));
        map.insert("completedAt".into(), json!(completed_at));
        map.insert("url".into(), json!(format!("https://{GITHUB_HOST}/{repo}/runs/{run_id}")));
    }
    Some(Value::Object(map))
}

fn project_preview_item(section: &str, item: &Value, fallback_ms: i64) -> Option<Value> {
    match section {
        "timeline" => {
            let id = item.get("id").and_then(Value::as_u64)?.to_string();
            let event = item.get("event").and_then(Value::as_str)?;
            let actor = item
                .get("actor")
                .and_then(|a| a.get("login"))
                .and_then(Value::as_str)
                .map(|l| json!({ "login": l }))
                .unwrap_or(Value::Null);
            let at = item
                .get("created_at")
                .and_then(Value::as_str)
                .and_then(parse_iso_ms)
                .unwrap_or(fallback_ms);
            Some(json!({ "id": id, "event": event, "actor": actor, "at": at }))
        }
        "comments" => {
            let id = item.get("id").and_then(Value::as_u64)?.to_string();
            let author = item
                .get("user")
                .and_then(|u| u.get("login"))
                .and_then(Value::as_str)
                .map(|l| json!({ "login": l }))
                .unwrap_or(Value::Null);
            let (body, body_truncated) = truncate_utf8(
                item.get("body").and_then(Value::as_str).unwrap_or(""),
                GITHUB_BODY_BYTES,
            );
            let at = item
                .get("created_at")
                .and_then(Value::as_str)
                .and_then(parse_iso_ms)
                .unwrap_or(fallback_ms);
            Some(json!({
                "id": id,
                "source": "conversation",
                "author": author,
                "body": body,
                "bodyTruncated": body_truncated,
                "at": at,
                "path": Value::Null,
                "line": Value::Null,
            }))
        }
        "reviews" => {
            let id = item.get("id").and_then(Value::as_u64)?.to_string();
            let author = item
                .get("user")
                .and_then(|u| u.get("login"))
                .and_then(Value::as_str)
                .map(|l| json!({ "login": l }))
                .unwrap_or(Value::Null);
            let state = item.get("state").and_then(Value::as_str)?;
            let (body, body_truncated) = truncate_utf8(
                item.get("body").and_then(Value::as_str).unwrap_or(""),
                GITHUB_BODY_BYTES,
            );
            let at = item
                .get("submitted_at")
                .and_then(Value::as_str)
                .and_then(parse_iso_ms)
                .unwrap_or(fallback_ms);
            Some(json!({
                "id": id,
                "author": author,
                "state": state,
                "body": body,
                "bodyTruncated": body_truncated,
                "at": at,
            }))
        }
        "files" => {
            let path = item.get("filename").and_then(Value::as_str)?;
            let prev = item.get("previous_filename").and_then(Value::as_str);
            let status = item.get("status").and_then(Value::as_str).unwrap_or("modified");
            let additions = item.get("additions").and_then(Value::as_u64).unwrap_or(0);
            let deletions = item.get("deletions").and_then(Value::as_u64).unwrap_or(0);
            Some(json!({
                "path": path,
                "previousPath": prev,
                "status": status,
                "additions": additions,
                "deletions": deletions,
            }))
        }
        "diff" => {
            let path = item.get("filename").and_then(Value::as_str)?;
            let patch_opt = item.get("patch").and_then(Value::as_str);
            let (state, patch_val) = match patch_opt {
                Some(p) => {
                    let full = format!("diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n{p}\n");
                    if full.len() > GITHUB_PATCH_BYTES {
                        ("too_large", Value::Null)
                    } else if full.contains('\0') {
                        ("binary", Value::Null)
                    } else {
                        ("complete", json!(full))
                    }
                }
                None => ("unavailable", Value::Null),
            };
            Some(json!({ "path": path, "state": state, "patch": patch_val }))
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// 3. On-Demand codex_reset_credit_details
// ---------------------------------------------------------------------------

/// Normalizes a native Codex `account/rateLimits/read` response into the exact
/// `readCodexResetCreditDetails` JSON object (`packages/protocol/src/runtime-quota.ts`).
pub fn normalize_codex_reset_credits(
    account: &str,
    limits: &Value,
    observed_at: i64,
) -> Option<Value> {
    if !is_runtime_quota_account_alias(account) || observed_at < 0 {
        return None;
    }
    let summary = limits.get("rateLimitResetCredits")?.as_object()?;
    let available_count = summary
        .get("availableCount")
        .and_then(Value::as_u64)
        .filter(|&c| c <= MAX_CODEX_RESET_CREDIT_COUNT)?;

    let Some(raw_credits) = summary.get("credits").and_then(Value::as_array) else {
        return Some(json!({
            "account": account,
            "observedAt": observed_at,
            "availableCount": available_count,
            "earliestExpiryAt": Value::Null,
            "credits": Value::Null,
            "complete": false,
        }));
    };

    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut rows: Vec<(Option<String>, Option<i64>)> = Vec::new();
    let mut lost = false;

    for raw in raw_credits {
        let Some(credit) = raw.as_object() else {
            lost = true;
            continue;
        };
        let Some(status) = credit.get("status").and_then(Value::as_str) else {
            lost = true;
            continue;
        };
        let Some(reset_type) = credit.get("resetType").and_then(Value::as_str) else {
            lost = true;
            continue;
        };
        if status != "available" || reset_type != "codexRateLimits" {
            continue;
        }
        let Some(id) = credit.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            lost = true;
            continue;
        };
        let expires_at = match credit.get("expiresAt") {
            None | Some(Value::Null) => None,
            Some(v) => match parse_epoch_ms_or_secs(v) {
                Some(ms) => Some(ms),
                None => {
                    lost = true;
                    continue;
                }
            },
        };
        if expires_at.is_some_and(|exp| exp <= observed_at) || !seen_ids.insert(id.to_owned()) {
            continue;
        }
        let title = credit
            .get("title")
            .and_then(Value::as_str)
            .and_then(sanitize_credit_title);
        rows.push((title, expires_at));
    }

    rows.sort_by(|a, b| compare_reset_credits(a, b));
    let total_valid = rows.len();
    rows.truncate(MAX_CODEX_RESET_CREDIT_ROWS);
    let complete = !lost && total_valid as u64 == available_count && rows.len() == total_valid;
    let earliest_expiry = if complete {
        rows.first().and_then(|(_, exp)| *exp)
    } else {
        None
    };

    let credits_json: Vec<Value> = rows
        .into_iter()
        .map(|(title, expires_at)| json!({ "title": title, "expiresAt": expires_at }))
        .collect();

    Some(json!({
        "account": account,
        "observedAt": observed_at,
        "availableCount": available_count,
        "earliestExpiryAt": earliest_expiry,
        "credits": credits_json,
        "complete": complete,
    }))
}

fn compare_reset_credits(
    a: &(Option<String>, Option<i64>),
    b: &(Option<String>, Option<i64>),
) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    match (a.1, b.1) {
        (Some(x), Some(y)) if x != y => return x.cmp(&y),
        (Some(_), None) => return Ordering::Less,
        (None, Some(_)) => return Ordering::Greater,
        _ => {}
    }
    match (&a.0, &b.0) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (Some(x), Some(y)) => x.as_bytes().cmp(y.as_bytes()),
    }
}

fn sanitize_credit_title(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 120
        || trimmed.chars().count() > 120
        || trimmed.chars().any(|c| c.is_control())
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// On-demand `codex_reset_credit_details` handler spawning a short-lived `codex app-server`.
pub async fn handle_codex_reset_credit_details(
    body: &Value,
    codex_bin: Option<&Path>,
    now_ms: i64,
) -> Result<Value, &'static str> {
    let obj = body.as_object().ok_or("invalid")?;
    ensure_allowed_keys(obj, &["op", "ckpt", "account", "expiresAt"])?;
    if let Some(op) = obj.get("op") {
        if op.as_str() != Some(CODEX_RESET_CREDIT_DETAILS) {
            return Err("invalid");
        }
    }
    let account = obj
        .get("account")
        .and_then(Value::as_str)
        .filter(|a| is_runtime_quota_account_alias(a))
        .ok_or("invalid")?;
    validate_deadline(
        obj.get("expiresAt"),
        now_ms,
        CODEX_RESET_CREDIT_DETAILS_TTL_MS,
    )?;

    let binary = codex_bin.ok_or("unavailable")?;
    let limits = query_codex_rate_limits_rpc(binary).await.ok_or("unavailable")?;
    let observed_at = Utc::now().timestamp_millis().max(now_ms);
    let details = normalize_codex_reset_credits(account, &limits, observed_at).ok_or("unavailable")?;
    Ok(json!({ "codexResetCredits": details }))
}

async fn query_codex_rate_limits_rpc(binary: &Path) -> Option<Value> {
    let mut child = Command::new(binary)
        .args([
            "app-server",
            "--listen",
            "stdio://",
            "-c",
            "analytics.enabled=false",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;

    let mut stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;
    let mut reader = BufReader::new(stdout).lines();

    let version = option_env!("CARGO_PKG_VERSION").unwrap_or("0.1.4");
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "clientInfo": { "name": "bosund", "version": version },
            "capabilities": { "experimentalApi": true }
        }
    });
    let initialized_notif = json!({ "jsonrpc": "2.0", "method": "initialized" });
    let rate_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "account/rateLimits/read",
        "params": {
            "excludeResetCreditDetails": false,
            "supportsLunaReserve": false
        }
    });

    let rpc_fut = async {
        stdin
            .write_all(format!("{init_req}\n{initialized_notif}\n{rate_req}\n").as_bytes())
            .await
            .ok()?;
        stdin.flush().await.ok()?;
        while let Ok(Some(line)) = reader.next_line().await {
            let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if msg.get("id").and_then(Value::as_u64) == Some(2) {
                return msg.get("result").cloned();
            }
        }
        None
    };

    let result = timeout(CODEX_RPC_TIMEOUT, rpc_fut).await.ok().flatten();
    let _ = child.kill().await;
    result
}

// ---------------------------------------------------------------------------
// 4. On-Demand Dev Port Inspection (PID-scoped lsof, zero background polling)
// ---------------------------------------------------------------------------

/// Parses `lsof -nP -iTCP -sTCP:LISTEN` tabular stdout for the specified `allowed_pids` only.
pub fn parse_lsof_listening_ports(stdout: &str, allowed_pids: &[u32]) -> Vec<Value> {
    if allowed_pids.is_empty() {
        return Vec::new();
    }
    let allowed: HashSet<u32> = allowed_pids.iter().copied().collect();
    let mut seen: BTreeSet<(u16, u32, &'static str)> = BTreeSet::new();
    let mut rows: Vec<(u16, u32, &'static str, String, String)> = Vec::new();

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("COMMAND") {
            continue;
        }
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() < 9 {
            continue;
        }
        let command = cols[0];
        let Ok(pid) = cols[1].parse::<u32>() else {
            continue;
        };
        if !allowed.contains(&pid) {
            continue;
        }
        let family: &'static str = match cols[4] {
            "IPv4" => "ipv4",
            "IPv6" => "ipv6",
            _ => continue,
        };
        let is_listen = cols.last() == Some(&"(LISTEN)");
        let endpoint_col = if is_listen {
            cols[cols.len() - 2]
        } else {
            cols[cols.len() - 1]
        };
        let Some((host, port)) = parse_lsof_host_port(endpoint_col) else {
            continue;
        };
        if seen.insert((port, pid, family)) {
            rows.push((port, pid, family, command.to_owned(), host.to_owned()));
        }
    }

    rows.sort_by(|a, b| (a.0, a.1, a.2).cmp(&(b.0, b.1, b.2)));
    rows.truncate(MAX_PORT_LISTENERS);
    rows.into_iter()
        .map(|(port, pid, family, command, host)| {
            json!({
                "pid": pid,
                "command": command,
                "port": port,
                "host": host,
                "hostFamily": family,
            })
        })
        .collect()
}

fn parse_lsof_host_port(endpoint: &str) -> Option<(&str, u16)> {
    let clean = endpoint.strip_suffix("(LISTEN)").unwrap_or(endpoint).trim();
    if let Some(rest) = clean.strip_prefix('[') {
        let (host, after) = rest.split_once("]:")?;
        let port = after.parse::<u16>().ok().filter(|&p| p >= 1)?;
        return Some((host, port));
    }
    let (host, port_str) = clean.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok().filter(|&p| p >= 1)?;
    Some((host, port))
}

/// Inspects TCP listening sockets on-demand for the given PIDs via `lsof -nP -iTCP -sTCP:LISTEN`.
/// Spawns zero subprocesses when `pids` is empty.
pub async fn inspect_listening_ports(pids: &[u32]) -> Vec<Value> {
    if pids.is_empty() {
        return Vec::new();
    }
    let pid_csv = pids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    let out = run_cmd(
        "lsof",
        &["-nP", "-a", "-p", &pid_csv, "-iTCP", "-sTCP:LISTEN"],
        &cwd,
        LSOF_TIMEOUT,
    )
    .await;
    if out.not_installed || out.timed_out || out.stdout.is_empty() {
        return Vec::new();
    }
    parse_lsof_listening_ports(&out.stdout, pids)
}

// ---------------------------------------------------------------------------
// Shared Validation & Helpers
// ---------------------------------------------------------------------------

fn ensure_allowed_keys(obj: &Map<String, Value>, allowed: &[&str]) -> Result<(), &'static str> {
    if obj.keys().all(|k| allowed.contains(&k.as_str())) {
        Ok(())
    } else {
        Err("invalid")
    }
}

fn parse_policy_revision(val: Option<&Value>) -> Result<u64, &'static str> {
    let n = val.and_then(Value::as_u64).ok_or("invalid")?;
    if n <= MAX_POLICY_REVISION as u64 {
        Ok(n)
    } else {
        Err("invalid")
    }
}

fn validate_deadline(val: Option<&Value>, now_ms: i64, max_ttl_ms: i64) -> Result<i64, &'static str> {
    let exp = val.and_then(Value::as_i64).ok_or("invalid")?;
    if exp.abs() > MAX_POLICY_REVISION {
        return Err("invalid");
    }
    if exp <= now_ms {
        return Err("expired");
    }
    if exp.saturating_sub(now_ms) > max_ttl_ms {
        return Err("invalid");
    }
    Ok(exp)
}

fn is_valid_repo(repo: &str) -> bool {
    if repo.is_empty() || repo.len() > 140 || repo.ends_with(".git") {
        return false;
    }
    let Some((owner, name)) = repo.split_once('/') else {
        return false;
    };
    if owner.is_empty() || name.is_empty() || name.contains('/') || name == "." || name == ".." {
        return false;
    }
    let owner_ok = owner.as_bytes()[0].is_ascii_lowercase() || owner.as_bytes()[0].is_ascii_digit();
    owner_ok
        && owner
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-'))
}

fn is_valid_sha(sha: &str) -> bool {
    sha.len() == 40
        && sha
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_valid_pr_number(n: u64) -> bool {
    (1..=2_147_483_647).contains(&n)
}

fn is_opaque_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_valid_github_section(kind: &str, section: &str) -> bool {
    match kind {
        "issue" => matches!(section, "timeline" | "comments"),
        "pr" => matches!(
            section,
            "timeline" | "comments" | "checks" | "reviews" | "files" | "diff"
        ),
        _ => false,
    }
}

fn is_runtime_quota_account_alias(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("use_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

fn parse_pr_diff_target(body: &Value) -> Result<(String, u64, String), &'static str> {
    let obj = body.as_object().ok_or("invalid")?;
    let repo = obj
        .get("repo")
        .and_then(Value::as_str)
        .filter(|r| is_valid_repo(r))
        .ok_or("invalid")?;
    let number = obj
        .get("number")
        .and_then(Value::as_u64)
        .filter(|&n| is_valid_pr_number(n))
        .ok_or("invalid")?;
    let sha = obj
        .get("expectedHeadSha")
        .and_then(Value::as_str)
        .filter(|s| is_valid_sha(s))
        .ok_or("invalid")?;
    Ok((repo.to_owned(), number, sha.to_owned()))
}

fn parse_iso_ms(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
        .filter(|&ms| ms >= 0)
}

fn parse_epoch_ms_or_secs(val: &Value) -> Option<i64> {
    let n = val.as_i64()?;
    if n < 0 {
        return None;
    }
    // Native Codex app-server sends epoch seconds (< 1e12); normalize to epoch ms.
    if n < 1_000_000_000_000 {
        n.checked_mul(1_000)
    } else {
        Some(n)
    }
}

fn truncate_utf8(s: &str, max_bytes: usize) -> (String, bool) {
    let cleaned: String = s.chars().filter(|&c| c != '\0').collect();
    if cleaned.len() <= max_bytes {
        return (cleaned, false);
    }
    let mut end = max_bytes;
    while end > 0 && !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    (cleaned[..end].to_owned(), true)
}

fn make_snapshot_id(kind: &str, repo: &str, number: u64, updated_at: i64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{kind}:{repo}:{number}:{updated_at}"));
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(12).map(|b| format!("{b:02x}")).collect();
    format!("gh_{hex}")
}

fn json_byte_len(v: &Value) -> usize {
    serde_json::to_vec(v).map(|b| b.len()).unwrap_or(usize::MAX)
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_machine_prefs_persistence_mode_and_snapshots() {
        let dir = TempDir::new().unwrap();
        let store = MachinePreferencesStore::open(dir.path()).unwrap();
        store.set_api_key_availability(Some(true), Some(false));

        let billing = store.runtime_billing_snapshot_json();
        assert_eq!(billing["v"], 1);
        assert_eq!(billing["claude"]["mode"], "subscription");
        assert_eq!(billing["claude"]["revision"], 0);
        assert_eq!(billing["claude"]["apiKeyAvailable"], true);
        assert_eq!(billing["codex"]["mode"], "subscription");
        assert_eq!(billing["codex"]["revision"], 0);
        assert_eq!(billing["codex"]["apiKeyAvailable"], false);

        let uc = store.runtime_update_checks_snapshot_json();
        assert_eq!(
            uc,
            json!({ "v": 1, "enabled": false, "revision": 0, "localOff": false })
        );
        assert!(!store.direct_enabled());

        let now = 1_700_000_000_000i64;
        assert!(store
            .handle_runtime_billing_set(
                &json!({
                    "op": RUNTIME_BILLING_SET,
                    "runtime": "claude",
                    "mode": "api_key",
                    "ifRevision": 0,
                    "expiresAt": now + 30_000
                }),
                now
            )
            .is_ok());
        assert!(store
            .handle_runtime_billing_set(
                &json!({
                    "op": RUNTIME_BILLING_SET,
                    "runtime": "codex",
                    "mode": "auto",
                    "ifRevision": 0,
                    "expiresAt": now + 30_000
                }),
                now
            )
            .is_ok());
        assert!(store
            .handle_machine_direct_set(&json!({ "op": MACHINE_DIRECT_SET, "enabled": true }))
            .is_ok());

        #[cfg(unix)]
        {
            let mode = fs::metadata(store.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Reload from disk and verify exact state and wire projection.
        let reloaded = MachinePreferencesStore::open(dir.path()).unwrap();
        reloaded.set_api_key_availability(Some(true), Some(false));
        assert!(reloaded.direct_enabled());
        assert_eq!(reloaded.billing_mode("claude"), Some(RuntimeBillingMode::ApiKey));
        assert_eq!(reloaded.billing_mode("codex"), Some(RuntimeBillingMode::Auto));
        let snap = reloaded.runtime_billing_snapshot_json();
        assert_eq!(snap["claude"]["mode"], "api_key");
        assert_eq!(snap["claude"]["revision"], 1);
        // `auto` projects to `subscription` when apiKeyAvailable=false (valid readRuntimeBilling wire mode).
        assert_eq!(snap["codex"]["mode"], "subscription");
        assert_eq!(snap["codex"]["revision"], 1);
    }

    #[test]
    fn test_runtime_billing_set_validation_revision_and_expiry() {
        let dir = TempDir::new().unwrap();
        let store = MachinePreferencesStore::open(dir.path()).unwrap();
        let now = 1_700_000_000_000i64;

        // Expired request -> "expired"
        assert_eq!(
            store.handle_runtime_billing_set(
                &json!({
                    "op": RUNTIME_BILLING_SET,
                    "runtime": "claude",
                    "mode": "api_key",
                    "ifRevision": 0,
                    "expiresAt": now
                }),
                now
            ),
            Err("expired")
        );
        // TTL > 60s -> "invalid"
        assert_eq!(
            store.handle_runtime_billing_set(
                &json!({
                    "op": RUNTIME_BILLING_SET,
                    "runtime": "claude",
                    "mode": "api_key",
                    "ifRevision": 0,
                    "expiresAt": now + MAX_RUNTIME_BILLING_TTL_MS + 1
                }),
                now
            ),
            Err("invalid")
        );
        // Non-billing runtime (`agy`) or unknown mode -> "invalid"
        assert_eq!(
            store.handle_runtime_billing_set(
                &json!({
                    "op": RUNTIME_BILLING_SET,
                    "runtime": "agy",
                    "mode": "subscription",
                    "ifRevision": 0,
                    "expiresAt": now + 10_000
                }),
                now
            ),
            Err("invalid")
        );
        // Stale revision -> "stale_revision"
        assert_eq!(
            store.handle_runtime_billing_set(
                &json!({
                    "op": RUNTIME_BILLING_SET,
                    "runtime": "claude",
                    "mode": "api_key",
                    "ifRevision": 5,
                    "expiresAt": now + 10_000
                }),
                now
            ),
            Err("stale_revision")
        );
        // Extra unexpected key -> "invalid"
        assert_eq!(
            store.handle_runtime_billing_set(
                &json!({
                    "op": RUNTIME_BILLING_SET,
                    "runtime": "claude",
                    "mode": "api_key",
                    "ifRevision": 0,
                    "expiresAt": now + 10_000,
                    "extra": 1
                }),
                now
            ),
            Err("invalid")
        );
    }

    #[test]
    fn test_runtime_update_checks_and_direct_set() {
        let dir = TempDir::new().unwrap();
        let store = MachinePreferencesStore::open(dir.path()).unwrap();
        let now = 1_700_000_000_000i64;

        assert_eq!(
            store.handle_runtime_update_checks_set(
                &json!({
                    "op": RUNTIME_UPDATE_CHECKS_SET,
                    "enabled": false,
                    "ifRevision": 0,
                    "expiresAt": now - 1
                }),
                now
            ),
            Err("expired")
        );
        assert!(store
            .handle_runtime_update_checks_set(
                &json!({
                    "op": RUNTIME_UPDATE_CHECKS_SET,
                    "enabled": true,
                    "ifRevision": 0,
                    "expiresAt": now + 30_000
                }),
                now
            )
            .is_ok());
        // Repeating ifRevision=0 now fails with stale_revision.
        assert_eq!(
            store.handle_runtime_update_checks_set(
                &json!({
                    "op": RUNTIME_UPDATE_CHECKS_SET,
                    "enabled": true,
                    "ifRevision": 0,
                    "expiresAt": now + 30_000
                }),
                now
            ),
            Err("stale_revision")
        );
        assert_eq!(
            store.runtime_update_checks_snapshot_json(),
            json!({ "v": 1, "enabled": true, "revision": 1, "localOff": false })
        );
        assert_eq!(
            store.handle_machine_direct_set(&json!({
                "op": MACHINE_DIRECT_SET,
                "enabled": "yes"
            })),
            Err("invalid")
        );
    }

    #[test]
    fn test_pr_merge_validation_and_error_mapping() {
        let sha = "a".repeat(40);
        // Valid squash payload
        assert!(validate_pr_merge_body(&json!({
            "op": "pr.merge",
            "repo": "acme/bosun",
            "number": 42,
            "method": "squash",
            "expectedHeadSha": sha,
            "challenge": "chal-123"
        }))
        .is_ok());
        // Reject non-squash merge method
        assert_eq!(
            validate_pr_merge_body(&json!({
                "repo": "acme/bosun",
                "number": 42,
                "method": "rebase",
                "expectedHeadSha": sha,
                "challenge": "chal-123"
            })),
            Err("invalid")
        );
        // Reject missing challenge or short SHA
        assert_eq!(
            validate_pr_merge_body(&json!({
                "repo": "acme/bosun",
                "number": 42,
                "method": "squash",
                "expectedHeadSha": "abc123",
                "challenge": "chal-123"
            })),
            Err("invalid")
        );
        assert_eq!(
            validate_pr_merge_body(&json!({
                "repo": "acme/bosun",
                "number": 42,
                "method": "squash",
                "expectedHeadSha": sha,
                "challenge": ""
            })),
            Err("invalid")
        );

        // Verify all 7 PR_MERGE_REASONS mappings
        assert_eq!(map_gh_merge_error(None, None, "", false, true), "not_installed");
        assert_eq!(map_gh_merge_error(Some(401), Some(1), "bad credentials", false, false), "auth");
        assert_eq!(
            map_gh_merge_error(Some(403), Some(1), "Resource not accessible by integration", false, false),
            "unauthorized"
        );
        assert_eq!(
            map_gh_merge_error(Some(405), Some(1), "Required status check \"ci\" is expected", false, false),
            "checks_required"
        );
        assert_eq!(
            map_gh_merge_error(Some(405), Some(1), "Pull Request is not mergeable due to conflict", false, false),
            "conflict"
        );
        assert_eq!(
            map_gh_merge_error(Some(429), Some(1), "API rate limit exceeded", false, false),
            "rate_limited"
        );
        assert_eq!(
            map_gh_merge_error(Some(422), Some(1), "Draft pull request", false, false),
            "refused"
        );
    }

    #[test]
    fn test_is_pr_or_github_op() {
        for op in [
            "pr.read",
            "pr.detail",
            "pr.diff",
            "pr.checks",
            "pr.merge",
            "pr.mergeTarget",
            "pr.checkout",
            "github.preview",
            "github.previewPage",
        ] {
            assert!(is_pr_or_github_op(op), "expected {op} to match");
        }
        assert!(is_github_preview_op("github.preview"));
        assert!(is_github_preview_op("github.previewPage"));
        assert!(!is_github_preview_op("pr.read"));
        assert!(!is_pr_or_github_op("thread_send"));
        assert!(!is_pr_or_github_op("runtime_billing_set"));
    }

    #[test]
    fn test_parse_lsof_listening_ports() {
        let sample = "\
COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
node    12345 user   23u  IPv4 0x1234567890abcdef      0t0  TCP 127.0.0.1:3000 (LISTEN)
node    12345 user   24u  IPv4 0x1234567890abcd01      0t0  TCP 127.0.0.1:3000 (LISTEN)
python3 12346 user    5u  IPv6 0xabcdef1234567890      0t0  TCP [::1]:8080 (LISTEN)
vite    99999 user   25u  IPv4 0x1234567890abcd02      0t0  TCP *:5173 (LISTEN)
cargo   12345 user   26u  IPv4 0x1234567890abcd03      0t0  TCP *:4000 (LISTEN)
";
        let ports = parse_lsof_listening_ports(sample, &[12345, 12346]);
        assert_eq!(ports.len(), 3);
        assert_eq!(
            ports[0],
            json!({ "pid": 12345, "command": "node", "port": 3000, "host": "127.0.0.1", "hostFamily": "ipv4" })
        );
        assert_eq!(
            ports[1],
            json!({ "pid": 12345, "command": "cargo", "port": 4000, "host": "*", "hostFamily": "ipv4" })
        );
        assert_eq!(
            ports[2],
            json!({ "pid": 12346, "command": "python3", "port": 8080, "host": "::1", "hostFamily": "ipv6" })
        );
        assert!(parse_lsof_listening_ports(sample, &[]).is_empty());
    }

    #[tokio::test]
    async fn test_codex_reset_credit_details_validation_and_normalization() {
        let now = 1_700_000_000_000i64;
        let account = "use_abcdefghijklmnopqrstuvwxyz";

        // Missing binary -> unavailable
        assert_eq!(
            handle_codex_reset_credit_details(
                &json!({
                    "op": CODEX_RESET_CREDIT_DETAILS,
                    "account": account,
                    "expiresAt": now + 10_000
                }),
                None,
                now
            )
            .await,
            Err("unavailable")
        );
        // Expired -> expired
        assert_eq!(
            handle_codex_reset_credit_details(
                &json!({
                    "op": CODEX_RESET_CREDIT_DETAILS,
                    "account": account,
                    "expiresAt": now - 5
                }),
                None,
                now
            )
            .await,
            Err("expired")
        );

        // Normalization sorting, dedup, expired filtering, and completeness
        let limits = json!({
            "rateLimitResetCredits": {
                "availableCount": 2,
                "credits": [
                    { "id": "c2", "status": "available", "resetType": "codexRateLimits", "title": "Bonus B", "expiresAt": 1_700_020_000 },
                    { "id": "c1", "status": "available", "resetType": "codexRateLimits", "title": "Bonus A", "expiresAt": 1_700_010_000 },
                    { "id": "c1", "status": "available", "resetType": "codexRateLimits", "title": "Dup", "expiresAt": 1_700_010_000 },
                    { "id": "c_old", "status": "available", "resetType": "codexRateLimits", "title": "Expired", "expiresAt": 1_699_999_000 },
                    { "id": "c_used", "status": "used", "resetType": "codexRateLimits", "title": "Used", "expiresAt": 1_700_030_000 }
                ]
            }
        });
        let projected = normalize_codex_reset_credits(account, &limits, now).unwrap();
        assert_eq!(projected["account"], account);
        assert_eq!(projected["availableCount"], 2);
        assert_eq!(projected["complete"], true);
        assert_eq!(projected["earliestExpiryAt"], 1_700_010_000_000i64);
        assert_eq!(
            projected["credits"],
            json!([
                { "title": "Bonus A", "expiresAt": 1_700_010_000_000i64 },
                { "title": "Bonus B", "expiresAt": 1_700_020_000_000i64 }
            ])
        );
    }

    #[tokio::test]
    async fn pr_checkout_keeps_every_commit_and_branch_of_the_user() {
        let dir = TempDir::new().unwrap();
        let (origin, work) = (dir.path().join("origin"), dir.path().join("work"));
        fs::create_dir(&origin).unwrap();
        let git = |cwd: &Path, args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(args)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        git(&origin, &["init", "-q", "-b", "main"]);
        git(&origin, &["commit", "-q", "--allow-empty", "-m", "base"]);
        git(dir.path(), &["clone", "-q", "origin", "work"]);
        git(&origin, &["commit", "-q", "--allow-empty", "-m", "change"]);
        let sha = git(&origin, &["rev-parse", "HEAD"]);
        git(&origin, &["update-ref", "refs/pull/7/head", "HEAD"]);
        let rewrite = format!("url.{}.insteadOf", origin.display());
        git(&work, &["config", &rewrite, "https://github.com/acme/app"]);
        git(&work, &["config", "remote.origin.url", "https://github.com/acme/app"]);

        let body = |repo: &str, sha: &str| {
            json!({ "op": "pr.checkout", "thread": "thr_a", "repo": repo, "number": 7, "expectedHeadSha": sha, "origin": "user" })
        };
        let wanted = body("acme/app", &sha);
        assert_eq!(handle_pr_checkout(&body("acme/other", &sha), &work).await, Err("not_found"));
        assert_eq!(handle_pr_checkout(&body("acme/app", &"a".repeat(40)), &work).await, Err("stale"));

        // The user's own branch with a commit of its own, under the name this used to reset.
        git(&work, &["checkout", "-q", "-b", "pr-7"]);
        git(&work, &["commit", "-q", "--allow-empty", "-m", "mine"]);
        let mine = git(&work, &["rev-parse", "HEAD"]);
        git(&work, &["checkout", "-q", "--detach"]);
        git(&work, &["commit", "-q", "--allow-empty", "-m", "unnamed"]);
        assert_eq!(handle_pr_checkout(&wanted, &work).await, Err("conflict"));
        git(&work, &["checkout", "-q", "pr-7"]);

        let result = handle_pr_checkout(&wanted, &work).await.unwrap();
        assert_eq!(result["prCheckout"]["headSha"], sha.as_str());
        assert_eq!(git(&work, &["rev-parse", "HEAD"]), sha);
        assert_eq!(git(&work, &["branch", "--show-current"]), format!("bosun/pr-checkout/thr_a/7/{sha}"));
        assert_eq!(git(&work, &["rev-parse", "pr-7"]), mine);
        assert!(handle_pr_checkout(&wanted, &work).await.is_ok(), "a repeat is a no-op");
        git(&work, &["checkout", "-q", "pr-7"]);
        assert_eq!(handle_pr_checkout(&wanted, &work).await, Err("conflict"));
        for (key, value, refusal) in [
            ("remote.origin.promisor", "true", "partial_clone"),
            ("core.sparseCheckout", "true", "sparse_checkout"),
            ("filter.lfs.smudge", "touch run", "git_filter"),
            ("diff.x.textconv", "touch run", "unsupported_config"),
        ] {
            git(&work, &["config", key, value]);
            assert_eq!(handle_pr_checkout(&wanted, &work).await, Err(refusal));
            git(&work, &["config", "--unset", key]);
        }
        fs::write(work.join("new"), "x").unwrap();
        assert_eq!(handle_pr_checkout(&wanted, &work).await, Err("conflict"));
    }

    #[tokio::test]
    async fn test_github_preview_and_pr_checkout_validation() {
        let cwd = Path::new("/tmp");
        // Issue cannot request PR-only section ("checks")
        assert_eq!(
            handle_github_preview(
                &json!({
                    "op": "github.previewPage",
                    "kind": "issue",
                    "repo": "acme/bosun",
                    "number": 7,
                    "snapshot": "gh_abc123",
                    "section": "checks",
                    "cursor": null
                }),
                cwd
            )
            .await,
            Err("invalid")
        );
        // Invalid checkRowVersion on non-checks section
        assert_eq!(
            handle_github_preview(
                &json!({
                    "op": "github.previewPage",
                    "kind": "pr",
                    "repo": "acme/bosun",
                    "number": 7,
                    "snapshot": "gh_abc123",
                    "section": "files",
                    "cursor": null,
                    "checkRowVersion": 2
                }),
                cwd
            )
            .await,
            Err("invalid")
        );
        // PR checkout rejects non-user origin and invalid SHA
        assert_eq!(
            handle_pr_checkout(
                &json!({
                    "op": "pr.checkout",
                    "repo": "acme/bosun",
                    "number": 7,
                    "expectedHeadSha": "a".repeat(40),
                    "origin": "agent"
                }),
                cwd
            )
            .await,
            Err("invalid")
        );
        assert_eq!(
            handle_pr_checkout(
                &json!({
                    "op": "pr.checkout",
                    "repo": "acme/bosun.git",
                    "number": 7,
                    "expectedHeadSha": "a".repeat(40),
                    "origin": "user"
                }),
                cwd
            )
            .await,
            Err("invalid")
        );
    }
}
