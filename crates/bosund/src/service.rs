//! Service management (launchd / systemd), PID record verification, and codesign inspection.
//!
//! Wire- and filesystem-compatible with `apps/bosund/src/service.ts`, `apps/bosund/src/pidfile.ts`,
//! and `apps/client/ext/secure-store/src/staging_service.rs`.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use thiserror::Error;

use crate::config::{read_config, user_home, BosunPaths};
use crate::crypto::random_bytes;

pub const LAUNCHD_LABEL: &str = "dev.bosun.bosund";
pub const STAGING_LAUNCHD_LABEL: &str = "dev.bosun.bosund.staging";
pub const SYSTEMD_UNIT: &str = "bosund.service";
pub const STAGING_SYSTEMD_UNIT: &str = "bosund-staging.service";
pub const DEFAULT_STAGING_RELAY_URL: &str = "wss://bosun-relay.douni.one/ws";
const PINNED_STAGING_HOST: &str = "bosun-relay.douni.one";

#[derive(Debug, Error)]
pub enum ServiceError {
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("command `{cmd}` failed (exit {code:?}): {detail}")]
    CommandFailed {
        cmd: String,
        code: Option<i32>,
        detail: String,
    },
    #[error("launchd inspection failed: {0}")]
    LaunchdInspection(String),
    #[error("invalid service configuration: {0}")]
    InvalidInput(String),
    #[error("unsupported platform: {0}")]
    UnsupportedPlatform(String),
    #[error("cannot inspect process identity for pid {0}")]
    ProcessIdentityUnavailable(u32),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServicePlatform {
    Launchd,
    Systemd,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PidRecord {
    pub pid: u32,
    pub exe: String,
    #[serde(rename = "startedAt")]
    pub started_at: String,
    pub nonce: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchdJobStatus {
    pub loaded: bool,
    pub running: bool,
    pub pid: Option<u32>,
    pub disabled: bool,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub platform: ServicePlatform,
    pub unit_file: PathBuf,
    pub installed: bool,
    pub loaded: bool,
    pub running: bool,
    pub pid: Option<u32>,
    pub disabled: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchdPlistSpec {
    pub label: String,
    pub program_arguments: Vec<String>,
    pub home: PathBuf,
    pub bosun_home: PathBuf,
    pub log_path: PathBuf,
    pub path_env: Option<String>,
    pub staging_local: bool,
    pub staging_app_managed: bool,
    pub relay_url: Option<String>,
    pub live_relay_url: Option<String>,
    pub local_socket_dir: Option<PathBuf>,
    pub local_instance_id: Option<String>,
    pub local_generation: Option<u64>,
    pub local_build_number: Option<u64>,
    pub extra_env: Vec<(String, String)>,
}

impl LaunchdPlistSpec {
    pub fn new(
        label: impl Into<String>,
        program_arguments: Vec<String>,
        home: impl Into<PathBuf>,
        bosun_home: impl Into<PathBuf>,
        log_path: impl Into<PathBuf>,
    ) -> Self {
        Self {
            label: label.into(),
            program_arguments,
            home: home.into(),
            bosun_home: bosun_home.into(),
            log_path: log_path.into(),
            path_env: None,
            staging_local: false,
            staging_app_managed: false,
            relay_url: None,
            live_relay_url: None,
            local_socket_dir: None,
            local_instance_id: None,
            local_generation: None,
            local_build_number: None,
            extra_env: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemdUnitSpec {
    pub program_arguments: Vec<String>,
    pub home: PathBuf,
    pub bosun_home: PathBuf,
    pub log_path: PathBuf,
    pub path_env: Option<String>,
    pub staging_local: bool,
    pub relay_url: Option<String>,
    pub live_relay_url: Option<String>,
    pub system_uid: Option<u32>,
    pub extra_env: Vec<(String, String)>,
}

impl SystemdUnitSpec {
    pub fn new(
        program_arguments: Vec<String>,
        home: impl Into<PathBuf>,
        bosun_home: impl Into<PathBuf>,
        log_path: impl Into<PathBuf>,
    ) -> Self {
        Self {
            program_arguments,
            home: home.into(),
            bosun_home: bosun_home.into(),
            log_path: log_path.into(),
            path_env: None,
            staging_local: false,
            relay_url: None,
            live_relay_url: None,
            system_uid: None,
            extra_env: Vec::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Core utilities: UID, hashing, UUID v4, atomic private I/O, flock
// ---------------------------------------------------------------------------

#[cfg(unix)]
pub fn current_uid() -> u32 {
    // SAFETY: getuid is a POSIX syscall with no preconditions.
    unsafe { libc::getuid() as u32 }
}

#[cfg(not(unix))]
pub fn current_uid() -> u32 {
    0
}

pub fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex_encode_lower(&digest)
}

pub fn sha256_file_hex(path: &Path) -> Result<String, ServiceError> {
    let mut file = File::open(path).map_err(|source| ServiceError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|source| ServiceError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_encode_lower(&hasher.finalize()))
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Generates an RFC 4122 version-4 UUID using `crate::crypto::random_bytes::<16>()`.
pub fn uuid_v4() -> String {
    let mut bytes = random_bytes::<16>();
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
    let hex = hex_encode_lower(&bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

pub fn is_hex_lowercase(s: &str, expected_len: usize) -> bool {
    s.len() == expected_len
        && s.bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_team_id(team_id: &str) -> bool {
    team_id.len() == 10
        && team_id
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

pub fn is_account_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("acc_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn is_device_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("dev_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn create_private_dir(path: &Path) -> Result<(), ServiceError> {
    fs::create_dir_all(path).map_err(|source| ServiceError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|source| {
            ServiceError::Io {
                path: path.to_path_buf(),
                source,
            }
        })?;
    }
    Ok(())
}

/// Atomically writes `data` to `path` via an exclusive temp file with explicit permissions.
pub fn atomic_write_private(path: &Path, data: &[u8], mode: u32) -> Result<(), ServiceError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            create_private_dir(parent)?;
        }
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("tmp");
    let tmp_name = format!(".{file_name}.{}.tmp", uuid_v4());
    let tmp_path = path.with_file_name(tmp_name);

    let write_result = (|| -> Result<(), std::io::Error> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(mode);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode))?;
        }
        fs::rename(&tmp_path, path)?;
        Ok(())
    })();

    if let Err(source) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(ServiceError::Io {
            path: path.to_path_buf(),
            source,
        });
    }
    Ok(())
}

/// Guard holding an advisory `flock(LOCK_EX)` lock on a private lock file.
#[derive(Debug)]
pub struct FileLockGuard {
    _file: File,
}

#[cfg(target_os = "linux")]
impl Drop for FileLockGuard {
    fn drop(&mut self) {
        // Linux flock is tied to the open file description. A concurrent fork
        // can retain it until exec even with O_CLOEXEC. Release the lock at
        // the operation boundary, before closing our descriptor.
        let _ = self._file.unlock();
    }
}

#[cfg(unix)]
pub fn try_private_file_lock(path: &Path) -> Result<Option<FileLockGuard>, ServiceError> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            create_private_dir(parent)?;
        }
    }
    let mut opts = OpenOptions::new();
    opts.read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC);
    let file = opts.open(path).map_err(|source| ServiceError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    // SAFETY: fd is owned by `file` and valid for the duration of this call.
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc == 0 {
        Ok(Some(FileLockGuard { _file: file }))
    } else {
        Ok(None)
    }
}

#[cfg(not(unix))]
pub fn try_private_file_lock(path: &Path) -> Result<Option<FileLockGuard>, ServiceError> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(path)
        .map_err(|source| ServiceError::Io {
            path: path.to_path_buf(),
            source,
        })?;
    Ok(Some(FileLockGuard { _file: file }))
}

/// Returns `true` if `path` exists and another process currently holds an exclusive `flock` on it.
#[cfg(unix)]
pub fn existing_file_lock_held(path: &Path) -> bool {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;

    let Ok(file) = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    else {
        return false;
    };
    // SAFETY: fd is valid while `file` is open.
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    rc != 0
}

#[cfg(not(unix))]
pub fn existing_file_lock_held(_path: &Path) -> bool {
    false
}

// ---------------------------------------------------------------------------
// Daemon PATH assembly (`service_path`)
// ---------------------------------------------------------------------------

/// Decodes fish's `\xHH` hex escapes in `fish_variables`.
fn decode_fish_value(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 3 < bytes.len() && bytes[i + 1] == b'x' {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 2]), hex_nibble(bytes[i + 3])) {
                out.push((hi << 4) | lo);
                i += 4;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Extracts `fish_user_paths` from `<home>/.config/fish/fish_variables`, if present.
pub fn fish_user_paths(home: &Path) -> Vec<String> {
    let file = home.join(".config/fish/fish_variables");
    let Ok(text) = fs::read_to_string(&file) else {
        return Vec::new();
    };
    parse_fish_user_paths(&text)
}

pub fn parse_fish_user_paths(text: &str) -> Vec<String> {
    for line in text.lines() {
        let trimmed = line.trim_end_matches('\r');
        let Some(rest) = trimmed.strip_prefix("SETUVAR") else {
            continue;
        };
        let rest = rest.trim_start();
        let rest = rest.strip_prefix("--export").map(str::trim_start).unwrap_or(rest);
        if let Some(raw_val) = rest.strip_prefix("fish_user_paths:") {
            return decode_fish_value(raw_val)
                .split('\x1e')
                .filter(|p| p.starts_with('/'))
                .map(str::to_owned)
                .collect();
        }
    }
    Vec::new()
}

/// Assembles a clean, deduplicated daemon PATH for launchd/systemd units.
pub fn service_path(home: &Path) -> String {
    tool_dirs(home).join(":")
}

/// Directories where tools usually live, searched after PATH.
///
/// Matches `apps/bosund/src/runtimes.ts` (`defaultExtraDirs`) + `service.ts` (`servicePath`)
/// plus `~/.cargo/bin` and existing Antigravity CLI directories.
pub fn tool_dirs(home: &Path) -> Vec<String> {
    let mut dirs: Vec<String> = Vec::new();
    dirs.extend(fish_user_paths(home));

    let static_candidates: Vec<PathBuf> = vec![
        home.join(".local/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/share/mise/shims"),
        home.join(".bun/bin"),
        home.join(".npm-global/bin"),
        home.join(".cargo/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
        PathBuf::from("/usr/sbin"),
        PathBuf::from("/sbin"),
        PathBuf::from("/snap/bin"),
    ];
    for p in static_candidates {
        if let Some(s) = p.to_str() {
            dirs.push(s.to_owned());
        }
    }

    let optional_agy_dirs = [
        PathBuf::from("/Applications/Antigravity.app/Contents/Resources/app/bin"),
        home.join(".antigravity/antigravity/bin"),
    ];
    for dir in optional_agy_dirs {
        if dir.is_dir() {
            if let Some(s) = dir.to_str() {
                dirs.push(s.to_owned());
            }
        }
    }

    let mut seen = HashSet::new();
    let mut deduped = Vec::with_capacity(dirs.len());
    for dir in dirs {
        if dir.starts_with('/') && seen.insert(dir.clone()) {
            deduped.push(dir);
        }
    }
    deduped
}

pub fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(name) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `name` is a valid NUL-terminated string.
    path.is_file() && unsafe { libc::access(name.as_ptr(), libc::X_OK) } == 0
}

// ---------------------------------------------------------------------------
// Process identity & PID record files
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
#[link(name = "proc")]
extern "C" {
    fn proc_pidpath(
        pid: libc::c_int,
        buffer: *mut libc::c_void,
        buffersize: u32,
    ) -> libc::c_int;
}

#[cfg(target_os = "macos")]
fn darwin_exe_path(pid: u32) -> Option<String> {
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    let mut buf = vec![0u8; 4096]; // PROC_PIDPATHINFO_MAXSIZE
    // SAFETY: `buf` is a writable 4096-byte buffer owned by this stack frame.
    let n = unsafe {
        proc_pidpath(
            pid as libc::c_int,
            buf.as_mut_ptr() as *mut libc::c_void,
            buf.len() as u32,
        )
    };
    if n <= 0 {
        return None;
    }
    let len = (n as usize).min(buf.len());
    String::from_utf8(buf[..len].to_vec()).ok()
}

/// Returns `(exe_path, started_at)` for `pid`, matching `apps/bosund/src/pidfile.ts`.
#[cfg(target_os = "macos")]
pub fn current_process_identity(pid: u32) -> Option<(String, String)> {
    let exe = darwin_exe_path(pid)?;
    // Prefer `PROC_PIDTBSDINFO` directly (~5µs syscall, identical format to `TZ=UTC LC_ALL=C ps -o lstart=`),
    // avoiding a ~15ms `/bin/ps` subprocess spawn on every check.
    if let Some(started_at) = darwin_bsdinfo_lstart(pid) {
        return Some((exe, started_at));
    }
    let output = Command::new("/bin/ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .env_clear()
        .env("PATH", "/bin:/usr/bin")
        .env("LC_ALL", "C")
        .env("TZ", "UTC")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let started_at = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if started_at.is_empty() {
        return None;
    }
    Some((exe, started_at))
}

#[cfg(target_os = "macos")]
fn darwin_bsdinfo_lstart(pid: u32) -> Option<String> {
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: `info` is a valid zeroed `proc_bsdinfo` struct with exact byte size `size`.
    let rc = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast::<libc::c_void>(),
            size,
        )
    };
    if rc != size || info.pbi_start_tvsec == 0 {
        return None;
    }
    let secs = i64::try_from(info.pbi_start_tvsec).ok()?;
    let dt = chrono::DateTime::from_timestamp(secs, 0)?;
    Some(dt.format("%a %b %-d %H:%M:%S %Y").to_string())
}

#[cfg(target_os = "linux")]
pub fn current_process_identity(pid: u32) -> Option<(String, String)> {
    if pid == 0 {
        return None;
    }
    let link = fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let mut exe = link.to_str()?.to_owned();
    if let Some(stripped) = exe.strip_suffix(" (deleted)") {
        exe = stripped.to_owned();
    }
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let close_paren = stat.rfind(')')?;
    let after = stat.get(close_paren + 2..)?;
    let fields: Vec<&str> = after.split(' ').collect();
    let starttime = *fields.get(22 - 3)?;
    if starttime.is_empty() || !starttime.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .ok()?
        .trim()
        .to_owned();
    if boot_id.is_empty() {
        return None;
    }
    Some((exe, format!("{boot_id}:{starttime}")))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn current_process_identity(_pid: u32) -> Option<(String, String)> {
    None
}

/// Returns the real UID owning `pid`, or `None` if the process cannot be inspected.
#[cfg(target_os = "macos")]
pub fn read_process_uid(pid: u32) -> Option<u32> {
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: `info` is a valid zeroed `proc_bsdinfo` struct with exact byte size `size`.
    let rc = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast::<libc::c_void>(),
            size,
        )
    };
    if rc == size {
        return Some(info.pbi_uid);
    }
    let out = Command::new("/bin/ps")
        .args(["-o", "uid=", "-p", &pid.to_string()])
        .env_clear()
        .env("PATH", "/bin:/usr/bin")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).trim().parse::<u32>().ok()
}

