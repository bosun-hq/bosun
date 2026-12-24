//! The process group of one running agent CLI.
//!
//! An adapter's turn holds the lock of its process while it runs. Stopping goes through this handle
//! instead, so it never waits for a turn, and it reaches the helpers the agent started as well.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::process::{Child, Command};

use crate::agent_session;

const STOP_GRACE: Duration = Duration::from_millis(1_000);

#[derive(Clone, Default)]
pub(crate) struct AgentGroup(Arc<Mutex<Option<u32>>>);

/// Ends the group with its owner. Hold it next to the `Child` and declare it first: until the child is
/// reaped its pid cannot be reused, so the group is always the agent's own.
pub(crate) struct AgentGroupGuard {
    group: AgentGroup,
    pid: Option<u32>,
}

impl AgentGroup {
    pub(crate) fn prepare(cmd: &mut Command) {
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(not(unix))]
        let _ = cmd;
    }

    /// `env` is the agent's environment, which names its thread.
    pub(crate) fn track(&self, child: &Child, env: &HashMap<String, String>) -> AgentGroupGuard {
        let pid = child.id();
        if let (Some(pid), Some(thread)) = (pid, env.get("BOSUN_THREAD_ID")) {
            agent_session::agent_started(pid, thread);
        }
        *self.0.lock().unwrap() = pid;
        AgentGroupGuard { group: self.clone(), pid }
    }

    /// Asks the group to leave, and kills what is still there after a short grace.
    pub(crate) async fn stop(&self) {
        let Some(pid) = *self.0.lock().unwrap() else { return };
        self.signal(pid, false);
        let deadline = tokio::time::Instant::now() + STOP_GRACE;
        while *self.0.lock().unwrap() == Some(pid) && leader_runs(pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        self.signal(pid, true);
    }

    fn signal(&self, pid: u32, kill: bool) {
        // Under the lock, so that the pid cannot be released in between.
        let current = self.0.lock().unwrap();
        #[cfg(unix)]
        if *current == Some(pid) {
            unsafe { libc::killpg(pid as libc::pid_t, if kill { libc::SIGKILL } else { libc::SIGTERM }) };
        }
        #[cfg(not(unix))]
        let _ = (current, pid, kill);
    }
}

/// Whether the group's first process still runs, as opposed to waiting to be reaped.
fn leader_runs(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let options = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
        let waited = unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, options) };
        waited == 0 && info.si_signo == 0
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

impl AgentGroupGuard {
    /// Gives an agent that was told to end this long to leave by itself, then ends what is left.
    pub(crate) async fn leave(&mut self, grace: Duration) {
        let Some(pid) = self.pid else { return };
        let deadline = tokio::time::Instant::now() + grace;
        while leader_runs(pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        self.finish();
    }

    /// Kills what is left of the group. Call it before reaping the child.
    pub(crate) fn finish(&mut self) {
        let Some(pid) = self.pid.take() else { return };
        self.group.signal(pid, true);
        agent_session::agent_ended(pid);
        let mut current = self.group.0.lock().unwrap();
        if *current == Some(pid) {
            *current = None;
        }
    }
}

impl Drop for AgentGroupGuard {
    fn drop(&mut self) {
        self.finish();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Stdio;
    use std::time::Instant;

    fn gone(pid: i32) -> bool {
        std::fs::read_to_string(format!("/proc/{pid}/stat")).map_or(true, |s| s.contains(") Z "))
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stop_ends_a_stubborn_agent_and_its_helpers() {
        let dir = tempfile::tempdir().unwrap();
        let helper = dir.path().join("helper");
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "trap '' TERM; sleep 300 & echo $! > \"$0\"; while :; do sleep 300; done"])
            .arg(&helper)
            .stdin(Stdio::null());
        AgentGroup::prepare(&mut cmd);
        let child = cmd.spawn().unwrap();
        let group = AgentGroup::default();
        let guard = group.track(&child, &HashMap::new());
        let pid = loop {
            match std::fs::read_to_string(&helper).ok().and_then(|s| s.trim().parse::<i32>().ok()) {
                Some(pid) => break pid,
                None => tokio::time::sleep(Duration::from_millis(5)).await,
            }
        };
        let started = Instant::now();
        group.stop().await;
        assert!(started.elapsed() < STOP_GRACE * 2);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(gone(child.id().unwrap() as i32) && gone(pid));
        drop(guard);
        assert_eq!(*group.0.lock().unwrap(), None);
    }
}
