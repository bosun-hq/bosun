//! The stages of a task: an `integrate` subtask commits in its own worktree, others review those commits, the user
//! confirms them, and the daemon merges them into the branch of the parent thread.
//!
//! Every step is derived from what is stored and from what Git says, so a step that a crash cut off is simply judged
//! again. A commit that the parent's branch already contains counts as merged, so nothing is merged twice.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::{watch, Notify};
use tracing::{error, warn};

use crate::approvals::sha256_b64u;
use crate::crypto::DeviceRole;
use crate::engine::{emit_task_card_if_tracked, EngineShared};
use crate::engine_dispatch::publish_message;
use crate::files;
use crate::identity_ext::DeviceInfo;
use crate::orchestration::{Orchestrator, SubtaskRecord};
use crate::protocol::{PermissionMode, QueueVia, TaskState};
use crate::task_followup;
use crate::task_outcome::JsonResult;
use crate::task_queue::{self, Delegation};
use crate::task_store;
use crate::thread_move::{self, blob_json, blocking, fetch_blob, store_blob};
use crate::thread_ops::{ParsedTaskIntegrate, TaskIntegrateAction, TASK_COMMAND_REJECTIONS};
use crate::workspace_bundle::{merge_tree, pack_commits, unpack_commits};

const GIT_TIMEOUT: Duration = Duration::from_secs(20);
const MERGE_TIMEOUT: Duration = Duration::from_secs(180);
/// How often an unfinished one is judged again without a reason. Someone may commit by hand.
const RECHECK: Duration = Duration::from_secs(30);
const RECHECK_REMOTE: Duration = Duration::from_secs(60);
/// The wait doubles with each answer that is of no use, up to this many times. Each can cost the other machine a bundle.
const MAX_DOUBLINGS: u32 = 7;
/// Another machine packs and stores its commits before it answers.
const COMMITS_TIMEOUT: Duration = Duration::from_secs(150);
const MAX_FILES: usize = 30;
const MAX_KNOWN_COMMITS: usize = 128;

type Refusal = &'static str;

/// Appended to what an `integrate` subtask is asked to do.
const COMMIT_NOTE: &str = "\n\n[Bosun] Commit all your work on the current branch before you finish. \
Only commits are merged into the branch of the parent. Do not push and do not merge them yourself.";

pub(crate) fn with_commit_note(text: &str) -> String {
    if text.ends_with(COMMIT_NOTE) { text.to_owned() } else { format!("{text}{COMMIT_NOTE}") }
}

/// What every review returns. The bounds keep it inside the task's own card.
pub(crate) fn review_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "verdict": { "type": "string", "enum": ["pass", "changes"] },
            "summary": { "type": "string", "maxLength": 1000 },
            "findings": { "type": "array", "maxItems": 10, "items": { "type": "string", "maxLength": 400 } },
        },
        "required": ["verdict", "summary", "findings"],
        "additionalProperties": false,
    })
}

/// How much of the way into the parent's branch needs the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Level {
    /// Before each later stage starts, and before a merge.
    Each,
    /// Before a merge.
    Merge,
    /// Never. Reviews and conflicts still hold a merge back.
    Auto,
}

impl Level {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "each" => Some(Self::Each),
            "merge" => Some(Self::Merge),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Each => "each",
            Self::Merge => "merge",
            Self::Auto => "auto",
        }
    }
}

/// The thread's header keeps it, so every device sees it. A thread that moves to another machine starts with the default.
pub(crate) fn level(shared: &EngineShared, thread: &str) -> Level {
    let threads = shared.threads.lock().unwrap();
    let header = threads.get(thread).and_then(|st| st.last_header.as_ref());
    header.and_then(|header| Level::parse(header.data["stages"].as_str()?)).unwrap_or(Level::Merge)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Stage {
    /// The subtask has not finished, or works again.
    #[default]
    Working,
    /// It finished with changes that are not in a commit.
    Uncommitted,
    /// Its commits do not merge cleanly.
    Conflict,
    /// A review has not finished.
    Reviewing,
    /// A review asks for changes, or ended without a verdict.
    Changes,
    /// A review looked at earlier commits.
    Stale,
    /// The user sent it back, and it has no new commit yet.
    Returned,
    /// Waits for the user.
    Confirm,
    /// Waits for the parent thread to be idle.
    Queued,
    Merged,
    /// Its commits cannot be read or belong to another history.
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct FileChange {
    path: String,
    added: u64,
    removed: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Change {
    base: String,
    files: Vec<FileChange>,
    count: usize,
    added: u64,
    removed: u64,
}

/// The state of a subtask's worktree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Facts {
    head: String,
    clean: bool,
    #[serde(default)]
    busy: bool,
}

/// What the user agreed to: these commits, into this branch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Confirmed {
    head: String,
    target: String,
    by: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Row {
    thread: String,
    attempt: String,
    pub(crate) stage: Stage,
    pub(crate) head: Option<String>,
    /// The full name of the parent's branch, and its commit that the change was tried against.
    target: Option<String>,
    tip: Option<String>,
    change: Option<Change>,
    conflicts: Vec<String>,
    /// Tasks that review this one.
    reviews: Vec<String>,
    review: Option<Value>,
    reason: Option<String>,
    confirmed: Option<Confirmed>,
    /// The commit that the user sent back.
    returned: Option<String>,
    /// What another machine said last about the subtask there.
    remote: Option<Facts>,
    /// The other machine answered that it cannot hand over the commits.
    refused: bool,
    /// The parent's commit after the merge.
    merged: Option<String>,
    /// The parent agent or the other machine has not heard of this state yet.
    untold: bool,
}

enum Base {
    Asking,
    RetryAt(Instant),
    Failed(Refusal),
}

/// The last question to another machine about a subtask.
struct Asked {
    attempt: String,
    at: Instant,
    is_open: bool,
    /// Answers in a row that were of no use.
    failures: u32,
}

impl Asked {
    fn is_over(&self) -> bool {
        !self.is_open && self.at.elapsed() >= RECHECK_REMOTE * 2u32.pow(self.failures.saturating_sub(1).min(MAX_DOUBLINGS))
    }
}

/// The working state. What must survive a restart is in the task store.
#[derive(Default)]
pub(crate) struct Integrations {
    /// One judgement or decision at a time.
    turn: Mutex<()>,
    /// Held only while a row is read and written. `turn` takes as long as Git, so nothing async waits for it.
    rows: Mutex<()>,
    notify: Notify,
    /// Threads whose branch is being moved. No turn starts in them.
    held: Mutex<HashSet<String>>,
    /// What each row was judged by last, and when.
    seen: Mutex<HashMap<String, (String, Instant)>>,
    asked: Mutex<HashMap<String, Asked>>,
    /// How many turns ended in each thread. A short one is over before anybody sees that it runs.
    turns: Mutex<HashMap<String, u64>>,
    /// Commits on their way to another machine, by attempt.
    bases: Mutex<HashMap<String, Base>>,
    wanted: Mutex<Vec<(String, String)>>,
}

impl Integrations {
    pub(crate) fn poke(&self) {
        self.notify.notify_one();
    }

    /// A turn of the thread is over, and may have left new commits.
    pub(crate) fn turn_ended(&self, thread: &str) {
        *self.turns.lock().unwrap().entry(thread.to_owned()).or_default() += 1;
        self.poke();
    }

    pub(crate) fn holds(&self, thread: &str) -> bool {
        self.held.lock().unwrap().contains(thread)
    }

    fn forget(&self, task: &str) {
        self.seen.lock().unwrap().remove(task);
        self.asked.lock().unwrap().remove(task);
        self.poke();
    }
}

/// No turn starts in the thread, or in another one in the same worktree, while this exists.
struct Hold<'a>(&'a EngineShared, Vec<String>);

impl<'a> Hold<'a> {
    fn new(shared: &'a EngineShared, thread: &str) -> Self {
        let mut held = vec![thread.to_owned()];
        {
            let threads = shared.threads.lock().unwrap();
            let tree = threads.get(thread).and_then(|st| st.worktree_id.as_ref());
            let others = threads.iter().filter(|(id, st)| *id != thread && tree.is_some() && st.worktree_id.as_ref() == tree);
            held.extend(others.map(|(id, _)| id.clone()));
        }
        shared.integrations.held.lock().unwrap().extend(held.iter().cloned());
        Self(shared, held)
    }
}

impl Drop for Hold<'_> {
    fn drop(&mut self) {
        self.0.integrations.held.lock().unwrap().retain(|id| !self.1.contains(id));
        if let Some(queue) = self.0.current_queue_engine() {
            self.1.iter().for_each(|id| queue.wake_pump(id));
        }
    }
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

fn line(dir: &Path, args: &[&str]) -> Option<String> {
    let (code, out) = files::git(dir, args, GIT_TIMEOUT)?;
    let text = String::from_utf8(out).ok()?;
    (code == 0).then(|| text.trim().to_owned()).filter(|text| !text.is_empty())
}

fn commit_of(dir: &Path, revision: &str) -> Option<String> {
    line(dir, &["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{revision}^{{commit}}")])
}

