//! Wire-compatible handlers for project folders, project discovery, Git workspaces/worktrees,
//! scratch directories, bounded file browser/search/diff/status operations, and timeline/file refs.
//!
//! Strictly locked to V1 active runtimes (`claude`, `codex`, `agy` — with session discovery
//! reading only `~/.claude/projects` and `~/.codex/sessions`, never Antigravity databases or OAuth
//! files).
//!
//! Wire compatibility targets:
//! - `packages/protocol/src/project-folders.ts` (`readProjectFolders`, `FOLDER_PAGE_SIZE`)
//! - `packages/protocol/src/workspace.ts` (`readProjectWorkspaces`, `parseWorkspaceCommand`,
//!   `readWorkspaceCleanup`)
//! - `packages/protocol/src/scratch.ts` & `apps/client/src/data/scratch.ts`
//!   (`parseScratchCommand`, `parseScratchDirectories`)
//! - `packages/identity/src/discovery.ts` (`readDiscoveredProjects`)
//! - `apps/bosund/src/files/{results,index,worker,path-policy}.ts` &
//!   `apps/client/src/commands/file-results.ts` (`fs.listTree`, `fs.readFile`, `fs.readBlob`)
//! - `apps/bosund/src/refs/{index,project-file,terminal-reference}.ts` &
//!   `packages/protocol/src/timeline-references.ts` (`read_ref`, `capture_ref`)

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

use crate::config::user_home;
use crate::crypto::{
    b64u, base32_encode, canonical_bytes, from_b64u, from_b64u_fixed, hmac_sha256, is_device_id,
    random_bytes, sha256_parts,
};
use crate::identity_ext::{is_project_id, is_thread_id, is_wire_id, MAX_SAFE_INTEGER};
use crate::projects::ProjectRegistry;
use crate::service::{atomic_write_private, create_private_dir, uuid_v4};
use crate::ssh_alias::remote_identity;

// ---------------------------------------------------------------------------
// Protocol Constants
// ---------------------------------------------------------------------------

pub const FOLDER_PAGE_SIZE: usize = 64;
pub const FOLDER_PAGE_TTL_MS: i64 = 5 * 60_000;
pub const FOLDER_EXPIRES_MAX_AHEAD_MS: i64 = 60_000;
pub const MAX_FOLDER_PAGES: usize = 256;
pub const MAX_DISCOVERED_PROJECTS: usize = 50;

pub const PROJECT_WORKSPACES_MAX_BYTES: usize = 64 * 1024;
pub const MAX_WORKSPACE_WORKTREES: usize = 32;
pub const MAX_WORKSPACE_BRANCHES_PER_KIND: usize = 100;
pub const MAX_WORKSPACE_COMMITS: usize = 30;
pub const MAX_WORKSPACE_RETAINED: usize = 32;
pub const MAX_WORKSPACE_THREADS: usize = 8;

pub const MAX_SCRATCH_DIRECTORIES: usize = 64;
pub const MAX_SCRATCH_BYTES: u64 = 1_073_741_824; // 1 GiB
pub const MAX_SCRATCH_REMOVAL_TTL_MS: i64 = 300_000;
pub const MAX_SCRATCH_LIST_ENTRIES: usize = 100_000;

pub const FILE_TEXT_LIMIT: usize = 1_024 * 1_024; // 1 MiB (§5.6 framed fs.readFile)
pub const FILE_BLOB_LIMIT: usize = 32 * 1_024 * 1_024; // 32 MiB (§5.6 framed fs.readBlob)
pub const FILE_TREE_BYTES_LIMIT: usize = 4 * 1_024 * 1_024; // 4 MiB (§5.6 framed fs.listTree)
pub const FILE_BLOB_CHUNK_SIZE: usize = 64 * 1_024; // 64 KiB (§5.6 result_frame)
pub const FILE_TREE_MAX_DEPTH: usize = 16;
pub const FILE_TREE_MAX_ENTRIES: usize = 2_000;
pub const INLINE_TEXT_LIMIT: usize = 256 * 1_024; // 256 KiB inline cap
pub const SEARCH_MAX_RESULTS: usize = 200;
pub const SEARCH_MAX_FILES: usize = 2_000;

pub const MAX_REF_SNAPSHOT_BYTES: usize = 64 * 1_024;
pub const MAX_REF_FILE_BYTES: usize = 8 * 1_024 * 1_024;

const DISCOVERY_MAX_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1_000;
const DISCOVERY_MAX_FILES_PER_RUNTIME: usize = 200;
const DISCOVERY_HEAD_BYTES: usize = 64 * 1_024;
const MAX_CACHED_CANDIDATES: usize = 512;

const GIT_READ_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_STATUS_TIMEOUT: Duration = Duration::from_secs(2);
const GIT_CHECKOUT_TIMEOUT: Duration = Duration::from_secs(180);
/// Two lists of paths this long fit in one answer.
const GIT_STATUS_ENTRIES: usize = 500;
const GIT_DIFF_CAP_BYTES: usize = INLINE_TEXT_LIMIT + 1;
const GIT_PORCELAIN_CAP_BYTES: usize = 256 * 1_024;

// ---------------------------------------------------------------------------
// Path Policy & Wire Validators
// ---------------------------------------------------------------------------

/// Matches `apps/bosund/src/files/path-policy.ts:deniedProjectComponent`.
pub fn denied_project_component(component: &str) -> bool {
    let lower = component.to_ascii_lowercase();
    if lower == ".git" || lower.starts_with(".env") || lower == ".netrc" {
        return true;
    }
    if [
        ".key", ".pem", ".p12", ".pfx", ".ppk", ".jks",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
    {
        return true;
    }
    matches!(
        lower.as_str(),
        "id_rsa" | "id_dsa" | "id_ecdsa" | "id_ecdsa_sk" | "id_ed25519" | "id_ed25519_sk"
    )
}

/// The same names as [`denied_project_component`], so that Git leaves them out of a diff.
fn denied_pathspecs() -> Vec<String> {
    const NAMES: [&str; 14] = [
        ".env*", ".netrc", "*.key", "*.pem", "*.p12", "*.pfx", "*.ppk", "*.jks",
        "id_rsa", "id_dsa", "id_ecdsa", "id_ecdsa_sk", "id_ed25519", "id_ed25519_sk",
    ];
    // A directory with such a name hides everything below it.
    NAMES.iter().flat_map(|name| ["", "/**"].map(|below| format!(":(exclude,icase,glob)**/{name}{below}"))).collect()
}

/// Returns `true` if any component of `path` is sensitive/denied.
pub fn denied_candidate_path(path: &Path) -> bool {
    path.components().any(|c| match c {
        Component::Normal(name) => name.to_str().is_none_or(denied_project_component),
        _ => false,
    })
}

/// Matches `apps/bosund/src/files/path-policy.ts:validProjectComponent`.
pub fn valid_project_component(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

/// Matches `apps/bosund/src/files/path-policy.ts:validProjectPath`.
pub fn valid_project_path(path: &str, allow_root: bool) -> bool {
    if path.len() > 4096 {
        return false;
    }
    if path.is_empty() {
        return allow_root;
    }
    path.split('/').all(valid_project_component)
}

/// Matches `packages/protocol/src/project-folders.ts:isFolderName`.
pub fn is_folder_name(name: &str) -> bool {
    if name.is_empty() || name.encode_utf16().count() > 255 || name.starts_with('.') {
        return false;
    }
    if name.trim().is_empty() {
        return false;
    }
    !name.chars().any(|c| {
        matches!(
            c,
            '\\' | '/'
                | '\u{0000}'..='\u{001f}'
                | '\u{007f}'..='\u{009f}'
                | '\u{202a}'..='\u{202e}'
                | '\u{2066}'..='\u{2069}'
                | '\u{fffd}'
        )
    })
}

/// Matches `/^[A-Za-z0-9_-]{24}$/` (opaque 18-byte base64url folder page token).
pub fn is_folder_token(token: &str) -> bool {
    token.len() == 24
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Matches `/^cand_[a-z2-7]{26}$/` (`packages/identity/src/discovery.ts`).
pub fn is_candidate_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("cand_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

/// Matches `/^(?:thr_[A-Za-z0-9_-]{1,100}|wtl_[a-z2-7]{26})$/` (`packages/protocol/src/workspace.ts`).
pub fn is_worktree_id(id: &str) -> bool {
    if let Some(rest) = id.strip_prefix("thr_") {
        return !rest.is_empty()
            && rest.len() <= 100
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    }
    if let Some(rest) = id.strip_prefix("wtl_") {
        return rest.len() == 26
            && rest
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'));
    }
    false
}

/// Matches `/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i` (`packages/protocol/src/workspace.ts`).
pub fn is_workspace_commit(commit: &str) -> bool {
    (commit.len() == 40 || commit.len() == 64)
        && commit.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Matches `packages/protocol/src/workspace.ts:isRef`.
pub fn is_publishable_ref(ref_name: &str) -> bool {
    ref_name.starts_with("refs/")
        && ref_name.len() <= 255
        && !ref_name.chars().any(|c| c.is_control() || c == '\u{fffd}')
}

/// Matches `apps/bosund/src/refs/index.ts:refPattern` (`^ref_[A-Za-z0-9_-]{1,96}$`).
pub fn is_ref_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("ref_") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 96
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Matches `packages/protocol/src/workspace.ts:bind` (43-char canonical base64url of 32 bytes).
fn is_discard_bind(value: &str) -> bool {
    value.len() == 43 && from_b64u_fixed::<32>(value).is_ok()
}

fn path_within(path: &Path, root: &Path) -> bool {
    path == root || path.starts_with(root)
}

fn canonical_with_missing_suffix(path: &Path) -> PathBuf {
    if let Ok(real) = fs::canonicalize(path) {
        return real;
    }
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = path.to_path_buf();
    while let Some(name) = cur.file_name() {
        missing.push(name.to_os_string());
        if !cur.pop() {
            break;
        }
        if let Ok(real) = fs::canonicalize(&cur) {
            let mut out = real;
            for seg in missing.into_iter().rev() {
                out.push(seg);
            }
            return out;
        }
    }
    path.to_path_buf()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DirIdentity {
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
fn symlink_dir_identity(path: &Path) -> Option<DirIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_dir() {
        return None;
    }
    Some(DirIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
    })
}

#[cfg(not(unix))]
fn symlink_dir_identity(path: &Path) -> Option<DirIdentity> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_dir() {
        return None;
    }
    Some(DirIdentity { dev: 0, ino: 0 })
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// Natural numeric-aware comparator matching JS `Intl.Collator(undefined, { numeric: true })`,
/// tie-broken by exact lexicographic order.
fn natural_cmp(a: &str, b: &str) -> Ordering {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let (mut ia, mut ib) = (0usize, 0usize);

    while ia < ab.len() && ib < bb.len() {
        let a_digit = ab[ia].is_ascii_digit();
        let b_digit = bb[ib].is_ascii_digit();
        if a_digit && b_digit {
            let start_a = ia;
            while ia < ab.len() && ab[ia].is_ascii_digit() {
                ia += 1;
            }
            let start_b = ib;
            while ib < bb.len() && bb[ib].is_ascii_digit() {
                ib += 1;
            }
            let run_a = &a[start_a..ia];
            let run_b = &b[start_b..ib];
            let trim_a = run_a.trim_start_matches('0');
            let trim_b = run_b.trim_start_matches('0');
            let ord = trim_a
                .len()
                .cmp(&trim_b.len())
                .then_with(|| trim_a.cmp(trim_b))
                .then_with(|| run_a.len().cmp(&run_b.len()));
            if ord != Ordering::Equal {
                return ord;
            }
        } else {
            let ca = a[ia..].chars().next().unwrap();
            let cb = b[ib..].chars().next().unwrap();
            let la = ca.to_ascii_lowercase();
            let lb = cb.to_ascii_lowercase();
            let ord = la.cmp(&lb);
            if ord != Ordering::Equal {
                return ord;
            }
            ia += ca.len_utf8();
            ib += cb.len_utf8();
        }
    }
    ab.len().cmp(&bb.len()).then_with(|| a.cmp(b))
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn sanitize_commit_subject(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|&c| !c.is_control() && c != '\u{fffd}')
        .collect();
    truncate_utf8_bytes(&cleaned, 120).to_owned()
}

/// Validates a project directory candidate against `$HOME` and `bosun_home` containment rules
/// (`apps/bosund/src/projects/validate.ts`).
pub fn validate_project_path(
    path: &Path,
    home: &Path,
    bosun_home: &Path,
) -> Result<PathBuf, &'static str> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err("invalid");
    }
    if !path.is_absolute() {
        return Err("not_absolute");
    }
    let real = fs::canonicalize(path).map_err(|e| match e.kind() {
        ErrorKind::PermissionDenied => "not_readable",
        _ => "not_found",
    })?;
    if !real.is_dir() {
        return Err("not_directory");
    }
    if fs::read_dir(&real).is_err() {
        return Err("not_readable");
    }
    let real_home = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let real_state = canonical_with_missing_suffix(bosun_home);

    if real == Path::new("/") || path_within(&real_home, &real) {
        return Err("too_broad");
    }
    if path_within(&real, &real_state) || path_within(&real_state, &real) {
        return Err("inside_bosun_home");
    }
    if denied_candidate_path(&real) {
        return Err("not_readable");
    }
    Ok(real)
}

// ---------------------------------------------------------------------------
// Bounded-Timeout Safe Git Execution
// ---------------------------------------------------------------------------

struct GitOutput {
    exit_code: Option<i32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    truncated: bool,
    timed_out: bool,
}

#[cfg(unix)]
fn run_git_raw_once(
    dir: &Path,
    args: &[&str],
    timeout: Duration,
    stdout_cap: usize,
    ignore_global_config: bool,
) -> Result<GitOutput, std::io::Error> {
    use std::os::fd::AsRawFd;

    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
        ])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if ignore_global_config {
        cmd.env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1");
    }

    let mut child = cmd.spawn()?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| std::io::Error::new(ErrorKind::Other, "missing git stdout"))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| std::io::Error::new(ErrorKind::Other, "missing git stderr"))?;

    let out_fd = stdout.as_raw_fd();
    let err_fd = stderr.as_raw_fd();
    // SAFETY: `out_fd` and `err_fd` are valid pipe descriptors owned by `stdout` and `stderr`.
    let out_flags = unsafe { libc::fcntl(out_fd, libc::F_GETFL) };
    let err_flags = unsafe { libc::fcntl(err_fd, libc::F_GETFL) };
    if out_flags < 0
        || err_flags < 0
        || unsafe { libc::fcntl(out_fd, libc::F_SETFL, out_flags | libc::O_NONBLOCK) } < 0
        || unsafe { libc::fcntl(err_fd, libc::F_SETFL, err_flags | libc::O_NONBLOCK) } < 0
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err(std::io::Error::new(ErrorKind::Other, "fcntl O_NONBLOCK failed"));
    }

    let deadline = Instant::now() + timeout;
    let mut out_bytes = Vec::new();
    let mut err_bytes = Vec::new();
    let mut buf = [0u8; 4096];
    let mut out_eof = false;
    let mut err_eof = false;
    let mut truncated = false;

    loop {
        let mut progressed = false;
        if !out_eof {
            match stdout.read(&mut buf) {
                Ok(0) => out_eof = true,
                Ok(n) => {
                    progressed = true;
                    let remaining = stdout_cap.saturating_sub(out_bytes.len());
                    if remaining > 0 {
                        let take = n.min(remaining);
                        out_bytes.extend_from_slice(&buf[..take]);
                        if take < n {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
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
                    progressed = true;
                    let remaining = 4096usize.saturating_sub(err_bytes.len());
                    if remaining > 0 {
                        err_bytes.extend_from_slice(&buf[..n.min(remaining)]);
                    }
                }
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
                Err(_) => err_eof = true,
            }
        }
        if progressed {
            continue;
        }

        if let Ok(Some(status)) = child.try_wait() {
            while !out_eof {
                match stdout.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let remaining = stdout_cap.saturating_sub(out_bytes.len());
                        if remaining > 0 {
                            let take = n.min(remaining);
                            out_bytes.extend_from_slice(&buf[..take]);
                            if take < n {
                                truncated = true;
                            }
                        } else {
                            truncated = true;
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
            return Ok(GitOutput {
                exit_code: status.code(),
                stdout: out_bytes,
                stderr: err_bytes,
                truncated,
                timed_out: false,
            });
        }

        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(GitOutput {
                exit_code: None,
                stdout: out_bytes,
                stderr: err_bytes,
                truncated,
                timed_out: true,
            });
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

#[cfg(not(unix))]
fn run_git_raw_once(
    dir: &Path,
    args: &[&str],
    _timeout: Duration,
    stdout_cap: usize,
    ignore_global_config: bool,
) -> Result<GitOutput, std::io::Error> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
        ])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if ignore_global_config {
        cmd.env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1");
    }
    let out = cmd.output()?;
    let truncated = out.stdout.len() > stdout_cap;
    let mut stdout = out.stdout;
    if truncated {
        stdout.truncate(stdout_cap);
    }
    Ok(GitOutput {
        exit_code: out.status.code(),
        stdout,
        stderr: out.stderr,
        truncated,
        timed_out: false,
    })
}

fn run_git_raw(dir: &Path, args: &[&str], timeout: Duration, stdout_cap: usize) -> Option<GitOutput> {
    let first = run_git_raw_once(dir, args, timeout, stdout_cap, false).ok()?;
    if first.exit_code == Some(0) || first.timed_out {
        return Some(first);
    }
    let stderr_str = String::from_utf8_lossy(&first.stderr);
    if stderr_str.contains("unable to access")
        || stderr_str.contains("Operation not permitted")
        || stderr_str.contains("Permission denied")
    {
        if let Ok(second) = run_git_raw_once(dir, args, timeout, stdout_cap, true) {
            return Some(second);
        }
    }
    Some(first)
}

/// The exit code and the whole output, or nothing when Git took too long or said too much.
pub(crate) fn git(dir: &Path, args: &[&str], timeout: Duration) -> Option<(i32, Vec<u8>)> {
    let out = run_git_raw(dir, args, timeout, 64 * 1024 * 1024)?;
    (!out.timed_out && !out.truncated).then_some((out.exit_code?, out.stdout))
}

/// Git's status omits changes that an assume-unchanged or skip-worktree flag masks.
pub(crate) fn index_is_visible(dir: &Path) -> bool {
    let Some((0, out)) = git(dir, &["ls-files", "-v", "-z"], GIT_READ_TIMEOUT) else { return false };
    !out.split(|byte| *byte == 0).any(|entry| entry.first().is_some_and(|tag| *tag == b'S' || tag.is_ascii_lowercase()))
}

fn run_git_text(dir: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    let out = run_git_raw(dir, args, timeout, GIT_PORCELAIN_CAP_BYTES)?;
    if out.timed_out || out.exit_code != Some(0) || out.truncated {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

fn is_primary_git_checkout(dir: &Path) -> bool {
    let Some(out) = run_git_text(
        dir,
        &["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
        GIT_STATUS_TIMEOUT,
    ) else {
        return false;
    };
    let mut lines = out.lines();
    let (Some(wt), Some(common), None) = (lines.next(), lines.next(), lines.next()) else {
        return false;
    };
    match (fs::canonicalize(wt), fs::canonicalize(common)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn probe_git_info(dir: &Path) -> Option<(PathBuf, Option<String>, Option<String>)> {
    let top = run_git_text(dir, &["rev-parse", "--show-toplevel"], GIT_STATUS_TIMEOUT)?;
    let top = top.trim_end_matches('\n');
    if top.is_empty() {
        return None;
    }
    let root = fs::canonicalize(top).unwrap_or_else(|_| PathBuf::from(top));
    let remote = run_git_text(&root, &["remote", "get-url", "origin"], GIT_STATUS_TIMEOUT)
        .and_then(|raw| remote_identity(&raw))
        .or_else(|| {
            let remotes = run_git_text(&root, &["remote"], GIT_STATUS_TIMEOUT)?;
            let first = remotes.lines().next()?.trim();
            if first.is_empty() {
                return None;
            }
            let raw = run_git_text(
                &root,
                &["remote", "get-url", "--", first],
                GIT_STATUS_TIMEOUT,
            )?;
            remote_identity(&raw)
        });
    let branch = run_git_text(&root, &["branch", "--show-current"], GIT_STATUS_TIMEOUT)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    Some((root, remote, branch))
}

/// Optional ahead/behind counts relative to upstream (`@{upstream}`), if configured.
pub fn probe_branch_ahead_behind(dir: &Path) -> Option<(u64, u64)> {
    let out = run_git_text(
        dir,
        &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
        GIT_STATUS_TIMEOUT,
    )?;
    let mut parts = out.split_whitespace();
    let ahead = parts.next()?.parse::<u64>().ok()?;
    let behind = parts.next()?.parse::<u64>().ok()?;
    Some((ahead, behind))
}

// ---------------------------------------------------------------------------
// 1. Project Folders (`project_folders`, `project_folder_add`) & Discovery (`project_add`)
// ---------------------------------------------------------------------------

/// Wire-compatible with `packages/protocol/src/project-folders.ts:ProjectFolders` (`readProjectFolders`).
///
/// Closed 4-key object: `{ folder, names, more, canAdd }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFolders {
    pub folder: String,
    pub names: Vec<String>,
    pub more: bool,
    pub can_add: bool,
}

/// Local metadata about a browsed folder (for internal inspection; never appended to wire
/// `ProjectFolders`, which is strictly closed to 4 keys by `readProjectFolders`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderStatus {
    pub is_git_repo: bool,
    pub registered_project_id: Option<String>,
    pub remote: Option<String>,
    pub branch: Option<String>,
}

/// Probes Git status and registration state of a local folder.
pub fn inspect_folder_status(dir: &Path, projects: &ProjectRegistry) -> FolderStatus {
    let canonical = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let canonical_str = canonical.to_string_lossy();
    let registered_project_id = projects
        .list()
        .into_iter()
        .find(|p| p.path == canonical_str)
        .map(|p| p.id);
    match probe_git_info(&canonical) {
        Some((_, remote, branch)) => FolderStatus {
            is_git_repo: true,
            registered_project_id,
            remote,
            branch,
        },
        None => FolderStatus {
            is_git_repo: false,
            registered_project_id,
            remote: None,
            branch: None,
        },
    }
}

#[derive(Debug, Clone)]
struct FolderPage {
    path: PathBuf,
    identity: DirIdentity,
    names: Vec<String>,
    more: bool,
    can_add: bool,
    expires_at: i64,
    client: Option<String>,
}

/// Short-lived opaque folder page browser matching `apps/bosund/src/projects/browser.ts`.
pub struct ProjectFolderBrowser {
    pages: Mutex<HashMap<String, FolderPage>>,
}

impl Default for ProjectFolderBrowser {
    fn default() -> Self {
        Self::new()
    }
}

impl ProjectFolderBrowser {
    pub fn new() -> Self {
        Self {
            pages: Mutex::new(HashMap::new()),
        }
    }

    pub fn list_folders(
        &self,
        body: &Value,
        home: &Path,
        bosun_home: &Path,
        _projects: &ProjectRegistry,
        client: Option<&str>,
    ) -> Result<ProjectFolders, &'static str> {
        let map = body.as_object().ok_or("invalid")?;
        if let Some(op) = map.get("op") {
            if op.as_str() != Some("project_folders") {
                return Err("invalid");
            }
        }
        for key in map.keys() {
            if !matches!(
                key.as_str(),
                "op" | "expiresAt" | "folder" | "child" | "next" | "ckpt"
            ) {
                return Err("invalid");
            }
        }

        let now = now_ms();
        validate_optional_expires_at(map, now, FOLDER_EXPIRES_MAX_AHEAD_MS, client.is_some())?;

        let folder = match map.get("folder") {
            None => None,
            Some(v) => {
                let s = v.as_str().ok_or("invalid")?;
                if !is_folder_token(s) {
                    return Err("invalid");
                }
                Some(s)
            }
        };
        let child = match map.get("child") {
            None => None,
            Some(v) => {
                let n = v.as_u64().ok_or("invalid")?;
                if n > MAX_SAFE_INTEGER {
                    return Err("invalid");
                }
                Some(usize::try_from(n).map_err(|_| "invalid")?)
            }
        };
        let next = match map.get("next") {
            None => false,
            Some(v) => {
                if v.as_bool() != Some(true) {
                    return Err("invalid");
                }
                true
            }
        };

        if next && child.is_some() {
            return Err("invalid");
        }
        if folder.is_some() != (child.is_some() || next) {
            return Err("invalid");
        }

        let page = if let Some(token) = folder {
            let guard = self.pages.lock().map_err(|_| "unavailable")?;
            let found = guard.get(token).cloned().ok_or("unknown_candidate")?;
            if found.expires_at <= now {
                return Err("unknown_candidate");
            }
            if let Some(expected_client) = client {
                if found.client.as_deref() != Some(expected_client) {
                    return Err("unknown_candidate");
                }
            }
            if symlink_dir_identity(&found.path) != Some(found.identity) {
                return Err("unknown_candidate");
            }
            Some(found)
        } else {
            None
        };

        if !home.is_absolute() {
            return Err("not_readable");
        }
        let real_home = fs::canonicalize(home).map_err(|_| "not_readable")?;
        let real_state = canonical_with_missing_suffix(bosun_home);
        if real_home == Path::new("/") || path_within(&real_home, &real_state) {
            return Err("not_readable");
        }

        let (target_path, after): (PathBuf, Option<String>) = match (&page, child, next) {
            (None, None, false) => (real_home.clone(), None),
            (Some(p), Some(idx), false) => {
                let selected = p.names.get(idx).ok_or("invalid")?;
                (p.path.join(selected), None)
            }
            (Some(p), None, true) => {
                if !p.more {
                    return Err("invalid");
                }
                let last = p.names.last().cloned().ok_or("invalid")?;
                (p.path.clone(), Some(last))
            }
            _ => return Err("invalid"),
        };

        // Ensure target is a real directory (not a symlink) and strictly contained in `$HOME`.
        let target_identity = symlink_dir_identity(&target_path).ok_or("not_readable")?;
        let canonical_target = fs::canonicalize(&target_path).map_err(|_| "not_readable")?;
        if canonical_target != target_path
            || !path_within(&canonical_target, &real_home)
            || path_within(&canonical_target, &real_state)
            || denied_candidate_path(&canonical_target)
        {
            return Err("not_readable");
        }

        let read_dir = fs::read_dir(&canonical_target).map_err(|_| "not_readable")?;
        let mac_library = real_home.join("Library");
        let mut names = Vec::new();
        for entry_res in read_dir {
            let Ok(entry) = entry_res else {
                continue;
            };
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            // `file_type().is_dir()` does not follow symlinks, matching Node's `Dirent.isDirectory()`.
            if !ft.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !is_folder_name(&name) || denied_project_component(&name) {
                continue;
            }
            let child_path = canonical_target.join(&name);
            if path_within(&child_path, &real_state) {
                continue;
            }
            if canonical_target == mac_library && name == "Keychains" {
                continue;
            }
            if let Some(ref after_name) = after {
                if natural_cmp(&name, after_name) != Ordering::Greater {
                    continue;
                }
            }
            names.push(name);
        }
        names.sort_by(|a, b| natural_cmp(a, b));

        // Recheck directory identity after reading entries.
        if symlink_dir_identity(&canonical_target) != Some(target_identity) {
            return Err("not_readable");
        }

        let more = names.len() > FOLDER_PAGE_SIZE;
        let page_names: Vec<String> = names.into_iter().take(FOLDER_PAGE_SIZE).collect();
        let can_add = canonical_target != real_home
            && !path_within(&real_state, &canonical_target)
            && !path_within(&canonical_target, &real_state);

        let token = b64u(&random_bytes::<18>());
        debug_assert!(is_folder_token(&token));

        let listing = ProjectFolders {
            folder: token.clone(),
            names: page_names.clone(),
            more,
            can_add,
        };

        let stored = FolderPage {
            path: canonical_target,
            identity: target_identity,
            names: page_names,
            more,
            can_add,
            expires_at: now + FOLDER_PAGE_TTL_MS,
            client: client.map(str::to_owned),
        };

        let mut guard = self.pages.lock().map_err(|_| "unavailable")?;
        guard.retain(|_, v| v.expires_at > now);
        while guard.len() >= MAX_FOLDER_PAGES {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, v)| v.expires_at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            } else {
                break;
            }
        }
        guard.insert(token, stored);
        Ok(listing)
    }

    pub fn add_folder(
        &self,
        body: &Value,
        home: &Path,
        bosun_home: &Path,
        projects: &ProjectRegistry,
        client: Option<&str>,
    ) -> Result<(String, bool), &'static str> {
        let map = body.as_object().ok_or("invalid")?;
        if let Some(op) = map.get("op") {
            if op.as_str() != Some("project_folder_add") {
                return Err("invalid");
            }
        }
        for key in map.keys() {
            if !matches!(key.as_str(), "op" | "expiresAt" | "folder" | "ckpt") {
                return Err("invalid");
            }
        }

        let now = now_ms();
        validate_optional_expires_at(map, now, FOLDER_EXPIRES_MAX_AHEAD_MS, client.is_some())?;

        let token = map.get("folder").and_then(Value::as_str).ok_or("invalid")?;
        if !is_folder_token(token) {
            return Err("invalid");
        }

        let page = {
            let guard = self.pages.lock().map_err(|_| "unavailable")?;
            guard.get(token).cloned().ok_or("unknown_candidate")?
        };
        if page.expires_at <= now {
            return Err("unknown_candidate");
        }
        if let Some(expected_client) = client {
            if page.client.as_deref() != Some(expected_client) {
                return Err("unknown_candidate");
            }
        }
        if symlink_dir_identity(&page.path) != Some(page.identity) {
            return Err("unknown_candidate");
        }
        if !page.can_add {
            return Err("not_readable");
        }

        let real_home = fs::canonicalize(home).map_err(|_| "not_readable")?;
        let validated = validate_project_path(&page.path, home, bosun_home)?;
        if !path_within(&validated, &real_home) || validated == real_home {
            return Err("not_readable");
        }
        if symlink_dir_identity(&validated) != Some(page.identity) {
            return Err("unknown_candidate");
        }

        let (entry, duplicate) = projects
            .add_path(&validated, Some("picked"))
            .map_err(|_| "not_readable")?;
        Ok((entry.id, duplicate))
    }

    /// Resolves a page handle to the directory in which `project_clone` makes a new folder.
    /// Unlike a registered project, that can be the home itself or a parent of the state directory.
    pub(crate) fn open_folder(
        &self,
        map: &Map<String, Value>,
        home: &Path,
        bosun_home: &Path,
    ) -> Result<PathBuf, &'static str> {
        let now = now_ms();
        validate_optional_expires_at(map, now, FOLDER_EXPIRES_MAX_AHEAD_MS, true)?;
        let token = map.get("folder").and_then(Value::as_str).ok_or("invalid")?;
        if !is_folder_token(token) {
            return Err("invalid");
        }
        let page = {
            let guard = self.pages.lock().map_err(|_| "unavailable")?;
            guard.get(token).cloned().ok_or("unknown_candidate")?
        };
        if page.expires_at <= now || symlink_dir_identity(&page.path) != Some(page.identity) {
            return Err("unknown_candidate");
        }
        let real_home = fs::canonicalize(home).map_err(|_| "not_readable")?;
        let real = fs::canonicalize(&page.path).map_err(|_| "not_readable")?;
        if symlink_dir_identity(&real) != Some(page.identity) {
            return Err("unknown_candidate");
        }
        if !path_within(&real, &real_home)
            || path_within(&real, &canonical_with_missing_suffix(bosun_home))
            || denied_candidate_path(&real)
        {
            return Err("not_readable");
        }
        Ok(real)
    }
}

