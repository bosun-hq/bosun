//! Local loopback HTTP host (`127.0.0.1`) for Bosun E2E artifacts (`html` single files and
//! un-extracted `.tar` site archives), plus validated system-browser launch (`open` / `xdg-open`).
//!
//! Security model:
//! - Strict `Host` header match against `127.0.0.1:<port>` (prevents DNS rebinding).
//! - Isolated `shell_token` (`/shell/<shell_token>`) and `path_token` (`/s/<path_token>/...`).
//! - Artifact content served with `Content-Security-Policy: sandbox ...`, `nosniff`, `no-referrer`, `no-store`.
//! - Outer shell served with `SHELL_CSP` and `X-Frame-Options: DENY`.
//! - System browser launch strictly allows ONLY `http://127.0.0.1:<port>/...` or `https://...`.

mod inject;
mod tar;

use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    net::{Ipv4Addr, Shutdown, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::json;
use thiserror::Error;
use url::{Host, Url};

use tar::MAX_SITE_ARCHIVE_BYTES;
pub(crate) use tar::{TarIndex, is_safe_rel_path};

const MAX_SESSIONS: usize = 8;
const MAX_CONNECTIONS: usize = 16;
const MAX_HEAD_BYTES: usize = 16 * 1024;
const MAX_HTML_BYTES: u64 = 16 * 1024 * 1024;
const STREAM_CHUNK: usize = 64 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);

pub const SANDBOX_CSP: &str =
    "sandbox allow-scripts allow-popups allow-forms allow-modals allow-downloads";
