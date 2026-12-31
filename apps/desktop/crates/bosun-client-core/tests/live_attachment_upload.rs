//! Live-mode attachment upload over a loopback Relay + account blob storage + strict
//! bosund-contract responder.
//!
//! Proves that `ClientEngine` in Live mode:
//! 1. seals every attachment (BSB0), reserves it with `blob_put`, uploads only ciphertext with the
//!    one-time ticket, commits it, and sends the daemon a `send` command whose references decrypt
//!    back to the original bytes;
//! 2. names the thread in blob exchanges exactly when the relay's `welcome` asked for it;
//! 3. sends nothing when any attachment cannot be stored (quota, no storage, foreign upload URL,
//!    missing content) — a message never goes out with its file silently dropped;
//! 4. keeps files in the account's own S3 bucket once that is set up, reads them back from there, and never
//!    shows or sends the keys of that bucket.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::{
    ActionOutcome, ClientAction, ClientEngine, ConnectionState,
    CreateThreadRequest, EngineError, LiveEngineConfig, PendingAttachment, S3Draft, StorageMode, TimelineItemView,
    build_signed_command, open_signed_command,
};
use bosun_crypto::{
    BlobReference, b64u, ed25519_verify, from_b64u_fixed, genesis_hash, open_blob, random_bytes,
};
use bosun_protocol::{
    CommandEnvelope, DeviceList, DeviceRole, PermissionMode, RecordBody, RelayAuthChallenge,
    RelayAuthMode, RuntimeId, WorkspaceMode, build_discovery, build_record, build_thread_grant,
    commit_thread_key, create_device, create_local_identity_bundle, relay_auth_digest,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

/// History notices emitted on thread creation so the timeline spans more than one store page.
const HISTORY_NOTICES: usize = 2;

/// What the fake account relay's blob storage does with the next reservation.
#[derive(Clone, Copy, PartialEq)]
enum Storage {
    Available,
    Quota,
    /// A relay without object storage answers blob requests with an untagged `unknown_type`.
    Absent,
    /// A (compromised) relay that points the upload at another origin.
    ForeignUrl,
}

#[derive(Default)]
struct BlobServer {
    /// Every `blob_put` / `blob_commit` frame the client sent, in order.
    frames: Vec<Value>,
    /// blob id -> one-time ticket handed out for it.
    tickets: HashMap<String, String>,
    /// blob id -> ciphertext accepted by `PUT /v0/blobs/{blob}`.
    objects: HashMap<String, Vec<u8>>,
    /// Requests the HTTP side refused (wrong ticket, wrong path, ...).
    refused_puts: usize,
}

/// A bucket on this computer. `answer` replaces the answer to one kind of request.
#[derive(Default)]
struct Bucket {
    objects: HashMap<String, Vec<u8>>,
    requests: Vec<String>,
    answer: Option<(&'static str, &'static str)>,
}

async fn serve_bucket(bucket: Arc<Mutex<Bucket>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut http, _)) = listener.accept().await {
            let mut request = Vec::new();
            let mut chunk = [0u8; 8192];
            let (head, body) = loop {
                let n = http.read(&mut chunk).await.unwrap();
                request.extend_from_slice(&chunk[..n]);
                let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                let head = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                let length = head.split("content-length: ").nth(1).map_or(0, |rest| rest.lines().next().unwrap().parse().unwrap());
                if request.len() >= end + 4 + length {
                    break (String::from_utf8_lossy(&request[..end]).into_owned(), request[end + 4..].to_vec());
                }
            };
            assert!(head.contains("AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE1/"));
            let mut line = head.split(' ');
            let (method, path) = (line.next().unwrap().to_owned(), line.next().unwrap().to_owned());
            let (status, answer) = {
                let mut bucket = bucket.lock().unwrap();
                bucket.requests.push(format!("{method} {path}"));
                match bucket.answer {
                    Some((only, status)) if only == method => (status, Vec::new()),
                    _ if method == "PUT" => {
                        bucket.objects.insert(path, body);
                        ("200 OK", Vec::new())
                    }
                    _ if method == "DELETE" => {
                        bucket.objects.remove(&path);
                        ("204 No Content", Vec::new())
                    }
                    _ => bucket.objects.get(&path).map_or(("404 Not Found", Vec::new()), |object| ("200 OK", object.clone())),
                }
            };
            let head = format!("HTTP/1.1 {status}\r\nLocation: /elsewhere\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", answer.len());
            let _ = http.write_all(&[head.as_bytes(), &answer].concat()).await;
        }
    });
    origin
}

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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_attachments_are_sealed_uploaded_and_referenced_from_the_send_command() {
    run_attachment_flow(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_attachment_exchanges_name_the_thread_when_the_relay_binds_blobs_to_threads() {
    run_attachment_flow(true).await;
}

async fn run_attachment_flow(thread_scoped: bool) {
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
    let blob_server: Arc<Mutex<BlobServer>> = Arc::new(Mutex::new(BlobServer::default()));
    let blob_server_ws = Arc::clone(&blob_server);
    let blob_server_http = Arc::clone(&blob_server);
    let account_rows: Arc<Mutex<Vec<String>>> = Arc::default();
    let account_rows_srv = Arc::clone(&account_rows);
    let storage: Arc<Mutex<Storage>> = Arc::new(Mutex::new(Storage::Available));
    let storage_srv = Arc::clone(&storage);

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
                "login": "logged_in",
                "healthy": true,
                "version": "2.1.48",
                "models": [{ "id": "claude-sonnet-4-6", "label": "Claude Sonnet 4.6", "default": true }]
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

        // Every later connection to the same origin is the account service's blob upload endpoint.
        tokio::spawn(async move {
            while let Ok((mut http, _)) = listener.accept().await {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 8192];
                let header_end = loop {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                    let n = http.read(&mut tmp).await.unwrap();
                    assert!(n > 0, "upload connection closed before its headers");
                    buf.extend_from_slice(&tmp[..n]);
                };
                let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let mut lines = head.split("\r\n");
                let request_line = lines.next().unwrap_or_default().to_owned();
                let headers: HashMap<String, String> = lines
                    .filter_map(|l| l.split_once(':'))
                    .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned()))
                    .collect();
                let len: usize = headers
                    .get("content-length")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                let mut body = buf[header_end + 4..].to_vec();
                while body.len() < len {
                    let n = http.read(&mut tmp).await.unwrap();
                    assert!(n > 0, "upload connection closed mid-body");
                    body.extend_from_slice(&tmp[..n]);
                }
                let blob = request_line
                    .strip_prefix("PUT /v0/blobs/")
                    .and_then(|rest| rest.strip_suffix(" HTTP/1.1"))
                    .unwrap_or_default()
                    .to_owned();
                let status = {
                    let mut srv = blob_server_http.lock().unwrap();
                    let ticket_ok = srv.tickets.get(&blob).is_some_and(|ticket| {
                        headers.get("authorization") == Some(&format!("Bosun-Ticket {ticket}"))
                    });
                    // Object storage is content-addressed: it only keeps what hashes to its name.
                    if ticket_ok && b64u(&bosun_crypto::sha256(&body)) == blob {
                        srv.objects.insert(blob, body);
                        "201 Created"
                    } else {
                        srv.refused_puts += 1;
                        "403 Forbidden"
                    }
                };
                let _ = http
                    .write_all(
                        format!(
                            "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await;
            }
        });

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
                "threadDelete": thread_scoped,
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

        while let Some(Ok(msg)) = ws.next().await {
            let Message::Text(text) = msg else { continue };
            let frame: Value = serde_json::from_str(text.as_str()).unwrap();
            let frame_type = frame["t"].as_str().unwrap_or_default().to_owned();
            if frame_type == "blob_put" || frame_type == "blob_commit" {
                let id = frame["id"].clone();
                let blob = frame["blob"].as_str().unwrap_or_default().to_owned();
                let reply = {
                    let mut srv = blob_server_ws.lock().unwrap();
                    srv.frames.push(frame.clone());
                    let mode = *storage_srv.lock().unwrap();
                    if mode == Storage::Absent {
                        json!({ "v": 0, "t": "error", "code": "unknown_type" })
                    } else if frame_type == "blob_commit" {
                        if srv.objects.contains_key(&blob) {
                            json!({
                                "v": 0, "t": "blob_committed", "id": id, "blob": blob,
                                "expiresAt": 4_102_444_800_000_u64,
                            })
                        } else {
                            json!({ "v": 0, "t": "rejected", "id": id, "code": "blob_missing" })
                        }
                    } else if mode == Storage::Quota {
                        json!({ "v": 0, "t": "rejected", "id": id, "code": "quota" })
                    } else {
                        let ticket = b64u(&random_bytes::<32>());
                        srv.tickets.insert(blob.clone(), ticket.clone());
                        let origin = if mode == Storage::ForeignUrl {
                            "http://127.0.0.1:9".to_owned()
                        } else {
                            format!("http://{addr}")
                        };
                        json!({
                            "v": 0, "t": "blob_put_ticket", "id": id, "blob": blob,
                            "url": format!("{origin}/v0/blobs/{blob}"),
                            "ticket": ticket, "expiresAt": 4_102_444_800_000_u64,
                        })
                    }
                };
                ws.send(Message::Text(reply.to_string().into())).await.unwrap();
                continue;
            }
            if frame_type == "devs" {
                let known = server_entries.len();
                let end = json!({ "v": 0, "t": "devs_end", "account": server_account, "after": known, "count": 0, "next": known, "more": false, "head": known });
                ws.send(Message::Text(end.to_string().into())).await.unwrap();
            }
            if frame_type == "accts" {
                let end = json!({ "v": 0, "t": "accts_end", "account": server_account, "count": 0, "next": "AAAAAAAAAAE", "more": false });
                ws.send(Message::Text(end.to_string().into())).await.unwrap();
            }
            if frame_type == "acct" {
                account_rows_srv.lock().unwrap().push(text.to_string());
            }
            if frame_type != "cmd" {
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
                                "tool": "command",
                                "title": format!("Run step {n}"),
                                "command": format!("make step-{n}"),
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
                            "attachments": body.get("attachments").cloned().unwrap_or_else(|| json!([])),
                        }),
                        native: None,
                    });
                    if body["text"] == "start a run" {
                        new_bodies.push(RecordBody {
                            item: "run_live_1".into(),
                            kind: "run".into(),
                            run: Some("run_live_1".into()),
                            ts: 3_100,
                            status: "running".into(),
                            data: json!({}),
                            native: None,
                        });
                    }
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
                    if body["bind"] != expected_bind.as_str() {
                        rejected("bind_mismatch")
                    } else if !resolved.insert(request) {
                        rejected("already_resolved")
                    } else {
                        accepted.clone()
                    }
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
        .await
        .unwrap();
    let ActionOutcome::ThreadCreated { thread_id } = created else {
        panic!("expected ThreadCreated");
    };
    wait_until("verified question + approval cards", || {
        engine.all_thread_details().get(&thread_id).is_some_and(|d| {
            d.timeline.iter().any(|it| {
                matches!(it, TimelineItemView::ApprovalRequest { request_id, .. } if request_id == "apr_live_2")
            })
        })
    })
    .await;

    let sends = || -> Vec<Value> {
        executed_ops
            .lock()
            .unwrap()
            .iter()
            .filter(|op| op["op"] == "send")
            .cloned()
            .collect()
    };
    let attachment = |name: &str, mime: &str, bytes: &[u8]| PendingAttachment {
        id: format!("att_{name}"),
        filename: name.to_owned(),
        mime_type: mime.to_owned(),
        byte_len: bytes.len(),
        preview: None,
        bytes: Some(bytes.to_vec()),
    };
    let upload_error_code = |err: EngineError| match err {
        EngineError::AttachmentUpload { code, .. } => code,
        other => panic!("expected AttachmentUpload, got {other:?}"),
    };

    // 1. Send with two attachments: one spanning several 64 KiB chunks, one tiny.
    let log_bytes: Vec<u8> = (0..150_000u32).map(|i| (i % 251) as u8).collect();
    let png_bytes = b"\x89PNG\r\n\x1a\nnot really a picture".to_vec();
    // The first file is stored as soon as it is added, so the message names it without its bytes.
    let mut early = attachment("build.log", "text/plain", &log_bytes);
    engine
        .dispatch(ClientAction::UploadAttachment { thread_id: thread_id.clone(), attachment: early.clone() })
        .await
        .unwrap();
    assert_eq!(blob_server.lock().unwrap().objects.len(), 1);
    assert!(sends().is_empty());
    early.bytes = None;
    engine
        .dispatch(ClientAction::SendMessage {
            thread_id: thread_id.clone(),
            text: "See the attached log".into(),
            attachments: vec![
                early,
                attachment("shot.png", "image/png", &png_bytes),
            ],
        })
        .await
        .unwrap();
    let sent = sends();
    assert_eq!(sent.len(), 1, "exactly one send command reaches the daemon");
    assert_eq!(sent[0]["delivery"], "new");
    assert_eq!(sent[0]["text"], "See the attached log");
    let refs = sent[0]["attachments"]
        .as_array()
        .expect("send carries attachment references");
    assert_eq!(refs.len(), 2);
    for (reference, (name, mime, plain)) in refs.iter().zip([
        ("build.log", "text/plain", &log_bytes),
        ("shot.png", "image/png", &png_bytes),
    ]) {
        assert_eq!(reference["id"], format!("att_{name}"));
        assert_eq!(reference["name"], name);
        // The daemon's own test reads this file with the parser that refuses an incomplete entry.
        let accepted: Value = serde_json::from_str(include_str!(
            "../../../../../packages/client-core/src/models/message-attachment.case.json"
        ))
        .unwrap();
        for (key, value) in accepted.as_object().unwrap().iter().filter(|(key, _)| *key != "_") {
            assert_eq!(
                std::mem::discriminant(&reference[key]),
                std::mem::discriminant(value),
                "{key}"
            );
        }
        assert_eq!(reference["mime"], mime);
        assert_eq!(reference["size"], plain.len());
        let parsed: BlobReference = serde_json::from_value(json!({
            "blob": reference["blob"], "fileKey": reference["fileKey"], "size": reference["size"],
        }))
        .unwrap();
        let srv = blob_server.lock().unwrap();
        let stored = srv
            .objects
            .get(&parsed.blob)
            .expect("ciphertext was uploaded and kept");
        // Storage holds ciphertext only: the plaintext is nowhere in the object...
        let probe = &plain[..plain.len().min(24)];
        assert!(!stored.windows(probe.len()).any(|w| w == probe));
        // ...and the reference inside the encrypted command is what decrypts it.
        assert_eq!(&open_blob(&parsed, stored, false).unwrap(), plain);
    }
    {
        let srv = blob_server.lock().unwrap();
        assert_eq!(srv.refused_puts, 0);
        let kinds: Vec<&str> = srv.frames.iter().map(|f| f["t"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["blob_put", "blob_commit", "blob_put", "blob_commit"]);
        for frame in &srv.frames {
            assert!(frame["id"].as_str().unwrap().starts_with("blob:"));
            if thread_scoped {
                assert_eq!(frame["thread"], thread_id.as_str(), "scoped accounts name the thread");
            } else {
                assert!(frame.get("thread").is_none(), "unscoped accounts must not send `thread`");
            }
            assert!(frame.get("fileKey").is_none() && frame.get("key").is_none());
        }
        let first_put = &srv.frames[0];
        assert_eq!(
            first_put["bytes"].as_u64().unwrap() as usize,
            srv.objects[first_put["blob"].as_str().unwrap()].len(),
            "the reservation states the ciphertext size"
        );
    }

    // 2. Queue with an attachment travels the same way with `delivery: "queue"`.
    engine
        .dispatch(ClientAction::QueueMessage {
            thread_id: thread_id.clone(),
            text: "Then look at this one".into(),
            attachments: vec![attachment("next.txt", "text/plain", b"queued file")],
        })
        .await
        .unwrap();
    let sent = sends();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1]["delivery"], "queue");
    assert_eq!(sent[1]["attachments"][0]["name"], "next.txt");
    assert_eq!(sent[1]["attachments"][0]["size"], 11);

    // 3. Every failure sends NOTHING: no send command, no partial message.
    let frames_before = blob_server.lock().unwrap().frames.len();
    let err = engine
        .dispatch(ClientAction::SendMessage {
            thread_id: thread_id.clone(),
            text: "content never arrived".into(),
            attachments: vec![PendingAttachment {
                id: "att_meta".into(),
                filename: "meta-only.bin".into(),
                mime_type: "application/octet-stream".into(),
                byte_len: 9,
                preview: None,
                bytes: None,
            }],
        })
        .await
        .unwrap_err();
    assert_eq!(upload_error_code(err), "missing_bytes");
    assert_eq!(
        blob_server.lock().unwrap().frames.len(),
        frames_before,
        "nothing was reserved"
    );

    *storage.lock().unwrap() = Storage::Quota;
    let err = engine
        .dispatch(ClientAction::SendMessage {
            thread_id: thread_id.clone(),
            text: "over quota".into(),
            attachments: vec![attachment("big.bin", "application/octet-stream", b"0123456789")],
        })
        .await
        .unwrap_err();
    assert_eq!(upload_error_code(err), "quota");

    *storage.lock().unwrap() = Storage::ForeignUrl;
    let objects_before = blob_server.lock().unwrap().objects.len();
    let err = engine
        .dispatch(ClientAction::SendMessage {
            thread_id: thread_id.clone(),
            text: "ticket must not leave the account origin".into(),
            attachments: vec![attachment("secret.txt", "text/plain", b"do not leak")],
        })
        .await
        .unwrap_err();
    assert_eq!(upload_error_code(err), "rejected");
    assert_eq!(blob_server.lock().unwrap().objects.len(), objects_before);

    *storage.lock().unwrap() = Storage::Absent;
    let started = std::time::Instant::now();
    let err = engine
        .dispatch(ClientAction::QueueMessage {
            thread_id: thread_id.clone(),
            text: "no storage on this server".into(),
            attachments: vec![attachment("x.txt", "text/plain", b"x")],
        })
        .await
        .unwrap_err();
    assert_eq!(upload_error_code(err), "storage_unavailable");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "a relay without storage must fail the upload at once, not after the exchange timeout"
    );

    assert_eq!(sends().len(), 2, "no failed attempt produced a send command");

    // 4. Text-only sends are untouched: no blob exchange, no `attachments` field.
    *storage.lock().unwrap() = Storage::Available;
    let frames_before = blob_server.lock().unwrap().frames.len();
    engine
        .dispatch(ClientAction::SendMessage {
            thread_id: thread_id.clone(),
            text: "plain text".into(),
            attachments: vec![],
        })
        .await
        .unwrap();
    let sent = sends();
    assert_eq!(sent.len(), 3);
    assert!(sent[2].get("attachments").is_none());
    assert_eq!(blob_server.lock().unwrap().frames.len(), frames_before);

    // 5. A steer names the run it is meant for and carries its files. Without a run nothing is uploaded.
    let steer = || ClientAction::SteerMessage {
        thread_id: thread_id.clone(),
        text: "use this one instead".into(),
        attachments: vec![attachment("steer.txt", "text/plain", b"steered")],
    };
    let err = engine.dispatch(steer()).await.unwrap_err();
    assert!(matches!(err, EngineError::CommandRejected(ref r) if r == "stale_run"));
    assert_eq!(blob_server.lock().unwrap().frames.len(), frames_before);
    engine
        .dispatch(ClientAction::SendMessage {
            thread_id: thread_id.clone(),
            text: "start a run".into(),
            attachments: vec![],
        })
        .await
        .unwrap();
    wait_until("the running run", || {
        engine.all_thread_details().get(&thread_id).is_some_and(|d| d.is_running)
    })
    .await;
    engine.dispatch(steer()).await.unwrap();
    let sent = sends();
    assert_eq!(sent.len(), 5);
    assert_eq!(sent[4]["delivery"], "steer");
    assert_eq!(sent[4]["expectedRun"], "run_live_1");
    assert_eq!(sent[4]["attachments"][0]["name"], "steer.txt");

    // 6. The account's own bucket.
    let bucket: Arc<Mutex<Bucket>> = Arc::default();
    let origin = serve_bucket(Arc::clone(&bucket)).await;
    let secret = "a-secret/that+never=leaves";
    let draft = |allow_local: bool| -> S3Draft {
        serde_json::from_value(json!({
            "provider": "minio", "endpoint": format!("{origin}/"), "region": "us-east-1", "bucket": "my-files", "prefix": "bosun/",
            "accessKeyId": " AKIAEXAMPLE1 ", "secretAccessKey": secret, "forcePathStyle": true, "allowInsecureLocal": allow_local,
        }))
        .unwrap()
    };
    let storage_view = || engine.state().settings.storage.expect("the settings of the account were read");
    wait_until("the account settings", || engine.state().settings.storage.is_some()).await;
    assert_eq!(storage_view().mode, StorageMode::Server);
    let test = async |draft| match engine.dispatch(ClientAction::TestStorage { draft, rotate_only: false }).await.unwrap() {
        ActionOutcome::StorageTested { failed, .. } => failed,
        other => panic!("{other:?}"),
    };
    let answer = |answer| bucket.lock().unwrap().answer = answer;
    assert_eq!(test(None).await, Some(("put", "invalid_config")));
    assert_eq!(test(Some(draft(false))).await, Some(("put", "insecure_http")));
    assert!(bucket.lock().unwrap().requests.is_empty());
    answer(Some(("GET", "403 Forbidden")));
    assert_eq!(test(Some(draft(true))).await, Some(("get", "access_denied")));
    answer(Some(("DELETE", "403 Forbidden")));
    assert_eq!(test(Some(draft(true))).await, Some(("delete", "access_denied")));
    answer(Some(("PUT", "307 Temporary Redirect")));
    assert_eq!(test(Some(draft(true))).await, Some(("put", "redirect_blocked")));
    answer(None);
    bucket.lock().unwrap().objects.clear();
    assert_eq!(test(Some(draft(true))).await, None);
    assert!(bucket.lock().unwrap().objects.is_empty(), "a test leaves nothing behind");

    engine.dispatch(ClientAction::SaveStorage { draft: draft(true), rotate_only: false }).await.unwrap();
    let saved = storage_view();
    assert_eq!((saved.mode, saved.last_failure.as_ref()), (StorageMode::UserS3, None));
    let config = saved.config.unwrap();
    assert_eq!((config.endpoint.as_str(), config.access_key_id_mask.as_str()), (origin.as_str(), "AKIA••••PLE1"));

    let relay_frames = blob_server.lock().unwrap().frames.len();
    let send = |text: &str, name: &str, bytes: &[u8]| ClientAction::SendMessage {
        thread_id: thread_id.clone(),
        text: text.into(),
        attachments: vec![attachment(name, "text/plain", bytes)],
    };
    engine.dispatch(send("in my bucket", "own.txt", &log_bytes)).await.unwrap();
    assert_eq!(blob_server.lock().unwrap().frames.len(), relay_frames, "the server is not asked for storage");
    let sent = sends();
    let reference = &sent[5]["attachments"][0];
    assert_eq!(reference["storageId"], config.storage_id);
    {
        let bucket = bucket.lock().unwrap();
        let (path, stored) = bucket.objects.iter().next().unwrap();
        assert!(path.starts_with("/my-files/bosun/"), "{path}");
        assert!(!stored.windows(24).any(|part| part == &log_bytes[..24]));
    }
    let item = || {
        engine.all_thread_details().get(&thread_id)?.timeline.iter().find_map(|item| match item {
            TimelineItemView::UserMessage { id, text, .. } if text == "in my bucket" && id.starts_with("itm_daemon") => Some(id.clone()),
            _ => None,
        })
    };
    wait_until("the message", || item().is_some()).await;
    let read = || ClientAction::ReadAttachment { thread_id: thread_id.clone(), item_id: item().unwrap(), attachment_id: "att_own.txt".into() };
    let ActionOutcome::ProjectFile { bytes, .. } = engine.dispatch(read()).await.unwrap() else { panic!("expected a file") };
    assert_eq!(bytes, log_bytes);

    // Nothing is sent when the bucket refuses the file, and the settings say why.
    answer(Some(("PUT", "403 Forbidden")));
    assert_eq!(upload_error_code(engine.dispatch(send("refused", "no.txt", b"no")).await.unwrap_err()), "own_storage");
    assert_eq!(sends().len(), 6);
    assert_eq!(storage_view().last_failure.as_deref(), Some("access_denied"));
    answer(None);

    // While it is paused, new files go to the server and old ones still open.
    engine.dispatch(ClientAction::SwitchStorage { enabled: false }).await.unwrap();
    assert_eq!(storage_view().mode, StorageMode::UserS3Paused);
    engine.dispatch(send("on the server", "server.txt", b"server")).await.unwrap();
    assert!(sends()[6]["attachments"][0].get("storageId").is_none());
    engine.dispatch(read()).await.unwrap();
    assert_eq!(storage_view().last_failure, None);

    let shown = serde_json::to_string(&engine.state()).unwrap();
    let rows = account_rows.lock().unwrap().join("\n");
    for private in [secret, "AKIAEXAMPLE1"] {
        assert!(!shown.contains(private) && !rows.contains(private));
        assert!(!format!("{:?}", ClientAction::SaveStorage { draft: draft(true), rotate_only: false }).contains(private));
    }

    engine.dispatch(ClientAction::DeleteStorage).await.unwrap();
    assert_eq!((storage_view().mode, storage_view().config), (StorageMode::Server, None));
    let gone = engine.dispatch(read()).await.unwrap_err();
    assert!(matches!(gone, EngineError::CommandRejected(ref code) if code == "unsupported_storage"));

    server_task.abort();
    drop(engine);
    let _ = std::fs::remove_dir_all(&live_dir);
}
