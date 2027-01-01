//! Whole turns against a scripted `codex app-server`: failures, lost sessions, crashes, routing.

use super::*;
use crate::approvals::{InteractionBroker, PermissionPolicyStore};

/// Answers the handshake, and runs `cases` (shell `case` arms on `$line`, with `$id`) first.
fn fake(dir: &Path, cases: &str) -> RuntimeSessionConfig {
    let stub = dir.join("codex-stub");
    let script = format!(
        r#"#!/bin/sh
printf '%s\n' "$*" >> args
reply() {{ printf '{{"id":%s,"result":%s}}\n' "$id" "$1"; }}
refuse() {{ printf '{{"id":%s,"error":%s}}\n' "$id" "$1"; }}
note() {{ printf '{{"method":"%s","params":%s}}\n' "$1" "$2"; }}
while IFS= read -r line; do
  printf '%s\n' "$line" >> trace
  id=$(printf '%s' "$line" | sed -n 's/^{{"id":\([0-9]*\).*/\1/p')
  case "$line" in
    {cases}
    *'"method":"initialize"'*) reply '{{"serverInfo":{{"version":"0.180.0"}}}}';;
    *'"method":"config/read"'*) reply '{{"config":{{}}}}';;
    *'"method":"thread/start"'*) reply '{{"thread":{{"id":"native-1"}}}}';;
    *'"method":"thread/resume"'*) reply '{{"thread":{{"id":"native-1"}}}}';;
  esac
done
echo closed >> trace
"#
    );
    crate::test_program::write(&stub, script).unwrap();
    RuntimeSessionConfig {
        thread_id: "thr_1".to_owned(),
        cwd: dir.to_path_buf(),
        mode: PermissionMode::AutoEdit,
        model: None,
        binary_override: Some(stub),
        native_session_id: None,
    }
}

fn trace(dir: &Path) -> Vec<Value> {
    std::fs::read_to_string(dir.join("trace"))
        .unwrap()
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

async fn turn(adapter: &CodexAdapter) -> (Result<TurnResult, AdapterError>, Vec<TurnEvent>) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let request = TurnRequest { prompt: "go".to_owned(), model: None };
    let result = tokio::time::timeout(Duration::from_secs(20), adapter.send_turn(request, Some(tx)))
        .await
        .expect("the turn must end");
    let mut events = Vec::new();
    while let Ok(event) = rx.try_recv() {
        events.push(event);
    }
    (result, events)
}

async fn started(config: RuntimeSessionConfig) -> CodexAdapter {
    let adapter = CodexAdapter::new();
    adapter.start_or_resume(config).await.unwrap();
    adapter
}

fn failure(result: Result<TurnResult, AdapterError>) -> RunFailure {
    match result {
        Err(AdapterError::Failed(_, failure)) => failure,
        other => panic!("expected a classified failure, got {other:?}"),
    }
}

const START: &str = r#"reply '{"turn":{"id":"t1"}}'; note turn/started '{"threadId":"native-1","turn":{"id":"t1"}}'"#;
const DONE: &str = r#"note turn/completed '{"threadId":"native-1","turn":{"id":"t1","status":"completed"}}'"#;

