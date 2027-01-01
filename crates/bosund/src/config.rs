//! Configuration and `~/.bosun/` path layout compatible with Bosun daemon conventions.
//!
//! Includes V1 `trusted_auto_accept: bool` toggle for same-account trusted machines and
//! 5-minute default idle subprocess release (`idle_release_secs = 300`).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use thiserror::Error;

use crate::crypto::{create_device, export_device, import_device, DeviceIdentity, DeviceRole, StoredDevice};
use crate::protocol::{PermissionMode, RuntimeId};

pub const DEFAULT_IDLE_RELEASE_SECS: u64 = 300; // 5 minutes

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("invalid JSON in {path}: {source}")]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("invalid identity key: {0}")]
    Identity(#[from] crate::crypto::CryptoError),
    #[error("invalid config: {0}")]
    Invalid(String),
}

/// All filesystem paths owned by a `bosund` instance under `~/.bosun/` (or `$BOSUN_HOME`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BosunPaths {
    pub home: PathBuf,
    pub config: PathBuf,
    pub identity: PathBuf,
    pub legacy_machine_key: PathBuf,
    pub eventlog_db: PathBuf,
    pub queue_db: PathBuf,
    pub usage_db: PathBuf,
    pub tasks_db: PathBuf,
    pub automation_db: PathBuf,
    pub commands_db: PathBuf,
    pub logs_dir: PathBuf,
    pub daemon_log: PathBuf,
    pub pid_file: PathBuf,
    pub local_socket: PathBuf,
}

impl BosunPaths {
    /// The token of a development relay, when `BOSUN_SHARED_TOKEN_RELAY=1` allows one. The file keeps it out of
    /// service units.
    pub(crate) fn development_relay_token(&self) -> Result<Option<String>, &'static str> {
        if std::env::var("BOSUN_SHARED_TOKEN_RELAY").as_deref() != Ok("1") {
            return Ok(None);
        }
        let given = std::env::var("BOSUN_RELAY_TOKEN").ok().filter(|token| !token.is_empty());
        let saved = || fs::read_to_string(self.home.join("relay-token")).ok().map(|token| token.trim().to_owned());
        match given.or_else(saved).filter(|token| !token.is_empty()) {
            Some(token) => Ok(Some(token)),
            None => Err("relay token missing: set BOSUN_RELAY_TOKEN or write BOSUN_HOME/relay-token"),
        }
    }

    pub fn from_env() -> Self {
        let home = bosun_home();
        Self::new(home)
    }

    pub fn new(home: impl Into<PathBuf>) -> Self {
        let home = home.into();
        let logs_dir = home.join("logs");
        Self {
            config: home.join("config.json"),
            identity: home.join("identity"),
            legacy_machine_key: home.join("machine-key.json"),
            eventlog_db: home.join("eventlog.sqlite"),
            queue_db: home.join("queue.sqlite"),
            usage_db: home.join("usage.sqlite"),
            tasks_db: home.join("tasks.sqlite"),
            automation_db: home.join("automation.sqlite"),
            commands_db: home.join("commands.sqlite"),
            daemon_log: logs_dir.join("bosund.log"),
            pid_file: home.join("bosund.pid"),
            local_socket: home.join("bosund.sock"),
            logs_dir,
            home,
        }
    }

    /// Creates `~/.bosun/` and `~/.bosun/logs/` with owner-only `0700` permissions on Unix.
    pub fn ensure_dirs(&self) -> Result<(), ConfigError> {
        create_private_dir(&self.home)?;
        create_private_dir(&self.logs_dir)?;
        Ok(())
    }
}

pub fn user_home() -> PathBuf {
    if let Ok(home) = env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home);
        }
    }
    PathBuf::from("/tmp")
}

