//! The records a thread gets from whole Codex turns, against a scripted `codex app-server`.

use super::*;
use super::scripted::Fixture;
use crate::runtimes::codex::CodexAdapter;

impl Fixture {
    /// `cases` are shell `case` arms on `$line`. `$n` counts the turns, over all processes.
    async fn new(mode: &str, cases: &str) -> Self {
        Self::start("codex", mode, |dir| format!(
            r#"#!/bin/sh
dir='{dir}'
reply() {{ printf '{{"id":%s,"result":%s}}\n' "$id" "$1"; }}
refuse() {{ printf '{{"id":%s,"error":%s}}\n' "$id" "$1"; }}
note() {{ printf '{{"method":"%s","params":{{"threadId":"native","turnId":"t%s",%s}}}}\n' "$1" "$n" "$2"; }}
item() {{ note "item/$1" "\"item\":$2"; }}
ask() {{ printf '{{"id":"%s","method":"%s","params":{{"threadId":"native","turnId":"t%s",%s}}}}\n' "$1" "$2" "$n" "$3"; }}
begin() {{ echo x >> "$dir/turns"; n=$(wc -l < "$dir/turns" | tr -d ' '); reply "{{\"turn\":{{\"id\":\"t$n\"}}}}"; note turn/started "\"turn\":{{\"id\":\"t$n\"}}"; }}
finish() {{ note turn/completed "\"turn\":{{\"id\":\"t$n\",\"status\":\"$1\"${{2:+,\"error\":$2}}}}"; }}
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$dir/trace"
  id=$(printf '%s' "$line" | sed -n 's/^{{"id":\([0-9]*\).*/\1/p')
  case "$line" in
    {cases}
    *'"method":"initialize"'*) reply '{{"serverInfo":{{"version":"0.180.0"}}}}';;
    *'"method":"config/read"'*) reply '{{"config":{{}}}}';;
    *'"method":"account/read"'*) reply '{{"account":null}}';;
    *'"method":"thread/start"'*) reply '{{"thread":{{"id":"native"}},"modelProvider":"openai"}}';;
    *'"method":"thread/resume"'*) reply '{{"thread":{{"id":"native"}},"modelProvider":"openai"}}';;
  esac
done
"#,
            dir = dir.display(),
        ), CodexAdapter::new).await
    }

    async fn daemon(tmp: &Path) -> RunningDaemon {
        Self::scripted_daemon(tmp, CodexAdapter::new).await
    }

    fn trace(&self, method: &str) -> Vec<Value> {
        std::fs::read_to_string(self.tmp.path().join("trace")).unwrap_or_default().lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|frame| frame["method"] == method)
            .collect()
    }
}

const SAY: &str = r#"begin; item completed '{"type":"agentMessage","id":"m","text":"ANSWER"}'; finish completed"#;