pub const SHELL_CSP: &str =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'";

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ArtifactHostError {
    #[error("{0}")]
    InvalidInput(String),
    #[error("Too many active artifact hosts (max {MAX_SESSIONS})")]
    TooManySessions,
    #[error("Artifact session {0} is closed")]
    SessionClosed(u32),
    #[error("Disallowed browser URL: {0}")]
    DisallowedBrowserUrl(String),
    #[error("Could not launch system browser: {0}")]
    BrowserLaunchFailed(String),
    #[error("{0}")]
    Io(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactHostKind {
    Html,
    Site,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStartOptions {
    pub file_path: PathBuf,
    pub kind: ArtifactHostKind,
    pub entry: Option<String>,
    pub artifact_id: String,
    pub title: Option<String>,
    pub theme_css: Option<String>,
    pub color_scheme: Option<String>,
    pub storage_seed_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactSessionInfo {
    pub id: u32,
    pub artifact_id: String,
    pub origin: String,
    pub shell_url: String,
    pub content_url: String,
    pub path_token: String,
    pub host_token: String,
    pub channel_token: String,
}

/// Manages active loopback artifact preview sessions for Bosun Desktop.
pub struct ArtifactHost {
    next_id: AtomicU32,
    sessions: Mutex<HashMap<u32, Arc<Session>>>,
    temp_files: Mutex<HashMap<u32, PathBuf>>,
}

impl Default for ArtifactHost {
    fn default() -> Self {
        Self::new()
    }
}

impl ArtifactHost {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU32::new(1),
            sessions: Mutex::new(HashMap::new()),
            temp_files: Mutex::new(HashMap::new()),
        }
    }

    pub fn available() -> bool {
        cfg!(any(target_os = "macos", target_os = "linux"))
    }

    /// Starts a fresh isolated loopback HTTP server for one verified HTML or `.tar` site artifact.
    pub fn start(&self, opts: ArtifactStartOptions) -> Result<ArtifactSessionInfo, ArtifactHostError> {
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= MAX_SESSIONS {
            return Err(ArtifactHostError::TooManySessions);
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let session = Session::start(opts)?;
        let origin = format!("http://{}", session.authority);
        let shell_url = format!("{origin}/shell/{}", session.shell_token);
        let entry_path = match &session.source {
            Source::Html { .. } => "index.html",
            Source::Site { entry, .. } => entry.as_str(),
        };
        let content_url = format!(
            "{origin}/s/{}/a/{}/{}",
            session.path_token,
            session.artifact_id,
            inject::encode_url_path(entry_path),
        );
        let info = ArtifactSessionInfo {
            id,
            artifact_id: session.artifact_id.clone(),
            origin,
            shell_url,
            content_url,
            path_token: session.path_token.clone(),
            host_token: session.host_token.clone(),
            channel_token: session.channel_token.clone(),
        };
        map.insert(id, session);
        Ok(info)
    }

    /// Convenience helper: writes an inline HTML artifact to a private owner-only file and serves it.
    pub fn start_inline_html(
        &self,
        artifact_id: impl Into<String>,
        title: Option<String>,
        html_bytes: &[u8],
        theme_css: Option<String>,
        color_scheme: Option<String>,
    ) -> Result<ArtifactSessionInfo, ArtifactHostError> {
        let artifact_id = artifact_id.into();
        let safe_id = safe_token_segment(&artifact_id, 128)
            .map_err(ArtifactHostError::InvalidInput)?
            .to_owned();
        let sha = bosun_crypto::b64u(&bosun_crypto::sha256(html_bytes));
        let path = write_cache_file("inline", &safe_id, 1, &sha, html_bytes)
            .map_err(ArtifactHostError::Io)?;
        self.start_owned_file(ArtifactStartOptions {
            file_path: path,
            kind: ArtifactHostKind::Html,
            entry: None,
            artifact_id: safe_id,
            title,
            theme_css,
            color_scheme,
            storage_seed_json: None,
        })
    }

    /// Starts a session for a file written with `write_cache_file` that only this session
    /// needs: the file is removed when the session stops, or at once when it cannot start.
    pub fn start_owned_file(
        &self,
        opts: ArtifactStartOptions,
    ) -> Result<ArtifactSessionInfo, ArtifactHostError> {
        let path = opts.file_path.clone();
        match self.start(opts) {
            Ok(info) => {
                self.temp_files
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(info.id, path);
                Ok(info)
            }
            Err(err) => {
                let _ = fs::remove_file(path);
                Err(err)
            }
        }
    }

    /// Whether session `id` is still being served.
    pub fn is_active(&self, id: u32) -> bool {
        self.lookup(id).is_some()
    }

    pub fn update_theme(
        &self,
        id: u32,
        theme_css: String,
        color_scheme: &str,
    ) -> Result<(), ArtifactHostError> {
        let session = self
            .lookup(id)
            .ok_or(ArtifactHostError::SessionClosed(id))?;
        let mut theme = session.theme.write().unwrap_or_else(|e| e.into_inner());
        theme.css = theme_css;
        theme.color_scheme = if color_scheme == "dark" {
            "dark".into()
        } else {
            "light".into()
        };
        Ok(())
    }

    pub fn update_storage_seed(
        &self,
        id: u32,
        storage_seed_json: String,
    ) -> Result<(), ArtifactHostError> {
        let session = self
            .lookup(id)
            .ok_or(ArtifactHostError::SessionClosed(id))?;
        let mut seed = session
            .storage_seed
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *seed = storage_seed_json;
        Ok(())
    }

    pub fn stop(&self, id: u32) {
        let session = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        if let Some(session) = session {
            session.stop();
        }
        if let Some(path) = self
            .temp_files
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id)
        {
            let _ = fs::remove_file(path);
        }
    }

    pub fn stop_all(&self) {
        let sessions: Vec<Arc<Session>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, s)| s)
            .collect();
        for session in sessions {
            session.stop();
        }
        let paths: Vec<PathBuf> = self
            .temp_files
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, p)| p)
            .collect();
        for path in paths {
            let _ = fs::remove_file(path);
        }
    }

    fn lookup(&self, id: u32) -> Option<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&id)
            .cloned()
    }
}

impl Drop for ArtifactHost {
    fn drop(&mut self) {
        self.stop_all();
    }
}

/// Validates that `url` is safe to open in the user's system browser.
/// Strictly permits ONLY:
/// - `http://127.0.0.1:<port>/...` (explicit non-zero port on IPv4 loopback)
/// - `https://<host>/...`
/// Rejects `file://`, `javascript:`, `data:`, non-loopback `http://`, and URLs with credentials.
pub fn validate_browser_url(url: &str) -> Result<Url, ArtifactHostError> {
    if url.is_empty() || url.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(ArtifactHostError::DisallowedBrowserUrl(
            "URL contains control characters or is empty".into(),
        ));
    }
    let parsed = Url::parse(url)
        .map_err(|_| ArtifactHostError::DisallowedBrowserUrl("Malformed URL".into()))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ArtifactHostError::DisallowedBrowserUrl(
            "URL must not contain credentials".into(),
        ));
    }
    match parsed.scheme() {
        "https" => {
            if parsed.host().is_none() {
                return Err(ArtifactHostError::DisallowedBrowserUrl(
                    "HTTPS URL missing host".into(),
                ));
            }
            Ok(parsed)
        }
        "http" => {
            let is_loopback_ipv4 = matches!(parsed.host(), Some(Host::Ipv4(ip)) if ip == Ipv4Addr::LOCALHOST);
            let has_valid_port = parsed.port().is_some_and(|p| p > 0);
            if is_loopback_ipv4 && has_valid_port {
                Ok(parsed)
            } else {
                Err(ArtifactHostError::DisallowedBrowserUrl(
                    "HTTP URLs must target http://127.0.0.1:<port>".into(),
                ))
            }
        }
        scheme => Err(ArtifactHostError::DisallowedBrowserUrl(format!(
            "Scheme '{scheme}' is not permitted"
        ))),
    }
}