fn contains(dir: &Path, tip: &str, commit: &str) -> bool {
    matches!(files::git(dir, &["merge-base", "--is-ancestor", commit, tip], GIT_TIMEOUT), Some((0, _)))
}

/// `git merge-tree --write-tree` came with Git 2.38.
pub(crate) fn git_can_merge() -> bool {
    static CAN: OnceLock<bool> = OnceLock::new();
    *CAN.get_or_init(|| {
        let version = line(Path::new("/"), &["version"]).unwrap_or_default();
        let mut parts = version.trim_start_matches("git version ").split('.').map(|part| part.parse::<u32>().unwrap_or(0));
        (parts.next().unwrap_or(0), parts.next().unwrap_or(0)) >= (2, 38)
    })
}

fn facts_of(dir: &Path) -> Option<Facts> {
    let head = commit_of(dir, "HEAD")?;
    let status = files::git(dir, &["status", "--porcelain", "--untracked-files=normal"], GIT_TIMEOUT);
    let clean = status.filter(|(code, _)| *code == 0)?.1.is_empty();
    Some(Facts { head, clean, busy: false })
}

fn read_change(dir: &Path, base: &str, head: &str) -> Option<Change> {
    let args = ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, head, "--"];
    let (0, out) = files::git(dir, &args, GIT_TIMEOUT)? else { return None };
    let mut change = Change { base: base.to_owned(), files: Vec::new(), count: 0, added: 0, removed: 0 };
    for entry in String::from_utf8_lossy(&out).split_terminator('\0') {
        let mut fields = entry.splitn(3, '\t');
        // A binary file has no line counts.
        let mut lines = || fields.next().and_then(|n| n.parse::<u64>().ok()).unwrap_or(0);
        let (added, removed) = (lines(), lines());
        let Some(path) = fields.next() else { continue };
        change.count += 1;
        change.added += added;
        change.removed += removed;
        if change.files.len() < MAX_FILES {
            change.files.push(FileChange { path: path.chars().take(300).collect(), added, removed });
        }
    }
    Some(change)
}

enum Trial {
    Clean(String),
    Conflict(Vec<String>),
}

/// Merges without touching a branch, an index or a file.
fn try_merge(dir: &Path, tip: &str, head: &str) -> Option<Trial> {
    let (code, out) = merge_tree(dir, tip, head, MERGE_TIMEOUT).ok()?;
    let text = String::from_utf8_lossy(&out);
    let mut fields = text.split_terminator('\0').filter(|field| !field.is_empty());
    let tree = fields.next()?.trim().to_owned();
    match code {
        0 => Some(Trial::Clean(tree)),
        1 => Some(Trial::Conflict(fields.take(MAX_FILES).map(|path| path.chars().take(300).collect()).collect())),
        _ => None,
    }
}

/// New files of `next` where the worktree has a file that Git does not track.
fn in_the_way(dir: &Path, tip: &str, next: &str) -> Vec<String> {
    let args = ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--diff-filter=A", tip, next, "--"];
    let Some((0, out)) = files::git(dir, &args, GIT_TIMEOUT) else { return Vec::new() };
    let is_taken = |path: &&str| {
        let mut above = Path::new(path).ancestors().skip(1).take_while(|dir| !dir.as_os_str().is_empty());
        dir.join(path).symlink_metadata().is_ok() || above.any(|part| dir.join(part).symlink_metadata().is_ok_and(|info| !info.is_dir()))
    };
    let out = String::from_utf8_lossy(&out);
    out.split_terminator('\0').filter(is_taken).take(MAX_FILES).map(|path| path.chars().take(300).collect()).collect()
}

/// Submodules with files that a merge would replace with a file. Git deletes the whole folder for that, and with it work
/// that was not committed there. `None` when Git cannot say.
fn replaced_submodules(dir: &Path, tip: &str, next: &str) -> Option<Vec<String>> {
    let args = ["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", tip, next, "--"];
    let (0, out) = files::git(dir, &args, GIT_TIMEOUT)? else { return None };
    let out = String::from_utf8_lossy(&out).into_owned();
    let mut parts = out.split_terminator('\0');
    let mut found = Vec::new();
    while let (Some(modes), Some(path)) = (parts.next(), parts.next()) {
        let is_replaced = modes.starts_with(":160000 ") && !modes.starts_with(":160000 160000") && !modes.starts_with(":160000 000000");
        // A folder that cannot be read counts as filled.
        let is_empty = |info: std::fs::Metadata| info.is_dir() && std::fs::read_dir(dir.join(path)).is_ok_and(|mut files| files.next().is_none());
        if is_replaced && dir.join(path).symlink_metadata().is_ok_and(|info| !is_empty(info)) {
            found.push(path.chars().take(300).collect());
        }
    }
    found.truncate(MAX_FILES);
    Some(found)
}

/// The commit that the branch moves to. The confirmed commit stays as it is, so nothing is rebased.
fn merge_commit(dir: &Path, tree: &str, tip: &str, head: &str, message: &str) -> Option<String> {
    let args = ["commit-tree", tree, "-p", tip, "-p", head, "-m", message];
    line(dir, &args).or_else(|| {
        // Git has no name for the user of this machine.
        line(dir, &[&["-c", "user.name=Bosun", "-c", "user.email=bosun@localhost"], args.as_slice()].concat())
    })
}

/// Where the work of a thread's subtasks goes.
pub(crate) struct ParentTree {
    pub(crate) dir: PathBuf,
    /// The full name of its branch.
    pub(crate) branch: String,
    pub(crate) tip: String,
}

/// Fails for a thread that works in the project's own checkout, which belongs to the user.
pub(crate) fn parent_tree(shared: &EngineShared, thread: &str) -> Result<ParentTree, Refusal> {
    let dir = {
        let threads = shared.threads.lock().unwrap();
        let st = threads.get(thread).ok_or("unknown_thread")?;
        if st.worktree_id.is_none() || st.is_project_chat() {
            return Err("no_worktree");
        }
        st.workspace_root.clone().unwrap_or_else(|| st.cwd.clone())
    };
    let branch = line(&dir, &["symbolic-ref", "--quiet", "HEAD"]).ok_or("no_branch")?;
    let tip = commit_of(&dir, "HEAD").ok_or("no_branch")?;
    Ok(ParentTree { dir, branch, tip })
}

fn child_dir(shared: &EngineShared, thread: &str) -> PathBuf {
    let known = shared.threads.lock().unwrap().get(thread).and_then(|st| st.workspace_root.clone());
    known.unwrap_or_else(|| shared.paths.home.join("worktrees").join(thread))
}

