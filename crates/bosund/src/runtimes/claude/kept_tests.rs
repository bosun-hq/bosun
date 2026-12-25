//! Several turns of one thread, against a script that behaves like the CLI: it writes a transcript, answers
//! each message with the process that got it, and logs every start.

use super::*;
use crate::approvals::{InteractionBroker, PermissionPolicyStore};
use crate::native_fork_claude::project_key;
use crate::protocol::ModelEffort;
use std::os::unix::fs::PermissionsExt;

const CLI: &str = r#"#!/bin/sh
here="$(dirname "$0")"
file="$here/state/projects/$(cat "$here/folder")/s1.jsonl"
say() { printf '%s\n' "$1"; }
row() { printf '{"type":"assistant","entrypoint":"%s"}\n' "$1" >> "$file"; }
result() { row bosun; say "{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"s1\",\"is_error\":false,\"result\":\"$1\",\"usage\":{\"input_tokens\":1}}"; }
echo "start $*" >> "$here/log"
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*|*'"set_permission_mode"'*) ;;
    *'"interrupt"'*) row bosun; say '{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"s1","errors":["aborted"]}' ;;
    *'"control_response"'*) echo "$line" >> "$here/log"; result allowed ;;
    *wait*) say '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}}' ;;
    *ask*) say '{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"WebFetch","tool_use_id":"t1","input":{"url":"https://example.com"}}}' ;;
    *alarm*) result set; sleep 0.2; say '{"type":"system","subtype":"status","status":"requesting","session_id":"s1"}' ;;
    *shell*)
      say '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"b","task_type":"local_bash"}]}'
      say '{"type":"system","subtype":"task_started","task_id":"b","is_backgrounded":true,"task_type":"local_bash"}'
      result started ;;
    *) result "$$" ;;
  esac
done
"#;

struct Thread {
    dir: tempfile::TempDir,
    adapter: Arc<ClaudeAdapter>,
    broker: Arc<InteractionBroker>,
    config: RuntimeSessionConfig,
}

impl Thread {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("claude");
        std::fs::write(&stub, CLI).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        let folder = project_key(&std::fs::canonicalize(dir.path()).unwrap()).unwrap();
        std::fs::write(dir.path().join("folder"), &folder).unwrap();
        std::fs::create_dir_all(dir.path().join("state/projects").join(folder)).unwrap();
        let permissions =
            Arc::new(PermissionPolicyStore::open(dir.path(), "dev", PermissionMode::FullAccess).unwrap());
        let broker = Arc::new(InteractionBroker::new("dev", Some(Arc::clone(&permissions))));
        let adapter = Arc::new(ClaudeAdapter::new());
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions,
            project_id: None,
            project_root: Some(dir.path().to_path_buf()),
            mode: PermissionMode::ApprovalRequired,
        });
        let config = RuntimeSessionConfig {
            thread_id: "thr".into(),
            cwd: dir.path().to_path_buf(),
            mode: PermissionMode::ApprovalRequired,
            model: None,
            binary_override: Some(stub),
            native_session_id: None,
        };
        let thread = Self { dir, adapter, broker, config };
        thread.effort(ModelEffort::Low);
        thread
    }

    fn effort(&self, effort: ModelEffort) {
        let state = self.dir.path().join("state").to_string_lossy().into_owned();
        self.adapter.set_session_extras(RuntimeSessionExtras {
            effort: Some(effort),
            extra_env: HashMap::from([("CLAUDE_CONFIG_DIR".to_owned(), state)]),
            ..Default::default()
        });
    }

    /// Begins a turn as the engine does.
    async fn start(
        &mut self,
        prompt: &str,
    ) -> (tokio::task::JoinHandle<Result<TurnResult, AdapterError>>, mpsc::UnboundedReceiver<TurnEvent>) {
        if !self.adapter.goes_on(&self.config).await {
            self.adapter.start_or_resume(self.config.clone()).await.unwrap();
        }
        self.config.native_session_id = Some("s1".into());
        let (tx, rx) = mpsc::unbounded_channel();
        let (adapter, prompt) = (Arc::clone(&self.adapter), prompt.to_owned());
        (tokio::spawn(async move { adapter.send_turn(TurnRequest { prompt, model: None }, Some(tx)).await }), rx)
    }

    async fn turn(&mut self, prompt: &str) -> String {
        let (turn, _events) = self.start(prompt).await;
        tokio::time::timeout(Duration::from_secs(8), turn).await.expect("the turn hangs").unwrap().unwrap().text
    }

    fn starts(&self) -> Vec<String> {
        let log = std::fs::read_to_string(self.dir.path().join("log")).unwrap_or_default();
        log.lines().filter_map(|line| line.strip_prefix("start ")).map(str::to_owned).collect()
    }
}

