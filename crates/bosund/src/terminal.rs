//! Lazy, on-demand native Rust PTY terminal manager and `terminal_policy_set` support.
//!
//! 100% wire-compatible with `@bosun/protocol` (`terminal.ts`, `terminal-policy.ts`),
//! `@bosun/identity` (`terminal.ts`), `apps/client` (`live-terminal.ts`, `result.ts`),
//! and `apps/bosund/src/terminal/`.
//!
//! Architecture highlights:
//! - Zero idle memory and zero separate supervisor process: allocates 0 PTYs and spawns
//!   0 background tasks until the first authorized `terminal_open` arrives.
//! - Native Unix PTY via `libc::openpty`, `setsid`, `TIOCSCTTY`, `TIOCSWINSZ`, and
//!   Tokio `AsyncFd` non-blocking I/O (zero external PTY crates).
//! - Bounded per-terminal 256 KiB `RingBuffer` tracking monotonic byte offsets for
//!   replay, gap reporting, and clean zeroization on close.
//! - Clean escalation teardown (`SIGHUP` -> `SIGTERM` -> `SIGKILL`) with guaranteed
//!   child reaping (zero zombie processes) and automatic idle reaping.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use thiserror::Error;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::{debug, warn};

use crate::crypto::{
    b64u, build_command, from_b64u, is_device_id, open_command, random_bytes, DeviceIdentity,
    DeviceRole,
};
use crate::identity_ext::{
    is_direct_handle, is_project_id, is_terminal_envelope_id, is_thread_id, parse_checkpoint,
    parse_command_envelope, DeviceList, IdentityError, MAX_DIRECT_BYTES, MAX_SAFE_INTEGER,
};
use crate::service::atomic_write_private;

// ---------------------------------------------------------------------------
// Wire Constants (matching @bosun/protocol & apps/bosund/src/terminal/)
// ---------------------------------------------------------------------------

pub const TERMINAL_POLICY_SET: &str = "terminal_policy_set";
pub const MAX_TERMINAL_POLICY_TTL_MS: i64 = 5 * 60_000;

/// Maximum decoded bytes per terminal input/output wire frame (8 KiB).
pub const TERMINAL_FRAME_BYTES: usize = 8 * 1024;
/// Wire lifetime of each signed `device_direct` terminal frame (10 seconds).
pub const TERMINAL_FRAME_MS: i64 = 10_000;
/// Bounded scrollback replay ring capacity per terminal (256 KiB).
pub const TERMINAL_RING_BYTES: usize = 256 * 1024;

pub const DEFAULT_MAX_TERMINALS: usize = 16;
pub const DEFAULT_MAX_CLIENT_TERMINALS: usize = 8;
pub const DEFAULT_IDLE_TIMEOUT_MS: i64 = 30 * 60_000;
pub const DEFAULT_DETACH_TIMEOUT_MS: i64 = 5 * 60_000;
pub const DEFAULT_LIFETIME_MS: i64 = 8 * 60 * 60_000;
pub const DEFAULT_RETAIN_MS: i64 = 60_000;
pub const CLOSE_RETAIN_MS: i64 = 2_000;
pub const MAX_RECENT_OPENS: usize = 8_192;
pub const MIN_TERMINAL_DIM: u16 = 1;
pub const MAX_TERMINAL_DIM: u16 = 500;
pub const MAX_POLICY_FILE_BYTES: usize = 64 * 1024;
pub const DEFAULT_SIGNAL_GRACE_MS: u64 = 500;
pub const DEFAULT_REAP_POLL_MS: u64 = 5_000;

const TERMINAL_POLICY_FILE: &str = "terminal-policy.json";
const MAX_B64U_CHUNK_LEN: usize = (TERMINAL_FRAME_BYTES * 4).div_ceil(3);
const INGRESS_FRAMES_PER_SEC: f64 = 64.0;
const INGRESS_BYTES_PER_SEC: f64 = (64 * 1024) as f64;
const EGRESS_FRAMES_PER_SEC: f64 = 64.0;
const EGRESS_BYTES_PER_SEC: f64 = (256 * 1024) as f64;

// ---------------------------------------------------------------------------
// Handle & Op Helpers
// ---------------------------------------------------------------------------

/// Generates a 16-byte random handle encoded as 22-char unpadded base64url.
pub fn terminal_handle() -> String {
    b64u(&random_bytes::<16>())
}

/// Validates a canonical 22-char unpadded base64url terminal/attachment/instance handle.
pub fn is_terminal_handle(value: &str) -> bool {
    is_direct_handle(value)
}

/// Generates a wire terminal command envelope ID (`pty_<22-char handle>`).
pub fn terminal_envelope_id() -> String {
    format!("pty_{}", terminal_handle())
}

/// Returns true iff `op` is one of the 6 `@bosun/protocol` terminal direct-frame ops.
pub fn is_terminal_op(op: &str) -> bool {
    matches!(
        op,
        "terminal_open"
            | "terminal_input"
            | "terminal_resize"
            | "terminal_close"
            | "terminal_output"
            | "terminal_exit"
    )
}

fn is_valid_signal_name(sig: &str) -> bool {
    let Some(rest) = sig.strip_prefix("SIG") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 15
        && rest
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

fn is_safe_u64(v: &Value) -> Option<u64> {
    let n = v.as_u64()?;
    (n <= MAX_SAFE_INTEGER).then_some(n)
}

fn is_valid_dimension(v: &Value) -> Option<u16> {
    let n = is_safe_u64(v)?;
    if n >= u64::from(MIN_TERMINAL_DIM) && n <= u64::from(MAX_TERMINAL_DIM) {
        Some(n as u16)
    } else {
        None
    }
}

fn is_valid_byte_chunk(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    if s.len() > MAX_B64U_CHUNK_LEN {
        return None;
    }
    let decoded = from_b64u(s).ok()?;
    if decoded.is_empty() || decoded.len() > TERMINAL_FRAME_BYTES {
        return None;
    }
    Some(s.to_owned())
}

// ---------------------------------------------------------------------------
// Terminal Policy (@bosun/protocol terminal-policy.ts & bosund policy.ts)
// ---------------------------------------------------------------------------

/// Wire-exact terminal policy mode matching `TerminalPolicyMode` in `@bosun/protocol`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalPolicyMode {
    Account,
    Disabled,
}

impl TerminalPolicyMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            TerminalPolicyMode::Account => "account",
            TerminalPolicyMode::Disabled => "disabled",
        }
    }

    pub const fn is_enabled(self) -> bool {
        matches!(self, TerminalPolicyMode::Account)
    }
}

impl fmt::Display for TerminalPolicyMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for TerminalPolicyMode {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "account" => Ok(TerminalPolicyMode::Account),
            "disabled" => Ok(TerminalPolicyMode::Disabled),
            _ => Err("invalid"),
        }
    }
}

/// Wire-exact snapshot for `DiscoveryEnvelope` `terminalPolicy` (`readTerminalPolicy`).
///
/// Always serializes all 3 fields (`mode`, `revision`, `localOverride`), with
/// `localOverride: null` when unset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalPolicySnapshot {
    pub mode: TerminalPolicyMode,
    pub revision: u64,
    pub local_override: Option<TerminalPolicyMode>,
}

impl TerminalPolicySnapshot {
    pub const fn effective_mode(&self) -> TerminalPolicyMode {
        match self.local_override {
            Some(overridden) => overridden,
            None => self.mode,
        }
    }

    pub fn to_json_value(&self) -> Value {
        json!({
            "mode": self.mode.as_str(),
            "revision": self.revision,
            "localOverride": self.local_override.map(TerminalPolicyMode::as_str),
        })
    }
}

/// Strict parser matching `readTerminalPolicy` in `packages/protocol/src/terminal-policy.ts`.
pub fn read_terminal_policy(value: &Value) -> Option<TerminalPolicySnapshot> {
    let map = value.as_object()?;
    if map.len() != 3 {
        return None;
    }
    let mode = map.get("mode")?.as_str()?.parse::<TerminalPolicyMode>().ok()?;
    let revision = is_safe_u64(map.get("revision")?)?;
    let local_override = match map.get("localOverride")? {
        Value::Null => None,
        Value::String(s) => Some(s.parse::<TerminalPolicyMode>().ok()?),
        _ => return None,
    };
    Some(TerminalPolicySnapshot {
        mode,
        revision,
        local_override,
    })
}

/// Parsed fields of a `terminal_policy_set` command body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTerminalPolicySet {
    pub mode: TerminalPolicyMode,
    pub if_revision: u64,
    pub expires_at: i64,
}

/// Strict closed-schema parser matching `parseTerminalPolicySet` in `@bosun/protocol`.
///
/// Allows `ckpt` to be present (wire commands from `@bosun/identity`) or omitted
/// (direct unit/local invocations), and rejects any unknown extra fields.
pub fn parse_terminal_policy_set(body: &Value) -> Result<ParsedTerminalPolicySet, &'static str> {
    let map = body.as_object().ok_or("invalid")?;
    if map.get("op").and_then(Value::as_str) != Some(TERMINAL_POLICY_SET) {
        return Err("invalid");
    }
    for key in map.keys() {
        if !matches!(
            key.as_str(),
            "op" | "ckpt" | "mode" | "ifRevision" | "expiresAt"
        ) {
            return Err("invalid");
        }
    }
    if let Some(ckpt) = map.get("ckpt") {
        if !ckpt.is_object() {
            return Err("invalid");
        }
    }
    let mode = map
        .get("mode")
        .and_then(Value::as_str)
        .ok_or("invalid")?
        .parse::<TerminalPolicyMode>()
        .map_err(|_| "invalid")?;
    let if_revision = map
        .get("ifRevision")
        .and_then(is_safe_u64)
        .ok_or("invalid")?;
    let expires_at_u64 = map
        .get("expiresAt")
        .and_then(is_safe_u64)
        .ok_or("invalid")?;
    let expires_at = i64::try_from(expires_at_u64).map_err(|_| "invalid")?;
    Ok(ParsedTerminalPolicySet {
        mode,
        if_revision,
        expires_at,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct TerminalVetoEntry {
    active: bool,
    fence: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredTerminalPolicyFile {
    version: u64,
    mode: TerminalPolicyMode,
    revision: u64,
    local_override: Option<TerminalPolicyMode>,
    machine_fence: u64,
    vetoes: BTreeMap<String, BTreeMap<String, TerminalVetoEntry>>,
}

/// Persistent machine terminal policy state stored at `<bosun_home>/terminal-policy.json`.
///
/// Compatible with both Rust `bosund` persistence (including `mode` and `revision`)
/// and TypeScript `apps/bosund/src/terminal/policy.ts` local operator overrides/vetoes.
/// Fails closed if the on-disk policy file is corrupt or has unsafe permissions.
#[cfg(unix)]
type PolicyStatFingerprint = (u64, u64, i64, i64, i64, i64, u64, u64, u32, u32);

#[cfg(unix)]
fn fingerprint_from_libc_stat(st: &libc::stat) -> PolicyStatFingerprint {
    (
        st.st_dev as u64,
        st.st_ino as u64,
        st.st_mtime as i64,
        st.st_mtime_nsec as i64,
        st.st_ctime as i64,
        st.st_ctime_nsec as i64,
        st.st_size as u64,
        st.st_nlink as u64,
        st.st_uid as u32,
        st.st_mode as u32,
    )
}

#[derive(Debug, Clone)]
pub struct TerminalPolicyState {
    path: PathBuf,
    instance: String,
    mode: TerminalPolicyMode,
    revision: u64,
    local_override: Option<TerminalPolicyMode>,
    machine_fence: u64,
    vetoes: BTreeMap<String, BTreeMap<String, TerminalVetoEntry>>,
    corrupt: bool,
    loaded_once: bool,
    #[cfg(unix)]
    last_stat: Option<PolicyStatFingerprint>,
}

impl TerminalPolicyState {
    /// Loads `<bosun_home>/terminal-policy.json` (or defaults cleanly when absent).
    pub fn load(bosun_home: impl AsRef<Path>) -> Self {
        Self::with_instance(bosun_home, terminal_handle())
    }

    /// Loads `<bosun_home>/terminal-policy.json` with a caller-specified `terminalInstance` handle.
    pub fn with_instance(bosun_home: impl AsRef<Path>, instance: String) -> Self {
        let path = bosun_home.as_ref().join(TERMINAL_POLICY_FILE);
        let mut state = Self {
            path,
            instance,
            mode: TerminalPolicyMode::Account,
            revision: 0,
            local_override: None,
            machine_fence: 0,
            vetoes: BTreeMap::new(),
            corrupt: false,
            loaded_once: false,
            #[cfg(unix)]
            last_stat: None,
        };
        state.reload();
        state
    }

    pub fn policy_path(&self) -> &Path {
        &self.path
    }

    /// Re-reads `<bosun_home>/terminal-policy.json` safely, failing closed on unsafe/corrupt files.
    pub fn reload(&mut self) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if self.loaded_once && !self.corrupt {
                match fs::symlink_metadata(&self.path) {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        if self.last_stat.is_none() {
                            return true;
                        }
                    }
                    Ok(meta) if meta.file_type().is_file() && meta.nlink() == 1 => {
                        let fp: PolicyStatFingerprint = (
                            meta.dev(),
                            meta.ino(),
                            meta.mtime(),
                            meta.mtime_nsec(),
                            meta.ctime(),
                            meta.ctime_nsec(),
                            meta.size(),
                            meta.nlink(),
                            meta.uid(),
                            meta.mode(),
                        );
                        if self.last_stat == Some(fp) {
                            return true;
                        }
                    }
                    _ => {}
                }
            }
        }
        self.loaded_once = true;
        match read_policy_file_safe(&self.path) {
            Ok(None) => {
                self.corrupt = false;
                #[cfg(unix)]
                {
                    self.last_stat = None;
                }
                true
            }
            Ok(Some((raw, fp))) => match parse_stored_policy_json(&raw, self.mode, self.revision) {
                Ok(parsed) => {
                    self.mode = parsed.mode;
                    self.revision = parsed.revision;
                    self.local_override = parsed.local_override;
                    self.machine_fence = parsed.machine_fence;
                    self.vetoes = parsed.vetoes;
                    self.corrupt = false;
                    #[cfg(unix)]
                    {
                        self.last_stat = Some(fp);
                    }
                    #[cfg(not(unix))]
                    let _ = fp;
                    true
                }
                Err(()) => {
                    self.corrupt = true;
                    #[cfg(unix)]
                    {
                        self.last_stat = None;
                    }
                    false
                }
            },
            Err(()) => {
                self.corrupt = true;
                #[cfg(unix)]
                {
                    self.last_stat = None;
                }
                false
            }
        }
    }

    pub fn is_healthy(&self) -> bool {
        !self.corrupt
    }

    pub fn mode(&self) -> TerminalPolicyMode {
        self.mode
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn local_override(&self) -> Option<TerminalPolicyMode> {
        self.local_override
    }

    pub fn effective_mode(&self) -> TerminalPolicyMode {
        if self.corrupt {
            return TerminalPolicyMode::Disabled;
        }
        self.local_override.unwrap_or(self.mode)
    }

    pub fn is_enabled(&self) -> bool {
        !self.corrupt && self.effective_mode().is_enabled()
    }

    pub fn machine_fence(&self) -> u64 {
        self.machine_fence
    }

    pub fn is_vetoed(&self, project: &str, device: &str) -> bool {
        self.vetoes
            .get(project)
            .and_then(|m| m.get(device))
            .is_some_and(|entry| entry.active)
    }

    pub fn veto_fence(&self, project: &str, device: &str) -> u64 {
        self.vetoes
            .get(project)
            .and_then(|m| m.get(device))
            .map_or(0, |entry| entry.fence)
    }

    /// Returns the typed `TerminalPolicySnapshot` if the local policy file is healthy.
    pub fn try_snapshot(&self) -> Option<TerminalPolicySnapshot> {
        if self.corrupt {
            return None;
        }
        Some(self.policy_snapshot())
    }

    /// Returns the typed `TerminalPolicySnapshot` (failing closed to `Disabled` if corrupt).
    pub fn policy_snapshot(&self) -> TerminalPolicySnapshot {
        if self.corrupt {
            return TerminalPolicySnapshot {
                mode: TerminalPolicyMode::Disabled,
                revision: self.revision,
                local_override: Some(TerminalPolicyMode::Disabled),
            };
        }
        TerminalPolicySnapshot {
            mode: self.mode,
            revision: self.revision,
            local_override: self.local_override,
        }
    }

    /// Returns the wire JSON value for `DiscoveryEnvelope`'s `terminalPolicy` field.
    ///
    /// Always conforms strictly to `readTerminalPolicy` in `@bosun/protocol`.
    pub fn snapshot(&self) -> Value {
        self.policy_snapshot().to_json_value()
    }

    /// Returns `Some(instance)` for `DiscoveryEnvelope`'s `terminalInstance` field when
    /// terminal access is enabled, or `None` when disabled or corrupt.
    pub fn instance_id(&self) -> Option<&str> {
        if self.is_enabled() {
            Some(self.instance.as_str())
        } else {
            None
        }
    }

    /// Returns the raw boot instance handle regardless of current policy mode.
    pub fn raw_instance_id(&self) -> &str {
        self.instance.as_str()
    }

    /// Validates and applies a signed `terminal_policy_set` command body using the current wall clock.
    pub fn handle_terminal_policy_set(
        &mut self,
        body: &Value,
    ) -> Result<TerminalPolicySnapshot, &'static str> {
        self.handle_terminal_policy_set_at(body, Utc::now().timestamp_millis())
    }

    /// Validates and applies a `terminal_policy_set` command body against an explicit timestamp (ms).
    pub fn handle_terminal_policy_set_at(
        &mut self,
        body: &Value,
        now_ms: i64,
    ) -> Result<TerminalPolicySnapshot, &'static str> {
        let cmd = parse_terminal_policy_set(body)?;
        if cmd.expires_at <= now_ms {
            return Err("expired");
        }
        if cmd.expires_at.saturating_sub(now_ms) > MAX_TERMINAL_POLICY_TTL_MS {
            return Err("invalid");
        }
        if !self.reload() {
            return Err("unavailable");
        }
        if self.revision != cmd.if_revision {
            return Err("stale_revision");
        }
        if self.revision >= MAX_SAFE_INTEGER {
            return Err("unavailable");
        }

        let prev_effective = self.effective_mode();
        let prev_mode = self.mode;
        let prev_revision = self.revision;
        let prev_fence = self.machine_fence;

        self.mode = cmd.mode;
        self.revision = prev_revision + 1;
        if prev_effective == TerminalPolicyMode::Account
            && self.effective_mode() == TerminalPolicyMode::Disabled
        {
            if self.machine_fence >= MAX_SAFE_INTEGER {
                self.mode = prev_mode;
                self.revision = prev_revision;
                return Err("unavailable");
            }
            self.machine_fence += 1;
        }

        if self.persist().is_err() {
            self.mode = prev_mode;
            self.revision = prev_revision;
            self.machine_fence = prev_fence;
            return Err("unavailable");
        }
        Ok(self.policy_snapshot())
    }

    /// Applies a local operator override (`Some(Account | Disabled)` or `None` to inherit).
    pub fn set_local_override(
        &mut self,
        override_mode: Option<TerminalPolicyMode>,
    ) -> Result<TerminalPolicySnapshot, &'static str> {
        if !self.reload() {
            return Err("unavailable");
        }
        if self.local_override == override_mode {
            return Ok(self.policy_snapshot());
        }
        let prev_effective = self.effective_mode();
        let prev_override = self.local_override;
        let prev_fence = self.machine_fence;

        self.local_override = override_mode;
        if prev_effective == TerminalPolicyMode::Account
            && self.effective_mode() == TerminalPolicyMode::Disabled
        {
            if self.machine_fence >= MAX_SAFE_INTEGER {
                self.local_override = prev_override;
                return Err("unavailable");
            }
            self.machine_fence += 1;
        }
        if self.persist().is_err() {
            self.local_override = prev_override;
            self.machine_fence = prev_fence;
            return Err("unavailable");
        }
        Ok(self.policy_snapshot())
    }

    /// Sets or clears a local operator veto for `(project, device)`, retaining withdrawal fences.
    pub fn set_veto(
        &mut self,
        project: &str,
        device: &str,
        active: bool,
    ) -> Result<(), &'static str> {
        if !is_project_id(project) || !is_device_id(device) {
            return Err("invalid");
        }
        if !self.reload() {
            return Err("unavailable");
        }
        let prev_vetoes = self.vetoes.clone();
        let by_device = self.vetoes.entry(project.to_owned()).or_default();
        let prev_entry = by_device.get(device).cloned();
        if prev_entry.as_ref().is_some_and(|e| e.active) == active {
            return Ok(());
        }
        let prev_fence = prev_entry.as_ref().map_or(0, |e| e.fence);
        let next_fence = if active {
            if prev_fence >= MAX_SAFE_INTEGER {
                self.vetoes = prev_vetoes;
                return Err("unavailable");
            }
            prev_fence + 1
        } else {
            prev_fence
        };
        by_device.insert(
            device.to_owned(),
            TerminalVetoEntry {
                active,
                fence: next_fence,
            },
        );
        if self.persist().is_err() {
            self.vetoes = prev_vetoes;
            return Err("unavailable");
        }
        Ok(())
    }

    fn persist(&mut self) -> Result<(), &'static str> {
        let stored = StoredTerminalPolicyFile {
            version: 1,
            mode: self.mode,
            revision: self.revision,
            local_override: self.local_override,
            machine_fence: self.machine_fence,
            vetoes: self.vetoes.clone(),
        };
        let mut bytes = serde_json::to_vec(&stored).map_err(|_| "unavailable")?;
        bytes.push(b'\n');
        if bytes.len() > MAX_POLICY_FILE_BYTES {
            return Err("unavailable");
        }
        atomic_write_private(&self.path, &bytes, 0o600).map_err(|_| "unavailable")?;
        #[cfg(unix)]
        {
            // Invalidate stat cache so subsequent `reload()` validates the newly written file.
            self.last_stat = None;
        }
        Ok(())
    }
}

