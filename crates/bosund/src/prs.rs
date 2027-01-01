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
use crate::ssh_alias::{remote_identity, SshRemote};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::time::timeout;

use crate::protocol::RuntimeId;
use crate::runtimes::gateway::{self, Gateway, SavedKey};
use crate::secrets::SecretBytes;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

// ---------------------------------------------------------------------------
// Wire Constants
// ---------------------------------------------------------------------------

pub const MACHINE_PREFS_FILE: &str = "machine-prefs.json";
const CLAUDE_KEY_FILE: &str = "claude-sign-in.json";
const CODEX_KEY_FILE: &str = "codex-sign-in.json";
pub const RUNTIME_BILLING_SET: &str = "runtime_billing_set";
pub const RUNTIME_UPDATE_CHECKS_SET: &str = "runtime_update_checks_set";
pub const MACHINE_DIRECT_SET: &str = "machine_direct_set";
pub const CODEX_RESET_CREDIT_DETAILS: &str = "codex_reset_credit_details";

pub const MAX_RUNTIME_BILLING_TTL_MS: i64 = 60_000;
pub const MAX_RUNTIME_UPDATE_CHECKS_TTL_MS: i64 = 60_000;
pub const CODEX_RESET_CREDIT_DETAILS_TTL_MS: i64 = 60_000;
pub const MAX_POLICY_REVISION: i64 = 9_007_199_254_740_991;

pub const PR_DIFF_BYTES: usize = 96 * 1024;
pub const MAX_CODEX_RESET_CREDIT_ROWS: usize = 16;
pub const MAX_CODEX_RESET_CREDIT_COUNT: u64 = 1_000_000;
pub const MAX_PORT_LISTENERS: usize = 32;

const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(15);
const CODEX_RPC_TIMEOUT: Duration = Duration::from_secs(10);
const LSOF_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const GITHUB_HOST: &str = "github.com";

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
    /// A person asked for the mode that already applied, which does not change the revision.
    #[serde(default)]
    pub confirmed: bool,
}

impl Default for RuntimeBillingEntry {
    fn default() -> Self {
        Self {
            mode: RuntimeBillingMode::Subscription,
            revision: 0,
            confirmed: false,
        }
    }
}

impl RuntimeBillingEntry {
    fn is_chosen(&self) -> bool {
        (self.revision > 0 || self.confirmed) && self.mode != RuntimeBillingMode::Auto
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
    /// What the runtimes are signed in with from the settings, where they have no place of their own for it.
    keys: HashMap<RuntimeId, Option<Arc<SavedKey>>>,
    claude_api_key_override: Option<bool>,
    codex_api_key_override: Option<bool>,
}

impl MachinePreferencesInner {
    fn key(&self, runtime: RuntimeId) -> Option<&Arc<SavedKey>> {
        self.keys.get(&runtime)?.as_ref()
    }
}

fn key_file(runtime: RuntimeId) -> &'static str {
    if runtime == RuntimeId::Codex { CODEX_KEY_FILE } else { CLAUDE_KEY_FILE }
}

