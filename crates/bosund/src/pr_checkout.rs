//! Switches a thread's folder to a confirmed pull request (protocol §5.6.3, `apps/bosund/src/prs/checkout.ts`).
//! Nothing of the user is touched before every check passed, and a switch that a stop interrupted is only judged
//! afterwards, never repeated.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::future::Future;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use crate::crypto::DeviceRole;
use crate::engine::{EngineSession, EngineShared};
use crate::identity_ext::{is_thread_id, DeviceInfo};
use crate::prs::{ensure_allowed_keys, is_valid_sha, parse_pr_diff_target, GITHUB_HOST};
use crate::service::{create_private_dir, uuid_v4};
use crate::thread_move;
use crate::upgrade::DirectRouteTarget;

type Refusal = &'static str;

const TTL_MS: i64 = 90_000;
const REQUEST_LIMIT: Duration = Duration::from_secs(60);
const LOCAL_LIMIT: Duration = Duration::from_secs(8);
const FETCH_LIMIT: Duration = Duration::from_secs(20);
const STDOUT_BYTES: u64 = 64 * 1024;
const INDEX_BYTES: u64 = 64 * 1024 * 1024;
const STDERR_BYTES: u64 = 16 * 1024;
const PATH: &str = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin";
const FETCH_REF: &str = "refs/bosun/pr-checkout/head";
/// The details of an `unavailable` refusal.
const REFUSAL_DETAILS: [&str; 4] = ["partial_clone", "sparse_checkout", "git_filter", "unsupported_config"];
const QUERY: &str = "query=query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){nameWithOwner pullRequest(number:$number){number headRefOid}}}";
const GIT_ENV: [(&str, &str); 11] = [
    ("PATH", PATH),
    ("LC_ALL", "C"),
    ("GIT_CONFIG_NOSYSTEM", "1"),
    ("GIT_CONFIG_GLOBAL", "/dev/null"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_NO_REPLACE_OBJECTS", "1"),
    ("GIT_NO_LAZY_FETCH", "1"),
    ("GIT_ALLOW_PROTOCOL", ""),
    ("GIT_PROTOCOL_FROM_USER", "0"),
    ("GIT_ATTR_NOSYSTEM", "1"),
];
const GIT_OPTIONS: [&str; 12] = [
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
    "core.untrackedCache=false",
    "core.ignoreStat=false",
    "core.trustctime=true",
    "core.checkStat=default",
    "core.logAllRefUpdates=true",
    "submodule.recurse=false",
    "core.protectHFS=true",
    "core.protectNTFS=true",
    "http.followRedirects=false",
    "credential.helper=",
];
const GIT_OPERATIONS: [&str; 11] = [
    "index.lock", "HEAD.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-apply",
    "rebase-merge", "sequencer", "BISECT_START", "BISECT_LOG",
];

#[derive(Clone)]
struct GitHub {
    gh: PathBuf,
    url: String,
    protocol: &'static str,
}

/// The folders that a checkout is changing. No turn starts there and no worktree goes meanwhile.
pub(crate) struct Checkouts {
    locked: Mutex<HashMap<PathBuf, Folder>>,
    github: Mutex<GitHub>,
}

struct Folder {
    project: String,
    /// How the threads name the folder.
    named: PathBuf,
}

impl Default for Checkouts {
    fn default() -> Self {
        let gh = std::env::var_os("BOSUN_GH_EXECUTABLE").filter(|gh| !gh.is_empty()).unwrap_or_else(|| "gh".into());
        let github = GitHub { gh: gh.into(), url: format!("https://{GITHUB_HOST}/"), protocol: "https" };
        Self { locked: Mutex::default(), github: Mutex::new(github) }
    }
}

impl Checkouts {
    pub(crate) fn holds(&self, folder: &Path) -> bool {
        self.locked.lock().unwrap().iter().any(|(root, held)| root == folder || held.named == folder)
    }

    pub(crate) fn uses(&self, project: &str) -> bool {
        self.locked.lock().unwrap().values().any(|held| held.project == project)
    }
}

struct Request {
    thread: String,
    repo: String,
    number: u64,
    sha: String,
    expires_at: i64,
}

impl Request {
    fn parse(body: &Value) -> Result<Self, Refusal> {
        let fields = body.as_object().ok_or("invalid")?;
        ensure_allowed_keys(
            fields,
            &["op", "ckpt", "thread", "repo", "number", "expectedHeadSha", "origin", "expiresAt", "refusalDetails"],
        )?;
        let (repo, number, sha) = parse_pr_diff_target(body)?;
        let thread = body["thread"].as_str().filter(|id| is_thread_id(id)).ok_or("invalid")?.to_owned();
        let expires_at = body["expiresAt"].as_i64().filter(|at| (0..1 << 53).contains(at)).ok_or("invalid")?;
        if body["origin"] != "user" || body.get("refusalDetails").is_some_and(|details| *details != true) {
            return Err("invalid");
        }
        Ok(Self { thread, repo, number, sha, expires_at })
    }

    /// One branch per thread, pull request and head, so that no branch of the user is ever moved.
    fn branch(&self) -> String {
        format!("bosun/pr-checkout/{}/{}/{}", self.thread, self.number, self.sha)
    }

    fn applied(&self) -> Value {
        json!({ "repo": self.repo, "number": self.number, "headSha": self.sha })
    }
}

/// The folder and its repository, as they were verified.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Binding {
    project: String,
    named: PathBuf,
    root: PathBuf,
    git_dir: PathBuf,
    common: PathBuf,
    root_pin: String,
    pins: Vec<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Head {
    sha: String,
    branch: Option<String>,
}

/// What a restarted daemon needs to judge the command.
#[derive(Clone, Serialize, Deserialize)]
struct Progress {
    binding: Binding,
    scratch: String,
    phase: Phase,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Acquiring,
    Switching(Head),
    Applied,
}

struct Budget {
    started: Instant,
    expires_at: i64,
}

impl Budget {
    fn until(expires_at: i64) -> Self {
        Self { started: Instant::now(), expires_at }
    }

    fn remaining(&self, limit: Duration) -> Result<Duration, Refusal> {
        let left = self.expires_at.saturating_sub(Utc::now().timestamp_millis());
        if left <= 0 {
            return Err("expired");
        }
        let limit = limit.min(Duration::from_millis(left as u64)).min(REQUEST_LIMIT.saturating_sub(self.started.elapsed()));
        if limit.is_zero() { Err("unavailable") } else { Ok(limit) }
    }
}

struct Output {
    code: Option<i32>,
    stdout: String,
    stderr: String,
}

async fn read_all(from: impl AsyncRead + Unpin, limit: u64) -> Result<Vec<u8>, Refusal> {
    let mut bytes = Vec::new();
    from.take(limit + 1).read_to_end(&mut bytes).await.map_err(|_| "unavailable")?;
    if bytes.len() as u64 > limit { Err("unavailable") } else { Ok(bytes) }
}

fn exists(path: &Path) -> bool {
    // An entry that cannot be read is not absent.
    !fs::symlink_metadata(path).is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound)
}

