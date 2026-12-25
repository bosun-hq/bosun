//! The records a thread gets from whole Antigravity turns, against a scripted `agy acp`.

use super::*;
use super::scripted::Fixture;
use crate::runtimes::agy::AgyAcpAdapter;

impl Fixture {
    /// `turn` runs for each prompt; `$n` counts them.
    async fn agy(turn: &str) -> Self {
        Self::start("agy", "approval_required", |dir| format!(r#"#!/bin/sh
dir='{}'
say() {{ printf '%s\n' "$1"; }}
reply() {{ say '{{"jsonrpc":"2.0","id":'"$id"',"result":'"$1"'}}'; }}
update() {{ say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"s1","update":'"$1"'}}}}'; }}
run() {{ update '{{"sessionUpdate":"tool_call_update","toolCallId":"'"$1"'","name":"run_command","kind":"execute","status":"'"$2"'","rawInput":{{"CommandLine":"make"}},"rawOutput":"'"$3"'"}}'; }}
edit() {{ update '{{"sessionUpdate":"tool_call_update","toolCallId":"'"$1"'","name":"write_file","kind":"edit","status":"'"$2"'","content":[{{"type":"diff","path":"'"$3"'","newText":"new"'"$4"'}}]}}'; }}
end() {{ reply '{{"stopReason":"end_turn"}}'; }}
n=0
while IFS= read -r line; do
  id=$(say "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) reply '{{"protocolVersion":1,"agentInfo":{{"name":"agy","version":"1.5.25"}},"agentCapabilities":{{"promptCapabilities":{{"image":true}},"sessionCapabilities":{{"resume":{{}}}}}}}}' ;;
    *'"method":"session/new"'*) reply '{{"sessionId":"s1","modes":{{"currentModeId":"default","availableModes":[]}}}}' ;;
    *'"method":"session/prompt"'*) n=$((n+1)); {turn} ;;
  esac
done
"#, dir.display()), || AgyAcpAdapter::new(true)).await
    }

    fn row(&self, kind: &str, status: &str) -> Option<RecordBody> {
        self.of_kind(kind).into_iter().find(|r| r.status == status)
    }
}

#[tokio::test]
async fn a_tool_that_ends_after_its_turn_finishes_its_row() {
    let mut f = Fixture::agy(r#"
      if [ $n = 1 ]; then run t1 in_progress; run t2 in_progress; end; while [ ! -e "$dir/go" ]; do sleep 0.05; done; run t1 completed built
      else run t1 completed again; end; fi"#).await;
    f.send("go").await;
    let run = f.ended(1).await;
    assert_eq!(run.status, "completed");
    assert!(f.of_kind("command").iter().all(|r| r.status == "running"));
    std::fs::write(f.tmp.path().join("go"), "").unwrap();
    let row = f.wait(|f| f.row("command", "completed")).await;
    assert_eq!((row.run.as_deref(), &row.data["output"], &row.data["command"]["shell"]), (Some(run.item.as_str()), &json!("built"), &json!("make")));
    // A repeated completion belongs to no later turn.
    f.send("again").await;
    f.ended(2).await;
    assert_eq!(f.of_kind("command").iter().filter(|r| r.status == "completed").count(), 1);
    // The other call can no longer end once its process is gone.
    let (adapter, _) = f.daemon.supervisor.get_adapter(&f.thread).await.unwrap();
    adapter.shutdown().await.unwrap();
    let row = f.wait(|f| f.row("command", "interrupted")).await;
    assert_eq!(row.run, Some(run.item));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn an_edit_shows_its_files_only_when_the_text_before_is_known() {
    let mut f = Fixture::agy(r#"
      echo x > "$dir/old.txt"
      edit t1 in_progress "$dir/old.txt" ',"oldText":"x"'; edit t1 completed "$dir/old.txt" ',"oldText":"x"'
      edit t2 in_progress "$dir/new.txt"; sleep 0.2; echo new > "$dir/new.txt"; edit t2 completed "$dir/new.txt"
      edit t3 in_progress "$dir/old.txt"; edit t3 completed "$dir/old.txt"
      update '{"sessionUpdate":"tool_call","toolCallId":"t4","name":"write_file","kind":"edit","status":"in_progress","locations":[{"path":"'"$dir/late.txt"'"}]}'
      sleep 0.2; echo new > "$dir/late.txt"; edit t4 completed "$dir/late.txt"; end"#).await;
    f.send("go").await;
    f.ended(1).await;
    let changes: Vec<_> = f.of_kind("file_change").into_iter().filter(|r| r.status == "completed")
        .map(|r| (r.data["changes"][0]["kind"].clone(), r.data["changes"][0]["diff"].clone())).collect();
    assert_eq!(changes, [(json!("update"), json!("@@\n-x\n+new\n")), (json!("add"), json!("@@\n+new\n")), (json!("add"), json!("@@\n+new\n"))]);
    let unknown = f.row("tool_call", "completed").unwrap();
    assert_eq!((&unknown.data["server"], &unknown.data["name"]), (&json!("agy"), &json!("edit (prior content unknown)")));
    f.daemon.shutdown().await;
}
