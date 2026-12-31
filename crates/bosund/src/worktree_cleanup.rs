//! Keeps, offers and removes the worktrees that Bosun made for threads (protocol §5.11 and §8.4.1,
//! `apps/bosund/src/projects/workspaces.ts`). Nothing here deletes work that exists only in the worktree, unless the
//! user confirmed exactly that state.

use std::collections::{BTreeSet, HashMap};
use std::fs::{self, Metadata};
use std::io::ErrorKind;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::crypto::{b64u, canonical_bytes, sha256_parts};
use crate::engine::EngineShared;
use crate::files::{self, WorkspaceCleanupDelay, WorkspaceCommand};
use crate::identity_ext::is_thread_id;
use crate::protocol::RecordBody;
use crate::thread_move;

const INTERVAL: Duration = Duration::from_secs(5 * 60);
const DISCARD_TTL_MS: i64 = 10 * 60_000;
const GIT_TIMEOUT: Duration = Duration::from_secs(10);
const REMOVE_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_ATTACHED: usize = 32;
const ITEM: &str = "itm_workspace";
const CLEANED_ITEM: &str = "itm_worktree_cleaned";
const MISSING_ITEM: &str = "itm_worktree_missing";
const ATTACHMENT_ITEM: &str = "itm_workspace_attachment";

type Refusal = &'static str;

/// What this machine keeps about one worktree, beside the records of its thread.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Row {
    /// The branch that must contain the work before the worktree may go. Without one, the branch of the project's
    /// checkout counts, when it contains the base.
    base_ref: Option<String>,
    integration: Option<Integration>,
    discard: Option<Discard>,
    removal: Option<Removal>,
    /// Counts every change of the attached threads, so that no older discard binding fits again.
    roster: u64,
    attached: Vec<String>,
    editors: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Integration {
    head: String,
    at: i64,
    /// A merged pull request or a merge into the parent's branch proved it. That branch may be gone later.
    #[serde(default)]
    pr: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Discard {
    head: String,
    bind: String,
    expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Removal {
    head: String,
    bytes: u64,
    integrated: bool,
}

/// The worktrees in use for a moment, which no record shows.
#[derive(Default)]
pub(crate) struct Worktrees {
    /// One inspection or removal at a time.
    turn: Mutex<()>,
    removing: Mutex<HashMap<String, Option<String>>>,
    attaching: Mutex<Vec<String>>,
    pub(crate) checkouts: crate::pr_checkout::Checkouts,
}

pub(crate) struct Attaching<'a>(&'a Worktrees, String);

impl Drop for Attaching<'_> {
    fn drop(&mut self) {
        let mut attaching = self.0.attaching.lock().unwrap();
        if let Some(at) = attaching.iter().position(|id| *id == self.1) {
            attaching.swap_remove(at);
        }
    }
}

struct Removing<'a>(&'a Worktrees, &'a str);

impl Drop for Removing<'_> {
    fn drop(&mut self) {
        self.0.removing.lock().unwrap().remove(self.1);
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Policy<'a> {
    /// Only shows the state.
    View,
    Schedule,
    /// `clean_completed` skips what cannot go. `clean_now` says why.
    Completed,
    Now,
    Discard(&'a str),
}

impl Policy<'_> {
    fn explicit(self) -> bool {
        matches!(self, Self::Now | Self::Discard(_))
    }
}

/// The worktree of a thread, as its records describe it.
struct Target {
    id: String,
    path: PathBuf,
    checkout: PathBuf,
    base_commit: String,
    /// A subtask's worktree is never discarded with its work (§8.4.1).
    task: bool,
    active: bool,
    ended_at: Option<i64>,
    generation: String,
    pinned: bool,
    moved: bool,
}

struct Status {
    digest: String,
    modified: u64,
    untracked: u64,
}

impl Worktrees {
    /// Holds a managed worktree while a thread is attached to it.
    fn attach(&self, home: &Path, id: &str) -> Result<Attaching<'_>, Refusal> {
        let removing = self.removing.lock().unwrap();
        if is_thread_id(id) {
            let checkout = self.checkouts.holds(&home.join("worktrees").join(id));
            if checkout || removing.contains_key(id) || load(home, id).removal.is_some() {
                return Err("busy");
            }
            change(home, id, |row| {
                row.roster += 1;
                row.discard = None;
            })?;
        }
        self.attaching.lock().unwrap().push(id.to_owned());
        Ok(Attaching(self, id.to_owned()))
    }

    /// Whether the folder is a worktree on its way out.
    pub(crate) fn is_removing(&self, dir: &Path) -> bool {
        dir.file_name().and_then(|id| id.to_str()).is_some_and(|id| self.removing.lock().unwrap().contains_key(id))
    }

    fn removes(&self, project: &str) -> bool {
        self.removing.lock().unwrap().values().any(|p| p.as_deref() == Some(project))
    }
}

/// Commands that would let an agent work in the thread's folder.
pub(crate) fn starts_work(op: &str) -> bool {
    matches!(op, "send" | "queue_edit" | "artifact_reply" | "limit_resume" | "terminal_open")
}

/// Remembers, when the worktree is made, which branch its work belongs to.
pub(crate) fn record_base(home: &Path, id: &str, base_ref: Option<String>) -> Result<(), Refusal> {
    save(home, id, &Row { base_ref, ..Default::default() })
}

fn row_path(home: &Path, id: &str) -> PathBuf {
    home.join("worktree-cleanup").join(format!("{id}.json"))
}

fn load(home: &Path, id: &str) -> Row {
    let raw = fs::read(row_path(home, id)).unwrap_or_default();
    serde_json::from_slice(&raw).unwrap_or_default()
}

fn save(home: &Path, id: &str, row: &Row) -> Result<(), Refusal> {
    crate::service::create_private_dir(&home.join("worktree-cleanup")).map_err(|_| "unavailable")?;
    crate::prs::persist_private_json(&row_path(home, id), row).map_err(|_| "unavailable")
}

static ROWS: Mutex<()> = Mutex::new(());

/// An editor may open or close while Git reads the worktree, so every change starts from the file.
fn change(home: &Path, id: &str, edit: impl FnOnce(&mut Row)) -> Result<Row, Refusal> {
    let _rows = ROWS.lock().unwrap();
    let mut row = load(home, id);
    edit(&mut row);
    save(home, id, &row)?;
    Ok(row)
}

