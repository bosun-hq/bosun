//! `project_clone`: clones a repository into a folder on this machine and registers it as a
//! project (protocol §11.5.2).

use std::ffi::OsString;
use std::fs;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use chrono::Utc;
use serde_json::{json, Map, Value};
use tokio::sync::Semaphore;

use crate::config::user_home;
use crate::crypto::{build_command, result_command_id};
use crate::engine::{EngineSession, EngineShared};
use crate::files::{
    denied_project_component, is_folder_name, validate_project_path, ProjectFolderBrowser,
};
use crate::identity_ext::DeviceInfo;
use crate::projects::{normalize_git_remote, ProjectRegistry};
use crate::service::{create_private_dir, uuid_v4};
use crate::workspace_bundle::git_command;

const CLONE_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_REMOTE_BYTES: usize = 2_048;
/// Clones that may run at the same time.
static SLOTS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(2)));

type Reason = &'static str;

/// A checked request. Nothing has been written yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneRequest {
    parent: PathBuf,
    remote: String,
    name: String,
}

/// Checks a `project_clone` body without touching the network.
///
/// Reasons: `invalid`, `expired`, `invalid_remote`, `remote_credentials`, `invalid_name`,
/// `unknown_candidate`, `not_readable`, `exists`.
pub fn parse_clone(
    body: &Value,
    home: &Path,
    bosun_home: &Path,
    browser: &ProjectFolderBrowser,
) -> Result<CloneRequest, Reason> {
    let map = body.as_object().ok_or("invalid")?;
    if map.keys().any(|key| {
        !matches!(
            key.as_str(),
            "op" | "expiresAt" | "folder" | "remote" | "name" | "ckpt"
        )
    }) || map.get("op").and_then(Value::as_str) != Some("project_clone")
    {
        return Err("invalid");
    }
    let remote = map.get("remote").and_then(Value::as_str).ok_or("invalid")?;
    let name = map.get("name").and_then(Value::as_str).ok_or("invalid")?;
    check_remote(remote)?;
    if !is_folder_name(name) || name.len() > 255 || denied_project_component(name) {
        return Err("invalid_name");
    }
    let parent = browser.open_folder(map, home, bosun_home)?;
    if fs::symlink_metadata(parent.join(name)).is_ok() {
        return Err("exists");
    }
    Ok(CloneRequest {
        parent,
        remote: remote.to_owned(),
        name: name.to_owned(),
    })
}

/// Accepts `https://host/path`, `ssh://[user@]host/path` and `[user@]host:path`.
fn check_remote(remote: &str) -> Result<(), Reason> {
    if remote.len() > MAX_REMOTE_BYTES
        || remote.starts_with('-')
        || remote
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return Err("invalid_remote");
    }
    let (authority, path, ssh) = if let Some(rest) = remote.strip_prefix("https://") {
        let (authority, path) = rest.split_once('/').ok_or("invalid_remote")?;
        (authority, path, false)
    } else if let Some(rest) = remote.strip_prefix("ssh://") {
        let (authority, path) = rest.split_once('/').ok_or("invalid_remote")?;
        (authority, path, true)
    } else if remote.contains("://") {
        return Err("invalid_remote");
    } else {
        let (authority, path) = remote.split_once(':').ok_or("invalid_remote")?;
        (authority, path, true)
    };
    let (user, host) = match authority.rsplit_once('@') {
        Some((user, host)) => (Some(user), host),
        None => (None, authority),
    };
    // A token is often given as the user name of an https address. Git would save it on disk.
    if user.is_some_and(|user| !ssh || user.contains(':')) || path.contains(['?', '#']) {
        return Err("remote_credentials");
    }
    let plain = |text: &str, extra: &[u8]| {
        !text.is_empty()
            && !text.starts_with('-')
            && text
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
    };
    if !plain(host, b".-_:")
        || user.is_some_and(|user| !plain(user, b".-_+"))
        || path.is_empty()
        || path.starts_with(['-', ':'])
        || normalize_git_remote(remote).is_none()
    {
        return Err("invalid_remote");
    }
    Ok(())
}

/// Clones and registers the repository. Returns its project ID.
///
/// Reasons: `exists`, `auth_required`, `host_key_unverified`, `remote_not_found`,
/// `remote_unavailable`, `timeout`, `clone_failed`, `not_readable`, `unavailable`.
pub async fn clone_project(
    request: CloneRequest,
    home: &Path,
    bosun_home: &Path,
    projects: &ProjectRegistry,
) -> Result<String, Reason> {
    // Settings of a repository around the folder don't count for a new clone.
    let ssh = tokio::task::spawn_blocking(|| SshCommand::of(Path::new("/")))
        .await
        .map_err(|_| "unavailable")?;
    clone_with(request, home, bosun_home, projects, &ssh, CLONE_TIMEOUT).await
}