pub fn bosun_home() -> PathBuf {
    if let Ok(override_dir) = env::var("BOSUN_HOME") {
        if !override_dir.is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    let dir_name = if env::var("BOSUN_STAGING_LOCAL").as_deref() == Ok("1") {
        ".bosun-staging"
    } else {
        ".bosun"
    };
    user_home().join(dir_name)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceConfig {
    pub id: String,
    pub placeholder: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskPolicyPeer {
    pub source: String,
    pub decision: String,
}

/// Persistent per-agent usage access consent stored in `~/.bosun/config.json`.
/// Usage is read for every runtime the person did not refuse, also for one installed later. For a refused one
/// the daemon must not scan system-wide session history or probe quota usage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageConsentConfig {
    pub decided: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_runtimes: Vec<String>,
    /// None in a config saved before refusals were kept: then only an empty `allowed_runtimes` is a refusal, of all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused_runtimes: Option<Vec<String>>,
    #[serde(default)]
    pub revision: u64,
}

impl UsageConsentConfig {
    fn refuses(&self, rt: RuntimeId) -> bool {
        self.decided
            && match &self.refused_runtimes {
                Some(refused) => refused.iter().any(|r| r == rt.as_str()),
                None => self.allowed_runtimes.is_empty(),
            }
    }

    /// The person's new choice. A runtime left out is refused, unless it is not `installed` here: then it
    /// was not theirs to choose, and only an earlier refusal still holds. Nothing chosen refuses all.
    pub fn choose(&self, allowed: Vec<String>, installed: impl Fn(RuntimeId) -> bool) -> Self {
        let refused = RuntimeId::ALL.into_iter().filter(|&rt| {
            !allowed.iter().any(|r| r == rt.as_str()) && (allowed.is_empty() || installed(rt) || self.refuses(rt))
        });
        Self {
            decided: true,
            refused_runtimes: Some(refused.map(|rt| rt.as_str().to_owned()).collect()),
            allowed_runtimes: allowed,
            revision: self.revision + 1,
        }
    }
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

/// Persistent machine/account daemon configuration stored at `~/.bosun/config.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BosunConfig {
    pub version: u32,
    pub machine_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub device: DeviceConfig,
    pub relay: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live_relay: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_approval_cap: Option<PermissionMode>,
    /// V1 same-account trusted-machine toggle: when `true`, subtask spawns from verified
    /// active machines on the same account auto-accept without stacking approval cards.
    #[serde(default)]
    pub trusted_auto_accept: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_active_children: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_child_spawn: Option<bool>,
    #[serde(default = "default_idle_release_secs")]
    pub idle_release_secs: u64,
    /// The operator's switch (protocol §5.16.1): anything but `true` turns the checks off here.
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub runtime_update_checks: Option<Value>,
    /// 0 in files of versions that wrote `runtimeUpdateChecks: false` by themselves.
    #[serde(default)]
    pub defaults_revision: u32,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub label_revision: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub runtime_preferences_revision: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disabled_runtimes: Vec<String>,
    /// The operator's `true`, `false` or list of profile ids. Read at startup only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_profiles: Option<serde_json::Value>,
    /// Anything but `true` keeps Antigravity's questions from becoming cards. Read at startup only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agy_questions: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_consent: Option<UsageConsentConfig>,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub task_policy_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_policy_default_decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_policy_projects: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub task_policy_peers: Vec<TaskPolicyPeer>,
    /// The person's devices may see and open the servers that threads start here (protocol §5.8).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub development_ports: bool,
}

const DEFAULTS_REVISION: u32 = 1;

/// Keeps an explicit `null` apart from a missing key.
fn present<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(value).map(Some)
}

const fn default_idle_release_secs() -> u64 {
    DEFAULT_IDLE_RELEASE_SECS
}

impl BosunConfig {
    pub fn default_for_device(device_id: impl Into<String>, placeholder: bool) -> Self {
        Self {
            version: 1,
            machine_name: detect_hostname(),
            account_id: None,
            device: DeviceConfig {
                id: device_id.into(),
                placeholder,
            },
            relay: None,
            live_relay: None,
            task_approval_cap: Some(PermissionMode::AutoEdit),
            trusted_auto_accept: false,
            max_active_children: Some(8),
            queue_limit: Some(128),
            allow_child_spawn: Some(true),
            idle_release_secs: DEFAULT_IDLE_RELEASE_SECS,
            runtime_update_checks: None,
            defaults_revision: DEFAULTS_REVISION,
            label_revision: 0,
            runtime_preferences_revision: 0,
            disabled_runtimes: Vec::new(),
            native_profiles: None,
            agy_questions: None,
            usage_consent: None,
            task_policy_revision: 0,
            task_policy_default_decision: None,
            task_policy_projects: None,
            task_policy_peers: Vec::new(),
            development_ports: false,
        }
    }

    pub fn update_checks_off(&self) -> bool {
        self.runtime_update_checks.as_ref().is_some_and(|value| *value != Value::Bool(true))
    }

    pub fn usage_consent_state(&self) -> UsageConsentConfig {
        self.usage_consent
            .clone()
            .unwrap_or(UsageConsentConfig {
                decided: false,
                allowed_runtimes: Vec::new(),
                refused_runtimes: None,
                revision: 0,
            })
    }

    /// The runtimes whose usage the person did not refuse, whether they are turned on or not.
    pub fn usage_not_refused(&self) -> Vec<RuntimeId> {
        let consent = self.usage_consent_state();
        RuntimeId::ALL.into_iter().filter(|&rt| !consent.refuses(rt)).collect()
    }

    /// Whether the operator allows the native execution profile of `runtime`, if it needs one. A setting that
    /// cannot be read turns them off.
    pub fn native_profile_allowed(&self, runtime: RuntimeId) -> bool {
        let Some(profile) = crate::thread_ops::profile_for_runtime(runtime) else { return true };
        match &self.native_profiles {
            None => true,
            Some(serde_json::Value::Array(ids)) => {
                ids.iter().all(serde_json::Value::is_string)
                    && ids.iter().any(|id| id == profile)
            }
            Some(setting) => setting == true,
        }
    }

    pub fn agy_questions_allowed(&self) -> bool {
        self.agy_questions.as_ref().is_none_or(|setting| *setting == true)
    }

    /// The runtimes that start nothing on this machine: turned off by a person, or without the
    /// execution profile they need.
    pub fn runtimes_off(&self) -> Vec<String> {
        let mut off = self.disabled_runtimes.clone();
        for runtime in RuntimeId::ALL {
            if !self.native_profile_allowed(runtime) && !off.iter().any(|name| name == runtime.as_str()) {
                off.push(runtime.as_str().to_owned());
            }
        }
        off
    }

    pub fn is_usage_allowed(&self, rt: RuntimeId) -> bool {
        !self.usage_consent.as_ref().is_some_and(|consent| consent.refuses(rt))
            && !self.disabled_runtimes.iter().any(|r| r == rt.as_str())
    }

    pub fn has_any_usage_allowed(&self) -> bool {
        RuntimeId::ALL.into_iter().any(|rt| self.is_usage_allowed(rt))
    }

    pub fn usage_allowed_runtimes(&self) -> Vec<RuntimeId> {
        RuntimeId::ALL
            .into_iter()
            .filter(|&rt| self.is_usage_allowed(rt))
            .collect()
    }

    pub fn usage_excluded_runtimes(&self) -> Vec<RuntimeId> {
        RuntimeId::ALL
            .into_iter()
            .filter(|&rt| !self.is_usage_allowed(rt))
            .collect()
    }

    /// Whether tasks of the account's other machines run without a question. They do until someone chose otherwise.
    pub fn accepts_account_tasks(&self) -> bool {
        self.trusted_auto_accept || self.task_policy_default_decision.is_none()
    }

    pub fn effective_task_policy_decision(&self) -> &'static str {
        if self.accepts_account_tasks() {
            "accept"
        } else if self.task_policy_default_decision.as_deref() == Some("reject") {
            "reject"
        } else {
            "ask"
        }
    }

    /// What happens to a task that a thread of this machine starts in its own project: it runs, unless a
    /// rule was chosen.
    pub fn own_task_decision(&self) -> &str {
        self.task_policy_default_decision.as_deref().unwrap_or("accept")
    }

    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.version != 1 {
            return Err(ConfigError::Invalid(format!(
                "unsupported config version {} (expected 1)",
                self.version
            )));
        }
        if self.machine_name.trim().is_empty() {
            return Err(ConfigError::Invalid("machineName cannot be empty".into()));
        }
        if self.idle_release_secs == 0 {
            return Err(ConfigError::Invalid(
                "idleReleaseSecs must be positive".into(),
            ));
        }
        Ok(())
    }
}

