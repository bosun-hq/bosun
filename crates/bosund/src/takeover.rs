//! Zero-prompt atomic local daemon takeover (`local-app-takeover`) and staging app service
//! (`staging-app-service`).
//!
//! Strictly implements the JSON stdin/stdout helper protocols expected by
//! `apps/client/ext/secure-store/src/staging_service.rs`, matching
//! `apps/bosund/src/local-takeover.ts` and `apps/bosund/src/staging-app-service.ts`.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use crate::config::{read_config, user_home, BosunPaths};
#[cfg(target_os = "macos")]
use crate::service::verify_macos_codesign;
use crate::service::{
    atomic_write_private, create_private_dir, current_process_identity, current_uid,
    existing_file_lock_held, is_account_id, is_device_id, is_hex_lowercase,
    is_valid_staging_relay, is_valid_team_id, launchctl_bootout, launchctl_bootstrap,
    launchctl_is_loaded, launchctl_kickstart, managed_footer, prepare_daemon_log, read_pid_record,
    read_process_uid, render_managed_launchd_plist, service_path, sha256_file_hex,
    signal_process, try_private_file_lock, uuid_v4, is_process_alive,
    AppReadyRecord, LaunchdJobStatus, LaunchdPlistSpec, ServicePlatform, STAGING_LAUNCHD_LABEL,
};
use crate::service_manager::xml_unescape;

pub const LOCAL_RELAY_SOCKET_NAME: &str = "local-relay.sock";
pub const HELPER_REPLY_MAX_BYTES: usize = 4096;
const DEFAULT_SOCKET_TIMEOUT: Duration = Duration::from_millis(800);
const DEFAULT_TERM_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_LOCK_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_READY_TIMEOUT: Duration = Duration::from_secs(12);
const DEFAULT_POLL_INTERVAL: Duration = Duration::from_millis(100);
const DEFAULT_STAGING_APP_READY_ATTEMPTS: usize = 40;
const DEFAULT_STAGING_APP_POLL_INTERVAL: Duration = Duration::from_millis(250);

// ---------------------------------------------------------------------------
// Shared location & manifest structs
// ---------------------------------------------------------------------------

/// Channel filesystem layout for bundled `Bosun Staging.app` Local Mode,
/// matching `bundledStagingLocations` in `apps/bosund/src/local-takeover.ts:142-147`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundledStagingLocations {
    pub staging_root: PathBuf,
    pub run_dir: PathBuf,
    pub socket_path: PathBuf,
    pub local_root: PathBuf,
    pub target_bin: PathBuf,
    pub manifest_path: PathBuf,
    pub data_dir: PathBuf,
    pub plist_path: PathBuf,
    pub label: String,
}

impl BundledStagingLocations {
    pub fn for_home(home: &Path) -> Self {
        let staging_root = home.join("Library/Application Support/Bosun Staging");
        let run_dir = staging_root.join("run");
        let socket_path = run_dir.join(LOCAL_RELAY_SOCKET_NAME);
        let local_root = staging_root.join("Local Mode");
        let target_bin = local_root.join("bosund");
        let manifest_path = local_root.join("local-daemon.json");
        let data_dir = local_root.join("state");
        let plist_path = home
            .join("Library/LaunchAgents")
            .join(format!("{STAGING_LAUNCHD_LABEL}.plist"));
        Self {
            staging_root,
            run_dir,
            socket_path,
            local_root,
            target_bin,
            manifest_path,
            data_dir,
            plist_path,
            label: STAGING_LAUNCHD_LABEL.to_owned(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTakeoverRequest {
    pub channel: String,
    pub commit: String,
    pub build: i64,
    pub sha256: String,
    pub relay: String,
    #[serde(default)]
    pub live: Option<String>,
    pub team_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveDaemonSpec {
    pub path: String,
    pub version: String,
    pub build: u64,
    pub commit: String,
    pub sha256: String,
    pub data_dir: String,
    pub socket_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    pub mode: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDaemonSpec {
    pub path: String,
    pub version: String,
    pub build: u64,
    pub commit: String,
    pub sha256: String,
    pub data_dir: String,
    pub socket_dir: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonManifest {
    pub v: u32,
    pub channel: String,
    pub generation: u64,
    pub instance_id: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<ActiveDaemonSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<PendingDaemonSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<ActiveDaemonSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub other_data_dirs: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalStatusProbe {
    pub device: String,
    pub version: String,
    pub build: u64,
    pub instance_id: String,
}

// ---------------------------------------------------------------------------
// Unix socket RPC probing (`local_status` / `local_shutdown`)
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn probe_local_relay_status_on_stream(
    mut stream: std::os::unix::net::UnixStream,
    timeout: Duration,
) -> Option<LocalStatusProbe> {
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    stream
        .write_all(b"{\"v\":0,\"t\":\"local_status\"}\n")
        .ok()?;
    let _ = stream.flush();

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let n = reader.read_line(&mut line).ok()?;
    if n == 0 || line.len() > 65_536 {
        return None;
    }
    let msg: Value = serde_json::from_str(&line).ok()?;
    if msg.get("t").and_then(Value::as_str) != Some("local_status_result") {
        return None;
    }
    let device = msg.get("device").and_then(Value::as_str)?.to_owned();
    if device.is_empty() {
        return None;
    }
    let version = msg
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or(crate::VERSION)
        .to_owned();
    let build = msg.get("build").and_then(Value::as_u64).unwrap_or(0);
    let instance_id = msg
        .get("daemonInstanceId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    Some(LocalStatusProbe {
        device,
        version,
        build,
        instance_id,
    })
}

#[cfg(unix)]
pub fn probe_local_relay_status(socket_path: &Path, timeout: Duration) -> Option<LocalStatusProbe> {
    let stream = std::os::unix::net::UnixStream::connect(socket_path).ok()?;
    probe_local_relay_status_on_stream(stream, timeout)
}

#[cfg(not(unix))]
pub fn probe_local_relay_status(
    _socket_path: &Path,
    _timeout: Duration,
) -> Option<LocalStatusProbe> {
    None
}

#[cfg(unix)]
fn send_local_relay_shutdown_on_stream(
    mut stream: std::os::unix::net::UnixStream,
    timeout: Duration,
) -> bool {
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    if stream
        .write_all(b"{\"v\":0,\"t\":\"local_shutdown\"}\n")
        .is_err()
    {
        return false;
    }
    let _ = stream.flush();
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let _ = reader.read_line(&mut line);
    true
}

#[cfg(unix)]
pub fn send_local_relay_shutdown(socket_path: &Path, timeout: Duration) -> bool {
    let Ok(stream) = std::os::unix::net::UnixStream::connect(socket_path) else {
        return false;
    };
    send_local_relay_shutdown_on_stream(stream, timeout)
}

#[cfg(not(unix))]
pub fn send_local_relay_shutdown(_socket_path: &Path, _timeout: Duration) -> bool {
    false
}

// ---------------------------------------------------------------------------
// Injectable host primitives for hermetic unit testing
// ---------------------------------------------------------------------------

pub struct TakeoverOps<'a> {
    pub uid: u32,
    pub home: PathBuf,
    pub exe: PathBuf,
    pub compiled_commit: Option<String>,
    pub ready_timeout: Duration,
    pub poll_interval: Duration,
    pub term_timeout: Duration,
    pub lock_wait_timeout: Duration,
    pub verify_codesign: Box<dyn Fn(&Path, &str, &str) -> bool + 'a>,
    pub probe_status: Box<dyn Fn(&Path) -> Option<LocalStatusProbe> + 'a>,
    pub send_shutdown: Box<dyn Fn(&Path) -> bool + 'a>,
    pub launchctl_status: Box<dyn Fn(u32, &str) -> Option<LaunchdJobStatus> + 'a>,
    pub launchctl_bootout: Box<dyn Fn(u32, &str, &Path) + 'a>,
    pub launchctl_bootstrap: Box<dyn Fn(u32, &str, &Path) -> Result<(), String> + 'a>,
    pub launchctl_kickstart: Box<dyn Fn(u32, &str) -> Result<(), String> + 'a>,
    pub process_identity: Box<dyn Fn(u32) -> Option<(String, String)> + 'a>,
    pub process_uid: Box<dyn Fn(u32) -> Option<u32> + 'a>,
    pub process_alive: Box<dyn Fn(u32) -> bool + 'a>,
    pub signal_pid: Box<dyn Fn(u32, i32) -> Result<(), i32> + 'a>,
}

impl TakeoverOps<'static> {
    pub fn real() -> Result<Self, &'static str> {
        let home = env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or("root_unsupported")?;
        let exe = env::current_exe()
            .and_then(|p| p.canonicalize())
            .map_err(|_| "build_mismatch")?;
        Ok(Self {
            uid: current_uid(),
            home,
            exe,
            compiled_commit: crate::BUILD_COMMIT.map(str::to_owned),
            ready_timeout: DEFAULT_READY_TIMEOUT,
            poll_interval: DEFAULT_POLL_INTERVAL,
            term_timeout: DEFAULT_TERM_TIMEOUT,
            lock_wait_timeout: DEFAULT_LOCK_WAIT_TIMEOUT,
            verify_codesign: Box::new(|bin, id, team| {
                #[cfg(target_os = "macos")]
                {
                    verify_macos_codesign(bin, id, team)
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = (bin, id, team);
                    true
                }
            }),
            probe_status: Box::new(|sock| probe_local_relay_status(sock, DEFAULT_SOCKET_TIMEOUT)),
            send_shutdown: Box::new(|sock| send_local_relay_shutdown(sock, DEFAULT_SOCKET_TIMEOUT)),
            launchctl_status: Box::new(launchctl_is_loaded),
            launchctl_bootout: Box::new(launchctl_bootout),
            launchctl_bootstrap: Box::new(|uid, label, plist| {
                launchctl_bootstrap(uid, label, plist).map_err(|e| e.to_string())
            }),
            launchctl_kickstart: Box::new(|uid, label| {
                launchctl_kickstart(uid, label).map_err(|e| e.to_string())
            }),
            process_identity: Box::new(current_process_identity),
            process_uid: Box::new(read_process_uid),
            process_alive: Box::new(is_process_alive),
            signal_pid: Box::new(signal_process),
        })
    }
}

fn failed_reply(reason: &str) -> Value {
    json!({
        "channel": "staging",
        "state": "failed",
        "reason": reason,
        "otherDataDirs": []
    })
}

fn disabled_reply() -> Value {
    json!({
        "channel": "staging",
        "state": "disabled",
        "otherDataDirs": []
    })
}

fn read_manifest(path: &Path) -> Result<Option<LocalDaemonManifest>, &'static str> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("foreign_installation"),
    };
    if !meta.is_file() || meta.len() > 32_768 {
        return Err("foreign_installation");
    }
    let text = fs::read_to_string(path).map_err(|_| "foreign_installation")?;
    let parsed: LocalDaemonManifest =
        serde_json::from_str(&text).map_err(|_| "foreign_installation")?;
    if parsed.v != 1 || parsed.channel != "staging" || parsed.instance_id.is_empty() {
        return Err("foreign_installation");
    }
    Ok(Some(parsed))
}

fn write_manifest(path: &Path, manifest: &LocalDaemonManifest) -> Result<(), &'static str> {
    let mut text = serde_json::to_string_pretty(manifest).map_err(|_| "local_daemon_copy_failed")?;
    text.push('\n');
    atomic_write_private(path, text.as_bytes(), 0o600).map_err(|_| "local_daemon_copy_failed")
}

fn copy_binary_atomic(
    source: &Path,
    target: &Path,
    local_root: &Path,
    expected_sha256: &str,
) -> Result<(), &'static str> {
    let swap_dir = local_root.join(format!(".swap-{}", &uuid_v4()[..8]));
    create_private_dir(&swap_dir).map_err(|_| "local_daemon_copy_failed")?;
    let staged = swap_dir.join("bosund");

