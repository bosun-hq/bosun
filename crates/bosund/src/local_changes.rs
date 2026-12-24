//! Applies what a `bosun` command changed on disk while the daemon runs: projects and terminal policy.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{watch, Notify};

use crate::engine::EngineShared;
use crate::projects::ProjectRegistry;
use crate::protocol::PermissionMode;
use crate::terminal::TerminalManager;

const POLL: Duration = Duration::from_millis(500);

pub fn watch_local_changes(
    projects: Arc<ProjectRegistry>,
    terminals: Arc<TerminalManager>,
    advertise: Arc<Notify>,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let mut known = projects.list();
        let mut policy = terminals.policy_snapshot_json();
        loop {
            tokio::select! {
                _ = tokio::time::sleep(POLL) => {}
                _ = shutdown.wait_for(|stop| *stop) => return,
            }
            terminals.recheck_policy();
            let now = projects.list();
            let now_policy = terminals.policy_snapshot_json();
            if now == known && now_policy == policy {
                continue;
            }
            for gone in known.iter().filter(|old| !now.iter().any(|new| new.id == old.id)) {
                terminals.drop_project(&gone.id);
            }
            known = now;
            policy = now_policy;
            advertise.notify_one();
        }
    });
}

impl EngineShared {
    /// Whether a thread, a terminal or a worktree still needs the project, so that it must not be removed.
    pub(crate) fn project_busy(&self, project: &str) -> bool {
        let threads: Vec<(String, bool)> = {
            let threads = self.threads.lock().unwrap();
            let own = threads.iter().filter(|(_, state)| state.project_id.as_deref() == Some(project));
            own.map(|(id, state)| (id.clone(), state.active_run.is_some())).collect()
        };
        threads.iter().any(|(id, running)| *running || self.has_queued(id) || self.interactions.has_pending(id))
            || threads.iter().any(|(id, _)| self.has_port(id))
            || self.terminals.project_busy(project)
            || self.project_worktrees_busy(project)
    }

    /// Whether a thread still uses its scratch folder, so that the folder must not be deleted.
    pub(crate) fn scratch_busy(&self, thread: &str) -> bool {
        let running = self.threads.lock().unwrap().get(thread).is_some_and(|state| state.active_run.is_some());
        running
            || self.has_queued(thread)
            || self.interactions.has_pending(thread)
            || self.terminals.has_thread(thread)
            || self.has_port(thread)
    }

    /// Whether a client looks at a development server of the thread.
    pub(crate) fn has_port(&self, thread: &str) -> bool {
        self.ports.get().is_some_and(|ports| ports.has_tunnel(thread) || ports.has_preview(thread))
    }

    fn has_queued(&self, thread: &str) -> bool {
        // An unreadable queue counts as work.
        self.queue_store.depth(thread).map_or(true, |depth| depth > 0)
    }

    /// Why the thread may not switch the branch of `root`. Agents there would see their files change.
    pub(crate) fn checkout_refusal(&self, thread: Option<&str>, root: &Path) -> Option<&'static str> {
        let Some(thread) = thread else { return Some("invalid") };
        let threads = self.threads.lock().unwrap();
        let mode = threads.get(thread)?.mode;
        if self.permissions.effective_thread_mode(thread, mode) == PermissionMode::ReadOnly {
            return Some("read_only_thread");
        }
        threads
            .values()
            .any(|state| state.active_run.is_some() && state.workspace_root.as_ref().unwrap_or(&state.cwd) == root)
            .then_some("busy")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::artifacts::tests::{start_quiet_daemon, thread_in};
    use crate::protocol::QueueVia;

    #[tokio::test]
    async fn a_project_changed_by_another_process_is_advertised() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("app");
        std::fs::create_dir(&folder).unwrap();
        let daemon = start_quiet_daemon(tmp.path()).await;
        let other = ProjectRegistry::load(&daemon.paths.home);
        let notify = Arc::new(Notify::new());
        let (_stop, stopped) = watch::channel(false);
        watch_local_changes(
            Arc::clone(&daemon.projects),
            Arc::clone(&daemon.shared.terminals),
            Arc::clone(&notify),
            stopped,
        );
        tokio::time::sleep(POLL).await;

        let (added, _) = other.add_path(&folder, None).unwrap();
        tokio::time::timeout(POLL * 10, notify.notified()).await.expect("added project is advertised");
        assert!(daemon.projects.resolve(&added.id).is_some());
        other.remove(&added.id).unwrap();
        tokio::time::timeout(POLL * 10, notify.notified()).await.expect("removed project is advertised");
        assert!(daemon.projects.resolve(&added.id).is_none());
        daemon.shutdown().await;
    }

    #[tokio::test]
    async fn a_project_with_running_or_queued_work_is_busy() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("app");
        std::fs::create_dir(&folder).unwrap();
        let daemon = start_quiet_daemon(tmp.path()).await;
        let project = daemon.projects.add_path(&folder, None).unwrap().0.id;
        let thread = thread_in(&daemon, &project);
        let run = |run: Option<&str>| {
            daemon.shared.threads.lock().unwrap().get_mut(thread).unwrap().active_run = run.map(str::to_owned);
        };
        assert!(!daemon.shared.project_busy(&project) && !daemon.shared.scratch_busy(thread));
        run(Some("run_1"));
        assert!(daemon.shared.project_busy(&project) && daemon.shared.scratch_busy(thread));
        let root = std::path::PathBuf::from(daemon.projects.resolve(&project).unwrap().path);
        assert_eq!(daemon.shared.checkout_refusal(Some(thread), &root), Some("busy"));
        run(None);
        assert_eq!(daemon.shared.checkout_refusal(Some(thread), &root), None);
        assert_eq!(daemon.shared.checkout_refusal(None, &root), Some("invalid"));
        daemon.queue_store.enqueue(thread, r#"{"text":"next"}"#, QueueVia::User).unwrap();
        assert!(daemon.shared.project_busy(&project) && daemon.shared.scratch_busy(thread));
        assert!(!daemon.shared.project_busy("prj_other"));
        daemon.shutdown().await;
    }
}
