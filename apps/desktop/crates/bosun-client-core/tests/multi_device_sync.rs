//! What one desktop shows while other devices, the machine and the network change the same thread.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::bosun_crypto::{b64u, genesis_hash, random_bytes, thread_id_of};
use bosun_client_core::bosun_protocol::{
    CommandEnvelope, CommittedKey, CutoffItem, CutoffKey, DeviceIdentity, DeviceList, DeviceRole,
    FrameBody, FrameCounter, Hlc, MetaUpdate, RecordBody, ThreadDeletionHead, WorkspaceMode,
    build_add_entry, build_discovery, build_frame, build_meta, build_record, build_revoke_entry, build_thread_grant,
    commit_thread_key, create_device, create_local_identity_bundle, join_request,
    sign_thread_deleted,
};
use bosun_client_core::{
    ActionOutcome, ClientAction, ClientEngine, ConnectionState, DirectoryAction, EngineError,
    LiveEngineConfig, MemoryCredentialStore, ThreadMovePhase, ThreadMoveState, TimelineItemView,
    build_signed_command,
    open_signed_command,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::Message;

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

async fn wait_until(mut pred: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(8), async {
        while !pred() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("timed out waiting for engine condition");
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(150)).await;
}

#[derive(Clone)]
enum Push {
    Text(String),
    Drop,
}

#[derive(Default)]
struct RelayState {
    devs: Vec<Value>,
    grants: Vec<Value>,
    records: Vec<Value>,
    metas: Vec<String>,
    commands: Vec<Value>,
    /// Commands to receive without an answer. The socket closes after each one.
    drop_commands: usize,
    /// The relay refuses every command with this code.
    refuse_commands: Option<&'static str>,
    /// The relay keeps commands and the machine does not answer.
    machine_is_slow: bool,
    deletions: Vec<Value>,
    /// Replaces fields of the machine's answer.
    reply: Value,
    /// Sent before `reply`.
    reply_frames: Vec<Value>,
    /// How it refuses to hand out files.
    no_file: Option<&'static str>,
}

/// One account with this desktop, a laptop and a writer machine, behind a relay that replays its log on `sub`.
struct Harness {
    account: String,
    desktop: DeviceIdentity,
    laptop: DeviceIdentity,
    machine: DeviceIdentity,
    thread: String,
    keys: [CommittedKey; 2],
    list: DeviceList,
    relay: Arc<Mutex<RelayState>>,
    push: broadcast::Sender<Push>,
    url: String,
    epoch: u64,
    seq: u64,
    prev: [u8; 32],
    account_key: [u8; 32],
    frames: u64,
    boot: String,
    dir: tempfile::TempDir,
    credentials: Arc<MemoryCredentialStore>,
}

impl Harness {
    async fn new() -> Self {
        let desktop = create_device(DeviceRole::Client);
        let laptop = create_device(DeviceRole::Client);
        let machine = create_device(DeviceRole::Machine);
        let bundle =
            create_local_identity_bundle(&machine, Some(desktop.clone()), 1_765_300_000_000)
                .unwrap();
        let account = bundle.account.clone();
        let mut list = DeviceList::new(&account).unwrap();
        for entry in &bundle.entries {
            list.append(entry).unwrap();
        }
        let add_laptop = build_add_entry(
            &list,
            &desktop.device,
            &desktop.sign_seed,
            &join_request(&laptop, &account),
            1_765_300_000_010,
        )
        .unwrap();
        list.append(&add_laptop).unwrap();
        let mut devs = bundle.entries.clone();
        devs.push(add_laptop);

        let nonce = b64u(&random_bytes::<16>());
        let thread = thread_id_of(&account, &machine.device, &nonce).unwrap();
        let commit = |id: &str, from_epoch: u64| {
            commit_thread_key(
                &account,
                &thread,
                &nonce,
                id,
                random_bytes::<32>(),
                from_epoch,
                &machine,
            )
            .unwrap()
        };
        let keys = [commit("k1", 0), commit("k2", 1)];
        let account_grant = bundle
            .grants
            .iter()
            .find(|g| g["to"].as_str() == Some(desktop.device.as_str()))
            .unwrap()
            .clone();

        let relay = Arc::new(Mutex::new(RelayState {
            devs,
            grants: vec![account_grant],
            ..Default::default()
        }));
        let (push, _) = broadcast::channel(256);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        tokio::spawn(serve(
            listener,
            relay.clone(),
            push.clone(),
            account.clone(),
            desktop.clone(),
            machine.clone(),
        ));
        let mut harness = Self {
            account,
            desktop,
            laptop,
            machine,
            thread,
            keys,
            list,
            relay,
            push,
            url,
            epoch: 0,
            seq: 0,
            prev: genesis_hash(),
            account_key: bundle.account_key_secret,
            frames: 0,
            boot: b64u(&random_bytes::<16>()),
            dir: tempfile::tempdir().unwrap(),
            credentials: Arc::new(MemoryCredentialStore::new()),
        };
        let grant = harness.grant(0);
        harness.relay.lock().unwrap().grants.push(grant);
        harness.append(
            "itm_thread",
            "thread",
            "completed",
            json!({ "title": "记录标题", "runtime": "claude", "mode": "auto_edit" }),
        );
        harness
    }

    fn grant(&self, key: usize) -> Value {
        build_thread_grant(&self.keys[key], &self.list, &self.machine)
            .unwrap()
            .into_iter()
            .find(|g| g["to"].as_str() == Some(self.desktop.device.as_str()))
            .unwrap()
    }

    fn key(&self) -> &CommittedKey {
        &self.keys[self.epoch as usize]
    }

    /// Adds a record to the relay's log without delivering it.
    fn append(&mut self, item: &str, kind: &str, status: &str, data: Value) -> Value {
        self.seq += 1;
        let (envelope, hash) = build_record(
            &self.thread,
            self.epoch,
            self.seq,
            &self.prev,
            &RecordBody {
                item: item.into(),
                kind: kind.into(),
                run: None,
                ts: now_ms(),
                status: status.into(),
                data,
                native: None,
            },
            &self.key().key,
            &self.key().secret,
            &self.machine,
            None,
        )
        .unwrap();
        self.prev = hash;
        let raw = serde_json::to_value(&envelope).unwrap();
        self.relay.lock().unwrap().records.push(raw.clone());
        raw
    }

    fn publish(&mut self, item: &str, kind: &str, status: &str, data: Value) {
        let raw = self.append(item, kind, status, data);
        self.send(&raw);
    }

    fn send(&self, raw: &Value) {
        let _ = self.push.send(Push::Text(raw.to_string()));
    }

    fn rotate(&mut self) {
        self.epoch = 1;
        self.seq = 0;
        self.publish("itm_snapshot_1", "snapshot", "completed", json!({}));
    }

    fn meta(&self, field: &str, value: Value) {
        let raw = serde_json::to_string(
            &build_meta(
                &self.thread,
                &self.key().key,
                &self.key().secret,
                &self.laptop,
                &MetaUpdate {
                    field: field.into(),
                    value,
                    hlc: Hlc {
                        wall: now_ms() as u64,
                        n: 0,
                        dev: self.laptop.device.clone(),
                    },
                },
                None,
            )
            .unwrap(),
        )
        .unwrap();
        self.relay.lock().unwrap().metas.push(raw.clone());
        let _ = self.push.send(Push::Text(raw));
    }

    fn frame(&mut self, kind: &str, extra: Value) {
        let body = FrameBody {
            fctr: FrameCounter {
                boot: self.boot.clone(),
                n: self.frames,
            },
            at: now_ms(),
            kind: kind.into(),
            extra: extra.as_object().unwrap().clone(),
        };
        self.frames += 1;
        let raw = build_frame(
            &self.thread,
            &self.key().key,
            &self.key().secret,
            &self.machine,
            &body,
            None,
        )
        .unwrap();
        self.send(&serde_json::to_value(raw).unwrap());
    }

    fn delta(&mut self, idx: u64, text: &str) {
        self.frame(
            "delta",
            json!({ "item": "a1", "part": "text", "idx": idx, "text": text }),
        );
    }

    /// A cold engine on this device's store, without a connection.
    fn open(&self) -> ClientEngine {
        self.open_with(LiveEngineConfig { local_machine_auto_provision: false, ..Default::default() }).unwrap()
    }

    /// The daemon of the computer that runs the tests stays out of them.
    fn open_with(&self, config: LiveEngineConfig) -> Result<ClientEngine, EngineError> {
        ClientEngine::new_live(LiveEngineConfig {
            local_socket_dir: Some(self.dir.path().join("run")),
            local_daemon_home: Some(self.dir.path().join("daemon")),
            data_dir: Some(self.dir.path().to_owned()),
            credentials: self.credentials.clone(),
            relay_url: self.url.clone(),
            account_id: Some(self.account.clone()),
            email: Some("sync@bosun.test".into()),
            device_identity: Some(self.desktop.clone()),
            ..config
        })
    }

    async fn connect(&self) -> ClientEngine {
        let engine = self.open();
        engine
            .dispatch(ClientAction::ConnectLiveRelay {
                relay_url: self.url.clone(),
            })
            .await
            .unwrap();
        wait_until(|| engine.state().threads.iter().any(|t| t.id == self.thread)).await;
        engine
    }

    /// The machine deletes the thread for good and the relay drops its log.
    fn delete_thread(&self) -> Value {
        let nonce = self.keys[0].authority.as_ref().unwrap().tnonce.clone();
        let head = ThreadDeletionHead {
            epoch: self.epoch,
            seq: self.seq,
            hash: b64u(&self.prev),
        };
        let marker =
            sign_thread_deleted(&self.list, &self.machine, &self.thread, &nonce, head).unwrap();
        let mut relay = self.relay.lock().unwrap();
        relay.deletions.push(marker.clone());
        relay.records.clear();
        relay.grants.truncate(1);
        marker
    }

    /// The laptop removes the machine and signs how far this thread's history is genuine.
    fn remove_machine(&mut self, with_cutoff: bool) -> Value {
        let cutoff = CutoffItem {
            thread: self.thread.clone(),
            epoch: self.epoch,
            seq: self.seq,
            hash: b64u(&self.prev),
            keys: self.keys[..=self.epoch as usize]
                .iter()
                .map(|key| CutoffKey {
                    key: key.key.clone(),
                    commit: key.commit.clone(),
                    from_epoch: key.from_epoch,
                })
                .collect(),
        };
        let entry = build_revoke_entry(
            &self.list,
            &self.laptop.device,
            &self.laptop.sign_seed,
            &self.machine.device,
            1_765_300_000_020,
            if with_cutoff { vec![cutoff] } else { vec![] },
        )
        .unwrap();
        self.list.append(&entry).unwrap();
        self.relay.lock().unwrap().devs.push(entry.clone());
        entry
    }

    async fn dial(&self, engine: &ClientEngine) {
        engine
            .dispatch(ClientAction::ConnectLiveRelay {
                relay_url: self.url.clone(),
            })
            .await
            .unwrap();
    }

    fn title(&self, engine: &ClientEngine) -> String {
        let state = engine.state();
        let thread = state.threads.iter().find(|t| t.id == self.thread);
        thread.map(|t| t.title.clone()).unwrap_or_default()
    }

    fn items(&self, engine: &ClientEngine) -> Vec<String> {
        engine
            .all_thread_details()
            .get(&self.thread)
            .map(|d| d.timeline.iter().map(|it| it.id().to_owned()).collect())
            .unwrap_or_default()
    }

    fn markdown(&self, engine: &ClientEngine, item: &str) -> Option<String> {
        engine
            .all_thread_details()
            .get(&self.thread)?
            .timeline
            .iter()
            .find_map(|it| match it {
                TimelineItemView::AssistantMessage { id, markdown, .. } if id == item => {
                    Some(markdown.clone())
                }
                _ => None,
            })
    }
}

async fn serve(
    listener: TcpListener,
    relay: Arc<Mutex<RelayState>>,
    push: broadcast::Sender<Push>,
    account: String,
    desktop: DeviceIdentity,
    machine: DeviceIdentity,
) {
    while let Ok((stream, _)) = listener.accept().await {
        let relay = relay.clone();
        let mut pushed = push.subscribe();
        let (account, desktop, machine) = (account.clone(), desktop.clone(), machine.clone());
        tokio::spawn(async move {
            let mut ws = accept_async(stream).await.unwrap();
            let _ = ws.next().await; // hello
            let challenge = json!({ "v": 0, "t": "challenge", "nonce": b64u(&random_bytes::<32>()), "relay": "relay.local.test", "at": now_ms() });
            let _ = ws.send(Message::Text(challenge.to_string().into())).await;
            let _ = ws.next().await; // auth
            let welcome = json!({ "v": 0, "t": "welcome", "device": desktop.device, "online": [machine.device], "threadDelete": true });
            let _ = ws.send(Message::Text(welcome.to_string().into())).await;
            loop {
                let text = tokio::select! {
                    incoming = ws.next() => match incoming {
                        Some(Ok(Message::Text(text))) => text,
                        Some(Ok(_)) => continue,
                        _ => return,
                    },
                    event = pushed.recv() => match event {
                        Ok(Push::Text(text)) => {
                            let _ = ws.send(Message::Text(text.into())).await;
                            continue;
                        }
                        _ => return,
                    },
                };
                let msg: Value = serde_json::from_str(&text).unwrap();
                let mut out: Vec<String> = Vec::new();
                let mut hang_up = false;
                {
                    let mut relay = relay.lock().unwrap();
                    let after = msg["after"].as_u64().unwrap_or(0);
                    match msg["t"].as_str() {
                        Some("devs") => {
                            out.extend(relay.devs.iter().filter(|e| e["seq"].as_u64() > Some(after)).map(Value::to_string));
                            out.push(json!({ "v": 0, "t": "devs_end", "account": account, "after": after, "count": relay.devs.len(), "next": relay.devs.len(), "more": false, "head": relay.devs.len() }).to_string());
                        }
                        Some("grants") => {
                            out.extend(relay.grants.iter().skip(after as usize).map(Value::to_string));
                            out.push(json!({ "v": 0, "t": "grants_end", "count": 0, "next": relay.grants.len(), "more": false }).to_string());
                        }
                        Some("discs") => out.push(json!({ "v": 0, "t": "discs_end", "account": account, "count": 0, "next": "", "more": false }).to_string()),
                        Some("sub") => {
                            let from = (msg["epoch"].as_u64().unwrap_or(0), after);
                            out.extend(relay.records.iter().filter(|r| (r["epoch"].as_u64().unwrap(), r["seq"].as_u64().unwrap()) > from).map(Value::to_string));
                            out.push(json!({ "v": 0, "t": "page_end", "thread": msg["thread"], "epoch": 0, "more": false }).to_string());
                            out.extend(relay.metas.iter().cloned());
                        }
                        Some("thread_deletions") => {
                            let entries: Vec<Value> = relay.deletions.iter().skip(after as usize).cloned().collect();
                            let head = relay.deletions.len();
                            out.push(json!({ "v": 0, "t": "thread_deletions_page", "id": msg["id"], "after": after, "next": head, "head": head, "entries": entries }).to_string());
                        }
                        Some("blob_get") => {
                            if let Some(code) = relay.no_file {
                                out.push(json!({ "v": 0, "t": "rejected", "id": msg["id"], "code": code }).to_string());
                            }
                        }
                        Some("cmd") => {
                            relay.commands.push(msg.clone());
                            if relay.drop_commands > 0 {
                                relay.drop_commands -= 1;
                                hang_up = true;
                            } else if let Some(code) = relay.refuse_commands {
                                out.push(json!({ "v": 0, "t": "error", "code": code, "id": msg["id"] }).to_string());
                            } else if relay.machine_is_slow {
                                out.push(json!({ "v": 0, "t": "queued", "id": msg["id"] }).to_string());
                            } else {
                                let env: CommandEnvelope = serde_json::from_value(msg).unwrap();
                                let mut reply = json!({ "op": "command_result", "replyTo": env.id, "outcome": "accepted", "disposition": "applied" });
                                for (key, value) in relay.reply.as_object().into_iter().flatten() {
                                    reply[key] = value.clone();
                                }
                                for (seq, frame) in relay.reply_frames.iter().enumerate() {
                                    let mut frame = frame.clone();
                                    frame["replyTo"] = json!(env.id);
                                    let frame = build_signed_command(&machine, &desktop.device, &desktop.box_public, &format!("frm_{seq}_{}", env.id), &frame).unwrap();
                                    out.push(serde_json::to_string(&frame).unwrap());
                                }
                                let reply = build_signed_command(&machine, &desktop.device, &desktop.box_public, &format!("res_{}", env.id), &reply).unwrap();
                                out.push(serde_json::to_string(&reply).unwrap());
                            }
                        }
                        _ => {}
                    }
                }
                for text in out {
                    let _ = ws.send(Message::Text(text.into())).await;
                }
                if hang_up {
                    return;
                }
            }
        });
    }
}

#[tokio::test]
async fn a_restart_keeps_the_order_shown_before_it() {
    let mut h = Harness::new().await;
    let task = |state: &str| json!({ "task": "tsk_1", "title": "子任务", "state": state });
    h.append(
        "m1",
        "user_message",
        "completed",
        json!({ "text": "do it" }),
    );
    h.append("t1", "task", "running", task("running"));
    h.append(
        "a1",
        "assistant_message",
        "completed",
        json!({ "text": "started" }),
    );
    h.append("t1", "task", "completed", task("done"));
    let engine = h.connect().await;
    wait_until(|| h.items(&engine).len() == 3).await;
    settle().await;
    assert_eq!(h.items(&engine), ["m1", "t1", "a1"]);
    engine.close().await;
    drop(engine);

    let cached = h.open();
    assert_eq!(h.items(&cached), ["m1", "t1", "a1"]);
}

#[tokio::test]
async fn a_rename_on_another_device_survives_a_new_thread_header() {
    let mut h = Harness::new().await;
    let engine = h.connect().await;
    h.meta("title", json!("在笔记本上改的名字"));
    wait_until(|| h.title(&engine) == "在笔记本上改的名字").await;
    h.publish(
        "itm_thread",
        "thread",
        "completed",
        json!({ "title": "记录标题", "runtime": "claude", "mode": "auto_edit", "model": "opus" }),
    );
    wait_until(|| {
        let state = engine.state();
        state
            .threads
            .iter()
            .any(|t| t.id == h.thread && t.model == "opus")
    })
    .await;
    assert_eq!(h.title(&engine), "在笔记本上改的名字");
    h.meta("title", Value::Null);
    wait_until(|| h.title(&engine) == "记录标题").await;
}

#[tokio::test]
async fn joining_mid_reply_follows_it_and_marks_the_missed_text() {
    let mut h = Harness::new().await;
    h.append("a1", "assistant_message", "running", json!({ "text": "" }));
    let engine = h.connect().await;
    wait_until(|| h.markdown(&engine, "a1").is_some()).await;
    h.delta(5, "world");
    wait_until(|| h.markdown(&engine, "a1").as_deref() == Some("…world")).await;
    h.frame(
        "delta_snapshot",
        json!({ "item": "a1", "part": "text", "through": 5, "text": "hello world" }),
    );
    h.delta(6, "!");
    wait_until(|| h.markdown(&engine, "a1").as_deref() == Some("hello world!")).await;
    h.frame(
        "delta_snapshot",
        json!({ "item": "a1", "part": "text", "through": 3, "text": "hello" }),
    );
    settle().await;
    assert_eq!(h.markdown(&engine, "a1").as_deref(), Some("hello world!"));
}

#[tokio::test]
async fn a_reconnect_mid_reply_keeps_the_text_already_shown() {
    let mut h = Harness::new().await;
    h.append("a1", "assistant_message", "running", json!({ "text": "" }));
    let engine = h.connect().await;
    wait_until(|| h.markdown(&engine, "a1").is_some()).await;
    h.delta(0, "hello ");
    wait_until(|| h.markdown(&engine, "a1").as_deref() == Some("hello ")).await;
    let _ = h.push.send(Push::Drop);
    wait_until(|| engine.state().connection_state != ConnectionState::Connected).await;
    wait_until(|| engine.state().connection_state == ConnectionState::Connected).await;
    settle().await;
    h.delta(4, "tail");
    wait_until(|| h.markdown(&engine, "a1").as_deref() == Some("hello …tail")).await;
}

#[tokio::test]
async fn metadata_sealed_under_a_later_key_is_applied_once_the_key_arrives() {
    let mut h = Harness::new().await;
    let engine = h.connect().await;
    let thread = h.thread.clone();
    let pinned = || {
        engine
            .state()
            .threads
            .iter()
            .any(|t| t.id == thread && t.pinned)
    };
    settle().await;
    h.rotate();
    h.meta("pinned", json!(true));
    settle().await;
    assert!(!pinned());
    h.send(&h.grant(1));
    wait_until(pinned).await;
}

#[tokio::test]
async fn a_command_survives_a_reconnect_under_the_same_id() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    settle().await;
    h.relay.lock().unwrap().drop_commands = 1;
    engine
        .send_message(h.thread.clone(), "ship it", vec![])
        .await
        .expect("the send must complete after the reconnect");
    let commands = h.relay.lock().unwrap().commands.clone();
    assert_eq!(commands.len(), 2);
    assert_eq!(commands[0], commands[1]);
}