fn parse_stored_policy_json(
    raw: &[u8],
    default_mode: TerminalPolicyMode,
    default_revision: u64,
) -> Result<StoredTerminalPolicyFile, ()> {
    let val: Value = serde_json::from_slice(raw).map_err(|_| ())?;
    let map = val.as_object().ok_or(())?;
    for key in map.keys() {
        if !matches!(
            key.as_str(),
            "version" | "mode" | "revision" | "localOverride" | "machineFence" | "vetoes"
        ) {
            return Err(());
        }
    }
    if map.get("version").and_then(Value::as_u64) != Some(1) {
        return Err(());
    }
    let local_override = match map.get("localOverride").ok_or(())? {
        Value::Null => None,
        Value::String(s) => Some(s.parse::<TerminalPolicyMode>().map_err(|_| ())?),
        _ => return Err(()),
    };
    let machine_fence = map.get("machineFence").and_then(is_safe_u64).ok_or(())?;
    let mode = match map.get("mode") {
        None => default_mode,
        Some(v) => v
            .as_str()
            .ok_or(())?
            .parse::<TerminalPolicyMode>()
            .map_err(|_| ())?,
    };
    let revision = match map.get("revision") {
        None => default_revision,
        Some(v) => is_safe_u64(v).ok_or(())?,
    };
    let vetoes_obj = map.get("vetoes").and_then(Value::as_object).ok_or(())?;
    let mut vetoes: BTreeMap<String, BTreeMap<String, TerminalVetoEntry>> = BTreeMap::new();
    for (project, entries_val) in vetoes_obj {
        if !is_project_id(project) {
            return Err(());
        }
        let entries_map = entries_val.as_object().ok_or(())?;
        let mut by_device = BTreeMap::new();
        for (device, entry_val) in entries_map {
            if !is_device_id(device) {
                return Err(());
            }
            let entry_obj = entry_val.as_object().ok_or(())?;
            if entry_obj.len() != 2 {
                return Err(());
            }
            let active = entry_obj.get("active").and_then(Value::as_bool).ok_or(())?;
            let fence = entry_obj.get("fence").and_then(is_safe_u64).ok_or(())?;
            if fence == 0 {
                return Err(());
            }
            by_device.insert(device.clone(), TerminalVetoEntry { active, fence });
        }
        vetoes.insert(project.clone(), by_device);
    }
    Ok(StoredTerminalPolicyFile {
        version: 1,
        mode,
        revision,
        local_override,
        machine_fence,
        vetoes,
    })
}

#[cfg(unix)]
fn read_policy_file_safe(path: &Path) -> Result<Option<(Vec<u8>, PolicyStatFingerprint)>, ()> {
    use std::ffi::CString;
    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let cpath = CString::new(path.as_os_str().as_bytes()).map_err(|_| ())?;
    for _ in 0..3 {
        let fd = unsafe {
            libc::open(
                cpath.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
            )
        };
        if fd < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::NotFound {
                return Ok(None);
            }
            return Err(());
        }
        // SAFETY: `fd` was just returned by `libc::open` and is valid and owned by us.
        let owned = unsafe { OwnedFd::from_raw_fd(fd) };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(owned.as_raw_fd(), &mut st) } != 0 {
            return Err(());
        }
        // An atomic rename can unlink the file between open and fstat; retry.
        if st.st_nlink == 0 {
            continue;
        }
        let is_reg = (st.st_mode & libc::S_IFMT) == libc::S_IFREG;
        let my_uid = unsafe { libc::geteuid() };
        if !is_reg
            || st.st_uid != my_uid
            || st.st_nlink != 1
            || (st.st_mode & 0o077) != 0
            || st.st_size < 0
            || (st.st_size as usize) > MAX_POLICY_FILE_BYTES
        {
            return Err(());
        }
        let fp = fingerprint_from_libc_stat(&st);
        let expected_size = st.st_size as usize;
        let mut file = fs::File::from(owned);
        let mut buf = Vec::with_capacity(expected_size + 1);
        let mut limited = file.by_ref().take((MAX_POLICY_FILE_BYTES + 1) as u64);
        limited.read_to_end(&mut buf).map_err(|_| ())?;
        if buf.len() != expected_size {
            return Err(());
        }
        return Ok(Some((buf, fp)));
    }
    Err(())
}

#[cfg(not(unix))]
fn read_policy_file_safe(path: &Path) -> Result<Option<(Vec<u8>, ())>, ()> {
    match fs::read(path) {
        Ok(bytes) => {
            if bytes.len() > MAX_POLICY_FILE_BYTES {
                Err(())
            } else {
                Ok(Some((bytes, ())))
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

// ---------------------------------------------------------------------------
// Wire Frame Schema (@bosun/protocol terminal.ts & @bosun/identity terminal.ts)
// ---------------------------------------------------------------------------

/// Wire-exact `TerminalError` codes from `packages/protocol/src/terminal.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalErrorCode {
    TerminalDisabled,
    TerminalDenied,
    TerminalUnpinned,
    Denied,
    Stale,
    Busy,
    Unavailable,
    InvalidCursor,
    UnknownProject,
    ProjectRemoved,
}

impl TerminalErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            TerminalErrorCode::TerminalDisabled => "terminal_disabled",
            TerminalErrorCode::TerminalDenied => "terminal_denied",
            TerminalErrorCode::TerminalUnpinned => "terminal_unpinned",
            TerminalErrorCode::Denied => "denied",
            TerminalErrorCode::Stale => "stale",
            TerminalErrorCode::Busy => "busy",
            TerminalErrorCode::Unavailable => "unavailable",
            TerminalErrorCode::InvalidCursor => "invalid_cursor",
            TerminalErrorCode::UnknownProject => "unknown_project",
            TerminalErrorCode::ProjectRemoved => "project_removed",
        }
    }
}

impl fmt::Display for TerminalErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for TerminalErrorCode {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "terminal_disabled" => Ok(TerminalErrorCode::TerminalDisabled),
            "terminal_denied" => Ok(TerminalErrorCode::TerminalDenied),
            "terminal_unpinned" => Ok(TerminalErrorCode::TerminalUnpinned),
            "denied" => Ok(TerminalErrorCode::Denied),
            "stale" => Ok(TerminalErrorCode::Stale),
            "busy" => Ok(TerminalErrorCode::Busy),
            "unavailable" => Ok(TerminalErrorCode::Unavailable),
            "invalid_cursor" => Ok(TerminalErrorCode::InvalidCursor),
            "unknown_project" => Ok(TerminalErrorCode::UnknownProject),
            "project_removed" => Ok(TerminalErrorCode::ProjectRemoved),
            _ => Err(()),
        }
    }
}

/// Wire-exact `TerminalExit["reason"]` values from `packages/protocol/src/terminal.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalExitReason {
    Exited,
    Closed,
    Idle,
    Expired,
}

impl TerminalExitReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            TerminalExitReason::Exited => "exited",
            TerminalExitReason::Closed => "closed",
            TerminalExitReason::Idle => "idle",
            TerminalExitReason::Expired => "expired",
        }
    }
}

impl FromStr for TerminalExitReason {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "exited" => Ok(TerminalExitReason::Exited),
            "closed" => Ok(TerminalExitReason::Closed),
            "idle" => Ok(TerminalExitReason::Idle),
            "expired" => Ok(TerminalExitReason::Expired),
            _ => Err(()),
        }
    }
}

/// Wire-exact `TerminalExit` structure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalExit {
    pub code: Option<u64>,
    pub signal: Option<String>,
    pub reason: TerminalExitReason,
}

/// Wire-exact `TerminalBinding` header shared by every terminal frame.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TerminalBinding {
    pub thread: String,
    pub machine: String,
    pub project: String,
    pub epoch: u64,
    pub terminal: String,
    pub instance: String,
}

/// Closed wire schema matching `TerminalBody` in `packages/protocol/src/terminal.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalBody {
    OpenCreate {
        binding: TerminalBinding,
        expires_at: i64,
        cols: u16,
        rows: u16,
    },
    OpenAttach {
        binding: TerminalBinding,
        expires_at: i64,
        after: u64,
    },
    Input {
        binding: TerminalBinding,
        expires_at: i64,
        attachment: String,
        seq: u64,
        data: String,
    },
    Resize {
        binding: TerminalBinding,
        expires_at: i64,
        attachment: String,
        seq: u64,
        cols: u16,
        rows: u16,
    },
    Close {
        binding: TerminalBinding,
        expires_at: i64,
        attachment: String,
        seq: u64,
    },
    OutputOpenOk {
        binding: TerminalBinding,
        expires_at: i64,
        reply_to: String,
        attachment: String,
        start: u64,
        end: u64,
    },
    OutputOpenError {
        binding: TerminalBinding,
        expires_at: i64,
        reply_to: String,
        error: TerminalErrorCode,
    },
    OutputData {
        binding: TerminalBinding,
        expires_at: i64,
        attachment: String,
        offset: u64,
        data: String,
    },
    OutputGap {
        binding: TerminalBinding,
        expires_at: i64,
        attachment: String,
        gap_from: u64,
        gap_to: u64,
    },
    Exit {
        binding: TerminalBinding,
        expires_at: i64,
        attachment: String,
        end: u64,
        code: Option<u64>,
        signal: Option<String>,
        reason: TerminalExitReason,
    },
}

impl TerminalBody {
    pub const fn op(&self) -> &'static str {
        match self {
            TerminalBody::OpenCreate { .. } | TerminalBody::OpenAttach { .. } => "terminal_open",
            TerminalBody::Input { .. } => "terminal_input",
            TerminalBody::Resize { .. } => "terminal_resize",
            TerminalBody::Close { .. } => "terminal_close",
            TerminalBody::OutputOpenOk { .. }
            | TerminalBody::OutputOpenError { .. }
            | TerminalBody::OutputData { .. }
            | TerminalBody::OutputGap { .. } => "terminal_output",
            TerminalBody::Exit { .. } => "terminal_exit",
        }
    }

    pub const fn is_writer_reply(&self) -> bool {
        matches!(
            self,
            TerminalBody::OutputOpenOk { .. }
                | TerminalBody::OutputOpenError { .. }
                | TerminalBody::OutputData { .. }
                | TerminalBody::OutputGap { .. }
                | TerminalBody::Exit { .. }
        )
    }

    pub fn binding(&self) -> &TerminalBinding {
        match self {
            TerminalBody::OpenCreate { binding, .. }
            | TerminalBody::OpenAttach { binding, .. }
            | TerminalBody::Input { binding, .. }
            | TerminalBody::Resize { binding, .. }
            | TerminalBody::Close { binding, .. }
            | TerminalBody::OutputOpenOk { binding, .. }
            | TerminalBody::OutputOpenError { binding, .. }
            | TerminalBody::OutputData { binding, .. }
            | TerminalBody::OutputGap { binding, .. }
            | TerminalBody::Exit { binding, .. } => binding,
        }
    }

    pub fn expires_at(&self) -> i64 {
        match self {
            TerminalBody::OpenCreate { expires_at, .. }
            | TerminalBody::OpenAttach { expires_at, .. }
            | TerminalBody::Input { expires_at, .. }
            | TerminalBody::Resize { expires_at, .. }
            | TerminalBody::Close { expires_at, .. }
            | TerminalBody::OutputOpenOk { expires_at, .. }
            | TerminalBody::OutputOpenError { expires_at, .. }
            | TerminalBody::OutputData { expires_at, .. }
            | TerminalBody::OutputGap { expires_at, .. }
            | TerminalBody::Exit { expires_at, .. } => *expires_at,
        }
    }

    /// Serializes into a closed JSON object (without `ckpt`; caller injects `ckpt` when signing).
    pub fn to_wire_map(&self) -> Map<String, Value> {
        let b = self.binding();
        let mut map = Map::new();
        map.insert("op".into(), json!(self.op()));
        map.insert("thread".into(), json!(b.thread));
        map.insert("machine".into(), json!(b.machine));
        map.insert("project".into(), json!(b.project));
        map.insert("epoch".into(), json!(b.epoch));
        map.insert("terminal".into(), json!(b.terminal));
        map.insert("instance".into(), json!(b.instance));
        map.insert("expiresAt".into(), json!(self.expires_at()));

        match self {
            TerminalBody::OpenCreate { cols, rows, .. } => {
                map.insert("cols".into(), json!(cols));
                map.insert("rows".into(), json!(rows));
            }
            TerminalBody::OpenAttach { after, .. } => {
                map.insert("after".into(), json!(after));
            }
            TerminalBody::Input {
                attachment,
                seq,
                data,
                ..
            } => {
                map.insert("attachment".into(), json!(attachment));
                map.insert("seq".into(), json!(seq));
                map.insert("data".into(), json!(data));
            }
            TerminalBody::Resize {
                attachment,
                seq,
                cols,
                rows,
                ..
            } => {
                map.insert("attachment".into(), json!(attachment));
                map.insert("seq".into(), json!(seq));
                map.insert("cols".into(), json!(cols));
                map.insert("rows".into(), json!(rows));
            }
            TerminalBody::Close {
                attachment, seq, ..
            } => {
                map.insert("attachment".into(), json!(attachment));
                map.insert("seq".into(), json!(seq));
            }
            TerminalBody::OutputOpenOk {
                reply_to,
                attachment,
                start,
                end,
                ..
            } => {
                map.insert("replyTo".into(), json!(reply_to));
                map.insert("attachment".into(), json!(attachment));
                map.insert("start".into(), json!(start));
                map.insert("end".into(), json!(end));
            }
            TerminalBody::OutputOpenError {
                reply_to, error, ..
            } => {
                map.insert("replyTo".into(), json!(reply_to));
                map.insert("error".into(), json!(error.as_str()));
            }
            TerminalBody::OutputData {
                attachment,
                offset,
                data,
                ..
            } => {
                map.insert("attachment".into(), json!(attachment));
                map.insert("offset".into(), json!(offset));
                map.insert("data".into(), json!(data));
            }
            TerminalBody::OutputGap {
                attachment,
                gap_from,
                gap_to,
                ..
            } => {
                map.insert("attachment".into(), json!(attachment));
                map.insert("gapFrom".into(), json!(gap_from));
                map.insert("gapTo".into(), json!(gap_to));
            }
            TerminalBody::Exit {
                attachment,
                end,
                code,
                signal,
                reason,
                ..
            } => {
                map.insert("attachment".into(), json!(attachment));
                map.insert("end".into(), json!(end));
                map.insert("code".into(), json!(code));
                map.insert("signal".into(), json!(signal));
                map.insert("reason".into(), json!(reason.as_str()));
            }
        }
        map
    }
}

#[derive(Debug, Error)]
pub enum TerminalFrameError {
    #[error("invalid terminal frame: {0}")]
    Invalid(String),
    #[error("terminal frame from non-client device {device}")]
    NonClient { device: String },
    #[error("identity error: {0}")]
    Identity(#[from] IdentityError),
}

const COMMON_TERMINAL_FIELDS: [&str; 9] = [
    "op",
    "ckpt",
    "thread",
    "machine",
    "project",
    "epoch",
    "terminal",
    "instance",
    "expiresAt",
];

fn require_exact_terminal_fields(
    map: &Map<String, Value>,
    extra: &[&str],
) -> Result<(), TerminalFrameError> {
    if map.len() != COMMON_TERMINAL_FIELDS.len() + extra.len() {
        return Err(TerminalFrameError::Invalid("unexpected field count".into()));
    }
    for key in COMMON_TERMINAL_FIELDS.iter().chain(extra.iter()) {
        if !map.contains_key(*key) {
            return Err(TerminalFrameError::Invalid(format!(
                "missing field {key}"
            )));
        }
    }
    Ok(())
}

/// Validates and parses the closed wire schema of `TerminalBody` (`parseTerminalBody`).
pub fn parse_terminal_body(value: &Value) -> Result<TerminalBody, TerminalFrameError> {
    let map = value
        .as_object()
        .ok_or_else(|| TerminalFrameError::Invalid("body must be object".into()))?;
    let invalid = || TerminalFrameError::Invalid("Invalid terminal frame".into());

    let op = map.get("op").and_then(Value::as_str).ok_or_else(invalid)?;
    let thread = map
        .get("thread")
        .and_then(Value::as_str)
        .filter(|s| is_thread_id(s))
        .ok_or_else(invalid)?
        .to_owned();
    let machine = map
        .get("machine")
        .and_then(Value::as_str)
        .filter(|s| is_device_id(s))
        .ok_or_else(invalid)?
        .to_owned();
    let project = map
        .get("project")
        .and_then(Value::as_str)
        .filter(|s| is_project_id(s))
        .ok_or_else(invalid)?
        .to_owned();
    let epoch = map.get("epoch").and_then(is_safe_u64).ok_or_else(invalid)?;
    let expires_at_u64 = map
        .get("expiresAt")
        .and_then(is_safe_u64)
        .ok_or_else(invalid)?;
    let expires_at = i64::try_from(expires_at_u64).map_err(|_| invalid())?;
    let terminal = map
        .get("terminal")
        .and_then(Value::as_str)
        .filter(|s| is_terminal_handle(s))
        .ok_or_else(invalid)?
        .to_owned();
    let instance = map
        .get("instance")
        .and_then(Value::as_str)
        .filter(|s| is_terminal_handle(s))
        .ok_or_else(invalid)?
        .to_owned();

    let binding = TerminalBinding {
        thread,
        machine,
        project,
        epoch,
        terminal,
        instance,
    };

    match op {
        "terminal_open" => {
            if map.contains_key("after") {
                require_exact_terminal_fields(map, &["after"])?;
                let after = map.get("after").and_then(is_safe_u64).ok_or_else(invalid)?;
                Ok(TerminalBody::OpenAttach {
                    binding,
                    expires_at,
                    after,
                })
            } else {
                require_exact_terminal_fields(map, &["cols", "rows"])?;
                let cols = map
                    .get("cols")
                    .and_then(is_valid_dimension)
                    .ok_or_else(invalid)?;
                let rows = map
                    .get("rows")
                    .and_then(is_valid_dimension)
                    .ok_or_else(invalid)?;
                Ok(TerminalBody::OpenCreate {
                    binding,
                    expires_at,
                    cols,
                    rows,
                })
            }
        }
        "terminal_input" => {
            require_exact_terminal_fields(map, &["attachment", "seq", "data"])?;
            let attachment = map
                .get("attachment")
                .and_then(Value::as_str)
                .filter(|s| is_terminal_handle(s))
                .ok_or_else(invalid)?
                .to_owned();
            let seq = map.get("seq").and_then(is_safe_u64).ok_or_else(invalid)?;
            let data = map
                .get("data")
                .and_then(is_valid_byte_chunk)
                .ok_or_else(invalid)?;
            Ok(TerminalBody::Input {
                binding,
                expires_at,
                attachment,
                seq,
                data,
            })
        }
        "terminal_resize" => {
            require_exact_terminal_fields(map, &["attachment", "seq", "cols", "rows"])?;
            let attachment = map
                .get("attachment")
                .and_then(Value::as_str)
                .filter(|s| is_terminal_handle(s))
                .ok_or_else(invalid)?
                .to_owned();
            let seq = map.get("seq").and_then(is_safe_u64).ok_or_else(invalid)?;
            let cols = map
                .get("cols")
                .and_then(is_valid_dimension)
                .ok_or_else(invalid)?;
            let rows = map
                .get("rows")
                .and_then(is_valid_dimension)
                .ok_or_else(invalid)?;
            Ok(TerminalBody::Resize {
                binding,
                expires_at,
                attachment,
                seq,
                cols,
                rows,
            })
        }
        "terminal_close" => {
            require_exact_terminal_fields(map, &["attachment", "seq"])?;
            let attachment = map
                .get("attachment")
                .and_then(Value::as_str)
                .filter(|s| is_terminal_handle(s))
                .ok_or_else(invalid)?
                .to_owned();
            let seq = map.get("seq").and_then(is_safe_u64).ok_or_else(invalid)?;
            Ok(TerminalBody::Close {
                binding,
                expires_at,
                attachment,
                seq,
            })
        }
        "terminal_output" => {
            if map.contains_key("replyTo") {
                let reply_to = map
                    .get("replyTo")
                    .and_then(Value::as_str)
                    .filter(|s| is_terminal_envelope_id(s))
                    .ok_or_else(invalid)?
                    .to_owned();
                if map.contains_key("error") {
                    require_exact_terminal_fields(map, &["replyTo", "error"])?;
                    let error = map
                        .get("error")
                        .and_then(Value::as_str)
                        .and_then(|s| s.parse::<TerminalErrorCode>().ok())
                        .ok_or_else(invalid)?;
                    return Ok(TerminalBody::OutputOpenError {
                        binding,
                        expires_at,
                        reply_to,
                        error,
                    });
                }
                require_exact_terminal_fields(map, &["replyTo", "attachment", "start", "end"])?;
                let attachment = map
                    .get("attachment")
                    .and_then(Value::as_str)
                    .filter(|s| is_terminal_handle(s))
                    .ok_or_else(invalid)?
                    .to_owned();
                let start = map.get("start").and_then(is_safe_u64).ok_or_else(invalid)?;
                let end = map.get("end").and_then(is_safe_u64).ok_or_else(invalid)?;
                if start > end {
                    return Err(invalid());
                }
                return Ok(TerminalBody::OutputOpenOk {
                    binding,
                    expires_at,
                    reply_to,
                    attachment,
                    start,
                    end,
                });
            }
            let attachment = map
                .get("attachment")
                .and_then(Value::as_str)
                .filter(|s| is_terminal_handle(s))
                .ok_or_else(invalid)?
                .to_owned();
            if map.contains_key("offset") {
                require_exact_terminal_fields(map, &["attachment", "offset", "data"])?;
                let offset = map
                    .get("offset")
                    .and_then(is_safe_u64)
                    .ok_or_else(invalid)?;
                let data = map
                    .get("data")
                    .and_then(is_valid_byte_chunk)
                    .ok_or_else(invalid)?;
                Ok(TerminalBody::OutputData {
                    binding,
                    expires_at,
                    attachment,
                    offset,
                    data,
                })
            } else {
                require_exact_terminal_fields(map, &["attachment", "gapFrom", "gapTo"])?;
                let gap_from = map
                    .get("gapFrom")
                    .and_then(is_safe_u64)
                    .ok_or_else(invalid)?;
                let gap_to = map.get("gapTo").and_then(is_safe_u64).ok_or_else(invalid)?;
                if gap_from >= gap_to {
                    return Err(invalid());
                }
                Ok(TerminalBody::OutputGap {
                    binding,
                    expires_at,
                    attachment,
                    gap_from,
                    gap_to,
                })
            }
        }
        "terminal_exit" => {
            require_exact_terminal_fields(
                map,
                &["attachment", "end", "code", "signal", "reason"],
            )?;
            let attachment = map
                .get("attachment")
                .and_then(Value::as_str)
                .filter(|s| is_terminal_handle(s))
                .ok_or_else(invalid)?
                .to_owned();
            let end = map.get("end").and_then(is_safe_u64).ok_or_else(invalid)?;
            let code = match map.get("code").ok_or_else(invalid)? {
                Value::Null => None,
                other => Some(is_safe_u64(other).ok_or_else(invalid)?),
            };
            let signal = match map.get("signal").ok_or_else(invalid)? {
                Value::Null => None,
                Value::String(s) if is_valid_signal_name(s) => Some(s.clone()),
                _ => return Err(invalid()),
            };
            let reason = map
                .get("reason")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<TerminalExitReason>().ok())
                .ok_or_else(invalid)?;
            Ok(TerminalBody::Exit {
                binding,
                expires_at,
                attachment,
                end,
                code,
                signal,
                reason,
            })
        }
        _ => Err(invalid()),
    }
}

