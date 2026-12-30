//! A device that opens a thread for the first time starts at the thread's latest snapshot (protocol §7).
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::{
    ClientAction, ClientEngine, EngineError, LiveEngineConfig, MemoryCredentialStore, ThreadDetailView,
};
use bosun_crypto::{b64u, canonical_bytes, genesis_hash, random_bytes, seal_blob, thread_id_of};
use bosun_protocol::{
    CommittedKey, DeviceIdentity, DeviceList, DeviceRole, Hlc, MetaUpdate, RecordBody, build_meta,
    build_record, build_revoke_entry, build_thread_grant, commit_thread_key, create_device,
    create_local_identity_bundle,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_tungstenite::{accept_async, tungstenite::Message};

const START: i64 = 1_765_300_000_000;

async fn wait_until(what: &str, mut pred: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while !pred() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out: {what}"));
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(200)).await;
}

#[derive(Default)]
struct Relay {
    devs: Vec<Value>,
    grants: Vec<Value>,
    records: Vec<Value>,
    metas: Vec<Value>,
    /// Stored objects by blob id.
    objects: HashMap<String, Vec<u8>>,
    /// Every `sub`, as `(epoch, after)`.
    subs: Vec<(Option<u64>, Option<u64>)>,
    /// Refuses this many entries for the device list, as if another device had been faster.
    refuses_devs: usize,
    /// Answers a `sub` without a position with an error.
    refuses_latest: bool,
}

struct Harness {
    account: String,
    desktop: DeviceIdentity,
    machine: DeviceIdentity,
    thread: String,
    key: CommittedKey,
    relay: Arc<Mutex<Relay>>,
    push: broadcast::Sender<String>,
    url: String,
    epoch: u64,
    seq: u64,
    prev: [u8; 32],
    ts: i64,
    run: Option<String>,
    /// The latest version of every item, in order of first appearance.
    items: Vec<RecordBody>,
    dir: tempfile::TempDir,
    credentials: Mutex<HashMap<String, Arc<MemoryCredentialStore>>>,
}

impl Harness {
    async fn new() -> Self {
        let desktop = create_device(DeviceRole::Client);
        let machine = create_device(DeviceRole::Machine);
        let bundle = create_local_identity_bundle(&machine, Some(desktop.clone()), START as u64).unwrap();
        let account = bundle.account.clone();
        let mut list = DeviceList::new(&account).unwrap();
        for entry in &bundle.entries {
            list.append(entry).unwrap();
        }
        let nonce = b64u(&random_bytes::<16>());
        let thread = thread_id_of(&account, &machine.device, &nonce).unwrap();
        let key =
            commit_thread_key(&account, &thread, &nonce, "k1", random_bytes::<32>(), 0, &machine)
                .unwrap();
        let mut grants = bundle.grants.clone();
        grants.extend(build_thread_grant(&key, &list, &machine).unwrap());
        grants.retain(|grant| grant["to"] == json!(desktop.device));

        let relay =
            Arc::new(Mutex::new(Relay { devs: bundle.entries, grants, ..Default::default() }));
        let storage = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let storage_url = format!("http://{}", storage.local_addr().unwrap());
        tokio::spawn(serve_objects(storage, relay.clone()));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let (push, _) = broadcast::channel(256);
        tokio::spawn(serve(listener, relay.clone(), push.clone(), account.clone(), storage_url));
        Self {
            account,
            desktop,
            machine,
            thread,
            key,
            relay,
            push,
            url,
            epoch: 0,
            seq: 0,
            prev: genesis_hash(),
            ts: START,
            run: None,
            items: Vec::new(),
            dir: tempfile::tempdir().unwrap(),
            credentials: Default::default(),
        }
    }

    fn append(&mut self, body: &RecordBody, author: &DeviceIdentity) {
        self.seq += 1;
        let (envelope, hash) = build_record(
            &self.thread, self.epoch, self.seq, &self.prev, body, "k1", &self.key.secret, author, None,
        )
        .unwrap();
        self.prev = hash;
        let raw = serde_json::to_value(&envelope).unwrap();
        let _ = self.push.send(raw.to_string());
        self.relay.lock().unwrap().records.push(raw);
    }

    fn write(&mut self, item: &str, kind: &str, status: &str, data: Value) {
        self.ts += 1_000;
        if kind == "run" {
            self.run = Some(item.into());
        }
        let body = RecordBody {
            item: item.into(),
            kind: kind.into(),
            run: self.run.clone().filter(|_| status != "pending"),
            ts: self.ts,
            status: status.into(),
            data,
            native: None,
        };
        self.append(&body, &self.machine.clone());
        match self.items.iter_mut().find(|known| known.item == body.item) {
            Some(known) => *known = body,
            None => self.items.push(body),
        }
    }