#[tokio::test]
async fn a_subagent_thread_or_an_older_turn_never_ends_or_enters_the_turn() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = started(fake(dir.path(), &format!(
        r#"*'"method":"turn/start"'*) {START}
          note turn/started '{{"threadId":"child","turn":{{"id":"c1"}}}}'
          note item/agentMessage/delta '{{"threadId":"child","turnId":"c1","itemId":"m","delta":"CHILD"}}'
          note turn/completed '{{"threadId":"child","turn":{{"id":"c1","status":"completed"}}}}'
          note turn/completed '{{"threadId":"native-1","turn":{{"id":"t0","status":"completed"}}}}'
          note item/agentMessage/delta '{{"threadId":"native-1","turnId":"t1","itemId":"m","delta":"mine"}}'
          {DONE};;"#
    ))).await;
    let (result, _) = turn(&adapter).await;
    assert_eq!(result.unwrap().text, "mine");
    adapter.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_crash_during_the_turn_ends_it_and_the_next_turn_resumes_the_thread() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = started(fake(dir.path(), &format!(
        r#"*'"method":"turn/start"'*) {START}
          if [ -e crashed ]; then {DONE}; else touch crashed; exit 9; fi;;"#
    ))).await;
    let (result, events) = turn(&adapter).await;
    let failure = failure(result);
    assert_eq!((failure.class, failure.retryable), (FailureClass::TransportError, true));
    assert_eq!(failure.message, "Codex app-server disconnected");
    assert!(matches!(&events[0], TurnEvent::SessionStarted { native_session_id } if native_session_id == "native-1"));
    assert!(matches!(events.last(), Some(TurnEvent::Failed { class, .. }) if class == "transport_error"));
    assert!(!adapter.is_alive().await);

    assert!(turn(&adapter).await.0.is_ok());
    let resumed: Vec<_> = trace(dir.path()).into_iter().filter(|f| f["method"] == "thread/resume").collect();
    assert_eq!(resumed.len(), 1);
    assert_eq!(resumed[0]["params"]["threadId"], "native-1");
    adapter.shutdown().await.unwrap();
}

#[tokio::test]
async fn shutdown_during_a_turn_closes_the_stream_and_ends_the_turn() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = Arc::new(started(fake(dir.path(), &format!(
        r#"*'"method":"turn/start"'*) {START};;"#
    ))).await);
    let running = Arc::clone(&adapter);
    let task = tokio::spawn(async move { turn(&running).await.0 });
    while !trace(dir.path()).iter().any(|f| f["method"] == "turn/start") {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    adapter.shutdown().await.unwrap();
    assert_eq!(failure(task.await.unwrap()).class, FailureClass::TransportError);
    let text = std::fs::read_to_string(dir.path().join("trace")).unwrap();
    assert!(text.ends_with("closed\n"), "the app-server must see the end of its input");
}

#[tokio::test]
async fn a_usage_limit_names_the_account_window_and_reset_time() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = started(fake(dir.path(), &format!(
        r#"*'"method":"turn/start"'*) {START}
          note error '{{"threadId":"native-1","turnId":"t1","willRetry":true,"error":{{"message":"Reconnecting","codexErrorInfo":{{"responseStreamDisconnected":{{"httpStatusCode":null}}}}}}}}'
          note turn/completed '{{"threadId":"native-1","turn":{{"id":"t1","status":"failed","error":{{"message":"limit","codexErrorInfo":"usageLimitExceeded"}}}}}}';;
        *'"method":"account/read"'*) reply '{{"account":{{"type":"chatgpt"}},"userId":"u","workspaceRouting":{{"chatgptAccountId":"w"}}}}';;
        *'"method":"account/rateLimits/read"'*) reply '{{"rateLimits":{{"limitId":"codex","primary":{{"usedPercent":100,"windowDurationMins":300,"resetsAt":4102444800}}}}}}';;"#
    ))).await;
    let (result, events) = turn(&adapter).await;
    let failure = serde_json::to_value(failure(result)).unwrap();
    assert_eq!(failure["class"], "usage_limit");
    assert_eq!(failure["resetAt"], 4_102_444_800_000_i64);
    assert_eq!(failure["window"], json!({ "kind": "five_hour", "minutes": 300, "bucket": "codex", "slot": "primary" }));
    let account = crate::usage_history::account_id(
        RuntimeId::Codex, &crate::usage_history::codex_account_key("u", "w"));
    assert_eq!(failure["account"], account);
    assert!(events.iter().any(|e| matches!(e, TurnEvent::Retrying { class, .. } if class == "transport_error")));
    adapter.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_missing_native_session_is_reported_as_lost_not_as_a_failed_runtime() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = fake(dir.path(),
        r#"*'"method":"thread/resume"'*) refuse '{"code":-32600,"message":"no rollout found for thread id native-0"}';;"#);
    config.native_session_id = Some("native-0".to_owned());
    let adapter = CodexAdapter::new();
    let error = adapter.start_or_resume(config).await.unwrap_err();
    assert!(matches!(error, AdapterError::SessionLost(_, crate::runtimes::SessionLoss::ResumeFailed)), "{error:?}");
}

