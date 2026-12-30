//! Finds a terminal that has a session open, matching `hasTerminalResume` in
//! `apps/bosund/src/adapters/claude/launch.ts`. Two writers would split the conversation.

use serde_json::Value;
use std::path::Path;
use std::time::Duration;
use tokio::process::Command;

/// Every start of a session waits for this.
const START_WAIT: Duration = Duration::from_secs(1);
/// Without an answer a conversation is not branched, and on a busy machine `ps` can take more than a second.
const BRANCH_WAIT: Duration = Duration::from_secs(10);

pub(super) const OCCUPIED: &str = "Close this session in the terminal before resuming it in Bosun";

pub(super) async fn has_session_open(session: &str, executable: &Path, state: &Path) -> bool {
    let Some(processes) = ps("uid=,pid=,args=", START_WAIT).await else { return false };
    let uid = unsafe { libc::getuid() };
    processes.lines().any(|line| {
        let mut rest = line.trim_start();
        let mut next = || {
            let (word, tail) = rest.split_once(char::is_whitespace)?;
            rest = tail.trim_start();
            Some(word.parse::<u32>().ok()?)
        };
        let (Some(owner), Some(pid)) = (next(), next()) else { return false };
        owner == uid && opens(rest, session, executable, || registered(&state.join("sessions"), pid))
    })
}

/// Whether surely no Claude Code runs, in any session, apart from the ones Bosun started: a terminal can switch sessions without a trace in
/// its arguments.
pub(crate) async fn none_runs(executable: &Path) -> bool {
    let Ok(real) = std::fs::canonicalize(executable) else { return false };
    let Some(processes) = ps("pid=,comm=", BRANCH_WAIT).await.filter(|out| out.ends_with('\n')) else { return false };
    let names = [executable.file_name(), real.file_name()];
    !processes.lines().any(|line| {
        let (pid, command) = line.trim().split_once(char::is_whitespace).unwrap_or(("", line));
        names.contains(&Path::new(command.trim()).file_name())
            && !pid.parse().is_ok_and(crate::agent_session::is_agent)
    })
}

async fn ps(columns: &str, wait: Duration) -> Option<String> {
    let ps = Command::new("/bin/ps")
        .args(["-axo", columns])
        .env_clear()
        .env("PATH", "/bin:/usr/bin")
        .env("LC_ALL", "C")
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(wait, ps).await.ok()?.ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// The session a live terminal says it shows. It changes when the person switches sessions.
fn registered(directory: &Path, pid: u32) -> Option<String> {
    let text = std::fs::read_to_string(directory.join(format!("{pid}.json"))).ok()?;
    let row: Value = serde_json::from_str(&text).ok()?;
    (row["kind"] == "interactive" && row["entrypoint"] == "cli" && row["pid"] == pid)
        .then(|| row["sessionId"].as_str().filter(|s| !s.is_empty()).map(str::to_owned))
        .flatten()
}

fn opens(argv: &str, session: &str, executable: &Path, current: impl Fn() -> Option<String>) -> bool {
    // `ps` does not quote. Try the known path first, because a folder name can hold spaces.
    let known = executable.to_string_lossy();
    let args = match argv.strip_prefix(known.as_ref()).filter(|r| r.is_empty() || r.starts_with(' ')) {
        Some(args) => args,
        None => {
            let (file, args) = argv.split_once(' ').unwrap_or((argv, ""));
            if Path::new(file).file_name() != executable.file_name() {
                return false;
            }
            args
        }
    };
    let flags: Vec<&str> = args.split_whitespace().take_while(|a| *a != "--").collect();
    if flags.iter().any(|f| matches!(*f, "-p" | "--print") || f.starts_with("--output-format")) {
        return false;
    }
    if let Some(current) = current() {
        return current == session;
    }
    flags.windows(2).any(|pair| matches!(pair[0], "--resume" | "-r") && pair[1] == session)
        || flags.iter().any(|f| f.strip_prefix("--resume=") == Some(session))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_only_an_interactive_resume_of_the_session() {
        let exe = Path::new("/opt/my tools/claude");
        let open = |argv: &str, current: Option<&str>| opens(argv, "s1", exe, || current.map(str::to_owned));
        assert!(open("/opt/my tools/claude --resume s1", None));
        assert!(open("claude -r s1", None));
        assert!(open("claude --resume=s1", None));
        assert!(open("claude", Some("s1")));
        assert!(!open("claude --resume s1", Some("s2")));
        assert!(!open("claude --print --resume s1", Some("s1")));
        assert!(!open("claude -- --resume s1", None));
        assert!(!open("vim --resume s1", None));
    }
}
