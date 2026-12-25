//! The records a thread gets from whole Claude turns, against a scripted `claude`.

use super::*;
use super::scripted::Fixture;
use crate::runtimes::claude::ClaudeAdapter;

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

impl Fixture {
    async fn claude(mode: &str, script: &str) -> Self {
        Self::start("claude", mode, |dir| format!(r#"#!/bin/sh
dir='{}'
say() {{ printf '%s\n' "$1"; }}
begin() {{ IFS= read -r _initialize; IFS= read -r prompt; say '{{"type":"system","subtype":"init","session_id":"s1","model":"m"}}'; }}
id() {{ printf '%s' "$1" | sed 's/.*"uuid":"\([^"]*\)".*/\1/'; }}
use() {{ say '{{"type":"assistant","session_id":"s1","parent_tool_use_id":'"$1"',"message":{{"id":"m1","model":"m","content":[{{"type":"tool_use","id":"'"$2"'","name":"'"$3"'","input":'"$4"'}}]}}}}'; }}
text() {{ say '{{"type":"assistant","session_id":"s1","message":{{"id":"m1","model":"m","content":[{{"type":"text","text":"'"$1"'"}}]}}}}'; }}
image() {{ say '{{"type":"user","parent_tool_use_id":'"$1"',"message":{{"content":[{{"type":"tool_result","tool_use_id":"'"$2"'","is_error":'"$3"',"content":[{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{PNG}"}}}}]}}]}}}}'; }}
result() {{ say '{{"type":"result","subtype":"success","uuid":"'"$1"'","session_id":"s1","is_error":false,"result":"'"$2"'","num_turns":1,"user_message_uuids":["'"$3"'"],"usage":{{"input_tokens":1,"output_tokens":1}}}}'; }}
{script}
"#, dir.display()), ClaudeAdapter::new).await
    }
}

#[tokio::test]
async fn images_in_results_reach_the_client_as_encrypted_files() {
    let mut f = Fixture::claude("full_access", r#"begin
use null tu_r Read '{"file_path":"/p/shots/home.png"}'; image null tu_r false
use null tu_b Bash '{"command":"shot"}'; image null tu_b true
use null tu_a Agent '{"description":"look","prompt":"x"}'
use '"tu_a"' tu_i Read '{"file_path":"/p/inner.png"}'; image '"tu_a"' tu_i false
text done
result u1 done "$(id "$prompt")""#).await;
    f.send("go").await;
    assert_eq!(f.ended(1).await.status, "completed");
    let broker = f.daemon.broker.as_ref().unwrap();
    let mut names = Vec::new();
    for record in f.records().iter().filter(|r| r.data["attachments"].is_array()) {
        let blob: BlobReference = serde_json::from_value(record.data["attachments"][0].clone()).unwrap();
        let sealed = broker.blobs().get_ciphertext(&blob.blob).unwrap().unwrap();
        assert_eq!(&crate::thread_ops::open_blob(&blob, &sealed).unwrap()[..4], b"\x89PNG");
        names.push(format!("{} {} {} {}", record.kind, record.status, record.data["output"], blob.name.unwrap()));
    }
    names.sort();
    assert_eq!(names, [
        r#"command failed "[image]" image-1.png"#,
        r#"tool_call completed "[image]" home.png"#,
        r#"tool_call completed "[image]" inner.png"#,
    ]);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_message_sent_into_a_reply_joins_its_run() {
    let mut f = Fixture::claude("full_access", r#"begin
text partial
IFS= read -r steered
result u1 '' "$(id "$prompt")"
text second
result u2 second "$(id "$steered")""#).await;
    f.send("go").await;
    let run = f.wait(|f| {
        f.of_kind("assistant_message").pop()?;
        f.daemon.shared.threads.lock().unwrap()[&f.thread].active_run.clone()
    }).await;
    let thread = f.thread.clone();
    let reply = f.command(json!({ "op": "send", "thread": thread, "text": "also", "delivery": "steer", "expectedRun": run })).await;
    assert_eq!(reply["outcome"], "accepted", "{reply}");
    let ended = f.ended(1).await;
    assert_eq!((ended.item.as_str(), ended.status.as_str()), (run.as_str(), "completed"));
    let message = f.of_kind("user_message").pop().unwrap();
    assert_eq!((&message.data["text"], message.run.as_deref()), (&json!("also"), Some(run.as_str())));
    let replies: Vec<_> = f.of_kind("assistant_message").into_iter().filter(|r| r.status == "completed")
        .map(|r| r.data["text"].as_str().unwrap().to_owned()).collect();
    assert_eq!(replies, ["partial", "second"]);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_compaction_says_how_much_it_saved() {
    let mut f = Fixture::claude("full_access", r#"begin
say '{"type":"system","subtype":"compact_boundary","session_id":"s1","compact_metadata":{"trigger":"auto","pre_tokens":9000,"post_tokens":700}}'
text done
result u1 done "$(id "$prompt")""#).await;
    f.send("go").await;
    f.ended(1).await;
    assert_eq!(f.of_kind("compaction")[0].data, json!({ "beforeTokens": 9000, "afterTokens": 700, "trigger": "auto" }));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_declined_plan_keeps_the_reason_in_the_thread() {
    let mut f = Fixture::claude("approval_required", r##"begin
say '{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"ExitPlanMode","tool_use_id":"tu_p","input":{"plan":"# Plan"}}}'
IFS= read -r answer; say "$answer" > "$dir/answer"
text done
result u1 done "$(id "$prompt")""##).await;
    f.send("go").await;
    let card = f.wait(|f| f.of_kind("plan_review").pop()).await;
    let thread = f.thread.clone();
    let reply = f.command(json!({ "op": "approve", "thread": thread, "request": card.data["request"], "bind": card.data["bind"],
        "planHash": card.data["planHash"], "decision": "decline", "scope": "once", "feedback": "Add tests" })).await;
    assert_eq!(reply["outcome"], "accepted", "{reply}");
    f.ended(1).await;
    let answer = std::fs::read_to_string(f.tmp.path().join("answer")).unwrap();
    assert!(answer.contains("The user declined the plan and asked for changes: Add tests"), "{answer}");
    let said = f.of_kind("user_message").pop().unwrap();
    assert_eq!((&said.data["text"], &said.data["delivery"]), (&json!("Add tests"), &json!("steer")));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_refused_subagent_is_declined_and_not_failed() {
    let mut f = Fixture::claude("approval_required", r#"begin
use null tu_a Agent '{"description":"look","prompt":"x"}'
use '"tu_a"' tu_i WebFetch '{"url":"https://example.com"}'
say '{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"WebFetch","tool_use_id":"tu_i","input":{"url":"https://example.com"}}}'
IFS= read -r _answer
image '"tu_a"' tu_i true
text done
result u1 done "$(id "$prompt")""#).await;
    f.send("go").await;
    let card = f.wait(|f| f.of_kind("approval_request").pop()).await;
    let thread = f.thread.clone();
    let reply = f.command(json!({ "op": "approve", "thread": thread, "request": card.data["request"], "bind": card.data["bind"],
        "decision": "decline", "scope": "once" })).await;
    assert_eq!(reply["outcome"], "accepted", "{reply}");
    f.ended(1).await;
    assert_eq!(f.of_kind("tool_call").pop().unwrap().status, "declined");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_follow_up_uses_the_running_cli_until_the_thread_needs_another_one() {
    let mut f = Fixture::claude("full_access", r#"echo $* >> "$dir/starts"
folder="$CLAUDE_CONFIG_DIR/projects/$(pwd -P | sed 's/[^A-Za-z0-9]/-/g')"; mkdir -p "$folder"
while IFS= read -r prompt; do
  case "$prompt" in *'"type":"user"'*)
    echo '{"type":"assistant","entrypoint":"bosun"}' >> "$folder/s1.jsonl"
    say '{"type":"system","subtype":"init","session_id":"s1","model":"m"}'
    result "u$(id "$prompt")" done "$(id "$prompt")" ;;
  esac
done"#).await;
    let starts = |f: &Fixture| -> Vec<String> {
        std::fs::read_to_string(f.tmp.path().join("starts")).unwrap().lines().map(str::to_owned).collect()
    };
    for count in 1..=3 {
        f.send("go").await;
        assert_eq!(f.ended(count).await.status, "completed");
    }
    assert_eq!(starts(&f).len(), 1);
    let thread = f.thread.clone();
    let changed = f.command(json!({ "op": "thread_settings", "thread": thread, "effort": "high" })).await;
    assert_eq!(changed["outcome"], "accepted", "{changed}");
    f.send("go").await;
    assert_eq!(f.ended(4).await.status, "completed");
    let starts = starts(&f);
    assert_eq!(starts.len(), 2);
    assert!(starts[1].contains("--effort high") && starts[1].ends_with("--resume s1"), "{}", starts[1]);
    f.daemon.shutdown().await;
}
