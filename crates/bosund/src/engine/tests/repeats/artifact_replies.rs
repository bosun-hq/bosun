//! Messages that a person sends from an artifact wait, run and end like the ones they type.

use super::*;
use crate::thread_ops::{build_user_message_record, ArtifactMessageVia, ArtifactPublishInput, ParsedArtifactReply, SendDelivery, UserMessageRecordInput};

fn artifact(f: &Fixture) -> String {
    let id = |byte| crate::crypto::b64u(&[byte; 32]);
    let input = ArtifactPublishInput {
        thread: f.child.clone(), artifact: None, title: "Chart".into(), artifact_kind: crate::thread_ops::ArtifactKind::Html,
        entry: None, files: None, bytes: 1, sha256: id(1), blob: id(2), file_key: id(3),
        storage_id: None, replies: true, website: None, run: None,
    };
    f.daemon.shared.artifacts.publish(input, 1).unwrap().0.artifact
}

fn reply(f: &Fixture, artifact: &str, text: &str) -> Value {
    json!({ "op": "artifact_reply", "thread": f.child, "artifact": artifact, "version": 1, "text": text, "origin": "user" })
}

async fn command(f: &mut Fixture, id: &str, body: Value) -> Value {
    call_client_cmd(&mut f.client, &f.bundle, &f.daemon, id, body).await
}

fn records(f: &Fixture, item: &Value) -> Vec<RecordBody> {
    let rows = f.daemon.events.read_records(&f.child, 0, 0, 1024).unwrap();
    let bodies = rows.iter().map(|row| serde_json::from_str::<RecordBody>(&row.payload_json).unwrap());
    bodies.filter(|body| *item == body.item).collect()
}

fn statuses(f: &Fixture, item: &Value) -> Vec<String> {
    records(f, item).into_iter().map(|body| body.status).collect()
}

async fn until(what: &str, done: impl Fn() -> bool) {
    let wait = async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), wait).await.expect(what);
}

/// Which of `words` each turn got, in order.
fn order<'a>(f: &Fixture, words: &[&'a str]) -> Vec<&'a str> {
    f.prompts(&f.child).iter().map(|prompt| *words.iter().find(|word| prompt.contains(**word)).unwrap()).collect()
}

