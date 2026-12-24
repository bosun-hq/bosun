//! Local editor discovery, launching, `bosund` daemon probing, and same-UID Unix socket pairing
//! (`pair.sock`, `project-add.sock`, `local-relay.sock`).

use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

#[cfg(unix)]
use {
    socket2::{Domain, SockAddr, Socket, Type},
    std::{
        mem::{MaybeUninit, size_of},
        net::Shutdown,
        os::{
            fd::AsRawFd,
            unix::{
                fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
                net::UnixStream,
            },
        },
    },
};

const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const LOCAL_PAIR_MAX_BYTES: usize = 65_536;
const LOCAL_RELAY_MAX_BYTES: usize = 2 * 1024 * 1024;
const COMMAND_FILE: &str = "editor-command.json";

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum EditorError {
    #[error("Editor '{0}' is not installed")]
    EditorNotInstalled(String),
    #[error("Local bosund daemon is unavailable")]
    DaemonUnavailable,
    #[error("Requested machine ID does not match local bosund")]
    WrongMachine,
    #[error("Target path is unavailable")]
    PathUnavailable,
    #[error("Editor launch failed: {0}")]
    LaunchFailed(String),
    #[error("Same-user local pairing socket is unavailable")]
    LocalPairUnavailable,
    #[error("{0}")]
    Io(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EditorId {
    Cursor,
    VsCode,
    Zed,
    Xcode,
    Gateway,
}

impl EditorId {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Cursor => "Cursor",
            Self::VsCode => "VS Code",
            Self::Zed => "Zed",
            Self::Xcode => "Xcode",
            Self::Gateway => "JetBrains Gateway",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorPrograms {
    pub vscode: Option<String>,
    pub cursor: Option<String>,
    pub zed: Option<String>,
    pub xcode: Option<String>,
    pub gateway: Option<String>,
}

impl EditorPrograms {
    pub fn path_for(&self, id: EditorId) -> Option<&str> {
        match id {
            EditorId::VsCode => self.vscode.as_deref(),
            EditorId::Cursor => self.cursor.as_deref(),
            EditorId::Zed => self.zed.as_deref(),
            EditorId::Xcode => self.xcode.as_deref(),
            EditorId::Gateway => self.gateway.as_deref(),
        }
    }

    pub fn installed(&self) -> Vec<(EditorId, &str)> {
        [
            (EditorId::Cursor, self.cursor.as_deref()),
            (EditorId::VsCode, self.vscode.as_deref()),
            (EditorId::Zed, self.zed.as_deref()),
            (EditorId::Xcode, self.xcode.as_deref()),
            (EditorId::Gateway, self.gateway.as_deref()),
        ]
        .into_iter()
        .filter_map(|(id, p)| p.map(|path| (id, path)))
        .collect()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonInfo {
    pub state_dir: PathBuf,
    pub machine_id: String,
    pub legacy_machine_id: Option<String>,
    pub pid: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorDiscovery {
    pub machine_id: Option<String>,
    pub legacy_machine_id: Option<String>,
    pub daemon_running: bool,
    pub home: Option<String>,
    pub custom_command: Option<String>,
    pub programs: EditorPrograms,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOpenRequest {
    pub machine_id: String,
    pub editor: EditorId,
    pub path: String,
    pub line: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedProjectDirectory {
    pub path: String,
    pub device: String,
    pub inode: String,
    pub birthtime_ns: String,
}

fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

/// Resolves the active `bosund` state home (`$BOSUN_HOME` or `~/.bosun`).
pub fn daemon_state_home() -> Option<PathBuf> {
    if let Some(explicit) = env::var_os("BOSUN_HOME").map(PathBuf::from) {
        if explicit.is_absolute()
            && !explicit.components().any(|c| c == Component::ParentDir)
        {
            return Some(explicit);
        }
        return None;
    }
    home_dir().map(|h| h.join(".bosun"))
}

/// Discovers locally installed code editors and probes a running local `bosund` daemon.
pub fn discover_editors() -> EditorDiscovery {
    let state_home = daemon_state_home();
    let daemon = probe_local_daemon();
    let custom_command = state_home
        .as_deref()
        .and_then(|dir| read_owner_file(&dir.join(COMMAND_FILE), 16 * 1024));

    let xcode = if cfg!(target_os = "macos") {
        locate_program(&[], "Xcode.app/Contents/Developer/usr/bin/xed")
    } else {
        None
    };

    EditorDiscovery {
        machine_id: daemon.as_ref().map(|d| d.machine_id.clone()),
        legacy_machine_id: daemon.as_ref().and_then(|d| d.legacy_machine_id.clone()),
        daemon_running: daemon.is_some(),
        home: utf8_path(home_dir()),
        custom_command,
        programs: EditorPrograms {
            vscode: utf8_path(locate_program(
                &["code"],
                "Visual Studio Code.app/Contents/Resources/app/bin/code",
            )),
            cursor: utf8_path(locate_program(
                &["cursor"],
                "Cursor.app/Contents/Resources/app/bin/cursor",
            )),
            zed: utf8_path(locate_program(
                &["zed", "zeditor"],
                "Zed.app/Contents/MacOS/cli",
            )),
            xcode: utf8_path(xcode),
            gateway: utf8_path(locate_program(
                &["gateway"],
                "JetBrains Gateway.app/Contents/MacOS/gateway",
            )),
        },
    }
}

/// Launches a local editor binary directly for `path` (optionally jumping to `line`).
pub fn open_in_editor(
    editor: EditorId,
    path: &Path,
    line: Option<u32>,
) -> Result<(), EditorError> {
    if !path.exists() {
        return Err(EditorError::PathUnavailable);
    }
    let discovery = discover_editors();
    let binary = discovery
        .programs
        .path_for(editor)
        .ok_or_else(|| EditorError::EditorNotInstalled(editor.display_name().to_owned()))?;
    let target_str = path.to_string_lossy();
    let mut cmd = Command::new(binary);
    match (editor, line) {
        (EditorId::VsCode | EditorId::Cursor, Some(ln)) => {
            cmd.arg("--goto").arg(format!("{target_str}:{ln}"));
        }
        (EditorId::Zed, Some(ln)) => {
            cmd.arg(format!("{target_str}:{ln}"));
        }
        (EditorId::Xcode, Some(ln)) => {
            cmd.arg("--line").arg(ln.to_string()).arg(path);
        }
        _ => {
            cmd.arg(path);
        }
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| EditorError::LaunchFailed(e.to_string()))?;
    Ok(())
}

/// Probes the local `bosund` editor Unix socket (`$BOSUN_HOME/editor-<pid>.sock`) and verifies identity.
pub fn probe_local_daemon() -> Option<LocalDaemonInfo> {
    #[cfg(unix)]
    {
        let dir = daemon_state_home()?;
        probe_local_daemon_in(&dir)
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// Opens a file via the local `bosund` daemon socket (`POST /open`).
pub fn open_via_local_daemon(request: &LocalOpenRequest) -> Result<(), EditorError> {
    #[cfg(unix)]
    {
        let dir = daemon_state_home().ok_or(EditorError::DaemonUnavailable)?;
        let info = probe_local_daemon_in(&dir).ok_or(EditorError::DaemonUnavailable)?;
        if request.machine_id != info.machine_id
            && info.legacy_machine_id.as_deref() != Some(request.machine_id.as_str())
        {
            return Err(EditorError::WrongMachine);
        }
        let stream = connect_editor_socket(&info.state_dir, info.pid)
            .ok_or(EditorError::DaemonUnavailable)?;
        let body = json!({
            "machineId": request.machine_id,
            "editor": request.editor,
            "path": request.path,
            "line": request.line,
        });
        match post_open(stream, &body, Duration::from_secs(5)) {
            Some(204) => Ok(()),
            Some(403) => Err(EditorError::WrongMachine),
            Some(404) => Err(EditorError::PathUnavailable),
            Some(422) => Err(EditorError::LaunchFailed(
                "bosund rejected editor launch".into(),
            )),
            _ => Err(EditorError::DaemonUnavailable),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = request;
        Err(EditorError::DaemonUnavailable)
    }
}

/// Starts (or kickstarts) the local `bosund` user service if installed.
pub fn start_local_daemon_service() -> Result<(), EditorError> {
    if probe_local_daemon().is_some() {
        return Ok(());
    }
    if let Some(bosund) = locate_program(&["bosund", "bosun"], "Bosun.app/Contents/MacOS/bosund") {
        Command::new(bosund)
            .arg("daemon")
            .arg("start")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| EditorError::LaunchFailed(e.to_string()))?;
        return Ok(());
    }
    Err(EditorError::DaemonUnavailable)
}

/// Same-UID line-framed Unix domain socket client for `pair.sock`, `project-add.sock`,
/// and `local-relay.sock` (ported from `ext/secure-store/src/local_pair.rs`).
#[cfg(unix)]
pub struct LocalPairClient {
    stream: UnixStream,
    path: PathBuf,
    inode: (u64, u64),
    uid: u32,
    buffer: Vec<u8>,
    read_pos: usize,
    max_bytes: usize,
}

#[cfg(unix)]
impl LocalPairClient {
    /// Connects to a named daemon socket in the user's Bosun run directory (`pair.sock` / `project-add.sock`).
    pub fn connect_named(socket_name: &str) -> Result<Self, EditorError> {
        let dir = run_directory().ok_or(EditorError::LocalPairUnavailable)?;
        Self::connect_path(&dir.join(socket_name), LOCAL_PAIR_MAX_BYTES)
    }

    /// Connects to the local relay Unix socket (supports 2 MiB frames).
    pub fn connect_local_relay(explicit_path: Option<&Path>) -> Result<Self, EditorError> {
        let path = resolve_local_relay_socket_path(explicit_path)?;
        Self::connect_path(&path, LOCAL_RELAY_MAX_BYTES)
    }

    /// Connects to a specific private Unix domain socket after validating parent modes, socket mode (`0600`),
    /// and same-UID peer credentials.
    pub fn connect_path(path: &Path, max_bytes: usize) -> Result<Self, EditorError> {
        let (stream, inode, uid) = connect_verified_unix_stream(path)?;
        Ok(Self {
            stream,
            path: path.to_path_buf(),
            inode,
            uid,
            buffer: Vec::new(),
            read_pos: 0,
            max_bytes,
        })
    }

    pub fn send_line(&mut self, text: &str) -> Result<(), EditorError> {
        if text.len() > self.max_bytes || text.contains('\n') || text.contains('\r') {
            return Err(EditorError::Io("Invalid local pair frame".into()));
        }
        self.confirm_live()?;
        self.stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .map_err(|e| EditorError::Io(e.to_string()))?;
        let mut frame = Vec::with_capacity(text.len() + 1);
        frame.extend_from_slice(text.as_bytes());
        frame.push(b'\n');
        self.stream
            .write_all(&frame)
            .map_err(|e| EditorError::Io(e.to_string()))
    }

    pub fn recv_line(&mut self, timeout: Duration) -> Result<Option<String>, EditorError> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(nl) = self.buffer[self.read_pos..]
                .iter()
                .position(|&b| b == b'\n')
            {
                let end = self.read_pos + nl;
                let line = std::str::from_utf8(&self.buffer[self.read_pos..end])
                    .map_err(|_| EditorError::Io("Non-UTF-8 local pair frame".into()))?
                    .to_owned();
                self.read_pos = end + 1;
                if self.read_pos == self.buffer.len() {
                    self.buffer.clear();
                    self.read_pos = 0;
                }
                return Ok(Some(line));
            }
            if self.buffer.len() - self.read_pos > self.max_bytes {
                return Err(EditorError::Io("Local pair frame exceeded limit".into()));
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Err(EditorError::Io("Local pair read timed out".into()));
            };
            self.stream
                .set_read_timeout(Some(remaining.max(Duration::from_millis(1))))
                .map_err(|e| EditorError::Io(e.to_string()))?;
            let mut chunk = [0u8; 4096];
            match self.stream.read(&mut chunk) {
                Ok(0) => return Ok(None),
                Ok(n) => self.buffer.extend_from_slice(&chunk[..n]),
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(EditorError::Io(e.to_string())),
            }
        }
    }

    pub fn confirm_live(&self) -> Result<(), EditorError> {
        if validate_pair_socket_identity(&self.path, self.uid)? != self.inode {
            return Err(EditorError::LocalPairUnavailable);
        }
        Ok(())
    }

    pub fn close(self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}

fn utf8_path(path: Option<PathBuf>) -> Option<String> {
    path?.into_os_string().into_string().ok()
}

fn is_executable(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    #[cfg(unix)]
    {
        fs::metadata(path).is_ok_and(|f| f.is_file() && (f.permissions().mode() & 0o111) != 0)
    }
    #[cfg(not(unix))]
    {
        fs::metadata(path).is_ok_and(|f| f.is_file())
    }
}

fn locate_program(names: &[&str], macos_bundle_path: &str) -> Option<PathBuf> {
    if cfg!(target_os = "macos") && !macos_bundle_path.is_empty() {
        let applications = [
            Some(PathBuf::from("/Applications")),
            home_dir().map(|p| p.join("Applications")),
        ];
        if let Some(path) = applications
            .into_iter()
            .flatten()
            .map(|dir| dir.join(macos_bundle_path))
            .find(|path| is_executable(path))
        {
            return Some(path);
        }
    }
    let search_path = env::var_os("PATH").unwrap_or_default();
    let user_bin = home_dir().map(|path| path.join(".local/bin"));
    let directories = env::split_paths(&search_path)
        .chain(user_bin)
        .chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    for dir in directories {
        if let Some(path) = names
            .iter()
            .map(|name| dir.join(name))
            .find(|path| is_executable(path))
        {
            return Some(path);
        }
    }
    None
}

#[cfg(unix)]
fn run_directory() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = home_dir()?;
        if crate::credentials::STAGING_STORAGE {
            Some(home.join("Library/Application Support/Bosun Staging/run"))
        } else {
            Some(home.join("Library/Application Support/Bosun/run"))
        }
    }
    #[cfg(target_os = "linux")]
    {
        env::var_os("XDG_RUNTIME_DIR").map(|d| PathBuf::from(d).join("bosun"))
    }
}

#[cfg(unix)]
fn read_owner_file(path: &Path, max_bytes: u64) -> Option<String> {
    let uid = unsafe { libc::getuid() };
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file()
        || meta.uid() != uid
        || meta.nlink() != 1
        || meta.mode() & 0o022 != 0
        || meta.len() > max_bytes
    {
        return None;
    }
    let mut text = String::new();
    file.take(max_bytes + 1).read_to_string(&mut text).ok()?;
    (text.len() as u64 <= max_bytes).then_some(text)
}

#[cfg(not(unix))]
fn read_owner_file(_path: &Path, _max_bytes: u64) -> Option<String> {
    None
}

#[cfg(unix)]
pub fn resolve_local_relay_socket_path(explicit_path: Option<&Path>) -> Result<PathBuf, EditorError> {
    match explicit_path {
        Some(p) => {
            if !p.is_absolute()
                || p.components().any(|c| matches!(c, Component::ParentDir))
                || p.file_name().and_then(|s| s.to_str()) != Some("local-relay.sock")
            {
                return Err(EditorError::LocalPairUnavailable);
            }
            Ok(p.to_path_buf())
        }
        None => Ok(run_directory()
            .ok_or(EditorError::LocalPairUnavailable)?
            .join("local-relay.sock")),
    }
}

#[cfg(unix)]
fn connect_verified_unix_stream(path: &Path) -> Result<(UnixStream, (u64, u64), u32), EditorError> {
    let uid = unsafe { libc::getuid() };
    let inode = validate_pair_socket_identity(path, uid)?;
    let socket = Socket::new(Domain::UNIX, Type::STREAM, None)
        .map_err(|_| EditorError::LocalPairUnavailable)?;
    let addr = SockAddr::unix(path).map_err(|_| EditorError::LocalPairUnavailable)?;
    socket
        .connect_timeout(&addr, Duration::from_secs(2))
        .map_err(|_| EditorError::LocalPairUnavailable)?;
    let stream = UnixStream::from(socket);
    if !peer_uid_matches(&stream, uid) {
        return Err(EditorError::LocalPairUnavailable);
    }
    if validate_pair_socket_identity(path, uid)? != inode {
        return Err(EditorError::LocalPairUnavailable);
    }
    Ok((stream, inode, uid))
}

#[cfg(unix)]
pub fn connect_verified_local_relay_stream(
    explicit_path: Option<&Path>,
) -> Result<(UnixStream, PathBuf, (u64, u64), u32), EditorError> {
    let path = resolve_local_relay_socket_path(explicit_path)?;
    let (stream, inode, uid) = connect_verified_unix_stream(&path)?;
    Ok((stream, path, inode, uid))
}

#[cfg(unix)]
pub fn verify_local_relay_inode(
    path: &Path,
    uid: u32,
    expected_inode: (u64, u64),
) -> Result<(), EditorError> {
    if validate_pair_socket_identity(path, uid)? != expected_inode {
        return Err(EditorError::LocalPairUnavailable);
    }
    Ok(())
}

#[cfg(unix)]
fn validate_pair_socket_identity(path: &Path, uid: u32) -> Result<(u64, u64), EditorError> {
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(EditorError::LocalPairUnavailable);
    }
    let socket = fs::symlink_metadata(path).map_err(|_| EditorError::LocalPairUnavailable)?;
    if !socket.file_type().is_socket()
        || socket.uid() != uid
        || socket.mode() & 0o7777 != 0o600
    {
        return Err(EditorError::LocalPairUnavailable);
    }
    Ok((socket.dev(), socket.ino()))
}

#[cfg(unix)]
fn peer_uid_matches(stream: &UnixStream, expected_uid: u32) -> bool {
    #[cfg(target_os = "macos")]
    {
        let (mut peer_uid, mut peer_gid) = (0, 0);
        let status = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut peer_uid, &mut peer_gid) };
        status == 0 && peer_uid == expected_uid
    }
    #[cfg(target_os = "linux")]
    {
        socket_option::<libc::ucred>(stream, libc::SOL_SOCKET, libc::SO_PEERCRED)
            .is_some_and(|peer| peer.uid == expected_uid && peer.pid > 0)
    }
}

#[cfg(unix)]
fn peer_matches_pid(stream: &UnixStream, pid: libc::pid_t) -> bool {
    let uid = unsafe { libc::getuid() };
    #[cfg(target_os = "macos")]
    {
        let (mut peer_uid, mut peer_gid) = (0, 0);
        let status = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut peer_uid, &mut peer_gid) };
        status == 0
            && peer_uid == uid
            && socket_option::<libc::pid_t>(stream, libc::SOL_LOCAL, libc::LOCAL_PEERPID)
                == Some(pid)
    }
    #[cfg(target_os = "linux")]
    {
        socket_option::<libc::ucred>(stream, libc::SOL_SOCKET, libc::SO_PEERCRED)
            .is_some_and(|peer| peer.pid == pid && peer.uid == uid)
    }
}

#[cfg(unix)]
fn socket_option<T>(stream: &UnixStream, level: libc::c_int, name: libc::c_int) -> Option<T> {
    let mut value = MaybeUninit::<T>::uninit();
    let mut len = size_of::<T>() as libc::socklen_t;
    let status = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            level,
            name,
            value.as_mut_ptr().cast(),
            &mut len,
        )
    };
    if status != 0 || len as usize != size_of::<T>() {
        return None;
    }
    Some(unsafe { value.assume_init() })
}

