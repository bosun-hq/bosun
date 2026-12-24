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
