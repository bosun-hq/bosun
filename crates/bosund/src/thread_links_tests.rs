//! Links between Threads, and what an agent finds in the other Threads of its project.
use super::*;

const LINKED: &str = "<bosun_linked_threads>";

#[tokio::test]
async fn a_thread_gets_the_conclusions_of_the_linked_ones_and_again_when_they_change() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let chat = f.main_chat().await;
    let cache = f.create(json!({ "home": chat, "title": "加缓存" })).await;
    let load = f.create(json!({ "home": chat, "title": "压测", "links": [{ "thread": cache, "at": 5 }] })).await;
    let link = |to: &str, at: i64, removed: bool| {
        json!({ "op": "thread_link", "thread": cache, "links": [{ "thread": to, "at": at, "removed": removed }] })
    };
    assert_eq!(f.command(link(&load, 5, false)).await["outcome"], "accepted");
    assert_eq!(f.records(&cache, "thread_links")[0].data, json!({ "links": [{ "thread": load, "at": 5 }] }));

    let first = f.turn(&load, "开始").await;
    assert!(first.contains(LINKED) && first.contains(&format!("加缓存 ({cache}, not started)")), "{first}");
    assert!(first.ends_with("\n开始"));
    assert_eq!(f.turn(&load, "继续").await, "继续");

    f.turn(&cache, "这里说的话不带过去").await;
    f.tool(&cache, "finish_thread", json!({ "summary": "用 Redis，命中率 93%" })).await;
    let changed = f.turn(&load, "再来").await;
    assert!(changed.contains("finished") && changed.contains("Conclusion: 用 Redis，命中率 93%"), "{changed}");
    assert!(!changed.contains("这里说的话"), "{changed}");
    assert_eq!(f.turn(&load, "好").await, "好");
    // A compaction may have dropped it.
    f.turn(&load, "COMPACT").await;
    assert!(f.turn(&load, "压缩后").await.contains(LINKED));

    // An older change does not bring a removed link back.
    assert_eq!(f.command(link(&load, 9, true)).await["outcome"], "accepted");
    assert_eq!(f.command(link(&load, 7, false)).await["outcome"], "accepted");
    assert_eq!(f.records(&cache, "thread_links").len(), 2);
    let gone = f.turn(&cache, "还有吗").await;
    assert!(gone.contains("(none)") && !gone.contains("压测"), "{gone}");
    assert_eq!(f.turn(&cache, "没有了").await, "没有了");

    let bad = json!({ "op": "thread_link", "thread": chat, "links": [{ "thread": load, "at": 5 }] });
    assert_eq!(f.command(bad).await["reason"], "invalid");
    assert_eq!(f.command(link(&cache, 5, false)).await["reason"], "invalid");

    let f = f.restart(dir.path(), &[&load]).await;
    assert_eq!(f.queued_turn(&load, "重启后").await, "重启后");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn what_the_client_knew_is_used_while_the_other_machine_is_silent() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let chat = f.main_chat().await;
    let far = f.new_thread().0;
    let links = json!([{ "thread": far, "at": 5, "title": "迁移", "state": "finished", "summary": "分三步迁移" }]);
    let thread = f.create(json!({ "home": chat, "title": "清理", "links": links })).await;
    let first = f.turn(&thread, "开始").await;
    assert!(first.contains("迁移") && first.contains("Conclusion: 分三步迁移"), "{first}");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn agents_link_threads_of_their_own_project_only() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let chat = f.main_chat().await;
    let cache = f.create(json!({ "home": chat, "title": "加缓存" })).await;
    let load = f.create(json!({ "home": chat, "title": "压测" })).await;
    let other_chat = f.main_chat().await;
    let other = f.create(json!({ "home": other_chat, "title": "别的项目" })).await;

    assert_eq!(f.tool(&load, "link_thread", json!({ "to": cache })).await, json!({ "ok": true }));
    for (thread, to) in [(&load, &cache), (&cache, &load)] {
        assert_eq!(f.records(thread, "thread_links")[0].data["links"][0]["thread"], json!(to));
    }
    assert_eq!(f.tool(&load, "link_thread", json!({ "to": other })).await["error"], "unknown_thread");
    assert_eq!(f.tool(&load, "link_thread", json!({ "to": load })).await["error"], "invalid");
    assert_eq!(f.tool(&chat, "link_thread", json!({ "thread": cache, "to": load })).await["ok"], true);
    assert!(f.records(&other, "thread_links").is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_link_that_fails_on_one_side_leaves_nothing_on_the_other() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let chat = f.main_chat().await;
    let many: Vec<_> = (0..16).map(|_| json!({ "thread": f.new_thread().0, "at": 5 })).collect();
    let full = f.create(json!({ "home": chat, "title": "满了", "links": many })).await;
    let cache = f.create(json!({ "home": chat, "title": "加缓存" })).await;
    let load = f.create(json!({ "home": chat, "title": "压测" })).await;

    assert_eq!(f.tool(&cache, "link_thread", json!({ "to": full })).await["error"], "too_large");
    assert!(f.records(&cache, "thread_links").is_empty());

    let write_fails = |fails: bool| {
        let sql = match fails {
            true => format!(
                "CREATE TRIGGER fail BEFORE INSERT ON records WHEN new.thread_id = '{load}' BEGIN SELECT RAISE(ABORT, 'x'); END"
            ),
            false => "DROP TRIGGER fail".to_owned(),
        };
        f.daemon.events.conn.lock().unwrap().execute_batch(&sql).unwrap();
    };
    let half = || f.records(&cache, "thread_links").pop().unwrap().data["links"][0].clone();
    write_fails(true);
    assert_eq!(f.tool(&cache, "link_thread", json!({ "to": load })).await["error"], "unavailable");
    assert_eq!((&half()["thread"], &half()["removed"]), (&json!(load), &json!(true)));
    write_fails(false);
    assert_eq!(f.tool(&cache, "link_thread", json!({ "to": load })).await["ok"], true);
    assert_eq!(half().get("removed"), None);
    // A link that was there before stays.
    write_fails(true);
    assert_eq!(f.tool(&cache, "link_thread", json!({ "to": load })).await["error"], "unavailable");
    assert_eq!(half().get("removed"), None);
    write_fails(false);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn an_agent_looks_things_up_in_the_other_threads_of_its_project() {
    let dir = tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    let folder = dir.path().join("app");
    std::fs::create_dir(&folder).unwrap();
    let (project, _) = f.daemon.shared.projects.add_path(&folder, None).unwrap();
    let chat = f.main_chat().await;
    let old = f.create(json!({ "home": chat, "title": "加缓存", "project": project.id })).await;
    let new = f.create(json!({ "home": chat, "title": "压测" })).await;
    let other_chat = f.main_chat().await;
    let other = f.create(json!({ "home": other_chat, "title": "别的项目", "project": project.id })).await;
    f.turn(&old, "试过 memcached，太慢").await;
    f.turn(&other, "memcached 在别处").await;
    f.tool(&old, "finish_thread", json!({ "summary": "memcached 换成 Redis" })).await;
    f.turn(&new, "开始").await;
    f.turn(&chat, "你好").await;

    for caller in [&new, &chat] {
        let found = f.tool(caller, "bosun_search", json!({ "query": "Memcached" })).await;
        let items = found["items"].as_array().unwrap_or_else(|| panic!("{found}"));
        assert!(items.iter().all(|item| item["thread"] == json!(old)), "{found}");
        assert_eq!(items.iter().map(|item| &item["role"]).collect::<Vec<_>>(), ["user", "conclusion"]);
        assert_eq!(found.get("incomplete"), None);
    }
    let read = f.tool(&new, "bosun_thread_read", json!({ "thread": old, "range": { "start": 1, "limit": 1 } })).await;
    assert_eq!((&read["items"][0]["role"], &read["items"][0]["at"]), (&json!("assistant"), &json!(1)), "{read}");
    assert_eq!(f.tool(&new, "bosun_thread_read", json!({ "thread": other, "range": { "start": 0, "limit": 5 } })).await["reason"], "denied");
    let listed = f.tool(&new, "bosun_thread_list", json!({})).await;
    let entry = listed["items"].as_array().unwrap().iter().find(|item| item["thread"] == json!(old)).unwrap().clone();
    assert_eq!((&entry["title"], &entry["conclusion"]), (&json!("加缓存"), &json!("memcached 换成 Redis")));
    assert_eq!(listed["items"].as_array().unwrap().len(), 3);
    assert!(f.guidance(&new).contains("bosun_search") && f.guidance(&chat).contains("bosun_search"));
    f.daemon.shutdown().await;
}
