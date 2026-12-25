//! Embedded local-only v0 relay broker over Unix domain socket (`local-relay.sock`) and in-process channels.
//!
//! Speaks the exact Bosun v0 relay protocol without opening any TCP port or touching the network
//! (protocol §11.15). Enforces `0700` socket dir, `0600` socket file, inode pinning, same-UID
//! kernel peer credentials, macOS Apple codesign + TeamIdentifier + channel identifier verification
//! (with bounded 60s LRU cache), Ed25519 challenge-response against the signed `DeviceList`, and
//! `daemonInstanceId` fencing.

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::Write;
use std::os::unix::fs::{FileExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tracing::{debug, warn};

use crate::crypto::{
    b64u, canonicalize, ed25519_verify, from_b64u, from_b64u_fixed, genesis_hash, is_account_id,
    is_device_id, random_bytes, record_hash, relay_auth_digest, DeviceIdentity, DeviceRole,
    RelayAuthChallenge,
};
use crate::identity_ext::{
    empty_meta_cursor, entry_hash, equal_meta_cursor, extend_meta_cursor, is_blob_id, is_direct_id,
    is_meta_subscription_id, is_terminal_envelope_id, join_request, meta_envelope_digest,
    open_grant, parse_checkpoint, parse_command_envelope, parse_device_entry,
    parse_discovery_envelope, parse_frame_envelope, parse_grant, parse_meta_envelope,
    parse_meta_stream_cursor, parse_record_envelope, parse_thread_delete_status,
    parse_thread_deleted, parse_thread_deletions, require_account_settings_write_key,
    verify_account_setting_envelope, verify_discovery_envelope, verify_grant,
    verify_thread_deleted_envelope, DeviceList, IdentityError, ListCheckpoint, MetaStreamCursor,
    MAX_DIRECT_BYTES, MAX_SAFE_INTEGER, META_PAGE_BYTES, META_PAGE_ROWS,
    THREAD_DELETION_PAGE_BYTES, THREAD_DELETION_PAGE_ROWS,
};
use crate::protocol::PROTOCOL_VERSION;

mod door;
pub(crate) use door::ReadRecords;
use door::Door;

/// Synthetic relay URL bound to local-mode Ed25519 challenge-response (never dialed over TCP).
pub const LOCAL_RELAY_URL: &str = "ws://127.0.0.1/ws";
/// WHATWG URL origin of `LOCAL_RELAY_URL` (`new URL("ws://127.0.0.1/ws").origin === "ws://127.0.0.1"`).
pub const LOCAL_RELAY_ORIGIN: &str = "ws://127.0.0.1";
pub const LOCAL_RELAY_SOCKET: &str = "local-relay.sock";
pub const MAX_LOCAL_FRAME_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_LOCAL_BLOB_CHUNK_BYTES: usize = 768 * 1024;
pub const PAGE_SIZE: usize = 200;
pub const ACCTS_PAGE_SIZE: usize = 64;
pub const BLOB_TICKET_TTL_MS: i64 = 5 * 60_000;
pub const BLOB_TICKET_SWEEP_SECS: u64 = 60;
pub const SQLITE_WAL_CHECKPOINT_SECS: u64 = 300;
pub const PEER_CODESIGN_CACHE_TTL_MS: i64 = 60_000;
pub const PEER_CODESIGN_CACHE_MAX: usize = 128;

const MAX_BLOB_BYTES: usize = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Error Type
// ---------------------------------------------------------------------------

#[derive(Debug, Error)]
pub enum LocalRelayError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("identity error: {0}")]
    Identity(#[from] IdentityError),
    #[error("unsafe local socket: {0}")]
    UnsafeSocket(String),
    #[error("local relay socket is already listening")]
    AlreadyListening,
    #[error("protocol error: {0}")]
    Protocol(String),
}

// ---------------------------------------------------------------------------
// Helpers: Clock, UUID v4, Account Settings Cursor
// ---------------------------------------------------------------------------

fn system_now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn random_uuid_v4() -> String {
    let mut b = random_bytes::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

fn encode_acct_cursor(cursor: i64) -> String {
    b64u(&(cursor as u64).to_be_bytes())
}

fn decode_acct_cursor(raw: Option<&Value>) -> Result<i64, IdentityError> {
    let Some(v) = raw else {
        return Ok(0);
    };
    if let Some(s) = v.as_str() {
        if s.len() == 11 {
            if let Ok(bytes) = from_b64u_fixed::<8>(s) {
                let n = u64::from_be_bytes(bytes);
                if n > 0 && n <= MAX_SAFE_INTEGER {
                    return Ok(n as i64);
                }
            }
        }
    }
    Err(IdentityError::invalid("invalid account settings cursor"))
}

// ---------------------------------------------------------------------------
// Private Unix Socket & Kernel Peer Credential Verification
// ---------------------------------------------------------------------------

pub(crate) fn current_uid() -> u32 {
    unsafe { libc::getuid() }
}

fn require_safe_parents(path: &Path, create_missing: bool) -> Result<(), LocalRelayError> {
    let uid = current_uid();
    let Some(parent) = path.parent() else {
        return Err(LocalRelayError::UnsafeSocket("path has no parent".into()));
    };
    let mut pending: VecDeque<String> = parent
        .components()
        .filter_map(|c| match c {
            Component::Normal(os) => os.to_str().map(str::to_owned),
            Component::ParentDir => Some("..".to_owned()),
            _ => None,
        })
        .collect();
    let mut current = PathBuf::from("/");
    let mut links = 0usize;

    while let Some(part) = pending.pop_front() {
        if part == "." {
            continue;
        }
        if part == ".." {
            if let Some(p) = current.parent() {
                current = p.to_path_buf();
            }
            continue;
        }
        let candidate = current.join(&part);
        let meta = match fs::symlink_metadata(&candidate) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && create_missing => {
                match fs::create_dir(&candidate) {
                    Ok(()) => {
                        let _ = fs::set_permissions(&candidate, fs::Permissions::from_mode(0o700));
                    }
                    Err(ce) if ce.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(ce) => return Err(LocalRelayError::Io(ce)),
                }
                fs::symlink_metadata(&candidate)?
            }
            Err(_) => {
                return Err(LocalRelayError::UnsafeSocket(format!(
                    "unsafe parent directory {}",
                    candidate.display()
                )));
            }
        };
        if meta.uid() != 0 && meta.uid() != uid {
            return Err(LocalRelayError::UnsafeSocket(format!(
                "parent directory {} not owned by user or root",
                candidate.display()
            )));
        }
        if meta.file_type().is_symlink() {
            links += 1;
            if links > 40 {
                return Err(LocalRelayError::UnsafeSocket("too many symlink hops".into()));
            }
            let target = fs::read_link(&candidate)?;
            if target.is_absolute() {
                current = PathBuf::from("/");
            }
            let mut extra: Vec<String> = target
                .components()
                .filter_map(|c| match c {
                    Component::Normal(os) => os.to_str().map(str::to_owned),
                    Component::ParentDir => Some("..".to_owned()),
                    _ => None,
                })
                .collect();
            while let Some(seg) = extra.pop() {
                pending.push_front(seg);
            }
            continue;
        }
        if !meta.is_dir() {
            return Err(LocalRelayError::UnsafeSocket(format!(
                "ancestor {} is not a directory",
                candidate.display()
            )));
        }
        let mode = meta.mode();
        if (mode & 0o022) != 0 && (mode & 0o1000) == 0 {
            return Err(LocalRelayError::UnsafeSocket(format!(
                "ancestor directory {} is group/world writable",
                candidate.display()
            )));
        }
        current = candidate;
    }
    Ok(())
}

/// Ensures `dir` exists as a private `0700` directory owned by the current UID under safe parents.
pub fn ensure_private_socket_dir(dir: &Path) -> Result<(), LocalRelayError> {
    if !dir.is_absolute()
        || dir
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(LocalRelayError::UnsafeSocket(
            "socket directory must be an absolute normalized path".into(),
        ));
    }
    require_safe_parents(dir, true)?;
    match fs::create_dir(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(LocalRelayError::Io(e)),
    }
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    verify_private_socket_dir(dir)
}

pub fn verify_private_socket_dir(dir: &Path) -> Result<(), LocalRelayError> {
    if !dir.is_absolute()
        || dir
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(LocalRelayError::UnsafeSocket(
            "socket directory must be absolute".into(),
        ));
    }
    require_safe_parents(dir, false)?;
    let meta = fs::symlink_metadata(dir)?;
    let uid = current_uid();
    if !meta.is_dir() || meta.uid() != uid || (meta.mode() & 0o7777) != 0o700 {
        return Err(LocalRelayError::UnsafeSocket(format!(
            "socket directory {} must be owned by uid {uid} with mode 0700",
            dir.display()
        )));
    }
    Ok(())
}

/// Verifies `path` is a private Unix domain socket owned by the current UID and returns `(dev, ino)`.
pub fn verify_private_socket_file(path: &Path, check_mode: bool) -> Result<(u64, u64), LocalRelayError> {
    let parent = path
        .parent()
        .ok_or_else(|| LocalRelayError::UnsafeSocket("socket path has no parent".into()))?;
    verify_private_socket_dir(parent)?;
    let meta = fs::symlink_metadata(path)?;
    let uid = current_uid();
    if !meta.file_type().is_socket()
        || meta.uid() != uid
        || (check_mode && (meta.mode() & 0o7777) != 0o600)
    {
        return Err(LocalRelayError::UnsafeSocket(format!(
            "socket file {} failed ownership/mode check",
            path.display()
        )));
    }
    Ok((meta.dev(), meta.ino()))
}

/// A listening `0600` socket in a `0700` directory.
pub(crate) struct PrivateSocket {
    pub(crate) listener: UnixListener,
    pub(crate) path: PathBuf,
    pub(crate) inode: (u64, u64),
}