async fn clone_with(
    request: CloneRequest,
    home: &Path,
    bosun_home: &Path,
    projects: &ProjectRegistry,
    ssh: &SshCommand,
    timeout: Duration,
) -> Result<String, Reason> {
    let CloneRequest {
        parent,
        remote,
        name,
    } = request;
    // The clone gets its name only when it is complete, so a failure can't leave half a project.
    let partial = Partial::note(bosun_home, &parent)?;
    fs::create_dir(&partial.dir).map_err(|_| "not_readable")?;
    let checkout = partial.dir.join("checkout");
    let log = partial.dir.join("log");
    let stderr = fs::File::create(&log).map_err(|_| "unavailable")?;

    let mut cmd = git_command(&partial.dir);
    cmd.args([
        "-c",
        "core.askPass=",
        "clone",
        "--quiet",
        "--template=",
        "--no-recurse-submodules",
        "--origin",
        "origin",
        "--",
    ])
    .arg(&remote)
    .arg(&checkout)
    // This wins over any protocol setting in the user's configuration.
    .env("GIT_ALLOW_PROTOCOL", "https:ssh")
    .env("GCM_INTERACTIVE", "never")
    .env_remove("SSH_ASKPASS")
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(stderr);
    ssh.apply(&mut cmd);
    let mut child = tokio::process::Command::from(cmd)
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "unavailable")?;
    let group = Group::of(&child);
    let status = tokio::time::timeout(timeout, child.wait()).await;
    drop(group);
    match status {
        Err(_) => return Err("timeout"),
        Ok(Err(_)) => return Err("unavailable"),
        Ok(Ok(status)) if !status.success() => {
            let text = String::from_utf8_lossy(&fs::read(&log).unwrap_or_default()).into_owned();
            return Err(failure_reason(&text));
        }
        Ok(Ok(_)) => {}
    }

    let dest = parent.join(&name);
    if fs::symlink_metadata(&dest).is_ok() {
        return Err("exists");
    }
    // Renaming a directory never replaces a file or a directory that has something in it.
    fs::rename(&checkout, &dest).map_err(|_| match fs::symlink_metadata(&dest) {
        Ok(_) => "exists",
        Err(_) => "unavailable",
    })?;
    let registered = validate_project_path(&dest, home, bosun_home).and_then(|path| {
        projects
            .add_path(&path, Some("picked"))
            .map_err(|_| "not_readable")
    });
    match registered {
        Ok((entry, _)) => Ok(entry.id),
        Err(reason) => {
            // Put it back under the private name, where it is cleaned up.
            let _ = fs::rename(&dest, &checkout);
            Err(reason)
        }
    }
}

/// Reads Git's message, which is in English because the locale is fixed.
fn failure_reason(text: &str) -> Reason {
    let has = |needles: &[&str]| needles.iter().any(|needle| text.contains(needle));
    if has(&[
        "Host key verification failed",
        "HOST IDENTIFICATION HAS CHANGED",
    ]) {
        "host_key_unverified"
    } else if has(&[
        "Permission denied (",
        "Authentication failed",
        "terminal prompts disabled",
        "could not read Username",
        "could not read Password",
        "returned error: 401",
        "returned error: 403",
    ]) {
        "auth_required"
    } else if has(&[
        "Could not resolve host",
        "Connection refused",
        "Connection timed out",
        "Connection reset",
        "Connection closed",
        "Failed to connect",
        "unable to access",
        "Network is unreachable",
    ]) {
        "remote_unavailable"
    } else if has(&[
        "not found",
        "does not appear to be a git repository",
        "does not exist",
    ]) {
        "remote_not_found"
    } else {
        "clone_failed"
    }
}

/// The SSH program and options the person set up for Git, so their keys and hosts keep working.
pub(crate) struct SshCommand {
    command: OsString,
    /// `GIT_SSH_VARIANT` or `ssh.variant`.
    variant: Option<OsString>,
}

impl SshCommand {
    /// Looks in the order Git does. `dir` decides which repository's configuration counts.
    pub(crate) fn of(dir: &Path) -> Self {
        let var = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
        let setting = |name: &str| {
            let out = git_command(dir).args(["config", "--get", name]).stdin(Stdio::null()).output().ok()?;
            let value = String::from_utf8(out.stdout).ok()?;
            Some(OsString::from(value.trim_end())).filter(|value| out.status.success() && !value.is_empty())
        };
        // `GIT_SSH` names a program. The others are shell commands.
        let program = |path: OsString| {
            path.to_str().map(|path| format!("'{}'", path.replace('\'', "'\\''")).into())
        };
        Self {
            command: var("GIT_SSH_COMMAND")
                .or_else(|| setting("core.sshCommand"))
                .or_else(|| var("GIT_SSH").and_then(program))
                .unwrap_or_else(|| "ssh".into()),
            variant: var("GIT_SSH_VARIANT").or_else(|| setting("ssh.variant")),
        }
    }

