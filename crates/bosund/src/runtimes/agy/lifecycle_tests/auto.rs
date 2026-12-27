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
