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
use sha2::{Digest, Sha256};
use thiserror::Error;

#[cfg(unix)]
use crate::state::LocalDaemonWork;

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
pub(crate) const LOCAL_RELAY_MAX_BYTES: usize = 2 * 1024 * 1024;
const COMMAND_FILE: &str = "editor-command.json";
const COMMAND_MAX_BYTES: u64 = 16 * 1024;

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
    #[error("The local daemon closed the connection")]
    HungUp,
    #[error("The local daemon gave no answer in time")]
    NoAnswer,
    #[error("{0}")]
    Io(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EditorId {
    Cursor,
    #[serde(rename = "vscode")]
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

/// Verified status snapshot of the local machine daemon (`bosund`) on this host.
/// Identity is strictly bound to verified daemon device ID, account ID, and relay URL — never display names.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonStatus {
    pub running: bool,
    pub device_id: Option<String>,
    pub account_id: Option<String>,
    pub paired: bool,
    pub paired_relay: Option<String>,
    pub local_mode: bool,
    /// The daemon waits on `pair.sock` for an account to join.
    #[serde(default)]
    pub can_pair: bool,
    /// What the daemon was built from.
    #[serde(default)]
    pub commit: Option<String>,
    pub socket_path: Option<PathBuf>,
    /// It is there and gives no answer.
    #[serde(default)]
    pub silent: bool,
    /// It is there and hangs up on this app. Daemons up to 0.1.4-rc.10 do that to an app with another signature.
    #[serde(default)]
    pub refuses: bool,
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
    pub editor: LocalOpener,
    /// The folder of the project. `path` is this folder or something inside it.
    pub root: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

/// What the daemon on this computer opens a path with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalOpener {
    VsCode,
    Cursor,
    Zed,
    Xcode,
    /// The command in `COMMAND_FILE`.
    Custom,
    /// Finder or the file manager.
    Reveal,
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
        .and_then(|dir| read_owner_file(&dir.join(COMMAND_FILE), COMMAND_MAX_BYTES));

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
        let body = serde_json::to_value(request).map_err(|err| EditorError::Io(err.to_string()))?;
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

/// Keeps the user's own command for opening files, where the daemon reads it.
pub fn save_custom_editor(command: &[String]) -> Result<(), EditorError> {
    let dir = daemon_state_home().ok_or(EditorError::DaemonUnavailable)?;
    save_custom_editor_in(&dir, command)
}

fn save_custom_editor_in(dir: &Path, command: &[String]) -> Result<(), EditorError> {
    let failed = |err: std::io::Error| EditorError::Io(err.to_string());
    let bytes = serde_json::to_vec(command).map_err(|err| EditorError::Io(err.to_string()))?;
    if command.is_empty() || bytes.len() as u64 > COMMAND_MAX_BYTES {
        return Err(EditorError::Io("the command is empty or too long".into()));
    }
    // The daemon made its folder private. Without one there is nothing that would run the command.
    if !fs::symlink_metadata(dir).map_err(failed)?.is_dir() {
        return Err(EditorError::DaemonUnavailable);
    }
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(failed)?;
    file.write_all(&bytes).map_err(failed)?;
    file.persist(dir.join(COMMAND_FILE)).map_err(|err| failed(err.error))?;
    Ok(())
}

/// The addresses that make an editor open a project over SSH. No other address goes to the system from here.
const REMOTE_EDITOR_ADDRESSES: [&str; 4] = [
    "vscode://vscode-remote/ssh-remote+",
    "cursor://vscode-remote/ssh-remote+",
    "zed://ssh/",
    "jetbrains-gateway://connect#type=ssh&",
];

fn is_remote_editor_address(url: &str) -> bool {
    url.len() <= 8192
        && url.bytes().all(|byte| byte.is_ascii_graphic())
        && REMOTE_EDITOR_ADDRESSES.iter().any(|start| url.starts_with(start))
}

/// Hands the address of a project on another machine to the editor that is registered for it.
pub fn open_remote_editor(url: &str) -> Result<(), EditorError> {
    if !is_remote_editor_address(url) {
        return Err(EditorError::PathUnavailable);
    }
    let mut command = if cfg!(target_os = "macos") {
        let mut open = Command::new("/usr/bin/open");
        open.arg("--");
        open
    } else {
        Command::new("xdg-open")
    };
    let status = command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|err| EditorError::LaunchFailed(err.to_string()))?;
    if status.success() { Ok(()) } else { Err(EditorError::LaunchFailed("no program opens this address".into())) }
}

/// Starts (or kickstarts) the local `bosund` user service if installed.
pub fn start_local_daemon_service() -> Result<(), EditorError> {
    if probe_local_daemon().is_some() {
        return Ok(());
    }
    if let Some(cli) = locate_bundled_bosun_cli(None) {
        let _ = start_bundled_bosun_daemon(&cli, None, None)?;
        return Ok(());
    }
    Err(EditorError::DaemonUnavailable)
}

/// Resolves the private local socket directory (`pair.sock`, `local-relay.sock`), honoring an
/// explicit override or `BOSUN_LOCAL_SOCKET_DIR` before falling back to the OS run directory.
#[cfg(unix)]
pub fn resolve_local_socket_dir(explicit_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = explicit_dir {
        if dir.is_absolute() && !dir.components().any(|c| matches!(c, Component::ParentDir)) {
            return Some(dir.to_path_buf());
        }
        return None;
    }
    if let Some(env_dir) = env::var_os("BOSUN_LOCAL_SOCKET_DIR").map(PathBuf::from) {
        if env_dir.is_absolute()
            && !env_dir.components().any(|c| matches!(c, Component::ParentDir))
        {
            return Some(env_dir);
        }
        return None;
    }
    run_directory()
}

/// Whether macOS runs the app of `cli` from a place that is gone later: the copy it makes of an app that was opened
/// where it was downloaded, or a disk image.
pub(crate) fn is_misplaced(cli: &Path) -> bool {
    let path = fs::canonicalize(cli).unwrap_or_else(|_| cli.to_path_buf());
    path.components().any(|part| part.as_os_str() == "AppTranslocation")
        || (path.starts_with("/Volumes") && is_read_only(&path))
}

#[cfg(unix)]
fn is_read_only(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return false };
    let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    unsafe { libc::statvfs(path.as_ptr(), info.as_mut_ptr()) == 0 && info.assume_init().f_flag & libc::ST_RDONLY != 0 }
}