    /// Makes `cmd` use it without asking anything. Other programs than OpenSSH don't know the
    /// options for that.
    pub(crate) fn apply(&self, cmd: &mut Command) {
        let mut command = self.command.clone();
        let openssh = self.variant.as_ref().is_none_or(|v| v == "ssh" || v == "auto");
        if openssh {
            command.push(" -o BatchMode=yes -o ConnectTimeout=20 -o ControlMaster=no");
        }
        cmd.env("GIT_SSH_COMMAND", command);
        match &self.variant {
            Some(variant) if !openssh => cmd.env("GIT_SSH_VARIANT", variant),
            _ => cmd.env("GIT_SSH_VARIANT", "ssh"),
        };
    }
}

/// The clone's private directory, removed on every way out.
pub(crate) struct Partial {
    dir: PathBuf,
    /// Names the directory while it exists, for the case that the daemon ends meanwhile.
    note: PathBuf,
}

const PARTIAL_PREFIX: &str = ".bosun-clone-";

impl Partial {
    fn note(bosun_home: &Path, parent: &Path) -> Result<Self, Reason> {
        let id = uuid_v4();
        let notes = bosun_home.join("clones");
        create_private_dir(&notes).map_err(|_| "unavailable")?;
        let partial = Self { dir: parent.join(format!("{PARTIAL_PREFIX}{id}")), note: notes.join(id) };
        fs::write(&partial.note, partial.dir.as_os_str().as_bytes()).map_err(|_| "unavailable")?;
        Ok(partial)
    }
}

impl Drop for Partial {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
        // A drive that isn't there now may still have it.
        let gone = fs::symlink_metadata(&self.dir).is_err() && self.dir.parent().is_some_and(Path::is_dir);
        if gone {
            let _ = fs::remove_file(&self.note);
        }
    }
}

/// The clones that were running when the daemon ended. Dropping one removes it.
pub(crate) fn interrupted(bosun_home: &Path) -> Vec<Partial> {
    let notes = fs::read_dir(bosun_home.join("clones")).into_iter().flatten().flatten();
    notes
        .filter_map(|entry| {
            let dir = PathBuf::from(OsString::from_vec(fs::read(entry.path()).ok()?));
            let own = format!("{PARTIAL_PREFIX}{}", entry.file_name().to_str()?);
            (dir.is_absolute() && dir.file_name()? == own.as_str())
                .then(|| Partial { dir, note: entry.path() })
        })
        .collect()
}

/// Ends Git's helpers, such as `ssh`, also when the daemon stops while it waits.
pub(crate) struct Group(Option<i32>);

impl Group {
    pub(crate) fn of(child: &tokio::process::Child) -> Self {
        Self(child.id().and_then(|id| i32::try_from(id).ok()))
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        if let Some(id) = self.0 {
            // SAFETY: Git was started as the leader of this process group.
            unsafe {
                libc::kill(-id, libc::SIGKILL);
            }
        }
    }
}

/// Checks the command now and answers after the clone, without holding up other commands.
pub(crate) fn handle_project_clone(
    session: &EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let home = user_home();
    let request = {
        let browser = shared.folder_browser.lock().unwrap();
        parse_clone(body, &home, &shared.paths.home, &browser)
    };
    let request = match request {
        Ok(request) => request,
        Err(reason) => return session.send_rejected(shared, sender, cmd_id, reason),
    };
    let Ok(slot) = Arc::clone(&SLOTS).try_acquire_owned() else {
        return session.send_rejected(shared, sender, cmd_id, "busy");
    };
    let shared = Arc::clone(shared);
    let sender = sender.clone();
    let cmd_id = cmd_id.to_owned();
    let route = session.route;
    let ckpt = session.list.checkpoint().ok();
    tokio::spawn(async move {
        let _slot = slot;
        let result = clone_project(request, &home, &shared.paths.home, &shared.projects).await;
        let mut reply = Map::new();
        match result {
            Ok(project) => {
                shared.discovery_notify.notify_one();
                reply.insert("outcome".into(), json!("accepted"));
                reply.insert("disposition".into(), json!("applied"));
                reply.insert("project".into(), json!(project));
            }
            Err(reason) => {
                reply.insert("outcome".into(), json!("rejected"));
                reply.insert("reason".into(), json!(reason));
            }
        }
        reply.insert("op".into(), json!("command_result"));
        reply.insert("replyTo".into(), json!(cmd_id));
        reply.insert("at".into(), json!(Utc::now().timestamp_millis()));
        if let Some(ckpt) = ckpt.and_then(|ckpt| serde_json::to_value(ckpt).ok()) {
            reply.insert("ckpt".into(), ckpt);
        }
        // The connection may have been replaced meanwhile, so this uses the current one.
        let sent = result_command_id(&sender.device, &shared.identity.device, &cmd_id)
            .and_then(|id| {
                build_command(
                    &shared.identity,
                    &sender.device,
                    &sender.box_pub,
                    &id,
                    &Value::Object(reply),
                    None,
                    None,
                )
            })
            .ok()
            .and_then(|envelope| serde_json::to_string(&envelope).ok());
        if let Some(raw) = sent {
            shared.send_raw_envelope_on(route, raw);
        }
    });
}

#[cfg(test)]
#[path = "project_clone_tests.rs"]
mod tests;