    let result = (|| -> Result<(), &'static str> {
        fs::copy(source, &staged).map_err(|_| "local_daemon_copy_failed")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&staged, fs::Permissions::from_mode(0o700))
                .map_err(|_| "local_daemon_copy_failed")?;
        }
        let digest = sha256_file_hex(&staged).map_err(|_| "local_daemon_copy_failed")?;
        if digest != expected_sha256 {
            return Err("build_mismatch");
        }
        fs::rename(&staged, target).map_err(|_| "local_daemon_copy_failed")?;
        Ok(())
    })();

    let _ = fs::remove_dir_all(&swap_dir);
    result
}

/// Whether Bosun wrote this LaunchAgent. The first releases wrote theirs without an ownership footer.
fn is_own_plist(text: &str, team_id: &str, ops: &TakeoverOps<'_>) -> bool {
    let body_end = text.strip_suffix('\n').and_then(|t| t.rfind('\n')).map_or(0, |at| at + 1);
    let (body, footer) = text.split_at(body_end);
    let legacy = !["BOSUN_STAGING_APP_MANAGED", "BOSUN_LOCAL_INSTANCE_ID"].iter().any(|key| text.contains(key));
    let program = text
        .split_once("<key>ProgramArguments</key>")
        .and_then(|(_, rest)| rest.split_once("<string>")?.1.split_once("</string>"))
        .map(|(program, _)| xml_unescape(program));
    (legacy || footer == managed_footer(ServicePlatform::Launchd, body))
        && program.is_some_and(|program| (ops.verify_codesign)(Path::new(&program), STAGING_LAUNCHD_LABEL, team_id))
}

struct TakeoverBackup {
    dir: PathBuf,
    prev_bin: Option<PathBuf>,
    prev_plist: Option<PathBuf>,
}

impl TakeoverBackup {
    fn create(local_root: &Path, target_bin: &Path, plist_path: &Path) -> Result<Self, &'static str> {
        let dir = local_root.join(format!(".pre-takeover-{}", &uuid_v4()[..6]));
        create_private_dir(&dir).map_err(|_| "local_daemon_copy_failed")?;