/// Opens a validated `http://127.0.0.1:*` or `https://*` URL in the OS default system browser.
pub fn open_in_system_browser(url: &str) -> Result<(), ArtifactHostError> {
    let validated = validate_browser_url(url)?;
    let target = validated.as_str();

    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/open")
            .arg("--")
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| ArtifactHostError::BrowserLaunchFailed(e.to_string()))?;
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| ArtifactHostError::BrowserLaunchFailed(e.to_string()))?;
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = target;
        Err(ArtifactHostError::BrowserLaunchFailed(
            "System browser launch is only supported on macOS and Linux".into(),
        ))
    }
}

static NEXT_CONN: AtomicU64 = AtomicU64::new(1);

fn random_hex_128() -> String {
    let bytes = bosun_crypto::random_bytes::<16>();
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn safe_token_segment(s: &str, max_len: usize) -> Result<&str, String> {
    if s.is_empty()
        || s.len() > max_len
        || !s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Invalid identifier segment".into());
    }
    Ok(s)
}

fn cache_root() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from)
            && home.is_absolute()
        {
            return home.join("Library/Caches/Bosun/artifacts");
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(xdg) = std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from)
            && xdg.is_absolute()
        {
            return xdg.join("bosun/artifacts");
        }
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from)
            && home.is_absolute()
        {
            return home.join(".cache/bosun/artifacts");
        }
    }
    #[cfg(unix)]
    {
        let uid = unsafe { libc::geteuid() };
        std::env::temp_dir().join(format!("bosun-artifacts-cache-{uid}"))
    }
    #[cfg(not(unix))]
    {
        std::env::temp_dir().join("bosun-artifacts-cache")
    }
}

fn verify_private_dir(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|_| "Could not inspect artifact cache directory".to_owned())?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("Unsafe artifact cache directory".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let uid = unsafe { libc::geteuid() };
        if meta.uid() != uid || (meta.mode() & 0o077) != 0 {
            return Err("Artifact cache directory has unsafe ownership or permissions".into());
        }
    }
    Ok(())
}

fn ensure_private_dir(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        match fs::DirBuilder::new().mode(0o700).create(path) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err("Could not create artifact cache directory".into()),
        }
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(path)
            .map_err(|_| "Could not create artifact cache directory".to_owned())?;
    }
    verify_private_dir(path)
}

/// Writes verified plaintext artifact bytes into an owner-only (`0600`) private cache file.
/// Every call gets its own file: the session serving it removes the file when it stops, which must
/// not take away the file another session of the same content is about to open.
pub fn write_cache_file(
    account: &str,
    artifact_id: &str,
    version: u32,
    sha256_b64u: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    if bytes.len() as u64 > MAX_SITE_ARCHIVE_BYTES {
        return Err("Artifact exceeds cache size limit".into());
    }
    let acc = safe_token_segment(account, 128)?;
    let art = safe_token_segment(artifact_id, 128)?;
    let sha = safe_token_segment(sha256_b64u, 64)?;
    let root = cache_root();
    ensure_private_dir(&root)?;
    let dir = root.join(acc);
    ensure_private_dir(&dir)?;

    let unique = random_hex_128();
    let file_path = dir.join(format!("{art}-v{version}-{sha}-{unique}.bin"));
    let tmp_path = dir.join(format!("{art}-v{version}-{unique}.tmp"));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts
        .open(&tmp_path)
        .map_err(|_| "Could not open temporary artifact cache file".to_owned())?;
    if file.write_all(bytes).is_err() || file.sync_all().is_err() {
        let _ = fs::remove_file(&tmp_path);
        return Err("Could not write artifact cache file".into());
    }
    drop(file);
    fs::rename(&tmp_path, &file_path).map_err(|_| {
        let _ = fs::remove_file(&tmp_path);
        "Could not commit artifact cache file".to_owned()
    })?;
    Ok(file_path)
}

pub fn clear_cache_dir(account: Option<&str>) {
    let target = match account {
        Some(acc) => match safe_token_segment(acc, 128) {
            Ok(seg) => cache_root().join(seg),
            Err(_) => return,
        },
        None => cache_root(),
    };
    if fs::symlink_metadata(&target).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink()) {
        let _ = fs::remove_dir_all(target);
    }
}