fn read_key(home: &Path, runtime: RuntimeId) -> io::Result<Option<Arc<SavedKey>>> {
    #[derive(Deserialize)]
    struct Saved {
        key: String,
        gateway: Option<Gateway>,
        file: Option<String>,
    }
    let bytes = match fs::read(home.join(key_file(runtime))) {
        Ok(bytes) => SecretBytes::new(bytes),
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    // The error would quote the file.
    let damaged = || io::Error::new(ErrorKind::InvalidData, format!("{} is damaged", key_file(runtime)));
    let saved: Saved = serde_json::from_slice(bytes.as_bytes()).map_err(|_| damaged())?;
    if saved.gateway.as_ref().is_some_and(|gateway| gateway.models.is_empty()) {
        return Err(damaged());
    }
    let key = SecretBytes::new(saved.key.into_bytes());
    Ok(Some(Arc::new(SavedKey { key, gateway: saved.gateway, file: saved.file.map(|name| home.join(name)) })))
}

/// Deletes what the runtimes were signed in with from the settings.
pub(crate) fn remove_saved_keys(home: &Path) -> io::Result<()> {
    for runtime in [RuntimeId::Claude, RuntimeId::Codex] {
        match fs::remove_file(home.join(key_file(runtime))) {
            Err(err) if err.kind() != ErrorKind::NotFound => return Err(err),
            _ => {}
        }
    }
    gateway::remove_key_files(home, None)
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
        // A key that can't be read is an error: without it the subscription would pay.
        let mut keys = HashMap::new();
        for runtime in [RuntimeId::Claude, RuntimeId::Codex] {
            keys.insert(runtime, read_key(bosun_home, runtime)?);
        }
        Ok(Self {
            path,
            inner: Mutex::new(MachinePreferencesInner {
                prefs,
                keys,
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

    pub fn set_api_key_available(&self, runtime: crate::protocol::RuntimeId, available: bool) {
        if let Ok(mut guard) = self.inner.lock() {
            use crate::protocol::RuntimeId;
            match runtime {
                RuntimeId::Claude => guard.claude_api_key_override = Some(available),
                RuntimeId::Codex => guard.codex_api_key_override = Some(available),
                RuntimeId::Agy | RuntimeId::Grok | RuntimeId::Dsh | RuntimeId::Devin => {}
            }
        }
    }

    /// What a person chose to pay `runtime` with. `None` while nobody did.
    pub fn chosen_billing(&self, runtime: &str) -> Option<RuntimeBillingMode> {
        let guard = self.inner.lock().ok()?;
        let entry = match runtime {
            "claude" => &guard.prefs.runtime_billing.claude,
            "codex" => &guard.prefs.runtime_billing.codex,
            _ => return None,
        };
        entry.is_chosen().then_some(entry.mode)
    }

    pub fn billing_mode(&self, runtime: &str) -> Option<RuntimeBillingMode> {
        let guard = self.inner.lock().ok()?;
        match runtime {
            "claude" => Some(guard.prefs.runtime_billing.claude.mode),
            "codex" => Some(guard.prefs.runtime_billing.codex.mode),
            _ => None,
        }
    }

    /// Keeps what `runtime` is signed in with from the settings in a private file, or deletes it.
    pub(crate) fn save_key(&self, runtime: RuntimeId, saved: Option<(SecretBytes, Option<Gateway>)>) -> io::Result<()> {
        let path = self.path.with_file_name(key_file(runtime));
        let home = path.parent().unwrap_or(Path::new(".")).to_owned();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let saved = match saved {
            Some((key, gateway)) => {
                let file = (runtime == RuntimeId::Codex && gateway.is_some())
                    .then(|| home.join(format!("{}{}", gateway::KEY_FILE_PREFIX, crate::service::uuid_v4())));
                if let Some(file) = &file {
                    write_private(file, key.as_bytes())?;
                }
                let saved = SavedKey { key, gateway, file };
                let json = SecretBytes::new(serde_json::to_vec(&json!({
                    "key": String::from_utf8_lossy(saved.key.as_bytes()),
                    "gateway": saved.gateway,
                    "file": saved.file.as_deref().and_then(Path::file_name).and_then(|name| name.to_str()),
                }))?);
                write_private(&path, json.as_bytes())?;
                Some(Arc::new(saved))
            }
            None => match fs::remove_file(&path) {
                Err(err) if err.kind() != ErrorKind::NotFound => return Err(err),
                _ => None,
            },
        };
        if runtime == RuntimeId::Codex {
            gateway::remove_key_files(&home, saved.as_ref().and_then(|saved| saved.file.as_deref()))?;
        }
        guard.keys.insert(runtime, saved);
        Ok(())
    }

    fn saved_key(&self, runtime: RuntimeId) -> Option<Arc<SavedKey>> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.key(runtime).cloned()
    }

    /// What `runtime` is signed in with from the settings. None while a person chose the subscription.
    pub(crate) fn key_in_use(&self, runtime: RuntimeId) -> Option<Arc<SavedKey>> {
        let subscription = self.chosen_billing(runtime.as_str()) == Some(RuntimeBillingMode::Subscription);
        self.saved_key(runtime).filter(|_| !subscription)
    }

    pub(crate) fn gateway_in_use(&self, runtime: RuntimeId) -> Option<Gateway> {
        self.key_in_use(runtime)?.gateway.clone()
    }

    /// What `claude` processes get to pay with a key: the saved one, or that of this daemon's environment if a
    /// person chose to pay with a key. None while the subscription pays.
    pub(crate) fn claude_key_env(&self) -> Option<HashMap<String, String>> {
        if let Some(saved) = self.key_in_use(RuntimeId::Claude) {
            return Some(saved.claude_env());
        }
        let chosen = self.chosen_billing("claude") == Some(RuntimeBillingMode::ApiKey);
        let key = crate::runtimes::claude::environment_key().filter(|_| chosen)?;
        Some(HashMap::from([("ANTHROPIC_API_KEY".to_owned(), key)]))
    }

    /// Whether a person can choose to pay `runtime` with a key that Bosun knows.
    pub(crate) fn has_key(&self, runtime: RuntimeId) -> bool {
        self.saved_key(runtime).is_some()
            || (runtime == RuntimeId::Claude && crate::runtimes::claude::environment_key().is_some())
    }

    /// Takes back what a person chose to pay `runtime` with, because they signed it in another way since.
    pub(crate) fn let_sign_in_decide(&self, runtime: crate::protocol::RuntimeId) -> io::Result<()> {
        use crate::protocol::RuntimeId;
        if self.chosen_billing(runtime.as_str()).is_none() {
            return Ok(());
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut prefs = guard.prefs.clone();
        let entry = match runtime {
            RuntimeId::Claude => &mut prefs.runtime_billing.claude,
            RuntimeId::Codex => &mut prefs.runtime_billing.codex,
            RuntimeId::Agy | RuntimeId::Grok | RuntimeId::Dsh | RuntimeId::Devin => return Ok(()),
        };
        *entry = RuntimeBillingEntry { mode: RuntimeBillingMode::Auto, revision: entry.revision + 1, confirmed: false };
        persist_private_json(&self.path, &prefs)?;
        guard.prefs = prefs;
        Ok(())
    }

    /// Produces exact JSON accepted by `@bosun/protocol` `readRuntimeBilling`.
    pub fn runtime_billing_snapshot_json(&self) -> Value {
        let guard = match self.inner.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let claude_key = guard
            .claude_api_key_override
            .unwrap_or_else(|| guard.key(RuntimeId::Claude).is_some() || non_empty_env("ANTHROPIC_API_KEY"));
        let codex_key = guard
            .codex_api_key_override
            .unwrap_or(false); // Codex takes no key from its environment.
        let claude = &guard.prefs.runtime_billing.claude;
        let codex = &guard.prefs.runtime_billing.codex;
        json!({
            "v": 1,
            "claude": {
                // Only a saved key is a sign-in. One in the environment is not used unless a person chose it.
                "mode": if claude.is_chosen() { claude.mode } else { RuntimeBillingMode::Auto }
                    .wire_snapshot_str(guard.key(RuntimeId::Claude).is_some()),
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
        self.set_runtime_billing(body, now_ms, |_| false)
    }

    /// `busy` says whether a turn of this runtime is running.
    pub(crate) fn set_runtime_billing(
        &self,
        body: &Value,
        now_ms: i64,
        busy: impl Fn(&str) -> bool,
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
        let same = current.mode == mode;
        let next_revision = if same {
            current.revision
        } else {
            let available = match runtime {
                "claude" => guard
                    .claude_api_key_override
                    .unwrap_or_else(|| guard.key(RuntimeId::Claude).is_some() || non_empty_env("ANTHROPIC_API_KEY")),
                _ => guard.codex_api_key_override.unwrap_or(false),
            };
            if mode == RuntimeBillingMode::ApiKey && !available {
                return Err("unavailable");
            }
            if busy(runtime) {
                return Err("busy");
            }
            current.revision.checked_add(1).filter(|&r| r <= MAX_POLICY_REVISION as u64).ok_or("unavailable")?
        };

        let prev = guard.prefs.clone();
        let entry = match runtime {
            "claude" => &mut guard.prefs.runtime_billing.claude,
            _ => &mut guard.prefs.runtime_billing.codex,
        };
        *entry = RuntimeBillingEntry { mode, revision: next_revision, confirmed: true };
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
    write_private(path, &bytes)
}

/// Replaces a file that only the owner can read, all at once.
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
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
    file.write_all(bytes)?;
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
pub(crate) struct CmdOutput {
    pub(crate) status_code: Option<i32>,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    pub(crate) timed_out: bool,
    pub(crate) not_installed: bool,
}

pub(crate) async fn run_cmd(program: &str, args: &[&str], cwd: &Path, limit: Duration) -> CmdOutput {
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

async fn detect_git_repo_and_branch(cwd: &Path) -> Result<(String, String), &'static str> {
    let remote = run_cmd("git", &["remote", "get-url", "origin"], cwd, SUBPROCESS_TIMEOUT).await;
    if remote.status_code != Some(0) {
        return Err("not_found");
    }
    let url = remote.stdout.trim().to_owned();
    let repo = tokio::task::spawn_blocking(move || parse_github_remote(&url)).await.ok().flatten().ok_or("not_found")?;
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

/// The repository of a GitHub address. It may wait for `ssh` to resolve an alias.
pub(crate) fn parse_github_remote(remote: &str) -> Option<String> {
    let alias = SshRemote::parse(remote).filter(|ssh| !ssh.host.eq_ignore_ascii_case(GITHUB_HOST));
    if let Some(repo) = alias.and_then(|_| remote_identity(remote)) {
        return repo.strip_prefix("github.com/").map(str::to_ascii_lowercase).filter(|repo| is_valid_repo(repo));
    }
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

pub(crate) fn ensure_allowed_keys(obj: &Map<String, Value>, allowed: &[&str]) -> Result<(), &'static str> {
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

pub(crate) fn is_valid_repo(repo: &str) -> bool {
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

pub(crate) fn is_valid_sha(sha: &str) -> bool {
    sha.len() == 40
        && sha
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn is_valid_pr_number(n: u64) -> bool {
    (1..=2_147_483_647).contains(&n)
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

pub(crate) fn parse_pr_diff_target(body: &Value) -> Result<(String, u64, String), &'static str> {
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

pub(crate) fn parse_iso_ms(raw: &str) -> Option<i64> {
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
    fn a_saved_key_pays_until_the_subscription_is_back() {
        let dir = TempDir::new().unwrap();
        let store = MachinePreferencesStore::open(dir.path()).unwrap();
        let state = |store: &MachinePreferencesStore| {
            let key = store.claude_key_env().and_then(|env| env.get("ANTHROPIC_API_KEY").cloned());
            (key, store.runtime_billing_snapshot_json()["claude"]["mode"].clone())
        };
        let (none, key) = ((None, json!("subscription")), (Some("sk-ant-test".to_owned()), json!("api_key")));
        let save = |key: &str, gateway| store.save_key(RuntimeId::Claude, Some((SecretBytes::new(key.into()), gateway)));
        assert_eq!(state(&store), none);

        save("sk-ant-test", None).unwrap();
        let file = dir.path().join(CLAUDE_KEY_FILE);
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        for store in [&store, &MachinePreferencesStore::open(dir.path()).unwrap()] {
            assert_eq!(state(store), key);
        }

        // A person who chose the subscription does not pay with the key, until they sign in with it again.
        store.handle_runtime_billing_set(&json!({ "op": RUNTIME_BILLING_SET, "runtime": "claude",
            "mode": "subscription", "ifRevision": 0, "expiresAt": 2_000 }), 1_000).unwrap();
        assert_eq!(state(&store), none);
        store.let_sign_in_decide(RuntimeId::Claude).unwrap();
        assert_eq!(state(&store), key);

        for _ in 0..2 {
            store.save_key(RuntimeId::Claude, None).unwrap();
            assert!(!file.exists());
            assert_eq!(state(&store), none);
        }

        fs::write(&file, b"{\"key\":\"sk-ant-test").unwrap();
        let error = MachinePreferencesStore::open(dir.path()).err().unwrap().to_string();
        assert!(!error.contains("sk-ant"), "{error}");
    }

    #[test]
    fn the_key_of_a_gateway_never_gets_to_another_address() {
        let dir = TempDir::new().unwrap();
        let store = MachinePreferencesStore::open(dir.path()).unwrap();
        let save = |key: &str, url: &str| {
            let gateway = Gateway::parse(RuntimeId::Codex, url, &json!(["m \"1".replace(' ', "")])).unwrap();
            store.save_key(RuntimeId::Codex, Some((SecretBytes::new(key.into()), Some(gateway)))).unwrap();
            store.key_in_use(RuntimeId::Codex).unwrap()
        };
        let first = save("sk-one", "https://one.example.com");
        let second = save("sk-two", "https://two.example.com");
        // A process of the first address still has its arguments.
        assert!(!first.file.as_ref().unwrap().exists());
        let file = second.file.clone().unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"sk-two");
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);

        let reopened = MachinePreferencesStore::open(dir.path()).unwrap().key_in_use(RuntimeId::Codex).unwrap();
        let args = reopened.codex_args();
        assert_eq!(args, second.codex_args());
        assert!(!args.concat().contains("sk-two"));
        assert!(args.contains(&"model=\"m\\\"1\"".to_owned()), "{args:?}");
        assert!(args.last().unwrap().contains("base_url=\"https://two.example.com\""));

        remove_saved_keys(dir.path()).unwrap();
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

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
}
