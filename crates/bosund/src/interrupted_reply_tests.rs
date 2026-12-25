//! A reply that was cut off reaches the session that dropped it, once.
use super::*;

const TAG: &str = "<bosun_interrupted_reply>";

#[tokio::test]
async fn codex_is_told_once_what_it_wrote_before_a_stop() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let thread = f.create(json!({})).await;
    assert_eq!(f.turn(&thread, "列七条").await, "列七条");
    assert_eq!(f.turn(&thread, "继续").await, "继续");

    f.turn(&thread, "写到第二条CUT").await;
    let next = f.turn(&thread, "接着写").await;
    assert!(next.contains(&format!("{TAG}\n写到第二条\n</bosun_interrupted_reply>")), "{next}");
    assert!(next.ends_with("\n接着写"));
    assert_eq!(f.turn(&thread, "好").await, "好");
    // The user sees only what they typed.
    assert!(f.records(&thread, "user_message").iter().any(|r| r.data["text"] == "接着写"));
    assert!(!f.records(&thread, "user_message").iter().any(|r| r.data["text"].as_str().unwrap().contains(TAG)));

    // A refused turn did not reach the session. A stop before any text leaves nothing to tell.
    f.turn(&thread, "写到第三条CUT").await;
    assert!(f.turn(&thread, "REFUSE").await.contains("写到第三条"));
    assert!(f.turn(&thread, "CUT").await.contains("写到第三条"));
    assert_eq!(f.turn(&thread, "CUT").await, "CUT");
    assert_eq!(f.turn(&thread, "又一轮").await, "又一轮");

    // Neither does a restart bring it back, and one before the next message does not lose it.
    f.turn(&thread, "写到第四条CUT").await;
    let f = f.restart(dir.path(), &[&thread]).await;
    assert!(f.queued_turn(&thread, "CUT").await.contains("写到第四条"));
    let f = f.restart(dir.path(), &[&thread]).await;
    assert_eq!(f.queued_turn(&thread, "重启后").await, "重启后");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn an_interrupted_reply_is_not_told_to_claude_or_a_new_session() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let claude = f.create(json!({ "runtime": "claude" })).await;
    f.turn(&claude, "写了一半CUT").await;
    assert_eq!(f.turn(&claude, "继续").await, "继续");

    let thread = f.create(json!({})).await;
    f.turn(&thread, "开始").await;
    f.turn(&thread, "写了一半CUT").await;
    let switch = json!({ "op": "thread_runtime_switch", "thread": thread, "expectedRuntimeEpoch": 0, "runtime": "claude" });
    assert_eq!(f.command(switch).await["outcome"], "accepted");
    let input = f.turn(&thread, "换一个").await;
    assert!(input.contains("<bosun_runtime_handoff>") && !input.contains(TAG), "{input}");

    let lost = f.create(json!({})).await;
    f.turn(&lost, "开始").await;
    f.turn(&lost, "写了一半CUT").await;
    f.daemon.events.clear_native_session(&lost).unwrap();
    let adapter = f.daemon.shared.create_runtime_adapter(&lost, RuntimeId::Codex);
    f.daemon.supervisor.register(&lost, adapter, None).await;
    let input = f.turn(&lost, "新会话").await;
    assert!(input.contains("<bosun_runtime_handoff>") && !input.contains(TAG), "{input}");
    f.daemon.shutdown().await;
}
