//! Local loopback HTTP host for Bosun internal E2E Artifacts (`html` single files and un-extracted `site` `.tar` archives).
//! Supports macOS, Linux, and iOS in-process loopback with isolated shell/content path-token auth (zero cookies)
//! and sandbox headers: artifact content is served under a `Content-Security-Policy: sandbox` (no same-origin
//! access), with `nosniff`, `no-referrer` and `no-store`; the shell page also denies framing.

mod inject;
mod tar;

use nsh_core::{JsonValue, prelude::*};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    net::{Ipv4Addr, Shutdown, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock, RwLock,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tar::{MAX_SITE_ARCHIVE_BYTES, TarIndex, is_safe_rel_path};

const MAX_SESSIONS: usize = 8;
const MAX_CONNECTIONS: usize = 16;
const MAX_HEAD_BYTES: usize = 16 * 1024;
const MAX_HTML_BYTES: u64 = 16 * 1024 * 1024;
const STREAM_CHUNK: usize = 64 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);

const SANDBOX_CSP: &str =
    "sandbox allow-scripts allow-popups allow-forms allow-modals allow-downloads";
const SHELL_CSP: &str =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'";

#[native_module("bosun/artifact-host")]
fn native(registry: &mut Registry) {
    registry.module::<ArtifactHost>();
}

#[module]
/// Per-artifact loopback HTTP host serving decrypted HTML and un-extracted `.tar` site archives.
pub struct ArtifactHost;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartOptions {
    file_path: String,
    kind: String,
    entry: Option<String>,
    artifact_id: String,
    #[allow(dead_code)]
    title: Option<String>,
    theme_css: Option<String>,
    color_scheme: Option<String>,
    storage_seed_json: Option<String>,
}

#[module(name = "artifactHost")]
impl ArtifactHost {
    /// Reports whether this platform supports the in-process loopback artifact host (macOS, Linux, iOS).
    pub fn available() -> bool {
        cfg!(any(
            target_os = "macos",
            target_os = "linux",
            target_os = "ios"
        ))
    }

    /// Writes verified plaintext bytes into an owner-only (`0600`) private cache file and returns its path.
    pub fn write_cache(
        account: String,
        artifact_id: String,
        version: u32,
        sha256_b64u: String,
        bytes: Vec<u8>,
    ) -> Result<String, String> {
        write_cache_file(&account, &artifact_id, version, &sha256_b64u, &bytes)
            .map(|p| p.to_string_lossy().into_owned())
    }

    /// Deletes cached plaintext files for one account (on sign-out) or all accounts.
    pub fn clear_cache(account: Option<String>) {
        clear_cache_dir(account.as_deref());
    }

    /// Deletes all cached versions for one artifact within an account (on artifact or thread delete).
    pub fn delete_cache_entry(account: String, artifact_id: String) {
        delete_cache_files(&account, &artifact_id);
    }

    /// Starts a fresh isolated loopback HTTP server for one verified HTML or `site` artifact.
    pub fn start(options: JsonValue) -> Result<JsonValue, String> {
        if !Self::available() {
            return Err("Artifact host unavailable on this platform".into());
        }
        let opts: StartOptions =
            serde_json::from_value(options).map_err(|_| "Invalid artifact host options")?;
        let mut map = sessions().lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= MAX_SESSIONS {
            return Err("Too many active artifact hosts".into());
        }
        let id = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
        let session = Session::start(opts)?;
        let origin = format!("http://{}", session.authority);
        let shell_url = format!("{origin}/shell/{}", session.shell_token);
        let host_token = session.host_token.clone();
        let channel_token = session.channel_token.clone();
        map.insert(id, session);
        Ok(json!({
            "id": id,
            "origin": origin,
            "shellUrl": shell_url,
            "hostToken": host_token,
            "channelToken": channel_token,
        }))
    }

