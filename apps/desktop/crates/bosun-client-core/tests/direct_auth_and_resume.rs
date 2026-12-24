//! End-to-end Rust desktop direct login, interrupted first-device resume, ghost-device cleanup,
//! and strict sign-out verification against an isolated in-process loopback account + relay server.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bosun_client_core::bosun_crypto::{b64u, ed25519_verify, from_b64u_fixed, random_bytes};
use bosun_client_core::bosun_protocol::{
    DeviceList, DeviceRole, RelayAuthChallenge, RelayAuthMode, build_add_entry, create_device,
    device_from_secrets, join_request, parse_grant, relay_auth_digest,
};
use bosun_client_core::{
    ActionOutcome, AuthState, ClientAction, ClientEngine, CredentialError, CredentialKey,
    CredentialStore, EngineError, LiveEngineConfig, MemoryCredentialStore, load_recovery_sync,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use zeroize::Zeroizing;

#[derive(Default)]
struct MockServerState {
    account_id: Option<String>,
    dev_entries: Vec<Value>,
    grants: Vec<Value>,
    post_accounts_calls: usize,
    drop_ws_once: bool,
}

async fn start_mock_account_relay(
    state: Arc<Mutex<MockServerState>>,
) -> (String, String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let http_origin = format!("http://127.0.0.1:{}", addr.port());
    let ws_url = format!("ws://127.0.0.1:{}/ws", addr.port());
    let ws_url_for_task = ws_url.clone();

    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let state = state.clone();
            let ws_url = ws_url_for_task.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16 * 1024];
                let mut n_total = 0usize;
                let header_end = loop {
                    let n = match stream.read(&mut buf[n_total..]).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    n_total += n;
                    if let Some(pos) = buf[..n_total].windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                    if n_total == buf.len() {
                        return;
                    }
                };
                let head_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let mut lines = head_str.lines();
                let req_line = lines.next().unwrap_or("");
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let mut is_ws = false;
                let mut ws_key = String::new();
                let mut content_len = 0usize;
                for line in lines {
                    if let Some((k, v)) = line.split_once(':') {
                        let kl = k.trim().to_ascii_lowercase();
                        let vt = v.trim();
                        if kl == "upgrade" && vt.eq_ignore_ascii_case("websocket") {
                            is_ws = true;
                        } else if kl == "sec-websocket-key" {
                            ws_key = vt.to_owned();
                        } else if kl == "content-length" {
                            content_len = vt.parse().unwrap_or(0);
                        }
                    }
                }

                if is_ws && path == "/ws" {
                    let should_drop = {
                        let mut st = state.lock().unwrap();
                        if st.drop_ws_once {
                            st.drop_ws_once = false;
                            true
                        } else {
                            false
                        }
                    };
                    // Complete WebSocket handshake manually so we can drop or run full protocol cleanly.
                    use sha1_smol_or_tungstenite::accept_ws;
                    let Ok(mut ws) = accept_ws(stream, &ws_key).await else {
                        return;
                    };
                    if should_drop {
                        let _ = ws.close(None).await;
                        return;
                    }
                    handle_mock_ws(ws, state, ws_url).await;
                    return;
                }

                let mut body = buf[header_end + 4..n_total].to_vec();
                while body.len() < content_len {
                    let mut tmp = [0u8; 4096];
                    let Ok(n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&tmp[..n]);
                }
                body.truncate(content_len);

                let (status, extra_headers, resp_body) = match (method, path) {
                    ("POST", "/api/auth/email-otp/send-verification-otp") => {
                        ("200 OK", "", json!({ "success": true }).to_string())
                    }
                    ("POST", "/api/auth/sign-in/email-otp") => (
                        "200 OK",
                        "Set-Cookie: better-auth.session_token=mock_session_tok; Path=/; HttpOnly; SameSite=Lax\r\n",
                        json!({ "user": { "email": "mac-test@example.test" } }).to_string(),
                    ),
                    ("POST", "/api/auth/sign-out") => ("200 OK", "", json!({ "success": true }).to_string()),
                    ("GET", "/v0/accounts") => {
                        let acc = state.lock().unwrap().account_id.clone();
                        let payload = match acc {
                            Some(id) => json!({
                                "accountId": id,
                                "email": "mac-test@example.test",
                                "sponsorOnline": false,
                                "sponsorReachable": false,
                                "pairV1": false,
                                "vaults": []
                            }),
                            None => Value::Null,
                        };
                        ("200 OK", "", payload.to_string())
                    }
                    ("POST", "/v0/accounts") => {
                        let mut st = state.lock().unwrap();
                        st.post_accounts_calls += 1;
                        let genesis: Value = serde_json::from_slice(&body).expect("valid genesis json");
                        let acc_id = genesis["account"].as_str().expect("account id").to_owned();
                        let list = DeviceList::verify(&acc_id, std::slice::from_ref(&genesis), None)
                            .expect("valid genesis signature");
                        st.account_id = Some(list.account().to_owned());
                        st.dev_entries = vec![genesis];
                        ("201 Created", "", json!({ "accountId": acc_id }).to_string())
                    }
                    _ => ("404 Not Found", "", json!({ "error": "not_found" }).to_string()),
                };

                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = stream.write_all(reply.as_bytes()).await;
            });
        }
    });

    (http_origin, ws_url, handle)
}

