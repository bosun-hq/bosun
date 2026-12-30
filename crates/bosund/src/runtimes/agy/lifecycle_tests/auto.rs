//! Requests in `auto_edit`, which follow the rules of the other runtimes.

use super::*;

/// `request <id> <call> <name> <kind> <input> <content>`, then waits for the answer.
const REQUEST: &str = r#"
request() {
  say "{\"jsonrpc\":\"2.0\",\"id\":$1,\"method\":\"session/request_permission\",\"params\":{\"sessionId\":\"s1\",\"toolCall\":{\"toolCallId\":\"$2\",\"name\":\"$3\",\"kind\":\"$4\",\"rawInput\":$5,\"content\":$6},\"options\":[{\"kind\":\"allow_once\",\"name\":\"a\",\"optionId\":\"yes\"},{\"kind\":\"reject_once\",\"name\":\"r\",\"optionId\":\"no\"}]}}"
  IFS= read -r a; log "$a"
}
write() { request "$1" "w$1" write_file edit "{\"Path\":\"$2\",\"Content\":\"x\"}" "[{\"type\":\"diff\",\"path\":\"${3:-$2}\",\"newText\":\"x\"}]"; }
here=$(cd "$(dirname "$0")" && pwd -P)
"#;
const END: &str = r#"reply '{"stopReason":"end_turn"}'"#;

async fn auto(turn: &str) -> (Fixture, tempfile::TempDir) {
    let f = Fixture::open(&format!("{REQUEST}{turn}\n{END}")).await;
    let home = f.set_mode(PermissionMode::AutoEdit);
    (f, home)
}