#[tokio::test]
async fn a_command_the_relay_refuses_fails_at_once_with_its_reason() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    h.relay.lock().unwrap().refuse_commands = Some("mailbox_full");
    let sent = engine.dispatch(ClientAction::SendMessage {
        thread_id: h.thread.clone(),
        text: "hi".into(),
        attachments: vec![],
    });
    let result = tokio::time::timeout(Duration::from_secs(3), sent)
        .await
        .expect("the refusal must not wait for the command timeout");
    assert!(result.unwrap_err().to_string().contains("mailbox_full"));
}

#[tokio::test]
async fn a_message_is_stored_before_its_machine_answers() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    h.relay.lock().unwrap().machine_is_slow = true;
    let (stored, mut told) = tokio::sync::mpsc::unbounded_channel();
    let message = ClientAction::SendMessage { thread_id: h.thread.clone(), text: "hi".into(), attachments: vec![] };
    let sent = engine.dispatch_message(message, move || stored.send(()).unwrap());
    tokio::pin!(sent);
    tokio::select! {
        result = &mut sent => panic!("no machine answered, but {result:?}"),
        told = told.recv() => told.expect("the relay keeps it"),
        () = tokio::time::sleep(Duration::from_secs(3)) => panic!("nobody said that the relay keeps it"),
    }
}