fn require_direction(
    body: &TerminalBody,
    from: &str,
    role: DeviceRole,
    to: &str,
) -> Result<(), TerminalFrameError> {
    let expected = if body.is_writer_reply() {
        DeviceRole::Machine
    } else {
        DeviceRole::Client
    };
    if role != expected {
        return Err(TerminalFrameError::Invalid(
            "Invalid terminal sender role".into(),
        ));
    }
    if body.is_writer_reply() && body.binding().machine != from {
        return Err(TerminalFrameError::Invalid(
            "Invalid terminal writer".into(),
        ));
    }
    if from == to {
        return Err(TerminalFrameError::Invalid(
            "Invalid terminal recipient".into(),
        ));
    }
    Ok(())
}

/// Verified & decrypted `device_direct` terminal message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenedTerminalMessage {
    pub id: String,
    pub sender: String,
    pub body: TerminalBody,
}

/// Builds, signs, seals, and wraps a `TerminalBody` into a `device_direct` JSON packet,
/// matching `buildTerminalMessage` in `packages/identity/src/terminal.ts`.
pub fn build_terminal_message(
    list: &DeviceList,
    from: &DeviceIdentity,
    to: &str,
    body: &TerminalBody,
    id: Option<&str>,
) -> Result<(String, String), TerminalFrameError> {
    list.require_open()?;
    let env_id = match id {
        Some(explicit) => {
            if !is_terminal_envelope_id(explicit) {
                return Err(TerminalFrameError::Invalid(
                    "Invalid terminal envelope ID".into(),
                ));
            }
            explicit.to_owned()
        }
        None => terminal_envelope_id(),
    };
    let sender = list.require_active(&from.device, None)?;
    require_direction(body, &from.device, sender.role, to)?;
    let recipient_role = match sender.role {
        DeviceRole::Client => DeviceRole::Machine,
        DeviceRole::Machine => DeviceRole::Client,
    };
    let recipient = list.require_active(to, Some(recipient_role))?;

    let ckpt = list.checkpoint()?;
    let mut map = body.to_wire_map();
    map.insert(
        "ckpt".into(),
        serde_json::to_value(&ckpt)
            .map_err(|e| TerminalFrameError::Invalid(e.to_string()))?,
    );
    let body_val = Value::Object(map);
    // Validate closed wire schema before sealing (matches buildTerminalMessage).
    let _ = parse_terminal_body(&body_val)?;

    let cmd = build_command(
        from,
        to,
        &recipient.box_pub,
        &env_id,
        &body_val,
        None,
        None,
    )
    .map_err(|e| TerminalFrameError::Invalid(e.to_string()))?;

    let packet = json!({
        "v": 0,
        "t": "device_direct",
        "cmd": cmd,
    });
    let text = serde_json::to_string(&packet)
        .map_err(|e| TerminalFrameError::Invalid(e.to_string()))?;
    if text.len() > MAX_DIRECT_BYTES {
        return Err(TerminalFrameError::Invalid(
            "Terminal message too large".into(),
        ));
    }
    Ok((env_id, text))
}

/// Verifies and opens a `device_direct` terminal packet, matching `openTerminalMessage`
/// in `packages/identity/src/terminal.ts`.
pub fn open_terminal_message(
    raw: &Value,
    list: &mut DeviceList,
    me: &DeviceIdentity,
    now_ms: i64,
) -> Result<OpenedTerminalMessage, TerminalFrameError> {
    let map = raw
        .as_object()
        .ok_or_else(|| TerminalFrameError::Invalid("Invalid terminal message".into()))?;
    if map.len() != 3
        || map.get("v").and_then(Value::as_u64) != Some(0)
        || map.get("t").and_then(Value::as_str) != Some("device_direct")
        || !map.contains_key("cmd")
    {
        return Err(TerminalFrameError::Invalid(
            "Invalid terminal message".into(),
        ));
    }
    let serialized_len = serde_json::to_string(raw)
        .map_err(|e| TerminalFrameError::Invalid(e.to_string()))?
        .len();
    if serialized_len > MAX_DIRECT_BYTES {
        return Err(TerminalFrameError::Invalid(
            "Terminal message too large".into(),
        ));
    }

    let cmd = parse_command_envelope(map.get("cmd").unwrap())?;
    if cmd.to != me.device {
        return Err(TerminalFrameError::Invalid(format!(
            "command addressed to {}",
            cmd.to
        )));
    }
    if !is_terminal_envelope_id(&cmd.id) {
        return Err(TerminalFrameError::Invalid(
            "Invalid terminal envelope ID".into(),
        ));
    }
    let sender = list.require_active(&cmd.from, None)?.clone();
    let signed_body: Value = open_command(&cmd, &sender.sign, me)
        .map_err(|e| TerminalFrameError::Invalid(e.to_string()))?;

    let me_info = list.require_active(&me.device, None)?.clone();
    if me_info.role == DeviceRole::Machine && sender.role != DeviceRole::Client {
        return Err(TerminalFrameError::NonClient {
            device: sender.device,
        });
    }

    let body = parse_terminal_body(&signed_body)?;
    require_direction(&body, &sender.device, sender.role, &me.device)?;

    let expected_recipient_role = match sender.role {
        DeviceRole::Client => DeviceRole::Machine,
        DeviceRole::Machine => DeviceRole::Client,
    };
    let _ = list.require_active(&me.device, Some(expected_recipient_role))?;

    let exp = body.expires_at();
    if exp <= now_ms || exp.saturating_sub(now_ms) > TERMINAL_FRAME_MS {
        return Err(TerminalFrameError::Invalid("Expired terminal frame".into()));
    }

    let ckpt_val = signed_body
        .get("ckpt")
        .ok_or_else(|| IdentityError::new("missing_checkpoint", "missing ckpt"))?;
    let ckpt = parse_checkpoint(ckpt_val)?;
    list.accept_checkpoint(&ckpt)?;

    Ok(OpenedTerminalMessage {
        id: cmd.id,
        sender: sender.device,
        body,
    })
}

// ---------------------------------------------------------------------------
// Bounded Monotonic-Offset RingBuffer (matching apps/bosund/src/terminal/ring.ts)
// ---------------------------------------------------------------------------

/// Result of reading from `RingBuffer` at a monotonic byte offset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RingRead {
    /// Cursor is behind the ring's oldest retained byte; `[from, to)` was overwritten.
    Gap { from: u64, to: u64 },
    /// Contiguous bytes starting at `offset` (`offset == requested from`).
    Data { offset: u64, bytes: Vec<u8> },
    /// Cursor is caught up to `end()`.
    Empty,
    /// Cursor is ahead of `end()`.
    InvalidCursor,
}

/// Bounded ring buffer tracking monotonic byte offsets from process start.
///
/// Lazily grows up to `capacity` (default 256 KiB) so tiny sessions allocate minimal RAM,
/// wraps cleanly once full, and zeroizes retained bytes on `clear()` and `Drop`.
#[derive(Debug)]
pub struct RingBuffer {
    buf: Vec<u8>,
    capacity: usize,
    end: u64,
}

impl RingBuffer {
    pub fn new() -> Self {
        Self::with_capacity(TERMINAL_RING_BYTES)
    }

