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

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/// A turn of a script that keeps images in the folder of its conversation, as agy 1.6.4 does: `hand` a drawing on,
/// `draw` a file whose bytes differ by its second word, and `tell` the answer.
fn drawing(turn: &str) -> String {
    format!(r#"
      brain="$HOME/.gemini/antigravity-cli/brain"; mkdir -p "$brain/s1" "$brain/s2"
      hand() {{ for s in in_progress "${{2:-completed}}"; do update '{{"sessionUpdate":"tool_call_update","toolCallId":"'"$1"'","name":"invoke_subagent","kind":"other","status":"'"$s"'","rawInput":{{"TypeName":"image-generator"}},"rawOutput":null}}'; done; }}
      draw() {{ printf '%s' '{PNG}' | base64 -d > "$brain/$1"; printf '%s' "$2" >> "$brain/$1"; }}
      tell() {{ update '{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"'"$1"'"}}}}'; }}
      {turn}
      end"#)
}

/// The names of the images in the last state of each tool row.
fn drawn(f: &Fixture) -> Vec<Vec<String>> {
    let mut rows: Vec<RecordBody> = Vec::new();
    for row in f.of_kind("tool_call") {
        match rows.iter_mut().find(|known| known.item == row.item) {
            Some(known) => *known = row,
            None => rows.push(row),
        }
    }
    rows.iter().map(|r| r.data["attachments"].as_array().into_iter().flatten()
        .map(|file| file["name"].as_str().unwrap().to_owned()).collect()).collect()
}

async fn drawn_by(turn: &str) -> Vec<Vec<String>> {
    let mut f = Fixture::agy(&drawing(turn)).await;
    f.send("draw").await;
    assert_eq!(f.ended(1).await.status, "completed");
    let rows = drawn(&f);
    f.daemon.shutdown().await;
    rows
}

#[tokio::test]
async fn an_image_that_is_only_in_the_folder_of_the_conversation_goes_to_the_call_that_handed_it_on() {
    let mut f = Fixture::agy(&drawing(r#"
      if [ $n = 1 ]; then hand t1; sleep 0.6; draw s1/apple_1.jpg a; tell "![apple](file://$brain/s1/apple_1.jpg)"; else hand t2; tell "nothing"; fi"#)).await;
    f.send("draw").await;
    f.ended(1).await;
    assert_eq!(drawn(&f), [["apple_1.png"]], "named by what is in it");
    let row = f.of_kind("tool_call").pop().unwrap();
    assert_eq!((row.status.as_str(), &row.data["attachments"][0]["width"]), ("completed", &json!(1)));
    // An image of an earlier turn is no new one.
    f.send("again").await;
    f.ended(2).await;
    assert_eq!(drawn(&f), [vec!["apple_1.png".to_owned()], vec![]]);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn only_new_images_of_the_own_conversation_are_taken() {
    let none: [Vec<String>; 1] = [vec![]];
    // Without a drawing that was handed on, nothing is.
    assert!(drawn_by(r#"draw s1/a.png a; tell "[a](file://$brain/s1/a.png)""#).await.is_empty());
    assert_eq!(drawn_by(r#"hand t1 failed; draw s1/a.png a"#).await, none);
    assert_eq!(drawn_by(r#"hand t1; draw s2/a.png a; draw a.png b; tell "$brain/s2/a.png $brain/s1/../s2/a.png""#).await, none);
    assert_eq!(drawn_by(r#"hand t1; draw s2/a.png a; ln -s "$brain/s2/a.png" "$brain/s1/a.png"; tell a.png"#).await, none);
    assert_eq!(drawn_by(r#"hand t1; rm -r "$brain/s1"; draw s2/a.png a; ln -s "$brain/s2" "$brain/s1"; tell a.png"#).await, none);
    assert_eq!(drawn_by(r#"hand t1; echo "no image" > "$brain/s1/a.png"; draw s1/media__1.png a; tell a.png"#).await, none);
}

#[tokio::test]
async fn several_images_go_to_their_calls_and_a_doubtful_one_to_none() {
    let rows = |rows: &[&[&str]]| rows.iter().map(|row| row.iter().map(|&name| name.to_owned()).collect::<Vec<_>>()).collect::<Vec<_>>();
    let both = r#"hand t1; hand t2; draw s1/a.png a; sleep 0.05; draw s1/b.png b"#;
    assert_eq!(drawn_by(both).await, rows(&[&["a.png"], &["b.png"]]));
    // The first try brought none.
    assert_eq!(drawn_by("hand t1 failed; hand t2; draw s1/a.png a").await, rows(&[&[], &["a.png"]]));
    assert_eq!(drawn_by("hand t1; hand t2; draw s1/a.png a").await, rows(&[&[], &["a.png"]]));
    // One call and two images: the one that the answer names, or none.
    assert_eq!(drawn_by("hand t1; draw s1/shot.png a; draw s1/b.png b; tell b.png").await, rows(&[&["b.png"]]));
    assert_eq!(drawn_by("hand t1; draw s1/shot.png a; draw s1/b.png b").await, rows(&[&[]]));
}

#[tokio::test]
async fn a_name_in_the_answer_is_matched_whole_and_only_in_the_folder_of_the_conversation() {
    let rows = |rows: &[&[&str]]| rows.iter().map(|row| row.iter().map(|&name| name.to_owned()).collect::<Vec<_>>()).collect::<Vec<_>>();
    // Another name that ends in the same words, or a file of another folder, names none of the images.
    assert_eq!(drawn_by(r#"hand t1; draw s1/first.png a; draw s1/final.png b; tell '[poster](file://[scratch]/output/notfinal.png)'"#).await, rows(&[&[]]));
    assert_eq!(drawn_by(r#"hand t1; draw s1/first.png a; draw s1/final.png b; tell '[poster](file://[scratch]/output/final.png)'"#).await, rows(&[&[]]));
    assert_eq!(drawn_by("hand t1; draw s1/a.png a; sleep 0.05; draw s1/ba.png b; tell 'only ba.png'").await, rows(&[&["ba.png"]]));
    // A link to the folder of the conversation, also with an encoded name, still counts.
    assert_eq!(drawn_by(r#"hand t1; draw s1/first.png a; draw s1/final.png b; tell "[poster](file://$brain/s1/final.png)""#).await, rows(&[&["final.png"]]));
    assert_eq!(drawn_by(r#"hand t1; draw s1/a.png a; draw "s1/red apple.png" b; tell "[apple](file://$brain/s1/red%20apple.png)""#).await, rows(&[&["red apple.png"]]));
    // Two images of one call, one of them chosen and copied under another name: nothing says which, so none is taken.
    assert_eq!(drawn_by(r#"hand t1; draw s1/poster_1.jpg a; sleep 0.05; draw s1/poster_2.jpg b; tell '[海报](file://[scratch]/output/final.png) [提示词](file://[scratch]/output/prompt.txt)'"#).await, rows(&[&[]]));
}

/// What the thread changed to and from, in the order of the conversation.
fn changes(f: &Fixture) -> Vec<Value> {
    f.of_kind("notice").into_iter().filter(|r| r.data["code"] == "settings_changed").map(|r| r.data).collect()
}

#[tokio::test]
async fn a_level_that_nobody_picked_is_neither_sent_nor_taken_along() {
    let mut f = Fixture::agy(r#"end ;;
    *'"method":"session/set_config_option"'*) say "$line" >> "$dir/set"
      field() { say "$line" | sed -n 's/.*"'"$1"'":"\([^"]*\)".*/\1/p'; }
      if [ "$(field configId)" = model ]; then model=$(field value); else level=$(field value); fi
      option() { printf '{"id":"%s","type":"select","currentValue":"%s","options":[%s]}' "$1" "$2" "$3"; }
      reply '{"configOptions":['"$(option model "$model" '{"value":"neon"},{"value":"carbon"}'),$(option thought_level "${level:-high}" '{"value":"low"},{"value":"high"}')"']}'"#).await;
    let models: Vec<crate::protocol::RuntimeModel> = serde_json::from_value(json!([
        { "id": "neon", "label": "Neon", "default": true, "efforts": ["low", "high", "xhigh"], "defaultEffort": "high" },
        { "id": "carbon", "label": "Carbon", "efforts": ["low", "high"] },
    ])).unwrap();
    {
        let mut runtimes = f.daemon.shared.cached_runtimes.lock().unwrap();
        *runtimes = fixture_v1_runtimes();
        runtimes.iter_mut().find(|r| r.id == RuntimeId::Agy).unwrap().summary.models = Some(models);
    }
    let thread = f.thread.clone();
    let settings = |body: Value| {
        let mut command = json!({ "op": "thread_settings", "thread": thread });
        command.as_object_mut().unwrap().extend(body.as_object().unwrap().clone());
        command
    };
    let set = |f: &Fixture| -> Vec<(String, String)> {
        std::fs::read_to_string(f.tmp.path().join("set")).unwrap_or_default().lines().map(|line| {
            let params = serde_json::from_str::<Value>(line).unwrap()["params"].clone();
            (params["configId"].as_str().unwrap().to_owned(), params["value"].as_str().unwrap().to_owned())
        }).filter(|(id, _)| id != "mode").collect()
    };
    for (at, (model, sent)) in [("neon", "neon"), ("carbon", "carbon")].into_iter().enumerate() {
        let reply = f.command(settings(json!({ "model": model }))).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
        f.send("go").await;
        assert_eq!(f.ended(at + 1).await.status, "completed");
        let set = set(&f);
        assert_eq!(set.last().unwrap(), &("model".to_owned(), sent.to_owned()));
        assert!(set.iter().all(|(id, _)| id == "model"), "{set:?}");
    }
    assert_eq!(changes(&f).last().unwrap()["effort"], Value::Null);
    // One that was picked is sent, and goes along.
    f.command(settings(json!({ "effort": "low" }))).await;
    f.command(settings(json!({ "model": "neon" }))).await;
    f.send("go").await;
    f.ended(3).await;
    assert_eq!(set(&f).last().unwrap(), &("thought_level".to_owned(), "low".to_owned()));
    let last = changes(&f).pop().unwrap();
    assert_eq!((&last["model"], &last["effort"], &last["from"]["effort"]), (&json!("neon"), &json!("low"), &json!("low")));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_change_of_the_permissions_alone_is_told_in_the_conversation() {
    let mut f = Fixture::agy(r#"while [ ! -e "$dir/go" ]; do sleep 0.05; done; end"#).await;
    let thread = f.thread.clone();
    let choose = |mode: &str| json!({ "op": "permission_mode_set", "thread": thread, "mode": mode });
    f.send("go").await;
    let run = f.wait(|f| f.row("run", "running")).await.item;
    for mode in ["auto_edit", "auto_edit"] {
        let reply = f.command(choose(mode)).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
    }
    let told = changes(&f);
    assert_eq!(told.len(), 1, "the same mode again is no change: {told:?}");
    assert_eq!((&told[0]["from"]["mode"], &told[0]["mode"]), (&json!("approval_required"), &json!("auto_edit")));
    assert_eq!((&told[0]["running"], &told[0]["after"]), (&json!(true), &json!(run)));
    assert_eq!(told[0]["from"]["model"], told[0]["model"]);
    std::fs::write(f.tmp.path().join("go"), "").unwrap();
    f.ended(1).await;
    f.command(choose("approval_required")).await;
    let told = changes(&f);
    assert_eq!((&told[1]["from"]["mode"], &told[1]["mode"], &told[1]["running"]), (&json!("auto_edit"), &json!("approval_required"), &json!(false)));
    f.daemon.shutdown().await;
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
async fn an_image_that_comes_after_its_call_has_ended_goes_into_the_row_of_the_call() {
    let mut f = Fixture::agy(&format!(r#"
      call() {{ update '{{"sessionUpdate":"tool_call_update","toolCallId":"'"$1"'","name":"invoke_subagent","kind":"other","status":"'"$2"'","rawInput":{{"TypeName":"image-generator"}}'"$3"'}}'; }}
      image=',"content":[{{"type":"content","content":{{"type":"image","mimeType":"image/png","data":"{PNG}"}}}}]'
      call t1 in_progress; call t1 completed; sleep 0.1; call t1 completed "$image"; call t1 completed "$image"; call t2 in_progress; end
      sleep 0.2; call t2 completed "$image""#)).await;
    f.send("go").await;
    f.ended(1).await;
    let files = |r: &RecordBody| r.data["attachments"].as_array().map_or(0, Vec::len);
    // The second one was still running when the turn ended.
    f.wait(|f| (f.of_kind("tool_call").iter().filter(|r| files(r) == 1).count() == 2).then_some(())).await;
    let rows = f.of_kind("tool_call");
    let mut items: Vec<_> = rows.iter().map(|r| r.item.clone()).collect();
    items.sort();
    items.dedup();
    assert_eq!(items.len(), 2, "no row of its own: {rows:#?}");
    let with: Vec<_> = rows.iter().filter(|r| files(r) > 0).collect();
    assert!(with.iter().all(|r| r.status == "completed" && r.data["input"]["TypeName"] == "image-generator"));
    assert_ne!(with[0].item, with[1].item, "the same image is not added twice");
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

#[tokio::test]
async fn a_new_file_of_a_call_that_first_reported_itself_by_asking_is_an_add() {
    let mut f = Fixture::agy(r#"
      say '{"jsonrpc":"2.0","id":91,"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"t1","name":"write_file","kind":"edit","locations":[{"path":"'"$dir/new.txt"'"}],"rawInput":{"Path":"'"$dir/new.txt"'","Content":"new"},"content":[{"type":"diff","path":"'"$dir/new.txt"'","newText":"new"}]},"options":[{"kind":"allow_once","name":"y","optionId":"yes"},{"kind":"reject_once","name":"n","optionId":"no"}]}}'
      IFS= read -r answer; echo new > "$dir/new.txt"; edit t1 completed "$dir/new.txt"; end"#).await;
    f.send("go").await;
    let card = f.wait(|f| f.row("approval_request", "waiting")).await;
    let reply = f.command(json!({ "op": "approve", "thread": f.thread, "request": card.data["request"], "bind": card.data["bind"],
        "decision": "approve_once", "scope": "once" })).await;
    assert_eq!(reply["outcome"], "accepted", "{reply}");
    f.ended(1).await;
    let row = f.row("file_change", "completed").expect("a file change");
    let change = &row.data["changes"][0];
    assert_eq!((&change["kind"], &change["diff"]), (&json!("add"), &json!("@@\n+new\n")));
    assert!(f.of_kind("tool_call").is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_refused_edit_shows_its_file_and_no_raw_data() {
    let mut f = Fixture::agy(r#"
      ask() { say '{"jsonrpc":"2.0","id":9'$1',"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"t'$1'","name":"write_file","kind":"edit","locations":[{"path":"'"$dir/$2"'"}],"rawInput":{"Path":"'"$dir/$2"'","Content":"new"}'"$3"'},"options":[{"kind":"allow_once","name":"y","optionId":"yes"},{"kind":"reject_once","name":"n","optionId":"no"}]}}'; IFS= read -r answer; }
      diff() { say ',"content":[{"type":"diff","path":"'"$dir/$1"'","newText":"new"}]'; }
      failed() { update '{"sessionUpdate":"tool_call_update","toolCallId":"t'$1'","status":"failed","content":[{"type":"content","content":{"type":"text","text":"denied"}}]}'; }
      echo x > "$dir/old.txt"
      ask 1 old.txt "$(diff old.txt)"; failed 1
      ask 2 new.txt "$(diff new.txt)"; edit t2 failed "$dir/new.txt"
      ask 3 bare.txt; end; failed 3"#).await;
    f.send("go").await;
    for at in 0..3 {
        let card = f.wait(|f| f.of_kind("approval_request").into_iter().filter(|r| r.status == "waiting").nth(at)).await;
        let reply = f.command(json!({ "op": "approve", "thread": f.thread, "request": card.data["request"], "bind": card.data["bind"],
            "decision": "decline", "scope": "once" })).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
    }
    let rows = f.wait(|f| {
        let rows: Vec<_> = f.of_kind("file_change").into_iter().filter(|r| r.status == "declined").collect();
        (rows.len() == 3).then_some(rows)
    }).await;
    let shown: Vec<_> = rows.iter().map(|r| {
        let change = &r.data["changes"][0];
        (change["path"].as_str().unwrap().rsplit('/').next().unwrap(), change["kind"].as_str().unwrap(), change["diff"].as_str().unwrap_or(""))
    }).collect();
    assert_eq!(shown[0], ("old.txt", "update", "@@\n-x\n+new\n"));
    assert_eq!((shown[1].0, shown[1].1), ("new.txt", "add"));
    assert_eq!(shown[2], ("bare.txt", "add", ""));
    assert!(f.of_kind("tool_call").is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn the_words_of_a_refusal_follow_as_the_next_message() {
    let mut f = Fixture::agy(r#"
      say "$line" >> "$dir/prompts"
      if [ $n != 2 ]; then
        say '{"jsonrpc":"2.0","id":90,"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"t'$n'","name":"run_command","kind":"execute","rawInput":{"CommandLine":"make"}},"options":[{"kind":"allow_once","name":"y","optionId":"yes"},{"kind":"reject_once","name":"n","optionId":"no"}]}}'
        IFS= read -r answer; say "$answer" >> "$dir/answers"
      fi
      end"#).await;
    let thread = f.thread.clone();
    let decline = |card: &RecordBody, words: Option<&str>| {
        let mut body = json!({ "op": "approve", "thread": thread, "request": card.data["request"], "bind": card.data["bind"],
            "decision": "decline", "scope": "once" });
        if let Some(words) = words {
            body["feedback"] = json!(words);
        }
        body
    };
    let waiting = |f: &Fixture, at: usize| f.of_kind("approval_request").into_iter().filter(|r| r.status == "waiting").nth(at);

    f.send("go").await;
    let card = f.wait(|f| waiting(f, 0)).await;
    assert_eq!(card.data["action"]["declineFeedback"], "next_turn");
    let reply = f.command(decline(&card, Some("Use ninja"))).await;
    assert_eq!(reply["outcome"], "accepted", "{reply}");
    f.ended(2).await;
    let refused = f.row("approval_request", "declined").unwrap();
    assert_eq!(
        (&refused.data["resolution"]["feedback"], &refused.data["resolution"]["feedbackDelivery"]),
        (&json!("Use ninja"), &json!("queued")),
    );
    let said = f.of_kind("user_message").into_iter().filter(|r| r.data["approvalRequest"] == card.data["request"]).count();
    assert_eq!(said, 1);
    let prompts = std::fs::read_to_string(f.tmp.path().join("prompts")).unwrap();
    assert_eq!((prompts.lines().count(), prompts.lines().nth(1).unwrap().contains("Use ninja")), (2, true), "{prompts}");
    // The CLI got its own answer and nothing else.
    let answers = std::fs::read_to_string(f.tmp.path().join("answers")).unwrap();
    assert!(answers.contains(r#""optionId":"no""#) && !answers.contains("ninja"), "{answers}");

    // Without words nothing follows.
    f.send("again").await;
    let card = f.wait(|f| waiting(f, 1)).await;
    let reply = f.command(decline(&card, None)).await;
    assert_eq!(reply["outcome"], "accepted", "{reply}");
    f.ended(3).await;
    let prompts = std::fs::read_to_string(f.tmp.path().join("prompts")).unwrap();
    assert_eq!(prompts.lines().count(), 3, "{prompts}");
    f.daemon.shutdown().await;
}
