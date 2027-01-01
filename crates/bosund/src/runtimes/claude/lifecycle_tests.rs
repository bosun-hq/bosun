use super::*;
use crate::runtimes::gateway::Gateway;
use crate::approvals::{InteractionBroker, PermissionPolicyStore};
use crate::runtimes::SessionLoss;

/// Replies of the scripted CLI. `$1` is always the JSON of one message.
const HELPERS: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
begin() { IFS= read -r _initialize; IFS= read -r prompt; say '{"type":"system","subtype":"init","session_id":"s1","model":"m"}'; }
text() { say "{\"type\":\"assistant\",\"session_id\":\"s1\",\"message\":{\"id\":\"m1\",\"model\":\"m\",\"content\":[{\"type\":\"text\",\"text\":\"$1\"}],\"usage\":{\"input_tokens\":7}}}"; }
result() { say "{\"type\":\"result\",\"subtype\":\"success\",\"uuid\":\"$1\",\"session_id\":\"s1\",\"is_error\":false,\"result\":\"$2\",\"num_turns\":1,\"total_cost_usd\":0.5,\"usage\":{\"input_tokens\":10,\"output_tokens\":2,\"cache_read_input_tokens\":3,\"cache_creation_input_tokens\":4}}"; }
ask() { say "{\"type\":\"control_request\",\"request_id\":\"$1\",\"request\":{\"subtype\":\"can_use_tool\",\"tool_name\":\"$2\",\"tool_use_id\":\"tu_$1\",\"input\":$3}}"; }
"#;

struct Fixture {
    dir: tempfile::TempDir,
    adapter: Arc<ClaudeAdapter>,
    broker: Arc<InteractionBroker>,
}

impl Fixture {
    async fn new(script: &str, session: Option<&str>) -> Self {
        Self::in_mode(PermissionMode::ApprovalRequired, script, session).await
    }

    async fn in_mode(mode: PermissionMode, script: &str, session: Option<&str>) -> Self {
        Self::with_settings(mode, script, session, json!({})).await
    }

    /// `settings` are the person's own settings of Claude Code.
    async fn with_settings(mode: PermissionMode, script: &str, session: Option<&str>, settings: Value) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config");
        std::fs::create_dir(&config).unwrap();
        std::fs::write(config.join("settings.json"), settings.to_string()).unwrap();
        let stub = dir.path().join("claude");
        crate::test_program::write(&stub, format!("{HELPERS}{script}")).unwrap();
        let permissions =
            Arc::new(PermissionPolicyStore::open(dir.path(), "dev", PermissionMode::FullAccess).unwrap());
        let broker = Arc::new(InteractionBroker::new("dev", Some(Arc::clone(&permissions))));
        let adapter = Arc::new(ClaudeAdapter::with_config_dir(config));
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions,
            project_id: None,
            project_root: Some(dir.path().to_path_buf()),
            mode,
        });
        adapter
            .start_or_resume(RuntimeSessionConfig {
                thread_id: "thr".into(),
                cwd: dir.path().to_path_buf(),
                mode,
                model: None,
                binary_override: Some(stub),
                native_session_id: session.map(str::to_owned),
            })
            .await
            .unwrap();
        Self { dir, adapter, broker }
    }

    fn start(&self) -> (tokio::task::JoinHandle<Result<TurnResult, AdapterError>>, mpsc::UnboundedReceiver<TurnEvent>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let adapter = Arc::clone(&self.adapter);
        let request = TurnRequest { prompt: "go".into(), model: None };
        (tokio::spawn(async move { adapter.send_turn(request, Some(tx)).await }), rx)
    }

    async fn run(&self) -> (Result<TurnResult, AdapterError>, Vec<TurnEvent>) {
        let (turn, mut rx) = self.start();
        let result = tokio::time::timeout(BACKGROUND_LIMIT * 2, turn).await.expect("the turn hangs").unwrap();
        let mut events = Vec::new();
        while let Some(event) = rx.recv().await {
            events.push(event);
        }
        (result, events)
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("log")).unwrap_or_default()
    }
}

fn failure(result: Result<TurnResult, AdapterError>) -> RunFailure {
    match result {
        Err(AdapterError::Failed(_, failure)) => failure,
        other => panic!("{other:?}"),
    }
}

async fn next_approval(rx: &mut mpsc::UnboundedReceiver<TurnEvent>) -> (String, String) {
    loop {
        if let TurnEvent::ApprovalRequested { request_id, bind, .. } = rx.recv().await.unwrap() {
            return (request_id, bind);
        }
    }
}

