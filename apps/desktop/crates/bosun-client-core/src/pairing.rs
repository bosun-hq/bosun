//! Bilateral CPace-Ristretto255 + 6-digit confirmation code device approval (protocol §11.8)
//! wire-compatible with `packages/identity/src/pairing.ts` and `apps/account/src/server.ts`.
//!
//! Supports BOTH directions:
//! - Sponsor (`run_pair_sponsor_ws`): hands the account's keys to a device that signed in to it.
//! - Joiner (`open_pair_joiner_ws`, `finish_pair_joiner_ws`): this computer signed in, and gets the keys from a device that is online.

use std::collections::BTreeMap;
#[cfg(unix)]
use std::path::Path;
use std::time::Duration;

use bosun_crypto::{
    CPaceRole, PairChannel, PairChannelRole, b64u, canonical_bytes, from_b64u, from_b64u_fixed,
    is_account_id, is_device_id, pair_sas, pair_share_commitment, pairing_session_id, random_bytes,
    start_cpace, x25519_shared_secret,
};
use bosun_protocol::identity::verify_join_request;
use bosun_protocol::{
    CommittedKey, DeviceIdentity, DeviceList, DeviceRole, JoinRequest, ListCheckpoint,
    RelayAuthMode, build_add_entry, build_grant, join_request, open_grant, parse_checkpoint,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
#[cfg(unix)]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::oneshot;
use tokio_tungstenite::{connect_async, tungstenite::Message};
use url::Url;

use crate::account_http::{AccountHttpClient, AccountHttpError};
use crate::device_name::is_safe_display_name;
#[cfg(unix)]
use crate::editor;
use crate::relay::{
    RelayError, append_dev_entry_ws, connect_raw_auth_ws, fetch_all_devs_ws, fetch_all_grants_ws,
    send_grant_ws, send_grants_ws,
};

const PAIR_MAX_BYTES: usize = 32 * 1024;
const PAIR_MAX_MESSAGES: usize = 32;
const PAIR_TTL_MS: u64 = 5 * 60 * 1_000;

/// Active SAS prompt surfaced to the joiner UI while waiting for sponsor approval.
#[derive(Debug, Clone)]
pub struct JoinerSasPrompt {
    pub pairing_id: String,
    pub sas: String,
    pub expires_at_ms: u64,
    pub auto_completing: bool,
}

fn relay_origin_of(ws_url: &str) -> Result<String, RelayError> {
    let url = Url::parse(ws_url).map_err(|e| RelayError::InvalidUrl(e.to_string()))?;
    match url.scheme() {
        "wss" => {}
        "ws" => {
            let is_loopback = matches!(url.host(), Some(url::Host::Ipv4(ip)) if ip.is_loopback())
                || matches!(url.host_str(), Some("localhost" | "::1" | "[::1]"));
            if !is_loopback {
                return Err(RelayError::InvalidUrl(
                    "Pairing relay requires TLS outside loopback".into(),
                ));
            }
        }
        _ => return Err(RelayError::InvalidUrl("Invalid pairing relay scheme".into())),
    }
    Ok(url.origin().ascii_serialization())
}

fn pairing_context_sas(
    relay_ws_url: &str,
    rv: &[u8; 16],
    account_id: &str,
    joiner_device: &str,
    proto: u8,
) -> Result<Vec<u8>, RelayError> {
    let origin = relay_origin_of(relay_ws_url)?;
    let obj = if proto == 1 {
        json!({
            "v": 0,
            "t": "pair_ci",
            "mode": "sas",
            "relay": origin,
            "rv": b64u(rv),
            "account": account_id,
            "joiner": joiner_device,
            "proto": 1,
        })
    } else {
        json!({
            "v": 0,
            "t": "pair_ci",
            "mode": "sas",
            "relay": origin,
            "rv": b64u(rv),
            "account": account_id,
            "joiner": joiner_device,
        })
    };
    canonical_bytes(&obj).map_err(|e| RelayError::Crypto(e.to_string()))
}

/// The account and the joiner stay open: the machine does not know the account yet.
fn pairing_context_invite(relay_ws_url: &str, rv: &[u8; 16]) -> Result<Vec<u8>, RelayError> {
    canonical_bytes(&json!({
        "v": 0,
        "t": "pair_ci",
        "mode": "sponsor_invite",
        "relay": relay_origin_of(relay_ws_url)?,
        "rv": b64u(rv),
        "account": null,
        "joiner": null,
    }))
    .map_err(|e| RelayError::Crypto(e.to_string()))
}

const PAIR_MESSAGE_TIMEOUT: &str = "Timed out waiting for pairing message";

struct RendezvousWs {
    ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    rv_b64: String,
    requested_proto: u8,
    proto: u8,
    expires_at_ms: u64,
    sent: usize,
    received: usize,
}

impl RendezvousWs {
    async fn read_json(&mut self, timeout: Duration) -> Result<Value, RelayError> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return Err(RelayError::Transport(PAIR_MESSAGE_TIMEOUT.into()));
            }
            let frame = tokio::time::timeout(deadline - now, self.ws.next())
                .await
                .map_err(|_| RelayError::Transport(PAIR_MESSAGE_TIMEOUT.into()))?;
            match frame {
                Some(Ok(Message::Text(txt))) => {
                    let val: Value = serde_json::from_str(txt.as_str())
                        .map_err(|e| RelayError::Protocol(e.to_string()))?;
                    if let Some(t) = val.get("t").and_then(Value::as_str)
                        && (t == "error" || t == "rejected")
                    {
                        let code = val
                            .get("code")
                            .and_then(Value::as_str)
                            .unwrap_or("rejected");
                        return Err(RelayError::Protocol(code.to_owned()));
                    }
                    return Ok(val);
                }
                Some(Ok(Message::Ping(payload))) => {
                    let _ = self.ws.send(Message::Pong(payload)).await;
                }
                Some(Ok(Message::Pong(_))) => {}
                Some(Ok(Message::Close(_))) | None => {
                    return Err(RelayError::Transport(
                        "Pairing relay connection closed".into(),
                    ));
                }
                Some(Err(e)) => return Err(RelayError::Transport(e.to_string())),
                Some(Ok(_)) => {
                    return Err(RelayError::Protocol(
                        "Unexpected non-text pairing frame".into(),
                    ));
                }
            }
        }
    }

    async fn read_expected(&mut self, expected_t: &str, timeout: Duration) -> Result<Value, RelayError> {
        loop {
            let msg = self.read_json(timeout).await?;
            if msg.get("t").and_then(Value::as_str) == Some("welcome") {
                continue;
            }
            if msg.get("t").and_then(Value::as_str) != Some(expected_t)
                || msg.get("rv").and_then(Value::as_str) != Some(self.rv_b64.as_str())
            {
                return Err(RelayError::Protocol(format!(
                    "Unexpected rendezvous response (expected {expected_t})"
                )));
            }
            return Ok(msg);
        }
    }

    async fn open_or_join(
        ws_url: &str,
        op: &str,
        rv_b64: &str,
        requested_proto: u8,
        timeout: Duration,
    ) -> Result<Self, RelayError> {
        let _ = relay_origin_of(ws_url)?;
        let (ws, _) = tokio::time::timeout(timeout, connect_async(ws_url))
            .await
            .map_err(|_| RelayError::Transport("Pairing connection timed out".into()))?
            .map_err(|e| RelayError::Transport(e.to_string()))?;

        let mut link = Self {
            ws,
            rv_b64: rv_b64.to_owned(),
            requested_proto,
            proto: 0,
            expires_at_ms: chrono::Utc::now().timestamp_millis().max(0) as u64 + PAIR_TTL_MS,
            sent: 0,
            received: 0,
        };

        let hello = json!({ "v": 0, "t": "hello", "mode": "pair" });
        let req = if requested_proto == 1 {
            json!({ "v": 0, "t": op, "rv": rv_b64, "proto": 1 })
        } else {
            json!({ "v": 0, "t": op, "rv": rv_b64 })
        };
        link.ws
            .send(Message::Text(hello.to_string().into()))
            .await
            .map_err(|e| RelayError::Transport(e.to_string()))?;
        link.ws
            .send(Message::Text(req.to_string().into()))
            .await
            .map_err(|e| RelayError::Transport(e.to_string()))?;

        if op == "pair_join" {
            let peer = link.read_expected("pair_peer", timeout).await?;
            link.proto = if requested_proto == 1 && peer.get("proto").and_then(Value::as_u64) == Some(1) {
                1
            } else {
                0
            };
        } else {
            let opened = link.read_expected("pair_opened", timeout).await?;
            if let Some(exp) = opened.get("expiresAt").and_then(Value::as_u64) {
                link.expires_at_ms = link.expires_at_ms.min(exp);
            }
        }
        Ok(link)
    }

    async fn connect(ws_url: &str, op: &str, rv_b64: &str, timeout: Duration) -> Result<Self, RelayError> {
        match Self::open_or_join(ws_url, op, rv_b64, 1, timeout).await {
            Ok(link) => Ok(link),
            Err(RelayError::Protocol(code)) if code == "invalid" => {
                Self::open_or_join(ws_url, op, rv_b64, 0, timeout).await
            }
            Err(err) => Err(err),
        }
    }

    async fn wait_for_peer(&mut self, timeout: Duration) -> Result<(), RelayError> {
        let peer = self.read_expected("pair_peer", timeout).await?;
        self.proto = if self.requested_proto == 1 && peer.get("proto").and_then(Value::as_u64) == Some(1) {
            1
        } else {
            0
        };
        Ok(())
    }

    async fn send_bytes(&mut self, bytes: &[u8]) -> Result<(), RelayError> {
        if bytes.len() > PAIR_MAX_BYTES || self.sent >= PAIR_MAX_MESSAGES {
            return Err(RelayError::Protocol("pair_limit".into()));
        }
        self.sent += 1;
        let msg = json!({ "v": 0, "t": "pair_msg", "rv": self.rv_b64, "data": b64u(bytes) });
        self.ws
            .send(Message::Text(msg.to_string().into()))
            .await
            .map_err(|e| RelayError::Transport(e.to_string()))
    }

    async fn receive_bytes(&mut self, timeout: Duration) -> Result<Vec<u8>, RelayError> {
        if self.received >= PAIR_MAX_MESSAGES {
            return Err(RelayError::Protocol("pair_limit".into()));
        }
        let msg = self.read_expected("pair_msg", timeout).await?;
        let data = msg
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| RelayError::Protocol("pair_msg missing data".into()))?;
        let bytes = from_b64u(data).map_err(|e| RelayError::Crypto(e.to_string()))?;
        if bytes.len() > PAIR_MAX_BYTES {
            return Err(RelayError::Protocol("pair_limit".into()));
        }
        self.received += 1;
        Ok(bytes)
    }

    async fn send_encrypted(&mut self, ch: &mut PairChannel, payload: &Value) -> Result<(), RelayError> {
        let plain = canonical_bytes(payload).map_err(|e| RelayError::Crypto(e.to_string()))?;
        let ct = ch.seal(&plain).map_err(|e| RelayError::Crypto(e.to_string()))?;
        self.send_bytes(&ct).await
    }

    async fn receive_encrypted(
        &mut self,
        ch: &mut PairChannel,
        timeout: Duration,
    ) -> Result<Value, RelayError> {
        let ct = self.receive_bytes(timeout).await?;
        let plain = ch.open(&ct).map_err(|e| RelayError::Crypto(e.to_string()))?;
        let val: Value =
            serde_json::from_slice(&plain).map_err(|e| RelayError::Protocol(e.to_string()))?;
        if val.get("t").and_then(Value::as_str) == Some("pair_abort") {
            let reason = val
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("aborted");
            return Err(RelayError::Protocol(reason.to_owned()));
        }
        Ok(val)
    }

    async fn close(mut self) {
        let close_msg = json!({ "v": 0, "t": "pair_close", "rv": self.rv_b64 });
        let _ = self.ws.send(Message::Text(close_msg.to_string().into())).await;
        let _ = self.ws.close(None).await;
    }
}