#[cfg(unix)]
fn connect_editor_socket(directory: &Path, pid: libc::pid_t) -> Option<UnixStream> {
    let path = directory.join(format!("editor-{pid}.sock"));
    let meta = fs::symlink_metadata(&path).ok()?;
    let uid = unsafe { libc::getuid() };
    if !meta.file_type().is_socket() || meta.uid() != uid {
        return None;
    }
    let inode = (meta.dev(), meta.ino());
    let socket = Socket::new(Domain::UNIX, Type::STREAM, None).ok()?;
    socket
        .connect_timeout(&SockAddr::unix(&path).ok()?, PROBE_TIMEOUT)
        .ok()?;
    let stream = UnixStream::from(socket);
    let after = fs::symlink_metadata(&path).ok()?;
    if peer_matches_pid(&stream, pid) && (after.dev(), after.ino()) == inode {
        Some(stream)
    } else {
        None
    }
}

#[cfg(unix)]
fn http_status(mut stream: UnixStream, request: &str, timeout: Duration) -> Option<u16> {
    let deadline = Instant::now() + timeout;
    stream.set_write_timeout(Some(timeout)).ok()?;
    stream.write_all(request.as_bytes()).ok()?;
    let mut buffer = [0u8; 128];
    let mut used = 0;
    while used < buffer.len() {
        stream
            .set_read_timeout(Some(deadline.checked_duration_since(Instant::now())?))
            .ok()?;
        let read = stream.read(&mut buffer[used..]).ok()?;
        if read == 0 {
            return None;
        }
        used += read;
        if let Some(end) = buffer[..used].iter().position(|byte| *byte == b'\n') {
            let line = std::str::from_utf8(&buffer[..end]).ok()?;
            let (version, status) = line.split_once(' ')?;
            if !matches!(version, "HTTP/1.1" | "HTTP/1.0") {
                return None;
            }
            return status.split_whitespace().next()?.parse().ok();
        }
    }
    None
}

