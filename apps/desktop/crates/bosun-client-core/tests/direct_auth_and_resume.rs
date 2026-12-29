//! End-to-end Rust desktop direct login, interrupted first-device resume, ghost-device cleanup,
//! strict sign-out verification, and browser OAuth (GitHub / Google) sign-in against an isolated
//! in-process loopback account + relay server.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bosun_client_core::bosun_crypto::{
    b64u, ed25519_verify, from_b64u_fixed, random_bytes, sha256,
};
use bosun_client_core::bosun_protocol::{
    DeviceList, DeviceRole, RelayAuthChallenge, RelayAuthMode, build_add_entry, build_revoke_entry, create_device,
    device_from_secrets, join_request, parse_grant, relay_auth_digest,
};
use bosun_client_core::{
    ActionOutcome, ArtifactHostError, AuthState, ClientAction, ClientEngine, CredentialError,
    CredentialKey, CredentialStore, EngineError, LiveEngineConfig, MemoryCredentialStore,
    NATIVE_OAUTH_TTL_MS, OAuthProvider, load_recovery_sync, oauth_state_from_poll_secret,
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
    /// Body of `GET /v0/auth/providers`; `None` answers 404.
    auth_providers: Option<Value>,
    /// Finished browser authorizations keyed by OAuth `state`; the first poll that finds one consumes it.
    oauth_results: HashMap<String, MockOAuthResult>,
    /// Every `POST /v0/auth/oauth/poll` the server accepted for processing.
    oauth_polls: Vec<MockOAuthPoll>,
    /// Polls turned away with 403 because their `Origin` was missing or not the service origin.
    oauth_forbidden_polls: usize,
    /// Codes presented to `POST /v0/auth/oauth/exchange`.
    oauth_codes: Vec<String>,
    /// Answers the next poll with this status line instead of looking the state up.
    oauth_poll_status_once: Option<&'static str>,
    /// Holds every poll back this long before it is processed (lets tests act mid-request).
    oauth_poll_delay_ms: u64,
    /// `Cookie` headers presented to `GET /v0/accounts`.
    account_lookup_cookies: Vec<String>,
    sign_out_calls: usize,
    /// Whether a device that can hand over the keys is there.
    sponsor_online: bool,
    session_expired: bool,
    /// `(path, Cookie)` of every sign-in method request.
    login_method_calls: Vec<(String, Option<String>)>,
}