fn is_running(pid: u32) -> bool {
    // SAFETY: signal 0 only asks whether the process exists.
    let found = unsafe { libc::kill(pid as i32, 0) } == 0;
    found || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

/// The managed worktree that contains `path`, and whether `path` is the whole of it.
pub(crate) fn containing(home: &Path, path: &Path) -> Option<(String, bool)> {
    let root = fs::canonicalize(home.join("worktrees")).ok()?;
    let mut inside = path.strip_prefix(root).ok()?.components();
    let id = inside.next()?.as_os_str().to_str().filter(|id| is_thread_id(id))?;
    Some((id.to_owned(), inside.next().is_none()))
}

pub(crate) fn editor_opened(home: &Path, id: &str, pid: u32) -> Result<(), Refusal> {
    change(home, id, |row| {
        row.editors.retain(|pid| is_running(*pid));
        row.editors.push(pid);
    })
    .map(|_| ())
}

pub(crate) fn editor_closed(home: &Path, id: &str, pid: u32) {
    if row_path(home, id).exists() {
        let _ = change(home, id, |row| row.editors.retain(|known| *known != pid));
    }
}

fn editor_open(home: &Path, id: &str) -> bool {
    load(home, id).editors.iter().any(|pid| is_running(*pid))
}

impl EngineShared {
    pub(crate) fn attach_worktree(&self, id: &str) -> Result<Attaching<'_>, Refusal> {
        if self.attached_threads(id).1.len() >= MAX_ATTACHED {
            return Err("workspace_ineligible");
        }
        self.worktrees.attach(&self.paths.home, id)
    }

    /// Whether the project's worktrees are at work, so that the project must not be removed.
    pub(crate) fn project_worktrees_busy(&self, project: &str) -> bool {
        let own: Vec<String> = {
            let threads = self.threads.lock().unwrap();
            let own = threads.iter().filter(|(id, st)| {
                st.project_id.as_deref() == Some(project) && st.worktree_id.as_deref() == Some(id.as_str())
            });
            own.map(|(id, _)| id.clone()).collect()
        };
        let root = self.projects.resolve(project).and_then(|entry| fs::canonicalize(entry.path).ok());
        self.worktrees.removes(project)
            || self.worktrees.checkouts.uses(project)
            || root.is_some_and(|root| files::makes_worktree(&root))
            || own.iter().any(|id| editor_open(&self.paths.home, id))
    }

    /// Whether the folder a thread works in is being removed or is gone. The thread must not run elsewhere instead.
    pub(crate) fn worktree_is_gone(&self, thread: &str) -> bool {
        let Some((id, dir)) = self.threads.lock().unwrap().get(thread).and_then(|st| {
            let id = st.worktree_id.clone()?;
            let dir = st.workspace_root.clone().unwrap_or_else(|| st.cwd.clone());
            Some((id, dir))
        }) else {
            return false;
        };
        if self.worktrees.removing.lock().unwrap().contains_key(&id) {
            return true;
        }
        let dir = if is_thread_id(&id) { self.paths.home.join("worktrees").join(&id) } else { dir };
        // Only a missing entry in a folder that is there proves the loss, not an unmounted volume.
        let absent = fs::symlink_metadata(&dir).is_err_and(|err| err.kind() == ErrorKind::NotFound);
        absent && dir.parent().is_some_and(Path::is_dir)
    }

    /// Ends the waiting work of a thread whose worktree was removed outside Bosun, and says so once.
    pub(crate) fn settle_missing_worktree(&self, thread: &str) {
        let latest = |item: &str| -> Option<RecordBody> {
            serde_json::from_str(&self.events.latest_record_of_item(thread, item).ok()??).ok()
        };
        let cleaned = latest(ITEM).is_some_and(|record| record.data["state"] == "cleaned");
        if cleaned || !self.worktree_is_gone(thread) || thread_move::is_blocked(self, thread) {
            return;
        }
        if self.worktrees.removing.lock().unwrap().contains_key(thread) || latest(MISSING_ITEM).is_some() {
            return;
        }
        for queued in self.queue_store.list_pending(thread).map(|(_, items)| items).unwrap_or_default() {
            if self.queue_store.remove(thread, &queued.id).is_err() {
                continue;
            }
            let payload: Value = serde_json::from_str(&queued.payload_json).unwrap_or_default();
            if let Some(mut message) = payload["item"].as_str().and_then(latest) {
                message.status = "cancelled".into();
                message.ts = Utc::now().timestamp_millis();
                message.data["reason"] = json!("worktree_missing");
                let _ = self.emit_thread_record(thread, &message);
            }
        }
        if let Some(mut attachment) = latest(ATTACHMENT_ITEM) {
            attachment.data["state"] = json!("missing");
            self.write_worktree_record(thread, ATTACHMENT_ITEM, "workspace_attachment", attachment.data);
        }
        let data = json!({ "level": "error", "code": "worktree_missing", "text": "The isolated worktree is missing." });
        self.write_worktree_record(thread, MISSING_ITEM, "notice", data);
    }

    fn worktree_target(&self, id: &str) -> Option<Target> {
        let (project, task) = {
            let threads = self.threads.lock().unwrap();
            let st = threads.get(id).filter(|st| st.worktree_id.as_deref() == Some(id))?;
            let task = st.task_id.clone().filter(|_| st.parent_thread.is_some());
            (st.project_id.clone()?, task)
        };
        let project = self.projects.resolve(&project)?;
        let record = self.latest_workspace(id)?;
        let run: Option<RecordBody> = self
            .events
            .latest_record_of_kind(id, "run")
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str(&raw).ok());
        let attempt = task
            .as_ref()
            .and_then(|task| self.current_orchestrator()?.get_task(task))
            .filter(|task| task.child_thread == id);
        let settled = run.as_ref().filter(|run| crate::run_progress::is_terminal(&run.status));
        let ended_at = match &task {
            Some(_) => attempt.as_ref().filter(|a| a.state.is_terminal()).map(|a| a.updated_at),
            None => settled.map(|run| run.ts),
        };
        Some(Target {
            id: id.to_owned(),
            path: fs::canonicalize(self.paths.home.join("worktrees")).ok()?.join(id),
            checkout: fs::canonicalize(&project.path).ok()?,
            base_commit: record.data["baseCommit"].as_str()?.to_owned(),
            task: task.is_some(),
            active: self.worktree_in_use(id),
            ended_at,
            generation: run.map(|run| run.item).unwrap_or_default(),
            pinned: self.workspace_cleanup.lock().unwrap().pinned.contains(id),
            moved: thread_move::is_blocked(self, id),
        })
    }

    fn latest_workspace(&self, id: &str) -> Option<RecordBody> {
        serde_json::from_str(&self.events.latest_record_of_item(id, ITEM).ok()??).ok()
    }

    /// The owner, or another thread that works inside the worktree.
    fn worktree_in_use(&self, id: &str) -> bool {
        let dir = self.paths.home.join("worktrees").join(id);
        let inside: Vec<String> = {
            let threads = self.threads.lock().unwrap();
            threads.iter().filter(|(_, st)| st.worktree_id.as_deref() == Some(id) || st.cwd.starts_with(&dir)).map(|(id, _)| id.clone()).collect()
        };
        self.scratch_busy(id) || inside.iter().any(|thread| self.scratch_busy(thread))
    }

    fn attached_threads(&self, id: &str) -> (bool, Vec<String>) {
        let threads = self.threads.lock().unwrap();
        let mut attached: Vec<String> = threads
            .iter()
            .filter(|(thread, st)| *thread != id && st.worktree_id.as_deref() == Some(id))
            .map(|(thread, _)| thread.clone())
            .collect();
        attached.sort();
        let coming = self.worktrees.attaching.lock().unwrap().iter().any(|other| other == id);
        (coming || !attached.is_empty(), attached)
    }

    /// Whether this machine still belongs to its account. A removed machine changes nothing by itself.
    fn owns_worktrees(&self) -> bool {
        let list = self.account_list.lock().unwrap();
        list.as_ref().is_none_or(|list| list.require_active(&self.identity.device, None).is_ok())
    }

    fn publish_worktree(&self, id: &str, state: &str, clean_at: Option<i64>, more: Value) {
        let Some(latest) = self.latest_workspace(id) else { return };
        if !self.owns_worktrees() {
            return;
        }
        let mut data = Map::new();
        for key in ["id", "owner", "branch", "baseCommit"] {
            data.insert(key.into(), latest.data[key].clone());
        }
        if state != "cleaned" {
            for key in ["dirty", "unpushed"] {
                if let Some(value) = latest.data.get(key) {
                    data.insert(key.into(), value.clone());
                }
            }
        }
        data.insert("pinned".into(), json!(self.workspace_cleanup.lock().unwrap().pinned.contains(id)));
        data.insert("state".into(), json!(state));
        data.insert("cleanAt".into(), json!(clean_at));
        if let Value::Object(more) = more {
            data.extend(more);
        }
        let data = Value::Object(data);
        if data != latest.data {
            self.write_worktree_record(id, ITEM, "workspace", data);
        }
    }

    fn write_worktree_record(&self, thread: &str, item: &str, kind: &str, data: Value) {
        let record = RecordBody {
            item: item.to_owned(),
            kind: kind.to_owned(),
            run: None,
            ts: Utc::now().timestamp_millis(),
            status: "completed".to_owned(),
            data,
            native: None,
        };
        if let Err(err) = self.emit_thread_record(thread, &record) {
            tracing::warn!(%thread, error = %err, "failed to write a worktree record");
        }
    }

    fn inspect_worktree(&self, id: &str, policy: Policy) -> Result<(), Refusal> {
        let _turn = self.worktrees.turn.lock().unwrap();
        if !self.owns_worktrees() {
            return Err("denied");
        }
        let home = &self.paths.home;
        let owned = self.threads.lock().unwrap().get(id).is_some_and(|st| st.worktree_id.as_deref() == Some(id));
        if !owned {
            return Err("not_found");
        }
        let latest = self.latest_workspace(id).ok_or("not_found")?;
        if latest.data["state"] == "cleaned" {
            return if matches!(policy, Policy::Discard(_)) { Err("stale") } else { Ok(()) };
        }
        let target = self.worktree_target(id).ok_or("unavailable")?;
        if self.worktrees.checkouts.holds(&target.path) {
            return Err("busy");
        }
        let row = load(home, id);
        if fs::symlink_metadata(&target.path).is_err_and(|err| err.kind() == ErrorKind::NotFound) {
            // The daemon stopped between the removal and its record.
            return match row.removal {
                Some(removal) => self.finish_removal(&target, &removal),
                None if policy.explicit() => Err("not_found"),
                None => Ok(()),
            };
        }

        let (held, attached) = self.attached_threads(id);
        let mut row = change(home, id, |row| {
            // What a stopped removal left behind is judged again.
            row.removal = None;
            if row.attached != attached {
                row.roster += 1;
                row.attached = attached.clone();
            }
            if held {
                row.discard = None;
            }
        })?;
        if held {
            let mut more = json!({ "held": true });
            if !attached.is_empty() {
                more["attached"] = json!(attached.iter().take(MAX_ATTACHED).collect::<Vec<_>>());
            }
            if let Some(bytes) = latest.data.get("bytes") {
                more["bytes"] = bytes.clone();
            }
            self.publish_worktree(id, "kept", None, more);
            return if policy.explicit() { Err("workspace_ineligible") } else { Ok(()) };
        }

        let keep = |bytes: Option<u64>, blockers: BTreeSet<&str>| {
            change(home, id, |row| row.discard = None)?;
            let mut more = json!({ "cleanupBlockers": blockers });
            if let Some(bytes) = bytes {
                more["bytes"] = json!(bytes);
            }
            self.publish_worktree(id, "kept", None, more);
            if policy.explicit() { Err("workspace_ineligible") } else { Ok(()) }
        };
        let unverified = || BTreeSet::from(["unverified"]);
        let trees = files::parse_git_worktrees_porcelain(&target.checkout)?;
        let branch = format!("refs/heads/bosun/{id}");
        let tree = trees.iter().skip(1).find(|tree| fs::canonicalize(&tree.path).ok().as_ref() == Some(&target.path));
        let Some(tree) = tree.filter(|tree| {
            let own_branch = tree.branch.as_deref() == Some(branch.as_str()) || target.task && tree.branch.is_none();
            !tree.locked && own_branch && fs::canonicalize(&target.path).is_ok_and(|path| path == target.path)
        }) else {
            return if target.task { keep(None, unverified()) } else { Err("conflict") };
        };
        let bytes = allocated_bytes(&target.path);
        if target.active || target.ended_at.is_none() {
            if target.task && !target.active {
                return keep(bytes, unverified());
            }
            change(home, id, |row| row.discard = None)?;
            self.publish_worktree(id, "active", None, bytes.map_or(Value::Null, |bytes| json!({ "bytes": bytes })));
            let reason = if target.active { "busy" } else { "workspace_ineligible" };
            return if policy.explicit() { Err(reason) } else { Ok(()) };
        }
        let ended_at = target.ended_at.unwrap_or_default();
        let head = commit(&target.path, "HEAD").filter(|head| *head == tree.head).ok_or("stale")?;
        row.integration = self.integration(&target, &row, &head);
        let integration = row.integration.clone();
        change(home, id, |row| row.integration = integration)?;
        if target.task {
            let mut blockers = task_blockers(&target.path, &target.checkout, tree.branch.is_none(), &head, &branch);
            if row.integration.is_none() || bytes.is_none() {
                blockers.insert("unverified");
            }
            if !blockers.is_empty() {
                return keep(bytes, blockers);
            }
        }
        let bytes = bytes.ok_or("unavailable")?;
        let status = status(&target.path)?;
        let visible = files::index_is_visible(&target.path);
        let eligible = visible && row.integration.is_some() && status.modified + status.untracked == 0;
        if target.task && !eligible {
            let changed = status.modified + status.untracked > 0;
            return keep(Some(bytes), BTreeSet::from([if changed { "changes" } else { "unverified" }]));
        }

        let after = self.workspace_cleanup.lock().unwrap().after;
        let clean_at = after
            .duration_ms()
            .filter(|_| eligible && !target.pinned)
            .map(|delay| ended_at.max(row.integration.as_ref().map_or(0, |i| i.at)) + delay as i64);
        let now = Utc::now().timestamp_millis();
        let bind = |expires_at: i64| self.discard_bind(&target, &row, &head, &status.digest, expires_at);
        let current = row.discard.clone().filter(|d| d.expires_at > now && d.bind == bind(d.expires_at));
        if let Policy::Discard(wanted) = policy {
            if !visible || current.as_ref().is_none_or(|current| current.bind != wanted) {
                return Err("bind_mismatch");
            }
        }
        let discard = if target.task { None } else { current }.or_else(|| {
            let expires_at = now + DISCARD_TTL_MS;
            let discard = Discard { head: head.clone(), bind: bind(expires_at), expires_at };
            (visible && !target.task).then_some(discard)
        });
        change(home, id, |row| row.discard = discard.clone())?;
        let mut more = json!({ "bytes": bytes });
        if let Some(discard) = &discard {
            more["head"] = json!(discard.head);
            more["statusSummary"] = json!({ "modified": status.modified, "untracked": status.untracked });
            more["discardBind"] = json!(discard.bind);
            more["discardExpiresAt"] = json!(discard.expires_at);
        }
        let shown = if eligible && !target.pinned { "eligible" } else { "kept" };
        self.publish_worktree(id, shown, clean_at, more);

        let remove = match policy {
            Policy::View => false,
            Policy::Schedule => clean_at.is_some_and(|at| at <= now),
            Policy::Completed => eligible && !target.pinned,
            Policy::Now if !eligible => return Err("workspace_ineligible"),
            Policy::Now | Policy::Discard(_) if target.pinned => return Err("busy"),
            Policy::Now | Policy::Discard(_) => true,
        };
        if !remove {
            return Ok(());
        }
        let discarded = matches!(policy, Policy::Discard(_));
        match self.remove_worktree(&target, &head, &status.digest, bytes, discarded, eligible) {
            Err("busy") if !policy.explicit() => Ok(()),
            result => result,
        }
    }

    fn remove_worktree(
        &self,
        target: &Target,
        head: &str,
        digest: &str,
        bytes: u64,
        discard: bool,
        integrated: bool,
    ) -> Result<(), Refusal> {
        let id = target.id.as_str();
        let project = self.threads.lock().unwrap().get(id).and_then(|st| st.project_id.clone());
        self.worktrees.removing.lock().unwrap().insert(id.to_owned(), project);
        let _removing = Removing(&self.worktrees, id);
        // From here on no turn starts and no thread attaches.
        let checkout = self.worktrees.checkouts.holds(&target.path);
        if checkout || self.worktree_in_use(id) || self.attached_threads(id).0 || editor_open(&self.paths.home, id) {
            return Err("busy");
        }
        let runtime = tokio::runtime::Handle::current();
        runtime.block_on(async {
            if let Some((adapter, _)) = self.supervisor.get_adapter(id).await {
                let _ = adapter.shutdown().await;
            }
        });
        // The agent had a last chance to write.
        if commit(&target.path, "HEAD").as_deref() != Some(head) || status(&target.path)?.digest != digest {
            return Err("stale");
        }
        let removal = Removal { head: head.to_owned(), bytes, integrated };
        change(&self.paths.home, id, |row| row.removal = Some(removal.clone()))?;
        let path = target.path.to_str().ok_or("unavailable")?;
        let force: &[&str] = if discard { &["--force"] } else { &[] };
        let args = [&["worktree", "remove"], force, &["--", path]].concat();
        let removed = files::git(&target.checkout, &args, REMOVE_TIMEOUT);
        if !matches!(removed, Some((0, _))) || target.path.exists() {
            return Err("unavailable");
        }
        self.finish_removal(target, &removal)
    }

    /// The branch goes only when its commits are elsewhere.
    fn finish_removal(&self, target: &Target, removal: &Removal) -> Result<(), Refusal> {
        let id = target.id.as_str();
        let _ = files::git(&target.checkout, &["worktree", "prune"], GIT_TIMEOUT);
        let branch = format!("refs/heads/bosun/{id}");
        let trees = files::parse_git_worktrees_porcelain(&target.checkout)?;
        if removal.integrated && !trees.iter().any(|tree| tree.branch.as_deref() == Some(branch.as_str())) {
            // A branch that moved since the inspection stays.
            let _ = files::git(&target.checkout, &["update-ref", "-d", &branch, &removal.head], GIT_TIMEOUT);
        }
        if self.events.latest_record_of_item(id, CLEANED_ITEM).ok().flatten().is_none() {
            let data = json!({ "code": "worktree_cleaned", "workspace": id, "freedBytes": removal.bytes });
            self.write_worktree_record(id, CLEANED_ITEM, "notice", data);
        }
        {
            let mut config = self.workspace_cleanup.lock().unwrap();
            if config.pinned.remove(id) {
                config.save(&self.paths.home)?;
            }
        }
        self.publish_worktree(id, "cleaned", None, json!({ "bytes": 0 }));
        let _ = fs::remove_file(row_path(&self.paths.home, id));
        Ok(())
    }

    /// Evidence that the work is in the branch it belongs to, and since when.
    fn integration(&self, target: &Target, row: &Row, head: &str) -> Option<Integration> {
        let known = row.integration.clone().filter(|known| known.head == head);
        if target.moved {
            // The machine the thread moved to has the rest of its work.
            let at = known.map_or_else(|| Utc::now().timestamp_millis(), |known| known.at);
            return thread_move::keeps_worktree(self, &target.id, false)
                .is_none()
                .then(|| Integration { head: head.to_owned(), at, pr: false });
        }
        let unchanged = head == target.base_commit;
        if target.task && unchanged {
            return Some(Integration { head: head.to_owned(), at: target.ended_at?, pr: false });
        }
        if known.as_ref().is_some_and(|known| known.pr) {
            return known;
        }
        let base_ref = match &row.base_ref {
            Some(base_ref) => base_ref.clone(),
            None => checked_out_branch_with(&target.checkout, &target.base_commit)?,
        };
        let merged = commit(&target.checkout, &base_ref)
            .is_some_and(|base| exit(&target.checkout, &["merge-base", "--is-ancestor", head, &base]) == Some(0));
        if merged {
            let since = if unchanged { target.ended_at } else { None };
            let at = known.map(|known| known.at).or(since).unwrap_or_else(|| Utc::now().timestamp_millis());
            return Some(Integration { head: head.to_owned(), at, pr: false });
        }
        let (repo, base) = pull_request_target(&target.checkout, &base_ref)?;
        let branch = format!("bosun/{}", target.id);
        let lookup = crate::prs::merged_pull_request(&target.checkout, &repo, &branch, head, &base);
        let at = tokio::runtime::Handle::current().block_on(lookup)?;
        Some(Integration { head: head.to_owned(), at, pr: true })
    }

    fn discard_bind(&self, target: &Target, row: &Row, head: &str, digest: &str, expires_at: i64) -> String {
        let version = if row.roster == 0 { "v0" } else { "v1" };
        let mut scope = vec![
            json!(format!("bosun/workspace-discard/{version}")),
            json!(self.identity.device),
            json!(target.id),
            json!(head),
            json!(digest),
            json!(target.generation),
            json!(expires_at),
        ];
        if row.roster > 0 {
            scope.push(json!(row.roster.to_string()));
        }
        b64u(&sha256_parts(&[&canonical_bytes(&scope).unwrap_or_default()]))
    }

    fn owned_worktrees(&self) -> Vec<String> {
        let threads = self.threads.lock().unwrap();
        let owned = threads.iter().filter(|(id, st)| st.worktree_id.as_deref() == Some(id.as_str()));
        owned.map(|(id, _)| id.clone()).collect()
    }

    fn inspect_worktrees(&self, policy: Policy) {
        for id in self.owned_worktrees() {
            if let Err(reason) = self.inspect_worktree(&id, policy) {
                tracing::debug!(thread = %id, reason, "worktree inspection deferred");
            }
        }
    }

    /// `workspace_action`, for the closed set of actions a client may send.
    pub(crate) async fn apply_worktree_command(self: &Arc<Self>, body: &Value) -> Result<(), Refusal> {
        let command = files::parse_workspace_command(body)?;
        let (shared, body) = (Arc::clone(self), body.clone());
        let work = move || {
            let act = |id: &str, policy: Policy| {
                if let Some(reason) = thread_move::keeps_worktree(&shared, id, matches!(policy, Policy::Discard(_))) {
                    return Err(reason);
                }
                shared.inspect_worktree(id, policy)
            };
            match &command {
                WorkspaceCommand::CleanupSettings { .. } => Err("invalid"),
                WorkspaceCommand::Pin { workspace } | WorkspaceCommand::Unpin { workspace } => {
                    if !shared.owned_worktrees().contains(workspace) {
                        return Err("not_found");
                    }
                    let latest = shared.latest_workspace(workspace).ok_or("not_found")?;
                    if latest.data["state"] == "cleaned" {
                        return Err("stale");
                    }
                    {
                        let mut config = shared.workspace_cleanup.lock().unwrap();
                        files::apply_workspace_action(&body, &shared.projects)?;
                        *config = files::WorkspaceCleanupConfig::load(&shared.paths.home);
                    }
                    let bytes = latest.data.get("bytes").map_or(Value::Null, |bytes| json!({ "bytes": bytes }));
                    let state = latest.data["state"].as_str().filter(|s| *s != "eligible").unwrap_or("kept");
                    shared.publish_worktree(workspace, state, None, bytes);
                    let _ = shared.inspect_worktree(workspace, Policy::View);
                    Ok(())
                }
                WorkspaceCommand::CleanNow { workspace } => act(workspace, Policy::Now),
                WorkspaceCommand::Discard { workspace, discard_bind } => act(workspace, Policy::Discard(discard_bind)),
                WorkspaceCommand::CleanCompleted => {
                    shared.inspect_worktrees(Policy::Completed);
                    Ok(())
                }
            }
        };
        let result = tokio::task::spawn_blocking(work).await.unwrap_or(Err("internal_error"));
        self.refresh_worktrees_bytes_async();
        result
    }
}