#[tokio::test]
async fn an_unnamed_thread_shows_its_first_message_and_real_workspace() {
    let mut h = Harness::new().await;
    {
        // Start again with a header that has no title.
        h.relay.lock().unwrap().records.clear();
        h.seq = 0;
        h.prev = genesis_hash();
    }
    h.append(
        "itm_thread",
        "thread",
        "completed",
        json!({ "runtime": "claude", "mode": "auto_edit", "project": { "id": "prj_1", "name": "bosun" } }),
    );
    let engine = h.connect().await;
    let shown = engine
        .state()
        .threads
        .into_iter()
        .find(|t| t.id == h.thread);
    assert_eq!(
        shown.map(|t| t.workspace_mode),
        Some(WorkspaceMode::MainDir)
    );
    let first = h.append(
        "u1",
        "user_message",
        "completed",
        json!({ "text": "  你好  " }),
    );
    let second = h.append(
        "u2",
        "user_message",
        "completed",
        json!({ "text": "第二条" }),
    );
    let own = h.append(
        "itm_workspace",
        "workspace",
        "completed",
        json!({ "id": h.thread, "branch": "bosun/x", "dirty": false, "unpushed": 2 }),
    );
    for raw in [first, second, own] {
        h.send(&raw);
    }
    wait_until(|| {
        let state = engine.state();
        let thread = state.threads.iter().find(|t| t.id == h.thread);
        thread.is_some_and(|t| t.workspace_mode == WorkspaceMode::Worktree)
    })
    .await;
    assert_eq!(h.title(&engine), "你好");
    assert!(engine.state().threads[0].project.local_changes);
}