#[tokio::test]
async fn an_unanswered_turn_start_is_never_reported_as_safe_to_repeat() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = started(fake(dir.path(), r#"*'"method":"turn/start"'*) exit 3;;"#)).await;
    let failure = failure(turn(&adapter).await.0);
    assert!(!failure.retryable);
    assert_eq!(failure.message, "Codex disconnected before delivery could be confirmed");
}

#[tokio::test]
async fn turning_fast_mode_off_resets_the_service_tier_of_the_native_thread() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = started(fake(dir.path(), &format!(
        r#"*'"method":"turn/start"'*) {START}; {DONE};;"#
    ))).await;
    for fast in [Some(true), Some(false)] {
        adapter.set_session_extras(RuntimeSessionExtras { fast, ..Default::default() });
        turn(&adapter).await.0.unwrap();
    }
    let tiers: Vec<_> = trace(dir.path()).into_iter()
        .filter(|f| f["method"] == "turn/start")
        .map(|f| f["params"]["serviceTier"].clone())
        .collect();
    assert_eq!(tiers, ["priority", "default"]);
    adapter.shutdown().await.unwrap();
}

#[tokio::test]
async fn commands_get_the_login_path_but_no_inherited_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = started(fake(dir.path(), "")).await;
    adapter.shutdown().await.unwrap();
    let args = std::fs::read_to_string(dir.path().join("args")).unwrap();
    assert!(args.contains("shell_environment_policy.ignore_default_excludes=false"));
    assert!(args.contains("shell_environment_policy.set.PATH=\"/"));
    let mut env = HashMap::from([
        ("OPENAI_API_KEY".to_owned(), "x".to_owned()),
        ("CODEX_API_KEY".to_owned(), "x".to_owned()),
        ("CODEX_ACCESS_TOKEN".to_owned(), "x".to_owned()),
        ("HOME".to_owned(), "/h".to_owned()),
    ]);
    remove_codex_credentials(&mut env);
    assert_eq!(env.into_keys().collect::<Vec<_>>(), ["HOME"]);
    assert_eq!(codex_shell_path_args("rel::/a\"b\\c:/d\u{7f}")[1],
        r#"shell_environment_policy.set.PATH="/a\"b\\c:/d\u007f""#);
}

#[tokio::test]
async fn one_oversized_message_is_dropped_and_the_next_is_read() {
    let mut input = vec![b'x'; MAX_CODEX_FRAME_BYTES + 1];
    input.extend_from_slice(b"\n{\"ok\":1}\n\xff\ntail");
    let mut reader = BufReader::new(&input[..]);
    let mut line = Vec::new();
    let mut lines = Vec::new();
    while read_json_line(&mut reader, &mut line).await.unwrap() {
        lines.push(line.clone());
    }
    assert_eq!(lines, [&b""[..], b"{\"ok\":1}", b"\xff", b"tail"]);
}