/// The commits of a subtask are in its parent's branch, so its worktree may go like any other finished one.
pub(crate) fn merged_into_parent(shared: &EngineShared, id: &str, head: &str) {
    // An inspection that runs now would write back what it read before.
    let _turn = shared.worktrees.turn.lock().unwrap();
    let integration = Integration { head: head.to_owned(), at: Utc::now().timestamp_millis(), pr: true };
    if let Err(reason) = change(&shared.paths.home, id, |row| row.integration = Some(integration)) {
        tracing::warn!(thread = %id, reason, "failed to note a merged subtask");
    }
}

/// Shows the state of a thread's worktree after a turn.
pub(crate) async fn observe(shared: &Arc<EngineShared>, thread: &str) {
    if !shared.owned_worktrees().iter().any(|id| id == thread) {
        return;
    }
    let (shared, thread) = (Arc::clone(shared), thread.to_owned());
    let _ = tokio::task::spawn_blocking(move || shared.inspect_worktree(&thread, Policy::View)).await;
}

/// Shows new deadlines after a change of the setting. The change itself removes nothing.
pub(crate) fn settings_changed(shared: &Arc<EngineShared>) {
    let shared = Arc::clone(shared);
    tokio::task::spawn_blocking(move || shared.inspect_worktrees(Policy::View));
}

pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let weak = Arc::downgrade(shared);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(INTERVAL).await;
            let Some(shared) = weak.upgrade() else { return };
            let off = shared.workspace_cleanup.lock().unwrap().after == WorkspaceCleanupDelay::Off;
            let policy = if off { Policy::View } else { Policy::Schedule };
            let _ = tokio::task::spawn_blocking(move || {
                let bound: Vec<String> = {
                    let threads = shared.threads.lock().unwrap();
                    threads.iter().filter(|(_, st)| st.worktree_id.is_some()).map(|(id, _)| id.clone()).collect()
                };
                bound.iter().for_each(|thread| shared.settle_missing_worktree(thread));
                shared.inspect_worktrees(policy);
                shared.refresh_worktrees_bytes_async();
            })
            .await;
        }
    });
}

fn exit(dir: &Path, args: &[&str]) -> Option<i32> {
    files::git(dir, args, GIT_TIMEOUT).map(|(code, _)| code)
}

fn line(dir: &Path, args: &[&str]) -> Option<String> {
    let (code, out) = files::git(dir, args, GIT_TIMEOUT)?;
    let text = String::from_utf8(out).ok()?;
    (code == 0).then(|| text.trim().to_owned()).filter(|text| !text.is_empty())
}

fn commit(dir: &Path, revision: &str) -> Option<String> {
    line(dir, &["rev-parse", "--verify", "--end-of-options", &format!("{revision}^{{commit}}")])
}