/// Hands the account's keys to a device that signed in to it (§11.8.1). Nobody is asked: the account
/// service announced the sign-in, and the key exchange is bound to that announcement.
pub async fn run_pair_sponsor_ws(
    ws_url: &str,
    account_id: &str,
    sponsor_device: &DeviceIdentity,
    trusted_list: DeviceList,
    rv_b64: &str,
    announced_device: &str,
    announced_role: &str,
    expires_at_ms: u64,
) -> Result<Vec<Value>, RelayError> {
    let role = match announced_role {
        "client" => DeviceRole::Client,
        "machine" => DeviceRole::Machine,
        _ => return Err(RelayError::Protocol("Invalid join announcement".into())),
    };
    if !is_account_id(account_id) || !is_device_id(announced_device) {
        return Err(RelayError::Protocol("Invalid join announcement".into()));
    }
    let rv: [u8; 16] =
        from_b64u_fixed::<16>(rv_b64).map_err(|e| RelayError::Crypto(e.to_string()))?;
    let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
    // The clocks of two devices may differ by a minute.
    if expires_at_ms <= now_ms || expires_at_ms > now_ms + PAIR_TTL_MS + 60_000 {
        return Err(RelayError::Protocol("expired".into()));
    }
    let remaining = Duration::from_millis((expires_at_ms - now_ms).min(PAIR_TTL_MS));
    let step_timeout = remaining.min(Duration::from_secs(30));

    // Before the room is taken: a device that this one cannot help may still find another.
    let mut dev_ws = connect_raw_auth_ws(
        ws_url,
        account_id,
        &sponsor_device.device,
        &sponsor_device.sign_seed,
        RelayAuthMode::Device,
        step_timeout,
    )
    .await?;
    let result = tokio::time::timeout(
        remaining,
        answer_sign_in(
            &mut dev_ws, ws_url, account_id, sponsor_device, trusted_list, &rv, announced_device, role, step_timeout,
        ),
    )
    .await
    .unwrap_or_else(|_| Err(RelayError::Protocol("expired".into())));
    let _ = dev_ws.close(None).await;
    result
}