/// Codex asks about every command. Only the ones that need a person show a card, and a second try of the same
/// command without the sandbox belongs to the first answer.
#[tokio::test]
async fn automatic_mode_shows_risky_commands_once_and_nothing_else() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = fake(dir.path(), &format!(
        r#"*'"method":"turn/start"'*) {START}
          ask() {{ printf '{{"id":%s,"method":"item/commandExecution/requestApproval","params":{{"threadId":"native-1","turnId":"t1","itemId":"%s","command":"%s","cwd":"%s","reason":%s}}}}\n' "$1" "$2" "$3" "$PWD" "$4"; IFS= read -r answer; printf '%s\n' "$answer" >> answers; }}
          again='"command failed; retry without sandbox?"'
          ask 901 a "npm install" null; ask 902 a "npm install" "$again"
          ask 903 b "git push" null; ask 904 b "git push" "$again"
          ask 905 b "git push --force" "$again"; ask 906 c "git push" "$again"
          {DONE};;"#
    ));
    config.cwd = dir.path().to_owned();
    let permissions = Arc::new(PermissionPolicyStore::open(dir.path(), "dev", PermissionMode::FullAccess).unwrap());
    let broker = Arc::new(InteractionBroker::new("dev", Some(Arc::clone(&permissions))));
    let adapter = Arc::new(CodexAdapter::new());
    adapter.set_interaction_ctx(RuntimeInteractionCtx {
        broker: Arc::clone(&broker),
        permissions,
        project_id: None,
        project_root: Some(dir.path().to_owned()),
        mode: PermissionMode::AutoEdit,
    });
    adapter.start_or_resume(config).await.unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let running = tokio::spawn({
        let adapter = Arc::clone(&adapter);
        async move { adapter.send_turn(TurnRequest { prompt: "go".to_owned(), model: None }, Some(tx)).await }
    });
    let mut cards = Vec::new();
    while let Some(event) = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("the turn must end") {
        if let TurnEvent::ApprovalRequested { request_id, bind, summary, .. } = event {
            let choice = if cards.is_empty() { ApprovalChoice::ApproveOnce } else { ApprovalChoice::Decline };
            cards.push(summary);
            broker.resolve_approval("thr_1", &request_id, &bind, choice, ApprovalScope::Once, None, None, "phone").unwrap();
        }
    }
    running.await.unwrap().unwrap();
    assert_eq!(cards, ["git push", "git push --force", "git push"]);
    let answers: Vec<Value> = std::fs::read_to_string(dir.path().join("answers")).unwrap().lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap()["result"]["decision"].clone()).collect();
    assert_eq!(answers, ["accept", "accept", "accept", "accept", "decline", "decline"]);
    adapter.shutdown().await.unwrap();
}