fn checked_out_branch_with(checkout: &Path, commit: &str) -> Option<String> {
    let branch = line(checkout, &["symbolic-ref", "--quiet", "HEAD"])?;
    (exit(checkout, &["merge-base", "--is-ancestor", commit, &branch]) == Some(0)).then_some(branch)
}

/// The GitHub repository and branch that a pull request of the worktree would go to.
fn pull_request_target(checkout: &Path, base_ref: &str) -> Option<(String, String)> {
    let (remote, base) = if let Some(base) = base_ref.strip_prefix("refs/heads/") {
        let remote = line(checkout, &["config", "--get", &format!("branch.{base}.remote")]);
        (remote.unwrap_or_else(|| "origin".into()), base.to_owned())
    } else {
        let tracking = base_ref.strip_prefix("refs/remotes/")?;
        let remotes = line(checkout, &["remote"])?;
        let own = remotes.lines().filter(|r| tracking.strip_prefix(r).is_some_and(|rest| rest.starts_with('/')));
        let remote = own.max_by_key(|remote| remote.len())?;
        (remote.to_owned(), tracking[remote.len() + 1..].to_owned())
    };
    let remote = if remote == "." { "origin" } else { &remote };
    let url = line(checkout, &["remote", "get-url", "--", remote])?;
    Some((crate::prs::parse_github_remote(&url)?, base))
}