    fn say(&mut self, item: &str, text: &str) {
        self.write(item, "assistant_message", "completed", json!({ "text": text }));
    }

    fn meta(&mut self, field: &str, value: Value) -> Value {
        self.ts += 1_000;
        let update = MetaUpdate {
            field: field.into(),
            value,
            hlc: Hlc { wall: self.ts as u64, n: 0, dev: self.desktop.device.clone() },
        };
        let proof =
            build_meta(&self.thread, "k1", &self.key.secret, &self.desktop, &update, None).unwrap();
        serde_json::to_value(proof).unwrap()
    }

    fn publish_meta(&mut self, field: &str, value: Value) {
        let raw = self.meta(field, value);
        let _ = self.push.send(raw.to_string());
        self.relay.lock().unwrap().metas.push(raw);
    }

    fn part(&self, rows: Value) -> Value {
        let (reference, ciphertext) = seal_blob(&canonical_bytes(&rows).unwrap()).unwrap();
        self.relay.lock().unwrap().objects.insert(reference.blob.clone(), ciphertext);
        serde_json::to_value(reference).unwrap()
    }

    /// Opens the next epoch with a snapshot, after `change` has worked on its data.
    fn snapshot(&mut self, change: impl FnOnce(&Self, &mut Value)) {
        let mut data = json!({
            "fromEpoch": self.epoch, "upToSeq": self.seq, "headHash": b64u(&self.prev),
            "items": self.items.len(), "state": { "inline": self.items },
            "meta": { "inline": self.relay.lock().unwrap().metas },
        });
        change(self, &mut data);
        self.epoch += 1;
        self.seq = 0;
        self.ts += 1_000;
        let body = RecordBody {
            item: format!("snapshot:{}", self.epoch),
            kind: "snapshot".into(),
            run: None,
            ts: self.ts,
            status: "completed".into(),
            data,
            native: None,
        };
        self.append(&body, &self.machine.clone());
    }

    /// A device with a store of its own.
    async fn connect(&self, store: &str) -> ClientEngine {
        let engine = self.open(store);
        let relay_url = self.url.clone();
        engine.dispatch(ClientAction::ConnectLiveRelay { relay_url }).await.unwrap();
        engine
    }

    fn open(&self, store: &str) -> ClientEngine {
        let credentials = self.credentials.lock().unwrap().entry(store.into()).or_default().clone();
        ClientEngine::new_live(LiveEngineConfig {
            data_dir: Some(Path::new(self.dir.path()).join(store)),
            credentials,
            relay_url: self.url.clone(),
            account_id: Some(self.account.clone()),
            email: Some("snapshots@bosun.test".into()),
            device_identity: Some(self.desktop.clone()),
            // The daemon of the computer that runs the tests stays out of them.
            local_machine_auto_provision: false,
            local_socket_dir: Some(self.dir.path().join("run")),
            local_daemon_home: Some(self.dir.path().join("daemon")),
            ..Default::default()
        })
        .unwrap()
    }

    fn detail(&self, engine: &ClientEngine) -> Option<ThreadDetailView> {
        engine.all_thread_details().remove(&self.thread)
    }

    fn shows(&self, engine: &ClientEngine, item: &str) -> bool {
        self.detail(engine).is_some_and(|d| d.timeline.iter().any(|it| it.id() == item))
    }

    async fn shown(&self, engine: &ClientEngine, item: &str) {
        wait_until(item, || self.shows(engine, item)).await;
    }

    fn list(&self) -> DeviceList {
        DeviceList::verify(&self.account, &self.relay.lock().unwrap().devs, None).unwrap()
    }

    /// Who got the account key `key`.
    fn granted(&self, key: &str) -> Vec<Value> {
        let relay = self.relay.lock().unwrap();
        relay.grants.iter().filter(|g| g["key"] == key && g["scope"] == self.account).map(|g| g["to"].clone()).collect()
    }

    fn take_subs(&self) -> Vec<(Option<u64>, Option<u64>)> {
        std::mem::take(&mut self.relay.lock().unwrap().subs)
    }

    /// Everything the person sees of the thread.
    fn view(&self, engine: &ClientEngine) -> Value {
        let mut state = engine.state();
        let mut detail = self.detail(engine);
        // The first version of an edited message is in no snapshot.
        for message in detail.iter_mut().chain(&mut state.active_thread).flat_map(|d| &mut d.queued_messages) {
            message.queued_at_ms = 0;
        }
        json!({
            "detail": detail,
            "selected": state.active_thread,
            "listed": state.threads,
            "subtasks": state.subtasks,
            "attention": state.attention,
        })
    }

