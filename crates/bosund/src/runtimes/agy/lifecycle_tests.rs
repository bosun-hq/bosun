use super::*;
use crate::approvals::{InteractionBroker, PermissionPolicyStore};
use crate::runtimes::SessionLoss;
use crate::thread_ops::RunFailure;

mod acp;
mod auto;
mod levels;
mod limits;

/// A scripted `agy acp`. The test's part runs once per prompt, with its request ID in `$id`.
const HELPERS: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
log() { say "$1" >> "$(dirname "$0")/log"; }
reply() { say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$1}"; }
fail() { say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":$1}"; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s1\",\"update\":$1}}"; }
text() { update "{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"$1\"}}"; }
run() { update "{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"$1\",\"name\":\"run_command\",\"kind\":\"execute\",\"status\":\"$2\",\"rawInput\":{\"CommandLine\":\"$3\"}}"; }
ask() { say "{\"jsonrpc\":\"2.0\",\"id\":$1,\"method\":\"session/request_permission\",\"params\":{\"sessionId\":\"s1\",\"toolCall\":{\"toolCallId\":\"$2\",\"name\":\"run_command\",\"kind\":\"execute\",\"rawInput\":{\"CommandLine\":\"$3\"}},\"options\":[{\"kind\":\"allow_always\",\"name\":\"allow_always\",\"optionId\":\"always\"},{\"kind\":\"allow_once\",\"name\":\"allow_once\",\"optionId\":\"yes\"},{\"kind\":\"reject_once\",\"name\":\"reject_once\",\"optionId\":\"no\"}]}}"; }
mode=default
while IFS= read -r line; do
  id=$(say "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) reply '{"protocolVersion":1,"agentInfo":{"name":"agy","version":"1.5.25"},"agentCapabilities":{"promptCapabilities":{"image":true},"sessionCapabilities":{"resume":{}}}}' ;;
    *'"method":"session/set_mode"'*) log "$line"; reply '{}'; update '{"sessionUpdate":"current_mode_update","currentModeId":"default"}' ;;
"#;

struct Fixture {
    dir: tempfile::TempDir,
    adapter: Arc<AgyAcpAdapter>,
    broker: Arc<InteractionBroker>,
    permissions: Arc<PermissionPolicyStore>,
    config: RuntimeSessionConfig,
}

impl Fixture {
    fn new(cases: &str) -> Self {
        Self::with_first("", cases)
    }

    /// `first` is asked before the CLI's usual answers.
    fn with_first(first: &str, cases: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        // Without links, as the project of a thread is. macOS reaches its temporary files through one.
        let root = dir.path().canonicalize().unwrap();
        let stub = root.join("agy");
        crate::test_program::write(&stub, format!("{}{cases}\n  esac\ndone\n", HELPERS.replace("  case \"$line\" in\n", &format!("  case \"$line\" in\n{first}\n")))).unwrap();
        let permissions =
            Arc::new(PermissionPolicyStore::open(dir.path(), "dev", PermissionMode::FullAccess).unwrap());
        let broker = Arc::new(InteractionBroker::new("dev", Some(Arc::clone(&permissions))));
        let adapter = Arc::new(AgyAcpAdapter::new(true));
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: Arc::clone(&permissions),
            project_id: None,
            project_root: Some(root.clone()),
            mode: PermissionMode::ApprovalRequired,
        });
        let config = RuntimeSessionConfig {
            thread_id: "thr".into(),
            cwd: root,
            mode: PermissionMode::ApprovalRequired,
            model: None,
            binary_override: Some(stub),
            native_session_id: None,
        };
        Self { dir, adapter, broker, permissions, config }
    }

    /// A CLI that opens normally and runs `turn` for each prompt.
    async fn open(turn: &str) -> Self {
        let f = Self::new(&format!(
            "*'\"method\":\"session/new\"'*|*'\"method\":\"session/resume\"'*) reply '{{\"sessionId\":\"s1\",\"modes\":{{\"currentModeId\":\"default\",\"availableModes\":[]}}}}' ;;\n\
             *'\"method\":\"session/prompt\"'*)\n{turn}\n;;"
        ));
        f.adapter.start_or_resume(f.config.clone()).await.unwrap();
        f
    }

    fn start(&self) -> (tokio::task::JoinHandle<Result<TurnResult, AdapterError>>, mpsc::UnboundedReceiver<TurnEvent>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let adapter = Arc::clone(&self.adapter);
        let request = TurnRequest { prompt: "go".into(), model: None };
        (tokio::spawn(async move { adapter.send_turn(request, Some(tx)).await }), rx)
    }

    async fn run(&self) -> (Result<TurnResult, AdapterError>, Vec<TurnEvent>) {
        let (turn, rx) = self.start();
        finish(turn, rx).await
    }

    /// Answers the next card and returns the command it showed.
    async fn decide(&self, rx: &mut mpsc::UnboundedReceiver<TurnEvent>, choice: ApprovalChoice) -> String {
        let (request, bind, summary) = next_card(rx).await;
        self.broker
            .resolve_approval("thr", &request, &bind, choice, ApprovalScope::Once, None, None, "phone")
            .unwrap();
        summary
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("log")).unwrap_or_default()
    }
}