/// Resolves the base of a new worktree once: the commit, and the branch it came from (§5.11).
pub(crate) fn resolve_base(root: &Path, requested: Option<&str>) -> Result<(String, Option<String>), Refusal> {
    let peel = |revision: &str| commit(root, revision).filter(|c| files::is_workspace_commit(c)).ok_or("invalid_base");
    let Some(requested) = requested.filter(|base| *base != "HEAD") else {
        let branch = line(root, &["symbolic-ref", "--quiet", "HEAD"]);
        return Ok((peel(branch.as_deref().unwrap_or("HEAD"))?, branch));
    };
    let id = requested.to_ascii_lowercase();
    if files::is_workspace_commit(&id) {
        // An object id is never a ref name or an abbreviation.
        let object = line(root, &["rev-parse", "--verify", "--end-of-options", &format!("{id}^{{object}}")]);
        if object.as_deref() != Some(id.as_str()) {
            return Err("invalid_base");
        }
        return Ok((peel(&id)?, None));
    }
    if requested.starts_with(['-', '/']) || requested.contains('\0') || requested.is_empty() {
        return Err("invalid_base");
    }
    let candidate = if requested.starts_with("refs/") { requested.to_owned() } else { format!("refs/heads/{requested}") };
    if exit(root, &["check-ref-format", &candidate]) != Some(0) {
        return Err("invalid_base");
    }
    let full = line(root, &["rev-parse", "--verify", "--symbolic-full-name", "--end-of-options", requested])
        .filter(|full| full.starts_with("refs/"))
        .ok_or("invalid_base")?;
    Ok((peel(&full)?, Some(full)))
}

/// Git's view of the changes, with the content of every changed file.
fn status(root: &Path) -> Result<Status, Refusal> {
    let read = || {
        let args = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"];
        let (code, out) = files::git(root, &args, GIT_TIMEOUT).ok_or("unavailable")?;
        String::from_utf8(out).ok().filter(|_| code == 0).ok_or("unavailable")
    };
    let raw = read()?;
    let (mut modified, mut untracked) = (0, 0);
    let mut hash = Sha256::new();
    let mut entries = raw.split_terminator('\0');
    while let Some(entry) = entries.next() {
        let (code, path) = entry.split_at_checked(3).ok_or("unavailable")?;
        if code == "?? " {
            untracked += 1;
        } else {
            modified += 1;
        }
        hash.update(format!("{}\0{entry}\0", entry.len()));
        fingerprint(root, &root.join(path), &mut hash)?;
        let mut paths = vec![path];
        if code.contains(['R', 'C']) {
            let original = entries.next().ok_or("unavailable")?;
            hash.update(format!("{}\0{original}\0", original.len()));
            paths.push(original);
        }
        let args = [&["--literal-pathspecs", "ls-files", "--stage", "-z", "--"], paths.as_slice()].concat();
        let (0, staged) = files::git(root, &args, GIT_TIMEOUT).ok_or("unavailable")? else { return Err("unavailable") };
        hash.update(staged);
    }
    if read()? != raw {
        return Err("stale");
    }
    Ok(Status { digest: b64u(&hash.finalize()), modified, untracked })
}

fn fingerprint(root: &Path, path: &Path, hash: &mut Sha256) -> Result<(), Refusal> {
    let gone = |err: &std::io::Error| matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory);
    // Never through a link that replaced a folder.
    match fs::canonicalize(path.parent().unwrap_or(root)) {
        Ok(parent) if parent.starts_with(root) => {}
        Err(err) if gone(&err) => return Ok(()),
        _ => return Err("unavailable"),
    }
    let info = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(err) if gone(&err) => return Ok(()),
        Err(_) => return Err("unavailable"),
    };
    hash.update(info.mode().to_le_bytes());
    if info.is_symlink() {
        hash.update(fs::read_link(path).map_err(|_| "unavailable")?.as_os_str().as_bytes());
    } else if info.is_dir() {
        let mut entries = fs::read_dir(path)
            .and_then(|dir| dir.map(|entry| entry.map(|entry| entry.path())).collect::<Result<Vec<_>, _>>())
            .map_err(|_| "unavailable")?;
        entries.sort();
        for entry in entries {
            hash.update(entry.file_name().unwrap_or_default().as_bytes());
            hash.update([0]);
            fingerprint(root, &entry, hash)?;
        }
    } else if info.is_file() {
        let mut content = Sha256::new();
        let copied = fs::File::open(path).and_then(|mut file| std::io::copy(&mut file, &mut content));
        copied.map_err(|_| "unavailable")?;
        let seen = |info: &Metadata| (info.dev(), info.ino(), info.size(), info.mtime_nsec(), info.ctime_nsec());
        if fs::symlink_metadata(path).map_or(true, |now| seen(&now) != seen(&info)) {
            return Err("stale");
        }
        hash.update(content.finalize());
    } else {
        return Err("unavailable");
    }
    Ok(())
}

/// Why a subtask's worktree needs its user (§8.4.1).
fn task_blockers(dir: &Path, checkout: &Path, detached: bool, head: &str, own: &str) -> BTreeSet<&'static str> {
    let mut blockers = BTreeSet::new();
    let args = ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"];
    match files::git(dir, &args, GIT_TIMEOUT) {
        Some((0, out)) if out.is_empty() => {}
        Some((0, _)) => drop(blockers.insert("changes")),
        _ => drop(blockers.insert("unverified")),
    }
    if !files::index_is_visible(dir) {
        blockers.insert("unverified");
    }
    match exit(dir, &["show-ref", "--verify", "--quiet", "--", "refs/stash"]) {
        Some(0) => drop(blockers.insert("stash")),
        Some(1) => {
            // Git also reports a damaged ref as missing.
            let common = line(checkout, &["rev-parse", "--path-format=absolute", "--git-common-dir"]);
            let stash = common.map(|common| Path::new(&common).join("refs/stash"));
            if !stash.is_some_and(|stash| fs::symlink_metadata(stash).is_err_and(|e| e.kind() == ErrorKind::NotFound)) {
                blockers.insert("unverified");
            }
        }
        _ => drop(blockers.insert("unverified")),
    }
    if detached {
        let contains = format!("--contains={head}");
        let refs = files::git(dir, &["for-each-ref", &contains, "--count=2", "--format=%(refname)"], GIT_TIMEOUT);
        let Some((0, refs)) = refs else {
            blockers.insert("unverified");
            return blockers;
        };
        // The worktree's own branch goes with it when it is at the same commit.
        let own = (commit(dir, own).as_deref() == Some(head)).then_some(own);
        if !String::from_utf8_lossy(&refs).lines().any(|name| Some(name) != own) {
            blockers.insert("detached_commits");
        }
    }
    blockers
}