#[cfg(target_os = "linux")]
pub fn read_process_uid(pid: u32) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    if pid == 0 {
        return None;
    }
    fs::metadata(format!("/proc/{pid}")).ok().map(|m| m.uid())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn read_process_uid(_pid: u32) -> Option<u32> {
    None
}

/// Sends a POSIX signal to `pid` (never allows `pid == 0` or negative/group targets).
#[cfg(unix)]
pub fn signal_process(pid: u32, sig: libc::c_int) -> Result<(), i32> {
    if pid == 0 || pid > i32::MAX as u32 {
        return Err(libc::EINVAL);
    }
    // SAFETY: `pid > 0` guarantees we only target a single process, never process group 0 or -1.
    let rc = unsafe { libc::kill(pid as libc::pid_t, sig) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EINVAL))
    }
}

#[cfg(not(unix))]
pub fn signal_process(_pid: u32, _sig: i32) -> Result<(), i32> {
    Err(1)
}

#[cfg(unix)]
pub fn is_process_alive(pid: u32) -> bool {
    match signal_process(pid, 0) {
        Ok(()) => true,
        Err(err) => err == libc::EPERM,
    }
}

#[cfg(not(unix))]
pub fn is_process_alive(_pid: u32) -> bool {
    false
}

/// Strictly parses a `PidRecord` JSON string (rejecting bare PIDs or unknown fields).
pub fn parse_pid_record(text: &str) -> Option<PidRecord> {
    let rec: PidRecord = serde_json::from_str(text).ok()?;
    if rec.pid == 0 || rec.exe.is_empty() || rec.started_at.is_empty() || rec.nonce.is_empty() {
        return None;
    }
    Some(rec)
}