static DEFAULT_FOLDER_BROWSER: LazyLock<ProjectFolderBrowser> =
    LazyLock::new(ProjectFolderBrowser::new);

fn validate_optional_expires_at(
    map: &Map<String, Value>,
    now: i64,
    max_ahead_ms: i64,
    required: bool,
) -> Result<(), &'static str> {
    match map.get("expiresAt") {
        None if required => Err("invalid"),
        None => Ok(()),
        Some(v) => {
            let exp = v.as_i64().ok_or("invalid")?;
            if exp < 0 || exp as u64 > MAX_SAFE_INTEGER {
                return Err("invalid");
            }
            if exp > now.saturating_add(max_ahead_ms) {
                return Err("invalid");
            }
            if exp <= now {
                return Err("expired");
            }
            Ok(())
        }
    }
}

/// Handles `project_folders` using the default folder browser, returning the exact 4-key
/// `ProjectFolders` JSON accepted by `readProjectFolders` / `parseCommandResult(body).projectFolders`.
pub fn handle_project_folders(
    body: &Value,
    home: &Path,
    projects: &ProjectRegistry,
) -> Result<Value, &'static str> {
    let bosun_home = projects
        .file_path()
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".bosun"));
    let listing =
        DEFAULT_FOLDER_BROWSER.list_folders(body, home, &bosun_home, projects, None)?;
    serde_json::to_value(&listing).map_err(|_| "internal_error")
}

/// Handles `project_folder_add`: verifies the opaque folder token issued by `project_folders`,
/// validates strict containment inside `$HOME` (not `/`, `$HOME`, or overlapping `bosun_home`),
/// registers via `projects.add_path`, and returns `(project_id, duplicate)`.
pub fn handle_project_folder_add(
    body: &Value,
    home: &Path,
    bosun_home: &Path,
    projects: &ProjectRegistry,
) -> Result<(String, bool), &'static str> {
    DEFAULT_FOLDER_BROWSER.add_folder(body, home, bosun_home, projects, None)
}

// ---------------------------------------------------------------------------
// Project Candidate Discovery (`project_add`)
// ---------------------------------------------------------------------------

/// Wire-compatible with `packages/identity/src/discovery.ts:DiscoveredProject` (`readDiscoveredProjects`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProject {
    pub candidate: String,
    pub name: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub last_used_at: i64,
    pub runtimes: Vec<String>,
}

static CANDIDATE_PATH_CACHE: LazyLock<Mutex<HashMap<String, PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Computes a deterministic `cand_<26 base32 chars>` candidate ID matching
/// `apps/bosund/src/inventory/discovery.ts:candidateId`.
pub fn candidate_id_for_path(secret: Option<&[u8]>, canonical_path: &str) -> String {
    let input = format!("bosun/project-candidate/v0\0{canonical_path}");
    let digest = match secret {
        Some(key) => hmac_sha256(key, input.as_bytes()),
        None => sha256_parts(&[input.as_bytes()]),
    };
    let encoded = base32_encode(&digest);
    let id = format!("cand_{}", &encoded[..26]);
    debug_assert!(is_candidate_id(&id));
    id
}

fn default_ignore_roots(canonical_home: &Path) -> Vec<PathBuf> {
    let raw_roots = [
        std::env::temp_dir(),
        PathBuf::from("/tmp"),
        PathBuf::from("/private/tmp"),
        PathBuf::from("/var/folders"),
        PathBuf::from("/private/var/folders"),
    ];
    let mut out = Vec::new();
    for root in raw_roots {
        let mut variants = vec![root.clone()];
        if let Ok(real) = fs::canonicalize(&root) {
            if real != root {
                variants.push(real);
            }
        }
        for v in variants {
            // Never ignore an ancestor of `home` (e.g. tempdir-based test homes under `/var/folders`).
            if !path_within(canonical_home, &v) && !out.contains(&v) {
                out.push(v);
            }
        }
    }
    out
}

fn read_head_lines(path: &Path, max_bytes: usize) -> Vec<String> {
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let mut buf = Vec::with_capacity(max_bytes.min(8192));
    let mut chunk = [0u8; 4096];
    while buf.len() < max_bytes {
        let to_read = (max_bytes - buf.len()).min(chunk.len());
        match file.read(&mut chunk[..to_read]) {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    let text = String::from_utf8_lossy(&buf);
    text.split('\n').map(str::to_owned).collect()
}

fn parse_claude_cwd(lines: &[String]) -> Option<String> {
    for line in lines {
        if !line.starts_with('{') {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(cwd) = val.get("cwd").and_then(Value::as_str) {
            if !cwd.is_empty() {
                return Some(cwd.to_owned());
            }
        }
    }
    None
}

fn parse_codex_cwd(lines: &[String]) -> Option<String> {
    for line in lines.iter().take(5) {
        if !line.starts_with('{') {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if val.get("type").and_then(Value::as_str) != Some("session_meta") {
            continue;
        }
        if let Some(cwd) = val
            .get("payload")
            .and_then(|p| p.get("cwd"))
            .and_then(Value::as_str)
        {
            if !cwd.is_empty() {
                return Some(cwd.to_owned());
            }
        }
    }
    None
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(dur.as_millis()).ok()
}

fn collect_claude_session_files(projects_dir: &Path, cutoff_ms: i64) -> Vec<(PathBuf, i64)> {
    let mut found = Vec::new();
    let Ok(dirs) = fs::read_dir(projects_dir) else {
        return found;
    };
    for dir_entry in dirs.flatten() {
        let Ok(ft) = dir_entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(dir_entry.path()) else {
            continue;
        };
        for file_entry in files.flatten() {
            let Ok(fft) = file_entry.file_type() else {
                continue;
            };
            if !fft.is_file() {
                continue;
            }
            let path = file_entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            if let Some(mtime) = file_mtime_ms(&path) {
                if mtime >= cutoff_ms {
                    found.push((path, mtime));
                }
            }
        }
    }
    found.sort_by(|a, b| b.1.cmp(&a.1));
    found.truncate(DISCOVERY_MAX_FILES_PER_RUNTIME);
    found
}

fn collect_codex_session_files(sessions_dir: &Path, cutoff_ms: i64) -> Vec<(PathBuf, i64)> {
    let mut found = Vec::new();
    let mut stack = vec![(sessions_dir.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > 6 {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if ft.is_dir() {
                stack.push((path, depth + 1));
            } else if ft.is_file() {
                let name = entry.file_name();
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                if name_str.starts_with("rollout-") && name_str.ends_with(".jsonl") {
                    if let Some(mtime) = file_mtime_ms(&path) {
                        if mtime >= cutoff_ms {
                            found.push((path, mtime));
                        }
                    }
                }
            }
        }
    }
    found.sort_by(|a, b| b.1.cmp(&a.1));
    found.truncate(DISCOVERY_MAX_FILES_PER_RUNTIME);
    found
}

/// macOS asks the person before a program reads these folders. Nothing may touch them until the person picks a
/// project there, because nobody could know why the question comes.
fn system_asks_first(home: &Path, path: &Path) -> bool {
    path.starts_with("/Volumes")
        || ["Desktop", "Documents", "Downloads", "Library/Mobile Documents"].iter().any(|dir| path.starts_with(home.join(dir)))
}

/// Whether a folder that an agent worked in may be shown, without a question from the system.
pub(crate) fn may_show_folder(path: &Path, home: &Path, bosun_home: &Path) -> bool {
    if cfg!(target_os = "macos") && system_asks_first(home, path) {
        return !denied_candidate_path(path);
    }
    validate_project_path(path, home, bosun_home).is_ok()
}

/// Scans `~/.claude/projects` and `~/.codex/sessions` (read-only, V1 runtimes only) for recent
/// project directories matching `packages/identity/src/discovery.ts:readDiscoveredProjects`.
///
/// Strictly never reads Antigravity databases or OAuth token files.
pub fn discover_project_candidates(home: &Path, projects: &ProjectRegistry) -> Vec<Value> {
    discover_project_candidates_with_secret(home, projects, None)
}

/// Same as [`discover_project_candidates`], optionally deriving `cand_...` IDs using an account key
/// secret (HMAC-SHA256) matching `apps/bosund/src/inventory/discovery.ts:candidateId`.
pub fn discover_project_candidates_with_secret(
    home: &Path,
    projects: &ProjectRegistry,
    secret: Option<&[u8]>,
) -> Vec<Value> {
    let real_home = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let bosun_home = projects
        .file_path()
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| real_home.join(".bosun"));
    let ignore_roots = default_ignore_roots(&real_home);
    let registered: HashSet<String> = projects.list().into_iter().map(|p| p.path).collect();
    let cutoff = now_ms().saturating_sub(DISCOVERY_MAX_AGE_MS);

    let mut raw_sessions: Vec<(String, &'static str, i64)> = Vec::new();

    // 1. Claude Code: <home>/.claude/projects/*/*.jsonl
    let claude_root = real_home.join(".claude").join("projects");
    for (file, mtime) in collect_claude_session_files(&claude_root, cutoff) {
        let lines = read_head_lines(&file, DISCOVERY_HEAD_BYTES);
        if let Some(cwd) = parse_claude_cwd(&lines) {
            raw_sessions.push((cwd, "claude", mtime));
        }
    }

    // 2. Codex: <home>/.codex/sessions/**/rollout-*.jsonl
    let codex_root = real_home.join(".codex").join("sessions");
    for (file, mtime) in collect_codex_session_files(&codex_root, cutoff) {
        let lines = read_head_lines(&file, DISCOVERY_HEAD_BYTES);
        if let Some(cwd) = parse_codex_cwd(&lines) {
            raw_sessions.push((cwd, "codex", mtime));
        }
    }

    // Deduplicate raw (runtime, cwd) keeping newest mtime.
    let mut by_session_key: HashMap<(&'static str, String), i64> = HashMap::new();
    for (cwd, runtime, mtime) in raw_sessions {
        let p = Path::new(&cwd);
        if ignore_roots.iter().any(|root| path_within(p, root)) || denied_candidate_path(p) {
            continue;
        }
        let entry = by_session_key.entry((runtime, cwd)).or_insert(mtime);
        if mtime > *entry {
            *entry = mtime;
        }
    }

    let mut sessions: Vec<(String, &'static str, i64)> = by_session_key
        .into_iter()
        .map(|((rt, cwd), ts)| (cwd, rt, ts))
        .collect();
    sessions.sort_by(|a, b| b.2.cmp(&a.2));

    struct Accumulator {
        canonical: PathBuf,
        name: String,
        remote: Option<String>,
        branch: Option<String>,
        last_used_at: i64,
        runtimes: Vec<String>,
    }

    let mut by_path: HashMap<PathBuf, Accumulator> = HashMap::new();
    let mut git_cache: HashMap<PathBuf, Option<(PathBuf, Option<String>, Option<String>)>> =
        HashMap::new();
    let mut primary_cache: HashMap<PathBuf, bool> = HashMap::new();

    for (cwd, runtime, mtime) in sessions {
        // Known from the log alone. Adding it reads the folder and says so when it is no project.
        let unread = cfg!(target_os = "macos") && system_asks_first(&real_home, Path::new(&cwd));
        let validated = if unread {
            if projects.list().iter().any(|project| path_within(Path::new(&cwd), Path::new(&project.path))) {
                continue;
            }
            PathBuf::from(&cwd)
        } else {
            let Ok(validated) = validate_project_path(Path::new(&cwd), &real_home, &bosun_home) else {
                continue;
            };
            validated
        };
        if ignore_roots.iter().any(|root| path_within(&validated, root)) {
            continue;
        }

        let git_info = if unread {
            None
        } else {
            git_cache.entry(validated.clone()).or_insert_with(|| probe_git_info(&validated)).clone()
        };

        let (final_path, remote, branch) = match git_info {
            Some((repo_root, remote, branch)) => {
                if repo_root != validated
                    && validate_project_path(&repo_root, &real_home, &bosun_home).is_err()
                {
                    continue;
                }
                let is_primary = *primary_cache
                    .entry(repo_root.clone())
                    .or_insert_with(|| is_primary_git_checkout(&repo_root));
                if !is_primary {
                    continue;
                }
                (repo_root, remote, branch)
            }
            None => (validated, None, None),
        };

        let canonical_str = final_path.to_string_lossy().into_owned();
        if registered.contains(&canonical_str) {
            continue;
        }

        if let Some(existing) = by_path.get_mut(&final_path) {
            if !existing.runtimes.iter().any(|r| r == runtime) {
                existing.runtimes.push(runtime.to_owned());
            }
            if mtime > existing.last_used_at {
                existing.last_used_at = mtime;
            }
            continue;
        }

        let name = final_path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or("project")
            .to_owned();

        by_path.insert(
            final_path.clone(),
            Accumulator {
                canonical: final_path,
                name,
                remote,
                branch,
                last_used_at: mtime.max(0),
                runtimes: vec![runtime.to_owned()],
            },
        );
    }

    let mut items: Vec<Accumulator> = by_path.into_values().collect();
    items.sort_by(|a, b| {
        b.last_used_at
            .cmp(&a.last_used_at)
            .then_with(|| a.canonical.cmp(&b.canonical))
    });
    items.truncate(MAX_DISCOVERED_PROJECTS);

    let mut result = Vec::with_capacity(items.len());
    let mut cache_guard = CANDIDATE_PATH_CACHE.lock().ok();
    for item in items {
        let canonical_str = item.canonical.to_string_lossy().into_owned();
        let candidate = candidate_id_for_path(secret, &canonical_str);
        if let Some(ref mut cache) = cache_guard {
            if cache.len() >= MAX_CACHED_CANDIDATES {
                cache.clear();
            }
            cache.insert(candidate.clone(), item.canonical.clone());
        }
        let display_path = match item.canonical.strip_prefix(&real_home) {
            Ok(rel) if !rel.as_os_str().is_empty() => {
                format!("~/{}", rel.to_string_lossy())
            }
            _ => canonical_str,
        };
        let discovered = DiscoveredProject {
            candidate,
            name: item.name,
            path: display_path,
            remote: item.remote,
            branch: item.branch,
            last_used_at: item.last_used_at,
            runtimes: item.runtimes,
        };
        if let Ok(val) = serde_json::to_value(&discovered) {
            result.push(val);
        }
    }
    result
}

/// Registers a previously discovered candidate by its opaque `cand_...` ID.
///
/// Returns `Ok((project_id, duplicate))` where callers emit:
/// - `duplicate == false` -> `{ outcome: "accepted", disposition: "applied", project }`
/// - `duplicate == true` -> `{ outcome: "rejected", reason: "duplicate", project }`
pub fn handle_project_add_candidate(
    candidate_id: &str,
    candidates: &[Value],
    projects: &ProjectRegistry,
) -> Result<(String, bool), &'static str> {
    if !is_candidate_id(candidate_id) {
        return Err("invalid");
    }
    let found = candidates
        .iter()
        .find(|c| c.get("candidate").and_then(Value::as_str) == Some(candidate_id))
        .ok_or("unknown_candidate")?;

    let cached_path = CANDIDATE_PATH_CACHE
        .lock()
        .ok()
        .and_then(|cache| cache.get(candidate_id).cloned());

    let raw_path = found.get("path").and_then(Value::as_str).ok_or("invalid")?;
    let home = user_home();
    let target_path = if let Some(cached) = cached_path {
        cached
    } else if let Some(rel) = raw_path.strip_prefix("~/") {
        home.join(rel)
    } else {
        PathBuf::from(raw_path)
    };

    let bosun_home = projects
        .file_path()
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".bosun"));
    // Determine effective home boundary: if `raw_path` was `~/rel` and we resolved via cache,
    // infer the discovery home from `target_path` stripping `rel`.
    let effective_home = if let Some(rel) = raw_path.strip_prefix("~/") {
        let rel_components = Path::new(rel).components().count();
        let mut inferred = target_path.clone();
        let mut ok = true;
        for _ in 0..rel_components {
            if !inferred.pop() {
                ok = false;
                break;
            }
        }
        if ok && !inferred.as_os_str().is_empty() {
            inferred
        } else {
            home
        }
    } else {
        home
    };

    let validated = validate_project_path(&target_path, &effective_home, &bosun_home)
        .map_err(|_| "not_readable")?;
    // A folder that was not read before may be inside of the repository.
    let validated = match probe_git_info(&validated) {
        Some((root, ..)) if is_primary_git_checkout(&root) => {
            validate_project_path(&root, &effective_home, &bosun_home).unwrap_or(validated)
        }
        _ => validated,
    };
    let (entry, duplicate) = projects
        .add_path(&validated, Some("discovered"))
        .map_err(|_| "not_readable")?;
    Ok((entry.id, duplicate))
}

// ---------------------------------------------------------------------------
// 2. Workspaces & Git Worktrees (`project_workspaces`, `workspace_action`,
//    `workspace_cleanup_settings`)
// ---------------------------------------------------------------------------

/// Matches `packages/protocol/src/workspace.ts:ProjectCheckout`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCheckout {
    pub branch: Option<String>,
    pub head: String,
    pub dirty: Option<bool>,
    pub threads: Vec<String>,
    pub thread_count: usize,
}

/// Matches `packages/protocol/src/workspace.ts:ProjectWorktree`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorktree {
    pub worktree: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<bool>,
    pub branch: Option<String>,
    pub head: String,
    pub dirty: Option<bool>,
    pub threads: Vec<String>,
    pub thread_count: usize,
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked: Option<String>,
    pub attached_count: usize,
    pub last_used_at: Option<i64>,
}

/// Matches `packages/protocol/src/workspace.ts:ProjectBranch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBranch {
    #[serde(rename = "ref")]
    pub ref_name: String,
    pub head: String,
    pub at: i64,
}

/// Matches `packages/protocol/src/workspace.ts:ProjectCommit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCommit {
    pub commit: String,
    pub subject: String,
    pub at: i64,
}