enum MockOAuthResult {
    Ok { user_id: &'static str, email: &'static str },
    Error(&'static str),
    Expired,
}

struct MockOAuthPoll {
    poll_secret: String,
    /// State the server derives from the secret, the way `oauthStateFromPollSecret` does.
    state: String,
}

const MOCK_OAUTH_CODE: &str = "one-time-code-one-time-code-one-time-code-1";
const MOCK_OAUTH_COOKIE: &str = "better-auth.session_token=mock_oauth_session_tok";

/// Server-side derivation written out independently of the client helper:
/// `b64url(sha256(utf8("bosun/oauth-state/v1") || raw32))`.
fn mock_server_oauth_state(poll_secret: &str) -> Option<String> {
    let raw = from_b64u_fixed::<32>(poll_secret).ok()?;
    let mut input = b"bosun/oauth-state/v1".to_vec();
    input.extend_from_slice(&raw);
    Some(b64u(&sha256(&input)))
}

async fn start_mock_account_relay(
    state: Arc<Mutex<MockServerState>>,
) -> (String, String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let http_origin = format!("http://127.0.0.1:{}", addr.port());
    let ws_url = format!("ws://127.0.0.1:{}/ws", addr.port());
    let ws_url_for_task = ws_url.clone();
    let http_origin_for_task = http_origin.clone();

    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let state = state.clone();
            let ws_url = ws_url_for_task.clone();
            let http_origin = http_origin_for_task.clone();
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
                let mut origin_header: Option<String> = None;
                let mut cookie_header: Option<String> = None;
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
                        } else if kl == "origin" {
                            origin_header = Some(vt.to_owned());
                        } else if kl == "cookie" {
                            cookie_header = Some(vt.to_owned());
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
                    ("POST", "/api/auth/sign-out") => {
                        state.lock().unwrap().sign_out_calls += 1;
                        ("200 OK", "", json!({ "success": true }).to_string())
                    }
                    (_, path) if path.starts_with("/v0/account/login-methods") => {
                        let mut st = state.lock().unwrap();
                        st.login_method_calls.push((path.to_owned(), cookie_header.clone()));
                        let list = json!({ "account": st.account_id, "email": { "address": "new@example.test" }, "github": [] });
                        match path.trim_start_matches("/v0/account/login-methods") {
                            "/reauth/email/finish" => (
                                "204 No Content",
                                "Set-Cookie: better-auth.session_token=settings_tok; Path=/; HttpOnly\r\n",
                                String::new(),
                            ),
                            "/github/link" => (
                                "200 OK",
                                "",
                                json!({ "url": format!("{http_origin}/v0/auth/oauth/link?ticket=t") }).to_string(),
                            ),
                            "/github/unlink" => ("409 Conflict", "", json!({ "error": "last_method" }).to_string()),
                            _ => ("200 OK", "", list.to_string()),
                        }
                    }
                    ("GET", "/v0/auth/providers") => match state.lock().unwrap().auth_providers.clone() {
                        Some(providers) => ("200 OK", "", providers.to_string()),
                        None => ("404 Not Found", "", json!({ "error": "not_found" }).to_string()),
                    },
                    // Mirrors `handleNativeOAuthPoll`: allowlisted Origin first, then the entry stored
                    // under the state derived from the secret, consumed on the first non-pending answer.
                    ("POST", path @ ("/v0/auth/oauth/poll" | "/v0/auth/oauth/exchange")) => {
                        let delay_ms = state.lock().unwrap().oauth_poll_delay_ms;
                        if delay_ms > 0 {
                            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        }
                        let mut st = state.lock().unwrap();
                        let poll_secret = serde_json::from_slice::<Value>(&body)
                            .ok()
                            .and_then(|v| v.get("pollSecret").and_then(Value::as_str).map(str::to_owned));
                        if path.ends_with("/exchange") {
                            let sent = serde_json::from_slice::<Value>(&body).unwrap();
                            st.oauth_codes.push(sent["code"].as_str().unwrap().to_owned());
                        }
                        let derived = poll_secret.as_deref().and_then(mock_server_oauth_state);
                        if origin_header.as_deref() != Some(http_origin.as_str()) {
                            st.oauth_forbidden_polls += 1;
                            ("403 Forbidden", "", json!({ "error": "forbidden" }).to_string())
                        } else if let (Some(poll_secret), Some(oauth_state)) = (poll_secret, derived) {
                            st.oauth_polls.push(MockOAuthPoll { poll_secret, state: oauth_state.clone() });
                            if let Some(status) = st.oauth_poll_status_once.take() {
                                (status, "", json!({ "error": "throttled" }).to_string())
                            } else {
                                match st.oauth_results.remove(&oauth_state) {
                                    None => ("202 Accepted", "", json!({ "status": "pending" }).to_string()),
                                    Some(MockOAuthResult::Expired) => {
                                        ("410 Gone", "", json!({ "error": "expired" }).to_string())
                                    }
                                    Some(MockOAuthResult::Error(code)) => {
                                        ("400 Bad Request", "", json!({ "error": code }).to_string())
                                    }
                                    Some(MockOAuthResult::Ok { user_id, email }) => (
                                        "200 OK",
                                        "Set-Cookie: better-auth.session_token=mock_oauth_session_tok; Path=/; HttpOnly; SameSite=Lax\r\n",
                                        json!({ "status": "ok", "user": { "id": user_id, "email": email } }).to_string(),
                                    ),
                                }
                            }
                        } else {
                            ("400 Bad Request", "", json!({ "error": "invalid" }).to_string())
                        }
                    }
                    ("POST", "/v0/join-announcements") => {
                        ("409 Conflict", "", json!({ "error": "no_sponsor" }).to_string())
                    }
                    ("GET", "/v0/accounts") if state.lock().unwrap().session_expired => {
                        ("401 Unauthorized", "", json!({ "error": "unauthorized" }).to_string())
                    }
                    ("GET", "/v0/accounts") => {
                        if let Some(cookie) = cookie_header.clone() {
                            state.lock().unwrap().account_lookup_cookies.push(cookie);
                        }
                        let (acc, sponsor) = {
                            let st = state.lock().unwrap();
                            (st.account_id.clone(), st.sponsor_online)
                        };
                        let payload = match acc {
                            Some(id) => json!({
                                "accountId": id,
                                "email": "mac-test@example.test",
                                "sponsorOnline": sponsor,
                                "sponsorReachable": sponsor,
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
    if hello["mode"] == "pair" {
        while let Some(Ok(Message::Text(text))) = ws.next().await {
            let msg: Value = serde_json::from_str(text.as_str()).unwrap();
            if msg["t"] == "pair_open" {
                let opened = json!({ "v": 0, "t": "pair_opened", "rv": msg["rv"], "expiresAt": u64::MAX >> 12 });
                let _ = ws.send(Message::Text(opened.to_string().into())).await;
            }
        }
        return;
    }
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
    assert!(matches!(err, EngineError::SignInUnfinished(reason)
        if matches!(*reason, EngineError::Credential(CredentialError::Locked))));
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
    assert!(matches!(drop_err, EngineError::SignInUnfinished(reason) if matches!(*reason, EngineError::Relay(_))));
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

    // 4. Signing in again, three times: the same device every time, no new entry, no removal, no new key.
    let entries_before = server_state.lock().unwrap().dev_entries.len();
    let sign_in = async || {
        let outcome = engine
            .dispatch(ClientAction::SignInEmailOtp {
                account_url: http_origin.clone(),
                email: "mac-test@example.test".into(),
                otp: "654321".into(),
            })
            .await
            .expect("signing in again succeeds without a recovery page");
        assert!(matches!(outcome, ActionOutcome::SignedIn { ref account_id, .. } if *account_id == bound_account_id));
        match engine.state().auth_state {
            AuthState::SignedIn { device_id, .. } => device_id,
            other => panic!("expected SignedIn, got {other:?}"),
        }
    };
    for _ in 0..3 {
        assert_eq!(sign_in().await, first_device_id);
        assert_eq!(server_state.lock().unwrap().dev_entries.len(), entries_before);
        engine.dispatch(ClientAction::SignOut).await.expect("sign out again");
    }

    // 5. Another client removed this device while it was signed out: it comes back with new keys, never
    //    under the removed id, and the unrelated client stays.
    {
        let mut st = server_state.lock().unwrap();
        let list = DeviceList::verify(&bound_account_id, &st.dev_entries, None).unwrap();
        let revoke = build_revoke_entry(
            &list,
            &unrelated_client.device,
            &unrelated_client.sign_seed,
            &first_device_id,
            chrono::Utc::now().timestamp_millis() as u64,
            Vec::new(),
        )
        .unwrap();
        st.dev_entries.push(revoke);
    }
    let new_device_id = sign_in().await;
    assert_ne!(new_device_id, first_device_id);
    {
        let st = server_state.lock().unwrap();
        let list = DeviceList::verify(&bound_account_id, &st.dev_entries, None).unwrap();
        assert!(!list.is_active(&first_device_id));
        assert!(list.is_active(&new_device_id));
        assert!(list.is_active(&unrelated_client.device), "unrelated client device must NEVER be revoked");
        assert_eq!(list.active_account_key(), Some("k2"));
        assert!(!list.account_key_publication_suspended());
    }
    let roster = engine.verified_devices();
    let active_ids: Vec<&str> = roster
        .iter()
        .filter(|d| d.get("revokedAt").is_none())
        .filter_map(|d| d["device"].as_str())
        .collect();
    assert_eq!(active_ids.len(), 2);
    assert!(active_ids.contains(&new_device_id.as_str()));
    assert!(active_ids.contains(&unrelated_client.device.as_str()));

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

// ---------------------------------------------------------------------------
// Browser OAuth (GitHub / Google) sign-in
// ---------------------------------------------------------------------------

fn oauth_error_code(err: &EngineError) -> &str {
    match err {
        EngineError::OAuthSignIn { code, .. } => code,
        other => panic!("expected OAuthSignIn error, got {other:?}"),
    }
}

fn oauth_test_engine(
    http_origin: &str,
    ws_url: &str,
) -> (ClientEngine, Arc<Mutex<Vec<String>>>, tempfile::TempDir) {
    let temp_dir = tempfile::tempdir().expect("temp data dir");
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(temp_dir.path().to_path_buf()),
        credentials: Arc::new(MemoryCredentialStore::new()),
        relay_url: ws_url.to_owned(),
        account_url: http_origin.to_owned(),
        ..LiveEngineConfig::default()
    })
    .expect("create live engine");
    // Never launch a real browser from tests: record what would have been opened instead.
    let opened = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = opened.clone();
    engine.set_oauth_browser_opener(move |url| {
        sink.lock().unwrap().push(url.to_owned());
        Ok(())
    });
    (engine, opened, temp_dir)
}

async fn start_oauth(engine: &ClientEngine, http_origin: &str, provider: &str) -> ActionOutcome {
    engine
        .dispatch(ClientAction::StartOAuthSignIn {
            service_url: http_origin.to_owned(),
            provider: provider.to_owned(),
        })
        .await
        .unwrap_or_else(|err| panic!("start {provider} OAuth sign-in: {err}"))
}

/// Splits a recorded start URL into `(provider, state)` after checking its origin and path.
fn parse_start_url(url: &str, http_origin: &str) -> (String, String) {
    let prefix = format!("{http_origin}/v0/auth/oauth/start?");
    let query = url
        .strip_prefix(&prefix)
        .unwrap_or_else(|| panic!("start URL {url} must begin with {prefix}"));
    let pairs: Vec<(&str, &str)> = query.split('&').filter_map(|kv| kv.split_once('=')).collect();
    assert_eq!(pairs.len(), 3, "start URL carries exactly provider, state and return port: {url}");
    assert_eq!(pairs[0].0, "provider");
    assert_eq!(pairs[1].0, "state");
    assert_eq!(pairs[2].0, "return");
    assert!(pairs[2].1.parse::<u16>().is_ok_and(|port| port >= 1024));
    (pairs[0].1.to_owned(), pairs[1].1.to_owned())
}

#[test]
fn oauth_state_derivation_matches_the_account_service() {
    // Vectors computed outside Rust with the server's formula
    // (`b64u(sha256(utf8("bosun/oauth-state/v1") || raw))`, see `oauthStateFromPollSecret`):
    //   bun -e 'const {createHash}=require("node:crypto"); const raw=Uint8Array.from({length:32},(_,i)=>i);
    //     console.log(createHash("sha256").update("bosun/oauth-state/v1").update(raw).digest("base64url"))'
    let sequential: [u8; 32] = std::array::from_fn(|i| i as u8);
    assert_eq!(b64u(&sequential), "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
    assert_eq!(
        oauth_state_from_poll_secret(&sequential),
        "2OigqpqOhDpmUkk1xWGzJz9ybNjLZV3jY-XzfAAeF6k"
    );
    let sevens = [7u8; 32];
    assert_eq!(b64u(&sevens), "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc");
    assert_eq!(
        oauth_state_from_poll_secret(&sevens),
        "dzt0FG0oxP61tIWKBxKGB5viAXdVXGYF-rrlkQBJYuc"
    );
    // The mock account server below derives the state the same independent way.
    assert_eq!(
        mock_server_oauth_state(&b64u(&sevens)).as_deref(),
        Some("dzt0FG0oxP61tIWKBxKGB5viAXdVXGYF-rrlkQBJYuc")
    );

    assert_eq!(OAuthProvider::parse("github"), Some(OAuthProvider::Github));
    assert_eq!(OAuthProvider::parse("google"), Some(OAuthProvider::Google));
    for rejected in ["", "GitHub", " google", "gitlab", "apple", "github,google"] {
        assert_eq!(OAuthProvider::parse(rejected), None, "{rejected:?} must be rejected");
    }
}

#[tokio::test]
async fn oauth_sign_in_polls_until_authorized_then_completes_like_email_sign_in() {
    let server_state = Arc::new(Mutex::new(MockServerState {
        auth_providers: Some(json!({ "email": true, "github": true, "google": false, "passkey": true })),
        ..MockServerState::default()
    }));
    let (http_origin, ws_url, server_handle) = start_mock_account_relay(server_state.clone()).await;
    let (engine, opened, _temp_dir) = oauth_test_engine(&http_origin, &ws_url);

    // Provider discovery reflects the server.
    let providers = engine
        .dispatch(ClientAction::FetchAuthProviders { service_url: http_origin.clone() })
        .await
        .expect("auth providers never fail");
    assert!(matches!(
        providers,
        ActionOutcome::AuthProviders { email: true, github: true, google: false }
    ));

    // Unknown providers are rejected before any network or browser activity.
    for bad in ["gitlab", "GitHub", ""] {
        let err = engine
            .dispatch(ClientAction::StartOAuthSignIn {
                service_url: http_origin.clone(),
                provider: bad.into(),
            })
            .await
            .expect_err("unsupported provider must be rejected");
        assert_eq!(oauth_error_code(&err), "invalid_provider");
    }
    // A provider the server has not configured never opens the browser.
    let err = engine
        .dispatch(ClientAction::StartOAuthSignIn {
            service_url: http_origin.clone(),
            provider: "google".into(),
        })
        .await
        .expect_err("google is disabled on this server");
    assert_eq!(oauth_error_code(&err), "provider_unavailable");
    assert!(err.to_string().contains("google sign-in is not enabled on this server"));
    assert!(opened.lock().unwrap().is_empty(), "no browser launch for rejected starts");

    // Start: browser opens on the start URL carrying only the derived state.
    let before_ms = chrono::Utc::now().timestamp_millis() as u64;
    let started = start_oauth(&engine, &http_origin, "github").await;
    let after_ms = chrono::Utc::now().timestamp_millis() as u64;
    match started {
        ActionOutcome::OAuthStarted { provider, expires_at_ms } => {
            assert_eq!(provider, OAuthProvider::Github);
            assert!(expires_at_ms >= before_ms + NATIVE_OAUTH_TTL_MS);
            assert!(expires_at_ms <= after_ms + NATIVE_OAUTH_TTL_MS);
        }
        other => panic!("expected OAuthStarted, got {other:?}"),
    }
    let start_url = opened.lock().unwrap().last().cloned().expect("browser opened once");
    assert_eq!(opened.lock().unwrap().len(), 1);
    let (provider, oauth_state) = parse_start_url(&start_url, &http_origin);
    assert_eq!(provider, "github");
    assert_eq!(oauth_state.len(), 43, "state is an unpadded base64url SHA-256");

    // Not authorized yet: one POST, answered 202.
    let outcome = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect("poll while pending");
    assert!(matches!(outcome, ActionOutcome::OAuthPending));
    {
        let st = server_state.lock().unwrap();
        assert_eq!(st.oauth_forbidden_polls, 0, "poll must carry the service origin as Origin");
        assert_eq!(st.oauth_polls.len(), 1);
        let poll = &st.oauth_polls[0];
        assert_eq!(poll.state, oauth_state, "server derives the browser's state from the poll secret");
        assert_ne!(poll.poll_secret, oauth_state);
        assert!(!start_url.contains(&poll.poll_secret), "the poll secret never goes through the browser");
    }

    // Reopen launches the very same URL again.
    let reopened = engine.dispatch(ClientAction::ReopenOAuthSignIn).await.expect("reopen");
    assert!(matches!(reopened, ActionOutcome::Ok));
    assert_eq!(*opened.lock().unwrap(), vec![start_url.clone(), start_url.clone()]);

    // Throttling says nothing about the attempt: it stays alive and reads as pending.
    server_state.lock().unwrap().oauth_poll_status_once = Some("429 Too Many Requests");
    let outcome = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect("throttled poll");
    assert!(matches!(outcome, ActionOutcome::OAuthPending));

    // The user finishes in the browser: the next poll gets the session and completes sign-in.
    server_state.lock().unwrap().oauth_results.insert(
        oauth_state.clone(),
        MockOAuthResult::Ok { user_id: "user_oauth_1", email: "OAuth-User@example.test" },
    );
    let outcome = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect("authorized poll signs in");
    let bound_account_id = server_state.lock().unwrap().account_id.clone().expect("first device bound");
    match outcome {
        ActionOutcome::SignedIn { account_id, email } => {
            assert_eq!(account_id, bound_account_id);
            assert_eq!(email, "OAuth-User@example.test");
        }
        other => panic!("expected SignedIn, got {other:?}"),
    }
    match engine.state().auth_state {
        AuthState::SignedIn { account_id, .. } => assert_eq!(account_id, bound_account_id),
        other => panic!("expected SignedIn, got {other:?}"),
    }
    // The session of the sign-in is ended behind the scenes, after one look at the sign-in methods.
    for _ in 0..200 {
        if server_state.lock().unwrap().sign_out_calls > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    {
        let st = server_state.lock().unwrap();
        assert_eq!(st.post_accounts_calls, 1, "fresh account binds its first device exactly once");
        assert_eq!(st.oauth_polls.len(), 3);
        assert!(st.oauth_polls.iter().all(|p| p.state == oauth_state));
        assert_eq!(
            st.account_lookup_cookies,
            vec![MOCK_OAUTH_COOKIE.to_owned()],
            "the cookie issued by the poll authenticates the account lookup"
        );
        assert_eq!(st.sign_out_calls, 1, "the HTTP session is released after device sign-in, as for email");
    }

    // The attempt is spent.
    let err = engine
        .dispatch(ClientAction::PollOAuthSignIn)
        .await
        .expect_err("no attempt left after sign-in");
    assert_eq!(oauth_error_code(&err), "no_pending");

    engine.disconnect_relay();
    server_handle.abort();
}

/// The browser brings the one-time code to the loopback port named in the start URL; the next poll
/// redeems it with the poll secret instead of asking `/poll`.
#[tokio::test]
async fn oauth_sign_in_redeems_the_code_the_browser_brings_to_this_machine() {
    let server_state = Arc::new(Mutex::new(MockServerState {
        auth_providers: Some(json!({ "email": true, "github": true, "google": false, "passkey": true })),
        ..MockServerState::default()
    }));
    let (http_origin, ws_url, server_handle) = start_mock_account_relay(server_state.clone()).await;
    let (engine, opened, _temp_dir) = oauth_test_engine(&http_origin, &ws_url);
    start_oauth(&engine, &http_origin, "github").await;
    let start_url = opened.lock().unwrap().last().cloned().unwrap();
    let (_, oauth_state) = parse_start_url(&start_url, &http_origin);
    let port = start_url.rsplit_once("&return=").unwrap().1.to_owned();
    let browser = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .unwrap();
    let visit = |state: String| {
        browser
            .get(format!("http://127.0.0.1:{port}/oauth/callback?code={MOCK_OAUTH_CODE}&state={state}"))
            .send()
    };

    // A visit that does not belong to this attempt changes nothing.
    assert_eq!(visit("someone-elses".into()).await.unwrap().status(), 404);
    let outcome = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect("still pending");
    assert!(matches!(outcome, ActionOutcome::OAuthPending));

    let returned = engine.oauth_returned();
    let done = visit(oauth_state.clone()).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), returned)
        .await
        .expect("the host hears about the return");
    assert_eq!(done.status(), 303);
    assert_eq!(
        done.headers()["location"].to_str().unwrap(),
        format!("{http_origin}/v0/auth/oauth/done"),
        "the code does not stay in the address bar"
    );
    server_state.lock().unwrap().oauth_results.insert(
        oauth_state,
        MockOAuthResult::Ok { user_id: "user_oauth_code", email: "code@example.test" },
    );
    let outcome = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect("code redeemed");
    assert!(matches!(outcome, ActionOutcome::SignedIn { .. }), "{outcome:?}");
    assert_eq!(server_state.lock().unwrap().oauth_codes, vec![MOCK_OAUTH_CODE.to_owned()]);
    // The port closes with the attempt.
    assert!(visit("anything".into()).await.is_err());
    server_handle.abort();
}

#[tokio::test]
async fn oauth_sign_in_expiry_cancellation_replacement_and_server_failures() {
    let server_state = Arc::new(Mutex::new(MockServerState {
        auth_providers: Some(json!({ "email": true, "github": true, "google": true, "passkey": true })),
        ..MockServerState::default()
    }));
    let (http_origin, ws_url, server_handle) = start_mock_account_relay(server_state.clone()).await;
    let (engine, opened, _temp_dir) = oauth_test_engine(&http_origin, &ws_url);
    let poll_count = || server_state.lock().unwrap().oauth_polls.len();

    // Nothing pending: poll and reopen fail, cancel is a no-op.
    let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("nothing to poll");
    assert_eq!(oauth_error_code(&err), "no_pending");
    let err = engine.dispatch(ClientAction::ReopenOAuthSignIn).await.expect_err("nothing to reopen");
    assert_eq!(oauth_error_code(&err), "no_pending");
    assert!(matches!(
        engine.dispatch(ClientAction::CancelOAuthSignIn).await.expect("idempotent cancel"),
        ActionOutcome::Ok
    ));

    // Cancel drops the attempt; a result arriving later is never picked up.
    start_oauth(&engine, &http_origin, "github").await;
    let (_, cancelled_state) = parse_start_url(opened.lock().unwrap().last().unwrap(), &http_origin);
    for _ in 0..2 {
        assert!(matches!(
            engine.dispatch(ClientAction::CancelOAuthSignIn).await.expect("cancel"),
            ActionOutcome::Ok
        ));
    }
    server_state.lock().unwrap().oauth_results.insert(
        cancelled_state.clone(),
        MockOAuthResult::Ok { user_id: "user_oauth_2", email: "late@example.test" },
    );
    let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("cancelled attempt");
    assert_eq!(oauth_error_code(&err), "no_pending");
    assert_eq!(poll_count(), 0, "a cancelled attempt is never polled");

    // Expiry: the attempt is dropped locally without asking the server.
    start_oauth(&engine, &http_origin, "google").await;
    engine.expire_pending_oauth_sign_in_for_tests();
    let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("expired attempt");
    assert_eq!(oauth_error_code(&err), "expired");
    assert!(err.to_string().contains("login request expired"), "{err}");
    assert_eq!(poll_count(), 0);
    let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("expired attempt was cleared");
    assert_eq!(oauth_error_code(&err), "no_pending");

    start_oauth(&engine, &http_origin, "google").await;
    engine.expire_pending_oauth_sign_in_for_tests();
    let opened_before = opened.lock().unwrap().len();
    let err = engine.dispatch(ClientAction::ReopenOAuthSignIn).await.expect_err("expired attempt cannot reopen");
    assert_eq!(oauth_error_code(&err), "expired");
    assert_eq!(opened.lock().unwrap().len(), opened_before, "no browser launch for an expired attempt");

    // A second start replaces the first: only the new secret is ever polled.
    start_oauth(&engine, &http_origin, "github").await;
    let (first_provider, first_state) = parse_start_url(opened.lock().unwrap().last().unwrap(), &http_origin);
    let started = start_oauth(&engine, &http_origin, "google").await;
    assert!(matches!(
        started,
        ActionOutcome::OAuthStarted { provider: OAuthProvider::Google, .. }
    ));
    let (second_provider, second_state) = parse_start_url(opened.lock().unwrap().last().unwrap(), &http_origin);
    assert_eq!((first_provider.as_str(), second_provider.as_str()), ("github", "google"));
    assert_ne!(first_state, second_state, "every attempt has a fresh secret");
    server_state.lock().unwrap().oauth_results.insert(
        first_state.clone(),
        MockOAuthResult::Ok { user_id: "user_oauth_3", email: "superseded@example.test" },
    );
    assert!(matches!(
        engine.dispatch(ClientAction::PollOAuthSignIn).await.expect("poll replacement attempt"),
        ActionOutcome::OAuthPending
    ));
    assert_eq!(server_state.lock().unwrap().oauth_polls.last().unwrap().state, second_state);

    // Final server answers keep their code visible and end the attempt.
    server_state
        .lock()
        .unwrap()
        .oauth_results
        .insert(second_state.clone(), MockOAuthResult::Error("oauth_failed"));
    let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("authorization failed");
    assert_eq!(oauth_error_code(&err), "oauth_failed");
    assert!(err.to_string().contains("oauth_failed"), "{err}");
    let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("failed attempt was cleared");
    assert_eq!(oauth_error_code(&err), "no_pending");

    for (result, expected_code) in [
        (MockOAuthResult::Error("account_disabled"), "account_disabled"),
        (MockOAuthResult::Expired, "expired"),
        (MockOAuthResult::Error("some_new_code"), "some_new_code"),
    ] {
        start_oauth(&engine, &http_origin, "github").await;
        let (_, oauth_state) = parse_start_url(opened.lock().unwrap().last().unwrap(), &http_origin);
        server_state.lock().unwrap().oauth_results.insert(oauth_state, result);
        let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("server rejected sign-in");
        assert_eq!(oauth_error_code(&err), expected_code);
        assert!(err.to_string().contains(expected_code), "{err}");
        let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("attempt was cleared");
        assert_eq!(oauth_error_code(&err), "no_pending");
    }

    // A browser that cannot be launched leaves no attempt behind.
    engine.set_oauth_browser_opener(|_| Err(ArtifactHostError::BrowserLaunchFailed("no display".into())));
    let err = engine
        .dispatch(ClientAction::StartOAuthSignIn {
            service_url: http_origin.clone(),
            provider: "github".into(),
        })
        .await
        .expect_err("browser launch failure surfaces");
    assert!(matches!(err, EngineError::ArtifactHost(ArtifactHostError::BrowserLaunchFailed(_))));
    let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("failed start left nothing pending");
    assert_eq!(oauth_error_code(&err), "no_pending");

    // Provider discovery: a server without the route blocks OAuth starts and reads as email-only.
    server_state.lock().unwrap().auth_providers = None;
    let opened_before = opened.lock().unwrap().len();
    let err = engine
        .dispatch(ClientAction::StartOAuthSignIn {
            service_url: http_origin.clone(),
            provider: "github".into(),
        })
        .await
        .expect_err("providers lookup failed");
    assert!(matches!(err, EngineError::AccountHttp(_)), "{err:?}");
    assert_eq!(opened.lock().unwrap().len(), opened_before);
    for service_url in [http_origin.as_str(), "http://127.0.0.1:1", "not a url"] {
        let providers = engine
            .dispatch(ClientAction::FetchAuthProviders { service_url: service_url.into() })
            .await
            .expect("auth providers never fail");
        assert!(
            matches!(providers, ActionOutcome::AuthProviders { email: true, github: false, google: false }),
            "{service_url}: {providers:?}"
        );
    }

    {
        let st = server_state.lock().unwrap();
        assert_eq!(st.oauth_forbidden_polls, 0);
        assert_eq!(st.post_accounts_calls, 0, "no failed or abandoned attempt ever touched the account");
        assert!(st.account_lookup_cookies.is_empty());
    }
    assert!(!matches!(engine.state().auth_state, AuthState::SignedIn { .. }));

    engine.disconnect_relay();
    server_handle.abort();
}

#[tokio::test]
async fn oauth_poll_is_single_flight_and_a_cancel_mid_request_never_signs_in() {
    let server_state = Arc::new(Mutex::new(MockServerState {
        auth_providers: Some(json!({ "email": true, "github": true, "google": true })),
        oauth_poll_delay_ms: 400,
        ..MockServerState::default()
    }));
    let (http_origin, ws_url, server_handle) = start_mock_account_relay(server_state.clone()).await;
    let (engine, opened, _temp_dir) = oauth_test_engine(&http_origin, &ws_url);

    // While one poll is on the wire, a second one answers "pending" without a second request.
    start_oauth(&engine, &http_origin, "github").await;
    let slow_poll = tokio::spawn({
        let engine = engine.clone();
        async move { engine.dispatch(ClientAction::PollOAuthSignIn).await }
    });
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(matches!(
        engine.dispatch(ClientAction::PollOAuthSignIn).await.expect("overlapping poll"),
        ActionOutcome::OAuthPending
    ));
    assert!(matches!(
        slow_poll.await.expect("join").expect("first poll"),
        ActionOutcome::OAuthPending
    ));
    assert_eq!(server_state.lock().unwrap().oauth_polls.len(), 1);

    // Cancelled while the server is answering "ok": the issued session is revoked, nobody is signed in.
    let (_, oauth_state) = parse_start_url(opened.lock().unwrap().last().unwrap(), &http_origin);
    server_state.lock().unwrap().oauth_results.insert(
        oauth_state,
        MockOAuthResult::Ok { user_id: "user_oauth_4", email: "cancelled@example.test" },
    );
    let slow_poll = tokio::spawn({
        let engine = engine.clone();
        async move { engine.dispatch(ClientAction::PollOAuthSignIn).await }
    });
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    engine.dispatch(ClientAction::CancelOAuthSignIn).await.expect("cancel mid-request");
    let err = slow_poll.await.expect("join").expect_err("cancelled attempt must not sign in");
    assert_eq!(oauth_error_code(&err), "cancelled");
    {
        let st = server_state.lock().unwrap();
        assert_eq!(st.oauth_polls.len(), 2);
        assert_eq!(st.sign_out_calls, 1, "the session handed to a cancelled attempt is revoked");
        assert_eq!(st.post_accounts_calls, 0);
        assert!(st.account_lookup_cookies.is_empty());
    }
    assert!(!matches!(engine.state().auth_state, AuthState::SignedIn { .. }));
    let err = engine.dispatch(ClientAction::PollOAuthSignIn).await.expect_err("nothing pending");
    assert_eq!(oauth_error_code(&err), "no_pending");

    engine.disconnect_relay();
    server_handle.abort();
}

#[tokio::test]
async fn a_join_request_nobody_can_approve_says_so_and_a_later_check_finds_the_device() {
    let server_state = Arc::new(Mutex::new(MockServerState {
        account_id: Some("acc_joined_elsewhere".into()),
        ..MockServerState::default()
    }));
    let (http_origin, ws_url, server_handle) = start_mock_account_relay(server_state.clone()).await;
    let temp_dir = tempfile::tempdir().expect("temp data dir");
    let credentials = Arc::new(MemoryCredentialStore::new());
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(temp_dir.path().to_path_buf()),
        credentials: credentials.clone(),
        relay_url: ws_url,
        account_url: http_origin.clone(),
        ..LiveEngineConfig::default()
    })
    .expect("create live engine");

    let before_sign_in = engine.dispatch(ClientAction::CheckDeviceSponsors).await;
    assert!(matches!(before_sign_in, Err(EngineError::InvalidInput(_))));

    let outcome = engine
        .dispatch(ClientAction::SignInEmailOtp {
            account_url: http_origin.clone(),
            email: "mac-test@example.test".into(),
            otp: "123456".into(),
        })
        .await
        .unwrap();
    assert!(matches!(outcome, ActionOutcome::EnrollmentRequired { sponsor_online: false, .. }));
    let pending = engine.state().settings.pending_account.expect("the app shows who waits");
    assert_eq!(pending.account_id, "acc_joined_elsewhere");
    assert!(pending.active);

    let err = engine
        .dispatch(ClientAction::StartDevicePairing {
            service_url: http_origin.clone(),
            account_id: "acc_joined_elsewhere".into(),
            email: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.sign_in_failure(), Some(("no_sponsor".to_owned(), Some(409))));
    assert!(engine.state().toasts.is_empty(), "the answer to the request is enough");

    let check = || engine.dispatch(ClientAction::CheckDeviceSponsors);
    assert!(matches!(check().await.unwrap(), ActionOutcome::DeviceSponsors { online: false, .. }));
    server_state.lock().unwrap().sponsor_online = true;
    assert!(matches!(
        check().await.unwrap(),
        ActionOutcome::DeviceSponsors { online: true, reachable: true, .. }
    ));
    server_state.lock().unwrap().session_expired = true;
    let expired = check().await.unwrap_err();
    assert_eq!(expired.sign_in_failure(), Some(("unauthorized".to_owned(), Some(401))));
    let pending = engine.state().settings.pending_account.expect("the account stays shown");
    assert!(!pending.active, "only a new sign-in helps now");
    assert!(matches!(check().await, Err(EngineError::InvalidInput(_))));

    server_state.lock().unwrap().session_expired = false;
    let sign_in = || ClientAction::SignInEmailOtp {
        account_url: http_origin.clone(),
        email: "mac-test@example.test".into(),
        otp: "123456".into(),
    };
    engine.dispatch(sign_in()).await.unwrap();
    server_handle.abort();
    let unreachable = check().await.unwrap_err();
    assert_eq!(unreachable.sign_in_failure(), Some(("offline".to_owned(), None)));
    assert!(engine.state().settings.pending_account.unwrap().active, "a lost connection ends nothing");

    let restart = |engine: ClientEngine| {
        drop(engine);
        ClientEngine::new_live(LiveEngineConfig {
            data_dir: Some(temp_dir.path().to_path_buf()),
            credentials: credentials.clone(),
            ..LiveEngineConfig::default()
        })
        .unwrap()
    };
    let engine = restart(engine);
    let pending = engine.state().settings.pending_account.expect("the account outlives a restart");
    assert!(!pending.active, "its session does not");
    engine.dispatch(ClientAction::ForgetPendingAccount).await.unwrap();
    assert!(restart(engine).state().settings.pending_account.is_none());
}

#[tokio::test]
async fn sign_in_methods_use_their_own_session_and_open_links_in_the_browser() {
    let server_state = Arc::new(Mutex::new(MockServerState {
        auth_providers: Some(json!({ "email": true, "github": true })),
        ..MockServerState::default()
    }));
    let (http_origin, ws_url, server_handle) = start_mock_account_relay(server_state.clone()).await;
    let (engine, opened, _temp_dir) = oauth_test_engine(&http_origin, &ws_url);
    let ask = async |operation: &str, body: Value| {
        engine.dispatch(ClientAction::LoginMethods { operation: operation.into(), body: Some(body) }).await
    };
    assert!(ask("", json!({})).await.is_err(), "nobody is signed in");

    start_oauth(&engine, &http_origin, "github").await;
    let (_, oauth_state) = parse_start_url(opened.lock().unwrap().last().unwrap(), &http_origin);
    server_state
        .lock()
        .unwrap()
        .oauth_results
        .insert(oauth_state, MockOAuthResult::Ok { user_id: "user", email: "old@example.test" });
    engine.dispatch(ClientAction::PollOAuthSignIn).await.expect("signs in");
    let account = server_state.lock().unwrap().account_id.clone().unwrap();
    for _ in 0..200 {
        if server_state.lock().unwrap().sign_out_calls > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    match ask("known", json!({})).await.unwrap() {
        ActionOutcome::LoginMethods { status: 200, body, .. } => assert_eq!(body["account"], account.as_str()),
        other => panic!("the list read at sign-in is kept, got {other:?}"),
    }

    ask("/reauth/email/finish", json!({ "email": "old@example.test", "otp": "123456" })).await.unwrap();
    match ask("/github/unlink", json!({ "id": "x" })).await.unwrap() {
        ActionOutcome::LoginMethods { status: 409, body, .. } => assert_eq!(body["error"], "last_method"),
        other => panic!("a refusal is an answer, got {other:?}"),
    }
    let before = opened.lock().unwrap().len();
    ask("/github/link", json!({})).await.unwrap();
    assert_eq!(opened.lock().unwrap()[before..], [format!("{http_origin}/v0/auth/oauth/link?ticket=t")]);
    ask("/email/finish", json!({ "email": "new@example.test", "otp": "123456" })).await.unwrap();
    match engine.state().auth_state {
        AuthState::SignedIn { email, .. } => assert_eq!(email, "new@example.test"),
        other => panic!("expected SignedIn, got {other:?}"),
    }
    assert!(ask("/../../accounts", json!({})).await.is_err(), "only known requests go out");
    // The page is left while the person links GitHub in the browser. The service finishes that only with the session.
    ask("close", json!({})).await.unwrap();
    assert_eq!(server_state.lock().unwrap().sign_out_calls, 1);
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(599)).await;
    tokio::time::resume();
    assert_eq!(server_state.lock().unwrap().sign_out_calls, 1);
    for _ in 0..300 {
        if server_state.lock().unwrap().sign_out_calls > 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    let st = server_state.lock().unwrap();
    assert_eq!(st.sign_out_calls, 2);
    let session = Some("better-auth.session_token=settings_tok".to_owned());
    for (path, cookie) in &st.login_method_calls[1..] {
        assert_eq!(cookie, &if path.contains("/reauth/") { None } else { session.clone() }, "{path}");
    }
    drop(st);
    server_handle.abort();
}
