//! Live-mode artifacts over a loopback Relay + object storage.
//!
//! A machine seals an artifact (BSB0), stores the ciphertext and publishes a signed `artifact`
//! record. These tests prove that `ClientEngine` in Live mode:
//! 1. shows one card per artifact and only ever moves it forward (newer version, deletion);
//! 2. downloads the object through `blob_get` + the presigned link, and returns content only when
//!    the ciphertext, its length and the plaintext hash all match the signed record;
//! 3. refuses unsafe download links before any request is made, never sends a credential to the
//!    link, and never shows or serves content that failed verification;
//! 4. serves verified content from a loopback preview session (`OpenArtifact`).

mod support;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bosun_client_core::{
    ActionOutcome, ArtifactSessionInfo, ClientAction, ClientEngine, ConnectionState,
    CreateThreadRequest, EngineError, LiveEngineConfig, TimelineItemView, build_signed_command,
    open_signed_command,
};
use bosun_crypto::{
    BlobReference, b64u, ed25519_verify, from_b64u_fixed, genesis_hash, random_bytes, seal_blob,
    sha256,
};
use bosun_protocol::{
    ArtifactKind, CommandEnvelope, DeviceList, DeviceRole, PermissionMode, RecordBody,
    RelayAuthChallenge, RelayAuthMode, RuntimeId, WorkspaceMode, build_discovery, build_record,
    build_thread_grant, commit_thread_key, create_device, create_local_identity_bundle,
    relay_auth_digest,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::{accept_async, tungstenite::Message};

const FAR_FUTURE_MS: u64 = 4_102_444_800_000;

/// How the fake account relay answers the next `blob_get`.
#[derive(Clone, PartialEq)]
enum Relay {
    /// A presigned link to the loopback object storage.
    Serve,
    /// A relay without object storage answers blob requests with an untagged `unknown_type`.
    Absent,
    /// `rejected` with this code.
    Reject(&'static str),
    /// A (compromised) relay that hands out this link instead. `{port}` and `{blob}` are filled in.
    Link(&'static str),
    /// A link that expired before it arrived.
    Expired,
    /// An answer naming another object.
    OtherBlob,
}

#[derive(Default)]
struct ObjectStorage {
    /// blob id -> ciphertext as stored.
    objects: HashMap<String, Vec<u8>>,
    /// Serve these objects with one byte flipped (same length).
    tampered: bool,
    /// Lower-cased header blocks of every request that reached the storage.
    requests: Vec<String>,
    /// Waits this long before it answers.
    delay: Duration,
}

/// The machine that made the artifacts, as far as it answers `fs.readAttachment`.
#[derive(Default)]
struct Machine {
    /// What it sends back. Without one it has no such file.
    copy: Option<Vec<u8>>,
    reads: usize,
}

struct Harness {
    engine: ClientEngine,
    thread_id: String,
    relay: Arc<Mutex<Relay>>,
    /// Every `blob_get` frame the client sent, in order.
    blob_gets: Arc<Mutex<Vec<Value>>>,
    storage: Arc<Mutex<ObjectStorage>>,
    machine: Arc<Mutex<Machine>>,
    records: mpsc::UnboundedSender<RecordBody>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    live_dir: PathBuf,
    /// Builds what the engine was started with (a cold restart reuses it).
    config: Box<dyn Fn() -> LiveEngineConfig + Send + Sync>,
    settled: usize,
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

fn artifact_code(err: EngineError) -> String {
    match err {
        EngineError::ArtifactLoad { code, .. } => code,
        other => panic!("expected ArtifactLoad, got {other:?}"),
    }
}

/// What a machine publishes for one sealed artifact version.
fn active_record(
    artifact: &str,
    version: u64,
    title: &str,
    kind: &str,
    reference: &BlobReference,
    plaintext_sha256: &str,
) -> RecordBody {
    let mut data = json!({
        "artifact": artifact, "version": version, "state": "active", "title": title,
        "artifactKind": kind, "bytes": reference.size, "sha256": plaintext_sha256,
        "blob": reference.blob, "fileKey": reference.file_key, "replies": false,
        "updatedAt": 1_765_000_100_000_u64 + version,
    });
    if kind == "site" {
        data["entry"] = json!("index.html");
        data["files"] = json!(2);
    }
    RecordBody {
        item: artifact.to_owned(),
        kind: "artifact".into(),
        run: None,
        ts: 5_000 + version as i64,
        status: "completed".into(),
        data,
        native: None,
    }
}

fn deleted_record(artifact: &str, version: u64, title: &str, kind: &str) -> RecordBody {
    RecordBody {
        item: artifact.to_owned(),
        kind: "artifact".into(),
        run: None,
        ts: 5_000 + version as i64,
        status: "cancelled".into(),
        data: json!({
            "artifact": artifact, "version": version, "state": "deleted", "title": title,
            "artifactKind": kind, "updatedAt": 1_765_000_100_000_u64 + version,
        }),
        native: None,
    }
}

fn make_ustar_header(name: &str, size: usize) -> [u8; 512] {
    let mut h = [0u8; 512];
    h[..name.len()].copy_from_slice(name.as_bytes());
    h[100..108].copy_from_slice(b"0000644\0");
    h[108..116].copy_from_slice(b"0000000\0");
    h[116..124].copy_from_slice(b"0000000\0");
    h[124..136].copy_from_slice(format!("{size:011o}\0").as_bytes());
    h[136..148].copy_from_slice(b"00000000000\0");
    h[156] = b'0';
    h[257..263].copy_from_slice(b"ustar\0");
    h[263..265].copy_from_slice(b"00");
    h[148..156].fill(b' ');
    let sum: u64 = h.iter().map(|&b| u64::from(b)).sum();
    h[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    h
}

fn build_tar(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    for &(name, data) in entries {
        out.extend_from_slice(&make_ustar_header(name, data.len()));
        out.extend_from_slice(data);
        out.resize(out.len() + (512 - data.len() % 512) % 512, 0);
    }
    out.resize(out.len() + 1024, 0);
    out
}

/// Plain HTTP GET against a loopback preview session. `None` when nothing listens any more.
async fn http_get(url: &str) -> Option<(u16, String)> {
    let rest = url.strip_prefix("http://").expect("loopback http url").to_owned();
    tokio::task::spawn_blocking(move || {
        let (authority, path) = rest.split_once('/').unwrap();
        let mut stream = std::net::TcpStream::connect(authority).ok()?;
        stream
            .write_all(
                format!("GET /{path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .ok()?;
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).ok()?;
        let text = String::from_utf8_lossy(&raw).into_owned();
        let (head, body) = text.split_once("\r\n\r\n")?;
        let status = head.split_whitespace().nth(1)?.parse().ok()?;
        Some((status, body.to_owned()))
    })
    .await
    .unwrap()
}

impl Harness {
    async fn start(thread_scoped: bool) -> Self {
        Self::start_with(thread_scoped, false).await
    }

    /// `attachment_read`: the machine gives out the files that it keeps.
    async fn start_with(thread_scoped: bool, attachment_read: bool) -> Self {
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

        let relay: Arc<Mutex<Relay>> = Arc::new(Mutex::new(Relay::Serve));
        let relay_srv = Arc::clone(&relay);
        let blob_gets: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let blob_gets_srv = Arc::clone(&blob_gets);
        let storage: Arc<Mutex<ObjectStorage>> = Arc::new(Mutex::new(ObjectStorage::default()));
        let storage_http = Arc::clone(&storage);
        let machine: Arc<Mutex<Machine>> = Arc::default();
        let machine_srv = Arc::clone(&machine);
        let (records, mut records_rx) = mpsc::unbounded_channel::<RecordBody>();

        // --- object storage: an arbitrary host as far as the client is concerned -----------
        let object_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let object_addr = object_listener.local_addr().unwrap();
        let object_task = tokio::spawn(async move {
            while let Ok((mut http, _)) = object_listener.accept().await {
                let storage = Arc::clone(&storage_http);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        match http.read(&mut tmp).await {
                            Ok(n) if n > 0 => buf.extend_from_slice(&tmp[..n]),
                            _ => return,
                        }
                    }
                    let head = String::from_utf8_lossy(&buf).to_ascii_lowercase();
                    let raw_head = String::from_utf8_lossy(&buf).into_owned();
                    let blob = raw_head
                        .strip_prefix("GET /objects/")
                        .and_then(|rest| rest.split(['?', ' ']).next())
                        .unwrap_or_default()
                        .to_owned();
                    let delay = {
                        let mut store = storage.lock().unwrap();
                        store.requests.push(head);
                        store.delay
                    };
                    tokio::time::sleep(delay).await;
                    let body = {
                        let store = storage.lock().unwrap();
                        let tampered = store.tampered;
                        store.objects.get(&blob).cloned().map(|mut bytes| {
                            if tampered {
                                let last = bytes.len() - 1;
                                bytes[last] ^= 0x01;
                            }
                            bytes
                        })
                    };
                    let response = match body {
                        Some(bytes) => {
                            let mut out = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                bytes.len()
                            )
                            .into_bytes();
                            out.extend_from_slice(&bytes);
                            out
                        }
                        None => b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .to_vec(),
                    };
                    let _ = http.write_all(&response).await;
                });
            }
        });

        let disc_env = build_discovery(
            &account_id,
            &machine_id,
            1,
            "k1",
            &bundle.account_key_secret,
            &json!({
                "name": "Artifact Mac",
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
                "attachmentRead": attachment_read,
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
        let object_port = object_addr.port();

        let relay_task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = accept_async(stream).await.unwrap();

            // --- relay challenge/auth handshake --------------------------------------------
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

            // Single live thread: (thread id, thread key, next seq, prev hash).
            let mut thread_chain: Option<(String, [u8; 32], u64, [u8; 32])> = None;
            loop {
                let mut new_bodies: Vec<RecordBody> = Vec::new();
                tokio::select! {
                    published = records_rx.recv() => {
                        let Some(body) = published else { break };
                        new_bodies.push(body);
                    }
                    incoming = ws.next() => {
                        let Some(Ok(msg)) = incoming else { break };
                        let Message::Text(text) = msg else { continue };
                        let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                        let frame_type = frame["t"].as_str().unwrap_or_default().to_owned();
                        if frame_type == "blob_get" {
                            let id = frame["id"].clone();
                            let blob = frame["blob"].as_str().unwrap_or_default().to_owned();
                            blob_gets_srv.lock().unwrap().push(frame.clone());
                            let mode = relay_srv.lock().unwrap().clone();
                            let link = |template: &str| {
                                template
                                    .replace("{port}", &object_port.to_string())
                                    .replace("{blob}", &blob)
                            };
                            let reply = match mode {
                                Relay::Absent => json!({ "v": 0, "t": "error", "code": "unknown_type" }),
                                Relay::Reject(code) => {
                                    json!({ "v": 0, "t": "rejected", "id": id, "code": code })
                                }
                                Relay::Serve => json!({
                                    "v": 0, "t": "blob_get_url", "id": id, "blob": blob,
                                    "url": link("http://127.0.0.1:{port}/objects/{blob}?X-Amz-Signature=bearer-secret"),
                                    "expiresAt": FAR_FUTURE_MS,
                                }),
                                Relay::Link(template) => json!({
                                    "v": 0, "t": "blob_get_url", "id": id, "blob": blob,
                                    "url": link(template), "expiresAt": FAR_FUTURE_MS,
                                }),
                                Relay::Expired => json!({
                                    "v": 0, "t": "blob_get_url", "id": id, "blob": blob,
                                    "url": link("http://127.0.0.1:{port}/objects/{blob}"),
                                    "expiresAt": 1_000_u64,
                                }),
                                Relay::OtherBlob => json!({
                                    "v": 0, "t": "blob_get_url", "id": id,
                                    "blob": b64u(&[9u8; 32]),
                                    "url": link("http://127.0.0.1:{port}/objects/{blob}"),
                                    "expiresAt": FAR_FUTURE_MS,
                                }),
                            };
                            ws.send(Message::Text(reply.to_string().into())).await.unwrap();
                            continue;
                        }
                        if frame_type != "cmd" {
                            continue;
                        }
                        let env: CommandEnvelope = serde_json::from_value(frame).unwrap();
                        let body = open_signed_command(&env, &client_sign_pk, &machine_for_server)
                            .expect("client cmd must verify & decrypt");
                        let mut post_grants: Vec<Value> = Vec::new();
                        let copy = (body["op"] == "fs.readAttachment").then(|| {
                            let mut machine = machine_srv.lock().unwrap();
                            machine.reads += 1;
                            machine.copy.clone()
                        });
                        if let Some(Some(bytes)) = &copy {
                            for (seq, part) in bytes.chunks(65_536).enumerate() {
                                let frame = build_signed_command(
                                    &machine_for_server, &client_dev, &client_box_pk,
                                    &format!("res_{}", b64u(&random_bytes::<12>())),
                                    &json!({ "op": "result_frame", "replyTo": env.id, "seq": seq, "data": b64u(part) }),
                                )
                                .unwrap();
                                ws.send(Message::Text(serde_json::to_string(&frame).unwrap().into())).await.unwrap();
                            }
                        }
                        let reply_body = if body["op"] == "thread_create" {
                            let tid = body["thread"].as_str().unwrap().to_owned();
                            let tnonce = body["nonce"].as_str().unwrap().to_owned();
                            let tkey = random_bytes::<32>();
                            let committed = commit_thread_key(
                                &server_account, &tid, &tnonce, "k1", tkey, 0, &machine_for_server,
                            )
                            .unwrap();
                            post_grants =
                                build_thread_grant(&committed, &server_list, &machine_for_server)
                                    .unwrap();
                            thread_chain = Some((tid, tkey, 1, genesis_hash()));
                            new_bodies.push(RecordBody {
                                item: "itm_thread".into(),
                                kind: "thread".into(),
                                run: None,
                                ts: 1_000,
                                status: "completed".into(),
                                data: json!({
                                    "mode": "auto_edit", "runtime": "claude",
                                    "title": "Artifact Thread",
                                }),
                                native: None,
                            });
                            json!({
                                "op": "command_result", "replyTo": env.id,
                                "outcome": "accepted", "disposition": "applied",
                            })
                        } else if let Some(Some(bytes)) = &copy {
                            json!({
                                "op": "command_result", "replyTo": env.id,
                                "outcome": "accepted", "disposition": "applied",
                                "blob": { "format": "blob", "count": bytes.len().div_ceil(65_536), "bytes": bytes.len(), "sha256": b64u(&sha256(bytes)) },
                                "file": { "truncated": false },
                            })
                        } else {
                            json!({
                                "op": "command_result", "replyTo": env.id,
                                "outcome": "rejected",
                                "reason": if copy.is_some() { "not_found" } else { "unsupported_op" },
                            })
                        };
                        let reply_id = format!("res_{}", b64u(&random_bytes::<12>()));
                        let reply_env = build_signed_command(
                            &machine_for_server, &client_dev, &client_box_pk, &reply_id, &reply_body,
                        )
                        .unwrap();
                        ws.send(Message::Text(serde_json::to_string(&reply_env).unwrap().into()))
                            .await
                            .unwrap();
                        for g in post_grants {
                            ws.send(Message::Text(g.to_string().into())).await.unwrap();
                        }
                    }
                }
                if let Some((tid, tkey, next_seq, prev)) = thread_chain.as_mut() {
                    for rb in &new_bodies {
                        let (rec_env, hash) = build_record(
                            tid, 0, *next_seq, prev, rb, "k1", tkey, &machine_for_server, None,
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
            "bosun-live-artifacts-test-{}",
            b64u(&random_bytes::<8>())
        ));
        // A loopback `ws://` relay means a loopback `http://` account service, the only setup in
        // which plain-HTTP loopback download links are followed.
        let relay_url = format!("ws://{addr}/v0/ws");
        let credentials = Arc::new(bosun_client_core::MemoryCredentialStore::new());
        let config: Box<dyn Fn() -> LiveEngineConfig + Send + Sync> = {
            let (live_dir, relay_url) = (live_dir.clone(), relay_url.clone());
            let (account_id, client_id) = (account_id.clone(), client_id.clone());
            Box::new(move || LiveEngineConfig {
                data_dir: Some(live_dir.clone()),
                credentials: credentials.clone(),
                relay_url: relay_url.clone(),
                account_id: Some(account_id.clone()),
                email: Some("desktop-artifacts@bosun.test".into()),
                device_identity: Some(client_id.clone()),
                local_daemon_home: Some(live_dir.join("daemon")),
                ..Default::default()
            })
        };
        let engine = ClientEngine::new_live(config()).unwrap();
        engine
            .dispatch(ClientAction::ConnectLiveRelay { relay_url })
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
                title: Some("Artifact Thread".into()),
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

        let mut harness = Self {
            engine,
            thread_id,
            relay,
            blob_gets,
            storage,
            machine,
            records,
            tasks: vec![relay_task, object_task],
            live_dir,
            config,
            settled: 0,
        };
        harness.publish(vec![]).await;
        harness
    }

    /// Seals `plaintext` the way a machine does and stores the ciphertext.
    fn seal(&self, plaintext: &[u8]) -> (BlobReference, String) {
        let (reference, ciphertext) = seal_blob(plaintext).unwrap();
        self.storage
            .lock()
            .unwrap()
            .objects
            .insert(reference.blob.clone(), ciphertext);
        (reference, b64u(&sha256(plaintext)))
    }

    /// Publishes the records in order and returns once the client has applied all of them (a
    /// trailing notice is the marker, so "this record changed nothing" can be asserted).
    async fn publish(&mut self, bodies: Vec<RecordBody>) {
        for body in bodies {
            self.records.send(body).unwrap();
        }
        self.settled += 1;
        let marker = format!("itm_settled_{}", self.settled);
        self.records
            .send(RecordBody {
                item: marker.clone(),
                kind: "notice".into(),
                run: None,
                ts: 9_000 + self.settled as i64,
                status: "completed".into(),
                data: json!({ "body": "settled" }),
                native: None,
            })
            .unwrap();
        let engine = self.engine.clone();
        let thread_id = self.thread_id.clone();
        wait_until("published records applied", move || {
            engine
                .all_thread_details()
                .get(&thread_id)
                .is_some_and(|d| d.timeline.iter().any(|it| it.id() == marker))
        })
        .await;
    }

    /// Seals and publishes one artifact version; returns the stored object's id.
    async fn publish_artifact(
        &mut self,
        artifact: &str,
        version: u64,
        title: &str,
        kind: &str,
        plaintext: &[u8],
    ) -> String {
        let (reference, digest) = self.seal(plaintext);
        self.publish(vec![active_record(artifact, version, title, kind, &reference, &digest)])
            .await;
        reference.blob
    }

    fn cards(&self) -> Vec<TimelineItemView> {
        self.engine
            .all_thread_details()
            .get(&self.thread_id)
            .map(|d| {
                d.timeline
                    .iter()
                    .filter(|it| matches!(it, TimelineItemView::ArtifactCard { .. }))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    fn card(&self, artifact: &str) -> Option<TimelineItemView> {
        self.cards().into_iter().find(|it| {
            matches!(it, TimelineItemView::ArtifactCard { artifact_id, .. } if artifact_id == artifact)
        })
    }

    async fn preview(&self, artifact: &str) -> Result<(u64, Option<String>, Option<String>), EngineError> {
        match self
            .engine
            .dispatch(ClientAction::LoadArtifactPreview {
                thread_id: self.thread_id.clone(),
                artifact_id: artifact.to_owned(),
            })
            .await?
        {
            ActionOutcome::ArtifactPreview {
                artifact_id,
                version,
                html,
                text,
                site: None,
            } => {
                assert_eq!(artifact_id, artifact);
                Ok((version, html, text))
            }
            other => panic!("expected ArtifactPreview, got {other:?}"),
        }
    }

    async fn open(&self, artifact: &str) -> Result<ArtifactSessionInfo, EngineError> {
        // Never launches a real browser.
        self.engine.open_artifact(self.thread_id.clone(), artifact, false).await
    }

    fn set_relay(&self, mode: Relay) {
        *self.relay.lock().unwrap() = mode;
    }

    fn blob_get_count(&self) -> usize {
        self.blob_gets.lock().unwrap().len()
    }

    fn storage_requests(&self) -> usize {
        self.storage.lock().unwrap().requests.len()
    }

    fn machine_reads(&self) -> usize {
        self.machine.lock().unwrap().reads
    }

    fn slow_storage(&self, delay: Duration) {
        self.storage.lock().unwrap().delay = delay;
    }

    /// Puts the sealed file where the daemon of this computer keeps what it uploaded.
    fn keep_here(&self, blob: &str, change: impl FnOnce(&mut Vec<u8>)) -> PathBuf {
        let mut sealed = self.storage.lock().unwrap().objects[blob].clone();
        change(&mut sealed);
        let dir = self.live_dir.join("daemon/blobs");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{blob}.enc"));
        std::fs::write(&path, sealed).unwrap();
        path
    }

    /// Opens an artifact and returns how long that took, with its text.
    async fn timed(&self, artifact: &str) -> (Duration, Result<String, String>) {
        let started = Instant::now();
        let shown = self.preview(artifact).await;
        (started.elapsed(), shown.map(|(_, _, text)| text.unwrap()).map_err(artifact_code))
    }

    fn finish(self) {
        for task in &self.tasks {
            task.abort();
        }
        drop(self.engine);
        let _ = std::fs::remove_dir_all(&self.live_dir);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn artifact_cards_follow_verified_records_and_only_move_forward() {
    let mut h = Harness::start(false).await;
    assert!(h.cards().is_empty());

    // 1. An active record shows one card with the record's metadata.
    let v1 = b"<!doctype html><h1>Report v1</h1>".to_vec();
    h.publish_artifact("art_report", 1, "Weekly report", "html", &v1).await;
    assert_eq!(
        h.cards(),
        vec![TimelineItemView::ArtifactCard {
            id: "art_report".into(),
            artifact_id: "art_report".into(),
            title: "Weekly report".into(),
            artifact_kind: ArtifactKind::Html,
            entry: None,
            files: None,
            byte_len: v1.len() as u64,
            preview_url: None,
            version: 1,
            deleted: false,
            replies: false,
            website: None,
            ts_ms: 1_765_000_100_001,
        }]
    );

    // 2. A newer version replaces it in place.
    let v2 = b"# Report v2\n\nnow markdown".to_vec();
    h.publish_artifact("art_report", 2, "Weekly report (rev)", "markdown", &v2).await;
    let cards = h.cards();
    assert_eq!(cards.len(), 1, "one card per artifact");
    assert!(matches!(
        &cards[0],
        TimelineItemView::ArtifactCard { title, artifact_kind: ArtifactKind::Markdown, byte_len, version: 2, deleted: false, .. }
            if title == "Weekly report (rev)" && *byte_len == v2.len() as u64
    ));

    // 3. An older version arriving late changes nothing.
    let before = h.cards();
    h.publish_artifact("art_report", 1, "Stale title", "html", &v1).await;
    assert_eq!(h.cards(), before);
    let (version, _, text) = h.preview("art_report").await.unwrap();
    assert_eq!((version, text.as_deref()), (2, Some("# Report v2\n\nnow markdown")));

    // 4. Records that break the protocol leave no card and change nothing.
    let (reference, digest) = h.seal(b"<p>x</p>");
    let mut zero_version = active_record("art_bad", 1, "Bad", "html", &reference, &digest);
    zero_version.data["version"] = json!(0);
    let mut foreign_item = active_record("art_report", 9, "Hijack", "html", &reference, &digest);
    foreign_item.data["artifact"] = json!("art_other");
    let mut unknown_kind = active_record("art_exe", 1, "Tool", "html", &reference, &digest);
    unknown_kind.data["artifactKind"] = json!("exe");
    h.publish(vec![zero_version, foreign_item, unknown_kind]).await;
    assert_eq!(h.cards(), before);

    // 5. Deletion keeps the card (title, kind) but nothing of the content.
    h.publish(vec![deleted_record("art_report", 3, "Weekly report (rev)", "markdown")]).await;
    let deleted = h.cards();
    assert_eq!(deleted.len(), 1);
    assert!(matches!(
        &deleted[0],
        TimelineItemView::ArtifactCard { title, artifact_kind: ArtifactKind::Markdown, entry: None, byte_len: 0, preview_url: None, version: 3, deleted: true, .. }
            if title == "Weekly report (rev)"
    ));

    // 6. An active record at the deleted version cannot bring it back; a later version can.
    h.publish_artifact("art_report", 3, "Zombie", "html", &v1).await;
    assert_eq!(h.cards(), deleted);
    assert_eq!(artifact_code(h.preview("art_report").await.unwrap_err()), "not_found");
    h.publish_artifact("art_report", 4, "Weekly report again", "html", &v1).await;
    assert!(matches!(
        h.card("art_report"),
        Some(TimelineItemView::ArtifactCard { version: 4, deleted: false, .. })
    ));

    // 7. The same holds across a restart: a refused record (stale, or invalid under the same
    //    item id) must not have replaced the stored one the card was built from.
    let (reference, digest) = h.seal(b"<p>late</p>");
    let stale = active_record("art_report", 2, "Stale again", "html", &reference, &digest);
    let mut invalid = active_record("art_report", 9, "Hijack", "html", &reference, &digest);
    invalid.data["artifact"] = json!("art_other");
    h.publish(vec![stale, invalid]).await;
    let before_restart = h.cards();
    assert!(matches!(
        &before_restart[..],
        [TimelineItemView::ArtifactCard { title, version: 4, deleted: false, .. }] if title == "Weekly report again"
    ));
    let thread_id = h.thread_id.clone();
    h.engine.disconnect_relay();
    for task in &h.tasks {
        task.abort();
    }
    drop(h.engine);
    let restarted = support::reopened(|| (h.config)()).await;
    let replayed: Vec<TimelineItemView> = restarted
        .all_thread_details()
        .get(&thread_id)
        .expect("thread restored from the local store")
        .timeline
        .iter()
        .filter(|it| matches!(it, TimelineItemView::ArtifactCard { .. }))
        .cloned()
        .collect();
    assert_eq!(replayed, before_restart);
    // Not connected: the card is there, its content needs the relay.
    let err = restarted
        .dispatch(ClientAction::LoadArtifactPreview {
            thread_id,
            artifact_id: "art_report".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(artifact_code(err), "offline");
    drop(restarted);
    let _ = std::fs::remove_dir_all(&h.live_dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn previews_return_exactly_what_the_machine_sealed() {
    let mut h = Harness::start(true).await;

    // An artifact this client has no verified record of.
    assert_eq!(artifact_code(h.preview("art_unknown").await.unwrap_err()), "not_synced");
    assert_eq!(h.blob_get_count(), 0);

    // 1. HTML spanning several 64 KiB chunks comes back byte for byte.
    let html = format!(
        "<!doctype html><html><body><h1>Benchmarks</h1>{}</body></html>",
        "<p>row</p>".repeat(20_000)
    );
    let blob = h.publish_artifact("art_report", 1, "Benchmarks", "html", html.as_bytes()).await;
    let (version, got_html, got_text) = h.preview("art_report").await.unwrap();
    assert_eq!(version, 1);
    assert_eq!(got_html.as_deref(), Some(html.as_str()));
    assert_eq!(got_text, None);
    {
        let frames = h.blob_gets.lock().unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["blob"], blob.as_str());
        assert!(frames[0]["id"].as_str().unwrap().starts_with("blob:"));
        assert_eq!(frames[0]["thread"], h.thread_id.as_str(), "scoped accounts name the thread");
        assert!(frames[0].get("fileKey").is_none() && frames[0].get("key").is_none());
        let store = h.storage.lock().unwrap();
        assert_eq!(store.requests.len(), 1);
        // The link is the only authorization: nothing else identifies the user to the storage.
        assert!(!store.requests[0].contains("cookie:"));
        assert!(!store.requests[0].contains("authorization:"));
        // Storage only ever held ciphertext.
        let probe = b"<h1>Benchmarks</h1>";
        assert!(!store.objects[&blob].windows(probe.len()).any(|w| w == probe));
    }

    // Live content only travels in the answer to the request: the bridge snapshot, re-sent on
    // every state change, is fed from this demo-only accessor.
    assert_eq!(h.engine.artifact_preview_html("art_report"), None);

    // 2. The verified content is kept in memory: no second download.
    assert_eq!(h.preview("art_report").await.unwrap().1.as_deref(), Some(html.as_str()));
    assert_eq!((h.blob_get_count(), h.storage_requests()), (1, 1));

    // 3. Text and markdown come back as text, decoded leniently like the web client does.
    h.publish_artifact("art_notes", 1, "Notes", "text", b"plain <b>notes</b> \xff end").await;
    let (_, html_slot, text) = h.preview("art_notes").await.unwrap();
    assert_eq!(html_slot, None);
    assert_eq!(text.as_deref(), Some("plain <b>notes</b> \u{fffd} end"));
    h.publish_artifact("art_readme", 1, "Readme", "markdown", "# 标题\n\n正文".as_bytes()).await;
    assert_eq!(h.preview("art_readme").await.unwrap().2.as_deref(), Some("# 标题\n\n正文"));

    // 4. A new version is fetched again; the old content is not served for it.
    let gets = h.blob_get_count();
    h.publish_artifact("art_report", 2, "Benchmarks", "html", b"<h1>v2</h1>").await;
    let (version, got_html, _) = h.preview("art_report").await.unwrap();
    assert_eq!((version, got_html.as_deref()), (2, Some("<h1>v2</h1>")));
    assert_eq!(h.blob_get_count(), gets + 1);

    // 5. A site comes back as its archive, with the page to open.
    let site = build_tar(&[("index.html", b"<h1>site</h1>"), ("app.js", b"1")]);
    h.publish_artifact("art_site", 1, "Docs site", "site", &site).await;
    let request = ClientAction::LoadArtifactPreview { thread_id: h.thread_id.clone(), artifact_id: "art_site".into() };
    let ActionOutcome::ArtifactPreview { html: None, text: None, site: Some(found), .. } =
        h.engine.dispatch(request).await.unwrap()
    else {
        panic!("expected the archive");
    };
    assert_eq!(found.archive, b64u(&site));
    assert_eq!(found.entry.as_deref(), Some("index.html"));
    let gets = h.blob_get_count();

    // 6. An artifact in the user's own object storage: refused without asking the relay.
    let (reference, digest) = h.seal(b"<h1>byos</h1>");
    let mut byos = active_record("art_byos", 1, "Own storage", "html", &reference, &digest);
    byos.data["storageId"] = json!("s3_0123456789abcdef0123456789abcdef");
    h.publish(vec![byos]).await;
    assert!(h.card("art_byos").is_some(), "the card itself is shown");
    assert_eq!(artifact_code(h.preview("art_byos").await.unwrap_err()), "unsupported");
    assert_eq!(artifact_code(h.open("art_byos").await.unwrap_err()), "unsupported");
    assert_eq!(h.blob_get_count(), gets, "no relay frame for an object the relay does not hold");

    // 7. After deletion nothing is served any more, cached or not.
    assert!(h.preview("art_notes").await.is_ok());
    let (gets, requests) = (h.blob_get_count(), h.storage_requests());
    h.publish(vec![deleted_record("art_notes", 2, "Notes", "text")]).await;
    assert_eq!(artifact_code(h.preview("art_notes").await.unwrap_err()), "not_found");
    assert_eq!(artifact_code(h.open("art_notes").await.unwrap_err()), "not_found");
    assert_eq!((h.blob_get_count(), h.storage_requests()), (gets, requests));

    h.finish();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn content_that_cannot_be_verified_is_never_shown() {
    let mut h = Harness::start(false).await;
    let html = b"<!doctype html><h1>Quarterly numbers</h1>".to_vec();
    h.publish_artifact("art_report", 1, "Numbers", "html", &html).await;

    // 1. Ciphertext modified in storage (same length): refused, for a preview and for opening.
    h.storage.lock().unwrap().tampered = true;
    assert_eq!(artifact_code(h.preview("art_report").await.unwrap_err()), "integrity");
    assert_eq!(artifact_code(h.open("art_report").await.unwrap_err()), "integrity");
    assert!(matches!(
        h.card("art_report"),
        Some(TimelineItemView::ArtifactCard { preview_url: None, .. })
    ));
    // Nothing of the failed attempt was kept: the next attempt downloads again and succeeds.
    h.storage.lock().unwrap().tampered = false;
    let gets = h.blob_get_count();
    assert_eq!(
        h.preview("art_report").await.unwrap().1.as_deref(),
        Some("<!doctype html><h1>Quarterly numbers</h1>")
    );
    assert_eq!(h.blob_get_count(), gets + 1);
    {
        let frames = h.blob_gets.lock().unwrap();
        assert!(frames[0].get("thread").is_none(), "unscoped accounts must not send `thread`");
    }

    // 2. A truncated object.
    let (reference, digest) = h.seal(b"<p>truncated</p>");
    h.storage.lock().unwrap().objects.get_mut(&reference.blob).unwrap().pop();
    h.publish(vec![active_record("art_short", 1, "Short", "html", &reference, &digest)]).await;
    assert_eq!(artifact_code(h.preview("art_short").await.unwrap_err()), "integrity");

    // 3. An authentic object whose plaintext is not what the record promised.
    let (reference, _) = h.seal(b"<p>what storage holds</p>");
    let other_digest = b64u(&sha256(b"<p>what the record promised</p>"));
    h.publish(vec![active_record("art_swap", 1, "Swap", "html", &reference, &other_digest)]).await;
    assert_eq!(artifact_code(h.preview("art_swap").await.unwrap_err()), "integrity");
    assert_eq!(artifact_code(h.open("art_swap").await.unwrap_err()), "integrity");

    // 4. The object is gone: storage answers 404, or the relay already says so.
    let (reference, digest) = h.seal(b"<p>gone</p>");
    h.storage.lock().unwrap().objects.remove(&reference.blob);
    h.publish(vec![active_record("art_gone", 1, "Gone", "html", &reference, &digest)]).await;
    assert_eq!(artifact_code(h.preview("art_gone").await.unwrap_err()), "not_found");
    h.set_relay(Relay::Reject("not_found"));
    let requests = h.storage_requests();
    assert_eq!(artifact_code(h.preview("art_gone").await.unwrap_err()), "not_found");
    h.set_relay(Relay::Reject("thread_deleted"));
    assert_eq!(artifact_code(h.preview("art_gone").await.unwrap_err()), "not_found");
    assert_eq!(h.storage_requests(), requests);

    // 5. Links the client must not follow. No request is made for any of them, and the link
    //    (a bearer capability) is not repeated in the error.
    let (reference, digest) = h.seal(b"<p>fresh</p>");
    h.publish(vec![active_record("art_fresh", 1, "Fresh", "html", &reference, &digest)]).await;
    for link in [
        // Cloud metadata / link-local addresses.
        "http://169.254.169.254/latest/meta-data/?sig=bearer-secret",
        "https://169.254.169.254/latest/meta-data/?sig=bearer-secret",
        "https://metadata.google.internal/computeMetadata/v1/?sig=bearer-secret",
        // `0.0.0.0` reaches this very storage on Linux: only the check keeps the request away.
        "http://0.0.0.0:{port}/objects/{blob}?sig=bearer-secret",
        // Plain HTTP to anything that is not loopback.
        "http://203.0.113.7/objects/{blob}?sig=bearer-secret",
        "http://storage.example.test/objects/{blob}?sig=bearer-secret",
        // Embedded credentials, even towards the real storage.
        "http://user:pw@127.0.0.1:{port}/objects/{blob}?sig=bearer-secret",
        "file:///etc/passwd",
        "not a url",
    ] {
        h.set_relay(Relay::Link(link));
        let started = Instant::now();
        let err = h.preview("art_fresh").await.unwrap_err();
        let shown = err.to_string();
        assert_eq!(artifact_code(err), "transfer", "{link}");
        assert!(!shown.contains("bearer-secret") && !shown.contains("169.254"), "{shown}");
        assert!(started.elapsed() < Duration::from_secs(3), "{link} was refused, not tried");
        assert_eq!(h.storage_requests(), requests, "{link}");
    }
    h.set_relay(Relay::Expired);
    assert_eq!(artifact_code(h.preview("art_fresh").await.unwrap_err()), "transfer");
    h.set_relay(Relay::OtherBlob);
    assert_eq!(artifact_code(h.preview("art_fresh").await.unwrap_err()), "transfer");
    assert_eq!(h.storage_requests(), requests);

    // 6. A relay without object storage fails the load at once, not after the exchange timeout.
    h.set_relay(Relay::Absent);
    let started = Instant::now();
    assert_eq!(artifact_code(h.preview("art_fresh").await.unwrap_err()), "storage_unavailable");
    assert!(started.elapsed() < Duration::from_secs(5));
    h.set_relay(Relay::Reject("storage_unavailable"));
    assert_eq!(artifact_code(h.preview("art_fresh").await.unwrap_err()), "storage_unavailable");

    // None of the refusals poisoned anything: the same artifact loads once the relay behaves.
    h.set_relay(Relay::Serve);
    assert_eq!(h.preview("art_fresh").await.unwrap().1.as_deref(), Some("<p>fresh</p>"));

    h.finish();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_artifact_serves_verified_content_from_a_loopback_session() {
    let mut h = Harness::start(false).await;
    let host_active = |h: &Harness, id: u32| h.engine.artifact_host().is_active(id);

    // 1. HTML: the session's content URL serves what the machine sealed.
    let html = b"<!doctype html><html><head><meta charset=\"utf-8\"></head><body><h1>Verified report</h1></body></html>";
    let (reference, digest) = h.seal(html);
    let first_record = active_record("art_report", 1, "Report", "html", &reference, &digest);
    h.publish(vec![first_record.clone()]).await;
    let session = h.open("art_report").await.unwrap();
    assert!(session.shell_url.starts_with("http://127.0.0.1:"));
    let (status, body) = http_get(&session.content_url).await.unwrap();
    assert_eq!(status, 200);
    assert!(body.contains("<h1>Verified report</h1>"));
    assert!(matches!(
        h.card("art_report"),
        Some(TimelineItemView::ArtifactCard { preview_url: Some(url), .. }) if url == session.shell_url
    ));

    // 2. Opening the same version again reuses the session and downloads nothing.
    let gets = h.blob_get_count();
    let again = h.open("art_report").await.unwrap();
    assert_eq!((again.id, again.shell_url.as_str()), (session.id, session.shell_url.as_str()));
    assert_eq!(h.blob_get_count(), gets);
    // The same record delivered again (reconnect, replay) keeps the open preview.
    h.publish(vec![first_record]).await;
    assert!(matches!(
        h.card("art_report"),
        Some(TimelineItemView::ArtifactCard { preview_url: Some(url), .. }) if url == session.shell_url
    ));
    assert!(host_active(&h, session.id));
    assert_eq!(h.open("art_report").await.unwrap().id, session.id);
    assert_eq!(h.blob_get_count(), gets);

    // 3. A new version retires the old session and its link; reopening serves the new content.
    h.publish_artifact("art_report", 2, "Report", "html", b"<!doctype html><h1>Second edition</h1>").await;
    assert!(matches!(
        h.card("art_report"),
        Some(TimelineItemView::ArtifactCard { preview_url: None, version: 2, .. })
    ));
    {
        let engine = h.engine.clone();
        wait_until("old session stopped", move || !engine.artifact_host().is_active(session.id)).await;
    }
    let second = h.open("art_report").await.unwrap();
    assert_ne!(second.id, session.id);
    let (_, body) = http_get(&second.content_url).await.unwrap();
    assert!(body.contains("<h1>Second edition</h1>") && !body.contains("Verified report"));

    // 4. Text is shown as text: markup in it is escaped, never interpreted.
    h.publish_artifact("art_notes", 1, "Notes <draft>", "text", b"1 < 2 && <script>alert(1)</script>").await;
    let notes = h.open("art_notes").await.unwrap();
    let (status, body) = http_get(&notes.content_url).await.unwrap();
    assert_eq!(status, 200);
    assert!(body.contains("<pre>1 &lt; 2 &amp;&amp; &lt;script&gt;alert(1)&lt;/script&gt;</pre>"));
    assert!(body.contains("<title>Notes &lt;draft&gt;</title>"));
    assert!(!body.contains("<script>alert(1)</script>"));

    // 5. A site archive is served through the tar host at the record's entry.
    let site = build_tar(&[
        ("index.html", b"<!doctype html><html><body><h1>Docs home</h1></body></html>"),
        ("guide/intro.html", b"<p>intro</p>"),
    ]);
    h.publish_artifact("art_site", 1, "Docs", "site", &site).await;
    let docs = h.open("art_site").await.unwrap();
    assert!(docs.content_url.ends_with("/a/art_site/index.html"));
    let (status, body) = http_get(&docs.content_url).await.unwrap();
    assert_eq!(status, 200);
    assert!(body.contains("<h1>Docs home</h1>"));

    // 6. Deleting an artifact stops serving it.
    h.publish(vec![deleted_record("art_notes", 2, "Notes <draft>", "text")]).await;
    {
        let engine = h.engine.clone();
        wait_until("deleted artifact's session stopped", move || {
            !engine.artifact_host().is_active(notes.id)
        })
        .await;
    }
    assert!(http_get(&notes.content_url).await.is_none(), "nothing listens for a deleted artifact");
    assert!(host_active(&h, second.id) && host_active(&h, docs.id));

    // 7. Opening more artifacts than the host has slots gives up the oldest Live session
    //    instead of failing.
    for n in 0..9 {
        let id = format!("art_extra_{n}");
        h.publish_artifact(&id, 1, "Extra", "html", format!("<p>extra {n}</p>").as_bytes()).await;
        let extra = h.open(&id).await.unwrap();
        let (_, body) = http_get(&extra.content_url).await.unwrap();
        assert!(body.contains(&format!("<p>extra {n}</p>")));
    }
    assert!(!host_active(&h, second.id), "the oldest session made room");

    // 8. Signing out stops every session and forgets the artifacts.
    let last = h.open("art_extra_8").await.unwrap();
    h.engine.dispatch(ClientAction::SignOut).await.unwrap();
    assert!(!host_active(&h, last.id) && !host_active(&h, docs.id));
    assert!(http_get(&last.content_url).await.is_none());
    assert_eq!(artifact_code(h.preview("art_report").await.unwrap_err()), "not_synced");

    h.finish();
}

/// Prints how long an artifact takes to open from each place, with the requests that it cost. Run it with
/// `cargo test --test live_artifacts opening_times -- --ignored --nocapture`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "a measurement"]
async fn opening_times() {
    let mut h = Harness::start_with(true, true).await;
    let text = format!("# notes\n\n{}", "line\n".repeat(2_000));
    h.machine.lock().unwrap().copy = Some(text.clone().into_bytes());
    for (case, delay, kept, samples) in [
        ("prompt storage", 0, false, 7), ("storage answers after 300 ms", 300, false, 5), ("storage answers after 4 s", 4_000, false, 3),
        ("kept on this computer, prompt storage", 0, true, 7), ("kept on this computer, storage after 4 s", 4_000, true, 3),
    ] {
        h.slow_storage(Duration::from_millis(delay));
        let (mut first, mut again) = (Vec::new(), Vec::new());
        let before = (h.blob_get_count(), h.storage_requests(), h.machine_reads());
        for n in 0..samples {
            let artifact = format!("art_{}", b64u(&sha256(format!("{case}{n}").as_bytes()))[..12].to_lowercase().replace(['-', '_'], "a"));
            let blob = h.publish_artifact(&artifact, 1, "Notes", "markdown", text.as_bytes()).await;
            if kept {
                h.keep_here(&blob, |_| {});
            }
            for times in [&mut first, &mut again] {
                let (took, shown) = h.timed(&artifact).await;
                assert_eq!(shown.as_deref(), Ok(text.as_str()));
                times.push(took.as_micros() as f64 / 1000.0);
            }
        }
        println!(
            "{case}: first {first:.1?} ms, again {again:.2?} ms, links {}, downloads {}, machine {}",
            h.blob_get_count() - before.0, h.storage_requests() - before.1, h.machine_reads() - before.2,
        );
    }
    h.finish();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn silent_storage_does_not_hold_up_the_copy_of_the_machine() {
    let mut h = Harness::start_with(true, true).await;
    h.publish_artifact("art_notes", 1, "Notes", "markdown", b"# notes").await;

    // The machine has nothing: the storage is waited for, and asked once.
    h.slow_storage(Duration::from_millis(1_500));
    assert_eq!(h.timed("art_notes").await.1.as_deref(), Ok("# notes"));
    assert_eq!((h.storage_requests(), h.machine_reads()), (1, 1));

    // It has the next version.
    h.slow_storage(Duration::from_secs(6));
    h.publish_artifact("art_notes", 2, "Notes", "markdown", b"# again").await;
    h.machine.lock().unwrap().copy = Some(b"# again".to_vec());
    let (took, shown) = h.timed("art_notes").await;
    assert_eq!(shown.as_deref(), Ok("# again"));
    assert!(took < Duration::from_secs(3), "{took:?}");
    assert_eq!((h.storage_requests(), h.machine_reads()), (2, 2));

    // What does not match the signed record never wins.
    h.slow_storage(Duration::from_millis(1_500));
    h.publish_artifact("art_other", 1, "Other", "markdown", b"# other").await;
    h.machine.lock().unwrap().copy = Some(b"# wrong".to_vec());
    assert_eq!(h.timed("art_other").await.1.as_deref(), Ok("# other"));

    // A prompt storage is the only one asked.
    h.slow_storage(Duration::ZERO);
    h.publish_artifact("art_quick", 1, "Quick", "markdown", b"# quick").await;
    let reads = h.machine_reads();
    assert_eq!(h.timed("art_quick").await.1.as_deref(), Ok("# quick"));
    assert_eq!(h.machine_reads(), reads);
    h.finish();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_copy_kept_on_this_computer_is_read_without_a_request_and_only_when_it_is_right() {
    let mut h = Harness::start_with(true, true).await;
    let blob = h.publish_artifact("art_notes", 1, "Notes", "markdown", b"# notes").await;
    h.keep_here(&blob, |_| {});
    h.set_relay(Relay::Reject("not_found"));
    assert_eq!(h.timed("art_notes").await.1.as_deref(), Ok("# notes"));
    assert_eq!((h.blob_get_count(), h.storage_requests(), h.machine_reads()), (0, 0, 0));

    // A damaged, cut or linked file is passed over.
    h.set_relay(Relay::Serve);
    for (n, artifact) in ["art_flip", "art_cut", "art_link"].into_iter().enumerate() {
        let blob = h.publish_artifact(artifact, 1, "Notes", "markdown", artifact.as_bytes()).await;
        let path = h.keep_here(&blob, |sealed| match n {
            0 => *sealed.last_mut().unwrap() ^= 1,
            1 => sealed.truncate(sealed.len() - 1),
            _ => {}
        });
        if n == 2 {
            let elsewhere = h.live_dir.join("elsewhere");
            std::fs::rename(&path, &elsewhere).unwrap();
            std::os::unix::fs::symlink(&elsewhere, &path).unwrap();
        }
        assert_eq!(h.timed(artifact).await.1.as_deref(), Ok(artifact));
        assert_eq!(h.storage_requests(), n + 1);
    }

    // A copy does not outlive the artifact.
    let blob = h.publish_artifact("art_gone", 1, "Gone", "markdown", b"# gone").await;
    h.keep_here(&blob, |_| {});
    h.publish(vec![deleted_record("art_gone", 2, "Gone", "markdown")]).await;
    assert_eq!(h.timed("art_gone").await.1, Err("not_found".into()));
    h.finish();
}

/// The bytes of a file, or the code of the refusal.
async fn attachment(h: &Harness, item: &str, id: &str) -> Result<Vec<u8>, String> {
    let read = ClientAction::ReadAttachment {
        thread_id: h.thread_id.clone(),
        item_id: item.into(),
        attachment_id: id.into(),
    };
    match h.engine.dispatch(read).await {
        Ok(ActionOutcome::ProjectFile { format, bytes, .. }) if format == "blob" => Ok(bytes),
        Err(EngineError::CommandRejected(code)) => Err(code),
        other => panic!("unexpected {other:?}"),
    }
}

#[tokio::test]
async fn images_of_messages_and_tools_are_read_by_id_and_their_keys_stay_out_of_the_page() {
    let mut h = Harness::start(false).await;
    let (shot, _) = h.seal(b"screenshot");
    let (drawn, _) = h.seal(b"drawing");
    let file = |id: &str, reference: &BlobReference| {
        json!({
            "id": id, "name": format!("{id}.png"), "mime": "image/png", "size": reference.size,
            "blob": reference.blob, "fileKey": reference.file_key,
        })
    };
    let mut local = file("local", &drawn);
    local["writerLocal"] = json!(true);
    let mut own = file("own", &drawn);
    own["storageId"] = json!("stg_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    let record = |item: &str, kind: &str, data: Value| RecordBody {
        item: item.into(),
        kind: kind.into(),
        run: None,
        ts: 6_000,
        status: "completed".into(),
        data,
        native: None,
    };
    h.publish(vec![
        record("itm_ask", "user_message", json!({ "text": "look", "attachments": [file("shot", &shot)] })),
        record(
            "itm_draw",
            "tool_call",
            json!({ "server": "codex", "name": "imageGeneration", "attachments": [file("drawn", &drawn), local, own] }),
        ),
    ])
    .await;

    assert_eq!(attachment(&h, "itm_ask", "shot").await.as_deref(), Ok(&b"screenshot"[..]));
    assert_eq!(attachment(&h, "itm_draw", "drawn").await.as_deref(), Ok(&b"drawing"[..]));
    assert_eq!(attachment(&h, "itm_ask", "drawn").await, Err("attachment_not_synced".into()));
    // Its machine has sent it since the record was written.
    assert_eq!(attachment(&h, "itm_draw", "local").await.as_deref(), Ok(&b"drawing"[..]));
    assert_eq!(attachment(&h, "itm_draw", "own").await, Err("unsupported_storage".into()));

    let page = serde_json::to_string(&h.engine.all_thread_details()[&h.thread_id]).unwrap();
    assert!(page.contains("drawn.png") && page.contains("shot.png"));
    for reference in [&shot, &drawn] {
        assert!(!page.contains(&reference.blob) && !page.contains(&reference.file_key));
    }

    h.storage.lock().unwrap().tampered = true;
    assert_eq!(attachment(&h, "itm_ask", "shot").await, Err("attachment_corrupted".into()));
    h.storage.lock().unwrap().tampered = false;
    h.storage.lock().unwrap().objects.clear();
    assert_eq!(attachment(&h, "itm_ask", "shot").await, Err("attachment_expired".into()));
    assert_eq!(attachment(&h, "itm_draw", "local").await, Err("attachment_writer_local".into()));
    // A relay without storage says so.
    *h.relay.lock().unwrap() = Relay::Absent;
    assert_eq!(attachment(&h, "itm_ask", "shot").await, Err("storage_unavailable".into()));
}
