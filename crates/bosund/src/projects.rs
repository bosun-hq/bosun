//! Registered local project catalog (`projects.json`) with Git remote/dirty probing.
//!
//! Compatible with `apps/bosund/src/projects/registry.ts`, `apps/bosund/src/projects/git.ts`,
//! and `packages/identity/src/discovery.ts` (`readProjectSummaries`).

use chrono::Utc;
use serde::{Deserialize, Deserializer, Serialize};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use crate::service::{atomic_write_private, create_private_dir, sha256_bytes_hex};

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

#[derive(Debug, Serialize, Deserialize)]
struct ProjectsFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    projects: Vec<ProjectEntry>,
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

fn compute_project_id(canonical_path: &Path, existing: &[ProjectEntry]) -> String {
    let slug = slug_from_path(canonical_path);
    let path_str = canonical_path.to_string_lossy();
    let hash = &sha256_bytes_hex(path_str.as_bytes())[..8];
    let base = format!("prj_{slug}_{hash}");
    debug_assert!(is_valid_project_id(&base));

    if !existing.iter().any(|e| e.id == base) {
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
        if !existing.iter().any(|e| e.id == candidate) {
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
    use std::os::fd::AsRawFd;

    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if ignore_global_config {
        cmd.env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1");
    }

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
        if let Some(norm) = normalize_git_remote(&raw) {
            return Some(norm);
        }
    }
    let remotes = run_git_with_timeout(dir, &["remote"], GIT_PROBE_TIMEOUT)?;
    let first = remotes.lines().next()?.trim();
    if first.is_empty() {
        return None;
    }
    let raw = run_git_with_timeout(dir, &["remote", "get-url", "--", first], GIT_PROBE_TIMEOUT)?;
    normalize_git_remote(&raw)
}

fn probe_git_dirty(dir: &Path) -> Option<bool> {
    let out = run_git_with_timeout(dir, &["status", "--porcelain"], GIT_PROBE_TIMEOUT)?;
    Some(!out.trim().is_empty())
}

// ---------------------------------------------------------------------------
// ProjectRegistry
// ---------------------------------------------------------------------------

pub struct ProjectRegistry {
    bosun_home: PathBuf,
    file_path: PathBuf,
    entries: Mutex<Vec<ProjectEntry>>,
}

impl ProjectRegistry {
    /// Loads the project registry from `<bosun_home>/projects.json`.
    /// Missing files initialize an empty registry.
    pub fn load(bosun_home: &Path) -> Self {
        let file_path = bosun_home.join(PROJECTS_FILE_NAME);
        let entries = read_entries_from_disk(&file_path);
        Self {
            bosun_home: bosun_home.to_path_buf(),
            file_path,
            entries: Mutex::new(entries),
        }
    }

    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    pub fn list(&self) -> Vec<ProjectEntry> {
        self.entries
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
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
        self.entries
            .lock()
            .ok()?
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
        let canonical = fs::canonicalize(path)
            .map_err(|e| format!("cannot resolve path {}: {e}", path.display()))?;
        if !canonical.is_dir() {
            return Err(format!("not a directory: {}", canonical.display()));
        }
        let canonical_str = canonical.to_string_lossy().into_owned();

        // Fast-path dedup check before invoking git probes.
        {
            let guard = self
                .entries
                .lock()
                .map_err(|_| "project registry lock poisoned".to_owned())?;
            if let Some(existing) = guard.iter().find(|e| e.path == canonical_str) {
                return Ok((existing.clone(), true));
            }
        }

        // Probe git outside the mutex so concurrent readers are never blocked.
        let remote = probe_git_remote(&canonical);
        let dirty = probe_git_dirty(&canonical);

        let mut guard = self
            .entries
            .lock()
            .map_err(|_| "project registry lock poisoned".to_owned())?;
        if let Some(existing) = guard.iter().find(|e| e.path == canonical_str) {
            return Ok((existing.clone(), true));
        }

        let id = compute_project_id(&canonical, &guard);
        let raw_name = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&id);
        let name = sanitize_project_name(raw_name, &id);
        let entry = ProjectEntry {
            id,
            name,
            path: canonical_str,
            remote,
            dirty,
            source: source.map(str::to_owned),
            added_at: Utc::now().timestamp_millis(),
        };

        guard.push(entry.clone());
        if let Err(err) = self.persist_locked(&guard) {
            guard.pop();
            return Err(err);
        }
        Ok((entry, false))
    }

    /// Removes the registered project with `id`, persisting atomically (`0600`).
    /// Returns `Ok(true)` if an entry was removed, `Ok(false)` if not found.
    pub fn remove(&self, id: &str) -> Result<bool, String> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| "project registry lock poisoned".to_owned())?;
        let before = guard.len();
        let snapshot = guard.clone();
        guard.retain(|e| e.id != id);
        if guard.len() == before {
            return Ok(false);
        }
        if let Err(err) = self.persist_locked(&guard) {
            *guard = snapshot;
            return Err(err);
        }
        Ok(true)
    }

    pub fn normalize_git_remote(raw: &str) -> Option<String> {
        normalize_git_remote(raw)
    }

    fn persist_locked(&self, entries: &[ProjectEntry]) -> Result<(), String> {
        create_private_dir(&self.bosun_home).map_err(|e| e.to_string())?;
        let doc = ProjectsFile {
            version: 1,
            projects: entries.to_vec(),
        };
        let mut json = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        json.push('\n');
        atomic_write_private(&self.file_path, json.as_bytes(), 0o600).map_err(|e| e.to_string())
    }
}

fn read_entries_from_disk(file_path: &Path) -> Vec<ProjectEntry> {
    let Ok(raw) = fs::read_to_string(file_path) else {
        return Vec::new();
    };
    let Ok(doc) = serde_json::from_str::<ProjectsFile>(&raw) else {
        return Vec::new();
    };
    doc.projects
        .into_iter()
        .filter(|e| is_valid_project_id(&e.id) && Path::new(&e.path).is_absolute())
        .map(|mut e| {
            if e.name.trim().is_empty() {
                let fallback = Path::new(&e.path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&e.id);
                e.name = sanitize_project_name(fallback, &e.id);
            }
            e
        })
        .collect()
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
    }
}