        let prev_bin = if target_bin.is_file() {
            let dst = dir.join("bosund");
            if fs::copy(target_bin, &dst).is_err() {
                let _ = fs::remove_dir_all(&dir);
                return Err("local_daemon_copy_failed");
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&dst, fs::Permissions::from_mode(0o700));
            }
            Some(dst)
        } else {
            None
        };

        let prev_plist = if plist_path.is_file() {
            let dst = dir.join("LaunchAgent.plist");
            match fs::read(plist_path) {
                Ok(bytes) => {
                    if atomic_write_private(&dst, &bytes, 0o600).is_err() {
                        let _ = fs::remove_dir_all(&dir);
                        return Err("local_daemon_copy_failed");
                    }
                    Some(dst)
                }
                Err(_) => {
                    let _ = fs::remove_dir_all(&dir);
                    return Err("local_daemon_copy_failed");
                }
            }
        } else {
            None
        };

        Ok(Self {
            dir,
            prev_bin,
            prev_plist,
        })
    }

    fn has_prior(&self) -> bool {
        self.prev_bin.is_some() || self.prev_plist.is_some()
    }

    fn cleanup(&self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn prune_old_takeover_backups(local_root: &Path) {
    let Ok(entries) = fs::read_dir(local_root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with(".pre-takeover-") && entry.path().is_dir() {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn stop_verified_pid(
    pid_file: &Path,
    known_hashes: &HashSet<String>,
    team_id: &str,
    ops: &TakeoverOps<'_>,
) -> bool {
    let Some(rec) = read_pid_record(pid_file) else {
        let _ = fs::remove_file(pid_file);
        return false;
    };

    if !(ops.process_alive)(rec.pid) {
        let _ = fs::remove_file(pid_file);
        return false;
    }

    if (ops.process_uid)(rec.pid) != Some(ops.uid) {
        return false;
    }

    let Some((live_exe, live_started)) = (ops.process_identity)(rec.pid) else {
        return false;
    };
    if live_exe != rec.exe || live_started != rec.started_at {
        // PID was reused by a different process since pidfile was written; NEVER signal it.
        return false;
    }

    let exe_path = Path::new(&live_exe);
    let verified_bin = sha256_file_hex(exe_path)
        .ok()
        .is_some_and(|digest| known_hashes.contains(&digest))
        || (ops.verify_codesign)(exe_path, STAGING_LAUNCHD_LABEL, team_id);
    if !verified_bin {
        return false;
    }

    let still_same = || {
        (ops.process_uid)(rec.pid) == Some(ops.uid)
            && (ops.process_identity)(rec.pid)
                .is_some_and(|(e, s)| e == rec.exe && s == rec.started_at)
    };

    let _ = (ops.signal_pid)(rec.pid, libc::SIGTERM);
    let deadline = Instant::now() + ops.term_timeout;
    while Instant::now() < deadline {
        if !(ops.process_alive)(rec.pid) || !still_same() {
            let _ = fs::remove_file(pid_file);
            return true;
        }
        thread::sleep(Duration::from_millis(50).min(deadline.saturating_duration_since(Instant::now())));
    }

    if (ops.process_alive)(rec.pid) && still_same() {
        let _ = (ops.signal_pid)(rec.pid, libc::SIGKILL);
        let kill_deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < kill_deadline && (ops.process_alive)(rec.pid) {
            thread::sleep(Duration::from_millis(25));
        }
    }

    let _ = fs::remove_file(pid_file);
    true
}

/// CLI entrypoint for `bosund local-app-takeover`.
///
/// Reads a single JSON request on stdin and returns the exact structured JSON reply expected
/// by `apps/client/ext/secure-store/src/staging_service.rs` (always <= 4096 bytes).
pub fn run_local_app_takeover(stdin_json: &str) -> Value {
    let ops = match TakeoverOps::real() {
        Ok(ops) => ops,
        Err(reason) => return failed_reply(reason),
    };
    run_local_app_takeover_with_ops(stdin_json, &ops)
}

/// Core local-app-takeover engine with injectable OS callbacks for hermetic testing.
pub fn run_local_app_takeover_with_ops(stdin_json: &str, ops: &TakeoverOps<'_>) -> Value {
    if ops.uid == 0 || !ops.home.is_absolute() {
        return failed_reply("root_unsupported");
    }

    let req: LocalTakeoverRequest = match serde_json::from_str(stdin_json) {
        Ok(r) => r,
        Err(_) => return failed_reply("build_mismatch"),
    };

    if req.channel != "staging"
        || !is_hex_lowercase(&req.commit, 40)
        || req.build < 1
        || !is_hex_lowercase(&req.sha256, 64)
        || is_valid_staging_relay(&req.relay, req.live.as_deref()).is_err()
    {
        return failed_reply("build_mismatch");
    }
    let build_u64 = req.build as u64;

    if let Some(ref compiled) = ops.compiled_commit {
        if req.commit != *compiled {
            return failed_reply("build_mismatch");
        }
    }

    if !is_valid_team_id(&req.team_id) {
        return failed_reply("signature_invalid");
    }

    let current_digest = match sha256_file_hex(&ops.exe) {
        Ok(d) => d,
        Err(_) => return failed_reply("build_mismatch"),
    };
    if current_digest != req.sha256 {
        return failed_reply("build_mismatch");
    }

    if !(ops.verify_codesign)(&ops.exe, STAGING_LAUNCHD_LABEL, &req.team_id) {
        return failed_reply("signature_invalid");
    }

    let mut loc = BundledStagingLocations::for_home(&ops.home);
    // Data of an account that is signed in there stays as it is.
    let mut other_data_dirs = Vec::new();
    let Ok(config) = read_config(&BosunPaths::new(&loc.data_dir)) else {
        return failed_reply("state_unreadable");
    };
    if config.is_some_and(|config| config.account_id.is_some()) {
        other_data_dirs.push(json!({ "path": loc.data_dir, "reason": "other_account" }));
        loc.data_dir = loc.local_root.join("identities/local");
    }
    if create_private_dir(&loc.staging_root).is_err()
        || create_private_dir(&loc.run_dir).is_err()
        || create_private_dir(&loc.local_root).is_err()
    {
        return failed_reply("local_daemon_copy_failed");
    }

    let _operator_lock = match try_private_file_lock(&loc.staging_root.join(".operator.lock")) {
        Ok(Some(guard)) => guard,
        Ok(None) => return failed_reply("operation_in_progress"),
        Err(_) => return failed_reply("foreign_installation"),
    };

    let prev_manifest = match read_manifest(&loc.manifest_path) {
        Ok(m) => m,
        Err(reason) => return failed_reply(reason),
    };

    if prev_manifest
        .as_ref()
        .and_then(|m| m.disabled)
        == Some(true)
    {
        return disabled_reply();
    }

    // 1. Probe existing local-relay.sock for newer version or exact reusable daemon.
    let live_probe = (ops.probe_status)(&loc.socket_path);
    if let Some(ref live) = live_probe {
        let is_switching = prev_manifest
            .as_ref()
            .is_some_and(|m| m.phase == "switching");
        if !is_switching {
            if live.build > build_u64 {
                return json!({
                    "channel": "staging",
                    "state": "newer_version_running",
                    "activeVersion": live.version,
                    "activeBuild": live.build,
                    "activeInstanceId": live.instance_id
                });
            }
            if let Some(ref m) = prev_manifest {
                if let Some(ref active) = m.active {
                    let target_matches = sha256_file_hex(&loc.target_bin)
                        .ok()
                        .as_deref()
                        == Some(req.sha256.as_str());
                    if active.sha256 == req.sha256
                        && Path::new(&active.data_dir) == loc.data_dir
                        && active.build == build_u64
                        && target_matches
                        && live.instance_id == m.instance_id
                    {
                        return json!({
                            "channel": "staging",
                            "state": "ready",
                            "instanceId": m.instance_id,
                            "generation": m.generation,
                            "version": crate::VERSION,
                            "build": build_u64,
                            "device": live.device,
                            "dataDir": active.data_dir,
                            "socketPath": loc.socket_path.to_string_lossy(),
                            "mode": "launchd",
                            "reused": true,
                            "tookOver": false,
                            "otherDataDirs": other_data_dirs
                        });
                    }
                }
            }
        }
    }

    // 2. Check launchd disabled override & current loaded state.
    let job_status = match (ops.launchctl_status)(ops.uid, &loc.label) {
        Some(st) => st,
        None => return failed_reply("service_manager_unavailable"),
    };
    if job_status.disabled {
        return disabled_reply();
    }
    let was_loaded = job_status.loaded;
    let own = match fs::read_to_string(&loc.plist_path) {
        Ok(text) => is_own_plist(&text, &req.team_id, ops),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound && !was_loaded,
    };
    if !own {
        return failed_reply("foreign_installation");
    }

    // 3. Save pre-takeover backup of previous target_bin & plist_path for atomic rollback.
    let backup = match TakeoverBackup::create(&loc.local_root, &loc.target_bin, &loc.plist_path) {
        Ok(b) => b,
        Err(reason) => return failed_reply(reason),
    };

    let mut took_over = was_loaded || live_probe.is_some() || backup.has_prior();

    // 4. Gracefully shut down old daemon, boot out LaunchAgent, and stop any verified old PID.
    if live_probe.is_some() || loc.socket_path.exists() {
        if (ops.send_shutdown)(&loc.socket_path) {
            took_over = true;
        }
    }
    (ops.launchctl_bootout)(ops.uid, &loc.label, &loc.plist_path);

    let mut known_hashes = HashSet::new();
    known_hashes.insert(req.sha256.clone());
    if let Some(ref m) = prev_manifest {
        if let Some(ref a) = m.active {
            known_hashes.insert(a.sha256.clone());
        }
        if let Some(ref p) = m.previous {
            known_hashes.insert(p.sha256.clone());
        }
    }
    if stop_verified_pid(&loc.data_dir.join("bosund.pid"), &known_hashes, &req.team_id, ops) {
        took_over = true;
    }

    let daemon_lock_path = loc.data_dir.join(".daemon.lock");
    let lock_deadline = Instant::now() + ops.lock_wait_timeout;
    while existing_file_lock_held(&daemon_lock_path) {
        if Instant::now() >= lock_deadline {
            return rollback_takeover(
                &loc,
                &backup,
                prev_manifest.as_ref(),
                was_loaded,
                "local_daemon_state_locked",
                ops,
            );
        }
        thread::sleep(Duration::from_millis(50));
    }

    if loc.socket_path.exists() && (ops.probe_status)(&loc.socket_path).is_none() {
        let _ = fs::remove_file(&loc.socket_path);
    }

    // 5. Atomically swap target binary (`chmod 0700` + sha256 verification).
    if let Err(reason) = copy_binary_atomic(&ops.exe, &loc.target_bin, &loc.local_root, &req.sha256)
    {
        return rollback_takeover(&loc, &backup, prev_manifest.as_ref(), was_loaded, reason, ops);
    }

    // 6. Prepare state directories, switching manifest, and LaunchAgent plist.
    let data_paths = BosunPaths::new(&loc.data_dir);
    if prepare_daemon_log(&data_paths).is_err() {
        return rollback_takeover(
            &loc,
            &backup,
            prev_manifest.as_ref(),
            was_loaded,
            "local_daemon_copy_failed",
            ops,
        );
    }

    let instance_id = uuid_v4();
    let generation = prev_manifest.as_ref().map(|m| m.generation).unwrap_or(0) + 1;
    let target_bin_str = loc.target_bin.to_string_lossy().into_owned();
    let data_dir_str = loc.data_dir.to_string_lossy().into_owned();
    let run_dir_str = loc.run_dir.to_string_lossy().into_owned();

    let switching_manifest = LocalDaemonManifest {
        v: 1,
        channel: "staging".to_owned(),
        generation,
        instance_id: instance_id.clone(),
        phase: "switching".to_owned(),
        disabled: Some(false),
        active: None,
        pending: Some(PendingDaemonSpec {
            path: target_bin_str.clone(),
            version: crate::VERSION.to_owned(),
            build: build_u64,
            commit: req.commit.clone(),
            sha256: req.sha256.clone(),
            data_dir: data_dir_str.clone(),
            socket_dir: run_dir_str.clone(),
        }),
        previous: prev_manifest.as_ref().and_then(|m| m.active.clone()),
        other_data_dirs: other_data_dirs.clone(),
    };
    if let Err(reason) = write_manifest(&loc.manifest_path, &switching_manifest) {
        return rollback_takeover(&loc, &backup, prev_manifest.as_ref(), was_loaded, reason, ops);
    }

    let mut plist_spec = LaunchdPlistSpec::new(
        &loc.label,
        vec![target_bin_str.clone(), "daemon".to_owned()],
        &ops.home,
        &loc.data_dir,
        &data_paths.daemon_log,
    );
    plist_spec.path_env = Some(service_path(&ops.home));
    plist_spec.staging_local = true;
    plist_spec.staging_app_managed = false;
    plist_spec.relay_url = Some(req.relay.clone());
    plist_spec.live_relay_url = req.live.clone();
    plist_spec.local_socket_dir = Some(loc.run_dir.clone());
    plist_spec.local_instance_id = Some(instance_id.clone());
    plist_spec.local_generation = Some(generation);
    plist_spec.local_build_number = Some(build_u64);

    if let Some(parent) = loc.plist_path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return rollback_takeover(
                &loc,
                &backup,
                prev_manifest.as_ref(),
                was_loaded,
                "bootstrap_failed",
                ops,
            );
        }
    }
    let plist_xml = render_managed_launchd_plist(&plist_spec);
    if atomic_write_private(&loc.plist_path, plist_xml.as_bytes(), 0o600).is_err() {
        return rollback_takeover(
            &loc,
            &backup,
            prev_manifest.as_ref(),
            was_loaded,
            "bootstrap_failed",
            ops,
        );
    }

    // 7. Bootstrap via launchd (kickstarting if loaded but not running yet).
    if (ops.launchctl_bootstrap)(ops.uid, &loc.label, &loc.plist_path).is_err() {
        return rollback_takeover(
            &loc,
            &backup,
            prev_manifest.as_ref(),
            was_loaded,
            "bootstrap_failed",
            ops,
        );
    }
    if let Some(st) = (ops.launchctl_status)(ops.uid, &loc.label) {
        if st.loaded && !st.running {
            let _ = (ops.launchctl_kickstart)(ops.uid, &loc.label);
        }
    }

    // 8. Poll local-relay.sock every 100ms up to 12s until daemonInstanceId matches.
    let deadline = Instant::now() + ops.ready_timeout;
    let mut ready_probe: Option<LocalStatusProbe> = None;
    loop {
        if let Some(probe) = (ops.probe_status)(&loc.socket_path) {
            if probe.instance_id == instance_id {
                ready_probe = Some(probe);
                break;
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        thread::sleep(ops.poll_interval.min(remaining));
    }

    let Some(probe) = ready_probe else {
        return rollback_takeover(
            &loc,
            &backup,
            prev_manifest.as_ref(),
            was_loaded,
            "local_daemon_readiness_timeout",
            ops,
        );
    };

    // 9. Commit idle manifest, clean up backup, and emit bounded JSON reply.
    let committed = LocalDaemonManifest {
        v: 1,
        channel: "staging".to_owned(),
        generation,
        instance_id: instance_id.clone(),
        phase: "idle".to_owned(),
        disabled: Some(false),
        active: Some(ActiveDaemonSpec {
            path: target_bin_str,
            version: crate::VERSION.to_owned(),
            build: build_u64,
            commit: req.commit,
            sha256: req.sha256,
            data_dir: data_dir_str.clone(),
            socket_dir: run_dir_str,
            pid: None,
            started_at: None,
            mode: "launchd".to_owned(),
        }),
        pending: None,
        previous: None,
        other_data_dirs: other_data_dirs.clone(),
    };
    let _ = write_manifest(&loc.manifest_path, &committed);
    backup.cleanup();
    prune_old_takeover_backups(&loc.local_root);

    json!({
        "channel": "staging",
        "state": "ready",
        "instanceId": instance_id,
        "generation": generation,
        "version": crate::VERSION,
        "build": build_u64,
        "device": probe.device,
        "dataDir": data_dir_str,
        "socketPath": loc.socket_path.to_string_lossy(),
        "mode": "launchd",
        "reused": false,
        "tookOver": took_over,
        "otherDataDirs": other_data_dirs
    })
}

fn rollback_takeover(
    loc: &BundledStagingLocations,
    backup: &TakeoverBackup,
    prev_manifest: Option<&LocalDaemonManifest>,
    was_loaded: bool,
    failure_reason: &str,
    ops: &TakeoverOps<'_>,
) -> Value {
    (ops.launchctl_bootout)(ops.uid, &loc.label, &loc.plist_path);

    if !backup.has_prior() {
        let _ = fs::remove_file(&loc.plist_path);
        if let Ok(Some(mut m)) = read_manifest(&loc.manifest_path) {
            m.phase = "idle".to_owned();
            m.pending = None;
            let _ = write_manifest(&loc.manifest_path, &m);
        }
        backup.cleanup();
        return failed_reply(failure_reason);
    }

    let restored = (|| -> Result<(), ()> {
        if let Some(ref prev_bin) = backup.prev_bin {
            fs::copy(prev_bin, &loc.target_bin).map_err(|_| ())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&loc.target_bin, fs::Permissions::from_mode(0o700))
                    .map_err(|_| ())?;
            }
        } else {
            let _ = fs::remove_file(&loc.target_bin);
        }

        if let Some(ref prev_plist) = backup.prev_plist {
            let bytes = fs::read(prev_plist).map_err(|_| ())?;
            atomic_write_private(&loc.plist_path, &bytes, 0o600).map_err(|_| ())?;
        } else {
            let _ = fs::remove_file(&loc.plist_path);
        }

        if let Some(prev) = prev_manifest {
            let _ = write_manifest(&loc.manifest_path, prev);
        }

        if was_loaded && backup.prev_plist.is_some() {
            (ops.launchctl_bootstrap)(ops.uid, &loc.label, &loc.plist_path).map_err(|_| ())?;
        }
        Ok(())
    })();

    if restored.is_err() {
        // Retain backup directory on disk if rollback itself fails.
        return failed_reply("rollback_failed");
    }

    backup.cleanup();
    let restored_version = prev_manifest
        .and_then(|m| m.active.as_ref())
        .map(|a| a.version.clone());
    match restored_version {
        Some(ver) => json!({
            "channel": "staging",
            "state": "rolled_back",
            "reason": failure_reason,
            "restoredVersion": ver,
            "otherDataDirs": []
        }),
        None => json!({
            "channel": "staging",
            "state": "rolled_back",
            "reason": failure_reason,
            "otherDataDirs": []
        }),
    }
}

// ---------------------------------------------------------------------------
// Staging App Service (`bosund staging-app-service`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagingAppServiceRequest {
    pub action: String,
    pub account: String,
    pub relay: String,
    #[serde(default)]
    pub live: Option<String>,
    pub commit: String,
    pub build: i64,
    pub sha256: String,
    #[serde(default)]
    pub restart: bool,
    #[serde(default)]
    pub downgrade: bool,
    #[serde(default)]
    pub team_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StagingInstalledRelease {
    commit: String,
    build: u64,
    sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StagingAppManifest {
    account: String,
    relay: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    live: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    legacy: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    current: Option<StagingInstalledRelease>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending: Option<StagingInstalledRelease>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    uninstalling: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    uninstalled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    broken: Option<bool>,
}

struct StagingAppLocations {
    root: PathBuf,
    bin: PathBuf,
    manifest: PathBuf,
    state_dir: PathBuf,
    plist_path: PathBuf,
    label: String,
}

impl StagingAppLocations {
    fn for_home(home: &Path, legacy: bool) -> Self {
        let root = home.join("Library/Application Support/Bosun Staging");
        let bin = root.join("bosund");
        let manifest = root.join("installation.json");
        let state_dir = home.join(if legacy {
            ".bosun-staging"
        } else {
            ".bosun-staging-app"
        });
        let plist_path = home
            .join("Library/LaunchAgents")
            .join(format!("{STAGING_LAUNCHD_LABEL}.plist"));
        Self {
            root,
            bin,
            manifest,
            state_dir,
            plist_path,
            label: STAGING_LAUNCHD_LABEL.to_owned(),
        }
    }
}

pub struct StagingAppOps<'a> {
    pub uid: u32,
    pub home: PathBuf,
    pub exe: PathBuf,
    pub compiled_commit: Option<String>,
    pub ready_attempts: usize,
    pub poll_interval: Duration,
    pub verify_codesign: Box<dyn Fn(&Path, &str, &str) -> bool + 'a>,
    pub launchctl_status: Box<dyn Fn(u32, &str) -> Option<LaunchdJobStatus> + 'a>,
    pub launchctl_bootout: Box<dyn Fn(u32, &str, &Path) + 'a>,
    pub launchctl_bootstrap: Box<dyn Fn(u32, &str, &Path) -> Result<(), String> + 'a>,
    pub process_identity: Box<dyn Fn(u32) -> Option<(String, String)> + 'a>,
}

impl StagingAppOps<'static> {
    pub fn real() -> Result<Self, String> {
        let home = user_home();
        if !home.is_absolute() {
            return Err("unsupported".into());
        }
        let exe = env::current_exe()
            .and_then(|p| p.canonicalize())
            .map_err(|_| "build_mismatch".to_owned())?;
        Ok(Self {
            uid: current_uid(),
            home,
            exe,
            compiled_commit: crate::BUILD_COMMIT.map(str::to_owned),
            ready_attempts: DEFAULT_STAGING_APP_READY_ATTEMPTS,
            poll_interval: DEFAULT_STAGING_APP_POLL_INTERVAL,
            verify_codesign: Box::new(|bin, id, team| {
                #[cfg(target_os = "macos")]
                {
                    verify_macos_codesign(bin, id, team)
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = (bin, id, team);
                    true
                }
            }),
            launchctl_status: Box::new(launchctl_is_loaded),
            launchctl_bootout: Box::new(launchctl_bootout),
            launchctl_bootstrap: Box::new(|uid, label, plist| {
                launchctl_bootstrap(uid, label, plist).map_err(|e| e.to_string())
            }),
            process_identity: Box::new(current_process_identity),
        })
    }
}

fn read_staging_manifest(path: &Path) -> Result<Option<StagingAppManifest>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("foreign_installation".into()),
    };
    if !meta.is_file() || meta.len() > 8192 {
        return Err("foreign_installation".into());
    }
    let text = fs::read_to_string(path).map_err(|_| "foreign_installation".to_owned())?;
    let parsed: StagingAppManifest =
        serde_json::from_str(&text).map_err(|_| "foreign_installation".to_owned())?;
    if !is_account_id(&parsed.account)
        || is_valid_staging_relay(&parsed.relay, parsed.live.as_deref()).is_err()
    {
        return Err("foreign_installation".into());
    }
    Ok(Some(parsed))
}