fn is_busy(shared: &EngineShared, thread: &str) -> bool {
    let running = shared.threads.lock().unwrap().get(thread).is_some_and(|st| st.active_run.is_some());
    running || shared.queue_store.depth(thread).map_or(true, |depth| depth > 0) || shared.interactions.has_pending(thread)
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

pub(crate) fn row(shared: &EngineShared, task: &str) -> Option<Row> {
    shared.task_store.get(task_store::INTEGRATION, task).unwrap_or_else(|err| {
        error!(task, error = %err, "failed to read the integration of a task");
        None
    })
}

fn save(shared: &EngineShared, task: &str, row: &Row) -> bool {
    shared.task_store.put(task_store::INTEGRATION, task, row).map_err(|err| {
        error!(task, error = %err, "failed to save the integration of a task");
    }).is_ok()
}

/// Changes the stored row, if `edit` wants to. Whoever holds an older copy cannot save it any more.
fn change_row(shared: &EngineShared, task: &str, edit: impl FnOnce(&mut Row) -> bool) -> Option<Row> {
    let _rows = shared.integrations.rows.lock().unwrap();
    let mut row = row(shared, task)?;
    (edit(&mut row) && save(shared, task, &row)).then_some(row)
}

/// Saves what was made of `old`, unless the row changed since it was read.
pub(crate) fn replace(shared: &EngineShared, task: &str, old: &Row, new: &Row) -> bool {
    change_row(shared, task, |row| {
        let is_same = row == old;
        *row = new.clone();
        is_same
    })
    .is_some()
}

/// A new attempt starts from nothing. Its reviews stay the same tasks.
pub(crate) fn staged(shared: &EngineShared, d: &Delegation) {
    let e = &d.entry;
    if e.integrate {
        {
            let _rows = shared.integrations.rows.lock().unwrap();
            let reviews = row(shared, &e.task_id).map(|row| row.reviews).unwrap_or_default();
            let new = Row { thread: d.parent_thread.clone(), attempt: e.attempt_id.clone(), reviews, ..Default::default() };
            save(shared, &e.task_id, &new);
        }
        shared.integrations.forget(&e.task_id);
    }
    if let Some(ref reviewed) = e.reviews {
        let _rows = shared.integrations.rows.lock().unwrap();
        let mut row = row(shared, reviewed)
            .unwrap_or_else(|| Row { thread: d.parent_thread.clone(), ..Default::default() });
        if !row.reviews.contains(&e.task_id) {
            row.reviews.push(e.task_id.clone());
            save(shared, reviewed, &row);
        }
    }
}

/// The parent sent a subtask on another machine more work. What that machine said before is out of date.
pub(crate) fn followed_up(shared: &EngineShared, orch: &Orchestrator, task: &SubtaskRecord) {
    if task.target_machine == shared.identity.device {
        return;
    }
    let is_known = change_row(shared, &task.task_id, |row| {
        let is_current = row.attempt == task.attempt_id;
        *row = Row {
            stage: Stage::Working, remote: None, refused: false, reason: None, review: None, conflicts: Vec::new(), untold: false,
            ..row.clone()
        };
        is_current
    });
    if is_known.is_some() {
        shared.integrations.forget(&task.task_id);
        emit_task_card_if_tracked(shared, orch, task);
    }
}

/// The card's `integration`, and what `task_status` tells the parent.
pub(crate) fn shown(shared: &EngineShared, task: &SubtaskRecord) -> Option<Value> {
    let row = row(shared, &task.task_id).filter(|row| row.attempt == task.attempt_id)?;
    let mut data = json!({ "state": row.stage, "level": level(shared, &task.root_thread).as_str() });
    for (key, value) in [("head", &row.head), ("target", &row.target), ("reason", &row.reason), ("merged", &row.merged)] {
        if let Some(value) = value {
            data[key] = json!(value);
        }
    }
    if let Some(ref change) = row.change {
        data["base"] = json!(change.base);
        data["files"] = json!(change.files);
        data["fileCount"] = json!(change.count);
        data["added"] = json!(change.added);
        data["removed"] = json!(change.removed);
    }
    if !row.conflicts.is_empty() {
        data["conflicts"] = json!(row.conflicts);
    }
    if let Some(review) = row.review {
        data["review"] = review;
    }
    Some(data)
}

/// Whether `task`, which `d` depends on, is far enough for it.
pub(crate) fn lets_start(shared: &EngineShared, d: &Delegation, task: &SubtaskRecord) -> bool {
    let row = match shared.task_store.get::<Row>(task_store::INTEGRATION, &task.task_id) {
        Ok(Some(row)) if !row.attempt.is_empty() => row,
        Ok(_) => return task_queue::delegation(shared, &task.task_id).is_none_or(|d| !d.entry.integrate),
        Err(err) => {
            error!(task = %task.task_id, error = %err, "failed to read the integration of a task");
            return false;
        }
    };
    if row.attempt != task.attempt_id {
        return false;
    }
    if d.entry.reviews.as_ref() == Some(&task.task_id) {
        return row.head.is_some() && !matches!(row.stage, Stage::Working | Stage::Uncommitted | Stage::Conflict | Stage::Unavailable);
    }
    row.stage == Stage::Merged
}

/// The commit a stage starts from. It is known only when its turn comes.
pub(crate) fn late_base(shared: &EngineShared, d: &Delegation) -> Result<String, (Refusal, String)> {
    if let Some(ref reviewed) = d.entry.reviews {
        return row(shared, reviewed)
            .and_then(|row| row.head)
            .ok_or(("dependency_invalid", "The task to review has no commit".to_owned()));
    }
    parent_tree(shared, &d.parent_thread)
        .map(|parent| parent.tip)
        .map_err(|code| (code, "The parent thread has no branch of its own any more".to_owned()))
}

/// Tells a reviewer which commits it reviews.
pub(crate) fn review_note(shared: &EngineShared, d: &Delegation) -> Option<String> {
    let row = row(shared, d.entry.reviews.as_ref()?)?;
    let (head, change) = (d.entry.base.as_ref()?, row.change?);
    Some(format!(
        "\n\n[Bosun] You review commit {head}, which is checked out here. See its changes with `git diff {} {head}`. \
         Do not change any file. Report with submit_task_result: verdict \"pass\" if it can be merged as it is, \
         otherwise \"changes\" with one finding for each problem.",
        change.base
    ))
}

// ---------------------------------------------------------------------------
// Judging
// ---------------------------------------------------------------------------

/// The verdict of the reviews on `head`, and what to show of the one that decides.
fn reviewed(shared: &EngineShared, orch: &Orchestrator, row: &Row, head: &str) -> (Option<Stage>, Option<Value>) {
    let mut worst: (Option<Stage>, Option<Value>) = (None, None);
    let rank = |stage: Option<Stage>| match stage {
        None => 0,
        Some(Stage::Reviewing) => 1,
        Some(Stage::Stale) => 2,
        _ => 3,
    };
    for id in &row.reviews {
        let Some(review) = orch.get_task(id) else {
            // It could not be read, so nobody knows its verdict.
            if rank(worst.0) == 0 {
                worst = (Some(Stage::Reviewing), Some(json!({ "task": id })));
            }
            continue;
        };
        let verdict = orch.task_meta(id).and_then(|meta| meta.json_result);
        let looked_at = task_queue::delegation(shared, id)
            .filter(|d| d.entry.attempt_id == review.attempt_id)
            .and_then(|d| d.entry.base);
        let mut shown = json!({ "task": id });
        let stage = if !review.state.is_ended() {
            Some(Stage::Reviewing)
        } else if review.state == TaskState::Done && looked_at.as_deref() != Some(head) {
            Some(Stage::Stale)
        } else {
            match verdict {
                Some(JsonResult::Result(value)) if review.state == TaskState::Done => {
                    for key in ["verdict", "summary", "findings"] {
                        shown[key] = value[key].clone();
                    }
                    (value["verdict"] != "pass").then_some(Stage::Changes)
                }
                _ => Some(Stage::Changes),
            }
        };
        if worst.1.is_none() || rank(stage) > rank(worst.0) {
            worst = (stage, Some(shown));
        }
    }
    worst
}

/// Whether a merge needs the user's word. A parent that may only read changes nothing by itself.
fn asks(shared: &EngineShared, thread: &str) -> bool {
    let mode = shared.threads.lock().unwrap().get(thread).map(|st| st.mode);
    level(shared, thread) != Level::Auto
        || mode.is_none_or(|mode| shared.permissions.effective_thread_mode(thread, mode) == PermissionMode::ReadOnly)
}

/// Whether the user agreed to this commit and this branch, on a device that is still theirs.
fn is_agreed(shared: &EngineShared, row: &Row) -> Result<bool, Refusal> {
    let is_same = |c: &&Confirmed| Some(&c.head) == row.head.as_ref() && Some(&c.target) == row.target.as_ref();
    let Some(confirmed) = row.confirmed.as_ref().filter(is_same) else { return Ok(false) };
    let list = shared.terminal_device_list.lock().unwrap();
    // The list is not there yet after a start.
    list.head().ok_or("unavailable")?;
    Ok(list.require_active(&confirmed.by, Some(DeviceRole::Client)).is_ok())
}

/// Where the change stands now. Everything the user decided is taken from `row`.
fn judge(shared: &EngineShared, orch: &Orchestrator, task: &SubtaskRecord, row: &Row) -> Result<Row, Refusal> {
    let mut next = Row { stage: Stage::Working, reason: None, conflicts: Vec::new(), review: None, ..row.clone() };
    if task.state != TaskState::Done {
        return Ok(next);
    }
    let parent = parent_tree(shared, &task.root_thread)?;
    let facts = if task.target_machine == shared.identity.device {
        if is_busy(shared, &task.child_thread) {
            return Ok(next);
        }
        facts_of(&child_dir(shared, &task.child_thread))
    } else {
        match &row.remote {
            _ if row.refused => None,
            Some(facts) if !facts.busy => Some(facts.clone()),
            _ => return Ok(next),
        }
    };
    let Some(facts) = facts else {
        next.stage = Stage::Unavailable;
        next.reason = Some("no_commits".to_owned());
        return Ok(next);
    };
    let head = facts.head;
    if !facts.clean {
        next.stage = Stage::Uncommitted;
        next.head = Some(head);
        return Ok(next);
    }
    let is_new = row.head.as_ref() != Some(&head) || row.tip.as_ref() != Some(&parent.tip) || row.change.is_none();
    next.head = Some(head.clone());
    next.target = Some(parent.branch.clone());
    next.tip = Some(parent.tip.clone());
    if contains(&parent.dir, &parent.tip, &head) {
        next.stage = Stage::Merged;
        if row.merged.is_none() || row.head.as_ref() != Some(&head) {
            next.merged = Some(parent.tip.clone());
        }
        // The branch had it before anything was merged.
        if next.confirmed.is_none() && row.change.is_none() {
            next.reason = Some("no_changes".to_owned());
        }
        next.confirmed = None;
        return Ok(next);
    }
    next.merged = None;
    if is_new {
        let Some(base) = line(&parent.dir, &["merge-base", &parent.tip, &head]) else {
            next.stage = Stage::Unavailable;
            next.reason = Some("unrelated_history".to_owned());
            return Ok(next);
        };
        next.change = Some(read_change(&parent.dir, &base, &head).ok_or("unavailable")?);
    }
    if row.returned.as_ref() == Some(&head) {
        next.stage = Stage::Returned;
        return Ok(next);
    }
    if let Trial::Conflict(files) = try_merge(&parent.dir, &parent.tip, &head).ok_or("unavailable")? {
        next.stage = Stage::Conflict;
        next.conflicts = files;
        return Ok(next);
    }
    let (open, review) = reviewed(shared, orch, row, &head);
    next.review = review;
    if let Some(stage) = open {
        next.stage = stage;
        return Ok(next);
    }
    let may_merge = is_agreed(shared, &next)? || !asks(shared, &task.root_thread);
    next.stage = if may_merge { Stage::Queued } else { Stage::Confirm };
    Ok(next)
}

/// Moves the parent's branch, when nothing works there. `row` is what is stored.
pub(crate) fn merge(shared: &EngineShared, orch: &Orchestrator, task: &SubtaskRecord, row: &mut Row) -> Result<(), Refusal> {
    let _hold = Hold::new(shared, &task.root_thread);
    let parent = parent_tree(shared, &task.root_thread)?;
    let is_working = {
        let threads = shared.threads.lock().unwrap();
        let tree = threads.get(&task.root_thread).and_then(|st| st.worktree_id.clone());
        threads.values().any(|st| st.worktree_id == tree && st.active_run.is_some())
    };
    if is_working || shared.interactions.has_pending(&task.root_thread) {
        row.reason = Some("parent_busy".to_owned());
        return Ok(());
    }
    // Files that Git does not track stay, and the merge refuses to overwrite one. It never touches a submodule, which
    // looks changed as soon as a merge moved its commit.
    let args = ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"];
    let status = files::git(&parent.dir, &args, GIT_TIMEOUT);
    if !status.is_some_and(|(code, out)| code == 0 && out.is_empty()) {
        row.reason = Some("target_dirty".to_owned());
        return Ok(());
    }
    let head = row.head.clone().ok_or("unavailable")?;
    if row.target.as_ref() != Some(&parent.branch) || row.tip.as_ref() != Some(&parent.tip) {
        return Err("stale");
    }
    let next = if contains(&parent.dir, &head, &parent.tip) {
        head.clone()
    } else {
        let Some(Trial::Clean(tree)) = try_merge(&parent.dir, &parent.tip, &head) else { return Err("stale") };
        let about = task_queue::delegation(shared, &task.task_id).map(|d| d.entry.text).unwrap_or_default();
        let title: String = about.trim().lines().next().unwrap_or_default().chars().take(60).collect();
        let message = format!("Merge subtask: {title}\n\nTask: {}", task.task_id);
        merge_commit(&parent.dir, &tree, &parent.tip, &head, &message).ok_or("unavailable")?
    };
    let replaced = replaced_submodules(&parent.dir, &parent.tip, &next).ok_or("unavailable")?;
    if !replaced.is_empty() {
        row.reason = Some("target_dirty".to_owned());
        row.conflicts = replaced;
        return Ok(());
    }
    // The level, the mode, a review or the confirmation may have changed while Git worked.
    let is_same = self::row(shared, &task.task_id).as_ref() == Some(&*row);
    if !is_same || reviewed(shared, orch, row, &head).0.is_some() || asks(shared, &task.root_thread) && !is_agreed(shared, row)? {
        return Err("stale");
    }
    // `branch.<name>.mergeOptions` could say otherwise. Git overwrites ignored files unless it is told not to.
    let args = [
        "merge", "--ff-only", "--no-squash", "--no-autostash", "--no-verify-signatures", "--no-overwrite-ignore", "--quiet", &next,
    ];
    let _ = files::git(&parent.dir, &args, MERGE_TIMEOUT);
    let tip = commit_of(&parent.dir, "HEAD").ok_or("unavailable")?;
    if contains(&parent.dir, &tip, &head) {
        row.stage = Stage::Merged;
        row.merged = Some(tip);
        // It was for this merge. After an undo the user is asked again.
        row.confirmed = None;
    } else {
        row.reason = Some("target_dirty".to_owned());
        row.conflicts = in_the_way(&parent.dir, &parent.tip, &next);
    }
    Ok(())
}

/// Judges one row, merges it when its turn has come, and tells whoever has to know.
fn settle(shared: &EngineShared, orch: &Orchestrator, id: &str) {
    let Some(task) = orch.get_task(id) else { return };
    let Some(mut old) = row(shared, id).filter(|row| row.attempt == task.attempt_id) else { return };
    if old.untold {
        old = announce(shared, &task, &old).unwrap_or(old);
    }
    let mut stored = old.clone();
    let new = judge(shared, orch, &task, &old).and_then(|mut new| {
        if new.stage == Stage::Queued {
            // A crash during the merge must find what was merged.
            if new != stored && !replace(shared, id, &stored, &new) {
                return Err("stale");
            }
            stored = new.clone();
            merge(shared, orch, &task, &mut new)?;
        }
        if new != old {
            new.untold = new.stage == Stage::Merged || notice(&task, &new).is_some();
        }
        // A review that was added meanwhile counts too.
        if new != stored && !replace(shared, id, &stored, &new) {
            return Err("stale");
        }
        Ok(new)
    });
    let new = match new {
        Ok(new) => new,
        Err(reason) => {
            tracing::debug!(task = id, reason, "integration deferred");
            shared.integrations.seen.lock().unwrap().remove(id);
            return;
        }
    };
    if new == old || orch.get_task(id).is_none_or(|now| now.attempt_id != new.attempt) {
        return;
    }
    emit_task_card_if_tracked(shared, orch, &task);
    if new.untold {
        announce(shared, &task, &new);
    }
    // Stages after this one may start now.
    orch.changed.notify_one();
    shared.task_wait_notify.notify_waiters();
}

/// Tells the parent agent, and after a merge the machine of the subtask. Either takes the same news only once, so it can
/// be told again after a crash. Returns the row when all is told.
fn announce(shared: &EngineShared, task: &SubtaskRecord, row: &Row) -> Option<Row> {
    let mut is_told = true;
    if row.stage == Stage::Merged {
        let head = row.head.as_deref().unwrap_or_default();
        if task.target_machine == shared.identity.device {
            crate::worktree_cleanup::merged_into_parent(shared, &task.child_thread, head);
        } else {
            is_told = send_merged(shared, task, head);
        }
    }
    if let Some((key, text)) = notice(task, row) {
        is_told &= tell_parent(shared, task, &key, &text);
    }
    if !is_told {
        return None;
    }
    change_row(shared, &task.task_id, |now| {
        let is_same = now == row;
        now.untold = false;
        is_same
    })
}

/// What the parent agent has to know about the new state, and what makes it a new message.
fn notice(task: &SubtaskRecord, row: &Row) -> Option<(String, String)> {
    let id = &task.task_id;
    let head = row.head.as_deref().unwrap_or_default();
    let text = match row.stage {
        Stage::Merged if row.reason.is_some() => format!("[integration of {id}] It has no commit that is not in your branch already."),
        Stage::Merged => format!(
            "[integration of {id}] Its commit {head} is merged into your branch, which is at {} now. Your worktree has the files.",
            row.merged.as_deref().unwrap_or_default()
        ),
        Stage::Conflict => format!(
            "[integration of {id}] Its commit {head} conflicts with your branch in:\n{}\nNothing was merged. \
             Your branch is {}. Use send_to_task to ask the task to merge that branch into its own and resolve the conflicts.",
            row.conflicts.join("\n"),
            row.target.as_deref().unwrap_or_default().trim_start_matches("refs/heads/")
        ),
        Stage::Uncommitted => format!(
            "[integration of {id}] It finished with uncommitted changes, so nothing can be merged yet. \
             Use send_to_task to ask it to commit them."
        ),
        Stage::Stale => format!(
            "[integration of {id}] It is at {head} now, but the review {} looked at an earlier commit. \
             Call retry_task for the review.",
            row.review.as_ref().and_then(|review| review["task"].as_str()).unwrap_or_default()
        ),
        Stage::Unavailable => format!("[integration of {id}] Its commits cannot be merged: {}.", row.reason.as_deref().unwrap_or_default()),
        Stage::Queued if row.reason.as_deref() == Some("target_dirty") => format!(
            "[integration of {id}] It is ready to merge, but your worktree has uncommitted changes or a file in the way. \
             Commit or remove them and end your turn.{}",
            if row.conflicts.is_empty() { String::new() } else { format!(" In the way:\n{}", row.conflicts.join("\n")) }
        ),
        _ => return None,
    };
    Some((format!("{}|{:?}|{head}|{}", task.attempt_id, row.stage, row.conflicts.join("|")), text))
}

fn tell_parent(shared: &EngineShared, task: &SubtaskRecord, key: &str, text: &str) -> bool {
    let Some(queue) = shared.current_queue_engine() else { return false };
    let item = format!("itm_integration_{}", &sha256_b64u(key)[..22]);
    let payload = json!({
        "text": text, "item": item, "origin": "agent", "from": task.child_thread, "delivery": "queue", "signedQueue": true,
    });
    let stored = queue.store().enqueue_idempotent(&task.root_thread, &payload.to_string(), QueueVia::Agent, &item, None);
    match stored {
        Ok((ack, true)) => {
            let _ = publish_message(shared, &task.root_thread, &payload, ack.queue_seq, "pending", None);
            queue.wake_pump(&task.root_thread);
        }
        Ok(_) => {}
        Err(err) => {
            error!(task = %task.task_id, error = %err, "failed to tell a thread about an integration");
            return false;
        }
    }
    true
}

/// Everything that can change the judgement and is known without Git.
fn signature(shared: &EngineShared, orch: &Orchestrator, task: &SubtaskRecord, row: &Row) -> String {
    let child = is_busy(shared, &task.child_thread);
    let turns = shared.integrations.turns.lock().unwrap().get(&task.child_thread).copied().unwrap_or_default();
    let own = format!("{}|{:?}|{}|{child}|{turns}|{:?}|{}", task.attempt_id, task.state, task.updated_at, row.remote, row.refused);
    if row.stage == Stage::Merged {
        return own;
    }
    let reviews: Vec<_> = row.reviews.iter().filter_map(|id| orch.get_task(id)).map(|t| (t.attempt_id, t.state)).collect();
    let parent = is_busy(shared, &task.root_thread);
    format!("{own}|{parent}|{}|{reviews:?}|{:?}", asks(shared, &task.root_thread), row.confirmed)
}

/// Rows that something happened to, or that were not looked at for a while.
fn due(shared: &EngineShared, orch: &Orchestrator) -> Vec<String> {
    let rows: Vec<(String, Row)> = shared.task_store.load(task_store::INTEGRATION).unwrap_or_else(|err| {
        error!(error = %err, "failed to read integrations");
        Vec::new()
    });
    let mut due: Vec<(i64, String)> = Vec::new();
    for (id, row) in rows {
        let Some(task) = orch.get_task(&id).filter(|task| task.attempt_id == row.attempt) else { continue };
        if task.state != TaskState::Done && row.stage == Stage::Working {
            continue;
        }
        if !shared.threads.lock().unwrap().contains_key(&task.root_thread) || !thread_move::may_run(shared, &task.root_thread) {
            continue;
        }
        let now = signature(shared, orch, &task, &row);
        let mut seen = shared.integrations.seen.lock().unwrap();
        let known = seen.get(&id);
        let is_due = match known {
            // What was merged before the daemon started is over.
            None => row.stage != Stage::Merged || row.untold,
            Some((before, at)) => *before != now || (row.stage != Stage::Merged || row.untold) && at.elapsed() >= RECHECK,
        };
        if is_due || known.is_none() {
            seen.insert(id.clone(), (now, Instant::now()));
        }
        if is_due {
            due.push((task.updated_at, id));
        }
    }
    // The one that finished first is merged first.
    due.sort();
    due.into_iter().map(|(_, id)| id).collect()
}

fn round(shared: &EngineShared) {
    let Some(orch) = shared.current_orchestrator().filter(|_| !shared.is_stopping()) else { return };
    for id in due(shared, &orch) {
        let _turn = shared.integrations.turn.lock().unwrap();
        settle(shared, &orch, &id);
    }
}

/// What decides whether a task is looked at again.
#[cfg(test)]
pub(crate) fn signature_of(shared: &EngineShared, task: &str) -> String {
    let orch = shared.current_orchestrator().unwrap();
    signature(shared, &orch, &orch.get_task(task).unwrap(), &row(shared, task).unwrap())
}

/// The regular look at everything that is not merged comes now.
#[cfg(test)]
pub(crate) fn look_again(shared: &EngineShared) {
    let before = Instant::now().checked_sub(RECHECK).unwrap();
    shared.integrations.seen.lock().unwrap().values_mut().for_each(|(_, at)| *at = before);
    shared.integrations.poke();
}

/// Nothing is judged while a test holds this.
#[cfg(test)]
pub(crate) fn pause(shared: &EngineShared) -> std::sync::MutexGuard<'_, ()> {
    shared.integrations.turn.lock().unwrap()
}

