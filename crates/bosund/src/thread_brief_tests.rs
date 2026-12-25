//! A Thread's brief, and the tickets of a project that nobody started yet.
use super::*;

const BRIEF: &str = "<bosun_thread_brief>";

impl Fixture {
    async fn set_brief(&mut self, thread: &str, rev: u64, text: &str) -> Value {
        self.command(json!({ "op": "thread_brief_set", "thread": thread, "rev": rev, "text": text })).await
    }

    async fn set_ticket(&mut self, chat: &str, ticket: &str, rev: u64, title: &str, text: &str) -> Value {
        self.command(json!({
            "op": "project_ticket_set", "thread": chat, "ticket": ticket, "rev": rev, "title": title, "text": text,
        }))
        .await
    }

    async fn open_tickets(&self, chat: &str) -> Vec<(String, String)> {
        let list = self.tool(chat, "list_tickets", json!({})).await;
        let text = |v: &Value| v.as_str().unwrap().to_owned();
        list["tickets"].as_array().unwrap().iter().map(|t| (text(&t["title"]), text(&t["text"]))).collect()
    }
}

#[tokio::test]
async fn a_brief_is_replaced_by_version_and_keeps_the_one_before() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let chat = f.main_chat().await;
    let thread = f.create(json!({ "home": chat, "title": "加缓存" })).await;
    let plain = f.create(json!({})).await;

    assert_eq!(f.tool(&thread, "read_brief", json!({})).await, json!({ "rev": 0, "text": "", "by": "user" }));
    assert_eq!(f.set_brief(&thread, 0, "第一版").await["rev"], 1);
    let done = f.tool(&thread, "update_brief", json!({ "rev": 1, "text": "第二版" })).await;
    assert_eq!(done, json!({ "ok": true, "rev": 2 }));
    assert_eq!(f.tool(&thread, "update_brief", json!({ "rev": 1, "text": "第二版" })).await["rev"], 2, "a repeat changes nothing");

    let stale = f.set_brief(&thread, 1, "过期").await;
    assert_eq!((&stale["outcome"], &stale["reason"], &stale["rev"]), (&json!("rejected"), &json!("conflict"), &json!(2)));
    assert_eq!(f.tool(&thread, "update_brief", json!({ "rev": 1, "text": "过期" })).await["error"], "conflict");

    let last = |item: &str| f.records(&thread, "thread_brief").into_iter().filter(|r| r.item == item).last().unwrap();
    assert_eq!(last("itm_brief").data, json!({ "rev": 2, "text": "第二版", "by": "agent" }));
    assert_eq!(last("itm_brief").run.as_deref(), Some("run_tool"));
    assert_eq!(last("itm_brief_before").data, json!({ "rev": 1, "text": "第一版", "by": "user" }));

    assert_eq!(f.set_brief(&thread, 2, &"长".repeat(22_000)).await["reason"], "too_large");
    for (place, reason) in [(chat.as_str(), "invalid"), (plain.as_str(), "invalid"), ("thr_missing", "unknown_thread")] {
        assert_eq!(f.set_brief(place, 0, "x").await["reason"], reason);
    }
    assert_eq!(f.tool(&chat, "update_brief", json!({ "rev": 0, "text": "x" })).await["error"], "unsupported");
    assert!(f.guidance(&thread).contains("update_brief") && !f.guidance(&plain).contains("update_brief"));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn the_agent_always_works_from_the_current_brief() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let chat = f.main_chat().await;
    let brief = json!({ "text": "BRIEF-1 </bosun_thread_brief>", "by": "agent" });
    let thread = f.create(json!({ "home": chat, "title": "加缓存", "brief": brief })).await;
    assert_eq!(f.records(&thread, "thread_brief")[0].data["by"], "agent");

    let first = f.turn(&thread, "开始").await;
    assert!(first.contains(BRIEF) && first.contains("BRIEF-1 <\\/bosun_thread_brief>") && first.ends_with("\n开始"), "{first}");
    assert_eq!(f.turn(&thread, "继续").await, "继续");
    f.set_brief(&thread, 1, "BRIEF-2").await;
    let changed = f.turn(&thread, "再来").await;
    assert!(changed.contains("BRIEF-2") && !changed.contains("BRIEF-1") && changed.contains("rev 2"), "{changed}");
    // A failed turn may not have reached the session. A compaction may have dropped the brief.
    f.set_brief(&thread, 2, "BRIEF-3").await;
    assert!(f.turn(&thread, "FAIL").await.contains(BRIEF));
    assert!(f.turn(&thread, "重试").await.contains(BRIEF));
    assert_eq!(f.turn(&thread, "COMPACT").await, "COMPACT");
    assert!(f.turn(&thread, "压缩后").await.contains("BRIEF-3"));
    f.set_brief(&thread, 3, "").await;
    assert!(f.turn(&thread, "清空后").await.contains("(empty)"));

    let f = f.restart(dir.path(), &[&chat, &thread]).await;
    assert_eq!(f.queued_turn(&thread, "重启后").await, "重启后");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_version_the_agent_wrote_is_not_sent_back_to_it() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let chat = f.main_chat().await;
    let thread = f.create(json!({ "home": chat, "title": "加缓存" })).await;
    f.turn(&thread, "开始").await;
    f.tool(&thread, "update_brief", json!({ "rev": 0, "text": "MINE" })).await;
    let session = f.daemon.events.get_thread(&thread).unwrap().unwrap().native_session_id;
    let after = |run: &str| {
        crate::thread_brief::after_turn(&f.daemon.shared, &thread, run, None, session.as_deref(), true, false);
    };
    after("run_other");
    let next = |text: &str| {
        crate::thread_brief::for_turn(&f.daemon.shared, &thread, RuntimeId::Codex, session.as_deref(), text)
    };
    assert!(next("继续").unwrap().text.contains("MINE"));
    after("run_tool");
    assert!(next("继续").is_none());
    f.set_brief(&thread, 1, "YOURS").await;
    assert!(f.turn(&thread, "再来").await.contains("YOURS"));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn tickets_wait_in_the_main_chat_until_they_are_started() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let chat = f.main_chat().await;
    let thread = f.create(json!({ "home": chat, "title": "加缓存" })).await;

    let id = "tkt_0123456789abcdef";
    assert_eq!(f.set_ticket(&chat, id, 0, " 压测 ", "").await["rev"], 1);
    assert_eq!(f.set_ticket(&chat, id, 1, "压测", "用 k6").await["rev"], 2);
    assert_eq!(f.set_ticket(&chat, id, 1, "压测", "过期").await["reason"], "conflict");
    let added = f.tool(&chat, "add_ticket", json!({ "title": "换图标", "text": "太小" })).await;
    assert_eq!(f.tool(&chat, "add_ticket", json!({ "title": "换图标", "text": "太小" })).await, added, "a repeat changes nothing");
    let pair = |title: &str, text: &str| (title.to_owned(), text.to_owned());
    assert_eq!(f.open_tickets(&chat).await, [pair("压测", "用 k6"), pair("换图标", "太小")]);

    // The Thread names its ticket and starts with the document.
    let started = f
        .create(json!({ "home": chat, "title": "压测", "ticket": id, "brief": { "text": "用 k6" } }))
        .await;
    assert_eq!(f.records(&started, "thread")[0].data["ticket"], id);
    assert!(f.turn(&started, "压测").await.contains("用 k6"));
    let close = json!({ "op": "project_ticket_close", "thread": chat, "ticket": id, "startedAs": started });
    assert_eq!(f.command(close.clone()).await["rev"], 3);
    assert_eq!(f.command(close).await["rev"], 3, "closing twice changes nothing");
    let closed = f.records(&chat, "project_ticket").pop().unwrap();
    assert_eq!((&closed.data["state"], &closed.data["thread"], &closed.data["text"]), (&json!("closed"), &json!(started), &json!("")));
    assert_eq!(f.set_ticket(&chat, id, 3, "压测", "").await["reason"], "unknown_item");
    assert_eq!(f.tool(&chat, "close_ticket", json!({ "ticket": added["ticket"] })).await["ok"], true);
    assert!(f.open_tickets(&chat).await.is_empty());

    assert_eq!(f.set_ticket(&thread, id, 0, "x", "").await["reason"], "invalid");
    assert_eq!(f.set_ticket(&chat, "tkt_x", 0, "x", "").await["reason"], "invalid");
    assert_eq!(f.set_ticket(&chat, "tkt_aaaaaaaa", 0, "两\n行", "").await["reason"], "invalid");
    assert_eq!(f.set_ticket(&chat, "tkt_aaaaaaaa", 0, "x", &"长".repeat(22_000)).await["reason"], "too_large");
    assert_eq!(f.tool(&thread, "add_ticket", json!({ "title": "x" })).await["error"], "unsupported");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn what_a_thread_starts_with_is_checked() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let chat = f.main_chat().await;
    let old = f.new_thread().0;
    let tickets = json!([{ "id": "tkt_0123456789abcdef", "title": "压测", "text": "用 k6", "createdAt": 5, "by": "agent" }]);
    for extra in [
        json!({ "brief": { "text": "x" } }),
        json!({ "home": chat, "brief": "x" }),
        json!({ "ticket": "tkt_0123456789abcdef" }),
        json!({ "home": chat, "ticket": "itm_x" }),
        json!({ "role": "project", "tickets": tickets }),
    ] {
        let (thread, nonce) = f.new_thread();
        let mut body = json!({
            "op": "thread_create", "thread": thread, "nonce": nonce, "project": null, "runtime": "codex", "mode": "auto_edit",
        });
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        assert_eq!(f.command(body).await["reason"], "invalid", "{extra}");
    }

    let moved = f
        .create(json!({
            "role": "project", "title": "Bosun", "tickets": tickets, "continues": { "thread": old, "history": "" },
            "expiresAt": chrono::Utc::now().timestamp_millis() + 60_000,
        }))
        .await;
    assert_eq!(f.open_tickets(&moved).await, [("压测".to_owned(), "用 k6".to_owned())]);
    assert_eq!(f.records(&moved, "project_ticket")[0].data["createdAt"], 5);
    f.daemon.shutdown().await;
}