pub fn delete_cache_files(account: &str, artifact_id: &str) {
    let Ok(acc) = safe_token_segment(account, 128) else {
        return;
    };
    let Ok(art) = safe_token_segment(artifact_id, 128) else {
        return;
    };
    let dir = cache_root().join(acc);
    if verify_private_dir(&dir).is_err() {
        return;
    }
    let prefix = format!("{art}-v");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str()
            && name.starts_with(&prefix)
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn open_verified_file(path: &Path) -> Result<(File, u64), String> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts
        .open(path)
        .map_err(|_| "Artifact file does not exist or cannot be opened".to_owned())?;
    let meta = file
        .metadata()
        .map_err(|_| "Could not inspect artifact file".to_owned())?;
    if !meta.is_file() {
        return Err("Artifact path must be a regular file".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let uid = unsafe { libc::geteuid() };
        if meta.uid() != uid {
            return Err("Artifact file has unsafe ownership".into());
        }
    }
    Ok((file, meta.len()))
}

struct SharedFile {
    #[cfg(unix)]
    file: File,
    #[cfg(not(unix))]
    file: Mutex<File>,
}

impl SharedFile {
    fn new(file: File) -> Self {
        Self {
            #[cfg(unix)]
            file,
            #[cfg(not(unix))]
            file: Mutex::new(file),
        }
    }

    fn read_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<usize> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileExt;
            loop {
                match self.file.read_at(buf, offset) {
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    res => return res,
                }
            }
        }
        #[cfg(not(unix))]
        {
            use std::io::{Seek, SeekFrom};
            let mut f = self.file.lock().unwrap_or_else(|e| e.into_inner());
            f.seek(SeekFrom::Start(offset))?;
            loop {
                match f.read(buf) {
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    res => return res,
                }
            }
        }
    }

    fn read_exact_at(&self, mut offset: u64, mut buf: &mut [u8]) -> io::Result<()> {
        while !buf.is_empty() {
            let n = self.read_at(offset, buf)?;
            if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Unexpected EOF",
                ));
            }
            offset += n as u64;
            buf = &mut buf[n..];
        }
        Ok(())
    }
}

enum Source {
    Html {
        file: SharedFile,
        len: u64,
    },
    Site {
        file: SharedFile,
        entry: String,
        index: TarIndex,
    },
}

struct ThemeState {
    css: String,
    color_scheme: String,
}

#[cfg(unix)]
struct WakeRead(std::os::fd::RawFd);
#[cfg(unix)]
struct WakeWrite(std::os::fd::RawFd);

#[cfg(unix)]
impl WakeRead {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        self.0
    }
    fn drain(&self) {
        let mut buf = [0u8; 32];
        loop {
            let n = unsafe { libc::read(self.0, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                break;
            }
        }
    }
}

#[cfg(unix)]
impl WakeWrite {
    fn wake(&mut self) {
        let b = [1u8];
        let _ = unsafe { libc::write(self.0, b.as_ptr().cast(), 1) };
    }
}

#[cfg(unix)]
impl Drop for WakeRead {
    fn drop(&mut self) {
        unsafe { libc::close(self.0) };
    }
}

#[cfg(unix)]
impl Drop for WakeWrite {
    fn drop(&mut self) {
        unsafe { libc::close(self.0) };
    }
}

#[cfg(unix)]
fn create_wake_pipe() -> io::Result<(WakeRead, WakeWrite)> {
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    for &fd in &fds {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags >= 0 {
                libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            }
            let fd_flags = libc::fcntl(fd, libc::F_GETFD);
            if fd_flags >= 0 {
                libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC);
            }
        }
    }
    Ok((WakeRead(fds[0]), WakeWrite(fds[1])))
}