    pub fn with_capacity(capacity: usize) -> Self {
        assert!(capacity > 0, "RingBuffer capacity must be > 0");
        Self {
            buf: Vec::new(),
            capacity,
            end: 0,
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// Monotonic byte offset of the oldest retained byte.
    pub fn start(&self) -> u64 {
        self.end.saturating_sub(self.capacity as u64)
    }

    /// Monotonic total bytes written since start.
    pub fn end(&self) -> u64 {
        self.end
    }

    /// Number of bytes currently retained in the buffer (`<= capacity`).
    pub fn len(&self) -> usize {
        (self.end - self.start()) as usize
    }

    pub fn is_empty(&self) -> bool {
        self.end == 0
    }

    /// Appends `data` to the ring, overwriting oldest bytes if capacity is exceeded.
    pub fn append(&mut self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        let next_end = self.end.saturating_add(data.len() as u64);
        if self.buf.len() < self.capacity && next_end <= self.capacity as u64 {
            self.buf.extend_from_slice(data);
            self.end = next_end;
            return;
        }
        if self.buf.len() < self.capacity {
            self.buf.resize(self.capacity, 0);
        }
        let tail_start = data.len().saturating_sub(self.capacity);
        let tail = &data[tail_start..];
        let write_pos = self.end.saturating_add(tail_start as u64);
        let offset = (write_pos % (self.capacity as u64)) as usize;
        let first = tail.len().min(self.capacity - offset);
        self.buf[offset..offset + first].copy_from_slice(&tail[..first]);
        let rem = tail.len() - first;
        if rem > 0 {
            self.buf[..rem].copy_from_slice(&tail[first..]);
        }
        self.end = next_end;
    }

    /// Reads up to `max_bytes` starting at monotonic offset `from`, distinguishing gaps
    /// and invalid cursors.
    pub fn read_slice(&self, from: u64, max_bytes: usize) -> RingRead {
        if from > self.end {
            return RingRead::InvalidCursor;
        }
        let start = self.start();
        if from < start {
            return RingRead::Gap { from, to: start };
        }
        if from == self.end || max_bytes == 0 {
            return RingRead::Empty;
        }
        let bytes = self.read_unchecked_in_bounds(from, max_bytes);
        RingRead::Data {
            offset: from,
            bytes,
        }
    }

    /// Reads up to `count` retained bytes starting at `from`.
    /// Returns an empty `Vec` if `from < start()` or `from >= end()`.
    pub fn read(&self, from: u64, count: usize) -> Vec<u8> {
        if count == 0 || from < self.start() || from >= self.end {
            return Vec::new();
        }
        self.read_unchecked_in_bounds(from, count)
    }

    fn read_unchecked_in_bounds(&self, from: u64, count: usize) -> Vec<u8> {
        let avail = (self.end - from) as usize;
        let length = count.min(avail);
        let mut out = vec![0u8; length];
        if self.buf.len() < self.capacity {
            let start_idx = from as usize;
            out.copy_from_slice(&self.buf[start_idx..start_idx + length]);
            return out;
        }
        let offset = (from % (self.capacity as u64)) as usize;
        let first = length.min(self.capacity - offset);
        out[..first].copy_from_slice(&self.buf[offset..offset + first]);
        let rem = length - first;
        if rem > 0 {
            out[first..].copy_from_slice(&self.buf[..rem]);
        }
        out
    }

    /// Returns `(start, end, all_retained_bytes)` for snapshot/replay inspection.
    pub fn snapshot(&self) -> (u64, u64, Vec<u8>) {
        let start = self.start();
        let end = self.end;
        let bytes = self.read(start, (end - start) as usize);
        (start, end, bytes)
    }

    /// Zeroizes retained terminal bytes without rewinding the monotonic offset.
    pub fn clear(&mut self) {
        self.buf.fill(0);
    }
}

impl Default for RingBuffer {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for RingBuffer {
    fn drop(&mut self) {
        self.buf.fill(0);
    }
}

// ---------------------------------------------------------------------------
// Directory Verification & Pinning (matching apps/bosund/src/terminal/cwd.ts)
// ---------------------------------------------------------------------------

/// Verified canonical working directory identity pinned by `(device, inode)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalDirectory {
    pub path: PathBuf,
    pub device: u64,
    pub inode: u64,
}

/// Verifies `cwd` is an existing canonical directory inside one of `allowed_roots`
/// (when `allowed_roots` is non-empty) and captures its `(dev, ino)` pin.
pub fn verify_terminal_cwd(
    cwd: &Path,
    allowed_roots: &[PathBuf],
) -> Result<TerminalDirectory, TerminalErrorCode> {
    if !cwd.is_absolute() {
        return Err(TerminalErrorCode::TerminalUnpinned);
    }
    let canonical = fs::canonicalize(cwd).map_err(|_| TerminalErrorCode::TerminalUnpinned)?;
    let meta = fs::metadata(&canonical).map_err(|_| TerminalErrorCode::TerminalUnpinned)?;
    if !meta.is_dir() {
        return Err(TerminalErrorCode::TerminalUnpinned);
    }
    if !allowed_roots.is_empty() {
        let within_root = allowed_roots.iter().any(|root| {
            fs::canonicalize(root)
                .ok()
                .is_some_and(|canon_root| canonical.starts_with(&canon_root))
        });
        if !within_root {
            return Err(TerminalErrorCode::TerminalUnpinned);
        }
    }
    let (device, inode) = stat_dev_ino(&meta);
    Ok(TerminalDirectory {
        path: canonical,
        device,
        inode,
    })
}

/// Rechecks that a previously pinned `TerminalDirectory` still points to the same `(dev, ino)`.
pub fn reverify_terminal_directory(expected: &TerminalDirectory) -> bool {
    let Ok(canonical) = fs::canonicalize(&expected.path) else {
        return false;
    };
    if canonical != expected.path {
        return false;
    }
    let Ok(meta) = fs::metadata(&canonical) else {
        return false;
    };
    if !meta.is_dir() {
        return false;
    }
    let (dev, ino) = stat_dev_ino(&meta);
    dev == expected.device && ino == expected.inode
}

#[cfg(unix)]
fn stat_dev_ino(meta: &fs::Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.dev(), meta.ino())
}

#[cfg(not(unix))]
fn stat_dev_ino(_meta: &fs::Metadata) -> (u64, u64) {
    (0, 0)
}

// ---------------------------------------------------------------------------
// Native Rust PTY Session (Unix libc::openpty + setsid + TIOCSCTTY + AsyncFd)
// ---------------------------------------------------------------------------

#[derive(Debug, Error)]
pub enum PtyError {
    #[error("invalid terminal dimensions: {cols}x{rows}")]
    InvalidSize { cols: u16, rows: u16 },
    #[error("working directory check failed: {0}")]
    InvalidCwd(TerminalErrorCode),
    #[error("login shell unavailable")]
    ShellUnavailable,
    #[error("tokio runtime unavailable for PTY I/O")]
    RuntimeUnavailable,
    #[error("PTY I/O error: {0}")]
    Io(#[from] io::Error),
}

/// Spawn parameters for `PtySession`.
#[derive(Debug, Clone)]
pub struct PtySpawnConfig {
    pub cwd: PathBuf,
    pub allowed_roots: Vec<PathBuf>,
    pub cols: u16,
    pub rows: u16,
    /// Optional explicit executable (defaults to user login shell: `$SHELL` / passwd / `/bin/zsh` / `/bin/sh`).
    pub program: Option<PathBuf>,
    /// Optional explicit arguments (defaults to `["-l"]` when spawning the default login shell).
    pub args: Option<Vec<String>>,
    /// Bounded ring buffer size in bytes (default 256 KiB).
    pub ring_capacity: usize,
    /// Escalation grace interval between `SIGHUP` -> `SIGTERM` -> `SIGKILL`.
    pub signal_grace: Duration,
}

impl PtySpawnConfig {
    pub fn new(cwd: impl Into<PathBuf>, cols: u16, rows: u16) -> Self {
        Self {
            cwd: cwd.into(),
            allowed_roots: Vec::new(),
            cols,
            rows,
            program: None,
            args: None,
            ring_capacity: TERMINAL_RING_BYTES,
            signal_grace: Duration::from_millis(DEFAULT_SIGNAL_GRACE_MS),
        }
    }
}

/// Callback invoked whenever new output bytes arrive from the PTY master fd.
pub type PtyOutputCallback = Arc<dyn Fn(&[u8], u64) + Send + Sync>;
/// Callback invoked once the child process exits and final PTY output has drained.
pub type PtyExitCallback = Arc<dyn Fn(TerminalExit) + Send + Sync>;

#[cfg(unix)]
pub(crate) struct UnixAccountInfo {
    pub(crate) username: String,
    pub(crate) homedir: String,
    pub(crate) shell: String,
}

#[cfg(unix)]
pub(crate) fn unix_account() -> UnixAccountInfo {
    use std::ffi::CStr;

    let mut username = String::new();
    let mut homedir = String::new();
    let mut passwd_shell = String::new();

    let uid = unsafe { libc::geteuid() };
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut buf = vec![0u8; 16 * 1024];
    let mut result: *mut libc::passwd = std::ptr::null_mut();

    let rc = unsafe {
        libc::getpwuid_r(
            uid,
            &mut pwd,
            buf.as_mut_ptr().cast::<libc::c_char>(),
            buf.len(),
            &mut result,
        )
    };
    if rc == 0 && !result.is_null() {
        unsafe {
            if !pwd.pw_name.is_null() {
                username = CStr::from_ptr(pwd.pw_name).to_string_lossy().into_owned();
            }
            if !pwd.pw_dir.is_null() {
                homedir = CStr::from_ptr(pwd.pw_dir).to_string_lossy().into_owned();
            }
            if !pwd.pw_shell.is_null() {
                passwd_shell = CStr::from_ptr(pwd.pw_shell).to_string_lossy().into_owned();
            }
        }
    }

    if username.is_empty() {
        username = env::var("USER").unwrap_or_else(|_| "user".into());
    }
    if homedir.is_empty() {
        homedir = env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    }

    let shell = resolve_login_shell(&passwd_shell);
    UnixAccountInfo {
        username,
        homedir,
        shell,
    }
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    if !path.is_absolute() {
        return false;
    }
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    let Ok(cpath) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    unsafe { libc::access(cpath.as_ptr(), libc::X_OK) == 0 }
}

#[cfg(unix)]
fn resolve_login_shell(passwd_shell: &str) -> String {
    let mut candidates: Vec<PathBuf> = Vec::with_capacity(5);
    if let Ok(env_shell) = env::var("SHELL") {
        if !env_shell.is_empty() {
            candidates.push(PathBuf::from(env_shell));
        }
    }
    if !passwd_shell.is_empty() {
        candidates.push(PathBuf::from(passwd_shell));
    }
    candidates.push(PathBuf::from("/bin/zsh"));
    candidates.push(PathBuf::from("/bin/bash"));
    candidates.push(PathBuf::from("/bin/sh"));

    for candidate in candidates {
        if is_executable_file(&candidate) {
            return candidate.to_string_lossy().into_owned();
        }
    }
    "/bin/sh".to_owned()
}

#[cfg(unix)]
fn scrubbed_terminal_env(account: &UnixAccountInfo, cwd: &Path) -> Vec<(&'static str, String)> {
    vec![
        ("HOME", account.homedir.clone()),
        ("USER", account.username.clone()),
        ("SHELL", account.shell.clone()),
        ("TERM", "xterm-256color".to_owned()),
        ("LANG", "C.UTF-8".to_owned()),
        ("PATH", "/usr/bin:/bin:/usr/sbin:/sbin".to_owned()),
        ("PWD", cwd.to_string_lossy().into_owned()),
    ]
}

#[cfg(unix)]
fn posix_signal_name(sig: i32) -> String {
    match sig {
        libc::SIGHUP => "SIGHUP".into(),
        libc::SIGINT => "SIGINT".into(),
        libc::SIGQUIT => "SIGQUIT".into(),
        libc::SIGILL => "SIGILL".into(),
        libc::SIGTRAP => "SIGTRAP".into(),
        libc::SIGABRT => "SIGABRT".into(),
        libc::SIGBUS => "SIGBUS".into(),
        libc::SIGFPE => "SIGFPE".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGUSR1 => "SIGUSR1".into(),
        libc::SIGSEGV => "SIGSEGV".into(),
        libc::SIGUSR2 => "SIGUSR2".into(),
        libc::SIGPIPE => "SIGPIPE".into(),
        libc::SIGALRM => "SIGALRM".into(),
        libc::SIGTERM => "SIGTERM".into(),
        libc::SIGCHLD => "SIGCHLD".into(),
        libc::SIGCONT => "SIGCONT".into(),
        libc::SIGSTOP => "SIGSTOP".into(),
        libc::SIGTSTP => "SIGTSTP".into(),
        libc::SIGTTIN => "SIGTTIN".into(),
        libc::SIGTTOU => "SIGTTOU".into(),
        libc::SIGURG => "SIGURG".into(),
        libc::SIGXCPU => "SIGXCPU".into(),
        libc::SIGXFSZ => "SIGXFSZ".into(),
        libc::SIGVTALRM => "SIGVTALRM".into(),
        libc::SIGPROF => "SIGPROF".into(),
        libc::SIGWINCH => "SIGWINCH".into(),
        libc::SIGIO => "SIGIO".into(),
        libc::SIGSYS => "SIGSYS".into(),
        other if other > 0 => format!("SIG{other}"),
        _ => "SIGUNKNOWN".into(),
    }
}

#[cfg(unix)]
fn signal_session_group(pid: u32, sig: libc::c_int) {
    let raw_pid = pid as libc::pid_t;
    if raw_pid <= 1 {
        return;
    }
    // Signal both the process group (created via `setsid`) and the leader PID directly.
    unsafe {
        let _ = libc::kill(-raw_pid, sig);
        let _ = libc::kill(raw_pid, sig);
    }
}

/// Native Unix PTY session using `libc::openpty` and Tokio `AsyncFd` non-blocking I/O.
pub struct PtySession {
    pid: u32,
    directory: TerminalDirectory,
    size: Mutex<(u16, u16)>,
    ring: Arc<Mutex<RingBuffer>>,
    #[cfg(unix)]
    master: Arc<tokio::io::unix::AsyncFd<std::os::fd::OwnedFd>>,
    exited_flag: Arc<AtomicBool>,
    close_reason: Arc<Mutex<TerminalExitReason>>,
    exit_rx: watch::Receiver<Option<TerminalExit>>,
    stop_reader_tx: watch::Sender<bool>,
    signal_grace: Duration,
    reader_handle: Mutex<Option<JoinHandle<()>>>,
    waiter_handle: Mutex<Option<JoinHandle<()>>>,
}

impl PtySession {
    /// Opens a PTY, verifies `cwd`, spawns the shell with `setsid` + `TIOCSCTTY` and scrubbed
    /// environment, and starts the non-blocking reader + reaper tasks.
    #[cfg(unix)]
    pub fn spawn(
        config: PtySpawnConfig,
        on_output: Option<PtyOutputCallback>,
        on_exit: Option<PtyExitCallback>,
    ) -> Result<Self, PtyError> {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        use std::os::unix::process::ExitStatusExt;
        use std::process::Stdio;
        use tokio::io::{unix::AsyncFd, Interest};
        use tokio::process::Command;

        if config.cols < MIN_TERMINAL_DIM
            || config.cols > MAX_TERMINAL_DIM
            || config.rows < MIN_TERMINAL_DIM
            || config.rows > MAX_TERMINAL_DIM
        {
            return Err(PtyError::InvalidSize {
                cols: config.cols,
                rows: config.rows,
            });
        }

        let directory =
            verify_terminal_cwd(&config.cwd, &config.allowed_roots).map_err(PtyError::InvalidCwd)?;

        let rt = tokio::runtime::Handle::try_current().map_err(|_| PtyError::RuntimeUnavailable)?;

        let account = unix_account();
        let (program, args) = match config.program {
            Some(prog) => {
                if !is_executable_file(&prog) {
                    return Err(PtyError::ShellUnavailable);
                }
                (prog, config.args.unwrap_or_default())
            }
            None => {
                let shell_path = PathBuf::from(&account.shell);
                if !is_executable_file(&shell_path) {
                    return Err(PtyError::ShellUnavailable);
                }
                (shell_path, config.args.unwrap_or_else(|| vec!["-l".into()]))
            }
        };

        // 1. Open PTY master/slave pair.
        let mut master_raw: libc::c_int = -1;
        let mut slave_raw: libc::c_int = -1;
        let rc = unsafe {
            libc::openpty(
                &mut master_raw,
                &mut slave_raw,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if rc != 0 || master_raw < 0 || slave_raw < 0 {
            return Err(PtyError::Io(io::Error::last_os_error()));
        }
        // SAFETY: Both fds were just allocated by `openpty`; wrapping immediately prevents leaks.
        let master_fd = unsafe { OwnedFd::from_raw_fd(master_raw) };
        let slave_fd = unsafe { OwnedFd::from_raw_fd(slave_raw) };

        // 2. Mark both fds FD_CLOEXEC, set master O_NONBLOCK, and apply initial winsize.
        set_cloexec(master_fd.as_raw_fd())?;
        set_cloexec(slave_fd.as_raw_fd())?;
        set_nonblocking(master_fd.as_raw_fd())?;

        let ws = libc::winsize {
            ws_row: config.rows,
            ws_col: config.cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        if unsafe { libc::ioctl(master_fd.as_raw_fd(), libc::TIOCSWINSZ.into(), &ws) } != 0 {
            return Err(PtyError::Io(io::Error::last_os_error()));
        }

        // 3. Configure child command with scrubbed environment and `setsid` + `TIOCSCTTY`.
        let mut cmd = Command::new(&program);
        cmd.args(&args)
            .current_dir(&directory.path)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for (k, v) in scrubbed_terminal_env(&account, &directory.path) {
            cmd.env(k, v);
        }

        let child_slave_raw = slave_fd.as_raw_fd();
        let child_master_raw = master_fd.as_raw_fd();
        // SAFETY: Only async-signal-safe syscalls are invoked in `pre_exec`.
        unsafe {
            cmd.pre_exec(move || {
                // Restore default signal dispositions (Rust ignores SIGPIPE in parent).
                for sig in [
                    libc::SIGPIPE,
                    libc::SIGHUP,
                    libc::SIGINT,
                    libc::SIGQUIT,
                    libc::SIGTERM,
                    libc::SIGTSTP,
                    libc::SIGTTIN,
                    libc::SIGTTOU,
                ] {
                    libc::signal(sig, libc::SIG_DFL);
                }

                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                if libc::ioctl(child_slave_raw, libc::TIOCSCTTY.into(), 0 as libc::c_int) == -1 {
                    return Err(io::Error::last_os_error());
                }
                for target_fd in [libc::STDIN_FILENO, libc::STDOUT_FILENO, libc::STDERR_FILENO] {
                    if child_slave_raw != target_fd {
                        if libc::dup2(child_slave_raw, target_fd) == -1 {
                            return Err(io::Error::last_os_error());
                        }
                    } else {
                        let flags = libc::fcntl(target_fd, libc::F_GETFD);
                        if flags >= 0 {
                            let _ = libc::fcntl(
                                target_fd,
                                libc::F_SETFD,
                                flags & !libc::FD_CLOEXEC,
                            );
                        }
                    }
                }
                if child_slave_raw > libc::STDERR_FILENO {
                    libc::close(child_slave_raw);
                }
                if child_master_raw > libc::STDERR_FILENO {
                    libc::close(child_master_raw);
                }
                Ok(())
            });
        }

        let mut child = cmd.spawn()?;
        let pid = child.id().unwrap_or(0);
        // Drop parent's copy of slave fd immediately so master sees EOF/EIO when child exits.
        drop(slave_fd);

        // SAFETY: `master_fd` is a valid, open `OwnedFd` whose ownership moves into `AsyncFd`
        // and therefore remains open and unchanged for the entire lifetime of `AsyncFd`.
        let master = Arc::new(
            unsafe {
                AsyncFd::register_with_interest(master_fd, Interest::READABLE | Interest::WRITABLE)
            }
            .map_err(|e| PtyError::Io(e.into()))?,
        );
        let ring = Arc::new(Mutex::new(RingBuffer::with_capacity(
            config.ring_capacity.max(1),
        )));
        let exited_flag = Arc::new(AtomicBool::new(false));
        let close_reason = Arc::new(Mutex::new(TerminalExitReason::Exited));
        let (exit_tx, exit_rx) = watch::channel(None);
        let (stop_reader_tx, mut stop_reader_rx) = watch::channel(false);
        let (reader_done_tx, mut reader_done_rx) = watch::channel(false);

        // 4. Spawn non-blocking PTY master reader task.
        let reader_master = Arc::clone(&master);
        let reader_ring = Arc::clone(&ring);
        let reader_handle = rt.spawn(async move {
            let mut buf = [0u8; TERMINAL_FRAME_BYTES];
            loop {
                let mut guard = tokio::select! {
                    biased;
                    _ = stop_reader_rx.changed() => {
                        if *stop_reader_rx.borrow() {
                            break;
                        }
                        continue;
                    }
                    res = reader_master.readable() => match res {
                        Ok(g) => g,
                        Err(_) => break,
                    },
                };

                let mut eof = false;
                let mut filled = 0usize;
                loop {
                    let n = unsafe {
                        libc::read(
                            reader_master.as_raw_fd(),
                            buf[filled..].as_mut_ptr().cast(),
                            buf.len() - filled,
                        )
                    };
                    if n > 0 {
                        filled += n as usize;
                        if filled >= buf.len() {
                            let chunk = &buf[..filled];
                            let offset = {
                                let mut r = reader_ring.lock().unwrap();
                                let off = r.end();
                                r.append(chunk);
                                off
                            };
                            if let Some(ref cb) = on_output {
                                cb(chunk, offset);
                            }
                            filled = 0;
                        }
                    } else if n == 0 {
                        eof = true;
                        break;
                    } else {
                        let err = io::Error::last_os_error();
                        if err.kind() == io::ErrorKind::Interrupted {
                            continue;
                        }
                        if err.kind() == io::ErrorKind::WouldBlock {
                            guard.clear_ready();
                            break;
                        }
                        // Linux returns EIO when the slave closes; treat as clean EOF.
                        eof = true;
                        break;
                    }
                }
                if filled > 0 {
                    let chunk = &buf[..filled];
                    let offset = {
                        let mut r = reader_ring.lock().unwrap();
                        let off = r.end();
                        r.append(chunk);
                        off
                    };
                    if let Some(ref cb) = on_output {
                        cb(chunk, offset);
                    }
                }
                if eof {
                    break;
                }
            }
            let _ = reader_done_tx.send(true);
        });

        // 5. Spawn dedicated child reaper task (guarantees zero zombies).
        let waiter_exited = Arc::clone(&exited_flag);
        let waiter_reason = Arc::clone(&close_reason);
        let waiter_stop_reader = stop_reader_tx.clone();
        let waiter_handle = rt.spawn(async move {
            let status = child.wait().await;
            waiter_exited.store(true, Ordering::Release);

            // Allow pending master reads up to 150ms to drain before publishing exit.
            if !*reader_done_rx.borrow() {
                let _ = tokio::time::timeout(
                    Duration::from_millis(150),
                    reader_done_rx.wait_for(|done| *done),
                )
                .await;
            }
            let _ = waiter_stop_reader.send(true);

            let (code, signal) = match status {
                Ok(st) => {
                    if let Some(sig) = st.signal() {
                        (None, Some(posix_signal_name(sig)))
                    } else {
                        let code = st.code().and_then(|c| u64::try_from(c).ok());
                        (code, None)
                    }
                }
                Err(_) => (None, None),
            };
            let reason = *waiter_reason.lock().unwrap();
            let exit = TerminalExit {
                code,
                signal,
                reason,
            };
            let _ = exit_tx.send(Some(exit.clone()));
            if let Some(cb) = on_exit {
                cb(exit);
            }
        });

        Ok(Self {
            pid,
            directory,
            size: Mutex::new((config.cols, config.rows)),
            ring,
            master,
            exited_flag,
            close_reason,
            exit_rx,
            stop_reader_tx,
            signal_grace: config.signal_grace,
            reader_handle: Mutex::new(Some(reader_handle)),
            waiter_handle: Mutex::new(Some(waiter_handle)),
        })
    }

    #[cfg(not(unix))]
    pub fn spawn(
        _config: PtySpawnConfig,
        _on_output: Option<PtyOutputCallback>,
        _on_exit: Option<PtyExitCallback>,
    ) -> Result<Self, PtyError> {
        Err(PtyError::Io(io::Error::new(
            io::ErrorKind::Unsupported,
            "native PTY requires Unix",
        )))
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn cwd(&self) -> &TerminalDirectory {
        &self.directory
    }

    pub fn size(&self) -> (u16, u16) {
        *self.size.lock().unwrap()
    }

    pub fn is_exited(&self) -> bool {
        self.exited_flag.load(Ordering::Acquire)
    }

    pub fn exit_status(&self) -> Option<TerminalExit> {
        self.exit_rx.borrow().clone()
    }

    pub fn ring_range(&self) -> (u64, u64) {
        let r = self.ring.lock().unwrap();
        (r.start(), r.end())
    }

    pub fn read_ring(&self, from: u64, max_bytes: usize) -> RingRead {
        let r = self.ring.lock().unwrap();
        r.read_slice(from, max_bytes)
    }

    pub fn snapshot_ring(&self) -> (u64, u64, Vec<u8>) {
        let r = self.ring.lock().unwrap();
        r.snapshot()
    }

    pub fn clear_ring(&self) {
        self.ring.lock().unwrap().clear();
    }

    /// Writes input bytes to the PTY master fd (non-blocking with brief `poll` retry for bursts).
    #[cfg(unix)]
    pub fn write_input(&self, data: &[u8]) -> io::Result<usize> {
        use std::os::fd::AsRawFd;

        if self.is_exited() {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "PTY session exited",
            ));
        }
        if data.is_empty() {
            return Ok(0);
        }
        if data.len() > TERMINAL_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "terminal input exceeds TERMINAL_FRAME_BYTES",
            ));
        }
        let fd = self.master.as_raw_fd();
        let mut written = 0usize;
        let mut polls = 0u32;
        while written < data.len() {
            let chunk = &data[written..];
            let n = unsafe { libc::write(fd, chunk.as_ptr().cast(), chunk.len()) };
            if n > 0 {
                written += n as usize;
                continue;
            }
            if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "PTY master write returned 0",
                ));
            }
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            if err.kind() == io::ErrorKind::WouldBlock {
                if polls >= 5 {
                    return if written > 0 {
                        Ok(written)
                    } else {
                        Err(err)
                    };
                }
                polls += 1;
                let mut pfd = libc::pollfd {
                    fd,
                    events: libc::POLLOUT,
                    revents: 0,
                };
                let prc = unsafe { libc::poll(&mut pfd, 1, 20) };
                if prc <= 0 {
                    return if written > 0 {
                        Ok(written)
                    } else {
                        Err(io::Error::new(
                            io::ErrorKind::WouldBlock,
                            "PTY input buffer full",
                        ))
                    };
                }
                continue;
            }
            return Err(err);
        }
        Ok(written)
    }

    #[cfg(not(unix))]
    pub fn write_input(&self, _data: &[u8]) -> io::Result<usize> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "native PTY requires Unix",
        ))
    }

    /// Truly async non-blocking write to the PTY master fd via Tokio `AsyncFd::writable`.
    #[cfg(unix)]
    pub async fn write_input_async(&self, data: &[u8]) -> io::Result<usize> {
        use std::os::fd::AsRawFd;

        if self.is_exited() {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "PTY session exited",
            ));
        }
        if data.is_empty() {
            return Ok(0);
        }
        if data.len() > TERMINAL_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "terminal input exceeds TERMINAL_FRAME_BYTES",
            ));
        }
        let mut written = 0usize;
        while written < data.len() {
            let mut guard = tokio::time::timeout(
                Duration::from_millis(250),
                self.master.writable(),
            )
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::WouldBlock, "PTY write timed out"))??;

            let chunk = &data[written..];
            let n = unsafe {
                libc::write(
                    self.master.as_raw_fd(),
                    chunk.as_ptr().cast(),
                    chunk.len(),
                )
            };
            if n > 0 {
                written += n as usize;
            } else if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "PTY master write returned 0",
                ));
            } else {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                if err.kind() == io::ErrorKind::WouldBlock {
                    guard.clear_ready();
                    continue;
                }
                return Err(err);
            }
        }
        Ok(written)
    }

    #[cfg(not(unix))]
    pub async fn write_input_async(&self, _data: &[u8]) -> io::Result<usize> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "native PTY requires Unix",
        ))
    }

    /// Resizes the PTY via `libc::ioctl(fd, TIOCSWINSZ, &ws)` (delivers `SIGWINCH` to child).
    #[cfg(unix)]
    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        use std::os::fd::AsRawFd;

        if cols < MIN_TERMINAL_DIM
            || cols > MAX_TERMINAL_DIM
            || rows < MIN_TERMINAL_DIM
            || rows > MAX_TERMINAL_DIM
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "terminal dimensions out of bounds (1..=500)",
            ));
        }
        if self.is_exited() {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "PTY session exited",
            ));
        }
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        if unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ.into(), &ws) } != 0 {
            return Err(io::Error::last_os_error());
        }
        *self.size.lock().unwrap() = (cols, rows);
        Ok(())
    }

    #[cfg(not(unix))]
    pub fn resize(&self, _cols: u16, _rows: u16) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "native PTY requires Unix",
        ))
    }

    /// Awaits natural or signaled exit and returns the final `TerminalExit`.
    pub async fn wait_exit(&self) -> TerminalExit {
        if let Some(exit) = self.exit_rx.borrow().clone() {
            return exit;
        }
        let mut rx = self.exit_rx.clone();
        while rx.changed().await.is_ok() {
            if let Some(exit) = rx.borrow().clone() {
                return exit;
            }
        }
        self.exit_rx
            .borrow()
            .clone()
            .unwrap_or(TerminalExit {
                code: None,
                signal: None,
                reason: *self.close_reason.lock().unwrap(),
            })
    }

    /// Cleanly terminates the PTY (`SIGHUP` -> `SIGTERM` -> `SIGKILL`) and waits for full reap.
    pub async fn close(&self) -> TerminalExit {
        self.close_with_reason(TerminalExitReason::Closed).await
    }

    /// Cleanly terminates the PTY with an explicit wire `TerminalExitReason` and reaps the child.
    #[cfg(unix)]
    pub async fn close_with_reason(&self, reason: TerminalExitReason) -> TerminalExit {
        {
            let mut r = self.close_reason.lock().unwrap();
            if *r == TerminalExitReason::Exited && !self.is_exited() {
                *r = reason;
            }
        }

        if !self.is_exited() {
            let mut rx = self.exit_rx.clone();
            let stages = [libc::SIGHUP, libc::SIGTERM, libc::SIGKILL];
            for (idx, sig) in stages.iter().enumerate() {
                if self.is_exited() {
                    break;
                }
                signal_session_group(self.pid, *sig);
                if idx + 1 < stages.len() {
                    let _ = tokio::time::timeout(
                        self.signal_grace,
                        rx.wait_for(|val| val.is_some()),
                    )
                    .await;
                } else {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        rx.wait_for(|val| val.is_some()),
                    )
                    .await;
                }
            }
        }

        let _ = self.stop_reader_tx.send(true);
        let waiter = self.waiter_handle.lock().unwrap().take();
        if let Some(handle) = waiter {
            let _ = handle.await;
        }
        let reader = self.reader_handle.lock().unwrap().take();
        if let Some(handle) = reader {
            handle.abort();
            let _ = handle.await;
        }

        self.exit_rx
            .borrow()
            .clone()
            .unwrap_or(TerminalExit {
                code: None,
                signal: None,
                reason,
            })
    }

    #[cfg(not(unix))]
    pub async fn close_with_reason(&self, reason: TerminalExitReason) -> TerminalExit {
        TerminalExit {
            code: None,
            signal: None,
            reason,
        }
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        let _ = self.stop_reader_tx.send(true);
        #[cfg(unix)]
        if !self.is_exited() && self.pid > 1 {
            signal_session_group(self.pid, libc::SIGKILL);
        }
        if let Some(handle) = self.reader_handle.lock().unwrap().take() {
            handle.abort();
        }
        // Keep waiter_handle detached if not yet awaited so Tokio finishes `child.wait()`
        // and reaps the killed process cleanly with zero zombies.
    }
}

#[cfg(unix)]
fn set_cloexec(fd: libc::c_int) -> io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(unix)]
fn set_nonblocking(fd: libc::c_int) -> io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Token-Bucket Rate Limiter (matching apps/bosund/src/terminal/service.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RateBucket {
    per_second: f64,
    available: f64,
    at_ms: i64,
}

impl RateBucket {
    fn new(per_second: f64, now_ms: i64) -> Self {
        Self {
            per_second,
            available: per_second,
            at_ms: now_ms,
        }
    }

    fn budget(&mut self, now_ms: i64) -> usize {
        if now_ms > self.at_ms {
            let elapsed_s = (now_ms - self.at_ms) as f64 / 1000.0;
            self.available = (self.available + elapsed_s * self.per_second).min(self.per_second);
            self.at_ms = now_ms;
        }
        self.available.floor().max(0.0) as usize
    }

    fn take(&mut self, amount: usize, now_ms: i64) -> bool {
        if self.budget(now_ms) < amount {
            return false;
        }
        self.available -= amount as f64;
        true
    }
}

#[derive(Debug, Clone)]
struct ClientRateState {
    frames: RateBucket,
    bytes: RateBucket,
    last_ms: i64,
}

// ---------------------------------------------------------------------------
// TerminalManager (Lazy, Zero-Idle-Memory Direct-Frame Terminal Service)
// ---------------------------------------------------------------------------

/// Signed `device_direct` frame ready to transmit to a peer device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalOutboundFrame {
    pub to_device: String,
    pub envelope_id: String,
    pub expires_at: i64,
    pub json: String,
}