    /// Updates live theme variables so reloads inside the artifact iframe inherit the new theme.
    pub fn update_theme(id: u32, theme_css: String, color_scheme: String) -> Result<(), String> {
        let session = lookup(id).ok_or_else(|| "Artifact session closed".to_owned())?;
        let mut theme = session.theme.write().unwrap_or_else(|e| e.into_inner());
        theme.css = theme_css;
        theme.color_scheme = if color_scheme == "dark" {
            "dark".into()
        } else {
            "light".into()
        };
        Ok(())
    }

    /// Updates the serialized `window.name` storage seed so WebView remounts/reloads keep latest writes.
    pub fn update_storage_seed(id: u32, storage_seed_json: String) -> Result<(), String> {
        let session = lookup(id).ok_or_else(|| "Artifact session closed".to_owned())?;
        let mut seed = session.storage_seed.write().unwrap_or_else(|e| e.into_inner());
        *seed = storage_seed_json;
        Ok(())
    }

    /// Stops the loopback listener and shuts down active sockets.
    pub fn stop(id: u32) {
        let session = sessions()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        if let Some(session) = session {
            session.stop();
        }
    }
}

static NEXT_SESSION: AtomicU32 = AtomicU32::new(1);
static NEXT_CONN: AtomicU64 = AtomicU64::new(1);

fn sessions() -> &'static Mutex<HashMap<u32, Arc<Session>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<u32, Arc<Session>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lookup(id: u32) -> Option<Arc<Session>> {
    sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .cloned()
}

fn random_hex_128() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| "Could not generate random token".to_owned())?;
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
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