#[cfg(unix)]
fn wait_listener_or_wake(listener: &TcpListener, wake: &WakeRead) {
    use std::os::fd::AsRawFd;
    let mut fds = [
        libc::pollfd {
            fd: listener.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: wake.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
    ];
    let _ = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
    if (fds[1].revents & libc::POLLIN) != 0 {
        wake.drain();
    }
}

#[cfg(not(unix))]
struct WakeRead;
#[cfg(not(unix))]
struct WakeWrite;
#[cfg(not(unix))]
impl WakeWrite {
    fn wake(&mut self) {}
}
#[cfg(not(unix))]
fn create_wake_pipe() -> io::Result<(WakeRead, WakeWrite)> {
    Ok((WakeRead, WakeWrite))
}
#[cfg(not(unix))]
fn wait_listener_or_wake(_listener: &TcpListener, _wake: &WakeRead) {
    thread::sleep(Duration::from_millis(5));
}

struct Session {
    authority: String,
    shell_token: String,
    path_token: String,
    host_token: String,
    channel_token: String,
    artifact_id: String,
    title: Option<String>,
    storage_seed: RwLock<String>,
    source: Source,
    theme: RwLock<ThemeState>,
    stopped: AtomicBool,
    active_conns: AtomicU32,
    active_streams: Mutex<HashMap<u64, TcpStream>>,
    wake_write: Mutex<WakeWrite>,
    listener_thread: Mutex<Option<JoinHandle<()>>>,
}

struct ConnGuard {
    session: Arc<Session>,
    conn_id: u64,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.session
            .active_streams
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.conn_id);
        self.session.active_conns.fetch_sub(1, Ordering::Relaxed);
    }
}

impl Session {
    fn start(opts: ArtifactStartOptions) -> Result<Arc<Self>, ArtifactHostError> {
        safe_token_segment(&opts.artifact_id, 128).map_err(ArtifactHostError::InvalidInput)?;
        let (mut file, len) =
            open_verified_file(&opts.file_path).map_err(ArtifactHostError::Io)?;

        let source = match opts.kind {
            ArtifactHostKind::Html => {
                if len > MAX_HTML_BYTES {
                    return Err(ArtifactHostError::InvalidInput(
                        "HTML artifact exceeds 16 MiB limit".into(),
                    ));
                }
                Source::Html {
                    file: SharedFile::new(file),
                    len,
                }
            }
            ArtifactHostKind::Site => {
                let entry = opts
                    .entry
                    .as_deref()
                    .unwrap_or("index.html")
                    .to_owned();
                if !is_safe_rel_path(&entry)
                    || entry.contains('?')
                    || entry.contains('#')
                    || !is_html_path(&entry)
                {
                    return Err(ArtifactHostError::InvalidInput(
                        "Invalid site entry path".into(),
                    ));
                }
                let index = file
                    .metadata()
                    .map_err(|_| "Could not stat site archive".to_owned())
                    .and_then(|about| TarIndex::scan(&mut file, about.len()))
                    .map_err(ArtifactHostError::InvalidInput)?;
                if !index.members.contains_key(&entry) {
                    return Err(ArtifactHostError::InvalidInput(
                        "Site entry file not found in archive".into(),
                    ));
                }
                Source::Site {
                    file: SharedFile::new(file),
                    entry,
                    index,
                }
            }
        };

        let shell_token = random_hex_128();
        let path_token = random_hex_128();
        let host_token = random_hex_128();
        let channel_token = random_hex_128();

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .map_err(|e| ArtifactHostError::Io(e.to_string()))?;
        let authority = listener
            .local_addr()
            .map_err(|e| ArtifactHostError::Io(e.to_string()))?
            .to_string();

        let storage_seed_json = opts.storage_seed_json.unwrap_or_else(|| {
            json!({ "v": 1, "id": opts.artifact_id, "local": {}, "session": {} }).to_string()
        });

        let (wake_read, wake_write) =
            create_wake_pipe().map_err(|e| ArtifactHostError::Io(e.to_string()))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| ArtifactHostError::Io(e.to_string()))?;

        let session = Arc::new(Self {
            authority,
            shell_token,
            path_token,
            host_token,
            channel_token,
            artifact_id: opts.artifact_id,
            title: opts.title,
            storage_seed: RwLock::new(storage_seed_json),
            source,
            theme: RwLock::new(ThemeState {
                css: opts.theme_css.unwrap_or_default(),
                color_scheme: if opts.color_scheme.as_deref() == Some("dark") {
                    "dark".into()
                } else {
                    "light".into()
                },
            }),
            stopped: AtomicBool::new(false),
            active_conns: AtomicU32::new(0),
            active_streams: Mutex::new(HashMap::new()),
            wake_write: Mutex::new(wake_write),
            listener_thread: Mutex::new(None),
        });

