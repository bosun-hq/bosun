//! Keeps one `claude` process open between the turns of a thread, so that a follow-up does not wait for
//! the CLI to start and read the conversation again.

use serde_json::Value;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use super::{begins_turn, ClaudeProcess};
use crate::native_fork_claude::project_key;

/// How long the answers to the last permission requests may take to reach the CLI once its turn is over.
pub(super) const ANSWER_LIMIT: Duration = Duration::from_millis(200);
/// How much of the end of a transcript is read to find who wrote last.
const TAIL: u64 = 512 * 1024;

/// Everything a CLI only learns when it starts. A turn that needs something else needs a new process.
#[derive(Clone, PartialEq)]
pub(super) struct Launch {
    pub binary: PathBuf,
    /// What `binary` leads to. An update of the CLI moves the link.
    pub file: PathBuf,
    /// Without the session to resume, which the process has open already.
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub cwd: PathBuf,
    /// The account that was signed in.
    pub account: Option<String>,
}

/// A process that waits for the next turn.
pub(super) struct Kept {
    wake: oneshot::Sender<()>,
    task: JoinHandle<Option<ClaudeProcess>>,
}

impl Kept {
    /// `alive` becomes `false` when the process ends before it is needed again.
    pub(super) fn new(process: ClaudeProcess, alive: Arc<AtomicBool>) -> Self {
        let (wake, woken) = oneshot::channel();
        Self { wake, task: tokio::spawn(rest(process, woken, alive)) }
    }

    /// The process, unless it has ended in the meantime.
    pub(super) async fn wake(self) -> Option<ClaudeProcess> {
        let _ = self.wake.send(());
        self.task.await.ok().flatten()
    }
}

/// Reads what the CLI says between two turns. One that starts to work by itself, for example for a
/// schedule the agent set, is ended: nobody would see that work or answer its permission requests.
async fn rest(
    mut process: ClaudeProcess,
    mut woken: oneshot::Receiver<()>,
    alive: Arc<AtomicBool>,
) -> Option<ClaudeProcess> {
    loop {
        tokio::select! {
            biased;
            line = process.lines.recv() => match line {
                Some(line) if !works(&line) => {}
                _ => break,
            },
            woken = &mut woken => match woken {
                Ok(()) => return Some(process),
                // The adapter is gone.
                Err(_) => break,
            },
        }
    }
    alive.store(false, Ordering::SeqCst);
    process.end().await;
    None
}

fn works(line: &[u8]) -> bool {
    serde_json::from_slice::<Value>(line).is_ok_and(|message| {
        begins_turn(&message) || matches!(message["type"].as_str(), Some("control_request" | "result"))
    })
}

/// Whether the last message of the session is from a process of Bosun. A terminal that had the session
/// open since the last turn has added messages that a kept process does not know.
pub(super) fn wrote_last(state: &Path, cwd: &Path, session: &str, entrypoint: &str) -> bool {
    let read = || -> Option<String> {
        let folder = project_key(&std::fs::canonicalize(cwd).ok()?)?;
        let mut file = std::fs::File::open(state.join("projects").join(folder).join(format!("{session}.jsonl"))).ok()?;
        let length = file.metadata().ok()?.len();
        file.seek(SeekFrom::Start(length.saturating_sub(TAIL))).ok()?;
        let mut tail = Vec::new();
        file.read_to_end(&mut tail).ok()?;
        tail.rsplit(|byte| *byte == b'\n')
            .filter_map(|line| serde_json::from_slice::<Value>(line).ok())
            .find(|row| matches!(row["type"].as_str(), Some("user" | "assistant")))
            .and_then(|row| row["entrypoint"].as_str().map(str::to_owned))
    };
    read().as_deref() == Some(entrypoint)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_terminal_that_wrote_since_is_noticed() {
        let state = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let folder = project_key(&std::fs::canonicalize(cwd.path()).unwrap()).unwrap();
        let folder = state.path().join("projects").join(folder);
        std::fs::create_dir_all(&folder).unwrap();
        let ours = "{\"type\":\"assistant\",\"entrypoint\":\"bosun\"}\n{\"type\":\"last-prompt\"}\n";
        let check = |rows: &str| {
            std::fs::write(folder.join("s1.jsonl"), rows).unwrap();
            wrote_last(state.path(), cwd.path(), "s1", "bosun")
        };
        assert!(check(ours));
        assert!(!check(&format!("{ours}{{\"type\":\"user\",\"entrypoint\":\"cli\"}}\n")));
        assert!(!check(""));
        assert!(!wrote_last(state.path(), cwd.path(), "s2", "bosun"));
    }

    #[test]
    fn only_work_ends_a_waiting_process() {
        assert!(works(br#"{"type":"control_request","request_id":"r"}"#));
        assert!(works(br#"{"type":"system","subtype":"status","status":"requesting"}"#));
        assert!(works(br#"{"type":"assistant","message":{}}"#));
        assert!(!works(br#"{"type":"command_lifecycle"}"#));
        assert!(!works(br#"{"type":"control_response","response":{}}"#));
        assert!(!works(b"not json"));
    }
}