pub(crate) fn spawn(shared: &Arc<EngineShared>, mut shutdown: watch::Receiver<bool>) {
    let shared = Arc::clone(shared);
    // No bundle of this daemon is open yet.
    let left = std::fs::read_dir(shared.paths.home.join("integration")).into_iter().flatten().flatten();
    let left: Vec<PathBuf> = left.map(|entry| entry.path()).collect();
    tokio::spawn(async move {
        let work = Arc::clone(&shared);
        let _ = tokio::task::spawn_blocking(move || sweep(&work, left)).await;
        loop {
            tokio::select! {
                _ = shared.integrations.notify.notified() => {}
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                _ = shutdown.wait_for(|stop| *stop) => break,
            }
            ask_machines(&shared);
            send_bases(&shared);
            let work = Arc::clone(&shared);
            let _ = tokio::task::spawn_blocking(move || round(&work)).await;
        }
    });
}

/// Removes what a crash or an ended task left: bundles, and refs that kept commits for a task that needs them no more.
fn sweep(shared: &EngineShared, bundles: Vec<PathBuf>) {
    for dir in bundles {
        let _ = std::fs::remove_dir_all(dir);
    }
    for project in shared.projects.list() {
        let dir = Path::new(&project.path);
        let refs = line(dir, &["for-each-ref", "--format=%(refname)", "refs/bosun/tasks", "refs/bosun/bases"]).unwrap_or_default();
        if refs.is_empty() {
            continue;
        }
        // Read after the refs, so that a ref that is new now has its task here.
        let (Ok(rows), Ok(incoming)) =
            (shared.task_store.load::<Row>(task_store::INTEGRATION), shared.task_store.load::<Value>(task_store::INCOMING))
        else {
            return;
        };
        let tasks = rows.iter().filter(|(_, row)| row.stage != Stage::Merged).map(|(id, _)| kept_ref(id));
        // Without the ref Git keeps a commit for another two weeks, longer than a spawn that is on its way stays valid.
        let bases = incoming.iter().filter_map(|(_, task)| task["base"].as_str()).map(base_ref);
        let needed: HashSet<String> = tasks.chain(bases).collect();
        for name in refs.lines().filter(|name| !needed.contains(*name)) {
            let _ = files::git(dir, &["update-ref", "-d", name], GIT_TIMEOUT);
        }
    }
}