/// Matches `packages/protocol/src/workspace.ts:RetainedWorktree`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetainedWorktree {
    pub worktree: String,
    pub owner: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<bool>,
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    pub attached_count: usize,
}

/// Matches `packages/protocol/src/workspace.ts:ProjectWorkspaces["truncated"]`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorkspacesTruncated {
    pub worktrees: bool,
    pub branches: bool,
    pub commits: bool,
    pub retained: bool,
}

/// Wire-compatible with `packages/protocol/src/workspace.ts:ProjectWorkspaces` (`readProjectWorkspaces`).
///
/// Strictly omits any path/directory/root/location keys and enforces the 64 KiB canonical JSON cap.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorkspaces {
    pub checkout: ProjectCheckout,
    pub worktrees: Vec<ProjectWorktree>,
    pub branches: Vec<ProjectBranch>,
    pub commits: Vec<ProjectCommit>,
    pub retained: Vec<RetainedWorktree>,
    pub truncated: ProjectWorkspacesTruncated,
}

#[derive(Debug, Clone)]
pub(crate) struct ParsedGitWorktree {
    pub(crate) path: PathBuf,
    pub(crate) head: String,
    pub(crate) branch: Option<String>,
    pub(crate) locked: bool,
}

pub(crate) fn parse_git_worktrees_porcelain(dir: &Path) -> Result<Vec<ParsedGitWorktree>, &'static str> {
    let out = run_git_raw(
        dir,
        &["worktree", "list", "--porcelain", "-z"],
        GIT_READ_TIMEOUT,
        GIT_PORCELAIN_CAP_BYTES,
    )
    .ok_or("unavailable")?;
    if out.timed_out || out.exit_code != Some(0) || out.truncated {
        return Err("unavailable");
    }
    let text = String::from_utf8(out.stdout).map_err(|_| "unavailable")?;
    if text.contains('\u{fffd}') || (!text.is_empty() && !text.ends_with('\0')) {
        return Err("unavailable");
    }

    let mut entries = Vec::new();
    for block in text.split("\0\0") {
        if block.is_empty() {
            continue;
        }
        let lines: Vec<&str> = block.split('\0').filter(|l| !l.is_empty()).collect();
        let Some(first) = lines.first() else {
            continue;
        };
        let Some(raw_path) = first.strip_prefix("worktree ") else {
            return Err("unavailable");
        };
        let wt_path = PathBuf::from(raw_path);
        if !wt_path.is_absolute() {
            return Err("unavailable");
        }
        let head = lines
            .iter()
            .find_map(|l| l.strip_prefix("HEAD "))
            .unwrap_or("")
            .to_owned();
        let branch = lines
            .iter()
            .find_map(|l| l.strip_prefix("branch "))
            .map(str::to_owned);
        let locked = lines
            .iter()
            .any(|l| *l == "locked" || l.starts_with("locked "));
        entries.push(ParsedGitWorktree {
            path: wt_path,
            head,
            branch,
            locked,
        });
    }
    Ok(entries)
}

pub(crate) fn probe_worktree_dirty(dir: &Path) -> Option<bool> {
    let out = run_git_raw(
        dir,
        &["status", "--porcelain=v2", "--untracked-files=normal"],
        GIT_STATUS_TIMEOUT,
        GIT_PORCELAIN_CAP_BYTES,
    )?;
    if out.timed_out || out.exit_code != Some(0) {
        return None;
    }
    Some(!out.stdout.is_empty())
}

fn linked_worktree_id(project_id: &str, worktree_path: &Path) -> String {
    let canonical = fs::canonicalize(worktree_path).unwrap_or_else(|_| worktree_path.to_path_buf());
    let digest = sha256_parts(&[
        b"bosun/linked-worktree/v1\0",
        project_id.as_bytes(),
        b"\0",
        canonical.to_string_lossy().as_bytes(),
    ]);
    let id = format!("wtl_{}", &base32_encode(&digest)[..26]);
    debug_assert!(is_worktree_id(&id));
    id
}

fn managed_worktree_thread_id(wt_path: &Path) -> Option<String> {
    let parent_name = wt_path.parent()?.file_name()?.to_str()?;
    if parent_name != "worktrees" {
        return None;
    }
    let name = wt_path.file_name()?.to_str()?;
    if is_worktree_id(name) && name.starts_with("thr_") {
        Some(name.to_owned())
    } else {
        None
    }
}

fn trim_project_workspaces_to_cap(result: &mut ProjectWorkspaces) {
    while canonical_bytes(result)
        .map(|b| b.len() > PROJECT_WORKSPACES_MAX_BYTES)
        .unwrap_or(false)
    {
        if result.retained.pop().is_some() {
            result.truncated.retained = true;
        } else if result.commits.pop().is_some() {
            result.truncated.commits = true;
        } else if result.branches.pop().is_some() {
            result.truncated.branches = true;
        } else if result.worktrees.pop().is_some() {
            result.truncated.worktrees = true;
        } else {
            break;
        }
    }
}

/// Lists Git worktrees, branches, and recent commits for a registered project root, returning the
/// exact `ProjectWorkspaces` JSON accepted by `readProjectWorkspaces` in `@bosun/protocol`.
pub fn list_project_workspaces(
    project_root: &Path,
    project_id: &str,
) -> Result<Value, &'static str> {
    if !is_project_id(project_id) {
        return Err("invalid");
    }
    let canonical_root = fs::canonicalize(project_root).map_err(|_| "not_a_repo")?;
    let top_out = run_git_raw(
        &canonical_root,
        &["rev-parse", "--show-toplevel"],
        GIT_READ_TIMEOUT,
        16 * 1024,
    )
    .ok_or("unavailable")?;
    if top_out.timed_out {
        return Err("unavailable");
    }
    if top_out.exit_code != Some(0) {
        return Err("not_a_repo");
    }
    let top_str = String::from_utf8(top_out.stdout)
        .map_err(|_| "not_a_repo")?
        .trim_end_matches('\n')
        .to_owned();
    let canonical_top = fs::canonicalize(&top_str).unwrap_or_else(|_| PathBuf::from(&top_str));
    if canonical_top != canonical_root {
        return Err("not_a_repo");
    }

    let head = run_git_text(
        &canonical_root,
        &["rev-parse", "--verify", "HEAD^{commit}"],
        GIT_READ_TIMEOUT,
    )
    .map(|s| s.trim().to_owned())
    .filter(|s| is_workspace_commit(s))
    .ok_or("unavailable")?;

    let main_branch = run_git_text(
        &canonical_root,
        &["symbolic-ref", "--quiet", "HEAD"],
        GIT_READ_TIMEOUT,
    )
    .map(|s| s.trim().to_owned())
    .filter(|s| is_publishable_ref(s));

    let main_dirty = probe_worktree_dirty(&canonical_root);
    let checkout = ProjectCheckout {
        branch: main_branch,
        head,
        dirty: main_dirty,
        threads: Vec::new(),
        thread_count: 0,
    };

    // Worktrees: entry 0 is the primary checkout; subsequent entries are linked/managed worktrees.
    let parsed_trees = parse_git_worktrees_porcelain(&canonical_root)?;
    let mut all_worktrees = Vec::new();
    let mut seen_ids = HashSet::new();
    for wt in parsed_trees.into_iter().skip(1) {
        if !is_workspace_commit(&wt.head) {
            continue;
        }
        let branch = match wt.branch {
            Some(ref b) if !is_publishable_ref(b) => continue,
            other => other,
        };
        let (worktree_id, source, owner, state, pinned) =
            if let Some(thr_id) = managed_worktree_thread_id(&wt.path) {
                (
                    thr_id.clone(),
                    "managed".to_owned(),
                    Some(thr_id),
                    Some("active".to_owned()),
                    Some(false),
                )
            } else {
                (
                    linked_worktree_id(project_id, &wt.path),
                    "linked".to_owned(),
                    None,
                    None,
                    None,
                )
            };
        if !seen_ids.insert(worktree_id.clone()) {
            continue;
        }
        let dirty = probe_worktree_dirty(&wt.path);
        all_worktrees.push(ProjectWorktree {
            worktree: worktree_id,
            source,
            owner,
            task: None,
            branch,
            head: wt.head,
            dirty,
            threads: Vec::new(),
            thread_count: 0,
            locked: wt.locked,
            state,
            pinned,
            blocked: None,
            attached_count: 0,
            last_used_at: None,
        });
    }
    all_worktrees.sort_by(|a, b| a.worktree.cmp(&b.worktree));
    let total_worktrees = all_worktrees.len();
    all_worktrees.truncate(MAX_WORKSPACE_WORKTREES);

    // Branches: local + remote refs, excluding symrefs, sorted by committer date desc.
    let refs_raw = run_git_text(
        &canonical_root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)",
            "refs/heads",
            "refs/remotes",
        ],
        GIT_READ_TIMEOUT,
    )
    .ok_or("unavailable")?;

    let mut listed_branches: Vec<ProjectBranch> = Vec::new();
    for line in refs_raw.lines() {
        if line.is_empty() {
            continue;
        }
        let mut fields = line.split('\0');
        let ref_name = fields.next().unwrap_or("");
        let commit = fields.next().unwrap_or("");
        let unix_secs = fields.next().unwrap_or("");
        let symref = fields.next().unwrap_or("");
        if !symref.is_empty() || !is_workspace_commit(commit) {
            continue;
        }
        if !(ref_name.starts_with("refs/heads/") || ref_name.starts_with("refs/remotes/")) {
            continue;
        }
        let Ok(secs) = unix_secs.parse::<i64>() else {
            continue;
        };
        let at = secs.max(0).saturating_mul(1_000);
        listed_branches.push(ProjectBranch {
            ref_name: ref_name.to_owned(),
            head: commit.to_owned(),
            at,
        });
    }
    listed_branches.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.ref_name.cmp(&b.ref_name)));
    let total_branches = listed_branches.len();
    let mut local_count = 0usize;
    let mut remote_count = 0usize;
    let mut branches = Vec::new();
    for b in listed_branches {
        if !is_publishable_ref(&b.ref_name) {
            continue;
        }
        if b.ref_name.starts_with("refs/heads/") {
            if local_count >= MAX_WORKSPACE_BRANCHES_PER_KIND {
                continue;
            }
            local_count += 1;
        } else {
            if remote_count >= MAX_WORKSPACE_BRANCHES_PER_KIND {
                continue;
            }
            remote_count += 1;
        }
        branches.push(b);
    }

    // Recent commits on first-parent history (request 31 to detect truncation at 30).
    let log_out = run_git_raw(
        &canonical_root,
        &[
            "log",
            "--first-parent",
            "-z",
            "--max-count=31",
            "--format=%H%x00%ct%x00%s",
            "HEAD",
            "--",
        ],
        GIT_READ_TIMEOUT,
        GIT_PORCELAIN_CAP_BYTES,
    )
    .ok_or("unavailable")?;
    if log_out.timed_out || log_out.exit_code != Some(0) {
        return Err("unavailable");
    }
    let log_text = String::from_utf8_lossy(&log_out.stdout);
    let log_fields: Vec<&str> = log_text.split('\0').collect();
    let mut history = Vec::new();
    let mut idx = 0usize;
    while idx + 2 < log_fields.len() {
        let sha = log_fields[idx];
        let secs_str = log_fields[idx + 1];
        let subj = log_fields[idx + 2];
        idx += 3;
        if !is_workspace_commit(sha) {
            continue;
        }
        let at = secs_str
            .parse::<i64>()
            .unwrap_or(0)
            .max(0)
            .saturating_mul(1_000);
        history.push(ProjectCommit {
            commit: sha.to_owned(),
            subject: sanitize_commit_subject(subj),
            at,
        });
    }
    let total_commits = history.len();
    let commits: Vec<ProjectCommit> = history.into_iter().take(MAX_WORKSPACE_COMMITS).collect();

    let mut result = ProjectWorkspaces {
        checkout,
        worktrees: all_worktrees,
        branches,
        commits,
        retained: Vec::new(),
        truncated: ProjectWorkspacesTruncated {
            worktrees: false,
            branches: false,
            commits: false,
            retained: false,
        },
    };
    result.truncated.worktrees = result.worktrees.len() < total_worktrees;
    result.truncated.branches = result.branches.len() < total_branches;
    result.truncated.commits = result.commits.len() < total_commits;

    trim_project_workspaces_to_cap(&mut result);
    serde_json::to_value(&result).map_err(|_| "internal_error")
}

/// Valid cleanup delay values matching `packages/protocol/src/workspace.ts:WORKSPACE_CLEANUP_DELAYS`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WorkspaceCleanupDelay {
    #[serde(rename = "off")]
    Off,
    #[serde(rename = "1h")]
    OneHour,
    #[serde(rename = "2h")]
    TwoHours,
    #[serde(rename = "6h")]
    SixHours,
    #[serde(rename = "24h")]
    TwentyFourHours,
}

impl Default for WorkspaceCleanupDelay {
    fn default() -> Self {
        Self::TwoHours
    }
}

impl WorkspaceCleanupDelay {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::OneHour => "1h",
            Self::TwoHours => "2h",
            Self::SixHours => "6h",
            Self::TwentyFourHours => "24h",
        }
    }

    pub const fn duration_ms(self) -> Option<u64> {
        match self {
            Self::Off => None,
            Self::OneHour => Some(3_600_000),
            Self::TwoHours => Some(7_200_000),
            Self::SixHours => Some(21_600_000),
            Self::TwentyFourHours => Some(86_400_000),
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "off" => Some(Self::Off),
            "1h" => Some(Self::OneHour),
            "2h" => Some(Self::TwoHours),
            "6h" => Some(Self::SixHours),
            "24h" => Some(Self::TwentyFourHours),
            _ => None,
        }
    }
}

const WORKSPACE_CLEANUP_FILE: &str = "workspace-cleanup.json";

/// Persistent workspace cleanup preferences supporting `workspace_cleanup_settings` and
/// `inventory.workspaceCleanup` (`{ after, bytes }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCleanupConfig {
    #[serde(default)]
    pub after: WorkspaceCleanupDelay,
    #[serde(default)]
    pub pinned: HashSet<String>,
}

impl Default for WorkspaceCleanupConfig {
    fn default() -> Self {
        Self {
            after: WorkspaceCleanupDelay::TwoHours,
            pinned: HashSet::new(),
        }
    }
}

impl WorkspaceCleanupConfig {
    pub fn load(bosun_home: &Path) -> Self {
        let path = bosun_home.join(WORKSPACE_CLEANUP_FILE);
        let Ok(raw) = fs::read_to_string(&path) else {
            return Self::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    pub fn save(&self, bosun_home: &Path) -> Result<(), &'static str> {
        create_private_dir(bosun_home).map_err(|_| "unavailable")?;
        let path = bosun_home.join(WORKSPACE_CLEANUP_FILE);
        let mut json = serde_json::to_string_pretty(self).map_err(|_| "internal_error")?;
        json.push('\n');
        atomic_write_private(&path, json.as_bytes(), 0o600).map_err(|_| "unavailable")
    }

    /// Validates and applies a `workspace_cleanup_settings` command body.
    pub fn apply_settings(
        &mut self,
        body: &Value,
        bosun_home: &Path,
    ) -> Result<Value, &'static str> {
        let cmd = parse_workspace_command(body)?;
        let WorkspaceCommand::CleanupSettings { after } = cmd else {
            return Err("invalid");
        };
        self.after = after;
        self.save(bosun_home)?;
        Ok(json!({
            "outcome": "accepted",
            "disposition": "applied",
            "after": self.after.as_str(),
        }))
    }

    /// Measures the bounded byte size of `<bosun_home>/worktrees`.
    /// Intended for background/async calculation rather than hot discovery paths.
    pub fn measure_worktrees_bytes(bosun_home: &Path) -> u64 {
        let wt_root = bosun_home.join("worktrees");
        measure_dir_bytes_bounded(&wt_root, MAX_SCRATCH_LIST_ENTRIES, u64::MAX)
            .0
            .unwrap_or(0)
    }

    /// Formats `{ "after": ..., "bytes": <u64> }` using a precomputed byte total.
    pub fn inventory_summary_with_bytes(&self, bytes: u64) -> Value {
        json!({
            "after": self.after.as_str(),
            "bytes": bytes,
        })
    }

    /// Returns `{ "after": ..., "bytes": <u64> }` matching `readWorkspaceCleanup` in `@bosun/protocol`.
    pub fn inventory_summary(&self, bosun_home: &Path) -> Value {
        self.inventory_summary_with_bytes(Self::measure_worktrees_bytes(bosun_home))
    }
}

/// Parsed wire workspace command matching `packages/protocol/src/workspace.ts:parseWorkspaceCommand`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceCommand {
    CleanupSettings {
        after: WorkspaceCleanupDelay,
    },
    CleanCompleted,
    Pin {
        workspace: String,
    },
    Unpin {
        workspace: String,
    },
    CleanNow {
        workspace: String,
    },
    Discard {
        workspace: String,
        discard_bind: String,
    },
}

/// Strictly validates `workspace_cleanup_settings` and `workspace_action` commands matching
/// `packages/protocol/src/workspace.ts:parseWorkspaceCommand` (tolerating optional `ckpt`).
pub fn parse_workspace_command(body: &Value) -> Result<WorkspaceCommand, &'static str> {
    let map = body.as_object().ok_or("invalid")?;
    let op = map.get("op").and_then(Value::as_str).ok_or("invalid")?;
    let non_ckpt_len = map.keys().filter(|k| k.as_str() != "ckpt").count();

    if op == "workspace_cleanup_settings" {
        if non_ckpt_len != 2 {
            return Err("invalid");
        }
        let after_str = map.get("after").and_then(Value::as_str).ok_or("invalid")?;
        let after = WorkspaceCleanupDelay::parse(after_str).ok_or("invalid")?;
        return Ok(WorkspaceCommand::CleanupSettings { after });
    }

    if op == "workspace_action" {
        let action = map.get("action").and_then(Value::as_str).ok_or("invalid")?;
        match action {
            "clean_completed" if non_ckpt_len == 2 => return Ok(WorkspaceCommand::CleanCompleted),
            "pin" | "unpin" | "clean_now" if non_ckpt_len == 3 => {
                let ws = map
                    .get("workspace")
                    .and_then(Value::as_str)
                    .filter(|s| is_wire_id(s))
                    .ok_or("invalid")?;
                return Ok(match action {
                    "pin" => WorkspaceCommand::Pin {
                        workspace: ws.to_owned(),
                    },
                    "unpin" => WorkspaceCommand::Unpin {
                        workspace: ws.to_owned(),
                    },
                    _ => WorkspaceCommand::CleanNow {
                        workspace: ws.to_owned(),
                    },
                });
            }
            "discard" if non_ckpt_len == 4 => {
                let ws = map
                    .get("workspace")
                    .and_then(Value::as_str)
                    .filter(|s| is_wire_id(s))
                    .ok_or("invalid")?;
                let bind = map
                    .get("discardBind")
                    .and_then(Value::as_str)
                    .filter(|s| is_discard_bind(s))
                    .ok_or("invalid")?;
                return Ok(WorkspaceCommand::Discard {
                    workspace: ws.to_owned(),
                    discard_bind: bind.to_owned(),
                });
            }
            _ => return Err("invalid"),
        }
    }

    Err("invalid")
}

fn validate_git_ref_arg(raw: &str) -> Result<&str, &'static str> {
    if raw.is_empty()
        || raw.len() > 1024
        || raw.contains('\0')
        || raw.starts_with('-')
        || raw.chars().any(char::is_control)
    {
        return Err("invalid_base");
    }
    Ok(raw)
}

static MAKING_WORKTREES: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Marks a repository while a worktree of it is made.
struct MakesWorktree(PathBuf);

impl MakesWorktree {
    fn new(root: &Path) -> Self {
        MAKING_WORKTREES.lock().unwrap().push(root.to_path_buf());
        Self(root.to_path_buf())
    }
}

impl Drop for MakesWorktree {
    fn drop(&mut self) {
        let mut making = MAKING_WORKTREES.lock().unwrap();
        if let Some(at) = making.iter().position(|root| *root == self.0) {
            making.swap_remove(at);
        }
    }
}

pub(crate) fn makes_worktree(root: &Path) -> bool {
    MAKING_WORKTREES.lock().unwrap().iter().any(|other| other == root)
}