        let bg = session.clone();
        let handle = thread::Builder::new()
            .name("bosun-artifact-listen".into())
            .spawn(move || bg.accept_loop(listener, wake_read))
            .map_err(|e| ArtifactHostError::Io(e.to_string()))?;
        *session
            .listener_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(handle);
        Ok(session)
    }

    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.wake_write.lock() {
            guard.wake();
        }
        if let Some(handle) = self
            .listener_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = handle.join();
        }
        let streams: Vec<TcpStream> = self
            .active_streams
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, s)| s)
            .collect();
        for s in streams {
            let _ = s.shutdown(Shutdown::Both);
        }
    }

    fn accept_loop(self: Arc<Self>, listener: TcpListener, wake_read: WakeRead) {
        while !self.stopped.load(Ordering::Acquire) {
            match listener.accept() {
                Ok((stream, _)) => {
                    if self.stopped.load(Ordering::Acquire) {
                        break;
                    }
                    let _ = stream.set_nonblocking(false);
                    if self.active_conns.load(Ordering::Relaxed) as usize >= MAX_CONNECTIONS {
                        let _ = stream.set_nonblocking(true);
                        let _ = write_simple(&stream, 503, "Service Unavailable", b"Busy", false);
                        let _ = stream.shutdown(Shutdown::Both);
                        continue;
                    }
                    let conn_id = NEXT_CONN.fetch_add(1, Ordering::Relaxed);
                    self.active_conns.fetch_add(1, Ordering::Relaxed);
                    if let Ok(cloned) = stream.try_clone() {
                        self.active_streams
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(conn_id, cloned);
                    }
                    let s = self.clone();
                    let spawned = thread::Builder::new()
                        .name("bosun-artifact-req".into())
                        .spawn(move || {
                            let _guard = ConnGuard {
                                session: s.clone(),
                                conn_id,
                            };
                            s.handle_connection(stream);
                        });
                    if spawned.is_err() {
                        self.active_streams
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&conn_id);
                        self.active_conns.fetch_sub(1, Ordering::Relaxed);
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    wait_listener_or_wake(&listener, &wake_read);
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
    }

    fn handle_connection(&self, mut stream: TcpStream) {
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
        let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));

        let req = match read_request(&mut stream) {
            Ok(req) => req,
            Err(status) => {
                let _ = write_simple(&stream, status, reason_phrase(status), b"", false);
                let _ = stream.shutdown(Shutdown::Both);
                return;
            }
        };

        let is_head = req.method == "HEAD";
        if req.host.as_deref() != Some(self.authority.as_str()) {
            let _ = write_simple(&stream, 403, "Forbidden", b"Forbidden", is_head);
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }
        if req.method != "GET" && req.method != "HEAD" {
            let _ = write_simple(
                &stream,
                405,
                "Method Not Allowed",
                b"Method Not Allowed",
                false,
            );
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }

        let raw_path = req.target.split('?').next().unwrap_or("");
        if has_forbidden_raw_chars(raw_path) {
            let _ = write_simple(&stream, 400, "Bad Request", b"Bad Request", is_head);
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }

        if let Some(tok) = raw_path.strip_prefix("/shell/") {
            if !ct_eq(tok.as_bytes(), self.shell_token.as_bytes()) {
                let _ = write_simple(&stream, 404, "Not Found", b"Not Found", is_head);
                let _ = stream.shutdown(Shutdown::Both);
                return;
            }
            let entry_path = match &self.source {
                Source::Html { .. } => "index.html",
                Source::Site { entry, .. } => entry.as_str(),
            };
            let (css, scheme) = {
                let t = self.theme.read().unwrap_or_else(|e| e.into_inner());
                (t.css.clone(), t.color_scheme.clone())
            };
            let seed_json = self
                .storage_seed
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let html = inject::outer_shell_html(
                &self.path_token,
                &self.host_token,
                &self.channel_token,
                &self.artifact_id,
                entry_path,
                self.title.as_deref(),
                &css,
                &scheme,
                &seed_json,
            );
            let _ = write_shell_response(&mut stream, html.as_bytes(), is_head);
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }

        let Some(after_s) = raw_path.strip_prefix("/s/") else {
            let _ = write_simple(&stream, 404, "Not Found", b"Not Found", is_head);
            let _ = stream.shutdown(Shutdown::Both);
            return;
        };
        let Some((tok, rest)) = after_s.split_once('/') else {
            let _ = write_simple(&stream, 404, "Not Found", b"Not Found", is_head);
            let _ = stream.shutdown(Shutdown::Both);
            return;
        };
        if !ct_eq(tok.as_bytes(), self.path_token.as_bytes()) {
            let _ = write_simple(&stream, 404, "Not Found", b"Not Found", is_head);
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }

        if rest == "bosun-sdk.js" {
            let body = inject::sdk_script(&self.channel_token);
            let _ = write_sandbox_bytes(
                &mut stream,
                200,
                "application/javascript; charset=utf-8",
                body.as_bytes(),
                is_head,
            );
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }

        let artifact_prefix = format!("a/{}/", self.artifact_id);
        let Some(raw_rel) = rest.strip_prefix(&artifact_prefix) else {
            let _ = write_simple(&stream, 404, "Not Found", b"Not Found", is_head);
            let _ = stream.shutdown(Shutdown::Both);
            return;
        };

        let decoded = match percent_decode(raw_rel) {
            Ok(d) => d,
            Err(()) => {
                let _ = write_simple(&stream, 400, "Bad Request", b"Bad Request", is_head);
                let _ = stream.shutdown(Shutdown::Both);
                return;
            }
        };

        self.serve_artifact_member(&mut stream, &decoded, is_head);
        let _ = stream.shutdown(Shutdown::Both);
    }

    fn serve_artifact_member(&self, stream: &mut TcpStream, rel_path: &str, is_head: bool) {
        match &self.source {
            Source::Html { file, len } => {
                if !rel_path.is_empty() && rel_path != "index.html" {
                    let _ = write_sandbox_bytes(
                        stream,
                        404,
                        "text/plain; charset=utf-8",
                        b"Not Found",
                        is_head,
                    );
                    return;
                }
                if *len > MAX_HTML_BYTES {
                    let _ = write_sandbox_bytes(
                        stream,
                        413,
                        "text/plain; charset=utf-8",
                        b"Too Large",
                        is_head,
                    );
                    return;
                }
                let mut raw = vec![0u8; *len as usize];
                if file.read_exact_at(0, &mut raw).is_err() {
                    let _ = write_sandbox_bytes(
                        stream,
                        500,
                        "text/plain; charset=utf-8",
                        b"Read failed",
                        is_head,
                    );
                    return;
                }
                let (css, scheme) = {
                    let t = self.theme.read().unwrap_or_else(|e| e.into_inner());
                    (t.css.clone(), t.color_scheme.clone())
                };
                let injected =
                    inject::inject_html(&raw, &self.path_token, &self.channel_token, &css, &scheme);
                let _ = write_sandbox_bytes(
                    stream,
                    200,
                    "text/html; charset=utf-8",
                    &injected,
                    is_head,
                );
            }
            Source::Site { file, entry, index } => {
                let lookup_path = if rel_path.is_empty() {
                    entry.clone()
                } else if rel_path.ends_with('/') {
                    format!("{rel_path}index.html")
                } else {
                    rel_path.to_owned()
                };
                if !is_safe_rel_path(&lookup_path) {
                    let _ = write_sandbox_bytes(
                        stream,
                        400,
                        "text/plain; charset=utf-8",
                        b"Bad Request",
                        is_head,
                    );
                    return;
                }
                let Some(&span) = index.members.get(&lookup_path) else {
                    let _ = write_sandbox_bytes(
                        stream,
                        404,
                        "text/plain; charset=utf-8",
                        b"Not Found",
                        is_head,
                    );
                    return;
                };

                let mime = mime_for_path(&lookup_path);
                if is_html_path(&lookup_path) {
                    if span.len > MAX_HTML_BYTES {
                        let _ = write_sandbox_bytes(
                            stream,
                            413,
                            "text/plain; charset=utf-8",
                            b"Too Large",
                            is_head,
                        );
                        return;
                    }
                    let mut raw = vec![0u8; span.len as usize];
                    if file.read_exact_at(span.offset, &mut raw).is_err() {
                        let _ = write_sandbox_bytes(
                            stream,
                            500,
                            "text/plain; charset=utf-8",
                            b"Read failed",
                            is_head,
                        );
                        return;
                    }
                    let (css, scheme) = {
                        let t = self.theme.read().unwrap_or_else(|e| e.into_inner());
                        (t.css.clone(), t.color_scheme.clone())
                    };
                    let injected = inject::inject_html(
                        &raw,
                        &self.path_token,
                        &self.channel_token,
                        &css,
                        &scheme,
                    );
                    let _ = write_sandbox_bytes(stream, 200, mime, &injected, is_head);
                } else {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\n\
                         Content-Type: {mime}\r\n\
                         Content-Length: {}\r\n\
                         Content-Security-Policy: {SANDBOX_CSP}\r\n\
                         X-Content-Type-Options: nosniff\r\n\
                         Referrer-Policy: no-referrer\r\n\
                         Access-Control-Allow-Origin: *\r\n\
                         Cache-Control: no-store\r\n\
                         Connection: close\r\n\r\n",
                        span.len
                    );
                    if stream.write_all(header.as_bytes()).is_err() {
                        return;
                    }
                    if is_head {
                        return;
                    }
                    let mut offset = span.offset;
                    let mut remaining = span.len;
                    let mut buf = [0u8; STREAM_CHUNK];
                    while remaining > 0 && !self.stopped.load(Ordering::Relaxed) {
                        let want = (remaining as usize).min(buf.len());
                        match file.read_at(offset, &mut buf[..want]) {
                            Ok(0) => break,
                            Ok(n) => {
                                if stream.write_all(&buf[..n]).is_err() {
                                    break;
                                }
                                offset += n as u64;
                                remaining -= n as u64;
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
        }
    }
}

struct ParsedRequest {
    method: String,
    target: String,
    host: Option<String>,
}

fn read_request(stream: &mut TcpStream) -> Result<ParsedRequest, u16> {
    let deadline = Instant::now() + READ_TIMEOUT;
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let head_end = loop {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return Err(408);
        };
        let _ = stream.set_read_timeout(Some(remaining.max(Duration::from_millis(1))));
        let n = match stream.read(&mut chunk) {
            Ok(0) => return Err(400),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e)
                if e.kind() == io::ErrorKind::TimedOut || e.kind() == io::ErrorKind::WouldBlock =>
            {
                return Err(408);
            }
            Err(_) => return Err(400),
        };
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            if pos + 4 > MAX_HEAD_BYTES {
                return Err(431);
            }
            if buf.len() > pos + 4 {
                return Err(400);
            }
            break pos;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return Err(431);
        }
    };

    let head = std::str::from_utf8(&buf[..head_end]).map_err(|_| 400u16)?;
    let mut lines = head.split("\r\n");
    let req_line = lines.next().ok_or(400u16)?;
    let mut parts = req_line.split(' ');
    let method = parts.next().ok_or(400u16)?.to_owned();
    let target = parts.next().ok_or(400u16)?.to_owned();
    let version = parts.next().ok_or(400u16)?;
    if parts.next().is_some() || (version != "HTTP/1.1" && version != "HTTP/1.0") {
        return Err(400);
    }

    let mut host = None;
    let mut count = 0usize;
    for line in lines {
        count += 1;
        if count > 64 {
            return Err(431);
        }
        let Some((name, val)) = line.split_once(':') else {
            return Err(400);
        };
        if name.is_empty() || name.bytes().any(|b| b.is_ascii_whitespace()) {
            return Err(400);
        }
        let lower = name.to_ascii_lowercase();
        let val = val.trim();
        if lower == "host" {
            if host.is_some() {
                return Err(400);
            }
            host = Some(val.to_owned());
        } else if lower == "upgrade" || lower == "transfer-encoding" {
            return Err(400);
        } else if lower == "content-length" && val != "0" {
            return Err(400);
        }
    }
    Ok(ParsedRequest {
        method,
        target,
        host,
    })
}

fn has_forbidden_raw_chars(path: &str) -> bool {
    if path.contains('\\') || path.contains('\0') {
        return true;
    }
    if path.split('/').any(|seg| seg == "..") {
        return true;
    }
    let lower = path.to_ascii_lowercase();
    lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%00")
}

fn percent_decode(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn hex_nibble(b: u8) -> Result<u8, ()> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(()),
    }
}