#[tokio::test]
async fn a_thread_shows_the_changes_in_its_folder_as_the_machine_reads_them() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    let entries = json!([{ "status": "??", "path": "new.txt" }]);
    for (path, asked, answer) in [
        (None, json!({ "op": "git.status", "thread": h.thread }), json!({ "entries": entries })),
        (
            Some("new.txt".to_owned()),
            json!({ "op": "git.diff", "thread": h.thread, "path": "new.txt", "base": "HEAD" }),
            json!({ "diff": "+one" }),
        ),
    ] {
        h.relay.lock().unwrap().reply = answer.clone();
        let read = engine
            .dispatch(ClientAction::ReadWorkspace { thread_id: h.thread.clone(), path, base: None })
            .await;
        let Ok(ActionOutcome::Workspace(found)) = read else { panic!("{read:?}") };
        for (field, value) in answer.as_object().unwrap() {
            assert_eq!(&found[field], value);
        }
        let sent = h.relay.lock().unwrap().commands.last().unwrap().clone();
        let env: CommandEnvelope = serde_json::from_value(sent).unwrap();
        let mut body = open_signed_command(&env, &h.desktop.sign_public, &h.machine).unwrap();
        body.as_object_mut().unwrap().remove("ckpt");
        assert_eq!(body, asked);
    }
}

#[tokio::test]
async fn what_each_run_used_is_read_from_the_records() {
    let mut h = Harness::new().await;
    h.append(
        "use_1",
        "usage",
        "completed",
        json!({ "input": 100, "cachedInput": 40, "output": 10, "costUsd": 0.02, "context": { "used": 110, "size": 1000 } }),
    );
    let engine = h.connect().await;
    let detail = || engine.all_thread_details().get(&h.thread).cloned();
    wait_until(|| detail().is_some_and(|d| d.run_usage.len() == 1)).await;
    let detail = detail().unwrap();
    let run = &detail.run_usage[0];
    assert_eq!((run.input, run.cached_input, run.output, run.cost_micros), (100, 40, 10, Some(20_000)));
    assert_eq!((detail.context_used_tokens, detail.context_limit_tokens), (110, 1000));
    assert!(detail.timeline.is_empty());
}