/// Applies `workspace_action` (and `workspace_cleanup_settings`) commands:
/// - Protocol wire actions (`parseWorkspaceCommand`): `pin`, `unpin`, plus `workspace_cleanup_settings`.
///   `worktree_cleanup` applies the ones that remove a worktree.
/// - Worktree lifecycle actions: `create`, `remove`, `prune`, `attach`.
pub fn apply_workspace_action(
    body: &Value,
    projects: &ProjectRegistry,
) -> Result<Value, &'static str> {
    let map = body.as_object().ok_or("invalid")?;
    let op = map.get("op").and_then(Value::as_str).unwrap_or("workspace_action");
    let bosun_home = projects
        .file_path()
        .parent()
        .map(Path::to_path_buf)
        .ok_or("unavailable")?;

    if op == "workspace_cleanup_settings" {
        let mut cfg = WorkspaceCleanupConfig::load(&bosun_home);
        return cfg.apply_settings(body, &bosun_home);
    }
    if op != "workspace_action" {
        return Err("invalid");
    }

    let action = map.get("action").and_then(Value::as_str).ok_or("invalid")?;
    match action {
        "pin" | "unpin" => {
            let cmd = parse_workspace_command(body)?;
            let mut cfg = WorkspaceCleanupConfig::load(&bosun_home);
            match cmd {
                WorkspaceCommand::Pin { workspace } => {
                    cfg.pinned.insert(workspace);
                    cfg.save(&bosun_home)?;
                }
                WorkspaceCommand::Unpin { workspace } => {
                    cfg.pinned.remove(&workspace);
                    cfg.save(&bosun_home)?;
                }
                _ => return Err("invalid"),
            }
            Ok(json!({
                "outcome": "accepted",
                "disposition": "applied",
            }))
        }
        "create" => {
            let project_id = map
                .get("project")
                .and_then(Value::as_str)
                .filter(|s| is_project_id(s))
                .ok_or("invalid")?;
            let project = projects.resolve(project_id).ok_or("unknown_project")?;
            let project_root = fs::canonicalize(&project.path).map_err(|_| "not_a_repo")?;

            let ws_id = match map
                .get("workspace")
                .or_else(|| map.get("thread"))
                .and_then(Value::as_str)
            {
                Some(id) if is_worktree_id(id) && id.starts_with("thr_") => id.to_owned(),
                Some(_) => return Err("invalid"),
                None => format!("thr_{}", &base32_encode(&random_bytes::<16>())[..26]),
            };

            let _making = MakesWorktree::new(&project_root);
            let base = map.get("base").and_then(Value::as_str);
            let (base_commit, base_ref) = crate::worktree_cleanup::resolve_base(&project_root, base)?;

            let wt_root = bosun_home.join("worktrees");
            create_private_dir(&wt_root).map_err(|_| "unavailable")?;
            let wt_path = wt_root.join(&ws_id);
            if wt_path.exists() {
                return Err("thread_exists");
            }
            let branch = format!("bosun/{ws_id}");
            let wt_path_str = wt_path.to_str().ok_or("unavailable")?;
            let out = run_git_raw(
                &project_root,
                &[
                    "-c",
                    "checkout.workers=4",
                    "worktree",
                    "add",
                    "-b",
                    &branch,
                    "--",
                    wt_path_str,
                    &base_commit,
                ],
                GIT_CHECKOUT_TIMEOUT,
                64 * 1024,
            )
            .ok_or("unavailable")?;
            if out.timed_out || out.exit_code != Some(0) {
                return Err("unavailable");
            }
            crate::worktree_cleanup::record_base(&bosun_home, &ws_id, base_ref)?;
            Ok(json!({
                "outcome": "accepted",
                "disposition": "applied",
                "worktree": ws_id,
                "branch": format!("refs/heads/{branch}"),
                "baseCommit": base_commit,
                "path": wt_path_str,
            }))
        }
        "remove" => {
            let project_id = map
                .get("project")
                .and_then(Value::as_str)
                .filter(|s| is_project_id(s))
                .ok_or("invalid")?;
            let project = projects.resolve(project_id).ok_or("unknown_project")?;
            let project_root = fs::canonicalize(&project.path).map_err(|_| "not_a_repo")?;
            let ws_id = map
                .get("workspace")
                .or_else(|| map.get("worktree"))
                .and_then(Value::as_str)
                .filter(|s| is_worktree_id(s) && s.starts_with("thr_"))
                .ok_or("invalid")?;
            let force = map.get("force").and_then(Value::as_bool).unwrap_or(false);
            let wt_root = canonical_with_missing_suffix(&bosun_home.join("worktrees"));
            let wt_path = wt_root.join(ws_id);
            if !path_within(&wt_path, &wt_root) || wt_path == wt_root {
                return Err("invalid");
            }
            if !wt_path.exists() {
                return Err("not_found");
            }
            remove_managed_worktree(&project_root, &wt_path, ws_id, force)?;
            Ok(json!({
                "outcome": "accepted",
                "disposition": "applied",
                "worktree": ws_id,
            }))
        }
        "prune" => {
            let project_id = map
                .get("project")
                .and_then(Value::as_str)
                .filter(|s| is_project_id(s))
                .ok_or("invalid")?;
            let project = projects.resolve(project_id).ok_or("unknown_project")?;
            let project_root = fs::canonicalize(&project.path).map_err(|_| "not_a_repo")?;
            let out = run_git_raw(
                &project_root,
                &["worktree", "prune"],
                GIT_READ_TIMEOUT,
                16 * 1024,
            )
            .ok_or("unavailable")?;
            if out.timed_out || out.exit_code != Some(0) {
                return Err("unavailable");
            }
            Ok(json!({
                "outcome": "accepted",
                "disposition": "applied",
            }))
        }
        "attach" => {
            let project_id = map
                .get("project")
                .and_then(Value::as_str)
                .filter(|s| is_project_id(s))
                .ok_or("invalid")?;
            let worktree_id = map
                .get("worktree")
                .or_else(|| map.get("workspace"))
                .and_then(Value::as_str)
                .filter(|s| is_worktree_id(s))
                .ok_or("invalid")?;
            let project = projects.resolve(project_id).ok_or("unknown_project")?;
            let project_root = fs::canonicalize(&project.path).map_err(|_| "not_a_repo")?;
            let trees = parse_git_worktrees_porcelain(&project_root)?;
            for wt in trees.into_iter().skip(1) {
                let (cand_id, source) = if let Some(thr_id) = managed_worktree_thread_id(&wt.path) {
                    (thr_id, "managed")
                } else {
                    (linked_worktree_id(project_id, &wt.path), "linked")
                };
                if cand_id == worktree_id {
                    let branch = wt.branch.filter(|b| is_publishable_ref(b));
                    return Ok(json!({
                        "outcome": "accepted",
                        "disposition": "applied",
                        "worktree": cand_id,
                        "source": source,
                        "branch": branch,
                        "head": wt.head,
                        "path": wt.path.to_string_lossy(),
                    }));
                }
            }
            Err("not_found")
        }
        _ => Err("invalid"),
    }
}

/// Probes a directory's current short git branch (`HEAD` name) and 40/64-hex HEAD commit.
pub fn probe_git_branch_and_head(dir: &Path) -> (Option<String>, Option<String>) {
    let branch = run_git_text(dir, &["symbolic-ref", "--short", "HEAD"], GIT_READ_TIMEOUT)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let head = run_git_text(dir, &["rev-parse", "--verify", "HEAD^{commit}"], GIT_READ_TIMEOUT)
        .map(|s| s.trim().to_owned())
        .filter(|s| is_workspace_commit(s));
    (branch, head)
}

/// The number of commits `git rev-list` selects.
pub(crate) fn count_commits(dir: &Path, revisions: &[&str]) -> Option<u64> {
    let args = [&["rev-list", "--count"], revisions].concat();
    run_git_text(dir, &args, GIT_STATUS_TIMEOUT)?.trim().parse().ok()
}

/// Removes a worktree that belongs to no thread, with its branch, whatever state it is in.
pub(crate) fn discard_worktree(project_root: &Path, wt_path: &Path, branch: &str) {
    let Some(path) = wt_path.to_str() else { return };
    for args in [
        &["worktree", "remove", "--force", "--force", "--", path][..],
        &["worktree", "prune"],
        &["branch", "-D", "--", branch],
    ] {
        let _ = run_git_raw(project_root, args, GIT_READ_TIMEOUT, 4096);
    }
}

fn remove_managed_worktree(
    project_root: &Path,
    wt_path: &Path,
    ws_id: &str,
    force: bool,
) -> Result<(), &'static str> {
    let wt_str = wt_path.to_str().ok_or("unavailable")?;
    let args: Vec<&str> = if force {
        vec!["worktree", "remove", "--force", "--", wt_str]
    } else {
        vec!["worktree", "remove", "--", wt_str]
    };
    let out = run_git_raw(project_root, &args, GIT_READ_TIMEOUT, 16 * 1024).ok_or("unavailable")?;
    if out.timed_out || out.exit_code != Some(0) {
        return Err("unavailable");
    }
    let branch = format!("bosun/{ws_id}");
    let delete_flag = if force { "-D" } else { "-d" };
    let _ = run_git_raw(
        project_root,
        &["branch", delete_flag, "--", &branch],
        GIT_READ_TIMEOUT,
        4096,
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 3. Scratch Directories (`scratch_list`, `scratch_remove`)
// ---------------------------------------------------------------------------

/// Wire-compatible with `packages/protocol/src/scratch.ts:ScratchDirectory` and
/// `apps/client/src/data/scratch.ts:ScratchDirectory`.
///
/// Closed 3-key object: `{ thread, bytes, state }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScratchDirectory {
    pub thread: String,
    pub bytes: Option<u64>,
    pub state: String,
}

fn measure_dir_bytes_bounded(
    dir: &Path,
    max_entries: usize,
    byte_cap: u64,
) -> (Option<u64>, usize) {
    let Ok(root_meta) = fs::symlink_metadata(dir) else {
        return (None, 0);
    };
    if !root_meta.file_type().is_dir() {
        return (None, 0);
    }

    let mut total_bytes: u64 = 0;
    let mut visited: usize = 0;
    let mut stack = vec![dir.to_path_buf()];

    while let Some(cur) = stack.pop() {
        let Ok(entries) = fs::read_dir(&cur) else {
            return (None, visited);
        };
        for entry_res in entries {
            visited += 1;
            if visited > max_entries {
                return (None, max_entries);
            }
            let Ok(entry) = entry_res else {
                return (None, visited);
            };
            let Ok(ft) = entry.file_type() else {
                return (None, visited);
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                stack.push(path);
            } else if ft.is_file() {
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    return (None, visited);
                };
                total_bytes = total_bytes.saturating_add(meta.len());
                if total_bytes >= byte_cap {
                    return (Some(byte_cap), visited);
                }
            }
        }
    }
    (Some(total_bytes), visited)
}

/// Lists `<bosun_home>/scratch/<thread_id>` directories returning the exact JSON array accepted by
/// `parseScratchDirectories` in `packages/protocol/src/scratch.ts` and `apps/client/src/data/scratch.ts`.
pub fn list_scratch_directories(bosun_home: &Path) -> Value {
    list_scratch_directories_with_state(bosun_home, |_| false)
}

/// Variant of [`list_scratch_directories`] allowing the daemon to mark busy threads.
pub fn list_scratch_directories_with_state(
    bosun_home: &Path,
    is_busy: impl Fn(&str) -> bool,
) -> Value {
    let scratch_root = bosun_home.join("scratch");
    let Ok(root_meta) = fs::symlink_metadata(&scratch_root) else {
        return Value::Array(Vec::new());
    };
    if !root_meta.file_type().is_dir() {
        return Value::Array(Vec::new());
    }
    let Ok(read_dir) = fs::read_dir(&scratch_root) else {
        return Value::Array(Vec::new());
    };

    let mut thread_ids: Vec<String> = Vec::new();
    for entry in read_dir.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if is_thread_id(&name) {
            thread_ids.push(name);
        }
    }
    thread_ids.sort();
    thread_ids.truncate(MAX_SCRATCH_DIRECTORIES);

    let mut remaining = MAX_SCRATCH_LIST_ENTRIES;
    let mut rows = Vec::with_capacity(thread_ids.len());
    for thread in thread_ids {
        let dir = scratch_root.join(&thread);
        let state = if is_busy(&thread) { "busy" } else { "idle" };
        let bytes = if remaining > 0 {
            let (measured, used) = measure_dir_bytes_bounded(&dir, remaining, MAX_SCRATCH_BYTES);
            remaining = remaining.saturating_sub(used);
            measured.map(|b| b.min(MAX_SCRATCH_BYTES))
        } else {
            None
        };
        rows.push(ScratchDirectory {
            thread,
            bytes,
            state: state.to_owned(),
        });
    }
    serde_json::to_value(rows).unwrap_or_else(|_| Value::Array(Vec::new()))
}

const REMOVING: &str = ".removing";

/// Deletes scratch folders whose removal has begun. What cannot be deleted now is tried again at the next start.
pub(crate) fn purge_removed_scratch(bosun_home: &Path) {
    let scratch_root = bosun_home.join("scratch");
    if !fs::symlink_metadata(&scratch_root).is_ok_and(|meta| meta.is_dir()) {
        return;
    }
    for entry in fs::read_dir(&scratch_root).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| name.strip_suffix(REMOVING).is_some_and(is_thread_id)) else { continue };
        if let Err(error) = remove_dir_no_follow(&scratch_root, name) {
            tracing::warn!(%error, "could not delete a removed scratch folder");
        }
    }
}

/// Safely removes `<bosun_home>/scratch/<thread_id>` without following any symlinks at the root
/// or inside the scratch tree, returning `{ outcome: "accepted", disposition: "applied", thread }`.
pub fn remove_scratch_directory(
    bosun_home: &Path,
    thread_id: &str,
) -> Result<Value, &'static str> {
    if !is_thread_id(thread_id) {
        return Err("invalid");
    }
    let scratch_root = bosun_home.join("scratch");
    let root_meta = fs::symlink_metadata(&scratch_root).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "unknown_thread",
        _ => "unavailable",
    })?;
    if !root_meta.file_type().is_dir() {
        return Err("unavailable");
    }

    let target = scratch_root.join(thread_id);
    let target_meta = fs::symlink_metadata(&target).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "unknown_thread",
        _ => "unavailable",
    })?;
    if !target_meta.file_type().is_dir() {
        return Err("unavailable");
    }

    // Under another name first: a crash or an error half way must not leave half of the files to the thread.
    purge_removed_scratch(bosun_home);
    fs::rename(&target, scratch_root.join(format!("{thread_id}{REMOVING}"))).map_err(|_| "unavailable")?;
    purge_removed_scratch(bosun_home);
    Ok(json!({
        "outcome": "accepted",
        "disposition": "applied",
        "thread": thread_id,
    }))
}

/// Validates and executes a full wire `scratch_remove` command body (`{ op, thread, expiresAt }`).
pub fn handle_scratch_remove(
    body: &Value,
    bosun_home: &Path,
    now: i64,
    is_busy: impl Fn(&str) -> bool,
) -> Result<Value, &'static str> {
    let map = body.as_object().ok_or("invalid")?;
    if map.get("op").and_then(Value::as_str) != Some("scratch_remove") {
        return Err("invalid");
    }
    for key in map.keys() {
        if !matches!(key.as_str(), "op" | "thread" | "expiresAt" | "ckpt") {
            return Err("invalid");
        }
    }
    let thread = map
        .get("thread")
        .and_then(Value::as_str)
        .filter(|s| is_thread_id(s))
        .ok_or("invalid")?;
    let expires_at = map
        .get("expiresAt")
        .and_then(Value::as_i64)
        .filter(|&n| n >= 0 && (n as u64) <= MAX_SAFE_INTEGER)
        .ok_or("invalid")?;
    if expires_at <= now {
        return Err("expired");
    }
    if expires_at.saturating_sub(now) > MAX_SCRATCH_REMOVAL_TTL_MS {
        return Err("invalid");
    }
    if is_busy(thread) {
        return Err("busy");
    }
    remove_scratch_directory(bosun_home, thread)
}

#[cfg(unix)]
fn remove_dir_no_follow(parent_dir: &Path, child_name: &str) -> Result<(), &'static str> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    if !valid_project_component(child_name) {
        return Err("invalid");
    }
    let parent_c = CString::new(parent_dir.as_os_str().as_bytes()).map_err(|_| "unavailable")?;
    let child_c = CString::new(child_name.as_bytes()).map_err(|_| "invalid")?;

    let dir_flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    // SAFETY: `parent_c` is a valid NUL-terminated path string.
    let parent_fd = unsafe { libc::open(parent_c.as_ptr(), dir_flags) };
    if parent_fd < 0 {
        return Err("unavailable");
    }

    let result = remove_dir_at_fd(parent_fd, &child_c, 0);
    // SAFETY: `parent_fd` is an open file descriptor owned by this function.
    unsafe { libc::close(parent_fd) };
    result
}

#[cfg(unix)]
fn remove_dir_at_fd(
    parent_fd: libc::c_int,
    name: &std::ffi::CStr,
    depth: usize,
) -> Result<(), &'static str> {
    use std::ffi::{CStr, CString};

    if depth > 128 {
        return Err("unavailable");
    }
    let dir_flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    // SAFETY: `parent_fd` is an open directory fd and `name` is a valid C string.
    let dir_fd = unsafe { libc::openat(parent_fd, name.as_ptr(), dir_flags) };
    if dir_fd < 0 {
        let err = std::io::Error::last_os_error();
        return Err(if err.kind() == ErrorKind::NotFound {
            "unknown_thread"
        } else {
            "unavailable"
        });
    }

    // `fdopendir` takes ownership of `dir_fd` on success.
    // SAFETY: `dir_fd` is a valid open directory descriptor.
    let dir_stream = unsafe { libc::fdopendir(dir_fd) };
    if dir_stream.is_null() {
        unsafe { libc::close(dir_fd) };
        return Err("unavailable");
    }

    let mut entries_to_remove: Vec<(CString, bool)> = Vec::new();
    let mut read_ok = true;
    loop {
        // SAFETY: `dir_stream` is a live `DIR*` returned by `fdopendir`.
        let ent = unsafe { libc::readdir(dir_stream) };
        if ent.is_null() {
            break;
        }
        // SAFETY: `ent` points to a valid `dirent` owned by `dir_stream` until next `readdir`.
        let entry_name = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
        let bytes = entry_name.to_bytes();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        let Ok(c_name) = CString::new(bytes) else {
            read_ok = false;
            break;
        };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: `dir_fd` is open (owned by `dir_stream`), `AT_SYMLINK_NOFOLLOW` never follows symlinks.
        let rc = unsafe {
            libc::fstatat(dir_fd, c_name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW)
        };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == ErrorKind::NotFound {
                continue;
            }
            read_ok = false;
            break;
        }
        let is_dir = (st.st_mode & libc::S_IFMT) == libc::S_IFDIR;
        entries_to_remove.push((c_name, is_dir));
    }

    if read_ok {
        for (entry_c, is_dir) in entries_to_remove {
            if is_dir {
                if let Err(code) = remove_dir_at_fd(dir_fd, &entry_c, depth + 1) {
                    read_ok = false;
                    let _ = code;
                    break;
                }
            } else {
                // Unlinks files, symlinks, FIFOs, etc. WITHOUT following symlinks.
                // SAFETY: `dir_fd` is open and `entry_c` is a valid C string.
                let rc = unsafe { libc::unlinkat(dir_fd, entry_c.as_ptr(), 0) };
                if rc != 0 && std::io::Error::last_os_error().kind() != ErrorKind::NotFound {
                    read_ok = false;
                    break;
                }
            }
        }
    }

    // SAFETY: closes `dir_stream` and its underlying `dir_fd`.
    unsafe { libc::closedir(dir_stream) };

    if !read_ok {
        return Err("unavailable");
    }

    // SAFETY: removes the now-empty directory relative to `parent_fd`.
    let rc = unsafe { libc::unlinkat(parent_fd, name.as_ptr(), libc::AT_REMOVEDIR) };
    if rc != 0 && std::io::Error::last_os_error().kind() != ErrorKind::NotFound {
        return Err("unavailable");
    }
    Ok(())
}

#[cfg(not(unix))]
fn remove_dir_no_follow(parent_dir: &Path, child_name: &str) -> Result<(), &'static str> {
    if !valid_project_component(child_name) {
        return Err("invalid");
    }
    let target = parent_dir.join(child_name);
    fs::remove_dir_all(&target).map_err(|_| "unavailable")
}

// ---------------------------------------------------------------------------
// 4. File Browser, Search, Diff, Status & Refs
// ---------------------------------------------------------------------------

/// Official §5.6 framed file operations (`apps/bosund/src/files/results.ts:isFileOperation`).
pub fn is_framed_file_op(op: &str) -> bool {
    matches!(op, "fs.listTree" | "fs.readFile" | "fs.readBlob" | "fs.readAttachment")
}

/// Returns `true` for all file browser, search, and Git status/diff operations handled by
/// [`handle_file_op`].
pub fn is_file_op(op: &str) -> bool {
    matches!(
        op,
        "fs.listTree"
            | "fs.readFile"
            | "fs.readBlob"
            | "fs.readAttachment"
            | "fs.search"
            | "fs.gitStatus"
            | "fs.gitDiff"
            | "git.status"
            | "git.diff"
    )
}

/// Wire-compatible §5.6 file request (`apps/bosund/src/files/results.ts:FileRequest`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRequest {
    pub op: String,
    pub thread: String,
    pub epoch: u64,
    pub path: String,
}

/// Validates a §5.6 framed file request (`fs.listTree`, `fs.readFile`, `fs.readBlob`, `fs.readAttachment`).
pub fn parse_file_request(body: &Value) -> Result<FileRequest, &'static str> {
    let map = body.as_object().ok_or("invalid")?;
    let op = map.get("op").and_then(Value::as_str).ok_or("invalid")?;
    if !is_framed_file_op(op) {
        return Err("invalid");
    }
    let non_ckpt_len = map.keys().filter(|k| k.as_str() != "ckpt").count();
    if non_ckpt_len != 4 {
        return Err("invalid");
    }
    let thread = map
        .get("thread")
        .and_then(Value::as_str)
        .filter(|s| is_thread_id(s))
        .ok_or("invalid")?;
    let epoch = map
        .get("epoch")
        .and_then(Value::as_u64)
        .filter(|&n| n <= MAX_SAFE_INTEGER)
        .ok_or("invalid")?;
    let path = map
        .get("path")
        .and_then(Value::as_str)
        .ok_or("invalid_path")?;
    if !valid_project_path(path, op == "fs.listTree") {
        return Err("invalid_path");
    }
    Ok(FileRequest {
        op: op.to_owned(),
        thread: thread.to_owned(),
        epoch,
        path: path.to_owned(),
    })
}

/// Wire-compatible `TreeEntry` matching `apps/bosund/src/files/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TreeEntry {
    File {
        name: String,
    },
    Directory {
        name: String,
        children: Vec<TreeEntry>,
        truncated: bool,
    },
}

impl TreeEntry {
    fn is_directory(&self) -> bool {
        matches!(self, Self::Directory { .. })
    }

