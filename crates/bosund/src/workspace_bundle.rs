//! Carries a thread's working directory to another machine as a Git bundle (protocol §5.11.1).
//!
//! [`snapshot`] records committed history, the index and uncommitted files without changing
//! anything in the source directory. [`restore`] treats the bundle as untrusted input and
//! rebuilds the directory at a new place, leaving uncommitted work uncommitted.
//!
//! Both functions block on Git and the file system. Call them from `spawn_blocking`.

use std::collections::{BTreeSet, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::files::denied_project_component;
use crate::service::uuid_v4;

/// The largest blob the relay accepts (protocol §3.5).
pub const MAX_BUNDLE_BYTES: u64 = 64 * 1_024 * 1_024;
/// Uncommitted content above this can't fit in a bundle in practice, so it isn't read at all.
const MAX_UNCOMMITTED_BYTES: u64 = 1_024 * 1_024 * 1_024;
/// Bounds what a small, highly compressed bundle can write to disk.
const MAX_TREE_BYTES: u64 = 10 * 1_024 * 1_024 * 1_024;
const MAX_SKIPPED: usize = 200;
const GIT_TIMEOUT: Duration = Duration::from_secs(120);
const SNAPSHOT_REF: &str = "refs/bosun/snapshot";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceKind {
    /// The top level of a Git checkout or worktree.
    Git,
    /// A directory without Git, such as a scratch directory.
    Directory,
}

/// Which commits the target machine can get without the bundle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KnownCommits {
    /// None. The bundle carries the whole history.
    None,
    /// Everything on the source's remote-tracking branches.
    RemoteTracking,
    /// Commits the target reported having. Ones the source doesn't know are ignored.
    Commits(Vec<String>),
}

/// Describes a bundle. It travels beside the bundle, inside encrypted messages only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceSnapshot {
    pub kind: WorkspaceKind,
    /// The checked-out commit. Absent for a directory and for a repository without commits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    /// Commits the target must already have before it can read the bundle.
    pub base: Vec<String>,
    /// The short name of the source's branch, or absent when HEAD is detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Commits up to `head` that no remote-tracking branch of the source contains.
    pub unpushed: u64,
    /// Whether anything other than committed history was carried.
    pub dirty: bool,
    /// The commit that holds the working files. Its last parent holds the index.
    pub snapshot: String,
    /// Credential files that were left behind, as paths inside the workspace.
    pub skipped: Vec<String>,
    /// Set when `skipped` was cut short.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub skipped_more: bool,
}

/// Where a snapshot is rebuilt.
#[derive(Debug, Clone, Copy)]
pub struct RestoreTarget<'a> {
    /// The new directory. It must not exist yet, and its parent must.
    pub dest: &'a Path,
    /// This machine's checkout of the same repository. The snapshot becomes one of its worktrees.
    /// Without it, `dest` becomes a repository of its own.
    pub repository: Option<&'a Path>,
    /// The new branch, such as `bosun/thr_…`. Not used for a plain directory.
    pub branch: &'a str,
}

type Reason = &'static str;

// ---------------------------------------------------------------------------
// Git runner
// ---------------------------------------------------------------------------