/// The disk space that goes free with the folder: files with other hard links stay.
fn allocated_bytes(path: &Path) -> Option<u64> {
    fn visit(path: &Path, info: &Metadata, device: u64) -> Option<u64> {
        if info.dev() != device {
            return None;
        }
        if !info.is_dir() {
            return Some(if info.nlink() == 1 { info.blocks() * 512 } else { 0 });
        }
        let mut bytes = info.blocks() * 512;
        for entry in fs::read_dir(path).ok()? {
            let child = entry.ok()?.path();
            bytes += visit(&child, &fs::symlink_metadata(&child).ok()?, device)?;
        }
        Some(bytes)
    }
    let info = fs::symlink_metadata(path).ok()?;
    visit(path, &info, info.dev())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::artifacts::tests::{start_quiet_daemon, thread_in};
    use crate::engine::RunningDaemon;

    fn git(dir: &Path, args: &[&str]) {
        let config = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
        let status = std::process::Command::new("git").args(config).args(args).current_dir(dir).status().unwrap();
        assert!(status.success(), "{args:?}");
    }

    struct Fixture {
        temp: tempfile::TempDir,
        daemon: RunningDaemon,
        project: String,
        thread: &'static str,
        dir: PathBuf,
    }

    impl Fixture {
        /// A thread with its own worktree, whose last turn ended at `ended_at`.
        async fn new(ended_at: i64) -> Self {
            let temp = tempfile::tempdir().unwrap();
            let repo = temp.path().join("app");
            fs::create_dir(&repo).unwrap();
            git(&repo, &["init", "-q", "-b", "main"]);
            fs::write(repo.join("file"), "one\n").unwrap();
            git(&repo, &["add", "-A"]);
            git(&repo, &["commit", "-q", "-m", "first"]);
            let daemon = start_quiet_daemon(&temp.path().join("home")).await;
            let project = daemon.projects.add_path(&repo, None).unwrap().0.id;
            let thread = thread_in(&daemon, &project);
            let create = json!({ "op": "workspace_action", "action": "create", "project": project, "thread": thread });
            let made = files::apply_workspace_action(&create, &daemon.projects).unwrap();
            let dir = PathBuf::from(made["path"].as_str().unwrap());
            {
                let mut threads = daemon.shared.threads.lock().unwrap();
                let st = threads.get_mut(thread).unwrap();
                (st.cwd, st.workspace_root) = (dir.clone(), Some(dir.clone()));
                (st.worktree_id, st.task_id) = (Some(thread.to_owned()), None);
            }
            let write = |item: &str, kind: &str, data: Value| {
                let record = RecordBody {
                    item: item.into(), kind: kind.into(), run: None, ts: ended_at, status: "completed".into(), data, native: None,
                };
                daemon.shared.emit_thread_record(thread, &record).unwrap();
            };
            write(ITEM, "workspace", json!({
                "id": thread, "owner": daemon.identity.device, "branch": made["branch"], "baseCommit": made["baseCommit"],
                "pinned": false, "state": "active", "cleanAt": null,
            }));
            write("run_1", "run", json!({}));
            Self { temp, daemon, project, thread, dir }
        }

        async fn inspect(&self, policy: Policy<'static>) -> Result<(), Refusal> {
            let (shared, thread) = (Arc::clone(&self.daemon.shared), self.thread);
            tokio::task::spawn_blocking(move || shared.inspect_worktree(thread, policy)).await.unwrap()
        }

        async fn act(&self, action: &str) -> Result<(), Refusal> {
            let mut body = json!({ "op": "workspace_action", "action": action });
            if action != "clean_completed" {
                body["workspace"] = json!(self.thread);
            }
            self.daemon.shared.apply_worktree_command(&body).await
        }

        async fn discard(&self, bind: &str) -> Result<(), Refusal> {
            let body = json!({ "op": "workspace_action", "action": "discard", "workspace": self.thread, "discardBind": bind });
            self.daemon.shared.apply_worktree_command(&body).await
        }

        fn shown(&self) -> Value {
            self.daemon.shared.latest_workspace(self.thread).unwrap().data
        }

        fn repo(&self) -> PathBuf {
            self.temp.path().join("app")
        }

        fn branch_exists(&self) -> bool {
            commit(&self.repo(), &format!("refs/heads/bosun/{}", self.thread)).is_some()
        }
    }

    #[tokio::test]
    async fn finished_work_goes_after_the_delay_and_only_once() {
        let now = Utc::now().timestamp_millis();
        let fx = Fixture::new(now - 60 * 60_000).await;
        fx.inspect(Policy::Schedule).await.unwrap();
        let shown = fx.shown();
        assert_eq!((&shown["state"], &shown["cleanAt"]), (&json!("eligible"), &json!(now + 60 * 60_000)));
        assert!(fx.dir.exists() && shown["bytes"].as_u64().unwrap() > 0);

        fx.act("pin").await.unwrap();
        assert_eq!((&fx.shown()["state"], &fx.shown()["cleanAt"]), (&json!("kept"), &Value::Null));
        assert_eq!(fx.act("clean_now").await, Err("busy"));
        fx.act("clean_completed").await.unwrap();
        fx.act("unpin").await.unwrap();
        fx.daemon.shared.workspace_cleanup.lock().unwrap().after = WorkspaceCleanupDelay::Off;
        fx.inspect(Policy::Schedule).await.unwrap();
        assert!(fx.dir.exists());

        fx.daemon.shared.workspace_cleanup.lock().unwrap().after = WorkspaceCleanupDelay::OneHour;
        assert!(!fx.daemon.shared.worktree_is_gone(fx.thread));
        fx.inspect(Policy::Schedule).await.unwrap();
        assert!(!fx.dir.exists() && !fx.branch_exists());
        assert_eq!((&fx.shown()["state"], &fx.shown()["bytes"]), (&json!("cleaned"), &json!(0)));
        let notice = fx.daemon.events.latest_record_of_item(fx.thread, CLEANED_ITEM).unwrap().unwrap();
        let notice: RecordBody = serde_json::from_str(&notice).unwrap();
        assert_eq!((notice.kind.as_str(), &notice.data["code"]), ("notice", &json!("worktree_cleaned")));
        assert!(notice.data["freedBytes"].as_u64().unwrap() > 0);
        // An agent must not go on in the project's own checkout.
        assert!(fx.daemon.shared.worktree_is_gone(fx.thread));
        let head = fx.daemon.events.head(fx.thread).unwrap().unwrap().seq;
        fx.inspect(Policy::Schedule).await.unwrap();
        assert_eq!(fx.daemon.events.head(fx.thread).unwrap().unwrap().seq, head);
        assert_eq!(fx.act("pin").await, Err("stale"));
        fx.daemon.shutdown().await;
    }

    #[tokio::test]
    async fn unmerged_work_goes_only_as_the_user_saw_it() {
        let fx = Fixture::new(1).await;
        fs::write(fx.dir.join("file"), "two\n").unwrap();
        git(&fx.dir, &["commit", "-qam", "second"]);
        fs::write(fx.dir.join("new"), "draft").unwrap();
        fx.act("clean_completed").await.unwrap();
        fx.inspect(Policy::Schedule).await.unwrap();
        assert_eq!(fx.act("clean_now").await, Err("workspace_ineligible"));
        let shown = fx.shown();
        assert_eq!((&shown["state"], &shown["statusSummary"]), (&json!("kept"), &json!({ "modified": 0, "untracked": 1 })));
        let bind = shown["discardBind"].as_str().unwrap().to_owned();

        fs::write(fx.dir.join("new"), "a day of work").unwrap();
        assert_eq!(fx.discard(&bind).await, Err("bind_mismatch"));
        fx.inspect(Policy::View).await.unwrap();
        let fresh = fx.shown()["discardBind"].as_str().unwrap().to_owned();
        assert_ne!(fresh, bind);
        fx.discard(&fresh).await.unwrap();
        assert!(!fx.dir.exists() && fx.branch_exists(), "the commit stays reachable");
        fx.daemon.shutdown().await;
    }

    #[tokio::test]
    async fn merged_work_counts_from_the_merge() {
        let fx = Fixture::new(1).await;
        fs::write(fx.dir.join("file"), "two\n").unwrap();
        git(&fx.dir, &["commit", "-qam", "second"]);
        fx.inspect(Policy::Schedule).await.unwrap();
        assert_eq!(fx.shown()["state"], "kept");
        git(&fx.repo(), &["merge", "-q", &format!("bosun/{}", fx.thread)]);
        fx.inspect(Policy::Schedule).await.unwrap();
        assert_eq!(fx.shown()["state"], "eligible");
        assert!(fx.shown()["cleanAt"].as_i64().unwrap() > Utc::now().timestamp_millis());
        // Changes that Git was told to ignore are still the user's.
        git(&fx.dir, &["update-index", "--assume-unchanged", "file"]);
        assert_eq!(fx.act("clean_now").await, Err("workspace_ineligible"));
        git(&fx.dir, &["update-index", "--no-assume-unchanged", "file"]);
        fx.act("clean_now").await.unwrap();
        assert!(!fx.dir.exists() && !fx.branch_exists());
        fx.daemon.shutdown().await;
    }

    #[tokio::test]
    async fn an_attached_thread_an_editor_and_a_turn_keep_the_worktree() {
        let fx = Fixture::new(1).await;
        let shared = &fx.daemon.shared;
        fx.inspect(Policy::View).await.unwrap();
        let bind = fx.shown()["discardBind"].as_str().unwrap().to_owned();
        let coming = shared.attach_worktree(fx.thread).unwrap();
        assert_eq!(fx.act("clean_now").await, Err("workspace_ineligible"));
        assert_eq!((&fx.shown()["held"], &fx.shown()["state"]), (&json!(true), &json!("kept")));
        drop(coming);
        assert_eq!(fx.discard(&bind).await, Err("bind_mismatch"));

        let mut editor = std::process::Command::new("sleep").arg("60").spawn().unwrap();
        editor_opened(&fx.daemon.paths.home, fx.thread, editor.id()).unwrap();
        assert_eq!(fx.act("clean_now").await, Err("busy"));
        fx.act("clean_completed").await.unwrap();
        assert!(fx.dir.exists() && shared.project_busy(&fx.project));
        editor.kill().unwrap();
        editor.wait().unwrap();
        assert!(!shared.project_busy(&fx.project));

        shared.threads.lock().unwrap().get_mut(fx.thread).unwrap().active_run = Some("run_2".into());
        assert_eq!(fx.act("clean_now").await, Err("busy"));
        assert_eq!(fx.shown()["state"], "active");
        shared.threads.lock().unwrap().get_mut(fx.thread).unwrap().active_run = None;
        fx.act("clean_now").await.unwrap();
        assert!(!fx.dir.exists());
        fx.daemon.shutdown().await;
    }

    #[tokio::test]
    async fn a_worktree_that_was_removed_outside_bosun_closes_its_thread() {
        let fx = Fixture::new(1).await;
        let shared = &fx.daemon.shared;
        shared.settle_missing_worktree(fx.thread);
        assert!(fx.daemon.events.latest_record_of_item(fx.thread, MISSING_ITEM).unwrap().is_none());
        fs::remove_dir_all(&fx.dir).unwrap();
        fx.daemon.queue_store.enqueue(fx.thread, r#"{"text":"next"}"#, crate::protocol::QueueVia::User).unwrap();
        shared.settle_missing_worktree(fx.thread);
        assert_eq!(fx.daemon.queue_store.depth(fx.thread).unwrap(), 0);
        let head = fx.daemon.events.head(fx.thread).unwrap().unwrap().seq;
        shared.settle_missing_worktree(fx.thread);
        assert_eq!(fx.daemon.events.head(fx.thread).unwrap().unwrap().seq, head);
        assert!(shared.worktree_is_gone(fx.thread));
        fx.daemon.shutdown().await;
    }

    #[tokio::test]
    async fn a_removal_that_was_cut_off_is_finished() {
        let fx = Fixture::new(1).await;
        let head = commit(&fx.dir, "HEAD").unwrap();
        change(&fx.daemon.paths.home, fx.thread, |row| {
            row.removal = Some(Removal { head, bytes: 7, integrated: true });
        })
        .unwrap();
        fs::remove_dir_all(&fx.dir).unwrap();
        fx.inspect(Policy::Schedule).await.unwrap();
        assert_eq!(fx.shown()["state"], "cleaned");
        assert!(!fx.branch_exists());
        fx.daemon.shutdown().await;
    }

    #[tokio::test]
    async fn a_subtask_worktree_names_what_blocks_it_and_offers_no_discard() {
        let fx = Fixture::new(1).await;
        fx.daemon.shared.threads.lock().unwrap().get_mut(fx.thread).unwrap().task_id = Some("task_test".into());
        fx.inspect(Policy::Schedule).await.unwrap();
        // The end of the attempt is not known.
        assert_eq!((&fx.shown()["cleanupBlockers"], &fx.shown()["discardBind"]), (&json!(["unverified"]), &Value::Null));
        assert_eq!(fx.act("clean_now").await, Err("workspace_ineligible"));

        let own = format!("refs/heads/bosun/{}", fx.thread);
        let blockers = |detached| {
            let head = commit(&fx.dir, "HEAD").unwrap();
            task_blockers(&fx.dir, &fx.repo(), detached, &head, &own).into_iter().collect::<Vec<_>>()
        };
        assert!(blockers(false).is_empty());
        fs::write(fx.dir.join("file"), "two\n").unwrap();
        assert_eq!(blockers(false), ["changes"]);
        git(&fx.dir, &["stash", "-q"]);
        assert_eq!(blockers(false), ["stash"]);
        git(&fx.dir, &["stash", "drop", "-q"]);
        git(&fx.dir, &["checkout", "-q", "--detach"]);
        assert!(blockers(true).is_empty());
        git(&fx.dir, &["commit", "-q", "--allow-empty", "-m", "loose"]);
        assert_eq!(blockers(true), ["detached_commits"]);
        fx.daemon.shutdown().await;
    }

    #[test]
    fn a_base_is_a_branch_or_a_whole_object_id() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
        git(repo, &["tag", "-a", "v1", "-m", "one"]);
        let head = commit(repo, "HEAD").unwrap();
        let main = Some("refs/heads/main".to_owned());
        assert_eq!(resolve_base(repo, None), Ok((head.clone(), main.clone())));
        assert_eq!(resolve_base(repo, Some("main")), Ok((head.clone(), main)));
        assert_eq!(resolve_base(repo, Some("v1")), Ok((head.clone(), Some("refs/tags/v1".into()))));
        assert_eq!(resolve_base(repo, Some(&head.to_uppercase())), Ok((head.clone(), None)));
        for bad in ["--all", "/etc", "main~0", &head[..12], &"0".repeat(40), ""] {
            assert_eq!(resolve_base(repo, Some(bad)), Err("invalid_base"), "{bad}");
        }
    }
}