#[tokio::test]
async fn a_project_file_is_put_together_from_its_frames_and_checked() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    let content = "line\n".repeat(20_000).into_bytes();
    let frames: Vec<Value> = content
        .chunks(65_536)
        .enumerate()
        .map(|(seq, part)| json!({ "op": "result_frame", "seq": seq, "data": bosun_crypto::b64u(part) }))
        .collect();
    let answer = |sha256: String| {
        json!({
            "blob": { "format": "utf8", "count": 2, "bytes": content.len(), "sha256": sha256 },
            "file": { "truncated": false },
        })
    };
    let read = || engine.dispatch(ClientAction::ReadProjectFile {
        thread_id: h.thread.clone(),
        path: "src/a.txt".into(),
        list: false,
        whole: false,
    });
    {
        let mut relay = h.relay.lock().unwrap();
        relay.reply = answer(bosun_crypto::b64u(&bosun_crypto::sha256(&content)));
        // The order in which frames arrive does not matter.
        relay.reply_frames = frames.into_iter().rev().map(Value::from).collect();
    }
    let outcome = read().await;
    let Ok(ActionOutcome::ProjectFile { format, bytes, truncated }) = outcome else { panic!("{outcome:?}") };
    assert_eq!((format.as_str(), bytes == content, truncated), ("utf8", true, false));
    let sent = h.relay.lock().unwrap().commands.last().unwrap().clone();
    let env: CommandEnvelope = serde_json::from_value(sent).unwrap();
    let body = open_signed_command(&env, &h.desktop.sign_public, &h.machine).unwrap();
    assert_eq!((&body["op"], &body["epoch"], &body["path"]), (&json!("fs.readFile"), &json!(0), &json!("src/a.txt")));

    h.relay.lock().unwrap().reply = answer(bosun_crypto::b64u(&[0; 32]));
    assert!(read().await.is_err());
    {
        let mut relay = h.relay.lock().unwrap();
        relay.reply_frames.clear();
        relay.reply = json!({ "outcome": "rejected", "reason": "denied" });
    }
    let refused = read().await;
    assert!(matches!(&refused, Err(EngineError::CommandRejected(code)) if code == "denied"), "{refused:?}");
}

#[tokio::test]
async fn a_file_the_storage_does_not_have_comes_from_its_machine_or_says_where_it_is() {
    let mut h = Harness::new().await;
    let picture = vec![7u8; 1000];
    let (reference, _) = bosun_client_core::bosun_crypto::seal_blob(&picture).unwrap();
    let file = |more: Value| {
        let mut file = json!({
            "id": "att_1", "name": "a.png", "mime": "image/png", "size": reference.size,
            "blob": reference.blob, "fileKey": reference.file_key,
        });
        file.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        json!({ "server": "codex", "name": "imageGeneration", "attachments": [file] })
    };
    h.append("itm_copied", "tool_call", "completed", file(json!({})));
    h.append("itm_local", "tool_call", "completed", file(json!({ "writerLocal": true })));
    let engine = h.connect().await;
    wait_until(|| h.items(&engine).len() == 2).await;
    let read = async |item: &str| {
        let read = ClientAction::ReadAttachment { thread_id: h.thread.clone(), item_id: item.into(), attachment_id: "att_1".into() };
        match engine.dispatch(read).await {
            Ok(ActionOutcome::ProjectFile { bytes, .. }) => {
                assert_eq!(bytes, picture);
                "read".to_owned()
            }
            Err(EngineError::CommandRejected(code)) => code,
            other => panic!("{other:?}"),
        }
    };
    let both = async |code: &'static str| {
        h.relay.lock().unwrap().no_file = Some(code);
        [read("itm_copied").await, read("itm_local").await]
    };
    let machine = |seq: u64, more: Value| {
        let mut inventory = json!({ "name": "Mac", "os": "macOS", "at": now_ms(), "runtimes": [], "projects": [] });
        inventory.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        h.send(&serde_json::to_value(build_discovery(&h.account, &h.machine, seq, "k1", &h.account_key, &inventory, None).unwrap()).unwrap());
    };
    let reports = || engine.state().machines.iter().any(|m| m.online && m.reported.as_ref().is_some_and(|row| row["attachmentRead"] == true));

    // An older machine cannot be asked.
    machine(1, json!({}));
    wait_until(|| engine.state().machines.iter().any(|m| m.name == "Mac")).await;
    assert_eq!(both("not_found").await, ["attachment_expired", "attachment_writer_local"]);
    assert_eq!(both("storage_unavailable").await, ["storage_unavailable", "attachment_writer_local"]);
    assert!(h.relay.lock().unwrap().commands.is_empty());

    machine(2, json!({ "attachmentRead": true }));
    wait_until(reports).await;
    {
        let mut relay = h.relay.lock().unwrap();
        relay.reply_frames = vec![json!({ "op": "result_frame", "seq": 0, "data": b64u(&picture) })];
        relay.reply = json!({
            "blob": { "format": "blob", "count": 1, "bytes": 1000, "sha256": b64u(&bosun_client_core::bosun_crypto::sha256(&picture)) },
            "file": { "truncated": false },
        });
    }
    assert_eq!(both("not_found").await, ["read", "read"]);
    assert_eq!(both("storage_unavailable").await, ["read", "read"]);
    {
        let mut relay = h.relay.lock().unwrap();
        relay.reply_frames.clear();
        relay.reply = json!({ "outcome": "rejected", "reason": "not_found" });
    }
    assert_eq!(both("storage_unavailable").await, ["storage_unavailable", "attachment_expired"]);
    h.relay.lock().unwrap().reply = json!({ "outcome": "rejected", "reason": "unavailable" });
    assert_eq!(both("not_found").await, ["attachment_not_synced", "attachment_not_synced"]);

    h.send(&json!({ "v": 0, "t": "presence", "device": h.machine.device, "online": false }));
    wait_until(|| !reports()).await;
    assert_eq!(both("not_found").await, ["attachment_waits_for_machine", "attachment_waits_for_machine"]);
    assert_eq!(both("storage_unavailable").await, ["attachment_waits_without_storage", "attachment_waits_without_storage"]);
}

#[tokio::test]
async fn an_artifact_the_storage_does_not_have_comes_from_its_machine() {
    let mut h = Harness::new().await;
    let page = b"<!doctype html><h1>Tides</h1>".to_vec();
    let digest = b64u(&bosun_client_core::bosun_crypto::sha256(&page));
    let (reference, _) = bosun_client_core::bosun_crypto::seal_blob(&page).unwrap();
    h.append("art_tides", "artifact", "completed", json!({
        "artifact": "art_tides", "version": 1, "state": "active", "title": "Tides", "artifactKind": "html",
        "bytes": page.len(), "sha256": digest, "blob": reference.blob, "fileKey": reference.file_key,
        "replies": false, "updatedAt": now_ms(),
    }));
    let engine = h.connect().await;
    wait_until(|| h.items(&engine).len() == 1).await;
    h.relay.lock().unwrap().no_file = Some("not_found");
    let load = async || {
        let load = ClientAction::LoadArtifactPreview { thread_id: h.thread.clone(), artifact_id: "art_tides".into() };
        match engine.dispatch(load).await {
            Ok(ActionOutcome::ArtifactPreview { html, .. }) => html.unwrap(),
            Err(EngineError::ArtifactLoad { code, .. }) => code,
            other => panic!("{other:?}"),
        }
    };
    assert_eq!(load().await, "not_found");
    assert!(h.relay.lock().unwrap().commands.is_empty(), "an older machine cannot be asked");

    let inventory = json!({ "name": "Mac", "os": "macOS", "at": now_ms(), "runtimes": [], "projects": [], "attachmentRead": true });
    h.send(&serde_json::to_value(build_discovery(&h.account, &h.machine, 1, "k1", &h.account_key, &inventory, None).unwrap()).unwrap());
    wait_until(|| engine.state().machines.iter().any(|m| m.online && m.reported.as_ref().is_some_and(|row| row["attachmentRead"] == true))).await;
    let answer = |bytes: &[u8]| {
        let mut relay = h.relay.lock().unwrap();
        relay.reply_frames = vec![json!({ "op": "result_frame", "seq": 0, "data": b64u(bytes) })];
        relay.reply = json!({
            "blob": { "format": "blob", "count": 1, "bytes": bytes.len(), "sha256": b64u(&bosun_client_core::bosun_crypto::sha256(bytes)) },
            "file": { "truncated": false },
        });
    };
    let mut other = page.clone();
    other[20] ^= 1;
    answer(&other);
    assert_eq!(load().await, "integrity");
    answer(&page);
    assert_eq!(load().await.as_bytes(), page);
}