#[cfg(not(unix))]
fn is_read_only(_: &Path) -> bool {
    false
}

/// Returns true when `path` (normalized) is a packaged macOS app helper CLI at
/// `*.app/Contents/Helpers/bosun`.
pub fn is_app_bundle_helper_cli(path: &Path) -> bool {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let comps: Vec<&str> = resolved
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect();
    let n = comps.len();
    n >= 4
        && comps[n - 1] == "bosun"
        && comps[n - 2] == "Helpers"
        && comps[n - 3] == "Contents"
        && comps[n - 4].ends_with(".app")
}

/// Returns true when local daemon startup should skip macOS `launchd` service installation because
/// explicit home/socket isolation, dev/test environment overrides (`BOSUN_HOME` /
/// `BOSUN_LOCAL_SOCKET_DIR`), a raw `.ts` script, or unit-test mode is active.
pub fn should_skip_launchd_for_daemon(
    cli_path: &Path,
    bosun_home: Option<&Path>,
    socket_dir: Option<&Path>,
    env_bosun_home: Option<&std::ffi::OsStr>,
    env_socket_dir: Option<&std::ffi::OsStr>,
) -> bool {
    let is_ts_script = cli_path.extension().and_then(|e| e.to_str()) == Some("ts");
    let env_isolated = env_bosun_home.is_some_and(|v| !v.is_empty())
        || env_socket_dir.is_some_and(|v| !v.is_empty());
    bosun_home.is_some() || socket_dir.is_some() || env_isolated || is_ts_script || cfg!(test)
}

/// Resolves the build manifest path for a `bosun` CLI binary:
/// - For packaged macOS app helpers (`*.app/Contents/Helpers/bosun`), returns
///   `*.app/Contents/Resources/bosun.build.json` so `Contents/Helpers` contains ONLY signed
///   Mach-O binaries (macOS codesign rejects non-code files under `Contents/Helpers`).
/// - For standalone CLI binaries outside an `.app` bundle, returns `<binary>.build.json`.
pub fn bundled_helper_manifest_path(cli_path: &Path) -> Option<PathBuf> {
    let resolved = fs::canonicalize(cli_path).unwrap_or_else(|_| cli_path.to_path_buf());
    if is_app_bundle_helper_cli(&resolved) {
        let contents_dir = resolved.parent()?.parent()?;
        return Some(contents_dir.join("Resources").join("bosun.build.json"));
    }
    Some(PathBuf::from(format!("{}.build.json", resolved.display())))
}

fn expected_host_cli_target() -> Option<&'static str> {
    match (env::consts::OS, env::consts::ARCH) {
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("macos", "x86_64") => Some("darwin-x64"),
        ("linux", "x86_64") => Some("linux-x64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        _ => None,
    }
}

fn sha256_file_hex(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buf).ok()?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Some(hex)
}

fn is_valid_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_cli_manifest(
    binary_path: &Path,
    manifest_path: &Path,
    require_strict_fields: bool,
) -> bool {
    let Ok(meta) = fs::metadata(manifest_path) else {
        return false;
    };
    if !meta.is_file() || meta.len() > 64 * 1024 {
        return false;
    }
    let Ok(raw) = fs::read_to_string(manifest_path) else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let Some(obj) = parsed.as_object() else {
        return false;
    };

    // The app ships the Rust daemon. A standalone install can still be the TypeScript one.
    match obj.get("runtime").and_then(Value::as_str) {
        Some("rust") => {}
        Some("bun-standalone-ts") if !require_strict_fields => {}
        _ => return false,
    }

    // Strict target check: required for packaged app helpers, verified whenever present for standalone.
    match obj.get("target") {
        Some(target_val) => {
            let Some(target) = target_val.as_str() else {
                return false;
            };
            if let Some(expected) = expected_host_cli_target()
                && target != expected
            {
                return false;
            }
        }
        None if require_strict_fields => return false,
        None => {}
    }

    // Strict SHA-256 hash check: required for packaged app helpers, verified whenever present for standalone.
    match obj.get("sha256") {
        Some(hash_val) => {
            let Some(expected_hash) = hash_val.as_str() else {
                return false;
            };
            if !is_valid_sha256_hex(expected_hash) {
                return false;
            }
            let Some(actual_hash) = sha256_file_hex(binary_path) else {
                return false;
            };
            if actual_hash != expected_hash {
                return false;
            }
        }
        None if require_strict_fields => return false,
        None => {}
    }

    true
}

