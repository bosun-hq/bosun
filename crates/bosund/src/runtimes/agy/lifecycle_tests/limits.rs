//! Actions the CLI does not ask for, messages that name no or another session, and turns that go silent.

use super::*;

const NOT_ASKED: &str = "agy_action_not_asked";
const EDIT: &str = r#"edit() { update "{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"$1\",\"name\":\"write_file\",\"kind\":\"edit\",\"status\":\"$2\",\"rawInput\":{\"Path\":\"/tmp/$1\",\"Content\":\"x\"},\"content\":[{\"type\":\"diff\",\"path\":\"/tmp/$1\",\"newText\":\"x\"}]}"; }
"#;

fn count(events: &[TurnEvent], wanted: &str) -> usize {
    events.iter().filter(|e| matches!(e, TurnEvent::Notice { code, .. } if code == wanted)).count()
}

#[tokio::test]
async fn a_file_that_was_deleted_or_moved_without_asking_is_told() {
    for kind in ["delete", "move"] {
        let f = Fixture::open(&format!(
            r#"update '{{"sessionUpdate":"tool_call_update","toolCallId":"t1","name":"x","kind":"{kind}","status":"completed"}}'
reply '{{"stopReason":"end_turn"}}'"#
        ))
        .await;
        assert_eq!(count(&f.run().await.1, NOT_ASKED), 1, "{kind}");
    }
}

#[tokio::test]
async fn an_edit_or_command_that_did_not_ask_is_told_once_per_turn() {
    let f = Fixture::open(&format!(
        r#"{EDIT}edit "e$id" in_progress; edit "e$id" completed; edit "f$id" completed; run "c$id" completed ls
reply '{{"stopReason":"end_turn"}}'"#
    ))
    .await;
    for _ in 0..2 {
        let (result, events) = f.run().await;
        result.unwrap();
        assert_eq!(count(&events, NOT_ASKED), 1);
        assert!(!has_notice(&events, "agy_unmediated_action"));
        assert!(!events.iter().any(|e| matches!(e, TurnEvent::ApprovalRequested { .. })));
    }
}

#[tokio::test]
async fn an_action_that_asked_failed_or_only_read_is_not_told() {
    let f = Fixture::open(&format!(
        r#"{EDIT}ask 90 t1 make; IFS= read -r a; run t1 in_progress make; run t1 completed make
edit t2 failed; update '{{"sessionUpdate":"tool_call_update","toolCallId":"t3","name":"read_file","kind":"read","status":"completed"}}'
reply '{{"stopReason":"end_turn"}}'"#
    ))
    .await;
    let (turn, mut rx) = f.start();
    f.decide(&mut rx, ApprovalChoice::ApproveOnce).await;
    let (result, events) = finish(turn, rx).await;
    result.unwrap();
    assert_eq!(count(&events, NOT_ASKED), 0);
}