/// Whether the path names a directory itself, without a link on the way.
fn is_plain_directory(path: &Path) -> bool {
    path.is_dir() && fs::canonicalize(path).is_ok_and(|real| real == path)
}

fn pin_of(info: &fs::Metadata) -> String {
    let born = info.created().ok().and_then(|at| at.duration_since(UNIX_EPOCH).ok()).unwrap_or_default();
    format!("{}:{}:{}", info.dev(), info.ino(), born.as_nanos())
}

fn pin(path: &Path) -> Option<String> {
    is_plain_directory(path).then(|| fs::symlink_metadata(path).ok()).flatten().map(|info| pin_of(&info))
}

/// The repository that a linked worktree's `.git` file names.
fn linked_git_dir(root: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(root.join(".git")).ok()?;
    fs::canonicalize(root.join(text.strip_prefix("gitdir: ")?.trim_end())).ok()
}

/// The commands of one checkout, within its time.
struct Tools {
    github: GitHub,
    budget: Budget,
}

impl Tools {
    async fn run(&self, mut command: Command, limit: Duration, stdout_bytes: u64) -> Result<Output, Refusal> {
        let limit = self.budget.remaining(limit)?;
        command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0).kill_on_drop(true);
        let mut child = command.spawn().map_err(|err| {
            let missing = err.kind() == std::io::ErrorKind::NotFound && command.as_std().get_program() == self.github.gh;
            if missing { "gh_missing" } else { "unavailable" }
        })?;
        let (group, stdout, stderr) = (child.id(), child.stdout.take(), child.stderr.take());
        let (stdout, stderr) = (stdout.ok_or("unavailable")?, stderr.ok_or("unavailable")?);
        let work = async {
            let (stdout, stderr) = tokio::try_join!(read_all(stdout, stdout_bytes), read_all(stderr, STDERR_BYTES))?;
            let code = child.wait().await.map_err(|_| "unavailable")?.code();
            let stdout = String::from_utf8(stdout).map_err(|_| "unavailable")?;
            Ok(Output { code, stdout, stderr: String::from_utf8_lossy(&stderr).into_owned() })
        };
        let result = tokio::time::timeout(limit, work).await.unwrap_or(Err("unavailable"));
        if result.is_err() {
            if let Some(group) = group {
                // Git may be waiting for a helper of its own.
                // SAFETY: the child leads this process group and is not reaped yet, or the group is gone.
                unsafe { libc::kill(-(group as i32), libc::SIGKILL) };
            }
            let _ = child.wait().await;
        }
        self.budget.remaining(LOCAL_LIMIT)?;
        result
    }

    fn git_command(&self) -> Command {
        let mut command = Command::new("git");
        command.env_clear().envs(GIT_ENV);
        command.args(GIT_OPTIONS.iter().flat_map(|option| ["-c", option]));
        command
    }

    async fn git<S: AsRef<OsStr>>(&self, dir: &Path, args: &[S]) -> Result<Output, Refusal> {
        let index = args.first().is_some_and(|command| command.as_ref() == "ls-files");
        let mut command = self.git_command();
        command.arg("-C").arg(dir).args(args);
        self.run(command, LOCAL_LIMIT, if index { INDEX_BYTES } else { STDOUT_BYTES }).await
    }

    async fn text<S: AsRef<OsStr>>(&self, dir: &Path, args: &[S]) -> Result<String, Refusal> {
        let out = self.git(dir, args).await?;
        if out.code == Some(0) { Ok(out.stdout) } else { Err("unavailable") }
    }

    async fn gh(&self, args: &[&str]) -> Result<Output, Refusal> {
        let mut command = Command::new(&self.github.gh);
        command.env_clear().env("PATH", PATH).args(args);
        for name in ["HOME", "XDG_CONFIG_HOME"] {
            command.envs(std::env::var_os(name).map(|value| (name, value)));
        }
        command.envs(["GH_PROMPT_DISABLED", "GH_NO_UPDATE_NOTIFIER", "GH_NO_EXTENSION_UPDATE_NOTIFIER"].map(|name| (name, "1")));
        self.run(command, LOCAL_LIMIT, STDOUT_BYTES).await
    }

    async fn credential(&self) -> Result<String, Refusal> {
        let out = self.gh(&["auth", "token", "--hostname", GITHUB_HOST]).await?;
        let token = out.stdout.trim();
        if out.code != Some(0) || !(1..=4096).contains(&token.len()) || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("gh_not_logged_in");
        }
        let login = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
        Ok(format!("Authorization: Basic {login}"))
    }

    /// Whether GitHub still shows the head that the user confirmed.
    async fn verify_head(&self, request: &Request) -> Result<(), Refusal> {
        let (owner, repo) = request.repo.split_once('/').ok_or("invalid")?;
        let (owner, repo) = (format!("owner={owner}"), format!("repo={repo}"));
        let number = format!("number={}", request.number);
        let out = self
            .gh(&[
                "api", "--hostname", GITHUB_HOST, "--include", "--method", "POST", "-f", QUERY, "-f", &owner, "-f", &repo,
                "-F", &number, "--", "graphql",
            ])
            .await?;
        let (head, body) = out.stdout.split_once("\r\n\r\n").or_else(|| out.stdout.split_once("\n\n")).unwrap_or_default();
        let status = head.split_whitespace().nth(1).and_then(|code| code.parse::<u16>().ok());
        let mut headers = head.lines().skip(1).filter_map(|line| line.split_once(':'));
        let limited = headers.any(|(name, value)| {
            name.eq_ignore_ascii_case("retry-after")
                || name.eq_ignore_ascii_case("x-ratelimit-remaining") && value.trim() == "0"
        });
        match status {
            _ if limited => return Err("unavailable"),
            Some(429) => return Err("unavailable"),
            Some(401) => return Err("gh_not_logged_in"),
            _ if out.code == Some(4) => return Err("gh_not_logged_in"),
            Some(403 | 404) => return Err("github_no_access"),
            Some(200) if out.code == Some(0) => {}
            _ => return Err("unavailable"),
        }
        let body: Value = serde_json::from_str(body).map_err(|_| "unavailable")?;
        let repository = &body["data"]["repository"];
        if body["errors"].as_array().is_some_and(|errors| !errors.is_empty()) || body["data"].is_object() && repository.is_null() {
            return Err("github_no_access");
        }
        if !repository.is_object() {
            return Err("unavailable");
        }
        let named = repository["nameWithOwner"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(&request.repo));
        let pr = &repository["pullRequest"];
        if !named || pr.is_null() || pr["number"] != request.number {
            return Err("not_found");
        }
        let sha = pr["headRefOid"].as_str().filter(|sha| is_valid_sha(sha)).ok_or("unavailable")?;
        if sha == request.sha { Ok(()) } else { Err("stale") }
    }

    /// Refuses repositories whose own configuration would run programs, fetch missing objects or hide files.
    /// It reads only the file, before any Git command that looks at the working tree.
    async fn safe_config(&self, dir: &Path, git_dir: &Path, common: &Path, submodule: bool) -> Result<(), Refusal> {
        let refuse = |detail: Refusal| Err(if submodule { "unavailable" } else { detail });
        if exists(&git_dir.join("config.worktree"))
            || exists(&common.join("objects/info/alternates"))
            || exists(&common.join("info/grafts"))
        {
            return refuse("unsupported_config");
        }
        let config = common.join("config");
        if !fs::symlink_metadata(&config).is_ok_and(|info| info.is_file()) {
            return Err("unavailable");
        }
        let args = ["config", "--file", config.to_str().ok_or("unavailable")?, "--no-includes", "--null", "--name-only", "--list"];
        let keys = self.text(dir, &args).await?.to_lowercase();
        let any = |matches: &dyn Fn(&str) -> bool| keys.split_terminator('\0').any(matches);
        if any(&|key| key == "extensions.partialclone" || key.starts_with("remote.") && key.ends_with(".promisor")) {
            return refuse("partial_clone");
        }
        if any(&|key| matches!(key, "core.sparsecheckout" | "core.sparsecheckoutcone")) {
            return refuse("sparse_checkout");
        }
        if any(&|key| key.starts_with("filter.")) {
            return refuse("git_filter");
        }
        let runs = |key: &str| {
            key == "diff.external"
                || key == "core.worktree" && !submodule
                || ["include.", "includeif.", "extensions."].iter().any(|prefix| key.starts_with(prefix))
                || key.starts_with("diff.") && (key.ends_with(".command") || key.ends_with(".textconv"))
                || key.starts_with("merge.") && key.ends_with(".driver")
                || key.starts_with("submodule.") && key.ends_with(".update")
        };
        if any(&runs) { refuse("unsupported_config") } else { Ok(()) }
    }

    async fn head(&self, dir: &Path) -> Result<Head, Refusal> {
        let sha = self.text(dir, &["rev-parse", "--verify", "HEAD^{commit}"]).await?.trim().to_owned();
        if !is_valid_sha(&sha) {
            return Err("unavailable");
        }
        let symbolic = self.git(dir, &["symbolic-ref", "--quiet", "HEAD"]).await?;
        let branch = symbolic.stdout.trim();
        match symbolic.code {
            Some(1) => Ok(Head { sha, branch: None }),
            Some(0) if branch.starts_with("refs/heads/") => Ok(Head { sha, branch: Some(branch.to_owned()) }),
            _ => Err("unavailable"),
        }
    }

    /// Reads the worktree without writing it. `previous` is the commit that the submodules may still fit.
    async fn inspect(&self, binding: &Binding, previous: Option<&str>) -> Result<Head, Refusal> {
        let Binding { root, git_dir, common, .. } = binding;
        self.safe_config(root, git_dir, common, false).await?;
        let args = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"];
        let paths = [root, git_dir, common].map(|path| path.to_string_lossy());
        if self.text(root, &args).await? != format!("{}\n{}\n{}\n", paths[0], paths[1], paths[2]) {
            return Err("not_found");
        }
        let trees = self.text(root, &["worktree", "list", "--porcelain", "-z"]).await?;
        let own = format!("worktree {}", paths[0]);
        let tree: Vec<&str> = trees
            .split("\0\0")
            .map(|tree| tree.split('\0').collect::<Vec<_>>())
            .find(|tree| tree[0] == own)
            .ok_or("not_found")?;
        if tree.iter().any(|field| matches!(field.split(' ').next(), Some("locked" | "prunable"))) {
            return Err("conflict");
        }
        let head = self.head(root).await?;
        let branch = tree.iter().find_map(|field| field.strip_prefix("branch "));
        if !tree.contains(&format!("HEAD {}", head.sha).as_str()) || branch != head.branch.as_deref() {
            return Err("stale");
        }
        self.clean(root, git_dir, common, previous).await?;
        Ok(head)
    }

    fn clean<'a>(
        &'a self, root: &'a Path, git_dir: &'a Path, common: &'a Path, previous: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = Result<(), Refusal>> + Send + 'a>> {
        Box::pin(async move {
            if GIT_OPERATIONS.iter().any(|entry| exists(&git_dir.join(entry))) {
                return Err("conflict");
            }
            let args = ["diff-index", "--cached", "--quiet", "--no-ext-diff", "--ignore-submodules=none", "HEAD", "--"];
            match self.git(root, &args).await?.code {
                Some(0) => {}
                Some(1) => return Err("conflict"),
                _ => return Err("unavailable"),
            }
            let index = self.text(root, &["ls-files", "--stage", "-v", "-z"]).await?;
            // Git's status omits changes that an assume-unchanged or skip-worktree flag masks.
            let hidden = |entry: &str| entry.starts_with(|tag: char| tag == 'S' || tag.is_ascii_lowercase());
            let links = || index.split_terminator('\0').filter(|entry| entry.get(1..9) == Some(" 160000 "));
            let conflicted = links().any(|entry| !entry.split('\t').next().unwrap_or_default().ends_with(" 0"));
            if index.split_terminator('\0').any(hidden) || conflicted {
                return Err("conflict");
            }
            let args = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"];
            if !self.text(root, &args).await?.is_empty() {
                return Err("conflict");
            }
            for link in links() {
                let (commit, path) = link.split_once('\t').ok_or("unavailable")?;
                let commit = commit.split(' ').nth(2).ok_or("unavailable")?;
                self.clean_submodule(root, common, path, commit, previous).await?;
            }
            Ok(())
        })
    }

    /// The status of the parent leaves out what is inside a submodule.
    async fn clean_submodule(
        &self, root: &Path, common: &Path, path: &str, commit: &str, previous: Option<&str>,
    ) -> Result<(), Refusal> {
        if !Path::new(path).components().all(|part| matches!(part, Component::Normal(_))) {
            return Err("unavailable");
        }
        let dir = root.join(path);
        if !exists(&dir) {
            return Ok(());
        }
        if !is_plain_directory(&dir) {
            return Err("conflict");
        }
        if !exists(&dir.join(".git")) {
            // Without a repository it must be an empty folder.
            let empty = tokio::task::spawn_blocking(move || Some(fs::read_dir(dir).ok()?.next().is_none()));
            let empty = tokio::time::timeout(self.budget.remaining(LOCAL_LIMIT)?, empty).await;
            return match empty {
                Ok(Ok(Some(true))) => Ok(()),
                Ok(Ok(Some(false))) => Err("conflict"),
                _ => Err("unavailable"),
            };
        }
        let git_dir = PathBuf::from(self.text(&dir, &["rev-parse", "--absolute-git-dir"]).await?.trim_end());
        let own = git_dir == dir.join(".git") || git_dir != common.join("modules") && git_dir.starts_with(common.join("modules"));
        if !own || !is_plain_directory(&git_dir) {
            return Err("unavailable");
        }
        self.safe_config(&dir, &git_dir, &git_dir, true).await?;
        let paths = self.text(&dir, &["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]).await?;
        if paths != format!("{}\n{}\n", dir.display(), git_dir.display()) {
            return Err("unavailable");
        }
        let head = self.head(&dir).await?.sha;
        if head != commit {
            // The switch leaves submodules alone, so one may stay where the previous commit had it.
            let previous = previous.ok_or("conflict")?;
            let before = self.text(root, &["--literal-pathspecs", "ls-tree", "-z", previous, "--", path]).await?;
            if before != format!("160000 commit {head}\t{path}\0") {
                return Err("conflict");
            }
        }
        self.clean(&dir, &git_dir, &git_dir, None).await
    }

    /// Whether the branch is already checked out here. Any other use of its name is a conflict.
    async fn is_there(&self, root: &Path, request: &Request, head: &Head) -> Result<bool, Refusal> {
        let branch = format!("refs/heads/{}", request.branch());
        match self.git(root, &["show-ref", "--verify", "--quiet", "--", &branch]).await?.code {
            Some(0) if head.branch.as_ref() == Some(&branch) && head.sha == request.sha => Ok(true),
            Some(0) => Err("conflict"),
            Some(1) if self.keeps(root, head).await? => Ok(false),
            Some(1) => Err("conflict"),
            _ => Err("unavailable"),
        }
    }

    /// Leaving a detached commit that no branch holds would lose it.
    async fn keeps(&self, root: &Path, head: &Head) -> Result<bool, Refusal> {
        let contains = format!("--contains={}", head.sha);
        Ok(head.branch.is_some()
            || !self.text(root, &["for-each-ref", "--count=1", "--format=%(refname)", &contains, "refs/heads/"]).await?.is_empty())
    }

    /// Fetches the head into a repository of its own that shares only the objects, so that no remote, address
    /// rewrite or credential helper of the user's repository takes part.
    async fn fetch(&self, scratch: &Path, binding: &Binding, request: &Request, header: &str) -> Result<(), Refusal> {
        create_private_dir(scratch).map_err(|_| "unavailable")?;
        self.text(scratch, &["init", "--bare", "--template=", "--quiet"]).await?;
        let mut command = self.git_command();
        command
            .env("GIT_ALLOW_PROTOCOL", self.github.protocol)
            .env("GIT_OBJECT_DIRECTORY", binding.common.join("objects"))
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", format!("http.https://{GITHUB_HOST}/.extraHeader"))
            .env("GIT_CONFIG_VALUE_0", header)
            .arg("-C")
            .arg(scratch)
            .args(["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance", "--"])
            .arg(format!("{}{}.git", self.github.url, request.repo))
            .arg(format!("refs/pull/{}/head:{FETCH_REF}", request.number));
        let fetched = self.run(command, FETCH_LIMIT, STDOUT_BYTES).await?;
        if fetched.code != Some(0) {
            let refused = ["401", "403", "404"]
                .iter()
                .any(|code| ["returned error: ", "HTTP "].iter().any(|start| fetched.stderr.contains(&format!("{start}{code}"))));
            return Err(if refused { "github_no_access" } else { "unavailable" });
        }
        let sha = self.text(scratch, &["rev-parse", "--verify", "--end-of-options", FETCH_REF]).await?;
        if sha.trim() != request.sha {
            return Err("stale");
        }
        let kind = self.text(&binding.root, &["cat-file", "-t", &request.sha]).await?;
        if kind.trim() == "commit" { Ok(()) } else { Err("unavailable") }
    }

    /// Git starts in the folder that was verified, also when another one has its name by then.
    fn switch_command(&self, binding: &Binding, request: &Request, scratch: &str) -> Result<Command, Refusal> {
        let flags = libc::O_DIRECTORY | libc::O_NOFOLLOW;
        let folder = fs::OpenOptions::new().read(true).custom_flags(flags).open(&binding.root).map_err(|_| "stale")?;
        if !folder.metadata().is_ok_and(|info| pin_of(&info) == binding.root_pin) {
            return Err("stale");
        }
        let mut command = self.git_command();
        command
            .env("GIT_REFLOG_ACTION", format!("bosun checkout {scratch}"))
            .args(["checkout", "--no-overwrite-ignore", "--no-guess", "--no-track", "--no-recurse-submodules", "-b"])
            .args([&request.branch(), &request.sha, "--"]);
        let enter = move || {
            // SAFETY: the closure owns the descriptor, and fchdir may be called between fork and exec.
            if unsafe { libc::fchdir(folder.as_raw_fd()) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
        };
        // SAFETY: as above, it neither allocates nor locks.
        unsafe { command.pre_exec(enter) };
        Ok(command)
    }

    /// Whether exactly this switch happened.
    async fn completed(&self, progress: &Progress, original: &Head, request: &Request) -> Result<bool, Refusal> {
        let root = &progress.binding.root;
        let head = self.inspect(&progress.binding, Some(&original.sha)).await?;
        let arrived = head.sha == request.sha && head.branch == Some(format!("refs/heads/{}", request.branch()));
        let reflog = self.text(root, &["reflog", "-1", "--format=%H%x00%gs", "HEAD", "--"]).await?;
        Ok(arrived
            && self.keeps(root, original).await?
            && reflog == format!("{}\0bosun checkout {}\n", head.sha, progress.scratch))
    }
}

/// Lets the threads of the folder go on.
struct Locked<'a>(&'a EngineShared, &'a Binding);

impl Drop for Locked<'_> {
    fn drop(&mut self) {
        let Self(shared, binding) = self;
        shared.worktrees.checkouts.locked.lock().unwrap().remove(&binding.root);
        if let Some(queue) = shared.current_queue_engine() {
            shared.threads_in(binding).iter().for_each(|(thread, _)| queue.wake_pump(thread));
        }
    }
}

/// The command, and who sent it over which relay.
struct Caller<'a> {
    route: DirectRouteTarget,
    sender: &'a str,
    id: &'a str,
}