/// Checks whether a candidate binary is a valid Bosun daemon (`bosun daemon`, `bosun service`):
/// - For packaged app helpers (`*.app/Contents/Helpers/bosun`), requires a valid
///   `*.app/Contents/Resources/bosun.build.json` matching `runtime`, host `target`, and `sha256`.
/// - For standalone CLI binaries outside `.app` bundles, preserves standalone compatibility when
///   no sidecar `.build.json` exists, and strictly validates `runtime`, `target`, and `sha256`
///   whenever a sidecar `<binary>.build.json` is present.
fn is_valid_bosun_cli(path: &Path) -> bool {
    if !is_executable(path) {
        // Also allow `.ts` entrypoint scripts in test/dev environments when explicitly supplied.
        let is_ts_script = path.extension().and_then(|e| e.to_str()) == Some("ts")
            && fs::metadata(path).is_ok_and(|m| m.is_file());
        return is_ts_script;
    }
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if is_app_bundle_helper_cli(&resolved) {
        let Some(manifest) = bundled_helper_manifest_path(&resolved) else {
            return false;
        };
        return validate_cli_manifest(&resolved, &manifest, true);
    }

    if let Some(sidecar) = bundled_helper_manifest_path(&resolved)
        && fs::symlink_metadata(&sidecar).is_ok()
    {
        return validate_cli_manifest(&resolved, &sidecar, false);
    }
    true
}

fn canonicalize_valid_cli(candidate: &Path) -> Option<PathBuf> {
    if !is_valid_bosun_cli(candidate) {
        return None;
    }
    let canonical = fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
    if is_valid_bosun_cli(&canonical) {
        Some(canonical)
    } else {
        Some(candidate.to_path_buf())
    }
}

/// Locates the bundled or installed Bosun daemon, which supports `daemon` and `service`.
/// Always canonicalizes relative helper paths (e.g. `Contents/MacOS/../Helpers/bosun` ->
/// `Contents/Helpers/bosun`) so LaunchAgent registration and peer checks see the real bundle path.
pub fn locate_bundled_bosun_cli(explicit_override: Option<&Path>) -> Option<PathBuf> {
    if let Some(explicit) = explicit_override {
        if explicit.is_absolute()
            && !explicit.components().any(|c| matches!(c, Component::ParentDir))
        {
            return canonicalize_valid_cli(explicit);
        }
        return None;
    }
    if let Some(env_bin) = env::var_os("BOSUN_BUNDLED_CLI_BIN").map(PathBuf::from)
        && env_bin.is_absolute()
        && !env_bin.components().any(|c| matches!(c, Component::ParentDir))
        && let Some(resolved) = canonicalize_valid_cli(&env_bin)
    {
        return Some(resolved);
    }
    if let Ok(exe) = env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        for rel in ["../Helpers/bosun", "bosund", "bosun"] {
            let candidate = exe_dir.join(rel);
            if let Some(resolved) = canonicalize_valid_cli(&candidate) {
                return Some(resolved);
            }
        }
    }
    locate_program(&["bosun"], "Bosun.app/Contents/Helpers/bosun")
        .and_then(|path| canonicalize_valid_cli(&path))
}

/// Whether the daemon of this computer is a `launchd` service of the installed app.
pub(crate) fn is_service_managed(cli: &Path, bosun_home: Option<&Path>, socket_dir: Option<&Path>) -> bool {
    cfg!(target_os = "macos")
        && is_app_bundle_helper_cli(cli)
        && !should_skip_launchd_for_daemon(
            cli,
            bosun_home,
            socket_dir,
            env::var_os("BOSUN_HOME").as_deref(),
            env::var_os("BOSUN_LOCAL_SOCKET_DIR").as_deref(),
        )
}

/// Whether [`remove_local_service`] can remove anything: only the installed Mac app has a service of its own.
pub fn has_local_service() -> bool {
    locate_bundled_bosun_cli(None).is_some_and(|cli| is_service_managed(&cli, None, None))
}

/// Stops and removes the background service of this app. Returns the app, for the person to delete.
pub fn remove_local_service() -> Result<PathBuf, EditorError> {
    let cli = locate_bundled_bosun_cli(None)
        .filter(|cli| is_service_managed(cli, None, None))
        .ok_or(EditorError::DaemonUnavailable)?;
    let output = Command::new(&cli)
        .args(["service", "uninstall"])
        .stdin(Stdio::null())
        .output()
        .map_err(|err| EditorError::LaunchFailed(err.to_string()))?;
    if !output.status.success() {
        return Err(EditorError::LaunchFailed(String::from_utf8_lossy(&output.stderr).trim().to_owned()));
    }
    // `Bosun.app/Contents/Helpers/bosun`
    cli.ancestors().nth(3).map(Path::to_path_buf).ok_or(EditorError::PathUnavailable)
}

/// What the daemon in this app was built from. Unknown for a development build.
pub(crate) fn bundled_commit(cli: &Path) -> Option<String> {
    let output = Command::new(cli).args(["version", "--json"]).stdin(Stdio::null()).output().ok()?;
    let version: Value = serde_json::from_slice(&output.stdout).ok()?;
    version["commit"].as_str().map(str::to_owned)
}

