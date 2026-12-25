//! Live-mode tests for `secret_request` cards over a loopback Relay + a fake machine that follows
//! the bosund contract (`apps/bosund/src/secrets`: `applyAuthorized`, `secretValue`).
//!
//! Proves that in Live mode `ClientEngine`:
//! 1. projects a verified `secret_request` record into a card (and into the attention list), and
//!    shows no card for a record that could not be answered;
//! 2. sends `secret_provide` with exactly the contract's fields, the value sealed to the target
//!    machine's box key as canonical `{ request, bind, value }`;
//! 3. picks the least exposing delivery when none is given and refuses, without sending anything,
//!    a delivery the request does not offer;
//! 4. reports a machine rejection as an error and leaves the card pending;
//! 5. sends `secret_decline`;
//! 6. follows the machine's own records (completed, deleted, declined, expired);
//! 7. keeps the plaintext out of `AppState`, the bridge snapshot, the local store and the outbox.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::{
    ActionOutcome, AttentionKind, ClientAction, ClientEngine, ConnectionState, CreateThreadRequest,
    CredentialKey, CredentialStore, EngineError, LiveEngineConfig, LocalStore, SecretDelivery,
    SecretRequestStatus, ThreadBadge, TimelineItemView, WaitingKind, build_signed_command,
    open_signed_command,
};
use bosun_crypto::{
    b64u, canonicalize_value, ed25519_verify, from_b64u, from_b64u_fixed, genesis_hash,
    open_sealed_box, random_bytes,
};
use bosun_protocol::{
    CommandEnvelope, DeviceList, DeviceRole, PermissionMode, RecordBody, RelayAuthChallenge,
    RelayAuthMode, RuntimeId, WorkspaceMode, build_discovery, build_record, build_thread_grant,
    commit_thread_key, create_device, create_local_identity_bundle, relay_auth_digest,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::{accept_async, tungstenite::Message};
use zeroize::Zeroizing;

const VALUE_USE: &str = "npm_PLAINTEXT-use-7f3a9c";
const VALUE_LOGIN: &str = "sk-PLAINTEXT-login-51d2";
/// Quotes, a backslash, a newline and non-ASCII text: the sealed plaintext must stay canonical.
const VALUE_FILE: &str = "PLAINTEXT \"file\" \\ key\nline-2 密钥 🔑";
const VALUE_EXPIRED: &str = "PLAINTEXT-expired-0c1b";
const VALUE_REFUSED: &str = "PLAINTEXT-refused-locally-99";
const ALL_VALUES: [&str; 5] = [
    VALUE_USE,
    VALUE_LOGIN,
    VALUE_FILE,
    VALUE_EXPIRED,
    VALUE_REFUSED,
];

/// What the fake machine knows about one of its requests.
#[derive(Clone)]
struct MachineRequest {
    item: &'static str,
    bind: &'static str,
    label: &'static str,
    reason: &'static str,
    consumer_host: Option<&'static str>,
    login_runtime: Option<&'static str>,
    ttl_sec: Option<u64>,
    url: Option<&'static str>,
}

fn machine_requests() -> HashMap<&'static str, MachineRequest> {
    HashMap::from([
        (
            "sec_use",
            MachineRequest {
                item: "itm_sec_use",
                bind: "bind_use",
                label: "NPM_TOKEN",
                reason: "Publish the package",
                consumer_host: Some("registry.npmjs.org"),
                login_runtime: None,
                ttl_sec: Some(3_600),
                url: Some("https://www.npmjs.com/settings/tokens"),
            },
        ),
        (
            "sec_login",
            MachineRequest {
                item: "itm_sec_login",
                bind: "bind_login",
                label: "OPENAI_API_KEY",
                reason: "Sign the runtime in",
                consumer_host: None,
                login_runtime: Some("codex"),
                ttl_sec: Some(7_200),
                url: None,
            },
        ),
        (
            "sec_file",
            MachineRequest {
                item: "itm_sec_file",
                bind: "bind_file",
                label: "DEPLOY_KEY",
                reason: "Deploy over SSH",
                consumer_host: None,
                login_runtime: None,
                ttl_sec: None,
                url: None,
            },
        ),
        (
            "sec_expired",
            MachineRequest {
                item: "itm_sec_expired",
                bind: "bind_expired",
                label: "OLD_TOKEN",
                reason: "Asked half an hour ago",
                consumer_host: None,
                login_runtime: None,
                ttl_sec: Some(60),
                url: None,
            },
        ),
        (
            "sec_decline",
            MachineRequest {
                item: "itm_sec_decline",
                bind: "bind_decline",
                label: "AWS_SECRET_ACCESS_KEY",
                reason: "Upload the build",
                consumer_host: Some("s3.amazonaws.com"),
                login_runtime: None,
                ttl_sec: Some(600),
                url: None,
            },
        ),
    ])
}