    fn name(&self) -> &str {
        match self {
            Self::File { name } | Self::Directory { name, .. } => name,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectTree {
    pub entries: Vec<TreeEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilePreview {
    Text { text: String, truncated: bool },
    Binary { truncated: bool },
}

/// Wire-compatible §5.6 `blob` manifest (`apps/client/src/commands/file-results.ts:Manifest`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileBlobManifest {
    pub format: String,
    pub count: usize,
    pub bytes: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileResultMeta {
    pub truncated: bool,
}

/// One framed `result_frame` body ready to seal and send to the requester.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedResultFrame {
    pub id: String,
    pub seq: usize,
    pub body: Value,
}

/// Full §5.6 framed file result (`frames` + terminal `blob` and `file` fields).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedFileResult {
    pub frames: Vec<PreparedResultFrame>,
    pub blob: FileBlobManifest,
    pub file: FileResultMeta,
}

/// Computes the deterministic §5.6 frame envelope ID matching
/// `apps/bosund/src/files/results.ts:resultFrameId` and
/// `apps/client/src/commands/file-results.ts:resultFrameId`.
pub fn result_frame_id(from: &str, to: &str, cmd_id: &str, op: &str, seq: usize) -> String {
    let domain = format!("bosun/result-frame/v0/{op}\0");
    let payload = canonical_bytes(&json!({
        "from": from,
        "to": to,
        "id": cmd_id,
        "seq": seq,
    }))
    .expect("result_frame_id payload is canonicalizable");
    let digest = sha256_parts(&[domain.as_bytes(), &payload]);
    format!("frm_{}", &base32_encode(&digest)[..26])
}

/// Resolves `rel_path` strictly inside canonical `root`, rejecting traversal, denied components
/// (`.git`, `.env*`, `.netrc`, private keys), and symlinks escaping `root`.
fn resolve_contained_parts(
    root: &Path,
    rel_path: &str,
    allow_root: bool,
) -> Result<(PathBuf, Vec<String>), &'static str> {
    if !valid_project_path(rel_path, allow_root) {
        return Err("invalid_path");
    }
    if rel_path.split('/').any(denied_project_component) {
        return Err("denied");
    }
    if !root.is_absolute() || root.to_string_lossy().contains('\0') {
        return Err("denied");
    }
    let canonical_root = fs::canonicalize(root).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "not_found",
        _ => "unavailable",
    })?;
    if !canonical_root.is_dir() {
        return Err("unavailable");
    }
    if rel_path.is_empty() {
        return Ok((canonical_root, Vec::new()));
    }

    let joined = canonical_root.join(rel_path);
    let canonical_target = fs::canonicalize(&joined).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "not_found",
        ErrorKind::PermissionDenied => "denied",
        _ => "unavailable",
    })?;

    let rel = canonical_target
        .strip_prefix(&canonical_root)
        .map_err(|_| "denied")?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(name) => {
                let s = name.to_str().ok_or("denied")?;
                if denied_project_component(s) || !valid_project_component(s) {
                    return Err("denied");
                }
                parts.push(s.to_owned());
            }
            _ => return Err("denied"),
        }
    }
    Ok((canonical_root, parts))
}

#[cfg(unix)]
fn map_errno_to_file_code(errno: i32) -> &'static str {
    match errno {
        libc::ENOENT => "not_found",
        libc::ELOOP | libc::ENOTDIR | libc::EACCES | libc::EPERM => "denied",
        _ => "unavailable",
    }
}

/// Opens a regular file strictly beneath `canonical_root` walking every component with
/// `O_NOFOLLOW | O_CLOEXEC` (and `O_DIRECTORY` on parents) to prevent symlink TOCTOU escapes.
#[cfg(unix)]
fn open_regular_file_below(
    canonical_root: &Path,
    parts: &[String],
    require_single_link: bool,
) -> Result<(File, u64), &'static str> {
    use std::ffi::CString;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;

    if parts.is_empty() {
        return Err("denied");
    }
    let root_c = CString::new(canonical_root.as_os_str().as_bytes()).map_err(|_| "denied")?;
    let dir_flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    // SAFETY: `root_c` is a valid C string.
    let mut fd = unsafe { libc::open(root_c.as_ptr(), dir_flags) };
    if fd < 0 {
        return Err(map_errno_to_file_code(
            std::io::Error::last_os_error().raw_os_error().unwrap_or(0),
        ));
    }

    for parent in &parts[..parts.len() - 1] {
        let Ok(seg_c) = CString::new(parent.as_bytes()) else {
            unsafe { libc::close(fd) };
            return Err("invalid_path");
        };
        // SAFETY: `fd` is an open directory descriptor and `seg_c` is a valid C string.
        let next = unsafe { libc::openat(fd, seg_c.as_ptr(), dir_flags) };
        unsafe { libc::close(fd) };
        if next < 0 {
            return Err(map_errno_to_file_code(
                std::io::Error::last_os_error().raw_os_error().unwrap_or(0),
            ));
        }
        fd = next;
    }

    let leaf = parts.last().unwrap();
    let Ok(leaf_c) = CString::new(leaf.as_bytes()) else {
        unsafe { libc::close(fd) };
        return Err("invalid_path");
    };

    // Inspect metadata without following symlinks before opening (prevents blocking on FIFOs).
    let mut pre_stat: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `fd` is open and `leaf_c` is a valid C string.
    let stat_rc = unsafe {
        libc::fstatat(
            fd,
            leaf_c.as_ptr(),
            &mut pre_stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if stat_rc != 0 {
        let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        unsafe { libc::close(fd) };
        return Err(map_errno_to_file_code(errno));
    }
    if (pre_stat.st_mode & libc::S_IFMT) != libc::S_IFREG {
        unsafe { libc::close(fd) };
        return Err("denied");
    }

    let file_flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
    // SAFETY: `fd` is open and `leaf_c` is a valid C string.
    let file_fd = unsafe { libc::openat(fd, leaf_c.as_ptr(), file_flags) };
    unsafe { libc::close(fd) };
    if file_fd < 0 {
        return Err(map_errno_to_file_code(
            std::io::Error::last_os_error().raw_os_error().unwrap_or(0),
        ));
    }

    // Re-check held descriptor with `fstat` (guards against race between fstatat and openat).
    let mut held_stat: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `file_fd` is a valid open descriptor.
    if unsafe { libc::fstat(file_fd, &mut held_stat) } != 0 {
        unsafe { libc::close(file_fd) };
        return Err("unavailable");
    }
    if (held_stat.st_mode & libc::S_IFMT) != libc::S_IFREG {
        unsafe { libc::close(file_fd) };
        return Err("denied");
    }
    if require_single_link && held_stat.st_nlink != 1 {
        unsafe { libc::close(file_fd) };
        return Err("denied");
    }
    let size = u64::try_from(held_stat.st_size).map_err(|_| {
        unsafe { libc::close(file_fd) };
        "unavailable"
    })?;
    // SAFETY: `file_fd` is uniquely owned and open.
    let file = unsafe { File::from_raw_fd(file_fd) };
    Ok((file, size))
}

#[cfg(not(unix))]
fn open_regular_file_below(
    canonical_root: &Path,
    parts: &[String],
    _require_single_link: bool,
) -> Result<(File, u64), &'static str> {
    if parts.is_empty() {
        return Err("denied");
    }
    let mut cur = canonical_root.to_path_buf();
    for p in parts {
        cur.push(p);
    }
    let meta = fs::symlink_metadata(&cur).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "not_found",
        ErrorKind::PermissionDenied => "denied",
        _ => "unavailable",
    })?;
    if !meta.file_type().is_file() {
        return Err("denied");
    }
    let file = File::open(&cur).map_err(|_| "unavailable")?;
    Ok((file, meta.len()))
}

fn read_up_to(file: &mut File, limit: usize) -> Result<Vec<u8>, &'static str> {
    let mut buf = Vec::with_capacity(limit.min(16 * 1024));
    let mut chunk = [0u8; 8192];
    while buf.len() < limit {
        let want = (limit - buf.len()).min(chunk.len());
        match file.read(&mut chunk[..want]) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => return Err("unavailable"),
        }
    }
    Ok(buf)
}

fn decode_text_or_binary(bytes: &[u8], limit: usize) -> FilePreview {
    let truncated = bytes.len() > limit;
    let preview = &bytes[..bytes.len().min(limit)];
    if preview.contains(&0) {
        return FilePreview::Binary { truncated };
    }
    match std::str::from_utf8(preview) {
        Ok(text) => FilePreview::Text {
            text: text.to_owned(),
            truncated,
        },
        Err(err) if truncated && err.error_len().is_none() => {
            // Truncation fell mid-character at the end of the UTF-8 buffer (matches streaming TextDecoder).
            let valid = &preview[..err.valid_up_to()];
            let text = std::str::from_utf8(valid).unwrap_or("");
            FilePreview::Text {
                text: text.to_owned(),
                truncated: true,
            }
        }
        Err(_) => FilePreview::Binary { truncated },
    }
}

/// Lists a project directory tree via BFS matching `apps/bosund/src/files/worker.ts:listTree`.
pub fn list_project_tree(root: &Path, rel_path: &str) -> Result<ProjectTree, &'static str> {
    let (canonical_root, parts) = resolve_contained_parts(root, rel_path, true)?;
    let mut start_dir = canonical_root;
    for part in &parts {
        start_dir.push(part);
    }
    let start_meta = fs::symlink_metadata(&start_dir).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "not_found",
        ErrorKind::PermissionDenied => "denied",
        _ => "unavailable",
    })?;
    if !start_meta.file_type().is_dir() {
        return Err("denied");
    }

    // Build tree breadth-first using index paths so we can mutate children cleanly.
    struct NodeSlot {
        disk_path: PathBuf,
        tree_path: Vec<usize>,
        depth: usize,
    }

    let mut root_children: Vec<TreeEntry> = Vec::new();
    let mut root_truncated = false;
    let mut remaining = FILE_TREE_MAX_ENTRIES;
    let mut bytes_used: usize = 2; // JSON `[]`
    let mut queue: VecDeque<NodeSlot> = VecDeque::new();
    queue.push_back(NodeSlot {
        disk_path: start_dir,
        tree_path: Vec::new(),
        depth: 0,
    });

    fn branch_mut<'a>(
        root_children: &'a mut Vec<TreeEntry>,
        root_truncated: &'a mut bool,
        path: &[usize],
    ) -> (&'a mut Vec<TreeEntry>, &'a mut bool) {
        if path.is_empty() {
            return (root_children, root_truncated);
        }
        let mut cur = &mut root_children[path[0]];
        for &idx in &path[1..] {
            match cur {
                TreeEntry::Directory { children, .. } => cur = &mut children[idx],
                TreeEntry::File { .. } => unreachable!("tree_path points only to directories"),
            }
        }
        match cur {
            TreeEntry::Directory {
                children,
                truncated,
                ..
            } => (children, truncated),
            TreeEntry::File { .. } => unreachable!("tree_path points only to directories"),
        }
    }

    while let Some(node) = queue.pop_front() {
        if remaining == 0 {
            let (_, branch_trunc) = branch_mut(&mut root_children, &mut root_truncated, &node.tree_path);
            *branch_trunc = true;
            root_truncated = true;
            continue;
        }

        let dir_iter = match fs::read_dir(&node.disk_path) {
            Ok(iter) => iter,
            Err(err) => {
                if node.depth == 0 {
                    return Err(match err.kind() {
                        ErrorKind::NotFound => "not_found",
                        ErrorKind::PermissionDenied => "denied",
                        _ => "unavailable",
                    });
                }
                let (_, branch_trunc) =
                    branch_mut(&mut root_children, &mut root_truncated, &node.tree_path);
                *branch_trunc = true;
                root_truncated = true;
                continue;
            }
        };

        let mut local_entries: Vec<TreeEntry> = Vec::new();
        let mut local_truncated = false;

        for entry_res in dir_iter {
            let Ok(entry) = entry_res else {
                local_truncated = true;
                continue;
            };
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                local_truncated = true;
                continue;
            };
            if !valid_project_component(&name) {
                local_truncated = true;
                continue;
            }
            if name == "node_modules" || denied_project_component(&name) {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() || (!ft.is_file() && !ft.is_dir()) {
                continue;
            }
            if remaining == 0 || node.depth == FILE_TREE_MAX_DEPTH {
                local_truncated = true;
                break;
            }
            let child = if ft.is_file() {
                TreeEntry::File { name }
            } else {
                TreeEntry::Directory {
                    name,
                    children: Vec::new(),
                    truncated: false,
                }
            };
            let cost = canonical_bytes(&child).map(|b| b.len()).unwrap_or(0)
                + usize::from(!local_entries.is_empty());
            if bytes_used + cost > FILE_TREE_BYTES_LIMIT {
                local_truncated = true;
                continue;
            }
            remaining -= 1;
            bytes_used += cost;
            local_entries.push(child);
        }

        // Sort directories first, then UTF-8 byte order (matching `worker.ts:80-82`).
        local_entries.sort_by(|a, b| match (a.is_directory(), b.is_directory()) {
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            _ => a.name().as_bytes().cmp(b.name().as_bytes()),
        });

        let mut next_dirs = Vec::new();
        for (idx, item) in local_entries.iter().enumerate() {
            if item.is_directory() {
                let mut child_tree_path = node.tree_path.clone();
                child_tree_path.push(idx);
                next_dirs.push(NodeSlot {
                    disk_path: node.disk_path.join(item.name()),
                    tree_path: child_tree_path,
                    depth: node.depth + 1,
                });
            }
        }

        let (branch_children, branch_trunc) =
            branch_mut(&mut root_children, &mut root_truncated, &node.tree_path);
        *branch_children = local_entries;
        if local_truncated {
            *branch_trunc = true;
            root_truncated = true;
        }
        queue.extend(next_dirs);
    }

    Ok(ProjectTree {
        entries: root_children,
        truncated: root_truncated,
    })
}

/// Reads a bounded preview of a project file (detecting binary files cleanly).
pub fn read_project_file_preview(
    root: &Path,
    rel_path: &str,
    byte_limit: usize,
) -> Result<FilePreview, &'static str> {
    let (canonical_root, parts) = resolve_contained_parts(root, rel_path, false)?;
    let (mut file, _size) = open_regular_file_below(&canonical_root, &parts, false)?;
    let raw = read_up_to(&mut file, byte_limit.saturating_add(1))?;
    Ok(decode_text_or_binary(&raw, byte_limit))
}

/// Reads a bounded raw blob from a project file (rejects files exceeding `byte_limit` with `"too_large"`).
pub fn read_project_blob(
    root: &Path,
    rel_path: &str,
    byte_limit: usize,
) -> Result<Vec<u8>, &'static str> {
    let (canonical_root, parts) = resolve_contained_parts(root, rel_path, false)?;
    let (mut file, size) = open_regular_file_below(&canonical_root, &parts, false)?;
    if size > byte_limit as u64 {
        return Err("too_large");
    }
    let raw = read_up_to(&mut file, byte_limit.saturating_add(1))?;
    if raw.len() > byte_limit {
        return Err("too_large");
    }
    Ok(raw)
}

/// Prepares a §5.6 framed file result (`frames`, `blob`, `file`) matching
/// `apps/bosund/src/files/results.ts:prepareFileResult` and `FileResultCollector`.
pub fn prepare_file_result(
    request: &FileRequest,
    root: &Path,
    from: &str,
    to: &str,
    cmd_id: &str,
) -> Result<PreparedFileResult, &'static str> {
    let (format, truncated, payload): (&'static str, bool, Vec<u8>) = match request.op.as_str() {
        "fs.listTree" => {
            let tree = list_project_tree(root, &request.path)?;
            let bytes = canonical_bytes(&tree.entries).map_err(|_| "unavailable")?;
            ("tree", tree.truncated, bytes)
        }
        "fs.readFile" => match read_project_file_preview(root, &request.path, FILE_TEXT_LIMIT)? {
            FilePreview::Text { text, truncated } => ("utf8", truncated, text.into_bytes()),
            FilePreview::Binary { truncated } => ("binary", truncated, Vec::new()),
        },
        "fs.readBlob" => {
            let bytes = read_project_blob(root, &request.path, FILE_BLOB_LIMIT)?;
            ("blob", false, bytes)
        }
        _ => return Err("invalid"),
    };
    Ok(frame_file_result(&request.op, format, truncated, &payload, from, to, cmd_id))
}

/// Splits what was read into the frames of a §5.6 reply.
pub fn frame_file_result(
    op: &str,
    format: &'static str,
    truncated: bool,
    payload: &[u8],
    from: &str,
    to: &str,
    cmd_id: &str,
) -> PreparedFileResult {
    let mut frames = Vec::new();
    let mut hasher = Sha256::new();
    let mut total_bytes = 0usize;
    for (seq, chunk) in payload.chunks(FILE_BLOB_CHUNK_SIZE).enumerate() {
        let id = result_frame_id(from, to, cmd_id, op, seq);
        hasher.update(chunk);
        total_bytes += chunk.len();
        frames.push(PreparedResultFrame {
            id,
            seq,
            body: json!({
                "op": "result_frame",
                "replyTo": cmd_id,
                "seq": seq,
                "data": b64u(chunk),
            }),
        });
    }
    let digest = b64u(&hasher.finalize());
    PreparedFileResult {
        blob: FileBlobManifest {
            format: format.to_owned(),
            count: frames.len(),
            bytes: total_bytes,
            sha256: digest,
        },
        file: FileResultMeta { truncated },
        frames,
    }
}

#[inline]
fn find_ascii_case_insensitive(haystack: &[u8], lower_needle: &[u8]) -> Option<usize> {
    if lower_needle.is_empty() {
        return Some(0);
    }
    if lower_needle.len() > haystack.len() {
        return None;
    }
    let first = lower_needle[0];
    let last_start = haystack.len() - lower_needle.len();
    for i in 0..=last_start {
        if haystack[i].to_ascii_lowercase() != first {
            continue;
        }
        let mut matched = true;
        for j in 1..lower_needle.len() {
            if haystack[i + j].to_ascii_lowercase() != lower_needle[j] {
                matched = false;
                break;
            }
        }
        if matched {
            return Some(i);
        }
    }
    None
}

/// Bounded text search inside `root` without following symlinks, skipping binary and denied files.
pub fn search_project_files(
    root: &Path,
    query: &str,
    rel_path: &str,
    case_sensitive: bool,
    max_results: usize,
) -> Result<Value, &'static str> {
    if query.is_empty() || query.len() > 1024 || query.contains('\0') {
        return Err("invalid");
    }
    let (canonical_root, parts) = resolve_contained_parts(root, rel_path, true)?;
    let mut start_dir = canonical_root.clone();
    for p in &parts {
        start_dir.push(p);
    }
    if !fs::symlink_metadata(&start_dir)
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
    {
        return Err("not_found");
    }

    let limit = max_results.clamp(1, SEARCH_MAX_RESULTS);
    let needle = if case_sensitive {
        query.to_owned()
    } else {
        query.to_ascii_lowercase()
    };

    let mut matches: Vec<Value> = Vec::new();
    let mut truncated = false;
    let mut output_bytes: usize = 0;
    let mut files_scanned: usize = 0;
    let mut stack: Vec<(PathBuf, Vec<String>, usize)> = vec![(start_dir, parts, 0)];

    'walk: while let Some((dir, rel_parts, depth)) = stack.pop() {
        if depth > FILE_TREE_MAX_DEPTH {
            truncated = true;
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<(String, bool)> = Vec::new();
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() || (!ft.is_file() && !ft.is_dir()) {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name == "node_modules"
                || !valid_project_component(&name)
                || denied_project_component(&name)
            {
                continue;
            }
            children.push((name, ft.is_dir()));
        }
        children.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));

        for (name, is_dir) in children {
            let mut next_parts = rel_parts.clone();
            next_parts.push(name.clone());
            if is_dir {
                stack.push((dir.join(&name), next_parts, depth + 1));
                continue;
            }
            files_scanned += 1;
            if files_scanned > SEARCH_MAX_FILES {
                truncated = true;
                break 'walk;
            }
            let Ok((mut file, size)) = open_regular_file_below(&canonical_root, &next_parts, false)
            else {
                continue;
            };
            if size > FILE_TEXT_LIMIT as u64 {
                continue;
            }
            let Ok(raw) = read_up_to(&mut file, FILE_TEXT_LIMIT) else {
                continue;
            };
            let FilePreview::Text { text, .. } = decode_text_or_binary(&raw, FILE_TEXT_LIMIT) else {
                continue;
            };
            let rel_display = next_parts.join("/");
            for (line_idx, line) in text.lines().enumerate() {
                let found_col = if case_sensitive {
                    line.find(&needle)
                } else {
                    find_ascii_case_insensitive(line.as_bytes(), needle.as_bytes())
                };
                if let Some(byte_col) = found_col {
                    let snippet = truncate_utf8_bytes(line, 512);
                    let item = json!({
                        "path": rel_display,
                        "line": line_idx + 1,
                        "column": byte_col + 1,
                        "text": snippet,
                    });
                    let item_len = item.to_string().len();
                    if output_bytes + item_len > INLINE_TEXT_LIMIT || matches.len() >= limit {
                        truncated = true;
                        break 'walk;
                    }
                    output_bytes += item_len;
                    matches.push(item);
                }
            }
        }
    }

    Ok(json!({
        "query": query,
        "matches": matches,
        "truncated": truncated,
    }))
}

/// Parses the branch name from the leading `## ...` header emitted by `git status --porcelain=v1 -b -z`.
fn parse_porcelain_branch_header(header: &str) -> Option<String> {
    let mut rest = header.strip_prefix("## ")?;
    if rest == "HEAD (no branch)" {
        return None;
    }
    if let Some(unborn) = rest
        .strip_prefix("No commits yet on ")
        .or_else(|| rest.strip_prefix("Initial commit on "))
    {
        rest = unborn;
    }
    let local = rest.split("...").next().unwrap_or(rest).trim();
    (!local.is_empty()).then(|| local.to_owned())
}

/// Runs `git status --porcelain=v1 -b -z --untracked-files=normal` inside `root`.
pub fn git_status(root: &Path) -> Result<Value, &'static str> {
    read_git_status(root, &["--untracked-files=normal"])
}

/// The changes a client may see: each new file by itself, nothing outside `root` when the repository is
/// larger, and no name that §5.6 keeps out. A rename is a deletion and a new file.
fn visible_git_status(root: &Path) -> Result<Value, &'static str> {
    let mut status = read_git_status(root, &["--untracked-files=all", "--no-renames", "--", "."])?;
    let canonical_root = fs::canonicalize(root).map_err(|_| "unavailable")?;
    // Git names the paths from the top of the repository.
    let prefix = run_git_text(&canonical_root, &["rev-parse", "--show-prefix"], GIT_READ_TIMEOUT).ok_or("unavailable")?;
    let prefix = prefix.trim_end_matches('\n');
    let mut entries = Vec::new();
    let mut truncated = status["truncated"] == true;
    for entry in status["entries"].as_array().into_iter().flatten() {
        let Some(path) = entry["path"].as_str().and_then(|path| path.strip_prefix(prefix)) else { continue };
        if path.is_empty() || path.split('/').any(denied_project_component) {
            continue;
        }
        if entries.len() == GIT_STATUS_ENTRIES {
            truncated = true;
            break;
        }
        entries.push(json!({ "status": entry["status"], "path": path }));
    }
    let lines = entries.iter().map(|entry| {
        format!("{} {}", entry["status"].as_str().unwrap_or_default(), entry["path"].as_str().unwrap_or_default())
    });
    status["porcelain"] = json!(lines.collect::<Vec<_>>().join("\n"));
    status["dirty"] = json!(!entries.is_empty());
    status["entries"] = json!(entries);
    status["truncated"] = json!(truncated);
    Ok(status)
}