pub fn load_or_create_config(
    paths: &BosunPaths,
    identity: &DeviceIdentity,
) -> Result<BosunConfig, ConfigError> {
    paths.ensure_dirs()?;
    if paths.config.exists() {
        let cfg = read_config(paths)?.ok_or_else(|| {
            ConfigError::Invalid(format!("missing config at {}", paths.config.display()))
        })?;
        // Saved now, so that a switch the operator sets from here on counts.
        if cfg.defaults_revision != DEFAULTS_REVISION {
            save_config(paths, &BosunConfig { defaults_revision: DEFAULTS_REVISION, ..cfg.clone() })?;
        }
        return Ok(cfg);
    }
    let cfg = BosunConfig::default_for_device(identity.device.clone(), false);
    save_config(paths, &cfg)?;
    Ok(cfg)
}

pub fn read_config(paths: &BosunPaths) -> Result<Option<BosunConfig>, ConfigError> {
    if !paths.config.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&paths.config).map_err(|source| ConfigError::Io {
        path: paths.config.clone(),
        source,
    })?;
    let json = |source| ConfigError::Json { path: paths.config.clone(), source };
    let raw: Value = serde_json::from_str(&raw).map_err(json)?;
    // Only this daemon writes `idleReleaseSecs`: a `false` beside it was a default, not the operator's.
    let own_default = raw.get("idleReleaseSecs").is_some() && raw["runtimeUpdateChecks"] == Value::Bool(false);
    let mut cfg: BosunConfig = serde_json::from_value(raw).map_err(json)?;
    if own_default && cfg.defaults_revision == 0 {
        cfg.runtime_update_checks = None;
    }
    cfg.validate()?;
    Ok(Some(cfg))
}