mod sha1_smol_or_tungstenite {
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpStream;
    use tokio_tungstenite::WebSocketStream;
    use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
    use tokio_tungstenite::tungstenite::protocol::Role;

    pub async fn accept_ws(
        mut stream: TcpStream,
        key: &str,
    ) -> Result<WebSocketStream<TcpStream>, std::io::Error> {
        let accept = derive_accept_key(key.as_bytes());
        let resp = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        );
        stream.write_all(resp.as_bytes()).await?;
        stream.flush().await?;
        Ok(WebSocketStream::from_raw_socket(stream, Role::Server, None).await)
    }
}

async fn handle_mock_ws(
    mut ws: tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    state: Arc<Mutex<MockServerState>>,
    ws_url: String,
) {
    // 1. Expect hello
    let Some(Ok(Message::Text(hello_txt))) = ws.next().await else {
        return;
    };
    let Ok(hello) = serde_json::from_str::<Value>(hello_txt.as_str()) else {
        return;
    };
    let account = hello["account"].as_str().unwrap_or("").to_owned();
    let device = hello["device"].as_str().unwrap_or("").to_owned();
    let mode_str = hello["mode"].as_str().unwrap_or("device");
    let mode = if mode_str == "recovery" {
        RelayAuthMode::Recovery
    } else {
        RelayAuthMode::Device
    };

    let nonce = b64u(&random_bytes::<32>());
    let at = chrono::Utc::now().timestamp_millis();
    let challenge = RelayAuthChallenge {
        relay: ws_url.clone(),
        nonce: nonce.clone(),
        at,
    };
    let _ = ws
        .send(Message::Text(
            json!({ "v": 0, "t": "challenge", "relay": ws_url, "nonce": nonce, "at": at })
                .to_string()
                .into(),
        ))
        .await;

    // 2. Expect auth & verify Ed25519 signature against verified DeviceList!
    let Some(Ok(Message::Text(auth_txt))) = ws.next().await else {
        return;
    };
    let Ok(auth_msg) = serde_json::from_str::<Value>(auth_txt.as_str()) else {
        return;
    };
    let sig_b64 = auth_msg["sig"].as_str().unwrap_or("");
    let Ok(sig) = from_b64u_fixed::<64>(sig_b64) else {
        return;
    };
    let auth_ok = {
        let st = state.lock().unwrap();
        if let Ok(list) = DeviceList::verify(&account, &st.dev_entries, None) {
            let pk = match mode {
                RelayAuthMode::Recovery => list.account_root(),
                RelayAuthMode::Device => list.require_active(&device, None).ok().map(|d| d.sign),
            };
            if let Some(pk) = pk {
                if let Ok(digest) = relay_auth_digest(&account, &device, &challenge, mode) {
                    ed25519_verify(&pk, &digest, &sig)
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        }
    };
    if !auth_ok {
        let _ = ws
            .send(Message::Text(
                json!({ "v": 0, "t": "error", "code": "unauthorized", "message": "bad auth" })
                    .to_string()
                    .into(),
            ))
            .await;
        return;
    }

    let _ = ws
        .send(Message::Text(
            json!({ "v": 0, "t": "welcome", "device": device, "metaResume": true })
                .to_string()
                .into(),
        ))
        .await;

    // 3. Process devs, dev, grants, grant frames using real bosun_protocol verification.
    while let Some(Ok(msg)) = ws.next().await {
        let Message::Text(txt) = msg else {
            continue;
        };
        let Ok(frame) = serde_json::from_str::<Value>(txt.as_str()) else {
            continue;
        };
        match frame["t"].as_str().unwrap_or("") {
            "devs" => {
                let after = frame["after"].as_u64().unwrap_or(0) as usize;
                let (entries, head) = {
                    let st = state.lock().unwrap();
                    let slice = st.dev_entries.iter().skip(after).cloned().collect::<Vec<_>>();
                    let head = DeviceList::verify(&account, &st.dev_entries, None)
                        .ok()
                        .and_then(|l| l.checkpoint().ok())
                        .map(|c| json!({ "seq": c.seq, "hash": c.hash }));
                    (slice, head)
                };
                for e in &entries {
                    let _ = ws.send(Message::Text(e.to_string().into())).await;
                }
                let next = after + entries.len();
                let _ = ws
                    .send(Message::Text(
                        json!({
                            "v": 0,
                            "t": "devs_end",
                            "account": account,
                            "next": next,
                            "more": false,
                            "head": head
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
            }
            "dev" => {
                let res = {
                    let mut st = state.lock().unwrap();
                    let mut list = DeviceList::verify(&account, &st.dev_entries, None)
                        .expect("existing list valid");
                    match list.append(&frame) {
                        Ok(()) => {
                            st.dev_entries.push(frame.clone());
                            Ok(())
                        }
                        Err(e) => Err(e.code().to_owned()),
                    }
                };
                match res {
                    Ok(()) => {
                        let seq = frame["seq"].as_u64().unwrap_or(0);
                        let _ = ws
                            .send(Message::Text(
                                json!({ "v": 0, "t": "dev_appended", "account": account, "seq": seq })
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                    }
                    Err(code) => {
                        let _ = ws
                            .send(Message::Text(
                                json!({ "v": 0, "t": "rejected", "code": code })
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                    }
                }
            }
            "grants" => {
                let after = frame["after"].as_u64().unwrap_or(0) as usize;
                let matching: Vec<Value> = {
                    let st = state.lock().unwrap();
                    st.grants
                        .iter()
                        .skip(after)
                        .filter(|g| g["to"].as_str() == Some(device.as_str()))
                        .cloned()
                        .collect()
                };
                for g in &matching {
                    let _ = ws.send(Message::Text(g.to_string().into())).await;
                }
                let next = { state.lock().unwrap().grants.len() };
                let _ = ws
                    .send(Message::Text(
                        json!({ "v": 0, "t": "grants_end", "next": next, "more": false })
                            .to_string()
                            .into(),
                    ))
                    .await;
            }
            "grant" => {
                let valid = parse_grant(&frame).is_ok();
                if valid {
                    let scope = frame["scope"].as_str().unwrap_or("").to_owned();
                    let key = frame["key"].as_str().unwrap_or("").to_owned();
                    let to = frame["to"].as_str().unwrap_or("").to_owned();
                    state.lock().unwrap().grants.push(frame);
                    let _ = ws
                        .send(Message::Text(
                            json!({ "v": 0, "t": "granted", "scope": scope, "key": key, "to": to })
                                .to_string()
                                .into(),
                        ))
                        .await;
                } else {
                    let _ = ws
                        .send(Message::Text(
                            json!({ "v": 0, "t": "rejected", "code": "invalid" })
                                .to_string()
                                .into(),
                        ))
                        .await;
                }
            }
            _ => {}
        }
    }
}

struct ControlledCredentialStore {
    inner: MemoryCredentialStore,
    fail_writes: AtomicBool,
    fail_device_delete: AtomicBool,
    write_attempts: AtomicUsize,
}

impl ControlledCredentialStore {
    fn new() -> Self {
        Self {
            inner: MemoryCredentialStore::new(),
            fail_writes: AtomicBool::new(false),
            fail_device_delete: AtomicBool::new(false),
            write_attempts: AtomicUsize::new(0),
        }
    }
}

impl CredentialStore for ControlledCredentialStore {
    fn backend_name(&self) -> Result<&'static str, CredentialError> {
        Ok("controlled-memory")
    }

    fn get_bytes(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
        self.inner.get_bytes(key)
    }

    fn set_bytes(&self, key: &CredentialKey, value: &[u8]) -> Result<(), CredentialError> {
        self.write_attempts.fetch_add(1, Ordering::SeqCst);
        if self.fail_writes.load(Ordering::SeqCst)
            && matches!(
                key,
                CredentialKey::RecoverySync(_)
                    | CredentialKey::LocalRecoverySync(_)
                    | CredentialKey::FirstDeviceEnrollment
            )
        {
            return Err(CredentialError::Locked);
        }
        self.inner.set_bytes(key, value)
    }

    fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError> {
        if self.fail_device_delete.load(Ordering::SeqCst)
            && matches!(key, CredentialKey::DeviceSigning)
        {
            return Err(CredentialError::Locked);
        }
        self.inner.delete(key)
    }
}

#[tokio::test]
async fn native_sign_in_fails_closed_before_bind_resumes_after_drop_and_cleans_ghost_devices() {
    let server_state = Arc::new(Mutex::new(MockServerState::default()));
    let (http_origin, ws_url, server_handle) = start_mock_account_relay(server_state.clone()).await;

    let creds = Arc::new(ControlledCredentialStore::new());
    let temp_dir = tempfile::tempdir().expect("temp data dir");
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(temp_dir.path().to_path_buf()),
        credentials: creds.clone(),
        relay_url: ws_url.clone(),
        account_url: http_origin.clone(),
        ..LiveEngineConfig::default()
    })
    .expect("create live engine");

    // 1. Fail closed BEFORE POST /v0/accounts when protected credential write fails!
    creds.fail_writes.store(true, Ordering::SeqCst);
    let err = engine
        .dispatch(ClientAction::SignInEmailOtp {
            account_url: http_origin.clone(),
            email: "mac-test@example.test".into(),
            otp: "123456".into(),
        })
        .await
        .expect_err("storage error must fail closed before remote bind");
    assert!(matches!(err, EngineError::Credential(CredentialError::Locked)));
    assert_eq!(
        server_state.lock().unwrap().post_accounts_calls,
        0,
        "must NEVER call POST /v0/accounts when local credential staging fails"
    );
    creds.fail_writes.store(false, Ordering::SeqCst);

    // 2. Disconnect AFTER POST /v0/accounts lands -> stage persists -> retry resumes exact same account!
    server_state.lock().unwrap().drop_ws_once = true;
    let drop_err = engine
        .dispatch(ClientAction::SignInEmailOtp {
            account_url: http_origin.clone(),
            email: "mac-test@example.test".into(),
            otp: "123456".into(),
        })
        .await
        .expect_err("WS drop after POST /v0/accounts must surface error");
    assert!(matches!(drop_err, EngineError::Relay(_)));
    let bound_account_id = server_state
        .lock()
        .unwrap()
        .account_id
        .clone()
        .expect("POST /v0/accounts bound account");
    assert!(
        creds
            .get_bytes(&CredentialKey::FirstDeviceEnrollment)
            .unwrap()
            .is_some(),
        "resumable first-device stage must remain stored across interruption"
    );
    assert!(
        load_recovery_sync(creds.as_ref(), &bound_account_id)
            .unwrap()
            .is_some(),
        "recovery-sync slot must remain persisted across interruption"
    );

    // Retry succeeds cleanly by resuming the staged enrollment (ZERO duplicate POST /v0/accounts!).
    let outcome1 = engine
        .dispatch(ClientAction::SignInEmailOtp {
            account_url: http_origin.clone(),
            email: "mac-test@example.test".into(),
            otp: "123456".into(),
        })
        .await
        .expect("retry resumes interrupted first-device enrollment");
    assert_eq!(server_state.lock().unwrap().post_accounts_calls, 1);
    let first_device_id = match outcome1 {
        ActionOutcome::SignedIn { account_id, .. } => {
            assert_eq!(account_id, bound_account_id);
            match engine.state().auth_state {
                AuthState::SignedIn { device_id, .. } => device_id,
                other => panic!("expected SignedIn, got {other:?}"),
            }
        }
        other => panic!("expected SignedIn, got {other:?}"),
    };
    assert!(
        creds
            .get_bytes(&CredentialKey::FirstDeviceEnrollment)
            .unwrap()
            .is_none(),
        "stage journal must clear after verified completion"
    );

    // Add an UNRELATED second client device to prove Mac re-login NEVER revokes unrelated clients.
    let unrelated_client = create_device(DeviceRole::Client);
    {
        let mut st = server_state.lock().unwrap();
        let list = DeviceList::verify(&bound_account_id, &st.dev_entries, None).unwrap();
        let sign_seed: [u8; 32] = creds
            .get_bytes(&CredentialKey::DeviceSigning)
            .unwrap()
            .unwrap()
            .as_slice()
            .try_into()
            .unwrap();
        let box_secret: [u8; 32] = creds
            .get_bytes(&CredentialKey::DeviceEncryption)
            .unwrap()
            .unwrap()
            .as_slice()
            .try_into()
            .unwrap();
        let dev1 = device_from_secrets(DeviceRole::Client, sign_seed, box_secret);
        let add_unrelated = build_add_entry(
            &list,
            &dev1.device,
            &dev1.sign_seed,
            &join_request(&unrelated_client, &bound_account_id),
            chrono::Utc::now().timestamp_millis() as u64,
        )
        .unwrap();
        st.dev_entries.push(add_unrelated);
    }

    // 3. Explicit SignOut -> clears active keys & state while keeping RecoverySync & SelfDevices.
    engine
        .dispatch(ClientAction::SignOut)
        .await
        .expect("sign out cleanly");
    assert!(matches!(engine.state().auth_state, AuthState::SignedOut));
    assert!(
        creds
            .get_bytes(&CredentialKey::DeviceSigning)
            .unwrap()
            .is_none()
    );
    assert!(
        creds
            .get_bytes(&CredentialKey::DeviceEncryption)
            .unwrap()
            .is_none()
    );

    // 4. Direct re-login #2 -> same account_id, revokes ONLY first_device_id, preserves unrelated_client, rotates k1->k2!
    let outcome2 = engine
        .dispatch(ClientAction::SignInEmailOtp {
            account_url: http_origin.clone(),
            email: "mac-test@example.test".into(),
            otp: "654321".into(),
        })
        .await
        .expect("direct re-login #2 succeeds without recovery UI");
    let second_device_id = match outcome2 {
        ActionOutcome::SignedIn { account_id, .. } => {
            assert_eq!(account_id, bound_account_id);
            match engine.state().auth_state {
                AuthState::SignedIn { device_id, .. } => device_id,
                other => panic!("expected SignedIn, got {other:?}"),
            }
        }
        other => panic!("expected SignedIn, got {other:?}"),
    };
    assert_ne!(second_device_id, first_device_id);
    {
        let st = server_state.lock().unwrap();
        let list = DeviceList::verify(&bound_account_id, &st.dev_entries, None).unwrap();
        assert!(!list.is_active(&first_device_id), "first self-device must be revoked");
        assert!(list.is_active(&second_device_id), "replacement self-device must be active");
        assert!(
            list.is_active(&unrelated_client.device),
            "unrelated client device must NEVER be revoked"
        );
        assert_eq!(list.active_account_key(), Some("k2"));
        assert!(!list.account_key_publication_suspended());
    }

    // Verify engine.verified_devices() truthfully distinguishes active vs revoked devices.
    let roster = engine.verified_devices();
    let active_ids: Vec<&str> = roster
        .iter()
        .filter(|d| d.get("revokedAt").is_none())
        .filter_map(|d| d["device"].as_str())
        .collect();
    assert_eq!(active_ids.len(), 2);
    assert!(active_ids.contains(&second_device_id.as_str()));
    assert!(active_ids.contains(&unrelated_client.device.as_str()));

    // 5. Repeat SignOut + direct re-login #3 -> rotates k2->k3, revokes second_device_id, ZERO ghost accumulation!
    engine.dispatch(ClientAction::SignOut).await.expect("sign out #2");
    let outcome3 = engine
        .dispatch(ClientAction::SignInEmailOtp {
            account_url: http_origin.clone(),
            email: "mac-test@example.test".into(),
            otp: "111222".into(),
        })
        .await
        .expect("direct re-login #3 succeeds");
    let third_device_id = match outcome3 {
        ActionOutcome::SignedIn { account_id, .. } => {
            assert_eq!(account_id, bound_account_id);
            match engine.state().auth_state {
                AuthState::SignedIn { device_id, .. } => device_id,
                other => panic!("expected SignedIn, got {other:?}"),
            }
        }
        other => panic!("expected SignedIn, got {other:?}"),
    };
    {
        let st = server_state.lock().unwrap();
        let list = DeviceList::verify(&bound_account_id, &st.dev_entries, None).unwrap();
        assert!(!list.is_active(&first_device_id));
        assert!(!list.is_active(&second_device_id));
        assert!(list.is_active(&third_device_id));
        assert!(list.is_active(&unrelated_client.device));
        assert_eq!(list.active_account_key(), Some("k3"));
        assert!(!list.account_key_publication_suspended());
    }

    // 6. Strict SignOut failure guard: if Keychain delete fails, in-memory state STILL clears to SignedOut
    //    AND SignOut propagates the credential error loudly instead of silently retaining an active session.
    creds.fail_device_delete.store(true, Ordering::SeqCst);
    let signout_err = engine
        .dispatch(ClientAction::SignOut)
        .await
        .expect_err("sticky credential delete must propagate error on SignOut");
    assert!(matches!(
        signout_err,
        EngineError::Credential(CredentialError::Locked)
    ));
    assert!(
        matches!(engine.state().auth_state, AuthState::SignedOut),
        "in-memory workspace must STILL tear down to SignedOut even if credential cleanup errors"
    );

    engine.disconnect_relay();
    server_handle.abort();
}