impl EngineShared {
    /// The threads that work in the folder, and whether a turn runs in them.
    fn threads_in(&self, binding: &Binding) -> Vec<(String, bool)> {
        let threads = self.threads.lock().unwrap();
        threads
            .iter()
            .filter(|(_, st)| {
                let folder = st.workspace_root.as_ref().unwrap_or(&st.cwd);
                *folder == binding.named || *folder == binding.root
            })
            .map(|(id, st)| (id.clone(), st.active_run.is_some()))
            .collect()
    }

    /// Whether a checkout is changing the thread's folder, so that no turn may start in it.
    pub(crate) fn is_checking_out(&self, thread: &str) -> bool {
        let folder = {
            let threads = self.threads.lock().unwrap();
            threads.get(thread).map(|st| st.workspace_root.as_ref().unwrap_or(&st.cwd).clone())
        };
        folder.is_some_and(|folder| self.worktrees.checkouts.holds(&folder))
    }

    /// The folder of the thread, when it is a checkout of the repository that Bosun may switch.
    fn checkout_binding(&self, thread: &str, repo: &str) -> Result<Binding, Refusal> {
        if !self.allows_thread_commands(thread) || thread_move::is_blocked(self, thread) {
            return Err("not_found");
        }
        let (project, named, worktree) = {
            let threads = self.threads.lock().unwrap();
            let st = threads.get(thread).ok_or("not_found")?;
            if st.last_header.as_ref().is_some_and(|header| header.data.get("importedFrom").is_some()) {
                return Err("read_only_thread");
            }
            let project = st.project_id.clone().ok_or("unknown_project")?;
            (project, st.workspace_root.as_ref().unwrap_or(&st.cwd).clone(), st.worktree_id.clone())
        };
        let entry = self.projects.resolve(&project).ok_or("not_found")?;
        let linked = entry.remote.is_some_and(|remote| remote.eq_ignore_ascii_case(&format!("{GITHUB_HOST}/{repo}")));
        if !linked {
            return Err("not_found");
        }
        // The branch of a worktree is not switched from a thread that does not own it.
        if worktree.as_ref().is_some_and(|owner| owner != thread) {
            return Err("conflict");
        }
        let registered = PathBuf::from(entry.path);
        let bind = || {
            let dot_git = registered.join(".git");
            let (root, git_dir, common) = if worktree.is_some() {
                let common = if dot_git.is_dir() {
                    dot_git
                } else {
                    linked_git_dir(&registered)?.parent()?.parent()?.to_owned()
                };
                let root = fs::canonicalize(self.paths.home.join("worktrees")).ok()?.join(thread);
                let git_dir = linked_git_dir(&root).filter(|dir| dir.parent() == Some(&common.join("worktrees")))?;
                (root, git_dir, common)
            } else {
                (registered.clone(), dot_git.clone(), dot_git)
            };
            if fs::canonicalize(&named).ok()? != root {
                return None;
            }
            let paths = [&registered, &git_dir, &common, &common.join("objects")];
            let pins = paths.into_iter().map(|path| pin(path)).collect::<Option<_>>()?;
            Some(Binding { project, named, root_pin: pin(&root)?, root, git_dir, common, pins })
        };
        bind().ok_or("not_found")
    }