/// The reviewer of Codex decides in automatic mode where there is one. Bosun shows what Codex leaves to a person,
/// and nothing it would have asked about itself.
#[tokio::test]
async fn automatic_mode_is_left_to_the_reviewer_of_codex_where_there_is_one() {
    use crate::approvals::{RuleInput, RulePattern, RuleTarget};
    const REVIEWED: &str = r#"{"requirements":null}"#;
    const MANAGED: &str = r#"{"requirements":{"allowedApprovalsReviewers":["user"]}}"#;
    const REVIEWED_ONLY: &str = r#"{"requirements":{"allowedApprovalsReviewers":["auto_review"]}}"#;
    let deny = RuleInput {
        target: RuleTarget::Machine, tool: "Bash".to_owned(), effect: RuleEffect::Deny,
        pattern: RulePattern::ArgvPrefix { argv: vec!["git".to_owned(), "push".to_owned()] },
    };
    for (agent, requirements, mode, rule, reviewer) in [
        ("Bosun/0.180.0 (Ubuntu)", REVIEWED, PermissionMode::AutoEdit, None, Some("auto_review")),
        ("Bosun/0.124.0 (Ubuntu)", REVIEWED, PermissionMode::Auto, None, Some("auto_review")),
        ("Bosun/0.123.0 (Ubuntu)", REVIEWED, PermissionMode::AutoEdit, None, None),
        ("unknown", REVIEWED, PermissionMode::AutoEdit, None, None),
        ("Bosun/0.180.0 (Ubuntu)", MANAGED, PermissionMode::AutoEdit, None, Some("user")),
        ("Bosun/0.180.0 (Ubuntu)", REVIEWED, PermissionMode::ApprovalRequired, None, Some("user")),
        ("Bosun/0.180.0 (Ubuntu)", REVIEWED_ONLY, PermissionMode::ApprovalRequired, None, None),
        ("Bosun/0.180.0 (Ubuntu)", REVIEWED, PermissionMode::AutoEdit, Some(deny), Some("user")),
    ] {
        let reviewed = reviewer == Some("auto_review");
        let case = format!("{agent} {requirements} {mode:?} {rule:?}");
        let dir = tempfile::tempdir().unwrap();
        let mut config = fake(dir.path(), &format!(
            r#"*'"method":"initialize"'*) reply '{{"userAgent":"{agent}"}}';;
            *'"method":"configRequirements/read"'*) reply '{requirements}';;
            *'"method":"turn/start"'*) {START}
              printf '{{"id":901,"method":"item/commandExecution/requestApproval","params":{{"threadId":"native-1","turnId":"t1","itemId":"a","command":"npm install","cwd":"%s"}}}}\n' "$PWD"
              IFS= read -r answer; printf '%s\n' "$answer" >> answers
              {DONE};;"#
        ));
        config.cwd = dir.path().to_owned();
        config.mode = mode;
        let permissions = Arc::new(PermissionPolicyStore::open(dir.path(), "dev", PermissionMode::FullAccess).unwrap());
        if let Some(rule) = rule {
            permissions.upsert_rule(rule, None, None, "phone", "cmd_1", 1).unwrap();
        }
        let broker = Arc::new(InteractionBroker::new("dev", Some(Arc::clone(&permissions))));
        let adapter = Arc::new(CodexAdapter::new());
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker), permissions, project_id: None, project_root: Some(dir.path().to_owned()), mode,
        });
        adapter.start_or_resume(config).await.unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let running = tokio::spawn({
            let adapter = Arc::clone(&adapter);
            async move { adapter.send_turn(TurnRequest { prompt: "go".to_owned(), model: None }, Some(tx)).await }
        });
        let mut cards = 0;
        while let Some(event) = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("the turn must end") {
            if let TurnEvent::ApprovalRequested { request_id, bind, .. } = event {
                cards += 1;
                broker.resolve_approval("thr_1", &request_id, &bind, ApprovalChoice::Decline, ApprovalScope::Once, None, None, "phone").unwrap();
            }
        }
        running.await.unwrap().unwrap();
        let trace = trace(dir.path());
        let start = &trace.iter().find(|line| line["method"] == "turn/start").unwrap()["params"];
        assert_eq!(start["approvalsReviewer"].as_str(), reviewer, "{case}");
        assert_eq!(start["approvalPolicy"], if reviewed { "on-request" } else { "untrusted" }, "{case}");
        if mode != PermissionMode::ApprovalRequired {
            assert_eq!(start["sandboxPolicy"]["type"], "workspaceWrite", "{case}");
            assert_eq!(start["sandboxPolicy"]["networkAccess"], !reviewed, "{case}");
        }
        // Bosun alone lets the command run in automatic mode.
        assert_eq!(cards, usize::from(reviewed || mode == PermissionMode::ApprovalRequired), "{case}");
        adapter.shutdown().await.unwrap();
    }
}