fn write_staging_manifest(path: &Path, manifest: &StagingAppManifest) -> Result<(), String> {
    let json = serde_json::to_string(manifest).map_err(|_| "unavailable".to_owned())?;
    atomic_write_private(path, json.as_bytes(), 0o600).map_err(|_| "unavailable".to_owned())
}

fn is_state_paired_to(state_dir: &Path, account: &str) -> bool {
    let paths = BosunPaths::new(state_dir);
    read_config(&paths)
        .ok()
        .flatten()
        .and_then(|c| c.account_id)
        .as_deref()
        == Some(account)
}

fn evaluate_staging_status(
    loc: &StagingAppLocations,
    manifest: &StagingAppManifest,
    expected_commit: Option<&str>,
    account: &str,
    ops: &StagingAppOps<'_>,
) -> Result<Value, String> {
    if manifest.broken == Some(true) {
        return Ok(json!({ "state": "broken" }));
    }
    if manifest.uninstalling == Some(true) {
        return Ok(json!({ "state": "starting" }));
    }
    if !loc.plist_path.is_file() {
        return Ok(json!({ "state": "not_installed" }));
    }
    let job = (ops.launchctl_status)(ops.uid, &loc.label)
        .ok_or_else(|| "service_manager_unavailable".to_owned())?;
    if job.disabled && !job.running {
        return Err("background_items_disabled".into());
    }
    if !job.running {
        return Ok(json!({ "state": "starting" }));
    }
    let ready_path = loc.state_dir.join("app-ready.json");
    let Ok(ready_raw) = fs::read_to_string(&ready_path) else {
        return Ok(json!({ "state": "starting" }));
    };
    let Ok(ready) = serde_json::from_str::<AppReadyRecord>(&ready_raw) else {
        return Ok(json!({ "state": "starting" }));
    };
    let Some(pid_rec) = read_pid_record(&loc.state_dir.join("bosund.pid")) else {
        return Ok(json!({ "state": "starting" }));
    };
    let live_id = (ops.process_identity)(pid_rec.pid);
    let bin_str = loc.bin.to_string_lossy();
    let pid_matches = live_id
        .is_some_and(|(exe, started)| exe == pid_rec.exe && started == pid_rec.started_at)
        && job.pid == Some(pid_rec.pid)
        && pid_rec.nonce == ready.nonce
        && pid_rec.exe == bin_str
        && is_device_id(&ready.device);

    if !pid_matches {
        return Ok(json!({ "state": "starting" }));
    }
    if expected_commit.is_some_and(|c| ready.commit != c) || manifest.pending.is_some() {
        return Ok(json!({ "state": "restart_pending" }));
    }
    let paired = is_state_paired_to(&loc.state_dir, account);
    Ok(json!({
        "state": "ready",
        "device": ready.device,
        "paired": paired
    }))
}