/// The keys of the account, and for a client those of the conversations that this device holds.
async fn keys_to_hand_over(
    dev_ws: &mut RelayWs,
    account_id: &str,
    sponsor_device: &DeviceIdentity,
    list: &DeviceList,
    role: DeviceRole,
    timeout: Duration,
) -> Result<Vec<CommittedKey>, RelayError> {
    let raw = fetch_all_grants_ws(dev_ws, account_id, &sponsor_device.device, timeout).await?;
    // Fails when an account key is missing.
    let mut keys = committed_account_keys(list, account_id, sponsor_device, &raw)?;
    if role == DeviceRole::Client {
        let mut threads: BTreeMap<(String, String), CommittedKey> = BTreeMap::new();
        for grant in &raw {
            if let Ok(opened) = open_grant(grant, list, sponsor_device)
                && opened.scope != account_id
            {
                threads.entry((opened.scope.clone(), opened.key.clone())).or_insert(CommittedKey {
                    account: opened.account.clone(),
                    scope: opened.scope.clone(),
                    key: opened.key.clone(),
                    secret: opened.secret,
                    from_epoch: opened.from_epoch,
                    commit: opened.commit.clone(),
                    authority: opened.authority.clone(),
                });
            }
        }
        keys.extend(threads.into_values());
    }
    Ok(keys)
}

