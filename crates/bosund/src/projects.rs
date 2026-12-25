//! Registered local project catalog (`projects.json`) with Git remote/dirty probing.
//!
//! Compatible with `apps/bosund/src/projects/registry.ts`, `apps/bosund/src/projects/git.ts`,
//! and `packages/identity/src/discovery.ts` (`readProjectSummaries`).

use chrono::Utc;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use tracing::warn;

use crate::service::{
    atomic_write_private, create_private_dir, sha256_bytes_hex, try_private_file_lock, FileLockGuard,
};
use crate::ssh_alias::{alias_target, remote_identity};

const PROJECTS_FILE_NAME: &str = "projects.json";
const MAX_PROJECT_NAME_LEN: usize = 120;
const MAX_PROJECT_ID_SUFFIX_LEN: usize = 60;
const GIT_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const GIT_STDOUT_CAP_BYTES: usize = 64 * 1024;

fn deserialize_null_default_i64<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<i64>::deserialize(deserializer)?;
    Ok(opt.unwrap_or(0))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEntry {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, deserialize_with = "deserialize_null_default_i64")]
    pub added_at: i64,
    /// Fields other versions wrote (`branch`, `terminalIdentity`, `lastUsedAt`); a rewrite keeps them.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Wire-compatible with `packages/identity/src/discovery.ts` (`readProjectSummaries`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ProjectsFile {
    #[serde(default = "default_version")]
    version: u32,
    projects: Vec<ProjectEntry>,
    /// `pickedHistoryRoots` and `retirement`, kept across a rewrite.
    #[serde(flatten)]
    extra: Map<String, Value>,
}

impl ProjectsFile {
    /// Whether an id belongs to a project that was removed. Its threads stay closed, so no folder may take it.
    fn retired(&self, id: &str) -> bool {
        let retirement = self.extra.get("retirement").unwrap_or(&Value::Null);
        let listed = |rows: &Value, name: fn(&Value) -> &Value| {
            rows.as_array().is_some_and(|rows| rows.iter().any(|row| name(row) == id))
        };
        listed(&retirement["reserved"], |row| row) || listed(&retirement["entries"], |row| &row["project"])
    }

    fn retire(&mut self, id: &str) {
        let retirement = self.extra.entry("retirement").or_insert_with(|| json!({ "reserved": [], "entries": [] }));
        if let Some(reserved) = retirement["reserved"].as_array_mut() {
            reserved.push(json!(id));
        }
    }
}

impl Default for ProjectsFile {
    fn default() -> Self {
        Self { version: 1, projects: Vec::new(), extra: Map::new() }
    }
}

/// What a write replaces: `atomic_write_private` renames, so every write changes the inode.
type FileStamp = Option<(u64, u64, i64, i64)>;

#[derive(Default)]
struct Cached {
    doc: ProjectsFile,
    stamp: FileStamp,
}

const fn default_version() -> u32 {
    1
}

/// Validates project ID rule `^prj_[a-z0-9_-]{1,60}$` (matching `discovery.ts:isProjectId`).
pub fn is_valid_project_id(id: &str) -> bool {
    let Some(suffix) = id.strip_prefix("prj_") else {
        return false;
    };
    !suffix.is_empty()
        && suffix.len() <= MAX_PROJECT_ID_SUFFIX_LEN
        && suffix
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
}