    /// Checks again, before every step that changes something, what may have changed meanwhile.
    fn checkout_still_allowed(&self, caller: &Caller, request: &Request, binding: &Binding) -> Result<(), Refusal> {
        let list = match caller.route {
            DirectRouteTarget::Remote => self.account_list.lock().unwrap().clone(),
            DirectRouteTarget::Local => self.local_list(),
        };
        let revoked = list.is_some_and(|list| list.require_active(caller.sender, Some(DeviceRole::Client)).is_err());
        if revoked || self.is_stopping() {
            return Err("unavailable");
        }
        match self.checkout_binding(&request.thread, &request.repo) {
            Ok(current) if current == *binding => Ok(()),
            _ => Err("stale"),
        }
    }

    fn lock_checkout<'a>(&'a self, binding: &'a Binding) -> Result<Locked<'a>, Refusal> {
        {
            let mut locked = self.worktrees.checkouts.locked.lock().unwrap();
            if locked.contains_key(&binding.root) {
                return Err("busy");
            }
            let folder = Folder { project: binding.project.clone(), named: binding.named.clone() };
            locked.insert(binding.root.clone(), folder);
        }
        let held = Locked(self, binding);
        if self.worktrees.is_removing(&binding.root) { Err("busy") } else { Ok(held) }
    }

