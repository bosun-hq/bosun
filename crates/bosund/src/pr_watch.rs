//! Keeps the status of a branch's pull request in its thread (`apps/bosund/src/prs/watchers.ts` and `prs/index.ts`).
//! Threads on the same branch share one read of GitHub.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use serde_json::{json, Map, Value};
use tokio::sync::Notify;

use crate::crypto::{b64u, random_bytes};
use crate::engine::EngineShared;
use crate::protocol::RecordBody;
use crate::{files, prs, thread_move};

const SCAN: Duration = Duration::from_secs(30);
const GIT_TIMEOUT: Duration = Duration::from_secs(2);
const MINUTE: i64 = 60_000;
/// A closed pull request is read for one more day.
const CLOSED_RETENTION: i64 = 24 * 60 * MINUTE;
const STALE_THREAD: i64 = 7 * 24 * 60 * MINUTE;
const ITEM: &str = "itm_pr_snapshot";

/// A repository on GitHub and a branch of it.
type Branch = (String, String);

#[derive(Default)]
pub(crate) struct PrWatch {
    branches: Mutex<HashMap<Branch, State>>,
    turn: tokio::sync::Mutex<()>,
    wake: Notify,
}

#[derive(Clone)]
struct State {
    latest: Option<Value>,
    error: Option<&'static str>,
    /// `None` when nothing is expected to change any more.
    due: Option<i64>,
    changed_at: i64,
    failures: u32,
    pushed_head: String,
    /// Binds a merge to what the user was shown.
    challenge: String,
}

struct Checkout {
    branch: Branch,
    pushed_head: String,
}

fn now() -> i64 {
    Utc::now().timestamp_millis()
}

fn challenge() -> String {
    b64u(&random_bytes::<16>())
}

impl State {
    fn new(pushed_head: String) -> Self {
        Self { latest: None, error: None, due: Some(now()), changed_at: now(), failures: 0, pushed_head, challenge: challenge() }
    }

    fn apply(&mut self, result: Result<Option<Value>, &'static str>, now: i64) {
        let closed_at = |pr: &Option<Value>| pr.as_ref().and_then(|pr| pr["closedAt"].as_i64());
        match result {
            Ok(next) => {
                let shown = |pr: &Option<Value>| {
                    pr.as_ref().map(|pr| ["number", "headSha", "state", "draft"].map(|key| pr[key].clone()))
                };
                if shown(&next) != shown(&self.latest) {
                    self.challenge = challenge();
                }
                if next != self.latest {
                    self.changed_at = now;
                }
                self.latest = next;
                self.error = None;
                self.failures = 0;
                let quiet = now - self.changed_at >= 30 * MINUTE;
                let stop = closed_at(&self.latest).map_or(i64::MAX, |at| at + CLOSED_RETENTION);
                self.due = (stop > now).then(|| stop.min(now + if quiet { 5 * MINUTE } else { MINUTE }));
            }
            Err(error) => {
                self.error = Some(error);
                self.due = Some(now + MINUTE * 30.min(1 << self.failures));
                self.failures = 5.min(self.failures + 1);
            }
        }
    }
}

/// Where a push of the checked-out branch goes, when that is GitHub.
fn read_checkout(root: &Path) -> Option<Checkout> {
    let line = |args: &[&str]| {
        let (code, out) = files::git(root, args, GIT_TIMEOUT)?;
        String::from_utf8(out).ok().filter(|_| code == 0).map(|out| out.trim().to_owned())
    };
    let branch = line(&["symbolic-ref", "--quiet", "--short", "HEAD"])?;
    let remote = line(&["config", "--get", &format!("branch.{branch}.pushRemote")])
        .or_else(|| line(&["config", "--get", "remote.pushDefault"]))
        .or_else(|| line(&["config", "--get", &format!("branch.{branch}.remote")]))
        .unwrap_or_else(|| "origin".into());
    let repo = prs::parse_github_remote(&line(&["remote", "get-url", "--push", "--", &remote])?)?;
    let tracking = format!("refs/remotes/{remote}/{branch}^{{commit}}");
    let pushed_head = line(&["rev-parse", "--verify", "--quiet", &tracking]).unwrap_or_default();
    Some(Checkout { branch: (repo, branch), pushed_head })
}