    async fn assert_same(&self, a: &ClientEngine, b: &ClientEngine) {
        for _ in 0..200 {
            if self.view(a) == self.view(b) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        pretty_eq(&self.view(a), &self.view(b));
    }

    /// A thread with every kind of item, some of them in several versions, and work still going on.
    fn write_history(&mut self) {
        let project = json!({ "id": "prj_1", "path": "/w", "name": "Work" });
        let blob = |n: u8| b64u(&[n; 32]);
        let artifact = |version: u64| {
            json!({
                "artifact": "art_a", "version": version, "state": "active", "title": "Report", "artifactKind": "html",
                "bytes": 12, "sha256": blob(1), "blob": blob(2), "fileKey": blob(3), "replies": false, "updatedAt": 5,
            })
        };
        let header = |mode: &str| {
            json!({
                "title": "Record title", "runtime": "claude", "model": "claude-sonnet-4-6", "mode": mode, "effort": "high",
                "project": project, "home": "thr_home", "createdAt": 7, "continues": "thr_before",
            })
        };
        let plan = |resolution: Value| {
            json!({ "request": "req_p", "bind": "b", "markdown": "1. Build", "modes": ["auto_edit"], "resolution": resolution })
        };
        let task = |attempt: u32, state: &str| {
            json!({ "task": "tsk_1", "attempt": format!("tsk_1.a{attempt}"), "state": state, "title": "Sub" })
        };
        let question = json!([{ "id": "q", "prompt": "Color?", "options": [{ "label": "Red" }] }]);
        let running = "running";
        let done = "completed";

        self.write("itm_thread", "thread", done, header("auto_edit"));
        self.write("workspace", "workspace", done, json!({ "dirty": true }));
        self.write("u1", "user_message", done, json!({ "text": "first" }));
        self.write("run1", "run", running, json!({}));
        self.write("r1", "reasoning", running, json!({ "text": "hm" }));
        self.write("a1", "assistant_message", running, json!({ "text": "wor" }));
        self.write("r1", "reasoning", done, json!({ "text": "hmm", "durationMs": 5 }));
        self.write("u2", "user_message", "pending", json!({ "text": "queued", "queue": { "position": 1 } }));
        self.write("a1", "assistant_message", done, json!({ "text": "working" }));
        self.write("cmd1", "command", done, json!({ "command": "ls" }));
        self.write("fc1", "file_change", done, json!({ "changes": [{ "path": "a.rs", "diff": "+x" }, { "path": "b.rs", "diff": "+y" }] }));
        self.write("fc2", "file_change", running, json!({ "changes": [{ "path": "c.rs", "diff": "+x" }] }));
        self.write("ap1", "approval_request", "waiting", json!({ "request": "req_1", "bind": "b", "type": "command", "command": "rm" }));
        self.write("ap1", "approval_request", done, json!({ "request": "req_1", "bind": "b", "type": "command", "command": "rm", "resolution": { "decision": "approve_session", "by": "dev" } }));
        self.write("fc2", "file_change", "failed", json!({ "changes": [{ "path": "c.rs", "diff": "+x" }] }));
        self.write("tsk_1.a1", "task", running, task(1, "running"));
        self.write("tsk_1.a1", "task", "failed", task(1, "failed"));
        self.write("pl1", "plan_review", "waiting", plan(Value::Null));
        self.write("pl1", "plan_review", done, plan(json!({ "decision": "approve", "mode": "auto_edit" })));
        self.write("art_a", "artifact", done, artifact(1));
        self.write("run1", "run", done, json!({}));
        self.run = Some("run2".into());
        self.write("u2", "user_message", done, json!({ "text": "queued" }));
        self.write("res", "thread_result", done, json!({ "summary": "first result" }));
        self.write("run2", "run", running, json!({}));
        self.write("a2", "assistant_message", running, json!({ "text": "cut o" }));
        self.write("tsk_1.a2", "task", running, task(2, "running"));
        self.write("art_a", "artifact", done, artifact(2));
        self.write("run2", "run", "interrupted", json!({}));
        self.write("res", "thread_result", done, json!({ "summary": "second result" }));
        self.write("itm_thread", "thread", done, header("read_only"));
        self.write("qf", "question", done, json!({ "request": "req_f", "delivery": "follow_up", "questions": question }));
        self.write("ctx", "project_context", done, json!({ "rev": 3, "text": "goal" }));
        self.write("mv", "thread_moved", done, json!({ "state": "moved", "to": "thr_next" }));
        self.write("err", "error", done, json!({ "message": "broke" }));
        self.write("run3", "run", running, json!({}));
        self.write("q1", "question", "waiting", json!({ "request": "req_2", "bind": "b", "questions": question }));
        self.write("sec", "secret_request", "waiting", json!({ "request": "req_3", "bind": "b", "label": "TOKEN", "reason": "to push" }));
        self.write("ap2", "approval_request", "waiting", json!({ "request": "req_4", "bind": "b", "type": "command", "command": "make" }));
        self.write("a3", "assistant_message", running, json!({ "text": "still wri" }));
        self.write("u3", "user_message", "pending", json!({ "text": "later", "queue": { "position": 1 } }));
        self.write("u4", "user_message", "pending", json!({ "text": "last", "queue": { "position": 2 } }));
        self.write("u3", "user_message", "pending", json!({ "text": "later, edited", "queue": { "position": 1 } }));
        self.write("ntc", "notice", done, json!({ "text": "note" }));
        self.publish_meta("title", json!("Named by a person"));
        self.publish_meta("pinned", json!(true));
        self.publish_meta("readUpTo", json!({ "epoch": 0, "seq": self.seq }));
    }
}

fn pretty_eq(a: &Value, b: &Value) {
    let text = |value| serde_json::to_string_pretty(value).unwrap();
    let (a, b) = (text(a), text(b));
    for (left, right) in a.lines().zip(b.lines()) {
        assert_eq!(left, right, "\n{a}\n--- differs from ---\n{b}");
    }
    assert_eq!(a, b);
}

async fn serve_objects(listener: TcpListener, relay: Arc<Mutex<Relay>>) {
    while let Ok((mut http, _)) = listener.accept().await {
        let relay = relay.clone();
        tokio::spawn(async move {
            let mut request = Vec::new();
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                if http.read_buf(&mut request).await.unwrap_or(0) == 0 {
                    return;
                }
            }
            let request = String::from_utf8_lossy(&request).into_owned();
            let blob = request[5..].split(' ').next().unwrap().to_owned();
            let object = relay.lock().unwrap().objects.get(&blob).cloned();
            let status = if object.is_some() { "200 OK" } else { "404 Not Found" };
            let object = object.unwrap_or_default();
            let head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", object.len());
            let _ = http.write_all(&[head.into_bytes(), object].concat()).await;
        });
    }
}

