//! The records a thread gets from whole Codex turns, against a scripted `codex app-server`.

use super::*;
use crate::runtimes::{codex::CodexAdapter, AdapterFuture, RuntimeAdapter, TurnResult};
use std::os::unix::fs::PermissionsExt;

/// The real adapter, started with the script instead of an installed `codex`.
struct ScriptedCodex {
    inner: CodexAdapter,
    script: PathBuf,
}

impl RuntimeAdapter for ScriptedCodex {
    fn runtime_id(&self) -> RuntimeId {
        RuntimeId::Codex
    }
    fn is_alive<'a>(&'a self) -> AdapterFuture<'a, bool> {
        self.inner.is_alive()
    }
    fn native_session_id<'a>(&'a self) -> AdapterFuture<'a, Option<String>> {
        self.inner.native_session_id()
    }
    fn set_interaction_ctx(&self, ctx: RuntimeInteractionCtx) {
        self.inner.set_interaction_ctx(ctx);
    }
    fn set_session_extras(&self, extras: RuntimeSessionExtras) {
        self.inner.set_session_extras(extras);
    }
    fn update_mode(&self, mode: PermissionMode) {
        self.inner.update_mode(mode);
    }
    fn start_or_resume<'a>(
        &'a self,
        mut config: RuntimeSessionConfig,
    ) -> AdapterFuture<'a, Result<String, AdapterError>> {
        config.binary_override = Some(self.script.clone());
        self.inner.start_or_resume(config)
    }
    fn send_turn<'a>(
        &'a self,
        req: TurnRequest,
        events_tx: Option<mpsc::UnboundedSender<TurnEvent>>,
    ) -> AdapterFuture<'a, Result<TurnResult, AdapterError>> {
        self.inner.send_turn(req, events_tx)
    }
    fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        self.inner.interrupt()
    }
    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        self.inner.shutdown()
    }
}

struct Fixture {
    tmp: tempfile::TempDir,
    daemon: RunningDaemon,
    client: InProcessRelayClient,
    bundle: crate::identity_ext::LocalIdentityBundle,
    thread: String,
    sent: usize,
}

impl Fixture {
    /// `cases` are shell `case` arms on `$line`. `$n` counts the turns, over all processes.
    async fn new(mode: &str, cases: &str) -> Self {
        let tmp = tempdir().unwrap();
        let script = tmp.path().join("codex-stub");
        std::fs::write(&script, format!(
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
    *'"method":"thread/start"'*) reply '{{"thread":{{"id":"native"}}}}';;
    *'"method":"thread/resume"'*) reply '{{"thread":{{"id":"native"}}}}';;
  esac
done
"#,
            dir = tmp.path().display(),
        )).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let daemon = Self::daemon(tmp.path()).await;
        let (mut client, bundle, list) = bootstrap_and_auth_client(&daemon).await;
        let desc = ThreadDescriptor::new(&bundle.account, &daemon.identity.device).unwrap();
        let created = call_client_cmd(&mut client, &bundle, &daemon, "cmd_create", json!({
            "op": "thread_create", "thread": desc.thread, "nonce": desc.nonce, "project": null,
            "runtime": "codex", "mode": mode, "ckpt": list.checkpoint().unwrap(),
        })).await;
        assert_eq!(created["outcome"], "accepted", "{created}");
        Self { tmp, daemon, client, bundle, thread: desc.thread, sent: 0 }
    }

    async fn daemon(tmp: &Path) -> RunningDaemon {
        let daemon = start_test_daemon(tmp).await;
        let script = tmp.join("codex-stub");
        *daemon.shared.test_adapter_factory.lock().unwrap() = Some(Arc::new(move |_, _| {
            Arc::new(ScriptedCodex { inner: CodexAdapter::new(), script: script.clone() })
        }));
        daemon
    }

    async fn command(&mut self, body: Value) -> Value {
        self.sent += 1;
        let id = format!("cmd_{}", self.sent);
        call_client_cmd(&mut self.client, &self.bundle, &self.daemon, &id, body).await
    }

    async fn send(&mut self, text: &str) {
        let thread = self.thread.clone();
        let reply = self.command(json!({ "op": "send", "thread": thread, "text": text, "delivery": "new" })).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
    }

    fn records(&self) -> Vec<RecordBody> {
        self.daemon.events.read_records(&self.thread, 0, 0, 1024).unwrap().iter()
            .map(|row| serde_json::from_str(&row.payload_json).unwrap())
            .collect()
    }

    fn of_kind(&self, kind: &str) -> Vec<RecordBody> {
        self.records().into_iter().filter(|r| r.kind == kind).collect()
    }

    async fn wait<T>(&self, mut ready: impl FnMut(&Self) -> Option<T>) -> T {
        for _ in 0..2_000 {
            if let Some(found) = ready(self) {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("timed out; records: {:#?}", self.records());
    }

    /// Waits for `count` runs to end, and returns the last one.
    async fn ended(&self, count: usize) -> RecordBody {
        self.wait(|f| {
            let runs: Vec<_> = f.of_kind("run").into_iter().filter(|r| r.status != "running").collect();
            (runs.len() >= count).then(|| runs.last().unwrap().clone())
        }).await
    }

    fn trace(&self, method: &str) -> Vec<Value> {
        std::fs::read_to_string(self.tmp.path().join("trace")).unwrap().lines()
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
    let mut f = Fixture::new("auto_edit", &asking(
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

    let mut f = Fixture::new("auto_edit", &asking(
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
    let mut f = Fixture::new("auto_edit",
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
          finish completed;;"#).await;
    f.send("go").await;
    f.ended(1).await;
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
            r#"*'"method":"turn/start"'*) begin; [ "$n" = 1 ] || finish completed;; *'"method":"turn/interrupt"'*) {answer};;"#
        )).await;
        f.send("go").await;
        f.wait(|f| f.tmp.path().join("turns").exists().then_some(())).await;
        let thread = f.thread.clone();
        f.command(json!({ "op": "interrupt", "thread": thread })).await;
        assert_eq!(f.ended(1).await.status, "interrupted");
        f.send("again").await;
        assert_eq!(f.ended(2).await.status, "completed");
        assert_eq!(f.trace("thread/resume").len(), 1);
        f.daemon.shutdown().await;
    }
}