/// Writes the current process's `PidRecord` atomically with mode `0600` to `paths.pid_file`.
pub fn write_pid_record(paths: &BosunPaths, nonce: &str) -> Result<PidRecord, ServiceError> {
    if nonce.is_empty() {
        return Err(ServiceError::InvalidInput("pid nonce cannot be empty".into()));
    }
    let pid = std::process::id();
    let (exe, started_at) = current_process_identity(pid)
        .ok_or(ServiceError::ProcessIdentityUnavailable(pid))?;
    let record = PidRecord {
        pid,
        exe,
        started_at,
        nonce: nonce.to_owned(),
    };
    create_private_dir(&paths.home)?;
    let mut payload = serde_json::to_string(&record)?;
    payload.push('\n');
    atomic_write_private(&paths.pid_file, payload.as_bytes(), 0o600)?;
    Ok(record)
}

pub fn read_pid_record(path: &Path) -> Option<PidRecord> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 8192 {
        return None;
    }
    let text = fs::read_to_string(path).ok()?;
    parse_pid_record(&text)
}

/// Removes `path` only if it currently parses as a valid `PidRecord` with `pid == expected_pid`.
pub fn remove_own_pid_record(path: &Path, expected_pid: u32) {
    if let Some(rec) = read_pid_record(path) {
        if rec.pid == expected_pid {
            let _ = fs::remove_file(path);
        }
    }
}

/// Writes `<BOSUN_HOME>/editor-machine-id` atomically with mode `0600`.
pub fn write_editor_machine_id(paths: &BosunPaths, device_id: &str) -> Result<(), ServiceError> {
    create_private_dir(&paths.home)?;
    let target = paths.home.join("editor-machine-id");
    atomic_write_private(&target, device_id.as_bytes(), 0o600)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppReadyRecord {
    pub commit: String,
    pub nonce: String,
    pub device: String,
}

/// Writes `<home_dir>/app-ready.json` atomically with mode `0600`, matching `staging-app-service.ts:90-92`.
pub fn write_app_ready(
    home_dir: &Path,
    commit: &str,
    nonce: &str,
    device: &str,
) -> Result<(), ServiceError> {
    create_private_dir(home_dir)?;
    let record = AppReadyRecord {
        commit: commit.to_owned(),
        nonce: nonce.to_owned(),
        device: device.to_owned(),
    };
    let json = serde_json::to_string(&record)?;
    atomic_write_private(&home_dir.join("app-ready.json"), json.as_bytes(), 0o600)
}

// ---------------------------------------------------------------------------
// Staging relay URL validation
// ---------------------------------------------------------------------------

fn is_relay_loopback(host: &str) -> bool {
    if host == "localhost" || host == "[::1]" || host == "::1" {
        return true;
    }
    if let Some(rest) = host.strip_prefix("127.") {
        let parts: Vec<&str> = rest.split('.').collect();
        if parts.len() == 3
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()))
        {
            return true;
        }
    }
    false
}

fn has_label_token(host: &str, targets: &[&str]) -> bool {
    host.split(|c| c == '.' || c == '-')
        .any(|token| targets.iter().any(|t| token.eq_ignore_ascii_case(t)))
}

fn parse_wss_authority(authority: &str) -> Result<(String, u16, bool), String> {
    if authority.is_empty() || authority.contains('@') || authority.contains('[') || authority.contains(']') {
        return Err("invalid staging relay authority".into());
    }
    let (host, port, explicit_port) = match authority.split_once(':') {
        Some((h, p)) => {
            if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
                return Err("invalid port in staging relay URL".into());
            }
            if p.starts_with('0') {
                return Err("non-canonical port in staging relay URL".into());
            }
            let parsed: u16 = p
                .parse()
                .map_err(|_| "port out of range in staging relay URL".to_owned())?;
            if parsed == 443 {
                return Err("default port 443 must be omitted in canonical wss:// URL".into());
            }
            (h, parsed, true)
        }
        None => (authority, 443, false),
    };
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-'))
        || host.starts_with('.')
        || host.ends_with('.')
        || host.starts_with('-')
        || host.ends_with('-')
        || host.contains("..")
    {
        return Err("invalid hostname in staging relay URL".into());
    }
    Ok((host.to_owned(), port, explicit_port))
}