/// Sink invoked whenever `TerminalManager` emits an encrypted `device_direct` terminal frame.
pub type TerminalFrameSink = Arc<dyn Fn(TerminalOutboundFrame) -> bool + Send + Sync>;

/// Result of resolving a thread/project binding to a verified working directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalCwdResolution {
    Ready(TerminalDirectory),
    Error(TerminalErrorCode),
}

/// Resolves a signed `TerminalBinding` to a verified project directory (or rejection code).
pub trait TerminalCwdResolver: Send + Sync {
    fn resolve(&self, binding: &TerminalBinding, verify_header: bool) -> TerminalCwdResolution;
}

/// Simple project-map implementation of `TerminalCwdResolver` for wiring & tests.
#[derive(Debug, Clone, Default)]
pub struct StaticProjectResolver {
    projects: HashMap<String, PathBuf>,
    allowed_roots: Vec<PathBuf>,
}

impl StaticProjectResolver {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(mut self, project_id: impl Into<String>, path: impl Into<PathBuf>) -> Self {
        let p = path.into();
        self.allowed_roots.push(p.clone());
        self.projects.insert(project_id.into(), p);
        self
    }

    pub fn with_allowed_root(mut self, root: impl Into<PathBuf>) -> Self {
        self.allowed_roots.push(root.into());
        self
    }
}

impl TerminalCwdResolver for StaticProjectResolver {
    fn resolve(&self, binding: &TerminalBinding, _verify_header: bool) -> TerminalCwdResolution {
        let Some(path) = self.projects.get(&binding.project) else {
            return TerminalCwdResolution::Error(TerminalErrorCode::UnknownProject);
        };
        match verify_terminal_cwd(path, &self.allowed_roots) {
            Ok(dir) => TerminalCwdResolution::Ready(dir),
            Err(code) => TerminalCwdResolution::Error(code),
        }
    }
}

/// Configuration for `TerminalManager`.
#[derive(Debug, Clone)]
pub struct TerminalManagerConfig {
    pub max_terminals: usize,
    pub max_client_terminals: usize,
    pub ring_capacity: usize,
    pub idle_timeout_ms: i64,
    pub detach_timeout_ms: i64,
    pub lifetime_ms: i64,
    pub retain_ms: i64,
    pub signal_grace: Duration,
    pub reap_poll_interval: Duration,
    pub allowed_roots: Vec<PathBuf>,
    /// Optional shell override for deterministic tests; `None` spawns the user's login shell.
    pub shell_override: Option<(PathBuf, Vec<String>)>,
}

impl Default for TerminalManagerConfig {
    fn default() -> Self {
        Self {
            max_terminals: DEFAULT_MAX_TERMINALS,
            max_client_terminals: DEFAULT_MAX_CLIENT_TERMINALS,
            ring_capacity: TERMINAL_RING_BYTES,
            idle_timeout_ms: DEFAULT_IDLE_TIMEOUT_MS,
            detach_timeout_ms: DEFAULT_DETACH_TIMEOUT_MS,
            lifetime_ms: DEFAULT_LIFETIME_MS,
            retain_ms: DEFAULT_RETAIN_MS,
            signal_grace: Duration::from_millis(DEFAULT_SIGNAL_GRACE_MS),
            reap_poll_interval: Duration::from_millis(DEFAULT_REAP_POLL_MS),
            allowed_roots: Vec::new(),
            shell_override: None,
        }
    }
}

/// Summary metadata of a managed terminal session for `list_sessions()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub terminal: String,
    pub thread: String,
    pub project: String,
    pub owner: String,
    pub cwd: PathBuf,
    pub cols: u16,
    pub rows: u16,
    pub ring_start: u64,
    pub ring_end: u64,
    pub attached: bool,
    pub attachment: Option<String>,
    pub exited: bool,
    pub exit: Option<TerminalExit>,
    pub created_at_ms: i64,
    pub last_input_at_ms: i64,
}

/// Snapshot of a terminal's scrollback ring and optional exit status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalOutputSnapshot {
    pub start: u64,
    pub end: u64,
    pub read: RingRead,
    pub exit: Option<TerminalExit>,
}

struct AttachmentState {
    id: String,
    seq: u64,
    cursor: u64,
    frames: RateBucket,
    bytes: RateBucket,
    ready: bool,
    exit_sent: bool,
    flush_scheduled: bool,
}

struct SessionState {
    last_input_at_ms: i64,
    detached_at_ms: Option<i64>,
    retain_until_ms: Option<i64>,
    closing: bool,
    discarded: bool,
    exit: Option<TerminalExit>,
    attachment: Option<AttachmentState>,
}

struct ManagedSession {
    binding: TerminalBinding,
    owner: String,
    directory: TerminalDirectory,
    machine_fence: u64,
    veto_fence: u64,
    created_at_ms: i64,
    state: Mutex<SessionState>,
    pty: OnceLock<PtySession>,
}

impl ManagedSession {
    fn pty(&self) -> Option<&PtySession> {
        self.pty.get()
    }
}

struct TerminalManagerInner {
    config: TerminalManagerConfig,
    identity: DeviceIdentity,
    device_list: Arc<Mutex<DeviceList>>,
    policy: Mutex<TerminalPolicyState>,
    sink: TerminalFrameSink,
    sessions: Mutex<HashMap<String, Arc<ManagedSession>>>,
    open_ids: Mutex<HashMap<String, i64>>,
    saturated_until: Mutex<i64>,
    ingress_rates: Mutex<HashMap<String, ClientRateState>>,
    reaper_running: AtomicBool,
    stopping: AtomicBool,
}

/// Lazy, in-process native PTY terminal manager.
///
/// Allocates zero PTYs, zero ring buffers, and zero background tasks until the first
/// authorized `terminal_open` request arrives, and returns to zero tasks when all
/// sessions close.
#[derive(Clone)]
pub struct TerminalManager {
    inner: Arc<TerminalManagerInner>,
}

impl TerminalManager {
    pub fn new(
        config: TerminalManagerConfig,
        identity: DeviceIdentity,
        device_list: Arc<Mutex<DeviceList>>,
        policy: TerminalPolicyState,
        sink: TerminalFrameSink,
    ) -> Self {
        Self {
            inner: Arc::new(TerminalManagerInner {
                config,
                identity,
                device_list,
                policy: Mutex::new(policy),
                sink,
                sessions: Mutex::new(HashMap::new()),
                open_ids: Mutex::new(HashMap::new()),
                saturated_until: Mutex::new(0),
                ingress_rates: Mutex::new(HashMap::new()),
                reaper_running: AtomicBool::new(false),
                stopping: AtomicBool::new(false),
            }),
        }
    }

    /// Number of currently tracked (active + retained) terminal sessions. Zero when idle.
    pub fn active_count(&self) -> usize {
        self.inner.sessions.lock().unwrap().len()
    }

    pub fn has_thread(&self, thread_id: &str) -> bool {
        self.inner
            .sessions
            .lock()
            .unwrap()
            .values()
            .any(|s| s.binding.thread == thread_id)
    }

    pub fn project_busy(&self, project_id: &str) -> bool {
        self.inner.sessions.lock().unwrap().values().any(|s| {
            s.binding.project == project_id && s.state.lock().unwrap().retain_until_ms.is_none()
        })
    }

    pub fn instance_id(&self) -> Option<String> {
        let mut policy = self.inner.policy.lock().unwrap();
        let _ = policy.reload();
        policy.instance_id().map(str::to_owned)
    }

    pub fn policy_snapshot(&self) -> TerminalPolicySnapshot {
        let mut policy = self.inner.policy.lock().unwrap();
        let _ = policy.reload();
        policy.policy_snapshot()
    }

    pub fn policy_snapshot_json(&self) -> Value {
        self.policy_snapshot().to_json_value()
    }

    /// Applies `terminal_policy_set` and immediately drops any invalidated sessions.
    pub fn handle_terminal_policy_set(
        &self,
        body: &Value,
    ) -> Result<TerminalPolicySnapshot, &'static str> {
        self.handle_terminal_policy_set_at(body, Utc::now().timestamp_millis())
    }

    /// Applies `terminal_policy_set` at an explicit timestamp (ms) and rechecks sessions.
    pub fn handle_terminal_policy_set_at(
        &self,
        body: &Value,
        now_ms: i64,
    ) -> Result<TerminalPolicySnapshot, &'static str> {
        let snap = {
            let mut policy = self.inner.policy.lock().unwrap();
            policy.handle_terminal_policy_set_at(body, now_ms)?
        };
        self.recheck_policy();
        Ok(snap)
    }

    pub fn set_local_override(
        &self,
        override_mode: Option<TerminalPolicyMode>,
    ) -> Result<TerminalPolicySnapshot, &'static str> {
        let snap = {
            let mut policy = self.inner.policy.lock().unwrap();
            policy.set_local_override(override_mode)?
        };
        self.recheck_policy();
        Ok(snap)
    }

    pub fn set_veto(
        &self,
        project: &str,
        device: &str,
        active: bool,
    ) -> Result<(), &'static str> {
        {
            let mut policy = self.inner.policy.lock().unwrap();
            policy.set_veto(project, device, active)?;
        }
        self.recheck_policy();
        Ok(())
    }

    /// Verifies that `cwd` is an existing canonical directory inside configured allowed roots.
    pub fn verify_cwd(&self, cwd: &Path) -> Result<TerminalDirectory, TerminalErrorCode> {
        verify_terminal_cwd(cwd, &self.inner.config.allowed_roots)
    }

    /// Lists all active and retained terminal sessions.
    pub fn list_sessions(&self) -> Vec<TerminalSessionInfo> {
        let sessions: Vec<Arc<ManagedSession>> = self
            .inner
            .sessions
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        let mut out = Vec::with_capacity(sessions.len());
        for s in sessions {
            let (cols, rows, ring_start, ring_end) = match s.pty() {
                Some(pty) => {
                    let (c, r) = pty.size();
                    let (start, end) = pty.ring_range();
                    (c, r, start, end)
                }
                None => (0, 0, 0, 0),
            };
            let st = s.state.lock().unwrap();
            out.push(TerminalSessionInfo {
                terminal: s.binding.terminal.clone(),
                thread: s.binding.thread.clone(),
                project: s.binding.project.clone(),
                owner: s.owner.clone(),
                cwd: s.directory.path.clone(),
                cols,
                rows,
                ring_start,
                ring_end,
                attached: st.attachment.is_some(),
                attachment: st.attachment.as_ref().map(|a| a.id.clone()),
                exited: st.exit.is_some(),
                exit: st.exit.clone(),
                created_at_ms: s.created_at_ms,
                last_input_at_ms: st.last_input_at_ms,
            });
        }
        out
    }

    /// Captures an output snapshot from a session's ring buffer starting at byte offset `after`.
    pub fn snapshot_output(&self, terminal_id: &str, after: u64) -> Option<TerminalOutputSnapshot> {
        let session = self.inner.sessions.lock().unwrap().get(terminal_id)?.clone();
        let pty = session.pty()?;
        let (start, end) = pty.ring_range();
        let read = pty.read_ring(after, TERMINAL_RING_BYTES);
        let exit = session.state.lock().unwrap().exit.clone();
        Some(TerminalOutputSnapshot {
            start,
            end,
            read,
            exit,
        })
    }

    /// Handles an incoming raw `device_direct` JSON message using the current wall clock.
    pub async fn handle_direct_frame(
        &self,
        raw: &Value,
        resolver: &dyn TerminalCwdResolver,
    ) -> Result<(), TerminalFrameError> {
        self.handle_direct_frame_at(raw, resolver, Utc::now().timestamp_millis())
            .await
    }

    /// Handles an incoming raw `device_direct` JSON message at an explicit timestamp (ms).
    pub async fn handle_direct_frame_at(
        &self,
        raw: &Value,
        resolver: &dyn TerminalCwdResolver,
        now_ms: i64,
    ) -> Result<(), TerminalFrameError> {
        if self.inner.stopping.load(Ordering::Acquire) {
            return Ok(());
        }
        let opened = {
            let mut list = self.inner.device_list.lock().unwrap();
            open_terminal_message(raw, &mut list, &self.inner.identity, now_ms)?
        };
        let OpenedTerminalMessage { id, sender, body } = opened;
        if body.is_writer_reply() || body.binding().machine != self.inner.identity.device {
            return Ok(());
        }

        match body {
            TerminalBody::OpenCreate {
                binding,
                expires_at,
                cols,
                rows,
            } => {
                if !self.inner.record_open_id(&sender, &id, expires_at, now_ms) {
                    return Ok(());
                }
                if !self.inner.admit_ingress(&sender, now_ms, 0) {
                    self.peer_offline(&sender);
                    self.inner
                        .send_error(&sender, &id, &binding, TerminalErrorCode::Busy, now_ms);
                    return Ok(());
                }
                self.inner
                    .handle_open_create(
                        &sender, &id, binding, expires_at, cols, rows, resolver, now_ms,
                    )
                    .await;
            }
            TerminalBody::OpenAttach {
                binding,
                expires_at,
                after,
            } => {
                if !self.inner.record_open_id(&sender, &id, expires_at, now_ms) {
                    return Ok(());
                }
                if !self.inner.admit_ingress(&sender, now_ms, 0) {
                    self.peer_offline(&sender);
                    self.inner
                        .send_error(&sender, &id, &binding, TerminalErrorCode::Busy, now_ms);
                    return Ok(());
                }
                self.inner
                    .handle_open_attach(&sender, &id, binding, expires_at, after, resolver, now_ms);
            }
            TerminalBody::Input {
                binding,
                expires_at,
                attachment,
                seq,
                data,
            } => {
                let Ok(bytes) = from_b64u(&data) else {
                    return Ok(());
                };
                if !self.inner.admit_ingress(&sender, now_ms, bytes.len()) {
                    self.peer_offline(&sender);
                    return Ok(());
                }
                self.inner
                    .handle_input(
                        &sender, &binding, expires_at, &attachment, seq, &bytes, now_ms,
                    )
                    .await;
            }
            TerminalBody::Resize {
                binding,
                expires_at,
                attachment,
                seq,
                cols,
                rows,
            } => {
                if !self.inner.admit_ingress(&sender, now_ms, 0) {
                    self.peer_offline(&sender);
                    return Ok(());
                }
                self.inner.handle_resize(
                    &sender, &binding, expires_at, &attachment, seq, cols, rows, now_ms,
                );
            }
            TerminalBody::Close {
                binding,
                expires_at,
                attachment,
                seq,
            } => {
                if !self.inner.admit_ingress(&sender, now_ms, 0) {
                    self.peer_offline(&sender);
                    return Ok(());
                }
                self.inner
                    .handle_close(&sender, &binding, expires_at, &attachment, seq, now_ms);
            }
            _ => {}
        }
        Ok(())
    }

    /// Detaches all sessions owned by a peer that went offline.
    pub fn peer_offline(&self, device_id: &str) {
        let now_ms = Utc::now().timestamp_millis();
        let sessions: Vec<Arc<ManagedSession>> = self
            .inner
            .sessions
            .lock()
            .unwrap()
            .values()
            .filter(|s| s.owner == device_id)
            .cloned()
            .collect();
        for s in sessions {
            self.inner.detach_session(&s, now_ms);
        }
    }

    /// Detaches every active terminal attachment without killing the PTYs.
    pub fn detach_all(&self) {
        let now_ms = Utc::now().timestamp_millis();
        let sessions: Vec<Arc<ManagedSession>> = self
            .inner
            .sessions
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        for s in sessions {
            self.inner.detach_session(&s, now_ms);
        }
    }

    /// Drops and terminates terminals for a lost direct route (all peers if `device_id` is `None`).
    pub fn close_for_route_loss(&self, device_id: Option<&str>) -> usize {
        let to_drop: Vec<Arc<ManagedSession>> = {
            let mut map = self.inner.sessions.lock().unwrap();
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, s)| device_id.is_none_or(|d| s.owner == d))
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        };
        let count = to_drop.len();
        for s in to_drop {
            self.inner.drop_detached_session(s, TerminalExitReason::Closed);
        }
        count
    }

    /// Rechecks policy, vetoes, fences, and active client membership across all live sessions.
    pub fn recheck_policy(&self) -> usize {
        self.drop_sessions(|session| self.inner.session_auth_error(session).is_some())
    }

    /// Ends the sessions of a project that is no longer registered.
    pub fn drop_project(&self, project: &str) -> usize {
        self.drop_sessions(|session| session.binding.project == project)
    }

    fn drop_sessions(&self, ended: impl Fn(&ManagedSession) -> bool) -> usize {
        let sessions: Vec<Arc<ManagedSession>> = self
            .inner
            .sessions
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        let mut dropped = 0usize;
        for s in sessions {
            if ended(&s)
                && self.inner.remove_session(&s.binding.terminal).is_some()
            {
                self.inner.drop_detached_session(s, TerminalExitReason::Closed);
                dropped += 1;
            }
        }
        dropped
    }

    /// Reaps idle, detached-expired, lifetime-expired, and retention-expired sessions,
    /// and prunes expired open dedup IDs and stale ingress rate limiters.
    pub fn reap_idle(&self, now_ms: i64) -> usize {
        self.inner.prune_caches(now_ms);
        let sessions: Vec<Arc<ManagedSession>> = self
            .inner
            .sessions
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        let mut reaped = 0usize;
        for s in sessions {
            enum Action {
                None,
                DropRetained,
                Close(TerminalExitReason),
            }
            let action = {
                let mut st = s.state.lock().unwrap();
                if let Some(retain_until) = st.retain_until_ms {
                    if now_ms >= retain_until {
                        st.discarded = true;
                        Action::DropRetained
                    } else {
                        Action::None
                    }
                } else if st.closing || st.discarded {
                    Action::None
                } else {
                    let lifetime_expired =
                        now_ms >= s.created_at_ms.saturating_add(self.inner.config.lifetime_ms);
                    let detach_expired = st.detached_at_ms.is_some_and(|d| {
                        now_ms >= d.saturating_add(self.inner.config.detach_timeout_ms)
                    });
                    let idle_expired =
                        now_ms >= st.last_input_at_ms.saturating_add(self.inner.config.idle_timeout_ms);
                    if lifetime_expired || detach_expired {
                        st.closing = true;
                        Action::Close(TerminalExitReason::Expired)
                    } else if idle_expired {
                        st.closing = true;
                        Action::Close(TerminalExitReason::Idle)
                    } else {
                        Action::None
                    }
                }
            };

            match action {
                Action::None => {}
                Action::DropRetained => {
                    if self.inner.remove_session(&s.binding.terminal).is_some() {
                        if let Some(pty) = s.pty() {
                            pty.clear_ring();
                        }
                        reaped += 1;
                    }
                }
                Action::Close(reason) => {
                    reaped += 1;
                    if let Ok(rt) = tokio::runtime::Handle::try_current() {
                        let session = Arc::clone(&s);
                        rt.spawn(async move {
                            if let Some(pty) = session.pty() {
                                let _ = pty.close_with_reason(reason).await;
                            }
                        });
                    } else if self.inner.remove_session(&s.binding.terminal).is_some() {
                        self.inner.drop_detached_session(s, reason);
                    }
                }
            }
        }
        reaped
    }

    /// Cleanly closes and reaps every active PTY session before daemon shutdown.
    pub async fn shutdown_all(&self) {
        self.inner.stopping.store(true, Ordering::Release);
        let sessions: Vec<Arc<ManagedSession>> = {
            let mut map = self.inner.sessions.lock().unwrap();
            map.drain().map(|(_, s)| s).collect()
        };
        for s in sessions {
            {
                let mut st = s.state.lock().unwrap();
                st.discarded = true;
                st.attachment = None;
            }
            if let Some(pty) = s.pty() {
                pty.clear_ring();
                let _ = pty.close_with_reason(TerminalExitReason::Closed).await;
            }
        }
        self.inner.open_ids.lock().unwrap().clear();
        self.inner.ingress_rates.lock().unwrap().clear();
    }
}

impl TerminalManagerInner {
    fn is_active_client(&self, device: &str) -> bool {
        let list = self.device_list.lock().unwrap();
        !list.frozen()
            && list.is_active(&self.identity.device)
            && list.is_active(device)
            && list.get(device).is_some_and(|d| d.role == DeviceRole::Client)
    }

    fn record_open_id(&self, sender: &str, id: &str, expires_at: i64, now_ms: i64) -> bool {
        let key = format!("{sender}/{id}");
        let mut open_ids = self.open_ids.lock().unwrap();
        if open_ids.contains_key(&key) {
            return false;
        }
        let mut sat = self.saturated_until.lock().unwrap();
        if now_ms < *sat || open_ids.len() >= MAX_RECENT_OPENS {
            *sat = (*sat).max(expires_at);
            return false;
        }
        open_ids.insert(key, expires_at);
        true
    }