/// The record bosund writes for a request (`requestSecret` / `updatedRecord`).
fn secret_record(
    request: &str,
    spec: &MachineRequest,
    status: &str,
    ts: i64,
    extra: Value,
    target: &str,
) -> RecordBody {
    let mut data = json!({
        "request": request,
        "bind": spec.bind,
        "label": spec.label,
        "reason": spec.reason,
        "consumer": spec.consumer_host.map(|host| json!({ "kind": "http", "host": host })),
        "login": spec.login_runtime.map(|runtime| json!({ "runtime": runtime })),
        "target": target,
        "runtimeGen": "gen_1",
        "expiresAt": 1_765_000_900_000_i64,
    });
    let map = data.as_object_mut().unwrap();
    if let Some(ttl) = spec.ttl_sec {
        map.insert("ttlSec".into(), json!(ttl));
    }
    if let Some(url) = spec.url {
        map.insert("url".into(), json!(url));
    }
    for (key, value) in extra.as_object().cloned().unwrap_or_default() {
        map.insert(key, value);
    }
    RecordBody {
        item: spec.item.into(),
        kind: "secret_request".into(),
        run: Some("run_1".into()),
        ts,
        status: status.into(),
        data,
        native: None,
    }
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

/// The projected secret card of `request_id`, if any.
fn secret_card(engine: &ClientEngine, thread_id: &str, request_id: &str) -> Option<TimelineItemView> {
    engine
        .all_thread_details()
        .get(thread_id)?
        .timeline
        .iter()
        .find(|it| {
            matches!(it, TimelineItemView::SecretRequest { request_id: rid, .. } if rid == request_id)
        })
        .cloned()
}

fn card_status(
    engine: &ClientEngine,
    thread_id: &str,
    request_id: &str,
) -> (SecretRequestStatus, Option<SecretDelivery>) {
    match secret_card(engine, thread_id, request_id) {
        Some(TimelineItemView::SecretRequest {
            status,
            delivered_mode,
            ..
        }) => (status, delivered_mode),
        _ => panic!("no secret card for {request_id}"),
    }
}

fn keys_without_checkpoint(body: &Value) -> BTreeSet<String> {
    body.as_object()
        .unwrap()
        .keys()
        .filter(|k| k.as_str() != "ckpt")
        .cloned()
        .collect()
}

fn key_set(keys: &[&str]) -> BTreeSet<String> {
    keys.iter().map(|k| (*k).to_owned()).collect()
}

fn ops_named(ops: &Mutex<Vec<Value>>, op: &str) -> Vec<Value> {
    ops.lock()
        .unwrap()
        .iter()
        .filter(|v| v["op"] == op)
        .cloned()
        .collect()
}

fn assert_no_plaintext(what: &str, haystack: &str) {
    for value in ALL_VALUES {
        // A value is searched for as it would appear raw and as it would appear JSON-escaped.
        let escaped = serde_json::to_string(value).unwrap();
        let escaped = &escaped[1..escaped.len() - 1];
        assert!(
            !haystack.contains(value) && !haystack.contains(escaped),
            "{what} must never contain a secret value"
        );
    }
}

/// Everything the loopback bridge serializes for the web UI (`web_host.rs`
/// `build_bridge_snapshot`: state, verified devices, thread details).
fn bridge_snapshot(engine: &ClientEngine) -> String {
    json!({
        "state": engine.state(),
        "devices": engine.verified_devices(),
        "threadDetails": engine.all_thread_details(),
    })
    .to_string()
}

/// The commands currently waiting in the on-disk outbox, read through a second connection.
fn outbox_commands(dir: &std::path::Path, creds: &dyn CredentialStore) -> Vec<Value> {
    let key = creds
        .get_bytes(&CredentialKey::sqlcipher_key())
        .unwrap()
        .expect("the live engine created a store key");
    let key: [u8; 32] = key.as_slice().try_into().unwrap();
    LocalStore::open_with_key(&dir.join("client.sqlite"), &key)
        .unwrap()
        .pending_commands(200)
        .unwrap()
        .into_iter()
        .map(|entry| entry.command)
        .collect()
}

#[tokio::test]
async fn live_secret_requests_are_projected_sealed_to_the_machine_and_never_faked() {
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

    // Every command the machine could authenticate and decrypt, in arrival order.
    let executed_ops: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let executed_ops_srv = Arc::clone(&executed_ops);
    // `(request, delivery, value)` of every sealed answer the machine opened with its box key.
    let opened_secrets: Arc<Mutex<Vec<(String, String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let opened_secrets_srv = Arc::clone(&opened_secrets);
    // When set, the machine waits for this signal before it answers the next secret command.
    let hold_reply: Arc<Mutex<Option<oneshot::Receiver<()>>>> = Arc::new(Mutex::new(None));
    let hold_reply_srv = Arc::clone(&hold_reply);
    // Records the test asks the machine to publish (a later state of one of its requests).
    let (publish_tx, mut publish_rx) = mpsc::unbounded_channel::<RecordBody>();

    let disc_env = build_discovery(
        &account_id,
        &machine_id,
        1,
        "k1",
        &bundle.account_key_secret,
        &json!({
            "name": "Live Secret Mac",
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

        // --- fake machine following the bosund secret contract ------------------------------
        let requests = machine_requests();
        // Requests that are still `waiting` on the machine.
        let mut waiting: BTreeSet<&'static str> = requests.keys().copied().collect();
        // Single live thread: (thread id, thread key, next seq, prev hash).
        let mut thread_chain: Option<(String, [u8; 32], u64, [u8; 32])> = None;

        loop {
            let mut post_grants: Vec<Value> = Vec::new();
            let mut new_bodies: Vec<RecordBody> = Vec::new();
            let mut reply: Option<Value> = None;

            tokio::select! {
                published = publish_rx.recv() => {
                    let Some(record) = published else { break };
                    new_bodies.push(record);
                }
                frame = ws.next() => {
                    let Some(Ok(msg)) = frame else { break };
                    let Message::Text(text) = msg else { continue };
                    let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                    if frame["t"] != "cmd" {
                        continue;
                    }
                    let env: CommandEnvelope = serde_json::from_value(frame).unwrap();
                    let body = open_signed_command(&env, &client_sign_pk, &machine_for_server)
                        .expect("client cmd must verify & decrypt");
                    executed_ops_srv.lock().unwrap().push(body.clone());

                    let op = body["op"].as_str().unwrap_or_default();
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
                                    "title": "Live Secret Thread",
                                }),
                                native: None,
                            });
                            for (n, request) in
                                ["sec_use", "sec_login", "sec_file", "sec_expired", "sec_decline"]
                                    .into_iter()
                                    .enumerate()
                            {
                                new_bodies.push(secret_record(
                                    request,
                                    &requests[request],
                                    "waiting",
                                    2_000 + n as i64,
                                    json!({}),
                                    &machine_for_server.device,
                                ));
                            }
                            // A record without `bind` could never be answered.
                            let mut unbound = secret_record(
                                "sec_unbound",
                                &MachineRequest { item: "itm_sec_unbound", ..requests["sec_file"].clone() },
                                "waiting",
                                2_100,
                                json!({}),
                                &machine_for_server.device,
                            );
                            unbound.data.as_object_mut().unwrap().remove("bind");
                            new_bodies.push(unbound);
                            accepted.clone()
                        }
                        "secret_provide" | "secret_decline" | "secret_delete" => {
                            // bosund `applyAuthorized`: only these fields, then request checks.
                            let mut allowed = vec!["op", "thread", "item", "request", "bind", "origin"];
                            if op == "secret_provide" {
                                allowed.extend(["sealed", "delivery"]);
                            }
                            let request = body["request"].as_str().unwrap_or_default();
                            let spec = requests.get_key_value(request);
                            let thread_ok = thread_chain
                                .as_ref()
                                .is_some_and(|(tid, ..)| body["thread"] == tid.as_str());
                            let held = hold_reply_srv.lock().unwrap().take();
                            if let Some(release) = held {
                                let _ = release.await;
                            }
                            match spec {
                                _ if keys_without_checkpoint(&body) != key_set(&allowed) => {
                                    rejected("stale_secret")
                                }
                                Some((_, spec))
                                    if !thread_ok
                                        || body["origin"] != "user"
                                        || body["item"] != spec.item
                                        || body["bind"] != spec.bind =>
                                {
                                    rejected("stale_secret")
                                }
                                None => rejected("stale_secret"),
                                Some((&id, _)) if id == "sec_expired" => rejected("expired"),
                                Some((&id, _)) if op != "secret_delete" && !waiting.contains(id) => {
                                    rejected("already_resolved")
                                }
                                Some((&id, spec)) if op == "secret_delete" => {
                                    new_bodies.push(secret_record(
                                        id,
                                        spec,
                                        "cancelled",
                                        7_000,
                                        json!({
                                            "reason": "deleted",
                                            "resolution": { "by": client_dev, "at": 5_000, "delivery": "use", "deleteAt": 9_000 },
                                        }),
                                        &machine_for_server.device,
                                    ));
                                    accepted.clone()
                                }
                                Some((&id, spec)) if op == "secret_decline" => {
                                    waiting.remove(id);
                                    new_bodies.push(secret_record(
                                        id,
                                        spec,
                                        "declined",
                                        6_000,
                                        json!({}),
                                        &machine_for_server.device,
                                    ));
                                    accepted.clone()
                                }
                                Some((&id, spec)) => {
                                    let delivery = body["delivery"].as_str().unwrap_or_default();
                                    let offered = delivery == "file"
                                        || (delivery == "use" && spec.consumer_host.is_some())
                                        || (delivery == "runtime_login"
                                            && spec.login_runtime.is_some());
                                    // bosund `secretValue`: open with the machine's box key, then
                                    // require canonical `{ request, bind, value }`.
                                    let value = body["sealed"]
                                        .as_str()
                                        .and_then(|sealed| from_b64u(sealed).ok())
                                        .and_then(|sealed| {
                                            open_sealed_box(&machine_for_server.box_secret, &sealed)
                                                .ok()
                                        })
                                        .and_then(|plain| String::from_utf8(plain).ok())
                                        .and_then(|text| {
                                            let parsed: Value = serde_json::from_str(&text).ok()?;
                                            let fields = parsed.as_object()?;
                                            let value = fields.get("value")?.as_str()?;
                                            (fields.len() == 3
                                                && parsed["request"] == id
                                                && parsed["bind"] == spec.bind
                                                && !value.is_empty()
                                                && canonicalize_value(&parsed).ok()? == text)
                                                .then(|| value.to_owned())
                                        });
                                    match value {
                                        _ if !offered => rejected("delivery_not_offered"),
                                        None => rejected("stale_secret"),
                                        Some(value) => {
                                            opened_secrets_srv.lock().unwrap().push((
                                                id.to_owned(),
                                                delivery.to_owned(),
                                                value,
                                            ));
                                            waiting.remove(id);
                                            // `runtime_login` is accepted here without a record,
                                            // so the test can see what the client shows in between.
                                            if delivery != "runtime_login" {
                                                new_bodies.push(secret_record(
                                                    id,
                                                    spec,
                                                    "completed",
                                                    5_000,
                                                    json!({ "resolution": {
                                                        "by": client_dev, "at": 5_000,
                                                        "delivery": delivery, "deleteAt": 9_000,
                                                    } }),
                                                    &machine_for_server.device,
                                                ));
                                            }
                                            accepted.clone()
                                        }
                                    }
                                }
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
                    reply = Some(serde_json::to_value(&reply_env).unwrap());
                }
            }

            if let Some(reply) = reply {
                ws.send(Message::Text(reply.to_string().into())).await.unwrap();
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
        "bosun-live-secret-test-{}",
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
            title: Some("Live Secret Thread".into()),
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
    // The unanswerable record is published last, so every card that will exist exists by then.
    wait_until("verified secret request records", || {
        secret_card(&engine, &thread_id, "sec_decline").is_some()
            && engine.all_thread_details()[&thread_id].timeline.len() >= 5
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    // 1. Projection: one card per answerable request, with the fields the card and an answer need.
    let secret_cards: Vec<TimelineItemView> = engine.all_thread_details()[&thread_id]
        .timeline
        .iter()
        .filter(|it| matches!(it, TimelineItemView::SecretRequest { .. }))
        .cloned()
        .collect();
    assert_eq!(secret_cards.len(), 5, "{secret_cards:?}");
    assert!(
        secret_card(&engine, &thread_id, "sec_unbound").is_none(),
        "a request without a binding could never be answered, so it gets no card"
    );
    match secret_card(&engine, &thread_id, "sec_use").unwrap() {
        TimelineItemView::SecretRequest {
            id,
            request_id,
            env_name,
            description,
            status,
            url,
            consumer_host,
            login_runtime,
            ttl_secs,
            delivered_mode,
            ts_ms,
            ..
        } => {
            assert_eq!(id, "itm_sec_use");
            assert_eq!(request_id, "sec_use");
            assert_eq!(env_name, "NPM_TOKEN");
            assert_eq!(description, "Publish the package");
            assert_eq!(status, SecretRequestStatus::Pending);
            assert_eq!(url.as_deref(), Some("https://www.npmjs.com/settings/tokens"));
            assert_eq!(consumer_host.as_deref(), Some("registry.npmjs.org"));
            assert_eq!(login_runtime, None);
            assert_eq!(ttl_secs, Some(3_600));
            assert_eq!(delivered_mode, None);
            assert_eq!(ts_ms, 2_000);
        }
        other => panic!("unexpected card {other:?}"),
    }
    match secret_card(&engine, &thread_id, "sec_login").unwrap() {
        TimelineItemView::SecretRequest {
            consumer_host,
            login_runtime,
            ttl_secs,
            url,
            ..
        } => {
            assert_eq!(consumer_host, None);
            assert_eq!(login_runtime.as_deref(), Some("codex"));
            assert_eq!(ttl_secs, Some(7_200));
            assert_eq!(url, None);
        }
        other => panic!("unexpected card {other:?}"),
    }
    match secret_card(&engine, &thread_id, "sec_file").unwrap() {
        TimelineItemView::SecretRequest {
            consumer_host,
            login_runtime,
            ttl_secs,
            ..
        } => assert_eq!((consumer_host, login_runtime, ttl_secs), (None, None, None)),
        other => panic!("unexpected card {other:?}"),
    }
    // A pending request needs the user's attention exactly like any other waiting card.
    {
        let state = engine.state();
        let waiting_secrets: BTreeSet<String> = state
            .attention
            .iter()
            .filter(|a| a.kind == AttentionKind::Secret && a.thread_id == thread_id)
            .map(|a| a.request_id.clone())
            .collect();
        assert_eq!(
            waiting_secrets,
            key_set(&["sec_use", "sec_login", "sec_file", "sec_expired", "sec_decline"])
        );
        let summary = state.threads.iter().find(|t| t.id == thread_id).unwrap();
        assert_eq!(summary.pending_attention_count, 5);
        assert_eq!(summary.badge, ThreadBadge::Waiting(WaitingKind::Secret));
    }

    let submit = |request_id: &str, value: &str, delivery: Option<SecretDelivery>| {
        engine.dispatch(ClientAction::SubmitSecret {
            thread_id: thread_id.clone(),
            request_id: request_id.to_owned(),
            value: Zeroizing::new(value.to_owned()),
            delivery,
        })
    };

    // 2. A delivery the request does not offer is refused here; nothing reaches the machine.
    for (request_id, delivery) in [
        ("sec_file", SecretDelivery::Use),
        ("sec_file", SecretDelivery::RuntimeLogin),
        ("sec_use", SecretDelivery::RuntimeLogin),
        ("sec_login", SecretDelivery::Use),
    ] {
        let err = submit(request_id, VALUE_REFUSED, Some(delivery)).await.unwrap_err();
        assert!(
            matches!(&err, EngineError::InvalidInput(msg) if msg.starts_with("delivery_not_offered")),
            "{request_id} {delivery:?}: got {err:?}"
        );
        assert_no_plaintext("a refusal", &err.to_string());
        assert_eq!(
            card_status(&engine, &thread_id, request_id),
            (SecretRequestStatus::Pending, None)
        );
    }
    let err = submit("sec_missing", VALUE_REFUSED, None).await.unwrap_err();
    assert!(matches!(&err, EngineError::RequestNotFound(id) if id == "sec_missing"), "got {err:?}");
    let err = submit("sec_unbound", VALUE_REFUSED, None).await.unwrap_err();
    assert!(matches!(&err, EngineError::RequestNotFound(_)), "got {err:?}");
    let err = submit("sec_use", "   ", None).await.unwrap_err();
    assert!(matches!(&err, EngineError::InvalidInput(_)), "got {err:?}");
    let err = engine
        .dispatch(ClientAction::DeclineSecret {
            thread_id: thread_id.clone(),
            request_id: "sec_missing".into(),
        })
        .await
        .unwrap_err();
    // A refusal for a request this client holds no verified record of cannot carry the request
    // id and binding. It is left to the machine to judge, and its rejection is what the caller
    // sees: never a local success.
    assert!(
        matches!(&err, EngineError::CommandRejected(code) if code == "stale_secret"),
        "got {err:?}"
    );
    assert!(
        ops_named(&executed_ops, "secret_provide").is_empty(),
        "a locally refused answer must never be sent"
    );
    {
        let declines = ops_named(&executed_ops, "secret_decline");
        assert_eq!(declines.len(), 1);
        assert_eq!(keys_without_checkpoint(&declines[0]), key_set(&["op", "thread", "item"]));
        assert_eq!(declines[0]["item"], "sec_missing");
    }

    // 3. No delivery given + a consumer on the request: `use`. The machine's `completed` record
    //    then replaces the card.
    submit("sec_use", VALUE_USE, None).await.unwrap();
    assert_eq!(
        card_status(&engine, &thread_id, "sec_use"),
        (SecretRequestStatus::Submitted, Some(SecretDelivery::Use))
    );
    wait_until("the machine's completed record", || {
        matches!(
            secret_card(&engine, &thread_id, "sec_use"),
            Some(TimelineItemView::SecretRequest { ts_ms: 5_000, .. })
        )
    })
    .await;
    match secret_card(&engine, &thread_id, "sec_use").unwrap() {
        TimelineItemView::SecretRequest {
            status,
            delivered_mode,
            description,
            ..
        } => {
            assert_eq!(status, SecretRequestStatus::Submitted);
            assert_eq!(delivered_mode, Some(SecretDelivery::Use));
            assert_eq!(description, "Publish the package");
        }
        other => panic!("unexpected card {other:?}"),
    }

    // 4. No delivery given + only a runtime login: `runtime_login`. The fake machine accepts
    //    without publishing a record, so this is the state the client shows on the acceptance
    //    alone.
    submit("sec_login", VALUE_LOGIN, None).await.unwrap();
    assert_eq!(
        card_status(&engine, &thread_id, "sec_login"),
        (SecretRequestStatus::Submitted, Some(SecretDelivery::RuntimeLogin))
    );

    // 5. Neither offered: `file`. While the machine has not answered yet the card stays pending
    //    and the command is not in the on-disk outbox.
    let (release_tx, release_rx) = oneshot::channel::<()>();
    *hold_reply.lock().unwrap() = Some(release_rx);
    let in_flight = tokio::spawn({
        let engine = engine.clone();
        let thread_id = thread_id.clone();
        async move {
            engine
                .dispatch(ClientAction::SubmitSecret {
                    thread_id,
                    request_id: "sec_file".into(),
                    value: Zeroizing::new(VALUE_FILE.to_owned()),
                    delivery: None,
                })
                .await
        }
    });
    wait_until("the held secret_provide to reach the machine", || {
        ops_named(&executed_ops, "secret_provide").len() == 3
    })
    .await;
    assert_eq!(
        card_status(&engine, &thread_id, "sec_file"),
        (SecretRequestStatus::Pending, None),
        "the card must not change before the machine answered"
    );
    let queued = outbox_commands(&live_dir, live_creds.as_ref());
    assert!(
        queued.iter().all(|cmd| cmd["op"] != "secret_provide" && cmd.get("sealed").is_none()),
        "a sealed secret must never be written to the outbox: {queued:?}"
    );
    release_tx.send(()).unwrap();
    in_flight.await.unwrap().unwrap();
    wait_until("the completed record of the file delivery", || {
        matches!(
            secret_card(&engine, &thread_id, "sec_file"),
            Some(TimelineItemView::SecretRequest { ts_ms: 5_000, .. })
        )
    })
    .await;
    assert_eq!(
        card_status(&engine, &thread_id, "sec_file"),
        (SecretRequestStatus::Submitted, Some(SecretDelivery::File))
    );

    // 6. A machine rejection is an error, and the card stays pending.
    let err = submit("sec_expired", VALUE_EXPIRED, None).await.unwrap_err();
    assert!(
        matches!(&err, EngineError::CommandRejected(code) if code == "expired"),
        "got {err:?}"
    );
    assert_no_plaintext("a rejection", &err.to_string());
    assert_eq!(
        card_status(&engine, &thread_id, "sec_expired"),
        (SecretRequestStatus::Pending, None)
    );
    // An answer to a request the machine already resolved is its rejection too, not a success.
    let err = submit("sec_use", VALUE_USE, None).await.unwrap_err();
    assert!(
        matches!(&err, EngineError::CommandRejected(code) if code == "already_resolved"),
        "got {err:?}"
    );

    // What the machine received: exactly the contract's fields, and a box only it can open.
    {
        let provides = ops_named(&executed_ops, "secret_provide");
        assert_eq!(provides.len(), 5, "{provides:?}");
        for cmd in &provides {
            assert_eq!(
                keys_without_checkpoint(cmd),
                key_set(&["op", "thread", "item", "request", "bind", "sealed", "delivery", "origin"]),
                "secret_provide carries exactly the fields bosund allows"
            );
            assert_eq!(cmd["thread"], thread_id.as_str());
            assert_eq!(cmd["origin"], "user");
            assert_no_plaintext("a secret_provide command", &cmd.to_string());
        }
        assert_eq!(provides[0]["item"], "itm_sec_use");
        assert_eq!(provides[0]["request"], "sec_use");
        assert_eq!(provides[0]["bind"], "bind_use");
        assert_eq!(provides[0]["delivery"], "use");
        assert_eq!(provides[1]["item"], "itm_sec_login");
        assert_eq!(provides[1]["delivery"], "runtime_login");
        assert_eq!(provides[2]["item"], "itm_sec_file");
        assert_eq!(provides[2]["delivery"], "file");
        assert_eq!(provides[3]["request"], "sec_expired");
        assert_eq!(provides[3]["delivery"], "file");

        // Every sealed box opens with the machine's box key, and with no other key.
        let stranger = create_device(DeviceRole::Machine);
        for (cmd, value) in provides.iter().zip([VALUE_USE, VALUE_LOGIN, VALUE_FILE, VALUE_EXPIRED]) {
            let sealed = from_b64u(cmd["sealed"].as_str().unwrap()).unwrap();
            let plain = open_sealed_box(&machine_id.box_secret, &sealed).unwrap();
            let text = String::from_utf8(plain).unwrap();
            let parsed: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(
                parsed,
                json!({ "request": cmd["request"], "bind": cmd["bind"], "value": value })
            );
            assert_eq!(canonicalize_value(&parsed).unwrap(), text, "plaintext must be canonical");
            assert!(open_sealed_box(&stranger.box_secret, &sealed).is_err());
            assert!(open_sealed_box(&client_id.box_secret, &sealed).is_err());
        }
        assert_eq!(
            *opened_secrets.lock().unwrap(),
            vec![
                ("sec_use".to_owned(), "use".to_owned(), VALUE_USE.to_owned()),
                ("sec_login".to_owned(), "runtime_login".to_owned(), VALUE_LOGIN.to_owned()),
                ("sec_file".to_owned(), "file".to_owned(), VALUE_FILE.to_owned()),
            ],
            "the machine accepted exactly the answers it could open and bind to a request"
        );
    }

    // 7. Decline: sent as `secret_decline`; the card changes only once the machine accepted.
    //    (A decline carries no secret and is written to the outbox like any other command, which
    //    also shows that the outbox read above can see a queued command.)
    let (release_tx, release_rx) = oneshot::channel::<()>();
    *hold_reply.lock().unwrap() = Some(release_rx);
    let in_flight = tokio::spawn({
        let engine = engine.clone();
        let thread_id = thread_id.clone();
        async move {
            engine
                .dispatch(ClientAction::DeclineSecret {
                    thread_id,
                    request_id: "sec_decline".into(),
                })
                .await
        }
    });
    wait_until("the held secret_decline to reach the machine", || {
        ops_named(&executed_ops, "secret_decline").len() == 2
    })
    .await;
    assert_eq!(
        card_status(&engine, &thread_id, "sec_decline"),
        (SecretRequestStatus::Pending, None)
    );
    let queued = outbox_commands(&live_dir, live_creds.as_ref());
    assert!(
        queued.iter().any(|cmd| cmd["op"] == "secret_decline"),
        "an in-flight decline is in the outbox, so the outbox read does see commands: {queued:?}"
    );
    release_tx.send(()).unwrap();
    in_flight.await.unwrap().unwrap();
    wait_until("the machine's declined record", || {
        matches!(
            secret_card(&engine, &thread_id, "sec_decline"),
            Some(TimelineItemView::SecretRequest { ts_ms: 6_000, .. })
        )
    })
    .await;
    assert_eq!(
        card_status(&engine, &thread_id, "sec_decline"),
        (SecretRequestStatus::Cancelled, None)
    );
    {
        // The first one is the refusal of the unknown request above.
        let declines = ops_named(&executed_ops, "secret_decline");
        assert_eq!(declines.len(), 2);
        let decline = &declines[1];
        assert_eq!(
            keys_without_checkpoint(decline),
            key_set(&["op", "thread", "item", "request", "bind", "origin"])
        );
        assert_eq!(decline["thread"], thread_id.as_str());
        assert_eq!(decline["item"], "itm_sec_decline");
        assert_eq!(decline["request"], "sec_decline");
        assert_eq!(decline["bind"], "bind_decline");
        assert_eq!(decline["origin"], "user");
    }

    // 8. Later records of the machine move the cards on. A cancelled record carries its
    //    cancellation code in `reason`; the card keeps the description it had.
    let requests = machine_requests();
    engine
        .dispatch(ClientAction::DeleteSecret {
            thread_id: thread_id.clone(),
            request_id: "sec_use".into(),
        })
        .await
        .unwrap();
    publish_tx
        .send(secret_record(
            "sec_expired",
            &requests["sec_expired"],
            "cancelled",
            7_001,
            json!({ "reason": "expired" }),
            &machine_id.device,
        ))
        .unwrap();
    wait_until("the deleted and expired records", || {
        matches!(secret_card(&engine, &thread_id, "sec_use"), Some(TimelineItemView::SecretRequest { status: SecretRequestStatus::Deleted, ts_ms: 7_000, delete_at: Some(9_000), .. }))
            && card_status(&engine, &thread_id, "sec_expired").0 == SecretRequestStatus::Cancelled
    })
    .await;
    for (request_id, description) in [
        ("sec_use", "Publish the package"),
        ("sec_expired", "Asked half an hour ago"),
    ] {
        match secret_card(&engine, &thread_id, request_id).unwrap() {
            TimelineItemView::SecretRequest { description: shown, cancel_reason, .. } => {
                let reason = if request_id == "sec_use" { "deleted" } else { "expired" };
                assert_eq!(cancel_reason.as_deref(), Some(reason));
                assert_eq!(shown, description, "{request_id} keeps its description")
            }
            other => panic!("unexpected card {other:?}"),
        }
    }
    {
        let state = engine.state();
        assert!(
            !state.attention.iter().any(|a| a.kind == AttentionKind::Secret),
            "no secret request is waiting any more: {:?}",
            state.attention
        );
        let summary = state.threads.iter().find(|t| t.id == thread_id).unwrap();
        assert_eq!(summary.pending_attention_count, 0);
    }

    // 9. The plaintext is nowhere the client keeps or shows state.
    assert_no_plaintext("AppState", &serde_json::to_string(&engine.state()).unwrap());
    assert_no_plaintext("the bridge snapshot", &bridge_snapshot(&engine));
    assert_no_plaintext(
        "a logged action",
        &format!(
            "{:?}",
            ClientAction::SubmitSecret {
                thread_id: thread_id.clone(),
                request_id: "sec_use".into(),
                value: Zeroizing::new(VALUE_USE.to_owned()),
                delivery: Some(SecretDelivery::Use),
            }
        ),
    );
    for op in executed_ops.lock().unwrap().iter() {
        assert_no_plaintext("a command on the wire", &op.to_string());
    }

    // 10. Cold start from the local store: the cards come back from the machine's records only.
    server_task.abort();
    engine.disconnect_relay();
    drop(engine);
    tokio::time::sleep(Duration::from_millis(80)).await;
    {
        let store = LocalStore::open(&live_dir, live_creds.as_ref()).unwrap();
        let pending = store.pending_commands(200).unwrap();
        assert!(
            pending.iter().all(|entry| entry.command["op"] != "secret_provide"),
            "no secret command may be left in the outbox"
        );
        assert_no_plaintext(
            "the outbox",
            &serde_json::to_string(&pending.iter().map(|e| &e.command).collect::<Vec<_>>())
                .unwrap(),
        );
        let rows = store.timeline(&thread_id, None, 200, false).unwrap();
        assert!(rows.iter().any(|row| row.item_id == "itm_sec_use"));
        assert_no_plaintext(
            "the stored records",
            &serde_json::to_string(&rows.iter().map(|row| &row.item).collect::<Vec<_>>()).unwrap(),
        );
    }
    let restored = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(live_dir.clone()),
        credentials: live_creds.clone(),
        relay_url,
        account_id: Some(account_id),
        email: Some("desktop-live@bosun.test".into()),
        device_identity: Some(client_id),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(card_status(&restored, &thread_id, "sec_use").0, SecretRequestStatus::Deleted);
    assert_eq!(
        card_status(&restored, &thread_id, "sec_file"),
        (SecretRequestStatus::Submitted, Some(SecretDelivery::File))
    );
    assert_eq!(card_status(&restored, &thread_id, "sec_expired").0, SecretRequestStatus::Cancelled);
    assert_eq!(card_status(&restored, &thread_id, "sec_decline").0, SecretRequestStatus::Cancelled);
    assert_eq!(
        card_status(&restored, &thread_id, "sec_login"),
        (SecretRequestStatus::Pending, None),
        "without a record from the machine the client persists no state of its own for a request"
    );
    assert!(secret_card(&restored, &thread_id, "sec_unbound").is_none());
    assert_no_plaintext("the restored bridge snapshot", &bridge_snapshot(&restored));
    drop(restored);
    let _ = std::fs::remove_dir_all(&live_dir);
}