    fn checkout_idle(&self, binding: &Binding) -> Result<(), Refusal> {
        if self.threads_in(binding).iter().any(|(_, running)| *running) { Err("busy") } else { Ok(()) }
    }

    fn checkout_progress(&self, sender: &str, id: &str) -> Option<Progress> {
        serde_json::from_str(&self.commands.progress(sender, id)?).ok()
    }

    fn save_checkout(&self, caller: &Caller, progress: &Progress) -> Result<(), Refusal> {
        let text = serde_json::to_string(progress).map_err(|_| "unavailable")?;
        self.commands.save_progress(caller.sender, caller.id, &text).map_err(|err| {
            tracing::error!(error = %err, "failed to save the progress of a checkout");
            "unavailable"
        })
    }

    async fn checkout_pr(&self, caller: &Caller<'_>, body: &Value) -> Result<Value, Refusal> {
        let request = Request::parse(body)?;
        let github = self.worktrees.checkouts.github.lock().unwrap().clone();
        if let Some(progress) = self.checkout_progress(caller.sender, caller.id) {
            return self.recover_checkout(caller, &request, github, progress).await;
        }
        let tools = Tools { github, budget: Budget::until(request.expires_at) };
        if request.expires_at - Utc::now().timestamp_millis() > TTL_MS {
            return Err("invalid");
        }
        tools.budget.remaining(LOCAL_LIMIT)?;
        let binding = self.checkout_binding(&request.thread, &request.repo)?;
        let _held = self.lock_checkout(&binding)?;
        self.checkout_idle(&binding)?;
        let original = tools.inspect(&binding, None).await?;
        let there = tools.is_there(&binding.root, &request, &original).await?;
        let header = tools.credential().await?;
        tools.verify_head(&request).await?;
        let mut progress = Progress { binding: binding.clone(), scratch: uuid_v4(), phase: Phase::Acquiring };
        if !there {
            self.save_checkout(caller, &progress)?;
            self.checkout_still_allowed(caller, &request, &binding)?;
            let scratch = self.scratch_root().join(&progress.scratch);
            let fetched = tools.fetch(&scratch, &binding, &request, &header).await;
            let cleaned = clean_scratch(&scratch);
            fetched?;
            cleaned?;
            tools.verify_head(&request).await?;
            progress.phase = Phase::Switching(original.clone());
        }
        let verify = || async {
            self.checkout_still_allowed(caller, &request, &binding)?;
            let current = tools.inspect(&binding, None).await?;
            if current != original {
                return Err("stale");
            }
            if tools.is_there(&binding.root, &request, &current).await? != there {
                return Err("conflict");
            }
            self.checkout_still_allowed(caller, &request, &binding)?;
            self.checkout_idle(&binding)?;
            tools.budget.remaining(LOCAL_LIMIT)
        };
        verify().await?;
        if !there {
            let switch = tools.switch_command(&binding, &request, &progress.scratch)?;
            self.save_checkout(caller, &progress)?;
            tools.budget.remaining(LOCAL_LIMIT)?;
            // From here on only the state of the folder tells what happened.
            let switched = tools.run(switch, LOCAL_LIMIT, STDOUT_BYTES).await;
            let after = Tools { github: tools.github.clone(), budget: Budget::until(i64::MAX) };
            if !after.completed(&progress, &original, &request).await.unwrap_or(false) {
                let refused = switched.is_ok_and(|out| out.code.is_some_and(|code| code != 0));
                let unchanged = refused && after.inspect(&binding, None).await.is_ok_and(|head| head == original);
                return Err(if unchanged { "conflict" } else { "indeterminate" });
            }
        }
        progress.phase = Phase::Applied;
        // The switch is done. Without this note a repeat finds it out again.
        let _ = self.save_checkout(caller, &progress);
        Ok(request.applied())
    }