impl PrivateSocket {
    /// Stops listening. The file is left alone if another process has replaced it.
    pub(crate) fn remove(self) {
        drop(self.listener);
        if verify_same_socket_inode(&self.path, self.inode).is_ok() {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub(crate) fn bind_private_socket(directory: &Path, name: &str) -> Result<PrivateSocket, LocalRelayError> {
    ensure_private_socket_dir(directory)?;
    let path = directory.join(name);
    remove_stale_unix_socket(&path)?;
    let listener = UnixListener::bind(&path)?;
    let secured = verify_private_socket_file(&path, false).and_then(|inode| {
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        verify_same_socket_inode(&path, inode)?;
        Ok(inode)
    });
    match secured {
        Ok(inode) => Ok(PrivateSocket { listener, path, inode }),
        Err(err) => {
            let _ = fs::remove_file(&path);
            Err(err)
        }
    }
}

/// Verifies the socket path still refers to the pinned `(dev, ino)` socket inode.
pub fn verify_same_socket_inode(path: &Path, pinned: (u64, u64)) -> Result<(), LocalRelayError> {
    let latest = verify_private_socket_file(path, true)?;
    if latest != pinned {
        return Err(LocalRelayError::UnsafeSocket(
            "socket inode changed unexpectedly".into(),
        ));
    }
    Ok(())
}

/// Removes a stale socket file only if it is a private socket whose dial fails with `ECONNREFUSED`.
pub fn remove_stale_unix_socket(path: &Path) -> Result<(), LocalRelayError> {
    let pinned = match verify_private_socket_file(path, true) {
        Ok(id) => id,
        Err(LocalRelayError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    match std::os::unix::net::UnixStream::connect(path) {
        Ok(stream) => {
            drop(stream);
            Err(LocalRelayError::AlreadyListening)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
            verify_same_socket_inode(path, pinned)?;
            fs::remove_file(path)?;
            Ok(())
        }
        Err(e) => Err(LocalRelayError::Io(e)),
    }
}

/// Reads same-UID kernel peer credentials `(uid, pid)` from an accepted Unix socket.
#[cfg(target_os = "macos")]
pub fn read_local_peer_credentials(stream: &UnixStream) -> Result<(u32, i32), LocalRelayError> {
    let own_uid = current_uid();
    let fd = stream.as_raw_fd();
    let mut uid: libc::uid_t = 0;
    let mut gid: libc::gid_t = 0;
    let status = unsafe { libc::getpeereid(fd, &mut uid, &mut gid) };
    if status != 0 || uid != own_uid {
        return Err(LocalRelayError::UnsafeSocket(
            "peer UID mismatch or getpeereid failed".into(),
        ));
    }
    // macOS <sys/un.h>: SOL_LOCAL = 0, LOCAL_PEERPID = 0x002.
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let pid_status = unsafe {
        libc::getsockopt(
            fd,
            0,
            0x002,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };
    if pid_status != 0 || len as usize != std::mem::size_of::<libc::pid_t>() || pid <= 0 {
        return Err(LocalRelayError::UnsafeSocket(
            "LOCAL_PEERPID lookup failed".into(),
        ));
    }
    Ok((uid, pid))
}

/// Reads same-UID kernel peer credentials `(uid, pid)` from an accepted Unix socket.
#[cfg(target_os = "linux")]
pub fn read_local_peer_credentials(stream: &UnixStream) -> Result<(u32, i32), LocalRelayError> {
    let own_uid = current_uid();
    let fd = stream.as_raw_fd();
    let mut peer: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let status = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut peer as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if status != 0
        || len as usize != std::mem::size_of::<libc::ucred>()
        || peer.uid != own_uid
        || peer.pid <= 0
    {
        return Err(LocalRelayError::UnsafeSocket(
            "SO_PEERCRED verification failed".into(),
        ));
    }
    Ok((peer.uid, peer.pid))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessIdentity {
    pub exe: PathBuf,
    pub started_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalPeerInfo {
    pub uid: u32,
    pub pid: i32,
    pub identity: Option<ProcessIdentity>,
}

#[cfg(target_os = "macos")]
const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;

#[cfg(target_os = "macos")]
extern "C" {
    fn proc_pidpath(
        pid: libc::c_int,
        buffer: *mut libc::c_void,
        buffersize: u32,
    ) -> libc::c_int;
}

#[cfg(target_os = "macos")]
fn darwin_pid_executable(pid: i32) -> Option<PathBuf> {
    let mut buf = [0u8; PROC_PIDPATHINFO_MAXSIZE];
    let len = unsafe { proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if len <= 0 || len as usize >= buf.len() {
        return None;
    }
    let text = std::str::from_utf8(&buf[..len as usize]).ok()?;
    let path = PathBuf::from(text);
    path.is_absolute().then_some(path)
}

/// Resolves executable path and start-time fingerprint of `pid` (preventing PID reuse spoofing).
#[cfg(target_os = "macos")]
pub async fn read_process_identity(pid: i32) -> Option<ProcessIdentity> {
    let exe = darwin_pid_executable(pid)?;
    // Query `PROC_PIDTBSDINFO` directly via syscall (~5µs) instead of spawning `/bin/ps` (~15ms).
    if pid > 0 {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let rc = unsafe {
            libc::proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast::<libc::c_void>(),
                size,
            )
        };
        if rc == size && info.pbi_start_tvsec > 0 {
            return Some(ProcessIdentity {
                exe,
                started_at: format!("{}:{}", info.pbi_start_tvsec, info.pbi_start_tvusec),
            });
        }
    }
    let out = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::process::Command::new("/bin/ps")
            .args(["-o", "lstart=", "-p", &pid.to_string()])
            .env_clear()
            .env("PATH", "/bin:/usr/bin")
            .env("LC_ALL", "C")
            .env("TZ", "UTC")
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    let started_at = String::from_utf8_lossy(&out.stdout)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if started_at.is_empty() {
        return None;
    }
    Some(ProcessIdentity { exe, started_at })
}

#[cfg(target_os = "linux")]
pub async fn read_process_identity(pid: i32) -> Option<ProcessIdentity> {
    let link = fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let exe = link
        .to_str()
        .map(|s| PathBuf::from(s.trim_end_matches(" (deleted)")))
        .unwrap_or(link);
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after_comm = stat.rfind(')')?.checked_add(2)?;
    let fields: Vec<&str> = stat.get(after_comm..)?.split(' ').collect();
    let starttime = *fields.get(19)?;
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
    Some(ProcessIdentity {
        exe,
        started_at: format!("{boot_id}:{starttime}"),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayChannel {
    Production,
    Staging,
}

impl RelayChannel {
    pub fn allowed_identifiers(self) -> &'static [&'static str] {
        match self {
            RelayChannel::Staging => &["dev.bosun.client.staging", "dev.bosun.bosund.staging"],
            RelayChannel::Production => &["dev.bosun.client", "dev.bosun.bosund"],
        }
    }
}

pub type PeerVerifierFn =
    Arc<dyn Fn(LocalPeerInfo) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

#[cfg(target_os = "macos")]
fn is_valid_team_id(team: &str) -> bool {
    team.len() == 10
        && team
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

#[cfg(target_os = "macos")]
async fn read_codesign_info(exe: &Path) -> Option<(Option<String>, Option<String>, bool)> {
    let res = tokio::time::timeout(
        Duration::from_secs(3),
        tokio::process::Command::new("/usr/bin/codesign")
            .args(["--display", "--verbose=4", "--"])
            .arg(exe)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LC_ALL", "C")
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let Some(code) = res.status.code() else {
        return Some((None, None, false));
    };
    if code != 0 {
        return Some((None, None, true));
    }
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&res.stdout),
        String::from_utf8_lossy(&res.stderr)
    );
    let mut identifier = None;
    let mut team_id = None;
    for line in combined.lines() {
        if let Some(v) = line.strip_prefix("Identifier=") {
            identifier = Some(v.trim().to_owned());
        } else if let Some(v) = line.strip_prefix("TeamIdentifier=") {
            let t = v.trim();
            if is_valid_team_id(t) {
                team_id = Some(t.to_owned());
            }
        }
    }
    Some((identifier, team_id, true))
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone)]
struct CodesignCacheEntry {
    key: (i32, String, PathBuf),
    allowed: bool,
    expires_at: i64,
}

/// Both platforms verify the peer executable. Only macOS caches code signatures.
pub struct DefaultLocalPeerVerifier {
    #[cfg(target_os = "macos")]
    channel: RelayChannel,
    #[cfg(target_os = "macos")]
    allow_unsigned_dev: bool,
    own_uid: u32,
    #[cfg(target_os = "macos")]
    own_exe: Option<PathBuf>,
    #[cfg(target_os = "macos")]
    cache_ttl_ms: i64,
    #[cfg(target_os = "macos")]
    cache_max_entries: usize,
    #[cfg(target_os = "macos")]
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    #[cfg(target_os = "macos")]
    team_id_cache: Mutex<Option<Option<String>>>,
    #[cfg(target_os = "macos")]
    verified_cache: Mutex<VecDeque<CodesignCacheEntry>>,
}

impl DefaultLocalPeerVerifier {
    pub fn new(
        channel: RelayChannel,
        allow_unsigned_dev: bool,
        expected_team_id: Option<String>,
        now: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> Arc<Self> {
        #[cfg(not(target_os = "macos"))]
        let _ = (channel, allow_unsigned_dev, expected_team_id, now);
        Arc::new(Self {
            #[cfg(target_os = "macos")]
            channel,
            #[cfg(target_os = "macos")]
            allow_unsigned_dev,
            own_uid: current_uid(),
            #[cfg(target_os = "macos")]
            own_exe: std::env::current_exe().ok(),
            #[cfg(target_os = "macos")]
            cache_ttl_ms: PEER_CODESIGN_CACHE_TTL_MS,
            #[cfg(target_os = "macos")]
            cache_max_entries: PEER_CODESIGN_CACHE_MAX,
            #[cfg(target_os = "macos")]
            now,
            #[cfg(target_os = "macos")]
            team_id_cache: Mutex::new(expected_team_id.map(Some)),
            #[cfg(target_os = "macos")]
            verified_cache: Mutex::new(VecDeque::new()),
        })
    }

    pub fn into_fn(self: Arc<Self>) -> PeerVerifierFn {
        Arc::new(move |peer| {
            let verifier = Arc::clone(&self);
            Box::pin(async move { verifier.verify(&peer).await })
        })
    }

    #[cfg(target_os = "macos")]
    fn cache_get(&self, key: &(i32, String, PathBuf), now: i64) -> Option<bool> {
        if self.cache_ttl_ms <= 0 || self.cache_max_entries == 0 {
            return None;
        }
        let mut cache = self.verified_cache.lock().unwrap();
        if let Some(pos) = cache.iter().position(|e| &e.key == key) {
            let entry = cache.remove(pos).unwrap();
            if entry.expires_at > now {
                let allowed = entry.allowed;
                cache.push_back(entry);
                return Some(allowed);
            }
        }
        None
    }

    #[cfg(target_os = "macos")]
    fn cache_put(&self, key: (i32, String, PathBuf), allowed: bool, now: i64) {
        if self.cache_ttl_ms <= 0 || self.cache_max_entries == 0 {
            return;
        }
        let mut cache = self.verified_cache.lock().unwrap();
        cache.retain(|e| e.key != key && e.expires_at > now);
        while cache.len() >= self.cache_max_entries {
            cache.pop_front();
        }
        cache.push_back(CodesignCacheEntry {
            key,
            allowed,
            expires_at: now + self.cache_ttl_ms,
        });
    }

    fn check_unsigned_file(&self, exe: &Path) -> bool {
        let Ok(meta) = fs::symlink_metadata(exe) else {
            return false;
        };
        meta.is_file()
            && (meta.uid() == self.own_uid || meta.uid() == 0)
            && (meta.mode() & 0o022) == 0
    }

    pub async fn verify(&self, peer: &LocalPeerInfo) -> bool {
        if peer.uid != self.own_uid || peer.pid <= 0 {
            return false;
        }
        let Some(identity) = &peer.identity else {
            return false;
        };
        if !identity.exe.exists() {
            return false;
        }

        #[cfg(target_os = "macos")]
        {
            let cached_team = { self.team_id_cache.lock().unwrap().clone() };
            let expected_team = match cached_team {
                Some(t) => t,
                None => {
                    let discovered = match &self.own_exe {
                        Some(p) if p.exists() => {
                            read_codesign_info(p).await.and_then(|(_, team, _)| team)
                        }
                        _ => None,
                    };
                    *self.team_id_cache.lock().unwrap() = Some(discovered.clone());
                    discovered
                }
            };

            let Some(team_id) = expected_team else {
                if !self.allow_unsigned_dev {
                    return false;
                }
                return self.check_unsigned_file(&identity.exe);
            };

            let canonical = identity
                .exe
                .canonicalize()
                .unwrap_or_else(|_| identity.exe.clone());
            let cache_key = if !identity.started_at.is_empty() {
                Some((peer.pid, identity.started_at.clone(), canonical.clone()))
            } else {
                None
            };
            if let Some(ref key) = cache_key {
                if let Some(hit) = self.cache_get(key, (self.now)()) {
                    return hit;
                }
            }

            let verify_out = tokio::time::timeout(
                Duration::from_secs(3),
                tokio::process::Command::new("/usr/bin/codesign")
                    .args(["--verify", "--strict", "--"])
                    .arg(&canonical)
                    .env_clear()
                    .env("PATH", "/usr/bin:/bin")
                    .env("LC_ALL", "C")
                    .output(),
            )
            .await;
            let Ok(Ok(verify_res)) = verify_out else {
                return false;
            };
            let Some(exit_code) = verify_res.status.code() else {
                return false;
            };
            if exit_code != 0 {
                if let Some(key) = cache_key {
                    self.cache_put(key, false, (self.now)());
                }
                return false;
            }
            let Some((peer_id, peer_team, cacheable)) = read_codesign_info(&canonical).await else {
                return false;
            };
            if !cacheable {
                return false;
            }
            let allowed = peer_team.as_deref() == Some(team_id.as_str())
                && peer_id
                    .as_deref()
                    .is_some_and(|id| self.channel.allowed_identifiers().contains(&id));
            if let Some(key) = cache_key {
                self.cache_put(key, allowed, (self.now)());
            }
            return allowed;
        }

        #[cfg(target_os = "linux")]
        {
            return self.check_unsigned_file(&identity.exe);
        }

        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            false
        }
    }
}

// ---------------------------------------------------------------------------
// LocalEncryptedBlobStore
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct UploadTicket {
    blob: String,
    bytes: usize,
    expires_at: i64,
    received: usize,
    chunks: Vec<Vec<u8>>,
}

#[derive(Debug)]
struct ReadTicket {
    blob: String,
    expires_at: i64,
}

#[derive(Default)]
struct BlobStoreState {
    upload_tickets: HashMap<String, UploadTicket>,
    read_tickets: HashMap<String, ReadTicket>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlobReservation {
    Exists,
    Ticket { ticket: String, expires_at: i64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobChunkResult {
    pub total_bytes: usize,
    pub chunk: Vec<u8>,
    pub done: bool,
}

/// Encrypted local blob directory (`<home>/blobs`, mode `0700`, files `0600`) with chunked
/// offset reads/writes and 5-minute TTL tickets.
pub struct LocalEncryptedBlobStore {
    dir: PathBuf,
    ticket_ttl_ms: i64,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    state: Mutex<BlobStoreState>,
}

impl LocalEncryptedBlobStore {
    pub fn new(
        home: &Path,
        now: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> Result<Self, LocalRelayError> {
        Self::with_ttl(home, now, BLOB_TICKET_TTL_MS)
    }

    pub fn with_ttl(
        home: &Path,
        now: Arc<dyn Fn() -> i64 + Send + Sync>,
        ticket_ttl_ms: i64,
    ) -> Result<Self, LocalRelayError> {
        let dir = home.join("blobs");
        fs::create_dir_all(&dir)?;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        Ok(Self {
            dir,
            ticket_ttl_ms,
            now,
            state: Mutex::new(BlobStoreState::default()),
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn pending_upload_tickets(&self) -> usize {
        self.state.lock().unwrap().upload_tickets.len()
    }

    pub fn pending_read_tickets(&self) -> usize {
        self.state.lock().unwrap().read_tickets.len()
    }

    fn path_for(&self, blob: &str) -> Result<PathBuf, IdentityError> {
        if !is_blob_id(blob) {
            return Err(IdentityError::invalid("invalid blob id"));
        }
        Ok(self.dir.join(format!("{blob}.enc")))
    }

    fn sweep_locked(state: &mut BlobStoreState, at: i64) -> usize {
        let mut swept = 0usize;
        state.upload_tickets.retain(|_, entry| {
            if entry.expires_at < at {
                entry.chunks.clear();
                swept += 1;
                false
            } else {
                true
            }
        });
        state.read_tickets.retain(|_, entry| {
            if entry.expires_at < at {
                swept += 1;
                false
            } else {
                true
            }
        });
        swept
    }

    pub fn sweep_expired(&self, at: Option<i64>) -> usize {
        let ts = at.unwrap_or_else(|| (self.now)());
        let mut state = self.state.lock().unwrap();
        Self::sweep_locked(&mut state, ts)
    }

    pub fn close(&self) {
        let mut state = self.state.lock().unwrap();
        for entry in state.upload_tickets.values_mut() {
            entry.chunks.clear();
        }
        state.upload_tickets.clear();
        state.read_tickets.clear();
    }

    pub fn has(&self, blob: &str) -> bool {
        self.path_for(blob).is_ok_and(|p| p.exists())
    }

    pub fn reserve(&self, blob: &str, bytes: usize) -> Result<BlobReservation, IdentityError> {
        let now = (self.now)();
        let mut state = self.state.lock().unwrap();
        Self::sweep_locked(&mut state, now);
        if !is_blob_id(blob) || bytes == 0 || bytes > MAX_BLOB_BYTES {
            return Err(IdentityError::invalid("invalid blob reservation"));
        }
        if self.has(blob) {
            return Ok(BlobReservation::Exists);
        }
        let ticket = b64u(&random_bytes::<32>());
        let expires_at = now + self.ticket_ttl_ms;
        state.upload_tickets.insert(
            ticket.clone(),
            UploadTicket {
                blob: blob.to_owned(),
                bytes,
                expires_at,
                received: 0,
                chunks: Vec::new(),
            },
        );
        Ok(BlobReservation::Ticket { ticket, expires_at })
    }

    pub fn issue_read_ticket(&self, blob: &str) -> Option<(String, i64)> {
        let now = (self.now)();
        let mut state = self.state.lock().unwrap();
        Self::sweep_locked(&mut state, now);
        if !self.has(blob) {
            return None;
        }
        let ticket = b64u(&random_bytes::<32>());
        let expires_at = now + self.ticket_ttl_ms;
        state.read_tickets.insert(
            ticket.clone(),
            ReadTicket {
                blob: blob.to_owned(),
                expires_at,
            },
        );
        Some((ticket, expires_at))
    }

    pub fn put_ciphertext(
        &self,
        blob: &str,
        ticket: &str,
        bytes: &[u8],
    ) -> Result<(), IdentityError> {
        let now = (self.now)();
        {
            let mut state = self.state.lock().unwrap();
            Self::sweep_locked(&mut state, now);
            let valid = state
                .upload_tickets
                .get(ticket)
                .is_some_and(|e| e.blob == blob && e.expires_at >= now && e.bytes == bytes.len());
            if !valid {
                if let Some(entry) = state.upload_tickets.get(ticket) {
                    if entry.expires_at < now {
                        state.upload_tickets.remove(ticket);
                    }
                }
                return Err(IdentityError::invalid("invalid blob upload ticket"));
            }
            state.upload_tickets.remove(ticket);
        }
        self.write_atomic(blob, bytes)
    }

    pub fn put_chunk(
        &self,
        blob: &str,
        ticket: &str,
        offset: usize,
        chunk: &[u8],
        final_chunk: bool,
    ) -> Result<(), IdentityError> {
        let now = (self.now)();
        let assembled = {
            let mut state = self.state.lock().unwrap();
            Self::sweep_locked(&mut state, now);
            let Some(entry) = state.upload_tickets.get_mut(ticket) else {
                return Err(IdentityError::new(
                    "unauthorized",
                    "invalid blob upload ticket",
                ));
            };
            if entry.blob != blob || entry.expires_at < now {
                if entry.expires_at < now {
                    entry.chunks.clear();
                    state.upload_tickets.remove(ticket);
                }
                return Err(IdentityError::new(
                    "unauthorized",
                    "invalid blob upload ticket",
                ));
            }
            if offset != entry.received
                || offset.checked_add(chunk.len()).is_none_or(|end| end > entry.bytes)
            {
                entry.chunks.clear();
                state.upload_tickets.remove(ticket);
                return Err(IdentityError::invalid("invalid blob chunk offset or length"));
            }
            if !chunk.is_empty() {
                entry.chunks.push(chunk.to_vec());
                entry.received += chunk.len();
            }
            if !final_chunk {
                return Ok(());
            }
            let mut finished = state.upload_tickets.remove(ticket).unwrap();
            if finished.received != finished.bytes {
                finished.chunks.clear();
                return Err(IdentityError::invalid("incomplete blob ciphertext upload"));
            }
            let mut buf = Vec::with_capacity(finished.bytes);
            for part in finished.chunks.drain(..) {
                buf.extend_from_slice(&part);
            }
            buf
        };
        self.write_atomic(blob, &assembled)
    }

    pub fn get_chunk(
        &self,
        blob: &str,
        ticket: &str,
        offset: usize,
        limit: usize,
    ) -> Result<BlobChunkResult, IdentityError> {
        let now = (self.now)();
        {
            let mut state = self.state.lock().unwrap();
            Self::sweep_locked(&mut state, now);
            let valid = state
                .read_tickets
                .get(ticket)
                .is_some_and(|e| e.blob == blob && e.expires_at >= now);
            if !valid {
                state.read_tickets.remove(ticket);
                return Err(IdentityError::new(
                    "unauthorized",
                    "invalid blob read ticket",
                ));
            }
        }
        let path = self.path_for(blob)?;
        let file = match File::open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                self.state.lock().unwrap().read_tickets.remove(ticket);
                return Err(IdentityError::new("not_found", "blob not found"));
            }
            Err(e) => return Err(IdentityError::invalid(e.to_string())),
        };
        let total_bytes = file
            .metadata()
            .map_err(|e| IdentityError::invalid(e.to_string()))?
            .len() as usize;
        if offset > total_bytes || limit == 0 || limit > MAX_LOCAL_BLOB_CHUNK_BYTES {
            return Err(IdentityError::invalid("invalid blob chunk range"));
        }
        let to_read = (total_bytes - offset).min(limit);
        let mut buf = vec![0u8; to_read];
        let mut pos = 0usize;
        while pos < to_read {
            let n = file
                .read_at(&mut buf[pos..], (offset + pos) as u64)
                .map_err(|e| IdentityError::invalid(e.to_string()))?;
            if n == 0 {
                break;
            }
            pos += n;
        }
        buf.truncate(pos);
        let done = offset + buf.len() >= total_bytes;
        if done {
            self.state.lock().unwrap().read_tickets.remove(ticket);
        }
        Ok(BlobChunkResult {
            total_bytes,
            chunk: buf,
            done,
        })
    }

    fn write_atomic(&self, blob: &str, bytes: &[u8]) -> Result<(), IdentityError> {
        let target = self.path_for(blob)?;
        let tmp = self
            .dir
            .join(format!("{blob}.enc.{}.tmp", random_uuid_v4()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        let write_res = file.write_all(bytes).and_then(|_| file.sync_all());
        drop(file);
        if let Err(e) = write_res {
            let _ = fs::remove_file(&tmp);
            return Err(IdentityError::invalid(e.to_string()));
        }
        if let Err(e) = fs::rename(&tmp, &target) {
            let _ = fs::remove_file(&tmp);
            return Err(IdentityError::invalid(e.to_string()));
        }
        Ok(())
    }

    pub fn get_ciphertext(&self, blob: &str) -> Result<Option<Vec<u8>>, IdentityError> {
        let path = self.path_for(blob)?;
        match fs::read(&path) {
            Ok(data) => Ok(Some(data)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(IdentityError::invalid(e.to_string())),
        }
    }

    pub fn delete(&self, blob: &str) -> Result<bool, IdentityError> {
        let path = self.path_for(blob)?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(IdentityError::invalid(e.to_string())),
        }
    }
}

// ---------------------------------------------------------------------------
// LocalRelayOptions & Upgrade Hook
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct LocalAccountUpgradeRequest {
    pub action: String,
    pub account: String,
    pub relay: String,
    pub daemon_instance_id: String,
    pub checkpoint: Option<ListCheckpoint>,
    pub local_account: String,
    pub local_device: String,
}

pub type UpgradeAccountFn = Arc<
    dyn Fn(
            LocalAccountUpgradeRequest,
        ) -> Pin<Box<dyn Future<Output = Result<Value, IdentityError>> + Send>>
        + Send
        + Sync,
>;

/// Drop guard returned by `reserve_bootstrap` to serialize concurrent local enrollments.
pub struct BootstrapGuard {
    _release: Box<dyn FnOnce() + Send>,
}

impl BootstrapGuard {
    pub fn new(on_drop: impl FnOnce() + Send + 'static) -> Self {
        Self {
            _release: Box::new(on_drop),
        }
    }
}

pub struct LocalRelayOptions {
    pub home: PathBuf,
    pub daemon: DeviceIdentity,
    pub daemon_instance_id: Option<String>,
    pub generation: u64,
    pub build: u64,
    pub commit: Option<String>,
    pub channel: RelayChannel,
    pub allow_unsigned_dev: bool,
    pub expected_team_id: Option<String>,
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    pub is_paired: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    pub reserve_bootstrap: Option<Arc<dyn Fn() -> Option<BootstrapGuard> + Send + Sync>>,
    pub verify_peer: Option<PeerVerifierFn>,
    pub on_shutdown_request: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_identity_committed: Option<Arc<dyn Fn(&str, bool) + Send + Sync>>,
    pub on_upgrade_account: Option<UpgradeAccountFn>,
}

impl LocalRelayOptions {
    pub fn new(home: impl Into<PathBuf>, daemon: DeviceIdentity) -> Self {
        Self {
            home: home.into(),
            daemon,
            daemon_instance_id: None,
            generation: 1,
            build: 0,
            commit: crate::BUILD_COMMIT.map(str::to_owned),
            channel: RelayChannel::Staging,
            allow_unsigned_dev: true,
            expected_team_id: None,
            now: None,
            is_paired: None,
            reserve_bootstrap: None,
            verify_peer: None,
            on_shutdown_request: None,
            on_identity_committed: None,
            on_upgrade_account: None,
        }
    }
}

// ---------------------------------------------------------------------------
// In-Process Relay Client
// ---------------------------------------------------------------------------

/// Zero-overhead in-process client handle wired directly into `LocalRelayBroker`.
pub struct InProcessRelayClient {
    pub tx: mpsc::UnboundedSender<String>,
    pub rx: mpsc::UnboundedReceiver<String>,
}

impl InProcessRelayClient {
    pub fn into_split(self) -> (mpsc::UnboundedSender<String>, mpsc::UnboundedReceiver<String>) {
        (self.tx, self.rx)
    }

    pub fn send_text(&self, text: String) -> Result<(), mpsc::error::SendError<String>> {
        self.tx.send(text)
    }

    pub fn send_json(&self, value: &Value) -> Result<(), LocalRelayError> {
        let text = serde_json::to_string(value)?;
        self.tx
            .send(text)
            .map_err(|_| LocalRelayError::Protocol("in-process relay client closed".into()))
    }

    pub async fn recv_text(&mut self) -> Option<String> {
        self.rx.recv().await
    }

    pub async fn recv_json(&mut self) -> Option<Result<Value, serde_json::Error>> {
        self.rx.recv().await.map(|line| serde_json::from_str(&line))
    }
}

// ---------------------------------------------------------------------------
// SQLite Schema
// ---------------------------------------------------------------------------

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS local_relay_devs (
  account TEXT NOT NULL,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  envelope TEXT NOT NULL,
  PRIMARY KEY (account, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_grants (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  scope TEXT NOT NULL,
  key_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  author TEXT NOT NULL,
  envelope TEXT NOT NULL,
  UNIQUE (account, scope, key_id, recipient)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_discs (
  account TEXT NOT NULL,
  author TEXT NOT NULL,
  seq INTEGER NOT NULL,
  envelope TEXT NOT NULL,
  PRIMARY KEY (account, author)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_records (
  account TEXT NOT NULL,
  thread TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  writer TEXT NOT NULL,
  envelope TEXT NOT NULL,
  PRIMARY KEY (account, thread, epoch, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_mailbox (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  sender TEXT NOT NULL,
  envelope TEXT NOT NULL,
  acked INTEGER NOT NULL DEFAULT 0,
  UNIQUE (account, recipient, sender, id)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_meta (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  thread TEXT NOT NULL,
  digest TEXT NOT NULL,
  envelope TEXT NOT NULL,
  cursor_seq INTEGER,
  cursor_hash TEXT,
  UNIQUE (account, thread, digest)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_accts (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  key TEXT NOT NULL,
  author TEXT NOT NULL,
  slot TEXT NOT NULL,
  rev INTEGER NOT NULL,
  envelope TEXT NOT NULL,
  UNIQUE (account, slot, author)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_deleted (
  position INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  thread TEXT NOT NULL,
  digest TEXT NOT NULL,
  marker TEXT NOT NULL,
  UNIQUE (account, thread)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_state (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
) STRICT;
"#;

// ---------------------------------------------------------------------------
// Peer Connection State
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum WatchKind {
    Devs,
    Discs,
    Accts,
}

#[derive(Debug, Clone)]
struct MetaResume {
    id: String,
    cursor: MetaStreamCursor,
    awaiting: Option<MetaStreamCursor>,
}

#[derive(Debug, Clone)]
struct LocalSubscription {
    epoch: u64,
    after: u64,
    live: bool,
    meta: bool,
    resume: Option<MetaResume>,
}

#[derive(Debug, Clone)]
struct PendingChallenge {
    account: String,
    device: String,
    value: RelayAuthChallenge,
}

struct PeerConn {
    peer_verified: bool,
    external: bool,
    tx: mpsc::UnboundedSender<String>,
    close_tx: Option<oneshot::Sender<(u16, String)>>,
    closed: bool,
    account: Option<String>,
    device: Option<String>,
    authenticated: bool,
    challenge: Option<PendingChallenge>,
    mailbox_ready: bool,
    subs: HashMap<String, LocalSubscription>,
    watches: HashSet<WatchKind>,
    prepared_account: Option<(String, String)>,
    upgrade_in_flight: bool,
    /// Works in the account that the machine is in, not in the one it has for itself (`account_door`).
    at_door: bool,
}

impl PeerConn {
    fn send_raw(&self, text: &str) {
        if !self.closed {
            let _ = self.tx.send(text.to_owned());
        }
    }

    fn send_json(&self, value: &Value) {
        if !self.closed {
            if let Ok(text) = serde_json::to_string(value) {
                let _ = self.tx.send(text);
            }
        }
    }
}

struct BrokerState {
    next_conn_id: u64,
    conns: HashMap<u64, PeerConn>,
    lists: HashMap<String, DeviceList>,
    closed: bool,
}

#[derive(Debug, Clone)]
struct ThreadHead {
    epoch: u64,
    seq: u64,
    hash: String,
    writer: String,
}

// ---------------------------------------------------------------------------
// LocalRelayBroker
// ---------------------------------------------------------------------------

/// Embedded v0 relay broker serving same-host Unix socket peers and in-process daemon clients.
pub struct LocalRelayBroker {
    daemon_instance_id: String,
    generation: u64,
    build: u64,
    commit: String,
    daemon: DeviceIdentity,
    blobs: Arc<LocalEncryptedBlobStore>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    is_paired: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    reserve_bootstrap: Option<Arc<dyn Fn() -> Option<BootstrapGuard> + Send + Sync>>,
    verify_peer: PeerVerifierFn,
    on_shutdown_request: Option<Arc<dyn Fn() + Send + Sync>>,
    on_identity_committed: Option<Arc<dyn Fn(&str, bool) + Send + Sync>>,
    on_upgrade_account: Option<UpgradeAccountFn>,
    db: Mutex<Connection>,
    state: Mutex<BrokerState>,
    bootstrap_lock: Mutex<()>,
    /// Set while the account of the user is reachable here.
    door: Mutex<Option<Door>>,
}

impl LocalRelayBroker {
    pub fn new(opts: LocalRelayOptions) -> Result<Arc<Self>, LocalRelayError> {
        fs::create_dir_all(&opts.home)?;
        let _ = fs::set_permissions(&opts.home, fs::Permissions::from_mode(0o700));
        let daemon_instance_id = opts.daemon_instance_id.unwrap_or_else(random_uuid_v4);
        let now: Arc<dyn Fn() -> i64 + Send + Sync> = opts
            .now
            .unwrap_or_else(|| Arc::new(system_now_ms));
        let blobs = Arc::new(LocalEncryptedBlobStore::new(&opts.home, Arc::clone(&now))?);

        let db_path = opts.home.join("local-relay.db");
        let db = Connection::open(&db_path)?;
        let _ = fs::set_permissions(&db_path, fs::Permissions::from_mode(0o600));
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA cache_size = -8000;
             PRAGMA journal_size_limit = 33554432;
             PRAGMA temp_store = MEMORY;",
        )?;
        db.execute_batch(SCHEMA)?;
        Self::migrate_schema(&db)?;
        Self::reconcile_attached_local_state(&db)?;

        let verify_peer = opts.verify_peer.unwrap_or_else(|| {
            DefaultLocalPeerVerifier::new(
                opts.channel,
                opts.allow_unsigned_dev,
                opts.expected_team_id,
                Arc::clone(&now),
            )
            .into_fn()
        });

        Ok(Arc::new(Self {
            daemon_instance_id,
            generation: opts.generation,
            build: opts.build,
            commit: opts.commit.unwrap_or_default(),
            daemon: opts.daemon,
            blobs,
            now,
            is_paired: opts.is_paired,
            reserve_bootstrap: opts.reserve_bootstrap,
            verify_peer,
            on_shutdown_request: opts.on_shutdown_request,
            on_identity_committed: opts.on_identity_committed,
            on_upgrade_account: opts.on_upgrade_account,
            db: Mutex::new(db),
            state: Mutex::new(BrokerState {
                next_conn_id: 1,
                conns: HashMap::new(),
                lists: HashMap::new(),
                closed: false,
            }),
            bootstrap_lock: Mutex::new(()),
            door: Mutex::new(None),
        }))
    }

    fn migrate_schema(db: &Connection) -> Result<(), rusqlite::Error> {
        let mut meta_cols = Vec::new();
        {
            let mut stmt = db.prepare("PRAGMA table_info(local_relay_meta)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for r in rows {
                meta_cols.push(r?);
            }
        }
        if !meta_cols.iter().any(|c| c == "cursor_seq") {
            db.execute_batch(
                "BEGIN IMMEDIATE;
                 ALTER TABLE local_relay_meta ADD COLUMN cursor_seq INTEGER;
                 ALTER TABLE local_relay_meta ADD COLUMN cursor_hash TEXT;
                 COMMIT;",
            )?;
        }
        db.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS local_relay_meta_stream ON local_relay_meta(account, thread, cursor_seq)",
            [],
        )?;

        let mut acct_cols = Vec::new();
        {
            let mut stmt = db.prepare("PRAGMA table_info(local_relay_accts)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for r in rows {
                acct_cols.push(r?);
            }
        }
        if !acct_cols.is_empty() && !acct_cols.iter().any(|c| c == "key") {
            db.execute_batch(
                "BEGIN IMMEDIATE;
                 DROP TABLE local_relay_accts;
                 CREATE TABLE local_relay_accts (
                   cursor INTEGER PRIMARY KEY AUTOINCREMENT,
                   account TEXT NOT NULL,
                   key TEXT NOT NULL,
                   author TEXT NOT NULL,
                   slot TEXT NOT NULL,
                   rev INTEGER NOT NULL,
                   envelope TEXT NOT NULL,
                   UNIQUE (account, slot, author)
                 ) STRICT;
                 COMMIT;",
            )?;
        }

        let mut del_cols = Vec::new();
        {
            let mut stmt = db.prepare("PRAGMA table_info(local_relay_deleted)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for r in rows {
                del_cols.push(r?);
            }
        }
        if !del_cols.is_empty() && !del_cols.iter().any(|c| c == "digest") {
            db.execute(
                "ALTER TABLE local_relay_deleted ADD COLUMN digest TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }
        db.execute_batch(
            "CREATE INDEX IF NOT EXISTS local_relay_mailbox_pending
                ON local_relay_mailbox(account, recipient, n) WHERE acked = 0;
             CREATE INDEX IF NOT EXISTS local_relay_grants_recipient
                ON local_relay_grants(account, recipient, n);
             CREATE INDEX IF NOT EXISTS local_relay_accts_cursor
                ON local_relay_accts(account, cursor);
             CREATE INDEX IF NOT EXISTS local_relay_deleted_position
                ON local_relay_deleted(account, position);",
        )?;
        Ok(())
    }

    /// Non-destructively repairs Build 44 `local-relay.db` files where cloud attachment overwrote
    /// `local_relay_state.account` and cleared `local_mode` even though `local_origin_account` and
    /// `local_attached_account` are both recorded. Preserves all local threads, grants, devs, and
    /// cloud attachment metadata.
    fn reconcile_attached_local_state(db: &Connection) -> Result<(), rusqlite::Error> {
        let get_state = |k: &str| -> Result<Option<String>, rusqlite::Error> {
            db.query_row("SELECT v FROM local_relay_state WHERE k = ?1", [k], |row| {
                row.get::<_, String>(0)
            })
            .optional()
        };
        let origin = get_state("local_origin_account")?;
        let attached = get_state("local_attached_account")?;
        let current_account = get_state("account")?;
        let current_local_mode = get_state("local_mode")?;

        if let (Some(origin), Some(attached)) = (origin, attached) {
            if is_account_id(&origin)
                && is_account_id(&attached)
                && origin != attached
                && (current_account.as_deref() != Some(origin.as_str())
                    || current_local_mode.as_deref() != Some("1"))
            {
                db.execute_batch("BEGIN IMMEDIATE;")?;
                let res = (|| -> Result<(), rusqlite::Error> {
                    db.execute(
                        "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('account', ?1)",
                        params![origin],
                    )?;
                    db.execute(
                        "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('local_mode', '1')",
                        [],
                    )?;
                    Ok(())
                })();
                match res {
                    Ok(()) => {
                        db.execute_batch("COMMIT;")?;
                        tracing::info!(
                            origin = %origin,
                            attached = %attached,
                            "restored local_relay_state origin account for attached cloud daemon"
                        );
                    }
                    Err(err) => {
                        let _ = db.execute_batch("ROLLBACK;");
                        return Err(err);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn daemon_instance_id(&self) -> &str {
        &self.daemon_instance_id
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn blobs(&self) -> &Arc<LocalEncryptedBlobStore> {
        &self.blobs
    }

    pub fn active_account(&self) -> Option<String> {
        let db = self.db.lock().unwrap();
        Self::active_account_db(&db)
    }

    /// Returns the committed `(epoch, seq, hash, writer)` head for `(account, thread)`
    /// in `local_relay_records`, if any records have been appended for that thread.
    /// Sealed envelope of a committed record, if its hash is the expected one.
    pub(crate) fn record_envelope(&self, thread: &str, epoch: u64, seq: u64, hash: &str) -> Option<String> {
        self.db
            .lock()
            .unwrap()
            .query_row(
                "SELECT envelope FROM local_relay_records
                 WHERE thread = ?1 AND epoch = ?2 AND seq = ?3 AND hash = ?4 LIMIT 1",
                params![thread, epoch as i64, seq as i64, hash],
                |r| r.get(0),
            )
            .ok()
    }

    pub fn thread_head_info(&self, account: &str, thread: &str) -> Option<(u64, u64, String, String)> {
        let db = self.db.lock().unwrap();
        Self::thread_head(&db, account, thread).map(|h| (h.epoch, h.seq, h.hash, h.writer))
    }

    fn state_value_db(db: &Connection, key: &str) -> Option<String> {
        db.query_row(
            "SELECT v FROM local_relay_state WHERE k = ?1",
            [key],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
    }

    pub fn attached_account(&self) -> Option<String> {
        let db = self.db.lock().unwrap();
        Self::state_value_db(&db, "local_attached_account").filter(|s| is_account_id(s))
    }

    /// Works for this account unless the machine already belongs to one.
    pub(crate) fn use_account(&self, account: &str) -> Result<(), rusqlite::Error> {
        if self.active_account().is_none() && is_account_id(account) {
            let set = "INSERT OR IGNORE INTO local_relay_state (k, v) VALUES ('local_attached_account', ?1)";
            self.db.lock().unwrap().execute(set, params![account])?;
        }
        Ok(())
    }

    /// The account relay does not take this device any more. Signing out then takes a new device key.
    pub(crate) fn note_refused(&self, account: &str) {
        let set = "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES (?1, ?2)";
        if let Err(err) = self.db.lock().unwrap().execute(set, params![crate::sign_out::REFUSED, account]) {
            warn!(error = %err, "failed to note that the account removed this machine");
        }
    }

    pub fn pair_relay(&self) -> Option<String> {
        let db = self.db.lock().unwrap();
        Self::state_value_db(&db, "pair_relay").filter(|s| !s.trim().is_empty())
    }

    pub fn local_origin_account(&self) -> Option<String> {
        let db = self.db.lock().unwrap();
        Self::state_value_db(&db, "local_origin_account").filter(|s| is_account_id(s))
    }

    fn active_account_db(db: &Connection) -> Option<String> {
        Self::state_value_db(db, "account")
    }

    pub fn is_local_mode(&self) -> bool {
        let db = self.db.lock().unwrap();
        Self::is_local_mode_db(&db)
    }

    #[cfg(test)]
    pub fn set_local_mode_for_test(&self, local_mode: bool) {
        let db = self.db.lock().unwrap();
        let _ = db.execute(
            "INSERT INTO local_relay_state (k, v) VALUES ('local_mode', ?1)
             ON CONFLICT(k) DO UPDATE SET v = excluded.v",
            params![if local_mode { "1" } else { "0" }],
        );
    }

    #[cfg(test)]
    pub fn mailbox_count_for_test(&self) -> i64 {
        let db = self.db.lock().unwrap();
        db.query_row("SELECT COUNT(*) FROM local_relay_mailbox", [], |r| r.get(0))
            .unwrap_or(0)
    }

    fn is_local_mode_db(db: &Connection) -> bool {
        db.query_row(
            "SELECT v FROM local_relay_state WHERE k = 'local_mode'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .as_deref()
        == Some("1")
    }

    pub fn device_list(&self, account: &str) -> Option<DeviceList> {
        let mut state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        Self::load_list_locked(&mut state, &db, account).cloned()
    }

    fn load_list_locked<'a>(
        state: &'a mut BrokerState,
        db: &Connection,
        account: &str,
    ) -> Option<&'a DeviceList> {
        if !state.lists.contains_key(account) {
            let mut stmt = db
                .prepare("SELECT envelope FROM local_relay_devs WHERE account = ?1 ORDER BY seq ASC")
                .ok()?;
            let rows: Vec<String> = stmt
                .query_map([account], |row| row.get::<_, String>(0))
                .ok()?
                .filter_map(Result::ok)
                .collect();
            if rows.is_empty() {
                return None;
            }
            let mut list = DeviceList::new(account).ok()?;
            for raw in rows {
                let val: Value = serde_json::from_str(&raw).ok()?;
                list.append(&val).ok()?;
            }
            state.lists.insert(account.to_owned(), list);
        }
        state.lists.get(account)
    }

    /// Pre-seeds a verified signed device list + initial grants for zero-click local mode (§11.15.1).
    pub fn seed_local_identity(
        &self,
        account: &str,
        entries: &[Value],
        grants: &[Value],
    ) -> Result<(), IdentityError> {
        if !is_account_id(account) {
            return Err(IdentityError::invalid("invalid account id"));
        }
        let mut list = DeviceList::new(account)?;
        let mut parsed_entries = Vec::with_capacity(entries.len());
        for entry in entries {
            list.append(entry)?;
            let parsed = parse_device_entry(entry)?;
            let text = canonicalize(entry)?;
            let hash = b64u(&entry_hash(entry)?);
            parsed_entries.push((parsed.seq, hash, text));
        }
        list.require_active(&self.daemon.device, Some(DeviceRole::Machine))?;

        let mut daemon_granted = false;
        let mut parsed_grants = Vec::with_capacity(grants.len());
        for grant in grants {
            let g = verify_grant(&list, grant, true)?;
            if g.account == account && g.scope == account && g.to == self.daemon.device {
                let _opened = open_grant(grant, &list, &self.daemon)?;
                daemon_granted = true;
            }
            let text = canonicalize(grant)?;
            parsed_grants.push((g, text));
        }
        if !daemon_granted {
            return Err(IdentityError::new(
                "missing_key",
                "local bootstrap requires a valid account key grant for this daemon",
            ));
        }

        let mut state = self.state.lock().unwrap();
        let mut db = self.db.lock().unwrap();
        let tx = db
            .transaction()
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        for (seq, hash, text) in &parsed_entries {
            tx.execute(
                "INSERT OR IGNORE INTO local_relay_devs (account, seq, hash, envelope) VALUES (?1, ?2, ?3, ?4)",
                params![account, *seq as i64, hash, text],
            )
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        }
        for (g, text) in &parsed_grants {
            tx.execute(
                "INSERT OR IGNORE INTO local_relay_grants (account, scope, key_id, recipient, author, envelope) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![g.account, g.scope, g.key, g.to, g.author, text],
            )
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('account', ?1)",
            params![account],
        )
        .map_err(|e| IdentityError::invalid(e.to_string()))?;
        tx.execute(
            "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('local_mode', '1')",
            [],
        )
        .map_err(|e| IdentityError::invalid(e.to_string()))?;
        tx.execute("UPDATE local_relay_state SET v = ?1 WHERE k = 'local_origin_account'", params![account])
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        tx.commit()
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        state.lists.insert(account.to_owned(), list);
        Ok(())
    }

    /// Stores an account's verified device list in `local_relay_devs` and in-memory cache
    /// without altering `local_relay_state.account` or `local_mode`. Used when attaching a
    /// signed-in cloud account alongside an active Local Mode identity.
    pub fn store_account_device_list(
        &self,
        account: &str,
        entries: &[Value],
    ) -> Result<(), IdentityError> {
        if !is_account_id(account) {
            return Err(IdentityError::invalid("invalid account id"));
        }
        let mut list = DeviceList::new(account)?;
        let mut parsed_entries = Vec::with_capacity(entries.len());
        for entry in entries {
            list.append(entry)?;
            let parsed = parse_device_entry(entry)?;
            let text = canonicalize(entry)?;
            let hash = b64u(&entry_hash(entry)?);
            parsed_entries.push((parsed.seq, hash, text));
        }

        let mut state = self.state.lock().unwrap();
        let mut db = self.db.lock().unwrap();
        let tx = db
            .transaction()
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        for (seq, hash, text) in &parsed_entries {
            tx.execute(
                "INSERT OR IGNORE INTO local_relay_devs (account, seq, hash, envelope) VALUES (?1, ?2, ?3, ?4)",
                params![account, *seq as i64, hash, text],
            )
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        let removed: Vec<u64> = state
            .conns
            .iter()
            .filter(|(_, conn)| conn.account.as_deref() == Some(account))
            .filter(|(_, conn)| conn.device.as_deref().is_some_and(|device| list.require_active(device, None).is_err()))
            .map(|(id, _)| *id)
            .collect();
        state.lists.insert(account.to_owned(), list);
        drop(db);
        drop(state);
        for conn in removed {
            self.close_conn(conn, 4403, "revoked");
        }
        Ok(())
    }

    /// Seeds an account's verified device list for signed-in dual-path mode.
    pub fn sync_account_device_list(
        &self,
        account: &str,
        entries: &[Value],
    ) -> Result<(), IdentityError> {
        self.store_account_device_list(account, entries)
    }

    pub fn checkpoint_truncate(&self) -> Result<(), LocalRelayError> {
        let db = self.db.lock().unwrap();
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        Ok(())
    }

    pub fn stop(&self) {
        let close_signals = {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return;
            }
            state.closed = true;
            let mut signals = Vec::new();
            for (_, mut conn) in state.conns.drain() {
                conn.closed = true;
                if let Some(tx) = conn.close_tx.take() {
                    signals.push(tx);
                }
            }
            signals
        };
        for tx in close_signals {
            let _ = tx.send((1000, "shutdown".to_owned()));
        }
        self.blobs.close();
        if let Ok(db) = self.db.lock() {
            let _ = db.execute_batch("PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);");
        }
    }

    // -----------------------------------------------------------------------
    // Connection Registration: In-Process & Unix Socket
    // -----------------------------------------------------------------------

    /// Opens an in-process client wired directly into the broker as a verified internal peer.
    pub fn open_in_process_client(self: &Arc<Self>) -> InProcessRelayClient {
        let (out_tx, out_rx) = mpsc::unbounded_channel::<String>();
        let (in_tx, mut in_rx) = mpsc::unbounded_channel::<String>();
        let (close_tx, mut close_rx) = oneshot::channel::<(u16, String)>();

        let conn_id = {
            let mut state = self.state.lock().unwrap();
            let id = state.next_conn_id;
            state.next_conn_id += 1;
            if !state.closed {
                state.conns.insert(
                    id,
                    PeerConn {
                        peer_verified: true,
                        external: false,
                        tx: out_tx,
                        close_tx: Some(close_tx),
                        closed: false,
                        account: None,
                        device: None,
                        authenticated: false,
                        challenge: None,
                        mailbox_ready: false,
                        subs: HashMap::new(),
                        watches: HashSet::new(),
                        prepared_account: None,
                        upgrade_in_flight: false,
                        at_door: false,
                    },
                );
            }
            id
        };

        let broker = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = &mut close_rx => break,
                    maybe_line = in_rx.recv() => {
                        match maybe_line {
                            Some(line) => broker.handle_raw(conn_id, &line).await,
                            None => break,
                        }
                    }
                }
            }
            broker.detach(conn_id);
        });

        InProcessRelayClient {
            tx: in_tx,
            rx: out_rx,
        }
    }

    /// Serves the local relay protocol over `<socket_dir>/<socket_name>` (`0700` dir, `0600` socket).
    pub fn listen_unix_socket(
        self: &Arc<Self>,
        socket_dir: &Path,
        socket_name: &str,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<(PathBuf, JoinHandle<()>), LocalRelayError> {
        let socket = bind_private_socket(socket_dir, socket_name)?;
        let socket_path = socket.path.clone();

        let broker = Arc::clone(self);
        let handle = tokio::spawn(async move {
            let mut sweep_interval =
                tokio::time::interval(Duration::from_secs(BLOB_TICKET_SWEEP_SECS));
            sweep_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            sweep_interval.tick().await;

            let mut checkpoint_interval =
                tokio::time::interval(Duration::from_secs(SQLITE_WAL_CHECKPOINT_SECS));
            checkpoint_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            checkpoint_interval.tick().await;

            loop {
                tokio::select! {
                    changed = shutdown.changed() => {
                        if changed.is_err() || *shutdown.borrow() {
                            break;
                        }
                    }
                    _ = sweep_interval.tick() => {
                        broker.blobs.sweep_expired(None);
                    }
                    _ = checkpoint_interval.tick() => {
                        let _ = broker.checkpoint_truncate();
                    }
                    accept_res = socket.listener.accept() => {
                        match accept_res {
                            Ok((stream, _)) => {
                                let broker_conn = Arc::clone(&broker);
                                let path_conn = socket.path.clone();
                                let inode = socket.inode;
                                tokio::spawn(async move {
                                    if broker_conn.is_trusted_peer(&stream, &path_conn, inode).await {
                                        broker_conn.wire_unix_stream(stream, true).await;
                                    }
                                });
                            }
                            Err(err) => {
                                warn!("local relay accept error: {err}");
                                tokio::time::sleep(Duration::from_millis(50)).await;
                            }
                        }
                    }
                }
            }

            broker.close_external_connections();
            socket.remove();
        });

        Ok((socket_path, handle))
    }

    fn close_external_connections(&self) {
        let mut signals = Vec::new();
        {
            let mut state = self.state.lock().unwrap();
            let ids: Vec<u64> = state
                .conns
                .iter()
                .filter(|(_, c)| c.external)
                .map(|(id, _)| *id)
                .collect();
            for id in ids {
                if let Some(conn) = state.conns.get_mut(&id) {
                    if let Some(tx) = conn.close_tx.take() {
                        signals.push(tx);
                    }
                }
            }
        }
        for tx in signals {
            let _ = tx.send((1000, "shutdown".to_owned()));
        }
    }

    /// Attaches an already-verified Unix socket stream (e.g. inherited dev socketpair, §11.15.2).
    pub fn attach_unix_stream(
        self: &Arc<Self>,
        stream: UnixStream,
        peer_verified: bool,
    ) -> JoinHandle<()> {
        let broker = Arc::clone(self);
        tokio::spawn(async move {
            broker.wire_unix_stream(stream, peer_verified).await;
        })
    }

    /// Whether a peer that connected to the pinned socket may use local-only operations.
    pub(crate) async fn is_trusted_peer(&self, stream: &UnixStream, socket_path: &Path, inode: (u64, u64)) -> bool {
        let Ok((uid, pid)) = read_local_peer_credentials(stream) else {
            return false;
        };
        if verify_same_socket_inode(socket_path, inode).is_err() {
            return false;
        }
        let identity = read_process_identity(pid).await;
        let allowed = (self.verify_peer)(LocalPeerInfo { uid, pid, identity }).await;
        if !allowed {
            warn!("local relay rejected unverified peer pid={pid}");
        }
        allowed
    }

    async fn wire_unix_stream(self: Arc<Self>, stream: UnixStream, peer_verified: bool) {
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
        let (close_tx, mut close_rx) = oneshot::channel::<(u16, String)>();

        let conn_id = {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return;
            }
            let id = state.next_conn_id;
            state.next_conn_id += 1;
            state.conns.insert(
                id,
                PeerConn {
                    peer_verified,
                    external: true,
                    tx: out_tx,
                    close_tx: Some(close_tx),
                    closed: false,
                    account: None,
                    device: None,
                    authenticated: false,
                    challenge: None,
                    mailbox_ready: false,
                    subs: HashMap::new(),
                    watches: HashSet::new(),
                    prepared_account: None,
                    upgrade_in_flight: false,
                    at_door: false,
                },
            );
            id
        };

        let (mut reader, mut writer) = stream.into_split();
        let mut writer_task = tokio::spawn(async move {
            let mut out_buf: Vec<u8> = Vec::with_capacity(8192);
            while let Some(line) = out_rx.recv().await {
                out_buf.clear();
                out_buf.extend_from_slice(line.as_bytes());
                out_buf.push(b'\n');
                // Batch any immediately queued lines into one syscall before flushing.
                while out_buf.len() < 64 * 1024 {
                    match out_rx.try_recv() {
                        Ok(next) => {
                            out_buf.extend_from_slice(next.as_bytes());
                            out_buf.push(b'\n');
                        }
                        Err(_) => break,
                    }
                }
                if writer.write_all(&out_buf).await.is_err() {
                    break;
                }
                if writer.flush().await.is_err() {
                    break;
                }
            }
        });

        let mut buf: Vec<u8> = Vec::with_capacity(8192);
        let mut read_pos: usize = 0;
        let mut scan_pos: usize = 0;
        let mut chunk = [0u8; 8192];
        'read_loop: loop {
            tokio::select! {
                biased;
                _ = &mut close_rx => break 'read_loop,
                read_res = reader.read(&mut chunk) => {
                    match read_res {
                        Ok(0) => break 'read_loop,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            loop {
                                let nl = buf[scan_pos..]
                                    .iter()
                                    .position(|&b| b == b'\n')
                                    .map(|rel| scan_pos + rel);
                                let frame_len = nl.map_or(buf.len() - read_pos, |pos| pos - read_pos);
                                if frame_len > MAX_LOCAL_FRAME_BYTES {
                                    self.close_conn(conn_id, 1009, "message too large");
                                    break 'read_loop;
                                }
                                let Some(pos) = nl else {
                                    scan_pos = buf.len();
                                    break;
                                };
                                let line_slice = &buf[read_pos..pos];
                                let parsed_line = std::str::from_utf8(line_slice).ok().map(str::to_owned);
                                read_pos = pos + 1;
                                scan_pos = read_pos;
                                match parsed_line {
                                    Some(line) => self.handle_raw(conn_id, &line).await,
                                    None => {
                                        self.send_to(
                                            conn_id,
                                            &json!({ "v": 0, "t": "error", "code": "invalid_json" }),
                                        );
                                    }
                                }
                            }
                            if read_pos == buf.len() {
                                buf.clear();
                                read_pos = 0;
                                scan_pos = 0;
                            } else if read_pos >= 8192 {
                                buf.copy_within(read_pos.., 0);
                                let rem = buf.len() - read_pos;
                                buf.truncate(rem);
                                scan_pos = scan_pos.saturating_sub(read_pos);
                                read_pos = 0;
                            }
                        }
                        Err(e) => {
                            debug!("local relay unix read error: {e}");
                            break 'read_loop;
                        }
                    }
                }
            }
        }

        self.detach(conn_id);
        let _ = tokio::time::timeout(Duration::from_millis(50), &mut writer_task).await;
        writer_task.abort();
    }

    fn send_to(&self, conn_id: u64, msg: &Value) {
        let state = self.state.lock().unwrap();
        if let Some(conn) = state.conns.get(&conn_id) {
            conn.send_json(msg);
        }
    }

    fn close_conn(&self, conn_id: u64, code: u16, reason: &str) {
        let close_tx = {
            let mut state = self.state.lock().unwrap();
            let tx = state
                .conns
                .get_mut(&conn_id)
                .and_then(|c| c.close_tx.take());
            Self::detach_locked(&mut state, conn_id);
            tx
        };
        if let Some(tx) = close_tx {
            let _ = tx.send((code, reason.to_owned()));
        }
    }

    fn detach(&self, conn_id: u64) {
        let mut state = self.state.lock().unwrap();
        Self::detach_locked(&mut state, conn_id);
    }

    fn detach_locked(state: &mut BrokerState, conn_id: u64) {
        let Some(mut conn) = state.conns.remove(&conn_id) else {
            return;
        };
        if conn.closed {
            return;
        }
        conn.closed = true;
        if let (Some(account), Some(device)) = (conn.account.as_deref(), conn.device.as_deref()) {
            let still_online = state.conns.values().any(|c| {
                !c.closed
                    && c.account.as_deref() == Some(account)
                    && c.device.as_deref() == Some(device)
            });
            if !still_online {
                Self::broadcast_presence_locked(state, account, device, false, Some(conn_id));
            }
        }
    }

    fn broadcast_presence_locked(
        state: &BrokerState,
        account: &str,
        device: &str,
        online: bool,
        skip_id: Option<u64>,
    ) {
        let raw = json!({ "v": PROTOCOL_VERSION, "t": "presence", "device": device, "online": online })
            .to_string();
        for (&id, c) in &state.conns {
            if Some(id) != skip_id
                && !c.closed
                && c.account.as_deref() == Some(account)
                && c.authenticated
            {
                c.send_raw(&raw);
            }
        }
    }

    // -----------------------------------------------------------------------
    // Main Message Dispatch
    // -----------------------------------------------------------------------

    async fn handle_raw(&self, conn_id: u64, raw: &str) {
        if raw.len() > MAX_LOCAL_FRAME_BYTES {
            self.close_conn(conn_id, 1009, "message too large");
            return;
        }
        {
            let state = self.state.lock().unwrap();
            if state.closed || !state.conns.get(&conn_id).is_some_and(|c| !c.closed) {
                return;
            }
        }

        let msg: Value = match serde_json::from_str(raw) {
            Ok(v) => v,
            Err(_) => {
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "invalid_json" }));
                return;
            }
        };
        let Some(obj) = msg.as_object() else {
            self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        };
        if obj.get("v").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION)) {
            self.send_to(
                conn_id,
                &json!({ "v": 0, "t": "error", "code": "unsupported_version" }),
            );
            return;
        }

        let t = obj.get("t").and_then(Value::as_str).unwrap_or_default();

        // Control operations (handled pre-auth and post-auth).
        match t {
            "local_upgrade_account" => {
                self.on_upgrade_account(conn_id, &msg).await;
                return;
            }
            "local_status" => {
                self.on_local_status(conn_id, &msg);
                return;
            }
            "local_shutdown" => {
                self.on_local_shutdown(conn_id).await;
                return;
            }
            "local_bootstrap" => {
                self.on_local_bootstrap(conn_id, &msg);
                return;
            }
            "local_blob_put" => {
                self.on_local_blob_put(conn_id, &msg);
                return;
            }
            "local_blob_get" => {
                self.on_local_blob_get(conn_id, &msg);
                return;
            }
            _ => {}
        }

        let authenticated = {
            let state = self.state.lock().unwrap();
            state
                .conns
                .get(&conn_id)
                .is_some_and(|c| !c.closed && c.authenticated)
        };
        if !authenticated {
            self.handle_auth(conn_id, &msg);
            return;
        }

        if self.at_door(conn_id) {
            return self.on_door(conn_id, t, &msg, raw);
        }

        match t {
            "devs" => self.on_devs(conn_id, &msg),
            "dev" => self.on_dev(conn_id, &msg, raw),
            "grants" => self.on_grants(conn_id, &msg),
            "grant" => self.on_grant(conn_id, &msg, raw),
            "discs" => self.on_discs(conn_id, &msg),
            "disc" => self.on_disc(conn_id, &msg, raw),
            "sub" => self.on_sub(conn_id, &msg),
            "rec" => self.on_rec(conn_id, &msg, raw),
            "frm" => self.on_frm(conn_id, &msg, raw),
            "cmd" => self.on_cmd(conn_id, &msg, raw),
            "ack" => self.on_ack(conn_id, &msg),
            "device_direct" => self.on_device_direct(conn_id, &msg, raw),
            "meta" | "meta_publish" => self.on_meta(conn_id, &msg, raw),
            "meta_page_ack" => self.on_meta_page_ack(conn_id, &msg),
            "acct" => self.on_acct(conn_id, &msg, raw),
            "accts" => self.on_accts(conn_id, &msg),
            "blob_put" => self.on_blob_put(conn_id, &msg),
            "blob_commit" => self.on_blob_commit(conn_id, &msg),
            "blob_get" => self.on_blob_get(conn_id, &msg),
            "blob_touch" => self.on_blob_touch(conn_id, &msg),
            "thread_deleted" | "thread_delete_status" | "thread_deletions" => {
                self.on_thread_deletion(conn_id, &msg, raw)
            }
            _ => self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unknown_type" })),
        }
    }

    // -----------------------------------------------------------------------
    // Control Ops
    // -----------------------------------------------------------------------

    fn on_local_status(&self, conn_id: u64, msg: &Value) {
        let existing = self.active_account();
        let local_mode = self.is_local_mode();
        let paired = self.is_paired.as_ref().is_some_and(|f| f());
        let attached = self.attached_account();
        let requested_account = msg
            .get("account")
            .and_then(Value::as_str)
            .filter(|s| is_account_id(s));

        let daemon_join_req = if let Some(req_acc) = requested_account {
            // Without an account of the user, the app may start the local one anew.
            if !paired && attached.is_none() {
                Some(join_request(&self.daemon, req_acc))
            } else if existing.as_deref() == Some(req_acc) {
                Some(join_request(&self.daemon, req_acc))
            } else {
                None
            }
        } else {
            existing
                .as_deref()
                .map(|acc| join_request(&self.daemon, acc))
        };

        let mut resp = json!({
            "v": PROTOCOL_VERSION,
            "t": "local_status_result",
            "daemonInstanceId": self.daemon_instance_id,
            "generation": self.generation,
            "version": crate::VERSION,
            "build": self.build,
            "commit": self.commit,
            "device": self.daemon.device,
            "account": existing.or_else(|| attached.clone()),
            "localMode": local_mode,
            "paired": attached.is_some(),
            "accountPath": self.door.lock().unwrap().is_some(),
        });
        if let Some(attached) = attached {
            resp["pairedAccount"] = json!(attached);
            resp["pairedRelay"] = json!(self.pair_relay());
        }
        if let Some(jr) = daemon_join_req {
            resp.as_object_mut()
                .unwrap()
                .insert("joinRequest".to_owned(), serde_json::to_value(jr).unwrap());
        }
        self.send_to(conn_id, &resp);
    }

    async fn on_local_shutdown(&self, conn_id: u64) {
        let verified = {
            let state = self.state.lock().unwrap();
            state
                .conns
                .get(&conn_id)
                .is_some_and(|c| !c.closed && c.peer_verified)
        };
        if !verified {
            self.send_to(
                conn_id,
                &json!({ "v": 0, "t": "error", "code": "unauthorized" }),
            );
            return;
        }
        self.send_to(
            conn_id,
            &json!({
                "v": PROTOCOL_VERSION,
                "t": "local_shutdown_ack",
                "daemonInstanceId": self.daemon_instance_id,
            }),
        );
        // Allow the socket writer task to flush `local_shutdown_ack` before shutting down
        // the listener and closing external connections.
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(25)).await;
        if let Some(cb) = &self.on_shutdown_request {
            cb();
        }
    }

    fn on_local_bootstrap(&self, conn_id: u64, msg: &Value) {
        let _guard = if let Some(reserve) = &self.reserve_bootstrap {
            match reserve() {
                Some(g) => Some(g),
                None => {
                    self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "rv_busy" }));
                    return;
                }
            }
        } else {
            None
        };

        let account = {
            let _serial = self.bootstrap_lock.lock().unwrap();
            // The app lost its key for the local account, or the daemon made that account itself. The
            // conversations are carried over by `kept_threads`.
            let own = self.active_account();
            let replaces = own.is_some() && msg["replace"].as_str() == own.as_deref() && {
                let state = self.state.lock().unwrap();
                let conn = state.conns.get(&conn_id);
                conn.is_some_and(|conn| conn.external && conn.peer_verified)
            };
            if self.is_paired.as_ref().is_some_and(|f| f())
                || self.attached_account().is_some()
                || own.is_some() && !replaces
            {
                self.send_to(
                    conn_id,
                    &json!({ "v": 0, "t": "error", "code": "already_paired" }),
                );
                return;
            }

            let Some(account) = msg
                .get("account")
                .and_then(Value::as_str)
                .filter(|s| is_account_id(s))
            else {
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "invalid" }));
                return;
            };
            let Some(entries) = msg.get("entries").and_then(Value::as_array) else {
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "invalid" }));
                return;
            };
            let Some(grants) = msg.get("grants").and_then(Value::as_array) else {
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "invalid" }));
                return;
            };

            if let Err(err) = self.seed_local_identity(account, entries, grants) {
                self.send_to(
                    conn_id,
                    &json!({ "v": 0, "t": "error", "code": err.code() }),
                );
                return;
            }
            account.to_owned()
        };

        if let Some(cb) = &self.on_identity_committed {
            cb(&account, true);
        }
        self.send_to(
            conn_id,
            &json!({
                "v": PROTOCOL_VERSION,
                "t": "local_bootstrap_ok",
                "account": account,
                "device": self.daemon.device,
                "daemonInstanceId": self.daemon_instance_id,
                "generation": self.generation,
            }),
        );
    }

    fn on_local_blob_put(&self, conn_id: u64, msg: &Value) {
        let res = (|| -> Result<Value, IdentityError> {
            let blob = msg
                .get("blob")
                .and_then(Value::as_str)
                .ok_or_else(|| IdentityError::invalid("invalid local_blob_put"))?;
            let ticket = msg
                .get("ticket")
                .and_then(Value::as_str)
                .ok_or_else(|| IdentityError::invalid("invalid local_blob_put"))?;
            let offset = msg
                .get("offset")
                .and_then(Value::as_u64)
                .ok_or_else(|| IdentityError::invalid("invalid local_blob_put"))?
                as usize;
            let data = msg
                .get("data")
                .and_then(Value::as_str)
                .ok_or_else(|| IdentityError::invalid("invalid local_blob_put"))?;
            let final_flag = msg.get("final") == Some(&Value::Bool(true));
            let bytes = if data.is_empty() {
                Vec::new()
            } else {
                from_b64u(data)?
            };
            if bytes.len() > MAX_LOCAL_BLOB_CHUNK_BYTES {
                return Err(IdentityError::new("too_large", "local blob chunk too large"));
            }
            self.blobs
                .put_chunk(blob, ticket, offset, &bytes, final_flag)?;
            Ok(json!({
                "v": PROTOCOL_VERSION,
                "t": "local_blob_put_ok",
                "blob": blob,
                "offset": offset,
                "final": final_flag,
            }))
        })();
        match res {
            Ok(reply) => self.send_to(conn_id, &reply),
            Err(err) => self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": err.code() })),
        }
    }

    fn on_local_blob_get(&self, conn_id: u64, msg: &Value) {
        let res = (|| -> Result<Value, IdentityError> {
            let blob = msg
                .get("blob")
                .and_then(Value::as_str)
                .ok_or_else(|| IdentityError::invalid("invalid local_blob_get"))?;
            let ticket = msg
                .get("ticket")
                .and_then(Value::as_str)
                .ok_or_else(|| IdentityError::invalid("invalid local_blob_get"))?;
            let offset = msg
                .get("offset")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let limit = msg
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(MAX_LOCAL_BLOB_CHUNK_BYTES as u64) as usize;
            let chunk = self.blobs.get_chunk(blob, ticket, offset, limit)?;
            Ok(json!({
                "v": PROTOCOL_VERSION,
                "t": "local_blob_get_ok",
                "blob": blob,
                "totalBytes": chunk.total_bytes,
                "offset": offset,
                "data": b64u(&chunk.chunk),
                "done": chunk.done,
            }))
        })();
        match res {
            Ok(reply) => self.send_to(conn_id, &reply),
            Err(err) => self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": err.code() })),
        }
    }

    async fn on_upgrade_account(&self, conn_id: u64, msg: &Value) {
        let report = |code: &str| {
            self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": code }));
        };

        let (allowed_conn, busy, prepared) = {
            let state = self.state.lock().unwrap();
            let Some(conn) = state.conns.get(&conn_id) else {
                return;
            };
            (
                conn.external && conn.peer_verified && !conn.authenticated && conn.challenge.is_none(),
                conn.upgrade_in_flight,
                conn.prepared_account.clone(),
            )
        };
        if !allowed_conn {
            return report("unauthorized");
        }
        let Some(handler) = &self.on_upgrade_account else {
            return report("local_unavailable");
        };
        let Some(local_account) = self.active_account() else {
            return report("local_unavailable");
        };
        if !self.is_local_mode() {
            return report("local_unavailable");
        }
        if busy {
            return report("busy");
        }

        let Some(action) = msg
            .get("action")
            .and_then(Value::as_str)
            .filter(|a| matches!(*a, "prepare" | "commit" | "detach"))
        else {
            return report("invalid");
        };
        let Some(account) = msg.get("account").and_then(Value::as_str).filter(|s| is_account_id(s))
        else {
            return report("invalid");
        };
        let Some(relay) = msg.get("relay").and_then(Value::as_str).filter(|s| s.len() <= 2048)
        else {
            return report("invalid");
        };
        let Some(instance_id) = msg.get("daemonInstanceId").and_then(Value::as_str) else {
            return report("invalid");
        };
        if action != "commit" && msg.get("checkpoint").is_some() {
            return report("invalid");
        }
        if instance_id != self.daemon_instance_id {
            return report("wrong_instance");
        }
        if account == local_account {
            return report("wrong_account");
        }

        let checkpoint = if action == "commit" {
            if prepared.as_ref().map(|(a, r)| (a.as_str(), r.as_str())) != Some((account, relay)) {
                return report("unauthorized");
            }
            match parse_checkpoint(msg.get("checkpoint").unwrap_or(&Value::Null)) {
                Ok(c) if c.account == account => Some(c),
                Ok(_) => return report("wrong_account"),
                Err(e) => return report(e.code()),
            }
        } else {
            None
        };

        {
            let mut state = self.state.lock().unwrap();
            if let Some(conn) = state.conns.get_mut(&conn_id) {
                conn.upgrade_in_flight = true;
            }
        }

        let req = LocalAccountUpgradeRequest {
            action: action.to_owned(),
            account: account.to_owned(),
            relay: relay.to_owned(),
            daemon_instance_id: instance_id.to_owned(),
            checkpoint,
            local_account,
            local_device: self.daemon.device.clone(),
        };

        let res = tokio::time::timeout(Duration::from_secs(20), handler(req)).await;

        {
            let mut state = self.state.lock().unwrap();
            if let Some(conn) = state.conns.get_mut(&conn_id) {
                conn.upgrade_in_flight = false;
                if matches!(res, Ok(Ok(_))) && action == "prepare" {
                    conn.prepared_account = Some((account.to_owned(), relay.to_owned()));
                }
            }
        }

        match res {
            Ok(Ok(extra)) => {
                let mut reply = json!({
                    "v": PROTOCOL_VERSION,
                    "t": "local_upgrade_account_result",
                    "action": action,
                    "account": account,
                    "daemonInstanceId": instance_id,
                });
                if let Some(extra_map) = extra.as_object() {
                    let target = reply.as_object_mut().unwrap();
                    for (k, v) in extra_map {
                        target.insert(k.clone(), v.clone());
                    }
                }
                self.send_to(conn_id, &reply);
            }
            Ok(Err(e)) => report(e.code()),
            Err(_) => report("timeout"),
        }
    }

    // -----------------------------------------------------------------------
    // Authentication Handshake (hello -> challenge -> auth -> welcome)
    // -----------------------------------------------------------------------

    fn handle_auth(&self, conn_id: u64, msg: &Value) {
        let pending = {
            let mut state = self.state.lock().unwrap();
            let Some(conn) = state.conns.get_mut(&conn_id) else {
                return;
            };
            conn.challenge.take()
        };

        if let Some(ch) = pending {
            let t = msg.get("t").and_then(Value::as_str);
            let sig_str = msg.get("sig").and_then(Value::as_str);
            if t != Some("auth") || sig_str.is_none_or(|s| s.len() != 86) {
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unauthorized" }));
                self.close_conn(conn_id, 4401, "unauthorized");
                return;
            }
            let Ok(sig_bytes) = from_b64u_fixed::<64>(sig_str.unwrap()) else {
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unauthorized" }));
                self.close_conn(conn_id, 4401, "unauthorized");
                return;
            };

            let mut state = self.state.lock().unwrap();
            let db = self.db.lock().unwrap();
            let Some(list) = Self::load_list_locked(&mut state, &db, &ch.account) else {
                drop(db);
                drop(state);
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unauthorized" }));
                self.close_conn(conn_id, 4401, "unauthorized");
                return;
            };
            let Ok(member) = list.require_known(&ch.device, None) else {
                drop(db);
                drop(state);
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unauthorized" }));
                self.close_conn(conn_id, 4401, "unauthorized");
                return;
            };
            if member.revoked_seq.is_some() {
                drop(db);
                drop(state);
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "revoked" }));
                self.close_conn(conn_id, 4403, "revoked");
                return;
            }
            let Ok(digest) = relay_auth_digest(&ch.account, &ch.device, &ch.value) else {
                drop(db);
                drop(state);
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unauthorized" }));
                self.close_conn(conn_id, 4401, "unauthorized");
                return;
            };
            if !ed25519_verify(&member.sign, &digest, &sig_bytes) {
                drop(db);
                drop(state);
                tracing::warn!(conn_id, device = %ch.device, "local relay auth failed: bad signature");
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unauthorized" }));
                self.close_conn(conn_id, 4401, "unauthorized");
                return;
            }
            let at_door = self.door.lock().unwrap().as_ref().is_some_and(|door| door.account == ch.account);
            if !at_door && Self::active_account_db(&db).is_some_and(|account| account != ch.account) {
                drop(db);
                drop(state);
                // This machine is just joining the account or leaving it.
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unavailable" }));
                self.close_conn(conn_id, 1013, "not_ready");
                return;
            }
            tracing::info!(conn_id, device = %ch.device, account = %ch.account, "local relay peer authenticated");

            if let Some(conn) = state.conns.get_mut(&conn_id) {
                conn.account = Some(ch.account.clone());
                conn.device = Some(ch.device.clone());
                conn.authenticated = true;
                conn.at_door = at_door;
            } else {
                return;
            }

            let mut online: Vec<String> = state
                .conns
                .values()
                .filter(|p| !p.closed && p.account.as_deref() == Some(ch.account.as_str()))
                .filter_map(|p| p.device.clone())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            online.sort();

            let local_mode = Self::is_local_mode_db(&db);
            let pending_envelopes: Vec<String> = db
                .prepare(
                    "SELECT envelope FROM local_relay_mailbox WHERE account = ?1 AND recipient = ?2 AND acked = 0 ORDER BY n ASC",
                )
                .and_then(|mut stmt| {
                    let rows = stmt.query_map(params![&ch.account, &ch.device], |r| {
                        r.get::<_, String>(0)
                    })?;
                    Ok(rows.filter_map(Result::ok).collect())
                })
                .unwrap_or_default();

            if let Some(conn) = state.conns.get_mut(&conn_id) {
                conn.send_json(&json!({
                    "v": PROTOCOL_VERSION,
                    "t": "welcome",
                    "device": ch.device,
                    "online": online,
                    "metaResume": true,
                    "threadDelete": true,
                    "localMode": local_mode,
                    "daemonInstanceId": self.daemon_instance_id,
                    "generation": self.generation,
                }));
                for env in &pending_envelopes {
                    conn.send_raw(env);
                }
                conn.send_json(&json!({
                    "v": PROTOCOL_VERSION,
                    "t": "mailbox_end",
                    "count": pending_envelopes.len(),
                }));
                conn.mailbox_ready = true;
            }
            Self::broadcast_presence_locked(&state, &ch.account, &ch.device, true, Some(conn_id));
            return;
        }

        // Expect `hello`
        let t = msg.get("t").and_then(Value::as_str);
        let mode = msg.get("mode").and_then(Value::as_str);
        let account = msg.get("account").and_then(Value::as_str);
        let device = msg.get("device").and_then(Value::as_str);
        if t != Some("hello")
            || mode != Some("device")
            || !account.is_some_and(is_account_id)
            || !device.is_some_and(is_device_id)
        {
            self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unauthorized" }));
            self.close_conn(conn_id, 4401, "unauthorized");
            return;
        }

        let challenge = RelayAuthChallenge {
            nonce: b64u(&random_bytes::<32>()),
            relay: LOCAL_RELAY_ORIGIN.to_owned(),
            at: (self.now)(),
        };
        let mut state = self.state.lock().unwrap();
        if let Some(conn) = state.conns.get_mut(&conn_id) {
            conn.send_json(&json!({
                "v": PROTOCOL_VERSION,
                "t": "challenge",
                "nonce": challenge.nonce,
                "relay": challenge.relay,
                "at": challenge.at,
            }));
            conn.challenge = Some(PendingChallenge {
                account: account.unwrap().to_owned(),
                device: device.unwrap().to_owned(),
                value: challenge,
            });
        }
    }

    // -----------------------------------------------------------------------
    // Authenticated Protocol Operations
    // -----------------------------------------------------------------------

    fn on_devs(&self, conn_id: u64, msg: &Value) {
        let mut state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let Some(conn) = state.conns.get_mut(&conn_id) else {
            return;
        };
        let Some(conn_account) = conn.account.clone() else {
            return;
        };
        let account = msg.get("account").and_then(Value::as_str);
        if account != Some(conn_account.as_str()) {
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "wrong_account" }));
            return;
        }
        let after = msg
            .get("after")
            .and_then(Value::as_u64)
            .filter(|&n| n <= MAX_SAFE_INTEGER)
            .unwrap_or(0);

        let rows: Vec<(u64, String, String)> = db
            .prepare(
                "SELECT seq, hash, envelope FROM local_relay_devs WHERE account = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3",
            )
            .and_then(|mut stmt| {
                let iter = stmt.query_map(
                    params![&conn_account, after as i64, (PAGE_SIZE + 1) as i64],
                    |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
                )?;
                Ok(iter.filter_map(Result::ok).collect())
            })
            .unwrap_or_default();

        let more = rows.len() > PAGE_SIZE;
        let page = if more { &rows[..PAGE_SIZE] } else { &rows[..] };
        for (_, _, env) in page {
            conn.send_raw(env);
        }
        if !more {
            conn.watches.insert(WatchKind::Devs);
        }
        let last: Option<(u64, String)> = db
            .query_row(
                "SELECT seq, hash FROM local_relay_devs WHERE account = ?1 ORDER BY seq DESC LIMIT 1",
                params![&conn_account],
                |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, String>(1)?)),
            )
            .optional()
            .ok()
            .flatten();
        let next = page.last().map_or(after, |(seq, _, _)| *seq);
        let head = last.map(|(seq, hash)| json!({ "seq": seq, "hash": hash }));
        conn.send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "devs_end",
            "account": conn_account,
            "after": after,
            "count": page.len(),
            "next": next,
            "more": more,
            "head": head,
        }));
    }

    fn on_dev(&self, conn_id: u64, msg: &Value, raw: &str) {
        let parsed = match parse_device_entry(msg) {
            Ok(e) => e,
            Err(e) => {
                self.send_to(conn_id, &json!({ "v": 0, "t": "rejected", "code": e.code() }));
                return;
            }
        };

        let mut state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let (conn_account, conn_device) = match state.conns.get(&conn_id) {
            Some(c) if c.account.is_some() && c.device.is_some() => {
                (c.account.clone().unwrap(), c.device.clone().unwrap())
            }
            _ => return,
        };
        if parsed.account != conn_account {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "account": parsed.account, "seq": parsed.seq, "code": "wrong_account"
            }));
            return;
        }
        if parsed.author != conn_device {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "account": parsed.account, "seq": parsed.seq, "code": "author_mismatch"
            }));
            return;
        }

        let mut next_list = Self::load_list_locked(&mut state, &db, &parsed.account)
            .cloned()
            .unwrap_or_else(|| DeviceList::new(&parsed.account).unwrap());
        if let Err(e) = next_list.append(msg) {
            let head = next_list
                .head()
                .map(|(seq, hash)| json!({ "seq": seq, "hash": b64u(&hash) }));
            state.conns[&conn_id].send_json(&json!({
                "v": 0,
                "t": "rejected",
                "account": parsed.account,
                "seq": parsed.seq,
                "code": e.code(),
                "head": head,
            }));
            return;
        }
        let Ok(text) = canonicalize(msg) else {
            return;
        };
        let Ok(hash) = entry_hash(msg) else {
            return;
        };
        if db
            .execute(
                "INSERT INTO local_relay_devs (account, seq, hash, envelope) VALUES (?1, ?2, ?3, ?4)",
                params![parsed.account, parsed.seq as i64, b64u(&hash), text],
            )
            .is_err()
        {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "account": parsed.account, "seq": parsed.seq, "code": "seq_conflict"
            }));
            return;
        }
        state.lists.insert(parsed.account.clone(), next_list);
        state.conns[&conn_id].send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "dev_appended",
            "account": parsed.account,
            "seq": parsed.seq,
        }));
        for (&id, peer) in &state.conns {
            if id != conn_id
                && !peer.closed
                && peer.account.as_deref() == Some(parsed.account.as_str())
                && peer.watches.contains(&WatchKind::Devs)
            {
                peer.send_raw(raw);
            }
        }
    }

    fn on_grants(&self, conn_id: u64, msg: &Value) {
        let state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let Some(conn) = state.conns.get(&conn_id) else {
            return;
        };
        let (Some(account), Some(device)) = (conn.account.as_deref(), conn.device.as_deref()) else {
            return;
        };
        let to = msg
            .get("to")
            .map(|v| v.as_str())
            .unwrap_or(Some(device));
        if to != Some(device) {
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        }
        let after = msg
            .get("after")
            .and_then(Value::as_u64)
            .filter(|&n| n <= MAX_SAFE_INTEGER)
            .unwrap_or(0);
        let scope = msg.get("scope").and_then(Value::as_str);

        let rows: Vec<(u64, String)> = match scope {
            Some(sc) => db
                .prepare(
                    "SELECT n, envelope FROM local_relay_grants WHERE account = ?1 AND recipient = ?2 AND scope = ?3 AND n > ?4 ORDER BY n ASC LIMIT ?5",
                )
                .and_then(|mut stmt| {
                    let iter = stmt.query_map(
                        params![account, device, sc, after as i64, (PAGE_SIZE + 1) as i64],
                        |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, String>(1)?)),
                    )?;
                    Ok(iter.filter_map(Result::ok).collect())
                })
                .unwrap_or_default(),
            None => db
                .prepare(
                    "SELECT n, envelope FROM local_relay_grants WHERE account = ?1 AND recipient = ?2 AND n > ?3 ORDER BY n ASC LIMIT ?4",
                )
                .and_then(|mut stmt| {
                    let iter = stmt.query_map(
                        params![account, device, after as i64, (PAGE_SIZE + 1) as i64],
                        |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, String>(1)?)),
                    )?;
                    Ok(iter.filter_map(Result::ok).collect())
                })
                .unwrap_or_default(),
        };

        let more = rows.len() > PAGE_SIZE;
        let page = if more { &rows[..PAGE_SIZE] } else { &rows[..] };
        for (_, env) in page {
            conn.send_raw(env);
        }
        let next = page.last().map_or(after, |(n, _)| *n);
        let mut end = json!({
            "v": PROTOCOL_VERSION,
            "t": "grants_end",
            "to": device,
            "count": page.len(),
            "next": next,
            "more": more,
        });
        if let Some(sc) = scope {
            end.as_object_mut()
                .unwrap()
                .insert("scope".to_owned(), Value::String(sc.to_owned()));
        }
        conn.send_json(&end);
    }

    fn on_grant(&self, conn_id: u64, msg: &Value, raw: &str) {
        let grant = match parse_grant(msg) {
            Ok(g) => g,
            Err(e) => {
                self.send_to(conn_id, &json!({ "v": 0, "t": "rejected", "code": e.code() }));
                return;
            }
        };

        let mut state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let (conn_account, conn_device) = match state.conns.get(&conn_id) {
            Some(c) if c.account.is_some() && c.device.is_some() => {
                (c.account.clone().unwrap(), c.device.clone().unwrap())
            }
            _ => return,
        };
        if grant.account != conn_account {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "scope": grant.scope, "key": grant.key, "to": grant.to, "code": "wrong_account"
            }));
            return;
        }
        if grant.author != conn_device {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "scope": grant.scope, "key": grant.key, "to": grant.to, "code": "author_mismatch"
            }));
            return;
        }
        let Some(list) = Self::load_list_locked(&mut state, &db, &grant.account) else {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "scope": grant.scope, "key": grant.key, "to": grant.to, "code": "wrong_account"
            }));
            return;
        };
        if let Err(e) = verify_grant(list, msg, true) {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "scope": grant.scope, "key": grant.key, "to": grant.to, "code": e.code()
            }));
            return;
        }

        let existing: Option<String> = db
            .query_row(
                "SELECT envelope FROM local_relay_grants WHERE account = ?1 AND scope = ?2 AND key_id = ?3 AND recipient = ?4",
                params![&grant.account, &grant.scope, &grant.key, &grant.to],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        if existing.is_some() {
            state.conns[&conn_id].send_json(&json!({
                "v": PROTOCOL_VERSION,
                "t": "granted",
                "scope": grant.scope,
                "key": grant.key,
                "to": grant.to,
                "duplicate": true,
            }));
            return;
        }
        let _ = db.execute(
            "INSERT INTO local_relay_grants (account, scope, key_id, recipient, author, envelope) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![&grant.account, &grant.scope, &grant.key, &grant.to, &grant.author, raw],
        );
        state.conns[&conn_id].send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "granted",
            "scope": grant.scope,
            "key": grant.key,
            "to": grant.to,
            "duplicate": false,
        }));
        for (&id, peer) in &state.conns {
            if id != conn_id
                && !peer.closed
                && peer.account.as_deref() == Some(grant.account.as_str())
                && peer.device.as_deref() == Some(grant.to.as_str())
            {
                peer.send_raw(raw);
            }
        }
    }

    /// Stores keys that this machine shares in the local account, before anything is written with them.
    pub(crate) fn commit_own_grants(&self, grants: &[Value]) -> Result<(), IdentityError> {
        let mut state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        for grant in grants {
            let parsed = parse_grant(grant)?;
            let list = Self::load_list_locked(&mut state, &db, &parsed.account)
                .ok_or_else(|| IdentityError::new("wrong_account", "no device list"))?;
            verify_grant(list, grant, true)?;
            if parsed.author != self.daemon.device {
                return Err(IdentityError::new("author_mismatch", "not a grant of this machine"));
            }
            let raw = grant.to_string();
            let added = db
                .execute(
                    "INSERT OR IGNORE INTO local_relay_grants (account, scope, key_id, recipient, author, envelope) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![&parsed.account, &parsed.scope, &parsed.key, &parsed.to, &parsed.author, &raw],
                )
                .map_err(|err| IdentityError::invalid(err.to_string()))?;
            if added == 0 {
                continue;
            }
            for peer in state.conns.values() {
                if !peer.closed
                    && peer.account.as_deref() == Some(parsed.account.as_str())
                    && peer.device.as_deref() == Some(parsed.to.as_str())
                {
                    peer.send_raw(&raw);
                }
            }
        }
        Ok(())
    }

    fn on_discs(&self, conn_id: u64, msg: &Value) {
        let mut state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let Some(conn) = state.conns.get_mut(&conn_id) else {
            return;
        };
        let Some(conn_account) = conn.account.clone() else {
            return;
        };
        if msg.get("account").and_then(Value::as_str) != Some(conn_account.as_str()) {
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "wrong_account" }));
            return;
        }
        let after = msg.get("after").and_then(Value::as_str).unwrap_or("");
        conn.watches.insert(WatchKind::Discs);

        let rows: Vec<(String, String)> = db
            .prepare(
                "SELECT author, envelope FROM local_relay_discs WHERE account = ?1 AND author > ?2 ORDER BY author ASC LIMIT ?3",
            )
            .and_then(|mut stmt| {
                let iter = stmt.query_map(
                    params![&conn_account, after, (PAGE_SIZE + 1) as i64],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )?;
                Ok(iter.filter_map(Result::ok).collect())
            })
            .unwrap_or_default();

        let more = rows.len() > PAGE_SIZE;
        let page = if more { &rows[..PAGE_SIZE] } else { &rows[..] };
        for (_, env) in page {
            conn.send_raw(env);
        }
        let next = page
            .last()
            .map_or_else(|| after.to_owned(), |(author, _)| author.clone());
        conn.send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "discs_end",
            "account": conn_account,
            "count": page.len(),
            "next": next,
            "more": more,
        }));
    }

    fn on_disc(&self, conn_id: u64, msg: &Value, raw: &str) {
        let disc = match parse_discovery_envelope(msg) {
            Ok(d) => d,
            Err(e) => {
                self.send_to(conn_id, &json!({ "v": 0, "t": "rejected", "code": e.code() }));
                return;
            }
        };

        let mut state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let (conn_account, conn_device) = match state.conns.get(&conn_id) {
            Some(c) if c.account.is_some() && c.device.is_some() => {
                (c.account.clone().unwrap(), c.device.clone().unwrap())
            }
            _ => return,
        };
        if disc.account != conn_account {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "account": disc.account, "author": disc.author, "seq": disc.seq, "code": "wrong_account"
            }));
            return;
        }
        if disc.author != conn_device {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "account": disc.account, "author": disc.author, "seq": disc.seq, "code": "author_mismatch"
            }));
            return;
        }
        let Some(list) = Self::load_list_locked(&mut state, &db, &disc.account) else {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "account": disc.account, "author": disc.author, "seq": disc.seq, "code": "wrong_account"
            }));
            return;
        };
        if let Err(e) = verify_discovery_envelope(list, msg) {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "account": disc.account, "author": disc.author, "seq": disc.seq, "code": e.code()
            }));
            return;
        }

        let prev_seq: Option<u64> = db
            .query_row(
                "SELECT seq FROM local_relay_discs WHERE account = ?1 AND author = ?2",
                params![&disc.account, &disc.author],
                |r| Ok(r.get::<_, i64>(0)? as u64),
            )
            .optional()
            .ok()
            .flatten();
        if prev_seq.is_some_and(|prev| disc.seq <= prev) {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "account": disc.account, "author": disc.author, "seq": disc.seq, "code": "stale"
            }));
            return;
        }
        let _ = db.execute(
            "INSERT OR REPLACE INTO local_relay_discs (account, author, seq, envelope) VALUES (?1, ?2, ?3, ?4)",
            params![&disc.account, &disc.author, disc.seq as i64, raw],
        );
        state.conns[&conn_id].send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "disc_stored",
            "account": disc.account,
            "author": disc.author,
            "seq": disc.seq,
        }));
        for (&id, peer) in &state.conns {
            if id != conn_id
                && !peer.closed
                && peer.account.as_deref() == Some(disc.account.as_str())
                && peer.watches.contains(&WatchKind::Discs)
            {
                peer.send_raw(raw);
            }
        }
    }

    fn thread_head(db: &Connection, account: &str, thread: &str) -> Option<ThreadHead> {
        db.prepare_cached(
            "SELECT epoch, seq, hash, writer FROM local_relay_records WHERE account = ?1 AND thread = ?2 ORDER BY epoch DESC, seq DESC LIMIT 1",
        )
        .ok()?
        .query_row(params![account, thread], |r| {
            Ok(ThreadHead {
                epoch: r.get::<_, i64>(0)? as u64,
                seq: r.get::<_, i64>(1)? as u64,
                hash: r.get(2)?,
                writer: r.get(3)?,
            })
        })
        .optional()
        .ok()
        .flatten()
    }

    fn meta_head(db: &mut Connection, account: &str, thread: &str) -> MetaStreamCursor {
        let head: Option<(Option<i64>, Option<String>)> = db
            .prepare_cached(
                "SELECT cursor_seq, cursor_hash FROM local_relay_meta WHERE account = ?1 AND thread = ?2 ORDER BY cursor_seq DESC LIMIT 1",
            )
            .ok()
            .and_then(|mut stmt| {
                stmt.query_row(params![account, thread], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()
                    .ok()
                    .flatten()
            });
        let Some((cseq, chash)) = head else {
            return empty_meta_cursor();
        };
        if let (Some(seq), Some(hash)) = (cseq, chash) {
            return MetaStreamCursor {
                seq: seq as u64,
                hash,
            };
        }
        // Backfill legacy rows lazily.
        let Ok(tx) = db.transaction() else {
            return empty_meta_cursor();
        };
        let rows: Vec<(i64, String)> = tx
            .prepare("SELECT seq, digest FROM local_relay_meta WHERE account = ?1 AND thread = ?2 ORDER BY seq ASC")
            .and_then(|mut stmt| {
                let iter = stmt.query_map(params![account, thread], |r| Ok((r.get(0)?, r.get(1)?)))?;
                Ok(iter.filter_map(Result::ok).collect())
            })
            .unwrap_or_default();
        let mut cursor = empty_meta_cursor();
        for (row_seq, digest) in rows {
            if let Ok(next) = extend_meta_cursor(account, thread, &cursor, &digest) {
                cursor = next;
                let _ = tx.execute(
                    "UPDATE local_relay_meta SET cursor_seq = ?1, cursor_hash = ?2 WHERE seq = ?3",
                    params![cursor.seq as i64, &cursor.hash, row_seq],
                );
            }
        }
        let _ = tx.commit();
        cursor
    }

    fn send_record_pages(
        conn: &PeerConn,
        db: &Connection,
        account: &str,
        thread: &str,
        sub: &mut LocalSubscription,
        head: Option<&ThreadHead>,
    ) {
        let head_info = head.map(|h| json!({ "epoch": h.epoch, "seq": h.seq, "hash": h.hash }));
        let Some(head) = head else {
            conn.send_json(&json!({
                "v": PROTOCOL_VERSION,
                "t": "page_end",
                "thread": thread,
                "epoch": sub.epoch,
                "after": sub.after,
                "count": 0,
                "more": false,
                "head": Value::Null,
            }));
            return;
        };

        loop {
            let epoch = sub.epoch;
            let after = sub.after;
            let rows: Vec<(u64, String)> = db
                .prepare_cached(
                    "SELECT seq, envelope FROM local_relay_records WHERE account = ?1 AND thread = ?2 AND epoch = ?3 AND seq > ?4 ORDER BY seq ASC LIMIT ?5",
                )
                .and_then(|mut stmt| {
                    let iter = stmt.query_map(
                        params![account, thread, epoch as i64, after as i64, PAGE_SIZE as i64],
                        |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, String>(1)?)),
                    )?;
                    Ok(iter.filter_map(Result::ok).collect())
                })
                .unwrap_or_default();
            for (_, env) in &rows {
                conn.send_raw(env);
            }
            sub.after = rows.last().map_or(after, |(seq, _)| *seq);
            let at_head = epoch > head.epoch || (epoch == head.epoch && sub.after >= head.seq);
            conn.send_json(&json!({
                "v": PROTOCOL_VERSION,
                "t": "page_end",
                "thread": thread,
                "epoch": epoch,
                "after": after,
                "count": rows.len(),
                "more": !at_head,
                "head": head_info,
            }));
            if at_head {
                return;
            }
            if rows.len() < PAGE_SIZE {
                sub.epoch += 1;
                sub.after = 0;
            }
        }
    }

    fn send_meta_page(
        conn: &PeerConn,
        db: &mut Connection,
        account: &str,
        thread: &str,
        resume: &mut MetaResume,
    ) {
        let head = Self::meta_head(db, account, thread);
        let after = resume.cursor.clone();
        let rows: Vec<(u64, String, String)> = db
            .prepare_cached(
                "SELECT cursor_seq, cursor_hash, envelope FROM local_relay_meta WHERE account = ?1 AND thread = ?2 AND cursor_seq > ?3 ORDER BY cursor_seq ASC LIMIT ?4",
            )
            .and_then(|mut stmt| {
                let iter = stmt.query_map(
                    params![account, thread, after.seq as i64, META_PAGE_ROWS as i64],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)? as u64,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    },
                )?;
                Ok(iter.filter_map(Result::ok).collect())
            })
            .unwrap_or_default();

        let mut next = after.clone();
        let mut count = 0usize;
        let mut bytes = 0usize;
        for (seq, hash, envelope) in rows {
            bytes += envelope.len();
            if bytes > META_PAGE_BYTES {
                break;
            }
            conn.send_raw(&envelope);
            next = MetaStreamCursor { seq, hash };
            count += 1;
        }
        resume.awaiting = Some(next.clone());
        conn.send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "meta_page_end",
            "thread": thread,
            "id": resume.id,
            "after": after,
            "next": next,
            "head": head,
            "count": count,
        }));
    }

    fn on_sub(&self, conn_id: u64, msg: &Value) {
        let mut state = self.state.lock().unwrap();
        let mut db = self.db.lock().unwrap();
        let Some(conn) = state.conns.get_mut(&conn_id) else {
            return;
        };
        let Some(account) = conn.account.clone() else {
            return;
        };
        let Some(thread) = msg
            .get("thread")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        };

        let deleted: Option<String> = db
            .query_row(
                "SELECT marker FROM local_relay_deleted WHERE account = ?1 AND thread = ?2",
                params![&account, thread],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        if let Some(marker) = deleted {
            conn.send_raw(&marker);
            return;
        }

        let epoch_arg = match msg.get("epoch") {
            None => None,
            Some(v) => match v.as_u64().filter(|&n| n <= MAX_SAFE_INTEGER) {
                Some(n) => Some(n),
                None => {
                    conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
                    return;
                }
            },
        };
        let after_arg = match msg.get("after") {
            None => None,
            Some(v) => match v.as_u64().filter(|&n| n <= MAX_SAFE_INTEGER) {
                Some(n) => Some(n),
                None => {
                    conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
                    return;
                }
            },
        };

        let mut resume = None;
        if let Some(mr) = msg.get("metaResume") {
            let Some(req) = mr.as_object() else {
                conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid", "thread": thread }));
                return;
            };
            let Some(sub_id) = req
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| is_meta_subscription_id(s))
            else {
                conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid", "thread": thread }));
                return;
            };
            if msg.get("meta").is_some() {
                conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid", "thread": thread }));
                return;
            }
            let Ok(cursor) = parse_meta_stream_cursor(req.get("after").unwrap_or(&Value::Null))
            else {
                conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid", "thread": thread }));
                return;
            };
            let _ = Self::meta_head(&mut db, &account, thread);
            let pinned: Option<MetaStreamCursor> = if cursor.seq == 0 {
                Some(empty_meta_cursor())
            } else {
                db.query_row(
                    "SELECT cursor_seq, cursor_hash FROM local_relay_meta WHERE account = ?1 AND thread = ?2 AND cursor_seq = ?3",
                    params![&account, thread, cursor.seq as i64],
                    |r| {
                        Ok(MetaStreamCursor {
                            seq: r.get::<_, i64>(0)? as u64,
                            hash: r.get(1)?,
                        })
                    },
                )
                .optional()
                .ok()
                .flatten()
            };
            if !pinned.as_ref().is_some_and(|p| equal_meta_cursor(p, &cursor)) {
                conn.subs.remove(thread);
                conn.send_json(&json!({
                    "v": PROTOCOL_VERSION,
                    "t": "meta_reset_required",
                    "thread": thread,
                    "id": sub_id,
                }));
                return;
            }
            resume = Some(MetaResume {
                id: sub_id.to_owned(),
                cursor,
                awaiting: None,
            });
        }

        let head = Self::thread_head(&db, &account, thread);
        let mut sub = LocalSubscription {
            epoch: epoch_arg.unwrap_or_else(|| head.as_ref().map_or(0, |h| h.epoch)),
            after: after_arg.unwrap_or(0),
            live: false,
            meta: msg.get("meta") == Some(&Value::Bool(true)),
            resume,
        };

        Self::send_record_pages(conn, &db, &account, thread, &mut sub, head.as_ref());
        if let Some(ref mut r) = sub.resume {
            Self::send_meta_page(conn, &mut db, &account, thread, r);
        } else {
            sub.live = true;
            if sub.meta {
                let meta_rows: Vec<String> = db
                    .prepare("SELECT envelope FROM local_relay_meta WHERE account = ?1 AND thread = ?2 ORDER BY seq ASC")
                    .and_then(|mut stmt| {
                        let iter = stmt.query_map(params![&account, thread], |r| r.get(0))?;
                        Ok(iter.filter_map(Result::ok).collect())
                    })
                    .unwrap_or_default();
                for env in meta_rows {
                    conn.send_raw(&env);
                }
            }
        }
        conn.subs.insert(thread.to_owned(), sub);
    }

    fn on_meta_page_ack(&self, conn_id: u64, msg: &Value) {
        let mut state = self.state.lock().unwrap();
        let mut db = self.db.lock().unwrap();
        let Some(conn) = state.conns.get_mut(&conn_id) else {
            return;
        };
        let Some(account) = conn.account.clone() else {
            return;
        };
        let Some(thread) = msg.get("thread").and_then(Value::as_str) else {
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        };
        let Some(id) = msg
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| is_meta_subscription_id(s))
        else {
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        };
        let Ok(next) = parse_meta_stream_cursor(msg.get("next").unwrap_or(&Value::Null)) else {
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        };

        let Some(mut sub) = conn.subs.remove(thread) else {
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        };
        let valid = !sub.live
            && sub.resume.as_ref().is_some_and(|r| {
                r.id == id
                    && r.awaiting
                        .as_ref()
                        .is_some_and(|a| equal_meta_cursor(a, &next))
            });
        if !valid {
            conn.subs.insert(thread.to_owned(), sub);
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        }

        if let Some(ref mut r) = sub.resume {
            r.awaiting = None;
            r.cursor = next.clone();
        }
        let head = Self::thread_head(&db, &account, thread);
        if let Some(ref h) = head {
            if h.epoch != sub.epoch || h.seq != sub.after {
                Self::send_record_pages(conn, &db, &account, thread, &mut sub, Some(h));
                if let Some(ref mut r) = sub.resume {
                    Self::send_meta_page(conn, &mut db, &account, thread, r);
                }
                conn.subs.insert(thread.to_owned(), sub);
                return;
            }
        }
        let mhead = Self::meta_head(&mut db, &account, thread);
        if !equal_meta_cursor(&next, &mhead) {
            if let Some(ref mut r) = sub.resume {
                Self::send_meta_page(conn, &mut db, &account, thread, r);
            }
            conn.subs.insert(thread.to_owned(), sub);
            return;
        }
        let records = head.map(|h| json!({ "epoch": h.epoch, "seq": h.seq, "hash": h.hash }));
        conn.send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "meta_live",
            "thread": thread,
            "id": id,
            "records": records,
            "meta": next,
        }));
        sub.live = true;
        conn.subs.insert(thread.to_owned(), sub);
    }

    fn on_meta(&self, conn_id: u64, msg: &Value, raw: &str) {
        let (text, env_res) = if msg.get("t").and_then(Value::as_str) == Some("meta_publish") {
            let t = msg.get("envelope").and_then(Value::as_str).unwrap_or(raw);
            let res = serde_json::from_str::<Value>(t)
                .map_err(IdentityError::from)
                .and_then(|v| parse_meta_envelope(&v));
            (t, res)
        } else {
            // `msg` is already parsed from `raw` — avoid re-parsing JSON on every live meta.
            (raw, parse_meta_envelope(msg))
        };
        let env = match env_res {
            Ok(e) => e,
            Err(e) => {
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": e.code() }));
                return;
            }
        };

        let mut state = self.state.lock().unwrap();
        let mut db = self.db.lock().unwrap();
        let Some(account) = state.conns.get(&conn_id).and_then(|c| c.account.clone()) else {
            return;
        };
        let digest = meta_envelope_digest(text.as_bytes());
        let head = Self::meta_head(&mut db, &account, &env.thread);

        let existing: Option<MetaStreamCursor> = db
            .prepare_cached(
                "SELECT cursor_seq, cursor_hash FROM local_relay_meta WHERE account = ?1 AND thread = ?2 AND digest = ?3",
            )
            .ok()
            .and_then(|mut stmt| {
                stmt.query_row(params![&account, &env.thread, &digest], |r| {
                    Ok(MetaStreamCursor {
                        seq: r.get::<_, i64>(0)? as u64,
                        hash: r.get(1)?,
                    })
                })
                .optional()
                .ok()
                .flatten()
            });
        if let Some(existing_cursor) = existing {
            if let Some(conn) = state.conns.get(&conn_id) {
                if conn
                    .subs
                    .get(&env.thread)
                    .is_some_and(|s| s.live && s.resume.is_some())
                {
                    conn.send_json(&json!({
                        "v": PROTOCOL_VERSION,
                        "t": "meta_stored",
                        "thread": env.thread,
                        "digest": digest,
                        "at": existing_cursor,
                        "duplicate": true,
                    }));
                }
            }
            return;
        }

        let Ok(at) = extend_meta_cursor(&account, &env.thread, &head, &digest) else {
            self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        };
        let _ = db
            .prepare_cached(
                "INSERT INTO local_relay_meta (account, thread, digest, envelope, cursor_seq, cursor_hash) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .and_then(|mut stmt| {
                stmt.execute(params![&account, &env.thread, &digest, text, at.seq as i64, &at.hash])
            });

        if let Some(conn) = state.conns.get(&conn_id) {
            if conn
                .subs
                .get(&env.thread)
                .is_some_and(|s| s.live && s.resume.is_some())
            {
                conn.send_json(&json!({
                    "v": PROTOCOL_VERSION,
                    "t": "meta_stored",
                    "thread": env.thread,
                    "digest": digest,
                    "at": at,
                    "duplicate": false,
                }));
            }
        }

        for (&peer_id, peer) in &mut state.conns {
            if peer.closed || peer.account.as_deref() != Some(account.as_str()) {
                continue;
            }
            let Some(watch) = peer.subs.get_mut(&env.thread) else {
                continue;
            };
            if !watch.live {
                continue;
            }
            let Some(ref mut resume) = watch.resume else {
                if peer_id != conn_id {
                    peer.send_raw(text);
                }
                continue;
            };
            let after = resume.cursor.clone();
            let sub_id = resume.id.clone();
            resume.cursor = at.clone();
            peer.send_raw(text);
            peer.send_json(&json!({
                "v": PROTOCOL_VERSION,
                "t": "meta_page_end",
                "thread": env.thread,
                "id": sub_id,
                "after": after,
                "next": at,
                "head": at,
                "count": 1,
            }));
        }
    }

    fn on_rec(&self, conn_id: u64, msg: &Value, raw: &str) {
        let rec = match parse_record_envelope(msg) {
            Ok(r) => r,
            Err(e) => {
                self.send_to(conn_id, &json!({ "v": 0, "t": "rejected", "code": e.code() }));
                return;
            }
        };

        let state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let (account, device) = match state.conns.get(&conn_id) {
            Some(c) if c.account.is_some() && c.device.is_some() => {
                (c.account.clone().unwrap(), c.device.clone().unwrap())
            }
            _ => return,
        };
        if rec.author != device {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "thread": rec.thread, "epoch": rec.epoch, "seq": rec.seq, "code": "author_mismatch"
            }));
            return;
        }

        let head = Self::thread_head(&db, &account, &rec.thread);
        let head_info = head
            .as_ref()
            .map(|h| json!({ "epoch": h.epoch, "seq": h.seq, "hash": h.hash }));
        let reject = |code: &str| {
            state.conns[&conn_id].send_json(&json!({
                "v": 0,
                "t": "rejected",
                "thread": rec.thread,
                "epoch": rec.epoch,
                "seq": rec.seq,
                "code": code,
                "head": head_info,
            }));
        };

        let prev_bytes = match from_b64u_fixed::<32>(&rec.prev) {
            Ok(b) => b,
            Err(_) => return reject("invalid"),
        };

        match &head {
            None => {
                if rec.epoch != 0 {
                    return reject("epoch_mismatch");
                }
                if rec.seq != 1 {
                    return reject("seq_conflict");
                }
                if prev_bytes != genesis_hash() {
                    return reject("prev_mismatch");
                }
            }
            Some(h) => {
                if rec.author != h.writer {
                    return reject("not_writer");
                }
                let Ok(head_hash) = from_b64u_fixed::<32>(&h.hash) else {
                    return reject("invalid");
                };
                if rec.epoch == h.epoch {
                    if rec.seq != h.seq + 1 {
                        return reject("seq_conflict");
                    }
                    if prev_bytes != head_hash {
                        return reject("prev_mismatch");
                    }
                } else if rec.epoch == h.epoch + 1 {
                    if rec.seq != 1 {
                        return reject("seq_conflict");
                    }
                    if prev_bytes != head_hash {
                        return reject("prev_mismatch");
                    }
                } else if rec.epoch < h.epoch {
                    return reject("epoch_closed");
                } else {
                    return reject("epoch_mismatch");
                }
            }
        }

        let (Ok(ct), Ok(sig)) = (from_b64u(&rec.ct), from_b64u_fixed::<64>(&rec.sig)) else {
            return reject("invalid");
        };
        let Ok(hash) = record_hash(&rec.header(), &ct, &sig) else {
            return reject("invalid");
        };
        if db
            .prepare_cached(
                "INSERT INTO local_relay_records (account, thread, epoch, seq, hash, writer, envelope) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .and_then(|mut stmt| {
                stmt.execute(params![
                    &account,
                    &rec.thread,
                    rec.epoch as i64,
                    rec.seq as i64,
                    b64u(&hash),
                    &rec.author,
                    raw
                ])
            })
            .is_err()
        {
            return reject("seq_conflict");
        }

        state.conns[&conn_id].send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "appended",
            "thread": rec.thread,
            "epoch": rec.epoch,
            "seq": rec.seq,
        }));
        for (&id, peer) in &state.conns {
            if id != conn_id
                && !peer.closed
                && peer.account.as_deref() == Some(account.as_str())
                && peer.subs.get(&rec.thread).is_some_and(|s| s.live)
            {
                peer.send_raw(raw);
            }
        }
    }

    fn on_frm(&self, conn_id: u64, msg: &Value, raw: &str) {
        let env = match parse_frame_envelope(msg) {
            Ok(f) => f,
            Err(e) => {
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": e.code() }));
                return;
            }
        };
        let state = self.state.lock().unwrap();
        let Some(conn) = state.conns.get(&conn_id) else {
            return;
        };
        if conn.device.as_deref() != Some(env.author.as_str()) {
            conn.send_json(&json!({
                "v": 0, "t": "error", "code": "author_mismatch", "thread": env.thread
            }));
            return;
        }
        let account = conn.account.as_deref();
        for (&id, peer) in &state.conns {
            if id != conn_id
                && !peer.closed
                && peer.account.as_deref() == account
                && peer.subs.get(&env.thread).is_some_and(|s| s.live)
            {
                peer.send_raw(raw);
            }
        }
    }

    fn on_cmd(&self, conn_id: u64, msg: &Value, raw: &str) {
        let cmd = match parse_command_envelope(msg) {
            Ok(c) => c,
            Err(e) => {
                self.send_to(
                    conn_id,
                    &json!({ "v": 0, "t": "error", "code": e.code(), "id": msg.get("id") }),
                );
                return;
            }
        };
        let state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let (account, device) = match state.conns.get(&conn_id) {
            Some(c) if c.account.is_some() && c.device.is_some() => {
                (c.account.clone().unwrap(), c.device.clone().unwrap())
            }
            _ => return,
        };
        if cmd.from != device {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "error", "code": "from_mismatch", "id": cmd.id
            }));
            return;
        }

        let existing: Option<i64> = db
            .query_row(
                "SELECT n FROM local_relay_mailbox WHERE account = ?1 AND recipient = ?2 AND sender = ?3 AND id = ?4",
                params![&account, &cmd.to, &cmd.from, &cmd.id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        if existing.is_some() {
            state.conns[&conn_id].send_json(&json!({
                "v": PROTOCOL_VERSION,
                "t": "queued",
                "id": cmd.id,
                "to": cmd.to,
                "duplicate": true,
            }));
            return;
        }

        let _ = db.execute(
            "INSERT INTO local_relay_mailbox (account, id, recipient, sender, envelope) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![&account, &cmd.id, &cmd.to, &cmd.from, raw],
        );
        state.conns[&conn_id].send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "queued",
            "id": cmd.id,
            "to": cmd.to,
            "duplicate": false,
        }));
        for peer in state.conns.values() {
            if !peer.closed
                && peer.account.as_deref() == Some(account.as_str())
                && peer.device.as_deref() == Some(cmd.to.as_str())
                && peer.mailbox_ready
            {
                peer.send_raw(raw);
            }
        }
    }

    fn on_ack(&self, conn_id: u64, msg: &Value) {
        let state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let Some(conn) = state.conns.get(&conn_id) else {
            return;
        };
        let (Some(account), Some(device)) = (conn.account.as_deref(), conn.device.as_deref()) else {
            return;
        };
        let id = msg.get("id").and_then(Value::as_str).unwrap_or("");
        let from = msg.get("from").and_then(Value::as_str).unwrap_or("");
        // The machine recognizes a repeat itself, and the results are kept at the account relay.
        let settle = if conn.at_door {
            "DELETE FROM local_relay_mailbox WHERE account = ?1 AND recipient = ?2 AND sender = ?3 AND id = ?4"
        } else {
            "UPDATE local_relay_mailbox SET acked = 1 WHERE account = ?1 AND recipient = ?2 AND sender = ?3 AND id = ?4 AND acked = 0"
        };
        let changes = db
            .execute(settle, params![account, device, from, id])
            .unwrap_or(0);
        conn.send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "acked",
            "id": id,
            "from": from,
            "ok": changes > 0,
        }));
    }

    fn on_device_direct(&self, conn_id: u64, msg: &Value, raw: &str) {
        if raw.len() > MAX_DIRECT_BYTES {
            self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "too_large" }));
            return;
        }
        let cmd = match parse_command_envelope(msg.get("cmd").unwrap_or(&Value::Null)) {
            Ok(c) => c,
            Err(e) => {
                self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": e.code() }));
                return;
            }
        };
        if !is_direct_id(&cmd.id) && !is_terminal_envelope_id(&cmd.id) {
            self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        }

        let state = self.state.lock().unwrap();
        let Some(conn) = state.conns.get(&conn_id) else {
            return;
        };
        if conn.device.as_deref() != Some(cmd.from.as_str()) {
            conn.send_json(&json!({
                "v": 0, "t": "error", "code": "from_mismatch", "id": cmd.id
            }));
            return;
        }
        let account = conn.account.as_deref();
        if let Some(target) = state.conns.values().find(|c| {
            !c.closed
                && c.account.as_deref() == account
                && c.device.as_deref() == Some(cmd.to.as_str())
                && c.mailbox_ready
        }) {
            target.send_raw(raw);
        } else {
            conn.send_json(&json!({
                "v": 0, "t": "error", "code": "direct_unavailable", "id": cmd.id
            }));
        }
    }

    fn on_acct(&self, conn_id: u64, msg: &Value, raw: &str) {
        let mut state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let (account, device) = match state.conns.get(&conn_id) {
            Some(c) if c.account.is_some() && c.device.is_some() => {
                (c.account.clone().unwrap(), c.device.clone().unwrap())
            }
            _ => return,
        };
        let Some(list) = Self::load_list_locked(&mut state, &db, &account) else {
            state.conns[&conn_id].send_json(&json!({
                "v": 0, "t": "rejected", "account": account, "code": "wrong_account"
            }));
            return;
        };

        let verified = (|| {
            list.require_active(&device, None)?;
            let env = verify_account_setting_envelope(list, msg)?;
            if env.author != device {
                return Err(IdentityError::new(
                    "wrong_author",
                    "settings author is outside the socket identity",
                ));
            }
            if env.key != require_account_settings_write_key(list)? {
                return Err(IdentityError::new(
                    "stale_key",
                    "account settings writes need the current key",
                ));
            }
            Ok(env)
        })();
        let env = match verified {
            Ok(e) => e,
            Err(e) => {
                state.conns[&conn_id].send_json(&json!({
                    "v": 0, "t": "rejected", "account": account, "code": e.code()
                }));
                return;
            }
        };

        let existing: Option<(i64, u64, String, String)> = db
            .query_row(
                "SELECT cursor, rev, key, envelope FROM local_relay_accts WHERE account = ?1 AND slot = ?2 AND author = ?3",
                params![&account, &env.slot, &env.author],
                |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .ok()
            .flatten();

        if let Some((cursor, rev, key, existing_env)) = existing {
            if env.rev < rev {
                state.conns[&conn_id].send_json(&json!({
                    "v": 0, "t": "rejected", "account": account, "author": env.author,
                    "key": env.key, "slot": env.slot, "rev": env.rev, "code": "stale"
                }));
                return;
            }
            if key != env.key {
                state.conns[&conn_id].send_json(&json!({
                    "v": 0, "t": "rejected", "account": account, "author": env.author,
                    "key": env.key, "slot": env.slot, "rev": env.rev, "code": "conflict"
                }));
                return;
            }
            if env.rev == rev {
                if existing_env != raw {
                    state.conns[&conn_id].send_json(&json!({
                        "v": 0, "t": "rejected", "account": account, "author": env.author,
                        "key": env.key, "slot": env.slot, "rev": env.rev, "code": "conflict"
                    }));
                    return;
                }
                state.conns[&conn_id].send_json(&json!({
                    "v": PROTOCOL_VERSION,
                    "t": "acct_stored",
                    "account": account,
                    "author": env.author,
                    "key": env.key,
                    "slot": env.slot,
                    "rev": env.rev,
                    "cursor": encode_acct_cursor(cursor),
                    "duplicate": true,
                }));
                return;
            }
        }

        let _ = db.execute(
            "INSERT OR REPLACE INTO local_relay_accts (account, key, author, slot, rev, envelope) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![&account, &env.key, &env.author, &env.slot, env.rev as i64, raw],
        );
        let cursor = db.last_insert_rowid();
        state.conns[&conn_id].send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "acct_stored",
            "account": account,
            "author": env.author,
            "key": env.key,
            "slot": env.slot,
            "rev": env.rev,
            "cursor": encode_acct_cursor(cursor),
            "duplicate": false,
        }));
        for (&id, peer) in &state.conns {
            if id != conn_id
                && !peer.closed
                && peer.account.as_deref() == Some(account.as_str())
                && peer.watches.contains(&WatchKind::Accts)
            {
                peer.send_raw(raw);
            }
        }
    }

    fn on_accts(&self, conn_id: u64, msg: &Value) {
        let mut state = self.state.lock().unwrap();
        let db = self.db.lock().unwrap();
        let Some(conn) = state.conns.get_mut(&conn_id) else {
            return;
        };
        let Some(account) = conn.account.clone() else {
            return;
        };
        if let Some(req_acc) = msg.get("account") {
            if req_acc.as_str() != Some(account.as_str()) {
                conn.send_json(&json!({ "v": 0, "t": "error", "code": "wrong_account" }));
                return;
            }
        }
        let Ok(after) = decode_acct_cursor(msg.get("after")) else {
            conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
            return;
        };
        conn.watches.insert(WatchKind::Accts);

        let rows: Vec<(i64, String)> = db
            .prepare(
                "SELECT cursor, envelope FROM local_relay_accts WHERE account = ?1 AND cursor > ?2 ORDER BY cursor ASC LIMIT ?3",
            )
            .and_then(|mut stmt| {
                let iter = stmt.query_map(
                    params![&account, after, (ACCTS_PAGE_SIZE + 1) as i64],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                Ok(iter.filter_map(Result::ok).collect())
            })
            .unwrap_or_default();

        let more = rows.len() > ACCTS_PAGE_SIZE;
        let page = if more {
            &rows[..ACCTS_PAGE_SIZE]
        } else {
            &rows[..]
        };
        for (_, env) in page {
            conn.send_raw(env);
        }
        let next = if let Some((c, _)) = page.last() {
            Value::String(encode_acct_cursor(*c))
        } else if after > 0 {
            Value::String(encode_acct_cursor(after))
        } else {
            Value::Null
        };
        conn.send_json(&json!({
            "v": PROTOCOL_VERSION,
            "t": "accts_end",
            "account": account,
            "count": page.len(),
            "next": next,
            "more": more,
        }));
    }

    fn on_blob_put(&self, conn_id: u64, msg: &Value) {
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        let res = (|| -> Result<Value, IdentityError> {
            let blob = msg
                .get("blob")
                .and_then(Value::as_str)
                .ok_or_else(|| IdentityError::invalid("invalid blob_put"))?;
            let bytes = msg
                .get("bytes")
                .and_then(Value::as_u64)
                .ok_or_else(|| IdentityError::invalid("invalid blob_put"))?
                as usize;
            match self.blobs.reserve(blob, bytes)? {
                BlobReservation::Exists => Ok(json!({
                    "v": PROTOCOL_VERSION,
                    "t": "blob_exists",
                    "id": id,
                    "blob": blob,
                })),
                BlobReservation::Ticket { ticket, expires_at } => Ok(json!({
                    "v": PROTOCOL_VERSION,
                    "t": "blob_put_ticket",
                    "id": id,
                    "blob": blob,
                    "ticket": ticket,
                    "url": format!("https://127.0.0.1/v0/blobs/{blob}"),
                    "expiresAt": expires_at,
                })),
            }
        })();
        match res {
            Ok(reply) => self.send_to(conn_id, &reply),
            Err(_) => self.send_to(
                conn_id,
                &json!({ "v": 0, "t": "rejected", "id": id, "code": "invalid" }),
            ),
        }
    }

    fn on_blob_commit(&self, conn_id: u64, msg: &Value) {
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        if let Some(blob) = msg.get("blob").and_then(Value::as_str) {
            if self.blobs.has(blob) {
                self.send_to(
                    conn_id,
                    &json!({ "v": PROTOCOL_VERSION, "t": "blob_committed", "id": id, "blob": blob }),
                );
                return;
            }
        }
        self.send_to(
            conn_id,
            &json!({ "v": 0, "t": "rejected", "id": id, "code": "not_found" }),
        );
    }

    fn on_blob_get(&self, conn_id: u64, msg: &Value) {
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        if let Some(blob) = msg.get("blob").and_then(Value::as_str) {
            if let Some((ticket, expires_at)) = self.blobs.issue_read_ticket(blob) {
                self.send_to(
                    conn_id,
                    &json!({
                        "v": PROTOCOL_VERSION,
                        "t": "blob_get_url",
                        "id": id,
                        "blob": blob,
                        "url": format!("https://127.0.0.1/v0/blobs/{blob}?ticket={ticket}"),
                        "expiresAt": expires_at,
                    }),
                );
                return;
            }
        }
        self.send_to(
            conn_id,
            &json!({ "v": 0, "t": "rejected", "id": id, "code": "not_found" }),
        );
    }

    fn on_blob_touch(&self, conn_id: u64, msg: &Value) {
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        self.send_to(
            conn_id,
            &json!({ "v": PROTOCOL_VERSION, "t": "blob_touched", "id": id }),
        );
    }

    fn on_thread_deletion(&self, conn_id: u64, msg: &Value, raw: &str) {
        let mut state = self.state.lock().unwrap();
        let mut db = self.db.lock().unwrap();
        let (account, device) = match state.conns.get(&conn_id) {
            Some(c) if c.account.is_some() && c.device.is_some() => {
                (c.account.clone().unwrap(), c.device.clone().unwrap())
            }
            _ => return,
        };
        let Some(list) = Self::load_list_locked(&mut state, &db, &account).cloned() else {
            state.conns[&conn_id].send_json(&json!({ "v": 0, "t": "error", "code": "wrong_account" }));
            return;
        };

        let t = msg.get("t").and_then(Value::as_str).unwrap_or_default();
        match t {
            "thread_deleted" => {
                let verified = (|| {
                    let parsed = parse_thread_deleted(msg)?;
                    if parsed.account != account {
                        return Err(IdentityError::new(
                            "wrong_account",
                            "thread deletion is for another account",
                        ));
                    }
                    if parsed.writer != device {
                        return Err(IdentityError::new(
                            "not_writer",
                            "thread deletion sender is not its writer",
                        ));
                    }
                    verify_thread_deleted_envelope(&list, msg)
                })();
                let (marker, digest) = match verified {
                    Ok(v) => v,
                    Err(e) => {
                        let mut err = json!({ "v": 0, "t": "error", "code": e.code() });
                        if let Some(thr) = msg.get("thread").and_then(Value::as_str) {
                            err.as_object_mut()
                                .unwrap()
                                .insert("thread".to_owned(), Value::String(thr.to_owned()));
                        }
                        state.conns[&conn_id].send_json(&err);
                        return;
                    }
                };

                let existing: Option<(String, String)> = db
                    .query_row(
                        "SELECT digest, marker FROM local_relay_deleted WHERE account = ?1 AND thread = ?2",
                        params![&account, &marker.thread],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .ok()
                    .flatten();
                if let Some((stored_digest, stored_marker)) = existing {
                    let effective_digest = if !stored_digest.is_empty() {
                        stored_digest
                    } else if let Ok(v) = serde_json::from_str::<Value>(&stored_marker) {
                        verify_thread_deleted_envelope(&list, &v)
                            .map(|(_, d)| d)
                            .unwrap_or_default()
                    } else {
                        String::new()
                    };
                    if effective_digest != digest {
                        state.conns[&conn_id].send_json(&json!({
                            "v": 0, "t": "error", "code": "thread_deleted", "thread": marker.thread
                        }));
                        return;
                    }
                    state.conns[&conn_id].send_json(&json!({
                        "v": PROTOCOL_VERSION,
                        "t": "thread_delete_state",
                        "thread": marker.thread,
                        "digest": effective_digest,
                        "state": "purged",
                    }));
                    return;
                }

                if let Ok(tx) = db.transaction() {
                    let _ = tx.execute(
                        "INSERT INTO local_relay_deleted (account, thread, digest, marker) VALUES (?1, ?2, ?3, ?4)",
                        params![&account, &marker.thread, &digest, raw],
                    );
                    let _ = tx.execute(
                        "DELETE FROM local_relay_records WHERE account = ?1 AND thread = ?2",
                        params![&account, &marker.thread],
                    );
                    let _ = tx.execute(
                        "DELETE FROM local_relay_meta WHERE account = ?1 AND thread = ?2",
                        params![&account, &marker.thread],
                    );
                    let _ = tx.commit();
                }

                state.conns[&conn_id].send_json(&json!({
                    "v": PROTOCOL_VERSION,
                    "t": "thread_delete_state",
                    "thread": marker.thread,
                    "digest": digest,
                    "state": "purged",
                }));
                for (&id, peer) in &state.conns {
                    if id != conn_id
                        && !peer.closed
                        && peer.account.as_deref() == Some(account.as_str())
                        && peer.authenticated
                    {
                        peer.send_raw(raw);
                    }
                }
            }
            "thread_delete_status" => {
                let query = match parse_thread_delete_status(msg) {
                    Ok(q) => q,
                    Err(e) => {
                        let mut err = json!({ "v": 0, "t": "error", "code": e.code() });
                        if let Some(thr) = msg.get("thread").and_then(Value::as_str) {
                            err.as_object_mut()
                                .unwrap()
                                .insert("thread".to_owned(), Value::String(thr.to_owned()));
                        }
                        state.conns[&conn_id].send_json(&err);
                        return;
                    }
                };
                let row: Option<(String, String)> = db
                    .query_row(
                        "SELECT digest, marker FROM local_relay_deleted WHERE account = ?1 AND thread = ?2",
                        params![&account, &query.thread],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .ok()
                    .flatten();
                let Some((stored_digest, stored_marker)) = row else {
                    state.conns[&conn_id].send_json(&json!({
                        "v": 0, "t": "error", "code": "unknown_thread", "thread": query.thread
                    }));
                    return;
                };
                let row_digest = if !stored_digest.is_empty() {
                    stored_digest
                } else if let Ok(v) = serde_json::from_str::<Value>(&stored_marker) {
                    verify_thread_deleted_envelope(&list, &v)
                        .map(|(_, d)| d)
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                if row_digest != query.digest {
                    state.conns[&conn_id].send_json(&json!({
                        "v": 0, "t": "error", "code": "thread_deleted", "thread": query.thread
                    }));
                    return;
                }
                state.conns[&conn_id].send_json(&json!({
                    "v": PROTOCOL_VERSION,
                    "t": "thread_delete_state",
                    "thread": query.thread,
                    "digest": row_digest,
                    "state": "purged",
                }));
            }
            "thread_deletions" => {
                let query = match parse_thread_deletions(msg) {
                    Ok(q) => q,
                    Err(e) => {
                        state.conns[&conn_id]
                            .send_json(&json!({ "v": 0, "t": "error", "code": e.code() }));
                        return;
                    }
                };
                let rows: Vec<(u64, String)> = db
                    .prepare(
                        "SELECT position, marker FROM local_relay_deleted WHERE account = ?1 AND position > ?2 ORDER BY position ASC LIMIT ?3",
                    )
                    .and_then(|mut stmt| {
                        let iter = stmt.query_map(
                            params![
                                &account,
                                query.after as i64,
                                THREAD_DELETION_PAGE_ROWS as i64
                            ],
                            |r| Ok((r.get::<_, i64>(0)? as u64, r.get(1)?)),
                        )?;
                        Ok(iter.filter_map(Result::ok).collect())
                    })
                    .unwrap_or_default();
                let head: u64 = db
                    .query_row(
                        "SELECT COALESCE(MAX(position), 0) FROM local_relay_deleted WHERE account = ?1",
                        params![&account],
                        |r| Ok(r.get::<_, i64>(0)? as u64),
                    )
                    .unwrap_or(0);

                let mut entries: Vec<Value> = Vec::new();
                let mut next = query.after;
                let base_page = json!({
                    "v": PROTOCOL_VERSION,
                    "t": "thread_deletions_page",
                    "id": query.id,
                    "after": query.after,
                    "next": next,
                    "head": head,
                    "entries": [],
                });
                let mut bytes = base_page.to_string().len();
                for (pos, raw_marker) in rows {
                    let Ok(parsed) = serde_json::from_str::<Value>(&raw_marker) else {
                        continue;
                    };
                    let comma = usize::from(!entries.is_empty());
                    let pos_len = pos.to_string().len();
                    let prev_len = next.to_string().len();
                    let next_bytes = bytes + raw_marker.len() + comma + pos_len - prev_len;
                    if next_bytes > THREAD_DELETION_PAGE_BYTES
                        || entries.len() >= THREAD_DELETION_PAGE_ROWS
                    {
                        break;
                    }
                    entries.push(parsed);
                    next = pos;
                    bytes = next_bytes;
                }
                state.conns[&conn_id].send_json(&json!({
                    "v": PROTOCOL_VERSION,
                    "t": "thread_deletions_page",
                    "id": query.id,
                    "after": query.after,
                    "next": next,
                    "head": head,
                    "entries": entries,
                }));
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{
        build_command, build_discovery, build_frame, build_record, create_device,
        ed25519_sign, open_command, open_discovery, open_frame, open_record, relay_auth_response,
        signing_digest, xchacha20poly1305_seal,
    };
    use crate::identity_ext::{
        build_thread_grant, commit_thread_key, create_local_identity_bundle, sign_thread_deleted,
        ThreadDescriptor, ThreadDeletionHead, EMPTY_META_CURSOR,
    };
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncBufReadExt, BufReader};

    async fn recv_msg(client: &mut InProcessRelayClient) -> Value {
        tokio::time::timeout(Duration::from_secs(3), client.recv_json())
            .await
            .expect("timed out waiting for broker message")
            .expect("broker stream closed")
            .expect("invalid JSON from broker")
    }

    async fn auth_in_process(
        client: &mut InProcessRelayClient,
        account: &str,
        identity: &DeviceIdentity,
    ) -> Value {
        client
            .send_json(&json!({
                "v": 0, "t": "hello", "mode": "device", "account": account, "device": identity.device
            }))
            .unwrap();
        let ch_val = recv_msg(client).await;
        assert_eq!(ch_val["t"], "challenge");
        let ch: RelayAuthChallenge = serde_json::from_value(ch_val).unwrap();
        assert_eq!(ch.relay, LOCAL_RELAY_ORIGIN);
        let auth = relay_auth_response(account, identity, &ch).unwrap();
        client
            .send_json(&serde_json::to_value(&auth).unwrap())
            .unwrap();
        let welcome = recv_msg(client).await;
        assert_eq!(welcome["t"], "welcome");
        welcome
    }

    #[tokio::test]
    async fn end_to_end_local_bootstrap_auth_sync_records_frames_commands_meta_resume_and_deletions()
    {
        let tmp = tempfile::tempdir().unwrap();
        let daemon = create_device(DeviceRole::Machine);
        let committed_flag = Arc::new(AtomicBool::new(false));
        let committed_clone = Arc::clone(&committed_flag);
        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let shutdown_clone = Arc::clone(&shutdown_flag);

        let mut opts = LocalRelayOptions::new(tmp.path().join("home"), daemon.clone());
        opts.on_identity_committed = Some(Arc::new(move |_acc, local_mode| {
            assert!(local_mode);
            committed_clone.store(true, Ordering::SeqCst);
        }));
        opts.on_shutdown_request = Some(Arc::new(move || {
            shutdown_clone.store(true, Ordering::SeqCst);
        }));

        let broker = LocalRelayBroker::new(opts).unwrap();
        assert!(broker.active_account().is_none());

        // 1. local_status before bootstrap -> returns joinRequest for requested account
        let mut client_conn = broker.open_in_process_client();
        let bundle = create_local_identity_bundle(&daemon, None, 1_700_000_000_000).unwrap();
        client_conn
            .send_json(&json!({ "v": 0, "t": "local_status", "account": bundle.account }))
            .unwrap();
        let st = recv_msg(&mut client_conn).await;
        assert_eq!(st["t"], "local_status_result");
        assert_eq!(st["device"], daemon.device);
        assert!(st["account"].is_null());
        assert_eq!(st["joinRequest"]["device"], daemon.device);

        // 2. local_bootstrap
        client_conn
            .send_json(&json!({
                "v": 0,
                "t": "local_bootstrap",
                "account": bundle.account,
                "entries": bundle.entries,
                "grants": bundle.grants,
            }))
            .unwrap();
        let boot_ok = recv_msg(&mut client_conn).await;
        assert_eq!(boot_ok["t"], "local_bootstrap_ok");
        assert_eq!(boot_ok["account"], bundle.account);
        assert!(committed_flag.load(Ordering::SeqCst));
        assert_eq!(broker.active_account().as_deref(), Some(bundle.account.as_str()));
        assert!(broker.is_local_mode());

        // Second local_bootstrap rejected as already_paired
        client_conn
            .send_json(&json!({
                "v": 0,
                "t": "local_bootstrap",
                "account": bundle.account,
                "entries": bundle.entries,
                "grants": bundle.grants,
            }))
            .unwrap();
        assert_eq!(recv_msg(&mut client_conn).await["code"], "already_paired");

        // 3. Authenticate both daemon (in-process) and client
        let mut daemon_conn = broker.open_in_process_client();
        let w_daemon = auth_in_process(&mut daemon_conn, &bundle.account, &daemon).await;
        assert_eq!(w_daemon["metaResume"], true);
        assert_eq!(w_daemon["threadDelete"], true);
        assert_eq!(recv_msg(&mut daemon_conn).await["t"], "mailbox_end");

        let w_client = auth_in_process(&mut client_conn, &bundle.account, &bundle.client).await;
        assert_eq!(w_client["device"], bundle.client.device);
        assert_eq!(recv_msg(&mut client_conn).await["t"], "mailbox_end");

        // Daemon receives client's online presence
        let pres = recv_msg(&mut daemon_conn).await;
        assert_eq!(pres["t"], "presence");
        assert_eq!(pres["device"], bundle.client.device);
        assert_eq!(pres["online"], true);

        // 4. devs & grants catch-up
        daemon_conn
            .send_json(&json!({ "v": 0, "t": "devs", "account": bundle.account, "after": 0 }))
            .unwrap();
        for seq in 1..=4u64 {
            let e = recv_msg(&mut daemon_conn).await;
            assert_eq!(e["t"], "dev");
            assert_eq!(e["seq"], seq);
        }
        let devs_end = recv_msg(&mut daemon_conn).await;
        assert_eq!(devs_end["t"], "devs_end");
        assert_eq!(devs_end["count"], 4);
        assert_eq!(devs_end["more"], false);

        daemon_conn
            .send_json(&json!({ "v": 0, "t": "grants", "after": 0 }))
            .unwrap();
        let g = recv_msg(&mut daemon_conn).await;
        assert_eq!(g["t"], "grant");
        assert_eq!(g["to"], daemon.device);
        let list = broker.device_list(&bundle.account).unwrap();
        let opened = open_grant(&g, &list, &daemon).unwrap();
        assert_eq!(opened.secret, bundle.account_key_secret);
        assert_eq!(recv_msg(&mut daemon_conn).await["t"], "grants_end");

        // 5. discs watch + disc publish
        client_conn
            .send_json(&json!({ "v": 0, "t": "discs", "account": bundle.account }))
            .unwrap();
        assert_eq!(recv_msg(&mut client_conn).await["t"], "discs_end");

        let disc_env = build_discovery(
            &bundle.account,
            &daemon,
            1,
            "k1",
            &bundle.account_key_secret,
            &json!({ "name": "studio", "at": 1_700_000_001_000i64 }),
            None,
        )
        .unwrap();
        daemon_conn
            .send_json(&serde_json::to_value(&disc_env).unwrap())
            .unwrap();
        assert_eq!(recv_msg(&mut daemon_conn).await["t"], "disc_stored");
        let pushed_disc = recv_msg(&mut client_conn).await;
        assert_eq!(pushed_disc["t"], "disc");
        let parsed_disc: crate::protocol::DiscoveryEnvelope =
            serde_json::from_value(pushed_disc).unwrap();
        let inv: Value =
            open_discovery(&parsed_disc, &daemon.sign_public, &bundle.account_key_secret).unwrap();
        assert_eq!(inv["name"], "studio");

        // 6. cmd + mailbox delivery + ack
        let cmd_body = json!({ "op": "send", "text": "hello daemon" });
        let cmd = build_command(
            &bundle.client,
            &daemon.device,
            &daemon.box_public,
            "cmd_001",
            &cmd_body,
            None,
            None,
        )
        .unwrap();
        client_conn
            .send_json(&serde_json::to_value(&cmd).unwrap())
            .unwrap();
        let queued = recv_msg(&mut client_conn).await;
        assert_eq!(queued["t"], "queued");
        assert_eq!(queued["duplicate"], false);

        let delivered_cmd = recv_msg(&mut daemon_conn).await;
        assert_eq!(delivered_cmd["t"], "cmd");
        let parsed_cmd: crate::protocol::CommandEnvelope =
            serde_json::from_value(delivered_cmd).unwrap();
        let decoded_cmd: Value =
            open_command(&parsed_cmd, &bundle.client.sign_public, &daemon).unwrap();
        assert_eq!(decoded_cmd, cmd_body);

        daemon_conn
            .send_json(&json!({ "v": 0, "t": "ack", "id": "cmd_001", "from": bundle.client.device }))
            .unwrap();
        let acked = recv_msg(&mut daemon_conn).await;
        assert_eq!(acked["t"], "acked");
        assert_eq!(acked["ok"], true);

        // 7. Thread key grant + sub with metaResume + rec + frm + meta_publish
        let desc = ThreadDescriptor::new(&bundle.account, &daemon.device).unwrap();
        let tk1 = random_bytes::<32>();
        let committed_tk =
            commit_thread_key(&bundle.account, &desc.thread, &desc.nonce, "k1", tk1, 0, &daemon)
                .unwrap();
        let grants = build_thread_grant(&committed_tk, &list, &daemon).unwrap();
        for gr in &grants {
            daemon_conn.send_json(gr).unwrap();
            let ack = recv_msg(&mut daemon_conn).await;
            assert_eq!(ack["t"], "granted");
        }
        // Client receives its live thread key grant
        let live_grant = recv_msg(&mut client_conn).await;
        assert_eq!(live_grant["t"], "grant");
        assert_eq!(live_grant["scope"], desc.thread);

        let sub_id = b64u(&random_bytes::<16>());
        client_conn
            .send_json(&json!({
                "v": 0,
                "t": "sub",
                "thread": desc.thread,
                "metaResume": { "id": sub_id, "after": *EMPTY_META_CURSOR }
            }))
            .unwrap();
        assert_eq!(recv_msg(&mut client_conn).await["t"], "page_end");
        let mpe = recv_msg(&mut client_conn).await;
        assert_eq!(mpe["t"], "meta_page_end");
        assert_eq!(mpe["count"], 0);
        client_conn
            .send_json(&json!({
                "v": 0,
                "t": "meta_page_ack",
                "thread": desc.thread,
                "id": sub_id,
                "next": *EMPTY_META_CURSOR
            }))
            .unwrap();
        assert_eq!(recv_msg(&mut client_conn).await["t"], "meta_live");

        // Publish record + frame from daemon -> delivered live to client!
        let (rec1, hash1) = build_record(
            &desc.thread,
            0,
            1,
            &genesis_hash(),
            &json!({ "item": "i1", "kind": "user_message", "ts": 1, "status": "completed", "data": { "text": "yo" } }),
            "k1",
            &tk1,
            &daemon,
            None,
        )
        .unwrap();
        daemon_conn
            .send_json(&serde_json::to_value(&rec1).unwrap())
            .unwrap();
        assert_eq!(recv_msg(&mut daemon_conn).await["t"], "appended");
        let live_rec = recv_msg(&mut client_conn).await;
        assert_eq!(live_rec["t"], "rec");
        let parsed_rec: crate::protocol::RecordEnvelope = serde_json::from_value(live_rec).unwrap();
        let (_, opened_h1): (Value, [u8; 32]) =
            open_record(&parsed_rec, &daemon.sign_public, &tk1).unwrap();
        assert_eq!(opened_h1, hash1);

        let frm = build_frame(
            &desc.thread,
            "k1",
            &tk1,
            &daemon,
            &json!({ "kind": "text_delta", "delta": "hi", "at": 10, "fctr": { "boot": b64u(&[1u8; 16]), "n": 0 } }),
            None,
        )
        .unwrap();
        daemon_conn
            .send_json(&serde_json::to_value(&frm).unwrap())
            .unwrap();
        let live_frm = recv_msg(&mut client_conn).await;
        assert_eq!(live_frm["t"], "frm");
        let parsed_frm: crate::protocol::FrameEnvelope = serde_json::from_value(live_frm).unwrap();
        let opened_frm: Value = open_frame(&parsed_frm, &daemon.sign_public, &tk1).unwrap();
        assert_eq!(opened_frm["delta"], "hi");

        // Publish meta from client -> meta_stored + live meta_page_end
        let m_nonce = random_bytes::<24>();
        let m_header = json!({
            "v": 0, "t": "meta", "thread": desc.thread, "author": bundle.client.device,
            "key": "k1", "nonce": b64u(&m_nonce)
        });
        let m_ct = xchacha20poly1305_seal(
            &tk1,
            &m_nonce,
            b"{\"field\":\"pinned\",\"hlc\":{\"dev\":\"d\",\"n\":0,\"wall\":1},\"value\":true}",
            &crate::crypto::canonical_bytes(&m_header).unwrap(),
        )
        .unwrap();
        let m_sig = b64u(&ed25519_sign(
            &bundle.client.sign_seed,
            &signing_digest(&m_header, Some(&m_ct)).unwrap(),
        ));
        let mut m_env = m_header.as_object().unwrap().clone();
        m_env.insert("ct".to_owned(), Value::String(b64u(&m_ct)));
        m_env.insert("sig".to_owned(), Value::String(m_sig));
        client_conn.send_json(&Value::Object(m_env)).unwrap();
        assert_eq!(recv_msg(&mut client_conn).await["t"], "meta_stored");
        assert_eq!(recv_msg(&mut client_conn).await["t"], "meta");
        let live_mpe = recv_msg(&mut client_conn).await;
        assert_eq!(live_mpe["t"], "meta_page_end");
        assert_eq!(live_mpe["next"]["seq"], 1);

        // 8. Thread deletion + replay
        let marker = sign_thread_deleted(
            &list,
            &daemon,
            &desc.thread,
            &desc.nonce,
            ThreadDeletionHead {
                epoch: 0,
                seq: 1,
                hash: b64u(&hash1),
            },
        )
        .unwrap();
        daemon_conn.send_json(&marker).unwrap();
        let del_state = recv_msg(&mut daemon_conn).await;
        assert_eq!(del_state["t"], "thread_delete_state");
        assert_eq!(del_state["state"], "purged");
        let broadcast_del = recv_msg(&mut client_conn).await;
        assert_eq!(broadcast_del["t"], "thread_deleted");

        // 9. local_shutdown triggers callback after flushing local_shutdown_ack
        client_conn
            .send_json(&json!({ "v": 0, "t": "local_shutdown" }))
            .unwrap();
        assert_eq!(recv_msg(&mut client_conn).await["t"], "local_shutdown_ack");
        let deadline = tokio::time::Instant::now() + Duration::from_millis(500);
        while !shutdown_flag.load(Ordering::SeqCst)
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(shutdown_flag.load(Ordering::SeqCst));

        // 10. Disconnect broadcasts presence offline
        drop(client_conn);
        let offline = recv_msg(&mut daemon_conn).await;
        assert_eq!(offline["t"], "presence");
        assert_eq!(offline["device"], bundle.client.device);
        assert_eq!(offline["online"], false);

        broker.checkpoint_truncate().unwrap();
        broker.stop();
    }

    #[tokio::test]
    async fn chunked_local_blob_put_and_get_roundtrip_and_unix_socket_listener() {
        let tmp = tempfile::tempdir().unwrap();
        let daemon = create_device(DeviceRole::Machine);
        let bundle = create_local_identity_bundle(&daemon, None, 1_700_000_000_000).unwrap();

        let opts = LocalRelayOptions::new(tmp.path().join("home"), daemon.clone());
        let broker = LocalRelayBroker::new(opts).unwrap();
        broker
            .seed_local_identity(&bundle.account, &bundle.entries, &bundle.grants)
            .unwrap();

        let sock_dir = tmp.path().join("run");
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (sock_path, handle) = broker
            .listen_unix_socket(&sock_dir, LOCAL_RELAY_SOCKET, shutdown_rx)
            .unwrap();

        // Verify socket mode 0600 and dir mode 0700
        assert_eq!(fs::symlink_metadata(&sock_dir).unwrap().mode() & 0o7777, 0o700);
        assert_eq!(fs::symlink_metadata(&sock_path).unwrap().mode() & 0o7777, 0o600);

        // Connect over Unix domain socket when host sandbox permits filesystem connect;
        // otherwise exercise the exact same UnixStream framing loop via UnixStream::pair().
        let mut _attached_task = None;
        let stream = match UnixStream::connect(&sock_path).await {
            Ok(s) => s,
            Err(_) => {
                let (server_end, client_end) = UnixStream::pair().unwrap();
                _attached_task = Some(broker.attach_unix_stream(server_end, true));
                client_end
            }
        };
        let (read_half, mut write_half) = stream.into_split();
        let mut lines = BufReader::new(read_half).lines();

        async fn send_unix(w: &mut tokio::net::unix::OwnedWriteHalf, v: Value) {
            let line = format!("{}\n", serde_json::to_string(&v).unwrap());
            w.write_all(line.as_bytes()).await.unwrap();
            w.flush().await.unwrap();
        }

        // Authenticate over Unix socket
        let line = format!(
            "{}\n",
            json!({ "v": 0, "t": "hello", "mode": "device", "account": bundle.account, "device": bundle.client.device })
        );
        write_half.write_all(line.as_bytes()).await.unwrap();
        let ch_line = lines.next_line().await.unwrap().unwrap();
        let ch: RelayAuthChallenge = serde_json::from_str(&ch_line).unwrap();
        let auth = relay_auth_response(&bundle.account, &bundle.client, &ch).unwrap();
        send_unix(&mut write_half, serde_json::to_value(&auth).unwrap()).await;
        let welcome: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(welcome["t"], "welcome");
        let mbox: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(mbox["t"], "mailbox_end");

        // Chunked blob put & get over Unix socket
        let payload: Vec<u8> = (0..10_000usize).map(|i| (i % 251) as u8).collect();
        let blob_id = b64u(&crate::crypto::sha256_parts(&[&payload]));

        send_unix(
            &mut write_half,
            json!({ "v": 0, "t": "blob_put", "id": "bp1", "blob": blob_id, "bytes": payload.len() }),
        )
        .await;
        let ticket_msg: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(ticket_msg["t"], "blob_put_ticket");
        let upload_ticket = ticket_msg["ticket"].as_str().unwrap().to_owned();

        // Upload in 2 chunks
        send_unix(
            &mut write_half,
            json!({ "v": 0, "t": "local_blob_put", "blob": blob_id, "ticket": upload_ticket, "offset": 0, "data": b64u(&payload[..4096]), "final": false }),
        )
        .await;
        assert_eq!(
            serde_json::from_str::<Value>(&lines.next_line().await.unwrap().unwrap()).unwrap()["t"],
            "local_blob_put_ok"
        );
        send_unix(
            &mut write_half,
            json!({ "v": 0, "t": "local_blob_put", "blob": blob_id, "ticket": upload_ticket, "offset": 4096, "data": b64u(&payload[4096..]), "final": true }),
        )
        .await;
        assert_eq!(
            serde_json::from_str::<Value>(&lines.next_line().await.unwrap().unwrap()).unwrap()["final"],
            true
        );

        // Commit & request read ticket
        send_unix(
            &mut write_half,
            json!({ "v": 0, "t": "blob_commit", "id": "bc1", "blob": blob_id }),
        )
        .await;
        assert_eq!(
            serde_json::from_str::<Value>(&lines.next_line().await.unwrap().unwrap()).unwrap()["t"],
            "blob_committed"
        );

        send_unix(
            &mut write_half,
            json!({ "v": 0, "t": "blob_get", "id": "bg1", "blob": blob_id }),
        )
        .await;
        let get_url: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(get_url["t"], "blob_get_url");
        let url_str = get_url["url"].as_str().unwrap();
        let read_ticket = url_str.split("?ticket=").nth(1).unwrap().to_owned();

        // Read back in 2 slices (offset reads!)
        send_unix(
            &mut write_half,
            json!({ "v": 0, "t": "local_blob_get", "blob": blob_id, "ticket": read_ticket, "offset": 0, "limit": 6000 }),
        )
        .await;
        let p1: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(p1["t"], "local_blob_get_ok");
        assert_eq!(p1["totalBytes"], payload.len());
        assert_eq!(p1["done"], false);
        let mut received = from_b64u(p1["data"].as_str().unwrap()).unwrap();

        send_unix(
            &mut write_half,
            json!({ "v": 0, "t": "local_blob_get", "blob": blob_id, "ticket": read_ticket, "offset": 6000, "limit": 6000 }),
        )
        .await;
        let p2: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(p2["done"], true);
        received.extend_from_slice(&from_b64u(p2["data"].as_str().unwrap()).unwrap());
        assert_eq!(received, payload);

        // Clean shutdown removes socket file
        shutdown_tx.send(true).unwrap();
        handle.await.unwrap();
        assert!(!sock_path.exists());
        broker.stop();
    }

    #[test]
    fn blob_store_ticket_expiry_and_out_of_order_rejection() {
        use std::sync::atomic::AtomicI64;

        let tmp = tempfile::tempdir().unwrap();
        let clock = Arc::new(AtomicI64::new(1_000_000));
        let clock_fn = {
            let c = Arc::clone(&clock);
            Arc::new(move || c.load(Ordering::SeqCst))
        };
        let store = LocalEncryptedBlobStore::with_ttl(tmp.path(), clock_fn, 5_000).unwrap();

        let data = b"encrypted-blob-payload-0123456789";
        let blob = b64u(&crate::crypto::sha256_parts(&[data]));

        // Reserve & expire
        let BlobReservation::Ticket { ticket, .. } = store.reserve(&blob, data.len()).unwrap()
        else {
            panic!("expected upload ticket");
        };
        assert_eq!(store.pending_upload_tickets(), 1);
        clock.store(1_005_001, Ordering::SeqCst);
        assert_eq!(
            store.put_chunk(&blob, &ticket, 0, data, true).unwrap_err().code(),
            "unauthorized"
        );
        assert_eq!(store.pending_upload_tickets(), 0);

        // Out-of-order offset drops ticket
        let BlobReservation::Ticket { ticket: t2, .. } = store.reserve(&blob, data.len()).unwrap()
        else {
            panic!("expected upload ticket");
        };
        assert_eq!(
            store.put_chunk(&blob, &t2, 5, &data[5..], false).unwrap_err().code(),
            "invalid"
        );
        assert_eq!(store.pending_upload_tickets(), 0);
    }

    #[tokio::test]
    async fn record_chain_validation_acct_settings_device_direct_and_revoked_auth() {
        use crate::identity_ext::build_revoke_entry;

        let tmp = tempfile::tempdir().unwrap();
        let daemon = create_device(DeviceRole::Machine);
        let bundle = create_local_identity_bundle(&daemon, None, 1_700_000_000_000).unwrap();
        let broker = LocalRelayBroker::new(LocalRelayOptions::new(
            tmp.path().join("home"),
            daemon.clone(),
        ))
        .unwrap();
        broker
            .seed_local_identity(&bundle.account, &bundle.entries, &bundle.grants)
            .unwrap();

        let mut d_conn = broker.open_in_process_client();
        let mut c_conn = broker.open_in_process_client();
        let _ = auth_in_process(&mut d_conn, &bundle.account, &daemon).await;
        assert_eq!(recv_msg(&mut d_conn).await["t"], "mailbox_end");
        let _ = auth_in_process(&mut c_conn, &bundle.account, &bundle.client).await;
        assert_eq!(recv_msg(&mut c_conn).await["t"], "mailbox_end");
        assert_eq!(recv_msg(&mut d_conn).await["t"], "presence");

        // Record hash chain rejects wrong prev / seq_conflict
        let desc = ThreadDescriptor::new(&bundle.account, &daemon.device).unwrap();
        let tk = random_bytes::<32>();
        let (bad_rec, _) = build_record(
            &desc.thread,
            0,
            2, // expected seq 1
            &genesis_hash(),
            &json!({ "item": "i1", "kind": "user_message", "ts": 1, "status": "completed", "data": {} }),
            "k1",
            &tk,
            &daemon,
            None,
        )
        .unwrap();
        d_conn
            .send_json(&serde_json::to_value(&bad_rec).unwrap())
            .unwrap();
        let rej = recv_msg(&mut d_conn).await;
        assert_eq!(rej["t"], "rejected");
        assert_eq!(rej["code"], "seq_conflict");

        // device_direct forwarding with tun_ id
        let direct_id = format!("tun_{}", b64u(&random_bytes::<16>()));
        let direct_cmd = build_command(
            &bundle.client,
            &daemon.device,
            &daemon.box_public,
            &direct_id,
            &json!({ "op": "ports_list" }),
            None,
            None,
        )
        .unwrap();
        c_conn
            .send_json(&json!({ "v": 0, "t": "device_direct", "cmd": direct_cmd }))
            .unwrap();
        let forwarded = recv_msg(&mut d_conn).await;
        assert_eq!(forwarded["t"], "device_direct");
        assert_eq!(forwarded["cmd"]["id"], direct_id);

        // Account setting publish + accts query
        let nonce = random_bytes::<24>();
        let slot = "slt_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let acct_hdr = json!({
            "v": 0, "t": "acct", "account": bundle.account, "key": "k1",
            "slot": slot, "author": bundle.client.device, "rev": 1, "nonce": b64u(&nonce),
        });
        let ct = xchacha20poly1305_seal(
            &bundle.account_key_secret,
            &nonce,
            b"{\"field\":\"settings.chat.defaultReplyTarget\",\"hlc\":{\"dev\":\"d\",\"n\":0,\"wall\":1},\"value\":\"thread\"}",
            &crate::crypto::canonical_bytes(&acct_hdr).unwrap(),
        )
        .unwrap();
        let sig = b64u(&ed25519_sign(
            &bundle.client.sign_seed,
            &signing_digest(&acct_hdr, Some(&ct)).unwrap(),
        ));
        let mut acct_env = acct_hdr.as_object().unwrap().clone();
        acct_env.insert("ct".to_owned(), Value::String(b64u(&ct)));
        acct_env.insert("sig".to_owned(), Value::String(sig));
        c_conn.send_json(&Value::Object(acct_env)).unwrap();
        let stored = recv_msg(&mut c_conn).await;
        assert_eq!(stored["t"], "acct_stored");
        assert_eq!(stored["duplicate"], false);

        d_conn
            .send_json(&json!({ "v": 0, "t": "accts", "account": bundle.account }))
            .unwrap();
        assert_eq!(recv_msg(&mut d_conn).await["t"], "acct");
        let accts_end = recv_msg(&mut d_conn).await;
        assert_eq!(accts_end["t"], "accts_end");
        assert_eq!(accts_end["count"], 1);

        // Revoke daemon via `dev` and verify re-auth fails with "revoked"
        let list = broker.device_list(&bundle.account).unwrap();
        let revoke = build_revoke_entry(
            &list,
            &bundle.client.device,
            &bundle.client.sign_seed,
            &daemon.device,
            1_700_000_000_100,
            vec![],
        )
        .unwrap();
        c_conn.send_json(&revoke).unwrap();
        assert_eq!(recv_msg(&mut c_conn).await["t"], "dev_appended");

        let mut revoked_conn = broker.open_in_process_client();
        revoked_conn
            .send_json(&json!({ "v": 0, "t": "hello", "mode": "device", "account": bundle.account, "device": daemon.device }))
            .unwrap();
        let ch: RelayAuthChallenge = serde_json::from_value(recv_msg(&mut revoked_conn).await).unwrap();
        let auth = relay_auth_response(&bundle.account, &daemon, &ch).unwrap();
        revoked_conn
            .send_json(&serde_json::to_value(&auth).unwrap())
            .unwrap();
        let err = recv_msg(&mut revoked_conn).await;
        assert_eq!(err["t"], "error");
        assert_eq!(err["code"], "revoked");

        broker.stop();
    }

    #[tokio::test]
    async fn unix_socket_local_shutdown_flushes_ack_before_closing_listener() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let tmp = tempfile::tempdir().unwrap();
        let daemon = create_device(DeviceRole::Machine);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let cb_tx = shutdown_tx.clone();
        let mut opts = LocalRelayOptions::new(tmp.path().join("home"), daemon);
        opts.verify_peer = Some(Arc::new(|_| Box::pin(async { true })));
        opts.on_shutdown_request = Some(Arc::new(move || {
            let _ = cb_tx.send(true);
        }));
        let broker = LocalRelayBroker::new(opts).unwrap();
        let (sock_path, handle) = broker
            .listen_unix_socket(&tmp.path().join("run"), LOCAL_RELAY_SOCKET, shutdown_rx)
            .unwrap();

        let mut attached_task = None;
        let stream = match UnixStream::connect(&sock_path).await {
            Ok(s) => s,
            Err(_) => {
                let (server_end, client_end) = UnixStream::pair().unwrap();
                attached_task = Some(broker.attach_unix_stream(server_end, true));
                client_end
            }
        };
        let (rd, mut wr) = stream.into_split();
        let mut lines = BufReader::new(rd).lines();
        wr.write_all(b"{\"v\":0,\"t\":\"local_shutdown\"}\n")
            .await
            .unwrap();
        wr.flush().await.unwrap();

        let ack_line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
            .await
            .expect("local_shutdown_ack must flush before socket closes")
            .unwrap()
            .expect("expected ack line, got EOF");
        let ack: Value = serde_json::from_str(&ack_line).unwrap();
        assert_eq!(ack["t"], "local_shutdown_ack");

        tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("listener should shut down promptly")
            .unwrap();
        drop(wr);
        drop(lines);
        if let Some(task) = attached_task {
            let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
        }
        broker.stop();
    }
}
