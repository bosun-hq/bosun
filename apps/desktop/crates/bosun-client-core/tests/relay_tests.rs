use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::{
    ActionOutcome, ApprovalDecision, QuestionAnswer, QuestionReply, AttentionKind, BackoffSchedule, ClientAction, ClientEngine, ConnectionState,
    CreateThreadRequest, SuccessorRequest, EngineError, LimitResume, ThreadFork, LiveEngineConfig, PlanDecision, PlanReviewStatus,
    RelayClient, RelayClientConfig, RelayEvent, RelayWireMessage, SubtaskStatus, TimelineItemView,
    build_signed_command, open_signed_command,
};
use bosun_crypto::{
    canonical_bytes,
    b64u, ed25519_verify, from_b64u_fixed, genesis_hash, random_bytes, sha256, thread_id_of,
};
use bosun_protocol::{
    CommandEnvelope, DeviceIdentity, DeviceList, DeviceRole, RecordBody, RelayAuthChallenge,
    RelayAuthMode, RuntimeId, WorkspaceMode, build_add_entry, build_discovery, build_record,
    build_thread_grant, commit_thread_key, create_device, create_local_identity_bundle,
    join_request, relay_auth_digest, PermissionMode,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

/// What the daemon offers on the card of a subtask that can run again.
fn retry_action() -> Value {
    json!({
        "v": 1, "orchestrationVersion": 1, "thread": "thr_parent", "task": "tsk_live_1", "from": "tsk_live_1.a1",
        "target": "dev_target", "project": "prj_web", "runtime": "codex", "model": "default", "modelSource": "default",
        "workspace": "shared", "base": null, "returns": null, "text": "DPl8qRmpjuqvmQqergYerDdQolwrBhOH6hfqg5PZ29E",
        "attachments": [], "refs": [], "dependencies": [], "peers": [], "includeResults": false,
    })
}

async fn accept_and_authenticate<S>(
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
    account_id: &str,
    client_dev: &str,
    client_sign_pk: &[u8; 32],
    online: &[String],
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let Some(Ok(Message::Text(hello_raw))) = ws.next().await else {
        panic!("Expected hello frame");
    };
    let hello: Value = serde_json::from_str(hello_raw.as_str()).unwrap();
    assert_eq!(hello["t"], "hello");
    assert_eq!(hello["account"], account_id);
    assert_eq!(hello["device"], client_dev);

    let challenge = RelayAuthChallenge {
        nonce: b64u(&random_bytes::<32>()),
        relay: "relay.local.test".into(),
        at: 1_765_000_000_000,
    };
    ws.send(Message::Text(
        json!({
            "v": 0,
            "t": "challenge",
            "nonce": challenge.nonce,
            "relay": challenge.relay,
            "at": challenge.at,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let Some(Ok(Message::Text(auth_raw))) = ws.next().await else {
        panic!("Expected auth frame");
    };
    let auth: Value = serde_json::from_str(auth_raw.as_str()).unwrap();
    assert_eq!(auth["t"], "auth");
    let sig_bytes: [u8; 64] = from_b64u_fixed(auth["sig"].as_str().unwrap()).unwrap();
    let digest = relay_auth_digest(account_id, client_dev, &challenge, RelayAuthMode::Device)
        .unwrap();
    assert!(
        ed25519_verify(client_sign_pk, &digest, &sig_bytes),
        "Relay Ed25519 challenge signature must verify"
    );

    ws.send(Message::Text(
        json!({
            "v": 0,
            "t": "welcome",
            "device": client_dev,
            "online": online,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
}

#[tokio::test]
async fn relay_client_handshake_auth_verification_and_signed_command_round_trip() {
    let account_id = "acc_test_relay_000000000000000";
    let client_id = create_device(DeviceRole::Client);
    let machine_id = create_device(DeviceRole::Machine);

    let client_sign_pk = client_id.sign_public;
    let expected_client_dev = client_id.device.clone();
    let machine_for_server = machine_id.clone();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server_task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(stream).await.unwrap();

        accept_and_authenticate(
            &mut ws,
            account_id,
            &expected_client_dev,
            &client_sign_pk,
            std::slice::from_ref(&machine_for_server.device),
        )
        .await;

        let Some(Ok(Message::Text(cmd_raw))) = ws.next().await else {
            panic!("Expected cmd frame");
        };
        let cmd_frame: Value = serde_json::from_str(cmd_raw.as_str()).unwrap();
        assert_eq!(cmd_frame["t"], "cmd");
        let env: CommandEnvelope = serde_json::from_value(cmd_frame).unwrap();
        let decrypted = open_signed_command(&env, &client_sign_pk, &machine_for_server)
            .expect("Target machine must verify & decrypt sealed command");
        assert_eq!(decrypted["op"], "send");
        assert_eq!(decrypted["text"], "hello encrypted relay");

        ws.send(Message::Text(
            json!({
                "v": 0,
                "t": "queued",
                "id": env.id,
                "duplicate": false,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    });

    let config = RelayClientConfig {
        relay_url: format!("ws://{addr}/v0/ws"),
        account_id: account_id.into(),
        identity: client_id.clone(),
        mode: RelayAuthMode::Device,
        dev_token: None,
        backoff: BackoffSchedule::default(),
        handshake_timeout: Duration::from_secs(5),
    };

    let (welcome_dev, online, handle, mut events) =
        RelayClient::connect_once(config).await.unwrap();
    assert_eq!(welcome_dev, client_id.device);
    assert_eq!(online, vec![machine_id.device.clone()]);

    let first_ev = events.recv().await.unwrap();
    assert!(matches!(first_ev, RelayEvent::Connected { .. }));

    let cmd_env = build_signed_command(
        &client_id,
        &machine_id.device,
        &machine_id.box_public,
        "cmd_relay_smoke_1",
        &json!({ "op": "send", "thread": "thr_1", "text": "hello encrypted relay" }),
    )
    .unwrap();
    handle.submit_command(&cmd_env).await.unwrap();

    let ack_ev = tokio::time::timeout(Duration::from_secs(3), events.recv())
        .await
        .unwrap()
        .unwrap();
    match ack_ev {
        RelayEvent::Message(RelayWireMessage::CmdAck { id, accepted, .. }) => {
            assert_eq!(id, "cmd_relay_smoke_1");
            assert!(accepted);
        }
        other => panic!("Expected CmdAck, got {other:?}"),
    }

    handle.close();
    server_task.await.unwrap();
}

#[tokio::test]
async fn live_client_engine_plan_review_auto_thread_and_subtask_controls_end_to_end() {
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
    let approved_plan_executions: Arc<Mutex<usize>> = Arc::new(Mutex::new(0));
    let approved_plan_executions_srv = Arc::clone(&approved_plan_executions);

    let disc_env = build_discovery(
        &account_id,
        &machine_id,
        1,
        "k1",
        &bundle.account_key_secret,
        &json!({
            "name": "MacBook Pro Live",
            "os": "macOS",
            "at": 1_765_000_000_500_i64,
            "runtimes": [
                {
                    "id": "claude",
                    "installed": true,
                    "login": "logged_in",
                    "healthy": true,
                    "version": "2.1.48",
                    "models": [{ "id": "claude-sonnet-4-6", "label": "Claude Sonnet 4.6", "default": true }]
                },
                {
                    "id": "codex",
                    "installed": true,
                    "login": "logged_in",
                    "healthy": true,
                    "version": "0.104.0",
                    "models": [{ "id": "gpt-5.3-codex", "label": "GPT-5.3 Codex", "default": true }]
                },
                {
                    "id": "agy",
                    "installed": true,
                    "login": "logged_in",
                    "healthy": true,
                    "version": "1.4.0",
                    "models": [{ "id": "gemini-3-pro", "label": "Gemini 3 Pro", "default": true }]
                }
            ],
            "projects": [],
            "permissionCaps": {
                "claude": { "cap": "auto_edit", "modes": ["read_only", "approval_required", "auto_edit"] },
                "codex": { "cap": "auto_edit", "modes": ["read_only", "approval_required", "auto_edit"] },
                "agy": { "cap": "auto_edit", "modes": ["approval_required", "auto_edit"] }
            },
            "machineSettings": {
                "taskPolicy": { "cap": "auto_edit", "localCap": "auto_edit" }
            }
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

    // Real loopback Relay + strict bosund-contract responder:
    // Delivers ONLY real signed/encrypted `dev`, `grant`, `disc`, `rec`, and `cmd` envelopes.
    let server_task = tokio::spawn(async move {
        // Connection 1: full live E2E lifecycle
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(stream).await.unwrap();

        accept_and_authenticate(
            &mut ws,
            &server_account,
            &client_dev,
            &client_sign_pk,
            std::slice::from_ref(&machine_for_server.device),
        )
        .await;

        for entry in &server_entries {
            ws.send(Message::Text(entry.to_string().into()))
                .await
                .unwrap();
        }
        for grant in &server_grants {
            ws.send(Message::Text(grant.to_string().into()))
                .await
                .unwrap();
        }
        ws.send(Message::Text(disc_val.to_string().into()))
            .await
            .unwrap();

        let mut resolved_requests: HashSet<String> = HashSet::new();
        let mut early: Option<Value> = None;
        let mut held_once = false;
        loop {
            let frame = match early.take() {
                Some(frame) => frame,
                None => match ws.next().await {
                    Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).unwrap(),
                    Some(Ok(_)) => continue,
                    _ => break,
                },
            };
            if frame["t"] != "cmd" {
                continue;
            }
            let env: CommandEnvelope = serde_json::from_value(frame).unwrap();
            let body = open_signed_command(&env, &client_sign_pk, &machine_for_server)
                .expect("client cmd must verify & decrypt");
            executed_ops_srv.lock().unwrap().push(body.clone());

            let op = body["op"].as_str().unwrap_or_default();
            let mut post_records: Vec<Value> = Vec::new();
            let mut post_grants: Vec<Value> = Vec::new();

            let reply_body = match op {
                "thread_create" => {
                    assert!(body["project"].is_null());
                    assert!(body.get("workspace").is_none());
                    assert!(body.get("text").is_none());
                    assert!(
                        body.get("ckpt").is_some(),
                        "live command must include verified DeviceList checkpoint"
                    );
                    if body["runtime"] == "agy" {
                        assert_eq!(body["mode"], "auto_edit");
                        assert_eq!(body["profile"], "agy_native_default");
                    } else {
                        assert_eq!(body["mode"], "auto_edit");
                        assert_eq!(body["runtime"], "claude");
                        assert!(body.get("profile").is_none());

                        // Issue real verified thread key grant + encrypted record chain for this thread!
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
                            build_thread_grant(&committed, &server_list, &machine_for_server)
                                .unwrap();

                        let mut prev = genesis_hash();
                        let bodies = vec![
                            RecordBody {
                                item: "itm_thread".into(),
                                kind: "thread".into(),
                                run: None,
                                ts: 1001,
                                status: "completed".into(),
                                data: json!({
                                    "mode": "approval_required",
                                    "runtime": "claude",
                                    "title": "Live Auto Plan Thread",
                                    "stages": "each"
                                }),
                                native: None,
                            },
                            RecordBody {
                                item: "itm_plan_rej".into(),
                                kind: "plan_review".into(),
                                run: None,
                                ts: 1002,
                                status: "waiting".into(),
                                data: json!({
                                    "request": "pln_rej_1",
                                    "bind": "bad_bind_reject_me",
                                    "planHash": "hash_rej_1",
                                    "title": "Rejected Plan",
                                    "markdown": "1. Step A\n2. Step B",
                                    "modes": ["read_only", "approval_required", "auto_edit"],
                                    "currentMode": "approval_required",
                                }),
                                native: None,
                            },
                            RecordBody {
                                item: "itm_plan_decl".into(),
                                kind: "plan_review".into(),
                                run: None,
                                ts: 1003,
                                status: "waiting".into(),
                                data: json!({
                                    "request": "pln_decl_1",
                                    "bind": "bind_decl_ok",
                                    "planHash": "hash_decl_1",
                                    "title": "Declined Plan",
                                    "markdown": "1. Use Redis",
                                    "modes": ["read_only", "approval_required", "auto_edit"],
                                    "currentMode": "approval_required",
                                }),
                                native: None,
                            },
                            RecordBody {
                                item: "itm_plan_ok".into(),
                                kind: "plan_review".into(),
                                run: None,
                                ts: 1004,
                                status: "waiting".into(),
                                data: json!({
                                    "request": "pln_ok_1",
                                    "bind": "bind_ok_1",
                                    "planHash": "hash_ok_1",
                                    "title": "Approved Plan",
                                    "markdown": "1. Original step",
                                    "modes": ["read_only", "approval_required", "auto_edit"],
                                    "currentMode": "approval_required",
                                    "decisions": [
                                        {
                                            "id": "cache_impl",
                                            "question": "Cache backend",
                                            "options": ["Local LRU", "Redis"],
                                            "recommended": "Local LRU"
                                        }
                                    ]
                                }),
                                native: None,
                            },
                            RecordBody {
                                item: "itm_tsk_1".into(),
                                kind: "task".into(),
                                run: None,
                                ts: 1005,
                                status: "running".into(),
                                data: json!({
                                    "task": "tsk_live_1",
                                    "attempt": "tsk_live_1.a1",
                                    "target": machine_for_server.device,
                                    "runtime": "codex",
                                    "mode": "auto_edit",
                                    "state": "waiting_input",
                                    "title": "Verify eviction ordering",
                                    "retry": { "used": 0, "limit": 3, "mode": "auto_edit", "action": retry_action() },
                                    "integration": { "state": "confirm", "level": "each", "head": "a".repeat(40), "target": "refs/heads/main" },
                                    "reviews": "tsk_0",
                                }),
                                native: None,
                            },
                            RecordBody {
                                item: "itm_run_1".into(),
                                kind: "run".into(),
                                run: Some("run_limited".into()),
                                ts: 1006,
                                status: "failed".into(),
                                data: json!({ "failure": {
                                    "class": "usage_limit",
                                    "retryable": true,
                                    "message": "resets 6pm",
                                    "account": "acct_1",
                                    "window": { "kind": "five_hour" },
                                    "resetAt": 9_000,
                                } }),
                                native: None,
                            },
                            RecordBody {
                                item: "itm_limit".into(),
                                kind: "limit".into(),
                                run: Some("run_limited".into()),
                                ts: 1007,
                                status: "waiting".into(),
                                data: json!({
                                    "pauseId": "pause_1",
                                    "account": "acct_1",
                                    "window": { "kind": "five_hour" },
                                    "resetAt": 9_000,
                                    "resumeAt": null,
                                    "autoResume": false,
                                    "postponed": 0,
                                }),
                                native: None,
                            },
                            RecordBody {
                                item: "itm_pr_snapshot".into(),
                                kind: "notice".into(),
                                run: None,
                                ts: 1008,
                                status: "completed".into(),
                                data: json!({
                                    "code": "pr_snapshot",
                                    "snapshot": { "url": "https://github.com/acme/app/pull/7", "state": "OPEN" },
                                }),
                                native: None,
                            },
                        ];
                        for (idx, rb) in bodies.iter().enumerate() {
                            let (rec_env, hash) = build_record(
                                &tid,
                                0,
                                (idx + 1) as u64,
                                &prev,
                                rb,
                                "k1",
                                &tkey,
                                &machine_for_server,
                                None,
                            )
                            .unwrap();
                            prev = hash;
                            post_records.push(serde_json::to_value(&rec_env).unwrap());
                        }
                    }
                    json!({
                        "op": "command_result",
                        "replyTo": env.id,
                        "outcome": "accepted",
                        "disposition": "applied",
                    })
                }
                "send" => {
                    assert_eq!(body["delivery"], "new");
                    json!({
                        "op": "command_result",
                        "replyTo": env.id,
                        "outcome": "accepted",
                        "disposition": "applied",
                    })
                }
                "approve" => {
                    let req_id = body["request"].as_str().unwrap().to_owned();
                    let bind = body["bind"].as_str().unwrap_or_default();
                    if resolved_requests.contains(&req_id) {
                        json!({
                            "op": "command_result",
                            "replyTo": env.id,
                            "outcome": "rejected",
                            "reason": "already_resolved",
                        })
                    } else if bind == "bad_bind_reject_me" {
                        json!({
                            "op": "command_result",
                            "replyTo": env.id,
                            "outcome": "rejected",
                            "reason": "bind_mismatch",
                        })
                    } else {
                        resolved_requests.insert(req_id);
                        if body["decision"] == "approve_once" {
                            *approved_plan_executions_srv.lock().unwrap() += 1;
                        }
                        json!({
                            "op": "command_result",
                            "replyTo": env.id,
                            "outcome": "accepted",
                            "disposition": "applied",
                        })
                    }
                }
                "task_send" => {
                    assert!(body.get("taskId").and_then(Value::as_str).is_some());
                    assert!(body.get("text").and_then(Value::as_str).is_some());
                    json!({
                        "op": "command_result",
                        "replyTo": env.id,
                        "outcome": "accepted",
                        "disposition": "applied",
                    })
                }
                "task_cancel" => {
                    assert_eq!(body["origin"], "user");
                    assert!(body.get("task").and_then(Value::as_str).is_some());
                    assert!(body.get("attempt").and_then(Value::as_str).is_some());
                    json!({
                        "op": "command_result",
                        "replyTo": env.id,
                        "outcome": "accepted",
                        "disposition": "applied",
                    })
                }
                "task_retry" => {
                    assert_eq!(body["origin"], "user");
                    // The daemon compares this with the action that it put on the card.
                    let action = canonical_bytes(&retry_action()).unwrap();
                    assert_eq!(body["action"], b64u(&sha256(&action)));
                    assert_eq!(body["mode"], "auto_edit");
                    json!({
                        "op": "command_result",
                        "replyTo": env.id,
                        "outcome": "accepted",
                        "disposition": "applied",
                    })
                }
                "task_handoff_preview" => json!({
                    "op": "command_result",
                    "replyTo": env.id,
                    "outcome": "accepted",
                    "disposition": "applied",
                    "handoff": { "fromAttempt": body["attempt"], "text": "what goes along" },
                }),
                "thread_fork" => {
                    assert_eq!((&body["item"], &body["mode"], &body["workspace"]), (&json!("itm_a"), &json!("read_only"), &json!("shared")));
                    assert_eq!((&body["method"], &body["expectedRuntimeEpoch"]), (&json!("context"), &json!(0)));
                    json!({ "op": "command_result", "replyTo": env.id, "outcome": "accepted", "disposition": "applied" })
                }
                "task_integrate" => {
                    assert_eq!((&body["head"], &body["target"]), (&json!("a".repeat(40)), &json!("refs/heads/main")));
                    assert!(body.get("reason").is_none(), "a merge has no reason, and the daemon takes no other key");
                    json!({ "op": "command_result", "replyTo": env.id, "outcome": "accepted", "disposition": "applied" })
                }
                "task_stages_set" => {
                    let fields: Vec<&str> = body.as_object().unwrap().keys().map(String::as_str).collect();
                    assert_eq!(fields, ["ckpt", "level", "op", "origin", "thread"]);
                    json!({ "op": "command_result", "replyTo": env.id, "outcome": "accepted", "disposition": "applied" })
                }
                "task_reopen" => {
                    assert_eq!(body["chain"], "chain_1");
                    json!({ "op": "command_result", "replyTo": env.id, "outcome": "accepted", "disposition": "applied" })
                }
                "github.preview" => json!({
                    "op": "command_result",
                    "replyTo": env.id,
                    "outcome": "accepted",
                    "thread": body["thread"],
                    "githubPreview": { "number": body["number"] },
                }),
                "github.previewPage" => json!({
                    "op": "command_result",
                    "replyTo": env.id,
                    "outcome": "rejected",
                    "reason": "rate_limited",
                    "retryAt": 9_000,
                }),
                "limit_resume" => {
                    assert_eq!(body["origin"], "user");
                    assert_eq!((&body["pauseId"], &body["run"]), (&json!("pause_1"), &json!("run_limited")));
                    json!({
                        "op": "command_result",
                        "replyTo": env.id,
                        "outcome": "accepted",
                        "disposition": if body["now"] == true { "dispatched" } else { "applied" },
                    })
                }
                other => json!({
                    "op": "command_result",
                    "replyTo": env.id,
                    "outcome": "rejected",
                    "reason": format!("unsupported_op:{other}"),
                }),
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
            // The first message must not wait for the answer about its thread.
            if op == "thread_create" && body["runtime"] == "claude" && !held_once {
                held_once = true;
                let next = async {
                    loop {
                        let Some(Ok(Message::Text(text))) = ws.next().await else { continue };
                        let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                        if frame["t"] == "cmd" {
                            return frame;
                        }
                    }
                };
                early = Some(
                    tokio::time::timeout(Duration::from_secs(5), next)
                        .await
                        .expect("the message comes before the thread is confirmed"),
                );
            }
            ws.send(Message::Text(
                serde_json::to_string(&reply_env).unwrap().into(),
            ))
            .await
            .unwrap();

            for g in post_grants {
                ws.send(Message::Text(g.to_string().into())).await.unwrap();
            }
            for r in post_records {
                ws.send(Message::Text(r.to_string().into())).await.unwrap();
            }
        }
    });

    // Boot REAL ClientEngine::new_live with SQLCipher store (ZERO plaintext injection!).
    let live_dir = std::env::temp_dir().join(format!(
        "bosun-live-e2e-test-{}",
        b64u(&random_bytes::<8>())
    ));
    let live_creds = Arc::new(bosun_client_core::MemoryCredentialStore::new());
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(live_dir.clone()),
        credentials: live_creds.clone(),
        relay_url: format!("ws://{addr}/v0/ws"),
        account_id: Some(account_id.clone()),
        email: Some("desktop-e2e@bosun.test".into()),
        device_identity: Some(client_id.clone()),
        ..Default::default()
    })
    .unwrap();

    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: format!("ws://{addr}/v0/ws"),
        })
        .await
        .unwrap();

    // Wait until connected AND real verified `disc` populated the machine inventory!
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let st = engine.state();
            if st.connection_state == ConnectionState::Connected
                && st
                    .machines
                    .iter()
                    .any(|m| m.id == machine_id.device && m.name == "MacBook Pro Live")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("live ClientEngine must connect and verify Discovery over Relay");

    // 1. Auto thread creation (`thread_create` + follow-up `send`), both requiring real command_result acks!
    let created = engine
        .dispatch(ClientAction::CreateThread(CreateThreadRequest {
            machine_id: machine_id.device.clone(),
            project_id: None,
            workspace_mode: WorkspaceMode::Scratch,
            base: None,
            worktree: None,
            runtime: RuntimeId::Claude,
            model: None,
            permission_mode: PermissionMode::AutoEdit,
            title: Some("Live Auto Plan Thread".into()),
            initial_prompt: Some("Draft plan for local cache".into()),
            effort: None,
            role: None,
            home: None,
            successor: None,
            brief: None,
            ticket: None,
            tickets: vec![],
        }))
        .await
        .unwrap();
    let ActionOutcome::ThreadCreated { thread_id } = created else {
        panic!("expected ThreadCreated");
    };

    // Wait until verified encrypted `grant` + `rec` envelopes arrive over the wire and project plans & subtask!
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let details = engine.all_thread_details();
            let has_plans = details
                .get(&thread_id)
                .map(|d| {
                    d.summary.permission_mode == PermissionMode::ApprovalRequired
                        && d.timeline.iter().any(|it| {
                            matches!(it, TimelineItemView::PlanReview { request_id, .. } if request_id == "pln_ok_1")
                        })
                })
                .unwrap_or(false);
            let has_task = engine.state().subtasks.iter().any(|s| s.id == "tsk_live_1");
            if has_plans && has_task {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("verified plan_review and task records must arrive via real Relay path");

    // 2a. Plan #1 bind_mismatch rejection -> MUST return CommandRejected and NOT change mode!
    let rej_err = engine
        .dispatch(ClientAction::DecidePlan {
            thread_id: thread_id.clone(),
            request_id: "pln_rej_1".into(),
            decision: PlanDecision::Approve,
            mode: Some(PermissionMode::AutoEdit),
            feedback: None,
            steps: Some(vec!["Edited step A".into()]),
            decisions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(rej_err, EngineError::CommandRejected(ref r) if r == "bind_mismatch"));
    assert_eq!(
        engine.all_thread_details()[&thread_id].summary.permission_mode,
        PermissionMode::ApprovalRequired,
        "rejected plan approval MUST NOT mutate thread mode"
    );

    // 2b. Over-ceiling full_access request on pending plan -> rejected locally, zero mode change!
    let cap_err = engine
        .dispatch(ClientAction::DecidePlan {
            thread_id: thread_id.clone(),
            request_id: "pln_rej_1".into(),
            decision: PlanDecision::Approve,
            mode: Some(PermissionMode::FullAccess),
            feedback: None,
            steps: None,
            decisions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(cap_err, EngineError::CommandRejected(ref r) if r == "choice_not_offered"));
    assert_eq!(
        engine.all_thread_details()[&thread_id].summary.permission_mode,
        PermissionMode::ApprovalRequired
    );

    // 2c. Plan #2 decline with feedback -> accepted, feedback delivered, mode UNCHANGED!
    engine
        .dispatch(ClientAction::DecidePlan {
            thread_id: thread_id.clone(),
            request_id: "pln_decl_1".into(),
            decision: PlanDecision::RequestChanges,
            mode: Some(PermissionMode::AutoEdit),
            feedback: Some("Use local LRU first".into()),
            steps: None,
            decisions: None,
        })
        .await
        .unwrap();
    assert_eq!(
        engine.all_thread_details()[&thread_id].summary.permission_mode,
        PermissionMode::ApprovalRequired,
        "declining a plan MUST NOT change thread mode"
    );

    // 2d. Plan #3 approve with edited steps + decision choices + AutoEdit -> mode updates, executes ONCE!
    let mut chosen = BTreeMap::new();
    chosen.insert("cache_impl".into(), "Local LRU".into());
    engine
        .dispatch(ClientAction::DecidePlan {
            thread_id: thread_id.clone(),
            request_id: "pln_ok_1".into(),
            decision: PlanDecision::Approve,
            mode: Some(PermissionMode::AutoEdit),
            feedback: Some("Ship cleanly".into()),
            steps: Some(vec!["Add bounded LRU".into(), "Add eviction tests".into()]),
            decisions: Some(chosen.clone()),
        })
        .await
        .unwrap();
    assert_eq!(
        engine.all_thread_details()[&thread_id].summary.permission_mode,
        PermissionMode::AutoEdit
    );
    assert_eq!(*approved_plan_executions.lock().unwrap(), 1);
    assert!(engine.all_thread_details()[&thread_id].timeline.iter().any(|it| matches!(
        it,
        TimelineItemView::PlanReview {
            request_id,
            status: PlanReviewStatus::Approved,
            steps,
            decisions,
            chosen_mode: Some(PermissionMode::AutoEdit),
            ..
        } if request_id == "pln_ok_1"
            && steps == &vec!["Add bounded LRU".to_owned(), "Add eviction tests".to_owned()]
            && decisions.first().and_then(|d| d.chosen.as_deref()) == Some("Local LRU")
    )));

    // Replay MUST fail with already_resolved and NOT execute a second time!
    let replay_err = engine
        .dispatch(ClientAction::DecidePlan {
            thread_id: thread_id.clone(),
            request_id: "pln_ok_1".into(),
            decision: PlanDecision::Approve,
            mode: Some(PermissionMode::AutoEdit),
            feedback: None,
            steps: Some(vec!["Add bounded LRU".into()]),
            decisions: Some(chosen),
        })
        .await
        .unwrap_err();
    assert!(matches!(replay_err, EngineError::CommandRejected(ref r) if r == "already_resolved"));
    assert_eq!(*approved_plan_executions.lock().unwrap(), 1);

    // 3. Live subtask controls: ReplySubtask (`task_send`), CancelSubtask (`task_cancel`), RetrySubtask (`task_retry`)
    engine
        .dispatch(ClientAction::ReplySubtask {
            thread_id: thread_id.clone(),
            subtask_id: "tsk_live_1".into(),
            text: "Use strict LRU eviction".into(),
            question: None,
        })
        .await
        .unwrap();
    engine
        .dispatch(ClientAction::CancelSubtask {
            thread_id: thread_id.clone(),
            subtask_id: "tsk_live_1".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        engine.state().subtasks.iter().find(|s| s.id == "tsk_live_1").unwrap().status,
        SubtaskStatus::Cancelled
    );
    engine
        .dispatch(ClientAction::RetrySubtask {
            thread_id: thread_id.clone(),
            subtask_id: "tsk_live_1".into(),
        })
        .await
        .unwrap();
    let retried = engine
        .state()
        .subtasks
        .into_iter()
        .find(|s| s.id == "tsk_live_1")
        .unwrap();
    assert_eq!(retried.status, SubtaskStatus::Running);
    assert_eq!(retried.attempt, 2);

    // 3. A move of the subtask goes to the parent's machine as the page wrote it.
    let about = json!({ "thread": thread_id.clone(), "task": "tsk_live_1", "attempt": "tsk_live_1.a2", "origin": "user" });
    let moves = [
        json!({ "op": "task_handoff_preview" }),
        json!({ "op": "task_cancel", "abandon": { "target": "dev_gone" } }),
        json!({ "op": "task_reopen", "chain": "chain_1" }),
        json!({ "op": "task_integrate", "action": "merge", "head": "a".repeat(40), "target": "refs/heads/main" }),
    ]
    .map(|mut command| {
        command.as_object_mut().unwrap().extend(about.as_object().unwrap().clone());
        command
    });
    let mut previews = Vec::new();
    for command in &moves {
        let action = ClientAction::MoveSubtask(serde_json::from_value(command.clone()).unwrap());
        let ActionOutcome::SubtaskMoved { handoff } = engine.dispatch(action).await.unwrap() else { panic!("a move") };
        previews.push(handoff);
    }
    assert_eq!((&previews[0]["text"], &previews[1]), (&json!("what goes along"), &Value::Null));

    let level = json!({ "op": "task_stages_set", "thread": thread_id.clone(), "level": "auto", "origin": "user" });
    engine.dispatch(ClientAction::MoveSubtask(serde_json::from_value(level).unwrap())).await.unwrap();
    let state = engine.state();
    assert_eq!(state.threads.iter().find(|t| t.id == thread_id).unwrap().project.stages.as_deref(), Some("each"));
    let offers = state.subtasks.iter().find(|s| s.id == "tsk_live_1").unwrap().offers.clone().unwrap();
    assert_eq!((&offers["integration"]["state"], &offers["reviews"]), (&json!("confirm"), &json!("tsk_0")));

    // 3a. A usage limit pauses the thread, and the answer names that pause.
    let thread = engine.state().threads.into_iter().find(|t| t.id == thread_id).unwrap();
    let limit = thread.project.limit.expect("the pause is part of the thread");
    assert_eq!((&limit["status"], &limit["data"]["pauseId"]), (&json!("waiting"), &json!("pause_1")));
    let detail = engine.all_thread_details().remove(&thread_id).unwrap();
    assert!(
        detail.timeline.iter().any(|item| matches!(
            item,
            TimelineItemView::Notice { id, .. } if id == "itm_run_1:limit" || id == "run_limited:limit"
        )),
        "the run says why it stopped"
    );
    let answer = |now: bool| LimitResume {
        machine_id: machine_id.device.clone(),
        thread: thread_id.clone(),
        pause_id: "pause_1".into(),
        run: Some("run_limited".into()),
        attempt: None,
        enabled: true,
        now: now.then_some(true),
        end: None,
    };
    for now in [false, true] {
        let outcome = engine.dispatch(ClientAction::ResumeLimit(answer(now))).await.unwrap();
        assert!(matches!(outcome, ActionOutcome::LimitResumed { goes_on } if goes_on == now), "{outcome:?}");
    }

    // 3b. The pull request of its branch belongs to the thread too, and its machine reads it from GitHub.
    let thread = engine.state().threads.into_iter().find(|t| t.id == thread_id).unwrap();
    let pull_request = thread.project.pull_request.expect("the pull request is part of the thread");
    assert_eq!((&pull_request["data"]["snapshot"]["state"], &pull_request["ts"]), (&json!("OPEN"), &json!(1008)));
    let ask = |op: &str, thread: &str| {
        let command = json!({ "op": op, "thread": thread, "kind": "pr", "repo": "acme/app", "number": 7 });
        engine.dispatch(ClientAction::GitHubCommand { thread_id: thread_id.clone(), command })
    };
    let ActionOutcome::MachineAnswer(answer) = ask("github.preview", &thread_id).await.unwrap() else { panic!("an answer") };
    assert_eq!(answer["githubPreview"], json!({ "number": 7 }));
    let refused = ask("github.previewPage", &thread_id).await.unwrap_err();
    assert!(
        matches!(&refused, EngineError::CommandRefused { code, retry_at: Some(9_000), detail: None } if code == "rate_limited"),
        "{refused:?}"
    );
    for (op, thread) in [("thread_delete", thread_id.as_str()), ("pr.merge", "thr_other")] {
        assert!(matches!(ask(op, thread).await, Err(EngineError::InvalidInput(_))), "{op} of {thread} is not sent");
    }

    // 3c. A fork of the thread is there before its first record, on the same machine and in the mode that was asked for.
    let fork = ThreadFork {
        thread: thread_id.clone(),
        item: "itm_a".into(),
        nonce: "B".repeat(22),
        mode: PermissionMode::ReadOnly,
        workspace: "shared".into(),
    };
    let ActionOutcome::ThreadCreated { thread_id: forked } = engine.dispatch(ClientAction::ForkThread(fork)).await.unwrap() else {
        panic!("a thread")
    };
    let forked = engine.all_thread_details().remove(&forked).unwrap().summary;
    assert_eq!((forked.title.as_str(), &forked.machine_id, forked.permission_mode), ("新会话", &machine_id.device, PermissionMode::ReadOnly));

    // 4. Antigravity (agy) thread creation keeps the chosen mode and sends its profile
    let agy_created = engine
        .dispatch(ClientAction::CreateThread(CreateThreadRequest {
            machine_id: machine_id.device.clone(),
            project_id: None,
            workspace_mode: WorkspaceMode::Scratch,
            base: None,
            worktree: None,
            runtime: RuntimeId::Agy,
            model: None,
            permission_mode: PermissionMode::AutoEdit,
            title: Some("Agy Profile Thread".into()),
            initial_prompt: None,
            effort: None,
            role: None,
            home: None,
            successor: Some(SuccessorRequest {
                nonce: "A".repeat(22),
                continues: json!({ "thread": "thr_old", "history": "User:\nhi" }),
                expires_at: 1_900_000_000_000,
                context: None,
            }),
            brief: None,
            ticket: None,
            tickets: vec![],
        }))
        .await
        .unwrap();
    let ActionOutcome::ThreadCreated {
        thread_id: agy_tid,
    } = agy_created
    else {
        panic!("expected ThreadCreated for agy");
    };
    assert_eq!(
        engine.all_thread_details()[&agy_tid].summary.permission_mode,
        PermissionMode::AutoEdit
    );

    // 5. Offline failure after dropping the live relay MUST NOT leave a ghost command in SQLCipher outbox!
    server_task.abort();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if engine.state().connection_state != ConnectionState::Connected {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("engine should observe relay disconnect");

    let offline_err = engine
        .dispatch(ClientAction::SendMessage {
            thread_id: thread_id.clone(),
            text: "Must fail cleanly when offline".into(),
            attachments: vec![],
        })
        .await
        .unwrap_err();
    assert!(matches!(offline_err, EngineError::Relay(_)));
    engine.disconnect_relay();
    drop(engine);
    tokio::time::sleep(Duration::from_millis(50)).await;

    let verify_store =
        bosun_client_core::LocalStore::open(&live_dir, live_creds.as_ref()).unwrap();
    assert!(
        verify_store.pending_commands(64).unwrap().is_empty(),
        "offline send failure must leave 0 pending commands in SQLCipher outbox"
    );
    drop(verify_store);
    let _ = std::fs::remove_dir_all(&live_dir);

    // Verify exact decrypted wire operations observed on the daemon side
    let ops = executed_ops.lock().unwrap();
    let op_names: Vec<&str> = ops.iter().filter_map(|v| v["op"].as_str()).collect();
    assert!(op_names.contains(&"thread_create"));
    assert!(op_names.contains(&"send"));
    assert!(op_names.contains(&"approve"));
    assert!(op_names.contains(&"task_send"));
    assert!(op_names.contains(&"task_cancel"));
    assert!(op_names.contains(&"task_retry"));
    for command in &moves {
        let sent = ops.iter().rfind(|v| v["op"] == command["op"]).expect("the move");
        assert!(command.as_object().unwrap().iter().all(|(key, value)| &sent[key] == value), "{sent}");
    }
    assert!(
        !op_names.contains(&"plan_review") && !op_names.contains(&"subtask_reply"),
        "legacy broken ops must never be sent on the wire: {op_names:?}"
    );
    let agy_cmd = ops
        .iter()
        .find(|v| v["op"] == "thread_create" && v["runtime"] == "agy")
        .expect("agy thread_create command");
    assert_eq!(agy_cmd["mode"], "auto_edit");
    assert_eq!(agy_cmd["profile"], "agy_native_default");
    // The ID was chosen before, because the old machine had to name it.
    assert_eq!(agy_cmd["nonce"], "A".repeat(22));
    assert_eq!(agy_cmd["continues"], json!({ "thread": "thr_old", "history": "User:\nhi" }));
    assert_eq!(agy_cmd["expiresAt"], json!(1_900_000_000_000_u64));
    let approved_cmd = ops
        .iter()
        .find(|v| v["op"] == "approve" && v["request"] == "pln_ok_1")
        .expect("approved plan command");
    assert_eq!(approved_cmd["planHash"], "hash_ok_1");
    assert_eq!(approved_cmd["bind"], "bind_ok_1");
    assert_eq!(approved_cmd["mode"], "auto_edit");
    assert_eq!(
        approved_cmd["planSteps"],
        json!(["Add bounded LRU", "Add eviction tests"])
    );
    assert_eq!(approved_cmd["planDecisions"]["cache_impl"], "Local LRU");
    assert_eq!(approved_cmd["feedback"], "Ship cleanly");

    let declined_cmd = ops
        .iter()
        .find(|v| v["op"] == "approve" && v["request"] == "pln_decl_1")
        .expect("declined plan command");
    assert_eq!(declined_cmd["decision"], "decline");
    assert_eq!(declined_cmd["feedback"], "Use local LRU first");
    assert!(declined_cmd.get("mode").is_none());
}

/// End-to-end verified desktop receive-path test over a local Relay WebSocket with ZERO
/// plaintext injection into `ClientEngine`.
///
/// Proves:
/// 1. Out-of-order `grants` + `disc` arriving before `devs` buffer safely and drain once
///    `DeviceList` verifies; unsigned `dev`, unlisted rogue `disc`, non-writer `rec`,
///    tampered-signature `rec`, and broken-chain `rec` are strictly rejected.
/// 2. Verified `Discovery` projects real machine name, runtimes, projects, and runtime/machine
///    `permissionCaps` (`claude.cap = "approval_required"`, `codex.cap = "auto_edit"`).
/// 3. Verified `Record` envelopes project incoming `thread`, `plan_review` (strictly clamped to
///    machine/runtime permission cap), and `task` (`SubtaskView` + `SubtaskCard` + `AttentionItem`
///    with real machine name and online state).
/// 4. Over-cap Plan approval is rejected locally; valid Plan confirmation sends signed `op: "approve"`
///    with verified `ckpt`, receives real signed `command_result` ack + encrypted resolved
///    `plan_review` and completed `task` records.
/// 5. Dropping the Relay socket triggers automatic reconnect; replaying ALL `devs`, `grants`,
///    `disc`, and overlapping `rec` envelopes from `seq = 1..=5` produces ZERO duplicate machines,
///    projects, threads, Plan cards, or Subtask cards while preserving resolved state.
#[tokio::test]
async fn live_verified_receive_path_plan_subtask_cap_and_reconnect_dedup() {
    let client_id = create_device(DeviceRole::Client);
    let machine_id = create_device(DeviceRole::Machine);
    let other_machine = create_device(DeviceRole::Machine);
    let rogue_machine = create_device(DeviceRole::Machine);

    let bundle =
        create_local_identity_bundle(&machine_id, Some(client_id.clone()), 1_765_000_000_000)
            .unwrap();
    let account_id = bundle.account.clone();
    let mut verified_list = DeviceList::new(&account_id).unwrap();
    for entry in &bundle.entries {
        verified_list.append(entry).unwrap();
    }
    // Add a second authorized machine to DeviceList (active, but NOT the writer of `thr_remote`).
    let e5_other_machine = build_add_entry(
        &verified_list,
        &client_id.device,
        &client_id.sign_seed,
        &join_request(&other_machine, &account_id),
        1_765_000_000_010,
    )
    .unwrap();
    verified_list.append(&e5_other_machine).unwrap();

    let mut all_dev_entries = bundle.entries.clone();
    all_dev_entries.push(e5_other_machine);

    // Prepare verified Discovery for `machine_id` with tightened `claude` cap = `approval_required`
    // and `codex` cap = `auto_edit`.
    let disc_env = build_discovery(
        &account_id,
        &machine_id,
        1,
        "k1",
        &bundle.account_key_secret,
        &json!({
            "name": "Studio Mac M4",
            "os": "macOS",
            "at": 1_765_000_001_000_i64,
            "runtimes": [
                {
                    "id": "claude",
                    "installed": true,
                    "login": "logged_in",
                    "healthy": true,
                    "version": "2.1.48",
                    "models": [{ "id": "claude-sonnet-4-6", "label": "Claude Sonnet 4.6", "default": true }]
                },
                {
                    "id": "codex",
                    "installed": true,
                    "login": "logged_in",
                    "healthy": true,
                    "version": "0.104.0",
                    "models": [{ "id": "gpt-5.3-codex", "label": "GPT-5.3 Codex", "default": true }]
                },
                { "id": "agy", "installed": true, "login": "logged_in", "healthy": true, "version": "1.6.4" }
            ],
            "projects": [
                { "id": "prj_bosun", "name": "bosun", "path": "/Users/dev/bosun", "branch": "main" }
            ],
            "permissionCaps": {
                "claude": { "cap": "approval_required", "modes": ["read_only", "approval_required"] },
                "codex": { "cap": "auto_edit", "modes": ["read_only", "approval_required", "auto_edit"] },
                "agy": { "cap": "auto_edit", "modes": ["approval_required", "auto_edit"] }
            },
            "machineSettings": {
                "taskPolicy": { "cap": "auto_edit", "localCap": "auto_edit" }
            }
        }),
        None,
    )
    .unwrap();
    let disc_val = serde_json::to_value(&disc_env).unwrap();

    // Attack #1: Rogue machine NOT in DeviceList emits an encrypted discovery with the account key.
    let rogue_disc_env = build_discovery(
        &account_id,
        &rogue_machine,
        1,
        "k1",
        &bundle.account_key_secret,
        &json!({
            "name": "Rogue Spoofed Box",
            "os": "Linux",
            "at": 1_765_000_001_050_i64,
            "runtimes": [],
            "projects": [],
            "permissionCaps": {
                "claude": { "cap": "full_access", "modes": ["full_access"] }
            }
        }),
        None,
    )
    .unwrap();
    let rogue_disc_val = serde_json::to_value(&rogue_disc_env).unwrap();

    // Create a remote daemon-authored thread with real committed thread key + grants.
    let tnonce = b64u(&random_bytes::<16>());
    let remote_thread_id = thread_id_of(&account_id, &machine_id.device, &tnonce).unwrap();
    let thread_key = random_bytes::<32>();
    let committed_tk = commit_thread_key(
        &account_id,
        &remote_thread_id,
        &tnonce,
        "k1",
        thread_key,
        0,
        &machine_id,
    )
    .unwrap();
    let thread_grants = build_thread_grant(&committed_tk, &verified_list, &machine_id).unwrap();

    // Build real hash-chained encrypted records (seq 1..=3 initial, seq 4..=5 post-approval).
    let plan_md = "1. Enforce machine permission cap\n2. Deduplicate replayed cards";
    let plan_hash = b64u(&sha256(plan_md.as_bytes()));

    let (rec1_env, hash1) = build_record(
        &remote_thread_id,
        0,
        1,
        &genesis_hash(),
        &RecordBody {
            item: "itm_remote_thr".into(),
            kind: "thread".into(),
            run: None,
            ts: 1_765_000_002_000,
            status: "completed".into(),
            data: json!({
                "title": "Remote Plan & Subtask Thread",
                "runtime": "claude",
                "mode": "auto_edit",
                "model": "claude-sonnet-4-6",
                "project": { "id": "prj_bosun", "name": "bosun" }
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();

    // Attack #2: Active machine `other_machine` (in DeviceList, NOT thread writer) signs a spoofed plan record!
    let (spoofed_writer_rec, _) = build_record(
        &remote_thread_id,
        0,
        2,
        &hash1,
        &RecordBody {
            item: "itm_spoof_writer".into(),
            kind: "plan_review".into(),
            run: None,
            ts: 1_765_000_002_050,
            status: "waiting".into(),
            data: json!({
                "request": "pln_spoofed_writer",
                "bind": "bind_spoof",
                "planHash": "hash_spoof",
                "title": "Spoofed Non-Writer Plan",
                "markdown": "1. Steal keys",
                "modes": ["full_access"],
                "currentMode": "full_access",
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &other_machine,
        None,
    )
    .unwrap();

    // Attack #3: Real writer's record at seq 2 with broken `prev` hash (must be rejected!).
    let (broken_chain_rec, _) = build_record(
        &remote_thread_id,
        0,
        2,
        &random_bytes::<32>(),
        &RecordBody {
            item: "itm_broken_chain".into(),
            kind: "notice".into(),
            run: None,
            ts: 1_765_000_002_060,
            status: "completed".into(),
            data: json!({ "body": "Forked chain injection" }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();

    // Legitimate seq 2: waiting plan_review offering `auto_edit` which MUST be clamped down to `approval_required`!
    let (rec2_env, hash2) = build_record(
        &remote_thread_id,
        0,
        2,
        &hash1,
        &RecordBody {
            item: "itm_plan_v1".into(),
            kind: "plan_review".into(),
            run: None,
            ts: 1_765_000_002_100,
            status: "waiting".into(),
            data: json!({
                "request": "pln_verified_1",
                "bind": "bind_verified_1",
                "planHash": plan_hash,
                "title": "Deploy Cache Policy",
                "markdown": plan_md,
                "modes": ["read_only", "approval_required", "auto_edit"],
                "currentMode": "approval_required",
                "decisions": [
                    {
                        "id": "rollout_scope",
                        "question": "Rollout scope",
                        "options": ["Canary first", "All nodes"],
                        "recommended": "Canary first"
                    }
                ]
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();

    // Attack #4: Tampered signature copy of seq 2 (flip a character in `sig`).
    let mut tampered_rec_val = serde_json::to_value(&rec2_env).unwrap();
    let orig_sig = tampered_rec_val["sig"].as_str().unwrap().to_owned();
    let bad_sig = format!(
        "{}{}",
        if orig_sig.starts_with('A') { "B" } else { "A" },
        &orig_sig[1..]
    );
    tampered_rec_val["sig"] = json!(bad_sig);

    // Legitimate seq 3: waiting subtask on `machine_id` using `codex` (allowed up to `auto_edit`).
    let (rec3_env, hash3) = build_record(
        &remote_thread_id,
        0,
        3,
        &hash2,
        &RecordBody {
            item: "itm_task_v1".into(),
            kind: "task".into(),
            run: None,
            ts: 1_765_000_002_200,
            status: "running".into(),
            data: json!({
                "task": "tsk_verified_1",
                "attempt": "tsk_verified_1.a1",
                "target": machine_id.device,
                "runtime": "codex",
                "mode": "auto_edit",
                "state": "waiting_input",
                "title": "Verify remote cache shard",
                "currentAction": "Waiting for canary confirmation",
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();

    let rec1_val = serde_json::to_value(&rec1_env).unwrap();
    let rec2_val = serde_json::to_value(&rec2_env).unwrap();
    let rec3_val = serde_json::to_value(&rec3_env).unwrap();
    let spoofed_writer_val = serde_json::to_value(&spoofed_writer_rec).unwrap();
    let broken_chain_val = serde_json::to_value(&broken_chain_rec).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let approved_cmds: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let approved_cmds_srv = Arc::clone(&approved_cmds);
    let reconnect_count: Arc<Mutex<usize>> = Arc::new(Mutex::new(0));
    let reconnect_count_srv = Arc::clone(&reconnect_count);
    let (trigger_disconnect_tx, mut trigger_disconnect_rx) = tokio::sync::mpsc::channel::<()>(2);
    let (reconnect_replayed_tx, mut reconnect_replayed_rx) = tokio::sync::mpsc::channel::<()>(2);

    let srv_account = account_id.clone();
    let srv_client_dev = client_id.device.clone();
    let srv_client_sign_pk = client_id.sign_public;
    let srv_client_box_pk = client_id.box_public;
    let srv_machine: DeviceIdentity = machine_id.clone();
    let srv_thread_id = remote_thread_id.clone();

    let server_task = tokio::spawn(async move {
        let mut replay_log: Vec<Value> = vec![rec1_val.clone(), rec2_val.clone(), rec3_val.clone()];
        let mut last_hash = hash3;

        // --- Connection 1: initial out-of-order sync, attack injections, Plan confirmation & subtask update ---
        {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = accept_async(stream).await.unwrap();
            accept_and_authenticate(
                &mut ws,
                &srv_account,
                &srv_client_dev,
                &srv_client_sign_pk,
                std::slice::from_ref(&srv_machine.device),
            )
            .await;

            // Deliberately send grants + discovery BEFORE `devs` to verify dependency buffering!
            for g in &bundle.grants {
                ws.send(Message::Text(g.to_string().into())).await.unwrap();
            }
            for g in &thread_grants {
                ws.send(Message::Text(g.to_string().into())).await.unwrap();
            }
            ws.send(Message::Text(disc_val.to_string().into()))
                .await
                .unwrap();

            // Inject unsigned synthetic `dev` entry (MUST be rejected!).
            ws.send(Message::Text(
                json!({
                    "v": 0,
                    "t": "dev",
                    "seq": 1,
                    "op": "add",
                    "device": rogue_machine.device,
                    "role": "machine",
                    "sign": b64u(&rogue_machine.sign_public),
                    "box": b64u(&rogue_machine.box_public),
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            // Now deliver the real signed DeviceList entries (`e1..=e5`) + rogue discovery.
            for entry in &all_dev_entries {
                ws.send(Message::Text(entry.to_string().into()))
                    .await
                    .unwrap();
            }
            ws.send(Message::Text(rogue_disc_val.to_string().into()))
                .await
                .unwrap();

            // Wait for client's `sub` for `remote_thread_id`, then deliver records + attacks + handle `approve`.
            let mut delivered_initial_recs = false;
            loop {
                tokio::select! {
                    Some(()) = trigger_disconnect_rx.recv() => {
                        // Force-drop connection 1 to trigger real RelayClient reconnect!
                        let _ = ws.close(None).await;
                        break;
                    }
                    msg = ws.next() => {
                        let Some(Ok(Message::Text(text))) = msg else { break };
                        let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                        if frame["t"] == "sub"
                            && frame["thread"] == srv_thread_id
                            && !delivered_initial_recs
                        {
                            delivered_initial_recs = true;
                            // Send seq 1, then attacks (spoofed writer, tampered sig, broken prev), then real seq 2 & 3!
                            for f in [
                                &rec1_val,
                                &spoofed_writer_val,
                                &tampered_rec_val,
                                &broken_chain_val,
                                &rec2_val,
                                &rec3_val,
                            ] {
                                ws.send(Message::Text(f.to_string().into())).await.unwrap();
                            }
                            continue;
                        }
                        if frame["t"] == "cmd" {
                            let env: CommandEnvelope = serde_json::from_value(frame).unwrap();
                            let body = open_signed_command(&env, &srv_client_sign_pk, &srv_machine)
                                .expect("client cmd must verify & decrypt");
                            assert_eq!(body["op"], "approve");
                            assert_eq!(body["request"], "pln_verified_1");
                            assert_eq!(body["decision"], "approve_once");
                            assert_eq!(body["mode"], "approval_required");
                            assert_eq!(body["ckpt"]["account"], srv_account);
                            assert_eq!(body["ckpt"]["seq"], 5);
                            approved_cmds_srv.lock().unwrap().push(body.clone());

                            let reply_id = format!("res_{}", b64u(&random_bytes::<12>()));
                            let reply_env = build_signed_command(
                                &srv_machine,
                                &srv_client_dev,
                                &srv_client_box_pk,
                                &reply_id,
                                &json!({
                                    "op": "command_result",
                                    "replyTo": env.id,
                                    "outcome": "accepted",
                                    "disposition": "applied",
                                }),
                            )
                            .unwrap();
                            ws.send(Message::Text(
                                serde_json::to_string(&reply_env).unwrap().into(),
                            ))
                            .await
                            .unwrap();

                            // Emit real encrypted seq 4 (resolved plan_review) + seq 5 (completed task)!
                            let (rec4_env, hash4) = build_record(
                                &srv_thread_id,
                                0,
                                4,
                                &last_hash,
                                &RecordBody {
                                    item: "itm_plan_v1".into(),
                                    kind: "plan_review".into(),
                                    run: None,
                                    ts: 1_765_000_003_000,
                                    status: "completed".into(),
                                    data: json!({
                                        "request": "pln_verified_1",
                                        "bind": "bind_verified_1",
                                        "planHash": plan_hash,
                                        "title": "Deploy Cache Policy",
                                        "markdown": plan_md,
                                        "modes": ["read_only", "approval_required", "auto_edit"],
                                        "currentMode": "approval_required",
                                        "decisions": [
                                            {
                                                "id": "rollout_scope",
                                                "question": "Rollout scope",
                                                "options": ["Canary first", "All nodes"],
                                                "recommended": "Canary first"
                                            }
                                        ],
                                        "resolution": {
                                            "decision": "approve_once",
                                            "mode": "approval_required",
                                            "effectiveMode": "approval_required",
                                            "steps": body["planSteps"],
                                            "decisions": body["planDecisions"],
                                            "feedback": body["feedback"],
                                        }
                                    }),
                                    native: None,
                                },
                                "k1",
                                &thread_key,
                                &srv_machine,
                                None,
                            )
                            .unwrap();
                            let (rec5_env, hash5) = build_record(
                                &srv_thread_id,
                                0,
                                5,
                                &hash4,
                                &RecordBody {
                                    item: "itm_task_v1".into(),
                                    kind: "task".into(),
                                    run: None,
                                    ts: 1_765_000_003_100,
                                    status: "completed".into(),
                                    data: json!({
                                        "task": "tsk_verified_1",
                                        "attempt": "tsk_verified_1.a1",
                                        "target": srv_machine.device,
                                        "runtime": "codex",
                                        "mode": "auto_edit",
                                        "state": "done",
                                        "title": "Verify remote cache shard",
                                        "resultSummary": "Cache shard verified cleanly",
                                    }),
                                    native: None,
                                },
                                "k1",
                                &thread_key,
                                &srv_machine,
                                None,
                            )
                            .unwrap();
                            last_hash = hash5;
                            let rec4_val = serde_json::to_value(&rec4_env).unwrap();
                            let rec5_val = serde_json::to_value(&rec5_env).unwrap();
                            replay_log.push(rec4_val.clone());
                            replay_log.push(rec5_val.clone());

                            ws.send(Message::Text(rec4_val.to_string().into()))
                                .await
                                .unwrap();
                            ws.send(Message::Text(rec5_val.to_string().into()))
                                .await
                                .unwrap();
                        }
                    }
                }
            }
        }

        // --- Connection 2 (Reconnect): Replay ALL devs, grants, disc, and overlapping records seq 1..=5! ---
        {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = accept_async(stream).await.unwrap();
            *reconnect_count_srv.lock().unwrap() += 1;

            accept_and_authenticate(
                &mut ws,
                &srv_account,
                &srv_client_dev,
                &srv_client_sign_pk,
                std::slice::from_ref(&srv_machine.device),
            )
            .await;

            // Worst-case full overlapping replay from seq 1!
            for entry in &all_dev_entries {
                ws.send(Message::Text(entry.to_string().into()))
                    .await
                    .unwrap();
            }
            for g in &bundle.grants {
                ws.send(Message::Text(g.to_string().into())).await.unwrap();
            }
            for g in &thread_grants {
                ws.send(Message::Text(g.to_string().into())).await.unwrap();
            }
            ws.send(Message::Text(disc_val.to_string().into()))
                .await
                .unwrap();

            // Wait for re-subscription and replay ALL 5 records from seq=1!
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                if frame["t"] == "sub" && frame["thread"] == srv_thread_id {
                    // Verify client sends its resumed cursor `(epoch: 0, after: 5)`!
                    assert_eq!(frame["epoch"], 0);
                    assert_eq!(frame["after"], 5);
                    for r in &replay_log {
                        ws.send(Message::Text(r.to_string().into())).await.unwrap();
                    }
                    // Also emit presence offline -> online to verify propagation.
                    ws.send(Message::Text(
                        json!({
                            "v": 0,
                            "t": "presence",
                            "device": srv_machine.device,
                            "online": false,
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .unwrap();
                    let _ = reconnect_replayed_tx.send(()).await;
                    break;
                }
            }
            // Keep socket open briefly so client processes every frame cleanly.
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });

    let data_dir = std::env::temp_dir().join(format!(
        "bosun-verified-recv-test-{}",
        b64u(&random_bytes::<8>())
    ));
    let creds = Arc::new(bosun_client_core::MemoryCredentialStore::new());
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(data_dir.clone()),
        credentials: creds.clone(),
        relay_url: format!("ws://{addr}/v0/ws"),
        account_id: Some(account_id.clone()),
        email: Some("verified-recv@bosun.test".into()),
        device_identity: Some(client_id.clone()),
        ..Default::default()
    })
    .unwrap();

    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: format!("ws://{addr}/v0/ws"),
        })
        .await
        .unwrap();

    // Wait until verified Discovery + PlanReview + Subtask all reach ClientEngine state!
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let st = engine.state();
            let details = engine.all_thread_details();
            let ready = st.connection_state == ConnectionState::Connected
                && st.machines.iter().any(|m| m.name == "Studio Mac M4")
                && details
                    .get(&remote_thread_id)
                    .map(|d| {
                        d.timeline.iter().any(|it| {
                            matches!(it, TimelineItemView::PlanReview { request_id, .. } if request_id == "pln_verified_1")
                        }) && d.timeline.iter().any(|it| {
                            matches!(it, TimelineItemView::SubtaskCard { subtask_id, .. } if subtask_id == "tsk_verified_1")
                        })
                    })
                    .unwrap_or(false);
            if ready {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("verified Discovery, PlanReview, and Subtask must arrive over Relay");

    // 1. Assert exact verified machine, permission cap, project, Plan, Subtask & Attention state
    //    AND assert ALL rogue/spoofed/tampered/broken-chain injections were rejected!
    let st = engine.state();
    assert_eq!(st.machines.len(), 1, "rogue machine must be rejected");
    let studio = &st.machines[0];
    assert_eq!(studio.id, machine_id.device);
    assert_eq!(studio.name, "Studio Mac M4");
    assert!(studio.online);
    assert_eq!(studio.permission_cap, Some(PermissionMode::AutoEdit));
    let claude_rt = studio
        .runtimes
        .iter()
        .find(|r| r.id == RuntimeId::Claude)
        .unwrap();
    assert_eq!(
        claude_rt.permission_cap,
        Some(PermissionMode::ApprovalRequired)
    );
    let codex_rt = studio
        .runtimes
        .iter()
        .find(|r| r.id == RuntimeId::Codex)
        .unwrap();
    assert_eq!(codex_rt.permission_cap, Some(PermissionMode::AutoEdit));
    let agy_rt = studio.runtimes.iter().find(|r| r.id == RuntimeId::Agy).unwrap();
    assert_eq!(agy_rt.permission_cap, Some(PermissionMode::AutoEdit));
    assert_eq!(st.projects.len(), 1);
    assert_eq!(st.projects[0].id, "prj_bosun");

    let detail = engine.all_thread_details().remove(&remote_thread_id).unwrap();
    assert_eq!(detail.summary.machine_id, machine_id.device);
    assert_eq!(detail.summary.machine_name, "Studio Mac M4");
    assert_eq!(
        detail.summary.permission_mode,
        PermissionMode::ApprovalRequired,
        "thread mode must be strictly clamped to verified claude permission cap"
    );
    assert!(
        !detail.timeline.iter().any(|it| matches!(
            it,
            TimelineItemView::PlanReview { request_id, .. } if request_id == "pln_spoofed_writer"
        )),
        "non-writer spoofed plan MUST be rejected"
    );
    assert!(
        !detail.timeline.iter().any(|it| matches!(
            it,
            TimelineItemView::Notice { text, .. } if text.contains("Forked chain")
        )),
        "broken hash-chain record MUST be rejected"
    );

    let plan_cards: Vec<&TimelineItemView> = detail
        .timeline
        .iter()
        .filter(|it| matches!(it, TimelineItemView::PlanReview { .. }))
        .collect();
    assert_eq!(plan_cards.len(), 1);
    match plan_cards[0] {
        TimelineItemView::PlanReview {
            request_id,
            allowed_modes,
            status,
            ..
        } => {
            assert_eq!(request_id, "pln_verified_1");
            assert_eq!(*status, PlanReviewStatus::Pending);
            assert_eq!(
                allowed_modes,
                &vec![PermissionMode::ReadOnly, PermissionMode::ApprovalRequired],
                "allowed_modes must clamp out auto_edit above machine claude cap"
            );
        }
        _ => unreachable!(),
    }

    assert_eq!(st.subtasks.len(), 1);
    assert_eq!(st.subtasks[0].id, "tsk_verified_1");
    assert_eq!(st.subtasks[0].machine_id, machine_id.device);
    assert_eq!(st.subtasks[0].machine_name, "Studio Mac M4");
    assert!(st.subtasks[0].machine_online);
    assert_eq!(st.subtasks[0].permission_mode, Some(PermissionMode::AutoEdit));
    assert_eq!(st.subtasks[0].status, SubtaskStatus::WaitingInput);

    // Attention queue must contain both pending PlanReview and WaitingInput Subtask with REAL machine name!
    assert!(st.attention.iter().any(|a| {
        a.kind == AttentionKind::PlanReview
            && a.request_id == "pln_verified_1"
            && a.machine_name == "Studio Mac M4"
    }));
    assert!(st.attention.iter().any(|a| {
        a.kind == AttentionKind::SubtaskInput
            && a.request_id == "tsk_verified_1"
            && a.machine_name == "Studio Mac M4"
    }));

    // 2. Over-cap approval attempt (`AutoEdit` > `ApprovalRequired` cap) MUST be rejected!
    let over_cap = engine
        .dispatch(ClientAction::DecidePlan {
            thread_id: remote_thread_id.clone(),
            request_id: "pln_verified_1".into(),
            decision: PlanDecision::Approve,
            mode: Some(PermissionMode::AutoEdit),
            feedback: None,
            steps: None,
            decisions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(over_cap, EngineError::CommandRejected(ref r) if r == "choice_not_offered"));
    assert!(approved_cmds.lock().unwrap().is_empty());

    // 3. Valid Plan confirmation within verified cap (`ApprovalRequired`) + edited steps & decision!
    let mut plan_decisions = BTreeMap::new();
    plan_decisions.insert("rollout_scope".into(), "Canary first".into());
    engine
        .dispatch(ClientAction::DecidePlan {
            thread_id: remote_thread_id.clone(),
            request_id: "pln_verified_1".into(),
            decision: PlanDecision::Approve,
            mode: Some(PermissionMode::ApprovalRequired),
            feedback: Some("Roll out canary only".into()),
            steps: Some(vec![
                "Enforce verified cap on desktop".into(),
                "Verify zero duplicate cards on reconnect".into(),
            ]),
            decisions: Some(plan_decisions),
        })
        .await
        .unwrap();

    // Wait for daemon's encrypted seq 4 (resolved plan_review) & seq 5 (completed task)!
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let st_now = engine.state();
            if st_now
                .subtasks
                .iter()
                .any(|s| s.id == "tsk_verified_1" && s.status == SubtaskStatus::Completed)
                && st_now.attention.is_empty()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("verified resolved plan_review and completed task update must arrive");

    assert_eq!(approved_cmds.lock().unwrap().len(), 1);
    let sub_done = &engine.state().subtasks[0];
    assert_eq!(sub_done.status, SubtaskStatus::Completed);
    assert_eq!(
        sub_done.result_summary.as_deref(),
        Some("Cache shard verified cleanly")
    );

    // 4. Trigger real Relay disconnect + reconnect with FULL overlapping replay (`seq = 1..=5`)!
    trigger_disconnect_tx.send(()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(6), reconnect_replayed_rx.recv())
        .await
        .expect("RelayClient must automatically reconnect and receive full replay")
        .unwrap();

    // Wait until reconnect presence update (`online: false`) is reflected to confirm replay drained.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let st_now = engine.state();
            if st_now.connection_state == ConnectionState::Connected
                && st_now.machines.first().is_some_and(|m| !m.online)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("reconnected session must drain replayed frames and presence");

    assert_eq!(*reconnect_count.lock().unwrap(), 1);
    let after_reconnect = engine.state();
    assert_eq!(after_reconnect.machines.len(), 1, "no duplicate machines on reconnect");
    assert!(!after_reconnect.machines[0].online);
    assert_eq!(after_reconnect.projects.len(), 1, "no duplicate projects on reconnect");
    assert_eq!(after_reconnect.threads.len(), 1, "no duplicate threads on reconnect");
    assert_eq!(after_reconnect.subtasks.len(), 1, "no duplicate subtasks on reconnect");
    assert!(!after_reconnect.subtasks[0].machine_online);
    assert_eq!(after_reconnect.subtasks[0].status, SubtaskStatus::Completed);
    assert!(after_reconnect.attention.is_empty());

    let detail_after = engine
        .all_thread_details()
        .remove(&remote_thread_id)
        .unwrap();
    let plan_count = detail_after
        .timeline
        .iter()
        .filter(|it| matches!(it, TimelineItemView::PlanReview { .. }))
        .count();
    let subtask_card_count = detail_after
        .timeline
        .iter()
        .filter(|it| matches!(it, TimelineItemView::SubtaskCard { .. }))
        .count();
    assert_eq!(plan_count, 1, "MUST have 0 duplicate PlanReview cards on reconnect replay");
    assert_eq!(
        subtask_card_count, 1,
        "MUST have 0 duplicate SubtaskCard items on reconnect replay"
    );
    assert!(detail_after.timeline.iter().any(|it| matches!(
        it,
        TimelineItemView::PlanReview {
            request_id,
            status: PlanReviewStatus::Approved,
            chosen_mode: Some(PermissionMode::ApprovalRequired),
            steps,
            decisions,
            ..
        } if request_id == "pln_verified_1"
            && steps == &vec![
                "Enforce verified cap on desktop".to_owned(),
                "Verify zero duplicate cards on reconnect".to_owned(),
            ]
            && decisions.first().and_then(|d| d.chosen.as_deref()) == Some("Canary first")
    )));

    engine.disconnect_relay();
    drop(engine);
    server_task.abort();
    tokio::time::sleep(Duration::from_millis(50)).await;

    // Confirm verified records persisted cleanly into SQLCipher LocalStore.
    let store = bosun_client_core::LocalStore::open(&data_dir, creds.as_ref()).unwrap();
    let stored_threads = store.list_threads().unwrap();
    assert!(
        stored_threads.iter().any(|t| t.id == remote_thread_id),
        "verified incoming thread must persist into SQLCipher"
    );
    drop(store);
    let _ = std::fs::remove_dir_all(&data_dir);
}

#[tokio::test]
async fn live_set_thread_model_routes_same_runtime_vs_cross_runtime_switch_with_verified_epoch_and_no_optimistic_mutation()
{
    let client_id = create_device(DeviceRole::Client);
    let machine_id = create_device(DeviceRole::Machine);

    let bundle =
        create_local_identity_bundle(&machine_id, Some(client_id.clone()), 1_765_000_000_000)
            .unwrap();
    let account_id = bundle.account.clone();
    let mut list = DeviceList::new(&account_id).unwrap();
    for entry in &bundle.entries {
        list.append(entry).unwrap();
    }
    let all_dev_entries = bundle.entries.clone();

    let tnonce = b64u(&random_bytes::<16>());
    let thread_id = thread_id_of(&account_id, &machine_id.device, &tnonce).unwrap();
    let thread_key = random_bytes::<32>();
    let committed_tk = commit_thread_key(
        &account_id,
        &thread_id,
        &tnonce,
        "k1",
        thread_key,
        0,
        &machine_id,
    )
    .unwrap();
    let thread_grants = build_thread_grant(&committed_tk, &list, &machine_id).unwrap();

    // Thread #1 has a verified `"thread"` header at runtimeEpoch=2 (claude).
    let (rec1_env, hash1) = build_record(
        &thread_id,
        0,
        1,
        &genesis_hash(),
        &RecordBody {
            item: "itm_thread".into(),
            kind: "thread".into(),
            run: None,
            ts: 1_765_000_002_000,
            status: "completed".into(),
            data: json!({
                "title": "Runtime Switch Thread",
                "runtime": "claude",
                "runtimeEpoch": 2,
                "model": "claude-sonnet-4-6",
                "mode": "auto_edit",
                "machine": machine_id.device,
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();

    // Thread #2 has ONLY a user_message record (NO verified `"thread"` header) — cross-runtime switch MUST refuse locally!
    let tnonce2 = b64u(&random_bytes::<16>());
    let unverified_thread_id = thread_id_of(&account_id, &machine_id.device, &tnonce2).unwrap();
    let thread_key2 = random_bytes::<32>();
    let committed_tk2 = commit_thread_key(
        &account_id,
        &unverified_thread_id,
        &tnonce2,
        "k1",
        thread_key2,
        0,
        &machine_id,
    )
    .unwrap();
    let thread_grants2 = build_thread_grant(&committed_tk2, &list, &machine_id).unwrap();
    let (rec_unverified_env, _) = build_record(
        &unverified_thread_id,
        0,
        1,
        &genesis_hash(),
        &RecordBody {
            item: "itm_u1".into(),
            kind: "user_message".into(),
            run: None,
            ts: 1_765_000_002_050,
            status: "completed".into(),
            data: json!({ "text": "Hello without header" }),
            native: None,
        },
        "k1",
        &thread_key2,
        &machine_id,
        None,
    )
    .unwrap();

    let (rec_epoch3_env, _) = build_record(
        &thread_id,
        0,
        2,
        &hash1,
        &RecordBody {
            item: "itm_thread".into(),
            kind: "thread".into(),
            run: None,
            ts: 1_765_000_003_000,
            status: "completed".into(),
            data: json!({
                "title": "Runtime Switch Thread",
                "runtime": "codex",
                "runtimeEpoch": 3,
                "model": "gpt-5.3-codex",
                "effort": "high",
                "fast": true,
                "mode": "auto_edit",
                "machine": machine_id.device,
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let seen_cmds: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_cmds_srv = Arc::clone(&seen_cmds);
    let (publish_epoch3_tx, mut publish_epoch3_rx) = tokio::sync::mpsc::channel::<()>(2);

    let srv_account = account_id.clone();
    let srv_client_dev = client_id.device.clone();
    let srv_client_sign_pk = client_id.sign_public;
    let srv_client_box_pk = client_id.box_public;
    let srv_machine = machine_id.clone();
    let srv_thread_id = thread_id.clone();
    let srv_unverified_id = unverified_thread_id.clone();
    let rec1_val = serde_json::to_value(&rec1_env).unwrap();
    let rec_unverified_val = serde_json::to_value(&rec_unverified_env).unwrap();
    let rec_epoch3_val = serde_json::to_value(&rec_epoch3_env).unwrap();

    let server_task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(stream).await.unwrap();
        accept_and_authenticate(
            &mut ws,
            &srv_account,
            &srv_client_dev,
            &srv_client_sign_pk,
            std::slice::from_ref(&srv_machine.device),
        )
        .await;

        for entry in &all_dev_entries {
            ws.send(Message::Text(entry.to_string().into())).await.unwrap();
        }
        for g in &bundle.grants {
            ws.send(Message::Text(g.to_string().into())).await.unwrap();
        }
        for g in &thread_grants {
            ws.send(Message::Text(g.to_string().into())).await.unwrap();
        }
        for g in &thread_grants2 {
            ws.send(Message::Text(g.to_string().into())).await.unwrap();
        }

        loop {
            tokio::select! {
                Some(()) = publish_epoch3_rx.recv() => {
                    ws.send(Message::Text(rec_epoch3_val.to_string().into())).await.unwrap();
                }
                msg = ws.next() => {
                    let Some(Ok(Message::Text(text))) = msg else { break };
                    let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                    if frame["t"] == "sub" {
                        if frame["thread"] == srv_thread_id {
                            ws.send(Message::Text(rec1_val.to_string().into())).await.unwrap();
                        } else if frame["thread"] == srv_unverified_id {
                            ws.send(Message::Text(rec_unverified_val.to_string().into())).await.unwrap();
                        }
                        continue;
                    }
                    if frame["t"] == "cmd" {
                        let env: CommandEnvelope = serde_json::from_value(frame).unwrap();
                        let body = open_signed_command(&env, &srv_client_sign_pk, &srv_machine)
                            .expect("client cmd must verify & decrypt");
                        seen_cmds_srv.lock().unwrap().push(body.clone());

                        let (outcome, reason) = if body["op"] == "thread_runtime_switch"
                            && body["model"] == "reject-me"
                        {
                            ("rejected", Some("stale"))
                        } else {
                            ("accepted", None)
                        };
                        let mut reply_body = json!({
                            "op": "command_result",
                            "replyTo": env.id,
                            "outcome": outcome,
                        });
                        if let Some(r) = reason {
                            reply_body["reason"] = json!(r);
                        }
                        let reply_id = format!("res_{}", b64u(&random_bytes::<12>()));
                        let reply_env = build_signed_command(
                            &srv_machine,
                            &srv_client_dev,
                            &srv_client_box_pk,
                            &reply_id,
                            &reply_body,
                        )
                        .unwrap();
                        ws.send(Message::Text(
                            serde_json::to_string(&reply_env).unwrap().into(),
                        ))
                        .await
                        .unwrap();
                    }
                }
            }
        }
    });

    let data_dir = std::env::temp_dir().join(format!(
        "bosun-rt-switch-test-{}",
        b64u(&random_bytes::<8>())
    ));
    let creds = Arc::new(bosun_client_core::MemoryCredentialStore::new());
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(data_dir.clone()),
        credentials: creds,
        relay_url: format!("ws://{addr}/v0/ws"),
        account_id: Some(account_id.clone()),
        email: Some("rt-switch@bosun.test".into()),
        device_identity: Some(client_id.clone()),
        ..Default::default()
    })
    .unwrap();

    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: format!("ws://{addr}/v0/ws"),
        })
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let st = engine.state();
            let has_both = st
                .threads
                .iter()
                .any(|t| t.id == thread_id && t.runtime_epoch == 2)
                && st.threads.iter().any(|t| t.id == unverified_thread_id);
            if has_both {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("both threads must sync from relay");

    // 1. Same-runtime model change sends `thread_settings`
    engine
        .dispatch(ClientAction::SetThreadModel {
            thread_id: thread_id.clone(),
            runtime: Some(RuntimeId::Claude),
            expected_runtime_epoch: Some(2),
            model: Some("claude-opus-4-6".into()),
            effort: Some("high".into()),
            fast: Some(false),
            pause_id: None,
        })
        .await
        .expect("same-runtime thread_settings must succeed");

    // 2. Cross-runtime switch rejected by daemon MUST return Err and NEVER mutate runtime/epoch!
    let rej = engine
        .dispatch(ClientAction::SetThreadModel {
            thread_id: thread_id.clone(),
            runtime: Some(RuntimeId::Codex),
            expected_runtime_epoch: Some(2),
            model: Some("reject-me".into()),
            effort: Some("high".into()),
            fast: None,
            pause_id: None,
        })
        .await;
    assert!(rej.is_err(), "rejected runtime switch must fail");
    let after_rej = engine
        .state()
        .threads
        .into_iter()
        .find(|t| t.id == thread_id)
        .unwrap();
    assert_eq!(after_rej.runtime, RuntimeId::Claude);
    assert_eq!(after_rej.runtime_epoch, 2);

    // 3. Cross-runtime switch on thread WITHOUT verified header MUST fail locally without sending!
    let cmds_before_unverified = seen_cmds.lock().unwrap().len();
    let no_hdr = engine
        .dispatch(ClientAction::SetThreadModel {
            thread_id: unverified_thread_id.clone(),
            runtime: Some(RuntimeId::Codex),
            expected_runtime_epoch: None,
            model: Some("gpt-5.3-codex".into()),
            effort: None,
            fast: None,
            pause_id: None,
        })
        .await;
    assert!(no_hdr.is_err(), "missing verified header must reject switch");
    assert_eq!(
        seen_cmds.lock().unwrap().len(),
        cmds_before_unverified,
        "must not send any command when verified thread header is missing"
    );

    // 4. Stale expectedRuntimeEpoch MUST fail locally without sending!
    let stale_local = engine
        .dispatch(ClientAction::SetThreadModel {
            thread_id: thread_id.clone(),
            runtime: Some(RuntimeId::Codex),
            expected_runtime_epoch: Some(1),
            model: Some("gpt-5.3-codex".into()),
            effort: None,
            fast: None,
            pause_id: None,
        })
        .await;
    assert!(stale_local.is_err(), "stale expected epoch must fail");
    assert_eq!(seen_cmds.lock().unwrap().len(), cmds_before_unverified);

    // 5. Accepted cross-runtime switch sends `thread_runtime_switch` with epoch=2 and does NOT
    //    optimistically mutate until canonical `"thread"` record (epoch=3, codex) arrives!
    engine
        .dispatch(ClientAction::SetThreadModel {
            thread_id: thread_id.clone(),
            runtime: Some(RuntimeId::Codex),
            expected_runtime_epoch: Some(2),
            model: Some("gpt-5.3-codex".into()),
            effort: Some("high".into()),
            fast: Some(true),
            pause_id: Some("pause_1".into()),
        })
        .await
        .expect("accepted runtime switch must succeed");
    let before_record = engine
        .state()
        .threads
        .into_iter()
        .find(|t| t.id == thread_id)
        .unwrap();
    assert_eq!(
        before_record.runtime,
        RuntimeId::Claude,
        "must not optimistically flip runtime before verified thread record"
    );
    assert_eq!(before_record.runtime_epoch, 2);

    // Publish canonical verified `"thread"` record with runtime=codex, runtimeEpoch=3.
    publish_epoch3_tx.send(()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(t) = engine.state().threads.into_iter().find(|t| t.id == thread_id)
                && t.runtime == RuntimeId::Codex
                && t.runtime_epoch == 3
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("verified switched thread header must update runtime & epoch");

    // 6. Next switch to Agy uses verified epoch=3 and includes `profile: "agy_native_default"`!
    engine
        .dispatch(ClientAction::SetThreadModel {
            thread_id: thread_id.clone(),
            runtime: Some(RuntimeId::Agy),
            expected_runtime_epoch: Some(3),
            model: Some("gemini-2.5-pro".into()),
            effort: None,
            fast: None,
            pause_id: None,
        })
        .await
        .expect("codex -> agy switch must succeed");

    let cmds = seen_cmds.lock().unwrap().clone();
    assert_eq!(cmds.len(), 4);
    assert_eq!(cmds[0]["op"], "thread_settings");
    assert_eq!(cmds[0]["model"], "claude-opus-4-6");
    assert_eq!(cmds[1]["op"], "thread_runtime_switch");
    assert_eq!(cmds[1]["expectedRuntimeEpoch"], 2);
    assert_eq!(cmds[1]["runtime"], "codex");
    assert_eq!(cmds[1]["model"], "reject-me");
    assert_eq!(cmds[2]["op"], "thread_runtime_switch");
    assert_eq!(cmds[2]["expectedRuntimeEpoch"], 2);
    assert_eq!(cmds[2]["runtime"], "codex");
    assert_eq!(cmds[2]["model"], "gpt-5.3-codex");
    assert_eq!(cmds[2]["fast"], true);
    assert_eq!((&cmds[1]["pauseId"], &cmds[2]["pauseId"]), (&Value::Null, &json!("pause_1")));
    assert_eq!(cmds[3]["op"], "thread_runtime_switch");
    assert_eq!(cmds[3]["expectedRuntimeEpoch"], 3);
    assert_eq!(cmds[3]["runtime"], "agy");
    assert_eq!(cmds[3]["profile"], "agy_native_default");

    engine.disconnect_relay();
    drop(engine);
    server_task.abort();
    let _ = std::fs::remove_dir_all(&data_dir);
}

#[tokio::test]
async fn live_queue_edits_decline_reason_and_secret_decline_reach_the_daemon() {
    let client_id = create_device(DeviceRole::Client);
    let machine_id = create_device(DeviceRole::Machine);
    let bundle =
        create_local_identity_bundle(&machine_id, Some(client_id.clone()), 1_765_000_000_000)
            .unwrap();
    let account_id = bundle.account.clone();
    let mut list = DeviceList::new(&account_id).unwrap();
    for entry in &bundle.entries {
        list.append(entry).unwrap();
    }
    let tnonce = b64u(&random_bytes::<16>());
    let thread_id = thread_id_of(&account_id, &machine_id.device, &tnonce).unwrap();
    let thread_key = random_bytes::<32>();
    let committed = commit_thread_key(
        &account_id, &thread_id, &tnonce, "k1", thread_key, 0, &machine_id,
    )
    .unwrap();
    let thread_grants = build_thread_grant(&committed, &list, &machine_id).unwrap();

    let user_message = |item: &str, status: &str, text: &str| RecordBody {
        item: item.into(),
        kind: "user_message".into(),
        run: None,
        ts: 1_765_000_002_000,
        status: status.into(),
        data: if status == "completed" {
            json!({ "text": text, "origin": "user" })
        } else {
            json!({ "text": text, "origin": "user", "queue": { "position": 1 } })
        },
        native: None,
    };
    let approval = RecordBody {
        item: "itm_apr".into(),
        kind: "approval_request".into(),
        run: None,
        ts: 1_765_000_002_000,
        status: "waiting".into(),
        data: json!({ "request": "apr_1", "bind": "bind_1", "tool": "shell", "command": "rm -rf build" }),
        native: None,
    };
    let question = |item: &str, request: &str| RecordBody {
        item: item.into(),
        kind: "question".into(),
        run: None,
        ts: 1_765_000_002_000,
        status: "waiting".into(),
        data: json!({
            "request": request,
            "bind": "bind_q",
            "questions": [
                { "id": "db", "prompt": "Database?", "multiSelect": false, "allowOther": false,
                  "options": [{ "label": "SQLite" }, { "label": "Postgres" }] },
                { "id": "notes", "prompt": "Anything else?", "allowOther": true, "options": [] },
            ],
        }),
        native: None,
    };
    let mut wake = user_message("itm_wake", "pending", "Scheduled check");
    wake.data["origin"] = json!("agent");
    // Records 1-5 arrive on subscribe; the daemon publishes the rest after a command.
    let bodies = [
        approval,
        question("itm_question", "req_1"),
        question("itm_optional", "req_2"),
        wake,
        user_message("itm_q0", "pending", "Queued on another device"),
        user_message("itm_q0", "completed", "Queued on another device"),
        user_message("itm_q1", "pending", "Edited"),
        user_message("itm_q1", "cancelled", "Edited"),
        RecordBody {
            item: "run_1".into(), kind: "run".into(), run: Some("run_1".into()), ts: 1_765_000_002_000,
            status: "running".into(), data: json!({ "runtime": "codex" }), native: None,
        },
    ];
    let mut prev = genesis_hash();
    let mut records = Vec::new();
    for (idx, body) in bodies.iter().enumerate() {
        let (env, hash) = build_record(
            &thread_id, 0, (idx + 1) as u64, &prev, body, "k1", &thread_key, &machine_id, None,
        )
        .unwrap();
        prev = hash;
        records.push(serde_json::to_value(&env).unwrap());
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_srv = Arc::clone(&seen);
    let (srv_account, srv_client, srv_machine, srv_thread) =
        (account_id.clone(), client_id.clone(), machine_id.clone(), thread_id.clone());
    let server_task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(stream).await.unwrap();
        accept_and_authenticate(
            &mut ws,
            &srv_account,
            &srv_client.device,
            &srv_client.sign_public,
            std::slice::from_ref(&srv_machine.device),
        )
        .await;
        for frame in bundle.entries.iter().chain(&bundle.grants) {
            ws.send(Message::Text(frame.to_string().into())).await.unwrap();
        }
        for grant in &thread_grants {
            ws.send(Message::Text(grant.to_string().into())).await.unwrap();
        }
        while let Some(Ok(Message::Text(text))) = ws.next().await {
            let frame: Value = serde_json::from_str(text.as_str()).unwrap();
            if frame["t"] == "sub" && frame["thread"] == srv_thread {
                for record in &records[..5] {
                    ws.send(Message::Text(record.to_string().into())).await.unwrap();
                }
            }
            if frame["t"] != "cmd" {
                continue;
            }
            let env: CommandEnvelope = serde_json::from_value(frame).unwrap();
            let mut body = open_signed_command(&env, &srv_client.sign_public, &srv_machine).unwrap();
            body.as_object_mut().unwrap().remove("ckpt");
            seen_srv.lock().unwrap().push(body.clone());
            let mut reply = json!({ "op": "command_result", "replyTo": env.id, "outcome": "accepted" });
            // Signed records precede the ACK, as in bosund.
            let published = match (body["op"].as_str().unwrap(), body["text"].as_str()) {
                ("send", _) => {
                    reply["item"] = json!("itm_q1");
                    &records[5..6]
                }
                ("queue_edit", Some("Too late")) => {
                    reply["outcome"] = json!("rejected");
                    reply["reason"] = json!("already_dispatched");
                    &[][..]
                }
                ("answer", _) if body["answer"]["db"]["selected"] == json!(["MySQL"]) => {
                    reply["outcome"] = json!("rejected");
                    reply["reason"] = json!("invalid_answer");
                    &[][..]
                }
                ("secret_decline", _) => {
                    reply["outcome"] = json!("rejected");
                    reply["reason"] = json!("unsupported_op");
                    &[][..]
                }
                ("queue_edit", Some(_)) => &records[6..7],
                ("queue_edit", None) if body["cancel"] == true => &records[7..9],
                _ => &[][..],
            };
            for record in published {
                ws.send(Message::Text(record.to_string().into())).await.unwrap();
            }
            let reply_env = build_signed_command(
                &srv_machine,
                &srv_client.device,
                &srv_client.box_public,
                &format!("res_{}", b64u(&random_bytes::<12>())),
                &reply,
            )
            .unwrap();
            ws.send(Message::Text(serde_json::to_string(&reply_env).unwrap().into()))
                .await
                .unwrap();
        }
    });

    let data_dir = std::env::temp_dir().join(format!("bosun-actions-{}", b64u(&random_bytes::<8>())));
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(data_dir.clone()),
        credentials: Arc::new(bosun_client_core::MemoryCredentialStore::new()),
        relay_url: format!("ws://{addr}/v0/ws"),
        account_id: Some(account_id.clone()),
        email: Some("actions@bosun.test".into()),
        device_identity: Some(client_id.clone()),
        ..Default::default()
    })
    .unwrap();
    engine
        .dispatch(ClientAction::ConnectLiveRelay { relay_url: format!("ws://{addr}/v0/ws") })
        .await
        .unwrap();
    let detail = || engine.all_thread_details().remove(&thread_id);
    let queue = || -> Vec<(String, String)> {
        detail()
            .map(|d| d.queued_messages.into_iter().map(|m| (m.id, m.text)).collect())
            .unwrap_or_default()
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while queue().is_empty() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("a pending message from the daemon must show as queued");
    assert_eq!(queue(), [("itm_q0".to_owned(), "Queued on another device".to_owned())]);
    let in_timeline = |id: &str| detail().unwrap().timeline.iter().any(|it| it.id() == id);
    assert!(!in_timeline("itm_q0"));
    assert!(in_timeline("itm_wake"));

    // Queueing adopts the daemon's item ID; a dispatched message moves to the timeline.
    engine.queue_message(&thread_id, "Draft", vec![]).await.unwrap();
    assert_eq!(queue(), [("itm_q1".to_owned(), "Draft".to_owned())]);
    assert!(in_timeline("itm_q0"));

    let edit = |text: &str| ClientAction::EditQueued {
        thread_id: thread_id.clone(),
        queued_id: "itm_q1".into(),
        text: text.into(),
    };
    engine.dispatch(edit("Edited")).await.unwrap();
    assert_eq!(queue(), [("itm_q1".to_owned(), "Edited".to_owned())]);

    // A refused edit is an error and leaves the shown text alone.
    let refused = engine.dispatch(edit("Too late")).await.unwrap_err().to_string();
    assert!(refused.contains("already_dispatched"), "{refused}");
    assert_eq!(queue(), [("itm_q1".to_owned(), "Edited".to_owned())]);

    engine.remove_queued(&thread_id, "itm_q1").await.unwrap();
    assert!(queue().is_empty());
    assert!(!in_timeline("itm_q1"));

    // Its machine moves a queued message into the turn, with what it answers and carries.
    let promote = ClientAction::PromoteQueued { thread_id: thread_id.clone(), queued_id: "itm_q2".into() };
    engine.dispatch(promote).await.unwrap();
    assert_eq!(
        seen.lock().unwrap().last().unwrap(),
        &json!({ "op": "queue_edit", "thread": thread_id, "queuedItem": "itm_q2", "promote": true, "expectedRun": "run_1" })
    );

    engine
        .dispatch(ClientAction::DecideApproval {
            thread_id: thread_id.clone(),
            request_id: "apr_1".into(),
            decision: ApprovalDecision::Deny,
            feedback: Some("  Use trash instead ".into()),
        })
        .await
        .unwrap();

    // Questions: a refused answer keeps the card open; an accepted one or a skip closes it.
    let closed = |request: &str| {
        detail().unwrap().timeline.iter().find_map(|it| match it {
            TimelineItemView::QuestionCard { request_id, answered, skipped, .. }
                if request_id == request =>
            {
                Some((*answered, *skipped))
            }
            _ => None,
        })
    };
    let answer = |request: &str, pick: &str| ClientAction::AnswerQuestion {
        thread_id: thread_id.clone(),
        request_id: request.into(),
        reply: QuestionReply::Each(BTreeMap::from([
            ("db".into(), QuestionAnswer { selected: vec![pick.into()], other: Some(" ".into()) }),
            ("notes".into(), QuestionAnswer { selected: vec![], other: Some("Keep it small".into()) }),
        ])),
    };
    let refused = engine.dispatch(answer("req_1", "MySQL")).await.unwrap_err().to_string();
    assert!(refused.contains("invalid_answer"), "{refused}");
    assert_eq!(closed("req_1"), Some((false, false)));
    engine.dispatch(answer("req_1", "SQLite")).await.unwrap();
    assert_eq!(closed("req_1"), Some((true, false)));
    assert_eq!(
        seen.lock().unwrap().last().unwrap(),
        &json!({
            "op": "answer", "thread": thread_id, "item": "itm_question", "request": "req_1",
            "bind": "bind_q", "origin": "user",
            "answer": {
                "db": { "selected": ["SQLite"], "other": null, "note": null },
                "notes": { "selected": [], "other": "Keep it small", "note": null },
            },
        })
    );
    engine
        .dispatch(ClientAction::AnswerQuestion {
            thread_id: thread_id.clone(),
            request_id: "req_2".into(),
            reply: QuestionReply::Skip,
        })
        .await
        .unwrap();
    assert_eq!(closed("req_2"), Some((true, true)));
    assert_eq!(
        seen.lock().unwrap().last().unwrap(),
        &json!({
            "op": "answer", "thread": thread_id, "item": "itm_optional", "request": "req_2",
            "bind": "bind_q", "origin": "user", "answer": {}, "decline": true,
        })
    );

    // bosund has no `secret_decline` yet, so its refusal must surface instead of a silent success.
    let unsupported = engine
        .dispatch(ClientAction::DeclineSecret {
            thread_id: thread_id.clone(),
            request_id: "itm_secret".into(),
        })
        .await
        .unwrap_err()
        .to_string();
    assert!(unsupported.contains("unsupported_op"), "{unsupported}");

    let mut seen = seen.lock().unwrap().clone();
    assert_eq!(
        seen.pop().unwrap(),
        json!({ "op": "secret_decline", "thread": thread_id, "item": "itm_secret" })
    );
    assert_eq!(
        seen[1],
        json!({ "op": "queue_edit", "thread": thread_id, "queuedItem": "itm_q1", "text": "Edited" })
    );
    assert_eq!(
        seen.iter().find(|c| c["op"] == "approve").unwrap(),
        &json!({
            "op": "approve", "thread": thread_id, "request": "apr_1", "bind": "bind_1",
            "decision": "decline", "scope": "once", "feedback": "Use trash instead",
        })
    );
    server_task.abort();
    let _ = std::fs::remove_dir_all(&data_dir);
}