#[cfg(unix)]
fn post_open(stream: UnixStream, body: &Value, timeout: Duration) -> Option<u16> {
    let body = body.to_string();
    http_status(
        stream,
        &format!(
            "POST /open HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len(),
        ),
        timeout,
    )
}

#[cfg(unix)]
fn probe_local_daemon_in(directory: &Path) -> Option<LocalDaemonInfo> {
    let pid_text = read_owner_file(&directory.join("bosund.pid"), 8192)?;
    let record: Value = serde_json::from_str(&pid_text).ok()?;
    let pid = libc::pid_t::try_from(record["pid"].as_u64()?).ok()?;
    if pid <= 0 {
        return None;
    }
    let stream = connect_editor_socket(directory, pid)?;
    let machine_id = read_owner_file(&directory.join("editor-machine-id"), 128)?
        .trim()
        .to_owned();
    if !bosun_crypto::is_device_id(&machine_id) {
        return None;
    }
    let config: Option<Value> = read_owner_file(&directory.join("config.json"), 64 * 1024)
        .and_then(|text| serde_json::from_str(&text).ok());
    let legacy_machine_id = config
        .as_ref()
        .and_then(|value| value.pointer("/device/id"))
        .and_then(Value::as_str)
        .filter(|id| id.len() == 26 && id.bytes().all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7')))
        .map(str::to_owned);

    let mut query = format!("machineId={machine_id}");
    if let Some(legacy) = &legacy_machine_id {
        query.push_str(&format!("&legacyMachineId={legacy}"));
    }
    let status = http_status(
        stream,
        &format!(
            "GET /identity?{query} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        ),
        PROBE_TIMEOUT,
    )?;
    if status != 204 {
        return None;
    }
    Some(LocalDaemonInfo {
        state_dir: directory.to_path_buf(),
        machine_id,
        legacy_machine_id,
        pid,
    })
}

/// Captures OS-level directory identity (`device`, `inode`, `birthtime_ns`) for project registration.
#[cfg(unix)]
pub fn inspect_project_directory(path: &Path) -> Result<PickedProjectDirectory, EditorError> {
    let text = path
        .to_str()
        .filter(|t| t.len() <= 4096 && !t.contains('\0'))
        .filter(|_| path.is_absolute())
        .ok_or(EditorError::PathUnavailable)?;
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC)
        .open(path)
        .map_err(|_| EditorError::PathUnavailable)?;
    let metadata = file.metadata().map_err(|_| EditorError::PathUnavailable)?;
    if !metadata.is_dir() {
        return Err(EditorError::PathUnavailable);
    }
    let birthtime = metadata
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok(PickedProjectDirectory {
        path: text.to_owned(),
        device: metadata.dev().to_string(),
        inode: metadata.ino().to_string(),
        birthtime_ns: birthtime.to_string(),
    })
}