fn sanitize_project_name(raw: &str, fallback_id: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|&c| !c.is_control() && c != '/' && c != '\\')
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_PROJECT_NAME_LEN {
        fallback_id.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn slug_from_path(path: &Path) -> String {
    let base = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("project");
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in base.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() || lower == '_' || lower == '-' {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    let truncated: String = trimmed.chars().take(40).collect();
    if truncated.is_empty() {
        "project".to_owned()
    } else {
        truncated
    }
}

fn compute_project_id(canonical_path: &Path, doc: &ProjectsFile) -> String {
    let taken = |id: &str| doc.projects.iter().any(|e| e.id == id) || doc.retired(id);
    let slug = slug_from_path(canonical_path);
    let path_str = canonical_path.to_string_lossy();
    let hash = &sha256_bytes_hex(path_str.as_bytes())[..8];
    let base = format!("prj_{slug}_{hash}");
    debug_assert!(is_valid_project_id(&base));

    if !taken(&base) {
        return base;
    }
    for n in 2usize.. {
        let suffix = format!("-{n}");
        let max_base_len = 4 + MAX_PROJECT_ID_SUFFIX_LEN - suffix.len();
        let prefix = if base.len() > max_base_len {
            &base[..max_base_len]
        } else {
            &base
        };
        let candidate = format!("{prefix}{suffix}");
        if !taken(&candidate) {
            return candidate;
        }
    }
    unreachable!("unbounded integer iterator")
}

/// Validates that `remote` conforms to `readProjectSummaries`'s network remote regex:
/// `/^[a-z0-9][a-z0-9.-]*(?:\/[\p{L}\p{N}_. -]+)+$/u` with no empty, `.`, or `..` segments.
pub fn is_valid_network_remote(remote: &str) -> bool {
    let mut segments = remote.split('/');
    let Some(host) = segments.next() else {
        return false;
    };
    let host_bytes = host.as_bytes();
    if host_bytes.is_empty()
        || !matches!(host_bytes[0], b'a'..=b'z' | b'0'..=b'9')
        || !host_bytes
            .iter()
            .all(|&b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-'))
    {
        return false;
    }

    let mut path_count = 0usize;
    for part in segments {
        path_count += 1;
        if part.trim().is_empty() || part == "." || part == ".." {
            return false;
        }
        if !part
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | ' ' | '-'))
        {
            return false;
        }
    }
    path_count >= 1
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn has_dot_segment_in_raw(raw_without_scheme: &str) -> bool {
    let path_and_more = raw_without_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or(raw_without_scheme);
    for seg in path_and_more.split(['/', ':']) {
        if seg == "." || seg == ".." {
            return true;
        }
    }
    false
}

/// Normalizes a Git remote URL to `host/owner/repo` without credentials, ports, or `.git` suffix.
///
/// Converts e.g. `git@github.com:org/repo.git` or `https://user:tok@github.com/org/repo.git`
/// to `Some("github.com/org/repo")`. Local paths and `file://` URLs return `None`.
pub fn normalize_git_remote(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let (host, path) = if let Some(scheme_end) = trimmed.find("://") {
        let scheme = &trimmed[..scheme_end];
        if scheme.is_empty()
            || !scheme.as_bytes()[0].is_ascii_alphabetic()
            || !scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
        {
            return None;
        }
        if scheme.eq_ignore_ascii_case("file") {
            return None;
        }
        let after_scheme = &trimmed[scheme_end + 3..];
        if has_dot_segment_in_raw(after_scheme) {
            return None;
        }
        let slash = after_scheme.find('/')?;
        let authority = &after_scheme[..slash];
        let raw_path = after_scheme[slash..].split(['?', '#']).next()?;
        let host_port = authority.rsplit('@').next().unwrap_or(authority);
        if host_port.is_empty() || host_port.starts_with('[') || host_port.contains(']') {
            return None;
        }
        let host = match host_port.split_once(':') {
            Some((h, port)) => {
                if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                h
            }
            None => host_port,
        };
        let decoded_path = percent_decode(raw_path)?;
        (host.to_ascii_lowercase(), decoded_path)
    } else {
        // SCP-like SSH syntax: `[user@]host:owner/repo[.git]` (colon NOT followed by `/`).
        if has_dot_segment_in_raw(trimmed) {
            return None;
        }
        let colon = trimmed.find(':')?;
        let left = &trimmed[..colon];
        let right = &trimmed[colon + 1..];
        if right.is_empty() || right.starts_with('/') {
            return None;
        }
        if left.chars().any(char::is_whitespace) || left.contains('/') {
            return None;
        }
        let host = left.rsplit('@').next().unwrap_or(left);
        if host.is_empty() {
            return None;
        }
        (host.to_ascii_lowercase(), right.to_owned())
    };

    let mut clean = path.trim_matches('/').to_owned();
    if clean.len() >= 4 && clean[clean.len() - 4..].eq_ignore_ascii_case(".git") {
        clean.truncate(clean.len() - 4);
    }
    let clean = clean.trim_end_matches('/');
    if clean.is_empty() {
        return None;
    }

    let normalized = format!("{host}/{clean}");
    if is_valid_network_remote(&normalized) {
        Some(normalized)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Bounded-timeout Git probing (2s deadline, zero prompts, no pipe deadlock)
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn run_git_once(
    dir: &Path,
    args: &[&str],
    timeout: Duration,
    ignore_global_config: bool,
) -> Result<String, (Option<i32>, String)> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0");
    if ignore_global_config {
        cmd.env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1");
    }
    run_bounded(cmd, timeout)
}

/// The output of a command, or its exit code and its messages.
#[cfg(unix)]
pub(crate) fn run_bounded(mut cmd: Command, timeout: Duration) -> Result<String, (Option<i32>, String)> {
    use std::os::fd::AsRawFd;

    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| (None, String::new()))?;
    let mut stdout = child.stdout.take().ok_or((None, String::new()))?;
    let mut stderr = child.stderr.take().ok_or((None, String::new()))?;

    let out_fd = stdout.as_raw_fd();
    let err_fd = stderr.as_raw_fd();
    // SAFETY: valid pipe file descriptors owned by `stdout` and `stderr`.
    let out_flags = unsafe { libc::fcntl(out_fd, libc::F_GETFL) };
    let err_flags = unsafe { libc::fcntl(err_fd, libc::F_GETFL) };
    if out_flags < 0
        || err_flags < 0
        || unsafe { libc::fcntl(out_fd, libc::F_SETFL, out_flags | libc::O_NONBLOCK) } < 0
        || unsafe { libc::fcntl(err_fd, libc::F_SETFL, err_flags | libc::O_NONBLOCK) } < 0
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err((None, String::new()));
    }

    let deadline = Instant::now() + timeout;
    let mut out_bytes = Vec::new();
    let mut err_bytes = Vec::new();
    let mut buf = [0u8; 2048];
    let mut out_eof = false;
    let mut err_eof = false;

    loop {
        let mut made_progress = false;
        if !out_eof {
            match stdout.read(&mut buf) {
                Ok(0) => out_eof = true,
                Ok(n) => {
                    made_progress = true;
                    let remaining = GIT_STDOUT_CAP_BYTES.saturating_sub(out_bytes.len());
                    if remaining > 0 {
                        out_bytes.extend_from_slice(&buf[..n.min(remaining)]);
                    }
                }
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
                Err(_) => out_eof = true,
            }
        }
        if !err_eof {
            match stderr.read(&mut buf) {
                Ok(0) => err_eof = true,
                Ok(n) => {
                    made_progress = true;
                    let remaining = 4096usize.saturating_sub(err_bytes.len());
                    if remaining > 0 {
                        err_bytes.extend_from_slice(&buf[..n.min(remaining)]);
                    }
                }
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
                Err(_) => err_eof = true,
            }
        }
        if made_progress {
            continue;
        }

        if let Ok(Some(status)) = child.try_wait() {
            while !out_eof {
                match stdout.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let remaining = GIT_STDOUT_CAP_BYTES.saturating_sub(out_bytes.len());
                        if remaining > 0 {
                            out_bytes.extend_from_slice(&buf[..n.min(remaining)]);
                        }
                    }
                }
            }
            while !err_eof {
                match stderr.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let remaining = 4096usize.saturating_sub(err_bytes.len());
                        if remaining > 0 {
                            err_bytes.extend_from_slice(&buf[..n.min(remaining)]);
                        }
                    }
                }
            }
            if status.success() {
                return String::from_utf8(out_bytes).map_err(|_| (status.code(), String::new()));
            }
            return Err((
                status.code(),
                String::from_utf8_lossy(&err_bytes).into_owned(),
            ));
        }

        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err((None, String::new()));
        }
        let remaining_ms = deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .min(if out_eof && err_eof { 2 } else { 25 }) as libc::c_int;
        if out_eof && err_eof {
            thread::sleep(Duration::from_millis(remaining_ms.max(1) as u64));
        } else {
            let mut fds = [
                libc::pollfd {
                    fd: if out_eof { -1 } else { out_fd },
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: if err_eof { -1 } else { err_fd },
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            unsafe {
                libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, remaining_ms.max(1));
            }
        }
    }
}