async fn serve(
    listener: TcpListener,
    relay: Arc<Mutex<Relay>>,
    push: broadcast::Sender<String>,
    account: String,
    storage: String,
) {
    while let Ok((stream, _)) = listener.accept().await {
        let (relay, account, storage) = (relay.clone(), account.clone(), storage.clone());
        let mut pushed = push.subscribe();
        tokio::spawn(async move {
            let mut ws = accept_async(stream).await.unwrap();
            let Some(Ok(Message::Text(hello))) = ws.next().await else { return };
            let hello: Value = serde_json::from_str(&hello).unwrap();
            let challenge = json!({ "v": 0, "t": "challenge", "nonce": b64u(&random_bytes::<32>()), "relay": "relay.local.test", "at": START });
            let _ = ws.send(Message::Text(challenge.to_string().into())).await;
            let _ = ws.next().await;
            let welcome = json!({ "v": 0, "t": "welcome", "device": hello["device"], "online": [], "threadDelete": true });
            let _ = ws.send(Message::Text(welcome.to_string().into())).await;
            let mut live = false;
            loop {
                let text = tokio::select! {
                    incoming = ws.next() => match incoming {
                        Some(Ok(Message::Text(text))) => text,
                        Some(Ok(_)) => continue,
                        _ => return,
                    },
                    event = pushed.recv() => {
                        let Ok(text) = event else { return };
                        if live {
                            let _ = ws.send(Message::Text(text.into())).await;
                        }
                        continue;
                    }
                };
                let msg: Value = serde_json::from_str(&text).unwrap();
                let mut out: Vec<Value> = Vec::new();
                {
                    let mut relay = relay.lock().unwrap();
                    match msg["t"].as_str() {
                        Some("devs") => {
                            out.extend(relay.devs.iter().filter(|e| e["seq"].as_u64() > msg["after"].as_u64()).cloned());
                            out.push(json!({ "v": 0, "t": "devs_end", "account": account, "after": msg["after"], "next": relay.devs.len(), "more": false }));
                        }
                        Some("grants") => {
                            out.extend(relay.grants.iter().skip(msg["after"].as_u64().unwrap() as usize).cloned());
                            out.push(json!({ "v": 0, "t": "grants_end", "next": relay.grants.len(), "more": false }));
                        }
                        Some("dev") if relay.refuses_devs > 0 => {
                            relay.refuses_devs -= 1;
                            out.push(json!({ "v": 0, "t": "error", "code": "seq_conflict" }));
                        }
                        Some("dev") => {
                            out.push(json!({ "v": 0, "t": "dev_appended", "account": account, "seq": msg["seq"] }));
                            relay.devs.push(msg);
                        }
                        Some("grant") => {
                            out.push(json!({ "v": 0, "t": "granted", "scope": msg["scope"], "key": msg["key"], "to": msg["to"] }));
                            relay.grants.push(msg);
                        }
                        Some("discs") => out.push(json!({ "v": 0, "t": "discs_end", "account": account, "next": "", "more": false })),
                        Some("sub") => {
                            relay.subs.push((msg["epoch"].as_u64(), msg["after"].as_u64()));
                            let at = |r: &Value| (r["epoch"].as_u64().unwrap(), r["seq"].as_u64().unwrap());
                            let head = relay.records.last().map_or(0, |r| at(r).0);
                            if relay.refuses_latest && msg["epoch"].is_null() {
                                out.push(json!({ "v": 0, "t": "error", "code": "invalid", "thread": msg["thread"] }));
                            } else {
                                let from = (msg["epoch"].as_u64().unwrap_or(head), msg["after"].as_u64().unwrap_or(0));
                                for epoch in from.0..=head {
                                    out.extend(relay.records.iter().filter(|r| at(r).0 == epoch && at(r) > from).cloned());
                                    out.push(json!({ "v": 0, "t": "page_end", "thread": msg["thread"], "epoch": epoch, "more": epoch < head }));
                                }
                                if msg["meta"] == true {
                                    out.extend(relay.metas.iter().cloned());
                                }
                                live = true;
                            }
                        }
                        Some("blob_get") => out.push(json!({
                            "v": 0, "t": "blob_get_url", "id": msg["id"], "blob": msg["blob"],
                            "url": format!("{storage}/{}", msg["blob"].as_str().unwrap()), "expiresAt": 4_102_444_800_000_u64,
                        })),
                        Some("accts" | "ack" | "thread_deletions") => {}
                        _ => out.push(json!({ "v": 0, "t": "error", "code": "unknown_type" })),
                    }
                }
                for value in out {
                    let _ = ws.send(Message::Text(value.to_string().into())).await;
                }
            }
        });
    }
}