impl EngineShared {
    fn latest_pr_notice(&self, thread: &str) -> Option<RecordBody> {
        serde_json::from_str(&self.events.latest_record_of_item(thread, ITEM).ok()??).ok()
    }

    /// The threads to watch, by the folder they work in.
    fn pr_threads(&self) -> BTreeMap<PathBuf, Vec<String>> {
        let updated: HashMap<String, i64> =
            self.events.list_threads().unwrap_or_default().into_iter().map(|row| (row.thread_id, row.updated_at)).collect();
        let threads: Vec<(String, PathBuf)> = {
            let threads = self.threads.lock().unwrap();
            let in_projects = threads.iter().filter(|(_, st)| {
                st.project_id.is_some() && !st.last_header.as_ref().is_some_and(|header| header.data["archived"] == true)
            });
            in_projects
                .map(|(id, st)| (id.clone(), st.workspace_root.clone().unwrap_or_else(|| st.cwd.clone())))
                .collect()
        };
        let mut roots: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
        for (thread, root) in threads {
            let stale = updated.get(&thread).is_none_or(|at| now() - at > STALE_THREAD);
            let open = || self.latest_pr_notice(&thread).is_some_and(|n| n.data["snapshot"]["state"] == "OPEN");
            if !(stale && !open()) && !thread_move::is_blocked(self, &thread) {
                roots.entry(root).or_default().push(thread);
            }
        }
        roots
    }

    /// Reads the branch of a folder, and GitHub when that is due.
    async fn poll_pr(&self, root: &Path) -> Option<(Branch, State)> {
        let folder = root.to_path_buf();
        let checkout = tokio::task::spawn_blocking(move || read_checkout(&folder)).await.ok().flatten()?;
        let _turn = self.pr_watch.turn.lock().await;
        let due = {
            let mut branches = self.pr_watch.branches.lock().unwrap();
            let state =
                branches.entry(checkout.branch.clone()).or_insert_with(|| State::new(checkout.pushed_head.clone()));
            if !checkout.pushed_head.is_empty() && state.pushed_head != checkout.pushed_head {
                state.pushed_head = checkout.pushed_head;
                if state.error.is_none() {
                    state.due = Some(now());
                }
            }
            state.due.is_some_and(|due| due <= now())
        };
        if due {
            let (repo, branch) = &checkout.branch;
            let result = prs::snapshot_of_branch(repo, branch, root).await;
            let mut branches = self.pr_watch.branches.lock().unwrap();
            branches.get_mut(&checkout.branch)?.apply(result, now());
        }
        let state = self.pr_watch.branches.lock().unwrap().get(&checkout.branch).cloned()?;
        Some((checkout.branch, state))
    }

    fn publish_pr(&self, thread: &str, current: Option<&(Branch, State)>) {
        let previous = self.latest_pr_notice(thread);
        let cached = previous.as_ref().map(|notice| notice.data["snapshot"].clone()).unwrap_or_default();
        let (snapshot, error) = match current {
            None => (Value::Null, None),
            Some((_, state)) if state.latest.is_some() => (json!(state.latest), state.error),
            Some(((repo, branch), state)) => {
                let same = cached["repo"] == *repo && cached["headBranch"] == *branch;
                (if state.error.is_some() && same { cached } else { Value::Null }, state.error)
            }
        };
        // A thread without a pull request gets no record about it, also when GitHub cannot be asked.
        if previous.is_none() && snapshot.is_null() {
            return;
        }
        let data = json!({ "code": "pr_snapshot", "snapshot": snapshot, "syncError": error });
        if previous.is_some_and(|notice| notice.data == data) {
            return;
        }
        let record = RecordBody {
            item: ITEM.into(), kind: "notice".into(), run: None, ts: now(), status: "completed".into(), data, native: None,
        };
        if let Err(err) = self.emit_thread_record(thread, &record) {
            tracing::warn!(%thread, error = %err, "failed to write the pull request status");
        }
    }

