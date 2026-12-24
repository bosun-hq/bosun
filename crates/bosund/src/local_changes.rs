//! Applies what a `bosun` command changed on disk while the daemon runs: projects and terminal policy.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{watch, Notify};

use crate::projects::ProjectRegistry;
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