#[tokio::test]
async fn replies_and_typed_messages_share_one_queue() {
    let mut f = Fixture::new().await;
    let artifact = artifact(&f);
    let body = reply(&f, &artifact, HANG_UNTIL_SHUTDOWN);
    let first = command(&mut f, "cmd_0", body).await;
    assert_eq!(first["disposition"], "dispatched", "{first}");
    until("the first turn", || f.prompts(&f.child).len() == 1).await;

    let thread = f.child.clone();
    let mut items = Vec::new();
    for (id, text) in [("cmd_1", "NOTE-A"), ("cmd_2", "TYPED"), ("cmd_3", "NOTE-B"), ("cmd_4", "NOTE-C"), ("cmd_5", "NOTE-D")] {
        let body = if text == "TYPED" {
            json!({ "op": "send", "thread": thread, "text": text, "delivery": "new" })
        } else {
            reply(&f, &artifact, text)
        };
        let queued = command(&mut f, id, body).await;
        assert_eq!(queued["disposition"], "queued", "{queued}");
        assert_eq!(statuses(&f, &queued["item"]), ["pending"]);
        items.push(queued["item"].clone());
    }
    let positions: Vec<u64> = items.iter().map(|item| records(&f, item)[0].data["queue"]["position"].as_u64().unwrap()).collect();
    assert!(positions.is_sorted(), "{positions:?}");
    let cancel = json!({ "op": "queue_edit", "thread": thread, "queuedItem": items[3], "cancel": true });
    assert_eq!(command(&mut f, "cmd_c", cancel).await["outcome"], "accepted");

    // The runtime dies under the first turn.
    let (adapter, _) = f.daemon.shared.supervisor.get_adapter(&thread).await.unwrap();
    adapter.shutdown().await.unwrap();
    until("an empty queue", || f.daemon.queue_store.depth(&thread).unwrap() == 0).await;
    assert_eq!(order(&f, &[HANG_UNTIL_SHUTDOWN, "NOTE-A", "TYPED", "NOTE-B", "NOTE-C", "NOTE-D"]),
        [HANG_UNTIL_SHUTDOWN, "NOTE-A", "TYPED", "NOTE-B", "NOTE-D"]);
    let via = json!({ "kind": "artifact", "artifact": artifact, "version": 1 });
    for (at, item) in items.iter().enumerate() {
        assert_eq!(statuses(&f, item), ["pending", if at == 3 { "cancelled" } else { "completed" }]);
        for record in records(&f, item) {
            assert_eq!(record.data["via"], if at == 1 { Value::Null } else { via.clone() });
            assert_eq!(record.run.is_some(), record.status == "completed");
        }
    }
    // The message reached the runtime. Its run says that it failed.
    let sent = records(&f, &first["item"]);
    assert_eq!((sent.len(), sent[0].status.as_str(), sent[0].run.as_deref()), (1, "completed", first["run"].as_str()));
    assert_eq!(statuses(&f, &first["run"]).last().unwrap(), "failed");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn waiting_replies_run_once_after_a_restart() {
    let mut f = Fixture::new().await;
    let artifact = artifact(&f);
    let body = reply(&f, &artifact, HANG_UNTIL_SHUTDOWN);
    command(&mut f, "cmd_0", body).await;
    until("the first turn", || f.prompts(&f.child).len() == 1).await;
    let mut items = Vec::new();
    for (id, text) in [("cmd_1", "NOTE-A"), ("cmd_2", "NOTE-B")] {
        let body = reply(&f, &artifact, text);
        items.push(command(&mut f, id, body).await["item"].clone());
    }
    // The daemon stops before it saved the answer to this one.
    let person = f.bundle.client.device.clone();
    let last = reply(&f, &artifact, "NOTE-C");
    let digest = command_digest(&last).unwrap();
    f.daemon.shared.commands.ledger.admit(&person, "cmd_3", &digest, DirectRouteTarget::Local, Utc::now().timestamp_millis()).unwrap();
    let item = f.item(&person, "cmd_3");
    let payload = json!({ "text": "NOTE-C", "item": item, "from": person, "delivery": "queue", "signedQueue": true,
        "via": { "kind": "artifact", "artifact": artifact, "version": 1 } });
    f.daemon.queue_store.enqueue_idempotent(&f.child, &payload.to_string(), QueueVia::User, &item, None).unwrap();
    items.push(json!(item));

    let mut f = f.restart().await;
    until("an empty queue", || f.daemon.queue_store.depth(&f.child).unwrap() == 0).await;
    let again = command(&mut f, "cmd_3", last).await;
    assert_eq!((&again["outcome"], &again["item"]), (&json!("accepted"), &items[2]), "{again}");
    let f = f.restart().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(order(&f, &[HANG_UNTIL_SHUTDOWN, "NOTE-A", "NOTE-B", "NOTE-C"]), [HANG_UNTIL_SHUTDOWN, "NOTE-A", "NOTE-B", "NOTE-C"]);
    for item in &items {
        let last = records(&f, item).pop().unwrap();
        assert_eq!((last.status.as_str(), &last.data["via"]["artifact"]), ("completed", &json!(artifact)));
    }
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn records_that_an_earlier_version_left_pending_are_settled_without_a_run() {
    let f = Fixture::new().await;
    let artifact = artifact(&f);
    let person = f.bundle.client.device.clone();
    let mut items = Vec::new();
    for state in ["WAITS", "RAN", "FAILED", "CANCELLED", "LOST"] {
        let item = f.item(&person, state);
        let parsed = ParsedArtifactReply::parse(&reply(&f, &artifact, state)).unwrap();
        let prompt = f.daemon.shared.artifacts.handle_reply(&parsed, &person, &item, 1).unwrap().prompt;
        let record = build_user_message_record(&UserMessageRecordInput {
            item: item.clone(), run: None, ts: 1, status: "pending".into(), text: prompt.clone(), from: person.clone(),
            delivery: SendDelivery::Queue, origin: Some("user".into()), attachments: vec![], refs: vec![], not_after: None,
            via: Some(ArtifactMessageVia::new(&artifact, 1).unwrap()), queue_position: None,
        }).unwrap();
        f.daemon.shared.emit_thread_record(&f.child, &record).unwrap();
        if state != "LOST" {
            let payload = json!({ "text": prompt, "item": item, "from": person, "delivery": "queue" });
            let queue = &f.daemon.queue_store;
            let row = queue.enqueue(&f.child, &payload.to_string(), QueueVia::User).unwrap();
            match state {
                "RAN" => queue.mark_delivered(&f.child, &row.id).unwrap(),
                "FAILED" => queue.mark_failed(&f.child, &row.id).unwrap(),
                "CANCELLED" => drop(queue.remove(&f.child, &row.id).unwrap()),
                _ => {}
            }
        }
        items.push(json!(item));
    }
    let f = f.restart().await;
    assert!(f.only_prompt(&f.child).await.contains("WAITS"));
    let f = f.restart().await;
    assert!(f.only_prompt(&f.child).await.contains("WAITS"));
    for (item, end) in items.iter().zip(["completed", "completed", "completed", "cancelled", "cancelled"]) {
        assert_eq!(statuses(&f, item), ["pending", end]);
        assert_eq!(records(&f, item)[1].data["via"]["artifact"], json!(artifact));
    }
    f.daemon.shutdown().await;
}