#[tokio::test]
async fn windows_hear_when_a_file_has_reached_the_storage() {
    let mut h = Harness::new().await;
    let engine = h.connect().await;
    let ready = || engine.all_thread_details().get(&h.thread).map(|detail| detail.attachments_ready);
    wait_until(|| ready() == Some(0)).await;
    h.frame("attachment_ready", json!({ "blob": "x" }));
    wait_until(|| engine.all_thread_details().get(&h.thread).is_some_and(|detail| detail.attachments_ready == 1)).await;
}

#[tokio::test]
async fn directory_commands_name_folders_by_handle_and_are_not_kept_for_later() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    let act = async |action: DirectoryAction, reply: Value| {
        h.relay.lock().unwrap().reply = reply;
        let result = engine
            .dispatch(ClientAction::Directory {
                machine_id: h.machine.device.clone(),
                action,
            })
            .await;
        let sent = h.relay.lock().unwrap().commands.last().unwrap().clone();
        let env: CommandEnvelope = serde_json::from_value(sent).unwrap();
        let mut body = open_signed_command(&env, &h.desktop.sign_public, &h.machine).unwrap();
        let fields = body.as_object_mut().unwrap();
        fields.remove("ckpt");
        if let Some(expires_at) = fields.remove("expiresAt") {
            let ahead = expires_at.as_i64().unwrap() - now_ms();
            assert!((20_000..=30_000).contains(&ahead), "{ahead}");
        }
        (result, body)
    };
    let page = json!({ "folder": "A".repeat(24), "names": ["work"], "more": false, "canAdd": false });
    let folder = "A".repeat(24);

    let (home, body) = act(
        DirectoryAction::Browse { folder: None, child: None },
        json!({ "projectFolders": page }),
    )
    .await;
    assert!(matches!(home, Ok(ActionOutcome::Folders(found)) if found == page));
    assert_eq!(body, json!({ "op": "project_folders" }));

    let (_, body) = act(
        DirectoryAction::Browse { folder: Some(folder.clone()), child: Some(0) },
        json!({ "projectFolders": page }),
    )
    .await;
    assert_eq!(body, json!({ "op": "project_folders", "folder": folder, "child": 0 }));

    let (cloned, body) = act(
        DirectoryAction::Clone {
            folder: folder.clone(),
            remote: "https://github.com/a/b.git".into(),
            name: "b".into(),
        },
        json!({ "project": "prj_1" }),
    )
    .await;
    assert!(matches!(cloned, Ok(ActionOutcome::ProjectRegistered { project_id }) if project_id == "prj_1"));
    assert_eq!(
        body,
        json!({ "op": "project_clone", "folder": folder, "remote": "https://github.com/a/b.git", "name": "b" })
    );

    // An already registered directory is refused, and the refusal names its project.
    let (known, body) = act(
        DirectoryAction::RegisterDiscovered { candidate: "cand_x".into() },
        json!({ "outcome": "rejected", "reason": "duplicate", "project": "prj_2" }),
    )
    .await;
    assert!(matches!(known, Ok(ActionOutcome::ProjectRegistered { project_id }) if project_id == "prj_2"));
    assert_eq!(body, json!({ "op": "project_add", "candidate": "cand_x" }));

    let (expired, _) = act(
        DirectoryAction::Register { folder },
        json!({ "outcome": "rejected", "reason": "unknown_candidate" }),
    )
    .await;
    assert!(matches!(expired, Err(EngineError::CommandRejected(reason)) if reason == "unknown_candidate"));
}

fn say(h: &mut Harness, item: &str, text: &str) {
    h.publish(
        item,
        "assistant_message",
        "completed",
        json!({ "markdown": text }),
    );
}

#[tokio::test]
async fn a_thread_deleted_on_another_device_disappears_and_stays_gone() {
    let mut h = Harness::new().await;
    say(&mut h, "a1", "内容");
    let engine = h.connect().await;
    wait_until(|| !h.items(&engine).is_empty()).await;

    let marker = h.delete_thread();
    let mut forged = marker.clone();
    forged["sig"] = json!(b64u(&random_bytes::<64>()));
    h.send(&forged);
    settle().await;
    assert_eq!(engine.state().threads.len(), 1);

    h.send(&marker);
    wait_until(|| engine.state().threads.is_empty()).await;
    assert_eq!(engine.state().deleted_thread_ids, [h.thread.clone()]);
    assert!(engine.all_thread_details().is_empty());
    engine.close().await;
    drop(engine);

    // An old grant that arrives again must not bring it back.
    let grant = h.grant(0);
    h.relay.lock().unwrap().grants.push(grant);
    let engine = h.open();
    assert!(engine.state().threads.is_empty());
    h.dial(&engine).await;
    settle().await;
    assert!(engine.state().threads.is_empty());
}

#[tokio::test]
async fn a_deletion_missed_while_offline_applies_on_the_next_connection() {
    let mut h = Harness::new().await;
    say(&mut h, "a1", "内容");
    let engine = h.connect().await;
    wait_until(|| !h.items(&engine).is_empty()).await;
    let _ = h.push.send(Push::Drop);
    h.delete_thread();
    // The machine can be removed later. The journal still proves the deletion.
    h.remove_machine(false);
    wait_until(|| engine.state().threads.is_empty()).await;
}

#[tokio::test]
async fn a_new_device_reads_a_removed_machine_up_to_the_signed_cutoff() {
    let mut h = Harness::new().await;
    say(&mut h, "a1", "真实内容");
    h.append(
        "ap1",
        "approval_request",
        "pending",
        json!({ "requestId": "ap1", "title": "运行命令" }),
    );
    h.remove_machine(true);
    // Signed with the removed machine's key after the cutoff.
    h.append(
        "a2",
        "assistant_message",
        "completed",
        json!({ "markdown": "伪造" }),
    );
    let engine = h.connect().await;
    wait_until(|| h.markdown(&engine, "a1").is_some()).await;
    settle().await;
    assert_eq!(h.markdown(&engine, "a1").as_deref(), Some("真实内容"));
    assert_eq!(h.markdown(&engine, "a2"), None);
    let state = engine.state();
    assert_eq!(state.removed_machine_ids, [h.machine.device.clone()]);
    assert_eq!(state.threads[0].machine_name, "已移除的机器");
    assert!(state.attention.is_empty());
    engine.close().await;
    drop(engine);

    let engine = h.open();
    assert_eq!(h.markdown(&engine, "a1").as_deref(), Some("真实内容"));
    assert_eq!(
        engine.state().removed_machine_ids,
        [h.machine.device.clone()]
    );
}