/// Codex runs every command in a shell. A rule is about what runs in it, not about that shell.
#[tokio::test]
async fn a_rule_is_held_against_the_command_inside_the_shell_of_codex() {
    use crate::approvals::{RuleInput, RulePattern, RuleTarget};
    let zsh = |script: &str| json!(format!("/bin/zsh -lc '{script}'"));
    let deny = (RuleEffect::Deny, vec!["git", "push"]);
    let allow = (RuleEffect::Allow, vec!["pnpm"]);
    let ask = (RuleEffect::Ask, vec!["pnpm", "add"]);
    let shell = (RuleEffect::Deny, vec!["zsh"]);
    for (mode, rules, command, expected) in [
        (PermissionMode::AutoEdit, vec![&deny], zsh("ls -la"), "accept"),
        (PermissionMode::AutoEdit, vec![&deny], json!(["/bin/zsh", "-lc", "ls -la"]), "accept"),
        (PermissionMode::AutoEdit, vec![&deny], zsh("git push"), "decline"),
        (PermissionMode::AutoEdit, vec![&deny], zsh("ls && git push origin"), "decline"),
        (PermissionMode::AutoEdit, vec![&deny], json!(["/bin/zsh", "-lc", "git push"]), "decline"),
        // What cannot be read could be anything.
        (PermissionMode::AutoEdit, vec![&deny], zsh("$tool push"), "decline"),
        (PermissionMode::AutoEdit, vec![&deny], zsh("bash -c \"git push\""), "decline"),
        (PermissionMode::AutoEdit, vec![&shell], zsh("ls"), "decline"),
        (PermissionMode::ApprovalRequired, vec![&allow, &deny, &ask], zsh("pnpm test"), "accept"),
        (PermissionMode::ApprovalRequired, vec![&allow, &deny, &ask], zsh("pnpm add x"), "card"),
        (PermissionMode::ApprovalRequired, vec![&allow], zsh("pnpm test && rm x"), "card"),
        (PermissionMode::ApprovalRequired, vec![&allow], zsh("pnpm test > /etc/x"), "card"),
        (PermissionMode::ApprovalRequired, vec![&allow], zsh("ls"), "card"),
        (PermissionMode::ApprovalRequired, vec![&allow, &deny], zsh("pnpm test && git push"), "decline"),
    ] {
        let case = format!("{mode:?} {rules:?} {command}");
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("request"), command.to_string()).unwrap();
        let mut config = fake(dir.path(), &format!(
            r#"*'"method":"turn/start"'*) {START}
              printf '{{"id":901,"method":"item/commandExecution/requestApproval","params":{{"threadId":"native-1","turnId":"t1","itemId":"a","command":%s,"cwd":"%s"}}}}\n' "$(cat request)" "$PWD"
              IFS= read -r answer; printf '%s\n' "$answer" >> answers
              {DONE};;"#
        ));
        config.cwd = dir.path().to_owned();
        config.mode = mode;
        let permissions = Arc::new(PermissionPolicyStore::open(dir.path(), "dev", PermissionMode::FullAccess).unwrap());
        for (i, (effect, argv)) in rules.into_iter().enumerate() {
            let rule = RuleInput {
                target: RuleTarget::Machine, tool: "Bash".to_owned(), effect: *effect,
                pattern: RulePattern::ArgvPrefix { argv: argv.iter().map(|word| word.to_string()).collect() },
            };
            permissions.upsert_rule(rule, None, None, "phone", &format!("cmd_{i}"), 1).unwrap();
        }
        let broker = Arc::new(InteractionBroker::new("dev", Some(Arc::clone(&permissions))));
        let adapter = Arc::new(CodexAdapter::new());
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker), permissions, project_id: None, project_root: Some(dir.path().to_owned()), mode,
        });
        adapter.start_or_resume(config).await.unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let running = tokio::spawn({
            let adapter = Arc::clone(&adapter);
            async move { adapter.send_turn(TurnRequest { prompt: "go".to_owned(), model: None }, Some(tx)).await }
        });
        let mut asked = false;
        while let Some(event) = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("the turn must end") {
            if let TurnEvent::ApprovalRequested { request_id, bind, .. } = event {
                asked = true;
                broker.resolve_approval("thr_1", &request_id, &bind, ApprovalChoice::Decline, ApprovalScope::Once, None, None, "phone").unwrap();
            }
        }
        running.await.unwrap().unwrap();
        let answer: Value = serde_json::from_str(std::fs::read_to_string(dir.path().join("answers")).unwrap().trim()).unwrap();
        let decision = if asked { "card" } else { answer["result"]["decision"].as_str().unwrap() };
        assert_eq!(decision, expected, "{case}");
        adapter.shutdown().await.unwrap();
    }
}