struct Git {
    dir: PathBuf,
    env: Vec<(&'static str, OsString)>,
    /// Kills Git when it writes a file larger than this.
    file_limit: Option<u64>,
}

struct GitOutput {
    ok: bool,
    code: Option<i32>,
    signal: Option<i32>,
    stdout: Vec<u8>,
    stderr: String,
}

/// A Git command that never prompts, runs no hook and starts no monitor or maintenance.
/// Inherited `GIT_` variables are dropped, because they can point Git at another repository. Ones
/// that name the user's configuration and certificates stay.
pub(crate) fn git_command(dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    for (key, _) in std::env::vars_os() {
        let name = key.as_bytes();
        if name.starts_with(b"GIT_")
            && !name.starts_with(b"GIT_SSL_")
            && !matches!(
                name,
                b"GIT_EXEC_PATH"
                    | b"GIT_CONFIG_GLOBAL"
                    | b"GIT_CONFIG_SYSTEM"
                    | b"GIT_CONFIG_NOSYSTEM"
            )
        {
            cmd.env_remove(key);
        }
    }
    cmd.arg("-C").arg(dir);
    for setting in [
        "core.hooksPath=/dev/null",
        "core.fsmonitor=false",
        "core.untrackedCache=false",
        "core.splitIndex=false",
        "gc.auto=0",
        "maintenance.auto=false",
        "submodule.recurse=false",
    ] {
        cmd.args(["-c", setting]);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("LC_ALL", "C")
        .process_group(0);
    cmd
}

impl Git {
    fn new(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
            env: Vec::new(),
            file_limit: None,
        }
    }

    fn env(mut self, key: &'static str, value: impl Into<OsString>) -> Self {
        self.env.push((key, value.into()));
        self
    }

    fn command(&self) -> Command {
        let mut cmd = git_command(&self.dir);
        cmd.envs(self.env.iter().map(|(k, v)| (*k, v)));
        if let Some(limit) = self.file_limit {
            // SAFETY: `setrlimit` is async-signal-safe and only reads the value on this stack.
            unsafe {
                cmd.pre_exec(move || {
                    let value = libc::rlimit {
                        rlim_cur: limit as libc::rlim_t,
                        rlim_max: limit as libc::rlim_t,
                    };
                    if libc::setrlimit(libc::RLIMIT_FSIZE, &value) == 0 {
                        Ok(())
                    } else {
                        Err(std::io::Error::last_os_error())
                    }
                });
            }
        }
        cmd
    }

    fn output(&self, args: &[&OsStr], input: Option<Vec<u8>>) -> Result<GitOutput, Reason> {
        let mut cmd = self.command();
        cmd.args(args).stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
        run(cmd, input, GIT_TIMEOUT)
    }

    /// Runs Git and returns its output, or `failure` when it exits with an error.
    fn read(
        &self,
        args: &[&str],
        input: Option<Vec<u8>>,
        failure: Reason,
    ) -> Result<Vec<u8>, Reason> {
        let args: Vec<&OsStr> = args.iter().map(OsStr::new).collect();
        let out = self.output(&args, input)?;
        if out.ok {
            Ok(out.stdout)
        } else {
            tracing::debug!(stderr = %out.stderr, "git failed while carrying a workspace");
            Err(failure)
        }
    }

    fn line(&self, args: &[&str], failure: Reason) -> Result<String, Reason> {
        let out = self.read(args, None, failure)?;
        Ok(String::from_utf8_lossy(&out)
            .trim_end_matches('\n')
            .to_owned())
    }

    /// The output of a query whose failure means "there is none".
    fn query(&self, args: &[&str]) -> Result<Option<String>, Reason> {
        let args: Vec<&OsStr> = args.iter().map(OsStr::new).collect();
        let out = self.output(&args, None)?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        Ok((out.ok && !text.is_empty()).then_some(text))
    }
}

/// Runs a command to its end, and kills it with everything it started after `timeout`.
fn run(mut cmd: Command, input: Option<Vec<u8>>, timeout: Duration) -> Result<GitOutput, Reason> {
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "unavailable")?;
    let stdin = child.stdin.take();
    let mut stdout = child.stdout.take().ok_or("unavailable")?;
    let mut stderr = child.stderr.take().ok_or("unavailable")?;
    std::thread::scope(|scope| {
        if let (Some(mut stdin), Some(input)) = (stdin, input) {
            scope.spawn(move || {
                let _ = stdin.write_all(&input);
            });
        }
        let out = scope.spawn(move || {
            let mut buf = Vec::new();
            let _ = stdout.read_to_end(&mut buf);
            buf
        });
        let err = scope.spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr.read_to_end(&mut buf);
            buf
        });
        let deadline = Instant::now() + timeout;
        let mut pause = Duration::from_millis(1);
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(pause);
                    pause = (pause * 2).min(Duration::from_millis(20));
                }
                _ => {
                    kill_group(&mut child);
                    break Err("timeout");
                }
            }
        };
        let stdout = out.join().unwrap_or_default();
        let stderr = String::from_utf8_lossy(&err.join().unwrap_or_default()).into_owned();
        status.map(|status| GitOutput {
            ok: status.success(),
            code: status.code(),
            signal: status.signal(),
            stdout,
            stderr,
        })
    })
}