/// Starts the bundled Bosun daemon.
///
/// - In packaged macOS app runs (no isolated `bosun_home` / `socket_dir` overrides, no
///   `BOSUN_HOME` / `BOSUN_LOCAL_SOCKET_DIR` environment isolation, and outside unit tests),
///   prefers installing/kickstarting the user LaunchAgent via `bosun service install --bin`
///   so the local machine survives app quits and restarts, falling back to detached `bosun daemon`.
/// - When isolated `bosun_home` / `socket_dir` arguments OR `BOSUN_HOME` /
///   `BOSUN_LOCAL_SOCKET_DIR` env vars are set, never touches `~/Library/LaunchAgents` and spawns
///   `bosun daemon` directly without weakening macOS codesign peer checks.
pub fn start_bundled_bosun_daemon(
    cli_path: &Path,
    bosun_home: Option<&Path>,
    socket_dir: Option<&Path>,
) -> Result<Option<std::process::Child>, EditorError> {
    let resolved_cli = canonicalize_valid_cli(cli_path).ok_or(EditorError::DaemonUnavailable)?;
    let is_ts_script = resolved_cli.extension().and_then(|e| e.to_str()) == Some("ts");

    if is_service_managed(&resolved_cli, bosun_home, socket_dir) {
        let installed = Command::new(&resolved_cli)
            .args(["service", "install", "--bin"])
            .arg(&resolved_cli)
            .stdin(Stdio::null())
            .output();
        match installed {
            Ok(output) if output.status.success() => return Ok(None),
            // It still runs until the computer restarts, and this app starts it again then.
            Ok(output) => tracing::warn!(
                reason = %String::from_utf8_lossy(&output.stderr).trim(),
                "the background service was not installed, so the daemon starts without it"
            ),
            Err(err) => tracing::warn!(%err, "the background service was not installed, so the daemon starts without it"),
        }
    }

    let mut cmd = if is_ts_script {
        let bun = env::var_os("BUN_BIN")
            .map(PathBuf::from)
            .filter(|p| is_executable(p))
            .or_else(|| locate_program(&["bun"], ""))
            .ok_or_else(|| EditorError::LaunchFailed("bun executable not found".into()))?;
        let mut c = Command::new(bun);
        c.arg(&resolved_cli).arg("daemon");
        c
    } else {
        let mut c = Command::new(&resolved_cli);
        c.arg("daemon");
        c
    };

    if let Some(home) = bosun_home {
        cmd.env("BOSUN_HOME", home);
    }
    if let Some(sock_dir) = socket_dir {
        cmd.env("BOSUN_LOCAL_SOCKET_DIR", sock_dir);
    }
    // Only the TypeScript daemon, which tests start directly under `bun`, still asks for a signature.
    if is_ts_script {
        cmd.env("BOSUN_ALLOW_UNSIGNED_LOCAL_PEER", "1");
    }
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| EditorError::LaunchFailed(e.to_string()))?;
    Ok(Some(child))
}

/// Asks the daemon on this computer whether it imports the Claude Code and Codex sessions found there.
/// With `change` (account, device, choice) it applies the choice first. The daemon refuses one that was
/// made for another account.
#[cfg(unix)]
pub fn native_history(change: Option<(&str, &str, bool)>) -> Result<Value, EditorError> {
    let dir = resolve_local_socket_dir(None).ok_or(EditorError::LocalPairUnavailable)?;
    native_history_at(&dir, change)
}

#[cfg(not(unix))]
pub fn native_history(_change: Option<(&str, &str, bool)>) -> Result<Value, EditorError> {
    Err(EditorError::LocalPairUnavailable)
}

#[cfg(unix)]
fn native_history_at(dir: &Path, change: Option<(&str, &str, bool)>) -> Result<Value, EditorError> {
    let request = match change {
        None => json!({ "v": 0, "t": "native_history_get" }),
        Some((account, device, enabled)) => {
            json!({ "v": 0, "t": "native_history_set", "account": account, "device": device, "enabled": enabled })
        }
    };
    let mut client = LocalPairClient::connect_path(&dir.join("native-history.sock"), LOCAL_PAIR_MAX_BYTES)?;
    client.send_line(&request.to_string())?;
    let line = client.recv_line(Duration::from_secs(5))?.ok_or(EditorError::LocalPairUnavailable)?;
    let reply: Value = serde_json::from_str(&line).map_err(|err| EditorError::Io(err.to_string()))?;
    match (&reply["t"], &reply["account"], &reply["device"], &reply["enabled"]) {
        (Value::String(kind), Value::String(account), Value::String(device), Value::Bool(enabled))
            if kind == "native_history_status" =>
        {
            Ok(json!({ "account": account, "device": device, "enabled": enabled }))
        }
        _ => Err(EditorError::LocalPairUnavailable),
    }
}