/// Whether the account lets `joiner` in: never a device that it removed, nor other keys under a known id.
fn check_joiner(
    list: &DeviceList,
    sponsor_device: &DeviceIdentity,
    joiner: &str,
    request: Option<(&JoinRequest, &[u8; 32])>,
) -> Result<(), RelayError> {
    let crypto = |e: bosun_protocol::IdentityError| RelayError::Crypto(e.to_string());
    list.require_open().map_err(crypto)?;
    list.require_active(&sponsor_device.device, Some(DeviceRole::Client)).map_err(crypto)?;
    let Some(known) = list.get(joiner) else {
        return Ok(());
    };
    if known.revoked_seq.is_some() {
        return Err(RelayError::Protocol("revoked".into()));
    }
    if let Some((request, joiner_box)) = request
        && (known.role != request.role || known.box_pub != *joiner_box || b64u(&known.sign) != request.sign)
    {
        return Err(RelayError::Protocol("duplicate_device".into()));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn answer_sign_in(
    dev_ws: &mut RelayWs,
    ws_url: &str,
    account_id: &str,
    sponsor_device: &DeviceIdentity,
    trusted_list: DeviceList,
    rv: &[u8; 16],
    joiner: &str,
    role: DeviceRole,
    step_timeout: Duration,
) -> Result<Vec<Value>, RelayError> {
    let crypto = |e: bosun_protocol::IdentityError| RelayError::Crypto(e.to_string());
    let trusted = trusted_list.checkpoint().map_err(crypto)?;
    let entries = fetch_all_devs_ws(dev_ws, account_id, step_timeout).await?;
    let list = DeviceList::verify(account_id, &entries, Some(&trusted)).map_err(crypto)?;
    check_joiner(&list, sponsor_device, joiner, None)?;
    let keys = keys_to_hand_over(dev_ws, account_id, sponsor_device, &list, role, step_timeout).await?;

    let mut link = RendezvousWs::connect(ws_url, "pair_join", &b64u(rv), step_timeout).await?;
    let mut channel: Option<PairChannel> = None;
    let result = async {
        // Responder handshake: the joiner commits to its share before it sees ours.
        let ci = pairing_context_sas(ws_url, rv, account_id, joiner, link.proto)?;
        let mut cpace = start_cpace(CPaceRole::Responder, &[], &ci, &pairing_session_id(rv))
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        let commit = link.receive_bytes(step_timeout).await?;
        link.send_bytes(cpace.share()).await?;
        let peer_share = link.receive_bytes(step_timeout).await?;
        if pair_share_commitment(&peer_share).as_slice() != commit.as_slice() {
            return Err(RelayError::Protocol("bad_share".into()));
        }
        let isk = cpace.finish(&peer_share, &[]).map_err(|e| RelayError::Crypto(e.to_string()))?;
        let channel = channel.insert(
            PairChannel::new(isk.as_slice(), PairChannelRole::Sponsor)
                .map_err(|e| RelayError::Crypto(e.to_string()))?,
        );
        let from_joiner = |message: &Value, kind: &str| {
            if message["t"] == kind && message["device"] == joiner && message["role"] == json!(role) {
                Ok(())
            } else {
                Err(RelayError::Protocol("wrong_device".into()))
            }
        };
        if link.proto == 1 {
            let preview = link.receive_encrypted(channel, step_timeout).await?;
            from_joiner(&preview, "join_preview")?;
        }

        let offer = list.checkpoint().map_err(crypto)?;
        link.send_encrypted(
            channel,
            &json!({ "t": "pair_offer", "account": account_id, "ckpt": offer, "relay": ws_url }),
        )
        .await?;
        let request = link.receive_encrypted(channel, step_timeout).await?;
        from_joiner(&request, "join_request")?;
        if request["account"] != account_id {
            return Err(RelayError::Protocol("wrong_account".into()));
        }
        let field = |name: &str| request[name].as_str().unwrap_or_default().to_owned();
        let jr = JoinRequest {
            device: joiner.to_owned(),
            role,
            sign: field("sign"),
            box_key: field("box"),
            proof: field("proof"),
        };
        verify_join_request(account_id, &jr).map_err(|_| RelayError::Protocol("bad_proof".into()))?;
        let bad_box_key = || RelayError::Protocol("bad_box_key".into());
        let joiner_box = from_b64u_fixed::<32>(&jr.box_key).map_err(|_| bad_box_key())?;
        if x25519_shared_secret(&[1u8; 32], &joiner_box).is_err() {
            return Err(bad_box_key());
        }

        let mut current = list;
        for attempt in 0.. {
            check_joiner(&current, sponsor_device, joiner, Some((&jr, &joiner_box)))?;
            if current.get(joiner).is_some() {
                break;
            }
            let add = build_add_entry(
                &current,
                &sponsor_device.device,
                &sponsor_device.sign_seed,
                &jr,
                chrono::Utc::now().timestamp_millis().max(0) as u64,
            )
            .map_err(crypto)?;
            match append_dev_entry_ws(dev_ws, account_id, &add, step_timeout).await {
                Ok(()) => {
                    current.append(&add).map_err(crypto)?;
                    break;
                }
                Err(RelayError::Protocol(code)) if code == "seq_conflict" && attempt < 3 => {
                    let known = current.checkpoint().map_err(crypto)?;
                    let entries = fetch_all_devs_ws(dev_ws, account_id, step_timeout).await?;
                    current = DeviceList::verify(account_id, &entries, Some(&known)).map_err(crypto)?;
                }
                Err(err) => return Err(err),
            }
        }

        // The joiner is in once it has the account's keys. Those of its conversations may follow.
        let started = std::time::Instant::now();
        let mut done = false;
        for (index, batch) in keys.chunks(GRANTS_AT_ONCE).enumerate() {
            let next = tokio::time::Instant::now() + GRANTS_EVERY;
            let account_keys_sent = index > 0 && batch.iter().all(|key| key.scope != account_id);
            if !done && account_keys_sent && started.elapsed() >= THREAD_KEYS_FIRST {
                done = true;
                send_pair_done(&mut link, channel, account_id, &current).await?;
            }
            let grants = batch
                .iter()
                .map(|key| build_grant(key, joiner, &joiner_box, sponsor_device, &current))
                .collect::<Result<Vec<_>, _>>()
                .map_err(crypto)?;
            send_keys(dev_ws, ws_url, account_id, sponsor_device, &grants, step_timeout).await?;
            if (index + 1) * GRANTS_AT_ONCE < keys.len() {
                tokio::time::sleep_until(next).await;
            }
        }
        if !done {
            send_pair_done(&mut link, channel, account_id, &current).await?;
        }
        Ok(current.entries().to_vec())
    }
    .await;
    if let (Err(err), Some(channel)) = (&result, channel.as_mut()) {
        let reason = match err {
            RelayError::Protocol(code) if is_abort_code(code) => code.as_str(),
            _ => "failed",
        };
        let _ = link.send_encrypted(channel, &json!({ "t": "pair_abort", "reason": reason })).await;
    }
    link.close().await;
    result
}

/// The relay holds at most 32 unanswered messages of a connection.
const GRANTS_AT_ONCE: usize = 16;
/// All devices of an account share 250 messages a second, and the relay cuts every one of them beyond that. A
/// conversation has a key for each device that ever left the account, so there can be thousands.
const GRANTS_EVERY: Duration = Duration::from_millis(200);
/// How long the joiner waits for the keys of conversations before it is in.
const THREAD_KEYS_FIRST: Duration = Duration::from_secs(3);
/// How often a connection that the relay cut is opened again, and the pause before that.
const TRIES: u32 = 4;
const CUT_PAUSE: Duration = Duration::from_secs(2);

/// Why a device does not let this one in, as opposed to what may happen after it did.
const REFUSALS: [&str; 6] = ["declined", "duplicate_device", "revoked", "rollback", "wrong_account", "wrong_device"];

/// Whether the connection ended, or had to, for a reason that passes.
fn is_cut(err: &RelayError) -> bool {
    match err {
        RelayError::Transport(_) | RelayError::Overloaded | RelayError::Closed => true,
        RelayError::Protocol(code) => code == "rate_limited" || code == "overloaded",
        _ => false,
    }
}

/// Sends grants, on a new connection if the relay cuts this one. Sending one again changes nothing.
async fn send_keys(
    dev_ws: &mut RelayWs,
    ws_url: &str,
    account_id: &str,
    device: &DeviceIdentity,
    grants: &[Value],
    timeout: Duration,
) -> Result<(), RelayError> {
    let mut result = send_grants_ws(dev_ws, grants, timeout).await;
    for _ in 1..TRIES {
        match &result {
            Err(err) if is_cut(err) => tracing::warn!(%err, "sending keys to a device that signed in goes on after a moment"),
            _ => break,
        }
        tokio::time::sleep(CUT_PAUSE).await;
        result = async {
            *dev_ws = connect_raw_auth_ws(
                ws_url, account_id, &device.device, &device.sign_seed, RelayAuthMode::Device, timeout,
            )
            .await?;
            send_grants_ws(dev_ws, grants, timeout).await
        }
        .await;
    }
    result
}

fn is_abort_code(code: &str) -> bool {
    (1..=64).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

async fn send_pair_done(
    link: &mut RendezvousWs,
    channel: &mut PairChannel,
    account_id: &str,
    list: &DeviceList,
) -> Result<(), RelayError> {
    let ckpt = list.checkpoint().map_err(|e| RelayError::Crypto(e.to_string()))?;
    link.send_encrypted(channel, &json!({ "t": "pair_done", "account": account_id, "ckpt": ckpt })).await
}

/// Why an approval request ended before there were digits to compare.
#[derive(Debug, thiserror::Error)]
pub enum JoinRequestError {
    #[error(transparent)]
    Account(#[from] AccountHttpError),
    #[error(transparent)]
    Relay(#[from] RelayError),
}

/// A signed-in device answered, and both sides can show the same digits.
pub struct JoinerSession {
    link: RendezvousWs,
    channel: PairChannel,
    pub prompt: JoinerSasPrompt,
}

/// Starts the Joiner side of §11.8 SAS pairing (`proto: 1` single-step), with which a fresh Mac joins
/// an existing account: announces it and agrees on the digits with the device that answers.
#[allow(clippy::too_many_arguments)]
pub async fn open_pair_joiner_ws(
    http_origin: &str,
    ws_url: &str,
    session_cookie: &str,
    account_id: &str,
    device: &DeviceIdentity,
    device_name: &str,
    platform: &str,
    cancel_rx: &mut oneshot::Receiver<()>,
) -> Result<JoinerSession, JoinRequestError> {
    let rv = random_bytes::<16>();
    let rv_b64 = b64u(&rv);
    let mut link =
        RendezvousWs::connect(ws_url, "pair_open", &rv_b64, Duration::from_secs(20)).await?;
    let opened = async {
        // Announce join to online sponsors via authenticated HTTP POST /v0/join-announcements (HTTP 204).
        let announce = json!({
            "v": 0,
            "t": "join_announce",
            "rv": rv_b64,
            "device": device.device,
            "role": "client",
            "expiresAt": link.expires_at_ms,
        });
        AccountHttpClient::new(http_origin)?
            .announce_join(session_cookie, &announce)
            .await?;

        // Wait for sponsor peer to join the rendezvous room (cancellable).
        tokio::select! {
            _ = &mut *cancel_rx => return Err(RelayError::Protocol("cancelled".into()).into()),
            res = link.wait_for_peer(Duration::from_secs(60)) => res.map_err(|err| match err {
                RelayError::Transport(message) if message == PAIR_MESSAGE_TIMEOUT => {
                    RelayError::Protocol("no_answer".into())
                }
                err => err,
            })?,
        }

        let ci = pairing_context_sas(ws_url, &rv, account_id, &device.device, link.proto)?;
        let sid = pairing_session_id(&rv);
        let mut cpace = start_cpace(CPaceRole::Initiator, &[], &ci, &sid)
            .map_err(|e| RelayError::Crypto(e.to_string()))?;

        // Initiator handshake: send commitment -> receive sponsor share -> derive ISK & SAS -> send share.
        link.send_bytes(&pair_share_commitment(cpace.share())).await?;
        let sponsor_share = link.receive_bytes(Duration::from_secs(20)).await?;
        let isk = cpace
            .finish(&sponsor_share, &[])
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        link.send_bytes(cpace.share()).await?;

        let sas = pair_sas(isk.as_slice());
        let mut channel = PairChannel::new(isk.as_slice(), PairChannelRole::Joiner)
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        if link.proto == 1 {
            let preview = json!({
                "t": "join_preview",
                "device": device.device,
                "role": "client",
                "name": device_name,
                "platform": platform,
            });
            link.send_encrypted(&mut channel, &preview).await?;
        }
        Ok((sas, channel))
    }
    .await;
    match opened {
        Ok((sas, channel)) => Ok(JoinerSession {
            prompt: JoinerSasPrompt {
                pairing_id: rv_b64,
                sas,
                expires_at_ms: link.expires_at_ms,
                auto_completing: link.proto == 1,
            },
            link,
            channel,
        }),
        Err(err) => {
            link.close().await;
            Err(err)
        }
    }
}

/// Finishes what [`open_pair_joiner_ws`] started: waits for the approval, then checks that this device is
/// in the account's signed device list and can read its key.
pub async fn finish_pair_joiner_ws(
    session: JoinerSession,
    ws_url: &str,
    account_id: &str,
    device: &DeviceIdentity,
    device_name: &str,
    platform: &str,
    mut cancel_rx: oneshot::Receiver<()>,
) -> Result<Vec<Value>, RelayError> {
    let JoinerSession {
        mut link,
        mut channel,
        prompt: JoinerSasPrompt { expires_at_ms, .. },
    } = session;

    // Wait for sponsor approval (`pair_offer`) or cancellation.
    let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
    let remaining = Duration::from_millis(expires_at_ms.saturating_sub(now_ms).max(1_000));
    let offer = tokio::select! {
        _ = &mut cancel_rx => {
            let _ = link.send_encrypted(&mut channel, &json!({ "t": "pair_abort", "reason": "cancelled" })).await;
            link.close().await;
            return Err(RelayError::Protocol("cancelled".into()));
        }
        res = link.receive_encrypted(&mut channel, remaining) => res.map_err(|err| match err {
            RelayError::Transport(message) if message == PAIR_MESSAGE_TIMEOUT => {
                RelayError::Protocol("expired".into())
            }
            err => err,
        })?,
    };

    if offer.get("t").and_then(Value::as_str) != Some("pair_offer")
        || offer.get("account").and_then(Value::as_str) != Some(account_id)
    {
        let _ = link
            .send_encrypted(&mut channel, &json!({ "t": "pair_abort", "reason": "wrong_account" }))
            .await;
        link.close().await;
        return Err(RelayError::Protocol("wrong_account".into()));
    }
    let offer_relay = offer.get("relay").and_then(Value::as_str).unwrap_or("");
    if relay_origin_of(offer_relay)? != relay_origin_of(ws_url)? {
        let _ = link
            .send_encrypted(&mut channel, &json!({ "t": "pair_abort", "reason": "wrong_relay" }))
            .await;
        link.close().await;
        return Err(RelayError::Protocol("wrong_relay".into()));
    }
    let offer_ckpt = parse_checkpoint(&offer["ckpt"]).map_err(|e| RelayError::Crypto(e.to_string()))?;
    if offer_ckpt.account != account_id {
        link.close().await;
        return Err(RelayError::Protocol("wrong_account".into()));
    }

    // Send signed join_request.
    let jr = join_request(device, account_id);
    link.send_encrypted(
        &mut channel,
        &json!({
            "t": "join_request",
            "account": account_id,
            "device": jr.device,
            "role": jr.role,
            "sign": jr.sign,
            "box": jr.box_key,
            "proof": jr.proof,
            "name": device_name,
            "platform": platform,
        }),
    )
    .await?;

    // Wait for `pair_done` with updated checkpoint.
    let done = async {
        let done = link.receive_encrypted(&mut channel, Duration::from_secs(30)).await?;
        if done["t"] != "pair_done" || done["account"] != account_id {
            return Err(RelayError::Protocol("wrong_account".into()));
        }
        let ckpt = parse_checkpoint(&done["ckpt"]).map_err(|e| RelayError::Crypto(e.to_string()))?;
        if ckpt.account != account_id || ckpt.seq < offer_ckpt.seq {
            return Err(RelayError::Protocol("rollback".into()));
        }
        Ok(ckpt)
    }
    .await;
    link.close().await;
    let trusted = match &done {
        Ok(ckpt) => ckpt,
        // The other device added this one, and lost its connection while it sent the keys of the conversations.
        // The account's own keys came before those, and are enough.
        Err(err) if !matches!(err, RelayError::Protocol(code) if REFUSALS.contains(&code.as_str())) => {
            tracing::warn!(%err, "the device that lets this one in was interrupted");
            tokio::time::sleep(CUT_PAUSE).await;
            &offer_ckpt
        }
        Err(_) => return done.map(|_| Vec::new()),
    };

    let mut result = verify_joined(ws_url, account_id, device, trusted, &offer_ckpt).await;
    for _ in 1..TRIES {
        match &result {
            Err(err) if is_cut(err) => tracing::warn!(%err, "reading the account goes on after a moment"),
            _ => break,
        }
        tokio::time::sleep(CUT_PAUSE).await;
        result = verify_joined(ws_url, account_id, device, trusted, &offer_ckpt).await;
    }
    // What went wrong first says more.
    result.map_err(|err| done.err().unwrap_or(err))
}

/// Checks that `device` is active in the relay's verified device list and can read the active account key.
async fn verify_joined(
    ws_url: &str,
    account_id: &str,
    device: &DeviceIdentity,
    trusted: &ListCheckpoint,
    offered: &ListCheckpoint,
) -> Result<Vec<Value>, RelayError> {
    let verify_timeout = Duration::from_secs(15);
    let mut dev_ws = connect_raw_auth_ws(
        ws_url,
        account_id,
        &device.device,
        &device.sign_seed,
        RelayAuthMode::Device,
        verify_timeout,
    )
    .await?;
    let verified_entries: Result<Vec<Value>, RelayError> = async {
        let entries = fetch_all_devs_ws(&mut dev_ws, account_id, verify_timeout).await?;
        let list = DeviceList::verify(account_id, &entries, Some(trusted))
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        list.check_trusted(offered)
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        let self_info = list
            .require_active(&device.device, Some(DeviceRole::Client))
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        if self_info.sign != device.sign_public || self_info.box_pub != device.box_public {
            return Err(RelayError::Crypto("wrong_device_key".into()));
        }
        let active_key = list
            .account_key_for_publication(true)
            .ok_or_else(|| RelayError::Crypto("missing_key".into()))?;
        let grants = fetch_all_grants_ws(&mut dev_ws, account_id, &device.device, verify_timeout).await?;
        let mut readable = false;
        for raw_g in &grants {
            if let Ok(opened) = open_grant(raw_g, &list, device)
                && opened.scope == account_id
                && opened.key == active_key
            {
                readable = true;
                break;
            }
        }
        if !readable {
            return Err(RelayError::Crypto(
                "missing_key: newly approved device could not read active account key grant".into(),
            ));
        }
        Ok(list.entries().to_vec())
    }
    .await;
    let _ = dev_ws.close(None).await;
    verified_entries
}

/// Verified result of sponsoring a machine: this host's daemon over `pair.sock`, or a machine that
/// took an invitation.
#[derive(Debug, Clone)]
pub struct LocalMachinePairOutcome {
    pub machine_device_id: String,
    pub machine_name: String,
    pub machine_platform: String,
    pub updated_entries: Vec<Value>,
}

type RelayWs =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Opens the account keys that a machine gets (`scope == account_id` only, never a thread key).
/// Fails when the sponsor lacks one of them, because the machine could not read the account.
fn committed_account_keys(
    list: &DeviceList,
    account_id: &str,
    sponsor_device: &DeviceIdentity,
    raw_grants: &[Value],
) -> Result<Vec<CommittedKey>, RelayError> {
    let mut held: BTreeMap<String, CommittedKey> = BTreeMap::new();
    // Opening one takes a signature check, and most belong to threads.
    for raw_g in raw_grants.iter().filter(|grant| grant["scope"] == account_id) {
        if let Ok(opened) = open_grant(raw_g, list, sponsor_device)
            && opened.scope == account_id
        {
            held.entry(opened.key.clone()).or_insert(CommittedKey {
                account: opened.account.clone(),
                scope: opened.scope.clone(),
                key: opened.key.clone(),
                secret: opened.secret,
                from_epoch: opened.from_epoch,
                commit: opened.commit.clone(),
                authority: opened.authority.clone(),
            });
        }
    }
    list.entries()
        .iter()
        .filter(|entry| entry.get("op").and_then(Value::as_str) == Some("key"))
        .filter_map(|entry| entry.get("key").and_then(Value::as_str))
        .map(|key_id| {
            held.get(key_id).cloned().ok_or_else(|| {
                RelayError::Crypto(
                    "missing_key: sponsor does not hold committed account key".into(),
                )
            })
        })
        .collect()
}

/// Adds a machine whose request was verified and approved, and grants it the account keys.
/// A machine that an earlier attempt already added only gets its grants again.
async fn publish_machine_join(
    dev_ws: &mut RelayWs,
    account_id: &str,
    sponsor_device: &DeviceIdentity,
    mut current: DeviceList,
    jr: &JoinRequest,
    joiner_box: &[u8; 32],
    timeout: Duration,
) -> Result<DeviceList, RelayError> {
    let crypto = |e: bosun_protocol::IdentityError| RelayError::Crypto(e.to_string());
    let joiner_sign: [u8; 32] =
        from_b64u_fixed::<32>(&jr.sign).map_err(|e| RelayError::Crypto(e.to_string()))?;
    let mut attempt = 0;
    let keys = loop {
        current.require_open().map_err(crypto)?;
        current
            .require_active(&sponsor_device.device, Some(DeviceRole::Client))
            .map_err(crypto)?;
        // Before the add: a machine must not be left in the list without its keys.
        let raw_grants =
            fetch_all_grants_ws(dev_ws, account_id, &sponsor_device.device, timeout).await?;
        let keys = committed_account_keys(&current, account_id, sponsor_device, &raw_grants)?;

        if let Some(existing) = current.get(&jr.device) {
            if existing.revoked_seq.is_some() {
                return Err(RelayError::Protocol("revoked".into()));
            }
            if existing.role != DeviceRole::Machine
                || existing.sign != joiner_sign
                || existing.box_pub != *joiner_box
            {
                return Err(RelayError::Protocol("duplicate_device".into()));
            }
            break keys;
        }

        let add = build_add_entry(
            &current,
            &sponsor_device.device,
            &sponsor_device.sign_seed,
            jr,
            chrono::Utc::now().timestamp_millis().max(0) as u64,
        )
        .map_err(crypto)?;
        match append_dev_entry_ws(dev_ws, account_id, &add, timeout).await {
            Ok(()) => {
                current.append(&add).map_err(crypto)?;
                break keys;
            }
            Err(RelayError::Protocol(code)) if code == "seq_conflict" && attempt < 3 => {
                attempt += 1;
                let ckpt = current.checkpoint().map_err(crypto)?;
                let refreshed = fetch_all_devs_ws(dev_ws, account_id, timeout).await?;
                current =
                    DeviceList::verify(account_id, &refreshed, Some(&ckpt)).map_err(crypto)?;
            }
            Err(err) => return Err(err),
        }
    };
    for key in &keys {
        let grant_env =
            build_grant(key, &jr.device, joiner_box, sponsor_device, &current).map_err(crypto)?;
        send_grant_ws(dev_ws, &grant_env, timeout).await?;
    }
    Ok(current)
}

/// An open single-use room that one machine can enter with `bosun join --invite <locator>`
/// (§11.8, `sponsor_invite`). Dropping it closes the socket, and the relay then burns the room.
pub struct MachineInvite {
    link: RendezvousWs,
    rv: [u8; 16],
    ws_url: String,
    expires_at_ms: u64,
}

impl MachineInvite {
    pub async fn open(ws_url: &str) -> Result<Self, RelayError> {
        let deadline = chrono::Utc::now().timestamp_millis().max(0) as u64 + PAIR_TTL_MS;
        let mut attempt = 0;
        loop {
            let rv = random_bytes::<16>();
            // Version 0, like the browser: version 1 lets the joining side skip its own question
            // about the digits, and here both people must answer it.
            let opened = RendezvousWs::open_or_join(
                ws_url,
                "pair_open",
                &b64u(&rv),
                0,
                Duration::from_secs(20),
            )
            .await;
            match opened {
                Ok(link) => {
                    return Ok(Self {
                        expires_at_ms: link.expires_at_ms.min(deadline),
                        link,
                        rv,
                        ws_url: ws_url.to_owned(),
                    });
                }
                Err(RelayError::Protocol(code)) if code == "rv_busy" && attempt < 3 => attempt += 1,
                Err(err) => return Err(err),
            }
        }
    }

    /// The public room id. It gives no authority: the digits and the approval do.
    pub fn locator(&self) -> &str {
        &self.link.rv_b64
    }

    pub fn expires_at_ms(&self) -> u64 {
        self.expires_at_ms
    }
}

/// What the person must answer before the sponsor goes on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MachineInviteQuestion {
    /// Whether the machine's terminal shows the same six digits.
    Digits(String),
    /// Whether exactly this machine, which proved its keys, joins the account.
    Machine {
        device: String,
        name: String,
        platform: String,
    },
}

fn has_exact_fields(value: &Value, fields: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == fields.len() && fields.iter().all(|field| object.contains_key(*field))
    })
}

/// Waits for the person's answer. The machine may abort or disconnect meanwhile, and may send
/// nothing else.
async fn ask_person(
    link: &mut RendezvousWs,
    channel: &mut PairChannel,
    answer: oneshot::Receiver<bool>,
) -> Result<(), RelayError> {
    tokio::select! {
        biased;
        peer = link.receive_encrypted(channel, Duration::from_millis(PAIR_TTL_MS)) => {
            Err(peer.err().unwrap_or_else(|| RelayError::Protocol("invalid".into())))
        }
        answer = answer => match answer {
            Ok(true) => Ok(()),
            _ => Err(RelayError::Protocol("declined".into())),
        },
    }
}

/// Sponsors the one machine that enters `invite`. `ask` puts each question to the person: nothing is
/// sent to the machine before the first yes, and nothing is added or granted before the second.
/// The invite ends when `cancel` fires or is dropped, when it expires, and after any failure.
pub async fn run_machine_invite_sponsor(
    invite: MachineInvite,
    account_id: &str,
    sponsor_device: &DeviceIdentity,
    trusted_list: DeviceList,
    cancel: oneshot::Receiver<()>,
    ask: impl FnMut(MachineInviteQuestion) -> oneshot::Receiver<bool>,
) -> Result<LocalMachinePairOutcome, RelayError> {
    let MachineInvite {
        mut link,
        rv,
        ws_url,
        expires_at_ms,
    } = invite;
    let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
    let remaining = Duration::from_millis(expires_at_ms.saturating_sub(now_ms));
    let mut channel = None;
    let mut result = tokio::select! {
        biased;
        _ = cancel => Err(RelayError::Protocol("cancelled".into())),
        res = tokio::time::timeout(remaining, sponsor_invited_machine(
            &mut link,
            &mut channel,
            &rv,
            &ws_url,
            account_id,
            sponsor_device,
            trusted_list,
            ask,
        )) => res.unwrap_or_else(|_| Err(RelayError::Protocol("expired".into()))),
    };
    // The relay closes the room at the same moment, which must not read as a lost connection.
    if matches!(result, Err(RelayError::Transport(_)))
        && chrono::Utc::now().timestamp_millis().max(0) as u64 >= expires_at_ms
    {
        result = Err(RelayError::Protocol("expired".into()));
    }
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        if let (Err(err), Some(channel)) = (&result, channel.as_mut()) {
            let reason = pair_error_code(err);
            let _ = link
                .send_encrypted(channel, &json!({ "t": "pair_abort", "reason": reason }))
                .await;
        }
        link.close().await;
    })
    .await;
    result
}