// ---------------------------------------------------------------------------
// The user's decisions
// ---------------------------------------------------------------------------

/// Applies the signed `task_integrate` of a client. `item` names the message to the subtask, if there is one.
pub(crate) async fn decide(
    shared: &Arc<EngineShared>,
    command: ParsedTaskIntegrate,
    device: &str,
    item: String,
) -> Result<(), Refusal> {
    let orch = shared.current_orchestrator().ok_or("unavailable")?;
    let task = orch.get_task(&command.task).ok_or("stale_attempt")?;
    if task.attempt_id != command.attempt || task.root_thread != command.thread {
        return Err("stale_attempt");
    }
    if command.action == TaskIntegrateAction::Start {
        task_queue::let_start(shared, &task)?;
        task_queue::advance(shared, &HashSet::new());
        return Ok(());
    }
    let (work, device) = (Arc::clone(shared), device.to_owned());
    let action = command.action.clone();
    blocking(move || {
        let _turn = work.integrations.turn.lock().unwrap();
        let orch = work.current_orchestrator().ok_or("unavailable")?;
        let id = command.task.as_str();
        let task = orch.get_task(id).ok_or("stale_attempt")?;
        let (TaskIntegrateAction::Merge { head, target } | TaskIntegrateAction::Return { head, target, .. }) = &command.action else {
            return Err("invalid");
        };
        let is_return = matches!(command.action, TaskIntegrateAction::Return { .. });
        let before = row(&work, id).filter(|row| row.attempt == task.attempt_id).ok_or("stale_attempt")?;
        // Another device was faster, or this one asked twice.
        let is_done = match before.stage {
            Stage::Merged => true,
            Stage::Queued => is_agreed(&work, &before)?,
            _ => false,
        };
        if !is_return && is_done && before.head.as_ref() == Some(head) && before.target.as_ref() == Some(target) {
            return Ok(());
        }
        if is_return && before.returned.as_ref() == Some(head) {
            return Ok(());
        }
        // The user decided about what the card said. The worktree may have moved on since.
        settle(&work, &orch, id);
        let judged = row(&work, id).ok_or("stale_attempt")?;
        let mut row = judged.clone();
        let is_same = row.head.as_ref() == Some(head) && row.target.as_ref() == Some(target);
        let is_open = row.stage == Stage::Confirm || is_return && matches!(row.stage, Stage::Queued | Stage::Changes | Stage::Conflict | Stage::Stale);
        if !is_same || !is_open {
            emit_task_card_if_tracked(&work, &orch, &task);
            return Err("stale");
        }
        if is_return {
            row.confirmed = None;
            row.returned = Some(head.clone());
            row.stage = Stage::Returned;
        } else {
            row.confirmed = Some(Confirmed { head: head.clone(), target: target.clone(), by: device });
            row.stage = Stage::Queued;
        }
        if !replace(&work, id, &judged, &row) {
            return Err("stale");
        }
        emit_task_card_if_tracked(&work, &orch, &task);
        Ok(())
    })
    .await?;
    if let TaskIntegrateAction::Return { ref reason, head: ref returned, .. } = action {
        // Sent again after a crash between the two. The item keeps it from arriving twice.
        let text = format!("The user looked at your commits and did not merge them yet. Change this and commit again:\n{reason}");
        match task_followup::send_back(shared, &task, &text, item).await {
            // The machine is away. The message waits for it, so the user's word stands.
            Ok(()) | Err("delivery_unknown") => {}
            Err(code) => {
                // Where nobody asks again, the commit would be merged after all.
                if asks(shared, &task.root_thread) {
                    change_row(shared, &task.task_id, |row| {
                        row.attempt == task.attempt_id && row.returned.as_ref() == Some(returned) && row.returned.take().is_some()
                    });
                    shared.integrations.forget(&task.task_id);
                }
                return Err(if TASK_COMMAND_REJECTIONS.contains(&code) { code } else { "unavailable" });
            }
        }
    }
    shared.integrations.forget(&task.task_id);
    Ok(())
}

