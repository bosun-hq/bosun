//! What Bosun makes of each part of the Agent Client Protocol, version 1.

use super::*;

const PNG: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6,
    0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
];

/// Lists a model and a thought level, with `$1` and `$2` as their values.
const OPTIONS: &str = r#"options() { echo "[{\"id\":\"model\",\"name\":\"Model\",\"type\":\"select\",\"currentValue\":\"$1\",\"options\":[{\"group\":\"g\",\"name\":\"G\",\"options\":[{\"value\":\"m1\",\"name\":\"M1\"},{\"value\":\"m2\",\"name\":\"M2\"}]}]},{\"id\":\"thought_level\",\"name\":\"Level\",\"category\":\"thought_level\",\"type\":\"select\",\"currentValue\":\"$2\",\"options\":[{\"value\":\"low\",\"name\":\"low\"}]}$3]"; }
"#;

impl Fixture {
    pub(super) fn edit_stub(&self, from: &str, to: &str) {
        let stub = self.config.binary_override.clone().unwrap();
        let script = std::fs::read_to_string(&stub).unwrap();
        assert!(script.contains(from), "{from}");
        std::fs::write(&stub, script.replace(from, to)).unwrap();
    }

    pub(super) fn lines(&self) -> Vec<Value> {
        self.log().lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }
}

fn texts(events: &[TurnEvent]) -> Vec<&str> {
    events.iter().filter_map(|e| match e {
        TurnEvent::TextDelta { text } => Some(text.as_str()),
        TurnEvent::AssistantMessageCompleted { .. } => Some("|"),
        _ => None,
    }).collect()
}

#[tokio::test]
async fn a_cli_that_lacks_what_bosun_needs_gets_no_session() {
    for (from, to, message) in [
        (r#""protocolVersion":1"#, r#""protocolVersion":2"#, "Antigravity speaks a version of ACP that Bosun does not support"),
        (r#""resume":{}"#, r#""resume":null"#, "Antigravity cannot resume sessions"),
        (r#""version":"1.5.25""#, r#""version":"v1.5.25""#, "Antigravity did not report a version Bosun can check"),
    ] {
        let f = Fixture::new(r#"*'"method":"session/new"'*) log "$line"; reply '{"sessionId":"s1","modes":{"currentModeId":"default","availableModes":[]}}' ;;"#);
        f.edit_stub(from, to);
        assert_eq!(f.adapter.start_or_resume(f.config.clone()).await.unwrap_err().to_string(), message);
        assert_eq!(f.log(), "");
    }
}

#[tokio::test]
async fn an_image_is_sent_only_to_a_cli_that_takes_images() {
    for takes in [true, false] {
        let f = Fixture::new(
            r#"*'"method":"session/new"'*) reply '{"sessionId":"s1","modes":{"currentModeId":"default","availableModes":[]}}' ;;
*'"method":"session/prompt"'*) log "$line"; reply '{"stopReason":"end_turn"}' ;;"#,
        );
        if !takes {
            f.edit_stub(r#""promptCapabilities":{"image":true}"#, r#""promptCapabilities":{}"#);
        }
        f.adapter.start_or_resume(f.config.clone()).await.unwrap();
        let image = f.dir.path().join("shot.png");
        std::fs::write(&image, PNG).unwrap();
        f.adapter.set_attachments(vec![image]);
        f.run().await.0.unwrap();
        let prompt = f.lines()[0]["params"]["prompt"].clone();
        let kinds: Vec<_> = prompt.as_array().unwrap().iter().map(|block| block["type"].as_str().unwrap()).collect();
        assert_eq!(kinds, if takes { vec!["image", "text"] } else { vec!["text"] });
        assert_eq!(prompt.to_string().contains("shot.png"), !takes);
    }
}

#[tokio::test]
async fn a_mode_reported_before_the_session_is_open_is_set_and_not_a_change() {
    let f = Fixture::new(
        r#"*'"method":"session/new"'*) update '{"sessionUpdate":"current_mode_update","currentModeId":"auto"}'
reply '{"sessionId":"s1","modes":{"currentModeId":"auto","availableModes":[]}}'
update '{"sessionUpdate":"current_mode_update","currentModeId":"auto"}' ;;
*'"method":"session/prompt"'*) text ok; reply '{"stopReason":"end_turn"}' ;;"#,
    );
    f.adapter.start_or_resume(f.config.clone()).await.unwrap();
    assert_eq!(f.lines().len(), 1, "one session/set_mode");
    let process = f.adapter.state.lock().await.process.clone().unwrap();
    assert_eq!(process.link.halted(), None);
    assert_eq!(f.run().await.0.unwrap().text, "ok");
    assert!(Arc::ptr_eq(&process, f.adapter.state.lock().await.process.as_ref().unwrap()));
}

#[tokio::test]
async fn a_mode_that_changes_while_a_setting_is_made_stops_the_message() {
    for change in [
        r#"reply "{\"configOptions\":$(options m2 low ',{"id":"mode","name":"Mode","type":"select","currentValue":"auto","options":[]}')}""#,
        r#"update '{"sessionUpdate":"current_mode_update","currentModeId":"auto"}'; reply "{\"configOptions\":$(options m2 low)}""#,
    ] {
        let f = Fixture::new(&format!(
            r#"*'"method":"session/new"'*) reply '{{"sessionId":"s1","modes":{{"currentModeId":"default","availableModes":[]}}}}' ;;
*'"method":"session/set_config_option"'*) {OPTIONS}
{change} ;;
*'"method":"session/prompt"'*) log prompted; reply '{{"stopReason":"end_turn"}}' ;;"#
        ));
        f.adapter.start_or_resume(f.config.clone()).await.unwrap();
        let request = TurnRequest { prompt: "go".into(), model: Some("m2".into()) };
        assert_eq!(failure(f.adapter.send_turn(request, None).await).message, outcome::DRIFT);
        assert!(!f.log().contains("prompted"), "{}", f.log());
    }
}

#[tokio::test]
async fn a_setting_counts_only_when_the_cli_reports_and_offers_it() {
    for (model, options, accepted) in [
        ("m2", "options m2 low", true),
        ("m2", "options m1 low", false),
        ("m3", "options m3 low", false),
        ("m2", "echo []", false),
    ] {
        let f = Fixture::new(&format!(
            r#"*'"method":"session/new"'*) reply '{{"sessionId":"s1","modes":{{"currentModeId":"default","availableModes":[]}}}}' ;;
*'"method":"session/set_config_option"'*) {OPTIONS}
reply "{{\"configOptions\":$({options})}}" ;;"#
        ));
        let config = RuntimeSessionConfig { model: Some(model.into()), ..f.config.clone() };
        let opened = f.adapter.start_or_resume(config).await;
        assert_eq!(opened.is_ok(), accepted, "{model} {options}: {opened:?}");
    }
}

