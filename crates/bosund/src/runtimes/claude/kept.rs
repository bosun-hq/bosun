//! Keeps one `claude` process open between the turns of a thread, so that a follow-up does not wait for
//! the CLI to start and read the conversation again.

use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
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

/// Where Claude Code keeps the transcript of a session, if `state` is its configuration folder.
pub(super) fn transcript(state: &Path, cwd: &Path, session: &str) -> Option<PathBuf> {
    let folder = project_key(&std::fs::canonicalize(cwd).ok()?)?;
    Some(state.join("projects").join(folder).join(format!("{session}.jsonl")))
}

/// Whether the last message in the transcript is from a process of Bosun. A terminal that had the session
/// open since the last turn has added messages that a kept process does not know.
pub(super) fn wrote_last(transcript: &Path, entrypoint: &str) -> std::io::Result<bool> {
    let mut file = std::fs::File::open(transcript)?;
    let length = file.metadata()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(TAIL)))?;
    let mut tail = Vec::new();
    file.read_to_end(&mut tail)?;
    let last = tail
        .rsplit(|byte| *byte == b'\n')
        .filter_map(|line| serde_json::from_slice::<Value>(line).ok())
        .find(|row| matches!(row["type"].as_str(), Some("user" | "assistant")));
    Ok(last.is_some_and(|row| row["entrypoint"] == entrypoint))
}

/// Says once for each session that its transcript cannot be read, because then every message waits for a
/// new process. Returns whether it did.
pub(super) fn report_unreadable(session: &str, transcript: Option<&Path>, error: &std::io::Error) -> bool {
    static REPORTED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
    let first = REPORTED.lock().unwrap_or_else(|e| e.into_inner()).insert(session.to_owned());
    if first {
        tracing::warn!(
            %session,
            transcript = ?transcript,
            %error,
            "cannot read Claude Code's transcript, so each message of this session starts a new process; \
             a `claude` wrapper or setting may have moved its configuration folder"
        );
    }
    first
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
            wrote_last(&transcript(state.path(), cwd.path(), "s1").unwrap(), "bosun").unwrap()
        };
        assert!(check(ours));
        assert!(!check(&format!("{ours}{{\"type\":\"user\",\"entrypoint\":\"cli\"}}\n")));
        assert!(!check(""));
    }

    #[test]
    fn a_transcript_that_is_not_there_is_reported_once_for_each_session() {
        let state = tempfile::tempdir().unwrap();
        let place = transcript(state.path(), state.path(), "missing-1").unwrap();
        let error = wrote_last(&place, "bosun").unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
        assert!(report_unreadable("missing-1", Some(&place), &error));
        assert!(!report_unreadable("missing-1", Some(&place), &error));
        assert!(report_unreadable("missing-2", None, &error));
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