pub fn save_config(paths: &BosunPaths, config: &BosunConfig) -> Result<(), ConfigError> {
    config.validate()?;
    paths.ensure_dirs()?;
    let bytes = serde_json::to_string_pretty(config).map_err(|source| ConfigError::Json {
        path: paths.config.clone(),
        source,
    })?;
    write_private_file(&paths.config, format!("{bytes}\n").as_bytes())
}

/// Loads the machine's Ed25519/X25519 device identity from `~/.bosun/identity`
/// (falling back to legacy `machine-key.json`), or creates a fresh machine identity.
pub fn load_or_create_identity(paths: &BosunPaths) -> Result<DeviceIdentity, ConfigError> {
    paths.ensure_dirs()?;
    for candidate in [&paths.identity, &paths.legacy_machine_key] {
        if candidate.exists() {
            let raw = fs::read_to_string(candidate).map_err(|source| ConfigError::Io {
                path: candidate.clone(),
                source,
            })?;
            let stored: StoredDevice =
                serde_json::from_str(&raw).map_err(|source| ConfigError::Json {
                    path: candidate.clone(),
                    source,
                })?;
            return Ok(import_device(&stored)?);
        }
    }
    let fresh = create_device(DeviceRole::Machine);
    let stored = export_device(&fresh);
    let json = serde_json::to_string_pretty(&stored).map_err(|source| ConfigError::Json {
        path: paths.identity.clone(),
        source,
    })?;
    write_private_file(&paths.identity, format!("{json}\n").as_bytes())?;
    Ok(fresh)
}

pub fn detect_hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
        if rc == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            if let Ok(name) = std::str::from_utf8(&buf[..end]) {
                let trimmed = name.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_owned();
                }
            }
        }
    }
    env::var("HOSTNAME")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "bosun-machine".to_owned())
}

/// Validates a plain SSH host or `user@host` matching `isSshHost` in `apps/client/src/editorTargets.ts`.
pub fn is_valid_ssh_host(value: &str) -> bool {
    if value.is_empty() || value.len() > 255 || value.trim() != value {
        return false;
    }
    let valid_part = |part: &str| {
        let mut bytes = part.bytes();
        let Some(first) = bytes.next() else {
            return false;
        };
        (first.is_ascii_alphanumeric() || first == b'_')
            && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    };
    match value.split_once('@') {
        Some((user, host)) => !host.contains('@') && valid_part(user) && valid_part(host),
        None => valid_part(value),
    }
}