#[tokio::test]
async fn null_in_an_update_leaves_the_call_as_it_was() {
    let f = Fixture::open(
        r#"nothing='"title":null,"name":null,"kind":null,"rawInput":null,"content":null'
update '{"sessionUpdate":"tool_call","toolCallId":"free","title":"List","name":"run_command","kind":"execute","rawInput":{"CommandLine":"ls"}}'
update "{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"free\",\"status\":\"completed\",\"rawOutput\":\"out\",$nothing}"
ask 90 t1 make; sleep 0.2; update "{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"t1\",\"status\":\"pending\",$nothing}"
IFS= read -r a; log "$a"; run t1 completed make; reply '{"stopReason":"end_turn"}'"#,
    )
    .await;
    let (turn, mut rx) = f.start();
    let (request, bind, _) = next_card(&mut rx).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    f.broker
        .resolve_approval("thr", &request, &bind, ApprovalChoice::ApproveOnce, ApprovalScope::Once, None, None, "phone")
        .expect("the card still stands");
    let (result, events) = finish(turn, rx).await;
    result.unwrap();
    assert!(f.log().contains(r#""optionId":"yes""#));
    assert!(!has_notice(&events, "agy_unmediated_action"));

    let merged = merge_acp_tool_call(
        Some(&json!({ "name": "run_command", "rawInput": { "CommandLine": "ls" } })),
        &json!({ "name": null, "rawInput": null, "status": "completed" }),
    );
    assert_eq!(merged, json!({ "name": "run_command", "rawInput": { "CommandLine": "ls" }, "status": "completed" }));
}

#[tokio::test]
async fn only_work_on_the_prompt_shows_that_it_arrived() {
    let f = Fixture::open(r#"update '{"sessionUpdate":"available_commands_update","availableCommands":[]}'
update '{"sessionUpdate":"something_new"}'"#).await;
    assert_eq!(failure(f.run().await.0).message, "Antigravity did not confirm it received the message");
}

#[tokio::test]
async fn a_cli_that_stops_reading_does_not_hold_the_turn() {
    let f = Fixture::new(r#"*'"method":"session/new"'*) reply '{"sessionId":"s1","modes":{"currentModeId":"default","availableModes":[]}}'; exec sleep 30 ;;"#);
    f.adapter.start_or_resume(f.config.clone()).await.unwrap();
    let request = TurnRequest { prompt: "x".repeat(1 << 20), model: None };
    let sent = tokio::time::timeout(Duration::from_secs(8), f.adapter.send_turn(request, None)).await;
    assert_eq!(failure(sent.expect("the turn hangs")).message, "Antigravity did not confirm it received the message");
}

#[tokio::test]
async fn what_bosun_does_not_offer_is_refused_and_the_turn_goes_on() {
    let f = Fixture::open(
        r#"say '{"jsonrpc":"2.0","id":"abc","method":"fs/read_text_file","params":{"sessionId":"s1","path":"/etc/hosts"}}'; IFS= read -r a; log "$a"
say '{"jsonrpc":"2.0","id":0,"method":"terminal/create","params":{"sessionId":"s1","command":"ls"}}'; IFS= read -r a; log "$a"
say '{"jsonrpc":"2.0","id":null,"method":"_agy/unknown"}'; IFS= read -r a; log "$a"
say 'a log line'; say '[]'; say '7'; say '{"id":90,"method":"session/request_permission"}'
say '{"jsonrpc":"2.0","id":999,"result":{}}'; say '{"jsonrpc":"2.0","id":"x","error":{"code":-32603,"message":"m","data":[1]}}'
say '{"jsonrpc":"2.0","method":"auth/status_update","params":{"state":"authenticated"}}'
update '{"sessionUpdate":"something_new","_meta":{"a":1}}'
text ok; reply '{"stopReason":"end_turn","_meta":{"a":1}}'"#,
    )
    .await;
    assert_eq!(f.run().await.0.unwrap().text, "ok");
    let answers: Vec<_> = f.lines().iter().map(|a| (a["id"].clone(), a["error"]["code"].clone())).collect();
    let code = json!(-32601);
    assert_eq!(answers, [(json!("abc"), code.clone()), (json!(0), code.clone()), (Value::Null, code)]);
}

#[tokio::test]
async fn a_permission_request_has_to_name_the_session() {
    let f = Fixture::open(
        r#"ask 90 t1 ls | sed 's/"sessionId":"s1",//'; IFS= read -r a; log "$a"; reply '{"stopReason":"end_turn"}'"#,
    )
    .await;
    f.run().await.0.unwrap();
    assert_eq!(f.lines()[0]["result"], json!({ "outcome": { "outcome": "cancelled" } }));
}

#[tokio::test]
async fn a_rule_that_comes_while_a_card_is_open_refuses_its_approval() {
    let f = Fixture::open(r#"ask 90 t1 one; IFS= read -r a; log "$a"; IFS= read -r a; log "$a"; reply '{"stopReason":"cancelled"}'"#).await;
    let (turn, mut rx) = f.start();
    let (request, bind, _) = next_card(&mut rx).await;
    let rule = json!({ "scope": "machine", "tool": "Bash", "effect": "deny", "pattern": { "kind": "argv_prefix", "argv": ["rm"] } });
    f.permissions.upsert_rule(serde_json::from_value(rule).unwrap(), None, None, "dev_phone", "cmd_1", 1).unwrap();
    let _ = f.broker.resolve_approval("thr", &request, &bind, ApprovalChoice::ApproveOnce, ApprovalScope::Once, None, None, "phone");
    let (result, events) = finish(turn, rx).await;
    assert!(result.unwrap().interrupted);
    assert!(has_notice(&events, "agy_rules_changed"));
    assert!(events.iter().any(|e| matches!(e, TurnEvent::ApprovalResolved { decision, .. } if decision == "cancel")));
    let lines = f.lines();
    assert_eq!((&lines[0]["method"], &lines[1]["result"]["outcome"]["outcome"]), (&json!("session/cancel"), &json!("cancelled")));
}

#[tokio::test]
async fn a_new_message_id_starts_a_new_message() {
    let f = Fixture::open(
        r#"part() { update "{\"sessionUpdate\":\"agent_message_chunk\",\"messageId\":$1,\"content\":{\"type\":\"text\",\"text\":\"$2\"}}"; }
part '"m1"' He; part '"m1"' llo; part '"m2"' World; part null '!'; reply '{"stopReason":"end_turn"}'"#,
    )
    .await;
    let (result, events) = f.run().await;
    assert_eq!(result.unwrap().text, "Hello\n\nWorld!");
    assert_eq!(texts(&events), ["He", "llo", "|", "World", "!"]);
}

#[test]
fn a_message_shows_its_links_and_skips_what_it_cannot_show() {
    let chunk = |content: Value| extract_acp_chunk_text(&json!({ "content": content }));
    assert_eq!(
        chunk(json!({ "type": "resource_link", "name": "notes [draft]", "uri": "file:///tmp/notes draft.md" })).as_deref(),
        Some("[notes \\[draft\\]](<file:///tmp/notes%20draft.md>)")
    );
    for content in [
        json!({ "type": "image", "mimeType": "image/png", "data": "AA==" }),
        json!({ "type": "resource", "resource": { "uri": "file:///a", "text": "a" } }),
        json!({ "type": "resource_link", "name": "no uri" }),
    ] {
        assert_eq!(chunk(content), None);
    }
}

#[tokio::test]
async fn the_catalog_probe_answers_what_the_cli_asks_and_checks_its_version() {
    let probe = |f: &Fixture| {
        let stub = f.config.binary_override.clone().unwrap();
        async move { crate::runtimes::catalog::probe_agy_catalog(&stub, 8).await }
    };
    let cases = r#"*'"method":"session/new"'*) log "$line"; new=$id
say '{"jsonrpc":"2.0","id":2,"method":"fs/read_text_file","params":{"sessionId":"s1","path":"/a"}}'; IFS= read -r a; log "$a"
id=$new; reply '{"sessionId":"s1","configOptions":[{"id":"model","name":"Model","type":"select","currentValue":"m1","options":[{"value":"m1","name":"M1"}]}]}' ;;"#;
    let f = Fixture::new(cases);
    let found = probe(&f).await;
    assert_eq!(found.models.unwrap()[0].id, "m1");
    let answer = &f.lines()[1];
    assert_eq!((&answer["id"], &answer["error"]["code"]), (&json!(2), &json!(-32601)));

    for version in [r#""version":"1.5.24""#, r#""version":"1.5.25-beta""#, r#""build":"1""#] {
        let f = Fixture::new(cases);
        f.edit_stub(r#""version":"1.5.25""#, version);
        assert!(!probe(&f).await.logged_in);
        assert_eq!(f.log(), "", "{version}");
    }
}

#[test]
fn a_version_is_three_plain_numbers() {
    for version in ["1.5.25", "0.0.0", "12345678.0.1"] {
        assert!(is_canonical_version(version), "{version}");
    }
    for version in ["", "1.5", "1.5.25.1", "v1.5.25", "1.5.25-beta", "01.5.25", "1.5.25\n", "123456789.0.0", "1..2"] {
        assert!(!is_canonical_version(version), "{version:?}");
    }
}

fn picture(events: &[TurnEvent]) -> Vec<&'static str> {
    events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::TextDelta { .. } => Some("text"),
            TurnEvent::Item { kind, images, .. } if kind == "assistant_message" && images.len() == 1 => Some("picture"),
            TurnEvent::Notice { code, .. } if code == "agy_picture_unreadable" => Some("unreadable"),
            TurnEvent::ToolCallCompleted { output, .. } => {
                Some(if crate::tool_images::extract_tool_images(output, None).0.len() == 1 { "tool with picture" } else { "tool" })
            }
            _ => None,
        })
        .collect()
}

/// `picture <data>` sends one in a message, `drawn <rawOutput>` as the result of a tool.
fn pictures(turn: &str) -> String {
    use base64::Engine as _;
    let png = base64::engine::general_purpose::STANDARD.encode(PNG);
    format!(
        r#"png='{png}'
picture() {{ update "{{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{{\"type\":\"image\",\"mimeType\":\"image/png\",\"data\":\"$1\"}}}}"; }}
drawn() {{ update "{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"t1\",\"name\":\"generate_image\",\"status\":\"completed\",\"content\":[{{\"type\":\"content\",\"content\":{{\"type\":\"image\",\"mimeType\":\"image/png\",\"data\":\"$png\"}}}}]$1}}"; }}
{turn}; reply '{{"stopReason":"end_turn"}}'"#
    )
}

#[tokio::test]
async fn a_picture_arrives_from_a_tool_and_in_a_message() {
    for (turn, shown) in [
        // What the tool says of itself does not push its picture out.
        ("drawn ''", vec!["tool with picture"]),
        (r#"drawn ',"rawOutput":{"status":"ok"}'"#, vec!["tool with picture"]),
        (r#"drawn ',"rawOutput":"done"'"#, vec!["tool with picture"]),
        (r#"text Here; picture "$png"; text there"#, vec!["text", "picture", "text"]),
        // The same picture is shown once.
        (r#"drawn ''; picture "$png""#, vec!["tool with picture"]),
        (r#"picture "$png"; picture "$png""#, vec!["picture"]),
        ("text Here; picture aGVsbG8gd29ybGQgaGVsbG8=", vec!["text", "unreadable"]),
    ] {
        let f = Fixture::open(&pictures(turn)).await;
        let (result, events) = f.run().await;
        result.unwrap();
        assert_eq!(picture(&events), shown, "{turn}");
    }
}