/// A short code for a failed pairing. Error texts can quote the relay or the peer, so they are not
/// passed on.
pub fn pair_error_code(err: &RelayError) -> &str {
    match err {
        RelayError::Protocol(code)
            if (1..=64).contains(&code.len())
                && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') =>
        {
            code
        }
        RelayError::Transport(_) | RelayError::Closed => "pair_closed",
        _ => "failed",
    }
}

#[allow(clippy::too_many_arguments)]
async fn sponsor_invited_machine(
    link: &mut RendezvousWs,
    channel: &mut Option<PairChannel>,
    rv: &[u8; 16],
    ws_url: &str,
    account_id: &str,
    sponsor_device: &DeviceIdentity,
    trusted_list: DeviceList,
    mut ask: impl FnMut(MachineInviteQuestion) -> oneshot::Receiver<bool>,
) -> Result<LocalMachinePairOutcome, RelayError> {
    // The caller holds the deadline of the whole invite.
    let whole_invite = Duration::from_millis(PAIR_TTL_MS);
    let step_timeout = Duration::from_secs(30);
    let crypto = |e: bosun_protocol::IdentityError| RelayError::Crypto(e.to_string());

    link.wait_for_peer(whole_invite).await?;

    // The machine must get a checkpoint of the current list, not of the one from when the person
    // opened the dialog.
    let mut dev_ws = connect_raw_auth_ws(
        ws_url,
        account_id,
        &sponsor_device.device,
        &sponsor_device.sign_seed,
        RelayAuthMode::Device,
        step_timeout,
    )
    .await?;
    let entries = fetch_all_devs_ws(&mut dev_ws, account_id, step_timeout).await?;
    let _ = dev_ws.close(None).await;
    let trusted = trusted_list.checkpoint().map_err(crypto)?;
    let list = DeviceList::verify(account_id, &entries, Some(&trusted)).map_err(crypto)?;
    list.require_open().map_err(crypto)?;
    list.require_active(&sponsor_device.device, Some(DeviceRole::Client))
        .map_err(crypto)?;

    // Responder handshake: the machine commits to its share before it sees ours.
    let ci = pairing_context_invite(ws_url, rv)?;
    let mut cpace = start_cpace(CPaceRole::Responder, &[], &ci, &pairing_session_id(rv))
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    let bad_share = || RelayError::Protocol("bad_share".into());
    let commit = link.receive_bytes(whole_invite).await?;
    if commit.len() != 32 {
        return Err(bad_share());
    }
    link.send_bytes(cpace.share()).await?;
    let peer_share = link.receive_bytes(whole_invite).await?;
    if pair_share_commitment(&peer_share).as_slice() != commit.as_slice() {
        return Err(bad_share());
    }
    let isk = cpace.finish(&peer_share, &[]).map_err(|_| bad_share())?;
    let digits = pair_sas(isk.as_slice());
    let channel = channel.insert(
        PairChannel::new(isk.as_slice(), PairChannelRole::Sponsor)
            .map_err(|e| RelayError::Crypto(e.to_string()))?,
    );
    drop(isk);

    ask_person(link, channel, ask(MachineInviteQuestion::Digits(digits))).await?;

    let ckpt = list.checkpoint().map_err(crypto)?;
    link.send_encrypted(
        channel,
        &json!({ "t": "pair_offer", "account": account_id, "ckpt": ckpt, "relay": ws_url }),
    )
    .await?;

    // The person at the machine now answers for the digits and for the account.
    let request = link.receive_encrypted(channel, whole_invite).await?;
    let field = |name: &str| request.get(name).and_then(Value::as_str).unwrap_or_default();
    let fields = [
        "t", "account", "device", "role", "sign", "box", "proof", "name", "platform",
    ];
    if !has_exact_fields(&request, &fields)
        || field("t") != "join_request"
        || !is_device_id(field("device"))
        || !is_safe_display_name(field("name"))
        || !is_safe_display_name(field("platform"))
    {
        return Err(RelayError::Protocol("invalid".into()));
    }
    if field("account") != account_id {
        return Err(RelayError::Protocol("wrong_account".into()));
    }
    if field("role") != "machine" {
        return Err(RelayError::Protocol("wrong_role".into()));
    }
    let jr = JoinRequest {
        device: field("device").to_owned(),
        role: DeviceRole::Machine,
        sign: field("sign").to_owned(),
        box_key: field("box").to_owned(),
        proof: field("proof").to_owned(),
    };
    verify_join_request(account_id, &jr).map_err(|_| RelayError::Protocol("bad_proof".into()))?;
    let bad_box_key = || RelayError::Protocol("bad_box_key".into());
    let joiner_box = from_b64u_fixed::<32>(&jr.box_key).map_err(|_| bad_box_key())?;
    if x25519_shared_secret(&[1u8; 32], &joiner_box).is_err() {
        return Err(bad_box_key());
    }
    let (machine_name, machine_platform) = (field("name").to_owned(), field("platform").to_owned());

    let question = MachineInviteQuestion::Machine {
        device: jr.device.clone(),
        name: machine_name.clone(),
        platform: machine_platform.clone(),
    };
    ask_person(link, channel, ask(question)).await?;

    // A machine that gives up during the add stops it, like one that gives up before.
    let current = tokio::select! {
        biased;
        peer = link.receive_encrypted(channel, whole_invite) => {
            return Err(peer.err().unwrap_or_else(|| RelayError::Protocol("invalid".into())));
        }
        published = async {
            let mut dev_ws = connect_raw_auth_ws(
                ws_url,
                account_id,
                &sponsor_device.device,
                &sponsor_device.sign_seed,
                RelayAuthMode::Device,
                step_timeout,
            )
            .await?;
            // The person may have taken minutes, and this device can be removed meanwhile.
            let entries = fetch_all_devs_ws(&mut dev_ws, account_id, step_timeout).await?;
            let current = DeviceList::verify(account_id, &entries, Some(&ckpt)).map_err(crypto)?;
            let published = publish_machine_join(
                &mut dev_ws, account_id, sponsor_device, current, &jr, &joiner_box, step_timeout,
            )
            .await;
            let _ = dev_ws.close(None).await;
            published
        } => published?,
    };

    let done_ckpt = current.checkpoint().map_err(crypto)?;
    link.send_encrypted(
        channel,
        &json!({ "t": "pair_done", "account": account_id, "ckpt": done_ckpt }),
    )
    .await?;
    Ok(LocalMachinePairOutcome {
        machine_device_id: jr.device,
        machine_name,
        machine_platform,
        updated_entries: current.entries().to_vec(),
    })
}