/// Returns the routable SSH host (`BOSUN_SSH_HOST` or OS hostname) when valid for encrypted discovery.
pub fn default_ssh_host() -> Option<String> {
    let candidate = env::var("BOSUN_SSH_HOST")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(detect_hostname);
    is_valid_ssh_host(&candidate).then_some(candidate)
}

fn create_private_dir(path: &Path) -> Result<(), ConfigError> {
    fs::create_dir_all(path).map_err(|source| ConfigError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|source| {
            ConfigError::Io {
                path: path.to_path_buf(),
                source,
            }
        })?;
    }
    Ok(())
}

pub(crate) fn write_private_file(path: &Path, data: &[u8]) -> Result<(), ConfigError> {
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, data).map_err(|source| ConfigError::Io {
        path: tmp.clone(),
        source,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)).map_err(|source| {
            ConfigError::Io {
                path: tmp.clone(),
                source,
            }
        })?;
    }
    fs::rename(&tmp, path).map_err(|source| ConfigError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn the_operator_can_turn_native_profiles_off() {
        let mut cfg = BosunConfig::default_for_device("dev_x", false);
        let all = ["agy", "grok", "dsh", "devin"];
        for (setting, off) in [
            ("null", &[][..]), ("true", &[]), (r#"["agy_native_default"]"#, &all[1..]),
            (r#"["agy_native_default","grok_native_default","dsh_native_default","devin_native_default"]"#, &[]),
            ("false", &all), ("[]", &all), (r#"["agy_native_default", 1]"#, &all), (r#""yes""#, &all),
        ] {
            cfg.native_profiles = Some(serde_json::from_str(setting).unwrap()).filter(|v: &serde_json::Value| !v.is_null());
            assert_eq!(cfg.runtimes_off(), off, "{setting}");
        }
        assert_eq!(serde_json::to_value(&cfg).unwrap()["nativeProfiles"], "yes");
        cfg.disabled_runtimes = vec!["agy".to_owned()];
        assert_eq!(cfg.runtimes_off().iter().filter(|id| **id == "agy").count(), 1);
    }

    #[test]
    fn the_operator_can_turn_agy_questions_off() {
        let mut saved = serde_json::to_value(BosunConfig::default_for_device("dev_x", false)).unwrap();
        for (setting, allowed) in [(None, true), (Some("true"), true), (Some("false"), false), (Some(r#""yes""#), false)] {
            if let Some(setting) = setting {
                saved["agyQuestions"] = serde_json::from_str(setting).unwrap();
            }
            let cfg: BosunConfig = serde_json::from_value(saved.clone()).unwrap();
            assert_eq!(cfg.agy_questions_allowed(), allowed, "{setting:?}");
            assert_eq!(serde_json::to_value(&cfg).unwrap()["agyQuestions"], saved["agyQuestions"]);
        }
    }

    #[test]
    fn config_and_identity_roundtrip_with_trusted_auto_accept() {
        let dir = tempdir().unwrap();
        let paths = BosunPaths::new(dir.path());
        let id = load_or_create_identity(&paths).unwrap();
        assert!(id.device.starts_with("dev_"));

        // Second load returns identical identity.
        let id2 = load_or_create_identity(&paths).unwrap();
        assert_eq!(id, id2);

        let mut cfg = load_or_create_config(&paths, &id).unwrap();
        assert!(!cfg.trusted_auto_accept);
        assert_eq!(cfg.idle_release_secs, 300);

        cfg.trusted_auto_accept = true;
        cfg.account_id = Some("acc_3uxtsdietc2wdvs2p3s27sleh3".into());
        save_config(&paths, &cfg).unwrap();

        let reloaded = read_config(&paths).unwrap().unwrap();
        assert!(reloaded.trusted_auto_accept);
        assert_eq!(
            reloaded.account_id.as_deref(),
            Some("acc_3uxtsdietc2wdvs2p3s27sleh3")
        );
    }

    #[test]
    fn reads_compatible_ts_bosund_config_json() {
        let dir = tempdir().unwrap();
        let paths = BosunPaths::new(dir.path());
        paths.ensure_dirs().unwrap();
        // Shape written by TS apps/bosund/src/config.ts
        let ts_json = r#"{
          "version": 1,
          "machineName": "studio-mac",
          "device": { "id": "dev_cc5gqlek2e2rhfy6rnliqgvlrp", "placeholder": false },
          "relay": "wss://relay.bosun.test",
          "taskApprovalCap": "auto"
        }"#;
        fs::write(&paths.config, ts_json).unwrap();

        let cfg = read_config(&paths).unwrap().unwrap();
        assert!(!cfg.update_checks_off());
        assert_eq!(cfg.machine_name, "studio-mac");
        assert_eq!(cfg.relay.as_deref(), Some("wss://relay.bosun.test"));
        assert!(!cfg.trusted_auto_accept);
        assert_eq!(cfg.idle_release_secs, DEFAULT_IDLE_RELEASE_SECS);
    }

    #[test]
    fn the_update_check_switch_is_the_operators_and_not_an_earlier_default() {
        let dir = tempdir().unwrap();
        let paths = BosunPaths::new(dir.path());
        let id = load_or_create_identity(&paths).unwrap();
        load_or_create_config(&paths, &id).unwrap();
        let written: Value = serde_json::from_str(&fs::read_to_string(&paths.config).unwrap()).unwrap();
        let with = |value: Value, earlier: bool, typescript: bool| {
            let mut file = written.clone();
            file["runtimeUpdateChecks"] = value;
            if earlier {
                file.as_object_mut().unwrap().remove("defaultsRevision");
            }
            if typescript {
                file.as_object_mut().unwrap().remove("idleReleaseSecs");
            }
            fs::write(&paths.config, file.to_string()).unwrap();
            load_or_create_config(&paths, &id).unwrap().update_checks_off()
        };
        assert!(with(false.into(), false, false));
        assert!(with("yes".into(), false, false));
        assert!(with(Value::Null, false, false));
        assert!(!with(true.into(), false, false));
        assert!(with(false.into(), true, true));
        // The default of an earlier version is dropped once; the same value set afterwards counts.
        assert!(!with(false.into(), true, false));
        let raw = fs::read_to_string(&paths.config).unwrap();
        assert!(!raw.contains("runtimeUpdateChecks"), "{raw}");
        let mut file: Value = serde_json::from_str(&raw).unwrap();
        file["runtimeUpdateChecks"] = false.into();
        fs::write(&paths.config, file.to_string()).unwrap();
        assert!(load_or_create_config(&paths, &id).unwrap().update_checks_off());
    }

    #[test]
    fn usage_is_allowed_until_a_person_refuses_it_also_for_an_agent_installed_later() {
        let allowed = |consent: Option<UsageConsentConfig>| {
            let mut cfg = BosunConfig::default_for_device("dev_x", false);
            cfg.usage_consent = consent;
            cfg.usage_allowed_runtimes()
        };
        use RuntimeId::{Agy, Claude, Codex};
        assert_eq!(allowed(None), RuntimeId::ALL);

        // Saved before refusals were kept.
        let saved = |json: &str| serde_json::from_str::<UsageConsentConfig>(json).unwrap();
        assert_eq!(allowed(Some(saved(r#"{"decided":true,"revision":2}"#))), []);
        let old = saved(r#"{"decided":true,"allowedRuntimes":["claude","codex"],"revision":1}"#);
        assert_eq!(allowed(Some(old.clone())), RuntimeId::ALL);

        let without_agy = |id| id != Agy;
        let chosen = old.choose(vec!["claude".into()], without_agy);
        assert_eq!((chosen.revision, allowed(Some(chosen.clone()))), (2, vec![Claude, Agy]));
        let refused = chosen.choose(vec!["claude".into()], |_| true);
        assert_eq!(allowed(Some(refused.clone())), [Claude]);
        // It stays refused while it is not installed, and until it is chosen again.
        let again = refused.choose(vec!["claude".into(), "codex".into()], without_agy);
        assert_eq!(allowed(Some(again.clone())), [Claude, Codex]);
        assert_eq!(allowed(Some(again.choose(vec!["agy".into()], |_| true))), [Agy]);
        assert_eq!(allowed(Some(again.choose(vec![], |_| false))), []);
    }
}
