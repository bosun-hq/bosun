//! A thread that an earlier version made ask starts in the default mode after the update.

use super::*;

#[tokio::test]
async fn an_antigravity_thread_stops_asking_unless_the_person_chose_it() {
    let mut f = Fixture::new().await;
    let mut threads = Vec::new();
    for name in ["old", "chosen"] {
        let desc = ThreadDescriptor::new(&f.bundle.account, &f.daemon.identity.device).unwrap();
        let mode = if name == "old" { "approval_required" } else { "auto_edit" };
        let body = json!({ "op": "thread_create", "thread": desc.thread, "nonce": desc.nonce,
            "runtime": "agy", "profile": "agy_native_default", "mode": mode, "project": null });
        let created = call_client_cmd(&mut f.client, &f.bundle, &f.daemon, &format!("cmd_{name}"), body).await;
        assert_eq!(created["outcome"], "accepted", "{created}");
        threads.push(desc.thread);
        if name == "old" {
            // Up to here an earlier version ran.
            tokio::time::sleep(Duration::from_millis(5)).await;
            let since = f.tmp.path().join("home/modes-chosen-since");
            std::fs::write(since, Utc::now().timestamp_millis().to_string()).unwrap();
        }
    }
    let choose = |mode: &str| json!({ "op": "permission_mode_set", "thread": threads[1], "mode": mode });
    let refused = call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_r", choose("read_only")).await;
    assert_eq!(refused["reason"], "unsupported_setting", "{refused}");
    call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_m", choose("approval_required")).await;

    let f = f.restart().await;
    for (thread, mode, wire) in [
        (&threads[0], PermissionMode::AutoEdit, "auto_edit"),
        (&threads[1], PermissionMode::ApprovalRequired, "approval_required"),
    ] {
        wait_for_daemon_thread_ready(&f.daemon, thread).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let state = f.daemon.shared.threads.lock().unwrap()[thread].clone();
                assert_eq!(state.mode, mode);
                if state.last_header.unwrap().data["mode"] == wire {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the header says it too");
    }
    f.daemon.shutdown().await;
}