// ---------------------------------------------------------------------------
// Other machines
// ---------------------------------------------------------------------------

/// Commits that the other side probably has too: where the branch comes from, and what was fetched.
fn known_commits(dir: &Path, tip: &str) -> Vec<String> {
    let limit = format!("--max-count={}", MAX_KNOWN_COMMITS / 2);
    let own = line(dir, &["rev-list", &limit, tip, "--"]).unwrap_or_default();
    let remote = line(dir, &["for-each-ref", "--sort=-committerdate", "--count=64", "--format=%(objectname)", "refs/remotes"]).unwrap_or_default();
    let mut seen = HashSet::new();
    own.lines().chain(remote.lines()).filter(|id| seen.insert(id.to_owned())).map(str::to_owned).take(MAX_KNOWN_COMMITS).collect()
}

fn commit_list(value: &Value) -> Result<Vec<String>, Refusal> {
    let list: Vec<String> = serde_json::from_value(value.clone()).map_err(|_| "invalid")?;
    let is_valid = list.len() <= MAX_KNOWN_COMMITS && list.iter().all(|id| files::is_workspace_commit(id));
    is_valid.then_some(list).ok_or("invalid")
}

/// A private file for a bundle, which goes again at the end.
fn bundle_dir(shared: &EngineShared) -> Result<tempfile_dir::Dir, Refusal> {
    tempfile_dir::Dir::new(&shared.paths.home)
}

mod tempfile_dir {
    use std::path::{Path, PathBuf};

    pub(super) struct Dir(PathBuf);

    impl Dir {
        pub(super) fn new(home: &Path) -> Result<Self, &'static str> {
            let dir = home.join("integration").join(crate::service::uuid_v4());
            crate::service::create_private_dir(&home.join("integration")).map_err(|_| "unavailable")?;
            crate::service::create_private_dir(&dir).map_err(|_| "unavailable")?;
            Ok(Self(dir))
        }