#[cfg(unix)]
async fn write_local_pair_json(
    write_half: &mut tokio::net::unix::OwnedWriteHalf,
    socket_path: &Path,
    uid: u32,
    inode: (u64, u64),
    msg: &Value,
) -> Result<(), RelayError> {
    editor::verify_local_relay_inode(socket_path, uid, inode)
        .map_err(|e| RelayError::LocalSocket(e.to_string()))?;
    let bytes = canonical_bytes(msg).map_err(|e| RelayError::Crypto(e.to_string()))?;
    if bytes.len() > PAIR_MAX_BYTES || bytes.contains(&b'\n') {
        return Err(RelayError::Protocol("pair_limit".into()));
    }
    write_half
        .write_all(&bytes)
        .await
        .map_err(|e| RelayError::LocalSocket(e.to_string()))?;
    write_half
        .write_all(b"\n")
        .await
        .map_err(|e| RelayError::LocalSocket(e.to_string()))?;
    write_half
        .flush()
        .await
        .map_err(|e| RelayError::LocalSocket(e.to_string()))
}

#[cfg(unix)]
async fn read_local_pair_json(
    reader: &mut BufReader<tokio::net::unix::OwnedReadHalf>,
    timeout: Duration,
) -> Result<Value, RelayError> {
    let mut line = String::new();
    let n = tokio::time::timeout(timeout, reader.read_line(&mut line))
        .await
        .map_err(|_| RelayError::LocalSocket("Timed out waiting for local pairing message".into()))?
        .map_err(|e| RelayError::LocalSocket(e.to_string()))?;
    if n == 0 {
        return Err(RelayError::LocalSocket("Local pairing socket closed".into()));
    }
    if line.len() > PAIR_MAX_BYTES + 1 {
        return Err(RelayError::Protocol("pair_limit".into()));
    }
    let val: Value =
        serde_json::from_str(line.trim_end_matches('\n')).map_err(|e| RelayError::Protocol(e.to_string()))?;
    if val.get("t").and_then(Value::as_str) == Some("pair_abort") {
        let reason = val
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("aborted");
        return Err(RelayError::Protocol(reason.to_owned()));
    }
    Ok(val)
}

