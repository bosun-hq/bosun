//! Live-mode regression tests for interaction commands over a loopback Relay + strict
//! bosund-contract responder (real signed/encrypted `dev`, `grant`, `disc`, `rec`, `cmd`).
//!
//! Proves that in Live mode `ClientEngine`:
//! 1. delivers `AnswerQuestion` as a signed `answer` command and every `DecideApprovalsBatch`
//!    decision as its own signed `approve` command (never local-only "success");
//! 2. relies on the writer's verified records for sent/queued messages (no duplicate local echo,
//!    no client-minted queue bubble, no fabricated rows in the SQLCipher store);
//! 3. refuses an attachment that arrived without its content instead of silently dropping it;
//! 4. restores the complete persisted timeline (beyond one 200-row store page) on cold start.

mod support;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::{
    ActionOutcome, ApprovalDecision, ApprovalStatus, ClientAction, ClientEngine, ConnectionState,
    CreateThreadRequest, EngineError, LiveEngineConfig, PendingAttachment, QuestionReply,
    TaskChange, TimelineItemView, build_signed_command, open_signed_command,
};
use bosun_crypto::{b64u, ed25519_verify, from_b64u_fixed, genesis_hash, random_bytes};
use bosun_protocol::{
    CommandEnvelope, DeviceList, DeviceRole, PermissionMode, RecordBody, RelayAuthChallenge,
    RelayAuthMode, RuntimeId, WorkStatus, WorkspaceMode, build_discovery, build_record, build_thread_grant,
    commit_thread_key, create_device, create_local_identity_bundle, relay_auth_digest,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

/// History notices emitted on thread creation so the timeline spans more than one store page.
const HISTORY_NOTICES: usize = 230;

async fn wait_until<F>(what: &str, mut pred: F)
where
    F: FnMut() -> bool,
{
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if pred() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
}

fn user_messages(engine: &ClientEngine, thread_id: &str) -> Vec<(String, String)> {
    engine
        .all_thread_details()
        .get(thread_id)
        .map(|d| {
            d.timeline
                .iter()
                .filter_map(|it| match it {
                    TimelineItemView::UserMessage { id, text, .. } => {
                        Some((id.clone(), text.clone()))
                    }
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn live_answers_batch_approvals_and_messages_reach_the_daemon_without_local_fabrication() {
    let client_id = create_device(DeviceRole::Client);
    let machine_id = create_device(DeviceRole::Machine);
    let bundle =
        create_local_identity_bundle(&machine_id, Some(client_id.clone()), 1_765_000_000_000)
            .unwrap();
    let account_id = bundle.account.clone();
    let mut verified_list = DeviceList::new(&account_id).unwrap();
    for entry in &bundle.entries {
        verified_list.append(entry).unwrap();
    }

    let client_sign_pk = client_id.sign_public;
    let client_box_pk = client_id.box_public;
    let client_dev = client_id.device.clone();
    let machine_for_server = machine_id.clone();

    let executed_ops: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let executed_ops_srv = Arc::clone(&executed_ops);

    // Whether the machine's key for the new thread was out when the app asked for the thread.
    let asked_with_key: Arc<Mutex<Vec<bool>>> = Arc::new(Mutex::new(Vec::new()));
    let asked_with_key_srv = Arc::clone(&asked_with_key);

    let disc_env = build_discovery(
        &account_id,
        &machine_id,
        1,
        "k1",
        &bundle.account_key_secret,
        &json!({
            "name": "Live Interaction Mac",
            "os": "macOS",
            "at": 1_765_000_000_500_i64,
            "runtimes": [{
                "id": "claude",
                "installed": true,
                // The machine could not read it. A thread starts all the same.
                "login": "unknown",
                "healthy": true,
                "version": "2.1.48",
                "models": [{ "id": "claude-sonnet-4-6", "label": "Claude Sonnet 4.6", "default": true }]
            }, {
                "id": "codex",
                "installed": true,
                "login": "logged_out",
                "healthy": true,
            }],
            "projects": [],
        }),
        None,
    )
    .unwrap();
    let disc_val = serde_json::to_value(&disc_env).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server_account = account_id.clone();
    let server_entries = bundle.entries.clone();
    let server_grants = bundle.grants.clone();
    let server_list = verified_list.clone();

    let server_task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(stream).await.unwrap();

        // --- relay challenge/auth handshake -------------------------------------------------
        let Some(Ok(Message::Text(hello_raw))) = ws.next().await else {
            panic!("expected hello frame");
        };
        let hello: Value = serde_json::from_str(hello_raw.as_str()).unwrap();
        assert_eq!(hello["t"], "hello");
        let challenge = RelayAuthChallenge {
            nonce: b64u(&random_bytes::<32>()),
            relay: "relay.local.test".into(),
            at: 1_765_000_000_000,
        };
        ws.send(Message::Text(
            json!({
                "v": 0, "t": "challenge",
                "nonce": challenge.nonce, "relay": challenge.relay, "at": challenge.at,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let Some(Ok(Message::Text(auth_raw))) = ws.next().await else {
            panic!("expected auth frame");
        };
        let auth: Value = serde_json::from_str(auth_raw.as_str()).unwrap();
        let sig: [u8; 64] = from_b64u_fixed(auth["sig"].as_str().unwrap()).unwrap();
        let digest =
            relay_auth_digest(&server_account, &client_dev, &challenge, RelayAuthMode::Device)
                .unwrap();
        assert!(ed25519_verify(&client_sign_pk, &digest, &sig));
        ws.send(Message::Text(
            json!({
                "v": 0, "t": "welcome", "device": client_dev,
                "online": [machine_for_server.device],
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        for entry in &server_entries {
            ws.send(Message::Text(entry.to_string().into())).await.unwrap();
        }
        for grant in &server_grants {
            ws.send(Message::Text(grant.to_string().into())).await.unwrap();
        }
        ws.send(Message::Text(disc_val.to_string().into())).await.unwrap();

        // --- strict bosund-contract responder ----------------------------------------------
        // Single live thread: (thread id, thread key, next seq, prev hash).
        let mut thread_chain: Option<(String, [u8; 32], u64, [u8; 32])> = None;
        let mut resolved: HashSet<String> = HashSet::new();
        let mut sent_messages = 0usize;
        // A command that comes again gets its first answer, as from the daemon.
        let mut answered: HashMap<String, String> = HashMap::new();
        let mut ticket_rev = 0i64;

        while let Some(Ok(msg)) = ws.next().await {
            let Message::Text(text) = msg else { continue };
            let frame: Value = serde_json::from_str(text.as_str()).unwrap();
            if frame["t"] == "sub" && thread_chain.as_ref().is_some_and(|chain| frame["thread"] == chain.0.as_str()) {
                asked_with_key_srv.lock().unwrap().push(true);
            }
            if frame["t"] != "cmd" {
                continue;
            }
            let env: CommandEnvelope = serde_json::from_value(frame).unwrap();
            let body = open_signed_command(&env, &client_sign_pk, &machine_for_server)
                .expect("client cmd must verify & decrypt");
            if let Some(reply) = answered.get(&env.id) {
                ws.send(Message::Text(reply.clone().into())).await.unwrap();
                continue;
            }
            executed_ops_srv.lock().unwrap().push(body.clone());

            let op = body["op"].as_str().unwrap_or_default();
            let mut post_grants: Vec<Value> = Vec::new();
            let mut new_bodies: Vec<RecordBody> = Vec::new();
            let accepted = json!({
                "op": "command_result", "replyTo": env.id,
                "outcome": "accepted", "disposition": "applied",
            });
            let rejected = |reason: &str| {
                json!({
                    "op": "command_result", "replyTo": env.id,
                    "outcome": "rejected", "reason": reason,
                })
            };

            let reply_body = match op {
                "thread_create" => {
                    let tid = body["thread"].as_str().unwrap().to_owned();
                    let tnonce = body["nonce"].as_str().unwrap().to_owned();
                    let tkey = random_bytes::<32>();
                    let committed = commit_thread_key(
                        &server_account,
                        &tid,
                        &tnonce,
                        "k1",
                        tkey,
                        0,
                        &machine_for_server,
                    )
                    .unwrap();
                    post_grants =
                        build_thread_grant(&committed, &server_list, &machine_for_server).unwrap();
                    thread_chain = Some((tid, tkey, 1, genesis_hash()));

                    new_bodies.push(RecordBody {
                        item: "itm_thread".into(),
                        kind: "thread".into(),
                        run: None,
                        ts: 1_000,
                        status: "completed".into(),
                        data: json!({
                            "mode": "auto_edit", "runtime": "claude",
                            "title": "Live Interaction Thread",
                        }),
                        native: None,
                    });
                    for i in 0..HISTORY_NOTICES {
                        new_bodies.push(RecordBody {
                            item: format!("itm_hist_{i:03}"),
                            kind: "notice".into(),
                            run: None,
                            ts: 1_001 + i as i64,
                            status: "completed".into(),
                            data: json!({ "body": format!("history line {i:03}") }),
                            native: None,
                        });
                    }
                    new_bodies.push(RecordBody {
                        item: "itm_q_1".into(),
                        kind: "question".into(),
                        run: None,
                        ts: 2_000,
                        status: "waiting".into(),
                        data: json!({
                            "request": "qst_live_1",
                            "bind": "bind_q_1",
                            "questions": [{
                                "id": "cache_backend",
                                "header": "Cache",
                                "prompt": "Which cache backend?",
                                "multiSelect": false,
                                "allowOther": true,
                                "options": [
                                    { "label": "Local LRU" },
                                    { "label": "Redis" },
                                ],
                            }],
                        }),
                        native: None,
                    });
                    for n in 1..=2 {
                        new_bodies.push(RecordBody {
                            item: format!("itm_apr_{n}"),
                            kind: "approval_request".into(),
                            run: None,
                            ts: 2_000 + n,
                            status: "waiting".into(),
                            data: json!({
                                "request": format!("apr_live_{n}"),
                                "bind": format!("bind_apr_{n}"),
                                "type": "command",
                                "profile": if n == 1 { json!("agy_native_default") } else { Value::Null },
                                "tool": "Bash",
                                // Codex records a shell line as an object and argv as an array.
                                "command": if n == 1 {
                                    json!({ "shell": "make step-1 && make check" })
                                } else {
                                    json!(["make", "step-2"])
                                },
                                "cwd": "/repo/app",
                                "action": {
                                    "network": if n == 1 { Value::Null } else { json!({ "host": "example.test" }) },
                                },
                            }),
                            native: None,
                        });
                    }
                    accepted.clone()
                }
                "send" => {
                    sent_messages += 1;
                    let delivery = body["delivery"].as_str().unwrap_or("new").to_owned();
                    // The daemon mints the item id and echoes the message as a verified record.
                    new_bodies.push(RecordBody {
                        item: format!("itm_daemon_msg_{sent_messages}"),
                        kind: "user_message".into(),
                        run: None,
                        ts: 3_000 + sent_messages as i64,
                        status: "completed".into(),
                        data: json!({
                            "text": body["text"], "origin": "user", "delivery": delivery,
                        }),
                        native: None,
                    });
                    accepted.clone()
                }
                "answer" => {
                    let request = body["request"].as_str().unwrap_or_default().to_owned();
                    let valid = body["item"] == "itm_q_1"
                        && body["bind"] == "bind_q_1"
                        && body["origin"] == "user"
                        && body["answer"]["cache_backend"]["selected"] == json!(["Redis"]);
                    if request != "qst_live_1" || !valid {
                        rejected("invalid_answer")
                    } else if !resolved.insert(request) {
                        rejected("already_resolved")
                    } else {
                        accepted.clone()
                    }
                }
                "approve" => {
                    let request = body["request"].as_str().unwrap_or_default().to_owned();
                    let expected_bind = request.replace("apr_live_", "bind_apr_");
                    let profile = if request == "apr_live_1" { json!("agy_native_default") } else { Value::Null };
                    if body["bind"] != expected_bind.as_str() || body["profile"] != profile {
                        rejected("bind_mismatch")
                    } else if !resolved.insert(request) {
                        rejected("already_resolved")
                    } else {
                        accepted.clone()
                    }
                }
                "project_ticket_set" => {
                    ticket_rev += 1;
                    new_bodies.push(RecordBody {
                        item: body["ticket"].as_str().unwrap().to_owned(),
                        kind: "project_ticket".into(),
                        run: None,
                        ts: 4_000 + ticket_rev,
                        status: "completed".into(),
                        data: json!({
                            "id": body["ticket"], "rev": ticket_rev, "state": "open", "title": body["title"], "text": body["text"],
                            "by": "user", "createdAt": 4_000,
                        }),
                        native: None,
                    });
                    accepted.clone()
                }
                other => rejected(&format!("unsupported_op:{other}")),
            };

            let reply_id = format!("res_{}", b64u(&random_bytes::<12>()));
            let reply_env = build_signed_command(
                &machine_for_server,
                &client_dev,
                &client_box_pk,
                &reply_id,
                &reply_body,
            )
            .unwrap();
            let reply = serde_json::to_string(&reply_env).unwrap();
            answered.insert(env.id.clone(), reply.clone());
            ws.send(Message::Text(reply.into())).await.unwrap();
            if op == "thread_create" {
                // A busy relay passes the answer on before the key.
                let early = async {
                    while let Some(Ok(Message::Text(text))) = ws.next().await {
                        if serde_json::from_str::<Value>(text.as_str()).unwrap()["t"] == "sub" {
                            asked_with_key_srv.lock().unwrap().push(false);
                        }
                    }
                };
                let _ = tokio::time::timeout(Duration::from_millis(300), early).await;
            }
            for g in post_grants {
                ws.send(Message::Text(g.to_string().into())).await.unwrap();
            }
            if let Some((tid, tkey, next_seq, prev)) = thread_chain.as_mut() {
                for rb in &new_bodies {
                    let (rec_env, hash) = build_record(
                        tid,
                        0,
                        *next_seq,
                        prev,
                        rb,
                        "k1",
                        tkey,
                        &machine_for_server,
                        None,
                    )
                    .unwrap();
                    *prev = hash;
                    *next_seq += 1;
                    ws.send(Message::Text(
                        serde_json::to_value(&rec_env).unwrap().to_string().into(),
                    ))
                    .await
                    .unwrap();
                }
            }
        }
    });

    let live_dir = std::env::temp_dir().join(format!(
        "bosun-live-interaction-test-{}",
        b64u(&random_bytes::<8>())
    ));
    let live_creds = Arc::new(bosun_client_core::MemoryCredentialStore::new());
    let relay_url = format!("ws://{addr}/v0/ws");
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(live_dir.clone()),
        credentials: live_creds.clone(),
        relay_url: relay_url.clone(),
        account_id: Some(account_id.clone()),
        email: Some("desktop-live@bosun.test".into()),
        device_identity: Some(client_id.clone()),
        ..Default::default()
    })
    .unwrap();
    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: relay_url.clone(),
        })
        .await
        .unwrap();
    wait_until("verified discovery", || {
        let st = engine.state();
        st.connection_state == ConnectionState::Connected
            && st.machines.iter().any(|m| m.id == machine_id.device)
    })
    .await;

    let create = |runtime| {
        engine.dispatch(ClientAction::CreateThread(CreateThreadRequest {
            machine_id: machine_id.device.clone(),
            project_id: None,
            workspace_mode: WorkspaceMode::Scratch,
            base: None,
            worktree: None,
            runtime,
            model: None,
            permission_mode: PermissionMode::AutoEdit,
            title: Some("Live Interaction Thread".into()),
            initial_prompt: None,
            effort: None,
            role: None,
            home: None,
            successor: None,
            brief: None,
            ticket: None,
            tickets: vec![],
        }))
    };
    let refused = create(RuntimeId::Codex).await.unwrap_err().to_string();
    assert!(refused.starts_with("Codex 在 Live Interaction Mac 上现在不能用"), "{refused}");
    let created = create(RuntimeId::Claude).await.unwrap();
    let ActionOutcome::ThreadCreated { thread_id } = created else {
        panic!("expected ThreadCreated");
    };
    wait_until("a request for the thread", || !asked_with_key.lock().unwrap().is_empty()).await;
    assert!(asked_with_key.lock().unwrap().iter().all(|with_key| *with_key), "the relay refuses it without the key");
    wait_until("verified question + approval cards", || {
        engine.all_thread_details().get(&thread_id).is_some_and(|d| {
            d.timeline.iter().any(|it| {
                matches!(it, TimelineItemView::ApprovalRequest { request_id, .. } if request_id == "apr_live_2")
            })
        })
    })
    .await;

    // Approvals keep the whole command, where it runs, and whether it is all there is to approve.
    let approvals: Vec<_> = engine.all_thread_details()[&thread_id]
        .timeline
        .iter()
        .filter_map(|it| match it {
            TimelineItemView::ApprovalRequest {
                title,
                approval_type,
                command,
                command_complete,
                cwd,
                ..
            } => Some((
                title.clone(),
                approval_type.clone(),
                command.clone(),
                *command_complete,
                cwd.clone(),
            )),
            _ => None,
        })
        .collect();
    let approval = |text: &str, complete: bool| {
        (
            text.to_owned(),
            Some("command".to_owned()),
            Some(text.to_owned()),
            complete,
            Some("/repo/app".to_owned()),
        )
    };
    assert_eq!(
        approvals,
        vec![
            approval("make step-1 && make check", true),
            approval("make step-2", false),
        ]
    );

    // 1. SendMessage: exactly ONE user message — the daemon's verified record, never a local echo.
    engine
        .dispatch(ClientAction::SendMessage {
            thread_id: thread_id.clone(),
            text: "Ship the cache".into(),
            attachments: vec![],
        })
        .await
        .unwrap();
    wait_until("daemon user_message record", || {
        !user_messages(&engine, &thread_id).is_empty()
    })
    .await;
    assert_eq!(
        user_messages(&engine, &thread_id),
        vec![("itm_daemon_msg_1".to_owned(), "Ship the cache".to_owned())],
        "live send must show only the writer's verified user_message record"
    );
    assert!(
        !engine.all_thread_details()[&thread_id].is_running,
        "live send must not fabricate a running state without a verified `run` record"
    );

    // 2. QueueMessage: no client-minted queue bubble the daemon could never cancel or clear.
    engine
        .dispatch(ClientAction::QueueMessage {
            thread_id: thread_id.clone(),
            text: "Then add eviction tests".into(),
            attachments: vec![],
        })
        .await
        .unwrap();
    wait_until("queued user_message record", || {
        user_messages(&engine, &thread_id).len() == 2
    })
    .await;
    assert!(
        engine.all_thread_details()[&thread_id]
            .queued_messages
            .is_empty()
    );

    // 3. An attachment whose content never reached the engine is refused: nothing is sent.
    //    (The upload itself is covered by `live_attachment_upload.rs`.)
    let attachment = PendingAttachment {
        id: "att_1".into(),
        filename: "build.log".into(),
        mime_type: "text/plain".into(),
        byte_len: 5,
        preview: None,
        bytes: None,
    };
    for action in [
        ClientAction::SendMessage {
            thread_id: thread_id.clone(),
            text: "see log".into(),
            attachments: vec![attachment.clone()],
        },
        ClientAction::QueueMessage {
            thread_id: thread_id.clone(),
            text: "see log".into(),
            attachments: vec![attachment.clone()],
        },
    ] {
        let err = engine.dispatch(action).await.unwrap_err();
        assert!(
            matches!(&err, EngineError::AttachmentUpload { code, .. } if code == "missing_bytes"),
            "got {err:?}"
        );
    }

    // 4. AnswerQuestion: delivered as a signed `answer` command (option id mapped to its label).
    engine
        .dispatch(ClientAction::AnswerQuestion {
            thread_id: thread_id.clone(),
            request_id: "qst_live_1".into(),
            reply: QuestionReply::First {
                selected: vec!["opt_1".into()],
                freeform: None,
            },
        })
        .await
        .unwrap();
    assert!(
        engine.all_thread_details()[&thread_id].timeline.iter().any(|it| matches!(
            it,
            TimelineItemView::QuestionCard { request_id, answered: true, .. } if request_id == "qst_live_1"
        ))
    );

    // 5. DecideApprovalsBatch: ONE signed `approve` command per decision, each daemon-acked.
    let batch = engine
        .dispatch(ClientAction::DecideApprovalsBatch {
            thread_id: thread_id.clone(),
            decisions: vec![
                ("apr_live_1".into(), ApprovalDecision::AllowOnce),
                ("apr_live_2".into(), ApprovalDecision::Deny),
            ],
        })
        .await
        .unwrap();
    let ActionOutcome::ApprovalBatchSigned {
        count,
        decision_ids,
    } = batch
    else {
        panic!("expected ApprovalBatchSigned");
    };
    assert_eq!(count, 2);
    assert_eq!(decision_ids.len(), 2);
    let statuses: Vec<ApprovalStatus> = engine.all_thread_details()[&thread_id]
        .timeline
        .iter()
        .filter_map(|it| match it {
            TimelineItemView::ApprovalRequest { status, .. } => Some(*status),
            _ => None,
        })
        .collect();
    assert_eq!(
        statuses,
        vec![ApprovalStatus::ApprovedOnce, ApprovalStatus::Denied]
    );

    // Work written down for later, and what the person says about it, are the account's synced records.
    let ticket = "tkt_11111111-2222-4333-8444-555555555555".to_owned();
    let change = |change: TaskChange| ClientAction::ChangeTask { thread_id: thread_id.clone(), change };
    let title = |title: &str, rev: u64| change(TaskChange::SaveTicket { ticket: ticket.clone(), rev, title: title.into(), text: "why".into() });
    engine.dispatch(title("Export", 0)).await.unwrap();
    engine.dispatch(title("Export CSV", 1)).await.unwrap();
    engine.dispatch(change(TaskChange::TicketMark { ticket: ticket.clone(), done: true, group: Some(" v2 ".into()) })).await.unwrap();
    engine.dispatch(change(TaskChange::Group { name: Some("v2".into()) })).await.unwrap();
    engine.dispatch(change(TaskChange::WorkStatus { value: Some(WorkStatus::Done) })).await.unwrap();
    let shown = |engine: &ClientEngine| {
        let project = engine.state().threads.into_iter().find(|t| t.id == thread_id).unwrap().project;
        let ticket = project.tickets.first().cloned().unwrap_or_default();
        let field = |name: &str| project.task_fields.get(name).map(|f| f["value"].clone());
        (ticket["title"].clone(), ticket["rev"].clone(), field(&format!("ticketMark:{}", ticket["id"].as_str().unwrap_or_default())), field("group"), field("workStatus"))
    };
    let kept = (json!("Export CSV"), json!(2), Some(json!({ "done": true, "group": "v2" })), Some(json!("v2")), Some(json!("done")));
    wait_until("the ticket and its marks", || shown(&engine) == kept).await;

    // What is typed here is a field of this device, until it is taken back.
    let drafts = |engine: &ClientEngine| {
        let project = engine.state().threads.into_iter().find(|t| t.id == thread_id).unwrap().project;
        project.task_fields.iter().filter(|(name, _)| name.starts_with("draft:")).map(|(_, f)| f["value"]["text"].clone()).collect::<Vec<_>>()
    };
    engine.dispatch(change(TaskChange::Draft { text: Some("half a message".into()) })).await.unwrap();
    assert_eq!(drafts(&engine), [json!("half a message")]);
    engine.dispatch(change(TaskChange::Draft { text: None })).await.unwrap();
    assert!(drafts(&engine).is_empty());

    // The receipt shows a ticket at once; a restart needs its record.
    wait_until("the record of the ticket", || {
        engine.state().threads.iter().flat_map(|t| &t.project.tickets).any(|t| t["ts"] == 4_002)
    })
    .await;

    {
        let ops = executed_ops.lock().unwrap();
        let sends: Vec<&Value> = ops.iter().filter(|v| v["op"] == "send").collect();
        assert_eq!(sends.len(), 2, "attachment sends must never reach the wire: {sends:?}");
        assert_eq!(sends[0]["delivery"], "new");
        assert_eq!(sends[1]["delivery"], "queue");

        let answer = ops
            .iter()
            .find(|v| v["op"] == "answer")
            .expect("answer command must reach the daemon");
        assert_eq!(answer["thread"], thread_id.as_str());
        assert_eq!(answer["item"], "itm_q_1");
        assert_eq!(answer["request"], "qst_live_1");
        assert_eq!(answer["bind"], "bind_q_1");
        assert_eq!(answer["origin"], "user");
        assert_eq!(answer["answer"]["cache_backend"]["selected"], json!(["Redis"]));
        assert!(answer.get("decline").is_none());

        let approvals: Vec<&Value> = ops.iter().filter(|v| v["op"] == "approve").collect();
        assert_eq!(approvals.len(), 2, "every batch decision must be sent: {approvals:?}");
        assert_eq!(approvals[0]["request"], "apr_live_1");
        assert_eq!(approvals[0]["bind"], "bind_apr_1");
        assert_eq!(approvals[0]["decision"], "approve_once");
        // The machine refuses an approval that does not name the profile it asked about.
        assert_eq!(approvals[0]["profile"], "agy_native_default");
        assert_eq!(approvals[1]["request"], "apr_live_2");
        assert_eq!(approvals[1]["decision"], "decline");
        assert!(approvals[1].get("profile").is_none());
    }

    // 6. Cold restart: the FULL persisted timeline is restored (more than one 200-row page),
    //    with no fabricated/duplicated user messages.
    let live_items = engine.all_thread_details()[&thread_id].timeline.len();
    assert!(live_items > 200, "test needs a multi-page timeline, got {live_items}");
    server_task.abort();
    engine.disconnect_relay();
    drop(engine);

    let restored = support::reopened(|| LiveEngineConfig {
        data_dir: Some(live_dir.clone()),
        credentials: live_creds.clone(),
        relay_url: relay_url.clone(),
        account_id: Some(account_id.clone()),
        email: Some("desktop-live@bosun.test".into()),
        device_identity: Some(client_id.clone()),
        ..Default::default()
    })
    .await;
    assert_eq!(shown(&restored), kept);
    let restored_detail = restored.all_thread_details().remove(&thread_id).unwrap();
    assert_eq!(
        restored_detail.timeline.len(),
        live_items,
        "cold start must replay every persisted timeline item, not just the newest page"
    );
    assert!(restored_detail.timeline.iter().any(|it| matches!(
        it,
        TimelineItemView::Notice { text, .. } if text == "history line 000"
    )));
    assert_eq!(
        user_messages(&restored, &thread_id),
        vec![
            ("itm_daemon_msg_1".to_owned(), "Ship the cache".to_owned()),
            ("itm_daemon_msg_2".to_owned(), "Then add eviction tests".to_owned()),
        ]
    );
    drop(restored);
    let _ = std::fs::remove_dir_all(&live_dir);
}