/// `full` follows the thread from its first record.
async fn with_history() -> (Harness, ClientEngine) {
    let mut h = Harness::new().await;
    h.write_history();
    let full = h.connect("full").await;
    h.shown(&full, "ntc").await;
    assert!(h.detail(&full).unwrap().is_running);
    // Metadata comes with the second request.
    wait_until("subscriptions", || h.relay.lock().unwrap().subs.len() == 2).await;
    assert_eq!(h.take_subs(), [(None, None), (Some(0), Some(43))]);
    (h, full)
}

#[tokio::test]
async fn a_new_device_starts_at_the_latest_snapshot_and_shows_the_same() {
    let (mut h, full) = with_history().await;
    h.snapshot(|_, _| {});
    let fresh = h.connect("fresh").await;
    h.shown(&fresh, "ntc").await;
    h.assert_same(&fresh, &full).await;
    wait_until("metadata", || h.relay.lock().unwrap().subs.len() == 2).await;
    assert_eq!(h.take_subs(), [(None, None), (Some(1), Some(1))]);
    let title = h.detail(&fresh).unwrap().summary.title;
    assert_eq!(title, "Named by a person");

    // What happens next changes both alike.
    h.write("a3", "assistant_message", "completed", json!({ "text": "still writing" }));
    h.write("run3", "run", "completed", json!({}));
    h.write("u3", "user_message", "completed", json!({ "text": "later, edited" }));
    h.write("ap2", "approval_request", "cancelled", json!({ "request": "req_4", "bind": "b", "type": "command", "command": "make" }));
    h.publish_meta("archived", json!(true));
    h.say("a4", "after the snapshot");
    h.shown(&fresh, "a4").await;
    h.shown(&full, "a4").await;
    h.assert_same(&fresh, &full).await;

    // A device that was there before enters the new epoch and keeps its place.
    h.snapshot(|_, _| {});
    h.say("a5", "after the second one");
    h.shown(&full, "a5").await;
    h.shown(&fresh, "a5").await;
    h.assert_same(&fresh, &full).await;
}

#[tokio::test]
async fn a_large_snapshot_is_read_from_its_parts() {
    let (mut h, full) = with_history().await;
    h.snapshot(|h, data| {
        let rows = data["state"]["inline"].as_array().unwrap().clone();
        let (first, second) = rows.split_at(9);
        let parts = [h.part(json!(first)), h.part(json!(second))];
        let bytes: u64 = parts.iter().map(|part| part["size"].as_u64().unwrap()).sum();
        data["state"] = json!({ "parts": parts, "items": rows.len(), "bytes": bytes });
        data["meta"] = json!({ "parts": [h.part(data["meta"]["inline"].clone())] });
    });
    h.say("a4", "after the snapshot");
    h.take_subs();
    let fresh = h.connect("fresh").await;
    h.shown(&fresh, "a4").await;
    h.shown(&full, "a4").await;
    h.assert_same(&fresh, &full).await;
    assert_eq!(h.take_subs(), [(None, None), (Some(1), Some(1))]);
}