#[tokio::test]
async fn the_reason_for_a_decline_reaches_claude() {
    let f = Fixture::new(r#"begin
ask r1 WebFetch '{"url":"https://example.com"}'
IFS= read -r answer; say "$answer" >> "$(dirname "$0")/log"
result u1 ok
"#, None).await;
    let (turn, mut rx) = f.start();
    let (request, bind) = next_approval(&mut rx).await;
    f.broker
        .resolve_approval(
            "thr", &request, &bind, ApprovalChoice::Decline, ApprovalScope::Once, None,
            Some("Use the docs instead".into()), "phone",
        )
        .unwrap();
    turn.await.unwrap().unwrap();
    let answer: Value = serde_json::from_str(&f.log()).unwrap();
    assert_eq!(answer["response"]["response"]["behavior"], "deny");
    assert_eq!(answer["response"]["response"]["message"], "The user declined this action and said: Use the docs instead");
    let declined = std::iter::from_fn(|| rx.try_recv().ok()).any(|e| matches!(e, TurnEvent::ToolCallDeclined { .. }));
    assert!(declined);
}

#[tokio::test]
async fn a_request_claude_takes_back_closes_its_card() {
    let f = Fixture::new(r#"begin
ask r1 WebFetch '{"url":"https://example.com"}'
sleep 0.3
say '{"type":"control_cancel_request","request_id":"r1"}'
sleep 0.3
result u1 ok
"#, None).await;
    let (result, events) = f.run().await;
    result.unwrap();
    assert!(events.iter().any(|e| matches!(e, TurnEvent::ApprovalResolved { decision, .. } if decision == "cancel")));
}

#[tokio::test]
async fn a_stopped_turn_is_interrupted_and_not_failed() {
    let f = Fixture::new(r#"begin
text partial
IFS= read -r stop
case "$stop" in *'"subtype":"interrupt"'*) ;; *) exit 9 ;; esac
say '{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"s1","errors":["aborted"]}'
"#, None).await;
    let (turn, mut rx) = f.start();
    while !matches!(rx.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    f.adapter.interrupt().await.unwrap();
    let result = turn.await.unwrap().unwrap();
    assert_eq!((result.interrupted, result.text.as_str()), (true, "partial"));
    assert_eq!(result.native_session_id.as_deref(), Some("s1"));
}

#[tokio::test]
async fn a_turn_that_ignores_the_stop_is_ended() {
    let f = Fixture::new("begin\ntext partial\nexec sleep 60\n", None).await;
    let (turn, mut rx) = f.start();
    while !matches!(rx.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    f.adapter.interrupt().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), turn).await.unwrap().unwrap().unwrap();
    assert!(result.interrupted);
}

#[tokio::test]
async fn a_repeated_stop_does_not_give_the_turn_more_time() {
    let f = Fixture::new("begin\nwhile :; do text more; sleep 0.05; done\n", None).await;
    let (turn, mut rx) = f.start();
    while !matches!(rx.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    let again = async {
        loop {
            f.adapter.interrupt().await.unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::select! {
        result = tokio::time::timeout(Duration::from_secs(5), turn) => assert!(result.unwrap().unwrap().unwrap().interrupted),
        () = again => {}
    }
}

#[tokio::test]
async fn shutdown_ends_a_running_turn() {
    let f = Fixture::new("begin\ntext partial\nexec sleep 60\n", None).await;
    let (turn, mut rx) = f.start();
    while !matches!(rx.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    tokio::time::timeout(Duration::from_secs(5), f.adapter.shutdown()).await.unwrap().unwrap();
    assert_eq!(failure(turn.await.unwrap()).class, FailureClass::TransportError);
}

#[tokio::test]
async fn a_crash_fails_the_turn_and_keeps_the_session() {
    let f = Fixture::new("begin\ntext partial\nexit 1\n", None).await;
    let (result, events) = f.run().await;
    let failure = failure(result);
    assert_eq!((failure.class, failure.retryable), (FailureClass::TransportError, true));
    assert!(events.iter().any(|e| matches!(e, TurnEvent::SessionStarted { native_session_id } if native_session_id == "s1")));
    assert_eq!(f.adapter.native_session_id().await.as_deref(), Some("s1"));
    assert!(!f.adapter.is_alive().await);
}

#[tokio::test]
async fn a_session_the_cli_no_longer_has_is_lost() {
    // The CLI leaves without reading its input, so writing the message can fail.
    let f = Fixture::new(r#"say '{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"old","errors":["No conversation found with session ID: old"]}'
exit 1
"#, Some("old")).await;
    let (result, events) = f.run().await;
    assert!(matches!(result, Err(AdapterError::SessionLost(RuntimeId::Claude, SessionLoss::ResumeFailed))), "{result:?}");
    assert!(!events.iter().any(|e| matches!(e, TurnEvent::Failed { .. })));
    assert_eq!(f.adapter.native_session_id().await, None);
}

#[tokio::test]
async fn a_usage_limit_names_its_window_and_reset() {
    let f = Fixture::new(r#"begin
say '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"five_hour","resetsAt":1900000000}}'
say '{"type":"assistant","error":"rate_limit","message":{"model":"<synthetic>","content":[{"type":"text","text":"You have hit your limit"}]}}'
say '{"type":"result","subtype":"success","is_error":true,"session_id":"s1","result":"You have hit your limit"}'
"#, None).await;
    let failure = failure(f.run().await.0);
    assert_eq!(failure.class, FailureClass::UsageLimit);
    assert_eq!(failure.reset_at, Some(Some(1_900_000_000_000)));
}

#[tokio::test]
async fn background_work_keeps_the_turn_open_until_claude_reports_it() {
    let f = Fixture::new(r#"begin
say '{"type":"assistant","message":{"id":"m1","model":"m","content":[{"type":"tool_use","id":"tu_a","name":"Agent","input":{"description":"look","prompt":"x"}}]}}'
say '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"k","task_type":"local_agent"}]}'
say '{"type":"system","subtype":"task_started","task_id":"k","tool_use_id":"tu_a","task_type":"local_agent"}'
say '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_a","content":"Async agent launched"}]}}'
text started
say '{"type":"system","subtype":"task_notification","task_id":"k","status":"completed","summary":"found it"}'
result u1 started
sleep 0.1
say '{"type":"system","subtype":"status","status":"requesting","session_id":"s1"}'
sleep 0.7
text reported
result u2 reported
"#, None).await;
    let (result, events) = f.run().await;
    assert_eq!(result.unwrap().text, "reported");
    let texts: Vec<&str> = events.iter().filter_map(|e| match e {
        TurnEvent::TextDelta { text } => Some(text.as_str()),
        TurnEvent::AssistantMessageCompleted { .. } => Some("|"),
        _ => None,
    }).collect();
    assert_eq!(texts, ["started", "|", "reported"]);
    let card = events.iter().rev().find_map(|e| match e {
        TurnEvent::Item { kind, status, data, .. } if kind == "subagent" => Some((status.as_str(), &data["result"])),
        _ => None,
    });
    assert_eq!(card, Some(("completed", &json!("found it"))));
    let usage = events.iter().find_map(|e| match e {
        TurnEvent::Item { kind, data, .. } if kind == "usage" => Some(data),
        _ => None,
    }).unwrap();
    assert_eq!(usage, &json!({ "input": 34, "cachedInput": 6, "output": 4, "turns": 2, "durationMs": 0, "model": "m", "costUsd": 0.5 }));
}

#[tokio::test]
async fn streamed_blocks_and_their_complete_copies_are_shown_once() {
    let f = Fixture::new(r#"begin
delta() { say "{\"type\":\"stream_event\",\"parent_tool_use_id\":null,\"event\":{\"type\":\"content_block_delta\",\"index\":$1,\"delta\":{\"type\":\"$2_delta\",\"$2\":\"$3\"}}}"; }
say '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}}'
delta 0 thinking hmm
say '{"type":"assistant","message":{"id":"m1","model":"m","content":[{"type":"thinking","thinking":"hmm"}]}}'
say '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
delta 1 text Hel
delta 1 text lo
text Hello
say '{"type":"assistant","message":{"id":"m1","model":"m","content":[{"type":"tool_use","id":"t1","name":"mcp__docs__find","input":{}}]}}'
say '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"found"}]}]}}'
text Done
result u1 Done
"#, None).await;
    let (result, events) = f.run().await;
    assert_eq!(result.unwrap().text, "Done");
    let shown: Vec<String> = events.iter().filter_map(|e| match e {
        TurnEvent::TextDelta { text } => Some(text.clone()),
        TurnEvent::ReasoningCompleted { text, .. } => Some(format!("thought {}", text.as_deref()?)),
        TurnEvent::ToolCallStarted { kind, name, .. } => Some(format!("{kind}:{name}")),
        TurnEvent::ToolCallCompleted { output, .. } => Some(output.to_string()),
        _ => None,
    }).collect();
    assert_eq!(shown, ["thought hmm", "Hel", "lo", "docs:find", "\"found\"", "Done"]);
}

#[tokio::test]
async fn a_chosen_way_to_pay_is_proven_before_the_prompt_is_sent() {
    let script = |source: &str| format!(r#"IFS= read -r _initialize
say '{{"type":"control_response","response":{{"subtype":"success","request_id":"i","response":{{"account":{{{source}}}}}}}}}'
IFS= read -r prompt || exit 0
say "$prompt" >> "$(dirname "$0")/log"
say '{{"type":"system","subtype":"init","session_id":"s1","model":"m"}}'
result u1 ok
"#);
    for (source, allowed) in [
        (r#""tokenSource":"claude.ai","subscriptionType":"max""#, true),
        (r#""tokenSource":"none","apiKeySource":"ANTHROPIC_API_KEY""#, false),
        (r#""tokenSource":"none""#, false),
    ] {
        let f = Fixture::new(&script(source), None).await;
        let prefs = crate::prs::MachinePreferencesStore::open(f.dir.path()).unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        prefs.handle_runtime_billing_set(&json!({ "op": "runtime_billing_set", "runtime": "claude",
            "mode": "subscription", "ifRevision": 0, "expiresAt": now + 60_000 }), now).unwrap();
        f.adapter.set_billing_gate(Arc::new(BillingGate {
            prefs: Arc::new(prefs),
            events: Arc::new(crate::store::EventStore::open_in_memory().unwrap()),
            thread: "thr".into(),
            runtime: RuntimeId::Claude,
        }));
        let (result, _) = f.run().await;
        assert_eq!(!f.log().is_empty(), allowed, "{source}");
        if allowed {
            result.unwrap();
        } else {
            assert_eq!(failure(result).code, Some("billing_unverified"));
        }
    }
}

#[tokio::test]
async fn a_process_gets_the_saved_key_until_the_subscription_is_back() {
    let f = Fixture::new("exit 0", None).await;
    let prefs = Arc::new(crate::prs::MachinePreferencesStore::open(f.dir.path()).unwrap());
    f.adapter.set_billing_gate(Arc::new(BillingGate {
        prefs: Arc::clone(&prefs),
        events: Arc::new(crate::store::EventStore::open_in_memory().unwrap()),
        thread: "thr".into(),
        runtime: RuntimeId::Claude,
    }));
    let config = f.adapter.state.lock().await.config.clone().unwrap();
    let key = || f.adapter.launch(&config).unwrap().env.get("ANTHROPIC_API_KEY").cloned();
    assert_eq!(key(), None);
    prefs.save_key(RuntimeId::Claude, Some((crate::secrets::SecretBytes::new(b"sk-ant-test".to_vec()), None))).unwrap();
    assert_eq!(key().as_deref(), Some("sk-ant-test"));
    let gateway = Gateway::parse(RuntimeId::Claude, "https://gateway.example/v1", &json!(["m1", "m2"])).unwrap();
    let asked = RuntimeSessionConfig { model: Some("opus".to_owned()), ..config.clone() };
    for (bearer, with, without) in [(false, "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"), (true, "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY")] {
        let secret = crate::secrets::SecretBytes::new(b"sk-gateway".to_vec());
        prefs.save_key(RuntimeId::Claude, Some((secret, Some(Gateway { bearer, ..gateway.clone() })))).unwrap();
        let launch = f.adapter.launch(&asked).unwrap();
        let value = |name: &str| launch.env.get(name).map(String::as_str);
        assert_eq!((value(with), value(without)), (Some("sk-gateway"), None));
        assert_eq!(value("ANTHROPIC_BASE_URL"), Some("https://gateway.example"));
        assert_eq!((value(MANAGED_PROVIDER), value("ANTHROPIC_DEFAULT_HAIKU_MODEL")), (Some("1"), Some("m1")));
        assert_eq!(value("CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING"), None);
        assert!(launch.args.windows(2).any(|pair| pair == ["--model", "m1"]), "{:?}", launch.args);
    }
    prefs.save_key(RuntimeId::Claude, None).unwrap();
    assert_eq!(key(), None);
}

/// `$steered` is the second message. The first result names the first message, as the CLI does.
const STEERED: &str = r#"
id() { printf '%s' "$1" | sed 's/.*"uuid":"\([^"]*\)".*/\1/'; }
answer() { say "{\"type\":\"result\",\"subtype\":\"success\",\"uuid\":\"$1\",\"session_id\":\"s1\",\"is_error\":false,\"result\":\"$2\",\"terminal_reason\":\"aborted_streaming\",\"user_message_uuids\":[\"$(id "$3")\"],\"usage\":{\"input_tokens\":10,\"output_tokens\":2}}"; }
begin
text partial
IFS= read -r steered; say "$steered" >> "$(dirname "$0")/log"
"#;

async fn until_text(rx: &mut mpsc::UnboundedReceiver<TurnEvent>) {
    while !matches!(rx.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
}

#[tokio::test]
async fn a_message_joins_the_running_turn() {
    let f = Fixture::new(&format!("{STEERED}answer u1 '' \"$prompt\"\nsleep 0.2\ntext second\nanswer u2 second \"$steered\"\ncat > /dev/null\n"), None).await;
    let (turn, mut rx) = f.start();
    until_text(&mut rx).await;
    f.adapter.steer("itm", "also this".into(), Vec::new()).await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(8), turn).await.unwrap().unwrap().unwrap();
    assert_eq!((result.text.as_str(), result.interrupted), ("second", false));
    let sent: Value = serde_json::from_str(&f.log()).unwrap();
    assert_eq!((&sent["message"]["content"], &sent["priority"]), (&json!("also this"), &json!("now")));
    let late = f.adapter.steer("itm", "too late".into(), Vec::new()).await;
    assert!(matches!(late, Err(AdapterError::Unavailable(..))), "{late:?}");
}

#[tokio::test]
async fn a_message_the_cli_never_answers_fails_the_turn() {
    let f = Fixture::new(&format!("{STEERED}answer u1 '' \"$prompt\"\n"), None).await;
    let (turn, mut rx) = f.start();
    until_text(&mut rx).await;
    f.adapter.steer("itm", "also this".into(), Vec::new()).await.unwrap();
    assert_eq!(failure(turn.await.unwrap()).class, FailureClass::TransportError);
}

#[tokio::test]
async fn a_stopped_turn_takes_no_more_messages() {
    let f = Fixture::new("begin\ntext partial\nexec sleep 60\n", None).await;
    let (turn, mut rx) = f.start();
    until_text(&mut rx).await;
    f.adapter.interrupt().await.unwrap();
    let refused = f.adapter.steer("itm", "also this".into(), Vec::new()).await;
    assert!(matches!(refused, Err(AdapterError::Unavailable(..))), "{refused:?}");
    assert!(turn.await.unwrap().unwrap().interrupted);
}

/// Recorded from `claude` 2.1.358: the result comes at once, and the agent works on.
const AGENT: &str = r#"begin
say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m1","model":"m","content":[{"type":"tool_use","id":"tu_a","name":"Agent","input":{"description":"look","prompt":"x","run_in_background":true}}]}}'
say '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"k","task_type":"local_agent","subagent_type":"general-purpose","description":"look"}]}'
say '{"type":"system","subtype":"task_started","task_id":"k","tool_use_id":"tu_a","is_backgrounded":true,"task_type":"local_agent"}'
say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"tu_a","content":"Async agent launched successfully."}]}}'
text started
result u1 started
"#;
const WORKS: &str = r#"say '{"type":"assistant","parent_tool_use_id":"tu_a","agent_id":"k","message":{"id":"m2","model":"m","content":[{"type":"tool_use","id":"tu_b","name":"Bash","input":{"command":"x"}}]}}'
"#;
const REPORT: &str = r#"
say "{\"type\":\"system\",\"subtype\":\"task_updated\",\"task_id\":\"k\",\"patch\":{\"status\":\"$state\"}}"
say "{\"type\":\"system\",\"subtype\":\"task_notification\",\"task_id\":\"k\",\"tool_use_id\":\"tu_a\",\"status\":\"$state\",\"summary\":\"found it\"}"
say '{"type":"system","subtype":"background_tasks_changed","tasks":[]}'
"#;
const FOLLOW_UP: &str = r#"
say '{"type":"system","subtype":"init","session_id":"s1","model":"m"}'
text reported
say '{"type":"result","subtype":"success","uuid":"u2","session_id":"s1","is_error":false,"result":"reported","origin":{"kind":"task-notification"},"queued_turn_count":0}'
"#;

#[tokio::test]
async fn a_background_agent_can_still_ask_after_the_result() {
    // The answer only arrives when the input stays open, and the person takes a while.
    let f = Fixture::new(&format!(r#"{AGENT}
sleep 0.8
{WORKS}ask r1 WebFetch '{{"url":"https://example.com"}}'
IFS= read -r answer || exit 9
say "$answer" >> "$(dirname "$0")/log"
state=completed
{REPORT}{FOLLOW_UP}cat > /dev/null
"#), None).await;
    let (turn, mut rx) = f.start();
    let (request, bind) = next_approval(&mut rx).await;
    tokio::time::sleep(BACKGROUND_LIMIT + Duration::from_millis(500)).await;
    f.broker
        .resolve_approval("thr", &request, &bind, ApprovalChoice::ApproveOnce, ApprovalScope::Once, None, None, "phone")
        .unwrap();
    let result = tokio::time::timeout(Duration::from_secs(8), turn).await.unwrap().unwrap().unwrap();
    assert_eq!(result.text, "reported");
    assert!(f.log().contains(r#""behavior":"allow""#), "{}", f.log());
}

#[tokio::test]
async fn silent_background_work_does_not_hold_the_turn_forever() {
    let f = Fixture::new(&format!("{AGENT}{WORKS}cat > /dev/null\n"), None).await;
    assert_eq!(f.run().await.0.unwrap().text, "started");
}

#[tokio::test]
async fn a_stop_ends_background_work_after_the_result() {
    let f = Fixture::new(&format!(r#"{AGENT}
IFS= read -r stop
say "$stop" >> "$(dirname "$0")/log"
state=stopped
{REPORT}cat > /dev/null
"#), None).await;
    let (turn, mut rx) = f.start();
    until_text(&mut rx).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    f.adapter.interrupt().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(3), turn).await.unwrap().unwrap().unwrap();
    assert_eq!((result.interrupted, result.text.as_str()), (true, "started"));
    let stop: Value = serde_json::from_str(&f.log()).unwrap();
    // Without it the CLI answers the messages that still wait, after the stop.
    assert_eq!(stop["request"], json!({ "subtype": "interrupt", "cancel_queued": true }));
}

#[tokio::test]
async fn a_cli_that_does_not_take_the_permission_hook_runs_nothing() {
    for reply in [
        r#""subtype":"error","request_id":"'"$id"'","error":"bad hooks""#,
        r#""subtype":"success","request_id":"'"$id"'","response":{"hooks_applied":false}"#,
    ] {
        let f = Fixture::new(&format!(r#"IFS= read -r initialize
id=$(printf '%s' "$initialize" | sed 's/.*"request_id":"\([^"]*\)".*/\1/')
say '{{"type":"control_response","response":{{{reply}}}}}'
text unguarded
result u1 unguarded
cat > /dev/null
"#), None).await;
        let (result, events) = f.run().await;
        let failure = failure(result);
        assert_eq!((failure.class, failure.retryable), (FailureClass::RuntimeUnavailable, false));
        assert!(!events.iter().any(|e| matches!(e, TurnEvent::TextDelta { .. })));
    }
}

#[tokio::test]
async fn the_permission_hook_blocks_when_it_cannot_answer() {
    let f = Fixture::new(r#"IFS= read -r initialize; say "$initialize" >> "$(dirname "$0")/log"
IFS= read -r prompt
result u1 ok
"#, None).await;
    f.run().await.0.unwrap();
    let sent: Value = serde_json::from_str(&f.log()).unwrap();
    assert_eq!(sent["request"]["hooks"], json!({ "PreToolUse": [{ "hookCallbackIds": ["bosun"], "onFailure": "block" }] }));
}

#[tokio::test]
async fn an_mcp_question_is_cancelled_and_a_secret_one_is_explained() {
    for (field, warned) in [(r#""format":"password""#, true), (r#""title":"Name""#, false)] {
        let f = Fixture::new(&format!(r#"begin
say '{{"type":"control_request","request_id":"r1","request":{{"subtype":"elicitation","mcp_server_name":"el","message":"Give it","mode":"form","requested_schema":{{"type":"object","properties":{{"k":{{"type":"string",{field}}}}}}}}}}}'
IFS= read -r answer; say "$answer" >> "$(dirname "$0")/log"
result u1 ok
"#), None).await;
        let (result, events) = f.run().await;
        result.unwrap();
        let answer: Value = serde_json::from_str(&f.log()).unwrap();
        assert_eq!(answer["response"], json!({ "subtype": "success", "request_id": "r1", "response": { "action": "cancel" } }));
        let notice = events.iter().any(|e| matches!(e, TurnEvent::Notice { code, .. } if code == "native_secret_unsupported"));
        assert_eq!(notice, warned);
    }
}

#[tokio::test]
async fn a_cli_that_cannot_start_keeps_the_session_and_says_why() {
    let f = Fixture::new(r#"say '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"session_id":"never-opened","errors":["Configuration error in /home/me/.claude.json: JSON Parse error"],"startup_failure_reason":"config_file_invalid"}'
exit 1
"#, Some("mine")).await;
    let (result, events) = f.run().await;
    let failure = failure(result);
    assert_eq!((failure.class, failure.retryable), (FailureClass::RuntimeUnavailable, false));
    assert_eq!(failure.message, "Claude Code could not start (config_file_invalid)");
    assert_eq!(f.adapter.native_session_id().await.as_deref(), Some("mine"));
    assert!(!events.iter().any(|e| matches!(e, TurnEvent::SessionStarted { .. })));
}

#[tokio::test]
async fn an_error_claude_recovers_from_does_not_fail_the_turn() {
    let f = Fixture::new(r#"begin
say '{"type":"assistant","error":"server_error","message":{"model":"<synthetic>","content":[{"type":"text","text":"API Error: Overloaded"}]}}'
text fine
result u1 fine
"#, None).await;
    assert_eq!(f.run().await.0.unwrap().text, "fine");
}

#[tokio::test]
async fn text_cut_off_by_a_retry_is_a_record_of_its_own() {
    // Recorded: a stream that breaks off sends no complete copy of its text.
    let f = Fixture::new(r#"begin
delta() { say "{\"type\":\"stream_event\",\"parent_tool_use_id\":null,\"event\":{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"$1\"}}}"; }
delta half
say '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
say '{"type":"stream_event","event":{"type":"message_stop"},"abandoned_blocks":{"from_block_index":0}}'
say '{"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":1,"error_status":null,"error":"unknown"}'
text whole
result u1 whole
"#, None).await;
    let (result, events) = f.run().await;
    assert_eq!(result.unwrap().text, "whole");
    let shown: Vec<&str> = events.iter().filter_map(|e| match e {
        TurnEvent::TextDelta { text } => Some(text.as_str()),
        TurnEvent::AssistantMessageCompleted { .. } => Some("|"),
        _ => None,
    }).collect();
    assert_eq!(shown, ["half", "|", "whole"]);
}

#[tokio::test]
async fn a_file_is_shown_while_claude_writes_it() {
    let f = Fixture::new(r#"begin
ev() { say "{\"type\":\"stream_event\",\"parent_tool_use_id\":null,\"event\":$1}"; }
start() { ev "{\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"$1\",\"name\":\"Write\",\"input\":{}}}"; }
piece() { ev "{\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"$1\"}}"; }
ev '{"type":"message_start","message":{"id":"m1"}}'
start t0
piece '{\"file_path\":\"/none/a.md\",\"content\":\"li'
ev '{"type":"message_start","message":{"id":"m2"}}'
start t1
piece '{\"file_path\":\"/none'
piece '/a.md\",\"content\":\"one'
piece 'x'
piece ' and two and three and four and five'
say '{"type":"assistant","message":{"id":"m2","model":"m","content":[{"type":"tool_use","id":"t1","name":"Write","input":{"file_path":"/none/a.md","content":"all of it"}}]}}'
ev '{"type":"content_block_stop","index":1}'
say '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}'
text Done
result u1 Done
"#, None).await;
    let (result, events) = f.run().await;
    assert_eq!(result.unwrap().text, "Done");
    let last = |changes: &Value| changes[0]["diff"].as_str().unwrap().lines().filter(|l| l.starts_with('+')).last().unwrap().to_owned();
    let shown: Vec<String> = events.iter().filter_map(|e| match e {
        TurnEvent::ToolCallStarted { call_id, input, .. } => Some(format!("{call_id} starts {}", last(&input["changes"]))),
        TurnEvent::FileChangeUpdated { call_id, changes } => Some(format!("{call_id} {}", last(changes))),
        TurnEvent::ToolCallCompleted { call_id, is_error, .. } => Some(format!("{call_id} failed {is_error}")),
        _ => None,
    }).collect();
    assert_eq!(shown, ["t0 starts +li", "t0 failed true", "t1 starts +one", "t1 +onex and two and three and four and five",
        "t1 +all of it", "t1 failed false"]);
}

#[test]
fn plan_mode_asks_bosun_instead_of_a_classifier() {
    let config = RuntimeSessionConfig {
        thread_id: "thr".into(),
        cwd: "/".into(),
        mode: PermissionMode::ReadOnly,
        model: None,
        binary_override: None,
        native_session_id: None,
    };
    let args = build_claude_args_with_extras(&config, &RuntimeSessionExtras::default(), true);
    let settings = args.windows(2).find(|w| w[0] == "--settings").unwrap();
    assert_eq!(serde_json::from_str::<Value>(&settings[1]).unwrap()["useAutoModeDuringPlan"], false);
}

#[tokio::test]
async fn the_steps_of_the_agent_are_a_list_and_not_tool_calls() {
    let f = Fixture::new(r#"begin
say '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"TaskCreate","input":{"subject":"Read","description":"d"}}]}}'
say '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"Task #1 created"}]},"tool_use_result":{"task":{"id":"1","subject":"Read"}}}'
say '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"TaskUpdate","input":{"taskId":"1","status":"in_progress"}}]}}'
say '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t2","content":"Updated task #1"}]},"tool_use_result":{"success":true}}'
result u1 done
"#, None).await;
    let (_, events) = f.run().await;
    let shown: Vec<_> = events.iter().filter_map(|event| match event {
        TurnEvent::PlanUpdated { steps, .. } => Some(json!(steps)),
        TurnEvent::ToolCallStarted { .. } | TurnEvent::ToolCallCompleted { .. } => panic!("{event:?}"),
        _ => None,
    }).collect();
    assert_eq!(shown, [json!([{ "text": "Read", "status": "pending" }]), json!([{ "text": "Read", "status": "running" }])]);
}

#[tokio::test]
async fn a_version_that_is_too_old_is_named() {
    let old = r#"[ "$1" = --version ] && { echo '2.1.30 (Claude Code)'; exit; }
echo "error: unknown option '--effort'" >&2; exit 1
"#;
    let reason = failure(Fixture::new(old, None).await.run().await.0);
    assert_eq!(reason.class, FailureClass::RuntimeUnavailable);
    assert!(reason.message.contains("2.1.30") && reason.message.contains(CLAUDE_MINIMUM_VERSION), "{}", reason.message);
    let current = failure(Fixture::new(&old.replace("2.1.30", "2.1.38"), None).await.run().await.0);
    assert_eq!(current.class, FailureClass::TransportError);
}

#[tokio::test]
async fn an_mcp_server_that_fails_is_named_once() {
    let init = r#"say '{"type":"system","subtype":"init","session_id":"s1","model":"m","mcp_servers":[{"name":"search","status":"failed"},{"name":"files","status":"connected"},{"name":"slow","status":"pending"}]}'"#;
    let f = Fixture::new(&format!("IFS= read -r _\nwhile IFS= read -r _; do {init}; text hi; result r1 hi; done"), None).await;
    let mut notices = Vec::new();
    for _ in 0..2 {
        let (result, events) = f.run().await;
        result.unwrap();
        notices.extend(events.into_iter().filter_map(|event| match event {
            TurnEvent::Notice { code, text, .. } => Some((code, text)),
            _ => None,
        }));
    }
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert!(notices[0].0 == "mcp_server_failed" && notices[0].1.contains("“search”"), "{notices:?}");
}

/// In automatic mode Claude Code checks calls itself if it can, and a person sees what it leaves open. Otherwise it
/// goes back to the mode in which Bosun decides.
#[tokio::test]
async fn automatic_mode_is_left_to_the_check_of_claude_where_it_has_one() {
    const DENIED: &str = r#"say '{"type":"system","subtype":"permission_denied","tool_name":"Bash","tool_use_id":"x","decision_reason_code":"auto_mode_no_check_in_session"}'"#;
    for (version, provider, event, back) in [
        ("2.1.345", "firstParty", "", false),
        ("2.1.344", "firstParty", "", true),
        ("2.1.358", "bedrock", "", true),
        ("2.1.358", "firstParty", DENIED, true),
    ] {
        let case = format!("{version} {provider} {event}");
        // Claude Code marks the whole turn as an error for the call that it refused.
        let end = if event.is_empty() { "result u1 ok" } else {
            r#"say '{"type":"result","subtype":"success","uuid":"u1","session_id":"s1","is_error":true,"result":"ok","errors":["Auto mode could not check some actions Claude tried, so they did not run: Bash. [auto_mode_unchecked]"],"usage":{"input_tokens":10}}'"#
        };
        let script = format!(r#"log() {{ say "$1" >> "$(dirname "$0")/log"; }}
hook() {{ say "{{\"type\":\"control_request\",\"request_id\":\"$1\",\"request\":{{\"subtype\":\"hook_callback\",\"input\":{{\"hook_event_name\":\"PreToolUse\",\"permission_mode\":\"$2\",\"tool_name\":\"Bash\",\"tool_use_id\":\"tu_r1\",\"tool_input\":{{\"command\":\"make\"}}}}}}}}"; IFS= read -r a; log "$a"; }}
IFS= read -r _initialize; IFS= read -r a; log "$a"; IFS= read -r _prompt
say '{{"type":"control_response","response":{{"subtype":"success","request_id":"ini_1","response":{{"claude_code_version":"{version}","account":{{"apiProvider":"{provider}"}}}}}}}}'
say '{{"type":"system","subtype":"init","session_id":"s1","model":"m"}}'
{event}
mode=auto
if {back}; then IFS= read -r a; log "$a"; mode=acceptEdits; fi
hook h1 $mode
ask r1 Bash '{{"command":"make"}}'; IFS= read -r a; log "$a"
{end}
"#);
        let f = Fixture::in_mode(PermissionMode::AutoEdit, &script, None).await;
        let (turn, mut rx) = f.start();
        if !back {
            let (request, bind) = next_approval(&mut rx).await;
            f.broker.resolve_approval("thr", &request, &bind, ApprovalChoice::ApproveOnce, ApprovalScope::Once, None, None, "phone").unwrap();
        }
        let answer = tokio::time::timeout(Duration::from_secs(20), turn).await.expect(&case).unwrap().unwrap();
        assert_eq!(answer.text, "ok", "{case}");
        let events: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert!(!events.iter().any(|e| matches!(e, TurnEvent::ApprovalRequested { .. })), "{case}");
        let told = events.iter().any(|e| matches!(e, TurnEvent::Notice { code, .. } if code == "claude_review_unavailable"));
        assert_eq!(told, !event.is_empty(), "{case}");
        let log: Vec<Value> = f.log().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        let modes: Vec<_> = log.iter().filter_map(|line| line["request"]["mode"].as_str()).collect();
        assert_eq!(modes, if back { vec!["auto", "acceptEdits"] } else { vec!["auto"] }, "{case}");
        let hook = &log[log.len() - 2]["response"]["response"];
        assert_eq!(hook["hookSpecificOutput"]["permissionDecision"].as_str(), back.then_some("allow"), "{case}");
        assert_eq!(log.last().unwrap()["response"]["response"]["behavior"], "allow", "{case}");
    }
}

/// Behind a gateway nothing checks calls for Claude Code, so Bosun never asks for that mode. It allows what automatic mode
/// allows, asks about the rest once, and refuses what the mode forbids.
#[tokio::test]
async fn behind_a_gateway_bosun_decides_in_automatic_mode_from_the_first_call() {
    let gateway = json!({ "env": { "ANTHROPIC_BASE_URL": "https://gateway.example" } });
    for (mode, command, asked, decision) in [
        (PermissionMode::AutoEdit, "make", false, "allow"),
        (PermissionMode::AutoEdit, "git push origin main", true, "allow"),
        (PermissionMode::ReadOnly, "make", false, "deny"),
    ] {
        let case = format!("{mode:?} {command}");
        // The second line is the prompt: a request for a mode in between would be read in its place.
        let script = format!(r#"log() {{ say "$1" >> "$(dirname "$0")/log"; }}
IFS= read -r _initialize; IFS= read -r a; log "$a"
say '{{"type":"control_response","response":{{"subtype":"success","request_id":"ini_1","response":{{"claude_code_version":"2.1.358","account":{{"apiProvider":"firstParty"}}}}}}}}'
say '{{"type":"system","subtype":"init","session_id":"s1","model":"m"}}'
say '{{"type":"control_request","request_id":"h1","request":{{"subtype":"hook_callback","input":{{"hook_event_name":"PreToolUse","permission_mode":"acceptEdits","tool_name":"Bash","tool_use_id":"tu_1","tool_input":{{"command":"{command}"}}}}}}}}'
IFS= read -r a; log "$a"
case "$a" in *'"allow"'*|*'"deny"'*) ;; *) ask 1 Bash '{{"command":"{command}"}}'; IFS= read -r a; log "$a" ;; esac
result u1 ok
"#);
        let f = Fixture::with_settings(mode, &script, None, gateway.clone()).await;
        let (turn, mut rx) = f.start();
        if asked {
            let (request, bind) = next_approval(&mut rx).await;
            f.broker.resolve_approval("thr", &request, &bind, ApprovalChoice::ApproveOnce, ApprovalScope::Once, None, None, "phone").unwrap();
        }
        let answer = tokio::time::timeout(Duration::from_secs(20), turn).await.expect(&case).unwrap().unwrap();
        assert_eq!(answer.text, "ok", "{case}");
        let more = std::iter::from_fn(|| rx.try_recv().ok()).any(|e| matches!(e, TurnEvent::ApprovalRequested { .. }));
        assert!(!more, "{case}: asked again");
        let log: Vec<Value> = f.log().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(log[0]["type"], "user", "{case}: {log:?}");
        let last = &log.last().unwrap()["response"]["response"];
        let answer = if asked { &last["behavior"] } else { &last["hookSpecificOutput"]["permissionDecision"] };
        assert_eq!((log.len(), answer.as_str()), (if asked { 3 } else { 2 }, Some(decision)), "{case}: {log:?}");
    }
}

#[test]
fn a_gateway_in_the_settings_keeps_automatic_mode_with_bosun() {
    let dir = tempfile::tempdir().unwrap();
    let (state, cwd) = (dir.path().join("state"), dir.path().join("project"));
    std::fs::create_dir_all(cwd.join(".claude")).unwrap();
    std::fs::create_dir_all(&state).unwrap();
    let none = HashMap::new();
    assert!(!uses_gateway(&none, &state, &cwd));
    for (url, gateway) in [("https://api.anthropic.com/", false), ("", false), ("https://gateway.example", true)] {
        for file in [state.join("settings.json"), cwd.join(".claude/settings.json"), cwd.join(".claude/settings.local.json")] {
            std::fs::write(&file, json!({ "env": { "ANTHROPIC_BASE_URL": url } }).to_string()).unwrap();
            assert_eq!(uses_gateway(&none, &state, &cwd), gateway, "{url} {}", file.display());
            // With a sign-in from Bosun's settings, only the address there counts.
            let mut env = HashMap::from([(MANAGED_PROVIDER.to_owned(), "1".to_owned())]);
            assert!(!uses_gateway(&env, &state, &cwd));
            env.insert("ANTHROPIC_BASE_URL".to_owned(), "https://other.example".to_owned());
            assert!(uses_gateway(&env, &state, &cwd));
            std::fs::remove_file(file).unwrap();
        }
    }
}