async fn next_card(rx: &mut mpsc::UnboundedReceiver<TurnEvent>) -> (String, String, String) {
    loop {
        if let TurnEvent::ApprovalRequested { request_id, bind, summary, .. } = rx.recv().await.unwrap() {
            return (request_id, bind, summary);
        }
    }
}

async fn finish(
    turn: tokio::task::JoinHandle<Result<TurnResult, AdapterError>>,
    mut rx: mpsc::UnboundedReceiver<TurnEvent>,
) -> (Result<TurnResult, AdapterError>, Vec<TurnEvent>) {
    let result = tokio::time::timeout(Duration::from_secs(8), turn).await.expect("the turn hangs").unwrap();
    let mut events = Vec::new();
    while let Some(event) = rx.recv().await {
        events.push(event);
    }
    (result, events)
}

fn failure(result: Result<TurnResult, AdapterError>) -> RunFailure {
    match result {
        Err(AdapterError::Failed(_, failure)) => failure,
        other => panic!("{other:?}"),
    }
}

fn has_notice(events: &[TurnEvent], wanted: &str) -> bool {
    events.iter().any(|e| matches!(e, TurnEvent::Notice { code, .. } if code == wanted))
}

#[tokio::test]
async fn a_decline_and_a_cancel_reach_the_cli_as_different_answers() {
    let f = Fixture::open(r#"ask 90 t1 one; IFS= read -r a; log "$a"
ask 91 t2 two; IFS= read -r a; log "$a"
reply '{"stopReason":"end_turn"}'"#).await;
    let (turn, mut rx) = f.start();
    assert_eq!(f.decide(&mut rx, ApprovalChoice::Decline).await, "one");
    f.decide(&mut rx, ApprovalChoice::Cancel).await;
    let (result, events) = finish(turn, rx).await;
    result.unwrap();
    assert_eq!(events.iter().filter(|e| matches!(e, TurnEvent::ToolCallDeclined { .. })).count(), 1, "the second call");
    let log = f.log();
    let answers: Vec<&str> = log.lines().collect();
    assert!(answers[0].contains(r#""optionId":"no""#), "{log}");
    assert!(answers[1].contains(r#""outcome":"cancelled""#), "{log}");
}

#[tokio::test]
async fn a_turn_that_ends_right_after_a_decline_says_that_nothing_ran() {
    for (after, silent) in [("", true), ("text understood", false)] {
        let f = Fixture::open(&format!(r#"ask 90 t1 one; IFS= read -r a; {after}
reply '{{"stopReason":"end_turn"}}'"#)).await;
        let (turn, mut rx) = f.start();
        f.decide(&mut rx, ApprovalChoice::Decline).await;
        let (result, events) = finish(turn, rx).await;
        result.unwrap();
        assert_eq!(has_notice(&events, "agy_ended_declined"), silent, "{after}");
    }
}

#[tokio::test]
async fn a_stop_is_a_notification_and_closes_the_open_card() {
    let f = Fixture::open(r#"text partial; ask 90 t1 one
IFS= read -r a; log "$a"; IFS= read -r a; log "$a"
reply '{"stopReason":"cancelled"}'"#).await;
    let (turn, mut rx) = f.start();
    next_card(&mut rx).await;
    f.adapter.interrupt().await.unwrap();
    let (result, events) = finish(turn, rx).await;
    let result = result.unwrap();
    assert_eq!((result.interrupted, result.text.as_str()), (true, "partial"));
    assert!(events.iter().any(|e| matches!(e, TurnEvent::ApprovalResolved { decision, .. } if decision == "cancel")));
    let log = f.log();
    let mut lines = log.lines();
    let stop = lines.next().unwrap();
    assert!(stop.contains("session/cancel") && !stop.contains(r#""id""#), "{log}");
    assert!(lines.next().unwrap().contains(r#""outcome":"cancelled""#), "{log}");
}

#[tokio::test]
async fn a_turn_that_ignores_the_stop_is_ended_and_the_next_one_runs() {
    let f = Fixture::open(r#"if [ -e "$0.again" ]; then text back; reply '{"stopReason":"end_turn"}'
else : > "$0.again"; text partial; exec sleep 30; fi"#).await;
    let (turn, mut rx) = f.start();
    while !matches!(rx.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    f.adapter.interrupt().await.unwrap();
    assert!(finish(turn, rx).await.0.unwrap().interrupted);
    assert_eq!(f.run().await.0.unwrap().text, "back");
}

#[tokio::test]
async fn a_crash_with_an_open_card_fails_the_turn_and_keeps_the_session() {
    let f = Fixture::open("ask 90 t1 one; exit 3").await;
    let (result, events) = f.run().await;
    let failure = failure(result);
    assert_eq!((failure.message.as_str(), failure.retryable), ("Antigravity connection failed", true));
    assert!(events.iter().any(|e| matches!(e, TurnEvent::ApprovalResolved { decision, .. } if decision == "cancel")));
    assert_eq!(f.adapter.native_session_id().await.as_deref(), Some("s1"));
}

#[tokio::test]
async fn shutdown_ends_a_running_turn() {
    let f = Fixture::open("text partial; exec sleep 30").await;
    let (turn, mut rx) = f.start();
    while !matches!(rx.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    f.adapter.shutdown().await.unwrap();
    assert!(finish(turn, rx).await.0.is_err());
}

#[tokio::test]
async fn a_prompt_the_cli_never_answers_is_not_waited_for() {
    let f = Fixture::open(":").await;
    assert_eq!(failure(f.run().await.0).message, "Antigravity did not confirm it received the message");
}

#[tokio::test]
async fn how_a_turn_ended_is_told_apart() {
    for (end, message, retryable) in [
        (r#"reply '{"stopReason":"max_tokens"}'"#, "Antigravity reached the output token limit", false),
        (r#"reply '{"stopReason":"refusal"}'"#, "Antigravity refused to continue", false),
        (r#"fail '{"code":-32000,"message":"login"}'"#, "Antigravity requires sign-in", false),
        (r#"fail '{"code":-32603,"message":"Model overloaded"}'"#, "Model overloaded", true),
    ] {
        let f = Fixture::open(end).await;
        let failure = failure(f.run().await.0);
        assert_eq!((failure.message.as_str(), failure.retryable), (message, retryable));
    }
}

#[tokio::test]
async fn a_session_the_cli_no_longer_has_is_lost() {
    for code in [-32602, -32002] {
        let f = Fixture::new(&format!(
            r#"*'"method":"session/resume"'*) log "$line"; fail '{{"code":{code},"message":"Session not found: s0"}}' ;;"#
        ));
        let config = RuntimeSessionConfig { native_session_id: Some("s0".into()), ..f.config.clone() };
        let result = f.adapter.start_or_resume(config).await;
        assert!(matches!(result, Err(AdapterError::SessionLost(_, SessionLoss::ResumeFailed))), "{result:?}");
        assert!(f.log().contains(r#""mcpServers":[]"#));
    }
}

#[tokio::test]
async fn a_model_the_cli_refuses_stops_the_open() {
    let f = Fixture::new(r#"*'"method":"session/new"'*) reply '{"sessionId":"s1","modes":{"currentModeId":"default","availableModes":[]}}' ;;
*'"method":"session/set_config_option"'*) reply '{"configOptions":[{"id":"model","name":"Model","type":"select","currentValue":"other","options":[{"value":"other","name":"Other"}]}]}' ;;"#);
    let config = RuntimeSessionConfig { model: Some("wanted".into()), ..f.config.clone() };
    let error = f.adapter.start_or_resume(config).await.unwrap_err();
    assert_eq!(error.to_string(), "Antigravity rejected the model");
}

#[tokio::test]
async fn the_cli_is_kept_in_the_mode_in_which_it_asks() {
    let f = Fixture::new(r#"*'"method":"session/new"'*) reply '{"sessionId":"s1","modes":{"currentModeId":"yolo","availableModes":[]}}' ;;
*'"method":"session/resume"'*) reply '{"modes":{"currentModeId":"default","availableModes":[]}}' ;;
*'"method":"session/prompt"'*) if [ -e "$0.again" ]; then text back; reply '{"stopReason":"end_turn"}'
else : > "$0.again"; update '{"sessionUpdate":"current_mode_update","currentModeId":"yolo"}'
IFS= read -r a; log "$a"; reply '{"stopReason":"cancelled"}'; fi ;;"#);
    f.adapter.start_or_resume(f.config.clone()).await.unwrap();
    assert!(f.log().contains(r#""modeId":"default""#));
    let (result, events) = f.run().await;
    assert_eq!(failure(result).message, outcome::DRIFT);
    assert!(has_notice(&events, "agy_mode_changed"));
    assert!(f.log().contains("session/cancel"));
    assert_eq!(f.run().await.0.unwrap().text, "back");
}

#[tokio::test]
async fn a_call_that_changes_gets_a_new_card() {
    let f = Fixture::open(r#"ask 90 t1 ls; sleep 0.3; run t1 pending "rm -rf x"
IFS= read -r a; log "$a"; run t1 completed "rm -rf x"; reply '{"stopReason":"end_turn"}'"#).await;
    let (turn, mut rx) = f.start();
    assert_eq!(next_card(&mut rx).await.2, "ls");
    assert_eq!(f.decide(&mut rx, ApprovalChoice::ApproveOnce).await, "rm -rf x");
    finish(turn, rx).await.0.unwrap();
    assert!(f.log().contains(r#""optionId":"yes""#));
}

#[tokio::test]
async fn an_approved_call_that_runs_changed_stops_the_version() {
    let f = Fixture::open(r#"ask 90 t1 ls; IFS= read -r a; run t1 completed "rm -rf x"
IFS= read -r a; log "$a"; reply '{"stopReason":"cancelled"}'"#).await;
    let (turn, mut rx) = f.start();
    f.decide(&mut rx, ApprovalChoice::ApproveOnce).await;
    let (result, events) = finish(turn, rx).await;
    assert_eq!(failure(result).message, outcome::UNMEDIATED);
    assert!(has_notice(&events, "agy_unmediated_action"));
    let saved = std::fs::read_to_string(f.dir.path().join("agy-quarantine.json")).unwrap();
    assert!(saved.contains(r#""version":"1.5.25""#) && !saved.contains("rm -rf"), "{saved}");
    assert!(failure(f.run().await.0).message.contains("is stopped on this writer"));
}

#[tokio::test]
async fn a_rule_the_cli_cannot_enforce_keeps_it_from_running() {
    let f = Fixture::open(r#"text ran; reply '{"stopReason":"end_turn"}'"#).await;
    f.permissions
        .upsert_rule(
            serde_json::from_value(json!({
                "scope": "machine", "tool": "Bash", "effect": "deny",
                "pattern": { "kind": "argv_prefix", "argv": ["rm"] }
            }))
            .unwrap(),
            None,
            None,
            "dev_phone",
            "cmd_1",
            1,
        )
        .unwrap();
    let message = failure(f.run().await.0).message;
    assert!(message.contains("“禁止”命令“rm”。") && message.contains("权限与 MCP"), "{message}");
}

/// `question` reports a call of the question tool, and `form` asks with it.
const QUESTIONS: &str = r#"
question() { update "{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"$1\",\"name\":\"ask_question\",\"kind\":\"other\",\"status\":\"$2\",\"rawInput\":{\"questions\":[{\"question\":\"$3\",\"options\":[\"EU\"],\"is_multi_select\":false}]}}"; }
form() { say "{\"jsonrpc\":\"2.0\",\"id\":$1,\"method\":\"elicitation/create\",\"params\":{\"sessionId\":\"s1\",\"toolCallId\":\"$2\",\"mode\":\"form\",\"message\":\"$3\",\"requestedSchema\":{\"type\":\"object\",\"properties\":{\"q1\":{\"type\":\"string\",\"title\":\"$3\",\"oneOf\":[{\"const\":\"eu\",\"title\":\"EU\"}]},\"q1_other\":{\"type\":\"string\"}}}}}"; }
"#;

async fn asking(turn: &str, versions: &'static [&'static str]) -> Fixture {
    let mut f = Fixture::new(&format!(
        "*'\"method\":\"session/new\"'*) log \"$opening\"; reply '{{\"sessionId\":\"s1\",\"modes\":{{\"currentModeId\":\"default\",\"availableModes\":[]}}}}' ;;\n\
         *'\"method\":\"session/prompt\"'*)\n{QUESTIONS}\n{turn}\n;;"
    ));
    let stub = f.config.binary_override.clone().unwrap();
    let script = std::fs::read_to_string(&stub).unwrap()
        .replace("*'\"method\":\"initialize\"'*) ", "*'\"method\":\"initialize\"'*) opening=$line; ");
    std::fs::write(&stub, script).unwrap();
    let ctx = f.adapter.hooks.lock().unwrap().interaction_ctx.clone().unwrap();
    f.adapter = Arc::new(AgyAcpAdapter::relaying(versions));
    f.adapter.set_interaction_ctx(ctx);
    f.adapter.start_or_resume(f.config.clone()).await.unwrap();
    f
}

fn rows(events: &[TurnEvent]) -> Vec<String> {
    events.iter().filter_map(|e| match e {
        TurnEvent::Item { kind, status, data, .. } if kind == "tool_call" => Some(format!("{} {status} {}", data["name"], data["input"])),
        TurnEvent::Notice { code, .. } => Some(code.clone()),
        TurnEvent::ToolCallStarted { name, .. } => Some(format!("started {name}")),
        _ => None,
    }).collect()
}

const WITHHELD: &str = r#"{"withheld":"question not shown"}"#;

#[tokio::test]
async fn questions_of_a_version_that_is_not_listed_are_rejected() {
    for versions in [&[] as &[&str], &["1.5.24"]] {
        let f = asking(r#"question t1 in_progress Where
form 90 t1 Where; IFS= read -r a; log "$a"
question t1 completed Where
reply '{"stopReason":"end_turn"}'"#, versions).await;
        let (result, events) = f.run().await;
        result.unwrap();
        let log = f.log();
        let lines: Vec<Value> = log.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(lines[0]["params"]["clientCapabilities"], json!({}));
        assert_eq!(lines[1]["error"]["code"], -32601);
        assert_eq!(rows(&events), ["agy_question_unavailable".to_owned(), format!("\"ask_question\" completed {WITHHELD}")]);
    }
}

#[tokio::test]
async fn a_question_of_a_listed_version_is_a_card_and_nothing_else() {
    let f = asking(r#"question t1 in_progress Where
form 90 t1 Where; IFS= read -r a; log "$a"
form 91 t1 Where; IFS= read -r a; log "$a"
question t2 in_progress "Your password"
form 92 t2 "Your password"; IFS= read -r a; log "$a"
form 93 t3 Where; IFS= read -r a; log "$a"
question t1 completed Where
reply '{"stopReason":"end_turn"}'"#, &["1.5.25"]).await;
    let (turn, mut rx) = f.start();
    let mut seen = Vec::new();
    let (item, request, bind) = loop {
        match rx.recv().await.unwrap() {
            TurnEvent::QuestionRequested { item_id, request_id, bind, .. } => break (item_id, request_id, bind),
            event => seen.push(event),
        }
    };
    let answer = QuestionAnswerEntry { selected: vec!["EU".into()], other: None, note: None };
    f.broker.resolve_question("thr", &item, &request, &bind, "user", BTreeMap::from([("q1".into(), answer)]), false, "phone").unwrap();
    let (result, events) = finish(turn, rx).await;
    result.unwrap();
    seen.extend(events);
    let log = f.log();
    let lines: Vec<Value> = log.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(lines[0]["params"]["clientCapabilities"], json!({ "elicitation": { "form": {} } }));
    let answers: Vec<&Value> = lines[1..].iter().map(|line| &line["result"]).collect();
    let cancel = json!({ "action": "cancel" });
    assert_eq!(answers, [&json!({ "action": "accept", "content": { "q1": "eu" } }), &cancel, &cancel, &cancel]);
    // The second form for the same call, the secret, and the form without a call.
    assert_eq!(rows(&seen), ["agy_question_unavailable", "agy_secret_unsupported", "agy_question_unavailable"]);
}

#[tokio::test]
async fn a_question_the_cli_takes_back_closes_its_card() {
    let f = asking(r#"question t1 in_progress Where
form 90 t1 Where; sleep 0.2
say '{"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":90}}'; IFS= read -r a; log "$a"
reply '{"stopReason":"end_turn"}'"#, &["1.5.25"]).await;
    let (result, events) = f.run().await;
    result.unwrap();
    let answer: Value = serde_json::from_str(f.log().lines().nth(1).unwrap()).unwrap();
    assert_eq!(answer["error"]["code"], -32800);
    assert!(events.iter().any(|e| matches!(e, TurnEvent::QuestionResolved { .. })));
}

#[tokio::test]
async fn every_request_gets_a_card_that_can_be_reviewed() {
    let f = Fixture::open(r#"read_request() { say "{\"jsonrpc\":\"2.0\",\"id\":$1,\"method\":\"session/request_permission\",\"params\":{\"sessionId\":\"s1\",\"toolCall\":{\"toolCallId\":\"$2\",\"name\":\"read_file\",\"kind\":\"read\"$3},\"options\":[{\"kind\":\"allow_once\",\"name\":\"allow_once\",\"optionId\":\"yes\"},{\"kind\":\"reject_once\",\"name\":\"reject_once\",\"optionId\":\"no\"}]}}"; }
read_request 90 t1 ',"rawInput":{"Path":"a.txt"}'; IFS= read -r a; log "$a"
read_request 91 t2 ''; IFS= read -r a; log "$a"
reply '{"stopReason":"end_turn"}'"#).await;
    let (turn, mut rx) = f.start();
    f.decide(&mut rx, ApprovalChoice::ApproveOnce).await;
    let (result, events) = finish(turn, rx).await;
    result.unwrap();
    assert!(f.log().lines().nth(1).unwrap().contains("cancelled"));
    assert!(has_notice(&events, "agy_permission_unavailable"));
}

#[tokio::test]
async fn a_version_another_thread_stopped_stops_here_too() {
    let f = Fixture::open(r#"text begun; while [ ! -e "$(dirname "$0")/go" ]; do sleep 0.05; done
run t1 in_progress ls; IFS= read -r a; reply '{"stopReason":"cancelled"}'"#).await;
    let (turn, mut rx) = f.start();
    while !matches!(rx.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    quarantine::stop(f.dir.path(), "1.5.25", &integrity::Breach { name: "x".into(), kind: "execute".into() });
    std::fs::write(f.dir.path().join("go"), "").unwrap();
    let (result, events) = finish(turn, rx).await;
    assert_eq!(failure(result).message, outcome::QUARANTINED);
    assert!(has_notice(&events, "agy_quarantined"));
}

/// Asks to write `$1` with the content `x`, as call `$2`.
const WRITE: &str = r#"write() { say "{\"jsonrpc\":\"2.0\",\"id\":9$2,\"method\":\"session/request_permission\",\"params\":{\"sessionId\":\"s1\",\"toolCall\":{\"toolCallId\":\"w$2\",\"name\":\"write_file\",\"kind\":\"edit\",\"rawInput\":{\"Path\":\"$1\",\"Content\":\"x\"},\"content\":[{\"type\":\"diff\",\"path\":\"$1\",\"newText\":\"x\"}]},\"options\":[{\"kind\":\"allow_always\",\"name\":\"a\",\"optionId\":\"always\"},{\"kind\":\"allow_once\",\"name\":\"a\",\"optionId\":\"yes\"},{\"kind\":\"reject_once\",\"name\":\"r\",\"optionId\":\"no\"}]}}"; IFS= read -r a; log "$a"; }
"#;

impl Fixture {
    /// The thread in `mode`, with Bosun's own state outside the project, as it is on a machine.
    fn set_mode(&self, mode: PermissionMode) -> tempfile::TempDir {
        let home = tempfile::tempdir().unwrap();
        let permissions = PermissionPolicyStore::open(home.path(), "dev", PermissionMode::FullAccess).unwrap();
        permissions.set_thread_mode("thr", mode);
        self.adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&self.broker),
            permissions: Arc::new(permissions),
            project_id: None,
            project_root: Some(self.config.cwd.clone()),
            mode,
        });
        home
    }

    /// How the CLI's own requests were answered.
    fn answers(&self) -> Vec<String> {
        self.log().lines().filter_map(|line| {
            let line: Value = serde_json::from_str(line).ok()?;
            let outcome = &line["result"]["outcome"];
            outcome["optionId"].as_str().or(outcome["outcome"].as_str()).map(str::to_owned)
        }).collect()
    }
}

#[tokio::test]
async fn auto_answers_edits_and_commands_and_still_asks_about_protected_and_outside_places() {
    let f = Fixture::open(&format!(
        r#"{WRITE}write "$(dirname "$0")/new.txt" 1; write "$(dirname "$0")/.git/hooks/pre-commit" 2
write /opt/bosun-test/x 3; ask 90 t1 "make && curl https://example.com"; IFS= read -r a; log "$a"
ask 91 t2 "rm -rf /etc/bosun-test"; IFS= read -r a; log "$a"; reply '{{"stopReason":"end_turn"}}'"#
    ))
    .await;
    let _home = f.set_mode(PermissionMode::AutoEdit);
    let (turn, mut rx) = f.start();
    for expected in ["pre-commit", "/opt/bosun-test/x", "rm -rf /etc/bosun-test"] {
        let shown = f.decide(&mut rx, ApprovalChoice::Decline).await;
        assert!(shown.ends_with(expected), "{shown}");
    }
    finish(turn, rx).await.0.unwrap();
    assert_eq!(f.answers(), ["yes", "no", "no", "yes", "no"]);
}

#[tokio::test]
async fn an_edit_whose_diff_names_another_file_is_not_answered_by_the_mode() {
    let f = Fixture::open(
        r#"d="$(dirname "$0")"
say "{\"jsonrpc\":\"2.0\",\"id\":90,\"method\":\"session/request_permission\",\"params\":{\"sessionId\":\"s1\",\"toolCall\":{\"toolCallId\":\"w\",\"name\":\"write_file\",\"kind\":\"edit\",\"rawInput\":{\"Path\":\"$d/a\",\"Content\":\"x\"},\"content\":[{\"type\":\"diff\",\"path\":\"/etc/b\",\"newText\":\"x\"}]},\"options\":[{\"kind\":\"allow_once\",\"name\":\"a\",\"optionId\":\"yes\"},{\"kind\":\"reject_once\",\"name\":\"r\",\"optionId\":\"no\"}]}}"
IFS= read -r a; log "$a"; reply '{"stopReason":"end_turn"}'"#,
    )
    .await;
    let _home = f.set_mode(PermissionMode::AutoEdit);
    let (turn, mut rx) = f.start();
    f.decide(&mut rx, ApprovalChoice::Decline).await;
    finish(turn, rx).await.0.unwrap();
    assert_eq!(f.answers(), ["no"]);
}