/// Returns a per-user private cache directory instead of a predictable path inside shared `/tmp`.
fn cache_root() -> PathBuf {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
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

pub(crate) fn write_cache_file(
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

    let file_path = dir.join(format!("{art}-v{version}-{sha}.bin"));
    let tmp_path = dir.join(format!("{art}-v{version}-{}.tmp", random_hex_128()?));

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

pub(crate) fn clear_cache_dir(account: Option<&str>) {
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

pub(crate) fn delete_cache_files(account: &str, artifact_id: &str) {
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

/// Opens a regular artifact cache file safely without following symlinks and verifying ownership.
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

/// Thread-safe handle to an opened artifact file supporting positional reads without reopening paths.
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
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "Unexpected EOF"));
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
    /// Secret path capability exclusively for `/shell/<shell_token>` (never revealed to iframe content).
    shell_token: String,
    /// Path capability for `/s/<path_token>/bosun-sdk.js` and `/s/<path_token>/a/<artifact_id>/...`.
    path_token: String,
    host_token: String,
    channel_token: String,
    artifact_id: String,
    storage_seed: RwLock<String>,
    source: Source,
    theme: RwLock<ThemeState>,
    stopped: AtomicBool,
    active_conns: AtomicU32,
    active_streams: Mutex<HashMap<u64, TcpStream>>,
    wake_write: Mutex<WakeWrite>,
    listener_thread: Mutex<Option<JoinHandle<()>>>,
}

/// Ensures `active_conns` and `active_streams` are always cleaned up even if a request thread panics.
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
    fn start(opts: StartOptions) -> Result<Arc<Self>, String> {
        safe_token_segment(&opts.artifact_id, 128)?;
        let file_path = PathBuf::from(&opts.file_path);
        let (mut file, len) = open_verified_file(&file_path)?;

        let source = match opts.kind.as_str() {
            "html" => {
                if len > MAX_HTML_BYTES {
                    return Err("HTML artifact exceeds 16 MiB limit".into());
                }
                Source::Html {
                    file: SharedFile::new(file),
                    len,
                }
            }
            "site" => {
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
                    return Err("Invalid site entry path".into());
                }
                let index = TarIndex::scan(&mut file)?;
                if !index.members.contains_key(&entry) {
                    return Err("Site entry file not found in archive".into());
                }
                Source::Site {
                    file: SharedFile::new(file),
                    entry,
                    index,
                }
            }
            _ => return Err("Artifact host supports only html or site kinds".into()),
        };

        let shell_token = random_hex_128()?;
        let path_token = random_hex_128()?;
        let host_token = random_hex_128()?;
        let channel_token = random_hex_128()?;

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .map_err(|_| "Could not bind artifact loopback listener")?;
        let authority = listener
            .local_addr()
            .map_err(|_| "Could not inspect listener address")?
            .to_string();

        let storage_seed_json = opts.storage_seed_json.unwrap_or_else(|| {
            json!({ "v": 1, "id": opts.artifact_id, "local": {}, "session": {} }).to_string()
        });

        let (wake_read, wake_write) = create_wake_pipe()
            .map_err(|_| "Could not create artifact listener wake pipe")?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "Could not configure artifact listener")?;
        let session = Arc::new(Self {
            authority,
            shell_token,
            path_token,
            host_token,
            channel_token,
            artifact_id: opts.artifact_id,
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
            .map_err(|_| "Could not spawn artifact listener thread")?;
        *session
            .listener_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(handle);
        Ok(session)
    }

    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        // Signal the wake pipe so `poll()` returns immediately without opening a new socket.
        if let Ok(mut guard) = self.wake_write.lock() {
            guard.wake();
        }
        // Join the listener thread first so no new stream can be inserted after draining `active_streams`.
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

        // Strict Host header validation prevents DNS rebinding attacks.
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

        // Reject encoded traversal / backslash / NUL in raw target path before decoding.
        let raw_path = req.target.split('?').next().unwrap_or("");
        if has_forbidden_raw_chars(raw_path) {
            let _ = write_simple(&stream, 400, "Bad Request", b"Bad Request", is_head);
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }

        // Isolated outer shell route: `/shell/<shell_token>` (unpredictable from iframe path_token).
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
                &css,
                &scheme,
                &seed_json,
            );
            let _ = write_shell_response(&mut stream, html.as_bytes(), is_head);
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }

        // Sandboxed artifact & SDK routes: `/s/<path_token>/...`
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
                    // Zero-extraction streaming via pread without buffering the whole member in memory.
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
                // Reject request bodies or pipelined trailing bytes on GET/HEAD.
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
        // Reject RFC 7230 obs-whitespace or spaces inside header field names.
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
    let ext = raw_ext.to_ascii_lowercase();
    match ext.as_str() {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn make_ustar_header(name: &str, size: usize, typeflag: u8) -> [u8; 512] {
        let mut h = [0u8; 512];
        let nb = name.as_bytes();
        h[..nb.len().min(100)].copy_from_slice(&nb[..nb.len().min(100)]);
        h[100..108].copy_from_slice(b"0000644\0");
        h[108..116].copy_from_slice(b"0000000\0");
        h[116..124].copy_from_slice(b"0000000\0");
        let sz = format!("{size:011o}\0");
        h[124..136].copy_from_slice(sz.as_bytes());
        h[136..148].copy_from_slice(b"00000000000\0");
        h[156] = typeflag;
        h[257..263].copy_from_slice(b"ustar\0");
        h[263..265].copy_from_slice(b"00");
        h[148..156].fill(b' ');
        let sum: u64 = h.iter().map(|&b| u64::from(b)).sum();
        let chk = format!("{sum:06o}\0 ");
        h[148..156].copy_from_slice(chk.as_bytes());
        h
    }

    fn build_tar(entries: &[(&str, &[u8], u8)]) -> Vec<u8> {
        let mut out = Vec::new();
        for &(name, data, tf) in entries {
            out.extend_from_slice(&make_ustar_header(name, data.len(), tf));
            out.extend_from_slice(data);
            let pad = (512 - (data.len() % 512)) % 512;
            out.resize(out.len() + pad, 0);
        }
        out.resize(out.len() + 1024, 0);
        out
    }

    fn http_get(addr: &str, path: &str, host: &str, method: &str) -> (u16, String, String) {
        let mut s = TcpStream::connect(addr).unwrap();
        let req = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
        s.write_all(req.as_bytes()).unwrap();
        let mut resp = Vec::new();
        s.read_to_end(&mut resp).unwrap();
        let text = String::from_utf8_lossy(&resp).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        let status: u16 = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, head.to_owned(), body.to_owned())
    }

    #[test]
    fn tar_indexer_rejects_symlinks_traversal_duplicates_and_pax_overflow() {
        let dir = tempfile::tempdir().unwrap();

        // Valid tar
        let good_path = dir.path().join("good.tar");
        fs::write(
            &good_path,
            build_tar(&[
                ("index.html", b"<h1>ok</h1>", b'0'),
                ("data.json", b"{\"a\":1}", b'0'),
            ]),
        )
        .unwrap();
        let idx = TarIndex::scan(&mut File::open(&good_path).unwrap()).unwrap();
        assert_eq!(idx.members.len(), 2);

        // Symlink rejected
        let sym_path = dir.path().join("sym.tar");
        fs::write(
            &sym_path,
            build_tar(&[("index.html", b"<h1>ok</h1>", b'0'), ("evil", b"", b'2')]),
        )
        .unwrap();
        assert!(TarIndex::scan(&mut File::open(&sym_path).unwrap()).is_err());

        // Traversal rejected
        let trav_path = dir.path().join("trav.tar");
        fs::write(&trav_path, build_tar(&[("../escape.html", b"bad", b'0')])).unwrap();
        assert!(TarIndex::scan(&mut File::open(&trav_path).unwrap()).is_err());

        // Duplicate rejected
        let dup_path = dir.path().join("dup.tar");
        fs::write(
            &dup_path,
            build_tar(&[("index.html", b"1", b'0'), ("index.html", b"2", b'0')]),
        )
        .unwrap();
        assert!(TarIndex::scan(&mut File::open(&dup_path).unwrap()).is_err());

        // PAX usize::MAX overflow never panics (H9)
        let huge_pax = format!("10 path=a\n{} path=b\n", usize::MAX);
        assert!(tar::parse_pax_path(huge_pax.as_bytes()).is_err());
        assert!(tar::parse_pax_path(b"+10 path=a\n").is_err());

        // Consecutive PAX headers rejected
        let consec_path = dir.path().join("consec.tar");
        fs::write(
            &consec_path,
            build_tar(&[
                ("pax1", b"16 path=index.html\n", b'x'),
                ("pax2", b"16 path=index.html\n", b'x'),
                ("index.html", b"ok", b'0'),
            ]),
        )
        .unwrap();
        assert!(TarIndex::scan(&mut File::open(&consec_path).unwrap()).is_err());

        // Non-zero trailing bytes after EOF rejected
        let mut dirty = build_tar(&[("index.html", b"<h1>ok</h1>", b'0')]);
        *dirty.last_mut().unwrap() = 0x55;
        let dirty_path = dir.path().join("dirty.tar");
        fs::write(&dirty_path, dirty).unwrap();
        assert!(TarIndex::scan(&mut File::open(&dirty_path).unwrap()).is_err());
    }

    #[test]
    fn html_injection_handles_utf8_boundary_comments_header_tags_and_uppercase_style_breakout() {
        // 1. UTF-8 BOM + <meta name="viewport"> before <meta charset>
        let mut raw = vec![0xEF, 0xBB, 0xBF];
        raw.extend_from_slice(
            b"<!doctype html><html><head><meta name=\"viewport\" content=\"width=device-width\"><meta charset=\"utf-8\"><title>T</title></head><body>Hi</body></html>",
        );
        let injected = inject::inject_html(&raw, "tok123", "ch123", ":root{--primary:#000;}", "dark");
        assert!(injected.starts_with(&[0xEF, 0xBB, 0xBF]));
        let text = std::str::from_utf8(&injected[3..]).unwrap();
        let charset_pos = text.find("<meta charset=\"utf-8\">").unwrap();
        let style_pos = text.find("<style id=\"bosun-theme-vars\">").unwrap();
        let title_pos = text.find("<title>T</title>").unwrap();
        assert!(charset_pos < style_pos && style_pos < title_pos);
        assert!(charset_pos < 1024);

        // 2. Multi-byte UTF-8 straddling byte 1024 must NOT panic (C2)
        let cjk = format!("<!doctype html><html><head>{}</head><body>ok</body></html>", "中".repeat(400));
        let injected_cjk = inject::inject_html(cjk.as_bytes(), "tok", "ch", "", "light");
        let text_cjk = std::str::from_utf8(&injected_cjk).unwrap();
        assert!(text_cjk.contains("<style id=\"bosun-theme-vars\">"));

        // 3. <header> or HTML comment containing <head> before real <head> (L2)
        let commented = "<!doctype html><!-- <head> --><header>nav</header><head><meta charset=\"utf-8\"></head><body>ok</body>";
        let off = inject::find_injection_offset(commented);
        assert!(commented[..off].contains("<head><meta charset=\"utf-8\">"));

        // 4. Case-insensitive </STYLE> breakout neutralized (M2)
        let injected_css = inject::inject_html(
            b"<head></head>",
            "tok",
            "ch",
            ":root{--a:1;}</STYLE><script>alert(1)</script>",
            "light",
        );
        let css_text = std::str::from_utf8(&injected_css).unwrap();
        assert!(!css_text.contains("</STYLE>"));
        assert!(!css_text.contains("<script>alert(1)</script>"));
    }

    #[test]
    fn mime_and_raw_path_edge_cases() {
        // Extensionless root file "html" is NOT text/html (L1)
        assert_eq!(mime_for_path("html"), "application/octet-stream");
        assert_eq!(mime_for_path("dir/html"), "application/octet-stream");
        assert_eq!(mime_for_path("index.html"), "text/html; charset=utf-8");
        assert!(!is_html_path("html"));
        assert!(is_html_path("sub/page.HTM"));

        // Double dots inside a filename are valid, traversal segments are blocked (L4)
        assert!(!has_forbidden_raw_chars("/s/tok/a/art_1/v1..v2.json"));
        assert!(has_forbidden_raw_chars("/s/tok/a/art_1/../secret"));
        assert!(has_forbidden_raw_chars("/s/tok/a/art_1/%2e%2e/secret"));
    }

    #[test]
    fn loopback_server_isolates_shell_token_enforces_headers_and_streams_tar() {
        let dir = tempfile::tempdir().unwrap();
        let tar_path = dir.path().join("site.tar");
        let big_json = format!(
            "{{\"items\":[{}]}}",
            "1,".repeat(50_000).trim_end_matches(',')
        );
        fs::write(
            &tar_path,
            build_tar(&[
                (
                    "index.html",
                    b"<!doctype html><html><head><meta charset=\"utf-8\"></head><body>Hello Site</body></html>",
                    b'0',
                ),
                ("data/big.json", big_json.as_bytes(), b'0'),
                ("data/v1..v2.json", b"{\"ok\":true}", b'0'),
            ]),
        )
        .unwrap();

        let started = ArtifactHost::start(json!({
            "filePath": tar_path.to_string_lossy(),
            "kind": "site",
            "entry": "index.html",
            "artifactId": "art_test_site_1",
            "themeCss": ":root{--background:#111111;}",
            "colorScheme": "dark",
            "storageSeedJson": "{\"v\":1,\"id\":\"art_test_site_1\",\"local\":{\"k\":\"v\"},\"session\":{}}",
        }))
        .unwrap();

        let id = started["id"].as_u64().unwrap() as u32;
        let origin = started["origin"].as_str().unwrap();
        let addr = origin.strip_prefix("http://").unwrap();
        let shell_url = started["shellUrl"].as_str().unwrap();
        let shell_path = shell_url.strip_prefix(origin).unwrap();
        assert!(shell_path.starts_with("/shell/"));
        let shell_tok = shell_path.strip_prefix("/shell/").unwrap();
        let host_token = started["hostToken"].as_str().unwrap();
        let channel_token = started["channelToken"].as_str().unwrap();

        // Wrong Host header -> 403
        let (st, _, _) = http_get(addr, shell_path, "evil.example:1234", "GET");
        assert_eq!(st, 403);

        // Wrong HTTP method -> 405
        let (st, _, _) = http_get(addr, shell_path, addr, "POST");
        assert_eq!(st, 405);

        // HEAD on 404 returns empty body (L1)
        let (st, _, body) = http_get(addr, "/shell/wrongtoken", addr, "HEAD");
        assert_eq!(st, 404);
        assert!(body.is_empty());

        // Outer shell contains hostToken, X-Frame-Options: DENY, SHELL_CSP, and isolated path_token (H10)
        let (st, head, body) = http_get(addr, shell_path, addr, "GET");
        assert_eq!(st, 200);
        assert!(head.contains("Cache-Control: no-store"));
        assert!(head.contains("X-Frame-Options: DENY"));
        assert!(head.contains("frame-ancestors 'none'"));
        assert!(body.contains(host_token));
        assert!(body.contains("sandbox=\"allow-scripts allow-popups allow-forms allow-modals allow-downloads\""));
        assert!(!body.contains("allow-same-origin"));

        // Extract content path_token from IFRAME_SRC inside shell and verify shell_token != path_token
        let marker = "/s/";
        let start_idx = body.find(marker).unwrap() + marker.len();
        let end_idx = start_idx + body[start_idx..].find('/').unwrap();
        let path_tok = &body[start_idx..end_idx];
        assert_ne!(path_tok, shell_tok);

        // Using path_token on /shell/ or /s/<path_tok>/shell must return 404 (H10)
        let (st, _, _) = http_get(addr, &format!("/shell/{path_tok}"), addr, "GET");
        assert_eq!(st, 404);
        let (st, _, _) = http_get(addr, &format!("/s/{path_tok}/shell"), addr, "GET");
        assert_eq!(st, 404);

        // Encoded traversal -> 400
        let (st, _, _) = http_get(
            addr,
            &format!("/s/{path_tok}/a/art_test_site_1/%2e%2e/secret"),
            addr,
            "GET",
        );
        assert_eq!(st, 400);

        // Artifact HTML has mandatory sandbox headers, embedded channel token, and theme injection (H13)
        let (st, head, body) = http_get(
            addr,
            &format!("/s/{path_tok}/a/art_test_site_1/index.html"),
            addr,
            "GET",
        );
        assert_eq!(st, 200);
        assert!(head.contains(SANDBOX_CSP));
        assert!(head.contains("X-Content-Type-Options: nosniff"));
        assert!(head.contains("Referrer-Policy: no-referrer"));
        assert!(head.contains("Access-Control-Allow-Origin: *"));
        assert!(head.contains("Cache-Control: no-store"));
        assert!(body.contains("Hello Site"));
        assert!(body.contains("--background:#111111;"));
        assert!(body.contains(channel_token));
        assert!(body.contains(&format!("/s/{path_tok}/bosun-sdk.js")));

        // Sibling JSON streams from held FD without disk extraction, including v1..v2.json
        let (st, head, body) = http_get(
            addr,
            &format!("/s/{path_tok}/a/art_test_site_1/data/big.json"),
            addr,
            "GET",
        );
        assert_eq!(st, 200);
        assert!(head.contains("Content-Type: application/json; charset=utf-8"));
        assert_eq!(body, big_json);

        let (st, _, body) = http_get(
            addr,
            &format!("/s/{path_tok}/a/art_test_site_1/data/v1..v2.json"),
            addr,
            "GET",
        );
        assert_eq!(st, 200);
        assert_eq!(body, "{\"ok\":true}");

        // SDK script embeds per-session channel token directly (no hash dependency) and signals bosun.ready
        let (st, head, body) = http_get(addr, &format!("/s/{path_tok}/bosun-sdk.js"), addr, "GET");
        assert_eq!(st, 200);
        assert!(head.contains(SANDBOX_CSP));
        assert!(body.contains("window.bosun"));
        assert!(body.contains(channel_token));
        assert!(body.contains("bosun.ready"));

        // update_storage_seed reflects in subsequent shell fetches
        ArtifactHost::update_storage_seed(
            id,
            "{\"v\":1,\"id\":\"art_test_site_1\",\"local\":{\"updated\":\"yes\"},\"session\":{}}"
                .into(),
        )
        .unwrap();
        let (st, _, body) = http_get(addr, shell_path, addr, "GET");
        assert_eq!(st, 200);
        assert!(body.contains("updated"));

        ArtifactHost::stop(id);
    }
}