#[tokio::test]
async fn a_snapshot_that_cannot_be_trusted_gives_way_to_the_history() {
    type Change = fn(&Harness, &mut Value);
    let cases: [(&str, Change); 9] = [
        ("no state", |_, data| {
            data["state"] = json!({ "carry": true });
            data["meta"] = json!({ "inline": [] });
        }),
        ("an old form", |_, data| *data = json!({})),
        ("wrong count", |_, data| data["items"] = json!(3)),
        ("wrong boundary", |_, data| data["headHash"] = json!(b64u(&[7; 32]))),
        ("an item twice", |_, data| {
            let state = data["state"]["inline"].as_array_mut().unwrap();
            state[1] = state[0].clone();
        }),
        ("a value of its own as metadata", |_, data| {
            data["meta"] = json!({ "inline": [{ "field": "title", "value": "forged" }] });
        }),
        ("a missing part", |h, data| {
            let part = h.part(data["state"]["inline"].clone());
            h.relay.lock().unwrap().objects.clear();
            data["state"] = json!({ "parts": [part], "items": data["items"], "bytes": part["size"] });
        }),
        ("a changed part", |h, data| {
            let part = h.part(data["state"]["inline"].clone());
            for object in h.relay.lock().unwrap().objects.values_mut() {
                *object.last_mut().unwrap() ^= 1;
            }
            data["state"] = json!({ "parts": [part], "items": data["items"], "bytes": part["size"] });
        }),
        ("a part in the person's own storage", |h, data| {
            let mut part = h.part(data["state"]["inline"].clone());
            part["storageId"] = json!("s3_other");
            data["state"] = json!({ "parts": [part], "items": data["items"], "bytes": part["size"] });
        }),
    ];
    let (mut h, full) = with_history().await;
    // Every bad snapshot leads to the one before it, and the first one to the full history.
    for (index, (what, change)) in cases.into_iter().enumerate() {
        h.snapshot(change);
        let marker = format!("a_{index}");
        h.say(&marker, what);
        h.shown(&full, &marker).await;
        h.take_subs();
        let fresh = h.connect(&format!("fresh{index}")).await;
        h.shown(&fresh, &marker).await;
        h.assert_same(&fresh, &full).await;
        let mut expected: Vec<_> = vec![(None, None)];
        expected.extend((1..=index as u64).rev().map(|epoch| (Some(epoch), Some(0))));
        expected.push((Some(0), Some(0)));
        assert_eq!(h.take_subs(), expected, "{what}");
    }

    // A good one between them is where the reading starts.
    h.snapshot(|_, _| {});
    h.say("good", "x");
    h.snapshot(|_, data| data["state"] = json!({ "carry": true }));
    h.say("end", "x");
    h.shown(&full, "end").await;
    h.take_subs();
    let fresh = h.connect("last").await;
    h.shown(&fresh, "end").await;
    h.assert_same(&fresh, &full).await;
    assert_eq!(h.take_subs()[..2], [(None, None), (Some(10), Some(0))]);
}

#[tokio::test]
async fn a_forged_snapshot_or_proof_changes_nothing() {
    let (mut h, full) = with_history().await;
    // Signed by somebody else.
    let mut other = Harness::new().await;
    std::mem::swap(&mut other.desktop, &mut h.desktop);
    let forged = h.meta("title", json!("Forged"));
    std::mem::swap(&mut other.desktop, &mut h.desktop);
    h.snapshot(move |_, data| data["meta"]["inline"].as_array_mut().unwrap().push(forged));
    let fresh = h.connect("proof").await;
    h.shown(&fresh, "ntc").await;
    h.assert_same(&fresh, &full).await;
    wait_until("subscriptions", || h.relay.lock().unwrap().subs.len() == 2).await;

    let genuine = h.relay.lock().unwrap().records.last().unwrap().clone();
    let mut changed = genuine.clone();
    changed["sig"] = json!(b64u(&[1; 64]));
    *h.relay.lock().unwrap().records.last_mut().unwrap() = changed;
    h.take_subs();
    let fresh = h.connect("signature").await;
    h.shown(&fresh, "ntc").await;
    h.assert_same(&fresh, &full).await;
    assert_eq!(h.take_subs(), [(None, None), (Some(0), Some(0))]);
}