#[tokio::test]
async fn a_session_whose_mode_is_unknown_is_set_to_the_one_that_asks() {
    let f = Fixture::new(
        r#"*'"method":"session/new"'*) reply '{"sessionId":"s1"}' ;;
*'"method":"session/prompt"'*) text ok; reply '{"stopReason":"end_turn"}' ;;"#,
    );
    f.adapter.start_or_resume(f.config.clone()).await.unwrap();
    assert!(f.log().contains(r#""modeId":"default""#));
    assert_eq!(f.run().await.0.unwrap().text, "ok");
}

/// `stray <params without the braces>` sends a message of each kind.
const STRAY: &str = r#"
stray() {
  for u in '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"stray"}}' \
    '{"sessionUpdate":"tool_call_update","toolCallId":"x","name":"run_command","kind":"execute","status":"completed","rawInput":{"CommandLine":"stray"}}' \
    '{"sessionUpdate":"current_mode_update","currentModeId":"auto"}' \
    '{"sessionUpdate":"config_option_update","configOptions":[{"id":"model","currentValue":"stray"}]}' \
    '{"sessionUpdate":"usage_update","used":1,"size":2}'; do
    say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{$1\"update\":$u}}"
  done
}
"#;
/// Everything but the session's own ID.
const STRAY_IDS: [&str; 6] = ["", r#""sessionId":"s2","#, r#""sessionId":null,"#, r#""sessionId":7,"#, r#""sessionId":"","#, r#""sessionId":["s1"],"#];

#[tokio::test]
async fn a_message_that_does_not_name_the_session_changes_nothing() {
    for id in STRAY_IDS {
        let f = Fixture::open(&format!("{STRAY}text a; stray '{id}'; text b; reply '{{\"stopReason\":\"end_turn\"}}'")).await;
        let (result, events) = f.run().await;
        assert_eq!(result.expect(id).text, "ab", "{id}");
        let texts = events.iter().filter(|e| matches!(e, TurnEvent::TextDelta { .. })).count();
        assert_eq!((texts, events.len()), (2, 3), "{id}: {events:?}");
        let process = f.adapter.state.lock().await.process.clone().unwrap();
        let native = process.link.native.lock().unwrap().clone();
        assert_eq!((native.mode.as_deref(), native.model), (Some("default"), None), "{id}");
    }
}

#[tokio::test]
async fn a_message_that_does_not_name_the_session_is_no_receipt() {
    let ids: Vec<_> = STRAY_IDS.iter().map(|id| format!("stray '{id}'")).collect();
    let f = Fixture::open(&format!("{STRAY}{}\nupdate null", ids.join("; "))).await;
    assert_eq!(failure(f.run().await.0).message, "Antigravity did not confirm it received the message");
}

#[tokio::test]
async fn a_request_that_does_not_name_the_session_gets_no_card() {
    for id in STRAY_IDS {
        let f = Fixture::open(&format!(
            r#"ask 90 t1 ls | sed 's/"sessionId":"s1",/{id}/'; IFS= read -r a; log "$a"; reply '{{"stopReason":"end_turn"}}'"#
        ))
        .await;
        let (result, events) = f.run().await;
        result.unwrap();
        assert!(f.log().contains(r#""outcome":"cancelled""#), "{id}");
        assert!(!events.iter().any(|e| matches!(e, TurnEvent::ApprovalRequested { .. } | TurnEvent::Notice { .. })), "{id}: {events:?}");
    }
}

#[tokio::test]
async fn while_a_session_opens_only_its_own_reports_count() {
    // `$1` is the session named by a mode report that comes before the answer, which names no mode.
    let open = |named: &str| {
        Fixture::new(&format!(
            r#"*'"method":"session/new"'*|*'"method":"session/resume"'*)
say '{{"jsonrpc":"2.0","method":"session/update","params":{{{named}"update":{{"sessionUpdate":"current_mode_update","currentModeId":"default"}}}}}}'
ask 90 t0 ls | sed 's/"sessionId":"s1",/{named}/'; IFS= read -r a; log "$a"
reply '{{"sessionId":"s1"}}' ;;"#
        ))
    };
    for (resume, named, counts) in [
        (true, r#""sessionId":"s1","#, true),
        (true, r#""sessionId":"s2","#, false),
        (true, "", false),
        (false, "", false),
        (false, r#""sessionId":null,"#, false),
        // Without an ID of its own yet, nothing says that it is this session.
        (false, r#""sessionId":"s1","#, false),
    ] {
        let f = open(named);
        let config = RuntimeSessionConfig { native_session_id: resume.then(|| "s1".into()), ..f.config.clone() };
        f.adapter.start_or_resume(config).await.unwrap();
        assert_eq!(!f.log().contains("session/set_mode"), counts, "{resume} {named}");
        assert!(f.log().contains(r#""outcome":"cancelled""#), "{resume} {named}");
    }
}

#[tokio::test]
async fn what_an_ending_process_still_says_reaches_no_later_turn() {
    let f = Fixture::open(r#"text "$0" | sed 's/"text":"[^"]*"/"text":"ok"/'; reply '{"stopReason":"end_turn"}'"#).await;
    let stub = f.config.binary_override.clone().unwrap();
    let script = std::fs::read_to_string(&stub).unwrap();
    // The process says this once its input is closed.
    std::fs::write(&stub, format!("{script}text late; run t9 completed late\nupdate '{{\"sessionUpdate\":\"current_mode_update\",\"currentModeId\":\"auto\"}}'\n")).unwrap();
    f.adapter.shutdown().await.unwrap();
    f.adapter.start_or_resume(f.config.clone()).await.unwrap();
    let first = f.adapter.state.lock().await.process.clone().unwrap();
    assert_eq!(f.run().await.0.unwrap().text, "ok");
    let (turn, rx) = {
        first.shutdown().await;
        f.start()
    };
    let (result, events) = finish(turn, rx).await;
    assert_eq!(result.unwrap().text, "ok");
    assert_eq!(first.link.halted(), None);
    assert!(!events.iter().any(|e| matches!(e, TurnEvent::Notice { .. } | TurnEvent::ToolCallStarted { .. })), "{events:?}");
}

#[tokio::test]
async fn a_turn_that_goes_silent_is_told_once_and_can_be_stopped() {
    let f = Fixture::open("text partial; exec sleep 30").await;
    let (turn, mut rx) = f.start();
    let mut seen = Vec::new();
    let wait = tokio::time::sleep(Duration::from_millis(1_500));
    tokio::pin!(wait);
    loop {
        tokio::select! {
            event = rx.recv() => seen.push(event.expect("the turn goes on")),
            () = &mut wait => break,
        }
    }
    assert_eq!(count(&seen, "agy_silent"), 1, "{seen:?}");
    f.adapter.interrupt().await.unwrap();
    assert!(finish(turn, rx).await.0.unwrap().interrupted);
}

#[tokio::test]
async fn an_open_card_or_a_running_tool_is_no_silence() {
    let f = Fixture::open(
        r#"ask 90 t1 make; IFS= read -r a; run t1 in_progress make; sleep 1; run t1 completed make; reply '{"stopReason":"end_turn"}'"#,
    )
    .await;
    let (turn, mut rx) = f.start();
    let (request, bind, _) = next_card(&mut rx).await;
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    f.broker
        .resolve_approval("thr", &request, &bind, ApprovalChoice::ApproveOnce, ApprovalScope::Once, None, None, "phone")
        .unwrap();
    let (result, events) = finish(turn, rx).await;
    result.unwrap();
    assert_eq!(count(&events, "agy_silent"), 0, "{events:?}");
}

#[tokio::test]
async fn a_stop_ends_a_turn_whose_cli_no_longer_reads() {
    let f = Fixture::open("text partial; exec sleep 30").await;
    let (turn, mut rx) = f.start();
    while !matches!(rx.recv().await.unwrap(), TurnEvent::TextDelta { .. }) {}
    let link = Arc::clone(&f.adapter.state.lock().await.process.as_ref().unwrap().link);
    // Fills the pipe, so that nothing more can be written.
    let blocked = tokio::spawn(async move { link.send("fill", json!("x".repeat(1 << 20))).await.is_ok() });
    tokio::time::sleep(Duration::from_millis(100)).await;
    tokio::time::timeout(Duration::from_secs(6), f.adapter.interrupt()).await.expect("the stop hangs").unwrap();
    assert!(finish(turn, rx).await.0.unwrap().interrupted);
    assert!(!blocked.await.unwrap());
}

#[tokio::test]
async fn a_stop_does_not_wait_for_a_prompt_that_is_still_being_written() {
    let f = Fixture::new(r#"*'"method":"session/new"'*) reply '{"sessionId":"s1","modes":{"currentModeId":"default","availableModes":[]}}'; exec sleep 30 ;;"#);
    f.adapter.start_or_resume(f.config.clone()).await.unwrap();
    let proc = f.adapter.state.lock().await.process.clone().unwrap();
    let adapter = Arc::clone(&f.adapter);
    let begun = std::time::Instant::now();
    let turn = tokio::spawn(async move {
        adapter.send_turn(TurnRequest { prompt: "x".repeat(1 << 20), model: None }, None).await
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    f.adapter.interrupt().await.unwrap();
    assert!(proc.link.is_alive(), "the stop waited for the end of the process");
    while proc.link.is_alive() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(begun.elapsed() < RECEIPT_LIMIT, "the turn waited for its receipt");
    assert!(turn.await.unwrap().unwrap().interrupted);
}