#[tokio::test]
async fn a_follow_up_goes_to_the_same_process() {
    let mut t = Thread::new().await;
    let first = t.turn("one").await;
    assert!(t.adapter.is_alive().await);
    assert_eq!(t.turn("two").await, first);
    assert_eq!(t.starts().len(), 1);
}

#[tokio::test]
async fn a_change_only_a_start_can_make_resumes_the_session_in_a_new_process() {
    let mut t = Thread::new().await;
    let mut last = t.turn("one").await;
    let folder = tempfile::tempdir().unwrap();
    for change in ["effort", "model", "mode", "folder"] {
        match change {
            "effort" => t.effort(ModelEffort::High),
            "model" => t.config.model = Some("opus".into()),
            "mode" => t.adapter.update_mode(PermissionMode::AutoEdit),
            _ => t.config.cwd = folder.path().to_path_buf(),
        }
        let next = t.turn("again").await;
        assert_ne!(next, last, "{change}");
        assert!(t.starts().last().unwrap().ends_with("--resume s1"), "{change}");
        last = next;
    }
    assert_eq!(t.starts().len(), 5);
}

#[tokio::test]
async fn a_stop_ends_the_turn_and_not_the_process() {
    let mut t = Thread::new().await;
    let first = t.turn("one").await;
    let (turn, mut events) = t.start("wait").await;
    while !matches!(events.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    t.adapter.interrupt().await.unwrap();
    let stopped = tokio::time::timeout(Duration::from_secs(5), turn).await.unwrap().unwrap().unwrap();
    assert_eq!((stopped.interrupted, stopped.text.as_str()), (true, "partial"));
    // A stop that comes too late must not reach the next turn.
    t.adapter.interrupt().await.unwrap();
    assert_eq!(t.turn("two").await, first);
}

#[tokio::test]
async fn an_approval_in_a_later_turn_reaches_the_kept_process() {
    let mut t = Thread::new().await;
    t.turn("one").await;
    let (turn, mut events) = t.start("ask").await;
    let (request, bind) = loop {
        if let TurnEvent::ApprovalRequested { request_id, bind, .. } = events.recv().await.unwrap() {
            break (request_id, bind);
        }
    };
    t.broker
        .resolve_approval("thr", &request, &bind, ApprovalChoice::ApproveOnce, ApprovalScope::Once, None, None, "phone")
        .unwrap();
    assert_eq!(turn.await.unwrap().unwrap().text, "allowed");
    let log = std::fs::read_to_string(t.dir.path().join("log")).unwrap();
    assert!(log.contains(r#""behavior":"allow""#), "{log}");
    assert_eq!(t.starts().len(), 1);
}

#[tokio::test]
async fn a_process_that_starts_to_work_by_itself_is_ended() {
    let mut t = Thread::new().await;
    assert_eq!(t.turn("alarm").await, "set");
    assert!(t.adapter.is_alive().await);
    tokio::time::timeout(Duration::from_secs(3), async {
        while t.adapter.is_alive().await {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    t.turn("two").await;
    assert_eq!(t.starts().len(), 2);
}

#[tokio::test]
async fn a_command_in_the_background_ends_with_its_turn() {
    let mut t = Thread::new().await;
    assert_eq!(t.turn("shell").await, "started");
    assert!(!t.adapter.is_alive().await);
}

#[tokio::test]
async fn a_session_continued_in_a_terminal_is_read_again() {
    let mut t = Thread::new().await;
    t.turn("one").await;
    let folder = std::fs::read_to_string(t.dir.path().join("folder")).unwrap();
    let file = t.dir.path().join("state/projects").join(folder).join("s1.jsonl");
    let rows = std::fs::read_to_string(&file).unwrap();
    std::fs::write(&file, format!("{rows}{{\"type\":\"assistant\",\"entrypoint\":\"cli\"}}\n")).unwrap();
    t.turn("two").await;
    assert_eq!(t.starts().len(), 2);
}

#[tokio::test]
async fn an_idle_release_never_ends_a_turn() {
    let mut t = Thread::new().await;
    t.turn("one").await;
    let (turn, mut events) = t.start("wait").await;
    while !matches!(events.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    t.adapter.release().await.unwrap();
    assert!(t.adapter.is_alive().await && !turn.is_finished());
    t.adapter.interrupt().await.unwrap();
    turn.await.unwrap().unwrap();
    t.adapter.release().await.unwrap();
    assert!(!t.adapter.is_alive().await);
    t.turn("two").await;
    assert_eq!(t.starts().len(), 2);
}