/// CLI entrypoint for `bosund staging-app-service`.
///
/// Supports `action: "status" | "install" | "update" | "uninstall"` matching
/// `apps/bosund/src/staging-app-service.ts` and `apps/client/ext/secure-store/src/staging_service.rs`.
pub fn run_staging_app_service(stdin_json: &str) -> Result<Value, String> {
    let ops = StagingAppOps::real()?;
    run_staging_app_service_with_ops(stdin_json, &ops)
}

/// Core staging-app-service handler with injectable OS callbacks for hermetic testing.
pub fn run_staging_app_service_with_ops(
    stdin_json: &str,
    ops: &StagingAppOps<'_>,
) -> Result<Value, String> {
    if ops.uid == 0 || !ops.home.is_absolute() {
        return Err("unsupported".into());
    }

    let req: StagingAppServiceRequest =
        serde_json::from_str(stdin_json).map_err(|_| "invalid_request".to_owned())?;
    if !matches!(req.action.as_str(), "status" | "install" | "update" | "uninstall")
        || !is_account_id(&req.account)
    {
        return Err("invalid_request".into());
    }
    if !is_hex_lowercase(&req.commit, 40)
        || req.build < 1
        || !is_hex_lowercase(&req.sha256, 64)
        || is_valid_staging_relay(&req.relay, req.live.as_deref()).is_err()
    {
        return Err("build_mismatch".into());
    }
    if let Some(ref compiled) = ops.compiled_commit {
        if req.commit != *compiled {
            return Err("build_mismatch".into());
        }
    }
    let build_u64 = req.build as u64;

    let base_loc = StagingAppLocations::for_home(&ops.home, false);
    let existing = read_staging_manifest(&base_loc.manifest)?;
    let loc = StagingAppLocations::for_home(
        &ops.home,
        existing.as_ref().and_then(|m| m.legacy) == Some(true),
    );

    if let Some(ref saved) = existing {
        if saved.account != req.account || saved.relay != req.relay || saved.live != req.live {
            return Err("account_mismatch".into());
        }
    }

    if req.action == "status" {
        let Some(ref saved) = existing else {
            return Ok(json!({ "state": "not_installed" }));
        };
        if saved.uninstalled == Some(true) {
            return Ok(json!({ "state": "not_installed" }));
        }
        let expected_commit = saved.current.as_ref().map(|c| c.commit.as_str());
        return evaluate_staging_status(&loc, saved, expected_commit, &req.account, ops);
    }

    create_private_dir(&loc.root).map_err(|_| "unavailable".to_owned())?;
    let _lock = match try_private_file_lock(&loc.root.join(".operator.lock")) {
        Ok(Some(g)) => g,
        Ok(None) => return Err("operation_in_progress".into()),
        Err(_) => return Err("foreign_installation".into()),
    };

    if req.action == "uninstall" {
        let Some(mut saved) = existing else {
            return Ok(json!({ "state": "not_installed" }));
        };
        if saved.uninstalled == Some(true) {
            return Ok(json!({ "state": "not_installed" }));
        }
        saved.uninstalling = Some(true);
        write_staging_manifest(&loc.manifest, &saved)?;
        (ops.launchctl_bootout)(ops.uid, &loc.label, &loc.plist_path);
        let _ = fs::remove_file(&loc.plist_path);
        let _ = fs::remove_file(&loc.bin);
        let uninstalled = StagingAppManifest {
            account: saved.account,
            relay: saved.relay,
            live: saved.live,
            legacy: saved.legacy,
            current: saved.current,
            pending: None,
            uninstalling: None,
            uninstalled: Some(true),
            broken: None,
        };
        write_staging_manifest(&loc.manifest, &uninstalled)?;
        return Ok(json!({ "state": "not_installed" }));
    }

    // `install` or `update`
    if req.action == "update" {
        let Some(ref saved) = existing else {
            return Ok(json!({ "state": "not_installed" }));
        };
        if saved.uninstalled == Some(true) || !loc.plist_path.is_file() {
            return Ok(json!({ "state": "not_installed" }));
        }
        if saved.broken == Some(true) {
            return Ok(json!({ "state": "broken" }));
        }
    }

    let current_digest = sha256_file_hex(&ops.exe).map_err(|_| "build_mismatch".to_owned())?;
    if current_digest != req.sha256 {
        return Err("build_mismatch".into());
    }
    if let Some(ref team_id) = req.team_id {
        if !is_valid_team_id(team_id)
            || !(ops.verify_codesign)(&ops.exe, STAGING_LAUNCHD_LABEL, team_id)
        {
            return Err("signature_invalid".into());
        }
    }

    let job = (ops.launchctl_status)(ops.uid, &loc.label)
        .ok_or_else(|| "service_manager_unavailable".to_owned())?;
    if job.disabled {
        return Err("background_items_disabled".into());
    }

    if !req.downgrade {
        if let Some(ref saved) = existing {
            for rel in [saved.current.as_ref(), saved.pending.as_ref()]
                .into_iter()
                .flatten()
            {
                if build_u64 < rel.build || (build_u64 == rel.build && req.commit != rel.commit) {
                    return Err("downgrade_refused".into());
                }
            }
        }
    }

    let candidate = StagingInstalledRelease {
        commit: req.commit.clone(),
        build: build_u64,
        sha256: req.sha256.clone(),
    };

    let current_bin_digest = sha256_file_hex(&loc.bin).ok();
    let needs_release = current_bin_digest.as_deref() != Some(req.sha256.as_str());
    let upgrades_current = req.action == "update"
        && existing
            .as_ref()
            .and_then(|m| m.current.as_ref())
            .is_some_and(|c| build_u64 > c.build);

    if req.action == "update" && job.loaded && !req.restart && !(upgrades_current && needs_release)
    {
        if let Some(mut saved) = existing {
            if needs_release {
                saved.pending = Some(candidate);
                write_staging_manifest(&loc.manifest, &saved)?;
                return Ok(json!({ "state": "restart_pending" }));
            }
            let expected = saved.current.as_ref().map(|c| c.commit.as_str());
            return evaluate_staging_status(&loc, &saved, expected, &req.account, ops);
        }
    }

    // Perform install/update activation.
    (ops.launchctl_bootout)(ops.uid, &loc.label, &loc.plist_path);
    copy_binary_atomic(&ops.exe, &loc.bin, &loc.root, &req.sha256).map_err(str::to_owned)?;

    let state_paths = BosunPaths::new(&loc.state_dir);
    prepare_daemon_log(&state_paths).map_err(|_| "unavailable".to_owned())?;

    let mut plist_spec = LaunchdPlistSpec::new(
        &loc.label,
        vec![loc.bin.to_string_lossy().into_owned(), "daemon".to_owned()],
        &ops.home,
        &loc.state_dir,
        &state_paths.daemon_log,
    );
    plist_spec.path_env = Some(service_path(&ops.home));
    plist_spec.staging_local = true;
    plist_spec.staging_app_managed = true;
    plist_spec.relay_url = Some(req.relay.clone());
    plist_spec.live_relay_url = req.live.clone();

    if let Some(parent) = loc.plist_path.parent() {
        fs::create_dir_all(parent).map_err(|_| "bootstrap_failed".to_owned())?;
    }
    let plist_xml = render_managed_launchd_plist(&plist_spec);
    atomic_write_private(&loc.plist_path, plist_xml.as_bytes(), 0o600)
        .map_err(|_| "bootstrap_failed".to_owned())?;

    let activating_manifest = StagingAppManifest {
        account: req.account.clone(),
        relay: req.relay.clone(),
        live: req.live.clone(),
        legacy: existing.as_ref().and_then(|m| m.legacy),
        current: existing.as_ref().and_then(|m| m.current.clone()),
        pending: Some(candidate.clone()),
        uninstalling: None,
        uninstalled: None,
        broken: None,
    };
    write_staging_manifest(&loc.manifest, &activating_manifest)?;

    (ops.launchctl_bootstrap)(ops.uid, &loc.label, &loc.plist_path)
        .map_err(|_| "bootstrap_failed".to_owned())?;

    let committed = StagingAppManifest {
        account: req.account.clone(),
        relay: req.relay.clone(),
        live: req.live.clone(),
        legacy: existing.as_ref().and_then(|m| m.legacy),
        current: Some(candidate.clone()),
        pending: None,
        uninstalling: None,
        uninstalled: None,
        broken: None,
    };

    for attempt in 0..ops.ready_attempts.max(1) {
        let status = evaluate_staging_status(
            &loc,
            &committed,
            Some(&candidate.commit),
            &req.account,
            ops,
        )?;
        if status.get("state").and_then(Value::as_str) == Some("ready") {
            write_staging_manifest(&loc.manifest, &committed)?;
            return Ok(status);
        }
        if attempt + 1 < ops.ready_attempts {
            thread::sleep(ops.poll_interval);
        }
    }

    Err("startup_timeout".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::{write_app_ready, PidRecord};
    use std::cell::RefCell;
    use std::rc::Rc;
    use tempfile::tempdir;

    fn make_dummy_binary(dir: &Path, name: &str, content: &[u8]) -> (PathBuf, String) {
        let path = dir.join(name);
        fs::write(&path, content).unwrap();
        let digest = sha256_file_hex(&path).unwrap();
        (path, digest)
    }

    fn base_request(commit: &str, build: i64, sha256: &str) -> String {
        json!({
            "channel": "staging",
            "commit": commit,
            "build": build,
            "sha256": sha256,
            "relay": "wss://staging.example.test/ws",
            "live": "wss://staging.example.test:8443",
            "teamId": "ABCDE12345"
        })
        .to_string()
    }

    fn test_ops<'a>(
        home: &Path,
        exe: &Path,
        commit: Option<&str>,
    ) -> TakeoverOps<'a> {
        TakeoverOps {
            uid: 501,
            home: home.to_path_buf(),
            exe: exe.to_path_buf(),
            compiled_commit: commit.map(str::to_owned),
            ready_timeout: Duration::from_millis(300),
            poll_interval: Duration::from_millis(10),
            term_timeout: Duration::from_millis(100),
            lock_wait_timeout: Duration::from_millis(100),
            verify_codesign: Box::new(|_, _, _| true),
            probe_status: Box::new(|_| None),
            send_shutdown: Box::new(|_| false),
            launchctl_status: Box::new(|_, _| {
                Some(LaunchdJobStatus {
                    loaded: false,
                    running: false,
                    pid: None,
                    disabled: false,
                    state: "not loaded".into(),
                })
            }),
            launchctl_bootout: Box::new(|_, _, _| {}),
            launchctl_bootstrap: Box::new(|_, _, _| Ok(())),
            launchctl_kickstart: Box::new(|_, _| Ok(())),
            process_identity: Box::new(|_| None),
            process_uid: Box::new(|_| Some(501)),
            process_alive: Box::new(|_| false),
            signal_pid: Box::new(|_, _| Ok(())),
        }
    }

    #[test]
    fn takeover_rejects_root_bad_build_commit_sha256_and_invalid_signature() {
        let dir = tempdir().unwrap();
        let (exe, digest) = make_dummy_binary(dir.path(), "bosund-src", b"binary-v1");
        let commit = "a".repeat(40);

        // Root rejected
        let mut ops = test_ops(dir.path(), &exe, Some(&commit));
        ops.uid = 0;
        let res = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
        assert_eq!(res["channel"], "staging");
        assert_eq!(res["state"], "failed");
        assert_eq!(res["reason"], "root_unsupported");

        // Commit mismatch against compiled BUILD_COMMIT
        let ops = test_ops(dir.path(), &exe, Some(&"f".repeat(40)));
        let res = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
        assert_eq!(res["state"], "failed");
        assert_eq!(res["reason"], "build_mismatch");

        // SHA-256 mismatch
        let ops = test_ops(dir.path(), &exe, Some(&commit));
        let res = run_local_app_takeover_with_ops(&base_request(&commit, 8, &"0".repeat(64)), &ops);
        assert_eq!(res["state"], "failed");
        assert_eq!(res["reason"], "build_mismatch");

        // Codesign failure
        let mut ops = test_ops(dir.path(), &exe, Some(&commit));
        ops.verify_codesign = Box::new(|_, _, _| false);
        let res = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
        assert_eq!(res["state"], "failed");
        assert_eq!(res["reason"], "signature_invalid");
    }

    #[test]
    fn takeover_fresh_install_writes_plist_manifest_and_returns_compact_ready_json() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let (exe, digest) = make_dummy_binary(dir.path(), "bosund-v8", b"native-bosund-build-8");
        let commit = "a".repeat(40);
        let loc = BundledStagingLocations::for_home(&home);

        let bootstrapped = Rc::new(RefCell::new(false));
        let bootstrapped_b = Rc::clone(&bootstrapped);
        let manifest_path_for_probe = loc.manifest_path.clone();

        let mut ops = test_ops(&home, &exe, Some(&commit));
        ops.launchctl_bootstrap = Box::new(move |uid, label, plist| {
            assert_eq!(uid, 501);
            assert_eq!(label, STAGING_LAUNCHD_LABEL);
            assert!(plist.is_file());
            *bootstrapped_b.borrow_mut() = true;
            Ok(())
        });
        let bootstrapped_p = Rc::clone(&bootstrapped);
        ops.probe_status = Box::new(move |_| {
            if !*bootstrapped_p.borrow() {
                return None;
            }
            let m = read_manifest(&manifest_path_for_probe).ok()??;
            Some(LocalStatusProbe {
                device: "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
                version: crate::VERSION.into(),
                build: 8,
                instance_id: m.instance_id,
            })
        });

        let reply = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
        let serialized = serde_json::to_string(&reply).unwrap();
        assert!(serialized.len() <= HELPER_REPLY_MAX_BYTES);
        assert_eq!(reply["channel"], "staging");
        assert_eq!(reply["state"], "ready");
        assert_eq!(reply["generation"], 1);
        assert_eq!(reply["build"], 8);
        assert_eq!(reply["device"], "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa");
        assert_eq!(reply["mode"], "launchd");
        assert_eq!(reply["reused"], false);
        assert_eq!(reply["tookOver"], false);

        // Verify target binary was copied atomically and matches sha256.
        assert_eq!(sha256_file_hex(&loc.target_bin).unwrap(), digest);
        // Verify plist contents.
        let plist = fs::read_to_string(&loc.plist_path).unwrap();
        assert!(plist.contains("<string>dev.bosun.bosund.staging</string>"));
        assert!(plist.contains("<key>BOSUN_STAGING_LOCAL</key>\n    <string>1</string>"));
        assert!(plist.contains("<key>BOSUN_RELAY_URL</key>\n    <string>wss://staging.example.test/ws</string>"));
        assert!(plist.contains("<key>BOSUN_LIVE_RELAY_URL</key>\n    <string>wss://staging.example.test:8443</string>"));
        assert!(plist.contains("<key>BOSUN_LOCAL_BUILD_NUMBER</key>\n    <string>8</string>"));
        assert!(plist.contains("<key>BOSUN_LOCAL_GENERATION</key>\n    <string>1</string>"));

        // Verify committed manifest.
        let committed = read_manifest(&loc.manifest_path).unwrap().unwrap();
        assert_eq!(committed.phase, "idle");
        assert_eq!(committed.generation, 1);
        assert_eq!(committed.active.unwrap().sha256, digest);
    }

    #[test]
    fn takeover_reuses_identical_healthy_daemon_and_respects_newer_or_disabled() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let (exe, digest) = make_dummy_binary(dir.path(), "bosund-v8", b"native-bosund-build-8");
        let commit = "a".repeat(40);
        let loc = BundledStagingLocations::for_home(&home);
        create_private_dir(&loc.local_root).unwrap();
        fs::copy(&exe, &loc.target_bin).unwrap();

        let existing = LocalDaemonManifest {
            v: 1,
            channel: "staging".into(),
            generation: 3,
            instance_id: "inst-reuse-1".into(),
            phase: "idle".into(),
            disabled: Some(false),
            active: Some(ActiveDaemonSpec {
                path: loc.target_bin.to_string_lossy().into_owned(),
                version: crate::VERSION.into(),
                build: 8,
                commit: commit.clone(),
                sha256: digest.clone(),
                data_dir: loc.data_dir.to_string_lossy().into_owned(),
                socket_dir: loc.run_dir.to_string_lossy().into_owned(),
                pid: None,
                started_at: None,
                mode: "launchd".into(),
            }),
            pending: None,
            previous: None,
            other_data_dirs: Vec::new(),
        };
        write_manifest(&loc.manifest_path, &existing).unwrap();

        // Exact match -> reused: true, tookOver: false (launchctl_bootstrap must NOT be called).
        let mut ops = test_ops(&home, &exe, Some(&commit));
        ops.probe_status = Box::new(|_| {
            Some(LocalStatusProbe {
                device: "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb".into(),
                version: crate::VERSION.into(),
                build: 8,
                instance_id: "inst-reuse-1".into(),
            })
        });
        ops.launchctl_bootstrap = Box::new(|_, _, _| panic!("should not bootstrap when reused"));
        let res = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
        assert_eq!(res["state"], "ready");
        assert_eq!(res["reused"], true);
        assert_eq!(res["tookOver"], false);
        assert_eq!(res["generation"], 3);

        // Newer version running -> newer_version_running.
        let mut ops = test_ops(&home, &exe, Some(&commit));
        ops.probe_status = Box::new(|_| {
            Some(LocalStatusProbe {
                device: "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb".into(),
                version: "9.9.9".into(),
                build: 99,
                instance_id: "inst-newer".into(),
            })
        });
        let res = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
        assert_eq!(res["state"], "newer_version_running");
        assert_eq!(res["activeBuild"], 99);

        // Disabled via manifest -> disabled.
        let mut disabled_manifest = existing.clone();
        disabled_manifest.disabled = Some(true);
        write_manifest(&loc.manifest_path, &disabled_manifest).unwrap();
        let ops = test_ops(&home, &exe, Some(&commit));
        let res = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
        assert_eq!(res["state"], "disabled");

        // Disabled via launchctl print-disabled -> disabled.
        write_manifest(&loc.manifest_path, &existing).unwrap();
        let mut ops = test_ops(&home, &exe, Some(&commit));
        ops.launchctl_status = Box::new(|_, _| {
            Some(LaunchdJobStatus {
                loaded: false,
                running: false,
                pid: None,
                disabled: true,
                state: "not loaded".into(),
            })
        });
        let res = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
        assert_eq!(res["state"], "disabled");
    }

    #[test]
    fn takeover_rolls_back_previous_binary_and_plist_on_readiness_timeout() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let (new_exe, new_digest) = make_dummy_binary(dir.path(), "bosund-v9", b"broken-new-build-9");
        let commit = "b".repeat(40);
        let loc = BundledStagingLocations::for_home(&home);
        create_private_dir(&loc.local_root).unwrap();
        fs::create_dir_all(loc.plist_path.parent().unwrap()).unwrap();

        let old_bytes = b"working-old-build-7";
        fs::write(&loc.target_bin, old_bytes).unwrap();
        let old_digest = sha256_file_hex(&loc.target_bin).unwrap();
        let old_plist = own_plist(&loc);
        fs::write(&loc.plist_path, &old_plist).unwrap();

        let prev_manifest = LocalDaemonManifest {
            v: 1,
            channel: "staging".into(),
            generation: 2,
            instance_id: "inst-old".into(),
            phase: "idle".into(),
            disabled: Some(false),
            active: Some(ActiveDaemonSpec {
                path: loc.target_bin.to_string_lossy().into_owned(),
                version: "0.1.3".into(),
                build: 7,
                commit: "1".repeat(40),
                sha256: old_digest.clone(),
                data_dir: loc.data_dir.to_string_lossy().into_owned(),
                socket_dir: loc.run_dir.to_string_lossy().into_owned(),
                pid: None,
                started_at: None,
                mode: "launchd".into(),
            }),
            pending: None,
            previous: None,
            other_data_dirs: Vec::new(),
        };
        write_manifest(&loc.manifest_path, &prev_manifest).unwrap();

        let bootstrap_calls = Rc::new(RefCell::new(0usize));
        let bootstrap_calls_c = Rc::clone(&bootstrap_calls);

        let mut ops = test_ops(&home, &new_exe, Some(&commit));
        ops.ready_timeout = Duration::from_millis(40);
        ops.launchctl_status = Box::new(|_, _| {
            Some(LaunchdJobStatus {
                loaded: true,
                running: true,
                pid: Some(777),
                disabled: false,
                state: "running".into(),
            })
        });
        ops.launchctl_bootstrap = Box::new(move |_, _, _| {
            *bootstrap_calls_c.borrow_mut() += 1;
            Ok(())
        });

        let res = run_local_app_takeover_with_ops(&base_request(&commit, 9, &new_digest), &ops);
        assert_eq!(res["channel"], "staging");
        assert_eq!(res["state"], "rolled_back");
        assert_eq!(res["reason"], "local_daemon_readiness_timeout");
        assert_eq!(res["restoredVersion"], "0.1.3");
        // Bootstrapped twice: once for the new failing build, once to restore the old job.
        assert_eq!(*bootstrap_calls.borrow(), 2);
        // Old binary and plist restored identically!
        assert_eq!(fs::read(&loc.target_bin).unwrap(), old_bytes);
        assert_eq!(fs::read_to_string(&loc.plist_path).unwrap(), old_plist);
    }

    fn own_plist(loc: &BundledStagingLocations) -> String {
        let command = vec![loc.target_bin.to_string_lossy().into_owned(), "daemon".to_owned()];
        let mut spec = LaunchdPlistSpec::new(&loc.label, command, "/Users/someone", &loc.data_dir, "/tmp/log");
        spec.staging_local = true;
        spec.local_instance_id = Some("inst-old".into());
        render_managed_launchd_plist(&spec)
    }

    #[test]
    fn takeover_leaves_a_foreign_launch_agent_alone() {
        let dir = tempdir().unwrap();
        let (exe, digest) = make_dummy_binary(dir.path(), "bosund-v8", b"native-bosund-build-8");
        let commit = "a".repeat(40);
        let loc = BundledStagingLocations::for_home(dir.path());
        fs::create_dir_all(loc.plist_path.parent().unwrap()).unwrap();
        let edited = own_plist(&loc).replace("inst-old", "inst-new");
        for (text, signed) in [("<plist/>\n", true), (edited.as_str(), true), (own_plist(&loc).as_str(), false)] {
            fs::write(&loc.plist_path, text).unwrap();
            let mut ops = test_ops(dir.path(), &exe, Some(&commit));
            ops.verify_codesign = Box::new(|bin, _, _| signed || bin == exe);
            ops.launchctl_bootout = Box::new(|_, _, _| panic!("must not stop a foreign job"));
            ops.send_shutdown = Box::new(|_| panic!("must not stop a foreign job"));
            let reply = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
            assert_eq!((&reply["state"], &reply["reason"]), (&json!("failed"), &json!("foreign_installation")));
            assert_eq!(fs::read_to_string(&loc.plist_path).unwrap(), text);
        }
    }

    #[test]
    fn takeover_leaves_the_data_of_an_account_alone() {
        let dir = tempdir().unwrap();
        let (exe, digest) = make_dummy_binary(dir.path(), "bosund-v8", b"native-bosund-build-8");
        let commit = "a".repeat(40);
        let loc = BundledStagingLocations::for_home(dir.path());
        create_private_dir(&loc.data_dir).unwrap();
        let account = format!("acc_{}", "a".repeat(26));
        let config = json!({ "version": 1, "machineName": "mac", "accountId": account, "relay": null,
            "device": { "id": format!("dev_{}", "a".repeat(26)), "placeholder": false } });
        fs::write(loc.data_dir.join("config.json"), config.to_string()).unwrap();
        let mut ops = test_ops(dir.path(), &exe, Some(&commit));
        ops.probe_status = Box::new(|_| {
            let instance_id = read_manifest(&loc.manifest_path).ok()??.instance_id;
            Some(LocalStatusProbe { device: "dev_a".into(), version: "1".into(), build: 1, instance_id })
        });
        let reply = run_local_app_takeover_with_ops(&base_request(&commit, 8, &digest), &ops);
        assert_eq!(reply["state"], "ready");
        assert_eq!(reply["dataDir"], json!(loc.local_root.join("identities/local")));
        assert_eq!(reply["otherDataDirs"], json!([{ "path": loc.data_dir, "reason": "other_account" }]));
    }

    #[test]
    fn takeover_never_signals_pid_reused_process() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let (exe, digest) = make_dummy_binary(dir.path(), "bosund-v9", b"new-bin");
        let commit = "c".repeat(40);
        let loc = BundledStagingLocations::for_home(&home);
        create_private_dir(&loc.data_dir).unwrap();

        let stale_rec = PidRecord {
            pid: 9999,
            exe: "/old/bosund".into(),
            started_at: "Mon Jan 1 00:00:00 2026".into(),
            nonce: "old-nonce".into(),
        };
        fs::write(
            loc.data_dir.join("bosund.pid"),
            serde_json::to_string(&stale_rec).unwrap(),
        )
        .unwrap();

        let signalled = Rc::new(RefCell::new(false));
        let signalled_c = Rc::clone(&signalled);
        let mut ops = test_ops(&home, &exe, Some(&commit));
        ops.ready_timeout = Duration::from_millis(20);
        ops.process_alive = Box::new(|pid| pid == 9999);
        ops.process_identity = Box::new(|_| Some(("/usr/bin/other-app".into(), "Tue Jan 2 00:00:00 2026".into())));
        ops.signal_pid = Box::new(move |_, _| {
            *signalled_c.borrow_mut() = true;
            Ok(())
        });

        let _ = run_local_app_takeover_with_ops(&base_request(&commit, 9, &digest), &ops);
        assert!(!*signalled.borrow(), "PID-reused process must never be signalled");
    }

    #[test]
    fn staging_app_service_supports_status_install_update_and_uninstall() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let (exe_v1, digest_v1) = make_dummy_binary(dir.path(), "bosund-app-v1", b"app-v1");
        let commit_v1 = "1".repeat(40);
        let account = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let device = "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb";

        let req_json = |action: &str, commit: &str, build: i64, sha: &str| {
            json!({
                "action": action,
                "account": account,
                "relay": "wss://staging.example.test/ws",
                "commit": commit,
                "build": build,
                "sha256": sha,
                "restart": false,
                "downgrade": false,
                "teamId": "ABCDE12345"
            })
            .to_string()
        };

        let loc = StagingAppLocations::for_home(&home, false);
        let running = Rc::new(RefCell::new(false));

        // 1. Initial status -> not_installed
        let mut ops = StagingAppOps {
            uid: 501,
            home: home.clone(),
            exe: exe_v1.clone(),
            compiled_commit: Some(commit_v1.clone()),
            ready_attempts: 5,
            poll_interval: Duration::from_millis(5),
            verify_codesign: Box::new(|_, _, _| true),
            launchctl_status: Box::new({
                let running = Rc::clone(&running);
                move |_, _| {
                    let is_run = *running.borrow();
                    Some(LaunchdJobStatus {
                        loaded: is_run,
                        running: is_run,
                        pid: if is_run { Some(4321) } else { None },
                        disabled: false,
                        state: if is_run { "running".into() } else { "not loaded".into() },
                    })
                }
            }),
            launchctl_bootout: Box::new({
                let running = Rc::clone(&running);
                move |_, _, _| {
                    *running.borrow_mut() = false;
                }
            }),
            launchctl_bootstrap: Box::new({
                let running = Rc::clone(&running);
                let state_dir = loc.state_dir.clone();
                let bin = loc.bin.clone();
                let commit_v1 = commit_v1.clone();
                move |_, _, _| {
                    *running.borrow_mut() = true;
                    let nonce = "nonce-v1";
                    let pid_rec = PidRecord {
                        pid: 4321,
                        exe: bin.to_string_lossy().into_owned(),
                        started_at: "Sun Dec 13 08:00:00 2026".into(),
                        nonce: nonce.into(),
                    };
                    create_private_dir(&state_dir).unwrap();
                    fs::write(
                        state_dir.join("bosund.pid"),
                        serde_json::to_string(&pid_rec).unwrap(),
                    )
                    .unwrap();
                    write_app_ready(&state_dir, &commit_v1, nonce, device).unwrap();
                    Ok(())
                }
            }),
            process_identity: Box::new({
                let bin = loc.bin.clone();
                move |pid| {
                    if pid == 4321 {
                        Some((bin.to_string_lossy().into_owned(), "Sun Dec 13 08:00:00 2026".into()))
                    } else {
                        None
                    }
                }
            }),
        };

        let st = run_staging_app_service_with_ops(&req_json("status", &commit_v1, 10, &digest_v1), &ops).unwrap();
        assert_eq!(st["state"], "not_installed");

        // 2. Install -> ready
        let installed = run_staging_app_service_with_ops(&req_json("install", &commit_v1, 10, &digest_v1), &ops).unwrap();
        assert_eq!(installed["state"], "ready");
        assert_eq!(installed["device"], device);
        assert_eq!(installed["paired"], false);

        // 3. Status after install -> ready
        let st = run_staging_app_service_with_ops(&req_json("status", &commit_v1, 10, &digest_v1), &ops).unwrap();
        assert_eq!(st["state"], "ready");

        // 4. Uninstall -> not_installed
        let un = run_staging_app_service_with_ops(&req_json("uninstall", &commit_v1, 10, &digest_v1), &ops).unwrap();
        assert_eq!(un["state"], "not_installed");
        assert!(!loc.plist_path.exists());
        assert!(!loc.bin.exists());

        // 5. Downgrade check when already installed at build 10
        ops.exe = exe_v1.clone();
        let _ = run_staging_app_service_with_ops(&req_json("install", &commit_v1, 10, &digest_v1), &ops).unwrap();
        let downgrade_err = run_staging_app_service_with_ops(&req_json("update", &commit_v1, 9, &digest_v1), &ops);
        assert_eq!(downgrade_err, Err("downgrade_refused".into()));

        // 6. Same-build different-binary update with restart=false -> restart_pending
        let (exe_v1b, digest_v1b) = make_dummy_binary(dir.path(), "bosund-app-v1b", b"app-v1-rebuilt");
        ops.exe = exe_v1b;
        let pending = run_staging_app_service_with_ops(&req_json("update", &commit_v1, 10, &digest_v1b), &ops).unwrap();
        assert_eq!(pending["state"], "restart_pending");
    }

    #[test]
    fn takeover_stops_verified_old_bosund_pid_with_sigterm() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let (old_exe, old_digest) = make_dummy_binary(dir.path(), "bosund-old", b"old-bosund");
        let (new_exe, new_digest) = make_dummy_binary(dir.path(), "bosund-new", b"new-bosund");
        let commit = "d".repeat(40);
        let loc = BundledStagingLocations::for_home(&home);
        create_private_dir(&loc.local_root).unwrap();
        create_private_dir(&loc.data_dir).unwrap();

        let prev_manifest = LocalDaemonManifest {
            v: 1,
            channel: "staging".into(),
            generation: 1,
            instance_id: "inst-1".into(),
            phase: "idle".into(),
            disabled: Some(false),
            active: Some(ActiveDaemonSpec {
                path: old_exe.to_string_lossy().into_owned(),
                version: "0.1.3".into(),
                build: 5,
                commit: "0".repeat(40),
                sha256: old_digest,
                data_dir: loc.data_dir.to_string_lossy().into_owned(),
                socket_dir: loc.run_dir.to_string_lossy().into_owned(),
                pid: Some(5555),
                started_at: Some("Sun Dec 13 08:00:00 2026".into()),
                mode: "launchd".into(),
            }),
            pending: None,
            previous: None,
            other_data_dirs: Vec::new(),
        };
        write_manifest(&loc.manifest_path, &prev_manifest).unwrap();

        let pid_rec = PidRecord {
            pid: 5555,
            exe: old_exe.to_string_lossy().into_owned(),
            started_at: "Sun Dec 13 08:00:00 2026".into(),
            nonce: "nonce-old".into(),
        };
        fs::write(
            loc.data_dir.join("bosund.pid"),
            serde_json::to_string(&pid_rec).unwrap(),
        )
        .unwrap();

        let alive = Rc::new(RefCell::new(true));
        let signals = Rc::new(RefCell::new(Vec::<(u32, i32)>::new()));
        let bootstrapped = Rc::new(RefCell::new(false));

        let mut ops = test_ops(&home, &new_exe, Some(&commit));
        ops.process_alive = Box::new({
            let alive = Rc::clone(&alive);
            move |pid| pid == 5555 && *alive.borrow()
        });
        ops.process_identity = Box::new({
            let old_exe = old_exe.clone();
            move |pid| {
                if pid == 5555 {
                    Some((
                        old_exe.to_string_lossy().into_owned(),
                        "Sun Dec 13 08:00:00 2026".into(),
                    ))
                } else {
                    None
                }
            }
        });
        ops.signal_pid = Box::new({
            let alive = Rc::clone(&alive);
            let signals = Rc::clone(&signals);
            move |pid, sig| {
                signals.borrow_mut().push((pid, sig));
                if sig == libc::SIGTERM {
                    *alive.borrow_mut() = false;
                }
                Ok(())
            }
        });
        ops.launchctl_bootstrap = Box::new({
            let bootstrapped = Rc::clone(&bootstrapped);
            move |_, _, _| {
                *bootstrapped.borrow_mut() = true;
                Ok(())
            }
        });
        ops.probe_status = Box::new({
            let bootstrapped = Rc::clone(&bootstrapped);
            let manifest_path = loc.manifest_path.clone();
            move |_| {
                if !*bootstrapped.borrow() {
                    return None;
                }
                let m = read_manifest(&manifest_path).ok()??;
                Some(LocalStatusProbe {
                    device: "dev_cccccccccccccccccccccccccc".into(),
                    version: crate::VERSION.into(),
                    build: 6,
                    instance_id: m.instance_id,
                })
            }
        });

        let res = run_local_app_takeover_with_ops(&base_request(&commit, 6, &new_digest), &ops);
        assert_eq!(res["state"], "ready");
        assert_eq!(res["tookOver"], true);
        assert_eq!(res["generation"], 2);
        assert_eq!(*signals.borrow(), vec![(5555, libc::SIGTERM)]);
        assert!(!loc.data_dir.join("bosund.pid").exists());
    }

    #[cfg(unix)]
    #[test]
    fn unix_socket_probe_and_shutdown_roundtrip() {
        use std::os::unix::net::{UnixListener, UnixStream};

        let handle_one = |mut stream: UnixStream| {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let req: Value = serde_json::from_str(&line).unwrap();
            if req["t"] == "local_status" {
                let resp = json!({
                    "v": 0,
                    "t": "local_status_result",
                    "daemonInstanceId": "inst-sock-1",
                    "version": "0.1.4",
                    "build": 12,
                    "device": "dev_dddddddddddddddddddddddddd"
                });
                writeln!(stream, "{resp}").unwrap();
            } else if req["t"] == "local_shutdown" {
                writeln!(stream, "{{\"v\":0,\"t\":\"local_shutdown_ack\"}}").unwrap();
            }
        };

        // 1. Always-heremetic UnixStream::pair roundtrip (works even in strict sandboxes).
        let (server_a, client_a) = UnixStream::pair().unwrap();
        let t1 = thread::spawn(move || handle_one(server_a));
        let status = probe_local_relay_status_on_stream(client_a, Duration::from_millis(800)).unwrap();
        assert_eq!(status.device, "dev_dddddddddddddddddddddddddd");
        assert_eq!(status.build, 12);
        assert_eq!(status.instance_id, "inst-sock-1");
        t1.join().unwrap();

        let (server_b, client_b) = UnixStream::pair().unwrap();
        let t2 = thread::spawn(move || handle_one(server_b));
        assert!(send_local_relay_shutdown_on_stream(client_b, Duration::from_millis(800)));
        t2.join().unwrap();

        // 2. Also verify filesystem UnixListener::bind + connect when host sandbox permits it.
        let dir = tempdir().unwrap();
        let sock = dir.path().join("local-relay.sock");
        if let Ok(listener) = UnixListener::bind(&sock) {
            if UnixStream::connect(&sock).is_ok() {
                let _ = listener.accept();
                let srv = thread::spawn(move || {
                    for _ in 0..2 {
                        let (s, _) = listener.accept().unwrap();
                        handle_one(s);
                    }
                });
                let st = probe_local_relay_status(&sock, Duration::from_millis(800)).unwrap();
                assert_eq!(st.instance_id, "inst-sock-1");
                assert!(send_local_relay_shutdown(&sock, Duration::from_millis(800)));
                srv.join().unwrap();
            }
        }
    }
}