    async fn scan_prs(&self) {
        let mut seen = HashSet::new();
        for (root, threads) in self.pr_threads() {
            let current = self.poll_pr(&root).await;
            seen.extend(current.as_ref().map(|(branch, _)| branch.clone()));
            threads.iter().for_each(|thread| self.publish_pr(thread, current.as_ref()));
        }
        self.pr_watch.branches.lock().unwrap().retain(|branch, _| seen.contains(branch));
    }

    /// Looks for a push of the turn that just ended.
    pub(crate) fn wake_pr_watch(&self) {
        self.pr_watch.wake.notify_one();
    }

    fn pr_root(&self, thread: &str) -> Result<PathBuf, &'static str> {
        let threads = self.threads.lock().unwrap();
        let st = threads.get(thread).ok_or("not_found")?;
        if st.project_id.is_none() {
            return Err("unknown_project");
        }
        Ok(st.workspace_root.clone().unwrap_or_else(|| st.cwd.clone()))
    }

    /// What the user confirms before a merge. The answer fits one state of the thread's own pull request.
    pub(crate) async fn pr_merge_target(&self, thread: &str) -> Result<Value, &'static str> {
        let current = self.poll_pr(&self.pr_root(thread)?).await;
        self.publish_pr(thread, current.as_ref());
        let (_, state) = current.ok_or("not_found")?;
        let pr = state.latest.filter(|pr| pr["state"] == "OPEN" && pr["draft"] == false).ok_or("not_found")?;
        Ok(json!({
            "op": "pr.merge", "thread": thread, "repo": pr["repo"], "number": pr["number"], "method": "squash",
            "expectedHeadSha": pr["headSha"], "challenge": state.challenge,
        }))
    }

    pub(crate) async fn merge_pr(&self, thread: &str, body: &Value) -> Result<Value, &'static str> {
        let mut confirmed: Map<String, Value> = body.as_object().cloned().ok_or("invalid")?;
        confirmed.remove("ckpt");
        prs::validate_pr_merge_body(body)?;
        let root = self.pr_root(thread)?;
        if self.pr_merge_target(thread).await? != Value::Object(confirmed) {
            return Err("stale");
        }
        let branch = {
            let mut branches = self.pr_watch.branches.lock().unwrap();
            let shown = branches.iter_mut().find(|(_, state)| body["challenge"] == state.challenge.as_str());
            let (branch, state) = shown.ok_or("stale")?;
            // One confirmation is one attempt.
            state.challenge = challenge();
            branch.clone()
        };
        let fresh = prs::snapshot_of_branch(&branch.0, &branch.1, &root).await?.ok_or("stale")?;
        let same = fresh["number"] == body["number"] && fresh["headSha"] == body["expectedHeadSha"];
        if !same || fresh["state"] != "OPEN" || fresh["draft"] != false {
            return Err("stale");
        }
        let result = prs::handle_pr_merge(body, &root).await;
        if let Some(state) = self.pr_watch.branches.lock().unwrap().get_mut(&branch) {
            state.due = Some(now());
        }
        self.wake_pr_watch();
        result
    }
}

pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    if shared.disable_background_probes {
        return;
    }
    let weak = Arc::downgrade(shared);
    tokio::spawn(async move {
        loop {
            let Some(shared) = weak.upgrade() else { return };
            shared.scan_prs().await;
            let _ = tokio::time::timeout(SCAN, shared.pr_watch.wake.notified()).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::artifacts::tests::{start_quiet_daemon, thread_in};

    fn git(dir: &Path, args: &[&str]) {
        let config = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
        assert!(std::process::Command::new("git").args(config).args(args).current_dir(dir).status().unwrap().success());
    }

    #[test]
    fn the_branch_follows_the_remote_that_a_push_goes_to() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
        assert!(read_checkout(repo).is_none());
        git(repo, &["remote", "add", "origin", "https://github.com/Acme/App.git"]);
        git(repo, &["remote", "add", "fork", "git@github.com:me/app.git"]);
        assert_eq!(read_checkout(repo).unwrap().branch, ("acme/app".into(), "main".into()));
        git(repo, &["config", "remote.pushDefault", "fork"]);
        git(repo, &["update-ref", "refs/remotes/fork/main", "HEAD"]);
        let checkout = read_checkout(repo).unwrap();
        assert_eq!((checkout.branch.0.as_str(), checkout.pushed_head.len()), ("me/app", 40));
        git(repo, &["checkout", "-q", "--detach"]);
        assert!(read_checkout(repo).is_none());
    }

    #[test]
    fn reads_slow_down_when_nothing_changes_and_stop_after_a_day() {
        let open = json!({ "number": 7, "state": "OPEN", "headSha": "a", "draft": false, "closedAt": null });
        let mut state = State::new(String::new());
        let (start, first) = (now(), state.challenge.clone());
        state.apply(Ok(Some(open.clone())), start);
        assert_ne!(state.challenge, first);
        assert_eq!(state.due, Some(start + MINUTE));
        let shown = state.challenge.clone();
        state.apply(Ok(Some(open.clone())), start + 40 * MINUTE);
        assert_eq!((state.due, &state.challenge), (Some(start + 45 * MINUTE), &shown));
        for wait in [1, 2, 4, 8, 16, 30, 30] {
            state.apply(Err("rate_limited"), start);
            assert_eq!(state.due, Some(start + wait * MINUTE));
        }
        assert_eq!(state.latest, Some(open.clone()));
        let mut merged = open;
        (merged["state"], merged["closedAt"]) = (json!("MERGED"), json!(start));
        state.apply(Ok(Some(merged.clone())), start + MINUTE);
        assert!(state.due.is_some() && state.challenge != shown);
        state.apply(Ok(Some(merged)), start + CLOSED_RETENTION);
        assert_eq!(state.due, None);
    }

    #[tokio::test]
    async fn the_thread_keeps_the_last_status_while_github_is_away() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("app");
        std::fs::create_dir(&repo).unwrap();
        let daemon = start_quiet_daemon(&temp.path().join("home")).await;
        let project = daemon.projects.add_path(&repo, None).unwrap().0.id;
        let thread = thread_in(&daemon, &project);
        let shown = || daemon.shared.latest_pr_notice(thread).map(|notice| notice.data);
        let branch = ("acme/app".to_owned(), "feature".to_owned());
        let mut state = State::new(String::new());
        state.apply(Err("auth_required"), now());
        daemon.shared.publish_pr(thread, Some(&(branch.clone(), state.clone())));
        assert_eq!(shown(), None);

        let pr = json!({ "repo": "acme/app", "headBranch": "feature", "number": 7, "state": "OPEN" });
        state.apply(Ok(Some(pr.clone())), now());
        daemon.shared.publish_pr(thread, Some(&(branch.clone(), state)));
        assert_eq!(shown(), Some(json!({ "code": "pr_snapshot", "snapshot": pr, "syncError": null })));
        // As after a restart of the daemon.
        let mut state = State::new(String::new());
        state.apply(Err("rate_limited"), now());
        daemon.shared.publish_pr(thread, Some(&(branch, state.clone())));
        assert_eq!(shown(), Some(json!({ "code": "pr_snapshot", "snapshot": pr, "syncError": "rate_limited" })));
        daemon.shared.publish_pr(thread, Some(&(("acme/app".into(), "other".into()), state)));
        assert_eq!(shown().unwrap()["snapshot"], Value::Null);
        assert_eq!(daemon.shared.pr_threads().len(), 1);
        daemon.shutdown().await;
    }
}