#[cfg(unix)]
fn run_git_with_timeout(dir: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    match run_git_once(dir, args, timeout, false) {
        Ok(out) => Some(out),
        Err((_, stderr))
            if stderr.contains("unable to access")
                || stderr.contains("Operation not permitted")
                || stderr.contains("Permission denied") =>
        {
            run_git_once(dir, args, timeout, true).ok()
        }
        Err(_) => None,
    }
}

#[cfg(not(unix))]
fn run_git_with_timeout(dir: &Path, args: &[&str], _timeout: Duration) -> Option<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

fn probe_git_remote(dir: &Path) -> Option<String> {
    if let Some(raw) = run_git_with_timeout(dir, &["remote", "get-url", "origin"], GIT_PROBE_TIMEOUT)
    {
        if let Some(norm) = remote_identity(&raw) {
            return Some(norm);
        }
    }
    let remotes = run_git_with_timeout(dir, &["remote"], GIT_PROBE_TIMEOUT)?;
    let first = remotes.lines().next()?.trim();
    if first.is_empty() {
        return None;
    }
    let raw = run_git_with_timeout(dir, &["remote", "get-url", "--", first], GIT_PROBE_TIMEOUT)?;
    remote_identity(&raw)
}

fn probe_git_dirty(dir: &Path) -> Option<bool> {
    let out = run_git_with_timeout(dir, &["status", "--porcelain"], GIT_PROBE_TIMEOUT)?;
    Some(!out.trim().is_empty())
}