    /// Answers a command that was running when the daemon stopped. It never switches again.
    async fn recover_checkout(
        &self, caller: &Caller<'_>, request: &Request, github: GitHub, progress: Progress,
    ) -> Result<Value, Refusal> {
        clean_scratch(&self.scratch_root().join(&progress.scratch))?;
        if matches!(progress.phase, Phase::Acquiring) {
            Budget::until(request.expires_at).remaining(LOCAL_LIMIT)?;
            return Err("unavailable");
        }
        let judge = || async {
            self.checkout_still_allowed(caller, request, &progress.binding)?;
            let Phase::Switching(original) = &progress.phase else { return Ok(true) };
            let _held = self.lock_checkout(&progress.binding)?;
            let tools = Tools { github, budget: Budget::until(i64::MAX) };
            let completed = tools.completed(&progress, original, request).await?;
            self.checkout_still_allowed(caller, request, &progress.binding)?;
            Ok::<_, Refusal>(completed)
        };
        if judge().await == Ok(true) { Ok(request.applied()) } else { Err("indeterminate") }
    }

    /// Whether a success may be told again: only while the thread still has the same checkout.
    pub(crate) fn may_repeat_checkout(&self, sender: &str, id: &str, body: &Value) -> bool {
        let Some(progress) = self.checkout_progress(sender, id) else { return true };
        let Phase::Applied = progress.phase else { return true };
        Request::parse(body)
            .and_then(|request| self.checkout_binding(&request.thread, &request.repo))
            .is_ok_and(|binding| binding == progress.binding)
    }