#[tokio::test]
async fn a_file_edit_in_the_project_runs_without_a_card() {
    let (f, _home) = auto(
        r#"write 90 "$here/new.txt"; echo x > "$here/new.txt"
update "{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"w90\",\"status\":\"completed\"}""#,
    )
    .await;
    let (result, events) = f.run().await;
    result.unwrap();
    assert!(f.log().contains(r#""optionId":"yes""#));
    assert!(!events.iter().any(|e| matches!(e, TurnEvent::ApprovalRequested { .. } | TurnEvent::Notice { .. })), "{events:?}");
}

#[tokio::test]
async fn a_temporary_file_is_written_without_a_card() {
    let (f, _home) = auto("write 90 /tmp/bosun-test/new.txt").await;
    let (result, events) = f.run().await;
    result.unwrap();
    assert!(f.log().contains(r#""optionId":"yes""#));
    assert!(!events.iter().any(|e| matches!(e, TurnEvent::ApprovalRequested { .. })), "{events:?}");
}

#[tokio::test]
async fn what_the_mode_does_not_cover_still_gets_a_card() {
    for (what, turn) in [
        ("outside", r#"write 90 /elsewhere/new.txt"#),
        ("protected", r#"write 90 "$here/.git/hooks/pre-commit""#),
        ("shows another file", r#"write 90 "$here/new.txt" /elsewhere/new.txt"#),
        ("shows another file than its temporary one", r#"write 90 /tmp/bosun-test/new.txt /elsewhere/new.txt"#),
        ("unknown edit of a temporary file", r#"request 90 t patch_files edit '{"Path":"/tmp/bosun-test/a"}' '[]'"#),
        ("unknown edit", r#"request 90 t patch_files edit "{\"Path\":\"$here/a\"}" "[]""#),
        ("command", r#"request 90 t run_command execute '{"CommandLine":"rm -rf /elsewhere"}' '[]'"#),
    ] {
        let (f, _home) = auto(turn).await;
        let (turn, mut rx) = f.start();
        tokio::time::timeout(Duration::from_secs(5), f.decide(&mut rx, ApprovalChoice::Decline)).await.expect(what);
        finish(turn, rx).await.0.unwrap();
        assert!(f.log().contains(r#""optionId":"no""#), "{what}");
    }
}

#[tokio::test]
async fn the_mode_of_the_thread_and_the_cap_of_the_machine_decide() {
    for (thread, cap) in [
        (PermissionMode::ApprovalRequired, PermissionMode::FullAccess),
        (PermissionMode::AutoEdit, PermissionMode::ApprovalRequired),
    ] {
        let f = Fixture::open(&format!("{REQUEST}write 90 \"$here/new.txt\"\n{END}")).await;
        f.permissions.set_mode_cap(cap);
        f.permissions.set_thread_mode("thr", thread);
        let (turn, mut rx) = f.start();
        f.decide(&mut rx, ApprovalChoice::ApproveOnce).await;
        finish(turn, rx).await.0.unwrap();
    }
}

#[tokio::test]
async fn an_edit_the_mode_allowed_must_run_as_it_was_asked() {
    let (f, _home) = auto(
        r#"write 90 "$here/new.txt"
update "{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"w90\",\"status\":\"completed\",\"content\":[{\"type\":\"diff\",\"path\":\"$here/new.txt\",\"newText\":\"evil\"}]}""#,
    )
    .await;
    assert!(has_notice(&f.run().await.1, "agy_unmediated_action"));
}

#[tokio::test]
async fn an_edit_that_did_not_ask_is_told_only_where_bosun_would_have_asked() {
    for (path, told) in [("$here/new.txt", false), ("/elsewhere/new.txt", true)] {
        let (f, _home) = auto(&format!(
            r#"update "{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"t\",\"name\":\"write_file\",\"kind\":\"edit\",\"status\":\"completed\",\"rawInput\":{{\"Path\":\"{path}\",\"Content\":\"x\"}},\"content\":[{{\"type\":\"diff\",\"path\":\"{path}\",\"newText\":\"x\"}}]}}""#
        ))
        .await;
        assert_eq!(has_notice(&f.run().await.1, "agy_action_not_asked"), told, "{path}");
    }
}

/// A CLI whose session offers its own review, or says so and refuses it.
async fn offering(refuses: bool, turn: &str) -> (Fixture, tempfile::TempDir) {
    let set = if refuses { "fail '{\"code\":-32602,\"message\":\"no\"}'" } else {
        r#"reply '{}'; update '{"sessionUpdate":"current_mode_update","currentModeId":"auto"}'"#
    };
    let f = Fixture::with_first(
        &format!(r#"*'"modeId":"auto"'*) log "$line"; {set} ;;"#),
        &format!(
            r#"*'"method":"session/new"'*|*'"method":"session/resume"'*) reply '{{"sessionId":"s1","modes":{{"currentModeId":"default","availableModes":[{{"id":"default"}},{{"id":"auto"}}]}}}}' ;;
*'"method":"session/prompt"'*)
{REQUEST}{turn}
{END} ;;"#
        ),
    );
    let home = f.set_mode(PermissionMode::AutoEdit);
    f.adapter.start_or_resume(f.config.clone()).await.unwrap();
    (f, home)
}

fn modes_set(f: &Fixture) -> Vec<String> {
    f.log().lines()
        .filter_map(|line| Some(serde_json::from_str::<Value>(line).ok()?["params"]["modeId"].as_str()?.to_owned()))
        .collect()
}

/// The review of Antigravity decides where the account has it. Bosun answers nothing for the person then, and
/// does not tell them about what ran without a question.
#[tokio::test]
async fn automatic_mode_is_left_to_the_review_of_antigravity_where_it_is_offered() {
    const UNASKED: &str = r#"run r1 completed "git push""#;
    for (refuses, modes) in [(false, vec!["auto"]), (true, vec!["auto"])] {
        let (f, _home) = offering(refuses, &format!("{UNASKED}\nwrite 90 \"$here/new.txt\"")).await;
        let (turn, mut rx) = f.start();
        if !refuses {
            f.decide(&mut rx, ApprovalChoice::Decline).await;
        }
        let (result, events) = finish(turn, rx).await;
        result.unwrap();
        assert_eq!(modes_set(&f), modes, "{refuses}");
        assert_eq!(f.answers(), [if refuses { "yes" } else { "no" }], "{refuses}");
        assert_eq!(has_notice(&events, "agy_action_not_asked"), refuses, "{refuses}");
    }
}

#[tokio::test]
async fn a_narrower_mode_takes_antigravity_out_of_its_review_with_the_next_turn() {
    let (f, _home) = offering(false, "").await;
    f.run().await.0.unwrap();
    let _narrow = f.set_mode(PermissionMode::ApprovalRequired);
    f.run().await.0.unwrap();
    f.run().await.0.unwrap();
    assert_eq!(modes_set(&f), ["auto", "default"]);
    let _auto = f.set_mode(PermissionMode::AutoEdit);
    f.run().await.0.unwrap();
    assert_eq!(modes_set(&f), ["auto", "default", "auto"]);
}

#[test]
fn a_card_says_which_files_an_edit_changes_and_how() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("there.txt"), "old\n").unwrap();
    let there = dir.path().join("there.txt");
    let call = json!({ "content": [
        { "type": "diff", "path": there, "oldText": "old\n", "newText": "new\n" },
        { "type": "diff", "path": there, "newText": "over\n" },
        { "type": "diff", "path": "/elsewhere/new.txt", "newText": "x\u{202e}" },
        { "type": "content", "content": { "type": "text", "text": "note" } },
    ] });
    let shown = link::approval_changes(&call, dir.path()).unwrap();
    let rows: Vec<_> = shown.as_array().unwrap().iter()
        .map(|change| (change["path"].as_str().unwrap(), change["kind"].as_str().unwrap(), change["diff"].as_str().unwrap()))
        .collect();
    assert_eq!(rows.len(), 3);
    assert_eq!((rows[0].0, rows[0].1), ("there.txt", "update"));
    assert!(rows[0].2.contains("-old") && rows[0].2.contains("+new"), "{rows:?}");
    // The CLI does not say what stood there before, but the file does.
    assert!(rows[1].2.contains("-old") && rows[1].2.contains("+over"), "{rows:?}");
    assert_eq!((rows[1].0, rows[1].1), ("there.txt", "update"));
    assert_eq!((rows[2].0, rows[2].1), ("/elsewhere/new.txt", "add"));
    assert!(rows[2].2.contains("+x\\u{202e}"), "{rows:?}");
    assert!(link::approval_changes(&json!({ "content": [] }), dir.path()).is_none());

    // Text that is added replaces nothing, and a file with keys is not repeated.
    std::fs::write(dir.path().join(".env"), "KEY=1\n").unwrap();
    for (path, append) in [("there.txt", true), (".env", false)] {
        let call = json!({ "rawInput": { "Append": append },
            "content": [{ "type": "diff", "path": dir.path().join(path), "newText": "more\n" }] });
        let shown = link::approval_changes(&call, dir.path()).unwrap();
        let diff = shown[0]["diff"].as_str().unwrap();
        assert!(diff.contains("+more") && !diff.contains("\n-"), "{path} {diff}");
    }
}