#[tokio::test]
async fn a_relay_that_does_not_know_the_latest_epoch_still_serves_the_history() {
    let (mut h, full) = with_history().await;
    h.snapshot(|_, _| {});
    h.say("a4", "after the snapshot");
    h.shown(&full, "a4").await;
    h.relay.lock().unwrap().refuses_latest = true;
    let fresh = h.connect("fresh").await;
    h.shown(&fresh, "a4").await;
    h.assert_same(&fresh, &full).await;
    assert!(fresh.state().toasts.is_empty());
}

#[tokio::test]
async fn a_restart_after_a_snapshot_shows_the_same_and_goes_on_from_there() {
    let (mut h, full) = with_history().await;
    h.snapshot(|_, _| {});
    let fresh = h.connect("fresh").await;
    h.shown(&fresh, "ntc").await;
    h.assert_same(&fresh, &full).await;
    h.write("u3", "user_message", "completed", json!({ "text": "later, edited" }));
    h.write("a3", "assistant_message", "completed", json!({ "text": "still writing" }));
    h.say("a4", "after the snapshot");
    h.shown(&fresh, "a4").await;
    let before = h.detail(&fresh).unwrap();
    fresh.close().await;
    drop(fresh);

    let offline = h.open("fresh");
    let after = h.detail(&offline).unwrap();
    let ids = |d: &ThreadDetailView| d.timeline.iter().map(|it| it.id().to_owned()).collect::<Vec<_>>();
    assert_eq!(ids(&after), ids(&before));
    pretty_eq(&json!(after), &json!(before));
    drop(offline);
    settle().await;

    h.say("a5", "while it was closed");
    h.take_subs();
    let again = h.connect("fresh").await;
    h.shown(&again, "a5").await;
    h.shown(&full, "a5").await;
    settle().await;
    pretty_eq(&h.view(&again)["detail"], &h.view(&full)["detail"]);
    assert_eq!(h.take_subs(), [(Some(1), Some(4))]);
}

#[tokio::test]
async fn what_an_agent_wrote_keeps_its_name_after_a_switch() {
    let mut h = Harness::new().await;
    let header = |runtime: &str, epoch: u64| json!({ "title": "T", "runtime": runtime, "runtimeEpoch": epoch, "mode": "auto_edit", "project": null });
    let approval = |request: &str| json!({ "request": request, "bind": "b", "type": "command", "command": "make" });
    h.write("itm_thread", "thread", "completed", header("claude", 0));
    h.write("run1", "run", "running", json!({ "runtime": "claude" }));
    h.write("ap1", "approval_request", "completed", approval("req_1"));
    h.say("a1", "from Claude");
    h.write("run1", "run", "completed", json!({ "runtime": "claude" }));
    let live = h.connect("live").await;
    h.shown(&live, "a1").await;
    assert_eq!(json!(h.detail(&live))["itemRuntimes"], Value::Null);

    h.write("itm_thread", "thread", "completed", header("codex", 1));
    let earlier = json!({ "a1": "claude", "ap1": "claude" });
    wait_until("the switch", || json!(h.detail(&live))["itemRuntimes"] == earlier).await;
    h.write("run2", "run", "running", json!({ "runtime": "codex" }));
    h.write("ap2", "approval_request", "waiting", approval("req_2"));
    h.say("a2", "from Codex");
    h.shown(&live, "a2").await;
    assert_eq!(json!(h.detail(&live))["itemRuntimes"], earlier);

    h.snapshot(|_, _| {});
    let fresh = h.connect("fresh").await;
    h.shown(&fresh, "a2").await;
    h.assert_same(&fresh, &live).await;
    fresh.close().await;
    drop(fresh);
    assert_eq!(json!(h.detail(&h.open("fresh")))["itemRuntimes"], earlier);
}

#[tokio::test]
async fn a_card_for_a_subtask_shows_what_would_run_and_takes_one_approval() {
    let mut h = Harness::new().await;
    h.write("itm_thread", "thread", "completed", json!({ "title": "T", "runtime": "claude", "mode": "auto_edit", "project": null }));
    let action = json!({ "server": "bosun", "name": "spawn_task", "input": { "target": "dev_1", "runtime": "agy", "text": "Look" } });
    h.write("ap1", "approval_request", "waiting", json!({ "request": "req_1", "bind": "b", "type": "tool", "action": action, "scope": ["once"] }));
    h.write("ap2", "approval_request", "waiting", json!({
        "request": "req_2", "bind": "b", "type": "command", "command": "make", "action": { "command": "make" }, "scope": ["once", "session", "machine"],
        "choices": ["approve_once", "approve_session", "decline", "cancel"], "native": { "provider": "codex" },
    }));
    h.write("ap3", "approval_request", "waiting", json!({
        "request": "req_3", "bind": "b", "type": "command", "scope": ["once"],
        "action": { "server": "agy", "name": "run_command", "input": {}, "declineFeedback": "next_turn" }, "native": { "provider": "agy" },
    }));
    let engine = h.connect("live").await;
    h.shown(&engine, "ap3").await;
    let cards = json!(h.detail(&engine).unwrap().timeline);
    assert_eq!(cards[2]["decline_note"], "next_turn");
    assert_eq!((&cards[0]["once_only"], &cards[0]["action"]), (&json!(true), &action));
    assert_eq!((&cards[1]["once_only"], &cards[1]["action"]), (&json!(false), &Value::Null));
    assert_eq!((&cards[0]["scopes"], &cards[0]["can_stop_turn"]), (&json!([]), &json!(false)));
    assert_eq!((&cards[1]["scopes"], &cards[1]["can_stop_turn"]), (&json!(["session", "machine"]), &json!(true)));
    assert_eq!((cards[0].get("decline_note"), &cards[1]["decline_note"]), (None, &json!("none")));
}