#[tokio::test]
async fn a_machine_that_another_device_removes_leaves_the_lists_at_once() {
    let mut h = Harness::new().await;
    let engine = h.connect().await;
    let inventory = json!({
        "name": "Mac mini", "os": "macOS", "at": now_ms(), "runtimes": [],
        "projects": [{ "id": "prj_1", "name": "app", "path": "/work/app" }],
    });
    let found = build_discovery(&h.account, &h.machine, 1, "k1", &h.account_key, &inventory, None).unwrap();
    h.send(&serde_json::to_value(&found).unwrap());
    wait_until(|| engine.state().machines.len() == 1 && engine.state().projects.len() == 1).await;
    let entry = h.remove_machine(true);
    h.send(&entry);
    wait_until(|| !engine.state().removed_machine_ids.is_empty()).await;
    let state = engine.state();
    assert!(state.machines.is_empty() && state.projects.is_empty());
}

#[tokio::test]
async fn a_history_that_does_not_reach_the_cutoff_stays_hidden() {
    let mut h = Harness::new().await;
    say(&mut h, "a1", "内容");
    h.remove_machine(true);
    h.relay.lock().unwrap().records.pop();
    let engine = h.open();
    h.dial(&engine).await;
    wait_until(|| !engine.state().removed_machine_ids.is_empty()).await;
    settle().await;
    assert!(engine.state().threads.is_empty());
}

#[tokio::test]
async fn removing_a_machine_live_fetches_what_this_device_missed() {
    let mut h = Harness::new().await;
    let engine = h.connect().await;
    // The relay stored this record, but the push never arrived.
    h.append(
        "a1",
        "assistant_message",
        "completed",
        json!({ "markdown": "错过的内容" }),
    );
    let entry = h.remove_machine(true);
    h.send(&entry);
    wait_until(|| h.markdown(&engine, "a1").is_some()).await;
    say(&mut h, "a2", "移除之后");
    settle().await;
    assert_eq!(h.markdown(&engine, "a2"), None);
}

#[tokio::test]
async fn a_key_that_arrives_late_fills_in_the_start_of_a_removed_machines_history() {
    let mut h = Harness::new().await;
    say(&mut h, "a1", "第一段");
    h.rotate();
    say(&mut h, "a2", "第二段");
    let (old, new) = (h.grant(0), h.grant(1));
    h.relay.lock().unwrap().grants.truncate(1);
    h.relay.lock().unwrap().grants.push(new);
    h.remove_machine(true);
    let engine = h.open();
    h.dial(&engine).await;
    wait_until(|| h.markdown(&engine, "a2").is_some()).await;
    assert_eq!(h.markdown(&engine, "a1"), None);
    h.send(&old);
    wait_until(|| h.markdown(&engine, "a1").is_some()).await;
    assert_eq!(h.items(&engine), ["a1", "a2"]);
}

#[tokio::test]
async fn a_sent_message_shows_once() {
    let mut h = Harness::new().await;
    let engine = h.connect().await;
    settle().await;
    engine
        .send_message(h.thread.clone(), "ship it", vec![])
        .await
        .unwrap();
    // The machine writes the message under an id of its own.
    h.publish(
        "itm_from_machine",
        "user_message",
        "completed",
        json!({ "text": "ship it" }),
    );
    wait_until(|| !h.items(&engine).is_empty()).await;
    settle().await;
    assert_eq!(h.items(&engine), ["itm_from_machine"]);
}

#[tokio::test]
async fn a_task_from_another_machine_is_a_request_and_never_a_thread() {
    let mut h = Harness::new().await;
    let text = "改".repeat(500);
    let request = |extra: Value| {
        let mut data = json!({
            "request": "req_1", "source": h.laptop.device, "task": "tsk_1", "attempt": "tsk_1.a1",
            "spawnDigest": "A".repeat(43), "project": "prj_1", "runtime": "codex", "mode": "auto",
            "textPreview": "改".repeat(341), "expiresAt": now_ms() + 60_000, "policyRevision": 1,
        });
        for (key, value) in extra.as_object().unwrap() {
            data[key] = value.clone();
        }
        data
    };
    let pending = request(json!({ "text": text }));
    let own = request(json!({ "text": text, "source": h.machine.device }));
    let settled = request(json!({ "decision": "accept", "decidedBy": h.laptop.device, "at": 1 }));
    h.append(
        "itm_thread",
        "thread",
        "completed",
        json!({
            "machine": h.machine.device, "runtime": "bosun", "mode": "read_only",
            "project": { "id": "incoming_tasks", "path": "" }, "purpose": "incoming_tasks",
        }),
    );
    let engine = h.open();
    h.dial(&engine).await;
    wait_until(|| engine.all_thread_details().contains_key(&h.thread)).await;
    h.publish("req_1", "task_request", "pending", pending);
    wait_until(|| engine.state().incoming_tasks.len() == 1).await;
    let state = engine.state();
    assert!(state.threads.is_empty(), "{:?}", state.threads);
    assert_eq!(state.selected_thread_id, None);
    assert_eq!(state.incoming_tasks[0].machine_id, h.machine.device);
    assert_eq!(state.incoming_tasks[0].record["data"]["text"], json!(text));

    h.relay.lock().unwrap().reply = json!({ "rememberSkipped": true });
    let thread = h.thread.clone();
    let decide = |accept: bool| ClientAction::DecideIncomingTask {
        thread_id: thread.clone(),
        request_id: "req_1".into(),
        accept,
        remember: true,
    };
    let outcome = engine.dispatch(decide(true)).await.unwrap();
    assert!(matches!(outcome, ActionOutcome::IncomingTaskDecided { remember_skipped: true }));
    let sent = h.relay.lock().unwrap().commands.last().unwrap().clone();
    let env: CommandEnvelope = serde_json::from_value(sent).unwrap();
    let mut body = open_signed_command(&env, &h.desktop.sign_public, &h.machine).unwrap();
    body.as_object_mut().unwrap().remove("ckpt");
    assert_eq!(
        body,
        json!({
            "op": "task_decide", "task": "tsk_1", "attempt": "tsk_1.a1", "request": "req_1",
            "spawnDigest": "A".repeat(43), "decision": "accept", "remember": true,
        })
    );

    // A machine remembers no answer to its own request.
    h.publish("req_1", "task_request", "pending", own);
    wait_until(|| engine.state().incoming_tasks[0].record["data"]["source"] == h.machine.device.as_str()).await;
    engine.dispatch(decide(true)).await.unwrap();
    let sent = h.relay.lock().unwrap().commands.last().unwrap().clone();
    let env: CommandEnvelope = serde_json::from_value(sent).unwrap();
    let body = open_signed_command(&env, &h.desktop.sign_public, &h.machine).unwrap();
    assert_eq!((&body["decision"], body.get("remember")), (&json!("accept"), None));

    h.publish("req_1", "task_request", "completed", settled);
    wait_until(|| engine.state().incoming_tasks[0].record["status"] == "completed").await;
    let again = engine.dispatch(decide(false)).await;
    assert!(matches!(again, Err(EngineError::CommandRejected(reason)) if reason == "stale_task"));

    engine.close().await;
    drop(engine);
    let cached = h.open().state();
    assert!(cached.threads.is_empty(), "{:?}", cached.threads);
    assert_eq!(cached.incoming_tasks.len(), 1);
    assert_eq!(cached.incoming_tasks[0].record["status"], "completed");
}