fn read_git_status(root: &Path, scope: &[&str]) -> Result<Value, &'static str> {
    let canonical_root = fs::canonicalize(root).map_err(|_| "unavailable")?;
    let mut args = vec!["status", "--porcelain=v1", "-b", "-z"];
    args.extend(scope);
    let out = run_git_raw(
        &canonical_root,
        &args,
        GIT_READ_TIMEOUT,
        GIT_PORCELAIN_CAP_BYTES,
    )
    .ok_or("unavailable")?;
    if out.timed_out {
        return Err("unavailable");
    }
    if out.exit_code != Some(0) {
        return Err("not_a_repo");
    }
    let raw_text = String::from_utf8_lossy(&out.stdout);
    let tokens: Vec<&str> = if raw_text.is_empty() {
        Vec::new()
    } else {
        raw_text.trim_end_matches('\0').split('\0').collect()
    };

    let mut entries = Vec::new();
    let mut porcelain_lines = Vec::new();
    let mut porcelain_bytes = 0usize;
    let mut truncated = out.truncated;
    let mut i = 0usize;
    let mut branch: Option<String> = None;
    if tokens.first().is_some_and(|t| t.starts_with("## ")) {
        branch = parse_porcelain_branch_header(tokens[0]);
        i = 1;
    }
    while i < tokens.len() {
        let entry = tokens[i];
        i += 1;
        if entry.len() < 4 {
            continue;
        }
        let status = &entry[..2];
        let path = &entry[3..];
        let orig_path = if status.contains('R') || status.contains('C') {
            let orig = tokens.get(i).copied();
            if orig.is_some() {
                i += 1;
            }
            orig
        } else {
            None
        };
        let line = match orig_path {
            Some(orig) => format!("{status} {orig} -> {path}"),
            None => format!("{status} {path}"),
        };
        if porcelain_bytes + line.len() + 1 > INLINE_TEXT_LIMIT {
            truncated = true;
            break;
        }
        porcelain_bytes += line.len() + 1;
        porcelain_lines.push(line);

        let mut obj = Map::new();
        obj.insert("status".into(), json!(status));
        obj.insert("path".into(), json!(path));
        if let Some(orig) = orig_path {
            obj.insert("origPath".into(), json!(orig));
        }
        entries.push(Value::Object(obj));
    }

    Ok(json!({
        "branch": branch,
        "dirty": !entries.is_empty(),
        "entries": entries,
        "porcelain": porcelain_lines.join("\n"),
        "truncated": truncated,
    }))
}

/// Runs bounded `git diff` inside `root` (capped at 256 KiB inline text), without the files that §5.6 keeps out.
/// A `rel_path` that Git does not track yet comes as an added file.
pub fn git_diff(
    root: &Path,
    staged: bool,
    rel_path: Option<&str>,
    base: Option<&str>,
) -> Result<Value, &'static str> {
    let canonical_root = fs::canonicalize(root).map_err(|_| "unavailable")?;
    let verified_path: Option<String> = match rel_path {
        Some(p) if !p.is_empty() => {
            if !valid_project_path(p, false) {
                return Err("invalid_path");
            }
            if p.split('/').any(denied_project_component) {
                return Err("denied");
            }
            // If file exists on disk, verify it does not escape root via symlink.
            let candidate = canonical_root.join(p);
            if fs::symlink_metadata(&candidate).is_ok() {
                let (_, parts) = resolve_contained_parts(&canonical_root, p, false)?;
                Some(parts.join("/"))
            } else {
                Some(p.to_owned())
            }
        }
        _ => None,
    };

    let base_ref = match base {
        // Only a commit: `HEAD:.env` would compare with the content of a file that is kept out.
        Some(raw) if !raw.is_empty() => Some(format!("{}^{{commit}}", validate_git_ref_arg(raw)?)),
        _ => None,
    };

    let mut args: Vec<&str> = vec!["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--relative"];
    if staged {
        args.push("--cached");
    }
    args.extend(base_ref.as_deref());
    args.push("--");
    // A plain path could hold wildcards, and those would reach files that are kept out.
    let scope = verified_path.as_ref().map_or_else(|| ".".to_owned(), |p| format!(":(literal){p}"));
    let denied = denied_pathspecs();
    args.push(&scope);
    args.extend(denied.iter().map(String::as_str));

    let out = run_git_raw(&canonical_root, &args, GIT_READ_TIMEOUT, GIT_DIFF_CAP_BYTES)
        .ok_or("unavailable")?;
    if out.timed_out {
        return Err("unavailable");
    }
    if out.exit_code != Some(0) {
        // Without a first commit there is no HEAD to compare with, and every file is new.
        let added = match rel_path {
            Some(p) if base == Some("HEAD") && !has_first_commit(&canonical_root) => new_file_diff(&canonical_root, p, true)?,
            _ => None,
        };
        let (diff, truncated) = added.ok_or("not_a_repo")?;
        return Ok(json!({ "bytes": diff.len(), "diff": diff, "staged": staged, "truncated": truncated }));
    }
    if let (true, false, Some(p)) = (out.stdout.is_empty(), staged, rel_path) {
        if let Some((diff, truncated)) = new_file_diff(&canonical_root, p, false)? {
            return Ok(json!({ "bytes": diff.len(), "diff": diff, "staged": staged, "truncated": truncated }));
        }
    }

    let mut truncated = out.truncated || out.stdout.len() > INLINE_TEXT_LIMIT;
    let slice = &out.stdout[..out.stdout.len().min(INLINE_TEXT_LIMIT)];
    let diff_text = match std::str::from_utf8(slice) {
        Ok(s) => s.to_owned(),
        Err(e) if truncated && e.error_len().is_none() => {
            std::str::from_utf8(&slice[..e.valid_up_to()])
                .unwrap_or("")
                .to_owned()
        }
        Err(_) => {
            truncated = true;
            String::from_utf8_lossy(slice).into_owned()
        }
    };
    let bytes = diff_text.len();

    Ok(json!({
        "diff": diff_text,
        "staged": staged,
        "truncated": truncated,
        "bytes": bytes,
    }))
}

fn has_first_commit(root: &Path) -> bool {
    run_git_text(root, &["rev-parse", "--verify", "-q", "HEAD"], GIT_READ_TIMEOUT).is_some()
}

/// A file that Git does not track and does not ignore, as a diff that adds it. Nothing for any other file.
fn new_file_diff(root: &Path, path: &str, or_staged: bool) -> Result<Option<(String, bool)>, &'static str> {
    // The content behind a link is not a change of the link.
    if path.is_empty() || !fs::symlink_metadata(root.join(path)).is_ok_and(|meta| meta.is_file()) {
        return Ok(None);
    }
    let literal = format!(":(literal){path}");
    let mut args = vec!["ls-files", "--others", "--exclude-standard", "-z"];
    if or_staged {
        args.push("--cached");
    }
    args.extend(["--", &literal]);
    let listed = run_git_text(root, &args, GIT_READ_TIMEOUT).ok_or("not_a_repo")?;
    if listed.trim_end_matches('\0') != path {
        return Ok(None);
    }
    let shown = path.replace(char::is_control, "?");
    let (text, mut truncated) = match read_project_file_preview(root, path, INLINE_TEXT_LIMIT)? {
        FilePreview::Text { text, truncated } => (text, truncated),
        FilePreview::Binary { .. } => {
            return Ok(Some((format!("Binary files /dev/null and b/{shown} differ\n"), false)));
        }
    };
    if text.is_empty() {
        return Ok(Some((String::new(), truncated)));
    }
    let lines = text.split_inclusive('\n').count();
    let mut diff = format!("--- /dev/null\n+++ b/{shown}\n@@ -0,0 +1,{lines} @@\n");
    for line in text.split_inclusive('\n') {
        diff.push('+');
        diff.push_str(line);
    }
    if !text.ends_with('\n') && !truncated {
        diff.push_str("\n\\ No newline at end of file\n");
    }
    if diff.len() > INLINE_TEXT_LIMIT {
        diff = truncate_utf8_bytes(&diff, INLINE_TEXT_LIMIT).to_owned();
        truncated = true;
    }
    Ok(Some((diff, truncated)))
}

fn parse_optional_line_range(map: &Map<String, Value>) -> Result<Option<(usize, usize)>, &'static str> {
    if let Some(range_val) = map.get("range") {
        let arr = range_val.as_array().ok_or("invalid_range")?;
        if arr.len() != 2 {
            return Err("invalid_range");
        }
        let first = arr[0]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or("invalid_range")?;
        let last = arr[1]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or("invalid_range")?;
        if first < 1 || first > last {
            return Err("invalid_range");
        }
        return Ok(Some((first, last)));
    }
    if map.contains_key("startLine") || map.contains_key("endLine") {
        let first = map
            .get("startLine")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .unwrap_or(1);
        let last = map
            .get("endLine")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .unwrap_or(usize::MAX);
        if first < 1 || first > last {
            return Err("invalid_range");
        }
        return Ok(Some((first, last)));
    }
    Ok(None)
}

/// Dispatches file tree, bounded file read (with optional line range), blob read, text search,
/// `git status`, and `git diff` operations against a strictly contained target `root`.
pub fn handle_file_op(body: &Value, root: &Path) -> Result<Value, &'static str> {
    let map = body.as_object().ok_or("invalid")?;
    let op = map.get("op").and_then(Value::as_str).ok_or("invalid")?;

    match op {
        "fs.listTree" => {
            let path = map
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("");
            let tree = list_project_tree(root, path)?;
            let bytes = canonical_bytes(&tree.entries).map_err(|_| "unavailable")?;
            let count = bytes.len().div_ceil(FILE_BLOB_CHUNK_SIZE);
            let digest = b64u(&sha256_parts(&[&bytes]));
            Ok(json!({
                "format": "tree",
                "entries": tree.entries,
                "truncated": tree.truncated,
                "blob": {
                    "format": "tree",
                    "count": count,
                    "bytes": bytes.len(),
                    "sha256": digest,
                },
                "file": { "truncated": tree.truncated },
            }))
        }
        "fs.readFile" => {
            let path = map
                .get("path")
                .and_then(Value::as_str)
                .ok_or("invalid_path")?;
            let range = parse_optional_line_range(map)?;
            let preview = read_project_file_preview(root, path, INLINE_TEXT_LIMIT)?;
            match preview {
                FilePreview::Binary { truncated } => {
                    let empty_digest = b64u(&sha256_parts(&[&[]]));
                    Ok(json!({
                        "format": "binary",
                        "binary": true,
                        "truncated": truncated,
                        "blob": {
                            "format": "binary",
                            "count": 0,
                            "bytes": 0,
                            "sha256": empty_digest,
                        },
                        "file": { "truncated": truncated },
                    }))
                }
                FilePreview::Text { text, truncated } => {
                    let selected = if let Some((first, last)) = range {
                        let clamped_last = if last == usize::MAX {
                            text.lines().count().max(first)
                        } else {
                            last
                        };
                        let mode = if truncated {
                            LineEndMode::LineBreak
                        } else {
                            LineEndMode::Text
                        };
                        select_reference_lines(&text, first, clamped_last, mode)
                            .ok_or("invalid_range")?
                    } else {
                        text
                    };
                    let bytes = selected.as_bytes();
                    let count = bytes.len().div_ceil(FILE_BLOB_CHUNK_SIZE);
                    let digest = b64u(&sha256_parts(&[bytes]));
                    let mut out = json!({
                        "format": "utf8",
                        "binary": false,
                        "text": selected,
                        "truncated": truncated,
                        "blob": {
                            "format": "utf8",
                            "count": count,
                            "bytes": bytes.len(),
                            "sha256": digest,
                        },
                        "file": { "truncated": truncated },
                    });
                    if let Some((first, last)) = range {
                        if let Some(obj) = out.as_object_mut() {
                            obj.insert("lines".into(), json!([first, last]));
                        }
                    }
                    Ok(out)
                }
            }
        }
        "fs.readBlob" => {
            let path = map
                .get("path")
                .and_then(Value::as_str)
                .ok_or("invalid_path")?;
            let bytes = read_project_blob(root, path, INLINE_TEXT_LIMIT)?;
            let count = bytes.len().div_ceil(FILE_BLOB_CHUNK_SIZE);
            let digest = b64u(&sha256_parts(&[&bytes]));
            Ok(json!({
                "format": "blob",
                "base64url": b64u(&bytes),
                "bytes": bytes.len(),
                "truncated": false,
                "blob": {
                    "format": "blob",
                    "count": count,
                    "bytes": bytes.len(),
                    "sha256": digest,
                },
                "file": { "truncated": false },
            }))
        }
        "fs.search" => {
            let query = map.get("query").and_then(Value::as_str).ok_or("invalid")?;
            let path = map.get("path").and_then(Value::as_str).unwrap_or("");
            let case_sensitive = map
                .get("caseSensitive")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let max_results = map
                .get("maxResults")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(SEARCH_MAX_RESULTS);
            search_project_files(root, query, path, case_sensitive, max_results)
        }
        "fs.gitStatus" | "git.status" => visible_git_status(root),
        "fs.gitDiff" | "git.diff" => {
            let staged = map.get("staged").and_then(Value::as_bool).unwrap_or(false);
            let rel_path = map.get("path").and_then(Value::as_str);
            let base = map.get("base").and_then(Value::as_str);
            git_diff(root, staged, rel_path, base)
        }
        _ => Err("unsupported_op"),
    }
}

// ---------------------------------------------------------------------------
// Reference Reading & Capturing (`read_ref`, `capture_ref`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineEndMode {
    Text,
    LineBreak,
    AllowEmpty,
}

/// Exact line selector matching `packages/protocol/src/timeline-references.ts:selectReferenceLines`.
///
/// Preserves original line separators (`\r\n`, `\r`, `\n`) within `[first, last]` and omits the
/// final line's separator.
pub fn select_reference_lines(
    text: &str,
    first: usize,
    last: usize,
    end: LineEndMode,
) -> Option<String> {
    if first < 1 || last < first {
        return None;
    }
    let bytes = text.as_bytes();
    let mut start: Option<usize> = if first == 1 { Some(0) } else { None };
    let mut line: usize = 1;
    let mut i = 0usize;

    while i < bytes.len() {
        let sep_len = if bytes[i] == b'\r' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                2
            } else {
                1
            }
        } else if bytes[i] == b'\n' {
            1
        } else {
            0
        };
        if sep_len > 0 {
            if line == last {
                return Some(text[start?..i].to_owned());
            }
            line += 1;
            if line == first {
                start = Some(i + sep_len);
            }
            i += sep_len;
        } else {
            i += 1;
        }
    }

    let s = start?;
    if line != last
        || end == LineEndMode::LineBreak
        || (end != LineEndMode::AllowEmpty && s == text.len())
    {
        return None;
    }
    Some(text[s..].to_owned())
}

/// Slices UTF-16 code-unit offsets matching JS `messageTextSelection(text, [start, end])`.
fn slice_utf16_selection(text: &str, start: usize, end: usize) -> Option<String> {
    if end <= start {
        return None;
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    if end > units.len() {
        return None;
    }
    String::from_utf16(&units[start..end]).ok()
}

fn validate_ref_project_path(path: &str) -> Result<Vec<String>, &'static str> {
    if path.len() > 4096
        || path
            .chars()
            .any(|c| c == '\\' || c == ':' || c.is_control())
    {
        return Err("invalid_ref");
    }
    let parts: Vec<String> = path.split('/').map(str::to_owned).collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err("invalid_ref");
    }
    Ok(parts)
}

fn read_ref_project_file(root: &Path, rel_path: &str, limit: usize) -> Result<Vec<u8>, &'static str> {
    let parts = validate_ref_project_path(rel_path)?;
    if parts.iter().any(|p| denied_project_component(p)) {
        return Err("denied");
    }
    if !root.is_absolute() {
        return Err("invalid_ref");
    }
    let canonical_root = fs::canonicalize(root).map_err(|_| "unavailable")?;
    let (mut file, size) = open_regular_file_below(&canonical_root, &parts, true)?;
    if size > limit as u64 {
        return Err("too_large");
    }
    let bytes = read_up_to(&mut file, limit.saturating_add(1))?;
    if bytes.len() > limit {
        return Err("too_large");
    }
    if bytes.len() as u64 != size {
        return Err("unavailable");
    }
    Ok(bytes)
}

fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

fn parse_line_range_strict(value: &Value) -> Result<(usize, usize), &'static str> {
    let arr = value.as_array().ok_or("invalid_range")?;
    if arr.len() != 2 {
        return Err("invalid_range");
    }
    let first = arr[0]
        .as_u64()
        .filter(|&n| n >= 1 && n <= MAX_SAFE_INTEGER)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or("invalid_range")?;
    let last = arr[1]
        .as_u64()
        .filter(|&n| n <= MAX_SAFE_INTEGER)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or("invalid_range")?;
    if first > last {
        return Err("invalid_range");
    }
    Ok((first, last))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadRefRequest {
    pub ref_id: String,
    pub range: Option<(usize, usize)>,
}

/// Validates `read_ref` command body matching `apps/bosund/src/refs/index.ts:parseReadRef`.
pub fn parse_read_ref(body: &Value) -> Result<ReadRefRequest, &'static str> {
    let map = body.as_object().ok_or("invalid_ref")?;
    if map.get("op").and_then(Value::as_str) != Some("read_ref") {
        return Err("invalid_ref");
    }
    for key in map.keys() {
        if !matches!(key.as_str(), "op" | "ckpt" | "ref" | "range") {
            return Err("invalid_ref");
        }
    }
    let ref_id = map
        .get("ref")
        .and_then(Value::as_str)
        .filter(|s| is_ref_id(s))
        .ok_or("invalid_ref")?;
    let range = match map.get("range") {
        None => None,
        Some(v) => Some(parse_line_range_strict(v)?),
    };
    Ok(ReadRefRequest {
        ref_id: ref_id.to_owned(),
        range,
    })
}

/// Lookup result returned by the caller's thread/ref store to [`handle_read_ref`].
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct StoredRefEntry {
    pub thread: String,
    pub record: Value,
    pub root: Option<PathBuf>,
}

/// Handles `read_ref` matching `apps/bosund/src/refs/index.ts:resolveReference`.
///
/// Returns the exact `reference` object placed into `command_result.reference`.
pub fn handle_read_ref(
    body: &Value,
    machine_id: &str,
    lookup: impl FnOnce(&str) -> Option<StoredRefEntry>,
) -> Result<Value, &'static str> {
    let req = parse_read_ref(body)?;
    let entry = lookup(&req.ref_id).ok_or("not_found")?;

    let rec = entry.record.as_object().ok_or("invalid_ref")?;
    if rec.get("kind").and_then(Value::as_str) != Some("ref")
        || rec.get("status").and_then(Value::as_str) != Some("completed")
    {
        return Err("invalid_ref");
    }
    let item = rec
        .get("item")
        .and_then(Value::as_str)
        .filter(|s| is_ref_id(s))
        .ok_or("invalid_ref")?;
    let ts = rec
        .get("ts")
        .and_then(Value::as_i64)
        .filter(|&n| n >= 0 && (n as u64) <= MAX_SAFE_INTEGER)
        .ok_or("invalid_ref")?;
    let data = rec.get("data").and_then(Value::as_object).ok_or("invalid_ref")?;

    let rec_machine = data
        .get("machine")
        .and_then(Value::as_str)
        .filter(|s| is_device_id(s))
        .ok_or("invalid_ref")?;
    let expected_uri = format!("bosun://thread/{}/ref/{}", entry.thread, &item[4..]);
    if data.get("uri").and_then(Value::as_str) != Some(expected_uri.as_str()) {
        return Err("invalid_ref");
    }
    let content_hash = data
        .get("contentHash")
        .and_then(Value::as_str)
        .filter(|s| s.len() == 43 && from_b64u_fixed::<32>(s).is_ok())
        .ok_or("invalid_ref")?;
    let snapshot = data
        .get("snapshot")
        .and_then(Value::as_str)
        .ok_or("invalid_ref")?;
    let ref_type = data
        .get("type")
        .and_then(Value::as_str)
        .ok_or("unsupported_content")?;

    if item != req.ref_id || rec_machine != machine_id {
        return Err("not_found");
    }

    match ref_type {
        "file_range" => {
            let path = data
                .get("path")
                .and_then(Value::as_str)
                .ok_or("invalid_ref")?;
            validate_ref_project_path(path)?;
            let saved_lines = parse_line_range_strict(data.get("lines").ok_or("invalid_ref")?)?;
            if snapshot.len() > MAX_REF_SNAPSHOT_BYTES {
                return Err("too_large");
            }

            // Try reading live file when root is available and contentHash still matches.
            if let Some(ref root) = entry.root {
                if let Ok(current_bytes) = read_ref_project_file(root, path, MAX_REF_FILE_BYTES) {
                    if (req.range.is_some() || current_bytes.len() <= MAX_REF_SNAPSHOT_BYTES)
                        && b64u(&sha256_parts(&[&current_bytes])) == content_hash
                    {
                        let current_text = std::str::from_utf8(&current_bytes)
                            .map_err(|_| "unsupported_content")?;
                        if current_text.contains('\0') {
                            return Err("unsupported_content");
                        }
                        let selected = if let Some((first, last)) = req.range {
                            select_reference_lines(current_text, first, last, LineEndMode::Text)
                                .ok_or("invalid_range")?
                        } else {
                            current_text.to_owned()
                        };
                        if selected.len() > MAX_REF_SNAPSHOT_BYTES {
                            return Err("too_large");
                        }
                        let mut out = json!({
                            "ref": req.ref_id,
                            "type": "file_range",
                            "source": "file",
                            "capturedAt": ts,
                            "text": selected,
                        });
                        if let Some((first, last)) = req.range {
                            out.as_object_mut()
                                .unwrap()
                                .insert("lines".into(), json!([first, last]));
                        }
                        return Ok(out);
                    }
                }
            }

            // Fall back to snapshot.
            let text = if let Some((first, last)) = req.range {
                if first < saved_lines.0 || last > saved_lines.1 {
                    return Err("invalid_range");
                }
                let offset = saved_lines.0 - 1;
                select_reference_lines(snapshot, first - offset, last - offset, LineEndMode::AllowEmpty)
                    .ok_or("invalid_range")?
            } else {
                snapshot.to_owned()
            };
            let lines = req.range.unwrap_or(saved_lines);
            Ok(json!({
                "ref": req.ref_id,
                "type": "file_range",
                "source": "snapshot",
                "capturedAt": ts,
                "text": text,
                "lines": [lines.0, lines.1],
            }))
        }
        "terminal" | "message_text" => {
            if snapshot.len() > MAX_REF_SNAPSHOT_BYTES {
                return Err("too_large");
            }
            if b64u(&sha256_parts(&[snapshot.as_bytes()])) != content_hash {
                return Err("invalid_ref");
            }
            let saved_lines = match data.get("lines") {
                None => None,
                Some(v) => Some(parse_line_range_strict(v)?),
            };
            let text = if let Some((first, last)) = req.range {
                if let Some(sl) = saved_lines {
                    if first < sl.0 || last > sl.1 {
                        return Err("invalid_range");
                    }
                }
                let offset = saved_lines.map(|sl| sl.0 - 1).unwrap_or(0);
                let end_mode = if ref_type == "terminal" && saved_lines.is_none() {
                    LineEndMode::Text
                } else {
                    LineEndMode::AllowEmpty
                };
                select_reference_lines(snapshot, first - offset, last - offset, end_mode)
                    .ok_or("invalid_range")?
            } else {
                snapshot.to_owned()
            };
            let mut out = json!({
                "ref": req.ref_id,
                "type": ref_type,
                "source": "snapshot",
                "capturedAt": ts,
                "text": text,
            });
            if let Some((first, last)) = req.range.or(saved_lines) {
                out.as_object_mut()
                    .unwrap()
                    .insert("lines".into(), json!([first, last]));
            }
            Ok(out)
        }
        "image" => {
            if req.range.is_some() {
                return Err("invalid_range");
            }
            let mime = data
                .get("mime")
                .and_then(Value::as_str)
                .ok_or("unsupported_content")?;
            if snapshot.len() > MAX_REF_SNAPSHOT_BYTES.saturating_mul(4).div_ceil(3) {
                return Err("too_large");
            }
            let bytes = from_b64u(snapshot).map_err(|_| "unsupported_content")?;
            if bytes.len() > MAX_REF_SNAPSHOT_BYTES {
                return Err("too_large");
            }
            if detect_image_mime(&bytes) != Some(mime) {
                return Err("unsupported_content");
            }
            if b64u(&sha256_parts(&[&bytes])) != content_hash {
                return Err("invalid_ref");
            }
            Ok(json!({
                "ref": req.ref_id,
                "type": "image",
                "source": "snapshot",
                "capturedAt": ts,
                "base64url": snapshot,
                "mime": mime,
            }))
        }
        _ => Err("unsupported_content"),
    }
}