    fn scratch_root(&self) -> PathBuf {
        self.paths.home.join("pr-checkout")
    }

    /// Removes what fetches of a stopped daemon left behind.
    pub(crate) fn clean_interrupted_fetches(&self) {
        for entry in fs::read_dir(self.scratch_root()).into_iter().flatten().flatten() {
            if clean_scratch(&entry.path()).is_err() {
                tracing::warn!("failed to remove an interrupted fetch");
            }
        }
    }
}

fn clean_scratch(path: &Path) -> Result<(), Refusal> {
    match fs::remove_dir_all(path) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err("unavailable"),
        _ => Ok(()),
    }
}

pub(crate) async fn handle_pr_checkout(
    session: &mut EngineSession, shared: &EngineShared, sender: &DeviceInfo, id: &str, body: &Value,
) {
    let caller = Caller { route: session.route, sender: &sender.device, id };
    let reason = match shared.checkout_pr(&caller, body).await {
        Ok(checkout) => {
            let extra = Map::from_iter([("thread".into(), body["thread"].clone()), ("prCheckout".into(), checkout)]);
            return session.send_accepted(shared, sender, id, "applied", extra);
        }
        Err(reason) => reason,
    };
    let mut reply = Map::from_iter([("outcome".into(), json!("rejected")), ("reason".into(), json!(reason))]);
    if reason == "indeterminate" {
        reply.insert("outcome".into(), json!("indeterminate"));
        reply.insert("reason".into(), json!("delivery_unknown"));
        reply.insert("thread".into(), body["thread"].clone());
    } else if REFUSAL_DETAILS.contains(&reason) {
        reply.insert("reason".into(), json!("unavailable"));
        if body["refusalDetails"] == true {
            reply.insert("detail".into(), json!(reason));
        }
    }
    session.send_command_result(shared, sender, id, reply);
}

#[cfg(test)]
#[path = "pr_checkout_tests.rs"]
mod tests;