    fn admit_ingress(&self, sender: &str, now_ms: i64, bytes: usize) -> bool {
        let mut rates = self.ingress_rates.lock().unwrap();
        let entry = rates
            .entry(sender.to_owned())
            .or_insert_with(|| ClientRateState {
                frames: RateBucket::new(INGRESS_FRAMES_PER_SEC, now_ms),
                bytes: RateBucket::new(INGRESS_BYTES_PER_SEC, now_ms),
                last_ms: now_ms,
            });
        entry.last_ms = now_ms;
        entry.frames.take(1, now_ms) && entry.bytes.take(bytes, now_ms)
    }

    fn prune_caches(&self, now_ms: i64) {
        self.open_ids
            .lock()
            .unwrap()
            .retain(|_, &mut exp| now_ms < exp);
        self.ingress_rates
            .lock()
            .unwrap()
            .retain(|_, r| now_ms < r.last_ms.saturating_add(TERMINAL_FRAME_MS));
    }

    fn session_auth_error(&self, session: &ManagedSession) -> Option<TerminalErrorCode> {
        if self.stopping.load(Ordering::Acquire) || !self.is_active_client(&session.owner) {
            return Some(TerminalErrorCode::Denied);
        }
        let mut policy = self.policy.lock().unwrap();
        if !policy.reload() {
            return Some(TerminalErrorCode::Unavailable);
        }
        if !policy.is_enabled() {
            return Some(TerminalErrorCode::TerminalDisabled);
        }
        if policy.is_vetoed(&session.binding.project, &session.owner) {
            return Some(TerminalErrorCode::TerminalDenied);
        }
        if policy.machine_fence() != session.machine_fence
            || policy.veto_fence(&session.binding.project, &session.owner) != session.veto_fence
        {
            return Some(TerminalErrorCode::Denied);
        }
        if !reverify_terminal_directory(&session.directory) {
            return Some(TerminalErrorCode::TerminalUnpinned);
        }
        None
    }

    fn remove_session(&self, terminal_id: &str) -> Option<Arc<ManagedSession>> {
        self.sessions.lock().unwrap().remove(terminal_id)
    }

    fn detach_session(&self, session: &ManagedSession, now_ms: i64) {
        let mut st = session.state.lock().unwrap();
        if st.attachment.take().is_some() {
            st.detached_at_ms = Some(now_ms);
        }
    }