/// Captured timeline/file reference ready to append to the thread record stream.
#[derive(Debug, Clone, PartialEq)]
pub struct CapturedRef {
    pub ref_id: String,
    pub thread: String,
    pub record: Value,
}

fn record_field_intact(record: &Map<String, Value>, field: &str) -> bool {
    let Some(data) = record.get("data").and_then(Value::as_object) else {
        return false;
    };
    let Some(truncated) = data.get("truncated") else {
        return true;
    };
    let Some(fields) = truncated.get("fields").and_then(Value::as_array) else {
        return false;
    };
    !fields.iter().any(|f| f.as_str() == Some(field))
}

/// Validates and captures a timeline `capture_ref` command (`terminal` or `message_text`)
/// matching `packages/protocol/src/timeline-references.ts:parseTimelineCapture` and
/// `apps/bosund/src/refs/terminal-reference.ts`.
pub fn handle_capture_ref(
    body: &Value,
    machine_id: &str,
    ts_ms: i64,
    lookup_source: impl FnOnce(&str, u64, u64) -> Option<Value>,
) -> Result<CapturedRef, &'static str> {
    if !is_device_id(machine_id) {
        return Err("invalid_ref");
    }
    let map = body.as_object().ok_or("invalid_ref")?;
    if map.get("op").and_then(Value::as_str) != Some("capture_ref") {
        return Err("invalid_ref");
    }
    let ref_type = map.get("type").and_then(Value::as_str).ok_or("invalid_ref")?;
    let span_key = match ref_type {
        "terminal" => "range",
        "message_text" => "selection",
        _ => return Err("invalid_ref"),
    };
    for key in map.keys() {
        if !matches!(
            key.as_str(),
            "op" | "thread" | "epoch" | "item" | "sourceEpoch" | "sourceSeq" | "type" | "ckpt"
        ) && key.as_str() != span_key
        {
            return Err("invalid_ref");
        }
    }

    let thread = map
        .get("thread")
        .and_then(Value::as_str)
        .filter(|s| is_wire_id(s))
        .ok_or("invalid_ref")?;
    let item = map
        .get("item")
        .and_then(Value::as_str)
        .filter(|s| is_wire_id(s))
        .ok_or("invalid_ref")?;
    let _epoch = map
        .get("epoch")
        .and_then(Value::as_u64)
        .filter(|&n| n <= MAX_SAFE_INTEGER)
        .ok_or("invalid_ref")?;
    let source_epoch = map
        .get("sourceEpoch")
        .and_then(Value::as_u64)
        .filter(|&n| n <= MAX_SAFE_INTEGER)
        .ok_or("invalid_ref")?;
    let source_seq = map
        .get("sourceSeq")
        .and_then(Value::as_u64)
        .filter(|&n| n >= 1 && n <= MAX_SAFE_INTEGER)
        .ok_or("invalid_ref")?;

    let span_arr = map
        .get(span_key)
        .and_then(Value::as_array)
        .filter(|a| a.len() == 2)
        .ok_or("invalid_range")?;
    let s0 = span_arr[0]
        .as_u64()
        .filter(|&n| n <= MAX_SAFE_INTEGER)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or("invalid_range")?;
    let s1 = span_arr[1]
        .as_u64()
        .filter(|&n| n <= MAX_SAFE_INTEGER)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or("invalid_range")?;

    if ref_type == "terminal" {
        if s0 < 1 || s1 < s0 {
            return Err("invalid_range");
        }
    } else if s1 < s0.saturating_add(1) {
        return Err("invalid_range");
    }

    let source_val = lookup_source(thread, source_epoch, source_seq).ok_or("not_found")?;
    let source_rec = source_val.as_object().ok_or("not_found")?;
    if source_rec.get("item").and_then(Value::as_str) != Some(item) {
        return Err("not_found");
    }

    let key_uuid = uuid_v4();
    let ref_id = format!("ref_{key_uuid}");
    let uri = format!("bosun://thread/{thread}/ref/{key_uuid}");

    let data = if ref_type == "terminal" {
        let kind = source_rec.get("kind").and_then(Value::as_str).unwrap_or("");
        let status = source_rec.get("status").and_then(Value::as_str).unwrap_or("");
        if kind != "command"
            || !matches!(status, "completed" | "failed" | "interrupted" | "cancelled")
            || !record_field_intact(source_rec, "output")
        {
            return Err("unavailable");
        }
        let rec_data = source_rec
            .get("data")
            .and_then(Value::as_object)
            .ok_or("unavailable")?;
        let output = rec_data
            .get("output")
            .and_then(Value::as_str)
            .ok_or("unavailable")?;
        let output_truncated = match rec_data.get("outputTruncated") {
            None => false,
            Some(v) => v.as_bool().ok_or("unavailable")?,
        };
        if output.len() > MAX_REF_FILE_BYTES {
            return Err("too_large");
        }
        let end_mode = if output_truncated {
            LineEndMode::LineBreak
        } else {
            LineEndMode::Text
        };
        let snapshot = select_reference_lines(output, s0, s1, end_mode).ok_or("invalid_range")?;
        if snapshot.len() > MAX_REF_SNAPSHOT_BYTES {
            return Err("too_large");
        }
        let content_hash = b64u(&sha256_parts(&[snapshot.as_bytes()]));
        json!({
            "machine": machine_id,
            "uri": uri,
            "type": "terminal",
            "lines": [s0, s1],
            "contentHash": content_hash,
            "snapshot": snapshot,
            "source": {
                "item": item,
                "sourceEpoch": source_epoch,
                "sourceSeq": source_seq,
            },
        })
    } else {
        let kind = source_rec.get("kind").and_then(Value::as_str).unwrap_or("");
        let status = source_rec.get("status").and_then(Value::as_str).unwrap_or("");
        if !matches!(kind, "user_message" | "assistant_message")
            || status != "completed"
            || !record_field_intact(source_rec, "text")
        {
            return Err("not_found");
        }
        let text = source_rec
            .get("data")
            .and_then(|d| d.get("text"))
            .and_then(Value::as_str)
            .ok_or("not_found")?;
        let snapshot = slice_utf16_selection(text, s0, s1).ok_or("invalid_range")?;
        if snapshot.len() > MAX_REF_SNAPSHOT_BYTES {
            return Err("too_large");
        }
        let content_hash = b64u(&sha256_parts(&[snapshot.as_bytes()]));
        json!({
            "machine": machine_id,
            "uri": uri,
            "type": "message_text",
            "contentHash": content_hash,
            "snapshot": snapshot,
            "source": {
                "item": item,
                "sourceEpoch": source_epoch,
                "sourceSeq": source_seq,
                "selection": [s0, s1],
            },
        })
    };

    let record = json!({
        "item": ref_id,
        "kind": "ref",
        "status": "completed",
        "ts": ts_ms,
        "data": data,
    });
    Ok(CapturedRef {
        ref_id,
        thread: thread.to_owned(),
        record,
    })
}