#[tokio::test]
async fn a_lost_native_session_restarts_with_the_conversation_and_says_so() {
    let mut f = Fixture::new("read_only", &format!(
        r#"*'"method":"thread/resume"'*) refuse '{{"code":-32600,"message":"no rollout found for thread id native"}}';;
        *'"method":"turn/start"'*) {SAY}; exit;;"#
    )).await;
    f.send("REMEMBER-ME").await;
    f.ended(1).await;
    f.wait(|f| f.daemon.events.get_thread(&f.thread).unwrap().unwrap().native_session_id).await;
    f.send("SECOND").await;
    let run = f.ended(2).await;
    assert_eq!(run.status, "completed", "{run:?}");
    assert!(run.data["endedAt"].as_i64() >= run.data["startedAt"].as_i64());
    let sent = f.trace("turn/start")[1]["params"]["input"][0]["text"].as_str().unwrap().to_owned();
    assert!(sent.contains("User: REMEMBER-ME") && sent.contains("Assistant: ANSWER"), "{sent}");
    assert!(sent.ends_with("SECOND") && sent.matches("SECOND").count() == 1, "{sent}");
    let notices = f.of_kind("notice");
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert_eq!(notices[0].data["code"], "session_restarted");
    assert_eq!(notices[0].data["reason"], "resume_failed");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_restarted_daemon_resumes_the_session_of_a_turn_it_did_not_see_end() {
    let mut f = Fixture::new("read_only", &format!(
        r#"*'"method":"turn/start"'*) if [ -e "$dir/turns" ]; then {SAY}; else begin; fi;;"#
    )).await;
    f.send("FIRST").await;
    // The session is saved while the first turn is still running.
    f.wait(|f| f.daemon.events.get_thread(&f.thread).unwrap()?.native_session_id).await;
    f.daemon.shutdown().await;
    f.daemon = Fixture::daemon(f.tmp.path()).await;
    assert_eq!(
        f.daemon.events.get_thread(&f.thread).unwrap().unwrap().native_session_id.as_deref(),
        Some("native"),
    );
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_reconnect_of_codex_is_an_error_that_says_it_goes_on() {
    let mut f = Fixture::new("read_only", &format!(
        r#"*'"method":"turn/start"'*) begin
          note error '"willRetry":true,"error":{{"message":"Reconnecting... waiting for network","codexErrorInfo":{{"responseStreamDisconnected":{{"httpStatusCode":null}}}}}}'
          item completed '{{"type":"agentMessage","id":"m","text":"ANSWER"}}'; finish completed;;"#
    )).await;
    f.send("go").await;
    assert_eq!(f.ended(1).await.status, "completed");
    let errors = f.of_kind("error");
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].status, "failed");
    assert_eq!(errors[0].data, json!({
        "class": "transport_error", "retryable": true, "willRetry": true, "message": "Reconnecting... waiting for network",
    }));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_usage_limit_is_on_the_run_and_never_a_separate_error() {
    let mut f = Fixture::new("read_only",
        r#"*'"method":"turn/start"'*) begin; finish failed '{"message":"limit","codexErrorInfo":"usageLimitExceeded"}';;
        *'"method":"account/read"'*) reply '{"account":null}';;"#).await;
    f.send("go").await;
    let run = f.ended(1).await;
    assert_eq!(run.status, "failed");
    assert_eq!(run.data["failure"], json!({
        "class": "usage_limit", "retryable": true, "message": "Runtime usage limit reached",
        "account": "unknown", "window": { "kind": "unknown" }, "resetAt": null,
    }));
    assert!(f.of_kind("error").is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_checklist_is_one_item_that_closes_with_the_turn() {
    let mut f = Fixture::new("read_only",
        r#"*'"method":"turn/start"'*) begin
          note turn/plan/updated '"plan":[{"step":"a","status":"inProgress"}]'
          note turn/plan/updated '"plan":[{"step":"a","status":"completed"}]'
          finish completed;;"#).await;
    f.send("go").await;
    f.ended(1).await;
    let plans = f.of_kind("plan");
    assert_eq!(plans.iter().map(|p| p.status.as_str()).collect::<Vec<_>>(), ["running", "running", "completed"]);
    assert!(plans.iter().all(|p| p.item == plans[0].item));
    assert_eq!(plans[2].data["steps"][0]["status"], "completed");
    f.daemon.shutdown().await;
}

impl Fixture {
    async fn card(&self) -> RecordBody {
        self.wait(|f| f.of_kind("approval_request").pop().filter(|r| r.status == "waiting")).await
    }

    async fn approve(&mut self, card: &RecordBody, decision: &str) {
        let thread = self.thread.clone();
        let reply = self.command(json!({
            "op": "approve", "thread": thread, "request": card.data["request"], "bind": card.data["bind"],
            "decision": decision, "scope": "once",
        })).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
    }

    /// Codex's answer to its request `id`.
    fn answer(&self, id: &str) -> Value {
        std::fs::read_to_string(self.tmp.path().join("trace")).unwrap().lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .find(|frame| frame["id"] == id)
            .unwrap_or_else(|| panic!("no answer to {id}"))["result"].clone()
    }
}

/// `ask_line` runs in the turn, and the turn ends with the answer.
fn asking(ask_line: &str) -> String {
    format!(r#"*'"method":"turn/start"'*) begin; {ask_line};; *'"id":"q1"'*) finish completed;;"#)
}

#[tokio::test]
async fn an_edit_outside_the_project_asks_even_when_edits_are_automatic() {
    let mut f = Fixture::new("auto_edit", &asking(
        r#"ask q1 item/fileChange/requestApproval '"itemId":"f1","changes":[{"path":"/etc/hosts","kind":{"type":"update","move_path":null},"diff":"+x"}]'"#
    )).await;
    f.send("go").await;
    let card = f.card().await;
    assert_eq!(card.data["type"], "file_change");
    assert_eq!(card.data["scope"], json!(["once"]));
    f.approve(&card, "decline").await;
    f.ended(1).await;
    assert_eq!(f.answer("q1"), json!({ "decision": "decline" }));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn network_access_and_extra_permissions_have_cards_of_their_own() {
    let mut f = Fixture::new("approval_required", &asking(
        r#"ask q1 item/commandExecution/requestApproval '"itemId":"c1","kind":"command","command":"curl x","cwd":"/p","networkApprovalContext":{"host":"example.com","protocol":"https"},"availableDecisions":["accept","cancel"]'"#
    )).await;
    f.send("go").await;
    let card = f.card().await;
    assert_eq!(card.data["type"], "network");
    assert_eq!(card.data["action"]["hosts"], json!(["example.com"]));
    assert_eq!(card.data["choices"], json!(["approve_once", "decline", "cancel"]));
    f.approve(&card, "cancel").await;
    f.ended(1).await;
    assert_eq!(f.answer("q1"), json!({ "decision": "cancel" }));
    f.daemon.shutdown().await;

    let mut f = Fixture::new("approval_required", &asking(
        r#"ask q1 item/permissions/requestApproval '"itemId":"p1","cwd":"/p","permissions":{"network":{"enabled":true},"fileSystem":null}'"#
    )).await;
    f.send("go").await;
    let card = f.card().await;
    assert_eq!(card.data["type"], "permissions");
    f.approve(&card, "approve_once").await;
    f.ended(1).await;
    assert_eq!(f.answer("q1"), json!({ "permissions": { "network": { "enabled": true } }, "scope": "turn" }));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_request_that_codex_withdraws_closes_its_card_during_the_turn() {
    let mut f = Fixture::new("approval_required",
        r#"*'"method":"turn/start"'*) begin
          ask q1 item/commandExecution/requestApproval '"itemId":"c1","command":"make","cwd":"/p"'
          note serverRequest/resolved '"requestId":"q1"';;"#).await;
    f.send("go").await;
    let card = f.wait(|f| f.of_kind("approval_request").pop().filter(|r| r.status != "waiting")).await;
    assert_eq!(card.status, "cancelled");
    assert!(f.of_kind("run").iter().all(|r| r.status == "running"));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn auto_answers_commands_web_access_and_extra_permissions_without_a_card() {
    let mut f = Fixture::new("auto_edit", &asking(
        r#"ask q1 item/permissions/requestApproval '"itemId":"p1","cwd":"/p","permissions":{"network":{"enabled":true},"fileSystem":null}'"#
    )).await;
    f.send("go").await;
    f.ended(1).await;
    assert_eq!(f.answer("q1"), json!({ "permissions": { "network": { "enabled": true } }, "scope": "turn" }));
    assert!(f.of_kind("approval_request").iter().all(|r| r.status != "waiting"));
    f.daemon.shutdown().await;

    let mut f = Fixture::new("auto_edit", &asking(
        r#"ask q1 item/commandExecution/requestApproval '"itemId":"c1","kind":"command","command":"curl x","cwd":"/p","networkApprovalContext":{"host":"example.com","protocol":"https"},"availableDecisions":["accept","cancel"]'"#
    )).await;
    f.send("go").await;
    f.ended(1).await;
    assert_eq!(f.answer("q1"), json!({ "decision": "accept" }));
    assert!(f.of_kind("approval_request").iter().all(|r| r.status != "waiting"));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn requests_bosun_cannot_show_are_answered_and_explained() {
    let mut f = Fixture::new("auto_edit",
        r#"*'"method":"turn/start"'*) begin
          ask q1 mcpServer/elicitation/request '"serverName":"x","mode":"form","message":"Your name?","requestedSchema":{"type":"object","properties":{"n":{"type":"string"}}}'
          ask q2 item/tool/call '"callId":"t1","tool":"lookup","arguments":{}'
          ask q3 item/unknown/request '"x":1';;
        *'"id":"q'[123]'"'*) echo x >> "$dir/answers"; [ $(wc -l < "$dir/answers") -lt 3 ] || finish completed;;"#).await;
    f.send("go").await;
    f.ended(1).await;
    f.wait(|f| f.of_kind("notice").into_iter().find(|n| n.data["code"] == "mcp_elicitation_unsupported")).await;
    let tool = f.of_kind("tool_call").pop().unwrap();
    assert_eq!((tool.status.as_str(), &tool.data["name"]), ("failed", &json!("lookup")));
    assert_eq!(f.answer("q1")["action"], "cancel");
    assert_eq!(f.answer("q2"), json!({ "success": false, "contentItems": [] }));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_turn_records_its_usage_files_questions_and_subagents() {
    let mut f = Fixture::new("read_only",
        r#"*'"method":"thread/start"'*) reply '{"thread":{"id":"native"},"model":"gpt-x"}';;
        *'"method":"turn/start"'*) begin
          item started '{"type":"fileChange","id":"f","status":"inProgress","changes":[]}'
          note item/fileChange/patchUpdated '"itemId":"f","changes":[{"path":"a","kind":{"type":"add"},"diff":"x"}]'
          item completed '{"type":"fileChange","id":"f","status":"completed","changes":[{"path":"a","kind":{"type":"add"},"diff":"x"}]}'
          item completed '{"type":"collabAgentToolCall","id":"c","tool":"spawnAgent","status":"completed","senderThreadId":"native","receiverThreadIds":["kid"],"prompt":"Look"}'
          printf '{"method":"item/completed","params":{"threadId":"kid","turnId":"k","item":{"type":"agentMessage","id":"km","text":"KID"}}}\n'
          item completed '{"type":"agentMessage","id":"m","text":"Done","questions":[{"title":"Next?","options":["Yes"]},{"title":"When?"}]}'
          note thread/compacted '"x":1'
          note thread/tokenUsage/updated '"tokenUsage":{"total":{"inputTokens":9,"cachedInputTokens":2,"outputTokens":3,"reasoningOutputTokens":1},"last":{"inputTokens":9,"cachedInputTokens":2,"outputTokens":3,"reasoningOutputTokens":1},"modelContextWindow":100}'
          finish completed;;"#).await;
    f.send("go").await;
    f.ended(1).await;
    let usage = f.of_kind("usage").pop().unwrap();
    assert_eq!((&usage.data["model"], &usage.data["input"], &usage.data["output"]), (&json!("gpt-x"), &json!(9), &json!(3)));
    let files = f.of_kind("file_change");
    assert_eq!(files.iter().map(|r| r.data["changes"].as_array().unwrap().len()).collect::<Vec<_>>(), [0, 1, 1]);
    let question = f.of_kind("question").pop().unwrap();
    assert_eq!((question.status.as_str(), &question.data["delivery"]), ("completed", &json!("follow_up")));
    // One message answers both, so they are one card.
    let asked = question.data["questions"].as_array().unwrap();
    assert_eq!(asked.iter().map(|q| &q["prompt"]).collect::<Vec<_>>(), ["Next?", "When?"]);
    assert_ne!(asked[0]["id"], asked[1]["id"]);
    let cards = f.of_kind("subagent");
    assert_eq!(cards.last().unwrap().data["result"], "KID");
    assert!(cards.iter().all(|c| c.item == "codex:child:kid" && c.data["title"] == "Look"));
    assert_eq!(f.of_kind("compaction").len(), 1);
    assert!(f.of_kind("assistant_message").iter().all(|m| m.data["text"] != "KID"));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_stop_while_codex_starts_keeps_the_message_from_running() {
    let mut f = Fixture::new("read_only", &format!(
        r#"*'"method":"thread/start"'*) echo x > "$dir/starting"; sleep 1; reply '{{"thread":{{"id":"native"}}}}';;
        *'"method":"turn/start"'*) {SAY};;"#
    )).await;
    f.send("go").await;
    f.wait(|f| f.tmp.path().join("starting").exists().then_some(())).await;
    let thread = f.thread.clone();
    let reply = f.command(json!({ "op": "interrupt", "thread": thread })).await;
    assert_eq!(reply["outcome"], "accepted", "{reply}");
    f.wait(|f| (!f.trace("thread/start").is_empty() && f.daemon.queue_store.depth(&f.thread).unwrap() == 0).then_some(())).await;
    assert_eq!(f.of_kind("run").last().unwrap().status, "interrupted");
    assert!(f.trace("turn/start").is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn unset_fields_and_receipts_do_not_hide_what_a_tool_returned() {
    let mut f = Fixture::new("read_only", r#"*'"method":"turn/start"'*) begin
          item completed '{"type":"mcpToolCall","id":"a","status":"failed","server":"docs","tool":"find","arguments":{},"result":null,"error":{"message":"boom"}}'
          item completed '{"type":"mcpToolCall","id":"b","status":"completed","server":"bosun","tool":"task_status","arguments":{},"result":{"content":[{"type":"text","text":"{}"},{"type":"text","text":"bosun-result-receipt:aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa"}]},"error":null}'
          item completed '{"type":"fileChange","id":"c","status":"completed","changes":[{"path":"a.txt","kind":{"type":"update","move_path":"b.txt"},"diff":"+x"}]}'
          note thread/tokenUsage/updated '"tokenUsage":{"total":{"inputTokens":20,"cachedInputTokens":0,"outputTokens":4,"reasoningOutputTokens":0},"last":{"inputTokens":10,"cachedInputTokens":0,"outputTokens":2,"reasoningOutputTokens":0}}'
          finish completed;;"#).await;
    f.send("go").await;
    let run = f.ended(1).await;
    assert_eq!((&run.data["trigger"], &run.data["steerSemantics"]), (&json!("user"), &json!("same_turn")));
    let tools: Vec<_> = f.of_kind("tool_call").into_iter().filter(|r| r.status != "running").collect();
    assert_eq!((tools[0].status.as_str(), &tools[0].data["error"]["message"]), ("failed", &json!("boom")));
    assert_eq!(tools[1].data["output"], json!({ "content": [{ "type": "text", "text": "{}" }] }));
    let change = &f.of_kind("file_change").pop().unwrap().data["changes"][0];
    assert_eq!((&change["kind"], &change["movePath"]), (&json!("update"), &json!("b.txt")));
    let usage = f.of_kind("usage").pop().unwrap();
    assert_eq!((&usage.data["input"], &usage.data["basis"]), (&json!(20), &json!("turn_delta")));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn thinking_in_the_middle_of_a_message_does_not_repeat_its_beginning() {
    let mut f = Fixture::new("read_only", r#"*'"method":"turn/start"'*) begin
          note item/agentMessage/delta '"itemId":"m","delta":"Hi "'
          note item/reasoning/summaryTextDelta '"itemId":"r","summaryIndex":0,"delta":"think"'
          note item/agentMessage/delta '"itemId":"m","delta":"there"'
          item completed '{"type":"agentMessage","id":"m","text":"Hi there"}'
          item completed '{"type":"reasoning","id":"r","summary":["think"]}'
          note item/reasoning/summaryTextDelta '"itemId":"r","summaryIndex":0,"delta":"late"'
          finish completed;;"#).await;
    f.send("go").await;
    f.ended(1).await;
    let thoughts = f.of_kind("reasoning");
    assert!(thoughts.iter().all(|r| r.item == thoughts[0].item), "{thoughts:?}");
    let messages: Vec<_> = f.of_kind("assistant_message").into_iter().filter(|r| r.status == "completed").collect();
    assert_eq!(messages.iter().map(|r| r.data["text"].as_str().unwrap()).collect::<Vec<_>>(), ["Hi there"]);
    f.daemon.shutdown().await;
}

/// Codex's lines for a subagent's file edit `$1`, whose patch is `$2`, with a request `$3` for it.
const CHILD_EDIT: &str = r#"child() { printf '{"method":"%s","params":{"threadId":"child","turnId":"c1",%s}}\n' "$1" "$2"; }
          child_edit() { child item/started '"item":{"type":"fileChange","id":"'"$1"'","status":"inProgress","changes":'"$2"'}'
            printf '{"id":"%s","method":"item/fileChange/requestApproval","params":{"threadId":"child","turnId":"c1","itemId":"%s"}}\n' "$3" "$1"; }"#;

#[tokio::test]
async fn a_subagents_edit_is_shown_with_its_patch_and_never_without_one() {
    let mut f = Fixture::new("approval_required", &format!(
        r#"*'"method":"turn/start"'*) {CHILD_EDIT}
          begin; child_edit f1 '[{{"path":"/p/a.txt","kind":{{"type":"add"}},"diff":"+hello"}}]' q1;;
        *'"id":"q1"'*) child_edit f2 '[]' q2;;
        *'"id":"q2"'*) finish completed;;"#
    )).await;
    f.send("go").await;
    let card = f.card().await;
    assert_eq!(card.data["type"], "file_change");
    let shown = card.data.to_string();
    assert!(shown.contains("a.txt") && shown.contains("+hello"), "{shown}");
    f.approve(&card, "approve_once").await;
    f.ended(1).await;
    assert_eq!(f.answer("q1"), json!({ "decision": "accept" }));
    assert_eq!(f.answer("q2"), json!({ "decision": "decline" }));
    let cards: std::collections::HashSet<_> = f.of_kind("approval_request").into_iter().map(|r| r.item).collect();
    assert_eq!(cards.len(), 1);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_subagent_that_asks_after_the_turn_is_declined_at_once() {
    let mut f = Fixture::new("approval_required", &format!(
        r#"*'"method":"turn/start"'*) {CHILD_EDIT}
          begin; finish completed; sleep 0.5
          child_edit f1 '[{{"path":"/p/a.txt","kind":{{"type":"add"}},"diff":"+hello"}}]' q1;;"#
    )).await;
    f.send("go").await;
    f.ended(1).await;
    let trace = f.tmp.path().join("trace");
    f.wait(|_| std::fs::read_to_string(&trace).unwrap().contains(r#""id":"q1""#).then_some(())).await;
    assert_eq!(f.answer("q1"), json!({ "decision": "decline" }));
    assert!(f.of_kind("approval_request").is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_stop_that_codex_ignores_or_refuses_ends_the_turn_anyway() {
    for answer in [":", r#"refuse '{"code":-32600,"message":"no"}'"#] {
        let mut f = Fixture::new("auto_edit", &format!(
            r#"*'"method":"turn/start"'*) begin; if [ "$n" = 1 ]; then note item/agentMessage/delta '"itemId":"m","delta":"HALF"'; else finish completed; fi;;
            *'"method":"turn/interrupt"'*) {answer};;"#
        )).await;
        f.send("go").await;
        f.wait(|f| f.of_kind("assistant_message").pop()).await;
        let thread = f.thread.clone();
        f.command(json!({ "op": "interrupt", "thread": thread })).await;
        assert_eq!(f.ended(1).await.status, "interrupted");
        let half = f.of_kind("assistant_message").pop().unwrap();
        assert_eq!((half.status.as_str(), &half.data["text"]), ("interrupted", &json!("HALF")));
        f.send("again").await;
        assert_eq!(f.ended(2).await.status, "completed");
        assert_eq!(f.trace("thread/resume").len(), 1);
        f.daemon.shutdown().await;
    }
}

#[tokio::test]
async fn a_command_that_finds_the_disk_full_is_refused_at_once() {
    let mut f = Fixture::new("auto_edit", "").await;
    f.daemon.shared.commands.ledger.fill_up();
    let thread = f.thread.clone();
    let text = "x".repeat(8192);
    let mut refused = json!(null);
    // Some commands still fit in the last page.
    for _ in 0..200 {
        refused = f.command(json!({ "op": "thread_settings", "thread": thread, "title": text })).await;
        if refused["reason"] == "disk_full" {
            break;
        }
    }
    assert_eq!((&refused["outcome"], &refused["reason"]), (&json!("rejected"), &json!("disk_full")), "{refused}");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_turn_that_ends_while_the_disk_is_full_is_shown_as_ended_once_there_is_room() {
    let mut f = Fixture::new("auto_edit", &format!(
        r#"*'"method":"turn/start"'*) begin; while [ ! -e "$dir/go" ]; do sleep 0.05; done
        item completed '{{"type":"agentMessage","id":"m","text":"{}"}}'; finish completed; echo x > "$dir/ended";;"#,
        "y".repeat(8192),
    )).await;
    f.send("go").await;
    f.wait(|f| f.of_kind("run").pop()).await;
    f.daemon.events.fill_up(false);
    std::fs::write(f.tmp.path().join("go"), "").unwrap();
    let ended = f.tmp.path().join("ended");
    f.wait(|_| ended.exists().then_some(())).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(f.of_kind("run").pop().unwrap().status, "running");

    f.daemon.events.fill_up(true);
    let run = f.ended(1).await;
    assert_eq!(run.status, "completed");
    assert_eq!(f.of_kind("run_progress").pop().unwrap().status, "completed");
    let said = f.of_kind("assistant_message").pop().unwrap();
    assert_eq!((said.status.as_str(), said.data["text"].as_str().unwrap().len()), ("completed", 8192));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_turn_that_fails_while_the_disk_is_full_says_so() {
    let mut f = Fixture::new("auto_edit", &format!(
        r#"*'"method":"turn/start"'*) begin; while [ ! -e "$dir/go" ]; do sleep 0.05; done
        item completed '{{"type":"agentMessage","id":"m","text":"{}"}}'; exit 1;;"#,
        "y".repeat(8192),
    )).await;
    f.send("go").await;
    f.wait(|f| f.of_kind("run").pop()).await;
    f.daemon.events.fill_up(false);
    std::fs::write(f.tmp.path().join("go"), "").unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    f.daemon.events.fill_up(true);
    let run = f.ended(1).await;
    assert_eq!(run.status, "failed");
    let error = f.of_kind("error").pop().unwrap();
    for text in [&run.data["error"], &error.data["message"]] {
        assert!(text.as_str().unwrap().contains("磁盘满了"), "{text}");
    }
    f.daemon.shutdown().await;
}

impl Fixture {
    /// Stores an encrypted file, as a client does before it sends a message.
    fn upload(&self, name: &str, mime: &str, bytes: &[u8]) -> Value {
        let (mut file, sealed) = crate::thread_ops::seal_blob(bytes).unwrap();
        (file.id, file.name, file.mime) = (Some(format!("att_{name}")), Some(name.to_owned()), Some(mime.to_owned()));
        let broker = self.daemon.shared.local_broker.lock().unwrap().clone().unwrap();
        if let crate::local_relay::BlobReservation::Ticket { ticket, .. } =
            broker.blobs().reserve(&file.blob, sealed.len()).unwrap()
        {
            broker.blobs().put_ciphertext(&file.blob, &ticket, &sealed).unwrap();
        }
        serde_json::to_value(file).unwrap()
    }
}

#[tokio::test]
async fn a_message_with_files_joins_the_running_turn() {
    let mut f = Fixture::new("read_only", r#"*'"method":"turn/start"'*) begin;;
        *'"method":"turn/steer"'*RACE*) refuse '{"code":-32600,"message":"expected turn id does not match the active turn"}';;
        *'"method":"turn/steer"'*REVIEW*) refuse '{"code":-32603,"message":"no","data":{"codexErrorInfo":{"activeTurnNotSteerable":{}}}}';;
        *'"method":"turn/steer"'*) reply '{"turnId":"t1"}'; case "$line" in *LAST*) finish completed;; esac;;"#).await;
    let (first, image, notes) = (
        f.upload("shot.png", "image/png", b"first"),
        f.upload("shot.png", "image/png", b"second"),
        f.upload("notes.txt", "text/plain", b"notes"),
    );
    let thread = f.thread.clone();
    let sent = f.command(json!({ "op": "send", "thread": thread, "text": "go", "delivery": "new", "attachments": [first] })).await;
    assert_eq!(sent["outcome"], "accepted", "{sent}");
    f.wait(|f| f.trace("turn/start").pop()).await;
    let run = f.daemon.shared.threads.lock().unwrap()[&thread].active_run.clone().unwrap();
    f.wait(|f| f.of_kind("run").pop()).await;

    let steered = f.command(json!({ "op": "send", "thread": thread, "text": "look", "delivery": "steer",
        "expectedRun": run, "attachments": [image, notes], "refs": [{ "ref": "ref_a" }] })).await;
    assert_eq!((&steered["outcome"], &steered["disposition"]), (&json!("accepted"), &json!("applied")), "{steered}");
    let params = f.trace("turn/steer")[0]["params"].clone();
    let picture = params["input"][1]["path"].as_str().unwrap();
    assert_eq!(params["input"][1]["type"], "localImage");
    assert_eq!(std::fs::read(picture).unwrap(), b"second");
    let text = params["input"][0]["text"].as_str().unwrap();
    let (said, files) = text.split_once("\nRead the attached local files as needed: ").unwrap();
    assert_eq!(said, "look");
    let files: Vec<String> = serde_json::from_str(files).unwrap();
    assert_eq!(std::fs::read(&files[0]).unwrap(), b"notes");
    // The file of the first message has the same name, and the turn still reads it.
    let earlier = f.trace("turn/start")[0]["params"]["input"][1]["path"].as_str().unwrap().to_owned();
    assert_eq!(std::fs::read(&earlier).unwrap(), b"first");
    let message = f.of_kind("user_message").pop().unwrap();
    assert_eq!((message.status.as_str(), &message.data["delivery"]), ("completed", &json!("steer")));
    assert_eq!(message.data["refs"], json!([{ "ref": "ref_a" }]));
    assert_eq!(message.data["attachments"].as_array().unwrap().len(), 2);

    let missing = json!({ "blob": "A".repeat(43), "fileKey": "A".repeat(43), "size": 3,
        "id": "att_x", "name": "x.txt", "mime": "text/plain" });
    let refused = f.command(json!({ "op": "send", "thread": thread, "text": "x", "delivery": "steer",
        "expectedRun": run, "attachments": [missing] })).await;
    assert_eq!(refused["reason"], "attachment_unavailable", "{refused}");
    assert_eq!(f.daemon.queue_store.depth(&thread).unwrap(), 1);

    // A turn that takes no message leaves it with the person, and the transcript shows nothing.
    let messages = f.of_kind("user_message").len();
    for text in ["RACE", "REVIEW"] {
        let refused = f.command(json!({ "op": "send", "thread": thread, "text": text, "delivery": "steer", "expectedRun": run })).await;
        assert_eq!(refused["reason"], "stale_run", "{refused}");
    }
    assert_eq!((f.of_kind("user_message").len(), f.of_kind("error").len()), (messages, 0));

    let last = f.command(json!({ "op": "send", "thread": thread, "text": "LAST", "delivery": "steer", "expectedRun": run })).await;
    assert_eq!(last["outcome"], "accepted", "{last}");
    f.ended(1).await;
    f.wait(|_| [picture, &files[0], &earlier].iter().all(|path| !Path::new(path).exists()).then_some(())).await;
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_refused_call_is_declined_and_a_result_submission_shows_nothing() {
    let mut f = Fixture::new("read_only", r#"*'"method":"turn/start"'*) begin
          item started '{"type":"commandExecution","id":"a","command":"make","cwd":"/p","status":"inProgress"}'
          item completed '{"type":"commandExecution","id":"a","command":"make","cwd":"/p","status":"declined"}'
          item started '{"type":"fileChange","id":"b","status":"inProgress","changes":[{"path":"a","kind":{"type":"add"},"diff":"x"}]}'
          item completed '{"type":"fileChange","id":"b","status":"declined","changes":[{"path":"a","kind":{"type":"add"},"diff":"x"}]}'
          item started '{"type":"mcpToolCall","id":"c","status":"inProgress","server":"bosun","tool":"submit_task_result","arguments":{"result":{"secret":1}}}'
          item completed '{"type":"mcpToolCall","id":"c","status":"completed","server":"bosun","tool":"submit_task_result","arguments":{"result":{"secret":1}},"result":{"content":[{"type":"text","text":"{\"accepted\":true}"}]}}'
          item started '{"type":"mcpToolCall","id":"d","status":"inProgress","server":"bosun","tool":"submit_task_result","arguments":{"result":2}}'
          item completed '{"type":"mcpToolCall","id":"d","status":"failed","server":"bosun","tool":"submit_task_result","arguments":{"result":2},"error":{"message":"schema"}}'
          finish completed;;"#).await;
    f.send("go").await;
    f.ended(1).await;
    assert_eq!(f.of_kind("command").pop().unwrap().status, "declined");
    assert_eq!(f.of_kind("file_change").pop().unwrap().status, "declined");
    let calls = f.of_kind("tool_call");
    assert_eq!(calls.iter().map(|c| c.status.as_str()).collect::<Vec<_>>(), ["running", "completed", "running", "failed"]);
    assert!(calls.iter().all(|c| c.data["input"].is_null()), "{calls:?}");
    assert!(calls[1].data["output"].is_null() && calls[1].data["error"].is_null());
    assert_eq!(calls[3].data["error"], json!({ "message": "Bosun task result submission failed" }));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_thread_another_program_holds_is_explained_and_kept() {
    let mut f = Fixture::new("read_only", &format!(
        r#"*'"method":"thread/resume"'*) if [ -e "$dir/free" ]; then reply '{{"thread":{{"id":"native"}}}}'; else
          refuse '{{"code":-32600,"message":"thread native at /home/someone/x already has an active writer"}}'; fi;;
        *'"method":"turn/start"'*) {SAY}; exit;;"#
    )).await;
    f.send("one").await;
    f.ended(1).await;
    f.wait(|f| f.daemon.events.get_thread(&f.thread).unwrap().unwrap().native_session_id).await;
    f.send("two").await;
    let text = "This thread is open in another Codex client. Close it there, then try again.";
    let run = f.ended(2).await;
    assert_eq!((run.status.as_str(), &run.data["failure"]["message"]), ("failed", &json!(text)));
    let errors = f.of_kind("error");
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].data, json!({
        "class": "permission_error", "retryable": true, "message": text, "code": "thread_writer_conflict",
    }));
    std::fs::write(f.tmp.path().join("free"), "").unwrap();
    f.send("three").await;
    assert_eq!(f.ended(3).await.status, "completed");
    assert!(f.of_kind("notice").is_empty(), "the native session goes on");
    // The refused message does not run later by itself.
    assert_eq!((f.trace("thread/start").len(), f.trace("turn/start").len()), (1, 2));
    f.daemon.shutdown().await;
}

impl Fixture {
    async fn pay_with(&mut self, mode: &str, revision: u64) -> Value {
        self.command(json!({ "op": "runtime_billing_set", "runtime": "codex", "mode": mode, "ifRevision": revision,
            "expiresAt": Utc::now().timestamp_millis() + 60_000 })).await
    }

    fn sign_in(&self, account: &str) {
        std::fs::write(self.tmp.path().join("account"), account).unwrap();
    }
}

#[tokio::test]
async fn only_the_chosen_way_to_pay_is_used() {
    const CHATGPT: &str = r#"{"account":{"type":"chatgpt"},"userId":"u","workspaceRouting":{"chatgptAccountId":"w"}}"#;
    const KEY: &str = r#"{"account":{"type":"apiKey"}}"#;
    let mut f = Fixture::new("read_only", &format!(
        r#"*'"method":"account/read"'*) reply "$(cat "$dir/account")";;
        *'"method":"turn/start"'*) case "$line" in *HOLD*) begin;; *) {SAY};; esac;;
        *'"method":"turn/interrupt"'*) reply '{{}}'; finish interrupted;;"#
    )).await;
    f.sign_in(CHATGPT);
    f.daemon.shared.machine_prefs.set_api_key_availability(None, Some(false));
    assert_eq!(f.pay_with("api_key", 0).await["reason"], "unavailable");

    // Nobody chose: another account gets a new session.
    f.send("one").await;
    assert_eq!(f.ended(1).await.status, "completed");
    f.sign_in(&CHATGPT.replace("\"w\"", "\"w2\""));
    f.send("two").await;
    assert_eq!(f.ended(2).await.status, "completed");
    assert_eq!(f.of_kind("notice")[0].data["code"], "session_restarted");
    assert_eq!(f.trace("thread/start").len(), 2);

    // The subscription was chosen, and Codex is signed in with a key now.
    assert_eq!(f.pay_with("subscription", 0).await["outcome"], "accepted");
    f.sign_in(KEY);
    f.send("three").await;
    let run = f.ended(3).await;
    assert_eq!(run.status, "failed");
    assert_eq!(run.data["failure"]["class"], "runtime_unavailable");
    assert_eq!(f.of_kind("error").last().unwrap().data["code"], "billing_unverified");
    assert_eq!(f.trace("turn/start").len(), 2);

    // A running turn takes no message that another account would pay for.
    f.sign_in(&CHATGPT.replace("\"w\"", "\"w2\""));
    f.send("HOLD").await;
    f.wait(|f| f.trace("turn/start").get(2).cloned()).await;
    f.daemon.shared.machine_prefs.set_api_key_availability(None, Some(true));
    assert_eq!(f.pay_with("api_key", 0).await["reason"], "busy");
    f.sign_in(KEY);
    let thread = f.thread.clone();
    let run = f.daemon.shared.threads.lock().unwrap()[&thread].active_run.clone().unwrap();
    let steered = f.command(json!({ "op": "send", "thread": thread, "text": "more", "delivery": "steer",
        "expectedRun": run })).await;
    assert_eq!((&steered["outcome"], &steered["reason"]), (&json!("rejected"), &json!("runtime_unavailable")), "{steered}");
    assert!(f.trace("turn/steer").is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_subagent_has_a_read_only_thread_that_outlives_the_parents_turn() {
    let mut f = Fixture::new("read_only",
        r#"*'"method":"turn/start"'*) begin
          kid() { printf '{"method":"%s","params":{"threadId":"kid","turnId":"k%s",%s}}\n' "$1" "$n" "$2"; }
          kid turn/started "\"turn\":{\"id\":\"k$n\"}"
          item completed '{"type":"collabAgentToolCall","id":"c","tool":"spawnAgent","status":"completed","senderThreadId":"native","receiverThreadIds":["kid"],"prompt":"Look"}'
          kid item/completed '"item":{"type":"commandExecution","id":"kc'$n'","command":"ls","cwd":"/p","status":"completed","aggregatedOutput":"a.txt","exitCode":0}'
          kid item/agentMessage/delta '"itemId":"km'$n'","delta":"KI"'
          finish completed;;"#).await;
    let project = f.daemon.projects.add_path(&f.tmp.path().canonicalize().unwrap(), None).unwrap().0.id;
    f.daemon.shared.threads.lock().unwrap().get_mut(&f.thread).unwrap().project_id = Some(project);
    f.send("go").await;
    f.ended(1).await;
    let linked = |f: &Fixture| f.of_kind("subagent").pop()?.data["childThread"].as_str().map(str::to_owned);
    let child = f.wait(linked).await;
    let of_child = |f: &Fixture, item: &str| f.daemon.events.latest_record_of_item(&child, item).unwrap()
        .map(|json| serde_json::from_str::<RecordBody>(&json).unwrap());

    let header = of_child(&f, "itm_thread").unwrap();
    assert_eq!((&header.data["parent"], &header.data["mode"]), (&json!({ "thread": f.thread }), &json!("read_only")));
    assert_eq!(header.native.unwrap()["thread"], "kid");
    let command = f.wait(|f| of_child(f, "codex:kc1")).await;
    assert_eq!((command.kind.as_str(), &command.data["output"]), ("command", &json!("a.txt")));
    assert_eq!(command.run.as_deref(), Some("codex:k1"));
    let sent = f.command(json!({ "op": "send", "thread": child, "text": "hi", "delivery": "new" })).await;
    assert_eq!(sent["reason"], "read_only_thread");
    let progress = f.of_kind("run_progress").into_iter().filter(|r| r.data["type"] == "subagent").next_back().unwrap();
    assert_eq!(progress.status, "interrupted");

    // The app-server ends while the child still works.
    f.daemon.shutdown().await;
    f.daemon = Fixture::daemon(f.tmp.path()).await;
    let message = of_child(&f, "codex:km1").unwrap();
    assert_eq!((message.status.as_str(), &message.data["text"]), ("interrupted", &json!("KI")));
    let card = f.of_kind("subagent").pop().unwrap();
    assert_eq!(card.data["agentsStates"]["kid"]["status"], "notFound");
    let state = f.wait(|f| f.daemon.shared.threads.lock().unwrap().get(&child).cloned()).await;
    assert!(crate::native_children::is_native_child(&state.last_header.unwrap()));
    assert_eq!(state.parent_thread, Some(f.thread.clone()));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_runtime_that_had_the_thread_before_goes_on_in_its_old_session() {
    let mut f = Fixture::new("read_only", &format!(
        r#"*'"method":"thread/resume"'*) if [ -e "$dir/lost" ]; then refuse '{{"code":-32600,"message":"no rollout found for thread id native"}}'; else reply '{{"thread":{{"id":"native"}},"modelProvider":"openai"}}'; fi;;
        *'"method":"turn/start"'*) {SAY};;"#
    )).await;
    let switch = |runtime: &str, epoch: u64, thread: &str| json!({ "op": "thread_runtime_switch", "thread": thread,
        "runtime": runtime, "expectedRuntimeEpoch": epoch });
    let thread = f.thread.clone();
    f.send("BEFORE").await;
    f.ended(1).await;
    for (epoch, runtime, text) in [(0, "claude", "BETWEEN"), (1, "codex", "AFTER"), (2, "claude", "AGAIN"), (3, "codex", "LAST")] {
        let turns = f.trace("turn/start").len();
        f.wait(|f| f.daemon.events.get_thread(&f.thread).unwrap().unwrap().native_session_id).await;
        let reply = f.command(switch(runtime, epoch, &thread)).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
        if text == "LAST" {
            std::fs::write(f.tmp.path().join("lost"), "").unwrap();
        }
        f.send(text).await;
        f.ended(turns + 1).await;
    }
    let sent: Vec<String> = f.trace("turn/start").iter()
        .map(|turn| turn["params"]["input"][0]["text"].as_str().unwrap().to_owned()).collect();
    // Claude is new to the thread. Codex still knows the first message.
    assert!(sent[1].contains("User: BEFORE"), "{}", sent[1]);
    assert!(sent[2].contains("User: BETWEEN") && !sent[2].contains("BEFORE"), "{}", sent[2]);
    // Codex lost its session, so it gets the whole conversation again.
    assert!(sent[4].contains("User: BEFORE") && sent[4].contains("User: AGAIN"), "{}", sent[4]);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_stop_is_noted_once_and_never_stops_a_later_run() {
    let mut f = Fixture::new("read_only", r#"*'"method":"turn/start"'*) begin;; *'"method":"turn/interrupt"'*) reply '{}'; sleep 0.5; finish interrupted;;"#).await;
    f.send("go").await;
    f.wait(|f| f.trace("turn/start").pop()).await;
    let thread = f.thread.clone();
    let run = f.daemon.shared.threads.lock().unwrap()[&thread].active_run.clone().unwrap();
    let stale = f.command(json!({ "op": "interrupt", "thread": thread, "run": "run_earlier" })).await;
    assert_eq!(stale["reason"], "stale_run", "{stale}");
    assert!(f.of_kind("notice").is_empty() && f.trace("turn/interrupt").is_empty());
    for _ in 0..2 {
        f.command(json!({ "op": "interrupt", "thread": thread, "run": run })).await;
    }
    assert_eq!(f.ended(1).await.status, "interrupted");
    let notices = f.of_kind("notice");
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert_eq!((&notices[0].data["code"], notices[0].run.as_ref()), (&json!("interrupt_requested"), Some(&run)));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn an_answered_question_keeps_the_answer_and_who_gave_it() {
    let mut f = Fixture::new("approval_required", r#"*'"method":"turn/start"'*) begin
          ask q1 item/tool/requestUserInput '"itemId":"i","questions":[{"id":"env","question":"Where?","options":[{"label":"staging","description":"x"}]}]';;
        *'"id":"q1"'*) finish completed;;"#).await;
    f.send("go").await;
    let card = f.wait(|f| f.of_kind("question").pop()).await;
    let thread = f.thread.clone();
    let answer = json!({ "env": { "selected": ["staging"], "other": null, "note": null } });
    let reply = f.command(json!({ "op": "answer", "thread": thread, "item": card.item, "request": card.data["request"],
        "bind": card.data["bind"], "origin": "user", "answer": answer })).await;
    assert_eq!(reply["outcome"], "accepted", "{reply}");
    f.ended(1).await;
    assert_eq!(f.answer("q1")["answers"]["env"]["answers"], json!(["staging"]));
    let done = f.of_kind("question").pop().unwrap();
    assert_eq!((done.status.as_str(), &done.data["answer"]), ("completed", &answer));
    assert_ne!(done.data["resolution"]["by"], json!(f.daemon.shared.identity.device));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_patch_that_changes_under_its_card_gets_a_new_card() {
    let mut f = Fixture::new("approval_required", r#"*'"method":"turn/start"'*) begin
          item started '{"type":"fileChange","id":"i","status":"inProgress","changes":[{"path":"a","kind":{"type":"update","move_path":null},"diff":"@@ -1 +1 @@\n-x\n+first"}]}'
          ask q1 item/fileChange/requestApproval '"itemId":"i"'
          while [ ! -e "$dir/seen" ]; do sleep 0.02; done
          note item/fileChange/patchUpdated '"itemId":"i","changes":[{"path":"a","kind":{"type":"update","move_path":null},"diff":"@@ -1 +1 @@\n-x\n+second"}]';;
        *'"id":"q1"'*) finish completed;;"#).await;
    f.send("go").await;
    let first = f.card().await;
    std::fs::write(f.tmp.path().join("seen"), "").unwrap();
    let second = f.wait(|f| f.of_kind("approval_request").pop().filter(|r| r.item != first.item)).await;
    let old = f.of_kind("approval_request").into_iter().rfind(|r| r.item == first.item).unwrap();
    assert_eq!((old.status.as_str(), &old.data["reason"]), ("cancelled", &json!("action_changed")));
    assert_eq!(second.data["changes"], json!([{ "path": "a", "kind": "update", "additions": 1, "deletions": 1,
        "diff": "@@ -1 +1 @@\n-x\n+second" }]));
    f.approve(&second, "approve_once").await;
    f.ended(1).await;
    assert_eq!(f.answer("q1"), json!({ "decision": "accept" }));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_run_says_that_its_runtime_starts_only_while_it_does() {
    let mut f = Fixture::new("read_only", &format!(r#"*'"method":"turn/start"'*) {SAY};;"#)).await;
    let starting = |f: &Fixture| -> Vec<Value> {
        f.of_kind("run").iter().filter(|r| r.status == "running").map(|r| r.data["starting"].clone()).collect()
    };
    f.send("one").await;
    f.ended(1).await;
    assert_eq!(starting(&f), [json!(true), json!(false)]);
    f.send("two").await;
    f.ended(2).await;
    assert_eq!(starting(&f)[2..], [Value::Null]);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn the_turn_asks_codex_for_the_account_and_the_configuration_at_once() {
    // The answer about the configuration comes only once the account was asked for.
    let mut f = Fixture::new("read_only", &format!(
        r#"*'"method":"config/read"'*) config=$id;;
        *'"method":"account/read"'*) reply '{{"account":null}}'
          printf '{{"id":%s,"result":{{"config":{{"model_reasoning_summary":"detailed"}}}}}}\n' "$config";;
        *'"method":"turn/start"'*) {SAY};;"#
    )).await;
    f.send("go").await;
    f.ended(1).await;
    assert_eq!(f.trace("turn/start")[0]["params"]["summary"], "detailed");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_device_that_catches_up_late_soon_has_the_text_that_it_missed() {
    let mut f = Fixture::new("read_only",
        r#"*'"method":"turn/start"'*) begin
          note item/agentMessage/delta '"itemId":"m","delta":"MISSED"'; sleep 4
          item completed '{"type":"agentMessage","id":"m","text":"MISSED"}'; finish completed;;"#
    ).await;
    f.send("go").await;
    f.wait(|f| f.trace("turn/start").first().cloned()).await;
    // The relay hands out nothing live to a device that is still reading the thread.
    tokio::time::sleep(Duration::from_millis(700)).await;
    let subscribed = std::time::Instant::now();
    f.client.send_json(&json!({ "v": 0, "t": "sub", "thread": f.thread })).unwrap();
    let key = f.daemon.shared.threads.lock().unwrap()[&f.thread].thread_key;
    let text = loop {
        let msg = recv_msg(&mut f.client).await;
        if msg["t"] != "frm" {
            continue;
        }
        let env: crate::protocol::FrameEnvelope = serde_json::from_value(msg).unwrap();
        let body: Value = crate::crypto::open_frame(&env, &f.daemon.identity.sign_public, &key).unwrap();
        if body["kind"] == "delta_snapshot" {
            break body["text"].clone();
        }
    };
    assert_eq!(text, "MISSED");
    assert!(subscribed.elapsed() < Duration::from_millis(1_500), "{:?}", subscribed.elapsed());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn only_the_message_that_names_a_question_answers_it() {
    let mut f = Fixture::new("read_only", r#"*'"method":"thread/start"'*) reply '{"thread":{"id":"native"}}';;
        *'"method":"turn/start"'*ASK*) begin
          item completed '{"type":"agentMessage","id":"a","text":"One","questions":[{"title":"Delete?","options":["Yes","No"]}]}'
          item completed '{"type":"agentMessage","id":"b","text":"Two","questions":[{"title":"Color?","options":["Red"]},{"title":"Size?"}]}'
          item completed '{"type":"agentMessage","id":"c","text":"Three","questions":[{"title":"Later?"}]}'
          finish completed;;
        *'"method":"turn/start"'*) begin; finish completed;;"#).await;
    let thread = f.thread.clone();
    f.send("ASK").await;
    f.ended(1).await;
    let of = |f: &Fixture, id: &str| f.of_kind("question").into_iter().rfind(|q| q.item.contains(id)).unwrap();
    let (delete, style, later) = (of(&f, ":a:"), of(&f, ":b:"), of(&f, ":c:"));
    assert_eq!(delete.data["linked"], true);

    // Words of the person that answer nothing leave all of them open.
    f.send("Yes").await;
    f.ended(2).await;
    assert_eq!(f.of_kind("question").len(), 3);

    let reply = |question: &str, answer: Value, text: &str| json!({ "op": "send", "thread": thread, "text": text, "delivery": "new",
        "answers": { "question": question, "answer": answer } });
    let id = |q: &RecordBody, n: usize| q.data["questions"][n]["id"].as_str().unwrap().to_owned();
    let answer = json!({ id(&delete, 0): { "selected": ["Yes"], "other": null } });
    for (question, answer, reason) in [
        ("nothing", answer.clone(), "unknown_request"),
        (delete.item.as_str(), json!({ id(&delete, 0): { "selected": ["Maybe"], "other": null } }), "invalid_answer"),
        (style.item.as_str(), json!({ id(&style, 0): { "selected": ["Red"], "other": null } }), "invalid_answer"),
    ] {
        assert_eq!(f.command(reply(question, answer, "x")).await["reason"], reason);
    }
    let sent = f.command(reply(&delete.item, answer.clone(), "Yes")).await;
    assert_eq!(sent["outcome"], "accepted", "{sent}");
    f.ended(3).await;
    // Codex gets the words alone.
    let prompt = f.trace("turn/start").pop().unwrap()["params"]["input"][0]["text"].as_str().unwrap().to_owned();
    assert!(prompt.ends_with("Yes") && !prompt.contains("Delete?"), "{prompt}");
    let message = f.of_kind("user_message").pop().unwrap();
    assert_eq!(message.data["answers"]["question"], delete.item.as_str());
    assert_eq!(message.data["answers"]["questions"][0]["prompt"], "Delete?");
    let settled = of(&f, ":a:");
    assert_eq!(settled.data["answer"][id(&delete, 0)]["selected"], json!(["Yes"]));
    assert_eq!((&settled.data["resolution"]["message"], settled.ts), (&json!(message.item), delete.ts));
    assert!(of(&f, ":b:").data["resolution"].is_null() && of(&f, ":c:").data["resolution"].is_null());
    assert_eq!(f.command(reply(&delete.item, answer, "Yes")).await["reason"], "stale_question");

    let dismiss = json!({ "op": "answer", "thread": thread, "item": later.item, "request": later.data["request"], "bind": later.data["bind"],
        "origin": "user", "answer": {}, "decline": true });
    let closed = f.command(dismiss.clone()).await;
    assert_eq!(closed["outcome"], "accepted", "{closed}");
    assert_eq!(of(&f, ":c:").status, "declined");
    assert_eq!(f.command(dismiss).await["reason"], "stale_question");
    assert_eq!(f.command(reply(&later.item, json!({ id(&later, 0): { "selected": [], "other": "now" } }), "now")).await["reason"], "stale_question");
    assert_eq!(f.of_kind("run").iter().filter(|r| r.status != "running").count(), 3);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_reply_that_waits_settles_its_question_once_it_is_sent() {
    let mut f = Fixture::new("read_only", r#"*'"method":"thread/start"'*) reply '{"thread":{"id":"native"}}';;
        *'"method":"turn/start"'*ASK*) begin
          item completed '{"type":"agentMessage","id":"a","text":"One","questions":[{"title":"Delete?","options":["Yes","No"]}]}';;
        *'"method":"turn/start"'*) begin; finish completed;;
        *'"method":"turn/steer"'*) reply '{"turnId":"t1"}'; finish completed;;"#).await;
    let thread = f.thread.clone();
    f.send("ASK").await;
    let question = f.wait(|f| f.of_kind("question").pop()).await;
    let id = question.data["questions"][0]["id"].as_str().unwrap().to_owned();
    let reply = json!({ "op": "send", "thread": thread, "text": "Yes", "delivery": "queue",
        "answers": { "question": question.item, "answer": { id.clone(): { "selected": ["Yes"], "other": null } } } });
    let queued = f.command(reply.clone()).await;
    assert_eq!(queued["disposition"], "queued", "{queued}");
    assert_eq!(f.command(reply.clone()).await["reason"], "stale_question");
    let edit = |change: Value| {
        let mut body = json!({ "op": "queue_edit", "thread": thread, "queuedItem": queued["item"] });
        body.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        body
    };
    // Taken back, it answers nothing.
    assert_eq!(f.command(edit(json!({ "cancel": true }))).await["outcome"], "accepted");
    assert_eq!(f.of_kind("question").len(), 1);

    let queued = f.command(reply).await;
    let edit = json!({ "op": "queue_edit", "thread": thread, "queuedItem": queued["item"], "text": "Yes, with a backup" });
    assert_eq!(f.command(edit).await["outcome"], "accepted");
    assert_eq!(f.of_kind("question").len(), 1);
    let run = f.daemon.shared.threads.lock().unwrap()[&thread].active_run.clone().unwrap();
    f.command(json!({ "op": "send", "thread": thread, "text": "end", "delivery": "steer", "expectedRun": run })).await;
    f.ended(2).await;
    let settled = f.of_kind("question").pop().unwrap();
    assert_eq!(settled.data["answer"][&id], json!({ "selected": [], "other": "Yes, with a backup", "note": null }));
    assert_eq!(settled.data["resolution"]["message"], queued["item"]);
    f.daemon.shutdown().await;
}