/// Inspects the local Bosun daemon both via its verified same-UID `local-relay.sock` (`local_status`)
/// and read-only owner-checked `$BOSUN_HOME` state (`state.db` + `machine-key.json`), never mutating
/// daemon files and never matching by display name.
pub fn inspect_local_daemon(
    socket_dir_override: Option<&Path>,
    bosun_home_override: Option<&Path>,
) -> LocalDaemonStatus {
    let mut status = LocalDaemonStatus::default();
    #[cfg(unix)]
    {
        if let Some(sock_dir) = resolve_local_socket_dir(socket_dir_override) {
            let sock_path = sock_dir.join("local-relay.sock");
            let client = LocalPairClient::connect_path(&sock_path, LOCAL_RELAY_MAX_BYTES);
            if matches!(client, Err(EditorError::HungUp)) {
                (status.running, status.refuses) = (true, true);
            }
            if let Ok(mut client) = client {
                let probe = json!({ "v": 0, "t": "local_status" }).to_string();
                // Writing to a daemon that hung up fails, and reading then says that it did.
                let _ = client.send_line(&probe);
                let reply = client.recv_line(Duration::from_secs(2));
                status.silent = matches!(reply, Err(EditorError::NoAnswer));
                status.refuses = matches!(reply, Ok(None) | Err(EditorError::HungUp));
                if let Err(err @ EditorError::Io(_)) = &reply {
                    tracing::warn!(%err, "the state of the local daemon could not be read");
                }
                status.running = status.refuses;
                if let Ok(Some(reply_line)) = reply
                    && let Ok(val) = serde_json::from_str::<Value>(&reply_line)
                    && val.get("t").and_then(Value::as_str) == Some("local_status_result")
                {
                    status.running = true;
                    status.socket_path = Some(sock_path);
                    status.can_pair = sock_dir.join("pair.sock").exists();
                    status.commit = val.get("commit").and_then(Value::as_str).map(str::to_owned);
                    status.device_id = val
                        .get("device")
                        .and_then(Value::as_str)
                        .filter(|id| bosun_crypto::is_device_id(id))
                        .map(str::to_owned);
                    status.local_mode = val
                        .get("localMode")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    status.paired = val
                        .get("paired")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    status.paired_relay = val
                        .get("pairedRelay")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .map(str::to_owned);
                    status.account_id = val
                        .get("pairedAccount")
                        .or_else(|| val.get("account"))
                        .and_then(Value::as_str)
                        .filter(|id| bosun_crypto::is_account_id(id))
                        .map(str::to_owned);
                    if status.paired_relay.is_some() {
                        status.paired = true;
                    }
                }
                client.close();
            }
        }

        let home_opt = bosun_home_override
            .map(Path::to_path_buf)
            .or_else(daemon_state_home);
        if let Some(home) = home_opt {
            if let Some(info) = probe_local_daemon_in(&home) {
                status.running = true;
                if status.device_id.is_none() && bosun_crypto::is_device_id(&info.machine_id) {
                    status.device_id = Some(info.machine_id);
                }
            }
            // Read-only owner-checked state.db fallback: detects stopped paired daemons and
            // already-published CLI daemons that predate pairedAccount/pairedRelay in local_status.
            if let Some(disk) = read_owner_daemon_state_readonly(&home) {
                if status.device_id.is_none() {
                    status.device_id = disk.device_id;
                }
                if status.paired_relay.is_none() && disk.paired_relay.is_some() {
                    status.paired_relay = disk.paired_relay;
                }
                if disk.paired || status.paired_relay.is_some() {
                    status.paired = true;
                }
                if status.account_id.is_none() && disk.account_id.is_some() {
                    status.account_id = disk.account_id;
                }
                if !status.paired && disk.local_mode {
                    status.local_mode = true;
                }
            }
        }
    }
    let _ = (socket_dir_override, bosun_home_override);
    status
}

/// The turns and terminals of the daemon, which its end would cut off. This comes from its files and processes,
/// so an earlier version tells it too, and before this app has caught up with it. None if it has no work.
#[cfg(unix)]
pub(crate) fn daemon_work(bosun_home: Option<&Path>) -> Option<LocalDaemonWork> {
    let home = bosun_home.map(Path::to_path_buf).or_else(daemon_state_home)?;
    let terminals = daemon_pid(&home).is_some_and(has_terminals);
    match open_turns(&home) {
        Ok(threads) => (terminals || !threads.is_empty()).then_some(LocalDaemonWork { threads, terminals }),
        Err(err) => {
            tracing::warn!(%err, "whether the daemon has open turns is unknown, so it is left alone");
            Some(LocalDaemonWork { threads: Vec::new(), terminals })
        }
    }
}

/// The threads with a turn. A message stays in delivery until its turn has ended.
#[cfg(unix)]
fn open_turns(home: &Path) -> rusqlite::Result<Vec<String>> {
    let queue = home.join("queue.sqlite");
    if !queue.exists() {
        return Ok(Vec::new());
    }
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = rusqlite::Connection::open_with_flags(&queue, flags)?;
    conn.busy_timeout(Duration::from_millis(500))?;
    conn.prepare("SELECT DISTINCT thread_id FROM message_queue WHERE status = 'delivering' ORDER BY thread_id")?
        .query_map([], |row| row.get(0))?
        .collect()
}

#[cfg(unix)]
fn daemon_pid(home: &Path) -> Option<u64> {
    let record: Value = serde_json::from_str(&read_owner_file(&home.join("bosund.pid"), 8192)?).ok()?;
    record["pid"].as_u64()
}

/// Whether the daemon ended without having been asked to. One that is stopped takes its record away first.
#[cfg(unix)]
pub(crate) fn daemon_was_killed(bosun_home: Option<&Path>) -> bool {
    let Some(pid) = bosun_home.map(Path::to_path_buf).or_else(daemon_state_home).and_then(|home| daemon_pid(&home)) else {
        return false;
    };
    let Some(pid) = libc::pid_t::try_from(pid).ok().filter(|pid| *pid > 1) else {
        return false;
    };
    // This app may have started it, and then it stays in the list of processes until it is waited for.
    let ended = unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) };
    if ended == pid {
        return true;
    }
    let signalled = unsafe { libc::kill(pid, 0) };
    signalled != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

/// Only what the daemon runs in a terminal has one. Its agents do not.
#[cfg(unix)]
fn has_terminals(daemon: u64) -> bool {
    let Ok(output) = Command::new("ps").args(["-A", "-o", "ppid=", "-o", "tty="]).stdin(Stdio::null()).output() else {
        return true;
    };
    lists_terminal_of(daemon, &String::from_utf8_lossy(&output.stdout))
}

#[cfg(unix)]
fn lists_terminal_of(daemon: u64, processes: &str) -> bool {
    processes.lines().any(|line| {
        let mut columns = line.split_whitespace();
        columns.next().and_then(|parent| parent.parse().ok()) == Some(daemon)
            && columns.next().is_some_and(|tty| !tty.starts_with('?') && tty != "-")
    })
}

#[cfg(unix)]
struct DiskDaemonState {
    device_id: Option<String>,
    account_id: Option<String>,
    paired: bool,
    paired_relay: Option<String>,
    local_mode: bool,
}