/// Captures a `file_range` reference record from a project file strictly inside `root`.
pub fn capture_file_range_ref(
    thread: &str,
    machine_id: &str,
    root: &Path,
    rel_path: &str,
    lines: (usize, usize),
    ts_ms: i64,
) -> Result<CapturedRef, &'static str> {
    if !is_wire_id(thread) || !is_device_id(machine_id) {
        return Err("invalid_ref");
    }
    if lines.0 < 1 || lines.1 < lines.0 {
        return Err("invalid_range");
    }
    let bytes = read_ref_project_file(root, rel_path, MAX_REF_FILE_BYTES)?;
    let full_text = std::str::from_utf8(&bytes).map_err(|_| "unsupported_content")?;
    if full_text.contains('\0') {
        return Err("unsupported_content");
    }
    let snapshot =
        select_reference_lines(full_text, lines.0, lines.1, LineEndMode::Text).ok_or("invalid_range")?;
    if snapshot.len() > MAX_REF_SNAPSHOT_BYTES {
        return Err("too_large");
    }
    let content_hash = b64u(&sha256_parts(&[&bytes]));
    let key_uuid = uuid_v4();
    let ref_id = format!("ref_{key_uuid}");
    let uri = format!("bosun://thread/{thread}/ref/{key_uuid}");

    let mut data = Map::new();
    data.insert("machine".into(), json!(machine_id));
    data.insert("uri".into(), json!(uri));
    data.insert("type".into(), json!("file_range"));
    data.insert("path".into(), json!(rel_path));
    data.insert("lines".into(), json!([lines.0, lines.1]));
    data.insert("contentHash".into(), json!(content_hash));
    data.insert("snapshot".into(), json!(snapshot));

    let record = json!({
        "item": ref_id,
        "kind": "ref",
        "status": "completed",
        "ts": ts_ms,
        "data": Value::Object(data),
    });
    Ok(CapturedRef {
        ref_id,
        thread: thread.to_owned(),
        record,
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{create_device, DeviceRole};
    use tempfile::tempdir;

    fn run_test_git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Bosun Test")
            .env("GIT_AUTHOR_EMAIL", "test@bosun.local")
            .env("GIT_COMMITTER_NAME", "Bosun Test")
            .env("GIT_COMMITTER_EMAIL", "test@bosun.local")
            .current_dir(dir)
            .status()
            .expect("git command should spawn");
        assert!(status.success(), "git {:?} failed", args);
    }

    fn init_git_repo_with_commit(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        run_test_git(dir, &["init", "-q", "-b", "main"]);
        fs::write(dir.join("README.md"), "hello world\nline two\nline three\n").unwrap();
        run_test_git(dir, &["add", "README.md"]);
        run_test_git(dir, &["commit", "-q", "-m", "initial commit"]);
    }

    #[test]
    fn project_folders_pagination_navigation_and_security() {
        let tmp = tempdir().unwrap();
        let home = fs::canonicalize(tmp.path()).unwrap();
        let bosun_home = home.join(".bosun");
        fs::create_dir_all(&bosun_home).unwrap();
        fs::create_dir_all(home.join(".bosun-staging")).unwrap();
        fs::create_dir_all(home.join(".hidden")).unwrap();

        // Create 65 numbered directories to verify natural sort & 64-item pagination.
        for i in 0..=FOLDER_PAGE_SIZE {
            fs::create_dir_all(home.join(format!("work{i}"))).unwrap();
        }
        fs::create_dir_all(home.join("work0").join("sub")).unwrap();

        let projects = ProjectRegistry::load(&bosun_home);
        let exp = now_ms() + 30_000;

        // Page 1 at `$HOME`: skips `.bosun`, `.bosun-staging`, `.hidden`; exact 4-key schema.
        let page1 = handle_project_folders(
            &json!({ "op": "project_folders", "expiresAt": exp }),
            &home,
            &projects,
        )
        .unwrap();
        let obj1 = page1.as_object().unwrap();
        assert_eq!(obj1.len(), 4);
        let token1 = obj1["folder"].as_str().unwrap();
        assert!(is_folder_token(token1));
        let names1 = obj1["names"].as_array().unwrap();
        assert_eq!(names1.len(), FOLDER_PAGE_SIZE);
        assert_eq!(names1[0], "work0");
        assert_eq!(names1[1], "work1");
        assert_eq!(names1[10], "work10");
        assert_eq!(obj1["more"], true);
        assert_eq!(obj1["canAdd"], false);

        // Page 2 via `next: true`: contains `work64`.
        let page2 = handle_project_folders(
            &json!({ "op": "project_folders", "folder": token1, "next": true, "expiresAt": exp }),
            &home,
            &projects,
        )
        .unwrap();
        assert_eq!(page2["names"], json!(["work64"]));
        assert_eq!(page2["more"], false);

        // Reject client-supplied path, expired deadline, and conflicting fields.
        assert_eq!(
            handle_project_folders(&json!({ "op": "project_folders", "path": home }), &home, &projects),
            Err("invalid")
        );
        assert_eq!(
            handle_project_folders(
                &json!({ "op": "project_folders", "expiresAt": now_ms() - 10 }),
                &home,
                &projects
            ),
            Err("expired")
        );
        assert_eq!(
            handle_project_folders(
                &json!({ "op": "project_folders", "folder": token1, "next": true, "child": 0 }),
                &home,
                &projects
            ),
            Err("invalid")
        );

        // Descend into `work0` (child 0) -> `canAdd: true`.
        let work0_page = handle_project_folders(
            &json!({ "op": "project_folders", "folder": token1, "child": 0, "expiresAt": exp }),
            &home,
            &projects,
        )
        .unwrap();
        assert_eq!(work0_page["names"], json!(["sub"]));
        assert_eq!(work0_page["canAdd"], true);

        // Cannot register `$HOME` itself (`canAdd == false`).
        assert_eq!(
            handle_project_folder_add(
                &json!({ "op": "project_folder_add", "folder": token1, "expiresAt": exp }),
                &home,
                &bosun_home,
                &projects
            ),
            Err("not_readable")
        );

        // Cannot pass raw path to `project_folder_add`.
        assert_eq!(
            handle_project_folder_add(
                &json!({ "op": "project_folder_add", "folder": work0_page["folder"], "path": "/etc" }),
                &home,
                &bosun_home,
                &projects
            ),
            Err("invalid")
        );

        // Register `work0` via its opaque token -> succeeds, second call reports duplicate.
        let (proj_id, dup1) = handle_project_folder_add(
            &json!({ "op": "project_folder_add", "folder": work0_page["folder"], "expiresAt": exp }),
            &home,
            &bosun_home,
            &projects,
        )
        .unwrap();
        assert!(!dup1);
        assert!(is_project_id(&proj_id));

        let (proj_id2, dup2) = handle_project_folder_add(
            &json!({ "op": "project_folder_add", "folder": work0_page["folder"], "expiresAt": exp }),
            &home,
            &bosun_home,
            &projects,
        )
        .unwrap();
        assert!(dup2);
        assert_eq!(proj_id2, proj_id);

        // Symlink swap attack on `work1` -> rejected with `not_readable`.
        #[cfg(unix)]
        {
            fs::remove_dir(home.join("work1")).unwrap();
            std::os::unix::fs::symlink(&bosun_home, home.join("work1")).unwrap();
            assert_eq!(
                handle_project_folders(
                    &json!({ "op": "project_folders", "folder": token1, "child": 1, "expiresAt": exp }),
                    &home,
                    &projects
                ),
                Err("not_readable")
            );
        }
    }

    #[test]
    fn folders_that_macos_guards_are_told_apart() {
        let home = Path::new("/Users/me");
        for path in ["/Users/me/Desktop/app", "/Users/me/Documents", "/Users/me/Downloads/x/y", "/Volumes/Disk/app"] {
            assert!(system_asks_first(home, Path::new(path)), "{path}");
        }
        for path in ["/Users/me/code/Desktop", "/Users/me/Desktop2/app", "/Users/other/Desktop/app", "/Users/me"] {
            assert!(!system_asks_first(home, Path::new(path)), "{path}");
        }
    }

    #[test]
    fn discover_project_candidates_and_add_candidate() {
        let tmp = tempdir().unwrap();
        let home = fs::canonicalize(tmp.path()).unwrap();
        let bosun_home = home.join(".bosun");
        fs::create_dir_all(&bosun_home).unwrap();

        let repo_a = home.join("alpha-app");
        let repo_b = home.join("beta-lib");
        init_git_repo_with_commit(&repo_a);
        run_test_git(
            &repo_a,
            &["remote", "add", "origin", "git@github.com:bosun-dev/alpha.git"],
        );
        fs::create_dir_all(&repo_b).unwrap();

        // Write a Claude session file referencing repo_a and a Codex rollout referencing both.
        let claude_proj = home.join(".claude").join("projects").join("alpha");
        fs::create_dir_all(&claude_proj).unwrap();
        fs::write(
            claude_proj.join("sess1.jsonl"),
            format!("{{\"cwd\":\"{}\",\"type\":\"user\"}}\n", repo_a.display()),
        )
        .unwrap();

        let codex_day = home.join(".codex").join("sessions").join("2026").join("12").join("13");
        fs::create_dir_all(&codex_day).unwrap();
        fs::write(
            codex_day.join("rollout-001.jsonl"),
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":\"{}\"}}}}\n",
                repo_a.display()
            ),
        )
        .unwrap();
        fs::write(
            codex_day.join("rollout-002.jsonl"),
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":\"{}\"}}}}\n",
                repo_b.display()
            ),
        )
        .unwrap();

        let projects = ProjectRegistry::load(&bosun_home);
        let candidates = discover_project_candidates(&home, &projects);
        assert_eq!(candidates.len(), 2);

        // Validate exact `readDiscoveredProjects` invariants.
        let mut prev_ts = i64::MAX;
        for c in &candidates {
            let cand_id = c["candidate"].as_str().unwrap();
            assert!(is_candidate_id(cand_id));
            let ts = c["lastUsedAt"].as_i64().unwrap();
            assert!(ts >= 0 && ts <= prev_ts);
            prev_ts = ts;
            let runtimes = c["runtimes"].as_array().unwrap();
            assert!(!runtimes.is_empty());
            for rt in runtimes {
                assert!(matches!(rt.as_str(), Some("claude" | "codex")));
            }
        }

        let alpha = candidates
            .iter()
            .find(|c| c["name"] == "alpha-app")
            .expect("alpha-app should be discovered");
        assert_eq!(alpha["path"], "~/alpha-app");
        assert_eq!(alpha["remote"], "github.com/bosun-dev/alpha");
        assert_eq!(alpha["branch"], "main");
        assert_eq!(alpha["runtimes"].as_array().unwrap().len(), 2);

        // Add candidate -> succeeds, second call reports duplicate.
        let alpha_id = alpha["candidate"].as_str().unwrap();
        let (proj_id, dup1) = handle_project_add_candidate(alpha_id, &candidates, &projects).unwrap();
        assert!(!dup1);
        assert!(is_project_id(&proj_id));

        let (proj_id2, dup2) = handle_project_add_candidate(alpha_id, &candidates, &projects).unwrap();
        assert!(dup2);
        assert_eq!(proj_id2, proj_id);

        // Unknown candidate rejected.
        let missing = format!("cand_{}", "a".repeat(26));
        assert_eq!(
            handle_project_add_candidate(&missing, &candidates, &projects),
            Err("unknown_candidate")
        );
        assert_eq!(
            handle_project_add_candidate("bad_id", &candidates, &projects),
            Err("invalid")
        );
    }

    #[test]
    fn project_workspaces_list_and_worktree_actions() {
        let tmp = tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        let bosun_home = root.join(".bosun");
        let repo = root.join("repo");
        init_git_repo_with_commit(&repo);

        // Add a user-made linked worktree outside bosun_home.
        let linked_wt = root.join("linked-wt");
        run_test_git(
            &repo,
            &["worktree", "add", "-b", "feature-x", linked_wt.to_str().unwrap()],
        );
        fs::write(linked_wt.join("dirty.txt"), "changes").unwrap();

        let projects = ProjectRegistry::load(&bosun_home);
        let (entry, _) = projects.add_path(&repo, Some("manual")).unwrap();

        // List workspaces and verify strict `readProjectWorkspaces` invariants.
        let listing = list_project_workspaces(&repo, &entry.id).unwrap();
        assert_eq!(listing["checkout"]["branch"], "refs/heads/main");
        assert!(is_workspace_commit(listing["checkout"]["head"].as_str().unwrap()));
        assert_eq!(listing["checkout"]["dirty"], false);
        assert_eq!(listing["worktrees"].as_array().unwrap().len(), 1);
        let wt0 = &listing["worktrees"][0];
        assert_eq!(wt0["source"], "linked");
        assert!(wt0["worktree"].as_str().unwrap().starts_with("wtl_"));
        assert_eq!(wt0["branch"], "refs/heads/feature-x");
        assert_eq!(wt0["dirty"], true);
        assert!(wt0.get("owner").is_none());
        assert!(listing["commits"].as_array().unwrap().len() >= 1);
        assert_eq!(listing["commits"][0]["subject"], "initial commit");
        assert!(listing["branches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["ref"] == "refs/heads/main"));

        // Verify NO location-leaking keys appear anywhere in serialized output.
        let raw_json = serde_json::to_string(&listing).unwrap();
        assert!(!raw_json.contains("\"path\""));
        assert!(!raw_json.contains("\"root\""));
        assert!(!raw_json.contains("\"cwd\""));
        assert!(raw_json.len() <= PROJECT_WORKSPACES_MAX_BYTES);

        // Attach to linked worktree.
        let attached = apply_workspace_action(
            &json!({
                "op": "workspace_action",
                "action": "attach",
                "project": entry.id,
                "worktree": wt0["worktree"],
            }),
            &projects,
        )
        .unwrap();
        assert_eq!(attached["source"], "linked");
        assert_eq!(attached["branch"], "refs/heads/feature-x");

        // Create managed worktree, pin/unpin, cleanup settings, remove, and prune.
        let created = apply_workspace_action(
            &json!({
                "op": "workspace_action",
                "action": "create",
                "project": entry.id,
                "base": "HEAD",
            }),
            &projects,
        )
        .unwrap();
        let managed_id = created["worktree"].as_str().unwrap().to_owned();
        assert!(managed_id.starts_with("thr_"));

        let settings = apply_workspace_action(
            &json!({ "op": "workspace_cleanup_settings", "after": "6h" }),
            &projects,
        )
        .unwrap();
        assert_eq!(settings["after"], "6h");
        let loaded_cfg = WorkspaceCleanupConfig::load(&bosun_home);
        assert_eq!(loaded_cfg.after, WorkspaceCleanupDelay::SixHours);
        let inv = loaded_cfg.inventory_summary(&bosun_home);
        assert_eq!(inv["after"], "6h");
        assert!(inv["bytes"].is_u64());

        apply_workspace_action(
            &json!({ "op": "workspace_action", "action": "pin", "workspace": managed_id }),
            &projects,
        )
        .unwrap();
        assert!(WorkspaceCleanupConfig::load(&bosun_home)
            .pinned
            .contains(&managed_id));

        apply_workspace_action(
            &json!({ "op": "workspace_action", "action": "unpin", "workspace": managed_id }),
            &projects,
        )
        .unwrap();
        assert!(!WorkspaceCleanupConfig::load(&bosun_home)
            .pinned
            .contains(&managed_id));

        apply_workspace_action(
            &json!({
                "op": "workspace_action",
                "action": "remove",
                "project": entry.id,
                "workspace": managed_id,
            }),
            &projects,
        )
        .unwrap();
        assert!(!bosun_home.join("worktrees").join(&managed_id).exists());

        apply_workspace_action(
            &json!({
                "op": "workspace_action",
                "action": "prune",
                "project": entry.id,
            }),
            &projects,
        )
        .unwrap();
    }

    #[test]
    fn scratch_list_and_safe_no_follow_remove() {
        let tmp = tempdir().unwrap();
        let bosun_home = tmp.path().join(".bosun");
        let scratch_root = bosun_home.join("scratch");
        let outside = tmp.path().join("outside-precious");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "must survive").unwrap();

        let thread_id = format!("thr_{}", "a".repeat(26));
        let scratch_dir = scratch_root.join(&thread_id);
        fs::create_dir_all(scratch_dir.join("nested")).unwrap();
        fs::write(scratch_dir.join("nested").join("data.bin"), vec![42u8; 128]).unwrap();
        // Invalid directory name should be ignored by `list_scratch_directories`.
        fs::create_dir_all(scratch_root.join("not-a-thread")).unwrap();

        // Place a symlink inside the scratch directory pointing to `outside`!
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, scratch_dir.join("escape-link")).unwrap();

        let listed = list_scratch_directories(&bosun_home);
        let arr = listed.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0].as_object().unwrap().len(), 3);
        assert_eq!(arr[0]["thread"], thread_id);
        assert_eq!(arr[0]["bytes"], 128);
        assert_eq!(arr[0]["state"], "idle");

        // Invalid thread id rejected.
        assert_eq!(
            remove_scratch_directory(&bosun_home, "../outside-precious"),
            Err("invalid")
        );

        // Remove scratch dir: succeeds, deletes scratch dir, AND preserves `outside/keep.txt`!
        let removed = remove_scratch_directory(&bosun_home, &thread_id).unwrap();
        assert_eq!(removed["outcome"], "accepted");
        assert_eq!(removed["disposition"], "applied");
        assert_eq!(removed["thread"], thread_id);
        assert!(!scratch_dir.exists());
        assert_eq!(fs::read_to_string(outside.join("keep.txt")).unwrap(), "must survive");

        // Second removal returns `unknown_thread`.
        assert_eq!(
            remove_scratch_directory(&bosun_home, &thread_id),
            Err("unknown_thread")
        );

        // A removal that a crash ended is finished later, and clients do not see it.
        let left = scratch_root.join(format!("{thread_id}.removing"));
        fs::create_dir_all(left.join("nested")).unwrap();
        assert_eq!(list_scratch_directories(&bosun_home), json!([]));
        purge_removed_scratch(&bosun_home);
        assert!(!left.exists() && scratch_root.join("not-a-thread").exists());
    }

    #[test]
    fn file_browser_containment_search_diff_status_and_framed_results() {
        let tmp = tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap().join("proj");
        let outside = fs::canonicalize(tmp.path()).unwrap().join("secret.txt");
        fs::write(&outside, "TOP_SECRET").unwrap();

        init_git_repo_with_commit(&root);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules").join("pkg")).unwrap();
        fs::write(root.join("src").join("main.rs"), "fn main() {\n    println!(\"hello bosun\");\n}\n").unwrap();
        fs::write(root.join("src").join("bin.dat"), [0u8, 1, 2, 3, 255]).unwrap();
        fs::write(root.join(".env"), "API_KEY=nope").unwrap();
        fs::write(root.join("id_ed25519"), "PRIVATE").unwrap();
        fs::write(root.join("node_modules").join("pkg").join("a.js"), "bosun").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, root.join("src").join("escape.txt")).unwrap();

        // 1. Tree listing skips `.git`, `.env`, `id_ed25519`, `node_modules`, and symlinks.
        let tree_res = handle_file_op(&json!({ "op": "fs.listTree", "path": "" }), &root).unwrap();
        let tree_str = serde_json::to_string(&tree_res["entries"]).unwrap();
        assert!(tree_str.contains("main.rs"));
        assert!(!tree_str.contains(".env"));
        assert!(!tree_str.contains(".git"));
        assert!(!tree_str.contains("id_ed25519"));
        assert!(!tree_str.contains("node_modules"));
        assert!(!tree_str.contains("escape.txt"));

        // 2. Path traversal, denied components, and symlink escape are rejected.
        assert_eq!(
            handle_file_op(&json!({ "op": "fs.readFile", "path": "../secret.txt" }), &root),
            Err("invalid_path")
        );
        assert_eq!(
            handle_file_op(&json!({ "op": "fs.readFile", "path": ".env" }), &root),
            Err("denied")
        );
        assert_eq!(
            handle_file_op(&json!({ "op": "fs.readFile", "path": ".git/HEAD" }), &root),
            Err("denied")
        );
        assert_eq!(
            handle_file_op(&json!({ "op": "fs.readFile", "path": "id_ed25519" }), &root),
            Err("denied")
        );
        #[cfg(unix)]
        assert_eq!(
            handle_file_op(&json!({ "op": "fs.readFile", "path": "src/escape.txt" }), &root),
            Err("denied")
        );

        // 3. Bounded file read with line range + binary detection.
        let read_ranged = handle_file_op(
            &json!({ "op": "fs.readFile", "path": "src/main.rs", "range": [2, 2] }),
            &root,
        )
        .unwrap();
        assert_eq!(read_ranged["text"], "    println!(\"hello bosun\");");
        assert_eq!(read_ranged["binary"], false);

        let read_bin = handle_file_op(
            &json!({ "op": "fs.readFile", "path": "src/bin.dat" }),
            &root,
        )
        .unwrap();
        assert_eq!(read_bin["format"], "binary");
        assert_eq!(read_bin["binary"], true);
        assert_eq!(read_bin["blob"]["bytes"], 0);

        // 4. §5.6 Framed file result manifest & frame digest check.
        let thread = format!("thr_{}", "b".repeat(26));
        let req = parse_file_request(&json!({
            "op": "fs.readFile",
            "thread": thread,
            "epoch": 0,
            "path": "src/main.rs",
        }))
        .unwrap();
        let framed = prepare_file_result(&req, &root, "dev_a", "dev_b", "cmd_1").unwrap();
        assert_eq!(framed.blob.format, "utf8");
        assert_eq!(framed.blob.count, 1);
        assert_eq!(framed.frames.len(), 1);
        assert!(framed.frames[0].id.starts_with("frm_"));
        assert_eq!(framed.frames[0].id.len(), 30);

        // 5. Text search finds `bosun` in `src/main.rs` and skips `node_modules`, `.env`, binary.
        let search_res = handle_file_op(
            &json!({ "op": "fs.search", "query": "BOSUN", "caseSensitive": false }),
            &root,
        )
        .unwrap();
        let matches = search_res["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["path"], "src/main.rs");
        assert_eq!(matches[0]["line"], 2);

        // 6. Git status & git diff.
        fs::write(root.join("README.md"), "hello world\nmodified line\nline three\n").unwrap();
        let status = handle_file_op(&json!({ "op": "git.status" }), &root).unwrap();
        assert_eq!(status["branch"], "main");
        assert_eq!(status["dirty"], true);
        assert!(status["porcelain"].as_str().unwrap().contains("README.md"));

        let diff = handle_file_op(&json!({ "op": "git.diff", "path": "README.md" }), &root).unwrap();
        assert!(diff["diff"].as_str().unwrap().contains("-line two"));
        assert!(diff["diff"].as_str().unwrap().contains("+modified line"));
        assert_eq!(diff["truncated"], false);
    }

    /// What a shell command left behind is visible, and what §5.6 keeps out is not, by name or by content.
    #[test]
    fn git_changes_show_new_files_and_keep_secrets_out() {
        let tmp = tempdir().unwrap();
        let repo = fs::canonicalize(tmp.path()).unwrap().join("proj");
        init_git_repo_with_commit(&repo);
        fs::create_dir_all(repo.join("app/new")).unwrap();
        fs::create_dir_all(repo.join("app/.env.d")).unwrap();
        fs::write(repo.join(".gitignore"), "*.log\n").unwrap();
        for (path, text) in [("app/.env", "OLD_SECRET"), ("app/Server.KEY", "OLD_KEY"), ("app/.env.d/x", "OLD_X"), ("app/a.txt", "one\n"), ("app/gone.txt", "gone\n")] {
            fs::write(repo.join(path), text).unwrap();
        }
        run_test_git(&repo, &["add", "-f", "."]);
        run_test_git(&repo, &["commit", "-q", "-m", "files"]);
        for (path, text) in [
            ("app/.env", "NEW_SECRET"), ("app/Server.KEY", "NEW_KEY"), ("app/.env.d/x", "NEW_X"), ("app/a.txt", "two\n"),
            ("app/new/b.txt", "first\nlast"), ("app/new/.env.local", "NEW_SECRET"), ("app/run.log", "IGNORED"), ("outside.txt", "OUTSIDE"),
        ] {
            fs::write(repo.join(path), text).unwrap();
        }
        fs::remove_file(repo.join("app/gone.txt")).unwrap();
        fs::write(repo.join("app/new/pic.bin"), [0u8, 1, 2]).unwrap();
        // The project is only a part of the repository.
        let root = repo.join("app");
        let diff = |body: Value| {
            let mut request = json!({ "op": "git.diff" });
            request.as_object_mut().unwrap().extend(body.as_object().unwrap().clone());
            handle_file_op(&request, &root)
        };

        let status = handle_file_op(&json!({ "op": "git.status" }), &root).unwrap();
        assert_eq!(status["entries"], json!([
            { "status": " M", "path": "a.txt" },
            { "status": " D", "path": "gone.txt" },
            { "status": "??", "path": "new/b.txt" },
            { "status": "??", "path": "new/pic.bin" },
        ]));
        assert_eq!((&status["dirty"], &status["truncated"]), (&json!(true), &json!(false)));
        assert!(!status["porcelain"].as_str().unwrap().contains("env"));

        let whole = diff(json!({ "base": "HEAD" })).unwrap()["diff"].as_str().unwrap().to_owned();
        assert!(whole.contains("+two") && whole.contains("-gone"), "{whole}");
        for hidden in ["SECRET", "KEY", "_X", "OUTSIDE", "IGNORED"] {
            assert!(!whole.contains(hidden), "{whole}");
        }
        assert_eq!(
            diff(json!({ "base": "HEAD", "path": "new/b.txt" })).unwrap()["diff"],
            "--- /dev/null\n+++ b/new/b.txt\n@@ -0,0 +1,2 @@\n+first\n+last\n\\ No newline at end of file\n"
        );
        assert!(diff(json!({ "base": "HEAD", "path": "gone.txt" })).unwrap()["diff"].as_str().unwrap().contains("-gone"));
        assert_eq!(diff(json!({ "path": "new/pic.bin" })).unwrap()["diff"], "Binary files /dev/null and b/new/pic.bin differ\n");
        assert_eq!(diff(json!({ "base": "HEAD", "path": "run.log" })).unwrap()["diff"], "");
        assert_eq!(diff(json!({ "base": "HEAD", "path": ".env" })), Err("denied"));
        // Neither wildcards nor a file in place of a commit reach a kept-out file.
        assert_eq!(diff(json!({ "base": "HEAD", "path": "*en*" })).unwrap()["diff"], "");
        assert_eq!(diff(json!({ "base": "HEAD", "path": "[.]env" })).unwrap()["diff"], "");
        assert!(diff(json!({ "base": "HEAD:app/.env", "path": "a.txt" })).is_err());
    }

    #[test]
    fn git_changes_without_a_first_commit_or_a_repository() {
        let tmp = tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        fs::write(root.join("a.txt"), "one\n").unwrap();
        let ask = |body: Value| handle_file_op(&body, &root);
        let diff = json!({ "op": "git.diff", "base": "HEAD", "path": "a.txt" });
        assert_eq!(ask(json!({ "op": "git.status" })), Err("not_a_repo"));
        assert_eq!(ask(diff.clone()), Err("not_a_repo"));

        run_test_git(&root, &["init", "-q"]);
        for staged in [false, true] {
            if staged {
                run_test_git(&root, &["add", "a.txt"]);
            }
            assert_eq!(ask(json!({ "op": "git.status" })).unwrap()["entries"][0]["path"], "a.txt");
            assert!(ask(diff.clone()).unwrap()["diff"].as_str().unwrap().ends_with("@@ -0,0 +1,1 @@\n+one\n"));
        }
    }

    #[test]
    fn read_ref_and_capture_ref_roundtrip() {
        let tmp = tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap().join("proj");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("notes.txt"), "first\nsecond\nthird\nfourth\n").unwrap();

        let machine = create_device(DeviceRole::Machine);
        let thread = format!("thr_{}", "c".repeat(26));

        // 1. Capture file_range ref and read it live + with narrower subrange.
        let file_ref = capture_file_range_ref(
            &thread,
            &machine.device,
            &root,
            "notes.txt",
            (2, 3),
            1_700_000_000_000,
        )
        .unwrap();
        let live_read = handle_read_ref(
            &json!({ "op": "read_ref", "ref": file_ref.ref_id, "range": [1, 4] }),
            &machine.device,
            |_| {
                Some(StoredRefEntry {
                    thread: thread.clone(),
                    record: file_ref.record.clone(),
                    root: Some(root.clone()),
                })
            },
        )
        .unwrap();
        assert_eq!(live_read["source"], "file");
        assert_eq!(live_read["text"], "first\nsecond\nthird\nfourth");

        // Modify file -> live contentHash mismatches -> falls back to verified snapshot!
        fs::write(root.join("notes.txt"), "changed!\n").unwrap();
        let snap_read = handle_read_ref(
            &json!({ "op": "read_ref", "ref": file_ref.ref_id }),
            &machine.device,
            |_| {
                Some(StoredRefEntry {
                    thread: thread.clone(),
                    record: file_ref.record.clone(),
                    root: Some(root.clone()),
                })
            },
        )
        .unwrap();
        assert_eq!(snap_read["source"], "snapshot");
        assert_eq!(snap_read["text"], "second\nthird");
        assert_eq!(snap_read["lines"], json!([2, 3]));

        // 2. Capture terminal ref and message_text ref via `handle_capture_ref`.
        let cmd_record = json!({
            "item": "cmd_1",
            "kind": "command",
            "status": "completed",
            "ts": 1_700_000_000_100i64,
            "data": { "output": "alpha\nbeta\ngamma\n" },
        });
        let term_ref = handle_capture_ref(
            &json!({
                "op": "capture_ref",
                "thread": thread,
                "epoch": 0,
                "item": "cmd_1",
                "sourceEpoch": 0,
                "sourceSeq": 2,
                "type": "terminal",
                "range": [2, 3],
            }),
            &machine.device,
            1_700_000_000_200,
            |_, _, _| Some(cmd_record.clone()),
        )
        .unwrap();
        assert_eq!(term_ref.record["data"]["snapshot"], "beta\ngamma");

        let msg_record = json!({
            "item": "msg_1",
            "kind": "assistant_message",
            "status": "completed",
            "ts": 1_700_000_000_300i64,
            "data": { "text": "Hello 世界!" },
        });
        let msg_ref = handle_capture_ref(
            &json!({
                "op": "capture_ref",
                "thread": thread,
                "epoch": 0,
                "item": "msg_1",
                "sourceEpoch": 0,
                "sourceSeq": 3,
                "type": "message_text",
                "selection": [6, 8],
            }),
            &machine.device,
            1_700_000_000_400,
            |_, _, _| Some(msg_record.clone()),
        )
        .unwrap();
        assert_eq!(msg_ref.record["data"]["snapshot"], "世界");

        let read_msg = handle_read_ref(
            &json!({ "op": "read_ref", "ref": msg_ref.ref_id }),
            &machine.device,
            |_| {
                Some(StoredRefEntry {
                    thread: thread.clone(),
                    record: msg_ref.record.clone(),
                    root: None,
                })
            },
        )
        .unwrap();
        assert_eq!(read_msg["type"], "message_text");
        assert_eq!(read_msg["text"], "世界");
    }

    #[test]
    fn wire_validation_edge_cases_across_all_handlers() {
        // 1. Workspace command parser strict closed fields & discardBind validation.
        assert!(parse_workspace_command(&json!({
            "op": "workspace_cleanup_settings",
            "after": "24h"
        }))
        .is_ok());
        assert_eq!(
            parse_workspace_command(&json!({
                "op": "workspace_cleanup_settings",
                "after": "99h"
            })),
            Err("invalid")
        );
        assert_eq!(
            parse_workspace_command(&json!({
                "op": "workspace_action",
                "action": "clean_completed",
                "workspace": "thr_abc"
            })),
            Err("invalid")
        );
        let valid_bind = b64u(&[7u8; 32]);
        assert!(parse_workspace_command(&json!({
            "op": "workspace_action",
            "action": "discard",
            "workspace": "thr_abc",
            "discardBind": valid_bind
        }))
        .is_ok());
        assert_eq!(
            parse_workspace_command(&json!({
                "op": "workspace_action",
                "action": "discard",
                "workspace": "thr_abc",
                "discardBind": "short"
            })),
            Err("invalid")
        );

        // 2. Scratch removal signed wire checks (expired, excessive TTL, busy, invalid op).
        let tmp = tempdir().unwrap();
        let bosun_home = tmp.path().join(".bosun");
        let thr = format!("thr_{}", "d".repeat(26));
        fs::create_dir_all(bosun_home.join("scratch").join(&thr)).unwrap();
        let now = 1_700_000_000_000i64;
        assert_eq!(
            handle_scratch_remove(
                &json!({ "op": "scratch_remove", "thread": thr, "expiresAt": now }),
                &bosun_home,
                now,
                |_| false
            ),
            Err("expired")
        );
        assert_eq!(
            handle_scratch_remove(
                &json!({
                    "op": "scratch_remove",
                    "thread": thr,
                    "expiresAt": now + MAX_SCRATCH_REMOVAL_TTL_MS + 1
                }),
                &bosun_home,
                now,
                |_| false
            ),
            Err("invalid")
        );
        assert_eq!(
            handle_scratch_remove(
                &json!({ "op": "scratch_remove", "thread": thr, "expiresAt": now + 60_000 }),
                &bosun_home,
                now,
                |_| true
            ),
            Err("busy")
        );
        let ok = handle_scratch_remove(
            &json!({ "op": "scratch_remove", "thread": thr, "expiresAt": now + 60_000 }),
            &bosun_home,
            now,
            |_| false,
        )
        .unwrap();
        assert_eq!(ok["outcome"], "accepted");
        assert_eq!(ok["thread"], thr);

        // 3. UTF-8 multi-byte boundary truncation in text preview stays UTF-8 (not binary).
        let mut big = "中".repeat(100); // 300 bytes
        big.push('!');
        let preview = decode_text_or_binary(big.as_bytes(), 10); // cuts mid 4th Chinese char
        match preview {
            FilePreview::Text { text, truncated } => {
                assert!(truncated);
                assert_eq!(text, "中中中");
            }
            FilePreview::Binary { .. } => panic!("truncated UTF-8 should not be classified binary"),
        }

        // 4. `fs.readBlob` returns base64url inline and rejects oversized inline blobs.
        let proj = fs::canonicalize(tmp.path()).unwrap().join("blobproj");
        fs::create_dir_all(&proj).unwrap();
        fs::write(proj.join("small.png"), [0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
            .unwrap();
        let blob_res = handle_file_op(&json!({ "op": "fs.readBlob", "path": "small.png" }), &proj)
            .unwrap();
        assert_eq!(blob_res["format"], "blob");
        assert_eq!(blob_res["bytes"], 8);
        assert_eq!(blob_res["truncated"], false);

        fs::write(proj.join("huge.bin"), vec![1u8; INLINE_TEXT_LIMIT + 1]).unwrap();
        assert_eq!(
            handle_file_op(&json!({ "op": "fs.readBlob", "path": "huge.bin" }), &proj),
            Err("too_large")
        );

        // 5. Image ref validation & range rejection.
        let machine = create_device(DeviceRole::Machine);
        let png = vec![0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00];
        let key = "12345678-1234-4234-8234-123456789abc";
        let ref_id = format!("ref_{key}");
        let img_rec = json!({
            "item": ref_id,
            "kind": "ref",
            "status": "completed",
            "ts": now,
            "data": {
                "machine": machine.device,
                "uri": format!("bosun://thread/{thr}/ref/{key}"),
                "type": "image",
                "mime": "image/png",
                "contentHash": b64u(&sha256_parts(&[&png])),
                "snapshot": b64u(&png),
            },
        });
        assert_eq!(
            handle_read_ref(
                &json!({ "op": "read_ref", "ref": ref_id, "range": [1, 1] }),
                &machine.device,
                |_| Some(StoredRefEntry {
                    thread: thr.clone(),
                    record: img_rec.clone(),
                    root: None,
                })
            ),
            Err("invalid_range")
        );
        let img_out = handle_read_ref(
            &json!({ "op": "read_ref", "ref": ref_id }),
            &machine.device,
            |_| {
                Some(StoredRefEntry {
                    thread: thr.clone(),
                    record: img_rec.clone(),
                    root: None,
                })
            },
        )
        .unwrap();
        assert_eq!(img_out["type"], "image");
        assert_eq!(img_out["mime"], "image/png");
        assert_eq!(img_out["base64url"], b64u(&png));

        // 6. Client isolation in `ProjectFolderBrowser`.
        let home = fs::canonicalize(tmp.path()).unwrap().join("home-iso");
        let state = home.join(".bosun");
        fs::create_dir_all(home.join("repo1")).unwrap();
        fs::create_dir_all(&state).unwrap();
        let reg = ProjectRegistry::load(&state);
        let browser = ProjectFolderBrowser::new();
        let exp = now_ms() + 30_000;
        let p = browser
            .list_folders(
                &json!({ "op": "project_folders", "expiresAt": exp }),
                &home,
                &state,
                &reg,
                Some("dev_client_a"),
            )
            .unwrap();
        assert_eq!(
            browser.list_folders(
                &json!({ "op": "project_folders", "folder": p.folder, "child": 0, "expiresAt": exp }),
                &home,
                &state,
                &reg,
                Some("dev_client_b"),
            ),
            Err("unknown_candidate")
        );
    }
}