/// Validates a canonical remote `wss://` staging relay URL (and optional `live` WSS origin),
/// matching `packages/identity/src/staging-relay.ts` (`stagingRelayEndpoints`).
pub fn is_valid_staging_relay(relay: &str, live: Option<&str>) -> Result<(), String> {
    let rest = relay
        .strip_prefix("wss://")
        .ok_or_else(|| "Staging requires a remote WSS account endpoint.".to_owned())?;
    let authority = rest
        .strip_suffix("/ws")
        .ok_or_else(|| "Use a canonical staging wss://.../ws URL.".to_owned())?;
    if authority.contains('/') || authority.contains('?') || authority.contains('#') {
        return Err("Use a canonical staging wss://.../ws URL.".into());
    }
    let (host, port, _explicit_port) = parse_wss_authority(authority)?;
    if is_relay_loopback(&host) {
        return Err("Staging requires a remote WSS account endpoint.".into());
    }
    if has_label_token(&host, &["prod", "production"]) {
        return Err("Production hostname is not allowed for staging relay.".into());
    }
    if !has_label_token(&host, &["staging", "preview"]) && host != PINNED_STAGING_HOST {
        return Err("Staging relay hostname must be a staging or preview host.".into());
    }

    if let Some(live_url) = live {
        let live_authority = live_url
            .strip_prefix("wss://")
            .ok_or_else(|| "Staging live relay must use wss://.".to_owned())?;
        if live_authority.contains('/') || live_authority.contains('?') || live_authority.contains('#')
        {
            return Err("Staging live relay must be a bare wss:// origin without a path.".into());
        }
        let (live_host, live_port, _) = parse_wss_authority(live_authority)?;
        if live_host != host || live_port == port {
            return Err(
                "The staging live relay must use a distinct WSS port on the staging account host."
                    .into(),
            );
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Unit rendering: launchd plist & systemd unit
// ---------------------------------------------------------------------------

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

fn push_env_unique(vars: &mut Vec<(String, String)>, key: impl Into<String>, value: impl Into<String>) {
    let key = key.into();
    let value = value.into();
    if let Some(existing) = vars.iter_mut().find(|(k, _)| *k == key) {
        existing.1 = value;
    } else {
        vars.push((key, value));
    }
}

/// Renders an Apple launchd plist XML matching `apps/bosund/src/service.ts` lines 104–151.
pub fn render_launchd_plist(spec: &LaunchdPlistSpec) -> String {
    let mut env_vars: Vec<(String, String)> = Vec::new();
    let path_val = spec
        .path_env
        .clone()
        .unwrap_or_else(|| service_path(&spec.home));
    push_env_unique(&mut env_vars, "PATH", path_val);
    push_env_unique(&mut env_vars, "HOME", spec.home.to_string_lossy().into_owned());
    push_env_unique(
        &mut env_vars,
        "BOSUN_HOME",
        spec.bosun_home.to_string_lossy().into_owned(),
    );
    push_env_unique(&mut env_vars, "DSH_TELEMETRY_DISABLED", "1");

    if spec.staging_local {
        push_env_unique(&mut env_vars, "BOSUN_STAGING_LOCAL", "1");
    }
    if spec.staging_app_managed {
        push_env_unique(&mut env_vars, "BOSUN_STAGING_APP_MANAGED", "1");
    }
    if let Some(ref relay) = spec.relay_url {
        push_env_unique(&mut env_vars, "BOSUN_RELAY_URL", relay.clone());
    }
    if let Some(ref live) = spec.live_relay_url {
        push_env_unique(&mut env_vars, "BOSUN_LIVE_RELAY_URL", live.clone());
    }
    if let Some(ref sock_dir) = spec.local_socket_dir {
        push_env_unique(
            &mut env_vars,
            "BOSUN_LOCAL_SOCKET_DIR",
            sock_dir.to_string_lossy().into_owned(),
        );
    }
    if let Some(ref instance_id) = spec.local_instance_id {
        push_env_unique(&mut env_vars, "BOSUN_LOCAL_INSTANCE_ID", instance_id.clone());
    }
    if let Some(gen) = spec.local_generation {
        push_env_unique(&mut env_vars, "BOSUN_LOCAL_GENERATION", gen.to_string());
    }
    if let Some(build) = spec.local_build_number {
        push_env_unique(&mut env_vars, "BOSUN_LOCAL_BUILD_NUMBER", build.to_string());
    }

    for (k, v) in &spec.extra_env {
        push_env_unique(&mut env_vars, k.clone(), v.clone());
    }

    let args_xml = spec
        .program_arguments
        .iter()
        .map(|arg| format!("    <string>{}</string>", xml_escape(arg)))
        .collect::<Vec<_>>()
        .join("\n");

    let env_xml = env_vars
        .iter()
        .map(|(k, v)| {
            format!(
                "    <key>{}</key>\n    <string>{}</string>",
                xml_escape(k),
                xml_escape(v)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let log_str = xml_escape(&spec.log_path.to_string_lossy());
    format!(
        concat!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n",
            "<plist version=\"1.0\">\n",
            "<dict>\n",
            "  <key>Label</key>\n",
            "  <string>{}</string>\n",
            "  <key>ProgramArguments</key>\n",
            "  <array>\n",
            "{}\n",
            "  </array>\n",
            "  <key>EnvironmentVariables</key>\n",
            "  <dict>\n",
            "{}\n",
            "  </dict>\n",
            "  <key>RunAtLoad</key>\n",
            "  <true/>\n",
            "  <key>KeepAlive</key>\n",
            "  <true/>\n",
            "  <key>ThrottleInterval</key>\n",
            "  <integer>10</integer>\n",
            "  <key>ProcessType</key>\n",
            "  <string>Background</string>\n",
            "  <key>StandardOutPath</key>\n",
            "  <string>{}</string>\n",
            "  <key>StandardErrorPath</key>\n",
            "  <string>{}</string>\n",
            "</dict>\n",
            "</plist>\n",
        ),
        xml_escape(&spec.label),
        args_xml,
        env_xml,
        log_str,
        log_str
    )
}

/// Quotes one systemd token and preserves literal `%` through specifier expansion.
fn systemd_quote(s: &str) -> String {
    let literal = s.replace('%', "%%");
    let bare_ok = !literal.is_empty()
        && literal.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'_' | b'@' | b'%' | b'+' | b'=' | b':' | b',' | b'.' | b'/' | b'-')
        });
    if bare_ok {
        return literal;
    }
    let escaped = literal.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

/// Renders a systemd service unit matching `apps/bosund/src/service.ts` lines 168–205.
pub fn render_systemd_unit(spec: &SystemdUnitSpec) -> String {
    let mut env_vars: Vec<(String, String)> = Vec::new();
    let path_val = spec
        .path_env
        .clone()
        .unwrap_or_else(|| service_path(&spec.home));
    push_env_unique(&mut env_vars, "PATH", path_val);
    push_env_unique(&mut env_vars, "HOME", spec.home.to_string_lossy().into_owned());
    push_env_unique(
        &mut env_vars,
        "BOSUN_HOME",
        spec.bosun_home.to_string_lossy().into_owned(),
    );
    push_env_unique(&mut env_vars, "DSH_TELEMETRY_DISABLED", "1");

    if spec.staging_local {
        push_env_unique(&mut env_vars, "BOSUN_STAGING_LOCAL", "1");
        let relay = spec
            .relay_url
            .clone()
            .unwrap_or_else(|| DEFAULT_STAGING_RELAY_URL.to_owned());
        push_env_unique(&mut env_vars, "BOSUN_RELAY_URL", relay);
        if let Some(ref live) = spec.live_relay_url {
            push_env_unique(&mut env_vars, "BOSUN_LIVE_RELAY_URL", live.clone());
        }
    }
    for (k, v) in &spec.extra_env {
        push_env_unique(&mut env_vars, k.clone(), v.clone());
    }

    let env_lines = env_vars
        .iter()
        .map(|(k, v)| format!("Environment={}", systemd_quote(&format!("{k}={v}"))))
        .collect::<Vec<_>>()
        .join("\n");

    let command = spec
        .program_arguments
        .iter()
        .map(|a| systemd_quote(a))
        .collect::<Vec<_>>()
        .join(" ");

    let log_path = spec.log_path.to_string_lossy().replace('%', "%%");
    let (user_line, stdout_line, stderr_line, wanted_by) = match spec.system_uid {
        Some(uid) => (
            format!("\nUser={uid}"),
            "journal".to_owned(),
            "journal".to_owned(),
            "multi-user.target",
        ),
        None => (
            String::new(),
            format!("append:{log_path}"),
            format!("append:{log_path}"),
            "default.target",
        ),
    };

    format!(
        "[Unit]\n\
Description=Bosun machine daemon\n\
After=network-online.target\n\
Wants=network-online.target\n\
\n\
[Service]\n\
Type=exec{user_line}\n\
ExecStart=:{command}\n\
{env_lines}\n\
Restart=always\n\
RestartSec=10\n\
StandardOutput={stdout_line}\n\
StandardError={stderr_line}\n\
\n\
[Install]\n\
WantedBy={wanted_by}\n"
    )
}

/// Ownership footer matching `apps/bosund/src/service.ts:207-210`.
pub fn managed_footer(platform: ServicePlatform, unit_body: &str) -> String {
    let digest = sha256_bytes_hex(unit_body.as_bytes());
    match platform {
        ServicePlatform::Launchd => format!("<!-- Managed by bosun sha256={digest} -->\n"),
        ServicePlatform::Systemd => format!("# Managed by bosun sha256={digest}\n"),
    }
}

pub fn render_managed_launchd_plist(spec: &LaunchdPlistSpec) -> String {
    let body = render_launchd_plist(spec);
    let footer = managed_footer(ServicePlatform::Launchd, &body);
    format!("{body}{footer}")
}

pub fn render_managed_systemd_unit(spec: &SystemdUnitSpec) -> String {
    let body = render_systemd_unit(spec);
    let footer = managed_footer(ServicePlatform::Systemd, &body);
    format!("{body}{footer}")
}

// ---------------------------------------------------------------------------
// Launchctl & codesign wrappers
// ---------------------------------------------------------------------------

pub fn launchd_plist_path(home: &Path, staging: bool) -> PathBuf {
    let label = if staging {
        STAGING_LAUNCHD_LABEL
    } else {
        LAUNCHD_LABEL
    };
    home.join("Library/LaunchAgents")
        .join(format!("{label}.plist"))
}

pub fn systemd_unit_path(home: &Path, staging: bool) -> PathBuf {
    let unit = if staging {
        STAGING_SYSTEMD_UNIT
    } else {
        SYSTEMD_UNIT
    };
    let config_home = env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    config_home.join("systemd/user").join(unit)
}

/// Parses `state = <state>` and `pid = <N>` from `launchctl print gui/<uid>/<label>`.
pub fn parse_launchctl_print(stdout: &str) -> (String, Option<u32>) {
    let mut state = String::new();
    let mut pid = None;
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("state = ") {
            if let Some(tok) = rest.split_whitespace().next() {
                state = tok.to_owned();
            }
        } else if let Some(rest) = trimmed.strip_prefix("pid = ") {
            if let Ok(parsed) = rest.trim().parse::<u32>() {
                if parsed > 0 {
                    pid = Some(parsed);
                }
            }
        }
    }
    if state.is_empty() {
        state = "unknown".to_owned();
    }
    (state, pid)
}

/// Parses `/bin/launchctl print-disabled gui/<uid>` output for `label`.
/// Returns `Some(true)` if disabled, `Some(false)` if enabled or absent, `None` if ambiguous/malformed.
pub fn parse_launchctl_disabled(stdout: &str, label: &str) -> Option<bool> {
    let mut matched: Option<bool> = None;
    for line in stdout.lines() {
        let Some((lhs, rhs)) = line.split_once("=>") else {
            continue;
        };
        let key = lhs.trim().trim_matches('"');
        if key != label {
            continue;
        }
        if matched.is_some() {
            return None; // ambiguous duplicate entry
        }
        let val = rhs.trim();
        matched = match val {
            "disabled" | "true" => Some(true),
            "enabled" | "false" => Some(false),
            _ => return None,
        };
    }
    Some(matched.unwrap_or(false))
}

pub fn launchctl_bootout(uid: u32, label: &str, plist_path: &Path) {
    let target = format!("gui/{uid}/{label}");
    let _ = Command::new("/bin/launchctl")
        .args(["bootout", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();

    if plist_path.exists() {
        let domain = format!("gui/{uid}");
        let _ = Command::new("/bin/launchctl")
            .args(["bootout", &domain])
            .arg(plist_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

pub fn launchctl_bootstrap(uid: u32, label: &str, plist_path: &Path) -> Result<(), ServiceError> {
    let domain = format!("gui/{uid}");
    let out = Command::new("/bin/launchctl")
        .args(["bootstrap", &domain])
        .arg(plist_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|source| ServiceError::Io {
            path: PathBuf::from("/bin/launchctl"),
            source,
        })?;
    if out.status.success() {
        return Ok(());
    }
    if launchctl_is_loaded(uid, label).is_some_and(|st| st.loaded) {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    Err(ServiceError::CommandFailed {
        cmd: format!("/bin/launchctl bootstrap {domain} {}", plist_path.display()),
        code: out.status.code(),
        detail,
    })
}

pub fn launchctl_kickstart(uid: u32, label: &str) -> Result<(), ServiceError> {
    let target = format!("gui/{uid}/{label}");
    let out = Command::new("/bin/launchctl")
        .args(["kickstart", "-k", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|source| ServiceError::Io {
            path: PathBuf::from("/bin/launchctl"),
            source,
        })?;
    if out.status.success() {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    Err(ServiceError::CommandFailed {
        cmd: format!("/bin/launchctl kickstart -k {target}"),
        code: out.status.code(),
        detail,
    })
}

/// Inspects `gui/<uid>/<label>` via `/bin/launchctl print` and `/bin/launchctl print-disabled`.
///
/// Returns `Some(LaunchdJobStatus)` when `launchctl` responds cleanly (with `loaded: false`
/// on exit code 113 and `disabled` parsed from `print-disabled`), or `None` if `launchctl`
/// is unavailable or returned an unexpected error.
pub fn launchctl_is_loaded(uid: u32, label: &str) -> Option<LaunchdJobStatus> {
    let target = format!("gui/{uid}/{label}");
    let domain = format!("gui/{uid}");

    let print_out = Command::new("/bin/launchctl")
        .args(["print", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .ok()?;
    let print_code = print_out.status.code()?;
    if print_code != 0 && print_code != 113 {
        return None;
    }

    let disabled_out = Command::new("/bin/launchctl")
        .args(["print-disabled", &domain])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .ok()?;
    if !disabled_out.status.success() {
        return None;
    }
    let disabled_stdout = String::from_utf8_lossy(&disabled_out.stdout);
    let disabled = parse_launchctl_disabled(&disabled_stdout, label)?;

    if print_code == 113 {
        return Some(LaunchdJobStatus {
            loaded: false,
            running: false,
            pid: None,
            disabled,
            state: "not loaded".to_owned(),
        });
    }

    let print_stdout = String::from_utf8_lossy(&print_out.stdout);
    let (state, pid) = parse_launchctl_print(&print_stdout);
    let running = state == "running";
    Some(LaunchdJobStatus {
        loaded: true,
        running,
        pid,
        disabled,
        state,
    })
}

pub fn parse_codesign_team_id(output: &str) -> Option<String> {
    for line in output.lines() {
        if let Some(raw) = line.trim().strip_prefix("TeamIdentifier=") {
            let team = raw.trim();
            if is_valid_team_id(team) {
                return Some(team.to_owned());
            }
        }
    }
    None
}

/// Strictly verifies a macOS binary's Apple Developer ID signature, bundle identifier, and Team ID.
#[cfg(target_os = "macos")]
pub fn verify_macos_codesign(bin: &Path, identifier: &str, team_id: &str) -> bool {
    if !is_valid_team_id(team_id)
        || identifier.is_empty()
        || identifier
            .bytes()
            .any(|b| b == b'"' || b == b'\\' || b < 0x20 || b == 0x7f)
    {
        return false;
    }
    let requirement = format!(
        "anchor apple generic and identifier \"{identifier}\" and certificate leaf[subject.OU] = \"{team_id}\" \
and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
    );
    Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict", &format!("-R={requirement}"), "--"])
        .arg(bin)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(not(target_os = "macos"))]
pub fn verify_macos_codesign(_bin: &Path, _identifier: &str, _team_id: &str) -> bool {
    false
}

/// Reads the 10-character Apple `TeamIdentifier` from `codesign --display --verbose=4`.
#[cfg(target_os = "macos")]
pub fn read_codesign_team_id(bin: &Path) -> Option<String> {
    let out = Command::new("/usr/bin/codesign")
        .args(["--display", "--verbose=4", "--"])
        .arg(bin)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    parse_codesign_team_id(&combined)
}

#[cfg(not(target_os = "macos"))]
pub fn read_codesign_team_id(_bin: &Path) -> Option<String> {
    None
}

// ---------------------------------------------------------------------------
// High-level user service installation, removal & status
// ---------------------------------------------------------------------------

pub fn prepare_daemon_log(paths: &BosunPaths) -> Result<(), ServiceError> {
    create_private_dir(&paths.home)?;
    create_private_dir(&paths.logs_dir)?;
    if !paths.daemon_log.exists() {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let _ = opts.open(&paths.daemon_log);
    }
    Ok(())
}

pub fn install_user_service(
    paths: &BosunPaths,
    bin_path: &Path,
    staging: bool,
) -> Result<PathBuf, ServiceError> {
    let home = user_home();
    if !home.is_absolute() || !bin_path.is_absolute() || !paths.home.is_absolute() {
        return Err(ServiceError::InvalidInput(
            "service paths must be absolute".into(),
        ));
    }
    prepare_daemon_log(paths)?;

    let cfg = read_config(paths).ok().flatten();
    let env_relay = env::var("BOSUN_ACCOUNT_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| env::var("BOSUN_RELAY_URL").ok().filter(|s| !s.is_empty()))
        .or_else(|| cfg.as_ref().and_then(|c| c.relay.clone()));
    let env_live = env::var("BOSUN_LIVE_RELAY_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| cfg.as_ref().and_then(|c| c.live_relay.clone()));

    let program_arguments = vec![bin_path.to_string_lossy().into_owned(), "daemon".to_owned()];

    #[cfg(target_os = "macos")]
    {
        let uid = current_uid();
        if uid == 0 {
            return Err(ServiceError::InvalidInput(
                "user service cannot be installed as root".into(),
            ));
        }
        let label = if staging {
            STAGING_LAUNCHD_LABEL
        } else {
            LAUNCHD_LABEL
        };
        let plist_path = launchd_plist_path(&home, staging);
        if let Some(parent) = plist_path.parent() {
            fs::create_dir_all(parent).map_err(|source| ServiceError::Io {
                path: parent.to_path_buf(),
                source,
            })?;
        }
        let mut spec = LaunchdPlistSpec::new(
            label,
            program_arguments,
            &home,
            &paths.home,
            &paths.daemon_log,
        );
        spec.staging_local = staging;
        if staging {
            let relay = env_relay.unwrap_or_else(|| DEFAULT_STAGING_RELAY_URL.to_owned());
            is_valid_staging_relay(&relay, env_live.as_deref())
                .map_err(ServiceError::InvalidInput)?;
            spec.relay_url = Some(relay);
            spec.live_relay_url = env_live;
        }
        let content = render_managed_launchd_plist(&spec);
        atomic_write_private(&plist_path, content.as_bytes(), 0o600)?;

        launchctl_bootout(uid, label, &plist_path);
        let _ = Command::new("/bin/launchctl")
            .args(["enable", &format!("gui/{uid}/{label}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        launchctl_bootstrap(uid, label, &plist_path)?;
        Ok(plist_path)
    }

    #[cfg(target_os = "linux")]
    {
        let unit_name = if staging {
            STAGING_SYSTEMD_UNIT
        } else {
            SYSTEMD_UNIT
        };
        let unit_file = systemd_unit_path(&home, staging);
        if let Some(parent) = unit_file.parent() {
            fs::create_dir_all(parent).map_err(|source| ServiceError::Io {
                path: parent.to_path_buf(),
                source,
            })?;
        }
        let mut spec =
            SystemdUnitSpec::new(program_arguments, &home, &paths.home, &paths.daemon_log);
        spec.staging_local = staging;
        if staging {
            let relay = env_relay.unwrap_or_else(|| DEFAULT_STAGING_RELAY_URL.to_owned());
            is_valid_staging_relay(&relay, env_live.as_deref())
                .map_err(ServiceError::InvalidInput)?;
            spec.relay_url = Some(relay);
            spec.live_relay_url = env_live;
        }
        let content = render_managed_systemd_unit(&spec);
        atomic_write_private(&unit_file, content.as_bytes(), 0o600)?;

        run_systemctl(&["--user", "daemon-reload"])?;
        run_systemctl(&["--user", "enable", "--now", "--", unit_name])?;
        run_systemctl(&["--user", "restart", "--", unit_name])?;
        Ok(unit_file)
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (program_arguments, env_relay, env_live, staging);
        Err(ServiceError::UnsupportedPlatform(
            env::consts::OS.to_owned(),
        ))
    }
}

pub fn uninstall_user_service(staging: bool) -> Result<(), ServiceError> {
    let home = user_home();

    #[cfg(target_os = "macos")]
    {
        let uid = current_uid();
        let label = if staging {
            STAGING_LAUNCHD_LABEL
        } else {
            LAUNCHD_LABEL
        };
        let plist_path = launchd_plist_path(&home, staging);
        launchctl_bootout(uid, label, &plist_path);
        if plist_path.exists() {
            fs::remove_file(&plist_path).map_err(|source| ServiceError::Io {
                path: plist_path,
                source,
            })?;
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let unit_name = if staging {
            STAGING_SYSTEMD_UNIT
        } else {
            SYSTEMD_UNIT
        };
        let unit_file = systemd_unit_path(&home, staging);
        let _ = run_systemctl(&["--user", "disable", "--now", "--", unit_name]);
        if unit_file.exists() {
            fs::remove_file(&unit_file).map_err(|source| ServiceError::Io {
                path: unit_file,
                source,
            })?;
        }
        let _ = run_systemctl(&["--user", "daemon-reload"]);
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (home, staging);
        Err(ServiceError::UnsupportedPlatform(
            env::consts::OS.to_owned(),
        ))
    }
}

pub fn service_status(staging: bool) -> ServiceStatus {
    let home = user_home();

    #[cfg(target_os = "macos")]
    {
        let uid = current_uid();
        let label = if staging {
            STAGING_LAUNCHD_LABEL
        } else {
            LAUNCHD_LABEL
        };
        let unit_file = launchd_plist_path(&home, staging);
        let installed = unit_file.exists();
        match launchctl_is_loaded(uid, label) {
            Some(job) => ServiceStatus {
                platform: ServicePlatform::Launchd,
                unit_file,
                installed,
                loaded: job.loaded,
                running: job.running,
                pid: job.pid,
                disabled: job.disabled,
                detail: job.state,
            },
            None => ServiceStatus {
                platform: ServicePlatform::Launchd,
                unit_file,
                installed,
                loaded: false,
                running: false,
                pid: None,
                disabled: false,
                detail: "unavailable".to_owned(),
            },
        }
    }

    #[cfg(target_os = "linux")]
    {
        let unit_name = if staging {
            STAGING_SYSTEMD_UNIT
        } else {
            SYSTEMD_UNIT
        };
        let unit_file = systemd_unit_path(&home, staging);
        let installed = unit_file.exists();
        let enabled = Command::new("systemctl")
            .args(["--user", "is-enabled", unit_name])
            .stdin(Stdio::null())
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .unwrap_or_default();
        let active = Command::new("systemctl")
            .args(["--user", "is-active", unit_name])
            .stdin(Stdio::null())
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .unwrap_or_default();
        let loaded = enabled == "enabled" || enabled == "enabled-runtime";
        let running = active == "active";
        let disabled = enabled == "disabled" || enabled == "masked";
        let detail = format!(
            "{}, {}",
            if enabled.is_empty() { "unknown" } else { &enabled },
            if active.is_empty() { "unknown" } else { &active }
        );
        ServiceStatus {
            platform: ServicePlatform::Systemd,
            unit_file,
            installed,
            loaded,
            running,
            pid: None,
            disabled,
            detail,
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (home, staging);
        ServiceStatus {
            platform: ServicePlatform::Systemd,
            unit_file: PathBuf::new(),
            installed: false,
            loaded: false,
            running: false,
            pid: None,
            disabled: false,
            detail: "unsupported".to_owned(),
        }
    }
}

#[cfg(target_os = "linux")]
fn run_systemctl(args: &[&str]) -> Result<(), ServiceError> {
    let out = Command::new("systemctl")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|source| ServiceError::Io {
            path: PathBuf::from("systemctl"),
            source,
        })?;
    if out.status.success() {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    Err(ServiceError::CommandFailed {
        cmd: format!("systemctl {}", args.join(" ")),
        code: out.status.code(),
        detail,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[cfg(target_os = "linux")]
    #[test]
    fn private_lock_releases_even_if_a_child_still_holds_the_descriptor() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(".operator.lock");
        let guard = try_private_file_lock(&path).unwrap().unwrap();
        // A fork in another thread can retain the same open file description until exec.
        let inherited = guard._file.try_clone().unwrap();
        assert!(try_private_file_lock(&path).unwrap().is_none());
        drop(guard);
        let next = try_private_file_lock(&path).unwrap().expect("operation has finished");
        drop(inherited);
        assert!(try_private_file_lock(&path).unwrap().is_none());
        drop(next);
        assert!(try_private_file_lock(&path).unwrap().is_some());
    }

    #[test]
    fn service_path_includes_fish_user_paths_standard_dirs_and_deduplicates() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let fish_dir = home.join(".config/fish");
        fs::create_dir_all(&fish_dir).unwrap();
        fs::write(
            fish_dir.join("fish_variables"),
            "# fish vars\nSETUVAR --export fish_user_paths:/custom/fish/bin\\x1e/opt/homebrew/bin\\x1erelative/ignored\\x1e/custom/with\\x20space\n",
        )
        .unwrap();

        let agy_dir = home.join(".antigravity/antigravity/bin");
        fs::create_dir_all(&agy_dir).unwrap();

        let path = service_path(home);
        let parts: Vec<&str> = path.split(':').collect();
        assert_eq!(parts[0], "/custom/fish/bin");
        assert!(parts.contains(&"/opt/homebrew/bin"));
        assert!(parts.contains(&"/custom/with space"));
        assert!(!parts.contains(&"relative/ignored"));
        assert!(parts.contains(&home.join(".local/bin").to_str().unwrap()));
        assert!(parts.contains(&home.join(".local/share/mise/shims").to_str().unwrap()));
        assert!(parts.contains(&home.join(".bun/bin").to_str().unwrap()));
        assert!(parts.contains(&home.join(".npm-global/bin").to_str().unwrap()));
        assert!(parts.contains(&home.join(".cargo/bin").to_str().unwrap()));
        assert!(parts.contains(&"/usr/bin"));
        assert!(parts.contains(&"/bin"));
        assert!(parts.contains(&"/usr/sbin"));
        assert!(parts.contains(&"/sbin"));
        assert!(parts.contains(&"/snap/bin"));
        assert!(parts.contains(&agy_dir.to_str().unwrap()));

        // Verify deduplication (/opt/homebrew/bin appeared in fish_user_paths and standard list).
        let hb_count = parts.iter().filter(|&&p| p == "/opt/homebrew/bin").count();
        assert_eq!(hb_count, 1);
    }

    #[test]
    fn render_launchd_plist_matches_exact_apple_plist_format_and_escapes_xml() {
        let mut spec = LaunchdPlistSpec::new(
            STAGING_LAUNCHD_LABEL,
            vec!["/Users/a&b/Library/Application Support/Bosun Staging/Local Mode/bosund".into(), "daemon".into()],
            "/Users/a&b",
            "/Users/a&b/Library/Application Support/Bosun Staging/Local Mode/state",
            "/Users/a&b/Library/Application Support/Bosun Staging/Local Mode/state/logs/bosund.log",
        );
        spec.path_env = Some("/usr/local/bin:/usr/bin:/bin".into());
        spec.staging_local = true;
        spec.staging_app_managed = false;
        spec.relay_url = Some("wss://staging.example.test/ws".into());
        spec.live_relay_url = Some("wss://staging.example.test:8443".into());
        spec.local_socket_dir =
            Some(PathBuf::from("/Users/a&b/Library/Application Support/Bosun Staging/run"));
        spec.local_instance_id = Some("inst-123".into());
        spec.local_generation = Some(4);
        spec.local_build_number = Some(42);

        let xml = render_launchd_plist(&spec);
        assert!(xml.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist"));
        assert!(xml.contains("<key>Label</key>\n  <string>dev.bosun.bosund.staging</string>"));
        assert!(xml.contains("<string>/Users/a&amp;b/Library/Application Support/Bosun Staging/Local Mode/bosund</string>"));
        assert!(xml.contains("<key>DSH_TELEMETRY_DISABLED</key>\n    <string>1</string>"));
        assert!(xml.contains("<key>BOSUN_STAGING_LOCAL</key>\n    <string>1</string>"));
        assert!(!xml.contains("BOSUN_STAGING_APP_MANAGED"));
        assert!(xml.contains("<key>BOSUN_RELAY_URL</key>\n    <string>wss://staging.example.test/ws</string>"));
        assert!(xml.contains("<key>BOSUN_LIVE_RELAY_URL</key>\n    <string>wss://staging.example.test:8443</string>"));
        assert!(xml.contains("<key>BOSUN_LOCAL_SOCKET_DIR</key>"));
        assert!(xml.contains("<key>BOSUN_LOCAL_INSTANCE_ID</key>\n    <string>inst-123</string>"));
        assert!(xml.contains("<key>BOSUN_LOCAL_GENERATION</key>\n    <string>4</string>"));
        assert!(xml.contains("<key>BOSUN_LOCAL_BUILD_NUMBER</key>\n    <string>42</string>"));
        assert!(xml.contains("<key>RunAtLoad</key>\n  <true/>"));
        assert!(xml.contains("<key>KeepAlive</key>\n  <true/>"));
        assert!(xml.contains("<key>ThrottleInterval</key>\n  <integer>10</integer>"));
        assert!(xml.contains("<key>ProcessType</key>\n  <string>Background</string>"));
        assert!(xml.ends_with("</dict>\n</plist>\n"));

        let managed = render_managed_launchd_plist(&spec);
        assert!(managed.contains("<!-- Managed by bosun sha256="));
    }

    #[test]
    fn render_systemd_unit_matches_service_ts_format_and_quotes_correctly() {
        let mut spec = SystemdUnitSpec::new(
            vec!["/home/alice/my dir/bosund".into(), "daemon".into()],
            "/home/alice",
            "/home/alice/.bosun",
            "/home/alice/.bosun/logs/bosund%log.log",
        );
        spec.path_env = Some("/usr/local/bin:/usr/bin:/bin".into());

        let unit = render_systemd_unit(&spec);
        assert!(unit.contains("[Unit]\nDescription=Bosun machine daemon\n"));
        assert!(unit.contains("Type=exec\n"));
        assert!(unit.contains("ExecStart=:\"/home/alice/my dir/bosund\" daemon\n"));
        assert!(unit.contains("Environment=PATH=/usr/local/bin:/usr/bin:/bin\n"));
        assert!(unit.contains("Environment=DSH_TELEMETRY_DISABLED=1\n"));
        assert!(unit.contains("Restart=always\nRestartSec=10\n"));
        assert!(unit.contains("StandardOutput=append:/home/alice/.bosun/logs/bosund%%log.log\n"));
        assert!(unit.contains("StandardError=append:/home/alice/.bosun/logs/bosund%%log.log\n"));
        assert!(unit.ends_with("[Install]\nWantedBy=default.target\n"));

        let managed = render_managed_systemd_unit(&spec);
        assert!(managed.contains("# Managed by bosun sha256="));
    }

    #[test]
    fn pid_record_roundtrip_editor_machine_id_and_app_ready() {
        let dir = tempdir().unwrap();
        let paths = BosunPaths::new(dir.path());
        let nonce = uuid_v4();
        assert_eq!(nonce.len(), 36);
        assert_eq!(&nonce[14..15], "4");

        let rec = write_pid_record(&paths, &nonce).unwrap();
        assert_eq!(rec.pid, std::process::id());
        assert_eq!(rec.nonce, nonce);
        assert!(!rec.exe.is_empty());
        assert!(!rec.started_at.is_empty());

        let loaded = read_pid_record(&paths.pid_file).unwrap();
        assert_eq!(loaded, rec);

        // Verify JSON wire keys match TS `pidfile.ts` (`startedAt` camelCase).
        let raw = fs::read_to_string(&paths.pid_file).unwrap();
        assert!(raw.contains("\"startedAt\""));
        assert!(parse_pid_record("12345").is_none());
        assert!(parse_pid_record(r#"{"pid":1,"exe":"/bin/a","startedAt":"t","nonce":"n","extra":1}"#).is_none());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&paths.pid_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Non-matching PID must not delete record.
        remove_own_pid_record(&paths.pid_file, rec.pid + 999);
        assert!(paths.pid_file.exists());
        // Matching PID removes record.
        remove_own_pid_record(&paths.pid_file, rec.pid);
        assert!(!paths.pid_file.exists());

        // editor-machine-id & app-ready.json
        write_editor_machine_id(&paths, "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        assert_eq!(
            fs::read_to_string(paths.home.join("editor-machine-id")).unwrap(),
            "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa"
        );
        write_app_ready(&paths.home, &"a".repeat(40), &nonce, "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa")
            .unwrap();
        let ready: AppReadyRecord =
            serde_json::from_str(&fs::read_to_string(paths.home.join("app-ready.json")).unwrap())
                .unwrap();
        assert_eq!(ready.commit, "a".repeat(40));
        assert_eq!(ready.nonce, nonce);
        assert_eq!(ready.device, "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    }

    #[test]
    fn parses_launchctl_print_and_disabled_and_codesign_output() {
        let print_sample = r#"
gui/501/dev.bosun.bosund.staging = {
    active count = 1
    path = /Users/me/Library/LaunchAgents/dev.bosun.bosund.staging.plist
    state = running
    pid = 4242
}
"#;
        let (state, pid) = parse_launchctl_print(print_sample);
        assert_eq!(state, "running");
        assert_eq!(pid, Some(4242));

        let disabled_sample = r#"
disabled services = {
    "dev.bosun.bosund.staging" => disabled
    "dev.bosun.bosund" => enabled
}
"#;
        assert_eq!(
            parse_launchctl_disabled(disabled_sample, STAGING_LAUNCHD_LABEL),
            Some(true)
        );
        assert_eq!(
            parse_launchctl_disabled(disabled_sample, LAUNCHD_LABEL),
            Some(false)
        );
        assert_eq!(
            parse_launchctl_disabled(disabled_sample, "dev.bosun.unknown"),
            Some(false)
        );

        let codesign_sample = "Executable=/Applications/Bosun Staging.app/Contents/Helpers/bosund\nIdentifier=dev.bosun.bosund.staging\nTeamIdentifier=ABCDE12345\n";
        assert_eq!(
            parse_codesign_team_id(codesign_sample),
            Some("ABCDE12345".into())
        );
        assert_eq!(parse_codesign_team_id("TeamIdentifier=notset\n"), None);
    }

    #[test]
    fn staging_relay_validation_enforces_remote_wss_and_non_production() {
        assert!(is_valid_staging_relay("wss://staging.example.test/ws", None).is_ok());
        assert!(is_valid_staging_relay(
            "wss://staging.example.test/ws",
            Some("wss://staging.example.test:8443")
        )
        .is_ok());
        assert!(is_valid_staging_relay(DEFAULT_STAGING_RELAY_URL, None).is_ok());
        assert!(is_valid_staging_relay("wss://preview.bosun.dev/ws", None).is_ok());

        // Rejects non-wss, loopback, production, wrong path, bad live relay.
        assert!(is_valid_staging_relay("ws://staging.example.test/ws", None).is_err());
        assert!(is_valid_staging_relay("wss://127.0.0.1/ws", None).is_err());
        assert!(is_valid_staging_relay("wss://localhost/ws", None).is_err());
        assert!(is_valid_staging_relay("wss://prod.bosun.dev/ws", None).is_err());
        assert!(is_valid_staging_relay("wss://staging.example.test/other", None).is_err());
        assert!(is_valid_staging_relay("wss://staging.example.test:443/ws", None).is_err());
        assert!(is_valid_staging_relay(
            "wss://staging.example.test/ws",
            Some("wss://staging.example.test")
        )
        .is_err());
        assert!(is_valid_staging_relay(
            "wss://staging.example.test/ws",
            Some("wss://other.staging.example.test:8443")
        )
        .is_err());
    }

    #[test]
    fn sha256_file_hex_matches_known_digest() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("bin");
        fs::write(&file, b"hello bosun").unwrap();
        let digest = sha256_file_hex(&file).unwrap();
        assert_eq!(digest, sha256_bytes_hex(b"hello bosun"));
        assert!(is_hex_lowercase(&digest, 64));
    }
}