        pub(super) fn file(&self) -> PathBuf {
            self.0.join("commits.bundle")
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

async fn pack(shared: &EngineShared, repository: PathBuf, tip: String, known: Vec<String>) -> Result<Vec<u8>, Refusal> {
    let dir = bundle_dir(shared)?;
    blocking(move || {
        pack_commits(&repository, &tip, &known, &dir.file())?;
        std::fs::read(dir.file()).map_err(|_| "unavailable")
    })
    .await
}

async fn unpack(shared: &EngineShared, repository: PathBuf, bundle: &Value, tip: String, reference: String) -> Result<(), Refusal> {
    let blob = serde_json::from_value(bundle.clone()).map_err(|_| "invalid")?;
    let bytes = fetch_blob(shared, &blob).await?;
    let dir = bundle_dir(shared)?;
    blocking(move || {
        std::fs::write(dir.file(), bytes).map_err(|_| "unavailable")?;
        unpack_commits(&repository, &dir.file(), &tip, &reference)
    })
    .await
}

pub(crate) fn kept_ref(task: &str) -> String {
    format!("refs/bosun/tasks/{}", &sha256_b64u(task)[..22])
}

fn base_ref(commit: &str) -> String {
    format!("refs/bosun/bases/{commit}")
}

/// The worktree has its own branch now.
pub(crate) fn base_used(shared: &EngineShared, project: &str, base: Option<&str>) {
    if let Some((project, base)) = shared.projects.resolve(project).zip(base.filter(|base| files::is_workspace_commit(base))) {
        let _ = files::git(Path::new(&project.path), &["update-ref", "-d", &base_ref(base)], GIT_TIMEOUT);
    }
}

pub(crate) fn is_supported_on(shared: &EngineShared, machine: &str) -> bool {
    machine == shared.identity.device
        || shared.peer_inventories.lock().unwrap().get(machine).is_some_and(|peer| peer.inventory["taskIntegration"] == true)
}

/// Asks the machines of finished subtasks where their work stands.
fn ask_machines(shared: &Arc<EngineShared>) {
    let Some(orch) = shared.current_orchestrator().filter(|_| !shared.is_stopping()) else { return };
    let rows: Vec<(String, Row)> = shared.task_store.load(task_store::INTEGRATION).unwrap_or_default();
    for (id, known) in rows {
        let Some(task) = orch.get_task(&id).filter(|task| task.attempt_id == known.attempt) else { continue };
        if task.target_machine == shared.identity.device || task.state != TaskState::Done || known.stage == Stage::Merged
            || !shared.threads.lock().unwrap().contains_key(&task.root_thread)
        {
            continue;
        }
        let at = Instant::now();
        {
            let mut asked = shared.integrations.asked.lock().unwrap();
            let last = asked.get(&id).filter(|last| last.attempt == task.attempt_id);
            if last.is_some_and(|last| !last.is_over()) {
                continue;
            }
            let failures = last.map_or(0, |last| last.failures);
            asked.insert(id.clone(), Asked { attempt: task.attempt_id.clone(), at, is_open: true, failures });
        }
        let shared = Arc::clone(shared);
        tokio::spawn(async move {
            let result = ask_commits(&shared, &task).await;
            {
                let mut asked = shared.integrations.asked.lock().unwrap();
                // The subtask got more work since, or a new attempt. The next answer counts.
                let Some(asked) = asked.get_mut(&id).filter(|asked| asked.is_open && asked.at == at) else { return };
                (asked.is_open, asked.at) = (false, Instant::now());
                match result {
                    Ok(_) => asked.failures = 0,
                    // The other machine was not asked, or did not answer.
                    Err("delivery_unknown" | "no_branch") => {}
                    Err(_) => asked.failures += 1,
                }
            }
            let facts = match result {
                Ok(facts) => Some(facts),
                Err(reason) => {
                    warn!(task = %id, reason, "another machine did not hand over its commits");
                    // Everything else can pass, like a machine that is away. The next question may also have a better answer.
                    if !matches!(reason, "rejected" | "missing_commits" | "invalid") {
                        return;
                    }
                    None
                }
            };
            let work = Arc::clone(&shared);
            let _ = tokio::task::spawn_blocking(move || {
                let _turn = work.integrations.turn.lock().unwrap();
                let refused = facts.is_none();
                change_row(&work, &id, |row| {
                    // Asked again while this waited for its turn.
                    let is_last = work.integrations.asked.lock().unwrap().get(&id).is_some_and(|asked| !asked.is_open);
                    let is_news = row.attempt == task.attempt_id && (row.remote != facts || row.refused != refused);
                    (row.remote, row.refused) = (facts, refused);
                    is_last && is_news
                });
            })
            .await;
            shared.integrations.poke();
        });
    }
}

/// Gets the state of a subtask's worktree on another machine, with the commits that are missing here.
async fn ask_commits(shared: &Arc<EngineShared>, task: &SubtaskRecord) -> Result<Facts, Refusal> {
    let (work, thread, id) = (Arc::clone(shared), task.root_thread.clone(), task.task_id.clone());
    let (dir, known) = blocking(move || {
        let parent = parent_tree(&work, &thread)?;
        let mut known = known_commits(&parent.dir, &parent.tip);
        // What came earlier is not sent again.
        if let Some(kept) = commit_of(&parent.dir, &kept_ref(&id)) {
            known.insert(0, kept);
            known.truncate(MAX_KNOWN_COMMITS);
        }
        Ok((parent.dir, known))
    })
    .await?;
    let body = json!({ "op": "task_commits", "task": task.task_id, "attempt": task.attempt_id, "known": known });
    let command = format!("cmd_task_commits_{}", crate::service::uuid_v4());
    let route = shared.thread_route(&task.root_thread);
    let answer = task_followup::ask_for(shared, route, &task.target_machine, &command, &body, COMMITS_TIMEOUT).await?;
    if answer["outcome"] != "accepted" {
        return Err("rejected");
    }
    let facts: Facts = serde_json::from_value(answer["worktree"].clone()).map_err(|_| "invalid")?;
    if !files::is_workspace_commit(&facts.head) {
        return Err("invalid");
    }
    if answer["bundle"].is_object() {
        unpack(shared, dir.clone(), &answer["bundle"], facts.head.clone(), kept_ref(&task.task_id)).await?;
    }
    let head = facts.head.clone();
    let is_here = blocking(move || Ok(commit_of(&dir, &head).is_some())).await?;
    if !facts.busy && !is_here {
        return Err("missing_commits");
    }
    Ok(facts)
}

/// Answers `task_commits` for a subtask that runs here.
async fn answer_commits(shared: &Arc<EngineShared>, sender: &str, body: &Value) -> Result<Map<String, Value>, Refusal> {
    let known = commit_list(&body["known"])?;
    let task = shared
        .current_orchestrator()
        .and_then(|orch| orch.get_task(body["task"].as_str()?))
        .filter(|task| task.source_machine == sender && task.target_machine == shared.identity.device)
        .ok_or("unknown_task")?;
    if body["attempt"] != task.attempt_id.as_str() {
        return Err("stale_attempt");
    }
    let dir = child_dir(shared, &task.child_thread);
    let is_own = dir.starts_with(shared.paths.home.join("worktrees"));
    if !is_own {
        return Err("no_worktree");
    }
    let (tree, listed) = (dir.clone(), known.clone());
    let (mut facts, is_known) = blocking(move || {
        let facts = facts_of(&tree).ok_or("unavailable")?;
        // The other side only has the head when it is one of its commits, or behind one of them.
        let is_known = listed.iter().any(|id| *id == facts.head || commit_of(&tree, id).is_some() && contains(&tree, id, &facts.head));
        Ok((facts, is_known))
    })
    .await?;
    facts.busy = is_busy(shared, &task.child_thread) || task.state != TaskState::Done;
    let mut reply = Map::from_iter([("worktree".to_owned(), json!(facts))]);
    if !facts.busy && !is_known {
        let bytes = pack(shared, dir, facts.head.clone(), known).await?;
        let blob = store_blob(shared, shared.thread_route(&task.child_thread), &bytes).await?;
        reply.insert("bundle".to_owned(), blob_json(&blob));
    }
    Ok(reply)
}

/// Whether the target is being asked or could not be reached, so that it need not be known yet which commit it is.
pub(crate) fn is_sending_base(shared: &EngineShared, d: &Delegation) -> bool {
    match shared.integrations.bases.lock().unwrap().get(&d.entry.attempt_id) {
        Some(Base::Asking) => true,
        Some(Base::RetryAt(at)) => Instant::now() < *at,
        _ => false,
    }
}

/// Whether the target has the commit that the attempt starts from. Asks and sends in the background.
pub(crate) fn base_is_there(shared: &EngineShared, d: &Delegation, base: &str) -> Result<bool, (Refusal, String)> {
    if d.base_sent.as_deref() == Some(base) {
        shared.integrations.bases.lock().unwrap().remove(&d.entry.attempt_id);
        return Ok(true);
    }
    let mut bases = shared.integrations.bases.lock().unwrap();
    if let Some(Base::Failed(code)) = bases.get(&d.entry.attempt_id) {
        let code = *code;
        bases.remove(&d.entry.attempt_id);
        return Err((code, "The commit it starts from could not be sent to the machine".to_owned()));
    }
    bases.insert(d.entry.attempt_id.clone(), Base::Asking);
    shared.integrations.wanted.lock().unwrap().push((d.entry.task_id.clone(), base.to_owned()));
    shared.integrations.poke();
    Ok(false)
}

fn send_bases(shared: &Arc<EngineShared>) {
    let wanted = std::mem::take(&mut *shared.integrations.wanted.lock().unwrap());
    for (task, base) in wanted {
        let Some(d) = task_queue::waiting(shared, &task) else { continue };
        let shared = Arc::clone(shared);
        tokio::spawn(async move {
            let state = match send_base(&shared, &d, &base).await {
                Ok(()) => {
                    task_queue::base_sent(&shared, &task, &d.entry.attempt_id, &base);
                    None
                }
                Err(code @ ("delivery_unknown" | "unavailable" | "package_unavailable" | "unknown_target")) => {
                    warn!(%task, code, "the start of a subtask is not on its machine yet");
                    Some(Base::RetryAt(Instant::now() + RECHECK))
                }
                Err(code) => Some(Base::Failed(code)),
            };
            {
                let mut bases = shared.integrations.bases.lock().unwrap();
                match state {
                    Some(state) => bases.insert(d.entry.attempt_id.clone(), state),
                    None => bases.remove(&d.entry.attempt_id),
                };
            }
            if let Some(orch) = shared.current_orchestrator() {
                orch.changed.notify_one();
            }
        });
    }
}

async fn send_base(shared: &Arc<EngineShared>, d: &Delegation, base: &str) -> Result<(), Refusal> {
    let route = shared.thread_route(&d.parent_thread);
    let (work, thread, tip) = (Arc::clone(shared), d.parent_thread.clone(), base.to_owned());
    let (dir, known) = blocking(move || {
        let dir = parent_tree(&work, &thread)?.dir;
        let known = known_commits(&dir, &tip);
        Ok((dir, known))
    })
    .await?;
    let ask = |more: Value| {
        let mut body = json!({ "op": "task_base", "project": d.entry.project_id, "commit": base });
        for (key, value) in more.as_object().into_iter().flatten() {
            body[key] = value.clone();
        }
        async move {
            let command = format!("cmd_task_base_{}", crate::service::uuid_v4());
            let answer = task_followup::ask_for(shared, route, &d.entry.target, &command, &body, COMMITS_TIMEOUT).await?;
            match answer["outcome"].as_str() {
                Some("accepted") => Ok(answer),
                _ if answer["reason"] == "unrelated_history" => Err("unrelated_history"),
                _ if answer["reason"] == "unavailable" => Err("unavailable"),
                _ => Err("base_refused"),
            }
        }
    };
    let answer = ask(json!({ "known": known })).await?;
    if answer["has"] == true {
        return Ok(());
    }
    let there = commit_list(&answer["known"])?;
    let bytes = pack(shared, dir, base.to_owned(), there).await?;
    let blob = store_blob(shared, route, &bytes).await?;
    let answer = ask(json!({ "bundle": blob_json(&blob) })).await?;
    if answer["has"] == true { Ok(()) } else { Err("base_refused") }
}

/// Answers `task_base`: which commits are here, or takes those that a subtask will start from. It only adds objects to
/// the project's repository. The subtask itself still needs this machine's policy.
async fn answer_base(shared: &Arc<EngineShared>, sender: &str, body: &Value) -> Result<Map<String, Value>, Refusal> {
    let id = body["project"].as_str().ok_or("invalid")?;
    {
        let config = shared.config.lock().unwrap();
        let is_allowed = config.task_policy_projects.as_ref().is_none_or(|allowed| allowed.iter().any(|project| project == id));
        let policy = crate::engine_dispatch::target_policy_for_source(&config, &shared.identity.device, sender);
        if policy == "reject" || !is_allowed || !config.allow_child_spawn.unwrap_or(true) {
            return Err("policy_rejected");
        }
    }
    let repository = PathBuf::from(shared.projects.resolve(id).ok_or("unknown_project")?.path);
    let commit = body["commit"].as_str().filter(|id| files::is_workspace_commit(id)).ok_or("invalid")?.to_owned();
    if body["bundle"].is_object() {
        unpack(shared, repository.clone(), &body["bundle"], commit.clone(), base_ref(&commit)).await?;
        return blocking(move || {
            // Two projects with the same name are not the same repository.
            if line(&repository, &["merge-base", "HEAD", &commit]).is_none() {
                let _ = files::git(&repository, &["update-ref", "-d", &base_ref(&commit)], GIT_TIMEOUT);
                return Err("unrelated_history");
            }
            Ok(Map::from_iter([("has".to_owned(), json!(true))]))
        })
        .await;
    }
    let asked = commit_list(&body["known"])?;
    blocking(move || {
        let has = commit_of(&repository, &commit).is_some();
        let known: Vec<String> = if has { Vec::new() } else { asked.into_iter().filter(|id| commit_of(&repository, id).is_some()).collect() };
        Ok(Map::from_iter([("has".to_owned(), json!(has)), ("known".to_owned(), json!(known))]))
    })
    .await
}

fn send_merged(shared: &EngineShared, task: &SubtaskRecord, head: &str) -> bool {
    let body = json!({ "op": "task_merged", "task": task.task_id, "attempt": task.attempt_id, "head": head });
    let command = format!("cmd_task_merged_{}_{}", task.attempt_id, &head[..12.min(head.len())]);
    let route = shared.thread_route(&task.root_thread);
    let sent = shared.send_peer_command_on(route, &task.target_machine, &command, &body, shared.checkpoint());
    if let Err(code) = sent {
        warn!(task = %task.task_id, code, "failed to tell another machine about a merge");
    }
    if let Ok(parent) = parent_tree(shared, &task.root_thread) {
        let _ = files::git(&parent.dir, &["update-ref", "-d", &kept_ref(&task.task_id)], GIT_TIMEOUT);
    }
    // A machine that left the account has nothing to clean up.
    matches!(sent, Ok(()) | Err("unknown_target"))
}

/// `task_commits`, `task_base` and `task_merged` from another machine of the account.
pub(crate) async fn answer_machine(shared: &Arc<EngineShared>, sender: &DeviceInfo, body: &Value) -> Result<Map<String, Value>, Refusal> {
    if sender.role != DeviceRole::Machine {
        return Err("invalid");
    }
    match body["op"].as_str() {
        Some("task_commits") => answer_commits(shared, &sender.device, body).await,
        Some("task_base") => answer_base(shared, &sender.device, body).await,
        _ => {
            let head = body["head"].as_str().filter(|id| files::is_workspace_commit(id)).ok_or("invalid")?.to_owned();
            let task = shared
                .current_orchestrator()
                .and_then(|orch| orch.get_task(body["task"].as_str()?))
                .filter(|task| task.source_machine == sender.device && body["attempt"] == task.attempt_id.as_str())
                .ok_or("unknown_task")?;
            let work = Arc::clone(shared);
            blocking(move || {
                crate::worktree_cleanup::merged_into_parent(&work, &task.child_thread, &head);
                Ok(Map::new())
            })
            .await
        }
    }
}