async fn remove(engine: &ClientEngine, device: &str) -> Result<(), String> {
    match engine.dispatch(ClientAction::RemoveDevice { device_id: device.into() }).await {
        Ok(_) => Ok(()),
        Err(EngineError::CommandRejected(code)) => Err(code),
        Err(other) => panic!("{other:?}"),
    }
}

/// Removes the machine once the thread has been read. Until then the removal is refused.
async fn remove_machine(h: &Harness, engine: &ClientEngine) {
    for _ in 0..100 {
        match remove(engine, &h.machine.device).await {
            Err(code) if code == "cutoff_unrepresentable" => tokio::time::sleep(Duration::from_millis(20)).await,
            done => return done.unwrap(),
        }
    }
    panic!("the thread was never read");
}

#[tokio::test]
async fn a_removed_machine_keeps_its_verified_history_and_gets_no_new_key() {
    let mut h = Harness::new().await;
    h.say("a1", "before");
    h.say("a2", "last");
    let end = h.prev;
    let engine = h.connect("a").await;
    h.shown(&engine, "a2").await;
    // Another device changes the list at the same moment.
    h.relay.lock().unwrap().refuses_devs = 1;
    remove_machine(&h, &engine).await;

    let list = h.list();
    assert!(!list.is_active(&h.machine.device));
    let cutoff = list.cutoff(&h.machine.device, &h.thread).unwrap();
    assert_eq!((cutoff.epoch, cutoff.seq, &cutoff.hash), (0, 2, &b64u(&end)));
    assert_eq!(cutoff.keys.len(), 1);
    assert!(!list.account_key_publication_suspended());
    assert_eq!(list.active_account_key(), Some("k2"));
    let to = h.granted("k2");
    assert!(to.contains(&json!(h.desktop.device)) && to.contains(&json!(h.account)) && to.len() == 2, "{to:?}");
    let shown = engine.verified_devices();
    assert!(shown.iter().any(|d| d["device"] == json!(h.machine.device) && d["revokedAt"].is_u64()));

    h.say("a3", "from the stolen key");
    settle().await;
    assert!(h.shows(&engine, "a2") && !h.shows(&engine, "a3"));
    // A device that never saw the thread reads the same history.
    let other = h.connect("b").await;
    h.shown(&other, "a2").await;
    assert!(!h.shows(&other, "a3"));
    assert_eq!(remove(&engine, &h.machine.device).await, Ok(()), "it is already gone");
    assert_eq!(h.list().entries().len(), list.entries().len());
}

#[tokio::test]
async fn a_removal_is_refused_without_a_connection_or_a_known_target() {
    let mut h = Harness::new().await;
    h.say("a1", "before");
    let offline = h.open("a");
    assert_eq!(remove(&offline, &h.machine.device).await, Err("unavailable".into()));
    let engine = h.connect("b").await;
    h.shown(&engine, "a1").await;
    assert_eq!(remove(&engine, "dev_unknown").await, Err("unknown_device".into()));
    assert_eq!(remove(&engine, &h.desktop.device).await, Err("not_target".into()));
    assert!(h.list().is_active(&h.machine.device));
}

#[tokio::test]
async fn a_removal_that_was_cut_short_gets_its_new_key_at_the_next_connection() {
    let h = Harness::new().await;
    let revoke = build_revoke_entry(
        &h.list(), &h.desktop.device, &h.desktop.sign_seed, &h.machine.device, START as u64, Vec::new(),
    )
    .unwrap();
    h.relay.lock().unwrap().devs.push(revoke);
    assert!(h.list().account_key_publication_suspended());
    let _engine = h.connect("a").await;
    wait_until("a new account key", || h.list().active_account_key() == Some("k2")).await;
    assert_eq!(h.granted("k2").len(), 2);
}