    fn drop_detached_session(&self, session: Arc<ManagedSession>, reason: TerminalExitReason) {
        {
            let mut st = session.state.lock().unwrap();
            st.discarded = true;
            st.attachment = None;
        }
        if let Some(pty) = session.pty() {
            pty.clear_ring();
        }
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                if let Some(pty) = session.pty() {
                    let _ = pty.close_with_reason(reason).await;
                }
            });
        }
    }

    fn send_reply(&self, to_device: &str, body: &TerminalBody) -> Option<String> {
        let built = {
            let list = self.device_list.lock().unwrap();
            build_terminal_message(&list, &self.identity, to_device, body, None)
        };
        let Ok((envelope_id, json)) = built else {
            return None;
        };
        let frame = TerminalOutboundFrame {
            to_device: to_device.to_owned(),
            envelope_id: envelope_id.clone(),
            expires_at: body.expires_at(),
            json,
        };
        if (self.sink)(frame) {
            Some(envelope_id)
        } else {
            None
        }
    }

    fn send_error(
        &self,
        client: &str,
        reply_to: &str,
        binding: &TerminalBinding,
        error: TerminalErrorCode,
        now_ms: i64,
    ) {
        let body = TerminalBody::OutputOpenError {
            binding: binding.clone(),
            expires_at: now_ms.saturating_add(TERMINAL_FRAME_MS),
            reply_to: reply_to.to_owned(),
            error,
        };
        let _ = self.send_reply(client, &body);
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_open_create(
        self: &Arc<Self>,
        client: &str,
        reply_to: &str,
        binding: TerminalBinding,
        expires_at: i64,
        cols: u16,
        rows: u16,
        resolver: &dyn TerminalCwdResolver,
        now_ms: i64,
    ) {
        if !self.is_active_client(client) {
            self.send_error(client, reply_to, &binding, TerminalErrorCode::Denied, now_ms);
            return;
        }
        let (machine_fence, veto_fence) = {
            let mut policy = self.policy.lock().unwrap();
            if !policy.reload() {
                self.send_error(
                    client,
                    reply_to,
                    &binding,
                    TerminalErrorCode::Unavailable,
                    now_ms,
                );
                return;
            }
            if binding.instance != policy.raw_instance_id() {
                self.send_error(client, reply_to, &binding, TerminalErrorCode::Stale, now_ms);
                return;
            }
            if !policy.is_enabled() {
                self.send_error(
                    client,
                    reply_to,
                    &binding,
                    TerminalErrorCode::TerminalDisabled,
                    now_ms,
                );
                return;
            }
            if policy.is_vetoed(&binding.project, client) {
                self.send_error(
                    client,
                    reply_to,
                    &binding,
                    TerminalErrorCode::TerminalDenied,
                    now_ms,
                );
                return;
            }
            (
                policy.machine_fence(),
                policy.veto_fence(&binding.project, client),
            )
        };

        let directory = match resolver.resolve(&binding, true) {
            TerminalCwdResolution::Ready(dir) => dir,
            TerminalCwdResolution::Error(code) => {
                self.send_error(client, reply_to, &binding, code, now_ms);
                return;
            }
        };
        if !self.config.allowed_roots.is_empty()
            && verify_terminal_cwd(&directory.path, &self.config.allowed_roots).is_err()
        {
            self.send_error(
                client,
                reply_to,
                &binding,
                TerminalErrorCode::TerminalUnpinned,
                now_ms,
            );
            return;
        }
        if !reverify_terminal_directory(&directory) {
            self.send_error(
                client,
                reply_to,
                &binding,
                TerminalErrorCode::TerminalUnpinned,
                now_ms,
            );
            return;
        }

        // Check uniqueness and capacity (evicting retained exited sessions first if full).
        {
            let mut map = self.sessions.lock().unwrap();
            if map.contains_key(&binding.terminal) {
                self.send_error(client, reply_to, &binding, TerminalErrorCode::Stale, now_ms);
                return;
            }
            self.evict_retained_if_needed(&mut map, client);
            let total = map.len();
            let client_count = map.values().filter(|s| s.owner == client).count();
            if total >= self.config.max_terminals
                || client_count >= self.config.max_client_terminals
            {
                self.send_error(client, reply_to, &binding, TerminalErrorCode::Busy, now_ms);
                return;
            }
        }

        let attachment_id = terminal_handle();
        let session = Arc::new(ManagedSession {
            binding: binding.clone(),
            owner: client.to_owned(),
            directory: directory.clone(),
            machine_fence,
            veto_fence,
            created_at_ms: now_ms,
            state: Mutex::new(SessionState {
                last_input_at_ms: now_ms,
                detached_at_ms: None,
                retain_until_ms: None,
                closing: false,
                discarded: false,
                exit: None,
                attachment: Some(AttachmentState {
                    id: attachment_id.clone(),
                    seq: 0,
                    cursor: 0,
                    frames: RateBucket::new(EGRESS_FRAMES_PER_SEC, now_ms),
                    bytes: RateBucket::new(EGRESS_BYTES_PER_SEC, now_ms),
                    ready: false,
                    exit_sent: false,
                    flush_scheduled: false,
                }),
            }),
            pty: OnceLock::new(),
        });

        // Build spawn config (production uses user login shell; tests may override).
        let mut spawn_cfg = PtySpawnConfig {
            cwd: directory.path.clone(),
            allowed_roots: self.config.allowed_roots.clone(),
            cols,
            rows,
            program: None,
            args: None,
            ring_capacity: self.config.ring_capacity,
            signal_grace: self.config.signal_grace,
        };
        if let Some((ref prog, ref args)) = self.config.shell_override {
            spawn_cfg.program = Some(prog.clone());
            spawn_cfg.args = Some(args.clone());
        }

        let weak_out = Arc::downgrade(&session);
        let inner_out = Arc::clone(self);
        let on_output: PtyOutputCallback = Arc::new(move |_chunk, _offset| {
            if let Some(sess) = weak_out.upgrade() {
                inner_out.flush_session(&sess);
            }
        });

        let weak_exit = Arc::downgrade(&session);
        let inner_exit = Arc::clone(self);
        let on_exit: PtyExitCallback = Arc::new(move |exit| {
            if let Some(sess) = weak_exit.upgrade() {
                let at = Utc::now().timestamp_millis();
                {
                    let mut st = sess.state.lock().unwrap();
                    st.exit = Some(exit);
                    let retain = if st.closing && st.attachment.as_ref().is_some_and(|a| a.exit_sent)
                    {
                        CLOSE_RETAIN_MS
                    } else {
                        inner_exit.config.retain_ms
                    };
                    st.retain_until_ms = Some(at.saturating_add(retain));
                }
                inner_exit.flush_session(&sess);
            }
        });

        let pty = match PtySession::spawn(spawn_cfg, Some(on_output), Some(on_exit)) {
            Ok(p) => p,
            Err(err) => {
                warn!(error = %err, "failed to spawn native PTY session");
                self.send_error(
                    client,
                    reply_to,
                    &binding,
                    TerminalErrorCode::Unavailable,
                    now_ms,
                );
                return;
            }
        };
        let _ = session.pty.set(pty);

        // Insert into active map before advertising open reply.
        {
            let mut map = self.sessions.lock().unwrap();
            if map.contains_key(&binding.terminal) {
                drop(map);
                self.drop_detached_session(session, TerminalExitReason::Closed);
                self.send_error(client, reply_to, &binding, TerminalErrorCode::Stale, now_ms);
                return;
            }
            map.insert(binding.terminal.clone(), Arc::clone(&session));
        }
        self.ensure_lazy_reaper();

        if now_ms >= expires_at {
            let _ = self.remove_session(&binding.terminal);
            self.drop_detached_session(session, TerminalExitReason::Expired);
            self.send_error(client, reply_to, &binding, TerminalErrorCode::Stale, now_ms);
            return;
        }

        let (start, end) = session.pty().map_or((0, 0), PtySession::ring_range);
        let open_ok = TerminalBody::OutputOpenOk {
            binding: binding.clone(),
            expires_at: now_ms.saturating_add(TERMINAL_FRAME_MS),
            reply_to: reply_to.to_owned(),
            attachment: attachment_id.clone(),
            start,
            end,
        };
        if self.send_reply(client, &open_ok).is_none() {
            self.detach_session(&session, now_ms);
            return;
        }

        {
            let mut st = session.state.lock().unwrap();
            if let Some(att) = st.attachment.as_mut() {
                if att.id == attachment_id {
                    att.frames.take(1, now_ms);
                    att.ready = true;
                }
            }
        }
        self.flush_session(&session);
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_open_attach(
        self: &Arc<Self>,
        client: &str,
        reply_to: &str,
        binding: TerminalBinding,
        expires_at: i64,
        after: u64,
        resolver: &dyn TerminalCwdResolver,
        now_ms: i64,
    ) {
        if !self.is_active_client(client) {
            self.send_error(client, reply_to, &binding, TerminalErrorCode::Denied, now_ms);
            return;
        }
        {
            let mut policy = self.policy.lock().unwrap();
            if !policy.reload() {
                self.send_error(
                    client,
                    reply_to,
                    &binding,
                    TerminalErrorCode::Unavailable,
                    now_ms,
                );
                return;
            }
            if binding.instance != policy.raw_instance_id() {
                self.send_error(client, reply_to, &binding, TerminalErrorCode::Stale, now_ms);
                return;
            }
            if !policy.is_enabled() {
                self.send_error(
                    client,
                    reply_to,
                    &binding,
                    TerminalErrorCode::TerminalDisabled,
                    now_ms,
                );
                return;
            }
            if policy.is_vetoed(&binding.project, client) {
                self.send_error(
                    client,
                    reply_to,
                    &binding,
                    TerminalErrorCode::TerminalDenied,
                    now_ms,
                );
                return;
            }
        }

        if let TerminalCwdResolution::Error(code) = resolver.resolve(&binding, true) {
            self.send_error(client, reply_to, &binding, code, now_ms);
            return;
        }

        let Some(session) = self
            .sessions
            .lock()
            .unwrap()
            .get(&binding.terminal)
            .cloned()
        else {
            self.send_error(client, reply_to, &binding, TerminalErrorCode::Stale, now_ms);
            return;
        };

        if session.owner != client || session.binding != binding {
            self.send_error(client, reply_to, &binding, TerminalErrorCode::Stale, now_ms);
            return;
        }
        if let Some(code) = self.session_auth_error(&session) {
            if self.remove_session(&binding.terminal).is_some() {
                self.drop_detached_session(session, TerminalExitReason::Closed);
            }
            self.send_error(client, reply_to, &binding, code, now_ms);
            return;
        }
        if now_ms >= expires_at {
            self.send_error(client, reply_to, &binding, TerminalErrorCode::Stale, now_ms);
            return;
        }

        let Some(pty) = session.pty() else {
            self.send_error(
                client,
                reply_to,
                &binding,
                TerminalErrorCode::Unavailable,
                now_ms,
            );
            return;
        };
        let (start, end) = pty.ring_range();
        if after > end {
            self.send_error(
                client,
                reply_to,
                &binding,
                TerminalErrorCode::InvalidCursor,
                now_ms,
            );
            return;
        }

        let attachment_id = terminal_handle();
        {
            let mut st = session.state.lock().unwrap();
            if st.discarded {
                self.send_error(client, reply_to, &binding, TerminalErrorCode::Stale, now_ms);
                return;
            }
            st.detached_at_ms = None;
            st.attachment = Some(AttachmentState {
                id: attachment_id.clone(),
                seq: 0,
                cursor: after,
                frames: RateBucket::new(EGRESS_FRAMES_PER_SEC, now_ms),
                bytes: RateBucket::new(EGRESS_BYTES_PER_SEC, now_ms),
                ready: false,
                exit_sent: false,
                flush_scheduled: false,
            });
        }

        let open_ok = TerminalBody::OutputOpenOk {
            binding: binding.clone(),
            expires_at: now_ms.saturating_add(TERMINAL_FRAME_MS),
            reply_to: reply_to.to_owned(),
            attachment: attachment_id.clone(),
            start,
            end,
        };
        if self.send_reply(client, &open_ok).is_none() {
            self.detach_session(&session, now_ms);
            return;
        }

        {
            let mut st = session.state.lock().unwrap();
            if let Some(att) = st.attachment.as_mut() {
                if att.id == attachment_id {
                    att.frames.take(1, now_ms);
                    att.ready = true;
                }
            }
        }
        self.flush_session(&session);
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_input(
        self: &Arc<Self>,
        sender: &str,
        binding: &TerminalBinding,
        expires_at: i64,
        attachment_id: &str,
        seq: u64,
        bytes: &[u8],
        now_ms: i64,
    ) {
        let Some(session) = self.validate_action_session(
            sender,
            binding,
            expires_at,
            attachment_id,
            seq,
            now_ms,
            false,
        ) else {
            return;
        };
        let write_ok = match session.pty() {
            Some(pty) => pty.write_input_async(bytes).await.is_ok(),
            None => false,
        };
        if write_ok {
            session.state.lock().unwrap().last_input_at_ms = now_ms;
        } else {
            self.detach_session(&session, now_ms);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_resize(
        self: &Arc<Self>,
        sender: &str,
        binding: &TerminalBinding,
        expires_at: i64,
        attachment_id: &str,
        seq: u64,
        cols: u16,
        rows: u16,
        now_ms: i64,
    ) {
        let Some(session) = self.validate_action_session(
            sender,
            binding,
            expires_at,
            attachment_id,
            seq,
            now_ms,
            false,
        ) else {
            return;
        };
        let ok = session
            .pty()
            .is_some_and(|pty| pty.resize(cols, rows).is_ok());
        if !ok {
            self.detach_session(&session, now_ms);
        }
    }

    fn handle_close(
        self: &Arc<Self>,
        sender: &str,
        binding: &TerminalBinding,
        expires_at: i64,
        attachment_id: &str,
        seq: u64,
        now_ms: i64,
    ) {
        let Some(session) = self.validate_action_session(
            sender,
            binding,
            expires_at,
            attachment_id,
            seq,
            now_ms,
            true,
        ) else {
            return;
        };
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                if let Some(pty) = session.pty() {
                    let _ = pty.close_with_reason(TerminalExitReason::Closed).await;
                }
            });
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn validate_action_session(
        &self,
        sender: &str,
        binding: &TerminalBinding,
        expires_at: i64,
        attachment_id: &str,
        seq: u64,
        now_ms: i64,
        mark_closing: bool,
    ) -> Option<Arc<ManagedSession>> {
        let session = self
            .sessions
            .lock()
            .unwrap()
            .get(&binding.terminal)
            .cloned()?;
        if session.owner != sender || &session.binding != binding || now_ms >= expires_at {
            return None;
        }
        if self.session_auth_error(&session).is_some() {
            if self.remove_session(&binding.terminal).is_some() {
                self.drop_detached_session(session, TerminalExitReason::Closed);
            }
            return None;
        }
        let mut st = session.state.lock().unwrap();
        if st.closing || st.discarded || st.retain_until_ms.is_some() {
            return None;
        }
        let att = st.attachment.as_mut()?;
        if !att.ready || att.id != attachment_id || seq < att.seq {
            return None;
        }
        if seq > att.seq {
            st.attachment = None;
            st.detached_at_ms = Some(now_ms);
            return None;
        }
        att.seq += 1;
        if mark_closing {
            st.closing = true;
        }
        drop(st);
        Some(session)
    }

    fn evict_retained_if_needed(
        &self,
        map: &mut HashMap<String, Arc<ManagedSession>>,
        client: &str,
    ) {
        let total = map.len();
        let client_count = map.values().filter(|s| s.owner == client).count();
        let client_full = client_count >= self.config.max_client_terminals;
        if total < self.config.max_terminals && !client_full {
            return;
        }
        let victim = map
            .values()
            .filter(|s| {
                let st = s.state.lock().unwrap();
                st.retain_until_ms.is_some() && (!client_full || s.owner == client)
            })
            .min_by_key(|s| {
                let st = s.state.lock().unwrap();
                (
                    !st.closing,
                    s.owner != client,
                    st.retain_until_ms.unwrap_or(i64::MAX),
                )
            })
            .map(|s| s.binding.terminal.clone());
        if let Some(key) = victim {
            if let Some(removed) = map.remove(&key) {
                if let Some(pty) = removed.pty() {
                    pty.clear_ring();
                }
            }
        }
    }

    fn flush_session(self: &Arc<Self>, session: &Arc<ManagedSession>) {
        let Some(pty) = session.pty() else {
            return;
        };
        if self.session_auth_error(session).is_some() {
            if self.remove_session(&session.binding.terminal).is_some() {
                self.drop_detached_session(Arc::clone(session), TerminalExitReason::Closed);
            }
            return;
        }

        loop {
            let now_ms = Utc::now().timestamp_millis();
            enum NextFrame {
                Send(TerminalBody),
                Throttle,
                Done,
            }

            let next = {
                let mut st = session.state.lock().unwrap();
                if st.discarded {
                    NextFrame::Done
                } else {
                    let closing = st.closing;
                    let exit = st.exit.clone();
                    let Some(att) = st.attachment.as_mut() else {
                        return;
                    };
                    if !att.ready || att.exit_sent {
                        NextFrame::Done
                    } else if att.frames.budget(now_ms) < 1 {
                        if !att.flush_scheduled {
                            att.flush_scheduled = true;
                            NextFrame::Throttle
                        } else {
                            NextFrame::Done
                        }
                    } else {
                        let byte_budget = att.bytes.budget(now_ms).min(TERMINAL_FRAME_BYTES);
                        match pty.read_ring(att.cursor, byte_budget) {
                            RingRead::Gap { from, to } => {
                                att.cursor = to;
                                att.frames.take(1, now_ms);
                                NextFrame::Send(TerminalBody::OutputGap {
                                    binding: session.binding.clone(),
                                    expires_at: now_ms.saturating_add(TERMINAL_FRAME_MS),
                                    attachment: att.id.clone(),
                                    gap_from: from,
                                    gap_to: to,
                                })
                            }
                            RingRead::Data { offset, bytes } => {
                                let len = bytes.len();
                                att.cursor = offset.saturating_add(len as u64);
                                att.frames.take(1, now_ms);
                                att.bytes.take(len, now_ms);
                                NextFrame::Send(TerminalBody::OutputData {
                                    binding: session.binding.clone(),
                                    expires_at: now_ms.saturating_add(TERMINAL_FRAME_MS),
                                    attachment: att.id.clone(),
                                    offset,
                                    data: b64u(&bytes),
                                })
                            }
                            RingRead::Empty => {
                                let (_, end) = pty.ring_range();
                                if att.cursor < end {
                                    // Budget was 0 bytes even though unread bytes exist.
                                    if !att.flush_scheduled {
                                        att.flush_scheduled = true;
                                        NextFrame::Throttle
                                    } else {
                                        NextFrame::Done
                                    }
                                } else if let Some(ex) = exit {
                                    att.exit_sent = true;
                                    att.frames.take(1, now_ms);
                                    let att_id = att.id.clone();
                                    if closing {
                                        let short = now_ms.saturating_add(CLOSE_RETAIN_MS);
                                        st.retain_until_ms = Some(
                                            st.retain_until_ms
                                                .map_or(short, |prev| prev.min(short)),
                                        );
                                    }
                                    NextFrame::Send(TerminalBody::Exit {
                                        binding: session.binding.clone(),
                                        expires_at: now_ms.saturating_add(TERMINAL_FRAME_MS),
                                        attachment: att_id,
                                        end,
                                        code: ex.code,
                                        signal: ex.signal,
                                        reason: ex.reason,
                                    })
                                } else {
                                    NextFrame::Done
                                }
                            }
                            RingRead::InvalidCursor => NextFrame::Done,
                        }
                    }
                }
            };

            match next {
                NextFrame::Done => break,
                NextFrame::Throttle => {
                    if let Ok(rt) = tokio::runtime::Handle::try_current() {
                        let weak_s = Arc::downgrade(session);
                        let inner = Arc::clone(self);
                        rt.spawn(async move {
                            tokio::time::sleep(Duration::from_millis(20)).await;
                            if let Some(s) = weak_s.upgrade() {
                                {
                                    let mut st = s.state.lock().unwrap();
                                    if let Some(att) = st.attachment.as_mut() {
                                        att.flush_scheduled = false;
                                    }
                                }
                                inner.flush_session(&s);
                            }
                        });
                    }
                    break;
                }
                NextFrame::Send(body) => {
                    if self.send_reply(&session.owner, &body).is_none() {
                        self.detach_session(session, now_ms);
                        break;
                    }
                }
            }
        }
    }

    /// Starts the lazy idle-reaper task only when sessions exist; it self-terminates when empty.
    fn ensure_lazy_reaper(self: &Arc<Self>) {
        if self
            .reaper_running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            self.reaper_running.store(false, Ordering::Release);
            return;
        };
        let weak = Arc::downgrade(self);
        let interval = self.config.reap_poll_interval.max(Duration::from_millis(25));
        rt.spawn(async move {
            loop {
                tokio::time::sleep(interval).await;
                let Some(inner) = weak.upgrade() else {
                    break;
                };
                if inner.stopping.load(Ordering::Acquire) {
                    inner.reaper_running.store(false, Ordering::Release);
                    break;
                }
                let mgr = TerminalManager {
                    inner: Arc::clone(&inner),
                };
                let reaped = mgr.reap_idle(Utc::now().timestamp_millis());
                if reaped > 0 {
                    debug!(reaped, "reaped idle/expired terminal sessions");
                }
                if inner.sessions.lock().unwrap().is_empty() {
                    inner.reaper_running.store(false, Ordering::Release);
                    // Double-check against a concurrent insert before exiting.
                    if !inner.sessions.lock().unwrap().is_empty()
                        && inner
                            .reaper_running
                            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                            .is_ok()
                    {
                        continue;
                    }
                    break;
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{account_from_entropy, create_device, thread_id_of};
    use crate::identity_ext::{build_add_entry, build_genesis_entry, join_request};
    use tempfile::tempdir;

    fn test_identity_setup() -> (String, DeviceIdentity, DeviceIdentity, DeviceList) {
        let acct = account_from_entropy(&[0x42u8; 16], None).unwrap();
        let client = create_device(DeviceRole::Client);
        let machine = create_device(DeviceRole::Machine);
        let mut list = DeviceList::new(&acct.account).unwrap();
        let g = build_genesis_entry(&acct, &join_request(&client, &acct.account), 1_000).unwrap();
        list.append(&g).unwrap();
        let a = build_add_entry(
            &list,
            &client.device,
            &client.sign_seed,
            &join_request(&machine, &acct.account),
            1_001,
        )
        .unwrap();
        list.append(&a).unwrap();
        (acct.account, client, machine, list)
    }

    // ── TerminalPolicyState tests ──────────────────────────────────────────

    #[test]
    fn terminal_policy_defaults_and_matches_wire_schema() {
        let dir = tempdir().unwrap();
        let state = TerminalPolicyState::load(dir.path());
        assert!(state.is_healthy());
        assert!(state.is_enabled());
        assert_eq!(state.effective_mode(), TerminalPolicyMode::Account);
        assert!(state.instance_id().is_some());
        assert!(is_terminal_handle(state.instance_id().unwrap()));

        let snap_val = state.snapshot();
        assert_eq!(
            snap_val,
            json!({
                "mode": "account",
                "revision": 0,
                "localOverride": null
            })
        );
        let parsed = read_terminal_policy(&snap_val).unwrap();
        assert_eq!(
            parsed,
            TerminalPolicySnapshot {
                mode: TerminalPolicyMode::Account,
                revision: 0,
                local_override: None,
            }
        );
    }

    #[test]
    fn terminal_policy_set_validates_revision_expiry_and_persists() {
        let dir = tempdir().unwrap();
        let mut state = TerminalPolicyState::load(dir.path());
        let now = 1_700_000_000_000i64;

        // Expired at exact boundary (expiresAt <= now) -> "expired".
        let expired = json!({
            "op": "terminal_policy_set",
            "mode": "disabled",
            "ifRevision": 0,
            "expiresAt": now
        });
        assert_eq!(state.handle_terminal_policy_set_at(&expired, now), Err("expired"));

        // TTL exceeding MAX_TERMINAL_POLICY_TTL_MS -> "invalid".
        let too_long = json!({
            "op": "terminal_policy_set",
            "mode": "disabled",
            "ifRevision": 0,
            "expiresAt": now + MAX_TERMINAL_POLICY_TTL_MS + 1
        });
        assert_eq!(state.handle_terminal_policy_set_at(&too_long, now), Err("invalid"));

        // Extra unknown field -> "invalid".
        let extra = json!({
            "op": "terminal_policy_set",
            "mode": "disabled",
            "ifRevision": 0,
            "expiresAt": now + 10_000,
            "localOverride": "disabled"
        });
        assert_eq!(state.handle_terminal_policy_set_at(&extra, now), Err("invalid"));

        // Unknown mode -> "invalid".
        let bad_mode = json!({
            "op": "terminal_policy_set",
            "mode": "enabled",
            "ifRevision": 0,
            "expiresAt": now + 10_000
        });
        assert_eq!(state.handle_terminal_policy_set_at(&bad_mode, now), Err("invalid"));

        // Valid disable at revision 0 -> advances revision to 1, withdraws instance_id, increments fence.
        let disable_cmd = json!({
            "op": "terminal_policy_set",
            "ckpt": { "account": "acc_demo", "seq": 1, "hash": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
            "mode": "disabled",
            "ifRevision": 0,
            "expiresAt": now + 30_000
        });
        let snap = state
            .handle_terminal_policy_set_at(&disable_cmd, now)
            .unwrap();
        assert_eq!(snap.mode, TerminalPolicyMode::Disabled);
        assert_eq!(snap.revision, 1);
        assert_eq!(snap.local_override, None);
        assert!(state.instance_id().is_none());
        assert_eq!(state.machine_fence(), 1);

        // Stale revision 0 -> "stale_revision".
        let stale = json!({
            "op": "terminal_policy_set",
            "mode": "account",
            "ifRevision": 0,
            "expiresAt": now + 30_000
        });
        assert_eq!(
            state.handle_terminal_policy_set_at(&stale, now),
            Err("stale_revision")
        );

        // Reload from disk preserves mode, revision, and fence across restart.
        let reloaded = TerminalPolicyState::load(dir.path());
        assert_eq!(reloaded.policy_snapshot(), snap);
        assert!(reloaded.instance_id().is_none());
        assert_eq!(reloaded.machine_fence(), 1);

        // Local override can restore access even when remote preference is disabled.
        let mut reloaded = reloaded;
        let overridden = reloaded
            .set_local_override(Some(TerminalPolicyMode::Account))
            .unwrap();
        assert_eq!(overridden.mode, TerminalPolicyMode::Disabled);
        assert_eq!(overridden.local_override, Some(TerminalPolicyMode::Account));
        assert!(reloaded.instance_id().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn terminal_policy_fails_closed_on_unsafe_permissions_and_reads_ts_format() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        let policy_path = dir.path().join("terminal-policy.json");

        // 1. Compatible with 4-field TS policy.ts file (mode defaults to account, revision 0).
        let ts_payload = json!({
            "version": 1,
            "localOverride": "disabled",
            "machineFence": 2,
            "vetoes": {}
        });
        atomic_write_private(&policy_path, serde_json::to_vec(&ts_payload).unwrap().as_slice(), 0o600)
            .unwrap();
        let state = TerminalPolicyState::load(dir.path());
        assert!(state.is_healthy());
        assert_eq!(state.mode(), TerminalPolicyMode::Account);
        assert_eq!(state.revision(), 0);
        assert_eq!(state.local_override(), Some(TerminalPolicyMode::Disabled));
        assert_eq!(state.machine_fence(), 2);
        assert!(state.instance_id().is_none());

        // 2. Group/world-readable file (0644) must fail closed!
        fs::set_permissions(&policy_path, fs::Permissions::from_mode(0o644)).unwrap();
        let unsafe_state = TerminalPolicyState::load(dir.path());
        assert!(!unsafe_state.is_healthy());
        assert!(!unsafe_state.is_enabled());
        assert!(unsafe_state.instance_id().is_none());
        assert!(unsafe_state.try_snapshot().is_none());
    }

    // ── RingBuffer tests ───────────────────────────────────────────────────

    #[test]
    fn ring_buffer_monotonic_offsets_wrap_around_and_gap() {
        let mut ring = RingBuffer::with_capacity(8);
        assert_eq!(ring.start(), 0);
        assert_eq!(ring.end(), 0);
        assert_eq!(ring.read_slice(0, 16), RingRead::Empty);
        assert_eq!(ring.read_slice(1, 16), RingRead::InvalidCursor);

        ring.append(b"abc");
        assert_eq!(ring.start(), 0);
        assert_eq!(ring.end(), 3);
        assert_eq!(
            ring.read_slice(0, 10),
            RingRead::Data {
                offset: 0,
                bytes: b"abc".to_vec()
            }
        );

        // Wrap around past 8 bytes: total 11 bytes written -> retained [3..11) = "defghijk".
        ring.append(b"defghijk");
        assert_eq!(ring.start(), 3);
        assert_eq!(ring.end(), 11);
        assert_eq!(ring.read_slice(0, 10), RingRead::Gap { from: 0, to: 3 });
        assert_eq!(
            ring.read_slice(3, 100),
            RingRead::Data {
                offset: 3,
                bytes: b"defghijk".to_vec()
            }
        );
        // Chunked reads across wrap boundary.
        assert_eq!(
            ring.read_slice(6, 3),
            RingRead::Data {
                offset: 6,
                bytes: b"ghi".to_vec()
            }
        );
        assert_eq!(
            ring.read_slice(9, 10),
            RingRead::Data {
                offset: 9,
                bytes: b"jk".to_vec()
            }
        );

        // Single append larger than capacity keeps only the last 8 bytes.
        ring.append(b"0123456789ABCDEF");
        assert_eq!(ring.end(), 27);
        assert_eq!(ring.start(), 19);
        let (start, end, snap) = ring.snapshot();
        assert_eq!((start, end), (19, 27));
        assert_eq!(snap, b"89ABCDEF");

        ring.clear();
        assert_eq!(ring.read(19, 8), vec![0u8; 8]);
    }

    // ── Wire Frame Signing/Validation tests ────────────────────────────────

    #[test]
    fn terminal_wire_frame_roundtrip_and_non_client_rejection() {
        let (account, client, machine, mut list) = test_identity_setup();
        let peer_machine = create_device(DeviceRole::Machine);
        let add_peer = build_add_entry(
            &list,
            &client.device,
            &client.sign_seed,
            &join_request(&peer_machine, &account),
            1_002,
        )
        .unwrap();
        list.append(&add_peer).unwrap();

        let thread = thread_id_of(&account, &machine.device, &b64u(&[7u8; 16])).unwrap();
        let binding = TerminalBinding {
            thread,
            machine: machine.device.clone(),
            project: "prj_demo".into(),
            epoch: 0,
            terminal: terminal_handle(),
            instance: terminal_handle(),
        };
        let now = 100_000i64;
        let open = TerminalBody::OpenCreate {
            binding: binding.clone(),
            expires_at: now + 5_000,
            cols: 80,
            rows: 24,
        };
        let (env_id, raw_json) =
            build_terminal_message(&list, &client, &machine.device, &open, None).unwrap();
        assert!(is_terminal_envelope_id(&env_id));

        let raw_val: Value = serde_json::from_str(&raw_json).unwrap();
        let opened = open_terminal_message(&raw_val, &mut list, &machine, now).unwrap();
        assert_eq!(opened.id, env_id);
        assert_eq!(opened.sender, client.device);
        assert_eq!(opened.body, open);

        // Expired frame must be rejected.
        assert!(open_terminal_message(&raw_val, &mut list, &machine, now + 5_000).is_err());

        // Machine -> Client reply roundtrips cleanly.
        let reply = TerminalBody::OutputOpenError {
            binding: binding.clone(),
            expires_at: now + 5_000,
            reply_to: env_id.clone(),
            error: TerminalErrorCode::TerminalDenied,
        };
        let (_, reply_json) =
            build_terminal_message(&list, &machine, &client.device, &reply, None).unwrap();
        let reply_val: Value = serde_json::from_str(&reply_json).unwrap();
        let opened_reply = open_terminal_message(&reply_val, &mut list, &client, now).unwrap();
        assert_eq!(opened_reply.body, reply);

        // Another machine spoofing a client request is rejected as NonClient.
        let ckpt = list.checkpoint().unwrap();
        let mut spoof_map = open.to_wire_map();
        spoof_map.insert("ckpt".into(), serde_json::to_value(&ckpt).unwrap());
        let spoof_cmd = build_command(
            &peer_machine,
            &machine.device,
            &machine.box_public,
            &terminal_envelope_id(),
            &Value::Object(spoof_map),
            None,
            None,
        )
        .unwrap();
        let spoof_pkt = json!({ "v": 0, "t": "device_direct", "cmd": spoof_cmd });
        match open_terminal_message(&spoof_pkt, &mut list, &machine, now) {
            Err(TerminalFrameError::NonClient { device }) => {
                assert_eq!(device, peer_machine.device);
            }
            other => panic!("expected NonClient error, got {other:?}"),
        }
    }

    // ── Native Unix PtySession test ────────────────────────────────────────

    #[cfg(unix)]
    #[tokio::test]
    async fn native_pty_session_echo_resize_close_and_zero_zombies() {
        let dir = tempdir().unwrap();
        let mut cfg = PtySpawnConfig::new(dir.path(), 80, 24);
        cfg.allowed_roots = vec![dir.path().to_path_buf()];
        cfg.program = Some(PathBuf::from("/bin/sh"));
        cfg.args = Some(vec![]);
        cfg.signal_grace = Duration::from_millis(200);

        let notified = Arc::new(tokio::sync::Notify::new());
        let notified_cb = Arc::clone(&notified);
        let pty = PtySession::spawn(
            cfg,
            Some(Arc::new(move |_bytes, _offset| {
                notified_cb.notify_waiters();
            })),
            None,
        )
        .expect("spawn native PTY");
        let pid = pty.pid();
        assert!(pid > 1);
        assert_eq!(pty.size(), (80, 24));

        // Resize via TIOCSWINSZ.
        pty.resize(120, 40).expect("resize PTY");
        assert_eq!(pty.size(), (120, 40));

        // Send `echo hello_bosun_pty` and wait for output in the RingBuffer.
        pty.write_input(b"echo hello_bosun_pty\n")
            .expect("write input");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let (_, _, bytes) = pty.snapshot_ring();
            if String::from_utf8_lossy(&bytes).contains("hello_bosun_pty") {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for PTY output, got: {:?}",
                String::from_utf8_lossy(&bytes)
            );
            let _ = tokio::time::timeout(Duration::from_millis(100), notified.notified()).await;
        }

        // Close cleanly and verify zero zombie process remains.
        let exit = pty.close().await;
        assert!(pty.is_exited());
        assert_eq!(exit.reason, TerminalExitReason::Closed);

        // Give OS a tiny moment if needed and verify `kill(pid, 0)` reports ESRCH (reaped).
        let alive_rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        assert_eq!(alive_rc, -1, "child process {pid} should be fully reaped");
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH),
            "expected ESRCH (no zombie)"
        );
    }

    // ── End-to-End Encrypted TerminalManager test ──────────────────────────

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_manager_lazy_open_stream_attach_and_idle_reap() {
        let home = tempdir().unwrap();
        let proj_dir = tempdir().unwrap();
        let (account, client, machine, list) = test_identity_setup();
        let shared_list = Arc::new(Mutex::new(list.clone()));
        let policy = TerminalPolicyState::load(home.path());
        let instance = policy.instance_id().unwrap().to_owned();

        let outbound: Arc<Mutex<Vec<TerminalOutboundFrame>>> = Arc::new(Mutex::new(Vec::new()));
        let out_notify = Arc::new(tokio::sync::Notify::new());
        let out_sink = {
            let outbound = Arc::clone(&outbound);
            let out_notify = Arc::clone(&out_notify);
            Arc::new(move |frame: TerminalOutboundFrame| {
                outbound.lock().unwrap().push(frame);
                out_notify.notify_waiters();
                true
            }) as TerminalFrameSink
        };

        let mut cfg = TerminalManagerConfig::default();
        cfg.shell_override = Some((PathBuf::from("/bin/sh"), vec![]));
        cfg.idle_timeout_ms = 5_000;
        cfg.reap_poll_interval = Duration::from_secs(60);
        let mgr = TerminalManager::new(
            cfg,
            machine.clone(),
            Arc::clone(&shared_list),
            policy,
            out_sink,
        );

        // Lazy: 0 PTYs allocated at startup.
        assert_eq!(mgr.active_count(), 0);
        assert!(mgr.list_sessions().is_empty());

        let resolver = StaticProjectResolver::new().register("prj_demo", proj_dir.path());
        let thread = thread_id_of(&account, &machine.device, &b64u(&[9u8; 16])).unwrap();
        let binding = TerminalBinding {
            thread,
            machine: machine.device.clone(),
            project: "prj_demo".into(),
            epoch: 0,
            terminal: terminal_handle(),
            instance,
        };

        let now = Utc::now().timestamp_millis();
        let open_body = TerminalBody::OpenCreate {
            binding: binding.clone(),
            expires_at: now + 5_000,
            cols: 80,
            rows: 24,
        };
        let (open_id, open_raw) =
            build_terminal_message(&list, &client, &machine.device, &open_body, None).unwrap();
        let open_val: Value = serde_json::from_str(&open_raw).unwrap();
        mgr.handle_direct_frame_at(&open_val, &resolver, now)
            .await
            .unwrap();

        assert_eq!(mgr.active_count(), 1);
        assert!(mgr.has_thread(&binding.thread));
        assert!(mgr.project_busy("prj_demo"));

        // Decrypt the open reply as the client and capture the attachment handle.
        let mut client_list = list.clone();
        let attachment = {
            let frames = outbound.lock().unwrap();
            assert!(!frames.is_empty());
            let first_val: Value = serde_json::from_str(&frames[0].json).unwrap();
            let opened = open_terminal_message(&first_val, &mut client_list, &client, now).unwrap();
            match opened.body {
                TerminalBody::OutputOpenOk {
                    reply_to,
                    attachment,
                    start,
                    end,
                    ..
                } => {
                    assert_eq!(reply_to, open_id);
                    assert!(start <= end);
                    attachment
                }
                other => panic!("expected OutputOpenOk, got {other:?}"),
            }
        };

        // Send encrypted terminal_input running `echo wire_ok`.
        let input_body = TerminalBody::Input {
            binding: binding.clone(),
            expires_at: now + 5_000,
            attachment: attachment.clone(),
            seq: 0,
            data: b64u(b"echo wire_ok\n"),
        };
        let (_, input_raw) =
            build_terminal_message(&list, &client, &machine.device, &input_body, None).unwrap();
        let input_val: Value = serde_json::from_str(&input_raw).unwrap();
        mgr.handle_direct_frame_at(&input_val, &resolver, now)
            .await
            .unwrap();

        // Wait for encrypted `terminal_output` data frame containing `wire_ok`.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut received = Vec::new();
        let mut seen_idx = 1usize;
        loop {
            {
                let frames = outbound.lock().unwrap();
                while seen_idx < frames.len() {
                    let val: Value = serde_json::from_str(&frames[seen_idx].json).unwrap();
                    seen_idx += 1;
                    let opened = open_terminal_message(
                        &val,
                        &mut client_list,
                        &client,
                        Utc::now().timestamp_millis(),
                    )
                    .unwrap();
                    if let TerminalBody::OutputData { data, .. } = opened.body {
                        received.extend_from_slice(&from_b64u(&data).unwrap());
                    }
                }
            }
            if String::from_utf8_lossy(&received).contains("wire_ok") {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "timed out waiting for wire_ok");
            let _ = tokio::time::timeout(Duration::from_millis(100), out_notify.notified()).await;
        }

        // Send encrypted terminal_resize at seq 1.
        let resize_body = TerminalBody::Resize {
            binding: binding.clone(),
            expires_at: now + 5_000,
            attachment: attachment.clone(),
            seq: 1,
            cols: 100,
            rows: 30,
        };
        let (_, resize_raw) =
            build_terminal_message(&list, &client, &machine.device, &resize_body, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&resize_raw).unwrap(), &resolver, now)
            .await
            .unwrap();
        let info = mgr.list_sessions();
        assert_eq!(info.len(), 1);
        assert_eq!((info[0].cols, info[0].rows), (100, 30));

        // Verify idle reaper triggers Idle close after idle_timeout_ms.
        let reaped = mgr.reap_idle(now + 6_000);
        assert_eq!(reaped, 1);

        // Wait for terminal_exit with reason == Idle.
        let exit_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut got_idle_exit = false;
        while tokio::time::Instant::now() < exit_deadline && !got_idle_exit {
            {
                let frames = outbound.lock().unwrap();
                while seen_idx < frames.len() {
                    let val: Value = serde_json::from_str(&frames[seen_idx].json).unwrap();
                    seen_idx += 1;
                    let opened = open_terminal_message(
                        &val,
                        &mut client_list,
                        &client,
                        Utc::now().timestamp_millis(),
                    )
                    .unwrap();
                    if let TerminalBody::Exit { reason, .. } = opened.body {
                        if reason == TerminalExitReason::Idle {
                            got_idle_exit = true;
                        }
                    }
                }
            }
            if !got_idle_exit {
                let _ =
                    tokio::time::timeout(Duration::from_millis(100), out_notify.notified()).await;
            }
        }
        assert!(got_idle_exit, "expected encrypted terminal_exit(idle)");

        mgr.shutdown_all().await;
        assert_eq!(mgr.active_count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pty_scrubs_parent_env_and_escalates_to_sigkill_on_trapped_shell() {
        let dir = tempdir().unwrap();
        // 1. Verify TERM=xterm-256color and scrubbed env (parent secret not leaked).
        let secret_key = "BOSUN_PTY_TEST_SECRET_ENV";
        env::set_var(secret_key, "should_not_leak");
        let mut cfg = PtySpawnConfig::new(dir.path(), 80, 24);
        cfg.allowed_roots = vec![dir.path().to_path_buf()];
        cfg.program = Some(PathBuf::from("/bin/sh"));
        cfg.args = Some(vec![
            "-c".into(),
            format!("printf 'TERM=%s SECRET=%s\\n' \"$TERM\" \"${secret_key}\""),
        ]);
        let pty = PtySession::spawn(cfg, None, None).expect("spawn env probe");
        let exit = pty.wait_exit().await;
        env::remove_var(secret_key);
        assert_eq!(exit.reason, TerminalExitReason::Exited);
        assert_eq!(exit.code, Some(0));
        let (_, _, bytes) = pty.snapshot_ring();
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("TERM=xterm-256color"), "got: {text:?}");
        assert!(
            !text.contains("should_not_leak"),
            "parent secret leaked into PTY: {text:?}"
        );

        // 2. Verify SIGHUP -> SIGTERM -> SIGKILL escalation & zero zombie for trapped shell.
        let mut trap_cfg = PtySpawnConfig::new(dir.path(), 80, 24);
        trap_cfg.allowed_roots = vec![dir.path().to_path_buf()];
        trap_cfg.program = Some(PathBuf::from("/bin/sh"));
        trap_cfg.args = Some(vec![
            "-c".into(),
            "trap '' HUP TERM; echo ready; sleep 60".into(),
        ]);
        trap_cfg.signal_grace = Duration::from_millis(60);
        let notified = Arc::new(tokio::sync::Notify::new());
        let notified_cb = Arc::clone(&notified);
        let trap_pty = PtySession::spawn(
            trap_cfg,
            Some(Arc::new(move |_, _| notified_cb.notify_waiters())),
            None,
        )
        .expect("spawn trapped shell");
        let pid = trap_pty.pid();
        let ready_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let (_, _, out) = trap_pty.snapshot_ring();
            if String::from_utf8_lossy(&out).contains("ready") {
                break;
            }
            assert!(tokio::time::Instant::now() < ready_deadline);
            let _ = tokio::time::timeout(Duration::from_millis(50), notified.notified()).await;
        }
        let exit = trap_pty.close().await;
        assert_eq!(exit.reason, TerminalExitReason::Closed);
        assert_eq!(exit.signal.as_deref(), Some("SIGKILL"));
        let alive_rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        assert_eq!(alive_rc, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    }

    #[cfg(unix)]
    #[test]
    fn cwd_verification_rejects_escape_and_non_directories() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let inside_sub = root.path().join("sub");
        fs::create_dir(&inside_sub).unwrap();
        let file_path = root.path().join("file.txt");
        fs::write(&file_path, b"hi").unwrap();
        let escape_link = root.path().join("escape");
        std::os::unix::fs::symlink(outside.path(), &escape_link).unwrap();

        let allowed = vec![root.path().to_path_buf()];
        assert!(verify_terminal_cwd(&inside_sub, &allowed).is_ok());
        assert_eq!(
            verify_terminal_cwd(Path::new("relative/dir"), &allowed),
            Err(TerminalErrorCode::TerminalUnpinned)
        );
        assert_eq!(
            verify_terminal_cwd(&file_path, &allowed),
            Err(TerminalErrorCode::TerminalUnpinned)
        );
        assert_eq!(
            verify_terminal_cwd(&escape_link, &allowed),
            Err(TerminalErrorCode::TerminalUnpinned)
        );
        assert_eq!(
            verify_terminal_cwd(outside.path(), &allowed),
            Err(TerminalErrorCode::TerminalUnpinned)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_manager_attach_replay_gap_close_capacity_and_policy_withdrawal() {
        let home = tempdir().unwrap();
        let proj_dir = tempdir().unwrap();
        let (account, client, machine, list) = test_identity_setup();
        let shared_list = Arc::new(Mutex::new(list.clone()));
        let policy = TerminalPolicyState::load(home.path());
        let instance = policy.instance_id().unwrap().to_owned();

        let outbound: Arc<Mutex<Vec<TerminalOutboundFrame>>> = Arc::new(Mutex::new(Vec::new()));
        let out_notify = Arc::new(tokio::sync::Notify::new());
        let out_sink = {
            let outbound = Arc::clone(&outbound);
            let out_notify = Arc::clone(&out_notify);
            Arc::new(move |frame: TerminalOutboundFrame| {
                outbound.lock().unwrap().push(frame);
                out_notify.notify_waiters();
                true
            }) as TerminalFrameSink
        };

        let mut cfg = TerminalManagerConfig::default();
        cfg.max_terminals = 1;
        cfg.max_client_terminals = 1;
        cfg.ring_capacity = 32;
        cfg.shell_override = Some((PathBuf::from("/bin/sh"), vec![]));
        cfg.signal_grace = Duration::from_millis(100);
        cfg.reap_poll_interval = Duration::from_secs(60);

        let mgr = TerminalManager::new(
            cfg,
            machine.clone(),
            Arc::clone(&shared_list),
            policy,
            out_sink,
        );
        let resolver = StaticProjectResolver::new().register("prj_cap", proj_dir.path());
        let thread = thread_id_of(&account, &machine.device, &b64u(&[3u8; 16])).unwrap();
        let binding1 = TerminalBinding {
            thread: thread.clone(),
            machine: machine.device.clone(),
            project: "prj_cap".into(),
            epoch: 0,
            terminal: terminal_handle(),
            instance: instance.clone(),
        };

        let now = Utc::now().timestamp_millis();
        let open1 = TerminalBody::OpenCreate {
            binding: binding1.clone(),
            expires_at: now + 5_000,
            cols: 80,
            rows: 24,
        };
        let (_, open1_raw) =
            build_terminal_message(&list, &client, &machine.device, &open1, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&open1_raw).unwrap(), &resolver, now)
            .await
            .unwrap();
        assert_eq!(mgr.active_count(), 1);

        // Second terminal exceeds max_terminals=1 -> rejected with Busy.
        let binding2 = TerminalBinding {
            terminal: terminal_handle(),
            ..binding1.clone()
        };
        let open2 = TerminalBody::OpenCreate {
            binding: binding2.clone(),
            expires_at: now + 5_000,
            cols: 80,
            rows: 24,
        };
        let (open2_id, open2_raw) =
            build_terminal_message(&list, &client, &machine.device, &open2, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&open2_raw).unwrap(), &resolver, now)
            .await
            .unwrap();

        let mut client_list = list.clone();
        let mut att1 = String::new();
        let mut got_busy = false;
        let mut idx = 0usize;
        {
            let frames = outbound.lock().unwrap();
            while idx < frames.len() {
                let val: Value = serde_json::from_str(&frames[idx].json).unwrap();
                idx += 1;
                let opened = open_terminal_message(&val, &mut client_list, &client, now).unwrap();
                match opened.body {
                    TerminalBody::OutputOpenOk { attachment, .. } => att1 = attachment,
                    TerminalBody::OutputOpenError {
                        reply_to, error, ..
                    } if reply_to == open2_id => {
                        assert_eq!(error, TerminalErrorCode::Busy);
                        got_busy = true;
                    }
                    _ => {}
                }
            }
        }
        assert!(!att1.is_empty());
        assert!(got_busy);

        // Write >32 bytes so the 32-byte ring wraps around.
        let flood = TerminalBody::Input {
            binding: binding1.clone(),
            expires_at: now + 5_000,
            attachment: att1.clone(),
            seq: 0,
            data: b64u(b"echo AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA_END\n"),
        };
        let (_, flood_raw) =
            build_terminal_message(&list, &client, &machine.device, &flood, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&flood_raw).unwrap(), &resolver, now)
            .await
            .unwrap();

        let wait_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(snap) = mgr.snapshot_output(&binding1.terminal, 0) {
                if snap.start > 0 && snap.end > 40 {
                    break;
                }
            }
            assert!(tokio::time::Instant::now() < wait_deadline);
            let _ = tokio::time::timeout(Duration::from_millis(50), out_notify.notified()).await;
        }

        // Attach with cursor beyond end -> InvalidCursor.
        let bad_attach = TerminalBody::OpenAttach {
            binding: binding1.clone(),
            expires_at: now + 5_000,
            after: 999_999,
        };
        let (bad_id, bad_raw) =
            build_terminal_message(&list, &client, &machine.device, &bad_attach, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&bad_raw).unwrap(), &resolver, now)
            .await
            .unwrap();

        // Attach with after=0 when start>0 -> receives OutputOpenOk + OutputGap + OutputData!
        let replay_attach = TerminalBody::OpenAttach {
            binding: binding1.clone(),
            expires_at: now + 5_000,
            after: 0,
        };
        let (rep_id, rep_raw) =
            build_terminal_message(&list, &client, &machine.device, &replay_attach, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&rep_raw).unwrap(), &resolver, now)
            .await
            .unwrap();

        let mut saw_invalid_cursor = false;
        let mut saw_replay_ok = false;
        let mut saw_gap = false;
        let mut att2 = String::new();
        {
            let frames = outbound.lock().unwrap();
            while idx < frames.len() {
                let val: Value = serde_json::from_str(&frames[idx].json).unwrap();
                idx += 1;
                let opened = open_terminal_message(
                    &val,
                    &mut client_list,
                    &client,
                    Utc::now().timestamp_millis(),
                )
                .unwrap();
                match opened.body {
                    TerminalBody::OutputOpenError {
                        reply_to, error, ..
                    } if reply_to == bad_id => {
                        assert_eq!(error, TerminalErrorCode::InvalidCursor);
                        saw_invalid_cursor = true;
                    }
                    TerminalBody::OutputOpenOk {
                        reply_to,
                        attachment,
                        start,
                        end,
                        ..
                    } if reply_to == rep_id => {
                        assert!(start > 0 && start < end);
                        att2 = attachment;
                        saw_replay_ok = true;
                    }
                    TerminalBody::OutputGap {
                        attachment,
                        gap_from,
                        gap_to,
                        ..
                    } if attachment == att2 => {
                        assert_eq!(gap_from, 0);
                        assert!(gap_to > 0);
                        saw_gap = true;
                    }
                    _ => {}
                }
            }
        }
        assert!(saw_invalid_cursor);
        assert!(saw_replay_ok);
        assert!(saw_gap);

        // Policy disable immediately withdraws capability and terminates live terminal.
        let disable_body = json!({
            "op": "terminal_policy_set",
            "mode": "disabled",
            "ifRevision": 0,
            "expiresAt": now + 30_000
        });
        let snap = mgr.handle_terminal_policy_set_at(&disable_body, now).unwrap();
        assert_eq!(snap.mode, TerminalPolicyMode::Disabled);
        assert!(mgr.instance_id().is_none());
        assert_eq!(mgr.active_count(), 0);

        // Fresh open while disabled returns TerminalDisabled.
        let binding3 = TerminalBinding {
            terminal: terminal_handle(),
            ..binding1
        };
        let open3 = TerminalBody::OpenCreate {
            binding: binding3,
            expires_at: now + 5_000,
            cols: 80,
            rows: 24,
        };
        let (open3_id, open3_raw) =
            build_terminal_message(&list, &client, &machine.device, &open3, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&open3_raw).unwrap(), &resolver, now)
            .await
            .unwrap();

        let mut saw_disabled = false;
        {
            let frames = outbound.lock().unwrap();
            while idx < frames.len() {
                let val: Value = serde_json::from_str(&frames[idx].json).unwrap();
                idx += 1;
                let opened = open_terminal_message(
                    &val,
                    &mut client_list,
                    &client,
                    Utc::now().timestamp_millis(),
                )
                .unwrap();
                if let TerminalBody::OutputOpenError {
                    reply_to, error, ..
                } = opened.body
                {
                    if reply_to == open3_id && error == TerminalErrorCode::TerminalDisabled {
                        saw_disabled = true;
                    }
                }
            }
        }
        assert!(saw_disabled);

        mgr.shutdown_all().await;
    }

    #[test]
    fn is_terminal_op_and_strict_schema_validation() {
        for op in [
            "terminal_open",
            "terminal_input",
            "terminal_resize",
            "terminal_close",
            "terminal_output",
            "terminal_exit",
        ] {
            assert!(is_terminal_op(op));
        }
        assert!(!is_terminal_op("terminal_policy_set"));
        assert!(!is_terminal_op("send"));

        let bad_dim = json!({
            "op": "terminal_open",
            "ckpt": { "account": "acc_demo", "seq": 1, "hash": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
            "thread": "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            "machine": "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            "project": "prj_demo",
            "epoch": 0,
            "terminal": terminal_handle(),
            "instance": terminal_handle(),
            "expiresAt": 1000,
            "cols": 0,
            "rows": 24
        });
        assert!(parse_terminal_body(&bad_dim).is_err());

        let bad_gap = json!({
            "op": "terminal_output",
            "ckpt": { "account": "acc_demo", "seq": 1, "hash": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
            "thread": "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            "machine": "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            "project": "prj_demo",
            "epoch": 0,
            "terminal": terminal_handle(),
            "instance": terminal_handle(),
            "expiresAt": 1000,
            "attachment": terminal_handle(),
            "gapFrom": 10,
            "gapTo": 10
        });
        assert!(parse_terminal_body(&bad_gap).is_err());

        let valid_exit = json!({
            "op": "terminal_exit",
            "ckpt": { "account": "acc_demo", "seq": 1, "hash": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
            "thread": "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            "machine": "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            "project": "prj_demo",
            "epoch": 0,
            "terminal": terminal_handle(),
            "instance": terminal_handle(),
            "expiresAt": 1000,
            "attachment": terminal_handle(),
            "end": 42,
            "code": null,
            "signal": "SIGTERM",
            "reason": "closed"
        });
        assert!(parse_terminal_body(&valid_exit).is_ok());

        let bad_sig_exit = json!({
            "op": "terminal_exit",
            "ckpt": { "account": "acc_demo", "seq": 1, "hash": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
            "thread": "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            "machine": "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            "project": "prj_demo",
            "epoch": 0,
            "terminal": terminal_handle(),
            "instance": terminal_handle(),
            "expiresAt": 1000,
            "attachment": terminal_handle(),
            "end": 42,
            "code": null,
            "signal": "TERM",
            "reason": "closed"
        });
        assert!(parse_terminal_body(&bad_sig_exit).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_close_wire_op_and_project_veto_enforcement() {
        let home = tempdir().unwrap();
        let proj_dir = tempdir().unwrap();
        let (account, client, machine, list) = test_identity_setup();
        let shared_list = Arc::new(Mutex::new(list.clone()));
        let policy = TerminalPolicyState::load(home.path());
        let instance = policy.instance_id().unwrap().to_owned();

        let outbound: Arc<Mutex<Vec<TerminalOutboundFrame>>> = Arc::new(Mutex::new(Vec::new()));
        let out_notify = Arc::new(tokio::sync::Notify::new());
        let out_sink = {
            let outbound = Arc::clone(&outbound);
            let out_notify = Arc::clone(&out_notify);
            Arc::new(move |frame: TerminalOutboundFrame| {
                outbound.lock().unwrap().push(frame);
                out_notify.notify_waiters();
                true
            }) as TerminalFrameSink
        };

        let mut cfg = TerminalManagerConfig::default();
        cfg.max_terminals = 1;
        cfg.max_client_terminals = 1;
        cfg.shell_override = Some((PathBuf::from("/bin/sh"), vec![]));
        cfg.signal_grace = Duration::from_millis(100);
        cfg.reap_poll_interval = Duration::from_secs(60);

        let mgr = TerminalManager::new(
            cfg,
            machine.clone(),
            Arc::clone(&shared_list),
            policy,
            out_sink,
        );
        let resolver = StaticProjectResolver::new().register("prj_close", proj_dir.path());
        let thread = thread_id_of(&account, &machine.device, &b64u(&[5u8; 16])).unwrap();
        let binding = TerminalBinding {
            thread,
            machine: machine.device.clone(),
            project: "prj_close".into(),
            epoch: 0,
            terminal: terminal_handle(),
            instance,
        };

        let now = Utc::now().timestamp_millis();
        let open = TerminalBody::OpenCreate {
            binding: binding.clone(),
            expires_at: now + 5_000,
            cols: 80,
            rows: 24,
        };
        let (_, open_raw) =
            build_terminal_message(&list, &client, &machine.device, &open, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&open_raw).unwrap(), &resolver, now)
            .await
            .unwrap();

        let mut client_list = list.clone();
        let mut idx = 0usize;
        let att = {
            let frames = outbound.lock().unwrap();
            let val: Value = serde_json::from_str(&frames[idx].json).unwrap();
            idx += 1;
            match open_terminal_message(&val, &mut client_list, &client, now)
                .unwrap()
                .body
            {
                TerminalBody::OutputOpenOk { attachment, .. } => attachment,
                other => panic!("expected OutputOpenOk, got {other:?}"),
            }
        };

        // Explicit terminal_close wire frame.
        let close = TerminalBody::Close {
            binding: binding.clone(),
            expires_at: now + 5_000,
            attachment: att,
            seq: 0,
        };
        let (_, close_raw) =
            build_terminal_message(&list, &client, &machine.device, &close, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&close_raw).unwrap(), &resolver, now)
            .await
            .unwrap();

        let exit_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut got_closed = false;
        while tokio::time::Instant::now() < exit_deadline && !got_closed {
            {
                let frames = outbound.lock().unwrap();
                while idx < frames.len() {
                    let val: Value = serde_json::from_str(&frames[idx].json).unwrap();
                    idx += 1;
                    let opened = open_terminal_message(
                        &val,
                        &mut client_list,
                        &client,
                        Utc::now().timestamp_millis(),
                    )
                    .unwrap();
                    if let TerminalBody::Exit { reason, .. } = opened.body {
                        if reason == TerminalExitReason::Closed {
                            got_closed = true;
                        }
                    }
                }
            }
            if !got_closed {
                let _ =
                    tokio::time::timeout(Duration::from_millis(50), out_notify.notified()).await;
            }
        }
        assert!(got_closed, "expected terminal_exit(closed)");

        // Reopen immediately evicts the retained closed session even at max_terminals=1.
        let binding2 = TerminalBinding {
            terminal: terminal_handle(),
            ..binding.clone()
        };
        let open2 = TerminalBody::OpenCreate {
            binding: binding2,
            expires_at: now + 5_000,
            cols: 80,
            rows: 24,
        };
        let (open2_id, open2_raw) =
            build_terminal_message(&list, &client, &machine.device, &open2, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&open2_raw).unwrap(), &resolver, now)
            .await
            .unwrap();
        let mut reopened_ok = false;
        {
            let frames = outbound.lock().unwrap();
            while idx < frames.len() {
                let val: Value = serde_json::from_str(&frames[idx].json).unwrap();
                idx += 1;
                let opened = open_terminal_message(
                    &val,
                    &mut client_list,
                    &client,
                    Utc::now().timestamp_millis(),
                )
                .unwrap();
                if let TerminalBody::OutputOpenOk { reply_to, .. } = opened.body {
                    if reply_to == open2_id {
                        reopened_ok = true;
                    }
                }
            }
        }
        assert!(reopened_ok, "expected reopen to evict retained closed slot");

        // Project veto immediately drops active terminal and rejects new open with TerminalDenied.
        mgr.set_veto("prj_close", &client.device, true).unwrap();
        assert_eq!(mgr.active_count(), 0);

        let binding3 = TerminalBinding {
            terminal: terminal_handle(),
            ..binding
        };
        let open3 = TerminalBody::OpenCreate {
            binding: binding3,
            expires_at: now + 5_000,
            cols: 80,
            rows: 24,
        };
        let (open3_id, open3_raw) =
            build_terminal_message(&list, &client, &machine.device, &open3, None).unwrap();
        mgr.handle_direct_frame_at(&serde_json::from_str(&open3_raw).unwrap(), &resolver, now)
            .await
            .unwrap();

        let mut saw_denied = false;
        {
            let frames = outbound.lock().unwrap();
            while idx < frames.len() {
                let val: Value = serde_json::from_str(&frames[idx].json).unwrap();
                idx += 1;
                let opened = open_terminal_message(
                    &val,
                    &mut client_list,
                    &client,
                    Utc::now().timestamp_millis(),
                )
                .unwrap();
                if let TerminalBody::OutputOpenError {
                    reply_to, error, ..
                } = opened.body
                {
                    if reply_to == open3_id && error == TerminalErrorCode::TerminalDenied {
                        saw_denied = true;
                    }
                }
            }
        }
        assert!(saw_denied, "expected TerminalDenied after project veto");

        mgr.shutdown_all().await;
    }
}