/// A choice for the session holds for exactly the command on the card.
#[tokio::test]
async fn a_command_remembered_for_the_session_asks_once_and_another_one_asks_again() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = fake(dir.path(), &format!(
        r#"*'"method":"turn/start"'*) {START}
          ask() {{ printf '{{"id":%s,"method":"item/commandExecution/requestApproval","params":{{"threadId":"native-1","turnId":"t1","itemId":"%s","command":"%s","cwd":"%s"}}}}\n' "$1" "$2" "$3" "$PWD"; IFS= read -r answer; printf '%s\n' "$answer" >> answers; }}
          ask 901 a "cp a.png /srv/a.png"; ask 902 b "cp a.png /srv/a.png"; ask 903 c "cp a.png /srv/b.png"; ask 904 d "cat a.png"
          {DONE};;"#
    ));
    config.cwd = dir.path().to_owned();
    let permissions = Arc::new(PermissionPolicyStore::open(dir.path(), "dev", PermissionMode::FullAccess).unwrap());
    let broker = Arc::new(InteractionBroker::new("dev", Some(Arc::clone(&permissions))));
    let adapter = Arc::new(CodexAdapter::new());
    adapter.set_interaction_ctx(RuntimeInteractionCtx {
        broker: Arc::clone(&broker),
        permissions,
        project_id: None,
        project_root: Some(dir.path().to_owned()),
        mode: PermissionMode::AutoEdit,
    });
    adapter.start_or_resume(config).await.unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let running = tokio::spawn({
        let adapter = Arc::clone(&adapter);
        async move { adapter.send_turn(TurnRequest { prompt: "go".to_owned(), model: None }, Some(tx)).await }
    });
    let mut cards = Vec::new();
    while let Some(event) = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("the turn must end") {
        if let TurnEvent::ApprovalRequested { request_id, bind, summary, detail, .. } = event {
            let (choice, scope) = if cards.is_empty() {
                (ApprovalChoice::ApproveSession, ApprovalScope::Session)
            } else {
                (ApprovalChoice::Decline, ApprovalScope::Once)
            };
            cards.push((summary, detail["effects"]["why"].clone(), detail["effects"]["target"].clone()));
            broker.resolve_approval("thr_1", &request_id, &bind, choice, scope, None, None, "phone").unwrap();
        }
    }
    running.await.unwrap().unwrap();
    assert_eq!(cards, [
        ("cp a.png /srv/a.png".to_owned(), json!("outside_project"), json!("/srv/a.png")),
        ("cp a.png /srv/b.png".to_owned(), json!("outside_project"), json!("/srv/b.png")),
    ]);
    let answers: Vec<Value> = std::fs::read_to_string(dir.path().join("answers")).unwrap().lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap()["result"]["decision"].clone()).collect();
    assert!(answers[0].as_str().unwrap().starts_with("accept"), "{answers:?}");
    assert_eq!(answers[1..], ["accept", "decline", "accept"]);
    adapter.shutdown().await.unwrap();
}

#[tokio::test]
async fn an_mcp_server_that_fails_is_named_once() {
    let dir = tempfile::tempdir().unwrap();
    let cases = format!(r#"*'"method":"thread/start"'*) reply '{{"thread":{{"id":"native-1"}}}}'
        note mcpServer/startupStatus/updated '{{"threadId":"native-1","name":"search","status":"starting"}}'
        note mcpServer/startupStatus/updated '{{"threadId":"native-1","name":"search","status":"failed","error":"no such file"}}'
        note mcpServer/startupStatus/updated '{{"threadId":"native-1","name":"files","status":"ready"}}';;
        *'"method":"turn/start"'*) {START}; note mcpServer/startupStatus/updated '{{"threadId":"native-1","name":"search","status":"failed"}}'; {DONE};;"#);
    let adapter = started(fake(dir.path(), &cases)).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut notices = Vec::new();
    for _ in 0..2 {
        let (result, events) = turn(&adapter).await;
        result.unwrap();
        notices.extend(events.into_iter().filter_map(|event| match event {
            TurnEvent::Notice { code, text, .. } => Some((code, text)),
            _ => None,
        }));
    }
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert!(notices[0].0 == "mcp_server_failed" && notices[0].1.contains("“search”"), "{notices:?}");
}