#[cfg(unix)]
fn read_owner_daemon_state_readonly(home: &Path) -> Option<DiskDaemonState> {
    let uid = unsafe { libc::getuid() };
    let home_meta = fs::symlink_metadata(home).ok()?;
    if !home_meta.is_dir() || home_meta.uid() != uid || (home_meta.mode() & 0o022) != 0 {
        return None;
    }

    let mut device_id: Option<String> = None;
    if let Some(key_json) = read_owner_file(&home.join("machine-key.json"), 16 * 1024)
        && let Ok(parsed) = serde_json::from_str::<Value>(&key_json)
    {
        let role_ok = parsed
            .get("role")
            .and_then(Value::as_str)
            .is_none_or(|role| role == "machine");
        let candidate = parsed
            .get("device")
            .and_then(Value::as_str)
            .filter(|id| bosun_crypto::is_device_id(id));
        let sign_ok = match parsed.get("sign") {
            Some(sign_val) => sign_val
                .as_str()
                .and_then(|s| bosun_crypto::from_b64u_fixed::<32>(s).ok())
                .is_some_and(|mut seed| {
                    let pk = bosun_crypto::ed25519_public_key(&seed);
                    seed.fill(0);
                    candidate == Some(bosun_crypto::device_id_of(&pk).as_str())
                }),
            None => true,
        };
        if role_ok && sign_ok {
            device_id = candidate.map(str::to_owned);
        }
    }

    let mut account_id: Option<String> = None;
    let mut paired_relay: Option<String> = None;
    let mut local_mode = false;
    let db_path = home.join("state.db");
    if let Ok(db_meta) = fs::symlink_metadata(&db_path)
        && db_meta.is_file()
        && db_meta.uid() == uid
        && (db_meta.mode() & 0o022) == 0
    {
        let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
        if let Ok(conn) = rusqlite::Connection::open_with_flags(&db_path, flags) {
            let _ = conn.busy_timeout(Duration::from_millis(250));
            if let Ok(mut stmt) = conn.prepare(
                "SELECT k, v FROM identity_state WHERE k IN ('account', 'pair_relay', 'local_mode')",
            ) && let Ok(rows) = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            }) {
                for row in rows.flatten() {
                    match row.0.as_str() {
                        "account" if bosun_crypto::is_account_id(&row.1) => {
                            account_id = Some(row.1);
                        }
                        "pair_relay" if !row.1.trim().is_empty() => {
                            paired_relay = Some(row.1);
                        }
                        "local_mode" if row.1 == "1" => {
                            local_mode = true;
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    if device_id.is_none() && account_id.is_none() && paired_relay.is_none() && !local_mode {
        return None;
    }
    let paired = paired_relay.is_some();
    Some(DiskDaemonState {
        device_id,
        account_id,
        paired,
        paired_relay,
        local_mode: !paired && local_mode,
    })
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
            .map_err(socket_error)?;
        let mut frame = Vec::with_capacity(text.len() + 1);
        frame.extend_from_slice(text.as_bytes());
        frame.push(b'\n');
        self.stream
            .write_all(&frame)
            .map_err(socket_error)
    }

    /// None if the daemon hung up.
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
                return Err(EditorError::NoAnswer);
            };
            if let Err(err) = self.stream.set_read_timeout(Some(remaining.max(Duration::from_millis(1)))) {
                match socket_error(err) {
                    // Reading does not wait then, and what the daemon sent before it hung up can still be read.
                    EditorError::HungUp => {}
                    err => return Err(err),
                }
            }
            let mut chunk = [0u8; 4096];
            match self.stream.read(&mut chunk) {
                Ok(0) => return Ok(None),
                Ok(n) => self.buffer.extend_from_slice(&chunk[..n]),
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => match socket_error(e) {
                    EditorError::HungUp => return Ok(None),
                    err => return Err(err),
                },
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

/// What a failed call on a connected socket says about the daemon at its other end.
#[cfg(unix)]
fn socket_error(err: std::io::Error) -> EditorError {
    match err.raw_os_error() {
        // macOS refuses to set a timeout on a socket whose other end is closed, with EINVAL.
        Some(libc::EPIPE | libc::ECONNRESET | libc::ENOTCONN | libc::ECONNABORTED | libc::EINVAL) => EditorError::HungUp,
        _ if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => EditorError::NoAnswer,
        _ => EditorError::Io(err.to_string()),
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
    String::from_utf8(read_owner(path, |length| length <= max_bytes)?).ok()
}

/// Reads a file of exactly `length` bytes that belongs to this user and that nobody else may write.
#[cfg(unix)]
pub(crate) fn read_owner_bytes(path: &Path, length: u64) -> Option<Vec<u8>> {
    read_owner(path, |actual| actual == length)
}

#[cfg(unix)]
fn read_owner(path: &Path, fits: impl Fn(u64) -> bool) -> Option<Vec<u8>> {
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
        || !fits(meta.len())
    {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(meta.len() + 1).read_to_end(&mut bytes).ok()?;
    fits(bytes.len() as u64).then_some(bytes)
}

#[cfg(not(unix))]
fn read_owner_file(_path: &Path, _max_bytes: u64) -> Option<String> {
    None
}

#[cfg(not(unix))]
pub(crate) fn read_owner_bytes(_path: &Path, _length: u64) -> Option<Vec<u8>> {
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
pub fn connect_verified_unix_stream(path: &Path) -> Result<(UnixStream, (u64, u64), u32), EditorError> {
    let uid = unsafe { libc::getuid() };
    let inode = validate_pair_socket_identity(path, uid)?;
    let socket = Socket::new(Domain::UNIX, Type::STREAM, None)
        .map_err(|_| EditorError::LocalPairUnavailable)?;
    let addr = SockAddr::unix(path).map_err(|_| EditorError::LocalPairUnavailable)?;
    socket
        .connect_timeout(&addr, Duration::from_secs(2))
        .map_err(|_| EditorError::LocalPairUnavailable)?;
    let stream = UnixStream::from(socket);
    match peer_uid(&stream) {
        Ok(peer) if peer == uid => {}
        // macOS no longer tells who the other end was once it has hung up.
        Err(err) => {
            return Err(match socket_error(err) {
                EditorError::HungUp => EditorError::HungUp,
                _ => EditorError::LocalPairUnavailable,
            });
        }
        Ok(_) => return Err(EditorError::LocalPairUnavailable),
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
fn peer_uid(stream: &UnixStream) -> std::io::Result<libc::uid_t> {
    #[cfg(target_os = "macos")]
    {
        let (mut peer_uid, mut peer_gid) = (0, 0);
        if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut peer_uid, &mut peer_gid) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(peer_uid)
    }
    #[cfg(target_os = "linux")]
    {
        socket_option::<libc::ucred>(stream, libc::SOL_SOCKET, libc::SO_PEERCRED)
            .filter(|peer| peer.pid > 0)
            .map(|peer| peer.uid)
            .ok_or_else(|| std::io::Error::other("no peer"))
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

/// Ends the daemon of `home` that gives no answer: as usual first, and by force when that does nothing. The
/// process that holds its socket is the one that its pid file names, so no other process can be meant.
#[cfg(unix)]
pub(crate) fn stop_silent_daemon(home: Option<&Path>) -> Result<(), EditorError> {
    let home = home.map(Path::to_path_buf).or_else(daemon_state_home).ok_or(EditorError::DaemonUnavailable)?;
    let pid = || {
        let record: Value = serde_json::from_str(&read_owner_file(&home.join("bosund.pid"), 8192)?).ok()?;
        let pid = libc::pid_t::try_from(record["pid"].as_u64()?).ok().filter(|pid| *pid > 1)?;
        connect_editor_socket(&home, pid).map(|_| pid)
    };
    let known = pid().ok_or(EditorError::DaemonUnavailable)?;
    for (signal, wait) in [(libc::SIGTERM, 10), (libc::SIGKILL, 5)] {
        if unsafe { libc::kill(known, signal) } != 0 {
            break;
        }
        let deadline = Instant::now() + Duration::from_secs(wait);
        while Instant::now() < deadline {
            // The service manager may have started the next one already.
            if pid() != Some(known) {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    }
    if pid() == Some(known) { Err(EditorError::DaemonUnavailable) } else { Ok(()) }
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::unix::net::UnixListener;

    #[test]
    fn a_daemon_that_hangs_up_refuses_this_app_and_is_not_silent() {
        let dir = tempfile::tempdir().unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let path = dir.path().join("local-relay.sock");
        let listener = UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        std::thread::spawn(move || {
            drop(listener.accept());
            // It may also read first.
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0u8; 8]);
            drop(stream);
            let (_quiet, _) = listener.accept().unwrap();
            std::thread::sleep(Duration::from_secs(4));
        });
        let look = || {
            let status = inspect_local_daemon(Some(dir.path()), Some(dir.path()));
            (status.running, status.refuses, status.silent, status.socket_path)
        };
        assert_eq!(look(), (true, true, false, None));
        assert_eq!(look(), (true, true, false, None));
        assert_eq!(look(), (false, false, true, None));
    }

    #[test]
    fn a_failed_call_on_a_socket_says_how_the_daemon_is() {
        let of = |code| socket_error(std::io::Error::from_raw_os_error(code));
        // 22 is what macOS says when the timeout of a socket is set after the other end closed it.
        for gone in [22, libc::EPIPE, libc::ECONNRESET, libc::ENOTCONN] {
            assert!(matches!(of(gone), EditorError::HungUp), "{gone}");
        }
        assert!(matches!(of(libc::EAGAIN), EditorError::NoAnswer));
        assert!(matches!(socket_error(ErrorKind::TimedOut.into()), EditorError::NoAnswer));
        for other in [libc::EIO, libc::EBADF, libc::EACCES] {
            assert!(matches!(of(other), EditorError::Io(_)), "{other}");
        }
    }

    #[test]
    fn a_line_that_came_before_the_daemon_hung_up_is_read() {
        let dir = tempfile::tempdir().unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let path = dir.path().join("local-relay.sock");
        let listener = UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let mut client = LocalPairClient::connect_path(&path, 1024).unwrap();
        let (mut stream, _) = listener.accept().unwrap();
        stream.write_all(b"last\n").unwrap();
        drop(stream);
        assert_eq!(client.recv_line(Duration::from_secs(2)).unwrap().as_deref(), Some("last"));
        assert_eq!(client.recv_line(Duration::from_secs(2)).unwrap(), None);
        assert!(matches!(client.send_line("{}"), Ok(()) | Err(EditorError::HungUp)));
    }

    #[test]
    fn a_killed_daemon_leaves_its_record_and_a_stopped_one_does_not() {
        let home = tempfile::tempdir().unwrap();
        assert!(!daemon_was_killed(Some(home.path())));
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let record = home.path().join("bosund.pid");
        fs::write(&record, json!({ "pid": child.id() }).to_string()).unwrap();
        fs::set_permissions(&record, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(!daemon_was_killed(Some(home.path())));
        child.kill().unwrap();
        // Nobody waited for it yet.
        std::thread::sleep(Duration::from_millis(300));
        assert!(daemon_was_killed(Some(home.path())));
        assert!(daemon_was_killed(Some(home.path())));
    }

    #[test]
    fn a_daemon_with_a_turn_or_a_terminal_has_work() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(daemon_work(Some(home.path())), None);
        let queue = rusqlite::Connection::open(home.path().join("queue.sqlite")).unwrap();
        queue
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE message_queue (thread_id TEXT, status TEXT);
                 INSERT INTO message_queue VALUES ('thr_done', 'delivered'), ('thr_next', 'queued');",
            )
            .unwrap();
        assert_eq!(daemon_work(Some(home.path())), None, "a message that waits is kept for the new daemon");
        queue.execute("INSERT INTO message_queue VALUES ('thr_now', 'delivering')", []).unwrap();
        let work = daemon_work(Some(home.path())).unwrap();
        assert_eq!((work.threads.as_slice(), work.terminals), (["thr_now".to_owned()].as_slice(), false));

        // Unknown counts as work.
        queue.execute("DROP TABLE message_queue", []).unwrap();
        assert!(daemon_work(Some(home.path())).is_some());

        let mac = "    1 ??      \n  501 ??      \n  501 ttys004 \n  900 ttys001 \n";
        assert!(lists_terminal_of(501, mac) && lists_terminal_of(900, mac));
        assert!(!lists_terminal_of(1, mac) && !lists_terminal_of(4, mac));
        assert!(!lists_terminal_of(7, "7 ?\n8 pts/0\n"));
    }

    #[test]
    fn an_app_in_a_place_that_goes_away_installs_no_service() {
        let cli = |app: &str| PathBuf::from(format!("{app}/Contents/Helpers/bosun"));
        assert!(is_misplaced(&cli("/private/var/folders/x/T/AppTranslocation/0A1B/d/Bosun.app")));
        assert!(!is_misplaced(&cli("/Applications/Bosun.app")));
        assert!(!is_misplaced(&cli("/Users/me/Applications/Bosun.app")));
        // An external disk can be written to.
        assert!(!is_misplaced(&cli("/Volumes/Work/Bosun.app")));
    }

    #[test]
    fn the_daemon_is_asked_about_importing_earlier_sessions() {
        let dir = env::temp_dir().join(format!("bosun_history_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(native_history_at(&dir, None).is_err());

        let path = dir.join("native-history.sock");
        let listener = UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let daemon = std::thread::spawn(move || {
            [
                json!({ "v": 0, "t": "native_history_status", "account": "acc", "device": "dev", "enabled": true }),
                json!({ "v": 0, "t": "native_history_error", "reason": "invalid" }),
            ]
            .map(|reply| {
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                BufReader::new(stream.try_clone().unwrap()).read_line(&mut line).unwrap();
                stream.write_all(format!("{reply}\n").as_bytes()).unwrap();
                serde_json::from_str::<Value>(&line).unwrap()
            })
        });
        let status = native_history_at(&dir, Some(("acc", "dev", true))).unwrap();
        assert_eq!(status, json!({ "account": "acc", "device": "dev", "enabled": true }));
        assert!(native_history_at(&dir, None).is_err());
        assert_eq!(
            daemon.join().unwrap(),
            [
                json!({ "v": 0, "t": "native_history_set", "account": "acc", "device": "dev", "enabled": true }),
                json!({ "v": 0, "t": "native_history_get" }),
            ]
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn what_the_daemon_is_asked_to_open() {
        let mut request = LocalOpenRequest {
            machine_id: "m".into(),
            editor: LocalOpener::VsCode,
            root: "/work".into(),
            path: "/work/a.rs".into(),
            line: None,
        };
        // The daemon refuses a line that is null.
        assert_eq!(
            serde_json::to_value(&request).unwrap(),
            json!({ "machineId": "m", "editor": "vscode", "root": "/work", "path": "/work/a.rs" })
        );
        request.editor = LocalOpener::Reveal;
        request.line = Some(3);
        let sent = serde_json::to_value(&request).unwrap();
        assert_eq!((&sent["editor"], &sent["line"]), (&json!("reveal"), &json!(3)));
    }

    #[test]
    fn the_custom_command_is_private_and_replaces_the_one_before() {
        let dir = tempfile::tempdir().unwrap();
        let command = |name: &str| vec![name.to_owned(), "--".into(), "{path}".into()];
        save_custom_editor_in(dir.path(), &command("/bin/one")).unwrap();
        save_custom_editor_in(dir.path(), &command("/bin/two")).unwrap();
        let file = dir.path().join(COMMAND_FILE);
        assert_eq!(read_owner_file(&file, COMMAND_MAX_BYTES).unwrap(), r#"["/bin/two","--","{path}"]"#);
        assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o600);
        assert!(save_custom_editor_in(dir.path(), &[]).is_err());
        assert!(save_custom_editor_in(&dir.path().join("missing"), &command("/bin/one")).is_err());
    }

    #[test]
    fn only_addresses_of_remote_projects_go_to_the_system() {
        for good in [
            "vscode://vscode-remote/ssh-remote+dev-vm/home/a/b.rs:1:1",
            "zed://ssh/dev-vm/home/a",
            "jetbrains-gateway://connect#type=ssh&host=dev-vm&projectPath=%2Fa",
        ] {
            assert!(is_remote_editor_address(good), "{good}");
        }
        for bad in ["https://example.com", "file:///etc/passwd", "vscode://extension/run", "zed://ssh/a b", "--help"] {
            assert!(!is_remote_editor_address(bad), "{bad}");
        }
    }
}