#[tokio::test]
async fn a_move_between_machines_reads_the_same_after_a_restart() {
    let mut h = Harness::new().await;
    let engine = h.connect().await;
    let next = thread_id_of(&h.account, &h.laptop.device, &b64u(&random_bytes::<16>())).unwrap();
    let project = |engine: &ClientEngine| engine.state().threads[0].project.clone();
    let act = async |action: ClientAction, reply: Value| {
        h.relay.lock().unwrap().reply = reply;
        let result = engine.dispatch(action).await;
        let sent = h.relay.lock().unwrap().commands.last().unwrap().clone();
        let env: CommandEnvelope = serde_json::from_value(sent).unwrap();
        let mut body = open_signed_command(&env, &h.desktop.sign_public, &h.machine).unwrap();
        body.as_object_mut().unwrap().remove("ckpt");
        (result, body)
    };
    let step = |phase: ThreadMovePhase| ClientAction::MoveThread {
        thread_id: h.thread.clone(),
        to: next.clone(),
        phase,
    };

    let answer = json!({ "to": next, "skipped": [".env"], "schedules": 1, "queued": 0 });
    let (prepared, mut body) = act(step(ThreadMovePhase::Prepare), json!({ "move": answer })).await;
    assert!(matches!(prepared, Ok(ActionOutcome::ThreadMove(got)) if got == answer));
    let expires = body.as_object_mut().unwrap().remove("expiresAt").unwrap();
    assert!((200_000..=300_000).contains(&(expires.as_i64().unwrap() - now_ms())));
    assert_eq!(
        body,
        json!({ "op": "thread_move", "thread": h.thread, "phase": "prepare", "to": next })
    );

    // A refusal names the thread that carries on, so the caller knows where to send instead.
    let send = ClientAction::SendMessage {
        thread_id: h.thread.clone(),
        text: "继续".into(),
        attachments: vec![],
    };
    let refusal = json!({ "outcome": "rejected", "reason": "closed", "to": next });
    let (refused, _) = act(send, refusal).await;
    assert!(
        matches!(refused, Err(EngineError::ThreadMoved { ref code, ref to }) if code == "closed" && *to == next)
    );
    engine
        .dispatch(ClientAction::SetThreadMovedTo {
            thread_id: h.thread.clone(),
            to: next.clone(),
        })
        .await
        .unwrap();
    engine
        .dispatch(ClientAction::SetThreadTitle {
            thread_id: h.thread.clone(),
            title: "新名称".into(),
        })
        .await
        .unwrap();
    let (_, body) = act(step(ThreadMovePhase::Commit), json!({})).await;
    assert_eq!(body["hlc"]["dev"], h.desktop.device);
    assert!(body["hlc"]["wall"].as_u64().unwrap() > 0);
    assert_eq!((&body["phase"], &body["to"]), (&json!("commit"), &json!(next)));
    assert_eq!(project(&engine).moved_to.as_ref(), Some(&next));
    assert_eq!(h.title(&engine), "新名称");

    for state in ["moving", "moved"] {
        h.publish("itm_moved", "thread_moved", "completed", json!({ "state": state, "to": next }));
    }
    let moved = |engine: &ClientEngine| {
        project(engine)
            .move_record
            .is_some_and(|m| m.state == ThreadMoveState::Moved && m.to == next && m.at > 0)
    };
    wait_until(|| moved(&engine)).await;
    engine.close().await;
    drop(engine);
    let restarted = h.open();
    assert!(moved(&restarted));
    assert_eq!(project(&restarted).moved_to.as_ref(), Some(&next));
}

#[tokio::test]
async fn a_name_for_the_next_thread_from_another_device_is_kept() {
    let mut h = Harness::new().await;
    let old = format!("thr_{}", "a".repeat(22));
    h.publish(
        "itm_thread",
        "thread",
        "completed",
        json!({ "title": "记录标题", "runtime": "claude", "mode": "auto_edit", "continues": old }),
    );
    let engine = h.connect().await;
    let thread = h.thread.clone();
    wait_until(|| engine.state().threads[0].project.continues.is_some()).await;
    settle().await;
    h.meta("movedTo", json!("thr_next"));
    wait_until(|| {
        let state = engine.state();
        let summary = state.threads.iter().find(|t| t.id == thread).unwrap();
        summary.project.moved_to.as_deref() == Some("thr_next")
    })
    .await;
    engine.close().await;
    drop(engine);
    let project = h.open().state().threads[0].project.clone();
    assert_eq!(project.continues, Some(old));
    assert_eq!(project.moved_to.as_deref(), Some("thr_next"));
}

/// A daemon from another build hangs up on this app at once, and the app then looks a few times before it does
/// anything about it. That took longer than a person needs to switch accounts, and the store stayed locked.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_store_opens_again_as_soon_as_the_engine_is_closed() {
    use std::os::unix::fs::PermissionsExt;
    let mut h = Harness::new().await;
    h.append("a1", "assistant_message", "completed", json!({ "text": "kept" }));
    let run = h.dir.path().join("run");
    std::fs::create_dir(&run).unwrap();
    std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o700)).unwrap();
    let socket = run.join("local-relay.sock");
    let daemon = std::os::unix::net::UnixListener::bind(&socket).unwrap();
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
    let looks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let looked = looks.clone();
    std::thread::spawn(move || {
        while let Ok((stream, _)) = daemon.accept() {
            drop(stream);
            looked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    });

    for _ in 0..3 {
        let engine = h
            .open_with(LiveEngineConfig { local_machine_auto_provision: true, ..Default::default() })
            .expect("the last engine is closed");
        let before = looks.load(std::sync::atomic::Ordering::SeqCst);
        engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: h.url.clone() }).await.unwrap();
        wait_until(|| looks.load(std::sync::atomic::Ordering::SeqCst) > before && h.items(&engine).len() == 1).await;
        // Something of the app still holds the engine, such as a request that runs.
        let held = engine.clone();
        engine.close().await;
        drop(engine);
        assert_eq!(h.items(&h.open()), ["a1"]);
        assert_eq!(h.items(&held), ["a1"]);
    }
}