#[tokio::test]
async fn a_gateway_gets_its_own_threads_and_models_and_no_key_in_an_argument() {
    use crate::secrets::SecretBytes;
    let dir = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let prefs = Arc::new(crate::prs::MachinePreferencesStore::open(home.path()).unwrap());
    let gateway = Gateway::parse(RuntimeId::Codex, "https://gateway.example/v1", &json!(["m1"])).unwrap();
    prefs.save_key(RuntimeId::Codex, Some((SecretBytes::new(b"sk-gateway".to_vec()), Some(gateway)))).unwrap();
    let gate = || Arc::new(BillingGate {
        prefs: Arc::clone(&prefs),
        events: Arc::new(crate::store::EventStore::open_in_memory().unwrap()),
        thread: "thr_1".into(),
        runtime: RuntimeId::Codex,
    });
    let cases = |provider: &str| format!(r#"
    *'"method":"thread/start"'*|*'"method":"thread/resume"'*) reply '{{"thread":{{"id":"native-1"}},"modelProvider":"{provider}"}}';;
    *'"method":"turn/start"'*) {START}; {DONE};;"#);
    let config = RuntimeSessionConfig { model: Some("gpt-5".to_owned()), ..fake(dir.path(), &cases("bosun")) };
    let adapter = CodexAdapter::new();
    adapter.set_billing_gate(gate());
    adapter.set_session_extras(RuntimeSessionExtras { effort: Some(crate::runtimes::ModelEffort::High), fast: Some(true), ..Default::default() });
    adapter.start_or_resume(config).await.unwrap();
    turn(&adapter).await.0.unwrap();
    let args = std::fs::read_to_string(dir.path().join("args")).unwrap();
    assert!(args.contains(r#"base_url="https://gateway.example/v1""#) && !args.contains("sk-gateway"), "{args}");
    let sent = trace(dir.path());
    let params = |method: &str| &sent.iter().find(|frame| frame["method"] == method).unwrap()["params"];
    assert_eq!((&params("thread/start")["model"], &params("turn/start")["model"]), (&json!("m1"), &json!("m1")));
    assert!(params("turn/start")["effort"].is_null() && params("turn/start")["serviceTier"].is_null());

    // A thread from before would still go to OpenAI, with the sign-in of Codex.
    let dir = tempfile::tempdir().unwrap();
    let config = RuntimeSessionConfig { native_session_id: Some("native-1".to_owned()), ..fake(dir.path(), &cases("openai")) };
    let adapter = CodexAdapter::new();
    adapter.set_billing_gate(gate());
    adapter.start_or_resume(config).await.unwrap();
    assert!(matches!(turn(&adapter).await.0, Err(AdapterError::SessionLost(..))));
    assert!(!trace(dir.path()).iter().any(|frame| frame["method"] == "turn/start"));
}

#[tokio::test]
async fn a_thread_of_a_gateway_is_lost_with_another_sign_in() {
    let dir = tempfile::tempdir().unwrap();
    let config = fake(dir.path(), r#"
    *'"method":"thread/resume"'*) refuse '{"code":-32600,"message":"This chat uses model provider “bosun”, which is no longer configured.","data":{"type":"modelProviderNotConfigured","modelProvider":"bosun"}}';;"#);
    let config = RuntimeSessionConfig { native_session_id: Some("native-1".to_owned()), ..config };
    assert!(matches!(CodexAdapter::new().start_or_resume(config).await, Err(AdapterError::SessionLost(..))));
}