fn kill_group(child: &mut std::process::Child) {
    if let Ok(pid) = i32::try_from(child.id()) {
        // SAFETY: the child leads its own process group and hasn't been reaped yet.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub(crate) const TEMP_PREFIX: &str = "bosun-bundle-";

/// A private directory that is removed again.
struct TempDir(PathBuf);

impl TempDir {
    /// Next to the bundle, whose owner also removes what a crash left there.
    fn beside(bundle: &Path) -> Result<Self, Reason> {
        let base = bundle.parent().and_then(|dir| fs::canonicalize(dir).ok()).ok_or("unavailable")?;
        let path = base.join(format!("{TEMP_PREFIX}{}", uuid_v4()));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .map_err(|_| "unavailable")?;
        Ok(Self(path))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A full commit ID in the form Git prints it.
fn is_commit_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

fn split_nul(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    bytes.split(|b| *b == 0).filter(|part| !part.is_empty())
}

fn join_nul<'a>(parts: impl IntoIterator<Item = &'a [u8]>) -> Vec<u8> {
    let mut out = Vec::new();
    for part in parts {
        out.extend_from_slice(part);
        out.push(0);
    }
    out
}

/// Whether a path names a credential file or lies in a directory named like one (protocol §5.6).
fn is_credential(path: &[u8]) -> bool {
    path.split(|b| *b == b'/')
        .any(|part| denied_project_component(&String::from_utf8_lossy(part)))
}

/// Accepts only paths that stay inside the workspace and outside Git's own directory.
fn is_safe_path(path: &[u8]) -> bool {
    path.len() <= 4_096
        && path.split(|b| *b == b'/').all(|part| {
            !matches!(part, b"" | b"." | b"..") && !part.contains(&0) && !is_git_directory(part)
        })
}

/// Whether some file system takes this name for `.git`. macOS ignores letter case and invisible
/// characters. The others are what Git refuses for Windows.
fn is_git_directory(name: &[u8]) -> bool {
    let name: String = String::from_utf8_lossy(name)
        .chars()
        .filter(|c| {
            !matches!(c, '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{206a}'..='\u{206f}' | '\u{feff}')
        })
        .collect::<String>()
        .to_ascii_lowercase();
    let name = name.split(':').next().unwrap_or_default();
    matches!(name.trim_end_matches(['.', ' ']), ".git" | "git~1")
}

fn as_path(bytes: &[u8]) -> &Path {
    Path::new(OsStr::from_bytes(bytes))
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

/// Packs the workspace at `root` into the new file `bundle`.
///
/// The source keeps its index, HEAD, refs, stash, files and object store exactly as they were.
/// Reasons: `not_a_repo`, `not_repo_root`, `submodules`, `git_lfs`, `git_filter`,
/// `git_operation`, `shallow_repository`, `too_large`, `not_readable`, `timeout`,
/// `unavailable`.
pub fn snapshot(
    root: &Path,
    kind: WorkspaceKind,
    known: &KnownCommits,
    bundle: &Path,
) -> Result<WorkspaceSnapshot, Reason> {
    let root = fs::canonicalize(root).map_err(|_| "not_readable")?;
    let temp = TempDir::beside(bundle)?;
    let store = temp.0.join("store.git");
    let index = temp.0.join("index");

    let format = match kind {
        WorkspaceKind::Git => {
            let git = Git::new(&root);
            let top = git.line(&["rev-parse", "--show-toplevel"], "not_a_repo")?;
            if fs::canonicalize(top).ok().as_deref() != Some(root.as_path()) {
                return Err("not_repo_root");
            }
            git.line(&["rev-parse", "--show-object-format"], "not_a_repo")?
        }
        WorkspaceKind::Directory => "sha1".to_owned(),
    };
    init_store(&temp.0, &store, &format)?;

    // New objects go to the private store, which reads the source's own objects through it.
    let mut git = Git::new(&root).env("GIT_INDEX_FILE", &index);
    let mut head = None;
    let mut branch = None;
    match kind {
        WorkspaceKind::Git => {
            let plain = Git::new(&root);
            let git_path = |name: &str| -> Result<PathBuf, Reason> {
                Ok(root.join(plain.line(&["rev-parse", "--git-path", name], "not_a_repo")?))
            };
            for state in [
                "MERGE_HEAD",
                "CHERRY_PICK_HEAD",
                "REVERT_HEAD",
                "BISECT_LOG",
                "rebase-merge",
                "rebase-apply",
            ] {
                if git_path(state)?.exists() {
                    return Err("git_operation");
                }
            }
            match copy_index(&git_path("index")?, &index) {
                Ok(()) => {}
                Err(err) if err.kind() == ErrorKind::NotFound => {}
                Err(_) => return Err("not_readable"),
            }
            let objects = git_path("objects")?;
            write_alternates(&store, &objects)?;
            if let Ok(shallow) = fs::read(git_path("shallow")?) {
                fs::write(store.join("shallow"), shallow).map_err(|_| "unavailable")?;
            }
            git = git
                .env("GIT_OBJECT_DIRECTORY", store.join("objects"))
                .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", objects);
            head = plain.query(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?;
            branch = plain.query(&["symbolic-ref", "--quiet", "--short", "HEAD"])?;
        }
        WorkspaceKind::Directory => {
            if fs::symlink_metadata(root.join(".git")).is_ok() {
                return Err("submodules");
            }
            git = git.env("GIT_DIR", &store).env("GIT_WORK_TREE", &root);
        }
    }

    let mut skipped = BTreeSet::new();
    check_supported(&git)?;
    show_hidden_changes(&git, &root)?;
    forget_staged_credentials(&git, head.as_deref())?;
    let index_tree = git.line(&["write-tree"], "git_operation")?;
    add_working_files(&git, &root, &mut skipped)?;
    list_ignored_credentials(&git, &mut skipped)?;
    let files_tree = git.line(&["write-tree"], "unavailable")?;

    let head_tree = match &head {
        Some(head) => Some(git.line(&["rev-parse", &format!("{head}^{{tree}}")], "unavailable")?),
        None => None,
    };
    let empty_tree = git.read(
        &["hash-object", "-t", "tree", "--stdin"],
        Some(Vec::new()),
        "unavailable",
    )?;
    let clean_tree =
        head_tree.unwrap_or_else(|| String::from_utf8_lossy(&empty_tree).trim().to_owned());
    let dirty = index_tree != clean_tree || files_tree != clean_tree;

    let index_commit = commit(&git, &index_tree, head.as_slice())?;
    let parents: Vec<String> = head.iter().cloned().chain([index_commit]).collect();
    let snapshot = commit(&git, &files_tree, &parents)?;

    let excluded = match (kind, known) {
        (WorkspaceKind::Directory, _) | (_, KnownCommits::None) => Vec::new(),
        (_, KnownCommits::RemoteTracking) => remote_tips(&root)?,
        (_, KnownCommits::Commits(list)) => existing_commits(&git, list)?,
    };
    let unpushed = match (&head, kind) {
        (Some(head), WorkspaceKind::Git) => count_missing(&git, head, &remote_tips(&root)?)?,
        _ => 0,
    };
    let base = write_bundle(&store, &snapshot, &excluded, bundle)?;

    let skipped_more = skipped.len() > MAX_SKIPPED;
    Ok(WorkspaceSnapshot {
        kind,
        head,
        base,
        branch,
        unpushed,
        dirty,
        snapshot,
        skipped: skipped.into_iter().take(MAX_SKIPPED).collect(),
        skipped_more,
    })
}

fn init_store(cwd: &Path, store: &Path, format: &str) -> Result<(), Reason> {
    let mut args = vec![
        OsStr::new("init"),
        OsStr::new("--quiet"),
        OsStr::new("--bare"),
        OsStr::new("--template="),
    ];
    if format != "sha1" {
        args.push(OsStr::new("--object-format=sha256"));
    }
    args.push(store.as_os_str());
    if Git::new(cwd).output(&args, None)?.ok {
        Ok(())
    } else {
        Err("unavailable")
    }
}

fn write_alternates(store: &Path, objects: &Path) -> Result<(), Reason> {
    let objects = fs::canonicalize(objects).map_err(|_| "not_readable")?;
    if objects.as_os_str().as_bytes().contains(&b'\n') {
        return Err("not_readable");
    }
    let info = store.join("objects/info");
    fs::create_dir_all(&info).map_err(|_| "unavailable")?;
    let mut line = objects.into_os_string().into_vec();
    line.push(b'\n');
    fs::write(info.join("alternates"), line).map_err(|_| "unavailable")
}

/// Refuses content that Git keeps outside the repository or changes through a program.
fn check_supported(git: &Git) -> Result<(), Reason> {
    let staged = git.read(&["ls-files", "-z", "--stage"], None, "not_readable")?;
    for entry in split_nul(&staged) {
        let (info, _) = split_once(entry, b'\t').ok_or("unavailable")?;
        if info.starts_with(b"160000 ") {
            return Err("submodules");
        }
        if !info.ends_with(b" 0") {
            return Err("git_operation");
        }
    }
    let files = git.read(
        &[
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ],
        None,
        "not_readable",
    )?;
    // Git lists another repository inside this one as a directory.
    if split_nul(&files).any(|path| path.ends_with(b"/")) {
        return Err("submodules");
    }
    if files.is_empty() {
        return Ok(());
    }
    let attributes = git.read(
        &[
            "check-attr",
            "-z",
            "--stdin",
            "filter",
            "working-tree-encoding",
        ],
        Some(files),
        "not_readable",
    )?;
    let fields: Vec<&[u8]> = attributes.split(|b| *b == 0).collect();
    for entry in fields.chunks_exact(3) {
        match entry[2] {
            b"unspecified" | b"unset" => {}
            b"lfs" => return Err("git_lfs"),
            _ => return Err("git_filter"),
        }
    }
    Ok(())
}

fn split_once(bytes: &[u8], at: u8) -> Option<(&[u8], &[u8])> {
    let i = bytes.iter().position(|b| *b == at)?;
    Some((&bytes[..i], &bytes[i + 1..]))
}

/// Git doesn't report edits of files marked assume-unchanged or skip-worktree. The private index
/// drops the marks. A skipped file that isn't on disk is left out by a sparse checkout, not deleted.
fn show_hidden_changes(git: &Git, root: &Path) -> Result<(), Reason> {
    let listed = git.read(&["ls-files", "-z", "-v"], None, "not_readable")?;
    let marked = |hidden: &dyn Fn(u8, &[u8]) -> bool| {
        join_nul(
            split_nul(&listed)
                .filter_map(|entry| Some((entry[0], entry.get(2..)?)))
                .filter(|(tag, path)| hidden(*tag, path))
                .map(|(_, path)| path),
        )
    };
    let unchanged = marked(&|tag, _| tag.is_ascii_lowercase());
    let skipped = marked(&|tag, path| {
        tag.eq_ignore_ascii_case(&b's')
            && fs::symlink_metadata(root.join(OsStr::from_bytes(path))).is_ok()
    });
    for (paths, option) in [(unchanged, "--no-assume-unchanged"), (skipped, "--no-skip-worktree")] {
        if !paths.is_empty() {
            git.read(&["update-index", option, "-z", "--stdin"], Some(paths), "not_readable")?;
        }
    }
    Ok(())
}

/// Puts staged credential files back to their committed version in the private index.
/// The working-file pass then finds them as changed and lists them.
fn forget_staged_credentials(git: &Git, head: Option<&str>) -> Result<(), Reason> {
    let mut reset = Vec::new();
    match head {
        Some(head) => {
            let diff = git.read(
                &[
                    "diff-index",
                    "--cached",
                    "--raw",
                    "-z",
                    "--no-renames",
                    "--no-abbrev",
                    head,
                ],
                None,
                "not_readable",
            )?;
            let fields: Vec<&[u8]> = split_nul(&diff).collect();
            for pair in fields.chunks_exact(2) {
                if !is_credential(pair[1]) {
                    continue;
                }
                // `:<old mode> <new mode> <old id> <new id> <status>`. An all-zero mode removes.
                let info: Vec<&[u8]> = pair[0].split(|b| *b == b' ').collect();
                let (Some(mode), Some(id)) = (info.first(), info.get(2)) else {
                    return Err("unavailable");
                };
                reset.extend_from_slice(&mode[1..]);
                reset.push(b' ');
                reset.extend_from_slice(id);
                reset.push(b'\t');
                reset.extend_from_slice(pair[1]);
                reset.push(0);
            }
        }
        None => {
            let staged = git.read(&["ls-files", "-z"], None, "not_readable")?;
            for path in split_nul(&staged).filter(|path| is_credential(path)) {
                reset.extend_from_slice(b"0 0000000000000000000000000000000000000000\t");
                reset.extend_from_slice(path);
                reset.push(0);
            }
        }
    }
    if !reset.is_empty() {
        git.read(
            &["update-index", "-z", "--index-info"],
            Some(reset),
            "unavailable",
        )?;
    }
    Ok(())
}

/// Records changed, new and deleted working files in the private index, except credentials.
fn add_working_files(git: &Git, root: &Path, skipped: &mut BTreeSet<String>) -> Result<(), Reason> {
    let listed = git.read(
        &[
            "ls-files",
            "-z",
            "--modified",
            "--deleted",
            "--others",
            "--exclude-standard",
        ],
        None,
        "not_readable",
    )?;
    let mut paths = BTreeSet::new();
    let mut bytes = 0u64;
    for path in split_nul(&listed) {
        if is_credential(path) {
            skipped.insert(String::from_utf8_lossy(path).into_owned());
        } else if paths.insert(path) {
            if let Ok(meta) = fs::symlink_metadata(root.join(as_path(path))) {
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    if bytes > MAX_UNCOMMITTED_BYTES {
        return Err("too_large");
    }
    if !paths.is_empty() {
        git.read(
            &[
                "update-index",
                "--add",
                "--remove",
                "--replace",
                "-z",
                "--stdin",
            ],
            Some(join_nul(paths)),
            "not_readable",
        )?;
    }
    Ok(())
}

/// Ignored files never travel. Credentials among them are named, because work often needs them.
/// Directories that are ignored as a whole, such as `node_modules`, aren't searched.
fn list_ignored_credentials(git: &Git, skipped: &mut BTreeSet<String>) -> Result<(), Reason> {
    let listed = git.read(
        &[
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
        ],
        None,
        "not_readable",
    )?;
    for path in split_nul(&listed) {
        let path = path.strip_suffix(b"/").unwrap_or(path);
        if is_credential(path) {
            skipped.insert(String::from_utf8_lossy(path).into_owned());
        }
    }
    Ok(())
}

/// Writes a commit with a fixed author, so nothing about the user is added.
fn commit(git: &Git, tree: &str, parents: &[String]) -> Result<String, Reason> {
    let mut body = format!("tree {tree}\n");
    for parent in parents {
        body.push_str(&format!("parent {parent}\n"));
    }
    body.push_str("author Bosun <bosun@localhost> 0 +0000\ncommitter Bosun <bosun@localhost> 0 +0000\n\nWorkspace snapshot\n");
    let id = git.read(
        &["hash-object", "-t", "commit", "-w", "--stdin"],
        Some(body.into_bytes()),
        "unavailable",
    )?;
    Ok(String::from_utf8_lossy(&id).trim().to_owned())
}

fn remote_tips(root: &Path) -> Result<Vec<String>, Reason> {
    let tips = Git::new(root).line(
        &[
            "for-each-ref",
            "--format=%(objecttype) %(objectname)",
            "refs/remotes",
        ],
        "unavailable",
    )?;
    let tips: BTreeSet<String> = tips
        .lines()
        .filter_map(|line| line.strip_prefix("commit "))
        .map(str::to_owned)
        .collect();
    Ok(tips.into_iter().collect())
}

fn existing_commits(git: &Git, list: &[String]) -> Result<Vec<String>, Reason> {
    let ids: Vec<&str> = list
        .iter()
        .map(String::as_str)
        .filter(|id| is_commit_id(id))
        .collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let out = git.read(
        &["cat-file", "--batch-check"],
        Some(ids.join("\n").into_bytes()),
        "unavailable",
    )?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split(' ');
            let id = fields.next()?;
            (fields.next() == Some("commit")).then(|| id.to_owned())
        })
        .collect())
}

fn revisions(tip: &str, excluded: &[String]) -> Vec<u8> {
    let mut input = format!("{tip}\n");
    for id in excluded {
        input.push_str(&format!("^{id}\n"));
    }
    input.into_bytes()
}

fn count_missing(git: &Git, tip: &str, excluded: &[String]) -> Result<u64, Reason> {
    let out = git.read(
        &["rev-list", "--count", "--stdin"],
        Some(revisions(tip, excluded)),
        "unavailable",
    )?;
    String::from_utf8_lossy(&out)
        .trim()
        .parse()
        .map_err(|_| "unavailable")
}

/// Writes the bundle and returns the commits it depends on.
fn write_bundle(
    store: &Path,
    tip: &str,
    excluded: &[String],
    bundle: &Path,
) -> Result<Vec<String>, Reason> {
    let git = Git::new(store).env("GIT_DIR", store);
    let listed = git.read(
        &["rev-list", "--boundary", "--stdin"],
        Some(revisions(tip, excluded)),
        "unavailable",
    )?;
    let mut base = Vec::new();
    let mut included = HashSet::new();
    let listed = String::from_utf8_lossy(&listed).into_owned();
    for line in listed.lines() {
        match line.strip_prefix('-') {
            Some(id) => base.push(id.to_owned()),
            None => {
                included.insert(line);
            }
        }
    }
    // A shallow clone doesn't have the parents of these commits, so nobody could rebuild them.
    if let Ok(shallow) = fs::read_to_string(store.join("shallow")) {
        if shallow.lines().any(|id| included.contains(id)) {
            return Err("shallow_repository");
        }
    }
    git.read(&["update-ref", SNAPSHOT_REF, tip], None, "unavailable")?;

    let partial = store.join("bundle");
    let writer = Git {
        file_limit: Some(MAX_BUNDLE_BYTES + 1),
        ..Git::new(store).env("GIT_DIR", store)
    };
    let mut input = format!("{SNAPSHOT_REF}\n");
    for id in excluded {
        input.push_str(&format!("^{id}\n"));
    }
    let out = writer.output(
        &[
            OsStr::new("-c"),
            OsStr::new("pack.threads=2"),
            OsStr::new("bundle"),
            OsStr::new("create"),
            OsStr::new("--quiet"),
            partial.as_os_str(),
            OsStr::new("--stdin"),
        ],
        Some(input.into_bytes()),
    )?;
    let size = fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
    if size > MAX_BUNDLE_BYTES
        || out.signal == Some(libc::SIGXFSZ)
        // Git reports the signal of its packing process as an exit code.
        || (!out.ok && out.stderr.contains(&format!("signal {}", libc::SIGXFSZ)))
        || (!out.ok && out.stderr.contains("File too large"))
    {
        return Err("too_large");
    }
    if !out.ok {
        tracing::debug!(stderr = %out.stderr, "git could not write a workspace bundle");
        return Err("unavailable");
    }
    let mut source = fs::File::open(&partial).map_err(|_| "unavailable")?;
    let mut target = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(bundle)
        .map_err(|_| "unavailable")?;
    std::io::copy(&mut source, &mut target).map_err(|_| "unavailable")?;
    Ok(base)
}

// ---------------------------------------------------------------------------
// Commits without working files, for the stages of a task
// ---------------------------------------------------------------------------

/// Merges two commits without touching a branch, an index or a file, and returns Git's exit code and output.
///
/// A merge driver is a command from the repository's configuration, which a subtask can write. Every driver fails here, so
/// that the files it would merge count as conflicts.
pub(crate) fn merge_tree(repository: &Path, tip: &str, head: &str, timeout: Duration) -> Result<(i32, Vec<u8>), Reason> {
    let git = Git::new(repository);
    let args = ["config", "--null", "--name-only", "--get-regexp", r"^merge\..*\.driver$"].map(OsStr::new);
    let drivers = git.output(&args, None)?;
    if !matches!(drivers.code, Some(0 | 1)) {
        return Err("unavailable");
    }
    let mut cmd = git.command();
    let mut count = 0;
    // A name may have a `=`, which `-c` would take for the end of the name.
    for key in split_nul(&drivers.stdout) {
        cmd.env(format!("GIT_CONFIG_KEY_{count}"), OsStr::from_bytes(key)).env(format!("GIT_CONFIG_VALUE_{count}"), "false");
        count += 1;
    }
    cmd.env("GIT_CONFIG_COUNT", count.to_string())
        .args(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", tip, head])
        .stdin(Stdio::null());
    let out = run(cmd, None, timeout)?;
    Ok((out.code.ok_or("unavailable")?, out.stdout))
}

/// Writes the history of `tip` into `bundle`, without what the `known` commits contain.
pub(crate) fn pack_commits(repository: &Path, tip: &str, known: &[String], bundle: &Path) -> Result<(), Reason> {
    let git = Git::new(repository);
    if existing_commits(&git, &[tip.to_owned()])?.is_empty() {
        return Err("missing_commits");
    }
    let temp = TempDir::beside(bundle)?;
    let store = temp.0.join("store.git");
    init_store(&temp.0, &store, &git.line(&["rev-parse", "--show-object-format"], "not_a_repo")?)?;
    let git_path = |name: &str| -> Result<PathBuf, Reason> {
        Ok(repository.join(git.line(&["rev-parse", "--git-path", name], "not_a_repo")?))
    };
    write_alternates(&store, &git_path("objects")?)?;
    if let Ok(shallow) = fs::read(git_path("shallow")?) {
        fs::write(store.join("shallow"), shallow).map_err(|_| "unavailable")?;
    }
    write_bundle(&store, tip, &existing_commits(&git, known)?, bundle).map(drop)
}

/// Takes the commits of a bundle into the repository and keeps them under `reference`. No branch and no file changes.
pub(crate) fn unpack_commits(repository: &Path, bundle: &Path, tip: &str, reference: &str) -> Result<(), Reason> {
    if !is_commit_id(tip) || !reference.starts_with("refs/bosun/") {
        return Err("invalid");
    }
    let git = Git::new(repository);
    let heads = git.output(&[OsStr::new("bundle"), OsStr::new("list-heads"), bundle.as_os_str()], None)?;
    if !heads.ok || heads.stdout != format!("{tip} {SNAPSHOT_REF}\n").as_bytes() {
        return Err("invalid");
    }
    let refspec = format!("+{SNAPSHOT_REF}:{reference}");
    let args = [
        OsStr::new("-c"), OsStr::new("fetch.fsckObjects=true"), OsStr::new("fetch"), OsStr::new("--quiet"),
        OsStr::new("--no-tags"), OsStr::new("--no-write-fetch-head"), OsStr::new("--no-recurse-submodules"),
        bundle.as_os_str(), OsStr::new(&refspec),
    ];
    let out = git.output(&args, None)?;
    if out.ok {
        Ok(())
    } else if out.stderr.contains("prerequisite") {
        Err("missing_commits")
    } else {
        tracing::debug!(stderr = %out.stderr, "refused the commits of another machine");
        Err("invalid")
    }
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

/// Rebuilds a snapshot in a new directory.
///
/// Git verifies every object ID in the bundle before anything is written. Files are written from
/// those objects directly, so no hook, filter or attribute of the repository takes effect.
/// On failure nothing is left behind.
///
/// Reasons: `invalid`, `exists` (the directory), `conflict` (the branch), `missing_commits`
/// (fetch the repository, then try again), `not_a_repo`, `submodules`, `too_large`, `timeout`,
/// `unavailable`.
pub fn restore(
    snapshot: &WorkspaceSnapshot,
    bundle: &Path,
    target: RestoreTarget<'_>,
) -> Result<(), Reason> {
    let width = snapshot.snapshot.len();
    if !snapshot
        .head
        .iter()
        .chain(&snapshot.base)
        .chain([&snapshot.snapshot])
        .all(|id| is_commit_id(id) && id.len() == width)
        || (snapshot.kind == WorkspaceKind::Directory
            && (snapshot.head.is_some() || !snapshot.base.is_empty()))
    {
        return Err("invalid");
    }
    match fs::metadata(bundle) {
        Ok(meta) if meta.len() > MAX_BUNDLE_BYTES => return Err("too_large"),
        Ok(meta) if meta.is_file() => {}
        _ => return Err("unavailable"),
    }
    let bundle = fs::canonicalize(bundle).map_err(|_| "unavailable")?;

    let temp = TempDir::beside(&bundle)?;
    let store = temp.0.join("store.git");
    init_store(&temp.0, &store, if width == 64 { "sha256" } else { "sha1" })?;
    if snapshot.kind == WorkspaceKind::Git {
        let valid = Git::new(&temp.0).query(&["check-ref-format", "--branch", target.branch])?;
        if valid.as_deref() != Some(target.branch) {
            return Err("invalid");
        }
    }
    let repository = match (snapshot.kind, target.repository) {
        (WorkspaceKind::Git, Some(path)) => {
            let git = Git::new(path);
            let objects = git.line(&["rev-parse", "--git-path", "objects"], "not_a_repo")?;
            write_alternates(&store, &path.join(objects))?;
            Some(git)
        }
        _ => None,
    };

    let quarantine = Git::new(&store).env("GIT_DIR", &store);
    receive(&quarantine, &bundle, snapshot)?;
    let index_commit = verify_shape(&quarantine, snapshot)?;
    let files = list_files(&quarantine, &snapshot.snapshot)?;

    let place = Place::claim(target.dest)?;
    if snapshot.kind == WorkspaceKind::Git {
        // A repository without commits has nothing a worktree could start from.
        match (&repository, &snapshot.head) {
            (Some(repository), Some(head)) => add_worktree(repository, &store, head, target)?,
            _ => new_repository(&store, snapshot, target)?,
        }
    }
    let result = write_files(&quarantine, target.dest, &files).and_then(|()| {
        if snapshot.kind == WorkspaceKind::Git {
            Git::new(target.dest).read(&["read-tree", &index_commit], None, "unavailable")?;
        }
        Ok(())
    });
    match (result, &repository, &snapshot.head) {
        (Ok(()), _, _) => {
            place.keep();
            Ok(())
        }
        (Err(reason), Some(repository), Some(_)) => {
            remove_worktree(repository, target);
            Err(reason)
        }
        (Err(reason), _, _) => Err(reason),
    }
}

/// Git looks again at files that changed in the same second as the index, which it only knows from
/// the time of the index file. Without that time, such a change would be missing from the snapshot.
fn copy_index(from: &Path, to: &Path) -> std::io::Result<()> {
    let changed = fs::metadata(from)?.modified()?;
    fs::copy(from, to)?;
    fs::OpenOptions::new().write(true).open(to)?.set_modified(changed)
}

/// Unpacks the bundle into the private store. Git computes every object ID from the content it
/// received, and checks that no object is missing.
fn receive(git: &Git, bundle: &Path, snapshot: &WorkspaceSnapshot) -> Result<(), Reason> {
    let heads = git.output(
        &[
            OsStr::new("bundle"),
            OsStr::new("list-heads"),
            bundle.as_os_str(),
        ],
        None,
    )?;
    let expected = format!("{} {SNAPSHOT_REF}\n", snapshot.snapshot);
    if !heads.ok || heads.stdout != expected.as_bytes() {
        return Err("invalid");
    }
    for id in &snapshot.base {
        if git
            .query(&[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{id}^{{commit}}"),
            ])?
            .is_none()
        {
            return Err("missing_commits");
        }
    }
    let refspec = format!("{SNAPSHOT_REF}:{SNAPSHOT_REF}");
    let mut args = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head"]
        .map(OsStr::new)
        .to_vec();
    args.push(bundle.as_os_str());
    args.push(OsStr::new(&refspec));
    let out = git.output(&args, None)?;
    if out.ok {
        Ok(())
    } else if out.stderr.contains("prerequisite") {
        Err("missing_commits")
    } else {
        tracing::debug!(stderr = %out.stderr, "refused a workspace bundle");
        Err("invalid")
    }
}

/// Checks that the snapshot commit relates to HEAD as described, and returns the index commit.
fn verify_shape(git: &Git, snapshot: &WorkspaceSnapshot) -> Result<String, Reason> {
    let parents = |id: &str| -> Result<Vec<String>, Reason> {
        let line = git.line(&["rev-list", "--parents", "--max-count=1", id], "invalid")?;
        Ok(line.split(' ').skip(1).map(str::to_owned).collect())
    };
    let mut own = parents(&snapshot.snapshot)?;
    let index = own.pop().ok_or("invalid")?;
    if own != snapshot.head.as_slice() || parents(&index)? != snapshot.head.as_slice() {
        return Err("invalid");
    }
    list_files(git, &index)?;
    Ok(index)
}

struct TreeFile {
    mode: u32,
    id: String,
    path: Vec<u8>,
}

fn list_files(git: &Git, commit: &str) -> Result<Vec<TreeFile>, Reason> {
    let listed = git.read(
        &["ls-tree", "-r", "-z", "-l", "--full-tree", commit],
        None,
        "invalid",
    )?;
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    let mut total = 0u64;
    for entry in split_nul(&listed) {
        let (info, path) = split_once(entry, b'\t').ok_or("invalid")?;
        let info = std::str::from_utf8(info).map_err(|_| "invalid")?;
        let mut fields = info.split_ascii_whitespace();
        let (Some(mode), Some(_), Some(id), Some(size)) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        else {
            return Err("invalid");
        };
        let mode = match mode {
            "100644" | "100664" => 0o100644,
            "100755" => 0o100755,
            "120000" => 0o120000,
            "160000" => return Err("submodules"),
            _ => return Err("invalid"),
        };
        if !is_safe_path(path) || !seen.insert(path) {
            return Err("invalid");
        }
        total = total.saturating_add(size.parse::<u64>().map_err(|_| "invalid")?);
        if total > MAX_TREE_BYTES {
            return Err("too_large");
        }
        files.push(TreeFile {
            mode,
            id: id.to_owned(),
            path: path.to_vec(),
        });
    }
    // Nothing may lie below a file or a link.
    if seen.iter().any(|path| {
        path.iter()
            .enumerate()
            .any(|(i, b)| *b == b'/' && seen.contains(&path[..i]))
    }) {
        return Err("invalid");
    }
    // Links come last, so no file can be written through one.
    files.sort_by_key(|file| file.mode == 0o120000);
    Ok(files)
}

/// A directory this restore created. It is removed again unless the restore succeeds.
struct Place<'a> {
    path: &'a Path,
    kept: std::cell::Cell<bool>,
}

impl<'a> Place<'a> {
    fn claim(path: &'a Path) -> Result<Self, Reason> {
        match fs::create_dir(path) {
            Ok(()) => Ok(Self {
                path,
                kept: std::cell::Cell::new(false),
            }),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => Err("exists"),
            Err(_) => Err("unavailable"),
        }
    }

    fn keep(&self) {
        self.kept.set(true);
    }
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        if !self.kept.get() {
            let _ = fs::remove_dir_all(self.path);
        }
    }
}

fn fetch_snapshot(git: &Git, store: &Path) -> Result<(), Reason> {
    let out = git.output(
        &[
            OsStr::new("fetch"),
            OsStr::new("--quiet"),
            OsStr::new("--no-tags"),
            OsStr::new("--no-write-fetch-head"),
            OsStr::new("--no-recurse-submodules"),
            store.as_os_str(),
            OsStr::new(SNAPSHOT_REF),
        ],
        None,
    )?;
    if out.ok {
        Ok(())
    } else {
        tracing::debug!(stderr = %out.stderr, "could not copy a workspace snapshot");
        Err("unavailable")
    }
}

fn add_worktree(
    repository: &Git,
    store: &Path,
    head: &str,
    target: RestoreTarget<'_>,
) -> Result<(), Reason> {
    let branch_ref = format!("refs/heads/{}", target.branch);
    if repository
        .query(&["rev-parse", "--verify", "--quiet", &branch_ref])?
        .is_some()
    {
        return Err("conflict");
    }
    fetch_snapshot(repository, store)?;
    let out = repository.output(
        &[
            OsStr::new("worktree"),
            OsStr::new("add"),
            OsStr::new("--quiet"),
            OsStr::new("--no-checkout"),
            OsStr::new("--no-track"),
            OsStr::new("-b"),
            OsStr::new(target.branch),
            target.dest.as_os_str(),
            OsStr::new(head),
        ],
        None,
    )?;
    if out.ok {
        Ok(())
    } else {
        tracing::debug!(stderr = %out.stderr, "could not add a worktree for a moved workspace");
        remove_worktree(repository, target);
        Err("unavailable")
    }
}

/// Undoes [`add_worktree`]. The branch didn't exist before it, so it holds nothing else.
fn remove_worktree(repository: &Git, target: RestoreTarget<'_>) {
    let _ = repository.output(
        &[
            OsStr::new("worktree"),
            OsStr::new("remove"),
            OsStr::new("--force"),
            target.dest.as_os_str(),
        ],
        None,
    );
    let _ = repository.read(
        &["branch", "--quiet", "-D", target.branch],
        None,
        "unavailable",
    );
}

fn new_repository(
    store: &Path,
    snapshot: &WorkspaceSnapshot,
    target: RestoreTarget<'_>,
) -> Result<(), Reason> {
    let git = Git::new(target.dest);
    let mut args = vec!["init", "--quiet", "--template="];
    if snapshot.snapshot.len() == 64 {
        args.push("--object-format=sha256");
    }
    git.read(&args, None, "unavailable")?;
    fetch_snapshot(&git, store)?;
    let branch = format!("refs/heads/{}", target.branch);
    git.read(&["symbolic-ref", "HEAD", &branch], None, "unavailable")?;
    if let Some(head) = &snapshot.head {
        git.read(&["update-ref", &branch, head], None, "unavailable")?;
    }
    Ok(())
}

/// Writes files exactly as stored, without the conversions a checkout would apply.
fn write_files(git: &Git, dest: &Path, files: &[TreeFile]) -> Result<(), Reason> {
    if files.is_empty() {
        return Ok(());
    }
    let mut child = git
        .command()
        .args(["cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "unavailable")?;
    let mut stdin = child.stdin.take().ok_or("unavailable")?;
    let mut stdout = BufReader::new(child.stdout.take().ok_or("unavailable")?);
    let result = std::thread::scope(|scope| {
        scope.spawn(move || {
            for file in files {
                if stdin
                    .write_all(format!("{}\n", file.id).as_bytes())
                    .is_err()
                {
                    break;
                }
            }
        });
        let result = files
            .iter()
            .try_for_each(|file| write_file(&mut stdout, dest, file));
        // Dropping the pipe ends Git, and with it the thread above.
        drop(stdout);
        result
    });
    if result.is_err() {
        kill_group(&mut child);
    } else {
        let _ = child.wait();
    }
    result.map_err(|err| {
        tracing::debug!(error = %err, "could not write a workspace file");
        "unavailable"
    })
}

fn write_file(source: &mut impl BufRead, dest: &Path, file: &TreeFile) -> std::io::Result<()> {
    let invalid = || std::io::Error::new(ErrorKind::InvalidData, "unexpected object");
    let mut header = String::new();
    source.read_line(&mut header)?;
    let mut fields = header.trim_end().split(' ');
    if fields.next() != Some(file.id.as_str()) || fields.next() != Some("blob") {
        return Err(invalid());
    }
    let size: u64 = fields
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(invalid)?;
    let path = dest.join(as_path(&file.path));
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    if file.mode == 0o120000 {
        if size > 4_096 {
            return Err(invalid());
        }
        let mut link = vec![0; size as usize];
        source.read_exact(&mut link)?;
        std::os::unix::fs::symlink(OsStr::from_bytes(&link), &path)?;
    } else {
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(if file.mode == 0o100755 { 0o777 } else { 0o666 })
            .open(&path)?;
        if std::io::copy(&mut source.take(size), &mut out)? != size {
            return Err(invalid());
        }
    }
    let mut end = [0];
    source.read_exact(&mut end)?;
    if end[0] == b'\n' {
        Ok(())
    } else {
        Err(invalid())
    }
}

#[cfg(test)]
#[path = "workspace_bundle_tests.rs"]
mod tests;