fn write_simple(
    mut stream: &TcpStream,
    status: u16,
    reason: &str,
    body: &[u8],
    is_head: bool,
) -> io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Referrer-Policy: no-referrer\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    if !is_head {
        stream.write_all(body)?;
    }
    Ok(())
}

fn write_shell_response(stream: &mut TcpStream, body: &[u8], is_head: bool) -> io::Result<()> {
    let header = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Content-Security-Policy: {SHELL_CSP}\r\n\
         X-Frame-Options: DENY\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Referrer-Policy: no-referrer\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    if !is_head {
        stream.write_all(body)?;
    }
    Ok(())
}

fn write_sandbox_bytes(
    stream: &mut TcpStream,
    status: u16,
    mime: &str,
    body: &[u8],
    is_head: bool,
) -> io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status} {}\r\n\
         Content-Type: {mime}\r\n\
         Content-Length: {}\r\n\
         Content-Security-Policy: {SANDBOX_CSP}\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Referrer-Policy: no-referrer\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        reason_phrase(status),
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    if !is_head {
        stream.write_all(body)?;
    }
    Ok(())
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

fn is_html_path(path: &str) -> bool {
    let base = path.rsplit('/').next().unwrap_or(path);
    let lower = base.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

fn mime_for_path(path: &str) -> &'static str {
    let base = path.rsplit('/').next().unwrap_or(path);
    let Some((_, raw_ext)) = base.rsplit_once('.') else {
        return "application/octet-stream";
    };
    match raw_ext.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "csv" => "text/csv; charset=utf-8",
        "txt" | "md" => "text/plain; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}