// ---------------------------------------------------------------------------
// ProjectRegistry
// ---------------------------------------------------------------------------

/// Reads always see the file as it is now, so `bosun project add` works while the daemon runs.
pub struct ProjectRegistry {
    bosun_home: PathBuf,
    file_path: PathBuf,
    cached: Mutex<Cached>,
}

impl ProjectRegistry {
    /// Opens the registry at `<bosun_home>/projects.json`. A missing file is an empty registry.
    pub fn load(bosun_home: &Path) -> Self {
        let registry = Self {
            bosun_home: bosun_home.to_path_buf(),
            file_path: bosun_home.join(PROJECTS_FILE_NAME),
            cached: Mutex::new(Cached::default()),
        };
        drop(registry.current());
        registry
    }

    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    /// The registry as it is on disk. A malformed file leaves the last good projects in place;
    /// `change` refuses to replace it.
    fn current(&self) -> MutexGuard<'_, Cached> {
        let mut cached = self.cached.lock().unwrap_or_else(|e| e.into_inner());
        let stamp = file_stamp(&self.file_path);
        if stamp != cached.stamp {
            match read_projects_file(&self.file_path) {
                Ok(doc) => cached.doc = doc,
                Err(error) => warn!(%error, "keeping the last project list"),
            }
            cached.stamp = stamp;
        }
        cached
    }

    pub fn list(&self) -> Vec<ProjectEntry> {
        self.current().doc.projects.clone()
    }

    pub fn summaries(&self) -> Vec<ProjectSummary> {
        let entries = self.list();
        entries
            .into_iter()
            .filter(|e| is_valid_project_id(&e.id))
            .map(|e| {
                let name = sanitize_project_name(&e.name, &e.id);
                let remote = e.remote.filter(|r| is_valid_network_remote(r));
                ProjectSummary {
                    id: e.id,
                    name,
                    remote,
                    dirty: e.dirty,
                }
            })
            .collect()
    }

    pub fn resolve(&self, id: &str) -> Option<ProjectEntry> {
        self.current()
            .doc
            .projects
            .iter()
            .rev()
            .find(|e| e.id == id)
            .cloned()
    }

    /// Registers a directory path in `<bosun_home>/projects.json`.
    ///
    /// Canonicalizes `path`, verifies it is a directory, deduplicates by canonical path
    /// (returning `(existing, true)` when already registered), probes Git remote & dirty state
    /// with a 2s timeout, and persists atomically with mode `0600`.
    pub fn add_path(
        &self,
        path: &Path,
        source: Option<&str>,
    ) -> Result<(ProjectEntry, bool), String> {
        self.add_path_as(path, source, None)
    }

    /// `add_path` with the id the operator chose (`bosun project add PATH --id ID`).
    pub fn add_path_as(
        &self,
        path: &Path,
        source: Option<&str>,
        id: Option<&str>,
    ) -> Result<(ProjectEntry, bool), String> {
        if id.is_some_and(|id| !is_valid_project_id(id)) {
            return Err("project id must look like prj_name".into());
        }
        let canonical = fs::canonicalize(path)
            .map_err(|e| format!("cannot resolve path {}: {e}", path.display()))?;
        if !canonical.is_dir() {
            return Err(format!("not a directory: {}", canonical.display()));
        }
        let canonical_str = canonical.to_string_lossy().into_owned();
        let registered = |entries: &[ProjectEntry]| {
            entries
                .iter()
                .find(|e| e.path == canonical_str && id.map_or(true, |id| e.id == id))
                .cloned()
        };
        if let Some(existing) = registered(&self.list()) {
            return Ok((existing, true));
        }

        // Probe git outside the lock so concurrent readers are never blocked.
        let remote = probe_git_remote(&canonical);
        let dirty = probe_git_dirty(&canonical);

        self.change(|doc| {
            if let Some(existing) = registered(&doc.projects) {
                return Ok(((existing, true), false));
            }
            let id = match id {
                Some(id) if doc.projects.iter().any(|e| e.id == id) || doc.retired(id) => {
                    return Err("project id is unavailable for this directory".into());
                }
                Some(id) => id.to_owned(),
                None => compute_project_id(&canonical, doc),
            };
            let raw_name = canonical
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&id);
            let entry = ProjectEntry {
                name: sanitize_project_name(raw_name, &id),
                id,
                path: canonical_str.clone(),
                remote,
                dirty,
                source: source.map(str::to_owned),
                added_at: Utc::now().timestamp_millis(),
                extra: Map::new(),
            };
            doc.projects.push(entry.clone());
            Ok(((entry, false), true))
        })
    }

    /// Gives projects that were registered under an SSH alias the name of the real host. Returns whether one changed.
    pub(crate) fn resolve_aliases(&self) -> Result<bool, String> {
        let mut aliases: HashMap<String, bool> = HashMap::new();
        let mut found: HashMap<String, String> = HashMap::new();
        for entry in self.list() {
            let Some((host, _)) = entry.remote.as_deref().and_then(|remote| remote.split_once('/')) else { continue };
            // The entry doesn't tell whether its address is an SSH one, so Git is asked again.
            if !*aliases.entry(host.to_owned()).or_insert_with(|| alias_target(host).is_some()) {
                continue;
            }
            let remote = probe_git_remote(Path::new(&entry.path));
            if let Some(remote) = remote.filter(|remote| Some(remote) != entry.remote.as_ref()) {
                found.insert(entry.id, remote);
            }
        }
        if found.is_empty() {
            return Ok(false);
        }
        self.change(|doc| {
            for entry in &mut doc.projects {
                if let Some(remote) = found.remove(&entry.id) {
                    entry.remote = Some(remote);
                }
            }
            Ok((true, true))
        })
    }

    /// Removes the registered project with `id`, persisting atomically (`0600`).
    /// Returns `Ok(true)` if an entry was removed, `Ok(false)` if not found.
    pub fn remove(&self, id: &str) -> Result<bool, String> {
        self.change(|doc| {
            let before = doc.projects.len();
            doc.projects.retain(|e| e.id != id);
            let removed = doc.projects.len() != before;
            if removed {
                doc.retire(id);
            }
            Ok((removed, removed))
        })
    }

    pub fn normalize_git_remote(raw: &str) -> Option<String> {
        normalize_git_remote(raw)
    }

    /// Read, change and replace under a lock the CLI and the daemon share, so neither loses the
    /// other's project. `edit` returns its result and whether the list changed.
    fn change<T>(
        &self,
        edit: impl FnOnce(&mut ProjectsFile) -> Result<(T, bool), String>,
    ) -> Result<T, String> {
        create_private_dir(&self.bosun_home).map_err(|e| e.to_string())?;
        let _lock = self.write_lock()?;
        let mut doc = read_projects_file(&self.file_path)?;
        let (result, changed) = edit(&mut doc)?;
        if changed {
            let mut json = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
            json.push('\n');
            atomic_write_private(&self.file_path, json.as_bytes(), 0o600)
                .map_err(|e| e.to_string())?;
            drop(self.current());
        }
        Ok(result)
    }

    fn write_lock(&self) -> Result<FileLockGuard, String> {
        let path = self.bosun_home.join("projects.json.lock");
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(lock) = try_private_file_lock(&path).map_err(|e| e.to_string())? {
                return Ok(lock);
            }
            if Instant::now() >= deadline {
                return Err("another process is changing the project list; try again".into());
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

#[cfg(unix)]
fn file_stamp(path: &Path) -> FileStamp {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::metadata(path).ok()?;
    Some((meta.ino(), meta.size(), meta.mtime(), meta.mtime_nsec()))
}

#[cfg(not(unix))]
fn file_stamp(path: &Path) -> FileStamp {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some((0, meta.len(), modified.as_secs() as i64, i64::from(modified.subsec_nanos())))
}

fn read_projects_file(file_path: &Path) -> Result<ProjectsFile, String> {
    let raw = match fs::read_to_string(file_path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(ProjectsFile::default()),
        Err(e) => return Err(format!("projects.json: {e}")),
    };
    let mut doc: ProjectsFile =
        serde_json::from_str(&raw).map_err(|e| format!("projects.json: {e}"))?;
    for (i, entry) in doc.projects.iter_mut().enumerate() {
        if !is_valid_project_id(&entry.id) {
            return Err(format!("projects.json: projects[{i}].id is not a project id"));
        }
        if !Path::new(&entry.path).is_absolute() {
            return Err(format!("projects.json: projects[{i}].path must be absolute"));
        }
        if entry.name.trim().is_empty() {
            let fallback = Path::new(&entry.path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&entry.id);
            entry.name = sanitize_project_name(fallback, &entry.id);
        }
    }
    Ok(doc)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn normalizes_ssh_https_and_rejects_local_or_traversal_remotes() {
        assert_eq!(
            normalize_git_remote("git@github.com:org/repo.git"),
            Some("github.com/org/repo".into())
        );
        assert_eq!(
            normalize_git_remote("https://github.com/org/repo.git"),
            Some("github.com/org/repo".into())
        );
        assert_eq!(
            normalize_git_remote("https://user:secret@GitHub.com:443/Org/My-Repo_1.0/"),
            Some("github.com/Org/My-Repo_1.0".into())
        );
        assert_eq!(
            normalize_git_remote("ssh://git@gitlab.com:2222/team/sub/repo.git"),
            Some("gitlab.com/team/sub/repo".into())
        );
        assert_eq!(
            ProjectRegistry::normalize_git_remote("https://github.com/org/my%20repo.git"),
            Some("github.com/org/my repo".into())
        );

        // Local paths, file://, credentials leak, dot traversal must return None.
        assert_eq!(normalize_git_remote("/Users/me/repo"), None);
        assert_eq!(normalize_git_remote("file:///Users/me/repo.git"), None);
        assert_eq!(normalize_git_remote("https://github.com/org/../repo.git"), None);
        assert_eq!(normalize_git_remote("git@github.com:org/./repo.git"), None);
        assert_eq!(normalize_git_remote(""), None);
    }

    #[test]
    fn add_dedup_resolve_summaries_and_remove_persist_atomically() {
        let dir = tempdir().unwrap();
        let bosun_home = dir.path().join(".bosun");
        let repo_dir = dir.path().join("My Cool Repo!");
        fs::create_dir_all(&repo_dir).unwrap();

        // Initialize a real git repo with an SSH remote and an untracked file (dirty = true).
        let git_ok = Command::new("git")
            .args(["init", "-q"])
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .current_dir(&repo_dir)
            .status()
            .is_ok_and(|s| s.success());
        assert!(git_ok, "git init should succeed");
        let remote_ok = Command::new("git")
            .args(["remote", "add", "origin", "git@github.com:bosun-dev/demo.git"])
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .current_dir(&repo_dir)
            .status()
            .is_ok_and(|s| s.success());
        assert!(remote_ok, "git remote add should succeed");
        fs::write(repo_dir.join("README.md"), "dirty").unwrap();

        let reg = ProjectRegistry::load(&bosun_home);
        assert!(reg.list().is_empty());

        let (entry, dup) = reg.add_path(&repo_dir, Some("manual")).unwrap();
        assert!(!dup);
        assert!(is_valid_project_id(&entry.id));
        assert_eq!(entry.name, "My Cool Repo!");
        assert_eq!(entry.source.as_deref(), Some("manual"));
        assert!(entry.added_at > 0);
        assert_eq!(entry.remote.as_deref(), Some("github.com/bosun-dev/demo"));
        assert_eq!(entry.dirty, Some(true));

        // Duplicate add returns existing entry with duplicate = true.
        let (again, dup2) = reg.add_path(&repo_dir, Some("picked")).unwrap();
        assert!(dup2);
        assert_eq!(again.id, entry.id);
        assert_eq!(reg.list().len(), 1);

        // Non-directory fails cleanly.
        let file_path = dir.path().join("not-a-dir.txt");
        fs::write(&file_path, "hi").unwrap();
        assert!(reg.add_path(&file_path, None).is_err());

        // Reload from disk preserves exact entries and 0600 permissions.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(reg.file_path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let reloaded = ProjectRegistry::load(&bosun_home);
        assert_eq!(reloaded.resolve(&entry.id), Some(entry.clone()));
        let summaries = reloaded.summaries();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].id, entry.id);
        assert_eq!(summaries[0].name, "My Cool Repo!");
        if git_ok {
            assert_eq!(
                summaries[0].remote.as_deref(),
                Some("github.com/bosun-dev/demo")
            );
            assert_eq!(summaries[0].dirty, Some(true));
        }

        // Remove deletes from disk and returns false on second call.
        assert!(reloaded.remove(&entry.id).unwrap());
        assert!(!reloaded.remove(&entry.id).unwrap());
        assert!(ProjectRegistry::load(&bosun_home).list().is_empty());
    }

    #[test]
    fn only_an_alias_is_looked_up_again() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("app");
        fs::create_dir_all(&repo).unwrap();
        for args in [&["init", "-q"][..], &["remote", "add", "origin", "git@github.com:acme/app.git"]] {
            assert!(Command::new("git").args(args).current_dir(&repo).status().unwrap().success());
        }
        let registry = ProjectRegistry::load(&dir.path().join(".bosun"));
        let (entry, _) = registry.add_path(&repo, None).unwrap();
        assert_eq!(entry.remote.as_deref(), Some("github.com/acme/app"));
        assert_eq!(registry.resolve_aliases(), Ok(false));
        assert_eq!(registry.list(), [entry]);
    }

    #[test]
    fn loads_ts_written_projects_json_with_null_added_at_and_extra_fields() {
        let dir = tempdir().unwrap();
        let bosun_home = dir.path().join(".bosun");
        fs::create_dir_all(&bosun_home).unwrap();
        let ts_json = r#"{
  "version": 1,
  "projects": [
    {
      "id": "prj_berth",
      "path": "/tmp/berth",
      "name": "berth",
      "remote": "github.com/org/berth",
      "branch": "main",
      "dirty": false,
      "addedAt": null,
      "lastUsedAt": null,
      "source": "manual"
    },
    {
      "id": "prj_minimal",
      "path": "/tmp/minimal-repo"
    }
  ],
  "pickedHistoryRoots": ["/tmp/berth"]
}"#;
        fs::write(bosun_home.join("projects.json"), ts_json).unwrap();

        let reg = ProjectRegistry::load(&bosun_home);
        let list = reg.list();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "prj_berth");
        assert_eq!(list[0].added_at, 0);
        assert_eq!(list[0].remote.as_deref(), Some("github.com/org/berth"));
        assert_eq!(list[0].dirty, Some(false));
        assert_eq!(list[1].id, "prj_minimal");
        assert_eq!(list[1].name, "minimal-repo");

        // Another write keeps what this version does not use.
        reg.remove("prj_minimal").unwrap();
        let kept: Value =
            serde_json::from_str(&fs::read_to_string(reg.file_path()).unwrap()).unwrap();
        assert_eq!(kept["pickedHistoryRoots"], serde_json::json!(["/tmp/berth"]));
        assert_eq!(kept["projects"][0]["branch"], "main");
    }

    #[test]
    fn two_registries_on_one_file_see_and_keep_each_others_projects() {
        let dir = tempdir().unwrap();
        let home = dir.path().join(".bosun");
        let (a, b) = (dir.path().join("a"), dir.path().join("b"));
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        let daemon = ProjectRegistry::load(&home);
        let cli = ProjectRegistry::load(&home);

        let (first, _) = cli.add_path_as(&a, None, Some("prj_mine")).unwrap();
        assert_eq!(first.id, "prj_mine");
        assert_eq!(daemon.resolve("prj_mine"), Some(first));
        daemon.add_path(&b, None).unwrap();
        assert_eq!(cli.list().len(), 2);
        assert!(cli.remove("prj_mine").unwrap());
        assert_eq!(daemon.resolve("prj_mine"), None);

        // Its threads stay closed: neither the operator nor a new registration gets the id again.
        assert_eq!(
            cli.add_path_as(&b, None, Some("prj_mine")).unwrap_err(),
            "project id is unavailable for this directory"
        );
        let (own, _) = cli.add_path(&a, None).unwrap();
        assert!(cli.remove(&own.id).unwrap());
        let (again, _) = daemon.add_path(&a, None).unwrap();
        assert_eq!(again.id, format!("{}-2", own.id));
        assert!(cli.remove(&again.id).unwrap());

        assert_eq!(
            cli.add_path_as(&a, None, Some("nope")).unwrap_err(),
            "project id must look like prj_name"
        );
        let taken = cli.list()[0].id.clone();
        assert_eq!(
            cli.add_path_as(&a, None, Some(&taken)).unwrap_err(),
            "project id is unavailable for this directory"
        );
    }

    #[test]
    fn a_malformed_file_is_never_replaced_by_an_empty_list() {
        let dir = tempdir().unwrap();
        let home = dir.path().join(".bosun");
        let (a, b) = (dir.path().join("a"), dir.path().join("b"));
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        let reg = ProjectRegistry::load(&home);
        reg.add_path(&a, None).unwrap();

        fs::write(reg.file_path(), "{ half a fi").unwrap();
        assert_eq!(reg.list().len(), 1);
        assert!(reg.add_path(&b, None).unwrap_err().starts_with("projects.json:"));
        assert_eq!(fs::read_to_string(reg.file_path()).unwrap(), "{ half a fi");
    }
}