/// Enrolls THIS host's unpaired local Bosun daemon (`bosun daemon`) for the signed-in account over
/// the kernel-verified same-UID `0600` Unix socket `pair.sock` (`mode: { kind: "local" }`).
///
/// Security invariants:
/// - Strictly same-host Unix domain socket (`0600`, same UID, pinned inode); NEVER accepts or
///   auto-authorizes remote machines.
/// - Refuses revoked machine identities and key mismatches (`revoked` / `duplicate_device`).
/// - Grants ONLY committed account keys (`scope == account_id`), never unrelated thread keys.
#[cfg(unix)]
pub async fn run_local_machine_pair_sponsor(
    pair_sock_path: &Path,
    ws_url: &str,
    account_id: &str,
    sponsor_device: &DeviceIdentity,
    trusted_list: DeviceList,
    timeout: Duration,
) -> Result<LocalMachinePairOutcome, RelayError> {
    if !is_account_id(account_id) {
        return Err(RelayError::Protocol("invalid_account".into()));
    }
    let _ = relay_origin_of(ws_url)?;

    let (std_stream, inode, uid) = editor::connect_verified_unix_stream(pair_sock_path)
        .map_err(|e| RelayError::LocalSocket(e.to_string()))?;
    std_stream
        .set_nonblocking(true)
        .map_err(|e| RelayError::LocalSocket(e.to_string()))?;
    let unix_stream = tokio::net::UnixStream::from_std(std_stream)
        .map_err(|e| RelayError::LocalSocket(e.to_string()))?;
    let (read_half, mut write_half) = unix_stream.into_split();
    let mut reader = BufReader::new(read_half);

    // Fetch authoritative up-to-date DeviceList before offering checkpoint to the local daemon.
    let mut dev_ws = connect_raw_auth_ws(
        ws_url,
        account_id,
        &sponsor_device.device,
        &sponsor_device.sign_seed,
        RelayAuthMode::Device,
        timeout,
    )
    .await?;

    let flow: Result<LocalMachinePairOutcome, RelayError> = async {
        let initial_ckpt = trusted_list.checkpoint().ok();
        let remote_entries = fetch_all_devs_ws(&mut dev_ws, account_id, timeout).await?;
        let current = DeviceList::verify(account_id, &remote_entries, initial_ckpt.as_ref())
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        current
            .require_open()
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        current
            .require_active(&sponsor_device.device, Some(DeviceRole::Client))
            .map_err(|e| RelayError::Crypto(e.to_string()))?;

        let offer_ckpt = current
            .checkpoint()
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        write_local_pair_json(
            &mut write_half,
            pair_sock_path,
            uid,
            inode,
            &json!({
                "t": "pair_offer",
                "account": account_id,
                "ckpt": {
                    "account": offer_ckpt.account,
                    "seq": offer_ckpt.seq,
                    "hash": offer_ckpt.hash,
                },
                "relay": ws_url,
            }),
        )
        .await?;

        let req_val = read_local_pair_json(&mut reader, timeout).await?;
        if req_val.get("t").and_then(Value::as_str) != Some("join_request")
            || req_val.get("account").and_then(Value::as_str) != Some(account_id)
            || req_val.get("role").and_then(Value::as_str) != Some("machine")
        {
            let _ = write_local_pair_json(
                &mut write_half,
                pair_sock_path,
                uid,
                inode,
                &json!({ "t": "pair_abort", "reason": "wrong_role" }),
            )
            .await;
            return Err(RelayError::Protocol("wrong_role".into()));
        }

        let machine_device = req_val
            .get("device")
            .and_then(Value::as_str)
            .filter(|id| is_device_id(id))
            .ok_or_else(|| RelayError::Protocol("invalid_device".into()))?
            .to_owned();
        let machine_name = req_val
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| is_safe_display_name(s))
            .unwrap_or("This Mac")
            .to_owned();
        let machine_platform = req_val
            .get("platform")
            .and_then(Value::as_str)
            .filter(|s| is_safe_display_name(s))
            .unwrap_or("darwin")
            .to_owned();

        let jr = JoinRequest {
            device: machine_device.clone(),
            role: DeviceRole::Machine,
            sign: req_val
                .get("sign")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            box_key: req_val
                .get("box")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            proof: req_val
                .get("proof")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        };
        if let Err(err) = verify_join_request(account_id, &jr) {
            let _ = write_local_pair_json(
                &mut write_half,
                pair_sock_path,
                uid,
                inode,
                &json!({ "t": "pair_abort", "reason": "bad_proof" }),
            )
            .await;
            return Err(RelayError::Crypto(err.to_string()));
        }
        let joiner_box: [u8; 32] = from_b64u_fixed::<32>(&jr.box_key)
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        if x25519_shared_secret(&[1u8; 32], &joiner_box).is_err() {
            let _ = write_local_pair_json(
                &mut write_half,
                pair_sock_path,
                uid,
                inode,
                &json!({ "t": "pair_abort", "reason": "bad_box_key" }),
            )
            .await;
            return Err(RelayError::Protocol("bad_box_key".into()));
        }

        let published = publish_machine_join(
            &mut dev_ws,
            account_id,
            sponsor_device,
            current,
            &jr,
            &joiner_box,
            timeout,
        )
        .await;
        if let Err(RelayError::Protocol(code)) = &published
            && matches!(code.as_str(), "revoked" | "duplicate_device")
        {
            let _ = write_local_pair_json(
                &mut write_half,
                pair_sock_path,
                uid,
                inode,
                &json!({ "t": "pair_abort", "reason": code }),
            )
            .await;
        }
        let current = published?;

        let done_ckpt = current
            .checkpoint()
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        write_local_pair_json(
            &mut write_half,
            pair_sock_path,
            uid,
            inode,
            &json!({
                "t": "pair_done",
                "account": account_id,
                "ckpt": {
                    "account": done_ckpt.account,
                    "seq": done_ckpt.seq,
                    "hash": done_ckpt.hash,
                },
            }),
        )
        .await?;

        Ok(LocalMachinePairOutcome {
            machine_device_id: machine_device,
            machine_name,
            machine_platform,
            updated_entries: current.entries().to_vec(),
        })
    }
    .await;

    let _ = dev_ws.close(None).await;
    let _ = write_half.shutdown().await;
    flow
}
